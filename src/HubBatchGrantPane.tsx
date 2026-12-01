// #5924 PR C — 从 HubSecretsPane 拆出的独立批量授权组件（纯搬迁，不改变行为）。
import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import AppSelect, { type AppSelectOption } from './AppSelect';
import {
  friendlyNetworkErrorText,
  type BatchSecretGrantCellResult,
  type HubConfig,
  type HubSecretKey,
  type SecretGrantRecord,
} from './api';
import type { Department } from './org-model';
import {
  GRANT_TTL_PRESETS,
  type VaultDistributeTarget,
} from './vault-distribution';
import {
  ALL_GROUPS_FILTER,
  HUB_TTL_UNSUPPORTED_MESSAGE,
  LEGACY_TARGETS_NO_EXPIRY_HEADING,
  UNGROUPED_FILTER,
  batchCellOutcomeLabel,
  batchLimitErrorText,
  countOffFilterSelectedTargets,
  evaluateBatchTtlAndLegacyTargets,
  extractRetryableBatchCells,
  filterVaultTargets,
  formatBatchConfirmSummary,
  formatBatchDisabledSubmitLabel,
  formatTtlLabel,
  partitionAndSortBatchResults,
  previewBatchSecretGrants,
  selectVisibleTargets,
  type SecretGroupSection,
} from './secret-group-batch';
import {
  BatchGrantBusyError,
  clearBatchGrantSession,
  createLegacyPushRunner,
  reconcileBatchGrantSession,
  retryBatchGrantSession,
  startBatchGrantJob,
  type BatchGrantSessionState,
} from './secret-batch-session';
import { colors, spacing, type, weight } from './theme';

export const TARGET_ROW_HEIGHT = 48;
const MAX_SHOWN_CONFIRM_ITEMS = 8;
const WEB_NO_OUTLINE = Platform.OS === 'web' ? ({ outlineStyle: 'none' } as any) : null;

export const MemoBatchKeyRow = React.memo(function MemoBatchKeyRow({
  row,
  checked,
  disabled,
  showGroupBadge,
  onToggle,
  styles,
}: {
  row: HubSecretKey;
  checked: boolean;
  disabled: boolean;
  showGroupBadge: boolean;
  onToggle: (key: string) => void;
  styles: any;
}) {
  return (
    <View testID={`hub-secret-${row.key}`} style={[styles.rowCard, checked ? styles.rowCardSelected : null]}>
      <Pressable
        testID={`hub-secret-select-${row.key}`}
        accessibilityRole="checkbox"
        accessibilityState={{ checked, disabled }}
        disabled={disabled}
        onPress={() => onToggle(row.key)}
        style={styles.row}
      >
        <Ionicons
          name={checked ? 'checkbox' : 'square-outline'}
          size={20}
          color={checked ? colors.accent : colors.textMuted}
        />
        <View style={styles.rowMain}>
          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <Text style={styles.keyName}>{row.key}</Text>
            {row.delivery_mode === 'memory_only' ? (
              <View style={styles.subtleBadge}>
                <Text style={styles.subtleBadgeText}>只放内存</Text>
              </View>
            ) : null}
            {showGroupBadge && row.group_name ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{row.group_name}</Text>
              </View>
            ) : null}
          </View>
          {row.description ? (
            <Text testID={`hub-secret-desc-${row.key}`} numberOfLines={1} style={styles.meta}>
              {row.description}
            </Text>
          ) : null}
        </View>
      </Pressable>
    </View>
  );
});

const MemoTargetRow = React.memo(function MemoTargetRow({
  target,
  checked,
  disabled,
  onToggle,
  styles,
}: {
  target: VaultDistributeTarget;
  checked: boolean;
  disabled: boolean;
  onToggle: (id: string) => void;
  styles: any;
}) {
  return (
    <Pressable
      testID={`hub-batch-target-${target.id}`}
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={() => onToggle(target.id)}
      style={[styles.targetRow, checked ? styles.targetRowSelected : null]}
    >
      <Ionicons
        name={checked ? 'checkbox' : 'square-outline'}
        size={19}
        color={checked ? colors.accent : colors.textMuted}
      />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={styles.keyName}>
          {target.alias}
          {target.kind === 'daemon' ? '（整台机器）' : ''}
        </Text>
        <Text numberOfLines={1} style={styles.muted}>
          {target.kind === 'daemon'
            ? `${target.server || target.nodeId} · 下属节点自动继承`
            : target.daemonAlias
              ? `所属机器：${target.daemonAlias}`
              : (target.server || '独立节点')}
        </Text>
      </View>
    </Pressable>
  );
});

const MemoResultRow = React.memo(function MemoResultRow({
  cell,
  targetLabel,
  styles,
}: {
  cell: BatchSecretGrantCellResult;
  targetLabel: string;
  styles: any;
}) {
  const toneColor = cell.ok
    ? (cell.created || cell.reconciled === 'created' || cell.reconciled === 'applied' ? colors.running : colors.textSecondary)
    : (cell.error === 'target_env_conflict' || cell.error === 'not_attempted' || cell.reconciled === 'uncertain' || cell.error === 'reconcile_uncertain'
      ? colors.blocked
      : colors.failed);
  return (
    <View style={styles.resultRow}>
      <Text style={{ color: colors.text, fontSize: type.small, fontWeight: weight.strong, lineHeight: 18 }}>
        {cell.vault_key} → {targetLabel}
      </Text>
      <Text style={{ color: toneColor, fontSize: type.small, lineHeight: 18 }}>
        {batchCellOutcomeLabel(cell)}
      </Text>
    </View>
  );
});

export interface HubBatchGrantPaneProps {
  cfg: HubConfig;
  isWide: boolean;
  winHeight: number;
  styles: any;
  rows: readonly HubSecretKey[];
  groupSupported: boolean;
  groupMeta: { groups: Array<{ name: string; count: number }>; ungroupedCount: number };
  sections: SecretGroupSection[];
  activeGroupFilter: string;
  onChangeGroupFilter: (id: string) => void;
  collapsedGroups: Record<string, boolean>;
  onToggleGroupCollapsed: (id: string) => void;
  targets: VaultDistributeTarget[] | null;
  targetsError: string | null;
  hiddenUnsupportedCount: number;
  departments: Department[];
  allGrants: SecretGrantRecord[] | null;
  allGrantsState: 'loading' | 'ready' | 'unsupported' | 'error';
  onReloadTargetsAndContext: () => Promise<void>;
  batchSession: BatchGrantSessionState | null;
  batchStep: 1 | 2 | 3;
  onChangeBatchStep: (step: 1 | 2 | 3) => void;
  batchSelectedKeys: string[];
  onChangeBatchSelectedKeys: React.Dispatch<React.SetStateAction<string[]>>;
  batchSelectedTargetIds: string[];
  onChangeBatchSelectedTargetIds: React.Dispatch<React.SetStateAction<string[]>>;
  batchConfirmedLegacyIds: string[];
  onChangeBatchConfirmedLegacyIds: React.Dispatch<React.SetStateAction<string[]>>;
  localBatchError: string | null;
  onChangeLocalBatchError: (err: string | null) => void;
  onToggleBatchKey: (key: string) => void;
  onToggleGroupBatchKeys: (rows: readonly HubSecretKey[], groupId: string) => void;
  onToggleBatchTarget: (id: string) => void;
  onExitBatchMode: () => void;
}

