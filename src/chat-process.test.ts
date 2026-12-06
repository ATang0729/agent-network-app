// #5996 PR-B — 聊天页统一「过程」组件纯逻辑单测（双数据源、60ms 合帧、零内部词、3 步折叠、stdout 截断、控制降级人话、跨账号隔离）
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  activateChatProcessScope,
  buildRemoteProcessTurn,
  clearAllChatProcessHistory,
  createEmptyProcessTurn,
  createProcessEventBatcher,
  describeProcessControlDegrade,
  finalizeProcessTurn,
  formatCompletedSummary,
  formatRunningSummary,
  getProcessTurnHistory,
  humanizeProcessPhase,
  humanizeToolLabel,
  MAX_STEPS_PER_TURN,
  PROCESS_FRAME_MS,
  PROCESS_MISSING_LABEL,
  reduceLocalIpcEvent,
  resolveProcessStopRoute,
  saveProcessTurnHistory,
  selectVisibleRunningSteps,
  sliceStdoutTail,
  stripInternalProcessJargon,
} from './chat-process';
import type { LocalIpcEvent } from './local-ipc';

let pass = 0;
let total = 0;
const ck = (name: string, cond: boolean, detail?: unknown) => {
  total++;
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    console.error(`  ✗ ${name}`, detail ?? '');
  }
};

console.log('chat-process (#5996 PR-B 聊天页统一过程组件)');

const FORBIDDEN_JARGON = ['phase', 'session/load', 'ACP', 'tool_start', 'tool_end', 'text_delta', 'turn_state'];
const hasNoJargon = (s: string) => FORBIDDEN_JARGON.every(w => !s.toLowerCase().includes(w.toLowerCase()));

// 1. 零内部词人话映射（阶段 + 工具 + 控制降级）
{
  const p1 = humanizeProcessPhase('spawning', 'Antigravity');
  const p2 = humanizeProcessPhase('loading_session', 'Antigravity');
  const p3 = humanizeProcessPhase('thinking', 'Claude');
  const t1 = humanizeToolLabel('read_file', { path: '/Users/alice/work/src/a.ts' }, true);
  const t2 = humanizeToolLabel('run_command', { command: 'npm test' }, true);
  const t3 = humanizeToolLabel('edit_file', { args: { file_path: '/home/u/app/b.tsx' } }, false);

  ck('阶段文案全部人话且零内部词',
    p1 === '正在启动 Antigravity'
    && p2 === '正在恢复对话上下文'
    && p3 === '正在思考…'
    && [p1, p2, p3].every(hasNoJargon));

  ck('工具文案只取文件名、不泄绝对路径且零内部词',
    t1 === '正在读取文件 a.ts'
    && !t1.includes('/Users/')
    && t2 === '正在运行命令'
    && t3 === '编辑文件 b.tsx'
    && !t3.includes('/home/')
    && [t1, t2, t3].every(hasNoJargon));

  const d1 = describeProcessControlDegrade('not_supported');
  const d2 = describeProcessControlDegrade('no_active_turn');
  const d3 = describeProcessControlDegrade('rate_limited');
  ck('控制降级提示准确说人话（not_supported / no_active_turn / rate_limited）',
    d1 === '这个 AI 不支持在本机打断，可以在聊天里点停止'
    && d2 === '当前没有正在进行的回合'
    && d3 === '操作太频繁，请稍后再试'
    && [d1, d2, d3].every(hasNoJargon));

  ck('stripInternalProcessJargon 清除内部协议词',
    hasNoJargon(stripInternalProcessJargon('ACP session/load phase tool_start text_delta 正在处理')));
}

