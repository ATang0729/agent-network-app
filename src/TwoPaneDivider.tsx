// Draggable divider between the agent list and the chat in the wide two-pane
// (unfolded foldable / tablet). Logic: pane-divider.ts (pure, tested). This file only draws.
//
// Expanded: 30 dp invisible touch strip straddling the 1 px hairline border. Horizontal drags
// resize down to 180 dp compact mode, and dragging past < 140 dp snaps collapsed to 0 dp with
// visual & light haptic feedback. Tapping the grip pill toggles collapse/expand directly.
// Collapsed: 24 dp left-edge swipe catcher lets users swipe right (or tap the edge pill) to
// expand the list back to their remembered width without stealing vertical chat scrolling.
import { useMemo, useRef, useState } from 'react';
import { PanResponder, Platform, Pressable, View } from 'react-native';
import { Text } from './ui-text';
import * as Haptics from 'expo-haptics';
import { lockDocumentSelection } from './composer-resize';
import {
  DIVIDER_EDGE_HIT_WIDTH,
  DIVIDER_HIT_OVER_LIST,
  DIVIDER_HIT_WIDTH,
  dividerDragHandlers,
  dividerHitLeft,
  dividerStep,
  type DividerPreview,
} from './pane-divider';
import { colors, radius } from './theme';

