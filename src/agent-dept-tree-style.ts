// 侧栏「分组 · 部门」组织架构树的纯视觉与层级决策模型。
// 纯逻辑，不 import react-native，供 AgentsScreen 渲染与单测直接校验。

export type DeptOnlineTone = 'full' | 'partial' | 'offline';

export type DeptRootIcon =
  | 'sparkles-outline'
  | 'pin-outline'
  | 'albums-outline'
  | 'layers-outline';

export type DeptCountParts = {
  /** 在线数文本（如 "16" / "0"）。 */
  online: string;
  /** 斜杠与总数（如 "/45"），在 UI 中降噪弱化显示。 */
  slashTotal: string;
};

/**
 * 部门在线状态语义分档：
 * - full: 全员在线（online > 0 && online >= total），突出活跃绿意；
 * - partial: 部分在线（online > 0 && online < total），清晰正色在线数 + 弱化总数；
 * - offline: 全离线（online <= 0），整体降噪弱化、不显示绿点。
 */
export function deptOnlineTone(online: number, total: number): DeptOnlineTone {
  if (online <= 0) return 'offline';
  if (total > 0 && online >= total) return 'full';
  return 'partial';
}

/**
 * 一级组织头部的克制图标语义（替代原先常驻突兀的实心蓝竖条）。
 * 只在 depth === 0 时展示，用于一眼区分一级大组与二/三级子部门。
 */
export function deptRootIcon(title: string): DeptRootIcon {
  if (title === '新消息') return 'sparkles-outline';
  if (title === '置顶') return 'pin-outline';
  if (title === '未归属') return 'albums-outline';
  return 'layers-outline';
}

/**
 * 将 groupCountLabel 产出的 "online/total" 拆成前后两段以便语义化分色。
 * 非部门视图（仅总数如 "5"）返回 null，保持原样单色渲染。
 */
export function splitOnlineCountText(text: string): DeptCountParts | null {
  const idx = text.indexOf('/');
  if (idx <= 0 || idx >= text.length - 1) return null;
  return {
    online: text.slice(0, idx),
    slashTotal: text.slice(idx),
  };
}

/**
 * 美化合并路径前缀（如 "其他 / SF / " → "其他 › SF › "），
 * 视觉上比硬斜杠更柔和，让末级部门名一眼跳出。
 */
export function formatDeptPrefix(prefix: string | null): string | null {
  if (!prefix) return null;
  return prefix.replace(/ \/ /g, ' › ');
}

/**
 * 子部门与组内 agent 行共用的一组树形引导线 x 坐标（px）。
 * 对齐各级父部门折叠箭头中心，depth=0 返回空数组，深层封顶 4 级防止窄栏挤压。
 */
export function deptGuideOffsets(opts: {
  depth: number;
  basePad: number;
  indentStep: number;
  chevronHalf?: number;
}): number[] {
  const d = Math.min(Math.max(0, Math.floor(opts.depth)), 4);
  if (d <= 0) return [];
  const half = opts.chevronHalf ?? 6;
  const xs: number[] = [];
  for (let level = 1; level <= d; level++) {
    xs.push(opts.basePad + (level - 1) * opts.indentStep + half);
  }
  return xs;
}

/**
 * 子部门标题的展示缩进层级（封顶 3 级，确保 260px 桌面窄侧栏下深层名称仍有呼吸空间）。
 */
export function clampedDeptDepth(depth: number): number {
  if (!Number.isFinite(depth) || depth <= 0) return 0;
  return Math.min(Math.floor(depth), 3);
}
