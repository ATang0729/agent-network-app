import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// Execute the production effects and open/close helper with controlled HTTP promises. No Hub writes.
const chat = readFileSync('src/ChatScreen.tsx', 'utf8').replace(/\r\n/g, '\n');
const palette = readFileSync('src/ComposerModelPalette.tsx', 'utf8').replace(/\r\n/g, '\n');
const i18n = readFileSync('src/i18n.ts', 'utf8').replace(/\r\n/g, '\n');

const loaderStart = chat.indexOf('  useEffect(() => {\n    let live = true;\n    setControlState(');
assert(loaderStart >= 0, 'session loader must expose explicit loading state');
const loader = chat.slice(loaderStart, chat.indexOf('\n\n', loaderStart));
const bindStart = chat.indexOf('  useEffect(() => {\n    if (!modelSheetOpen) return;');
const bind = chat.slice(bindStart, chat.indexOf('\n\n', bindStart));
const toggleStart = chat.indexOf('  const setModelSheetOpen = useCallback(');
assert(toggleStart >= 0, 'model sheet open/close must flow through setModelSheetOpen wrapper');
const toggleSrc = chat.slice(toggleStart, chat.indexOf('  }, [modelSheetOpen]);', toggleStart) + '  }, [modelSheetOpen]);'.length);

const { transpileModule, ScriptTarget } = await import('typescript');
function executeEffect(source: string, env: Record<string, unknown>) {
  const js = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  let cleanup: (() => void) | undefined;
  let deps: unknown[] | undefined;
  new Function(...Object.keys(env), 'useEffect', js)(
    ...Object.values(env),
    (effect: () => (() => void), d?: unknown[]) => { deps = d; cleanup = effect(); },
  );
  return { cleanup: () => cleanup?.(), deps: deps ?? [] };
}

