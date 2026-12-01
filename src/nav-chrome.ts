// Which navigation chrome the non-desktop app shows around a screen: the phone's
// bottom tab bar, the left vertical rail (Android wide / two-pane), or nothing.
//
// Pure on purpose (no react-native import) so the rule is checked by
// nav-chrome.test.ts; App.tsx renders whatever it returns.
//
// Vincent 0.2.100 on an unfolded foldable in landscape: 「我感觉可以改成和电脑一样的样式…
// 下面那一栏放在左边会好一点」. So when the wide two-pane layout is active the phone
// destinations move from a full-width bottom bar into a left rail, the same place the
// desktop app keeps its rail. The rail also has 任务 (Vincent 2026-09-29 「左侧加回去」).
// The phone bottom bar is Agent / 任务 / 定时任务 / 设置 (Vincent 2026-09-29 「服务器 换成 任务」);
// 服务器 is a row at the top of 设置 there. The Tauri desktop workspace does not change.

import type { AppLayout } from './wide-layout';

export type NavChrome = 'rail' | 'bottomTabs' | 'none';

/**
 * Screens the phone shows without the tab bar: a full-screen leaf with its own back
 * button (chat, node pages, the create-node flow, task detail, the event stream).
 * This is the set the phone stack rendered without `mobileTabBar(...)` before the rail
 * existed; login never had navigation.
 */
export const PHONE_LEAF_SCREENS: readonly string[] = [
  'login', 'chat', 'dm', 'group', 'nodeInfo', 'nodeDetail', 'picker', 'wizard', 'taskDetail', 'logs', 'serverDaemon', 'hubTokens', 'hubEnv',
];

/**
 * - desktop: the Tauri workspace draws its own rail (DesktopWorkspace) → nothing here.
 * - twoPane (Android ≥ 700 dp: unfolded foldable, tablet, phone in landscape): the rail,
 *   on every signed-in screen, like the desktop rail. Leaves keep it too: they now render
 *   next to it instead of hiding the navigation, and each still has its own back button.
 * - phone: bottom tabs on the tab-level screens only, exactly as before.
 *
 * `inPageLeaf`: a tab-level screen has pushed its own second-level page (设置 → 语音输入;
 * Vincent 2026-09-27 「设置界面有点体验太差」— WeChat hides the tab bar there). On the phone
 * that page is a leaf like chat: back arrow top-left, no tab bar.
 */
export function navChromeFor(layout: AppLayout, screenName: string, inPageLeaf = false): NavChrome {
  if (layout === 'desktop' || screenName === 'login') return 'none';
  if (layout === 'twoPane') return 'rail';
  return PHONE_LEAF_SCREENS.includes(screenName) || PHONE_SETTINGS_PUSHED_SCREENS.includes(screenName) || inPageLeaf ? 'none' : 'bottomTabs';
}

/**
 * Screens that had a bottom tab and now are pushed from 设置 on the phone (Vincent 2026-09-29
 * 「底部 tab 的 服务器 换成 任务」). On the phone they are leaves: no tab bar, a back arrow, and
 * back returns to 设置. The two-pane rail still has them as destinations.
 */
export const PHONE_SETTINGS_PUSHED_SCREENS: readonly string[] = ['server'];

/** The row 设置 shows at the top of its phone list to reach 服务器 (the page itself is unchanged). */
export const PHONE_SETTINGS_SERVER_ENTRY = { key: 'server', label: 'Hub', icon: 'server-outline' } as const;

/** Where back (on-screen arrow or system back) goes from a screen pushed from 设置; null = not one. */
export function phoneSettingsBackTarget(layout: AppLayout, screenName: string): 'settings' | null {
  return layout === 'phone' && PHONE_SETTINGS_PUSHED_SCREENS.includes(screenName) ? 'settings' : null;
}

/** Pages pushed from 服务器: where back (on-screen arrow or system back) goes; null = not one. */
export function serverLeafBackTarget(screen: { name: string; back?: unknown }): 'server' | 'hubEnv' | null {
  switch (screen.name) {
    case 'hubTokens': return screen.back === 'hubEnv' ? 'hubEnv' : 'server';
    case 'logs': case 'serverDaemon': case 'hubEnv': case 'hubProviders': return 'server';
    default: return null;
  }
}

