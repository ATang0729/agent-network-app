// #5924 PR C — 批量授权进程外会话存储（按账号 profileId/username + serverUrl + networkId 强隔离）：
//   1) 持久化原次有效期 ttlSeconds 与精确目标信息：切页/返回回来后点重试严禁退回默认「永久」，且重试仅发精确失败格（一格不多）；
//   2) 账号强隔离：换账号绝不串数据，登出/切号/清数据（clearSwrMemoryCaches）立刻清空，旧账号迟到回包绝不回写；
//   3) 同账号同网络同步加锁：同一选择连点防重复用原 Promise，不同选择（如节点详情另起一笔）立即抛 BatchGrantBusyError（「正在执行另一笔」），绝不静默复用；
//   4) 超时/断网结果未知时自动重读服务端核对「已生效 / 没生效 / 还不确定」，支持「重新核对」；
//   5) 旧版节点兼容推送结果逐格回写，推送失败绝不计入新增，并自动进入可重试集合。
import {
  friendlyNetworkErrorText,
  type BatchSecretGrantCellResult,
  type BatchSecretGrantSummary,
  type HubConfig,
  type SecretDeliveryMode,
} from './api';
import {
  detectBatchResultDrift,
  executeBatchSecretGrantsWithFallback,
  extractLegacyCellsForFallback,
  extractRetryableBatchCells,
  reconcileUnknownBatchCells,
  summarizeBatchResults,
  type BatchCellGroup,
  type BatchExecutionProgress,
} from './secret-group-batch';
import type { VaultDistributeTarget } from './vault-distribution';
import { registerClearMemoryCacheHook } from './swr-cache';

export interface LegacyPushCellOutcome {
  ok: boolean;
  error?: string;
}

export interface LegacyPushResult {
  summaryText: string;
  /** keyed by `${vault_key}|${target_type}:${target_id}` */
  cellOutcomes: Record<string, LegacyPushCellOutcome>;
}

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
  deliveryMode: SecretDeliveryMode | null;
  progress: BatchExecutionProgress | null;
  error: string | null;
  outcome: BatchGrantSessionOutcome | null;
  driftFromPreview: boolean;
  reconciled: boolean;
  hasUncertain: boolean;
  startedAt: number;
  finishedAt: number | null;
}

type Listener = (state: BatchGrantSessionState | null) => void;
type ScopeConfig = Pick<HubConfig, 'serverUrl' | 'networkId' | 'profileId' | 'username' | 'token'>;

const sessions = new Map<string, BatchGrantSessionState>();
const inFlight = new Map<string, { signature: string; promise: Promise<BatchGrantSessionState> }>();
const listeners = new Map<string, Set<Listener>>();
let clearEpoch = 0;

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function accountKeyOf(cfg: Pick<HubConfig, 'profileId' | 'username' | 'token'>): string {
  if (cfg.profileId && cfg.profileId.trim()) return `p:${cfg.profileId.trim()}`;
  if (cfg.username && cfg.username.trim()) return `u:${cfg.username.trim()}`;
  return `t:${fnv1a(cfg.token ?? '')}`;
}

