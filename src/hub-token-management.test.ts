import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deleteHubSecretApi, updateSecretDeliveryModeApi, type HubConfig } from './api';
import { deleteHubToken } from './hub-token-management-api';
import { hubTokenInput, parseHubTokenNames, summarizeAffectedGrantTargets } from './hub-token-management';
let passed = 0;
const test = async (name: string, run: () => void | Promise<void>) => { await run(); passed++; console.log(`PASS ${name}`); };
await test('write names match Hub schema without changing secret bytes', () => {
  assert.deepEqual(hubTokenInput(' DEEPSEEK_API_KEY ', 'secret bytes '), { key: 'DEEPSEEK_API_KEY', value: 'secret bytes ' });
  for (const key of ['lower', '', 'BAD-NAME', 'A'.repeat(65)]) assert.equal(hubTokenInput(key, 'test-only'), null);
  assert.equal(hubTokenInput('KEY', ''), null); assert.equal(hubTokenInput('KEY', 'a'.repeat(16385)), null);
});
await test('only key names are accepted from names-only API', () => {
  assert.deepEqual(parseHubTokenNames({ ok: true, keys: ['Z_KEY', 'A_KEY'] }), ['A_KEY', 'Z_KEY']);
  assert.deepEqual(parseHubTokenNames({ ok: true, keys: [] }), []);
  for (const row of [{ ok: false, keys: [] }, { ok: true, keys: ['KEY', 'KEY'] }, { ok: true, keys: ['bad'] }, { ok: true, keys: [], value: 'secret' }]) assert.equal(parseHubTokenNames(row), null);
});
await test('both actual routes select scoped write-only screen and gate non-owner UI', () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
  assert(read('../App.tsx').includes("screen.name === 'hubTokens' ? <HubTokenManagementScreen cfg={cfg}"));
  assert(read('./HubPendingScreen.tsx').includes("if (tab === 'tokens') return <HubTokenManagementScreen cfg={cfg}"));
  const ui = read('./HubTokenManagementScreen.tsx');
  assert(ui.includes('key={JSON.stringify([cfg.serverUrl, cfg.networkId, cfg.token])}'));
  assert(ui.includes("setValue('')")); assert(!/localStorage|AsyncStorage|demoToken/.test(ui));
  const api = read('./hub-token-management-api.ts');
  assert(api.includes("'upsert_network_secret', input, signal, true"));
  assert(api.includes("'list_network_secrets'")); assert(!api.includes('get_network_secret'));
  assert(api.includes('deleteHubSecretApi'));
  assert(ui.includes('hub-token-delete-${name}') && ui.includes('hub-token-delete-confirm-${name}'));
  assert(ui.includes('fetchAuthMe(cfg)') && ui.includes('hub-token-owner-only-notice'));
  assert(ui.includes("useState<'loading' | 'owner' | 'not_owner' | 'legacy_unknown' | 'error'>('loading')"), 'owner state must default to loading to avoid button flash for non-owners');
  assert(ui.includes("const canDelete = ownerState === 'owner'"), 'delete must be strictly gated on confirmed owner');
  assert(ui.includes("const canWrite = ownerState === 'owner' || ownerState === 'legacy_unknown'"), 'write form preserves legacy Hub / fixture compatibility when member_role is omitted');
  const i18n = read('./i18n-hub-token-management.ts');
  assert(i18n.includes('授权过的电脑会自动清掉它') && i18n.includes('到服务商作废旧 Key') && i18n.includes('hubToken.learnMore'));
  const apiSrc = read('./api.ts');
  assert(!apiSrc.includes('signal: externalSignal ?? signal'), 'must merge timeout signal and externalSignal rather than bypassing timeout');
});
await test('deleteHubSecretApi merges externalSignal, maps owner-only 403, and deleteHubToken preserves ok on refresh failure', async () => {
  const cfg: HubConfig = { serverUrl: 'https://hub.example.invalid', token: 'utok_x', networkId: 'net_1' } as HubConfig;
  const origFetch = globalThis.fetch;
  try {
    // 1) externalSignal aborts merged signal passed to fetch
    const ext = new AbortController();
    let seenSignal: AbortSignal | undefined;
    (globalThis as any).fetch = async (_url: string, init: any) => {
      seenSignal = init?.signal;
      ext.abort();
      assert.equal(seenSignal?.aborted, true, 'aborting externalSignal must abort merged signal');
      throw new Error('aborted');
    };
    const aborted = await deleteHubSecretApi(cfg, 'OLD_KEY', ext.signal);
    assert.equal(aborted.ok, false);

    // 2) 403 secret_owner_only maps to clear Chinese owner-only message
    (globalThis as any).fetch = async () => new Response(JSON.stringify({ ok: false, error: 'secret_owner_only' }), { status: 403 });
    const deniedDel = await deleteHubSecretApi(cfg, 'OLD_KEY');
    assert.equal(deniedDel.ok, false);
    if (!deniedDel.ok) assert(deniedDel.error.includes('Owner'));
    const deniedPolicy = await updateSecretDeliveryModeApi(cfg, 'OLD_KEY', 'disk_0600');
    assert.equal(deniedPolicy.ok, false);
    if (!deniedPolicy.ok) assert(deniedPolicy.error.includes('Owner'));

    // 3) delete succeeds on Hub, post-delete list refresh fails -> still ok: true + refreshFailed: true
    let step = 0;
    (globalThis as any).fetch = async () => {
      step++;
      if (step === 1) {
        return new Response(JSON.stringify({ ok: true, key: 'OLD_KEY', revoked_grants: 2, notified_count: 1 }), { status: 200 });
      }
      return new Response('boom', { status: 503 });
    };
    const res = await deleteHubToken(cfg, 'OLD_KEY', new AbortController().signal);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.refreshFailed, true);
      assert.equal(res.names, null);
      assert.equal(res.revoked_grants, 2);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
await test('#5867 (b): delete confirmation lists active + uncleaned revoked authorized nodes with plain human copy', () => {
  const summary = summarizeAffectedGrantTargets([
    { status: 'active', sync_state: 'synced', target_type: 'node', target_id: 'n_2', target_alias: 'worker-b' },
    { status: 'active', sync_state: 'synced', target_type: 'node', target_id: 'n_2', target_alias: 'worker-b' }, // duplicate env alias
    { status: 'active', sync_state: 'synced', target_type: 'daemon', target_id: 'd_1', target_alias: 'prod-host' },
    { status: 'revoked', sync_state: 'revoked_pending_restart', target_type: 'node', target_id: 'n_pending', target_alias: 'beta-pending' },
    { status: 'revoked', sync_state: 'revoked_cleaned', target_type: 'node', target_id: 'n_old', target_alias: 'cleaned-node' },
    { status: 'expired', sync_state: 'expired', target_type: 'node', target_id: 'n_exp', target_alias: 'expired-node' },
    { status: 'active', sync_state: 'synced', target_type: 'node', target_id: 'n_1', target_alias: 'alpha' },
  ], 3);
  assert.equal(summary.total, 4);
  assert.deepEqual(summary.shown, ['alpha', 'beta-pending（待清理）', 'prod-host（宿主机）']);
  assert.equal(summary.more, 1);

  const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
  const ui = read('./HubTokenManagementScreen.tsx');
  assert(ui.includes('fetchSecretGrants(cfg, { key: confirmDelete })'));
  assert(ui.includes('hub-token-delete-affected-${name}'));
  const i18n = read('./i18n-hub-token-management.ts');
  const affectedBlock = i18n.slice(i18n.indexOf("'hubToken.deleteAffectedLoading'"), i18n.indexOf("'hubToken.learnMore'"));
  assert(affectedBlock.includes('机器重启后会启动不了') && affectedBlock.includes('仅含已授权节点'));
  assert(!/Daemon|config\.json|_envRef|claude-code-cli|保险库|Vault/.test(affectedBlock), 'new delete-confirm copy must avoid internal jargon');
  const secretsPane = read('./HubSecretsPane.tsx');
  assert(secretsPane.includes('hub-secrets-hidden-unsupported') && secretsPane.includes('countUnsupportedVaultNodes'));
  assert(!secretsPane.includes('claude-code-cli'));
});
console.log(`${passed}/5 Hub token core groups passed`);
