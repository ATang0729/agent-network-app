// #5996 PR-B — 聊天页统一「过程」组件纯逻辑（双数据源 + DeepSeek 克制风 + 60ms 节流合并 + 零内部词 + 作用域隔离）。
//
// 职责边界：
// 1. 一个模型，两个数据源：
//    - 本机节点（Tauri Unix + local-ipc）：消费 `src/local-ipc.ts` 细粒度实时过程流（启动阶段、思考、工具调用、stdout、文本分片、轮次状态、背压 dropped）；
//    - 远程节点 / 移动端 / Windows / 本机 IPC 不可用：静默回退消费 `#5998` Hub `task_stage` 阶段事件。
// 2. 零内部词：绝不透出 `phase`、`session/load`、`ACP`、`tool_start`、`text_delta`、`turn_state` 等内部词，全部译为人话。
// 3. 性能与安全红线：
//    - `text_delta` / `stdout` / `thinking` 经 `createProcessEventBatcher` 按约 60ms 合并成一帧再渲染；
//    - 仅展示节点已脱敏内容，前端不落盘原文；单回合步骤/字符均设硬上限；重启后历史缺失时显示「过程记录未保留」；
//    - 切账号 / 切网络 / 登出立即清空全部内存过程状态，零串话。
// 纯逻辑，不 import react-native。

import type { HubTask } from './api';
import {
  friendlyChatRuntimeName,
  parseHubTimestampMs,
  type ChatWaitingState,
} from './chat-waiting-stage';
import type { LocalIpcEvent, LocalIpcPhase } from './local-ipc';

export const PROCESS_FRAME_MS = 60;
export const VISIBLE_RUNNING_STEPS = 3;
export const STDOUT_COLLAPSED_TAIL_LINES = 6;
export const MAX_STEPS_PER_TURN = 40;
export const MAX_THINKING_CHARS = 8_000;
export const MAX_STDOUT_CHARS = 12_000;
export const MAX_STDOUT_LINES = 200;
export const MAX_TOOL_DETAIL_CHARS = 2_400;
export const MAX_STREAM_PREVIEW_CHARS = 12_000;
export const MAX_TURNS_PER_CONVERSATION = 20;
export const MAX_CONVERSATIONS_PER_SCOPE = 24;
export const PROCESS_MISSING_LABEL = '过程记录未保留';

const HISTORY_INDEX_KEY_PREFIX = 'anet_chat_process_index_v1:';
const HISTORY_INDEX_CAP = 40;

export type ChatProcessSource = 'local_ipc' | 'remote_stage';
export type ChatProcessTurnStatus = 'running' | 'completed' | 'failed' | 'interrupted';
export type ChatProcessStepKind = 'stage' | 'thinking' | 'tool' | 'stdout' | 'notice';
export type ChatProcessStepStatus = 'running' | 'done' | 'error';

export interface ChatProcessStep {
  id: string;
  kind: ChatProcessStepKind;
  label: string;
  status: ChatProcessStepStatus;
  startedAtMs: number;
  durationMs: number | null;
  /** 思考正文或 stdout 文本（仅来自节点已脱敏数据，受上限裁剪）。 */
  detail?: string;
  /** 工具调用（供展开查看）：调用标识、精简参数与精简输出。 */
  toolCallId?: string | null;
  argsSummary?: string;
  outputSummary?: string;
}

export interface ChatProcessTurn {
  taskId: string;
  source: ChatProcessSource;
  status: ChatProcessTurnStatus;
  runtimeName: string | null;
  startedAtMs: number;
  endedAtMs: number | null;
  durationMs: number | null;
  headline: string;
  steps: ChatProcessStep[];
  /** 流式正文分片（来自本机 IPC `text_delta`，60ms 合帧，有界裁剪）。 */
  streamedText: string;
  /** 慢启动温和提示（远程或本机启动阶段超 5 秒）。 */
  slowStartHint: boolean;
  /** 本机 IPC 背压丢弃条数。 */
  droppedCount: number;
  /** 重启后仅存任务索引、无内存过程明细时为 true，UI 显示「过程记录未保留」。 */
  historyMissing?: boolean;
}

// ── 1. 零内部词人话映射 ──

