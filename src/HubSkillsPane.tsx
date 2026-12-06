// Hub 服务器管理 → 技能（#1473 / #909 / #5992）。
//
// 完整闭环：
// 1. 面板秒开（本地按账号+网络缓存先出，后台静默刷新，≤100ms）；
// 2. 全文预览与复制；
// 3. 管理员在线审核（「待审核 (N)」页签，必须先展示完整内容与相对上一已发布版本的逐行改动，下方再给「通过 / 拒绝」）；
// 4. 新建技能（管理员直接发布，成员提交待审；全网同步藏进「更多选项」默认关闭）；
// 5. 安装到节点（默认预选当前节点一键安装，支持展开选择其他节点）；
// 6. 全网同步藏进「更多选项」且默认关闭，开启前二次确认明确告知「会推到 N 个节点」；
// 7. 老 Hub 不支持时整块静默隐藏、零报错。
import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import DialogFrame from './DialogFrame';
import {
  createHubSkill,
  fetchHubNodes,
  fetchHubSkillDetail,
  fetchHubSkills,
  fetchStatus,
  installNodeSkill,
  reviewHubSkill,
  updateHubSkill,
  waitForNodeSkillRequest,
  type HubConfig,
  type HubSkillDetail,
  type HubSkillRow,
  type HubSkillsResult,
  type NodeSkillRequestStatus,
} from './api';
import MarkdownMessage from './MarkdownMessage';
import { stripFrontmatter } from './node-skills';
import {
  buildPreInstallSharedHints,
  buildSkillTextDiff,
  countNetworkSyncNodes,
  defaultSkillContentMode,
  filterHubSkills,
  findPreviousPublishedSkill,
  formatInstallNodeRuntime,
  hubSkillBadge,
  hubSkillSubtitle,
  hubSkillsCacheKey,
  hubSkillsSupportsWrite,
  hubSkillsTabEmptyText,
  hubSkillsView,
  isAutoSyncEnabled,
  nodeSkillOpMessage,
  peekCurrentSkillNodeAlias,
  peekHubSkillDetailCache,
  peekHubSkillsCache,
  pendingSkillsCount,
  pickDefaultInstallNode,
  putHubSkillDetailCache,
  putHubSkillsCache,
  resolveSharedRuntimeInstallHint,
  selectInstallableOnlineNodes,
  showPendingToggle,
  suggestSlugFromName,
  validateNewHubSkillForm,
  type HubSkillsTab,
  type InstallableNodeOption,
  type SkillContentViewMode,
} from './hub-skills';
import { colors, onThemeChange, radius, spacing, type, weight } from './theme';

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

type NodeInstallProgress = {
  status: NodeSkillRequestStatus | 'submitting';
  error?: string | null;
  sharedHint?: string | null;
};

type PendingAutoSyncConfirm = {
  row: HubSkillRow;
  nodeCount: number;
};

const makeStyles = () => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  header: {
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.xl,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    gap: spacing.sm,
  },
  headerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    flexWrap: 'wrap',
  },
  title: { color: colors.text, fontSize: type.title, fontWeight: weight.strong },
  hint: { color: colors.textSecondary, fontSize: type.small },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
    marginTop: spacing.xs,
  },
  tabGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    flexWrap: 'wrap',
  },
  tabChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  tabChipActive: {
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  tabChipText: { color: colors.textSecondary, fontSize: type.small },
  tabChipTextActive: { color: colors.accent, fontWeight: weight.strong },
  searchInput: {
    flexGrow: 1,
    minWidth: 160,
    maxWidth: 280,
    height: 32,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
    color: colors.text,
    fontSize: type.small,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    height: 32,
    borderRadius: radius.item,
    backgroundColor: colors.accent,
    justifyContent: 'center',
  },
  primaryBtnText: { color: colors.onAccent, fontSize: type.small, fontWeight: weight.strong },
  ghostBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.md,
    height: 30,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    justifyContent: 'center',
  },
  ghostBtnText: { color: colors.text, fontSize: type.small },
  dangerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.md,
    height: 30,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.failed,
    backgroundColor: 'transparent',
    justifyContent: 'center',
  },
  dangerBtnText: { color: colors.failed, fontSize: type.small },
  scroll: { flex: 1 },
  scrollInner: { padding: spacing.xl, gap: spacing.md },
  notice: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.control,
    backgroundColor: colors.tonalBg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  noticeText: { color: colors.text, fontSize: type.small, flex: 1 },
  row: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.control,
    padding: spacing.md,
    gap: spacing.sm,
    backgroundColor: colors.card,
  },
  rowTitle: { color: colors.text, fontSize: type.body, fontWeight: weight.strong, flexShrink: 1 },
  metaTag: { color: colors.textMuted, fontSize: type.caption, fontFamily: MONO },
  sub: { color: colors.textSecondary, fontSize: type.small },
  desc: { color: colors.textSecondary, fontSize: type.small, lineHeight: 19 },
  badge: { fontSize: type.caption, paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.mark, overflow: 'hidden' },
  badgeOk: { color: colors.text, backgroundColor: colors.tonalBg },
  badgeWarn: { color: colors.text, backgroundColor: colors.border },
  badgeMuted: { color: colors.textSecondary, backgroundColor: colors.groupedRow },
  syncPill: {
    fontSize: type.caption,
    color: colors.accent,
    backgroundColor: colors.tonalBg,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.mark,
    overflow: 'hidden',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
    paddingTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  morePanel: {
    padding: spacing.sm,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    gap: spacing.xs,
  },
  switchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 30,
    paddingHorizontal: spacing.md,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignSelf: 'flex-start',
  },
  switchPillOn: {
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  switchDot: {
    width: 10,
    height: 10,
    borderRadius: radius.pill,
    backgroundColor: colors.textMuted,
  },
  switchDotOn: {
    backgroundColor: colors.accent,
  },
  previewBox: {
    marginTop: spacing.xs,
    padding: spacing.md,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
    gap: spacing.sm,
  },
  previewHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  viewModeGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.item,
    overflow: 'hidden',
    backgroundColor: colors.bg,
  },
  viewModeBtn: {
    paddingHorizontal: spacing.sm,
    height: 28,
    justifyContent: 'center',
    alignItems: 'center',
  },
  viewModeBtnActive: {
    backgroundColor: colors.tonalBg,
  },
  viewModeText: { color: colors.textSecondary, fontSize: type.caption },
  viewModeTextActive: { color: colors.accent, fontWeight: weight.strong },
  rawSourceBox: {
    padding: spacing.sm,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  rawSourceText: {
    color: colors.text,
    fontFamily: MONO,
    fontSize: type.caption,
    lineHeight: 19,
  },
  diffBox: {
    padding: spacing.sm,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    gap: 2,
  },
  diffHeader: {
    color: colors.text,
    fontSize: type.small,
    fontWeight: weight.strong,
    marginBottom: 4,
  },
  diffLine: {
    fontFamily: MONO,
    fontSize: type.caption,
    lineHeight: 18,
    paddingHorizontal: 6,
    borderRadius: radius.mark,
  },
  diffLineAdd: {
    color: colors.running,
    backgroundColor: colors.subtleFill,
  },
  diffLineRemove: {
    color: colors.failed,
    backgroundColor: colors.subtleFill,
  },
  diffLineSame: {
    color: colors.textSecondary,
  },
  reviewBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  reviewNoteInput: {
    flexGrow: 1,
    minWidth: 160,
    height: 30,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    color: colors.text,
    fontSize: type.small,
  },
  toggle: { alignSelf: 'flex-start', paddingVertical: spacing.xs },
  toggleText: { color: colors.accent, fontSize: type.small },
  error: { color: colors.text, fontSize: type.body },
  retry: { alignSelf: 'flex-start', paddingVertical: spacing.xs },
  dialogFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: spacing.sm,
  },
  fieldLabel: { color: colors.textSecondary, fontSize: type.small, marginBottom: 4 },
  textInput: {
    height: 36,
    paddingHorizontal: spacing.md,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
    color: colors.text,
    fontSize: type.small,
  },
  textArea: {
    minHeight: 160,
    padding: spacing.md,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
    color: colors.text,
    fontSize: type.small,
    fontFamily: MONO,
    textAlignVertical: 'top',
  },
  nodeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  nodeRowSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  disclosureBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    paddingVertical: 4,
  },
});

