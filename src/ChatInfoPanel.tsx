import { AppSwitch } from './AppSwitch';
// 聊天信息:会话页右上角「⋯」打开。行的取舍在 chat-info-model.ts,这里只画。
//
//   drawer — 桌面 / 安卓双栏:盖在聊天窗格上的右侧抽屉(不是 Modal,只盖这个窗格);
//            Esc(web)、点左侧遮罩、安卓返回键关闭。
//   page   — 手机单栏:推进来的一整页(Modal,自己的窗口 ⇒ useModalSafePadding),‹ / 系统返回关闭;
//            web 导出里再压一条 history,让浏览器「后退」也只关这一页。
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { BackHandler, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { isHarmonyShell, registerHarmonyBackHandler } from './harmony-bridge';
import { useEdgeSwipeBackBlock } from './edge-swipe-back-store';
import { Text } from './ui-text';
import { useTranslation } from './i18n-react';
import './i18n-chat';
import { Ionicons } from './icons';
import AliasAvatar from './AliasAvatar';
import MobileWindowGlow from './MobileWindowGlow';
import { chatCornerGlow } from './chat-glow';
import { mobileGlowActive } from './glow-mode';
import { useModalSafePadding } from './safe-area-runtime';
import { colors, radius, spacing, themeMode, type, weight } from './theme';
import { ds } from './ui-scale';
import {
  chatInfoDrawerWidth,
  chatInfoGroupTitleKey,
  chatInfoRowVisual,
  resolveChatInfoStatusTone,
  type ChatInfoPresentation,
  type ChatInfoRow,
  type ChatInfoRowKey,
  type ChatInfoStatusTone,
} from './chat-info-model';
import { elevated, shadowOnly } from './elevation';

/** 行高下限:手指目标 48 dp,界面密度调大时跟着变高。 */
const ROW_MIN = Math.max(48, ds(48));

export const chatInfoRowTestId = (key: ChatInfoRowKey) => `chat-info-row-${key.replace(':', '-')}`;

const WEB_PRESSABLE_RESET = Platform.OS === 'web'
  ? ({ outlineStyle: 'none', WebkitTapHighlightColor: 'transparent' } as any)
  : null;

export default function ChatInfoPanel({
  visible,
  presentation,
  groups,
  alias,
  subtitle,
  statusTone,
  profileMeta,
  paneWidth,
  headerHeight,
  onClose,
  onRow,
  identity,
}: {
  visible: boolean;
  presentation: ChatInfoPresentation;
  groups: ChatInfoRow[][];
  alias: string;
  subtitle?: string;
  statusTone?: ChatInfoStatusTone | null;
  profileMeta?: string | null;
  paneWidth: number;
  /** Drawer: the chat header's height, so the drawer's title bar ends on the same line. */
  headerHeight?: number;
  onClose: () => void;
  onRow: (row: ChatInfoRow) => void;
  /** Sender profile mode: omit conversation actions entirely. Labels are localized by the caller. */
  identity?: {
    avatar: ReactNode;
    name: string;
    details: string[];
    message?: { label: string; onPress: () => void };
    retry?: { label: string; onPress: () => void };
  };
}) {
  const safe = useModalSafePadding('fullScreen');
  const { t } = useTranslation();
  const styles = useMemo(makeStyles, []);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const drawer = presentation === 'drawer';
  const drawerRef = useRef<any>(null);
  useEdgeSwipeBackBlock(visible);

  const effectiveStatusTone = statusTone ?? resolveChatInfoStatusTone(null, false, subtitle);

  // 抽屉:Esc 关(web / 桌面),安卓双栏的系统返回也先关它。
  useEffect(() => {
    if (!visible || !drawer) return;
    if (Platform.OS === 'android') {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => { onCloseRef.current(); return true; });
      return () => sub.remove();
    }
    const doc = (globalThis as any).document;
    if (!doc?.addEventListener) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onCloseRef.current(); } };
    const onDown = (e: MouseEvent) => {
      const node = drawerRef.current;
      if (node && typeof node.contains === 'function' && !node.contains(e.target)) onCloseRef.current();
    };
    const unsubHarmony = Platform.OS === 'web' && isHarmonyShell()
      ? registerHarmonyBackHandler(() => { onCloseRef.current(); return true; })
      : undefined;
    doc.addEventListener('keydown', onKey);
    doc.addEventListener('mousedown', onDown, true);
    return () => { unsubHarmony?.(); doc.removeEventListener('keydown', onKey); doc.removeEventListener('mousedown', onDown, true); };
  }, [visible, drawer]);

  // 推页(web 导出):打开时压一条 history,浏览器后退 = 关这一页;用 ‹ 关的,把那条弹掉。
  useEffect(() => {
    const w = (globalThis as any).window;
    if (!visible || drawer || Platform.OS !== 'web' || !w?.history?.pushState) return;
    let popped = false;
    w.history.pushState({ ...(w.history.state ?? {}), anetChatInfo: true }, '');
    const onPop = () => { popped = true; onCloseRef.current(); };
    w.addEventListener('popstate', onPop);
    return () => {
      w.removeEventListener('popstate', onPop);
      if (!popped && w.history.state?.anetChatInfo) w.history.back();
    };
  }, [visible, drawer]);

  const body = (
    <ScrollView
      style={[styles.scroll, Platform.OS === 'web' && !drawer ? ({ scrollbarWidth: 'none' } as any) : null]}
      contentContainerStyle={styles.scrollContent}
      showsVerticalScrollIndicator={false}
      testID="chat-info-list"
    >
      {identity ? (
        <>
          <View style={styles.groupCard} testID="chat-sender-identity">
            <View style={[styles.row, styles.profileRow]}>
              {identity.avatar}
              <View style={styles.profileText}>
                <Text style={styles.profileName} numberOfLines={1}>{identity.name}</Text>
                {identity.details.map((detail, index) => (
                  <Text key={index} style={styles.profileMeta}>{detail}</Text>
                ))}
              </View>
            </View>
          </View>
          {identity.message ? (
            <View style={styles.groupCard}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={identity.message.label}
                onPress={identity.message.onPress}
                style={({ pressed }) => [styles.row, WEB_PRESSABLE_RESET, pressed && styles.pressed]}
                testID="chat-sender-message"
              >
                <View style={[styles.iconBadge, styles.iconBadgeAccent]}>
                  <Ionicons name="chatbubble-ellipses-outline" size={16} color={colors.accent} />
                </View>
                <Text style={[styles.label, styles.accentLabel]}>{identity.message.label}</Text>
                <Ionicons name="chevron-forward" size={16} color={colors.textMuted} />
              </Pressable>
            </View>
          ) : identity.retry ? (
            <View style={styles.groupCard}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={identity.retry.label}
                onPress={identity.retry.onPress}
                style={({ pressed }) => [styles.row, WEB_PRESSABLE_RESET, pressed && styles.pressed]}
                testID="chat-sender-retry"
              >
                <View style={[styles.iconBadge, styles.iconBadgeAccent]}>
                  <Ionicons name="refresh-outline" size={16} color={colors.accent} />
                </View>
                <Text style={[styles.label, styles.accentLabel]}>{identity.retry.label}</Text>
              </Pressable>
            </View>
          ) : null}
        </>
      ) : groups.map((rows, gi) => {
        const titleKey = chatInfoGroupTitleKey(rows);
        return (
          <View key={rows[0]?.key ?? gi} style={gi === 0 ? styles.firstSection : styles.section}>
            {titleKey ? (
              <Text style={styles.sectionTitle} testID={`chat-info-section-title-${gi}`}>
                {t(titleKey)}
              </Text>
            ) : null}
            <View style={styles.groupCard} testID={`chat-info-group-${gi}`}>
              {rows.map((row, ri) => (
                <View key={row.key}>
                  {ri > 0 ? <View style={styles.divider} /> : null}
                  <Row
                    row={row}
                    alias={alias}
                    subtitle={subtitle}
                    statusTone={effectiveStatusTone}
                    profileMeta={profileMeta}
                    styles={styles}
                    onRow={onRow}
                  />
                </View>
              ))}
            </View>
          </View>
        );
      })}
    </ScrollView>
  );

  if (drawer) {
    if (!visible) return null;
    return (
      <View style={styles.drawerRoot} testID="chat-info-drawer">
        <Pressable
          style={styles.backdrop}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('chat.closeInfo')}
          testID="chat-info-backdrop"
        />
        <View ref={drawerRef} style={[styles.drawer, { width: chatInfoDrawerWidth(paneWidth) }]} testID="chat-info-panel" accessibilityViewIsModal {...({ dataSet: { glassOpaque: 'true' } } as any)}>
          <View style={[styles.drawerHeader, headerHeight ? { minHeight: headerHeight } : null]} testID="chat-info-header">
            <Text style={styles.headerTitle} testID="chat-info-title">{t(identity ? 'chat.sender.title' : 'chat.info')}</Text>
          </View>
          {body}
        </View>
      </View>
    );
  }

  const pageChrome = (
    <View style={[styles.page, safe]} testID="chat-info-panel">
      <View style={styles.pageHeader}>
        <Pressable
          onPress={onClose}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={t('chat.back')}
          style={({ pressed }) => [styles.backBtn, WEB_PRESSABLE_RESET, pressed && styles.pressed]}
          testID="chat-info-back"
        >
          <Ionicons name="chevron-back" size={20} color={colors.text} />
        </Pressable>
        <Text style={styles.headerTitle} testID="chat-info-title">{t(identity ? 'chat.sender.title' : 'chat.info')}</Text>
        {/* Balances the back button so the title sits in the true centre. */}
        <View style={styles.backSpacer} />
      </View>
      {body}
    </View>
  );

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      {mobileGlowActive() ? (
        <MobileWindowGlow>{pageChrome}</MobileWindowGlow>
      ) : (
        <View style={[styles.webGlowShell, chatCornerGlow(colors.bg, themeMode())]}>
          {pageChrome}
        </View>
      )}
    </Modal>
  );
}

