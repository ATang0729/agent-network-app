import {
  deleteHubSecretApi,
  fetchHubSecrets,
  updateSecretGroupApi,
  updateSecretMetaApi,
  type DeleteHubSecretResult,
  type HubConfig,
  type UpdateSecretGroupResult,
  type UpdateSecretMetaResult,
} from './api';
import { parseProviderRpc } from './daemon-provider-management';
import { providerFetch, providerWriteTransportAllowed } from './daemon-provider-management-api';
import { hubManagementRpc } from './hub-provider-management-api';
import { hubTokenInput, normalizeHubTokenDescription, parseHubTokenNames } from './hub-token-management';

const VALID_CONFLICT_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

export type SaveHubTokenResult =
  | { ok: true; names: string[] }
  | {
      ok: false;
      code: 'description_contains_secret' | 'vault_unavailable' | 'unconfirmed';
      conflictKey?: string;
    };
export async function readHubTokenNames(cfg: HubConfig, signal: AbortSignal) {
  try {
    const result = await hubManagementRpc(cfg, 'list_network_secrets', {}, signal);
    return result.kind === 'payload' ? parseHubTokenNames(result.value) : null;
  } catch { return null; }
}
/** Best-effort read of optional per-key descriptions & groups from GET /api/secrets?include_grants=1. */
export async function readHubTokenMetadata(cfg: HubConfig): Promise<{
  descriptions: Record<string, string>;
  groups: Record<string, string>;
  groupSupported: boolean;
}> {
  try {
    const res = await fetchHubSecrets(cfg, { includeGrants: true });
    if (!res.ok) return { descriptions: {}, groups: {}, groupSupported: false };
    const descriptions: Record<string, string> = {};
    const groups: Record<string, string> = {};
    for (const k of res.keys) {
      if (k && typeof k.key === 'string') {
        if (typeof k.description === 'string' && k.description.trim()) {
          descriptions[k.key] = k.description.trim();
        }
        if (typeof k.group_name === 'string' && k.group_name.trim()) {
          groups[k.key] = k.group_name.trim();
        }
      }
    }
    return { descriptions, groups, groupSupported: res.groupSupported === true };
  } catch {
    return { descriptions: {}, groups: {}, groupSupported: false };
  }
}

/** Best-effort read of optional per-key descriptions from GET /api/secrets?include_grants=1 (old Hubs return {}). */
export async function readHubTokenDescriptions(cfg: HubConfig): Promise<Record<string, string>> {
  const meta = await readHubTokenMetadata(cfg);
  return meta.descriptions;
}
export async function saveHubTokenWithStatus(
  cfg: HubConfig,
  key: string,
  value: string,
  signal: AbortSignal,
): Promise<SaveHubTokenResult> {
  const input = hubTokenInput(key, value);
  if (!input || !providerWriteTransportAllowed(cfg.serverUrl)) return { ok: false, code: 'unconfirmed' };
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  signal.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener('abort', () => reject(new Error('unconfirmed')), { once: true });
    timer = setTimeout(cancel, 20_000);
    if (signal.aborted) cancel();
  });
  try {
    const { status, text } = await Promise.race([stopped, (async () => {
      const response = await providerFetch(`${cfg.serverUrl.replace(/\/$/, '')}/mcp`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-03-26',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'upsert_network_secret', arguments: { ...input, network_id: cfg.networkId } },
        }),
      }, true);
      return { status: response.status, text: response.ok ? await response.text() : '' };
    })()]);
    const parsed = parseProviderRpc(status, text);
    if (parsed.kind === 'payload' && parsed.value.key === input.key) {
      const names = await readHubTokenNames(cfg, signal);
      return names?.includes(input.key) ? { ok: true, names } : { ok: false, code: 'unconfirmed' };
    }
    // Preserve allowlisted safe refusal codes only (never echo raw/untrusted server text).
    // Note: permission/network refusals intentionally stay `unconfirmed` (`hubToken.failed`, pinned by test1020 drive).
    try {
      const dataLines = text.split(/\r?\n/).filter(l => l.startsWith('data:'));
      const envelope = JSON.parse(dataLines.length ? dataLines[dataLines.length - 1].slice(5).trim() : text);
      const body = JSON.parse(envelope?.result?.content?.[0]?.text);
      if (body && typeof body === 'object') {
        if (body.error === 'description_contains_secret') {
          const conflictKey = typeof body.conflict_key === 'string' && VALID_CONFLICT_KEY_RE.test(body.conflict_key)
            ? body.conflict_key
            : undefined;
          return conflictKey
            ? { ok: false, code: 'description_contains_secret', conflictKey }
            : { ok: false, code: 'description_contains_secret' };
        }
        if (body.error === 'vault_master_key_missing' || body.error === 'vault_master_key_invalid') {
          return { ok: false, code: 'vault_unavailable' };
        }
      }
    } catch { /* fall through to unconfirmed */ }
    return { ok: false, code: 'unconfirmed' };
  } catch {
    return { ok: false, code: 'unconfirmed' };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    ctrl.abort();
  }
}
export async function saveHubToken(cfg: HubConfig, key: string, value: string, signal: AbortSignal) {
  const res = await saveHubTokenWithStatus(cfg, key, value, signal);
  return res.ok ? res.names : null;
}
export async function saveHubTokenDescription(
  cfg: HubConfig,
  key: string,
  description: string,
  signal: AbortSignal,
): Promise<UpdateSecretMetaResult> {
  return updateSecretMetaApi(cfg, key.trim(), normalizeHubTokenDescription(description), signal);
}
export async function saveHubTokenGroup(
  cfg: HubConfig,
  key: string,
  groupName: string | null,
  signal: AbortSignal,
): Promise<UpdateSecretGroupResult> {
  return updateSecretGroupApi(cfg, key.trim(), groupName, signal);
}
export async function deleteHubToken(
  cfg: HubConfig,
  key: string,
  signal: AbortSignal,
): Promise<
  | { ok: true; names: string[] | null; refreshFailed?: boolean; revoked_grants: number; notified_count: number }
  | Extract<DeleteHubSecretResult, { ok: false }>
> {
  const res = await deleteHubSecretApi(cfg, key, signal);
  if (!res.ok) return res;
  const names = await readHubTokenNames(cfg, signal);
  if (names === null) {
    // P2-8: Deletion itself already succeeded on Hub; never misreport it as failed!
    return { ok: true, names: null, refreshFailed: true, revoked_grants: res.revoked_grants, notified_count: res.notified_count };
  }
  return { ok: true, names, revoked_grants: res.revoked_grants, notified_count: res.notified_count };
}
