// In-memory warm-resume continuity & live-sessions freshness guard (#5421).
//
// Pure TypeScript (no react-native / expo imports) so unit tests import it directly under bun.
//
// Why this exists alongside the Android MainActivity manifest/back fixes:
// If the OS still recreates MainActivity while keeping the Hermes JS runtime alive
// (`LaunchState: WARM` / `Running "main"`), React remounts `AppRoot` from scratch.
// Keeping lightweight, account+hub+network-scoped navigation state, live sessions, and
// resolved task timestamps in module memory ensures:
//   1. The open conversation / active tab survives warm remounts (no snap-back to empty list);
//   2. AgentsScreen paints the freshest in-memory sessions instead of flashing hours-old
//      `sessions_cache_v1.json` timestamps (`11:59` -> `08:27`);
//   3. Switching accounts, logging out, re-authenticating, or deleting local data clears all
//      entries immediately so nothing ever leaks across accounts or networks.

import type { HubTask } from './api';
import { TaskTimeResolver } from './agent-task-time';
import type { AgentPaneMemory } from './nav-chrome';

const RESUMABLE_SCREEN_NAMES = new Set([
  'agents',
  'chat',
  'dm',
  'group',
  'org',
  'tasks',
  'scheduled',
  'server',
  'settings',
]);

const MAX_LIVE_SESSION_SCOPES = 2;
const MAX_TASK_TIME_SCOPES = 2;
const MAX_AGENT_QUERY_SCOPES = 4;
const MAX_AGENT_SCROLL_SCOPES = 4;

let warmScreen: { scope: string; screen: { name: string } } | null = null;
let warmAgentPane: AgentPaneMemory<{ name: string }> | null = null;
const liveSessionsByScope = new Map<string, unknown[]>();
const taskTimeResolvers = new Map<string, TaskTimeResolver>();
const agentQueriesByScope = new Map<string, string>();
const agentScrollByScope = new Map<string, number>();

export function isResumableScreenName(name: string): boolean {
  return RESUMABLE_SCREEN_NAMES.has(name);
}

/** Remember the active screen for the current (account, hub, network) scope. */
export function rememberWarmScreen<S extends { name: string }>(scope: string, screen: S): void {
  if (!scope || !isResumableScreenName(screen.name)) return;
  warmScreen = { scope, screen };
}

/** Recall the remembered screen iff it belongs to the exact same (account, hub, network) scope. */
export function recallWarmScreen<S extends { name: string }>(scope: string): S | null {
  if (!scope || !warmScreen || warmScreen.scope !== scope) return null;
  return warmScreen.screen as S;
}

/** Remember the two-pane Agent return memory across warm AppRoot remounts. */
export function rememberWarmAgentPane<S extends { name: string }>(mem: AgentPaneMemory<S> | null): void {
  warmAgentPane = mem ? (mem as AgentPaneMemory<{ name: string }>) : null;
}

/** Recall the two-pane Agent return memory for `scope`. */
export function recallWarmAgentPane<S extends { name: string }>(scope: string): AgentPaneMemory<S> | null {
  if (!scope || !warmAgentPane || warmAgentPane.scope !== scope) return null;
  return warmAgentPane as AgentPaneMemory<S>;
}

/** Store the latest live `/api/status` sessions for `scope` (bounded LRU). */
export function rememberLiveSessions<T>(scope: string, sessions: readonly T[]): void {
  if (!scope) return;
  liveSessionsByScope.delete(scope);
  liveSessionsByScope.set(scope, [...sessions]);
  while (liveSessionsByScope.size > MAX_LIVE_SESSION_SCOPES) {
    const oldest = liveSessionsByScope.keys().next().value;
    if (oldest !== undefined) liveSessionsByScope.delete(oldest);
  }
}

