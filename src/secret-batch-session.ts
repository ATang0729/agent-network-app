// #5924 PR C — 批量授权进程外会话存储（按账号 profileId/username + serverUrl + networkId 强隔离）：
//   1) 持久化原次有效期 ttlSeconds 与精确目标信息：切页/返回回来后点重试严禁退回默认「永久」，且重试仅发精确失败格（一格不多）；
//   2) 账号强隔离：换账号绝不串数据；登出/切号/切网/清数据（clearSwrMemoryCaches / stopBatchGrantScope）立即置 stop epoch，
//      已发出的那一段不中断，但后续分段、409 重试、老 Hub 逐把逐目标、legacy 推送一律停发且不回写；
//   3) 同账号同网络同步加锁：同一选择连点防重复用原 Promise，不同选择（如节点详情另起一笔）立即抛 BatchGrantBusyError（「正在执行另一笔」），绝不静默复用；
//   4) 超时/断网结果未知时对照提交前快照按格核对，距提交不足 25s 未查到项先标「还不确定」，满 25s 后重读才定「没生效」，核对出旧版节点自动补推送；
//   5) 旧版节点兼容推送结果逐格回写，推送失败绝不计入新增；重试 legacy_push_failed 时只重做推送不再发授权；重试结果自动与上一轮成功结果合并显示。
import {
  friendlyNetworkErrorText,
  revokeSecretGrantApi,
  type BatchSecretGrantCellResult,
  type BatchSecretGrantSummary,
  type HubConfig,
  type SecretDeliveryMode,
  type SecretGrantRecord,
} from './api';
import {
  LEGACY_NO_EXPIRY_CLEANUP_FAILED_MESSAGE,
  LEGACY_NO_EXPIRY_MESSAGE,
  detectBatchResultDrift,
  executeBatchSecretGrantsWithFallback,
  extractLegacyCellsForFallback,
  extractRetryableBatchCells,
  mergeBatchRetryResults,
  reconcileUnknownBatchCells,
  summarizeBatchResults,
  type BatchCellGroup,
  type BatchExecutionProgress,
} from './secret-group-batch';
import {
  distributeVaultKeyBatch,
  type DistributeDeps,
  type ScopedSecretsRunner,
  type VaultDistributeTarget,
} from './vault-distribution';
import { scopedSecrets } from './scoped-secrets-api';
import { registerClearMemoryCacheHook, registerStopScopeHook } from './swr-cache';

export interface LegacyPushCellOutcome {
  ok: boolean;
  error?: string;
}

export interface LegacyPushResult {
  summaryText: string;
  /** keyed by `${vault_key}|${target_type}:${target_id}` */
  cellOutcomes: Record<string, LegacyPushCellOutcome>;
}

export type LegacyPushRunner = (
  legacyCells: readonly BatchSecretGrantCellResult[],
  targetsBySig: ReadonlyMap<string, VaultDistributeTarget>,
  onLegacyProgress: (completed: number, total: number, label: string) => void,
  shouldStop?: () => boolean,
) => Promise<LegacyPushResult>;

export class BatchGrantBusyError extends Error {
  readonly code = 'batch_job_busy';
  constructor(message = '当前网络正在执行另一笔批量授权，请等待完成后再试') {
    super(message);
    this.name = 'BatchGrantBusyError';
  }
}

export interface BatchGrantSessionOutcome {
  usedFallback: boolean;
  summary: BatchSecretGrantSummary;
  results: BatchSecretGrantCellResult[];
  notifiedCount: number;
  legacyProgress: string | null;
}

export interface BatchGrantSessionState {
  phase: 'running' | 'done' | 'failed';
  vaultKeys: string[];
  targetIds: string[];
  targetLabels: Record<string, string>;
  targetsById: Record<string, VaultDistributeTarget>;
  /** 原次授权所选有效期（秒，null 表示永久）；切页回来点重试必须沿用此值。 */
  ttlSeconds: number | null;
  /** 单把密钥改目标变量名时保留该变量名，供重试、核对和旧版补推使用。 */
  targetEnvName: string | null;
  /** 用户明确勾选同意「不支持自动到期仍要永久下发」的旧版目标 ID 列表；重试与核对必须同样遵守。 */
  confirmedLegacyTargetIds: string[];
  deliveryMode: SecretDeliveryMode | null;
  /** 提交前读到的现有授权快照，供核对时准确区分 unchanged 与 created。 */
  preSubmitGrants: readonly SecretGrantRecord[] | null;
  progress: BatchExecutionProgress | null;
  error: string | null;
  outcome: BatchGrantSessionOutcome | null;
  driftFromPreview: boolean;
  reconciled: boolean;
  hasUncertain: boolean;
  /** 25s 结算窗口结束时间戳（ms），供 UI 提示何时可点击重新核对确认「没生效」。 */
  reconcileReadyAt: number | null;
  startedAt: number;
  submittedAt: number;
  finishedAt: number | null;
}

type Listener = (state: BatchGrantSessionState | null) => void;
type ScopeConfig = Pick<HubConfig, 'serverUrl' | 'networkId' | 'profileId' | 'username' | 'token'>;

