// #5924 PR C — 密钥分组与批量授权客户端纯逻辑（不 import react-native，便于单测与 Mutation 验证）。
//
// 严格对齐 Contract v2 + 6 条补充条款 + PR C 看图复核 11 项：
//   - 分组名：NFC 前拒绝控制/零宽/Bidi/行段/填充/孤立代理项，NFC + trim 后 ≤ 40 个 Unicode 码点，带防泄漏校验 + 大小写/NFKC 相近分组名提示；
//   - 老 Hub 兼容：GET /api/secrets 缺 group_name 字段时隐藏分组编辑与筛选；
//   - 批量授权回退：仅 POST /api/secrets/grants/batch 返回 404 + error === 'not_found' 才回退老 Hub 串行接口，
//     且每 key 前重读 grants，跳过直接同源、宿主机继承同源及异源冲突，绝不覆盖有效期/存储方式，也不误触 legacy；
//   - 确认摘要：省略数量为 0 的段；新增 0 项禁用按钮；展开查看已有自己设置的节点名单；
//   - 文案零术语：面向用户文案一律不出现 Daemon / TTL / 快照 / 别名映射。
import {
  createSecretGrantsApi,
  createSecretGrantsBatchApi,
  fetchSecretGrants,
  type BatchSecretGrantCellResult,
  type BatchSecretGrantSummary,
  type HubConfig,
  type HubSecretKey,
  type SecretDeliveryMode,
  type SecretGrantRecord,
} from './api';
import { descriptionLooksLikeSecret } from './hub-token-management';
import type { VaultDistributeTarget } from './vault-distribution';

export const MAX_SECRET_GROUP_CODEPOINTS = 40;
export const MAX_BATCH_KEYS = 50;
export const MAX_BATCH_TARGETS = 100;
export const MAX_BATCH_CELLS = 200;

export const ALL_GROUPS_FILTER = '__all__';
export const UNGROUPED_FILTER = '__ungrouped__';

// 与 Hub PR A 完全一致：拒绝 Cc/Cf/Cs/Zl/Zp 以及韩文/半角空白填充符，在 NFC 之前检查。
const FORBIDDEN_GROUP_CHAR_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/u;

export type GroupValidationResult =
  | { ok: true; normalized: string | null }
  | { ok: false; code: 'invalid_chars' | 'too_long' | 'looks_like_secret'; message: string };

function hasLoneSurrogate(raw: string): boolean {
  const maybe = raw as string & { isWellFormed?: () => boolean };
  if (typeof maybe.isWellFormed === 'function') return !maybe.isWellFormed();
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = raw.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function validateSecretGroupInput(raw: string): GroupValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'invalid_chars', message: '分组名称格式不正确，请重新输入' };
  }
  if (hasLoneSurrogate(raw) || FORBIDDEN_GROUP_CHAR_RE.test(raw)) {
    return { ok: false, code: 'invalid_chars', message: '分组名称包含不允许的特殊字符或换行，请修改后再试' };
  }
  const normalized = raw.normalize('NFC').trim();
  if (!normalized) {
    return { ok: true, normalized: null };
  }
  if ([...normalized].length > MAX_SECRET_GROUP_CODEPOINTS) {
    return {
      ok: false,
      code: 'too_long',
      message: `分组名称最多 ${MAX_SECRET_GROUP_CODEPOINTS} 个字，请精简后再保存`,
    };
  }
  if (descriptionLooksLikeSecret(normalized)) {
    return {
      ok: false,
      code: 'looks_like_secret',
      message: '分组名称疑似包含密钥值，请只填普通分类名（不要把密钥贴在这里）',
    };
  }
  return { ok: true, normalized };
}

function foldGroupName(name: string): string {
  return name.normalize('NFKC').toLocaleLowerCase().trim();
}

/** 大小写不敏感 + NFKC 全半角兼容的相近分组名提示；完全同名返回 null。 */
export function findSimilarGroupName(input: string, existingGroups: readonly string[]): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.normalize('NFC').trim();
  if (!trimmed) return null;
  if (existingGroups.includes(trimmed)) return null;
  const folded = foldGroupName(trimmed);
  if (!folded) return null;
  for (const g of existingGroups) {
    if (g !== trimmed && foldGroupName(g) === folded) return g;
  }
  return null;
}

export interface SecretGroupCount {
  name: string;
  count: number;
}

