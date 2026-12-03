// #5924 PR C Round-3 — 10 项授权正确性与契约整链测试（假 Hub 真 HTTP）。
// 覆盖 ANet负责人 第二轮复审 10 条硬性缺陷：
//   1. 重试沿用原次有效期（切页回来后 UI 重置为永久，重试仍发原次 24h）
//   2. 重试不扩大范围（按精确失败格分组，绝不笛卡尔积补授其他格）
//   3. Session 按账号（profileId/username）隔离 + 切号/登出清空 + inFlight 不同选择拒绝复用
//   4. 现有授权读取失败时禁点确认、严禁按 [] 误算新增（仅明确 unsupported 才走老 Hub 分支）
//   5. 超时/断网结果未知时重读授权按格核对（已生效 / 没生效 / 还不确定），不漏英文 Aborted，409 提示可能是刚才那笔
//   6. 漂移提示（detectBatchResultDrift）不被失败/没来得及做误触发
//   7. 旧节点推送失败回写为失败格、不计入新增、可重试
//   8. 老 Hub 单把接口遇 400/404 按目标逐个重发并逐个发前重读授权，不连坐好目标
//   9. 超过 200 格自动分段（每段 ≤50 把、≤100 目标、≤200 格，总上限 2000 格），段间不并发，409 等候重试最多 3 次，中途失败未发段记 not_attempted
//  10. 结果列表排序（不确定/失败/没来得及做/冲突在前，成功折叠）+ FlatList 虚拟化（不截断前 30 条）
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import type { BatchSecretGrantCellResult, HubConfig, SecretGrantRecord } from './api';
import type { VaultDistributeTarget } from './vault-distribution';
import * as batchMod from './secret-group-batch';
import * as sessionMod from './secret-batch-session';
import { clearSwrMemoryCaches } from './swr-cache';

const targetNode = (id: string, alias: string, daemonId: string | null = null): VaultDistributeTarget => ({
  id: `node:${id}`,
  kind: 'node',
  nodeId: id,
  alias,
  daemonId,
});

async function withFakeHub(
  handler: (req: IncomingMessage, body: any, res: ServerResponse) => void | Promise<void>,
  fn: (serverUrl: string) => Promise<void>,
) {
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    let parsed: any = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
    await handler(req, parsed, res);
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(serverUrl);
  } finally {
    (srv as any).closeAllConnections?.();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
}

const json = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  res.end(JSON.stringify(payload));
};

let passed = 0;
let failed = 0;
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`FAIL ${name}: ${err?.message || err}`);
  }
}

