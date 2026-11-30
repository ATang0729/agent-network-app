// #5427: 跨模块 Agent 与任务统计口径一致性单测（组织首页 vs 组织架构图 vs 服务器面板 + 任务仪表盘 vs 看板）。
// ck 风格自执行，由 scripts/run-tests.mjs 运行。
process.env.TZ = 'Asia/Shanghai';
import { readFileSync } from 'node:fs';
import { placeAgents, type AgentOrgData } from './agent-org-model';
import { buildClusters } from './live-org-model';
import { phoneDeptFacts, phoneSearch } from './org-phone-list';
import { buildStatusByAlias, isAgentLive, liveAgentsFromPlaced, showcaseColumns, showcaseStats, statusPriority } from './org-showcase-model';
import { applyAgentFilter, serverOverviewScopeNote, statusCards, summarize } from './server-stats';
import { fromHubStats, fromItems, parseHubStats } from './task-dashboard-model';
import { setLanguagePreference, t as tr } from './i18n';
import './i18n-tasks';
import type { Session } from './api';
import type { Requirement } from './requirements-model';

let p = 0, t = 0;
const ck = (name: string, cond: boolean, detail?: unknown) => {
  t++;
  if (cond) { p++; console.log('✅', name); }
  else console.log('❌', name, detail === undefined ? '' : JSON.stringify(detail));
};

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');

