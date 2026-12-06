// 节点页「运行日志」(只读)—— 节点自己的 agent-node 运行日志末尾。
//
// 桌面端自动核验同机（Rust 单一命令 read_node_log，零路径入参 + 双重核验 + 尾部按块分页 + OS 原生监听）；
// 非同机或非桌面端静默回退现有门铃链路（tailNodeLogs → waitForRulesFileResult），界面不暴露内部通道词。
// 面板再次打开先呈现上次缓存的尾部（<100ms），后台静默刷新。
//
// 平台(Owner 2026-09-27「Windows / Mac 跟安卓版肯定是不一样的」):
//   桌面(pointer)—— 鼠标键盘:日志文字可拖选,Ctrl/⌘+F 聚焦搜索框,悬停高亮,导出 = 另存为 .log;
//   手机 —— 手指:筛选标签 ≥ 36 高,没有悬停才出现的东西,导出 = 系统分享。

import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, ScrollView, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';

import { tailNodeLogs, waitForRulesFileResult, type HubConfig, type RulesTarget, type Session } from './api';
import { chooseSavePath, displayDownloadPath, isTauriDesktop, saveToDownloads } from './desktop-download';
import { harmonySaveBytes, hasHarmonySaveBytesBridge } from './harmony-bridge';
import InfoTip from './InfoTip';
import {
  LOG_LEVEL_CHIPS, LOGS_FOLLOW_MS, LOGS_SEARCH_DEBOUNCE_MS, conciseLogText, displayLines, lineTone, logsEmptyMessage, logsEnqueueError, logsExportName, logsQuery,
  logsStatusMessage, logsSupport, logsTarget, logsText, mergeFollow, mergeOlder, moreLinesCount, nextSinceTs, parseLogsTail,
  type LogLevelFilter, type LogLine, type LogsTail,
} from './node-logs';
import {
  LOCAL_LOGS_INITIAL_LINES, LOCAL_LOGS_KEEP_MAX, LOCAL_LOGS_PAGE_LINES, canUseLocalNodeLogs, peekCachedLogTail,
  prependOlderLocalLines, readNodeLogDirect, rememberCachedLogTail, watchLocalNodeLogs,
  type NodeLogSourceMode,
} from './local-node-logs';
import { isTerminal, nextPollDelayMs } from './node-rules';
import { isFindShortcut } from './rules-find';
import { isMacKeyboard } from './shortcuts-store';
import { colors, radius, spacing, type } from './theme';

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace';
const WEB = Platform.OS === 'web';
const INFO = '这个节点 agent-node 进程自己写的运行日志(只读,最新的在最上面;先读尾部,往下翻到底点「加载更早的」再要)。「详细」打开显示每行原文和调试行。令牌、Bearer / Authorization、带 TOKEN / KEY / SECRET / PASSWORD 的配置值在离开磁盘前就被遮住了。';

export type NodeLogsSectionProps = {
  cfg: HubConfig; alias?: string; node?: RulesTarget | null;
  nodeId?: string | null;
  session: Session;
  /** 鼠标 + 键盘的界面(pointer-ui.ts pointerUi);false = 手指。 */
  pointer: boolean;
  /** 通知外层标题栏当前走的是「本机直连」还是「经 Hub」（#5994）。 */
  onSourceChange?: (source: NodeLogSourceMode | null) => void;
};

export function NodeLogsSection({ cfg, alias, node, nodeId, session, pointer, onSourceChange }: NodeLogsSectionProps) {
  const s = { ...session, alias: session.alias || alias || '' };
  const support = logsSupport(s);
  const target = support.kind === 'capable' ? logsTarget({ node: node ?? null, session: s }) : null;
  const resolvedNodeId = (nodeId ?? node?.node_id ?? session.node_id ?? '').trim() || null;
  const desktopDirectCapable = canUseLocalNodeLogs() && !!resolvedNodeId;

  useEffect(() => {
    if (!desktopDirectCapable && (support.kind !== 'capable' || !target)) {
      onSourceChange?.(null);
    }
  }, [desktopDirectCapable, support.kind, target, onSourceChange]);

  if (!desktopDirectCapable && (support.kind !== 'capable' || !target)) {
    return (
      <Card testID="node-logs-unsupported">
        <Text style={{ color: colors.failed, fontSize: type.small, lineHeight: 18 }}>{support.kind === 'unsupported' ? support.message : '找不到可以发请求的节点'}</Text>
      </Card>
    );
  }
  return (
    <LogsViewer
      cfg={cfg}
      target={target}
      alias={s.alias}
      pointer={pointer}
      session={session}
      resolvedNodeId={resolvedNodeId}
      unsupportedMessage={support.kind === 'unsupported' ? support.message : '找不到可以发请求的节点'}
      onSourceChange={onSourceChange}
    />
  );
}

