// 节点管理授权的纯模型(admin 11-11「节点的权限要好好设计」)。Hub 端见 agent-network server/src/node-grants.ts。
// 能力 × 范围 × 级别:schedules(定时任务)与 board(任务看板)都可用 ——
// Hub 侧 GRANT_CAPABILITIES_PLANNED 已清空(capability_not_supported 不再返回 board),本端随之开闸。
import type { NodeGrant } from './api';
import { t } from './i18n';
import './i18n-node-grants';
import type { DeptChoice, NodeChoice } from './node-allowlist-model';

export const GRANT_CAPABILITIES = [
  { key: 'schedules', available: true },
  { key: 'board', available: true },
  // admin 2026-11-16「节点新增权限可以编辑其他人的 AGENTS.md」:Hub .285 起 GET grants 的 capabilities 里有 rules;
  // 老 Hub 的清单里没有 ⇒ capabilityOffered 判为不可选(显示「即将支持」),不会让人点下去才吃 400。
  { key: 'rules', available: true },
  // #4616 三期(Hub .286):被授权的节点只能把别的节点的权限**收紧**(收件名单缩小、模式降级)。
  // 只在「高级」里单项授,不进「两个问题」的四档。只接受「可编辑」。
  { key: 'permissions', available: true },
  // #5975: 节点代理生命周期授权（创建/克隆/启停/重启）与独立高风险删除授权。
  // 两者都只允许 level='edit'，绝不进入快捷档位（MANAGE_CAPABILITIES），且仅在 /health 报 node_lifecycle_grants 时出现。
  { key: 'node_lifecycle', available: true },
  { key: 'node_delete', available: true },
] as const;

export const LIFECYCLE_GRANT_CAPABILITIES = new Set<string>(['node_lifecycle', 'node_delete']);
export const EDIT_ONLY_CAPABILITIES = new Set<string>(['permissions', 'node_lifecycle', 'node_delete']);

export type GrantDraft = Pick<NodeGrant, 'capability' | 'scope_kind' | 'scope_id' | 'level'>;

/** 仅支持 level='edit' 的能力（Hub 侧拒绝 read 并返回 400 invalid_level）。 */
export const isEditOnlyCapability = (capability: string): boolean => EDIT_ONLY_CAPABILITIES.has(capability);

/** 可选的授权级别：edit-only 能力只给 ['edit']，其他给 ['read', 'edit']。 */
export const grantLevelsForCapability = (capability: string): readonly ('read' | 'edit')[] =>
  isEditOnlyCapability(capability) ? ['edit'] : ['read', 'edit'];

/** 高风险能力（目前为 node_delete）：界面需展示显式风险提醒与醒目标记。 */
export const isHighRiskCapability = (capability: string): boolean => capability === 'node_delete';

/** 哪些能力在当前 Hub 下应展示在授权表单里：旧 Hub 无 node_lifecycle_grants 时隐藏两项生命周期能力，
 *  除非现有 grants 里已包含对应条目（便于撤销）。 */
export function visibleGrantCapabilities(opts: {
  lifecycleGrantsSupported: boolean;
  existingGrants?: readonly GrantDraft[] | null;
}) {
  if (opts.lifecycleGrantsSupported) return GRANT_CAPABILITIES;
  const existing = new Set((opts.existingGrants ?? []).map(g => g.capability));
  return GRANT_CAPABILITIES.filter(c => !LIFECYCLE_GRANT_CAPABILITIES.has(c.key) || existing.has(c.key));
}

/** 服务器声明的能力清单下的可选性：没给清单（老 Hub）= 未知 ⇒ 放行；给了就按清单判。 */
export const capabilityOffered = (serverCaps: readonly string[] | undefined, key: string): boolean =>
  !serverCaps || serverCaps.includes(key);

const KNOWN_CAPABILITIES = new Set<string>(GRANT_CAPABILITIES.map(c => c.key));

export const capabilityLabel = (c: string) => (KNOWN_CAPABILITIES.has(c) ? t(`nodeGrants.cap.${c}`) : c);

export function scopeLabel(g: Pick<NodeGrant, 'scope_kind' | 'scope_id'>, depts: readonly DeptChoice[], nodes: readonly NodeChoice[]): string {
  if (g.scope_kind === 'network') return t('nodeGrants.scope.network');
  if (g.scope_kind === 'department') return t('nodeGrants.scope.department', { name: depts.find(d => d.id === g.scope_id)?.path || g.scope_id });
  const n = nodes.find(x => x.node_id === g.scope_id);
  return t('nodeGrants.scope.node', { name: n?.alias || g.scope_id });
}

export const levelLabel = (l: string) => t(l === 'read' ? 'nodeGrants.level.read' : 'nodeGrants.level.edit');

