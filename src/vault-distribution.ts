// ANet Hub 密钥授权与分发 Phase 1 — 客户端纯逻辑（不 import react-native，便于单测）。
//
// 硬安全不变量：
//   · 本模块只处理「键名」与「目标节点/Daemon ID」，绝不触碰、不接收、不记录任何密钥明文；
//   · 批量分发时按 Daemon 串行排队，避免同宿主机多个子节点同时写 scoped-secrets.json 撞 secret_store_busy，
//     不同宿主机与独立节点之间并发执行以保证分发速度。
import type { HubConfig, HubNode, SecretGrantSyncState } from './api';
import { selectChatSecretScopes } from './chat-secret-request';
import type { SecretActivation, SecretResult, SecretScope, SecretWrite } from './scoped-secrets';
import { validSecretKey } from './scoped-secrets';

export const GRANT_TTL_PRESETS: ReadonlyArray<{ label: string; seconds: number | null }> = [
  { label: '永久', seconds: null },
  { label: '24 小时', seconds: 86_400 },
  { label: '7 天', seconds: 7 * 86_400 },
  { label: '30 天', seconds: 30 * 86_400 },
];

export function grantSyncStateLabel(syncState: SecretGrantSyncState, syncedVersion: number, vaultVersion: number): string {
  switch (syncState) {
    case 'synced': return `已同步 v${syncedVersion || vaultVersion}`;
    case 'pending_sync': return syncedVersion > 0 ? `待轮换 v${syncedVersion}→v${vaultVersion}（上线自动补发）` : '离线待补发（上线自动同步）';
    case 'pending_revoke': return '已吊销 · 待节点确认清理';
    case 'revoked_shadowed': return '已吊销但仍被外层环境占用（需彻底停起或清理外层变量）';
    case 'revoked_pending_idle': return '已吊销（等当前任务空闲后清进程）';
    case 'revoked_pending_restart': return '已吊销（缓存已清，等节点重启生效）';
    case 'revoked_cleaned': return '已吊销并清出进程';
    case 'expired': return '已过期';
    case 'shadowed': return '已同步但被节点外层环境变量遮蔽';
    case 'unsupported': return '此节点暂不支持';
    case 'failed': return '同步失败';
    default: return '同步中';
  }
}

export function deliveryModeLabel(mode?: string | null): string {
  return mode === 'memory_only' ? '高敏纯内存态（绝不落盘）' : '0600 本地缓存（重启保留）';
}

export function auditActionLabel(action: string): string {
  switch (action) {
    case 'vault_upsert': return '录入/轮换密钥';
    case 'vault_delete': return '删除保险库密钥';
    case 'secret_meta_update': return '更新密钥描述';
    case 'secret_policy_update': return '更新存储策略';
    case 'grant_create': return '创建授权';
    case 'grant_revoke': return '吊销授权';
    case 'grant_expire': return 'TTL 到期';
    case 'grant_sync_pull': return '节点拉取同步';
    case 'grant_sync_ack': return '节点生效回执';
    case 'grant_revoke_ack': return '节点清理确认';
    case 'grant_sync_delete_dispatch': return '下发吊销清理';
    case 'grant_sync_denied': return '传输门禁拦截';
    default: return action;
  }
}

export interface VaultKeyMatch {
  /** ANet Hub 保险库中与请求名完全一致的 key（可直接一键同名授权）。 */
  exact: string | null;
  /** 保险库中语义相近的候选 key（支持别名映射授权，如 S2AGI_GITHUB_PAT -> GITHUB_TOKEN），最多 3 条。 */
  suggested: string[];
}

const STOP_TOKENS = new Set(['API', 'KEY', 'TOKEN', 'SECRET', 'PAT', 'AUTH', 'ACCESS', 'PRIVATE', 'PUBLIC', 'ENV', 'PROD', 'DEV', 'TEST']);
const TOKEN_SYNONYMS: Record<string, string> = {
  GH: 'GITHUB',
  GITHUB: 'GITHUB',
  GL: 'GITLAB',
  GITLAB: 'GITLAB',
  OPENAI: 'OPENAI',
  ANTHROPIC: 'ANTHROPIC',
  CLAUDE: 'ANTHROPIC',
  GEMINI: 'GEMINI',
  GOOGLE: 'GOOGLE',
  AWS: 'AWS',
  ALIYUN: 'ALIYUN',
  OSS: 'OSS',
  S3: 'S3',
  NPM: 'NPM',
  DOCKER: 'DOCKER',
  TG: 'TELEGRAM',
  TELEGRAM: 'TELEGRAM',
  FEISHU: 'FEISHU',
  LARK: 'FEISHU',
  SLACK: 'SLACK',
  DISCORD: 'DISCORD',
  STRIPE: 'STRIPE',
};

