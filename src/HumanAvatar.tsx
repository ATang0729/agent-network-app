import { memo, useCallback, useState } from 'react';
import { Image, Platform, View } from 'react-native';
import { Text } from './ui-text';
import type { Human } from './human-dm';
import { humanAvatarPlan } from './human-avatar';
import { sourceForFile } from './lib/avatars';
import { avatarRadius, colors } from './theme';
import { ds } from './ui-scale';
import UserAvatarImage from './UserAvatarImage';

type HumanAvatarProps = {
  hubUrl: string; token?: string; person: Human; size?: number; fixedSize?: boolean; testID?: string;
};

const sameHumanAvatarProps = (prev: HumanAvatarProps, next: HumanAvatarProps): boolean =>
  prev.hubUrl === next.hubUrl
  && prev.token === next.token
  && prev.size === next.size
  && prev.fixedSize === next.fixedSize
  && prev.testID === next.testID
  && prev.person.user_id === next.person.user_id
  && prev.person.avatar_url === next.person.avatar_url
  && prev.person.display_name === next.person.display_name
  && prev.person.username === next.person.username;

const HumanAvatar = memo(function HumanAvatar({ hubUrl, token, person, size = 32, fixedSize = false, testID }: HumanAvatarProps) {
  const plan = humanAvatarPlan(person.user_id, person.avatar_url);
  // Remount image/error state on identity or URL changes: a late error from the
  // previous Hub/user/image must not hide the newly selected person's image.
  return <Picture key={JSON.stringify([hubUrl, token, person.user_id, plan])} plan={plan} hubUrl={hubUrl} token={token}
    name={person.display_name || person.username} size={fixedSize ? size : ds(size)} testID={testID} />;
}, sameHumanAvatarProps);

export default HumanAvatar;

function Picture({ plan, name, size, testID, hubUrl, token }: {
  plan: ReturnType<typeof humanAvatarPlan>; name: string; size: number; testID?: string; hubUrl: string; token?: string;
}) {
  const [failed, setFailed] = useState(false);
  const handleError = useCallback(() => setFailed(true), []);
  const source = plan && ('file' in plan ? sourceForFile(plan.file) : plan);
  // Android Fresco logs `WrappingUtils: Don't know how to round that drawable:
  // ReactImageDownloadListener$EmptyDrawable` when `<Image>` sets borderRadius;
  // the outer View already clips with borderRadius + overflow:'hidden' (#5420).
  const imgStyle = {
    position: 'absolute' as const,
    width: size,
    height: size,
    ...(Platform.OS === 'android' ? null : { borderRadius: avatarRadius(size) }),
  };
  const fadeDuration = Platform.OS === 'android' ? 0 : undefined;
  const resizeMethod = Platform.OS === 'android' ? 'resize' as const : undefined;
  return <View testID={testID} style={{ width: size, height: size, borderRadius: avatarRadius(size),
    overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.rowHover }}>
    <Text fixedSize style={{ color: colors.text, fontSize: Math.max(10, Math.round(size * 0.42)) }}>
      {Array.from(name.trim())[0]?.toUpperCase() || '·'}
    </Text>
    {source && !failed && plan && 'uri' in plan ? <UserAvatarImage value={plan.uri} hubUrl={hubUrl} token={token}
      testID={testID ? `${testID}-image` : undefined} onError={handleError} fadeDuration={fadeDuration} resizeMethod={resizeMethod}
      style={imgStyle} /> : source && !failed ? <Image testID={testID ? `${testID}-image` : undefined} source={source}
      onError={handleError} fadeDuration={fadeDuration} resizeMethod={resizeMethod} style={imgStyle} /> : null}
  </View>;
}
