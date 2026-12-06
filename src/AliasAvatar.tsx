import { memo, useCallback, useEffect, useState } from 'react';
import { Image, Platform, View } from 'react-native';
import { Text } from './ui-text';

import { getAvatarSource, useAvatarsVersion } from './lib/avatars';
import { ds } from './ui-scale';
import { avatarRadius } from './theme';

// Port of the dashboard's AliasAvatar (same hash, same palette): the
// same alias renders the same color on web and mobile (#220 round 27,
// Vincent tg 734 参考 Web 端设计).
//
// 2026-07-31 (issue #8, Vincent 07-31 「安卓和苹果App都更新一下头像」):
// dashboard now shows a real illustration for every alias (R47-R49
// avatar-illustration pool, preview.35). This file was pure hash-palette
// + letter-initial before. Now:
//   1. Try to resolve the alias to a bundled illustration via
//      lib/avatars.ts (djb2 pool pick, byte-matches dashboard).
//   2. While the image loads, show the letter pill so the layout doesn't
//      flash a blank circle.
//   3. On image error, fall back to the letter pill silently — matches
//      the dashboard's "silent fallback to the pill on error" contract.
//   4. When getAvatarSource returns null (empty alias, or in the future
//      when the pool is empty), always use the letter pill.
//
// HARD requirements (lead 8323008a, do NOT change without lead sign):
//   - aliasAvatarColors hash MUST stay h*31 (color palette; used ONLY for
//     the letter-pill fallback). Vincent required web+mobile letter-pill
//     colors align, and any drift here breaks that (round 27 baseline).
//   - Pool selection lives in lib/avatars.ts and uses djb2 — DIFFERENT hash
//     from aliasAvatarColors. Do not merge them; that would re-shuffle
//     every avatar assignment (which is the mistake Vincent explicitly
//     asked NOT to make).
//   - Circle mask on RN: borderRadius on both the outer View AND the Image,
//     plus overflow:'hidden' on the View, so the image is clipped even
//     when it renders at an unexpected aspect ratio. RN <Image> does not
//     inherit borderRadius clipping the way <img> in a rounded div does.

const AVATAR_HUES = [180, 200, 220, 270, 300, 330, 30, 90];

export const aliasAvatarColors = (alias: string) => {
  // djb2-ish rolling hash. `>>> 0` coerces to an unsigned 32-bit int each
  // step so h stays a non-negative integer — otherwise overflow could make
  // h negative and `h % length` below would yield a negative index.
  let h = 0;
  for (let i = 0; i < alias.length; i++) h = (h * 31 + alias.charCodeAt(i)) >>> 0;
  const hue = AVATAR_HUES[h % AVATAR_HUES.length];
  return {
    bg: `hsl(${hue}, 55%, 22%)`,
    ring: `hsl(${hue}, 60%, 45%)`,
    text: `hsl(${hue}, 80%, 78%)`,
  };
};

// First letter/digit for the avatar — \p{L}\p{N} + /u skips leading
// emoji/punctuation (so "🚀通信" → "通"). Wrapped in try/catch because
// Unicode property escapes throw on older JS engines (some Hermes/JSC
// builds); there we fall back to the raw first char rather than crash.
export const aliasInitial = (alias?: string): string => {
  if (!alias) return '·';
  try {
    const ch = alias.trim().match(/[\p{L}\p{N}]/u)?.[0] || alias.trim()[0] || '·';
    return ch.toUpperCase();
  } catch {
    return (alias.trim()[0] || '·').toUpperCase();
  }
};

const AliasAvatar = memo(function AliasAvatar({ alias, size: baseSize = 32, fixedSize = false, borderless = false }: { alias: string; size?: number; fixedSize?: boolean; borderless?: boolean }) {
  // 界面密度 (src/ui-scale.ts): every avatar scales here, so callers keep passing the design size.
  // A container sized to the avatar must use ds() on the same number — or pass an already resolved
  // size with `fixedSize` (the agent list rows: agentRowGeometry has its own 更紧凑 table).
  const size = fixedSize ? baseSize : ds(baseSize);
  const c = aliasAvatarColors(alias);
  // Subscribe to hub-avatar hydration so a cross-device avatar change (or its
  // arrival after the first paint) re-resolves this avatar. Re-render on bump.
  const version = useAvatarsVersion();
  const source = getAvatarSource(alias);
  const [errored, setErrored] = useState(false);
  const handleError = useCallback(() => setErrored(true), []);
  // A new alias, or a hub hydration that swaps the source, must clear a prior
  // image error so we retry the (possibly now-valid) illustration.
  useEffect(() => { setErrored(false); }, [alias, version]);
  const showImage = source !== null && !errored;

  // Letter pill — always rendered as the base layer. When an illustration
  // is available it sits on top; if it errors we just drop it and the pill
  // shows through. This avoids a "blank circle then image" flash: even if
  // loading is slow, the pill is visible from the first frame.
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: avatarRadius(size),
        backgroundColor: c.bg,
        borderColor: borderless ? 'transparent' : c.ring,
        borderWidth: borderless ? 0 : 1,
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
      }}
    >
      <Text fixedSize style={{ color: c.text, fontSize: Math.max(10, Math.round(size * 0.42)), fontWeight: '600' }}>
        {aliasInitial(alias)}
      </Text>
      {showImage ? (
        <Image
          source={source!}
          onError={handleError}
          fadeDuration={Platform.OS === 'android' ? 0 : undefined}
          resizeMethod={Platform.OS === 'android' ? 'resize' : undefined}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: size,
            height: size,
            // Android Fresco logs `WrappingUtils: Don't know how to round that drawable:
            // ReactImageDownloadListener$EmptyDrawable` on every load/rebind when `<Image>`
            // sets borderRadius; the outer View already clips with borderRadius + overflow:'hidden' (#5420).
            ...(Platform.OS === 'android' ? null : { borderRadius: avatarRadius(size) }),
          }}
        />
      ) : null}
    </View>
  );
});

export default AliasAvatar;