export default function TwoPaneDivider({
  width,
  restoreWidth,
  areaWidth,
  onWidth,
  onToggleCollapse,
}: {
  /** Committed list width (dp); 0 means collapsed. */
  width: number;
  /** Remembered expanded width (dp) restored when swiping right from collapsed. */
  restoreWidth?: number;
  /** Width the two panes split (beside the rail). */
  areaWidth: number;
  /** Called once per drag, on release (0 = collapsed, >= 180 = expanded) and on TalkBack step. */
  onWidth: (width: number) => void;
  /** Called when the user taps the divider grip pill to quickly collapse / expand the list. */
  onToggleCollapse?: () => void;
}) {
  const [preview, setPreview] = useState<DividerPreview | null>(null);
  const widthRef = useRef(width); widthRef.current = width;
  const restoreRef = useRef(restoreWidth ?? (width > 0 ? width : 320));
  restoreRef.current = restoreWidth ?? (width > 0 ? width : restoreRef.current);
  const areaRef = useRef(areaWidth); areaRef.current = areaWidth;
  const onWidthRef = useRef(onWidth); onWidthRef.current = onWidth;
  // Suppress synthetic Pressable onPress that web/native can emit right after a horizontal drag
  // started on the center grip pill (capture phase took over, then release fired click).
  const suppressTapUntilRef = useRef(0);
  const buzzTick = () => {
    if (Platform.OS === 'android' || Platform.OS === 'ios') void Haptics.selectionAsync().catch(() => {});
  };
  const buzzCommit = () => {
    if (Platform.OS === 'android' || Platform.OS === 'ios') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  };
  // 🔴 Created once (empty deps): a new PanResponder mid-drag restarts dx from 0.
  const pan = useMemo(() => PanResponder.create(dividerDragHandlers({
    getWidth: () => widthRef.current,
    getRestoreWidth: () => restoreRef.current,
    getArea: () => areaRef.current,
    setPreview: pv => {
      if (pv) suppressTapUntilRef.current = Date.now() + 400;
      setPreview(pv);
    },
    onThresholdCross: () => buzzTick(),
    commit: w => {
      suppressTapUntilRef.current = Date.now() + 400;
      const wasCollapsed = widthRef.current <= 0;
      const nowCollapsed = w <= 0;
      if (wasCollapsed !== nowCollapsed) buzzCommit();
      onWidthRef.current(w);
    },
    lockSelection: Platform.OS === 'web' ? () => lockDocumentSelection() : undefined,
  })), []);

  const collapsed = width <= 0;
  const dragging = preview !== null;
  const shown = preview ? preview.indicatorX : width;
  const snapCollapse = preview?.snapCollapse === true;
  const willExpand = preview?.willExpand === true;
  const hitWidth = shown <= 0 ? DIVIDER_EDGE_HIT_WIDTH : DIVIDER_HIT_WIDTH;
  const lineLeft = shown <= 0 ? 0 : DIVIDER_HIT_OVER_LIST - 1;
  const gripLeft = shown <= 0 ? 2 : DIVIDER_HIT_OVER_LIST - (dragging ? 3 : 2);
  const accentColor = snapCollapse ? colors.blocked : colors.accent;

  return (
    <View
      testID="two-pane-divider"
      {...pan.panHandlers}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={collapsed ? '向右拖动或轻点展开列表栏' : '拖动调整列表宽度，拖过阈值或轻点收起列表栏'}
      accessibilityValue={{ min: 0, max: Math.round(areaWidth), now: Math.round(width), text: collapsed ? '已收起' : `${Math.round(width)} dp` }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }, ...(onToggleCollapse ? [{ name: 'activate' }] : [])]}
      onAccessibilityAction={e => {
        const a = e.nativeEvent.actionName;
        if (a === 'increment' || a === 'decrement') onWidth(dividerStep(width, areaWidth, a));
        else if (a === 'activate') onToggleCollapse?.();
      }}
      {...({ dataSet: { dragging: dragging ? '1' : '0', collapsed: collapsed ? '1' : '0', snapCollapse: snapCollapse ? '1' : '0', listWidth: String(Math.round(shown)) } } as object)}
      style={[
        s.hit,
        { width: hitWidth, left: dividerHitLeft(shown) },
        Platform.OS === 'web' ? ({ cursor: 'col-resize', touchAction: 'pan-y', userSelect: 'none' } as object) : null,
      ]}
    >
      {/* Active highlight line during drag; snaps to 0 edge highlight when inside collapse zone. */}
      {dragging ? <View style={[s.line, { left: lineLeft, backgroundColor: accentColor }]} /> : null}
      <Pressable
        testID="two-pane-divider-toggle"
        accessibilityRole="button"
        accessibilityLabel={collapsed ? '展开列表栏' : '收起列表栏'}
        hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
        onPress={onToggleCollapse ? () => {
          if (Date.now() < suppressTapUntilRef.current) return;
          buzzCommit();
          onToggleCollapse();
        } : undefined}
        style={[
          s.gripWrap,
          { left: Math.max(0, gripLeft - 6) },
          Platform.OS === 'web' ? ({ cursor: 'pointer' } as object) : null,
        ]}
      >
        <View
          testID="two-pane-divider-grip"
          style={[
            s.grip,
            dragging
              ? { width: 6, height: 48, backgroundColor: accentColor, opacity: 1 }
              : collapsed
                ? { width: 4, height: 44, backgroundColor: colors.accent, opacity: 0.72 }
                : { backgroundColor: colors.textMuted },
          ]}
        />
      </Pressable>
      {snapCollapse ? (
        <View testID="two-pane-collapse-hint" pointerEvents="none" style={[s.hintPill, { left: lineLeft + 10, backgroundColor: colors.blocked }]}>
          <Text style={[s.hintText, { color: colors.onAccent }]} numberOfLines={1}>松手收起</Text>
        </View>
      ) : willExpand ? (
        <View testID="two-pane-expand-hint" pointerEvents="none" style={[s.hintPill, { left: lineLeft + 10, backgroundColor: colors.accent }]}>
          <Text style={[s.hintText, { color: colors.onAccent }]} numberOfLines={1}>松手展开</Text>
        </View>
      ) : null}
    </View>
  );
}

const s = {
  hit: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: DIVIDER_HIT_WIDTH,
    zIndex: 20,
  },
  line: { position: 'absolute', top: 0, bottom: 0, width: 2 },
  gripWrap: {
    position: 'absolute',
    top: '50%',
    marginTop: -26,
    width: 18,
    height: 52,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grip: {
    width: 4,
    height: 36,
    borderRadius: radius.pill,
    opacity: 0.45,
  },
  hintPill: {
    position: 'absolute',
    top: '50%',
    marginTop: -13,
    minWidth: 68,
    paddingHorizontal: 8,
    height: 26,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 30,
  },
  hintText: {
    fontSize: 11,
    fontWeight: '600',
  },
} as const;
