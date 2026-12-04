// #5975 —— 节点「权限」页的「代理管理子节点」独立授权卡：
//   1. 两个显式开关：允许创建与启停子节点（node_lifecycle）+ 允许删除已创建子节点（node_delete，默认关闭）；
//   2. 开启「允许删除」前必须经明确的风险确认步骤（node-delete-confirm-dialog），绝不一键误开；
//   3. 绝不随「部门管理 / 全网管理」快捷档位自动勾选；
//   4. 旧 Hub（/health 无 node_lifecycle_grants、GET /grants 404 或 capabilities 不含这两项）时自动隐藏，不报错。
// 样式约定：colors 用 live binding 内联读取，确保明暗切换即时生效。
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Switch, View } from 'react-native';
import { Text } from './ui-text';
import { Ionicons } from './icons';
import { fetchNodeGrants, putNodeGrants, type HubConfig, type HubNode } from './api';
import './i18n-node-grants';
import { useTranslation } from './i18n-react';
import type { DeptChoice, NodeChoice } from './node-allowlist-model';
import {
  defaultLifecycleScope, grantErrorText, hasGrantCapability, lifecycleGrantsSupportedByServer,
  scopeLabel, toggleLifecycleCapability, updateActiveLifecycleScope,
  type GrantDraft, type GrantScopeTarget, type LifecycleCapability,
} from './node-grants-model';
import { colors, radius, spacing, themeMode, type as typeScale, weight } from './theme';

function ScopeChip({ testID, text, on, disabled, onPress }: {
  testID: string; text: string; on: boolean; disabled?: boolean; onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected: on, disabled: !!disabled }}
      disabled={disabled}
      testID={testID}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: on ? colors.accent : colors.border,
        backgroundColor: on ? colors.tonalBg : 'transparent',
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color: on ? colors.accent : colors.text, fontSize: typeScale.small, fontWeight: on ? weight.strong : weight.regular }}>{text}</Text>
    </Pressable>
  );
}

