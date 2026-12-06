// 桌面端同机节点日志直连桥接（#5987）。
//
// 硬约束：
// 1. Tauri 侧仅调用单一专用命令 `read_node_log`，前端绝不传任何路径参数（仅传 node_id + 游标/过滤 + 当前登录凭据供 Rust 双重核验）。
// 2. 非 Tauri / Web / iOS / Android 一律返回 matched=false，静默回退现有远程链路。
// 3. 内存 LRU 缓存上次尾部结果（按账号/网络/节点/筛选隔离），面板再次打开 <100ms 先呈现缓存尾部再后台刷新。
// 纯逻辑，不 import react-native。

import type { HubConfig, Session } from './api';
import { isTauriDesktop } from './desktop-download';
import { logFileBase, normalizeLogKey, type LogLevel, type LogLevelFilter, type LogLine, type LogsTail } from './node-logs';
import { clearLocalNodesStore, setLocalNodesForScope } from './local-node-direct';

/** 首次尾部读取行数（单次只读尾部 256 KiB 分块，不读全文件）。 */
export const LOCAL_LOGS_INITIAL_LINES = 500;
/** 向上翻页每次按游标读取行数。 */
export const LOCAL_LOGS_PAGE_LINES = 500;
/** 实时跟随内存保留上限。 */
export const LOCAL_LOGS_KEEP_MAX = 20_000;

export const LOCAL_LOGS_COMMAND = 'read_node_log';
export const LOCAL_LOGS_EVENT_NAME = 'local-node-logs-event';

export type NodeLogSourceMode = 'local' | 'remote';

export interface AuthorizedLocalNode {
  nodeId: string;
  alias: string;
}

export interface LocalLogsPage {
  matched: boolean;
  tail: LogsTail;
  hasMore: boolean;
  nextCursor: number | null;
}

export interface LocalNodeLogReadParams {
  nodeId: string;
  cfg: Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'>;
  lines?: number;
  cursor?: number | null;
  level?: LogLevelFilter;
  grep?: string;
  sinceTs?: number | null;
}

export interface LocalNodeLogWatchOptions {
  nodeId: string;
  cfg: Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'>;
  level?: LogLevelFilter;
  grep?: string;
  onLines: (lines: LogLine[], files: string[], nowTs: number | null) => void;
  onError?: (message: string) => void;
}

export interface CachedLogView {
  source: NodeLogSourceMode;
  lines: LogLine[];
  files: number;
  truncated: boolean;
  matched: number;
  nodeNow: number | null;
  hasMore: boolean;
  nextCursor: number | null;
}

type RawLocalEvent =
  | { kind: 'lines'; watch_id: string; files?: unknown; lines?: unknown; now_ts?: unknown }
  | { kind: 'error'; watch_id: string; error?: unknown };

const LEVELS = new Set<string>(['debug', 'info', 'warn', 'error']);

// ── 面板秒开缓存（<100ms，按账号/网络/节点/筛选严格隔离，有界 LRU）──
const TAIL_CACHE_MAX = 24;
const tailCache = new Map<string, CachedLogView>();
const NODE_ID_CACHE_MAX = 64;
const nodeIdCache = new Map<string, string>();
export const AUTH_SYNC_THROTTLE_MS = 10 * 60_000;
const lastAuthSyncByScope = new Map<string, number>();
const lastAuthNodeSetBySource = new Map<string, string>();

export function nodeIdSetFingerprint(nodeIds: readonly (string | null | undefined)[]): string {
  const uniq = new Set<string>();
  for (const raw of nodeIds) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id) uniq.add(id);
  }
  return Array.from(uniq).sort().join('\0');
}

/**
 * 判断当前是否需要触发一次离线授权同步（纯判定 + 记录状态，供单测直接验证）：
 * - 该账号作用域首次同步：立即触发；
 * - 距上次同步满 10 分钟（AUTH_SYNC_THROTTLE_MS）：触发；
 * - 同源列表里的 node_id 集合发生变化（新增或删除任意节点）：立刻触发；
 * - 其余情况跳过，避免给 Hub 增加常驻 `/api/nodes` 轮询负载。
 */
