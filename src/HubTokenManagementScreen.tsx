import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { fetchSecretGrants, type HubConfig } from './api';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import { PANE_BACK_TEST_ID } from './pane-header';
import './i18n-chat';
import { deleteHubToken, readHubTokenMetadata, readHubTokenNames, saveHubTokenDescription, saveHubTokenGroup, saveHubTokenWithStatus } from './hub-token-management-api';
import {
  descriptionLooksLikeSecret,
  hubTokenInput,
  MAX_HUB_TOKEN_DESCRIPTION_LEN,
  normalizeHubTokenDescription,
  summarizeAffectedGrantTargets,
  type AffectedGrantTargetsSummary,
} from './hub-token-management';
import {
  ALL_GROUPS_FILTER,
  MAX_SECRET_GROUP_CODEPOINTS,
  UNGROUPED_FILTER,
  findSimilarGroupName,
  validateSecretGroupInput,
} from './secret-group-batch';
import { confusableSecretGroups, confusableSecretName, isInConfusableGroup } from './secret-name-hints';
import { providerWriteTransportAllowed, providerHttpWarning } from './daemon-provider-management-api';
import { buttonStyle, buttonTextStyle } from './elevation';
import { currentNetworkRow } from './user-admin';
import { fetchAuthMe } from './user-admin-api';
import { useTranslation } from './i18n-react';
import './i18n-hub-token-management';
import './i18n-provider-management';
import { colors, onThemeChange, spacing, radius, type } from './theme';

