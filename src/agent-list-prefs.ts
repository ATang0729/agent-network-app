// Per-device agent list preferences: the two-pane list width (dragged divider) and which
// group headers are folded. Not per hub profile — both are about this screen, not an account.
//
// web (Tauri desktop and the web export): localStorage. Native: one small JSON file in
// documentDirectory (SecureStore is for secrets and is size-capped on Android; chat-pins.ts
// and storage.ts use the same directory for the same reason). Every read and write is
// best-effort: a preference we cannot store just lasts for this session.
import * as FileSystem from 'expo-file-system/legacy';
import { parseCollapsed } from './agents-list';
import { GROUP_BY_KEY, parseGroupBy, type GroupBy } from './agent-list-grouping';
import { parseConversationTab, type ConversationTab } from './conversation-tab';
import { applyPeopleDefaultFolded } from './human-dm';
import { parseStoredListWidth, parseStoredTwoPanePrefs, type TwoPanePrefsByBucket } from './wide-layout';

export const LIST_WIDTH_KEY = 'agent_list_pane_width_v1';
export const TWO_PANE_PREFS_KEY = 'agent_list_two_pane_prefs_v2';
export const COLLAPSED_KEY = 'agent_list_collapsed_v1';
// admin 2026-11-30 (#5885):「人员」区块默认折叠。老设备从未存过此标记时自动并入 PEOPLE_GROUP_KEY，
// 一旦用户手动切换并落盘就写 '1'，之后永久记住用户偏好（展开或收起）。
export const PEOPLE_DEFAULT_FOLDED_KEY = 'agent_list_people_default_folded_v1';
export const CONVERSATION_TAB_KEY = 'agent_list_tab_v1';
// 折叠屏 / 平板左侧导航的形态:纯图标(对齐桌面,0.296 起的默认)还是「图标 + 文字」。
// admin 2026-10-24 问「跟桌面端不太一样」,但这是口味问题,给个开关比替他决定好。
export const RAIL_LABELS_KEY = 'agent_list_rail_labels_v1';
// 「军团 3D 预览」是否展开:纯口味,但每次进设置都被收起会让人以为功能没了,所以记住。
export const LEGION3D_OPEN_KEY = 'agent_list_legion3d_open_v1';
// 上次聚焦到哪个部门:只想看某个部门的人,每次进来都要重新点一遍太烦(0.2.463)。
// 只存 id,不存布局;布局里已经不存在这个 id 时由 legion-focus.focusIdFromStored 作废。
export const LEGION3D_FOCUS_KEY = 'agent_list_legion3d_focus_v1';
// 自转速度档(慢/中/快):口味问题,每次进来都要重选一次太烦(0.2.467)。
export const LEGION3D_SPEED_KEY = 'agent_list_legion3d_speed_v1';
// 自转开关本身也记住(0.2.470):喜欢转着看的人不必每次点一下「自转」。
export const LEGION3D_SPIN_KEY = 'agent_list_legion3d_spin_v1';
export type RailLabels = 'icons' | 'labels';
const PREFS_FILE = () => `${FileSystem.documentDirectory}agent_list_prefs_v1.json`;

type Prefs = { [LIST_WIDTH_KEY]?: string; [TWO_PANE_PREFS_KEY]?: string; [COLLAPSED_KEY]?: string; [PEOPLE_DEFAULT_FOLDED_KEY]?: string; [CONVERSATION_TAB_KEY]?: string; [RAIL_LABELS_KEY]?: string; [LEGION3D_OPEN_KEY]?: string; [LEGION3D_FOCUS_KEY]?: string; [LEGION3D_SPEED_KEY]?: string; [LEGION3D_SPIN_KEY]?: string; [GROUP_BY_KEY]?: string };

const webStorage = (): Storage | null => {
  try {
    const ls = (globalThis as any).localStorage as Storage | undefined;
    return ls && typeof ls.getItem === 'function' ? ls : null;
  } catch { return null; }
};

