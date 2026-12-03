// Round-8 TDD regression tests for #5924 PR C:
//   HubSecretsPane single-key drawer (runDistribute) + session custom targetEnvName snapshot-ID guard.
//   Fake Hub implements real Hub secret-grants.ts:814-826 semantics:
//     same vault_key on an active (target, target_env_name) slot REUSES grant_id, mutates expires_at,
//     and returns that grant inside response `grants[]`.
//   a) Existing permanent grant + 24h + capability-unknown (grantsCapable: undefined) -> POST 0, DELETE 0, expires_at stays null
//   b) No existing grant + 24h + capability-unknown -> POST 1, DELETE 1
//   c) Pre-submit GET /api/secrets/grants fails (HTTP 500) -> DELETE 0, cleanup_failed copy
//   d) Snapshot grant_id guard: both single-key drawer & session custom targetEnvName treat grant_id seen in fresh snapshot as NOT newly created (0 DELETEs)
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
    grant_id: overrides.grant_id ?? 'g_perm_1',
    network_id: overrides.network_id ?? 'net_r8',
    vault_key: overrides.vault_key ?? 'K1',
    target_type: overrides.target_type ?? 'node',
    target_id: overrides.target_id ?? 'n_unk',
    target_alias: overrides.target_alias ?? '能力未知节点',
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
    created_at: now - 60_000,
    updated_at: now - 60_000,
    last_synced_at: now - 60_000,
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

// Helper: real Hub secret-grants.ts:814-826 POST /api/secrets/grants behavior
function createRealisticSingleGrantHub(initialGrants: SecretGrantRecord[], opts?: { failGetStatus?: number; forceReuseId?: string }) {
  const grants = new Map<string, SecretGrantRecord>();
  for (const g of initialGrants) grants.set(g.grant_id, { ...g });
  let seq = 0;
  const stats = { getCount: 0, postCount: 0, deleteIds: [] as string[] };

  const handler = (req: RecordedReq, res: http.ServerResponse) => {
    if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
      stats.getCount++;
      if (opts?.failGetStatus) {
        return sendJson(res, opts.failGetStatus, { ok: false, error: 'db_unavailable' });
      }
      return sendJson(res, 200, { ok: true, grants: [...grants.values()] });
    }
    if (req.method === 'DELETE' && req.pathname.startsWith('/api/secrets/grants/')) {
      const gid = decodeURIComponent(req.pathname.slice('/api/secrets/grants/'.length));
      stats.deleteIds.push(gid);
      const existing = grants.get(gid);
      grants.delete(gid);
      return sendJson(res, 200, { ok: true, grant: existing ? { ...existing, status: 'revoked' } : { grant_id: gid, status: 'revoked' } });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants') {
      stats.postCount++;
      const vaultKey: string = req.body.vault_key;
      const targetEnvName: string = req.body.target_env_name || vaultKey;
      const ttlSeconds: number | null = req.body.ttl_seconds ?? null;
      const targets: Array<{ target_type: 'node' | 'daemon'; target_id: string }> = req.body.targets || [];
      const outGrants: SecretGrantRecord[] = [];
      const legacyTargets: Array<{ target_type: 'node' | 'daemon'; target_id: string; alias: string }> = [];

      for (const t of targets) {
        // Real Hub secret-grants.ts:814-826: same key active on slot -> REUSE grant_id & UPDATE expires_at!
        const existingSame = [...grants.values()].find(
          g => g.status === 'active'
            && g.target_type === t.target_type
            && g.target_id === t.target_id
            && g.target_env_name === targetEnvName
            && g.vault_key === vaultKey,
        );
        if (existingSame) {
          existingSame.expires_at = ttlSeconds ? Date.now() + ttlSeconds * 1000 : null;
          existingSame.updated_at = Date.now();
          outGrants.push({ ...existingSame });
        } else {
          const gid = opts?.forceReuseId || `g_new_${++seq}`;
          const rec = makeGrant({
            grant_id: gid,
            vault_key: vaultKey,
            target_type: t.target_type,
            target_id: t.target_id,
            target_env_name: targetEnvName,
            expires_at: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
            node_grants_capable: false,
          });
          grants.set(gid, rec);
          outGrants.push({ ...rec });
        }
        legacyTargets.push({ target_type: t.target_type, target_id: t.target_id, alias: '能力未知节点' });
      }
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r8',
        grants: outGrants,
        legacy_targets: legacyTargets,
        notified_count: 0,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  };

  return { grants, stats, handler };
}

