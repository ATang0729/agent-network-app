// Quick collapse / expand button for the two-pane agent list (foldable / tablet wide layout).
// Placed in the chat / DM / daemon header left slot next to the avatar so users can toggle
// fullscreen conversation with one tap without confusing it with the phone back chevron.
import { Platform, Pressable } from 'react-native';
import * as Haptics from 'expo-haptics';
import Svg, { Line, Path, Rect } from 'react-native-svg';
import { colors, radius } from './theme';

export default function ListPaneToggleButton({
  collapsed,
  onPress,
  testID = 'toggle-list-pane',
}: {
  collapsed: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const stroke = collapsed ? colors.accent : colors.textSecondary;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={collapsed ? '展开列表栏' : '收起列表栏'}
      accessibilityState={{ expanded: !collapsed }}
      hitSlop={8}
      onPress={() => {
        if (Platform.OS === 'android' || Platform.OS === 'ios') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        onPress();
      }}
      {...({ dataSet: { collapsed: collapsed ? '1' : '0' } } as object)}
      style={({ pressed, hovered }: any) => [
        s.btn,
        {
          backgroundColor: pressed
            ? colors.rowActive
            : hovered
              ? colors.rowHover
              : collapsed
                ? colors.railActiveBg
                : 'transparent',
        },
      ]}
    >
      <Svg width={18} height={18} viewBox="0 0 18 18" fill="none">
        <Rect x={2} y={3} width={14} height={12} rx={2.5} stroke={stroke} strokeWidth={1.5} />
        <Line x1={6.5} y1={3.5} x2={6.5} y2={14.5} stroke={stroke} strokeWidth={1.4} />
        {collapsed ? (
          <Path d="M9.5 7L11.8 9L9.5 11" stroke={stroke} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
        ) : (
          <>
            <Rect x={2.75} y={3.75} width={3.25} height={10.5} rx={1.2} fill={stroke} fillOpacity={0.22} />
            <Path d="M11.6 7L9.3 9L11.6 11" stroke={stroke} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
          </>
        )}
      </Svg>
    </Pressable>
  );
}

const s = {
  btn: {
    width: 32,
    height: 32,
    borderRadius: radius.item,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
} as const;
