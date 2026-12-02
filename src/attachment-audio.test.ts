import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  activeAudioPlaybackId,
  audioMimeFor,
  clampAudioProgress,
  claimAudioPlayback,
  formatAudioTime,
  formatPlaybackRate,
  isPlayableAudio,
  nextPlaybackRate,
  releaseAudioPlayback,
  seekTargetSeconds,
  shouldRewindBeforePlay,
  stopAllAudioPlayback,
} from './attachment-audio-model';
import { mimeFromName } from './attach-download';
import { languagePreference, setLanguagePreference, t } from './i18n';
import { chatTranslations } from './i18n-chat';
import { runReplyAttachments } from './schedule-run-result';

// 1. Playable format recognition
for (const name of ['01_试听.mp3', 'voice.M4A', 'clip.wav', 'track.aac', 'master.flac', 'note.ogg', 'speech.opus']) {
  assert.equal(isPlayableAudio(name), true, `${name} should be playable inline`);
}
assert.equal(isPlayableAudio('unnamed', 'audio/mpeg'), true);
assert.equal(isPlayableAudio('unnamed', 'audio/mp4; codecs="mp4a.40.2"'), true);
assert.equal(isPlayableAudio('legacy.wma', 'audio/x-ms-wma'), false);
assert.equal(isPlayableAudio('legacy.aiff', 'audio/aiff'), false);
assert.equal(isPlayableAudio('video.mp4', 'video/mp4'), false);
assert.equal(isPlayableAudio('photo.jpg', 'image/jpeg'), false);
assert.equal(isPlayableAudio('deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'), false);

// 2. MIME resolution + EXT_MIME consistency
assert.equal(audioMimeFor('a.mp3'), 'audio/mpeg');
assert.equal(audioMimeFor('a.m4a'), 'audio/mp4');
assert.equal(audioMimeFor('a.wav'), 'audio/wav');
assert.equal(audioMimeFor('a.aac'), 'audio/aac');
assert.equal(audioMimeFor('a.flac'), 'audio/flac');
assert.equal(audioMimeFor('a.ogg'), 'audio/ogg');
assert.equal(audioMimeFor('a.opus'), 'audio/opus');
assert.equal(audioMimeFor('unknown', 'audio/ogg; codecs=opus'), 'audio/ogg');
assert.equal(mimeFromName('voice.aac'), 'audio/aac');
assert.equal(mimeFromName('master.flac'), 'audio/flac');
assert.equal(mimeFromName('voice.ogg'), 'audio/ogg');
assert.equal(mimeFromName('voice.opus'), 'audio/opus');

// 3. Time formatting & progress math
assert.equal(formatAudioTime(undefined), '0:00');
assert.equal(formatAudioTime(-5), '0:00');
assert.equal(formatAudioTime(NaN), '0:00');
assert.equal(formatAudioTime(0), '0:00');
assert.equal(formatAudioTime(9.8), '0:09');
assert.equal(formatAudioTime(65), '1:05');
assert.equal(formatAudioTime(3661), '1:01:01');
assert.equal(clampAudioProgress(5, 20), 0.25);
assert.equal(clampAudioProgress(30, 20), 1);
assert.equal(clampAudioProgress(-1, 20), 0);
assert.equal(clampAudioProgress(5, 0), 0);
assert.equal(seekTargetSeconds(0.5, 40), 20);
assert.equal(seekTargetSeconds(1.5, 40), 40);
assert.equal(seekTargetSeconds(-0.2, 40), 0);
assert.equal(shouldRewindBeforePlay(0, 20, false), false);
assert.equal(shouldRewindBeforePlay(19.9, 20, false), true);
assert.equal(shouldRewindBeforePlay(5, 20, true), true);

