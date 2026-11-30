// 人与人私信(hub agent-network#2086)—— 客户端纯逻辑 + 接线。ck 风格,自执行。
import { readFileSync } from 'node:fs';
import {
  applyPeopleDefaultFolded, dmAttachments, dmSendBody, dmUnreadTotal, isHumanDmNotice, isImageAttachment, mergeDm, newClientRequestId,
  PEOPLE_GROUP_KEY, peopleRows, shownPeople, stripHumanDms, unackedIncomingIds, type DmMessage,
} from './human-dm';
import { pinyinMatch } from './lib/pinyin';
import { parseCollapsed, toggleCollapsed } from './agents-list';
import { agentUnreadCounts, latestMessageAtByAgent } from './agent-unread-counts';
import { proactiveItemsForAgent } from './proactive-messages';
import { initialUnreadState } from './unread-ledger';
import { canAddAdminsIn, manageableNetworks, type AuthMe } from './user-admin';

let p = 0, n = 0;
const ck = (name: string, ok: boolean) => { n++; if (ok) { p++; console.log(`  ✓ ${name}`); } else console.log(`  ✗ ${name}`); };

// —— 人员列表 ——
{
  const humans = [
    { user_id: 'u_me', username: 'me' },
    { user_id: 'u_b', username: 'bob', display_name: 'Bob' },
    { user_id: 'u_c', username: 'carol', display_name: '' },
    { user_id: 'u_d', username: 'dave' },
  ];
  const threads = [
    { other_user_id: 'u_c', last_at: '2026-09-29 08:00:00.100', unread: 0 },
    { other_user_id: 'u_d', last_at: '2026-09-29 07:00:00', unread: 2 },
  ];
  const rows = peopleRows(humans, threads, 'u_me');
  ck('不含自己', !rows.some(r => r.user_id === 'u_me'));
  ck('有未读的在最前,然后按最近一条,再按名字', rows.map(r => r.username).join(',') === 'dave,carol,bob');
  ck('显示名为空 → 用户名', rows.find(r => r.username === 'carol')!.name === 'carol' && rows.find(r => r.username === 'bob')!.name === 'Bob');
  ck('未读数来自 threads', rows.find(r => r.username === 'dave')!.unread === 2 && dmUnreadTotal(rows) === 2);
  ck('只有自己一个人 → 空(区块不出现)', peopleRows([{ user_id: 'u_me', username: 'me' }], [], 'u_me').length === 0);
  ck('还不知道自己是谁 → 不过滤(调用方要等 selfUserId 到了再算)', peopleRows(humans, [], undefined).length === 4);
}

// —— 会话消息 ——
{
  const a: DmMessage = { message_id: 'm1', content: 'hi', direction: 'out', created_at: '2026-09-29 08:00:00.100' };
  const b: DmMessage = { message_id: 'm2', content: 'yo', direction: 'in', created_at: '2026-09-29 08:00:00.200', acked: 0 };
  const merged = mergeDm([a], [b, { ...a, content: 'hi!' }]);
  ck('合并去重、后到的覆盖', merged.length === 2 && merged.find(m => m.message_id === 'm1')!.content === 'hi!');
  ck('新的在前(毫秒级 created_at 也排得出)', merged[0].message_id === 'm2');
  ck('打开即读只 ack 对方发来、未读的', JSON.stringify(unackedIncomingIds(merged)) === '["m2"]');
  ck('自己发的、乐观中的不 ack', unackedIncomingIds([{ message_id: 'x', direction: 'in', pending: true }, { message_id: 'y', direction: 'out' }]).length === 0);
  const withAtt: DmMessage = { message_id: 'm3', direction: 'in', meta_json: JSON.stringify({ attachments: [{ type: 'file', file_id: 'f123456789', name: 'a.png', mime: 'image/png' }, { nope: 1 }] }) };
  ck('附件从 meta_json 取,坏项丢掉', dmAttachments(withAtt).length === 1 && isImageAttachment(dmAttachments(withAtt)[0]));
  ck('坏 meta_json 不抛', dmAttachments({ meta_json: '{oops' }).length === 0);
  const body = dmSendBody({ networkId: 'net', toUserId: 'u_b', message: 'hello', attachments: [{ file_id: 'f1', name: 'x.pdf', mime: 'application/pdf' }], clientRequestId: 'dmc_1' });
  ck('发送体:to_user_id / 附件 / client_request_id', body.to_user_id === 'u_b' && body.attachments?.[0].file_id === 'f1' && body.attachments?.[0].type === 'file' && body.client_request_id === 'dmc_1' && body.network_id === 'net');
  ck('没附件不带 attachments 键', !('attachments' in dmSendBody({ networkId: 'n', toUserId: 'u', message: 'm', clientRequestId: 'c' })));
  ck('client_request_id 每次不同', newClientRequestId(1, 0.1) !== newClientRequestId(1, 0.2));
  ck('SSE 私信判定', isHumanDmNotice({ kind: 'human_dm' }) && !isHumanDmNotice({ kind: 'agent_message' }) && !isHumanDmNotice(null));
}

