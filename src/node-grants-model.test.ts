import { setLanguagePreference } from './i18n';
// 节点管理授权模型:显示文案、增删(同能力同范围替换级别)、草稿完整性、错误人话。
import {
  addGrant, capabilityOffered, defaultLifecycleScope, draftComplete, GRANT_CAPABILITIES, grantErrorText, grantLevelsForCapability,
  grantLine, hasGrantCapability, isEditOnlyCapability, isHighRiskCapability, lifecycleGrantsSupportedByServer, removeGrant,
  toggleLifecycleCapability, updateActiveLifecycleScope, visibleGrantCapabilities, type GrantDraft,
} from './node-grants-model';

setLanguagePreference('zh');
let n = 0;
const ck = (name: string, ok: boolean) => { if (!ok) { console.error('FAIL', name); process.exit(1); } n++; };
const depts = [{ id: 'd_tm', path: 'TMAI / TMWork' }];
const nodes = [{ key: 'n_a', node_id: 'n_a', alias: '神明' } as any];
const net: GrantDraft = { capability: 'schedules', scope_kind: 'network', scope_id: '', level: 'edit' };
const dep: GrantDraft = { capability: 'schedules', scope_kind: 'department', scope_id: 'd_tm', level: 'read' };
const nod: GrantDraft = { capability: 'schedules', scope_kind: 'node', scope_id: 'n_a', level: 'edit' };

ck('全网显示', grantLine(net, depts, nodes) === '定时任务 · 整个网络 · 可编辑');
ck('部门显示路径', grantLine(dep, depts, nodes) === '定时任务 · 部门 TMAI / TMWork · 只读');
ck('节点显示别名', grantLine(nod, depts, nodes) === '定时任务 · 节点 神明 · 可编辑');
ck('不认识的部门显示 id', grantLine({ ...dep, scope_id: 'd_x' }, depts, nodes).includes('d_x'));
ck('同能力同范围再加一次 = 替换级别,不重复', (() => { const l = addGrant([dep], { ...dep, level: 'edit' }); return l.length === 1 && l[0].level === 'edit'; })());
ck('不同范围各一条', addGrant([net], dep).length === 2);
ck('撤销只删那一条', (() => { const l = removeGrant([net, dep, nod], dep); return l.length === 2 && !l.some(x => x.scope_kind === 'department'); })());
ck('部门 / 节点范围没选对象不能提交', draftComplete(net) && !draftComplete({ ...dep, scope_id: '' }) && !draftComplete({ ...nod, scope_id: '' }));
ck('403 说清楚谁能授', grantErrorText({ status: 403, error: 'permission_denied' }).includes('节点主人不能'));
ck('能力未开放', grantErrorText({ status: 400, error: 'capability_not_supported' }).includes('还不支持'));
// 第二期·任务看板：Hub 侧 GRANT_CAPABILITIES_PLANNED 已清空 ⇒ 本端必须同步开闸，
// 否则用户看到「即将支持」而 Hub 其实已经接受 board 授权（#4616 二期）。
ck('board 可选（与 Hub 同步开闸）', GRANT_CAPABILITIES.find(c => c.key === 'board')?.available === true);
ck('schedules 仍可选', GRANT_CAPABILITIES.find(c => c.key === 'schedules')?.available === true);
ck('board 授权行显示任务看板', grantLine({ ...net, capability: 'board' }, depts, nodes) === '任务看板 · 整个网络 · 可编辑');
ck('board 只读行', grantLine({ ...dep, capability: 'board' }, depts, nodes) === '任务看板 · 部门 TMAI / TMWork · 只读');
// 兼容：服务器能力清单（GET /grants 的 capabilities）。没给 = 老 Hub = 未知 ⇒ 放行；
// 一期 Hub 只报 ["schedules"] ⇒ board 必须显示「即将支持」，不能让用户点下去才吃 400。
ck('老 Hub 没给清单 ⇒ 未知放行', capabilityOffered(undefined, 'board') && capabilityOffered(undefined, 'schedules'));
ck('一期 Hub 只报 schedules ⇒ board 不可选', capabilityOffered(['schedules'], 'board') === false && capabilityOffered(['schedules'], 'schedules') === true);
ck('rules 可选,标签是规则文件', GRANT_CAPABILITIES.find(c => c.key === 'rules')?.available === true && grantLine({ ...nod, capability: 'rules' } as any, depts, nodes).startsWith('规则文件（AGENTS.md） · '));
ck('Hub 清单没有 rules(.284 及以前) ⇒ 不可选', capabilityOffered(['schedules', 'board'], 'rules') === false && capabilityOffered(['schedules', 'board', 'rules'], 'rules'));
ck('permissions 标签是「权限（只能收紧）」;老 Hub 清单里没有就不可选', grantLine({ ...net, capability: 'permissions' } as any, depts, nodes).startsWith('权限（只能收紧） · ') && capabilityOffered(['schedules', 'board', 'rules'], 'permissions') === false);
ck('新 Hub 报两个 ⇒ 都可选', capabilityOffered(['schedules', 'board'], 'board') && capabilityOffered(['schedules', 'board'], 'schedules'));

