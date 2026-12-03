// #5924 PR C — 密钥分组 + 批量授权纯逻辑、持久化会话、防连点、漂移提示与老 Hub 回退单测
// run: bun src/secret-group-batch.test.ts
import assert from 'node:assert/strict';
import {
  createSecretGrantsBatchApi,
  fetchHubSecrets,
  updateSecretGroupApi,
  type BatchSecretGrantCellResult,
  type HubConfig,
  type HubNode,
  type HubSecretKey,
  type SecretGrantRecord,
} from './api';
import {
  ALL_GROUPS_FILTER,
  MAX_BATCH_CELLS,
  MAX_BATCH_KEYS,
  MAX_BATCH_TARGETS,
  UNGROUPED_FILTER,
  batchCellOutcomeLabel,
  batchLimitErrorText,
  detectBatchResultDrift,
  executeBatchSecretGrantsWithFallback,
  expandGroupToKeys,
  extractLegacyCellsForFallback,
  extractRetryableBatchCells,
  extractSecretGroups,
  filterVaultTargets,
  findSimilarGroupName,
  formatBatchConfirmSummary,
  formatBatchDisabledSubmitLabel,
  groupSecretRows,
  previewBatchSecretGrants,
  selectVisibleTargets,
  validateSecretGroupInput,
} from './secret-group-batch';
import {
  clearBatchGrantSession,
  getBatchGrantSession,
  resetAllBatchGrantSessionsForTest,
  startBatchGrantJob,
  subscribeBatchGrantSession,
} from './secret-batch-session';
import { vaultTargetsFromHubNodes, type VaultDistributeTarget } from './vault-distribution';

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
};

const cfg: HubConfig = {
  serverUrl: 'https://hub.example.invalid',
  token: 'utok_test',
  networkId: 'net_5924',
} as HubConfig;

const JARGON_RE = /\b(?:Daemon|TTL)\b|快照|别名映射/;

// ── 1. 分组名校验：NFC、40 码点上限、禁控/隐形字符/孤立代理项、防泄漏 ──
await test('group validation: NFC normalization, 40 Unicode code points, forbidden chars, lone surrogates, leak guard', () => {
  assert.deepEqual(validateSecretGroupInput('   '), { ok: true, normalized: null });
  const rNfc = validateSecretGroupInput('  Cafe\u0301 组  ');
  assert.equal(rNfc.ok, true);
  if (rNfc.ok) assert.equal(rNfc.normalized, 'Caf\u00e9 组');

  assert.equal(validateSecretGroupInput('🚀'.repeat(40)).ok, true);
  const r41 = validateSecretGroupInput('🚀'.repeat(41));
  assert.equal(r41.ok, false);
  if (!r41.ok) {
    assert.equal(r41.code, 'too_long');
    assert(!JARGON_RE.test(r41.message));
  }

  for (const s of ['a\nb', 'a\tb', 'a\u0000b', 'a\u200Bb', 'a\u202Eb', 'a\uFEFFb', 'a\u2028b', 'a\u2029b', 'a\u115Fb', 'a\u3164b', 'a\uFFA0b', 'bad\uD800pair']) {
    const r = validateSecretGroupInput(s);
    assert.equal(r.ok, false, `must reject forbidden input: ${JSON.stringify(s)}`);
    if (!r.ok) {
      assert.equal(r.code, 'invalid_chars');
      assert(!JARGON_RE.test(r.message));
    }
  }

  for (const leak of ['sk-proj-1234567890abcdef', 'ghp_1234567890abcdefghij', '-----BEGIN PRIVATE KEY-----']) {
    const r = validateSecretGroupInput(leak);
    assert.equal(r.ok, false, `must reject secret-like group: ${leak}`);
    if (!r.ok) {
      assert.equal(r.code, 'looks_like_secret');
      assert(!JARGON_RE.test(r.message));
    }
  }
});

