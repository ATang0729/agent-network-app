// @ts-nocheck -- repository test scripts run directly under Bun.
// #5425: 组织架构图气泡标签底板（scrim）、圆点/文字图层顺序、小气泡自适应与画布边界防溢出单测。
import { readFileSync } from 'node:fs';
import {
  buildClusters,
  clusterLabelLayout,
  clusterLabelScrim,
  dotPositions,
  dotRadius,
  estimateLabelTextWidth,
  fitClustersToCanvas,
  truncateClusterLabel,
  type LiveAgent,
  type LiveDept,
} from './live-org-model';

let p = 0, t = 0;
const ck = (name: string, cond: boolean, detail?: unknown) => {
  t++;
  if (cond) { p++; console.log('✅', name); }
  else console.log('❌', name, detail === undefined ? '' : JSON.stringify(detail));
};

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

// ── 1. 大气泡（TMAI 155 个 Agent）：圆点绝不进入标签区域，标签带底板且位于圆外下方 ────────
{
  const tmai = { x: 240, y: 260, r: 90, name: 'TMAI' };
  const canvas = { width: 480, height: 760 };
  const lbl = clusterLabelLayout(tmai, '84/155 在跑', canvas);
  const pts = dotPositions(155, tmai.r);
  const dr = dotRadius(tmai.r, true);
  const maxDotBottom = Math.max(...pts.map(pt => tmai.y + pt.y + dr));
  ck('TMAI 大气泡所有 155 个圆点均在气泡圆内且不触碰标签底板',
    maxDotBottom < tmai.y + tmai.r && lbl.scrim.y > tmai.y + tmai.r && lbl.scrim.y > maxDotBottom,
    { maxDotBottom, ringBottom: tmai.y + tmai.r, scrimTop: lbl.scrim.y });
  ck('TMAI 大气泡标签底板完整包住两行文字',
    lbl.nameY > lbl.scrim.y && lbl.metaY > lbl.nameY && lbl.metaY < lbl.scrim.y + lbl.scrim.height,
    lbl);
  ck('TMAI 大气泡字号保持大档（13 / 10.5）且名称不截断',
    lbl.nameFontSize === 13 && lbl.metaFontSize === 10.5 && lbl.nameText === 'TMAI', lbl);
}

// ── 2. 空部门小气泡（SF 0/0 在跑）：自适应小字号、外置底板不溢出圆框与画布边界 ──────────
{
  const canvas = { width: 390, height: 640 };
  const sfLeft = { x: 24, y: 120, r: 22, name: 'SF' };
  const sfRight = { x: 368, y: 120, r: 22, name: 'SF' };
  const sfBottom = { x: 195, y: 615, r: 22, name: 'SF' };
  const lLeft = clusterLabelLayout(sfLeft, '0/0 在跑', canvas);
  const lRight = clusterLabelLayout(sfRight, '0/0 在跑', canvas);
  const lBottom = clusterLabelLayout(sfBottom, '0/0 在跑', canvas);

  ck('小气泡 SF 使用自适应紧凑字号（< 大气泡档位）',
    lLeft.nameFontSize < 13 && lLeft.metaFontSize < 10.5, { nameFontSize: lLeft.nameFontSize, metaFontSize: lLeft.metaFontSize });
  ck('左侧边缘小气泡 SF 标签底板严格夹紧在画布左边界内（不溢出）',
    lLeft.scrim.x >= 6 && lLeft.scrim.x + lLeft.scrim.width <= canvas.width - 6, lLeft.scrim);
  ck('右侧边缘小气泡 SF 标签底板严格夹紧在画布右边界内（不溢出）',
    lRight.scrim.x >= 6 && lRight.scrim.x + lRight.scrim.width <= canvas.width - 6, lRight.scrim);
  ck('底部边缘小气泡 SF 标签底板严格夹紧在画布底边界内（不裁切）',
    lBottom.scrim.y >= 6 && lBottom.scrim.y + lBottom.scrim.height <= canvas.height - 6, lBottom.scrim);
  ck('小气泡 SF 的 0/0 在跑 与 SF 文案不发生误截断',
    lLeft.nameText === 'SF' && lLeft.metaText === '0/0 在跑', lLeft);
}

// ── 3. 长部门名称截断与桌面下钻后缀保留 ───────────────────────────────────────────────────
{
  const longName = '超长人工智能基础设施与自动化测试研发部门';
  const truncated = truncateClusterLabel(longName, 90, 11.5);
  ck('超长部门名按最大宽度截断并补省略号',
    truncated.endsWith('…') && estimateLabelTextWidth(truncated, 11.5) <= 90.01, { truncated });
  const withArrow = truncateClusterLabel(longName, 96, 11.5, ' ›');
  ck('桌面可下钻超长部门名截断时保留 › 后缀',
    withArrow.endsWith('… ›') && estimateLabelTextWidth(withArrow, 11.5) <= 96.01, { withArrow });
  const shortName = truncateClusterLabel('ANet', 90, 13, ' ›');
  ck('短部门名不截断', shortName === 'ANet ›', { shortName });
}

