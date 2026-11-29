// 项目大目标 & 方向文档的纯逻辑（零 React Native 依赖，单测直接 import）。
import type { Requirement, RequirementProject } from './requirements-model';
import type { RequirementPerson } from './requirement-people';
import { descendantIds } from './task-tree';

export const PROJECT_GOAL_MAX_CHARS = 200;
export const PROJECT_DOC_MAX_CHARS = 32_000;

export const DEFAULT_PROJECT_DOC_TEMPLATE = [
  '## 1. 最终目标（North Star）',
  '- 这个项目要解决什么核心问题？',
  '',
  '## 2. 当前阶段大方向（P0 主线）',
  '- 主线 A：',
  '- 主线 B：',
  '',
  '## 3. 明确边界（先不做什么）',
  '- ',
  '',
  '## 4. 关键约定与入口',
  '- 仓库 / 文档 / 验收标准：',
].join('\n');

/** 只有新 Hub（项目列表项里出现过 goal 或 hasDoc 字段）才显示项目文档 UI，老 Hub 保持原样。 */
export function hubSupportsProjectDoc(projects: readonly RequirementProject[] | null | undefined): boolean {
  if (!projects || projects.length === 0) return false;
  return projects.some(p => p.goal !== undefined || p.hasDoc !== undefined || p.doc !== undefined);
}

export interface ProjectParticipantNode {
  nodeId: string;
  alias: string;
  activeTasks: number;
}

/**
 * 找出正在参与某个大项目的 Agent 节点（来自该项目及其未归档子孙项目下、未归档且处于 pool / doing 状态的任务：
 * 负责 Agent `agentOwner` + 参与人里的节点 `participants(kind='node')`），按活跃任务数降序去重。
 */
export function projectParticipantNodes(
  items: readonly Requirement[],
  people: readonly RequirementPerson[],
  projectId: string,
  projects?: readonly RequirementProject[] | null,
): ProjectParticipantNode[] {
  if (!projectId) return [];
  const scopeIds = new Set<string>([
    projectId,
    ...(projects ? descendantIds(projects.filter(p => !p.archived), projectId) : []),
  ]);
  const aliasById = new Map<string, string>();
  for (const person of people) {
    if (person.kind === 'node' && person.id) {
      const name = (person.name || person.displayName || '').trim();
      if (name) aliasById.set(person.id, name);
    }
  }
  const counts = new Map<string, { alias: string; activeTasks: number }>();
  const bump = (nodeId: string, fallbackAlias?: string) => {
    const id = nodeId.trim();
    if (!id) return;
    const alias = aliasById.get(id) || (fallbackAlias ?? '').trim();
    if (!alias) return;
    const prev = counts.get(id);
    if (prev) prev.activeTasks += 1;
    else counts.set(id, { alias, activeTasks: 1 });
  };
  for (const item of items) {
    if (!item.projectId || !scopeIds.has(item.projectId)) continue;
    if (item.archived) continue;
    if (item.column !== 'pool' && item.column !== 'doing') continue;
    const seenInTask = new Set<string>();
    if (item.agentOwner?.kind === 'node' && item.agentOwner.id) {
      seenInTask.add(item.agentOwner.id);
      bump(item.agentOwner.id, item.assignee);
    }
    for (const ref of item.participants ?? []) {
      if (ref.kind === 'node' && ref.id && !seenInTask.has(ref.id)) {
        seenInTask.add(ref.id);
        bump(ref.id);
      }
    }
  }
  return [...counts.entries()]
    .map(([nodeId, info]) => ({ nodeId, alias: info.alias, activeTasks: info.activeTasks }))
    .sort((a, b) => b.activeTasks - a.activeTasks || a.alias.localeCompare(b.alias, 'zh'));
}

/** 构造同步给项目参与节点的精简通知文案，避免过长浪费上下文，并指明可通过 projects_list(id) 随时读全文。 */
export function buildProjectGoalBroadcast(input: {
  projectId: string;
  projectName: string;
  goal?: string | null;
  doc?: string | null;
  parentGoal?: string | null;
  maxDocChars?: number;
}): string {
  const maxDoc = input.maxDocChars ?? 2400;
  const lines: string[] = [`【项目大目标同步 · ${input.projectName}】`];
  if (input.parentGoal && input.parentGoal.trim()) {
    lines.push(`上级项目目标：${input.parentGoal.trim()}`);
  }
  if (input.goal && input.goal.trim()) {
    lines.push(`项目大目标：${input.goal.trim()}`);
  }
  const body = (input.doc ?? '').trim();
  if (body) {
    const clipped = body.length > maxDoc ? `${body.slice(0, maxDoc)}\n…（正文较长已截断，完整文档请调 projects_list(id="${input.projectId}") 查看）` : body;
    lines.push('', '项目方向文档：', clipped);
  }
  lines.push(
    '',
    `说明：此消息用于对齐「${input.projectName}」的大目标与方向边界，无需立即改动代码；后续处理该项目任务时请以此为准（随时可调用 projects_list(id="${input.projectId}") 查阅最新全文）。读完简短回复「收到」即可。`,
  );
  return lines.join('\n');
}