function significantTokens(key: string): Set<string> {
  const out = new Set<string>();
  for (const raw of key.toUpperCase().split('_')) {
    if (!raw || raw.length < 2 || STOP_TOKENS.has(raw)) continue;
    out.add(TOKEN_SYNONYMS[raw] ?? raw);
  }
  return out;
}

/** 根据 AI 请求的变量名，从 ANet Hub 保险库已有 key 名中匹配精确项与可别名映射的候选键。 */
export function matchVaultKeysForRequest(requestKey: string, vaultKeys: readonly string[]): VaultKeyMatch {
  const clean = requestKey.trim();
  const valid = [...new Set(vaultKeys.filter(k => typeof k === 'string' && validSecretKey(k)))].sort();
  if (!clean || valid.length === 0) return { exact: null, suggested: [] };
  const exact = valid.includes(clean) ? clean : null;
  const targetTokens = significantTokens(clean);
  if (targetTokens.size === 0) return { exact, suggested: [] };

  const scored: Array<{ key: string; score: number }> = [];
  for (const candidate of valid) {
    if (candidate === exact) continue;
    const candTokens = significantTokens(candidate);
    let overlap = 0;
    for (const tok of targetTokens) {
      if (candTokens.has(tok)) overlap += 1;
    }
    if (overlap > 0) scored.push({ key: candidate, score: overlap });
  }
  scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  return { exact, suggested: scored.slice(0, 3).map(s => s.key) };
}

export interface VaultDistributeTarget {
  /** UI 勾选与回执唯一键，如 `daemon:<id>` 或 `node:<id>`。 */
  id: string;
  kind: 'daemon' | 'node';
  nodeId: string;
  alias: string;
  /** 若为宿主机托管子节点，记录宿主 daemon_node_id；独立节点与宿主机本身为 null。 */
  daemonId: string | null;
  /** 若为宿主机托管子节点，记录所属宿主机名称（按机器筛选用）。 */
  daemonAlias?: string | null;
  /** 若节点归属部门，记录 department_id（按部门筛选用）。 */
  departmentId?: string | null;
  server?: string | null;
  online?: boolean;
  /** 节点或机器是否支持带有效期的新版自动授权（false 表示旧版目标，不支持自动到期）。 */
  grantsCapable?: boolean;
}

/** #5867 P1-①: 按节点实际能力判断是否支持自动下发密钥（不靠写死 runtime 名单）：
 *  - 宿主机（host_supervisor）本身可作为授权目标（其不支持的子节点由 Hub 侧自动过滤）；
 *  - 外置/共享服务节点一律不支持；
 *  - 新 Hub 明确投影 secret_grants_capable=false 的普通节点一律不支持（自动覆盖 claude-code / 插件 / 老节点）；
 *  - 旧 Hub 未返回该布尔字段（undefined）时保持兼容不误藏全部节点。 */
export function isVaultGrantUnsupportedNode(n: HubNode): boolean {
  if (!n || n.role === 'host_supervisor') return false;
  if (n.external_secret_server === true || n.config_snapshot?.external_secret_server === true) return true;
  if (typeof n.secret_grants_capable === 'boolean') return !n.secret_grants_capable;
  return false;
}

/** 统计被自动过滤的不支持保险库授权节点数量，供界面做温和提示。 */
export function countUnsupportedVaultNodes(nodes: readonly HubNode[]): number {
  let count = 0;
  for (const n of nodes) {
    if (!n?.node_id || !n.alias) continue;
    if (isVaultGrantUnsupportedNode(n)) count += 1;
  }
  return count;
}