function Row({
  row,
  alias,
  subtitle,
  statusTone,
  profileMeta,
  styles,
  onRow,
}: {
  row: ChatInfoRow;
  alias: string;
  subtitle?: string;
  statusTone?: ChatInfoStatusTone | null;
  profileMeta?: string | null;
  styles: ReturnType<typeof makeStyles>;
  onRow: (row: ChatInfoRow) => void;
}) {
  const testID = chatInfoRowTestId(row.key);
  const { t } = useTranslation();
  const label = row.kind === 'profile' ? row.label : t(`chat.info.${row.key}`);
  const visual = chatInfoRowVisual(row.key);
  const iconColor = visual.tone === 'accent' ? colors.accent : colors.textSecondary;
  const iconBadgeStyle = visual.tone === 'accent' ? styles.iconBadgeAccent : styles.iconBadgeNeutral;

  if (row.kind === 'toggle') {
    return (
      <View style={styles.row} testID={testID} {...({ dataSet: { rowKind: 'toggle' } } as any)}>
        <View style={[styles.iconBadge, iconBadgeStyle]}>
          <Ionicons name={visual.icon as any} size={16} color={iconColor} />
        </View>
        <Text style={styles.label} numberOfLines={1} testID={`${testID}-label`}>{label}</Text>
        <AppSwitch
          accessibilityLabel={label}
          value={!!row.value}
          onValueChange={() => onRow(row)}
          testID={`${testID}-switch`}
        />
      </View>
    );
  }
  if (row.kind === 'profile') {
    const isLive = statusTone === 'online' || statusTone === 'working';
    const dotColor = isLive ? colors.running : colors.rest;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('chat.nodeInfo', { alias })}
        onPress={() => onRow(row)}
        style={({ pressed }) => [styles.row, styles.profileRow, WEB_PRESSABLE_RESET, pressed && styles.pressed]}
        testID={testID}
      >
        <View style={styles.avatarFrame}>
          <AliasAvatar alias={alias} size={ds(52)} fixedSize borderless />
          {statusTone ? (
            <View
              testID="chat-info-status-dot"
              style={[styles.avatarStatusDot, { backgroundColor: dotColor }]}
            />
          ) : null}
        </View>
        <View style={styles.profileText}>
          <Text style={styles.profileName} numberOfLines={1}>{alias}</Text>
          <View style={styles.profileSubRow}>
            {subtitle ? (
              <View
                testID="chat-info-status-pill"
                style={[styles.statusPill, isLive ? styles.statusPillLive : styles.statusPillMuted]}
              >
                <View style={[styles.statusPillDot, { backgroundColor: dotColor }]} />
                <Text
                  style={[styles.statusPillText, isLive ? styles.statusPillTextLive : styles.statusPillTextMuted]}
                  numberOfLines={1}
                >
                  {subtitle}
                </Text>
              </View>
            ) : null}
            {profileMeta ? (
              <Text style={styles.profileMeta} numberOfLines={1} testID="chat-info-profile-meta">
                {profileMeta}
              </Text>
            ) : null}
          </View>
        </View>
        <Ionicons name="chevron-forward" size={16} color={colors.textMuted} testID={`${testID}-chevron`} />
      </Pressable>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => onRow(row)}
      style={({ pressed }) => [styles.row, WEB_PRESSABLE_RESET, pressed && styles.pressed]}
      testID={testID}
      {...({ dataSet: { rowKind: 'link' } } as any)}
    >
      <View style={[styles.iconBadge, iconBadgeStyle]}>
        <Ionicons name={visual.icon as any} size={16} color={iconColor} />
      </View>
      <Text style={styles.label} numberOfLines={1} testID={`${testID}-label`}>{label}</Text>
      {row.detail ? (
        // #4863 / #5993 —— 右侧附注：「所属部门」路径、「模型与运行时」当前模型等。
        <Text style={styles.detail} numberOfLines={1} testID={`${testID}-detail`}>{row.detail}</Text>
      ) : null}
      <Ionicons name="chevron-forward" size={16} color={colors.textMuted} testID={`${testID}-chevron`} />
    </Pressable>
  );
}