function runSetModelSheet(next: boolean | ((prev: boolean) => boolean), env: Record<string, unknown>) {
  const js = transpileModule(`${toggleSrc}\nreturn setModelSheetOpen;`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  const fn = new Function(...Object.keys(env), 'useCallback', js)(...Object.values(env), (cb: any) => cb);
  fn(next);
}

const scope = {};
let state: any = null;
let target: any = null;
let switching: any;
let statusCalls = 0;
let nodeCalls = 0;
let response: () => Promise<any>;
let lastLoaderDeps: unknown[] | null = null;
let stopLoader: (() => void) | undefined;

const env: Record<string, any> = {
  cfg: {}, alias: 'current', infoOpen: false, modelSheetOpen: false,
  composerModelScope: scope, scopeToken: {}, controlAttempt: 0,
  setControlState: (next: any) => { state = typeof next === 'function' ? next(state) : next; },
  setControlAttempt: (next: any) => { env.controlAttempt = typeof next === 'function' ? next(env.controlAttempt) : next; },
  setModelSheetOpenRaw: (next: any) => { env.modelSheetOpen = typeof next === 'function' ? next(env.modelSheetOpen) : next; },
  setTurnReport: () => {}, setFullCaps: () => {}, chatInfoCaps: () => ({}),
  fetchNodeStatus: () => { statusCalls++; return response(); },
  fetchHubNodes: async () => { nodeCalls++; return { nodes: [{ node_id: 'right' }, { node_id: 'wrong', alias: 'current' }] }; },
  setResolvedTarget: (v: any) => { target = v; },
  setSwitchState: (v: any) => { switching = v; }, t: (k: string) => k,
};

const currentControlSession = () => (state?.scope === env.composerModelScope ? state.session : null);
const currentControlLoad = () => (
  state?.scope === env.composerModelScope && state.attempt === env.controlAttempt ? state.kind : 'loading'
);

function renderLoaderIfDepsChanged() {
  const probeDeps = [env.cfg, env.alias, env.infoOpen, env.composerModelScope, env.controlAttempt];
  const changed = !lastLoaderDeps || probeDeps.length !== lastLoaderDeps.length
    || probeDeps.some((v, i) => !Object.is(v, lastLoaderDeps![i]));
  if (!changed) return;
  stopLoader?.();
  const res = executeEffect(loader, env);
  assert.equal(res.deps.length, probeDeps.length, 'loader deps must not include modelSheetOpen');
  lastLoaderDeps = res.deps;
  stopLoader = res.cleanup;
}

function bindNow() {
  env.controlLoad = currentControlLoad();
  env.wantedNodeId = currentControlSession()?.node_id ?? null;
  return executeEffect(bind, env).cleanup;
}

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

// 1. Initial load in flight: opening model sheet waits on loading, not unsupported.
let resolveInitial!: (v: any) => void;
response = () => new Promise(r => { resolveInitial = r; });
renderLoaderIfDepsChanged();
runSetModelSheet(true, env);
bindNow();
assert.equal(switching.kind, 'idle', 'pending status is loading, not unsupported');
assert.equal(nodeCalls, 0);

// 2. Opening/retrying starts a fresh directed request. A late initial response loses.
response = async () => ({ sessions: [{ alias: 'current', node_id: 'right', turn_interrupt_capable: true, turn_steer_capable: true }] });
renderLoaderIfDepsChanged();
await flush();
resolveInitial({ sessions: [{ alias: 'current', node_id: 'wrong' }] });
await flush();
assert.equal(currentControlSession()?.node_id, 'right');
bindNow(); await flush();
assert.equal(target.node.node_id, 'right', 'bind only authoritative ID, never matching alias');

// 3. Closing the model sheet MUST NOT trigger fetchNodeStatus or clear controlSession.
const callsBeforeClose = statusCalls;
runSetModelSheet(false, env);
renderLoaderIfDepsChanged();
assert.equal(statusCalls, callsBeforeClose, 'closing model sheet must not re-fetch /api/status');
assert.equal(currentControlSession()?.node_id, 'right', 'closing model sheet keeps controlSession intact');

// 4. Re-opening the model sheet starts a fresh reload while PRESERVING previous controlSession in flight.
let resolveReload!: (v: any) => void;
response = () => new Promise(r => { resolveReload = r; });
const callsBeforeReopen = statusCalls;
runSetModelSheet(true, env);
// Immediately on open render (before effect runs) and during in-flight fetch:
assert.equal(currentControlSession()?.node_id, 'right', 're-opening model sheet keeps previous controlSession before effect runs');
assert.equal(currentControlLoad(), 'loading', 'model binding waits for fresh reload on this open');
renderLoaderIfDepsChanged();
assert.equal(statusCalls, callsBeforeReopen + 1, 'opening model sheet triggers a fresh status read');
assert.equal(currentControlSession()?.node_id, 'right', 'in-flight reload must preserve previous controlSession (no flicker)');
const nodeCallsBeforeBind = nodeCalls;
bindNow();
assert.equal(switching.kind, 'idle', 'binding waits while fresh reload is in flight');
assert.equal(nodeCalls, nodeCallsBeforeBind);
resolveReload({ sessions: [{ alias: 'current', node_id: 'right', turn_interrupt_capable: true, turn_steer_capable: true }] });
await flush();
assert.equal(currentControlLoad(), 'ready');
bindNow(); await flush();
assert.equal(target.node.node_id, 'right');

// 5. Failed reload surfaces human error for model picker while still keeping last good controlSession.
response = async () => { throw new Error('offline'); };
env.setControlAttempt((n: number) => n + 1);
renderLoaderIfDepsChanged(); await flush(); bindNow();
assert.equal(switching.kind, 'error');
assert.equal(switching.message, 'chat.modelSessionLoadFailed');
assert.equal(currentControlSession()?.node_id, 'right', 'transient status error preserves previous same-scope controlSession');

// 6. Retry recovers from failed load.
response = async () => ({ sessions: [{ alias: 'current', node_id: 'right', turn_interrupt_capable: true, turn_steer_capable: true }] });
env.setControlAttempt((n: number) => n + 1);
renderLoaderIfDepsChanged(); await flush(); bindNow(); await flush();
assert.equal(target.node.node_id, 'right', 'retry recovers from failed load');

// 7. Missing node_id on fresh ready status shows unsupported and never falls back to alias.
response = async () => ({ sessions: [{ alias: 'current' }] });
env.setControlAttempt((n: number) => n + 1);
renderLoaderIfDepsChanged(); await flush();
const before = nodeCalls;
bindNow(); await flush();
assert.equal(switching.kind, 'unsupported');
assert.equal(target, null);
assert.equal(nodeCalls, before, 'missing ID must never resolve by alias');

assert(!loader.includes('modelSheetOpen'), 'loader effect must not depend on modelSheetOpen');
assert(loader.includes('composerModelScope, controlAttempt'), 'loader effect tracks scope and controlAttempt');
assert(!chat.includes('setModelSheetOpenRaw(true)') && !chat.includes('setModelSheetOpenRaw(false)'), 'all open/close paths go through setModelSheetOpen wrapper');
assert(chat.includes('onRetryTarget={() => {') && chat.includes('setControlAttempt(n => n + 1)'));
assert(palette.includes('if (targetError && onRetryTarget) onRetryTarget()'));
for (const key of ['forkNoNodeId', 'forkNodeMissing', 'forkNodeAmbiguous']) {
  const line = i18n.split('\n').find(x => x.includes(`'chat.${key}'`))!;
  assert(!/node_id|alias/.test(line), 'user-facing copy must not expose internal fields');
}
console.log('PASS model session loading, preserve-on-reload, no-fetch-on-close, failure/retry, stale response, authoritative ID and human copy');
