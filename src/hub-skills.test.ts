// Hub 级技能目录（#1473 / #909）—— 纯逻辑 + 一次真实 fetch 路径。
// run: bun src/hub-skills.test.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createHubSkill,
  fetchHubSkillDetail,
  fetchHubSkills,
  getNodeSkillRequestStatus,
  installNodeSkill,
  reviewHubSkill,
  uninstallNodeSkill,
  updateHubSkill,
  waitForNodeSkillRequest,
  type HubConfig,
  type HubSkillsResult,
} from './api';
import {
  HUB_SKILL_MAX_CONTENT_BYTES,
  buildPreInstallSharedHints,
  buildSkillTextDiff,
  clearHubSkillsCache,
  countNetworkSyncNodes,
  defaultSkillContentMode,
  filterHubSkills,
  findPreviousPublishedSkill,
  formatHostSharedSkillHint,
  formatInstallNodeRuntime,
  friendlySharedRuntimeName,
  hubSkillBadge,
  hubSkillSubtitle,
  hubSkillsCacheKey,
  hubSkillsSupportsWrite,
  hubSkillsTabEmptyText,
  hubSkillsView,
  isAlwaysHostSharedRuntime,
  isAutoSyncEnabled,
  isHubManagedNodeSkill,
  nodeSkillOpMessage,
  parseNodeSkillReceiptScope,
  peekCurrentSkillNodeAlias,
  peekHubSkillDetailCache,
  peekHubSkillsCache,
  pendingSkillsCount,
  pickDefaultInstallNode,
  putHubSkillDetailCache,
  putHubSkillsCache,
  rememberCurrentSkillNodeAlias,
  resolveSharedRuntimeInstallHint,
  selectInstallableOnlineNodes,
  showPendingToggle,
  suggestSlugFromName,
  validateNewHubSkillForm,
} from './hub-skills';

let pass = 0, total = 0;
const ck = (name: string, cond: boolean, extra = '') => {
  total++;
  if (cond) { pass++; console.log('✅', name); }
  else console.log('❌', name, extra);
};

const cfg: HubConfig = { serverUrl: 'http://hub.test', token: 'utok_x', networkId: 'net_a' } as HubConfig;

// ── 四态：不支持 / 没权限 / 空 / 列表 必须分开 ──
ck('未返回 → loading', hubSkillsView(null).kind === 'loading');
ck('空列表 → empty（默认措辞）', (() => {
  const v = hubSkillsView({ ok: true, reviewer: false, skills: [] });
  return v.kind === 'empty' && v.text.includes('还没有已发布');
})());
ck('reviewer + 待审开关 → 空态措辞更宽', (() => {
  const v = hubSkillsView({ ok: true, reviewer: true, skills: [] }, true);
  return v.kind === 'empty' && v.text.includes('也没有待审');
})());
ck('普通成员请求待审也拿不到更宽的措辞', (() => {
  const v = hubSkillsView({ ok: true, reviewer: false, skills: [] }, true);
  return v.kind === 'empty' && !v.text.includes('待审');
})());

// 不支持 ≠ 空列表：这是本组最重要的一条。把「Hub 还没有这个接口」画成
// 「这个网络没有技能」，会让人去查数据而不是去升级。
{
  const v = hubSkillsView({ ok: false, unsupported: true, error: '还没有接口' });
  ck('不支持 → error 且不可重试', v.kind === 'error' && v.retryable === false);
  ck('不支持不会被渲染成空列表', v.kind !== 'empty');
}
{
  const v = hubSkillsView({ ok: false, forbidden: true, error: '没有权限' });
  ck('没权限 → error（可重试，人可能换账号）', v.kind === 'error' && v.retryable === true);
}
{
  const v = hubSkillsView({ ok: false, error: '网络断了' });
  ck('网络错误 → error 且可重试', v.kind === 'error' && v.retryable === true);
}

// ── 列表 ──
{
  const rows = [
    { skill_id: 's1', slug: 'a', name: 'A', description: 'd', version: '1.0.0', status: 'published' },
    { skill_id: 's2', slug: 'b', name: 'B', description: '', version: '2.0.0', status: 'pending' },
  ];
  const v = hubSkillsView({ ok: true, reviewer: true, skills: rows as any });
  ck('有数据 → list 且顺序不变', v.kind === 'list' && v.rows.length === 2 && v.rows[0].slug === 'a');
}

