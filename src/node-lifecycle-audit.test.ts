// #5975 PR 2: 节点代理生命周期授权 UI、谱系展示与审计日志单测 + 静态接线护栏。
import { readFileSync } from 'node:fs';
import { networkLifecycleAuditPath, NODE_LIFECYCLE_GRANTS_CAPABILITY, nodeLifecycleAuditPath, type LifecycleAuditRecord } from './api';
import { setLanguagePreference } from './i18n';
import { nodeGrantsTranslations } from './i18n-node-grants';
import { nodeInfoFacts } from './node-info';
import { lifecycleAuditRowView, lifecycleOperationLabel, lifecycleOutcomeView, lifecycleReasonLabel } from './node-lifecycle-audit-model';
import { creatorBadgeByAlias, nodeCreatorBadge, nodeLineageDetail } from './node-lineage';
import { PRIMARY_FACT_LABELS, splitOverviewFacts } from './node-page-model';

setLanguagePreference('zh');
let p = 0, t = 0;
const ck = (name: string, ok: boolean) => { t++; if (ok) { p++; console.log(`PASS: ${name}`); } else { console.log(`FAIL: ${name}`); } };
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// ── 1. API 路径与能力位契约 ──
ck('能力位名与 Hub PR 1 对齐', NODE_LIFECYCLE_GRANTS_CAPABILITY === 'node_lifecycle_grants');
ck('单节点审计路径正确编码且限制 limit',
  nodeLifecycleAuditPath('n_a/b', 50) === '/api/nodes/n_a%2Fb/lifecycle-audit?limit=50'
  && nodeLifecycleAuditPath('n_1', 999) === '/api/nodes/n_1/lifecycle-audit?limit=200'
  && nodeLifecycleAuditPath('n_1', 0) === '/api/nodes/n_1/lifecycle-audit?limit=1');
ck('全网审计路径带 network_id 及可选 node_id',
  networkLifecycleAuditPath('net_1') === '/api/node-lifecycle-audit?network_id=net_1&limit=50'
  && networkLifecycleAuditPath('net_1', { nodeId: 'n_2', limit: 25 }) === '/api/node-lifecycle-audit?network_id=net_1&node_id=n_2&limit=25');

// ── 2. 创建谱系（created_by_node_*）与防孤儿过继展示 ──
ck('有 created_by_node_id + alias 时显示「由 <alias> 创建」',
  nodeCreatorBadge({ created_by_node_id: 'n_parent', created_by_node_alias: '主管节点' }) === '由 主管节点 创建');
ck('缺 alias 时回退到 created_by_node_id',
  nodeCreatorBadge({ created_by_node_id: 'n_parent', created_by_node_alias: null }) === '由 n_parent 创建');
ck('无 created_by_node_id（旧 Hub 或人类自建）返回 null',
  nodeCreatorBadge({}) === null && nodeCreatorBadge({ created_by_node_id: '  ' }) === null && nodeCreatorBadge(null) === null);
ck('详情谱系文案带原授权人（防父节点删除后失联）',
  nodeLineageDetail({
    created_by_node_id: 'n_parent',
    created_by_node_alias: '主管节点',
    created_by_grant_by: 'u_admin',
    created_by_grant_by_username: 'alice',
  }) === '由 主管节点 创建（授权人：alice）');
