// Two-pane divider drag, snap-to-collapse & gesture arbitration (#5815) — run: bun src/pane-divider.test.ts
//
// Drives the PanResponder handler set directly (no React). Pins: 28–32 dp touch strip;
// horizontal-dominant gesture arbitration (never steals vertical scrolling); snap-to-collapse
// past < 140 dp; collapsed left-edge swipe expand; threshold crossing haptics hook;
// re-reading live state via getters; interruption; web selection lock; TalkBack steps.

import {
  DIVIDER_A11Y_STEP,
  DIVIDER_EDGE_HIT_WIDTH,
  DIVIDER_HIT_OVER_LIST,
  DIVIDER_HIT_WIDTH,
  dividerDragHandlers,
  dividerHitLeft,
  dividerStep,
  isHorizontalDividerDrag,
  type DividerPreview,
  type DividerThresholdEvent,
} from './pane-divider';
import { AGENT_ROW_PAD_X } from './agent-row-model';

let p = 0, t = 0;
const ck = (n: string, c: boolean, extra = '') => { t++; if (c) { p++; console.log(`PASS: ${n}`); } else console.log(`FAIL: ${n} ${extra}`); };

// ── the touch strip ──
ck('touch strip is 28–32 dp wide', DIVIDER_HIT_WIDTH >= 28 && DIVIDER_HIT_WIDTH <= 32, String(DIVIDER_HIT_WIDTH));
ck('collapsed edge strip is 20–32 dp wide', DIVIDER_EDGE_HIT_WIDTH >= 20 && DIVIDER_EDGE_HIT_WIDTH <= 32, String(DIVIDER_EDGE_HIT_WIDTH));
ck('strip straddles the line (some over each pane)', DIVIDER_HIT_OVER_LIST > 0 && DIVIDER_HIT_OVER_LIST < DIVIDER_HIT_WIDTH);
ck('strip over the list ≤ row side padding (never covers row content)', DIVIDER_HIT_OVER_LIST <= AGENT_ROW_PAD_X);
ck('strip left edge follows list width and sits flush at 0 when collapsed',
  dividerHitLeft(320) === 320 - DIVIDER_HIT_OVER_LIST
  && dividerHitLeft(400) === 400 - DIVIDER_HIT_OVER_LIST
  && dividerHitLeft(0) === 0);

// ── gesture arbitration (horizontal-dominant only; never steals vertical scrolling) ──
ck('rejects vertical scroll (dy dominates dx)', !isHorizontalDividerDrag({ dx: 4, dy: 40 }) && !isHorizontalDividerDrag({ dx: 12, dy: 20 }));
ck('rejects tiny tap jitter (< DIVIDER_DRAG_MIN_DX)', !isHorizontalDividerDrag({ dx: 3, dy: 0 }) && !isHorizontalDividerDrag({ dx: -5, dy: 1 }));
ck('accepts clear horizontal drag left or right', isHorizontalDividerDrag({ dx: -14, dy: 4 }) && isHorizontalDividerDrag({ dx: 14, dy: 3 }));
ck('collapsed edge catcher rejects leftward swipe and accepts rightward swipe',
  !isHorizontalDividerDrag({ dx: -20, dy: 0 }, true)
  && !isHorizontalDividerDrag({ dx: 4, dy: 24 }, true)
  && isHorizontalDividerDrag({ dx: 18, dy: 4 }, true));

// ── a harness around one handler set ──
function harness(initial = 320, area = 1128, restore = 320) {
  const log: string[] = [];
  const st = {
    width: initial,
    restore,
    area,
    preview: null as DividerPreview | null,
    commits: [] as number[],
    thresholds: [] as DividerThresholdEvent[],
    locked: 0,
    unlocked: 0,
  };
  const h = dividerDragHandlers({
    getWidth: () => st.width,
    getRestoreWidth: () => st.restore,
    getArea: () => st.area,
    setPreview: pv => { st.preview = pv; log.push(`preview:${pv ? pv.width : 'null'}`); },
    onThresholdCross: ev => { st.thresholds.push(ev); log.push(`threshold:${ev}`); },
    commit: w => { st.commits.push(w); st.width = w; if (w > 0) st.restore = w; log.push(`commit:${w}`); },
    lockSelection: () => { st.locked++; return () => { st.unlocked++; }; },
  });
  return { h, st, log };
}

