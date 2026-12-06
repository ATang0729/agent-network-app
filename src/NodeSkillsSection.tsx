// 设置里看节点的「技能」—— 位于「节点规则」下方,详情页和只读页都显示。
//
// 读取链路沿用节点规则同一条门铃:listNodeSkills / readNodeSkill → waitForRulesFileResult。
// 新 Hub 支持控制面时，在节点详情页提供「从网络技能库安装」与托管技能「卸载」闭环（#5992）；
// 老 Hub 无对应接口时静默回退只读视图，零报错、零闪屏。
// 🔴 只传技能名/skill_id,不传路径;目录由节点决定。会话没上报 skills_capable 就不显示。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import DialogFrame from './DialogFrame';

import {
  fetchHubSkills,
  installNodeSkill,
  listNodeSkills,
  readNodeSkill,
  uninstallNodeSkill,
  waitForNodeSkillRequest,
  waitForRulesFileResult,
  type HubConfig,
  type HubSkillRow,
  type RulesTarget,
  type Session,
} from './api';
import InfoTip from './InfoTip';
import MarkdownMessage from './MarkdownMessage';
import {
  hubSkillsCacheKey,
  hubSkillsSupportsWrite,
  isHubManagedNodeSkill,
  nodeSkillOpMessage,
  rememberCurrentSkillNodeAlias,
  resolveSharedRuntimeInstallHint,
} from './hub-skills';
import { isTerminal, nextPollDelayMs, requestIdToFollow, resultProblem } from './node-rules';
import { parseSkillDetail, parseSkillsPayload, skillBadge, skillsInfoText, skillsStatusMessage, skillsTarget, stripFrontmatter, type SkillDetail, type SkillSummary } from './node-skills';
import { colors, radius, spacing, type, weight } from './theme';
import { getCachedSkills, putCachedSkills, skillsCacheKey } from './skills-cache';
import { listLocalNodeSkills, readLocalNodeSkill } from './local-node-direct';
import { localNodeLogsScope, peekNodeIdForAlias } from './local-node-logs';

type Phase = 'loading' | 'ready' | 'unavailable';
const mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

export type NodeSkillsSectionProps = { cfg: HubConfig; alias?: string; node?: RulesTarget | null; session: Session; readOnly?: boolean };

export function NodeSkillsSection({ cfg, alias, node, session, readOnly = false }: NodeSkillsSectionProps) {
  const target = skillsTarget({ node: node ?? null, session: { ...session, alias: session.alias || alias || '' } });
  if (!target) return null;
  return <SkillsCard cfg={cfg} target={target} session={session} readOnly={readOnly} />;
}

