// Which top-level layout the app renders: the Tauri desktop workspace, the
// Android wide two-pane (foldables unfolded / tablets), or the phone stack.
//
// Pure on purpose: App.tsx feeds it Platform.OS / the Tauri global / the UA /
// useWindowDimensions().width and renders whatever it returns, so the
// decision (and the promise that desktop and phone are unchanged) is testable
// without React. See wide-layout.test.ts.

/**
 * Android switches to list + detail at this window width (dp).
 *
 * Why 700 and not Material's 600 / 840:
 * - Folded cover screens are phones: MIX Fold cover 1080 px wide @ ~2.75 ≈ 390–420 dp.
 *   Portrait phones top out around 480 dp. → stays well below 700.
 * - 0.2.100: app.json `orientation` is "default" (was "portrait"). A portrait lock made
 *   Android letterbox the app on an unfolded foldable held landscape — a phone-shaped
 *   column between blurred bars — so this branch never saw the wide width. A phone
 *   rotated to landscape (~800–930 dp × ~360–410 dp) now also splits; checked usable
 *   in the web-export harness at 844×390 (list 320 + chat 524).
 * - Unfolded MIX Fold-class inner screens (≈2200–2480 px at ~420–440 dpi,
 *   density ≈ 2.6–2.75) report ≈ 800–950 dp, and Galaxy Z Fold inner ≈ 840–900 dp.
 *   → comfortably above 700, even with a little system-bar/letterbox margin.
 * - 7–8" tablets in portrait are 600–650 dp: one 320 dp list leaves < 330 dp for the
 *   conversation, which truncates the chat header actions — so they keep the phone
 *   stack. 10–11" tablets portrait (≈ 800 dp) and every tablet in landscape
 *   (≥ 960 dp) split.
 * - At exactly 700 the split is 320 list + 380 detail: both panes are still at least
 *   phone-width (~360–412 dp), which is what the phone screens are laid out for.
 */
export const ANDROID_TWO_PANE_MIN_WIDTH = 700;

/**
 * iPad switches to list + detail at this window width (pt) — and only when the window is
 * landscape (width > height).
 *
 * Why not reuse Android's 700:
 * - The owner asked for portrait to stay exactly as it is (the phone stack) and landscape to
 *   split. iPad portrait widths are 744 (mini) / 768–834 (10–11") / 1024 (12.9"/13"), so a
 *   width threshold alone cannot do that — 12.9" portrait is as wide as 11" landscape. Hence
 *   the orientation check.
 * - Landscape full-screen widths: 1024 (9.7"), 1080 (10.2"), 1133 (mini 6), 1180 (10.9" Air),
 *   1194/1210 (11" Pro), 1366 (12.9"/13"); every one is ≥ 1024. Split View / Slide Over / Stage Manager windows
 *   narrower than that stay on the phone stack, which is what they were before.
 * - iPhones never take this branch (Platform.isPad is false), so an iPhone held landscape
 *   (≈ 844–932 pt) keeps the phone stack it has today.
 */
export const IPAD_TWO_PANE_MIN_WIDTH = 1024;

/** Existing Tauri desktop threshold (was inline in App.tsx as `width >= 860`). */
export const TAURI_DESKTOP_MIN_WIDTH = 860;

export type AppLayout = 'desktop' | 'twoPane' | 'phone';

export interface LayoutInput {
  /** Platform.OS */
  os: string;
  /** `!!globalThis.__TAURI_INTERNALS__` */
  tauri: boolean;
  /** navigator.userAgent on web ('' on native). */
  userAgent?: string;
  /** useWindowDimensions().width, in dp. */
  width: number;
  /** useWindowDimensions().height, in dp. Only the iPad branch reads it (landscape check). */
  height?: number;
  /** iOS `Platform.isPad` (false/omitted everywhere else). */
  isPad?: boolean;
}

/**
 * Android native, or the web build running in an Android browser. A Tauri
 * desktop webview never carries an Android UA, so this never claims a desktop
 * window; it lets the web export on an Android tablet (and the Playwright
 * harness that emulates one) take the same branch as the native build.
 */
