// #5975 —— 节点代理生命周期审计只读面板（人类可读，旧 Hub 无 node_lifecycle_grants 时不渲染）。
// 两种用法：
//   mode="node"    → 嵌在节点详情「权限」分区底部（可展开/收起，默认读 GET /api/nodes/:id/lifecycle-audit?limit=50）
//   mode="network" → 嵌在事件流页「节点代理审计」标签（整页滚动列表，读 GET /api/node-lifecycle-audit?network_id=...&limit=50）
// 样式约定：所有 colors.* 读取内联（不冻结到模块级 StyleSheet），确保明暗切换即时更新。
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, View } from 'react-native';
import { Text } from './ui-text';
import { Ionicons } from './icons';
import {
  fetchNetworkLifecycleAudit, fetchNodeLifecycleAudit, type HubConfig, type LifecycleAuditRecord,
} from './api';
import './i18n-node-grants';
import { useTranslation } from './i18n-react';
import type { DeptChoice, NodeChoice } from './node-allowlist-model';
import { lifecycleAuditRowView, type LifecycleAuditRowView, type LifecycleAuditTone } from './node-lifecycle-audit-model';
import { colors, radius, spacing, type as typeScale, weight } from './theme';

const toneColor = (tone: LifecycleAuditTone): string => ({
  running: colors.running,
  failed: colors.failed,
  blocked: colors.blocked,
  rest: colors.textSecondary,
})[tone];

function AuditRow({ row }: { row: LifecycleAuditRowView }) {
  const pillColor = toneColor(row.outcomeTone);
  return (
    <View
      testID={`lifecycle-audit-row-${row.key}`}
      style={{
        backgroundColor: colors.subtleFill,
        borderRadius: radius.control,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.sm,
        gap: 4,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' }}>
        <Text style={{ color: colors.text, fontSize: typeScale.small, fontWeight: weight.strong }}>{row.operationLabel}</Text>
        <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill, backgroundColor: pillColor + '22' }}>
          <Text style={{ color: pillColor, fontSize: typeScale.caption, fontWeight: weight.strong }}>{row.outcomeLabel}</Text>
        </View>
        <View style={{ flex: 1, minWidth: spacing.xs }} />
        <Text style={{ color: colors.textMuted, fontSize: typeScale.caption }}>{row.timeText}</Text>
      </View>
      <Text style={{ color: colors.text, fontSize: typeScale.small, lineHeight: 18 }}>{row.actorTargetLine}</Text>
      {row.granterLine || row.grantSummary ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
          {row.granterLine ? <Text style={{ color: colors.textSecondary, fontSize: typeScale.caption }}>{row.granterLine}</Text> : null}
          {row.grantSummary ? <Text style={{ color: colors.textMuted, fontSize: typeScale.caption }}>{row.grantSummary}</Text> : null}
        </View>
      ) : null}
      {row.reasonLine ? (
        <Text style={{ color: row.outcomeTone === 'failed' ? colors.failed : colors.textSecondary, fontSize: typeScale.caption, lineHeight: 16 }}>
          {row.reasonLine}
        </Text>
      ) : null}
    </View>
  );
}

const NODE_AUDIT_PREVIEW_LIMIT = 3;

