// Android two-pane: the divider between the agent list and the chat can be dragged
// (Vincent 0.2.104「左边这个 agent 的列表是不是占的区间也太大了」, then「可以做成左右调动的」).
//
// Pure: no React / react-native import, so the ck tests drive these handlers directly.
// TwoPaneDivider.tsx feeds them to PanResponder.create() once (empty deps) — the same rule
// as composer-resize.ts: re-creating the PanResponder mid-drag resets gestureState and the
// divider stops following the finger.
//
// Behaviour, like Android's own split-screen divider: while the finger is down only the
// divider moves (a local preview width); the panes re-lay out once, on release. Re-laying
// out the whole app (list + open chat) on every move event would stutter on a long chat.

import {
  dragTwoPaneOutcome,
  LIST_PANE_COLLAPSE_THRESHOLD,
  LIST_PANE_MIN_WIDTH,
  twoPaneListWidth,
  type TwoPaneDragOutcome,
} from './wide-layout';

/** Touch target of the expanded divider (dp). The visible line stays 1 px; this is the finger strip (28–32 dp). */
export const DIVIDER_HIT_WIDTH = 30;
/** Touch target of the collapsed left-edge right-swipe catcher (dp). */
export const DIVIDER_EDGE_HIT_WIDTH = 24;
/**
 * How the strip straddles the 1 px line: this much of it lies over the list, the rest over
 * the chat. List rows keep ≥ 16 dp of right padding, so the strip covers only padding there;
 * the chat side gets the smaller share because its content starts closer to the edge.
 */
export const DIVIDER_HIT_OVER_LIST = 16;
/** Minimum horizontal travel (dp) before claiming a divider drag over vertical list scroll. */
export const DIVIDER_DRAG_MIN_DX = 6;
/** Horizontal-vs-vertical ratio: |dx| must beat |dy| * ratio so vertical list scrolling is never stolen. */
export const DIVIDER_HORIZONTAL_RATIO = 1.2;
/** Keyboard / accessibility step (TalkBack increment / decrement). */
export const DIVIDER_A11Y_STEP = 20;

/** Left edge of the finger strip: flush at 0 when collapsed, straddling the border when expanded. */
export const dividerHitLeft = (listWidth: number): number =>
  listWidth <= 0 ? 0 : listWidth - DIVIDER_HIT_OVER_LIST;

export interface DividerDragEvent { preventDefault?: () => void }
export interface DividerDragGesture { dx: number; dy?: number }

export type DividerThresholdEvent = 'collapse' | 'expand' | 'normal';

export interface DividerPreview extends TwoPaneDragOutcome {
  /** Raw finger x position (clamped >= 0) so the highlight line tracks the finger even inside < 140 dp. */
  indicatorX: number;
}

/**
 * Gesture arbitration: only claim the responder when horizontal movement clearly dominates
 * vertical scrolling. When collapsed at the left edge, only rightward swipes claim.
 */
export function isHorizontalDividerDrag(
  gesture: DividerDragGesture | undefined,
  collapsed = false,
): boolean {
  if (!gesture || !Number.isFinite(gesture.dx)) return false;
  const dx = gesture.dx;
  const dy = Number.isFinite(gesture.dy) ? (gesture.dy as number) : 0;
  if (collapsed && dx <= 0) return false;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  return adx >= DIVIDER_DRAG_MIN_DX && adx > ady * DIVIDER_HORIZONTAL_RATIO;
}

export interface DividerDragDeps {
  /** Current committed list width (0 when collapsed) — read at press time, never captured at creation. */
  getWidth: () => number;
  /** Last expanded list width to restore when swiping open from collapsed. */
  getRestoreWidth?: () => number;
  /** Width of the area the two panes split (beside the rail), read on every move. */
  getArea: () => number;
  /** Live preview while dragging (null = not dragging). */
  setPreview: (preview: DividerPreview | null) => void;
  /** Final width on release (0 = collapsed, >= 180 = expanded): re-lays out the panes and persists it. */
  commit: (width: number) => void;
  /** Called once each time the drag crosses into/out of the snap-collapse or edge-expand threshold (haptics). */
  onThresholdCross?: (state: DividerThresholdEvent) => void;
  /** web: stop the drag from starting a text selection; returns the undo. */
  lockSelection?: () => (() => void) | void;
}

