// 桌面端「本机」节点状态存储 + 规则/技能/项目文件零 Hub 同机受控直读（#5994）。
//
// 安全与性能硬约束：
// 1. 仅调用单一专用 Tauri 命令 `read_local_node_resource`，前端绝不传任何绝对路径（仅传 node_id 与受控相对名/路径）。
// 2. 多账号严格隔离：内存本机节点集合与只读面板缓存均按 `localNodeLogsScope(cfg)` 隔离，切换账号后旧账号的本机节点与缓存立即清空。
// 3. 内存 LRU + 5s TTL 缓存，再次打开面板 <10ms 秒开；非 Tauri / Web / 移动端静默返回 matched=false，无感回退 Hub。
// 纯逻辑，不 import react-native。

import type { HubConfig } from './api';
import { isTauriDesktop } from './desktop-download';
import {
  localNodeLogsScope,
  type AuthorizedLocalNode,
  type NodeLogSourceMode,
} from './local-node-logs';
import {
  isSafeEntryName,
  normalizeRelPath,
  parseFileContent,
  parseFilesListing,
  type NodeFileContent,
  type NodeFilesListing,
} from './node-files';
import {
  isValidSkillName,
  parseSkillDetail,
  parseSkillsPayload,
  type SkillDetail,
  type SkillsListPayload,
} from './node-skills';

export const LOCAL_RESOURCE_COMMAND = 'read_local_node_resource';
export const LOCAL_RESOURCE_CACHE_TTL_MS = 5_000;
const LOCAL_RESOURCE_CACHE_MAX = 96;

export type LocalScopeConfig = Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'> & {
  profileId?: string;
  username?: string;
};

// ── 1. 多账号隔离的本机节点响应式存储（供左侧「本机」筛选、列表/聊天头「本机」灰色小字与右侧栏直读共用）──

export interface LocalNodesSnapshot {
  scope: string;
  nodes: readonly AuthorizedLocalNode[];
  nodeIds: ReadonlySet<string>;
  aliases: ReadonlySet<string>;
}

const EMPTY_SNAPSHOT: LocalNodesSnapshot = {
  scope: '',
  nodes: [],
  nodeIds: new Set<string>(),
  aliases: new Set<string>(),
};

let activeSnapshot: LocalNodesSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) {
    try { fn(); } catch { /* 订阅方异常不影响其他订阅方 */ }
  }
}

export function subscribeLocalNodes(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getLocalNodesSnapshot(): LocalNodesSnapshot {
  return activeSnapshot;
}

function sameNodeList(a: readonly AuthorizedLocalNode[], b: readonly AuthorizedLocalNode[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.nodeId !== b[i]!.nodeId || a[i]!.alias !== b[i]!.alias) return false;
  }
  return true;
}

/**
 * 切换当前登录账号/网络作用域：若作用域变化，立即清空旧账号的本机节点集合与只读面板缓存，
 * 保证切账号瞬间旧账号的「本机」筛选与标识归零，零串台。
 */
export function activateLocalNodesScope(scope: string): void {
  const next = scope.trim();
  if (activeSnapshot.scope === next) return;
  resourceCache.clear();
  activeSnapshot = {
    scope: next,
    nodes: [],
    nodeIds: new Set<string>(),
    aliases: new Set<string>(),
  };
  notifyListeners();
}

/**
 * 写入当前作用域探测到的本机已授权节点列表；若当前已切到其他作用域则丢弃晚到的旧结果。
 */
export function setLocalNodesForScope(scope: string, nodes: readonly AuthorizedLocalNode[]): void {
  const targetScope = scope.trim();
  if (!targetScope) return;
  if (activeSnapshot.scope && activeSnapshot.scope !== targetScope) {
    // 晚到的旧账号响应绝不覆盖新账号状态
    return;
  }
  if (activeSnapshot.scope === targetScope && sameNodeList(activeSnapshot.nodes, nodes)) {
    return;
  }
  const copied = nodes.map(n => ({ nodeId: n.nodeId.trim(), alias: n.alias.trim() })).filter(n => n.nodeId && n.alias);
  activeSnapshot = {
    scope: targetScope,
    nodes: copied,
    nodeIds: new Set(copied.map(n => n.nodeId)),
    aliases: new Set(copied.map(n => n.alias)),
  };
  notifyListeners();
}

