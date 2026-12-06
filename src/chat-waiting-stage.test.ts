// #5998 — 聊天等待态分阶段提示（已送达 → 启动中 → 思考中 + 超 5 秒耗时说明 + task_stage SSE 实时推进）
import { readFileSync } from 'node:fs';
import {
  SLOW_START_HINT_MS,
  STALE_WAITING_MS,
  applyStageOverlaysToMessages,
  applyTaskStageToMessages,
  friendlyChatRuntimeName,
  nextSlowHintDelayMs,
  parseHubTimestampMs,
  recordStageOverlay,
  resolveChatWaitingState,
} from './chat-waiting-stage';
import {
  onConversationTaskStage,
  parseTaskStageEvent,
  taskStageMatchesConversation,
} from './reply-wake';

let passed = 0;
let total = 0;
function ck(name: string, ok: boolean, detail?: string) {
  total++;
  if (ok) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ''}`);
  }
}

// ── 1. Friendly runtime name mapping (zero internal IDs) ──
ck('maps antigravity / agy variants to Antigravity',
  friendlyChatRuntimeName('antigravity') === 'Antigravity'
  && friendlyChatRuntimeName('antigravity-acp') === 'Antigravity'
  && friendlyChatRuntimeName('antigravity-sdk') === 'Antigravity'
  && friendlyChatRuntimeName('agy') === 'Antigravity'
  && friendlyChatRuntimeName('agy-acp') === 'Antigravity'
  && friendlyChatRuntimeName('agy_acp') === 'Antigravity');

ck('maps claude / codex / opencode / grok variants to friendly names',
  friendlyChatRuntimeName('claude') === 'Claude'
  && friendlyChatRuntimeName('claude-code') === 'Claude'
  && friendlyChatRuntimeName('codex') === 'Codex'
  && friendlyChatRuntimeName('codex-cli') === 'Codex'
  && friendlyChatRuntimeName('opencode') === 'OpenCode'
  && friendlyChatRuntimeName('opencode-sdk') === 'OpenCode'
  && friendlyChatRuntimeName('grok') === 'Grok'
  && friendlyChatRuntimeName('grok-bot') === 'Grok');

ck('unknown internal runtime IDs return null (never leaked to UI)',
  friendlyChatRuntimeName('custom-internal-acp-v9') === null
  && friendlyChatRuntimeName('node_runner_01') === null
  && friendlyChatRuntimeName('') === null
  && friendlyChatRuntimeName(null) === null
  && friendlyChatRuntimeName(undefined) === null);

// ── 2. Timestamp-first stage resolution (ANet负责人 hard requirement) ──
const T0 = Date.UTC(2026, 11, 6, 13, 20, 0);
const T0_SQL = '2026-12-06 13:20:00';
const T1_SQL = '2026-12-06 13:20:01';
const T2_SQL = '2026-12-06 13:20:09';

ck('parses SQLite UTC and ISO timestamps cleanly',
  parseHubTimestampMs(T0_SQL) === T0
  && parseHubTimestampMs('2026-12-06T13:20:00Z') === T0
  && parseHubTimestampMs('2026-12-06T13:20:00.000Z') === T0
  && parseHubTimestampMs(' ') === null
  && parseHubTimestampMs(undefined) === null);

{
  const r = resolveChatWaitingState({
    task: { status: 'delivered', created_at: T0_SQL, delivered_at: T0_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'idle',
    isLatestWaiting: true,
    nowMs: T0 + 1000,
  });
  ck('fresh delivered task → delivered stage, no slow hint',
    r?.stage === 'delivered' && r.runtimeName === 'Antigravity' && r.showSlowHint === false);
}

{
  const r = resolveChatWaitingState({
    task: { status: 'acked', created_at: T0_SQL, delivered_at: T0_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'idle',
    isLatestWaiting: true,
    nowMs: T0 + 1200,
  });
  ck('acked task → starting stage with friendly runtime name',
    r?.stage === 'starting' && r.runtimeName === 'Antigravity' && r.showSlowHint === false);
}

{
  // ANet负责人 hard rule: runtime_submitted_at overrides stale pre-update status='delivered'
  const r = resolveChatWaitingState({
    task: { status: 'delivered', created_at: T0_SQL, delivered_at: T0_SQL, runtime_submitted_at: T1_SQL },
    runtime: 'claude-code',
    sessionStatus: 'idle',
    isLatestWaiting: true,
    nowMs: T0 + 6000,
  });
  ck('runtime_submitted_at overrides stale status=delivered → starting + slow hint after 5s',
    r?.stage === 'starting' && r.runtimeName === 'Claude' && r.showSlowHint === true);
}

{
  // ANet负责人 hard rule: consumed_at overrides stale pre-update status='delivered' or 'acked'
  const r1 = resolveChatWaitingState({
    task: { status: 'delivered', created_at: T0_SQL, runtime_submitted_at: T1_SQL, consumed_at: T2_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + 10000,
  });
  const r2 = resolveChatWaitingState({
    task: { status: 'acked', created_at: T0_SQL, consumed_at: T2_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'idle',
    isLatestWaiting: true,
    nowMs: T0 + 3000,
  });
  ck('consumed_at overrides stale status=delivered/acked → thinking without slow hint',
    r1?.stage === 'thinking' && r1.showSlowHint === false
    && r2?.stage === 'thinking' && r2.showSlowHint === false);
}

{
  // ANet负责人 review: showSlowHint strictly limited to stage === 'starting'
  const deliveredAfter5s = resolveChatWaitingState({
    task: { status: 'delivered', created_at: T0_SQL, delivered_at: T0_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'idle',
    isLatestWaiting: true,
    nowMs: T0 + 12000,
  });
  const startingAfter5s = resolveChatWaitingState({
    task: { status: 'delivered', created_at: T0_SQL, runtime_submitted_at: T1_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + 12000,
  });
  const thinkingAfter5s = resolveChatWaitingState({
    task: { status: 'running', created_at: T0_SQL, runtime_submitted_at: T1_SQL, consumed_at: T2_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + 12000,
  });
  ck('showSlowHint only appears in starting stage (>5s), hidden in delivered and thinking',
    deliveredAfter5s?.stage === 'delivered' && deliveredAfter5s.showSlowHint === false
    && startingAfter5s?.stage === 'starting' && startingAfter5s.showSlowHint === true
    && thinkingAfter5s?.stage === 'thinking' && thinkingAfter5s.showSlowHint === false);
}

{
  // runtime_submitted_at + working session without consumed_at must stay in starting (no backwards jump)
  const r = resolveChatWaitingState({
    task: { status: 'running', created_at: T0_SQL, runtime_submitted_at: T1_SQL },
    runtime: 'agy-acp',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + 7000,
  });
  ck('runtime_submitted_at + working without consumed_at stays starting',
    r?.stage === 'starting' && r.showSlowHint === true);
}

{
  // Node working state lifts ONLY the latest recent waiting task, never an old unanswered task
  const latest = resolveChatWaitingState({
    task: { status: 'delivered', created_at: T0_SQL },
    runtime: 'codex-cli',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + 2000,
  });
  const older = resolveChatWaitingState({
    task: { status: 'delivered', created_at: T0_SQL },
    runtime: 'codex-cli',
    sessionStatus: 'working',
    isLatestWaiting: false,
    nowMs: T0 + 2000,
  });
  ck('sessionStatus=working lifts latest recent delivered task to starting, leaves older tasks delivered',
    latest?.stage === 'starting' && latest.runtimeName === 'Codex' && older?.stage === 'delivered');
}

{
  // Slow-start hint boundary: 4999ms false, 5000ms true, >=10m stale false, offline false
  const at4999 = resolveChatWaitingState({
    task: { status: 'starting', created_at: T0_SQL, runtime_submitted_at: T1_SQL },
    runtime: 'agy',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + SLOW_START_HINT_MS - 1,
  });
  const at5000 = resolveChatWaitingState({
    task: { status: 'starting', created_at: T0_SQL, runtime_submitted_at: T1_SQL },
    runtime: 'agy',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + SLOW_START_HINT_MS,
  });
  const stale = resolveChatWaitingState({
    task: { status: 'running', created_at: T0_SQL, runtime_submitted_at: T1_SQL },
    runtime: 'agy',
    sessionStatus: 'working',
    isLatestWaiting: true,
    nowMs: T0 + STALE_WAITING_MS + 1000,
  });
  const offline = resolveChatWaitingState({
    task: { status: 'acked', created_at: T0_SQL, runtime_submitted_at: T1_SQL },
    runtime: 'agy',
    sessionStatus: 'offline',
    isLatestWaiting: true,
    nowMs: T0 + 15000,
  });
  ck('slow-start hint respects 5s floor, 10m stale ceiling, and offline guard',
    at4999?.showSlowHint === false
    && at5000?.showSlowHint === true
    && stale?.showSlowHint === false
    && offline?.showSlowHint === false);
}

{
  // Terminal states
  const replied = resolveChatWaitingState({ task: { status: 'replied', result: 'ok', created_at: T0_SQL }, nowMs: T0 + 10000 });
  const failed = resolveChatWaitingState({ task: { status: 'failed', consumed_at: T2_SQL, created_at: T0_SQL }, nowMs: T0 + 10000 });
  const cancelled = resolveChatWaitingState({ task: { status: 'cancelled', consumed_at: T2_SQL, created_at: T0_SQL }, nowMs: T0 + 10000 });
  ck('terminal tasks return null / failed / ended without slow hint',
    replied === null
    && failed?.stage === 'failed' && failed.showSlowHint === false
    && cancelled?.stage === 'ended' && cancelled.showSlowHint === false);
}

// ── 3. Next slow-hint timer wake delay (zero idle polling) ──
{
  const delay1 = nextSlowHintDelayMs(
    [{ task_id: 't1', status: 'acked', created_at: T0_SQL, runtime_submitted_at: T1_SQL }],
    T0 + 1200,
  );
  const delay2 = nextSlowHintDelayMs(
    [{ task_id: 't1', status: 'acked', created_at: T0_SQL, runtime_submitted_at: T1_SQL }],
    T0 + 5500,
  );
  const delay3 = nextSlowHintDelayMs(
    [{ task_id: 't1', status: 'replied', result: 'hi', created_at: T0_SQL }],
    T0 + 1000,
  );
  const delayThinking = nextSlowHintDelayMs(
    [{ task_id: 't1', status: 'running', created_at: T0_SQL, runtime_submitted_at: T1_SQL, consumed_at: T2_SQL }],
    T0 + 1200,
  );
  ck('nextSlowHintDelayMs schedules single wakeup before 5s and skips thinking / >=5s / replied',
    delay1 !== null && delay1 >= 3800 && delay1 <= 3900
    && delay2 === null
    && delay3 === null
    && delayThinking === null);
}

// ── 4. task_stage SSE parsing, subscription, and monotonic message merge ──
{
  const ev = parseTaskStageEvent({
    type: 'task_stage',
    task_id: 't_5998',
    from: 'admin',
    to: '主苹果运维鸽',
    status: 'acked',
    runtime_submitted_at: T1_SQL,
    consumed_at: null,
  });
  ck('parseTaskStageEvent parses valid Hub payload and rejects malformed frames',
    ev !== null
    && ev.task_id === 't_5998'
    && ev.runtime_submitted_at === T1_SQL
    && ev.consumed_at === null
    && parseTaskStageEvent({ type: 'new_reply', task_id: 't1' }) === null
    && parseTaskStageEvent({ type: 'task_stage', task_id: '', to: 'a', status: 'acked' }) === null);

  ck('taskStageMatchesConversation matches by to alias or shown task_id',
    ev !== null
    && taskStageMatchesConversation(ev, '主苹果运维鸽')
    && !taskStageMatchesConversation(ev, '其他节点')
    && taskStageMatchesConversation(ev, '其他节点', id => id === 't_5998'));
}

{
  // Monotonic full sequence: delivered → acked → running → runtime_submitted (stale status='acked') → consumed (stale status='acked')
  const overlays = new Map();
  let msgs: any[] = [{ task_id: 't_seq', status: 'delivered', created_at: T0_SQL, content: 'hello' }];

  const s1 = parseTaskStageEvent({ type: 'task_stage', task_id: 't_seq', from: 'u', to: 'a', status: 'acked', runtime_submitted_at: null, consumed_at: null })!;
  recordStageOverlay(overlays, s1);
  msgs = applyTaskStageToMessages(msgs, s1);
  ck('stage 1 acked updates status monotonically', msgs[0].status === 'acked');

  const s2 = parseTaskStageEvent({ type: 'task_stage', task_id: 't_seq', from: 'u', to: 'a', status: 'running', runtime_submitted_at: null, consumed_at: null })!;
  recordStageOverlay(overlays, s2);
  msgs = applyTaskStageToMessages(msgs, s2);
  ck('stage 2 running updates status', msgs[0].status === 'running');

  const s3 = parseTaskStageEvent({ type: 'task_stage', task_id: 't_seq', from: 'u', to: 'a', status: 'acked', runtime_submitted_at: T1_SQL, consumed_at: null })!;
  recordStageOverlay(overlays, s3);
  msgs = applyTaskStageToMessages(msgs, s3);
  ck('stage 3 runtime_submitted with stale status=acked preserves status=running and stamps runtime_submitted_at',
    msgs[0].status === 'running' && msgs[0].runtime_submitted_at === T1_SQL);

  const s4 = parseTaskStageEvent({ type: 'task_stage', task_id: 't_seq', from: 'u', to: 'a', status: 'acked', runtime_submitted_at: T1_SQL, consumed_at: T2_SQL })!;
  recordStageOverlay(overlays, s4);
  msgs = applyTaskStageToMessages(msgs, s4);
  ck('stage 4 consumed with stale status=acked preserves status=running and stamps consumed_at',
    msgs[0].status === 'running' && msgs[0].runtime_submitted_at === T1_SQL && msgs[0].consumed_at === T2_SQL);

  // Stale poll returning old snapshot must NOT regress timestamps
  const polledStale = [{ task_id: 't_seq', status: 'delivered', created_at: T0_SQL, content: 'hello' }];
  const overlaid = applyStageOverlaysToMessages(polledStale, overlays);
  ck('stale poll overlay preserves monotonic status & runtime timestamps (no backwards flicker)',
    overlaid[0].status === 'running' && overlaid[0].runtime_submitted_at === T1_SQL && overlaid[0].consumed_at === T2_SQL);

  // Terminal reply clears overlay and is never mutated by late task_stage
  const repliedPoll = [{ task_id: 't_seq', status: 'replied', result: 'done!', created_at: T0_SQL, content: 'hello' }];
  const afterReply = applyStageOverlaysToMessages(repliedPoll, overlays);
  const afterLate = applyTaskStageToMessages(afterReply, s4);
  ck('terminal reply ignores late task_stage and cleans overlay',
    afterReply[0].status === 'replied' && afterLate === afterReply && !overlays.has('t_seq'));
}

{
  // Shared SSE stream subscription via onConversationTaskStage
  const opened: any[] = [];
  const fakeOpen = (_cfg: any, netId: string, handlers: any) => {
    const s = { netId, handlers, closed: false };
    opened.push(s);
    return () => { s.closed = true; };
  };
  const seen: any[] = [];
  const off = onConversationTaskStage(
    { serverUrl: 'https://hub.test', token: 'utok_1', networkId: 'net_1' },
    '主苹果运维鸽',
    ev => seen.push(ev),
    { open: fakeOpen },
  );
  opened[0].handlers.onEvent({ type: 'task_stage', task_id: 't1', from: 'u', to: '主苹果运维鸽', status: 'acked', runtime_submitted_at: T1_SQL, consumed_at: null });
  opened[0].handlers.onEvent({ type: 'task_stage', task_id: 't2', from: 'u', to: '其他节点', status: 'acked', runtime_submitted_at: null, consumed_at: null });
  opened[0].handlers.onEvent({ type: 'new_reply', task_id: 't1', from: '主苹果运维鸽' });
  off();
  ck('onConversationTaskStage delivers matching task_stage events and cleans up',
    seen.length === 1 && seen[0].task_id === 't1' && opened[0].closed);
}

// ── 5. Wiring guards ──
{
  const chat = readFileSync(new URL('./ChatScreen.tsx', import.meta.url), 'utf8');
  const notice = readFileSync(new URL('./TaskExecutionNotice.tsx', import.meta.url), 'utf8');
  const i18nChat = readFileSync(new URL('./i18n-chat.ts', import.meta.url), 'utf8');
  ck('ChatScreen wires onConversationTaskStage and chatMode TaskExecutionNotice',
    chat.includes('onConversationTaskStage(')
    && chat.includes('<TaskExecutionNotice')
    && chat.includes('chatMode')
    && !chat.includes('fetchTaskInspection'));
  ck('TaskExecutionNotice supports chatMode staged copy & slow-start hint via i18n',
    notice.includes('resolveChatWaitingState')
    && notice.includes('chat.waiting.slowHint')
    && notice.includes('chat-waiting-stage-'));
  ck('i18n-chat defines all required #5998 waiting copy keys',
    i18nChat.includes("'chat.waiting.delivered'")
    && i18nChat.includes("'chat.waiting.starting'")
    && i18nChat.includes("'chat.waiting.startingGeneric'")
    && i18nChat.includes("'chat.waiting.thinking'")
    && i18nChat.includes("'chat.waiting.slowHint'")
    && i18nChat.includes('这类 AI 启动较慢，通常 10–30 秒'));
}

console.log(`\n${passed}/${total} passed`);
if (passed !== total) process.exit(1);