export const isAndroidLike = (os: string, userAgent = ''): boolean =>
  os === 'android' || (os === 'web' && /\bAndroid\b/i.test(userAgent));

/**
 * HarmonyOS ArkWeb shell or OpenHarmony/HarmonyOS mobile browser.
 * Portrait wide candybar phones (e.g. 16:9.5 Pura X View ≈ 440 vp) keep the phone stack;
 * rotating to landscape (≥ 700 vp) or opening on a HarmonyOS foldable/tablet splits two-pane.
 */
export const isHarmonyLike = (os: string, userAgent = ''): boolean =>
  os === 'web' && /\b(OpenHarmony|HarmonyOS|ANetHarmony)\b/i.test(userAgent);

/**
 * iPad native (`Platform.isPad`), or the web build with an iPad UA. The UA half exists for the
 * web-export harness (Playwright's iPad descriptors send `iPad`); real iPadOS Safari sends a
 * Mac UA and stays on the web phone layout as before.
 */
export const isIPadLike = (os: string, isPad = false, userAgent = ''): boolean =>
  (os === 'ios' && isPad) || (os === 'web' && /\biPad\b/.test(userAgent));

export function chooseAppLayout({ os, tauri, userAgent = '', width, height, isPad = false }: LayoutInput): AppLayout {
  if (isAndroidLike(os, userAgent) || isHarmonyLike(os, userAgent)) return width >= ANDROID_TWO_PANE_MIN_WIDTH ? 'twoPane' : 'phone';
  // iPad: landscape full-screen splits, portrait keeps the phone stack. Rotation changes
  // useWindowDimensions, so App.tsx re-runs this and the layout follows the device.
  if (isIPadLike(os, isPad, userAgent)) {
    const landscape = typeof height === 'number' && width > height;
    return landscape && width >= IPAD_TWO_PANE_MIN_WIDTH ? 'twoPane' : 'phone';
  }
  // Unchanged from before this module existed: `tauriDesktop && width >= 860`.
  if (os === 'web' && tauri && width >= TAURI_DESKTOP_MIN_WIDTH) return 'desktop';
  return 'phone';
}

// ── list pane width (0.2.106: fixed default + draggable divider) ──
//
// 0.2.98–0.2.105 sized the list as 38% of the area beside the rail, clamped 320–400. On an
// unfolded foldable held landscape that is the 400 dp end — Vincent on 0.2.104:
// 「左边这个 agent 的列表是不是占的区间也太大了」. A conversation list does not get more
// useful as the window grows (WeChat / Telegram keep it fixed), so it is now a fixed
// 320 dp that the user can drag between 260 and 420; the chat takes the rest.

/** Default list pane width (dp) before the user drags the divider. */
export const LIST_PANE_DEFAULT_WIDTH = 320;
/** Narrowest expanded list: compact avatar + name strip (hides search box & long preview). */
export const LIST_PANE_MIN_WIDTH = 180;
/** Below or equal to this width (dp), AgentsScreen switches to compact narrow rows (avatar + name). */
export const LIST_PANE_COMPACT_MAX_WIDTH = 210;
/** Dragging left past this threshold (dp) snaps the list pane collapsed to 0 dp. */
export const LIST_PANE_COLLAPSE_THRESHOLD = 140;
/** Swiping right from the collapsed left edge by at least this distance (dp) snaps the list back open. */
export const LIST_PANE_EDGE_EXPAND_THRESHOLD = 48;
export const LIST_PANE_MAX_WIDTH = 420;
/** The chat never gets narrower than this because of the list (a phone-width column). */
export const CHAT_PANE_MIN_WIDTH = 320;

/** True when an expanded two-pane list is narrowed into its compact avatar + name mode. */
export const isCompactListPaneWidth = (width: number): boolean =>
  Number.isFinite(width) && width > 0 && width <= LIST_PANE_COMPACT_MAX_WIDTH;

/**
 * Left (list) pane width for an area `areaWidth` dp wide (the width beside the rail).
 * `preferred` is the user's dragged expanded width (or the default). Always within
 * [LIST_PANE_MIN_WIDTH, LIST_PANE_MAX_WIDTH]; below that, also leaves the chat at least
 * CHAT_PANE_MIN_WIDTH — except that the list never drops under its own minimum.
 */
