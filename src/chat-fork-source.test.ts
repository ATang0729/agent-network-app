import assert from 'node:assert/strict';
import type { HubNode, Session } from './api';
import { chatForkSource, describeForkSourceError } from './chat-fork-source';
import { chatInfoGroups } from './chat-info-model';
const node = { node_id: 'node_a', runtime: 'opencode-cli', opencode_generation: 'v2' } as HubNode;
const session = { node_id: 'node_a', alias: 'current', network_id: 'net_a', session_id: 'ses_REAL123', project_dir: '/project' } as Session;
const select = (rows = [session], nodes = [node], network: string | undefined = 'net_a') => chatForkSource(rows, nodes, network, 'current');
assert.deepEqual(select(), { ok: true, nodeId: 'node_a', sessionId: 'ses_REAL123', networkId: 'net_a', label: 'current', path: '/project' });
for (const rows of [[], [session, session], [{ ...session, node_id: undefined }], [{ ...session, network_id: 'other' }], [{ ...session, session_id: undefined }], [{ ...session, session_id: 'oses_fake' }]]) assert.equal(select(rows).ok, false);
assert.equal(select([session], []).ok, false);
assert.equal(select([session], [node, node]).ok, false);
assert.equal(select([session], [{ ...node, opencode_generation: 'v1' }]).ok, false);
assert.equal(chatForkSource([session], [node], undefined, 'current').ok, false);
const menu = { alias: 'current', canOpenNode: true, hasRulesTarget: false, skillsCapable: false };
assert.equal(chatInfoGroups({ ...menu, fork: true }).flat().filter(row => row.key === 'fork').length, 1);
assert.equal(chatInfoGroups(menu).flat().some(row => row.key === 'fork'), false);
console.log('PASS chat fork source: fresh scoped identity, no opaque/stale/ambiguous session; opt-in menu');

// The live Hub reports a co-presence v2 node as `opencode-sdk` (its OpenCode V2 server is
// attached) as well as `opencode-cli`. Pinning the exact string rejected a real node and the
// fork palette could only say "fork_requires_opencode_v2".
const sdkNode = { ...node, runtime: 'opencode-sdk' };
assert.equal(select([session], [sdkNode]).ok, true);
const v1Node = { ...node, opencode_generation: 'v1' };
assert.equal(select([session], [v1Node]).ok, false);
console.log('PASS chat fork source: opencode-sdk v2 accepted, v1 still refused');

// Hand-started node (no daemon created/adopted it): the Hub always 409s before any reason.
const unmanaged = select([session], [{ ...node, managed: 'none' } as HubNode]);
assert.deepEqual(unmanaged, { ok: false, error: 'fork_source_not_managed' });
assert.match(describeForkSourceError('fork_source_not_managed'), /守护进程/);
// 2026-11-27：不再让用户「先去节点信息里收编」—— fork 弹窗里直接给收编控件，成功后自动重查 fork 源。
{
  const { readFileSync } = await import('node:fs');
  const palette = readFileSync(new URL('./ChatForkPalette.tsx', import.meta.url), 'utf8');
  assert.match(palette, /error === 'fork_source_not_managed'/);
  assert.match(palette, /<NodeAdoptionControls\b/);
  assert.match(palette, /initialDialog="adopt"/);
  assert.match(palette, /onRefresh=\{\(\) => setAttempt\(a => a \+ 1\)\}/);
  assert.doesNotMatch(describeForkSourceError('fork_source_not_managed'), /节点信息里/);
}
assert.equal(select([session], [{ ...node, managed: 'created' } as HubNode]).ok, true);
assert.equal(select([session], [{ ...node, managed: 'adopted' } as HubNode]).ok, true);
assert.equal(select([session], [node]).ok, true); // older Hub: no `managed` field
assert.equal(describeForkSourceError('something_new'), 'something_new');
assert.doesNotMatch(describeForkSourceError('fork_requires_opencode_v2'), /fork_requires/);
console.log('PASS chat fork source: unmanaged source refused up front with readable text; old Hub unchanged');

// 2026-11-28：Antigravity (agy) 节点同样允许从聊天页「Fork 当前节点」（走 clone_node + 对话交接）。
for (const rt of ['antigravity-acp', 'antigravity-sdk', 'antigravity', 'antigravity-cli', 'agy']) {
  const agyNode = { node_id: 'node_agy', runtime: rt, managed: 'created' } as HubNode;
  const agySession = { node_id: 'node_agy', alias: '通信鸽2号', network_id: 'net_a', session_id: '6b480ecd-6de9-498a-ab2e-d6f66de35d8d', project_dir: '/home/ubuntu/comm-pigeon2' } as Session;
  const ok = chatForkSource([agySession], [agyNode], 'net_a', '通信鸽2号');
  assert.deepEqual(ok, {
    ok: true,
    forkMode: 'clone',
    nodeId: 'node_agy',
    sessionId: '6b480ecd-6de9-498a-ab2e-d6f66de35d8d',
    networkId: 'net_a',
    label: '通信鸽2号',
    path: '/home/ubuntu/comm-pigeon2',
  });
}
// agy 节点尚无 session_id（首轮前）也能 fork，以 node_id 作 candidate key；绝不把 oses_ 放进来。
{
  const agyNode = { node_id: 'node_agy', runtime: 'antigravity-acp', managed: 'adopted' } as HubNode;
  const noSes = chatForkSource([{ node_id: 'node_agy', alias: 'p2', network_id: 'net_a' } as Session], [agyNode], 'net_a', 'p2');
  assert.equal(noSes.ok, true);
  if (noSes.ok) assert.equal(noSes.sessionId, 'node_agy');
  const oses = chatForkSource([{ node_id: 'node_agy', alias: 'p2', network_id: 'net_a', session_id: 'oses_bad' } as Session], [agyNode], 'net_a', 'p2');
  assert.equal(oses.ok, true);
  if (oses.ok) assert.equal(oses.sessionId, 'node_agy');
}
// 手动启动未收编的 agy 节点仍然先要求收编（弹出收编控件）。
{
  const agyUnmanaged = { node_id: 'node_agy', runtime: 'antigravity-acp', managed: 'none' } as HubNode;
  const res = chatForkSource([{ node_id: 'node_agy', alias: 'p2', network_id: 'net_a', session_id: 'uuid-1' } as Session], [agyUnmanaged], 'net_a', 'p2');
  assert.deepEqual(res, { ok: false, error: 'fork_source_not_managed' });
}
console.log('PASS chat fork source: antigravity (agy) accepted in clone mode; unmanaged still prompts adopt');