// ── 角标：待审必须是第三态 ──
ck('published → 已发布/ok', hubSkillBadge('published').tone === 'ok' && hubSkillBadge('published').text === '已发布');
ck('pending → 待审/warn（不能混成已上架）', hubSkillBadge('pending').tone === 'warn' && hubSkillBadge('pending').text === '待审');
ck('rejected → 已驳回/muted', hubSkillBadge('rejected').tone === 'muted');
ck('未知状态不崩、原样显示', hubSkillBadge('weird').text === 'weird');

// ── 副标题：缺字段省略，不补假值 ──
ck('版本+来源+时间', hubSkillSubtitle({ skill_id: 's', slug: 'a', name: 'A', description: '', version: '1.2.3', status: 'published', source_alias: '牛', updated_at: '2026-10-18 12:00:00' } as any)
  === 'v1.2.3 · 来自 牛 · 2026-10-18 12:00');
ck('什么都没有 → 空串（不写 0/未知）', hubSkillSubtitle({ skill_id: 's', slug: 'a', name: 'A', description: '', version: '', status: 'published' } as any) === '');
ck('没有 alias 时退回 source_type', hubSkillSubtitle({ skill_id: 's', slug: 'a', name: 'A', description: '', version: '', status: 'published', source_type: 'node' } as any) === 'node');

// ── 待审开关只给 reviewer ──
ck('reviewer 才显示待审开关', showPendingToggle({ ok: true, reviewer: true, skills: [] }) === true);
ck('普通成员不显示', showPendingToggle({ ok: true, reviewer: false, skills: [] }) === false);
ck('失败时不显示', showPendingToggle({ ok: false, error: 'x' }) === false);