const makeStyles = () => StyleSheet.create({
  webGlowShell: { flex: 1 },
  drawerRoot: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 50, flexDirection: 'row' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.28)' },
  drawer: {
    height: '100%',
    backgroundColor: colors.bg,
    ...elevated('floating', 'left'),
  },
  page: { flex: 1, backgroundColor: 'transparent' },
  drawerHeader: {
    minHeight: ROW_MIN,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    backgroundColor: colors.card,
  },
  pageHeader: {
    minHeight: Math.max(52, ds(52)),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    backgroundColor: 'transparent',
  },
  backBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    ...(themeMode() === 'light' ? shadowOnly('raised') : null),
  },
  backSpacer: { width: 36, height: 36 },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
    color: colors.text,
    fontSize: type.heading,
    fontWeight: weight.strong,
  },
  scroll: { flex: 1 },
  scrollContent: {
    paddingTop: spacing.xs,
    paddingBottom: spacing.xl * 2,
  },
  firstSection: {
    marginTop: spacing.xs,
  },
  section: {
    marginTop: spacing.lg,
  },
  sectionTitle: {
    color: colors.textMuted,
    fontSize: type.caption,
    fontWeight: weight.medium,
    letterSpacing: 0.3,
    paddingHorizontal: spacing.lg + spacing.xs,
    marginBottom: spacing.xs + 2,
  },
  groupCard: {
    marginHorizontal: spacing.lg,
    backgroundColor: colors.card,
    borderRadius: radius.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    overflow: 'hidden',
    ...(themeMode() === 'light' ? shadowOnly('raised') : null),
  },
  row: {
    minHeight: ROW_MIN,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm + 2,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.card,
  },
  pressed: { backgroundColor: colors.groupedRowPressed },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginLeft: spacing.md + 2 + 30 + spacing.md,
  },
  iconBadge: {
    width: 30,
    height: 30,
    borderRadius: radius.item,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  iconBadgeAccent: {
    backgroundColor: colors.tonalBg,
  },
  iconBadgeNeutral: {
    backgroundColor: colors.subtleFill,
  },
  label: {
    flex: 1,
    color: colors.text,
    fontSize: type.body,
    fontWeight: weight.medium,
  },
  accentLabel: { color: colors.accent, fontWeight: weight.strong },
  detail: {
    color: colors.textMuted,
    fontSize: type.small,
    flexShrink: 1,
    maxWidth: '46%',
    textAlign: 'right',
    marginLeft: spacing.xs,
  },
  profileRow: {
    paddingVertical: spacing.md + 2,
    gap: spacing.md,
  },
  avatarFrame: {
    position: 'relative',
    width: ds(52),
    height: ds(52),
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  avatarStatusDot: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: 13,
    height: 13,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderColor: colors.card,
  },
  profileText: { flex: 1, minWidth: 0, gap: 5 },
  profileName: {
    color: colors.text,
    fontSize: type.heading,
    fontWeight: weight.strong,
  },
  profileSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    flexWrap: 'wrap',
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  statusPillLive: {
    backgroundColor: colors.tonalBg,
  },
  statusPillMuted: {
    backgroundColor: colors.subtleFill,
  },
  statusPillDot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
  },
  statusPillText: {
    fontSize: type.caption,
    fontWeight: weight.medium,
  },
  statusPillTextLive: {
    color: colors.accent,
  },
  statusPillTextMuted: {
    color: colors.textMuted,
  },
  profileMeta: {
    color: colors.textSecondary,
    fontSize: type.caption,
    flexShrink: 1,
  },
});
