// 侧栏「分组 · 部门」组织架构树的纯视觉与层级决策模型。
// 纯逻辑，不 import react-native，供 AgentsScreen 渲染与单测直接校验。
import { PATH_SEP } from './agent-list-dept-tree';

export type DeptOnlineTone = 'full' | 'partial' | 'offline';

export type DeptCountParts = {
  /** 在线数文本（如 "4" / "16" / "0"）。 */
  online: string;
  /** 斜杠与总数（如 "/4" / "/45"），在 UI 中始终保持柔和灰字。 */
  slashTotal: string;
};

/**
 * 部门在线状态语义分档：
 * - full: 全员在线（online > 0 && online >= total），仅将分子提亮为正文色（不加绿点/绿字）；
 * - partial: 部分在线（online > 0 && online < total），统一克制灰字；
 * - offline: 全离线（online <= 0），整体灰字降噪弱化。
 */
export function deptOnlineTone(online: number, total: number): DeptOnlineTone {
  if (online <= 0) return 'offline';
  if (total > 0 && online >= total) return 'full';
  return 'partial';
}

/**
 * 将 groupCountLabel 产出的 "online/total" 拆成前后两段以便全员在线时仅提亮分子。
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
 * 树形级联折叠：父部门收起时，隐藏其下所有子孙部门，避免出现「父级显示 › 收起箭头、
 * 底下子部门却仍摊开可见」的箭头状态矛盾。仅在非搜索态的部门树视图下使用。
 */
export function filterCollapsedDeptDescendants<T extends { title: string; collapsed: boolean }>(
  sections: readonly T[],
): T[] {
  const foldedPrefixes: string[] = [];
  const out: T[] = [];
  for (const sec of sections) {
    if (foldedPrefixes.some(p => sec.title.startsWith(p))) continue;
    out.push(sec);
    if (sec.collapsed) foldedPrefixes.push(sec.title + PATH_SEP);
  }
  return out;
}

/**
 * 从折叠前完整 sections 聚合每组未读总数；若某父部门在部门树模式下被折叠，
 * 同时把被其隐藏的子孙部门未读数汇总到该父部门角标，避免折叠后遗漏未读提醒。
 */
export function aggregateSectionUnreads<T extends { title: string; data: readonly { alias: string }[] }>(
  sections: readonly T[],
  counts: Readonly<Record<string, number>>,
  opts?: { deptTreeView?: boolean; collapsed?: readonly string[]; searching?: boolean },
): Map<string, number> {
  const direct = new Map<string, number>();
  for (const sec of sections) {
    let sum = 0;
    for (const item of sec.data) sum += counts[item.alias] ?? 0;
    if (sum > 0) direct.set(sec.title, sum);
  }
  if (!opts?.deptTreeView || opts.searching || !opts.collapsed?.length) return direct;

  const foldedSet = new Set(opts.collapsed);
  const foldedRoots: string[] = [];
  const rolled = new Map<string, number>();
  for (const sec of sections) {
    const ancestor = foldedRoots.find(root => sec.title.startsWith(root + PATH_SEP));
    const n = direct.get(sec.title) ?? 0;
    if (ancestor) {
      if (n > 0) rolled.set(ancestor, (rolled.get(ancestor) ?? 0) + n);
      continue;
    }
    if (n > 0) rolled.set(sec.title, (rolled.get(sec.title) ?? 0) + n);
    if (foldedSet.has(sec.title)) foldedRoots.push(sec.title);
  }
  return rolled;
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