/** Tab-level screens that can push an in-page second-level page (and report it to App). */
export const PHONE_IN_PAGE_LEAF_SCREENS: readonly string[] = ['settings'];
export const phoneInPageLeaf = (screenName: string, subPageOpen: boolean): boolean =>
  subPageOpen && PHONE_IN_PAGE_LEAF_SCREENS.includes(screenName);

/**
 * The destination a screen belongs to, i.e. which rail/tab item lights up. A chat or
 * node page (and the create-node flow opened from the agents list's "+") belong to
 * Agent; the event stream and server pages belong to 服务器 (on the phone those are leaves
 * pushed from 设置, so no tab is lit). taskDetail lights 任务. Messages still has no mobile
 * destination, so nothing lights up.
 */
export function navActiveKey(screenName: string): string {
  switch (screenName) {
    case 'agents': case 'chat': case 'dm': case 'group': case 'nodeInfo': case 'nodeDetail': case 'picker': case 'wizard':
      return 'agents';
    case 'server': case 'serverPending': case 'serverDaemon': case 'serverNodes': case 'serverNodeDetail': case 'logs':
    case 'hubSkills': case 'hubTokens': case 'hubEnv': case 'hubProviders':
      return 'server';
    case 'taskDetail':
      return 'tasks';
    default:
      return screenName;
  }
}

/**
 * What pressing a destination does. Pressing the destination you are already in is a
 * no-op (null): in the two-pane that keeps the open conversation instead of dropping
 * back to the empty placeholder. Any other destination opens its top screen.
 */
export function screenForNavPress(key: string, currentScreenName: string): { name: string } | null {
  return navActiveKey(currentScreenName) === key ? null : { name: key };
}

/** 记 Agent 搜索词 / 双栏会话用的键:账号(profileId,旧档案退回用户名)+ Hub + 网络。不含 token。 */
export function agentQueryScope(cfg: { serverUrl: string; networkId?: string; profileId?: string; username?: string }): string {
  return [cfg.profileId || cfg.username || '', cfg.serverUrl, cfg.networkId ?? ''].join('|');
}

/** Screens the折叠屏 two-pane can put back when you return to the Agent tab (list + the chat on the right). */
const AGENT_PANE_SCREENS = new Set(['agents', 'chat', 'dm', 'group']);

/**
 * 0.2.618(#5428):折叠屏双栏与桌面多栏从「组织」等 tab 回到「Agent」,保留右侧最后打开的会话
 * (以前一律回到空列表)。手机单栏不变(会话是全屏页)。
 */
export function agentTabReturnScreen<S extends { name: string }>(key: string, currentScreenName: string, layout: string, remembered: S | null): S | { name: string } | null {
  const plain = screenForNavPress(key, currentScreenName);
  if (!plain) return null;
  if (key === 'agents' && (layout === 'twoPane' || layout === 'desktop') && remembered && AGENT_PANE_SCREENS.has(remembered.name)) return remembered;
  return plain;
}

/** 双栏「回到 Agent」的记忆:当前 scope(账号+Hub+网络)下最后一个列表/会话画面。 */
export interface AgentPaneMemory<S> { scope: string; screen: S | null; stale: S | null }

/**
 * 每次渲染更新记忆(#1710 评审 + #5428):
 * - 首次挂载(mem === null):当前 screen 属于本 scope,若已在会话/列表则直接记下(避免冷启通知直达或热恢复会话后切 tab 丢失);
 * - scope 变化(mem.scope !== scope):清空并把旧对象记为 stale —— 网络纠正只改 cfg、不换 screen 时,旧网络的会话不会被重新记到新网络名下。
 */
export function rememberAgentPane<S extends { name: string }>(mem: AgentPaneMemory<S> | null, scope: string, screen: S): AgentPaneMemory<S> {
  if (!mem) return { scope, screen: AGENT_PANE_SCREENS.has(screen.name) ? screen : null, stale: null };
  if (mem.scope !== scope) return { scope, screen: null, stale: screen };
  if (AGENT_PANE_SCREENS.has(screen.name) && screen !== mem.stale) return mem.screen === screen ? mem : { ...mem, screen };
  return mem;
}

/** 这个画面值得被「回到 Agent」还原吗(只记双栏里的列表 / 会话)。 */
export function isAgentPaneScreen(screenName: string): boolean {
  return AGENT_PANE_SCREENS.has(screenName);
}

