// #5969 iOS 手机单栏「左边缘右滑返回」手势判定、浮层避让栈、路由映射与接线守卫单测。
import { readFileSync } from 'node:fs';
import {
  clampSwipeTranslateX,
  EDGE_SWIPE_MAX_SCRIM_OPACITY,
  EDGE_SWIPE_ZONE_PT,
  edgeSwipeCompleteDurationMs,
  edgeSwipeScrimOpacity,
  isEdgeSwipeBackEligible,
  isInLeftEdgeZone,
  phoneEdgeSwipeBackTarget,
  shouldCaptureEdgeSwipe,
  shouldCompleteEdgeSwipe,
} from './edge-swipe-back-model';
import {
  __resetEdgeSwipeStoreForTest,
  getEdgeSwipeOverlaySnapshot,
  registerEdgeSwipeBlock,
  registerEdgeSwipeOverride,
  subscribeEdgeSwipeOverlay,
} from './edge-swipe-back-store';

let p = 0, t = 0;
const ck = (name: string, ok: boolean, extra?: unknown) => {
  t++;
  if (ok) { p++; console.log('✅', name); }
  else console.log('❌', name, extra === undefined ? '' : JSON.stringify(extra));
};

// ── 1. 启用门控（仅 iOS + phone + 有上一级 + 无浮层阻断）──
ck('iOS 手机单栏且可返回且无阻断 → 启用',
  isEdgeSwipeBackEligible({ platform: 'ios', layout: 'phone', canGoBack: true, blocked: false }),
);
ck('Android / Web / Desktop → 不启用',
  !isEdgeSwipeBackEligible({ platform: 'android', layout: 'phone', canGoBack: true, blocked: false }) &&
  !isEdgeSwipeBackEligible({ platform: 'web', layout: 'phone', canGoBack: true, blocked: false }) &&
  !isEdgeSwipeBackEligible({ platform: 'ios', layout: 'desktop', canGoBack: true, blocked: false }),
);
ck('iPad/折叠屏双栏 twoPane → 不启用',
  !isEdgeSwipeBackEligible({ platform: 'ios', layout: 'twoPane', canGoBack: true, blocked: false }),
);
ck('顶层根页（canGoBack=false）或上层浮层打开（blocked=true）→ 不启用',
  !isEdgeSwipeBackEligible({ platform: 'ios', layout: 'phone', canGoBack: false, blocked: false }) &&
  !isEdgeSwipeBackEligible({ platform: 'ios', layout: 'phone', canGoBack: true, blocked: true }),
);

// ── 2. 左边缘热区（0 <= x0 <= 30pt）──
ck('左边缘热区 0..30pt 命中，>30pt 或负值/NaN 拒绝',
  isInLeftEdgeZone(0) &&
  isInLeftEdgeZone(15) &&
  isInLeftEdgeZone(EDGE_SWIPE_ZONE_PT) &&
  !isInLeftEdgeZone(EDGE_SWIPE_ZONE_PT + 1) &&
  !isInLeftEdgeZone(120) &&
  !isInLeftEdgeZone(-1) &&
  !isInLeftEdgeZone(Number.NaN),
);

// ── 3. 手势捕获（方向主导 & 防误触）──
ck('左边缘明显向右滑动（dx=20, dy=2）→ 捕获',
  shouldCaptureEdgeSwipe({ eligible: true, x0: 10, dx: 20, dy: 2, numberActiveTouches: 1 }),
);
ck('起滑点不在左边缘（x0=48，如气泡长按/代码块横向滚动）→ 不抢占',
  !shouldCaptureEdgeSwipe({ eligible: true, x0: 48, dx: 40, dy: 0, numberActiveTouches: 1 }),
);
ck('纵向滚动主导（dx=16, dy=18）或临界斜滑（dx=18, dy=12）→ 不抢占',
  !shouldCaptureEdgeSwipe({ eligible: true, x0: 8, dx: 16, dy: 18, numberActiveTouches: 1 }) &&
  !shouldCaptureEdgeSwipe({ eligible: true, x0: 8, dx: 18, dy: 12, numberActiveTouches: 1 }),
);
ck('微小抖动（dx<=12）、向左滑（dx<0）、多指触摸（touches=2）→ 不捕获',
  !shouldCaptureEdgeSwipe({ eligible: true, x0: 8, dx: 12, dy: 0, numberActiveTouches: 1 }) &&
  !shouldCaptureEdgeSwipe({ eligible: true, x0: 8, dx: -25, dy: 0, numberActiveTouches: 1 }) &&
  !shouldCaptureEdgeSwipe({ eligible: true, x0: 8, dx: 30, dy: 0, numberActiveTouches: 2 }),
);
ck('eligible=false 时即便满足边缘与方向 → 也不捕获',
  !shouldCaptureEdgeSwipe({ eligible: false, x0: 5, dx: 40, dy: 0, numberActiveTouches: 1 }),
);

