// #5841 —— 「CLI 正在等选项」（第一期：只读可观测）。
//
// 硬边界：
//   - 只展示 kind 人话翻译、检测时间、默认折叠且截断 ≤200 字符的 excerpt 摘要。
//   - 明示「只观测，需在对应机器上手动选择」，严禁任何按键/确认/回传按钮。
//   - promptPending 为 null 或缺关键字段时立即收起，绝不留旧 kind 充当现状。
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text } from './ui-text';
import { Ionicons } from './icons';
import { colors, onThemeChange, radius, spacing, type as typeScale, weight } from './theme';
import { currentLanguage, t } from './i18n';
import { useTranslation } from './i18n-react';
import './i18n-prompt-pending';
import {
  formatPromptDetectedAt,
  promptPendingKindKey,
  resolvePromptPendingView,
  type ParsedPromptPending,
} from './prompt-pending';

export default function PromptPendingCard({
  promptPending,
  compact = false,
  showEmpty = false,
  testID = 'prompt-pending-card',
}: {
  promptPending: ParsedPromptPending | null;
  /** ChatScreen uses compact full-width banner; NodeDetailScreen uses surface card. */
  compact?: boolean;
  /** Optional neutral empty state ("当前没有可见的等待项"); default false => collapse immediately. */
  showEmpty?: boolean;
  testID?: string;
}) {
  useTranslation();
  const [, setThemeTick] = useState(0);
  useEffect(() => onThemeChange(() => setThemeTick(v => v + 1)), []);

  const [expandState, setExpandState] = useState<{ key: string | null; expanded: boolean }>({
    key: null,
    expanded: false,
  });

  const view = resolvePromptPendingView({
    signal: promptPending,
    previousKey: expandState.key,
    expanded: expandState.expanded,
  });

  useEffect(() => {
    if (!view.visible) {
      setExpandState(prev => (prev.key !== null || prev.expanded ? { key: null, expanded: false } : prev));
      return;
    }
    if (expandState.key !== view.signalKey) {
      setExpandState({ key: view.signalKey, expanded: false });
    }
  }, [view.visible, view.signalKey, expandState.key]);

  if (!view.visible || !view.signal) {
    if (!showEmpty) return null;
    return (
      <View testID={`${testID}-empty`} style={[styles.emptyBox, compact ? styles.emptyCompact : styles.emptySurface]}>
        <Text style={styles.emptyText}>{t('promptPending.emptyNeutral')}</Text>
      </View>
    );
  }

  const signal = view.signal;
  const detectedLabel = formatPromptDetectedAt(signal.detectedAt, currentLanguage());

  return (
    <View
      testID={testID}
      accessibilityLiveRegion="polite"
      style={[styles.card, compact ? styles.cardCompact : styles.cardSurface]}
    >
      <View style={styles.headerRow}>
        <Ionicons name="alert-circle-outline" size={compact ? 15 : 16} color={colors.blocked} />
        <Text testID={`${testID}-title`} style={styles.title} numberOfLines={1}>
          {t('promptPending.title')}
        </Text>
        <View style={styles.badge}>
          <Text testID={`${testID}-badge`} style={styles.badgeText} numberOfLines={1}>
            {t('promptPending.badge')}
          </Text>
        </View>
      </View>

      <Text testID={`${testID}-kind`} style={styles.kindText}>
        {t(promptPendingKindKey(signal.kind))}
      </Text>

      <View style={styles.metaRow}>
        <Text testID={`${testID}-time`} style={styles.metaText}>
          {t('promptPending.detectedAt', { time: detectedLabel })}
        </Text>
        {view.canExpand ? (
          <Pressable
            testID={`${testID}-excerpt-toggle`}
            accessibilityRole="button"
            accessibilityLabel={t(view.expanded ? 'promptPending.hideExcerpt' : 'promptPending.showExcerpt')}
            accessibilityState={{ expanded: view.expanded }}
            hitSlop={8}
            onPress={() => setExpandState({ key: view.signalKey, expanded: !view.expanded })}
            style={({ pressed }) => [styles.toggleBtn, pressed && { opacity: 0.7 }]}
          >
            <Text style={styles.toggleText}>
              {t(view.expanded ? 'promptPending.hideExcerpt' : 'promptPending.showExcerpt')}
            </Text>
            <Ionicons
              name={view.expanded ? 'chevron-up' : 'chevron-down'}
              size={13}
              color={colors.accent}
            />
          </Pressable>
        ) : null}
      </View>

      {view.expanded && signal.excerpt ? (
        <View testID={`${testID}-excerpt-box`} style={styles.excerptBox}>
          <Text testID={`${testID}-excerpt`} selectable style={styles.excerptText}>
            {signal.excerpt}
          </Text>
        </View>
      ) : null}

      <Text testID={`${testID}-manual-only`} style={styles.manualOnlyText}>
        {t('promptPending.manualOnly')}
      </Text>
    </View>
  );
}

const makeStyles = () => StyleSheet.create({
  card: {
    gap: 6,
    backgroundColor: colors.card,
  },
  cardSurface: {
    borderRadius: radius.surface,
    borderWidth: 1,
    borderColor: colors.blocked + '55',
    padding: spacing.lg,
  },
  cardCompact: {
    borderBottomWidth: 1,
    borderBottomColor: colors.blocked + '44',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    flexWrap: 'wrap',
  },
  title: {
    color: colors.blocked,
    fontSize: typeScale.body,
    fontWeight: weight.strong,
  },
  badge: {
    backgroundColor: colors.subtleFill,
    borderRadius: radius.mark,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: {
    color: colors.textMuted,
    fontSize: 11,
    fontWeight: weight.medium,
  },
  kindText: {
    color: colors.text,
    fontSize: typeScale.body,
    lineHeight: 20,
    fontWeight: weight.medium,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  metaText: {
    color: colors.textMuted,
    fontSize: typeScale.small,
  },
  toggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingVertical: 2,
  },
  toggleText: {
    color: colors.accent,
    fontSize: typeScale.small,
    fontWeight: weight.medium,
  },
  excerptBox: {
    backgroundColor: colors.subtleFill,
    borderRadius: radius.item,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  excerptText: {
    color: colors.textSecondary,
    fontSize: typeScale.small,
    lineHeight: 18,
  },
  manualOnlyText: {
    color: colors.textMuted,
    fontSize: typeScale.small,
    lineHeight: 18,
  },
  emptyBox: {
    backgroundColor: colors.card,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  emptySurface: {
    borderRadius: radius.surface,
  },
  emptyCompact: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  emptyText: {
    color: colors.textMuted,
    fontSize: typeScale.small,
  },
});

let styles = makeStyles();
onThemeChange(() => { styles = makeStyles(); });
