// Stale-while-revalidate disk caches for the 任务 board and recent chat history.
//
// Why: from China every screen's first read is a trans-Pacific round trip plus its payload
// (the board list alone is 163 KB gzip ≈ 0.65 s). The node list already paints from disk
// (storage.ts sessions cache); the board and a conversation opened after a cold start showed a
// spinner until the hub answered. Now they paint last-known data at once and the live read
// replaces it — exactly the sessions-cache pattern.
//
// Rules:
//   * Cached data is only ever a first paint. Every live read replaces it; nothing is written
//     back to the hub from it.
//   * Per account (storage.ts scopes files by profile) and per network (checked here) — one
//     network's cards / messages never paint under another.
//   * Only hub rows are cached. Local echoes, pending / failed sends and attachment previews
//     stay with the outbox (their own store) and are never written here.
//   * Best-effort both ways: a missing / corrupt / foreign cache is just "no cache".

// storage.ts is loaded lazily: it pulls expo-secure-store / expo-file-system, and the board and
// chat screens import this module. A screen (or a test of it) must never fail to load because
// the cache backend is unavailable — a cache that cannot load is simply no cache.
const storage = () => import('./storage');
import { boardSnapshotFor, historyFile, historyFor, historyWith, type BoardSnapshot, type HistoryFile } from './swr-cache-model';

const clearMemoryHooks = new Set<() => void>();

export interface ScopeStopConfig {
  serverUrl: string;
  networkId?: string;
  profileId?: string;
  username?: string;
  token: string;
}

type StopScopeHook = (cfg: ScopeStopConfig) => void;
const stopScopeHooks = new Set<StopScopeHook>();

/** Register a lightweight cleanup hook invoked on logout / account switch / local data deletion without introducing eager module coupling. */
export function registerClearMemoryCacheHook(hook: () => void): () => void {
  clearMemoryHooks.add(hook);
  return () => { clearMemoryHooks.delete(hook); };
}

/** Register a per-scope stop hook (e.g. stopBatchGrantScope) for network correction on the send path, without touching SWR caches. */
export function registerStopScopeHook(hook: StopScopeHook): () => void {
  stopScopeHooks.add(hook);
  return () => { stopScopeHooks.delete(hook); };
}

/** Stop background per-scope work (such as batch secret grants) for the given scope WITHOUT clearing chat / org / board SWR memory caches. */
export function stopScopeWork(cfg: ScopeStopConfig): void {
  for (const hook of stopScopeHooks) {
    try { hook(cfg); } catch { /* ignore hook errors */ }
  }
}

type ChatRow = Record<string, unknown>;

const lastBoardWrite = new Map<string, string>();