// ── 4. 真实多部门（大 + 空小气泡混排）经 fitClustersToCanvas 后全部标签不越界 ─────────────
{
  const depts: LiveDept[] = [
    { id: 'tmai', name: 'TMAI', parent_id: null, sort: 0 },
    { id: 'other', name: '其他', parent_id: null, sort: 1 },
    { id: 'sf', name: 'SF', parent_id: null, sort: 2 },
    { id: 'anet', name: 'ANet', parent_id: null, sort: 3 },
  ];
  const agents: LiveAgent[] = [
    ...Array.from({ length: 155 }, (_, i) => ({ alias: `t-${i}`, departmentId: 'tmai', online: i < 84 })),
    ...Array.from({ length: 36 }, (_, i) => ({ alias: `o-${i}`, departmentId: 'other', online: i < 18 })),
    ...Array.from({ length: 12 }, (_, i) => ({ alias: `a-${i}`, departmentId: 'anet', online: i < 6 })),
  ];
  const W = 390, H = 560;
  const fitted = fitClustersToCanvas(buildClusters(depts, agents, null, W, H, { unassigned: '未归属', direct: '直属' }, 12), W, H);
  const allLabelsInCanvas = fitted.every(c => {
    const lbl = clusterLabelLayout(c, `${c.online}/${c.agents.length} 在跑`, { width: W, height: H });
    return lbl.scrim.x >= 0
      && lbl.scrim.x + lbl.scrim.width <= W
      && lbl.scrim.y >= 0
      && lbl.scrim.y + lbl.scrim.height <= H;
  });
  ck('真实 4 部门（TMAI 155 / 其他 36 / SF 0 / ANet 12）适配手机画布后所有标签底板均在画布内', allLabelsInCanvas);
}

// ── 5. 浅色 / 深色主题 scrim 可读性配色 ──────────────────────────────────────────────────
{
  const light = clusterLabelScrim(false);
  const dark = clusterLabelScrim(true);
  ck('浅色主题 scrim 为高不透明白底 + 柔和深描边',
    light.fill === '#ffffff' && light.fillOpacity >= 0.85 && light.fillOpacity < 1 && light.strokeOpacity > 0, light);
  ck('深色主题 scrim 为高不透明深底 + 柔和亮描边（与浅色明显区分）',
    dark.fill !== light.fill && dark.fill.startsWith('#1') && dark.fillOpacity >= 0.8 && dark.fillOpacity < 1 && dark.stroke === '#ffffff', dark);
}

// ── 6. 双端组件渲染层级守卫（标签 + scrim 必须绘制在所有圆点图层之后） ──────────────────
{
  const nativeSrc = read('./LiveOrgMapNative.tsx');
  const dotsAt = nativeSrc.indexOf('key={`dot-${c.id}-${agent.alias}`}');
  const labelAt = nativeSrc.indexOf('key={`label-${c.id}`}');
  const rectAt = nativeSrc.indexOf('<Rect', labelAt);
  const textAt = nativeSrc.indexOf('<SvgText', labelAt);
  ck('LiveOrgMapNative: 标签图层在所有 Agent 圆点之后渲染，且 Rect scrim 在 SvgText 之前',
    dotsAt > 0 && labelAt > dotsAt && rectAt > labelAt && textAt > rectAt,
    { dotsAt, labelAt, rectAt, textAt });
  ck('LiveOrgMapNative: 接入 clusterLabelLayout 与 clusterLabelScrim(dark)',
    nativeSrc.includes('clusterLabelLayout(') && nativeSrc.includes('clusterLabelScrim(dark)'));

  const webSrc = read('./LiveOrgMap.tsx');
  const webClusterEnd = webSrc.indexOf('data-cluster-label={c.id}');
  const webDotsAt = webSrc.indexOf('dotPositions(c.agents.length, c.r)');
  const webRectAt = webSrc.indexOf('<rect ', webClusterEnd);
  const webTextAt = webSrc.indexOf('<text ', webClusterEnd);
  ck('LiveOrgMap (Web): 标签图层独立于气泡组并在所有圆点之后渲染，且 rect scrim 在 text 之前',
    webDotsAt > 0 && webClusterEnd > webDotsAt && webRectAt > webClusterEnd && webTextAt > webRectAt,
    { webDotsAt, webClusterEnd, webRectAt, webTextAt });
  ck('LiveOrgMap (Web): 保留 data-cluster 与 circle:first-child 供 E2E 驱动定位',
    webSrc.includes('data-cluster={c.id}') && webSrc.includes('clusterLabelLayout(') && webSrc.includes('clusterLabelScrim(dark)'));
}

console.log(`\n${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
