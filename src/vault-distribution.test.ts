// ANet Hub 密钥授权与分发 Phase 1 — 客户端协议、匹配、并发分组与零明文单测
// run: bun src/vault-distribution.test.ts
import { createSecretGrantsApi, type HubConfig, type HubNode } from './api';
import { manageSecrets } from './scoped-secrets';
import { scopedSecrets } from './scoped-secrets-api';
import {
  auditActionLabel,
  countUnsupportedVaultNodes,
  deliveryModeLabel,
  distributeVaultKeyBatch,
  distributeVaultKeyToTarget,
  GRANT_TTL_PRESETS,
  grantSyncStateLabel,
  isVaultGrantUnsupportedNode,
  matchVaultKeysForRequest,
  vaultActivationLabel,
  vaultDistributionErrorText,
  vaultTargetsFromHubNodes,
  type VaultDistributeTarget,
} from './vault-distribution';

let pass = 0;
let total = 0;
const ck = (name: string, cond: boolean, extra?: unknown) => {
  total++;
  if (cond) {
    pass++;
    console.log('✅', name);
  } else {
    console.log('❌', name, extra === undefined ? '' : JSON.stringify(extra));
  }
};

const cfg: HubConfig = { serverUrl: 'https://hub.example.invalid', token: 'utok_test', networkId: 'net_anet' } as HubConfig;

// ── 1. 智能键名匹配（精确命中 + 别名映射建议） ──
{
  const m1 = matchVaultKeysForRequest('S2AGI_GITHUB_PAT', ['OPENAI_API_KEY', 'S2AGI_GITHUB_PAT', 'PROD_GH_TOKEN']);
  ck('精确命中同名保险库 key', m1.exact === 'S2AGI_GITHUB_PAT');
  ck('同时给出语义相近候选（GH ↔ GITHUB）', m1.suggested.includes('PROD_GH_TOKEN'), m1);

  const m2 = matchVaultKeysForRequest('GITHUB_TOKEN', ['S2AGI_GITHUB_PAT', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']);
  ck('未精确命中但给出 S2AGI_GITHUB_PAT 别名候选', m2.exact === null && m2.suggested[0] === 'S2AGI_GITHUB_PAT', m2);

  const m3 = matchVaultKeysForRequest('CLAUDE_API_KEY', ['ANTHROPIC_PROD_KEY', 'OPENAI_API_KEY']);
  ck('同义词 CLAUDE ↔ ANTHROPIC 命中建议', m3.suggested.includes('ANTHROPIC_PROD_KEY'), m3);

  const m4 = matchVaultKeysForRequest('GITHUB_TOKEN', ['bad-name', 'ghp_123456']);
  ck('过滤非法变量名，不误推非 key 字符串', m4.exact === null && m4.suggested.length === 0, m4);
}

// ── 2. manageSecrets & scopedSecrets 支持 fromVault（绝不传 value，containsKey=false） ──
{
  const scope = { networkId: 'net_anet', daemonId: 'd_1', nodeId: 'n_1' };
  const id = 'dsk_11111111-1111-4111-8111-111111111111';
  const seen: any[] = [];
  const res = await manageSecrets(
    scope,
    async (args, _sig, containsKey) => {
      seen.push({ args, containsKey });
      if (args.action === 'read') {
        return {
          ok: true, request_id: id, daemon_node_id: 'd_1', node_id: 'n_1', status: 'succeeded',
          snapshot: {
            network_id: 'net_anet', daemon_node_id: 'd_1', node_id: 'n_1',
            revision: 1, activation: 'hot_applied', keys: [{ key: 'GITHUB_TOKEN', source: 'node' }],
          },
        };
      }
      return { ok: true, request_id: id, status: 'pending' };
    },
    new AbortController().signal,
    { action: 'put', key: 'GITHUB_TOKEN', fromVault: true, vaultKey: 'S2AGI_GITHUB_PAT', revision: 0 },
    { pollMs: 0 },
  );
  ck('fromVault 写入成功并返回 hot_applied', res.kind === 'ready' && res.snapshot.activation === 'hot_applied', res);
  ck('fromVault 走无明文通道（containsKey=false，不含 value，带 from_vault + vault_key）',
    seen.length === 2
    && seen[0].containsKey === false
    && seen[0].args.from_vault === true
    && seen[0].args.vault_key === 'S2AGI_GITHUB_PAT'
    && !Object.hasOwn(seen[0].args, 'value'),
    seen[0]);
}

{
  const origFetch = globalThis.fetch;
  const sentBodies: any[] = [];
  const id = 'dsk_22222222-2222-4222-8222-222222222222';
  (globalThis as any).fetch = async (_url: any, init: any) => {
    const body = JSON.parse(String(init?.body));
    sentBodies.push(body.params.arguments);
    const act = body.params.arguments.action;
    const payload = act === 'secret_read'
      ? {
          ok: true, request_id: id, daemon_node_id: 'd_1', node_id: null, status: 'succeeded',
          snapshot: { network_id: 'net_anet', daemon_node_id: 'd_1', node_id: null, revision: 1, activation: 'next_start', keys: [{ key: 'S2AGI_GITHUB_PAT', source: 'daemon' }] },
        }
      : { ok: true, request_id: id, status: 'pending' };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }), { status: 200 });
  };
  try {
    const r = await scopedSecrets(
      cfg,
      { networkId: 'net_anet', daemonId: 'd_1', nodeId: null },
      new AbortController().signal,
      { action: 'put', key: 'S2AGI_GITHUB_PAT', fromVault: true, revision: 0 },
      { pollMs: 0 },
    );
    ck('scopedSecrets MCP 负载正确发送 secret_put + from_vault=true（无明文 value）',
      r.kind === 'ready'
      && sentBodies[0]?.action === 'secret_put'
      && sentBodies[0]?.provider?.from_vault === true
      && sentBodies[0]?.provider?.key === 'S2AGI_GITHUB_PAT'
      && !Object.hasOwn(sentBodies[0]?.provider ?? {}, 'value'),
      sentBodies[0]);
  } finally {
    globalThis.fetch = origFetch;
  }
}

