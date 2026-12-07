// Board #908 — management page for one host_supervisor daemon.
// Replaces the chat empty-state. Lists nodes the Hub already scopes to this daemon
// and calls the existing create / start / stop / restart / delete paths, plus clone on this daemon.
// Runtime logs stay on the node page (same handoff the old notice used).
// Unconnected provider, skills, key, and env entries stay a local demo on this page.
// That panel does not replace create, start, stop, restart, delete, or the disabled Probe button.
import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import { t } from './i18n';
import { useTranslation } from './i18n-react';
import './i18n-chat';
import './i18n-daemon';
import './i18n-backend-pending';
import { BackendPendingIntegration } from './BackendPendingDemo';
import ScopedSecretsSection from './ScopedSecretsSection';
import { PendingPanelCard, PendingSegmentedTabs, type PendingTab } from './backend-pending-ui';
import RuntimeSupportPane from './RuntimeSupportScreen';
import type { RuntimeHostContext } from './runtime-support';
import DaemonOverviewSection from './DaemonOverviewSection';
import DaemonSkillsPane from './DaemonSkillsPane';
import DaemonProvidersPane from './DaemonProvidersPane';
import type { ListingKind } from './daemon-overview';
import {
  fetchHostSupervisors,
  fetchHubNodes,
  fetchScopedStatus,
  runNodeLifecycleAction,
  type HostSupervisorDaemon,
  type HostSupervisorListResult,
  type HubConfig,
  type HubNode,
  type Session,
} from './api';
import {
  actionReason,
  createAction,
  daemonHeaderShowsDesktopActions,
  daemonMgmtLayout,
  daemonMobileSectionScopeKey,
  daemonMobileSectionTitleKey,
  daemonMobileSummaryMeta,
  daemonPresence,
  isDaemonOffline,
  daemonNodeOf,
  lifecycleErrorMessage,
  lifecycleTool,
  lookupSupervisor,
  managedRows,
  nodeActions,
  nodeTypeLabel,
  probeAction,
  runtimeLabel,
  stackShowsMenu,
  stackShowsSection,
  statusLabel,
  statusView,
  type DaemonSectionId,
  type MgmtAction,
  type NodeActionId,
} from './daemon-management';
import { colors, onThemeChange, radius, spacing, statusColor, themeMode, type, weight } from './theme';
import { buttonStyle, buttonTextStyle, elevated } from './elevation';
import { nodeActionVisual, type NodeActionTone } from './node-action-visual';
import { usePoll } from './usePoll';
import { PANE_BACK_TEST_ID } from './pane-header';
import { pointerUi } from './pointer-ui';
import DialogFrame from './DialogFrame';
import { SETTINGS_GUTTER, SETTINGS_ROW_PAD_X, SettingsGroup, SettingsRow } from './settings-kit';
import { canOpenDaemonSettingsWindow, openDaemonSettingsWindow } from './daemon-settings-window';
import CloneNodeDialog, { CloneNodeButton } from './CloneNodeDialog';
import { cloneNoticeMessage } from './node-clone';
import ListPaneToggleButton from './ListPaneToggleButton';
import './i18n-node-clone';

const CONFIRM_TITLE: Record<NodeActionId, string> = {
  start: 'daemon.mgmt.confirmStart',
  restart: 'daemon.mgmt.confirmRestart',
  stop: 'daemon.mgmt.confirmStop',
  delete: 'daemon.mgmt.confirmDelete',
};

const ACTION_LABEL: Record<MgmtAction['id'], string> = {
  create: 'daemon.mgmt.create',
  probe: 'daemon.mgmt.probe',
  start: 'daemon.mgmt.start',
  restart: 'daemon.mgmt.restart',
  stop: 'daemon.mgmt.stop',
  delete: 'daemon.mgmt.delete',
};

const NODE_TONE: Record<NodeActionId, NodeActionTone> = {
  start: 'primary',
  restart: 'neutral',
  stop: 'caution',
  delete: 'danger',
};

type DaemonSection = DaemonSectionId;

const INTEGRATION_TITLE: Record<PendingTab, string> = {
  skills: 'server.pendingTitle.skills',
  tokens: 'server.pendingTitle.tokens',
  provider: 'server.pendingTitle.provider',
  runtime: 'server.pendingTitle.runtime',
};

