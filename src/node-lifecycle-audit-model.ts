// #5975 —— 节点代理生命周期审计（人类只读）纯展示模型。
// 不 import react-native，供 NodeLifecycleAuditCard 与单测复用。
import type { LifecycleAuditRecord } from './api';
import { t } from './i18n';
import './i18n-node-grants';
import type { DeptChoice, NodeChoice } from './node-allowlist-model';
import { capabilityLabel, scopeLabel } from './node-grants-model';

export type LifecycleAuditTone = 'running' | 'failed' | 'blocked' | 'rest';

export interface LifecycleAuditRowView {
  key: string;
  operationLabel: string;
  outcomeLabel: string;
  outcomeTone: LifecycleAuditTone;
  actorTargetLine: string;
  granterLine: string | null;
  grantSummary: string | null;
  reasonLine: string | null;
  timeText: string;
}

const KNOWN_REASON_CODES = new Set([
  'grant_missing',
  'scope_mismatch',
  'invalid_level',
  'self_delete_forbidden',
  'cannot_delete_self',
  'cannot_stop_self',
  'daemon_delete_forbidden',
  'cannot_delete_daemon_via_delete_node',
  'human_node_forbidden',
  'cannot_delete_human_or_admin_node',
  'ancestor_delete_forbidden',
  'cannot_delete_superior_node',
  'node_scope_cannot_create',
  'node_lifecycle_not_granted',
  'node_delete_not_granted',
  'node_lifecycle_scope_denied',
  'node_lifecycle_department_required',
  'node_permission_mode_readonly',
  'node_privilege_escalation_denied',
  'node_create_rate_limited',
  'env_refs_forbidden_for_node',
  'copy_secrets_forbidden_for_node',
  'host_supervisor_forbidden_for_node',
  'node_delete_must_use_safe_pipeline',
  'capability_not_supported',
  'permission_denied',
]);

const clean = (v: string | null | undefined): string => (typeof v === 'string' ? v.trim() : '');

export function lifecycleOperationLabel(record: Pick<LifecycleAuditRecord, 'action' | 'operation'>): string {
  const action = clean(record.action);
  if (action === 'node_orphan_children_adopted') return t('nodeLifecycleAudit.op.orphanAdopted');
  const op = clean(record.operation).toLowerCase();
  if (op === 'create' || action === 'node_delegated_create_node') return t('nodeLifecycleAudit.op.create');
  if (op === 'clone' || action === 'node_delegated_clone_node') return t('nodeLifecycleAudit.op.clone');
  if (op === 'start' || action === 'node_delegated_start_node') return t('nodeLifecycleAudit.op.start');
  if (op === 'stop' || action === 'node_delegated_stop_node') return t('nodeLifecycleAudit.op.stop');
  if (op === 'restart' || action === 'node_delegated_restart_node') return t('nodeLifecycleAudit.op.restart');
  if (op === 'delete' || action === 'node_delegated_delete_node') return t('nodeLifecycleAudit.op.delete');
  if (action === 'node_delegated_lifecycle_denied') return t('nodeLifecycleAudit.op.denied');
  return op || action || t('nodeLifecycleAudit.op.unknown');
}

export function lifecycleOutcomeView(record: Pick<LifecycleAuditRecord, 'action' | 'outcome'>): { label: string; tone: LifecycleAuditTone } {
  if (clean(record.action) === 'node_orphan_children_adopted') {
    return { label: t('nodeLifecycleAudit.outcome.adopted'), tone: 'blocked' };
  }
  const outcome = clean(record.outcome).toLowerCase();
  if (outcome === 'denied' || clean(record.action) === 'node_delegated_lifecycle_denied') {
    return { label: t('nodeLifecycleAudit.outcome.denied'), tone: 'failed' };
  }
  if (outcome === 'dispatched') {
    return { label: t('nodeLifecycleAudit.outcome.dispatched'), tone: 'running' };
  }
  return { label: outcome || t('nodeLifecycleAudit.outcome.dispatched'), tone: 'rest' };
}

export function lifecycleReasonLabel(reason: string | null | undefined): string | null {
  const raw = clean(reason);
  if (!raw) return null;
  if (KNOWN_REASON_CODES.has(raw)) return t(`nodeLifecycleAudit.reasonCode.${raw}`);
  return raw;
}

export function formatAuditTimestamp(iso: string | null | undefined): string {
  const raw = clean(iso);
  if (!raw) return '—';
  // 常见 Hub UTC 时间格式 `YYYY-MM-DD HH:MM:SS` 或 ISO8601 `YYYY-MM-DDTHH:MM:SSZ`
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)/);
  if (m) return `${m[2]}-${m[3]} ${m[4]}`;
  return raw;
}

export function lifecycleAuditRowView(
  record: LifecycleAuditRecord,
  depts: readonly DeptChoice[] = [],
  nodes: readonly NodeChoice[] = [],
): LifecycleAuditRowView {
  const actor = clean(record.actor_alias) || clean(record.actor_node_id) || '—';
  const target = clean(record.target_alias) || clean(record.target_node_id) || clean(record.target_id) || '—';
  const granter = clean(record.granted_by_username) || clean(record.granted_by_user_id);
  const outcome = lifecycleOutcomeView(record);
  const reasonText = lifecycleReasonLabel(record.reason);

  const cap = clean(record.grant_capability);
  const scopeKind = clean(record.grant_scope_kind);
  const scopeId = clean(record.grant_scope_id);
  let grantSummary: string | null = null;
  if (cap || scopeKind) {
    const parts: string[] = [];
    if (cap) parts.push(capabilityLabel(cap));
    if (scopeKind === 'network' || scopeKind === 'department' || scopeKind === 'node') {
      parts.push(scopeLabel({ scope_kind: scopeKind, scope_id: scopeId }, depts, nodes));
    } else if (scopeKind) {
      parts.push(scopeId ? `${scopeKind}:${scopeId}` : scopeKind);
    }
    grantSummary = parts.join(' · ');
  }

  const isOrphanAdopted = clean(record.action) === 'node_orphan_children_adopted';

  return {
    key: String(record.id),
    operationLabel: lifecycleOperationLabel(record),
    outcomeLabel: outcome.label,
    outcomeTone: outcome.tone,
    actorTargetLine: isOrphanAdopted
      ? (granter
        ? t('nodeLifecycleAudit.orphanAdoptedWithAdopter', { target, adopter: granter })
        : t('nodeLifecycleAudit.orphanAdoptedSummary', { target }))
      : t('nodeLifecycleAudit.actorTarget', { actor, target }),
    granterLine: !isOrphanAdopted && granter ? t('nodeLifecycleAudit.granter', { name: granter }) : null,
    grantSummary,
    reasonLine: reasonText ? t('nodeLifecycleAudit.reason', { reason: reasonText }) : null,
    timeText: formatAuditTimestamp(record.created_at),
  };
}
