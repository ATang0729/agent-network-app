/**
 * 聊天页超长消息折叠与 FlatList 渲染防抖工具（纯逻辑、可单测）。
 *
 * 背景（真机排查「点进含 98 KB 超长消息会话卡顿」）：
 *   单条回复可达 96–98 KB（满屏表格/代码块/链接），首屏 10 条即可达 780+ KB。
 *   在聊天列表里直接同步全量解析并挂载几十万字符的 Markdown，会把 JS 主线程打满；
 *   且每 5 秒轮询都会生成新数组引用，若无变更仍触发整列重绘。
 *   这里提供三道纯函数防线：
 *     1) `foldLongMessage`: 超过 LONG_MESSAGE_CHARS 的聊天气泡默认只解析前一段，点「展开全文」再渲染完整正文；
 *     2) `CHAT_LIST_PERF`: 收紧 inverted FlatList 的初始渲染批与离屏窗口（默认 windowSize=21 会同时挂载 21 屏）；
 *     3) `sameChatMessages`: 5 秒轮询结果所有字段（含 meta_json / in_reply_to / thread_id / turn_id 等全部自有键）
 *        完全一致时复用旧数组引用，跳过无意义的整表重绘；任意消费字段变化必返回 false 触发刷新。
 */

import { t } from './i18n';
import './i18n-chat';

export const LONG_MESSAGE_CHARS = 4000;

export interface LongMessageFold {
  readonly shown: string;
  readonly truncated: boolean;
  readonly hiddenChars: number;
  readonly totalChars: number;
}

/**
 * 截断超长 Markdown 正文，尽量落在换行处，并补齐被截断的围栏代码块闭合行，
 * 避免折叠预览把后续内容错解析成代码块。
 */
export function foldLongMessage(text: string, expanded: boolean, limit = LONG_MESSAGE_CHARS): LongMessageFold {
  const src = typeof text === 'string' ? text : '';
  const totalChars = src.length;
  if (expanded || totalChars <= limit) {
    return { shown: src, truncated: false, hiddenChars: 0, totalChars };
  }
  const minBreak = Math.floor(limit * 0.7);
  const nl = src.lastIndexOf('\n', limit);
  const cut = nl >= minBreak ? nl : limit;
  let shown = src.slice(0, cut).trimEnd();
  // 如果截断前刚好打开了未闭合的围栏（``` 或 ~~~），顺手补上对应的闭合行。
  let openFence: '```' | '~~~' | null = null;
  for (const line of shown.split('\n')) {
    const trimmed = line.trimStart();
    if (!openFence) {
      if (trimmed.startsWith('```')) openFence = '```';
      else if (trimmed.startsWith('~~~')) openFence = '~~~';
    } else if (trimmed.startsWith(openFence)) {
      openFence = null;
    }
  }
  if (openFence) shown = `${shown}\n${openFence}`;
  return {
    shown,
    truncated: true,
    hiddenChars: Math.max(0, totalChars - cut),
    totalChars,
  };
}

export function longMessageFoldLabel(fold: LongMessageFold, expanded: boolean, limit = LONG_MESSAGE_CHARS): string | null {
  if (fold.totalChars <= limit) return null;
  if (expanded) return t('chat.longMsg.collapse', { total: fold.totalChars });
  const chars = fold.hiddenChars >= 2000
    ? t('chat.longMsg.approxK', { k: Math.max(1, Math.round(fold.hiddenChars / 1000)) })
    : t('chat.longMsg.exactChars', { n: fold.hiddenChars });
  return t('chat.longMsg.expand', { chars });
}

/** 聊天主 FlatList 的虚拟化参数：减小首屏同步挂载量与离屏窗口，保留丝滑滚动。 */
export const CHAT_LIST_PERF = {
  initialNumToRender: 8,
  maxToRenderPerBatch: 6,
  windowSize: 7,
  updateCellsBatchingPeriod: 50,
} as const;

export interface ComparableChatRow {
  task_id?: string;
  from_node_id?: string | null;
  from_name?: string;
  to_node_id?: string | null;
  to_name?: string;
  content?: string;
  result?: string | null;
  reply?: string | null;
  status?: string;
  priority?: string;
  created_at?: string;
  updated_at?: string;
  delivered_at?: string;
  started_at?: string;
  runtime_submitted_at?: string;
  consumed_at?: string;
  completed_at?: string | null;
  expires_at?: string;
  recalled_at?: string | null;
  in_reply_to?: string | null;
  thread_id?: string | null;
  turn_id?: string | null;
  meta_json?: string | null;
  late?: boolean;
  _localId?: string;
  _proactive?: boolean;
  _pending?: boolean;
  _failed?: boolean;
  _failReason?: string;
  _retrying?: boolean;
  _restoredNoImage?: boolean;
  _uploadError?: string;
  _original?: boolean;
  _priority?: string;
  _severity?: string;
  _confirmedTaskId?: string;
  _taskNotice?: unknown;
  _img?: unknown;
  _imgs?: unknown;
  _uploads?: unknown;
}

function sameFieldValue(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (depth >= 4) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameFieldValue(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  for (const key of Object.keys(aRec)) {
    if (!sameFieldValue(aRec[key], bRec[key], depth + 1)) return false;
  }
  for (const key of Object.keys(bRec)) {
    if (!(key in aRec) && bRec[key] !== undefined) return false;
  }
  return true;
}

function sameChatRow(a: ComparableChatRow, b: ComparableChatRow): boolean {
  if (a === b) return true;
  // 高频字段快速路径：含附件元数据（meta_json）、回复关联（in_reply_to）与 SideThread 上下文（thread_id / turn_id）。
  if (
    a.task_id !== b.task_id
    || a._localId !== b._localId
    || a.status !== b.status
    || a.content !== b.content
    || a.result !== b.result
    || a.reply !== b.reply
    || a.meta_json !== b.meta_json
    || a.in_reply_to !== b.in_reply_to
    || a.thread_id !== b.thread_id
    || a.turn_id !== b.turn_id
    || a.created_at !== b.created_at
    || a.updated_at !== b.updated_at
    || a.completed_at !== b.completed_at
    || a.recalled_at !== b.recalled_at
    || a.from_name !== b.from_name
    || a.to_name !== b.to_name
    || a.late !== b.late
  ) {
    return false;
  }
  // 完整比对所有自有键（含本地回显标志、附件上传态、任务提醒及未来新增字段），避免漏字段导致界面陈旧。
  return sameFieldValue(a, b, 0);
}

/** 5 秒轮询结果与当前列表完全一致时返回 true，让 setMessages 复用 prev 引用、避免整列重绘。 */
export function sameChatMessages<T extends ComparableChatRow>(prev: readonly T[], next: readonly T[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!sameChatRow(prev[i], next[i])) return false;
  }
  return true;
}