{
  const origFetch = globalThis.fetch;
  (globalThis as any).fetch = async () => new Response(JSON.stringify({
    jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'vault_master_key_missing' }) }] },
  }), { status: 200 });
  try {
    const r = await scopedSecrets(
      cfg,
      { networkId: 'net_anet', daemonId: null, nodeId: 'n_1' },
      new AbortController().signal,
      { action: 'put', key: 'S2AGI_GITHUB_PAT', fromVault: true, revision: 0 },
    );
    ck('vault_master_key_missing 精准映射为 vault_unavailable（不吞为模糊超时）', r.kind === 'vault_unavailable', r);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ── 3. 目标列表排序（宿主机置顶 + 节点分组）与 #5867 P1-① 按能力自动过滤（不靠写死 runtime 名单） ──
{
  const mixedNodes: HubNode[] = [
    { node_id: 'n_b', alias: 'worker-b', role: 'agent', runtime: 'claude-sdk', secret_grants_capable: true, lifecycle_daemon_node_id: 'd_1' } as HubNode,
    { node_id: 'd_1', alias: 'host-daemon', role: 'host_supervisor' } as HubNode,
    { node_id: 'n_a', alias: 'worker-a', role: 'agent', runtime: 'opencode-sdk', secret_grants_capable: true, opencode_server: 'http://127.0.0.1:4096' } as HubNode,
    { node_id: 'n_old_hub', alias: 'worker-c', role: 'agent', runtime: 'codex-sdk' } as HubNode, // 旧 Hub 未投影该字段时保持兼容
    { node_id: 'n_ext', alias: 'codex-ext', role: 'agent', runtime: 'codex-app-server-sdk', secret_grants_capable: false, external_secret_server: true } as HubNode,
    { node_id: 'n_ext_snap', alias: 'oc-shared', role: 'agent', runtime: 'opencode-sdk', config_snapshot: { external_secret_server: true } } as HubNode,
    { node_id: 'n_cc', alias: 'claude-direct', role: 'agent', runtime: 'claude-code', secret_grants_capable: false } as HubNode,
    { node_id: 'n_plugin', alias: 'tmwork-node', role: 'agent', runtime: 'tmwork-opencode-plugin', secret_grants_capable: false } as HubNode,
    { node_id: 'n_dsh', alias: 'dsh-node', role: 'agent', runtime: 'dsh', secret_grants_capable: false } as HubNode,
  ];
  const targets = vaultTargetsFromHubNodes(mixedNodes);
  ck('目标列表把宿主机置顶并按别名排序，且按能力自动排除外置服务、claude-code、tmwork-opencode-plugin 与 dsh（私有 opencode-sdk 与旧 Hub 节点保留）',
    targets.map(t => t.id).join(',') === 'daemon:d_1,node:n_a,node:n_b,node:n_old_hub',
    targets);
  ck('countUnsupportedVaultNodes 准确统计被过滤的 5 个不支持节点',
    countUnsupportedVaultNodes(mixedNodes) === 5
    && !isVaultGrantUnsupportedNode(mixedNodes[1])
    && !isVaultGrantUnsupportedNode(mixedNodes[2])
    && !isVaultGrantUnsupportedNode(mixedNodes[3])
    && isVaultGrantUnsupportedNode(mixedNodes[4])
    && isVaultGrantUnsupportedNode(mixedNodes[5])
    && isVaultGrantUnsupportedNode(mixedNodes[6])
    && isVaultGrantUnsupportedNode(mixedNodes[7])
    && isVaultGrantUnsupportedNode(mixedNodes[8]));
}

// ── 3b. #5867 createSecretGrantsApi 将 grant_target_unsupported 映射为通俗中文提示 + unsupported 同步态文案 ──
{
  const origFetch = globalThis.fetch;
  try {
    (globalThis as any).fetch = async () => new Response(JSON.stringify({
      ok: false, error: 'grant_target_unsupported', alias: 'codex-ext', reason: 'external_secret_server_unsupported',
    }), { status: 400 });
    const rExt = await createSecretGrantsApi(cfg, { vault_key: 'K1', targets: [{ target_type: 'node', target_id: 'n_ext' }] });
    ck('外置服务节点拒授映射为通俗中文提示（无技术术语）', !rExt.ok && rExt.error.includes('codex-ext') && rExt.error.includes('外部或共享服务') && !/Daemon|config\.json|_envRef|claude-code-cli|保险库/.test(rExt.error), rExt);

    (globalThis as any).fetch = async () => new Response(JSON.stringify({
      ok: false, error: 'grant_target_unsupported', alias: 'claude-direct', reason: 'secret_grants_not_capable',
    }), { status: 400 });
    const rNoCap = await createSecretGrantsApi(cfg, { vault_key: 'K1', targets: [{ target_type: 'node', target_id: 'n_cc' }] });
    ck('无自动授权能力节点拒授映射为通俗中文提示', !rNoCap.ok && rNoCap.error.includes('claude-direct') && rNoCap.error.includes('暂不支持自动下发密钥') && !/Daemon|config\.json|_envRef|claude-code-cli|保险库/.test(rNoCap.error), rNoCap);
    ck('unsupported 同步态显示「此节点暂不支持」', grantSyncStateLabel('unsupported', 0, 1) === '此节点暂不支持');
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ── 4. 批量分发：同 Daemon 串行防 secret_store_busy，不同宿主/独立节点并发 ──
{
  const targets: VaultDistributeTarget[] = [
    { id: 'daemon:d_1', kind: 'daemon', nodeId: 'd_1', alias: 'daemon-1', daemonId: null },
    { id: 'node:n_1', kind: 'node', nodeId: 'n_1', alias: 'child-1', daemonId: 'd_1' },
    { id: 'node:n_ind', kind: 'node', nodeId: 'n_ind', alias: 'ind-1', daemonId: null },
  ];
  let activeOnDaemon1 = 0;
  let maxConcurrentOnDaemon1 = 0;
  const order: string[] = [];

  const results = await distributeVaultKeyBatch(
    cfg,
    targets,
    { vaultKey: 'S2AGI_GITHUB_PAT', targetKey: 'GITHUB_TOKEN' },
    new AbortController().signal,
    {
      runScopedSecrets: async (_c, scope, _sig, write) => {
        const isD1 = scope.daemonId === 'd_1';
        if (isD1) {
          activeOnDaemon1++;
          maxConcurrentOnDaemon1 = Math.max(maxConcurrentOnDaemon1, activeOnDaemon1);
        }
        await new Promise(r => setTimeout(r, 10));
        if (isD1) activeOnDaemon1--;
        order.push(`${scope.daemonId ?? 'ind'}:${scope.nodeId ?? 'root'}:${write?.action ?? 'list'}`);
        const keyName = write?.action === 'put' ? write.key : 'GITHUB_TOKEN';
        return {
          ok: true,
          kind: 'ready',
          snapshot: {
            network_id: 'net_anet',
            daemon_node_id: scope.daemonId,
            node_id: scope.nodeId,
            revision: write?.action === 'put' ? 1 : 0,
            activation: scope.nodeId ? 'hot_applied' : 'next_start',
            keys: write?.action === 'put' ? [{ key: keyName, source: scope.nodeId ? 'node' : 'daemon' }] : [],
          },
        } as any;
      },
      reloadChild: async () => 'hot_applied',
    },
  );
  ck('同 Daemon 下的目标严格串行（最大并发=1），绝不撞 secret_store_busy', maxConcurrentOnDaemon1 === 1, { maxConcurrentOnDaemon1, order });
  ck('全部 3 个目标均成功并保留输入顺序',
    results.length === 3 && results.every(r => r.ok) && results.map(r => r.targetId).join(',') === 'daemon:d_1,node:n_1,node:n_ind',
    results);
}

// ── 5. 失败回退与文案清晰 ──
{
  const target: VaultDistributeTarget = { id: 'node:n_fb', kind: 'node', nodeId: 'n_fb', alias: 'child-fb', daemonId: 'd_old' };
  const calls: string[] = [];
  const res = await distributeVaultKeyToTarget(
    cfg,
    target,
    { vaultKey: 'S2AGI_GITHUB_PAT' },
    new AbortController().signal,
    {
      runScopedSecrets: async (_c, scope, _sig, write) => {
        calls.push(`${scope.daemonId ?? 'ind'}:${write?.action ?? 'list'}`);
        // Daemon 旧版不支持，自动回退独立节点通道成功
        if (scope.daemonId === 'd_old') return { kind: 'unsupported' };
        return {
          kind: 'ready',
          snapshot: {
            network_id: 'net_anet', daemon_node_id: null, node_id: 'n_fb',
            revision: write?.action === 'put' ? 1 : 0, activation: 'hot_pending_idle',
            keys: write?.action === 'put' ? [{ key: 'S2AGI_GITHUB_PAT', source: 'node' }] : [],
          },
        };
      },
    },
  );
  ck('Daemon 作用域 unsupported 时自动回退到独立节点通道并成功', res.ok && res.activation === 'hot_pending_idle', { res, calls });
  ck('状态文案与错误文案均为人话',
    vaultActivationLabel('hot_applied', 'node').includes('热生效')
    && vaultActivationLabel('next_start', 'daemon').includes('继承')
    && vaultDistributionErrorText('vault_unavailable').includes('主密钥'));
  ck('Phase 2 同步态、TTL 预设与审计动作文案齐全',
    GRANT_TTL_PRESETS.length === 4
    && grantSyncStateLabel('synced', 2, 2).includes('v2')
    && grantSyncStateLabel('pending_sync', 1, 2).includes('v1→v2')
    && grantSyncStateLabel('pending_revoke', 2, 2).includes('清理')
    && grantSyncStateLabel('revoked_shadowed', 0, 2).includes('外层环境')
    && grantSyncStateLabel('revoked_pending_idle', 0, 2).includes('空闲')
    && grantSyncStateLabel('revoked_pending_restart', 0, 2).includes('重启')
    && grantSyncStateLabel('revoked_cleaned', 0, 2).includes('清出进程')
    && auditActionLabel('grant_create') === '创建授权'
    && auditActionLabel('secret_policy_update') === '更新存储策略'
    && auditActionLabel('vault_upsert') === '录入/轮换密钥'
    && auditActionLabel('vault_delete') === '删除保险库密钥'
    && auditActionLabel('secret_meta_update') === '更新密钥描述'
    && deliveryModeLabel('memory_only').includes('绝不落盘')
    && deliveryModeLabel('disk_0600').includes('0600'));
}

console.log(`\nvault-distribution: ${pass}/${total} passed`);
if (pass !== total) process.exit(1);
