import { registerTranslations } from './i18n';

// #5841 —— 「CLI 正在等选项」（第一期：只读可观测，严禁提供按键回传）。
export const promptPendingTranslations = {
  'promptPending.title': ['CLI 正在等选项', 'CLI waiting for input'],
  'promptPending.badge': ['只读观测', 'Read-only'],
  'promptPending.kind.codex_update': ['Codex 正在提示是否更新版本', 'Codex is prompting for a version update'],
  'promptPending.kind.codex_trust': ['Codex 正在询问是否信任当前目录', 'Codex is asking whether to trust this directory'],
  'promptPending.kind.claude_trust': ['Claude 正在询问是否信任当前目录', 'Claude is asking whether to trust this directory'],
  'promptPending.kind.opencode_update': ['OpenCode 正在提示是否更新版本', 'OpenCode is prompting for a version update'],
  'promptPending.kind.login_required': ['CLI 需要重新登录鉴权', 'CLI requires signing in again'],
  'promptPending.kind.unknown': ['CLI 正在等待交互选择', 'CLI is waiting for an interactive selection'],
  'promptPending.detectedAt': ['检测时间：{time}', 'Detected: {time}'],
  'promptPending.manualOnly': ['只观测，需在对应机器上手动选择', 'Observation only — make the selection manually on the node machine'],
  'promptPending.showExcerpt': ['展开原文摘要', 'Show excerpt'],
  'promptPending.hideExcerpt': ['收起原文摘要', 'Hide excerpt'],
  'promptPending.emptyNeutral': ['当前没有可见的等待项', 'No visible pending prompts'],
  'promptPending.time.justNow': ['刚刚', 'Just now'],
  'promptPending.time.minutesAgo': ['{count} 分钟前', '{count}m ago'],
} as const;

registerTranslations(promptPendingTranslations);
