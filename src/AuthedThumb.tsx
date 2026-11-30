import { downloadEta, formatEta, videoProgressLabel } from './download-eta';
import * as FileSystem from 'expo-file-system/legacy';
import {
  attachmentCacheScope,
  describeAttachmentError,
  downloadAttachmentWith,
  prepareNamedShareUriWith,
  purgeLegacyAttachmentCacheWith,
  mimeFromName,
  MAX_ATTACHMENT_BYTES,
  type DownloadFs,
  type ShareFs,
} from './attach-download';
import * as Sharing from 'expo-sharing';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import { runDownloadJob } from './download-jobs';
import { useDownloadJob } from './use-download-job';
import AttachmentFileCard from './AttachmentFileCard';
import AttachmentTextPreview, { TextPreviewLink } from './AttachmentTextPreview';
import { isTextPreviewable } from './attachment-file-model';
import { ActivityIndicator, Image, Platform, Pressable, StyleSheet, View } from 'react-native';
import { Text } from './ui-text';
import { colors, onThemeChange, spacing, radius } from './theme';
import { useBubbleInk } from './bubble-ink';
import { useTranslation } from './i18n-react';
import { appFetch } from './app-fetch';
import { resolveDirectDownloadTarget } from './direct-storage';
import { getHubStorageSnapshot } from './hub-storage';
import './i18n-chat';

// Server-side attachment thumbnails were black boxes on device (Vincent
// tg 756): the hub serves /api/files with nosniff + octet-stream +
// Content-Disposition: attachment, which Android's remote-image pipeline
// can refuse even with auth headers. Downloading to cache via the native
// FileSystem layer and rendering the local file sidesteps all of it —
// and gives us offline re-entry for free.

// Android resolves "open with" by MIME first, extension second. Agent
// text refs carry neither (Vincent tg 791: share sheet got a bare-hex
// octet-stream file it couldn't open), so derive both from whichever
// side we have.
// 纯逻辑(扩展名/MIME 推导、缓存路径、下载成败判定)搬到 ./attach-download,
// 那边没有 RN 依赖所以能直接单测 —— 见 attach-download.test.ts 的 witnessed-red。
export { MAX_ATTACHMENT_BYTES, mimeFromName };


export const downloadAttachment = (
  serverUrl: string,
  token: string,
  fileId: string,
  name?: string,
  mime?: string,
  onProgress?: (received: number, total?: number) => void,
): Promise<string> =>
  downloadAttachmentWith(
    FileSystem as unknown as DownloadFs,
    FileSystem.cacheDirectory ?? '',
    serverUrl, token, fileId, name, mime, onProgress,
    async () => {
      if (!getHubStorageSnapshot().supported) return null;
      const target = await resolveDirectDownloadTarget({
        fileUrl: `${serverUrl.replace(/\/+$/, '')}/api/files/${encodeURIComponent(fileId)}`,
        token,
        isPlainBrowser: false,
        fetchImpl: appFetch,
      });
      return target.kind === 'direct'
        ? { url: target.url, fallbackUrl: target.fallbackUrl, headers: target.headers }
        : null;
    },
  );

/** 同一个附件(服务器 + 凭据作用域 + 文件)的下载任务键:卡片、视频、音频、「下载视频」共用,切会话回来还在。 */
export const nativeJobKey = (serverUrl: string, token: string, fileId: string) => `native|${attachmentCacheScope(serverUrl, token)}|${fileId}`;

/** 在任务表里下载(或复用正在跑的下载),进度按「62% · 剩余约 8 秒」报。 */
export const runNativeDownload = (
  serverUrl: string, token: string, fileId: string, name: string, mime: string | undefined, size: number | undefined,
  label: (received: number, total: number | undefined, elapsedMs: number) => string | undefined,
) => runDownloadJob(nativeJobKey(serverUrl, token, fileId), async (report) => {
  const startedAt = Date.now();
  let lastPaint = 0;
  const onProgress = (received: number, total?: number) => {
    const now = Date.now();
    if (now - lastPaint < 400 && received !== total) return;
    lastPaint = now;
    report(label(received, total ?? size, now - startedAt));
  };
  // 任务表里存的是给人看的那句(哪一层失败),卡片直接显示。
  try { return await downloadAttachment(serverUrl, token, fileId, name, mime, onProgress); }
  catch (e) { throw new Error(describeAttachmentError(e)); }
});