export default function HubBatchGrantPane({
  cfg,
  isWide,
  winHeight,
  styles,
  rows,
  groupSupported,
  groupMeta,
  sections,
  activeGroupFilter,
  onChangeGroupFilter,
  collapsedGroups,
  onToggleGroupCollapsed,
  targets,
  targetsError,
  hiddenUnsupportedCount,
  departments,
  allGrants,
  allGrantsState,
  onReloadTargetsAndContext,
  batchSession,
  batchStep,
  onChangeBatchStep,
  batchSelectedKeys,
  onChangeBatchSelectedKeys,
  batchSelectedTargetIds,
  onChangeBatchSelectedTargetIds,
  batchConfirmedLegacyIds,
  onChangeBatchConfirmedLegacyIds,
  localBatchError,
  onChangeLocalBatchError,
  onToggleBatchKey,
  onToggleGroupBatchKeys,
  onToggleBatchTarget,
  onExitBatchMode,
}: HubBatchGrantPaneProps) {
  const [batchTtlSeconds, setBatchTtlSeconds] = useState<number | null>(null);
  const [filterHostId, setFilterHostId] = useState('');
  const [filterDeptId, setFilterDeptId] = useState('');
  const [targetQuery, setTargetQuery] = useState('');
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [showAllConfirmKeys, setShowAllConfirmKeys] = useState(false);
  const [showAllConfirmTargets, setShowAllConfirmTargets] = useState(false);
  const [showPreviewConflicts, setShowPreviewConflicts] = useState(false);
  const [showChildOverrides, setShowChildOverrides] = useState(false);
  const [showSuccessResults, setShowSuccessResults] = useState(false);

  const batchRunning = batchSession?.phase === 'running';
  const selectedKeySet = useMemo(() => new Set(batchSelectedKeys), [batchSelectedKeys]);
  const selectedTargetSet = useMemo(() => new Set(batchSelectedTargetIds), [batchSelectedTargetIds]);

  const hostOptions = useMemo<AppSelectOption[]>(() => {
    const hosts = (targets ?? []).filter(t => t.kind === 'daemon');
    return [
      { value: '', label: '全部机器' },
      ...hosts.map(h => ({ value: h.nodeId, label: h.alias })),
    ];
  }, [targets]);

  const deptOptions = useMemo<AppSelectOption[]>(() => [
    { value: '', label: '全部部门' },
    ...departments.map(d => ({ value: d.id, label: d.name })),
  ], [departments]);

  const visibleBatchTargets = useMemo(
    () => filterVaultTargets(targets ?? [], { hostId: filterHostId, departmentId: filterDeptId, query: targetQuery }),
    [filterDeptId, filterHostId, targetQuery, targets],
  );
  const offFilterSelectedCount = useMemo(
    () => countOffFilterSelectedTargets(batchSelectedTargetIds, visibleBatchTargets),
    [batchSelectedTargetIds, visibleBatchTargets],
  );
  const chosenBatchTargets = useMemo(
    () => (targets ?? []).filter(t => selectedTargetSet.has(t.id)),
    [selectedTargetSet, targets],
  );
  const batchTtlEval = useMemo(
    () => evaluateBatchTtlAndLegacyTargets({
      selectedTargets: chosenBatchTargets,
      ttlSeconds: batchTtlSeconds,
      grantsUnsupported: allGrantsState === 'unsupported',
      confirmedLegacyTargetIds: batchConfirmedLegacyIds,
    }),
    [allGrantsState, batchConfirmedLegacyIds, batchTtlSeconds, chosenBatchTargets],
  );
  const batchLimitError = useMemo(
    () => batchLimitErrorText(batchSelectedKeys.length, batchTtlEval.effectiveTargets.length),
    [batchSelectedKeys.length, batchTtlEval.effectiveTargets.length],
  );
  const batchPreview = useMemo(
    () => previewBatchSecretGrants(batchSelectedKeys, batchTtlEval.effectiveTargets, targets ?? [], allGrants ?? []),
    [allGrants, batchSelectedKeys, batchTtlEval.effectiveTargets, targets],
  );
  const targetLabelBySig = useMemo(() => {
    const map: Record<string, string> = { ...(batchSession?.targetLabels ?? {}) };
    for (const t of targets ?? []) {
      map[t.id] = t.kind === 'daemon' ? `${t.alias}（整台机器）` : t.alias;
    }
    return map;
  }, [batchSession?.targetLabels, targets]);
  const retryableInfo = useMemo(
    () => (batchSession?.outcome ? extractRetryableBatchCells(batchSession.outcome.results) : null),
    [batchSession],
  );
  const partitionedResults = useMemo(
    () => (batchSession?.outcome ? partitionAndSortBatchResults(batchSession.outcome.results) : { attentionRows: [], successRows: [] }),
    [batchSession?.outcome],
  );
  const displayedResultRows = useMemo(
    () => (showSuccessResults
      ? [...partitionedResults.attentionRows, ...partitionedResults.successRows]
      : partitionedResults.attentionRows),
    [partitionedResults.attentionRows, partitionedResults.successRows, showSuccessResults],
  );
  const renderResultItem = useCallback(
    ({ item }: ListRenderItemInfo<BatchSecretGrantCellResult>) => (
      <MemoResultRow
        cell={item}
        targetLabel={targetLabelBySig[`${item.target_type}:${item.target_id}`] ?? item.target_id}
        styles={styles}
      />
    ),
    [styles, targetLabelBySig],
  );
  const runLegacyPushForCells = useMemo(() => createLegacyPushRunner(cfg), [cfg]);

  const runBatchGrant = useCallback(() => {
    if (batchRunning) return;
    if (allGrantsState === 'error' || allGrantsState === 'loading') {
      onChangeLocalBatchError('读不到现有授权，请先点击重新读取后再授权');
      return;
    }
    if (batchTtlEval.hubTtlBlocked) {
      onChangeLocalBatchError(batchTtlEval.hubTtlReason ?? HUB_TTL_UNSUPPORTED_MESSAGE);
      return;
    }
    const keysToRun = batchSelectedKeys;
    const chosenTargets = batchTtlEval.effectiveTargets;
    if (keysToRun.length === 0 || chosenTargets.length === 0) {
      if (batchTtlEval.legacyTargetsWithoutExpiry.length > 0 && chosenTargets.length === 0) {
        onChangeLocalBatchError('请先勾选确认不支持自动到期的节点，或改选「永久」');
      }
      return;
    }

    const limitErr = batchLimitErrorText(keysToRun.length, chosenTargets.length);
    if (limitErr) {
      onChangeLocalBatchError(limitErr);
      return;
    }
    if (allGrantsState === 'ready' && batchPreview.toCreate === 0) return;

    onChangeLocalBatchError(null);
    setShowSuccessResults(false);
    if (!isWide) onChangeBatchStep(3);

    try {
      void startBatchGrantJob(cfg, {
        vaultKeys: keysToRun,
        targets: chosenTargets,
        ttlSeconds: batchTtlSeconds,
        preSubmitGrants: allGrantsState === 'ready' ? allGrants : null,
        previewSnapshot: allGrantsState === 'ready'
          ? { toCreate: batchPreview.toCreate, unchanged: batchPreview.unchanged, conflicts: batchPreview.conflicts }
          : null,
        runLegacyPush: runLegacyPushForCells,
      }).then(() => {
        void onReloadTargetsAndContext();
      }).catch(e => {
        onChangeLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '批量授权未能启动，请重试'));
      });
    } catch (e: any) {
      onChangeLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '批量授权未能启动，请重试'));
    }
  }, [allGrants, allGrantsState, batchPreview.conflicts, batchPreview.toCreate, batchPreview.unchanged, batchRunning, batchSelectedKeys, batchTtlEval.effectiveTargets, batchTtlEval.hubTtlBlocked, batchTtlEval.hubTtlReason, batchTtlEval.legacyTargetsWithoutExpiry.length, batchTtlSeconds, cfg, isWide, onChangeBatchStep, onChangeLocalBatchError, onReloadTargetsAndContext, runLegacyPushForCells]);

  const handleRetryBatch = useCallback(() => {
    if (batchRunning || batchSession?.hasUncertain) return;
    onChangeLocalBatchError(null);
    setShowSuccessResults(false);
    try {
      void retryBatchGrantSession(cfg, targets ?? [], runLegacyPushForCells).then(() => {
        void onReloadTargetsAndContext();
      }).catch(e => {
        onChangeLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '重试失败，请稍后再试'));
      });
    } catch (e: any) {
      onChangeLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '重试失败，请稍后再试'));
    }
  }, [batchRunning, batchSession?.hasUncertain, cfg, onChangeLocalBatchError, onReloadTargetsAndContext, runLegacyPushForCells, targets]);

  const handleReconcileBatch = useCallback(() => {
    if (batchRunning) return;
    onChangeLocalBatchError(null);
    void reconcileBatchGrantSession(cfg, { runLegacyPush: runLegacyPushForCells }).then(() => {
      void onReloadTargetsAndContext();
    });
  }, [batchRunning, cfg, onChangeLocalBatchError, onReloadTargetsAndContext, runLegacyPushForCells]);

  const renderTargetItem = useCallback(({ item }: ListRenderItemInfo<VaultDistributeTarget>) => (
    <MemoTargetRow
      target={item}
      checked={selectedTargetSet.has(item.id)}
      disabled={batchRunning}
      onToggle={onToggleBatchTarget}
      styles={styles}
    />
  ), [batchRunning, onToggleBatchTarget, selectedTargetSet, styles]);

  const getTargetItemLayout = useCallback((_: ArrayLike<VaultDistributeTarget> | null | undefined, index: number) => ({
    length: TARGET_ROW_HEIGHT,
    offset: TARGET_ROW_HEIGHT * index,
    index,
  }), []);

  const batchKeyListNode = useMemo(
    () => (
      <View style={{ gap: spacing.md }}>
        {groupSupported ? (
          <View testID="hub-secrets-group-filters" style={styles.pillRow}>
            {[
              { id: ALL_GROUPS_FILTER, label: `全部 (${rows.length})` },
              ...groupMeta.groups.map(g => ({ id: g.name, label: `${g.name} (${g.count})` })),
              ...(groupMeta.ungroupedCount > 0 ? [{ id: UNGROUPED_FILTER, label: `未分组 (${groupMeta.ungroupedCount})` }] : []),
            ].map(chip => {
              const active = activeGroupFilter === chip.id;
              return (
                <Pressable
                  key={chip.id}
                  testID={`hub-secrets-group-chip-${chip.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => onChangeGroupFilter(chip.id)}
                  style={[styles.pill, active ? styles.pillActive : null]}
                >
                  <Text style={active ? styles.pillTextActive : styles.pillText}>{chip.label}</Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {sections.map(sec => {
          const isCollapsed = Boolean(sec.label && collapsedGroups[sec.id]);
          const insideNamedGroup = Boolean(sec.label && !sec.isUngrouped);
          const groupKeys = sec.rows.map(r => r.key);
          const allGroupSelected = groupKeys.length > 0 && groupKeys.every(k => selectedKeySet.has(k));
          return (
            <View key={sec.id} testID={`hub-secrets-section-${sec.id}`} style={{ gap: spacing.xs }}>
              {sec.label ? (
                <View style={styles.groupHeader}>
                  <Pressable
                    testID={`hub-secrets-group-toggle-${sec.id}`}
                    accessibilityRole="button"
                    onPress={() => onToggleGroupCollapsed(sec.id)}
                    style={styles.groupTitleBtn}
                  >
                    <Ionicons
                      name={isCollapsed ? 'chevron-forward' : 'chevron-down'}
                      size={15}
                      color={colors.textSecondary}
                    />
                    <Text style={styles.groupTitle}>{sec.label}</Text>
                    <Text style={styles.groupCount}>· {sec.rows.length} 项</Text>
                  </Pressable>
                  <Pressable
                    testID={`hub-secrets-group-select-all-${sec.id}`}
                    accessibilityRole="button"
                    disabled={batchRunning}
                    onPress={() => onToggleGroupBatchKeys(rows, sec.id)}
                    style={[styles.pill, allGroupSelected ? styles.pillActive : null]}
                  >
                    <Text style={allGroupSelected ? styles.pillTextActive : styles.pillText}>
                      {allGroupSelected ? '取消整组' : '整组全选'}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
              {!isCollapsed ? (
                <View style={{ gap: spacing.xs }}>
                  {sec.rows.map(row => (
                    <MemoBatchKeyRow
                      key={row.key}
                      row={row}
                      checked={selectedKeySet.has(row.key)}
                      disabled={batchRunning}
                      showGroupBadge={groupSupported && !insideNamedGroup}
                      onToggle={onToggleBatchKey}
                      styles={styles}
                    />
                  ))}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    ),
    // 仅随密钥与分组状态变化重建，目标筛选下拉变化时跳过重绘左侧 60 把密钥
    [activeGroupFilter, batchRunning, collapsedGroups, groupMeta, groupSupported, onChangeGroupFilter, onToggleBatchKey, onToggleGroupBatchKeys, onToggleGroupCollapsed, rows, sections, selectedKeySet, styles],
  );

  const renderTargetPickerBlock = () => (
    <View testID="hub-batch-target-picker" style={styles.cardFlex}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm }}>
        <Text style={styles.keyName}>{isWide ? '2. 选择目标节点或机器' : '选择目标节点或机器'}</Text>
        <Text style={styles.muted}>已选 {batchSelectedTargetIds.length} 个</Text>
      </View>

      <TextInput
        testID="hub-batch-target-search"
        value={targetQuery}
        onChangeText={setTargetQuery}
        onFocus={() => setFocusedField('target-search')}
        onBlur={() => setFocusedField(cur => (cur === 'target-search' ? null : cur))}
        placeholder="按节点名或机器名搜索"
        placeholderTextColor={colors.textMuted}
        editable={!batchRunning}
        style={[styles.input, focusedField === 'target-search' ? styles.inputFocused : null, WEB_NO_OUTLINE]}
      />

      {/* 两个安静下拉（机器、部门），不把 30 台机器铺成胶囊 */}
      <View style={{ flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' }}>
        {hostOptions.length > 1 ? (
          <View style={{ flex: 1, minWidth: 130 }}>
            <AppSelect
              testID="hub-batch-filter-host"
              title="按机器筛选"
              value={filterHostId}
              options={hostOptions}
              onChange={setFilterHostId}
              sheet={false}
              disabled={batchRunning}
            />
          </View>
        ) : null}
        {deptOptions.length > 1 ? (
          <View style={{ flex: 1, minWidth: 130 }}>
            <AppSelect
              testID="hub-batch-filter-dept"
              title="按部门筛选"
              value={filterDeptId}
              options={deptOptions}
              onChange={setFilterDeptId}
              sheet={false}
              disabled={batchRunning}
            />
          </View>
        ) : null}
      </View>

      {/* 列表标题行：左侧可见数量 + 筛选外已选提示，右侧「全选当前可见」与「清空」 */}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, flexWrap: 'wrap' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' }}>
          <Text style={styles.meta}>目标列表 ({visibleBatchTargets.length})</Text>
          {offFilterSelectedCount > 0 ? (
            <Text testID="hub-batch-off-filter-count" style={{ color: colors.accent, fontSize: type.caption }}>
              含筛选外 {offFilterSelectedCount} 个已选
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
          <Pressable
            testID="hub-batch-select-visible"
            accessibilityRole="button"
            disabled={batchRunning || visibleBatchTargets.length === 0}
            onPress={() => onChangeBatchSelectedTargetIds(prev => selectVisibleTargets(prev, visibleBatchTargets))}
          >
            <Text style={[styles.link, visibleBatchTargets.length === 0 ? { opacity: 0.4 } : null]}>
              全选当前可见 ({visibleBatchTargets.length})
            </Text>
          </Pressable>
          <Pressable
            testID="hub-batch-clear-targets"
            accessibilityRole="button"
            disabled={batchRunning || batchSelectedTargetIds.length === 0}
            onPress={() => { onChangeBatchSelectedTargetIds([]); onChangeBatchConfirmedLegacyIds([]); }}
          >
            <Text style={[styles.muted, batchSelectedTargetIds.length === 0 ? { opacity: 0.4 } : null]}>清空</Text>
          </Pressable>
        </View>
      </View>

      {targetsError ? (
        <View style={{ gap: 4 }}>
          <Text style={styles.error}>{targetsError}</Text>
          <Pressable onPress={() => void onReloadTargetsAndContext()}>
            <Text style={styles.link}>重新加载节点</Text>
          </Pressable>
        </View>
      ) : targets === null ? (
        <ActivityIndicator size="small" color={colors.accent} />
      ) : visibleBatchTargets.length === 0 ? (
        <Text style={styles.meta}>当前筛选条件下没有可选目标。</Text>
      ) : (
        <FlatList
          testID="hub-batch-target-list"
          data={visibleBatchTargets}
          keyExtractor={item => item.id}
          renderItem={renderTargetItem}
          getItemLayout={getTargetItemLayout}
          initialNumToRender={16}
          maxToRenderPerBatch={16}
          windowSize={5}
          removeClippedSubviews={Platform.OS !== 'web'}
          keyboardShouldPersistTaps="handled"
          style={{ flex: 1, minHeight: 160 }}
        />
      )}

      {hiddenUnsupportedCount > 0 ? (
        <Text testID="hub-secrets-hidden-unsupported" style={styles.muted}>
          已自动隐藏 {hiddenUnsupportedCount} 个暂不支持自动下发密钥的节点
        </Text>
      ) : null}
    </View>
  );

  const renderConfirmAndResultBlock = () => {
    const sortedKeys = [...batchSelectedKeys].sort((a, b) => a.localeCompare(b));
    const shownKeys = showAllConfirmKeys ? sortedKeys : sortedKeys.slice(0, MAX_SHOWN_CONFIRM_ITEMS);
    const moreKeysCount = Math.max(0, sortedKeys.length - shownKeys.length);

    const shownTargets = showAllConfirmTargets ? chosenBatchTargets : chosenBatchTargets.slice(0, MAX_SHOWN_CONFIRM_ITEMS);
    const moreTargetsCount = Math.max(0, chosenBatchTargets.length - shownTargets.length);

    const activeOutcome = batchSession?.outcome ?? null;
    const isResultFlex = Boolean(activeOutcome) && !batchRunning;
    const displayError = localBatchError || batchSession?.error || null;
    const progress = batchSession?.phase === 'running' ? batchSession.progress : null;
    const progressRatio = progress && progress.total > 0
      ? Math.max(0.15, Math.min(1, progress.completed / progress.total))
      : 0.35;
    const uncertainCount = activeOutcome
      ? activeOutcome.results.filter(r => r.reconciled === 'uncertain' || r.error === 'reconcile_uncertain').length
      : 0;

    return (
      <View testID="hub-batch-confirm-panel" style={isResultFlex ? styles.cardFlex : styles.card}>
        <Text style={styles.keyName}>{isWide ? '3. 确认授权' : '确认授权'}</Text>

        {/* 进行中分段进度视图（切页/返回不中断） */}
        {batchRunning ? (
          <View testID="hub-batch-progress" style={{ gap: spacing.sm }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={styles.keyName}>
                {progress?.stage === 'reconciling' ? '正在核对结果…' : '正在批量授权…'}
              </Text>
            </View>
            <View style={styles.stepBar}>
              {(progress?.stage === 'reconciling'
                ? ([
                  { id: 'submitting', label: '1 提交服务端' },
                  { id: 'reconciling', label: '2 核对状态' },
                ] as const)
                : ([
                  { id: 'submitting', label: '1 提交服务端' },
                  { id: 'fallback', label: '2 兼容逐条' },
                  { id: 'legacy_push', label: '3 旧版同步' },
                ] as const)).map(st => {
                const active = progress?.stage === st.id;
                return (
                  <View key={st.id} style={[styles.stepItem, active ? styles.stepItemActive : null]}>
                    <Text style={{ fontSize: 11, color: active ? colors.accent : colors.textMuted, fontWeight: active ? weight.strong : weight.regular }}>
                      {st.label}
                    </Text>
                  </View>
                );
              })}
            </View>
            <View style={styles.progressTrack}>
              <View style={[styles.progressFill, { width: `${Math.round(progressRatio * 100)}%` }]} />
            </View>
            <Text style={styles.meta}>{progress?.label ?? '正在向服务端写入授权记录…'}</Text>
            <Text style={styles.muted}>切去别的页面不会中断本次授权，回来即可查看结果。</Text>
          </View>
        ) : null}

        {/* 预演明细：列出全部密钥名 + 契约说明 + 目标名（超过 8 个折叠） */}
        {!batchRunning && !activeOutcome ? (
          <>
            {allGrantsState === 'error' ? (
              <View testID="hub-batch-grants-error" style={styles.driftBox}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm }}>
                  <Text style={{ flex: 1, color: colors.failed, fontSize: type.small, fontWeight: weight.strong }}>
                    读不到现有授权，请重试
                  </Text>
                  <Pressable testID="hub-batch-grants-retry" onPress={() => void onReloadTargetsAndContext()}>
                    <Text style={styles.link}>重新读取</Text>
                  </Pressable>
                </View>
                <Text style={styles.meta}>
                  在确认现有授权状态前，暂不能提交批量授权，以免误判已有授权或覆盖原设置。
                </Text>
              </View>
            ) : allGrantsState === 'loading' ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={styles.muted}>正在读取现有授权以计算变更…</Text>
              </View>
            ) : null}

            {sortedKeys.length > 0 ? (
              <View testID="hub-batch-confirm-keys" style={{ gap: spacing.xs }}>
                <Text style={styles.meta}>本次授权密钥（共 {sortedKeys.length} 把）：</Text>
                <View style={styles.pillRow}>
                  {shownKeys.map(k => (
                    <View key={k} style={styles.subtleBadge}>
                      <Text style={styles.subtleBadgeText}>{k}</Text>
                    </View>
                  ))}
                  {moreKeysCount > 0 ? (
                    <Pressable testID="hub-batch-expand-keys" onPress={() => setShowAllConfirmKeys(true)}>
                      <Text style={styles.link}>展开其余 {moreKeysCount} 把</Text>
                    </Pressable>
                  ) : sortedKeys.length > MAX_SHOWN_CONFIRM_ITEMS ? (
                    <Pressable onPress={() => setShowAllConfirmKeys(false)}>
                      <Text style={styles.link}>收起</Text>
                    </Pressable>
                  ) : null}
                </View>
                <Text testID="hub-batch-future-group-note" style={styles.muted}>
                  以后加进组里的密钥不会自动授权。
                </Text>
              </View>
            ) : null}

            {chosenBatchTargets.length > 0 ? (
              <View testID="hub-batch-confirm-targets" style={{ gap: spacing.xs }}>
                <Text style={styles.meta}>授权目标（共 {chosenBatchTargets.length} 个）：</Text>
                <View style={styles.pillRow}>
                  {shownTargets.map(tgt => (
                    <View key={tgt.id} style={styles.subtleBadge}>
                      <Text style={styles.subtleBadgeText}>
                        {tgt.alias}{tgt.kind === 'daemon' ? '（整台机器）' : ''}
                      </Text>
                    </View>
                  ))}
                  {moreTargetsCount > 0 ? (
                    <Pressable testID="hub-batch-expand-targets" onPress={() => setShowAllConfirmTargets(true)}>
                      <Text style={styles.link}>展开其余 {moreTargetsCount} 个</Text>
                    </Pressable>
                  ) : chosenBatchTargets.length > MAX_SHOWN_CONFIRM_ITEMS ? (
                    <Pressable onPress={() => setShowAllConfirmTargets(false)}>
                      <Text style={styles.link}>收起</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ) : null}

            <View style={{ gap: spacing.xs }}>
              <Text style={styles.meta}>授权有效期（仅对本次新增项生效，已有授权保持原有效期）：</Text>
              <View style={styles.ttlRow}>
                {GRANT_TTL_PRESETS.map(p => {
                  const active = batchTtlSeconds === p.seconds;
                  const chipDisabled = allGrantsState === 'unsupported' && p.seconds !== null;
                  return (
                    <Pressable
                      key={p.label}
                      testID={`hub-batch-ttl-${p.seconds ?? 'forever'}`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: chipDisabled, selected: active }}
                      disabled={chipDisabled}
                      onPress={() => {
                        setBatchTtlSeconds(p.seconds);
                        onChangeBatchConfirmedLegacyIds([]);
                      }}
                      style={[styles.ttlChip, active ? styles.ttlChipActive : null, chipDisabled ? { opacity: 0.45 } : null]}
                    >
                      <Text style={{ fontSize: type.small, lineHeight: 18, includeFontPadding: false, color: active ? colors.onAccent : colors.text, fontWeight: active ? weight.strong : weight.regular }}>
                        {p.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {allGrantsState === 'unsupported' ? (
                <Text testID="hub-batch-ttl-unsupported" style={{ color: colors.blocked, fontSize: 12 }}>
                  {HUB_TTL_UNSUPPORTED_MESSAGE}
                </Text>
              ) : null}
              {batchTtlEval.legacyTargetsWithoutExpiry.length > 0 ? (
                <View testID="hub-batch-legacy-no-expiry" style={styles.driftBox}>
                  <Text style={{ color: colors.blocked, fontSize: type.small, fontWeight: weight.strong }}>
                    {LEGACY_TARGETS_NO_EXPIRY_HEADING}
                  </Text>
                  <Text style={styles.meta}>
                    以下目标不支持按所选有效期自动收回，授权后会一直有效，请决定是否仍要授权（默认不勾）：
                  </Text>
                  {batchTtlEval.legacyTargetsWithoutExpiry.map(lt => {
                    const checked = batchConfirmedLegacyIds.includes(lt.id);
                    return (
                      <Pressable
                        key={lt.id}
                        testID={`hub-batch-legacy-confirm-${lt.id}`}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked }}
                        onPress={() => onChangeBatchConfirmedLegacyIds(prev => prev.includes(lt.id) ? prev.filter(x => x !== lt.id) : [...prev, lt.id])}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 2 }}
                      >
                        <Text style={{ color: colors.text, fontSize: type.small }}>
                          {checked ? '☑' : '☐'} {lt.alias}{lt.kind === 'daemon' ? '（整台机器）' : ''}（将永久生效）
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>

            {allGrantsState === 'error' || allGrantsState === 'loading' ? null : batchTtlEval.hubTtlBlocked ? (
              <View testID="hub-batch-ttl-blocked" style={styles.driftBox}>
                <Text style={{ color: colors.failed, fontSize: type.small, fontWeight: weight.strong }}>
                  {batchTtlEval.hubTtlReason}
                </Text>
              </View>
            ) : batchPreview.total > 0 ? (
              <View style={styles.summaryBox}>
                <Text testID="hub-batch-preview-summary" style={{ color: colors.text, fontSize: type.body, fontWeight: weight.strong, lineHeight: 22 }}>
                  {allGrantsState === 'unsupported'
                    ? `即将以旧版兼容模式向 ${batchTtlEval.effectiveTargets.length} 个目标下发 ${batchSelectedKeys.length} 把密钥（共 ${batchPreview.total} 项）`
                    : formatBatchConfirmSummary(batchPreview)}
                </Text>

                {batchPreview.childOverrides.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Pressable testID="hub-batch-overrides-toggle" onPress={() => setShowChildOverrides(v => !v)}>
                      <Text style={styles.link}>
                        {showChildOverrides ? '收起这些节点' : `查看这 ${batchPreview.childOverrides.length} 台节点`}
                      </Text>
                    </Pressable>
                    {showChildOverrides ? batchPreview.childOverrides.map(ov => (
                      <Text key={ov.nodeId} style={styles.meta}>
                        · {ov.alias}（已单独设置：{ov.keys.join('、')}）
                      </Text>
                    )) : null}
                  </View>
                ) : null}

                {batchPreview.conflictDetails.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Pressable testID="hub-batch-conflicts-toggle" onPress={() => setShowPreviewConflicts(v => !v)}>
                      <Text style={styles.link}>
                        {showPreviewConflicts ? '收起冲突详情' : `查看 ${batchPreview.conflictDetails.length} 项冲突原因`}
                      </Text>
                    </Pressable>
                    {showPreviewConflicts ? batchPreview.conflictDetails.slice(0, 10).map((c, idx) => (
                      <Text key={`${c.vaultKey}-${c.targetAlias}-${idx}`} style={styles.meta}>
                        · {c.targetAlias} 上的 {c.vaultKey} {c.fromHost ? '已由所属机器授权为' : '已授权为'}「{c.conflictVaultKey}」，本次将自动跳过
                      </Text>
                    )) : null}
                  </View>
                ) : null}
              </View>
            ) : (
              <Text style={styles.muted}>请先选择至少 1 把密钥和 1 个目标。</Text>
            )}
          </>
        ) : null}

        {batchLimitError ? (
          <Text testID="hub-batch-limit-error" style={styles.error}>{batchLimitError}</Text>
        ) : null}
        {displayError && !(batchSession?.hasUncertain && activeOutcome) ? (
          <Text testID="hub-batch-error" style={styles.error}>{displayError}</Text>
        ) : null}

        {/* 漂移提示：算完数字后他人改动授权，以服务端实际结果为准 */}
        {batchSession?.driftFromPreview ? (
          <View testID="hub-batch-drift-notice" style={styles.driftBox}>
            <Text style={{ color: colors.blocked, fontSize: type.small, fontWeight: weight.strong }}>
              和刚才算的不一样
            </Text>
            <Text style={styles.meta}>
              期间可能有其他人修改过授权，以下结果以服务端实际写入为准。
            </Text>
          </View>
        ) : null}

        {/* 执行结果面板（支持 500 部分结果 + 5 类明细 + 仅重试失败/没来得及做） */}
        {activeOutcome ? (
          <View testID="hub-batch-results" style={{ flex: isResultFlex ? 1 : undefined, minHeight: 0, gap: spacing.sm }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: spacing.xs }}>
              <Text style={styles.keyName}>执行结果</Text>
              <Text style={styles.muted}>
                {batchSession?.hasUncertain
                  ? `有 ${uncertainCount} 项暂未确认，需先重新核对`
                  : activeOutcome.usedFallback
                    ? '已通过旧版兼容模式逐条完成'
                    : `已通知 ${activeOutcome.notifiedCount} 个在线目标`}
              </Text>
            </View>

            {batchSession?.hasUncertain ? (
              <View testID="hub-batch-uncertain-notice" style={styles.driftBox}>
                <Text style={{ color: colors.blocked, fontSize: type.small, fontWeight: weight.strong }}>
                  有 {uncertainCount} 项还不确定是否生效
                </Text>
                <Text style={styles.meta}>
                  {batchSession.reconcileReadyAt && batchSession.reconcileReadyAt > Date.now()
                    ? `服务端批量写入最长约 20 秒，请约 ${Math.max(1, Math.ceil((batchSession.reconcileReadyAt - Date.now()) / 1000))} 秒后再点击下方「重新核对」确认未生效项。`
                    : '请联网后点击下方「重新核对」，确认服务端状态前不可盲目重试。'}
                </Text>
              </View>
            ) : null}

            {(() => {
              const unknownLegacyRows = activeOutcome.results.filter(r => r.reconcileLegacyUnknown === true);
              if (unknownLegacyRows.length === 0) return null;
              const labels = [...new Set(unknownLegacyRows.map(r => targetLabelBySig[`${r.target_type}:${r.target_id}`] ?? r.target_id))];
              return (
                <View testID="hub-batch-legacy-unknown-notice" style={styles.driftBox}>
                  <Text style={{ color: colors.blocked, fontSize: type.small, fontWeight: weight.strong }}>
                    以下目标暂无法判断是否为旧版节点，请核对是否已自动同步
                  </Text>
                  <Text style={styles.meta}>
                    {labels.join('、')}（服务端已记录授权；若是旧版节点，请进对应节点详情页手动推送一次）
                  </Text>
                </View>
              );
            })()}

            <View style={styles.metricRow}>
              <View style={styles.metricTile}>
                <Text style={[styles.metricValue, { color: colors.running }]}>{activeOutcome.summary.created}</Text>
                <Text style={styles.metricLabel}>新增</Text>
              </View>
              <View style={styles.metricTile}>
                <Text style={styles.metricValue}>{activeOutcome.summary.unchanged}</Text>
                <Text style={styles.metricLabel}>已有不变</Text>
              </View>
              <View style={styles.metricTile}>
                <Text style={[styles.metricValue, { color: activeOutcome.summary.conflicts > 0 ? colors.blocked : colors.text }]}>
                  {activeOutcome.summary.conflicts}
                </Text>
                <Text style={styles.metricLabel}>冲突跳过</Text>
              </View>
              <View style={styles.metricTile}>
                <Text style={[styles.metricValue, { color: Math.max(0, activeOutcome.summary.failed - uncertainCount) > 0 ? colors.failed : colors.text }]}>
                  {Math.max(0, activeOutcome.summary.failed - uncertainCount)}
                </Text>
                <Text style={styles.metricLabel}>失败</Text>
              </View>
              {uncertainCount > 0 ? (
                <View style={styles.metricTile}>
                  <Text style={[styles.metricValue, { color: colors.blocked }]}>
                    {uncertainCount}
                  </Text>
                  <Text style={styles.metricLabel}>待核对</Text>
                </View>
              ) : (
                <View style={styles.metricTile}>
                  <Text style={[styles.metricValue, { color: activeOutcome.summary.not_attempted > 0 ? colors.blocked : colors.text }]}>
                    {activeOutcome.summary.not_attempted}
                  </Text>
                  <Text style={styles.metricLabel}>没来得及做</Text>
                </View>
              )}
            </View>

            {(activeOutcome.summary.applied ?? 0) > 0 ? (
              <Text style={styles.muted}>
                另有 {activeOutcome.summary.applied} 项已核对确认生效（无提交前记录，未计入新增）。
              </Text>
            ) : null}
            {activeOutcome.legacyProgress ? (
              <Text style={styles.meta}>{activeOutcome.legacyProgress}</Text>
            ) : null}

            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' }}>
              {batchSession?.hasUncertain ? (
                <Pressable
                  testID="hub-batch-reconcile"
                  accessibilityRole="button"
                  disabled={batchRunning}
                  onPress={handleReconcileBatch}
                  style={styles.primaryBtn}
                >
                  <Text style={styles.primaryBtnText}>重新核对</Text>
                </Pressable>
              ) : retryableInfo && retryableInfo.count > 0 ? (
                <>
                  <Pressable
                    testID="hub-batch-retry"
                    accessibilityRole="button"
                    disabled={batchRunning}
                    onPress={handleRetryBatch}
                    style={styles.primaryBtn}
                  >
                    <Text style={styles.primaryBtnText}>
                      {retryableInfo.notAttemptedOnly
                        ? `重试没来得及做的 ${retryableInfo.count} 项`
                        : `重试失败的 ${retryableInfo.count} 项`}
                    </Text>
                  </Pressable>
                  <Text testID="hub-batch-retry-ttl" style={styles.muted}>
                    沿用原有效期：{formatTtlLabel(batchSession?.ttlSeconds)}
                  </Text>
                </>
              ) : null}
              <Pressable
                testID="hub-batch-done-reset"
                accessibilityRole="button"
                disabled={batchRunning}
                onPress={() => clearBatchGrantSession(cfg)}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>继续选择</Text>
              </Pressable>
            </View>

            <View style={{ flex: isResultFlex ? 1 : undefined, minHeight: 0, gap: 6, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: spacing.sm }}>
              {partitionedResults.successRows.length > 0 ? (
                <Pressable
                  testID="hub-batch-success-toggle"
                  accessibilityRole="button"
                  onPress={() => setShowSuccessResults(v => !v)}
                  style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 4 }}
                >
                  <Text style={{ color: colors.running, fontSize: type.small, fontWeight: weight.strong }}>
                    成功 {partitionedResults.successRows.length} 项（{showSuccessResults ? '收起' : '展开'}）
                  </Text>
                  <Ionicons name={showSuccessResults ? 'chevron-up' : 'chevron-down'} size={16} color={colors.textMuted} />
                </Pressable>
              ) : null}
              {displayedResultRows.length > 0 ? (
                <FlatList
                  testID="hub-batch-results-list"
                  data={displayedResultRows}
                  keyExtractor={(item, idx) => `${item.vault_key}-${item.target_type}-${item.target_id}-${idx}`}
                  renderItem={renderResultItem}
                  initialNumToRender={16}
                  maxToRenderPerBatch={16}
                  windowSize={5}
                  removeClippedSubviews={Platform.OS !== 'web'}
                  style={isResultFlex ? { flex: 1, minHeight: 140 } : { maxHeight: 340 }}
                />
              ) : null}
            </View>
          </View>
        ) : null}
      </View>
    );
  };

  // 底部固定条（始终在视口底部可见，列表自己滚动）
  const renderBottomBar = () => {
    const showResultState = Boolean(batchSession?.outcome) && !batchRunning;
    if (showResultState) {
      const uncertainBottomCount = batchSession?.outcome?.results.filter(
        r => r.reconciled === 'uncertain' || r.error === 'reconcile_uncertain',
      ).length ?? 0;
      return (
        <View testID="hub-batch-bottom-bar" style={styles.bottomBar}>
          <Text testID="hub-batch-bottom-summary" style={styles.bottomSummary}>
            {batchSession?.hasUncertain
              ? `有 ${uncertainBottomCount} 项结果还不确定，请先点「重新核对」`
              : `本次新增 ${batchSession?.outcome?.summary.created ?? 0} 项${
                (batchSession?.outcome?.summary.failed ?? 0) + (batchSession?.outcome?.summary.not_attempted ?? 0) > 0
                  ? `，待重试 ${(batchSession?.outcome?.summary.failed ?? 0) + (batchSession?.outcome?.summary.not_attempted ?? 0)} 项`
                  : ''
              }`}
          </Text>
          <View style={styles.bottomActions}>
            <Pressable testID="hub-batch-exit-done" onPress={onExitBatchMode} style={styles.secondaryBtn}>
              <Text style={styles.secondaryBtnText}>完成</Text>
            </Pressable>
          </View>
        </View>
      );
    }

    if (!isWide && batchStep === 1) {
      return (
        <View testID="hub-batch-bottom-bar" style={styles.bottomBar}>
          <Text style={styles.bottomSummary}>已选 {batchSelectedKeys.length} 把密钥</Text>
          <View style={styles.bottomActions}>
            <Pressable
              testID="hub-batch-next-to-targets"
              accessibilityRole="button"
              disabled={batchSelectedKeys.length === 0 || batchRunning}
              onPress={() => onChangeBatchStep(2)}
              style={[styles.primaryBtn, { opacity: batchSelectedKeys.length === 0 || batchRunning ? 0.45 : 1 }]}
            >
              <Text style={styles.primaryBtnText}>下一步：选目标</Text>
            </Pressable>
          </View>
        </View>
      );
    }

    if (!isWide && batchStep === 2) {
      return (
        <View testID="hub-batch-bottom-bar" style={styles.bottomBar}>
          <Text style={styles.bottomSummary}>
            已选 {batchSelectedKeys.length} 把 × {chosenBatchTargets.length} 个
          </Text>
          <View style={styles.bottomActions}>
            <Pressable testID="hub-batch-back-to-keys" onPress={() => onChangeBatchStep(1)} style={styles.secondaryBtn}>
              <Text style={styles.secondaryBtnText}>上一步</Text>
            </Pressable>
            <Pressable
              testID="hub-batch-next-to-confirm"
              accessibilityRole="button"
              disabled={chosenBatchTargets.length === 0 || batchRunning}
              onPress={() => onChangeBatchStep(3)}
              style={[styles.primaryBtn, { opacity: chosenBatchTargets.length === 0 || batchRunning ? 0.45 : 1 }]}
            >
              <Text style={styles.primaryBtnText}>下一步：确认</Text>
            </Pressable>
          </View>
        </View>
      );
    }

    // 宽屏或手机第 3 步：底部固定确认提交条
    const grantsBlocked = allGrantsState === 'error' || allGrantsState === 'loading';
    const legacyUnconfirmedOnly = chosenBatchTargets.length > 0 && batchTtlEval.effectiveTargets.length === 0 && !batchTtlEval.hubTtlBlocked;
    const nothingToCreate = allGrantsState === 'ready' && batchPreview.total > 0 && batchPreview.toCreate === 0;
    const submitDisabled = batchRunning || grantsBlocked || batchTtlEval.hubTtlBlocked || legacyUnconfirmedOnly || batchPreview.total === 0 || nothingToCreate || Boolean(batchLimitError);
    const leftText = batchRunning
      ? (batchSession?.progress?.stage === 'reconciling' ? '正在核对结果…' : '授权进行中…')
      : allGrantsState === 'error'
        ? '读不到现有授权，请重试'
        : allGrantsState === 'loading'
          ? '正在读取现有授权…'
          : batchTtlEval.hubTtlBlocked
            ? HUB_TTL_UNSUPPORTED_MESSAGE
            : legacyUnconfirmedOnly
              ? '所选目标均不支持自动到期，请先勾选确认或改选「永久」'
              : batchPreview.total === 0
                ? `已选 ${batchSelectedKeys.length} 把 × ${batchTtlEval.effectiveTargets.length} 个`
                : nothingToCreate
                  ? formatBatchDisabledSubmitLabel(batchPreview)
                  : allGrantsState === 'unsupported'
                    ? `已选 ${batchSelectedKeys.length} 把 × ${batchTtlEval.effectiveTargets.length} 个（兼容模式）`
                    : `已选 ${batchSelectedKeys.length} 把 × ${batchTtlEval.effectiveTargets.length} 个，新增 ${batchPreview.toCreate} 项`;
    const btnText = batchRunning
      ? '授权中…'
      : allGrantsState === 'error'
        ? '读不到现有授权'
        : allGrantsState === 'loading'
          ? '读取中…'
          : batchTtlEval.hubTtlBlocked
            ? '此 Hub 不支持有效期'
            : legacyUnconfirmedOnly
              ? '请先确认是否继续永久授权'
              : allGrantsState === 'unsupported' && batchPreview.total > 0
                ? `确认授权（${batchPreview.total} 项）`
                : batchPreview.toCreate > 0
                  ? `确认授权（新增 ${batchPreview.toCreate} 项）`
                  : formatBatchDisabledSubmitLabel(batchPreview);

    return (
      <View testID="hub-batch-bottom-bar" style={styles.bottomBar}>
        <Text testID="hub-batch-bottom-summary" style={styles.bottomSummary}>{leftText}</Text>
        <View style={styles.bottomActions}>
          {!isWide && !batchRunning ? (
            <Pressable testID="hub-batch-back-to-targets" onPress={() => onChangeBatchStep(2)} style={styles.secondaryBtn}>
              <Text style={styles.secondaryBtnText}>上一步</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="hub-batch-submit"
            accessibilityRole="button"
            accessibilityState={{ disabled: submitDisabled }}
            disabled={submitDisabled}
            onPress={() => runBatchGrant()}
            style={[styles.primaryBtn, { opacity: submitDisabled ? 0.45 : 1 }]}
          >
            {batchRunning ? (
              <ActivityIndicator size="small" color={colors.onAccent} />
            ) : (
              <Text style={styles.primaryBtnText}>{btnText}</Text>
            )}
          </Pressable>
        </View>
      </View>
    );
  };

  return (
    <>
      {isWide ? (
        /* 批量宽屏（paneWidth >= 820）：左右双栏各自滚动，底部固定操作条始终在屏内 */
        <View style={styles.batchBody}>
          <View style={styles.splitLayout}>
            <View style={styles.splitLeft}>
              <View style={styles.cardFlex}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.xs }}>
                  <Text style={styles.keyName}>1. 选择要授权的密钥</Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                    <Text style={{ color: colors.accent, fontSize: type.small, fontWeight: weight.strong }}>
                      已选 {batchSelectedKeys.length} 把
                    </Text>
                    {batchSelectedKeys.length > 0 && !batchRunning ? (
                      <Pressable testID="hub-batch-clear-keys" onPress={() => onChangeBatchSelectedKeys([])}>
                        <Text style={styles.muted}>清空</Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
                <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={{ paddingBottom: spacing.md }}>
                  {batchKeyListNode}
                </ScrollView>
              </View>
            </View>

            <View style={styles.splitRight}>
              {batchSession?.outcome && !batchRunning ? (
                <View style={{ flex: 1, minHeight: 0 }}>
                  {renderConfirmAndResultBlock()}
                </View>
              ) : batchRunning ? (
                <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: spacing.md }}>
                  {renderConfirmAndResultBlock()}
                </ScrollView>
              ) : (
                <>
                  <View style={{ flex: winHeight <= 800 ? 0.90 : 1.62, minHeight: winHeight <= 800 ? 185 : 360 }}>
                    {renderTargetPickerBlock()}
                  </View>
                  <ScrollView style={{ flex: winHeight <= 800 ? 1.10 : 0.72, minHeight: winHeight <= 800 ? 220 : 165 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: spacing.md }}>
                    {renderConfirmAndResultBlock()}
                  </ScrollView>
                </>
              )}
            </View>
          </View>
        </View>
      ) : (
        /* 批量窄屏（手机 390 / 桌面 1024 带侧栏）：三步向导 + 底部固定操作条 */
        <View style={styles.batchBody}>
          <View testID="hub-batch-step-bar" style={styles.stepBar}>
            {([
              { step: 1 as const, label: `1 选密钥 (${batchSelectedKeys.length})` },
              { step: 2 as const, label: `2 选目标 (${chosenBatchTargets.length})` },
              { step: 3 as const, label: '3 确认授权' },
            ]).map(item => {
              const active = batchStep === item.step;
              return (
                <Pressable
                  key={item.step}
                  testID={`hub-batch-step-${item.step}`}
                  accessibilityRole="button"
                  disabled={batchRunning}
                  onPress={() => onChangeBatchStep(item.step)}
                  style={[styles.stepItem, active ? styles.stepItemActive : null]}
                >
                  <Text style={{ fontSize: 12, lineHeight: 16, includeFontPadding: false, color: active ? colors.accent : colors.textSecondary, fontWeight: active ? weight.strong : weight.regular }}>
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {batchStep === 1 ? (
            <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={{ paddingBottom: spacing.md }}>
              {batchKeyListNode}
            </ScrollView>
          ) : null}

          {batchStep === 2 ? (
            <View style={{ flex: 1, minHeight: 0, paddingBottom: spacing.sm }}>
              {renderTargetPickerBlock()}
            </View>
          ) : null}

          {batchStep === 3 ? (
            batchSession?.outcome && !batchRunning ? (
              <View style={{ flex: 1, minHeight: 0, paddingBottom: spacing.sm }}>
                {renderConfirmAndResultBlock()}
              </View>
            ) : (
              <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={{ paddingBottom: spacing.md }}>
                {renderConfirmAndResultBlock()}
              </ScrollView>
            )
          ) : null}
        </View>
      )}

      {renderBottomBar()}
    </>
  );
}