// —— 私信不能变成幽灵 agent ——
{
  const body = {
    ok: true,
    messages: [
      { message_id: 'dm1', from_session: 'alice', kind: 'human_dm', content: 'hi', acked: 0, created_at: '2026-09-29 08:00:00' },
      { message_id: 'a1', from_session: 'agent-x', kind: 'agent_message', content: 'report', acked: 0, created_at: '2026-09-29 07:00:00' },
    ],
    unread: 2,
    pending_count: 2,
    unread_by_agent: { alice: 1, 'agent-x': 1, carol: 3 },
    unread_total: 5,
  };
  const s = stripHumanDms(body, new Set(['carol']));
  ck('messages 里去掉 human_dm 行', s.messages.length === 1 && s.messages[0].message_id === 'a1');
  ck('unread_by_agent 去掉本页私信发信人 + 已知人类', JSON.stringify(s.unread_by_agent) === '{"agent-x":1}');
  ck('unread_total 减掉被去掉的', s.unread_total === 1);
  ck('unread / pending_count 相应减掉,不为负', s.unread === 0 && s.pending_count === 0);
  ck('原对象不被改', body.messages.length === 2 && body.unread_by_agent.alice === 1);
  const old = { messages: [{ message_id: 'a1', from_session: 'agent-x' }], unread: 1 };
  ck('旧 hub(没有私信)→ 原样返回同一个对象', stripHumanDms(old, new Set()) === old);
  // 下游:角标 / 新消息分组 / 主动消息都拿到干净的 body
  const snap = { serverBody: s, ledger: initialUnreadState(), replyRows: [], replyUsername: 'me', replyWatermarks: {} } as any;
  const counts = agentUnreadCounts(snap);
  ck('角标里没有人名', !('alice' in counts) && !('carol' in counts) && counts['agent-x'] === 1);
  ck('「新消息」分组的时间里没有人名', !('alice' in latestMessageAtByAgent(snap)));
  ck('agent 会话的主动消息里没有私信', proactiveItemsForAgent(s.messages as any, 'alice').length === 0);
  const raw = agentUnreadCounts({ ...snap, serverBody: body });
  ck('反证:不剥的话 alice 会变成一个 agent 角标', raw.alice === 1);
}

// —— 新建用户:网络可选 ——
{
  const me: AuthMe = { user: { role: 'user' }, networks: [
    { network_id: 'n_own', network_name: 'mine', member_role: 'owner' },
    { network_id: 'n_team', network_name: 'team', member_role: 'admin' },
    { network_id: 'n_other', network_name: 'other', member_role: 'member' },
  ] };
  const choices = manageableNetworks(me, 'n_team');
  ck('只列我是 owner / admin 的网络', choices.map(c => c.network_id).sort().join(',') === 'n_own,n_team');
  ck('当前网络排第一', choices[0].network_id === 'n_team');
  const admin: AuthMe = { user: { role: 'admin' }, networks: [{ network_id: 'n_own', member_role: 'owner' }] };
  const all = manageableNetworks(admin, 'n_own', [{ network_id: 'n_x', network_name: 'x', name: 'X' }, { network_id: 'n_own', network_name: 'own' }]);
  ck('Hub 管理员 = GET /api/networks 的全部', all.length === 2 && all[0].network_id === 'n_own' && all[1].name === 'X');
  ck('Hub 管理员但 /api/networks 没取到 → 退回自己管的', manageableNetworks(admin, 'n_own', null).length === 1);
  ck('admin 角色:owner 网络能建管理员,admin 网络不能', canAddAdminsIn(me, 'n_own') && !canAddAdminsIn(me, 'n_team'));
}

