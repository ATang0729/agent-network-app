import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  aggregateSectionUnreads,
  clampedDeptDepth,
  deptGuideOffsets,
  deptOnlineTone,
  filterCollapsedDeptDescendants,
  formatDeptPrefix,
  splitOnlineCountText,
} from './agent-dept-tree-style';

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

console.log('agent-dept-tree-style (克制排版 + 级联折叠 + AgentsScreen 接线守卫)');

// 1. 在线态三档语义（全员在线仅提亮分子，绝不加绿点/绿字）
ck('全在线 (8/8, 2/2) → full', deptOnlineTone(8, 8) === 'full' && deptOnlineTone(2, 2) === 'full');
ck('部分在线 (16/45, 7/8) → partial', deptOnlineTone(16, 45) === 'partial' && deptOnlineTone(7, 8) === 'partial');
ck('全离线 (0/1, 0/0) → offline', deptOnlineTone(0, 1) === 'offline' && deptOnlineTone(0, 0) === 'offline');

// 2. 在线/总数拆分
ck('部门计数 "16/45" 拆分为 "16" + "/45"',
  JSON.stringify(splitOnlineCountText('16/45')) === JSON.stringify({ online: '16', slashTotal: '/45' }));
ck('全离线 "0/1" 拆分为 "0" + "/1"',
  JSON.stringify(splitOnlineCountText('0/1')) === JSON.stringify({ online: '0', slashTotal: '/1' }));
ck('非部门视图纯总数 "5" 返回 null', splitOnlineCountText('5') === null && splitOnlineCountText('') === null);

// 3. 斜杠路径前缀柔化
ck('合并路径前缀 "其他 / SF / " → "其他 › SF › "', formatDeptPrefix('其他 / SF / ') === '其他 › SF › ');
ck('单层前缀 "其他 / " → "其他 › "', formatDeptPrefix('其他 / ') === '其他 › ');
ck('空前缀返回 null', formatDeptPrefix(null) === null);

// 4. 树形级联折叠（修复「父级已显示 › 收起箭头却仍暴露子部门」的箭头状态 bug）
const sampleTree = [
  { title: 'TMAI', collapsed: true },
  { title: 'TMAI / TMWork', collapsed: false },
  { title: 'TMAI / TMWork / VSCODE插件', collapsed: false },
  { title: 'ANet', collapsed: false },
  { title: 'ANet / 客户端团队', collapsed: false },
  { title: 'ANet / 测试团队', collapsed: true },
  { title: 'ANet / 测试团队 / 自动化', collapsed: false },
];
ck('折叠父部门级联隐藏其子孙，展开父部门显示直属子部门（子部门各自折叠生效）',
  JSON.stringify(filterCollapsedDeptDescendants(sampleTree).map(s => s.title))
  === JSON.stringify(['TMAI', 'ANet', 'ANet / 客户端团队', 'ANet / 测试团队']));

// 5. 未读聚合（折叠父部门时汇总被隐藏子孙的未读数）
const unreadSections = [
  { title: 'TMAI', data: [{ alias: 'a1' }] },
  { title: 'TMAI / TMWork', data: [{ alias: 'a2' }] },
  { title: 'TMAI / TMWork / VSCODE插件', data: [{ alias: 'a3' }] },
  { title: 'ANet', data: [{ alias: 'b1' }] },
  { title: 'ANet / 客户端团队', data: [{ alias: 'b2' }] },
];
const unreads = aggregateSectionUnreads(
  unreadSections,
  { a1: 1, a3: 2, b2: 3 },
  { deptTreeView: true, collapsed: ['TMAI'], searching: false },
);
ck('折叠的父部门 TMAI 自动汇总自身 + 隐藏子孙未读数 (1+2=3)，展开的 ANet 子部门各自保留 (b2=3)',
  unreads.get('TMAI') === 3 && !unreads.has('TMAI / TMWork / VSCODE插件') && unreads.get('ANet / 客户端团队') === 3);

// 6. 多级引导线坐标与缩进上限
ck('depth=0 无引导线，depth=1/2 生成逐级对齐坐标',
  deptGuideOffsets({ depth: 0, basePad: 10, indentStep: 14 }).length === 0
  && JSON.stringify(deptGuideOffsets({ depth: 1, basePad: 10, indentStep: 14 })) === JSON.stringify([16])
  && JSON.stringify(deptGuideOffsets({ depth: 2, basePad: 10, indentStep: 14 })) === JSON.stringify([16, 30]));
ck('缩进深度封顶 3 级且负值归零', clampedDeptDepth(-1) === 0 && clampedDeptDepth(2) === 2 && clampedDeptDepth(6) === 3);

// 7. AgentsScreen 接线守卫（克制无底色块、无图标、无绿点/绿字、级联折叠、右对齐 tabular-nums、柔和路径、hover、折叠未读）
const agents = readFileSync(join(import.meta.dir, 'AgentsScreen.tsx'), 'utf8');
ck('AgentsScreen 已移除常驻实心蓝竖条 agent-group-glow 与一级部门图标/底色块',
  !agents.includes('agent-group-glow-')
  && !agents.includes('deptRootIcon')
  && !agents.includes('rootRestBg'));
ck('AgentsScreen 计数无绿点且不用 colors.running 染绿',
  !agents.includes('agent-group-dot-')
  && !agents.includes('groupOnlineDot')
  && !agents.includes("tone === 'full' ? colors.running"));
ck('AgentsScreen 接入级联折叠 filterCollapsedDeptDescendants 与未读汇总 aggregateSectionUnreads',
  agents.includes('filterCollapsedDeptDescendants(')
  && agents.includes('aggregateSectionUnreads('));
ck('AgentsScreen 保留细层级引导线、右对齐 tabular-nums、柔和路径前缀与 hover 完整路径 tooltip',
  agents.includes('deptGuideOffsets(')
  && agents.includes("fontVariant: ['tabular-nums']")
  && agents.includes('formatDeptPrefix(')
  && agents.includes('({ hovered, pressed }: any) => [')
  && agents.includes('title: section.title'));

console.log(`${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