export default function HubTokenManagementScreen({ cfg, onBack }: { cfg: HubConfig; onBack?: () => void }) {
  return <HubTokenPage key={JSON.stringify([cfg.serverUrl, cfg.networkId, cfg.token])} cfg={cfg} onBack={onBack} />;
}
function HubTokenPage({ cfg, onBack }: { cfg: HubConfig; onBack?: () => void }) {
  const { t } = useTranslation(); const wide = useWindowDimensions().width >= 1000;
  const [names, setNames] = useState<string[] | null>(null);
  const [ownerState, setOwnerState] = useState<'loading' | 'owner' | 'not_owner' | 'legacy_unknown' | 'error'>('loading');
  const canDelete = ownerState === 'owner';
  const canWrite = ownerState === 'owner' || ownerState === 'legacy_unknown';
  const [descriptions, setDescriptions] = useState<Record<string, string>>({});
  const [groups, setGroups] = useState<Record<string, string>>({});
  const [groupSupported, setGroupSupported] = useState(false);
  const [groupFilter, setGroupFilter] = useState<string>(ALL_GROUPS_FILTER);
  const [key, setKey] = useState(''); const [value, setValue] = useState(''); const [description, setDescription] = useState(''); const [groupInput, setGroupInput] = useState('');
  const [editingDescKey, setEditingDescKey] = useState<string | null>(null);
  const [editingDescValue, setEditingDescValue] = useState('');
  const [editingGroupKey, setEditingGroupKey] = useState<string | null>(null);
  const [editingGroupValue, setEditingGroupValue] = useState('');
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [, setThemeTick] = useState(0);
  useEffect(() => onThemeChange(() => setThemeTick(n => n + 1)), []);
  const [deleteAffected, setDeleteAffected] = useState<
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'loaded'; summary: AffectedGrantTargetsSummary }
    | { kind: 'unavailable' }
  >({ kind: 'idle' });
  const [showDeleteMore, setShowDeleteMore] = useState(false);
  const [loading, setLoading] = useState(true); const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(''); const [noteText, setNoteText] = useState('');
  const current = useRef<AbortController | null>(null); const locked = useRef(false); const live = useRef(true);
  const secure = providerWriteTransportAllowed(cfg.serverUrl);
  // 只差大小写/下划线的名字（TM_PAT 与 TMPAT）会让人以为在加一个新钥匙：标出来，让人自己确认。
  const confusableGroups = useMemo(() => confusableSecretGroups(names ?? []), [names]);
  const formDescLeak = useMemo(() => descriptionLooksLikeSecret(description), [description]);
  const formDescTooLong = (normalizeHubTokenDescription(description)?.length ?? 0) > MAX_HUB_TOKEN_DESCRIPTION_LEN;
  const inlineDescLeak = useMemo(() => descriptionLooksLikeSecret(editingDescValue), [editingDescValue]);
  const inlineDescTooLong = (normalizeHubTokenDescription(editingDescValue)?.length ?? 0) > MAX_HUB_TOKEN_DESCRIPTION_LEN;
  const existingGroupNames = useMemo(
    () => [...new Set(Object.values(groups).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [groups],
  );
  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>();
    let ungrouped = 0;
    for (const name of names ?? []) {
      const g = groups[name];
      if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
      else ungrouped++;
    }
    return { counts, ungrouped };
  }, [groups, names]);
  const visibleNames = useMemo(() => {
    if (!names) return null;
    if (!groupSupported || groupFilter === ALL_GROUPS_FILTER) return names;
    if (groupFilter === UNGROUPED_FILTER) return names.filter(n => !groups[n]);
    return names.filter(n => groups[n] === groupFilter);
  }, [groupFilter, groupSupported, groups, names]);
  const formGroupValidation = useMemo(() => validateSecretGroupInput(groupInput), [groupInput]);
  const formGroupSimilar = useMemo(
    () => (groupSupported ? findSimilarGroupName(groupInput, existingGroupNames) : null),
    [existingGroupNames, groupInput, groupSupported],
  );
  const inlineGroupValidation = useMemo(() => validateSecretGroupInput(editingGroupValue), [editingGroupValue]);
  const inlineGroupSimilar = useMemo(
    () => (groupSupported ? findSimilarGroupName(editingGroupValue, existingGroupNames) : null),
    [editingGroupValue, existingGroupNames, groupSupported],
  );
  const refresh = async () => {
    if (locked.current) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    setLoading(true); setNames(null); setConfirmDelete(null); setEditingDescKey(null); setEditingGroupKey(null); setOpenMenuKey(null); setNote(''); setNoteText('');
    const [rows, meta] = await Promise.all([
      readHubTokenNames(cfg, ctrl.signal),
      readHubTokenMetadata(cfg),
    ]);
    if (!live.current || ctrl.signal.aborted) return;
    setNames(rows); setDescriptions(meta.descriptions); setGroups(meta.groups); setGroupSupported(meta.groupSupported); setLoading(false); if (rows === null) setNote('hubToken.failed');
  };
  useEffect(() => { live.current = true; void refresh(); return () => { live.current = false; current.current?.abort(); }; }, []);
  useEffect(() => {
    let active = true;
    setOwnerState('loading');
    void fetchAuthMe(cfg).then(me => {
      if (!active) return;
      const netId = cfg.networkId || (typeof me.current_network === 'string' ? me.current_network : me.current_network?.network_id);
      const row = currentNetworkRow(me, netId);
      if (row?.member_role) setOwnerState(row.member_role === 'owner' ? 'owner' : 'not_owner');
      else setOwnerState('legacy_unknown');
    }).catch(() => {
      if (active) setOwnerState('error');
    });
    return () => { active = false; };
  }, [cfg.serverUrl, cfg.token, cfg.networkId]);
  useEffect(() => {
    if (!confirmDelete || !canDelete) {
      setDeleteAffected({ kind: 'idle' });
      return;
    }
    let cancelled = false;
    setDeleteAffected({ kind: 'loading' });
    void fetchSecretGrants(cfg, { key: confirmDelete }).then(res => {
      if (cancelled) return;
      if (res.ok) {
        setDeleteAffected({ kind: 'loaded', summary: summarizeAffectedGrantTargets(res.grants) });
      } else {
        setDeleteAffected({ kind: 'unavailable' });
      }
    }).catch(() => {
      if (!cancelled) setDeleteAffected({ kind: 'unavailable' });
    });
    return () => { cancelled = true; };
  }, [confirmDelete, canDelete, cfg.serverUrl, cfg.token, cfg.networkId]);
  const save = async () => {
    const parsed = hubTokenInput(key, value);
    if (locked.current || !secure || !canWrite || names === null || !parsed || formDescLeak || formDescTooLong) return;
    if (groupSupported && !formGroupValidation.ok) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    locked.current = true; setBusy(true); setConfirmDelete(null); setEditingDescKey(null); setEditingGroupKey(null); setOpenMenuKey(null); setNote('hubToken.saving'); setNoteText('');
    let captured = value; setValue('');
    const nextDesc = normalizeHubTokenDescription(description);
    const prevDesc = descriptions[parsed.key] ?? null;
    const nextGroup = groupSupported && formGroupValidation.ok ? formGroupValidation.normalized : null;
    const prevGroup = groups[parsed.key] ?? null;
    try {
      const saveRes = await saveHubTokenWithStatus(cfg, parsed.key, captured, ctrl.signal);
      if (!live.current || ctrl.signal.aborted) return;
      if (!saveRes.ok) {
        if (saveRes.code === 'description_contains_secret') {
          setNote('');
          setNoteText(
            saveRes.conflictKey
              ? t('hubToken.saveBlockedByDescriptionKey', { name: saveRes.conflictKey })
              : t('hubToken.saveBlockedByDescription'),
          );
        } else if (saveRes.code === 'vault_unavailable') {
          setNote('hubToken.vaultUnavailable');
        } else {
          setNote('hubToken.failed');
        }
        return;
      }
      setNames(saveRes.names);
      const warnings: string[] = [];
      if (nextDesc !== prevDesc) {
        const metaRes = await saveHubTokenDescription(cfg, parsed.key, description, ctrl.signal);
        if (!live.current || ctrl.signal.aborted) return;
        if (metaRes.ok) {
          setDescriptions(prev => {
            const copy = { ...prev };
            if (metaRes.description) copy[parsed.key] = metaRes.description;
            else delete copy[parsed.key];
            return copy;
          });
        } else {
          warnings.push(
            metaRes.code === 'unsupported'
              ? t('hubToken.savedDescriptionUnsupported')
              : t('hubToken.savedDescriptionWarn', { reason: metaRes.error }),
          );
        }
      }
      if (groupSupported && nextGroup !== prevGroup) {
        const grpRes = await saveHubTokenGroup(cfg, parsed.key, nextGroup, ctrl.signal);
        if (!live.current || ctrl.signal.aborted) return;
        if (grpRes.ok) {
          setGroups(prev => {
            const copy = { ...prev };
            if (grpRes.group_name) copy[parsed.key] = grpRes.group_name;
            else delete copy[parsed.key];
            return copy;
          });
        } else {
          warnings.push(
            grpRes.code === 'unsupported'
              ? t('hubToken.savedGroupUnsupported')
              : t('hubToken.savedGroupWarn', { reason: grpRes.error }),
          );
        }
      } else if (!groupSupported) {
        // 首次录入密钥时再探一次元数据，若为新 Hub 即可立即解锁分组展示。
        void readHubTokenMetadata(cfg).then(meta => {
          if (!live.current) return;
          setGroupSupported(meta.groupSupported);
          if (meta.groupSupported) setGroups(meta.groups);
        });
      }
      if (warnings.length > 0) {
        setNote('');
        setNoteText(warnings.join(' '));
      } else {
        setNote('hubToken.saved');
      }
    } finally { captured = ''; locked.current = false; if (live.current) setBusy(false); }
  };
  const saveInlineDescription = async (targetName: string) => {
    if (locked.current || !secure || !canDelete || inlineDescLeak || inlineDescTooLong) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    locked.current = true; setBusy(true); setNote('hubToken.savingDescription'); setNoteText('');
    try {
      const res = await saveHubTokenDescription(cfg, targetName, editingDescValue, ctrl.signal);
      if (!live.current || ctrl.signal.aborted) return;
      if (res.ok) {
        setDescriptions(prev => {
          const copy = { ...prev };
          if (res.description) copy[targetName] = res.description;
          else delete copy[targetName];
          return copy;
        });
        if (key.trim() === targetName) setDescription(res.description ?? '');
        setEditingDescKey(null);
        setNote('');
        setNoteText(res.description
          ? t('hubToken.descriptionSaved', { name: targetName })
          : t('hubToken.descriptionCleared', { name: targetName }));
      } else {
        setNote('');
        setNoteText(res.error);
      }
    } finally { locked.current = false; if (live.current) setBusy(false); }
  };
  const saveInlineGroup = async (targetName: string, overrideValue?: string) => {
    const rawVal = overrideValue !== undefined ? overrideValue : editingGroupValue;
    const validated = validateSecretGroupInput(rawVal);
    if (locked.current || !secure || !canDelete || !groupSupported || !validated.ok) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    locked.current = true; setBusy(true); setNote('hubToken.savingGroup'); setNoteText('');
    try {
      const res = await saveHubTokenGroup(cfg, targetName, validated.normalized, ctrl.signal);
      if (!live.current || ctrl.signal.aborted) return;
      if (res.ok) {
        setGroups(prev => {
          const copy = { ...prev };
          if (res.group_name) copy[targetName] = res.group_name;
          else delete copy[targetName];
          return copy;
        });
        if (key.trim() === targetName) setGroupInput(res.group_name ?? '');
        setEditingGroupKey(null);
        setNote('');
        setNoteText(res.group_name
          ? t('hubToken.groupSaved', { name: targetName, group: res.group_name })
          : t('hubToken.groupCleared', { name: targetName }));
      } else {
        setNote('');
        setNoteText(res.error);
      }
    } finally { locked.current = false; if (live.current) setBusy(false); }
  };
  const remove = async (targetName: string) => {
    if (locked.current || !secure || !canDelete || names === null) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    locked.current = true; setBusy(true); setConfirmDelete(null); setEditingDescKey(null); setEditingGroupKey(null); setOpenMenuKey(null); setNote('hubToken.deleting'); setNoteText('');
    try {
      const res = await deleteHubToken(cfg, targetName, ctrl.signal);
      if (!live.current || ctrl.signal.aborted) return;
      if (res.ok) {
        setNames(prev => (res.names !== null ? res.names : prev ? prev.filter(n => n !== targetName) : prev));
        setDescriptions(prev => { const copy = { ...prev }; delete copy[targetName]; return copy; });
        setGroups(prev => { const copy = { ...prev }; delete copy[targetName]; return copy; });
        if (key.trim() === targetName) { setKey(''); setValue(''); setDescription(''); setGroupInput(''); }
        setNote('');
        setNoteText(
          res.refreshFailed
            ? t('hubToken.deletedRefreshFailed', { name: targetName })
            : res.revoked_grants > 0
              ? t('hubToken.deletedWithGrants', { name: targetName, revoked: String(res.revoked_grants), notified: String(res.notified_count) })
              : t('hubToken.deleted', { name: targetName }),
        );
      } else {
        setNote('');
        setNoteText(res.error);
      }
    } finally { locked.current = false; if (live.current) setBusy(false); }
  };
  const button = (label: string, press: () => void, disabled = false, primary = false, testID?: string) =>
    <Pressable testID={testID} accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={press}
      style={[buttonStyle(primary ? 'primary' : 'secondary'), disabled && { opacity: .45 }]}>
      <Text style={buttonTextStyle(primary ? 'primary' : 'secondary')}>{t(label)}</Text>
    </Pressable>;
  const card = { flex: 1, backgroundColor: colors.card, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.md };
  const inputStyle = (id: string, invalid = false, compact = false) => ({
    color: colors.text,
    backgroundColor: compact ? colors.card : colors.inputBg,
    borderRadius: compact ? radius.sm : radius.md,
    paddingHorizontal: compact ? spacing.sm : spacing.md,
    paddingVertical: compact ? 8 : spacing.md,
    borderWidth: 1,
    borderColor: invalid ? colors.failed : focusedField === id ? colors.accent : colors.border,
    outlineStyle: 'none',
  }) as any;
  const pillText = (active: boolean, fontSize = type.small) => ({
    fontSize,
    lineHeight: fontSize + 4,
    includeFontPadding: false,
    color: active ? colors.accent : colors.textSecondary,
    fontWeight: active ? ('600' as const) : ('400' as const),
  });
  const statusDisplay = noteText || (note ? t(note) : '');
  return <ScrollView testID="hub-tokens-real" style={{ flex: 1, backgroundColor: colors.bg }} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
    contentContainerStyle={{ padding: spacing.xl, gap: spacing.lg }}>
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.md }}>
      {onBack ? <Pressable testID={PANE_BACK_TEST_ID} accessibilityRole="button" accessibilityLabel={t('chat.back')} onPress={onBack} hitSlop={8}>
        <Ionicons name="chevron-back" size={24} color={colors.text} />
      </Pressable> : null}
      <Text style={{ flex: 1, color: colors.text, fontSize: type.title, fontWeight: '600' }}>{t(onBack ? 'hubToken.entryVault' : 'hubToken.title')}</Text>
      {button('hubToken.refresh', () => void refresh(), busy, false, 'hub-token-refresh')}
    </View>
    <Text style={{ color: colors.textSecondary }}>{t('hubToken.boundary')}</Text>
    {ownerState === 'not_owner' && <Text testID="hub-token-owner-only-notice" style={{ color: colors.textSecondary }}>{t('hubToken.ownerOnlyNotice')}</Text>}
    {!secure && <Text style={{ color: colors.failed }}>{t('providerManagement.insecure')}</Text>}
    {providerHttpWarning(cfg.serverUrl) && <Text testID="hub-token-http-advisory" style={{ color: colors.textSecondary }}>{t('providerManagement.httpWarning')}</Text>}
    {!!statusDisplay && <Text testID="hub-token-status" accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{statusDisplay}</Text>}
    <View style={{ flexDirection: wide ? 'row' : 'column', gap: spacing.lg }}>
      <View style={card}>
        <Text style={{ color: colors.text, fontSize: type.title }}>{t('hubToken.catalog')}</Text>
        {groupSupported && names && names.length > 0 ? (
          <View testID="hub-token-group-filters" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
            {[
              { id: ALL_GROUPS_FILTER, label: `${t('hubToken.groupAll')} (${names.length})` },
              ...existingGroupNames.map(g => ({ id: g, label: `${g} (${groupCounts.counts.get(g) ?? 0})` })),
              ...(groupCounts.ungrouped > 0 ? [{ id: UNGROUPED_FILTER, label: `${t('hubToken.groupUngrouped')} (${groupCounts.ungrouped})` }] : []),
            ].map(chip => {
              const active = groupFilter === chip.id;
              return (
                <Pressable
                  key={chip.id}
                  testID={`hub-token-group-filter-${chip.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setGroupFilter(chip.id)}
                  style={{
                    minHeight: 28,
                    paddingHorizontal: 11,
                    paddingVertical: 4,
                    borderRadius: radius.pill,
                    borderWidth: 1,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor: active ? colors.tonalBg : colors.card,
                    justifyContent: 'center',
                    alignItems: 'center',
                  }}
                >
                  <Text style={pillText(active)}>
                    {chip.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        {loading ? <ActivityIndicator color={colors.accent} /> : names?.length === 0 ? <Text style={{ color: colors.textSecondary }}>{t('hubToken.empty')}</Text> : null}
        {visibleNames?.map(name => <View key={name} testID={`hub-token-row-${name}`} style={{ padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.inputBg, gap: spacing.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm }}>
            <View style={{ flex: 1, minWidth: 120, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.xs }}>
              <Text style={{ color: colors.text, fontWeight: '600', fontSize: type.body, lineHeight: 20, includeFontPadding: false }}>{name}</Text>
              {groupSupported && groups[name] ? (
                <View testID={`hub-token-group-badge-${name}`} style={{ minHeight: 22, paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: colors.tonalBg, justifyContent: 'center', alignItems: 'center' }}>
                  <Text style={{ color: colors.accent, fontSize: 11, lineHeight: 15, fontWeight: '500', includeFontPadding: false }}>{groups[name]}</Text>
                </View>
              ) : null}
            </View>
            {canWrite ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexShrink: 0 }}>
                <Pressable
                  testID={`hub-token-replace-${name}`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: busy }}
                  disabled={busy}
                  onPress={() => {
                    setConfirmDelete(null);
                    setEditingDescKey(null);
                    setEditingGroupKey(null);
                    setOpenMenuKey(null);
                    setKey(name);
                    setValue('');
                    setDescription(descriptions[name] ?? '');
                    setGroupInput(groups[name] ?? '');
                  }}
                  style={{
                    minHeight: 30,
                    paddingHorizontal: 11,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.card,
                    justifyContent: 'center',
                    alignItems: 'center',
                    opacity: busy ? 0.45 : 1,
                  }}
                >
                  <Text style={{ color: colors.text, fontSize: type.small, lineHeight: 17, fontWeight: '500', includeFontPadding: false }}>
                    {t('hubToken.replace')}
                  </Text>
                </Pressable>
                {canDelete ? (
                  <Pressable
                    testID={`hub-token-more-${name}`}
                    accessibilityRole="button"
                    accessibilityLabel={t('hubToken.more')}
                    accessibilityState={{ expanded: openMenuKey === name, disabled: busy || !secure }}
                    disabled={busy || !secure}
                    onPress={() => setOpenMenuKey(cur => (cur === name ? null : name))}
                    style={{
                      width: 32,
                      height: 30,
                      borderRadius: radius.sm,
                      borderWidth: 1,
                      borderColor: openMenuKey === name ? colors.accent : colors.border,
                      backgroundColor: openMenuKey === name ? colors.tonalBg : colors.card,
                      justifyContent: 'center',
                      alignItems: 'center',
                      opacity: busy || !secure ? 0.45 : 1,
                    }}
                  >
                    <Text style={{ color: openMenuKey === name ? colors.accent : colors.textSecondary, fontSize: 15, lineHeight: 16, fontWeight: '600', includeFontPadding: false }}>
                      ⋯
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
          {descriptions[name] ? (
            <Text testID={`hub-token-desc-${name}`} style={{ color: colors.textSecondary, fontSize: type.small, lineHeight: 18 }}>{descriptions[name]}</Text>
          ) : null}
          {isInConfusableGroup(name, confusableGroups) ? (
            <Text testID={`hub-token-confusable-row-${name}`} style={{ color: colors.blocked, fontSize: 12 }}>{t('hubToken.confusableRow')}</Text>
          ) : null}
          {canDelete && openMenuKey === name ? (
            <View
              testID={`hub-token-menu-${name}`}
              style={{
                alignSelf: 'flex-end',
                minWidth: 156,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.card,
                overflow: 'hidden',
              }}
            >
              {groupSupported ? (
                <Pressable
                  testID={`hub-token-edit-group-${name}`}
                  accessibilityRole="button"
                  disabled={busy || !secure}
                  onPress={() => {
                    setOpenMenuKey(null);
                    setConfirmDelete(null);
                    setEditingDescKey(null);
                    setEditingGroupKey(cur => {
                      if (cur === name) return null;
                      setEditingGroupValue(groups[name] ?? '');
                      return name;
                    });
                  }}
                  style={{ paddingHorizontal: 12, paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.border }}
                >
                  <Text style={{ color: colors.text, fontSize: type.small, lineHeight: 18 }}>{t('hubToken.editGroup')}</Text>
                </Pressable>
              ) : null}
              <Pressable
                testID={`hub-token-edit-desc-${name}`}
                accessibilityRole="button"
                disabled={busy || !secure}
                onPress={() => {
                  setOpenMenuKey(null);
                  setConfirmDelete(null);
                  setEditingGroupKey(null);
                  setEditingDescKey(cur => {
                    if (cur === name) return null;
                    setEditingDescValue(descriptions[name] ?? '');
                    return name;
                  });
                }}
                style={{ paddingHorizontal: 12, paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.border }}
              >
                <Text style={{ color: colors.text, fontSize: type.small, lineHeight: 18 }}>{t('hubToken.editDescription')}</Text>
              </Pressable>
              <Pressable
                testID={`hub-token-delete-${name}`}
                accessibilityRole="button"
                disabled={busy || !secure}
                onPress={() => {
                  setOpenMenuKey(null);
                  setShowDeleteMore(false);
                  setEditingDescKey(null);
                  setEditingGroupKey(null);
                  setConfirmDelete(cur => cur === name ? null : name);
                }}
                style={{ paddingHorizontal: 12, paddingVertical: 9 }}
              >
                <Text style={{ color: colors.failed, fontSize: type.small, lineHeight: 18, fontWeight: '500' }}>{t('hubToken.delete')}</Text>
              </Pressable>
            </View>
          ) : null}
          {canDelete && groupSupported && editingGroupKey === name ? (
            <View testID={`hub-token-group-editor-${name}`} style={{ gap: spacing.xs, paddingTop: spacing.xs, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Text style={{ color: colors.textSecondary, fontSize: 12 }}>{t('hubToken.group')}</Text>
              {existingGroupNames.length > 0 ? (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
                  {existingGroupNames.map(g => {
                    const selected = editingGroupValue.trim() === g;
                    return (
                      <Pressable
                        key={g}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => setEditingGroupValue(g)}
                        style={{
                          minHeight: 26,
                          paddingHorizontal: 10,
                          paddingVertical: 3,
                          borderRadius: radius.pill,
                          borderWidth: 1,
                          borderColor: selected ? colors.accent : colors.border,
                          backgroundColor: selected ? colors.tonalBg : colors.card,
                          justifyContent: 'center',
                          alignItems: 'center',
                        }}
                      >
                        <Text style={pillText(selected, 12)}>{g}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              <TextInput
                testID={`hub-token-group-input-${name}`}
                value={editingGroupValue}
                onChangeText={setEditingGroupValue}
                onFocus={() => setFocusedField(`inline-group-${name}`)}
                onBlur={() => setFocusedField(cur => (cur === `inline-group-${name}` ? null : cur))}
                placeholder={t('hubToken.groupPlaceholder')}
                placeholderTextColor={colors.textMuted}
                editable={!busy}
                maxLength={MAX_SECRET_GROUP_CODEPOINTS + 16}
                style={inputStyle(`inline-group-${name}`, !inlineGroupValidation.ok, true)}
              />
              {!inlineGroupValidation.ok ? (
                <Text testID={`hub-token-group-error-${name}`} style={{ color: colors.failed, fontSize: 12 }}>{inlineGroupValidation.message}</Text>
              ) : inlineGroupSimilar ? (
                <Pressable testID={`hub-token-group-similar-${name}`} onPress={() => setEditingGroupValue(inlineGroupSimilar)}>
                  <Text style={{ color: colors.blocked, fontSize: 12 }}>{t('hubToken.groupSimilarHint', { name: inlineGroupSimilar })}</Text>
                </Pressable>
              ) : null}
              <View style={{ flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' }}>
                {button('hubToken.saveGroup', () => void saveInlineGroup(name), busy || !secure || !inlineGroupValidation.ok, true, `hub-token-group-save-${name}`)}
                {groups[name] ? button('hubToken.clearGroup', () => void saveInlineGroup(name, ''), busy || !secure, false, `hub-token-group-clear-${name}`) : null}
                {button('hubToken.deleteCancel', () => setEditingGroupKey(null), busy, false, `hub-token-group-cancel-${name}`)}
              </View>
            </View>
          ) : null}
          {canDelete && editingDescKey === name ? (
            <View testID={`hub-token-desc-editor-${name}`} style={{ gap: spacing.xs, paddingTop: spacing.xs, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Text style={{ color: colors.textSecondary, fontSize: 12 }}>{t('hubToken.description')}</Text>
              <TextInput
                testID={`hub-token-desc-input-${name}`}
                value={editingDescValue}
                onChangeText={setEditingDescValue}
                onFocus={() => setFocusedField(`inline-desc-${name}`)}
                onBlur={() => setFocusedField(cur => (cur === `inline-desc-${name}` ? null : cur))}
                placeholder={t('hubToken.descriptionPlaceholder')}
                placeholderTextColor={colors.textMuted}
                editable={!busy}
                maxLength={MAX_HUB_TOKEN_DESCRIPTION_LEN + 20}
                style={inputStyle(`inline-desc-${name}`, inlineDescLeak || inlineDescTooLong, true)}
              />
              {inlineDescLeak ? (
                <Text testID={`hub-token-desc-leak-${name}`} style={{ color: colors.failed, fontSize: 12 }}>{t('hubToken.descriptionLeakWarning')}</Text>
              ) : inlineDescTooLong ? (
                <Text style={{ color: colors.failed, fontSize: 12 }}>{t('hubToken.descriptionTooLong')}</Text>
              ) : null}
              <View style={{ flexDirection: 'row', gap: spacing.sm }}>
                {button('hubToken.saveDescription', () => void saveInlineDescription(name), busy || !secure || inlineDescLeak || inlineDescTooLong, true, `hub-token-desc-save-${name}`)}
                {button('hubToken.deleteCancel', () => setEditingDescKey(null), busy, false, `hub-token-desc-cancel-${name}`)}
              </View>
            </View>
          ) : null}
          {canDelete && confirmDelete === name ? (
            <View testID={`hub-token-delete-confirm-box-${name}`} style={{ gap: spacing.xs, paddingTop: spacing.xs, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Text style={{ color: colors.failed, fontSize: 12 }}>{t('hubToken.deletePrompt', { name })}</Text>
              <Text testID={`hub-token-delete-affected-${name}`} style={{ color: colors.blocked, fontSize: 12 }}>
                {deleteAffected.kind === 'loading'
                  ? t('hubToken.deleteAffectedLoading')
                  : deleteAffected.kind === 'loaded'
                    ? (deleteAffected.summary.total > 0
                      ? t('hubToken.deleteAffectedList', {
                        count: String(deleteAffected.summary.total),
                        names: deleteAffected.summary.more > 0
                          ? `${deleteAffected.summary.shown.join('、')} 等 ${deleteAffected.summary.total} 个`
                          : deleteAffected.summary.shown.join('、'),
                      })
                      : t('hubToken.deleteAffectedNone'))
                    : t('hubToken.deleteAffectedFallback')}
              </Text>
              <Pressable testID={`hub-token-delete-more-${name}`} onPress={() => setShowDeleteMore(v => !v)}>
                <Text style={{ color: colors.accent, fontSize: 12 }}>{t(showDeleteMore ? 'hubToken.hideMore' : 'hubToken.learnMore')}</Text>
              </Pressable>
              {showDeleteMore ? (
                <Text testID={`hub-token-delete-more-detail-${name}`} style={{ color: colors.textSecondary, fontSize: 12 }}>
                  {t('hubToken.deleteMoreDetail')}
                </Text>
              ) : null}
              <View style={{ flexDirection: 'row', gap: spacing.sm }}>
                <Pressable
                  testID={`hub-token-delete-confirm-${name}`}
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void remove(name)}
                  style={[buttonStyle('primary'), { backgroundColor: colors.failed }, busy && { opacity: .45 }]}
                >
                  <Text style={buttonTextStyle('primary')}>{t('hubToken.deleteConfirm')}</Text>
                </Pressable>
                {button('hubToken.deleteCancel', () => { setShowDeleteMore(false); setConfirmDelete(null); }, busy, false, `hub-token-delete-cancel-${name}`)}
              </View>
            </View>
          ) : null}
        </View>)}
        <Text style={{ color: colors.textMuted }}>{t('hubToken.noDelete')}</Text>
      </View>
      <View style={card}>
        <Text style={{ color: colors.text, fontSize: type.title }}>{t('hubToken.form')}</Text>
        {button('hubToken.new', () => { setKey(''); setValue(''); setDescription(''); setGroupInput(''); }, busy || !canWrite)}
        <Text style={{ color: colors.textSecondary }}>{t('hubToken.name')}</Text>
        <TextInput testID="hub-token-name" value={key} onChangeText={setKey} editable={!busy && canWrite} autoCapitalize="none" autoCorrect={false}
          onFocus={() => setFocusedField('form-name')} onBlur={() => setFocusedField(cur => (cur === 'form-name' ? null : cur))}
          style={inputStyle('form-name')} />
        {confusableSecretName(key, names ?? []) ? (
          <Text testID="hub-token-confusable-hint" style={{ color: colors.blocked, fontSize: 12 }}>{t('hubToken.confusableHint', { name: confusableSecretName(key, names ?? []) ?? '' })}</Text>
        ) : null}
        <Text style={{ color: colors.textSecondary }}>{t('hubToken.value')}</Text>
        <TextInput testID="hub-token-value" value={value} onChangeText={setValue} editable={!busy && canWrite} secureTextEntry autoCapitalize="none" autoCorrect={false}
          onFocus={() => setFocusedField('form-value')} onBlur={() => setFocusedField(cur => (cur === 'form-value' ? null : cur))}
          style={inputStyle('form-value')} />
        <Text style={{ color: colors.textSecondary }}>{t('hubToken.description')}</Text>
        <TextInput testID="hub-token-description" value={description} onChangeText={setDescription} placeholder={t('hubToken.descriptionPlaceholder')} placeholderTextColor={colors.textMuted} editable={!busy && canWrite} maxLength={MAX_HUB_TOKEN_DESCRIPTION_LEN + 20}
          onFocus={() => setFocusedField('form-desc')} onBlur={() => setFocusedField(cur => (cur === 'form-desc' ? null : cur))}
          style={inputStyle('form-desc', formDescLeak || formDescTooLong)} />
        {formDescLeak ? (
          <Text testID="hub-token-description-leak" style={{ color: colors.failed, fontSize: 12 }}>{t('hubToken.descriptionLeakWarning')}</Text>
        ) : formDescTooLong ? (
          <Text style={{ color: colors.failed, fontSize: 12 }}>{t('hubToken.descriptionTooLong')}</Text>
        ) : null}
        {groupSupported ? (
          <View style={{ gap: spacing.xs }}>
            <Text style={{ color: colors.textSecondary }}>{t('hubToken.group')}</Text>
            {existingGroupNames.length > 0 ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
                {existingGroupNames.map(g => {
                  const selected = groupInput.trim() === g;
                  return (
                    <Pressable
                      key={g}
                      accessibilityRole="button"
                      disabled={busy || !canWrite}
                      onPress={() => setGroupInput(selected ? '' : g)}
                      style={{
                        minHeight: 26,
                        paddingHorizontal: 10,
                        paddingVertical: 3,
                        borderRadius: radius.pill,
                        borderWidth: 1,
                        borderColor: selected ? colors.accent : colors.border,
                        backgroundColor: selected ? colors.tonalBg : colors.bg,
                        justifyContent: 'center',
                        alignItems: 'center',
                      }}
                    >
                      <Text style={pillText(selected, 12)}>{g}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
            <TextInput
              testID="hub-token-group"
              value={groupInput}
              onChangeText={setGroupInput}
              onFocus={() => setFocusedField('form-group')}
              onBlur={() => setFocusedField(cur => (cur === 'form-group' ? null : cur))}
              placeholder={t('hubToken.groupPlaceholder')}
              placeholderTextColor={colors.textMuted}
              editable={!busy && canWrite}
              maxLength={MAX_SECRET_GROUP_CODEPOINTS + 16}
              style={inputStyle('form-group', !formGroupValidation.ok)}
            />
            {!formGroupValidation.ok ? (
              <Text testID="hub-token-group-error" style={{ color: colors.failed, fontSize: 12 }}>{formGroupValidation.message}</Text>
            ) : formGroupSimilar ? (
              <Pressable testID="hub-token-group-similar" onPress={() => setGroupInput(formGroupSimilar)}>
                <Text style={{ color: colors.blocked, fontSize: 12 }}>{t('hubToken.groupSimilarHint', { name: formGroupSimilar })}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {button('hubToken.save', () => void save(), busy || !secure || !canWrite || names === null || !hubTokenInput(key, value) || formDescLeak || formDescTooLong || (groupSupported && !formGroupValidation.ok), true, 'hub-token-save')}
        <Text style={{ color: colors.textMuted }}>{t('hubToken.usage')}</Text>
      </View>
    </View>
  </ScrollView>;
}
