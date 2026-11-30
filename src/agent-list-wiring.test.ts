// Wiring for the 0.2.106 compact agent list + draggable two-pane divider — run: bun src/agent-list-wiring.test.ts
// The screens import react-native, so (like wide-layout-wiring.test.ts) this checks source text
// (CRLF-normalised for the Windows runner). The behaviour itself is pinned by the pure tests:
// agent-row-model / pane-divider / agents-list-collapse / wide-layout.
import { readFileSync } from 'node:fs';

let p = 0, t = 0;
const ck = (n: string, c: boolean) => { t++; if (c) { p++; console.log(`PASS: ${n}`); } else console.log(`FAIL: ${n}`); };
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const app = read('../App.tsx');
const agents = read('./AgentsScreen.tsx');
const divider = read('./TwoPaneDivider.tsx');
const prefs = read('./agent-list-prefs.ts');
const badge = read('./AgentUnreadBadge.tsx');

// ── App: two-pane width & collapse = orientation-scoped preference, persisted, divider mounted ──
const twoStart = app.indexOf('<View style={styles.twoPane} testID="android-two-pane">');
const twoEndRel = app.slice(twoStart).search(/\n *\) : screen\.name === 'chat' \? \(/);
const two = twoEndRel < 0 ? '' : app.slice(twoStart, twoStart + twoEndRel);
ck('two-pane block located', twoStart > 0 && two.includes('<AgentsScreen'));
ck('list width resolves orientation-scoped preference (width + collapsed)',
  app.includes('const paneBucket = twoPaneOrientationBucket(width, height);')
  && app.includes('const activePanePref = resolveTwoPanePref(twoPanePrefs, paneBucket);')
  && app.includes('const expandedListWidth = twoPaneListWidth(paneAreaWidth, activePanePref.width);')
  && app.includes('const paneListWidth = paneCollapsed ? 0 : expandedListWidth;'));
ck('two-pane prefs start empty and load on mount (with legacy fallback inside loadTwoPanePrefs)',
  app.includes('useState<TwoPanePrefsByBucket>({})')
  && /loadTwoPanePrefs\(\)\.then\(p => \{ if \(live\) setTwoPanePrefs\(p\); \}\)/.test(app));
ck('committed drag & toggle update orientation bucket and persist',
  app.includes('void saveTwoPanePrefs(next);')
  && app.includes('const onToggleListPane = () => {')
  && app.includes('if (w > 0) void saveListPaneWidth(w);'));
ck('divider mounted inside the two-pane with width, restoreWidth, areaWidth, onWidth, onToggleCollapse',
  two.includes('<TwoPaneDivider width={paneListWidth} restoreWidth={expandedListWidth} areaWidth={paneAreaWidth} onWidth={onListPaneWidth} onToggleCollapse={onToggleListPane} />'));
ck('empty detail pane offers expand button when list is collapsed', two.includes('testID="two-pane-expand-empty"') && two.includes('onPress={onToggleListPane}'));
ck('divider is the last child (stacks above both panes)', two.lastIndexOf('<TwoPaneDivider') > two.lastIndexOf('testID="two-pane-detail"'));
ck('divider only in the two-pane (not phone / desktop)', (app.match(/<TwoPaneDivider/g) ?? []).length === 1);

// ── divider component ──
ck('PanResponder created once (empty deps) from the tested handlers', /useMemo\(\(\) => PanResponder\.create\(dividerDragHandlers\(\{[\s\S]*?\}\)\), \[\]\)/.test(divider));
ck('values reach the handlers through refs, not closures',
  divider.includes('getWidth: () => widthRef.current')
  && divider.includes('getRestoreWidth: () => restoreRef.current')
  && divider.includes('getArea: () => areaRef.current')
  && divider.includes('onWidthRef.current(w)'));
ck('strip uses DIVIDER_HIT_WIDTH / DIVIDER_EDGE_HIT_WIDTH, absolutely positioned at dividerHitLeft',
  /width: DIVIDER_HIT_WIDTH/.test(divider)
  && divider.includes('{ width: hitWidth, left: dividerHitLeft(shown) }')
  && /position: 'absolute'/.test(divider));
ck('grip rendered as tap-to-toggle button, highlighted while dragging, with snap-collapse & expand hints',
  divider.includes('testID="two-pane-divider-grip"')
  && divider.includes('testID="two-pane-divider-toggle"')
  && divider.includes('testID="two-pane-collapse-hint"')
  && divider.includes('testID="two-pane-expand-hint"')
  && /backgroundColor: accentColor/.test(divider));
ck('web: col-resize cursor + touchAction pan-y (lets vertical scrolling pass through)',
  divider.includes("cursor: 'col-resize'") && divider.includes("touchAction: 'pan-y'"));
ck('adjustable for TalkBack (increment / decrement / activate)',
  divider.includes('accessibilityRole="adjustable"')
  && divider.includes('dividerStep(width, areaWidth, a)')
  && divider.includes("a === 'activate'"));