// ── R8-1 (a): 原有永久授权 + 选 24 小时 + 能力未知 -> 提交前排除，POST 0、DELETE 0、原授权 expires_at 仍为 null ──
await check('R8-1 (a). Single-key drawer excludes capability-unknown node with existing permanent grant before POST (POST 0, DELETE 0, expires_at stays null)', async () => {
  const execFn = (batchMod as any).executeSingleKeyDrawerDistribute;
  assert.equal(typeof execFn, 'function', 'must export executeSingleKeyDrawerDistribute');

  const permGrant = makeGrant({ grant_id: 'g_perm_1', vault_key: 'K1', target_id: 'n_unk', target_env_name: 'K1', expires_at: null });
  const sim = createRealisticSingleGrantHub([permGrant]);
  const hub = await startFakeHub(sim.handler);
  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r8_1', profileId: 'p_r8_1', networkId: 'net_r8' };
    const nUnk = makeTarget('n_unk', 'node', '能力未知节点'); // grantsCapable: undefined
    const ctrl = new AbortController();

    const res = await execFn(cfg, {
      vaultKey: 'K1',
      targetEnvName: 'K1',
      targets: [nUnk],
      ttlSeconds: 86_400,
      grantsSupported: true,
      confirmedLegacyTargetIds: [],
      signal: ctrl.signal,
    });

    assert.equal(sim.stats.getCount, 1, 'must fresh-read GET /api/secrets/grants before POST');
    assert.equal(sim.stats.postCount, 0, 'MUST NOT POST when capability-unknown node already has active grant on slot');
    assert.equal(sim.stats.deleteIds.length, 0, 'MUST NOT DELETE pre-existing permanent grant');
    assert.equal(sim.grants.get('g_perm_1')?.expires_at, null, 'pre-existing permanent grant expires_at MUST remain null');
    assert.equal(res.ok, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].message, '这个节点不支持自动到期，原来的授权没有动');
  } finally {
    await hub.close();
  }
});

// ── R8-2 (b): 原来没有授权 + 选 24 小时 + 能力未知 -> POST 1、DELETE 1 ──
await check('R8-2 (b). Single-key drawer with no prior grant + 24h + capability-unknown sends POST 1 and revokes newly created grant (DELETE 1)', async () => {
  const execFn = (batchMod as any).executeSingleKeyDrawerDistribute;
  assert.equal(typeof execFn, 'function', 'must export executeSingleKeyDrawerDistribute');

  const sim = createRealisticSingleGrantHub([]);
  const hub = await startFakeHub(sim.handler);
  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r8_2', profileId: 'p_r8_2', networkId: 'net_r8' };
    const nUnk = makeTarget('n_unk', 'node', '能力未知节点');
    const ctrl = new AbortController();

    const res = await execFn(cfg, {
      vaultKey: 'K1',
      targetEnvName: 'K1',
      targets: [nUnk],
      ttlSeconds: 86_400,
      grantsSupported: true,
      confirmedLegacyTargetIds: [],
      signal: ctrl.signal,
    });

    assert.equal(sim.stats.getCount, 1);
    assert.equal(sim.stats.postCount, 1, 'must POST once when slot was empty');
    assert.deepEqual(sim.stats.deleteIds, ['g_new_1'], 'must revoke newly created grant not in snapshot');
    assert.equal(sim.grants.size, 0, 'Hub must have 0 active grants after cleanup');
    assert.equal(res.ok, true);
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].errorKind, 'legacy_no_expiry');
    assert.equal(res.results[0].message, '这个节点不支持自动到期，授权没有下发');
  } finally {
    await hub.close();
  }
});

// ── R8-3 (c): 快照读失败 (500) -> 无论限时/永久均直接返回「读不到现有授权，请重试」，POST 0、DELETE 0 ──
await check('R8-3 (c). Single-key drawer aborts before POST when pre-submit snapshot GET fails (POST 0, DELETE 0, both finite TTL and permanent)', async () => {
  const execFn = (batchMod as any).executeSingleKeyDrawerDistribute;
  assert.equal(typeof execFn, 'function', 'must export executeSingleKeyDrawerDistribute');

  const permGrant = makeGrant({ grant_id: 'g_perm_c', vault_key: 'K1', target_id: 'n_unk', target_env_name: 'K1', expires_at: null });
  const sim = createRealisticSingleGrantHub([permGrant], { failGetStatus: 500 });
  const hub = await startFakeHub(sim.handler);
  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r8_3', profileId: 'p_r8_3', networkId: 'net_r8' };
    const nUnk = makeTarget('n_unk', 'node', '能力未知节点');

    for (const ttlSeconds of [86_400, null]) {
      const res = await execFn(cfg, {
        vaultKey: 'K1',
        targetEnvName: 'K1',
        targets: [nUnk],
        ttlSeconds,
        grantsSupported: true,
        confirmedLegacyTargetIds: [],
        signal: new AbortController().signal,
      });

      assert.equal(sim.stats.postCount, 0, `when snapshot GET fails (ttl=${ttlSeconds}), MUST issue 0 POSTs`);
      assert.equal(sim.stats.deleteIds.length, 0, `when snapshot GET fails (ttl=${ttlSeconds}), MUST issue 0 DELETEs`);
      assert.equal(sim.grants.get('g_perm_c')?.expires_at, null, 'pre-existing permanent grant expires_at must stay untouched');
      assert.equal(res.ok, false);
      assert.equal(res.error, '读不到现有授权，请重试');
      assert.deepEqual(res.results, []);
    }
    assert.equal(sim.stats.getCount, 2);
  } finally {
    await hub.close();
  }
});

