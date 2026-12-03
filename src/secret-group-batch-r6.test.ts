// #5924 PR C Round-6 回归测试（全部 4 处审查意见，1 & 3 使用假 Hub 真 HTTP 断言）：
//   1. 改变量名的单把授权禁止静默覆盖：previewBatchSecretGrants 支持 targetEnvName 按变量名查槽位，
//      异源冲突禁提交并写「这个名字已经给了 X，换个名字或先取消它」，同源已有算 unchanged 不提交；
//      提交前强制重读现有授权，冲突 / 已有时 POST /api/secrets/grants 次数严格为 0；
//   2. Hub 页重试 / 核对复用 session.targetEnvName：由 secret-batch-session 自己用 session.targetEnvName 建旧推送 runner，
//      HubBatchGrantPane 与 ScopedSecretsSection 两处均不传 runner / 变量名；
//   3. 能力未知老节点（grantsCapable: undefined）选限时有效期时，session 最后一道防线拦截旧推送：
//      0 次旧推、标 legacy_no_expiry、文案「这个节点不支持自动到期，授权没有下发」、不算成功、不进一键重试；
//      confirmedLegacyTargetIds 落入 session，重试与核对同样遵守；
//   4. HubBatchGrantPane.tsx 头部不再使用不准确的「纯搬迁」字样。
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { HubConfig, SecretGrantRecord } from './api';
import type { VaultDistributeTarget } from './vault-distribution';
import * as batchMod from './secret-group-batch';
import * as sessionMod from './secret-batch-session';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`✗ ${name}\n  ${err?.stack || err}`);
  }
}

interface RecordedRequest {
  method: string;
  pathname: string;
  query: string;
  body: any;
}

async function startFakeHub(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = undefined;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const rec: RecordedRequest = {
        method: req.method || 'GET',
        pathname: parsed.pathname,
        query: parsed.search,
        body,
      };
      requests.push(rec);
      void Promise.resolve(handler(rec, res)).catch(err => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(err) }));
        }
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function makeTarget(id: string, kind: 'node' | 'daemon', alias: string, extra: Partial<VaultDistributeTarget> = {}): VaultDistributeTarget {
  return { id: `${kind}:${id}`, kind, nodeId: id, alias, daemonId: null, ...extra };
}

function makeGrant(overrides: Partial<SecretGrantRecord>): SecretGrantRecord {
  return {
    grant_id: 'g_1',
    network_id: 'net_r6',
    vault_key: 'OTHER_KEY',
    target_type: 'node',
    target_id: 'n1',
    target_alias: '节点1',
    target_env_name: 'SHARED_ENV',
    status: 'active',
    sync_state: 'synced',
    synced_version: 1,
    vault_version: 1,
    delivery_mode: 'disk_0600',
    expires_at: null,
    created_at: Date.now() - 60_000,
    node_grants_capable: true,
    ...overrides,
  };
}

