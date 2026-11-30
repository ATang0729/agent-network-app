import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import type { HubConfig } from './api';
import { fetchAuthMe, forgetAuthMeFor, HubRequestError, putUserAvatar } from './user-admin-api';
import { POOL_FILENAMES, poolFileNameForAlias, validateCustomAvatarUrl } from './lib/avatar-resolve';
import { sourceForFile } from './lib/avatars';
import DialogFrame from './DialogFrame';
import { SettingsButton, SettingsGroup, SettingsRow } from './settings-kit';
import { colors, onThemeChange, avatarRadius, radius, spacing } from './theme';
import { useTranslation } from './i18n-react';
import { t } from './i18n';
import './i18n-user-avatar';
import { pickUserAvatar, prepareUserAvatar, uploadLocalUserAvatar } from './user-avatar-local';
import { uploadUserAvatarWith, UserAvatarFileError, UserAvatarUnsupportedError, userAvatarPath } from './user-avatar-upload';
import UserAvatarImage from './UserAvatarImage';

// Remount on account/Hub/token change. An old request can finish for its original
// account, but its disposed editor must never update the new account's UI.
export default function UserAvatarEditor({ cfg }: { cfg: HubConfig }) {
  return <Editor key={JSON.stringify([cfg.serverUrl, cfg.profileId, cfg.token])} cfg={cfg} />;
}