// 4. Playback speed cycling
assert.equal(nextPlaybackRate(1), 1.25);
assert.equal(nextPlaybackRate(1.25), 1.5);
assert.equal(nextPlaybackRate(1.5), 2);
assert.equal(nextPlaybackRate(2), 1);
assert.equal(formatPlaybackRate(1), '1×');
assert.equal(formatPlaybackRate(1.25), '1.25×');

// 5. Singleton playback bus: playing #2 immediately pauses #1; recording stops all
stopAllAudioPlayback();
let pausedA = 0;
let pausedB = 0;
claimAudioPlayback('audio-a', () => { pausedA++; });
assert.equal(activeAudioPlaybackId(), 'audio-a');
// Re-claiming same ID does not self-pause
claimAudioPlayback('audio-a', () => { pausedA++; });
assert.equal(pausedA, 0);
// Claiming audio-b pauses audio-a
claimAudioPlayback('audio-b', () => { pausedB++; });
assert.equal(pausedA, 1);
assert.equal(pausedB, 0);
assert.equal(activeAudioPlaybackId(), 'audio-b');
// Stale release of audio-a must not clear audio-b
releaseAudioPlayback('audio-a');
assert.equal(activeAudioPlaybackId(), 'audio-b');
// Global stop pauses audio-b and clears active id
stopAllAudioPlayback();
assert.equal(pausedB, 1);
assert.equal(activeAudioPlaybackId(), null);

// 6. ScheduleRunResult attachment view classifies MP3 as audio
const runAtts = runReplyAttachments({
  result: '',
  meta_json: JSON.stringify({
    reply_attachments: [
      { type: 'file', file_id: 'mp3file0001', name: '01_demo.mp3', mime: 'audio/mpeg', size: 123456 },
      { type: 'file', file_id: 'pdffile0002', name: 'doc.pdf', mime: 'application/pdf', size: 4096 },
    ],
  }),
}, 'https://hub.example');
assert.equal(runAtts[0].isAudio, true);
assert.equal(runAtts[0].isImage, false);
assert.equal(runAtts[0].isVideo, false);
assert.equal(runAtts[1].isAudio, false);

// 7. i18n zh/en parity
const prevLang = languagePreference();
try {
  const keys = [
    'chat.audio.play', 'chat.audio.pause', 'chat.audio.loading', 'chat.audio.tapToPlay',
    'chat.audio.playbackFailed', 'chat.audio.saveShare', 'chat.audio.download', 'chat.audio.speed', 'chat.audio.seek',
  ] as const;
  for (const lang of ['zh', 'en'] as const) {
    setLanguagePreference(lang);
    for (const k of keys) {
      assert.equal(t(k), chatTranslations[k][lang === 'zh' ? 0 : 1]);
      if (lang === 'en') assert.ok(!/[\u4e00-\u9fff]/.test(t(k)), `English ${k} must contain no Chinese`);
    }
  }
} finally {
  setLanguagePreference(prevLang);
}

