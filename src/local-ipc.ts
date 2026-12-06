// 桌面端同机私有 IPC 薄客户端（#5996 PR-A，供 PR-B 聊天过程流与即时打断/停止复用）。
//
// 安全与协议硬约束：
// 1. 仅调用单一受控 Tauri 命令 `local_ipc_command`，前端只传 `node_id` 与当前登录会话信息，
//    绝不传任何路径或 IPC token（socket 路径、0700/0600 核验、内核 peer UID 校验与 auth token 全部隔离在 Rust 侧）。
// 2. 非 Tauri / Web / iOS / Android 一律 fail-closed 返回 `{ ok: false, matched: false, supported: false, code: 'unsupported' }`，
//    上层可直接静默回退现有 Hub 通道。
// 3. 多账号/多网络严格隔离：`activateLocalIpcScope` 切账号或登出时同步递增值域代数阻断晚到事件并立刻调用 Rust `clear_scope` 断连。
// 4. 纯逻辑，不 import react-native。

import type { HubConfig } from './api';
import { isTauriDesktop } from './desktop-download';
import { localNodeLogsScope } from './local-node-logs';

export const LOCAL_IPC_PROTOCOL_VERSION = 1;
export const LOCAL_IPC_COMMAND = 'local_ipc_command';
export const LOCAL_IPC_EVENT_NAME = 'local-ipc-event';

export const LOCAL_IPC_ALLOWED_EVENT_KINDS = [
  'phase',
  'thinking',
  'tool_start',
  'tool_end',
  'text_delta',
  'stdout',
  'turn_state',
  'dropped',
] as const;

export type LocalIpcEventKind = (typeof LOCAL_IPC_ALLOWED_EVENT_KINDS)[number];
const ALLOWED_EVENT_KIND_SET = new Set<string>(LOCAL_IPC_ALLOWED_EVENT_KINDS);

export type LocalIpcNodeState = 'idle' | 'working';

export type LocalIpcPhase =
  | 'idle'
  | 'spawning'
  | 'connecting'
  | 'loading_session'
  | 'setting_model'
  | 'prompting'
  | 'thinking'
  | 'running_tool'
  | 'streaming';

const VALID_PHASES = new Set<string>([
  'idle',
  'spawning',
  'connecting',
  'loading_session',
  'setting_model',
  'prompting',
  'thinking',
  'running_tool',
  'streaming',
]);

export interface LocalIpcCapabilities {
  interrupt: boolean;
  stop: boolean;
  steer: boolean;
}

export interface LocalIpcEvent {
  seq: number;
  ts: string;
  taskId: string | null;
  kind: LocalIpcEventKind;
  data: Record<string, unknown>;
}

export interface LocalIpcEventNotification {
  kind: 'event';
  scope: string;
  nodeId: string;
  connId: string;
  event: LocalIpcEvent;
}

export type LocalIpcConnectionState = 'connected' | 'disconnected';

export interface LocalIpcStateNotification {
  kind: 'state';
  scope: string;
  nodeId: string;
  connId: string;
  state: LocalIpcConnectionState;
  code: string | null;
  reason: string | null;
}

export type LocalIpcNotification = LocalIpcEventNotification | LocalIpcStateNotification;

export type LocalIpcSessionConfig = Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'> & {
  profileId?: string;
  username?: string;
};

export interface LocalIpcFailure {
  ok: false;
  matched: boolean;
  supported: boolean;
  code: string;
  error: string;
}

export type LocalIpcConnectResult =
  | {
      ok: true;
      matched: true;
      supported: true;
      connId: string;
      scope: string;
      nodeId: string;
      runtime: string | null;
      capabilities: LocalIpcCapabilities;
      subscribed: boolean;
      replayFromSeq: number;
      latestSeq: number;
    }
  | LocalIpcFailure;

export type LocalIpcStatusResult =
  | {
      ok: true;
      matched: true;
      supported: true;
      connId: string;
      scope: string;
      nodeId: string;
      state: LocalIpcNodeState;
      phase: LocalIpcPhase;
      activeTaskId: string | null;
      lastSeq: number;
    }
  | LocalIpcFailure;

export type LocalIpcControlResult =
  | {
      ok: true;
      matched: true;
      supported: true;
      connId: string;
      scope: string;
      nodeId: string;
      interrupted: boolean;
      reason: string | null;
    }
  | (LocalIpcFailure & {
      interrupted: false;
      reason: string | null;
    });