export function grantLine(g: GrantDraft, depts: readonly DeptChoice[], nodes: readonly NodeChoice[]): string {
  return `${capabilityLabel(g.capability)} · ${scopeLabel(g, depts, nodes)} · ${levelLabel(g.level)}`;
}

export const sameGrantSlot = (a: GrantDraft, b: GrantDraft) => a.capability === b.capability && a.scope_kind === b.scope_kind && a.scope_id === b.scope_id;

/** 加一条:同一「能力 + 范围」已存在就替换级别,不重复。 */
export function addGrant(list: readonly GrantDraft[], g: GrantDraft): GrantDraft[] {
  return [...list.filter(x => !sameGrantSlot(x, g)), g];
}
export function removeGrant(list: readonly GrantDraft[], g: GrantDraft): GrantDraft[] {
  return list.filter(x => !sameGrantSlot(x, g));
}

/** 草稿能不能提交:部门 / 节点范围必须选了对象。 */
export const draftComplete = (g: GrantDraft) => g.scope_kind === 'network' || !!g.scope_id;

/** Hub 的拒绝 → 人话。 */
export function grantErrorText(r: { status: number; error: string; message?: string }): string {
  if (r.status === 403) return t('nodeGrants.err.forbidden');
  if (r.error === 'capability_not_supported') return t('nodeGrants.err.notSupported');
  if (r.error === 'invalid_level') return t('nodeGrants.err.invalidLevel');
  if (r.error === 'department_not_found' || r.error === 'node_not_found') return t('nodeGrants.err.scopeGone');
  return t('nodeGrants.err.generic', { error: r.message || r.error });
}

// ── #5975 独立生命周期开关纯模型（供 NodeLifecycleGrantsCard 复用） ──
export type LifecycleCapability = 'node_lifecycle' | 'node_delete';
export type GrantScopeTarget = Pick<GrantDraft, 'scope_kind' | 'scope_id'>;

/** 节点当前是否已授予指定能力（任一范围）。 */
export const hasGrantCapability = (grants: readonly GrantDraft[] | null | undefined, capability: string): boolean =>
  !!grants?.some(g => g.capability === capability);

/** 选择默认授权范围：若节点有归属部门且在部门清单内，优先默认到该部门（避免部门负责人误触全网 403）；否则默认整个网络。 */
export function defaultLifecycleScope(
  nodeDeptId: string | null | undefined,
  depts: readonly DeptChoice[],
  existing?: readonly GrantDraft[] | null,
): GrantScopeTarget {
  const existingGrant = existing?.find(g => g.capability === 'node_lifecycle' || g.capability === 'node_delete');
  if (existingGrant) {
    return { scope_kind: existingGrant.scope_kind, scope_id: existingGrant.scope_kind === 'network' ? '' : existingGrant.scope_id };
  }
  if (nodeDeptId && depts.some(d => d.id === nodeDeptId)) {
    return { scope_kind: 'department', scope_id: nodeDeptId };
  }
  return { scope_kind: 'network', scope_id: '' };
}

/** 开关某项生命周期能力（始终保留其他所有授权不变；开启时固定 level='edit'）。 */
export function toggleLifecycleCapability(
  grants: readonly GrantDraft[],
  capability: LifecycleCapability,
  enabled: boolean,
  scope: GrantScopeTarget,
): GrantDraft[] {
  const withoutCap = grants.filter(g => g.capability !== capability);
  if (!enabled) return withoutCap;
  return [
    ...withoutCap,
    {
      capability,
      scope_kind: scope.scope_kind,
      scope_id: scope.scope_kind === 'network' ? '' : scope.scope_id,
      level: 'edit',
    },
  ];
}

/** 同步更新所有已开启的生命周期授权范围（不改动未开启项及其他管理授权）。 */
export function updateActiveLifecycleScope(
  grants: readonly GrantDraft[],
  scope: GrantScopeTarget,
): GrantDraft[] {
  let next = [...grants];
  if (hasGrantCapability(next, 'node_lifecycle')) {
    next = toggleLifecycleCapability(next, 'node_lifecycle', true, scope);
  }
  if (hasGrantCapability(next, 'node_delete')) {
    next = toggleLifecycleCapability(next, 'node_delete', true, scope);
  }
  return next;
}

/** 服务端返回的 grants/capabilities 是否真正支持代理生命周期授权（旧 Hub 返回 404 或清单不含两项时返回 false，界面静默隐藏）。 */
export function lifecycleGrantsSupportedByServer(opts: {
  healthSupported: boolean;
  grantsStatus?: number | null;
  serverCaps?: readonly string[] | undefined;
}): boolean {
  if (!opts.healthSupported) return false;
  if (opts.grantsStatus === 404) return false;
  if (Array.isArray(opts.serverCaps) && !opts.serverCaps.includes('node_lifecycle') && !opts.serverCaps.includes('node_delete')) {
    return false;
  }
  return true;
}