function parseAst(filePath: string): ts.SourceFile {
  const text = readFileSync(filePath, 'utf8');
  return ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

// ── R6-1. 改变量名防静默覆盖（假 Hub 真 HTTP：冲突与已有时 POST 次数严格为 0，提交前强制重读授权） ──
await check('R6-1. Custom targetEnvName checks slot by env name in preview & fresh pre-submit GET; conflict/unchanged makes 0 POSTs', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const node1 = makeTarget('n1', 'node', '研发节点', { grantsCapable: true });

  // 1a: previewBatchSecretGrants checks slot by targetEnvName (not vaultKey)
  const conflictGrants = [makeGrant({ vault_key: 'COMPANY_GITHUB_PAT', target_env_name: 'GITHUB_TOKEN', target_id: 'n1' })];
  const conflictPreview = (batchMod.previewBatchSecretGrants as any)(
    ['OPENAI_API_KEY'],
    [node1],
    [node1],
    conflictGrants,
    { targetEnvName: 'GITHUB_TOKEN' },
  );
  assert.equal(conflictPreview.conflicts, 1, `preview must detect conflict on targetEnvName=GITHUB_TOKEN, got ${JSON.stringify(conflictPreview)}`);
  assert.equal(conflictPreview.toCreate, 0, 'conflicting custom targetEnvName must have toCreate=0');
  assert.equal(conflictPreview.conflictDetails[0]?.conflictVaultKey, 'COMPANY_GITHUB_PAT');

  // Same vaultKey already active on targetEnvName -> unchanged, toCreate=0
  const sameGrants = [makeGrant({ vault_key: 'OPENAI_API_KEY', target_env_name: 'CUSTOM_OPENAI', target_id: 'n1' })];
  const samePreview = (batchMod.previewBatchSecretGrants as any)(
    ['OPENAI_API_KEY'],
    [node1],
    [node1],
    sameGrants,
    { targetEnvName: 'CUSTOM_OPENAI' },
  );
  assert.equal(samePreview.unchanged, 1, `same key on targetEnvName must count as unchanged, got ${JSON.stringify(samePreview)}`);
  assert.equal(samePreview.toCreate, 0, 'same key already active on targetEnvName must have toCreate=0');
  assert.equal(samePreview.conflicts, 0);

  // 1b: Real Fake Hub HTTP — stale cache passed empty preSubmitGrants=[], but Hub NOW has conflict!
  let currentHubGrants: SecretGrantRecord[] = [...conflictGrants];
  const hub = await startFakeHub((req, res) => {
    if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
      return sendJson(res, 200, { ok: true, grants: currentHubGrants });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants') {
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r6',
        grants: [makeGrant({
          grant_id: 'g_new_1',
          vault_key: req.body.vault_key,
          target_env_name: req.body.target_env_name,
          target_id: 'n1',
        })],
        notified_count: 1,
        legacy_targets: [],
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r6_1', profileId: 'p_r6_1', networkId: 'net_r6' };

    // Conflict on Hub: MUST do fresh GET /api/secrets/grants, MUST make 0 POST /api/secrets/grants!
    const stConflict = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['OPENAI_API_KEY'],
      targets: [node1],
      targetEnvName: 'GITHUB_TOKEN',
      ttlSeconds: 86_400,
      preSubmitGrants: [], // intentionally stale!
    });
    const postCountAfterConflict = hub.requests.filter(r => r.method === 'POST' && r.pathname.startsWith('/api/secrets/grants')).length;
    const getCountAfterConflict = hub.requests.filter(r => r.method === 'GET' && r.pathname === '/api/secrets/grants').length;
    assert.equal(getCountAfterConflict, 1, 'must re-read GET /api/secrets/grants before submitting custom targetEnvName');
    assert.equal(postCountAfterConflict, 0, `conflict on custom targetEnvName MUST make 0 POSTs, got ${postCountAfterConflict}`);
    assert.equal(stConflict.outcome?.summary.conflicts, 1);
    assert.equal(stConflict.outcome?.summary.created, 0);
    const conflictCell = stConflict.outcome?.results[0];
    assert(conflictCell && conflictCell.ok === false && conflictCell.error === 'target_env_conflict');
    assert.equal(
      batchMod.batchCellOutcomeLabel(conflictCell),
      '这个名字已经给了 COMPANY_GITHUB_PAT，换个名字或先取消它',
      `expected exact human conflict copy, got: ${batchMod.batchCellOutcomeLabel(conflictCell)}`,
    );

    // Same key already active on Hub: MUST also make 0 POSTs (never silently overwrite TTL) & mark unchanged!
    sessionMod.resetAllBatchGrantSessionsForTest();
    hub.requests.length = 0;
    currentHubGrants = [...sameGrants];
    const stSame = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['OPENAI_API_KEY'],
      targets: [node1],
      targetEnvName: 'CUSTOM_OPENAI',
      ttlSeconds: 86_400,
      preSubmitGrants: [], // intentionally stale!
    });
    const postCountAfterSame = hub.requests.filter(r => r.method === 'POST' && r.pathname.startsWith('/api/secrets/grants')).length;
    assert.equal(postCountAfterSame, 0, `already-active same key on custom targetEnvName MUST make 0 POSTs, got ${postCountAfterSame}`);
    assert.equal(stSame.outcome?.summary.unchanged, 1);
    assert.equal(stSame.outcome?.summary.created, 0);
    assert.equal(stSame.outcome?.results[0]?.unchanged, true);
    assert.equal(stSame.outcome?.results[0]?.created, false);

    // Free slot on Hub: makes 1 POST /api/secrets/grants with ttl_seconds=86400 & target_env_name='FRESH_ENV', marks created=true!
    sessionMod.resetAllBatchGrantSessionsForTest();
    hub.requests.length = 0;
    currentHubGrants = [];
    const stFree = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['OPENAI_API_KEY'],
      targets: [node1],
      targetEnvName: 'FRESH_ENV',
      ttlSeconds: 86_400,
      preSubmitGrants: [],
    });
    const postsFree = hub.requests.filter(r => r.method === 'POST' && r.pathname === '/api/secrets/grants');
    assert.equal(postsFree.length, 1);
    assert.equal(postsFree[0].body.target_env_name, 'FRESH_ENV');
    assert.equal(postsFree[0].body.ttl_seconds, 86_400);
    assert.equal(stFree.outcome?.summary.created, 1);
    assert.equal(stFree.outcome?.results[0]?.created, true);
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R6-2. session 自己用 session.targetEnvName 建旧推送 runner；Hub 页重试/核对不丢改名，页面不传 runner ──
await check('R6-2. Session builds legacy push runner using session.targetEnvName on submit, Hub retry, and Hub reconcile; panes do not pass runLegacyPush', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const setRunnerForTest = (sessionMod as any).setScopedSecretsRunnerForTest;
  assert.equal(typeof setRunnerForTest, 'function', 'must export setScopedSecretsRunnerForTest so session-owned runner can be tested end-to-end');

  // AST check: HubBatchGrantPane.tsx & ScopedSecretsSection.tsx must NOT import createLegacyPushRunner or pass runLegacyPush
  for (const rel of ['./HubBatchGrantPane.tsx', './ScopedSecretsSection.tsx']) {
    const ast = parseAst(fileURLToPath(new URL(rel, import.meta.url)));
    let foundRunnerImport = false;
    let foundRunLegacyProp = false;
    const visit = (node: ts.Node) => {
      if (ts.isImportSpecifier(node) && ((node.propertyName ?? node.name).text === 'createLegacyPushRunner')) {
        foundRunnerImport = true;
      }
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'runLegacyPush') {
        foundRunLegacyProp = true;
      }
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'runLegacyPush') {
        foundRunLegacyProp = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    assert.equal(foundRunnerImport, false, `${rel} must NOT import createLegacyPushRunner (session owns runner creation)`);
    assert.equal(foundRunLegacyProp, false, `${rel} must NOT pass runLegacyPush to session APIs`);
  }

  // Runtime test: start on node detail with targetEnvName='CUSTOM_OPENAI', fail push 1, then retry from Hub page with NO runner arg!
  const legacyNode = makeTarget('n_old_2', 'node', '旧版节点');
  let hubGrants: SecretGrantRecord[] = [];
  let postMode: 'ok' | 'timeout' = 'ok';
  let failNextGetGrants = false;
  const hub = await startFakeHub((req, res) => {
    if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
      if (failNextGetGrants) {
        failNextGetGrants = false;
        return sendJson(res, 503, { ok: false, error: 'service_unavailable' });
      }
      return sendJson(res, 200, { ok: true, grants: hubGrants });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants') {
      const created = makeGrant({
        grant_id: 'g_leg_2',
        vault_key: req.body.vault_key,
        target_env_name: req.body.target_env_name,
        target_id: 'n_old_2',
        node_grants_capable: false,
      });
      hubGrants = [created];
      if (postMode === 'timeout') {
        res.destroy();
        return;
      }
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r6_2',
        grants: [created],
        notified_count: 0,
        legacy_targets: [{ target_type: 'node', target_id: 'n_old_2', alias: '旧版节点' }],
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  const pushedWrites: Array<{ key: string; vaultKey?: string }> = [];
  let failNextPush = true;
  const restoreRunner = setRunnerForTest(async (_cfg: any, _scope: any, _sig: any, write?: any) => {
    if (!write) return { kind: 'ready', snapshot: { revision: 1, keys: [], pending: [] } };
    if (write.action === 'put') {
      pushedWrites.push({ key: write.key, vaultKey: write.vaultKey });
      if (failNextPush) {
        failNextPush = false;
        return { kind: 'unconfirmed' };
      }
      return { kind: 'ready', snapshot: { revision: 2, keys: [{ key: write.key, source: 'node' }], pending: [], activation: 'hot_applied' } };
    }
    return { kind: 'ready', snapshot: { revision: 2, keys: [], pending: [] } };
  });

  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r6_2', profileId: 'p_r6_2', networkId: 'net_r6_2' };

    // 1) Initial submit (no runLegacyPush passed!) -> pushes CUSTOM_OPENAI (fails first time)
    const st1 = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['OPENAI_API_KEY'],
      targets: [legacyNode],
      targetEnvName: 'CUSTOM_OPENAI',
      ttlSeconds: null,
      preSubmitGrants: [],
    });
    assert.equal(st1.outcome?.results[0]?.error, 'legacy_push_failed');
    assert.equal(pushedWrites.length, 1);
    assert.equal(pushedWrites[0].key, 'CUSTOM_OPENAI', 'initial legacy push must use session targetEnvName');
    assert.equal(pushedWrites[0].vaultKey, 'OPENAI_API_KEY');

    // 2) Hub page retries WITHOUT passing any runner or targetEnvName!
    const st2 = await sessionMod.retryBatchGrantSession(cfg, [legacyNode]);
    assert.equal(st2.phase, 'done');
    assert.equal(pushedWrites.length, 2);
    assert.equal(pushedWrites[1].key, 'CUSTOM_OPENAI', 'Hub page retry MUST push CUSTOM_OPENAI (session.targetEnvName), NOT OPENAI_API_KEY');
    assert.equal(pushedWrites[1].vaultKey, 'OPENAI_API_KEY');

    // 3) Timeout -> immediate reconcile inside startBatchGrantJob pushes CUSTOM_OPENAI
    sessionMod.resetAllBatchGrantSessionsForTest();
    hubGrants = [];
    pushedWrites.length = 0;
    postMode = 'timeout';
    const stTimeout = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['OPENAI_API_KEY'],
      targets: [legacyNode],
      targetEnvName: 'CUSTOM_OPENAI',
      ttlSeconds: null,
      preSubmitGrants: [],
    });
    assert.equal(stTimeout.phase, 'done', `expected reconciled done, got ${stTimeout.phase} (${stTimeout.error})`);
    assert.equal(pushedWrites.length, 1, 'reconciled legacy node must receive compensating push automatically');
    assert.equal(pushedWrites[0].key, 'CUSTOM_OPENAI', 'reconcile compensating push MUST use session.targetEnvName');
    assert.equal(pushedWrites[0].vaultKey, 'OPENAI_API_KEY');

    // 4) Timeout + temporary GET failure -> uncertain -> user later clicks 「重新核对」 on Hub page (reconcileBatchGrantSession with NO runner)
    sessionMod.resetAllBatchGrantSessionsForTest();
    hubGrants = [];
    pushedWrites.length = 0;
    postMode = 'timeout';
    // First GET is pre-submit check (200 []), then POST drops socket (writes hubGrants), then immediate reconcile GET returns 503 -> uncertain!
    let getSeq = 0;
    const origFail = failNextGetGrants;
    void origFail;
    const hub2 = await startFakeHub((req, res) => {
      if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
        getSeq++;
        if (getSeq === 2) return sendJson(res, 503, { ok: false, error: 'temporary_down' });
        return sendJson(res, 200, { ok: true, grants: hubGrants });
      }
      if (req.method === 'POST' && req.pathname === '/api/secrets/grants') {
        hubGrants = [makeGrant({
          grant_id: 'g_leg_2_manual',
          vault_key: req.body.vault_key,
          target_env_name: req.body.target_env_name,
          target_id: 'n_old_2',
          node_grants_capable: false,
        })];
        res.destroy();
        return;
      }
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    });
    try {
      const cfg2: HubConfig = { serverUrl: hub2.baseUrl, token: 'utok_r6_2b', profileId: 'p_r6_2b', networkId: 'net_r6_2' };
      const stUnc = await sessionMod.startBatchGrantJob(cfg2, {
        vaultKeys: ['OPENAI_API_KEY'],
        targets: [legacyNode],
        targetEnvName: 'CUSTOM_OPENAI',
        ttlSeconds: null,
        preSubmitGrants: [],
      });
      assert.equal(stUnc.hasUncertain, true, 'temporary GET 503 after timeout must leave session uncertain');
      assert.equal(pushedWrites.length, 0, 'must not push while uncertain');

      const stManualRec = await sessionMod.reconcileBatchGrantSession(cfg2);
      assert.equal(stManualRec?.phase, 'done', `manual Hub reconcile must complete, got ${stManualRec?.phase}`);
      assert.equal(pushedWrites.length, 1, 'manual Hub reconcile MUST trigger compensating legacy push');
      assert.equal(pushedWrites[0].key, 'CUSTOM_OPENAI', 'manual Hub reconcile MUST push cur.targetEnvName (CUSTOM_OPENAI), NOT OPENAI_API_KEY');
      assert.equal(pushedWrites[0].vaultKey, 'OPENAI_API_KEY');
    } finally {
      await hub2.close();
    }
  } finally {
    restoreRunner();
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R6-3. 能力未知老节点（grantsCapable: undefined）选限时有效期时 session 最后一道防线拦住旧推送 ──
await check('R6-3. Capability-unknown legacy node with finite TTL is blocked by session last-line gate (0 pushes, legacy_no_expiry, non-retryable, enforced on retry & reconcile)', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const unknownLegacyNode = makeTarget('n_unk', 'node', '老旧节点'); // grantsCapable is undefined!
  assert.equal(unknownLegacyNode.grantsCapable, undefined);

  let mode: 'batch_legacy' | 'retry_fail_then_legacy' | 'timeout_reconcile_legacy' = 'batch_legacy';
  let retryAttempt = 0;
  let hubGrants: SecretGrantRecord[] = [];

  const hub = await startFakeHub((req, res) => {
    if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
      return sendJson(res, 200, { ok: true, grants: hubGrants });
    }
    if (req.method === 'DELETE' && req.pathname.startsWith('/api/secrets/grants/')) {
      const gid = decodeURIComponent(req.pathname.slice('/api/secrets/grants/'.length));
      hubGrants = hubGrants.filter(g => g.grant_id !== gid);
      return sendJson(res, 200, { ok: true, grant: { grant_id: gid, status: 'revoked' } });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      if (mode === 'batch_legacy') {
        return sendJson(res, 200, {
          ok: true,
          network_id: 'net_r6_3',
          summary: { total: 1, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
          results: [{
            vault_key: 'K1',
            target_type: 'node',
            target_id: 'n_unk',
            ok: true,
            created: true,
            legacy: true,
            grant_id: 'g_unk_1',
          }],
          notified_count: 0,
        });
      }
      if (mode === 'retry_fail_then_legacy') {
        retryAttempt++;
        if (retryAttempt === 1) {
          return sendJson(res, 200, {
            ok: true,
            network_id: 'net_r6_3',
            summary: { total: 1, created: 0, unchanged: 0, conflicts: 0, failed: 1, not_attempted: 0 },
            results: [{
              vault_key: 'K1',
              target_type: 'node',
              target_id: 'n_unk',
              ok: false,
              error: 'grant_write_failed',
              message: '临时抖动',
            }],
            notified_count: 0,
          });
        }
        return sendJson(res, 200, {
          ok: true,
          network_id: 'net_r6_3',
          summary: { total: 1, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
          results: [{
            vault_key: 'K1',
            target_type: 'node',
            target_id: 'n_unk',
            ok: true,
            created: true,
            legacy: true,
            grant_id: 'g_unk_retry',
          }],
          notified_count: 0,
        });
      }
      if (mode === 'timeout_reconcile_legacy') {
        hubGrants = [makeGrant({
          grant_id: 'g_unk_rec',
          vault_key: 'K1',
          target_env_name: 'K1',
          target_id: 'n_unk',
          node_grants_capable: false,
        })];
        res.destroy();
        return;
      }
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r6_3', profileId: 'p_r6_3', networkId: 'net_r6_3' };

    // 3a: Initial submit with ttlSeconds=86400 and unconfirmed node -> 0 pushes, legacy_no_expiry, NOT retryable
    let pushCalls = 0;
    const stUnconfirmed = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: async () => {
        pushCalls++;
        return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk': { ok: true } } };
      },
    });
    assert.equal(pushCalls, 0, 'unconfirmed legacy node with finite TTL MUST receive 0 legacy pushes');
    const cell = stUnconfirmed.outcome?.results[0];
    assert(cell, 'expected result cell');
    assert.equal(cell.ok, false, 'legacy_no_expiry must NOT count as success');
    assert.equal(cell.created, false);
    assert.equal(cell.error, 'legacy_no_expiry');
    assert.equal(batchMod.batchCellOutcomeLabel(cell), '这个节点不支持自动到期，授权没有下发');
    assert.equal(stUnconfirmed.outcome?.summary.created, 0);
    assert.equal(stUnconfirmed.outcome?.summary.failed, 1);
    assert.equal(batchMod.extractRetryableBatchCells(stUnconfirmed.outcome!.results).count, 0, 'legacy_no_expiry must NOT enter one-click retry');
    const part = batchMod.partitionAndSortBatchResults(stUnconfirmed.outcome!.results);
    assert.equal(part.attentionRows.length, 1);
    assert.equal(part.successRows.length, 0);

    // 3b: Retry remembers confirmedLegacyTargetIds=[] from session -> STILL blocks push & marks legacy_no_expiry!
    sessionMod.resetAllBatchGrantSessionsForTest();
    mode = 'retry_fail_then_legacy';
    retryAttempt = 0;
    pushCalls = 0;
    await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: async () => {
        pushCalls++;
        return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk': { ok: true } } };
      },
    });
    const stRetry = await sessionMod.retryBatchGrantSession(cfg, [unknownLegacyNode], async () => {
      pushCalls++;
      return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk': { ok: true } } };
    });
    assert.equal(pushCalls, 0, 'retry MUST enforce session confirmedLegacyTargetIds and make 0 legacy pushes');
    assert.equal(stRetry.outcome?.results[0]?.error, 'legacy_no_expiry');
    assert.equal(batchMod.extractRetryableBatchCells(stRetry.outcome!.results).count, 0);

    // 3c: Reconcile after timeout remembers confirmedLegacyTargetIds=[] -> STILL blocks push & marks legacy_no_expiry!
    sessionMod.resetAllBatchGrantSessionsForTest();
    mode = 'timeout_reconcile_legacy';
    hubGrants = [];
    pushCalls = 0;
    const stRec = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: async () => {
        pushCalls++;
        return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk': { ok: true } } };
      },
    });
    assert.equal(pushCalls, 0, 'reconcile MUST enforce session confirmedLegacyTargetIds and make 0 legacy pushes');
    assert.equal(stRec.outcome?.results[0]?.error, 'legacy_no_expiry');
    assert.equal(batchMod.extractRetryableBatchCells(stRec.outcome!.results).count, 0);

    // 3d: When explicitly confirmed in confirmedLegacyTargetIds, push IS allowed!
    sessionMod.resetAllBatchGrantSessionsForTest();
    mode = 'batch_legacy';
    pushCalls = 0;
    const stConfirmed = await (sessionMod.startBatchGrantJob as any)(cfg, {
      vaultKeys: ['K1'],
      targets: [unknownLegacyNode],
      ttlSeconds: 86_400,
      confirmedLegacyTargetIds: ['node:n_unk'],
      preSubmitGrants: [],
      runLegacyPush: async () => {
        pushCalls++;
        return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk': { ok: true } } };
      },
    });
    assert.equal(pushCalls, 1, 'explicitly confirmed legacy target MUST be pushed');
    assert.equal(stConfirmed.outcome?.results[0]?.ok, true);
    assert.equal(stConfirmed.outcome?.summary.created, 1);
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R6-4. HubBatchGrantPane.tsx 文件头不再误称「纯搬迁」 ──
await check('R6-4. HubBatchGrantPane.tsx header accurately describes the extraction without inaccurate 纯搬迁 claim', () => {
  const header = readFileSync(fileURLToPath(new URL('./HubBatchGrantPane.tsx', import.meta.url)), 'utf8').split('\n').slice(0, 5).join('\n');
  assert(!header.includes('纯搬迁') && !/pure move/i.test(header), `HubBatchGrantPane.tsx header must not claim 纯搬迁/pure move, got:\n${header}`);
});

console.log(`\n${passed}/${passed + failed} Round-6 checks passed`);
if (failed > 0) process.exit(1);