{
  const { h, st, log } = harness();
  let prevented = 0;
  const ev = { preventDefault: () => { prevented++; } };
  ck('does not claim on touchstart (lets vertical scrolling & grip tap start)', h.onStartShouldSetPanResponder(ev) === false);
  ck('refuses vertical move on both bubble and capture',
    h.onMoveShouldSetPanResponder(ev, { dx: 4, dy: 30 }) === false
    && h.onMoveShouldSetPanResponderCapture(ev, { dx: 4, dy: 30 }) === false);
  ck('claims horizontal move on both bubble and capture and calls preventDefault',
    h.onMoveShouldSetPanResponder(ev, { dx: -12, dy: 2 }) === true
    && h.onMoveShouldSetPanResponderCapture(ev, { dx: -12, dy: 2 }) === true
    && prevented === 2);
  ck('refuses to hand the gesture to ScrollView mid-drag', h.onPanResponderTerminationRequest() === false);
  ck('blocks the native responder', h.onShouldBlockNativeResponder() === true);
  h.onPanResponderGrant(ev);
  ck('preview starts at current width on grant', st.preview?.width === 320 && !st.preview?.snapCollapse);
  ck('selection locked for the drag', st.locked === 1 && st.unlocked === 0);
  h.onPanResponderMove(ev, { dx: 30 });
  h.onPanResponderMove(ev, { dx: 55 });
  ck('moves update only the preview — no commit while dragging', st.preview?.width === 375 && st.commits.length === 0);
  h.onPanResponderMove(ev, { dx: 999 });
  ck('preview clamps to 420 max', st.preview?.width === 420 && !st.preview?.snapCollapse);
  h.onPanResponderMove(ev, { dx: -130 });
  ck('preview reaches compact 190 without collapsing', st.preview?.width === 190 && !st.preview?.snapCollapse);
  h.onPanResponderMove(ev, { dx: -200 });
  ck('dragging past < 140 enters snapCollapse preview and fires threshold haptic once',
    st.preview?.width === 0 && st.preview?.snapCollapse === true && st.thresholds.join(',') === 'collapse',
    JSON.stringify({ preview: st.preview, thresholds: st.thresholds }));
  h.onPanResponderMove(ev, { dx: -220 });
  ck('staying inside collapse zone does not re-fire threshold haptic', st.thresholds.length === 1);
  h.onPanResponderMove(ev, { dx: -120 });
  ck('dragging back out of collapse zone fires normal threshold transition', st.preview?.width === 200 && st.thresholds.join(',') === 'collapse,normal');
  h.onPanResponderRelease(ev, { dx: -20 });
  ck('release commits exactly once, at start + dx', st.commits.length === 1 && st.commits[0] === 300, JSON.stringify(st.commits));
  ck('release clears preview and unlocks selection', st.preview === null && st.unlocked === 1);
  ck('order: preview… then clear preview, then commit', log.slice(-2).join(',') === 'preview:null,commit:300', log.join(','));
  h.onPanResponderRelease(ev, { dx: 50 });
  h.onPanResponderTerminate();
  ck('a stray release / terminate after the drag commits nothing more', st.commits.length === 1);
}