const sessions = new Map<string, BatchGrantSessionState>();
const inFlight = new Map<string, { signature: string; promise: Promise<BatchGrantSessionState> }>();
const listeners = new Map<string, Set<Listener>>();
const scopeEpochs = new Map<string, number>();
const stopListeners = new Set<() => void>();
let clearEpoch = 0;

function notifyStopListeners() {
  for (const fn of [...stopListeners]) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function getBatchGrantClearEpoch(): number {
  return clearEpoch;
}

export function subscribeBatchGrantStop(cb: () => void): () => void {
  stopListeners.add(cb);
  return () => { stopListeners.delete(cb); };
}

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export function accountKeyOf(cfg: Pick<HubConfig, 'profileId' | 'username' | 'token'>): string {
  if (cfg.profileId && cfg.profileId.trim()) return `p:${cfg.profileId.trim()}`;
  if (cfg.username && cfg.username.trim()) return `u:${cfg.username.trim()}`;
  return `t:${fnv1a(cfg.token ?? '')}`;
}

export function batchGrantScopeKeyOf(cfg: ScopeConfig): string {
  return `${accountKeyOf(cfg)}\0${cfg.serverUrl.replace(/\/$/, '')}\0${cfg.networkId ?? ''}`;
}

/** 仅当账号键（accountKeyOf）、serverUrl 或 networkId 变化时才停旧批量授权；同账号刷新 token 绝不停。 */
export function shouldStopBatchScopeOnConfigChange(prevCfg: ScopeConfig, nextCfg: ScopeConfig): boolean {
  return batchGrantScopeKeyOf(prevCfg) !== batchGrantScopeKeyOf(nextCfg);
}

function scopeKeyOf(cfg: ScopeConfig): string {
  return batchGrantScopeKeyOf(cfg);
}

let defaultScopedSecretsRunner: ScopedSecretsRunner = scopedSecrets;

/** 测试钩子：替换 session 内部旧版推送默认使用的 scopedSecrets 执行器。 */
export function setScopedSecretsRunnerForTest(fn: ScopedSecretsRunner | null): () => void {
  const prev = defaultScopedSecretsRunner;
  defaultScopedSecretsRunner = fn ?? scopedSecrets;
  return () => { defaultScopedSecretsRunner = prev; };
}

/** 创建独立于组件生命周期（切页不中断）的旧版节点兼容推送器，由 session 自动使用 session.targetEnvName 构建。 */
export function createLegacyPushRunner(
  cfg: HubConfig,
  opts?: {
    targetEnvName?: string | null;
    runScopedSecrets?: ScopedSecretsRunner;
    reloadChild?: DistributeDeps['reloadChild'];
  },
): LegacyPushRunner {
  const runScopedSecrets = opts?.runScopedSecrets ?? defaultScopedSecretsRunner;
  const fixedTargetEnv = opts?.targetEnvName?.trim() || null;
  const defaultReloadChild: DistributeDeps['reloadChild'] = async (childNodeId, secretKey, signal) => {
    if (!cfg.networkId) return null;
    const res = await runScopedSecrets(
      cfg,
      { networkId: cfg.networkId, daemonId: null, nodeId: childNodeId },
      signal,
      { action: 'reload', key: secretKey },
      { timeoutMs: 5000 },
    ).catch(() => null);
    return res && res.kind === 'ready' ? res.snapshot.activation : null;
  };
  const reloadChild = opts?.reloadChild ?? defaultReloadChild;
  return async (legacyCells, targetsBySig, onLegacyProgress, shouldStop) => {
    const byKey = new Map<string, VaultDistributeTarget[]>();
    const cellOutcomes: Record<string, LegacyPushCellOutcome> = {};
    for (const c of legacyCells) {
      const targetObj = targetsBySig.get(`${c.target_type}:${c.target_id}`);
      if (!targetObj) {
        cellOutcomes[`${c.vault_key}|${c.target_type}:${c.target_id}`] = {
          ok: false,
          error: '未找到目标节点信息，请刷新后重试',
        };
        continue;
      }
      const list = byKey.get(c.vault_key) ?? [];
      list.push(targetObj);
      byKey.set(c.vault_key, list);
    }
    let doneCount = 0;
    let okCount = 0;
    let failCount = 0;
    const legacyCtrl = new AbortController();
    for (const [vk, legacyList] of byKey) {
      if (shouldStop?.()) break;
      const targetKey = fixedTargetEnv && byKey.size === 1 ? fixedTargetEnv : vk;
      for (const targetObj of legacyList) {
        if (shouldStop?.()) break;
        onLegacyProgress(doneCount, legacyCells.length, `正在为旧版目标同步 ${vk}（${doneCount}/${legacyCells.length}）…`);
        const pushed = await distributeVaultKeyBatch(
          cfg,
          [targetObj],
          { vaultKey: vk, targetKey },
          legacyCtrl.signal,
          { runScopedSecrets, reloadChild },
        );
        for (const item of pushed) {
          doneCount++;
          const cellSig = `${vk}|${item.targetId}`;
          if (item.ok) {
            okCount++;
            cellOutcomes[cellSig] = { ok: true };
          } else {
            failCount++;
            cellOutcomes[cellSig] = { ok: false, error: item.message || '旧版节点同步未确认，请重试' };
          }
        }
      }
    }
    const summaryText = failCount > 0
      ? `旧版目标兼容同步：${okCount} 项成功，${failCount} 项失败（已移入失败列表可一键重试）。`
      : `旧版目标兼容同步完成（${okCount} 项已下发）。`;
    return { summaryText, cellOutcomes };
  };
}

function emit(scopeKey: string, state: BatchGrantSessionState | null) {
  const subs = listeners.get(scopeKey);
  if (!subs) return;
  for (const fn of [...subs]) {
    try { fn(state); } catch { /* ignore subscriber error */ }
  }
}

function computeRequestSignature(
  groups: readonly BatchCellGroup[],
  legacyOnlyCells: readonly BatchSecretGrantCellResult[],
  ttlSeconds: number | null,
  deliveryMode: SecretDeliveryMode | null,
  targetEnvName: string | null = null,
): string {
  const cells = new Set<string>();
  for (const g of groups) {
    for (const k of g.vaultKeys) {
      for (const t of g.targets) {
        cells.add(`g:${k}|${t.kind}:${t.nodeId}`);
      }
    }
  }
  for (const c of legacyOnlyCells) {
    cells.add(`l:${c.vault_key}|${c.target_type}:${c.target_id}`);
  }
  return `${ttlSeconds ?? 'forever'}|${deliveryMode ?? 'default'}|${targetEnvName ?? ''}|${[...cells].sort().join(',')}`;
}

export function getBatchGrantSession(cfg: ScopeConfig): BatchGrantSessionState | null {
  return sessions.get(scopeKeyOf(cfg)) ?? null;
}

export function isBatchGrantInFlight(cfg: ScopeConfig): boolean {
  return inFlight.has(scopeKeyOf(cfg));
}

export function subscribeBatchGrantSession(
  cfg: ScopeConfig,
  listener: Listener,
): () => void {
  const key = scopeKeyOf(cfg);
  let subs = listeners.get(key);
  if (!subs) {
    subs = new Set();
    listeners.set(key, subs);
  }
  subs.add(listener);
  return () => {
    subs?.delete(listener);
    if (subs && subs.size === 0) listeners.delete(key);
  };
}

export function clearBatchGrantSession(cfg: ScopeConfig): void {
  const key = scopeKeyOf(cfg);
  if (inFlight.has(key)) return;
  sessions.delete(key);
  emit(key, null);
}

/** 切网络 / 切换作用域时立即停止该作用域后续所有分段、409 重试与 legacy 推送（已发出的那一段不中断）。 */
export function stopBatchGrantScope(cfg: ScopeConfig): void {
  const key = scopeKeyOf(cfg);
  scopeEpochs.set(key, (scopeEpochs.get(key) ?? 0) + 1);
  sessions.delete(key);
  inFlight.delete(key);
  notifyStopListeners();
  emit(key, null);
}

/** 登出 / 切账号 / 切网络 / 清除本地数据时立刻清空并停止所有后续写请求，防止换号串数据或后台继续授权。 */
export function clearAllBatchGrantSessions(): void {
  clearEpoch++;
  const keys = new Set<string>([...sessions.keys(), ...listeners.keys()]);
  sessions.clear();
  inFlight.clear();
  notifyStopListeners();
  for (const k of keys) emit(k, null);
}

registerClearMemoryCacheHook(() => clearAllBatchGrantSessions());
registerStopScopeHook(cfg => stopBatchGrantScope(cfg));

export function resetAllBatchGrantSessionsForTest(): void {
  clearEpoch++;
  sessions.clear();
  inFlight.clear();
  listeners.clear();
  scopeEpochs.clear();
  notifyStopListeners();
}

export interface StartBatchGrantJobInput {
  vaultKeys?: readonly string[];
  targets?: readonly VaultDistributeTarget[];
  /** 精确单元组（重试时使用，严格一格不多）。 */
  cellGroups?: readonly BatchCellGroup[];
  /** 仅需重做旧版推送的格（如 legacy_push_failed 重试，绝不再发授权接口）。 */
  legacyOnlyCells?: readonly BatchSecretGrantCellResult[];
  /** 重试时保留上一轮结果以便合并展示。 */
  priorResults?: readonly BatchSecretGrantCellResult[] | null;
  /** 提交前读到的现有授权快照，供超时核对区分 unchanged 与 created。 */
  preSubmitGrants?: readonly SecretGrantRecord[] | null;
  /** 单把密钥修改目标变量名时，改走 POST /api/secrets/grants（带 target_env_name + ttl_seconds）。 */
  targetEnvName?: string | null;
  /** 用户在确认页明确勾选允许永久下发的旧版目标 ID 列表；未勾选目标遇限时 TTL 一律拦截旧推送。 */
  confirmedLegacyTargetIds?: readonly string[];
  ttlSeconds?: number | null;
  deliveryMode?: SecretDeliveryMode | null;
  timeoutMs?: number;
  retry409DelayMs?: number;
  max409Retries?: number;
  settleWindowMs?: number;
  nowMs?: number;
  previewSnapshot?: { toCreate: number; unchanged: number; conflicts: number } | null;
  runLegacyPush?: LegacyPushRunner;
}

/** 启动一笔账号+网络级批量授权任务：同选择连点去重，不同选择抛出 BatchGrantBusyError 绝不静默复用。 */
export function startBatchGrantJob(
  cfg: HubConfig,
  input: StartBatchGrantJobInput,
): Promise<BatchGrantSessionState> {
  const key = scopeKeyOf(cfg);
  const ttlSeconds = input.ttlSeconds ?? null;
  const deliveryMode = input.deliveryMode ?? null;
  const targetEnvName = input.targetEnvName?.trim() || null;
  const confirmedLegacyTargetIds = [...new Set(input.confirmedLegacyTargetIds ?? [])];
  const effectiveLegacyPush: LegacyPushRunner = input.runLegacyPush ?? createLegacyPushRunner(cfg, { targetEnvName });
  const legacyOnlyCells = [...(input.legacyOnlyCells ?? [])];

  const baseGroups: BatchCellGroup[] = input.cellGroups
    ? input.cellGroups.map(g => ({
      vaultKeys: [...new Set(g.vaultKeys.map(k => k.trim()).filter(Boolean))],
      targets: [...g.targets],
    })).filter(g => g.vaultKeys.length > 0 && g.targets.length > 0)
    : [{
      vaultKeys: [...new Set((input.vaultKeys ?? []).map(k => k.trim()).filter(Boolean))],
      targets: [...(input.targets ?? [])],
    }].filter(g => g.vaultKeys.length > 0 && g.targets.length > 0);

  const signature = computeRequestSignature(baseGroups, legacyOnlyCells, ttlSeconds, deliveryMode, targetEnvName);
  const existing = inFlight.get(key);
  if (existing) {
    if (existing.signature === signature) return existing.promise;
    throw new BatchGrantBusyError();
  }

  const prevSession = sessions.get(key);
  const targetsById: Record<string, VaultDistributeTarget> = { ...(prevSession?.targetsById ?? {}) };
  const targetLabels: Record<string, string> = { ...(prevSession?.targetLabels ?? {}) };
  for (const g of baseGroups) {
    for (const t of g.targets) {
      targetsById[t.id] = t;
      targetLabels[t.id] = t.kind === 'daemon' ? `${t.alias}（整台机器）` : t.alias;
    }
  }
  for (const c of legacyOnlyCells) {
    const sig = `${c.target_type}:${c.target_id}`;
    if (!targetsById[sig]) {
      targetsById[sig] = { id: sig, kind: c.target_type, nodeId: c.target_id, alias: c.target_id, daemonId: null };
      targetLabels[sig] = c.target_type === 'daemon' ? `${c.target_id}（整台机器）` : c.target_id;
    }
  }

  const vaultKeys = [...new Set([
    ...baseGroups.flatMap(g => g.vaultKeys),
    ...legacyOnlyCells.map(c => c.vault_key),
  ])];
  const targetIds = Object.keys(targetsById);
  const totalCells = baseGroups.reduce((acc, g) => acc + g.vaultKeys.length * g.targets.length, 0) + legacyOnlyCells.length;
  const jobEpoch = clearEpoch;
  const jobScopeEpoch = scopeEpochs.get(key) ?? 0;
  const shouldStop = () => jobEpoch !== clearEpoch || (scopeEpochs.get(key) ?? 0) !== jobScopeEpoch;
  const startedAt = input.nowMs ?? Date.now();
  const priorResults = input.priorResults ?? null;

  const update = (next: BatchGrantSessionState) => {
    if (shouldStop()) return;
    sessions.set(key, next);
    emit(key, next);
  };

  const initial: BatchGrantSessionState = {
    phase: 'running',
    vaultKeys,
    targetIds,
    targetLabels,
    targetsById,
    ttlSeconds,
    targetEnvName,
    confirmedLegacyTargetIds,
    deliveryMode,
    preSubmitGrants: input.preSubmitGrants ?? null,
    progress: {
      stage: baseGroups.length === 0 && legacyOnlyCells.length > 0 ? 'legacy_push' : 'submitting',
      completed: 0,
      total: totalCells,
      label: baseGroups.length === 0 && legacyOnlyCells.length > 0
        ? `正在为 ${legacyOnlyCells.length} 项旧版目标重试兼容推送…`
        : `正在提交 ${vaultKeys.length} 把密钥 × ${targetIds.length} 个目标…`,
    },
    error: null,
    outcome: null,
    driftFromPreview: false,
    reconciled: false,
    hasUncertain: false,
    reconcileReadyAt: null,
    startedAt,
    submittedAt: startedAt,
    finishedAt: null,
  };
  update(initial);

  let job!: Promise<BatchGrantSessionState>;
  job = (async (): Promise<BatchGrantSessionState> => {
    try {
      // 纯旧版节点推送重试路径（legacy_push_failed）：绝不再调用批量授权接口，只重做兼容推送！
      if (baseGroups.length === 0 && legacyOnlyCells.length > 0) {
        if (shouldStop()) return initial;
        let retryOutcome: BatchGrantSessionOutcome = {
          usedFallback: prevSession?.outcome?.usedFallback ?? false,
          summary: summarizeBatchResults(legacyOnlyCells),
          results: [...legacyOnlyCells],
          notifiedCount: prevSession?.outcome?.notifiedCount ?? 0,
          legacyProgress: null,
        };
        retryOutcome = await runAndWriteBackLegacyPush(
          retryOutcome,
          legacyOnlyCells,
          targetsById,
          effectiveLegacyPush,
          (completed, total, label) => {
            if (shouldStop()) return;
            const cur = sessions.get(key);
            if (!cur) return;
            update({ ...cur, progress: { stage: 'legacy_push', completed, total, label } });
          },
          shouldStop,
          { cfg, ttlSeconds, confirmedLegacyTargetIds },
        );
        if (shouldStop()) return initial;

        const mergedResults = priorResults
          ? mergeBatchRetryResults(priorResults, retryOutcome.results)
          : retryOutcome.results;
        const mergedSummary = summarizeBatchResults(mergedResults);
        const mergedOutcome: BatchGrantSessionOutcome = {
          ...retryOutcome,
          results: mergedResults,
          summary: mergedSummary,
        };
        const allClean = mergedSummary.failed === 0 && mergedSummary.not_attempted === 0;
        const nextState: BatchGrantSessionState = {
          ...(sessions.get(key) ?? initial),
          phase: allClean ? 'done' : 'failed',
          progress: null,
          error: allClean ? null : '部分旧版目标推送仍未成功，可继续重试',
          outcome: mergedOutcome,
          driftFromPreview: false,
          reconciled: false,
          hasUncertain: false,
          reconcileReadyAt: null,
          finishedAt: Date.now(),
        };
        update(nextState);
        return nextState;
      }

      const execRes = await executeBatchSecretGrantsWithFallback(
        cfg,
        {
          cellGroups: baseGroups,
          ...(targetEnvName ? { targetEnvName } : {}),
          ttlSeconds,
          ...(deliveryMode !== null ? { deliveryMode } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.retry409DelayMs !== undefined ? { retry409DelayMs: input.retry409DelayMs } : {}),
          ...(input.max409Retries !== undefined ? { max409Retries: input.max409Retries } : {}),
          preSubmitGrants: input.preSubmitGrants ?? null,
          submittedAtMs: startedAt,
          ...(input.settleWindowMs !== undefined ? { settleWindowMs: input.settleWindowMs } : {}),
          ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
        },
        undefined,
        {
          onProgress: progress => {
            if (shouldStop()) return;
            const cur = sessions.get(key);
            if (!cur || cur.phase !== 'running') return;
            update({ ...cur, progress });
          },
          shouldStop,
          subscribeStop: subscribeBatchGrantStop,
        },
      );

      if (shouldStop() || (!execRes.ok && execRes.stopped)) return initial;

      if (!execRes.ok) {
        let roundResults = execRes.partial ? [...execRes.partial.results] : [];
        let roundOutcome: BatchGrantSessionOutcome | null = execRes.partial ? {
          usedFallback: execRes.usedFallback,
          summary: execRes.partial.summary,
          results: roundResults,
          notifiedCount: execRes.partial.notified_count,
          legacyProgress: null,
        } : (legacyOnlyCells.length > 0 ? {
          usedFallback: execRes.usedFallback,
          summary: summarizeBatchResults(legacyOnlyCells),
          results: [...legacyOnlyCells],
          notifiedCount: 0,
          legacyProgress: null,
        } : null);

        if (roundOutcome && !shouldStop()) {
          const allLegacy = dedupeCells([
            ...extractLegacyCellsForFallback(roundOutcome.results),
            ...legacyOnlyCells,
          ]);
          if (allLegacy.length > 0) {
            // 若 legacyOnlyCells 不在 roundOutcome.results 中，先并入再回写
            const baseList = mergeBatchRetryResults(roundOutcome.results, legacyOnlyCells);
            roundOutcome = await runAndWriteBackLegacyPush(
              { ...roundOutcome, results: baseList },
              allLegacy,
              targetsById,
              effectiveLegacyPush,
              (completed, total, label) => {
                if (shouldStop()) return;
                const cur = sessions.get(key);
                if (!cur) return;
                update({ ...cur, progress: { stage: 'legacy_push', completed, total, label } });
              },
              shouldStop,
              { cfg, ttlSeconds, confirmedLegacyTargetIds },
            );
          }
        }
        if (shouldStop()) return initial;

        if (roundOutcome && priorResults) {
          const merged = mergeBatchRetryResults(priorResults, roundOutcome.results);
          roundOutcome = {
            ...roundOutcome,
            results: merged,
            summary: summarizeBatchResults(merged),
          };
        }

        const drift = Boolean(
          input.previewSnapshot
          && !priorResults
          && roundOutcome
          && !execRes.reconciled
          && detectBatchResultDrift(input.previewSnapshot, roundOutcome.summary),
        );
        const failedState: BatchGrantSessionState = {
          ...(sessions.get(key) ?? initial),
          phase: 'failed',
          progress: null,
          error: execRes.error,
          outcome: roundOutcome,
          driftFromPreview: drift,
          reconciled: execRes.reconciled === true,
          hasUncertain: execRes.hasUncertain === true,
          reconcileReadyAt: execRes.reconcileReadyAt ?? null,
          finishedAt: Date.now(),
        };
        update(failedState);
        return failedState;
      }

      let outcome: BatchGrantSessionOutcome = {
        usedFallback: execRes.usedFallback,
        summary: execRes.summary,
        results: legacyOnlyCells.length > 0
          ? mergeBatchRetryResults(execRes.results, legacyOnlyCells)
          : [...execRes.results],
        notifiedCount: execRes.notified_count,
        legacyProgress: null,
      };

      const legacyCells = dedupeCells([
        ...extractLegacyCellsForFallback(execRes.results),
        ...legacyOnlyCells,
      ]);
      if (legacyCells.length > 0 && !shouldStop()) {
        update({
          ...(sessions.get(key) ?? initial),
          phase: 'running',
          progress: {
            stage: 'legacy_push',
            completed: 0,
            total: legacyCells.length,
            label: `已完成服务端授权，正在为 ${legacyCells.length} 项旧版目标兼容同步…`,
          },
          outcome,
        });
        outcome = await runAndWriteBackLegacyPush(
          outcome,
          legacyCells,
          targetsById,
          effectiveLegacyPush,
          (completed, total, label) => {
            if (shouldStop()) return;
            const cur = sessions.get(key);
            if (!cur) return;
            update({ ...cur, progress: { stage: 'legacy_push', completed, total, label } });
          },
          shouldStop,
          { cfg, ttlSeconds, confirmedLegacyTargetIds },
        );
      }
      if (shouldStop()) return initial;

      if (priorResults) {
        const merged = mergeBatchRetryResults(priorResults, outcome.results);
        outcome = {
          ...outcome,
          results: merged,
          summary: summarizeBatchResults(merged),
          notifiedCount: (prevSession?.outcome?.notifiedCount ?? 0) + outcome.notifiedCount,
        };
      }

      const drift = Boolean(
        input.previewSnapshot
        && !priorResults
        && !execRes.reconciled
        && detectBatchResultDrift(input.previewSnapshot, outcome.summary),
      );

      const doneState: BatchGrantSessionState = {
        ...(sessions.get(key) ?? initial),
        phase: 'done',
        progress: null,
        error: null,
        outcome,
        driftFromPreview: drift,
        reconciled: execRes.reconciled === true,
        hasUncertain: execRes.hasUncertain === true,
        reconcileReadyAt: execRes.reconcileReadyAt ?? null,
        finishedAt: Date.now(),
      };
      update(doneState);
      return doneState;
    } catch (e: any) {
      if (shouldStop()) return initial;
      const errState: BatchGrantSessionState = {
        ...(sessions.get(key) ?? initial),
        phase: 'failed',
        progress: null,
        error: friendlyNetworkErrorText(e, '批量授权未能完成，请稍后重试'),
        finishedAt: Date.now(),
      };
      update(errState);
      return errState;
    } finally {
      const curInFlight = inFlight.get(key);
      if (curInFlight && curInFlight.promise === job) {
        inFlight.delete(key);
      }
    }
  })();

  inFlight.set(key, { signature, promise: job });
  return job;
}

function dedupeCells(cells: readonly BatchSecretGrantCellResult[]): BatchSecretGrantCellResult[] {
  const seen = new Set<string>();
  const out: BatchSecretGrantCellResult[] = [];
  for (const c of cells) {
    const sig = `${c.vault_key}|${c.target_type}:${c.target_id}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(c);
  }
  return out;
}

async function runAndWriteBackLegacyPush(
  outcome: BatchGrantSessionOutcome,
  legacyCells: readonly BatchSecretGrantCellResult[],
  targetsById: Record<string, VaultDistributeTarget>,
  runLegacyPush: LegacyPushRunner,
  onProgress: (completed: number, total: number, label: string) => void,
  shouldStop?: () => boolean,
  gate?: { cfg: HubConfig; ttlSeconds: number | null; confirmedLegacyTargetIds: readonly string[] },
): Promise<BatchGrantSessionOutcome> {
  if (shouldStop?.()) return outcome;
  const hasFiniteTtl = gate != null && gate.ttlSeconds !== null && gate.ttlSeconds > 0;
  const confirmedSet = new Set(gate?.confirmedLegacyTargetIds ?? []);
  const blockedCells: Array<{ sig: string; cell: BatchSecretGrantCellResult }> = [];
  const allowedLegacyCells: BatchSecretGrantCellResult[] = [];
  for (const c of legacyCells) {
    const targetSig = `${c.target_type}:${c.target_id}`;
    const cellSig = `${c.vault_key}|${targetSig}`;
    if (hasFiniteTtl && !confirmedSet.has(targetSig)) {
      blockedCells.push({ sig: cellSig, cell: c });
    } else {
      allowedLegacyCells.push(c);
    }
  }

  // 被限时有效期兜底拦下的老节点格：若确为本轮新建（created === true 且带 grant_id，非 applied/unchanged/inherited），
  // 立即撤销 Hub 刚落库的限时授权记录，避免用户改「永久」重提时撞 unchanged 陷入死路；撤销失败记 legacy_no_expiry_cleanup_failed。
  const blockedOutcomeBySig = new Map<string, { error: 'legacy_no_expiry' | 'legacy_no_expiry_cleanup_failed'; message: string }>();
  let cleanBlockedCount = 0;
  let cleanupFailedCount = 0;
  for (const { sig, cell } of blockedCells) {
    if (shouldStop?.()) return outcome;
    const shouldRevoke = cell.created === true
      && typeof cell.grant_id === 'string'
      && cell.grant_id.length > 0
      && cell.unchanged !== true
      && cell.inherited !== true
      && cell.reconciled !== 'applied'
      && cell.reconciled !== 'unchanged';
    if (shouldRevoke && gate) {
      const revRes = await revokeSecretGrantApi(gate.cfg, cell.grant_id!);
      if (shouldStop?.()) return outcome;
      if (!revRes.ok) {
        cleanupFailedCount++;
        blockedOutcomeBySig.set(sig, {
          error: 'legacy_no_expiry_cleanup_failed',
          message: LEGACY_NO_EXPIRY_CLEANUP_FAILED_MESSAGE,
        });
        continue;
      }
    }
    cleanBlockedCount++;
    blockedOutcomeBySig.set(sig, {
      error: 'legacy_no_expiry',
      message: LEGACY_NO_EXPIRY_MESSAGE,
    });
  }

  if (shouldStop?.()) return outcome;

  let pushRes: LegacyPushResult | null = null;
  if (allowedLegacyCells.length > 0) {
    const targetBySig = new Map<string, VaultDistributeTarget>(Object.entries(targetsById));
    pushRes = await runLegacyPush(allowedLegacyCells, targetBySig, onProgress, shouldStop);
  }

  const allowedKeySet = new Set(allowedLegacyCells.map(c => `${c.vault_key}|${c.target_type}:${c.target_id}`));
  const rewrittenResults = outcome.results.map(cell => {
    const sig = `${cell.vault_key}|${cell.target_type}:${cell.target_id}`;
    const blockedOutcome = blockedOutcomeBySig.get(sig);
    if (blockedOutcome) {
      const { reconciled: _r, ...rest } = cell;
      return {
        ...rest,
        ok: false,
        created: false,
        unchanged: false,
        legacy: true,
        error: blockedOutcome.error,
        message: blockedOutcome.message,
      };
    }
    if (!allowedKeySet.has(sig)) return cell;
    const cellRes = pushRes?.cellOutcomes[sig];
    if (cellRes?.ok === true) {
      // 原先失败的 legacy_push_failed 格子推送成功后，正式转为 ok=true, created=true
      if (cell.error === 'legacy_push_failed') {
        const { error: _e, message: _m, ...rest } = cell;
        return { ...rest, ok: true, created: true, legacy: true };
      }
      return cell;
    }
    return {
      ...cell,
      ok: false,
      created: false,
      legacy: true,
      error: 'legacy_push_failed',
      message: cellRes?.error || '旧版节点推送未确认，请重试',
    };
  });

  const progressParts: string[] = [];
  if (pushRes?.summaryText) progressParts.push(pushRes.summaryText);
  if (cleanupFailedCount > 0) {
    progressParts.push(`有 ${cleanupFailedCount} 项旧版目标不支持自动到期且授权记录没撤掉，请在授权列表里取消后再试。`);
  }
  if (cleanBlockedCount > 0) {
    progressParts.push(`有 ${cleanBlockedCount} 项旧版目标不支持自动到期，已拦下未下发（请改「永久」后重新提交）。`);
  }

  return {
    ...outcome,
    results: rewrittenResults,
    summary: summarizeBatchResults(rewrittenResults),
    legacyProgress: progressParts.length > 0 ? progressParts.join(' ') : outcome.legacyProgress,
  };
}

/**
 * 重试当前会话中精确失败 / 没来得及做的单元格：
 *  - 严格沿用原会话的 ttlSeconds 与 deliveryMode（绝不受切页后 UI 初始值影响）；
 *  - 严格按精确失败格分组发送（一格不多，绝不笛卡尔积扩大范围）；
 *  - legacy_push_failed 的格子只重做兼容推送，绝不再调用授权接口；
 *  - 重试完成后将新结果合并回上一轮结果，保留上一轮已成功的格子；
 *  - 若仍有「还不确定」项未核对完，拒绝盲目重试。
 */
export function retryBatchGrantSession(
  cfg: HubConfig,
  knownTargets?: readonly VaultDistributeTarget[],
  runLegacyPush?: LegacyPushRunner,
  opts?: { timeoutMs?: number; retry409DelayMs?: number; max409Retries?: number; settleWindowMs?: number; nowMs?: number },
): Promise<BatchGrantSessionState> {
  const cur = getBatchGrantSession(cfg);
  if (!cur || !cur.outcome) {
    return Promise.reject(new Error('没有可重试的批量授权记录'));
  }
  if (cur.hasUncertain) {
    return Promise.reject(new Error('部分结果尚未核对完成，请先点击「重新核对」'));
  }
  const targetBySig = new Map<string, VaultDistributeTarget>(Object.entries(cur.targetsById));
  for (const t of knownTargets ?? []) targetBySig.set(t.id, t);

  const retryInfo = extractRetryableBatchCells(cur.outcome.results, targetBySig);
  if (retryInfo.count === 0) {
    return Promise.resolve(cur);
  }

  return startBatchGrantJob(cfg, {
    cellGroups: retryInfo.cellGroups,
    legacyOnlyCells: retryInfo.legacyPushRetryCells,
    priorResults: cur.outcome.results,
    preSubmitGrants: cur.preSubmitGrants,
    targetEnvName: cur.targetEnvName,
    confirmedLegacyTargetIds: cur.confirmedLegacyTargetIds,
    ttlSeconds: cur.ttlSeconds,
    deliveryMode: cur.deliveryMode,
    runLegacyPush,
    ...opts,
  });
}

/** 断网恢复或满 25s 结算窗口后重新核对会话中标记为「还不确定」的单元格；核对出旧版节点自动补推送。 */
export async function reconcileBatchGrantSession(
  cfg: HubConfig,
  opts?: {
    nowMs?: number;
    settleWindowMs?: number;
    runLegacyPush?: LegacyPushRunner;
  },
): Promise<BatchGrantSessionState | null> {
  const key = scopeKeyOf(cfg);
  const cur = sessions.get(key);
  if (!cur || !cur.outcome || inFlight.has(key)) return cur ?? null;

  const uncertainCells = cur.outcome.results
    .filter(r => r.reconciled === 'uncertain' || r.error === 'reconcile_uncertain')
    .map(r => {
      const sig = `${r.target_type}:${r.target_id}`;
      const target: VaultDistributeTarget = cur.targetsById[sig] ?? {
        id: sig,
        kind: r.target_type,
        nodeId: r.target_id,
        alias: r.target_id,
        daemonId: null,
      };
      return { vaultKey: r.vault_key, target };
    });
  if (uncertainCells.length === 0) return cur;

  const jobEpoch = clearEpoch;
  const jobScopeEpoch = scopeEpochs.get(key) ?? 0;
  const shouldStop = () => jobEpoch !== clearEpoch || (scopeEpochs.get(key) ?? 0) !== jobScopeEpoch;

  sessions.set(key, {
    ...cur,
    phase: 'running',
    progress: {
      stage: 'reconciling',
      completed: 0,
      total: uncertainCells.length,
      label: `正在重新核对 ${uncertainCells.length} 项授权状态…`,
    },
  });
  emit(key, sessions.get(key)!);

  const rec = await reconcileUnknownBatchCells(cfg, uncertainCells, {
    preSubmitGrants: cur.preSubmitGrants,
    targetEnvName: cur.targetEnvName,
    submittedAtMs: cur.submittedAt,
    nowMs: opts?.nowMs,
    settleWindowMs: opts?.settleWindowMs,
  });
  if (shouldStop()) return null;

  let mergedOutcome: BatchGrantSessionOutcome = {
    ...cur.outcome,
    results: mergeBatchRetryResults(cur.outcome.results, rec.results),
    summary: summarizeBatchResults(mergeBatchRetryResults(cur.outcome.results, rec.results)),
  };

  // 核对出已生效的旧版节点必须补推送（session 自己用 cur.targetEnvName 建 runner，且同样遵守 confirmedLegacyTargetIds 最后一道防线）！
  const reconciledLegacy = extractLegacyCellsForFallback(rec.results);
  if (reconciledLegacy.length > 0 && !shouldStop()) {
    const effectiveLegacyPush = opts?.runLegacyPush ?? createLegacyPushRunner(cfg, { targetEnvName: cur.targetEnvName });
    mergedOutcome = await runAndWriteBackLegacyPush(
      mergedOutcome,
      reconciledLegacy,
      cur.targetsById,
      effectiveLegacyPush,
      (completed, total, label) => {
        if (shouldStop()) return;
        const latest = sessions.get(key);
        if (!latest) return;
        sessions.set(key, { ...latest, progress: { stage: 'legacy_push', completed, total, label } });
        emit(key, sessions.get(key)!);
      },
      shouldStop,
      { cfg, ttlSeconds: cur.ttlSeconds, confirmedLegacyTargetIds: cur.confirmedLegacyTargetIds },
    );
  }
  if (shouldStop()) return null;

  const summary = mergedOutcome.summary;
  const allClean = !rec.hasUncertain && summary.failed === 0 && summary.not_attempted === 0;

  const next: BatchGrantSessionState = {
    ...cur,
    phase: allClean ? 'done' : 'failed',
    progress: null,
    error: rec.hasUncertain
      ? (rec.reconcileReadyAt
        ? '服务端批量写入可能尚未结束（最长约 20 秒），请满 25 秒后再点「重新核对」'
        : '暂时仍连不上服务端，请检查网络后再点「重新核对」')
      : allClean
        ? null
        : '核对完成：已生效的不会重复操作，没生效的可一键重试',
    outcome: mergedOutcome,
    reconciled: true,
    hasUncertain: rec.hasUncertain,
    reconcileReadyAt: rec.reconcileReadyAt,
    finishedAt: Date.now(),
  };
  sessions.set(key, next);
  emit(key, next);
  return next;
}