/** Synchronously recall live sessions for `scope`, or `null` if none fetched yet this process. */
export function recallLiveSessions<T>(scope: string): T[] | null {
  if (!scope) return null;
  const hit = liveSessionsByScope.get(scope);
  if (!hit) return null;
  liveSessionsByScope.delete(scope);
  liveSessionsByScope.set(scope, hit);
  return [...(hit as T[])];
}

/**
 * Only paint disk `sessions_cache_v1.json` during a true cold start when no live
 * sessions have been fetched for this scope in the current process.
 */
export function shouldApplyDiskSessionsCache(currentLength: number, scope: string): boolean {
  return currentLength === 0 && !liveSessionsByScope.has(scope);
}

/** Reuse resolved task timestamps across AgentsScreen tab switches / warm remounts (bounded LRU). */
export function getSharedTaskTimeResolver(
  scopeKey: string,
  fetchLatest: (alias: string) => Promise<HubTask[]>,
): TaskTimeResolver {
  const existing = taskTimeResolvers.get(scopeKey);
  if (existing) {
    taskTimeResolvers.delete(scopeKey);
    taskTimeResolvers.set(scopeKey, existing);
    return existing;
  }
  const created = new TaskTimeResolver(fetchLatest);
  taskTimeResolvers.set(scopeKey, created);
  while (taskTimeResolvers.size > MAX_TASK_TIME_SCOPES) {
    const oldest = taskTimeResolvers.keys().next().value;
    if (oldest !== undefined) taskTimeResolvers.delete(oldest);
  }
  return created;
}

/** Remember the Agent search query for `scope` (bounded LRU, cleared on account switch/logout, #5428). */
export function rememberAgentQuery(scope: string, query: string): void {
  if (!scope) return;
  if (!query) {
    agentQueriesByScope.delete(scope);
    return;
  }
  agentQueriesByScope.delete(scope);
  agentQueriesByScope.set(scope, query);
  while (agentQueriesByScope.size > MAX_AGENT_QUERY_SCOPES) {
    const oldest = agentQueriesByScope.keys().next().value;
    if (oldest !== undefined) agentQueriesByScope.delete(oldest);
  }
}

/** Recall the remembered Agent search query for `scope`, or '' if none. */
export function recallAgentQuery(scope: string): string {
  if (!scope) return '';
  return agentQueriesByScope.get(scope) ?? '';
}

/** Remember AgentsScreen vertical scroll offset for `scope` (bounded LRU, cleared on logout/account switch, #5969). */
export function rememberAgentScroll(scope: string, offsetY: number): void {
  if (!scope) return;
  const clamped = Number.isFinite(offsetY) && offsetY > 0 ? Math.round(offsetY) : 0;
  if (clamped <= 0) {
    agentScrollByScope.delete(scope);
    return;
  }
  agentScrollByScope.delete(scope);
  agentScrollByScope.set(scope, clamped);
  while (agentScrollByScope.size > MAX_AGENT_SCROLL_SCOPES) {
    const oldest = agentScrollByScope.keys().next().value;
    if (oldest !== undefined) agentScrollByScope.delete(oldest);
  }
}

/** Recall the remembered AgentsScreen scroll offset for `scope`, or 0 if none. */
export function recallAgentScroll(scope: string): number {
  if (!scope) return 0;
  return agentScrollByScope.get(scope) ?? 0;
}

/** Clear all warm-resume state (call on logout, account switch, reauth, local data deletion). */
export function clearWarmResumeState(): void {
  warmScreen = null;
  warmAgentPane = null;
  liveSessionsByScope.clear();
  agentQueriesByScope.clear();
  agentScrollByScope.clear();
  taskTimeResolvers.clear();
}

/** Test-only inspection helpers. */
export function __warmResumeStats(): { liveScopes: number; taskTimeScopes: number; hasScreen: boolean } {
  return {
    liveScopes: liveSessionsByScope.size,
    taskTimeScopes: taskTimeResolvers.size,
    hasScreen: warmScreen !== null,
  };
}