ck('creatorBadgeByAlias 同别名取最新行且忽略无谱系节点', (() => {
  const m = creatorBadgeByAlias([
    { alias: 'child-1', updated_at: '2026-12-01 00:00:00', created_by_node_id: 'n_old', created_by_node_alias: '旧父' },
    { alias: 'child-1', updated_at: '2026-12-04 00:00:00', created_by_node_id: 'n_new', created_by_node_alias: '新父' },
    { alias: 'human-node', updated_at: '2026-12-04 00:00:00', created_by_node_id: null },
  ]);
  return m.get('child-1') === '由 新父 创建' && !m.has('human-node');
})());
ck('nodeInfoFacts: 有谱系时在概览主区显示「创建来源」，无谱系时不加行', (() => {
  const withLineage = nodeInfoFacts(
    { alias: 'w1', status: 'idle' },
    {
      node_id: 'n_w1', alias: 'w1',
      created_by_node_id: 'n_boss', created_by_node_alias: '总管',
      created_by_grant_by: 'u_1', created_by_grant_by_username: 'admin',
    },
    'https://hub.example',
  );
  const withoutLineage = nodeInfoFacts({ alias: 'w2', status: 'idle' }, { node_id: 'n_w2', alias: 'w2' }, 'https://hub.example');
  const primary = splitOverviewFacts(withLineage).primary;
  return PRIMARY_FACT_LABELS.includes('创建来源')
    && primary.some(f => f.label === '创建来源' && f.value === '由 总管 创建（授权人：admin）' && f.testID === 'node-lineage-fact')
    && !withoutLineage.some(f => f.label === '创建来源');
})());

// ── 3. 生命周期审计格式化 ──
const depts = [{ id: 'd_eng', path: 'ANet / 客户端' }];
const nodes = [{ key: 'n_t', node_id: 'n_t', alias: '子节点A' } as any];

const recCreate: LifecycleAuditRecord = {
  id: 'aud_1',
  action: 'node_delegated_create_node',
  created_at: '2026-12-04T02:30:00Z',
  actor_node_id: 'n_mgr',
  actor_alias: '部门主管节点',
  granted_by_user_id: 'u_1',
  granted_by_username: 'admin',
  grant_capability: 'node_lifecycle',
  grant_scope_kind: 'department',
  grant_scope_id: 'd_eng',
  operation: 'create',
  target_node_id: 'n_t',
  target_alias: '子节点A',
  outcome: 'dispatched',
};
const rowCreate = lifecycleAuditRowView(recCreate, depts, nodes);
ck('create 审计行包含操作、已执行、发起→目标、授权人、范围与时间',
  rowCreate.operationLabel === '新建 agent'
  && rowCreate.outcomeLabel === '已执行'
  && rowCreate.outcomeTone === 'running'
  && rowCreate.actorTargetLine === '部门主管节点 → 子节点A'
  && rowCreate.granterLine === '授权人：admin'
  && rowCreate.grantSummary === '允许新建和启停 agent · 部门 ANet / 客户端'
  && rowCreate.reasonLine === null
  && rowCreate.timeText === '12-04 02:30:00');

const recDenied: LifecycleAuditRecord = {
  id: 'aud_2',
  action: 'node_delegated_lifecycle_denied',
  created_at: '2026-12-04 02:35:10',
  actor_node_id: 'n_mgr',
  actor_alias: '部门主管节点',
  granted_by_user_id: 'u_1',
  granted_by_username: 'admin',
  grant_capability: 'node_delete',
  grant_scope_kind: 'network',
  grant_scope_id: '',
  operation: 'delete',
  target_node_id: 'n_daemon',
  target_alias: 'host-daemon',
  outcome: 'denied',
  reason: 'cannot_delete_daemon_via_delete_node',
};
const rowDenied = lifecycleAuditRowView(recDenied, depts, nodes);
ck('denied 审计行展示已拦截、红色 tone 与人类可读原因',
  rowDenied.operationLabel === '删除 agent'
  && rowDenied.outcomeLabel === '已拦截'
  && rowDenied.outcomeTone === 'failed'
  && rowDenied.reasonLine === '原因：宿主机守护进程受保护，不能删除');

const recOrphan: LifecycleAuditRecord = {
  id: 'aud_3',
  action: 'node_orphan_children_adopted',
  target_id: 'n_deleted_parent',
  created_at: '2026-12-04T02:40:00Z',
  actor_node_id: null,
  actor_alias: null,
  granted_by_user_id: 'u_1',
  granted_by_username: 'admin',
};
const rowOrphan = lifecycleAuditRowView(recOrphan, depts, nodes);
ck('移交记录有真实接管人时按「X 已被删除，它建的 agent 已交给 Y 管理」展示',
  rowOrphan.operationLabel === '移交管理'
  && rowOrphan.outcomeLabel === '已移交'
  && rowOrphan.outcomeTone === 'blocked'
  && rowOrphan.actorTargetLine === 'n_deleted_parent 已被删除，它建的 agent 已交给 admin 管理'
  && rowOrphan.granterLine === null);