function Editor({ cfg }: { cfg: HubConfig }) {
  useTranslation();
  // 20 个预设：宽屏 10 个一行 × 2，窄屏 5 个一行 × 4，最后一行不剩零头。
  const perRow = useWindowDimensions().width >= 600 ? 10 : 5;
  const live = useRef(true);
  const busyRef = useRef(false);
  const [user, setUser] = useState<{ id: string; avatar: string | null } | null>(null);
  const [url, setUrl] = useState('');
  // 2026-11-30 admin「这些东西留在这里很难看」：账号页只留一行，编辑都收进弹窗；图片网址再收一层。
  const [open, setOpen] = useState(false);
  const [urlOpen, setUrlOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('userAvatar.busy');
  const [message, setMessage] = useState('');
  const [imageError, setImageError] = useState(false);
  const load = async () => {
    setLoading(true); setMessage('');
    try {
      forgetAuthMeFor(cfg);
      const me = await fetchAuthMe(cfg);
      if (!live.current) return;
      if (!me.user?.user_id || !Object.hasOwn(me.user, 'avatar_url')) {
        setMessage('userAvatar.unsupported'); return;
      }
      setUser({ id: me.user.user_id, avatar: me.user.avatar_url ?? null });
    } catch { if (live.current) setMessage('userAvatar.failed'); }
    finally { if (live.current) setLoading(false); }
  };
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, []);
  useEffect(() => { setImageError(false); }, [user?.avatar]);
  const apply = async (value: string | null) => {
    if (!user || busyRef.current) return;
    busyRef.current = true; setBusy(true); setStage('userAvatar.busy'); setMessage('');
    try {
      const avatar = await putUserAvatar(cfg, user.id, value);
      if (live.current) { setUser({ ...user, avatar }); setMessage('userAvatar.saved'); }
    } catch (e) {
      if (live.current) setMessage(e instanceof HubRequestError && [404, 405].includes(e.status) ? 'userAvatar.unsupported' : 'userAvatar.failed');
    } finally { busyRef.current = false; if (live.current) setBusy(false); }
  };
  const upload = async () => {
    if (!user || busyRef.current) return;
    busyRef.current = true; setBusy(true); setStage('userAvatar.selecting'); setMessage('');
    try {
      const avatar = await uploadUserAvatarWith(cfg, user.id, {
        pick: pickUserAvatar, prepare: prepareUserAvatar,
        upload: uploadLocalUserAvatar, active: () => live.current,
        stage: value => { if (live.current) setStage(`userAvatar.${value}`); },
      });
      if (live.current && avatar !== undefined) { setUser({ ...user, avatar }); setMessage('userAvatar.saved'); }
    } catch (e) {
      if (live.current) setMessage(e instanceof UserAvatarFileError ? `userAvatar.file.${e.key}`
        : e instanceof UserAvatarUnsupportedError ? 'userAvatar.uploadUnsupported' : 'userAvatar.failed');
    } finally { busyRef.current = false; if (live.current) setBusy(false); }
  };
  const avatar = user?.avatar;
  // Bundled files, dedicated protected avatar paths, or validated public URLs; never node alias maps.
  const source = avatar?.startsWith('/avatars/') ? sourceForFile(avatar.slice(9))
    : avatar && (userAvatarPath(avatar) || validateCustomAvatarUrl(avatar).ok) ? { uri: avatar }
    : user ? sourceForFile(poolFileNameForAlias(user.id)) : null;
  const activePoolFile = avatar?.startsWith('/avatars/')
    ? avatar.slice(9)
    : !avatar && user ? poolFileNameForAlias(user.id) : null;
  const disabled = busy || loading;
  const canSaveUrl = !disabled && !!url.trim();
  const isErrorMsg = message !== '' && message !== 'userAvatar.saved';

  // 预览图两处用:账号页那一行(小)和弹窗(大)。同一个 source / 失败回退规则。
  const picture = (size: number, testID: string, fallbackID?: string) => (
    <View style={[styles.previewFrame, { width: size, height: size }]}>
      <Text style={[styles.fallbackText, { fontSize: Math.round(size * 0.28) }]} numberOfLines={1} testID={fallbackID}>{cfg.username || '·'}</Text>
      {source && !imageError ? avatar && !avatar.startsWith('/avatars/')
        ? <UserAvatarImage key={avatar} value={avatar} hubUrl={cfg.serverUrl} token={cfg.token} testID={testID} onError={() => setImageError(true)} style={[styles.previewImg, { width: size, height: size, borderRadius: avatarRadius(size) }]} />
        : <Image testID={testID} source={source} onError={() => setImageError(true)} style={[styles.previewImg, { width: size, height: size, borderRadius: avatarRadius(size) }]} /> : null}
    </View>
  );
  const close = () => { setOpen(false); setUrlOpen(false); setUrl(''); if (message === 'userAvatar.saved' || message === 'userAvatar.invalid') setMessage(''); };

  return <>
    <SettingsGroup testID="user-avatar-editor">
      <SettingsRow
        label={t('userAvatar.title')}
        icon="person-circle-outline"
        valueExtra={picture(32, 'user-avatar-row-preview')}
        onPress={() => setOpen(true)}
        testID="user-avatar-row"
      />
    </SettingsGroup>
    {open ? <DialogFrame title={t('userAvatar.title')} closeLabel={t('userAvatar.close')} onClose={close} maxWidth={DIALOG_WIDTH} testID="user-avatar-dialog">
      <View style={styles.hero}>
        {picture(80, 'user-avatar-preview', 'user-avatar-fallback')}
        <Text testID="user-avatar-hint" style={styles.heroHint}>{t('userAvatar.hint')}</Text>
      </View>
      {user ? <View style={styles.actionRow}>
        <Pressable
          testID="user-avatar-upload"
          accessibilityRole="button"
          accessibilityLabel={t('userAvatar.upload')}
          disabled={disabled}
          onPress={() => void upload()}
          style={({ pressed, hovered }: any) => [
            styles.uploadBtn,
            disabled && styles.dim,
            (pressed || hovered) && !disabled && { opacity: 0.86 },
          ]}
        >
          <Ionicons name="cloud-upload-outline" size={15} color={colors.onAccent} />
          <Text style={styles.uploadBtnText}>{t('userAvatar.upload')}</Text>
        </Pressable>
        <Pressable
          testID="user-avatar-reset"
          accessibilityRole="button"
          accessibilityLabel={t('userAvatar.reset')}
          disabled={disabled}
          onPress={() => void apply(null)}
          style={({ pressed, hovered }: any) => [
            styles.resetBtn,
            disabled && styles.dim,
            (pressed || hovered) && !disabled && styles.neutralHover,
          ]}
        >
          <Ionicons name="refresh-outline" size={14} color={colors.textSecondary} />
          <Text style={styles.resetBtnText}>{t('userAvatar.reset')}</Text>
        </Pressable>
      </View> : null}
      {user ? <Text testID="user-avatar-upload-hint" style={styles.uploadHint}>{t('userAvatar.uploadHint')}</Text> : null}

      {loading ? <View style={styles.statusRow}>
        <ActivityIndicator size="small" color={colors.textMuted} />
        <Text style={styles.statusMuted}>{t('userAvatar.loading')}</Text>
      </View> : null}

      {user ? <>
        <Text style={styles.sectionLabel}>{t('userAvatar.presets')}</Text>
        <View style={[styles.presetGrid, { maxWidth: perRow * PRESET_TILE + (perRow - 1) * spacing.sm }]}>
          {POOL_FILENAMES.map((file, i) => {
            const selected = activePoolFile === file;
            return <Pressable
              key={file}
              accessibilityRole="button"
              accessibilityLabel={t('userAvatar.pick', { n: i + 1 })}
              accessibilityState={{ selected, disabled }}
              testID={`user-avatar-pick-${i + 1}`}
              disabled={disabled}
              onPress={() => void apply(`/avatars/${file}`)}
              style={({ pressed, hovered }: any) => [
                styles.presetTile,
                selected && styles.presetTileSelected,
                disabled && styles.dim,
                (pressed || hovered) && !disabled && !selected && styles.presetTileHover,
              ]}
            >
              <Image source={sourceForFile(file)!} style={styles.presetImg} />
            </Pressable>;
          })}
        </View>

        {/* 高级的收起来:填网址的人很少,默认只露一行字。 */}
        <Pressable
          testID="user-avatar-url-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: urlOpen }}
          aria-expanded={urlOpen}
          disabled={disabled}
          onPress={() => setUrlOpen(v => !v)}
          style={({ pressed, hovered }: any) => [styles.urlToggle, (pressed || hovered) && !disabled && { opacity: 0.72 }]}
        >
          <Text style={styles.urlToggleText}>{t('userAvatar.useUrl')}</Text>
          <Ionicons name={urlOpen ? 'chevron-up' : 'chevron-down'} size={14} color={colors.textMuted} />
        </Pressable>
        {urlOpen ? <>
        <View style={styles.urlRow}>
          <TextInput
            testID="user-avatar-url"
            accessibilityLabel={t('userAvatar.url')}
            placeholder={t('userAvatar.url')}
            placeholderTextColor={colors.textMuted}
            value={url}
            onChangeText={setUrl}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.urlInput}
          />
          <Pressable
            testID="user-avatar-save"
            accessibilityRole="button"
            accessibilityLabel={t('userAvatar.save')}
            accessibilityState={{ disabled: !canSaveUrl }}
            disabled={!canSaveUrl}
            onPress={() => {
              const v = validateCustomAvatarUrl(url);
              if (!v.ok) setMessage('userAvatar.invalid'); else void apply(v.url);
            }}
            style={({ pressed, hovered }: any) => [
              styles.saveBtn,
              canSaveUrl ? styles.saveBtnActive : styles.saveBtnIdle,
              (pressed || hovered) && canSaveUrl && { opacity: 0.86 },
            ]}
          >
            <Text style={[styles.saveBtnText, canSaveUrl ? styles.saveBtnTextActive : styles.saveBtnTextIdle]}>
              {t('userAvatar.save')}
            </Text>
          </Pressable>
        </View>
        <Text style={styles.remoteNote}>{t('userAvatar.remote')}</Text>
        </> : null}
      </> : !loading ? <SettingsButton label={t('userAvatar.retry')} testID="user-avatar-retry" onPress={() => void load()} /> : null}

      {busy ? <View style={styles.statusRow}>
        <ActivityIndicator size="small" color={colors.accent} />
        <Text testID="user-avatar-progress" accessibilityLiveRegion="polite" style={styles.statusMuted}>{t(stage)}</Text>
      </View> : null}
      {message ? <View style={[styles.messageBanner, isErrorMsg ? styles.messageBannerError : styles.messageBannerOk]}>
        <Text style={[styles.messageText, isErrorMsg && styles.messageTextError]} testID="user-avatar-message" accessibilityLiveRegion="polite">
          {t(message)}
        </Text>
      </View> : null}
    </DialogFrame> : null}
  </>;
}

