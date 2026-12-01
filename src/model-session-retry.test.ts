import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// Execute the production effects with controlled HTTP promises. No Hub writes.
const chat = readFileSync('src/ChatScreen.tsx', 'utf8').replace(/\r\n/g, '\n');
const palette = readFileSync('src/ComposerModelPalette.tsx', 'utf8').replace(/\r\n/g, '\n');
const i18n = readFileSync('src/i18n.ts', 'utf8').replace(/\r\n/g, '\n');
const loaderStart = chat.indexOf('  useEffect(() => {\n    let live = true;\n    setControlState(');
assert(loaderStart >= 0, 'session loader must expose explicit loading state');
const loader = chat.slice(loaderStart, chat.indexOf('\n\n', loaderStart));
const bindStart = chat.indexOf('  useEffect(() => {\n    if (!modelSheetOpen) return;');
const bind = chat.slice(bindStart, chat.indexOf('\n\n', bindStart));
const { transpileModule, ScriptTarget } = await import('typescript');
function execute(source: string, env: Record<string, unknown>) {
  const js = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  let cleanup: (() => void) | undefined;
  new Function(...Object.keys(env), 'useEffect', js)(...Object.values(env), (effect: () => (() => void)) => { cleanup = effect(); });
  return () => cleanup?.();
}
const scope = {};
let state: any = null;
let target: any = null;
let switching: any;
let statusCalls = 0;
let nodeCalls = 0;
let response: () => Promise<any>;
const env: Record<string, any> = {
  cfg: {}, alias: 'current', infoOpen: false, modelSheetOpen: true,
  composerModelScope: scope, scopeToken: {}, controlAttempt: 0,
  setControlState: (s: any) => { state = s; },
  setTurnReport: () => {}, setFullCaps: () => {}, chatInfoCaps: () => ({}),
  fetchNodeStatus: () => { statusCalls++; return response(); },
  fetchHubNodes: async () => { nodeCalls++; return { nodes: [{ node_id: 'right' }, { node_id: 'wrong', alias: 'current' }] }; },
  setResolvedTarget: (v: any) => { target = v; },
  setSwitchState: (v: any) => { switching = v; }, t: (k: string) => k,
};
function bindNow() {
  env.controlLoad = state?.scope === scope ? state.kind : 'loading';
  env.wantedNodeId = state?.scope === scope ? state.session?.node_id : null;
  return execute(bind, env);
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
let resolve!: (v: any) => void;
response = () => new Promise(r => { resolve = r; });
const stopInitial = execute(loader, env);
bindNow();
assert.equal(switching.kind, 'idle', 'pending status is loading, not unsupported');
assert.equal(nodeCalls, 0);
stopInitial();
// Opening/retrying starts a fresh directed request. A late initial response loses.
response = async () => ({ sessions: [{ alias: 'current', node_id: 'right', turn_interrupt_capable: true, turn_steer_capable: true }] });
execute(loader, env);
await flush();
resolve({ sessions: [{ alias: 'current', node_id: 'wrong' }] });
await flush();
assert.equal(state.session.node_id, 'right');
bindNow(); await flush();
assert.equal(target.node.node_id, 'right', 'bind only authoritative ID, never matching alias');
response = async () => { throw new Error('offline'); };
execute(loader, env); await flush(); bindNow();
assert.equal(switching.kind, 'error');
assert.equal(switching.message, 'chat.modelSessionLoadFailed');
response = async () => ({ sessions: [{ alias: 'current', node_id: 'right', turn_interrupt_capable: true, turn_steer_capable: true }] });
execute(loader, env); await flush(); bindNow(); await flush();
assert.equal(target.node.node_id, 'right', 'retry recovers from failed first load');
response = async () => ({ sessions: [{ alias: 'current' }] });
execute(loader, env); await flush();
const before = nodeCalls;
bindNow(); await flush();
assert.equal(switching.kind, 'unsupported');
assert.equal(target, null);
assert.equal(nodeCalls, before, 'missing ID must never resolve by alias');
assert(statusCalls >= 5);
assert(loader.includes('modelSheetOpen, controlAttempt'), 'open and retry trigger the directed loader');
assert(chat.includes('onRetryTarget={() => {') && chat.includes('setControlAttempt(n => n + 1)'));
assert(palette.includes('if (targetError && onRetryTarget) onRetryTarget()'));
for (const key of ['forkNoNodeId', 'forkNodeMissing', 'forkNodeAmbiguous']) {
  const line = i18n.split('\n').find(x => x.includes(`'chat.${key}'`))!;
  assert(!/node_id|alias/.test(line), 'user-facing copy must not expose internal fields');
}
console.log('PASS model session loading, failure/retry, stale response, authoritative ID and human copy');