// ── 1. 同一份组织 + 会话数据：组织首页 / OrgShowcase / LiveOrgMap / 服务器面板四处联动核验 ──
{
  const fresh = new Date(Date.now() - 60_000).toISOString();
  const stale = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const orgData: AgentOrgData = {
    departments: [
      { id: 'tmai', name: 'TMAI', parent_id: null, leader_user_id: null, sort: 0 },
      { id: 'tmai-sub', name: 'TM子组', parent_id: 'tmai', leader_user_id: null, sort: 0 },
      { id: 'anet', name: 'ANet', parent_id: null, leader_user_id: null, sort: 1 },
    ],
    owners: [
      {
        userId: 'u1', username: 'alice', displayName: 'Alice', departmentId: 'tmai',
        agents: [
          // active 但实际离线（旧 0.2.617 静态口径会错算成「运行中」）
          { nodeId: 'n1', alias: 'tm-offline-active', departmentId: 'tmai', updatedAt: fresh, lifecycleState: 'active' },
          // 真实在线（working）
          { nodeId: 'n2', alias: 'tm-working', departmentId: 'tmai', updatedAt: fresh, lifecycleState: 'active' },
          // 子部门真实在线（idle），即使目录 updatedAt 较旧但会话实时在线
          { nodeId: 'n3', alias: 'tm-sub-idle', departmentId: 'tmai-sub', updatedAt: stale, lifecycleState: 'active' },
          // 异常状态（blocked）仍属在线非离线，且在需要关注里可见
          { nodeId: 'n4', alias: 'anet-blocked', departmentId: 'anet', updatedAt: fresh, lifecycleState: 'active' },
          // 会话内被移动过部门（placeAgents 后 demo=true）—— 组织首页与架构图均必须保留，不能从架构图消失
          { nodeId: 'n5', alias: 'anet-moved', departmentId: null, updatedAt: fresh, lifecycleState: 'active' },
        ],
      },
    ],
    unowned: [
      { nodeId: 'n6', alias: 'unowned-idle', departmentId: null, updatedAt: fresh, lifecycleState: 'active' },
      { nodeId: 'n7', alias: 'unowned-offline', departmentId: null, updatedAt: stale, lifecycleState: 'stopped' },
    ],
    directory: true,
    departmentsApi: true,
    agentDepartmentSupported: true,
  };

  // n5 在本次会话中由未归属移入 anet（row.demo === true）
  const placed = placeAgents(orgData, [{ nodeId: 'n5', departmentId: 'anet' }], { recentDays: 0 });
  const movedRow = placed.find(a => a.nodeId === 'n5');
  ck('precondition: moved agent carries demo=true while staying in placed', movedRow?.demo === true && movedRow?.departmentId === 'anet', movedRow);

  // /api/status 会话列表：
  // - 故意为 tm-working 放入一条排在后面的旧 offline 重复行，验证 buildStatusByAlias 不被旧 offline 覆盖
  // - 故意放入 2 条组织目录外的历史离线 / 守护进程会话，复现「服务器总数 > 组织总数，但在线数一致」场景
  const sessions: Session[] = [
    { alias: 'tm-offline-active', status: 'offline' } as Session,
    { alias: 'tm-working', status: 'working' } as Session,
    { alias: 'tm-working', status: 'offline' } as Session, // 旧重装残留的重复 offline 行
    { alias: 'tm-sub-idle', status: 'idle' } as Session,
    { alias: 'anet-blocked', status: 'blocked' } as Session,
    { alias: 'anet-moved', status: 'idle' } as Session,
    { alias: 'unowned-idle', status: 'idle' } as Session,
    { alias: 'unowned-offline', status: 'offline' } as Session,
    // 组织目录之外的额外已注册会话（例如离线守护进程 / 跨网络会话）
    { alias: 'daemon-host-1', status: 'offline' } as Session,
    { alias: 'other-net-node', status: 'offline' } as Session,
  ];

  const statusMap = buildStatusByAlias(sessions);
  ck('buildStatusByAlias: active working row beats trailing duplicate offline row', statusMap.get('tm-working') === 'working', statusMap.get('tm-working'));
  ck('statusPriority: blocked/error > working > idle > offline > empty',
    statusPriority('blocked') > statusPriority('working')
    && statusPriority('working') > statusPriority('idle')
    && statusPriority('idle') > statusPriority('offline')
    && statusPriority('offline') > statusPriority(''));

  // 视图 1：组织首页（PhoneChartCard + PhoneDepartmentList + phoneSearch）
  const homeTotal = placed.length;
  const homeRunning = placed.filter(a => isAgentLive(a, statusMap)).length;
  const homeTmai = phoneDeptFacts(placed, orgData, 'tmai', 3, statusMap);
  const homeAnet = phoneDeptFacts(placed, orgData, 'anet', 3, statusMap);
  const homeUnowned = phoneDeptFacts(placed, orgData, null, 3, statusMap);

  // 视图 2a：OrgShowcase（iOS/回退架构图）
  const showStats = showcaseStats(orgData, placed, null, statusMap);
  const showCols = showcaseColumns(orgData, placed, { statusByAlias: statusMap });
  const showTmai = showCols.find(c => c.dept.id === 'tmai')!;
  const showAnet = showCols.find(c => c.dept.id === 'anet')!;

  // 视图 2b：LiveOrgMap / LiveOrgMapNative（桌面 & 安卓/折叠屏活的组织图）
  const liveAgents = liveAgentsFromPlaced(placed, statusMap);
  const clusters = buildClusters(orgData.departments, liveAgents, null, 800, 600, { unassigned: '未归属', direct: '直属' });
  const chartTotal = liveAgents.length;
  const chartOnline = liveAgents.filter(a => a.online).length;
  const clusterTmai = clusters.find(c => c.id === 'tmai')!;
  const clusterAnet = clusters.find(c => c.id === 'anet')!;
  const clusterUnowned = clusters.find(c => c.id === '__unassigned__')!;

  // 严格一致性断言：组织首页 === OrgShowcase === LiveOrgMap/LiveOrgMapNative
  ck('组织首页 vs 架构图（全局总数）严格一致（含已移动的 demo 行）', homeTotal === 7 && showStats.agents === 7 && chartTotal === 7, { homeTotal, showAgents: showStats.agents, chartTotal });
  ck('组织首页 vs 架构图（全局运行中/在跑）严格一致（均为 5，排除 offline-active）', homeRunning === 5 && showStats.running === 5 && chartOnline === 5, { homeRunning, showRunning: showStats.running, chartOnline });
  ck('TMAI 部门（含子部门）在组织首页 / Showcase / 架构图三处严格一致（2/3）',
    homeTmai.count === 3 && homeTmai.running === 2
    && showTmai.total === 3 && showTmai.running === 2
    && clusterTmai.agents.length === 3 && clusterTmai.online === 2,
    { homeTmai, showTmai: { total: showTmai.total, running: showTmai.running }, clusterTmai: { total: clusterTmai.agents.length, online: clusterTmai.online } });
  ck('ANet 部门（含移动进来的 anet-moved）三处严格一致（2/2）',
    homeAnet.count === 2 && homeAnet.running === 2
    && showAnet.total === 2 && showAnet.running === 2
    && clusterAnet.agents.length === 2 && clusterAnet.online === 2,
    { homeAnet, showAnet: { total: showAnet.total, running: showAnet.running }, clusterAnet: { total: clusterAnet.agents.length, online: clusterAnet.online } });
  ck('未归属组在组织首页 / Showcase / 架构图三处严格一致（1/2）',
    homeUnowned.count === 2 && homeUnowned.running === 1
    && showStats.unassigned === 2
    && clusterUnowned.agents.length === 2 && clusterUnowned.online === 1,
    { homeUnowned, showUnassigned: showStats.unassigned, clusterUnowned: { total: clusterUnowned.agents.length, online: clusterUnowned.online } });

  // 搜索排序也走统一实时口径（tm-working 在线排在 tm-offline-active 前面）
  const searched = phoneSearch(orgData, placed, 'tm-', statusMap)!;
  ck('phoneSearch 按实时在线口径排序（在线排在 active+offline 之前）',
    searched.agents[0]?.alias === 'tm-sub-idle' && searched.agents[1]?.alias === 'tm-working' && searched.agents[2]?.alias === 'tm-offline-active',
    searched.agents.map(a => a.alias));

  // 视图 3：服务器 / Hub 面板
  const srv = summarize(sessions);
  const cards = statusCards(srv);
  const scopeNote = serverOverviewScopeNote(srv);
  ck('服务器面板在线数 = 5（与组织在线一致），总会话数 10 > 组织去重数 7', srv.online === 5 && srv.total === 10 && srv.working === 1 && srv.error === 1 && srv.idle === 3 && srv.offline === 5, srv);
  ck('服务器四张卡片点击筛选与 Agent 列表行数严格一致', cards.every(c => applyAgentFilter(sessions, c.filter).length === c.value));
  ck('服务器概览口径说明显式拆解已注册会话总数与在线子项（空闲 + 工作中 + 异常）',
    scopeNote.includes(`共 ${srv.total}`)
    && scopeNote.includes(`空闲 ${srv.idle}`)
    && scopeNote.includes(`工作中 ${srv.working}`)
    && scopeNote.includes(`异常 ${srv.error}`)
    && scopeNote.includes('未分部门'),
    scopeNote);
}

