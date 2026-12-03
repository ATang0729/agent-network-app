// 纯函数（测试不引 react-native）。见 glass-content.tsx。

const ATOMIC_CLASS_RE = /^r-[A-Za-z0-9_-]+$/;
const SAFE_COLOR_RE = /^(?:transparent|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\))$/;

/**
 * 桌面内容区卡片在整窗暖角渐变（chat-glow-gradient.ts）上的微透底色：
 * 浅色 68% 白让右下角暖桃光晕柔和透出，不再被整块实底 #ffffff 切成死白 + 右侧一条孤立橙边，
 * 同时正文 / 次要 / 弱化文字在叠加暖光后的最浅/最暖处仍保持 ≥5:1（WCAG AA）；
 * 深色 80% 暗底同理，轻微透出暖光而不发灰。
 */
export function glassCardSurface(mode: 'light' | 'dark'): string {
  return mode === 'dark' ? 'rgba(24, 24, 27, 0.80)' : 'rgba(255, 255, 255, 0.68)';
}

/** 探针元素上的原子 class 里，以 r- 开头的那些就是这个背景色的规则（css- 开头的是 View 的基础样式）。 */
export function glassContentCss(
  classNames: readonly string[],
  card?: { classNames: readonly string[]; backgroundColor: string },
): string {
  const transparent = [...new Set(classNames.filter(c => ATOMIC_CLASS_RE.test(c)))];
  const transparentSet = new Set(transparent);
  const rules = transparent.map(
    c => `[data-glass-content] .${c}:not([data-glass-opaque]){background-color:transparent !important}`,
  );
  if (card && SAFE_COLOR_RE.test(card.backgroundColor)) {
    const cardOnly = [...new Set(card.classNames.filter(c => ATOMIC_CLASS_RE.test(c) && !transparentSet.has(c)))];
    for (const c of cardOnly) {
      rules.push(`[data-glass-content] .${c}:not([data-glass-opaque]){background-color:${card.backgroundColor} !important}`);
    }
  }
  return rules.join('\n');
}
