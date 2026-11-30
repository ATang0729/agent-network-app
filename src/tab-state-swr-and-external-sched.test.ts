// #5428: 跨 Tab 状态保留、组织/定时 SWR 内存缓存（含切网/退后台清理）与机器定时 0 计划未上报节点折叠分组单测。
// ck 风格自执行，由 scripts/run-tests.mjs 运行。
import { readFileSync } from 'node:fs';
import { agentQueryScope, agentTabReturnScreen, rememberAgentPane } from './nav-chrome';
import { clearWarmResumeState, recallAgentQuery, rememberAgentQuery } from './warm-resume-state';
import {
  __resetSwrCaches,
  clearSwrMemoryCaches,
  peekExternalSchedules,
  peekOrgStatus,
  peekSchedules,
  rememberExternalSchedules,
  rememberOrgStatus,
  rememberSchedules,
  trimSwrMemoryCaches,
} from './swr-cache';
import {
  externalEnabledChips,
  externalSchedulesMatching,
  externalSilentNodeList,
  externalSilentNodes,
  filterExternalNodes,
} from './scheduled-view-model';
import type { HubNodeExternalSchedules } from './api';

let p = 0, t = 0;
const ck = (name: string, cond: boolean, detail?: unknown) => {
  t++;
  if (cond) { p++; console.log('✅', name); }
  else console.log('❌', name, detail === undefined ? '' : JSON.stringify(detail));
};

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');

// ── 1. 跨 Tab 保留 Agent 搜索词与选中会话（twoPane + desktop，切账号/切网严格隔离清理） ──
{
  clearWarmResumeState();
  const scopeA = agentQueryScope({ serverUrl: 'https://hub.example', networkId: 'net_a', profileId: 'p1' });
  const scopeB = agentQueryScope({ serverUrl: 'https://hub.example', networkId: 'net_b', profileId: 'p1' });
  const scopeC = agentQueryScope({ serverUrl: 'https://hub.example', networkId: 'net_a', profileId: 'p2' });

  rememberAgentQuery(scopeA, '通信鸽');
  ck('搜索词跨 Tab 保留在同一 scope', recallAgentQuery(scopeA) === '通信鸽');
  ck('不同网络 / 不同账号互不串搜索词', recallAgentQuery(scopeB) === '' && recallAgentQuery(scopeC) === '');

  // LRU 上限（最多保留 4 个 scope）
  rememberAgentQuery('s1', 'q1');
  rememberAgentQuery('s2', 'q2');
  rememberAgentQuery('s3', 'q3');
  rememberAgentQuery('s4', 'q4');
  rememberAgentQuery('s5', 'q5');
  ck('搜索词缓存有界（LRU 淘汰最早的 scope）', recallAgentQuery('s1') === '' && recallAgentQuery('s5') === 'q5');

  // 登出 / 切号清理
  clearWarmResumeState();
  ck('clearWarmResumeState 清空所有搜索词记忆', recallAgentQuery('s5') === '' && recallAgentQuery(scopeA) === '');

  // twoPane 与 desktop 从组织/定时返回 Agent 均还原会话；phone 单栏仍回列表
  const chat = { name: 'chat', alias: '通信鸽3号' };
  ck('twoPane 从组织回 Agent 还原选中会话', agentTabReturnScreen('agents', 'org', 'twoPane', chat) === chat);
  ck('desktop 从组织/定时回 Agent 还原选中会话',
    agentTabReturnScreen('agents', 'org', 'desktop', chat) === chat
    && agentTabReturnScreen('agents', 'scheduled', 'desktop', chat) === chat);
  ck('phone 单栏从组织回 Agent 仍回列表', agentTabReturnScreen('agents', 'org', 'phone', chat)?.name === 'agents');

  // 冷启/热恢复直接落在 chat 上时，首次挂载即记入 rememberAgentPane；切网时仍标 stale 防跨网泄漏
  const coldMem = rememberAgentPane(null, scopeA, chat);
  ck('首次挂载已在会话页时立即记入 pane memory', coldMem.screen === chat && coldMem.stale === null, coldMem);
  const switchedMem = rememberAgentPane(coldMem, scopeB, chat);
  ck('切换网络时清空旧会话并标记 stale 防跨网串号', switchedMem.screen === null && switchedMem.stale === chat, switchedMem);
}