export interface LocalIpcDisconnectResult {
  ok: boolean;
  matched: boolean;
  supported: boolean;
  nodeId: string;
  code?: string;
  error?: string;
}

export interface LocalIpcClearScopeResult {
  ok: boolean;
  matched: boolean;
  supported: boolean;
  code?: string;
  error?: string;
}

interface RawLocalIpcResponse {
  ok?: unknown;
  matched?: unknown;
  supported?: unknown;
  code?: unknown;
  reason?: unknown;
  error?: unknown;
  conn_id?: unknown;
  scope?: unknown;
  node_id?: unknown;
  runtime?: unknown;
  capabilities?: unknown;
  subscribed?: unknown;
  replay_from_seq?: unknown;
  latest_seq?: unknown;
  state?: unknown;
  phase?: unknown;
  active_task_id?: unknown;
  last_seq?: unknown;
  interrupted?: unknown;
}

// ── 测试注入钩子（仅单测使用；生产一律走 Tauri core/event）──

export type LocalIpcInvoker = <T>(cmd: string, args: { req: Record<string, unknown> }) => Promise<T>;
export type LocalIpcEventListener = (
  eventName: string,
  handler: (event: { payload: unknown }) => void,
) => Promise<() => void>;

let testInvokerOverride: LocalIpcInvoker | null = null;
let testListenerOverride: LocalIpcEventListener | null = null;

export function setLocalIpcInvokerForTest(fn: LocalIpcInvoker | null): void {
  testInvokerOverride = fn;
}

export function setLocalIpcEventListenerForTest(fn: LocalIpcEventListener | null): void {
  testListenerOverride = fn;
}

// ── 多账号/网络作用域代数隔离（防止切账号后晚到事件或旧订阅串台）──

let activeLogicalScope = '';
let scopeEpoch = 0;

export function getActiveLocalIpcLogicalScope(): string {
  return activeLogicalScope;
}

export function getLocalIpcScopeEpoch(): number {
  return scopeEpoch;
}

export function resetLocalIpcClientStateForTest(): void {
  activeLogicalScope = '';
  scopeEpoch = 0;
}

/**
 * 校验 node_id 合法性（与 Rust `validate_node_id` 保持一致，在进入 IPC 前前置拦截非法字符或路径穿越）。
 */
export function isValidLocalIpcNodeId(raw: string | null | undefined): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    /[\s\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return false;
  }
  return true;
}

export function canUseLocalIpc(): boolean {
  return Boolean(testInvokerOverride) || isTauriDesktop();
}

