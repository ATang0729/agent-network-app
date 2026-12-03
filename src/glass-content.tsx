// admin 2026-11-19「任务这边也就是一块白」：整窗渐变只在聊天和列表里透出来，定时任务 / 任务 / 设置 / Hub / 日志 /
// 节点详情 / 组织这些页的根容器各自铺了一层 colors.bg，渐变被盖成一整块灰白。
// admin 2026-12-03「右下角配色不对劲，怎么一片白」：节点详情→权限等宽卡片铺满右下角实底 #ffffff，
// 把右下角暖桃光晕整块挡死，只在卡片右侧留出一条 30px 孤立橙边。
//
// 不去几十个文件里一个个改样式：RN-web 把每个样式值编成一个原子 class（同一个颜色同一个 class），
// 这里放隐藏探针读出 colors.bg / colors.listBg / colors.card 对应的 class，在桌面内容区里：
//   - colors.bg / colors.listBg → transparent（透出整窗渐变）
//   - colors.card → glassCardSurface(mode)（微透白/暗底，与暖光融合且保持 AA 对比度）
// 弹层（Modal 走 portal，不在内容区里）和标了 data-glass-opaque 的浮层（抽屉、悬浮提示）保持实底。
// 主题一换重新探一次；只在 web（桌面 Tauri / 网页）生效，手机原生不渲染探针。
import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { colors, themeMode } from './theme';

const STYLE_ID = 'anet-glass-content';

export { glassCardSurface, glassContentCss } from './glass-content-css';
import { glassCardSurface, glassContentCss } from './glass-content-css';

export default function GlassContent({ children, style, testID }: { children: ReactNode; style?: StyleProp<ViewStyle>; testID?: string }) {
  const probeRef = useRef<View>(null);
  const listProbeRef = useRef<View>(null);
  const cardProbeRef = useRef<View>(null);
  const mode = themeMode();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const probe = useMemo(() => StyleSheet.create({ bg: { backgroundColor: colors.bg } }).bg, [mode]);
  // 列表栏（定时任务左列等）用的是 colors.listBg，同样让出来。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const listProbe = useMemo(() => StyleSheet.create({ bg: { backgroundColor: colors.listBg } }).bg, [mode]);
  // 卡片（节点详情、设置、权限等）用微透底与整窗暖光融合，不盖成一大块死白。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const cardProbe = useMemo(() => StyleSheet.create({ bg: { backgroundColor: colors.card } }).bg, [mode]);
  useLayoutEffect(() => {
    if (Platform.OS !== 'web') return;
    const el = probeRef.current as unknown as HTMLElement | null;
    const listEl = listProbeRef.current as unknown as HTMLElement | null;
    const cardEl = cardProbeRef.current as unknown as HTMLElement | null;
    const doc = (globalThis as { document?: Document }).document;
    if (!el || !doc || !el.classList) return;
    let tag = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
    if (!tag) { tag = doc.createElement('style'); tag.id = STYLE_ID; doc.head.appendChild(tag); }
    tag.textContent = glassContentCss(
      [...Array.from(el.classList), ...(listEl?.classList ? Array.from(listEl.classList) : [])],
      cardEl?.classList ? { classNames: Array.from(cardEl.classList), backgroundColor: glassCardSurface(mode) } : undefined,
    );
  }, [probe, listProbe, cardProbe, mode]);
  return (
    <View style={style} testID={testID} {...({ dataSet: { glassContent: '' } } as object)}>
      {Platform.OS === 'web' ? (
        <View style={HIDE} pointerEvents="none" aria-hidden>
          <View ref={probeRef} style={probe} />
          <View ref={listProbeRef} style={listProbe} />
          <View ref={cardProbeRef} style={cardProbe} />
        </View>
      ) : null}
      {children}
    </View>
  );
}

// 不用模块级 StyleSheet.create：这里没有主题色，但 theme-restyle-coverage 按文件判断，写成普通对象最直接。
const HIDE: ViewStyle = { position: 'absolute', width: 0, height: 0, overflow: 'hidden', opacity: 0 };
