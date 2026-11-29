// Wiring contract for the Android two-pane: App.tsx / ChatScreen / NodeDetailScreen import
// react-native, so (like chat-pins.test.ts) the wiring is checked on source text
// (CRLF-normalised: the Windows runner checks out with autocrlf).
import { readFileSync } from 'node:fs';

let p = 0, t = 0;
const ck = (n: string, c: boolean) => { t++; if (c) { p++; console.log(`PASS: ${n}`); } else console.log(`FAIL: ${n}`); };

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const chat = readFileSync(new URL('./ChatScreen.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const node = readFileSync(new URL('./NodeDetailScreen.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// Decision comes from the tested helper, and desktop is still "layout === 'desktop'".
ck('App decides via chooseAppLayout', app.includes('chooseAppLayout({'));
ck('desktop flag is the helper\'s desktop result', app.includes("const desktop = layout === 'desktop';"));
// iPad landscape (#ipad-landscape): App feeds the helper height + Platform.isPad so rotation re-decides.
ck('App passes height and Platform.isPad to chooseAppLayout', /chooseAppLayout\(\{[\s\S]*?\n    height,\n    isPad: Platform\.OS === 'ios' && Platform\.isPad,\n  \}\);/.test(app));
ck('App reads height from useWindowDimensions (re-renders on rotation)', app.includes('const { width, height, fontScale } = useWindowDimensions();'));
ck('no second inline desktop threshold left in App', !/const desktop = tauriDesktop && width/.test(app));

// Phone branch unchanged: the phone ChatScreen / NodeDetailScreen get none of the new props.
// Indentation-agnostic: these branches sit inside the nav shell (rail slot | content).
const phoneStart = app.search(/\n *\) : screen\.name === 'chat' \? \(/);
const phoneEndRel = app.slice(phoneStart + 1).search(/\n *\) : screen\.name === 'picker' \? \(/);
const phoneEnd = phoneEndRel < 0 ? -1 : phoneStart + 1 + phoneEndRel;
const phone = app.slice(phoneStart, phoneEnd);
ck('phone chat/node branch located', phoneStart > 0 && phoneEnd > phoneStart && phone.includes('<ChatScreen') && phone.includes('<NodeDetailScreen'));
ck('phone ChatScreen keeps its back chevron (no hideBack / no two-pane list toggle)', !phone.includes('hideBack') && !phone.includes('onToggleListPane'));
ck('phone NodeDetailScreen sizes by window (no layoutWidth / touch)', !phone.includes('layoutWidth') && !/\btouch\b/.test(phone));

// Desktop workspace unchanged: still the desktop ChatScreen, no Android props.
const desk = app.slice(app.indexOf('function DesktopWorkspace('), app.indexOf('function RailButton('));
ck('desktop workspace located', desk.length > 100);
ck('desktop ChatScreen still desktop', desk.includes('desktop\n    />'));
ck('desktop workspace gets no Android props', !desk.includes('hideBack') && !desk.includes('layoutWidth') && !/\btouch\b/.test(desk) && !desk.includes('onToggleListPane'));

// Two-pane: touch-sized screens, not the desktop (mouse) variants.
const twoStart = app.indexOf('<View style={styles.twoPane} testID="android-two-pane">');
const twoEndRel = app.slice(twoStart).search(/\n *\) : screen\.name === 'chat' \? \(/);
const two = twoEndRel < 0 ? '' : app.slice(twoStart, twoStart + twoEndRel);
ck('two-pane branch located', twoStart > 0 && two.includes('<AgentsScreen') && two.includes('<ChatScreen'));
ck('two-pane list is the phone (non-compact) list: rows stay finger-sized, long-press opens node', !/<AgentsScreen[^>]*\bcompact\b/.test(two));
ck('two-pane list enters compact narrow mode via narrow={paneNarrow} (<= 210 dp)', two.includes('narrow={paneNarrow}') && app.includes('const paneNarrow = isCompactListPaneWidth(paneListWidth);'));
ck('two-pane ChatScreen / DmChatScreen wire one-click list collapse toggle', two.includes('listPaneCollapsed={paneCollapsed}') && two.includes('onToggleListPane={onToggleListPane}'));
ck('two-pane ChatScreen is not the desktop (hover) variant', !/<ChatScreen[\s\S]*?\bdesktop\b[\s\S]*?\/>/.test(two.slice(two.indexOf('<ChatScreen'), two.indexOf('/>', two.indexOf('<ChatScreen')) + 2)));
ck('two-pane list highlights the selection', two.includes('selectedAlias={twoPaneSelection.selectedAlias}'));
// With the rail, the panes split the width beside it (not the whole window).
ck('two-pane node screens get pane width + touch', (two.match(/layoutWidth=\{paneAreaWidth - paneListWidth\} touch/g) ?? []).length === 2);
ck('two-pane list width is computed from the area beside the rail and orientation-scoped collapsed/width preference',
  two.includes('{ width: paneListWidth, paddingBottom: tabBarInset }')
  && app.includes('const expandedListWidth = twoPaneListWidth(paneAreaWidth, activePanePref.width);')
  && app.includes('const paneListWidth = paneCollapsed ? 0 : expandedListWidth;'));
// 0.2.296: the rail is 64 dp on a wide window (railIconsOnly) and 72+ otherwise, so the pane area has to
// subtract whichever one is actually drawn — never the labelled width unconditionally.
ck('pane area = window minus the rail that is drawn and the insets',
  app.includes('const railWidth = iconsOnlyRail ? iconRailWidth(uiScale().densityFactor) : mobileRailWidth(uiScale().densityFactor);')
  && app.includes('const paneAreaWidth = railShown ? contentWidthBesideRail(width, insets.left, insets.right, railWidth) : width;'));
// 0.2.306: 形态由「窗口宽度 + 用户偏好」共同决定（设置 → 外观 可切回图标+文字）。
ck('the rail variant is decided once, from the window width and the rail preference, and drives the component',
  app.includes("const iconsOnlyRail = railShown && railIconsOnly(width) && railLabels !== 'labels';") && app.includes('iconsOnly={iconsOnlyRail}'));
// Insets: the rail takes the left one (its background runs to the edge), the content the right one.
ck('rail gets the left and bottom insets', /<MobileNavRail[\s\S]*?insetLeft=\{insets\.left\}[\s\S]*?insetBottom=\{tabBarInset\}[\s\S]*?\/>/.test(app));
ck('content beside the rail honours the right inset (both sides on the phone stack)', app.includes('railShown ? { paddingRight: insets.right } : { paddingLeft: insets.left, paddingRight: insets.right }'));
ck('each conversation mounts fresh in the pane (keyed by alias)', two.includes('key={`chat:${screen.alias}`}'));

// Fold/unfold handoff: only a switch into/out of twoPane bumps (desktop⇄phone at 860 unchanged).
ck('bump only for twoPane transitions', app.includes("if (lastLayout.current === 'twoPane' || layout === 'twoPane') bumpLayoutGeneration();"));
ck('ChatScreen hands the draft off on unmount', chat.includes('releaseOnUnmount(draftHandoffKey, draftRef.current, mountedGeneration)') && chat.includes('takeHandoff<string>(draftHandoffKey)'));
ck('ChatScreen hides back only when asked', chat.includes('{!desktop && !hideBack ? ('));
ck('NodeDetailScreen hands the tab off on unmount', node.includes('releaseOnUnmount(sectionHandoffKey, activeSectionRef.current, mountedGeneration)') && node.includes('takeHandoff<NodeSectionKey>(sectionHandoffKey)'));
ck('NodeDetailScreen falls back to window width', node.includes('const width = layoutWidth ?? windowWidth;'));

// ── nav chrome: rail on the two-pane, bottom tabs on the phone, one shell for both ──
ck('App decides chrome via navChromeFor(layout, screen.name, inPageLeaf)', app.includes('const navChrome = navChromeFor(layout, screen.name, inPageLeaf);'));
ck('rail renders only when navChrome is rail', app.includes("const railShown = navChrome === 'rail';") && /\{railShown \? \(\s*<MobileNavRail/.test(app));
ck('bottom tab bar renders only when navChrome is bottomTabs (exactly one call site)', (app.match(/mobileTabBar\(/g) ?? []).length === 1 && app.includes("{navChrome === 'bottomTabs' ? mobileTabBar(navActive) : null}"));
ck('left rail adds 任务; the phone tab bar does not', /<MobileNavRail[\s\S]*?tabs=\{MOBILE_RAIL_TABS\}/.test(app) && app.includes('{MOBILE_TABS.map(tab => ('));
ck('rail and tabs share one active key and one press handler', /<MobileNavRail[\s\S]*?active=\{navActive\}[\s\S]*?onSelect=\{onNavPress\}/.test(app) && app.includes('onPress={() => onNavPress(tab.key)}'));
// #5428:the press goes through agentTabReturnScreen, which returns null for the current
// destination (agent-tab-return.test.ts pins that) — same no-op, plus the two-pane restore.
ck('press on the current destination is a no-op (keeps the open chat)', /const next = agentTabReturnScreen\(key, screen\.name, layout, remembered\);/.test(app) && app.includes('if (next) setScreen(next as Screen);'));
ck('brand/version hidden on short windows via railShowsBrand(height)', app.includes('showBrand={railShowsBrand(height)}'));
// Tree stability: the rail is a slot *before* the content inside the same shell, so the
// content element keeps its position when the rail appears/disappears (fold/unfold).
const shellStart = app.indexOf('<View style={styles.navShell} testID="nav-shell">');
const railAt = app.indexOf('{railShown ? (', shellStart);
const contentAt = app.indexOf('<View style={[styles.navContent,', shellStart);
const twoAt = app.indexOf('{twoPaneSelection ? (', shellStart);
ck('shell → rail slot → content → (two-pane | phone screens), in that order', shellStart > 0 && shellStart < railAt && railAt < contentAt && contentAt < twoAt);
ck('rail slot renders null (not a different element) when hidden', /\{railShown \? \([\s\S]*?<MobileNavRail[\s\S]*?\/>\s*\) : null\}/.test(app.slice(shellStart, contentAt)));
// Desktop untouched: its workspace never mounts the mobile rail.
ck('desktop workspace does not mount MobileNavRail', !desk.includes('MobileNavRail'));
// iPad landscape / tablet wide org (admin 2026-11-28 screenshot): twoPane uses the full-width two-column OrgWorkspace
// (phone={layout === 'phone'}), and phone mode drops the 760px cap so portrait iPads never show a right-side void.
const orgScreen = readFileSync(new URL('./AgentOrgScreen.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
ck('org tab uses two-column fullWidth workspace on twoPane (iPad landscape / tablet) and phone layout only on phone',
  app.includes("<OrgWorkspace cfg={cfg} phone={layout === 'phone'}"));
ck('AgentOrgScreen phone mode removes 760px cap (no right-side void on portrait iPad) and fill mode stays transparent under mobile glow',
  orgScreen.includes('pagePhone: { maxWidth: \'100%\' }')
  && orgScreen.includes('p.phone && styles.pagePhone')
  && orgScreen.includes('mobileGlowActive() && { backgroundColor: \'transparent\' }')
  && orgScreen.includes('!pointer || hovered || h ? 1 : 0'));

console.log(`${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