type Phase = 'loading' | 'ready' | 'error' | 'unsupported';

// 「详细」开关:同一次打开 App 里记住(关掉面板再开不用重选);简洁是默认。
let detailedPref = false;
type Fetched = { ok: true; tail: LogsTail } | { ok: false; message: string };

/** 页面在不在前台(原生:AppState;web / 桌面:document.visibilityState)。 */
function useForeground(): boolean {
  const [fg, setFg] = useState(true);
  useEffect(() => {
    const sub = AppState.addEventListener('change', st => setFg(st === 'active'));
    const doc = (globalThis as any).document;
    const onVis = () => setFg(doc?.visibilityState !== 'hidden');
    doc?.addEventListener?.('visibilitychange', onVis);
    return () => { sub.remove(); doc?.removeEventListener?.('visibilitychange', onVis); };
  }, []);
  return fg;
}

function LogsViewer({
  cfg: cfgProp,
  target: targetProp,
  alias,
  pointer,
  session,
  resolvedNodeId,
  unsupportedMessage,
  onSourceChange,
}: {
  cfg: HubConfig;
  target: RulesTarget | null;
  alias: string;
  pointer: boolean;
  session: Session;
  resolvedNodeId: string | null;
  unsupportedMessage: string;
  onSourceChange?: (source: NodeLogSourceMode | null) => void;
}) {
  // 节点页每 10 秒轮询一次,父组件每次都给出新的 target / cfg 对象。按内容固定下来 —— 否则 fetchTail 换身份,
  // 整页重读每 10 秒触发一次,跟随关掉了日志照样在刷(measure.mjs「stops when off」量出来的)。
  const targetKey = `${targetProp?.node_id ?? ''}|${targetProp?.alias ?? ''}`;
  const cfgKey = `${cfgProp.profileId ?? ''}|${cfgProp.serverUrl}|${cfgProp.token}|${cfgProp.networkId ?? ''}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const target = useMemo(() => targetProp, [targetKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const cfg = useMemo(() => cfgProp, [cfgKey]);
  const [level, setLevel] = useState<LogLevelFilter>('all');
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const cacheKey = `${cfgKey}|${resolvedNodeId ?? targetKey}|${alias}|${level}|${applied}`;
  const initialCached = useMemo(() => peekCachedLogTail(cacheKey), [cacheKey]);

  const [source, setSource] = useState<NodeLogSourceMode>(() => initialCached?.source ?? 'remote');
  const [follow, setFollow] = useState(false);
  const [detailed, setDetailedState] = useState(detailedPref);
  const setDetailed = (v: boolean) => { detailedPref = v; setDetailedState(v); };
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [phase, setPhase] = useState<Phase>(() => (initialCached ? 'ready' : 'loading'));
  const [message, setMessage] = useState('');
  const [lines, setLines] = useState<LogLine[]>(() => initialCached?.lines ?? []);
  const [meta, setMeta] = useState<{ files: number; truncated: boolean; matched: number; nodeNow: number | null; hasMore: boolean; nextCursor: number | null }>(() => (
    initialCached
      ? {
          files: initialCached.files,
          truncated: initialCached.truncated,
          matched: initialCached.matched,
          nodeNow: initialCached.nodeNow,
          hasMore: initialCached.hasMore,
          nextCursor: initialCached.nextCursor,
        }
      : { files: 0, truncated: false, matched: 0, nodeNow: null, hasMore: false, nextCursor: null }
  ));
  const [notice, setNotice] = useState('');
  const foreground = useForeground();
  const cancelled = useRef(false);
  const seq = useRef(0);
  const busy = useRef(false);
  const linesRef = useRef<LogLine[]>([]);
  linesRef.current = lines;
  const metaRef = useRef(meta);
  metaRef.current = meta;
  const sourceRef = useRef<NodeLogSourceMode>(source);
  sourceRef.current = source;
  const onSourceChangeRef = useRef(onSourceChange);
  onSourceChangeRef.current = onSourceChange;
  useEffect(() => {
    if (phase === 'ready' || phase === 'error' || initialCached) {
      onSourceChangeRef.current?.(source);
    }
  }, [phase, source, initialCached]);
  useEffect(() => () => { onSourceChangeRef.current?.(null); }, []);
  const searchRef = useRef<any>(null);
  const scrollRef = useRef<any>(null);
  useEffect(() => () => { cancelled.current = true; }, []);
  // 失败文案要用节点上报的版本;放 ref 里,别让 session 每轮轮询换对象就重建 fetchTail(会触发整页重读)。
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // 一次远程请求:发 → 等终态 → 解析。节点上一条还没答完(单飞)就先等它结束再发自己的。
  const fetchRemoteTail = useCallback(async (query: ReturnType<typeof logsQuery>): Promise<Fetched | null> => {
    if (!target) return { ok: false, message: unsupportedMessage };
    for (let attempt = 0; attempt < 2; attempt++) {
      let enq = await tailNodeLogs(cfg, target, query);
      if (cancelled.current) return null;
      if (!enq.ok && enq.existing_request_id) {
        await waitForRulesFileResult(cfg, enq.existing_request_id, { nextDelayMs: nextPollDelayMs, isTerminal, isCancelled: () => cancelled.current });
        if (cancelled.current) return null;
        enq = await tailNodeLogs(cfg, target, query);
      }
      if (!enq.ok) return { ok: false, message: enq.unsupported ? enq.error : logsEnqueueError(enq.code ?? enq.error) };
      const res = await waitForRulesFileResult(cfg, enq.request_id, { nextDelayMs: nextPollDelayMs, isTerminal, isCancelled: () => cancelled.current });
      if (cancelled.current) return null;
      if (!res.ok) return { ok: false, message: res.error };
      if (res.status !== 'done') return { ok: false, message: logsStatusMessage(res.status, res.error, sessionRef.current) };
      // 读后即删:同一个结果被读过(比如重复挂载)就再要一次,不给人看「内容已过期」。
      if (res.content_purged || typeof res.content !== 'string') continue;
      const tail = parseLogsTail(res.content);
      return tail ? { ok: true, tail } : { ok: false, message: '节点返回的日志无法解析' };
    }
    return { ok: false, message: '日志内容已被读取过，请点「刷新」' };
  }, [cfg, target, unsupportedMessage]);

  // 整页重读:先看缓存（秒开），同时桌面端自动探测同机直连，未命中静默回退远程。
  const reload = useCallback(async (opts?: { forceSpinner?: boolean }) => {
    const my = ++seq.current;
    busy.current = true;
    const cached = !opts?.forceSpinner ? peekCachedLogTail(cacheKey) : null;
    if (cached) {
      setSource(cached.source);
      setLines(cached.lines);
      setMeta({
        files: cached.files,
        truncated: cached.truncated,
        matched: cached.matched,
        nodeNow: cached.nodeNow,
        hasMore: cached.hasMore,
        nextCursor: cached.nextCursor,
      });
      setPhase('ready');
      setMessage('');
    } else {
      setPhase('loading');
      setMessage('');
    }

    // 1. 桌面端自动尝试单一专用命令 read_node_log（前端不传路径，Rust 按 node_id 推导并双重核验）。
    if (canUseLocalNodeLogs() && resolvedNodeId) {
      const direct = await readNodeLogDirect({
        nodeId: resolvedNodeId,
        cfg,
        lines: LOCAL_LOGS_INITIAL_LINES,
        cursor: null,
        level,
        grep: applied,
      });
      if (my !== seq.current) return;
      if (direct.ok && direct.page.matched) {
        busy.current = false;
        const nextMeta = {
          files: direct.page.tail.files.length,
          truncated: direct.page.tail.truncated,
          matched: direct.page.tail.matched,
          nodeNow: direct.page.tail.now_ts,
          hasMore: direct.page.hasMore,
          nextCursor: direct.page.nextCursor,
        };
        setSource('local');
        setLines(direct.page.tail.lines);
        setMeta(nextMeta);
        setPhase('ready');
        setMessage('');
        rememberCachedLogTail(cacheKey, { source: 'local', lines: direct.page.tail.lines, ...nextMeta });
        return;
      }
    }

    // 2. 非同机或非桌面端：静默回退现有远程链路。
    if (!target) {
      busy.current = false;
      setSource('remote');
      setPhase('unsupported');
      setMessage(unsupportedMessage);
      return;
    }

    const r = await fetchRemoteTail(logsQuery({ level, search: applied }));
    if (my !== seq.current) return;
    busy.current = false;
    if (!r) return;
    if (!r.ok) { setSource('remote'); setPhase('error'); setMessage(r.message); return; }
    const nextMeta = {
      files: r.tail.files.length,
      truncated: r.tail.truncated,
      matched: r.tail.matched,
      nodeNow: r.tail.now_ts,
      hasMore: false,
      nextCursor: null,
    };
    setSource('remote');
    setLines(r.tail.lines);
    setMeta(nextMeta);
    setPhase('ready');
    setMessage('');
    rememberCachedLogTail(cacheKey, { source: 'remote', lines: r.tail.lines, ...nextMeta });
  }, [cacheKey, cfg, resolvedNodeId, level, applied, target, unsupportedMessage, fetchRemoteTail]);
  useEffect(() => { void reload(); }, [reload]);

  // 搜索框停手 400ms 再发(每个字母一个节点请求太吵)。
  useEffect(() => {
    if (search === applied) return;
    const t = setTimeout(() => setApplied(search), LOGS_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search, applied]);

  // 实时跟随（远程模式）:打开、页面在前台、首轮已读完时,每 5 秒要一次 since_ts 之后的行;关掉 / 切走 / 卸载就停。
  useEffect(() => {
    if (!follow || !foreground || phase !== 'ready') return;
    if (source !== 'remote') return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (stop || cancelled.current) return;
      if (!busy.current) {
        busy.current = true;
        const my = seq.current;
        const since = nextSinceTs(linesRef.current, metaRef.current.nodeNow);
        const r = await fetchRemoteTail(logsQuery({ level, search: applied, sinceTs: since }));
        busy.current = false;
        if (stop || my !== seq.current || !r) return;
        if (r.ok) {
          setLines(prev => mergeFollow(prev, r.tail.lines));
          setMeta(m => ({ ...m, files: r.tail.files.length, nodeNow: r.tail.now_ts ?? m.nodeNow }));
          setMessage('');
        } else setMessage(r.message);
      }
      if (!stop) timer = setTimeout(tick, LOGS_FOLLOW_MS);
    };
    timer = setTimeout(tick, LOGS_FOLLOW_MS);
    return () => { stop = true; if (timer) clearTimeout(timer); };
  }, [follow, foreground, phase, source, fetchRemoteTail, level, applied]);

  // 实时跟随（同机直连）:OS 原生文件监听零轮询按字节偏移增量推送;关掉 / 切走 / 卸载立即释放 watcher。
  useEffect(() => {
    if (!follow || !foreground || phase !== 'ready' || source !== 'local' || !resolvedNodeId) return;
    const stopWatch = watchLocalNodeLogs({
      nodeId: resolvedNodeId,
      cfg,
      level,
      grep: applied,
      onLines: (incoming, files, nowTs) => {
        if (cancelled.current) return;
        setLines(prev => {
          const merged = mergeFollow(prev, incoming, LOCAL_LOGS_KEEP_MAX);
          rememberCachedLogTail(cacheKey, {
            source: 'local',
            lines: merged,
            files: files.length || metaRef.current.files,
            truncated: metaRef.current.truncated,
            matched: metaRef.current.matched + incoming.length,
            nodeNow: nowTs ?? metaRef.current.nodeNow,
            hasMore: metaRef.current.hasMore,
            nextCursor: metaRef.current.nextCursor,
          });
          return merged;
        });
        setMeta(m => ({
          ...m,
          files: files.length || m.files,
          matched: m.matched + incoming.length,
          nodeNow: nowTs ?? m.nodeNow,
        }));
        setMessage('');
      },
      onError: err => {
        if (!cancelled.current) setMessage(err);
      },
    });
    return () => stopWatch();
  }, [follow, foreground, phase, source, resolvedNodeId, cfg, level, applied, cacheKey]);

  // 加载更早的:同机直连按字节游标 cursor 分页前翻（不读全文件）;远程走既有调大 lines 逻辑。
  const more = source === 'local'
    ? (meta.hasMore && meta.nextCursor !== null ? LOCAL_LOGS_PAGE_LINES : null)
    : moreLinesCount(lines.length, meta.matched);

  const loadOlder = useCallback(async () => {
    if (busy.current) return;
    if (sourceRef.current === 'local') {
      const cursor = metaRef.current.nextCursor;
      if (!resolvedNodeId || !metaRef.current.hasMore || cursor === null) return;
      busy.current = true;
      setLoadingOlder(true);
      const my = seq.current;
      const r = await readNodeLogDirect({
        nodeId: resolvedNodeId,
        cfg,
        lines: LOCAL_LOGS_PAGE_LINES,
        cursor,
        level,
        grep: applied,
      });
      busy.current = false;
      setLoadingOlder(false);
      if (my !== seq.current) return;
      if (!r.ok) { setMessage(r.message); return; }
      if (!r.page.matched) return;
      const nextLines = prependOlderLocalLines(linesRef.current, r.page.tail.lines);
      const nextMeta = {
        files: r.page.tail.files.length || metaRef.current.files,
        truncated: r.page.tail.truncated,
        matched: Math.max(metaRef.current.matched, nextLines.length),
        nodeNow: r.page.tail.now_ts ?? metaRef.current.nodeNow,
        hasMore: r.page.hasMore,
        nextCursor: r.page.nextCursor,
      };
      setLines(nextLines);
      setMeta(nextMeta);
      setMessage('');
      rememberCachedLogTail(cacheKey, { source: 'local', lines: nextLines, ...nextMeta });
      return;
    }

    const n = moreLinesCount(linesRef.current.length, metaRef.current.matched);
    if (!n) return;
    busy.current = true;
    setLoadingOlder(true);
    const my = seq.current;
    const r = await fetchRemoteTail(logsQuery({ level, search: applied, lines: n }));
    busy.current = false;
    setLoadingOlder(false);
    if (my !== seq.current || !r) return;
    if (!r.ok) { setMessage(r.message); return; }
    setLines(prev => mergeOlder(prev, r.tail.lines));
    setMeta(m => ({ ...m, matched: r.tail.matched, truncated: r.tail.truncated, nodeNow: r.tail.now_ts ?? m.nodeNow }));
    setMessage('');
  }, [resolvedNodeId, cfg, level, applied, cacheKey, fetchRemoteTail]);

  const shown = useMemo(() => displayLines(lines, detailed), [lines, detailed]);

  // 桌面:Ctrl/⌘+F 聚焦搜索框(只在这个分区挂着时监听)。手机没有键盘快捷键。
  useEffect(() => {
    if (!pointer || !WEB) return;
    const doc = (globalThis as any).document;
    if (!doc?.addEventListener) return;
    const mac = isMacKeyboard();
    const onKey = (e: any) => {
      if (!isFindShortcut(e, mac)) return;
      e.preventDefault?.();
      searchRef.current?.focus?.();
      searchRef.current?.select?.();
    };
    doc.addEventListener('keydown', onKey);
    return () => doc.removeEventListener('keydown', onKey);
  }, [pointer]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 2500);
    return () => clearTimeout(t);
  }, [notice]);

  const copy = async () => {
    const text = logsText(lines);
    if (!text) return;
    try { await Clipboard.setStringAsync(text); }
    catch {
      try { await (globalThis as any).navigator?.clipboard?.writeText?.(text); } catch { setNotice('复制失败'); return; }
    }
    setNotice(`已复制 ${lines.length} 行`);
  };

  const exportLog = async () => {
    const text = logsText(lines);
    if (!text) return;
    const name = logsExportName(alias);
    try {
      if (isTauriDesktop()) {
        const path = await chooseSavePath(name);
        if (!path) return;
        const saved = await saveToDownloads(name, new TextEncoder().encode(text), path);
        setNotice(`已导出到 ${displayDownloadPath(saved)}`);
      } else if (hasHarmonySaveBytesBridge()) {
        const saved = await harmonySaveBytes({ bytes: new TextEncoder().encode(text), fileName: name, mimeType: 'text/plain' });
        if (saved) setNotice(`已导出到 ${displayDownloadPath(saved)}`);
      } else if (WEB) {
        const doc = (globalThis as any).document;
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = doc.createElement('a');
        a.href = url; a.download = name;
        doc.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setNotice(`已下载 ${name}`);
      } else {
        const uri = `${FileSystem.cacheDirectory}${name}`;
        await FileSystem.writeAsStringAsync(uri, text);
        await Sharing.shareAsync(uri, { mimeType: 'text/plain', dialogTitle: name, UTI: 'public.plain-text' });
      }
    } catch (e) {
      setNotice(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // 同机大日志：滚到列表底（更早一端）自动按游标分页加载更早的分块，不一次读全文件。
  const onScroll = useCallback((e: any) => {
    if (sourceRef.current !== 'local' || !metaRef.current.hasMore || busy.current) return;
    const ne = e?.nativeEvent;
    if (!ne?.contentSize || !ne?.layoutMeasurement || !ne?.contentOffset) return;
    const remaining = ne.contentSize.height - (ne.contentOffset.y + ne.layoutMeasurement.height);
    if (remaining <= 80) void loadOlder();
  }, [loadOlder]);

  if (phase === 'unsupported') {
    return (
      <Card testID="node-logs-unsupported">
        <Text style={{ color: colors.failed, fontSize: type.small, lineHeight: 18 }}>{message || unsupportedMessage}</Text>
      </Card>
    );
  }

  const chipH = pointer ? 28 : 36;
  const chips = (
    <View style={{ flexDirection: 'row', gap: spacing.xs, alignItems: 'center' }} accessibilityRole="radiogroup" testID="node-logs-levels">
      {LOG_LEVEL_CHIPS.map(c => {
        const on = c.key === level;
        return (
          <Pressable key={c.key} accessibilityRole="radio" accessibilityState={{ selected: on }} accessibilityLabel={`只看${c.label}`}
            onPress={() => { if (!on) setLevel(c.key); }} testID={`node-logs-level-${c.key}`}
            style={(st: any) => [{ height: chipH, minWidth: pointer ? 0 : 48, paddingHorizontal: pointer ? spacing.sm : spacing.md, borderRadius: radius.pill, justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.railActiveBg : 'transparent' },
              pointer && st.hovered && !on ? { backgroundColor: colors.rowHover } : null,
              st.pressed ? { opacity: 0.75 } : null,
              st.focused ? ({ outlineStyle: 'solid', outlineWidth: 2, outlineColor: colors.accent, outlineOffset: 1 } as any) : null]}>
            <Text style={{ color: on ? colors.accent : colors.textSecondary, fontSize: type.small, lineHeight: 16 }}>{c.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );

  const searchBox = (
    <View testID="node-logs-searchbox" style={{ flexDirection: 'row', alignItems: 'center', height: chipH, flexGrow: 1, flexShrink: 1, minWidth: pointer ? 100 : 120, flexBasis: 100, /* 换行按 100 算,不按输入框的默认宽度算 */ paddingHorizontal: spacing.sm, gap: 6, borderRadius: radius.item, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.inputBg }}>
      <Ionicons name="search-outline" size={14} color={colors.textMuted} />
      <TextInput ref={searchRef} value={search} onChangeText={setSearch} testID="node-logs-search"
        placeholder={pointer ? `搜索（${isMacKeyboard() ? '⌘F' : 'Ctrl+F'}）` : '搜索日志'} placeholderTextColor={colors.textMuted}
        autoCapitalize="none" autoCorrect={false} returnKeyType="search" onSubmitEditing={() => setApplied(search)}
        accessibilityLabel="搜索日志"
        style={[{ flex: 1, minWidth: 0, color: colors.text, fontSize: type.small, paddingVertical: 0, height: chipH - 2 }, WEB ? ({ outlineStyle: 'none' } as any) : null]} />
      {search ? (
        <Pressable onPress={() => { setSearch(''); setApplied(''); }} accessibilityRole="button" accessibilityLabel="清除搜索" hitSlop={8}>
          <Ionicons name="close-circle" size={14} color={colors.textMuted} />
        </Pressable>
      ) : null}
    </View>
  );

  const followBtn = <ToggleBtn label="实时跟随" on={follow} onPress={() => setFollow(f => !f)} height={chipH} pointer={pointer} testID="node-logs-follow" />;
  const detailBtn = <ToggleBtn label="详细" on={detailed} onPress={() => setDetailed(!detailed)} height={chipH} pointer={pointer} testID="node-logs-detailed" />;
  // 手机:ⓘ 本身 22px,四周再扩 8px 触控区(≈ 38px),不靠悬停。
  const info = <InfoTip label="关于运行日志" text={INFO} hitSlop={pointer ? undefined : 8} />;
  const exportLabel = WEB ? '导出' : '分享';

  const toolbar = pointer ? (
    // 桌面:一行,左筛选、中搜索、右动作(文字按钮);窄了就换行(flexWrap),每行各自居中对齐。
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm, zIndex: 10 }} testID="node-logs-toolbar">
      {chips}{searchBox}
      <View testID="node-logs-actions" style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.xs, maxWidth: '100%', flexShrink: 1 }}>
        {followBtn}{detailBtn}
        <SmallBtn label="复制" onPress={copy} disabled={!lines.length} height={chipH} pointer testID="node-logs-copy" />
        <SmallBtn label={exportLabel} onPress={exportLog} disabled={!lines.length} height={chipH} pointer testID="node-logs-export" />
        <SmallBtn label="刷新" onPress={() => void reload({ forceSpinner: true })} height={chipH} pointer testID="node-logs-refresh" />
        {info}
      </View>
    </View>
  ) : (
    // 手机:两行 —— 筛选 + 跟随 + ⓘ(横向可滑),搜索 + 图标按钮(36×36,够手指点;没有悬停)。
    <View style={{ gap: spacing.sm, zIndex: 10 }} testID="node-logs-toolbar">
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ alignItems: 'center', gap: spacing.sm }}>{chips}{followBtn}{detailBtn}{info}</ScrollView>
      <View testID="node-logs-actions" style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.xs, maxWidth: '100%', flexShrink: 1 }}>
        {searchBox}
        <IconBtn icon="copy-outline" label="复制" onPress={copy} disabled={!lines.length} size={chipH} testID="node-logs-copy" />
        <IconBtn icon={WEB ? 'download-outline' : 'share-outline'} label={exportLabel} onPress={exportLog} disabled={!lines.length} size={chipH} testID="node-logs-export" />
        <IconBtn icon="refresh-outline" label="刷新" onPress={() => void reload({ forceSpinner: true })} size={chipH} testID="node-logs-refresh" />
      </View>
    </View>
  );

  const status = (() => {
    if (phase === 'loading' && !lines.length) return (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.md }} testID="node-logs-loading">
        <ActivityIndicator color={colors.textMuted} />
        <Text style={{ color: colors.textMuted, fontSize: type.small }}>正在读取节点日志…</Text>
      </View>
    );
    if (phase === 'error') return (
      <View style={{ gap: spacing.sm, padding: spacing.md, alignItems: 'flex-start' }} testID="node-logs-error">
        <Text style={{ color: colors.failed, fontSize: type.small, lineHeight: 18 }}>{message}</Text>
        <SmallBtn label="重试" onPress={() => void reload({ forceSpinner: true })} height={chipH} pointer={pointer} />
      </View>
    );
    if (phase === 'ready' && !shown.length) return (
      <View style={{ padding: spacing.md }} testID="node-logs-empty">
        <Text style={{ color: colors.textMuted, fontSize: type.small }}>{logsEmptyMessage({ files: meta.files, level, search: applied })}</Text>
      </View>
    );
    return null;
  })();

  const olderSummary = source === 'local'
    ? (meta.hasMore ? ' · 还有更早的日志' : '')
    : (meta.matched > lines.length ? ` · 还有更早的 ${meta.matched - lines.length} 行` : '');

  const offlineHint = source === 'local' && session.status === 'offline' ? (
    <Text style={{ color: colors.textMuted, fontSize: type.small }} testID="node-logs-offline-hint">
      节点离线了，下面是它这台电脑上的日志
    </Text>
  ) : null;

  return (
    <View style={{ flex: 1, minHeight: 0, gap: spacing.sm }}>
      {offlineHint}
      {toolbar}
      <View style={{ flex: 1, minHeight: 160, backgroundColor: colors.card, borderRadius: radius.lg, overflow: 'hidden' }} testID="node-logs-viewer">
        {status ?? (
          <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ padding: spacing.md, gap: spacing.sm }} scrollEventThrottle={100} onScroll={onScroll} testID="node-logs-scroll">
            {/* 最新的在最上面。一整块可选文本:桌面拖选跨行、复制保留换行;每行按级别上色(错误红、警告琥珀)。
                简洁:去掉「[INFO ] [节点名]」前缀、只留第一行、过长截断;详细:原文。复制 / 导出永远是原文。 */}
            <Text selectable={pointer || WEB} testID="node-logs-text" style={{ fontFamily: MONO, fontSize: 12, lineHeight: 18, color: colors.text }}>
              {shown.map((l, i) => {
                const tone = lineTone(l.level);
                return (
                  <Text key={l.key} style={tone === 'error' ? { color: colors.failed } : tone === 'warn' ? { color: colors.blocked } : undefined}>
                    {detailed ? l.text : conciseLogText(l.text)}{i < shown.length - 1 ? '\n' : ''}
                  </Text>
                );
              })}
            </Text>
            {more ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                <SmallBtn label={loadingOlder ? '正在加载…' : '加载更早的'} onPress={() => void loadOlder()} disabled={loadingOlder} height={chipH} pointer={pointer} testID="node-logs-older" />
                {loadingOlder ? <ActivityIndicator size="small" color={colors.textMuted} /> : null}
              </View>
            ) : null}
          </ScrollView>
        )}
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 18 }}>
        <Text style={{ color: colors.textMuted, fontSize: type.caption }} testID="node-logs-footer">
          {lines.length ? `${lines.length} 行${olderSummary}${!detailed && shown.length < lines.length ? ` · 简洁模式藏了 ${lines.length - shown.length} 行调试` : ''}` : ''}
          {follow ? `${lines.length ? ' · ' : ''}${source === 'local' ? '实时跟随中' : `实时跟随中，每 ${LOGS_FOLLOW_MS / 1000} 秒刷新`}` : ''}
        </Text>
        {phase === 'loading' && lines.length ? <ActivityIndicator size="small" color={colors.textMuted} /> : null}
        {message && phase === 'ready' ? <Text style={{ color: colors.failed, fontSize: type.caption }}>{message}</Text> : null}
        <View style={{ flex: 1 }} />
        {notice ? <Text style={{ color: colors.running, fontSize: type.caption }} testID="node-logs-notice">{notice}</Text> : null}
      </View>
    </View>
  );
}

function Card({ children, testID }: { children: ReactNode; testID?: string }) {
  return <View testID={testID} style={{ backgroundColor: colors.card, borderRadius: radius.lg, padding: spacing.md, gap: spacing.sm }}>{children}</View>;
}

function SmallBtn({ label, onPress, disabled, height, pointer, testID }: { label: string; onPress: () => void; disabled?: boolean; height: number; pointer: boolean; testID?: string }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled} testID={testID}
      style={(st: any) => [{ height, justifyContent: 'center', paddingHorizontal: spacing.sm + 2, borderRadius: radius.item, borderWidth: 1, borderColor: colors.border, opacity: disabled ? 0.4 : 1 },
        pointer && st.hovered ? { backgroundColor: colors.rowHover } : null,
        st.pressed ? { opacity: 0.75 } : null,
        st.focused ? ({ outlineStyle: 'solid', outlineWidth: 2, outlineColor: colors.accent, outlineOffset: 1 } as any) : null]}>
      <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 16 }}>{label}</Text>
    </Pressable>
  );
}

function IconBtn({ icon, label, onPress, disabled, size, testID }: { icon: string; label: string; onPress: () => void; disabled?: boolean; size: number; testID?: string }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled} testID={testID}
      style={(st: any) => [{ width: size, height: size, alignItems: 'center', justifyContent: 'center', borderRadius: radius.item, borderWidth: 1, borderColor: colors.border, opacity: disabled ? 0.4 : 1 },
        st.pressed ? { backgroundColor: colors.rowActive } : null]}>
      <Ionicons name={icon as any} size={16} color={colors.textSecondary} />
    </Pressable>
  );
}

function ToggleBtn({ label, on, onPress, height, pointer, testID }: { label: string; on: boolean; onPress: () => void; height: number; pointer: boolean; testID?: string }) {
  return (
    <Pressable accessibilityRole="switch" accessibilityState={{ checked: on }} accessibilityLabel={label} onPress={onPress} testID={testID}
      style={(st: any) => [{ height, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: spacing.sm + 2, borderRadius: radius.item, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.railActiveBg : 'transparent' },
        pointer && st.hovered && !on ? { backgroundColor: colors.rowHover } : null,
        st.pressed ? { opacity: 0.75 } : null,
        st.focused ? ({ outlineStyle: 'solid', outlineWidth: 2, outlineColor: colors.accent, outlineOffset: 1 } as any) : null]}>
      {/* 手机上多一个状态点(没有悬停,开 / 关要一眼看出);桌面靠描边和底色,省下宽度让工具条一行放下。 */}
      {!pointer ? <View style={{ width: 7, height: 7, borderRadius: radius.pill, backgroundColor: on ? colors.running : colors.textMuted }} /> : null}
      <Text style={{ color: on ? colors.accent : colors.textSecondary, fontSize: 12, lineHeight: 16 }}>{label}</Text>
    </Pressable>
  );
}

export default NodeLogsSection;