/** 把 /api/nodes 列表整理成可授权分发的目标列表（宿主机置顶，其次普通节点；自动排除不支持授权的节点）。 */
export function vaultTargetsFromHubNodes(nodes: readonly HubNode[]): VaultDistributeTarget[] {
  const daemonAliasById = new Map<string, string>();
  for (const n of nodes) {
    if (n?.role === 'host_supervisor' && n.node_id && n.alias) {
      daemonAliasById.set(n.node_id, n.alias);
    }
  }
  const daemons: VaultDistributeTarget[] = [];
  const workers: VaultDistributeTarget[] = [];
  for (const n of nodes) {
    if (!n?.node_id || !n.alias) continue;
    if (isVaultGrantUnsupportedNode(n)) continue;
    const isDaemon = n.role === 'host_supervisor';
    const online = n.lifecycle_state ? n.lifecycle_state !== 'stopped' && n.lifecycle_state !== 'offline' : undefined;
    const grantsCapable = typeof n.secret_grants_capable === 'boolean' ? n.secret_grants_capable : undefined;
    if (isDaemon) {
      daemons.push({
        id: `daemon:${n.node_id}`,
        kind: 'daemon',
        nodeId: n.node_id,
        alias: n.alias,
        daemonId: null,
        daemonAlias: null,
        departmentId: n.department_id ?? null,
        server: n.server ?? n.hostname ?? null,
        online,
        ...(grantsCapable !== undefined ? { grantsCapable } : {}),
      });
    } else {
      const parentDaemonId = n.lifecycle_daemon_node_id ?? null;
      workers.push({
        id: `node:${n.node_id}`,
        kind: 'node',
        nodeId: n.node_id,
        alias: n.alias,
        daemonId: parentDaemonId,
        daemonAlias: parentDaemonId ? (daemonAliasById.get(parentDaemonId) ?? null) : null,
        departmentId: n.department_id ?? null,
        server: n.server ?? n.hostname ?? null,
        online,
        ...(grantsCapable !== undefined ? { grantsCapable } : {}),
      });
    }
  }
  daemons.sort((a, b) => a.alias.localeCompare(b.alias));
  workers.sort((a, b) => a.alias.localeCompare(b.alias));
  return [...daemons, ...workers];
}

export type VaultDistributeItemResult =
  | {
      targetId: string;
      alias: string;
      kind: 'daemon' | 'node';
      ok: true;
      activation: SecretActivation;
    }
  | {
      targetId: string;
      alias: string;
      kind: 'daemon' | 'node';
      ok: false;
      errorKind: string;
      message: string;
    };

export function vaultDistributionErrorText(kind: string): string {
  switch (kind) {
    case 'forbidden': return '无管理员权限，无法授权分发';
    case 'unsupported': return '目标节点或 Hub 版本过旧，暂不支持从保险库授权';
    case 'invalid': return '变量名格式不合法';
    case 'vault_key_missing': return 'ANet Hub 保险库中不存在该密钥';
    case 'vault_unavailable': return 'ANet Hub 保险库主密钥未配置';
    case 'cancelled': return '已取消';
    default: return '目标暂未回应（可能离线或正忙），请稍后重试';
  }
}

export function vaultActivationLabel(activation: SecretActivation, targetKind: 'daemon' | 'node'): string {
  if (targetKind === 'daemon') return '已下发到宿主机 Daemon（子节点自动继承）';
  switch (activation) {
    case 'hot_applied': return '已热生效';
    case 'hot_pending_idle': return '当前任务完成后自动热生效';
    case 'shadowed': return '已写入，但被节点外层环境变量遮蔽';
    default: return '已写入，下次启动生效';
  }
}

export type ScopedSecretsRunner = (
  cfg: HubConfig,
  scope: SecretScope,
  signal: AbortSignal,
  write?: SecretWrite,
  options?: { timeoutMs?: number; pollMs?: number },
) => Promise<SecretResult>;

export interface DistributeDeps {
  runScopedSecrets: ScopedSecretsRunner;
  /** 可选：Daemon 托管节点写入成功后，通知在线子节点热重载以拿权威 activation。 */
  reloadChild?: (nodeId: string, key: string, signal: AbortSignal) => Promise<SecretActivation | null>;
}