function sanitizeClientText(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('/home/') ||
    trimmed.includes('/Users/') ||
    /[A-Za-z]:\\/.test(trimmed) ||
    /\b(?:ntok|utok|atok)_[A-Za-z0-9_-]{8,}\b/.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

/**
 * 将底层 IPC 错误码映射为面向用户的简明中文文案，绝不透传本机路径或凭据片段。
 */
export function describeLocalIpcError(code?: string | null, fallback?: string | null): string {
  switch (code) {
    case 'unsupported':
      return '当前环境不支持本机私有 IPC，已回退 Hub 通道';
    case 'invalid_node_id':
      return '目标节点标识无效';
    case 'unauthorized':
      return '当前账号无权访问该本机节点';
    case 'not_local':
    case 'discovery_missing':
    case 'run_dir_missing':
    case 'socket_missing':
      return '目标节点未在本机开启私有 IPC，已回退 Hub 通道';
    case 'peer_uid_mismatch':
    case 'peer_uid_check_failed':
    case 'peer_uid_unsupported':
      return '本机 IPC 进程归属校验未通过，已拒绝直连并回退 Hub 通道';
    case 'unsafe_discovery_path':
    case 'unsafe_discovery_file':
    case 'unsafe_discovery_mode':
    case 'discovery_owner_mismatch':
    case 'unsafe_run_dir':
    case 'unsafe_run_dir_mode':
    case 'run_dir_owner_mismatch':
    case 'unsafe_socket_path':
    case 'unsafe_socket_type':
    case 'unsafe_socket_mode':
    case 'socket_owner_mismatch':
    case 'socket_outside_run_dir':
    case 'socket_name_mismatch':
    case 'socket_identity_missing':
    case 'socket_identity_mismatch':
      return '本机 IPC 安全校验未通过，已拒绝直连并回退 Hub 通道';
    case 'hub_origin_mismatch':
    case 'network_id_mismatch':
    case 'node_id_mismatch':
      return '本机节点所属账号或网络与当前会话不一致，已拒绝直连';
    case 'auth_failed':
    case 'auth_timeout':
    case 'auth_closed':
      return '本机 IPC 握手失败，已回退 Hub 通道';
    case 'too_many_clients':
      return '本机 IPC 并发连接数已达上限，已回退 Hub 通道';
    case 'rate_limited':
      return '操作过于频繁，请稍后再试';
    case 'no_active_turn':
      return '当前没有正在执行的轮次';
    case 'not_supported':
      return '当前节点运行时暂不支持该控制指令';
    case 'timeout':
      return '本机 IPC 响应超时，已回退 Hub 通道';
    case 'disconnected':
    case 'connect_failed':
    case 'eof':
      return '本机 IPC 连接已断开，已回退 Hub 通道';
    default:
      return sanitizeClientText(fallback, '本机 IPC 暂不可用，已回退 Hub 通道');
  }
}

async function invokeLocalIpc(req: Record<string, unknown>): Promise<RawLocalIpcResponse> {
  if (testInvokerOverride) {
    return testInvokerOverride<RawLocalIpcResponse>(LOCAL_IPC_COMMAND, { req });
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<RawLocalIpcResponse>(LOCAL_IPC_COMMAND, { req });
}

function unsupportedFailure(): LocalIpcFailure {
  return {
    ok: false,
    matched: false,
    supported: false,
    code: 'unsupported',
    error: describeLocalIpcError('unsupported'),
  };
}

function hasValidSession(cfg: LocalIpcSessionConfig | null | undefined): cfg is LocalIpcSessionConfig {
  return Boolean(cfg && cfg.serverUrl.trim() && cfg.token.trim());
}

function normalizeCapabilities(raw: unknown): LocalIpcCapabilities {
  if (!raw || typeof raw !== 'object') {
    return { interrupt: false, stop: false, steer: false };
  }
  const obj = raw as Record<string, unknown>;
  return {
    interrupt: Boolean(obj.interrupt),
    stop: Boolean(obj.stop),
    steer: Boolean(obj.steer),
  };
}

function asNonNegativeInt(raw: unknown, fallback = 0): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
}

function asOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return t ? t : null;
}

function toFailure(raw: RawLocalIpcResponse | null | undefined, fallbackCode = 'internal_error'): LocalIpcFailure {
  const code = asOptionalString(raw?.code) ?? fallbackCode;
  const supported = typeof raw?.supported === 'boolean' ? raw.supported : code !== 'unsupported';
  const matched = typeof raw?.matched === 'boolean' ? raw.matched : false;
  return {
    ok: false,
    matched,
    supported,
    code,
    error: describeLocalIpcError(code, asOptionalString(raw?.error)),
  };
}

/**
 * 切换当前登录账号/网络作用域或登出（传入 null / 空串）时调用：
 * 1. 同步递增客户端作用域代数，确保任何未卸载的旧订阅回调立刻静默丢弃；
 * 2. 立即通知 Rust 侧 `clear_scope` 断开全部旧账号 IPC 连接并清空状态。
 */
export async function activateLocalIpcScope(
  cfgOrScope: LocalIpcSessionConfig | string | null | undefined,
): Promise<LocalIpcClearScopeResult> {
  const nextScope =
    typeof cfgOrScope === 'string'
      ? cfgOrScope.trim()
      : cfgOrScope && hasValidSession(cfgOrScope)
        ? localNodeLogsScope(cfgOrScope)
        : '';

  if (nextScope && nextScope === activeLogicalScope) {
    return { ok: true, matched: false, supported: canUseLocalIpc() };
  }

  activeLogicalScope = nextScope;
  scopeEpoch += 1;
  return clearLocalIpcScope();
}