// ── 1. 重试沿用原次有效期（切页再回来整链，假 Hub 真 HTTP） ──
await check('1. retry preserves original ttlSeconds across unmount/re-enter (fake Hub real HTTP)', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const seenPayloads: any[] = [];
  let attempt = 0;
  await withFakeHub((req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      seenPayloads.push(body);
      attempt++;
      if (attempt === 1) {
        return json(res, 200, {
          ok: true,
          network_id: 'net_1',
          summary: { total: 1, created: 0, unchanged: 0, conflicts: 0, failed: 1, not_attempted: 0 },
          results: [{ vault_key: 'K1', target_type: 'node', target_id: 'n_1', ok: false, error: 'grant_write_failed' }],
          notified_count: 0,
        });
      }
      return json(res, 200, {
        ok: true,
        network_id: 'net_1',
        summary: { total: 1, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [{ vault_key: 'K1', target_type: 'node', target_id: 'n_1', ok: true, created: true, grant_id: 'g_ok' }],
        notified_count: 1,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_a', networkId: 'net_1', profileId: 'prof_a', username: 'alice' };
    const t1 = targetNode('n_1', 'worker-1');
    // 第一次用 24 小时（86400s）提交
    const s1 = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [t1],
      ttlSeconds: 86400,
    });
    // 模拟切页 unmount 再回来：从 session 恢复会话，UI 本地 batchTtlSeconds 已回到默认 null（永久）
    const restored: any = sessionMod.getBatchGrantSession(cfg);
    assert(restored, 'session must survive unmount/re-enter');
    assert.equal(restored.ttlSeconds, 86400, 'session must persist original ttlSeconds=86400');

    // 使用 session 存储的 ttlSeconds 发起重试（模拟切页回来点重试按钮）
    const retryFn = (sessionMod as any).retryBatchGrantSession;
    assert.equal(typeof retryFn, 'function', 'must export retryBatchGrantSession that reuses original ttlSeconds');
    const s2 = await retryFn(cfg, [t1]);
    assert.equal(s2.phase, 'done');
    assert.equal(seenPayloads.length, 2);
    assert.equal(seenPayloads[0].ttl_seconds, 86400);
    assert.equal(seenPayloads[1].ttl_seconds, 86400, 'retry HTTP request MUST send original ttl_seconds=86400, not null/forever');
  });
  const paneSrc = readFileSync(new URL('./HubBatchGrantPane.tsx', import.meta.url), 'utf8');
  assert(paneSrc.includes('沿用原有效期'), 'HubBatchGrantPane retry button/area must display preserved TTL label');
  assert(paneSrc.includes('retryBatchGrantSession') || paneSrc.includes('batchSession.ttlSeconds'), 'HubBatchGrantPane must use session ttlSeconds on retry');
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 2. 重试不扩大范围（假 Hub 真 HTTP） ──
await check('2. retry sends ONLY exact failed cells (no Cartesian product expansion)', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const retryRequests: Array<{ vault_keys: string[]; targets: Array<{ target_type: string; target_id: string }> }> = [];
  let callIdx = 0;
  await withFakeHub((req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      callIdx++;
      if (callIdx === 1) {
        // K1->a failed, K1->b unchanged, K2->a conflict, K2->b failed
        return json(res, 200, {
          ok: true,
          network_id: 'net_2',
          summary: { total: 4, created: 0, unchanged: 1, conflicts: 1, failed: 2, not_attempted: 0 },
          results: [
            { vault_key: 'K1', target_type: 'node', target_id: 'a', ok: false, error: 'grant_write_failed' },
            { vault_key: 'K1', target_type: 'node', target_id: 'b', ok: true, unchanged: true, grant_id: 'g_1b' },
            { vault_key: 'K2', target_type: 'node', target_id: 'a', ok: false, error: 'target_env_conflict', conflict_vault_key: 'OTHER' },
            { vault_key: 'K2', target_type: 'node', target_id: 'b', ok: false, error: 'grant_write_failed' },
          ],
          notified_count: 0,
        });
      }
      retryRequests.push({ vault_keys: body.vault_keys, targets: body.targets });
      const results: BatchSecretGrantCellResult[] = [];
      for (const k of body.vault_keys) {
        for (const t of body.targets) {
          results.push({ vault_key: k, target_type: t.target_type, target_id: t.target_id, ok: true, created: true, grant_id: `g_${k}_${t.target_id}` });
        }
      }
      return json(res, 200, {
        ok: true,
        network_id: 'net_2',
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: results.length,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_2', networkId: 'net_2', profileId: 'prof_2' };
    const ta = targetNode('a', 'node-a');
    const tb = targetNode('b', 'node-b');
    await sessionMod.startBatchGrantJob(cfg, { vaultKeys: ['K1', 'K2'], targets: [ta, tb] });

    const retryFn = (sessionMod as any).retryBatchGrantSession;
    assert.equal(typeof retryFn, 'function', 'retryBatchGrantSession must exist');
    await retryFn(cfg, [ta, tb]);

    // Collect every cell actually sent during retry
    const sentPairs = new Set<string>();
    for (const r of retryRequests) {
      for (const k of r.vault_keys) {
        for (const t of r.targets) sentPairs.add(`${k}->${t.target_id}`);
      }
    }
    assert.deepEqual([...sentPairs].sort(), ['K1->a', 'K2->b'], `retry expanded scope! sent=${[...sentPairs].join(',')}`);
    assert(!sentPairs.has('K1->b'), 'MUST NOT send K1->b');
    assert(!sentPairs.has('K2->a'), 'MUST NOT send K2->a');
  });
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 3. Session 按账号隔离 + 登出/切号清空 + inFlight 不同选择拒绝复用（假 Hub 真 HTTP） ──
await check('3. session isolates accounts, clears on switch/logout, and rejects conflicting inFlight selection', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  let releaseFirst!: () => void;
  const waitFirstRelease = new Promise<void>(r => { releaseFirst = r; });
  let httpCalls = 0;
  await withFakeHub(async (req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      httpCalls++;
      if (httpCalls === 1) {
        await waitFirstRelease;
      }
      const results = body.vault_keys.flatMap((k: string) =>
        body.targets.map((t: any) => ({ vault_key: k, target_type: t.target_type, target_id: t.target_id, ok: true, created: true, grant_id: `g_${k}` })),
      );
      return json(res, 200, {
        ok: true,
        network_id: 'net_shared',
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: results.length,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const alice: HubConfig = { serverUrl, token: 'tok_alice', networkId: 'net_shared', profileId: 'prof_alice', username: 'alice' };
    const bob: HubConfig = { serverUrl, token: 'tok_bob', networkId: 'net_shared', profileId: 'prof_bob', username: 'bob' };
    const t1 = targetNode('n_1', 'node-1');
    const t2 = targetNode('n_2', 'node-2');

    // Alice 启动一笔 {K1}×{n_1}
    const p1 = sessionMod.startBatchGrantJob(alice, { vaultKeys: ['K1'], targets: [t1] });
    // 同账号同选择连点 → 复用同一笔（不发第 2 次 HTTP）
    const p1Dup = sessionMod.startBatchGrantJob(alice, { vaultKeys: ['K1'], targets: [t1] });
    assert.equal(p1Dup, p1, 'identical double-click must deduplicate');

    // 同账号不同入口点不同密钥 {K2}×{n_2} → 必须拒绝（报「正在执行另一笔」），不能静默复用 p1！
    let busyErr: any = null;
    try {
      const p2 = sessionMod.startBatchGrantJob(alice, { vaultKeys: ['K2'], targets: [t2] });
      assert.notEqual(p2, p1, 'different selection while inFlight MUST NOT silently reuse existing promise');
      await Promise.race([
        p2,
        new Promise((_, rej) => setTimeout(() => rej(new Error('p2 hung reusing p1')), 150)),
      ]);
    } catch (e) {
      busyErr = e;
    } finally {
      releaseFirst?.();
    }
    assert(busyErr !== null, 'different selection while inFlight MUST throw busy error');
    assert(String(busyErr.message || '').includes('正在执行另一笔'), `expected busy message, got: ${busyErr?.message}`);

    await p1;
    assert.equal(httpCalls, 1);

    // 换账号 Bob（同 Hub 同 networkId）绝不能看到 Alice 的结果！
    assert.equal(sessionMod.getBatchGrantSession(bob), null, 'Bob MUST NOT see Alice session on same Hub+network');
    assert(sessionMod.getBatchGrantSession(alice) !== null, 'Alice still sees her own session');

    // 登出 / 切账号触发 clearSwrMemoryCaches() 必须清掉 batch session！
    clearSwrMemoryCaches();
    assert.equal(sessionMod.getBatchGrantSession(alice), null, 'clearSwrMemoryCaches (logout/switch) must clear batch sessions');
  });
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 4. 现有授权读失败时严禁按 [] 算、必须禁点确认并提示重读 ──
await check('4. unreadable existing grants disables confirm and never pretends empty []', () => {
  const paneSrc = (
    readFileSync(new URL('./HubSecretsPane.tsx', import.meta.url), 'utf8')
    + '\n'
    + readFileSync(new URL('./HubBatchGrantPane.tsx', import.meta.url), 'utf8')
  ).replace(/\r\n/g, '\n');
  const scopedSrc = readFileSync(new URL('./ScopedSecretsSection.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert(paneSrc.includes('读不到现有授权，请重试'), 'HubSecretsPane must show unreadable-grants error copy');
  assert(scopedSrc.includes('读不到现有授权，请重试'), 'ScopedSecretsSection must show unreadable-grants error copy');
  // Must explicitly distinguish 'error' vs 'unsupported', keep allGrants=null on error, and block submit
  assert(paneSrc.includes("setAllGrants(null);\n        setAllGrantsState('error');"), 'HubSecretsPane must set allGrants=null and state=error on read failure');
  assert(paneSrc.includes("const grantsBlocked = allGrantsState === 'error' || allGrantsState === 'loading';"), 'HubSecretsPane must block submit when grants failed to load');
  assert(paneSrc.includes('submitDisabled = batchRunning || grantsBlocked'), 'HubSecretsPane submitDisabled must include grantsBlocked');
  assert(scopedSrc.includes("setVaultGrantsState('error');"), 'ScopedSecretsSection must set vaultGrantsState=error on read failure');
  assert(scopedSrc.includes("vaultGrantsState === 'error' || vaultGrantsState === 'loading'"), 'ScopedSecretsSection must block submit when grants failed to load');
});

// ── 5. 超时/断网结果未知时重读授权按格核对（已生效 / 没生效 / 还不确定），不漏英文 Aborted，409 提示 ──
await check('5. timeout/disconnect reconciles against Hub (applied / not_applied / uncertain), no raw Aborted, 409 copy', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  // Case A: 超时但 Hub 已经写完 K1（没写 K2）→ 重读核对 K1=已生效, K2=没生效，无英文 Aborted
  const hubGrants: SecretGrantRecord[] = [];
  let grantsReadShouldFail = false;
  await withFakeHub(async (req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      // Hub 实际已经把 K1 写进库了，然后连接卡死触发客户端超时！
      hubGrants.push({
        grant_id: 'g_done_before_timeout',
        vault_key: 'K1',
        target_type: 'node',
        target_id: 'n_1',
        target_env_name: 'K1',
        status: 'active',
        sync_state: 'synced',
        delivery_mode: 'memory_only',
        expires_at: null,
        created_at: Date.now(),
      });
      await new Promise(r => setTimeout(r, 400));
      if (!res.writableEnded) json(res, 200, { ok: true });
      return;
    }
    if (req.url?.startsWith('/api/secrets/grants') && req.method === 'GET') {
      if (grantsReadShouldFail) {
        return json(res, 503, { ok: false, error: 'unavailable' });
      }
      return json(res, 200, { ok: true, grants: hubGrants });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_5', networkId: 'net_5', profileId: 'prof_5' };
    const t1 = targetNode('n_1', 'node-1');

    const sA: any = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1', 'K2'],
      targets: [t1],
      timeoutMs: 80,
    } as any);
    assert(sA.outcome !== null, 'timed-out batch must reconcile into outcome instead of null');
    assert(!/Aborted|AbortError|timeout/i.test(String(sA.error ?? '')), `must not leak English Aborted: ${sA.error}`);
    const k1Row = sA.outcome.results.find((r: any) => r.vault_key === 'K1');
    const k2RowEarly = sA.outcome.results.find((r: any) => r.vault_key === 'K2');
    assert(k1Row?.ok === true && batchMod.batchCellOutcomeLabel(k1Row).includes('已生效'), `K1 should reconcile as 已生效, got: ${JSON.stringify(k1Row)}`);
    // 距提交不足 25s 时，未查到生效的 K2 先标「还不确定」，满 25s 后重读才定「没生效」
    assert(k2RowEarly?.reconciled === 'uncertain', `K2 <25s must stay uncertain, got: ${JSON.stringify(k2RowEarly)}`);
    const sASettled: any = await (sessionMod.reconcileBatchGrantSession as any)(cfg, { nowMs: sA.startedAt + 26_000 });
    const k2Row = sASettled.outcome.results.find((r: any) => r.vault_key === 'K2');
    assert(k2Row?.ok === false && batchMod.batchCellOutcomeLabel(k2Row).includes('没生效'), `K2 after 25s should reconcile as 没生效, got: ${JSON.stringify(k2Row)}`);

    // Case B: 超时且连重读授权也失败（断网）→ 标「还不确定」，不可重试！
    sessionMod.resetAllBatchGrantSessionsForTest();
    grantsReadShouldFail = true;
    const sB: any = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K3'],
      targets: [t1],
      timeoutMs: 80,
    } as any);
    assert(sB.outcome !== null, 'offline timeout must still populate uncertain outcome rows');
    assert.equal(sB.hasUncertain, true, 'must flag hasUncertain=true when reconcile read failed');
    const k3Row = sB.outcome.results.find((r: any) => r.vault_key === 'K3');
    assert(batchMod.batchCellOutcomeLabel(k3Row).includes('还不确定'), `K3 should be 还不确定, got: ${JSON.stringify(k3Row)}`);
    const retryInfo = batchMod.extractRetryableBatchCells(sB.outcome.results);
    assert.equal(retryInfo.count, 0, 'uncertain cells MUST NOT be offered for blind retry before reconciliation');

    // 网络恢复后点「重新核对」→ 若 Hub 已落库 K3，核对变为已生效且 hasUncertain=false
    grantsReadShouldFail = false;
    hubGrants.push({
      grant_id: 'g_k3_done',
      vault_key: 'K3',
      target_type: 'node',
      target_id: 'n_1',
      target_env_name: 'K3',
      status: 'active',
      sync_state: 'synced',
      delivery_mode: 'memory_only',
      expires_at: null,
      created_at: Date.now(),
    });
    const recAfterOnline = await sessionMod.reconcileBatchGrantSession(cfg);
    assert(recAfterOnline !== null, 'reconcileBatchGrantSession must return updated state');
    assert.equal(recAfterOnline.hasUncertain, false, 'hasUncertain must clear once Hub confirms');
    const k3After = recAfterOnline.outcome?.results.find(r => r.vault_key === 'K3');
    assert(k3After?.ok === true && batchMod.batchCellOutcomeLabel(k3After).includes('已生效'), `K3 should reconcile to 已生效, got: ${JSON.stringify(k3After)}`);
  });

  // Case C: 409 文案提示「可能是你刚才那一笔还在跑」，且底层 AbortError / Failed to fetch 绝不漏出英文
  const apiMod = await import('./api');
  const abortText = apiMod.friendlyNetworkErrorText(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
  assert(!/Aborted|AbortError|timeout/i.test(abortText) && abortText.includes('超时'), `friendlyNetworkErrorText leaked AbortError: ${abortText}`);
  const fetchErrText = apiMod.friendlyNetworkErrorText(new TypeError('Failed to fetch'));
  assert(!/fetch|network/i.test(fetchErrText) && fetchErrText.includes('连不上'), `friendlyNetworkErrorText leaked fetch error: ${fetchErrText}`);
  const apiSrc = readFileSync(new URL('./api.ts', import.meta.url), 'utf8');
  assert(apiSrc.includes('可能是你刚才那一笔还在跑'), '409 batch_in_progress copy must mention previous job may still be running');
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 6. 漂移提示不被失败/没来得及做误触发 ──
await check('6. detectBatchResultDrift does NOT fire on failures or not_attempted', () => {
  const preview = { toCreate: 4, unchanged: 1, conflicts: 0 };
  // 1 项失败导致 created=3 < 4：绝不算漂移！
  assert.equal(
    batchMod.detectBatchResultDrift(preview, { total: 5, created: 3, unchanged: 1, conflicts: 0, failed: 1, not_attempted: 0 }),
    false,
    'single failure must NOT trigger drift banner',
  );
  // 2 项没来得及做导致 created=2 < 4：绝不算漂移！
  assert.equal(
    batchMod.detectBatchResultDrift(preview, { total: 5, created: 2, unchanged: 1, conflicts: 0, failed: 0, not_attempted: 2 }),
    false,
    'not_attempted must NOT trigger drift banner',
  );
  // 别人提前授权导致 unchanged > preview.unchanged → 真漂移
  assert.equal(
    batchMod.detectBatchResultDrift(preview, { total: 5, created: 3, unchanged: 2, conflicts: 0, failed: 0, not_attempted: 0 }),
    true,
  );
  // 别人建了同名冲突导致 conflicts > preview.conflicts → 真漂移
  assert.equal(
    batchMod.detectBatchResultDrift(preview, { total: 5, created: 3, unchanged: 1, conflicts: 1, failed: 0, not_attempted: 0 }),
    true,
  );
  // 别人撤销授权导致 created > preview.toCreate → 真漂移
  assert.equal(
    batchMod.detectBatchResultDrift(preview, { total: 5, created: 5, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 }),
    true,
  );
});

// ── 7. 旧节点推送失败回写到那一格，不计入新增且可重试（假 Hub 真 HTTP） ──
await check('7. failed legacy push rewrites cell to failed, decrements created, and becomes retryable', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  await withFakeHub((req, _body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      return json(res, 200, {
        ok: true,
        network_id: 'net_7',
        summary: { total: 2, created: 2, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [
          { vault_key: 'K1', target_type: 'node', target_id: 'n_old', ok: true, created: true, legacy: true },
          { vault_key: 'K2', target_type: 'node', target_id: 'n_old', ok: true, created: true, legacy: true },
        ],
        notified_count: 0,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_7', networkId: 'net_7', profileId: 'prof_7' };
    const tOld = targetNode('n_old', 'old-node');
    const st = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1', 'K2'],
      targets: [tOld],
      runLegacyPush: (async () => ({
        summaryText: '旧版节点兼容推送：成功 1 项，失败 1 项',
        cellOutcomes: {
          'K1|node:n_old': { ok: true },
          'K2|node:n_old': { ok: false, error: '节点离线，推送未确认' },
        },
      })) as any,
    });
    assert(st.outcome, 'must have outcome');
    assert.equal(st.outcome.summary.created, 1, 'failed legacy push MUST NOT be counted in summary.created');
    assert.equal(st.outcome.summary.failed, 1, 'failed legacy push MUST increment summary.failed');
    const k2 = st.outcome.results.find(r => r.vault_key === 'K2');
    assert.equal(k2?.ok, false, 'K2 cell must be rewritten to ok=false');
    const retry = batchMod.extractRetryableBatchCells(st.outcome.results);
    assert.equal(retry.count, 1, 'failed legacy cell must be retryable');
    assert.deepEqual(retry.vaultKeys, ['K2']);
  });
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 8. 老 Hub 单把接口 400/404 时按目标逐个重发并逐个发前重读授权，不连坐好目标（假 Hub 真 HTTP） ──
await check('8. old Hub single-key 400/404 splits per-target with fresh grant re-read before each send', async () => {
  let grantReads = 0;
  const singleTargetPosts: string[] = [];
  await withFakeHub((req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      return json(res, 404, { ok: false, error: 'not_found' });
    }
    if (req.url?.startsWith('/api/secrets/grants') && req.method === 'GET') {
      grantReads++;
      return json(res, 200, { ok: true, grants: [] });
    }
    if (req.url?.startsWith('/api/secrets/grants') && req.method === 'POST') {
      const ids = (body.targets || []).map((t: any) => t.target_id);
      if (ids.length > 1 && ids.includes('bad_node')) {
        // 老 Hub 整批校验拒绝
        return json(res, 404, { ok: false, error: 'target_node_not_found' });
      }
      singleTargetPosts.push(ids.join(','));
      if (ids[0] === 'bad_node') {
        return json(res, 404, { ok: false, error: 'target_node_not_found' });
      }
      return json(res, 200, {
        ok: true,
        results: [{ target_type: 'node', target_id: ids[0], ok: true, created: true, grant_id: `g_${ids[0]}` }],
        notified_count: 1,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_8', networkId: 'net_8' };
    const good = targetNode('good_node', 'good');
    const bad = targetNode('bad_node', 'bad');
    const res = await batchMod.executeBatchSecretGrantsWithFallback(cfg, {
      vaultKeys: ['K1'],
      targets: [good, bad],
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.usedFallback, true);
      assert.equal(res.summary.created, 1, 'good target MUST succeed instead of failing together');
      assert.equal(res.summary.failed, 1, 'ONLY bad target should fail');
      assert.deepEqual(singleTargetPosts.sort(), ['bad_node', 'good_node']);
      // Initial read (1) + per-target re-read before each single target (2) >= 3
      assert(grantReads >= 3, `must re-read grants before each isolated target (got ${grantReads} reads)`);
    }
  });
});

// ── 9. 自动分段（12×30=360 格自动切 ≤200 格，总上限 2000 格，段间不并发，409 重试最多 3 次，中途失败未发段记 not_attempted） ──
await check('9. auto-chunks >200 cells up to 2000 sequentially, retries 409 up to 3x, marks unsent chunks not_attempted', async () => {
  // 12×30=360 允许（≤2000），5×400=2000 允许，6×400=2400 拒绝
  assert.equal(batchMod.batchLimitErrorText(12, 30), null, '12×30=360 MUST be allowed and auto-chunked');
  assert.equal(batchMod.batchLimitErrorText(5, 400), null, '5×400=2000 MUST be allowed');
  assert.notEqual(batchMod.batchLimitErrorText(6, 400), null, '6×400=2400 MUST be rejected');

  let inFlightNow = 0;
  let maxConcurrent = 0;
  const chunkSizes: Array<{ keys: number; targets: number; cells: number }> = [];
  let chunk2ConflictCount = 0;
  let chunkCalls = 0;

  await withFakeHub(async (req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      inFlightNow++;
      maxConcurrent = Math.max(maxConcurrent, inFlightNow);
      await new Promise(r => setTimeout(r, 10));
      inFlightNow--;
      chunkCalls++;
      const kLen = body.vault_keys.length;
      const tLen = body.targets.length;
      // 第 2 次调用返回一次 409 batch_in_progress，验证自动重试成功
      if (chunkCalls === 2 && chunk2ConflictCount < 1) {
        chunk2ConflictCount++;
        return json(res, 409, { ok: false, error: 'batch_in_progress' });
      }
      chunkSizes.push({ keys: kLen, targets: tLen, cells: kLen * tLen });
      const results = body.vault_keys.flatMap((k: string) =>
        body.targets.map((t: any) => ({ vault_key: k, target_type: t.target_type, target_id: t.target_id, ok: true, created: true, grant_id: `g_${k}_${t.target_id}` })),
      );
      return json(res, 200, {
        ok: true,
        network_id: 'net_9',
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: results.length,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_9', networkId: 'net_9' };
    const keys12 = Array.from({ length: 12 }, (_, i) => `KEY_${String(i + 1).padStart(2, '0')}`);
    const targets30 = Array.from({ length: 30 }, (_, i) => targetNode(`n_${i + 1}`, `node-${i + 1}`));
    const res = await batchMod.executeBatchSecretGrantsWithFallback(
      cfg,
      { vaultKeys: keys12, targets: targets30, retry409DelayMs: 15 } as any,
    );
    assert.equal(res.ok, true, `chunked 12×30 should succeed: ${JSON.stringify(res)}`);
    assert.equal(maxConcurrent, 1, 'chunks MUST NOT run concurrently');
    assert(chunkSizes.length >= 2, `12×30=360 must split into >=2 chunks, got ${chunkSizes.length}`);
    for (const c of chunkSizes) {
      assert(c.keys <= 50 && c.targets <= 100 && c.cells <= 200, `chunk exceeded limits: ${JSON.stringify(c)}`);
    }
    if (res.ok) {
      assert.equal(res.summary.created, 360);
      assert.equal(res.results.length, 360);
    }
  });

  // 中途失败的段：第 2 段 500 失败 → 第 3 段未发细胞记 not_attempted
  let failCall = 0;
  await withFakeHub((req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      failCall++;
      if (failCall === 1) {
        const results = body.vault_keys.flatMap((k: string) =>
          body.targets.map((t: any) => ({ vault_key: k, target_type: t.target_type, target_id: t.target_id, ok: true, created: true })),
        );
        return json(res, 200, {
          ok: true,
          summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
          results,
          notified_count: results.length,
        });
      }
      return json(res, 500, { ok: false, error: 'secret_batch_failed' });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_9b', networkId: 'net_9' };
    const keys10 = Array.from({ length: 10 }, (_, i) => `K_${i}`);
    const targets50 = Array.from({ length: 50 }, (_, i) => targetNode(`n_${i}`, `node-${i}`)); // 500 cells = 3 chunks (200+200+100)
    const res = await batchMod.executeBatchSecretGrantsWithFallback(cfg, { vaultKeys: keys10, targets: targets50 });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert(res.partial, 'mid-chunk failure MUST preserve partial summary + unsent chunks');
      assert.equal(res.partial!.summary.created, 200);
      assert.equal(res.partial!.summary.not_attempted, 100, 'unsent 3rd chunk (100 cells) MUST be marked not_attempted');
      assert.equal(res.partial!.results.length, 500);
    }
  });
});

// ── 10. 结果列表排序（失败/没来得及做/冲突排前，成功折叠成一行）+ FlatList 虚拟化（不截断前 30 条） ──
await check('10. result list sorts failures/not_attempted/conflicts first, folds successes, and virtualizes without 30-item slice', () => {
  const fn = (batchMod as any).partitionAndSortBatchResults;
  assert.equal(typeof fn, 'function', 'must export partitionAndSortBatchResults');
  const rows: BatchSecretGrantCellResult[] = [
    { vault_key: 'K_OK1', target_type: 'node', target_id: 'n1', ok: true, created: true },
    { vault_key: 'K_CONF', target_type: 'node', target_id: 'n1', ok: false, error: 'target_env_conflict' },
    { vault_key: 'K_NA', target_type: 'node', target_id: 'n1', ok: false, error: 'not_attempted' },
    { vault_key: 'K_FAIL', target_type: 'node', target_id: 'n1', ok: false, error: 'grant_write_failed' },
    { vault_key: 'K_OK2', target_type: 'node', target_id: 'n2', ok: true, unchanged: true },
  ];
  const { attentionRows, successRows } = fn(rows);
  assert.deepEqual(
    attentionRows.map((r: any) => r.vault_key),
    ['K_FAIL', 'K_NA', 'K_CONF'],
    'attention order must be failed -> not_attempted -> conflict',
  );
  assert.deepEqual(successRows.map((r: any) => r.vault_key), ['K_OK1', 'K_OK2']);

  const paneSrc = readFileSync(new URL('./HubBatchGrantPane.tsx', import.meta.url), 'utf8');
  assert(!paneSrc.includes('activeOutcome.results.slice(0, 30)'), 'must NOT truncate results at 30 items');
  assert(paneSrc.includes('hub-batch-results-list'), 'must render virtualized FlatList for results');
  assert(paneSrc.includes('hub-batch-success-toggle'), 'must fold successes behind collapsible toggle');
});

// ── 11. ScopedSecretsSection 按钮提升至模块级防 blur 吞点击 + scopedSecrets 界面零 Daemon 术语 ──
await check('11. ScopedActionButton stays hoisted outside Page (blur-safe) and scopedSecrets copy uses 所属机器/这台机器 without Daemon', () => {
  const scopedSrc = readFileSync(new URL('./ScopedSecretsSection.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const btnDeclIdx = scopedSrc.indexOf('function ScopedActionButton(');
  const pageDeclIdx = scopedSrc.indexOf('function Page(');
  assert(btnDeclIdx >= 0 && pageDeclIdx > btnDeclIdx, 'ScopedActionButton MUST be declared at module scope before Page() so input onBlur never remounts it');
  assert(!scopedSrc.slice(pageDeclIdx).includes('const Button ='), 'must not define inline Button component inside Page()');

  const i18nSrc = readFileSync(new URL('./i18n-scoped-secrets.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // Strip key names before ':' so only user-facing strings are checked for Daemon jargon
  const valuesOnly = i18nSrc.replace(/'scopedSecrets\.[^']+'\s*:/g, '');
  assert(!/\bdaemon\b/i.test(valuesOnly), `scopedSecrets UI copy must not expose Daemon jargon:\n${valuesOnly}`);
  assert(i18nSrc.includes('所属机器已确认保存') && i18nSrc.includes('这台机器') && i18nSrc.includes('不依赖所属机器'));

  const driveSrc = readFileSync(new URL('../tests/scoped-secrets/drive.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert(driveSrc.includes('page.mouse.down()') && driveSrc.includes('page.mouse.up()'), 'drive.mjs must cover real mouse.down -> blur -> mouse.up click regression');
});

// ── 12. (R4-#1) 登出/切账号/切网络/清数据后停止发剩余分段、409 重试、老 Hub 逐把与 legacy 推送（已发段不中断） ──
await check('12. logout/switch stops remaining chunks, 409 retries, old-Hub fallback, and legacy push without aborting in-flight chunk', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();

  // 12a: 5×200 = 1000 格分 5 段，第 1 段回来前登出 → 第 1 段自然完成，剩余 4 段与 legacy 推送一律不再发！
  let chunkPosts = 0;
  let chunk1CompletedOnServer = false;
  let releaseChunk1!: () => void;
  const waitChunk1 = new Promise<void>(r => { releaseChunk1 = r; });
  let chunk1Arrived!: () => void;
  const waitChunk1Arrived = new Promise<void>(r => { chunk1Arrived = r; });
  let legacyPushCalls = 0;

  await withFakeHub(async (req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      chunkPosts++;
      if (chunkPosts === 1) {
        chunk1Arrived();
        await waitChunk1;
        chunk1CompletedOnServer = true;
      }
      const results = body.vault_keys.flatMap((k: string) =>
        body.targets.map((t: any) => ({ vault_key: k, target_type: t.target_type, target_id: t.target_id, ok: true, created: true, legacy: true })),
      );
      return json(res, 200, {
        ok: true,
        network_id: 'net_12',
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: results.length,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_12', networkId: 'net_12', profileId: 'prof_12' };
    const keys5 = Array.from({ length: 5 }, (_, i) => `K_${i + 1}`);
    const targets200 = Array.from({ length: 200 }, (_, i) => targetNode(`n_${i + 1}`, `node-${i + 1}`)); // 1000 cells = 5 chunks
    const jobP = sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: keys5,
      targets: targets200,
      runLegacyPush: async () => {
        legacyPushCalls++;
        return { summaryText: 'pushed', cellOutcomes: {} };
      },
    });
    await waitChunk1Arrived;
    // 第 1 段还在跑时登出 / 清数据
    clearSwrMemoryCaches();
    // 放行第 1 段（已发出不中断）
    releaseChunk1();
    await jobP;
    assert.equal(chunk1CompletedOnServer, true, 'already-dispatched chunk 1 must not be aborted mid-flight');
    assert.equal(chunkPosts, 1, `chunks 2..5 MUST NOT be sent after logout (got ${chunkPosts} POSTs)`);
    assert.equal(legacyPushCalls, 0, 'legacy push MUST NOT run after logout');
    assert.equal(sessionMod.getBatchGrantSession(cfg), null, 'logged-out session must remain cleared');
  });

  // 12b: 409 等候期间登出 → 等候后不再发 409 重试
  sessionMod.resetAllBatchGrantSessionsForTest();
  let calls409 = 0;
  let hit409!: () => void;
  const waitHit409 = new Promise<void>(r => { hit409 = r; });
  await withFakeHub((req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      calls409++;
      if (calls409 === 1) {
        const results = body.vault_keys.flatMap((k: string) =>
          body.targets.map((t: any) => ({ vault_key: k, target_type: t.target_type, target_id: t.target_id, ok: true, created: true })),
        );
        return json(res, 200, { ok: true, summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 }, results, notified_count: results.length });
      }
      hit409();
      return json(res, 409, { ok: false, error: 'batch_in_progress' });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_12b', networkId: 'net_12', profileId: 'prof_12b' };
    const keys4 = ['K1', 'K2', 'K3', 'K4'];
    const targets100 = Array.from({ length: 100 }, (_, i) => targetNode(`n_${i}`, `node-${i}`)); // 400 cells = 2 chunks
    const jobP = sessionMod.startBatchGrantJob(cfg, { vaultKeys: keys4, targets: targets100, retry409DelayMs: 80 });
    await Promise.race([
      waitHit409,
      jobP.then(() => { throw new Error('expected chunk 2 to hit 409'); }),
    ]);
    // 等 20ms 确保已进入 409 等候 sleep 窗口后再登出，校验 sleep 唤醒后绝不再发重试 POST！
    await new Promise(r => setTimeout(r, 20));
    clearSwrMemoryCaches();
    await jobP;
    assert.equal(calls409, 2, `must NOT send 409 retry after logout (got ${calls409} POSTs)`);
  });

  // 12c: 老 Hub 逐把串行期间登出 → 第 1 把完成，第 2/3 把不再发
  sessionMod.resetAllBatchGrantSessionsForTest();
  let oldSinglePosts = 0;
  let releaseOld1!: () => void;
  const waitOld1 = new Promise<void>(r => { releaseOld1 = r; });
  let old1Arrived!: () => void;
  const waitOld1Arrived = new Promise<void>(r => { old1Arrived = r; });
  await withFakeHub(async (req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      return json(res, 404, { ok: false, error: 'not_found' });
    }
    if (req.url?.startsWith('/api/secrets/grants') && req.method === 'GET') {
      return json(res, 200, { ok: true, grants: [] });
    }
    if (req.url?.startsWith('/api/secrets/grants') && req.method === 'POST') {
      oldSinglePosts++;
      if (oldSinglePosts === 1) {
        old1Arrived();
        await waitOld1;
      }
      return json(res, 200, {
        ok: true,
        results: (body.targets || []).map((t: any) => ({ target_type: t.target_type, target_id: t.target_id, ok: true, created: true, grant_id: 'g_old' })),
        notified_count: 1,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_12c', networkId: 'net_12', profileId: 'prof_12c' };
    const jobP = sessionMod.startBatchGrantJob(cfg, { vaultKeys: ['K1', 'K2', 'K3'], targets: [targetNode('n1', 'node-1')] });
    await waitOld1Arrived;
    clearSwrMemoryCaches();
    releaseOld1();
    await jobP;
    assert.equal(oldSinglePosts, 1, `old-Hub fallback MUST stop sending remaining keys after logout (got ${oldSinglePosts})`);
  });
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 13. (R4-#2) 老节点推送失败（legacy_push_failed）重试只重做推送不再发授权，推送成功才算成功 ──
await check('13. retrying legacy_push_failed ONLY re-runs legacy push (no batch grant POST) and succeeds only when push succeeds', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  let batchPosts = 0;
  let pushCalls = 0;
  await withFakeHub((req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      batchPosts++;
      if (batchPosts === 1) {
        return json(res, 200, {
          ok: true,
          network_id: 'net_13',
          summary: { total: 1, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
          results: [{ vault_key: 'K_LEG', target_type: 'node', target_id: 'n_old', ok: true, created: true, legacy: true, grant_id: 'g_leg_1' }],
          notified_count: 0,
        });
      }
      // 如果错误地再发批量授权，Hub 会回 unchanged（正是旧版 bug 场景！）
      return json(res, 200, {
        ok: true,
        network_id: 'net_13',
        summary: { total: 1, created: 0, unchanged: 1, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [{ vault_key: 'K_LEG', target_type: 'node', target_id: 'n_old', ok: true, unchanged: true, grant_id: 'g_leg_1' }],
        notified_count: 0,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_13', networkId: 'net_13', profileId: 'prof_13' };
    const tOld = targetNode('n_old', 'old-node');

    // Round 1: Hub 授权成功，但旧节点推送失败
    const st1 = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K_LEG'],
      targets: [tOld],
      runLegacyPush: async () => {
        pushCalls++;
        return { summaryText: '失败 1 项', cellOutcomes: { 'K_LEG|node:n_old': { ok: false, error: '节点离线' } } };
      },
    });
    assert.equal(batchPosts, 1);
    assert.equal(pushCalls, 1);
    assert.equal(st1.outcome?.summary.failed, 1);
    assert.equal(st1.outcome?.results[0]?.error, 'legacy_push_failed');

    // Retry 1: 推送仍然失败 → 不能发 batch POST，也不能误变 unchanged，仍为 legacy_push_failed！
    const stRetryFail = await sessionMod.retryBatchGrantSession(cfg, [tOld], async () => {
      pushCalls++;
      return { summaryText: '仍失败 1 项', cellOutcomes: { 'K_LEG|node:n_old': { ok: false, error: '仍离线' } } };
    });
    assert.equal(batchPosts, 1, 'retrying legacy_push_failed MUST NOT call batch grant API again');
    assert.equal(pushCalls, 2, 'retrying legacy_push_failed MUST re-run legacy push');
    assert.equal(stRetryFail.outcome?.summary.failed, 1, 'failed push retry must stay failed');
    assert.equal(stRetryFail.outcome?.summary.unchanged, 0, 'failed push retry must NOT turn into unchanged');

    // Retry 2: 推送成功 → 仍不发 batch POST，现在真正变为 created=1, failed=0！
    const stRetryOk = await sessionMod.retryBatchGrantSession(cfg, [tOld], async () => {
      pushCalls++;
      return { summaryText: '推送成功', cellOutcomes: { 'K_LEG|node:n_old': { ok: true } } };
    });
    assert.equal(batchPosts, 1, 'second legacy_push_failed retry MUST STILL NOT call batch grant API');
    assert.equal(pushCalls, 3, 'legacy push must have been called a 3rd time');
    assert.equal(stRetryOk.outcome?.summary.created, 1, 'cell becomes created only after push succeeds');
    assert.equal(stRetryOk.outcome?.summary.failed, 0);
  });

  const scopedSrc = readFileSync(new URL('./ScopedSecretsSection.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert(
    scopedSrc.includes('retryBatchGrantSession') && scopedSrc.includes('startBatchGrantJob'),
    'ScopedSecretsSection must delegate vault grant execution and legacy_push_failed retries through secret-batch-session',
  );
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 14. (R4-#3) 核对对照提交前 grants 快照分清 unchanged / created / 无快照 applied 不计新增 + 旧版节点补推送 / 未知版本提示 ──
await check('14. reconciliation uses preSubmitGrants to separate unchanged vs created, avoids counting snapshot-less applied as created, pushes reconciled legacy nodes, and flags unknown versions', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const preExisting: SecretGrantRecord = {
    grant_id: 'g_pre_old',
    network_id: 'net_14',
    vault_key: 'K_OLD',
    target_type: 'node',
    target_id: 'n_1',
    target_alias: 'node-1',
    target_env_name: 'K_OLD',
    status: 'active',
    vault_version: 1,
    vault_fingerprint: null,
    synced_version: 1,
    sync_state: 'synced',
    last_activation: null,
    last_error: null,
    node_grants_capable: true,
    granted_by: 'u1',
    expires_at: null,
    created_at: Date.now() - 60_000,
    updated_at: Date.now() - 60_000,
    last_synced_at: Date.now() - 60_000,
  };
  const hubGrants: SecretGrantRecord[] = [preExisting];
  const pushedLegacyKeys: string[] = [];

  await withFakeHub(async (req, _body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      // 模拟超时前 Hub 已经写入了 K_NEW_LEGACY（确认旧版）和 K_NEW_UNKNOWN（未知版本）
      hubGrants.push(
        {
          ...preExisting,
          grant_id: 'g_new_leg',
          vault_key: 'K_NEW_LEGACY',
          target_env_name: 'K_NEW_LEGACY',
          node_grants_capable: false,
        },
        {
          ...preExisting,
          grant_id: 'g_new_unk',
          vault_key: 'K_NEW_UNKNOWN',
          target_env_name: 'K_NEW_UNKNOWN',
          node_grants_capable: undefined as any,
        },
      );
      await new Promise(r => setTimeout(r, 350));
      if (!res.writableEnded) json(res, 200, { ok: true });
      return;
    }
    if (req.url?.startsWith('/api/secrets/grants') && req.method === 'GET') {
      return json(res, 200, { ok: true, grants: hubGrants });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_14', networkId: 'net_14', profileId: 'prof_14' };
    const t1 = targetNode('n_1', 'node-1');

    // 14a: 带 preSubmitGrants 快照提交 24h 批量授权（用户已明确勾选确认旧版目标 t1 允许无到期同步）→ 超时后核对
    const st: any = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K_OLD', 'K_NEW_LEGACY', 'K_NEW_UNKNOWN'],
      targets: [t1],
      ttlSeconds: 86400,
      confirmedLegacyTargetIds: [t1.id],
      timeoutMs: 70,
      preSubmitGrants: [preExisting],
      runLegacyPush: async cells => {
        const cellOutcomes: Record<string, { ok: boolean }> = {};
        for (const c of cells) {
          pushedLegacyKeys.push(c.vault_key);
          cellOutcomes[`${c.vault_key}|${c.target_type}:${c.target_id}`] = { ok: true };
        }
        return { summaryText: 'reconcile legacy push ok', cellOutcomes };
      },
    } as any);

    const rOld = st.outcome.results.find((r: any) => r.vault_key === 'K_OLD');
    const rLeg = st.outcome.results.find((r: any) => r.vault_key === 'K_NEW_LEGACY');
    const rUnk = st.outcome.results.find((r: any) => r.vault_key === 'K_NEW_UNKNOWN');

    assert.equal(rOld?.unchanged, true, `pre-existing K_OLD MUST reconcile as unchanged, got: ${JSON.stringify(rOld)}`);
    assert.equal(rOld?.created, false, 'pre-existing K_OLD MUST NOT be marked created');
    assert.equal(rLeg?.created, true, 'newly appeared K_NEW_LEGACY MUST be marked created');
    assert.deepEqual(pushedLegacyKeys, ['K_NEW_LEGACY'], 'reconciled legacy node MUST receive compensating legacy push (and pre-existing K_OLD MUST NOT)');
    assert.equal(rUnk?.created, true, 'newly appeared K_NEW_UNKNOWN MUST be marked created');
    assert.equal(rUnk?.reconcileLegacyUnknown, true, 'target with unknown node_grants_capable MUST be flagged for UI hint');
    assert.equal(st.outcome.summary.unchanged, 1, 'summary.unchanged must be 1');
    assert.equal(st.outcome.summary.created, 2, 'summary.created must be 2 (not 3)');

    // 14b: 无 preSubmitGrants 快照时核对 → 标「已生效」但不计入 created！
    const noSnap = await (batchMod.reconcileUnknownBatchCells as any)(cfg, [{ vaultKey: 'K_OLD', target: t1 }], { preSubmitGrants: null });
    const rowNoSnap = noSnap.results[0];
    assert.equal(rowNoSnap.ok, true);
    assert.equal(rowNoSnap.created, false, 'without preSubmitGrants, reconciled applied cell MUST NOT be marked created');
    assert(batchMod.batchCellOutcomeLabel(rowNoSnap).includes('已生效'), `must label 已生效, got: ${batchMod.batchCellOutcomeLabel(rowNoSnap)}`);
    const sumNoSnap = batchMod.summarizeBatchResults(noSnap.results);
    assert.equal(sumNoSnap.created, 0, 'without preSubmitGrants, summary.created MUST be 0');
  });
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 15. (R4-#4) 断网/超时后 <25s 重读未见生效先标「还不确定」，满 25s 后再读才定「没生效」 ──
await check('15. reconcile waits full 25s settle window before declaring missing cells not_applied', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  assert.equal((batchMod as any).RECONCILE_SETTLE_WINDOW_MS, 25_000, 'must export RECONCILE_SETTLE_WINDOW_MS = 25000');

  const hubGrants: SecretGrantRecord[] = [];
  await withFakeHub(async (req, _body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      hubGrants.push({
        grant_id: 'g_done_15',
        network_id: 'net_15',
        vault_key: 'K_DONE',
        target_type: 'node',
        target_id: 'n_1',
        target_alias: 'node-1',
        target_env_name: 'K_DONE',
        status: 'active',
        vault_version: 1,
        vault_fingerprint: null,
        synced_version: 1,
        sync_state: 'synced',
        last_activation: null,
        last_error: null,
        node_grants_capable: true,
        granted_by: 'u1',
        expires_at: null,
        created_at: Date.now(),
        updated_at: Date.now(),
        last_synced_at: Date.now(),
      });
      await new Promise(r => setTimeout(r, 350));
      if (!res.writableEnded) json(res, 200, { ok: true });
      return;
    }
    if (req.url?.startsWith('/api/secrets/grants') && req.method === 'GET') {
      return json(res, 200, { ok: true, grants: hubGrants });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_15', networkId: 'net_15', profileId: 'prof_15' };
    const t1 = targetNode('n_1', 'node-1');

    // 超时发生在 ~70ms（远小于 25s）：K_DONE 已生效，但 K_MISSING 必须先标「还不确定」！
    const stEarly: any = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K_DONE', 'K_MISSING'],
      targets: [t1],
      timeoutMs: 70,
      preSubmitGrants: [],
    } as any);
    const kDone = stEarly.outcome.results.find((r: any) => r.vault_key === 'K_DONE');
    const kMissEarly = stEarly.outcome.results.find((r: any) => r.vault_key === 'K_MISSING');
    assert.equal(kDone?.ok, true, 'already-written K_DONE should confirm immediately');
    assert.equal(kMissEarly?.reconciled, 'uncertain', `missing cell <25s after submit MUST stay uncertain, got: ${JSON.stringify(kMissEarly)}`);
    assert.equal(stEarly.hasUncertain, true, 'hasUncertain must stay true before 25s settle window');
    assert.equal(batchMod.extractRetryableBatchCells(stEarly.outcome.results).count, 0, 'must NOT allow retry before 25s settle window');

    // 10s 时重读：仍 <25s，K_MISSING 仍为 uncertain
    const stAt10s = await (sessionMod.reconcileBatchGrantSession as any)(cfg, { nowMs: stEarly.startedAt + 10_000 });
    const kMiss10s = stAt10s.outcome.results.find((r: any) => r.vault_key === 'K_MISSING');
    assert.equal(kMiss10s?.reconciled, 'uncertain', 'missing cell at 10s (<25s) MUST still be uncertain');
    assert.equal(stAt10s.hasUncertain, true);

    // 26s 后再读：已过 25s 结算窗口，K_MISSING 正式定为 not_applied（没生效，可重试）
    const stAt26s = await (sessionMod.reconcileBatchGrantSession as any)(cfg, { nowMs: stEarly.startedAt + 26_000 });
    const kMiss26s = stAt26s.outcome.results.find((r: any) => r.vault_key === 'K_MISSING');
    assert.equal(kMiss26s?.reconciled, 'not_applied', `missing cell >=25s after submit MUST resolve to not_applied, got: ${JSON.stringify(kMiss26s)}`);
    assert.equal(stAt26s.hasUncertain, false);
    assert.equal(batchMod.extractRetryableBatchCells(stAt26s.outcome.results).count, 1);
  });
  sessionMod.resetAllBatchGrantSessionsForTest();
});

// ── 16. (R4-#5) 冲突/结果行不截断密钥名和目标名（允许换行，不加 numberOfLines={1}） ──
await check('16. result row wraps key and target names without single-line ellipsis truncation', () => {
  const paneSrc = readFileSync(new URL('./HubBatchGrantPane.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = paneSrc.indexOf('const MemoResultRow =');
  const end = paneSrc.indexOf('export interface HubBatchGrantPaneProps');
  assert(start >= 0 && end > start, 'MemoResultRow must exist');
  const memoBlock = paneSrc.slice(start, end);
  assert(!memoBlock.includes('numberOfLines={1}'), 'MemoResultRow MUST NOT truncate key/target names with numberOfLines={1}');
});

// ── 17. (R4-③ 顺手) 重试后合并保留上一轮已成功/不变/冲突的结果格 ──
await check('17. retry merges updated cells into previous round results so earlier successes stay visible', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  let call = 0;
  await withFakeHub((req, body, res) => {
    if (req.url?.startsWith('/api/secrets/grants/batch') && req.method === 'POST') {
      call++;
      if (call === 1) {
        return json(res, 200, {
          ok: true,
          network_id: 'net_17',
          summary: { total: 2, created: 1, unchanged: 0, conflicts: 0, failed: 1, not_attempted: 0 },
          results: [
            { vault_key: 'K1', target_type: 'node', target_id: 'n_1', ok: true, created: true, grant_id: 'g_1' },
            { vault_key: 'K2', target_type: 'node', target_id: 'n_1', ok: false, error: 'grant_write_failed', message: '临时超时' },
          ],
          notified_count: 1,
        });
      }
      assert.deepEqual(body.vault_keys, ['K2'], 'retry must only send failed K2');
      return json(res, 200, {
        ok: true,
        network_id: 'net_17',
        summary: { total: 1, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [
          { vault_key: 'K2', target_type: 'node', target_id: 'n_1', ok: true, created: true, grant_id: 'g_2' },
        ],
        notified_count: 1,
      });
    }
    json(res, 404, { ok: false, error: 'not_found' });
  }, async serverUrl => {
    const cfg: HubConfig = { serverUrl, token: 'tok_17', networkId: 'net_17', profileId: 'prof_17' };
    const t1 = targetNode('n_1', 'node-1');
    await sessionMod.startBatchGrantJob(cfg, { vaultKeys: ['K1', 'K2'], targets: [t1] });
    const merged = await sessionMod.retryBatchGrantSession(cfg, [t1]);
    assert.equal(merged.outcome?.results.length, 2, `merged results MUST keep round-1 K1 + retried K2, got ${merged.outcome?.results.length}`);
    assert.equal(merged.outcome?.summary.total, 2);
    assert.equal(merged.outcome?.summary.created, 2, 'merged summary.created must include round-1 K1 + retried K2');
    assert.equal(merged.outcome?.summary.failed, 0);
  });
  sessionMod.resetAllBatchGrantSessionsForTest();
});

console.log(`${passed}/${passed + failed} secret-group-batch-contracts checks passed`);
if (failed > 0) process.exit(1);