// 8. Wiring invariants across all surfaces + iOS silent-switch audio mode + icon hygiene
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const chat = read('./ChatScreen.tsx');
const dm = read('./DmChatScreen.tsx');
const sched = read('./ScheduleRunResult.tsx');
const nativeAudio = read('./AuthedAudio.tsx');
const desktopAudio = read('./AttachmentAudioDesktop.tsx');
const audioCard = read('./AttachmentAudioCard.tsx');
// Execute the production pure formatter without loading the native UI runtime.
const cardAst = ts.createSourceFile('AttachmentAudioCard.tsx', audioCard, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const formatter = cardAst.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'measuredAudioName');
assert.ok(formatter, 'production filename formatter exists');
const formatterModule = { exports: {} as { measuredAudioName: (name: string, width: number, measure: (text: string) => number) => string } };
const formatterJs = ts.transpileModule(formatter.getText(cardAst), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
new Function('exports', formatterJs)(formatterModule.exports);
const fitName = formatterModule.exports.measuredAudioName;
const measure = (text: string) => Array.from(text).reduce((width, char) => width + (/[^\x00-\x7f]/.test(char) ? 14 : 7), 0);
assert.equal(fitName('试听.mp3', 200, measure), '试听.mp3', 'short name is untouched');
assert.equal(fitName('name.mp3', 0, measure), 'name.mp3', 'unmeasured title preserves original');
for (const name of ['seedaudio15_3_cinematic_dialogue.mp3', '中文很长的音频文件名称.mp3', '🎵🎧🎵🎧🎵🎧录音.mp3']) {
  const compact = fitName(name, 112, measure);
  assert.ok(compact.includes('…') && compact.endsWith('.mp3'), 'long title retains continuous extension');
  assert.ok(measure(compact) <= 112, 'measured result fits available width');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(compact), 'emoji surrogate pair is never split');
  assert.equal(fitName(name, 1000, measure), name, 'resizing restores full title');
}
assert.ok(!fitName('abcdefghijklmnopqrstuvwxyz', 70, measure).includes('.'), 'extensionless name gets no invented suffix');
const recorder = read('./useVoiceRecorder.ts');

assert.ok(chat.includes('a.isAudio && a.needsAuth && Platform.OS !== \'web\' ? (') && chat.includes('<AuthedAudio'));
assert.ok(chat.includes('a.isAudio && a.needsAuth && a.uri && Platform.OS === \'web\' ? (') && chat.includes('<AttachmentAudioDesktop'));
assert.ok(dm.includes('if (a.needsAuth && isPlayableAudio(a.name, a.mime))') && dm.includes('<AuthedAudio') && dm.includes('<AttachmentAudioDesktop'));
assert.ok(sched.includes('if (a.isAudio && Platform.OS !== \'web\')') && sched.includes('<AuthedAudio') && sched.includes('<AttachmentAudioDesktop'));
assert.ok(nativeAudio.includes('playsInSilentMode: true') && nativeAudio.includes('allowsRecording: false'), 'iOS silent switch & post-recording speaker routing must be configured');
assert.ok(nativeAudio.includes('runNativeDownload(') && nativeAudio.includes('prepareNativeShareUri(') && nativeAudio.includes('Sharing.shareAsync(shareUri'), 'native audio reuses shared download cache and stages human filename before Share/Save');
assert.ok(desktopAudio.includes('downloadAuthedBytes(appFetch, uri, token') && desktopAudio.includes('URL.revokeObjectURL'), 'desktop/web audio uses authed bytes + blob URL cleanup');
assert.ok(!audioCard.includes('@expo/vector-icons'), 'AttachmentAudioCard must import Ionicons from ./icons');
assert.ok(recorder.includes('stopAllAudioPlayback()'), 'voice recorder pauses inline audio playback on start');

const ionGlyphs = JSON.parse(readFileSync(new URL('../node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json', import.meta.url), 'utf8')) as Record<string, number>;
for (const icon of ['play', 'pause', 'musical-notes', 'download-outline', 'folder-open-outline', 'share-outline', 'ellipsis-horizontal']) {
  assert.equal(typeof ionGlyphs[icon], 'number', `Ionicons glyph ${icon} must exist`);
}

