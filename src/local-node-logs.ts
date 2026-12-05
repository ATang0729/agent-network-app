// 桌面端同机节点日志本机直连桥接（#5987）。
//
// 仅在 Tauri 桌面端生效（非 Tauri / Web / iOS / Android 一律返回未命中，无缝回退 Hub logs_tail）。
// 严禁前端拼路径或传任意路径：只把 node_id 与 Hub 上报的 config_path / project_dir 交给 Rust 侧
// 严格核验 config.json 内 node_id 一致性并防符号链接；脱敏与过滤均在 Rust 侧完成。
// 纯逻辑，不 import react-native。

import { isTauriDesktop } from './desktop-download';
import { logFileBase, normalizeLogKey, type LogLevel, type LogLevelFilter, type LogLine, type LogsTail } from './node-logs';

/** 本机直连首屏读取行数（突破 Hub 150 行默认与 768 KB 上限）。 */
export const LOCAL_LOGS_INITIAL_LINES = 2000;
/** 本机直连「加载更早的」每次步进。 */
export const LOCAL_LOGS_MORE_STEP = 2000;
/** 本机直连最大加载行数上限（远高于 Hub 2000 行上限）。 */
export const LOCAL_LOGS_MAX_LINES = 20_000;
/** 本机实时跟随内存保留上限。 */
export const LOCAL_LOGS_KEEP_MAX = 20_000;

export const LOCAL_LOGS_EVENT_NAME = 'local-node-logs-event';

export type NodeLogSourceMode = 'local' | 'remote';

export interface LocalNodeIdentity {
  nodeId: string;
  configPath?: string | null;
  projectDir?: string | null;
  alias?: string | null;
}

export interface LocalNodeLogProbe {
  matched: boolean;
  hasLogsDir: boolean;
  files: string[];
}

export interface LocalNodeLogReadQuery extends LocalNodeIdentity {
  lines?: number;
  level?: LogLevelFilter;
  grep?: string;
  sinceTs?: number | null;
}

export interface LocalNodeLogWatchOptions extends LocalNodeIdentity {
  level?: LogLevelFilter;
  grep?: string;
  onLines: (lines: LogLine[], files: string[], nowTs: number | null) => void;
  onError?: (message: string) => void;
}

type RawLocalEvent =
  | { kind: 'lines'; watch_id: string; files?: unknown; lines?: unknown; now_ts?: unknown }
  | { kind: 'error'; watch_id: string; error?: unknown };

const LEVELS = new Set<string>(['debug', 'info', 'warn', 'error']);

export function canUseLocalNodeLogs(): boolean {
  return isTauriDesktop();
}

export function localMoreLinesCount(have: number, matched: number): number | null {
  if (have >= LOCAL_LOGS_MAX_LINES || matched <= have) return null;
  return Math.min(LOCAL_LOGS_MAX_LINES, have + LOCAL_LOGS_MORE_STEP);
}

export function logSourceLabel(mode: NodeLogSourceMode): string {
  return mode === 'local' ? '本机直连' : '经 Hub 远程';
}

export function normalizeLocalLogLines(rawLines: unknown): LogLine[] {
  if (!Array.isArray(rawLines)) return [];
  const out: LogLine[] = [];
  for (const l of rawLines) {
    if (!l || typeof l !== 'object') continue;
    const item = l as Record<string, unknown>;
    if (typeof item.text !== 'string' || typeof item.key !== 'string') continue;
    out.push({
      ts: typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : null,
      level: typeof item.level === 'string' && LEVELS.has(item.level) ? (item.level as LogLevel) : null,
      text: item.text.replace(/\r\n?/g, '\n').replace(/\n$/, ''),
      key: normalizeLogKey(item.key),
    });
  }
  return out;
}

export function normalizeLocalLogsTail(raw: unknown): LogsTail | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.lines)) return null;
  const lines = normalizeLocalLogLines(obj.lines);
  const files = Array.isArray(obj.files)
    ? obj.files.filter((f): f is string => typeof f === 'string').map(logFileBase)
    : [];
  return {
    files,
    lines,
    truncated: obj.truncated === true,
    matched: typeof obj.matched === 'number' && Number.isFinite(obj.matched) ? obj.matched : lines.length,
    now_ts: typeof obj.now_ts === 'number' && Number.isFinite(obj.now_ts) ? obj.now_ts : null,
  };
}

async function invokeTauri<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

