// 节点页「权限 → 管理权限」卡(admin 11-11「节点的权限要好好设计,某些节点能管定时任务 / 管表,也可以只管某个部门」)。
// 只在 Hub /health 报 node_grants 时出现。能力 × 范围 × 级别,整份 PUT;Hub 决定谁能改(403 时说清楚为什么)。
// #5975: 当 /health 报 node_lifecycle_grants 时,开放 node_lifecycle(允许创建与启停节点)与 node_delete(允许删除节点);
// 两者均仅允许 level='edit',不进快捷预设(MANAGE_CAPABILITIES),且选 node_delete 时给出显式高风险提示。
// 样式约定同 NodePermissionSection:colors 用 live binding、不解构。
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { Text } from './ui-text';
import { Ionicons } from './icons';
import { fetchNodeGrants, putNodeGrants, type HubConfig } from './api';
import { t } from './i18n';
import './i18n-node-grants';
import { useTranslation } from './i18n-react';
import type { DeptChoice, NodeChoice } from './node-allowlist-model';
import {
  addGrant, capabilityOffered, draftComplete, grantErrorText, grantLevelsForCapability, grantLine,
  isEditOnlyCapability, isHighRiskCapability, removeGrant, visibleGrantCapabilities, type GrantDraft,
} from './node-grants-model';
import { colors, radius, spacing, type as typeScale, weight } from './theme';

function Chip({ testID, text, on, disabled, danger, note, onPress }: {
  testID: string; text: string; on: boolean; disabled?: boolean; danger?: boolean; note?: string; onPress: () => void;
}) {
  const activeColor = danger ? colors.failed : colors.accent;
  const activeBg = danger ? colors.failed + '16' : colors.tonalBg;
  return (
    <Pressable accessibilityRole="radio" accessibilityState={{ selected: on, disabled: !!disabled }} disabled={disabled} testID={testID} onPress={onPress}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.pill, borderWidth: 1,
        borderColor: on ? activeColor : colors.border, backgroundColor: on ? activeBg : 'transparent', opacity: disabled ? 0.5 : 1 }}>
      <Text style={{ color: on ? activeColor : colors.text, fontSize: typeScale.small, fontWeight: on ? weight.strong : weight.regular }}>{text}</Text>
      {note ? <Text style={{ color: colors.textMuted, fontSize: typeScale.caption }}>{note}</Text> : null}
    </Pressable>
  );
}

