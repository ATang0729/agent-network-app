// 全局样式表 —— 从 App.tsx 抽出(#App 节点列表单)。
//
// 🔴 为什么单独成文件而不是让 AgentsScreen 自己复制一份:
// `styles` 是 **let 变量**,`onThemeChange` 时整体重新赋值(见文件末尾)。
// 复制一份到别的模块 = 那一份永远停留在首次主题上,切主题后样式不跟着变,
// 而且"图能显示、只是颜色不对",单看那个屏幕根本看不出来。
// 这里 `export let styles` 依赖 ES module 的 live binding:重新赋值后
// 所有 import 方拿到的都是新对象。改动这里前先确认这一点仍成立。

import { StyleSheet } from 'react-native';
import { colors, onThemeChange, spacing, radius } from './theme';
import { buttonStyle, buttonTextStyle } from './elevation';
import { badgeOffset } from './badge-anchor';

const makeStyles = () =>
  StyleSheet.create({
  // 🔴 No inset here. This style is reused by screens INSIDE the root (NodeDetailScreen,
  // LogsScreen, …); when it carried the status-bar padding (Vincent tg 729) every one of them
  // got it a second time — 0.2.118 节点信息 in the two-pane sat a whole status bar too low.
  // The root applies the top inset once, in App.tsx (mainWindowTopPadding, modal-safe-area.ts).
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  errorTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
  errorHint: { color: colors.textMuted, fontSize: 13 },
  retryBtn: { ...buttonStyle('primary'), marginTop: spacing.md },
  retryBtnText: { ...buttonTextStyle('primary') },
  loginWrap: { flex: 1, justifyContent: 'center', padding: spacing.xl, gap: spacing.md },
  brand: { color: colors.text, fontSize: 28, fontWeight: '700', textAlign: 'center' },
  brandSub: {
    color: colors.textMuted,
    fontSize: 13,
    textAlign: 'center',
    marginBottom: spacing.xl,
  },
  input: {
    backgroundColor: colors.inputBg,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.control,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    color: colors.text,
    fontSize: 15,
  },
  button: { ...buttonStyle('primary'), marginTop: spacing.sm },
  buttonText: { ...buttonTextStyle('primary') },
  error: { color: colors.failed, fontSize: 13 },
  version: { color: colors.textMuted, fontSize: 11, textAlign: 'center', marginTop: spacing.md },
  listHeader: { color: colors.textMuted, fontSize: 12 },
  listHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  // #338 — `+` button in agents list header
  addBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: colors.bg,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
  },
  sectionHeader: {
    color: colors.text,
    fontSize: 13,
    fontWeight: '700',
  },
  sectionCount: { color: colors.textMuted, fontSize: 11 },
  logout: { color: colors.textMuted, fontSize: 12 },
  search: {
    backgroundColor: colors.inputBg,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.control,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.text,
    fontSize: 14,
    marginBottom: spacing.md,
  },
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.bg,
  },
  tab: { flex: 1, alignItems: 'center', paddingVertical: spacing.sm, gap: 2 },
  tabLabel: { color: colors.textSecondary, fontSize: 11, fontWeight: '500' },
  tabActive: { color: colors.accent, fontWeight: '600' },
  // 手机底栏图标的角标(#429 任务有新动态):左缘锚在图标右上角内侧(badge-anchor.ts),「99+」向外长、不盖图标;
  // 白边(底栏底色)把它和图标描边隔开。
  tabIcon: { width: 26, height: 26 },
  tabBadge: {
    position: 'absolute', ...badgeOffset(0, 0, 26, 18), minWidth: 18, height: 18, borderRadius: radius.pill, paddingHorizontal: 4,
    backgroundColor: colors.failed, borderWidth: 2, borderColor: colors.bg, alignItems: 'center', justifyContent: 'center',
  },
  tabBadgeText: { color: '#fff', fontSize: 10, fontWeight: '600', lineHeight: 12 },
  // Non-desktop shell: [left rail slot | content]; the rail only renders in the
  // Android wide layout (src/nav-chrome.ts). On the phone the slot is empty.
  navShell: { flex: 1, flexDirection: 'row', minHeight: 0 },
  navContent: { flex: 1, minWidth: 0 },
  // Android wide (foldable unfolded / tablet) list + detail — see src/wide-layout.ts.
  twoPane: { flex: 1, flexDirection: 'row', minHeight: 0 },
  twoPaneList: { borderRightWidth: 1, borderRightColor: colors.border, overflow: 'hidden' },
  twoPaneListCollapsed: { borderRightWidth: 0, overflow: 'hidden' },
  twoPaneDetail: { flex: 1, minWidth: 0 },
  twoPaneEmpty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm, paddingHorizontal: spacing.lg },
  twoPaneEmptyTitle: { color: colors.textSecondary, fontSize: 16, fontWeight: '600' },
  twoPaneEmptyHint: { color: colors.textMuted, fontSize: 13, textAlign: 'center' },
  twoPaneExpandBtn: { ...buttonStyle('primary'), marginTop: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  twoPaneExpandBtnText: { ...buttonTextStyle('primary') },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.card,
    borderRadius: radius.surface,
    padding: spacing.lg,
    marginBottom: spacing.sm,
    // 这是会话列表的行(手机平铺 / 桌面 compact 覆盖),不是浮起的卡片 —— 不加阴影。
    borderColor: colors.border,
    borderWidth: 1,
  },
  dot: { width: 8, height: 8, borderRadius: radius.pill },
  // 下线的灰色调，别都亮着 (Vincent tg 753)
  cardOffline: { opacity: 0.45 },
  avatarWrap: { position: 'relative' },
  statusDot: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: 11,
    height: 11,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderColor: colors.card, // 描边环:让圆点从头像上"浮"出来(微信式)
  },
  statusDotOffline: { opacity: 0.5 },
  // 头像右上角未读徽标（#161）。在线点在右下，两者错开。
  unreadBadge: {
    position: 'absolute',
    top: -5,
    right: -6,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: radius.pill,
    backgroundColor: colors.failed,
    borderWidth: 2,
    borderColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  // 0.2.106 phone / two-pane rows: the badge sits in the row's right column (WeChat), no ring.
  unreadBadgeInline: { position: 'relative', top: 0, right: 0, borderWidth: 0, flexShrink: 0 },
  // 手动「标为未读」:同色小圆点,不带数字(头像角上的那种保留描边环)。
  unreadDot: { minWidth: 10, width: 10, height: 10, borderRadius: radius.pill, paddingHorizontal: 0 },
  unreadBadgeText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '700',
    lineHeight: 12,
  },
  alias: { color: colors.text, fontSize: 15, fontWeight: '600' },
  // Hub #3711 —— 机器别名：名字后面一小段弱化文字，不加边框/不加按钮。
  machineChip: { color: colors.textMuted, fontSize: 11, flexShrink: 1 },
  task: { color: colors.textSecondary, fontSize: 12, marginTop: 2 },
  status: { color: colors.textMuted, fontSize: 11 },
});

export let styles = makeStyles();
onThemeChange(() => {
  styles = makeStyles();
});