function scopeKeyOf(cfg: ScopeConfig): string {
  return `${accountKeyOf(cfg)}\0${cfg.serverUrl.replace(/\/$/, '')}\0${cfg.networkId ?? ''}`;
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
  ttlSeconds: number | null,
  deliveryMode: SecretDeliveryMode | null,
): string {
  const cells = new Set<string>();
  for (const g of groups) {
    for (const k of g.vaultKeys) {
      for (const t of g.targets) {
        cells.add(`${k}|${t.kind}:${t.nodeId}`);
      }
    }
  }
  return `${ttlSeconds ?? 'forever'}|${deliveryMode ?? 'default'}|${[...cells].sort().join(',')}`;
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

/** 登出 / 切账号 / 清除本地数据时立刻清空所有账号的批量授权会话，防止换号串数据。 */
export function clearAllBatchGrantSessions(): void {
  clearEpoch++;
  const keys = new Set<string>([...sessions.keys(), ...listeners.keys()]);
  sessions.clear();
  inFlight.clear();
  for (const k of keys) emit(k, null);
}

registerClearMemoryCacheHook(() => clearAllBatchGrantSessions());

export function resetAllBatchGrantSessionsForTest(): void {
  clearEpoch++;
  sessions.clear();
  inFlight.clear();
  listeners.clear();
}

export interface StartBatchGrantJobInput {
  vaultKeys?: readonly string[];
  targets?: readonly VaultDistributeTarget[];
  /** 精确单元组（重试时使用，严格一格不多）。 */
  cellGroups?: readonly BatchCellGroup[];
  ttlSeconds?: number | null;
  deliveryMode?: SecretDeliveryMode | null;
  timeoutMs?: number;
  retry409DelayMs?: number;
  max409Retries?: number;
  previewSnapshot?: { toCreate: number; unchanged: number; conflicts: number } | null;
  runLegacyPush?: (
    legacyCells: readonly BatchSecretGrantCellResult[],
    targetsBySig: ReadonlyMap<string, VaultDistributeTarget>,
    onLegacyProgress: (completed: number, total: number, label: string) => void,
  ) => Promise<LegacyPushResult>;
}

/** 启动一笔账号+网络级批量授权任务：同选择连点去重，不同选择抛出 BatchGrantBusyError 绝不静默复用。 */
export function startBatchGrantJob(
  cfg: HubConfig,
  input: StartBatchGrantJobInput,
): Promise<BatchGrantSessionState> {
  const key = scopeKeyOf(cfg);
  const ttlSeconds = input.ttlSeconds ?? null;
  const deliveryMode = input.deliveryMode ?? null;

  const baseGroups: BatchCellGroup[] = input.cellGroups && input.cellGroups.length > 0
    ? input.cellGroups.map(g => ({
      vaultKeys: [...new Set(g.vaultKeys.map(k => k.trim()).filter(Boolean))],
      targets: [...g.targets],
    })).filter(g => g.vaultKeys.length > 0 && g.targets.length > 0)
    : [{
      vaultKeys: [...new Set((input.vaultKeys ?? []).map(k => k.trim()).filter(Boolean))],
      targets: [...(input.targets ?? [])],
    }];

  const signature = computeRequestSignature(baseGroups, ttlSeconds, deliveryMode);
  const existing = inFlight.get(key);
  if (existing) {
    if (existing.signature === signature) return existing.promise;
    throw new BatchGrantBusyError();
  }

  const vaultKeys = [...new Set(baseGroups.flatMap(g => g.vaultKeys))];
  const targetsById: Record<string, VaultDistributeTarget> = {};
  const targetLabels: Record<string, string> = {};
  for (const g of baseGroups) {
    for (const t of g.targets) {
      targetsById[t.id] = t;
      targetLabels[t.id] = t.kind === 'daemon' ? `${t.alias}（整台机器）` : t.alias;
    }
  }
  const targetIds = Object.keys(targetsById);
  const totalCells = baseGroups.reduce((acc, g) => acc + g.vaultKeys.length * g.targets.length, 0);
  const jobEpoch = clearEpoch;

  const update = (next: BatchGrantSessionState) => {
    if (jobEpoch !== clearEpoch) return;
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
    deliveryMode,
    progress: {
      stage: 'submitting',
      completed: 0,
      total: totalCells,
      label: `正在提交 ${vaultKeys.length} 把密钥 × ${targetIds.length} 个目标…`,
    },
    error: null,
    outcome: null,
    driftFromPreview: false,
    reconciled: false,
    hasUncertain: false,
    startedAt: Date.now(),
    finishedAt: null,
  };
  update(initial);

  let job!: Promise<BatchGrantSessionState>;
  job = (async (): Promise<BatchGrantSessionState> => {
    try {
      const execRes = await executeBatchSecretGrantsWithFallback(
        cfg,
        {
          cellGroups: baseGroups,
          ttlSeconds,
          ...(deliveryMode !== null ? { deliveryMode } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.retry409DelayMs !== undefined ? { retry409DelayMs: input.retry409DelayMs } : {}),
          ...(input.max409Retries !== undefined ? { max409Retries: input.max409Retries } : {}),
        },
        undefined,
        {
          onProgress: progress => {
            if (jobEpoch !== clearEpoch) return;
            const cur = sessions.get(key);
            if (!cur || cur.phase !== 'running') return;
            update({ ...cur, progress });
          },
        },
      );

      if (jobEpoch !== clearEpoch) return initial;

      if (!execRes.ok) {
        let partialOutcome: BatchGrantSessionOutcome | null = execRes.partial ? {
          usedFallback: execRes.usedFallback,
          summary: execRes.partial.summary,
          results: execRes.partial.results,
          notifiedCount: execRes.partial.notified_count,
          legacyProgress: null,
        } : null;

        // 即使部分失败，若已有旧版目标需要兼容推送，也要执行并回写真实结果
        if (partialOutcome && input.runLegacyPush) {
          const legacyCells = extractLegacyCellsForFallback(partialOutcome.results);
          if (legacyCells.length > 0) {
            partialOutcome = await runAndWriteBackLegacyPush(
              partialOutcome,
              legacyCells,
              targetsById,
              input.runLegacyPush,
              (completed, total, label) => {
                if (jobEpoch !== clearEpoch) return;
                const cur = sessions.get(key);
                if (!cur) return;
                update({ ...cur, progress: { stage: 'legacy_push', completed, total, label } });
              },
            );
          }
        }

        const drift = Boolean(
          input.previewSnapshot
          && partialOutcome
          && !execRes.reconciled
          && detectBatchResultDrift(input.previewSnapshot, partialOutcome.summary),
        );
        const failedState: BatchGrantSessionState = {
          ...(sessions.get(key) ?? initial),
          phase: 'failed',
          progress: null,
          error: execRes.error,
          outcome: partialOutcome,
          driftFromPreview: drift,
          reconciled: execRes.reconciled === true,
          hasUncertain: execRes.hasUncertain === true,
          finishedAt: Date.now(),
        };
        update(failedState);
        return failedState;
      }

      let outcome: BatchGrantSessionOutcome = {
        usedFallback: execRes.usedFallback,
        summary: execRes.summary,
        results: execRes.results,
        notifiedCount: execRes.notified_count,
        legacyProgress: null,
      };

      const legacyCells = extractLegacyCellsForFallback(execRes.results);
      if (legacyCells.length > 0 && input.runLegacyPush) {
        update({
          ...(sessions.get(key) ?? initial),
          phase: 'running',
          progress: {
            stage: 'legacy_push',
            completed: 0,
            total: legacyCells.length,
            label: `已完成持久授权，正在为 ${legacyCells.length} 项旧版目标兼容推送…`,
          },
          outcome,
        });
        outcome = await runAndWriteBackLegacyPush(
          outcome,
          legacyCells,
          targetsById,
          input.runLegacyPush,
          (completed, total, label) => {
            if (jobEpoch !== clearEpoch) return;
            const cur = sessions.get(key);
            if (!cur) return;
            update({ ...cur, progress: { stage: 'legacy_push', completed, total, label } });
          },
        );
      }

      const drift = Boolean(
        input.previewSnapshot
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
        finishedAt: Date.now(),
      };
      update(doneState);
      return doneState;
    } catch (e: any) {
      if (jobEpoch !== clearEpoch) return initial;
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

async function runAndWriteBackLegacyPush(
  outcome: BatchGrantSessionOutcome,
  legacyCells: readonly BatchSecretGrantCellResult[],
  targetsById: Record<string, VaultDistributeTarget>,
  runLegacyPush: NonNullable<StartBatchGrantJobInput['runLegacyPush']>,
  onProgress: (completed: number, total: number, label: string) => void,
): Promise<BatchGrantSessionOutcome> {
  const targetBySig = new Map<string, VaultDistributeTarget>(Object.entries(targetsById));
  const pushRes = await runLegacyPush(legacyCells, targetBySig, onProgress);

  const legacyKeySet = new Set(legacyCells.map(c => `${c.vault_key}|${c.target_type}:${c.target_id}`));
  const rewrittenResults = outcome.results.map(cell => {
    const sig = `${cell.vault_key}|${cell.target_type}:${cell.target_id}`;
    if (!legacyKeySet.has(sig)) return cell;
    const cellRes = pushRes.cellOutcomes[sig];
    if (cellRes?.ok === true) return cell;
    return {
      ...cell,
      ok: false,
      created: false,
      error: 'legacy_push_failed',
      message: cellRes?.error || '旧版节点推送未确认，请重试',
    };
  });

  return {
    ...outcome,
    results: rewrittenResults,
    summary: summarizeBatchResults(rewrittenResults),
    legacyProgress: pushRes.summaryText,
  };
}

/**
 * 重试当前会话中精确失败 / 没来得及做的单元格：
 *  - 严格沿用原会话的 ttlSeconds 与 deliveryMode（绝不受切页后 UI 初始值影响）；
 *  - 严格按精确失败格分组发送（一格不多，绝不笛卡尔积扩大范围）；
 *  - 若仍有「还不确定」项未核对完，拒绝盲目重试。
 */
export function retryBatchGrantSession(
  cfg: HubConfig,
  knownTargets?: readonly VaultDistributeTarget[],
  runLegacyPush?: StartBatchGrantJobInput['runLegacyPush'],
  opts?: { timeoutMs?: number; retry409DelayMs?: number; max409Retries?: number },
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
  if (retryInfo.count === 0 || retryInfo.cellGroups.length === 0) {
    return Promise.resolve(cur);
  }

  return startBatchGrantJob(cfg, {
    cellGroups: retryInfo.cellGroups,
    ttlSeconds: cur.ttlSeconds,
    deliveryMode: cur.deliveryMode,
    runLegacyPush,
    ...opts,
  });
}

/** 断网恢复后重新核对会话中标记为「还不确定」的单元格。 */
export async function reconcileBatchGrantSession(
  cfg: HubConfig,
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

  const rec = await reconcileUnknownBatchCells(cfg, uncertainCells);
  if (jobEpoch !== clearEpoch) return null;

  const byCellSig = new Map<string, BatchSecretGrantCellResult>();
  for (const r of rec.results) {
    byCellSig.set(`${r.vault_key}|${r.target_type}:${r.target_id}`, r);
  }
  const merged = cur.outcome.results.map(r => {
    const sig = `${r.vault_key}|${r.target_type}:${r.target_id}`;
    return byCellSig.get(sig) ?? r;
  });
  const summary = summarizeBatchResults(merged);
  const allClean = !rec.hasUncertain && summary.failed === 0 && summary.not_attempted === 0;

  const next: BatchGrantSessionState = {
    ...cur,
    phase: allClean ? 'done' : 'failed',
    progress: null,
    error: rec.hasUncertain
      ? '暂时仍连不上服务端，请检查网络后再点「重新核对」'
      : allClean
        ? null
        : '核对完成：已生效的不会重复操作，没生效的可一键重试',
    outcome: {
      ...cur.outcome,
      results: merged,
      summary,
    },
    reconciled: true,
    hasUncertain: rec.hasUncertain,
    finishedAt: Date.now(),
  };
  sessions.set(key, next);
  emit(key, next);
  return next;
}