export const etaLabel = (received: number, total: number | undefined, elapsedMs: number) => {
  const eta = downloadEta(received, total, elapsedMs);
  const left = formatEta(eta.etaSeconds);
  return eta.percent !== null && left ? `${eta.percent}% · 剩余约 ${left}` : left ? `剩余约 ${left}` : undefined;
};

/** 为系统分享/外部打开准备带真实文件名的临时副本（Android FileProvider / iOS Share Sheet
 *  直接取 URI basename 作为展示和保存文件名，避免露出内部 `att-<scope>-<fileId>` 缓存名）。 */
export const prepareNativeShareUri = (
  localUri: string,
  serverUrl: string,
  token: string,
  fileId: string,
  name?: string,
  mime?: string,
): Promise<string> =>
  prepareNamedShareUriWith(
    FileSystem as unknown as ShareFs,
    FileSystem.cacheDirectory ?? '',
    localUri,
    { serverUrl, token, fileId, name, mime },
  );


/** 任意文件附件：点 📎 → 鉴权下载到缓存 → 系统「打开方式」(视频/Excel/PDF…)
 *  (Vincent tg 760)。 */
export function AttachmentFile({
  fileId,
  name,
  mime,
  serverUrl,
  token,
  label,
  size,
}: {
  fileId: string;
  name: string;
  mime?: string;
  serverUrl: string;
  token: string;
  label?: string;
  size?: number;
}) {
  const { t } = useTranslation();
  const ink = useBubbleInk('link');
  const [previewOpen, setPreviewOpen] = useState(false);
  // admin 2026-11-18：切会话后下载要在后台继续。任务挂在 download-jobs 表里，卡片卸载不影响；
  // 回来时 job 还是「下载中 / 已下载 / 失败」。只有本卡片还在屏幕上时才自动弹「打开方式」。
  const job = useDownloadJob(nativeJobKey(serverUrl, token, fileId));
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const busy = job?.kind === 'downloading';
  const progress = job?.kind === 'downloading' ? job.progress : undefined;
  const error = job?.kind === 'error' ? job.message : null;
  const downloaded = job?.kind === 'done';

  const open = async () => {
    if (busy) return;
    const resolvedMime = mime || mimeFromName(name);
    try {
      const local = await runNativeDownload(serverUrl, token, fileId, name, resolvedMime, size, etaLabel);
      if (!mounted.current) return;
      const shareUri = await prepareNativeShareUri(local, serverUrl, token, fileId, name, resolvedMime);
      if (!mounted.current) return;
      await Sharing.shareAsync(shareUri, {
        mimeType: resolvedMime || 'application/octet-stream',
        dialogTitle: name,
      });
    } catch { /* 失败原因已记在任务表里(describeAttachmentError 在渲染时套) */ }
  };

  if (!label) return (
    <View style={{ maxWidth: '100%' }}>
      <AttachmentFileCard name={name} mime={mime} size={size} status={busy ? 'downloading' : error ? 'error' : 'ready'} progress={busy ? progress : undefined} detail={error ? error : downloaded ? t('chat.file.downloadedHint') : t('chat.file.nativeHint')} onPress={() => { void open(); }} />
      {/* admin 2026-11-11：.md / 文本附件可以直接在应用里预览。 */}
      {isTextPreviewable(name, mime, size) ? (
        <View style={{ flexDirection: 'row', paddingVertical: 8 }}><TextPreviewLink name={name} onPress={() => setPreviewOpen(true)} /></View>
      ) : null}
      {previewOpen ? <AttachmentTextPreview url={`${serverUrl}/api/files/${fileId}`} token={token} name={name} mime={mime} onClose={() => setPreviewOpen(false)} /> : null}
    </View>
  );

  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label ?? name} onPress={open} hitSlop={6}>
      <Text style={[styles.fallback, error && { color: colors.failed }, ink]}>
        {busy ? '⏳' : label ? '↓' : '📎'} {label ?? name}
        {error ? `（${error}，点击重试）` : ''}
      </Text>
    </Pressable>
  );
}