function SkillsCard({ cfg, target, session, readOnly }: { cfg: HubConfig; target: RulesTarget; session: Session; readOnly: boolean }) {
  // 先用上一次的清单秒出（skills-cache.ts），后台再向节点刷新；没有缓存才显示转圈。
  const cacheKey = skillsCacheKey(cfg, `${target.node_id ?? ''}|${target.alias}`);
  const cached = getCachedSkills(cacheKey);
  const [phase, setPhase] = useState<Phase>(cached ? 'ready' : 'loading');
  const [refreshing, setRefreshing] = useState(false);
  const [skills, setSkills] = useState<SkillSummary[]>(cached?.skills ?? []);
  const [roots, setRoots] = useState<string[] | null>(cached?.roots ?? null);
  const [warnings, setWarnings] = useState<string[]>(cached?.warnings ?? []);
  const [message, setMessage] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [detailMsg, setDetailMsg] = useState('');

  // #5992：新 Hub 才显示「从网络技能库安装」与托管技能「卸载」；老 Hub 静默隐藏。
  const [hubWriteReady, setHubWriteReady] = useState(false);
  const [publishedSkills, setPublishedSkills] = useState<HubSkillRow[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerLoading, setPickerLoading] = useState(false);
  const [opNotice, setOpNotice] = useState<{ text: string; tone: 'muted' | 'ok' | 'error' } | null>(null);
  const [busyInstallId, setBusyInstallId] = useState<string | null>(null);
  const [busyUninstallSlug, setBusyUninstallSlug] = useState<string | null>(null);

  const cancelled = useRef(false);
  useEffect(() => {
    cancelled.current = false;
    return () => { cancelled.current = true; };
  }, []);
  // 失败文案要用节点上报的版本;放 ref,不进 useCallback 依赖(session 每轮轮询都是新对象)。
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const key = `${target.node_id ?? ''}|${target.alias}`;
  const managedNodeId = !readOnly && target.node_id ? target.node_id : null;
  const nodeRuntime = target.runtime ?? session.agent ?? null;
  const preInstallSharedHint = resolveSharedRuntimeInstallHint({ nodeRuntime });
  const hubScopeKey = hubSkillsCacheKey(cfg);

  // 记录用户最近查看的当前节点，便于在「技能」页点击安装时默认选中该节点
  useEffect(() => {
    rememberCurrentSkillNodeAlias(hubScopeKey, target.alias);
  }, [hubScopeKey, target.alias]);

  const wait = (id: string) => waitForRulesFileResult(cfg, id, { nextDelayMs: nextPollDelayMs, isTerminal, isCancelled: () => cancelled.current });

  const runList = useCallback(async (opts?: { background?: boolean }) => {
    // background:已经在显示缓存清单,只在头部小字提示「更新中」;失败时保留旧清单,不把整块换成报错。
    const background = !!opts?.background;
    const fail = (msg: string) => { if (background) return; setPhase('unavailable'); setMessage(msg); };
    if (background) setRefreshing(true);
    else { setPhase('loading'); setMessage(skillsStatusMessage('pending', null)); }
    try {
      const directNodeId = (target.node_id ?? sessionRef.current.node_id ?? peekNodeIdForAlias(localNodeLogsScope(cfg), target.alias ?? '') ?? '').trim() || null;
      if (directNodeId) {
        const direct = await listLocalNodeSkills(cfg, directNodeId, { bypassCache: background });
        if (cancelled.current) return;
        if (direct.matched) {
          if (!direct.ok) { fail(direct.message); return; }
          const view = direct.payload;
          putCachedSkills(cacheKey, { skills: view.skills, roots: view.roots, warnings: view.warnings });
          setSkills(view.skills);
          setRoots(view.roots);
          setWarnings(view.warnings);
          setPhase('ready');
          setMessage(skillsStatusMessage('done', null, view.skills.length));
          return;
        }
      }
      const enq = await listNodeSkills(cfg, target);
      if (cancelled.current) return;
      const follow = requestIdToFollow(enq);
      if (!follow) { fail(enq.ok ? '' : enq.error); return; }
      const res = await wait(follow);
      if (cancelled.current) return;
      // 过期(content_purged)/找不到/认不出的状态:说原因,不当成「0 个技能」。
      const problem = resultProblem(res);
      if (problem !== null) { fail(problem); return; }
      if (!res.ok) return;
      if (res.status !== 'done') { fail(skillsStatusMessage(res.status, res.error, undefined, sessionRef.current)); return; }
      const view = parseSkillsPayload(res.content);
      putCachedSkills(cacheKey, { skills: view.skills, roots: view.roots, warnings: view.warnings });
      setSkills(view.skills);
      setRoots(view.roots);
      setWarnings(view.warnings);
      setPhase('ready');
      setMessage(skillsStatusMessage('done', null, view.skills.length));
    } finally { if (!cancelled.current) setRefreshing(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg, key, cacheKey]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void runList({ background: !!getCachedSkills(cacheKey) }); }, [runList]);

  // 静默探测网络技能库（老 Hub 返回 unsupported / 无控制面字段时保持 hubWriteReady=false，不报错）
  useEffect(() => {
    if (!managedNodeId) {
      setHubWriteReady(false);
      setPublishedSkills([]);
      return;
    }
    let alive = true;
    void fetchHubSkills(cfg).then(res => {
      if (!alive) return;
      if (hubSkillsSupportsWrite(res) && res.ok) {
        setHubWriteReady(true);
        setPublishedSkills(res.skills.filter(s => s.status === 'published'));
      } else {
        setHubWriteReady(false);
        setPublishedSkills([]);
      }
    });
    return () => { alive = false; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId, managedNodeId]);

  const publishedSlugSet = useMemo(() => new Set(publishedSkills.map(s => s.slug)), [publishedSkills]);
  const installedNameSet = useMemo(() => {
    const out = new Set<string>();
    for (const s of skills) out.add(s.name);
    return out;
  }, [skills]);

  const filteredHubSkills = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return publishedSkills;
    return publishedSkills.filter(s => `${s.name}\n${s.slug}\n${s.description}`.toLowerCase().includes(q));
  }, [publishedSkills, pickerQuery]);

  const openSkillPicker = async () => {
    setPickerOpen(true);
    setPickerQuery('');
    setOpNotice(null);
    setPickerLoading(true);
    const res = await fetchHubSkills(cfg);
    if (cancelled.current) return;
    setPickerLoading(false);
    if (!res.ok || !hubSkillsSupportsWrite(res)) {
      setPickerOpen(false);
      setHubWriteReady(false);
      return;
    }
    setPublishedSkills(res.skills.filter(s => s.status === 'published'));
  };

  const handleInstallFromHub = async (hubSkill: HubSkillRow) => {
    if (!managedNodeId || busyInstallId) return;
    setBusyInstallId(hubSkill.skill_id);
    setOpNotice(nodeSkillOpMessage('submitting', 'install'));
    const enq = await installNodeSkill(cfg, managedNodeId, hubSkill.skill_id);
    if (cancelled.current) return;
    if (!enq.ok) {
      setBusyInstallId(null);
      if (enq.unsupported) {
        setPickerOpen(false);
        setHubWriteReady(false);
        setOpNotice(null);
        return;
      }
      setOpNotice(nodeSkillOpMessage('failed', 'install', enq.error));
      return;
    }
    const done = await waitForNodeSkillRequest(cfg, managedNodeId, enq.request_id, {
      isCancelled: () => cancelled.current,
    });
    if (cancelled.current) return;
    setBusyInstallId(null);
    if (!done.ok) {
      if (done.unsupported) {
        setPickerOpen(false);
        setHubWriteReady(false);
        setOpNotice(null);
        return;
      }
      setOpNotice(nodeSkillOpMessage('failed', 'install', done.error));
      return;
    }
    const msg = nodeSkillOpMessage(done.status, 'install', done.error);
    if (done.status === 'done') {
      const sharedHint = resolveSharedRuntimeInstallHint({
        receipt: done.result_content ?? done.result,
        nodeRuntime,
      });
      setOpNotice(sharedHint ? { text: `${msg.text}（${sharedHint}）`, tone: msg.tone } : msg);
      setPickerOpen(false);
      void runList({ background: true });
    } else {
      setOpNotice(msg);
    }
  };

  const handleUninstall = async (slug: string) => {
    if (!managedNodeId || busyUninstallSlug) return;
    setBusyUninstallSlug(slug);
    setOpNotice(nodeSkillOpMessage('submitting', 'uninstall'));
    const enq = await uninstallNodeSkill(cfg, managedNodeId, slug);
    if (cancelled.current) return;
    if (!enq.ok) {
      setBusyUninstallSlug(null);
      if (enq.unsupported) {
        setHubWriteReady(false);
        setOpNotice(null);
        return;
      }
      setOpNotice(nodeSkillOpMessage('failed', 'uninstall', enq.error));
      return;
    }
    const done = await waitForNodeSkillRequest(cfg, managedNodeId, enq.request_id, {
      isCancelled: () => cancelled.current,
    });
    if (cancelled.current) return;
    setBusyUninstallSlug(null);
    if (!done.ok) {
      if (done.unsupported) {
        setHubWriteReady(false);
        setOpNotice(null);
        return;
      }
      setOpNotice(nodeSkillOpMessage('failed', 'uninstall', done.error));
      return;
    }
    const msg = nodeSkillOpMessage(done.status, 'uninstall', done.error);
    setOpNotice(msg);
    if (done.status === 'done') {
      if (open === slug) { setOpen(null); setDetail(null); }
      void runList({ background: true });
    }
  };

  const toggle = async (name: string) => {
    if (open === name) { setOpen(null); setDetail(null); return; }
    setOpen(name); setDetail(null); setDetailMsg('正在读取技能内容…');
    const directNodeId = (target.node_id ?? sessionRef.current.node_id ?? peekNodeIdForAlias(localNodeLogsScope(cfg), target.alias ?? '') ?? '').trim() || null;
    if (directNodeId) {
      const direct = await readLocalNodeSkill(cfg, directNodeId, name);
      if (cancelled.current) return;
      if (direct.matched) {
        if (!direct.ok) { setDetailMsg(direct.message); return; }
        setDetail(direct.skill);
        setDetailMsg('');
        return;
      }
    }
    const enq = await readNodeSkill(cfg, target, name);
    if (cancelled.current) return;
    if (!enq.ok) {
      // 单飞:上一条还没做完就先等它,再提示重点一次(不把「等一下」说成失败)。
      const follow = requestIdToFollow(enq);
      if (follow) { await wait(follow); if (cancelled.current) return; setDetailMsg('上一条请求已结束,请再点一次'); setOpen(null); return; }
      setDetailMsg(enq.error); return;
    }
    const res = await wait(enq.request_id);
    if (cancelled.current) return;
    const problem = resultProblem(res);
    if (problem !== null) { setDetailMsg(problem); return; }
    if (!res.ok) return;
    if (res.status !== 'done') { setDetailMsg(skillsStatusMessage(res.status, res.error, undefined, sessionRef.current)); return; }
    const d = parseSkillDetail(res.content);
    if (!d) { setDetailMsg('节点返回的技能内容无法解析'); return; }
    setDetail(d); setDetailMsg('');
  };

  return (
    // 标题由节点页的 SectionTitle「技能」给出(2026-09-24 节点页重做),这里不再重复。
    <View>
      <View style={{ backgroundColor: colors.card, borderRadius: radius.surface, padding: spacing.lg, gap: spacing.md }}>
        {/* 一行头:数量 + ⓘ(原先分区说明 + 这里的说明两段合进 ⓘ)+ 操作 + 刷新(原在底部)。09-25 紧凑化。 */}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, zIndex: 10, flexWrap: 'wrap' }}>
          <Text style={{ color: colors.textSecondary, fontSize: type.small }}>{phase === 'ready' ? `共 ${skills.length} 个技能` : '技能'}</Text>
          <InfoTip label="技能说明" text={skillsInfoText(phase === 'ready' ? roots : null)} />
          <View style={{ flex: 1 }} />
          {refreshing ? <ActivityIndicator size="small" color={colors.textMuted} accessibilityLabel="正在向节点更新技能" testID="skills-refreshing" /> : null}
          {hubWriteReady && managedNodeId ? (
            <Pressable
              testID="node-skills-install-btn"
              accessibilityRole="button"
              onPress={() => void openSkillPicker()}
              style={({ pressed }) => ({
                height: 30,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: spacing.md,
                borderRadius: radius.item,
                backgroundColor: colors.accent,
                opacity: pressed ? 0.75 : 1,
              })}
            >
              <Ionicons name="add" size={14} color={colors.onAccent} />
              <Text style={{ color: colors.onAccent, fontSize: type.small, fontWeight: weight.strong }}>从技能库安装</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" style={{ height: 30, justifyContent: 'center', paddingHorizontal: spacing.md, borderRadius: radius.item, borderWidth: 1, borderColor: colors.border, opacity: phase === 'loading' || refreshing ? 0.4 : 1 }} disabled={phase === 'loading' || refreshing} onPress={() => { setOpen(null); setDetail(null); void runList(); }}>
            <Text style={{ color: colors.textSecondary, fontSize: type.small }}>刷新</Text>
          </Pressable>
        </View>
        {opNotice ? (
          <View
            testID="node-skills-op-notice"
            style={{
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.xs,
              borderRadius: radius.item,
              backgroundColor: colors.subtleFill,
            }}
          >
            <Text style={{ fontSize: type.small, color: opNotice.tone === 'ok' ? colors.running : opNotice.tone === 'error' ? colors.failed : colors.textSecondary }}>
              {opNotice.text}
            </Text>
          </View>
        ) : null}
        {phase === 'ready' && warnings.length > 0 ? (
          <View style={{ gap: 2 }}>
            {warnings.map(w => <Text key={w} style={{ color: colors.textSecondary, fontSize: type.small, lineHeight: 18 }}>{w}</Text>)}
          </View>
        ) : null}
        {phase === 'loading' ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
            <ActivityIndicator color={colors.accent} />
            <Text style={{ color: colors.textMuted, fontSize: type.small }}>{message}</Text>
          </View>
        ) : null}
        {phase === 'unavailable' ? <Text style={{ color: colors.failed, fontSize: type.small, lineHeight: 18 }}>{message}</Text> : null}
        {phase === 'ready' && skills.length === 0 ? <Text style={{ color: colors.textMuted, fontSize: type.small }}>{message}</Text> : null}
        {phase === 'ready' && skills.length > 0 ? (
          <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
            {skills.map(sk => {
              const managed = hubWriteReady && !!managedNodeId && isHubManagedNodeSkill(sk, publishedSlugSet);
              const uninstalling = busyUninstallSlug === sk.name;
              return (
                <View key={`${sk.scope}:${sk.name}`} style={{ borderBottomWidth: 1, borderBottomColor: colors.border }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: open === sk.name }}
                    onPress={() => void toggle(sk.name)}
                    style={({ pressed }) => ({ paddingVertical: spacing.md, gap: 4, backgroundColor: pressed || open === sk.name ? colors.rowHover : 'transparent', paddingHorizontal: spacing.sm, borderRadius: radius.item })}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                      <Text style={{ color: colors.text, fontSize: type.body, fontWeight: weight.strong, fontFamily: mono, flexShrink: 1 }} numberOfLines={1}>{sk.name}</Text>
                      <View style={{ backgroundColor: colors.subtleFill, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 1 }}>
                        <Text style={{ color: colors.textSecondary, fontSize: type.caption }}>{skillBadge(sk)}</Text>
                      </View>
                      <View style={{ flex: 1 }} />
                      {managed ? (
                        <Pressable
                          testID={`node-skill-uninstall-${sk.name}`}
                          accessibilityRole="button"
                          disabled={uninstalling}
                          onPress={(e: any) => {
                            e?.stopPropagation?.();
                            void handleUninstall(sk.name);
                          }}
                          style={({ pressed }) => ({
                            paddingHorizontal: spacing.sm,
                            paddingVertical: 2,
                            borderRadius: radius.item,
                            borderWidth: 1,
                            borderColor: colors.border,
                            opacity: pressed || uninstalling ? 0.55 : 1,
                          })}
                        >
                          <Text style={{ color: colors.failed, fontSize: type.caption }}>{uninstalling ? '卸载中…' : '卸载'}</Text>
                        </Pressable>
                      ) : null}
                      <Text style={{ color: colors.textMuted, fontSize: type.small, flexShrink: 0 }} numberOfLines={1}>{open === sk.name ? '收起' : '查看'}</Text>
                    </View>
                    {sk.description ? <Text style={{ color: colors.textSecondary, fontSize: type.small, lineHeight: 18 }} numberOfLines={open === sk.name ? undefined : 2}>{sk.description}</Text> : null}
                  </Pressable>
                  {open === sk.name ? (
                    <View style={{ paddingHorizontal: spacing.sm, paddingBottom: spacing.md, gap: spacing.sm }}>
                      <Text style={{ color: colors.textMuted, fontSize: type.caption, fontFamily: mono }} selectable>{detail?.path_rel ?? sk.path_rel}</Text>
                      {detail ? (
                        <View style={{ backgroundColor: colors.inputBg, borderWidth: 1, borderColor: colors.border, borderRadius: radius.control, padding: spacing.md }}>
                          <MarkdownMessage>{stripFrontmatter(detail.content)}</MarkdownMessage>
                        </View>
                      ) : (
                        <Text style={{ color: /失败|无法|没有响应|还没有技能查看/.test(detailMsg) ? colors.failed : colors.textMuted, fontSize: type.small }}>{detailMsg}</Text>
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
      </View>

      {/* 从技能库安装弹窗 */}
      {pickerOpen ? (
        <DialogFrame
          testID="node-skills-picker-modal"
          title="从技能库安装"
          closeLabel="关闭技能库弹窗"
          maxWidth={520}
          onClose={() => { if (!busyInstallId) setPickerOpen(false); }}
        >
          <TextInput
            testID="node-skills-picker-search"
            value={pickerQuery}
            onChangeText={setPickerQuery}
            placeholder="搜索已发布技能…"
            placeholderTextColor={colors.textMuted}
            style={{
              height: 34,
              paddingHorizontal: spacing.md,
              borderRadius: radius.pill,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.inputBg,
              color: colors.text,
              fontSize: type.small,
            }}
          />
          {preInstallSharedHint ? (
            <View
              testID="node-skills-picker-shared-hint"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: spacing.xs,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.xs,
                borderRadius: radius.item,
                backgroundColor: colors.subtleFill,
              }}
            >
              <Ionicons name="information-circle-outline" size={15} color={colors.textSecondary} />
              <Text style={{ color: colors.textSecondary, fontSize: type.small, flex: 1 }}>
                {`安装后，${preInstallSharedHint}。`}
              </Text>
            </View>
          ) : null}
          {pickerLoading ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={{ color: colors.textSecondary, fontSize: type.small }}>正在加载技能列表…</Text>
            </View>
          ) : null}
          {!pickerLoading && filteredHubSkills.length === 0 ? (
            <Text style={{ color: colors.textSecondary, fontSize: type.small }}>暂无可安装的已发布技能</Text>
          ) : null}
          {!pickerLoading && filteredHubSkills.map(hs => {
            const already = installedNameSet.has(hs.slug);
            const installing = busyInstallId === hs.skill_id;
            return (
              <View
                key={hs.skill_id}
                testID={`node-skills-picker-item-${hs.slug}`}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: spacing.sm,
                  padding: spacing.md,
                  borderRadius: radius.control,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.bg,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' }}>
                    <Text style={{ color: colors.text, fontSize: type.small, fontWeight: weight.strong }} numberOfLines={1}>
                      {hs.name || hs.slug}
                    </Text>
                    <Text style={{ color: colors.textMuted, fontSize: type.caption, fontFamily: mono }}>{`v${hs.version}`}</Text>
                    {already ? (
                      <Text style={{ color: colors.textSecondary, fontSize: type.caption, backgroundColor: colors.subtleFill, paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.mark, overflow: 'hidden' }}>
                        已安装
                      </Text>
                    ) : null}
                  </View>
                  {hs.description ? (
                    <Text style={{ color: colors.textSecondary, fontSize: type.small }} numberOfLines={2}>{hs.description}</Text>
                  ) : null}
                </View>
                <Pressable
                  testID={`node-skills-picker-install-${hs.slug}`}
                  accessibilityRole="button"
                  disabled={!!busyInstallId}
                  onPress={() => void handleInstallFromHub(hs)}
                  style={({ pressed }) => ({
                    height: 30,
                    paddingHorizontal: spacing.md,
                    borderRadius: radius.item,
                    backgroundColor: already ? colors.card : colors.accent,
                    borderWidth: already ? 1 : 0,
                    borderColor: colors.border,
                    justifyContent: 'center',
                    opacity: pressed || !!busyInstallId ? 0.55 : 1,
                  })}
                >
                  <Text style={{ color: already ? colors.text : colors.onAccent, fontSize: type.small, fontWeight: weight.strong }}>
                    {installing ? '安装中…' : already ? '更新' : '安装'}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </DialogFrame>
      ) : null}
    </View>
  );
}

export default NodeSkillsSection;