/** Compact FNV-1a 32-bit + length fingerprint so dedupe never pins ~1MB serialized board JSON in RAM. */
function bodyFingerprint(body: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) {
    h ^= body.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${body.length}:${h.toString(16)}`;
}

/** Write the board if it changed since the last write for this account (polls mostly don't change it). */
export function rememberBoard(profileId: string | undefined, snapshot: Omit<BoardSnapshot, 'v'>): void {
  const payload = { v: 1 as const, ...snapshot };
  const body = JSON.stringify(payload);
  const sig = bodyFingerprint(body);
  const key = profileId ?? '';
  if (lastBoardWrite.get(key) === sig) return;
  lastBoardWrite.set(key, sig);
  void storage().then(st => st.saveBoardCache(payload, profileId)).catch(() => {});
}

export async function recallBoard(profileId: string | undefined, networkId: string | undefined): Promise<BoardSnapshot | null> {
  try {
    return boardSnapshotFor(await (await storage()).loadBoardCache(profileId), networkId);
  } catch {
    return null;
  }
}

// One in-memory mirror per account; writes are debounced (a chat polls every 5 s).
const mirrors = new Map<string, Promise<HistoryFile<ChatRow>>>();
const pendingWrites = new Map<string, ReturnType<typeof setTimeout>>();
const WRITE_DELAY_MS = 2_000;

const mirror = (profileId: string | undefined) => {
  const k = profileId ?? '';
  let m = mirrors.get(k);
  if (!m) {
    m = storage().then(st => st.loadChatHistoryCache(profileId)).then(raw => historyFile<ChatRow>(raw), () => historyFile<ChatRow>(undefined));
    mirrors.set(k, m);
  }
  return m;
};

export async function recallConversation<T>(profileId: string | undefined, key: string): Promise<T[] | null> {
  return historyFor(await mirror(profileId), key) as T[] | null;
}

export function rememberConversation(profileId: string | undefined, key: string, messages: readonly ChatRow[]): void {
  const k = profileId ?? '';
  void mirror(profileId).then(file => {
    const next = historyWith(file, key, messages);
    mirrors.set(k, Promise.resolve(next));
    const t = pendingWrites.get(k);
    if (t) clearTimeout(t);
    pendingWrites.set(k, setTimeout(() => {
      pendingWrites.delete(k);
      void mirrors.get(k)?.then(async latest => (await storage()).saveChatHistoryCache(latest, profileId)).catch(() => {});
    }, WRITE_DELAY_MS));
  });
}

/** Test-only. */
export function __resetSwrCaches(): void {
  lastBoardWrite.clear();
  mirrors.clear();
  orgMemory.clear();
  orgStatusMemory.clear();
  schedulesMemory.clear();
  externalSchedulesMemory.clear();
  for (const t of pendingWrites.values()) clearTimeout(t);
  pendingWrites.clear();
}


// ── 组织页(admin 2026-11-16「这个UI 加载UI太差了」)────────────────────────────────────────────
// 手机上组织页要拉全量节点表 + 通讯录,冷启动等好几秒。先画上次读到的,实时结果回来再替换。
// 内存里也留一份:同一次运行里切 tab 回来是瞬开的。按 (账号, 网络) 分开,别的网络的部门永不出现在这里。
type OrgSnapshot = { v: 1; networkId: string; savedAt: number; data: unknown };
const MAX_ORG_MEMORY = 2;
const orgMemory = new Map<string, OrgSnapshot>();
const orgKey = (profileId: string | undefined, networkId: string) => `${profileId ?? ''}|${networkId}`;

function putOrgMemory(key: string, snap: OrgSnapshot): void {
  orgMemory.delete(key);
  orgMemory.set(key, snap);
  while (orgMemory.size > MAX_ORG_MEMORY) {
    const oldest = orgMemory.keys().next().value;
    if (oldest !== undefined) orgMemory.delete(oldest);
  }
}

export function rememberOrg(profileId: string | undefined, networkId: string, data: unknown): void {
  const snap: OrgSnapshot = { v: 1, networkId, savedAt: Date.now(), data };
  putOrgMemory(orgKey(profileId, networkId), snap);
  void storage().then(st => st.saveOrgCache(snap, profileId)).catch(() => {});
}

/** 同步读内存(切 tab 回来):没有就 null。 */
export function peekOrg(profileId: string | undefined, networkId: string): unknown | null {
  return orgMemory.get(orgKey(profileId, networkId))?.data ?? null;
}

export async function recallOrg(profileId: string | undefined, networkId: string): Promise<unknown | null> {
  const mem = peekOrg(profileId, networkId);
  if (mem) return mem;
  try {
    const raw = await (await storage()).loadOrgCache(profileId) as OrgSnapshot | undefined;
    if (!raw || raw.v !== 1 || raw.networkId !== networkId || !raw.data) return null;
    putOrgMemory(orgKey(profileId, networkId), raw);
    return raw.data;
  } catch {
    return null;
  }
}

// ── 组织实时状态 & 定时任务轻量 SWR 内存缓存（#5428）──────────────────────────────────────────
// 切 Tab 二次进入「组织」与「定时任务」时立即首帧渲染上次数据并后台静默刷新，避免 >2s 白屏转圈；
// 与 orgMemory 一样严格按 (账号, Hub, 网络) 作用域隔离、限定容量（LRU ≤ 2）并在切账号/退后台时清理。
const MAX_SCHEDULES_MEMORY = 2;

function putBounded<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  if (!key) return;
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const orgStatusMemory = new Map<string, [string, string][]>();

export function rememberOrgStatus(scope: string, statusByAlias: ReadonlyMap<string, string>): void {
  putBounded(orgStatusMemory, scope, [...statusByAlias.entries()], MAX_ORG_MEMORY);
}

export function peekOrgStatus(scope: string): Map<string, string> | null {
  if (!scope) return null;
  const entries = orgStatusMemory.get(scope);
  if (!entries) return null;
  putBounded(orgStatusMemory, scope, entries, MAX_ORG_MEMORY);
  return new Map(entries);
}

export type SchedulesSwrSnapshot<T = unknown, N = unknown> = { items: T[]; nodes: N[] };
const schedulesMemory = new Map<string, SchedulesSwrSnapshot>();

export function rememberSchedules<T, N>(scope: string, snap: { items: readonly T[]; nodes: readonly N[] }): void {
  putBounded(schedulesMemory, scope, { items: [...snap.items], nodes: [...snap.nodes] }, MAX_SCHEDULES_MEMORY);
}

export function peekSchedules<T, N>(scope: string): SchedulesSwrSnapshot<T, N> | null {
  if (!scope) return null;
  const hit = schedulesMemory.get(scope);
  if (!hit) return null;
  putBounded(schedulesMemory, scope, hit, MAX_SCHEDULES_MEMORY);
  return { items: [...(hit.items as T[])], nodes: [...(hit.nodes as N[])] };
}

export type ExternalSchedulesSwrSnapshot<E = unknown, I = unknown> = {
  external: E[];
  openIntents: Record<string, I>;
};
const externalSchedulesMemory = new Map<string, ExternalSchedulesSwrSnapshot>();

export function rememberExternalSchedules<E, I>(
  scope: string,
  snap: { external: readonly E[]; openIntents: Record<string, I> },
): void {
  putBounded(
    externalSchedulesMemory,
    scope,
    { external: [...snap.external], openIntents: { ...snap.openIntents } },
    MAX_SCHEDULES_MEMORY,
  );
}

export function peekExternalSchedules<E, I>(scope: string): ExternalSchedulesSwrSnapshot<E, I> | null {
  if (!scope) return null;
  const hit = externalSchedulesMemory.get(scope);
  if (!hit) return null;
  putBounded(externalSchedulesMemory, scope, hit, MAX_SCHEDULES_MEMORY);
  return {
    external: [...(hit.external as E[])],
    openIntents: { ...(hit.openIntents as Record<string, I>) },
  };
}

/** Release replaceable in-memory SWR copies on background memory trim (disk caches stay intact). */
export function trimSwrMemoryCaches(): void {
  orgMemory.clear();
  orgStatusMemory.clear();
  schedulesMemory.clear();
  externalSchedulesMemory.clear();
  for (const key of mirrors.keys()) {
    if (!pendingWrites.has(key)) mirrors.delete(key);
  }
}

/** Clear all SWR in-memory mirrors on logout / account switch / local data deletion. */
export function clearSwrMemoryCaches(): void {
  for (const hook of clearMemoryHooks) {
    try { hook(); } catch { /* ignore hook errors during logout cleanup */ }
  }
  lastBoardWrite.clear();
  orgMemory.clear();
  orgStatusMemory.clear();
  schedulesMemory.clear();
  externalSchedulesMemory.clear();
  for (const key of mirrors.keys()) {
    if (!pendingWrites.has(key)) mirrors.delete(key);
  }
}
