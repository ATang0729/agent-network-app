// #5998 — 聊天等待态分阶段提示（已送达 → 节点已收到，正在启动 <AI>… → 正在思考… + 超 5 秒耗时说明）
//
// 关键口径（ANet负责人 2026-12-06 定版）：
//   1. `runtime_submitted` / `consumed` 两种 `task_stage` SSE 推送里 `status` 可能是更新前的值，
//      因此阶段判定**必须以 `consumed_at` / `runtime_submitted_at` 时间戳优先**，绝不依赖 `status`；
//   2. 运行时名只映射为人话友好名（Antigravity / Claude / Codex / OpenCode / Grok），零内部 ID；
//   3. 等待超过 5 秒仍未出正文时温和补充「这类 AI 启动较慢，通常 10–30 秒」；
//   4. 合并 `task_stage` 与轮询快照时严格单调递增，杜绝阶段倒退闪烁。

import type { HubTask } from './api';
import { friendlySharedRuntimeName } from './hub-skills';

export type ChatWaitingStage = 'delivered' | 'starting' | 'thinking' | 'failed' | 'ended';

export interface ChatWaitingState {
  stage: ChatWaitingStage;
  runtimeName: string | null;
  showSlowHint: boolean;
  elapsedMs: number | null;
}

export interface TaskStagePatch {
  task_id: string;
  status: string;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
}

/** 超过 5 秒未出正文时显示温和的慢启动说明。 */
export const SLOW_START_HINT_MS = 5_000;

/** 超过 10 分钟视为历史滞留消息，不再展示「通常 10–30 秒」或绑定节点当前 working 态。 */
export const STALE_WAITING_MS = 10 * 60 * 1000;

const TERMINAL_SUCCESS = new Set(['replied', 'completed', 'done']);
const TERMINAL_FAILED = new Set(['failed', 'timeout', 'expired']);
const TERMINAL_ENDED = new Set(['cancelled', 'canceled']);
const ACTIVE_STARTED = new Set(['running', 'in_progress', 'started']);
const ACTIVE_ACKED = new Set(['acked']);

const NON_TERMINAL_RANK: Record<string, number> = {
  pending: 0,
  created: 0,
  queued: 0,
  restarting: 0,
  delivered: 1,
  acked: 2,
  running: 3,
  in_progress: 3,
  started: 3,
};

const STAGE_OVERLAY_CAP = 64;

const stamped = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** 将内部 runtime 标识映射为面向用户的友好名称（零内部 ID 暴露）。 */
export function friendlyChatRuntimeName(runtime?: string | null): string | null {
  return friendlySharedRuntimeName(runtime);
}

