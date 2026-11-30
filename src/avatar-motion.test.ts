// admin 2026-11-17「类似于 Grok Bot 的头像动效」—— 头像外圈表达状态：在干活转圈、卡住 / 出错呼吸闪、空闲不动。
import { readFileSync } from 'node:fs';
import {
  AVATAR_PULSE_MS,
  AVATAR_RING_GAP,
  AVATAR_RING_STROKE,
  AVATAR_SPIN_MS,
  AVATAR_TICK_MS,
  avatarMotion,
  avatarRingBox,
  avatarRingFrame,
  isAliasInViewport,
  sameAliasSet,
  shouldAnimateAvatarRing,
} from './avatar-motion';

let pass = 0;
const fails: string[] = [];
const ck = (name: string, ok: boolean) => { if (ok) pass += 1; else fails.push(name); };
const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');

ck('working spins in the running colour', JSON.stringify(avatarMotion('working')) === JSON.stringify({ motion: 'working', tone: 'running' }));
ck('running is the same as working', avatarMotion('running').motion === 'working');
ck('blocked asks for attention in amber', JSON.stringify(avatarMotion('blocked')) === JSON.stringify({ motion: 'attention', tone: 'blocked' }));
ck('error / failed ask for attention in red', avatarMotion('error').tone === 'failed' && avatarMotion('failed').motion === 'attention');
ck('idle does not move (a list of idle agents stays still)', avatarMotion('idle').motion === 'none' && avatarMotion('idle').tone === null);
ck('offline / unknown / empty do not move', ['offline', '', null, undefined, 'something-new'].every(s => avatarMotion(s as any).motion === 'none'));
ck('chat 「正在处理」 before the Hub flips to working already spins', avatarMotion('idle', true).motion === 'working');
ck('but an offline agent never spins just because a message is pending', avatarMotion('offline', true).motion === 'none');
ck('blocked wins over local processing', avatarMotion('blocked', true).motion === 'attention');
ck('ring box sits outside the avatar on both sides', avatarRingBox(34) === 34 + 2 * (AVATAR_RING_GAP + AVATAR_RING_STROKE));

// #5420: pure low-rate ticker + viewport/background gating model
ck('mobile ticker rate stays <= 30 fps (1000 / AVATAR_TICK_MS <= 30)', AVATAR_TICK_MS >= 34 && 1000 / AVATAR_TICK_MS <= 30);
ck('shouldAnimateAvatarRing runs only when active, foreground, motion!=none, and not reduceMotion',
  shouldAnimateAvatarRing('working', { active: true, appActive: true, reduceMotion: false }) === true
  && shouldAnimateAvatarRing('attention', { active: true, appActive: true, reduceMotion: false }) === true
  && shouldAnimateAvatarRing('none', { active: true, appActive: true, reduceMotion: false }) === false
  && shouldAnimateAvatarRing('working', { active: false, appActive: true, reduceMotion: false }) === false
  && shouldAnimateAvatarRing('working', { active: true, appActive: false, reduceMotion: false }) === false
  && shouldAnimateAvatarRing('working', { active: true, appActive: true, reduceMotion: true }) === false);
ck('avatarRingFrame stays bounded for working [0,1) and attention [0.25,1]',
  avatarRingFrame('working', 0) === 0
  && Math.abs(avatarRingFrame('working', AVATAR_SPIN_MS / 2) - 0.5) < 1e-9
  && avatarRingFrame('working', -100) === 0
  && Math.abs(avatarRingFrame('attention', 0) - 1) < 1e-9
  && Math.abs(avatarRingFrame('attention', AVATAR_PULSE_MS / 2) - 0.25) < 1e-9
  && Math.abs(avatarRingFrame('attention', AVATAR_PULSE_MS) - 1) < 1e-9);
ck('isAliasInViewport pauses off-screen rows and collapsed panes while keeping initial mount visible',
  isAliasInViewport('a', null, true) === true
  && isAliasInViewport('a', null, false) === false
  && isAliasInViewport('a', new Set(['a', 'b']), true) === true
  && isAliasInViewport('c', new Set(['a', 'b']), true) === false
  && isAliasInViewport('a', new Set(['a', 'b']), false) === false);
ck('sameAliasSet detects unchanged viewable sets to skip scroll re-renders',
  sameAliasSet(null, new Set(['a'])) === false
  && sameAliasSet(new Set(['a', 'b']), new Set(['b', 'a'])) === true
  && sameAliasSet(new Set(['a', 'b']), new Set(['a', 'c'])) === false
  && sameAliasSet(new Set(['a']), new Set(['a', 'b'])) === false);

