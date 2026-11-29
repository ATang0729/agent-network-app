// 项目大目标与方向文档的纯逻辑与接线测试。
//   run: bun src/project-doc-model.test.ts
import { readFileSync } from 'node:fs';
import type { Requirement, RequirementProject } from './requirements-model';
import type { RequirementPerson } from './requirement-people';
import { projectFromHub } from './requirements-hub';
import {
  buildProjectGoalBroadcast,
  DEFAULT_PROJECT_DOC_TEMPLATE,
  hubSupportsProjectDoc,
  projectParticipantNodes,
} from './project-doc-model';

let passed = 0;
let total = 0;
const ck = (name: string, cond: boolean) => {
  total += 1;
  if (cond) passed += 1;
  else console.log('❌', name);
};

// 1) 老 Hub / 新 Hub 能力探测
ck('legacy projects without goal/hasDoc hide project doc UI', !hubSupportsProjectDoc([
  { id: 'proj_1', name: 'ANet', color: '#2563eb', sort: 0, archived: false },
]));
ck('new Hub projects exposing goal/hasDoc enable project doc UI', hubSupportsProjectDoc([
  { id: 'proj_1', name: 'ANet', color: '#2563eb', sort: 0, archived: false, goal: null, hasDoc: false },
]));

// 2) projectFromHub 解析新字段
const parsed = projectFromHub({
  id: 'proj_1',
  name: 'ANet',
  color: '#16a34a',
  sort: 1,
  archived: false,
  parentId: 'proj_root',
  goal: '打造稳定高效的多 Agent 协同网络',
  hasDoc: true,
  doc: '## 方向\n- 做好任务与文档对齐',
  docUpdatedAt: '2026-11-28T14:00:00.000Z',
  parentGoal: '全局北极星',
});
ck('projectFromHub parses goal, hasDoc, doc, docUpdatedAt, parentGoal, and parentId',
  !!parsed
  && parsed.goal === '打造稳定高效的多 Agent 协同网络'
  && parsed.hasDoc === true
  && parsed.doc?.includes('方向')
  && parsed.docUpdatedAt === '2026-11-28T14:00:00.000Z'
  && parsed.parentGoal === '全局北极星'
  && parsed.parentId === 'proj_root');

// 3) 参与项目节点筛选：只看该项目未归档的 pool/doing 任务，去重并按活跃任务数排序
const people: RequirementPerson[] = [
  { kind: 'node', id: 'n_1', networkId: 'net_1', name: '通信欧' },
  { kind: 'node', id: 'n_2', networkId: 'net_1', name: '通信客户端欧' },
  { kind: 'node', id: 'n_3', networkId: 'net_1', name: '通信Dash欧' },
  { kind: 'user', id: 'u_1', networkId: 'net_1', name: 'admin' },
];
const mkReq = (over: Partial<Requirement>): Requirement => ({
  id: 'req_x', name: 'task', priority: 'normal', assignee: '', due: '', column: 'doing', createdAt: '', projectId: 'proj_anet',
  ...over,
});
const items: Requirement[] = [
  mkReq({ id: 'r1', column: 'doing', agentOwner: { kind: 'node', id: 'n_1' }, participants: [{ kind: 'node', id: 'n_2' }, { kind: 'user', id: 'u_1' }] }),
  mkReq({ id: 'r2', column: 'pool', agentOwner: { kind: 'node', id: 'n_1' } }),
  mkReq({ id: 'r3', column: 'done', agentOwner: { kind: 'node', id: 'n_3' } }), // done 不计入活跃参与节点
  mkReq({ id: 'r4', column: 'doing', projectId: 'proj_other', agentOwner: { kind: 'node', id: 'n_3' } }), // 别的项目不计入
  mkReq({ id: 'r5', column: 'doing', archived: true, agentOwner: { kind: 'node', id: 'n_3' } }), // 归档卡不计入
];
const nodes = projectParticipantNodes(items, people, 'proj_anet');
ck('participant nodes include active agentOwner + node participants sorted by task count',
  nodes.length === 2
  && nodes[0].alias === '通信欧' && nodes[0].activeTasks === 2
  && nodes[1].alias === '通信客户端欧' && nodes[1].activeTasks === 1);

// 3b) 父项目同步参与节点时自动包含未归档子项目的活跃节点（排除归档子项目）
const treeProjects: RequirementProject[] = [
  { id: 'proj_anet', name: 'ANet', color: '#2563eb', sort: 0, archived: false, parentId: null },
  { id: 'proj_anet_app', name: 'ANet 客户端', color: '#16a34a', sort: 1, archived: false, parentId: 'proj_anet' },
  { id: 'proj_anet_old', name: 'ANet 旧版', color: '#4b5563', sort: 2, archived: true, parentId: 'proj_anet' },
  { id: 'proj_other', name: 'Other', color: '#d97706', sort: 3, archived: false, parentId: null },
];
const treeItems: Requirement[] = [
  ...items,
  mkReq({ id: 'r6', column: 'doing', projectId: 'proj_anet_app', agentOwner: { kind: 'node', id: 'n_3' } }),
  mkReq({ id: 'r7', column: 'doing', projectId: 'proj_anet_old', agentOwner: { kind: 'node', id: 'n_archived' } }),
];
const treeNodes = projectParticipantNodes(treeItems, [...people, { kind: 'node', id: 'n_archived', networkId: 'net_1', name: '归档鸽' }], 'proj_anet', treeProjects);
ck('parent project participant nodes include active agents in unarchived descendant subprojects only',
  treeNodes.length === 3
  && treeNodes.some(n => n.nodeId === 'n_3' && n.activeTasks === 1)
  && !treeNodes.some(n => n.nodeId === 'n_archived'));

// 4) 同步广播文案：含项目名、上级目标、项目大目标、方向文档和 projects_list(id) 入口，长文截断
const broadcast = buildProjectGoalBroadcast({
  projectId: 'proj_anet',
  projectName: 'ANet',
  parentGoal: '集团级 AI 协同',
  goal: '端云一体化多节点稳定运行',
  doc: DEFAULT_PROJECT_DOC_TEMPLATE,
});
ck('broadcast carries project name, parent goal, goal, doc, and projects_list(id) pointer',
  broadcast.includes('ANet')
  && broadcast.includes('集团级 AI 协同')
  && broadcast.includes('端云一体化多节点稳定运行')
  && broadcast.includes('最终目标')
  && broadcast.includes('projects_list(id="proj_anet")'));

const clipped = buildProjectGoalBroadcast({
  projectId: 'proj_anet',
  projectName: 'ANet',
  goal: '短目标',
  doc: 'A'.repeat(4000),
  maxDocChars: 500,
});
ck('long doc is truncated cleanly in broadcast with full-doc pointer',
  clipped.length < 1000 && clipped.includes('正文较长已截断') && clipped.includes('projects_list(id="proj_anet")'));

// 5) RequirementBoard 接线守卫
const board = readFileSync(new URL('./RequirementBoard.tsx', import.meta.url), 'utf8');
ck('RequirementBoard renders ProjectGoalBanner and ProjectDocPanel',
  board.includes('<ProjectGoalBanner') && board.includes('<ProjectDocPanel') && board.includes("section === 'doc'"));

console.log(`project-doc-model: ${passed}/${total}`);
process.exit(passed === total ? 0 : 1);