// —— 接线 ——
{
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  const api = read('./api.ts');
  ck('唯一取数口剥掉私信', api.includes('.then(body => stripHumanDms(body))') || api.includes('.then(body => stripSystemNotices(stripHumanDms(body)))'));
  const listener = read('./DesktopMessageListener.tsx');
  ck('SSE 私信通知人员列表与会话', listener.includes('isHumanDmNotice(result.notice)') && listener.includes('emitHumanDm('));
  const agents = read('./AgentsScreen.tsx');
  ck('人员区块:/humans + /dm/threads,记录人类用户名', agents.includes('fetchHumans(cfg, cfg.networkId)') && agents.includes('fetchConversationThreads(') && agents.includes('noteHumanUsernames('));
  const dm = read('./DmChatScreen.tsx');
  ck('会话:读 /api/dm、ack、上传后发', dm.includes('fetchDmMessages(') && dm.includes('ackUserMessages(cfg, ids)') && dm.includes("uploadImage(cfg, prepared, { networkId, purpose: 'dm' })") && dm.includes('sendDm('));
  const app = read('../App.tsx');
  ck('三种布局都能打开私信', (app.match(/<DmChatScreen [^\n]*peer=\{dmPeerOf\(screen\)\}/g) || []).length === 3 && (app.match(/onOpenPerson=\{p => setScreen\(dmScreenFor\(p\)\)\}/g) || []).length === 3);
  const panel = read('./UserManagementPanel.tsx');
  ck('新建用户:网络可选并按所选网络提交', panel.includes('manageableNetworks(me, networkId, allNetworks)') && panel.includes('network_id: targetNet'));
}

