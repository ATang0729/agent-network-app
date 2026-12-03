// #5969 iOS 手机端「左边缘右滑返回」手势纯判定模型。
// 不 import react-native / expo —— 副作用与动画在 EdgeSwipeBack.tsx，状态栈在 edge-swipe-back-store.ts。

/** 左边缘起滑热区宽度（pt）：严格收口到左边缘 ~20pt，避免误触气泡长按、横向滚动与输入光标拖拽。 */
export const EDGE_SWIPE_ZONE_PT = 20;
/** 触发捕获的最小向右水平位移（pt）。 */
export const EDGE_SWIPE_START_DX = 12;
/** 横向主导比：dx > |dy| * 1.5 才捕获，避免抢占聊天列表纵向滚动。 */
export const EDGE_SWIPE_DIRECTION_RATIO = 1.5;
/** 松手完成返回的位移阈值（占屏宽 1/3）。 */
export const EDGE_SWIPE_COMPLETE_RATIO = 1 / 3;
/** 松手完成返回的向右水平速度阈值（pt/ms），需同时满足最小位移防止微小抖动误触发。 */
export const EDGE_SWIPE_COMPLETE_VX = 0.55;
/** 快速轻甩完成返回时的最小水平位移（pt）。 */
export const EDGE_SWIPE_FLICK_MIN_DX = 24;
/** 松手前明显向左甩回时取消返回的速度阈值（pt/ms）。 */
export const EDGE_SWIPE_CANCEL_VX = -0.35;
/** 拖拽时底层上一页的原生视差比例（-25% → 0）。 */
export const EDGE_SWIPE_UNDERLAY_PARALLAX = 0.25;
/** 拖拽时左侧背景压暗的最大不透明度。 */
export const EDGE_SWIPE_MAX_SCRIM_OPACITY = 0.22;

export function isEdgeSwipeBackEligible(input: {
  platform: string;
  layout: string;
  canGoBack: boolean;
  blocked: boolean;
}): boolean {
  return input.platform === 'ios' && input.layout === 'phone' && input.canGoBack && !input.blocked;
}

export function isInLeftEdgeZone(x0: number, zoneWidth: number = EDGE_SWIPE_ZONE_PT): boolean {
  return Number.isFinite(x0) && x0 >= 0 && x0 <= zoneWidth;
}

/**
 * 解析 onMoveShouldSetPanResponderCapture 时刻的真实起滑 X（pt）。
 *
 * 背景（iOS Simulator 实测回归）：
 * React Native PanResponder 在 onStartShouldSetPanResponder* 返回 false 时，
 * onResponderGrant 尚未触发，gestureState.x0 恒为 0（见 PanResponder._initializeGestureState），
 * 直接读 gs.x0 会让整屏任意位置横拖都误命中左缘热区。
 * 因此优先取 onStartShouldSetPanResponderCapture 捕获的 pageX，并与 moveX - dx 交叉校验；
 * 两者不一致时取较大值（更保守，杜绝陈旧起滑点误放行屏中拖动）；均无效时返回 NaN（安全拒绝）。
 */
export function resolveEdgeSwipeStartX(input: {
  trackedStartX: number | null | undefined;
  moveX?: number;
  dx?: number;
  pageX?: number;
}): number {
  const tracked =
    typeof input.trackedStartX === 'number' && Number.isFinite(input.trackedStartX)
      ? input.trackedStartX
      : null;
  let derived: number | null = null;
  if (
    typeof input.moveX === 'number' &&
    Number.isFinite(input.moveX) &&
    input.moveX > 0 &&
    typeof input.dx === 'number' &&
    Number.isFinite(input.dx)
  ) {
    derived = input.moveX - input.dx;
  } else if (
    typeof input.pageX === 'number' &&
    Number.isFinite(input.pageX) &&
    input.pageX > 0 &&
    typeof input.dx === 'number' &&
    Number.isFinite(input.dx)
  ) {
    derived = input.pageX - input.dx;
  }
  if (tracked !== null && derived !== null) {
    return Math.abs(tracked - derived) <= 4 ? tracked : Math.max(tracked, derived);
  }
  if (tracked !== null) return tracked;
  if (derived !== null) return derived;
  return Number.NaN;
}

