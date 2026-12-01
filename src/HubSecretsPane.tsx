// ANet Hub 服务器管理 → 环境变量/密钥（#1479 / #909 + Phase 1/2 声明式授权分发、轮换状态、TTL、一键吊销与无明文审计）。
//
// 安全边界：
//   · 这一页**只读**键名、版本号、6位指纹与授权同步状态：Hub 的 SELECT 里没有 ciphertext/iv/tag，这一页也没有任何地方能拿到值。
//   · 新增 / 替换密钥值仍在「Hub 令牌 · API 密钥库」；这一页只做「查看已配键名」「声明式授权/吊销」「查看审计」。
//   · 渐进双轨兼容：新版 Hub 自动走持久化 secret_grants（离线补发/全网轮换/一键吊销），老节点或老 Hub 自动无缝降级走 Phase 1 单次授权通道。
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import { PANE_BACK_TEST_ID } from './pane-header';
import { useTranslation } from './i18n-react';
import './i18n-chat';
import './i18n-hub-token-management';
import {
  createSecretGrantsApi,
  fetchHubNodes,
  fetchHubSecrets,
  fetchSecretAuditLogs,
  fetchSecretGrants,
  revokeSecretGrantApi,
  updateSecretDeliveryModeApi,
  type HubConfig,
  type HubSecretsResult,
  type SecretAuditEntry,
  type SecretDeliveryMode,
  type SecretGrantRecord,
} from './api';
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
import { colors, onThemeChange, radius, spacing, type, weight } from './theme';

const makeStyles = () => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  header: {
    paddingHorizontal: spacing.xl, paddingTop: spacing.xl, paddingBottom: spacing.md,
    borderBottomWidth: 1, borderBottomColor: colors.border, gap: spacing.xs,
  },
  title: { color: colors.text, fontSize: type.title, fontWeight: weight.strong },
  hint: { color: colors.textSecondary, fontSize: type.small },
  scroll: { flex: 1 },
  scrollInner: { padding: spacing.xl, gap: spacing.sm },
  rowCard: {
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.control,
    backgroundColor: colors.card, overflow: 'hidden',
  },
  row: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
  },
  rowMain: { flex: 1, minWidth: 0, gap: 2 },
  keyName: { color: colors.text, fontSize: type.body, fontWeight: weight.strong },
  meta: { color: colors.textSecondary, fontSize: type.small },
  error: { color: colors.text, fontSize: type.body },
  link: { color: colors.accent, fontSize: type.small, fontWeight: weight.strong },
  dangerLink: { color: colors.blocked, fontSize: type.small, fontWeight: weight.strong },
  entry: {
    borderWidth: 1, borderColor: colors.accent, borderRadius: radius.control,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: spacing.xs,
    backgroundColor: colors.card,
  },
  entryTitle: { color: colors.text, fontSize: type.body, fontWeight: weight.strong },
  entryHint: { color: colors.textSecondary, fontSize: type.small },
  drawer: {
    borderTopWidth: 1, borderTopColor: colors.border,
    padding: spacing.md, gap: spacing.sm, backgroundColor: colors.bg,
  },
  sectionBox: {
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm,
    padding: spacing.sm, gap: spacing.xs, backgroundColor: colors.card,
  },
  grantRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm,
    paddingVertical: 4,
  },
  targetRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm,
    paddingHorizontal: spacing.sm, paddingVertical: 8,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm,
    backgroundColor: colors.card,
  },
  targetRowSelected: {
    borderColor: colors.accent,
  },
  ttlRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  ttlChip: {
    paddingHorizontal: spacing.sm, paddingVertical: 5,
    borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card,
  },
  ttlChipActive: {
    borderColor: colors.accent, backgroundColor: colors.accent,
  },
  input: {
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm,
    paddingHorizontal: spacing.sm, paddingVertical: 6,
    color: colors.text, backgroundColor: colors.card, fontSize: type.body,
  },
  primaryBtn: {
    paddingHorizontal: spacing.md, paddingVertical: 9,
    borderRadius: radius.control, backgroundColor: colors.accent,
    alignItems: 'center', justifyContent: 'center',
  },
  primaryBtnText: { color: colors.onAccent, fontSize: type.small, fontWeight: weight.strong },
});

