// Hub 级技能目录的**纯**展示与交互逻辑（#1473 / #909 / #5992）。
//
// 抽出来的理由不是好看：这批断言要能在没有 DOM / 没有网络的情况下跑。
// 三态必须分清 —— 不支持(404/501) ≠ 没权限(403) ≠ 真的空目录。
// 把「不支持」渲染成空列表，就等于告诉用户「这个 Hub 没有技能」，
// 而事实是这个 Hub 还没有这个接口；两者要修的机器完全不同。
import type { HubConfig, HubNode, HubSkillDetail, HubSkillRow, HubSkillsResult, NodeSkillRequestStatus, Session } from './api';
import { isHostSupervisorNode } from './daemon-node';
import type { SkillSummary } from './node-skills';

export type SkillsView =
  | { kind: 'loading' }
  | { kind: 'error'; text: string; retryable: boolean }
  | { kind: 'empty'; text: string }
  | { kind: 'list'; rows: HubSkillRow[] };

export type HubSkillsTab = 'published' | 'pending' | 'all';

export const HUB_SKILLS_EMPTY = '这个网络还没有已发布的技能';
export const HUB_SKILLS_EMPTY_PENDING = '这个网络还没有已发布的技能（也没有待审提交）';
export const HUB_SKILLS_EMPTY_PENDING_ONLY = '当前没有待审核的技能';
export const HUB_SKILLS_EMPTY_SEARCH = '没有找到匹配的技能';

export const HUB_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const HUB_SKILL_MAX_CONTENT_BYTES = 256 * 1024;

// ── 面板秒开缓存（≤100ms 先显示本地缓存再后台静默刷新，按账号+网络严格隔离）──
const LIST_CACHE_MAX = 16;
const DETAIL_CACHE_MAX = 64;
const listCache = new Map<string, HubSkillsResult>();
const detailCache = new Map<string, HubSkillDetail>();
const lastNodeAliasByScope = new Map<string, string>();

