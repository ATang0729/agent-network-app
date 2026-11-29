// ANet Hub 服务器管理 → 环境变量/密钥（#1479 / #909 + Phase 1 保险库单向授权分发）。
//
// 安全边界：
//   · 这一页**只读**键名与更新时间：Hub 的 SELECT 里没有 ciphertext/iv/tag，这一页也没有任何地方能拿到值。
//   · 新增 / 替换密钥值仍在「Hub 令牌 · API 密钥库」；这一页只做「查看已配键名」与「按需单向授权分发到节点/Daemon」。
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { fetchHubNodes, fetchHubSecrets, type HubConfig, type HubSecretsResult } from './api';
import { hubSecretUpdatedAt, hubSecretsView } from './hub-secrets';
import { scopedSecrets } from './scoped-secrets-api';
import { validSecretKey } from './scoped-secrets';
import {
  distributeVaultKeyBatch,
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
  targetRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm,
    paddingHorizontal: spacing.sm, paddingVertical: 8,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm,
    backgroundColor: colors.card,
  },
  targetRowSelected: {
    borderColor: colors.accent,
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

export default function HubSecretsPane({ cfg, onOpenTokens }: {
  cfg: HubConfig;
  /** 跳到「Hub 令牌 · API 密钥库」—— 新增 / 替换密钥只在那里。不传就只显示说明文字。 */
  onOpenTokens?: () => void;
}) {
  const [result, setResult] = useState<HubSecretsResult | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [targets, setTargets] = useState<VaultDistributeTarget[] | null>(null);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [targetEnvName, setTargetEnvName] = useState('');
  const [distributing, setDistributing] = useState(false);
  const [distResults, setDistResults] = useState<VaultDistributeItemResult[]>([]);
  const [distError, setDistError] = useState<string | null>(null);
  const distCtrl = useRef<AbortController | null>(null);
  const [, forceTheme] = useState(0);
  useEffect(() => onThemeChange(() => forceTheme(n => n + 1)), []);
  useEffect(() => () => { distCtrl.current?.abort(); }, []);
  const styles = makeStyles();

  useEffect(() => {
    let cancel = false;
    setResult(null);
    void fetchHubSecrets(cfg).then(r => { if (!cancel) setResult(r); });
    return () => { cancel = true; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId, reloadKey]);

  const loadTargets = useCallback(async () => {
    setTargetsError(null);
    try {
      const { nodes } = await fetchHubNodes(cfg);
      setTargets(vaultTargetsFromHubNodes(nodes ?? []));
    } catch (e: any) {
      setTargetsError(String(e?.message || '读取节点列表失败'));
    }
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
    setDistResults([]);
    setDistError(null);
    if (targets === null) void loadTargets();
  }, [distributing, expandedKey, loadTargets, targets]);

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
    setDistResults([]);

    try {
      const finalResults = await distributeVaultKeyBatch(
        cfg,
        chosen,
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
    } finally {
      if (distCtrl.current === ctrl) {
        distCtrl.current = null;
        setDistributing(false);
      }
    }
  }, [cfg, distributing, selectedIds, targetEnvName, targets]);

  const retry = useCallback(() => setReloadKey(k => k + 1), []);
  const view = hubSecretsView(result);

  return (
    <View testID="hub-secrets-pane" style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>ANet Hub 环境变量 / 密钥</Text>
        <Text style={styles.hint}>
          这一页**只读**：只确认「配没配」并支持一键授权分发到节点/Daemon，值永远不会显示，也不能在这里新增或替换。
        </Text>
      </View>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollInner}>
        <Pressable
          testID="hub-secrets-open-tokens"
          accessibilityRole="button"
          onPress={onOpenTokens}
          disabled={!onOpenTokens}
          style={styles.entry}
        >
          <Text style={styles.entryTitle}>添加 / 替换密钥 → Hub 令牌</Text>
          <Text style={styles.entryHint}>
            密钥的写入在「Hub 令牌 · API 密钥库」（需要网络所有者或管理员权限）。
            这一页只是回读与授权分发，看到下面没有的 key，就去那一页添加。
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
          return (
            <View key={row.key} testID={`hub-secret-${row.key}`} style={styles.rowCard}>
              <View style={styles.row}>
                <View style={styles.rowMain}>
                  <Text style={styles.keyName}>{row.key}</Text>
                  <Text style={styles.meta}>{when ? `更新于 ${when}` : '更新时间未知'}</Text>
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
                  <Text style={styles.meta}>
                    勾选目标节点或宿主机 Daemon，ANet Hub 将直接单向授权下发（全程不传明文，老节点同样兼容）。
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
                </View>
              ) : null}
            </View>
          );
        }) : null}
      </ScrollView>
    </View>
  );
}
