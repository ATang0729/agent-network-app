// ANet Hub 服务器管理 → 环境变量/密钥（#1479 / #909 + Phase 1/2 声明式授权 + #5924 分组筛选与批量授权）。
//
// 安全边界：
//   · 这一页只展示键名、授权状态与元数据，值永远不会显示；新增 / 替换 / 删除密钥值在「Hub 令牌 · API 密钥库」。
//   · 渐进双轨兼容：老 Hub 缺 group_name 字段时自动隐藏分组筛选；批量接口仅 404+not_found 时自动切换兼容模式逐条授权。
//   · 持久化批量任务会话：提交后切页或返回不中断，回来可直接看到进行中进度或已完成结果；连点自动防重；
//     若预演后他人改动过授权，以 Hub 返回为准并提示「和刚才算的不一样」。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
} from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import { PANE_BACK_TEST_ID } from './pane-header';
import AppSelect, { type AppSelectOption } from './AppSelect';
import { useTranslation } from './i18n-react';
import './i18n-chat';
import './i18n-hub-token-management';
import {
  createSecretGrantsApi,
  fetchHubNodes,
  fetchHubSecrets,
  fetchSecretAuditLogs,
  fetchSecretGrants,
  friendlyNetworkErrorText,
  revokeSecretGrantApi,
  updateSecretDeliveryModeApi,
  type BatchSecretGrantCellResult,
  type HubConfig,
  type HubSecretKey,
  type HubSecretsResult,
  type SecretAuditEntry,
  type SecretDeliveryMode,
  type SecretGrantRecord,
} from './api';
import { fetchOrg } from './org-api';
import type { Department } from './org-model';
import { hubSecretUpdatedAt, hubSecretsView } from './hub-secrets';
import { currentNetworkRow } from './user-admin';
import { fetchAuthMe } from './user-admin-api';
import { scopedSecrets } from './scoped-secrets-api';
import { validSecretKey } from './scoped-secrets';
import {
  auditActionLabel,
  countUnsupportedVaultNodes,
  deliveryModeLabel,
  distributeVaultKeyBatch,
  GRANT_TTL_PRESETS,
  grantSyncStateLabel,
  vaultActivationLabel,
  vaultTargetsFromHubNodes,
  type VaultDistributeItemResult,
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
  expandGroupToKeys,
  extractRetryableBatchCells,
  extractSecretGroups,
  filterVaultTargets,
  formatBatchConfirmSummary,
  formatBatchDisabledSubmitLabel,
  formatTtlLabel,
  groupSecretRows,
  partitionAndSortBatchResults,
  previewBatchSecretGrants,
  selectVisibleTargets,
} from './secret-group-batch';
import {
  BatchGrantBusyError,
  batchGrantScopeKeyOf,
  clearBatchGrantSession,
  createLegacyPushRunner,
  getBatchGrantSession,
  reconcileBatchGrantSession,
  retryBatchGrantSession,
  shouldStopBatchScopeOnConfigChange,
  startBatchGrantJob,
  stopBatchGrantScope,
  subscribeBatchGrantSession,
  type BatchGrantSessionState,
} from './secret-batch-session';
import { colors, onThemeChange, radius, spacing, type, weight } from './theme';

const TARGET_ROW_HEIGHT = 48;
const MAX_SHOWN_CONFIRM_ITEMS = 8;
const WEB_NO_OUTLINE = Platform.OS === 'web' ? ({ outlineStyle: 'none' } as any) : null;