/** 强制清空 Rust 侧全部本机 IPC 连接（登出 / 切账号 / 切网络时调用）。 */
export async function clearLocalIpcScope(rustScope?: string | null): Promise<LocalIpcClearScopeResult> {
  if (!canUseLocalIpc()) {
    return { ok: false, matched: false, supported: false, code: 'unsupported', error: describeLocalIpcError('unsupported') };
  }
  try {
    const raw = await invokeLocalIpc({
      op: 'clear_scope',
      ...(rustScope && rustScope.trim() ? { scope: rustScope.trim() } : {}),
    });
    return {
      ok: Boolean(raw?.ok),
      matched: Boolean(raw?.matched),
      supported: typeof raw?.supported === 'boolean' ? raw.supported : true,
      ...(asOptionalString(raw?.code) ? { code: asOptionalString(raw?.code)! } : {}),
    };
  } catch {
    return { ok: false, matched: false, supported: true, code: 'internal_error', error: describeLocalIpcError('internal_error') };
  }
}

/** 建立并订阅目标本机节点的私有 IPC 过程流（支持 `afterSeq` 断线续推）。 */
export async function connectLocalIpc(
  cfg: LocalIpcSessionConfig,
  nodeId: string | null | undefined,
  opts?: { afterSeq?: number },
): Promise<LocalIpcConnectResult> {
  if (!canUseLocalIpc()) return unsupportedFailure();
  if (!isValidLocalIpcNodeId(nodeId)) {
    return { ok: false, matched: false, supported: true, code: 'invalid_node_id', error: describeLocalIpcError('invalid_node_id') };
  }
  if (!hasValidSession(cfg)) {
    return { ok: false, matched: false, supported: true, code: 'unauthorized', error: describeLocalIpcError('unauthorized') };
  }
  const cleanNodeId = nodeId.trim();
  const logicalScope = localNodeLogsScope(cfg);
  if (logicalScope !== activeLogicalScope) {
    activeLogicalScope = logicalScope;
    scopeEpoch += 1;
  }
  try {
    const raw = await invokeLocalIpc({
      op: 'connect',
      node_id: cleanNodeId,
      server_url: cfg.serverUrl.trim(),
      token: cfg.token.trim(),
      network_id: cfg.networkId?.trim() || null,
      after_seq: asNonNegativeInt(opts?.afterSeq, 0),
    });
    if (raw?.ok === true) {
      return {
        ok: true,
        matched: true,
        supported: true,
        connId: asOptionalString(raw.conn_id) ?? '',
        scope: asOptionalString(raw.scope) ?? '',
        nodeId: asOptionalString(raw.node_id) ?? cleanNodeId,
        runtime: asOptionalString(raw.runtime),
        capabilities: normalizeCapabilities(raw.capabilities),
        subscribed: raw.subscribed !== false,
        replayFromSeq: asNonNegativeInt(raw.replay_from_seq, 0),
        latestSeq: asNonNegativeInt(raw.latest_seq, 0),
      };
    }
    return toFailure(raw, 'connect_failed');
  } catch {
    return toFailure(null, 'connect_failed');
  }
}

/** 查询本机节点实时运行状态与当前阶段（复用长连接，必要时自动重连）。 */
export async function getLocalIpcStatus(
  cfg: LocalIpcSessionConfig,
  nodeId: string | null | undefined,
): Promise<LocalIpcStatusResult> {
  if (!canUseLocalIpc()) return unsupportedFailure();
  if (!isValidLocalIpcNodeId(nodeId)) {
    return { ok: false, matched: false, supported: true, code: 'invalid_node_id', error: describeLocalIpcError('invalid_node_id') };
  }
  if (!hasValidSession(cfg)) {
    return { ok: false, matched: false, supported: true, code: 'unauthorized', error: describeLocalIpcError('unauthorized') };
  }
  const cleanNodeId = nodeId.trim();
  try {
    const raw = await invokeLocalIpc({
      op: 'status',
      node_id: cleanNodeId,
      server_url: cfg.serverUrl.trim(),
      token: cfg.token.trim(),
      network_id: cfg.networkId?.trim() || null,
    });
    if (raw?.ok === true) {
      const rawState = asOptionalString(raw.state);
      const state: LocalIpcNodeState = rawState === 'working' ? 'working' : 'idle';
      const rawPhase = asOptionalString(raw.phase);
      const phase: LocalIpcPhase = rawPhase && VALID_PHASES.has(rawPhase) ? (rawPhase as LocalIpcPhase) : 'idle';
      return {
        ok: true,
        matched: true,
        supported: true,
        connId: asOptionalString(raw.conn_id) ?? '',
        scope: asOptionalString(raw.scope) ?? '',
        nodeId: asOptionalString(raw.node_id) ?? cleanNodeId,
        state,
        phase,
        activeTaskId: asOptionalString(raw.active_task_id),
        lastSeq: asNonNegativeInt(raw.last_seq, 0),
      };
    }
    return toFailure(raw, 'status_failed');
  } catch {
    return toFailure(null, 'status_failed');
  }
}

