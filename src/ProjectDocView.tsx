import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import { sendTask, type HubConfig } from './api';
import { t as tr } from './i18n';
import { useTranslation } from './i18n-react';
import './i18n-project-doc';
import { colors, radius, spacing, type as typeScale, weight } from './theme';
import { ds } from './ui-scale';
import type { Requirement, RequirementProject } from './requirements-model';
import type { RequirementPerson } from './requirement-people';
import { getProject } from './requirements-hub';
import MarkdownMessage from './MarkdownMessage';
import {
  buildProjectGoalBroadcast,
  DEFAULT_PROJECT_DOC_TEMPLATE,
  PROJECT_DOC_MAX_CHARS,
  PROJECT_GOAL_MAX_CHARS,
  projectParticipantNodes,
} from './project-doc-model';

const formatUpdatedAt = (iso?: string | null): string => {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * 选中具体项目时，挂在看板 / 列表 / 甘特图 / 日历顶部的 1 行轻量目标条：
 * 平时克制占一行高度，不挤占看板视野；点一下即可直达完整「项目文档」视图。
 */
export function ProjectGoalBanner({
  project,
  canEdit,
  onOpenDoc,
  narrow,
}: {
  project: RequirementProject;
  canEdit: boolean;
  onOpenDoc: () => void;
  narrow?: boolean;
}) {
  useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const hasGoal = !!(project.goal && project.goal.trim());
  const hasDoc = project.hasDoc === true || !!(project.doc && project.doc.trim());
  if (!hasGoal && !hasDoc && !canEdit) return null;

  const styles = makeStyles();
  if (collapsed) {
    return (
      <View style={[styles.bannerCollapsed, narrow && { marginHorizontal: spacing.md }]} testID="project-goal-banner">
        <View style={[styles.dot, { backgroundColor: project.color }]} />
        <Text style={styles.bannerProjectName} numberOfLines={1}>{project.name}</Text>
        <Pressable accessibilityRole="button" onPress={() => setCollapsed(false)} style={styles.linkBtn} testID="project-goal-expand">
          <Text style={styles.linkText}>{tr('projDoc.expand')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={onOpenDoc} style={styles.linkBtn} testID="project-goal-open-doc">
          <Text style={styles.linkText}>{hasGoal || hasDoc ? tr('projDoc.openDoc') : tr('projDoc.writeDoc')}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[styles.banner, narrow && { marginHorizontal: spacing.md }]} testID="project-goal-banner">
      <View style={[styles.dot, { backgroundColor: project.color }]} />
      <View style={{ flex: 1, minWidth: 0 }}>
        {hasGoal ? (
          <Text style={styles.bannerGoalText} numberOfLines={2} testID="project-goal-text">
            <Text style={styles.bannerGoalPrefix}>{`${tr('projDoc.goalLabel')}：`}</Text>
            {project.goal}
          </Text>
        ) : hasDoc ? (
          <Text style={styles.bannerMutedText} numberOfLines={1} testID="project-goal-text">
            {tr('projDoc.bannerHasDocNoGoal')}
          </Text>
        ) : (
          <Text style={styles.bannerMutedText} numberOfLines={1} testID="project-goal-empty">
            {tr('projDoc.bannerEmpty')}
          </Text>
        )}
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={onOpenDoc}
        style={({ pressed }) => [styles.bannerAction, pressed && { opacity: 0.85 }]}
        testID="project-goal-open-doc"
      >
        <Ionicons name={hasGoal || hasDoc ? 'document-text-outline' : 'create-outline'} size={13} color={colors.accent} />
        <Text style={styles.bannerActionText}>{hasGoal || hasDoc ? tr('projDoc.openDoc') : tr('projDoc.writeDoc')}</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={tr('projDoc.collapse')}
        onPress={() => setCollapsed(true)}
        hitSlop={6}
        style={styles.iconBtn}
        testID="project-goal-collapse"
      >
        <Ionicons name="chevron-up" size={14} color={colors.textMuted} />
      </Pressable>
    </View>
  );
}

/**
 * 完整项目方向文档视图（任务页「文档」Tab）：
 * - 展示/编辑项目一句话大目标（goal）与 Markdown 文档（doc）；
 * - 列出当前参与该项目的 Agent 节点，支持一键将大目标同步给选中的参与节点。
 */
export default function ProjectDocPanel({
  cfg,
  project,
  projects,
  items,
  people,
  canEdit,
  onSave,
  phone,
}: {
  cfg: HubConfig;
  project: RequirementProject;
  projects?: readonly RequirementProject[] | null;
  items: readonly Requirement[];
  people: readonly RequirementPerson[];
  canEdit: boolean;
  onSave: (id: string, patch: { goal?: string | null; doc?: string | null }) => Promise<string | null>;
  phone?: boolean;
}) {
  useTranslation();
  const styles = makeStyles();
  const [loaded, setLoaded] = useState<RequirementProject>(project);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState(false);
  const [goalDraft, setGoalDraft] = useState(project.goal ?? '');
  const [docDraft, setDocDraft] = useState(project.doc ?? '');
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [saveError, setSaveError] = useState('');

  // 一键同步给参与节点（含子孙项目的活跃参与节点）
  const participants = useMemo(() => projectParticipantNodes(items, people, project.id, projects), [items, people, project.id, projects]);
  const [syncOpen, setSyncOpen] = useState(false);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState('');

  useEffect(() => {
    let live = true;
    setLoaded(project);
    setGoalDraft(project.goal ?? '');
    setDocDraft(project.doc ?? '');
    setEditing(false);
    setPreview(false);
    setSaveError('');
    setSaveMessage('');
    setSyncOpen(false);
    setSyncResult('');
    setLoading(true);
    setLoadError('');
    void getProject(cfg, project.id)
      .then(full => {
        if (!live) return;
        setLoaded(full);
        setGoalDraft(full.goal ?? '');
        setDocDraft(full.doc ?? '');
      })
      .catch(err => {
        if (!live) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => { live = false; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId, project.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const startEdit = () => {
    setGoalDraft(loaded.goal ?? '');
    setDocDraft(loaded.doc ?? '');
    setPreview(false);
    setSaveError('');
    setSaveMessage('');
    setEditing(true);
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    setSaveMessage('');
    const nextGoal = goalDraft.replace(/[\r\n\t]+/g, ' ').trim();
    const nextDoc = docDraft.replace(/\r\n/g, '\n').trim();
    const err = await onSave(project.id, { goal: nextGoal || null, doc: nextDoc || null });
    setSaving(false);
    if (err) {
      setSaveError(tr('projDoc.saveFailed', { err }));
      return;
    }
    const now = new Date().toISOString();
    setLoaded(prev => ({ ...prev, goal: nextGoal || null, doc: nextDoc || '', hasDoc: !!nextDoc, docUpdatedAt: now }));
    setEditing(false);
    setSaveMessage(tr('projDoc.saved'));
  };

  const openSync = () => {
    if (!(loaded.goal && loaded.goal.trim()) && !(loaded.doc && loaded.doc.trim())) {
      setSyncResult(tr('projDoc.syncEmptyContent'));
      return;
    }
    setSelectedNodeIds(participants.map(p => p.nodeId));
    setSyncResult('');
    setSyncOpen(v => !v);
  };

  const toggleNode = (nodeId: string) => {
    setSelectedNodeIds(prev => (prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]));
  };

  const handleSync = async () => {
    if (syncing) return;
    const targets = participants.filter(p => selectedNodeIds.includes(p.nodeId));
    if (!targets.length) return;
    setSyncing(true);
    setSyncResult('');
    const text = buildProjectGoalBroadcast({
      projectId: loaded.id,
      projectName: loaded.name,
      goal: loaded.goal,
      doc: loaded.doc,
      parentGoal: loaded.parentGoal,
    });
    let ok = 0;
    let failed = 0;
    for (const target of targets) {
      try {
        await sendTask(cfg, target.alias, text);
        ok += 1;
      } catch {
        failed += 1;
      }
    }
    setSyncing(false);
    setSyncOpen(false);
    setSyncResult(failed === 0 ? tr('projDoc.syncDone', { ok }) : tr('projDoc.syncPartial', { ok, failed }));
  };

  const hasContent = !!(loaded.goal && loaded.goal.trim()) || !!(loaded.doc && loaded.doc.trim());
  const editable = canEdit && !loaded.archived && loaded.canEdit !== false;

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={[styles.page, phone && { paddingHorizontal: spacing.md, paddingVertical: spacing.md }]}
      testID="project-doc-panel"
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.container}>
        {/* 顶栏：项目名 + 更新时间 + 操作按钮 */}
        <View style={styles.headerRow}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
            <View style={[styles.dotLg, { backgroundColor: loaded.color }]} />
            <Text style={styles.title} numberOfLines={1} testID="project-doc-title">{loaded.name}</Text>
            {loaded.docUpdatedAt ? (
              <Text style={styles.updatedAt} numberOfLines={1}>
                {tr('projDoc.updatedAt', { at: formatUpdatedAt(loaded.docUpdatedAt) })}
              </Text>
            ) : null}
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' }}>
            {!editing && participants.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={openSync}
                style={({ pressed }) => [styles.secondaryBtn, pressed && { opacity: 0.85 }]}
                testID="project-doc-sync-open"
              >
                <Ionicons name="paper-plane-outline" size={13} color={colors.accent} />
                <Text style={styles.secondaryBtnText}>{tr('projDoc.syncBtn', { count: participants.length })}</Text>
              </Pressable>
            ) : null}
            {!editing && editable ? (
              <Pressable
                accessibilityRole="button"
                onPress={startEdit}
                style={({ pressed }) => [styles.primaryBtn, pressed && { opacity: 0.85 }]}
                testID="project-doc-edit"
              >
                <Ionicons name="create-outline" size={13} color={colors.onAccent} />
                <Text style={styles.primaryBtnText}>{hasContent ? tr('projDoc.edit') : tr('projDoc.writeDoc')}</Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        {loaded.parentGoal ? (
          <View style={styles.parentGoalCard} testID="project-doc-parent-goal">
            <Text style={styles.sectionKicker}>{tr('projDoc.parentGoalLabel')}</Text>
            <Text style={styles.parentGoalText}>{loaded.parentGoal}</Text>
          </View>
        ) : null}

        {loading ? (
          <View style={styles.loadingRow} testID="project-doc-loading">
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.muted}>{tr('projDoc.loading')}</Text>
          </View>
        ) : null}
        {loadError ? <Text style={styles.errText} testID="project-doc-load-error">{tr('projDoc.loadFailed', { err: loadError })}</Text> : null}
        {saveError ? <Text style={styles.errText} testID="project-doc-save-error">{saveError}</Text> : null}
        {saveMessage ? <Text style={styles.okText} testID="project-doc-saved">{saveMessage}</Text> : null}
        {syncResult ? <Text style={styles.okText} testID="project-doc-sync-result">{syncResult}</Text> : null}

        {/* 一键同步确认面板 */}
        {syncOpen ? (
          <View style={styles.syncCard} testID="project-doc-sync-card">
            <Text style={styles.syncTitle}>{tr('projDoc.syncConfirm', { count: selectedNodeIds.length })}</Text>
            <View style={styles.nodeChipWrap}>
              {participants.map(node => {
                const picked = selectedNodeIds.includes(node.nodeId);
                return (
                  <Pressable
                    key={node.nodeId}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: picked }}
                    onPress={() => toggleNode(node.nodeId)}
                    style={[styles.nodeChip, picked && styles.nodeChipOn]}
                    testID={`project-doc-sync-node-${node.nodeId}`}
                  >
                    <Ionicons name={picked ? 'checkmark-circle' : 'ellipse-outline'} size={14} color={picked ? colors.accent : colors.textMuted} />
                    <Text style={[styles.nodeChipText, picked && { color: colors.text, fontWeight: weight.strong }]}>{node.alias}</Text>
                    <Text style={styles.nodeChipCount}>{tr('projDoc.taskCount', { count: node.activeTasks })}</Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.xs }}>
              <Pressable accessibilityRole="button" onPress={() => setSyncOpen(false)} style={styles.ghostBtn}>
                <Text style={styles.ghostBtnText}>{tr('projDoc.cancel')}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={syncing || selectedNodeIds.length === 0}
                onPress={() => void handleSync()}
                style={[styles.primaryBtn, (syncing || selectedNodeIds.length === 0) && { opacity: 0.45 }]}
                testID="project-doc-sync-send"
              >
                <Text style={styles.primaryBtnText}>{syncing ? tr('projDoc.syncing') : tr('projDoc.syncSend')}</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* 编辑态 vs 浏览态 */}
        {editing ? (
          <View style={styles.editorCard} testID="project-doc-editor">
            <View style={{ gap: 6 }}>
              <View style={styles.fieldLabelRow}>
                <Text style={styles.fieldLabel}>{tr('projDoc.goalLabel')}</Text>
                <Text style={styles.charCount}>{`${goalDraft.length}/${PROJECT_GOAL_MAX_CHARS}`}</Text>
              </View>
              <TextInput
                value={goalDraft}
                onChangeText={setGoalDraft}
                maxLength={PROJECT_GOAL_MAX_CHARS}
                placeholder={tr('projDoc.goalPlaceholder')}
                placeholderTextColor={colors.textMuted}
                style={styles.goalInput}
                testID="project-doc-goal-input"
              />
            </View>

            <View style={{ gap: 6 }}>
              <View style={styles.fieldLabelRow}>
                <Text style={styles.fieldLabel}>{tr('projDoc.docLabel')}</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                  {!docDraft.trim() ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setDocDraft(DEFAULT_PROJECT_DOC_TEMPLATE)}
                      style={styles.inlineBtn}
                      testID="project-doc-insert-template"
                    >
                      <Text style={styles.linkText}>{tr('projDoc.insertTemplate')}</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setPreview(v => !v)}
                    style={styles.inlineBtn}
                    testID="project-doc-preview-toggle"
                  >
                    <Text style={styles.linkText}>{preview ? tr('projDoc.write') : tr('projDoc.preview')}</Text>
                  </Pressable>
                  <Text style={styles.charCount}>{`${docDraft.length}/${PROJECT_DOC_MAX_CHARS}`}</Text>
                </View>
              </View>
              {preview ? (
                <View style={styles.previewBox} testID="project-doc-preview">
                  <MarkdownMessage>{docDraft || tr('projDoc.docPlaceholder')}</MarkdownMessage>
                </View>
              ) : (
                <TextInput
                  value={docDraft}
                  onChangeText={setDocDraft}
                  multiline
                  maxLength={PROJECT_DOC_MAX_CHARS}
                  placeholder={tr('projDoc.docPlaceholder')}
                  placeholderTextColor={colors.textMuted}
                  textAlignVertical="top"
                  style={styles.docTextarea}
                  testID="project-doc-body-input"
                />
              )}
            </View>

            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.xs }}>
              <Pressable accessibilityRole="button" disabled={saving} onPress={() => setEditing(false)} style={styles.ghostBtn} testID="project-doc-cancel">
                <Text style={styles.ghostBtnText}>{tr('projDoc.cancel')}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={() => void handleSave()}
                style={[styles.primaryBtn, saving && { opacity: 0.5 }]}
                testID="project-doc-save"
              >
                <Text style={styles.primaryBtnText}>{saving ? tr('projDoc.saving') : tr('projDoc.save')}</Text>
              </Pressable>
            </View>
          </View>
        ) : hasContent ? (
          <View style={{ gap: spacing.md }}>
            {loaded.goal ? (
              <View style={styles.goalCard} testID="project-doc-goal-card">
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Ionicons name="flag-outline" size={14} color={colors.accent} />
                  <Text style={styles.goalCardKicker}>{tr('projDoc.goalLabel')}</Text>
                </View>
                <Text style={styles.goalCardText}>{loaded.goal}</Text>
              </View>
            ) : null}
            {loaded.doc && loaded.doc.trim() ? (
              <View style={styles.docBodyCard} testID="project-doc-body">
                <MarkdownMessage>{loaded.doc}</MarkdownMessage>
              </View>
            ) : null}
          </View>
        ) : !loading ? (
          <View style={styles.emptyCard} testID="project-doc-empty">
            <Ionicons name="compass-outline" size={28} color={colors.textMuted} />
            <Text style={styles.emptyTitle}>{tr('projDoc.emptyTitle')}</Text>
            <Text style={styles.emptyHint}>{tr('projDoc.emptyHint')}</Text>
            {editable ? (
              <Pressable accessibilityRole="button" onPress={startEdit} style={[styles.primaryBtn, { marginTop: spacing.xs }]} testID="project-doc-empty-write">
                <Text style={styles.primaryBtnText}>{tr('projDoc.writeDoc')}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* 参与项目节点一览 */}
        <View style={styles.nodesCard} testID="project-doc-nodes">
          <Text style={styles.fieldLabel}>{tr('projDoc.nodesTitle', { count: participants.length })}</Text>
          {participants.length > 0 ? (
            <View style={styles.nodeChipWrap}>
              {participants.map(node => (
                <View key={node.nodeId} style={styles.nodeBadge}>
                  <Ionicons name="hardware-chip-outline" size={13} color={colors.accent} />
                  <Text style={styles.nodeChipText}>{node.alias}</Text>
                  <Text style={styles.nodeChipCount}>{tr('projDoc.taskCount', { count: node.activeTasks })}</Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={styles.muted}>{tr('projDoc.nodesEmpty')}</Text>
          )}
          <Text style={styles.nodesHint}>{tr('projDoc.nodesHint')}</Text>
        </View>
      </View>
    </ScrollView>
  );
}

const makeStyles = () => StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.xs,
    paddingVertical: 7,
    paddingHorizontal: 12,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  bannerCollapsed: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.xs,
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: radius.control,
    backgroundColor: colors.inputBg,
  },
  dot: { width: 8, height: 8, borderRadius: radius.pill, flexShrink: 0 },
  dotLg: { width: 10, height: 10, borderRadius: radius.pill, flexShrink: 0 },
  bannerProjectName: { color: colors.textSecondary, fontSize: ds(12), fontWeight: weight.strong, flex: 1 },
  bannerGoalPrefix: { color: colors.accent, fontWeight: weight.strong },
  bannerGoalText: { color: colors.text, fontSize: ds(12.5), lineHeight: 18 },
  bannerMutedText: { color: colors.textMuted, fontSize: ds(12) },
  bannerAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: radius.item,
    backgroundColor: colors.tonalBg,
  },
  bannerActionText: { color: colors.accent, fontSize: ds(12), fontWeight: weight.strong },
  iconBtn: { padding: 4 },
  linkBtn: { paddingVertical: 2, paddingHorizontal: 4 },
  linkText: { color: colors.accent, fontSize: ds(12), fontWeight: weight.strong },
  page: { paddingHorizontal: spacing.xl, paddingVertical: spacing.lg },
  container: { maxWidth: 860, width: '100%', alignSelf: 'center', gap: spacing.md },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, flexWrap: 'wrap' },
  title: { color: colors.text, fontSize: ds(18), fontWeight: weight.strong },
  updatedAt: { color: colors.textMuted, fontSize: ds(11) },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: radius.control,
    backgroundColor: colors.accent,
  },
  primaryBtnText: { color: colors.onAccent, fontSize: ds(12.5), fontWeight: weight.strong },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
  },
  secondaryBtnText: { color: colors.accent, fontSize: ds(12.5), fontWeight: weight.strong },
  ghostBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostBtnText: { color: colors.textSecondary, fontSize: ds(12.5) },
  inlineBtn: { paddingVertical: 2, paddingHorizontal: 4 },
  parentGoalCard: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: radius.control,
    backgroundColor: colors.inputBg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 2,
  },
  sectionKicker: { color: colors.textMuted, fontSize: ds(11), fontWeight: weight.strong },
  parentGoalText: { color: colors.textSecondary, fontSize: ds(12.5), lineHeight: 18 },
  goalCard: {
    padding: 14,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.tonalBg,
    gap: 6,
  },
  goalCardKicker: { color: colors.accent, fontSize: ds(12), fontWeight: weight.strong },
  goalCardText: { color: colors.text, fontSize: ds(14), lineHeight: 21, fontWeight: weight.strong },
  docBodyCard: {
    padding: 16,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  editorCard: {
    padding: 16,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    gap: spacing.md,
  },
  fieldLabelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  fieldLabel: { color: colors.textSecondary, fontSize: ds(12), fontWeight: weight.strong },
  charCount: { color: colors.textMuted, fontSize: ds(11) },
  goalInput: {
    minHeight: 38,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
    color: colors.text,
    fontSize: ds(13),
  },
  docTextarea: {
    minHeight: 240,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
    color: colors.text,
    fontSize: ds(13),
    lineHeight: 20,
    fontFamily: Platform.OS === 'web' ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : undefined,
  },
  previewBox: {
    minHeight: 200,
    padding: 12,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
  },
  emptyCard: {
    paddingVertical: 32,
    paddingHorizontal: 20,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignItems: 'center',
    gap: 8,
  },
  emptyTitle: { color: colors.text, fontSize: typeScale.body, fontWeight: weight.strong },
  emptyHint: { color: colors.textSecondary, fontSize: ds(12.5), textAlign: 'center', maxWidth: 480, lineHeight: 19 },
  syncCard: {
    padding: 12,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.card,
    gap: 10,
  },
  syncTitle: { color: colors.text, fontSize: ds(13), fontWeight: weight.strong },
  nodesCard: {
    padding: 14,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    gap: 8,
  },
  nodeChipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  nodeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingVertical: 5,
    paddingHorizontal: 9,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
  },
  nodeChipOn: { borderColor: colors.accent, backgroundColor: colors.tonalBg },
  nodeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: radius.item,
    backgroundColor: colors.inputBg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  nodeChipText: { color: colors.textSecondary, fontSize: ds(12) },
  nodeChipCount: { color: colors.textMuted, fontSize: ds(11) },
  nodesHint: { color: colors.textMuted, fontSize: ds(11), lineHeight: 16 },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  muted: { color: colors.textMuted, fontSize: ds(12) },
  errText: { color: colors.failed, fontSize: ds(12.5) },
  okText: { color: colors.accent, fontSize: ds(12.5) },
});