/**
 * 恢复滚动位置时首帧预渲染行数（#5969）：
 * 默认 SectionList 仅渲染 10 行，当 savedScrollY 位于列表中下部时会导致 iOS 首帧把偏移钳回顶部（0）。
 * 按单行约 56pt 估算首屏 + savedScrollY 所需行数，收在 [12, 48] 之间，保证底层预览与返回落位零跳变。
 */
export function agentListInitialRenderCount(savedScrollY: number, estimatedRowHeight = 56): number {
  if (!Number.isFinite(savedScrollY) || savedScrollY <= 0) return 12;
  const rowH = Number.isFinite(estimatedRowHeight) && estimatedRowHeight > 0 ? estimatedRowHeight : 56;
  return Math.max(12, Math.min(48, Math.ceil((savedScrollY + 1000) / rowH)));
}

/**
 * 仅在非预览态、且已完成初始滚动恢复（或用户已主动开始拖动）时才写回滚动偏移，
 * 避免挂载/键盘收起/内容尚未量完时的 onScroll(y=0) 把已保存的滚动位置覆盖清零。
 */
export function shouldPersistAgentScroll(input: {
  isPreview: boolean;
  userScrolled: boolean;
  hasPendingRestore: boolean;
}): boolean {
  if (input.isPreview) return false;
  return input.userScrolled || !input.hasPendingRestore;
}

/**
 * 是否由左边缘返回手势接管本次触摸移动（用于 onMoveShouldSetPanResponderCapture）。
 * 严格要求：
 *   1. 当前环境/页面允许返回且无上层浮层阻断；
 *   2. 单指触摸（多指缩放不抢）；
 *   3. 起滑点在屏幕左边缘热区内（0 <= x0 <= 20pt）；
 *   4. 明确向右移动（dx > 12pt）且横向主导（dx > |dy| * 1.5）。
 */
export function shouldCaptureEdgeSwipe(input: {
  eligible: boolean;
  x0: number;
  dx: number;
  dy: number;
  numberActiveTouches?: number;
  zoneWidth?: number;
}): boolean {
  if (!input.eligible) return false;
  if (typeof input.numberActiveTouches === 'number' && input.numberActiveTouches > 1) return false;
  if (!isInLeftEdgeZone(input.x0, input.zoneWidth)) return false;
  if (!Number.isFinite(input.dx) || !Number.isFinite(input.dy)) return false;
  if (input.dx <= EDGE_SWIPE_START_DX) return false;
  return input.dx > Math.abs(input.dy) * EDGE_SWIPE_DIRECTION_RATIO;
}

export function clampSwipeTranslateX(dx: number, viewportWidth: number): number {
  const max = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1;
  if (!Number.isFinite(dx) || dx <= 0) return 0;
  return dx >= max ? max : dx;
}

/**
 * 松手时判定「完成返回」还是「回弹复位」：
 * - 向左明显回甩（vx <= -0.35）→ 取消返回，回弹；
 * - 位移 >= 屏宽 1/3 → 完成返回；
 * - 向右甩手速度 >= 0.55 pt/ms 且位移 >= 24pt → 完成返回；
 * - 其余 → 回弹复位。
 */
export function shouldCompleteEdgeSwipe(input: {
  dx: number;
  vx: number;
  viewportWidth: number;
}): boolean {
  const width = Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? input.viewportWidth : 390;
  const dx = Number.isFinite(input.dx) ? input.dx : 0;
  const vx = Number.isFinite(input.vx) ? input.vx : 0;
  if (vx <= EDGE_SWIPE_CANCEL_VX) return false;
  if (dx >= width * EDGE_SWIPE_COMPLETE_RATIO) return true;
  if (vx >= EDGE_SWIPE_COMPLETE_VX && dx >= EDGE_SWIPE_FLICK_MIN_DX) return true;
  return false;
}