ck('divider module-level styles hold no theme colours (would freeze on theme switch)', divider.includes('const s = {') && !/colors\./.test(divider.slice(divider.indexOf('const s = {'))));

// ── prefs: per device, web localStorage / native file ──
ck('prefs keys (legacy width + v2 orientation-scoped prefs + collapsed groups + people default-folded migration)',
  prefs.includes("'agent_list_pane_width_v1'")
  && prefs.includes("'agent_list_two_pane_prefs_v2'")
  && prefs.includes("'agent_list_collapsed_v1'")
  && prefs.includes("'agent_list_people_default_folded_v1'"));
ck('prefs: localStorage on web, documentDirectory file on native', prefs.includes('localStorage') && prefs.includes('agent_list_prefs_v1.json') && prefs.includes('documentDirectory'));
ck('prefs parse through the tested parsers',
  prefs.includes('parseStoredListWidth(await readKey(LIST_WIDTH_KEY))')
  && prefs.includes('parseStoredTwoPanePrefs(raw, legacy)')
  && prefs.includes('parseCollapsed(await readKey(COLLAPSED_KEY))'));

// ── AgentsScreen: phone / two-pane rows ──
const phoneRow = agents.slice(agents.indexOf('const renderPhoneRow = (item: Session) => {'), agents.indexOf('  return (\n    <View style={{ flex: 1'));
ck('phone row block located', phoneRow.length > 200);
ck('row content comes from agentRowModel, with network-scoped latest and task time for the text it shows',
  phoneRow.includes('agentRowModel(item, { latest: rowLatest(item), taskAt: taskTimes.timeFor(item.alias, item.task), pinned, nowMs })')
  && agents.includes('latestForAgentRow(latestByAgent, chatLatest, s.alias, s.network_id ?? cfg.networkId)'));
// ── last-activity time (0.2.114): task times come from the latest task row, never updated_at ──
ck('task-time resolver reads the latest task row for that alias only', agents.includes('fetchTasks(cfg, { to_name: alias, limit: 1, skipStats: true })'));
ck('lookups cover rows without message text plus online rows whose task may be newer than a stale message', agents.includes('.filter(s => s.task && (!rowLatest(s)?.text || isAgentOnline(s.status)))'));
const chat = read('./ChatScreen.tsx');
ck('ChatScreen syncs its latest painted visible message with cfg.networkId inside the isCurrent() gate',
  chat.includes('recordChatLatestActivity(alias, latestChatMessage(rows), cfg.networkId)')
  && chat.includes('if (!isCurrent()) return;')
  && chat.includes('conversationKey(cfg.profileId, cfg.serverUrl, cfg.networkId, alias)'));
ck('a resolved task time re-renders the list', agents.includes('taskTimes.subscribe(() => setTaskTimesTick(n => n + 1))'));
ck('the screen never derives a row time from updated_at', !/updated_at/.test(agents));
ck('sort-by-activity is wired through the flag (one-line switch), not hard-coded', agents.includes('sortByActivity: SORT_BY_ACTIVITY,') && agents.includes('activityAt: alias => activityByAlias.get(alias) ?? 0,'));
ck('sort-by-activity flag is ON (owner 2026-09-26)', /export const SORT_BY_ACTIVITY = true;/.test(read('./agents-list.ts')));
ck('no 「在线」 status word in the phone row', !phoneRow.includes('agentStatusLabel') && !phoneRow.includes("'在线'"));
ck('avatar sized by agentRowGeometry (capped in narrow compact mode) + dot coloured by the model',
  agents.includes('const rowAvatarSize = isNarrow ? narrowAvatarSize : rowGeom().avatar;')
  && phoneRow.includes('size={rowAvatarSize} fixedSize')
  && phoneRow.includes('colors[model.status.dot]'));