export default function HubSecretsPane({ cfg, onBack, onOpenTokens }: {
  cfg: HubConfig;
  /** 手机 / 平板:回到「服务器」。桌面由侧栏导航,不传。 */
  onBack?: () => void;
  /** 跳到「Hub 令牌 · API 密钥库」—— 新增 / 替换密钥只在那里。不传就只显示说明文字。 */
  onOpenTokens?: () => void;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<HubSecretsResult | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [targets, setTargets] = useState<VaultDistributeTarget[] | null>(null);
  const [hiddenUnsupportedCount, setHiddenUnsupportedCount] = useState(0);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [targetEnvName, setTargetEnvName] = useState('');
  const [ttlSeconds, setTtlSeconds] = useState<number | null>(null);
  const [distributing, setDistributing] = useState(false);
  const [distResults, setDistResults] = useState<VaultDistributeItemResult[]>([]);
  const [distNotice, setDistNotice] = useState<string | null>(null);
  const [distError, setDistError] = useState<string | null>(null);
  // Phase 2 persistent grants & value-free audit per expanded key
  const [grants, setGrants] = useState<SecretGrantRecord[] | null>(null);
  const [grantsSupported, setGrantsSupported] = useState<boolean>(true);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [updatingPolicyKey, setUpdatingPolicyKey] = useState<string | null>(null);
  const [ownerState, setOwnerState] = useState<'loading' | 'owner' | 'not_owner' | 'legacy_unknown' | 'error'>('loading');
  const isOwner = ownerState === 'owner';
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditLogs, setAuditLogs] = useState<SecretAuditEntry[] | null>(null);
  const distCtrl = useRef<AbortController | null>(null);
  const [, forceTheme] = useState(0);
  useEffect(() => onThemeChange(() => forceTheme(n => n + 1)), []);
  useEffect(() => () => { distCtrl.current?.abort(); }, []);
  const styles = makeStyles();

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

  const loadTargets = useCallback(async () => {
    setTargetsError(null);
    try {
      const { nodes } = await fetchHubNodes(cfg);
      const list = nodes ?? [];
      setTargets(vaultTargetsFromHubNodes(list));
      setHiddenUnsupportedCount(countUnsupportedVaultNodes(list));
    } catch (e: any) {
      setTargetsError(String(e?.message || '读取节点列表失败'));
    }
  }, [cfg]);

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

  const toggleExpand = useCallback((key: string) => {
    if (distributing) return;
    if (expandedKey === key) {
      setExpandedKey(null);
      return;
    }
    setExpandedKey(key);
    setSelectedIds([]);
    setTargetEnvName(key);
    setTtlSeconds(null);
    setDistResults([]);
    setDistNotice(null);
    setDistError(null);
    setAuditOpen(false);
    setAuditLogs(null);
    if (targets === null) void loadTargets();
    void loadGrantsForKey(key);
  }, [distributing, expandedKey, loadGrantsForKey, loadTargets, targets]);

  const toggleTarget = useCallback((id: string) => {
    if (distributing) return;
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  }, [distributing]);

  const runDistribute = useCallback(async (vaultKey: string) => {
    if (distributing || !targets || selectedIds.length === 0) return;
    const cleanTargetKey = targetEnvName.trim() || vaultKey;
    if (!validSecretKey(cleanTargetKey)) {
      setDistError('目标环境变量名不合法（需为大写字母、数字和下划线，如 GITHUB_TOKEN）。');
      return;
    }
    const chosen = targets.filter(t => selectedIds.includes(t.id));
    if (chosen.length === 0) return;

    distCtrl.current?.abort();
    const ctrl = new AbortController();
    distCtrl.current = ctrl;
    setDistributing(true);
    setDistError(null);
    setDistNotice(null);
    setDistResults([]);

    try {
      let legacyFallbackTargets: VaultDistributeTarget[] = chosen;
      // 优先走 Phase 2 声明式持久授权（离线节点上线自动补发 + 轮换自动同步 + 支持 TTL）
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
                ? `已为 ${modernCount} 个新版目标建立持久授权（离线上线自动补发）；正为 ${legacyFallbackTargets.length} 个老版本目标兼容推送…`
                : `已建立 ${modernCount} 条持久授权（在线节点秒级同步，离线节点上线自动补发）。`,
            );
          }
          void loadGrantsForKey(vaultKey);
          setReloadKey(k => k + 1);
        } else if (!created.unsupported) {
          setDistError(created.error === 'vault_key_missing' ? 'ANet Hub 保险库中不存在该密钥。' : `授权失败：${created.error}`);
          return;
        } else {
          setGrantsSupported(false);
        }
      }

      // 渐进双轨兼容：老 Hub 或尚未升级 secret_grants_capable 的老节点自动无缝走 Phase 1 单次授权通道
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
  }, [cfg, distributing, grantsSupported, loadGrantsForKey, selectedIds, targetEnvName, targets, ttlSeconds]);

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
            ? `已切换为高敏纯内存态（v${res.version}）：已向 ${res.notified_count} 个关联目标推送擦除磁盘缓存通知（离线节点将在上线后生效）。`
            : `已切换为 0600 本地缓存（v${res.version}）：已向 ${res.notified_count} 个关联目标推送更新通知（离线节点将在上线后生效）。`,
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

  return (
    <View testID="hub-secrets-pane" style={styles.root}>
      <View style={styles.header}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
          {onBack ? <Pressable testID={PANE_BACK_TEST_ID} accessibilityRole="button" accessibilityLabel={t('chat.back')} onPress={onBack} hitSlop={8}>
            <Ionicons name="chevron-back" size={24} color={colors.text} />
          </Pressable> : null}
          <Text style={[styles.title, { flex: 1 }]}>{onBack ? t('hubToken.entryGrant') : 'ANet Hub 环境变量 / 密钥'}</Text>
        </View>
        <Text style={styles.hint}>
          这一页只读：只确认「配没配」并支持一键授权分发与吊销，值永远不会显示，也不能在这里新增或替换。
        </Text>
      </View>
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
            密钥的写入与删除在「Hub 令牌 · API 密钥库」（仅网络所有者 Owner）；本页的只读回读与授权分发需网络所有者或管理员权限，看到下面没有的 key 可前往该页添加，替换密钥后已授权节点会自动滚动轮换。
          </Text>
        </Pressable>
        {view.kind === 'loading' ? <ActivityIndicator testID="hub-secrets-loading" /> : null}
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
        {view.kind === 'list' ? view.rows.map(row => {
          const when = hubSecretUpdatedAt(row.updated_at);
          const isOpen = expandedKey === row.key;
          const versionTag = typeof row.version === 'number' && row.version > 0 ? `v${row.version}` : '';
          const fpTag = row.fingerprint ? `#${row.fingerprint}` : '';
          const modeTag = row.delivery_mode === 'memory_only' ? '纯内存态' : '';
          const grantSummary = typeof row.active_grants_count === 'number' && row.active_grants_count > 0
            ? `${row.synced_grants_count ?? 0}/${row.active_grants_count} 已同步`
            : '';
          const metaLine = [versionTag, fpTag, modeTag, grantSummary, when ? `更新于 ${when}` : '更新时间未知'].filter(Boolean).join(' · ');

          return (
            <View key={row.key} testID={`hub-secret-${row.key}`} style={styles.rowCard}>
              <View style={styles.row}>
                <View style={styles.rowMain}>
                  <Text style={styles.keyName}>{row.key}</Text>
                  {row.description ? (
                    <Text testID={`hub-secret-desc-${row.key}`} style={styles.meta}>{row.description}</Text>
                  ) : null}
                  <Text style={styles.meta}>{metaLine}</Text>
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
                  {/* Phase 3 高敏存储策略切换（0600 本地缓存 ↔ 纯内存态不落盘） */}
                  {grantsSupported ? (
                    <View testID={`hub-secret-policy-${row.key}`} style={styles.sectionBox}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm }}>
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <Text style={styles.keyName}>节点存储策略：{deliveryModeLabel(row.delivery_mode)}</Text>
                          <Text style={styles.meta}>
                            {row.delivery_mode === 'memory_only'
                              ? '高敏模式：节点仅驻留内存、绝不写盘，重启时凭授权经 X25519 信封加密向 ANet Hub 重拉（防被动代理/日志窥探；切回本地缓存需 Owner 权限）。'
                              : '标准模式：写入节点 0600 隔离缓存，断网重启仍可用；可一键升级为纯内存态。'}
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
                                ? (isOwner ? '切回本地缓存' : '仅 Owner 可切回')
                                : '切为纯内存态'}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}

                  {/* Phase 2 已授权状态列表 + 一键吊销 */}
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
                        <Text style={styles.meta}>暂未持久化授权给任何节点或 Daemon。</Text>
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
                                  {g.target_type === 'daemon' ? '（Daemon）' : ''}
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
                    勾选目标节点或宿主机 Daemon，ANet Hub 将直接单向授权下发（全程不传明文，老节点自动兼容）。
                  </Text>
                  <View style={{ gap: 4 }}>
                    <Text style={styles.meta}>目标环境变量名（默认同名，可改别名映射）：</Text>
                    <TextInput
                      testID={`hub-secret-alias-${row.key}`}
                      value={targetEnvName}
                      onChangeText={setTargetEnvName}
                      editable={!distributing}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      style={styles.input}
                    />
                  </View>

                  {grantsSupported ? (
                    <View style={{ gap: 4 }}>
                      <Text style={styles.meta}>授权有效期（TTL，到期后 Hub 自动扫描吊销并通知在线节点清理，离线节点上线后清理）：</Text>
                      <View style={styles.ttlRow}>
                        {GRANT_TTL_PRESETS.map(p => {
                          const active = ttlSeconds === p.seconds;
                          return (
                            <Pressable
                              key={p.label}
                              testID={`hub-secret-ttl-${p.seconds ?? 'forever'}`}
                              disabled={distributing}
                              onPress={() => setTtlSeconds(p.seconds)}
                              style={[styles.ttlChip, active ? styles.ttlChipActive : null]}
                            >
                              <Text style={{ fontSize: type.small, color: active ? colors.onAccent : colors.text }}>
                                {p.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  ) : null}

                  {targetsError ? (
                    <View style={{ gap: 4 }}>
                      <Text style={{ color: colors.blocked, fontSize: type.small }}>{targetsError}</Text>
                      <Pressable onPress={() => void loadTargets()}>
                        <Text style={styles.link}>重新加载节点</Text>
                      </Pressable>
                    </View>
                  ) : targets === null ? (
                    <ActivityIndicator size="small" />
                  ) : targets.length === 0 ? (
                    <Text style={styles.meta}>当前网络还没有可授权的节点或 Daemon。</Text>
                  ) : (
                    <View style={{ gap: spacing.xs }}>
                      {targets.map(t => {
                        const checked = selectedIds.includes(t.id);
                        const itemRes = distResults.find(r => r.targetId === t.id);
                        return (
                          <Pressable
                            key={t.id}
                            testID={`hub-secret-target-${t.id}`}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked }}
                            disabled={distributing}
                            onPress={() => toggleTarget(t.id)}
                            style={[styles.targetRow, checked ? styles.targetRowSelected : null]}
                          >
                            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                              <Text style={styles.keyName}>
                                {checked ? '☑ ' : '☐ '}
                                {t.alias}
                                {t.kind === 'daemon' ? '（宿主机 Daemon）' : ''}
                              </Text>
                              <Text style={styles.meta}>
                                {t.server ? `${t.server}` : t.nodeId}
                                {t.kind === 'node' && t.daemonId ? ' · Daemon 托管' : t.kind === 'node' ? ' · 独立节点' : ' · 子节点自动继承'}
                              </Text>
                              {itemRes ? (
                                <Text
                                  testID={`hub-secret-result-${t.id}`}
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
                    <Text style={{ color: colors.blocked, fontSize: type.small }}>{distError}</Text>
                  ) : null}

                  <Pressable
                    testID={`hub-secret-confirm-${row.key}`}
                    accessibilityRole="button"
                    disabled={distributing || selectedIds.length === 0}
                    onPress={() => void runDistribute(row.key)}
                    style={[styles.primaryBtn, { opacity: distributing || selectedIds.length === 0 ? 0.5 : 1 }]}
                  >
                    {distributing ? (
                      <ActivityIndicator size="small" color={colors.onAccent} />
                    ) : (
                      <Text style={styles.primaryBtnText}>
                        {selectedIds.length > 0 ? `一键授权到已选目标（${selectedIds.length}）` : '请先勾选目标节点或 Daemon'}
                      </Text>
                    )}
                  </Pressable>

                  {/* 无明文审计日志查看 */}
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
        }) : null}
      </ScrollView>
    </View>
  );
}