// ── #5975: 节点代理生命周期授权（node_lifecycle / node_delete） ──
ck('node_lifecycle 与 node_delete 已注册且文案符合契约',
  GRANT_CAPABILITIES.some(c => c.key === 'node_lifecycle' && c.available)
  && GRANT_CAPABILITIES.some(c => c.key === 'node_delete' && c.available)
  && grantLine({ ...net, capability: 'node_lifecycle' }, depts, nodes) === '允许新建和启停 agent · 整个网络 · 可编辑'
  && grantLine({ ...dep, capability: 'node_delete', level: 'edit' }, depts, nodes) === '允许删除它建的 agent · 部门 TMAI / TMWork · 可编辑');
ck('node_lifecycle / node_delete / permissions 均为 edit-only，不提供 read 级别',
  isEditOnlyCapability('node_lifecycle')
  && isEditOnlyCapability('node_delete')
  && isEditOnlyCapability('permissions')
  && !isEditOnlyCapability('schedules')
  && !isEditOnlyCapability('board')
  && !isEditOnlyCapability('rules')
  && JSON.stringify(grantLevelsForCapability('node_lifecycle')) === JSON.stringify(['edit'])
  && JSON.stringify(grantLevelsForCapability('node_delete')) === JSON.stringify(['edit'])
  && JSON.stringify(grantLevelsForCapability('schedules')) === JSON.stringify(['read', 'edit']));
ck('仅 node_delete 标记为高风险',
  isHighRiskCapability('node_delete')
  && !isHighRiskCapability('node_lifecycle')
  && !isHighRiskCapability('permissions'));
ck('旧 Hub（无 node_lifecycle_grants）隐藏两项生命周期能力，不影响既有能力', (() => {
  const keys = visibleGrantCapabilities({ lifecycleGrantsSupported: false, existingGrants: [] }).map(c => c.key);
  return keys.includes('schedules') && keys.includes('board') && keys.includes('rules') && keys.includes('permissions')
    && !keys.includes('node_lifecycle') && !keys.includes('node_delete');
})());
ck('旧 Hub 下若已有历史 node_delete 授权，保留该项以便查看/撤销，仍隐藏未授的 node_lifecycle', (() => {
  const keys = visibleGrantCapabilities({
    lifecycleGrantsSupported: false,
    existingGrants: [{ capability: 'node_delete', scope_kind: 'department', scope_id: 'd_tm', level: 'edit' }],
  }).map(c => c.key);
  return keys.includes('node_delete') && !keys.includes('node_lifecycle');
})());
ck('新 Hub（有 node_lifecycle_grants）完整展示两项生命周期能力', (() => {
  const keys = visibleGrantCapabilities({ lifecycleGrantsSupported: true, existingGrants: [] }).map(c => c.key);
  return keys.includes('node_lifecycle') && keys.includes('node_delete');
})());
ck('400 invalid_level 给出可编辑专用提示', grantErrorText({ status: 400, error: 'invalid_level' }).includes('可编辑'));

