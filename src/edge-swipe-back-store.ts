// #5969 iOS 左边缘右滑返回的浮层阻断与二级子页接管栈。
// - 浮层阻断（Modal / ImageViewer / ChatInfoPanel / 搜索态 / 加号面板 / 设置弹窗）：引用计数 > 0 时禁用左滑，防止穿透误退底层会话；
// - 子页接管（SettingsScreen 手机子页、ScheduledTasksScreen 窄屏详情、NodeDetailScreen 未保存草稿守卫）：LIFO 栈，优先于 App.tsx 路由返回。
import type { ReactNode } from 'react';
import { useEffect, useRef } from 'react';

export type EdgeSwipeOverrideEntry = {
  readonly id: number;
  readonly onBack: () => void;
  readonly animate: boolean;
  readonly renderUnderlay?: () => ReactNode;
};

let nextToken = 1;
const blocks = new Set<number>();
const overrides: EdgeSwipeOverrideEntry[] = [];
const listeners = new Set<() => void>();

export type EdgeSwipeOverlaySnapshot = {
  readonly blocked: boolean;
  readonly override: EdgeSwipeOverrideEntry | null;
};

let snapshot: EdgeSwipeOverlaySnapshot = { blocked: false, override: null };

function emit(): void {
  const nextBlocked = blocks.size > 0;
  const nextOverride = overrides.length > 0 ? overrides[overrides.length - 1] : null;
  if (snapshot.blocked === nextBlocked && snapshot.override === nextOverride) return;
  snapshot = { blocked: nextBlocked, override: nextOverride };
  for (const fn of listeners) fn();
}

export function getEdgeSwipeOverlaySnapshot(): EdgeSwipeOverlaySnapshot {
  return snapshot;
}

export function subscribeEdgeSwipeOverlay(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function registerEdgeSwipeBlock(): () => void {
  const id = nextToken++;
  blocks.add(id);
  emit();
  return () => {
    if (blocks.delete(id)) emit();
  };
}

export function registerEdgeSwipeOverride(
  onBack: () => void,
  opts?: { animate?: boolean; renderUnderlay?: () => ReactNode },
): () => void {
  const id = nextToken++;
  overrides.push({
    id,
    onBack,
    animate: opts?.animate !== false,
    renderUnderlay: opts?.renderUnderlay,
  });
  emit();
  return () => {
    const idx = overrides.findIndex(e => e.id === id);
    if (idx >= 0) {
      overrides.splice(idx, 1);
      emit();
    }
  };
}

/** 浮层/搜索态/弹窗打开时调用，防止左边缘右滑穿透误退底层页面。 */
export function useEdgeSwipeBackBlock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return registerEdgeSwipeBlock();
  }, [active]);
}

/** 内部二级子页或未保存守卫启用时接管左边缘右滑返回（LIFO）。 */
export function useEdgeSwipeBackOverride(
  active: boolean,
  onBack: () => void,
  opts?: { animate?: boolean; renderUnderlay?: () => ReactNode },
): void {
  const ref = useRef(onBack);
  ref.current = onBack;
  const underlayRef = useRef(opts?.renderUnderlay);
  underlayRef.current = opts?.renderUnderlay;
  const animate = opts?.animate !== false;
  const hasUnderlay = Boolean(opts?.renderUnderlay);
  useEffect(() => {
    if (!active) return;
    return registerEdgeSwipeOverride(() => ref.current(), {
      animate,
      renderUnderlay: hasUnderlay ? () => underlayRef.current?.() ?? null : undefined,
    });
  }, [active, animate, hasUnderlay]);
}

/** 测试用：清空全部阻断与接管状态。 */
export function __resetEdgeSwipeStoreForTest(): void {
  blocks.clear();
  overrides.length = 0;
  emit();
}