export interface DividerDragHandlers {
  onStartShouldSetPanResponder: (event?: DividerDragEvent) => boolean;
  onMoveShouldSetPanResponder: (event?: DividerDragEvent, gesture?: DividerDragGesture) => boolean;
  onMoveShouldSetPanResponderCapture: (event?: DividerDragEvent, gesture?: DividerDragGesture) => boolean;
  onPanResponderTerminationRequest: () => boolean;
  onShouldBlockNativeResponder: () => boolean;
  onPanResponderGrant: (event?: DividerDragEvent) => void;
  onPanResponderMove: (event: DividerDragEvent | undefined, gesture: DividerDragGesture) => void;
  onPanResponderRelease: (event: DividerDragEvent | undefined, gesture: DividerDragGesture) => void;
  onPanResponderTerminate: () => void;
}

export function dividerDragHandlers(deps: DividerDragDeps): DividerDragHandlers {
  let start = 0;
  let restore = 0;
  let last: DividerPreview = { width: 0, snapCollapse: false, willExpand: false, indicatorX: 0 };
  let lastZone: DividerThresholdEvent = 'normal';
  let active = false;
  let unlock: (() => void) | void;
  const release = () => { if (unlock) { unlock(); unlock = undefined; } };
  const compute = (dx: number): DividerPreview => {
    const area = deps.getArea();
    const out = dragTwoPaneOutcome(start, restore, dx, area);
    const delta = Number.isFinite(dx) ? dx : 0;
    const rawX = Math.max(0, start + delta);
    const indicatorX = out.snapCollapse
      ? Math.min(rawX, LIST_PANE_COLLAPSE_THRESHOLD)
      : out.width > 0 ? out.width : Math.min(rawX, LIST_PANE_MIN_WIDTH);
    return { ...out, indicatorX };
  };
  const zoneOf = (p: DividerPreview): DividerThresholdEvent =>
    p.snapCollapse ? 'collapse' : p.willExpand ? 'expand' : 'normal';
  const end = (width: number) => {
    if (!active) return;
    active = false;
    deps.setPreview(null);
    deps.commit(width);
    release();
  };
  const claimMove = (event?: DividerDragEvent, gesture?: DividerDragGesture): boolean => {
    const collapsed = deps.getWidth() <= 0;
    if (!isHorizontalDividerDrag(gesture, collapsed)) return false;
    event?.preventDefault?.();
    return true;
  };
  return {
    // Do not steal touchstart: lets vertical list / chat scrolling and grip-pill taps start naturally.
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: claimMove,
    // Capture horizontal drags even when the press started on the center grip Pressable.
    onMoveShouldSetPanResponderCapture: claimMove,
    // Once a horizontal drag is claimed, refuse to hand it to ScrollView mid-drag.
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: () => {
      const cur = deps.getWidth();
      const area = deps.getArea();
      start = cur <= 0 ? 0 : twoPaneListWidth(area, cur);
      restore = twoPaneListWidth(area, deps.getRestoreWidth?.() ?? (cur > 0 ? cur : undefined));
      last = { width: start, snapCollapse: false, willExpand: false, indicatorX: start };
      lastZone = 'normal';
      active = true;
      release();
      unlock = deps.lockSelection?.();
      deps.setPreview(last);
    },
    onPanResponderMove: (_event, gesture) => {
      if (!active) return;
      last = compute(gesture.dx);
      const nextZone = zoneOf(last);
      if (nextZone !== lastZone) {
        lastZone = nextZone;
        deps.onThresholdCross?.(nextZone);
      }
      deps.setPreview(last);
    },
    onPanResponderRelease: (_event, gesture) => {
      if (!active) return;
      const fin = compute(gesture.dx);
      end(fin.width);
    },
    // Interrupted (system gesture, incoming call…): keep where the divider was last shown.
    onPanResponderTerminate: () => end(last.width),
  };
}

/** TalkBack / keyboard: increment widens the list by one step, decrement narrows (and collapses past min). */
export function dividerStep(width: number, areaWidth: number, action: 'increment' | 'decrement'): number {
  if (width <= 0) return action === 'increment' ? twoPaneListWidth(areaWidth, LIST_PANE_MIN_WIDTH) : 0;
  if (action === 'decrement' && width <= LIST_PANE_MIN_WIDTH) return 0;
  return twoPaneListWidth(areaWidth, width + (action === 'increment' ? DIVIDER_A11Y_STEP : -DIVIDER_A11Y_STEP));
}