const INTERNAL_JARGON_RE = /\b(?:session\/load|tool_start|tool_end|text_delta|turn_state|loading_session|setting_model|running_tool|runtime_submitted_at|consumed_at|local_ipc|local-ipc|phase|ACP)\b/gi;

function safeStr(raw: unknown): string {
  return typeof raw === 'string' ? raw : '';
}

function clampTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…\n${text.slice(text.length - maxChars)}`;
}

function clampHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

/** 仅提取文件名，绝不把本机绝对路径暴露给过程标题。 */
export function shortTargetName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.split('/').pop()?.trim() ?? '';
  if (!base || base === '.' || base === '..') return null;
  return base.length > 48 ? `${base.slice(0, 45)}…` : base;
}

/** 兜底清理内部协议词，确保用户可见文案零内部词。 */
export function stripInternalProcessJargon(text: string, fallback = '处理中'): string {
  const cleaned = text.replace(INTERNAL_JARGON_RE, '').replace(/\s{2,}/g, ' ').trim();
  return cleaned || fallback;
}

export function humanizeProcessPhase(
  phase: LocalIpcPhase | 'delivered' | 'starting' | string,
  runtimeName?: string | null,
): string {
  const rt = runtimeName?.trim() || null;
  switch (phase) {
    case 'delivered':
      return '已送达，等待响应';
    case 'spawning':
    case 'starting':
      return rt ? `正在启动 ${rt}` : '正在启动 AI';
    case 'connecting':
      return rt ? `正在连接 ${rt}` : '正在连接 AI';
    case 'loading_session':
      return '正在恢复对话上下文';
    case 'setting_model':
      return '正在准备模型';
    case 'prompting':
    case 'thinking':
      return '正在思考…';
    case 'running_tool':
      return '正在使用工具';
    case 'streaming':
      return '正在回复…';
    case 'idle':
      return '已完成';
    default:
      return '正在思考…';
  }
}

function extractToolTarget(data: Record<string, unknown>): string | null {
  const direct = data.path ?? data.file ?? data.filename ?? data.target ?? data.query ?? data.url;
  const fromDirect = shortTargetName(direct);
  if (fromDirect) return fromDirect;
  const args = data.args ?? data.input ?? data.arguments;
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const obj = args as Record<string, unknown>;
    const candidate = obj.path ?? obj.Path ?? obj.file_path ?? obj.file ?? obj.TargetFile ?? obj.target ?? obj.filename;
    const fromArgs = shortTargetName(candidate);
    if (fromArgs) return fromArgs;
  }
  return null;
}

export function humanizeToolLabel(
  rawToolName: unknown,
  data: Record<string, unknown> = {},
  running = true,
): string {
  const raw = safeStr(rawToolName).trim();
  const lower = raw.toLowerCase();
  const target = extractToolTarget(data);
  const prefix = running ? '正在' : '';

  if (/(?:^|_|\.)(read|view|cat|open)_?file$|^read$|^view_file$/.test(lower)) {
    return target ? `${prefix}读取文件 ${target}` : `${prefix}读取文件`;
  }
  if (/(?:edit|write|replace|patch|create)_?file|^edit$|^write$|^apply_patch$/.test(lower)) {
    return target ? `${prefix}编辑文件 ${target}` : `${prefix}编辑文件`;
  }
  if (/(?:run_?command|bash|shell|exec|terminal)/.test(lower)) {
    return `${prefix}运行命令`;
  }
  if (/(?:grep|glob|find|search_?code|ripgrep|list_?dir)/.test(lower)) {
    return `${prefix}搜索代码`;
  }
  if (/(?:web_?search|search_?web|fetch_?url|browse)/.test(lower)) {
    return `${prefix}查询资料`;
  }
  if (/(?:send_?task|send_?message|requirements_|commhub)/.test(lower)) {
    return `${prefix}同步协作信息`;
  }

  const friendly = stripInternalProcessJargon(
    raw
      .replace(/^(?:default_api:|mcp_[a-z0-9]+_)/i, '')
      .replace(/[_./-]+/g, ' '),
    '',
  );
  if (friendly && /^[A-Za-z0-9\u4e00-\u9fa5 ]{1,36}$/.test(friendly)) {
    return target ? `${prefix}调用 ${friendly}（${target}）` : `${prefix}调用 ${friendly}`;
  }
  return `${prefix}执行工具`;
}

/** 将本机控制降级错误码映射为明确的人话提示。 */
export function describeProcessControlDegrade(code?: string | null): string {
  switch ((code ?? '').trim()) {
    case 'not_supported':
      return '这个 AI 不支持在本机打断，可以在聊天里点停止';
    case 'no_active_turn':
      return '当前没有正在进行的回合';
    case 'rate_limited':
      return '操作太频繁，请稍后再试';
    case 'disconnected':
    case 'not_local':
    case 'unsupported':
      return '本机连接已切换，请在聊天里点停止';
    default:
      return '暂无法在本机打断，可以在聊天里点停止';
  }
}

function summarizeUnknownPayload(raw: unknown, maxChars = MAX_TOOL_DETAIL_CHARS): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  let text: string;
  if (typeof raw === 'string') {
    text = raw.trim();
  } else {
    try {
      text = JSON.stringify(raw, null, 2);
    } catch {
      return undefined;
    }
  }
  if (!text) return undefined;
  return clampHead(text, maxChars);
}

// ── 2. 统一过程状态创建与归约 ──

export function createEmptyProcessTurn(input: {
  taskId: string;
  source: ChatProcessSource;
  runtime?: string | null;
  startedAtMs?: number;
  headline?: string;
}): ChatProcessTurn {
  const runtimeName = friendlyChatRuntimeName(input.runtime);
  const startedAtMs = input.startedAtMs ?? Date.now();
  return {
    taskId: input.taskId,
    source: input.source,
    status: 'running',
    runtimeName,
    startedAtMs,
    endedAtMs: null,
    durationMs: null,
    headline: input.headline ?? humanizeProcessPhase('thinking', runtimeName),
    steps: [],
    streamedText: '',
    slowStartHint: false,
    droppedCount: 0,
  };
}

function parseEventTs(ts: string, fallbackMs: number): number {
  const parsed = parseHubTimestampMs(ts);
  return parsed ?? fallbackMs;
}

function enforceStepCap(steps: ChatProcessStep[]): ChatProcessStep[] {
  if (steps.length <= MAX_STEPS_PER_TURN) return steps;
  return steps.slice(steps.length - MAX_STEPS_PER_TURN);
}

function appendStdoutBounded(prev: string, chunk: string): string {
  const combined = prev ? `${prev}${chunk}` : chunk;
  const clamped = clampTail(combined, MAX_STDOUT_CHARS);
  const lines = clamped.split('\n');
  if (lines.length <= MAX_STDOUT_LINES) return clamped;
  return `…\n${lines.slice(lines.length - MAX_STDOUT_LINES).join('\n')}`;
}

function finishOpenStageSteps(steps: ChatProcessStep[], atMs: number): ChatProcessStep[] {
  let changed = false;
  const next = steps.map(step => {
    if (step.kind === 'stage' && step.status === 'running') {
      changed = true;
      return {
        ...step,
        status: 'done' as const,
        durationMs: Math.max(0, atMs - step.startedAtMs),
      };
    }
    return step;
  });
  return changed ? next : steps;
}

/** 将一条本机 IPC 事件归约进当前回合过程状态（纯函数，不可变更新）。 */
export function reduceLocalIpcEvent(
  prev: ChatProcessTurn,
  event: LocalIpcEvent,
  opts?: { runtime?: string | null; nowMs?: number },
): ChatProcessTurn {
  const atMs = parseEventTs(event.ts, opts?.nowMs ?? Date.now());
  const runtimeName = prev.runtimeName ?? friendlyChatRuntimeName(opts?.runtime);
  const data = event.data ?? {};
  const stepId = `ipc-${event.seq}-${event.kind}`;

  switch (event.kind) {
    case 'phase': {
      const rawPhase = safeStr(data.phase || data.state).trim() || 'thinking';
      const label = humanizeProcessPhase(rawPhase, runtimeName);
      let steps = finishOpenStageSteps(prev.steps, atMs);
      const last = steps[steps.length - 1];
      if (rawPhase !== 'idle' && (!last || last.kind !== 'stage' || last.label !== label)) {
        steps = enforceStepCap([
          ...steps,
          {
            id: stepId,
            kind: 'stage',
            label,
            status: 'running',
            startedAtMs: atMs,
            durationMs: null,
          },
        ]);
      }
      return {
        ...prev,
        runtimeName,
        headline: rawPhase === 'idle' ? prev.headline : label,
        steps,
      };
    }

    case 'thinking': {
      const chunk = safeStr(data.text ?? data.delta ?? data.content);
      const steps = finishOpenStageSteps(prev.steps, atMs);
      const last = steps[steps.length - 1];
      let nextSteps: ChatProcessStep[];
      if (last && last.kind === 'thinking' && last.status === 'running') {
        const merged = clampTail((last.detail ?? '') + chunk, MAX_THINKING_CHARS);
        nextSteps = [
          ...steps.slice(0, -1),
          {
            ...last,
            detail: merged,
            durationMs: Math.max(0, atMs - last.startedAtMs),
          },
        ];
      } else {
        nextSteps = enforceStepCap([
          ...steps,
          {
            id: stepId,
            kind: 'thinking',
            label: '思考过程',
            status: 'running',
            startedAtMs: atMs,
            durationMs: null,
            detail: clampTail(chunk, MAX_THINKING_CHARS),
          },
        ]);
      }
      return {
        ...prev,
        runtimeName,
        headline: '正在思考…',
        steps: nextSteps,
      };
    }

    case 'tool_start': {
      const toolName = data.tool ?? data.name ?? data.tool_name;
      const callId = safeStr(data.call_id ?? data.tool_call_id ?? data.id).trim() || null;
      const label = humanizeToolLabel(toolName, data, true);
      const argsSummary = summarizeUnknownPayload(data.args ?? data.input ?? data.arguments ?? data.summary);
      // 结束之前悬空的思考/阶段步骤
      const closed = prev.steps.map(s =>
        (s.kind === 'stage' || s.kind === 'thinking') && s.status === 'running'
          ? { ...s, status: 'done' as const, durationMs: Math.max(0, atMs - s.startedAtMs) }
          : s,
      );
      const nextSteps = enforceStepCap([
        ...closed,
        {
          id: stepId,
          kind: 'tool',
          label,
          status: 'running',
          startedAtMs: atMs,
          durationMs: null,
          toolCallId: callId,
          ...(argsSummary ? { argsSummary } : {}),
        },
      ]);
      return {
        ...prev,
        runtimeName,
        headline: label,
        steps: nextSteps,
      };
    }

    case 'tool_end': {
      const callId = safeStr(data.call_id ?? data.tool_call_id ?? data.id).trim() || null;
      const toolName = data.tool ?? data.name ?? data.tool_name;
      const failed = data.ok === false || data.error != null || safeStr(data.status).toLowerCase() === 'error';
      const explicitDuration = typeof data.duration_ms === 'number' && Number.isFinite(data.duration_ms) && data.duration_ms >= 0
        ? Math.round(data.duration_ms)
        : null;
      const outputSummary = summarizeUnknownPayload(data.output ?? data.result ?? data.summary ?? data.error);

      let matchIdx = -1;
      for (let i = prev.steps.length - 1; i >= 0; i--) {
        const s = prev.steps[i]!;
        if (s.kind !== 'tool' || s.status !== 'running') continue;
        if (callId && s.toolCallId && s.toolCallId === callId) {
          matchIdx = i;
          break;
        }
        if (matchIdx === -1) matchIdx = i;
      }

      let nextSteps: ChatProcessStep[];
      if (matchIdx >= 0) {
        const existing = prev.steps[matchIdx]!;
        const doneLabel = existing.label.startsWith('正在')
          ? existing.label.slice(2)
          : existing.label;
        const updated: ChatProcessStep = {
          ...existing,
          label: doneLabel || humanizeToolLabel(toolName, data, false),
          status: failed ? 'error' : 'done',
          durationMs: explicitDuration ?? Math.max(0, atMs - existing.startedAtMs),
          ...(outputSummary ? { outputSummary } : {}),
        };
        nextSteps = [
          ...prev.steps.slice(0, matchIdx),
          updated,
          ...prev.steps.slice(matchIdx + 1),
        ];
      } else {
        nextSteps = enforceStepCap([
          ...prev.steps,
          {
            id: stepId,
            kind: 'tool',
            label: humanizeToolLabel(toolName, data, false),
            status: failed ? 'error' : 'done',
            startedAtMs: atMs,
            durationMs: explicitDuration ?? 0,
            toolCallId: callId,
            ...(outputSummary ? { outputSummary } : {}),
          },
        ]);
      }
      return {
        ...prev,
        runtimeName,
        headline: '正在思考…',
        steps: nextSteps,
      };
    }

    case 'stdout': {
      const chunk = safeStr(data.text ?? data.chunk ?? data.line ?? data.data);
      if (!chunk) return prev;
      const last = prev.steps[prev.steps.length - 1];
      let nextSteps: ChatProcessStep[];
      if (last && last.kind === 'stdout') {
        nextSteps = [
          ...prev.steps.slice(0, -1),
          {
            ...last,
            detail: appendStdoutBounded(last.detail ?? '', chunk),
            durationMs: Math.max(0, atMs - last.startedAtMs),
          },
        ];
      } else {
        nextSteps = enforceStepCap([
          ...prev.steps,
          {
            id: stepId,
            kind: 'stdout',
            label: '命令输出',
            status: 'running',
            startedAtMs: atMs,
            durationMs: null,
            detail: appendStdoutBounded('', chunk),
          },
        ]);
      }
      return {
        ...prev,
        runtimeName,
        steps: nextSteps,
      };
    }

    case 'text_delta': {
      const chunk = safeStr(data.text ?? data.delta ?? data.content);
      if (!chunk) return prev;
      const closed = prev.steps.map(s =>
        s.status === 'running' && (s.kind === 'stage' || s.kind === 'thinking' || s.kind === 'stdout')
          ? { ...s, status: 'done' as const, durationMs: Math.max(0, atMs - s.startedAtMs) }
          : s,
      );
      return {
        ...prev,
        runtimeName,
        headline: '正在回复…',
        steps: closed,
        streamedText: clampTail(prev.streamedText + chunk, MAX_STREAM_PREVIEW_CHARS),
      };
    }

    case 'dropped': {
      const count = typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0
        ? Math.floor(data.count)
        : 1;
      const totalDropped = prev.droppedCount + count;
      const noticeLabel = `部分高频过程输出已自动精简（省略 ${totalDropped} 条）`;
      const idx = prev.steps.findIndex(s => s.kind === 'notice' && s.label.startsWith('部分高频过程输出'));
      let nextSteps: ChatProcessStep[];
      if (idx >= 0) {
        nextSteps = [
          ...prev.steps.slice(0, idx),
          { ...prev.steps[idx]!, label: noticeLabel, status: 'done' },
          ...prev.steps.slice(idx + 1),
        ];
      } else {
        nextSteps = enforceStepCap([
          ...prev.steps,
          {
            id: stepId,
            kind: 'notice',
            label: noticeLabel,
            status: 'done',
            startedAtMs: atMs,
            durationMs: null,
          },
        ]);
      }
      return {
        ...prev,
        droppedCount: totalDropped,
        steps: nextSteps,
      };
    }

    case 'turn_state': {
      const rawState = safeStr(data.state ?? data.status).trim().toLowerCase();
      if (rawState === 'started' || rawState === 'running' || rawState === 'working') {
        return {
          ...prev,
          status: 'running',
          runtimeName,
        };
      }
      const nextStatus: ChatProcessTurnStatus =
        rawState === 'failed' || rawState === 'error'
          ? 'failed'
          : rawState === 'interrupted' || rawState === 'cancelled' || rawState === 'canceled' || rawState === 'stopped'
            ? 'interrupted'
            : 'completed';
      return finalizeProcessTurn(prev, nextStatus, atMs);
    }

    default:
      return prev;
  }
}

/** 结束回合（收到回复或终态事件），收口所有运行中步骤并计算总耗时。 */
export function finalizeProcessTurn(
  turn: ChatProcessTurn,
  status: Exclude<ChatProcessTurnStatus, 'running'> = 'completed',
  endedAtMs = Date.now(),
): ChatProcessTurn {
  const closedSteps = turn.steps.map(s => {
    if (s.status !== 'running') return s;
    const doneLabel = s.kind === 'tool' && s.label.startsWith('正在') ? s.label.slice(2) : s.label;
    return {
      ...s,
      label: doneLabel,
      status: status === 'failed' ? ('error' as const) : ('done' as const),
      durationMs: s.durationMs ?? Math.max(0, endedAtMs - s.startedAtMs),
    };
  });
  const durationMs = Math.max(0, endedAtMs - turn.startedAtMs);
  return {
    ...turn,
    status,
    endedAtMs,
    durationMs,
    headline: status === 'interrupted' ? '已停止' : status === 'failed' ? '处理失败' : '已完成',
    steps: closedSteps,
  };
}

/** 从远程 `#5998` `task_stage` 等待态构造统一过程模型（与本机共用同一组件与人话文案）。 */
export function buildRemoteProcessTurn(input: {
  taskId: string;
  waiting: ChatWaitingState;
  task: Pick<HubTask, 'created_at' | 'delivered_at' | 'runtime_submitted_at' | 'consumed_at'>;
  nowMs?: number;
}): ChatProcessTurn {
  const { taskId, waiting, task } = input;
  const nowMs = input.nowMs ?? Date.now();
  const createdMs = parseHubTimestampMs(task.delivered_at) ?? parseHubTimestampMs(task.created_at) ?? nowMs;
  const submittedMs = parseHubTimestampMs(task.runtime_submitted_at);
  const consumedMs = parseHubTimestampMs(task.consumed_at);
  const rt = waiting.runtimeName;

  const steps: ChatProcessStep[] = [];
  steps.push({
    id: `${taskId}-delivered`,
    kind: 'stage',
    label: '消息已送达节点',
    status: waiting.stage === 'delivered' ? 'running' : 'done',
    startedAtMs: createdMs,
    durationMs: submittedMs ? Math.max(0, submittedMs - createdMs) : null,
  });

  if (waiting.stage === 'starting' || waiting.stage === 'thinking') {
    const startLabel = rt ? `正在启动 ${rt}` : '正在启动 AI';
    const startAt = submittedMs ?? createdMs;
    steps.push({
      id: `${taskId}-starting`,
      kind: 'stage',
      label: waiting.stage === 'thinking' ? (rt ? `已启动 ${rt}` : '已启动 AI') : startLabel,
      status: waiting.stage === 'starting' ? 'running' : 'done',
      startedAtMs: startAt,
      durationMs: consumedMs ? Math.max(0, consumedMs - startAt) : null,
    });
  }

  if (waiting.stage === 'thinking') {
    steps.push({
      id: `${taskId}-thinking`,
      kind: 'stage',
      label: '正在思考…',
      status: 'running',
      startedAtMs: consumedMs ?? nowMs,
      durationMs: null,
    });
  }

  const headline =
    waiting.stage === 'thinking'
      ? '正在思考…'
      : waiting.stage === 'starting'
        ? (rt ? `正在启动 ${rt}` : '正在启动 AI')
        : '已送达，等待响应';

  return {
    taskId,
    source: 'remote_stage',
    status: 'running',
    runtimeName: rt,
    startedAtMs: createdMs,
    endedAtMs: null,
    durationMs: null,
    headline,
    steps,
    streamedText: '',
    slowStartHint: waiting.showSlowHint,
    droppedCount: 0,
  };
}