const ring = read('./AvatarStatusRing.tsx');
ck('ring is absolutely positioned and ignores touches (layout and taps unchanged)', ring.includes("position: 'absolute' as const") && ring.includes('pointerEvents="none"'));
ck('ring honours the system reduce-motion setting', ring.includes('AccessibilityInfo.isReduceMotionEnabled()') && /reduce \|\| motion === 'none'/.test(ring));
ck('animations use the native driver off web', ring.includes("const NATIVE_DRIVER = Platform.OS !== 'web';") && (ring.match(/useNativeDriver: NATIVE_DRIVER/g) ?? []).length === 3);
ck('looping animations never hold InteractionManager (list batching / older-page loading)', (ring.match(/isInteraction: false }/g) ?? []).length === 3);
ck('no ring and no wrapper when nothing to show', ring.includes("if (motion === 'none' || !tone) return <>{children}</>;"));
ck('ring colours come from theme tokens', ring.includes('colors[tone]') && !/#[0-9a-fA-F]{6}/.test(ring));
ck('ring shares module-level AppState + AccessibilityInfo stores (no per-row listener fanout)',
  ring.includes('useSyncExternalStore(subscribeAppActive')
  && ring.includes('useSyncExternalStore(subscribeReduceMotion')
  && ring.includes('const StatusRingOverlay = memo(function StatusRingOverlay'));
ck('ring fast-paths idle/offline rows before allocating Animated.Value',
  ring.indexOf("if (motion === 'none' || !tone) return <>{children}</>;") > ring.indexOf('export default function AvatarStatusRing'));
ck('ring stops animations immediately on cleanup / viewport exit / background',
  (ring.match(/spin\.stopAnimation\(\);\s*pulse\.stopAnimation\(\);/g) ?? []).length >= 3
  && ring.includes('importantForAccessibility="no"')
  && ring.includes('accessibilityElementsHidden'));

const agents = read('./AgentsScreen.tsx');
ck('both agent list layouts wrap the avatar in the ring', (agents.match(/<AvatarStatusRing status=\{item\.status\}/g) ?? []).length === 2);
ck('AgentsScreen gates both rings by viewport visibility and collapsed container layout',
  (agents.match(/<AvatarStatusRing status=\{item\.status\} active=\{isRingActive\(item\.alias\)\}/g) ?? []).length === 2
  && agents.includes('viewabilityConfig={viewabilityConfig}')
  && agents.includes('onViewableItemsChanged={onViewableItemsChanged}')
  && agents.includes('onLayout={onListContainerLayout}'));
const chat = read('./ChatScreen.tsx');
ck('chat header avatar shows the ring with local processing', chat.includes('<AvatarStatusRing status={sessionStatus} processing={processing} size={ds(32)} testID="chat-header-ring">'));

// #5420 (BUG-09 second half): avoid Android Fresco EmptyDrawable rounding spam on poll re-renders.
const aliasAvatar = read('./AliasAvatar.tsx');
const avatarsLib = read('./lib/avatars.ts');
const humanAvatar = read('./HumanAvatar.tsx');
const userAvatarImage = read('./UserAvatarImage.tsx');
ck('AliasAvatar is wrapped in React.memo to skip redundant poll re-renders', /const AliasAvatar = memo\(function AliasAvatar/.test(aliasAvatar));
ck('AliasAvatar omits leaf Image borderRadius on Android (parent View clips with overflow:hidden)', aliasAvatar.includes("Platform.OS === 'android' ? null : { borderRadius: avatarRadius(size) }"));
ck('AliasAvatar disables Android Fresco fadeDuration to avoid EmptyDrawable crossfade', aliasAvatar.includes("fadeDuration={Platform.OS === 'android' ? 0 : undefined}"));
ck('getAvatarSource caches remote { uri } objects for referential stability', avatarsLib.includes('REMOTE_SOURCE_CACHE') && avatarsLib.includes('remoteSourceFor('));
ck('HumanAvatar is memoized by identity/URL and omits Android leaf Image borderRadius',
  /const HumanAvatar = memo\(function HumanAvatar/.test(humanAvatar)
  && humanAvatar.includes('sameHumanAvatarProps')
  && humanAvatar.includes("Platform.OS === 'android' ? null : { borderRadius: avatarRadius(size) }")
  && humanAvatar.includes("fadeDuration = Platform.OS === 'android' ? 0 : undefined"));
ck('UserAvatarImage is memoized with referentially stable { uri } sources',
  /const UserAvatarImage = memo\(function UserAvatarImage/.test(userAvatarImage)
  && userAvatarImage.includes('useMemo(() => (localUri ? { uri: localUri } : null), [localUri])')
  && userAvatarImage.includes('useMemo(() => ({ uri: value }), [value])'));

console.log(`avatar-motion: ${pass}/${pass + fails.length}`);
if (fails.length) { console.error('FAILED:', fails.join(' | ')); process.exit(1); }
