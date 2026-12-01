import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import {
  fetchHubSecrets,
  fetchNodeSecretRequests,
  fetchSecretGrants,
  runNodeLifecycleAction,
  type BatchSecretGrantCellResult,
  type BatchSecretGrantSummary,
  type HubConfig,
  type HubSecretKey,
  type SecretGrantRecord,
} from './api';
import { scopedSecrets } from './scoped-secrets-api';
import { mergeNodeSecretKeys, nodeSecretsNeedsUpgrade, validSecretInput, validSecretKey, type SecretActivation, type SecretScope, type SecretSnapshot } from './scoped-secrets';
import { GRANT_TTL_PRESETS, vaultDistributionErrorText, type VaultDistributeTarget } from './vault-distribution';
import {
  ALL_GROUPS_FILTER,
  UNGROUPED_FILTER,
  batchCellOutcomeLabel,
  batchLimitErrorText,
  detectBatchResultDrift,
  executeBatchSecretGrantsWithFallback,
  expandGroupToKeys,
  extractLegacyCellsForFallback,
  extractRetryableBatchCells,
  extractSecretGroups,
  formatBatchConfirmSummary,
  formatBatchDisabledSubmitLabel,
  formatTtlLabel,
  groupSecretRows,
  mergeBatchRetryResults,
  partitionAndSortBatchResults,
  previewBatchSecretGrants,
  reconcileUnknownBatchCells,
  summarizeBatchResults,
} from './secret-group-batch';
import { getBatchGrantClearEpoch, isBatchGrantInFlight, subscribeBatchGrantStop } from './secret-batch-session';
import {
  SECRET_LIST_SOFT_TIMEOUT_MS,
  secretFormEditable,
  secretListStatusText,
  secretSaveDisabled,
  secretWriteOutcome,
  type SecretHardBlock,
  type SecretListState,
} from './scoped-secrets-ui-model';
import {
  manualRestartCommand, restartChoiceAfterAttempt, restartChoiceAfterSecret, restartChoiceText,
  type RestartChoice,
} from './node-restart-after-secret';
import SecretRequestCard from './SecretRequestCard';
import { useTranslation } from './i18n-react';
import './i18n-scoped-secrets';
import './i18n-provider-management';
import { providerHttpWarning } from './daemon-provider-management-api';
import { colors, spacing, radius, type } from './theme';
import { buttonStyle, buttonTextStyle } from './elevation';

type Props = { cfg: HubConfig; daemonId?: string | null; nodeId?: string | null; nodeRuntimeVersion?: string | null; nodeSecretsCapable?: boolean; secretsHotCapable?: boolean; alias?: string; configUpdateCapable?: boolean | null | undefined; online?: boolean };

function ScopedActionButton({ title, press, disabled = false, testID }: { title: string; press: () => void; disabled?: boolean; testID?: string }) {
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={press} style={[buttonStyle('secondary'), { opacity: disabled ? 0.45 : 1 }]}>
      <Text style={buttonTextStyle('secondary')}>{title}</Text>
    </Pressable>
  );
}

export default function ScopedSecretsSection(props: Props) {
  return <Page key={JSON.stringify([props.cfg.serverUrl, props.cfg.networkId, props.cfg.token, props.daemonId, props.nodeId, props.nodeRuntimeVersion])} {...props} />;
}