ck('label only when the model gives one, in its tone', phoneRow.includes('model.status.label && model.status.labelTone ?') && phoneRow.includes('colors[model.status.labelTone]'));
ck('time + inline unread badge on the right', phoneRow.includes('{model.time}') && phoneRow.includes('const badge = rowBadge(item.alias);') && phoneRow.includes('<AgentUnreadBadge inline badge={badge}'));
ck('pinned indicator kept', phoneRow.includes('pinned ? <Ionicons name="pin"'));
ck('selected row highlighted with rowActive', phoneRow.includes('selected ? colors.rowActive'));
ck('tap opens chat; long-press opens the row menu at the press point (node detail only where there is no menu)', phoneRow.includes('onPress={() => openChat(item.alias, item.network_id)}') && phoneRow.includes('onLongPress={pointer ? undefined : rowMenu ? e => openRowMenu(item.alias, e.nativeEvent.pageX, e.nativeEvent.pageY) : () => onOpenNodeDetail(item.alias)}'));
ck('rows are flat: no card style / border in the phone row', !phoneRow.includes('styles.card') && !/borderWidth/.test(phoneRow));
ck('hairline separators between phone rows only', /ItemSeparatorComponent=\{compact \? undefined : \(\) => \(/.test(agents) && agents.includes('separator: { height: StyleSheet.hairlineWidth, marginLeft: rowGeom().padX + rowGeom().avatar + rowGeom().gap,'));
ck('rows are full-bleed on the phone (no list side padding)', agents.includes('contentContainerStyle={compact ? { paddingHorizontal: spacing.sm, paddingBottom: spacing.sm } : { paddingBottom: spacing.sm }}'));
// 2026-11-15:renderItem 还要按子部门深度包一层缩进(agent-row-indent-*),选桌面 / 手机行的那一句不变。
ck('renderItem picks the desktop or phone row', agents.includes('renderItem={({ item, section }) => {') && agents.includes('const row = compact ? renderCompactRow(item) : renderPhoneRow(item);'));
ck('rowStyles hold no theme colours', agents.includes('const makeRowStyles = () => ({') && !/colors\./.test(agents.slice(agents.indexOf('const makeRowStyles = () => ({'))));
ck('preview line uses the same snapshot as the counts', agents.includes('latestMessageByAgent(preview') && agents.includes(': unreadSnap), [preview, unreadSnap]);'));

// ── group headers ──
ck('list renders the folded view of the sections', agents.includes('sections={shownSections}') && agents.includes('applyCollapsed(sections, collapsed, query)'));
ck('header tap toggles and persists', agents.includes('onPress={() => toggleGroup(section.title)}') && /toggleCollapsed\(prev, title\);\s*void saveCollapsedGroups\(next\);/.test(agents));
ck('folded state loaded on mount', agents.includes('loadCollapsedGroups().then('));
ck('non-collapsible header is disabled and has no chevron', agents.includes('disabled={!section.collapsible}') && agents.includes('{section.collapsible ? (\n            <Ionicons'));
// 0.480:按部门时显示「在线/总数」;按在线态/运行时分区时只给总数(否则「离线」组会写成 0/N,
// 读起来像「这组没人」)。两种形态都由 groupCountLabel 产出,断言它被用在标题右侧。
// 0.482:计数用「实际渲染的分组」(viewGroupBy,可被 status=/runtime= 查询临时覆盖)
ck('header shows the group count via groupCountLabel', agents.includes('groupCountLabel(viewGroupBy, section.online, section.total).text'));

// ── search / + / sorting kept ──
ck('search input still bound to query', (agents.match(/value=\{query\}/g) ?? []).length === 2 && (agents.match(/onChangeText=\{setQuery\}/g) ?? []).length === 2);
ck('+ still opens the picker in both headers', (agents.match(/onPress=\{onOpenPicker\}/g) ?? []).length === 2);
ck('sorting / pins / 新消息 still from buildSections', agents.includes('applyConversationTab(visibleSessions, effectiveTab,') && agents.includes('buildSections(applyAgentFilter(tabbedSessions, activeFilter), query, {') && agents.includes('pinned: alias => pinnedAliases.includes(alias),'));

// ── desktop (Tauri) sidebar row unchanged ──
const deskRow = agents.slice(agents.indexOf('const renderCompactRow = (item: Session) => {'), agents.indexOf('const renderPhoneRow'));
ck('desktop row keeps 34 dp avatar, flat transparent rows, hover + context menu hooks', deskRow.includes('<AliasAvatar alias={item.alias} size={34} />') && deskRow.includes("backgroundColor: 'transparent'") && deskRow.includes('dataSet: { agentAlias: item.alias }') && deskRow.includes('onHoverIn={compact ?'));
ck('desktop row keeps its translated search header', agents.includes("t('chat.searchAgent')") && /placeholder=\{[^}]*t\('chat\.searchAgent'\)/.test(agents));

// ── inline badge ──
ck('AgentUnreadBadge inline variant only changes placement', badge.includes('inline ? [styles.unreadBadge, styles.unreadBadgeInline] : styles.unreadBadge'));

console.log(`${p}/${t} passed`);
process.exit(p === t ? 0 : 1);

// 折叠屏导航形态是用户偏好(0.306):默认纯图标,可在 设置 → 外观 改成「图标 + 文字」。
ck('rail labels preference has its own key and a store', prefs.includes("RAIL_LABELS_KEY = 'agent_list_rail_labels_v1'") && prefs.includes('export const onRailLabelsChange') && prefs.includes('export const setRailLabels'));
ck('unknown / missing value falls back to icons', prefs.includes("v === 'labels' ? 'labels' : 'icons'"));
ck('App gates icons-only on the preference', app.includes("railShown && railIconsOnly(width) && railLabels !== 'labels'"));
const scale = readFileSync(new URL('./UiScaleSettings.tsx', import.meta.url), 'utf8');
ck('设置 → 外观 has the rail row', scale.includes('testID="settings-rail-labels-row"') && scale.includes("onPick={setRailLabels}"));
ck('the rail row only shows where a rail exists (>=900 dp), not on desktop/phone', scale.includes('const railRowApplies = railIconsOnly(winWidth);') && scale.includes('{railRowApplies ?') && !/rnil/.test(scale));