{
  // Snap-to-collapse commit + collapsed left-edge swipe expand back to saved width.
  const { h, st } = harness(280, 1128, 280);
  h.onPanResponderGrant();
  h.onPanResponderMove(undefined, { dx: -160 }); // 280 - 160 = 120 < 140
  ck('dragging left past 140 previews collapse', st.preview?.snapCollapse === true && st.preview?.width === 0);
  h.onPanResponderRelease(undefined, { dx: -160 });
  ck('releasing in collapse zone commits 0 dp (collapsed)', st.commits[0] === 0 && st.width === 0 && st.restore === 280);

  // Now collapsed: leftward swipe ignored, rightward swipe ≥ 48 restores 280.
  ck('collapsed: leftward drag is not claimed', h.onMoveShouldSetPanResponder(undefined, { dx: -20, dy: 0 }) === false);
  ck('collapsed: rightward swipe is claimed', h.onMoveShouldSetPanResponder(undefined, { dx: 20, dy: 2 }) === true);
  h.onPanResponderGrant();
  h.onPanResponderMove(undefined, { dx: 30 });
  ck('collapsed: short swipe < 48 previews staying collapsed', st.preview?.width === 0 && !st.preview?.willExpand);
  h.onPanResponderMove(undefined, { dx: 64 });
  ck('collapsed: swipe ≥ 48 previews restore width (280) and fires expand threshold',
    st.preview?.width === 280 && st.preview?.willExpand === true && st.thresholds[st.thresholds.length - 1] === 'expand');
  h.onPanResponderRelease(undefined, { dx: 64 });
  ck('releasing past edge-expand threshold restores saved 280 dp', st.commits[1] === 280 && st.width === 280);
}

{
  // Created once, used many times: the start width must be read at press, not at creation.
  const { h, st } = harness(320);
  st.width = 380;
  h.onPanResponderGrant();
  h.onPanResponderMove(undefined, { dx: 10 });
  ck('start width is read at press time (380 + 10)', st.preview?.width === 390);
  st.area = 700; // window resized mid-drag (fold): max becomes 700 − 320 = 380
  h.onPanResponderMove(undefined, { dx: 10 });
  ck('area is re-read on each move', st.preview?.width === 380);
}

{
  // Interrupted (system gesture / call): the divider stays where the finger left it, not at the start.
  const { h, st } = harness(320);
  h.onPanResponderGrant();
  h.onPanResponderMove(undefined, { dx: 25 });
  h.onPanResponderTerminate();
  ck('interrupted drag commits where the divider was last shown (345, not the start 320)',
    st.commits.length === 1 && st.commits[0] === 345 && st.preview === null && st.unlocked === 1, JSON.stringify(st.commits));
}

{
  // A saved width wider than this area allows: the drag starts from what is on screen.
  const { h, st } = harness(420, 628); // 700-wide window beside the rail → max 308
  h.onPanResponderGrant();
  ck('drag starts from the clamped on-screen width, not the saved one', st.preview?.width === 308);
  h.onPanResponderRelease(undefined, { dx: 0 });
  ck('a release without movement commits the on-screen width', st.commits[0] === 308);
}

{
  const { h, st } = harness();
  h.onPanResponderMove(undefined, { dx: 40 });
  h.onPanResponderRelease(undefined, { dx: 40 });
  ck('move / release without a grant do nothing', st.preview === null && st.commits.length === 0);
}

{
  // No lockSelection on native.
  const h = dividerDragHandlers({ getWidth: () => 320, getArea: () => 1128, setPreview: () => {}, commit: () => {} });
  let threw = false;
  try { h.onPanResponderGrant(); h.onPanResponderMove(undefined, { dx: 5 }); h.onPanResponderRelease(undefined, { dx: 5 }); } catch { threw = true; }
  ck('works without a selection lock (native)', !threw);
}

// ── TalkBack / keyboard steps ──
ck('increment widens by one step', dividerStep(320, 1128, 'increment') === 320 + DIVIDER_A11Y_STEP);
ck('decrement narrows by one step', dividerStep(320, 1128, 'decrement') === 320 - DIVIDER_A11Y_STEP);
ck('steps clamp at max and collapse/expand at 180 ⇄ 0',
  dividerStep(420, 1128, 'increment') === 420
  && dividerStep(180, 1128, 'decrement') === 0
  && dividerStep(0, 1128, 'decrement') === 0
  && dividerStep(0, 1128, 'increment') === 180);

console.log(`${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
