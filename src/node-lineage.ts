// #5975 —— 节点创建谱系（由哪个被授权节点创建、原授权人是谁）纯展示模型。
// 不 import react-native，供 AgentsScreen / NodeDetailScreen / node-info 共用。
import type { HubNode } from './api';
import { t } from './i18n';
import './i18n-node-grants';

export type NodeLineageFields = Pick<
  HubNode,
  'alias' | 'updated_at' | 'created_by_node_id' | 'created_by_node_alias' | 'created_by_grant_by' | 'created_by_grant_by_username'
>;

const clean = (v: string | null | undefined): string => (typeof v === 'string' ? v.trim() : '');

/** 列表与头部用的短徽标：「由 <alias> 创建」。无 created_by_node_id ⇒ null（旧 Hub 或人类自建节点不显示）。 */
export function nodeCreatorBadge(node: Partial<NodeLineageFields> | null | undefined): string | null {
  const creatorId = clean(node?.created_by_node_id);
  if (!creatorId) return null;
  const creator = clean(node?.created_by_node_alias) || creatorId;
  return t('nodeLineage.createdBy', { creator });
}

/** 节点详情「概览 → 创建来源」展示值：带原授权人（若有），确保父节点被删后谱系与当前 owner 仍可追溯。 */
export function nodeLineageDetail(node: Partial<NodeLineageFields> | null | undefined): string | null {
  const creatorId = clean(node?.created_by_node_id);
  if (!creatorId) return null;
  const creator = clean(node?.created_by_node_alias) || creatorId;
  const granter = clean(node?.created_by_grant_by_username) || clean(node?.created_by_grant_by);
  return granter
    ? t('nodeLineage.createdByWithGranter', { creator, granter })
    : t('nodeLineage.createdBy', { creator });
}

/** 供 AgentsScreen 复用的 alias → 短徽标映射（同一别名多行时取 updated_at 最新行）。 */
export function creatorBadgeByAlias(nodes: readonly Partial<NodeLineageFields>[]): Map<string, string> {
  const latest = new Map<string, Partial<NodeLineageFields>>();
  for (const n of nodes) {
    const alias = clean(n.alias);
    if (!alias) continue;
    const prev = latest.get(alias);
    if (!prev || clean(n.updated_at) >= clean(prev.updated_at)) {
      latest.set(alias, n);
    }
  }
  const out = new Map<string, string>();
  for (const [alias, n] of latest) {
    const badge = nodeCreatorBadge(n);
    if (badge) out.set(alias, badge);
  }
  return out;
}