async function sendLocalIpcControl(
  op: 'interrupt' | 'stop',
  cfg: LocalIpcSessionConfig,
  nodeId: string | null | undefined,
  taskId?: string | null,
): Promise<LocalIpcControlResult> {
  if (!canUseLocalIpc()) {
    return { ...unsupportedFailure(), interrupted: false, reason: null };
  }
  if (!isValidLocalIpcNodeId(nodeId)) {
    return {
      ok: false,
      matched: false,
      supported: true,
      interrupted: false,
      code: 'invalid_node_id',
      reason: null,
      error: describeLocalIpcError('invalid_node_id'),
    };
  }
  if (!hasValidSession(cfg)) {
    return {
      ok: false,
      matched: false,
      supported: true,
      interrupted: false,
      code: 'unauthorized',
      reason: null,
      error: describeLocalIpcError('unauthorized'),
    };
  }
  const cleanNodeId = nodeId.trim();
  const cleanTaskId = taskId?.trim() || null;
  try {
    const raw = await invokeLocalIpc({
      op,
      node_id: cleanNodeId,
      server_url: cfg.serverUrl.trim(),
      token: cfg.token.trim(),
      network_id: cfg.networkId?.trim() || null,
      ...(cleanTaskId ? { task_id: cleanTaskId } : {}),
    });
    if (raw?.ok === true) {
      return {
        ok: true,
        matched: true,
        supported: true,
        connId: asOptionalString(raw.conn_id) ?? '',
        scope: asOptionalString(raw.scope) ?? '',
        nodeId: asOptionalString(raw.node_id) ?? cleanNodeId,
        interrupted: Boolean(raw.interrupted),
        reason: asOptionalString(raw.reason),
      };
    }
    const fail = toFailure(raw, `${op}_failed`);
    return {
      ...fail,
      interrupted: false,
      reason: asOptionalString(raw?.reason),
    };
  } catch {
    return {
      ...toFailure(null, `${op}_failed`),
      interrupted: false,
      reason: null,
    };
  }
}

/** 即时打断本机节点当前正在运行的轮次。 */
export function interruptLocalIpc(
  cfg: LocalIpcSessionConfig,
  nodeId: string | null | undefined,
  taskId?: string | null,
): Promise<LocalIpcControlResult> {
  return sendLocalIpcControl('interrupt', cfg, nodeId, taskId);
}

/** 停止本机节点当前任务执行。 */
export function stopLocalIpc(
  cfg: LocalIpcSessionConfig,
  nodeId: string | null | undefined,
  taskId?: string | null,
): Promise<LocalIpcControlResult> {
  return sendLocalIpcControl('stop', cfg, nodeId, taskId);
}

/** 主动断开指定本机节点的私有 IPC 连接。 */
export async function disconnectLocalIpc(nodeId: string | null | undefined): Promise<LocalIpcDisconnectResult> {
  const rawNodeId = typeof nodeId === 'string' ? nodeId.trim() : '';
  if (!canUseLocalIpc()) {
    return {
      ok: false,
      matched: false,
      supported: false,
      nodeId: rawNodeId,
      code: 'unsupported',
      error: describeLocalIpcError('unsupported'),
    };
  }
  if (!isValidLocalIpcNodeId(nodeId)) {
    return {
      ok: false,
      matched: false,
      supported: true,
      nodeId: rawNodeId,
      code: 'invalid_node_id',
      error: describeLocalIpcError('invalid_node_id'),
    };
  }
  const cleanNodeId = nodeId.trim();
  try {
    const raw = await invokeLocalIpc({
      op: 'disconnect',
      node_id: cleanNodeId,
    });
    return {
      ok: Boolean(raw?.ok),
      matched: Boolean(raw?.matched),
      supported: typeof raw?.supported === 'boolean' ? raw.supported : true,
      nodeId: asOptionalString(raw?.node_id) ?? cleanNodeId,
      ...(asOptionalString(raw?.code) ? { code: asOptionalString(raw?.code)! } : {}),
    };
  } catch {
    return {
      ok: false,
      matched: false,
      supported: true,
      nodeId: cleanNodeId,
      code: 'internal_error',
      error: describeLocalIpcError('internal_error'),
    };
  }
}