async function readNative(): Promise<Prefs> {
  try {
    if (!FileSystem.documentDirectory) return {};
    const info = await FileSystem.getInfoAsync(PREFS_FILE());
    if (!info.exists) return {};
    const v = JSON.parse(await FileSystem.readAsStringAsync(PREFS_FILE()));
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

// Writes are chained so two quick saves (width, then a fold) cannot interleave their
// read-modify-write and drop one of them.
let nativeWrite: Promise<unknown> = Promise.resolve();

async function readKey(key: keyof Prefs): Promise<string | null> {
  const ls = webStorage();
  if (ls) { try { return ls.getItem(key); } catch { return null; } }
  await nativeWrite;
  return (await readNative())[key] ?? null;
}

function writeKeys(entries: Partial<Prefs>): Promise<void> {
  const ls = webStorage();
  if (ls) {
    try {
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === 'string') ls.setItem(k, v);
      }
    } catch { /* session only */ }
    return Promise.resolve();
  }
  const next = nativeWrite.then(async () => {
    if (!FileSystem.documentDirectory) return;
    const prefs = await readNative();
    Object.assign(prefs, entries);
    await FileSystem.writeAsStringAsync(PREFS_FILE(), JSON.stringify(prefs));
  }).catch(() => { /* session only */ });
  nativeWrite = next;
  return next;
}

function writeKey(key: keyof Prefs, value: string): Promise<void> {
  return writeKeys({ [key]: value });
}

export const parseRailLabels = (v: string | null | undefined): RailLabels => (v === 'labels' ? 'labels' : 'icons');
export const loadRailLabels = async (): Promise<RailLabels> => {
  const v = parseRailLabels(await readKey(RAIL_LABELS_KEY));
  if (v !== railLabelsMemo) { railLabelsMemo = v; railListeners.forEach(fn => fn(v)); }
  return v;
};
export const saveRailLabels = (v: RailLabels): Promise<void> => writeKey(RAIL_LABELS_KEY, parseRailLabels(v));

/** 侧栏分组视图(0.477):部门(默认) / 在线态。按设备记住 —— 这是这台机器上的习惯,不是账号属性。
 *  读回 fail-safe:空串、损坏、未来维度都退回 department(见 parseGroupBy)。 */
export const loadGroupBy = async (): Promise<GroupBy> => parseGroupBy(await readKey(GROUP_BY_KEY));
export const saveGroupBy = (v: GroupBy): Promise<void> => writeKey(GROUP_BY_KEY, parseGroupBy(v));

/** 三态(2026-11-05):'1' 展开 / '0' 收起 / 没有存过 ⇒ null。
 *  为什么不是布尔:这个功能从「预览」变成默认展开,老用户没存过时不该被当成「选过收起」。 */
export const parseLegion3DOpen = (v: string | null | undefined): boolean | null => {
  const raw = (v ?? '').trim();
  if (raw === '1') return true;
  if (raw === '0') return false;
  return null;
};
export const loadLegion3DOpen = async (): Promise<boolean | null> => parseLegion3DOpen(await readKey(LEGION3D_OPEN_KEY));
export const saveLegion3DOpen = (open: boolean): Promise<void> => writeKey(LEGION3D_OPEN_KEY, open ? '1' : '0');
/** 上次聚焦的部门 id（原始字符串；有效性由调用方按当前布局判断）。 */
export const loadLegion3DFocusId = (): Promise<string | null> => readKey(LEGION3D_FOCUS_KEY);
/** 上次选的自转速度档（原始字符串；取值由 parseSpinSpeed 收口）。 */
export const loadLegion3DSpinSpeed = (): Promise<string | null> => readKey(LEGION3D_SPEED_KEY);
export const saveLegion3DSpinSpeed = (speed: string): Promise<void> => writeKey(LEGION3D_SPEED_KEY, speed);
/** 上次是否开着自转（原始字符串；只有明确的 1/0 才算用户选过）。 */
export const loadLegion3DSpin = (): Promise<string | null> => readKey(LEGION3D_SPIN_KEY);
export const saveLegion3DSpin = (spinning: boolean): Promise<void> => writeKey(LEGION3D_SPIN_KEY, spinning ? '1' : '0');

