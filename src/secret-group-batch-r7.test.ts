// Round-7 TDD regression tests for #5924 PR C:
//   1. Unconfirmed legacy node blocked on finite TTL auto-revokes newly created grant (created===true && grant_id),
//      so switching to permanent (ttlSeconds: null) and re-submitting creates fresh grant and pushes exactly once.
//   2. If revoke fails (HTTP 500), mark `legacy_no_expiry_cleanup_failed` with exact user copy and exclude from one-click retry.
//   3. Never revoke `reconciled: 'applied'` (no preSubmitGrants snapshot), `unchanged`, or `inherited` grants (0 DELETE calls);
//      DO revoke `reconciled: 'created'` when preSubmitGrants proves creation in this round.
//   4. When shouldStop() becomes true (logout/network switch), do NOT issue revoke requests.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { HubConfig, SecretGrantRecord } from './api';
import type { VaultDistributeTarget } from './vault-distribution';

interface RecordedReq {
  method: string;
  pathname: string;
  url: string;
  body: any;
}

interface FakeHub {
  baseUrl: string;
  requests: RecordedReq[];
  close: () => Promise<void>;
}

async function startFakeHub(
  handler: (req: RecordedReq, res: http.ServerResponse) => void | Promise<void>,
): Promise<FakeHub> {
  const requests: RecordedReq[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const rec: RecordedReq = {
      method: req.method || 'GET',
      pathname: parsed.pathname,
      url: req.url || '/',
      body,
    };
    requests.push(rec);
    await handler(rec, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind fake hub');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function makeTarget(id: string, kind: 'node' | 'daemon', alias: string, extra: Partial<VaultDistributeTarget> = {}): VaultDistributeTarget {
  return { id: `${kind}:${id}`, kind, nodeId: id, alias, daemonId: null, online: true, ...extra };
}

function makeGrant(overrides: Partial<SecretGrantRecord>): SecretGrantRecord {
  const now = Date.now();
  return {
    grant_id: overrides.grant_id ?? 'g_1',
    network_id: overrides.network_id ?? 'net_r7',
    vault_key: overrides.vault_key ?? 'K1',
    target_type: overrides.target_type ?? 'node',
    target_id: overrides.target_id ?? 'n_unk',
    target_alias: overrides.target_alias ?? '老节点',
    target_env_name: overrides.target_env_name ?? overrides.vault_key ?? 'K1',
    status: overrides.status ?? 'active',
    vault_version: 1,
    vault_fingerprint: null,
    synced_version: 1,
    sync_state: 'synced',
    last_activation: null,
    last_error: null,
    granted_by: 'u1',
    expires_at: overrides.expires_at ?? null,
    created_at: now - 10_000,
    updated_at: now - 10_000,
    last_synced_at: now - 10_000,
    ...overrides,
  };
}

const batchMod = await import('./secret-group-batch');
const sessionMod = await import('./secret-batch-session');

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (e: any) {
    console.error(`✗ ${name}\n  ${e?.stack || e}`);
    failed++;
  }
}

// ── R7-1. 拦下本轮新建的老节点授权后立即撤销 -> 改永久再提交不再 unchanged，而是 created 且旧推送恰 1 次 ──
await check('R7-1. Blocked newly-created legacy grant is auto-revoked so switching to permanent creates and pushes exactly once', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const unknownLegacyNode = makeTarget('n_unk_1', 'node', '能力未知老节点'); // grantsCapable: undefined
  assert.equal(unknownLegacyNode.grantsCapable, undefined);

  const activeGrants = new Map<string, SecretGrantRecord>();
  const revokedGrantIds: string[] = [];
  let seq = 0;

  const hub = await startFakeHub((req, res) => {
    if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
      return sendJson(res, 200, { ok: true, grants: [...activeGrants.values()] });
    }
    if (req.method === 'DELETE' && req.pathname.startsWith('/api/secrets/grants/')) {
      const gid = decodeURIComponent(req.pathname.slice('/api/secrets/grants/'.length));
      revokedGrantIds.push(gid);
      const existing = activeGrants.get(gid);
      activeGrants.delete(gid);
      return sendJson(res, 200, { ok: true, grant: existing ? { ...existing, status: 'revoked' } : { grant_id: gid, status: 'revoked' } });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      const keys: string[] = req.body.vault_keys || [];
      const targets: Array<{ target_type: 'node' | 'daemon'; target_id: string }> = req.body.targets || [];
      const results: any[] = [];
      let created = 0;
      let unchanged = 0;
      for (const vk of keys) {
        for (const t of targets) {
          const dup = [...activeGrants.values()].find(
            g => g.status === 'active' && g.target_type === t.target_type && g.target_id === t.target_id && g.target_env_name === vk,
          );
          if (dup && dup.vault_key === vk) {
            results.push({ vault_key: vk, target_type: t.target_type, target_id: t.target_id, ok: true, created: false, unchanged: true, grant_id: dup.grant_id });
            unchanged++;
          } else {
            const gid = `g_r7_${++seq}`;
            const rec = makeGrant({
              grant_id: gid,
              vault_key: vk,
              target_type: t.target_type,
              target_id: t.target_id,
              target_env_name: vk,
              expires_at: req.body.ttl_seconds ? Date.now() + req.body.ttl_seconds * 1000 : null,
              node_grants_capable: false,
            });
            activeGrants.set(gid, rec);
            results.push({ vault_key: vk, target_type: t.target_type, target_id: t.target_id, ok: true, created: true, legacy: true, grant_id: gid });
            created++;
          }
        }
      }
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r7',
        summary: { total: results.length, created, unchanged, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: 0,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r7_1', profileId: 'p_r7_1', networkId: 'net_r7' };
    let pushCalls = 0;
    const fakePush = async (cells: any[]) => {
      pushCalls += cells.length;
      const cellOutcomes: Record<string, { ok: boolean }> = {};
      for (const c of cells) cellOutcomes[`${c.vault_key}|${c.target_type}:${c.target_id}`] = { ok: true };
      return { summaryText: 'pushed', cellOutcomes };
    };

    // Round 1: finite TTL (24h), unconfirmed legacy node -> blocked, MUST revoke g_r7_1 on Hub, 0 pushes
    const st1 = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: fakePush,
    });
    assert.equal(pushCalls, 0, 'blocked finite-TTL legacy node must receive 0 pushes');
    assert.deepEqual(revokedGrantIds, ['g_r7_1'], 'blocked newly-created grant MUST be revoked immediately on Hub');
    assert.equal(activeGrants.size, 0, 'Hub must have 0 active grants left after cleanup revoke');
    assert.equal(st1.outcome?.results[0]?.ok, false);
    assert.equal(st1.outcome?.results[0]?.error, 'legacy_no_expiry');
    assert.equal(st1.outcome?.results[0]?.message, '这个节点不支持自动到期，授权没有下发');
    assert.equal(batchMod.extractRetryableBatchCells(st1.outcome!.results).count, 0);

    // Round 2: user follows hint and switches to permanent (ttlSeconds: null) -> MUST create (NOT unchanged!) and push exactly once!
    const st2 = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: null,
      preSubmitGrants: [],
      runLegacyPush: fakePush,
    });
    assert.equal(st2.phase, 'done');
    assert.equal(st2.outcome?.summary.created, 1, 're-submit as permanent MUST be created=1 (not deadlocked as unchanged)');
    assert.equal(st2.outcome?.summary.unchanged, 0, 're-submit as permanent MUST NOT be unchanged=1');
    assert.equal(st2.outcome?.results[0]?.created, true);
    assert.equal(pushCalls, 1, 're-submit as permanent MUST execute legacy push exactly once');
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R7-2. 撤销返回 HTTP 500 -> 标 legacy_no_expiry_cleanup_failed + 准确文案 + 不进一键重试 ──
await check('R7-2. Revoke failure (HTTP 500) marks legacy_no_expiry_cleanup_failed with exact copy and excludes from one-click retry', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const unknownLegacyNode = makeTarget('n_unk_2', 'node', '老节点B');
  let deleteCalls = 0;

  const hub = await startFakeHub((req, res) => {
    if (req.method === 'DELETE' && req.pathname.startsWith('/api/secrets/grants/')) {
      deleteCalls++;
      return sendJson(res, 500, { ok: false, error: 'internal_error' });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r7',
        summary: { total: 1, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [{ vault_key: 'K1', target_type: 'node', target_id: 'n_unk_2', ok: true, created: true, legacy: true, grant_id: 'g_fail_del' }],
        notified_count: 0,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r7_2', profileId: 'p_r7_2', networkId: 'net_r7' };
    let pushCalls = 0;
    const st = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: async () => {
        pushCalls++;
        return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk_2': { ok: true } } };
      },
    });
    assert.equal(pushCalls, 0);
    assert.equal(deleteCalls, 1, 'must attempt to revoke newly created grant once');
    const cell = st.outcome!.results[0];
    const expectedCopy = '这个节点不支持自动到期。授权记录没撤掉，请在授权列表里取消后再试';
    assert.equal(cell.ok, false);
    assert.equal(cell.created, false);
    assert.equal(cell.error, 'legacy_no_expiry_cleanup_failed', `expected legacy_no_expiry_cleanup_failed, got ${cell.error}`);
    assert.equal(cell.message, expectedCopy);
    assert.equal(batchMod.batchCellOutcomeLabel(cell), expectedCopy);
    assert.equal(batchMod.extractRetryableBatchCells(st.outcome!.results).count, 0, 'legacy_no_expiry_cleanup_failed MUST NOT enter one-click retry');
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R7-3. reconciled 'applied'（无快照）/ unchanged / inherited 一律 0 次撤销；reconciled 'created'（有快照）照常撤销 ──
await check('R7-3. Never revokes reconciled applied (no snapshot), unchanged, or inherited grants (0 DELETE calls); revokes reconciled created with snapshot', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const unknownLegacyNode = makeTarget('n_unk_3', 'node', '老节点C', { daemonId: 'd_parent' });
  let mode: 'timeout_applied' | 'unchanged' | 'inherited' | 'timeout_created' = 'timeout_applied';
  let hubGrants: SecretGrantRecord[] = [];
  const revokedIds: string[] = [];

  const hub = await startFakeHub((req, res) => {
    if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
      return sendJson(res, 200, { ok: true, grants: hubGrants });
    }
    if (req.method === 'DELETE' && req.pathname.startsWith('/api/secrets/grants/')) {
      const gid = decodeURIComponent(req.pathname.slice('/api/secrets/grants/'.length));
      revokedIds.push(gid);
      return sendJson(res, 200, { ok: true, grant: { grant_id: gid, status: 'revoked' } });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      if (mode === 'timeout_applied') {
        hubGrants = [makeGrant({ grant_id: 'g_applied_unknown_origin', vault_key: 'K1', target_id: 'n_unk_3', node_grants_capable: false })];
        res.destroy();
        return;
      }
      if (mode === 'timeout_created') {
        hubGrants = [makeGrant({ grant_id: 'g_rec_created', vault_key: 'K1', target_id: 'n_unk_3', node_grants_capable: false })];
        res.destroy();
        return;
      }
      if (mode === 'unchanged') {
        return sendJson(res, 200, {
          ok: true,
          network_id: 'net_r7',
          summary: { total: 1, created: 0, unchanged: 1, conflicts: 0, failed: 0, not_attempted: 0 },
          results: [{ vault_key: 'K1', target_type: 'node', target_id: 'n_unk_3', ok: true, created: false, unchanged: true, legacy: true, grant_id: 'g_unchanged' }],
          notified_count: 0,
        });
      }
      if (mode === 'inherited') {
        return sendJson(res, 200, {
          ok: true,
          network_id: 'net_r7',
          summary: { total: 1, created: true, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
          results: [{ vault_key: 'K1', target_type: 'node', target_id: 'n_unk_3', ok: true, created: true, inherited: true, legacy: true, grant_id: 'g_inherited_daemon' }],
          notified_count: 0,
        });
      }
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r7_3', profileId: 'p_r7_3', networkId: 'net_r7' };
    let pushCalls = 0;
    const fakePush = async () => {
      pushCalls++;
      return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk_3': { ok: true } } };
    };

    // 3a: reconciled 'applied' (preSubmitGrants: null) -> MUST NOT revoke (0 DELETEs), 0 pushes, shows hint (not 已生效)
    mode = 'timeout_applied';
    const stApplied = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: null,
      runLegacyPush: fakePush,
    });
    assert.equal(pushCalls, 0);
    assert.equal(revokedIds.length, 0, `reconciled 'applied' MUST NOT be revoked! revoked=${JSON.stringify(revokedIds)}`);
    const cApp = stApplied.outcome!.results[0];
    assert.equal(cApp.ok, false);
    assert.equal(cApp.error, 'legacy_no_expiry');
    assert(!batchMod.batchCellOutcomeLabel(cApp).includes('已生效'), `blocked reconciled 'applied' label must not claim 已生效, got: ${batchMod.batchCellOutcomeLabel(cApp)}`);
    assert.equal(batchMod.extractRetryableBatchCells(stApplied.outcome!.results).count, 0);

    // 3b: unchanged -> 0 DELETEs, 0 pushes
    sessionMod.resetAllBatchGrantSessionsForTest();
    mode = 'unchanged';
    const stUnch = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: fakePush,
    });
    assert.equal(pushCalls, 0);
    assert.equal(revokedIds.length, 0, 'unchanged grant MUST NOT be revoked');
    assert.equal(stUnch.outcome?.results[0]?.unchanged, true);

    // 3c: inherited -> 0 DELETEs, 0 pushes
    sessionMod.resetAllBatchGrantSessionsForTest();
    mode = 'inherited';
    const stInh = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: fakePush,
    });
    assert.equal(pushCalls, 0);
    assert.equal(revokedIds.length, 0, 'inherited grant MUST NOT be revoked');
    assert.equal(stInh.outcome?.results[0]?.error, 'legacy_no_expiry');

    // 3d: reconciled 'created' WITH preSubmitGrants: [] -> proved created this round -> MUST revoke g_rec_created!
    sessionMod.resetAllBatchGrantSessionsForTest();
    mode = 'timeout_created';
    const stRecCreated = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: fakePush,
    });
    assert.equal(pushCalls, 0);
    assert.deepEqual(revokedIds, ['g_rec_created'], 'reconciled created with preSubmitGrants snapshot MUST be revoked');
    assert.equal(stRecCreated.outcome?.results[0]?.error, 'legacy_no_expiry');
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R7-4. shouldStop() 为真时不发撤销（包含批量在途切号 & 连续撤销中途切号） ──
await check('R7-4. shouldStop() prevents sending revoke calls (on logout/scope-switch mid-flight and between consecutive revokes)', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const unknownLegacyNode = makeTarget('n_unk_4', 'node', '老节点D');

  // 4a: scope stops while POST /api/secrets/grants/batch is in-flight -> 0 DELETE calls!
  let releasePost!: () => void;
  let postArrived!: () => void;
  const postArrivedP = new Promise<void>(r => { postArrived = r; });
  const waitPostP = new Promise<void>(r => { releasePost = r; });
  const revoked4a: string[] = [];

  const hub4a = await startFakeHub(async (req, res) => {
    if (req.method === 'DELETE' && req.pathname.startsWith('/api/secrets/grants/')) {
      revoked4a.push(req.pathname);
      return sendJson(res, 200, { ok: true, grant: { status: 'revoked' } });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      postArrived();
      await waitPostP;
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r7',
        summary: { total: 1, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [{ vault_key: 'K1', target_type: 'node', target_id: 'n_unk_4', ok: true, created: true, legacy: true, grant_id: 'g_stop_a' }],
        notified_count: 0,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub4a.baseUrl, token: 'utok_r7_4a', profileId: 'p_r7_4a', networkId: 'net_r7' };
    const jobP = sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
    });
    await postArrivedP;
    sessionMod.stopBatchGrantScope(cfg);
    releasePost();
    await jobP;
    assert.equal(revoked4a.length, 0, `shouldStop() true before cleanup MUST send 0 revokes, got ${revoked4a.length}`);
  } finally {
    await hub4a.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }

  // 4b: 2 blocked cells -> scope stops while revoke #1 is in-flight -> revoke #2 MUST NOT be sent!
  let releaseDel1!: () => void;
  let del1Arrived!: () => void;
  const del1ArrivedP = new Promise<void>(r => { del1Arrived = r; });
  const waitDel1P = new Promise<void>(r => { releaseDel1 = r; });
  const revoked4b: string[] = [];

  const hub4b = await startFakeHub(async (req, res) => {
    if (req.method === 'DELETE' && req.pathname.startsWith('/api/secrets/grants/')) {
      const gid = decodeURIComponent(req.pathname.slice('/api/secrets/grants/'.length));
      revoked4b.push(gid);
      if (revoked4b.length === 1) {
        del1Arrived();
        await waitDel1P;
      }
      return sendJson(res, 200, { ok: true, grant: { grant_id: gid, status: 'revoked' } });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r7',
        summary: { total: 2, created: 2, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [
          { vault_key: 'K1', target_type: 'node', target_id: 'n_unk_4', ok: true, created: true, legacy: true, grant_id: 'g_stop_b1' },
          { vault_key: 'K2', target_type: 'node', target_id: 'n_unk_4', ok: true, created: true, legacy: true, grant_id: 'g_stop_b2' },
        ],
        notified_count: 0,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub4b.baseUrl, token: 'utok_r7_4b', profileId: 'p_r7_4b', networkId: 'net_r7' };
    const jobP = sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1', 'K2'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
    });
    const arrivedOrTimeout = await Promise.race([
      del1ArrivedP.then(() => 'arrived' as const),
      jobP.then(() => 'finished_without_revoke' as const),
      new Promise<'timeout'>(r => setTimeout(() => r('timeout'), 1500)),
    ]);
    assert.equal(arrivedOrTimeout, 'arrived', `expected first revoke DELETE to arrive, got ${arrivedOrTimeout}`);
    sessionMod.stopBatchGrantScope(cfg);
    releaseDel1();
    await jobP;
    assert.deepEqual(revoked4b, ['g_stop_b1'], `shouldStop() mid-loop MUST stop remaining revokes, got ${JSON.stringify(revoked4b)}`);
  } finally {
    await hub4b.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

console.log(`\n${passed}/${passed + failed} Round-7 checks passed`);
if (failed > 0) process.exit(1);