// ── 4. 位移钳制、松手阈值与动画参数 ──
ck('位移钳制在 [0, viewportWidth]',
  clampSwipeTranslateX(-20, 390) === 0 &&
  clampSwipeTranslateX(120, 390) === 120 &&
  clampSwipeTranslateX(500, 390) === 390,
);
ck('位移 >= 屏宽 30%（117/390）→ 完成返回',
  shouldCompleteEdgeSwipe({ dx: 117, vx: 0, viewportWidth: 390 }),
);
ck('位移不足 30% 且速度慢 → 回弹复位',
  !shouldCompleteEdgeSwipe({ dx: 100, vx: 0.2, viewportWidth: 390 }),
);
ck('快速向右轻甩（vx=0.6, dx=30）→ 完成返回；微小位移高速抖动（dx=10）→ 不误触',
  shouldCompleteEdgeSwipe({ dx: 30, vx: 0.6, viewportWidth: 390 }) &&
  !shouldCompleteEdgeSwipe({ dx: 10, vx: 1.2, viewportWidth: 390 }),
);
ck('松手前明显向左回甩（vx=-0.5，即使位移已超 30%）→ 取消返回',
  !shouldCompleteEdgeSwipe({ dx: 180, vx: -0.5, viewportWidth: 390 }),
);
ck('压暗不透明度随滑出单调递减到 0，时长收敛在 [110, 220]ms',
  Math.abs(edgeSwipeScrimOpacity(0, 390) - EDGE_SWIPE_MAX_SCRIM_OPACITY) < 1e-6 &&
  edgeSwipeScrimOpacity(195, 390) < EDGE_SWIPE_MAX_SCRIM_OPACITY &&
  edgeSwipeScrimOpacity(390, 390) === 0 &&
  edgeSwipeCompleteDurationMs(120, 390, 0.4) >= 110 &&
  edgeSwipeCompleteDurationMs(120, 390, 0.4) <= 220,
);

// ── 5. 手机单栏路由返回目标（与 App.tsx 返回逻辑一致）──
ck('顶层根页（login/agents/tasks/org/messages/settings/无back的scheduled）返回 null，禁止无意义拖拽',
  phoneEdgeSwipeBackTarget({ name: 'login' }) === null &&
  phoneEdgeSwipeBackTarget({ name: 'agents' }) === null &&
  phoneEdgeSwipeBackTarget({ name: 'tasks' }) === null &&
  phoneEdgeSwipeBackTarget({ name: 'org' }) === null &&
  phoneEdgeSwipeBackTarget({ name: 'messages' }) === null &&
  phoneEdgeSwipeBackTarget({ name: 'settings' }) === null &&
  phoneEdgeSwipeBackTarget({ name: 'scheduled' }) === null,
);
ck('聊天三类（chat / dm / group）与 nodeDetail / picker 统一返回 agents',
  phoneEdgeSwipeBackTarget({ name: 'chat', alias: 'A' })?.name === 'agents' &&
  phoneEdgeSwipeBackTarget({ name: 'dm', alias: 'bob', userId: 'u1' })?.name === 'agents' &&
  phoneEdgeSwipeBackTarget({ name: 'group', alias: 'g1' })?.name === 'agents' &&
  phoneEdgeSwipeBackTarget({ name: 'nodeDetail', alias: 'A' })?.name === 'agents' &&
  phoneEdgeSwipeBackTarget({ name: 'picker' })?.name === 'agents',
);
ck('nodeInfo 返回原 chat（保留 daemonMgmt）；taskDetail 返回 tasks；logs/hubEnv/hubProviders/serverDaemon 返回 server',
  (() => {
    const ni = phoneEdgeSwipeBackTarget({ name: 'nodeInfo', alias: 'd1', daemonMgmt: true });
    return ni?.name === 'chat' && ni.alias === 'd1' && ni.daemonMgmt === true &&
      phoneEdgeSwipeBackTarget({ name: 'taskDetail', taskId: 't1' })?.name === 'tasks' &&
      phoneEdgeSwipeBackTarget({ name: 'logs' })?.name === 'server' &&
      phoneEdgeSwipeBackTarget({ name: 'hubEnv' })?.name === 'server' &&
      phoneEdgeSwipeBackTarget({ name: 'hubProviders' })?.name === 'server' &&
      phoneEdgeSwipeBackTarget({ name: 'serverDaemon' })?.name === 'server';
  })(),
);
ck('server 返回 settings；hubTokens / wizard / scheduled 遵循 back 上一级',
  phoneEdgeSwipeBackTarget({ name: 'server' })?.name === 'settings' &&
  phoneEdgeSwipeBackTarget({ name: 'hubTokens' })?.name === 'server' &&
  phoneEdgeSwipeBackTarget({ name: 'hubTokens', back: 'hubEnv' })?.name === 'hubEnv' &&
  phoneEdgeSwipeBackTarget({ name: 'wizard' })?.name === 'picker' &&
  phoneEdgeSwipeBackTarget({ name: 'wizard', back: { name: 'chat', alias: 'A' } })?.name === 'chat' &&
  phoneEdgeSwipeBackTarget({ name: 'scheduled', back: { name: 'nodeDetail', alias: 'A' } })?.name === 'nodeDetail',
);

