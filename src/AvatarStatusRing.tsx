// 头像外圈状态动效，模型见 avatar-motion.ts。包在头像外面用：
//   <AvatarStatusRing status={s.status} size={34}><AliasAvatar … size={34} /></AvatarStatusRing>
// 圈画在头像外侧（绝对定位、不占布局），所以加不加圈，列表行和标题栏的尺寸都不变。
import { memo, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, AppState, Easing, Platform, View } from 'react-native';
import { avatarRadius, colors } from './theme';
import {
  AVATAR_PULSE_MS,
  AVATAR_RING_GAP,
  AVATAR_RING_STROKE,
  AVATAR_SPIN_MS,
  AVATAR_TICK_MS,
  avatarMotion,
  avatarRingBox,
  avatarRingFrame,
  shouldAnimateAvatarRing,
  type AvatarMotion,
  type AvatarMotionTone,
} from './avatar-motion';

export { AVATAR_TICK_MS };

const NATIVE_DRIVER = Platform.OS !== 'web';
// 🔴 isInteraction: false —— 循环动画默认算「交互中」，永不结束 ⇒ InteractionManager 永远不空，
//    聊天列表的分批渲染和「加载更早消息」都会被卡住（test-chat-older-batches 桌面端红）。

// 🔴 手机上不用原生循环动画（ANet Android 0.2.617 真机报告 BUG-09 / #5420）：
//    Animated.loop + 原生驱动会让整屏按屏幕刷新率（小米折叠屏 120Hz）持续重绘，
//    Agent 列表静置时 CPU 47–53%、80 秒画 9,503 帧，UIAutomator 也因此拿不到 idle。
//    改成全 App 共用一个低频节拍（100ms = 10 fps ≤ 30 fps）：所有可见圈一起跳一步，
//    只在有可视区内的圈要动且 App 在前台时运行；切 Tab / 滑出视口 / 退后台立刻停掉节拍并 stopAnimation。
//    桌面 / 网页仍用平滑动画。
const tickListeners = new Set<(now: number) => void>();
const appActiveListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | null = null;
// 以当前状态起步：模块若在后台首次加载（例如推送唤醒），不能先跑起来再等 change 事件。
// currentState 可能是 null / 'unknown'（启动早期）：按「在前台」处理，等第一条 change 再校正。
let appActive = !NATIVE_DRIVER || (AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
function syncTicker() {
  const shouldRun = appActive && tickListeners.size > 0;
  if (shouldRun && !tickTimer) {
    tickTimer = setInterval(() => { const now = Date.now(); tickListeners.forEach(fn => fn(now)); }, AVATAR_TICK_MS);
  } else if (!shouldRun && tickTimer) {
    clearInterval(tickTimer); tickTimer = null;
  }
}
if (NATIVE_DRIVER) {
  // 退到后台立刻停；回前台再接上，并通知所有已挂动画组件立即 stopAnimation。
  AppState.addEventListener('change', s => {
    const next = s === 'active';
    if (appActive === next) return;
    appActive = next;
    syncTicker();
    appActiveListeners.forEach(fn => fn());
  });
}
function subscribeAppActive(fn: () => void): () => void {
  appActiveListeners.add(fn);
  return () => { appActiveListeners.delete(fn); };
}
function useAppActive(): boolean {
  return useSyncExternalStore(subscribeAppActive, () => appActive, () => true);
}
function subscribeTick(fn: (now: number) => void): () => void {
  tickListeners.add(fn); syncTicker();
  return () => { tickListeners.delete(fn); syncTicker(); };
}

// 全 App 共用一份 reduce-motion 订阅，避免 150+ 列表行每行各调一次原生 bridge + 注册监听（#5420）。
let reduceMotionValue = false;
let reduceMotionBound = false;
const reduceMotionListeners = new Set<() => void>();
function bindReduceMotion() {
  if (reduceMotionBound) return;
  reduceMotionBound = true;
  AccessibilityInfo.isReduceMotionEnabled().then(v => {
    const next = !!v;
    if (reduceMotionValue === next) return;
    reduceMotionValue = next;
    reduceMotionListeners.forEach(fn => fn());
  }).catch(() => {});
  AccessibilityInfo.addEventListener('reduceMotionChanged', v => {
    const next = !!v;
    if (reduceMotionValue === next) return;
    reduceMotionValue = next;
    reduceMotionListeners.forEach(fn => fn());
  });
}
function subscribeReduceMotion(fn: () => void): () => void {
  bindReduceMotion();
  reduceMotionListeners.add(fn);
  return () => { reduceMotionListeners.delete(fn); };
}
function useReduceMotion(): boolean {
  return useSyncExternalStore(subscribeReduceMotion, () => reduceMotionValue, () => false);
}

const StatusRingOverlay = memo(function StatusRingOverlay({ motion, tone, size, active, testID }: {
  motion: AvatarMotion;
  tone: AvatarMotionTone;
  size: number;
  active: boolean;
  testID?: string;
}) {
  const reduce = useReduceMotion();
  const appIsActive = useAppActive();
  const spin = useRef(new Animated.Value(0)).current;
  const pulse = useRef(new Animated.Value(1)).current;
  const animating = shouldAnimateAvatarRing(motion, { active, appActive: appIsActive, reduceMotion: reduce });

  useEffect(() => {
    spin.stopAnimation(); pulse.stopAnimation();
    spin.setValue(0); pulse.setValue(1);
    if (reduce || motion === 'none' || !animating) return;
    if (NATIVE_DRIVER) {
      // 手机：跟着共用节拍一步一步走（见文件顶部 BUG-09 / #5420 说明）。
      const unsub = subscribeTick(now => {
        if (motion === 'working') spin.setValue(avatarRingFrame('working', now));
        else pulse.setValue(avatarRingFrame('attention', now));
      });
      return () => {
        unsub();
        spin.stopAnimation();
        pulse.stopAnimation();
      };
    }
    const loop = motion === 'working'
      ? Animated.loop(Animated.timing(spin, { toValue: 1, duration: AVATAR_SPIN_MS, easing: Easing.linear, useNativeDriver: NATIVE_DRIVER, isInteraction: false }))
      : Animated.loop(Animated.sequence([
        Animated.timing(pulse, { toValue: 0.25, duration: AVATAR_PULSE_MS / 2, easing: Easing.inOut(Easing.ease), useNativeDriver: NATIVE_DRIVER, isInteraction: false }),
        Animated.timing(pulse, { toValue: 1, duration: AVATAR_PULSE_MS / 2, easing: Easing.inOut(Easing.ease), useNativeDriver: NATIVE_DRIVER, isInteraction: false }),
      ]));
    loop.start();
    return () => {
      loop.stop();
      spin.stopAnimation();
      pulse.stopAnimation();
    };
  }, [motion, reduce, animating, spin, pulse]);

  if (motion === 'none') return null;
  const box = avatarRingBox(size);
  const offset = -(AVATAR_RING_GAP + AVATAR_RING_STROKE);
  const color = colors[tone];
  const ring = {
    position: 'absolute' as const, left: offset, top: offset, width: box, height: box,
    borderRadius: avatarRadius(box), borderWidth: AVATAR_RING_STROKE,
  };
  // working：一段 3/4 弧（一边透明）在转；attention：整圈在呼吸。减少动态效果或离屏/退后台时静止。
  const ringStyle = motion === 'working'
    ? [ring, { borderColor: color, borderTopColor: 'transparent' }, animating ? { transform: [{ rotate: spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] } : null]
    : [ring, { borderColor: color }, animating ? { opacity: pulse } : null];
  return (
    <Animated.View
      pointerEvents="none"
      importantForAccessibility="no"
      accessibilityElementsHidden
      style={ringStyle}
      testID={testID}
    />
  );
});

export default function AvatarStatusRing({ status, processing = false, size, active = true, children, testID }: {
  status?: string | null;
  processing?: boolean;
  /** The avatar's rendered size in px (already scaled). */
  size: number;
  /** Viewport / visibility gate: false pauses the ring and calls stopAnimation immediately (#5420). */
  active?: boolean;
  children: ReactNode;
  testID?: string;
}) {
  const { motion, tone } = avatarMotion(status, processing);
  // 空闲 / 离线行零 hook、零 Animated.Value 开销直接透传子头像。
  if (motion === 'none' || !tone) return <>{children}</>;
  return (
    <View style={{ width: size, height: size }} testID={testID}>
      <StatusRingOverlay motion={motion} tone={tone} size={size} active={active} testID={testID ? `${testID}-${motion}` : undefined} />
      {children}
    </View>
  );
}