const rowOrphanFallback = lifecycleAuditRowView({ ...recOrphan, granted_by_user_id: null, granted_by_username: null }, depts, nodes);
ck('移交记录缺接管人时回退为「交给网络管理员管理」',
  rowOrphanFallback.actorTargetLine === 'n_deleted_parent 已被删除，它建的 agent 已交给网络管理员管理');

ck('其余操作标签全覆盖（clone/start/stop/restart）',
  lifecycleOperationLabel({ action: 'node_delegated_clone_node', operation: 'clone' }) === '克隆 agent'
  && lifecycleOperationLabel({ action: 'node_delegated_start_node', operation: 'start' }) === '启动 agent'
  && lifecycleOperationLabel({ action: 'node_delegated_stop_node', operation: 'stop' }) === '停止 agent'
  && lifecycleOperationLabel({ action: 'node_delegated_restart_node', operation: 'restart' }) === '重启 agent');
ck('Hub PR 1 12 项真实拒绝原因码全部映射为可读中文人话（不含内部词）',
  lifecycleReasonLabel('cannot_delete_self') === '不能删除它自己'
  && lifecycleReasonLabel('cannot_stop_self') === '不能停止它自己'
  && lifecycleReasonLabel('cannot_delete_daemon_via_delete_node') === '宿主机守护进程受保护，不能删除'
  && lifecycleReasonLabel('cannot_delete_human_or_admin_node') === '人建的或管理员 agent 受保护，不能删除'
  && lifecycleReasonLabel('cannot_delete_superior_node') === '上级或创建者 agent 受保护，不能删除'
  && lifecycleReasonLabel('node_create_rate_limited') === '1 小时内新建超过 10 个，已暂停'
  && lifecycleReasonLabel('node_privilege_escalation_denied') === '操作超出了允许的权限范围，已被拦截'
  && lifecycleReasonLabel('env_refs_forbidden_for_node') === '新建的 agent 不能直接引用密钥'
  && lifecycleReasonLabel('copy_secrets_forbidden_for_node') === '克隆时不能复制原 agent 的密钥'
  && lifecycleReasonLabel('host_supervisor_forbidden_for_node') === '不能新建宿主机守护进程');
ck('文案去内部词护栏：#5975 全部用户可见中英文文案不含内部词', (() => {
  const forbidden = /(node_lifecycle|node_delete|host_supervisor|env_refs|copy_secrets|托管子代理|受管子代理|受管子节点|子代理|孤儿|过继|生命周期)/;
  const bad: string[] = [];
  for (const [k, pair] of Object.entries(nodeGrantsTranslations)) {
    if (!k.startsWith('nodeLifecycleAudit.') && !k.startsWith('nodeLineage.') && !k.includes('lifecycle') && !k.includes('delete')) continue;
    for (const text of pair) {
      if (forbidden.test(text)) bad.push(`${k}: ${text}`);
    }
  }
  if (bad.length) console.error('JARGON FOUND:', bad);
  return bad.length === 0;
})());
ck('未知原因码原样透出、空白返回 null',
  lifecycleReasonLabel('custom_hub_reason') === 'custom_hub_reason'
  && lifecycleReasonLabel('   ') === null
  && lifecycleOutcomeView({ action: 'node_delegated_lifecycle_denied', outcome: null }).tone === 'failed');

setLanguagePreference('en');
ck('en: lineage & audit labels translate cleanly',
  nodeCreatorBadge({ created_by_node_id: 'n_1', created_by_node_alias: 'Lead' }) === 'Created by Lead'
  && lifecycleAuditRowView(recCreate, depts, nodes).operationLabel === 'Create agent'
  && lifecycleAuditRowView(recDenied, depts, nodes).outcomeLabel === 'Blocked');
setLanguagePreference('zh');