// ── R8-4 (d): 快照 grant_id 比对守卫（单条抽屉 + session 改名分支），凡快照中出现过的 grant_id 一律不算新建且 0 撤销 ──
await check('R8-4 (d). Snapshot grant_id comparison prevents revoking any grant_id seen in pre-submit snapshot (drawer + session custom targetEnvName)', async () => {
  const execFn = (batchMod as any).executeSingleKeyDrawerDistribute;
  assert.equal(typeof execFn, 'function', 'must export executeSingleKeyDrawerDistribute');

  // 4a: Single-key drawer: snapshot contains grant_id 'g_reused_snap' (e.g., expired at boundary so not pre-excluded),
  // Hub POST returns grant_id 'g_reused_snap' -> MUST NOT revoke (0 DELETEs), mark cleanup_failed!
  const boundaryGrant = makeGrant({
    grant_id: 'g_reused_snap',
    vault_key: 'K1',
    target_id: 'n_unk',
    target_env_name: 'K1',
    status: 'active',
    expires_at: Date.now() - 5000, // already expired at read time, but grant_id is in snapshot
  });
  const simA = createRealisticSingleGrantHub([boundaryGrant], { forceReuseId: 'g_reused_snap' });
  const hubA = await startFakeHub(simA.handler);
  try {
    const cfg: HubConfig = { serverUrl: hubA.baseUrl, token: 'utok_r8_4a', profileId: 'p_r8_4a', networkId: 'net_r8' };
    const nUnk = makeTarget('n_unk', 'node', '能力未知节点');
    const res = await execFn(cfg, {
      vaultKey: 'K1',
      targetEnvName: 'K1',
      targets: [nUnk],
      ttlSeconds: 86_400,
      grantsSupported: true,
      confirmedLegacyTargetIds: [],
      signal: new AbortController().signal,
    });
    assert.equal(simA.stats.deleteIds.length, 0, 'drawer MUST NOT revoke any grant_id that appeared in pre-submit snapshot');
    assert.equal(res.results[0].errorKind, 'legacy_no_expiry_cleanup_failed');
  } finally {
    await hubA.close();
  }

  // 4b: session custom targetEnvName branch: freshGrantsRes contains 'g_fresh_seen', Hub POST returns 'g_fresh_seen'
  // -> MUST mark created=false, unchanged=true, and issue 0 DELETEs & 0 legacy pushes!
  sessionMod.resetAllBatchGrantSessionsForTest();
  const boundaryRenameGrant = makeGrant({
    grant_id: 'g_fresh_seen',
    vault_key: 'K1',
    target_id: 'n_unk',
    target_env_name: 'CUSTOM_R8',
    status: 'active',
    expires_at: Date.now() - 5000,
  });
  const simB = createRealisticSingleGrantHub([boundaryRenameGrant], { forceReuseId: 'g_fresh_seen' });
  const hubB = await startFakeHub(simB.handler);
  try {
    const cfg: HubConfig = { serverUrl: hubB.baseUrl, token: 'utok_r8_4b', profileId: 'p_r8_4b', networkId: 'net_r8' };
    const nUnk = makeTarget('n_unk', 'node', '能力未知节点');
    let pushes = 0;
    const st = await sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1'],
      targets: [nUnk],
      targetEnvName: 'CUSTOM_R8',
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: async () => {
        pushes++;
        return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_unk': { ok: true } } };
      },
    });
    assert.equal(simB.stats.postCount, 1);
    assert.equal(simB.stats.deleteIds.length, 0, 'session custom targetEnvName MUST NOT revoke grant_id seen in freshGrantsRes');
    assert.equal(pushes, 0, 'reused grant_id must not trigger legacy push');
    assert.equal(st.outcome?.results[0]?.created, false, 'grant_id seen in freshGrantsRes MUST NOT be marked created');
    assert.equal(st.outcome?.results[0]?.unchanged, true, 'grant_id seen in freshGrantsRes MUST be marked unchanged');
  } finally {
    await hubB.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R8-5: HubSecretsPane.tsx 单条抽屉直接复用 executeSingleKeyDrawerDistribute ──
await check('R8-5. HubSecretsPane.tsx delegates single-key runDistribute to executeSingleKeyDrawerDistribute', () => {
  const src = readFileSync(fileURLToPath(new URL('./HubSecretsPane.tsx', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  assert(src.includes('executeSingleKeyDrawerDistribute'), 'HubSecretsPane.tsx must call executeSingleKeyDrawerDistribute in runDistribute');
});

console.log(`\n${passed}/${passed + failed} Round-8 checks passed`);
if (failed > 0) process.exit(1);