export default function DaemonManagementScreen({
  cfg,
  alias,
  desktop = false,
  hideBack = false,
  listPaneCollapsed = false,
  onToggleListPane,
  initialSection = 'overview',
  onBack,
  onOpenLogs,
  onOpenNodeSettings,
  onOpenManagedChat,
  onCreate,
}: {
  cfg: HubConfig;
  alias: string;
  desktop?: boolean;
  hideBack?: boolean;
  listPaneCollapsed?: boolean;
  onToggleListPane?: () => void;
  initialSection?: DaemonSection;
  onBack: () => void;
  onOpenLogs?: () => void;
  /** 打开本守护进程节点自身的节点设置页。 */
  onOpenNodeSettings?: () => void;
  /** 打开某个托管节点的会话。 */
  onOpenManagedChat?: (alias: string) => void;
  onCreate?: (daemon: HostSupervisorDaemon) => void;
}) {
  useTranslation();
  const pointer = pointerUi(desktop);
  const [width, setWidth] = useState(0);
  const layout = daemonMgmtLayout(width || (desktop ? DAEMON_WIDE : DAEMON_NARROW));
  const [nodes, setNodes] = useState<HubNode[] | null>(null);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [statusUnread, setStatusUnread] = useState(false);
  const [supervisors, setSupervisors] = useState<HostSupervisorListResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pending, setPending] = useState<NodeActionId | null>(null);
  const [confirmAlias, setConfirmAlias] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [openingWindow, setOpeningWindow] = useState(false);
  const [cloneRowId, setCloneRowId] = useState<string | null>(null);
  const [cloneNotice, setCloneNotice] = useState<{ demo: boolean; pending: boolean; text: string } | null>(null);
  const [section, setSectionRaw] = useState<DaemonSection>(initialSection);
  // Phone only: start on the menu unless the caller deep-linked a section.
  const [menuOpen, setMenuOpen] = useState(initialSection === 'overview');
  const setSection = useCallback((next: DaemonSection) => { setSectionRaw(next); setMenuOpen(false); }, []);
  const [refreshTick, setRefreshTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const nodesRes = await fetchHubNodes(cfg);
      const [statusRes, supervisorsRes] = await Promise.all([
        fetchScopedStatus(cfg).then(data => ({ ok: true as const, sessions: data.sessions ?? [] })).catch(() => ({ ok: false as const, sessions: [] as Session[] })),
        fetchHostSupervisors(cfg),
      ]);
      setNodes(nodesRes.nodes ?? []);
      setSessions(statusRes.ok ? statusRes.sessions : null);
      setStatusUnread(!statusRes.ok);
      setSupervisors(supervisorsRes);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setRefreshing(false);
    }
  }, [cfg]);

  usePoll(() => { void load(); }, 10000, [load]);

  const refresh = () => { setRefreshing(true); setRefreshTick(tick => tick + 1); void load(); };
  const showBack = !desktop && !hideBack;
  const daemon = daemonNodeOf(nodes, alias);
  const rows = managedRows(nodes, statusUnread ? null : sessions, alias);
  const selected = rows.find(row => row.nodeId === selectedId) ?? null;
  const cloneRow = rows.find(row => row.nodeId === cloneRowId) ?? null;
  const lookup = lookupSupervisor(supervisors, daemon ? { node_id: daemon.node_id, alias: daemon.alias } : { alias });
  const create = createAction(lookup, !!onCreate);
  const probe = probeAction();
  const daemons = supervisors?.ok ? supervisors.daemons : undefined;
  const actions = nodeActions({
    node: selected?.node ?? null,
    status: selected?.status ?? statusView(undefined, null),
    daemons,
    networkId: cfg.networkId,
  });
  const daemonSession = (statusUnread ? null : sessions)?.find(session => session.alias === alias);
  const daemonStatus = daemonPresence(
    statusView(daemonSession, daemon?.lifecycle_state),
    lookup.kind === 'ready' ? lookup.daemon?.online : undefined,
  );
  const hostName = daemon?.hostname?.trim() || (lookup.kind === 'ready' ? lookup.daemon?.hostname?.trim() : '') || '';
  const daemonVer = daemonSession?.version?.trim() || '';
  const subtitle = [
    t('daemon.mgmt.kicker'),
    daemonStatus.kind === 'reported' ? daemonStatus.text : '',
    hostName,
  ].filter(Boolean).join(' · ');

  const openDomainSettings = useCallback(() => setSection('skills'), [setSection]);
  const domainSettingsActive = section !== 'nodes';
  const desktopHeaderActions = daemonHeaderShowsDesktopActions(layout);
  const mobileInSection = layout === 'stack' && !menuOpen;
  const mobileSectionTitle = section === 'nodes'
    ? t('daemon.mgmt.nodesCount', { count: rows.length })
    : t(daemonMobileSectionTitleKey(section));
  const mobileSectionScope = `${alias} · ${t(daemonMobileSectionScopeKey(section))}`;
  const isDark = themeMode() === 'dark';
  const mobileStatusText = daemonStatus.online === true
    ? t('daemon.mobile.statusOnline')
    : daemonStatus.online === false
      ? t('daemon.mobile.statusOffline')
      : t('daemon.mobile.statusUnknown');
  const mobileStatusColor = daemonStatus.online === true ? colors.running : colors.textMuted;
  const mobileStatusBg = daemonStatus.online === true
    ? `${colors.running}${isDark ? '24' : '16'}`
    : colors.subtleFill;
  const mobileSummaryMeta = daemonMobileSummaryMeta({
    hostname: hostName,
    version: daemonVer,
    managedCount: rows.length,
  }).join(' · ');

  const run = async (id: NodeActionId) => {
    if (!selected || busy) return;
    setBusy(true);
    setMessage('');
    const result = await runNodeLifecycleAction(cfg, lifecycleTool(id), selected.node);
    setBusy(false);
    if (!result.ok) {
      setMessage(result.unsupported ? t('daemon.mgmt.lifecycleUnsupported') : lifecycleErrorMessage(id, result.error, result.in_flight_count));
      return;
    }
    setMessage(t(`daemon.mgmt.submitted.${id}`));
    setPending(null);
    setConfirmAlias('');
    void load();
  };

  const header = desktopHeaderActions ? (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.lg, paddingVertical: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      {showBack ? (
        <Pressable
          testID={PANE_BACK_TEST_ID}
          onPress={onBack}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('chat.back')}
          style={({ pressed, hovered }: any) => ({
            width: 32,
            height: 32,
            borderRadius: radius.item,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: pressed ? colors.rowActive : hovered ? colors.rowHover : 'transparent',
          })}
        >
          <Ionicons name="chevron-back" size={20} color={colors.text} />
        </Pressable>
      ) : null}
      {!desktop && onToggleListPane ? (
        <ListPaneToggleButton
          testID="daemon-toggle-list-pane"
          collapsed={listPaneCollapsed}
          onPress={onToggleListPane}
        />
      ) : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: colors.text, fontSize: type.title, fontWeight: weight.strong }} numberOfLines={1}>{alias}</Text>
        <Text style={{ color: colors.textSecondary, fontSize: type.small }} numberOfLines={1}>{subtitle}</Text>
      </View>
      {desktop && cfg.profileId && cfg.networkId && canOpenDaemonSettingsWindow() ? <Pressable
        testID="daemon-mgmt-popout" accessibilityRole="button" accessibilityLabel={t('daemon.window.open')}
        disabled={openingWindow} hitSlop={6}
        onPress={async () => {
          setOpeningWindow(true);
          const opened = await openDaemonSettingsWindow({ profileId: cfg.profileId!, networkId: cfg.networkId!, alias });
          setOpeningWindow(false);
          if (!opened) setMessage(t('daemon.window.failed'));
        }}
        style={{ padding: spacing.sm, opacity: openingWindow ? 0.5 : 1 }}>
        <Ionicons name="open-outline" size={18} color={colors.accent} />
      </Pressable> : null}
      <Pressable
        testID="daemon-mgmt-node-settings"
        accessibilityRole="link"
        disabled={!onOpenNodeSettings}
        onPress={onOpenNodeSettings}
        hitSlop={6}
        style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }, pressed && onOpenNodeSettings && { opacity: 0.6 }, !onOpenNodeSettings && { opacity: 0.45 }]}
      >
        <Ionicons name="settings-outline" size={16} color={colors.accent} />
        <Text style={{ color: colors.accent, fontSize: type.body }}>{t('daemon.mgmt.nodeSettings')}</Text>
      </Pressable>
      <Pressable
        testID="daemon-mgmt-domain-settings"
        accessibilityRole="link"
        accessibilityLabel={t('daemon.mgmt.domainSettings')}
        onPress={openDomainSettings}
        hitSlop={6}
        style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }, pressed && { opacity: 0.6 }, domainSettingsActive && { backgroundColor: colors.rowActive, borderRadius: radius.item, paddingHorizontal: spacing.xs }]}
      >
        <Ionicons name="layers-outline" size={16} color={colors.accent} />
        <Text style={{ color: colors.accent, fontSize: type.body }} numberOfLines={1}>{t('daemon.mgmt.domainSettings')}</Text>
      </Pressable>
      <Pressable
        testID="daemon-mgmt-logs"
        accessibilityRole="link"
        disabled={!onOpenLogs}
        onPress={onOpenLogs}
        hitSlop={6}
        style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }, pressed && onOpenLogs && { opacity: 0.6 }, !onOpenLogs && { opacity: 0.45 }]}
      >
        <Ionicons name="document-text-outline" size={16} color={colors.accent} />
        <Text style={{ color: colors.accent, fontSize: type.body }}>{t('daemon.mgmt.logs')}</Text>
      </Pressable>
      {pointer ? (
        <Pressable testID="daemon-mgmt-refresh" accessibilityRole="button" accessibilityLabel={t('daemon.mgmt.refresh')} disabled={refreshing} onPress={refresh} hitSlop={6}>
          {refreshing ? <ActivityIndicator size="small" color={colors.textMuted} /> : <Ionicons name="refresh-outline" size={18} color={colors.textSecondary} />}
        </Pressable>
      ) : null}
    </View>
  ) : (
    <View testID="daemon-mobile-header" style={screenStyles.mobileHeader}>
      {mobileInSection ? (
        <Pressable
          testID="daemon-section-menu-back"
          onPress={() => setMenuOpen(true)}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('daemon.mgmt.backToMenu')}
          style={({ pressed, hovered }: any) => [
            screenStyles.mobileHeaderBtn,
            { backgroundColor: pressed ? colors.rowActive : hovered ? colors.rowHover : 'transparent' },
          ]}
        >
          <Ionicons name="chevron-back" size={20} color={colors.text} />
        </Pressable>
      ) : showBack ? (
        <Pressable
          testID={PANE_BACK_TEST_ID}
          onPress={onBack}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('chat.back')}
          style={({ pressed, hovered }: any) => [
            screenStyles.mobileHeaderBtn,
            { backgroundColor: pressed ? colors.rowActive : hovered ? colors.rowHover : 'transparent' },
          ]}
        >
          <Ionicons name="chevron-back" size={20} color={colors.text} />
        </Pressable>
      ) : null}
      {!mobileInSection && !desktop && onToggleListPane ? (
        <ListPaneToggleButton
          testID="daemon-toggle-list-pane"
          collapsed={listPaneCollapsed}
          onPress={onToggleListPane}
        />
      ) : null}
      <View style={screenStyles.mobileHeaderTitleWrap}>
        <Text style={screenStyles.mobileHeaderTitle} numberOfLines={1} testID="daemon-mobile-header-title">
          {mobileInSection ? mobileSectionTitle : alias}
        </Text>
        {mobileInSection ? (
          <Text style={screenStyles.mobileHeaderScope} numberOfLines={1} testID="daemon-mobile-header-scope">
            {mobileSectionScope}
          </Text>
        ) : null}
      </View>
      {onOpenLogs ? (
        <Pressable
          testID="daemon-mgmt-logs"
          accessibilityRole="button"
          accessibilityLabel={t('daemon.mgmt.logs')}
          onPress={onOpenLogs}
          hitSlop={6}
          style={({ pressed, hovered }: any) => [
            screenStyles.mobileHeaderBtn,
            { backgroundColor: pressed ? colors.rowActive : hovered ? colors.rowHover : 'transparent' },
          ]}
        >
          <Ionicons name="document-text-outline" size={19} color={colors.textSecondary} />
        </Pressable>
      ) : null}
    </View>
  );

  if (nodes === null && !failed) {
    return (
      <View testID="daemon-management" style={{ flex: 1, backgroundColor: colors.bg }} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
        {header}
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm }}>
          <ActivityIndicator color={colors.accent} />
          <Text style={{ color: colors.textSecondary, fontSize: type.body }}>{t('daemon.mgmt.loading')}</Text>
        </View>
      </View>
    );
  }

  if (nodes === null && failed) {
    return (
      <View testID="daemon-management" style={{ flex: 1, backgroundColor: colors.bg }} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
        {header}
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md, padding: spacing.xl }}>
          <Text style={{ color: colors.text, fontSize: type.title, fontWeight: weight.strong }}>{t('daemon.mgmt.loadFailed')}</Text>
          <Pressable testID="daemon-mgmt-retry" accessibilityRole="button" onPress={refresh} style={({ pressed }) => [buttonStyle('primary'), pressed && { opacity: 0.85 }]}>
            <Text style={buttonTextStyle('primary')}>{t('daemon.mgmt.retry')}</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const daemonActions = (
    <View style={{ gap: spacing.sm }}>
      <View style={layout === 'stack' ? screenStyles.mobileBleedGroup : undefined}>
        <SettingsGroup testID="daemon-mgmt-settings-card" title={layout === 'stack' ? t('daemon.mobile.groupConfig') : t('daemon.mgmt.settingsSection')}>
          <SettingsRow
            testID="daemon-mgmt-settings-node"
            icon="settings-outline"
            label={layout === 'stack' ? t('daemon.mobile.nodeSettings') : t('daemon.mgmt.nodeSettings')}
            subtitle={layout === 'stack' ? t('daemon.mobile.nodeSettingsHint') : `${t('daemon.mgmt.levelNode')} · ${t('daemon.mgmt.nodeSettingsHint')}`}
            value={layout === 'stack' ? undefined : t('daemon.mgmt.levelNode')}
            onPress={onOpenNodeSettings}
            disabled={!onOpenNodeSettings}
          />
          <SettingsRow
            testID="daemon-mgmt-settings-domain"
            icon="layers-outline"
            label={layout === 'stack' ? t('daemon.mobile.hostSettings') : t('daemon.mgmt.domainSettings')}
            subtitle={layout === 'stack' ? t('daemon.mobile.hostSettingsHint') : `${t('daemon.mgmt.levelDomain')} · ${t('daemon.mgmt.domainSettingsHint')}`}
            value={layout === 'stack' ? undefined : t('daemon.mgmt.levelDomain')}
            onPress={openDomainSettings}
          />
        </SettingsGroup>
      </View>
      <Text style={{ color: colors.textSecondary, fontSize: type.body, lineHeight: 20 }}>{t('daemon.mgmt.intro')}</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, alignItems: 'center' }}>
        <MgmtButton testID="daemon-mgmt-create" action={create} busy={busy} onPress={() => { if (lookup.kind === 'ready' && lookup.daemon && onCreate) onCreate(lookup.daemon); }} />
        <MgmtButton testID="daemon-mgmt-probe" action={probe} busy={busy} onPress={() => {}} />
      </View>
      <ActionNotes actions={[create, probe]} />
      {!onOpenLogs ? <Text testID="daemon-mgmt-reason-logs" style={{ color: colors.textMuted, fontSize: type.small, lineHeight: 18 }}>{t('daemon.mgmt.logsUnavailable')}</Text> : null}
      {failed ? <Text style={{ color: colors.blocked, fontSize: type.small }}>{t('daemon.mgmt.loadFailed')}</Text> : null}
      {statusUnread ? <Text testID="daemon-mgmt-status-unread" style={{ color: colors.textMuted, fontSize: type.small, lineHeight: 18 }}>{t('daemon.mgmt.statusUnread')}</Text> : null}
    </View>
  );

  const detail = (
    <View style={{ gap: spacing.md }}>
      {selected ? (
        <View style={{ gap: spacing.xs }} testID="daemon-mgmt-detail">
          <Text style={{ color: colors.text, fontSize: type.title, fontWeight: weight.strong }}>{selected.name}</Text>
          {selected.name !== selected.alias ? <Text style={{ color: colors.textMuted, fontSize: type.small }}>{selected.alias}</Text> : null}
          <Fact label={t('daemon.mgmt.field.status')} value={statusLabel(selected.status)} dot={selected.status.online === null ? colors.rest : statusColor(selected.status.text, selected.status.online)} />
          <Fact label={t('daemon.mgmt.field.runtime')} value={runtimeLabel(selected.runtime)} />
          <Fact label={t('daemon.mgmt.field.type')} value={nodeTypeLabel(selected.type)} testID="daemon-mgmt-detail-type" />
        </View>
      ) : (
        <Text style={{ color: colors.textMuted, fontSize: type.body }}>{rows.length ? t('daemon.mgmt.selectNode') : t('daemon.mgmt.empty')}</Text>
      )}
      {selected ? (
        <>
          {onOpenManagedChat ? (
            <Pressable
              testID="daemon-mgmt-open-chat"
              accessibilityRole="button"
              accessibilityLabel={t('daemon.mgmt.openChat')}
              onPress={() => onOpenManagedChat(selected.alias)}
              style={({ pressed }) => [buttonStyle('primary'), { alignSelf: 'flex-start' }, pressed && { opacity: 0.85 }]}
            >
              <Text style={buttonTextStyle('primary')}>{t('daemon.mgmt.openChat')}</Text>
            </Pressable>
          ) : null}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
            {actions.filter(action => action.visible).map(action => (
              <MgmtButton
                key={action.id}
                testID={`daemon-mgmt-${action.id}`}
                action={action}
                busy={busy}
                tone={NODE_TONE[action.id as NodeActionId]}
                onPress={() => { setMessage(''); setConfirmAlias(''); setPending(action.id as NodeActionId); }}
              />
            ))}
          </View>
          <ActionNotes actions={actions.filter(action => action.visible)} />
          <View style={{ flexDirection: 'row' }}>
            <CloneNodeButton testID="daemon-mgmt-clone" onPress={() => { setCloneNotice(null); setCloneRowId(selected.nodeId); }} />
          </View>
        </>
      ) : null}
      {message ? <Text testID="daemon-mgmt-message" style={{ color: messageTone(message), fontSize: type.small, lineHeight: 18 }}>{message}</Text> : null}
      {cloneNotice ? <Text testID="daemon-mgmt-clone-message" style={{ color: cloneNotice.demo || cloneNotice.pending ? colors.blocked : colors.running, fontSize: type.small, lineHeight: 18 }}>{cloneNotice.text}</Text> : null}
    </View>
  );

  const list = rows.length === 0 ? (
    <Text testID="daemon-mgmt-empty" style={{ color: colors.textMuted, fontSize: type.body, padding: spacing.lg }}>{t('daemon.mgmt.empty')}</Text>
  ) : (
    rows.map(row => (
      <Row
        key={row.nodeId}
        row={row}
        selected={row.nodeId === selected?.nodeId}
        compact={layout === 'split'}
        opensChat={!!onOpenManagedChat}
        onPress={() => {
          setSelectedId(row.nodeId);
          onOpenManagedChat?.(row.alias);
        }}
        onClone={() => { setSelectedId(row.nodeId); setCloneNotice(null); setCloneRowId(row.nodeId); }}
      />
    ))
  );

  const pendingSection = section === 'overview' || section === 'nodes' ? null : section;
  const listing: ListingKind = lookup.kind === 'loading' ? 'loading'
    : lookup.kind === 'unsupported' ? 'unsupported'
    : lookup.kind === 'error' ? 'error'
    : lookup.ambiguous ? 'ambiguous'
    : lookup.daemon ? 'listed'
    : 'missing';
  const sectionNav = (
    <View style={[screenStyles.sectionNav, layout === 'stack' && screenStyles.sectionNavStack]}>
      <Text style={screenStyles.sectionLabel}>{t('daemon.settings')}</Text>
      <Pressable
        testID="daemon-section-overview"
        accessibilityRole="tab"
        accessibilityState={{ selected: section === 'overview' }}
        onPress={() => setSection('overview')}
        style={({ pressed }) => [screenStyles.sectionItem, section === 'overview' && screenStyles.sectionItemActive, pressed && { opacity: 0.65 }]}
      >
        <Ionicons name="speedometer-outline" size={18} color={section === 'overview' ? colors.accent : colors.textSecondary} />
        <Text style={[screenStyles.sectionItemText, section === 'overview' && screenStyles.sectionItemTextActive]} numberOfLines={1}>{t('daemon.overview.nav')}</Text>
      </Pressable>
      <Text style={screenStyles.sectionLabel}>{t('daemon.mgmt.kicker')}</Text>
      <Pressable
        testID="daemon-section-nodes"
        accessibilityRole="tab"
        accessibilityState={{ selected: section === 'nodes' }}
        onPress={() => setSection('nodes')}
        style={({ pressed }) => [screenStyles.sectionItem, section === 'nodes' && screenStyles.sectionItemActive, pressed && { opacity: 0.65 }]}
      >
        <Ionicons name="git-network-outline" size={18} color={section === 'nodes' ? colors.accent : colors.textSecondary} />
        <Text style={[screenStyles.sectionItemText, section === 'nodes' && screenStyles.sectionItemTextActive]} numberOfLines={1}>{t('daemon.mgmt.nodesCount', { count: rows.length })}</Text>
      </Pressable>
      <Text style={screenStyles.sectionLabel}>{t('daemon.mgmt.settingsSection')}</Text>
      <DaemonSettingsNavItem
        testID="daemon-section-node-settings"
        icon="settings-outline"
        title={t('daemon.mgmt.nodeSettings')}
        level={t('daemon.mgmt.levelNode')}
        hint={t('daemon.mgmt.nodeSettingsHint')}
        active={false}
        disabled={!onOpenNodeSettings}
        onPress={onOpenNodeSettings}
      />
      <DaemonSettingsNavItem
        testID="daemon-section-domain-settings"
        icon="layers-outline"
        title={t('daemon.mgmt.domainSettings')}
        level={t('daemon.mgmt.levelDomain')}
        hint={t('daemon.mgmt.domainSettingsHint')}
        active={domainSettingsActive}
        onPress={openDomainSettings}
      />
      <Text style={screenStyles.sectionLabel} testID="daemon-integrations-label">{t('daemon.integrations')}</Text>
      <PendingSegmentedTabs
        stacked
        value={pendingSection}
        onChange={setSection}
        testID="daemon-section-tabs"
        t={key => t(key === 'backendPending.tab.tokens' ? 'scopedSecrets.title' : key)}
      />
    </View>
  );

  const mobileMenu = (
    <View testID="daemon-mobile-menu">
      <View testID="daemon-mobile-summary-card" style={screenStyles.mobileSummaryWrap}>
        <Pressable
          testID="daemon-section-overview"
          accessibilityRole="button"
          accessibilityLabel={t('daemon.mobile.overviewTitle')}
          onPress={() => setSection('overview')}
          style={({ pressed }) => [screenStyles.mobileSummaryCard, pressed && screenStyles.mobileSummaryCardPressed]}
        >
          <View style={screenStyles.mobileSummaryTop}>
            <View style={screenStyles.mobileSummaryIcon}>
              <Ionicons name="server-outline" size={20} color={colors.accent} />
            </View>
            <View style={screenStyles.mobileSummaryCopy}>
              <View style={screenStyles.mobileSummaryNameRow}>
                <Text style={screenStyles.mobileSummaryName} numberOfLines={1}>{alias}</Text>
                <View style={[screenStyles.mobileStatusPill, { backgroundColor: mobileStatusBg }]} testID="daemon-mobile-status-pill">
                  <View style={[screenStyles.mobileStatusDot, { backgroundColor: mobileStatusColor }]} />
                  <Text style={[screenStyles.mobileStatusText, { color: mobileStatusColor }]} numberOfLines={1}>{mobileStatusText}</Text>
                </View>
              </View>
              <Text style={screenStyles.mobileSummaryMeta} numberOfLines={1}>{mobileSummaryMeta}</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
          </View>
          <View style={screenStyles.mobileSummaryDivider} />
          <View style={screenStyles.mobileSummaryFoot}>
            <Text style={screenStyles.mobileSummaryFootTitle} numberOfLines={1}>{t('daemon.mobile.overviewTitle')}</Text>
            <Text style={screenStyles.mobileSummaryFootHint} numberOfLines={1}>{t('daemon.mobile.overviewHint')}</Text>
          </View>
        </Pressable>
      </View>

      <SettingsGroup testID="daemon-mobile-group-runtime" title={t('daemon.mobile.groupRuntime')}>
        <SettingsRow
          testID="daemon-section-nodes"
          icon="git-network-outline"
          label={t('daemon.mobile.managedNodes')}
          subtitle={t('daemon.mobile.managedNodesHint')}
          value={String(rows.length)}
          onPress={() => setSection('nodes')}
        />
        {onOpenLogs ? (
          <SettingsRow
            testID="daemon-mobile-logs-row"
            icon="document-text-outline"
            label={t('daemon.mgmt.logs')}
            subtitle={t('daemon.mobile.logsHint')}
            onPress={onOpenLogs}
          />
        ) : null}
      </SettingsGroup>

      <SettingsGroup testID="daemon-mobile-group-config" title={t('daemon.mobile.groupConfig')}>
        <SettingsRow
          testID="daemon-section-node-settings"
          icon="settings-outline"
          label={t('daemon.mobile.nodeSettings')}
          subtitle={t('daemon.mobile.nodeSettingsHint')}
          onPress={onOpenNodeSettings}
          disabled={!onOpenNodeSettings}
        />
        <SettingsRow
          testID="daemon-section-domain-settings"
          icon="layers-outline"
          label={t('daemon.mobile.hostSettings')}
          subtitle={t('daemon.mobile.hostSettingsHint')}
          onPress={openDomainSettings}
        />
      </SettingsGroup>

      <View style={screenStyles.mobileIntegrationsWrap}>
        <Text style={screenStyles.mobileGroupTitle} testID="daemon-integrations-label">{t('daemon.mobile.groupIntegrations')}</Text>
        <View style={screenStyles.mobileIntegrationsCard} testID="daemon-section-tabs">
          <SettingsRow
            testID="daemon-section-tabs-skills"
            icon="extension-puzzle-outline"
            label={t('daemon.mobile.tab.skills')}
            subtitle={t('daemon.mobile.tab.skillsHint')}
            onPress={() => setSection('skills')}
          />
          <View style={screenStyles.mobileInsetSeparator} />
          <SettingsRow
            testID="daemon-section-tabs-tokens"
            icon="key-outline"
            label={t('daemon.mobile.tab.tokens')}
            subtitle={t('daemon.mobile.tab.tokensHint')}
            onPress={() => setSection('tokens')}
          />
          <View style={screenStyles.mobileInsetSeparator} />
          <SettingsRow
            testID="daemon-section-tabs-provider"
            icon="cube-outline"
            label={t('daemon.mobile.tab.provider')}
            subtitle={t('daemon.mobile.tab.providerHint')}
            onPress={() => setSection('provider')}
          />
          <View style={screenStyles.mobileInsetSeparator} />
          <SettingsRow
            testID="daemon-section-tabs-runtime"
            icon="terminal-outline"
            label={t('daemon.mobile.tab.runtime')}
            subtitle={t('daemon.mobile.tab.runtimeHint')}
            onPress={() => setSection('runtime')}
          />
        </View>
      </View>
    </View>
  );

  const overviewPage = (
    <DaemonOverviewSection
      cfg={cfg}
      alias={alias}
      nodeId={daemon?.node_id ?? (lookup.kind === 'ready' ? lookup.daemon?.daemon_node_id ?? null : null)}
      nodeHostname={daemon?.hostname ?? (lookup.kind === 'ready' ? lookup.daemon?.hostname ?? null : null)}
      supervisor={lookup.kind === 'ready' ? lookup.daemon : null}
      listing={listing}
      daemonVersion={daemonSession?.version ?? null}
      offline={isDaemonOffline(daemonStatus)}
      refreshTick={refreshTick}
      onRefresh={load}
    />
  );

  const nodesPage = (
    <ScrollView
      style={screenStyles.content}
      contentContainerStyle={[screenStyles.contentInner, layout === 'stack' && screenStyles.contentInnerStack]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
    >
      <View style={screenStyles.pageHeading}>
        {layout === 'split' ? <Text style={screenStyles.pageTitle}>{t('daemon.mgmt.nodesCount', { count: rows.length })}</Text> : null}
        {daemonActions}
      </View>
      <View style={[screenStyles.nodeGrid, layout === 'stack' && screenStyles.nodeGridStack]}>
        <PendingPanelCard testID="daemon-managed-list" style={layout === 'stack' ? screenStyles.nodeListStack : screenStyles.nodeList}>
          {list}
        </PendingPanelCard>
        <PendingPanelCard testID="daemon-managed-detail" style={layout === 'stack' ? screenStyles.nodeDetailStack : screenStyles.nodeDetail}>
          {detail}
        </PendingPanelCard>
      </View>
    </ScrollView>
  );

  const runtimeHost: RuntimeHostContext = lookup.kind === 'loading'
    ? { kind: 'pending' }
    : lookup.kind === 'unsupported'
      ? { kind: 'unsupported' }
      : lookup.kind === 'error'
        ? { kind: 'error' }
        : lookup.kind === 'ready' && lookup.ambiguous
          ? { kind: 'several' }
          : lookup.daemon
            ? { kind: 'daemon', daemon: lookup.daemon }
            : { kind: 'unlisted' };
  const integrationPage = pendingSection === 'runtime' ? (
    <ScrollView style={screenStyles.content} contentContainerStyle={screenStyles.contentInner} keyboardShouldPersistTaps="handled">
      <Text style={screenStyles.pageTitle}>{t(INTEGRATION_TITLE.runtime)}</Text>
      <RuntimeSupportPane layer="daemon" host={runtimeHost} cfg={cfg} />
    </ScrollView>
  ) : pendingSection === 'skills' ? (
    // 真数据:这台 daemon 自己的 SKILLS。
    <ScrollView style={screenStyles.content} contentContainerStyle={screenStyles.contentInner} keyboardShouldPersistTaps="handled">
      <Text style={screenStyles.pageTitle}>{t(INTEGRATION_TITLE.skills)}</Text>
      <DaemonSkillsPane cfg={cfg} alias={alias} node={daemon} supervisorOnline={lookup.kind === 'ready' ? lookup.daemon?.online : undefined} />
    </ScrollView>
  ) : pendingSection === 'provider' ? (
    <ScrollView style={screenStyles.content} contentContainerStyle={screenStyles.contentInner} keyboardShouldPersistTaps="handled">
      <DaemonProvidersPane cfg={cfg} alias={alias} daemonId={daemon?.node_id}
        daemonVersion={daemonSession?.node_id === daemon?.node_id ? daemonSession?.version : undefined}
        offline={isDaemonOffline(daemonStatus)} />
    </ScrollView>
  ) : pendingSection === 'tokens' ? (
    <ScrollView style={screenStyles.content} contentContainerStyle={screenStyles.contentInner} keyboardShouldPersistTaps="handled">
      <ScopedSecretsSection cfg={cfg} daemonId={daemon?.node_id ?? (lookup.kind === 'ready' ? lookup.daemon?.daemon_node_id : null)} secretGrantsCapable={daemon?.secret_grants_capable} alias={alias} />
    </ScrollView>
  ) : pendingSection ? (
    <ScrollView style={screenStyles.content} contentContainerStyle={screenStyles.contentInner} keyboardShouldPersistTaps="handled">
      <Text style={screenStyles.pageTitle}>{t(INTEGRATION_TITLE[pendingSection])}</Text>
      <BackendPendingIntegration layer="daemon" tab={pendingSection} showTabs={false} testIDPrefix="daemon-pending" />
    </ScrollView>
  ) : null;

  return (
    <View testID="daemon-management" style={{ flex: 1, backgroundColor: layout === 'stack' && menuOpen ? colors.groupedBg : colors.bg }} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
      {header}
      {stackShowsMenu(layout, menuOpen) ? (
        <ScrollView
          testID="daemon-section-menu"
          style={{ flex: 1, backgroundColor: colors.groupedBg }}
          contentContainerStyle={screenStyles.mobileMenuContent}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
        >
          {mobileMenu}
        </ScrollView>
      ) : (
        <View style={[screenStyles.body, layout === 'stack' && screenStyles.bodyStack]}>
          {layout === 'stack' ? null : sectionNav}
          {stackShowsSection(layout, menuOpen) ? (section === 'overview' ? overviewPage : section === 'nodes' ? nodesPage : integrationPage) : null}
        </View>
      )}
      {pending ? (
        <DialogFrame
          testID="daemon-mgmt-confirm-dialog"
          title={t(CONFIRM_TITLE[pending])}
          closeLabel={t('daemon.mgmt.cancel')}
          onClose={() => { if (!busy) { setPending(null); setConfirmAlias(''); } }}
          footer={(
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm }}>
              <Pressable accessibilityRole="button" disabled={busy} onPress={() => { if (!busy) { setPending(null); setConfirmAlias(''); } }} style={({ pressed }) => [buttonStyle('secondary'), pressed && { opacity: 0.8 }]}>
                <Text style={buttonTextStyle('secondary')}>{t('daemon.mgmt.cancel')}</Text>
              </Pressable>
              <Pressable
                testID="daemon-mgmt-confirm"
                accessibilityRole="button"
                disabled={busy || (pending === 'delete' && confirmAlias !== selected?.alias)}
                onPress={() => { void run(pending); }}
                style={({ pressed }) => [buttonStyle('primary'), pending === 'delete' && { backgroundColor: colors.failed }, (busy || (pending === 'delete' && confirmAlias !== selected?.alias)) && { opacity: 0.4 }, pressed && { opacity: 0.85 }]}
              >
                <Text style={buttonTextStyle('primary')}>{busy ? t('daemon.mgmt.working') : t('daemon.mgmt.confirm')}</Text>
              </Pressable>
            </View>
          )}
        >
          <View style={{ gap: spacing.md }}>
            <Text style={{ color: colors.textSecondary, fontSize: type.body, lineHeight: 20 }}>
              {pending === 'delete'
                ? t('daemon.mgmt.confirmDeleteBody', { alias: selected?.alias ?? '' })
                : pending === 'start'
                  ? t('daemon.mgmt.confirmStartBody', { alias: selected?.alias ?? '' })
                  : t('daemon.mgmt.confirmBody', { alias: selected?.alias ?? '' })}
            </Text>
            {pending === 'delete' ? (
              <TextInput
                testID="daemon-mgmt-confirm-alias"
                value={confirmAlias}
                onChangeText={setConfirmAlias}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={selected?.alias}
                placeholderTextColor={colors.textMuted}
                style={{ color: colors.text, borderWidth: 1, borderColor: colors.border, borderRadius: radius.control, padding: spacing.md, fontSize: type.body }}
              />
            ) : null}
          </View>
        </DialogFrame>
      ) : null}
      {cloneRow && daemon?.node_id ? (
        <CloneNodeDialog
          cfg={cfg}
          source={{ nodeId: cloneRow.nodeId, alias: cloneRow.alias, name: cloneRow.name, daemonNodeId: daemon.node_id }}
          takenNames={(nodes ?? []).flatMap(item => [item.alias, item.node_name ?? ''].map(value => value.trim()).filter(Boolean))}
          onClose={() => setCloneRowId(null)}
          onDone={outcome => {
            setCloneNotice({ demo: outcome.demo, pending: outcome.pending, text: cloneNoticeMessage(outcome, t) });
            if (outcome.pending) void load();
          }}
        />
      ) : null}
    </View>
  );
}