// ── #5975 两个独立开关与旧 Hub 静默隐藏模型 ──
ck('defaultLifecycleScope: 节点有归属部门时优先默认到本部门，否则默认全网',
  JSON.stringify(defaultLifecycleScope('d_tm', depts)) === JSON.stringify({ scope_kind: 'department', scope_id: 'd_tm' })
  && JSON.stringify(defaultLifecycleScope(null, depts)) === JSON.stringify({ scope_kind: 'network', scope_id: '' })
  && JSON.stringify(defaultLifecycleScope('d_missing', depts)) === JSON.stringify({ scope_kind: 'network', scope_id: '' }));
ck('toggleLifecycleCapability: 开关 node_lifecycle / node_delete 不丢既有 schedules/board 授权，且恒写 edit', (() => {
  const base: GrantDraft[] = [net, dep];
  const withCreate = toggleLifecycleCapability(base, 'node_lifecycle', true, { scope_kind: 'department', scope_id: 'd_tm' });
  const withBoth = toggleLifecycleCapability(withCreate, 'node_delete', true, { scope_kind: 'department', scope_id: 'd_tm' });
  const offDelete = toggleLifecycleCapability(withBoth, 'node_delete', false, { scope_kind: 'department', scope_id: 'd_tm' });
  return hasGrantCapability(withCreate, 'node_lifecycle')
    && !hasGrantCapability(withCreate, 'node_delete')
    && withCreate.length === 3
    && withBoth.length === 4
    && withBoth.filter(g => g.capability === 'node_delete').every(g => g.level === 'edit')
    && offDelete.length === 3
    && hasGrantCapability(offDelete, 'node_lifecycle')
    && !hasGrantCapability(offDelete, 'node_delete')
    && offDelete.some(g => g.capability === 'schedules' && g.scope_kind === 'network');
})());
ck('updateActiveLifecycleScope: 只更新已开启的生命周期范围，不动未开启项', (() => {
  const base: GrantDraft[] = [net, { capability: 'node_lifecycle', scope_kind: 'department', scope_id: 'd_tm', level: 'edit' }];
  const moved = updateActiveLifecycleScope(base, { scope_kind: 'network', scope_id: '' });
  return moved.length === 2
    && moved.some(g => g.capability === 'node_lifecycle' && g.scope_kind === 'network' && g.scope_id === '')
    && !hasGrantCapability(moved, 'node_delete');
})());
ck('lifecycleGrantsSupportedByServer: 旧 Hub 无能力位 / 404 / capabilities 不含两项时均自动隐藏',
  !lifecycleGrantsSupportedByServer({ healthSupported: false })
  && !lifecycleGrantsSupportedByServer({ healthSupported: true, grantsStatus: 404 })
  && !lifecycleGrantsSupportedByServer({ healthSupported: true, grantsStatus: 200, serverCaps: ['schedules', 'board', 'rules'] })
  && lifecycleGrantsSupportedByServer({ healthSupported: true, grantsStatus: 200, serverCaps: ['schedules', 'node_lifecycle', 'node_delete'] })
  && lifecycleGrantsSupportedByServer({ healthSupported: true, grantsStatus: 200, serverCaps: undefined }));

setLanguagePreference('en');
ck('en: node_lifecycle & node_delete labels',
  grantLine({ ...net, capability: 'node_lifecycle' }, depts, nodes).startsWith('Allow creating & starting/stopping agents · ')
  && grantLine({ ...net, capability: 'node_delete' }, depts, nodes).startsWith('Allow deleting agents it created · '));
setLanguagePreference('zh');
console.log(`node grants model: ${n}/${n}`);