export function twoPaneListWidth(areaWidth: number, preferred: number = LIST_PANE_DEFAULT_WIDTH): number {
  const want = Number.isFinite(preferred) && preferred > 0 ? preferred : LIST_PANE_DEFAULT_WIDTH;
  const roomy = Number.isFinite(areaWidth) ? areaWidth - CHAT_PANE_MIN_WIDTH : LIST_PANE_MAX_WIDTH;
  const hi = Math.max(LIST_PANE_MIN_WIDTH, Math.min(LIST_PANE_MAX_WIDTH, roomy));
  return Math.round(Math.max(LIST_PANE_MIN_WIDTH, Math.min(hi, want)));
}

/** Divider drag without collapse: finger moved `dx` dp since the press (right = wider list). */
export function listWidthFromDrag(startWidth: number, dx: number, areaWidth: number): number {
  // Floor at the minimum *before* the clamp: a drag far past the left edge gives a negative
  // raw width, which twoPaneListWidth would read as "no preference" and snap back to 320.
  return twoPaneListWidth(areaWidth, Math.max(LIST_PANE_MIN_WIDTH, startWidth + (Number.isFinite(dx) ? dx : 0)));
}

export interface TwoPaneDragOutcome {
  /** Committed / previewed list width (0 = collapsed). */
  width: number;
  /** True while dragging an expanded pane past the left snap-to-collapse threshold. */
  snapCollapse: boolean;
  /** True while dragging a collapsed pane right past the edge-expand threshold. */
  willExpand: boolean;
}

/**
 * Full divider drag resolution with snap-to-collapse (< 140 dp → 0 dp) and left-edge expand
 * (swiping right ≥ 48 dp from collapsed restores the saved expanded width or dragged width).
 */
export function dragTwoPaneOutcome(
  startWidth: number,
  restoreWidth: number,
  dx: number,
  areaWidth: number,
): TwoPaneDragOutcome {
  const delta = Number.isFinite(dx) ? dx : 0;
  if (startWidth <= 0) {
    if (delta < LIST_PANE_EDGE_EXPAND_THRESHOLD) {
      return { width: 0, snapCollapse: false, willExpand: false };
    }
    const target = Math.max(twoPaneListWidth(areaWidth, restoreWidth), delta);
    return { width: twoPaneListWidth(areaWidth, target), snapCollapse: false, willExpand: true };
  }
  const raw = startWidth + delta;
  if (raw < LIST_PANE_COLLAPSE_THRESHOLD) {
    return { width: 0, snapCollapse: true, willExpand: false };
  }
  return {
    width: twoPaneListWidth(areaWidth, Math.max(LIST_PANE_MIN_WIDTH, raw)),
    snapCollapse: false,
    willExpand: false,
  };
}

/** A persisted width: anything that is not a positive finite number reads as "never saved". */
export function parseStoredListWidth(raw: string | null | undefined): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(Math.max(LIST_PANE_MIN_WIDTH, Math.min(LIST_PANE_MAX_WIDTH, n)));
}

/** Orientation bucket so unfolded portrait / landscape remember width + collapsed state independently. */
export type TwoPaneOrientationBucket = 'landscape' | 'portrait';

export function twoPaneOrientationBucket(width: number, height: number): TwoPaneOrientationBucket {
  return Number.isFinite(width) && Number.isFinite(height) && width > height ? 'landscape' : 'portrait';
}

export interface TwoPaneBucketPref {
  /** Last expanded width (always within [LIST_PANE_MIN_WIDTH, LIST_PANE_MAX_WIDTH]). */
  width: number;
  /** Whether the user collapsed the list pane to 0 dp in this orientation. */
  collapsed: boolean;
}

export type TwoPanePrefsByBucket = Partial<Record<TwoPaneOrientationBucket, TwoPaneBucketPref>>;

