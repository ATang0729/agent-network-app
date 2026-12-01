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
  revokeSecretGrantApi,
  type BatchSecretGrantCellResult,
  type BatchSecretGrantSummary,
  type HubConfig,
  type HubSecretKey,
  type SecretDeliveryMode,
  type SecretGrantRecord,
} from './api';
import { descriptionLooksLikeSecret } from './hub-token-management';
import type { VaultDistributeItemResult, VaultDistributeTarget } from './vault-distribution';

export const MAX_SECRET_GROUP_CODEPOINTS = 40;
export const MAX_BATCH_KEYS = 50;
export const MAX_BATCH_TARGETS = 100;
export const MAX_BATCH_CELLS = 200;
export const MAX_TOTAL_BATCH_CELLS = 2000;
export const DEFAULT_409_RETRY_DELAY_MS = 2000;
export const DEFAULT_409_MAX_RETRIES = 3;
/** Hub 批量写入最长约 20 秒；断网/超时后距提交不足 25 秒时，未查到生效的格子先标「还不确定」。 */
export const RECONCILE_SETTLE_WINDOW_MS = 25_000;
export const HUB_TTL_UNSUPPORTED_MESSAGE = '这个 Hub 不支持有效期，授权会一直有效';
export const LEGACY_TARGETS_NO_EXPIRY_HEADING = '这些节点不支持自动到期';
export const LEGACY_NO_EXPIRY_MESSAGE = '这个节点不支持自动到期，授权没有下发';
export const LEGACY_NO_EXPIRY_EXISTING_UNTOUCHED_MESSAGE = '这个节点不支持自动到期，原来的授权没有动';
export const LEGACY_NO_EXPIRY_CLEANUP_FAILED_MESSAGE = '这个节点不支持自动到期。授权记录没撤掉，请在授权列表里取消后再试';

export function formatCustomEnvConflictMessage(conflictVaultKey: string): string {
  return `这个名字已经给了 ${conflictVaultKey}，换个名字或先取消它`;
}

export function isLegacyVaultTarget(t: Pick<VaultDistributeTarget, 'grantsCapable'>): boolean {
  return t.grantsCapable === false;
}

export interface BatchTtlLegacyEvaluation {
  /** Hub 不支持授权接口且选了非「永久」时，禁止提交并说明原因。 */
  hubTtlBlocked: boolean;
  hubTtlReason: string | null;
  /** 选中目标中不支持自动到期的旧版节点/机器（仅在选了非「永久」时才列出，默认不勾）。 */
  legacyTargetsWithoutExpiry: VaultDistributeTarget[];
  /** 实际会提交的目标：选非「永久」时排除未勾选确认的旧版目标；选「永久」时全部包含。 */
  effectiveTargets: VaultDistributeTarget[];
  /** 因默认未勾选而被排除的旧版目标。 */
  excludedLegacyTargets: VaultDistributeTarget[];
}

export function evaluateBatchTtlAndLegacyTargets(params: {
  selectedTargets: readonly VaultDistributeTarget[];
  ttlSeconds: number | null;
  grantsUnsupported: boolean;
  confirmedLegacyTargetIds: readonly string[];
}): BatchTtlLegacyEvaluation {
  const hasFiniteTtl = params.ttlSeconds !== null && params.ttlSeconds > 0;
  if (params.grantsUnsupported && hasFiniteTtl) {
    return {
      hubTtlBlocked: true,
      hubTtlReason: `${HUB_TTL_UNSUPPORTED_MESSAGE}，请改为「永久」后再提交`,
      legacyTargetsWithoutExpiry: [],
      effectiveTargets: [],
      excludedLegacyTargets: [],
    };
  }
  if (!hasFiniteTtl) {
    return {
      hubTtlBlocked: false,
      hubTtlReason: null,
      legacyTargetsWithoutExpiry: [],
      effectiveTargets: [...params.selectedTargets],
      excludedLegacyTargets: [],
    };
  }
  const confirmed = new Set(params.confirmedLegacyTargetIds);
  const legacyTargetsWithoutExpiry: VaultDistributeTarget[] = [];
  const effectiveTargets: VaultDistributeTarget[] = [];
  const excludedLegacyTargets: VaultDistributeTarget[] = [];
  for (const t of params.selectedTargets) {
    if (isLegacyVaultTarget(t)) {
      legacyTargetsWithoutExpiry.push(t);
      if (confirmed.has(t.id)) effectiveTargets.push(t);
      else excludedLegacyTargets.push(t);
    } else {
      effectiveTargets.push(t);
    }
  }
  return {
    hubTtlBlocked: false,
    hubTtlReason: null,
    legacyTargetsWithoutExpiry,
    effectiveTargets,
    excludedLegacyTargets,
  };
}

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
  const product = keyCount * targetCount;
  if (product > MAX_TOTAL_BATCH_CELLS) {
    return `单次批量授权最多支持 ${MAX_TOTAL_BATCH_CELLS} 项（当前已选 ${keyCount} × ${targetCount} = ${product} 项），请适当减少选择后再试`;
  }
  return null;
}

export function formatTtlLabel(ttlSeconds: number | null | undefined): string {
  if (ttlSeconds == null || ttlSeconds <= 0) return '永久';
  if (ttlSeconds === 86400) return '24 小时';
  if (ttlSeconds === 7 * 86400) return '7 天';
  if (ttlSeconds === 30 * 86400) return '30 天';
  if (ttlSeconds % 86400 === 0) return `${ttlSeconds / 86400} 天`;
  if (ttlSeconds % 3600 === 0) return `${ttlSeconds / 3600} 小时`;
  return `${Math.max(1, Math.round(ttlSeconds / 60))} 分钟`;
}

