import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  clampedDeptDepth,
  deptGuideOffsets,
  deptOnlineTone,
  deptRootIcon,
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

console.log('agent-dept-tree-style (纯模型 + AgentsScreen 组织树视觉接线)');

// 1. 在线态三档语义
ck('全在线 (8/8, 2/2) → full', deptOnlineTone(8, 8) === 'full' && deptOnlineTone(2, 2) === 'full');
ck('部分在线 (16/45, 7/8) → partial', deptOnlineTone(16, 45) === 'partial' && deptOnlineTone(7, 8) === 'partial');
ck('全离线 (0/1, 0/0) → offline', deptOnlineTone(0, 1) === 'offline' && deptOnlineTone(0, 0) === 'offline');

// 2. 一级组织克制图标
ck('一级图标区分新消息/置顶/未归属/普通组织',
  deptRootIcon('新消息') === 'sparkles-outline'
  && deptRootIcon('置顶') === 'pin-outline'
  && deptRootIcon('未归属') === 'albums-outline'
  && deptRootIcon('TMAI') === 'layers-outline'
  && deptRootIcon('ANet') === 'layers-outline');

// 3. 在线/总数拆分
ck('部门计数 "16/45" 拆分为 "16" + "/45"',
  JSON.stringify(splitOnlineCountText('16/45')) === JSON.stringify({ online: '16', slashTotal: '/45' }));
ck('全离线 "0/1" 拆分为 "0" + "/1"',
  JSON.stringify(splitOnlineCountText('0/1')) === JSON.stringify({ online: '0', slashTotal: '/1' }));
ck('非部门视图纯总数 "5" 返回 null', splitOnlineCountText('5') === null && splitOnlineCountText('') === null);

// 4. 斜杠路径前缀柔化
ck('合并路径前缀 "其他 / SF / " → "其他 › SF › "', formatDeptPrefix('其他 / SF / ') === '其他 › SF › ');
ck('单层前缀 "其他 / " → "其他 › "', formatDeptPrefix('其他 / ') === '其他 › ');
ck('空前缀返回 null', formatDeptPrefix(null) === null);

// 5. 多级引导线坐标与缩进上限
ck('depth=0 无引导线，depth=1/2 生成逐级对齐坐标',
  deptGuideOffsets({ depth: 0, basePad: 10, indentStep: 14 }).length === 0
  && JSON.stringify(deptGuideOffsets({ depth: 1, basePad: 10, indentStep: 14 })) === JSON.stringify([16])
  && JSON.stringify(deptGuideOffsets({ depth: 2, basePad: 10, indentStep: 14 })) === JSON.stringify([16, 30]));
ck('缩进深度封顶 3 级且负值归零', clampedDeptDepth(-1) === 0 && clampedDeptDepth(2) === 2 && clampedDeptDepth(6) === 3);

// 6. AgentsScreen 接线守卫（移除常驻蓝竖条、右对齐 tabular-nums、柔和路径前缀、hover 反馈、折叠态未读计数修复）
const agents = readFileSync(join(import.meta.dir, 'AgentsScreen.tsx'), 'utf8');
ck('AgentsScreen 已移除常驻实心蓝竖条 agent-group-glow', !agents.includes('agent-group-glow-'));
ck('AgentsScreen 接入 deptOnlineTone / deptRootIcon / splitOnlineCountText / formatDeptPrefix / deptGuideOffsets',
  agents.includes("from './agent-dept-tree-style'")
  && agents.includes('deptOnlineTone(')
  && agents.includes('deptRootIcon(')
  && agents.includes('splitOnlineCountText(')
  && agents.includes('formatDeptPrefix(')
  && agents.includes('deptGuideOffsets('));
ck('AgentsScreen 部门计数右对齐且启用 tabular-nums 与语义绿点',
  agents.includes("fontVariant: ['tabular-nums']")
  && agents.includes('agent-group-dot-')
  && agents.includes('agent-group-count-'));
ck('AgentsScreen 部门行支持鼠标 hover 反馈与完整路径 tooltip',
  agents.includes('({ hovered, pressed }: any) => [')
  && agents.includes('title: section.title'));
ck('AgentsScreen 分组未读总数从展开前 sections 计算（修复折叠后未读归零）',
  agents.includes('unreadBySectionTitle')
  && agents.includes('unreadBySectionTitle.get(section.title)'));

console.log(`${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