function Page({ cfg, daemonId, nodeId, nodeRuntimeVersion, nodeSecretsCapable, secretsHotCapable, alias, configUpdateCapable, online }: Props) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<SecretSnapshot | null>(null);
  const [independentSnap, setIndependentSnap] = useState<SecretSnapshot | null>(null);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  // #5675 PR-2 —— 名称列表读取（listState）与写入提交（writing）完全解耦：
  // 读取名称列表绝不锁住输入框和保存按钮；超过 8 秒没结果立刻停转圈并提示可直接保存新密钥。
  const [listState, setListState] = useState<SecretListState>('idle');
  const [hardBlock, setHardBlock] = useState<SecretHardBlock>(null);
  const [writing, setWriting] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<'muted' | 'running' | 'blocked'>('muted');
  const [activationKind, setActivationKind] = useState<SecretActivation | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  // ANet Hub 密钥库已有键名（仅名称、用途备注与分组，永不含值）：供本节点/宿主机多选免明文授权（跳过选目标步）。
  const [vaultRows, setVaultRows] = useState<HubSecretKey[]>([]);
  const [vaultGroupSupported, setVaultGroupSupported] = useState(false);
  const [vaultGroupFilter, setVaultGroupFilter] = useState<string>(ALL_GROUPS_FILTER);
  const [vaultGrants, setVaultGrants] = useState<SecretGrantRecord[]>([]);
  const [vaultGrantsState, setVaultGrantsState] = useState<'loading' | 'ready' | 'unsupported' | 'error'>('loading');
  const [vaultPickerOpen, setVaultPickerOpen] = useState(false);
  const [selectedVaultKeys, setSelectedVaultKeys] = useState<string[]>([]);
  const [showAllVaultConfirmKeys, setShowAllVaultConfirmKeys] = useState(false);
  const [showVaultSuccessRows, setShowVaultSuccessRows] = useState(false);
  const [vaultAliasInput, setVaultAliasInput] = useState('');
  const [vaultTtlSeconds, setVaultTtlSeconds] = useState<number | null>(null);
  const [vaultBatchBusy, setVaultBatchBusy] = useState(false);
  const [vaultBatchProgress, setVaultBatchProgress] = useState<string | null>(null);
  const [vaultBatchError, setVaultBatchError] = useState<string | null>(null);
  const [vaultBatchOutcome, setVaultBatchOutcome] = useState<{
    summary: BatchSecretGrantSummary;
    results: BatchSecretGrantCellResult[];
    drift: boolean;
    ttlSeconds: number | null;
    hasUncertain: boolean;
    preSubmitGrants: readonly SecretGrantRecord[] | null;
    submittedAt: number;
    reconcileReadyAt: number | null;
  } | null>(null);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const vaultBusyLock = useRef(false);
  // #4827 —— agent 举手要的 key：卡片级 saving/saved 状态（写完整份刷新后由 pending 消失体现）。
  const [requestSaving, setRequestSaving] = useState<string | null>(null);
  // #4827 —— REST GET /secrets 只回 pending（字段缺省 = 无）；MCP 轮询端点不带它。
  const [pendingRest, setPendingRest] = useState<{ key: string; label?: string }[]>([]);
  // #1511 / #5505 —— 保存/删除后统一在密钥页给重启闭环（倒计时自动重启或可照抄命令）。
  const [restartChoice, setRestartChoice] = useState<RestartChoice | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const restartTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const listCtrl = useRef<AbortController | null>(null);
  const writeCtrl = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  const supported = !!(daemonId || nodeId) && !!cfg.networkId;
  const independent = !!nodeId && !daemonId;
  const upgradeRequired = independent && nodeSecretsCapable !== true
    && (nodeRuntimeVersion == null || nodeSecretsNeedsUpgrade(nodeRuntimeVersion));

  const clearRestartTimer = useCallback(() => {
    if (restartTimer.current) { clearInterval(restartTimer.current); restartTimer.current = null; }
  }, []);

  const dispatchRestartNow = useCallback(async (planned: RestartChoice) => {
    if (!nodeId) return;
    clearRestartTimer();
    if (mounted.current) setCountdown(null);
    const r = await runNodeLifecycleAction(cfg, 'restart_node', { node_id: nodeId, alias: alias ?? '' });
    if (!mounted.current) return;
    setRestartChoice(prev => restartChoiceAfterAttempt(prev ?? planned, r.ok ? { ok: true } : r, alias));
  }, [alias, cfg, clearRestartTimer, nodeId]);

  const offerRestartAfterSave = useCallback(() => {
    if (!nodeId) return;
    const planned = restartChoiceAfterSecret({ configUpdateCapable, online: online ?? false, alias });
    setRestartChoice(planned);
    if (planned.kind !== 'scheduled') { setCountdown(null); return; }
    clearRestartTimer();
    setCountdown(planned.countdownSeconds);
    let left = planned.countdownSeconds;
    restartTimer.current = setInterval(() => {
      left -= 1;
      if (left > 0) { if (mounted.current) setCountdown(left); return; }
      void dispatchRestartNow(planned);
    }, 1000);
  }, [alias, clearRestartTimer, configUpdateCapable, dispatchRestartNow, nodeId, online]);

  const cancelScheduledRestart = useCallback(() => {
    clearRestartTimer();
    if (mounted.current) setCountdown(null);
    setRestartChoice({ kind: 'manual', command: manualRestartCommand(alias) });
  }, [alias, clearRestartTimer]);

  const applyWriteOutcome = useCallback((
    activation: SecretActivation | undefined,
    action: 'put' | 'delete',
    isIndependentScope: boolean,
  ) => {
    const outcome = secretWriteOutcome(activation, action, isIndependentScope);
    setActivationKind(outcome.kind);
    setNoticeTone(outcome.tone);
    setNotice(outcome.text ?? (outcome.i18nKey ? t(outcome.i18nKey) : ''));
    if (outcome.shouldOfferRestart) {
      offerRestartAfterSave();
    } else {
      clearRestartTimer();
      setCountdown(null);
      setRestartChoice(null);
    }
  }, [clearRestartTimer, offerRestartAfterSave, t]);

  const loadList = async () => {
    if (!supported || upgradeRequired) return;
    listCtrl.current?.abort();
    const ctrl = new AbortController();
    listCtrl.current = ctrl;
    setListState('loading');
    setNotice('');
    setNoticeTone('muted');
    setActivationKind(null);
    setDeleting(null);
    const pendingRead = nodeId ? fetchNodeSecretRequests(cfg, nodeId) : Promise.resolve([]);
    const primaryScope: SecretScope = { networkId: cfg.networkId!, daemonId: daemonId ?? null, nodeId: nodeId ?? null };
    const independentScope: SecretScope = { networkId: cfg.networkId!, daemonId: null, nodeId: nodeId ?? null };

    const result = await scopedSecrets(cfg, primaryScope, ctrl.signal, undefined, { timeoutMs: SECRET_LIST_SOFT_TIMEOUT_MS });
    const extraRead = daemonId && nodeId && nodeSecretsCapable && result.kind === 'ready'
      ? scopedSecrets(cfg, independentScope, ctrl.signal, undefined, { timeoutMs: SECRET_LIST_SOFT_TIMEOUT_MS }).catch(() => null)
      : Promise.resolve(null);
    const extraResult = await extraRead;
    void pendingRead.then(rows => { if (mounted.current) setPendingRest(rows); });
    if (!mounted.current || ctrl.signal.aborted || listCtrl.current !== ctrl) return;
    listCtrl.current = null;

    if (extraResult && extraResult.kind === 'ready') setIndependentSnap(extraResult.snapshot);
    else if (!daemonId) setIndependentSnap(null);

    if (result.kind === 'ready') {
      setHardBlock(null);
      setSnapshot(result.snapshot);
      setListState('ready');
    } else if (result.kind === 'unsupported' || result.kind === 'forbidden') {
      setSnapshot(null);
      setHardBlock(result.kind);
      setListState('error');
      setNotice(t(result.kind === 'unsupported' && independent ? 'scopedSecrets.nodeUnsupported' : `scopedSecrets.${result.kind}`));
    } else {
      // 超时 / 未确认（节点正在忙）：停止转圈、不锁输入框和保存按钮，允许直接保存新密钥。
      setHardBlock(null);
      setListState('timed_out');
    }
  };

  const resolveRevisionForWrite = async (scope: SecretScope, signal: AbortSignal, knownRev?: number): Promise<{ ok: true; revision: number } | { ok: false; kind: string }> => {
    if (typeof knownRev === 'number' && Number.isSafeInteger(knownRev) && knownRev >= 0) {
      return { ok: true, revision: knownRev };
    }
    const listed = await scopedSecrets(cfg, scope, signal);
    if (listed.kind === 'ready') return { ok: true, revision: listed.snapshot.revision };
    return { ok: false, kind: listed.kind };
  };

  const runWrite = async (
    write:
      | { action: 'put'; key: string; value: string; revision?: number; fromVault?: false }
      | { action: 'put'; key: string; fromVault: true; vaultKey?: string; revision?: number }
      | { action: 'delete'; key: string; revision?: number },
    targetIndependent = false,
  ) => {
    if (!supported || upgradeRequired || writeCtrl.current) return;
    listCtrl.current?.abort();
    listCtrl.current = null;
    const ctrl = new AbortController();
    writeCtrl.current = ctrl;
    setWriting(true);
    setNotice('');
    setNoticeTone('muted');
    setActivationKind(null);
    setDeleting(null);
    if (write.action === 'put' && !write.fromVault) setValue('');

    const primaryScope: SecretScope = { networkId: cfg.networkId!, daemonId: daemonId ?? null, nodeId: nodeId ?? null };
    const independentScope: SecretScope = { networkId: cfg.networkId!, daemonId: null, nodeId: nodeId ?? null };
    const scope = targetIndependent ? independentScope : primaryScope;
    const knownRev = write.revision ?? (targetIndependent ? independentSnap?.revision : snapshot?.revision);

    const revRes = await resolveRevisionForWrite(scope, ctrl.signal, knownRev);
    if (!mounted.current || ctrl.signal.aborted) return false;
    if (!revRes.ok) {
      writeCtrl.current = null;
      setWriting(false);
      if (revRes.kind === 'unsupported' || revRes.kind === 'forbidden') {
        setHardBlock(revRes.kind);
        setNotice(t(revRes.kind === 'unsupported' && independent ? 'scopedSecrets.nodeUnsupported' : `scopedSecrets.${revRes.kind}`));
      } else {
        setNotice(t(`scopedSecrets.${revRes.kind === 'cancelled' ? 'unconfirmed' : revRes.kind}`));
      }
      return false;
    }

    const result = await scopedSecrets(
      cfg,
      scope,
      ctrl.signal,
      write.action === 'delete'
        ? { action: 'delete', key: write.key, revision: revRes.revision }
        : write.fromVault
          ? { action: 'put', key: write.key, fromVault: true, ...(write.vaultKey && write.vaultKey !== write.key ? { vaultKey: write.vaultKey } : {}), revision: revRes.revision }
          : { action: 'put', key: write.key, value: write.value, revision: revRes.revision },
    );
    // #5675 PR-3: Daemon 托管节点保存/删除成功后，若子节点在线且支持 node_secrets / hot activation，
    // 发一次仅携带键名的 node_secret_reload 同步刷新 independentSnap 并读取子节点权威 activation。
    const canReloadChild = Boolean(daemonId && nodeId && !targetIndependent && result.kind === 'ready'
      && online !== false && (secretsHotCapable || nodeSecretsCapable));
    const extraRead = canReloadChild
      ? scopedSecrets(cfg, independentScope, ctrl.signal, { action: 'reload', key: write.key }, { timeoutMs: SECRET_LIST_SOFT_TIMEOUT_MS }).catch(() => null)
      : daemonId && nodeId && nodeSecretsCapable && !targetIndependent && result.kind === 'ready'
        ? scopedSecrets(cfg, independentScope, ctrl.signal, undefined, { timeoutMs: SECRET_LIST_SOFT_TIMEOUT_MS }).catch(() => null)
        : Promise.resolve(null);
    const extraResult = await extraRead;
    const pendingRead = nodeId ? fetchNodeSecretRequests(cfg, nodeId) : Promise.resolve([]);
    void pendingRead.then(rows => { if (mounted.current) setPendingRest(rows); });
    if (!mounted.current || ctrl.signal.aborted) return false;

    let writeOk = false;
    if (targetIndependent) {
      if (result.kind === 'ready') {
        writeOk = true;
        setIndependentSnap(result.snapshot);
        applyWriteOutcome(result.snapshot.activation, write.action, true);
      } else {
        setNotice(t(`scopedSecrets.${result.kind === 'cancelled' ? 'unconfirmed' : result.kind}`));
      }
    } else {
      if (extraResult && extraResult.kind === 'ready') setIndependentSnap(extraResult.snapshot);
      else if (!daemonId) setIndependentSnap(null);
      if (result.kind === 'ready') {
        writeOk = true;
        setHardBlock(null);
        setSnapshot(result.snapshot);
        setListState('ready');
        const effectiveActivation = (canReloadChild && extraResult && extraResult.kind === 'ready')
          ? extraResult.snapshot.activation
          : result.snapshot.activation;
        applyWriteOutcome(effectiveActivation, write.action, independent);
      } else {
        if (result.kind === 'unsupported' || result.kind === 'forbidden') setHardBlock(result.kind);
        if (result.kind === 'vault_key_missing' || result.kind === 'vault_unavailable') {
          setNoticeTone('blocked');
          setNotice(vaultDistributionErrorText(result.kind));
        } else {
          setNotice(t(result.kind === 'unsupported' && independent ? 'scopedSecrets.nodeUnsupported' : `scopedSecrets.${result.kind === 'cancelled' ? 'unconfirmed' : result.kind}`));
        }
      }
    }
    writeCtrl.current = null;
    setWriting(false);
    return writeOk;
  };

  const refreshVaultCatalog = useCallback(() => {
    if (!cfg.networkId) return;
    setVaultGrantsState('loading');
    void Promise.all([
      fetchHubSecrets(cfg, { includeGrants: true }),
      fetchSecretGrants(cfg).catch(() => ({ ok: false as const, error: '读不到现有授权，请重试' })),
    ]).then(([secRes, grantRes]) => {
      if (!mounted.current) return;
      if (secRes.ok) {
        setVaultRows(secRes.keys.filter(k => k && validSecretKey(k.key)).sort((a, b) => a.key.localeCompare(b.key)));
        setVaultGroupSupported(secRes.groupSupported === true);
      }
      if (grantRes.ok) {
        setVaultGrants(grantRes.grants);
        setVaultGrantsState('ready');
      } else if ('unsupported' in grantRes && grantRes.unsupported) {
        setVaultGrants([]);
        setVaultGrantsState('unsupported');
      } else {
        setVaultGrants([]);
        setVaultGrantsState('error');
      }
    }).catch(() => {
      if (mounted.current) setVaultGrantsState('error');
    });
  }, [cfg]);

  useEffect(() => {
    mounted.current = true;
    void loadList();
    refreshVaultCatalog();
    return () => {
      mounted.current = false;
      clearRestartTimer();
      listCtrl.current?.abort();
      writeCtrl.current?.abort();
    };
  }, []);

  const currentVaultTarget = useMemo<VaultDistributeTarget | null>(() => {
    if (nodeId) {
      return {
        id: `node:${nodeId}`,
        kind: 'node',
        nodeId,
        alias: alias || nodeId,
        daemonId: daemonId ?? null,
      };
    }
    if (daemonId) {
      return {
        id: `daemon:${daemonId}`,
        kind: 'daemon',
        nodeId: daemonId,
        alias: alias || daemonId,
        daemonId: null,
      };
    }
    return null;
  }, [alias, daemonId, nodeId]);

  const vaultGroupMeta = useMemo(
    () => (vaultGroupSupported ? extractSecretGroups(vaultRows) : { groups: [], ungroupedCount: 0 }),
    [vaultGroupSupported, vaultRows],
  );
  const vaultSections = useMemo(() => {
    if (!vaultGroupSupported) return [{ id: '__flat__', label: '', isUngrouped: false, rows: vaultRows }];
    return groupSecretRows(vaultRows, vaultGroupFilter);
  }, [vaultGroupFilter, vaultGroupSupported, vaultRows]);
  const vaultDescriptions = useMemo(() => {
    const out: Record<string, string> = {};
    for (const r of vaultRows) {
      if (typeof r.description === 'string' && r.description.trim()) out[r.key] = r.description.trim();
    }
    return out;
  }, [vaultRows]);
  const singleSelectedVaultKey = selectedVaultKeys.length === 1 ? selectedVaultKeys[0] : null;
  const vaultLimitError = useMemo(() => batchLimitErrorText(selectedVaultKeys.length, 1), [selectedVaultKeys.length]);
  const vaultPreview = useMemo(
    () => (currentVaultTarget && selectedVaultKeys.length > 0
      ? previewBatchSecretGrants(selectedVaultKeys, [currentVaultTarget], [currentVaultTarget], vaultGrants)
      : null),
    [currentVaultTarget, selectedVaultKeys, vaultGrants],
  );
  const vaultRetryable = useMemo(
    () => (vaultBatchOutcome ? extractRetryableBatchCells(vaultBatchOutcome.results) : null),
    [vaultBatchOutcome],
  );

  const toggleVaultKey = useCallback((vk: string) => {
    setVaultBatchError(null);
    setVaultBatchOutcome(null);
    setSelectedVaultKeys(prev => {
      const next = prev.includes(vk) ? prev.filter(k => k !== vk) : [...prev, vk];
      if (next.length === 1) setVaultAliasInput(next[0]);
      else setVaultAliasInput('');
      return next;
    });
  }, []);

  const toggleVaultGroupKeys = useCallback((groupId: string) => {
    const keys = expandGroupToKeys(vaultRows, groupId);
    if (keys.length === 0) return;
    setVaultBatchError(null);
    setVaultBatchOutcome(null);
    setSelectedVaultKeys(prev => {
      const allSelected = keys.every(k => prev.includes(k));
      const next = allSelected ? prev.filter(k => !keys.includes(k)) : [...new Set([...prev, ...keys])];
      if (next.length === 1) setVaultAliasInput(next[0]);
      else setVaultAliasInput('');
      return next;
    });
  }, [vaultRows]);

  const applyVaultBatchGrant = useCallback(async (retryFromOutcome?: NonNullable<typeof vaultBatchOutcome>) => {
    if (!currentVaultTarget || vaultBusyLock.current || vaultBatchBusy || writing) return;
    if (isBatchGrantInFlight(cfg)) {
      setVaultBatchError('当前网络正在执行另一笔批量授权，请等待完成后再试');
      return;
    }

    const isRetry = Boolean(retryFromOutcome);
    const priorResults = retryFromOutcome?.results ?? null;
    const retryInfo = retryFromOutcome ? extractRetryableBatchCells(retryFromOutcome.results) : null;
    const legacyPushOnlyKeys = retryInfo
      ? retryInfo.legacyPushRetryCells.map(c => c.vault_key)
      : [];
    const grantKeysToRun = retryInfo
      ? retryInfo.cellGroups.flatMap(g => g.vaultKeys)
      : selectedVaultKeys;

    if (grantKeysToRun.length === 0 && legacyPushOnlyKeys.length === 0) return;

    // 仅选 1 个密钥且用户主动修改了目标环境变量名时，走单条自定义变量名通道。
    const customSingleTargetKey = !isRetry && grantKeysToRun.length === 1 ? (vaultAliasInput.trim() || grantKeysToRun[0]) : null;
    if (customSingleTargetKey && customSingleTargetKey !== grantKeysToRun[0]) {
      if (!validSecretKey(customSingleTargetKey)) {
        setNoticeTone('blocked');
        setNotice(t('scopedSecrets.invalid'));
        return;
      }
      vaultBusyLock.current = true;
      try {
        await runWrite({
          action: 'put',
          key: customSingleTargetKey,
          fromVault: true,
          vaultKey: grantKeysToRun[0],
        });
        if (mounted.current) {
          setSelectedVaultKeys([]);
          setVaultAliasInput('');
          refreshVaultCatalog();
        }
      } finally {
        vaultBusyLock.current = false;
      }
      return;
    }

    if (!isRetry && (vaultGrantsState === 'error' || vaultGrantsState === 'loading')) {
      setVaultBatchError('读不到现有授权，请先点击重新读取后再授权');
      return;
    }

    if (grantKeysToRun.length > 0) {
      const limErr = batchLimitErrorText(grantKeysToRun.length, 1);
      if (limErr) {
        setVaultBatchError(limErr);
        return;
      }
    }

    const effectiveTtl = isRetry ? (retryFromOutcome?.ttlSeconds ?? null) : vaultTtlSeconds;
    const preSubmitGrants = isRetry
      ? (retryFromOutcome?.preSubmitGrants ?? null)
      : (vaultGrantsState === 'ready' ? vaultGrants : null);
    const previewSnapshot = !isRetry
      ? previewBatchSecretGrants(grantKeysToRun, [currentVaultTarget], [currentVaultTarget], vaultGrants)
      : null;
    if (!isRetry && vaultGrantsState === 'ready' && previewSnapshot && previewSnapshot.toCreate === 0) return;

    const jobEpoch = getBatchGrantClearEpoch();
    const shouldStop = () => !mounted.current || jobEpoch !== getBatchGrantClearEpoch();
    const submittedAt = Date.now();

    vaultBusyLock.current = true;
    setVaultBatchBusy(true);
    setShowVaultSuccessRows(false);
    setVaultBatchProgress(
      grantKeysToRun.length === 0
        ? `正在重试旧版节点推送（${legacyPushOnlyKeys.length} 项）…`
        : `正在授权 ${grantKeysToRun.length} 把密钥…`,
    );
    setVaultBatchError(null);
    if (!isRetry) setVaultBatchOutcome(null);
    try {
      let workingResults: BatchSecretGrantCellResult[] = [];
      let usedReconciled = false;
      let hasUncertain = false;
      let reconcileReadyAt: number | null = null;

      if (grantKeysToRun.length > 0) {
        const execRes = await executeBatchSecretGrantsWithFallback(
          cfg,
          {
            vaultKeys: grantKeysToRun,
            targets: [currentVaultTarget],
            ttlSeconds: effectiveTtl,
            preSubmitGrants,
            submittedAtMs: submittedAt,
          },
          undefined,
          {
            onProgress: p => {
              if (shouldStop()) return;
              if (p.label) setVaultBatchProgress(p.label);
            },
            shouldStop,
            subscribeStop: subscribeBatchGrantStop,
          },
        );
        if (shouldStop() || (!execRes.ok && execRes.stopped)) return;

        workingResults = execRes.ok
          ? [...execRes.results]
          : (execRes.partial ? [...execRes.partial.results] : []);
        usedReconciled = execRes.reconciled === true;
        hasUncertain = execRes.hasUncertain === true;
        reconcileReadyAt = execRes.reconcileReadyAt ?? null;
        if (!execRes.ok) {
          setVaultBatchError(execRes.error);
          if (!execRes.partial && legacyPushOnlyKeys.length === 0) return;
        }
      }

      // 契约第 2 & 7 条：
      //  - 对本轮新建/核对出的旧版节点执行兼容推送，推送失败回写为 legacy_push_failed；
      //  - 对重试中的 legacy_push_failed 项只重做推送（绝不再调授权接口），推送成功才算成功！
      const legacyFromGrant = extractLegacyCellsForFallback(workingResults);
      const legacyPushOnlySet = new Set(legacyPushOnlyKeys);
      const allLegacyKeysToPush = [...new Set([
        ...legacyFromGrant.map(c => c.vault_key),
        ...legacyPushOnlyKeys,
      ])];
      if (allLegacyKeysToPush.length > 0 && !shouldStop()) {
        const pushResultByKey = new Map<string, boolean>();
        for (const vk of allLegacyKeysToPush) {
          if (shouldStop()) break;
          setVaultBatchProgress(`正在同步旧版节点（${vk}）…`);
          const ok = await runWrite({ action: 'put', key: vk, fromVault: true });
          pushResultByKey.set(vk, ok === true);
        }
        if (shouldStop()) return;

        workingResults = workingResults.map(c => {
          if (!c.legacy || !pushResultByKey.has(c.vault_key)) return c;
          const ok = pushResultByKey.get(c.vault_key) === true;
          return ok
            ? c
            : { ...c, ok: false, created: false, legacy: true, error: 'legacy_push_failed', message: '旧版节点推送未确认，请重试' };
        });

        // 将仅重推的 legacy_push_failed 格写入本轮结果
        for (const vk of legacyPushOnlySet) {
          const ok = pushResultByKey.get(vk) === true;
          workingResults.push(ok
            ? {
              vault_key: vk,
              target_type: currentVaultTarget.kind,
              target_id: currentVaultTarget.nodeId,
              ok: true,
              created: true,
              legacy: true,
            }
            : {
              vault_key: vk,
              target_type: currentVaultTarget.kind,
              target_id: currentVaultTarget.nodeId,
              ok: false,
              created: false,
              legacy: true,
              error: 'legacy_push_failed',
              message: '旧版节点推送未确认，请重试',
            });
        }
      }
      if (shouldStop()) return;

      const finalResults = priorResults
        ? mergeBatchRetryResults(priorResults, workingResults)
        : workingResults;
      const finalSummary = summarizeBatchResults(finalResults);
      const drift = Boolean(!isRetry && previewSnapshot && vaultGrantsState === 'ready' && !usedReconciled && detectBatchResultDrift(previewSnapshot, finalSummary));
      setVaultBatchOutcome({
        summary: finalSummary,
        results: finalResults,
        drift,
        ttlSeconds: effectiveTtl,
        hasUncertain,
        preSubmitGrants,
        submittedAt,
        reconcileReadyAt,
      });
      if (!shouldStop()) {
        refreshVaultCatalog();
        void loadList();
      }
    } finally {
      vaultBusyLock.current = false;
      if (mounted.current) {
        setVaultBatchBusy(false);
        setVaultBatchProgress(null);
      }
    }
  }, [cfg, currentVaultTarget, refreshVaultCatalog, selectedVaultKeys, t, vaultAliasInput, vaultBatchBusy, vaultGrants, vaultGrantsState, vaultTtlSeconds, writing]);

  const reconcileVaultBatchOutcome = useCallback(async () => {
    if (!currentVaultTarget || !vaultBatchOutcome || vaultBatchBusy) return;
    const uncertainCells = vaultBatchOutcome.results
      .filter(r => r.reconciled === 'uncertain' || r.error === 'reconcile_uncertain')
      .map(r => ({ vaultKey: r.vault_key, target: currentVaultTarget }));
    if (uncertainCells.length === 0) return;

    const jobEpoch = getBatchGrantClearEpoch();
    const shouldStop = () => !mounted.current || jobEpoch !== getBatchGrantClearEpoch();

    setVaultBatchBusy(true);
    setVaultBatchProgress('正在重新核对服务端状态…');
    try {
      const rec = await reconcileUnknownBatchCells(cfg, uncertainCells, {
        preSubmitGrants: vaultBatchOutcome.preSubmitGrants,
        submittedAtMs: vaultBatchOutcome.submittedAt,
      });
      if (shouldStop()) return;

      let reconciledResults = [...rec.results];
      // 核对出已生效的旧版节点必须补推送
      const legacyToPush = extractLegacyCellsForFallback(reconciledResults);
      if (legacyToPush.length > 0 && !shouldStop()) {
        const failedSet = new Set<string>();
        for (const cell of legacyToPush) {
          if (shouldStop()) break;
          setVaultBatchProgress(`正在为核对生效的旧版节点补推 ${cell.vault_key}…`);
          const ok = await runWrite({ action: 'put', key: cell.vault_key, fromVault: true });
          if (!ok) failedSet.add(cell.vault_key);
        }
        if (shouldStop()) return;
        if (failedSet.size > 0) {
          reconciledResults = reconciledResults.map(c =>
            c.legacy && failedSet.has(c.vault_key)
              ? { ...c, ok: false, created: false, legacy: true, error: 'legacy_push_failed', message: '旧版节点推送未确认，请重试' }
              : c,
          );
        }
      }

      const merged = mergeBatchRetryResults(vaultBatchOutcome.results, reconciledResults);
      const summary = summarizeBatchResults(merged);
      setVaultBatchOutcome({
        ...vaultBatchOutcome,
        results: merged,
        summary,
        hasUncertain: rec.hasUncertain,
        reconcileReadyAt: rec.reconcileReadyAt,
      });
      setVaultBatchError(rec.hasUncertain
        ? (rec.reconcileReadyAt
          ? '服务端批量写入可能尚未结束（最长约 20 秒），请满 25 秒后再点「重新核对」'
          : '暂时仍连不上服务端，请检查网络后再点「重新核对」')
        : null);
    } finally {
      if (mounted.current) {
        setVaultBatchBusy(false);
        setVaultBatchProgress(null);
      }
    }
  }, [cfg, currentVaultTarget, vaultBatchBusy, vaultBatchOutcome]);

  const displayedKeys = snapshot ? mergeNodeSecretKeys(snapshot.keys, independentSnap?.keys ?? []) : [];
  const formEditable = secretFormEditable({ writing, hardBlock });
  const saveDisabled = secretSaveDisabled({ writing, hardBlock });
  const listStatus = secretListStatusText(listState);
  const fieldStyle = (id: string) => ({
    borderWidth: 1,
    borderColor: focusedField === id ? colors.accent : colors.border,
    borderRadius: radius.sm,
    padding: spacing.sm,
    color: colors.text,
    fontSize: type.body,
    backgroundColor: colors.bg,
    outlineStyle: 'none',
  }) as any;
  const isCustomSingleAlias = Boolean(singleSelectedVaultKey && vaultAliasInput.trim() && vaultAliasInput.trim() !== singleSelectedVaultKey);
  const vaultGrantsBlocked = !isCustomSingleAlias && (vaultGrantsState === 'error' || vaultGrantsState === 'loading');
  const vaultNothingToCreate = Boolean(vaultGrantsState === 'ready' && vaultPreview && vaultPreview.toCreate === 0 && !isCustomSingleAlias);
  const vaultSubmitDisabled = saveDisabled || vaultBatchBusy || vaultGrantsBlocked || Boolean(vaultLimitError) || vaultNothingToCreate;
  const vaultOutcomePartitioned = useMemo(
    () => (vaultBatchOutcome ? partitionAndSortBatchResults(vaultBatchOutcome.results) : { attentionRows: [], successRows: [] }),
    [vaultBatchOutcome],
  );
  const visibleConfirmVaultKeys = showAllVaultConfirmKeys ? selectedVaultKeys : selectedVaultKeys.slice(0, 8);
  const hiddenConfirmVaultKeyCount = Math.max(0, selectedVaultKeys.length - visibleConfirmVaultKeys.length);

  return <View testID="scoped-secrets" style={{ gap: spacing.md }}>
    <Text style={{ fontSize: type.title, fontWeight: '600', color: colors.text }}>{t('scopedSecrets.title')}</Text>
    <Text style={{ color: colors.textMuted }}>{t(independent ? 'scopedSecrets.nodeIndependent' : nodeId ? 'scopedSecrets.node' : 'scopedSecrets.daemon')}</Text>
    <Text style={{ color: colors.textMuted, fontSize: type.small }}>{t(secretsHotCapable ? 'scopedSecrets.nodeHotBoundary' : independent ? 'scopedSecrets.nodeBoundary' : 'scopedSecrets.boundary')}</Text>
    {providerHttpWarning(cfg.serverUrl) ? <Text style={{ color: colors.textMuted }}>{t('providerManagement.httpWarning')}</Text> : null}
    {!supported ? <Text>{t('scopedSecrets.unbound')}</Text> : upgradeRequired ? <View testID="scoped-secret-upgrade" style={{ gap: spacing.sm }}>
      <Text style={{ color: colors.text }}>{t('scopedSecrets.nodeRuntimeVersion', { version: nodeRuntimeVersion! })}</Text>
      <Text style={{ color: colors.textMuted }}>{t('scopedSecrets.nodeUnsupported')}</Text>
    </View> : <>
      <ScopedActionButton title={t('scopedSecrets.refresh')} testID="scoped-secret-refresh" disabled={writing || listState === 'loading'} press={() => void loadList()} />
      {writing ? <View style={{ flexDirection: 'row', gap: spacing.sm, alignItems: 'center' }}><ActivityIndicator color={colors.textMuted}/><Text style={{color:colors.textMuted}}>{t(independent ? 'scopedSecrets.nodeSaving' : 'scopedSecrets.saving')}</Text></View> : null}
      {restartChoice ? <View testID="node-secrets-restart-choice" style={{ borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.sm, gap: spacing.xs }}>
        <Text testID={`node-secrets-restart-${restartChoice.kind}`} style={{ color: restartChoice.kind === 'busy' ? colors.blocked : colors.textSecondary, fontSize: type.small }}>
          {restartChoiceText(restartChoice)}{countdown !== null ? `（剩余 ${countdown} 秒）` : ''}
        </Text>
        {countdown !== null ? <View style={{ flexDirection: 'row', gap: spacing.md }}>
          <Pressable testID="node-secrets-restart-now" disabled={writing} onPress={() => void dispatchRestartNow(restartChoice)}>
            <Text style={{ color: colors.accent, fontSize: type.small }}>立即重启</Text>
          </Pressable>
          <Pressable testID="node-secrets-restart-cancel" disabled={writing} onPress={cancelScheduledRestart}>
            <Text style={{ color: colors.textMuted, fontSize: type.small }}>取消重启</Text>
          </Pressable>
        </View> : null}
      </View> : null}
      {[...pendingRest, ...(snapshot?.pending ?? [])].filter((p, i, all) => all.findIndex(x => x.key === p.key) === i)
        .filter(p => !displayedKeys.some(k => k.key === p.key && k.source === (nodeId ? 'node' : 'daemon'))).map(p => <SecretRequestCard
          key={p.key}
          testID={`secret-request-${p.key}`}
          request={{ key: p.key, ...(p.label ? { label: p.label } : {}) }}
          phase={requestSaving === p.key ? 'saving' : 'idle'}
          onSave={v => {
            setRequestSaving(p.key);
            void runWrite({ action: 'put', key: p.key, value: v, ...(snapshot ? { revision: snapshot.revision } : {}) }).finally(() => setRequestSaving(null));
          }}
        />)}
      {listState === 'loading' ? (
        <View testID="scoped-secret-list-status" style={{ flexDirection: 'row', gap: spacing.sm, alignItems: 'center', borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md }}>
          <ActivityIndicator size="small" color={colors.textMuted} />
          <Text style={{ color: colors.textMuted, fontSize: type.small }}>{listStatus}</Text>
        </View>
      ) : listState === 'timed_out' ? (
        <View testID="scoped-secret-list-status" style={{ borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md }}>
          <Text style={{ color: colors.blocked, fontSize: type.small }}>{listStatus}</Text>
        </View>
      ) : snapshot ? <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, gap: spacing.sm }}>
        {!displayedKeys.length ? <Text style={{ color: colors.textMuted }}>{t('scopedSecrets.empty')}</Text> : displayedKeys.map(item => <View key={item.key} style={{ gap: spacing.xs }}>
          <Text style={{ color: colors.text }}>{item.key}</Text><Text style={{ color: colors.textMuted, fontSize: type.small }}>{t(item.source === 'node' ? 'scopedSecrets.sourceNode' : nodeId ? 'scopedSecrets.sourceDaemon' : 'scopedSecrets.sourceOwnDaemon')}</Text>
          {item.source === (nodeId ? 'node' : 'daemon') ? <ScopedActionButton title={t(deleting === item.key ? 'scopedSecrets.confirmDelete' : 'scopedSecrets.delete')} disabled={writing} press={() => {
            if (deleting === item.key) {
              if (item.independentOnly && independentSnap) {
                void runWrite({ action: 'delete', key: item.key, revision: independentSnap.revision }, true);
              } else {
                void runWrite({ action: 'delete', key: item.key, revision: snapshot.revision });
              }
            } else setDeleting(item.key);
          }} /> : null}
        </View>)}
      </View> : null}
      {vaultRows.length > 0 && formEditable ? (
        <View testID="scoped-secret-vault-import" style={{ borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, gap: spacing.sm }}>
          <Pressable
            testID="scoped-secret-vault-toggle"
            accessibilityRole="button"
            onPress={() => setVaultPickerOpen(o => !o)}
            style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}
          >
            <Text style={{ color: colors.text, fontWeight: '600', fontSize: type.body }}>
              从密钥库选择授权（{vaultRows.length} 把可用）
            </Text>
            <Text style={{ color: colors.accent, fontSize: type.small }}>
              {vaultPickerOpen ? '收起' : '展开选择'}
            </Text>
          </Pressable>
          {vaultPickerOpen ? (
            <View style={{ gap: spacing.sm }}>
              <Text style={{ color: colors.textMuted, fontSize: type.small }}>
                勾选一个或多个密钥，直接授权给当前{nodeId ? '节点' : '机器'}，不用复制密钥值。
              </Text>

              {vaultGroupSupported ? (
                <View testID="scoped-secret-vault-group-filters" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
                  {[
                    { id: ALL_GROUPS_FILTER, label: `全部 (${vaultRows.length})` },
                    ...vaultGroupMeta.groups.map(g => ({ id: g.name, label: `${g.name} (${g.count})` })),
                    ...(vaultGroupMeta.ungroupedCount > 0 ? [{ id: UNGROUPED_FILTER, label: `未分组 (${vaultGroupMeta.ungroupedCount})` }] : []),
                  ].map(chip => {
                    const active = vaultGroupFilter === chip.id;
                    return (
                      <Pressable
                        key={chip.id}
                        accessibilityRole="button"
                        onPress={() => setVaultGroupFilter(chip.id)}
                        style={{
                          minHeight: 28,
                          paddingHorizontal: 10,
                          paddingVertical: 4,
                          borderRadius: radius.pill,
                          borderWidth: 1,
                          borderColor: active ? colors.accent : colors.border,
                          backgroundColor: active ? colors.tonalBg : colors.bg,
                          justifyContent: 'center',
                          alignItems: 'center',
                        }}
                      >
                        <Text style={{ color: active ? colors.accent : colors.textSecondary, fontSize: type.small, lineHeight: 17, fontWeight: active ? '600' : '400', includeFontPadding: false }}>
                          {chip.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {vaultSections.map(sec => {
                const secKeys = sec.rows.map(r => r.key);
                const allSecSelected = secKeys.length > 0 && secKeys.every(k => selectedVaultKeys.includes(k));
                return (
                  <View key={sec.id} style={{ gap: spacing.xs }}>
                    {sec.label ? (
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={{ color: colors.textSecondary, fontSize: type.small, fontWeight: '600' }}>
                          {sec.label} · {sec.rows.length} 把
                        </Text>
                        <Pressable
                          testID={`scoped-secret-vault-group-all-${sec.id}`}
                          accessibilityRole="button"
                          disabled={writing || vaultBatchBusy}
                          onPress={() => toggleVaultGroupKeys(sec.id)}
                        >
                          <Text style={{ color: colors.accent, fontSize: type.small }}>
                            {allSecSelected ? '取消整组' : '整组全选'}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
                      {sec.rows.map(row => {
                        const active = selectedVaultKeys.includes(row.key);
                        return (
                          <Pressable
                            key={row.key}
                            testID={`scoped-secret-vault-key-${row.key}`}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked: active }}
                            disabled={writing || vaultBatchBusy}
                            onPress={() => toggleVaultKey(row.key)}
                            style={{
                              minHeight: 30,
                              paddingHorizontal: spacing.sm,
                              paddingVertical: 5,
                              borderRadius: radius.sm,
                              borderWidth: 1,
                              borderColor: active ? colors.accent : colors.border,
                              backgroundColor: active ? colors.accent : colors.bg,
                              justifyContent: 'center',
                              alignItems: 'center',
                            }}
                          >
                            <Text style={{ color: active ? colors.onAccent : colors.text, fontSize: type.small, lineHeight: 17, includeFontPadding: false }}>
                              {active ? '✓ ' : ''}{row.key}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                );
              })}

              {/* 确认区（跳过选目标步，明确列出已选密钥名与快照边界） */}
              {selectedVaultKeys.length > 0 ? (
                <View testID="scoped-secret-vault-confirm-box" style={{ gap: spacing.sm, paddingTop: spacing.sm, borderTopWidth: 1, borderTopColor: colors.border }}>
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: colors.textSecondary, fontSize: type.small, fontWeight: '600' }}>
                      即将授权的密钥（{selectedVaultKeys.length} 把）
                    </Text>
                    <View testID="scoped-secret-vault-selected-list" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                      {visibleConfirmVaultKeys.map(k => (
                        <View key={k} style={{ minHeight: 24, paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill, backgroundColor: colors.tonalBg, justifyContent: 'center', alignItems: 'center' }}>
                          <Text style={{ color: colors.accent, fontSize: 12, lineHeight: 16, fontWeight: '500', includeFontPadding: false }}>{k}</Text>
                        </View>
                      ))}
                      {hiddenConfirmVaultKeyCount > 0 ? (
                        <Pressable onPress={() => setShowAllVaultConfirmKeys(true)} style={{ justifyContent: 'center' }}>
                          <Text style={{ color: colors.accent, fontSize: 12 }}>展开其余 {hiddenConfirmVaultKeyCount} 把</Text>
                        </Pressable>
                      ) : showAllVaultConfirmKeys && selectedVaultKeys.length > 8 ? (
                        <Pressable onPress={() => setShowAllVaultConfirmKeys(false)} style={{ justifyContent: 'center' }}>
                          <Text style={{ color: colors.textMuted, fontSize: 12 }}>收起</Text>
                        </Pressable>
                      ) : null}
                    </View>
                    <Text testID="scoped-secret-vault-snapshot-note" style={{ color: colors.textMuted, fontSize: 12 }}>
                      以后加进组里的密钥不会自动授权。
                    </Text>
                  </View>

                  {singleSelectedVaultKey && vaultDescriptions[singleSelectedVaultKey] ? (
                    <Text testID={`scoped-secret-vault-desc-${singleSelectedVaultKey}`} style={{ color: colors.textSecondary, fontSize: type.small }}>
                      用途说明：{vaultDescriptions[singleSelectedVaultKey]}
                    </Text>
                  ) : null}

                  <View style={{ gap: spacing.xs }}>
                    <Text style={{ color: colors.textMuted, fontSize: type.small }}>
                      授权有效期（仅对本次新增项生效）：
                    </Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
                      {GRANT_TTL_PRESETS.map(p => {
                        const active = vaultTtlSeconds === p.seconds;
                        return (
                          <Pressable
                            key={p.label}
                            testID={`scoped-secret-vault-ttl-${p.seconds ?? 'forever'}`}
                            disabled={writing || vaultBatchBusy}
                            onPress={() => setVaultTtlSeconds(p.seconds)}
                            style={{
                              minHeight: 28,
                              paddingHorizontal: 11,
                              paddingVertical: 4,
                              borderRadius: radius.pill,
                              borderWidth: 1,
                              borderColor: active ? colors.accent : colors.border,
                              backgroundColor: active ? colors.accent : colors.bg,
                              justifyContent: 'center',
                              alignItems: 'center',
                            }}
                          >
                            <Text style={{ color: active ? colors.onAccent : colors.text, fontSize: type.small, lineHeight: 17, fontWeight: active ? '600' : '400', includeFontPadding: false }}>
                              {p.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  {singleSelectedVaultKey ? (
                    <View style={{ gap: 4 }}>
                      <Text style={{ color: colors.textMuted, fontSize: type.small }}>
                        写入为目标环境变量名（默认同名，单条可按需修改，如 GITHUB_TOKEN）：
                      </Text>
                      <TextInput
                        testID="scoped-secret-vault-alias"
                        value={vaultAliasInput}
                        onChangeText={setVaultAliasInput}
                        onFocus={() => setFocusedField('vault-alias')}
                        onBlur={() => setFocusedField(cur => (cur === 'vault-alias' ? null : cur))}
                        editable={formEditable && !vaultBatchBusy}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        style={fieldStyle('vault-alias')}
                      />
                    </View>
                  ) : null}

                  {vaultGrantsState === 'error' ? (
                    <View testID="scoped-secret-vault-grants-error" style={{ padding: spacing.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.blocked, gap: 4 }}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={{ color: colors.failed, fontSize: type.small, fontWeight: '600' }}>读不到现有授权，请重试</Text>
                        <Pressable onPress={refreshVaultCatalog}>
                          <Text style={{ color: colors.accent, fontSize: type.small }}>重新读取</Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : vaultGrantsState === 'loading' ? (
                    <Text style={{ color: colors.textMuted, fontSize: type.small }}>正在读取现有授权…</Text>
                  ) : vaultPreview ? (
                    <View style={{ padding: spacing.sm, borderRadius: radius.sm, backgroundColor: colors.subtleFill }}>
                      <Text testID="scoped-secret-vault-preview" style={{ color: colors.text, fontSize: type.small, fontWeight: '600', lineHeight: 19 }}>
                        {vaultGrantsState === 'unsupported'
                          ? `即将以旧版兼容模式授权 ${selectedVaultKeys.length} 把密钥`
                          : formatBatchConfirmSummary(vaultPreview)}
                      </Text>
                    </View>
                  ) : null}

                  {vaultBatchProgress ? (
                    <View testID="scoped-secret-vault-progress" style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                      <ActivityIndicator size="small" color={colors.accent} />
                      <Text style={{ color: colors.textSecondary, fontSize: type.small }}>{vaultBatchProgress}</Text>
                    </View>
                  ) : null}

                  {vaultLimitError ? (
                    <Text style={{ color: colors.failed, fontSize: type.small }}>{vaultLimitError}</Text>
                  ) : null}
                  {vaultBatchError ? (
                    <Text style={{ color: colors.failed, fontSize: type.small }}>{vaultBatchError}</Text>
                  ) : null}

                  <View style={{ flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' }}>
                    <Pressable
                      testID="scoped-secret-vault-apply"
                      accessibilityRole="button"
                      accessibilityState={{ disabled: vaultSubmitDisabled }}
                      disabled={vaultSubmitDisabled}
                      onPress={() => void applyVaultBatchGrant()}
                      style={[buttonStyle('primary'), { opacity: vaultSubmitDisabled ? 0.45 : 1 }]}
                    >
                      <Text style={buttonTextStyle('primary')}>
                        {vaultBatchBusy
                          ? '授权中…'
                          : vaultGrantsState === 'error' && !isCustomSingleAlias
                            ? '读不到现有授权'
                            : vaultNothingToCreate && vaultPreview
                              ? formatBatchDisabledSubmitLabel(vaultPreview)
                              : singleSelectedVaultKey
                                ? `确认授权 ${singleSelectedVaultKey}${isCustomSingleAlias ? ` → ${vaultAliasInput.trim()}` : ''}`
                                : `确认授权（新增 ${vaultPreview?.toCreate ?? selectedVaultKeys.length} 项）`}
                      </Text>
                    </Pressable>
                    <ScopedActionButton
                      title="清空选择"
                      testID="scoped-secret-vault-clear"
                      disabled={vaultBatchBusy}
                      press={() => { setSelectedVaultKeys([]); setVaultAliasInput(''); setVaultBatchError(null); setVaultBatchOutcome(null); }}
                    />
                  </View>
                </View>
              ) : null}

              {vaultBatchOutcome ? (
                <View testID="scoped-secret-vault-outcome" style={{ gap: 6, paddingTop: spacing.xs, borderTopWidth: 1, borderTopColor: colors.border }}>
                  {vaultBatchOutcome.drift ? (
                    <Text testID="scoped-secret-vault-drift" style={{ color: colors.blocked, fontSize: 12 }}>
                      实际执行结果和刚才算的不一样，请核对以下明细。
                    </Text>
                  ) : null}
                  <Text style={{ color: colors.running, fontSize: type.small, fontWeight: '600' }}>
                    {[
                      vaultBatchOutcome.summary.created > 0 ? `新增 ${vaultBatchOutcome.summary.created}` : null,
                      (vaultBatchOutcome.summary.applied ?? 0) > 0 ? `已生效 ${vaultBatchOutcome.summary.applied}` : null,
                      vaultBatchOutcome.summary.unchanged > 0 ? `已有不变 ${vaultBatchOutcome.summary.unchanged}` : null,
                      vaultBatchOutcome.summary.conflicts > 0 ? `冲突跳过 ${vaultBatchOutcome.summary.conflicts}` : null,
                      vaultBatchOutcome.summary.failed > 0 ? `失败 ${vaultBatchOutcome.summary.failed}` : null,
                      vaultBatchOutcome.summary.not_attempted > 0 ? `没来得及做 ${vaultBatchOutcome.summary.not_attempted}` : null,
                    ].filter(Boolean).join(' · ') || '本次没有新增授权'}
                  </Text>
                  {vaultBatchOutcome.results.some(r => r.reconcileLegacyUnknown === true) ? (
                    <Text style={{ color: colors.blocked, fontSize: 12 }}>
                      有已生效密钥暂无法判断是否为旧版节点，若未自动生效请手动刷新并核对。
                    </Text>
                  ) : null}
                  {vaultOutcomePartitioned.attentionRows.map((c, idx) => (
                    <Text key={`att-${c.vault_key}-${idx}`} style={{ color: c.error === 'target_env_conflict' || c.error === 'not_attempted' || c.reconciled === 'uncertain' ? colors.blocked : colors.failed, fontSize: type.small }}>
                      · {c.vault_key}：{batchCellOutcomeLabel(c)}
                    </Text>
                  ))}
                  {vaultOutcomePartitioned.successRows.length > 0 ? (
                    <Pressable onPress={() => setShowVaultSuccessRows(v => !v)}>
                      <Text style={{ color: colors.running, fontSize: type.small }}>
                        成功 {vaultOutcomePartitioned.successRows.length} 项（{showVaultSuccessRows ? '收起' : '展开'}）
                      </Text>
                    </Pressable>
                  ) : null}
                  {showVaultSuccessRows ? vaultOutcomePartitioned.successRows.map((c, idx) => (
                    <Text key={`ok-${c.vault_key}-${idx}`} style={{ color: colors.textSecondary, fontSize: type.small }}>
                      · {c.vault_key}：{batchCellOutcomeLabel(c)}
                    </Text>
                  )) : null}
                  {vaultBatchOutcome.hasUncertain ? (
                    <ScopedActionButton
                      title="重新核对"
                      testID="scoped-secret-vault-reconcile"
                      disabled={vaultBatchBusy}
                      press={() => void reconcileVaultBatchOutcome()}
                    />
                  ) : vaultRetryable && vaultRetryable.count > 0 ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' }}>
                      <ScopedActionButton
                        title={`重试失败的 ${vaultRetryable.count} 项`}
                        testID="scoped-secret-vault-retry"
                        disabled={vaultBatchBusy}
                        press={() => void applyVaultBatchGrant(vaultBatchOutcome)}
                      />
                      <Text style={{ color: colors.textMuted, fontSize: 12 }}>
                        沿用原有效期：{formatTtlLabel(vaultBatchOutcome.ttlSeconds)}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
      <Text>{t('scopedSecrets.name')}</Text>
      <TextInput testID="scoped-secret-name" accessibilityLabel={t('scopedSecrets.name')} value={key} onChangeText={setKey} editable={formEditable} autoCapitalize="characters" autoCorrect={false}
        onFocus={() => setFocusedField('manual-name')} onBlur={() => setFocusedField(cur => (cur === 'manual-name' ? null : cur))} style={fieldStyle('manual-name')} />
      <Text>{t('scopedSecrets.value')}</Text>
      <TextInput testID="scoped-secret-value" accessibilityLabel={t('scopedSecrets.value')} value={value} onChangeText={setValue} editable={formEditable} secureTextEntry autoCapitalize="none" autoCorrect={false}
        onFocus={() => setFocusedField('manual-value')} onBlur={() => setFocusedField(cur => (cur === 'manual-value' ? null : cur))} style={fieldStyle('manual-value')} />
      <ScopedActionButton title={t('scopedSecrets.save')} testID="scoped-secret-save" disabled={saveDisabled} press={() => {
        if (!validSecretInput(key.trim(), value)) { setNotice(t('scopedSecrets.invalid')); return; }
        void runWrite({ action: 'put', key: key.trim(), value });
      }} />
      {notice ? (
        <View
          testID={activationKind ? `scoped-secret-activation-${activationKind}` : undefined}
          style={activationKind === 'shadowed' ? { borderWidth: 1, borderColor: colors.blocked, borderRadius: radius.md, padding: spacing.sm } : undefined}
        >
          <Text testID="scoped-secret-notice" style={{ color: noticeTone === 'blocked' ? colors.blocked : noticeTone === 'running' ? colors.running : colors.textMuted }}>
            {notice}
          </Text>
        </View>
      ) : null}
    </>}
  </View>;
}