// ── 2. 组织状态 & 定时任务轻量 SWR 内存缓存（命中、隔离、有界 LRU、切账号与退后台清理） ──
{
  __resetSwrCaches();
  const sA = 'p1|https://hub.example|net_a';
  const sB = 'p1|https://hub.example|net_b';
  const sC = 'p2|https://hub.example|net_c';

  // 组织实时状态 SWR
  rememberOrgStatus(sA, new Map([['alpha', 'working'], ['beta', 'offline']]));
  const hitStatus = peekOrgStatus(sA);
  ck('组织实时状态 SWR 同步命中且返回拷贝', hitStatus?.get('alpha') === 'working' && hitStatus?.get('beta') === 'offline');
  ck('组织实时状态按 scope 隔离', peekOrgStatus(sB) === null);
  rememberOrgStatus(sB, new Map([['b1', 'idle']]));
  rememberOrgStatus(sC, new Map([['c1', 'idle']]));
  ck('组织实时状态 SWR 有界 LRU（≤2）', peekOrgStatus(sA) === null && peekOrgStatus(sB)?.get('b1') === 'idle' && peekOrgStatus(sC)?.get('c1') === 'idle');

  // Hub 定时任务 SWR
  rememberSchedules(sA, { items: [{ schedule_id: 'sch_1' }], nodes: [{ node_id: 'n1', alias: 'alpha' }] });
  const hitHub = peekSchedules<{ schedule_id: string }, { node_id: string; alias: string }>(sA);
  ck('Hub 定时任务 SWR 同步命中', hitHub?.items.length === 1 && hitHub.items[0].schedule_id === 'sch_1' && hitHub.nodes.length === 1);
  ck('Hub 定时任务 SWR 跨网不串号', peekSchedules(sB) === null);
  rememberSchedules(sB, { items: [{ schedule_id: 'sch_2' }], nodes: [] });
  rememberSchedules(sC, { items: [{ schedule_id: 'sch_3' }], nodes: [] });
  ck('Hub 定时任务 SWR 有界 LRU（≤2）', peekSchedules(sA) === null && peekSchedules(sB) !== null && peekSchedules(sC) !== null);

  // 机器定时任务 SWR
  rememberExternalSchedules(sA, { external: [{ node_id: 'n1', alias: 'alpha', schedules: [] }], openIntents: { 'n1:1': { intent_id: 'i1' } } });
  const hitExt = peekExternalSchedules<{ node_id: string }, { intent_id: string }>(sA);
  ck('机器定时 SWR 同步命中（含在途意向）', hitExt?.external.length === 1 && hitExt.openIntents['n1:1']?.intent_id === 'i1');
  ck('机器定时 SWR 跨网不串号', peekExternalSchedules(sB) === null);

  // 退后台 trim 与切账号 clear 均释放内存镜像
  trimSwrMemoryCaches();
  ck('trimSwrMemoryCaches 释放组织状态与定时 SWR 内存镜像',
    peekOrgStatus(sB) === null && peekSchedules(sB) === null && peekExternalSchedules(sA) === null);

  rememberOrgStatus(sA, new Map([['a', 'idle']]));
  rememberSchedules(sA, { items: [{ id: 1 }], nodes: [] });
  rememberExternalSchedules(sA, { external: [{ id: 1 }], openIntents: {} });
  clearSwrMemoryCaches();
  ck('clearSwrMemoryCaches（切号/登出）清空全部定时与组织状态 SWR 缓存',
    peekOrgStatus(sA) === null && peekSchedules(sA) === null && peekExternalSchedules(sA) === null);
}