/** 单目标从 ANet Hub 保险库单向授权分发（全程不传明文）。 */
export async function distributeVaultKeyToTarget(
  cfg: HubConfig,
  target: VaultDistributeTarget,
  opts: { vaultKey: string; targetKey?: string },
  signal: AbortSignal,
  deps: DistributeDeps,
): Promise<VaultDistributeItemResult> {
  const targetKey = (opts.targetKey?.trim() || opts.vaultKey).trim();
  const vaultKey = opts.vaultKey.trim();
  if (!cfg.networkId) {
    return { targetId: target.id, alias: target.alias, kind: target.kind, ok: false, errorKind: 'invalid', message: '缺少网络 ID' };
  }
  if (!validSecretKey(targetKey) || !validSecretKey(vaultKey)) {
    return { targetId: target.id, alias: target.alias, kind: target.kind, ok: false, errorKind: 'invalid', message: vaultDistributionErrorText('invalid') };
  }

  const scopes: SecretScope[] = target.kind === 'daemon'
    ? [{ networkId: cfg.networkId, daemonId: target.nodeId, nodeId: null }]
    : selectChatSecretScopes(cfg.networkId, target.nodeId, target.daemonId);

  let lastErrorKind = 'unconfirmed';
  for (const scope of scopes) {
    const listed = await deps.runScopedSecrets(cfg, scope, signal);
    if (signal.aborted) {
      return { targetId: target.id, alias: target.alias, kind: target.kind, ok: false, errorKind: 'cancelled', message: vaultDistributionErrorText('cancelled') };
    }
    if (listed.kind !== 'ready') {
      lastErrorKind = listed.kind;
      if (listed.kind === 'forbidden' || listed.kind === 'invalid' || listed.kind === 'vault_key_missing' || listed.kind === 'vault_unavailable') break;
      continue;
    }
    const put = await deps.runScopedSecrets(cfg, scope, signal, {
      action: 'put',
      key: targetKey,
      fromVault: true,
      ...(vaultKey !== targetKey ? { vaultKey } : {}),
      revision: listed.snapshot.revision,
    });
    if (signal.aborted) {
      return { targetId: target.id, alias: target.alias, kind: target.kind, ok: false, errorKind: 'cancelled', message: vaultDistributionErrorText('cancelled') };
    }
    if (put.kind === 'ready') {
      let activation = put.snapshot.activation;
      if (target.kind === 'node' && scope.daemonId !== null && deps.reloadChild) {
        const reloaded = await deps.reloadChild(target.nodeId, targetKey, signal).catch(() => null);
        if (reloaded) activation = reloaded;
      }
      return { targetId: target.id, alias: target.alias, kind: target.kind, ok: true, activation };
    }
    lastErrorKind = put.kind;
    if (put.kind === 'forbidden' || put.kind === 'invalid' || put.kind === 'vault_key_missing' || put.kind === 'vault_unavailable') break;
  }

  return {
    targetId: target.id,
    alias: target.alias,
    kind: target.kind,
    ok: false,
    errorKind: lastErrorKind,
    message: vaultDistributionErrorText(lastErrorKind),
  };
}

/**
 * 批量从 ANet Hub 保险库授权分发到多个目标：
 * 同一宿主机 Daemon 下的任务自动串行（规避 secret_store_busy），不同宿主机/独立节点并发执行。
 */
export async function distributeVaultKeyBatch(
  cfg: HubConfig,
  targets: readonly VaultDistributeTarget[],
  opts: { vaultKey: string; targetKey?: string },
  signal: AbortSignal,
  deps: DistributeDeps,
  onItemDone?: (item: VaultDistributeItemResult) => void,
): Promise<VaultDistributeItemResult[]> {
  // 按 lane 分组：同一 Daemon（含 Daemon 自身及其托管子节点）进同一串行队列，独立节点各自独立并发。
  const lanes = new Map<string, VaultDistributeTarget[]>();
  for (const t of targets) {
    const laneKey = t.kind === 'daemon'
      ? `daemon:${t.nodeId}`
      : t.daemonId
        ? `daemon:${t.daemonId}`
        : `node:${t.nodeId}`;
    const list = lanes.get(laneKey) ?? [];
    list.push(t);
    lanes.set(laneKey, list);
  }

  const byId = new Map<string, VaultDistributeItemResult>();
  await Promise.all([...lanes.values()].map(async (laneTargets) => {
    for (const target of laneTargets) {
      const res = await distributeVaultKeyToTarget(cfg, target, opts, signal, deps);
      byId.set(target.id, res);
      onItemDone?.(res);
    }
  }));

  return targets.map(t => byId.get(t.id)!);
}