// ── 2. 相近分组名提示（大小写不敏感 + NFKC 全半角兼容） ──
await test('similar group name hint: case-insensitive + NFKC fullwidth detection without false positives on exact match', () => {
  const existing = ['GitHub', '模型服务', 'AWS-Prod'];
  assert.equal(findSimilarGroupName('github', existing), 'GitHub');
  assert.equal(findSimilarGroupName('GITHUB', existing), 'GitHub');
  assert.equal(findSimilarGroupName('ＧｉｔＨｕｂ', existing), 'GitHub');
  assert.equal(findSimilarGroupName('ａｗｓ－ｐｒｏｄ', existing), 'AWS-Prod');
  assert.equal(findSimilarGroupName('GitHub', existing), null);
  assert.equal(findSimilarGroupName('  GitHub  ', existing), null);
  assert.equal(findSimilarGroupName('云存储', existing), null);
  assert.equal(findSimilarGroupName('   ', existing), null);
});

// ── 3. 老 Hub group_name 字段检测与分组折叠/筛选/整组展开 ──
await test('fetchHubSecrets detects groupSupported via group_name property presence and groups rows cleanly', async () => {
  const origFetch = globalThis.fetch;
  try {
    (globalThis as any).fetch = async () => new Response(JSON.stringify({
      ok: true,
      keys: [
        { key: 'OPENAI_API_KEY', updated_at: 1, group_name: '模型服务' },
        { key: 'GITHUB_TOKEN', updated_at: 2, group_name: 'GitHub' },
        { key: 'MISC_KEY', updated_at: 3, group_name: null },
      ],
    }), { status: 200 });
    const newRes = await fetchHubSecrets(cfg, { includeGrants: true });
    assert.equal(newRes.ok, true);
    if (newRes.ok) {
      assert.equal(newRes.groupSupported, true);
      assert.equal(newRes.keys[0].group_name, '模型服务');
      assert.equal(newRes.keys[2].group_name, null);
    }

    (globalThis as any).fetch = async () => new Response(JSON.stringify({
      ok: true,
      keys: [{ key: 'OPENAI_API_KEY', updated_at: 1 }],
    }), { status: 200 });
    const oldRes = await fetchHubSecrets(cfg, { includeGrants: true });
    assert.equal(oldRes.ok, true);
    if (oldRes.ok) {
      assert.equal(oldRes.groupSupported, false);
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  const rows: HubSecretKey[] = [
    { key: 'Z_UNGROUPED', updated_at: 1, group_name: null },
    { key: 'ANTHROPIC_KEY', updated_at: 1, group_name: '模型服务' },
    { key: 'OPENAI_KEY', updated_at: 1, group_name: '模型服务' },
    { key: 'GH_PAT', updated_at: 1, group_name: 'GitHub' },
    { key: 'A_UNGROUPED', updated_at: 1, group_name: null },
  ];
  const meta = extractSecretGroups(rows);
  assert.deepEqual(meta.groups.map(g => `${g.name}:${g.count}`), ['GitHub:1', '模型服务:2']);
  assert.equal(meta.ungroupedCount, 2);

  const allSections = groupSecretRows(rows, ALL_GROUPS_FILTER);
  assert.deepEqual(allSections.map(s => `${s.label}(${s.rows.length})`), ['GitHub(1)', '模型服务(2)', '未分组(2)']);
  assert.equal(allSections[2].isUngrouped, true);

  assert.deepEqual(groupSecretRows(rows, '模型服务')[0].rows.map(r => r.key), ['ANTHROPIC_KEY', 'OPENAI_KEY']);
  assert.deepEqual(groupSecretRows(rows, UNGROUPED_FILTER)[0].rows.map(r => r.key), ['A_UNGROUPED', 'Z_UNGROUPED']);
  assert.deepEqual(expandGroupToKeys(rows, '模型服务'), ['ANTHROPIC_KEY', 'OPENAI_KEY']);
  assert.deepEqual(expandGroupToKeys(rows, UNGROUPED_FILTER), ['A_UNGROUPED', 'Z_UNGROUPED']);
});

// ── 4. PATCH /api/secrets/:key/group API（严格 body、信号合并、中文人话错误） ──
await test('updateSecretGroupApi calls PATCH /group strictly, merges externalSignal, and translates errors cleanly', async () => {
  const origFetch = globalThis.fetch;
  try {
    let seenUrl = '';
    let seenMethod = '';
    let seenBody: any = null;
    (globalThis as any).fetch = async (url: string, init: any) => {
      seenUrl = url;
      seenMethod = init?.method;
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ ok: true, key: 'OPENAI_KEY', group_name: '模型服务', updated_at: 1700000000000 }), { status: 200 });
    };
    const ok = await updateSecretGroupApi(cfg, 'OPENAI_KEY', '模型服务');
    assert.equal(ok.ok, true);
    assert.equal(seenMethod, 'PATCH');
    assert(seenUrl.includes('/api/secrets/OPENAI_KEY/group'));
    assert.deepEqual(seenBody, { group_name: '模型服务' });

    const ext = new AbortController();
    (globalThis as any).fetch = async (_u: string, init: any) => {
      ext.abort();
      assert.equal(init?.signal?.aborted, true);
      throw new Error('aborted');
    };
    const aborted = await updateSecretGroupApi(cfg, 'OPENAI_KEY', '模型服务', ext.signal);
    assert.equal(aborted.ok, false);

    const errCases: Array<{ status: number; body: any; expectedCode: string; mustContain: string }> = [
      { status: 400, body: { ok: false, error: 'group_name_looks_like_secret' }, expectedCode: 'invalid', mustContain: '密钥' },
      { status: 400, body: { ok: false, error: 'group_name_contains_secret' }, expectedCode: 'invalid', mustContain: '密钥' },
      { status: 400, body: { ok: false, error: 'group_name_too_long', message: '分组名称最多 40 个字' }, expectedCode: 'invalid', mustContain: '40' },
      { status: 400, body: { ok: false, error: 'invalid_group_name', message: '分组名称包含不允许的特殊字符' }, expectedCode: 'invalid', mustContain: '特殊字符' },
      { status: 403, body: { ok: false, error: 'secret_owner_only' }, expectedCode: 'forbidden', mustContain: '所有者' },
      { status: 404, body: { ok: false, error: 'vault_key_missing' }, expectedCode: 'not_found', mustContain: '不存在' },
      { status: 404, body: { ok: false, error: 'not_found' }, expectedCode: 'unsupported', mustContain: '暂不支持' },
      { status: 503, body: { ok: false, error: 'vault_master_key_missing' }, expectedCode: 'unavailable', mustContain: '防泄漏' },
    ];
    for (const c of errCases) {
      (globalThis as any).fetch = async () => new Response(JSON.stringify(c.body), { status: c.status });
      const res = await updateSecretGroupApi(cfg, 'OPENAI_KEY', '测试组');
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, c.expectedCode);
        assert(res.error.includes(c.mustContain));
        assert(!JARGON_RE.test(res.error));
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ── 5. POST /api/secrets/grants/batch 权威契约：无 target_env_name、仅 404+not_found 允许回退、500 保留部分结果 ──
await test('createSecretGrantsBatchApi follows canonical PR B contract and strict 404+not_found fallback gate', async () => {
  const origFetch = globalThis.fetch;
  try {
    let sentBody: any = null;
    (globalThis as any).fetch = async (_u: string, init: any) => {
      sentBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({
        ok: true,
        network_id: 'net_5924',
        summary: { total: 2, created: 1, unchanged: 1, conflicts: 0, failed: 0, not_attempted: 0 },
        results: [
          { vault_key: 'K1', target_type: 'daemon', target_id: 'd_old', ok: true, created: true, legacy: true, grant_id: 'g1' },
          { vault_key: 'K2', target_type: 'daemon', target_id: 'd_old', ok: true, unchanged: true, grant_id: 'g0' },
        ],
        notified_count: 0,
      }), { status: 200 });
    };
    const rOk = await createSecretGrantsBatchApi(cfg, {
      vault_keys: ['K1', 'K2'],
      targets: [{ target_type: 'daemon', target_id: 'd_old' }],
      ttl_seconds: 86400,
    });
    assert.equal(rOk.ok, true);
    assert.equal('target_env_name' in sentBody, false);
    if (rOk.ok) {
      const legacyCells = extractLegacyCellsForFallback(rOk.results);
      assert.deepEqual(legacyCells.map(c => `${c.vault_key}:${c.target_id}`), ['K1:d_old']);
    }

    (globalThis as any).fetch = async () => new Response(JSON.stringify({ ok: false, error: 'not_found', path: '/api/secrets/grants/batch' }), { status: 404 });
    const r404NotFound = await createSecretGrantsBatchApi(cfg, { vault_keys: ['K1'], targets: [{ target_type: 'node', target_id: 'n_1' }] });
    assert.equal(r404NotFound.ok, false);
    if (!r404NotFound.ok) assert.equal(r404NotFound.fallbackAllowed, true);

    for (const nc of [
      { status: 404, body: { ok: false, error: 'vault_key_missing' } },
      { status: 400, body: { ok: false, error: 'batch_limit_exceeded' } },
      { status: 400, body: { ok: false, error: 'batch_alias_not_supported' } },
      { status: 403, body: { ok: false, error: 'secret_admin_required' } },
      { status: 409, body: { ok: false, error: 'batch_in_progress' } },
      { status: 503, body: { ok: false, error: 'secret_grants_schema_degraded' } },
    ]) {
      (globalThis as any).fetch = async () => new Response(JSON.stringify(nc.body), { status: nc.status });
      const res = await createSecretGrantsBatchApi(cfg, { vault_keys: ['K1'], targets: [{ target_type: 'node', target_id: 'n_1' }] });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.fallbackAllowed, false);
        assert(!JARGON_RE.test(res.error));
      }
    }

    (globalThis as any).fetch = async () => new Response(JSON.stringify({
      ok: false,
      error: 'secret_batch_failed',
      summary: { total: 2, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 1 },
      results: [
        { vault_key: 'K1', target_type: 'node', target_id: 'n_1', ok: true, created: true, grant_id: 'g1' },
        { vault_key: 'K2', target_type: 'node', target_id: 'n_1', ok: false, error: 'not_attempted' },
      ],
      notified_count: 1,
    }), { status: 500 });
    const r500 = await createSecretGrantsBatchApi(cfg, { vault_keys: ['K1', 'K2'], targets: [{ target_type: 'node', target_id: 'n_1' }] });
    assert.equal(r500.ok, false);
    if (!r500.ok) {
      assert.equal(r500.fallbackAllowed, false);
      assert.equal(r500.code, 'batch_failed');
      assert.equal(r500.partial?.summary.created, 1);
      assert.equal(r500.partial?.summary.not_attempted, 1);
      const retryable = extractRetryableBatchCells(r500.partial!.results);
      assert.deepEqual(retryable.vaultKeys, ['K2']);
      assert.deepEqual(retryable.targets, [{ target_type: 'node', target_id: 'n_1' }]);
      assert.equal(retryable.notAttemptedOnly, true);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ── 6. 老 Hub 回退：仅 404+not_found 触发，每 key 前重读 grants，跳过已有/冲突/宿主机继承 + 进度回调 ──
await test('executeBatchSecretGrantsWithFallback re-reads grants before each key, reports progress, skips direct/inherited/conflict, never falls back on 409', async () => {
  const targets: VaultDistributeTarget[] = [
    { id: 'node:n_same', kind: 'node', nodeId: 'n_same', alias: 'node-same', daemonId: null },
    { id: 'node:n_conf', kind: 'node', nodeId: 'n_conf', alias: 'node-conf', daemonId: null },
    { id: 'node:n_child', kind: 'node', nodeId: 'n_child', alias: 'node-child', daemonId: 'd_1' },
    { id: 'node:n_new', kind: 'node', nodeId: 'n_new', alias: 'node-new', daemonId: null },
  ];

  let grantReadCount = 0;
  const singleGrantCalls: Array<{ vault_key: string; targets: Array<{ target_type: string; target_id: string }> }> = [];
  const progressSteps: string[] = [];
  const origFetch = globalThis.fetch;
  try {
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (url.includes('/api/secrets/grants/batch')) {
        return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 });
      }
      if (url.includes('/api/secrets/grants') && (!init?.method || init.method === 'GET')) {
        grantReadCount++;
        const existingGrants: Partial<SecretGrantRecord>[] = [
          { grant_id: 'g_same', vault_key: 'K1', target_type: 'node', target_id: 'n_same', target_env_name: 'K1', status: 'active', expires_at: null },
          { grant_id: 'g_conf', vault_key: 'OTHER_KEY', target_type: 'node', target_id: 'n_conf', target_env_name: 'K1', status: 'active', expires_at: null },
          { grant_id: 'g_d_inh', vault_key: 'K1', target_type: 'daemon', target_id: 'd_1', target_env_name: 'K1', status: 'active', expires_at: null },
          { grant_id: 'g_d_conf', vault_key: 'ALIAS_KEY', target_type: 'daemon', target_id: 'd_1', target_env_name: 'K2', status: 'active', expires_at: null },
        ];
        return new Response(JSON.stringify({ ok: true, grants: existingGrants }), { status: 200 });
      }
      if (url.includes('/api/secrets/grants') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        singleGrantCalls.push({ vault_key: body.vault_key, targets: body.targets });
        return new Response(JSON.stringify({
          ok: true,
          grants: body.targets.map((t: any, i: number) => ({
            grant_id: `g_new_${body.vault_key}_${i}`,
            vault_key: body.vault_key,
            target_type: t.target_type,
            target_id: t.target_id,
            target_env_name: body.vault_key,
            status: 'active',
          })),
          notified_count: body.targets.length,
          legacy_targets: body.targets.filter((t: any) => t.target_id === 'n_new').map((t: any) => ({ ...t, alias: 'node-new' })),
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const out = await executeBatchSecretGrantsWithFallback(
      cfg,
      { vaultKeys: ['K1', 'K2'], targets, ttlSeconds: 7 * 86400 },
      undefined,
      { onProgress: p => progressSteps.push(`${p.completed}/${p.total}:${p.stage}`) },
    );
    assert.equal(out.ok, true);
    assert.equal(out.usedFallback, true);
    assert.equal(grantReadCount, 2);
    assert(progressSteps.length >= 2, `expected progress steps, got ${JSON.stringify(progressSteps)}`);
    assert.deepEqual(singleGrantCalls[0], { vault_key: 'K1', targets: [{ target_type: 'node', target_id: 'n_new' }] });
    assert.deepEqual(singleGrantCalls[1].targets.map(t => t.target_id), ['n_same', 'n_conf', 'n_new']);
    if (out.ok) {
      assert.deepEqual(out.summary, { total: 8, created: 4, unchanged: 2, conflicts: 2, failed: 0, not_attempted: 0 });
      const legacy = extractLegacyCellsForFallback(out.results);
      assert.deepEqual(legacy.map(c => `${c.vault_key}:${c.target_id}`), ['K1:n_new', 'K2:n_new']);
    }

    let postSingleHit = false;
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (url.includes('/api/secrets/grants/batch')) {
        return new Response(JSON.stringify({ ok: false, error: 'batch_in_progress' }), { status: 409 });
      }
      if (init?.method === 'POST') postSingleHit = true;
      return new Response('{}', { status: 200 });
    };
    const r409 = await executeBatchSecretGrantsWithFallback(cfg, { vaultKeys: ['K1'], targets: [targets[0]] });
    assert.equal(r409.ok, false);
    assert.equal(postSingleHit, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ── 7. 目标双下拉联合筛选、零项段隐藏、新增0禁用文案、childOverrides 明细与零术语 ──
await test('combined host+department dropdown filtering, zero-omitting summary, toCreate===0 disabled label, and expandable childOverrides', () => {
  const nodes: HubNode[] = [
    { node_id: 'd_1', alias: 'gpu-host-01', role: 'host_supervisor', server: '10.0.0.1' } as HubNode,
    { node_id: 'd_2', alias: 'mac-mini-02', role: 'host_supervisor', server: '10.0.0.2' } as HubNode,
    { node_id: 'n_1', alias: 'coder-alpha', role: 'agent', secret_grants_capable: true, lifecycle_daemon_node_id: 'd_1', department_id: 'dept_eng' } as HubNode,
    { node_id: 'n_2', alias: 'coder-beta', role: 'agent', secret_grants_capable: true, lifecycle_daemon_node_id: 'd_1', department_id: 'dept_ops' } as HubNode,
    { node_id: 'n_3', alias: 'ops-gamma', role: 'agent', secret_grants_capable: true, lifecycle_daemon_node_id: 'd_2', department_id: 'dept_ops' } as HubNode,
  ];
  const targets = vaultTargetsFromHubNodes(nodes);

  // 机器 + 部门双下拉可单独也可联合筛选
  assert.deepEqual(filterVaultTargets(targets, { hostId: 'd_1', departmentId: '', query: '' }).map(t => t.nodeId), ['d_1', 'n_1', 'n_2']);
  assert.deepEqual(filterVaultTargets(targets, { hostId: '', departmentId: 'dept_ops', query: '' }).map(t => t.nodeId), ['n_2', 'n_3']);
  assert.deepEqual(filterVaultTargets(targets, { hostId: 'd_1', departmentId: 'dept_ops', query: '' }).map(t => t.nodeId), ['n_2']);

  // 全选当前可见保留筛选外已选
  const merged = selectVisibleTargets(['node:n_3'], filterVaultTargets(targets, { hostId: 'd_1', departmentId: '', query: '' }));
  assert.deepEqual(merged.sort(), ['daemon:d_1', 'node:n_1', 'node:n_2', 'node:n_3']);

  const activeGrants: SecretGrantRecord[] = [
    { grant_id: 'g1', network_id: 'net_5924', vault_key: 'K1', target_type: 'daemon', target_id: 'd_1', target_alias: 'gpu-host-01', target_env_name: 'K1', status: 'active', vault_version: 1, vault_fingerprint: null, synced_version: 1, sync_state: 'synced', last_activation: null, last_error: null, node_grants_capable: true, granted_by: 'u1', expires_at: null, created_at: 1, updated_at: 1, last_synced_at: 1 },
    { grant_id: 'g2', network_id: 'net_5924', vault_key: 'OTHER', target_type: 'node', target_id: 'n_3', target_alias: 'ops-gamma', target_env_name: 'K2', status: 'active', vault_version: 1, vault_fingerprint: null, synced_version: 1, sync_state: 'synced', last_activation: null, last_error: null, node_grants_capable: true, granted_by: 'u1', expires_at: null, created_at: 1, updated_at: 1, last_synced_at: 1 },
    { grant_id: 'g3', network_id: 'net_5924', vault_key: 'K2', target_type: 'node', target_id: 'n_1', target_alias: 'coder-alpha', target_env_name: 'K2', status: 'active', vault_version: 1, vault_fingerprint: null, synced_version: 1, sync_state: 'synced', last_activation: null, last_error: null, node_grants_capable: true, granted_by: 'u1', expires_at: null, created_at: 1, updated_at: 1, last_synced_at: 1 },
  ];
  const selectedTargets = targets.filter(t => t.id === 'daemon:d_1' || t.id === 'node:n_3');
  const preview = previewBatchSecretGrants(['K1', 'K2'], selectedTargets, targets, activeGrants);
  assert.equal(preview.toCreate, 2);
  assert.equal(preview.unchanged, 1);
  assert.equal(preview.conflicts, 1);
  assert.equal(preview.childOverrideCount, 1);
  assert.deepEqual(preview.childOverrides, [{ nodeId: 'n_1', alias: 'coder-alpha', keys: ['K2'] }]);

  const summaryText = formatBatchConfirmSummary(preview);
  assert(summaryText.includes('新增 2 项'), summaryText);
  assert(summaryText.includes('已有 1 项不变（有效期和存储方式不改）'), summaryText);
  assert(summaryText.includes('冲突 1 项跳过'), summaryText);
  assert(summaryText.includes('有 1 台节点已有自己的设置，不受影响'), summaryText);
  assert(!JARGON_RE.test(summaryText));

  // 数字为 0 的段一律不显示（例如：全部已有授权，新增 0、冲突 0）
  const allUnchangedPreview = previewBatchSecretGrants(['K1'], [targets.find(t => t.id === 'daemon:d_1')!], targets, activeGrants);
  assert.equal(allUnchangedPreview.toCreate, 0);
  assert.equal(allUnchangedPreview.unchanged, 1);
  assert.equal(allUnchangedPreview.conflicts, 0);
  const zeroOmitted = formatBatchConfirmSummary(allUnchangedPreview);
  assert(!zeroOmitted.includes('新增 0'), `must omit 新增 0: ${zeroOmitted}`);
  assert(!zeroOmitted.includes('冲突 0'), `must omit 冲突 0: ${zeroOmitted}`);
  assert(zeroOmitted.includes('已有 1 项不变'), zeroOmitted);
  assert.equal(formatBatchDisabledSubmitLabel(allUnchangedPreview), '这些密钥都已授权，不用再授');

  // 单批自动分段上限：总格数 ≤ 2000 允许（如 12×30=360、5×400=2000），超过 2000 拒绝
  assert.equal(batchLimitErrorText(12, 30), null);
  assert.equal(batchLimitErrorText(5, 400), null);
  assert(batchLimitErrorText(6, 400)?.includes('2000'));
  assert.equal(MAX_BATCH_KEYS, 50);
  assert.equal(MAX_BATCH_TARGETS, 100);
  assert.equal(MAX_BATCH_CELLS, 200);

  for (const c of [
    { vault_key: 'K1', target_type: 'node', target_id: 'n_1', ok: true, created: true },
    { vault_key: 'K2', target_type: 'node', target_id: 'n_1', ok: true, unchanged: true, inherited: true },
    { vault_key: 'K3', target_type: 'node', target_id: 'n_1', ok: false, error: 'target_env_conflict', conflict_vault_key: 'OTHER', conflict_source: 'daemon' },
    { vault_key: 'K4', target_type: 'node', target_id: 'n_1', ok: false, error: 'not_attempted' },
    { vault_key: 'K5', target_type: 'node', target_id: 'n_1', ok: false, error: 'grant_write_failed' },
  ] as BatchSecretGrantCellResult[]) {
    const label = batchCellOutcomeLabel(c);
    assert(label.length > 0 && !JARGON_RE.test(label));
  }
});

// ── 8. 行为测试（Review ④）：切页/返回不中断并可看结果、进行中防连点、算完后他人改动触发「和刚才算的不一样」 ──
await test('behavioral session store: survives unmount/re-enter, blocks double submit, detects preview-vs-Hub drift', async () => {
  resetAllBatchGrantSessionsForTest();
  const target: VaultDistributeTarget = { id: 'node:n_1', kind: 'node', nodeId: 'n_1', alias: '研发节点-Alpha', daemonId: null };

  // (a) 漂移检测：预演为 created=2, unchanged=0, conflicts=0，实际 Hub 返回 created=1, unchanged=1（期间被别人改过）
  assert.equal(
    detectBatchResultDrift({ toCreate: 2, unchanged: 0, conflicts: 0 }, { total: 2, created: 1, unchanged: 1, conflicts: 0, failed: 0, not_attempted: 0 }),
    true,
  );
  assert.equal(
    detectBatchResultDrift({ toCreate: 2, unchanged: 0, conflicts: 0 }, { total: 2, created: 2, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 }),
    false,
  );

  // (b) 授权进行中：连点两次只发 1 次请求；组件退订（模拟切页/返回）期间任务继续跑完，重新进来立刻看到结果和漂移提示
  let resolveFetch!: (r: Response) => void;
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  try {
    (globalThis as any).fetch = () => {
      fetchCalls++;
      return new Promise<Response>(r => { resolveFetch = r; });
    };

    const observedPhases: string[] = [];
    const unsub1 = subscribeBatchGrantSession(cfg, s => {
      if (s) observedPhases.push(s.phase);
    });

    const p1 = startBatchGrantJob(cfg, {
      vaultKeys: ['K1', 'K2'],
      targets: [target],
      previewSnapshot: { toCreate: 2, unchanged: 0, conflicts: 0 },
    });
    // 连点第二次：必须立即被锁拦住，不再发第二笔网络请求！
    const p2 = startBatchGrantJob(cfg, {
      vaultKeys: ['K1', 'K2'],
      targets: [target],
      previewSnapshot: { toCreate: 2, unchanged: 0, conflicts: 0 },
    });
    assert.equal(fetchCalls, 1, 'rapid double submit must only fire 1 HTTP request');
    assert.equal(getBatchGrantSession(cfg)?.phase, 'running');

    // 模拟用户切去别的页面 / 点返回（卸载页面、取消订阅）
    unsub1();

    // 授权进行中误触清空绝不会抹掉正在跑的会话
    clearBatchGrantSession(cfg);
    assert.equal(getBatchGrantSession(cfg)?.phase, 'running', 'clearing mid-flight must be a no-op');

    // 期间 Hub 返回了与刚才预演不一样的结果（K2 已被别人提前授权）
    resolveFetch(new Response(JSON.stringify({
      ok: true,
      network_id: 'net_5924',
      summary: { total: 2, created: 1, unchanged: 1, conflicts: 0, failed: 0, not_attempted: 0 },
      results: [
        { vault_key: 'K1', target_type: 'node', target_id: 'n_1', ok: true, created: true, grant_id: 'g_1' },
        { vault_key: 'K2', target_type: 'node', target_id: 'n_1', ok: true, unchanged: true, grant_id: 'g_other' },
      ],
      notified_count: 1,
    }), { status: 200 }));

    await Promise.all([p1, p2]);

    // 用户重新切回页面：立刻读到已完成结果 + driftFromPreview === true！
    const restored = getBatchGrantSession(cfg);
    assert(restored !== null);
    assert.equal(restored.phase, 'done');
    assert.equal(restored.outcome?.summary.created, 1);
    assert.equal(restored.outcome?.summary.unchanged, 1);
    assert.equal(restored.driftFromPreview, true, 'must flag drift when Hub result differs from preview');

    // 不同网络之间强隔离：B 网看不到 A 网的会话结果
    const cfgB: HubConfig = { ...cfg, networkId: 'net_other' };
    assert.equal(getBatchGrantSession(cfgB), null);

    clearBatchGrantSession(cfg);
    assert.equal(getBatchGrantSession(cfg), null);
  } finally {
    globalThis.fetch = origFetch;
    resetAllBatchGrantSessionsForTest();
  }
});

console.log(`${passed}/8 secret-group-batch checks passed`);