// ── fetchHubSkills：请求形状 + 三态映射 ──
{
  let seen = '';
  const original = globalThis.fetch;
  (globalThis as any).fetch = async (input: any) => {
    seen = String(input);
    return new Response(JSON.stringify({ ok: true, reviewer: true, skills: [{ skill_id: 's1', slug: 'a', name: 'A', description: '', version: '1', status: 'published' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const r = await fetchHubSkills(cfg, { includePending: true, limit: 20 });
  (globalThis as any).fetch = original;
  ck('成功 → ok + reviewer', r.ok === true && (r as any).reviewer === true && (r as any).skills.length === 1);
  ck('请求带上 network_id / include_pending / limit', seen.includes('network_id=net_a') && seen.includes('include_pending=1') && seen.includes('limit=20'), seen);
}
{
  const original = globalThis.fetch;
  (globalThis as any).fetch = async () => new Response('{}', { status: 501 });
  const r = await fetchHubSkills(cfg);
  (globalThis as any).fetch = original;
  ck('501 → unsupported（升级提示），不是空列表', r.ok === false && (r as any).unsupported === true);
}
{
  const original = globalThis.fetch;
  (globalThis as any).fetch = async () => new Response('{}', { status: 403 });
  const r = await fetchHubSkills(cfg);
  (globalThis as any).fetch = original;
  ck('403 → forbidden', r.ok === false && (r as any).forbidden === true);
}
{
  const original = globalThis.fetch;
  (globalThis as any).fetch = async () => new Response('{"ok":true}', { status: 200 });
  const r = await fetchHubSkills(cfg);
  (globalThis as any).fetch = original;
  ck('ok 但没有 skills 数组 → 错误（不假装空）', r.ok === false);
}
{
  const original = globalThis.fetch;
  (globalThis as any).fetch = async () => { throw new Error('boom'); };
  const r = await fetchHubSkills(cfg);
  (globalThis as any).fetch = original;
  ck('抛错 → 错误文本，不外抛', r.ok === false && String((r as any).error).includes('boom'));
}


{
  // 老 Hub 的真实形态：/api/skills 不存在 → 返回**首页 HTML 且 200**。
  // 这不是解析失败，是「这个 Hub 没有这个接口」。
  const original = globalThis.fetch;
  (globalThis as any).fetch = async () => new Response('<!doctype html><title>CommHub</title>', { status: 200, headers: { 'content-type': 'text/html' } });
  const r = await fetchHubSkills(cfg);
  (globalThis as any).fetch = original;
  ck('200 但返回 HTML → unsupported（不把 JSON 解析错误抛给用户）',
    r.ok === false && (r as any).unsupported === true, JSON.stringify(r));
}

// ── #5992 完整闭环纯逻辑：能力探测、待审计数、筛选、表单校验、节点筛选、状态文案 ──
{
  const oldHubRes: HubSkillsResult = {
    ok: true,
    reviewer: true,
    skills: [{ skill_id: 's1', slug: 'a', name: 'A', description: '', version: '1.0.0', status: 'published' }],
  };
  const newHubRes: HubSkillsResult = {
    ok: true,
    reviewer: true,
    pending_count: 2,
    skills: [
      { skill_id: 's1', slug: 'deploy-helper', name: '发布助手', description: '一键发版', version: '1.0.0', status: 'published', auto_sync_network: 1 },
      { skill_id: 's2', slug: 'code-review', name: '代码评审', description: '评审清单', version: '1.0.0', status: 'pending', auto_sync_network: 0 },
      { skill_id: 's3', slug: 'old-draft', name: '草稿', description: '', version: '0.1.0', status: 'pending', auto_sync_network: false },
    ],
  };
  ck('老 Hub 无 pending_count 且无 auto_sync_network → hubSkillsSupportsWrite = false（首帧降级只读）',
    hubSkillsSupportsWrite(oldHubRes) === false);
  ck('新 Hub 带 pending_count / auto_sync_network → hubSkillsSupportsWrite = true',
    hubSkillsSupportsWrite(newHubRes) === true);
  ck('pendingSkillsCount 优先服务端 pending_count，普通成员恒为 0',
    pendingSkillsCount(newHubRes) === 2
    && pendingSkillsCount({ ok: true, reviewer: false, pending_count: 3, skills: [] }) === 0);
  ck('isAutoSyncEnabled 兼容 boolean 与 SQLite 0/1',
    isAutoSyncEnabled({ auto_sync_network: 1 }) === true
    && isAutoSyncEnabled({ auto_sync_network: true }) === true
    && isAutoSyncEnabled({ auto_sync_network: 0 }) === false
    && isAutoSyncEnabled({ auto_sync_network: undefined }) === false);

  ck('filterHubSkills 按 published / pending / all 与搜索关键字过滤',
    filterHubSkills(newHubRes.skills, 'published').length === 1
    && filterHubSkills(newHubRes.skills, 'pending').length === 2
    && filterHubSkills(newHubRes.skills, 'all').length === 3
    && filterHubSkills(newHubRes.skills, 'all', '评审').length === 1);
  ck('hubSkillsTabEmptyText 各页签与搜索空态自然中文',
    hubSkillsTabEmptyText('pending').includes('待审核')
    && hubSkillsTabEmptyText('published', '不存在').includes('匹配'));

  ck('validateNewHubSkillForm 合法表单通过，非法 slug / 超 256KB 被拒',
    validateNewHubSkillForm({ name: '代码评审', slug: 'code-review', version: '1.0.0', content: '# OK' }) === null
    && validateNewHubSkillForm({ name: 'A', slug: '../evil', version: '1.0.0', content: '# OK' }) !== null
    && validateNewHubSkillForm({ name: 'A', slug: 'UpperBad', version: '1.0.0', content: '# OK' }) !== null
    && validateNewHubSkillForm({ name: 'A', slug: 'big-one', version: '1.0.0', content: 'x'.repeat(HUB_SKILL_MAX_CONTENT_BYTES + 1) }) !== null);
  ck('suggestSlugFromName 英文转合法 slug，中文返回空串',
    suggestSlugFromName('Code Review v2') === 'code-review-v2'
    && suggestSlugFromName('中文技能名') === '');

  const onlineNodes = selectInstallableOnlineNodes(
    [
      { node_id: 'n_daemon', alias: 'daemon-mac', role: 'host_supervisor', runtime: 'host_supervisor' } as any,
      { node_id: 'n_off', alias: '离线鸽', runtime: 'agent-node' } as any,
      { node_id: 'n_b', alias: '节点乙', runtime: 'codex' } as any,
      { node_id: 'n_a', alias: '节点甲', runtime: 'agent-node' } as any,
    ],
    [
      { alias: '离线鸽', node_id: 'n_off', status: 'offline' } as any,
      { alias: '节点乙', node_id: 'n_b', status: 'idle' } as any,
      { alias: '节点甲', node_id: 'n_a', status: 'working' } as any,
      { alias: 'daemon-mac', node_id: 'n_daemon', status: 'idle' } as any,
    ],
  );
  ck('selectInstallableOnlineNodes 仅保留在线非守护节点',
    onlineNodes.length === 2
    && onlineNodes.some(n => n.node_id === 'n_a')
    && onlineNodes.some(n => n.node_id === 'n_b')
    && !onlineNodes.some(n => n.node_id === 'n_daemon' || n.node_id === 'n_off'));

  ck('nodeSkillOpMessage 覆盖进行中/完成/超时/失败',
    nodeSkillOpMessage('pending', 'install').text.includes('正在安装')
    && nodeSkillOpMessage('done', 'install').tone === 'ok'
    && nodeSkillOpMessage('timeout', 'uninstall').tone === 'error'
    && nodeSkillOpMessage('failed', 'uninstall', '用户自建不可删').text === '用户自建不可删');

  ck('isHubManagedNodeSkill 识别 hub / team / .anet/skills，不误伤用户本地技能',
    isHubManagedNodeSkill({ name: 'a', origin: 'hub', path_rel: '~/.agents/skills/a/SKILL.md' }) === true
    && isHubManagedNodeSkill({ name: 'b', origin: 'team', path_rel: '~/.agents/skills/b/SKILL.md' }) === true
    && isHubManagedNodeSkill({ name: 'c', path_rel: '~/.anet/skills/c/SKILL.md' }) === true
    && isHubManagedNodeSkill({ name: 'local-own', path_rel: '.claude/skills/local-own/SKILL.md' }) === false);
}

// ── #5992 新 HTTP 接口（详情/新建/审核/全网同步/按节点安装卸载轮询 + 老 Hub 降级）──
{
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  let pollCount = 0;
  const original = globalThis.fetch;
  (globalThis as any).fetch = async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const json = (o: unknown, status = 200) =>
      new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

    if (url.includes('/api/skills/s_old_404')) return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } });
    if (url.includes('/api/skills/s1/review') && method === 'POST') return json({ ok: true, skill: { skill_id: 's1', status: 'published' } });
    if (url.includes('/api/skills/s1') && method === 'GET') return json({ ok: true, skill: { skill_id: 's1', slug: 'demo', name: 'Demo', description: 'd', version: '1.0.0', status: 'published', content: '# Demo\nhello' } });
    if (url.includes('/api/skills/s1') && method === 'PATCH') return json({ ok: true, skill: { skill_id: 's1', auto_sync_network: true } });
    if (url.includes('/api/skills') && method === 'POST') return json({ ok: true, skill: { skill_id: 's_new', slug: 'my-skill', status: 'published' } });
    if (url.includes('/api/nodes/n1/skills/install') && method === 'POST') return json({ ok: true, request_id: 'req_i1', status: 'pending' });
    if (url.includes('/api/nodes/n1/skills/uninstall') && method === 'POST') return json({ ok: true, request_id: 'req_u1', status: 'pending' });
    if (url.includes('/api/nodes/n1/skills/requests/req_i1')) {
      pollCount++;
      return json({
        ok: true,
        request_id: 'req_i1',
        status: pollCount >= 2 ? 'done' : 'in_progress',
        result_content: pollCount >= 2 ? JSON.stringify({ runtime_skill_scope: 'host_shared', shared_runtime: 'claude' }) : undefined,
      });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const det = await fetchHubSkillDetail(cfg, 's1');
    ck('fetchHubSkillDetail 返回正文并携带 network_id',
      det.ok === true && det.skill.content === '# Demo\nhello' && calls.at(-1)!.url.includes('network_id=net_a'));

    const detOld = await fetchHubSkillDetail(cfg, 's_old_404');
    ck('老 Hub 详情返回 HTML → unsupported=true', !detOld.ok && detOld.unsupported === true);

    const created = await createHubSkill(cfg, { name: 'My Skill', slug: 'my-skill', version: '1.0.0', content: '# Body', auto_sync_network: true });
    ck('createHubSkill POST /api/skills 带完整载荷与 network_id',
      created.ok === true && calls.at(-1)!.method === 'POST' && calls.at(-1)!.body.slug === 'my-skill' && calls.at(-1)!.body.network_id === 'net_a');

    const rev = await reviewHubSkill(cfg, 's1', { decision: 'published', review_note: 'LGTM' });
    ck('reviewHubSkill POST /api/skills/:id/review',
      rev.ok === true && calls.at(-1)!.body.decision === 'published' && calls.at(-1)!.body.review_note === 'LGTM');

    const upd = await updateHubSkill(cfg, 's1', { auto_sync_network: true });
    ck('updateHubSkill PATCH /api/skills/:id { auto_sync_network }',
      upd.ok === true && calls.at(-1)!.method === 'PATCH' && calls.at(-1)!.body.auto_sync_network === true);

    const inst = await installNodeSkill(cfg, 'n1', 's1');
    ck('installNodeSkill POST /api/nodes/:id/skills/install 只传 skill_id（绝不传路径或正文）',
      inst.ok === true && inst.request_id === 'req_i1'
      && calls.at(-1)!.body.skill_id === 's1' && !('path' in calls.at(-1)!.body) && !('content' in calls.at(-1)!.body));

    const waited = await waitForNodeSkillRequest(cfg, 'n1', 'req_i1');
    ck('waitForNodeSkillRequest 轮询至 done 终态并透传 result_content',
      waited.ok === true && waited.status === 'done' && pollCount === 2
      && resolveSharedRuntimeInstallHint({ receipt: waited.result_content }) === '这台电脑上的 Claude 都会用到');

    const uninst = await uninstallNodeSkill(cfg, 'n1', 'my-skill');
    ck('uninstallNodeSkill POST /api/nodes/:id/skills/uninstall 只传合法 slug',
      uninst.ok === true && calls.at(-1)!.body.slug === 'my-skill');

    const badUninst = await uninstallNodeSkill(cfg, 'n1', '../evil');
    ck('uninstallNodeSkill 前端直接拦截非法 slug 不发请求', badUninst.ok === false);

    const st404 = await getNodeSkillRequestStatus(cfg, 'n1', 'req_missing');
    ck('老 Hub 轮询 404 → unsupported=true', !st404.ok && st404.unsupported === true);
  } finally {
    (globalThis as any).fetch = original;
  }
}

// ── #5992 评审硬规：秒开缓存、逐行改动对比、默认当前节点、全网节点计数、零内部术语与老 Hub 隐藏 ──
{
  clearHubSkillsCache();
  const kA = hubSkillsCacheKey({ serverUrl: 'https://hub.example/', token: 'utok_secret_a', networkId: 'net_1' });
  const kB = hubSkillsCacheKey({ serverUrl: 'https://hub.example', token: 'utok_secret_b', networkId: 'net_1' });
  const kNet2 = hubSkillsCacheKey({ serverUrl: 'https://hub.example', token: 'utok_secret_a', networkId: 'net_2' });
  ck('hubSkillsCacheKey 按账号+网络严格隔离且不含明文 token',
    kA !== kB && kA !== kNet2 && !kA.includes('utok_secret_a'));

  const okRes: HubSkillsResult = {
    ok: true,
    reviewer: true,
    pending_count: 1,
    skills: [{ skill_id: 's1', slug: 'demo', name: '示例技能', description: '简介', version: '1.0.0', status: 'published' }],
  };
  putHubSkillsCache(kA, okRes);
  ck('面板秒开缓存命中当前账号+网络，不串台到其他账号或网络',
    peekHubSkillsCache(kA) === okRes && peekHubSkillsCache(kB) === null && peekHubSkillsCache(kNet2) === null);

  putHubSkillDetailCache(kA, {
    skill_id: 's1', slug: 'demo', name: '示例技能', description: '简介', version: '1.0.0', status: 'published', content: '# 正文',
  });
  ck('详情缓存同样按账号+网络隔离',
    peekHubSkillDetailCache(kA, 's1')?.content === '# 正文' && peekHubSkillDetailCache(kB, 's1') === null);

  rememberCurrentSkillNodeAlias(kA, '通信鸽3号');
  ck('当前节点记忆按作用域隔离',
    peekCurrentSkillNodeAlias(kA) === '通信鸽3号' && peekCurrentSkillNodeAlias(kB) === null);

  const opts = [
    { node_id: 'n1', alias: '节点甲', runtime: 'agent-node' },
    { node_id: 'n2', alias: '通信鸽3号', runtime: 'codex' },
  ];
  ck('pickDefaultInstallNode 优先选当前节点，否则回落首个在线节点',
    pickDefaultInstallNode(opts, '通信鸽3号')?.node_id === 'n2'
    && pickDefaultInstallNode(opts, '不存在')?.node_id === 'n1'
    && pickDefaultInstallNode([]) === null);

  ck('countNetworkSyncNodes 统计非守护节点总数并去重',
    countNetworkSyncNodes([
      { node_id: 'n_daemon', alias: 'd1', role: 'host_supervisor', runtime: 'host_supervisor' } as any,
      { node_id: 'n1', alias: '甲', runtime: 'agent-node' } as any,
      { node_id: 'n2', alias: '乙', runtime: 'codex' } as any,
      { node_id: 'n2', alias: '乙', runtime: 'codex' } as any,
    ]) === 2);

  const allForDiff = [
    { skill_id: 's_v1', slug: 'deploy', name: '发布助手', description: '', version: '1.0.0', status: 'published', updated_at: '2026-12-01 10:00' },
    { skill_id: 's_v2', slug: 'deploy', name: '发布助手', description: '', version: '1.2.0', status: 'published', updated_at: '2026-12-05 10:00' },
    { skill_id: 's_v3', slug: 'deploy', name: '发布助手', description: '', version: '2.0.0', status: 'pending', updated_at: '2026-12-06 10:00' },
    { skill_id: 's_new', slug: 'brand-new', name: '全新技能', description: '', version: '1.0.0', status: 'pending', updated_at: '2026-12-06 10:00' },
  ] as any[];
  ck('findPreviousPublishedSkill 找到同名最新已发布版本，首次发布返回 null',
    findPreviousPublishedSkill(allForDiff, allForDiff[2])?.skill_id === 's_v2'
    && findPreviousPublishedSkill(allForDiff, allForDiff[3]) === null);

  const diff = buildSkillTextDiff('# 发布步骤\n1. 跑测试\n2. 推分支', '# 发布步骤\n1. 跑全量测试\n2. 推分支\n3. 通知审核');
  ck('buildSkillTextDiff 准确标出增删行',
    !diff.unchanged && diff.added === 2 && diff.removed === 1
    && diff.lines.some(l => l.kind === 'remove' && l.text === '1. 跑测试')
    && diff.lines.some(l => l.kind === 'add' && l.text === '3. 通知审核'));

  const sameDiff = buildSkillTextDiff('相同内容\n第二行', '相同内容\n第二行');
  ck('buildSkillTextDiff 相同文本标记 unchanged=true', sameDiff.unchanged && sameDiff.added === 0 && sameDiff.removed === 0);

  // 校验表单提示不含内部词
  const formMsgs = [
    validateNewHubSkillForm({ name: '', slug: 'a', version: '1.0.0', content: 'x' }),
    validateNewHubSkillForm({ name: 'A', slug: '', version: '1.0.0', content: 'x' }),
    validateNewHubSkillForm({ name: 'A', slug: '../bad', version: '1.0.0', content: 'x' }),
    validateNewHubSkillForm({ name: 'A', slug: 'ok', version: '1.0.0', content: '' }),
  ].filter(Boolean).join(' ');
  ck('表单校验文案说人话，不含 slug / sha / /api / SKILL.md',
    !/slug|\bsha\b|\/api|SKILL\.md/i.test(formMsgs), formMsgs);

  // 源码级守卫：确保硬规不被后续改动破坏
  const paneSrc = readFileSync(join(import.meta.dir, 'HubSkillsPane.tsx'), 'utf8');
  const paneJsx = paneSrc.slice(paneSrc.indexOf('return ('));
  const textSnippets = [
    ...[...paneJsx.matchAll(/<Text[^>]*>([^<{]+)<\/Text>/g)].map(m => m[1]!),
    ...[...paneJsx.matchAll(/placeholder="([^"]+)"/g)].map(m => m[1]!),
  ].join('\n');
  ck('HubSkillsPane 标题统一为「技能」，不出现「技能广场」或内部词 slug/sha//api/SKILL.md',
    paneJsx.includes('<Text style={styles.title}>技能</Text>')
    && !paneJsx.includes('技能广场')
    && !/\bslug\b|\bsha\b|\/api|SKILL\.md/i.test(textSnippets), textSnippets);
  ck('HubSkillsPane 首帧用 peekHubSkillsCache 秒开且老 Hub unsupported 整块返回 null',
    paneSrc.includes('useState<HubSkillsResult | null>(() => peekHubSkillsCache(cacheKey))')
    && /if \(result && !result\.ok && result\.unsupported\)\s*\{\s*return null;/.test(paneSrc));
  ck('HubSkillsPane 审核页必须先渲染全文和改动对比，reviewReady 后才渲染通过/拒绝按钮',
    paneJsx.indexOf('hub-skill-preview-') < paneJsx.indexOf('hub-skill-diff-')
    && paneJsx.indexOf('hub-skill-diff-') < paneJsx.indexOf('hub-skill-review-actions-')
    && paneJsx.includes('{reviewReady ? ('));
  ck('HubSkillsPane 全网同步藏进「更多选项」且开启确认弹窗明确提示「会推到 N 个节点」',
    paneJsx.includes('hub-skill-more-')
    && paneJsx.includes('hub-skill-form-more')
    && paneJsx.includes('hub-skill-autosync-confirm-modal')
    && paneJsx.includes('会推到 ${autoSyncConfirm.nodeCount} 个节点'));
  ck('HubSkillsPane 安装默认选当前节点，其他节点折叠在「同时安装到其他节点」',
    paneSrc.includes('pickDefaultInstallNode(')
    && paneJsx.includes('当前节点')
    && paneJsx.includes('hub-skill-install-others-toggle'));
}

// ── #5992 补充：同机共享运行时技能目录的人话提示（兼容新老回执，严禁内部词）──
{
  ck('friendlySharedRuntimeName 覆盖 claude/grok/opencode/agy/codex 与未知运行时',
    friendlySharedRuntimeName('claude') === 'Claude'
    && friendlySharedRuntimeName('claude-code-cli') === 'Claude'
    && friendlySharedRuntimeName('grok-build-acp') === 'Grok'
    && friendlySharedRuntimeName('opencode-cli') === 'OpenCode'
    && friendlySharedRuntimeName('agy') === 'Antigravity'
    && friendlySharedRuntimeName('antigravity-acp') === 'Antigravity'
    && friendlySharedRuntimeName('codex-app-server') === 'Codex'
    && friendlySharedRuntimeName('custom-runtime') === null);

  ck('formatHostSharedSkillHint 输出自然大白话且不含内部词',
    formatHostSharedSkillHint('claude') === '这台电脑上的 Claude 都会用到'
    && formatHostSharedSkillHint('grok') === '这台电脑上的 Grok 都会用到'
    && formatHostSharedSkillHint('opencode') === '这台电脑上的 OpenCode 都会用到'
    && formatHostSharedSkillHint('antigravity-acp') === '这台电脑上的 Antigravity 都会用到'
    && formatHostSharedSkillHint('codex') === '这台电脑上的 Codex 都会用到'
    && formatHostSharedSkillHint('mystery') === '这台电脑上同一运行环境都会用到');

  ck('isAlwaysHostSharedRuntime 仅对 claude/grok/opencode/agy 为 true，不对 codex 误判',
    isAlwaysHostSharedRuntime('claude-code-cli') === true
    && isAlwaysHostSharedRuntime('grok-build-acp') === true
    && isAlwaysHostSharedRuntime('opencode') === true
    && isAlwaysHostSharedRuntime('antigravity-acp') === true
    && isAlwaysHostSharedRuntime('codex-app-server') === false
    && isAlwaysHostSharedRuntime('agent-node') === false);

  ck('parseNodeSkillReceiptScope 兼容 JSON 字符串、对象与损坏 JSON',
    parseNodeSkillReceiptScope('{"runtime_skill_scope":"host_shared","shared_runtime":"codex"}').scope === 'host_shared'
    && parseNodeSkillReceiptScope({ runtime_skill_scope: 'node_isolated', shared_runtime: 'codex' }).scope === 'node_isolated'
    && parseNodeSkillReceiptScope('not-json').scope === null);

  ck('resolveSharedRuntimeInstallHint：host_shared 按回执展示、node_isolated 不展示、旧回执按运行时温和提示',
    resolveSharedRuntimeInstallHint({
      receipt: JSON.stringify({ runtime_skill_scope: 'host_shared', shared_runtime: 'codex' }),
      nodeRuntime: 'codex-app-server',
    }) === '这台电脑上的 Codex 都会用到'
    && resolveSharedRuntimeInstallHint({
      receipt: JSON.stringify({ runtime_skill_scope: 'host_shared', shared_runtime: 'unknown_rt' }),
    }) === '这台电脑上同一运行环境都会用到'
    && resolveSharedRuntimeInstallHint({
      receipt: JSON.stringify({ runtime_skill_scope: 'node_isolated', shared_runtime: 'codex' }),
      nodeRuntime: 'claude-code-cli',
    }) === null
    && resolveSharedRuntimeInstallHint({ receipt: undefined, nodeRuntime: 'claude-code-cli' }) === '这台电脑上的 Claude 都会用到'
    && resolveSharedRuntimeInstallHint({ receipt: undefined, nodeRuntime: 'antigravity-acp' }) === '这台电脑上的 Antigravity 都会用到'
    && resolveSharedRuntimeInstallHint({ receipt: undefined, nodeRuntime: 'codex-app-server' }) === null);

  ck('buildPreInstallSharedHints 去重并过滤非整机共用运行时',
    JSON.stringify(buildPreInstallSharedHints([
      { runtime: 'claude-code-cli' },
      { runtime: 'claude' },
      { runtime: 'codex-app-server' },
      { runtime: 'grok-build-acp' },
    ])) === JSON.stringify(['这台电脑上的 Claude 都会用到', '这台电脑上的 Grok 都会用到']));

  const paneSrc = readFileSync(join(import.meta.dir, 'HubSkillsPane.tsx'), 'utf8');
  const nodeSrc = readFileSync(join(import.meta.dir, 'NodeSkillsSection.tsx'), 'utf8');
  const allVisibleTexts = [paneSrc.slice(paneSrc.indexOf('return (')), nodeSrc.slice(nodeSrc.indexOf('return ('))]
    .flatMap(jsx => [...jsx.matchAll(/<Text[^>]*>([^<{]+)<\/Text>/g)].map(m => m[1]!))
    .join('\n');
  ck('共享目录提示接线完整，界面可见文案零 CODEX_HOME / runtime_skill_scope / ~/.claude/skills',
    paneSrc.includes('hub-skill-install-shared-hint')
    && paneSrc.includes('hub-skill-install-shared-receipt-')
    && nodeSrc.includes('node-skills-picker-shared-hint')
    && !/CODEX_HOME|runtime_skill_scope|shared_runtime|~\/\.claude\/skills/i.test(allVisibleTexts),
    allVisibleTexts);

  // 审阅返修 2 处硬守卫：待审默认完整原文（含 frontmatter/HTML 注释/链接）+ 原文/预览切换；安装弹窗运行时友好名不裸露内部 ID
  ck('defaultSkillContentMode 待审默认原文 raw，已发布默认预览 preview',
    defaultSkillContentMode('pending') === 'raw'
    && defaultSkillContentMode('published') === 'preview');
  ck('formatInstallNodeRuntime 映射友好名且不裸露内部 runtime ID',
    formatInstallNodeRuntime('claude-code-cli') === 'Claude'
    && formatInstallNodeRuntime('grok-build-acp') === 'Grok'
    && formatInstallNodeRuntime('opencode-cli') === 'OpenCode'
    && formatInstallNodeRuntime('antigravity-acp') === 'Antigravity'
    && formatInstallNodeRuntime('codex-app-server') === 'Codex'
    && formatInstallNodeRuntime('agent-node') === null);
  ck('HubSkillsPane 审核页默认走完整原文 detail.content（不剥 frontmatter），提供原文/预览切换，且安装弹窗统一走 formatInstallNodeRuntime',
    paneSrc.includes('defaultSkillContentMode(row.status)')
    && paneSrc.includes('hub-skill-raw-content-')
    && paneSrc.includes('hub-skill-view-raw-')
    && paneSrc.includes('hub-skill-view-preview-')
    && paneSrc.includes('{detail.content}')
    && paneSrc.includes('formatInstallNodeRuntime(n.runtime)')
    && !paneSrc.includes('{n.runtime ? <Text style={styles.metaTag}>{n.runtime}</Text> : null}'));
}

console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exit(1);