// ── 4. 组件接线与旧 Hub 降级护栏（覆盖 ANet负责人 4 项重点审验） ──
const grantsCard = read('./NodeGrantsCard.tsx');
const lifecycleCard = read('./NodeLifecycleGrantsCard.tsx');
const auditCard = read('./NodeLifecycleAuditCard.tsx');
const permSection = read('./NodePermissionSection.tsx');
const detailScreen = read('./NodeDetailScreen.tsx');
const agentsScreen = read('./AgentsScreen.tsx');
const logsScreen = read('./LogsScreen.tsx');

ck('NodeLifecycleGrantsCard 提供两个独立开关 + 删除前显式风险确认弹窗 + 旧 Hub 自动隐藏',
  lifecycleCard.includes('testID="node-lifecycle-create-switch"')
  && lifecycleCard.includes('testID="node-lifecycle-delete-switch"')
  && lifecycleCard.includes('testID="node-delete-confirm-dialog"')
  && lifecycleCard.includes('testID="node-delete-confirm-ok"')
  && lifecycleCard.includes('lifecycleGrantsSupportedByServer({ healthSupported, grantsStatus: loadStatus, serverCaps })')
  && lifecycleCard.includes('if (!visible) return null;'));
ck('NodeGrantsCard 使用 visibleGrantCapabilities + grantLevelsForCapability + 删除高风险确认 + node 范围提示',
  grantsCard.includes('visibleGrantCapabilities({ lifecycleGrantsSupported, existingGrants: grants })')
  && grantsCard.includes('grantLevelsForCapability(draft.capability)')
  && grantsCard.includes('testID="node-grants-delete-warning"')
  && grantsCard.includes('testID="node-grants-delete-confirm"')
  && grantsCard.includes('testID="node-grants-node-scope-hint"')
  && grantsCard.includes('isHighRiskCapability(g.capability)'));
ck('NodeLifecycleAuditCard 默认收起、展开默认只看最近 3 条、旧 Hub 404 时静默隐藏',
  auditCard.includes("const [open, setOpen] = useState(mode === 'network');")
  && auditCard.includes('const NODE_AUDIT_PREVIEW_LIMIT = 3;')
  && auditCard.includes('testID="lifecycle-audit-show-all"')
  && auditCard.includes('if (errorStatus === 404) return null;'));
ck('NodePermissionSection 通过 /health NODE_LIFECYCLE_GRANTS_CAPABILITY 门控两个开关卡与紧随其后的审计卡',
  permSection.includes('setLifecycleGrantsSupported(caps.includes(NODE_LIFECYCLE_GRANTS_CAPABILITY))')
  && permSection.includes('<NodeLifecycleGrantsCard')
  && permSection.includes('lifecycleGrantsSupported={lifecycleGrantsSupported}')
  && permSection.includes('{lifecycleGrantsSupported ? (\n        <NodeLifecycleAuditCard')
  && permSection.indexOf('<NodeLifecycleGrantsCard') < permSection.indexOf('<NodeLifecycleAuditCard'));
ck('NodeDetailScreen 头部挂载创建谱系徽标',
  detailScreen.includes('nodeCreatorBadge(node)') && detailScreen.includes('testID="node-detail-creator-badge"'));
ck('AgentsScreen 复用 fetchHubNodes 挂载创建谱系徽标（桌面与手机双行）',
  agentsScreen.includes('setCreatorByAlias(creatorBadgeByAlias(list))')
  && (agentsScreen.match(/testID=\{`agent-creator-\$\{item\.alias\}`\}/g) ?? []).length === 2);
ck('LogsScreen 仅在 /health 报 NODE_LIFECYCLE_GRANTS_CAPABILITY 时显示全网代理审计标签',
  logsScreen.includes('caps.includes(NODE_LIFECYCLE_GRANTS_CAPABILITY)')
  && logsScreen.includes('testID="logs-mode-tabs"')
  && logsScreen.includes('<NodeLifecycleAuditCard cfg={cfg} mode="network" />'));

console.log(`node lifecycle audit: ${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