export default function NodeGrantsCard({ cfg, nodeId, depts, nodes, compact, lifecycleGrantsSupported = false, onSaved }: {
  cfg: HubConfig;
  nodeId: string;
  depts: readonly DeptChoice[];
  nodes: readonly NodeChoice[];
  compact?: boolean;
  /** Hub /health 是否声明了 node_lifecycle_grants。false 时隐藏 node_lifecycle / node_delete（旧 Hub 兼容）。 */
  lifecycleGrantsSupported?: boolean;
  /** 保存成功后回调，供同页简易权限卡刷新状态。 */
  onSaved?: () => void;
}) {
  useTranslation();
  const [grants, setGrants] = useState<GrantDraft[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [confirmDeleteSave, setConfirmDeleteSave] = useState(false);
  // 服务器声明的能力（GET /grants 的 capabilities）。undefined = 老 Hub 没这个字段 ⇒ 未知 ⇒ 放行（全仓口径）。
  const [serverCaps, setServerCaps] = useState<readonly string[] | undefined>(undefined);
  const [draft, setDraft] = useState<GrantDraft>({ capability: 'schedules', scope_kind: 'network', scope_id: '', level: 'edit' });

  useEffect(() => {
    let alive = true;
    setGrants(null); setError('');
    void fetchNodeGrants(cfg, nodeId).then(r => {
      if (!alive) return;
      if (r.ok) { setGrants(r.grants.map(({ capability, scope_kind, scope_id, level }) => ({ capability, scope_kind, scope_id, level }))); setServerCaps(r.capabilities); }
      else { setGrants([]); setError(grantErrorText(r)); }
    });
    return () => { alive = false; };
  }, [cfg, nodeId]);

  // 能力是否真的可用：本地声明 **且** 服务器没明确排除。服务器没给清单 ⇒ 不知道 ⇒ 放行。
  const capAvailable = (key: string) => capabilityOffered(serverCaps, key);
  const shownCaps = visibleGrantCapabilities({ lifecycleGrantsSupported, existingGrants: grants });

  const save = async (next: GrantDraft[]): Promise<boolean> => {
    setBusy(true); setError(''); setNote('');
    const r = await putNodeGrants(cfg, nodeId, next);
    setBusy(false);
    if (!r.ok) { setError(grantErrorText(r)); return false; }
    setGrants(r.grants.map(({ capability, scope_kind, scope_id, level }) => ({ capability, scope_kind, scope_id, level })));
    setNote(t('nodeGrants.saved'));
    onSaved?.();
    return true;
  };

  const label = (text: string) => <Text style={{ color: colors.textMuted, fontSize: typeScale.small }}>{text}</Text>;
  const row = (children: React.ReactNode, testID: string) => <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }} testID={testID}>{children}</View>;
  const draftLevels = grantLevelsForCapability(draft.capability);

  return (
    <View style={{ backgroundColor: colors.card, borderRadius: radius.surface, padding: spacing.lg, gap: spacing.md }} testID="node-grants-card">
      <View style={{ flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-start' }}>
        <Ionicons name="key-outline" size={20} color={colors.accent} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: colors.text, fontSize: typeScale.body, fontWeight: weight.strong }}>{t('nodeGrants.title')}</Text>
          <Text style={{ color: colors.textMuted, fontSize: typeScale.small, lineHeight: 18 }}>{t('nodeGrants.hint')}</Text>
        </View>
      </View>

      {grants === null ? <ActivityIndicator size="small" color={colors.accent} /> : grants.length === 0 ? (
        <Text style={{ color: colors.textSecondary, fontSize: typeScale.small }} testID="node-grants-empty">{t('nodeGrants.none')}</Text>
      ) : (
        <View style={{ gap: 6 }} testID="node-grants-list">
          {grants.map(g => {
            const key = `${g.capability}-${g.scope_kind}-${g.scope_id || 'all'}`;
            const highRisk = isHighRiskCapability(g.capability);
            return (
              <View key={key} testID={`node-grant-${key}`} style={{
                flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: 6, paddingHorizontal: spacing.sm,
                borderRadius: radius.item, backgroundColor: highRisk ? colors.failed + '10' : colors.subtleFill,
                ...(highRisk ? { borderWidth: 1, borderColor: colors.failed + '44' } : {}),
              }}>
                {highRisk ? <Ionicons name="warning-outline" size={15} color={colors.failed} /> : null}
                <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  <Text style={{ color: colors.text, fontSize: typeScale.small }}>{grantLine(g, depts, nodes)}</Text>
                  {highRisk ? (
                    <View testID={`node-grant-high-risk-${key}`} style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill, backgroundColor: colors.failed + '22' }}>
                      <Text style={{ color: colors.failed, fontSize: typeScale.caption, fontWeight: weight.strong }}>{t('nodeGrants.highRiskBadge')}</Text>
                    </View>
                  ) : null}
                </View>
                <Pressable accessibilityRole="button" disabled={busy} onPress={() => void save(removeGrant(grants, g))} testID={`node-grant-revoke-${key}`}
                  style={{ minHeight: compact ? 44 : 28, justifyContent: 'center', paddingHorizontal: spacing.sm }}>
                  <Text style={{ color: colors.failed, fontSize: typeScale.small }}>{t('nodeGrants.revoke')}</Text>
                </Pressable>
              </View>
            );
          })}
        </View>
      )}

      {adding ? (
        <View style={{ gap: spacing.sm, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: spacing.md }} testID="node-grants-form">
          {label(t('nodeGrants.capability'))}
          {row(shownCaps.map(c => (
            <Chip key={c.key} testID={`node-grants-cap-${c.key}`} text={t(`nodeGrants.cap.${c.key}`)} on={draft.capability === c.key}
              danger={isHighRiskCapability(c.key)}
              disabled={!c.available || !capAvailable(c.key) || busy}
              note={c.available && capAvailable(c.key) ? undefined : t('nodeGrants.comingSoon')}
              onPress={() => { setConfirmDeleteSave(false); setDraft(d => ({ ...d, capability: c.key, level: isEditOnlyCapability(c.key) ? 'edit' : d.level })); }} />
          )), 'node-grants-caps')}

          {isHighRiskCapability(draft.capability) ? (
            <View testID="node-grants-delete-warning" style={{
              flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm, padding: spacing.sm,
              borderRadius: radius.control, borderWidth: 1, borderColor: colors.failed + '55', backgroundColor: colors.failed + '12',
            }}>
              <Ionicons name="warning-outline" size={16} color={colors.failed} style={{ marginTop: 1 }} />
              <Text style={{ flex: 1, color: colors.text, fontSize: typeScale.small, lineHeight: 18 }}>{t('nodeGrants.deleteWarning')}</Text>
            </View>
          ) : null}

          {label(t('nodeGrants.scope'))}
          {row((['network', 'department', 'node'] as const).map(k => (
            <Chip key={k} testID={`node-grants-scope-${k}`} on={draft.scope_kind === k} disabled={busy || (k === 'department' && !depts.length) || (k === 'node' && !nodes.length)}
              text={t(k === 'network' ? 'nodeGrants.scope.pickNetwork' : k === 'department' ? 'nodeGrants.scope.pickDepartment' : 'nodeGrants.scope.pickNode')}
              onPress={() => setDraft(d => ({ ...d, scope_kind: k, scope_id: '' }))} />
          )), 'node-grants-scopes')}
          {draft.capability === 'node_lifecycle' && draft.scope_kind === 'node' ? (
            <Text testID="node-grants-node-scope-hint" style={{ color: colors.textMuted, fontSize: typeScale.caption, lineHeight: 16 }}>
              {t('nodeGrants.nodeScopeCreateNote')}
            </Text>
          ) : null}
          {draft.scope_kind === 'department' ? row(depts.map(d => (
            <Chip key={d.id} testID={`node-grants-dept-${d.id}`} text={d.path} on={draft.scope_id === d.id} disabled={busy} onPress={() => setDraft(x => ({ ...x, scope_id: d.id }))} />
          )), 'node-grants-depts') : null}
          {draft.scope_kind === 'node' ? row(nodes.map(n => (
            <Chip key={n.node_id} testID={`node-grants-node-${n.node_id}`} text={n.alias || n.node_id} on={draft.scope_id === n.node_id} disabled={busy} onPress={() => setDraft(x => ({ ...x, scope_id: n.node_id }))} />
          )), 'node-grants-nodes') : null}
          {label(t('nodeGrants.level'))}
          {/* edit-only 能力（permissions / node_lifecycle / node_delete）仅支持可编辑一档，不给只读选项。 */}
          {row(draftLevels.map(l => (
            <Chip key={l} testID={`node-grants-level-${l}`} text={t(l === 'read' ? 'nodeGrants.level.read' : 'nodeGrants.level.edit')} on={draft.level === l} disabled={busy} onPress={() => setDraft(d => ({ ...d, level: l }))} />
          )), 'node-grants-levels')}
          {confirmDeleteSave && isHighRiskCapability(draft.capability) ? (
            <View
              testID="node-grants-delete-confirm"
              style={{
                padding: spacing.sm,
                borderRadius: radius.control,
                borderWidth: 1,
                borderColor: colors.failed + '66',
                backgroundColor: colors.failed + '14',
                gap: spacing.xs,
              }}
            >
              <Text style={{ color: colors.failed, fontSize: typeScale.small, fontWeight: weight.strong }}>
                {t('nodeGrants.deleteConfirmTitle')}
              </Text>
              <Text style={{ color: colors.text, fontSize: typeScale.caption, lineHeight: 17 }}>
                {t('nodeGrants.deleteConfirmBody')}
              </Text>
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm, marginTop: 4 }}>
                <Pressable accessibilityRole="button" testID="node-grants-delete-confirm-cancel" onPress={() => setConfirmDeleteSave(false)} disabled={busy}
                  style={{ minHeight: 32, paddingHorizontal: spacing.md, borderRadius: radius.control, borderWidth: 1, borderColor: colors.border, justifyContent: 'center' }}>
                  <Text style={{ color: colors.textSecondary, fontSize: typeScale.small }}>{t('nodeGrants.cancel')}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" testID="node-grants-delete-confirm-ok" disabled={busy || !draftComplete(draft) || grants === null}
                  onPress={async () => { if (grants && await save(addGrant(grants, draft))) { setConfirmDeleteSave(false); setAdding(false); } }}
                  style={{ minHeight: 32, paddingHorizontal: spacing.md, borderRadius: radius.control, backgroundColor: colors.failed, justifyContent: 'center', opacity: busy || !draftComplete(draft) ? 0.4 : 1 }}>
                  <Text style={{ color: colors.onAccent, fontSize: typeScale.small, fontWeight: weight.strong }}>{t('nodeGrants.deleteConfirmOk')}</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm }}>
              <Pressable accessibilityRole="button" testID="node-grants-cancel" onPress={() => { setConfirmDeleteSave(false); setAdding(false); }} disabled={busy}
                style={{ minHeight: 36, paddingHorizontal: spacing.lg, borderRadius: radius.control, borderWidth: 1, borderColor: colors.border, justifyContent: 'center' }}>
                <Text style={{ color: colors.textSecondary, fontSize: typeScale.small }}>{t('nodeGrants.cancel')}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" testID="node-grants-save" disabled={busy || !draftComplete(draft) || grants === null}
                onPress={async () => {
                  if (!grants) return;
                  if (isHighRiskCapability(draft.capability)) { setConfirmDeleteSave(true); return; }
                  if (await save(addGrant(grants, draft))) setAdding(false);
                }}
                style={{ minHeight: 36, paddingHorizontal: spacing.lg, borderRadius: radius.control, backgroundColor: isHighRiskCapability(draft.capability) ? colors.failed : colors.accent, justifyContent: 'center', opacity: busy || !draftComplete(draft) ? 0.4 : 1 }}>
                <Text style={{ color: colors.onAccent, fontSize: typeScale.small, fontWeight: weight.strong }}>{t('nodeGrants.save')}</Text>
              </Pressable>
            </View>
          )}
        </View>
      ) : (
        <Pressable accessibilityRole="button" testID="node-grants-add" disabled={busy || grants === null} onPress={() => { setAdding(true); setNote(''); setError(''); }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', minHeight: compact ? 44 : 32 }}>
          <Ionicons name="add-circle-outline" size={18} color={colors.accent} />
          <Text style={{ color: colors.accent, fontSize: typeScale.small, fontWeight: weight.strong }}>{t('nodeGrants.add')}</Text>
        </Pressable>
      )}

      {busy ? <ActivityIndicator size="small" color={colors.accent} /> : null}
      {error ? <Text style={{ color: colors.failed, fontSize: typeScale.small, lineHeight: 18 }} testID="node-grants-error">{error}</Text> : null}
      {note && !error ? <Text style={{ color: colors.running, fontSize: typeScale.small }} testID="node-grants-note">{note}</Text> : null}
    </View>
  );
}