const DAEMON_WIDE = 960;
const DAEMON_NARROW = 390;

function messageTone(message: string): string {
  const submitted = (['start', 'restart', 'stop', 'delete'] as const).some(id => message === t(`daemon.mgmt.submitted.${id}`));
  return submitted ? colors.running : colors.failed;
}

function DaemonSettingsNavItem({ testID, icon, title, level, hint, active, disabled, onPress }: {
  testID: string;
  icon: string;
  title: string;
  level: string;
  hint: string;
  active: boolean;
  disabled?: boolean;
  onPress?: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ selected: active, disabled: !!disabled }}
      disabled={disabled || !onPress}
      onPress={onPress}
      style={({ pressed }) => [
        screenStyles.sectionItem,
        active && screenStyles.sectionItemActive,
        (disabled || !onPress) && { opacity: 0.45 },
        pressed && onPress && !disabled && { opacity: 0.65 },
      ]}
    >
      <Ionicons name={icon as 'settings-outline'} size={18} color={active ? colors.accent : colors.textSecondary} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={[screenStyles.sectionItemText, active && screenStyles.sectionItemTextActive]} numberOfLines={2}>{title}</Text>
        <Text style={screenStyles.sectionItemHint} numberOfLines={2}>
          <Text style={screenStyles.sectionItemLevel}>{level}</Text>
          {' · '}
          {hint}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={16} color={colors.textMuted} />
    </Pressable>
  );
}

