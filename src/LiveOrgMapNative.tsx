// 安卓 / iOS 的「活的组织图」（admin 2026-11-20「安卓端跟折叠屏也要跟电脑同步一下，搞得好一点、炫一点」）。
//
// 桌面版（LiveOrgMap.tsx）直接画 DOM <svg>；原生没有 DOM，这里用 react-native-svg 画同一套几何：
//   · 摆放 / 归桶 / 边 —— 复用 live-org-model.ts 的纯函数（已经有单测），不另写一套；
//   · 颜色 —— 部门色簇（hue 表）+ 暖黄光晕（MobileWindowGlow 已在最外层铺）；
//   · 动 —— 只让「有 agent 在跑」的簇做很轻的呼吸（3s 一轮、半径 ±2%），派活线是静态虚线；
//           不做持续流光/粒子（负责人 2026-11-20 定的「安静设计」口径）。
//   · 交互 —— 点簇钻进去（有子部门才可钻），点 agent 点头像进聊天。
//
// 形态：<700dp 单屏聚焦（主形态）；≥700dp 单屏 + 右侧详情栏（部门 agent 列表 + 最近派活）。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState, Platform, Pressable, StyleSheet, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Circle, G, Path, Rect, Text as SvgText } from 'react-native-svg';
import { Text } from './ui-text';
import { fetchScopedStatus, fetchTasks, type HubConfig, type HubTask } from './api';
import type { AgentOrgData, PlacedAgent } from './agent-org-model';
import { buildClusters, buildEdges, breathRadius, clusterLabelLayout, clusterLabelScrim, clusterTintHex, corePosition, edgeEnds, fitClustersToCanvas, dotPositions, dotRadius, CORE, UNASSIGNED, type Cluster, type LiveAgent } from './live-org-model';
import { buildStatusByAlias, liveAgentsFromPlaced } from './org-showcase-model';
import { colors, radius, spacing, themeMode, type as typeScale, weight } from './theme';

const WINDOW_MS = 10 * 60_000;
const TASK_LIMIT = 200;
const POLL_MS = 30_000;
const BREATH_PERIOD_MS = 3000;
/** Low-frequency breath cadence (4 fps vs old 60 fps Animated.addListener) to avoid Fabric/RNSVG Native Heap churn (#5421). */
const BREATH_TICK_MS = 250;

const clusterTint = clusterTintHex;