export function extractSecretGroups(rows: readonly HubSecretKey[]): {
  groups: SecretGroupCount[];
  ungroupedCount: number;
} {
  const counts = new Map<string, number>();
  let ungroupedCount = 0;
  for (const r of rows) {
    const g = typeof r.group_name === 'string' && r.group_name.trim() ? r.group_name.trim() : null;
    if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
    else ungroupedCount++;
  }
  const groups = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
  return { groups, ungroupedCount };
}

export interface SecretGroupSection {
  id: string;
  label: string;
  isUngrouped: boolean;
  rows: HubSecretKey[];
}

export function groupSecretRows(
  rows: readonly HubSecretKey[],
  filterGroup: string = ALL_GROUPS_FILTER,
): SecretGroupSection[] {
  const sorted = [...rows].sort((a, b) => a.key.localeCompare(b.key));
  const byGroup = new Map<string, HubSecretKey[]>();
  const ungrouped: HubSecretKey[] = [];
  for (const r of sorted) {
    const g = typeof r.group_name === 'string' && r.group_name.trim() ? r.group_name.trim() : null;
    if (g) {
      const list = byGroup.get(g) ?? [];
      list.push(r);
      byGroup.set(g, list);
    } else {
      ungrouped.push(r);
    }
  }
  const sections: SecretGroupSection[] = [];
  if (filterGroup === UNGROUPED_FILTER) {
    if (ungrouped.length > 0) {
      sections.push({ id: UNGROUPED_FILTER, label: '未分组', isUngrouped: true, rows: ungrouped });
    }
    return sections;
  }
  if (filterGroup !== ALL_GROUPS_FILTER) {
    const matched = byGroup.get(filterGroup);
    if (matched && matched.length > 0) {
      sections.push({ id: filterGroup, label: filterGroup, isUngrouped: false, rows: matched });
    }
    return sections;
  }
  for (const name of [...byGroup.keys()].sort((a, b) => a.localeCompare(b))) {
    sections.push({ id: name, label: name, isUngrouped: false, rows: byGroup.get(name)! });
  }
  if (ungrouped.length > 0) {
    sections.push({ id: UNGROUPED_FILTER, label: '未分组', isUngrouped: true, rows: ungrouped });
  }
  return sections;
}