function VideoFrame({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, p => {
    p.loop = false;
  });
  return (
    <VideoView
      player={player}
      style={styles.video}
      nativeControls
      contentFit="contain"
      fullscreenOptions={{ enable: true }}
    />
  );
}

export function AuthedVideo({
  fileId,
  name,
  mime,
  size,
  serverUrl,
  token,
}: {
  fileId: string;
  name: string;
  mime?: string;
  size?: number;
  serverUrl: string;
  token: string;
}) {
  const { t } = useTranslation();
  // admin 2026-11-18：切会话后下载继续在后台跑，回来时直接是进度或已下好的视频（download-jobs 任务表）。
  const job = useDownloadJob(nativeJobKey(serverUrl, token, fileId));
  const localUri = job?.kind === 'done' ? job.result : null;
  const busy = job?.kind === 'downloading';
  /** admin 2026-11-16「点击没反应吧」：11MB 视频走慢网要下几分钟，原来卡片上只有 ⏳，看着像没点上。 */
  const progress = job?.kind === 'downloading' ? job.progress : undefined;
  // #511 — say which LAYER failed (the job stores describeAttachmentError's sentence).
  const error = job?.kind === 'error' ? `${job.message}，点击重试` : null;
  const hubStorage = getHubStorageSnapshot();
  const maxVideoBytes = hubStorage.enabled ? Math.max(MAX_ATTACHMENT_BYTES, hubStorage.maxFileBytes) : MAX_ATTACHMENT_BYTES;
  const tooLarge = typeof size === 'number' && size > maxVideoBytes;

  const load = async () => {
    if (busy || localUri || tooLarge) return;
    try {
      await runNativeDownload(serverUrl, token, fileId, name, mime || mimeFromName(name), size, videoProgressLabel);
    } catch { /* 失败已记在任务表里 */ }
  };

  if (tooLarge) {
    return (
      <View style={styles.videoPlaceholder}>
        <Text style={styles.videoTitle}>▶ {name}</Text>
        <Text style={styles.videoHint}>视频超过 12MB，无法在对话里播放；请用文件方式打开</Text>
        <AttachmentFile fileId={fileId} name={name} mime={mime} serverUrl={serverUrl} token={token} />
      </View>
    );
  }

  // admin 2026-11-12「视频怎么下载不下来」：在对话里播完就没有任何保存入口。
  // 和图片的「下载原图」同一条路：鉴权下载（命中缓存）→ 系统分享面板（保存到文件 / 相册 / 发给别的应用）。
  const save = <AttachmentFile fileId={fileId} name={name} mime={mime} serverUrl={serverUrl} token={token} label={t('chat.downloadVideo')} />;

  if (localUri) {
    return <View testID="authed-video">{<VideoFrame uri={localUri} />}{save}</View>;
  }

  return (
    <View testID="authed-video">
      <Pressable style={styles.videoPlaceholder} onPress={load} hitSlop={6}>
        <Text style={styles.videoTitle}>{busy ? '⏳' : '▶'} {name}</Text>
        <Text style={[styles.videoHint, error && { color: colors.failed }]}>
          {error ?? (busy ? progress ?? '正在下载…' : '点击下载并播放')}
        </Text>
      </Pressable>
      {save}
    </View>
  );
}

