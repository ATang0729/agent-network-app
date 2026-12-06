// 手机端 Agent 首页分组列表（部门 / 名称前缀 / 在线态 / 运行时）连续极简容器模型（#5993）。
// 纯逻辑，不 import react-native，供 AgentsScreen 渲染与单测直接校验。

/** 手机单栏 / 非窄栏下，全部有分区的分组视图统一启用连续圆角容器列表，桌面侧栏与折叠屏窄栏零回归。 */
export function isPhoneGroupedListMode(opts: {
  compact: boolean;
  isNarrow: boolean;
  hasSections: boolean;
}): boolean {
  return !opts.compact && !opts.isNarrow && opts.hasSections;
}

/** 仅在手机单栏 / 非窄栏且处于「分组 · 部门」树视图时启用（保留兼容导出）。 */
export function isPhoneDeptCardMode(opts: {
  compact: boolean;
  isNarrow: boolean;
  deptTreeView: boolean;
}): boolean {
  return !opts.compact && !opts.isNarrow && opts.deptTreeView;
}

/** 子部门缩进像素（封顶 3 级，确保 375px 手机窄屏深层部门标题依然舒展可读）。 */
export function deptCardIndent(depth: number): number {
  if (!Number.isFinite(depth) || depth <= 0) return 0;
  return Math.min(Math.floor(depth), 3) * 16;
}

/** 列表底部为手机 Tab 栏预留的安全呼吸高度，防止末项分组行被底栏截断。 */
export const PHONE_LIST_BOTTOM_BREATHING = 44;