// ── 6. 浮层阻断引用计数 & 子页 LIFO 接管栈 ──
{
  __resetEdgeSwipeStoreForTest();
  let changes = 0;
  const unsub = subscribeEdgeSwipeOverlay(() => { changes++; });
  const b1 = registerEdgeSwipeBlock();
  const b2 = registerEdgeSwipeBlock();
  ck('多层浮层阻断：释放一层仍保持阻断，全部释放后恢复',
    getEdgeSwipeOverlaySnapshot().blocked === true &&
    (() => { b1(); return getEdgeSwipeOverlaySnapshot().blocked === true; })() &&
    (() => { b2(); return getEdgeSwipeOverlaySnapshot().blocked === false; })() &&
    changes >= 2,
  );
  const calls: string[] = [];
  const o1 = registerEdgeSwipeOverride(() => calls.push('settings-subpage'));
  const o2 = registerEdgeSwipeOverride(() => calls.push('node-dirty-guard'), { animate: false });
  ck('LIFO 接管栈：顶层优先触发且保留 animate 选项，弹出后回退下一层',
    getEdgeSwipeOverlaySnapshot().override?.animate === false &&
    (() => { getEdgeSwipeOverlaySnapshot().override?.onBack(); return calls.join(',') === 'node-dirty-guard'; })() &&
    (() => { o2(); return getEdgeSwipeOverlaySnapshot().override?.animate === true; })() &&
    (() => { getEdgeSwipeOverlaySnapshot().override?.onBack(); return calls.join(',') === 'node-dirty-guard,settings-subpage'; })() &&
    (() => { o1(); return getEdgeSwipeOverlaySnapshot().override === null; })(),
  );
  unsub();
  __resetEdgeSwipeStoreForTest();
}

// ── 7. 接线与零新增原生依赖守卫 ──
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const comp = read('./EdgeSwipeBack.tsx');
const app = read('../App.tsx');
const chat = read('./ChatScreen.tsx');
const dm = read('./DmChatScreen.tsx');
const viewer = read('./ImageViewer.tsx');
const info = read('./ChatInfoPanel.tsx');
const settings = read('./SettingsScreen.tsx');
const sched = read('./ScheduledTasksScreen.tsx');
const nodeDetail = read('./NodeDetailScreen.tsx');

ck('EdgeSwipeBack 纯 RN PanResponder + Animated 实现，触发滑动时调用 Keyboard.dismiss()',
  /PanResponder\.create/.test(comp) &&
  /Animated\.View/.test(comp) &&
  /Keyboard\.dismiss\(\)/.test(comp) &&
  !/react-native-gesture-handler|react-native-reanimated/.test(comp),
);
ck('App.tsx 手机单栏路由包裹 EdgeSwipeBack', /<EdgeSwipeBack/.test(app) && /phoneEdgeSwipeBackTarget/.test(app));
ck('ChatScreen / DmChatScreen / ImageViewer / ChatInfoPanel / SettingsScreen 浮层阻断已接线',
  /useEdgeSwipeBackBlock/.test(chat) &&
  /useEdgeSwipeBackBlock/.test(dm) &&
  /useEdgeSwipeBackBlock/.test(viewer) &&
  /useEdgeSwipeBackBlock/.test(info) &&
  /useEdgeSwipeBackBlock/.test(settings),
);
ck('SettingsScreen 子页、ScheduledTasksScreen 窄屏详情、NodeDetailScreen 草稿守卫已接入 override',
  /useEdgeSwipeBackOverride/.test(settings) &&
  /useEdgeSwipeBackOverride/.test(sched) &&
  /useEdgeSwipeBackOverride\(rulesDirty,.*animate:\s*false/.test(nodeDetail),
);

console.log(`\nedge-swipe-back: ${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