// 2. 本机 IPC 细粒度事件归约：启动 → 思考 → 工具调用(起止+耗时) → stdout → text_delta → dropped → 完成收起
{
  const t0 = 1_700_000_000_000;
  let turn = createEmptyProcessTurn({
    taskId: 't_local_1',
    source: 'local_ipc',
    runtime: 'antigravity-acp',
    startedAtMs: t0,
  });

  const events: LocalIpcEvent[] = [
    { seq: 1, ts: new Date(t0 + 200).toISOString(), taskId: 't_local_1', kind: 'phase', data: { phase: 'spawning' } },
    { seq: 2, ts: new Date(t0 + 1500).toISOString(), taskId: 't_local_1', kind: 'thinking', data: { delta: '先查看目标文件结构。' } },
    { seq: 3, ts: new Date(t0 + 2000).toISOString(), taskId: 't_local_1', kind: 'tool_start', data: { call_id: 'c1', name: 'read_file', path: '/work/src/a.ts', args: { path: 'src/a.ts' } } },
    { seq: 4, ts: new Date(t0 + 2800).toISOString(), taskId: 't_local_1', kind: 'tool_end', data: { call_id: 'c1', name: 'read_file', ok: true, output: 'export const ok = true;' } },
    { seq: 5, ts: new Date(t0 + 3500).toISOString(), taskId: 't_local_1', kind: 'tool_start', data: { call_id: 'c2', name: 'run_command', args: { cmd: 'npm test' } } },
    { seq: 6, ts: new Date(t0 + 4000).toISOString(), taskId: 't_local_1', kind: 'stdout', data: { chunk: 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n' } },
    { seq: 7, ts: new Date(t0 + 5200).toISOString(), taskId: 't_local_1', kind: 'tool_end', data: { call_id: 'c2', name: 'run_command', ok: true, duration_ms: 1700, output: 'all green' } },
    { seq: 8, ts: new Date(t0 + 6000).toISOString(), taskId: 't_local_1', kind: 'dropped', data: { count: 4 } },
    { seq: 9, ts: new Date(t0 + 7000).toISOString(), taskId: 't_local_1', kind: 'text_delta', data: { delta: '已定位并修复完成。' } },
  ];

  for (const ev of events) {
    turn = reduceLocalIpcEvent(turn, ev, { runtime: 'antigravity-acp' });
  }

  const runningSummary = formatRunningSummary(turn, t0 + 12_000);
  ck('运行中汇总行符合 DeepSeek 风格（含步骤数与秒数，零内部词）',
    runningSummary.includes('正在回复…')
    && runningSummary.includes('个步骤')
    && runningSummary.includes('12s')
    && hasNoJargon(runningSummary), runningSummary);

  const visible3 = selectVisibleRunningSteps(turn.steps, false);
  const visibleAll = selectVisibleRunningSteps(turn.steps, true);
  ck('运行中默认最多露出最近 3 步，其余自动折叠',
    visible3.visibleSteps.length === 3
    && visible3.hiddenCount === turn.steps.length - 3
    && visibleAll.hiddenCount === 0
    && visibleAll.visibleSteps.length === turn.steps.length);

  const stdoutStep = turn.steps.find(s => s.kind === 'stdout');
  const tail6 = sliceStdoutTail(stdoutStep?.detail ?? '', false);
  const fullOut = sliceStdoutTail(stdoutStep?.detail ?? '', true);
  ck('stdout 默认仅展示末尾 6 行并支持展开全部',
    tail6.truncated === true
    && tail6.totalLines === 8
    && tail6.text.split('\n').length === 6
    && tail6.text.startsWith('line3')
    && fullOut.truncated === false
    && fullOut.text.startsWith('line1'));

  const readTool = turn.steps.find(s => s.toolCallId === 'c1');
  const cmdTool = turn.steps.find(s => s.toolCallId === 'c2');
  ck('工具调用记录名称、完成态、耗时与可展开参数/输出',
    readTool?.label === '读取文件 a.ts'
    && readTool?.status === 'done'
    && readTool?.durationMs === 800
    && Boolean(readTool?.argsSummary)
    && readTool?.outputSummary === 'export const ok = true;'
    && cmdTool?.durationMs === 1700);

  // 完成态自动收起文案
  const doneTurn = reduceLocalIpcEvent(turn, {
    seq: 10,
    ts: new Date(t0 + 18_000).toISOString(),
    taskId: 't_local_1',
    kind: 'turn_state',
    data: { state: 'completed' },
  });
  const doneSummary = formatCompletedSummary(doneTurn);
  ck('完成后生成一行灰字收起摘要「已思考 18 秒 · N 个步骤」',
    doneTurn.status === 'completed'
    && doneSummary === `已思考 18 秒 · ${doneTurn.steps.length} 个步骤`, doneSummary);
}

// 3. 远程 task_stage 回退数据源共用同一模型与人话文案
{
  const t0 = Date.UTC(2026, 11, 6, 16, 0, 0);
  const remoteTurn = buildRemoteProcessTurn({
    taskId: 't_remote_1',
    waiting: { stage: 'starting', runtimeName: 'Antigravity', showSlowHint: true, elapsedMs: 6500 },
    task: {
      created_at: '2026-12-06 16:00:00',
      delivered_at: '2026-12-06 16:00:00',
      runtime_submitted_at: '2026-12-06 16:00:01',
    },
    nowMs: t0 + 6500,
  });
  ck('远程 task_stage 无感映射为同一过程模型（含慢启动温和提示）',
    remoteTurn.source === 'remote_stage'
    && remoteTurn.headline === '正在启动 Antigravity'
    && remoteTurn.slowStartHint === true
    && remoteTurn.steps.length === 2
    && hasNoJargon(formatRunningSummary(remoteTurn, t0 + 6500)));
}

// 4. 60ms 帧节流合并器：高频 text_delta + stdout 合帧，turn_state 立即刷出
{
  let scheduledFn: (() => void) | null = null;
  let scheduledDelay = -1;
  const batches: LocalIpcEvent[][] = [];
  const batcher = createProcessEventBatcher(
    b => batches.push(b),
    PROCESS_FRAME_MS,
    {
      setTimeout: (fn, ms) => {
        scheduledFn = fn;
        scheduledDelay = ms;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => { scheduledFn = null; },
    },
  );
  for (let i = 1; i <= 50; i++) {
    batcher.push({ seq: i, ts: '', taskId: 't1', kind: i % 2 === 0 ? 'stdout' : 'text_delta', data: { delta: 'x', chunk: 'y' } });
  }
  ck('50 条高频 text_delta/stdout 合并为单次 60ms 帧回调',
    batches.length === 0 && scheduledDelay === 60 && scheduledFn !== null);
  scheduledFn!();
  ck('到达 60ms 帧窗口后一次性交付 50 条事件',
    batches.length === 1 && batches[0]!.length === 50);

  // turn_state 立即刷出，不等 60ms
  batcher.push({ seq: 51, ts: '', taskId: 't1', kind: 'turn_state', data: { state: 'completed' } });
  ck('turn_state 终态立即刷出以零延迟收起',
    batches.length === 2 && batches[1]!.length === 1);
  batcher.dispose();
}

// 5. 步骤上限裁剪 + 跨账号作用域隔离 + 重启后缺失显示「过程记录未保留」（不落盘原文）
{
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  clearAllChatProcessHistory();

  let bigTurn = createEmptyProcessTurn({ taskId: 't_cap', source: 'local_ipc', startedAtMs: 1000 });
  for (let i = 0; i < MAX_STEPS_PER_TURN + 15; i++) {
    bigTurn = reduceLocalIpcEvent(bigTurn, {
      seq: i + 1,
      ts: '',
      taskId: 't_cap',
      kind: 'tool_start',
      data: { call_id: `c_${i}`, name: 'read_file', path: `f${i}.ts` },
    });
  }
  const doneBig = finalizeProcessTurn(bigTurn, 'completed', 5000);
  ck('单回合步骤数受硬上限约束，防止长任务内存膨胀',
    doneBig.steps.length <= MAX_STEPS_PER_TURN);

  activateChatProcessScope('scope_A');
  saveProcessTurnHistory('scope_A', 'agent1', doneBig);
  ck('当前会话命中内存过程历史，且 localStorage 仅存 taskId 索引不存原文',
    getProcessTurnHistory('scope_A', 'agent1', 't_cap')?.steps.length === doneBig.steps.length
    && ![...store.values()].some(v => v.includes('读取文件')));

  // 切账号清空内存 → scope_B 不可见 scope_A
  activateChatProcessScope('scope_B');
  ck('切账号后旧账号过程记录立即清空零串话',
    getProcessTurnHistory('scope_B', 'agent1', 't_cap') === null);

  // 模拟重启（内存清空，仅留 taskId 索引）→ 缺失时返回 historyMissing +「过程记录未保留」
  activateChatProcessScope('scope_A');
  const afterRestart = getProcessTurnHistory('scope_A', 'agent1', 't_cap');
  ck('重启后过程缺失时优雅显示「过程记录未保留」（不留空白）',
    afterRestart?.historyMissing === true
    && formatCompletedSummary(afterRestart) === PROCESS_MISSING_LABEL);

  clearAllChatProcessHistory();
}

// 6. 源码接线与范围守卫（PR-B 仅改 src/，严格不碰 src-tauri/）
{
  const root = join(import.meta.dir, '..');
  const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
  const chat = read('src/ChatScreen.tsx');
  const panel = read('src/ChatProcessPanel.tsx');
  const agents = read('src/AgentsScreen.tsx');
  const settings = read('src/SettingsScreen.tsx');

  ck('ChatScreen 接入统一 ChatProcessPanel、本机 local-ipc 订阅/60ms 合帧/打断降级与远程 task_stage 回退',
    chat.includes('<ChatProcessPanel')
    && chat.includes('connectLocalIpc(')
    && chat.includes('subscribeLocalIpcEvents(')
    && chat.includes('disconnectLocalIpc(')
    && chat.includes('createProcessEventBatcher(')
    && chat.includes('buildRemoteProcessTurn(')
    && chat.includes('interruptLocalIpc(')
    && chat.includes('describeProcessControlDegrade('));

  ck('ChatProcessPanel 具备运行中自动展开/完成后自动收起、最近 3 步折叠、工具展开、stdout 展开全部与缺失占位',
    panel.includes('selectVisibleRunningSteps(')
    && panel.includes('sliceStdoutTail(')
    && panel.includes('formatRunningSummary(')
    && panel.includes('formatCompletedSummary(')
    && panel.includes('chat-process-show-earlier')
    && panel.includes('chat-process-missing')
    && panel.includes('wasRunning && !isRunning'));

  ck('远程节点过程面板在可打断时与输入栏共用同一 Hub 停止通道，本机优先走 IPC，断连时平滑回退',
    resolveProcessStopRoute({ source: 'local_ipc', localIpcConnected: true, canHubInterrupt: true }) === 'local_ipc'
    && resolveProcessStopRoute({ source: 'remote_stage', localIpcConnected: false, canHubInterrupt: true }) === 'remote_hub'
    && resolveProcessStopRoute({ source: 'remote_stage', localIpcConnected: true, canHubInterrupt: true }) === 'remote_hub'
    && resolveProcessStopRoute({ source: 'remote_stage', localIpcConnected: false, canHubInterrupt: false }) === 'none'
    && resolveProcessStopRoute({ source: 'local_ipc', localIpcConnected: false, canHubInterrupt: true }) === 'remote_hub'
    && resolveProcessStopRoute({ source: 'local_ipc', localIpcConnected: false, canHubInterrupt: false }) === 'none');

  ck('ChatScreen 过程面板停止按钮在远程节点上复用 pressInterrupt 与 interrupt 状态（与输入栏停止同一通道）',
    chat.includes('resolveProcessStopRoute(')
    && chat.includes("stopRoute === 'remote_hub'")
    && chat.includes('? pressInterrupt')
    && chat.includes('stopState={processStopState}')
    && chat.includes('stopEnabled={processStopEnabled}'));

  ck('ChatProcessPanel 运行中停止按钮与 ComposerStopButton 保持同一视觉与状态语义（stopButtonPresentation + stop 图标 + 语义色）',
    panel.includes('stopButtonPresentation(')
    && panel.includes('colors.failed')
    && panel.includes('name="stop"')
    && panel.includes('t(stopView.labelKey)'));

  ck('切账号/切网/登出均同步清理 local-ipc 作用域与本地过程状态',
    chat.includes('activateLocalIpcScope(localChatScope)')
    && chat.includes('activateChatProcessScope(localChatScope)')
    && agents.includes('activateLocalIpcScope(localScope)')
    && agents.includes('activateChatProcessScope(localScope)')
    && settings.includes('activateLocalIpcScope(null)')
    && settings.includes('clearAllChatProcessHistory()'));
}

console.log(`${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