export function consumeAuthSyncSlot(
  scope: string,
  now: number,
  opts?: { nodeIds?: readonly (string | null | undefined)[]; source?: 'sessions' | 'nodes' },
): boolean {
  if (!scope) return false;
  const sourceKey = opts?.nodeIds !== undefined ? `${scope}|${opts.source ?? 'nodes'}` : null;
  const nextSet = opts?.nodeIds !== undefined ? nodeIdSetFingerprint(opts.nodeIds) : null;
  const prevSet = sourceKey !== null ? lastAuthNodeSetBySource.get(sourceKey) : undefined;
  const prevAt = lastAuthSyncByScope.get(scope);

  const setChanged = sourceKey !== null && prevSet !== undefined && prevSet !== nextSet;
  const throttleElapsed = prevAt === undefined || now - prevAt >= AUTH_SYNC_THROTTLE_MS;

  if (sourceKey !== null && nextSet !== null) {
    lastAuthNodeSetBySource.set(sourceKey, nextSet);
  }
  if (!setChanged && !throttleElapsed) {
    return false;
  }
  lastAuthSyncByScope.set(scope, now);
  return true;
}

function hashScopeToken(raw: string): string {
  // FNV-1a 32-bit x2（非可逆短指纹，避免内存 key 出现明文 token，同时按账号严格隔离）
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}_${h2.toString(16)}`;
}

export function localNodeLogsScope(
  cfg: Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'> & { profileId?: string; username?: string },
): string {
  const srv = cfg.serverUrl.trim().replace(/\/+$/, '');
  const net = cfg.networkId?.trim() ?? '';
  const profile = cfg.profileId?.trim() ?? '';
  const user = cfg.username?.trim() ?? '';
  const tok = hashScopeToken(cfg.token.trim());
  return `${profile}|${user}|${srv}|${net}|${tok}`;
}

export function peekCachedLogTail(cacheKey: string): CachedLogView | null {
  const hit = tailCache.get(cacheKey);
  if (!hit) return null;
  tailCache.delete(cacheKey);
  tailCache.set(cacheKey, hit);
  return hit;
}

export function rememberCachedLogTail(cacheKey: string, view: CachedLogView): void {
  if (!cacheKey) return;
  tailCache.delete(cacheKey);
  tailCache.set(cacheKey, view);
  if (tailCache.size > TAIL_CACHE_MAX) {
    const oldest = tailCache.keys().next().value;
    if (oldest !== undefined) tailCache.delete(oldest);
  }
}

export function clearCachedLogTails(): void {
  tailCache.clear();
  nodeIdCache.clear();
  lastAuthSyncByScope.clear();
  lastAuthNodeSetBySource.clear();
  clearLocalNodesStore();
}

export function rememberNodeIdForAlias(cfgScope: string, alias: string, nodeId: string | null | undefined): void {
  const id = nodeId?.trim();
  if (!cfgScope || !alias || !id) return;
  const key = `${cfgScope}|${alias}`;
  nodeIdCache.delete(key);
  nodeIdCache.set(key, id);
  if (nodeIdCache.size > NODE_ID_CACHE_MAX) {
    const oldest = nodeIdCache.keys().next().value;
    if (oldest !== undefined) nodeIdCache.delete(oldest);
  }
}

export function replaceAuthorizedNodeIdsForScope(cfgScope: string, nodes: readonly AuthorizedLocalNode[]): void {
  if (!cfgScope) return;
  const prefix = `${cfgScope}|`;
  for (const key of Array.from(nodeIdCache.keys())) {
    if (key.startsWith(prefix)) nodeIdCache.delete(key);
  }
  for (const n of nodes) {
    rememberNodeIdForAlias(cfgScope, n.alias, n.nodeId);
  }
}

export function peekNodeIdForAlias(cfgScope: string, alias: string): string | null {
  if (!cfgScope || !alias) return null;
  return nodeIdCache.get(`${cfgScope}|${alias}`) ?? null;
}

export function normalizeAuthorizedLocalNodes(raw: unknown): AuthorizedLocalNode[] {
  if (!raw || typeof raw !== 'object') return [];
  const list = (raw as Record<string, unknown>).nodes;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: AuthorizedLocalNode[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const nodeId = typeof rec.node_id === 'string' ? rec.node_id.trim() : '';
    const alias = typeof rec.alias === 'string' ? rec.alias.trim() : '';
    if (!nodeId || !alias || seen.has(alias)) continue;
    seen.add(alias);
    out.push({ nodeId, alias });
  }
  return out;
}

/**
 * 断网冷启动时把 Rust 返回的「已授权本机节点」并入会话列表（不覆盖已有会话；对已有会话补全缺失 node_id）。
 */
export function mergeOfflineAuthorizedSessions(
  existing: readonly Session[],
  authorized: readonly AuthorizedLocalNode[],
): Session[] {
  if (!authorized.length) return existing as Session[];
  const byAlias = new Map(authorized.map(n => [n.alias, n.nodeId]));
  let changed = false;
  const next: Session[] = existing.map(s => {
    const authId = byAlias.get(s.alias);
    if (authId && !s.node_id) {
      changed = true;
      return { ...s, node_id: authId };
    }
    return s;
  });
  const present = new Set(next.map(s => s.alias));
  for (const n of authorized) {
    if (present.has(n.alias)) continue;
    changed = true;
    next.push({
      alias: n.alias,
      node_id: n.nodeId,
      status: 'offline',
      logs_capable: false,
    } as Session);
  }
  return changed ? next : (existing as Session[]);
}

export function canUseLocalNodeLogs(): boolean {
  return isTauriDesktop();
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

export function normalizeLocalLogPage(raw: unknown): LocalLogsPage | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.matched !== true) {
    return {
      matched: false,
      tail: { files: [], lines: [], truncated: false, matched: 0, now_ts: null },
      hasMore: false,
      nextCursor: null,
    };
  }
  if (!Array.isArray(obj.lines)) return null;
  const lines = normalizeLocalLogLines(obj.lines);
  const files = Array.isArray(obj.files)
    ? obj.files.filter((f): f is string => typeof f === 'string').map(logFileBase)
    : [];
  const nextCursor = typeof obj.next_cursor === 'number' && Number.isFinite(obj.next_cursor) && obj.next_cursor > 0
    ? obj.next_cursor
    : null;
  return {
    matched: true,
    tail: {
      files,
      lines,
      truncated: obj.truncated === true,
      matched: typeof obj.matched_count === 'number' && Number.isFinite(obj.matched_count) ? obj.matched_count : lines.length,
      now_ts: typeof obj.now_ts === 'number' && Number.isFinite(obj.now_ts) ? obj.now_ts : null,
    },
    hasMore: obj.has_more === true && nextCursor !== null,
    nextCursor,
  };
}

/** 将更早的一页（时间正序）接到现有列表之前，按 key 去重、保序。 */
export function prependOlderLocalLines(existing: readonly LogLine[], olderPage: readonly LogLine[]): LogLine[] {
  if (!olderPage.length) return existing as LogLine[];
  const seen = new Set(existing.map(l => l.key));
  const fresh = olderPage.filter(l => !seen.has(l.key) && (seen.add(l.key), true));
  if (!fresh.length) return existing as LogLine[];
  return [...fresh, ...existing];
}

async function invokeReadNodeLog<T>(req: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(LOCAL_LOGS_COMMAND, { req });
}

/**
 * 列出当前账号+网络在 Rust 持久化离线授权缓存中已授权且位于本机的节点（含 alias → node_id）。
 * - `refresh: false`（默认）：只读本机持久化授权与磁盘节点，适合冷启动断网场景（<5ms，不依赖 Hub）；
 * - `refresh: true`：由 Rust 亲查 Hub `/api/nodes` 刷新当前账号的离线授权并剔除已收回可见性的节点。
 */
export async function listAuthorizedLocalNodes(
  cfg: Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'> & { profileId?: string; username?: string },
  opts?: { refresh?: boolean },
): Promise<AuthorizedLocalNode[]> {
  if (!canUseLocalNodeLogs() || !cfg.serverUrl.trim() || !cfg.token.trim()) {
    return [];
  }
  const scope = localNodeLogsScope(cfg);
  const refresh = opts?.refresh === true;
  try {
    const raw = await invokeReadNodeLog<unknown>({
      op: 'list_authorized',
      server_url: cfg.serverUrl,
      token: cfg.token,
      network_id: cfg.networkId ?? null,
      refresh,
    });
    const nodes = normalizeAuthorizedLocalNodes(raw);
    if (refresh) {
      replaceAuthorizedNodeIdsForScope(scope, nodes);
    } else {
      for (const n of nodes) rememberNodeIdForAlias(scope, n.alias, n.nodeId);
    }
    setLocalNodesForScope(scope, nodes);
    return nodes;
  } catch {
    return [];
  }
}

/**
 * 在线态静默同步当前账号的离线授权：
 * - 同作用域 10 分钟（AUTH_SYNC_THROTTLE_MS）节流，避免给 Hub 增加常驻 `/api/nodes` 负载；
 * - 列表里节点 ID 集合发生变化（新增或删掉）时立刻同步一次。
 */
export async function syncAuthorizedLocalNodes(
  cfg: Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'> & { profileId?: string; username?: string },
  opts?: { nodeIds?: readonly (string | null | undefined)[]; source?: 'sessions' | 'nodes'; now?: number },
): Promise<AuthorizedLocalNode[]> {
  if (!canUseLocalNodeLogs() || !cfg.serverUrl.trim() || !cfg.token.trim()) return [];
  const scope = localNodeLogsScope(cfg);
  if (!consumeAuthSyncSlot(scope, opts?.now ?? Date.now(), opts)) return [];
  return listAuthorizedLocalNodes(cfg, { refresh: true });
}

/**
 * 冷启动断网时按 alias 解析已授权本机节点的 node_id：
 * 先查内存缓存，未命中则向 Rust 持久化离线授权查询（严格按账号+网络隔离，仅返回有离线授权的节点）。
 */
export async function resolveAuthorizedNodeIdForAlias(
  cfg: Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'> & { profileId?: string; username?: string },
  alias: string,
): Promise<string | null> {
  const trimmed = alias.trim();
  if (!trimmed || !canUseLocalNodeLogs()) return null;
  const scope = localNodeLogsScope(cfg);
  const mem = peekNodeIdForAlias(scope, trimmed);
  if (mem) return mem;
  const nodes = await listAuthorizedLocalNodes(cfg, { refresh: false });
  return nodes.find(n => n.alias === trimmed)?.nodeId ?? null;
}

/**
 * 通过单一 Tauri 命令 `read_node_log` 读取同机节点日志（无任何路径参数）。
 * 未命中同机或当前用户无权查看时返回 `{ ok: true, page: { matched: false, ... } }`，前端静默回退远程。
 */
export async function readNodeLogDirect(
  p: LocalNodeLogReadParams,
): Promise<{ ok: true; page: LocalLogsPage } | { ok: false; message: string }> {
  if (!canUseLocalNodeLogs() || !p.nodeId.trim()) {
    return {
      ok: true,
      page: {
        matched: false,
        tail: { files: [], lines: [], truncated: false, matched: 0, now_ts: null },
        hasMore: false,
        nextCursor: null,
      },
    };
  }
  try {
    const raw = await invokeReadNodeLog<unknown>({
      op: 'read',
      node_id: p.nodeId.trim(),
      server_url: p.cfg.serverUrl,
      token: p.cfg.token,
      network_id: p.cfg.networkId ?? null,
      lines: p.lines ?? LOCAL_LOGS_INITIAL_LINES,
      cursor: typeof p.cursor === 'number' && p.cursor >= 0 ? p.cursor : null,
      level: p.level && p.level !== 'all' ? p.level : null,
      grep: p.grep?.trim() ? p.grep.trim() : null,
      since_ts: typeof p.sinceTs === 'number' && p.sinceTs > 0 ? p.sinceTs : null,
    });
    const page = normalizeLocalLogPage(raw);
    if (!page) {
      return {
        ok: true,
        page: {
          matched: false,
          tail: { files: [], lines: [], truncated: false, matched: 0, now_ts: null },
          hasMore: false,
          nextCursor: null,
        },
      };
    }
    return { ok: true, page };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, message: `读取日志失败：${msg}` };
  }
}

/**
 * 通过同一 Tauri 命令 `read_node_log` 启动 OS 原生文件监听（零轮询），返回同步 stop() 清理函数。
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
          opts.onError?.(typeof payload.error === 'string' && payload.error ? payload.error : '实时监听异常');
        }
      });
      if (stopped) {
        unlisten();
        unlisten = undefined;
        return;
      }
      await core.invoke(LOCAL_LOGS_COMMAND, {
        req: {
          op: 'watch_start',
          watch_id: watchId,
          node_id: opts.nodeId.trim(),
          server_url: opts.cfg.serverUrl,
          token: opts.cfg.token,
          network_id: opts.cfg.networkId ?? null,
          level: opts.level && opts.level !== 'all' ? opts.level : null,
          grep: opts.grep?.trim() ? opts.grep.trim() : null,
        },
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
    void invokeReadNodeLog({ op: 'watch_stop', watch_id: watchId }).catch(() => undefined);
  };
}