export default function NodeLifecycleAuditCard({
  cfg,
  mode,
  nodeId,
  depts = [],
  nodes = [],
  compact = false,
  limit = 50,
}: {
  cfg: HubConfig;
  mode: 'node' | 'network';
  nodeId?: string;
  depts?: readonly DeptChoice[];
  nodes?: readonly NodeChoice[];
  compact?: boolean;
  limit?: number;
}) {
  const { t } = useTranslation();
  // 节点详情页默认收起，避免撑长首屏；事件流页作为独立标签默认展开。
  const [open, setOpen] = useState(mode === 'network');
  const [showAll, setShowAll] = useState(false);
  const [loading, setLoading] = useState(false);
  const [audits, setAudits] = useState<LifecycleAuditRecord[] | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [errorText, setErrorText] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setErrorStatus(null);
    setErrorText('');
    const res = mode === 'node' && nodeId
      ? await fetchNodeLifecycleAudit(cfg, nodeId, limit)
      : await fetchNetworkLifecycleAudit(cfg, { nodeId, limit });
    setLoading(false);
    if (!res.ok) {
      setAudits([]);
      setErrorStatus(res.status);
      if (res.status === 404) {
        // 旧 Hub 无此接口 ⇒ 静默隐藏区块，不报错。
        setErrorText('');
        return;
      }
      setErrorText(res.status === 403 ? t('nodeLifecycleAudit.forbidden') : t('nodeLifecycleAudit.error', { error: res.message || res.error }));
      return;
    }
    setAudits(res.audits);
  }, [cfg, mode, nodeId, limit, t]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  // 旧 Hub / 灰度期间接口 404：自动隐藏整块审计区，不报错也不破坏现有权限页。
  if (errorStatus === 404) return null;

  const rows = (audits ?? []).map(rec => lifecycleAuditRowView(rec, depts, nodes));
  const nodeRows = showAll ? rows : rows.slice(0, NODE_AUDIT_PREVIEW_LIMIT);

  if (mode === 'network') {
    return (
      <View style={{ flex: 1 }} testID="network-lifecycle-audit-panel">
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.lg, paddingTop: spacing.md, paddingBottom: spacing.sm, gap: spacing.sm }}>
          <Text style={{ flex: 1, color: colors.textMuted, fontSize: typeScale.small, lineHeight: 17 }}>{t('nodeLifecycleAudit.hint')}</Text>
          <Pressable
            accessibilityRole="button"
            testID="lifecycle-audit-refresh"
            disabled={loading}
            onPress={() => void load()}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: radius.control, borderWidth: 1, borderColor: colors.border, opacity: loading ? 0.5 : 1 }}
          >
            <Ionicons name="refresh-outline" size={14} color={colors.accent} />
            <Text style={{ color: colors.accent, fontSize: typeScale.caption, fontWeight: weight.strong }}>{t('nodeLifecycleAudit.refresh')}</Text>
          </Pressable>
        </View>
        {loading && audits === null ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl }} testID="lifecycle-audit-loading">
            <ActivityIndicator color={colors.accent} />
            <Text style={{ color: colors.textMuted, fontSize: typeScale.small, marginTop: spacing.sm }}>{t('nodeLifecycleAudit.loading')}</Text>
          </View>
        ) : errorText ? (
          <View style={{ padding: spacing.lg }} testID="lifecycle-audit-error">
            <Text style={{ color: errorStatus === 403 ? colors.textSecondary : colors.failed, fontSize: typeScale.small, lineHeight: 18 }}>{errorText}</Text>
          </View>
        ) : rows.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.xs }} testID="lifecycle-audit-empty">
            <Ionicons name="shield-outline" size={32} color={colors.textMuted} />
            <Text style={{ color: colors.textSecondary, fontSize: typeScale.small }}>{t('nodeLifecycleAudit.empty')}</Text>
          </View>
        ) : (
          <FlatList
            data={rows}
            keyExtractor={item => item.key}
            testID="lifecycle-audit-list"
            contentContainerStyle={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, gap: spacing.sm }}
            renderItem={({ item }) => <AuditRow row={item} />}
          />
        )}
      </View>
    );
  }

  // mode === 'node': 节点详情「权限」分区里的只读可折叠审计卡
  return (
    <View style={{ backgroundColor: colors.card, borderRadius: radius.surface, overflow: 'hidden' }} testID="node-lifecycle-audit-card">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        testID="node-lifecycle-audit-toggle"
        onPress={() => setOpen(v => !v)}
        style={({ pressed }) => [
          { minHeight: compact ? 52 : 44, flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.lg },
          pressed && { backgroundColor: colors.rowHover },
        ]}
      >
        <Ionicons name="document-text-outline" size={18} color={colors.accent} />
        <Text style={{ flex: 1, color: colors.text, fontSize: typeScale.body }}>{t('nodeLifecycleAudit.title')}</Text>
        {audits && audits.length > 0 ? (
          <Text style={{ color: colors.textMuted, fontSize: typeScale.small }}>{t('nodeLifecycleAudit.count', { count: audits.length })}</Text>
        ) : null}
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={colors.textMuted} />
      </Pressable>
      {open ? (
        <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, gap: spacing.sm }} testID="node-lifecycle-audit-body">
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
            <Text style={{ flex: 1, color: colors.textMuted, fontSize: typeScale.small, lineHeight: 18 }}>{t('nodeLifecycleAudit.hint')}</Text>
            <Pressable
              accessibilityRole="button"
              testID="lifecycle-audit-refresh"
              disabled={loading}
              onPress={() => void load()}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: radius.control, borderWidth: 1, borderColor: colors.border, opacity: loading ? 0.5 : 1 }}
            >
              <Ionicons name="refresh-outline" size={13} color={colors.accent} />
              <Text style={{ color: colors.accent, fontSize: typeScale.caption, fontWeight: weight.strong }}>{t('nodeLifecycleAudit.refresh')}</Text>
            </Pressable>
          </View>
          {loading ? (
            <ActivityIndicator size="small" color={colors.accent} testID="lifecycle-audit-loading" />
          ) : errorText ? (
            <Text testID="lifecycle-audit-error" style={{ color: errorStatus === 403 ? colors.textSecondary : colors.failed, fontSize: typeScale.small, lineHeight: 18 }}>
              {errorText}
            </Text>
          ) : rows.length === 0 ? (
            <Text testID="lifecycle-audit-empty" style={{ color: colors.textSecondary, fontSize: typeScale.small }}>
              {t('nodeLifecycleAudit.empty')}
            </Text>
          ) : (
            <View style={{ gap: spacing.xs }} testID="lifecycle-audit-list">
              {nodeRows.map(row => <AuditRow key={row.key} row={row} />)}
              {rows.length > NODE_AUDIT_PREVIEW_LIMIT ? (
                <Pressable
                  accessibilityRole="button"
                  testID="lifecycle-audit-show-all"
                  onPress={() => setShowAll(v => !v)}
                  style={{ alignSelf: 'flex-start', paddingVertical: 4 }}
                >
                  <Text style={{ color: colors.accent, fontSize: typeScale.small, fontWeight: weight.strong }}>
                    {showAll ? t('nodeLifecycleAudit.showLess') : t('nodeLifecycleAudit.showAll', { count: rows.length })}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