/** Rail width in dp (Material's compact rail is 72–80). Excludes the left safe-area inset. */
export const MOBILE_RAIL_WIDTH = 72;
/** Each rail item's hit box. Both sides must stay ≥ 44 (Apple HIG) / 48 (Material). */
export const MOBILE_RAIL_ITEM = { width: 64, height: 56 } as const;

/**
 * 界面密度 (src/ui-scale.ts) applied to the rail: 紧凑 0.85 → 62 dp rail (54 dp item + 4 dp each side) with 54×48 items,
 * 标准 → 72 / 64×56, 宽松 1.15 → 83 / 74×64. Item sides never go below 48 dp (Material touch
 * minimum), and the rail is never narrower than its item plus 4 dp of margin on each side.
 */
export const RAIL_TOUCH_MIN = 48;
export function mobileRailItem(density: number): { width: number; height: number } {
  const d = Number.isFinite(density) && density > 0 ? density : 1;
  return {
    width: Math.max(RAIL_TOUCH_MIN, Math.round(MOBILE_RAIL_ITEM.width * d)),
    height: Math.max(RAIL_TOUCH_MIN, Math.round(MOBILE_RAIL_ITEM.height * d)),
  };
}
export function mobileRailWidth(density: number): number {
  const d = Number.isFinite(density) && density > 0 ? density : 1;
  return Math.max(mobileRailItem(d).width + 8, Math.round(MOBILE_RAIL_WIDTH * d));
}

/**
 * Vincent 2026-10-24 (Xiaomi foldable, unfolded, Hub 设置):「跟那个桌面端它不太一样，你这个得改一下」.
 * Side by side the two navs are indeed different: the desktop rail is 64 dp with icons only (name on
 * hover), the two-pane rail is 72+ dp and carries a label under every icon — the labels are what make it
 * read as "the phone UI stretched", and 「定时任务」 forces the wider box.
 *
 * So above this window width the two-pane rail drops the labels and takes the desktop's 64 dp box.
 * 900 dp, not the 1000 first guessed: Vincent's unfolded Xiaomi foldable reports ≈ 980 dp (1966 px at
 * ~2.0 density) — the screenshot he sent is that device, so a 1000 gate would have missed it. A phone
 * in landscape (≈ 844 dp in the web harness) stays labelled.
 * Touch has no hover, so a long press shows the name (ToastAndroid) instead of a tooltip. Narrower
 * two-pane windows (tablet portrait, phone landscape) keep the labelled rail — there the extra width
 * is the only thing that makes the destination readable at 10 dp label size.
 */
export const ICON_RAIL_MIN_WIDTH = 900;
export function railIconsOnly(windowWidth: number): boolean {
  return Number.isFinite(windowWidth) && windowWidth >= ICON_RAIL_MIN_WIDTH;
}
/** The desktop rail's 64 dp (× 界面密度), floored at the Material touch minimum.
 *  admin 2026-10-25（折叠屏看板截图）：「左边那个节点列表可以窄一点」—— 再收 8 dp 到 56。 */
export function iconRailWidth(density: number): number {
  const d = Number.isFinite(density) && density > 0 ? density : 1;
  return Math.max(RAIL_TOUCH_MIN, Math.round(56 * d));
}

/**
 * The brand mark and version take ~70 dp. A phone in landscape inside the two-pane has
 * ~330–360 dp of height after the status and gesture bars, so drop them there and keep
 * every destination reachable without scrolling. Unfolded foldables (≈ 780–850 dp tall)
 * keep them, like the desktop rail.
 */
export const RAIL_BRAND_MIN_HEIGHT = 480;
export const railShowsBrand = (windowHeight: number): boolean => windowHeight >= RAIL_BRAND_MIN_HEIGHT;

/**
 * Width left for the content to the right of the rail (the two panes, or a full-width
 * screen). The rail absorbs the left inset; the content is padded by the right one.
 */
export function contentWidthBesideRail(windowWidth: number, insetLeft = 0, insetRight = 0, railWidth: number = MOBILE_RAIL_WIDTH): number {
  return Math.max(0, windowWidth - railWidth - insetLeft - insetRight);
}

/** Total unread across agents for the Agent destination's badge (same counts as the list rows). */
export function railUnreadTotal(counts: Record<string, number>): number {
  let total = 0;
  for (const n of Object.values(counts)) if (typeof n === 'number' && Number.isFinite(n) && n > 0) total += n;
  return total;
}