function Fact({ label, value, dot, testID }: { label: string; value: string; dot?: string; testID?: string }) {
  return (
    <View testID={testID} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minWidth: 0 }}>
      <Text style={{ color: colors.textMuted, fontSize: type.small, width: 72 }}>{label}</Text>
      {dot ? <View style={{ width: 7, height: 7, borderRadius: radius.pill, backgroundColor: dot }} /> : null}
      <Text style={{ color: colors.text, fontSize: type.body, flex: 1 }} numberOfLines={2}>{value}</Text>
    </View>
  );
}

function ActionNotes({ actions }: { actions: MgmtAction[] }) {
  const notes = [...new Set(actions.map(action => actionReason(action)).filter(Boolean))];
  return (
    <View style={{ gap: spacing.xs }}>
      {notes.map(reason => {
        return (
          <Text key={reason} style={{ color: colors.textMuted, fontSize: type.small, lineHeight: 18 }}>
            {reason}
          </Text>
        );
      })}
    </View>
  );
}

function MgmtButton({ action, onPress, testID, busy, tone }: {
  action: MgmtAction;
  onPress: () => void;
  testID: string;
  busy: boolean;
  tone?: NodeActionTone;
}) {
  const reason = actionReason(action);
  const label = t(ACTION_LABEL[action.id]);
  const visual = tone ? nodeActionVisual({
    card: colors.card, border: colors.border, textSecondary: colors.textSecondary,
    blocked: colors.blocked, failed: colors.failed, accent: colors.accent,
  }, tone) : null;
  const primary = action.id === 'create';
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: !action.enabled || busy }}
      accessibilityLabel={reason ? `${label}. ${reason}` : label}
      disabled={!action.enabled || busy}
      onPress={onPress}
      style={({ pressed }) => [
        visual ? {
          minHeight: 40,
          paddingHorizontal: spacing.lg,
          paddingVertical: spacing.sm,
          borderRadius: radius.control,
          borderWidth: 1,
          alignItems: 'center' as const,
          justifyContent: 'center' as const,
          borderColor: visual.borderColor,
          backgroundColor: visual.backgroundColor,
        } : buttonStyle(primary ? 'primary' : 'secondary'),
        (!action.enabled || busy) && { opacity: 0.45 },
        pressed && action.enabled && !busy && { opacity: 0.85 },
      ]}
    >
      <Text style={visual ? { color: visual.textColor, fontSize: type.body, fontWeight: weight.strong } : buttonTextStyle(primary ? 'primary' : 'secondary')}>{label}</Text>
    </Pressable>
  );
}