/** 兼容 Hub 的 SQLite UTC 字符串（YYYY-MM-DD HH:MM:SS）与 ISO 8601 字符串。 */
export function parseHubTimestampMs(raw?: string | null): number | null {
  if (!stamped(raw)) return null;
  const s = raw.trim();
  const normalized = s.includes('T')
    ? (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`)
    : `${s.replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function isTerminalTaskStatus(status?: string | null): boolean {
  const s = (status ?? '').trim().toLowerCase();
  return TERMINAL_SUCCESS.has(s) || TERMINAL_FAILED.has(s) || TERMINAL_ENDED.has(s);
}

function isWorkingSession(status?: string | null): boolean {
  const s = (status ?? '').trim().toLowerCase();
  return s === 'working' || s === 'running' || s === 'busy';
}

function isOfflineSession(status?: string | null): boolean {
  return (status ?? '').trim().toLowerCase() === 'offline';
}

function taskElapsedMs(task: Pick<HubTask, 'created_at' | 'delivered_at'>, nowMs: number): number | null {
  const origin = parseHubTimestampMs(task.delivered_at) ?? parseHubTimestampMs(task.created_at);
  if (origin === null) return null;
  return Math.max(0, nowMs - origin);
}

/**
 * 解析聊天等待态阶段（时间戳优先，其次才是 status / 节点 working 态）：
 *   1) 终态（replied/result → null；failed/timeout/expired → failed；cancelled → ended）
 *   2) `consumed_at` 已落盘 → `thinking`（无视陈旧 status）
 *   3) `runtime_submitted_at` 已落盘 → `starting`（无视陈旧 status，也不被 working 误提前为 thinking）
 *   4) `acked` / `running` / 最新一条近期消息且节点 `working` → `starting`
 *   5) 其余等待态 → `delivered`
 */
export function resolveChatWaitingState(input: {
  task: Pick<HubTask, 'status' | 'created_at' | 'delivered_at' | 'started_at' | 'runtime_submitted_at' | 'consumed_at' | 'result' | 'reply'>;
  runtime?: string | null;
  sessionStatus?: string | null;
  isLatestWaiting?: boolean;
  nowMs?: number;
}): ChatWaitingState | null {
  const { task, runtime, sessionStatus, isLatestWaiting = false } = input;
  const nowMs = input.nowMs ?? Date.now();
  const status = (task.status ?? '').trim().toLowerCase();
  const runtimeName = friendlyChatRuntimeName(runtime);

  if (TERMINAL_FAILED.has(status)) {
    return { stage: 'failed', runtimeName, showSlowHint: false, elapsedMs: null };
  }
  if (TERMINAL_ENDED.has(status)) {
    return { stage: 'ended', runtimeName, showSlowHint: false, elapsedMs: null };
  }
  if (TERMINAL_SUCCESS.has(status) || stamped(task.result) || stamped(task.reply)) {
    return null;
  }

  const elapsedMs = taskElapsedMs(task, nowMs);
  const recent = elapsedMs === null || elapsedMs < STALE_WAITING_MS;

  let stage: ChatWaitingStage;
  if (stamped(task.consumed_at)) {
    stage = 'thinking';
  } else if (stamped(task.runtime_submitted_at)) {
    stage = 'starting';
  } else if (ACTIVE_ACKED.has(status) || ACTIVE_STARTED.has(status) || (isLatestWaiting && recent && isWorkingSession(sessionStatus))) {
    stage = 'starting';
  } else {
    stage = 'delivered';
  }

  const showSlowHint =
    stage === 'starting'
    && elapsedMs !== null
    && elapsedMs >= SLOW_START_HINT_MS
    && elapsedMs < STALE_WAITING_MS
    && !isOfflineSession(sessionStatus);

  return { stage, runtimeName, showSlowHint, elapsedMs };
}

/**
 * 计算下一次需要触发「超 5 秒补充提示」重绘的精确延迟（ms）。
 * 所有等待消息都已满 5 秒或已有回复时返回 null（零空闲定时器）。
 */
export function nextSlowHintDelayMs(
  tasks: ReadonlyArray<Pick<HubTask, 'status' | 'created_at' | 'delivered_at' | 'consumed_at' | 'result' | 'reply'> & { _localId?: string }>,
  nowMs = Date.now(),
): number | null {
  let minDelay: number | null = null;
  for (const task of tasks) {
    if (task._localId) continue;
    if (stamped(task.result) || stamped(task.reply) || isTerminalTaskStatus(task.status)) continue;
    if (stamped(task.consumed_at)) continue;
    const elapsed = taskElapsedMs(task, nowMs);
    if (elapsed === null || elapsed >= SLOW_START_HINT_MS) continue;
    const remaining = SLOW_START_HINT_MS - elapsed + 40;
    if (minDelay === null || remaining < minDelay) minDelay = remaining;
  }
  return minDelay;
}

function mergeStageMonotonic<T extends HubTask>(row: T, patch: TaskStagePatch): T {
  if (stamped(row.result) || stamped(row.reply) || isTerminalTaskStatus(row.status)) return row;

  const nextSubmitted = stamped(patch.runtime_submitted_at) ? patch.runtime_submitted_at : row.runtime_submitted_at;
  const nextConsumed = stamped(patch.consumed_at) ? patch.consumed_at : row.consumed_at;

  const curStatus = (row.status ?? '').trim().toLowerCase();
  const patchStatus = (patch.status ?? '').trim().toLowerCase();
  const curRank = curStatus in NON_TERMINAL_RANK ? NON_TERMINAL_RANK[curStatus] : -1;
  const patchRank = patchStatus in NON_TERMINAL_RANK ? NON_TERMINAL_RANK[patchStatus] : -1;
  const nextStatus = patchRank > curRank ? patch.status : row.status;

  if (
    nextStatus === row.status
    && nextSubmitted === row.runtime_submitted_at
    && nextConsumed === row.consumed_at
  ) {
    return row;
  }
  return {
    ...row,
    ...(nextStatus !== undefined ? { status: nextStatus } : {}),
    ...(nextSubmitted !== undefined ? { runtime_submitted_at: nextSubmitted } : {}),
    ...(nextConsumed !== undefined ? { consumed_at: nextConsumed } : {}),
  };
}

/** 将实时收到的 `task_stage` 写入按会话隔离的单调叠加表，防止陈旧轮询回退阶段。 */
export function recordStageOverlay(overlays: Map<string, TaskStagePatch>, patch: TaskStagePatch): void {
  const prev = overlays.get(patch.task_id);
  if (!prev) {
    overlays.set(patch.task_id, { ...patch });
    if (overlays.size > STAGE_OVERLAY_CAP) {
      const oldest = overlays.keys().next().value;
      if (oldest) overlays.delete(oldest);
    }
    return;
  }
  const prevRank = NON_TERMINAL_RANK[(prev.status ?? '').trim().toLowerCase()] ?? -1;
  const nextRank = NON_TERMINAL_RANK[(patch.status ?? '').trim().toLowerCase()] ?? -1;
  overlays.set(patch.task_id, {
    task_id: patch.task_id,
    status: nextRank > prevRank ? patch.status : prev.status,
    runtime_submitted_at: stamped(patch.runtime_submitted_at) ? patch.runtime_submitted_at : prev.runtime_submitted_at,
    consumed_at: stamped(patch.consumed_at) ? patch.consumed_at : prev.consumed_at,
  });
}

/** 就地将一条 `task_stage` SSE 合并进当前消息列表（无变化返回原引用，零多余重绘）。 */
export function applyTaskStageToMessages<T extends HubTask>(messages: T[], patch: TaskStagePatch): T[] {
  let changed = false;
  const next = messages.map(m => {
    if (m.task_id !== patch.task_id) return m;
    const updated = mergeStageMonotonic(m, patch);
    if (updated !== m) changed = true;
    return updated;
  });
  return changed ? next : messages;
}

/** 轮询返回消息后叠加本地单调 `task_stage` 记录；已进入终态的任务顺手清理叠加项。 */
export function applyStageOverlaysToMessages<T extends HubTask>(
  messages: T[],
  overlays: Map<string, TaskStagePatch>,
): T[] {
  if (overlays.size === 0) return messages;
  let changed = false;
  const next = messages.map(m => {
    if (!m.task_id) return m;
    const overlay = overlays.get(m.task_id);
    if (!overlay) return m;
    if (stamped(m.result) || stamped(m.reply) || isTerminalTaskStatus(m.status)) {
      overlays.delete(m.task_id);
      return m;
    }
    const updated = mergeStageMonotonic(m, overlay);
    if (updated !== m) changed = true;
    return updated;
  });
  return changed ? next : messages;
}