export function clearLocalNodesStore(): void {
  resourceCache.clear();
  if (activeSnapshot === EMPTY_SNAPSHOT) return;
  activeSnapshot = EMPTY_SNAPSHOT;
  notifyListeners();
}

export function localNodeCountForScope(scope: string, snap: LocalNodesSnapshot = activeSnapshot): number {
  if (!scope || snap.scope !== scope) return 0;
  return snap.nodes.length;
}

export function isLocalNodeForScope(
  scope: string,
  target: { nodeId?: string | null; alias?: string | null },
  snap: LocalNodesSnapshot = activeSnapshot,
): boolean {
  if (!scope || snap.scope !== scope || snap.nodes.length === 0) return false;
  const id = target.nodeId?.trim();
  if (id && snap.nodeIds.has(id)) return true;
  const alias = target.alias?.trim();
  if (alias && snap.aliases.has(alias)) return true;
  return false;
}

// ── 2. 日志来源标签（ANet负责人 定稿：本机直连 / 经 Hub，绝不用强调色）──

export function logSourceBadgeLabel(source: NodeLogSourceMode | null): '本机直连' | '经 Hub' | null {
  if (source === 'local') return '本机直连';
  if (source === 'remote') return '经 Hub';
  return null;
}

// ── 3. 受控只读资源直读结果与内存 LRU + TTL 缓存（按账号隔离，保证 ≤ 100ms 秒开）──

export type LocalRulesReadResult =
  | { matched: false }
  | { matched: true; ok: true; fileName: string; exists: boolean; content: string }
  | { matched: true; ok: false; message: string };

export type LocalSkillsListResult =
  | { matched: false }
  | { matched: true; ok: true; payload: SkillsListPayload }
  | { matched: true; ok: false; message: string };

export type LocalSkillReadResult =
  | { matched: false }
  | { matched: true; ok: true; skill: SkillDetail }
  | { matched: true; ok: false; message: string };

export type LocalFilesListResult =
  | { matched: false }
  | { matched: true; ok: true; listing: NodeFilesListing }
  | { matched: true; ok: false; message: string };

export type LocalFileReadResult =
  | { matched: false }
  | { matched: true; ok: true; file: NodeFileContent }
  | { matched: true; ok: false; message: string };

interface CacheRecord {
  at: number;
  value: unknown;
}

const resourceCache = new Map<string, CacheRecord>();

function resourceCacheKey(scope: string, nodeId: string, op: string, sub: string): string {
  return `${scope}|${nodeId}|${op}|${sub}`;
}

export function peekLocalResourceCache<T>(key: string, now = Date.now()): T | null {
  const hit = resourceCache.get(key);
  if (!hit) return null;
  if (now - hit.at > LOCAL_RESOURCE_CACHE_TTL_MS) {
    resourceCache.delete(key);
    return null;
  }
  resourceCache.delete(key);
  resourceCache.set(key, hit);
  return hit.value as T;
}

export function rememberLocalResourceCache<T>(key: string, value: T, now = Date.now()): void {
  if (!key) return;
  resourceCache.delete(key);
  resourceCache.set(key, { at: now, value });
  if (resourceCache.size > LOCAL_RESOURCE_CACHE_MAX) {
    const oldest = resourceCache.keys().next().value;
    if (oldest !== undefined) resourceCache.delete(oldest);
  }
}

export function clearLocalResourceCache(): void {
  resourceCache.clear();
}

export function canUseLocalDirectRead(): boolean {
  return isTauriDesktop();
}

type ResourceInvoker = <T>(cmd: string, args: { req: Record<string, unknown> }) => Promise<T>;
let testInvokerOverride: ResourceInvoker | null = null;

/** 仅单测注入自定义 invoke，生产一律走 Tauri core invoke。 */
export function setLocalResourceInvokerForTest(fn: ResourceInvoker | null): void {
  testInvokerOverride = fn;
}