/** 探测目标节点是否与桌面端同机（Rust 侧严格核验 config.json 内 node_id 一致性）。 */
export async function probeLocalNodeLogs(id: LocalNodeIdentity): Promise<LocalNodeLogProbe> {
  if (!canUseLocalNodeLogs() || !id.nodeId.trim()) {
    return { matched: false, hasLogsDir: false, files: [] };
  }
  try {
    const raw = await invokeTauri<Record<string, unknown> | null>('probe_local_node_logs', {
      nodeId: id.nodeId.trim(),
      configPath: id.configPath ?? null,
      projectDir: id.projectDir ?? null,
      alias: id.alias ?? null,
    });
    if (!raw || typeof raw !== 'object' || raw.matched !== true) {
      return { matched: false, hasLogsDir: false, files: [] };
    }
    const files = Array.isArray(raw.files)
      ? raw.files.filter((f): f is string => typeof f === 'string').map(logFileBase)
      : [];
    return {
      matched: true,
      hasLogsDir: raw.has_logs_dir === true,
      files,
    };
  } catch {
    return { matched: false, hasLogsDir: false, files: [] };
  }
}

/** 从本机直接读取已核验节点的运行日志（已脱敏、后过滤，突破 Hub 768 KB / 2000 行上限）。 */
export async function readLocalNodeLogs(
  q: LocalNodeLogReadQuery,
): Promise<{ ok: true; tail: LogsTail } | { ok: false; message: string }> {
  if (!canUseLocalNodeLogs() || !q.nodeId.trim()) {
    return { ok: false, message: '当前环境不支持本机直连读取' };
  }
  try {
    const raw = await invokeTauri<unknown>('read_local_node_logs', {
      nodeId: q.nodeId.trim(),
      configPath: q.configPath ?? null,
      projectDir: q.projectDir ?? null,
      alias: q.alias ?? null,
      lines: q.lines ?? LOCAL_LOGS_INITIAL_LINES,
      level: q.level && q.level !== 'all' ? q.level : null,
      grep: q.grep?.trim() ? q.grep.trim() : null,
      sinceTs: typeof q.sinceTs === 'number' && q.sinceTs > 0 ? q.sinceTs : null,
    });
    const tail = normalizeLocalLogsTail(raw);
    if (!tail) return { ok: false, message: '本机日志返回格式无法解析' };
    return { ok: true, tail };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('local_node_not_verified')) {
      return { ok: false, message: '本机节点校验未通过，已无法直连读取' };
    }
    return { ok: false, message: `本机读取日志失败：${msg}` };
  }
}

/**
 * 启动 OS 原生文件监听（Rust notify crate），按字节偏移增量推送新日志行。
 * 返回同步 stop() 清理函数：关闭页面、切换节点或关闭跟随时立即注销事件并释放 watcher。
 */
export function watchLocalNodeLogs(opts: LocalNodeLogWatchOptions): () => void {
  if (!canUseLocalNodeLogs() || !opts.nodeId.trim()) {
    return () => undefined;
  }
  const watchId = `local-log-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let stopped = false;
  let unlisten: (() => void) | undefined;

  void Promise.all([import('@tauri-apps/api/core'), import('@tauri-apps/api/event')])
    .then(async ([core, events]) => {
      if (stopped) return;
      unlisten = await events.listen<RawLocalEvent>(LOCAL_LOGS_EVENT_NAME, ({ payload }) => {
        if (stopped || !payload || payload.watch_id !== watchId) return;
        if (payload.kind === 'lines') {
          const lines = normalizeLocalLogLines(payload.lines);
          const files = Array.isArray(payload.files)
            ? payload.files.filter((f): f is string => typeof f === 'string').map(logFileBase)
            : [];
          const nowTs = typeof payload.now_ts === 'number' && Number.isFinite(payload.now_ts) ? payload.now_ts : null;
          if (lines.length) opts.onLines(lines, files, nowTs);
          return;
        }
        if (payload.kind === 'error') {
          opts.onError?.(typeof payload.error === 'string' && payload.error ? payload.error : '本机日志监听异常');
        }
      });
      if (stopped) {
        unlisten();
        unlisten = undefined;
        return;
      }
      await core.invoke('start_local_node_logs_watch', {
        watchId,
        nodeId: opts.nodeId.trim(),
        configPath: opts.configPath ?? null,
        projectDir: opts.projectDir ?? null,
        alias: opts.alias ?? null,
        level: opts.level && opts.level !== 'all' ? opts.level : null,
        grep: opts.grep?.trim() ? opts.grep.trim() : null,
      });
    })
    .catch((e) => {
      if (!stopped) {
        opts.onError?.(e instanceof Error ? e.message : String(e));
      }
    });

  return () => {
    stopped = true;
    unlisten?.();
    unlisten = undefined;
    void invokeTauri('stop_local_node_logs_watch', { watchId }).catch(() => undefined);
  };
}