export default function NodeLifecycleGrantsCard({
  cfg,
  node,
  depts,
  nodes,
  healthSupported,
  refreshKey = 0,
  onSaved,
}: {
  cfg: HubConfig;
  node: HubNode;
  depts: readonly DeptChoice[];
  nodes: readonly NodeChoice[];
  healthSupported: boolean;
  refreshKey?: number;
  onSaved?: () => void;
}) {
  const { t } = useTranslation();
  const [grants, setGrants] = useState<GrantDraft[] | null>(null);
  const [serverCaps, setServerCaps] = useState<readonly string[] | undefined>(undefined);
  const [loadStatus, setLoadStatus] = useState<number | null>(null);
  const [scope, setScope] = useState<GrantScopeTarget>(() => defaultLifecycleScope(node.department_id, depts));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  useEffect(() => {
    if (!healthSupported) return;
    let alive = true;
    setError('');
    void fetchNodeGrants(cfg, node.node_id).then(r => {
      if (!alive) return;
      if (r.ok) {
        const mapped = r.grants.map(({ capability, scope_kind, scope_id, level }) => ({ capability, scope_kind, scope_id, level }));
        setGrants(mapped);
        setServerCaps(r.capabilities);
        setLoadStatus(200);
        setScope(defaultLifecycleScope(node.department_id, depts, mapped));
      } else {
        setGrants([]);
        setLoadStatus(r.status);
        if (r.status !== 404) setError(grantErrorText(r));
      }
    });
    return () => { alive = false; };
  }, [cfg, node.node_id, node.department_id, depts, healthSupported, refreshKey]);

  const visible = lifecycleGrantsSupportedByServer({ healthSupported, grantsStatus: loadStatus, serverCaps });
  if (!visible) return null;

  const createEnabled = hasGrantCapability(grants, 'node_lifecycle');
  const deleteEnabled = hasGrantCapability(grants, 'node_delete');
  // 深色模式下默认 border 偏暗，关闭态开关轨道提亮到 rgba(255,255,255,0.20)，让人一眼看出是开关。
  const offTrackColor = themeMode() === 'dark' ? 'rgba(255, 255, 255, 0.20)' : colors.border;
  const scopeComplete = scope.scope_kind === 'network' || !!scope.scope_id;
  const activeScopeMatch = grants?.find(g => g.capability === 'node_lifecycle' || g.capability === 'node_delete');
  const scopeDirty = (createEnabled || deleteEnabled) && !!activeScopeMatch
    && (activeScopeMatch.scope_kind !== scope.scope_kind || (scope.scope_kind !== 'network' && activeScopeMatch.scope_id !== scope.scope_id));

  const persist = async (next: GrantDraft[]): Promise<boolean> => {
    setBusy(true);
    setError('');
    setNote('');
    const r = await putNodeGrants(cfg, node.node_id, next);
    setBusy(false);
    if (!r.ok) {
      setError(grantErrorText(r));
      return false;
    }
    const mapped = r.grants.map(({ capability, scope_kind, scope_id, level }) => ({ capability, scope_kind, scope_id, level }));
    setGrants(mapped);
    setNote(t('nodeGrants.saved'));
    onSaved?.();
    return true;
  };

  const applyToggle = async (cap: LifecycleCapability, enabled: boolean) => {
    if (busy || grants === null) return;
    if (enabled && !scopeComplete) return;
    await persist(toggleLifecycleCapability(grants, cap, enabled, scope));
  };

  const onCreateToggle = (nextVal: boolean) => {
    setConfirmDeleteOpen(false);
    void applyToggle('node_lifecycle', nextVal);
  };

  const onDeleteToggle = (nextVal: boolean) => {
    if (nextVal) {
      // #5975 硬性要求：开启「允许删除已创建子节点」前必须先经过明确的风险确认步骤。
      setError('');
      setNote('');
      setConfirmDeleteOpen(true);
      return;
    }
    setConfirmDeleteOpen(false);
    void applyToggle('node_delete', false);
  };

  const confirmEnableDelete = async () => {
    if (!scopeComplete) return;
    const ok = await persist(toggleLifecycleCapability(grants ?? [], 'node_delete', true, scope));
    if (ok) setConfirmDeleteOpen(false);
  };

  const applyScopeUpdate = async () => {
    if (busy || grants === null || !scopeComplete) return;
    await persist(updateActiveLifecycleScope(grants, scope));
  };

  return (
    <View style={{ backgroundColor: colors.card, borderRadius: radius.surface, padding: spacing.lg, gap: spacing.md }} testID="node-lifecycle-grants-card">
      <View style={{ flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-start' }}>
        <Ionicons name="git-network-outline" size={20} color={colors.accent} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: colors.text, fontSize: typeScale.body, fontWeight: weight.strong }}>{t('nodeGrants.lifecycleCard.title')}</Text>
          <Text style={{ color: colors.textMuted, fontSize: typeScale.small, lineHeight: 18 }}>{t('nodeGrants.lifecycleCard.hint')}</Text>
        </View>
      </View>

      {grants === null ? (
        <ActivityIndicator size="small" color={colors.accent} testID="node-lifecycle-grants-loading" />
      ) : (
        <>
          {/* 授权范围选择（默认节点自身部门或全网） */}
          <View style={{ gap: 6 }} testID="node-lifecycle-scope-picker">
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm }}>
              <Text style={{ color: colors.textMuted, fontSize: typeScale.small }}>{t('nodeGrants.lifecycleCard.scopeLabel')}</Text>
              {activeScopeMatch ? (
                <Text style={{ color: colors.textSecondary, fontSize: typeScale.caption }}>
                  {scopeLabel(activeScopeMatch, depts, nodes)}
                </Text>
              ) : null}
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {(['network', 'department', 'node'] as const).map(kind => (
                <ScopeChip
                  key={kind}
                  testID={`node-lifecycle-scope-${kind}`}
                  on={scope.scope_kind === kind}
                  disabled={busy || (kind === 'department' && !depts.length) || (kind === 'node' && !nodes.length)}
                  text={t(kind === 'network' ? 'nodeGrants.scope.pickNetwork' : kind === 'department' ? 'nodeGrants.scope.pickDepartment' : 'nodeGrants.scope.pickNode')}
                  onPress={() => setScope({ scope_kind: kind, scope_id: kind === 'department' && node.department_id && depts.some(d => d.id === node.department_id) ? node.department_id : '' })}
                />
              ))}
            </View>
            {scope.scope_kind === 'department' && depts.length ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }} testID="node-lifecycle-scope-depts">
                {depts.map(d => (
                  <ScopeChip key={d.id} testID={`node-lifecycle-dept-${d.id}`} text={d.path} on={scope.scope_id === d.id} disabled={busy}
                    onPress={() => setScope({ scope_kind: 'department', scope_id: d.id })} />
                ))}
              </View>
            ) : null}
            {scope.scope_kind === 'node' && nodes.length ? (
              <View style={{ gap: 6 }} testID="node-lifecycle-scope-nodes">
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {nodes.map(n => (
                    <ScopeChip key={n.node_id} testID={`node-lifecycle-node-${n.node_id}`} text={n.alias || n.node_id} on={scope.scope_id === n.node_id} disabled={busy}
                      onPress={() => setScope({ scope_kind: 'node', scope_id: n.node_id })} />
                  ))}
                </View>
                <Text testID="node-lifecycle-node-scope-hint" style={{ color: colors.textMuted, fontSize: typeScale.caption, lineHeight: 16 }}>
                  {t('nodeGrants.nodeScopeCreateNote')}
                </Text>
              </View>
            ) : null}
            {scopeDirty ? (
              <Pressable
                accessibilityRole="button"
                testID="node-lifecycle-scope-apply"
                disabled={busy || !scopeComplete}
                onPress={() => void applyScopeUpdate()}
                style={{
                  alignSelf: 'flex-start',
                  paddingHorizontal: spacing.md,
                  paddingVertical: 5,
                  borderRadius: radius.control,
                  backgroundColor: colors.accent,
                  opacity: busy || !scopeComplete ? 0.45 : 1,
                }}
              >
                <Text style={{ color: colors.onAccent, fontSize: typeScale.small, fontWeight: weight.strong }}>
                  {t('nodeGrants.lifecycleCard.scopeApply')}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {/* 开关 1：允许创建与启停子节点（node_lifecycle） */}
          <View
            testID="node-lifecycle-create-row"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.md,
              padding: spacing.md,
              borderRadius: radius.control,
              borderWidth: 1,
              borderColor: createEnabled ? colors.accent + '66' : colors.border,
              backgroundColor: createEnabled ? colors.tonalBg : colors.subtleFill,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ color: colors.text, fontSize: typeScale.body, fontWeight: weight.strong }}>
                {t('nodeGrants.lifecycleCard.createTitle')}
              </Text>
              <Text style={{ color: colors.textSecondary, fontSize: typeScale.small, lineHeight: 18 }}>
                {t('nodeGrants.lifecycleCard.createDesc')}
              </Text>
            </View>
            <Switch
              testID="node-lifecycle-create-switch"
              accessibilityLabel={t('nodeGrants.lifecycleCard.createTitle')}
              value={createEnabled}
              disabled={busy || (!createEnabled && !scopeComplete)}
              onValueChange={onCreateToggle}
              trackColor={{ false: offTrackColor, true: colors.accent }}
              thumbColor="#ffffff"
              {...({ activeThumbColor: '#ffffff' } as any)}
            />
          </View>

          {/* 开关 2：允许删除已创建子节点（node_delete，默认关，打开前必经风险确认） */}
          <View
            testID="node-lifecycle-delete-row"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.md,
              padding: spacing.md,
              borderRadius: radius.control,
              borderWidth: 1,
              borderColor: deleteEnabled || confirmDeleteOpen ? colors.failed + '66' : colors.border,
              backgroundColor: deleteEnabled || confirmDeleteOpen ? colors.failed + '10' : colors.subtleFill,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                <Text style={{ color: colors.text, fontSize: typeScale.body, fontWeight: weight.strong }}>
                  {t('nodeGrants.lifecycleCard.deleteTitle')}
                </Text>
                <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill, backgroundColor: colors.failed + '22' }}>
                  <Text style={{ color: colors.failed, fontSize: typeScale.caption, fontWeight: weight.strong }}>
                    {t('nodeGrants.highRiskBadge')}
                  </Text>
                </View>
              </View>
              <Text style={{ color: colors.textSecondary, fontSize: typeScale.small, lineHeight: 18 }}>
                {t('nodeGrants.lifecycleCard.deleteDesc')}
              </Text>
            </View>
            <Switch
              testID="node-lifecycle-delete-switch"
              accessibilityLabel={t('nodeGrants.lifecycleCard.deleteTitle')}
              value={deleteEnabled}
              disabled={busy || (!deleteEnabled && !scopeComplete)}
              onValueChange={onDeleteToggle}
              trackColor={{ false: offTrackColor, true: colors.failed }}
              thumbColor="#ffffff"
              {...({ activeThumbColor: '#ffffff' } as any)}
            />
          </View>

          {/* 明确的高风险确认步骤：未确认绝不提交 PUT */}
          {confirmDeleteOpen ? (
            <View
              testID="node-delete-confirm-dialog"
              style={{
                padding: spacing.md,
                borderRadius: radius.control,
                borderWidth: 1,
                borderColor: colors.failed + '66',
                backgroundColor: colors.failed + '12',
                gap: spacing.sm,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                <Ionicons name="warning-outline" size={18} color={colors.failed} />
                <Text style={{ flex: 1, color: colors.failed, fontSize: typeScale.body, fontWeight: weight.strong }}>
                  {t('nodeGrants.deleteConfirmTitle')}
                </Text>
              </View>
              <Text style={{ color: colors.text, fontSize: typeScale.small, lineHeight: 19 }}>
                {t('nodeGrants.deleteConfirmBody')}
              </Text>
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm }}>
                <Pressable
                  accessibilityRole="button"
                  testID="node-delete-confirm-cancel"
                  disabled={busy}
                  onPress={() => setConfirmDeleteOpen(false)}
                  style={{ minHeight: 36, paddingHorizontal: spacing.md, borderRadius: radius.control, borderWidth: 1, borderColor: colors.border, justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.textSecondary, fontSize: typeScale.small }}>{t('nodeGrants.cancel')}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  testID="node-delete-confirm-ok"
                  disabled={busy || !scopeComplete}
                  onPress={() => void confirmEnableDelete()}
                  style={{ minHeight: 36, paddingHorizontal: spacing.md, borderRadius: radius.control, backgroundColor: colors.failed, justifyContent: 'center', opacity: busy || !scopeComplete ? 0.45 : 1 }}
                >
                  <Text style={{ color: '#ffffff', fontSize: typeScale.small, fontWeight: weight.strong }}>
                    {t('nodeGrants.deleteConfirmOk')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </>
      )}

      {busy ? <ActivityIndicator size="small" color={colors.accent} /> : null}
      {error ? <Text style={{ color: colors.failed, fontSize: typeScale.small, lineHeight: 18 }} testID="node-lifecycle-grants-error">{error}</Text> : null}
      {note && !error ? <Text style={{ color: colors.running, fontSize: typeScale.small }} testID="node-lifecycle-grants-note">{note}</Text> : null}
    </View>
  );
}
