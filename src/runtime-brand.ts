// AI 运行时品牌识别与 LOGO 元数据（Antigravity / Claude / Codex / OpenCode / Grok）。
// 供节点详情页头胶囊及后续运行时选择场景复用；未知运行时返回 null，由调用方优雅回退纯文本。

export type RuntimeBrand = 'antigravity' | 'claude' | 'codex' | 'opencode' | 'grok';

export interface RuntimeBrandMeta {
  brand: RuntimeBrand;
  label: string;
  colorLight: string;
  colorDark: string;
}

const BRAND_META: Record<RuntimeBrand, RuntimeBrandMeta> = {
  antigravity: { brand: 'antigravity', label: 'Antigravity', colorLight: '#4285F4', colorDark: '#8AB4F8' },
  claude: { brand: 'claude', label: 'Claude', colorLight: '#D97757', colorDark: '#E08B6D' },
  codex: { brand: 'codex', label: 'Codex', colorLight: '#18181B', colorDark: '#F4F4F5' },
  opencode: { brand: 'opencode', label: 'OpenCode', colorLight: '#18181B', colorDark: '#F4F4F5' },
  grok: { brand: 'grok', label: 'Grok', colorLight: '#18181B', colorDark: '#F4F4F5' },
};

/** 将节点上报的运行时字符串归类为已知品牌；未识别时返回 null。 */
export function resolveRuntimeBrand(runtime?: string | null): RuntimeBrand | null {
  const raw = (runtime ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'antigravity' || raw.includes('antigravity') || raw === 'agy' || /^agy([-_\s]|$)/.test(raw)) return 'antigravity';
  if (raw === 'claude' || raw.includes('claude')) return 'claude';
  if (raw === 'codex' || raw.includes('codex')) return 'codex';
  if (raw === 'opencode' || raw.includes('opencode')) return 'opencode';
  if (raw === 'grok' || raw.includes('grok')) return 'grok';
  return null;
}

export function runtimeBrandMeta(brand: RuntimeBrand): RuntimeBrandMeta {
  return BRAND_META[brand];
}

/** 供无障碍标签与桌面悬停提示使用：在展示 LOGO 的同时完整保留底层运行时名称。 */
export function runtimeBrandTooltip(rawRuntime: string): string {
  const trimmed = rawRuntime.trim();
  const brand = resolveRuntimeBrand(trimmed);
  if (!brand) return trimmed;
  const label = BRAND_META[brand].label;
  if (!trimmed || trimmed.toLowerCase() === label.toLowerCase()) return label;
  return `${label} (${trimmed})`;
}
