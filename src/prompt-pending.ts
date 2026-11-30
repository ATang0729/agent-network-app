// #5841 —— 「CLI 正在等选项」（重点 4 第一期：只读可观测）纯逻辑层。
//
// 服务端契约（server/src/server.ts /api/nodes 顶层投影，不是 config_snapshot）：
//   prompt_pending: { kind, excerpt: string | null, detected_at: string } | null
//   null 含三义：无 canViewWorkdir 权限 / 当前无信号 / 字段不完整。
//
// 不变式：
//   1. 任何 null、缺 kind、缺 detected_at 或非法形状一律解析为 null（立即收起，不保留旧 kind）。
//   2. excerpt 为 null 或空白时归一化为 null；非空超长（>200）时安全截断到 ≤200 字符。
//   3. 展开态默认折叠（expanded=false）；信号消失或切换为新信号时自动折叠。
import type { HubNode, PromptPendingKind } from './api';
import type { Language } from './i18n';
import { promptPendingTranslations } from './i18n-prompt-pending';
import { parseHubTime } from './time';

export const PROMPT_PENDING_KINDS: readonly PromptPendingKind[] = [
  'codex_update',
  'codex_trust',
  'claude_trust',
  'opencode_update',
  'login_required',
  'unknown',
] as const;

const KNOWN_KIND_SET = new Set<string>(PROMPT_PENDING_KINDS);

export const PROMPT_EXCERPT_MAX = 200;

export interface ParsedPromptPending {
  kind: PromptPendingKind;
  excerpt: string | null;
  detectedAt: string;
}

export interface PromptPendingViewState {
  visible: boolean;
  signal: ParsedPromptPending | null;
  signalKey: string | null;
  canExpand: boolean;
  expanded: boolean;
}

export function normalizePromptPendingKind(raw: unknown): PromptPendingKind {
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  return KNOWN_KIND_SET.has(trimmed) ? (trimmed as PromptPendingKind) : 'unknown';
}

export function promptPendingKindKey(kind: PromptPendingKind): string {
  return `promptPending.kind.${kind}`;
}

export function truncatePromptExcerpt(raw: unknown, max: number = PROMPT_EXCERPT_MAX): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  if (cleaned.length <= max) return cleaned;
  return max > 1 ? `${cleaned.slice(0, max - 1)}…` : cleaned.slice(0, Math.max(0, max));
}

/** 严格解析 /api/nodes 顶层 prompt_pending：缺 kind 或缺 detected_at 一律返 null。 */
export function parsePromptPending(raw: unknown): ParsedPromptPending | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawKind = typeof obj.kind === 'string' ? obj.kind.trim() : '';
  const rawDetectedAt = typeof obj.detected_at === 'string' ? obj.detected_at.trim() : '';
  if (!rawKind || !rawDetectedAt) return null;
  return {
    kind: normalizePromptPendingKind(rawKind),
    excerpt: truncatePromptExcerpt(obj.excerpt),
    detectedAt: rawDetectedAt,
  };
}

/** 只读顶层 `node.prompt_pending`，不读 `config_snapshot`。 */
export function promptPendingFromNode(
  node: Pick<HubNode, 'prompt_pending'> | null | undefined,
): ParsedPromptPending | null {
  return parsePromptPending(node?.prompt_pending);
}

export function promptPendingSignalKey(signal: ParsedPromptPending | null): string | null {
  if (!signal) return null;
  return `${signal.kind}:${signal.detectedAt}:${signal.excerpt ?? ''}`;
}

/**
 * 根据新一次 `/api/nodes` 轮询结果计算当前节点的 prompt_pending。
 * 信号消失（null / 字段不全 / 节点不在列表中）时必须立即返回 null，绝不复用旧值。
 */
export function nextPromptPendingOnPoll(
  nodes: readonly Pick<HubNode, 'node_id' | 'alias' | 'prompt_pending'>[] | null | undefined,
  target: { nodeId?: string | null; alias: string },
): ParsedPromptPending | null {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const matched = target.nodeId
    ? nodes.find(n => n.node_id === target.nodeId)
    : (() => {
        const byAlias = nodes.filter(n => n.alias === target.alias);
        return byAlias.length === 1 ? byAlias[0] : undefined;
      })();
  return promptPendingFromNode(matched);
}

/**
 * 计算视图展示态（纯函数，便于测试折叠默认值与「消失即收起、禁留旧态」）：
 * - signal 为 null ⇒ visible=false, expanded=false, signal=null（不留旧 kind）
 * - signal 切换为新信号 ⇒ expanded 自动归零为 false（默认折叠）
 * - excerpt 为 null ⇒ canExpand=false, expanded=false
 */
export function resolvePromptPendingView(input: {
  signal: ParsedPromptPending | null;
  previousKey?: string | null;
  expanded?: boolean;
}): PromptPendingViewState {
  const { signal, previousKey = null, expanded = false } = input;
  if (!signal) {
    return { visible: false, signal: null, signalKey: null, canExpand: false, expanded: false };
  }
  const key = promptPendingSignalKey(signal);
  const canExpand = signal.excerpt !== null;
  const keepExpanded = canExpand && previousKey !== null && previousKey === key && expanded;
  return {
    visible: true,
    signal,
    signalKey: key,
    canExpand,
    expanded: keepExpanded,
  };
}

/** 双语格式化 detected_at；非合法日期回退原字符串，避免出现空时间。 */
export function formatPromptDetectedAt(
  raw: string,
  lang: Language,
  nowMs: number = Date.now(),
): string {
  const d = parseHubTime(raw);
  if (!d) return raw;
  const idx = lang === 'zh' ? 0 : 1;
  const diffMin = Math.floor((nowMs - d.getTime()) / 60_000);
  if (diffMin >= 0 && diffMin < 1) {
    return promptPendingTranslations['promptPending.time.justNow'][idx];
  }
  if (diffMin >= 1 && diffMin < 60) {
    return promptPendingTranslations['promptPending.time.minutesAgo'][idx].replace('{count}', String(diffMin));
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(nowMs);
  if (
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate()
  ) {
    return hm;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}