function shortTokenHash(raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}_${h2.toString(16)}`;
}

export function hubSkillsCacheKey(
  cfg: Pick<HubConfig, 'serverUrl' | 'token' | 'networkId'> & { profileId?: string },
): string {
  return `${cfg.profileId ?? ''}|${cfg.serverUrl.trim().replace(/\/+$/, '')}|${cfg.networkId ?? ''}|${shortTokenHash(cfg.token.trim())}`;
}

export function peekHubSkillsCache(key: string): HubSkillsResult | null {
  const hit = listCache.get(key);
  if (!hit) return null;
  listCache.delete(key);
  listCache.set(key, hit);
  return hit;
}

export function putHubSkillsCache(key: string, result: HubSkillsResult): void {
  if (!key || !result.ok) return;
  listCache.delete(key);
  listCache.set(key, result);
  if (listCache.size > LIST_CACHE_MAX) {
    const oldest = listCache.keys().next().value;
    if (oldest !== undefined) listCache.delete(oldest);
  }
}

export function peekHubSkillDetailCache(scopeKey: string, skillId: string): HubSkillDetail | null {
  const k = `${scopeKey}|${skillId}`;
  const hit = detailCache.get(k);
  if (!hit) return null;
  detailCache.delete(k);
  detailCache.set(k, hit);
  return hit;
}

export function putHubSkillDetailCache(scopeKey: string, detail: HubSkillDetail): void {
  if (!scopeKey || !detail.skill_id) return;
  const k = `${scopeKey}|${detail.skill_id}`;
  detailCache.delete(k);
  detailCache.set(k, detail);
  if (detailCache.size > DETAIL_CACHE_MAX) {
    const oldest = detailCache.keys().next().value;
    if (oldest !== undefined) detailCache.delete(oldest);
  }
}

export function rememberCurrentSkillNodeAlias(scopeKey: string, alias: string | null | undefined): void {
  const a = alias?.trim();
  if (!scopeKey || !a) return;
  lastNodeAliasByScope.set(scopeKey, a);
}

export function peekCurrentSkillNodeAlias(scopeKey: string): string | null {
  if (!scopeKey) return null;
  return lastNodeAliasByScope.get(scopeKey) ?? null;
}

export function clearHubSkillsCache(): void {
  listCache.clear();
  detailCache.clear();
  lastNodeAliasByScope.clear();
}

/** 把一次读取结果折成四态之一。`includePending` 只影响空态措辞：
 *  reviewer 打开了待审开关时，「空」的含义比默认更宽。 */
export function hubSkillsView(result: HubSkillsResult | null, includePending = false): SkillsView {
  if (result === null) return { kind: 'loading' };
  if (result.ok) {
    if (result.skills.length === 0) {
      const text = includePending && result.reviewer ? HUB_SKILLS_EMPTY_PENDING : HUB_SKILLS_EMPTY;
      // 普通成员即使请求了 includePending，服务端也不会给出 pending；
      // 所以这句话只在 reviewer 时才有意义。
      return { kind: 'empty', text };
    }
    return { kind: 'list', rows: result.skills };
  }
  return { kind: 'error', text: result.error, retryable: !result.unsupported };
}

/** 状态角标。pending 必须是**第三态**，不能和 published 共用一种颜色：
 *  待审技能还没有被任何人批准，把它渲染成「已上架」会让审核形同虚设。 */
export function hubSkillBadge(status: string): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (status === 'published') return { text: '已发布', tone: 'ok' };
  if (status === 'pending') return { text: '待审', tone: 'warn' };
  if (status === 'rejected') return { text: '已驳回', tone: 'muted' };
  if (status === 'archived') return { text: '已归档', tone: 'muted' };
  return { text: status || '未知', tone: 'muted' };
}

/** 一行副标题：版本 · 来源 · 更新时间。缺字段不补假值，直接省略。 */
export function hubSkillSubtitle(row: HubSkillRow): string {
  const parts: string[] = [];
  if (row.version) parts.push(`v${row.version}`);
  if (row.source_alias) parts.push(`来自 ${row.source_alias}`);
  else if (row.source_type) parts.push(row.source_type);
  if (row.updated_at) parts.push(String(row.updated_at).slice(0, 16));
  return parts.join(' · ');
}

/** reviewer 才显示「显示待审」开关；普通成员请求了也没用（服务端会拒绝降级）。 */
export function showPendingToggle(result: HubSkillsResult | null): boolean {
  return !!(result && result.ok && result.reviewer);
}

/** 服务端可能返回 boolean 或 SQLite 0/1，统一折为布尔值。 */
export function isAutoSyncEnabled(row: Pick<HubSkillRow, 'auto_sync_network'>): boolean {
  return row.auto_sync_network === true || row.auto_sync_network === 1;
}

/**
 * 判断当前 Hub 是否支持 #5990 技能控制面（详情/新建/审核/安装/全网同步）：
 * - 新 Hub 的 GET 列表响应带 `pending_count`（数字）或行内带 `auto_sync_network` 字段；
 * - 老 Hub 只返回基础元数据，无这些字段 ⇒ 首帧即静默降级，零报错零闪屏。
 */
export function hubSkillsSupportsWrite(result: HubSkillsResult | null): boolean {
  if (!result || !result.ok) return false;
  if (typeof result.pending_count === 'number') return true;
  return result.skills.some(s => s.auto_sync_network !== undefined);
}

/** 统计待审数量：优先用服务端权威 `pending_count`，否则按列表中的 pending 行计数。 */
export function pendingSkillsCount(result: HubSkillsResult | null): number {
  if (!result || !result.ok || !result.reviewer) return 0;
  if (typeof result.pending_count === 'number' && result.pending_count >= 0) return result.pending_count;
  return result.skills.filter(s => s.status === 'pending').length;
}

/** 按页签（已发布 / 待审核 / 全部）与关键字过滤技能列表。 */
export function filterHubSkills(
  rows: readonly HubSkillRow[],
  tab: HubSkillsTab,
  query?: string,
): HubSkillRow[] {
  const q = (query ?? '').trim().toLowerCase();
  return rows.filter(row => {
    if (tab === 'published' && row.status !== 'published') return false;
    if (tab === 'pending' && row.status !== 'pending') return false;
    if (!q) return true;
    const hay = `${row.name ?? ''}\n${row.slug ?? ''}\n${row.description ?? ''}\n${row.source_alias ?? ''}`.toLowerCase();
    return hay.includes(q);
  });
}

/** 按页签/搜索返回自然中文空态文案。 */
export function hubSkillsTabEmptyText(tab: HubSkillsTab, query?: string, reviewer = false): string {
  if ((query ?? '').trim()) return HUB_SKILLS_EMPTY_SEARCH;
  if (tab === 'pending') return HUB_SKILLS_EMPTY_PENDING_ONLY;
  if (tab === 'all' && reviewer) return HUB_SKILLS_EMPTY_PENDING;
  return HUB_SKILLS_EMPTY;
}

/** 查找与当前待审技能同名的「上一已发布版本」（供审核页展示改动对比）。 */
export function findPreviousPublishedSkill(
  allRows: readonly HubSkillRow[],
  target: Pick<HubSkillRow, 'skill_id' | 'slug'>,
): HubSkillRow | null {
  const matches = allRows.filter(
    r => r.status === 'published' && r.slug === target.slug && r.skill_id !== target.skill_id,
  );
  if (!matches.length) return null;
  matches.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
  return matches[0] ?? null;
}

export interface SkillDiffLine {
  kind: 'same' | 'add' | 'remove';
  text: string;
}

export interface SkillTextDiff {
  lines: SkillDiffLine[];
  added: number;
  removed: number;
  unchanged: boolean;
}

/**
 * 轻量逐行改动对比（LCS，单文件封顶 400 行以免超长文本卡顿）：
 * 审核时把上一已发布版本与本次待审内容的逐行增删清晰呈现给管理员。
 */
export function buildSkillTextDiff(previousText: string, nextText: string): SkillTextDiff {
  const prevLines = previousText.replace(/\r\n?/g, '\n').split('\n');
  const nextLines = nextText.replace(/\r\n?/g, '\n').split('\n');
  const m = prevLines.length;
  const n = nextLines.length;

  // 超长文档降级为头尾匹配 + 整段替换，确保 UI 恒在毫秒级内完成
  if (m * n > 160_000) {
    let prefix = 0;
    while (prefix < m && prefix < n && prevLines[prefix] === nextLines[prefix]) prefix++;
    let suffix = 0;
    while (suffix < m - prefix && suffix < n - prefix && prevLines[m - 1 - suffix] === nextLines[n - 1 - suffix]) suffix++;
    const lines: SkillDiffLine[] = [];
    for (let i = 0; i < prefix; i++) lines.push({ kind: 'same', text: prevLines[i]! });
    const removed = m - prefix - suffix;
    const added = n - prefix - suffix;
    for (let i = prefix; i < m - suffix; i++) lines.push({ kind: 'remove', text: prevLines[i]! });
    for (let i = prefix; i < n - suffix; i++) lines.push({ kind: 'add', text: nextLines[i]! });
    for (let i = m - suffix; i < m; i++) lines.push({ kind: 'same', text: prevLines[i]! });
    return { lines, added, removed, unchanged: added === 0 && removed === 0 };
  }

  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const below = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (prevLines[i] === nextLines[j]) {
        row[j] = below[j + 1]! + 1;
      } else {
        row[j] = below[j]! >= row[j + 1]! ? below[j]! : row[j + 1]!;
      }
    }
  }

  const lines: SkillDiffLine[] = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < m && j < n) {
    if (prevLines[i] === nextLines[j]) {
      lines.push({ kind: 'same', text: prevLines[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({ kind: 'remove', text: prevLines[i]! });
      removed++;
      i++;
    } else {
      lines.push({ kind: 'add', text: nextLines[j]! });
      added++;
      j++;
    }
  }
  while (i < m) {
    lines.push({ kind: 'remove', text: prevLines[i]! });
    removed++;
    i++;
  }
  while (j < n) {
    lines.push({ kind: 'add', text: nextLines[j]! });
    added++;
    j++;
  }
  return { lines, added, removed, unchanged: added === 0 && removed === 0 };
}

/** 校验「新建技能」表单字段，通过返回 null，否则返回自然中文提示（不含内部术语）。 */
export function validateNewHubSkillForm(input: {
  name: string;
  slug: string;
  version: string;
  content: string;
}): string | null {
  if (!input.name.trim()) return '请填写技能名称';
  const id = input.slug.trim();
  if (!id) return '请填写英文标识';
  if (!HUB_SKILL_SLUG_RE.test(id)) return '英文标识仅支持小写字母、数字和 . _ -，且需以字母或数字开头（最多 64 字）';
  if (!input.version.trim()) return '请填写版本号，例如 1.0.0';
  if (!input.content.trim()) return '请填写技能内容';
  const bytes = new TextEncoder().encode(input.content).length;
  if (bytes > HUB_SKILL_MAX_CONTENT_BYTES) return '技能内容不能超过 256 KB';
  return null;
}

/** 从英文名称顺手生成建议英文标识（中文名称返回空串，交由用户手填）。 */
export function suggestSlugFromName(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
  return HUB_SKILL_SLUG_RE.test(s) ? s : '';
}

export interface InstallableNodeOption {
  node_id: string;
  alias: string;
  runtime: string | null;
}

/**
 * 筛选本网可安装技能的在线节点：
 * - 必须有权威 `node_id`；
 * - 排除 host_supervisor 守护节点；
 * - 仅保留当前在线（`status !== 'offline'`）会话，按 alias 排序。
 */
export function selectInstallableOnlineNodes(
  nodes: readonly HubNode[],
  sessions: readonly Session[],
): InstallableNodeOption[] {
  const onlineByNodeId = new Set<string>();
  const onlineByAlias = new Set<string>();
  for (const s of sessions) {
    if (s.status && s.status !== 'offline') {
      if (s.node_id) onlineByNodeId.add(s.node_id);
      if (s.alias) onlineByAlias.add(s.alias);
    }
  }
  const seen = new Set<string>();
  const out: InstallableNodeOption[] = [];
  for (const n of nodes) {
    if (!n.node_id || !n.alias || seen.has(n.node_id)) continue;
    if (isHostSupervisorNode(n)) continue;
    if (!onlineByNodeId.has(n.node_id) && !onlineByAlias.has(n.alias)) continue;
    seen.add(n.node_id);
    out.push({ node_id: n.node_id, alias: n.alias, runtime: n.runtime ?? null });
  }
  out.sort((a, b) => a.alias.localeCompare(b.alias, 'zh-Hans-CN'));
  return out;
}

/** 选出默认安装的当前节点（优先匹配最近打开/选中的节点，否则回落第一个在线节点）。 */
export function pickDefaultInstallNode(
  options: readonly InstallableNodeOption[],
  preferredAlias?: string | null,
): InstallableNodeOption | null {
  if (!options.length) return null;
  const pref = preferredAlias?.trim();
  if (pref) {
    const hit = options.find(o => o.alias === pref);
    if (hit) return hit;
  }
  return options[0] ?? null;
}

/** 统计全网同步会推送到的非守护节点总数（供开启全网同步二次确认提示「会推到 N 个节点」）。 */
export function countNetworkSyncNodes(nodes: readonly HubNode[]): number {
  const seen = new Set<string>();
  for (const n of nodes) {
    if (!n.node_id || isHostSupervisorNode(n)) continue;
    seen.add(n.node_id);
  }
  return seen.size;
}

/** 按节点安装/卸载的轮询状态 → 自然人话提示。 */
export function nodeSkillOpMessage(
  status: NodeSkillRequestStatus | 'submitting',
  action: 'install' | 'uninstall',
  error?: string | null,
): { text: string; tone: 'muted' | 'ok' | 'error' } {
  const verb = action === 'install' ? '安装' : '卸载';
  if (status === 'submitting' || status === 'pending' || status === 'in_progress') {
    return { text: `正在${verb}…`, tone: 'muted' };
  }
  if (status === 'done') {
    return { text: `已${verb}`, tone: 'ok' };
  }
  if (status === 'timeout') {
    return { text: '节点响应超时，请稍后重试', tone: 'error' };
  }
  return { text: error?.trim() ? error.trim() : `${verb}失败`, tone: 'error' };
}

/** 判断节点上的某条技能是否由 Hub 托管（可安全卸载/更新，绝不误删用户手写技能）。 */
export function isHubManagedNodeSkill(
  skill: Pick<SkillSummary, 'name' | 'origin' | 'path_rel'>,
  publishedHubSlugs?: ReadonlySet<string>,
): boolean {
  if (skill.origin === 'hub' || skill.origin === 'team') return true;
  if (skill.path_rel && /(^|[\\/])\.anet[\\/]skills[\\/]/.test(skill.path_rel)) return true;
  if (publishedHubSlugs && publishedHubSlugs.has(skill.name) && skill.origin !== undefined) return true;
  return false;
}

export type RuntimeSkillScope = 'host_shared' | 'node_isolated';

/** 将运行时标识映射为面向普通用户的自然名称（绝不暴露内部路径或环境变量名）。 */
export function friendlySharedRuntimeName(runtime?: string | null): string | null {
  const raw = (runtime ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'claude' || raw.includes('claude')) return 'Claude';
  if (raw === 'grok' || raw.includes('grok')) return 'Grok';
  if (raw === 'opencode' || raw.includes('opencode')) return 'OpenCode';
  if (raw === 'agy' || raw === 'antigravity' || raw.includes('antigravity') || /^agy([-_]|$)/.test(raw)) return 'Antigravity';
  if (raw === 'codex' || raw.includes('codex')) return 'Codex';
  return null;
}

/** 构造整机共用运行时技能目录的大白话提示（零内部词、零路径）。 */
export function formatHostSharedSkillHint(runtime?: string | null): string {
  const label = friendlySharedRuntimeName(runtime);
  return label ? `这台电脑上的 ${label} 都会用到` : '这台电脑上同一运行环境都会用到';
}

/**
 * 安装前确认态 / 老回执缺字段时：已知整机共享技能目录的运行时集合
 * （claude / grok / opencode / agy；codex 可能配置了独立目录，故仅在回执明确上报 host_shared 时提示）。
 */
export function isAlwaysHostSharedRuntime(runtime?: string | null): boolean {
  const label = friendlySharedRuntimeName(runtime);
  return label === 'Claude' || label === 'Grok' || label === 'OpenCode' || label === 'Antigravity';
}

/** 从安装回执（支持 JSON 字符串或对象）安全解析 runtime_skill_scope 与 shared_runtime。 */
export function parseNodeSkillReceiptScope(payload: unknown): {
  scope: RuntimeSkillScope | null;
  sharedRuntime: string | null;
} {
  let obj: unknown = payload;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed) return { scope: null, sharedRuntime: null };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { scope: null, sharedRuntime: null };
    }
  }
  if (!obj || typeof obj !== 'object') return { scope: null, sharedRuntime: null };
  const rec = obj as Record<string, unknown>;
  // 兼容外层包了一层 result_content / result 的情况
  if (rec.runtime_skill_scope === undefined && rec.shared_runtime === undefined) {
    if (rec.result_content !== undefined) return parseNodeSkillReceiptScope(rec.result_content);
    if (rec.result !== undefined) return parseNodeSkillReceiptScope(rec.result);
  }
  const rawScope = rec.runtime_skill_scope;
  const scope: RuntimeSkillScope | null =
    rawScope === 'host_shared' || rawScope === 'node_isolated' ? rawScope : null;
  const sharedRuntime = typeof rec.shared_runtime === 'string' && rec.shared_runtime.trim()
    ? rec.shared_runtime.trim()
    : null;
  return { scope, sharedRuntime };
}

/**
 * 决定是否渲染「这台电脑上的 X 都会用到」人话提示：
 * 1. 回执明确返回 node_isolated ⇒ 绝不显示整机共用提示；
 * 2. 回执明确返回 host_shared ⇒ 优先按回执 shared_runtime（退化到节点运行时）渲染；
 * 3. 安装前确认态或旧回执缺少该字段 ⇒ 仅对 claude / grok / opencode / agy 温和提示。
 */
export function resolveSharedRuntimeInstallHint(opts: {
  receipt?: unknown;
  nodeRuntime?: string | null;
}): string | null {
  const parsed = parseNodeSkillReceiptScope(opts.receipt);
  if (parsed.scope === 'node_isolated') return null;
  if (parsed.scope === 'host_shared') {
    return formatHostSharedSkillHint(parsed.sharedRuntime ?? opts.nodeRuntime);
  }
  if (isAlwaysHostSharedRuntime(opts.nodeRuntime)) {
    return formatHostSharedSkillHint(opts.nodeRuntime);
  }
  return null;
}

export type SkillContentViewMode = 'raw' | 'preview';

/**
 * 技能内容查看模式默认值：
 * - 待审核技能（pending）默认展示完整原文（含 frontmatter、HTML 注释与原始链接），防止渲染隐藏触发条件或提示词注入；
 * - 已发布技能默认展示渲染预览，按需可切「原文」。
 */
export function defaultSkillContentMode(status: string): SkillContentViewMode {
  return status === 'pending' ? 'raw' : 'preview';
}

/** 安装弹窗内展示的运行时友好名称（绝不裸露 claude-code-cli 等内部 runtime ID）。 */
export function formatInstallNodeRuntime(runtime?: string | null): string | null {
  return friendlySharedRuntimeName(runtime);
}

/** 安装前汇总已选节点对应的去重整机共用提示（零重复、零噪音）。 */
export function buildPreInstallSharedHints(
  selectedNodes: readonly Pick<InstallableNodeOption, 'runtime'>[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of selectedNodes) {
    const hint = resolveSharedRuntimeInstallHint({ nodeRuntime: n.runtime });
    if (hint && !seen.has(hint)) {
      seen.add(hint);
      out.push(hint);
    }
  }
  return out;
}
