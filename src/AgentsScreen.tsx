// 节点列表页 —— 从 App.tsx 抽出(纯搬移;分组/排序/过滤逻辑另见 agents-list.ts)。
//
// 抽出的动机:App.tsx 已 673 行且是多人同时要改的文件(Tasks tab 等),
// 把这 220 行独立出来后,列表页的改动不再和导航结构互相踩。
// 🔴 样式必须从 ./app-styles 引入,不能在本文件复制一份 —— 那是 let 变量,
// 主题切换时整体重新赋值,复制的那份不会跟着变(见 app-styles.ts 头注释)。

import * as Clipboard from 'expo-clipboard';
import { fetchDepartmentNodes, fetchOrg } from './org-api';
import { departmentLabelsByAlias, groupPeopleByDepartment, managedDepartmentIds, type OrgData } from './org-model';
import { ManageDepartmentDesktop, ManageDepartmentIcon } from './ManageDepartment';
import { deptHeaderLayout, deptTreeRank } from './agent-list-dept-tree';
import {
  aggregateSectionUnreads,
  clampedDeptDepth,
  deptGuideOffsets,
  deptOnlineTone,
  filterCollapsedDeptDescendants,
  formatDeptPrefix,
  splitOnlineCountText,
} from './agent-dept-tree-style';
import {
  PHONE_LIST_BOTTOM_BREATHING,
  deptCardIndent,
  isPhoneGroupedListMode,
} from './agent-dept-card-model';

/** 子部门每一级缩进多少(分组标题和组里的 agent 行同一个数)。 */
const DEPT_INDENT = 14;
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Platform, Pressable, RefreshControl, SectionList, StyleSheet, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import AliasAvatar from './AliasAvatar';
import HumanAvatar from './HumanAvatar';
import { consumeAgentSearchFocus, subscribeAgentSearchFocus } from './shortcuts-store';
import { machineAliasLabel, uniqueHostnames } from './machine-alias';
import { ensureMachineAliases, machineAliasFor, subscribeMachineAliases } from './machine-alias-store';
import { useTranslation } from './i18n-react';
import './i18n-chat';
import './i18n-users';
import { agentsEmptyKind, isRestrictedIn } from './user-admin';
import { fetchAuthMe } from './user-admin-api';
import { applyMemberPresence, noteHumanUsernames, PEOPLE_GROUP_KEY, peopleRows, personPresence, shownPeople, type Human, type PersonPresence, type PersonRow } from './human-dm';
import { fetchHumans } from './human-dm-api';
import { applyConversationTabToGroups, applyGroupEvent, groupRows, groupSubtitle, shownGroups, type GroupRow } from './group-chat';
import { fetchConversationThreads } from './group-chat-api';
import { subscribeGroupChat } from './group-chat-bus';
import { localizedChatHeader as formatChatHeader } from './i18n-chat-time';
import GroupAvatar from './GroupAvatar';
import { subscribeHumanDm, subscribeMemberPresence } from './human-dm-bus';
import { isAgentOnline } from './chat-actions';
import { fetchStatus, fetchUserMessages, takeStatusPrefetch, type HubConfig, type Session,
  ackAgentMessages,
  ackUserMessages,
  fetchReplyInbox,
  fetchTasks,
  fetchHubNodes,
} from './api';
import { loadSessionsCache, saveSessionsCache } from './storage';
import RegisteredAgentsSection from './RegisteredAgentsSection';
import { searchCountLabel } from './registered-agents-view';
import { useAgentDirectory } from './agent-directory-hook';
import { registeredAgentRows, sessionIdentities } from './registered-agents';
import { colors, onThemeChange, radius, spacing, statusColor, themeMode, type, weight } from './theme';
import { fullTextTitleRef } from './full-text-title';
import { mobileGlowActive } from './glow-mode';
import { useGlassChrome } from './glass-chrome';
import { shadowOnly } from './elevation';
import { ds, fs, listText, uiScale } from './ui-scale';
import { denserRowPitch, publishListFirstRowTop } from './list-rail-align';
import { usePoll } from './usePoll';
import { retryUnreadPersistFromPoll } from './conversation-unread-persist';
import AgentUnreadBadge from './AgentUnreadBadge';
import { hasAgentDetailLine } from './agent-row-lines';
import DegradedBadge from './DegradedBadge';
import { nodeDegraded } from './node-degraded';
import { creatorBadgeByAlias } from './node-lineage';
import { formatUnreadBadge, type UnreadState } from './unread-ledger';
import { unreadCountForAgentRow } from './unread-badge';
import {
  bindUnreadAppState,
  getUnreadSnapshot,
  hubHasAgentUnread,
  ingestInboxMessagesBody,
  markAgentReadLocally,
  markAgentServerUnreadCleared,
  unackedIdsForAgent,
  ingestUserMessagesBody,
  replyUnreadCounts,
  subscribeUnread,
} from './unread-store';
import { canUseLocalNodeLogs, listAuthorizedLocalNodes, mergeOfflineAuthorizedSessions, syncAuthorizedLocalNodes } from './local-node-logs';
import { styles } from './app-styles';
import { applyCollapsed, buildSections, countShown, holdWhileActive, SORT_BY_ACTIVITY, toggleCollapsed } from './agents-list';
import { AGENT_ROW_AVATAR, AGENT_ROW_DOT, AGENT_ROW_GAP, AGENT_ROW_HEIGHT, AGENT_ROW_PAD_X, AGENT_ROW_PAD_Y, AGENT_ROW_SEPARATOR_INSET, AGENT_ROW_TOUCH_MIN, agentRowGeometry, agentRowModel, latestForAgentRow, latestMessageByAgent, rowActivity, rowStatus } from './agent-row-model';
import { GROUP_BY_CYCLE, GROUP_CHIP_VISUAL_HEIGHT, GROUP_OPTION_MIN_HEIGHT, GROUP_TOGGLE_HIT_SLOP, effectiveGroupBy as effectiveGroupByFor, groupByHint, groupByLabel, groupCountLabel, groupHeaderHint, groupUnlockHint, headerViewSuffix, runtimeGroupOf, runtimeGroupRank, statusGroupOf, statusGroupRank, type GroupBy } from './agent-list-grouping';
import { loadCollapsedGroups, loadConversationTab, peekConversationTab, saveCollapsedGroups, saveConversationTab, loadGroupBy, saveGroupBy } from './agent-list-prefs';
import { CONVERSATION_TABS, applyConversationTab, applyConversationTabToPeople, formatTabCount, unreadConversationCount, type ConversationTab } from './conversation-tab';
import { agentUnreadCounts, latestMessageAtByAgent } from './agent-unread-counts';
import { pinyinMatch } from './lib/pinyin';
import { ackAgentUnread } from './agent-ack';
import AgentRowMenu, { type AgentRowMenuTarget } from './AgentRowMenu';
import {
  agentRowMenuItems,
  clearManualUnread,
  hideConversation,
  isConversationHidden,
  markManualUnread,
  partitionHidden,
  pruneRevivedHidden,
  restoreConversation,
  rowBadgeWithManual,
  rowIsUnread,
  type AgentRowMenuKey,
} from './agent-row-menu';
import { bindConversationFlags, getConversationFlags, subscribeConversationFlags, updateConversationFlags } from './conversation-flags';
import { agentRowBadge, isHostSupervisorAlias, nodeRolesVersion, subscribeNodeRoles } from './daemon-node';
import { applyAgentFilter, filterLabel, isFilterActive, STATUS_FILTER_LABEL, type AgentListFilter, type AgentStatusFilter } from './server-stats';
import { pointerUi } from './pointer-ui';
import { conversationDraftKey, draftPreview, draftTextFor, useDraftsVersion, type DraftConversation } from './composer-drafts';
import { rememberAgentNetworks } from './agent-network';
import AvatarStatusRing from './AvatarStatusRing';
import { isAliasInViewport, sameAliasSet } from './avatar-motion';
import { agentQueryScope } from './nav-chrome';
import { descriptionByAlias } from './node-description';
import { getSharedTaskTimeResolver, recallAgentQuery, recallAgentScroll, recallLiveSessions, rememberAgentQuery, rememberAgentScroll, rememberLiveSessions, shouldApplyDiskSessionsCache } from './warm-resume-state';
import { agentListInitialRenderCount, shouldPersistAgentScroll } from './edge-swipe-back-model';

// 受限成员的空态文案比「还没有 agent」长,窄屏会折行:居中并留出与列表同宽的边距。
const restrictedEmptyCopy = () => ({ textAlign: 'center' as const, paddingHorizontal: spacing.xl });


