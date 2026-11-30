import {
  deleteHubSecretApi,
  fetchHubSecrets,
  updateSecretMetaApi,
  type DeleteHubSecretResult,
  type HubConfig,
  type UpdateSecretMetaResult,
} from './api';
import { hubManagementRpc } from './hub-provider-management-api';
import { hubTokenInput, normalizeHubTokenDescription, parseHubTokenNames } from './hub-token-management';
export async function readHubTokenNames(cfg: HubConfig, signal: AbortSignal) {
  try {
    const result = await hubManagementRpc(cfg, 'list_network_secrets', {}, signal);
    return result.kind === 'payload' ? parseHubTokenNames(result.value) : null;
  } catch { return null; }
}
/** Best-effort read of optional per-key descriptions from GET /api/secrets?include_grants=1 (old Hubs return {}). */
export async function readHubTokenDescriptions(cfg: HubConfig): Promise<Record<string, string>> {
  try {
    const res = await fetchHubSecrets(cfg, { includeGrants: true });
    if (!res.ok) return {};
    const out: Record<string, string> = {};
    for (const k of res.keys) {
      if (k && typeof k.key === 'string' && typeof k.description === 'string' && k.description.trim()) {
        out[k.key] = k.description.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}
export async function saveHubToken(cfg: HubConfig, key: string, value: string, signal: AbortSignal) {
  const input = hubTokenInput(key, value); if (!input) return null;
  try {
    const result = await hubManagementRpc(cfg, 'upsert_network_secret', input, signal, true);
    if (result.kind !== 'payload' || result.value.key !== input.key) return null;
    const names = await readHubTokenNames(cfg, signal);
    return names?.includes(input.key) ? names : null;
  } catch { return null; }
}
export async function saveHubTokenDescription(
  cfg: HubConfig,
  key: string,
  description: string,
  signal: AbortSignal,
): Promise<UpdateSecretMetaResult> {
  return updateSecretMetaApi(cfg, key.trim(), normalizeHubTokenDescription(description), signal);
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