// 9. Real component render tests for detail, error styling, saved primary reveal button, and mobile share icon
const cardModule = { exports: {} as Record<string, any> };
const cardJs = ts.transpileModule(audioCard, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
const themeColors = {
  text: '#111111',
  textSecondary: '#555555',
  textMuted: '#777777',
  card: '#ffffff',
  border: '#dddddd',
  subtleFill: '#f3f3f3',
  accent: '#007aff',
  failed: '#d93025',
};
const flattenStyle = (style: any): Record<string, any> | undefined => {
  const flat = Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style;
  return flat && typeof flat === 'object' ? flat : undefined;
};
const stubTag = (tag: string) => ({ children, testID, style, accessibilityLabel, numberOfLines, ...rest }: any) => {
  const resolvedStyle = typeof style === 'function' ? style({ pressed: false }) : style;
  return React.createElement(tag, {
    'data-testid': testID,
    'aria-label': accessibilityLabel,
    'data-lines': numberOfLines !== undefined ? String(numberOfLines) : undefined,
    style: flattenStyle(resolvedStyle),
    'data-disabled': rest.disabled ? 'true' : undefined,
  }, children);
};
const rnStub = {
  ActivityIndicator: stubTag('span'),
  Platform: { OS: 'ios' },
  Pressable: stubTag('button'),
  StyleSheet: { create: (s: any) => s, hairlineWidth: 1 },
  View: stubTag('div'),
};
const cardRequire = (id: string) => {
  if (id === 'react') return React;
  if (id === 'react/jsx-runtime') {
    const makeEl = (type: any, props: any, key: any) => {
      const { children, ...rest } = props ?? {};
      const nextProps = key !== undefined ? { ...rest, key } : rest;
      return Array.isArray(children)
        ? React.createElement(type, nextProps, ...children)
        : children !== undefined
          ? React.createElement(type, nextProps, children)
          : React.createElement(type, nextProps);
    };
    return { jsx: makeEl, jsxs: makeEl, Fragment: React.Fragment };
  }
  if (id === 'react-native') return rnStub;
  if (id === './ui-text') return { Text: stubTag('span') };
  if (id === './icons') return {
    Ionicons: ({ name, color }: any) => React.createElement('i', { 'data-icon': name, 'data-color': color }),
  };
  if (id === './TaskSelectMenu') return {
    SelectMenu: ({ options, testID }: any) => React.createElement('div', {
      'data-testid': testID,
      'data-options': (options ?? []).map((o: any) => o.id).join(','),
    }),
  };
  if (id === './theme') return {
    colors: themeColors,
    onThemeChange: () => {},
    radius: { control: 10, pill: 999, inline: 6 },
    weight: { strong: '600' },
  };
  if (id === './attachment-audio-model') return { clampAudioProgress, formatAudioTime, formatPlaybackRate };
  if (id === './i18n-react') return { useTranslation: () => ({ t: (k: string) => k }) };
  if (id === './i18n-chat') return {};
  throw new Error(`Unexpected import in AttachmentAudioCard.tsx: ${id}`);
};
new Function('exports', 'module', 'require', cardJs)(cardModule.exports, cardModule, cardRequire);
const AttachmentAudioCard = cardModule.exports.default;
const selectAudioActions = cardModule.exports.selectAudioActions;

const noop = () => {};
const baseProps = {
  name: 'seedaudio15_3_cinematic_dialogue.mp3',
  playing: false,
  loading: false,
  loaded: true,
  currentTime: 12,
  duration: 64,
  playbackRate: 1,
  onTogglePlay: noop,
  onSeek: noop,
  onCycleRate: noop,
};

// 9a. detail renders inside card; detailError uses failed color
const detailHtml = renderToStaticMarkup(React.createElement(AttachmentAudioCard, {
  ...baseProps,
  detail: '已保存到 Downloads/seedaudio15_3_cinematic_dialogue.mp3',
}));
assert.ok(detailHtml.includes('data-testid="attachment-audio-detail"'), 'detail prop renders with testID');
assert.ok(detailHtml.includes('已保存到 Downloads/seedaudio15_3_cinematic_dialogue.mp3'), 'detail text appears in card');

const revealErrHtml = renderToStaticMarkup(React.createElement(AttachmentAudioCard, {
  ...baseProps,
  detail: '打开文件夹失败：权限不足',
  detailError: true,
}));
assert.ok(revealErrHtml.includes('data-testid="attachment-audio-detail-error"'), 'detailError renders error testID');
assert.ok(revealErrHtml.includes('打开文件夹失败：权限不足'), 'revealFailed detail text appears');
assert.ok(revealErrHtml.includes(themeColors.failed), 'detailError uses failed color');

// 9b. error prop renders attachment-audio-error in full-width bottom row (max 2 lines, failed color) while time slot shows —:—
const errHtml = renderToStaticMarkup(React.createElement(AttachmentAudioCard, {
  ...baseProps,
  error: '无法播放此音频，请下载后打开',
}));
assert.ok(/data-testid="attachment-audio-time"[^>]*>—:—<\/span>/.test(errHtml), 'time slot shows —:— during error');
assert.ok(errHtml.includes('data-testid="attachment-audio-error"'), 'error prop renders attachment-audio-error');
assert.ok(errHtml.includes('data-testid="attachment-audio-error" data-lines="2"'), 'error renders with up to 2 lines in detail row');
assert.ok(errHtml.includes('无法播放此音频，请下载后打开'), 'error text including next-step guidance appears untruncated');
assert.ok(errHtml.includes(themeColors.failed), 'error text uses failed color');

// 9b2. saved path middle ellipsis preserves .mp3 extension
const savedPathCompact = fitName('已保存到 Downloads/seedaudio15_3_cinematic_dialogue.mp3', 240, measure);
assert.ok(savedPathCompact.includes('…') && savedPathCompact.endsWith('.mp3'), 'saved path middle ellipsis retains file suffix');

// 9c. saved state promotes reveal to primary button (folder icon) and moves save-as to more menu
const savedActions = [
  { key: 'reveal', label: '在文件夹中显示', onPress: noop, testID: 'attachment-audio-reveal' },
  { key: 'save-as', label: '另存为', onPress: noop, testID: 'attachment-audio-save-as' },
];
const savedPicked = selectAudioActions(savedActions);
assert.equal(savedPicked.primary?.key, 'reveal', 'saved state primary action must be reveal');
assert.equal(savedPicked.primaryIcon, 'folder-open-outline', 'reveal uses folder icon');
assert.deepEqual(savedPicked.more.map((a: any) => a.key), ['save-as'], 'save-as moves into more menu');
const savedHtml = renderToStaticMarkup(React.createElement(AttachmentAudioCard, {
  ...baseProps,
  detail: '已保存到 Downloads/demo.mp3',
  actions: savedActions,
}));
assert.ok(savedHtml.includes('data-testid="attachment-audio-reveal"'), 'saved card renders reveal as primary button');
assert.ok(savedHtml.includes('data-icon="folder-open-outline"'), 'saved primary button uses folder icon');
assert.ok(savedHtml.includes('data-testid="attachment-audio-more-menu" data-options="save-as"'), 'save-as is in overflow menu');
assert.ok(!savedHtml.includes('data-icon="download-outline"'), 'saved primary button must not use download icon');

// 9d. mobile share action uses share icon (not download icon)
const shareHtml = renderToStaticMarkup(React.createElement(AttachmentAudioCard, {
  ...baseProps,
  actions: [{ key: 'share', label: '保存 / 分享', onPress: noop, testID: 'attachment-audio-save' }],
}));
assert.ok(shareHtml.includes('data-icon="share-outline"'), 'mobile share action uses share icon');
assert.ok(!shareHtml.includes('data-icon="download-outline"'), 'mobile share action must not use download icon');

// 9e. desktop unsaved download action uses download icon
const dlHtml = renderToStaticMarkup(React.createElement(AttachmentAudioCard, {
  ...baseProps,
  actions: [{ key: 'download', label: '下载', onPress: noop, testID: 'attachment-audio-save' }],
}));
assert.ok(dlHtml.includes('data-icon="download-outline"'), 'unsaved download action uses download icon');
assert.ok(desktopAudio.includes('detailError={!!note}'), 'AttachmentAudioDesktop marks reveal failure detail as error');

console.log('attachment audio: model, bus, i18n, render, and cross-platform wiring checks passed');
