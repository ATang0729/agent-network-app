/** Hub vault API keys, NOT Hub login or node identity tokens. Values are write-only. */
export function hubTokenInput(key: string, value: string) {
  const name = key.trim();
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(name) && value.length > 0 && value.length <= 16384
    ? { key: name, value } : null;
}
export function parseHubTokenNames(value: unknown): string[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.ok !== true || Object.keys(row).some(k => !['ok', 'keys'].includes(k))
    || !Array.isArray(row.keys) || !row.keys.every(k => typeof k === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(k))
    || new Set(row.keys).size !== row.keys.length) return null;
  return [...row.keys].sort() as string[];
}

export interface AffectedGrantTargetsSummary {
  total: number;
  shown: string[];
  more: number;
}

/** #5867 (b): 汇总某密钥当前处于 active 状态的关联授权节点/宿主机名称（去重排序，超出上限折叠）。 */
export function summarizeAffectedGrantTargets(
  grants: ReadonlyArray<{ status?: string; target_type?: string; target_alias?: string | null; target_id?: string | null }>,
  maxShown = 8,
): AffectedGrantTargetsSummary {
  const seen = new Map<string, string>();
  for (const g of grants) {
    if (g?.status !== 'active') continue;
    const rawId = String(g.target_id ?? '').trim();
    const rawAlias = String(g.target_alias ?? '').trim();
    if (!rawId && !rawAlias) continue;
    const key = `${g.target_type ?? 'node'}:${rawId || rawAlias}`;
    const base = rawAlias || rawId;
    const label = g.target_type === 'daemon' ? `${base} (Daemon)` : base;
    if (!seen.has(key)) seen.set(key, label);
  }
  const all = [...seen.values()].sort((a, b) => a.localeCompare(b));
  const cap = Math.max(1, maxShown);
  const shown = all.slice(0, cap);
  return { total: all.length, shown, more: Math.max(0, all.length - shown.length) };
}
