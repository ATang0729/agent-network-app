// #5969 iOS 手机单栏「左边缘右滑返回」手势容器。
// 纯 RN 内置 PanResponder + Animated（同 ImageViewer.tsx），零新增原生依赖。
// 非 iOS 或非手机单栏模式直接透传 children，不挂任何手势监听器，零额外开销。
import type { ReactNode } from 'react';
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Animated,
  Keyboard,
  PanResponder,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  clampSwipeTranslateX,
  EDGE_SWIPE_MAX_SCRIM_OPACITY,
  EDGE_SWIPE_UNDERLAY_PARALLAX,
  edgeSwipeCompleteDurationMs,
  isEdgeSwipeBackEligible,
  resolveEdgeSwipeStartX,
  shouldCaptureEdgeSwipe,
  shouldCompleteEdgeSwipe,
} from './edge-swipe-back-model';
import { getEdgeSwipeOverlaySnapshot, subscribeEdgeSwipeOverlay } from './edge-swipe-back-store';
import { colors, onThemeChange } from './theme';

export default function EdgeSwipeBack({
  layout,
  canGoBack,
  onBack,
  routeKey,
  renderUnderlay,
  children,
}: {
  layout: string;
  canGoBack: boolean;
  onBack: () => void;
  /** 顶层路由变化键：切屏后立即归零 translateX，避免新页面闪烁。 */
  routeKey: string;
  /** 拖拽过程中在底层露出的上一页视图（仅拖拽时挂载，平时零开销）。 */
  renderUnderlay?: () => ReactNode;
  children: ReactNode;
}) {
  const overlay = useSyncExternalStore(
    subscribeEdgeSwipeOverlay,
    getEdgeSwipeOverlaySnapshot,
    getEdgeSwipeOverlaySnapshot,
  );
  const { width: windowWidth } = useWindowDimensions();
  const viewportWidth = windowWidth > 0 ? windowWidth : 390;

  const effectiveCanGoBack = canGoBack || overlay.override !== null;
  const eligible = isEdgeSwipeBackEligible({
    platform: Platform.OS,
    layout,
    canGoBack: effectiveCanGoBack,
    blocked: overlay.blocked,
  });

  const translateX = useRef(new Animated.Value(0)).current;
  const [dragging, setDragging] = useState(false);
  const completingRef = useRef(false);
  const startPageXRef = useRef<number | null>(null);

  const live = useRef({
    eligible,
    viewportWidth,
    onBack,
    override: overlay.override,
  });
  live.current = {
    eligible,
    viewportWidth,
    onBack,
    override: overlay.override,
  };

  useLayoutEffect(() => {
    completingRef.current = false;
    startPageXRef.current = null;
    translateX.stopAnimation();
    translateX.setValue(0);
    setDragging(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeKey]);

  const useNativeDriver = Platform.OS === 'ios';

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        // 不拦截点击与长按，但在捕获期记录单指落点 pageX（RN PanResponder 在 grant 前 gs.x0 恒为 0）。
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: (evt) => {
          const touches = evt.nativeEvent?.touches?.length ?? 1;
          if (touches <= 1) {
            const px = evt.nativeEvent?.pageX;
            startPageXRef.current = typeof px === 'number' && Number.isFinite(px) ? px : null;
          }
          return false;
        },
        onMoveShouldSetPanResponder: () => false,
        // 仅在左边缘窄带（<= 20pt）内明确向右滑动时捕获，避免抢占纵向滚动、气泡选中或横向代码块滚动。
        onMoveShouldSetPanResponderCapture: (evt, gs) => {
          if (completingRef.current) return false;
          const x0 = resolveEdgeSwipeStartX({
            trackedStartX: startPageXRef.current,
            moveX: gs.moveX,
            dx: gs.dx,
            pageX: evt.nativeEvent?.pageX,
          });
          return shouldCaptureEdgeSwipe({
            eligible: live.current.eligible,
            x0,
            dx: gs.dx,
            dy: gs.dy,
            numberActiveTouches: evt.nativeEvent?.touches?.length ?? gs.numberActiveTouches,
          });
        },
        onPanResponderGrant: () => {
          Keyboard.dismiss();
          setDragging(true);
        },
        onPanResponderMove: (_evt, gs) => {
          translateX.setValue(clampSwipeTranslateX(gs.dx, live.current.viewportWidth));
        },
        onPanResponderRelease: (_evt, gs) => {
          startPageXRef.current = null;
          const w = live.current.viewportWidth;
          const clamped = clampSwipeTranslateX(gs.dx, w);
          const complete = shouldCompleteEdgeSwipe({ dx: clamped, vx: gs.vx, viewportWidth: w });
          if (!complete) {
            Animated.spring(translateX, {
              toValue: 0,
              useNativeDriver,
              bounciness: 0,
              speed: 20,
            }).start(() => setDragging(false));
            return;
          }
          const activeOverride = live.current.override;
          const runBack = () => {
            if (activeOverride) activeOverride.onBack();
            else live.current.onBack();
          };
          if (activeOverride && !activeOverride.animate) {
            // 未保存草稿确认等守卫场景：先优雅回弹，再弹出确认框，不把页面滑出屏幕外。
            Animated.spring(translateX, {
              toValue: 0,
              useNativeDriver,
              bounciness: 0,
              speed: 20,
            }).start(() => {
              setDragging(false);
              runBack();
            });
            return;
          }
          completingRef.current = true;
          Animated.timing(translateX, {
            toValue: w,
            duration: edgeSwipeCompleteDurationMs(clamped, w, gs.vx),
            useNativeDriver,
          }).start(({ finished }) => {
            if (finished) runBack();
            requestAnimationFrame(() => {
              translateX.setValue(0);
              setDragging(false);
              completingRef.current = false;
            });
          });
        },
        onPanResponderTerminate: () => {
          startPageXRef.current = null;
          Animated.spring(translateX, {
            toValue: 0,
            useNativeDriver,
            bounciness: 0,
            speed: 20,
          }).start(() => setDragging(false));
        },
        onPanResponderTerminationRequest: () => false,
      }),
    [translateX, useNativeDriver],
  );

  const scrimOpacity = useMemo(
    () =>
      translateX.interpolate({
        inputRange: [0, viewportWidth],
        outputRange: [EDGE_SWIPE_MAX_SCRIM_OPACITY, 0],
        extrapolate: 'clamp',
      }),
    [translateX, viewportWidth],
  );

  const underlayTranslateX = useMemo(
    () =>
      translateX.interpolate({
        inputRange: [0, viewportWidth],
        outputRange: [-viewportWidth * EDGE_SWIPE_UNDERLAY_PARALLAX, 0],
        extrapolate: 'clamp',
      }),
    [translateX, viewportWidth],
  );

  // 非 iOS 或非手机单栏态：直接透传，不增加任何容器节点或手势开销。
  if (Platform.OS !== 'ios' || layout !== 'phone') {
    return <>{children}</>;
  }

  const activeUnderlay = dragging
    ? (overlay.override?.renderUnderlay ? overlay.override.renderUnderlay() : renderUnderlay?.() ?? null)
    : null;

  return (
    <View style={styles.root} testID="ios-edge-swipe-container" {...panResponder.panHandlers}>
      {dragging && activeUnderlay ? (
        <Animated.View
          pointerEvents="none"
          testID="ios-edge-swipe-underlay"
          style={[
            styles.underlay,
            { backgroundColor: colors.bg, transform: [{ translateX: underlayTranslateX }] },
          ]}
        >
          {activeUnderlay}
        </Animated.View>
      ) : null}
      {dragging ? (
        <Animated.View
          pointerEvents="none"
          style={[styles.scrim, { opacity: scrimOpacity }]}
        />
      ) : null}
      <Animated.View
        style={[
          styles.sheet,
          dragging && { backgroundColor: colors.bg },
          dragging && styles.sheetShadow,
          { transform: [{ translateX }] },
        ]}
      >
        {children}
      </Animated.View>
    </View>
  );
}

const makeStyles = () => StyleSheet.create({
  root: {
    flex: 1,
    overflow: 'hidden',
  },
  underlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#000000',
  },
  sheet: {
    flex: 1,
  },
  sheetShadow: {
    shadowColor: '#000000',
    shadowOffset: { width: -4, height: 0 },
    shadowOpacity: 0.16,
    shadowRadius: 12,
  },
});

let styles = makeStyles();
onThemeChange(() => { styles = makeStyles(); });