function Row({ row, selected, compact, opensChat, onPress, onClone }: {
  row: ReturnType<typeof managedRows>[number];
  selected: boolean;
  compact?: boolean;
  opensChat?: boolean;
  onPress: () => void;
  onClone: () => void;
}) {
  const dot = row.status.online === null ? colors.rest : statusColor(row.status.text, row.status.online);
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.md,
        backgroundColor: selected ? colors.rowActive : 'transparent',
      }}
    >
      <Pressable
        testID={`daemon-mgmt-row-${row.nodeId}`}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={`${row.name}, ${statusLabel(row.status)}, ${runtimeLabel(row.runtime)}, ${nodeTypeLabel(row.type)}${opensChat ? `, ${t('daemon.mgmt.openChat')}` : ''}`}
        onPress={onPress}
        style={({ pressed }) => [{ flex: 1, minWidth: 0, gap: spacing.xs }, pressed && { opacity: 0.75 }]}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
          <View style={{ width: 7, height: 7, borderRadius: radius.pill, backgroundColor: dot }} />
          <Text style={{ color: colors.text, fontSize: type.body, fontWeight: weight.strong, flex: 1 }} numberOfLines={1}>{row.name}</Text>
        </View>
        {row.name !== row.alias ? <Text style={{ color: colors.textMuted, fontSize: type.small, paddingLeft: 15 }} numberOfLines={1}>{row.alias}</Text> : null}
        <Text style={{ color: colors.textSecondary, fontSize: type.small, paddingLeft: 15 }} numberOfLines={compact ? 1 : 3}>
          {compact
            ? `${statusLabel(row.status)} · ${nodeTypeLabel(row.type)}`
            : `${t('daemon.mgmt.field.status')} ${statusLabel(row.status)}\n${t('daemon.mgmt.field.runtime')} ${runtimeLabel(row.runtime)}\n${t('daemon.mgmt.field.type')} ${nodeTypeLabel(row.type)}`}
        </Text>
      </Pressable>
      <CloneNodeButton testID={`daemon-mgmt-clone-${row.nodeId}`} onPress={onClone} />
    </View>
  );
}