/** 解析并校验来自 Tauri `local-ipc-event` 的原始推送负载（仅放行白名单事件种类）。 */
export function parseLocalIpcNotification(raw: unknown): LocalIpcNotification | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const kind = asOptionalString(obj.kind);
  const scope = asOptionalString(obj.scope);
  const nodeId = asOptionalString(obj.node_id);
  const connId = asOptionalString(obj.conn_id);
  if (!kind || !scope || !nodeId || !connId) return null;

  if (kind === 'event') {
    const ev = obj.event;
    if (!ev || typeof ev !== 'object') return null;
    const evObj = ev as Record<string, unknown>;
    const evKind = asOptionalString(evObj.kind);
    if (!evKind || !ALLOWED_EVENT_KIND_SET.has(evKind)) return null;
    const data =
      evObj.data && typeof evObj.data === 'object' && !Array.isArray(evObj.data)
        ? (evObj.data as Record<string, unknown>)
        : {};
    return {
      kind: 'event',
      scope,
      nodeId,
      connId,
      event: {
        seq: asNonNegativeInt(evObj.seq, 0),
        ts: typeof evObj.ts === 'string' ? evObj.ts : '',
        taskId: asOptionalString(evObj.task_id),
        kind: evKind as LocalIpcEventKind,
        data,
      },
    };
  }

  if (kind === 'state') {
    const state = asOptionalString(obj.state);
    if (state !== 'connected' && state !== 'disconnected') return null;
    return {
      kind: 'state',
      scope,
      nodeId,
      connId,
      state,
      code: asOptionalString(obj.code),
      reason: asOptionalString(obj.reason),
    };
  }

  return null;
}

export interface SubscribeLocalIpcOptions {
  nodeId: string;
  /** 可选：仅接收匹配 Rust scope 指纹（由 `connectLocalIpc` 返回）的事件。 */
  scope?: string | null;
  /** 可选：仅接收匹配指定 `connId` 的事件。 */
  connId?: string | null;
  onEvent?: (event: LocalIpcEvent, meta: { scope: string; nodeId: string; connId: string }) => void;
  onState?: (state: LocalIpcStateNotification) => void;
}

/**
 * 订阅 Tauri `local-ipc-event` 推送：
 * - 按 `nodeId` + 可选 `scope` / `connId` 与当前客户端作用域代数双重过滤，切账号后旧订阅立即静默失效；
 * - 非 Tauri 环境返回空释放函数，不抛错。
 */
export async function subscribeLocalIpcEvents(opts: SubscribeLocalIpcOptions): Promise<() => void> {
  if (!isValidLocalIpcNodeId(opts.nodeId)) return () => {};
  if (!testListenerOverride && !isTauriDesktop()) return () => {};

  const targetNodeId = opts.nodeId.trim();
  const targetScope = opts.scope?.trim() || null;
  const targetConnId = opts.connId?.trim() || null;
  const capturedEpoch = scopeEpoch;
  let disposed = false;

  const handleRaw = (ev: { payload: unknown }) => {
    if (disposed || capturedEpoch !== scopeEpoch) return;
    const parsed = parseLocalIpcNotification(ev?.payload);
    if (!parsed) return;
    if (parsed.nodeId !== targetNodeId) return;
    if (targetScope && parsed.scope !== targetScope) return;
    if (targetConnId && parsed.connId !== targetConnId) return;

    if (parsed.kind === 'event') {
      opts.onEvent?.(parsed.event, {
        scope: parsed.scope,
        nodeId: parsed.nodeId,
        connId: parsed.connId,
      });
    } else {
      opts.onState?.(parsed);
    }
  };

  let unlisten: (() => void) | null = null;
  if (testListenerOverride) {
    unlisten = await testListenerOverride(LOCAL_IPC_EVENT_NAME, handleRaw);
  } else {
    const { listen } = await import('@tauri-apps/api/event');
    unlisten = await listen<unknown>(LOCAL_IPC_EVENT_NAME, handleRaw);
  }

  if (disposed) {
    try { unlisten(); } catch { /* ignore */ }
    return () => {};
  }

  return () => {
    if (disposed) return;
    disposed = true;
    try { unlisten?.(); } catch { /* ignore */ }
  };
}