/** 拖拽过程中底层上一页的视差偏移（px）：起始 -25% 屏宽，随滑出线性回到 0。 */
export function edgeSwipeUnderlayTranslateX(dx: number, viewportWidth: number): number {
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 390;
  const progress = clampSwipeTranslateX(dx, width) / width;
  const offset = -width * EDGE_SWIPE_UNDERLAY_PARALLAX * (1 - progress);
  return Object.is(offset, -0) ? 0 : offset;
}

/** 拖拽过程中底层过渡压暗的透明度：刚开始最明显，越接近完全滑出越透亮。 */
export function edgeSwipeScrimOpacity(dx: number, viewportWidth: number): number {
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 390;
  const progress = clampSwipeTranslateX(dx, width) / width;
  const opacity = EDGE_SWIPE_MAX_SCRIM_OPACITY * (1 - progress);
  return opacity > 0 ? opacity : 0;
}

/** 完成返回滑出动画的时长（ms），按剩余距离与速度自适应收在 [110, 220]ms。 */
export function edgeSwipeCompleteDurationMs(dx: number, viewportWidth: number, vx = 0): number {
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 390;
  const remaining = Math.max(0, width - clampSwipeTranslateX(dx, width));
  const speed = Math.max(1.2, Number.isFinite(vx) && vx > 0 ? vx * 1.4 : 0);
  const raw = Math.round(remaining / speed);
  return Math.max(110, Math.min(220, raw));
}

export type EdgeSwipeScreenLike =
  | { name: 'login' | 'agents' | 'tasks' | 'org' | 'messages' | 'settings' }
  | { name: 'chat'; alias: string; networkId?: string; daemonMgmt?: boolean }
  | { name: 'dm'; alias: string; userId: string }
  | { name: 'group'; alias: string }
  | { name: 'nodeInfo'; alias: string; daemonMgmt?: boolean }
  | { name: 'nodeDetail'; alias: string }
  | { name: 'picker' }
  | { name: 'wizard'; back?: EdgeSwipeScreenLike }
  | { name: 'taskDetail'; taskId: string }
  | { name: 'logs' }
  | { name: 'server' }
  | { name: 'hubProviders' | 'hubEnv' | 'serverDaemon' | 'serverPending' }
  | { name: 'hubTokens'; back?: 'server' | 'hubEnv' }
  | { name: 'scheduled'; back?: EdgeSwipeScreenLike };

/**
 * 手机单栏模式下，顶层根页返回 null（禁止无意义拖拽），所有二级页/叶子页返回与左上角 ‹ 及硬件返回一致的上一级目标。
 * 注：SettingsScreen 手机子页与 ScheduledTasksScreen 窄屏详情通过 edge-swipe-back-store 的 LIFO override 接管。
 */
export function phoneEdgeSwipeBackTarget(screen: EdgeSwipeScreenLike): EdgeSwipeScreenLike | null {
  switch (screen.name) {
    case 'login':
    case 'agents':
    case 'tasks':
    case 'org':
    case 'messages':
    case 'settings':
      return null;
    case 'scheduled':
      return screen.back ?? null;
    case 'chat':
    case 'dm':
    case 'group':
    case 'nodeDetail':
    case 'picker':
      return { name: 'agents' };
    case 'nodeInfo':
      return { name: 'chat', alias: screen.alias, ...(screen.daemonMgmt ? { daemonMgmt: true } : {}) };
    case 'wizard':
      return screen.back ?? { name: 'picker' };
    case 'taskDetail':
      return { name: 'tasks' };
    case 'logs':
    case 'hubProviders':
    case 'hubEnv':
    case 'serverDaemon':
    case 'serverPending':
      return { name: 'server' };
    case 'hubTokens':
      return { name: screen.back ?? 'server' };
    case 'server':
      return { name: 'settings' };
    default:
      return null;
  }
}