// ── 2. 视图 4：任务仪表盘「进行中」vs 看板首页 500 条分页 ──────────────────────────────────
{
  const NOW = Date.parse('2026-11-30T08:00:00Z');
  const mk = (id: string, column: Requirement['column'], archived = false): Requirement => ({
    id, name: `任务-${id}`, priority: 'normal', assignee: '', due: '', column,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-29T00:00:00Z',
    owner: null, participants: [], archived,
  });

  // 模拟生产大库：全库 700 张卡（438 进行中未归档、100 需求池、100 完成、12 废弃、50 已归档进行中），
  // 看板首屏仅截断加载前 500 张（其中 121 进行中）
  const boardSlice: Requirement[] = [
    ...Array.from({ length: 113 }, (_, i) => mk(`p${i}`, 'pool')),
    ...Array.from({ length: 121 }, (_, i) => mk(`d${i}`, 'doing')),
    ...Array.from({ length: 253 }, (_, i) => mk(`ok${i}`, 'done')),
    ...Array.from({ length: 13 }, (_, i) => mk(`ab${i}`, 'abandoned')),
  ];
  const fullRepo: Requirement[] = [
    ...boardSlice,
    ...Array.from({ length: 317 }, (_, i) => mk(`d_more_${i}`, 'doing')),
    ...Array.from({ length: 50 }, (_, i) => mk(`d_arch_${i}`, 'doing', true)),
  ];

  const boardDoing = boardSlice.filter(r => r.column === 'doing' && !r.archived).length;
  const dashClient = fromItems(fullRepo, 'week', NOW);
  const hubParsed = parseHubStats({
    ok: true,
    totals: { done: 253, done_approx: 0, created: 700, created_done: 253, completion_rate: 253 / 700, doing: 438, pool: 113 },
    daily: [], by_project: [], by_completer: [], unattributed: 0, recent: [],
  })!;
  const dashHub = fromHubStats(hubParsed, NOW);

  ck('看板首屏 500 条分页里进行中 = 121；全库未归档进行中 = 438（排除 50 条已归档 doing 与非 doing 列）',
    boardSlice.length === 500 && boardDoing === 121 && dashClient.doing === 438 && dashHub.doing === 438,
    { boardDoing, clientDoing: dashClient.doing, hubDoing: dashHub.doing });
  setLanguagePreference('zh');
  const zhNote = tr('dash.doingNote');
  const zhShort = tr('dash.doingNoteShort');
  setLanguagePreference('en');
  const enNote = tr('dash.doingNote');
  const enShort = tr('dash.doingNoteShort');
  ck('仪表盘桌面与手机均提供中英文「全库未归档」消歧副标题文案',
    zhNote.includes('全库未归档') && zhNote.includes('看板')
    && zhShort.includes('全库未归档')
    && /unarchived/i.test(enNote) && /unarchived/i.test(enShort),
    { zhNote, zhShort, enNote, enShort });
}