export default function AgentsScreen({
  cfg,
  onOpenChat,
  onOpenPicker,
  onOpenNodeDetail,
  onOpenPerson,
  selectedPerson,
  onOpenGroup,
  selectedGroup,
  compact = false,
  narrow = false,
  selectedAlias,
  pinnedAliases = [],
  onTogglePin,
  onOpenChatWindow,
  mutedAliases = [],
  onToggleMute,
  preview,
  filter,
}: {
  cfg: HubConfig;
  /** #769: networkId = 点的那一行所在网络(会话要打到它,不是当前网络)。 */
  onOpenChat: (alias: string, networkId?: string) => void;
  /** #338 — top-right `+` opens the host_supervisor picker modal. */
  onOpenPicker: () => void;
  /** 会话行菜单里的「节点详情」(2026-09-26 起长按改成弹菜单,以前长按直接进这里)。
   *  没有 onTogglePin 的列表(桌面「服务器 → 节点」)没有菜单,长按仍直接进节点详情。
   *  `onPress` remains the high-frequency path to chat and is NOT changed (通信龙 red-line 71ee862d). */
  onOpenNodeDetail: (alias: string) => void;
  /** 人员区块(同网络的其他人,私信)。不传 = 不画(比如「服务器 → 节点」那个列表)。 */
  onOpenPerson?: (person: Human) => void;
  /** 当前打开的私信对象(用户名),行高亮。 */
  selectedPerson?: string;
  /** 群聊区块(RFC-042,Hub ≥ .93)。不传 = 不画;Hub 的 /api/dm/threads 没有 group_threads = 也不画。 */
  onOpenGroup?: (group: { group_id: string; name: string }) => void;
  /** 当前打开的群(group_id),行高亮。 */
  selectedGroup?: string;
  compact?: boolean;
  /** Android / tablet two-pane narrow mode (<= 210 dp, down to 180 dp): avatar + alias only, hides search & previews. */
  narrow?: boolean;
  selectedAlias?: string;
  pinnedAliases?: string[];
  onTogglePin?: (alias: string) => void;
  onOpenChatWindow?: (alias: string) => void;
  /** 0.2.107:本账号下「消息免打扰」的 agent —— 行上画一个静音铃铛。 */
  mutedAliases?: readonly string[];
  /** 桌面右键菜单里的「消息免打扰」开关(手机在会话页右上角)。 */
  onToggleMute?: (alias: string) => void;
  /** GUI 夹具 / 手势底层预览：跳过 Hub 拉取；liveUnderlay=true 时复用实时未读与草稿快照（#5969）。 */
  preview?: { sessions: Session[]; ledger: UnreadState; serverBody: unknown; liveUnderlay?: boolean };
  /** 从服务器页的状态卡片 / 分组行进来时带的筛选(server-stats.ts)。每次导航是一个新对象;
   *  undefined 不清除已有筛选 —— 双栏里点开会话时列表不该丢掉筛选。 */
  filter?: AgentListFilter | null;
}) {
  const { t } = useTranslation();
  const isNarrow = !compact && narrow;
  const narrowAvatarSize = Math.min(rowGeom().avatar, ds(34));
  const rowAvatarSize = isNarrow ? narrowAvatarSize : rowGeom().avatar;
  const glass = useGlassChrome();
  // #632 草稿(微信同款):有没发出去的字的会话,行上用红色「[草稿]」+ 开头几个字代替最后一条消息预览。
  // 正开着的那个会话不画(双栏里一边打字一边看自己的草稿行跳没有意义)。
  useDraftsVersion();
  const syntheticPreview = Boolean(preview && !preview.liveUnderlay);
  const draftFor = (conversation: DraftConversation, open: boolean): string =>
    open || syntheticPreview ? '' : draftTextFor(conversationDraftKey(cfg, conversation));
  const draftLine = (text: string, style: any, testID: string) => (
    <Text dense selectable={false} numberOfLines={1} style={style} testID={testID}>
      <Text dense selectable={false} style={{ color: colors.failed }}>{t('chat.draftTag')}</Text>
      {' '}{draftPreview(text)}
    </Text>
  );
  // #5428:切到别的 tab 再回来,搜索词不再清空。按 账号(profile / 用户名)+ Hub + 网络 记,
  // 同一 Hub 的不同账号、不同网络互不串;组件没卸载但换了账号 / 网络时,也换成那一份。
  const queryScope = agentQueryScope(cfg);
  const initialLiveSessions = preview ? preview.sessions : recallLiveSessions<Session>(queryScope);
  const [sessions, setSessions] = useState<Session[]>(initialLiveSessions ?? []);
  // Hub #3711 —— 机器别名：同一台机器的多个节点按 hostname 去重后各查一次。
  const [machineAliasTick, setMachineAliasTick] = useState(0);
  useEffect(() => subscribeMachineAliases(() => setMachineAliasTick(v => v + 1)), []);
  useEffect(() => {
    if (preview) return;
    ensureMachineAliases(cfg, uniqueHostnames(sessions.map(row => row.hostname)));
  }, [cfg, sessions, machineAliasTick, preview]);
  const machineLineFor = (row: Session) => {
    const alias = machineAliasFor(cfg, row.hostname);
    const label = machineAliasLabel(row.hostname, alias ?? null);
    // 没有任何机器信息（老 Hub 没带 hostname）就不画，不留空行。
    return label && label !== row.alias ? label : '';
  };
  // #725: registered nodes with no session are a separate read-only block. They are
  // NOT list rows: the list is Session-shaped and a synthetic status would look online.
  const agentDirectory = useAgentDirectory(cfg, !preview);
  // 默认折叠：49 个「已登记节点」铺在列表最前面会把真正的 Agent 顶到屏幕外（admin 2026-10-22 反馈）。
  const [registeredCollapsed, setRegisteredCollapsed] = useState(true);
  const [loading, setLoading] = useState(!preview && !(initialLiveSessions && initialLiveSessions.length > 0));
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [query, setQueryState] = useState(() => recallAgentQuery(queryScope));
  const setQuery = useCallback((q: string) => { rememberAgentQuery(queryScope, q); setQueryState(q); }, [queryScope]);
  const listRef = useRef<any>(null);
  const initialScrollYRef = useRef<number>(recallAgentScroll(queryScope));
  const pendingRestoreYRef = useRef<number | null>(initialScrollYRef.current > 0 ? initialScrollYRef.current : null);
  const userScrolledRef = useRef(false);
  const listLayoutHRef = useRef(0);
  const listContentHRef = useRef(0);
  const applyPendingScrollRestore = useCallback((contentH?: number, layoutH?: number) => {
    if (typeof contentH === 'number' && contentH > 0) listContentHRef.current = contentH;
    if (typeof layoutH === 'number' && layoutH > 0) listLayoutHRef.current = layoutH;
    const targetY = pendingRestoreYRef.current;
    if (userScrolledRef.current || targetY === null || targetY <= 0) return;
    listRef.current?.getScrollResponder?.()?.scrollTo?.({ y: targetY, animated: false });
    if (
      listContentHRef.current > 0 &&
      listLayoutHRef.current > 0 &&
      listContentHRef.current >= targetY + listLayoutHRef.current - 2
    ) {
      pendingRestoreYRef.current = null;
    }
  }, []);
  const lastQueryScope = useRef(queryScope);
  useEffect(() => {
    const savedY = recallAgentScroll(queryScope);
    initialScrollYRef.current = savedY;
    if (savedY <= 0) {
      pendingRestoreYRef.current = null;
      return;
    }
    pendingRestoreYRef.current = savedY;
    userScrolledRef.current = false;
    const raf = requestAnimationFrame(() => applyPendingScrollRestore());
    const timer = setTimeout(() => {
      if (!userScrolledRef.current && pendingRestoreYRef.current !== null) {
        applyPendingScrollRestore();
        pendingRestoreYRef.current = null;
      }
    }, 600);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [queryScope, applyPendingScrollRestore]);
  useEffect(() => {
    if (lastQueryScope.current === queryScope) return;
    lastQueryScope.current = queryScope;
    setQueryState(recallAgentQuery(queryScope));
  }, [queryScope]);
  // 多用户 Agent 权限:当前网络里我是不是受限成员(只看管理员分配的 Agent)。决定空列表说什么。
  const [restricted, setRestricted] = useState(false);
  const [selfUserId, setSelfUserId] = useState<string | undefined>(undefined);
  // 部门分组用的网络:登录档案里没有 networkId(手机上的旧登录)时,用 /api/auth/me 的当前网络补上。
  // admin 2026-11-16「手机端的组织架构没出来」:手机列表的「分组 · 部门」退回了前缀分组。
  const [orgNetworkId, setOrgNetworkId] = useState<string | undefined>(cfg.networkId);
  // 部门负责人(RFC-040,Hub ≥ .91):/api/auth/me 的 managed_department_ids 非空 → 桌面侧栏「人员」上方多一项「管理本部门」。
  // 旧 Hub 没有这个字段 → 空,入口不出现。
  const [managedDepts, setManagedDepts] = useState<{ ids: string[]; networkName: string }>({ ids: [], networkName: '' });
  const [manageDeptOpen, setManageDeptOpen] = useState(false);
  useEffect(() => {
    if (preview) return;
    let live = true;
    void fetchAuthMe(cfg).then(me => {
      if (!live) return;
      setRestricted(isRestrictedIn(me, cfg.networkId));
      setSelfUserId(me?.user?.user_id ?? undefined);
      setOrgNetworkId(cfg.networkId || (me as any)?.current_network || me?.networks?.[0]?.network_id || undefined);
      const net = (me?.networks ?? []).find(n => n.network_id === cfg.networkId);
      setManagedDepts({ ids: managedDepartmentIds(me, cfg.networkId), networkName: net?.network_name ?? '' });
    }).catch(() => {});
    return () => { live = false; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId, preview]);
  // 人员(hub#2086):同网络的其他人 + 各自私信未读。旧 hub 没有这些接口 → 空,区块不出现。
  const [people, setPeople] = useState<PersonRow[]>([]);
  // 组织架构(board #419):有部门、且有人分了部门时,「人员」按部门分小组(部门路径做小标题,未分配的最后)。
  // 旧 Hub 没有 /departments → null,照旧一个平的列表。
  const [org, setOrg] = useState<OrgData | null>(null);
  /** alias → 部门名(Hub 的真实归属)。空 Map = 退回 alias 前缀分组,行为与以前一致。
   *  admin 2026-10-26:「军团里面能分组吗…有明显的划分区」—— 按部门分比猜前缀可靠。 */
  const [deptByAlias, setDeptByAlias] = useState<Map<string, string>>(new Map());
  /** alias → 节点职责/签名单行摘要（Hub nodes.description，#5501）。无摘要时不占位。 */
  const [descByAlias, setDescByAlias] = useState<Map<string, string>>(new Map());
  const [creatorByAlias, setCreatorByAlias] = useState<Map<string, string>>(new Map());
  /** 刚被「不显示该对话」的那条 + 撤销条(误点一次就消失,用户会以为丢了)。 */
  const [lastHidden, setLastHidden] = useState<{ alias: string; at: number } | null>(null);
  // 群会话(RFC-042):和私信同一次 /api/dm/threads 拿到。null = 这个 Hub 没有群(没有 group_threads 字段)→ 区块不画。
  const [groups, setGroups] = useState<GroupRow[] | null>(null);
  const loadPeople = useCallback(async () => {
    if (!onOpenPerson || !cfg.networkId || preview || !selfUserId) return;
    try {
      const humans = await fetchHumans(cfg, cfg.networkId);
      noteHumanUsernames(humans.map(h => h.username));
      const conv = await fetchConversationThreads(cfg, cfg.networkId).catch(() => ({ threads: [], groupThreads: null }));
      setPeople(peopleRows(humans, conv.threads, selfUserId));
      setGroups(onOpenGroup && conv.groupThreads ? groupRows(conv.groupThreads) : null);
    } catch { setPeople([]); setGroups(null); }
  }, [cfg.serverUrl, cfg.token, cfg.networkId, !!onOpenPerson, !!onOpenGroup, preview, selfUserId]);
  usePoll(loadPeople, 15000, [loadPeople]);
  // 部门树单独读(以前夹在 loadPeople 里:人员接口失败、或档案缺 networkId 时整棵树都不读 ⇒ 列表退回前缀分组)。
  const loadOrg = useCallback(async () => {
    if (preview || !orgNetworkId) return;
    await fetchOrg(cfg, orgNetworkId).then(setOrg).catch(() => { /* 读不到部门就不分组 */ });
  }, [cfg.serverUrl, cfg.token, orgNetworkId, preview]);
  usePoll(loadOrg, 60000, [loadOrg]);
  useEffect(() => subscribeHumanDm(() => { void loadPeople(); }), [loadPeople]);
  // 群消息 / 已读的实时变化:Hub 在事件里带了我的未读数,就地改那一行;列表里没有这个群(新入群)→ 整表重拉。
  useEffect(() => subscribeGroupChat(ev => {
    if (!ev) { void loadPeople(); return; }
    let missing = false;
    setGroups(rows => {
      if (!rows) return rows;
      const next = applyGroupEvent(rows, ev);
      if (next === null) { missing = true; return rows; }
      return next;
    });
    if (missing) void loadPeople();
  }), [loadPeople]);
  // 在线状态的实时变化(hub 的 member_presence):就地改那一行。旧 hub 不推,只剩 15 s 轮询里的 online 字段。
  useEffect(() => subscribeMemberPresence(ev => setPeople(rows => applyMemberPresence(rows, ev))), []);
  // 设置 → 快捷键 的「搜索会话」(默认 ⌘/Ctrl+K,App.tsx DesktopWorkspace 发起):只有桌面列表栏
  // (compact)接。搜索框平时 > 10 个 agent 才出现;按了快捷键就算 agent 少也临时露出来并聚焦。
  // 从别的页切回来时列表刚挂上、会话还在加载,搜索框可能还没渲染:记下「要聚焦」,等它出现的那次渲染后再聚焦。
  const searchRef = useRef<any>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [, setSearchFocusTick] = useState(0);
  const wantSearchFocus = useRef(false);
  useEffect(() => {
    if (!compact) return;
    const take = () => {
      if (!consumeAgentSearchFocus()) return;
      wantSearchFocus.current = true;
      setSearchOpen(true);
      setSearchFocusTick(n => n + 1);
    };
    take();
    return subscribeAgentSearchFocus(take);
  }, [compact]);
  useEffect(() => {
    if (!wantSearchFocus.current || !searchRef.current) return;
    wantSearchFocus.current = false;
    searchRef.current.focus?.();
    searchRef.current.select?.();
  });
  const [activeFilter, setActiveFilter] = useState<AgentListFilter | null>(filter ?? null);
  useEffect(() => { if (filter) setActiveFilter(filter); }, [filter]);
  const filtering = isFilterActive(activeFilter);
  // 会话行菜单(长按 / 右键,AgentRowMenu):对着哪一行、按在哪。只有会话列表有菜单 —— 能置顶的列表才是会话列表。
  const rowMenu = !!onTogglePin;
  // 鼠标 + 键盘(pointer-ui.ts,Tauri 壳任何宽度):右键开菜单,不挂长按。
  const pointer = pointerUi();
  const [menuFor, setMenuFor] = useState<AgentRowMenuTarget | null>(null);
  const openRowMenu = useCallback((alias: string, x: number, y: number) => setMenuFor({ alias, x, y }), []);
  // 本机的「不显示该对话」「标为未读」(conversation-flags.ts),按账号分。
  useEffect(() => { bindConversationFlags(cfg); }, [cfg.profileId, cfg.serverUrl, cfg.username]);
  const convFlags = useSyncExternalStore(subscribeConversationFlags, getConversationFlags, getConversationFlags);
  // #692:谁是守护节点来自 App 轮询的 /api/nodes;变了要重画行(红点)。
  const rolesVersion = useSyncExternalStore(subscribeNodeRoles, nodeRolesVersion, nodeRolesVersion);
  const [showHidden, setShowHidden] = useState(false);
  const [hoveredAlias, setHoveredAlias] = useState<string | null>(null);
  const [unreadSnap, setUnreadSnap] = useState(getUnreadSnapshot);
  useEffect(() => subscribeUnread(() => setUnreadSnap(getUnreadSnapshot())), []);
  useEffect(() => { bindUnreadAppState(); }, []);

  // 「新消息」组(Vincent 2026-09-25「有消息的那些节点,你要置顶」):未读数取自 agentUnreadCounts ——
  // 托盘角标用的同一个函数,列表和托盘永远是同一组会话。
  const liveUnread = useMemo(() => {
    const src = preview && !preview.liveUnderlay
      ? { serverBody: preview.serverBody, ledger: preview.ledger, replyRows: [], replyUsername: '', replyWatermarks: {} }
      : unreadSnap;
    return { counts: agentUnreadCounts(src), lastAt: latestMessageAtByAgent(src) };
    // rolesVersion:守护节点不计未读(agent-unread-counts.ts),名单变了要重算「新消息」组。
  }, [preview, unreadSnap, rolesVersion]);
  // Row right column + preview line (phone / two-pane rows): the same snapshot as the counts.
  const latestByAgent = useMemo(() => latestMessageByAgent(preview && !preview.liveUnderlay
    ? { serverBody: preview.serverBody, replyRows: [], replyUsername: '' }
    : unreadSnap), [preview, unreadSnap]);
  const chatLatest = preview && !preview.liveUnderlay ? undefined : unreadSnap.chatLatest;
  const rowLatest = useCallback(
    (s: Pick<Session, 'alias' | 'network_id'>) => latestForAgentRow(latestByAgent, chatLatest, s.alias, s.network_id ?? cfg.networkId),
    [latestByAgent, chatLatest, cfg.networkId],
  );
  // Rows whose second line is the task text get the time of the task that text came from
  // (agent-task-time.ts). Reused across tab switches / warm remounts per (hub, token, network)
  // so resolved timestamps never flash empty/stale on resume (#5421).
  const taskTimes = useMemo(() => getSharedTaskTimeResolver(
    `${cfg.serverUrl}|${cfg.token}|${cfg.networkId ?? ''}`,
    async alias => (await fetchTasks(cfg, { to_name: alias, limit: 1, skipStats: true })).tasks ?? [],
  ),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [cfg.serverUrl, cfg.token, cfg.networkId]);
  const [taskTimesTick, setTaskTimesTick] = useState(0);
  useEffect(() => taskTimes.subscribe(() => setTaskTimesTick(n => n + 1)), [taskTimes]);
  useEffect(() => {
    if (preview) return;
    void taskTimes.request(sessions
      .filter(s => s.task && (!rowLatest(s)?.text || isAgentOnline(s.status)))
      .map(s => ({ alias: s.alias, text: s.task ?? '', online: isAgentOnline(s.status) })));
  }, [preview, sessions, rowLatest, taskTimes]);
  // Row activity time per alias — what `sortByActivity` orders by (off by default: SORT_BY_ACTIVITY).
  const activityByAlias = useMemo(() => {
    const out = new Map<string, number>();
    for (const s of sessions) out.set(s.alias, rowActivity(s, rowLatest(s), taskTimes.timeFor(s.alias, s.task)).at);
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, rowLatest, taskTimes, taskTimesTick]);
  // Folded group headers, remembered per device (agent-list-prefs.ts).
  // 首帧默认收起「人员」区块（admin 2026-11-30 #5885），避免异步读盘前短暂展开闪烁。
  const [collapsed, setCollapsed] = useState<string[]>([PEOPLE_GROUP_KEY]);
  useEffect(() => {
    let live = true;
    loadCollapsedGroups().then(v => { if (live) setCollapsed(v); }).catch(() => {});
    return () => { live = false; };
  }, []);
  // 分组视图(0.477):部门(默认) / 在线态。按设备记住;切换只影响分区方式,不改搜索/筛选/未读口径。
  const [groupBy, setGroupBy] = useState<GroupBy>('department');
  // 分组选项那一行是否展开(#5422:从按钮里提出来,两种布局共用一份)。
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  // 一句临时说明(0.484):选了分组但清掉了搜索前缀时,告诉用户为什么搜索被清了。
  const [groupNote, setGroupNote] = useState('');
  useEffect(() => {
    let live = true;
    loadGroupBy().then(v => { if (live) setGroupBy(v); }).catch(() => {});
    return () => { live = false; };
  }, []);
  // 0.484:搜索把分组锁住时(status= / runtime=),用户点别的一档要同时把那段前缀查询清掉,
  // 否则会出现「点了按部门,列表还是按在线态」——查询优先级更高,不说明白就是 bug 观感。
  const selectGroupBy = (next: GroupBy) => {
    const unlock = groupUnlockHint(query);
    setGroupBy(next);
    void saveGroupBy(next);
    if (unlock) {
      setQuery('');
      setGroupNote(unlock);
    }
  };
  // 「全部 / 未读 N」(board #449,conversation-tab.ts):只在会话列表(能置顶的那个)上出现,每台设备记住选了哪个。
  // 首帧用内存 / localStorage 里的值(peekConversationTab),手机从会话返回时不会先闪「全部」。
  const showTabs = rowMenu;
  const [tab, setTabState] = useState<ConversationTab>(() => peekConversationTab() ?? 'all');
  useEffect(() => {
    if (peekConversationTab()) return;
    let live = true;
    loadConversationTab().then(v => { if (live) setTabState(v); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const setTab = useCallback((next: ConversationTab) => {
    setTabState(next);
    void saveConversationTab(next);
  }, []);
  const effectiveTab: ConversationTab = showTabs ? tab : 'all';
  const toggleGroup = useCallback((title: string) => {
    setCollapsed(prev => {
      const next = toggleCollapsed(prev, title);
      void saveCollapsedGroups(next);
      return next;
    });
  }, []);
  // 指针在列表行间移动 / 滚动的这一小段时间里,先按住上一份分组输入,停手 1.2s 后再换成最新的 ——
  // 否则新消息把行顶下去,光标底下的那一行会跳走。只按住「活动中」,鼠标停在列表上不动时照常上浮。
  const [listActive, setListActive] = useState(false);
  const activeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markListActive = useCallback(() => {
    setListActive(true);
    if (activeTimer.current) clearTimeout(activeTimer.current);
    activeTimer.current = setTimeout(() => setListActive(false), 1200);
  }, []);
  useEffect(() => () => { if (activeTimer.current) clearTimeout(activeTimer.current); }, []);
  const heldUnread = useRef<typeof liveUnread | null>(null);
  const floatInput = holdWhileActive(heldUnread.current, liveUnread, listActive);
  heldUnread.current = floatInput;

  // RN Web's bubbling onContextMenu can run after WKWebView has already
  // decided to show its native "Reload" menu. Intercept in the capture phase
  // at document level so desktop agent rows only ever show our own menu.
  // 手机布局的 web 导出(安卓 UA 的浏览器)行上也挂了 data-agent-alias,右键同样出这份菜单。
  useEffect(() => {
    const doc = (globalThis as any).document;
    if (!rowMenu || Platform.OS !== 'web' || !doc?.addEventListener) return;
    const handleContextMenu = (event: any) => {
      const row = event.target?.closest?.('[data-agent-alias]');
      const alias = row?.getAttribute?.('data-agent-alias');
      if (!alias) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      event.stopImmediatePropagation?.();
      // 夹进窗口由 anchorRowMenu 做(菜单高度随项数变,这里不猜)。
      openRowMenu(alias, event.clientX ?? event.pageX ?? 180, event.clientY ?? event.pageY ?? 180);
    };
    doc.addEventListener('contextmenu', handleContextMenu, true);
    return () => doc.removeEventListener('contextmenu', handleContextMenu, true);
  }, [rowMenu, openRowMenu]);

  const load = useCallback(async () => {
    if (preview) {
      setSessions(preview.sessions);
      setFailed(false);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    // First load consumes the boot prefetch if it's still in-flight/fresh;
    // polls and later loads fall through to a normal fetch.
    const statusRead = takeStatusPrefetch(cfg) ?? fetchStatus(cfg);
    // The two unread reads don't depend on the status read: start all three together. Chained,
    // the badges landed three round trips after launch (~2.3 s China → US on desktop) instead of
    // one. They are still applied in the same order as before.
    const userMessagesRead = fetchUserMessages(cfg, 50);
    const inboxRead = fetchReplyInbox(cfg);
    userMessagesRead.catch(() => {});
    inboxRead.catch(() => {});
    try {
      const data = await statusRead;
      const next = data.sessions ?? [];
      setSessions(next);
      rememberLiveSessions(queryScope, next);
      rememberAgentNetworks(cfg, next);
      setFailed(false);
      // Persist for the next cold start's stale-while-revalidate paint.
      saveSessionsCache(next, cfg.profileId);
      // 桌面端在线时静默同步本账号+网络的离线日志授权缓存（10 分钟节流，节点 ID 集合变化立刻同步），供冷启动断网直读。
      if (canUseLocalNodeLogs()) {
        void syncAuthorizedLocalNodes(cfg, { nodeIds: next.map(s => s.node_id), source: 'sessions' });
      }
    } catch {
      /* keep last good list; on desktop cold-start offline, surface locally authorized nodes from Rust cache */
      if (canUseLocalNodeLogs()) {
        const authorized = await listAuthorizedLocalNodes(cfg, { refresh: false });
        if (authorized.length) {
          setSessions(prev => mergeOfflineAuthorizedSessions(prev, authorized));
        }
      }
      setFailed(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
      void retryUnreadPersistFromPoll();
    }
    try {
      ingestUserMessagesBody(await userMessagesRead);
    } catch {
      /* 列表照常显示；服务端未读拿不到时 unreadCountForAgentRow 退回 ledger */
    }
    try {
      // agent 回给用户的消息在 inbox 表(alias 分支),不在 user_inbox —— 红点的另一半(reply-unread.ts)
      ingestInboxMessagesBody(await inboxRead, cfg.username);
    } catch {
      /* 拿不到就沿用上一份 replyRows */
    }
  }, [cfg, preview]);

  // Perf (load time): paint the last-known agents from the disk cache
  // immediately so cold start shows content instead of a blank spinner; the
  // live fetch below refreshes within the same tick. Never overwrite fresher
  // live sessions already fetched in this process (#5421).
  useEffect(() => {
    if (preview) return;
    if (!shouldApplyDiskSessionsCache(sessions.length, queryScope)) return;
    let live = true;
    loadSessionsCache(cfg.profileId).then(cached => {
      if (live && cached && cached.length && shouldApplyDiskSessionsCache(0, queryScope)) {
        setSessions(prev => (shouldApplyDiskSessionsCache(prev.length, queryScope) ? cached : prev));
        setLoading(false);
      }
    });
    return () => { live = false; };
  }, [cfg.profileId, queryScope]);

  // Foreground-only polling: 10s while visible, paused in background, instant
  // refresh on resume (shared hook — see usePoll).
  usePoll(load, 10000, [load]);

  // 153 agents on the real hub made the flat list unusable. Vincent (tg
  // 1094): group by team so agents are findable, and stop showing offline
  // ones up front. We bucket by team prefix (derived from the alias), order
  // rows inside each team working → idle-online → offline, and sink teams
  // that have no online member to the bottom — so offline never floats up.
  // NOTE: this useMemo MUST stay above the early returns below — a hook after
  // a conditional return changes hook order between renders and crashes (the
  // v0.1.28 launch-crash regression, Vincent tg 1098).
  // 分组/过滤/排序全部下沉到 agents-list.ts(纯逻辑,有 21 条断言钉住;
  // 组内排序的三级与 web 的数据源差异见那边的注释)。
  // NOTE: 这个 useMemo 必须留在下面的 early return 之上 —— hook 出现在条件
  // 返回之后会改变 hook 顺序并崩溃(v0.1.28 launch-crash,Vincent tg 1098)。
  const q = query.trim();
  // 「不显示该对话」的行不进分组,收在列表底部「已隐藏的对话」里;来了更新的消息自动回来(agent-row-menu.ts)。
  const { visible: visibleSessions, hidden: hiddenSessions } = useMemo(
    () => partitionHidden(sessions, convFlags, alias => liveUnread.lastAt[alias] ?? 0, !!q),
    [sessions, convFlags, liveUnread, q],
  );
  useEffect(() => {
    updateConversationFlags(f => pruneRevivedHidden(f, liveUnread.lastAt));
  }, [liveUnread]);
  // 未读视图:只留有未读的会话 + 正打开着的那一个(读完也不在用户眼前抽走,离开它之后才消失)。
  // 判据用 floatInput —— 与「新消息」组同一份(指针在列表上移动时按住),行不会在光标底下消失。
  const tabbedSessions = useMemo(
    () => applyConversationTab(visibleSessions, effectiveTab, { counts: floatInput.counts, manualUnread: convFlags.manualUnread }, selectedAlias),
    [visibleSessions, effectiveTab, floatInput, convFlags, selectedAlias],
  );
  // 「未读 N」:实时数(不按住),只数列表里会出现的会话(可见的 agent + 人员)。
  const unreadTabCount = unreadConversationCount(
    visibleSessions.map(s => s.alias),
    { counts: liveUnread.counts, manualUnread: convFlags.manualUnread },
    [...(onOpenPerson ? people : []), ...(groups ?? [])],
  );
  // 在线态分区的数据源:直接读会话上的 status(hub 的 working/running/online/… 两种历史写法都有)。
  // 0.482:输入 `status=` / `runtime=` 前缀时,本次分区跟着查询走(不改用户存的偏好)。
  const viewGroupBy = effectiveGroupByFor(groupBy, query);
  const statusByAlias = useMemo(() => {
    const m = new Map<string, string | undefined>();
    for (const s of tabbedSessions) m.set(s.alias, s.status);
    return m;
  }, [tabbedSessions]);
  // 按运行时分区(0.478):同样直接读会话上的 runtime,不需要新接口。
  const runtimeByAlias = useMemo(() => {
    const m = new Map<string, string | null | undefined>();
    for (const s of tabbedSessions) m.set(s.alias, s.runtime ?? null);
    return m;
  }, [tabbedSessions]);
  const deptRank = useMemo(() => deptTreeRank(org), [org]);
  const sections = useMemo(
    () => buildSections(applyAgentFilter(tabbedSessions, activeFilter), query, {
      // 搜索也命中部门名:分区改成按部门之后,「搜 TMWork 找到这一部门的 agent」比
      // 「只搜 alias」更符合直觉(admin 2026-10-26 的分区诉求)。alias 命中逻辑不变。
      match: (alias, q) => pinyinMatch(alias, q) || (deptByAlias.get(alias) ?? '').toLowerCase().includes(q.trim().toLowerCase()),
      sort: {
        pinned: alias => pinnedAliases.includes(alias),
        sortByActivity: SORT_BY_ACTIVITY,
        activityAt: alias => activityByAlias.get(alias) ?? 0,
      },
      // While the list says “名称前缀”, unread agents belong to their visible prefix too.
      // Keep badges and the unread tab driven by the same counts; only suppress promotion.
      unread: viewGroupBy === 'department' && !deptByAlias.size ? undefined : {
        count: alias => floatInput.counts[alias] ?? 0, lastMessageAt: alias => floatInput.lastAt[alias] ?? 0,
      },
      // 有部门数据时,没有归属的 agent 统一进「未归属」——按部门分区就要把没分配的也显式列出来,
      // 否则它们会被前缀拆成好几种「看起来像部门」的组。没有部门数据时 undefined = 旧行为。
      teamOf: alias => (viewGroupBy === 'status'
        ? statusGroupOf(statusByAlias.get(alias))
        : viewGroupBy === 'runtime'
          ? runtimeGroupOf(runtimeByAlias.get(alias))
          : (deptByAlias.size ? (deptByAlias.get(alias) ?? '未归属') : undefined)),
      // 在线态分区要固定顺序(正在工作→在线→异常→离线→未上报),否则离线会因为「在线人数同为 0」
      // 跟「未上报」按拼音混排。部门分区不传,保持原行为。
      // 部门分区按组织树排(父在前、子跟在后,未归属最后;管理员 2026-11-14)。
      teamOrder: viewGroupBy === 'status' ? statusGroupRank : viewGroupBy === 'runtime' ? runtimeGroupRank : deptByAlias.size ? deptRank : undefined,
    }),
    [tabbedSessions, activeFilter, query, pinnedAliases, floatInput, activityByAlias, deptByAlias, viewGroupBy, statusByAlias, runtimeByAlias, deptRank],
  );
  // #725: only rows that prove a registered identity, minus aliases the list already
  // shows as real sessions (double-rendering the same name would be worse than hiding it).
  const registeredRows = useMemo(() => {
    // Dedupe by exact (network_id, node_id) only: a shared alias across networks is
    // a different node, and a legacy session without identity proves nothing.
    return registeredAgentRows(agentDirectory.rows, {
      query,
      match: pinyinMatch,
      excludeIdentities: sessionIdentities(sessions),
    });
  }, [agentDirectory.rows, sessions, query]);
  const shownCount = countShown(sections);
  const deptTreeView = viewGroupBy === 'department' && deptByAlias.size > 0;
  const baseShownSections = useMemo(() => applyCollapsed(sections, collapsed, query), [sections, collapsed, query]);
  // 部门树模式下父部门折叠时级联收起子孙部门，保证箭头（› 收起 / ⌄ 展开）与可见子树严格一致。
  const shownSections = useMemo(
    () => (deptTreeView && !query.trim() ? filterCollapsedDeptDescendants(baseShownSections) : baseShownSections),
    [baseShownSections, deptTreeView, query],
  );
  // 手机单栏下（部门 / 名称前缀 / 在线态 / 运行时）统一采用连续圆角卡片容器，桌面侧栏与折叠屏窄栏保持原树形样式。
  const phoneDeptCards = isPhoneGroupedListMode({ compact, isNarrow, hasSections: shownSections.length > 0 });
  const shownTitleSet = useMemo(() => new Set(shownSections.map(x => x.title)), [shownSections]);
  // 从折叠前完整 sections 聚合每组未读总数（折叠父部门时自动汇总隐藏子孙的未读数）。
  const unreadBySectionTitle = useMemo(
    () => aggregateSectionUnreads(sections, floatInput.counts, { deptTreeView, collapsed, searching: Boolean(query.trim()) }),
    [sections, floatInput.counts, deptTreeView, collapsed, query],
  );
  // 更紧凑 (two-pane): tell the nav rail where the first row is and how tall rows are, so rail item n
  // sits beside row n (list-rail-align.ts). Only when the first section has rows on screen
  // (row height/pitch is not measured: both sides compute it with denserRowPitch).
  // 人员区块在列表最上面(ListHeaderComponent):搜索也过滤人,折叠状态与分组同存。
  const peopleShown = useMemo(
    () => shownPeople(onOpenPerson ? applyConversationTabToPeople(people, effectiveTab, selectedPerson) : [], query, collapsed, pinyinMatch),
    [people, !!onOpenPerson, query, collapsed, effectiveTab, selectedPerson],
  );
  const peopleExpanded = peopleShown.visible && peopleShown.rows.length > 0;
  // 群聊区块在「人员」上面:按最后一条消息时间排(Hub 同序);搜索按群名过滤;「未读」视图只留有未读的。
  const GROUPS_KEY = '\u0000groups';
  const groupsAll = useMemo(() => applyConversationTabToGroups(groups ?? [], effectiveTab, selectedGroup), [groups, effectiveTab, selectedGroup]);
  const groupsMatched = useMemo(() => shownGroups(groupsAll, query, pinyinMatch), [groupsAll, query]);
  const groupsVisible = !!groups && groupsMatched.length > 0;
  const groupsCollapsed = !query.trim() && collapsed.includes(GROUPS_KEY);
  const groupsShown = groupsCollapsed ? [] : groupsMatched;
  const groupsHeaderHRef = useRef<number | null>(null);
  const groupsSectionHRef = useRef<number | null>(null);
  // 节点职责/签名摘要（#5501）与创建谱系（#5975）：复用 /api/nodes，不依赖是否配置了组织部门。
  const hasSessions = sessions.length > 0;
  useEffect(() => {
    let alive = true;
    void fetchHubNodes(cfg)
      .then(hub => {
        if (!alive) return;
        const list = hub.nodes ?? [];
        setDescByAlias(descriptionByAlias(list));
        setCreatorByAlias(creatorBadgeByAlias(list));
      })
      .catch(() => { /* keep previous map */ });
    return () => { alive = false; };
  }, [cfg, hasSessions]);

  // 部门归属:优先用节点自己的部门(nodes.department_id,/api/nodes 一次拿全),分组标题是部门路径。
  // admin 2026-11-10「组织架构在列表里没看见,还是前缀的样子」—— 旧做法按「负责人所在部门」查,
  // 负责人没分部门时整张表为空 ⇒ 退回前缀分组。旧 Hub(/api/nodes 不带 department_id)才走旧查法。
  useEffect(() => {
    if (!org || !org.departments.length) { setDeptByAlias(new Map()); return; }
    let alive = true;
    void (async () => {
      const hub = await fetchHubNodes(cfg).catch(() => null);
      const explicit = hub ? departmentLabelsByAlias(org, hub.nodes ?? []) : null;
      if (explicit) { if (alive) setDeptByAlias(explicit); return; }
      // 每个部门一次 nodes 查询(部门通常 <20 个,并发即可;任一失败就少一组,不阻塞列表)。
      const groups = await Promise.all(org.departments.map(async d => {
        const nodes = await fetchDepartmentNodes(cfg, orgNetworkId ?? '', d.id).catch(() => []);
        return { name: d.name, nodes };
      }));
      if (!alive) return;
      const map = new Map<string, string>();
      for (const g of groups) for (const n of g.nodes) if (n.alias && !map.has(n.alias)) map.set(n.alias, g.name);
      setDeptByAlias(map);
    })().catch(() => { if (alive) setDeptByAlias(new Map()); });
    return () => { alive = false; };
  }, [org, cfg, orgNetworkId]);

  const peopleGroups = useMemo(() => groupPeopleByDepartment(org, peopleShown.rows), [org, peopleShown.rows]);
  const peopleGroupHeadHRef = useRef<number | null>(null);
  // 第一行 = 列表里真正的第一行:人员展开时是第一个人,否则是第一个分组的第一行(人员折叠时要加上它的标题行高)。
  // 人员区已移到列表之后(0.2.475),首行偏移不再随它变。
  const alignFirstRow = !compact && uiScale().listDense && (groupsShown.length > 0 || (shownSections[0]?.data?.length ?? 0) > 0);
  const listYRef = useRef<number | null>(null); // bottom of head + filter bar
  const firstHeaderHRef = useRef<number | null>(null);
  const peopleHeaderHRef = useRef<number | null>(null);
  const peopleSectionHRef = useRef<number | null>(null);
  const publishFirstRowTop = () => {
    if (listYRef.current == null) return;
    // 群聊区块在最上面:展开时第一行是第一个群;折叠时整块(只剩标题)算进偏移,再按人员 / 分组算。
    if (groupsVisible && groupsShown.length) {
      if (groupsHeaderHRef.current == null) return;
      publishListFirstRowTop(listYRef.current + groupsHeaderHRef.current);
      return;
    }
    const groupsOffset = groupsVisible ? groupsSectionHRef.current : 0;
    if (groupsOffset == null) return;
    const top = listYRef.current + groupsOffset;
    if (firstHeaderHRef.current == null) return;
    publishListFirstRowTop(top + firstHeaderHRef.current);
  };
  // #5420: 仅对可视区内的 Agent 脉冲环运行动画，并在双栏收起（宽/高为 0）时立刻暂停。
  const [listVisible, setListVisible] = useState(true);
  const [viewableAliases, setViewableAliases] = useState<ReadonlySet<string> | null>(null);
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 10 }).current;
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: Array<{ item?: Session | null; isViewable?: boolean | null }> }) => {
    const next = new Set<string>();
    for (const token of viewableItems) {
      if (token.isViewable !== false && token.item?.alias) next.add(token.item.alias);
    }
    setViewableAliases(prev => (sameAliasSet(prev, next) ? prev : next));
  }).current;
  const onListContainerLayout = useCallback((e: { nativeEvent: { layout: { width: number; height: number } } }) => {
    const { width, height } = e.nativeEvent.layout;
    const visible = width > 0 && height > 0;
    setListVisible(prev => (prev === visible ? prev : visible));
  }, []);
  const isRingActive = (alias: string) => isAliasInViewport(alias, viewableAliases, listVisible);

  const nowMs = Date.now();

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }

  // First load failed with nothing cached: a spinner forever is a dead end
  // (Vincent tg 841) — say so and give a retry button.
  if (failed && sessions.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorTitle}>连接失败</Text>
        <Text style={styles.errorHint}>网络不稳定或 Hub 未响应，请重试</Text>
        <Pressable
          style={({ pressed }) => [styles.retryBtn, pressed && { opacity: 0.7 }]}
          onPress={() => {
            setLoading(true);
            load();
          }}
        >
          <Text style={styles.retryBtnText}>重试</Text>
        </Pressable>
      </View>
    );
  }

  // Unread badge for one row — the same computation for the desktop row and the phone row.
  const rowUnreadCount = (alias: string) => unreadCountForAgentRow(
    preview?.serverBody ?? unreadSnap.serverBody,
    preview?.ledger ?? unreadSnap.ledger,
    alias,
    preview ? undefined : replyUnreadCounts(unreadSnap),
  );
  // 手动「标为未读」且没有真实未读时:一个不带数字的红点(微信同款),打开会话即消失。
  // #692 守护节点(host_supervisor)没有对话可读:它的行不画红点(daemon-node.ts agentRowBadge)。
  const rowBadge = (alias: string) => agentRowBadge(rowBadgeWithManual(formatUnreadBadge(rowUnreadCount(alias)), convFlags.manualUnread.includes(alias)), isHostSupervisorAlias(alias));

  const menuItems = menuFor ? agentRowMenuItems({
    unread: rowIsUnread(rowUnreadCount(menuFor.alias), convFlags.manualUnread.includes(menuFor.alias)),
    pinned: pinnedAliases.includes(menuFor.alias),
    muted: mutedAliases.includes(menuFor.alias),
    hidden: isConversationHidden(convFlags, menuFor.alias, liveUnread.lastAt[menuFor.alias] ?? 0),
    canPin: !!onTogglePin,
    canMute: !!onToggleMute,
    canOpenWindow: !!onOpenChatWindow,
  }) : [];
  const onRowMenu = (key: AgentRowMenuKey, alias: string) => {
    switch (key) {
      case 'read':
        if (rowIsUnread(rowUnreadCount(alias), convFlags.manualUnread.includes(alias))) {
          // 标为已读:手动红点去掉 + 真实未读按「会话渲染到底」同一套清法清掉(本地 + hub ack)。
          updateConversationFlags(f => clearManualUnread(f, alias));
          if (preview) return;
          markAgentReadLocally(alias);
          if (hubHasAgentUnread()) {
            void ackAgentUnread(alias, {
              ackAgent: agent => ackAgentMessages(cfg, agent),
              ackIds: ids => ackUserMessages(cfg, ids),
              idsFor: agent => unackedIdsForAgent(agent),
              clearServerUnread: agent => markAgentServerUnreadCleared(agent),
              warn: (message, error) => console.warn(message, error),
            });
          }
        } else {
          updateConversationFlags(f => markManualUnread(f, alias));
        }
        return;
      case 'pin': onTogglePin?.(alias); return;
      case 'mute': onToggleMute?.(alias); return;
      case 'openWindow': onOpenChatWindow?.(alias); return;
      case 'copyAlias':
        // 复制会话名(alias)到剪贴板;失败静默,不打断操作。
        void Clipboard.setStringAsync(alias).catch(() => undefined);
        return;
      case 'detail': onOpenNodeDetail(alias); return;
      case 'hide':
        if (isConversationHidden(convFlags, alias, liveUnread.lastAt[alias] ?? 0)) {
          updateConversationFlags(f => restoreConversation(f, alias));
          setLastHidden(null);
        } else {
          updateConversationFlags(f => hideConversation(f, alias, liveUnread.lastAt[alias] ?? 0));
          // 8 秒内可撤销:误点一下不该等于「这条没了」。
          setLastHidden({ alias, at: Date.now() });
          setTimeout(() => setLastHidden(cur => (cur && cur.alias === alias && Date.now() - cur.at >= 8000 ? null : cur)), 8200);
        }
        return;
    }
  };
  // 点开一条隐藏的会话 = 把它找回来(和微信从搜索里点开隐藏会话一样)。
  const openChat = (alias: string, networkId?: string | null) => {
    if (alias in convFlags.hidden) updateConversationFlags(f => restoreConversation(f, alias));
    onOpenChat(alias, networkId ?? undefined);
  };

  // Desktop (Tauri) sidebar row — unchanged by the 0.2.106 phone / two-pane redesign.
  const renderCompactRow = (item: Session) => {
    const rowDraft = draftFor({ kind: 'node', alias: item.alias }, selectedAlias === item.alias);
    const rowDesc = descByAlias.get(item.alias) ?? '';
    const rowCreator = creatorByAlias.get(item.alias) ?? '';
    return (
    <Pressable
      testID={`agent-row-${item.alias}`}
      {...(compact && rowMenu ? ({ dataSet: { agentAlias: item.alias } } as any) : {})}
      onHoverIn={compact ? () => { setHoveredAlias(item.alias); markListActive(); } : undefined}
      onHoverOut={compact ? () => setHoveredAlias(current => current === item.alias ? null : current) : undefined}
      style={({ pressed }) => [
        styles.card,
        compact && ({ userSelect: 'none', cursor: 'default' } as any),
        compact && {
          borderWidth: 0,
          borderBottomWidth: 0,
          borderRadius: radius.control,
          paddingHorizontal: spacing.md,
          paddingVertical: 10,
          marginBottom: 2,
          // 极简:两种主题的行都是平铺(不成卡片),只靠悬停/选中的一档中性底色表达状态。
          backgroundColor: 'transparent',
        },
        compact && hoveredAlias === item.alias && { backgroundColor: colors.rowHover },
        selectedAlias === item.alias && { backgroundColor: colors.rowActive },
        item.status === 'offline' && styles.cardOffline,
        pressed && { opacity: 0.7 },
      ]}
      onPress={() => openChat(item.alias, item.network_id)}
      onLongPress={pointer ? undefined : () => onOpenNodeDetail(item.alias)}
      delayLongPress={400}
    >
      <View style={styles.avatarWrap}>
        <AvatarStatusRing status={item.status} active={isRingActive(item.alias)} size={ds(34)} testID={`agent-ring-${item.alias}`}>
          <AliasAvatar alias={item.alias} size={34} />
        </AvatarStatusRing>
        {/* 更像微信·round-5: 头像右下在线态圆点(带描边环·offline 灰暗) */}
        <View
          testID={`agent-dot-${item.alias}`}
          style={[
            styles.statusDot,
            { backgroundColor: statusColor(item.status ?? '', true) },
            !isAgentOnline(item.status) && styles.statusDotOffline,
          ]}
        />
        <AgentUnreadBadge badge={rowBadge(item.alias)} testID={`unread-badge-${item.alias}`} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Text dense selectable={false} style={[styles.alias, compact && { fontSize: 13, fontWeight: '600' }, { flexShrink: 1 }]} numberOfLines={1} ellipsizeMode="tail" ref={fullTextTitleRef(item.alias) as any}>
            {pinnedAliases.includes(item.alias) ? '📌 ' : ''}
            {item.alias}
            {mutedAliases.includes(item.alias) ? ' 🔕' : ''}
          </Text>
          {machineLineFor(item) ? (
            <Text dense selectable={false} numberOfLines={1} style={[styles.machineChip, compact && { fontSize: 10 }]} testID={`agent-machine-${item.alias}`}>
              {machineLineFor(item)}
            </Text>
          ) : null}
          {rowCreator ? (
            <Text dense selectable={false} numberOfLines={1} style={[styles.machineChip, compact && { fontSize: 10 }]} testID={`agent-creator-${item.alias}`}>
              {rowCreator}
            </Text>
          ) : null}
          {rowDesc ? (
            <Text dense selectable={false} numberOfLines={1} ellipsizeMode="tail" style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, fontSize: 11, color: colors.textMuted }} testID={`agent-desc-${item.alias}`}>
              {rowDesc}
            </Text>
          ) : null}
          {/* #460 降级:App Server 断开 / TUI 不在 / 需要重新登录 —— Hub 会拒收发给它的新任务。不知道时不画。 */}
          <DegradedBadge info={nodeDegraded(item)} testID={`agent-degraded-${item.alias}`} />
        </View>
        {rowDraft ? draftLine(rowDraft, [styles.task, compact && { fontSize: 11 }], `draft-preview-${item.alias}`) : rowStatus(item.status).label ? (
          // 桌面紧凑行:没有消息时只画状态词(工作中/异常/阻塞),**不再画 session.task 正文**
          // —— 那是节点自报的任务/进度,协同时可能是本机 TUI 的提示词,别人不该看到。
          <Text dense selectable={false} style={[styles.task, compact && { fontSize: 11 }]} numberOfLines={1}>
            {rowStatus(item.status).label}
          </Text>
        ) : null}
      </View>
    </Pressable>
    );
  };

  // 人员行:与 agent 行同一套几何(桌面侧栏 = renderCompactRow 的平铺行;手机 / 双栏 = renderPhoneRow 的 68 dp 行),
  // 头像(+ 在线点)· 名字 · 副标题(用户名 ·「x 分钟前在线」)· 未读角标。没有任务预览 —— 那是 agent 才有的。
  // 在线点与 agent 的点同一个样式、同一个位置(绿 = colors.running,灰 = colors.rest);hub 没给 online → 不画。
  const lastSeenText = (pr: PersonPresence): string => {
    const ls = pr && !pr.online ? pr.lastSeen : null;
    return ls ? t(`people.lastSeen.${ls.key}`, { n: ls.n ?? 0, date: ls.date ?? '' }) : '';
  };
  const renderPersonRow = (p: PersonRow) => {
    const selected = selectedPerson === p.username;
    const badge = formatUnreadBadge(p.unread);
    const presence = personPresence(p, nowMs);
    const subtitle = [p.name !== p.username ? p.username : '', lastSeenText(presence)].filter(Boolean).join(' · ');
    const rowDraft = draftFor({ kind: 'dm', userId: p.user_id || p.username }, selected);
    const presenceA11y = presence ? `，${t(presence.online ? 'people.online' : 'people.offline')}` : '';
    if (compact) {
      return (
        <Pressable
          testID={`person-row-${p.username}`}
          accessibilityRole="button"
          accessibilityLabel={t('people.a11y', { name: p.name }) + presenceA11y}
          onPress={() => onOpenPerson?.(p)}
          style={({ pressed }) => [
            styles.card,
            { userSelect: 'none', cursor: 'default' } as any,
            { borderWidth: 0, borderBottomWidth: 0, borderRadius: radius.control, paddingHorizontal: spacing.md, paddingVertical: 10, marginBottom: 2, backgroundColor: 'transparent' },
            selected && { backgroundColor: colors.rowActive },
            pressed && { opacity: 0.7 },
          ]}
        >
          <View style={styles.avatarWrap}>
            <HumanAvatar hubUrl={cfg.serverUrl} token={cfg.token} person={p} size={34} />
            {presence ? (
              <View
                testID={`person-dot-${p.username}`}
                style={[styles.statusDot, { backgroundColor: presence.online ? colors.running : colors.rest }, !presence.online && styles.statusDotOffline]}
              />
            ) : null}
            <AgentUnreadBadge badge={badge} testID={`person-unread-${p.username}`} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text dense selectable={false} style={[styles.alias, { fontSize: 13, fontWeight: '600' }]} numberOfLines={1} ellipsizeMode="tail" ref={fullTextTitleRef(p.name) as any}>{p.name}</Text>
            {rowDraft ? draftLine(rowDraft, [styles.task, { fontSize: 11 }], `draft-preview-person-${p.username}`) : subtitle ? <Text dense selectable={false} testID={`person-subtitle-${p.username}`} style={[styles.task, { fontSize: 11 }]} numberOfLines={1}>{subtitle}</Text> : null}
          </View>
        </Pressable>
      );
    }
    return (
      <Pressable
        testID={`person-row-${p.username}`}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={t('people.a11y', { name: p.name }) + presenceA11y}
        onPress={() => onOpenPerson?.(p)}
        style={({ pressed }) => [rowStyles.row, isNarrow && rowStyles.rowNarrow, { backgroundColor: selected ? colors.rowActive : pressed ? colors.rowHover : colors.bg }]}
      >
        <View style={[rowStyles.avatar, isNarrow && { width: narrowAvatarSize, height: narrowAvatarSize }]}>
          <HumanAvatar hubUrl={cfg.serverUrl} token={cfg.token} person={p} size={rowAvatarSize} fixedSize />
          {presence ? (
            <View
              testID={`person-dot-${p.username}`}
              style={[rowStyles.dot, { backgroundColor: presence.online ? colors.running : colors.rest, borderColor: selected ? colors.rowActive : colors.bg }]}
            />
          ) : null}
        </View>
        <View style={rowStyles.body}>
          <View style={rowStyles.line}>
            <Text dense selectable={false} numberOfLines={1} ellipsizeMode="tail" style={[rowStyles.name, isNarrow && rowStyles.nameNarrow, { color: colors.text }]} ref={fullTextTitleRef(p.name) as any}>{p.name}</Text>
            {isNarrow ? <AgentUnreadBadge inline badge={badge} testID={`person-unread-${p.username}`} /> : null}
          </View>
          {!isNarrow && (subtitle || badge || rowDraft) ? <View style={rowStyles.line}>
            {rowDraft
              ? draftLine(rowDraft, [rowStyles.preview, { color: colors.textMuted }], `draft-preview-person-${p.username}`)
              : <Text dense selectable={false} testID={`person-subtitle-${p.username}`} numberOfLines={1} style={[rowStyles.preview, { color: colors.textMuted }]}>{subtitle}</Text>}
            <AgentUnreadBadge inline badge={badge} testID={`person-unread-${p.username}`} />
          </View> : null}
        </View>
      </Pressable>
    );
  };

  // 群行(RFC-042):与人员行同一套几何。头像是「多人」图标(群没有插画);副标题 = 最后一条消息预览
  // (§10 last_message:「发信人: 正文」/「[附件] N」);Hub 没给预览 → 写时间;还没有消息写「还没有消息」。
  // 手机行的右上角是时间(微信式,与 agent 行同一个 time 样式)。
  const renderGroupRow = (g: GroupRow) => {
    const selected = selectedGroup === g.group_id;
    const badge = formatUnreadBadge(g.unread);
    const timeText = g.lastAt ? formatChatHeader(new Date(g.lastAt).toISOString()) : '';
    const subtitle = groupSubtitle(g, { selfUserId, formatTime: ms => formatChatHeader(new Date(ms).toISOString()), noMessages: t('group.noMessages') });
    const open = () => onOpenGroup?.({ group_id: g.group_id, name: g.name });
    const rowDraft = draftFor({ kind: 'group', groupId: g.group_id }, selected);
    if (compact) {
      return (
        <Pressable
          testID={`group-row-${g.group_id}`}
          accessibilityRole="button"
          accessibilityState={{ selected }}
          accessibilityLabel={t('group.a11y', { name: g.name })}
          onPress={open}
          style={({ pressed }) => [
            styles.card,
            { userSelect: 'none', cursor: 'default' } as any,
            { borderWidth: 0, borderBottomWidth: 0, borderRadius: radius.control, paddingHorizontal: spacing.md, paddingVertical: 10, marginBottom: 2, backgroundColor: 'transparent' },
            selected && { backgroundColor: colors.rowActive },
            pressed && { opacity: 0.7 },
          ]}
        >
          <View style={styles.avatarWrap}>
            <GroupAvatar size={34} />
            <AgentUnreadBadge badge={badge} testID={`group-unread-${g.group_id}`} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text dense selectable={false} style={[styles.alias, { fontSize: 13, fontWeight: '600' }]} numberOfLines={1} ellipsizeMode="tail" testID={`group-name-${g.group_id}`} ref={fullTextTitleRef(g.name) as any}>{g.name}</Text>
            {rowDraft
              ? draftLine(rowDraft, [styles.task, { fontSize: 11 }], `draft-preview-group-${g.group_id}`)
              : <Text dense selectable={false} testID={`group-subtitle-${g.group_id}`} style={[styles.task, { fontSize: 11 }]} numberOfLines={1}>{subtitle}</Text>}
          </View>
        </Pressable>
      );
    }
    return (
      <Pressable
        testID={`group-row-${g.group_id}`}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={t('group.a11y', { name: g.name })}
        onPress={open}
        style={({ pressed }) => [rowStyles.row, isNarrow && rowStyles.rowNarrow, { backgroundColor: selected ? colors.rowActive : pressed ? colors.rowHover : colors.bg }]}
      >
        <View style={[rowStyles.avatar, isNarrow && { width: narrowAvatarSize, height: narrowAvatarSize }]}>
          <GroupAvatar size={rowAvatarSize} fixedSize />
        </View>
        <View style={rowStyles.body}>
          <View style={rowStyles.line}>
            <Text dense selectable={false} numberOfLines={1} ellipsizeMode="tail" style={[rowStyles.name, isNarrow && rowStyles.nameNarrow, { color: colors.text }]} testID={`group-name-${g.group_id}`} ref={fullTextTitleRef(g.name) as any}>{g.name}</Text>
            {isNarrow ? <AgentUnreadBadge inline badge={badge} testID={`group-unread-${g.group_id}`} /> : g.preview && timeText ? <Text dense selectable={false} numberOfLines={1} style={[rowStyles.time, { color: colors.textMuted }]} testID={`group-time-${g.group_id}`}>{timeText}</Text> : null}
          </View>
          {!isNarrow ? <View style={rowStyles.line}>
            {rowDraft
              ? draftLine(rowDraft, [rowStyles.preview, { color: colors.textMuted }], `draft-preview-group-${g.group_id}`)
              : <Text dense selectable={false} testID={`group-subtitle-${g.group_id}`} numberOfLines={1} style={[rowStyles.preview, { color: colors.textMuted }]}>{subtitle}</Text>}
            <AgentUnreadBadge inline badge={badge} testID={`group-unread-${g.group_id}`} />
          </View> : null}
        </View>
      </Pressable>
    );
  };

  // Phone / Android two-pane row (0.2.106, WeChat-style): flat 68 dp, 44 dp avatar with the
  // online dot, name + last message on two lines, time + unread badge on the right.
  // Model (status → dot / label, time format): agent-row-model.ts.
  const renderPhoneRow = (item: Session) => {
    const pinned = pinnedAliases.includes(item.alias);
    const model = agentRowModel(item, { latest: rowLatest(item), taskAt: taskTimes.timeFor(item.alias, item.task), pinned, nowMs });
    const selected = selectedAlias === item.alias;
    const rowDraft = draftFor({ kind: 'node', alias: item.alias }, selected);
    const rowDesc = descByAlias.get(item.alias) ?? '';
    const rowCreator = creatorByAlias.get(item.alias) ?? '';
    // 手机上整窗渐变时行底色让出来（选中/按下仍给一档，否则光被一行行盖掉）。
    const rowBg = selected ? colors.rowActive : mobileGlowActive() ? 'transparent' : colors.bg;
    const badge = rowBadge(item.alias);
    const hasDetail = hasAgentDetailLine(model.status.label, model.preview, rowDraft);
    const showDetail = !isNarrow && hasDetail;
    const unread = <AgentUnreadBadge inline badge={badge} testID={`unread-badge-${item.alias}`} />;
    return (
      <Pressable
        testID={`agent-row-${item.alias}`}
        {...(rowMenu ? ({ dataSet: { agentAlias: item.alias } } as any) : {})}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityHint={rowMenu ? (pointer ? '右键打开会话菜单' : '长按打开会话菜单') : undefined}
        style={({ pressed }) => [
          rowStyles.row,
          isNarrow && rowStyles.rowNarrow,
          // 菜单开着时,被按住的那一行保持按下态的底色(微信同款:看得出菜单是对哪一行的)。
          { backgroundColor: selected ? colors.rowActive : pressed || menuFor?.alias === item.alias ? colors.rowHover : mobileGlowActive() ? 'transparent' : colors.bg },
        ]}
        onPress={() => openChat(item.alias, item.network_id)}
        onLongPress={pointer ? undefined : rowMenu ? e => openRowMenu(item.alias, e.nativeEvent.pageX, e.nativeEvent.pageY) : () => onOpenNodeDetail(item.alias)}
        delayLongPress={400}
      >
        <View style={[rowStyles.avatar, isNarrow && { width: narrowAvatarSize, height: narrowAvatarSize }]}>
          <View style={!model.status.online ? rowStyles.avatarOffline : null}>
            <AvatarStatusRing status={item.status} active={isRingActive(item.alias)} size={rowAvatarSize} testID={`agent-ring-${item.alias}`}>
              <AliasAvatar alias={item.alias} size={rowAvatarSize} fixedSize />
            </AvatarStatusRing>
          </View>
          <View
            testID={`agent-dot-${item.alias}`}
            style={[rowStyles.dot, { backgroundColor: colors[model.status.dot], borderColor: selected ? colors.rowActive : phoneDeptCards ? colors.card : rowBg }]}
          />
        </View>
        <View style={rowStyles.body}>
          <View style={rowStyles.line}>
            <Text dense selectable={false} numberOfLines={1} style={[rowStyles.name, isNarrow && rowStyles.nameNarrow, { color: model.status.online ? colors.text : colors.textSecondary }]} ellipsizeMode="tail">
              {item.alias}
            </Text>
            {pinned ? <Ionicons name="pin" size={12} color={colors.textMuted} accessibilityLabel="已置顶" style={rowStyles.pin} /> : null}
            {!isNarrow && mutedAliases.includes(item.alias) ? <Ionicons name="notifications-off-outline" size={12} color={colors.textMuted} accessibilityLabel="消息免打扰" style={rowStyles.pin} testID={`agent-muted-${item.alias}`} /> : null}
            {/* #460 降级徽标(Hub 会拒收新任务);不知道时不画。 */}
            {!isNarrow ? <DegradedBadge info={nodeDegraded(item)} testID={`agent-degraded-${item.alias}`} /> : null}
            {!isNarrow && machineLineFor(item) ? (
              <Text dense selectable={false} numberOfLines={1} style={[rowStyles.machine, { color: colors.textMuted }]} testID={`agent-machine-${item.alias}`}>
                {machineLineFor(item)}
              </Text>
            ) : null}
            {!isNarrow && rowCreator ? (
              <Text dense selectable={false} numberOfLines={1} style={[rowStyles.machine, { color: colors.textMuted }]} testID={`agent-creator-${item.alias}`}>
                {rowCreator}
              </Text>
            ) : null}
            {!isNarrow && rowDesc ? (
              <Text dense selectable={false} numberOfLines={1} ellipsizeMode="tail" style={[rowStyles.desc, { color: colors.textMuted }]} testID={`agent-desc-${item.alias}`}>
                {rowDesc}
              </Text>
            ) : null}
            {!isNarrow ? <Text dense selectable={false} numberOfLines={1} style={[rowStyles.time, { color: colors.textMuted }]}>{model.time}</Text> : null}
            {showDetail ? null : unread}
          </View>
          {showDetail ? <View style={rowStyles.line}>
            {model.status.label && model.status.labelTone ? (
              <Text dense selectable={false} style={[rowStyles.label, { color: colors[model.status.labelTone] }]}>{model.status.label}</Text>
            ) : null}
            {rowDraft
              ? draftLine(rowDraft, [rowStyles.preview, { color: colors.textMuted }], `draft-preview-${item.alias}`)
              // 没有消息时 preview 为空(不再回传 session.task 正文);状态词由上面的 label 画。
              : <Text dense selectable={false} numberOfLines={1} style={[rowStyles.preview, { color: colors.textMuted }]}>{model.preview}</Text>}
            {unread}
          </View> : null}
        </View>
      </Pressable>
    );
  };

  // 桌面整窗渐变（glass-chrome.tsx）：列表各条底色让出来，光才连得上；手机 / 非桌面仍是实底。
  const listChromeBg = glass || mobileGlowActive() ? 'transparent' : compact ? colors.listBg : colors.bg;
  return (
    <View style={{ flex: 1, backgroundColor: listChromeBg }} onLayout={onListContainerLayout} {...({ dataSet: { narrow: isNarrow ? '1' : '0' } } as any)}>
      {/* Everything above the list (head + filter bar): its height is where the first group header starts. */}
      <View onLayout={alignFirstRow ? e => { listYRef.current = e.nativeEvent.layout.y + e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}>
      {compact ? (
        <View testID="agents-list-head" style={{ paddingHorizontal: compact ? spacing.sm : spacing.lg, paddingTop: compact ? spacing.sm : spacing.lg, backgroundColor: listChromeBg }}>
        <View style={styles.listHeaderRow}>
          <Text style={styles.listHeader}>
            {q ? searchCountLabel(q, shownCount, sessions.length, registeredRows.length) : `${sessions.length} 个 agent${headerViewSuffix(viewGroupBy)}`}
          </Text>
          {/* 分组视图切换(0.477):一眼看出现在按什么分区,点一下换另一种;选择按设备记住。 */}
          <ToggleGroupBy groupBy={viewGroupBy} open={groupMenuOpen} onToggle={() => setGroupMenuOpen(v => !v)} prefixFallback={viewGroupBy === 'department' && !deptTreeView} />
          <Pressable onPress={onOpenPicker} hitSlop={10} accessibilityLabel="新建节点" style={({ pressed }) => [styles.addBtn, pressed && { opacity: 0.6 }]}>
            <Ionicons name="add" size={24} color={colors.accent} />
          </Pressable>
        </View>
        {groupMenuOpen ? <GroupByOptions groupBy={viewGroupBy} onPress={selectGroupBy} onClose={() => setGroupMenuOpen(false)} /> : null}
        {sessions.length > 10 || searchOpen || query ? (
          <TextInput ref={searchRef} testID="agents-search" style={[styles.search, compact && { backgroundColor: colors.subtleFill, borderWidth: 0, borderRadius: radius.control }]} placeholder={deptByAlias.size ? `${t('chat.searchAgent')} · 部门` : t('chat.searchAgent')} placeholderTextColor={colors.textMuted} autoCapitalize="none" autoCorrect={false} value={query} onChangeText={setQuery} onBlur={() => { if (!query) setSearchOpen(false); }} />
        ) : null}
      </View>
      ) : (
        <View testID="agents-list-head" style={[rowStyles.head, isNarrow && rowStyles.headNarrow, { backgroundColor: listChromeBg }]}>
          <View style={rowStyles.headRow}>
            {/* 与紧凑布局保持一致：一旦有查询词就必须显示搜索框，否则清不掉筛选；窄态(<=210dp)无查询词时自动隐藏搜索框与分组胶囊 */}
            {isNarrow && !query ? (
              <Text style={[styles.listHeader, { flex: 1 }]} numberOfLines={1}>{`${sessions.length} 个`}</Text>
            ) : sessions.length > 10 || query ? (
              <View style={[
                rowStyles.searchBox,
                {
                  backgroundColor: themeMode() === 'light' ? colors.card : colors.subtleFill,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.border,
                },
                themeMode() === 'light' && shadowOnly('raised'),
              ]}>
                <Ionicons name="search" size={16} color={colors.textMuted} />
                <TextInput
                  style={[rowStyles.searchInput, { color: colors.text }]}
                  placeholder={`搜索 agent`}
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={query}
                  onChangeText={setQuery}
                />
                {/* 一键清空:手打删半天很烦,列表里这类框都该有 */}
                {query ? (
                  <Pressable testID="agents-search-clear" onPress={() => setQuery('')} hitSlop={10} accessibilityLabel="清空搜索">
                    <Ionicons name="close-circle" size={16} color={colors.textMuted} />
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <Text style={[styles.listHeader, { flex: 1 }]}>{`${sessions.length} 个 agent${headerViewSuffix(viewGroupBy)}`}</Text>
            )}
            {/* 分组视图切换(0.477):窄态自动隐藏以给头像与名称留空间。 */}
            {!isNarrow ? <ToggleGroupBy groupBy={viewGroupBy} open={groupMenuOpen} onToggle={() => setGroupMenuOpen(v => !v)} prefixFallback={viewGroupBy === 'department' && !deptTreeView} phoneStyle /> : null}
            <Pressable
              onPress={onOpenPicker}
              hitSlop={10}
              accessibilityLabel="新建节点"
              style={({ pressed }) => [
                styles.addBtn,
                !isNarrow && rowStyles.phoneAddBtn,
                !isNarrow && {
                  backgroundColor: themeMode() === 'light' ? colors.card : colors.subtleFill,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.border,
                },
                !isNarrow && themeMode() === 'light' && shadowOnly('raised'),
                pressed && { opacity: 0.6 },
              ]}
            >
              <Ionicons name="add" size={isNarrow ? 22 : 20} color={colors.accent} />
            </Pressable>
          </View>
          {!isNarrow && groupMenuOpen ? <GroupByOptions groupBy={viewGroupBy} onPress={selectGroupBy} onClose={() => setGroupMenuOpen(false)} /> : null}
          {q ? <Text style={[styles.listHeader, rowStyles.searchCount]} testID="agents-search-count">{searchCountLabel(q, shownCount, sessions.length, registeredRows.length)}</Text> : null}
        </View>
      )}
      {/* 0.484:清掉 status=/runtime= 前缀时的一句说明,免得用户以为搜索被吞了。 */}
      {groupNote ? (
        <Text testID="agents-group-note" selectable={false}
          style={{ color: colors.textMuted, fontSize: 11, lineHeight: 16, paddingHorizontal: spacing.md, paddingBottom: 2 }}>
          {groupNote}
        </Text>
      ) : null}
      {showTabs && !isNarrow ? (
        // 飞书 / 微信的位置:搜索框下面、列表上面,左缘对齐行的头像(手机 = 行的 padX;桌面侧栏 = 列表内边距 + 行内边距)。
        <View testID="conversation-tabs-bar" style={[rowStyles.tabsBar, compact ? rowStyles.tabsBarCompact : null, { backgroundColor: listChromeBg }]}>
          <View testID="conversation-tabs" accessibilityRole="tablist" accessibilityLabel={t('chat.tabsLabel')} style={[rowStyles.tabsTrack, { backgroundColor: colors.subtleFill }]}>
            {CONVERSATION_TABS.map(k => {
              const on = tab === k;
              const n = k === 'unread' ? formatTabCount(unreadTabCount) : '';
              const label = k === 'all' ? t('chat.tabAll') : k === 'working' ? t('chat.tabWorking') : t('chat.tabUnread');
              return (
                <Pressable
                  key={k}
                  testID={`conversation-tab-${k}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  {...({ 'aria-selected': on } as any)}
                  accessibilityLabel={n ? `${label} ${n}` : label}
                  onPress={() => setTab(k)}
                  style={({ hovered }: any) => [
                    rowStyles.tabSeg,
                    on ? [rowStyles.tabSegOn, { backgroundColor: themeMode() === 'dark' ? colors.rowActive : colors.card }] : hovered && { backgroundColor: colors.rowHover },
                  ]}
                >
                  <View style={rowStyles.tabLabel}>
                    <Text dense selectable={false} numberOfLines={1} style={[rowStyles.tabText, { color: on ? colors.accent : colors.textSecondary }, on && rowStyles.tabTextOn]}>{label}</Text>
                    {n ? <Text dense selectable={false} numberOfLines={1} testID={`conversation-tab-${k}-count`} style={[rowStyles.tabText, { color: on ? colors.accent : colors.textSecondary }, on && rowStyles.tabTextOn]}>{n}</Text> : null}
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : showTabs && isNarrow && tab !== 'all' ? (
        <View testID="conversation-tabs-narrow-bar" style={[rowStyles.narrowTabBar, { backgroundColor: listChromeBg }]}>
          <Pressable
            testID="conversation-tabs-narrow-reset"
            accessibilityRole="button"
            accessibilityLabel={t('chat.showAll')}
            onPress={() => setTab('all')}
            style={[rowStyles.narrowTabChip, { backgroundColor: colors.railActiveBg }]}
          >
            <Text dense selectable={false} numberOfLines={1} style={[rowStyles.tabText, { color: colors.accent }]}>
              {tab === 'working' ? t('chat.tabWorking') : t('chat.tabUnread')} ×
            </Text>
          </Pressable>
        </View>
      ) : null}
      {filtering ? (
        <View testID="agent-filter-bar" style={[rowStyles.filterBar, { backgroundColor: listChromeBg }]}>
          {(['all', 'online', 'working', 'error', 'offline'] as const).map(k => {
            const on = k === 'all' ? !activeFilter?.status : activeFilter?.status === k;
            return (
              <Pressable
                key={k}
                testID={`agent-filter-${k}`}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                onPress={() => setActiveFilter(f => ({ ...f, status: k === 'all' ? undefined : (k as AgentStatusFilter) }))}
                style={[rowStyles.filterChip, { backgroundColor: on ? colors.railActiveBg : colors.subtleFill }]}
              >
                <Text style={[rowStyles.filterChipText, { color: on ? colors.accent : colors.textSecondary }]}>{k === 'all' ? '全部' : STATUS_FILTER_LABEL[k]}</Text>
              </Pressable>
            );
          })}
          {activeFilter?.host ? (
            <View testID="agent-filter-host" style={[rowStyles.filterChip, { backgroundColor: colors.railActiveBg }]}>
              <Text style={[rowStyles.filterChipText, { color: colors.accent }]}>{`机器 ${activeFilter.hostLabel || activeFilter.host}`}</Text>
            </View>
          ) : null}
          {activeFilter?.group ? (
            <View style={[rowStyles.filterChip, { backgroundColor: colors.railActiveBg }]}>
              <Text style={[rowStyles.filterChipText, { color: colors.accent }]}>{`分组 ${activeFilter.group}`}</Text>
            </View>
          ) : null}
          <Pressable testID="agent-filter-clear" accessibilityRole="button" accessibilityLabel="清除筛选" hitSlop={8} onPress={() => setActiveFilter(null)} style={rowStyles.filterClear}>
            <Text style={[rowStyles.filterChipText, { color: colors.textMuted }]}>{`${shownCount} 个`}</Text>
            <Ionicons name="close-circle" size={16} color={colors.textMuted} />
          </Pressable>
        </View>
      ) : null}
      </View>
      <SectionList
      ref={listRef}
      sections={shownSections}
      keyExtractor={s => s.alias}
      contentOffset={Platform.OS === 'ios' && initialScrollYRef.current > 0 ? { x: 0, y: initialScrollYRef.current } : undefined}
      onLayout={e => applyPendingScrollRestore(undefined, e.nativeEvent.layout.height)}
      onContentSizeChange={(_w, h) => applyPendingScrollRestore(h)}
      onScrollBeginDrag={() => { userScrolledRef.current = true; pendingRestoreYRef.current = null; }}
      onMomentumScrollBegin={() => { userScrolledRef.current = true; pendingRestoreYRef.current = null; }}
      onScroll={e => {
        markListActive();
        if (shouldPersistAgentScroll({
          isPreview: Boolean(preview),
          userScrolled: userScrolledRef.current,
          hasPendingRestore: pendingRestoreYRef.current !== null,
        })) {
          rememberAgentScroll(queryScope, e.nativeEvent?.contentOffset?.y ?? 0);
        }
      }}
      scrollEventThrottle={100}
      viewabilityConfig={viewabilityConfig}
      onViewableItemsChanged={onViewableItemsChanged}
      stickySectionHeadersEnabled={false}
      showsVerticalScrollIndicator={compact}
      renderSectionHeader={({ section }) => {
        // 部门视图:子部门缩进跟在父部门下面,只写自己的名字;父部门不在列表里时前缀弱化留下。
        const layout = deptTreeView ? deptHeaderLayout(section.title, shownTitleSet) : { depth: 0, prefix: null, leaf: section.title };
        const depth = clampedDeptDepth(layout.depth);
        const isFirstSection = section === shownSections[0];
        const tone = deptOnlineTone(section.online, section.total);
        const countText = groupCountLabel(viewGroupBy, section.online, section.total).text;
        const countA11y = groupCountLabel(viewGroupBy, section.online, section.total).a11y;
        const countParts = splitOnlineCountText(countText);
        const prefixText = formatDeptPrefix(layout.prefix);
        const isDark = themeMode() === 'dark';
        const unread = unreadBySectionTitle.get(section.title) ?? 0;
        const unreadBadge = formatUnreadBadge(unread);
        if (phoneDeptCards) {
          const isLastSection = section === shownSections[shownSections.length - 1];
          const hasVisibleRows = !section.collapsed && section.data.length > 0;
          const isBottomCap = isLastSection && !hasVisibleRows;
          const indent = deptCardIndent(depth);
          const hint = groupHeaderHint(viewGroupBy, section.title);
          return (
            <View
              style={[
                rowStyles.deptListShell,
                {
                  marginHorizontal: spacing.lg,
                  marginTop: isFirstSection ? spacing.xs : 0,
                  backgroundColor: colors.card,
                  borderColor: colors.border,
                },
                isFirstSection && {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopLeftRadius: radius.surface,
                  borderTopRightRadius: radius.surface,
                },
                isBottomCap && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomLeftRadius: radius.surface,
                  borderBottomRightRadius: radius.surface,
                },
              ]}
            >
              {!isFirstSection ? (
                <View
                  style={[
                    rowStyles.deptRowDivider,
                    {
                      marginLeft: spacing.md + 2 + indent,
                      backgroundColor: colors.border,
                    },
                  ]}
                />
              ) : null}
              <Pressable
                onLayout={alignFirstRow && isFirstSection ? e => { firstHeaderHRef.current = e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}
                testID={`agent-group-${section.title}`}
                disabled={!section.collapsible}
                onPress={() => toggleGroup(section.title)}
                accessibilityRole={section.collapsible ? 'button' : 'header'}
                accessibilityLabel={`${section.title} ${countA11y}${section.collapsible ? (section.collapsed ? ',已折叠' : ',已展开') : ''}`}
                accessibilityState={section.collapsible ? { expanded: !section.collapsed } : undefined}
                style={({ pressed }) => [
                  rowStyles.deptListRow,
                  depth > 0 ? rowStyles.deptSubListRow : null,
                  {
                    paddingLeft: spacing.md + 2 + indent,
                    backgroundColor: pressed ? colors.groupedRowPressed : colors.card,
                  },
                ]}
              >
                <View style={rowStyles.deptTitleWrap}>
                  <Text
                    selectable={false}
                    numberOfLines={1}
                    testID={`agent-group-title-${section.title}`}
                    style={[
                      depth > 0 ? rowStyles.deptSubCardTitle : rowStyles.deptCardTitle,
                      { color: tone === 'offline' ? colors.textSecondary : colors.text },
                    ]}
                  >
                    {prefixText ? <Text style={{ color: colors.textMuted, fontWeight: weight.regular }}>{prefixText}</Text> : null}
                    {layout.leaf}
                  </Text>
                </View>
                {unreadBadge ? (
                  <View
                    testID={`agent-group-unread-${section.title}`}
                    accessibilityLabel={unreadBadge.a11yLabel}
                    style={[rowStyles.deptUnreadPill, { backgroundColor: colors.accent }]}
                  >
                    <Text selectable={false} style={[rowStyles.deptUnreadText, { color: colors.onAccent }]}>{unreadBadge.text}</Text>
                  </View>
                ) : null}
                <Text
                  selectable={false}
                  testID={`agent-group-count-${section.title}`}
                  style={[
                    rowStyles.deptCountText,
                    { color: colors.textMuted },
                    tone === 'offline' && { opacity: 0.72 },
                  ]}
                >
                  {countParts ? (
                    <>
                      <Text style={tone === 'offline' ? { color: colors.textMuted } : { color: colors.text, fontWeight: weight.medium }}>
                        {countParts.online}
                      </Text>
                      <Text style={{ color: colors.textMuted, opacity: 0.85 }}>{countParts.slashTotal}</Text>
                    </>
                  ) : countText}
                </Text>
                {section.collapsible ? (
                  <Ionicons
                    name={section.collapsed ? 'chevron-forward' : 'chevron-down'}
                    size={15}
                    color={section.collapsed ? colors.textMuted : colors.textSecondary}
                  />
                ) : null}
              </Pressable>
              {hint && !section.collapsed ? (
                <Text
                  testID={`agent-group-hint-${section.title}`}
                  selectable={false}
                  style={{ color: colors.textMuted, fontSize: 11, lineHeight: 16, paddingLeft: spacing.md + 2 + indent, paddingRight: spacing.md, paddingBottom: spacing.xs }}
                >
                  {hint}
                </Text>
              ) : null}
            </View>
          );
        }
        const basePad = compact ? spacing.sm + 2 : isNarrow ? ds(10) : ds(AGENT_ROW_PAD_X);
        const indentStep = isNarrow ? 8 : DEPT_INDENT;
        const guides = deptTreeView ? deptGuideOffsets({ depth, basePad, indentStep, chevronHalf: 6 }) : [];
        const guideColor = isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(29, 32, 38, 0.09)';
        const hoverBg = isDark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(29, 32, 38, 0.055)';
        const pressBg = isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(29, 32, 38, 0.085)';
        const rootTitleColor = tone === 'offline' ? colors.textMuted : colors.text;
        const subTitleColor = tone === 'offline' ? colors.textMuted : depth >= 2 ? colors.textSecondary : colors.text;
        return (
        // Small section label + online/total; tap folds the group (not 新消息, not while searching).
        <>
        <Pressable
          onLayout={alignFirstRow && section === shownSections[0] ? e => { firstHeaderHRef.current = e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}
          testID={`agent-group-${section.title}`}
          disabled={!section.collapsible}
          onPress={() => toggleGroup(section.title)}
          accessibilityRole={section.collapsible ? 'button' : 'header'}
          accessibilityLabel={`${section.title} ${groupCountLabel(viewGroupBy, section.online, section.total).a11y}${section.collapsible ? (section.collapsed ? ',已折叠' : ',已展开') : ''}`}
          accessibilityState={section.collapsible ? { expanded: !section.collapsed } : undefined}
          {...(Platform.OS === 'web' ? { title: section.title } : {})}
          style={({ hovered, pressed }: any) => [
            rowStyles.group,
            compact ? rowStyles.groupCompact : isNarrow ? rowStyles.groupNarrow : null,
            deptTreeView
              ? (depth === 0 ? rowStyles.groupTreeRoot : rowStyles.groupTreeSub)
              : null,
            deptTreeView && depth === 0 && !isFirstSection ? rowStyles.groupTreeRootGap : null,
            !deptTreeView && !isFirstSection && depth === 0
              ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }
              : null,
            {
              backgroundColor: section.collapsible && pressed
                ? pressBg
                : section.collapsible && hovered
                  ? hoverBg
                  : listChromeBg,
              paddingLeft: basePad + depth * indentStep,
              paddingRight: compact ? spacing.sm + 2 : isNarrow ? ds(10) : ds(AGENT_ROW_PAD_X),
            },
          ]}
        >
          {/* 多级柔和树形引导线：逐级对齐父部门折叠箭头中心，与展开后的 agent 行自然连成一体。 */}
          {guides.map((gx, gi) => (
            <View
              key={gi}
              testID={gi === guides.length - 1 ? `agent-group-branch-${section.title}` : undefined}
              pointerEvents="none"
              style={{
                position: 'absolute',
                left: gx,
                top: 0,
                bottom: 0,
                width: 1,
                backgroundColor: guideColor,
              }}
            />
          ))}
          {section.collapsible ? (
            <Ionicons
              name={section.collapsed ? 'chevron-forward' : 'chevron-down'}
              size={depth === 0 ? 12 : 11}
              color={section.collapsed ? colors.textMuted : colors.textSecondary}
              style={rowStyles.groupChevron}
            />
          ) : null}
          <Text
            selectable={false}
            numberOfLines={1}
            testID={`agent-group-title-${section.title}`}
            style={[
              rowStyles.groupTitle,
              rowStyles.groupTitleFill,
              depth === 0
                ? {
                    color: rootTitleColor,
                    fontSize: ds(12.5),
                    fontWeight: weight.strong,
                    letterSpacing: 0.1,
                  }
                : depth === 1
                  ? {
                      color: subTitleColor,
                      fontSize: ds(12),
                      fontWeight: weight.medium,
                      letterSpacing: 0,
                    }
                  : {
                      color: subTitleColor,
                      fontSize: ds(11.5),
                      fontWeight: weight.regular,
                      letterSpacing: 0,
                    },
            ]}
          >
            {prefixText ? (
              <Text style={{ color: colors.textMuted, fontWeight: weight.regular, fontSize: ds(11), opacity: 0.78 }}>
                {prefixText}
              </Text>
            ) : null}
            {layout.leaf}
          </Text>
          <View style={rowStyles.groupRight}>
            {unreadBadge ? (
              <View
                testID={`agent-group-unread-${section.title}`}
                accessibilityLabel={unreadBadge.a11yLabel}
                style={{ minWidth: 18, paddingHorizontal: 5, borderRadius: radius.pill, backgroundColor: colors.accent, alignItems: 'center' }}
              >
                <Text selectable={false} style={{ color: colors.onAccent, fontSize: 11 }}>{unreadBadge.text}</Text>
              </View>
            ) : null}
            <Text
              selectable={false}
              testID={`agent-group-count-${section.title}`}
              style={[
                rowStyles.groupCount,
                rowStyles.groupCountTabular,
                { color: colors.textMuted },
                tone === 'offline' && deptTreeView && { opacity: 0.65 },
              ]}
            >
              {countParts ? (
                <>
                  <Text style={tone === 'full' ? { color: colors.text, fontWeight: weight.medium } : { color: colors.textMuted }}>
                    {countParts.online}
                  </Text>
                  <Text style={{ color: colors.textMuted, opacity: 0.8 }}>{countParts.slashTotal}</Text>
                </>
              ) : countText}
            </Text>
          </View>
        </Pressable>
        {/* 0.481:「未上报」组要说明为什么存在 —— 以前只写「未上报」,用户会以为数据丢了。 */}
        {(() => {
          const hint = groupHeaderHint(viewGroupBy, section.title);
          if (!hint || section.collapsed) return null;
          return (
            <Text testID={`agent-group-hint-${section.title}`} selectable={false}
              style={{ color: colors.textMuted, fontSize: 11, lineHeight: 16, paddingHorizontal: ds(AGENT_ROW_PAD_X), paddingBottom: 2 }}>
              {hint}
            </Text>
          );
        })()}
        </>
        );
      }}
      ItemSeparatorComponent={compact ? undefined : () => (
        phoneDeptCards ? null : <View style={[rowStyles.separator, isNarrow && { marginLeft: ds(10) + narrowAvatarSize + ds(8) }, { backgroundColor: colors.border }]} />
      )}
      // Perf (render time): the real fleet is 150+ agents. Without these the
      // default virtualization renders/retains far more rows than fit on
      // screen, spiking first-paint cost and scroll jank. Cap the initial
      // batch to ~one screenful and shrink the retained window. (Deliberately
      // NOT using removeClippedSubviews — it can blank rows / break taps on
      // some RN versions, and correctness beats the marginal extra saving.)
      initialNumToRender={agentListInitialRenderCount(initialScrollYRef.current)}
      maxToRenderPerBatch={12}
      windowSize={Platform.OS === 'android' ? 5 : 9}
      updateCellsBatchingPeriod={50}
      contentContainerStyle={compact ? { paddingHorizontal: spacing.sm, paddingBottom: spacing.sm } : { paddingBottom: spacing.sm }}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            load();
          }}
          tintColor={colors.accent}
        />
      }
      ListEmptyComponent={effectiveTab === 'working' ? (
        <View style={styles.center} testID="agents-empty-working">
          <Text style={styles.errorTitle}>{q ? t('chat.workingSearchEmpty') : t('chat.workingEmpty')}</Text>
          <Text style={styles.errorHint}>{t('chat.workingEmptyHint')}</Text>
          <Pressable testID="agents-empty-working-show-all" style={styles.retryBtn} onPress={() => setTab('all')}>
            <Text style={styles.retryBtnText}>{t('chat.showAll')}</Text>
          </Pressable>
        </View>
      ) : effectiveTab === 'unread' && !q && !filtering ? (
        // 未读视图空了:说清楚是「没有未读」,不是列表挂了;一键回到「全部」。人员区块里还有未读私信时不出现。
        peopleShown.rows.length || groupsMatched.length ? null : (
          <View style={styles.center} testID="agents-empty-unread">
            <Text style={styles.errorTitle}>{t('chat.unreadEmpty')}</Text>
            <Text style={styles.errorHint}>{t('chat.unreadEmptyHint')}</Text>
            <Pressable testID="agents-empty-unread-show-all" style={styles.retryBtn} onPress={() => setTab('all')}>
              <Text style={styles.retryBtnText}>{t('chat.showAll')}</Text>
            </Pressable>
          </View>
        )
      ) : registeredRows.length > 0 ? null :
        // 搜不到时必须说出"为什么空",否则用户分不清「搜挂了」和「真没有」
        // ——空白屏是这两种情况唯一相同的表现。加载中/加载失败在上面的
        // early return 里已经各自有屏,走到这里必然是"数据到了但没有匹配"。
        <View style={styles.center} testID={`agents-empty-${agentsEmptyKind({ query: q, filtering, restricted })}`}>
          <Text style={[styles.errorTitle, !q && !filtering && restricted && restrictedEmptyCopy()]}>
            {q ? `没有匹配「${q}」的 agent` : filtering ? `没有「${filterLabel(activeFilter!)}」的 agent` : restricted ? t('agents.restrictedEmpty') : '还没有 agent'}
          </Text>
          <Text style={[styles.errorHint, !q && !filtering && restricted && restrictedEmptyCopy()]}>
            {q
              ? `已在 ${sessions.length} 个 agent 里搜过(支持拼音 zf、node_id n_xxx、模型名如 deepseek、runtime 如 codex、状态如离线;也认 model= / runtime= / status= / node_id= / net=12 / agent=2.5 这些前缀写法,以及 missing/未上报 查模型清单)`
              : restricted && !filtering ? t('agents.restrictedHint') : '用右上角 + 新建一个'}
          </Text>
          {q ? (
            <Pressable style={styles.retryBtn} onPress={() => setQuery('')}>
              <Text style={styles.retryBtnText}>清空搜索</Text>
            </Pressable>
          ) : filtering ? (
            <Pressable style={styles.retryBtn} onPress={() => setActiveFilter(null)}>
              <Text style={styles.retryBtnText}>清除筛选</Text>
            </Pressable>
          ) : null}
        </View>
      }
      renderItem={({ item, section }) => {
        const row = compact ? renderCompactRow(item) : renderPhoneRow(item);
        // 管理员 2026-11-15「UI/UX 再变好一点」:子部门里的 agent 跟着部门标题缩进,左侧一条细线连到标题的竖线,
        // 一眼看出这些人属于上面那个子部门(以前和顶层 agent 左边对齐,看不出归属)。
        const depth = deptTreeView ? clampedDeptDepth(deptHeaderLayout(section.title, shownTitleSet).depth) : 0;
        if (phoneDeptCards) {
          const isFirst = section.data[0]?.alias === item.alias;
          const isLastInSection = section.data[section.data.length - 1]?.alias === item.alias;
          const isLastSection = section === shownSections[shownSections.length - 1];
          const isBottomCap = isLastSection && isLastInSection;
          const indent = deptCardIndent(depth);
          return (
            <View
              testID={depth ? `agent-row-indent-${item.alias}` : `agent-dept-card-row-${item.alias}`}
              style={[
                rowStyles.deptListShell,
                {
                  marginHorizontal: spacing.lg,
                  backgroundColor: colors.card,
                  borderColor: colors.border,
                },
                isBottomCap && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomLeftRadius: radius.surface,
                  borderBottomRightRadius: radius.surface,
                },
              ]}
            >
              <View
                style={[
                  rowStyles.deptRowDivider,
                  {
                    marginLeft: isFirst
                      ? spacing.md + 2 + indent
                      : rowGeom().padX + indent + rowGeom().avatar + rowGeom().gap,
                    backgroundColor: colors.border,
                  },
                ]}
              />
              <View style={indent ? { paddingLeft: indent } : undefined}>
                {row}
              </View>
            </View>
          );
        }
        if (!depth) return row;
        const basePad = compact ? spacing.sm + 2 : isNarrow ? ds(10) : ds(AGENT_ROW_PAD_X);
        const indentStep = isNarrow ? 8 : DEPT_INDENT;
        const guides = deptGuideOffsets({ depth, basePad, indentStep, chevronHalf: 6 });
        const guideColor = themeMode() === 'dark' ? 'rgba(255, 255, 255, 0.09)' : 'rgba(29, 32, 38, 0.09)';
        return (
          <View testID={`agent-row-indent-${item.alias}`} style={{ paddingLeft: depth * indentStep }}>
            {guides.map((gx, gi) => (
              <View key={gi} pointerEvents="none" style={{ position: 'absolute', left: gx, top: 0, bottom: 0, width: 1, backgroundColor: guideColor }} />
            ))}
            {row}
          </View>
        );
      }}
      ListHeaderComponent={lastHidden || groupsVisible ? (<>
        {/* 误点「不显示该对话」的 8 秒撤销条(admin 2026-10-28 转来的用户反馈:容易不小心归档了)。 */}
        {lastHidden ? (
          <View testID="agents-hide-undo" style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, backgroundColor: colors.subtleFill }}>
            <Text style={{ flex: 1, color: colors.textSecondary, fontSize: 12 }} numberOfLines={1}>已隐藏「{lastHidden.alias}」</Text>
            <Pressable accessibilityRole="button" testID="agents-hide-undo-button" onPress={() => {
              updateConversationFlags(f => restoreConversation(f, lastHidden.alias));
              setLastHidden(null);
            }} style={{ paddingHorizontal: spacing.sm, paddingVertical: 4 }}>
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: '600' }}>撤销</Text>
            </Pressable>
          </View>
        ) : null}
        {groupsVisible ? (
        // 群聊(RFC-042,Hub ≥ .93):部门群等。放在「人员」上面,和私信一起是「人」的会话;可折叠(与分组同存)。
        <View testID="groups-section" onLayout={alignFirstRow ? e => { groupsSectionHRef.current = e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}>
          <Pressable
            onLayout={alignFirstRow ? e => { groupsHeaderHRef.current = e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}
            testID="groups-header"
            disabled={!!query.trim()}
            onPress={() => toggleGroup(GROUPS_KEY)}
            accessibilityRole={query.trim() ? 'header' : 'button'}
            accessibilityLabel={`${t('group.title')} ${groupsMatched.length}${query.trim() ? '' : groupsCollapsed ? ',已折叠' : ',已展开'}`}
            accessibilityState={query.trim() ? undefined : { expanded: !groupsCollapsed }}
            style={[rowStyles.group, compact ? rowStyles.groupCompact : null, { backgroundColor: listChromeBg }]}
          >
            {query.trim() ? null : <Ionicons name={groupsCollapsed ? 'chevron-forward' : 'chevron-down'} size={12} color={colors.textMuted} />}
            <Text selectable={false} numberOfLines={1} style={[rowStyles.groupTitle, { color: colors.textMuted }]}>{t('group.title')}</Text>
            <Text selectable={false} style={[rowStyles.groupCount, { color: colors.textMuted }]} testID="groups-count">{groupsMatched.length}</Text>
          </Pressable>
          {groupsShown.map((g, i) => (
            <View key={g.group_id}>
              {i && !compact ? <View style={[rowStyles.separator, { backgroundColor: colors.border }]} /> : null}
              {renderGroupRow(g)}
            </View>
          ))}
        </View>
        ) : null}
      </>) : null}
      ListFooterComponent={<>
        {/* 0.2.475(admin #4036):「已登记节点」「人员」原来压在会话列表上方,新消息反而被顶下去。
            现在放到列表**之后**(footer),功能/搜索/展开/未读全部保留,入口不删。 */}
        {registeredRows.length > 0 ? (
          <RegisteredAgentsSection
            rows={registeredRows}
            loaded={agentDirectory.loaded}
            collapsed={registeredCollapsed}
            onToggle={() => setRegisteredCollapsed(v => !v)}
            query={query}
            compact={compact}
          />
        ) : null}
        {compact && managedDepts.ids.length ? (
          // 「管理本部门」:只给部门负责人,放在「人员」上方(RFC-040 §6)。只在桌面侧栏(compact)出现 —— 手机在「设置」里。
          <Pressable testID="manage-dept-entry" accessibilityRole="button" accessibilityLabel={t('dept.manage')} onPress={() => setManageDeptOpen(true)}
            style={state => [{ minHeight: 34, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, backgroundColor: colors.listBg }, ((state as { hovered?: boolean }).hovered || state.pressed) ? { backgroundColor: colors.rowHover } : null]}>
            <ManageDepartmentIcon size={16} />
            <Text selectable={false} numberOfLines={1} style={{ flex: 1, color: colors.text, fontSize: 13 }}>{t('dept.manage')}</Text>
            <Ionicons name="chevron-forward" size={12} color={colors.textMuted} />
          </Pressable>
        ) : null}
        {peopleShown.visible ? (
        // 人员:同网络的其他人,点开是私信。放在列表**最上面**、搜索框之下、agent 分组之上(Vincent 2026-09-30
        // 「这个人员放太下面了」)。可折叠(每台设备各记各的),标题带人数;搜索时按名字过滤、不可折叠。
        <View testID="people-section" onLayout={alignFirstRow ? e => { peopleSectionHRef.current = e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}>
          <Pressable
            onLayout={alignFirstRow ? e => { peopleHeaderHRef.current = e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}
            testID="people-header"
            disabled={!peopleShown.collapsible}
            onPress={() => toggleGroup(PEOPLE_GROUP_KEY)}
            accessibilityRole={peopleShown.collapsible ? 'button' : 'header'}
            accessibilityLabel={`${t('people.title')} ${peopleShown.total}${peopleShown.collapsible ? (peopleShown.collapsed ? ',已折叠' : ',已展开') : ''}`}
            accessibilityState={peopleShown.collapsible ? { expanded: !peopleShown.collapsed } : undefined}
            style={[rowStyles.group, compact ? rowStyles.groupCompact : null, { backgroundColor: listChromeBg }]}
          >
            {peopleShown.collapsible ? (
              <Ionicons name={peopleShown.collapsed ? 'chevron-forward' : 'chevron-down'} size={12} color={colors.textMuted} />
            ) : null}
            <Text selectable={false} numberOfLines={1} style={[rowStyles.groupTitle, { color: colors.textMuted }]}>{t('people.title')}</Text>
            <Text selectable={false} style={[rowStyles.groupCount, { color: colors.textMuted }]} testID="people-count">{peopleShown.total}</Text>
          </Pressable>
          {peopleGroups ? peopleGroups.map((g, gi) => (
            <View key={g.key ?? '__none'} testID={`people-dept-${g.key ?? 'none'}`}>
              <View onLayout={gi === 0 && alignFirstRow ? e => { peopleGroupHeadHRef.current = e.nativeEvent.layout.height; publishFirstRowTop(); } : undefined}
                style={{ paddingHorizontal: compact ? 12 : 16, paddingTop: 6, paddingBottom: 2, backgroundColor: listChromeBg }}>
                <Text selectable={false} numberOfLines={1} style={{ color: colors.textMuted, fontSize: 11 }} testID={`people-dept-title-${g.key ?? 'none'}`}>{g.title ?? t('people.noDept')}</Text>
              </View>
              {g.people.map((p, i) => (
                <View key={p.user_id}>
                  {i && !compact ? <View style={[rowStyles.separator, { backgroundColor: colors.border }]} /> : null}
                  {renderPersonRow(p)}
                </View>
              ))}
            </View>
          )) : peopleShown.rows.map((p, i) => (
            <View key={p.user_id}>
              {i && !compact ? <View style={[rowStyles.separator, { backgroundColor: colors.border }]} /> : null}
              {renderPersonRow(p)}
            </View>
          ))}
        </View>
        ) : null}
        {hiddenSessions.length && effectiveTab === 'all' ? (
        // 「不显示该对话」收在这里:列表最底下一行入口,点开就地展开,每行长按 → 恢复显示(点开会话也会恢复)。
        <View testID="agent-hidden-footer">
          <Pressable
            testID="agent-hidden-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: showHidden }}
            accessibilityLabel={`已隐藏的对话 ${hiddenSessions.length} 个,${showHidden ? '已展开' : '已折叠'}`}
            onPress={() => setShowHidden(v => !v)}
            style={[rowStyles.group, compact ? rowStyles.groupCompact : null, { backgroundColor: listChromeBg }]}
          >
            <Ionicons name={showHidden ? 'chevron-down' : 'chevron-forward'} size={12} color={colors.textMuted} />
            <Text selectable={false} numberOfLines={1} style={[rowStyles.groupTitle, { color: colors.textMuted }]}>已隐藏的对话</Text>
            <Text selectable={false} style={[rowStyles.groupCount, { color: colors.textMuted }]}>{hiddenSessions.length}</Text>
          </Pressable>
          {showHidden ? hiddenSessions.map(item => (
            <View key={item.alias}>{compact ? renderCompactRow(item) : renderPhoneRow(item)}</View>
          )) : null}
        </View>
      ) : null}
        {!compact ? <View testID="agents-list-bottom-spacer" style={{ height: PHONE_LIST_BOTTOM_BREATHING }} /> : null}
      </>}
      />
      {rowMenu ? (
        <AgentRowMenu target={menuFor} items={menuItems} touch={!pointer} onSelect={onRowMenu} onClose={() => setMenuFor(null)} />
      ) : null}
      {manageDeptOpen && cfg.networkId ? (
        <ManageDepartmentDesktop cfg={cfg} networkId={cfg.networkId} networkName={managedDepts.networkName} managed={managedDepts.ids} onClose={() => setManageDeptOpen(false)} />
      ) : null}
    </View>
  );
}

// Phone / two-pane list chrome (0.2.106). No colours here — they are passed inline from `colors` at
// render time. Rebuilt on every restyle (theme or 界面密度, src/ui-scale.ts): the row geometry goes
// through ds(), and `spacing` itself is density-scaled.
const rowGeom = () => agentRowGeometry(uiScale().listDense, uiScale().densityFactor);
/** 分组视图切换(0.477 起;0.479 改成「点开三档直接选」)。实现见 agent-list-grouping。
 *  单独抽出来是因为紧凑布局与宽布局各有一份列表头,两处必须完全一致(测试按 testID 找)。 */
function ToggleGroupBy({ groupBy, open, onToggle, prefixFallback = false, phoneStyle = false }: { groupBy: GroupBy; open: boolean; onToggle: () => void; prefixFallback?: boolean; phoneStyle?: boolean }) {
  // 0.479:三档循环点起来容易「点过头」(想回部门要再绕两下),所以点开就给出三档让用户直接选。
  // admin 2026-11-16「手机端的组织架构没出来」:部门数据没读到时列表其实是按名字前缀分的,
  // 以前标签照样写「部门」,看起来像组织架构坏了。读到之前如实写「名称前缀」。
  // 0.2.618(#5422):三个选项不再挂在这颗按钮下面 —— 它们和搜索框同一行,展开后把按钮这一格撑宽,
  // 折叠屏上搜索框被挤得只剩半个字。选项改成搜索行下面独立的一整行(GroupByOptions)。
  const label = prefixFallback ? '分组 · 名称前缀' : groupByLabel(groupBy);
  return (
    <View style={{ marginRight: phoneStyle ? 0 : 6 }}>
      <Pressable
        testID="agents-group-by-toggle"
        accessibilityRole="button"
        accessibilityLabel={`${label}（${groupByHint(groupBy)}）`}
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        hitSlop={GROUP_TOGGLE_HIT_SLOP}
        style={({ pressed }) => [
          phoneStyle
            ? {
                height: ds(34),
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: 11,
                borderRadius: radius.pill,
                backgroundColor: open ? colors.tonalBg : themeMode() === 'light' ? colors.card : colors.subtleFill,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: open ? colors.accent : colors.border,
                ...(themeMode() === 'light' ? shadowOnly('raised') : null),
              }
            : { height: GROUP_CHIP_VISUAL_HEIGHT, justifyContent: 'center', paddingHorizontal: 8, borderRadius: radius.pill, backgroundColor: colors.subtleFill },
          pressed && { opacity: 0.6 },
        ]}
      >
        <Text style={{ color: open ? colors.accent : colors.textSecondary, fontSize: phoneStyle ? 12 : 11, fontWeight: phoneStyle ? weight.medium : weight.regular }} numberOfLines={1}>{label}</Text>
        {phoneStyle ? <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={12} color={open ? colors.accent : colors.textMuted} /> : null}
      </Pressable>
    </View>
  );
}

/** 分组三档选项:搜索 / 标题那一行下面独立占一整行,不和搜索框抢宽度(#5422)。 */
function GroupByOptions({ groupBy, onPress, onClose }: { groupBy: GroupBy; onPress: (by: GroupBy) => void; onClose: () => void }) {
  return (
    <View testID="agents-group-by-options" style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 4, marginTop: 4 }}>
      {GROUP_BY_CYCLE.map(by => {
        const on = by === groupBy;
        return (
          <Pressable
            key={by}
            testID={`agents-group-by-option-${by}`}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => {
              if (!on) onPress(by);
              onClose();
            }}
            hitSlop={GROUP_TOGGLE_HIT_SLOP}
            style={({ pressed }) => [
              { minHeight: GROUP_OPTION_MIN_HEIGHT, justifyContent: 'center', paddingHorizontal: 8, borderRadius: radius.pill, backgroundColor: on ? colors.railActiveBg : colors.subtleFill },
              pressed && { opacity: 0.6 },
            ]}
          >
            <Text style={{ color: on ? colors.accent : colors.textSecondary, fontSize: 11 }} numberOfLines={1}>
              {groupByLabel(by).replace('分组 · ', '')}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const makeRowStyles = () => ({
  // Hub #3711 —— 机器别名：行内一小段弱化文字，不抢名字。
  machine: { fontSize: type.small, flexShrink: 1 },
  // #5501 —— 节点职责/签名摘要：只吃名字与时间之间的剩余空白，不挤名字、不挤时间戳。
  desc: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, ...listText('meta') },
  head: { paddingHorizontal: ds(AGENT_ROW_PAD_X), paddingTop: spacing.sm, paddingBottom: spacing.xs },
  headNarrow: { paddingHorizontal: ds(10), paddingTop: spacing.xs, paddingBottom: spacing.xs },
  headRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: ds(36) },
  narrowTabBar: { flexDirection: 'row', paddingHorizontal: ds(10), paddingBottom: spacing.xs },
  narrowTabChip: { minHeight: ds(24), borderRadius: radius.pill, paddingHorizontal: ds(10), alignItems: 'center', justifyContent: 'center' },
  searchBox: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: ds(6), minHeight: ds(36), borderRadius: radius.pill, paddingHorizontal: ds(12) },
  phoneAddBtn: { width: ds(34), height: ds(34), borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', padding: 0 },
  deptListShell: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  deptRowDivider: {
    height: StyleSheet.hairlineWidth,
  },
  deptListRow: {
    minHeight: ds(48),
    paddingRight: spacing.md + 2,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  deptSubListRow: {
    minHeight: ds(44),
    paddingVertical: 10,
  },
  deptTitleWrap: { flex: 1, minWidth: 0 },
  deptCardTitle: { fontSize: type.body, fontWeight: weight.medium },
  deptSubCardTitle: { fontSize: type.small + 1, fontWeight: weight.regular },
  deptUnreadPill: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 6,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deptUnreadText: { fontSize: 11, fontWeight: weight.strong },
  deptCountText: { fontSize: type.small, fontWeight: weight.regular, fontVariant: ['tabular-nums'] as Array<'tabular-nums'> },
  searchInput: { flex: 1, minWidth: 0, fontSize: type.body, paddingVertical: 0, height: Math.max(ds(36), fs(type.body) + 14) },
  searchCount: { marginTop: spacing.xs },
  // 服务器页带来的筛选:一行小胶囊,只在有筛选时出现(平时列表不变)。
  filterBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingHorizontal: ds(AGENT_ROW_PAD_X), paddingVertical: spacing.xs },
  filterChip: { minHeight: ds(26), borderRadius: radius.pill, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center' },
  filterChipText: { fontSize: type.small, fontWeight: weight.medium },
  filterClear: { flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: 'auto' },
  // 「全部 / 未读 N」:左缘 = 行头像的左缘(手机 padX;桌面侧栏 = 列表 sm + 行 md)。飞书同款胶囊轨道 + 选中段浮起。
  tabsBar: { flexDirection: 'row', paddingHorizontal: rowGeom().padX, paddingTop: spacing.xs, paddingBottom: spacing.xs },
  tabsBarCompact: { paddingHorizontal: spacing.sm + spacing.md },
  tabsTrack: { flexDirection: 'row', alignItems: 'center', borderRadius: radius.pill, padding: 3, gap: 2 },
  tabSeg: { minHeight: ds(28), minWidth: ds(56), paddingHorizontal: ds(14), borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  tabSegOn: themeMode() === 'dark' ? {} : { ...shadowOnly('raised') },
  tabLabel: { flexDirection: 'row', alignItems: 'center', gap: ds(4) },
  tabText: { fontSize: type.small, fontWeight: weight.medium },
  tabTextOn: { fontWeight: weight.strong },
  group: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: rowGeom().padX, paddingTop: rowGeom().groupPadTop, paddingBottom: rowGeom().groupPadBottom },
  groupCompact: { paddingHorizontal: spacing.md, paddingTop: spacing.sm },
  groupNarrow: { paddingHorizontal: ds(10), paddingTop: spacing.xs, paddingBottom: 2 },
  groupTreeRoot: { borderRadius: radius.control, minHeight: ds(30), paddingTop: ds(5), paddingBottom: ds(5) },
  groupTreeSub: { borderRadius: radius.control, minHeight: ds(28), paddingTop: ds(4), paddingBottom: ds(4) },
  groupTreeRootGap: { marginTop: spacing.sm },
  groupChevron: { width: 13, textAlign: 'center' as const, flexShrink: 0 },
  groupTitle: { flexShrink: 1, ...listText('meta'), fontWeight: weight.medium, letterSpacing: 0.4 },
  groupTitleFill: { flex: 1, minWidth: 0 },
  groupRight: { flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: 'auto', flexShrink: 0, paddingLeft: spacing.sm },
  groupCount: { ...listText('count'), marginLeft: 2 },
  groupCountTabular: { fontVariant: ['tabular-nums'] as Array<'tabular-nums'>, marginLeft: 0, textAlign: 'right' as const },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: rowGeom().gap,
    // agentRowGeometry (agent-row-model.ts): 标准 68 dp / 44 dp avatar; 紧凑 58 / 37; 宽松 78 / 51;
    // 更紧凑 (the Android wide default) 44 / 28 with 14/18 + 12/16 text — the rail's scale. Two text
    // lines + 2 × padY can make a row taller than minHeight (OS font 1.15), never shorter than 44.
    // 更紧凑: every row is exactly the pitch (one- and two-line rows alike) so the rail can match it.
    ...(uiScale().listDense ? { height: denserRowPitch(uiScale().denseFontMultiplier) } : { minHeight: rowGeom().height }),
    paddingHorizontal: rowGeom().padX,
    paddingVertical: rowGeom().padY,
  },
  rowNarrow: {
    paddingHorizontal: ds(10),
    paddingVertical: ds(7),
    gap: ds(8),
    ...(uiScale().listDense ? {} : { minHeight: ds(50) }),
  },
  // AliasAvatar gets the same resolved size with fixedSize, so the dot sits on the avatar's corner.
  avatar: { width: rowGeom().avatar, height: rowGeom().avatar },
  avatarOffline: { opacity: 0.45 },
  dot: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: rowGeom().dot,
    height: rowGeom().dot,
    borderRadius: radius.pill,
    borderWidth: 2,
  },
  body: { flex: 1, minWidth: 0, gap: rowGeom().bodyGap },
  line: { flexDirection: 'row', alignItems: 'center', gap: ds(6), minHeight: rowGeom().lineMin },
  // listText(): 16 / 14 / 12 at 紧凑·标准·宽松; 14 / 12 / 10 at 更紧凑 (time + group = the rail label).
  name: { flexShrink: 1, ...listText('name'), fontWeight: weight.medium },
  nameNarrow: { flex: 1, minWidth: 0, fontSize: 13 },
  pin: { marginLeft: -2 },
  // #683: the time never shrinks — the name (flexShrink 1) is the part that gives way. RN-web Text is a CSS flex item
  // with flex-shrink 1 unless told otherwise, so this has to be explicit for the desktop shell too.
  time: { marginLeft: 'auto', ...listText('meta'), paddingLeft: spacing.sm, flexShrink: 0 },
  label: { ...listText('meta'), fontWeight: weight.medium },
  preview: { flex: 1, minWidth: 0, ...listText('preview') },
  // 更紧凑: the hairline overlaps the row above (negative margin) so the row pitch is exactly the
  // row height — the rail's item pitch is set to the same number (list-rail-align.ts).
  separator: { height: StyleSheet.hairlineWidth, marginLeft: rowGeom().padX + rowGeom().avatar + rowGeom().gap, ...(rowGeom().separatorOverlap ? { marginTop: -StyleSheet.hairlineWidth } : null) },
} as const);
let rowStyles = makeRowStyles();
onThemeChange(() => { rowStyles = makeRowStyles(); });
