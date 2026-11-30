import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { fetchSecretGrants, type HubConfig } from './api';
import { Text, TextInput } from './ui-text';
import { deleteHubToken, readHubTokenNames, saveHubToken } from './hub-token-management-api';
import { hubTokenInput, summarizeAffectedGrantTargets, type AffectedGrantTargetsSummary } from './hub-token-management';
import { confusableSecretGroups, confusableSecretName, isInConfusableGroup } from './secret-name-hints';
import { providerWriteTransportAllowed, providerHttpWarning } from './daemon-provider-management-api';
import { buttonStyle, buttonTextStyle } from './elevation';
import { currentNetworkRow } from './user-admin';
import { fetchAuthMe } from './user-admin-api';
import { useTranslation } from './i18n-react';
import './i18n-hub-token-management';
import './i18n-provider-management';
import { colors, spacing, radius, type } from './theme';

export default function HubTokenManagementScreen({ cfg }: { cfg: HubConfig }) {
  return <HubTokenPage key={JSON.stringify([cfg.serverUrl, cfg.networkId, cfg.token])} cfg={cfg} />;
}
function HubTokenPage({ cfg }: { cfg: HubConfig }) {
  const { t } = useTranslation(); const wide = useWindowDimensions().width >= 1000;
  const [names, setNames] = useState<string[] | null>(null);
  const [ownerState, setOwnerState] = useState<'loading' | 'owner' | 'not_owner' | 'legacy_unknown' | 'error'>('loading');
  const canDelete = ownerState === 'owner';
  const canWrite = ownerState === 'owner' || ownerState === 'legacy_unknown';
  const [key, setKey] = useState(''); const [value, setValue] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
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
  const refresh = async () => {
    if (locked.current) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    setLoading(true); setNames(null); setConfirmDelete(null); setNote(''); setNoteText('');
    const rows = await readHubTokenNames(cfg, ctrl.signal);
    if (!live.current || ctrl.signal.aborted) return;
    setNames(rows); setLoading(false); if (rows === null) setNote('hubToken.failed');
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
    if (locked.current || !secure || !canWrite || names === null || !hubTokenInput(key, value)) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    locked.current = true; setBusy(true); setConfirmDelete(null); setNote('hubToken.saving'); setNoteText('');
    let captured = value; setValue('');
    try {
      const rows = await saveHubToken(cfg, key, captured, ctrl.signal);
      if (!live.current || ctrl.signal.aborted) return;
      setNote(rows ? 'hubToken.saved' : 'hubToken.failed'); if (rows) setNames(rows);
    } finally { captured = ''; locked.current = false; if (live.current) setBusy(false); }
  };
  const remove = async (targetName: string) => {
    if (locked.current || !secure || !canDelete || names === null) return;
    current.current?.abort(); const ctrl = new AbortController(); current.current = ctrl;
    locked.current = true; setBusy(true); setConfirmDelete(null); setNote('hubToken.deleting'); setNoteText('');
    try {
      const res = await deleteHubToken(cfg, targetName, ctrl.signal);
      if (!live.current || ctrl.signal.aborted) return;
      if (res.ok) {
        setNames(prev => (res.names !== null ? res.names : prev ? prev.filter(n => n !== targetName) : prev));
        if (key.trim() === targetName) { setKey(''); setValue(''); }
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
  const statusDisplay = noteText || (note ? t(note) : '');
  return <ScrollView testID="hub-tokens-real" style={{ flex: 1, backgroundColor: colors.bg }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ padding: spacing.xl, gap: spacing.lg }}>
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.md }}>
      <Text style={{ color: colors.text, fontSize: type.title, fontWeight: '600' }}>{t('hubToken.title')}</Text>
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
        {loading ? <ActivityIndicator color={colors.accent} /> : names?.length === 0 ? <Text style={{ color: colors.textSecondary }}>{t('hubToken.empty')}</Text> : null}
        {names?.map(name => <View key={name} testID={`hub-token-row-${name}`} style={{ padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.inputBg, gap: spacing.sm }}>
          <Text style={{ color: colors.text }}>{name}</Text>
          {isInConfusableGroup(name, confusableGroups) ? (
            <Text testID={`hub-token-confusable-row-${name}`} style={{ color: colors.blocked, fontSize: 12 }}>{t('hubToken.confusableRow')}</Text>
          ) : null}
          {canWrite ? (
            <View style={{ flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' }}>
              <View style={{ flex: 1, minWidth: 110 }}>
                {button('hubToken.replace', () => { setConfirmDelete(null); setKey(name); setValue(''); }, busy, false, `hub-token-replace-${name}`)}
              </View>
              {canDelete ? (
                <Pressable
                  testID={`hub-token-delete-${name}`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: busy || !secure }}
                  disabled={busy || !secure}
                  onPress={() => { setShowDeleteMore(false); setConfirmDelete(cur => cur === name ? null : name); }}
                  style={[buttonStyle('secondary'), (busy || !secure) && { opacity: .45 }]}
                >
                  <Text style={[buttonTextStyle('secondary'), { color: colors.failed }]}>{t('hubToken.delete')}</Text>
                </Pressable>
              ) : null}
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
        {button('hubToken.new', () => { setKey(''); setValue(''); }, busy || !canWrite)}
        <Text style={{ color: colors.textSecondary }}>{t('hubToken.name')}</Text>
        <TextInput testID="hub-token-name" value={key} onChangeText={setKey} editable={!busy && canWrite} autoCapitalize="none" autoCorrect={false}
          style={{ color: colors.text, backgroundColor: colors.inputBg, borderRadius: radius.md, padding: spacing.md }} />
        {confusableSecretName(key, names ?? []) ? (
          <Text testID="hub-token-confusable-hint" style={{ color: colors.blocked, fontSize: 12 }}>{t('hubToken.confusableHint', { name: confusableSecretName(key, names ?? []) ?? '' })}</Text>
        ) : null}
        <Text style={{ color: colors.textSecondary }}>{t('hubToken.value')}</Text>
        <TextInput testID="hub-token-value" value={value} onChangeText={setValue} editable={!busy && canWrite} secureTextEntry autoCapitalize="none" autoCorrect={false}
          style={{ color: colors.text, backgroundColor: colors.inputBg, borderRadius: radius.md, padding: spacing.md }} />
        {button('hubToken.save', () => void save(), busy || !secure || !canWrite || names === null || !hubTokenInput(key, value), true, 'hub-token-save')}
        <Text style={{ color: colors.textMuted }}>{t('hubToken.usage')}</Text>
      </View>
    </View>
  </ScrollView>;
}
