import { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native';
import { SelectMenu } from './TaskSelectMenu';
import type { SelectAnchor } from './task-select-model';
import { Text } from './ui-text';
import { Ionicons } from './icons';
import { colors, onThemeChange, radius, weight } from './theme';
import { clampAudioProgress, formatAudioTime, formatPlaybackRate } from './attachment-audio-model';
import { useTranslation } from './i18n-react';
import './i18n-chat';

export function measuredAudioName(name: string, width: number, measure: (text: string) => number): string {
  if (width <= 0 || measure(name) <= width) return name;
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const stem = Array.from(extension ? name.slice(0, dot) : name);
  for (let keep = stem.length - 1; keep >= 1; keep--) {
    const head = Math.ceil(keep / 2);
    const tail = Math.floor(keep / 2);
    const candidate = `${stem.slice(0, head).join('')}…${tail ? stem.slice(-tail).join('') : ''}${extension}`;
    if (measure(candidate) <= width) return candidate;
  }
  return `…${extension}`;
}

export interface AttachmentAudioAction {
  key: string;
  label: string;
  accessibilityLabel?: string;
  onPress: (event: GestureResponderEvent) => void;
  disabled?: boolean;
  testID?: string;
}

export type AudioPrimaryIcon = 'folder-open-outline' | 'share-outline' | 'download-outline';

export function selectAudioActions(actions?: AttachmentAudioAction[]): {
  primary?: AttachmentAudioAction;
  primaryIcon?: AudioPrimaryIcon;
  more: AttachmentAudioAction[];
} {
  if (!actions || actions.length === 0) return { more: [] };
  const primary = actions.find(action => action.key === 'reveal')
    ?? actions.find(action => action.key === 'download' || action.key === 'share')
    ?? actions.find(action => action.key === 'save-as')
    ?? actions[0];
  const primaryIcon: AudioPrimaryIcon = primary.key === 'reveal'
    ? 'folder-open-outline'
    : primary.key === 'share'
      ? 'share-outline'
      : 'download-outline';
  return {
    primary,
    primaryIcon,
    more: actions.filter(action => action !== primary),
  };
}

export interface AttachmentAudioCardProps {
  name: string;
  mime?: string;
  size?: number;
  playing: boolean;
  loading: boolean;
  loaded: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  progressText?: string;
  error?: string | null;
  detail?: string;
  detailError?: boolean;
  onTogglePlay: () => void;
  onSeek: (ratio: number) => void;
  onCycleRate: () => void;
  actions?: AttachmentAudioAction[];
  testID?: string;
}

export default function AttachmentAudioCard({
  name,
  mime,
  size,
  playing,
  loading,
  loaded,
  currentTime,
  duration,
  playbackRate,
  progressText,
  error,
  detail,
  detailError,
  onTogglePlay,
  onSeek,
  onCycleRate,
  actions,
  testID = 'attachment-audio-card',
}: AttachmentAudioCardProps) {
  const { t } = useTranslation();
  const ink = colors.textSecondary;
  const playBtnBg = colors.subtleFill;
  const softBg = colors.subtleFill;
  const softBorder = colors.border;
  const trackBg = colors.border;
  const ratio = clampAudioProgress(currentTime, duration);
  const trackWidthRef = useRef(0);
  const [trackWidth, setTrackWidth] = useState(0);
  const [nameWidth, setNameWidth] = useState(0);
  const [detailWidth, setDetailWidth] = useState(0);
  // React Native Web does not implement middle ellipsis. Measure the actual
  // available title width, keeping the suffix in the same text node.
  const displayName = useMemo(() => {
    if (Platform.OS !== 'web' || nameWidth <= 0 || typeof document === 'undefined') return name;
    const context = document.createElement('canvas').getContext('2d');
    if (!context) return name;
    context.font = '500 14px system-ui, sans-serif';
    return measuredAudioName(name, nameWidth, text => context.measureText(text).width);
  }, [name, nameWidth]);
  const displayDetail = useMemo(() => {
    if (!detail || detailError || Platform.OS !== 'web' || detailWidth <= 0 || typeof document === 'undefined') return detail;
    const context = document.createElement('canvas').getContext('2d');
    if (!context) return detail;
    context.font = '400 11px system-ui, sans-serif';
    return measuredAudioName(detail, detailWidth, text => context.measureText(text).width);
  }, [detail, detailError, detailWidth]);

  const onTrackLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    trackWidthRef.current = w;
    setTrackWidth(w);
  };

  const handleTrackPress = (e: GestureResponderEvent) => {
    if (!loaded || duration <= 0) return;
    const width = trackWidthRef.current;
    if (width <= 0) return;
    const ne = e.nativeEvent as { locationX?: number; offsetX?: number };
    const x = typeof ne.locationX === 'number' ? ne.locationX : typeof ne.offsetX === 'number' ? ne.offsetX : 0;
    onSeek(Math.max(0, Math.min(1, x / width)));
  };

  const loadingLine = !error && loading
    ? (progressText ? `${t('chat.audio.loading')} · ${progressText}` : t('chat.audio.loading'))
    : undefined;

  const timeText = error
    ? '—:—'
    : loaded && duration > 0
      ? `${formatAudioTime(currentTime)} / ${formatAudioTime(duration)}`
      : '—:—';

  const rateLabel = formatPlaybackRate(playbackRate);
  const [menuAnchor, setMenuAnchor] = useState<SelectAnchor | null>(null);
  const menuEvent = useRef<GestureResponderEvent | null>(null);
  const { primary: primaryAction, primaryIcon, more: moreActions } = selectAudioActions(actions);

  return (
    <View testID={testID} style={styles.card}>
      <View style={styles.body}>
        <Pressable
          testID="attachment-audio-play"
          accessibilityRole="button"
          accessibilityLabel={playing ? `${t('chat.audio.pause')} ${name}` : `${t('chat.audio.play')} ${name}`}
          accessibilityState={{ busy: loading }}
          onPress={onTogglePlay}
          disabled={loading}
          style={({ pressed }) => [
            styles.playBtn,
            pressed && !loading && styles.pressed,
          ]}
        >
          <View style={[styles.playCircle, { backgroundColor: playBtnBg }]}>
          {loading ? (
            <ActivityIndicator size="small" color={colors.text} testID="attachment-audio-loading" />
          ) : (
            <Ionicons
              name={playing ? 'pause' : 'play'}
              size={20}
              color={colors.text}
              style={playing ? undefined : styles.playIconOffset}
            />
          )}
          </View>
        </Pressable>

        <View style={styles.info}>
          <View style={styles.title} onLayout={event => setNameWidth(event.nativeEvent.layout.width)}>
            <Text testID="attachment-audio-name" accessibilityLabel={name} style={styles.name} numberOfLines={1} ellipsizeMode="middle">
              {displayName}
            </Text>
          </View>

      <View style={styles.controls}>
        <Pressable
          testID="attachment-audio-seek"
          accessibilityRole="adjustable"
          accessibilityLabel={t('chat.audio.seek')}
          disabled={!loaded || duration <= 0}
          onLayout={onTrackLayout}
          onPress={handleTrackPress}
          onTouchMove={Platform.OS === 'web' ? undefined : handleTrackPress}
          onPointerDown={Platform.OS === 'web' ? event => {
            if (!loaded || duration <= 0) return;
            const target = event.currentTarget as unknown as HTMLElement;
            target.setPointerCapture?.(event.nativeEvent.pointerId);
          } : undefined}
          onPointerMove={Platform.OS === 'web' ? event => {
            if (!loaded || duration <= 0 || event.nativeEvent.buttons !== 1) return;
            const target = event.currentTarget as unknown as HTMLElement;
            const rect = target.getBoundingClientRect();
            if (rect.width > 0) onSeek(Math.max(0, Math.min(1, (event.nativeEvent.clientX - rect.left) / rect.width)));
          } : undefined}
          hitSlop={{ top: 10, bottom: 10, left: 0, right: 0 }}
          style={styles.trackHit}
        >
          <View style={[styles.track, { backgroundColor: trackBg }]}>
            <View style={[styles.trackFill, { backgroundColor: ink, width: `${Math.round(ratio * 1000) / 10}%` }]} />
          </View>
          {loaded && duration > 0 && trackWidth > 0 ? (
            <View
              pointerEvents="none"
              style={[
                styles.thumb,
                {
                  backgroundColor: ink,
                  borderColor: colors.card,
                  left: Math.max(0, Math.min(trackWidth - 12, ratio * trackWidth - 6)),
                },
              ]}
            />
          ) : null}
        </Pressable>

        <View style={styles.timeRow}>
          <Text
            style={[styles.timeText, loadingLine ? styles.statusText : styles.timeNoShrink]}
            numberOfLines={1}
            testID={loadingLine ? 'attachment-audio-status' : 'attachment-audio-time'}
          >
            {loadingLine || timeText}
          </Text>
          <Pressable
            testID="attachment-audio-rate"
            accessibilityRole="button"
            accessibilityLabel={t('chat.audio.speed', { rate: rateLabel })}
            onPress={onCycleRate}
            hitSlop={{ top: 10, bottom: 10, left: 0, right: 0 }}
            style={({ pressed }) => [
              styles.ratePill,
              { backgroundColor: softBg, borderColor: softBorder },
              pressed && styles.pressed,
            ]}
          >
            <Text style={[styles.rateText, { color: ink }]}>{rateLabel}</Text>
          </Pressable>
        </View>
      </View>
        </View>

      {primaryAction || moreActions.length > 0 ? (
        <View style={styles.iconActions}>
          {primaryAction && primaryIcon ? (
            <Pressable
              testID={primaryAction.testID}
              accessibilityRole="button"
              accessibilityLabel={primaryAction.accessibilityLabel ?? `${primaryAction.label} ${name}`}
              accessibilityState={{ disabled: !!primaryAction.disabled }}
              disabled={primaryAction.disabled}
              onPress={primaryAction.onPress}
              hitSlop={{ top: 0, bottom: 0, left: 4, right: 4 }}
              style={({ pressed }) => [styles.iconAction, primaryAction.disabled && styles.actionDisabled, pressed && styles.pressed]}
            >
              <Ionicons name={primaryIcon} size={18} color={colors.textSecondary} />
            </Pressable>
          ) : null}
          {moreActions.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('chat.more')}
              hitSlop={{ top: 0, bottom: 0, left: 4, right: 4 }}
              onPress={event => {
                event.persist();
                menuEvent.current = event;
                setMenuAnchor({ x: event.nativeEvent.pageX, y: event.nativeEvent.pageY, w: 44, h: 0 });
              }}
              style={({ pressed }) => [styles.iconAction, pressed && styles.pressed]}
            >
              <Ionicons name="ellipsis-horizontal" size={18} color={colors.textSecondary} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <SelectMenu anchor={menuAnchor} touch={Platform.OS !== 'web'} title={t('chat.more')}
        options={moreActions.map(action => ({ id: action.key, label: action.accessibilityLabel ?? action.label, disabled: action.disabled }))}
        selected={null} searchable={false} testID="attachment-audio-more-menu"
        onClose={() => setMenuAnchor(null)}
        onPick={key => {
          setMenuAnchor(null);
          const action = moreActions.find(item => item.key === key);
          if (action && !action.disabled && menuEvent.current) action.onPress(menuEvent.current);
        }} />
      </View>
      {error || detail ? (
        <View style={styles.detailRow} onLayout={event => setDetailWidth(Math.max(0, event.nativeEvent.layout.width - 28))}>
          {error ? (
            <Text
              testID="attachment-audio-error"
              style={[styles.footerDetail, styles.error]}
              numberOfLines={2}
            >
              {error}
            </Text>
          ) : null}
          {detail ? (
            <Text
              testID={detailError ? 'attachment-audio-detail-error' : 'attachment-audio-detail'}
              style={[styles.footerDetail, detailError ? styles.error : undefined]}
              numberOfLines={detailError ? 2 : 1}
              ellipsizeMode="middle"
            >
              {displayDetail}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = () => StyleSheet.create({
  card: {
    width: '100%',
    maxWidth: 420,
    alignSelf: 'flex-start',
    marginTop: 6,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    overflow: 'hidden',
  },
  pressed: { opacity: 0.78 },
  iconActions: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  iconAction: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  detailRow: { paddingHorizontal: 14, paddingBottom: 8, marginTop: -2 },
  body: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 66,
    gap: 8,
  },
  playBtn: {
    width: 44,
    height: 44,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  playIconOffset: { marginLeft: 2 },
  playCircle: { width: 32, height: 32, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1, minWidth: 0, gap: 4 },
  title: { flexDirection: 'row', alignItems: 'flex-end' },
  name: { fontSize: 14, lineHeight: 20, fontWeight: '500', color: colors.text },
  stem: { flexShrink: 1, minWidth: 0 },
  extension: { flexShrink: 0, maxWidth: '45%' },
  meta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 4 },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.inline,
    borderWidth: 1,
  },
  badgeText: { fontSize: 9, lineHeight: 12, fontWeight: weight.strong, letterSpacing: 0.4 },
  secondary: { fontSize: 11, lineHeight: 15, color: colors.textMuted, flexShrink: 1 },
  error: { color: colors.failed },
  controls: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusText: { flexShrink: 1 },
  timeNoShrink: { flexShrink: 0 },
  trackHit: {
    flex: 1,
    minWidth: 28,
    height: 24,
    justifyContent: 'center',
    ...(Platform.OS === 'web' ? ({ cursor: 'pointer' } as object) : {}),
  },
  track: {
    height: 5,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  trackFill: {
    height: '100%',
    borderRadius: radius.pill,
  },
  thumb: {
    position: 'absolute',
    width: 12,
    height: 12,
    borderRadius: radius.pill,
    borderWidth: 1.5,
    top: 6,
  },
  timeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexShrink: 1,
  },
  timeText: {
    fontSize: 12,
    lineHeight: 16,
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  ratePill: {
    minWidth: 44,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.inline,
    borderWidth: 1,
  },
  rateText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: weight.strong,
    fontVariant: ['tabular-nums'],
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 7,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flexWrap: 'wrap',
  },
  footerDetail: {
    fontSize: 11,
    lineHeight: 15,
    color: colors.textMuted,
    flexShrink: 1,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginLeft: 'auto',
  },
  actionText: {
    fontSize: 12,
    lineHeight: 16,
    color: colors.accent,
    fontWeight: '500',
  },
  actionDisabled: { opacity: 0.45 },
});

let styles = makeStyles();
onThemeChange(() => { styles = makeStyles(); });