function parseBucketPref(raw: unknown): TwoPaneBucketPref | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { width?: unknown; collapsed?: unknown };
  const w = typeof obj.width === 'number' ? parseStoredListWidth(String(obj.width)) : null;
  const collapsed = obj.collapsed === true;
  if (w === null && !collapsed) return null;
  return { width: w ?? LIST_PANE_DEFAULT_WIDTH, collapsed };
}

/**
 * Parse orientation-scoped two-pane preferences (JSON). Falls back to legacy single width
 * (`agent_list_pane_width_v1`) when no v2 record has been stored yet.
 */
export function parseStoredTwoPanePrefs(
  raw: string | null | undefined,
  legacyWidthRaw?: string | null | undefined,
): TwoPanePrefsByBucket {
  const out: TwoPanePrefsByBucket = {};
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const land = parseBucketPref((parsed as any).landscape);
        const port = parseBucketPref((parsed as any).portrait);
        if (land) out.landscape = land;
        if (port) out.portrait = port;
        if (land || port) return out;
      }
    } catch { /* fall through to legacy */ }
  }
  const legacy = parseStoredListWidth(legacyWidthRaw);
  if (legacy !== null) {
    out.landscape = { width: legacy, collapsed: false };
    out.portrait = { width: legacy, collapsed: false };
  }
  return out;
}

export function resolveTwoPanePref(
  prefs: TwoPanePrefsByBucket,
  bucket: TwoPaneOrientationBucket,
): TwoPaneBucketPref {
  const hit = prefs[bucket];
  if (hit) return { width: parseStoredListWidth(String(hit.width)) ?? LIST_PANE_DEFAULT_WIDTH, collapsed: hit.collapsed === true };
  return { width: LIST_PANE_DEFAULT_WIDTH, collapsed: false };
}

export function withUpdatedTwoPanePref(
  prefs: TwoPanePrefsByBucket,
  bucket: TwoPaneOrientationBucket,
  next: Partial<TwoPaneBucketPref>,
): TwoPanePrefsByBucket {
  const cur = resolveTwoPanePref(prefs, bucket);
  const width = next.width !== undefined ? (parseStoredListWidth(String(next.width)) ?? cur.width) : cur.width;
  const collapsed = next.collapsed !== undefined ? next.collapsed === true : cur.collapsed;
  return { ...prefs, [bucket]: { width, collapsed } };
}

// ── selected-item mapping between the phone stack and the two panes ──
//
// The app keeps ONE navigation value (App.tsx `Screen`) for both layouts, so a
// fold/unfold never has to translate navigation — it only re-reads it. These two
// functions are that reading, and each is the other's inverse on the screens that
// split (tested both ways).

export type DetailKind = 'chat' | 'dm' | 'group' | 'nodeDetail' | 'nodeInfo';
export interface PaneSelection {
  /** Highlighted row in the left list (undefined = nothing selected). */
  selectedAlias?: string;
  /** What the right pane shows; null = empty placeholder. */
  detail: DetailKind | null;
}

type ScreenLike = { name: string; alias?: string };

const DETAIL_KINDS: readonly string[] = ['chat', 'dm', 'group', 'nodeDetail', 'nodeInfo'];

/**
 * Screens that render as list + detail in the two-pane layout. Every other screen
 * (tasks, 定时, 服务器, 设置, logs, picker, wizard, taskDetail…) renders full width,
 * exactly as on the phone.
 */
export const splitsInTwoPane = (screen: ScreenLike): boolean =>
  screen.name === 'agents' || (DETAIL_KINDS.includes(screen.name) && typeof screen.alias === 'string');

/** Stack screen → pane selection. Returns null for screens that do not split. */
export function paneSelectionFor(screen: ScreenLike): PaneSelection | null {
  if (!splitsInTwoPane(screen)) return null;
  if (screen.name === 'agents') return { detail: null };
  return { selectedAlias: screen.alias, detail: screen.name as DetailKind };
}

/** Pane selection → the stack screen a phone shows for it. */
export function screenForPaneSelection(sel: PaneSelection): { name: 'agents' } | { name: DetailKind; alias: string } {
  if (!sel.detail || !sel.selectedAlias) return { name: 'agents' };
  return { name: sel.detail, alias: sel.selectedAlias };
}