/** 将某分组（或未分组）展开为显式 vault_keys[] 列表。 */
export function expandGroupToKeys(rows: readonly HubSecretKey[], groupId: string): string[] {
  const out: string[] = [];
  for (const r of rows) {
    const g = typeof r.group_name === 'string' && r.group_name.trim() ? r.group_name.trim() : null;
    if (groupId === UNGROUPED_FILTER ? g === null : g === groupId) {
      out.push(r.key);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export interface TargetFilterCriteria {
  /** 空串表示全部机器 */
  hostId: string;
  /** 空串表示全部部门 */
  departmentId: string;
  query: string;
}

export function filterVaultTargets(
  targets: readonly VaultDistributeTarget[],
  opts: TargetFilterCriteria,
): VaultDistributeTarget[] {
  const hostId = opts.hostId.trim();
  const departmentId = opts.departmentId.trim();
  const q = opts.query.trim().toLocaleLowerCase();
  return targets.filter(t => {
    if (hostId) {
      const matchHost = (t.kind === 'daemon' && t.nodeId === hostId)
        || (t.kind === 'node' && t.daemonId === hostId);
      if (!matchHost) return false;
    }
    if (departmentId) {
      if (t.departmentId !== departmentId) return false;
    }
    if (!q) return true;
    return t.alias.toLocaleLowerCase().includes(q)
      || (t.server ? t.server.toLocaleLowerCase().includes(q) : false)
      || (t.daemonAlias ? t.daemonAlias.toLocaleLowerCase().includes(q) : false);
  });
}

/** 「全选当前可见 (K)」：并入所有当前可见目标 ID，保留当前筛选之外的已选项。 */
export function selectVisibleTargets(
  currentSelectedIds: readonly string[],
  visibleTargets: readonly VaultDistributeTarget[],
): string[] {
  const set = new Set(currentSelectedIds);
  for (const t of visibleTargets) set.add(t.id);
  return [...set];
}

export function countOffFilterSelectedTargets(
  selectedIds: readonly string[],
  visibleTargets: readonly VaultDistributeTarget[],
): number {
  const visible = new Set(visibleTargets.map(t => t.id));
  let hidden = 0;
  for (const id of selectedIds) {
    if (!visible.has(id)) hidden++;
  }
  return hidden;
}

export function batchLimitErrorText(keyCount: number, targetCount: number): string | null {
  if (keyCount > MAX_BATCH_KEYS) {
    return `单次最多选择 ${MAX_BATCH_KEYS} 把密钥（当前已选 ${keyCount} 把）`;
  }
  if (targetCount > MAX_BATCH_TARGETS) {
    return `单次最多选择 ${MAX_BATCH_TARGETS} 个目标（当前已选 ${targetCount} 个）`;
  }
  const product = keyCount * targetCount;
  if (product > MAX_BATCH_CELLS) {
    return `单次批量授权总数不能超过 ${MAX_BATCH_CELLS} 项（当前已选 ${keyCount} × ${targetCount} = ${product} 项），请分批提交`;
  }
  return null;
}

export interface BatchGrantPreviewConflict {
  vaultKey: string;
  targetAlias: string;
  conflictVaultKey: string;
  fromHost: boolean;
}

export interface BatchGrantChildOverride {
  nodeId: string;
  alias: string;
  keys: string[];
}

export interface BatchGrantPreview {
  total: number;
  toCreate: number;
  unchanged: number;
  conflicts: number;
  childOverrideCount: number;
  childOverrides: BatchGrantChildOverride[];
  conflictDetails: BatchGrantPreviewConflict[];
}

function isGrantActiveAt(g: Pick<SecretGrantRecord, 'status' | 'expires_at'>, now: number): boolean {
  if (g.status !== 'active') return false;
  if (g.expires_at !== null && g.expires_at !== undefined && Number(g.expires_at) <= now) return false;
  return true;
}

export function previewBatchSecretGrants(
  vaultKeys: readonly string[],
  selectedTargets: readonly VaultDistributeTarget[],
  allTargets: readonly VaultDistributeTarget[],
  grants: readonly SecretGrantRecord[],
  now = Date.now(),
): BatchGrantPreview {
  const bySlot = new Map<string, SecretGrantRecord>();
  for (const g of grants) {
    if (isGrantActiveAt(g, now)) {
      bySlot.set(`${g.target_type}:${g.target_id}:${g.target_env_name}`, g);
    }
  }

  let toCreate = 0;
  let unchanged = 0;
  let conflicts = 0;
  const conflictDetails: BatchGrantPreviewConflict[] = [];

  for (const key of vaultKeys) {
    for (const t of selectedTargets) {
      const direct = bySlot.get(`${t.kind}:${t.nodeId}:${key}`);
      if (direct) {
        if (direct.vault_key === key) {
          unchanged++;
        } else {
          conflicts++;
          conflictDetails.push({
            vaultKey: key,
            targetAlias: t.alias,
            conflictVaultKey: direct.vault_key,
            fromHost: t.kind === 'daemon',
          });
        }
        continue;
      }
      if (t.kind === 'node' && t.daemonId) {
        const inherited = bySlot.get(`daemon:${t.daemonId}:${key}`);
        if (inherited) {
          if (inherited.vault_key === key) {
            unchanged++;
          } else {
            conflicts++;
            conflictDetails.push({
              vaultKey: key,
              targetAlias: t.alias,
              conflictVaultKey: inherited.vault_key,
              fromHost: true,
            });
          }
          continue;
        }
      }
      toCreate++;
    }
  }

  // 统计选中整台机器时，下属子节点里对本次所选密钥已存在「节点自己设置」的名单（可展开查看是哪几台）。
  const selectedDaemonIds = new Set(selectedTargets.filter(t => t.kind === 'daemon').map(t => t.nodeId));
  const childOverrides: BatchGrantChildOverride[] = [];
  if (selectedDaemonIds.size > 0) {
    for (const node of allTargets) {
      if (node.kind !== 'node' || !node.daemonId || !selectedDaemonIds.has(node.daemonId)) continue;
      const ownKeys: string[] = [];
      for (const key of vaultKeys) {
        if (bySlot.has(`node:${node.nodeId}:${key}`)) ownKeys.push(key);
      }
      if (ownKeys.length > 0) {
        childOverrides.push({ nodeId: node.nodeId, alias: node.alias, keys: ownKeys });
      }
    }
  }

  return {
    total: vaultKeys.length * selectedTargets.length,
    toCreate,
    unchanged,
    conflicts,
    childOverrideCount: childOverrides.length,
    childOverrides,
    conflictDetails,
  };
}

/** 确认页零术语人话摘要：省略数量为 0 的段；节点覆盖说明用通俗中文。 */
export function formatBatchConfirmSummary(preview: BatchGrantPreview): string {
  const parts: string[] = [];
  if (preview.toCreate > 0) parts.push(`新增 ${preview.toCreate} 项`);
  if (preview.unchanged > 0) parts.push(`已有 ${preview.unchanged} 项不变（有效期和存储方式不改）`);
  if (preview.conflicts > 0) parts.push(`冲突 ${preview.conflicts} 项跳过`);
  const base = parts.length > 0 ? parts.join('，') : '暂无需变更的授权项';
  if (preview.childOverrideCount > 0) {
    return `${base}；有 ${preview.childOverrideCount} 台节点已有自己的设置，不受影响`;
  }
  return base;
}

/** 新增 0 项时的禁用按钮文案。 */
export function formatBatchDisabledSubmitLabel(preview: BatchGrantPreview): string {
  if (preview.total === 0) return '请先选择密钥和目标';
  if (preview.unchanged > 0 && preview.conflicts === 0) return '这些密钥都已授权，不用再授';
  if (preview.conflicts > 0 && preview.unchanged === 0) return '所选目标均有同名冲突，无需再授';
  return '这些密钥都已授权或冲突，不用再授';
}

/** 对比预演计数与 Hub 实际返回计数，判断期间是否有其他人修改了授权。 */
export function detectBatchResultDrift(
  preview: Pick<BatchGrantPreview, 'toCreate' | 'unchanged' | 'conflicts'>,
  actual: BatchSecretGrantSummary,
): boolean {
  return actual.created !== preview.toCreate
    || actual.unchanged !== preview.unchanged
    || actual.conflicts !== preview.conflicts;
}

export function batchCellOutcomeLabel(cell: BatchSecretGrantCellResult): string {
  if (cell.ok) {
    if (cell.created) {
      return cell.legacy ? '已新增授权（旧版节点兼容推送）' : '已新增授权';
    }
    if (cell.unchanged) {
      return cell.inherited ? '已从所属机器继承，保持不变' : '已有授权，保持不变';
    }
    return '已完成';
  }
  if (cell.error === 'target_env_conflict') {
    const src = cell.conflict_source === 'daemon' ? '所属机器' : '该目标';
    return cell.conflict_vault_key
      ? `冲突跳过：${src}已将同名变量指向「${cell.conflict_vault_key}」`
      : `冲突跳过：${src}已有同名变量占用`;
  }
  if (cell.error === 'not_attempted') {
    return '没来得及做（可一键重试）';
  }
  if (cell.error === 'vault_key_missing') {
    return '失败：密钥已不存在';
  }
  if (cell.error === 'target_node_not_found') {
    return '失败：目标节点已不存在';
  }
  if (cell.error === 'grant_target_unsupported') {
    return cell.reason === 'external_secret_server_unsupported'
      ? '失败：该节点连接外部或共享服务，暂不支持自动下发'
      : '失败：该节点版本暂不支持自动下发';
  }
  if (cell.error === 'grant_key_not_deliverable') {
    return cell.message || '失败：这个节点只能使用模型服务商的密钥';
  }
  if (cell.error === 'secret_admin_required' || cell.error === 'user_token_required') {
    return '失败：当前账号没有授权权限';
  }
  return cell.message ? `失败：${cell.message}` : '失败：写入未完成，可重试';
}

/** 提取可重试的「失败 / 没来得及做」项（绝不重复提交已新增、已有不变或冲突跳过项）。 */
export function extractRetryableBatchCells(results: readonly BatchSecretGrantCellResult[]): {
  vaultKeys: string[];
  targets: Array<{ target_type: 'node' | 'daemon'; target_id: string }>;
  count: number;
  notAttemptedOnly: boolean;
} {
  const retryCells = results.filter(r => !r.ok && r.error !== 'target_env_conflict');
  const keys = [...new Set(retryCells.map(r => r.vault_key))];
  const seenTargets = new Set<string>();
  const targets: Array<{ target_type: 'node' | 'daemon'; target_id: string }> = [];
  for (const c of retryCells) {
    const sig = `${c.target_type}:${c.target_id}`;
    if (!seenTargets.has(sig)) {
      seenTargets.add(sig);
      targets.push({ target_type: c.target_type, target_id: c.target_id });
    }
  }
  const notAttemptedOnly = retryCells.length > 0 && retryCells.every(r => r.error === 'not_attempted');
  return { vaultKeys: keys, targets, count: retryCells.length, notAttemptedOnly };
}

/** 仅提取本轮「新建立且为旧版目标」的单元，用于 Phase 1 兼容推送（已有不变项绝不触发）。 */
export function extractLegacyCellsForFallback(
  results: readonly BatchSecretGrantCellResult[],
): BatchSecretGrantCellResult[] {
  return results.filter(r => r.ok === true && r.created === true && r.legacy === true);
}

export interface BatchExecutionProgress {
  stage: 'submitting' | 'fallback' | 'legacy_push';
  completed: number;
  total: number;
  label: string;
}

export type BatchExecutionResult =
  | {
      ok: true;
      usedFallback: boolean;
      summary: BatchSecretGrantSummary;
      results: BatchSecretGrantCellResult[];
      notified_count: number;
    }
  | {
      ok: false;
      usedFallback: boolean;
      code: string;
      error: string;
      partial?: {
        summary: BatchSecretGrantSummary;
        results: BatchSecretGrantCellResult[];
        notified_count: number;
      };
    };

/**
 * 执行批量授权：
 *  1) 优先调用新 Hub 的 POST /api/secrets/grants/batch；
 *  2) 严格仅在 404 + error === 'not_found' 时回退到老 Hub 串行 POST /api/secrets/grants：
 *     - 每个 vault_key 前重新读取最新 grants；
 *     - 跳过直接同源、所属机器继承同源及异源冲突（不覆盖有效期/存储方式，不误触 legacy）；
 *     - 若老 Hub 连 GET /api/secrets/grants 也不支持，则全部标记为 legacy 新建交给 Phase 1 通道。
 */
export async function executeBatchSecretGrantsWithFallback(
  cfg: HubConfig,
  input: {
    vaultKeys: readonly string[];
    targets: readonly VaultDistributeTarget[];
    ttlSeconds?: number | null;
    deliveryMode?: SecretDeliveryMode | null;
  },
  signal?: AbortSignal,
  hooks?: {
    onProgress?: (progress: BatchExecutionProgress) => void;
  },
): Promise<BatchExecutionResult> {
  const vaultKeys = [...new Set(input.vaultKeys.map(k => k.trim()).filter(Boolean))];
  const targets = [...input.targets];
  const totalCells = vaultKeys.length * targets.length;

  hooks?.onProgress?.({
    stage: 'submitting',
    completed: 0,
    total: totalCells,
    label: `正在向服务端提交 ${vaultKeys.length} 把密钥 × ${targets.length} 个目标（共 ${totalCells} 项）…`,
  });

  const batchRes = await createSecretGrantsBatchApi(
    cfg,
    {
      vault_keys: vaultKeys,
      targets: targets.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
      ...(input.ttlSeconds !== undefined ? { ttl_seconds: input.ttlSeconds } : {}),
      ...(input.deliveryMode !== undefined ? { delivery_mode: input.deliveryMode } : {}),
    },
    signal,
  );

  if (batchRes.ok) {
    return {
      ok: true,
      usedFallback: false,
      summary: batchRes.summary,
      results: batchRes.results,
      notified_count: batchRes.notified_count,
    };
  }

  // 严格回退门槛：非 404+not_found 一律直接返回真实错误（含 500 partial），绝不偷偷降级。
  if (!batchRes.fallbackAllowed) {
    return {
      ok: false,
      usedFallback: false,
      code: batchRes.code,
      error: batchRes.error,
      ...(batchRes.partial ? { partial: batchRes.partial } : {}),
    };
  }

  // 老 Hub 串行兼容路径：按 vault_key 逐个执行，每个 key 之前都重新读取当前网络 grants。
  const results: BatchSecretGrantCellResult[] = [];
  const summary: BatchSecretGrantSummary = {
    total: totalCells,
    created: 0,
    unchanged: 0,
    conflicts: 0,
    failed: 0,
    not_attempted: 0,
  };
  let notifiedCount = 0;

  for (let kIdx = 0; kIdx < vaultKeys.length; kIdx++) {
    const vaultKey = vaultKeys[kIdx];
    hooks?.onProgress?.({
      stage: 'fallback',
      completed: kIdx * targets.length,
      total: totalCells,
      label: `正在以旧版兼容模式逐条授权（第 ${kIdx + 1}/${vaultKeys.length} 把：${vaultKey}）…`,
    });

    if (signal?.aborted) {
      for (let rem = kIdx; rem < vaultKeys.length; rem++) {
        for (const t of targets) {
          results.push({ vault_key: vaultKeys[rem], target_type: t.kind, target_id: t.nodeId, ok: false, error: 'not_attempted' });
          summary.not_attempted++;
        }
      }
      break;
    }

    const grantsRes = await fetchSecretGrants(cfg);
    if (!grantsRes.ok) {
      if (grantsRes.unsupported) {
        for (const t of targets) {
          results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: true, created: true, legacy: true });
          summary.created++;
        }
        continue;
      }
      for (const t of targets) {
        results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: false, error: 'grant_write_failed', message: grantsRes.error });
        summary.failed++;
      }
      continue;
    }

    const now = Date.now();
    const bySlot = new Map<string, SecretGrantRecord>();
    for (const g of grantsRes.grants) {
      if (isGrantActiveAt(g, now)) {
        bySlot.set(`${g.target_type}:${g.target_id}:${g.target_env_name}`, g);
      }
    }

    const toCreateTargets: VaultDistributeTarget[] = [];
    for (const t of targets) {
      const direct = bySlot.get(`${t.kind}:${t.nodeId}:${vaultKey}`);
      if (direct) {
        if (direct.vault_key === vaultKey) {
          results.push({
            vault_key: vaultKey,
            target_type: t.kind,
            target_id: t.nodeId,
            ok: true,
            unchanged: true,
            grant_id: direct.grant_id,
          });
          summary.unchanged++;
        } else {
          results.push({
            vault_key: vaultKey,
            target_type: t.kind,
            target_id: t.nodeId,
            ok: false,
            error: 'target_env_conflict',
            conflict_vault_key: direct.vault_key,
            conflict_source: t.kind,
          });
          summary.conflicts++;
        }
        continue;
      }

      if (t.kind === 'node' && t.daemonId) {
        const daemonGrant = bySlot.get(`daemon:${t.daemonId}:${vaultKey}`);
        if (daemonGrant) {
          if (daemonGrant.vault_key === vaultKey) {
            results.push({
              vault_key: vaultKey,
              target_type: 'node',
              target_id: t.nodeId,
              ok: true,
              unchanged: true,
              inherited: true,
              grant_id: daemonGrant.grant_id,
            });
            summary.unchanged++;
          } else {
            results.push({
              vault_key: vaultKey,
              target_type: 'node',
              target_id: t.nodeId,
              ok: false,
              error: 'target_env_conflict',
              conflict_vault_key: daemonGrant.vault_key,
              conflict_source: 'daemon',
            });
            summary.conflicts++;
          }
          continue;
        }
      }

      toCreateTargets.push(t);
    }

    if (toCreateTargets.length === 0) continue;

    const singleRes = await createSecretGrantsApi(cfg, {
      vault_key: vaultKey,
      targets: toCreateTargets.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
      ...(input.ttlSeconds !== undefined ? { ttl_seconds: input.ttlSeconds } : {}),
    });

    if (singleRes.ok) {
      notifiedCount += singleRes.notified_count;
      const legacySet = new Set(singleRes.legacy_targets.map(lt => `${lt.target_type}:${lt.target_id}`));
      const grantByTarget = new Map<string, SecretGrantRecord>();
      for (const g of singleRes.grants) {
        grantByTarget.set(`${g.target_type}:${g.target_id}`, g);
      }
      for (const t of toCreateTargets) {
        const sig = `${t.kind}:${t.nodeId}`;
        const createdGrant = grantByTarget.get(sig);
        results.push({
          vault_key: vaultKey,
          target_type: t.kind,
          target_id: t.nodeId,
          ok: true,
          created: true,
          ...(createdGrant ? { grant_id: createdGrant.grant_id } : {}),
          ...(legacySet.has(sig) ? { legacy: true } : {}),
        });
        summary.created++;
      }
    } else if (singleRes.unsupported) {
      for (const t of toCreateTargets) {
        results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: true, created: true, legacy: true });
        summary.created++;
      }
    } else {
      for (const t of toCreateTargets) {
        results.push({
          vault_key: vaultKey,
          target_type: t.kind,
          target_id: t.nodeId,
          ok: false,
          error: 'grant_write_failed',
          message: singleRes.error,
        });
        summary.failed++;
      }
    }
  }

  hooks?.onProgress?.({
    stage: 'fallback',
    completed: totalCells,
    total: totalCells,
    label: `旧版兼容模式已完成（${totalCells}/${totalCells}）`,
  });

  return {
    ok: true,
    usedFallback: true,
    summary,
    results,
    notified_count: notifiedCount,
  };
}