async function invokeLocalResource<T>(req: Record<string, unknown>): Promise<T> {
  if (testInvokerOverride) {
    return testInvokerOverride<T>(LOCAL_RESOURCE_COMMAND, { req });
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(LOCAL_RESOURCE_COMMAND, { req });
}

function sanitizeUserError(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  if (!s || s.includes('/home/') || s.includes('/Users/') || /[A-Za-z]:\\/.test(s)) {
    return fallback;
  }
  return s;
}

function canInvokeDirect(cfg: LocalScopeConfig, nodeId: string | null | undefined): nodeId is string {
  if (!testInvokerOverride && !canUseLocalDirectRead()) return false;
  return Boolean(nodeId?.trim() && cfg.serverUrl.trim() && cfg.token.trim());
}

/** 1) 同机直读规则文件（CLAUDE.md / AGENTS.md） */
export async function readLocalNodeRules(
  cfg: LocalScopeConfig,
  nodeId: string | null | undefined,
  opts?: { bypassCache?: boolean },
): Promise<LocalRulesReadResult> {
  if (!canInvokeDirect(cfg, nodeId)) return { matched: false };
  const id = nodeId.trim();
  const scope = localNodeLogsScope(cfg);
  const ckey = resourceCacheKey(scope, id, 'read_rules', '');
  if (!opts?.bypassCache) {
    const cached = peekLocalResourceCache<LocalRulesReadResult>(ckey);
    if (cached) return cached;
  }
  try {
    const raw = await invokeLocalResource<Record<string, unknown>>({
      op: 'read_rules',
      node_id: id,
      server_url: cfg.serverUrl,
      token: cfg.token,
      network_id: cfg.networkId ?? null,
    });
    if (!raw || raw.matched !== true) return { matched: false };
    if (typeof raw.error === 'string' && raw.error.trim()) {
      return { matched: true, ok: false, message: sanitizeUserError(raw.error, '本机读取规则文件失败，请稍后重试') };
    }
    const res: LocalRulesReadResult = {
      matched: true,
      ok: true,
      fileName: typeof raw.file_name === 'string' && raw.file_name ? raw.file_name : 'AGENTS.md',
      exists: raw.exists === true,
      content: typeof raw.content === 'string' ? raw.content : '',
    };
    rememberLocalResourceCache(ckey, res);
    return res;
  } catch {
    return { matched: false };
  }
}

/** 2) 同机直读节点技能列表 */
export async function listLocalNodeSkills(
  cfg: LocalScopeConfig,
  nodeId: string | null | undefined,
  opts?: { bypassCache?: boolean },
): Promise<LocalSkillsListResult> {
  if (!canInvokeDirect(cfg, nodeId)) return { matched: false };
  const id = nodeId.trim();
  const scope = localNodeLogsScope(cfg);
  const ckey = resourceCacheKey(scope, id, 'list_skills', '');
  if (!opts?.bypassCache) {
    const cached = peekLocalResourceCache<LocalSkillsListResult>(ckey);
    if (cached) return cached;
  }
  try {
    const raw = await invokeLocalResource<Record<string, unknown>>({
      op: 'list_skills',
      node_id: id,
      server_url: cfg.serverUrl,
      token: cfg.token,
      network_id: cfg.networkId ?? null,
    });
    if (!raw || raw.matched !== true) return { matched: false };
    if (typeof raw.error === 'string' && raw.error.trim()) {
      return { matched: true, ok: false, message: sanitizeUserError(raw.error, '本机读取技能列表失败，请稍后重试') };
    }
    const payload = parseSkillsPayload(JSON.stringify({
      skills: raw.skills,
      roots: raw.roots,
      warnings: raw.warnings,
    }));
    const res: LocalSkillsListResult = { matched: true, ok: true, payload };
    rememberLocalResourceCache(ckey, res);
    return res;
  } catch {
    return { matched: false };
  }
}

/** 3) 同机直读单个技能正文（仅传受控技能名，绝不传路径） */
export async function readLocalNodeSkill(
  cfg: LocalScopeConfig,
  nodeId: string | null | undefined,
  name: string,
  opts?: { bypassCache?: boolean },
): Promise<LocalSkillReadResult> {
  if (!canInvokeDirect(cfg, nodeId)) return { matched: false };
  if (!isValidSkillName(name)) {
    return { matched: true, ok: false, message: '技能名称格式不合法，无法读取' };
  }
  const id = nodeId.trim();
  const scope = localNodeLogsScope(cfg);
  const ckey = resourceCacheKey(scope, id, 'read_skill', name);
  if (!opts?.bypassCache) {
    const cached = peekLocalResourceCache<LocalSkillReadResult>(ckey);
    if (cached) return cached;
  }
  try {
    const raw = await invokeLocalResource<Record<string, unknown>>({
      op: 'read_skill',
      node_id: id,
      server_url: cfg.serverUrl,
      token: cfg.token,
      network_id: cfg.networkId ?? null,
      name,
    });
    if (!raw || raw.matched !== true) return { matched: false };
    if (typeof raw.error === 'string' && raw.error.trim()) {
      return { matched: true, ok: false, message: sanitizeUserError(raw.error, '本机读取技能内容失败，请刷新后重试') };
    }
    const detail = parseSkillDetail(raw.skill ? JSON.stringify(raw.skill) : null);
    if (!detail) {
      return { matched: true, ok: false, message: '技能正文解析失败，请刷新技能列表后重试' };
    }
    const res: LocalSkillReadResult = { matched: true, ok: true, skill: detail };
    rememberLocalResourceCache(ckey, res);
    return res;
  } catch {
    return { matched: false };
  }
}

/** 4) 同机直读项目文件夹目录列表（仅传受控相对路径） */
export async function listLocalNodeFiles(
  cfg: LocalScopeConfig,
  nodeId: string | null | undefined,
  relPath: string,
  opts?: { bypassCache?: boolean },
): Promise<LocalFilesListResult> {
  if (!canInvokeDirect(cfg, nodeId)) return { matched: false };
  const norm = normalizeRelPath(relPath);
  if (norm === null) {
    return { matched: true, ok: false, message: '目录路径不合法，仅允许浏览节点工作目录以内的路径' };
  }
  const id = nodeId.trim();
  const scope = localNodeLogsScope(cfg);
  const ckey = resourceCacheKey(scope, id, 'list_files', norm);
  if (!opts?.bypassCache) {
    const cached = peekLocalResourceCache<LocalFilesListResult>(ckey);
    if (cached) return cached;
  }
  try {
    const raw = await invokeLocalResource<Record<string, unknown>>({
      op: 'list_files',
      node_id: id,
      server_url: cfg.serverUrl,
      token: cfg.token,
      network_id: cfg.networkId ?? null,
      path: norm,
    });
    if (!raw || raw.matched !== true) return { matched: false };
    if (typeof raw.error === 'string' && raw.error.trim()) {
      return { matched: true, ok: false, message: sanitizeUserError(raw.error, '本机读取目录失败，请检查目录权限后重试') };
    }
    const listing = parseFilesListing(raw.listing ? JSON.stringify(raw.listing) : null);
    if (!listing) {
      return { matched: true, ok: false, message: '目录内容无法解析，请刷新后重试' };
    }
    const res: LocalFilesListResult = { matched: true, ok: true, listing };
    rememberLocalResourceCache(ckey, res);
    return res;
  } catch {
    return { matched: false };
  }
}

/** 5) 同机直读项目文件预览（仅传受控相对路径） */
export async function readLocalNodeFile(
  cfg: LocalScopeConfig,
  nodeId: string | null | undefined,
  relPath: string,
  opts?: { bypassCache?: boolean },
): Promise<LocalFileReadResult> {
  if (!canInvokeDirect(cfg, nodeId)) return { matched: false };
  const norm = normalizeRelPath(relPath);
  if (!norm) {
    return { matched: true, ok: false, message: '文件路径不合法，仅允许查看工作目录以内的文件' };
  }
  const baseName = norm.split('/').pop() ?? '';
  if (!isSafeEntryName(baseName)) {
    return { matched: true, ok: false, message: '文件名不合法，无法读取' };
  }
  const id = nodeId.trim();
  const scope = localNodeLogsScope(cfg);
  const ckey = resourceCacheKey(scope, id, 'read_file', norm);
  if (!opts?.bypassCache) {
    const cached = peekLocalResourceCache<LocalFileReadResult>(ckey);
    if (cached) return cached;
  }
  try {
    const raw = await invokeLocalResource<Record<string, unknown>>({
      op: 'read_file',
      node_id: id,
      server_url: cfg.serverUrl,
      token: cfg.token,
      network_id: cfg.networkId ?? null,
      path: norm,
    });
    if (!raw || raw.matched !== true) return { matched: false };
    if (typeof raw.error === 'string' && raw.error.trim()) {
      return { matched: true, ok: false, message: sanitizeUserError(raw.error, '本机读取文件失败，请稍后重试') };
    }
    const file = parseFileContent(raw.file ? JSON.stringify(raw.file) : null);
    if (!file) {
      return { matched: true, ok: false, message: '文件内容无法解析，请重试' };
    }
    const res: LocalFileReadResult = { matched: true, ok: true, file };
    rememberLocalResourceCache(ckey, res);
    return res;
  } catch {
    return { matched: false };
  }
}