export default function AuthedThumb({
  fileId,
  name,
  mime,
  serverUrl,
  token,
  onPress,
  compact = false,
}: {
  fileId: string;
  name: string;
  mime?: string;
  serverUrl: string;
  token: string;
  onPress: (localUri: string) => void;
  /** 多图气泡的方格(84×84,cover,无外边距)。 */
  compact?: boolean;
}) {
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    // Never keep another Hub/profile's cached pixels visible while the scoped
    // authenticated download below is resolving.
    setUri(null);
    setError(null);
    downloadAttachment(serverUrl, token, fileId, name, mime)
      .then(local => live && setUri(local))
      .catch(e => live && setError(describeAttachmentError(e)));
    return () => {
      live = false;
    };
  }, [fileId, name, mime, serverUrl, token, attempt]);

  if (error) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${name} 加载失败，点击重试`}
        style={compact ? styles.compactFailed : styles.failedThumb}
        onPress={() => {
          setError(null);
          setAttempt(value => value + 1);
        }}
      >
        <Text style={styles.failedIcon}>↻</Text>
        {compact ? null : <Text style={styles.failedTitle} numberOfLines={1}>{name}</Text>}
        <Text style={styles.failedHint} numberOfLines={compact ? 2 : undefined}>{compact ? '点击重试' : `${error} · 点击重试`}</Text>
      </Pressable>
    );
  }
  if (!uri) {
    return (
      <View style={[compact ? styles.compactThumb : styles.thumb, styles.loading]}>
        <ActivityIndicator size="small" color={colors.textMuted} />
      </View>
    );
  }
  return (
    <Pressable onPress={() => onPress(uri)} accessibilityLabel={`预览 ${name}`}>
      <Image
        source={{ uri }}
        style={compact ? styles.compactThumb : styles.thumb}
        resizeMode={compact ? 'cover' : 'contain'}
        resizeMethod={Platform.OS === 'android' ? 'resize' : undefined}
      />
    </Pressable>
  );
}

const makeStyles = () =>
  StyleSheet.create({
  thumb: {
    width: 180,
    height: 180,
    borderRadius: radius.thumb, overflow: 'hidden',
    marginTop: spacing.sm,
    backgroundColor: colors.inputBg,
  },
  loading: { alignItems: 'center', justifyContent: 'center' },
  compactThumb: { width: 84, height: 84, backgroundColor: colors.inputBg },
  compactFailed: { width: 84, height: 84, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.inputBg },
  failedThumb: {
    width: 180,
    height: 112,
    borderRadius: radius.thumb,
    marginTop: spacing.sm,
    padding: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.inputBg,
    borderColor: colors.border,
    borderWidth: 1,
  },
  failedIcon: { color: colors.failed, fontSize: 22, marginBottom: 4 },
  failedTitle: { color: colors.text, fontSize: 12, maxWidth: 156 },
  failedHint: { color: colors.failed, fontSize: 11, marginTop: 3 },
  fallback: { color: colors.accent, fontSize: 12, marginTop: spacing.xs },
  video: {
    width: 220,
    height: 150,
    borderRadius: radius.thumb, overflow: 'hidden',
    marginTop: spacing.sm,
    backgroundColor: colors.inputBg,
  },
  videoPlaceholder: {
    width: 220,
    minHeight: 78,
    borderRadius: radius.thumb,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: colors.inputBg,
    borderColor: colors.border,
    borderWidth: 1,
    justifyContent: 'center',
  },
  videoTitle: { color: colors.text, fontSize: 13, fontWeight: '600' },
  videoHint: { color: colors.textMuted, fontSize: 11, marginTop: 4 },
});

let styles = makeStyles();
onThemeChange(() => {
  styles = makeStyles();
});

/** 设备侧一次性清理：见 attach-download.ts 里 purgeLegacyAttachmentCacheWith
 *  的说明。App 启动时调用一次。 */
export const purgeLegacyAttachmentCache = () =>
  purgeLegacyAttachmentCacheWith(
    FileSystem as unknown as DownloadFs,
    FileSystem.cacheDirectory ?? '',
  );