// ── 3. 机器上的定时：0 计划 + 未上报节点收拢至默认折叠的次级分组 ──────────────────────────
{
  const silentNodes: HubNodeExternalSchedules[] = [
    { node_id: 'n_b', alias: '节点乙', observed_at: '2026-10-27T01:00:00Z', error: null, schedules: [] },
    { node_id: 'n_a', alias: '节点甲', observed_at: '2026-10-27T02:00:00Z', error: 'timeout', schedules: [] },
  ];
  const matching = externalSchedulesMatching(silentNodes, {});
  const chips = externalEnabledChips(matching, 'all');
  const visible = filterExternalNodes(silentNodes, { enabled: 'all' });
  const silentList = externalSilentNodeList(silentNodes, { enabled: 'all' });

  ck('0 计划时顶部芯片为 全部 0 / 启用 0 / 停用 0，且主列表 0 张卡（语义严格一致）',
    chips.map(c => `${c.label}:${c.count}`).join(',') === '全部:0,启用:0,停用:0' && visible.length === 0,
    { chips, visibleCount: visible.length });
  ck('未上报节点收拢进 externalSilentNodeList（按别名稳定排序），且计数等于 externalSilentNodes',
    silentList.length === 2
    && silentList.map(n => n.node_id).join(',') === 'n_a,n_b'
    && externalSilentNodes(silentNodes, { enabled: 'all' }) === 2,
    silentList.map(n => n.node_id));
  ck('选定具体节点或启用筛选时，不重复进入未上报次级折叠组',
    externalSilentNodeList(silentNodes, { nodeId: 'n_a', enabled: 'all' }).length === 0
    && externalSilentNodeList(silentNodes, { query: 'backup', enabled: 'all' }).length === 0
    && externalSilentNodeList(silentNodes, { enabled: 'enabled' }).length === 0);
}

// ── 4. 源码接线守卫 ──────────────────────────────────────────────────────────────────────────
{
  const app = read('../App.tsx');
  const agents = read('./AgentsScreen.tsx');
  const org = read('./AgentOrgScreen.tsx');
  const sched = read('./ScheduledTasksScreen.tsx');

  ck('App.tsx DesktopWorkspace 切回 Agent 复用 onNavPress 保留会话',
    app.includes("onSelectAgentsTab={() => onNavPress('agents')}")
    && app.includes("if (tab.key === 'agents' && onSelectAgentsTab) onSelectAgentsTab();"));
  ck('AgentsScreen 搜索词走 warm-resume-state（随切号/登出自动清理）',
    agents.includes('recallAgentQuery(queryScope)') && agents.includes('rememberAgentQuery(queryScope, q)'));
  ck('AgentOrgScreen 接入组织实时状态 SWR 内存缓存（peekOrgStatus / rememberOrgStatus）',
    org.includes('peekOrgStatus(statusScope)') && org.includes('rememberOrgStatus(statusScope, next)'));
  ck('ScheduledTasksScreen 接入 Hub + 机器定时双路 SWR 内存缓存并在切 scope 时重置防串号',
    sched.includes('peekSchedules<HubScheduledTask, HubNode>(cacheScope)')
    && sched.includes('peekExternalSchedules<HubNodeExternalSchedules, HubExternalScheduleEditIntent>(cacheScope)')
    && sched.includes('rememberSchedules(cacheScope, { items: nextItems, nodes: nextNodes })')
    && sched.includes('rememberExternalSchedules(cacheScope, { external: rows, openIntents: nextIntents })'));
  ck('ScheduledTasksScreen 未上报计划节点默认折叠（showSilentNodes=false），点击可展开查看',
    sched.includes('const [showSilentNodes, setShowSilentNodes] = useState(false);')
    && sched.includes('testID="external-silent-nodes"')
    && sched.includes('accessibilityState={{ expanded: showSilentNodes }}')
    && sched.includes('testID="external-silent-nodes-list"'));
}

console.log(`\ntab-state-swr-and-external-sched: ${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
