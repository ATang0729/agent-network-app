/** Hub vault API keys, NOT Hub login or node identity tokens. Values are write-only. */
export const MAX_HUB_TOKEN_DESCRIPTION_LEN = 200;

export function hubTokenInput(key: string, value: string) {
  const name = key.trim();
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(name) && value.length > 0 && value.length <= 16384
    ? { key: name, value } : null;
}

// Accidental-paste cleanup: strip C0/C1 controls, soft hyphen (U+00AD), zero-width/word-joiner chars,
// and Unicode bidi override/isolate/BOM chars (does not claim to block deliberate obfuscation).
const UNSAFE_DESCRIPTION_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

export function normalizeHubTokenDescription(raw: string): string | null {
  const cleaned = raw
    .replace(UNSAFE_DESCRIPTION_CHARS_RE, '')
    .replace(/[\r\n\t\u00A0]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

const SECRET_PREFIX_RE = /(?:^|[\s:=("'`])(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|rk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xai-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{16,}|xox[bpoas]-[A-Za-z0-9-]{16,}|(?:utok|ntok|dtok)_[A-Za-z0-9_-]{16,})/i;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i;
const LONG_SECRET_TOKEN_RE = /[A-Za-z0-9_-]{36,}/g;
const LONG_HEX_SECRET_RE = /\b[0-9a-fA-F]{32,}\b/;

/** Client-side guard matching Hub: warn/block before sending if user accidentally pasted a secret value into description. */
export function descriptionLooksLikeSecret(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  if (PEM_KEY_RE.test(text) || BEARER_TOKEN_RE.test(text) || SECRET_PREFIX_RE.test(text)) return true;
  const withoutUrls = text.replace(/https?:\/\/\S+/gi, ' ');
  if (LONG_HEX_SECRET_RE.test(withoutUrls)) return true;
  for (const m of withoutUrls.matchAll(LONG_SECRET_TOKEN_RE)) {
    const tok = m[0];
    if (/[a-z]/.test(tok) && /[A-Z]/.test(tok) && /\d/.test(tok)) return true;
  }
  return false;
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

const UNCLEANED_REVOKE_STATES = new Set([
  'pending_revoke',
  'revoked_shadowed',
  'revoked_pending_idle',
  'revoked_pending_restart',
  'failed',
]);

/** #5867 (b): 汇总某密钥当前受影响的被授权目标名称（含 active 授权 + 已撤销但尚未清完的授权，去重排序，超出上限折叠）。 */
export function summarizeAffectedGrantTargets(
  grants: ReadonlyArray<{
    status?: string;
    sync_state?: string;
    target_type?: string;
    target_alias?: string | null;
    target_id?: string | null;
  }>,
  maxShown = 8,
): AffectedGrantTargetsSummary {
  const seen = new Map<string, { label: string; active: boolean }>();
  for (const g of grants) {
    const isActive = g?.status === 'active';
    const isUncleanedRevoke = !isActive && typeof g?.sync_state === 'string' && UNCLEANED_REVOKE_STATES.has(g.sync_state);
    if (!isActive && !isUncleanedRevoke) continue;
    const rawId = String(g.target_id ?? '').trim();
    const rawAlias = String(g.target_alias ?? '').trim();
    if (!rawId && !rawAlias) continue;
    const key = `${g.target_type ?? 'node'}:${rawId || rawAlias}`;
    const base = rawAlias || rawId;
    const hostSuffix = g.target_type === 'daemon' ? '（宿主机）' : '';
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, {
        label: isActive ? `${base}${hostSuffix}` : `${base}${hostSuffix}（待清理）`,
        active: isActive,
      });
    } else if (isActive && !existing.active) {
      seen.set(key, { label: `${base}${hostSuffix}`, active: true });
    }
  }
  const all = [...seen.values()].map(v => v.label).sort((a, b) => a.localeCompare(b));
  const cap = Math.max(1, maxShown);
  const shown = all.slice(0, cap);
  return { total: all.length, shown, more: Math.max(0, all.length - shown.length) };
}