export default function HubSkillsPane({ cfg }: { cfg: HubConfig }) {
  const cacheKey = useMemo(
    () => hubSkillsCacheKey(cfg),
    [cfg.serverUrl, cfg.token, cfg.networkId],
  );

  // 首帧优先用当前账号+网络本地缓存秒开（≤100ms），不闪 loading 转圈
  const [result, setResult] = useState<HubSkillsResult | null>(() => peekHubSkillsCache(cacheKey));
  const [includePendingLegacy, setIncludePendingLegacy] = useState(false);
  const [tab, setTab] = useState<HubSkillsTab>('published');
  const [query, setQuery] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [writeDisabled, setWriteDisabled] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [moreOpenId, setMoreOpenId] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<Record<string, HubSkillDetail>>({});
  const [detailLoadingIds, setDetailLoadingIds] = useState<Record<string, boolean>>({});
  const [detailError, setDetailError] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [contentViewModes, setContentViewModes] = useState<Record<string, SkillContentViewMode>>({});
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [busySkillId, setBusySkillId] = useState<string | null>(null);

  // 开启全网同步前的节点数二次确认
  const [autoSyncConfirm, setAutoSyncConfirm] = useState<PendingAutoSyncConfirm | null>(null);

  // 新建技能弹窗
  const [createOpen, setCreateOpen] = useState(false);
  const [formName, setFormName] = useState('');
  const [formId, setFormId] = useState('');
  const [idTouched, setIdTouched] = useState(false);
  const [formVersion, setFormVersion] = useState('1.0.0');
  const [formDesc, setFormDesc] = useState('');
  const [formContent, setFormContent] = useState('');
  const [formMoreOpen, setFormMoreOpen] = useState(false);
  const [formAutoSync, setFormAutoSync] = useState(false);
  const [formNodeCount, setFormNodeCount] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // 安装到节点弹窗（默认选当前节点，支持展开选择其他节点）
  const [installSkill, setInstallSkill] = useState<HubSkillRow | null>(null);
  const [nodesLoading, setNodesLoading] = useState(false);
  const [nodeOptions, setNodeOptions] = useState<InstallableNodeOption[]>([]);
  const [defaultNodeId, setDefaultNodeId] = useState<string | null>(null);
  const [showOtherNodes, setShowOtherNodes] = useState(false);
  const [nodesError, setNodesError] = useState<string | null>(null);
  const [selectedNodes, setSelectedNodes] = useState<string[]>([]);
  const [installProgress, setInstallProgress] = useState<Record<string, NodeInstallProgress>>({});
  const [installing, setInstalling] = useState(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const [, forceTheme] = useState(0);
  useEffect(() => onThemeChange(() => forceTheme(n => n + 1)), []);
  const styles = makeStyles();

  // 切换服务器/账号/网络时立即切换为对应作用域的缓存并重置临时交互状态
  useEffect(() => {
    setResult(peekHubSkillsCache(cacheKey));
    setWriteDisabled(false);
    setExpandedId(null);
    setMoreOpenId(null);
    setDetailCache({});
    setDetailLoadingIds({});
    setDetailError({});
    setContentViewModes({});
    setNotice(null);
    setAutoSyncConfirm(null);
    setTab('published');
  }, [cacheKey]);

  const effectiveIncludePending = !writeDisabled || includePendingLegacy;

  useEffect(() => {
    let cancel = false;
    const cached = peekHubSkillsCache(cacheKey);
    if (!cached) {
      setResult(null);
    }
    void fetchHubSkills(cfg, { includePending: effectiveIncludePending }).then(r => {
      if (cancel) return;
      if (r.ok) {
        putHubSkillsCache(cacheKey, r);
        setResult(r);
        return;
      }
      // 老 Hub 不支持时立即更新状态以隐藏整块；已有缓存且遇到偶发网络抖动则保留缓存避免闪错
      if (r.unsupported || !cached) {
        setResult(r);
      }
    });
    return () => { cancel = true; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId, cacheKey, effectiveIncludePending, reloadKey]);

  const retry = useCallback(() => setReloadKey(k => k + 1), []);
  const writeSupported = !writeDisabled && hubSkillsSupportsWrite(result);
  const isReviewer = !!(result && result.ok && result.reviewer);
  const pendingCount = pendingSkillsCount(result);
  const baseView = hubSkillsView(result, effectiveIncludePending);

  const visibleRows = useMemo(() => {
    if (!result || !result.ok) return [];
    if (!writeSupported) return result.skills;
    const activeTab: HubSkillsTab = isReviewer ? tab : 'published';
    return filterHubSkills(result.skills, activeTab, query);
  }, [result, writeSupported, isReviewer, tab, query]);

  const ensureSkillDetail = useCallback(async (skillId: string): Promise<HubSkillDetail | null> => {
    const localHit = detailCache[skillId] ?? peekHubSkillDetailCache(cacheKey, skillId);
    if (localHit) {
      if (!detailCache[skillId]) {
        setDetailCache(prev => ({ ...prev, [skillId]: localHit }));
      }
      return localHit;
    }
    setDetailLoadingIds(prev => ({ ...prev, [skillId]: true }));
    setDetailError(prev => {
      if (!(skillId in prev)) return prev;
      const next = { ...prev };
      delete next[skillId];
      return next;
    });
    const res = await fetchHubSkillDetail(cfg, skillId);
    if (!mounted.current) return null;
    setDetailLoadingIds(prev => {
      const next = { ...prev };
      delete next[skillId];
      return next;
    });
    if (!res.ok) {
      if (res.unsupported) {
        setWriteDisabled(true);
        setExpandedId(null);
        return null;
      }
      setDetailError(prev => ({ ...prev, [skillId]: res.error }));
      return null;
    }
    putHubSkillDetailCache(cacheKey, res.skill);
    setDetailCache(prev => ({ ...prev, [skillId]: res.skill }));
    return res.skill;
  }, [cacheKey, cfg, detailCache]);

  const togglePreview = async (row: HubSkillRow) => {
    if (!writeSupported) return;
    if (expandedId === row.skill_id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(row.skill_id);
    const prevPublished = row.status === 'pending' && result?.ok
      ? findPreviousPublishedSkill(result.skills, row)
      : null;
    const tasks: Array<Promise<HubSkillDetail | null>> = [ensureSkillDetail(row.skill_id)];
    if (prevPublished) tasks.push(ensureSkillDetail(prevPublished.skill_id));
    await Promise.all(tasks);
  };

  const handleCopyContent = async (skillId: string, content: string) => {
    try {
      await Clipboard.setStringAsync(content);
      setCopiedId(skillId);
      setTimeout(() => {
        if (mounted.current) setCopiedId(cur => (cur === skillId ? null : cur));
      }, 1600);
    } catch {
      /* 剪贴板不可用时静默 */
    }
  };

  const handleReview = async (row: HubSkillRow, decision: 'published' | 'rejected') => {
    if (busySkillId) return;
    setBusySkillId(row.skill_id);
    setNotice(null);
    const res = await reviewHubSkill(cfg, row.skill_id, {
      decision,
      review_note: reviewNotes[row.skill_id] ?? '',
    });
    if (!mounted.current) return;
    setBusySkillId(null);
    if (!res.ok) {
      if (res.unsupported) {
        setWriteDisabled(true);
        return;
      }
      setNotice(res.error);
      return;
    }
    setNotice(decision === 'published' ? `已通过并发布「${row.name || row.slug}」` : `已拒绝「${row.name || row.slug}」`);
    setExpandedId(cur => (cur === row.skill_id ? null : cur));
    setReviewNotes(prev => {
      const next = { ...prev };
      delete next[row.skill_id];
      return next;
    });
    setReloadKey(k => k + 1);
  };

  const applyAutoSync = async (row: HubSkillRow, nextVal: boolean) => {
    if (busySkillId) return;
    setBusySkillId(row.skill_id);
    setNotice(null);
    const res = await updateHubSkill(cfg, row.skill_id, { auto_sync_network: nextVal });
    if (!mounted.current) return;
    setBusySkillId(null);
    if (!res.ok) {
      if (res.unsupported) {
        setWriteDisabled(true);
        return;
      }
      setNotice(res.error);
      return;
    }
    setResult(prev => {
      if (!prev || !prev.ok) return prev;
      const updated: HubSkillsResult = {
        ...prev,
        skills: prev.skills.map(s => (s.skill_id === row.skill_id ? { ...s, auto_sync_network: nextVal } : s)),
      };
      putHubSkillsCache(cacheKey, updated);
      return updated;
    });
    setNotice(nextVal ? `已开启「${row.name || row.slug}」全网同步` : `已关闭「${row.name || row.slug}」全网同步`);
  };

  const handleRequestAutoSyncToggle = async (row: HubSkillRow) => {
    if (busySkillId) return;
    const nextVal = !isAutoSyncEnabled(row);
    if (!nextVal) {
      await applyAutoSync(row, false);
      return;
    }
    // 开启全网同步前统计本网节点数，弹出二次确认明确告知「会推到 N 个节点」
    setBusySkillId(row.skill_id);
    let nodeCount = 0;
    try {
      const hubNodes = await fetchHubNodes(cfg);
      nodeCount = countNetworkSyncNodes(hubNodes.nodes ?? []);
    } catch {
      nodeCount = 0;
    }
    if (!mounted.current) return;
    setBusySkillId(null);
    setAutoSyncConfirm({ row, nodeCount });
  };

  const openCreateModal = () => {
    setFormName('');
    setFormId('');
    setIdTouched(false);
    setFormVersion('1.0.0');
    setFormDesc('');
    setFormContent('');
    setFormMoreOpen(false);
    setFormAutoSync(false);
    setFormNodeCount(null);
    setFormError(null);
    setCreateOpen(true);
  };

  const toggleCreateMore = () => {
    setFormMoreOpen(prev => {
      const next = !prev;
      if (next && formNodeCount === null) {
        void fetchHubNodes(cfg)
          .then(hubNodes => {
            if (mounted.current) setFormNodeCount(countNetworkSyncNodes(hubNodes.nodes ?? []));
          })
          .catch(() => {});
      }
      return next;
    });
  };

  const handleCreateSubmit = async () => {
    if (creating) return;
    const err = validateNewHubSkillForm({
      name: formName,
      slug: formId,
      version: formVersion,
      content: formContent,
    });
    if (err) {
      setFormError(err);
      return;
    }
    setCreating(true);
    setFormError(null);
    const res = await createHubSkill(cfg, {
      name: formName,
      slug: formId,
      version: formVersion,
      description: formDesc,
      content: formContent,
      ...(isReviewer ? { auto_sync_network: formAutoSync } : {}),
    });
    if (!mounted.current) return;
    setCreating(false);
    if (!res.ok) {
      if (res.unsupported) {
        setCreateOpen(false);
        setWriteDisabled(true);
        return;
      }
      setFormError(res.error);
      return;
    }
    setCreateOpen(false);
    setNotice(
      res.skill?.status === 'pending' || !isReviewer
        ? `已提交「${formName.trim()}」，等待管理员审核`
        : `已发布技能「${formName.trim()}」`,
    );
    setReloadKey(k => k + 1);
  };

  const openInstallModal = async (row: HubSkillRow) => {
    setInstallSkill(row);
    setNodeOptions([]);
    setDefaultNodeId(null);
    setShowOtherNodes(false);
    setSelectedNodes([]);
    setInstallProgress({});
    setNodesError(null);
    setNodesLoading(true);
    try {
      const [hubNodes, status] = await Promise.all([fetchHubNodes(cfg), fetchStatus(cfg)]);
      if (!mounted.current) return;
      const options = selectInstallableOnlineNodes(hubNodes.nodes ?? [], status.sessions ?? []);
      const defaultOpt = pickDefaultInstallNode(options, peekCurrentSkillNodeAlias(cacheKey));
      setNodeOptions(options);
      setDefaultNodeId(defaultOpt?.node_id ?? null);
      setSelectedNodes(defaultOpt ? [defaultOpt.node_id] : []);
    } catch {
      if (mounted.current) setNodesError('暂时无法获取当前在线节点，请稍后重试');
    } finally {
      if (mounted.current) setNodesLoading(false);
    }
  };

  const toggleNodeSelection = (nodeId: string) => {
    if (installing) return;
    setSelectedNodes(prev => (prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]));
  };

  const handleInstallConfirm = async () => {
    if (!installSkill || installing || selectedNodes.length === 0) return;
    setInstalling(true);
    const targetIds = [...selectedNodes];
    const runtimeByNodeId = new Map<string, string | null>();
    for (const opt of nodeOptions) runtimeByNodeId.set(opt.node_id, opt.runtime);
    const initial: Record<string, NodeInstallProgress> = {};
    for (const id of targetIds) initial[id] = { status: 'submitting' };
    setInstallProgress(initial);

    let sawUnsupported = false;
    await Promise.all(
      targetIds.map(async nodeId => {
        const enq = await installNodeSkill(cfg, nodeId, installSkill.skill_id);
        if (!mounted.current) return;
        if (!enq.ok) {
          if (enq.unsupported) sawUnsupported = true;
          setInstallProgress(prev => ({ ...prev, [nodeId]: { status: 'failed', error: enq.error } }));
          return;
        }
        setInstallProgress(prev => ({ ...prev, [nodeId]: { status: 'pending' } }));
        const done = await waitForNodeSkillRequest(cfg, nodeId, enq.request_id, {
          isCancelled: () => !mounted.current,
        });
        if (!mounted.current) return;
        if (!done.ok) {
          if (done.unsupported) sawUnsupported = true;
          setInstallProgress(prev => ({ ...prev, [nodeId]: { status: 'failed', error: done.error } }));
          return;
        }
        const sharedHint = done.status === 'done'
          ? resolveSharedRuntimeInstallHint({
              receipt: done.result_content ?? done.result,
              nodeRuntime: runtimeByNodeId.get(nodeId) ?? null,
            })
          : null;
        setInstallProgress(prev => ({
          ...prev,
          [nodeId]: { status: done.status, error: done.error, sharedHint },
        }));
      }),
    );
    if (!mounted.current) return;
    setInstalling(false);
    if (sawUnsupported) {
      setInstallSkill(null);
      setWriteDisabled(true);
    }
  };

  // 老 Hub 不支持此功能时整块隐藏、零报错（与 0.2.656 兼容策略一致）
  if (result && !result.ok && result.unsupported) {
    return null;
  }

  const defaultInstallOption = nodeOptions.find(n => n.node_id === defaultNodeId) ?? nodeOptions[0] ?? null;
  const otherInstallOptions = defaultInstallOption
    ? nodeOptions.filter(n => n.node_id !== defaultInstallOption.node_id)
    : [];
  const preInstallSharedHints = Object.keys(installProgress).length === 0
    ? buildPreInstallSharedHints(nodeOptions.filter(n => selectedNodes.includes(n.node_id)))
    : [];

  return (
    <View testID="hub-skills-pane" style={styles.root}>
      <View style={styles.header}>
        <View style={styles.headerTop}>
          <View style={{ gap: 2, flexShrink: 1 }}>
            <Text style={styles.title}>技能</Text>
            <Text style={styles.hint}>
              {writeSupported
                ? '当前网络共享的技能，点击可查看内容或安装到节点。'
                : '当前网络的共享技能列表。'}
            </Text>
          </View>
          {writeSupported ? (
            <Pressable
              testID="hub-skills-create-btn"
              accessibilityRole="button"
              onPress={openCreateModal}
              style={({ pressed }) => [styles.primaryBtn, pressed && { opacity: 0.75 }]}
            >
              <Ionicons name="add" size={16} color={colors.onAccent} />
              <Text style={styles.primaryBtnText}>新建技能</Text>
            </Pressable>
          ) : null}
        </View>

        {!writeSupported && showPendingToggle(result) ? (
          <Pressable
            testID="hub-skills-pending-toggle"
            style={styles.toggle}
            onPress={() => setIncludePendingLegacy(v => !v)}
          >
            <Text style={styles.toggleText}>{includePendingLegacy ? '只看已发布' : '显示待审'}</Text>
          </Pressable>
        ) : null}

        {writeSupported && result?.ok ? (
          <View style={styles.toolbar}>
            {isReviewer ? (
              <View style={styles.tabGroup}>
                <Pressable
                  testID="hub-skills-tab-published"
                  accessibilityRole="button"
                  onPress={() => setTab('published')}
                  style={[styles.tabChip, tab === 'published' && styles.tabChipActive]}
                >
                  <Text style={[styles.tabChipText, tab === 'published' && styles.tabChipTextActive]}>已发布</Text>
                </Pressable>
                {pendingCount > 0 || tab === 'pending' ? (
                  <Pressable
                    testID="hub-skills-tab-pending"
                    accessibilityRole="button"
                    onPress={() => setTab('pending')}
                    style={[styles.tabChip, tab === 'pending' && styles.tabChipActive]}
                  >
                    <Text style={[styles.tabChipText, tab === 'pending' && styles.tabChipTextActive]}>
                      {`待审核 (${pendingCount})`}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  testID="hub-skills-tab-all"
                  accessibilityRole="button"
                  onPress={() => setTab('all')}
                  style={[styles.tabChip, tab === 'all' && styles.tabChipActive]}
                >
                  <Text style={[styles.tabChipText, tab === 'all' && styles.tabChipTextActive]}>全部</Text>
                </Pressable>
              </View>
            ) : null}
            <TextInput
              testID="hub-skills-search"
              value={query}
              onChangeText={setQuery}
              placeholder="搜索技能名称或简介…"
              placeholderTextColor={colors.textMuted}
              style={styles.searchInput}
            />
          </View>
        ) : null}
      </View>

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollInner}>
        {notice ? (
          <View testID="hub-skills-notice" style={styles.notice}>
            <Text style={styles.noticeText}>{notice}</Text>
            <Pressable accessibilityRole="button" onPress={() => setNotice(null)} hitSlop={8}>
              <Ionicons name="close" size={16} color={colors.textSecondary} />
            </Pressable>
          </View>
        ) : null}

        {baseView.kind === 'loading' ? <ActivityIndicator testID="hub-skills-loading" /> : null}

        {baseView.kind === 'error' ? (
          <View style={{ gap: spacing.sm }}>
            <Text testID="hub-skills-error" style={styles.error}>{baseView.text}</Text>
            {baseView.retryable ? (
              <Pressable testID="hub-skills-retry" style={styles.retry} onPress={retry}>
                <Text style={styles.toggleText}>重试</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {result?.ok && visibleRows.length === 0 ? (
          <Text testID="hub-skills-empty" style={styles.sub}>
            {writeSupported
              ? hubSkillsTabEmptyText(isReviewer ? tab : 'published', query, isReviewer)
              : baseView.kind === 'empty'
                ? baseView.text
                : hubSkillsTabEmptyText('published', query, isReviewer)}
          </Text>
        ) : null}

        {result?.ok && visibleRows.length > 0 ? visibleRows.map(row => {
          const badge = hubSkillBadge(row.status);
          const badgeStyle = badge.tone === 'ok' ? styles.badgeOk : badge.tone === 'warn' ? styles.badgeWarn : styles.badgeMuted;
          const expanded = writeSupported && expandedId === row.skill_id;
          const moreOpen = moreOpenId === row.skill_id;
          const detail = detailCache[row.skill_id] ?? peekHubSkillDetailCache(cacheKey, row.skill_id) ?? undefined;
          const loadingDetail = !!detailLoadingIds[row.skill_id];
          const errDetail = detailError[row.skill_id];
          const autoSync = isAutoSyncEnabled(row);
          const busy = busySkillId === row.skill_id;
          const canReviewRow = writeSupported && isReviewer && row.status === 'pending';
          const canInstallRow = writeSupported && row.status === 'published';
          const canAutoSyncRow = writeSupported && isReviewer && row.status === 'published';

          // 待审技能：查找同名上一已发布版本用于改动对比，必须等全文和对比就绪后才展示通过/拒绝按钮
          const prevPublished = canReviewRow ? findPreviousPublishedSkill(result.skills, row) : null;
          const prevDetail = prevPublished
            ? (detailCache[prevPublished.skill_id] ?? peekHubSkillDetailCache(cacheKey, prevPublished.skill_id) ?? undefined)
            : undefined;
          const loadingPrevDetail = prevPublished ? !!detailLoadingIds[prevPublished.skill_id] : false;
          const prevErr = prevPublished ? detailError[prevPublished.skill_id] : undefined;
          const reviewDiff = detail && prevDetail ? buildSkillTextDiff(prevDetail.content, detail.content) : null;
          const reviewReady = Boolean(canReviewRow && expanded && detail && (!prevPublished || prevDetail || prevErr));

          return (
            <View key={row.skill_id} testID={`hub-skill-${row.slug}`} style={styles.row}>
              <Pressable
                accessibilityRole={writeSupported ? 'button' : undefined}
                accessibilityState={writeSupported ? { expanded } : undefined}
                disabled={!writeSupported}
                onPress={() => void togglePreview(row)}
                style={{ gap: spacing.xs }}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' }}>
                  <Text style={styles.rowTitle}>{row.name || row.slug}</Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                    {autoSync && row.status === 'published' ? (
                      <Text testID={`hub-skill-autosync-badge-${row.slug}`} style={styles.syncPill}>全网同步</Text>
                    ) : null}
                    <Text style={[styles.badge, badgeStyle]}>{badge.text}</Text>
                    {writeSupported ? (
                      <Text style={styles.sub}>{expanded ? '收起' : '查看内容'}</Text>
                    ) : null}
                  </View>
                </View>
                {row.description ? <Text style={styles.desc}>{row.description}</Text> : null}
                {hubSkillSubtitle(row) ? <Text style={styles.sub}>{hubSkillSubtitle(row)}</Text> : null}
                {row.status === 'rejected' && row.review_note ? (
                  <Text style={styles.sub}>{`审核备注：${row.review_note}`}</Text>
                ) : null}
              </Pressable>

              {expanded ? (
                <View testID={`hub-skill-preview-${row.slug}`} style={styles.previewBox}>
                  <View style={styles.previewHeader}>
                    <Text style={styles.sub}>技能内容</Text>
                    {detail ? (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                        {(() => {
                          const activeMode = contentViewModes[row.skill_id] ?? defaultSkillContentMode(row.status);
                          return (
                            <View style={styles.viewModeGroup}>
                              <Pressable
                                testID={`hub-skill-view-raw-${row.slug}`}
                                accessibilityRole="button"
                                accessibilityState={{ selected: activeMode === 'raw' }}
                                onPress={() => setContentViewModes(prev => ({ ...prev, [row.skill_id]: 'raw' }))}
                                style={[styles.viewModeBtn, activeMode === 'raw' && styles.viewModeBtnActive]}
                              >
                                <Text style={[styles.viewModeText, activeMode === 'raw' && styles.viewModeTextActive]}>原文</Text>
                              </Pressable>
                              <Pressable
                                testID={`hub-skill-view-preview-${row.slug}`}
                                accessibilityRole="button"
                                accessibilityState={{ selected: activeMode === 'preview' }}
                                onPress={() => setContentViewModes(prev => ({ ...prev, [row.skill_id]: 'preview' }))}
                                style={[styles.viewModeBtn, activeMode === 'preview' && styles.viewModeBtnActive]}
                              >
                                <Text style={[styles.viewModeText, activeMode === 'preview' && styles.viewModeTextActive]}>预览</Text>
                              </Pressable>
                            </View>
                          );
                        })()}
                        <Pressable
                          testID={`hub-skill-copy-${row.slug}`}
                          accessibilityRole="button"
                          onPress={() => void handleCopyContent(row.skill_id, detail.content)}
                          style={({ pressed }) => [styles.ghostBtn, pressed && { opacity: 0.7 }]}
                        >
                          <Ionicons name="copy-outline" size={14} color={colors.text} />
                          <Text style={styles.ghostBtnText}>{copiedId === row.skill_id ? '已复制' : '复制内容'}</Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                  {loadingDetail ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                      <ActivityIndicator size="small" color={colors.accent} />
                      <Text style={styles.sub}>正在加载技能内容…</Text>
                    </View>
                  ) : null}
                  {errDetail ? (
                    <Text style={{ color: colors.failed, fontSize: type.small }}>{errDetail}</Text>
                  ) : null}
                  {detail ? (
                    (contentViewModes[row.skill_id] ?? defaultSkillContentMode(row.status)) === 'raw' ? (
                      <View testID={`hub-skill-raw-content-${row.slug}`} style={styles.rawSourceBox}>
                        <Text
                          selectable
                          style={[
                            styles.rawSourceText,
                            Platform.OS === 'web' ? ({ whiteSpace: 'pre-wrap', wordBreak: 'break-word' } as any) : null,
                          ]}
                        >
                          {detail.content}
                        </Text>
                      </View>
                    ) : (
                      <View testID={`hub-skill-markdown-content-${row.slug}`}>
                        <MarkdownMessage>{stripFrontmatter(detail.content)}</MarkdownMessage>
                      </View>
                    )
                  ) : null}

                  {/* 待审核技能：先展示与上一已发布版本的逐行改动，再在最下方展示通过/拒绝 */}
                  {canReviewRow && detail ? (
                    <View testID={`hub-skill-diff-${row.slug}`} style={styles.diffBox}>
                      {prevPublished ? (
                        loadingPrevDetail ? (
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                            <ActivityIndicator size="small" color={colors.accent} />
                            <Text style={styles.sub}>正在加载上一版本改动对比…</Text>
                          </View>
                        ) : reviewDiff ? (
                          <>
                            <Text style={styles.diffHeader}>
                              {reviewDiff.unchanged
                                ? `相对 v${prevPublished.version} 无内容改动`
                                : `相对 v${prevPublished.version} 的改动（+${reviewDiff.added} / -${reviewDiff.removed} 行）`}
                            </Text>
                            {!reviewDiff.unchanged ? reviewDiff.lines.slice(0, 120).map((line, idx) => (
                              <Text
                                key={`${idx}-${line.kind}`}
                                style={[
                                  styles.diffLine,
                                  line.kind === 'add'
                                    ? styles.diffLineAdd
                                    : line.kind === 'remove'
                                      ? styles.diffLineRemove
                                      : styles.diffLineSame,
                                ]}
                              >
                                {`${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '} ${line.text}`}
                              </Text>
                            )) : null}
                          </>
                        ) : (
                          <Text style={styles.sub}>暂时无法读取上一版本内容，请先核对上方完整内容再决定。</Text>
                        )
                      ) : (
                        <Text style={styles.sub}>首次发布，暂无上一版本对比，请核对上方完整内容后审核。</Text>
                      )}
                    </View>
                  ) : null}

                  {reviewReady ? (
                    <View testID={`hub-skill-review-actions-${row.slug}`} style={styles.reviewBar}>
                      <TextInput
                        testID={`hub-skill-review-note-${row.slug}`}
                        value={reviewNotes[row.skill_id] ?? ''}
                        onChangeText={val => setReviewNotes(prev => ({ ...prev, [row.skill_id]: val }))}
                        placeholder="审核备注（选填）"
                        placeholderTextColor={colors.textMuted}
                        style={styles.reviewNoteInput}
                      />
                      <Pressable
                        testID={`hub-skill-approve-${row.slug}`}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => void handleReview(row, 'published')}
                        style={({ pressed }) => [styles.primaryBtn, { height: 30 }, (pressed || busy) && { opacity: 0.7 }]}
                      >
                        <Text style={styles.primaryBtnText}>{busy ? '处理中…' : '通过'}</Text>
                      </Pressable>
                      <Pressable
                        testID={`hub-skill-reject-${row.slug}`}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => void handleReview(row, 'rejected')}
                        style={({ pressed }) => [styles.dangerBtn, (pressed || busy) && { opacity: 0.7 }]}
                      >
                        <Text style={styles.dangerBtnText}>拒绝</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {canInstallRow || canAutoSyncRow || (canReviewRow && !expanded) ? (
                <View style={styles.actionRow}>
                  {canInstallRow ? (
                    <Pressable
                      testID={`hub-skill-install-${row.slug}`}
                      accessibilityRole="button"
                      onPress={() => void openInstallModal(row)}
                      style={({ pressed }) => [styles.primaryBtn, { height: 30 }, pressed && { opacity: 0.75 }]}
                    >
                      <Ionicons name="download-outline" size={14} color={colors.onAccent} />
                      <Text style={styles.primaryBtnText}>安装</Text>
                    </Pressable>
                  ) : null}

                  {canAutoSyncRow ? (
                    <Pressable
                      testID={`hub-skill-more-${row.slug}`}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: moreOpen }}
                      onPress={() => setMoreOpenId(cur => (cur === row.skill_id ? null : row.skill_id))}
                      style={({ pressed }) => [styles.ghostBtn, pressed && { opacity: 0.7 }]}
                    >
                      <Text style={styles.ghostBtnText}>更多选项</Text>
                      <Ionicons name={moreOpen ? 'chevron-up' : 'chevron-down'} size={14} color={colors.textSecondary} />
                    </Pressable>
                  ) : null}

                  {canReviewRow && !expanded ? (
                    <Pressable
                      testID={`hub-skill-open-review-${row.slug}`}
                      accessibilityRole="button"
                      onPress={() => void togglePreview(row)}
                      style={({ pressed }) => [styles.ghostBtn, pressed && { opacity: 0.7 }]}
                    >
                      <Ionicons name="document-text-outline" size={14} color={colors.text} />
                      <Text style={styles.ghostBtnText}>查看内容并审核</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {canAutoSyncRow && moreOpen ? (
                <View testID={`hub-skill-more-panel-${row.slug}`} style={styles.morePanel}>
                  <Pressable
                    testID={`hub-skill-autosync-${row.slug}`}
                    accessibilityRole="switch"
                    accessibilityState={{ checked: autoSync, disabled: busy }}
                    disabled={busy}
                    onPress={() => void handleRequestAutoSyncToggle(row)}
                    style={({ pressed }) => [
                      styles.switchPill,
                      autoSync && styles.switchPillOn,
                      (pressed || busy) && { opacity: 0.7 },
                    ]}
                  >
                    <View style={[styles.switchDot, autoSync && styles.switchDotOn]} />
                    <Text style={{ color: autoSync ? colors.accent : colors.textSecondary, fontSize: type.small }}>
                      全网同步
                    </Text>
                  </Pressable>
                  <Text style={styles.hint}>默认关闭；开启后将推送到当前网络全部节点。</Text>
                </View>
              ) : null}
            </View>
          );
        }) : null}
      </ScrollView>

      {/* 开启全网同步前的节点数二次确认弹窗 */}
      {autoSyncConfirm ? (
        <DialogFrame
          testID="hub-skill-autosync-confirm-modal"
          title="开启全网同步"
          closeLabel="关闭全网同步确认弹窗"
          maxWidth={440}
          onClose={() => { if (!busySkillId) setAutoSyncConfirm(null); }}
          footer={(
            <View style={styles.dialogFooterRow}>
              <Pressable
                accessibilityRole="button"
                disabled={!!busySkillId}
                onPress={() => setAutoSyncConfirm(null)}
                style={styles.ghostBtn}
              >
                <Text style={styles.ghostBtnText}>取消</Text>
              </Pressable>
              <Pressable
                testID="hub-skill-autosync-confirm-btn"
                accessibilityRole="button"
                disabled={!!busySkillId}
                onPress={() => {
                  const target = autoSyncConfirm.row;
                  setAutoSyncConfirm(null);
                  void applyAutoSync(target, true);
                }}
                style={({ pressed }) => [styles.primaryBtn, (pressed || !!busySkillId) && { opacity: 0.7 }]}
              >
                <Text style={styles.primaryBtnText}>确认开启</Text>
              </Pressable>
            </View>
          )}
        >
          <Text testID="hub-skill-autosync-confirm-text" style={{ color: colors.text, fontSize: type.body, lineHeight: 22 }}>
            {`开启后，技能「${autoSyncConfirm.row.name || autoSyncConfirm.row.slug}」会推到 ${autoSyncConfirm.nodeCount} 个节点，后续新加入的节点也会自动同步。确定开启吗？`}
          </Text>
        </DialogFrame>
      ) : null}

      {/* 新建技能弹窗 */}
      {createOpen ? (
        <DialogFrame
          testID="hub-skill-create-modal"
          title="新建技能"
          closeLabel="关闭新建技能弹窗"
          maxWidth={560}
          onClose={() => { if (!creating) setCreateOpen(false); }}
          footer={(
            <View style={styles.dialogFooterRow}>
              <Pressable
                accessibilityRole="button"
                disabled={creating}
                onPress={() => setCreateOpen(false)}
                style={styles.ghostBtn}
              >
                <Text style={styles.ghostBtnText}>取消</Text>
              </Pressable>
              <Pressable
                testID="hub-skill-form-submit"
                accessibilityRole="button"
                disabled={creating}
                onPress={() => void handleCreateSubmit()}
                style={({ pressed }) => [styles.primaryBtn, (pressed || creating) && { opacity: 0.7 }]}
              >
                <Text style={styles.primaryBtnText}>
                  {creating ? '提交中…' : isReviewer ? '发布技能' : '提交审核'}
                </Text>
              </Pressable>
            </View>
          )}
        >
          <View>
            <Text style={styles.fieldLabel}>名称</Text>
            <TextInput
              testID="hub-skill-form-name"
              value={formName}
              onChangeText={val => {
                setFormName(val);
                if (!idTouched) setFormId(suggestSlugFromName(val));
              }}
              placeholder="例如：代码评审清单"
              placeholderTextColor={colors.textMuted}
              style={styles.textInput}
            />
          </View>
          <View style={{ flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' }}>
            <View style={{ flex: 2, minWidth: 160 }}>
              <Text style={styles.fieldLabel}>英文标识</Text>
              <TextInput
                testID="hub-skill-form-slug"
                value={formId}
                onChangeText={val => { setIdTouched(true); setFormId(val); }}
                placeholder="例如：code-review"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                style={[styles.textInput, { fontFamily: MONO }]}
              />
            </View>
            <View style={{ flex: 1, minWidth: 100 }}>
              <Text style={styles.fieldLabel}>版本号</Text>
              <TextInput
                testID="hub-skill-form-version"
                value={formVersion}
                onChangeText={setFormVersion}
                placeholder="1.0.0"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                style={[styles.textInput, { fontFamily: MONO }]}
              />
            </View>
          </View>
          <View>
            <Text style={styles.fieldLabel}>简介（选填）</Text>
            <TextInput
              testID="hub-skill-form-desc"
              value={formDesc}
              onChangeText={setFormDesc}
              placeholder="一句话说明这个技能帮节点做什么"
              placeholderTextColor={colors.textMuted}
              style={styles.textInput}
            />
          </View>
          <View>
            <Text style={styles.fieldLabel}>技能内容</Text>
            <TextInput
              testID="hub-skill-form-content"
              value={formContent}
              onChangeText={setFormContent}
              placeholder={'# 使用步骤\n1. 先检查环境\n2. 按清单逐项核对'}
              placeholderTextColor={colors.textMuted}
              multiline
              style={styles.textArea}
            />
          </View>
          {isReviewer ? (
            <View style={{ gap: spacing.xs }}>
              <Pressable
                testID="hub-skill-form-more"
                accessibilityRole="button"
                accessibilityState={{ expanded: formMoreOpen }}
                onPress={toggleCreateMore}
                style={styles.disclosureBtn}
              >
                <Text style={styles.toggleText}>更多选项</Text>
                <Ionicons name={formMoreOpen ? 'chevron-up' : 'chevron-down'} size={14} color={colors.accent} />
              </Pressable>
              {formMoreOpen ? (
                <View style={styles.morePanel}>
                  <Pressable
                    testID="hub-skill-form-autosync"
                    accessibilityRole="switch"
                    accessibilityState={{ checked: formAutoSync }}
                    onPress={() => setFormAutoSync(v => !v)}
                    style={[styles.switchPill, formAutoSync && styles.switchPillOn]}
                  >
                    <View style={[styles.switchDot, formAutoSync && styles.switchDotOn]} />
                    <Text style={{ color: formAutoSync ? colors.accent : colors.textSecondary, fontSize: type.small }}>
                      发布后全网同步
                    </Text>
                  </Pressable>
                  <Text style={styles.hint}>
                    {formAutoSync
                      ? (formNodeCount !== null
                        ? `开启后发布即会推到 ${formNodeCount} 个节点，请确认需要全网下发。`
                        : '开启后发布即会推到当前网络全部节点。')
                      : '默认关闭，发布后可按需安装到指定节点。'}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : (
            <Text style={styles.hint}>提交后将进入待审核列表，管理员通过后全网可见。</Text>
          )}
          {formError ? (
            <Text testID="hub-skill-form-error" style={{ color: colors.failed, fontSize: type.small }}>{formError}</Text>
          ) : null}
        </DialogFrame>
      ) : null}

      {/* 安装到节点弹窗（默认安装到当前节点，支持展开选择其他节点） */}
      {installSkill ? (
        <DialogFrame
          testID="hub-skill-install-modal"
          title={`安装「${installSkill.name || installSkill.slug}」`}
          closeLabel="关闭安装弹窗"
          maxWidth={540}
          onClose={() => { if (!installing) setInstallSkill(null); }}
          footer={(
            <View style={styles.dialogFooterRow}>
              <Pressable
                accessibilityRole="button"
                disabled={installing}
                onPress={() => setInstallSkill(null)}
                style={styles.ghostBtn}
              >
                <Text style={styles.ghostBtnText}>关闭</Text>
              </Pressable>
              <Pressable
                testID="hub-skill-install-confirm"
                accessibilityRole="button"
                disabled={installing || selectedNodes.length === 0}
                onPress={() => void handleInstallConfirm()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  (pressed || installing || selectedNodes.length === 0) && { opacity: 0.55 },
                ]}
              >
                <Text style={styles.primaryBtnText}>
                  {installing
                    ? '正在安装…'
                    : selectedNodes.length === 1 && defaultInstallOption && selectedNodes[0] === defaultInstallOption.node_id
                      ? '安装到当前节点'
                      : `开始安装 (${selectedNodes.length})`}
                </Text>
              </Pressable>
            </View>
          )}
        >
          {nodesLoading ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={styles.sub}>正在加载在线节点…</Text>
            </View>
          ) : null}
          {nodesError ? (
            <Text style={{ color: colors.failed, fontSize: type.small }}>{nodesError}</Text>
          ) : null}
          {!nodesLoading && !nodesError && nodeOptions.length === 0 ? (
            <Text style={styles.sub}>当前网络没有可安装的在线节点。</Text>
          ) : null}
          {!nodesLoading && defaultInstallOption ? (
            <View style={{ gap: spacing.sm }}>
              <Text style={styles.sub}>默认安装到当前节点</Text>
              {(() => {
                const n = defaultInstallOption;
                const picked = selectedNodes.includes(n.node_id);
                const prog = installProgress[n.node_id];
                const msg = prog ? nodeSkillOpMessage(prog.status, 'install', prog.error) : null;
                return (
                  <Pressable
                    key={n.node_id}
                    testID={`hub-skill-install-node-${n.alias}`}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: picked, disabled: installing }}
                    disabled={installing}
                    onPress={() => toggleNodeSelection(n.node_id)}
                    style={[styles.nodeRow, picked && styles.nodeRowSelected]}
                  >
                    <Ionicons
                      name={picked ? 'checkbox' : 'square-outline'}
                      size={18}
                      color={picked ? colors.accent : colors.textMuted}
                    />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' }}>
                        <Text style={{ color: colors.text, fontSize: type.small, fontWeight: weight.strong }} numberOfLines={1}>
                          {n.alias}
                        </Text>
                        <Text testID="hub-skill-install-default-badge" style={styles.syncPill}>当前节点</Text>
                      </View>
                      {formatInstallNodeRuntime(n.runtime) ? (
                        <Text testID={`hub-skill-install-runtime-${n.alias}`} style={styles.sub}>
                          {formatInstallNodeRuntime(n.runtime)}
                        </Text>
                      ) : null}
                      {prog?.status === 'done' && prog.sharedHint ? (
                        <Text testID={`hub-skill-install-shared-receipt-${n.alias}`} style={styles.hint}>
                          {prog.sharedHint}
                        </Text>
                      ) : null}
                    </View>
                    {msg ? (
                      <Text
                        testID={`hub-skill-install-status-${n.alias}`}
                        style={{
                          fontSize: type.small,
                          color: msg.tone === 'ok' ? colors.running : msg.tone === 'error' ? colors.failed : colors.textSecondary,
                        }}
                      >
                        {msg.text}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })()}

              {otherInstallOptions.length > 0 ? (
                <View style={{ gap: spacing.xs }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Pressable
                      testID="hub-skill-install-others-toggle"
                      accessibilityRole="button"
                      accessibilityState={{ expanded: showOtherNodes }}
                      onPress={() => setShowOtherNodes(v => !v)}
                      style={styles.disclosureBtn}
                    >
                      <Text style={styles.toggleText}>
                        {showOtherNodes ? '收起其他节点' : `同时安装到其他节点 (${otherInstallOptions.length})`}
                      </Text>
                      <Ionicons name={showOtherNodes ? 'chevron-up' : 'chevron-down'} size={14} color={colors.accent} />
                    </Pressable>
                    {showOtherNodes ? (
                      <Pressable
                        testID="hub-skill-install-select-all"
                        accessibilityRole="button"
                        disabled={installing}
                        onPress={() => {
                          if (selectedNodes.length === nodeOptions.length) {
                            setSelectedNodes(defaultInstallOption ? [defaultInstallOption.node_id] : []);
                          } else {
                            setSelectedNodes(nodeOptions.map(n => n.node_id));
                          }
                        }}
                      >
                        <Text style={styles.toggleText}>
                          {selectedNodes.length === nodeOptions.length ? '仅保留当前节点' : '全选在线节点'}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {showOtherNodes ? (
                    <View style={{ gap: spacing.xs }}>
                      {otherInstallOptions.map(n => {
                        const picked = selectedNodes.includes(n.node_id);
                        const prog = installProgress[n.node_id];
                        const msg = prog ? nodeSkillOpMessage(prog.status, 'install', prog.error) : null;
                        return (
                          <Pressable
                            key={n.node_id}
                            testID={`hub-skill-install-node-${n.alias}`}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked: picked, disabled: installing }}
                            disabled={installing}
                            onPress={() => toggleNodeSelection(n.node_id)}
                            style={[styles.nodeRow, picked && styles.nodeRowSelected]}
                          >
                            <Ionicons
                              name={picked ? 'checkbox' : 'square-outline'}
                              size={18}
                              color={picked ? colors.accent : colors.textMuted}
                            />
                            <View style={{ flex: 1, minWidth: 0 }}>
                              <Text style={{ color: colors.text, fontSize: type.small, fontWeight: weight.strong }} numberOfLines={1}>
                                {n.alias}
                              </Text>
                              {formatInstallNodeRuntime(n.runtime) ? (
                        <Text testID={`hub-skill-install-runtime-${n.alias}`} style={styles.sub}>
                          {formatInstallNodeRuntime(n.runtime)}
                        </Text>
                      ) : null}
                              {prog?.status === 'done' && prog.sharedHint ? (
                                <Text testID={`hub-skill-install-shared-receipt-${n.alias}`} style={styles.hint}>
                                  {prog.sharedHint}
                                </Text>
                              ) : null}
                            </View>
                            {msg ? (
                              <Text
                                testID={`hub-skill-install-status-${n.alias}`}
                                style={{
                                  fontSize: type.small,
                                  color: msg.tone === 'ok' ? colors.running : msg.tone === 'error' ? colors.failed : colors.textSecondary,
                                }}
                              >
                                {msg.text}
                              </Text>
                            ) : null}
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {preInstallSharedHints.length > 0 ? (
                <View testID="hub-skill-install-shared-hint" style={styles.notice}>
                  <Ionicons name="information-circle-outline" size={16} color={colors.textSecondary} />
                  <Text style={styles.noticeText}>{`提示：${preInstallSharedHints.join('；')}。`}</Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </DialogFrame>
      ) : null}
    </View>
  );
}