// —— 人员区块在列表最上面(Vincent 2026-09-30「这个人员放太下面了」)——
{
  const rows = peopleRows([
    { user_id: 'u_a', username: 'chuqi' }, { user_id: 'u_b', username: 'chengshi' }, { user_id: 'u_c', username: 'vansin', display_name: '张三' },
  ], [], 'u_me');
  const all = shownPeople(rows, '', [], pinyinMatch);
  ck('人员:不搜索时全部显示,可折叠,标题人数 = 全部', all.visible && all.rows.length === 3 && all.total === 3 && all.collapsible && !all.collapsed);
  const folded = shownPeople(rows, '', [PEOPLE_GROUP_KEY], pinyinMatch);
  ck('人员:折叠后只剩标题(人数照旧)', folded.visible && folded.rows.length === 0 && folded.total === 3 && folded.collapsed);
  ck('人员:折叠状态与 agent 分组同存、可来回切', toggleCollapsed(toggleCollapsed([], PEOPLE_GROUP_KEY), PEOPLE_GROUP_KEY).length === 0 && parseCollapsed(JSON.stringify([PEOPLE_GROUP_KEY, '群星'])).includes(PEOPLE_GROUP_KEY));
  ck('人员:折叠键不会和分组名撞上(不可见字符开头)', PEOPLE_GROUP_KEY.charCodeAt(0) === 0);
  const hit = shownPeople(rows, 'cheng', [PEOPLE_GROUP_KEY], pinyinMatch);
  ck('人员:搜索按用户名过滤,且搜索时无视折叠、不可折叠', hit.rows.map(r => r.username).join() === 'chengshi' && !hit.collapsible && hit.total === 1);
  ck('人员:搜索支持显示名 + 拼音(zs → 张三)', shownPeople(rows, 'zs', [], pinyinMatch).rows.map(r => r.user_id).join() === 'u_c');
  ck('人员:搜不到 → 整块不画', !shownPeople(rows, 'zzzz', [], pinyinMatch).visible);
  ck('人员:没有人 → 整块不画', !shownPeople([], '', [], pinyinMatch).visible);

  const agents = readFileSync(new URL('./AgentsScreen.tsx', import.meta.url), 'utf8');
  const header = agents.indexOf('ListHeaderComponent={lastHidden || groupsVisible');
  const footer = agents.indexOf('ListFooterComponent={');
  // 2026-11-06 admin #4036:人员与已登记节点从列表**上方**挪到**下方**(footer) —— 新消息/会话要靠上。
  // 功能面(搜索/折叠/未读/私信入口)不变,只是位置换了;这条断言跟位置走,别按旧位置写。
  ck('顺序:人员在 ListFooterComponent(会话列表之后),不在列表头', header > 0 && agents.indexOf('testID="people-section"') > footer);
  ck('顺序:列表头里不再有人员区块', !agents.slice(header, footer).includes('people-section') && !agents.slice(header, footer).includes('renderPersonRow'));
  ck('人员标题可折叠(与分组同一个 toggleGroup,键 PEOPLE_GROUP_KEY)', agents.includes('onPress={() => toggleGroup(PEOPLE_GROUP_KEY)}'));
  ck('人员随搜索框过滤(同一个 pinyinMatch)', agents.includes('shownPeople(onOpenPerson ? applyConversationTabToPeople(people, effectiveTab, selectedPerson) : [], query, collapsed, pinyinMatch)'));
  ck('更紧凑对齐:首行偏移只算头部(群聊/分组),人员已移出头部不再参与', agents.includes('const top = listYRef.current + groupsOffset;') && !agents.slice(header, footer).includes('peopleHeaderHRef.current'));

  // —— #5885:「人员」区块默认折叠（新装 + 老设备升级一次性迁移，手动展开后记住偏好）——
  const fresh = applyPeopleDefaultFolded([], null);
  ck('人员默认折叠:新装/未迁移空列表自动并入 PEOPLE_GROUP_KEY', fresh.length === 1 && fresh[0] === PEOPLE_GROUP_KEY);
  const legacyUpgrade = applyPeopleDefaultFolded(['研发部'], null);
  ck('人员默认折叠:老设备已有其它折叠分组时保留原分组并并入 PEOPLE_GROUP_KEY', legacyUpgrade.includes('研发部') && legacyUpgrade.includes(PEOPLE_GROUP_KEY) && legacyUpgrade.length === 2);
  const alreadyFolded = applyPeopleDefaultFolded([PEOPLE_GROUP_KEY, '研发部'], null);
  ck('人员默认折叠:老设备原本已折叠人员时不重复插入', alreadyFolded.filter(x => x === PEOPLE_GROUP_KEY).length === 1 && alreadyFolded.length === 2);
  const userExpanded = applyPeopleDefaultFolded([], '1');
  ck('人员默认折叠:已迁移且用户手动展开(v1=1, 无键)→ 保持展开不强行收起', userExpanded.length === 0 && !userExpanded.includes(PEOPLE_GROUP_KEY));
  const userKeptFolded = applyPeopleDefaultFolded([PEOPLE_GROUP_KEY, '研发部'], '1');
  ck('人员默认折叠:已迁移且保持折叠(v1=1, 含键)→ 保持折叠', userKeptFolded.includes(PEOPLE_GROUP_KEY) && userKeptFolded.includes('研发部'));
  const malformedFlag = applyPeopleDefaultFolded([], '0');
  ck('人员默认折叠:非 1 标记按未迁移处理(fail-safe 默认收起)', malformedFlag.includes(PEOPLE_GROUP_KEY));
  const prefsSrc = readFileSync(new URL('./agent-list-prefs.ts', import.meta.url), 'utf8');
  ck('人员默认折叠:AgentsScreen 首帧初始态即收起 PEOPLE_GROUP_KEY', agents.includes('useState<string[]>([PEOPLE_GROUP_KEY])'));
  ck('人员默认折叠:prefs 读写 PEOPLE_DEFAULT_FOLDED_KEY 迁移标记',
    prefsSrc.includes("PEOPLE_DEFAULT_FOLDED_KEY = 'agent_list_people_default_folded_v1'")
    && prefsSrc.includes('applyPeopleDefaultFolded(saved, await readKey(PEOPLE_DEFAULT_FOLDED_KEY))')
    && prefsSrc.includes("[PEOPLE_DEFAULT_FOLDED_KEY]: '1'"));
}

console.log(`\n${p}/${n} passed`);
if (p !== n) process.exit(1);