export interface BatchGrantPreviewConflict {
  vaultKey: string;
  targetEnvName?: string;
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
  nowOrOpts?: number | { now?: number; targetEnvName?: string | null },
): BatchGrantPreview {
  const now = typeof nowOrOpts === 'number' ? nowOrOpts : (nowOrOpts?.now ?? Date.now());
  const customTargetEnv = typeof nowOrOpts === 'object' && nowOrOpts ? (nowOrOpts.targetEnvName?.trim() || null) : null;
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
    const slotEnv = vaultKeys.length === 1 && customTargetEnv ? customTargetEnv : key;
    for (const t of selectedTargets) {
      const direct = bySlot.get(`${t.kind}:${t.nodeId}:${slotEnv}`);
      if (direct) {
        if (direct.vault_key === key) {
          unchanged++;
        } else {
          conflicts++;
          conflictDetails.push({
            vaultKey: key,
            ...(slotEnv !== key ? { targetEnvName: slotEnv } : {}),
            targetAlias: t.alias,
            conflictVaultKey: direct.vault_key,
            fromHost: t.kind === 'daemon',
          });
        }
        continue;
      }
      if (t.kind === 'node' && t.daemonId) {
        const inherited = bySlot.get(`daemon:${t.daemonId}:${slotEnv}`);
        if (inherited) {
          if (inherited.vault_key === key) {
            unchanged++;
          } else {
            conflicts++;
            conflictDetails.push({
              vaultKey: key,
              ...(slotEnv !== key ? { targetEnvName: slotEnv } : {}),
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
        const slotEnv = vaultKeys.length === 1 && customTargetEnv ? customTargetEnv : key;
        if (bySlot.has(`node:${node.nodeId}:${slotEnv}`)) ownKeys.push(slotEnv);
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

/**
 * 对比预演计数与 Hub 实际返回计数，判断期间是否有其他人修改了授权。
 * 仅当 unchanged / conflicts 比预演多，或 created 比预演多时才算漂移；
 * 失败与没来得及做导致 created 变少绝不算漂移。
 */
export function detectBatchResultDrift(
  preview: Pick<BatchGrantPreview, 'toCreate' | 'unchanged' | 'conflicts'>,
  actual: BatchSecretGrantSummary,
): boolean {
  return actual.unchanged > preview.unchanged
    || actual.conflicts > preview.conflicts
    || actual.created > preview.toCreate;
}

export function batchCellOutcomeLabel(cell: BatchSecretGrantCellResult): string {
  if (cell.ok && cell.reconciled === 'created') {
    if (cell.reconcileLegacyUnknown) return '已生效（本次新增；无法判断节点版本，请核对旧版兼容）';
    return cell.legacy ? '已生效（本次新增，旧版节点兼容推送）' : '已生效（本次新增）';
  }
  if (cell.ok && cell.reconciled === 'unchanged') {
    return cell.inherited ? '已从所属机器继承，保持不变' : '已有授权，保持不变';
  }
  if (cell.ok && cell.reconciled === 'applied') {
    if (cell.reconcileLegacyUnknown) return '已生效（无法判断节点版本，请核对旧版兼容）';
    return '已生效（服务端已确认）';
  }
  if (cell.reconciled === 'uncertain' || cell.error === 'reconcile_uncertain') {
    return cell.message || '还不确定（请先重新核对）';
  }
  if (cell.reconciled === 'not_applied' || cell.error === 'reconcile_not_applied') {
    return '没生效（可一键重试）';
  }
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
    if (cell.message) return cell.message;
    const src = cell.conflict_source === 'daemon' ? '所属机器' : '该目标';
    return cell.conflict_vault_key
      ? `冲突跳过：${src}已将同名变量指向「${cell.conflict_vault_key}」`
      : `冲突跳过：${src}已有同名变量占用`;
  }
  if (cell.error === 'legacy_no_expiry_cleanup_failed') {
    return cell.message || LEGACY_NO_EXPIRY_CLEANUP_FAILED_MESSAGE;
  }
  if (cell.error === 'legacy_no_expiry') {
    return cell.message || LEGACY_NO_EXPIRY_MESSAGE;
  }
  if (cell.error === 'not_attempted') {
    return '没来得及做（可一键重试）';
  }
  if (cell.error === 'legacy_push_failed') {
    return cell.message ? `失败：${cell.message}` : '失败：旧版节点推送未确认';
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

export interface BatchCellGroup {
  vaultKeys: string[];
  targets: VaultDistributeTarget[];
}

export function summarizeBatchResults(results: readonly BatchSecretGrantCellResult[]): BatchSecretGrantSummary {
  let created = 0;
  let unchanged = 0;
  let applied = 0;
  let conflicts = 0;
  let failed = 0;
  let not_attempted = 0;
  for (const r of results) {
    if (r.ok) {
      if (r.created === true) created++;
      else if (r.unchanged === true || r.reconciled === 'unchanged') unchanged++;
      else if (r.reconciled === 'applied') applied++;
      else unchanged++;
    } else if (r.error === 'target_env_conflict' || r.reconciled === 'conflict') {
      conflicts++;
    } else if (r.error === 'not_attempted') {
      not_attempted++;
    } else {
      failed++;
    }
  }
  return {
    total: results.length,
    created,
    unchanged,
    conflicts,
    failed,
    not_attempted,
    ...(applied > 0 ? { applied } : {}),
  };
}

/** 将重试或重新核对后的新结果合并回上一轮结果，保留上一轮已成功 / 不变 / 冲突的格子。 */
export function mergeBatchRetryResults(
  previousResults: readonly BatchSecretGrantCellResult[],
  updatedResults: readonly BatchSecretGrantCellResult[],
): BatchSecretGrantCellResult[] {
  const bySig = new Map<string, BatchSecretGrantCellResult>();
  for (const r of updatedResults) {
    bySig.set(`${r.vault_key}|${r.target_type}:${r.target_id}`, r);
  }
  const seen = new Set<string>();
  const merged: BatchSecretGrantCellResult[] = [];
  for (const prev of previousResults) {
    const sig = `${prev.vault_key}|${prev.target_type}:${prev.target_id}`;
    seen.add(sig);
    merged.push(bySig.get(sig) ?? prev);
  }
  for (const r of updatedResults) {
    const sig = `${r.vault_key}|${r.target_type}:${r.target_id}`;
    if (!seen.has(sig)) {
      seen.add(sig);
      merged.push(r);
    }
  }
  return merged;
}

/**
 * 按精确的 (vault_key, target) 组合提取可重试项：
 *  - 绝不笛卡尔积扩大范围，且排除「还不确定」项；
 *  - `legacy_push_failed` 项（服务端已授权、仅旧节点推送失败）拆到 legacyPushRetryCells，重试时只重做推送，不再重发授权。
 */
export function extractRetryableBatchCells(
  results: readonly BatchSecretGrantCellResult[],
  targetBySig?: ReadonlyMap<string, VaultDistributeTarget>,
): {
  vaultKeys: string[];
  targets: Array<{ target_type: 'node' | 'daemon'; target_id: string }>;
  count: number;
  notAttemptedOnly: boolean;
  cellGroups: BatchCellGroup[];
  legacyPushRetryCells: BatchSecretGrantCellResult[];
} {
  const retryCells = results.filter(
    r => !r.ok
      && r.error !== 'target_env_conflict'
      && r.error !== 'legacy_no_expiry'
      && r.error !== 'legacy_no_expiry_cleanup_failed'
      && r.error !== 'reconcile_uncertain'
      && r.reconciled !== 'uncertain',
  );
  const legacyPushRetryCells = retryCells.filter(r => r.error === 'legacy_push_failed');
  const grantRetryCells = retryCells.filter(r => r.error !== 'legacy_push_failed');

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

  const targetsPerKey = new Map<string, Map<string, VaultDistributeTarget>>();
  for (const c of grantRetryCells) {
    const sig = `${c.target_type}:${c.target_id}`;
    let keyMap = targetsPerKey.get(c.vault_key);
    if (!keyMap) {
      keyMap = new Map();
      targetsPerKey.set(c.vault_key, keyMap);
    }
    if (!keyMap.has(sig)) {
      const resolved = targetBySig?.get(sig) ?? {
        id: sig,
        kind: c.target_type,
        nodeId: c.target_id,
        alias: c.target_id,
        daemonId: null,
      };
      keyMap.set(sig, resolved);
    }
  }

  // 把目标集合完全相同的密钥合并成同一组，目标集合不同的密钥严格分开，一格不多。
  const groupsByTargetSig = new Map<string, BatchCellGroup>();
  for (const [vk, tMap] of targetsPerKey) {
    const sortedTargets = [...tMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    const sig = sortedTargets.map(t => t.id).join('\0');
    const existing = groupsByTargetSig.get(sig);
    if (existing) {
      existing.vaultKeys.push(vk);
    } else {
      groupsByTargetSig.set(sig, { vaultKeys: [vk], targets: sortedTargets });
    }
  }
  const cellGroups = [...groupsByTargetSig.values()].map(g => ({
    vaultKeys: g.vaultKeys.sort((a, b) => a.localeCompare(b)),
    targets: g.targets,
  }));

  const notAttemptedOnly = retryCells.length > 0 && retryCells.every(r => r.error === 'not_attempted');
  return { vaultKeys: keys, targets, count: retryCells.length, notAttemptedOnly, cellGroups, legacyPushRetryCells };
}

/** 将精确单元组切成符合单次 Hub 上限（≤50 把、≤100 目标、≤200 格）的顺序分段，不增加任何额外格。 */
export function chunkBatchCellGroups(groups: readonly BatchCellGroup[]): BatchCellGroup[] {
  const chunks: BatchCellGroup[] = [];
  for (const g of groups) {
    const uniqueKeys = [...new Set(g.vaultKeys.map(k => k.trim()).filter(Boolean))];
    const uniqueTargetsMap = new Map<string, VaultDistributeTarget>();
    for (const t of g.targets) uniqueTargetsMap.set(t.id, t);
    const uniqueTargets = [...uniqueTargetsMap.values()];
    if (uniqueKeys.length === 0 || uniqueTargets.length === 0) continue;

    for (let ki = 0; ki < uniqueKeys.length; ki += MAX_BATCH_KEYS) {
      const keySlice = uniqueKeys.slice(ki, ki + MAX_BATCH_KEYS);
      const maxTargetsForSlice = Math.min(
        MAX_BATCH_TARGETS,
        Math.max(1, Math.floor(MAX_BATCH_CELLS / keySlice.length)),
      );
      for (let ti = 0; ti < uniqueTargets.length; ti += maxTargetsForSlice) {
        const targetSlice = uniqueTargets.slice(ti, ti + maxTargetsForSlice);
        chunks.push({ vaultKeys: keySlice, targets: targetSlice });
      }
    }
  }
  return chunks;
}

/** 结果列表排序与分组：不确定 → 失败 → 没来得及做 → 冲突排前，成功项折叠归入 successRows。 */
export function partitionAndSortBatchResults(results: readonly BatchSecretGrantCellResult[]): {
  attentionRows: BatchSecretGrantCellResult[];
  successRows: BatchSecretGrantCellResult[];
} {
  const attentionRows: BatchSecretGrantCellResult[] = [];
  const successRows: BatchSecretGrantCellResult[] = [];

  const priorityOf = (r: BatchSecretGrantCellResult): number => {
    if (r.reconciled === 'uncertain' || r.error === 'reconcile_uncertain') return 0;
    if (r.error === 'target_env_conflict' || r.reconciled === 'conflict') return 3;
    if (r.error === 'not_attempted') return 2;
    return 1;
  };

  for (const r of results) {
    if (r.ok) successRows.push(r);
    else attentionRows.push(r);
  }
  attentionRows.sort((a, b) => {
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    const ka = a.vault_key.localeCompare(b.vault_key);
    if (ka !== 0) return ka;
    return a.target_id.localeCompare(b.target_id);
  });
  return { attentionRows, successRows };
}

/**
 * 仅提取本轮「新建立或核对出已生效且为旧版目标」的单元，用于 Phase 1 兼容推送：
 *  - 已有不变项（unchanged / reconciled === 'unchanged'）绝不触发；
 *  - 核对出已生效的新建/无快照旧版节点（reconciled === 'created' | 'applied' 且 legacy === true）必须补推送。
 */
export function extractLegacyCellsForFallback(
  results: readonly BatchSecretGrantCellResult[],
): BatchSecretGrantCellResult[] {
  return results.filter(
    r => r.ok === true
      && r.legacy === true
      && r.unchanged !== true
      && r.reconciled !== 'unchanged'
      && (r.created === true || r.reconciled === 'created' || r.reconciled === 'applied'),
  );
}

export interface ReconcileBatchCellsOptions {
  /** 提交前读到的现有授权快照；传入时可精确区分「之前就有（unchanged）」与「本次新增（created）」，缺省则标「已生效」且不计入 created。 */
  preSubmitGrants?: readonly SecretGrantRecord[] | null;
  /** 单条改变量名时的目标变量名；缺省与 vaultKey 同名。 */
  targetEnvName?: string | null;
  /** 本次提交发起时间戳（ms）；距提交不足 settleWindowMs（默认 25s）时，未查到的格子先标「还不确定」。 */
  submittedAtMs?: number;
  /** 可选当前时间戳覆盖（仅用于确定性单测）。 */
  nowMs?: number;
  /** Hub 批量写入结算等待窗口（默认 25000ms，Hub 最长 20s）。 */
  settleWindowMs?: number;
}

function classifyGrantLegacyForTarget(
  grant: SecretGrantRecord,
  target: VaultDistributeTarget,
): { legacy: boolean; legacyUnknown: boolean } {
  if (target.kind === 'daemon') return { legacy: false, legacyUnknown: false };
  if (grant.node_grants_capable === false) return { legacy: true, legacyUnknown: false };
  if (grant.node_grants_capable === true) return { legacy: false, legacyUnknown: false };
  return { legacy: false, legacyUnknown: true };
}

function wasActiveInSnapshot(
  vaultKey: string,
  slotEnvName: string,
  target: VaultDistributeTarget,
  beforeMap: ReadonlyMap<string, SecretGrantRecord>,
): boolean {
  const preDirect = beforeMap.get(`${target.kind}:${target.nodeId}:${slotEnvName}`);
  if (preDirect && preDirect.vault_key === vaultKey) return true;
  if (target.kind === 'node' && target.daemonId) {
    const preInherited = beforeMap.get(`daemon:${target.daemonId}:${slotEnvName}`);
    if (preInherited && preInherited.vault_key === vaultKey) return true;
  }
  return false;
}

/** 当批量请求超时/断网、结果未知时，重读 Hub 现有授权并逐格核对「本次新增 / 已有不变 / 已生效 / 没生效 / 冲突 / 还不确定」。 */
export async function reconcileUnknownBatchCells(
  cfg: HubConfig,
  cells: ReadonlyArray<{ vaultKey: string; target: VaultDistributeTarget }>,
  opts?: ReconcileBatchCellsOptions,
): Promise<{
  results: BatchSecretGrantCellResult[];
  hasUncertain: boolean;
  reconcileReadyAt: number | null;
}> {
  const now = opts?.nowMs ?? Date.now();
  const settleWindowMs = opts?.settleWindowMs ?? RECONCILE_SETTLE_WINDOW_MS;
  const hubStillCouldBeWriting = opts?.submittedAtMs != null && (now - opts.submittedAtMs) < settleWindowMs;
  const settleReadyAt = hubStillCouldBeWriting && opts?.submittedAtMs != null
    ? opts.submittedAtMs + settleWindowMs
    : null;

  const grantsRes = await fetchSecretGrants(cfg);
  if (!grantsRes.ok) {
    return {
      hasUncertain: true,
      reconcileReadyAt: settleReadyAt,
      results: cells.map(({ vaultKey, target }) => ({
        vault_key: vaultKey,
        target_type: target.kind,
        target_id: target.nodeId,
        ok: false,
        error: 'reconcile_uncertain',
        reconciled: 'uncertain',
      })),
    };
  }

  const bySlot = buildActiveGrantMap(grantsRes.grants, now);
  const beforeMap = opts?.preSubmitGrants != null ? buildActiveGrantMap(opts.preSubmitGrants, now) : null;

  const results: BatchSecretGrantCellResult[] = [];
  let hasUncertain = false;

  for (const { vaultKey, target } of cells) {
    const slotEnv = opts?.targetEnvName?.trim() || vaultKey;
    const direct = bySlot.get(`${target.kind}:${target.nodeId}:${slotEnv}`);
    if (direct) {
      if (direct.vault_key === vaultKey) {
        if (beforeMap && wasActiveInSnapshot(vaultKey, slotEnv, target, beforeMap)) {
          results.push({
            vault_key: vaultKey,
            target_type: target.kind,
            target_id: target.nodeId,
            ok: true,
            created: false,
            unchanged: true,
            grant_id: direct.grant_id,
            reconciled: 'unchanged',
          });
        } else {
          const { legacy, legacyUnknown } = classifyGrantLegacyForTarget(direct, target);
          if (beforeMap) {
            results.push({
              vault_key: vaultKey,
              target_type: target.kind,
              target_id: target.nodeId,
              ok: true,
              created: true,
              unchanged: false,
              grant_id: direct.grant_id,
              reconciled: 'created',
              ...(legacy ? { legacy: true } : {}),
              ...(legacyUnknown ? { reconcileLegacyUnknown: true } : {}),
            });
          } else {
            results.push({
              vault_key: vaultKey,
              target_type: target.kind,
              target_id: target.nodeId,
              ok: true,
              created: false,
              unchanged: false,
              grant_id: direct.grant_id,
              reconciled: 'applied',
              ...(legacy ? { legacy: true } : {}),
              ...(legacyUnknown ? { reconcileLegacyUnknown: true } : {}),
            });
          }
        }
      } else {
        results.push({
          vault_key: vaultKey,
          target_type: target.kind,
          target_id: target.nodeId,
          ok: false,
          error: 'target_env_conflict',
          conflict_vault_key: direct.vault_key,
          conflict_source: target.kind,
          reconciled: 'conflict',
        });
      }
      continue;
    }
    if (target.kind === 'node' && target.daemonId) {
      const inherited = bySlot.get(`daemon:${target.daemonId}:${slotEnv}`);
      if (inherited) {
        if (inherited.vault_key === vaultKey) {
          if (beforeMap && wasActiveInSnapshot(vaultKey, slotEnv, target, beforeMap)) {
            results.push({
              vault_key: vaultKey,
              target_type: 'node',
              target_id: target.nodeId,
              ok: true,
              created: false,
              unchanged: true,
              inherited: true,
              grant_id: inherited.grant_id,
              reconciled: 'unchanged',
            });
          } else {
            results.push({
              vault_key: vaultKey,
              target_type: 'node',
              target_id: target.nodeId,
              ok: true,
              created: beforeMap !== null,
              unchanged: false,
              inherited: true,
              grant_id: inherited.grant_id,
              reconciled: beforeMap !== null ? 'created' : 'applied',
            });
          }
        } else {
          results.push({
            vault_key: vaultKey,
            target_type: 'node',
            target_id: target.nodeId,
            ok: false,
            error: 'target_env_conflict',
            conflict_vault_key: inherited.vault_key,
            conflict_source: 'daemon',
            reconciled: 'conflict',
          });
        }
        continue;
      }
    }
    if (hubStillCouldBeWriting) {
      hasUncertain = true;
      results.push({
        vault_key: vaultKey,
        target_type: target.kind,
        target_id: target.nodeId,
        ok: false,
        error: 'reconcile_uncertain',
        reconciled: 'uncertain',
        message: '还不确定（服务端可能仍在写入，请 25 秒后再点「重新核对」）',
      });
    } else {
      results.push({
        vault_key: vaultKey,
        target_type: target.kind,
        target_id: target.nodeId,
        ok: false,
        error: 'reconcile_not_applied',
        reconciled: 'not_applied',
      });
    }
  }

  return { results, hasUncertain, reconcileReadyAt: hasUncertain ? settleReadyAt : null };
}

export interface BatchExecutionProgress {
  stage: 'submitting' | 'fallback' | 'legacy_push' | 'reconciling';
  completed: number;
  total: number;
  label: string;
  chunkIndex?: number;
  chunkCount?: number;
}

export type BatchExecutionResult =
  | {
      ok: true;
      usedFallback: boolean;
      reconciled?: boolean;
      hasUncertain?: boolean;
      reconcileReadyAt?: number | null;
      summary: BatchSecretGrantSummary;
      results: BatchSecretGrantCellResult[];
      notified_count: number;
    }
  | {
      ok: false;
      usedFallback: boolean;
      reconciled?: boolean;
      hasUncertain?: boolean;
      reconcileReadyAt?: number | null;
      stopped?: boolean;
      code: string;
      error: string;
      partial?: {
        summary: BatchSecretGrantSummary;
        results: BatchSecretGrantCellResult[];
        notified_count: number;
      };
    };

function sleepMs(
  ms: number,
  shouldStop?: () => boolean,
  subscribeStop?: (cb: () => void) => () => void,
): Promise<void> {
  if (shouldStop?.()) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    let unsub: (() => void) | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub?.();
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (subscribeStop) {
      unsub = subscribeStop(finish);
      if (shouldStop?.()) finish();
    }
  });
}

function expandGroupsToCells(groups: readonly BatchCellGroup[]): Array<{ vaultKey: string; target: VaultDistributeTarget }> {
  const out: Array<{ vaultKey: string; target: VaultDistributeTarget }> = [];
  for (const g of groups) {
    for (const vaultKey of g.vaultKeys) {
      for (const target of g.targets) {
        out.push({ vaultKey, target });
      }
    }
  }
  return out;
}

function classifyTargetAgainstGrants(
  vaultKey: string,
  t: VaultDistributeTarget,
  bySlot: ReadonlyMap<string, SecretGrantRecord>,
): { kind: 'unchanged' | 'conflict'; cell: BatchSecretGrantCellResult } | { kind: 'create' } {
  const direct = bySlot.get(`${t.kind}:${t.nodeId}:${vaultKey}`);
  if (direct) {
    if (direct.vault_key === vaultKey) {
      return {
        kind: 'unchanged',
        cell: {
          vault_key: vaultKey,
          target_type: t.kind,
          target_id: t.nodeId,
          ok: true,
          unchanged: true,
          grant_id: direct.grant_id,
        },
      };
    }
    return {
      kind: 'conflict',
      cell: {
        vault_key: vaultKey,
        target_type: t.kind,
        target_id: t.nodeId,
        ok: false,
        error: 'target_env_conflict',
        conflict_vault_key: direct.vault_key,
        conflict_source: t.kind,
      },
    };
  }
  if (t.kind === 'node' && t.daemonId) {
    const daemonGrant = bySlot.get(`daemon:${t.daemonId}:${vaultKey}`);
    if (daemonGrant) {
      if (daemonGrant.vault_key === vaultKey) {
        return {
          kind: 'unchanged',
          cell: {
            vault_key: vaultKey,
            target_type: 'node',
            target_id: t.nodeId,
            ok: true,
            unchanged: true,
            inherited: true,
            grant_id: daemonGrant.grant_id,
          },
        };
      }
      return {
        kind: 'conflict',
        cell: {
          vault_key: vaultKey,
          target_type: 'node',
          target_id: t.nodeId,
          ok: false,
          error: 'target_env_conflict',
          conflict_vault_key: daemonGrant.vault_key,
          conflict_source: 'daemon',
        },
      };
    }
  }
  return { kind: 'create' };
}

function buildActiveGrantMap(grants: readonly SecretGrantRecord[], now = Date.now()): Map<string, SecretGrantRecord> {
  const bySlot = new Map<string, SecretGrantRecord>();
  for (const g of grants) {
    if (isGrantActiveAt(g, now)) {
      bySlot.set(`${g.target_type}:${g.target_id}:${g.target_env_name}`, g);
    }
  }
  return bySlot;
}

/** 老 Hub 串行兼容路径：按精确 (vaultKey, targets) 顺序执行；单把遇 400/404 自动按目标逐个重发并在每次前重读授权；登出/切号/切网后立即停发后续写请求。 */
async function executeOldHubSequentialFallback(
  cfg: HubConfig,
  groups: readonly BatchCellGroup[],
  opts: {
    ttlSeconds?: number | null;
    timeoutMs?: number;
    preSubmitGrants?: readonly SecretGrantRecord[] | null;
    submittedAtMs?: number;
    settleWindowMs?: number;
    nowMs?: number;
  },
  signal?: AbortSignal,
  hooks?: {
    onProgress?: (progress: BatchExecutionProgress) => void;
    shouldStop?: () => boolean;
  },
): Promise<BatchExecutionResult> {
  const perKeyTargets = new Map<string, VaultDistributeTarget[]>();
  for (const g of groups) {
    for (const k of g.vaultKeys) {
      let arr = perKeyTargets.get(k);
      if (!arr) {
        arr = [];
        perKeyTargets.set(k, arr);
      }
      const existingIds = new Set(arr.map(t => t.id));
      for (const t of g.targets) {
        if (!existingIds.has(t.id)) {
          existingIds.add(t.id);
          arr.push(t);
        }
      }
    }
  }

  const keyEntries = [...perKeyTargets.entries()];
  const totalCells = keyEntries.reduce((acc, [, list]) => acc + list.length, 0);
  const results: BatchSecretGrantCellResult[] = [];
  let notifiedCount = 0;
  let hasUncertain = false;
  let didReconcile = false;
  let reconcileReadyAt: number | null = null;

  for (let kIdx = 0; kIdx < keyEntries.length; kIdx++) {
    if (hooks?.shouldStop?.()) {
      return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
    }
    const [vaultKey, targets] = keyEntries[kIdx];
    hooks?.onProgress?.({
      stage: 'fallback',
      completed: results.length,
      total: totalCells,
      label: `正在以旧版兼容模式逐条授权（第 ${kIdx + 1}/${keyEntries.length} 把：${vaultKey}）…`,
    });

    if (signal?.aborted) {
      for (let rem = kIdx; rem < keyEntries.length; rem++) {
        const [rk, rTargets] = keyEntries[rem];
        for (const t of rTargets) {
          results.push({ vault_key: rk, target_type: t.kind, target_id: t.nodeId, ok: false, error: 'not_attempted' });
        }
      }
      break;
    }

    const grantsRes = await fetchSecretGrants(cfg);
    if (hooks?.shouldStop?.()) {
      return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
    }
    if (!grantsRes.ok) {
      if (grantsRes.unsupported) {
        if (opts.ttlSeconds != null && opts.ttlSeconds > 0) {
          return {
            ok: false,
            usedFallback: true,
            code: 'ttl_unsupported_on_legacy_hub',
            error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交`,
          };
        }
        for (const t of targets) {
          results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: true, created: true, legacy: true });
        }
        continue;
      }
      for (const t of targets) {
        results.push({
          vault_key: vaultKey,
          target_type: t.kind,
          target_id: t.nodeId,
          ok: false,
          error: 'grant_write_failed',
          message: grantsRes.error,
        });
      }
      continue;
    }

    const bySlot = buildActiveGrantMap(grantsRes.grants);
    const toCreateTargets: VaultDistributeTarget[] = [];
    for (const t of targets) {
      const decision = classifyTargetAgainstGrants(vaultKey, t, bySlot);
      if (decision.kind === 'create') toCreateTargets.push(t);
      else results.push(decision.cell);
    }

    if (toCreateTargets.length === 0) continue;
    if (signal?.aborted || hooks?.shouldStop?.()) {
      if (hooks?.shouldStop?.()) {
        return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
      }
      for (const t of toCreateTargets) {
        results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: false, error: 'not_attempted' });
      }
      continue;
    }

    const reqSubmittedAt = opts.submittedAtMs ?? Date.now();
    const singleRes = await createSecretGrantsApi(
      cfg,
      {
        vault_key: vaultKey,
        targets: toCreateTargets.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
        ...(opts.ttlSeconds !== undefined ? { ttl_seconds: opts.ttlSeconds } : {}),
      },
      opts.timeoutMs,
    );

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
      }
      continue;
    }

    if (singleRes.unsupported) {
      if (opts.ttlSeconds != null && opts.ttlSeconds > 0) {
        return {
          ok: false,
          usedFallback: true,
          code: 'ttl_unsupported_on_legacy_hub',
          error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交`,
        };
      }
      for (const t of toCreateTargets) {
        results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: true, created: true, legacy: true });
      }
      continue;
    }

    if (singleRes.outcomeUnknown) {
      if (hooks?.shouldStop?.()) {
        return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
      }
      hooks?.onProgress?.({
        stage: 'reconciling',
        completed: results.length,
        total: totalCells,
        label: `连接中断，正在向服务端核对 ${vaultKey} 是否已生效…`,
      });
      const rec = await reconcileUnknownBatchCells(
        cfg,
        toCreateTargets.map(t => ({ vaultKey, target: t })),
        {
          preSubmitGrants: grantsRes.grants,
          submittedAtMs: reqSubmittedAt,
          settleWindowMs: opts.settleWindowMs,
          nowMs: opts.nowMs,
        },
      );
      didReconcile = true;
      if (rec.hasUncertain) hasUncertain = true;
      if (rec.reconcileReadyAt) reconcileReadyAt = Math.max(reconcileReadyAt ?? 0, rec.reconcileReadyAt);
      results.push(...rec.results);
      continue;
    }

    // 契约第 8 条：老 Hub 单把接口整批校验遇 400 / 404（非密钥本身缺失）时，按目标逐个重发并在每个目标发前重读授权。
    const canIsolatePerTarget = toCreateTargets.length > 1
      && (singleRes.status === 400 || singleRes.status === 404)
      && singleRes.code !== 'vault_key_missing';

    if (canIsolatePerTarget) {
      for (const t of toCreateTargets) {
        if (hooks?.shouldStop?.()) {
          return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
        }
        if (signal?.aborted) {
          results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: false, error: 'not_attempted' });
          continue;
        }
        const freshGrantsRes = await fetchSecretGrants(cfg);
        if (hooks?.shouldStop?.()) {
          return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
        }
        if (!freshGrantsRes.ok) {
          if (freshGrantsRes.unsupported) {
            if (opts.ttlSeconds != null && opts.ttlSeconds > 0) {
              return {
                ok: false,
                usedFallback: true,
                code: 'ttl_unsupported_on_legacy_hub',
                error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交`,
              };
            }
            results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: true, created: true, legacy: true });
          } else {
            results.push({
              vault_key: vaultKey,
              target_type: t.kind,
              target_id: t.nodeId,
              ok: false,
              error: 'grant_write_failed',
              message: freshGrantsRes.error,
            });
          }
          continue;
        }
        const freshDecision = classifyTargetAgainstGrants(vaultKey, t, buildActiveGrantMap(freshGrantsRes.grants));
        if (freshDecision.kind !== 'create') {
          results.push(freshDecision.cell);
          continue;
        }
        if (hooks?.shouldStop?.()) {
          return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
        }

        const oneSubmittedAt = opts.submittedAtMs ?? Date.now();
        const oneRes = await createSecretGrantsApi(
          cfg,
          {
            vault_key: vaultKey,
            targets: [{ target_type: t.kind, target_id: t.nodeId }],
            ...(opts.ttlSeconds !== undefined ? { ttl_seconds: opts.ttlSeconds } : {}),
          },
          opts.timeoutMs,
        );
        if (oneRes.ok) {
          notifiedCount += oneRes.notified_count;
          const legacySet = new Set(oneRes.legacy_targets.map(lt => `${lt.target_type}:${lt.target_id}`));
          const sig = `${t.kind}:${t.nodeId}`;
          const createdGrant = oneRes.grants.find(g => `${g.target_type}:${g.target_id}` === sig);
          results.push({
            vault_key: vaultKey,
            target_type: t.kind,
            target_id: t.nodeId,
            ok: true,
            created: true,
            ...(createdGrant ? { grant_id: createdGrant.grant_id } : {}),
            ...(legacySet.has(sig) ? { legacy: true } : {}),
          });
        } else if (oneRes.unsupported) {
          if (opts.ttlSeconds != null && opts.ttlSeconds > 0) {
            return {
              ok: false,
              usedFallback: true,
              code: 'ttl_unsupported_on_legacy_hub',
              error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交`,
            };
          }
          results.push({ vault_key: vaultKey, target_type: t.kind, target_id: t.nodeId, ok: true, created: true, legacy: true });
        } else if (oneRes.outcomeUnknown) {
          if (hooks?.shouldStop?.()) {
            return { ok: false, usedFallback: true, stopped: true, code: 'stopped', error: '会话已切换，已停止后续授权' };
          }
          const rec = await reconcileUnknownBatchCells(cfg, [{ vaultKey, target: t }], {
            preSubmitGrants: freshGrantsRes.grants,
            submittedAtMs: oneSubmittedAt,
            settleWindowMs: opts.settleWindowMs,
            nowMs: opts.nowMs,
          });
          didReconcile = true;
          if (rec.hasUncertain) hasUncertain = true;
          if (rec.reconcileReadyAt) reconcileReadyAt = Math.max(reconcileReadyAt ?? 0, rec.reconcileReadyAt);
          results.push(...rec.results);
        } else {
          results.push({
            vault_key: vaultKey,
            target_type: t.kind,
            target_id: t.nodeId,
            ok: false,
            error: oneRes.code === 'target_node_not_found'
              ? 'target_node_not_found'
              : oneRes.code === 'grant_target_unsupported'
                ? 'grant_target_unsupported'
                : 'grant_write_failed',
            message: oneRes.error,
          });
        }
      }
      continue;
    }

    for (const t of toCreateTargets) {
      results.push({
        vault_key: vaultKey,
        target_type: t.kind,
        target_id: t.nodeId,
        ok: false,
        error: singleRes.code === 'vault_key_missing'
          ? 'vault_key_missing'
          : singleRes.code === 'target_node_not_found'
            ? 'target_node_not_found'
            : singleRes.code === 'grant_target_unsupported'
              ? 'grant_target_unsupported'
              : 'grant_write_failed',
        message: singleRes.error,
      });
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
    ...(didReconcile ? { reconciled: true } : {}),
    ...(hasUncertain ? { hasUncertain: true } : {}),
    ...(reconcileReadyAt ? { reconcileReadyAt } : {}),
    summary: summarizeBatchResults(results),
    results,
    notified_count: notifiedCount,
  };
}

/**
 * 执行批量授权：
 *  1) 支持精确单元组（cellGroups，重试一格不多）与超过 200 格自动顺序分段（每段 ≤50 把、≤100 目标、≤200 格，总上限 2000 格，段间不并发）；
 *  2) 段间、409 等候后、老 Hub 逐把逐目标前均检查 shouldStop/signal，登出/切号/切网/清数据后立刻停止发新请求（已发出的段不中断）；
 *  3) 多段遇 409 batch_in_progress 自动等 2s 重试最多 3 次；
 *  4) 严格仅在 404 + error === 'not_found' 时回退到老 Hub 串行兼容模式（单把遇 400/404 按目标逐个重发并重读授权）；
 *  5) 请求超时/断网结果未知时，对照提交前快照按格核对，距提交不足 25s 未查到生效项先标「还不确定」。
 */
export async function executeBatchSecretGrantsWithFallback(
  cfg: HubConfig,
  input: {
    vaultKeys?: readonly string[];
    targets?: readonly VaultDistributeTarget[];
    cellGroups?: readonly BatchCellGroup[];
    /** 单把密钥且自定义目标变量名时，改走 POST /api/secrets/grants（带 target_env_name + ttl_seconds），绝不走无 TTL 的旧通道。 */
    targetEnvName?: string | null;
    ttlSeconds?: number | null;
    deliveryMode?: SecretDeliveryMode | null;
    timeoutMs?: number;
    retry409DelayMs?: number;
    max409Retries?: number;
    preSubmitGrants?: readonly SecretGrantRecord[] | null;
    submittedAtMs?: number;
    settleWindowMs?: number;
    nowMs?: number;
  },
  signal?: AbortSignal,
  hooks?: {
    onProgress?: (progress: BatchExecutionProgress) => void;
    shouldStop?: () => boolean;
    subscribeStop?: (cb: () => void) => () => void;
  },
): Promise<BatchExecutionResult> {
  const baseGroups: BatchCellGroup[] = input.cellGroups && input.cellGroups.length > 0
    ? input.cellGroups.map(g => ({ vaultKeys: [...g.vaultKeys], targets: [...g.targets] }))
    : [{
      vaultKeys: [...new Set((input.vaultKeys ?? []).map(k => k.trim()).filter(Boolean))],
      targets: [...(input.targets ?? [])],
    }];

  // 契约 R5-#1 & R6-#1：单把密钥且用户修改了目标变量名时：
  //  1) 提交前强制重读一次最新现有授权（绝不用几分钟前的缓存），按变量名查槽位，绝不静默覆盖或改写已有有效期；
  //  2) 别的密钥占着该变量名 → 标为冲突（文案「这个名字已经给了 X，换个名字或先取消它」），不发 POST；
  //  3) 同一把密钥且有效 → 标为 unchanged（created: false），不发 POST；
  //  4) 只有真正空出的目标才走 createSecretGrantsApi（携带 vault_key + target_env_name + ttl_seconds），绝不走无 TTL 通道。
  const cleanTargetEnv = input.targetEnvName?.trim() || null;
  if (
    cleanTargetEnv
    && baseGroups.length === 1
    && baseGroups[0].vaultKeys.length === 1
    && baseGroups[0].targets.length > 0
    && cleanTargetEnv !== baseGroups[0].vaultKeys[0]
  ) {
    const vaultKey = baseGroups[0].vaultKeys[0];
    const targets = baseGroups[0].targets;
    if (hooks?.shouldStop?.()) {
      return { ok: false, usedFallback: false, stopped: true, code: 'stopped', error: '会话已切换，已停止授权' };
    }
    hooks?.onProgress?.({
      stage: 'submitting',
      completed: 0,
      total: targets.length,
      label: `正在核对现有授权并提交 ${vaultKey} → ${cleanTargetEnv}…`,
    });

    const freshGrantsRes = await fetchSecretGrants(cfg);
    if (hooks?.shouldStop?.()) {
      return { ok: false, usedFallback: false, stopped: true, code: 'stopped', error: '会话已切换，已停止授权' };
    }
    if (!freshGrantsRes.ok) {
      if (freshGrantsRes.unsupported) {
        if (input.ttlSeconds != null && input.ttlSeconds > 0) {
          return {
            ok: false,
            usedFallback: true,
            code: 'ttl_unsupported_on_legacy_hub',
            error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交`,
          };
        }
        const legacyResults: BatchSecretGrantCellResult[] = targets.map(t => ({
          vault_key: vaultKey,
          target_type: t.kind,
          target_id: t.nodeId,
          ok: true,
          created: true,
          legacy: true,
        }));
        return {
          ok: true,
          usedFallback: true,
          summary: summarizeBatchResults(legacyResults),
          results: legacyResults,
          notified_count: 0,
        };
      }
      return {
        ok: false,
        usedFallback: false,
        code: 'grants_read_failed',
        error: freshGrantsRes.error || '读不到现有授权，请重试',
      };
    }

    const freshBySlot = buildActiveGrantMap(freshGrantsRes.grants, input.nowMs ?? Date.now());
    const skippedResults: BatchSecretGrantCellResult[] = [];
    const toCreateTargets: VaultDistributeTarget[] = [];

    for (const t of targets) {
      const direct = freshBySlot.get(`${t.kind}:${t.nodeId}:${cleanTargetEnv}`);
      if (direct) {
        if (direct.vault_key === vaultKey) {
          skippedResults.push({
            vault_key: vaultKey,
            target_type: t.kind,
            target_id: t.nodeId,
            ok: true,
            created: false,
            unchanged: true,
            grant_id: direct.grant_id,
          });
        } else {
          skippedResults.push({
            vault_key: vaultKey,
            target_type: t.kind,
            target_id: t.nodeId,
            ok: false,
            error: 'target_env_conflict',
            conflict_vault_key: direct.vault_key,
            conflict_source: t.kind,
            message: formatCustomEnvConflictMessage(direct.vault_key),
          });
        }
        continue;
      }
      if (t.kind === 'node' && t.daemonId) {
        const inherited = freshBySlot.get(`daemon:${t.daemonId}:${cleanTargetEnv}`);
        if (inherited) {
          if (inherited.vault_key === vaultKey) {
            skippedResults.push({
              vault_key: vaultKey,
              target_type: 'node',
              target_id: t.nodeId,
              ok: true,
              created: false,
              unchanged: true,
              inherited: true,
              grant_id: inherited.grant_id,
            });
          } else {
            skippedResults.push({
              vault_key: vaultKey,
              target_type: 'node',
              target_id: t.nodeId,
              ok: false,
              error: 'target_env_conflict',
              conflict_vault_key: inherited.vault_key,
              conflict_source: 'daemon',
              message: formatCustomEnvConflictMessage(inherited.vault_key),
            });
          }
          continue;
        }
      }
      toCreateTargets.push(t);
    }

    if (toCreateTargets.length === 0) {
      return {
        ok: true,
        usedFallback: false,
        summary: summarizeBatchResults(skippedResults),
        results: skippedResults,
        notified_count: 0,
      };
    }

    const reqSubmittedAt = input.submittedAtMs ?? Date.now();
    const singleRes = await createSecretGrantsApi(
      cfg,
      {
        vault_key: vaultKey,
        target_env_name: cleanTargetEnv,
        targets: toCreateTargets.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
        ...(input.ttlSeconds !== undefined ? { ttl_seconds: input.ttlSeconds } : {}),
      },
      input.timeoutMs,
    );
    if (hooks?.shouldStop?.()) {
      return { ok: false, usedFallback: false, stopped: true, code: 'stopped', error: '会话已切换，已停止授权' };
    }
    if (singleRes.ok) {
      const freshGrantIds = new Set(freshGrantsRes.grants.map(g => g.grant_id).filter(Boolean));
      const legacySet = new Set(singleRes.legacy_targets.map(lt => `${lt.target_type}:${lt.target_id}`));
      const grantByTarget = new Map<string, SecretGrantRecord>();
      for (const g of singleRes.grants) grantByTarget.set(`${g.target_type}:${g.target_id}`, g);
      const createdResults: BatchSecretGrantCellResult[] = toCreateTargets.map(t => {
        const sig = `${t.kind}:${t.nodeId}`;
        const createdGrant = grantByTarget.get(sig);
        // 若返回的 grant_id 已在提交前实时快照 freshGrantsRes 中出现过，说明并非本轮新建（避免误判 created 或误撤）
        const existedInFreshSnapshot = Boolean(createdGrant?.grant_id && freshGrantIds.has(createdGrant.grant_id));
        return {
          vault_key: vaultKey,
          target_type: t.kind,
          target_id: t.nodeId,
          ok: true,
          created: !existedInFreshSnapshot,
          unchanged: existedInFreshSnapshot,
          ...(createdGrant ? { grant_id: createdGrant.grant_id } : {}),
          ...(legacySet.has(sig) ? { legacy: true } : {}),
        };
      });
      const allResults = [...skippedResults, ...createdResults];
      return {
        ok: true,
        usedFallback: false,
        summary: summarizeBatchResults(allResults),
        results: allResults,
        notified_count: singleRes.notified_count,
      };
    }
    if (singleRes.unsupported) {
      if (input.ttlSeconds != null && input.ttlSeconds > 0) {
        return {
          ok: false,
          usedFallback: true,
          code: 'ttl_unsupported_on_legacy_hub',
          error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交`,
        };
      }
      const createdResults: BatchSecretGrantCellResult[] = toCreateTargets.map(t => ({
        vault_key: vaultKey,
        target_type: t.kind,
        target_id: t.nodeId,
        ok: true,
        created: true,
        legacy: true,
      }));
      const allResults = [...skippedResults, ...createdResults];
      return {
        ok: true,
        usedFallback: true,
        summary: summarizeBatchResults(allResults),
        results: allResults,
        notified_count: 0,
      };
    }
    if (singleRes.outcomeUnknown) {
      hooks?.onProgress?.({
        stage: 'reconciling',
        completed: skippedResults.length,
        total: targets.length,
        label: `连接中断，正在向服务端核对 ${vaultKey} → ${cleanTargetEnv} 是否已生效…`,
      });
      const rec = await reconcileUnknownBatchCells(
        cfg,
        toCreateTargets.map(t => ({ vaultKey, target: t })),
        {
          preSubmitGrants: freshGrantsRes.grants,
          targetEnvName: cleanTargetEnv,
          submittedAtMs: reqSubmittedAt,
          settleWindowMs: input.settleWindowMs,
          nowMs: input.nowMs,
        },
      );
      if (hooks?.shouldStop?.()) {
        return { ok: false, usedFallback: false, stopped: true, code: 'stopped', error: '会话已切换，已停止核对' };
      }
      const allResults = [...skippedResults, ...rec.results];
      const summary = summarizeBatchResults(allResults);
      if (!rec.hasUncertain && summary.failed === 0 && summary.not_attempted === 0) {
        return {
          ok: true,
          usedFallback: false,
          reconciled: true,
          hasUncertain: false,
          reconcileReadyAt: null,
          summary,
          results: allResults,
          notified_count: 0,
        };
      }
      return {
        ok: false,
        usedFallback: false,
        reconciled: true,
        hasUncertain: rec.hasUncertain,
        reconcileReadyAt: rec.reconcileReadyAt,
        code: rec.hasUncertain ? 'outcome_uncertain' : 'reconciled_partial',
        error: rec.hasUncertain
          ? (rec.reconcileReadyAt
            ? '服务端写入可能尚未结束（最长约 20 秒），请稍后点击「重新核对」确认剩余项'
            : '暂时连不上服务端，还不确定刚才的授权是否已生效，请联网后点击「重新核对」')
          : '刚才请求超时，已向服务端核对状态：没生效的可一键重试',
        partial: { summary, results: allResults, notified_count: 0 },
      };
    }
    const errResults: BatchSecretGrantCellResult[] = [
      ...skippedResults,
      ...toCreateTargets.map(t => ({
        vault_key: vaultKey,
        target_type: t.kind,
        target_id: t.nodeId,
        ok: false,
        error: singleRes.code || 'grant_write_failed',
        message: singleRes.error,
      })),
    ];
    return {
      ok: false,
      usedFallback: false,
      code: singleRes.code || 'grant_write_failed',
      error: singleRes.error,
      partial: { summary: summarizeBatchResults(errResults), results: errResults, notified_count: 0 },
    };
  }

  const chunks = chunkBatchCellGroups(baseGroups);
  const totalCells = chunks.reduce((acc, c) => acc + c.vaultKeys.length * c.targets.length, 0);
  if (totalCells === 0) {
    return {
      ok: true,
      usedFallback: false,
      summary: { total: 0, created: 0, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
      results: [],
      notified_count: 0,
    };
  }
  if (totalCells > MAX_TOTAL_BATCH_CELLS) {
    return {
      ok: false,
      usedFallback: false,
      code: 'invalid',
      error: `单次批量授权最多支持 ${MAX_TOTAL_BATCH_CELLS} 项（当前 ${totalCells} 项），请适当减少选择后再试`,
    };
  }

  const retry409DelayMs = input.retry409DelayMs ?? DEFAULT_409_RETRY_DELAY_MS;
  const max409Retries = input.max409Retries ?? DEFAULT_409_MAX_RETRIES;
  const aggregatedResults: BatchSecretGrantCellResult[] = [];
  let aggregatedNotified = 0;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    if (hooks?.shouldStop?.()) {
      return {
        ok: false,
        usedFallback: false,
        stopped: true,
        code: 'stopped',
        error: '会话已切换，已停止发送剩余批量授权',
      };
    }

    const chunk = chunks[cIdx];
    const chunkCells = chunk.vaultKeys.length * chunk.targets.length;
    hooks?.onProgress?.({
      stage: 'submitting',
      completed: aggregatedResults.length,
      total: totalCells,
      chunkIndex: cIdx + 1,
      chunkCount: chunks.length,
      label: chunks.length > 1
        ? `正在执行第 ${cIdx + 1}/${chunks.length} 批（已完成 ${aggregatedResults.length}/${totalCells} 项）…`
        : `正在向服务端提交 ${chunk.vaultKeys.length} 把密钥 × ${chunk.targets.length} 个目标（共 ${chunkCells} 项）…`,
    });

    if (signal?.aborted) {
      for (let rem = cIdx; rem < chunks.length; rem++) {
        for (const { vaultKey, target } of expandGroupsToCells([chunks[rem]])) {
          aggregatedResults.push({
            vault_key: vaultKey,
            target_type: target.kind,
            target_id: target.nodeId,
            ok: false,
            error: 'not_attempted',
          });
        }
      }
      return {
        ok: false,
        usedFallback: false,
        code: 'aborted',
        error: '已取消剩余批次，已完成的授权已保留',
        partial: {
          summary: summarizeBatchResults(aggregatedResults),
          results: aggregatedResults,
          notified_count: aggregatedNotified,
        },
      };
    }

    const chunkSubmittedAt = input.submittedAtMs ?? Date.now();
    let batchRes = await createSecretGrantsBatchApi(
      cfg,
      {
        vault_keys: chunk.vaultKeys,
        targets: chunk.targets.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
        ...(input.ttlSeconds !== undefined ? { ttl_seconds: input.ttlSeconds } : {}),
        ...(input.deliveryMode !== undefined ? { delivery_mode: input.deliveryMode } : {}),
      },
      signal,
      input.timeoutMs,
    );

    let retryAttempt = 0;
    while (!batchRes.ok && batchRes.code === 'batch_in_progress' && chunks.length > 1 && retryAttempt < max409Retries && !signal?.aborted && !hooks?.shouldStop?.()) {
      retryAttempt++;
      hooks?.onProgress?.({
        stage: 'submitting',
        completed: aggregatedResults.length,
        total: totalCells,
        chunkIndex: cIdx + 1,
        chunkCount: chunks.length,
        label: `服务端正在处理上一批，${Math.max(1, Math.round(retry409DelayMs / 1000))} 秒后重试第 ${cIdx + 1}/${chunks.length} 批（第 ${retryAttempt}/${max409Retries} 次）…`,
      });
      await sleepMs(retry409DelayMs, hooks?.shouldStop, hooks?.subscribeStop);
      if (signal?.aborted || hooks?.shouldStop?.()) break;
      batchRes = await createSecretGrantsBatchApi(
        cfg,
        {
          vault_keys: chunk.vaultKeys,
          targets: chunk.targets.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
          ...(input.ttlSeconds !== undefined ? { ttl_seconds: input.ttlSeconds } : {}),
          ...(input.deliveryMode !== undefined ? { delivery_mode: input.deliveryMode } : {}),
        },
        signal,
        input.timeoutMs,
      );
    }

    if (hooks?.shouldStop?.()) {
      return {
        ok: false,
        usedFallback: false,
        stopped: true,
        code: 'stopped',
        error: '会话已切换，已停止发送剩余批量授权',
      };
    }

    if (batchRes.ok) {
      aggregatedResults.push(...batchRes.results);
      aggregatedNotified += batchRes.notified_count;
      continue;
    }

    if (batchRes.fallbackAllowed && cIdx === 0) {
      return executeOldHubSequentialFallback(
        cfg,
        baseGroups,
        {
          ttlSeconds: input.ttlSeconds,
          timeoutMs: input.timeoutMs,
          preSubmitGrants: input.preSubmitGrants,
          submittedAtMs: input.submittedAtMs,
          settleWindowMs: input.settleWindowMs,
          nowMs: input.nowMs,
        },
        signal,
        hooks,
      );
    }

    if (batchRes.outcomeUnknown) {
      hooks?.onProgress?.({
        stage: 'reconciling',
        completed: aggregatedResults.length,
        total: totalCells,
        chunkIndex: cIdx + 1,
        chunkCount: chunks.length,
        label: '请求超时或连接中断，正在向服务端重新核对每项是否已生效…',
      });
      const currentCells = expandGroupsToCells([chunk]);
      const rec = await reconcileUnknownBatchCells(cfg, currentCells, {
        preSubmitGrants: input.preSubmitGrants ?? null,
        submittedAtMs: chunkSubmittedAt,
        settleWindowMs: input.settleWindowMs,
        nowMs: input.nowMs,
      });
      if (hooks?.shouldStop?.()) {
        return {
          ok: false,
          usedFallback: false,
          stopped: true,
          code: 'stopped',
          error: '会话已切换，已停止核对',
        };
      }
      aggregatedResults.push(...rec.results);
      for (let rem = cIdx + 1; rem < chunks.length; rem++) {
        for (const { vaultKey, target } of expandGroupsToCells([chunks[rem]])) {
          aggregatedResults.push({
            vault_key: vaultKey,
            target_type: target.kind,
            target_id: target.nodeId,
            ok: false,
            error: 'not_attempted',
          });
        }
      }
      const summary = summarizeBatchResults(aggregatedResults);
      if (!rec.hasUncertain && summary.failed === 0 && summary.not_attempted === 0) {
        return {
          ok: true,
          usedFallback: false,
          reconciled: true,
          hasUncertain: false,
          reconcileReadyAt: null,
          summary,
          results: aggregatedResults,
          notified_count: aggregatedNotified,
        };
      }
      return {
        ok: false,
        usedFallback: false,
        reconciled: true,
        hasUncertain: rec.hasUncertain,
        reconcileReadyAt: rec.reconcileReadyAt,
        code: rec.hasUncertain ? 'outcome_uncertain' : 'reconciled_partial',
        error: rec.hasUncertain
          ? (rec.reconcileReadyAt
            ? '服务端批量写入可能尚未结束（最长约 20 秒），请稍后点击「重新核对」确认剩余项'
            : '暂时连不上服务端，还不确定刚才的授权是否已生效，请联网后点击「重新核对」')
          : '刚才请求超时，已向服务端核对每项状态：已生效的不会重复操作，没生效的可一键重试',
        partial: {
          summary,
          results: aggregatedResults,
          notified_count: aggregatedNotified,
        },
      };
    }

    if (batchRes.partial) {
      aggregatedResults.push(...batchRes.partial.results);
      aggregatedNotified += batchRes.partial.notified_count;
    } else if (cIdx > 0 || chunks.length > 1) {
      const currentCells = expandGroupsToCells([chunk]);
      const errCode = batchRes.code === 'batch_in_progress' ? 'not_attempted' : 'grant_write_failed';
      for (const { vaultKey, target } of currentCells) {
        aggregatedResults.push({
          vault_key: vaultKey,
          target_type: target.kind,
          target_id: target.nodeId,
          ok: false,
          error: errCode,
          ...(errCode === 'grant_write_failed' ? { message: batchRes.error } : {}),
        });
      }
    }

    for (let rem = cIdx + 1; rem < chunks.length; rem++) {
      for (const { vaultKey, target } of expandGroupsToCells([chunks[rem]])) {
        aggregatedResults.push({
          vault_key: vaultKey,
          target_type: target.kind,
          target_id: target.nodeId,
          ok: false,
          error: 'not_attempted',
        });
      }
    }

    const hasPartial = aggregatedResults.length > 0;
    return {
      ok: false,
      usedFallback: false,
      code: batchRes.code,
      error: batchRes.error,
      ...(hasPartial ? {
        partial: {
          summary: summarizeBatchResults(aggregatedResults),
          results: aggregatedResults,
          notified_count: aggregatedNotified,
        },
      } : {}),
    };
  }

  return {
    ok: true,
    usedFallback: false,
    summary: summarizeBatchResults(aggregatedResults),
    results: aggregatedResults,
    notified_count: aggregatedNotified,
  };
}

export interface SingleKeyDrawerDistributeInput {
  vaultKey: string;
  targetEnvName: string;
  targets: readonly VaultDistributeTarget[];
  ttlSeconds: number | null;
  grantsSupported: boolean;
  confirmedLegacyTargetIds: readonly string[];
  signal: AbortSignal;
  nowMs?: number;
  onModernNotice?: (notice: string) => void;
  onGrantsUnsupported?: () => void;
  onRefreshGrants?: () => void;
  onLegacyItemResult?: (item: VaultDistributeItemResult) => void;
  runLegacyPush?: (
    targets: readonly VaultDistributeTarget[],
    opts: { vaultKey: string; targetKey: string },
    signal: AbortSignal,
    onItem: (item: VaultDistributeItemResult) => void,
  ) => Promise<VaultDistributeItemResult[]>;
}

export type SingleKeyDrawerDistributeResult =
  | { ok: true; results: VaultDistributeItemResult[]; modernCount: number; aborted?: boolean }
  | { ok: false; error: string; results: VaultDistributeItemResult[]; aborted?: boolean };

/**
 * HubSecretsPane 单把抽屉分发执行器：
 *  1) 提交前强制 fetchSecretGrants(cfg) 实时重读快照（绝不依赖页面缓存）；
 *  2) 选了限时、槽位上已有有效授权、且目标不是 grantsCapable === true 且未确认的，提交前即排除（0 POST、0 DELETE，原授权不动）；
 *  3) 若 POST 返回未确认旧版目标且带限时有效期，仅撤销「严格不在提交前快照里的 grant_id」；
 *     快照读失败或 grant_id 出现在提交前快照中时一条都不撤，按 legacy_no_expiry_cleanup_failed 提示。
 */
export async function executeSingleKeyDrawerDistribute(
  cfg: HubConfig,
  input: SingleKeyDrawerDistributeInput,
): Promise<SingleKeyDrawerDistributeResult> {
  const hasFiniteTtl = input.ttlSeconds !== null && input.ttlSeconds > 0;
  const confirmedSet = new Set(input.confirmedLegacyTargetIds);
  const preExcludedResults: VaultDistributeItemResult[] = [];
  let legacyFallbackTargets: VaultDistributeTarget[] = [...input.targets];
  const createdGrantByTargetId = new Map<string, SecretGrantRecord>();
  let preSnapshotGrantIds: Set<string> | null = null;
  let modernCount = 0;

  if (input.grantsSupported) {
    const preSnapRes = await fetchSecretGrants(cfg);
    if (input.signal.aborted) return { ok: true, results: [], modernCount: 0, aborted: true };

    let targetsToPost: VaultDistributeTarget[] = [...input.targets];
    let skipGrantsPostForLegacyHub = false;

    if (!preSnapRes.ok) {
      if (preSnapRes.unsupported) {
        input.onGrantsUnsupported?.();
        if (hasFiniteTtl) {
          return {
            ok: false,
            error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交。`,
            results: [],
          };
        }
        skipGrantsPostForLegacyHub = true;
      } else {
        // 快照读失败：记为 null，后续若拦下旧版目标绝不盲目撤销，按 cleanup_failed 提示
        preSnapshotGrantIds = null;
      }
    } else {
      const now = input.nowMs ?? Date.now();
      preSnapshotGrantIds = new Set<string>();
      const preActiveSlotByTargetId = new Map<string, SecretGrantRecord>();
      for (const g of preSnapRes.grants) {
        if (g.grant_id) preSnapshotGrantIds.add(g.grant_id);
        if (isGrantActiveAt(g, now) && g.target_env_name === input.targetEnvName) {
          preActiveSlotByTargetId.set(`${g.target_type}:${g.target_id}`, g);
        }
      }
      targetsToPost = [];
      for (const t of input.targets) {
        const hasExistingSlotGrant = preActiveSlotByTargetId.has(t.id);
        if (hasFiniteTtl && hasExistingSlotGrant && t.grantsCapable !== true && !confirmedSet.has(t.id)) {
          preExcludedResults.push({
            targetId: t.id,
            alias: t.alias,
            kind: t.kind,
            ok: false,
            errorKind: 'legacy_no_expiry',
            message: LEGACY_NO_EXPIRY_EXISTING_UNTOUCHED_MESSAGE,
          });
        } else {
          targetsToPost.push(t);
        }
      }
    }

    if (!skipGrantsPostForLegacyHub) {
      if (targetsToPost.length === 0) {
        return { ok: true, results: preExcludedResults, modernCount: 0 };
      }

      const created = await createSecretGrantsApi(cfg, {
        vault_key: input.vaultKey,
        target_env_name: input.targetEnvName,
        targets: targetsToPost.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
        ...(input.ttlSeconds ? { ttl_seconds: input.ttlSeconds } : {}),
      });
      if (input.signal.aborted) return { ok: true, results: preExcludedResults, modernCount: 0, aborted: true };

      if (created.ok) {
        for (const g of created.grants) {
          createdGrantByTargetId.set(`${g.target_type}:${g.target_id}`, g);
        }
        const legacyIdSet = new Set(created.legacy_targets.map(lt => `${lt.target_type}:${lt.target_id}`));
        legacyFallbackTargets = targetsToPost.filter(t => legacyIdSet.has(t.id));
        const allowedLegacyCount = hasFiniteTtl
          ? legacyFallbackTargets.filter(t => confirmedSet.has(t.id)).length
          : legacyFallbackTargets.length;
        const blockedLegacyCount = (legacyFallbackTargets.length - allowedLegacyCount) + preExcludedResults.length;
        modernCount = targetsToPost.length - legacyFallbackTargets.length;
        if (modernCount > 0) {
          input.onModernNotice?.(
            allowedLegacyCount > 0
              ? `已授权给 ${modernCount} 个目标（离线节点上线后会自动同步）；正在为 ${allowedLegacyCount} 个旧版目标同步…`
              : blockedLegacyCount > 0
                ? `已授权给 ${modernCount} 个目标；另有 ${blockedLegacyCount} 个节点不支持自动到期，授权没有下发。`
                : `已授权给 ${modernCount} 个目标（在线节点立即生效，离线节点上线后会自动同步）。`,
          );
        }
        input.onRefreshGrants?.();
      } else if (!created.unsupported) {
        return {
          ok: false,
          error: created.error === 'vault_key_missing' ? 'ANet Hub 密钥库中不存在该密钥。' : `授权失败：${created.error}`,
          results: preExcludedResults,
        };
      } else {
        input.onGrantsUnsupported?.();
        if (hasFiniteTtl) {
          return {
            ok: false,
            error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交。`,
            results: preExcludedResults,
          };
        }
        legacyFallbackTargets = targetsToPost;
      }
    }
  } else if (hasFiniteTtl) {
    return {
      ok: false,
      error: `${HUB_TTL_UNSUPPORTED_MESSAGE}，请改为「永久」后再提交。`,
      results: [],
    };
  }

  const blockedResults: VaultDistributeItemResult[] = [];
  let pushedResults: VaultDistributeItemResult[] = [];
  if (legacyFallbackTargets.length > 0) {
    const blockedLegacyTargets = hasFiniteTtl
      ? legacyFallbackTargets.filter(t => !confirmedSet.has(t.id))
      : [];
    const allowedLegacyTargets = hasFiniteTtl
      ? legacyFallbackTargets.filter(t => confirmedSet.has(t.id))
      : legacyFallbackTargets;
    let anyRevoked = false;
    for (const t of blockedLegacyTargets) {
      if (input.signal.aborted) {
        return { ok: true, results: [...preExcludedResults, ...blockedResults], modernCount, aborted: true };
      }
      const createdGrant = createdGrantByTargetId.get(t.id);
      let cleanupFailed = false;
      if (createdGrant?.grant_id) {
        const canSafelyRevoke = preSnapshotGrantIds !== null && !preSnapshotGrantIds.has(createdGrant.grant_id);
        if (!canSafelyRevoke) {
          // 读不到快照或 grant_id 在提交前快照中已存在：绝不撤销，按 cleanup_failed 提示
          cleanupFailed = true;
        } else {
          const revRes = await revokeSecretGrantApi(cfg, createdGrant.grant_id);
          if (input.signal.aborted) {
            return { ok: true, results: [...preExcludedResults, ...blockedResults], modernCount, aborted: true };
          }
          if (!revRes.ok) cleanupFailed = true;
          else anyRevoked = true;
        }
      } else if (preSnapshotGrantIds === null) {
        cleanupFailed = true;
      }
      blockedResults.push({
        targetId: t.id,
        alias: t.alias,
        kind: t.kind,
        ok: false,
        errorKind: cleanupFailed ? 'legacy_no_expiry_cleanup_failed' : 'legacy_no_expiry',
        message: cleanupFailed ? LEGACY_NO_EXPIRY_CLEANUP_FAILED_MESSAGE : LEGACY_NO_EXPIRY_MESSAGE,
      });
    }
    if (anyRevoked && !input.signal.aborted) {
      input.onRefreshGrants?.();
    }
    if (allowedLegacyTargets.length > 0 && input.runLegacyPush) {
      pushedResults = await input.runLegacyPush(
        allowedLegacyTargets,
        { vaultKey: input.vaultKey, targetKey: input.targetEnvName },
        input.signal,
        item => {
          if (!input.signal.aborted) input.onLegacyItemResult?.(item);
        },
      );
    }
  }

  return {
    ok: true,
    results: [...preExcludedResults, ...blockedResults, ...pushedResults],
    modernCount,
  };
}