/** 记住/忘记聚焦。传 null 表示回到全图。 */
export const saveLegion3DFocusId = (id: string | null): Promise<void> =>
  writeKey(LEGION3D_FOCUS_KEY, (id ?? '').trim());

// 进程内的小 store(与 ui-scale 同款做法):设置页改完,App 里那条 rail 立刻跟着变,不用重挂整棵树。
let railLabelsMemo: RailLabels = 'icons';
const railListeners = new Set<(v: RailLabels) => void>();
export const railLabelsNow = (): RailLabels => railLabelsMemo;
export const onRailLabelsChange = (fn: (v: RailLabels) => void): (() => void) => { railListeners.add(fn); return () => { railListeners.delete(fn); }; };
export const setRailLabels = (v: RailLabels): void => {
  const next = parseRailLabels(v);
  if (next === railLabelsMemo) { void saveRailLabels(next); return; }
  railLabelsMemo = next;
  railListeners.forEach(fn => fn(next));
  void saveRailLabels(next);
};

/** null = never saved (use LIST_PANE_DEFAULT_WIDTH). */
export const loadListPaneWidth = async (): Promise<number | null> => parseStoredListWidth(await readKey(LIST_WIDTH_KEY));
export const saveListPaneWidth = (width: number): Promise<void> =>
  parseStoredListWidth(String(width)) === null ? Promise.resolve() : writeKey(LIST_WIDTH_KEY, String(Math.round(width)));

/** Per-orientation two-pane width + collapsed state (v2; falls back to legacy single width). */
export const loadTwoPanePrefs = async (): Promise<TwoPanePrefsByBucket> => {
  const [raw, legacy] = await Promise.all([readKey(TWO_PANE_PREFS_KEY), readKey(LIST_WIDTH_KEY)]);
  return parseStoredTwoPanePrefs(raw, legacy);
};
export const saveTwoPanePrefs = (prefs: TwoPanePrefsByBucket): Promise<void> =>
  writeKey(TWO_PANE_PREFS_KEY, JSON.stringify(prefs));

export const loadCollapsedGroups = async (): Promise<string[]> => {
  const saved = parseCollapsed(await readKey(COLLAPSED_KEY));
  return applyPeopleDefaultFolded(saved, await readKey(PEOPLE_DEFAULT_FOLDED_KEY));
};
export const saveCollapsedGroups = (titles: readonly string[]): Promise<void> =>
  writeKeys({ [COLLAPSED_KEY]: JSON.stringify(parseCollapsed([...titles])), [PEOPLE_DEFAULT_FOLDED_KEY]: '1' });

// 「全部 / 未读」(conversation-tab.ts),每台设备各记各的。
// 手机上打开会话会卸载列表,回来时重新挂载:内存里留一份上次的值,重新挂载那一帧就用它,
// 不先画「全部」再跳成「未读」。null = 本进程还没读过存储。
let tabMemo: ConversationTab | null = null;
export const peekConversationTab = (): ConversationTab | null => {
  if (tabMemo) return tabMemo;
  // web(Tauri 桌面 / web 导出)的 localStorage 是同步的:首次挂载那一帧就能拿到,不闪。
  const ls = webStorage();
  if (!ls) return null;
  try { tabMemo = parseConversationTab(ls.getItem(CONVERSATION_TAB_KEY)); } catch { return null; }
  return tabMemo;
};
export const loadConversationTab = async (): Promise<ConversationTab> => {
  if (tabMemo) return tabMemo;
  tabMemo = parseConversationTab(await readKey(CONVERSATION_TAB_KEY));
  return tabMemo;
};
export const saveConversationTab = (tab: ConversationTab): Promise<void> => {
  tabMemo = tab;
  return writeKey(CONVERSATION_TAB_KEY, tab);
};