// ── 3. 源码接线守卫 ──────────────────────────────────────────────────────────────────────────
{
  const orgScreen = read('./AgentOrgScreen.tsx');
  const mapWeb = read('./LiveOrgMap.tsx');
  const mapNative = read('./LiveOrgMapNative.tsx');
  const serverScreen = read('./ServerScreen.tsx');
  const dashScreen = read('./TaskDashboard.tsx');

  ck('AgentOrgScreen 使用 buildStatusByAlias 并向 LiveOrgMap / LiveOrgMapNative 透传 initialStatus + onStatusUpdate',
    orgScreen.includes('setStatusByAlias(buildStatusByAlias(res?.sessions))')
    && orgScreen.includes('initialStatus={p.phone ? statusByAlias : undefined} onStatusUpdate={p.phone ? setStatusByAlias : undefined}')
    && orgScreen.includes('phoneSearch(p.data, p.placed, query, p.statusByAlias)'));
  ck('LiveOrgMap 复用 buildStatusByAlias + liveAgentsFromPlaced（不再过滤 !a.demo 或复制内联口径）',
    mapWeb.includes('buildStatusByAlias(st.sessions)')
    && mapWeb.includes('liveAgentsFromPlaced(p.placed, status)')
    && !mapWeb.includes('filter(a => !a.demo)'));
  ck('LiveOrgMapNative 复用 buildStatusByAlias + liveAgentsFromPlaced（不再过滤 !a.demo 或复制内联口径）',
    mapNative.includes('buildStatusByAlias(st.sessions)')
    && mapNative.includes('liveAgentsFromPlaced(p.placed, status)')
    && !mapNative.includes('filter(a => !a.demo)'));
  ck('ServerScreen 渲染 serverOverviewScopeNote 口径说明（testID="server-overview-scope"）',
    serverScreen.includes('testID="server-overview-scope"') && serverScreen.includes('serverOverviewScopeNote(stats)'));
  ck('TaskDashboard 手机端 PhoneKpi 展示 dash.doingNoteShort 口径提示',
    dashScreen.includes("note={tr('dash.doingNoteShort')}") && dashScreen.includes('testID={`${testID}-note`}'));
}

console.log(`\ncross-module-stats-consistency: ${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