export default function LiveOrgMapNative(p: {
  cfg: HubConfig;
  data: AgentOrgData;
  placed: PlacedAgent[];
  /** 父页已拉到的实时状态，用于首帧与组织首页保持同一快照，避免闪 0（#5427）。 */
  initialStatus?: ReadonlyMap<string, string>;
  /** 架构图轮询刷新状态后同步回父页，保证返回组织首页时两屏严格同口径（#5427）。 */
  onStatusUpdate?: (status: ReadonlyMap<string, string>) => void;
  onOpenAgent?: (alias: string) => void;
  /** 宽窗两栏组织页右侧时扣掉左侧 272dp 部门树宽，避免右详情栏把画布挤扁。 */
  besideSidebar?: boolean;
}) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  // 断点看**窗口**宽度，不看画布宽度：画布一旦被右栏挤窄，用画布宽度判定会「出现右栏→画布变窄→
  // 又变回单屏→画布变宽」来回抖。
  const win = useWindowDimensions();
  const [root, setRoot] = useState<string | null>(null);
  const [status, setStatus] = useState<ReadonlyMap<string, string>>(() => p.initialStatus ?? new Map());
  const [tasks, setTasks] = useState<HubTask[]>([]);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let live = true;
    const tick = async () => {
      const [st, tk] = await Promise.all([
        fetchScopedStatus(p.cfg).catch(() => null),
        fetchTasks(p.cfg, { limit: TASK_LIMIT, skipStats: true }).catch(() => null),
      ]);
      if (!live) return;
      if (st) {
        const next = buildStatusByAlias(st.sessions);
        setStatus(next);
        p.onStatusUpdate?.(next);
      }
      if (tk) setTasks(tk.tasks ?? []);
      setNow(Date.now());
    };
    void tick();
    const id = setInterval(() => { void tick(); }, POLL_MS);
    return () => { live = false; clearInterval(id); };
  }, [p.cfg]);

  useEffect(() => { if (root && !p.data.departments.some(d => d.id === root)) setRoot(null); }, [root, p.data]);

  const agents: LiveAgent[] = useMemo(() => liveAgentsFromPlaced(p.placed, status), [p.placed, status]);

  const W = size.w, H = Math.max(0, size.h);
  const clusters = useMemo(() => (W > 0 && H > 0 ? fitClustersToCanvas(buildClusters(p.data.departments, agents, root, W, H, { unassigned: '未归属', direct: '直属' }, 12), W, H) : []), [p.data.departments, agents, root, W, H]);
  const flow = useMemo(() => buildEdges(tasks, clusters, now, WINDOW_MS, TASK_LIMIT), [tasks, clusters, now]);
  const online = agents.filter(a => a.online).length;
  const dark = themeMode() === 'dark';
  const labelScrim = useMemo(() => clusterLabelScrim(dark), [dark]);
  const byId = useMemo(() => new Map(clusters.map(c => [c.id, c])), [clusters]);
  const core = useMemo(() => corePosition(clusters, W, H), [clusters, W, H]);
  const maxCount = Math.max(1, ...flow.edges.map(e => e.count));
  const countLabel = flow.truncated ? `≥${flow.total}` : String(flow.total);
  // ≥700dp：单屏 + 右侧详情栏（负责人 2026-11-20 定：<700 只单屏，600 时右栏会把簇压到 300 宽）。
  const wide = (p.besideSidebar ? win.width - 272 : win.width) >= 700;
  const detailAgents = useMemo(() => clusters.flatMap(c => c.agents), [clusters]);
  const recent = flow.edges.slice(0, 3).map(e => ({
    key: `${e.from}>${e.to}`,
    from: e.from === CORE ? '组织核心' : byId.get(e.from)?.name ?? e.from,
    to: e.to === CORE ? '组织核心' : byId.get(e.to)?.name ?? e.to,
    count: e.count,
  }));

  // 呼吸相位（#5421）：避免 60Hz Animated.addListener → setState 每秒重建整棵几百节点的 SVG 树；
  // 改用 4fps 低频节拍，仅在前台且存在在线簇时运行，后台/卸载立即停表。
  const hasOnlineCluster = useMemo(() => clusters.some(c => c.online > 0), [clusters]);
  const [appActive, setAppActive] = useState(() => AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  useEffect(() => {
    const sub = AppState.addEventListener('change', s => {
      setAppActive(s === 'active');
    });
    return () => sub.remove();
  }, []);
  const [breath, setBreath] = useState(0);
  useEffect(() => {
    if (!hasOnlineCluster || !appActive) return;
    const id = setInterval(() => {
      setBreath((Date.now() % BREATH_PERIOD_MS) / BREATH_PERIOD_MS);
    }, BREATH_TICK_MS);
    return () => clearInterval(id);
  }, [hasOnlineCluster, appActive]);

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (Math.abs(width - size.w) > 2 || Math.abs(height - size.h) > 2) setSize({ w: width, h: height });
  };

  const openCluster = useCallback((c: Cluster) => {
    if (c.id === UNASSIGNED || c.id.endsWith('::direct')) return;
    if (c.hasChildren) setRoot(c.id);
  }, []);

  const onOpenAgent = p.onOpenAgent;
  const staticEdges = useMemo(() => flow.edges.map(e => {
    const a = e.from === CORE ? { ...core, r: 10 } : byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) return null;
    const { x1, y1, x2, y2 } = edgeEnds(a, b);
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    const dx = x2 - x1, dy = y2 - y1; const len = Math.hypot(dx, dy) || 1;
    const cx = mx - (dy / len) * len * 0.12, cy = my + (dx / len) * len * 0.12;
    return (
      <Path
        key={`${e.from}>${e.to}`}
        d={`M${x1},${y1} Q${cx},${cy} ${x2},${y2}`}
        fill="none"
        stroke={colors.accent}
        strokeOpacity={dark ? 0.5 : 0.4}
        strokeWidth={1.2 + (e.count / maxCount) * 3.6}
        strokeLinecap="round"
        strokeDasharray="3 6"
      />
    );
  }), [flow.edges, core, byId, dark, maxCount]);

  const staticClustersAndDots = useMemo(() => (
    <>
      {clusters.map(c => {
        const tint = clusterTint(c.hue, dark);
        return (
          <Circle
            key={`ring-${c.id}`}
            cx={c.x}
            cy={c.y}
            r={c.r}
            fill={colors.card}
            fillOpacity={0.9}
            stroke={tint}
            strokeOpacity={0.65}
            strokeWidth={1.2}
            onPress={() => openCluster(c)}
          />
        );
      })}
      {clusters.flatMap(c => dotPositions(c.agents.length, c.r).map((pos, i) => {
        const agent = c.agents[i];
        if (!agent) return null;
        const tint = clusterTint(c.hue, dark, 10);
        return (
          <Circle
            key={`dot-${c.id}-${agent.alias}`}
            cx={c.x + pos.x}
            cy={c.y + pos.y}
            r={dotRadius(c.r, agent.online)}
            fill={agent.online ? tint : colors.textMuted}
            fillOpacity={agent.online ? 1 : 0.5}
            onPress={() => onOpenAgent?.(agent.alias)}
          />
        );
      }))}
      {/* #5425: 标签图层严格置于所有圆点与光晕之后，配浅/深色半透明底板（scrim）与自适应字号/截断，
          避免大气泡圆点或邻簇光晕遮挡部门名与计数，也避免小气泡（如 SF 0/0 在跑）文案溢出。 */}
      {clusters.map(c => {
        const lbl = clusterLabelLayout(c, `${c.online}/${c.agents.length} 在跑`, { width: W, height: H });
        return (
          <G key={`label-${c.id}`} onPress={() => openCluster(c)}>
            <Rect
              x={lbl.scrim.x}
              y={lbl.scrim.y}
              width={lbl.scrim.width}
              height={lbl.scrim.height}
              rx={lbl.scrim.rx}
              ry={lbl.scrim.rx}
              fill={labelScrim.fill}
              fillOpacity={labelScrim.fillOpacity}
              stroke={labelScrim.stroke}
              strokeOpacity={labelScrim.strokeOpacity}
              strokeWidth={0.8}
            />
            <SvgText
              x={lbl.centerX}
              y={lbl.nameY}
              fill={colors.text}
              fontSize={lbl.nameFontSize}
              fontWeight="600"
              textAnchor="middle"
            >
              {lbl.nameText}
            </SvgText>
            <SvgText
              x={lbl.centerX}
              y={lbl.metaY}
              fill={colors.textSecondary}
              fontSize={lbl.metaFontSize}
              textAnchor="middle"
            >
              {lbl.metaText}
            </SvgText>
          </G>
        );
      })}
    </>
  ), [clusters, dark, labelScrim, W, H, openCluster, onOpenAgent]);

  return (
    <View style={{ flex: 1, minHeight: 0, paddingHorizontal: spacing.lg, paddingTop: spacing.lg }} testID="live-org-map-native">
      <View style={{ flex: 1, minHeight: 0, flexDirection: wide ? 'row' : 'column', gap: spacing.lg }}>
      <View style={{ flex: 1, minHeight: 0 }}>
      <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: spacing.md, flexWrap: 'wrap' }}>
        <Text style={{ fontSize: 20, fontWeight: weight.strong, color: colors.text }}>组织在运转</Text>
        <Text style={{ color: colors.textSecondary, fontSize: typeScale.small }} testID="live-org-native-summary">
          <Text style={{ color: colors.text, fontWeight: weight.strong }}>{online}</Text> 在跑 · <Text style={{ color: colors.text, fontWeight: weight.strong }}>{agents.length}</Text> 个 Agent · 近 10 分钟 <Text style={{ color: colors.text, fontWeight: weight.strong }}>{countLabel}</Text> 次派活
        </Text>
      </View>

      <View style={{ flex: wide ? 1 : 1, minHeight: 320 }} onLayout={onLayout} testID="live-org-native-canvas">
        {W > 0 && H > 0 ? (
          <Svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
            {/* 派活线：静态虚线（不做持续流光） */}
            {staticEdges}

            {/* 部门簇呼吸光环（仅此层随低频节拍更新） */}
            {clusters.map(c => {
              const tint = clusterTint(c.hue, dark);
              const r = c.online > 0 ? breathRadius(c.r, breath) : c.r;
              return (
                <Circle
                  key={`halo-${c.id}`}
                  cx={c.x}
                  cy={c.y}
                  r={r + Math.max(8, r * 0.35)}
                  fill={tint}
                  fillOpacity={dark ? 0.10 : 0.08}
                  onPress={() => openCluster(c)}
                />
              );
            })}
            {staticClustersAndDots}
          </Svg>
        ) : null}
      </View>

      </View>
      {wide ? (
        <View style={{ width: 300 }} testID="live-org-native-detail">
          <Text style={{ color: colors.text, fontSize: typeScale.body, fontWeight: weight.strong, marginBottom: spacing.sm }} numberOfLines={1}>
            {`${root ? (p.data.departments.find(d => d.id === root)?.name ?? '部门') : '整个组织'} · ${detailAgents.length} 个 Agent`}
          </Text>
          {detailAgents.slice(0, 6).map(a => (
            <Pressable key={a.alias} accessibilityRole="button" onPress={() => p.onOpenAgent?.(a.alias)} testID={`live-org-native-agent-${a.alias}`}
              style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: 7, paddingHorizontal: spacing.sm, borderRadius: radius.control, backgroundColor: colors.card, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, marginBottom: 6 }}>
              <View style={{ width: 7, height: 7, borderRadius: radius.pill, backgroundColor: a.online ? colors.running : colors.textMuted }} />
              <Text style={{ color: colors.text, fontSize: typeScale.small, flex: 1 }} numberOfLines={1}>{a.alias}</Text>
              <Text style={{ color: colors.textMuted, fontSize: 10 }}>{a.online ? '在跑' : '离线'}</Text>
            </Pressable>
          ))}
          <Text style={{ color: colors.text, fontSize: typeScale.body, fontWeight: weight.strong, marginTop: spacing.md, marginBottom: spacing.sm }}>最近派活</Text>
          {recent.length === 0 ? (
            <Text style={{ color: colors.textMuted, fontSize: typeScale.small }}>近 10 分钟没有派活</Text>
          ) : recent.map(r => (
            <View key={r.key} style={{ paddingVertical: 6 }}>
              <Text style={{ color: colors.textSecondary, fontSize: typeScale.small }} numberOfLines={1}>{`${r.from} → ${r.to}`}</Text>
              <Text style={{ color: colors.textMuted, fontSize: 10 }}>{`${r.count} 次`}</Text>
            </View>
          ))}
        </View>
      ) : null}
      </View>

      {root ? (
        <Pressable onPress={() => setRoot(null)} accessibilityRole="button" testID="live-org-native-back" style={{ position: 'absolute', left: spacing.lg, bottom: spacing.lg }}>
          <Text style={{ color: colors.accent, fontSize: typeScale.small }}>‹ 整个组织</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * 安卓（含折叠屏）与截图模拟用这个组件；iOS 暂不切（负责人说 iOS 单独评估），web 桌面仍走 DOM 版。
 * `?orgSim=native` 只在 web 导出里打开它，给截图/回归用（与 safeAreaSim / glowSim 同类做法）。
 */
export function nativeOrgMapActive(): boolean {
  if (Platform.OS === 'android') return true;
  if (Platform.OS !== 'web') return false;
  try { return new URLSearchParams((globalThis as any).location?.search ?? '').get('orgSim') === 'native'; } catch { return false; }
}