const PRESET_TILE = 46;
/** 10 个一行 × 2 行的预设头像刚好放下。 */
const DIALOG_WIDTH = 580;

const makeStyles = () => StyleSheet.create({
  hero: {
    alignItems: 'center',
    gap: spacing.sm + 2,
  },
  previewFrame: {
    borderRadius: radius.pill,
    backgroundColor: colors.subtleFill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    flexShrink: 0,
  },
  fallbackText: {
    color: colors.textSecondary,
    fontSize: 18,
    fontWeight: '600',
    paddingHorizontal: spacing.xs,
  },
  previewImg: {
    position: 'absolute',
  },
  heroHint: {
    color: colors.text,
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
  uploadHint: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 17,
    marginTop: -spacing.xs,
    textAlign: 'center',
  },
  actionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  uploadBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    paddingHorizontal: 14,
    borderRadius: radius.control,
    backgroundColor: colors.accent,
  },
  uploadBtnText: {
    color: colors.onAccent,
    fontSize: 13,
    fontWeight: '600',
  },
  resetBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    paddingHorizontal: 12,
    borderRadius: radius.control,
    backgroundColor: colors.groupedRow,
    borderWidth: 1,
    borderColor: colors.border,
  },
  resetBtnText: {
    color: colors.textSecondary,
    fontSize: 13,
    fontWeight: '500',
  },
  neutralHover: {
    backgroundColor: colors.groupedRowPressed,
  },
  sectionLabel: {
    color: colors.textMuted,
    fontSize: 12,
    fontWeight: '500',
    marginTop: spacing.sm,
  },
  presetGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignSelf: 'center',
    gap: spacing.sm,
  },
  presetTile: {
    width: PRESET_TILE,
    height: PRESET_TILE,
    borderRadius: radius.pill,
    backgroundColor: colors.subtleFill,
    borderWidth: 2,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  presetTileSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  presetTileHover: {
    borderColor: colors.border,
  },
  presetImg: {
    width: 40,
    height: 40,
    borderRadius: avatarRadius(40),
  },
  urlToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    minHeight: 32,
  },
  urlToggleText: {
    color: colors.textSecondary,
    fontSize: 13,
  },
  urlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  urlInput: {
    flex: 1,
    minWidth: 0,
    height: 38,
    color: colors.text,
    backgroundColor: colors.inputBg,
    paddingHorizontal: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.control,
    fontSize: 13,
  },
  saveBtn: {
    height: 38,
    paddingHorizontal: 14,
    borderRadius: radius.control,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  saveBtnActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  saveBtnIdle: {
    backgroundColor: colors.groupedRow,
    borderColor: colors.border,
  },
  saveBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  saveBtnTextActive: {
    color: colors.onAccent,
  },
  saveBtnTextIdle: {
    color: colors.textMuted,
  },
  remoteNote: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 17,
    marginTop: spacing.xs + 2,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  statusMuted: {
    color: colors.textSecondary,
    fontSize: 13,
  },
  messageBanner: {
    marginTop: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.item,
  },
  messageBannerOk: {
    backgroundColor: colors.subtleFill,
  },
  messageBannerError: {
    backgroundColor: colors.subtleFill,
  },
  messageText: {
    color: colors.text,
    fontSize: 13,
    lineHeight: 19,
  },
  messageTextError: {
    color: colors.failed,
  },
  dim: {
    opacity: 0.48,
  },
});

let styles = makeStyles();
onThemeChange(() => { styles = makeStyles(); });