const makeScreenStyles = () =>
  StyleSheet.create({
    body: { flex: 1, minHeight: 0, flexDirection: 'row' },
    bodyStack: { flexDirection: 'column' },
    sectionNav: {
      width: 248,
      flexShrink: 0,
      paddingVertical: spacing.sm,
      borderRightWidth: 1,
      borderRightColor: colors.border,
      backgroundColor: colors.bg,
    },
    sectionNavStack: {
      width: '100%',
      borderRightWidth: 0,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      paddingBottom: spacing.md,
    },
    sectionLabel: {
      color: colors.textMuted,
      fontSize: type.caption,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
      paddingBottom: spacing.sm,
    },
    sectionItem: {
      minHeight: 42,
      marginHorizontal: spacing.sm,
      paddingHorizontal: spacing.md,
      borderRadius: radius.item,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
    },
    sectionItemActive: { backgroundColor: colors.rowActive },
    sectionItemText: { color: colors.textSecondary, fontSize: 13, fontWeight: weight.medium, flex: 1 },
    sectionItemTextActive: { color: colors.text, fontWeight: weight.strong },
    sectionItemHint: { color: colors.textMuted, fontSize: type.caption, lineHeight: 16 },
    sectionItemLevel: { color: colors.accent, fontWeight: weight.strong },
    content: { flex: 1, minWidth: 0 },
    contentInner: { width: '100%', padding: spacing.xl, paddingBottom: spacing.xl * 2, gap: spacing.lg },
    contentInnerStack: { padding: spacing.lg, paddingBottom: spacing.xl * 2, gap: spacing.md },
    mobileHeader: {
      minHeight: 54,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: colors.card,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    mobileHeaderBtn: {
      width: 34,
      height: 34,
      borderRadius: radius.item,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    mobileHeaderTitleWrap: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    mobileHeaderTitle: {
      color: colors.text,
      fontSize: type.title,
      fontWeight: weight.strong,
    },
    mobileHeaderScope: {
      color: colors.textMuted,
      fontSize: type.caption,
    },
    mobileMenuContent: {
      paddingTop: spacing.md,
      paddingBottom: spacing.xl * 2,
    },
    mobileSummaryWrap: {
      marginHorizontal: SETTINGS_GUTTER,
    },
    mobileSummaryCard: {
      borderRadius: radius.surface,
      backgroundColor: colors.groupedRow,
      paddingHorizontal: SETTINGS_ROW_PAD_X,
      paddingVertical: spacing.md + 2,
      overflow: 'hidden',
      ...elevated('raised'),
    },
    mobileSummaryCardPressed: {
      backgroundColor: colors.groupedRowPressed,
    },
    mobileSummaryTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
    },
    mobileSummaryIcon: {
      width: 40,
      height: 40,
      borderRadius: radius.control,
      backgroundColor: colors.subtleFill,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    mobileSummaryCopy: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    mobileSummaryNameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minWidth: 0,
    },
    mobileSummaryName: {
      color: colors.text,
      fontSize: 16,
      fontWeight: weight.strong,
      flexShrink: 1,
      minWidth: 0,
    },
    mobileStatusPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: radius.pill,
      flexShrink: 0,
    },
    mobileStatusDot: {
      width: 6,
      height: 6,
      borderRadius: radius.pill,
    },
    mobileStatusText: {
      fontSize: 11,
      fontWeight: weight.strong,
    },
    mobileSummaryMeta: {
      color: colors.textMuted,
      fontSize: type.small,
    },
    mobileSummaryDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
      marginTop: spacing.md,
      marginBottom: spacing.sm + 2,
    },
    mobileSummaryFoot: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    mobileSummaryFootTitle: {
      color: colors.text,
      fontSize: type.small,
      fontWeight: weight.medium,
      flexShrink: 0,
    },
    mobileSummaryFootHint: {
      color: colors.textMuted,
      fontSize: type.caption,
      flex: 1,
      minWidth: 0,
    },
    mobileIntegrationsWrap: {
      paddingTop: spacing.lg + spacing.xs,
    },
    mobileGroupTitle: {
      color: colors.textMuted,
      fontSize: 13,
      paddingHorizontal: SETTINGS_GUTTER + SETTINGS_ROW_PAD_X,
      paddingBottom: spacing.xs + 2,
    },
    mobileIntegrationsCard: {
      marginHorizontal: SETTINGS_GUTTER,
      borderRadius: radius.surface,
      backgroundColor: colors.groupedRow,
      overflow: 'hidden',
      ...elevated('raised'),
    },
    mobileInsetSeparator: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
      marginLeft: SETTINGS_ROW_PAD_X,
    },
    mobileBleedGroup: {
      marginHorizontal: -spacing.lg,
      marginTop: -spacing.md,
    },
    pageHeading: { gap: spacing.md },
    pageTitle: { color: colors.text, fontSize: type.title, fontWeight: weight.strong },
    nodeGrid: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md },
    nodeGridStack: { flexDirection: 'column', alignItems: 'stretch' },
    nodeList: { flexGrow: 1, flexShrink: 1, flexBasis: 420, minWidth: 0, paddingHorizontal: 0, overflow: 'hidden' },
    nodeDetail: { flexGrow: 2, flexShrink: 1, flexBasis: 520, minWidth: 0 },
    nodeListStack: { width: '100%', paddingHorizontal: 0, overflow: 'hidden' },
    nodeDetailStack: { width: '100%' },
  });

let screenStyles = makeScreenStyles();
onThemeChange(() => {
  screenStyles = makeScreenStyles();
});