// ── 3. DeepSeek 克制风显示计算 ──

export function formatDurationSeconds(ms: number | null | undefined): string {
  const safe = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
  const sec = Math.max(1, Math.round(safe / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m${rem}s` : `${min}m`;
}

export function formatStepDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

/** 运行中头部一行：`正在思考… · 3 个步骤 · 12s`。 */
export function formatRunningSummary(turn: ChatProcessTurn, nowMs = Date.now()): string {
  const elapsedMs = Math.max(0, nowMs - turn.startedAtMs);
  const stepCount = Math.max(1, turn.steps.length);
  const head = stripInternalProcessJargon(turn.headline, '正在思考…');
  return `${head} · ${stepCount} 个步骤 · ${formatDurationSeconds(elapsedMs)}`;
}

/** 完成后自动收起灰字一行：`已思考 18 秒 · 5 个步骤`（缺失时返回「过程记录未保留」）。 */
export function formatCompletedSummary(turn: ChatProcessTurn): string {
  if (turn.historyMissing) return PROCESS_MISSING_LABEL;
  const elapsedSec = Math.max(1, Math.round((turn.durationMs ?? 0) / 1000));
  const stepCount = Math.max(1, turn.steps.length);
  if (turn.status === 'interrupted') {
    return `已停止 · ${elapsedSec} 秒 · ${stepCount} 个步骤`;
  }
  if (turn.status === 'failed') {
    return `处理未完成 · ${elapsedSec} 秒 · ${stepCount} 个步骤`;
  }
  return `已思考 ${elapsedSec} 秒 · ${stepCount} 个步骤`;
}

/** 运行中默认最多露出最近 3 步，其余自动折叠。 */
export function selectVisibleRunningSteps(
  steps: readonly ChatProcessStep[],
  showAll: boolean,
  limit = VISIBLE_RUNNING_STEPS,
): { hiddenCount: number; visibleSteps: readonly ChatProcessStep[] } {
  if (showAll || steps.length <= limit) {
    return { hiddenCount: 0, visibleSteps: steps };
  }
  return {
    hiddenCount: steps.length - limit,
    visibleSteps: steps.slice(steps.length - limit),
  };
}

/** `stdout` 默认仅展示末尾几行，提供「展开全部」切全量。 */
export function sliceStdoutTail(
  text: string,
  expanded: boolean,
  tailLines = STDOUT_COLLAPSED_TAIL_LINES,
): { text: string; truncated: boolean; totalLines: number } {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  if (!normalized) return { text: '', truncated: false, totalLines: 0 };
  const lines = normalized.split('\n');
  if (expanded || lines.length <= tailLines) {
    return { text: normalized, truncated: false, totalLines: lines.length };
  }
  return {
    text: lines.slice(lines.length - tailLines).join('\n'),
    truncated: true,
    totalLines: lines.length,
  };
}

// ── 4. 60ms 帧节流合并器（text_delta / stdout / thinking 高频合帧）──

export interface ProcessBatcherTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export interface ProcessEventBatcher {
  push: (event: LocalIpcEvent) => void;
  flushNow: () => void;
  dispose: () => void;
}

/**
 * 将高频到达的本机 IPC 事件（尤其是 `text_delta`、`stdout`、`thinking`）按 `frameMs`（默认 60ms）
 * 合并成一帧批量交付给 React 渲染；遇到 `turn_state` 终态立即刷出，保证收起零延迟。
 */
export function createProcessEventBatcher(
  onFlush: (batch: LocalIpcEvent[]) => void,
  frameMs = PROCESS_FRAME_MS,
  timers: ProcessBatcherTimers = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
): ProcessEventBatcher {
  let queue: LocalIpcEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const flushNow = () => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
    if (disposed || queue.length === 0) return;
    const batch = queue;
    queue = [];
    onFlush(batch);
  };

  const push = (event: LocalIpcEvent) => {
    if (disposed) return;
    queue.push(event);
    const immediate = event.kind === 'turn_state';
    if (immediate) {
      flushNow();
      return;
    }
    if (timer === null) {
      timer = timers.setTimeout(flushNow, frameMs);
    }
  };

  const dispose = () => {
    disposed = true;
    queue = [];
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  };

  return { push, flushNow, dispose };
}

// ── 5. 按作用域隔离的有界过程缓存（内存保留明细；重启后仅靠 taskId 索引提示「过程记录未保留」，绝不落盘原文）──

let activeProcessScope = '';
const memoryByScope = new Map<string, Map<string, Map<string, ChatProcessTurn>>>();

export function activateChatProcessScope(scope: string | null | undefined): void {
  const next = (scope ?? '').trim();
  if (next && next === activeProcessScope) return;
  activeProcessScope = next;
  memoryByScope.clear();
}

export function clearAllChatProcessHistory(): void {
  activeProcessScope = '';
  memoryByScope.clear();
}

function historyIndexKey(scope: string, alias: string): string {
  return `${HISTORY_INDEX_KEY_PREFIX}${scope}|${alias}`;
}

function recordTaskIdInLocalIndex(scope: string, alias: string, taskId: string): void {
  if (!scope || !alias || !taskId) return;
  try {
    const key = historyIndexKey(scope, alias);
    const raw = globalThis.localStorage?.getItem(key);
    const prev: string[] = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(prev) ? prev.filter((x): x is string => typeof x === 'string' && x !== taskId) : [];
    list.unshift(taskId);
    globalThis.localStorage?.setItem(key, JSON.stringify(list.slice(0, HISTORY_INDEX_CAP)));
  } catch { /* storage unavailable */ }
}

export function hadRecordedProcessTaskId(scope: string, alias: string, taskId: string): boolean {
  if (!scope || !alias || !taskId) return false;
  try {
    const raw = globalThis.localStorage?.getItem(historyIndexKey(scope, alias));
    if (!raw) return false;
    const list = JSON.parse(raw);
    return Array.isArray(list) && list.includes(taskId);
  } catch {
    return false;
  }
}

export function saveProcessTurnHistory(scope: string, alias: string, turn: ChatProcessTurn): void {
  const s = scope.trim();
  const a = alias.trim();
  if (!s || !a || !turn.taskId) return;
  if (activeProcessScope && s !== activeProcessScope) return;
  activeProcessScope = s;

  let convMap = memoryByScope.get(s);
  if (!convMap) {
    convMap = new Map();
    memoryByScope.set(s, convMap);
  }
  let turnMap = convMap.get(a);
  if (!turnMap) {
    if (convMap.size >= MAX_CONVERSATIONS_PER_SCOPE) {
      const oldestConv = convMap.keys().next().value;
      if (oldestConv) convMap.delete(oldestConv);
    }
    turnMap = new Map();
    convMap.set(a, turnMap);
  }
  turnMap.delete(turn.taskId);
  turnMap.set(turn.taskId, turn);
  while (turnMap.size > MAX_TURNS_PER_CONVERSATION) {
    const oldestTurn = turnMap.keys().next().value;
    if (oldestTurn) turnMap.delete(oldestTurn);
    else break;
  }
  recordTaskIdInLocalIndex(s, a, turn.taskId);
}

export function getProcessTurnHistory(scope: string, alias: string, taskId: string): ChatProcessTurn | null {
  const s = scope.trim();
  const a = alias.trim();
  if (!s || !a || !taskId) return null;
  const hit = memoryByScope.get(s)?.get(a)?.get(taskId);
  if (hit) return hit;
  if (hadRecordedProcessTaskId(s, a, taskId)) {
    return {
      taskId,
      source: 'local_ipc',
      status: 'completed',
      runtimeName: null,
      startedAtMs: 0,
      endedAtMs: 0,
      durationMs: null,
      headline: PROCESS_MISSING_LABEL,
      steps: [],
      streamedText: '',
      slowStartHint: false,
      droppedCount: 0,
      historyMissing: true,
    };
  }
  return null;
}

export function getConversationProcessMap(scope: string, alias: string): ReadonlyMap<string, ChatProcessTurn> {
  const s = scope.trim();
  const a = alias.trim();
  return memoryByScope.get(s)?.get(a) ?? new Map();
}

export type ProcessStopRoute = 'local_ipc' | 'remote_hub' | 'none';

/**
 * 决定过程面板运行中行内「停止」按钮走哪条打断通道：
 * - 本机节点且 local_ipc 已连接：走本机私有 IPC（支持精确降级人话提示）；
 * - 远程节点（或本机 IPC 暂不可用）且输入栏支持打断：与 ComposerStopButton 共用同一 Hub interrupt 通道；
 * - 均不可用时返回 'none' 隐藏停止按钮。
 */
export function resolveProcessStopRoute(params: {
  source: ChatProcessTurn['source'];
  localIpcConnected: boolean;
  canHubInterrupt: boolean;
}): ProcessStopRoute {
  if (params.source === 'local_ipc' && params.localIpcConnected) return 'local_ipc';
  if (params.canHubInterrupt) return 'remote_hub';
  return 'none';
}
