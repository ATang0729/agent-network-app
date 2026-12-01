// #5924 PR C — 批量授权进程外会话存储（按 serverUrl + networkId 隔离）：
//   1) 用户在授权进行中切页或点返回时，绝不中断已提交的批量请求，回来后立刻看到进行中进度或已完成结果；
//   2) 同网络同步加锁：提交到收到结果期间按钮不可连点，哪怕同一 tick 连点两次也只发 1 笔请求；
//   3) 记录提交时的预演计数，收到 Hub 实际结果后自动检测漂移（「和刚才算的不一样」），始终以 Hub 返回为准。
import type {
  BatchSecretGrantCellResult,
  BatchSecretGrantSummary,
  HubConfig,
} from './api';
import {
  detectBatchResultDrift,
  executeBatchSecretGrantsWithFallback,
  extractLegacyCellsForFallback,
  type BatchExecutionProgress,
} from './secret-group-batch';
import type { VaultDistributeTarget } from './vault-distribution';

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
  progress: BatchExecutionProgress | null;
  error: string | null;
  outcome: BatchGrantSessionOutcome | null;
  driftFromPreview: boolean;
  startedAt: number;
  finishedAt: number | null;
}

type Listener = (state: BatchGrantSessionState | null) => void;

const sessions = new Map<string, BatchGrantSessionState>();
const inFlight = new Map<string, Promise<BatchGrantSessionState>>();
const listeners = new Map<string, Set<Listener>>();

function scopeKeyOf(cfg: Pick<HubConfig, 'serverUrl' | 'networkId'>): string {
  return `${cfg.serverUrl.replace(/\/$/, '')}\0${cfg.networkId ?? ''}`;
}

function emit(scopeKey: string, state: BatchGrantSessionState | null) {
  const subs = listeners.get(scopeKey);
  if (!subs) return;
  for (const fn of [...subs]) {
    try { fn(state); } catch { /* ignore subscriber error */ }
  }
}

export function getBatchGrantSession(cfg: Pick<HubConfig, 'serverUrl' | 'networkId'>): BatchGrantSessionState | null {
  return sessions.get(scopeKeyOf(cfg)) ?? null;
}

export function subscribeBatchGrantSession(
  cfg: Pick<HubConfig, 'serverUrl' | 'networkId'>,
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

export function clearBatchGrantSession(cfg: Pick<HubConfig, 'serverUrl' | 'networkId'>): void {
  const key = scopeKeyOf(cfg);
  if (inFlight.has(key)) return;
  sessions.delete(key);
  emit(key, null);
}

export function resetAllBatchGrantSessionsForTest(): void {
  sessions.clear();
  inFlight.clear();
  listeners.clear();
}

export interface StartBatchGrantJobInput {
  vaultKeys: readonly string[];
  targets: readonly VaultDistributeTarget[];
  ttlSeconds?: number | null;
  previewSnapshot?: { toCreate: number; unchanged: number; conflicts: number } | null;
  runLegacyPush?: (
    legacyCells: readonly BatchSecretGrantCellResult[],
    targetsBySig: ReadonlyMap<string, VaultDistributeTarget>,
    onLegacyProgress: (completed: number, total: number, label: string) => void,
  ) => Promise<string>;
}

/** 启动一笔网络级批量授权任务；若本网络已有任务在跑，直接复用原 Promise（严防连点重复发请求）。 */
export function startBatchGrantJob(
  cfg: HubConfig,
  input: StartBatchGrantJobInput,
): Promise<BatchGrantSessionState> {
  const key = scopeKeyOf(cfg);
  const existing = inFlight.get(key);
  if (existing) return existing;

  const vaultKeys = [...new Set(input.vaultKeys.map(k => k.trim()).filter(Boolean))];
  const targets = [...input.targets];
  const targetLabels: Record<string, string> = {};
  for (const t of targets) {
    targetLabels[t.id] = t.kind === 'daemon' ? `${t.alias}（整台机器）` : t.alias;
  }

  const update = (next: BatchGrantSessionState) => {
    sessions.set(key, next);
    emit(key, next);
  };

  const initial: BatchGrantSessionState = {
    phase: 'running',
    vaultKeys,
    targetIds: targets.map(t => t.id),
    targetLabels,
    progress: {
      stage: 'submitting',
      completed: 0,
      total: vaultKeys.length * targets.length,
      label: `正在提交 ${vaultKeys.length} 把密钥 × ${targets.length} 个目标…`,
    },
    error: null,
    outcome: null,
    driftFromPreview: false,
    startedAt: Date.now(),
    finishedAt: null,
  };
  update(initial);

  const job = (async (): Promise<BatchGrantSessionState> => {
    try {
      const execRes = await executeBatchSecretGrantsWithFallback(
        cfg,
        {
          vaultKeys,
          targets,
          ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
        },
        undefined,
        {
          onProgress: progress => {
            const cur = sessions.get(key);
            if (!cur || cur.phase !== 'running') return;
            update({ ...cur, progress });
          },
        },
      );

      if (!execRes.ok) {
        const partialOutcome: BatchGrantSessionOutcome | null = execRes.partial ? {
          usedFallback: execRes.usedFallback,
          summary: execRes.partial.summary,
          results: execRes.partial.results,
          notifiedCount: execRes.partial.notified_count,
          legacyProgress: null,
        } : null;
        const drift = Boolean(input.previewSnapshot && execRes.partial && detectBatchResultDrift(input.previewSnapshot, execRes.partial.summary));
        const failedState: BatchGrantSessionState = {
          ...(sessions.get(key) ?? initial),
          phase: 'failed',
          progress: null,
          error: execRes.error,
          outcome: partialOutcome,
          driftFromPreview: drift,
          finishedAt: Date.now(),
        };
        update(failedState);
        return failedState;
      }

      const drift = Boolean(input.previewSnapshot && detectBatchResultDrift(input.previewSnapshot, execRes.summary));
      const legacyCells = extractLegacyCellsForFallback(execRes.results);
      let outcome: BatchGrantSessionOutcome = {
        usedFallback: execRes.usedFallback,
        summary: execRes.summary,
        results: execRes.results,
        notifiedCount: execRes.notified_count,
        legacyProgress: legacyCells.length > 0 ? `正在为 ${legacyCells.length} 项旧版目标兼容推送…` : null,
      };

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
          driftFromPreview: drift,
        });
        const targetBySig = new Map(targets.map(t => [t.id, t]));
        const legacyMsg = await input.runLegacyPush(legacyCells, targetBySig, (completed, total, label) => {
          const cur = sessions.get(key);
          if (!cur) return;
          update({
            ...cur,
            progress: { stage: 'legacy_push', completed, total, label },
          });
        });
        outcome = { ...outcome, legacyProgress: legacyMsg };
      }

      const doneState: BatchGrantSessionState = {
        ...(sessions.get(key) ?? initial),
        phase: 'done',
        progress: null,
        error: null,
        outcome,
        driftFromPreview: drift,
        finishedAt: Date.now(),
      };
      update(doneState);
      return doneState;
    } catch (e: any) {
      const errState: BatchGrantSessionState = {
        ...(sessions.get(key) ?? initial),
        phase: 'failed',
        progress: null,
        error: String(e?.message ?? '批量授权未能完成，请重试'),
        finishedAt: Date.now(),
      };
      update(errState);
      return errState;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, job);
  return job;
}