const makeStyles = () => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  header: {
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    gap: spacing.xs,
    backgroundColor: colors.bg,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  title: { color: colors.text, fontSize: type.title, fontWeight: weight.strong, flex: 1, minWidth: 0, lineHeight: 24 },
  hint: { color: colors.textSecondary, fontSize: type.small, lineHeight: 19 },
  scroll: { flex: 1 },
  scrollInner: { padding: spacing.xl, gap: spacing.md },
  batchBody: { flex: 1, minHeight: 0, paddingHorizontal: spacing.xl, paddingTop: spacing.md, gap: spacing.md },
  splitLayout: { flex: 1, minHeight: 0, flexDirection: 'row', gap: spacing.lg },
  splitLeft: { flex: 1, minWidth: 0, minHeight: 0 },
  splitRight: { flex: 1, minWidth: 0, minHeight: 0, gap: spacing.md },
  card: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.card,
    padding: spacing.lg,
    gap: spacing.md,
  },
  cardFlex: {
    flex: 1,
    minHeight: 0,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.card,
    padding: spacing.md,
    gap: spacing.sm,
  },
  rowCard: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.control,
    backgroundColor: colors.card,
    overflow: 'hidden',
  },
  rowCardSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 9,
  },
  rowMain: { flex: 1, minWidth: 0, gap: 2 },
  keyName: { color: colors.text, fontSize: type.body, fontWeight: weight.strong, lineHeight: 20 },
  meta: { color: colors.textSecondary, fontSize: type.small, lineHeight: 18 },
  muted: { color: colors.textMuted, fontSize: type.small, lineHeight: 18 },
  error: { color: colors.failed, fontSize: type.small, lineHeight: 18 },
  link: { color: colors.accent, fontSize: type.small, fontWeight: weight.strong, lineHeight: 18 },
  dangerLink: { color: colors.blocked, fontSize: type.small, fontWeight: weight.strong, lineHeight: 18 },
  entry: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.control,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
    backgroundColor: colors.card,
  },
  entryTitle: { color: colors.accent, fontSize: type.body, fontWeight: weight.strong, lineHeight: 20 },
  entryHint: { color: colors.textSecondary, fontSize: type.small, lineHeight: 18 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, alignItems: 'center' },
  pill: {
    minHeight: 30,
    paddingHorizontal: 11,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pillActive: {
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  pillText: {
    fontSize: type.small,
    lineHeight: 18,
    color: colors.textSecondary,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  pillTextActive: {
    fontSize: type.small,
    lineHeight: 18,
    color: colors.accent,
    fontWeight: weight.strong,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: 2,
    paddingHorizontal: 2,
  },
  groupTitleBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 },
  groupTitle: { color: colors.text, fontSize: type.small, fontWeight: weight.strong, lineHeight: 18 },
  groupCount: { color: colors.textMuted, fontSize: type.caption, lineHeight: 16 },
  badge: {
    minHeight: 20,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.tonalBg,
    justifyContent: 'center',
    alignItems: 'center',
  },
  badgeText: {
    color: colors.accent,
    fontSize: 11,
    lineHeight: 15,
    fontWeight: weight.strong,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  subtleBadge: {
    minHeight: 20,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.subtleFill,
    justifyContent: 'center',
    alignItems: 'center',
  },
  subtleBadgeText: {
    color: colors.textSecondary,
    fontSize: 11,
    lineHeight: 15,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  drawer: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
    backgroundColor: colors.bg,
  },
  sectionBox: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: spacing.xs,
    backgroundColor: colors.card,
  },
  grantRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: 4,
  },
  targetRow: {
    height: TARGET_ROW_HEIGHT - 5,
    marginBottom: 5,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.card,
  },
  resultRow: {
    minHeight: 50,
    paddingVertical: 8,
    gap: 4,
    borderBottomWidth: 0.5,
    borderBottomColor: colors.border,
  },
  targetRowSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  ttlRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, alignItems: 'center' },
  ttlChip: {
    minHeight: 30,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    justifyContent: 'center',
    alignItems: 'center',
  },
  ttlChipActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    color: colors.text,
    backgroundColor: colors.inputBg,
    fontSize: type.body,
    lineHeight: 20,
  },
  inputFocused: {
    borderColor: colors.accent,
  },
  primaryBtn: {
    minHeight: 36,
    paddingHorizontal: spacing.lg,
    paddingVertical: 8,
    borderRadius: radius.control,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: {
    color: colors.onAccent,
    fontSize: type.small,
    lineHeight: 18,
    fontWeight: weight.strong,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  secondaryBtn: {
    minHeight: 36,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: {
    color: colors.text,
    fontSize: type.small,
    lineHeight: 18,
    fontWeight: weight.strong,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  stepBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: 4,
    borderRadius: radius.control,
    backgroundColor: colors.subtleFill,
  },
  stepItem: {
    flex: 1,
    minHeight: 30,
    paddingVertical: 5,
    paddingHorizontal: 6,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepItemActive: {
    backgroundColor: colors.card,
  },
  summaryBox: {
    borderRadius: radius.md,
    padding: spacing.md,
    backgroundColor: colors.subtleFill,
    gap: spacing.xs,
  },
  driftBox: {
    borderRadius: radius.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.blocked,
    backgroundColor: colors.card,
    gap: 4,
  },
  progressTrack: {
    height: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.subtleFill,
    overflow: 'hidden',
  },
  progressFill: {
    height: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
  },
  metricRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  metricTile: {
    minWidth: 64,
    flex: 1,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.subtleFill,
    alignItems: 'center',
    gap: 2,
  },
  metricValue: { fontSize: type.title, fontWeight: weight.strong, color: colors.text, lineHeight: 24 },
  metricLabel: { fontSize: type.caption, color: colors.textSecondary, lineHeight: 16 },
  bottomBar: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.card,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  bottomSummary: { flex: 1, minWidth: 140, color: colors.text, fontSize: type.small, fontWeight: weight.strong, lineHeight: 19 },
  bottomActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
});

type Styles = ReturnType<typeof makeStyles>;

const MemoBatchKeyRow = React.memo(function MemoBatchKeyRow({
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
  styles: Styles;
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
  styles: Styles;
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
  styles: Styles;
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

export default function HubSecretsPane({ cfg, onBack, onOpenTokens }: {
  cfg: HubConfig;
  /** 手机 / 平板:回到「服务器」。桌面由侧栏导航,不传。 */
  onBack?: () => void;
  /** 跳到「Hub 令牌 · API 密钥库」—— 新增 / 替换密钥只在那里。不传就只显示说明文字。 */
  onOpenTokens?: () => void;
}) {
  const { t } = useTranslation();
  const win = useWindowDimensions();
  const [paneWidth, setPaneWidth] = useState<number>(win.width);
  // 按本页实际可用宽度决定双栏或三步：桌面 1024 带侧栏时内容区约 640px 自动走三步，1440 与安卓 1024 双栏走左右双栏。
  const isWide = paneWidth >= 820;

  const [result, setResult] = useState<HubSecretsResult | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // 分组筛选 & 折叠状态（仅当 Hub 返回 group_name 字段时显示）
  const [activeGroupFilter, setActiveGroupFilter] = useState<string>(ALL_GROUPS_FILTER);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // 批量授权状态 + 持久化会话（切页/返回不丢进度与结果）
  const [batchSession, setBatchSession] = useState<BatchGrantSessionState | null>(() => getBatchGrantSession(cfg));
  const [batchMode, setBatchMode] = useState<boolean>(() => Boolean(getBatchGrantSession(cfg)));
  const [batchStep, setBatchStep] = useState<1 | 2 | 3>(() => (getBatchGrantSession(cfg) ? 3 : 1));
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<string[]>([]);
  const [batchSelectedTargetIds, setBatchSelectedTargetIds] = useState<string[]>([]);
  const [batchTtlSeconds, setBatchTtlSeconds] = useState<number | null>(null);
  const [batchConfirmedLegacyIds, setBatchConfirmedLegacyIds] = useState<string[]>([]);
  const [filterHostId, setFilterHostId] = useState('');
  const [filterDeptId, setFilterDeptId] = useState('');
  const [targetQuery, setTargetQuery] = useState('');
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [allGrants, setAllGrants] = useState<SecretGrantRecord[] | null>(null);
  const [allGrantsState, setAllGrantsState] = useState<'loading' | 'ready' | 'unsupported' | 'error'>('loading');
  const [showAllConfirmKeys, setShowAllConfirmKeys] = useState(false);
  const [showAllConfirmTargets, setShowAllConfirmTargets] = useState(false);
  const [showPreviewConflicts, setShowPreviewConflicts] = useState(false);
  const [showChildOverrides, setShowChildOverrides] = useState(false);
  const [showSuccessResults, setShowSuccessResults] = useState(false);
  const [localBatchError, setLocalBatchError] = useState<string | null>(null);

  // 单条展开抽屉状态
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [targets, setTargets] = useState<VaultDistributeTarget[] | null>(null);
  const [hiddenUnsupportedCount, setHiddenUnsupportedCount] = useState(0);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [singleConfirmedLegacyIds, setSingleConfirmedLegacyIds] = useState<string[]>([]);
  const [targetEnvName, setTargetEnvName] = useState('');
  const [ttlSeconds, setTtlSeconds] = useState<number | null>(null);
  const [distributing, setDistributing] = useState(false);
  const [distResults, setDistResults] = useState<VaultDistributeItemResult[]>([]);
  const [distNotice, setDistNotice] = useState<string | null>(null);
  const [distError, setDistError] = useState<string | null>(null);
  const [grants, setGrants] = useState<SecretGrantRecord[] | null>(null);
  const [grantsSupported, setGrantsSupported] = useState<boolean>(true);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [updatingPolicyKey, setUpdatingPolicyKey] = useState<string | null>(null);
  const [ownerState, setOwnerState] = useState<'loading' | 'owner' | 'not_owner' | 'legacy_unknown' | 'error'>('loading');
  const isOwner = ownerState === 'owner';
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditLogs, setAuditLogs] = useState<SecretAuditEntry[] | null>(null);
  const distCtrl = useRef<AbortController | null>(null);
  const prevBatchPhaseRef = useRef<string | null>(batchSession?.phase ?? null);
  const prevScopeCfgRef = useRef<Pick<HubConfig, 'serverUrl' | 'networkId' | 'profileId' | 'username' | 'token'> | null>(null);
  const [themeTick, setThemeTick] = useState(0);
  useEffect(() => onThemeChange(() => setThemeTick(n => n + 1)), []);
  useEffect(() => () => { distCtrl.current?.abort(); }, []);
  const styles = useMemo(() => makeStyles(), [themeTick]);

  // 订阅本账号+本网络的批量授权持久化会话（切页/返回后再进来立即可见进行中进度或已完成结果；
  // 仅当账号键 accountKeyOf / serverUrl / networkId 变化时停发旧上下文，同账号刷新 token 绝不中断或删结果）。
  const batchScopeKey = batchGrantScopeKeyOf(cfg);
  useEffect(() => {
    const prevCfg = prevScopeCfgRef.current;
    const nextCfgSnap = {
      serverUrl: cfg.serverUrl,
      networkId: cfg.networkId,
      profileId: cfg.profileId,
      username: cfg.username,
      token: cfg.token,
    };
    if (prevCfg && shouldStopBatchScopeOnConfigChange(prevCfg, nextCfgSnap)) {
      stopBatchGrantScope(prevCfg);
    }
    prevScopeCfgRef.current = nextCfgSnap;
    const cur = getBatchGrantSession(cfg);
    setBatchSession(cur);
    prevBatchPhaseRef.current = cur?.phase ?? null;
    setTargets(null);
    setTargetsError(null);
    setAllGrants(null);
    setAllGrantsState('loading');
    setLocalBatchError(null);
    setBatchSelectedKeys([]);
    setBatchSelectedTargetIds([]);
    setBatchConfirmedLegacyIds([]);
    setSingleConfirmedLegacyIds([]);
    setExpandedKey(null);
    if (cur) {
      setBatchMode(true);
      setBatchStep(3);
    } else {
      setBatchMode(false);
      setBatchStep(1);
    }
    return subscribeBatchGrantSession(cfg, next => {
      setBatchSession(next);
      const nextPhase = next?.phase ?? null;
      const prevPhase = prevBatchPhaseRef.current;
      prevBatchPhaseRef.current = nextPhase;
      if (nextPhase !== prevPhase && (nextPhase === 'done' || nextPhase === 'failed')) {
        setReloadKey(k => k + 1);
        setAllGrants(null);
        setAllGrantsState('loading');
      }
    });
  }, [batchScopeKey]);

  useEffect(() => {
    let cancel = false;
    setResult(null);
    void fetchHubSecrets(cfg, { includeGrants: true }).then(r => { if (!cancel) setResult(r); });
    return () => { cancel = true; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId, reloadKey]);

  useEffect(() => {
    let active = true;
    setOwnerState('loading');
    void fetchAuthMe(cfg).then(me => {
      if (!active) return;
      const netId = cfg.networkId || (typeof me.current_network === 'string' ? me.current_network : me.current_network?.network_id);
      const row = currentNetworkRow(me, netId);
      if (row?.member_role) setOwnerState(row.member_role === 'owner' ? 'owner' : 'not_owner');
      else setOwnerState('legacy_unknown');
    }).catch(() => {
      if (active) setOwnerState('error');
    });
    return () => { active = false; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId]);

  const loadTargetsAndContext = useCallback(async () => {
    setTargetsError(null);
    setAllGrantsState('loading');
    try {
      const [{ nodes }, orgRes, grantsRes] = await Promise.all([
        fetchHubNodes(cfg),
        cfg.networkId ? fetchOrg(cfg, cfg.networkId).catch(() => null) : Promise.resolve(null),
        fetchSecretGrants(cfg).catch(e => ({ ok: false as const, error: friendlyNetworkErrorText(e, '读不到现有授权，请重试') })),
      ]);
      const list = nodes ?? [];
      setTargets(vaultTargetsFromHubNodes(list));
      setHiddenUnsupportedCount(countUnsupportedVaultNodes(list));
      setDepartments(orgRes?.departments ?? []);
      if (grantsRes.ok) {
        setGrantsSupported(true);
        setAllGrants(grantsRes.grants);
        setAllGrantsState('ready');
      } else if ('unsupported' in grantsRes && grantsRes.unsupported) {
        setGrantsSupported(false);
        setAllGrants([]);
        setAllGrantsState('unsupported');
      } else {
        setAllGrants(null);
        setAllGrantsState('error');
      }
    } catch (e: any) {
      setTargetsError(friendlyNetworkErrorText(e, '读取节点列表失败，请检查网络后重试'));
      setAllGrants(null);
      setAllGrantsState('error');
    }
  }, [cfg]);

  useEffect(() => {
    if (batchMode && (targets === null || (allGrants === null && allGrantsState === 'loading'))) {
      void loadTargetsAndContext();
    }
  }, [allGrants, allGrantsState, batchMode, loadTargetsAndContext, targets]);

  const loadGrantsForKey = useCallback(async (key: string) => {
    setGrants(null);
    const res = await fetchSecretGrants(cfg, { key });
    if (res.ok) {
      setGrantsSupported(true);
      setGrants(res.grants);
    } else if (res.unsupported) {
      setGrantsSupported(false);
      setGrants([]);
    } else {
      setGrants([]);
    }
  }, [cfg]);

  const loadAuditForKey = useCallback(async (key: string) => {
    setAuditLogs(null);
    const res = await fetchSecretAuditLogs(cfg, { key, limit: 20 });
    setAuditLogs(res.ok ? res.logs : []);
  }, [cfg]);

  const batchRunning = batchSession?.phase === 'running';

  const enterBatchMode = useCallback((initialKeys?: string[]) => {
    if (distributing || batchRunning) return;
    setExpandedKey(null);
    setBatchMode(true);
    setBatchStep(1);
    setLocalBatchError(null);
    setShowPreviewConflicts(false);
    setShowChildOverrides(false);
    setShowAllConfirmKeys(false);
    setShowAllConfirmTargets(false);
    if (batchSession && batchSession.phase !== 'running') {
      clearBatchGrantSession(cfg);
    }
    if (initialKeys) {
      setBatchSelectedKeys(prev => [...new Set([...prev, ...initialKeys])]);
    }
    if (targets === null || allGrants === null) void loadTargetsAndContext();
  }, [allGrants, batchRunning, batchSession, cfg, distributing, loadTargetsAndContext, targets]);

  const exitBatchMode = useCallback(() => {
    if (batchRunning) return;
    clearBatchGrantSession(cfg);
    setBatchMode(false);
    setBatchStep(1);
    setBatchSelectedKeys([]);
    setBatchSelectedTargetIds([]);
    setBatchConfirmedLegacyIds([]);
    setLocalBatchError(null);
    setShowPreviewConflicts(false);
    setShowChildOverrides(false);
  }, [batchRunning, cfg]);

  const toggleExpand = useCallback((key: string) => {
    if (distributing) return;
    if (expandedKey === key) {
      setExpandedKey(null);
      return;
    }
    setExpandedKey(key);
    setSelectedIds([]);
    setSingleConfirmedLegacyIds([]);
    setTargetEnvName(key);
    setTtlSeconds(null);
    setDistResults([]);
    setDistNotice(null);
    setDistError(null);
    setAuditOpen(false);
    setAuditLogs(null);
    if (targets === null) void loadTargetsAndContext();
    void loadGrantsForKey(key);
  }, [distributing, expandedKey, loadGrantsForKey, loadTargetsAndContext, targets]);

  const toggleTarget = useCallback((id: string) => {
    if (distributing) return;
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  }, [distributing]);

  const toggleBatchKey = useCallback((key: string) => {
    if (batchRunning) return;
    if (batchSession && batchSession.phase !== 'running') clearBatchGrantSession(cfg);
    setLocalBatchError(null);
    setBatchSelectedKeys(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key]);
  }, [batchRunning, batchSession, cfg]);

  const toggleGroupBatchKeys = useCallback((rows: readonly HubSecretKey[], groupId: string) => {
    if (batchRunning) return;
    const keys = expandGroupToKeys(rows, groupId);
    if (keys.length === 0) return;
    if (batchSession && batchSession.phase !== 'running') clearBatchGrantSession(cfg);
    setLocalBatchError(null);
    if (!batchMode) {
      enterBatchMode(keys);
      return;
    }
    setBatchSelectedKeys(prev => {
      const prevSet = new Set(prev);
      const allSelected = keys.every(k => prevSet.has(k));
      if (allSelected) {
        const drop = new Set(keys);
        return prev.filter(k => !drop.has(k));
      }
      return [...new Set([...prev, ...keys])];
    });
  }, [batchMode, batchRunning, batchSession, cfg, enterBatchMode]);

  const toggleBatchTarget = useCallback((id: string) => {
    if (batchRunning) return;
    if (batchSession && batchSession.phase !== 'running') clearBatchGrantSession(cfg);
    setLocalBatchError(null);
    setBatchSelectedTargetIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    setBatchConfirmedLegacyIds(prev => prev.filter(x => x !== id));
  }, [batchRunning, batchSession, cfg]);

  const chosenSingleTargets = useMemo(
    () => (targets ?? []).filter(t => selectedIds.includes(t.id)),
    [selectedIds, targets],
  );
  const singleTtlEval = useMemo(
    () => evaluateBatchTtlAndLegacyTargets({
      selectedTargets: chosenSingleTargets,
      ttlSeconds,
      grantsUnsupported: !grantsSupported,
      confirmedLegacyTargetIds: singleConfirmedLegacyIds,
    }),
    [chosenSingleTargets, grantsSupported, singleConfirmedLegacyIds, ttlSeconds],
  );

  const runDistribute = useCallback(async (vaultKey: string) => {
    if (distributing || !targets || selectedIds.length === 0) return;
    const cleanTargetKey = targetEnvName.trim() || vaultKey;
    if (!validSecretKey(cleanTargetKey)) {
      setDistError('变量名格式不对（请用大写字母、数字和下划线，例如 GITHUB_TOKEN）。');
      return;
    }
    if (singleTtlEval.hubTtlBlocked) {
      setDistError(singleTtlEval.hubTtlReason ?? HUB_TTL_UNSUPPORTED_MESSAGE);
      return;
    }
    const chosen = singleTtlEval.effectiveTargets;
    if (chosen.length === 0) {
      setDistError('请先勾选确认不支持自动到期的节点，或改选「永久」。');
      return;
    }

    distCtrl.current?.abort();
    const ctrl = new AbortController();
    distCtrl.current = ctrl;
    setDistributing(true);
    setDistError(null);
    setDistNotice(null);
    setDistResults([]);

    try {
      let legacyFallbackTargets: VaultDistributeTarget[] = chosen;
      if (grantsSupported) {
        const created = await createSecretGrantsApi(cfg, {
          vault_key: vaultKey,
          target_env_name: cleanTargetKey,
          targets: chosen.map(t => ({ target_type: t.kind, target_id: t.nodeId })),
          ...(ttlSeconds ? { ttl_seconds: ttlSeconds } : {}),
        });
        if (ctrl.signal.aborted) return;
        if (created.ok) {
          const legacyIdSet = new Set(created.legacy_targets.map(lt => `${lt.target_type}:${lt.target_id}`));
          legacyFallbackTargets = chosen.filter(t => legacyIdSet.has(t.id));
          const modernCount = chosen.length - legacyFallbackTargets.length;
          if (modernCount > 0) {
            setDistNotice(
              legacyFallbackTargets.length > 0
                ? `已授权给 ${modernCount} 个目标（离线节点上线后会自动同步）；正在为 ${legacyFallbackTargets.length} 个旧版目标同步…`
                : `已授权给 ${modernCount} 个目标（在线节点立即生效，离线节点上线后会自动同步）。`,
            );
          }
          void loadGrantsForKey(vaultKey);
          setReloadKey(k => k + 1);
        } else if (!created.unsupported) {
          setDistError(created.error === 'vault_key_missing' ? 'ANet Hub 密钥库中不存在该密钥。' : `授权失败：${created.error}`);
          return;
        } else {
          setGrantsSupported(false);
          if (ttlSeconds !== null && ttlSeconds > 0) {
            setDistError(`${HUB_TTL_UNSUPPORTED_MESSAGE}，已取消限时授权，请改为「永久」后再提交。`);
            return;
          }
        }
      } else if (ttlSeconds !== null && ttlSeconds > 0) {
        setDistError(`${HUB_TTL_UNSUPPORTED_MESSAGE}，请改为「永久」后再提交。`);
        return;
      }

      if (legacyFallbackTargets.length > 0) {
        const finalResults = await distributeVaultKeyBatch(
          cfg,
          legacyFallbackTargets,
          { vaultKey, targetKey: cleanTargetKey },
          ctrl.signal,
          {
            runScopedSecrets: scopedSecrets,
            reloadChild: async (nodeId, key, signal) => {
              if (!cfg.networkId) return null;
              const res = await scopedSecrets(
                cfg,
                { networkId: cfg.networkId, daemonId: null, nodeId },
                signal,
                { action: 'reload', key },
                { timeoutMs: 5000 },
              ).catch(() => null);
              return res && res.kind === 'ready' ? res.snapshot.activation : null;
            },
          },
          item => {
            if (!ctrl.signal.aborted) {
              setDistResults(prev => [...prev.filter(x => x.targetId !== item.targetId), item]);
            }
          },
        );
        if (!ctrl.signal.aborted) setDistResults(finalResults);
      }
    } finally {
      if (distCtrl.current === ctrl) {
        distCtrl.current = null;
        setDistributing(false);
      }
    }
  }, [cfg, distributing, grantsSupported, loadGrantsForKey, selectedIds, singleTtlEval.effectiveTargets, singleTtlEval.hubTtlBlocked, singleTtlEval.hubTtlReason, targetEnvName, targets, ttlSeconds]);

  const handleRevoke = useCallback(async (grant: SecretGrantRecord) => {
    if (revokingId) return;
    setRevokingId(grant.grant_id);
    setDistError(null);
    try {
      const res = await revokeSecretGrantApi(cfg, grant.grant_id);
      if (res.ok) {
        void loadGrantsForKey(grant.vault_key);
        setReloadKey(k => k + 1);
      } else {
        setDistError(`吊销失败：${res.error}`);
      }
    } finally {
      setRevokingId(null);
    }
  }, [cfg, loadGrantsForKey, revokingId]);

  const handleToggleDeliveryMode = useCallback(async (vaultKey: string, currentMode: SecretDeliveryMode) => {
    if (updatingPolicyKey) return;
    const nextMode: SecretDeliveryMode = currentMode === 'memory_only' ? 'disk_0600' : 'memory_only';
    setUpdatingPolicyKey(vaultKey);
    setDistError(null);
    setDistNotice(null);
    try {
      const res = await updateSecretDeliveryModeApi(cfg, vaultKey, nextMode);
      if (res.ok) {
        setDistNotice(
          nextMode === 'memory_only'
            ? `已切换为只放内存（v${res.version}）：已通知 ${res.notified_count} 个关联目标擦除本地缓存。`
            : `已切换为本地文件保存（v${res.version}）：已通知 ${res.notified_count} 个关联目标更新。`,
        );
        void loadGrantsForKey(vaultKey);
        setReloadKey(k => k + 1);
      } else {
        setDistError(res.error);
      }
    } finally {
      setUpdatingPolicyKey(null);
    }
  }, [cfg, loadGrantsForKey, updatingPolicyKey]);

  const retry = useCallback(() => setReloadKey(k => k + 1), []);
  const view = hubSecretsView(result);
  const groupSupported = result?.ok === true && result.groupSupported === true;

  const selectedKeySet = useMemo(() => new Set(batchSelectedKeys), [batchSelectedKeys]);
  const selectedTargetSet = useMemo(() => new Set(batchSelectedTargetIds), [batchSelectedTargetIds]);

  const groupMeta = useMemo(
    () => (view.kind === 'list' && groupSupported ? extractSecretGroups(view.rows) : { groups: [], ungroupedCount: 0 }),
    [groupSupported, view],
  );
  const sections = useMemo(() => {
    if (view.kind !== 'list') return [];
    if (!groupSupported) {
      return [{ id: '__flat__', label: '', isUngrouped: false, rows: view.rows }];
    }
    return groupSecretRows(view.rows, activeGroupFilter);
  }, [activeGroupFilter, groupSupported, view]);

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
      setLocalBatchError('读不到现有授权，请先点击重新读取后再授权');
      return;
    }
    if (batchTtlEval.hubTtlBlocked) {
      setLocalBatchError(batchTtlEval.hubTtlReason ?? HUB_TTL_UNSUPPORTED_MESSAGE);
      return;
    }
    const keysToRun = batchSelectedKeys;
    const chosenTargets = batchTtlEval.effectiveTargets;
    if (keysToRun.length === 0 || chosenTargets.length === 0) {
      if (batchTtlEval.legacyTargetsWithoutExpiry.length > 0 && chosenTargets.length === 0) {
        setLocalBatchError('请先勾选确认不支持自动到期的节点，或改选「永久」');
      }
      return;
    }

    const limitErr = batchLimitErrorText(keysToRun.length, chosenTargets.length);
    if (limitErr) {
      setLocalBatchError(limitErr);
      return;
    }
    if (allGrantsState === 'ready' && batchPreview.toCreate === 0) return;

    setLocalBatchError(null);
    setShowSuccessResults(false);
    if (!isWide) setBatchStep(3);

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
        void loadTargetsAndContext();
      }).catch(e => {
        setLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '批量授权未能启动，请重试'));
      });
    } catch (e: any) {
      setLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '批量授权未能启动，请重试'));
    }
  }, [allGrants, allGrantsState, batchPreview.conflicts, batchPreview.toCreate, batchPreview.unchanged, batchRunning, batchSelectedKeys, batchTtlEval.effectiveTargets, batchTtlEval.hubTtlBlocked, batchTtlEval.hubTtlReason, batchTtlEval.legacyTargetsWithoutExpiry.length, batchTtlSeconds, cfg, isWide, loadTargetsAndContext, runLegacyPushForCells]);

  const handleRetryBatch = useCallback(() => {
    if (batchRunning || batchSession?.hasUncertain) return;
    setLocalBatchError(null);
    setShowSuccessResults(false);
    try {
      void retryBatchGrantSession(cfg, targets ?? [], runLegacyPushForCells).then(() => {
        void loadTargetsAndContext();
      }).catch(e => {
        setLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '重试失败，请稍后再试'));
      });
    } catch (e: any) {
      setLocalBatchError(e instanceof BatchGrantBusyError ? e.message : friendlyNetworkErrorText(e, '重试失败，请稍后再试'));
    }
  }, [batchRunning, batchSession?.hasUncertain, cfg, loadTargetsAndContext, runLegacyPushForCells, targets]);

  const handleReconcileBatch = useCallback(() => {
    if (batchRunning) return;
    setLocalBatchError(null);
    void reconcileBatchGrantSession(cfg, { runLegacyPush: runLegacyPushForCells }).then(() => {
      void loadTargetsAndContext();
    });
  }, [batchRunning, cfg, loadTargetsAndContext, runLegacyPushForCells]);

  const renderSingleSecretRow = (row: HubSecretKey, insideNamedGroup: boolean) => {
    const when = hubSecretUpdatedAt(row.updated_at);
    const isOpen = expandedKey === row.key;
    const versionTag = typeof row.version === 'number' && row.version > 0 ? `v${row.version}` : '';
    const fpTag = row.fingerprint ? `#${row.fingerprint}` : '';
    const modeTag = row.delivery_mode === 'memory_only' ? '只放内存' : '';
    const grantSummary = typeof row.active_grants_count === 'number' && row.active_grants_count > 0
      ? `${row.synced_grants_count ?? 0}/${row.active_grants_count} 已同步`
      : '';
    const metaLine = [versionTag, fpTag, modeTag, grantSummary, when ? `更新于 ${when}` : '更新时间未知'].filter(Boolean).join(' · ');

    return (
      <View key={row.key} testID={`hub-secret-${row.key}`} style={styles.rowCard}>
        <View style={styles.row}>
          <View style={styles.rowMain}>
            <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
              <Text style={styles.keyName}>{row.key}</Text>
              {groupSupported && !insideNamedGroup && row.group_name ? (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>{row.group_name}</Text>
                </View>
              ) : null}
            </View>
            {row.description ? (
              <Text testID={`hub-secret-desc-${row.key}`} style={styles.meta}>{row.description}</Text>
            ) : null}
            <Text style={styles.muted}>{metaLine}</Text>
          </View>
          <Pressable
            testID={`hub-secret-distribute-${row.key}`}
            accessibilityRole="button"
            disabled={distributing && !isOpen}
            onPress={() => toggleExpand(row.key)}
            style={{ paddingHorizontal: spacing.sm, paddingVertical: 6 }}
          >
            <Text style={styles.link}>{isOpen ? '收起' : '授权分发'}</Text>
          </Pressable>
        </View>

        {isOpen ? (
          <View testID={`hub-secret-drawer-${row.key}`} style={styles.drawer}>
            {grantsSupported ? (
              <View testID={`hub-secret-policy-${row.key}`} style={styles.sectionBox}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm }}>
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={styles.keyName}>节点存储策略：{row.delivery_mode === 'memory_only' ? '只放内存（绝不落盘）' : deliveryModeLabel(row.delivery_mode)}</Text>
                    <Text style={styles.meta}>
                      {row.delivery_mode === 'memory_only'
                        ? '高敏模式：节点仅放内存、绝不写盘，重启时自动向 ANet Hub 加密重拉（切回本地文件需网络所有者权限）。'
                        : '标准模式：会保存在节点本地受保护文件里，断网重启仍可用；可一键切为只放内存。'}
                    </Text>
                  </View>
                  <Pressable
                    testID={`hub-secret-policy-toggle-${row.key}`}
                    disabled={updatingPolicyKey === row.key || distributing || (row.delivery_mode === 'memory_only' && !isOwner)}
                    onPress={() => void handleToggleDeliveryMode(row.key, row.delivery_mode === 'memory_only' ? 'memory_only' : 'disk_0600')}
                  >
                    <Text style={row.delivery_mode === 'memory_only' && !isOwner ? styles.meta : styles.link}>
                      {updatingPolicyKey === row.key
                        ? '切换中…'
                        : row.delivery_mode === 'memory_only'
                          ? (isOwner ? '切回本地缓存' : '仅所有者可切回')
                          : '切为只放内存'}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {grantsSupported ? (
              <View testID={`hub-secret-grants-${row.key}`} style={styles.sectionBox}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={styles.keyName}>当前授权状态</Text>
                  <Pressable onPress={() => void loadGrantsForKey(row.key)}>
                    <Text style={styles.link}>刷新</Text>
                  </Pressable>
                </View>
                {grants === null ? (
                  <ActivityIndicator size="small" />
                ) : grants.length === 0 ? (
                  <Text style={styles.meta}>暂未授权给任何节点或机器。</Text>
                ) : (
                  grants.map(g => {
                    const childSummary = g.target_type === 'daemon' && Array.isArray(g.child_states) && g.child_states.length > 0
                      ? g.status === 'active'
                        ? ` · ${g.child_states.filter(c => c.sync_state === 'synced').length}/${g.child_states.length} 子节点已同步`
                        : ` · ${g.child_states.filter(c => c.sync_state === 'revoked_cleaned' || c.sync_state === 'expired').length}/${g.child_states.length} 子节点已清出`
                      : '';
                    const stateColor = g.sync_state === 'synced'
                      ? colors.running
                      : (
                        g.sync_state === 'failed'
                        || g.sync_state === 'shadowed'
                        || g.sync_state === 'pending_revoke'
                        || g.sync_state === 'revoked_shadowed'
                        || g.sync_state === 'revoked_pending_idle'
                        || g.sync_state === 'revoked_pending_restart'
                      )
                        ? colors.blocked
                        : colors.textSecondary;
                    return (
                      <View key={g.grant_id} testID={`hub-secret-grant-${g.grant_id}`} style={styles.grantRow}>
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <Text style={styles.keyName}>
                            {g.target_alias || g.target_id}
                            {g.target_type === 'daemon' ? '（整台机器）' : ''}
                            {g.target_env_name !== g.vault_key ? ` → ${g.target_env_name}` : ''}
                          </Text>
                          <Text style={{ fontSize: type.small, color: stateColor }}>
                            {grantSyncStateLabel(g.sync_state, g.synced_version, g.vault_version)}
                            {childSummary}
                            {g.expires_at ? ` · 到期 ${hubSecretUpdatedAt(g.expires_at)}` : ''}
                          </Text>
                        </View>
                        {g.status === 'active' ? (
                          <Pressable
                            testID={`hub-secret-revoke-${g.grant_id}`}
                            disabled={revokingId === g.grant_id}
                            onPress={() => void handleRevoke(g)}
                          >
                            <Text style={styles.dangerLink}>{revokingId === g.grant_id ? '吊销中…' : '撤销'}</Text>
                          </Pressable>
                        ) : null}
                      </View>
                    );
                  })
                )}
              </View>
            ) : null}

            <Text style={styles.meta}>
              勾选目标节点或整台机器，ANet Hub 将直接单向授权下发（全程不传明文，旧版节点自动兼容）。
            </Text>
            <View style={{ gap: 4 }}>
              <Text style={styles.meta}>在节点中使用的变量名（默认同名，可按需修改）：</Text>
              <TextInput
                testID={`hub-secret-alias-${row.key}`}
                value={targetEnvName}
                onChangeText={setTargetEnvName}
                onFocus={() => setFocusedField(`alias-${row.key}`)}
                onBlur={() => setFocusedField(cur => (cur === `alias-${row.key}` ? null : cur))}
                editable={!distributing}
                autoCapitalize="characters"
                autoCorrect={false}
                style={[styles.input, focusedField === `alias-${row.key}` ? styles.inputFocused : null, WEB_NO_OUTLINE]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={styles.meta}>授权有效期（到期后自动收回并清理）：</Text>
              <View style={styles.ttlRow}>
                {GRANT_TTL_PRESETS.map(p => {
                  const active = ttlSeconds === p.seconds;
                  const chipDisabled = distributing || (!grantsSupported && p.seconds !== null);
                  return (
                    <Pressable
                      key={p.label}
                      testID={`hub-secret-ttl-${p.seconds ?? 'forever'}`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: chipDisabled, selected: active }}
                      disabled={chipDisabled}
                      onPress={() => {
                        setTtlSeconds(p.seconds);
                        setSingleConfirmedLegacyIds([]);
                      }}
                      style={[styles.ttlChip, active ? styles.ttlChipActive : null, chipDisabled ? { opacity: 0.45 } : null]}
                    >
                      <Text style={{ fontSize: type.small, lineHeight: 18, includeFontPadding: false, color: active ? colors.onAccent : colors.text }}>
                        {p.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {!grantsSupported ? (
                <Text testID={`hub-secret-ttl-unsupported-${row.key}`} style={{ color: colors.blocked, fontSize: 12 }}>
                  {HUB_TTL_UNSUPPORTED_MESSAGE}
                </Text>
              ) : null}
              {singleTtlEval.legacyTargetsWithoutExpiry.length > 0 ? (
                <View testID={`hub-secret-legacy-no-expiry-${row.key}`} style={styles.driftBox}>
                  <Text style={{ color: colors.blocked, fontSize: type.small, fontWeight: weight.strong }}>
                    {LEGACY_TARGETS_NO_EXPIRY_HEADING}
                  </Text>
                  <Text style={styles.meta}>
                    以下目标不支持按所选有效期自动收回，授权后会一直有效，请决定是否仍要授权（默认不勾）：
                  </Text>
                  {singleTtlEval.legacyTargetsWithoutExpiry.map(lt => {
                    const checked = singleConfirmedLegacyIds.includes(lt.id);
                    return (
                      <Pressable
                        key={lt.id}
                        testID={`hub-secret-legacy-confirm-${lt.id}`}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked }}
                        disabled={distributing}
                        onPress={() => setSingleConfirmedLegacyIds(prev => prev.includes(lt.id) ? prev.filter(x => x !== lt.id) : [...prev, lt.id])}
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

            {targetsError ? (
              <View style={{ gap: 4 }}>
                <Text style={styles.error}>{targetsError}</Text>
                <Pressable onPress={() => void loadTargetsAndContext()}>
                  <Text style={styles.link}>重新加载节点</Text>
                </Pressable>
              </View>
            ) : targets === null ? (
              <ActivityIndicator size="small" />
            ) : targets.length === 0 ? (
              <Text style={styles.meta}>当前网络还没有可授权的节点或机器。</Text>
            ) : (
              <View style={{ gap: spacing.xs }}>
                {targets.slice(0, 50).map(target => {
                  const checked = selectedIds.includes(target.id);
                  const itemRes = distResults.find(r => r.targetId === target.id);
                  return (
                    <Pressable
                      key={target.id}
                      testID={`hub-secret-target-${target.id}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      disabled={distributing}
                      onPress={() => toggleTarget(target.id)}
                      style={[styles.targetRow, { height: 'auto', paddingVertical: 8, marginBottom: 0 }, checked ? styles.targetRowSelected : null]}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text style={styles.keyName}>
                          {checked ? '☑ ' : '☐ '}
                          {target.alias}
                          {target.kind === 'daemon' ? '（整台机器）' : ''}
                        </Text>
                        <Text style={styles.meta}>
                          {target.server ? `${target.server}` : target.nodeId}
                          {target.kind === 'node' && target.daemonAlias
                            ? ` · 所属机器：${target.daemonAlias}`
                            : target.kind === 'node'
                              ? ' · 独立节点'
                              : ' · 下属节点自动继承'}
                        </Text>
                        {itemRes ? (
                          <Text
                            testID={`hub-secret-result-${target.id}`}
                            style={{
                              fontSize: type.small,
                              color: itemRes.ok
                                ? (itemRes.activation === 'shadowed' ? colors.blocked : colors.running)
                                : colors.blocked,
                            }}
                          >
                            {itemRes.ok ? `✓ ${vaultActivationLabel(itemRes.activation, itemRes.kind)}` : `✕ ${itemRes.message}`}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
                {targets.length > 50 ? (
                  <Text style={styles.muted}>共 {targets.length} 个目标，建议点右上角「批量授权」使用筛选与搜索。</Text>
                ) : null}
              </View>
            )}

            {hiddenUnsupportedCount > 0 ? (
              <Text testID="hub-secrets-hidden-unsupported" style={styles.meta}>
                已自动隐藏 {hiddenUnsupportedCount} 个暂不支持自动下发密钥的节点
              </Text>
            ) : null}

            {distNotice ? (
              <Text testID={`hub-secret-notice-${row.key}`} style={{ color: colors.running, fontSize: type.small }}>{distNotice}</Text>
            ) : null}
            {distError ? (
              <Text style={styles.error}>{distError}</Text>
            ) : null}

            <Pressable
              testID={`hub-secret-confirm-${row.key}`}
              accessibilityRole="button"
              disabled={distributing || singleTtlEval.hubTtlBlocked || singleTtlEval.effectiveTargets.length === 0}
              onPress={() => void runDistribute(row.key)}
              style={[styles.primaryBtn, { opacity: distributing || singleTtlEval.hubTtlBlocked || singleTtlEval.effectiveTargets.length === 0 ? 0.5 : 1 }]}
            >
              {distributing ? (
                <ActivityIndicator size="small" color={colors.onAccent} />
              ) : (
                <Text style={styles.primaryBtnText}>
                  {singleTtlEval.hubTtlBlocked
                    ? '此 Hub 不支持有效期'
                    : singleTtlEval.effectiveTargets.length > 0
                      ? `一键授权到已选目标（${singleTtlEval.effectiveTargets.length}）`
                      : selectedIds.length > 0
                        ? '请先确认不支持自动到期的节点'
                        : '请先勾选目标节点或机器'}
                </Text>
              )}
            </Pressable>

            {grantsSupported ? (
              <View style={{ gap: spacing.xs }}>
                <Pressable
                  testID={`hub-secret-audit-toggle-${row.key}`}
                  onPress={() => {
                    const next = !auditOpen;
                    setAuditOpen(next);
                    if (next) void loadAuditForKey(row.key);
                  }}
                >
                  <Text style={styles.link}>{auditOpen ? '收起审计记录' : '查看近期审计记录（仅元数据，无明文）'}</Text>
                </Pressable>
                {auditOpen ? (
                  <View style={styles.sectionBox}>
                    {auditLogs === null ? (
                      <ActivityIndicator size="small" />
                    ) : auditLogs.length === 0 ? (
                      <Text style={styles.meta}>暂无审计记录。</Text>
                    ) : (
                      auditLogs.map(log => (
                        <Text key={log.audit_id} style={styles.meta}>
                          {hubSecretUpdatedAt(log.created_at)} · {auditActionLabel(log.action)}
                          {log.target_id ? ` · ${log.target_id}` : ''}
                          {log.version ? ` (v${log.version})` : ''}
                        </Text>
                      ))
                    )}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  const renderKeyListBlock = (forBatch: boolean) => {
    if (view.kind !== 'list') return null;
    return (
      <View style={{ gap: spacing.md }}>
        {groupSupported ? (
          <View testID="hub-secrets-group-filters" style={styles.pillRow}>
            {[
              { id: ALL_GROUPS_FILTER, label: `全部 (${view.rows.length})` },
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
                  onPress={() => setActiveGroupFilter(chip.id)}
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
          const allGroupSelected = forBatch && groupKeys.length > 0 && groupKeys.every(k => selectedKeySet.has(k));
          return (
            <View key={sec.id} testID={`hub-secrets-section-${sec.id}`} style={{ gap: spacing.xs }}>
              {sec.label ? (
                <View style={styles.groupHeader}>
                  <Pressable
                    testID={`hub-secrets-group-toggle-${sec.id}`}
                    accessibilityRole="button"
                    onPress={() => setCollapsedGroups(prev => ({ ...prev, [sec.id]: !prev[sec.id] }))}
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
                    onPress={() => toggleGroupBatchKeys(view.rows, sec.id)}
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
                  {sec.rows.map(row => forBatch
                    ? (
                      <MemoBatchKeyRow
                        key={row.key}
                        row={row}
                        checked={selectedKeySet.has(row.key)}
                        disabled={batchRunning}
                        showGroupBadge={groupSupported && !insideNamedGroup}
                        onToggle={toggleBatchKey}
                        styles={styles}
                      />
                    )
                    : renderSingleSecretRow(row, insideNamedGroup))}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    );
  };

  const renderTargetItem = useCallback(({ item }: ListRenderItemInfo<VaultDistributeTarget>) => (
    <MemoTargetRow
      target={item}
      checked={selectedTargetSet.has(item.id)}
      disabled={batchRunning}
      onToggle={toggleBatchTarget}
      styles={styles}
    />
  ), [batchRunning, selectedTargetSet, styles, toggleBatchTarget]);

  const getTargetItemLayout = useCallback((_: ArrayLike<VaultDistributeTarget> | null | undefined, index: number) => ({
    length: TARGET_ROW_HEIGHT,
    offset: TARGET_ROW_HEIGHT * index,
    index,
  }), []);

  const batchKeyListNode = useMemo(
    () => (batchMode ? renderKeyListBlock(true) : null),
    // 仅随密钥与分组状态变化重建，目标筛选下拉变化时跳过重绘左侧 60 把密钥
    [activeGroupFilter, batchMode, batchRunning, collapsedGroups, groupMeta, groupSupported, sections, selectedKeySet, styles, toggleBatchKey, toggleGroupBatchKeys, view],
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
            onPress={() => setBatchSelectedTargetIds(prev => selectVisibleTargets(prev, visibleBatchTargets))}
          >
            <Text style={[styles.link, visibleBatchTargets.length === 0 ? { opacity: 0.4 } : null]}>
              全选当前可见 ({visibleBatchTargets.length})
            </Text>
          </Pressable>
          <Pressable
            testID="hub-batch-clear-targets"
            accessibilityRole="button"
            disabled={batchRunning || batchSelectedTargetIds.length === 0}
            onPress={() => { setBatchSelectedTargetIds([]); setBatchConfirmedLegacyIds([]); }}
          >
            <Text style={[styles.muted, batchSelectedTargetIds.length === 0 ? { opacity: 0.4 } : null]}>清空</Text>
          </Pressable>
        </View>
      </View>

      {targetsError ? (
        <View style={{ gap: 4 }}>
          <Text style={styles.error}>{targetsError}</Text>
          <Pressable onPress={() => void loadTargetsAndContext()}>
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
                  <Pressable testID="hub-batch-grants-retry" onPress={() => void loadTargetsAndContext()}>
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
                        setBatchConfirmedLegacyIds([]);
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
                        onPress={() => setBatchConfirmedLegacyIds(prev => prev.includes(lt.id) ? prev.filter(x => x !== lt.id) : [...prev, lt.id])}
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
    if (!batchMode || view.kind !== 'list') return null;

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
            <Pressable testID="hub-batch-exit-done" onPress={exitBatchMode} style={styles.secondaryBtn}>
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
              onPress={() => setBatchStep(2)}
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
            <Pressable testID="hub-batch-back-to-keys" onPress={() => setBatchStep(1)} style={styles.secondaryBtn}>
              <Text style={styles.secondaryBtnText}>上一步</Text>
            </Pressable>
            <Pressable
              testID="hub-batch-next-to-confirm"
              accessibilityRole="button"
              disabled={chosenBatchTargets.length === 0 || batchRunning}
              onPress={() => setBatchStep(3)}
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
            <Pressable testID="hub-batch-back-to-targets" onPress={() => setBatchStep(2)} style={styles.secondaryBtn}>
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
    <View
      testID="hub-secrets-pane"
      style={styles.root}
      onLayout={e => {
        const w = Math.round(e.nativeEvent.layout.width);
        if (w > 0 && Math.abs(w - paneWidth) > 2) setPaneWidth(w);
      }}
    >
      <View style={styles.header}>
        <View style={styles.headerRow}>
          {onBack ? <Pressable testID={PANE_BACK_TEST_ID} accessibilityRole="button" accessibilityLabel={t('chat.back')} onPress={onBack} hitSlop={8}>
            <Ionicons name="chevron-back" size={24} color={colors.text} />
          </Pressable> : null}
          <Text numberOfLines={1} style={styles.title}>{onBack ? t('hubToken.entryGrant') : 'ANet Hub 环境变量 / 密钥'}</Text>
          {view.kind === 'list' ? (
            <Pressable
              testID="hub-secrets-batch-toggle"
              accessibilityRole="button"
              disabled={distributing || batchRunning}
              onPress={() => (batchMode ? exitBatchMode() : enterBatchMode())}
              style={[batchMode ? styles.secondaryBtn : styles.primaryBtn, (distributing || batchRunning) ? { opacity: 0.45 } : null]}
            >
              <Text style={batchMode ? styles.secondaryBtnText : styles.primaryBtnText}>
                {batchMode ? '退出批量' : '批量授权'}
              </Text>
            </Pressable>
          ) : null}
        </View>
        <Text style={styles.hint}>把密钥授权给节点。密钥的值不会显示。</Text>
      </View>

      {/* 非批量态或加载/空/错态：整页 ScrollView */}
      {!batchMode || view.kind !== 'list' ? (
        <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={styles.scrollInner}>
          <Pressable
            testID="hub-secrets-open-tokens"
            accessibilityRole="button"
            onPress={onOpenTokens}
            disabled={!onOpenTokens}
            style={styles.entry}
          >
            <Text style={styles.entryTitle}>添加 / 替换密钥 → {onBack ? t('hubToken.entryVault') : 'Hub 令牌'}</Text>
            <Text style={styles.entryHint}>
              密钥的写入与删除在「Hub 令牌 · API 密钥库」（仅网络所有者 Owner）；本页的查看与授权分发需网络所有者或管理员权限，替换密钥后已授权节点会自动滚动轮换。
            </Text>
          </Pressable>

          {view.kind === 'loading' ? <ActivityIndicator testID="hub-secrets-loading" color={colors.accent} /> : null}
          {view.kind === 'empty' ? <Text testID="hub-secrets-empty" style={styles.meta}>{view.text}</Text> : null}
          {view.kind === 'error' ? (
            <View style={{ gap: spacing.sm }}>
              <Text testID="hub-secrets-error" style={styles.error}>{view.text}</Text>
              {view.retryable ? (
                <Pressable testID="hub-secrets-retry" onPress={retry}>
                  <Text style={styles.link}>重试</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {view.kind === 'list' ? renderKeyListBlock(false) : null}
        </ScrollView>
      ) : isWide ? (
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
                      <Pressable testID="hub-batch-clear-keys" onPress={() => setBatchSelectedKeys([])}>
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
                  <View style={{ flex: win.height <= 800 ? 0.90 : 1.62, minHeight: win.height <= 800 ? 185 : 360 }}>
                    {renderTargetPickerBlock()}
                  </View>
                  <ScrollView style={{ flex: win.height <= 800 ? 1.10 : 0.72, minHeight: win.height <= 800 ? 220 : 165 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: spacing.md }}>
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
                  onPress={() => setBatchStep(item.step)}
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
    </View>
  );
}
