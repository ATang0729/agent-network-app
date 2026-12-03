import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { glassCardSurface, glassContentCss } from './glass-content-css';

// 只取原子 class（r-…），丢掉 View 基础 class（css-…）和奇怪的名字；规则限定在桌面内容区里。
const css = glassContentCss(['css-g5y9jx', 'r-1w914xz', 'r-13awgt0', 'bad name', 'r-a;b']);
assert.equal(css, '[data-glass-content] .r-1w914xz:not([data-glass-opaque]){background-color:transparent !important}\n[data-glass-content] .r-13awgt0:not([data-glass-opaque]){background-color:transparent !important}');
assert.equal(glassContentCss([]), '');

// admin 2026-12-03 截图「右下角配色不对劲，怎么一片白」：
// 桌面大卡片（colors.card）在整窗暖角渐变上改用微透白/暗底，不再把右下角暖光盖成一块死白；
// 同时尊重 data-glass-opaque（悬浮提示、侧抽屉保持实底）且过滤掉与 bg 重复的 class。
assert.match(glassCardSurface('light'), /^rgba\(255,\s*255,\s*255,\s*0\.\d+\)$/);
assert.match(glassCardSurface('dark'), /^rgba\(24,\s*24,\s*27,\s*0\.\d+\)$/);
const withCard = glassContentCss(
  ['css-g5y9jx', 'r-bg001', 'r-bg001'],
  { classNames: ['css-g5y9jx', 'r-bg001', 'r-card1', 'bad class'], backgroundColor: glassCardSurface('light') },
);
assert.equal(
  withCard,
  `[data-glass-content] .r-bg001:not([data-glass-opaque]){background-color:transparent !important}\n[data-glass-content] .r-card1:not([data-glass-opaque]){background-color:${glassCardSurface('light')} !important}`,
);
// 非法背景色值被忽略，防注入。
assert.equal(
  glassContentCss(['r-bg001'], { classNames: ['r-card1'], backgroundColor: 'red;position:fixed' }),
  '[data-glass-content] .r-bg001:not([data-glass-opaque]){background-color:transparent !important}',
);

// 接线：桌面内容区用 GlassContent 包住（admin 2026-11-19「任务这边也就是一块白」）。
const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
assert.match(app, /<GlassContent style=\{desktopStyles\.content\}>[\s\S]*\{content\}<ShortcutToast text=\{shortcutToast\} \/>\s*<\/GlassContent>/);
const comp = readFileSync(new URL('./glass-content.tsx', import.meta.url), 'utf8');
assert.match(comp, /backgroundColor: colors\.bg/);
assert.match(comp, /backgroundColor: colors\.listBg/);
assert.match(comp, /backgroundColor: colors\.card/);
assert.match(comp, /glassCardSurface\(mode\)/);
assert.match(comp, /Platform\.OS !== 'web'/);
// 行内悬浮提示卡标 data-glass-opaque 保持实底，不透出底层文字。
const infoTip = readFileSync(new URL('./InfoTip.tsx', import.meta.url), 'utf8');
assert.match(infoTip, /glassOpaque:\s*'true'/);
console.log('glass-content: ok');
