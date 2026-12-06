// #5997 Local 体验 ⑥｜桌面端「本机创建节点」一屏极速创建。
//
// 严格遵循 ANet负责人 审定口径与 3 条硬标准：
// 1. 一屏主路径极简：默认选中「这台电脑（本机）」、本机已就绪 AI 运行时、预填自动名（回车即建），2 次点击直达聊天；
// 2. 工作目录默认自动创建，原生系统文件夹选择框（macOS Finder / Windows 目录框）与最近目录收在「更多选项」；
// 3. 本机 daemon 未启动/未安装时支持云端/团队/本地 Hub 一键拉起，首次安装前弹 1 句人话确认，之后不再询问。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from './ui-text';
import { Ionicons } from './icons';
import {
  createNode,
  fetchCreateRequestStatus,
  fetchHostSupervisors,
  fetchHubHealthCapabilities,
  fetchNodeStatus,
  fetchStatus,
  type CreateNodeRequest,
  type HostSupervisorDaemon,
  type HubConfig,
  type Session,
} from './api';
import { fetchAuthMe } from './user-admin-api';
import { fetchOrg } from './org-api';
import {
  CREATE_NODE_DEPARTMENT_CAPABILITY,
  defaultDepartment,
  departmentChoices,
  deptScopeFor,
  type DeptChoice,
} from './create-node-department';
import { buildCreateNodeSpec, describeCopresenceError } from './create-node-request';
import { creationConfirmed, createRequestVerdict, timeoutMessage, type CreateRequestVerdict } from './create-request-status';
import {
  defaultWorkdir,
  describeWorkdirError,
  randomHex6,
  workdirError,
  workdirForRequest,
  workdirRootOf,
  workdirSlug,
} from './create-node-workdir';
import { isTauriDesktop } from './desktop-download';
import { buttonStyle, buttonTextStyle } from './elevation';
import {
  installLocalDaemonForHub,
  scanLocalDaemonForHub,
  type LocalDaemonInstallReport,
  type LocalDaemonScan,
} from './local-daemon';
import {
  classifyRuntimesForDaemon,
  friendlyLocalDaemonError,
  loadLocalDaemonInstallConfirmed,
  loadRecentWorkdirs,
  LOCAL_DAEMON_CONFIRM_TEXT,
  markLocalDaemonInstallConfirmed,
  needsLocalDaemonInstallConfirm,
  orderDaemonsLocalFirst,
  pickDefaultDaemon,
  pickNativeDirectory,
  pickRecommendedRuntime,
  rememberRecentWorkdir,
  suggestDefaultNodeName,
} from './local-quick-create';
import { checkNodeName, describeNodeNameRejection, normalizeNodeName, NODE_NAME_HINT } from './node-name';
import { colors, onThemeChange, radius, spacing } from './theme';

export interface LocalQuickCreateScreenProps {
  cfg: HubConfig;
  onClose: () => void;
  /** 节点创建并确认上线后，直接打开新节点聊天页。 */
  onCreated: (alias: string, networkId?: string) => void;
  /** 「更多选项」里提供的高级向导入口（需要自定义 Provider / 高级 flags 时使用）。 */
  onOpenWizard: (daemon: HostSupervisorDaemon) => void;
}

type CreatePhase = 'idle' | 'creating' | 'awaiting' | 'done' | 'error';

export default function LocalQuickCreateScreen({
  cfg,
  onClose,
  onCreated,
  onOpenWizard,
}: LocalQuickCreateScreenProps) {
  const scopeKey = `${cfg.serverUrl}|${cfg.networkId ?? ''}|${cfg.profileId ?? cfg.username ?? ''}`;
  const isDesktopApp = isTauriDesktop();

  // ── 1. 主机列表 + 本机 daemon 探测 + 现有节点名（用于默认名避重）──
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [daemons, setDaemons] = useState<HostSupervisorDaemon[]>([]);
  const [localScan, setLocalScan] = useState<LocalDaemonScan | null>(null);
  const [existingAliases, setExistingAliases] = useState<string[]>([]);
  const [selectedDaemonId, setSelectedDaemonId] = useState<string | null>(null);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);

  // ── 2. 本机 daemon 一键拉起（含首次安装 1 句人话确认）──
  const [installConfirmed, setInstallConfirmed] = useState(() => loadLocalDaemonInstallConfirmed());
  const [confirmDialogOpen, setConfirmDialogOpen] = useState(false);
  const [startingLocalDaemon, setStartingLocalDaemon] = useState(false);
  const [daemonReport, setDaemonReport] = useState<LocalDaemonInstallReport | null>(null);
  const [daemonStartError, setDaemonStartError] = useState<string | null>(null);
  const [daemonLogsOpen, setDaemonLogsOpen] = useState(false);

  // ── 3. 运行时、预填名称、模型、工作目录（收在「更多选项」）、部门 ──
  const [runtimeId, setRuntimeId] = useState<string>('claude-code-cli');
  const [unavailableOpen, setUnavailableOpen] = useState(false);
  const [name, setName] = useState<string>('');
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  const [model, setModel] = useState<string>('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [workdirEdited, setWorkdirEdited] = useState<string | null>(null);
  const [recentWorkdirs, setRecentWorkdirs] = useState<string[]>(() => loadRecentWorkdirs(scopeKey));
  const [workdirFallback] = useState(() => `node-${randomHex6()}`);
  const [deptChoices, setDeptChoices] = useState<DeptChoice[]>([]);
  const [deptValue, setDeptValue] = useState<string | null>(null);

  // ── 4. 创建与上线监测状态 ──
  const [phase, setPhase] = useState<CreatePhase>('idle');
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [createdAlias, setCreatedAlias] = useState<string>('');
  const submittedSpec = useRef<CreateNodeRequest['node_spec'] | null>(null);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => {
    setRecentWorkdirs(loadRecentWorkdirs(scopeKey));
  }, [scopeKey]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [supRes, statusRes, scanRes] = await Promise.all([
        fetchHostSupervisors(cfg),
        fetchStatus(cfg).catch(() => null),
        isDesktopApp
          ? scanLocalDaemonForHub({ serverUrl: cfg.serverUrl, token: cfg.token, networkId: cfg.networkId }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!aliveRef.current) return;
      if (!supRes.ok) {
        setLoadError(supRes.error || '暂时无法获取主机列表，请稍后重试');
        setDaemons([]);
      } else {
        setDaemons(supRes.daemons);
      }
      setLocalScan(scanRes);
      const aliases = Array.isArray(statusRes?.sessions)
        ? statusRes!.sessions.map(s => s.alias).filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        : [];
      setExistingAliases(aliases);
    } catch (err) {
      if (!aliveRef.current) return;
      setLoadError(String(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [cfg, isDesktopApp]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // 部门（仅当 Hub 支持且有可选部门时在「更多选项」里显示）
  useEffect(() => {
    let alive = true;
    void (async () => {
      const caps = await fetchHubHealthCapabilities(cfg).catch(() => [] as string[]);
      if (!alive || !caps.includes(CREATE_NODE_DEPARTMENT_CAPABILITY)) return;
      const me = await fetchAuthMe(cfg).catch(() => null);
      const netId = cfg.networkId || (typeof me?.current_network === 'string' ? me.current_network : me?.current_network?.network_id) || '';
      if (!alive || !netId) return;
      const org = await fetchOrg(cfg, netId).catch(() => null);
      if (!alive) return;
      const scope = deptScopeFor(me, netId, org);
      const choices = departmentChoices(org, scope);
      setDeptChoices(choices);
      setDeptValue(defaultDepartment(choices, scope));
    })();
    return () => { alive = false; };
  }, [cfg]);

  const orderedDaemons = useMemo(
    () => orderDaemonsLocalFirst(daemons, localScan),
    [daemons, localScan],
  );
  const localDaemonItem = useMemo(
    () => orderedDaemons.find(x => x.isLocal) ?? null,
    [orderedDaemons],
  );
  const selectedItem = useMemo(() => {
    if (selectedDaemonId) {
      const hit = orderedDaemons.find(x => x.daemon.daemon_node_id === selectedDaemonId);
      if (hit) return hit;
    }
    return pickDefaultDaemon(orderedDaemons);
  }, [orderedDaemons, selectedDaemonId]);

  const selectedDaemon = selectedItem?.daemon ?? null;

  const classifiedRuntimes = useMemo(
    () => classifyRuntimesForDaemon(selectedDaemon),
    [selectedDaemon],
  );
  const selectableRuntimes = useMemo(
    () => classifiedRuntimes.filter(r => r.selectable),
    [classifiedRuntimes],
  );
  const unavailableRuntimes = useMemo(
    () => classifiedRuntimes.filter(r => !r.selectable),
    [classifiedRuntimes],
  );
  const activeRuntime = useMemo(() => {
    const cur = classifiedRuntimes.find(r => r.def.id === runtimeId && r.selectable);
    return cur ?? pickRecommendedRuntime(classifiedRuntimes);
  }, [classifiedRuntimes, runtimeId]);

  // 当选中主机变化或初始加载完成时，同步默认推荐运行时、默认模型和预填默认名
  useEffect(() => {
    if (!activeRuntime) return;
    if (activeRuntime.def.id !== runtimeId) {
      setRuntimeId(activeRuntime.def.id);
    }
    const nextModel = activeRuntime.def.models.includes(model)
      ? model
      : (activeRuntime.def.models[0] ?? '');
    if (nextModel !== model) {
      setModel(nextModel);
    }
  }, [activeRuntime, runtimeId, model]);

  useEffect(() => {
    if (nameManuallyEdited) return;
    const targetRt = activeRuntime?.def.id ?? runtimeId;
    setName(suggestDefaultNodeName(targetRt, existingAliases));
  }, [activeRuntime?.def.id, runtimeId, existingAliases, nameManuallyEdited]);

  // ── 轮询新节点上线：800ms 紧凑节奏，确认上线立刻自动进聊天页 ──
  useEffect(() => {
    if (phase !== 'awaiting' || !requestId || !createdAlias) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const alive = () => active && aliveRef.current;
    let lastVerdict: CreateRequestVerdict = { kind: 'unknown' };

    const deadline = setTimeout(() => {
      if (!alive()) return;
      active = false;
      clearTimeout(timer);
      setPhase('error');
      setStatusMsg(timeoutMessage(lastVerdict));
    }, 45_000);

    const tick = async () => {
      if (!alive()) return;
      try {
        const row = await fetchCreateRequestStatus(cfg, requestId);
        if (!alive()) return;
        lastVerdict = createRequestVerdict(row, createdAlias);
        if (lastVerdict.kind === 'failed') {
          setPhase('error');
          setStatusMsg(`创建失败：${lastVerdict.text}`);
          return;
        }
        if (lastVerdict.kind === 'waiting' && lastVerdict.text) {
          setStatusMsg(lastVerdict.text);
        }
        const data = await fetchNodeStatus(cfg, createdAlias);
        if (!alive()) return;
        const list: Session[] = Array.isArray(data?.sessions) ? data.sessions : [];
        const latest = await fetchCreateRequestStatus(cfg, requestId);
        if (!alive()) return;
        lastVerdict = createRequestVerdict(latest, createdAlias);
        if (lastVerdict.kind === 'failed') {
          setPhase('error');
          setStatusMsg(`创建失败：${lastVerdict.text}`);
          return;
        }
        if (creationConfirmed(latest, {
          requestId,
          name: createdAlias,
          runtime: activeRuntime?.def.id ?? runtimeId,
          requireLaunchVerification: submittedSpec.current?.flags?.opencodeGeneration === 'v2',
        }, list)) {
          setPhase('done');
          setStatusMsg(`已上线，正在进入「${createdAlias}」聊天…`);
          onCreated(createdAlias, cfg.networkId);
          return;
        }
      } catch { /* transient network error; keep polling until deadline */ }
      if (alive()) {
        timer = setTimeout(tick, 800);
      }
    };
    timer = setTimeout(tick, 700);
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [phase, requestId, createdAlias, cfg, activeRuntime?.def.id, runtimeId, onCreated]);

  // ── 派生校验 ──
  const nameCheck = checkNodeName(name);
  const workdirRoot = selectedDaemon ? workdirRootOf(selectedDaemon) : null;
  const autoFolder = workdirSlug(name, workdirFallback);
  const effectiveWorkdir = workdirEdited ?? (workdirRoot ? defaultWorkdir(workdirRoot, autoFolder) : '');
  const wdError = workdirRoot && workdirEdited !== null ? workdirError(workdirEdited, workdirRoot) : null;
  const busy = phase === 'creating' || phase === 'awaiting' || phase === 'done';
  const canCreate = Boolean(
    selectedDaemon
    && selectedDaemon.online === true
    && selectedDaemon.can_create_nodes !== false
    && activeRuntime?.selectable
    && nameCheck.ok
    && !wdError
    && !busy
    && !startingLocalDaemon,
  );

  // ── 本机 daemon 一键开启/安装（云端/团队/本地 Hub 均可用）──
  const runLocalDaemonStart = async () => {
    setConfirmDialogOpen(false);
    setStartingLocalDaemon(true);
    setDaemonStartError(null);
    setDaemonReport(null);
    try {
      const rep = await installLocalDaemonForHub({
        serverUrl: cfg.serverUrl,
        token: cfg.token,
        networkId: cfg.networkId,
      });
      if (!aliveRef.current) return;
      setDaemonReport(rep);
      if (rep.ok) {
        markLocalDaemonInstallConfirmed();
        setInstallConfirmed(true);
        if (rep.nodeId) setSelectedDaemonId(rep.nodeId);
        await loadAll();
      } else {
        setDaemonStartError(rep.error || '本机后台服务未能完成启动');
      }
    } catch (err) {
      if (!aliveRef.current) return;
      setDaemonStartError(String(err));
    } finally {
      if (aliveRef.current) setStartingLocalDaemon(false);
    }
  };

  const handleClickStartLocalDaemon = () => {
    if (startingLocalDaemon) return;
    if (needsLocalDaemonInstallConfirm(localScan, installConfirmed)) {
      setConfirmDialogOpen(true);
      return;
    }
    void runLocalDaemonStart();
  };

  const handlePickDirectory = async () => {
    const startAt = workdirEdited || recentWorkdirs[0] || workdirRoot || undefined;
    const picked = await pickNativeDirectory(startAt);
    if (!picked) return;
    setWorkdirEdited(picked);
    setRecentWorkdirs(rememberRecentWorkdir(scopeKey, picked));
  };

  const handleCreate = async () => {
    if (!canCreate || !selectedDaemon || !activeRuntime) return;
    const cleanName = normalizeNodeName(name);
    setPhase('creating');
    setStatusMsg(`正在「${selectedItem?.displayLabel ?? selectedDaemon.alias}」上创建 ${cleanName}…`);
    const node_spec = buildCreateNodeSpec({
      name: cleanName,
      runtimeId: activeRuntime.def.id,
      model: model || activeRuntime.def.models[0] || '',
      runtimeModels: activeRuntime.def.models,
      permissionMode: 'default',
      maxTurns: '',
      budget: '',
      opencodeGeneration: 'v1',
      opencodeUnsafeTools: false,
      codexAutoExecute: true,
      workdirField: workdirForRequest(workdirRoot, effectiveWorkdir),
    });
    submittedSpec.current = node_spec;
    const res = await createNode(cfg, {
      daemon_node_id: selectedDaemon.daemon_node_id,
      node_spec,
      ...(deptChoices.length > 0 && deptValue ? { department_id: deptValue } : {}),
    });
    if (!aliveRef.current) return;
    if (res.ok && res.request_id) {
      if (workdirEdited) {
        setRecentWorkdirs(rememberRecentWorkdir(scopeKey, workdirEdited));
      }
      setCreatedAlias(cleanName);
      setRequestId(res.request_id);
      setPhase('awaiting');
      setStatusMsg(`正在启动并连接「${cleanName}」，上线后自动打开聊天…`);
    } else if (res.ok) {
      setPhase('done');
      onCreated(cleanName, cfg.networkId);
    } else {
      setPhase('error');
      const humanErr = describeNodeNameRejection(res.error, cleanName, 'hub')
        ?? describeCopresenceError({ error: res.error, field: res.field, runtime: activeRuntime.def.id })
        ?? describeWorkdirError(res.error)
        ?? res.error;
      setStatusMsg(`创建失败：${humanErr}`);
    }
  };

  const showLocalDaemonCard = !loading && (
    !localDaemonItem
    || localDaemonItem.daemon.online !== true
    || localDaemonItem.daemon.can_create_nodes === false
  );
  const friendlyErr = daemonStartError ? friendlyLocalDaemonError(daemonStartError) : null;

  return (
    <View style={styles.root} testID="local-quick-create-screen">
      {/* 顶栏 */}
      <View style={styles.header} testID="quick-create-header">
        <View style={styles.headerTitles}>
          <Text style={styles.headerTitle}>
            {selectedItem?.isLocal ? '在本机新建节点' : '新建节点'}
          </Text>
          <Text style={styles.headerSub} numberOfLines={1}>
            选好 AI 直接创建，上线后自动进入聊天
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Pressable
            testID="quick-create-refresh"
            accessibilityRole="button"
            accessibilityLabel="刷新主机与运行时状态"
            disabled={loading || busy}
            onPress={() => { void loadAll(); }}
            style={({ pressed }) => [styles.iconBtn, (loading || busy) && styles.disabled, pressed && { opacity: 0.7 }]}
          >
            <Ionicons name="refresh-outline" size={16} color={colors.textSecondary} />
            <Text style={styles.iconBtnText}>刷新</Text>
          </Pressable>
          <Pressable
            testID="quick-create-close"
            accessibilityRole="button"
            accessibilityLabel="关闭新建节点"
            onPress={onClose}
            style={({ pressed }) => [styles.closeBtn, pressed && { opacity: 0.7 }]}
          >
            <Ionicons name="close" size={18} color={colors.textSecondary} />
          </Pressable>
        </View>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.column}>
          {loading ? (
            <View style={styles.loadingBox} testID="quick-create-loading">
              <ActivityIndicator color={colors.accent} />
              <Text style={styles.mutedText}>正在探测本机与可用 AI 运行时…</Text>
            </View>
          ) : loadError ? (
            <View style={styles.alertCard} testID="quick-create-load-error">
              <Text style={styles.alertTitle}>暂时无法读取主机列表</Text>
              <Text style={styles.alertBody}>{loadError}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => { void loadAll(); }}
                style={({ pressed }) => [styles.secondaryBtn, pressed && { opacity: 0.75 }]}
              >
                <Text style={styles.secondaryBtnText}>重试</Text>
              </Pressable>
            </View>
          ) : (
            <>
              {/* 本机 daemon 未启动/未安装时的一键拉起卡片（不限 Local Hub，不逼用户敲命令） */}
              {showLocalDaemonCard ? (
                <View style={styles.daemonBanner} testID="quick-create-local-daemon-banner">
                  <View style={styles.daemonBannerTop}>
                    <View style={styles.daemonBannerIcon}>
                      <Ionicons name="laptop-outline" size={18} color={colors.accent} />
                    </View>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={styles.daemonBannerTitle}>
                        {localDaemonItem ? '本机后台服务当前未就绪' : '在这台电脑上开启本机服务'}
                      </Text>
                      <Text style={styles.daemonBannerBody}>
                        {localDaemonItem
                          ? '本机服务暂时离线或需要更新，点一下即可重新拉起，无需敲终端命令。'
                          : '开启后即可直接在本机创建并运行 AI 节点，无需敲任何终端命令。'}
                      </Text>
                    </View>
                    {!confirmDialogOpen ? (
                      <Pressable
                        testID="quick-create-start-local-daemon"
                        accessibilityRole="button"
                        disabled={startingLocalDaemon || (localScan !== null && !localScan.supported)}
                        onPress={handleClickStartLocalDaemon}
                        style={({ pressed }) => [
                          styles.bannerBtn,
                          (startingLocalDaemon || (localScan !== null && !localScan.supported)) && styles.disabled,
                          pressed && { opacity: 0.8 },
                        ]}
                      >
                        <Text style={styles.bannerBtnText}>
                          {startingLocalDaemon
                            ? '开启中…'
                            : localDaemonItem
                              ? '一键重新拉起'
                              : '一键开启本机服务'}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {/* ANet负责人 硬标准 2：首次安装后台服务前 1 句人话确认 */}
                  {confirmDialogOpen ? (
                    <View style={styles.confirmBox} testID="quick-create-daemon-confirm">
                      <Text style={styles.confirmText}>{LOCAL_DAEMON_CONFIRM_TEXT}</Text>
                      <View style={styles.confirmActions}>
                        <Pressable
                          testID="quick-create-daemon-confirm-cancel"
                          accessibilityRole="button"
                          onPress={() => setConfirmDialogOpen(false)}
                          style={({ pressed }) => [styles.secondaryBtn, pressed && { opacity: 0.75 }]}
                        >
                          <Text style={styles.secondaryBtnText}>取消</Text>
                        </Pressable>
                        <Pressable
                          testID="quick-create-daemon-confirm-ok"
                          accessibilityRole="button"
                          onPress={() => { void runLocalDaemonStart(); }}
                          style={({ pressed }) => [styles.bannerBtn, pressed && { opacity: 0.8 }]}
                        >
                          <Text style={styles.bannerBtnText}>确认安装并开启</Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}

                  {startingLocalDaemon ? (
                    <View style={styles.inlineProgress} testID="quick-create-daemon-progress">
                      <ActivityIndicator size="small" color={colors.accent} />
                      <Text style={styles.mutedText}>
                        正在准备并启动本机后台服务…首次安装可能需要 1–3 分钟，完成后会自动刷新。
                      </Text>
                    </View>
                  ) : null}

                  {friendlyErr ? (
                    <View style={styles.daemonErrBox} testID="quick-create-daemon-error">
                      <Text style={styles.daemonErrTitle}>{friendlyErr.summary}</Text>
                      <Text style={styles.daemonErrNext}>{friendlyErr.nextStep}</Text>
                      <View style={styles.confirmActions}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => { void runLocalDaemonStart(); }}
                          style={({ pressed }) => [styles.secondaryBtn, pressed && { opacity: 0.75 }]}
                        >
                          <Text style={styles.secondaryBtnText}>重试</Text>
                        </Pressable>
                        {daemonReport && daemonReport.steps.length > 0 ? (
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => setDaemonLogsOpen(v => !v)}
                            style={({ pressed }) => [styles.linkBtn, pressed && { opacity: 0.7 }]}
                          >
                            <Text style={styles.linkBtnText}>{daemonLogsOpen ? '收起详情' : '查看详情'}</Text>
                          </Pressable>
                        ) : null}
                      </View>
                      {daemonLogsOpen && daemonReport ? (
                        <View style={styles.logBox}>
                          {daemonReport.steps.map((s, idx) => (
                            <View key={`${idx}-${s.name}`} style={{ gap: 2 }}>
                              <Text style={[styles.logStepTitle, { color: s.ok ? colors.running : colors.failed }]}>
                                {`${s.ok ? '✓' : '✗'} ${s.name}`}
                              </Text>
                              {s.output ? <Text style={styles.logStepOut} selectable>{s.output}</Text> : null}
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {/* 主一屏表单卡片（有可用主机时直接呈现：主机条 + AI 运行时 + 预填名字 + 更多选项 + 主按钮） */}
              {selectedDaemon ? (
                <View style={styles.card} testID="quick-create-form-card">
                  {/* 1. 运行主机条（默认置顶「这台电脑（本机）」） */}
                  <View style={styles.hostRow} testID="quick-create-host-row">
                    <View style={styles.hostRowLeft}>
                      <Ionicons
                        name={selectedItem?.isLocal ? 'laptop-outline' : 'server-outline'}
                        size={16}
                        color={colors.accent}
                      />
                      <Text style={styles.hostName} numberOfLines={1} testID="quick-create-host-label">
                        {selectedItem?.displayLabel ?? selectedDaemon.alias}
                      </Text>
                      {selectedItem?.isLocal ? (
                        <View style={styles.localPill} testID="quick-create-local-badge">
                          <Text style={styles.localPillText}>本机优先</Text>
                        </View>
                      ) : null}
                      <View
                        style={[
                          styles.statusDot,
                          { backgroundColor: selectedDaemon.online ? colors.running : colors.textMuted },
                        ]}
                      />
                      <Text style={styles.hostSub} numberOfLines={1}>
                        {selectedDaemon.hostname || selectedDaemon.alias}
                      </Text>
                    </View>
                    {orderedDaemons.length > 1 ? (
                      <Pressable
                        testID="quick-create-host-toggle"
                        accessibilityRole="button"
                        onPress={() => setHostMenuOpen(v => !v)}
                        style={({ pressed }) => [styles.linkBtn, pressed && { opacity: 0.7 }]}
                      >
                        <Text style={styles.linkBtnText}>
                          {hostMenuOpen ? '收起' : `切换主机（${orderedDaemons.length}）`}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {hostMenuOpen ? (
                    <View style={styles.hostList} testID="quick-create-host-list">
                      {orderedDaemons.map(item => {
                        const active = item.daemon.daemon_node_id === selectedDaemon.daemon_node_id;
                        return (
                          <Pressable
                            key={item.daemon.daemon_node_id}
                            testID={`quick-create-host-opt-${item.daemon.daemon_node_id}`}
                            accessibilityRole="radio"
                            accessibilityState={{ checked: active }}
                            onPress={() => {
                              setSelectedDaemonId(item.daemon.daemon_node_id);
                              setHostMenuOpen(false);
                              setWorkdirEdited(null);
                            }}
                            style={({ pressed }) => [
                              styles.hostOption,
                              active && styles.hostOptionActive,
                              pressed && { opacity: 0.8 },
                            ]}
                          >
                            <Ionicons
                              name={item.isLocal ? 'laptop-outline' : 'server-outline'}
                              size={15}
                              color={active ? colors.accent : colors.textSecondary}
                            />
                            <View style={{ flex: 1 }}>
                              <Text style={[styles.hostOptionName, active && { color: colors.accent }]} numberOfLines={1}>
                                {item.displayLabel}
                              </Text>
                              <Text style={styles.hostOptionSub} numberOfLines={1}>
                                {`${item.daemon.alias}${item.daemon.hostname ? ` · ${item.daemon.hostname}` : ''} · ${item.daemon.online ? '在线' : '离线'}`}
                              </Text>
                            </View>
                            {active ? <Ionicons name="checkmark" size={16} color={colors.accent} /> : null}
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}

                  <View style={styles.divider} />

                  {/* 2. 选择 AI 运行时（自动探测已就绪项排前） */}
                  <View style={styles.section}>
                    <View style={styles.sectionHeader}>
                      <Text style={styles.sectionLabel}>选择 AI</Text>
                      <Text style={styles.sectionHint}>已自动优先勾选本机就绪的运行时</Text>
                    </View>
                    <View style={styles.runtimeGrid} testID="quick-create-runtime-grid">
                      {(selectableRuntimes.length > 0 ? selectableRuntimes : classifiedRuntimes).map(item => {
                        const selected = activeRuntime?.def.id === item.def.id && item.selectable;
                        return (
                          <Pressable
                            key={item.def.id}
                            testID={`quick-create-runtime-${item.def.id}`}
                            accessibilityRole="radio"
                            accessibilityState={{ checked: selected, disabled: !item.selectable }}
                            disabled={!item.selectable || busy}
                            onPress={() => {
                              setRuntimeId(item.def.id);
                              setModel(item.def.models[0] ?? '');
                            }}
                            style={({ pressed }) => [
                              styles.runtimeCard,
                              selected && styles.runtimeCardSelected,
                              !item.selectable && styles.runtimeCardDisabled,
                              pressed && item.selectable && { opacity: 0.85 },
                            ]}
                          >
                            <View style={styles.runtimeCardTop}>
                              <Text
                                style={[
                                  styles.runtimeLabel,
                                  selected && styles.runtimeLabelSelected,
                                  !item.selectable && styles.runtimeLabelDisabled,
                                ]}
                                numberOfLines={1}
                              >
                                {item.def.label}
                              </Text>
                              <View
                                style={[
                                  styles.runtimeBadge,
                                  item.status === 'ready'
                                    ? styles.runtimeBadgeReady
                                    : item.status === 'available'
                                      ? styles.runtimeBadgeAvail
                                      : styles.runtimeBadgeOff,
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.runtimeBadgeText,
                                    item.status === 'ready'
                                      ? styles.runtimeBadgeTextReady
                                      : styles.runtimeBadgeTextMuted,
                                  ]}
                                >
                                  {item.badgeText}
                                </Text>
                              </View>
                            </View>
                            <Text style={styles.runtimeSub} numberOfLines={1}>
                              {item.reason ?? item.def.subtitle}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    {selectableRuntimes.length > 0 && unavailableRuntimes.length > 0 ? (
                      <View style={styles.unavailWrap}>
                        <Pressable
                          testID="quick-create-unavailable-toggle"
                          accessibilityRole="button"
                          onPress={() => setUnavailableOpen(v => !v)}
                          style={({ pressed }) => [styles.unavailToggle, pressed && { opacity: 0.7 }]}
                        >
                          <Ionicons
                            name={unavailableOpen ? 'chevron-down' : 'chevron-forward'}
                            size={13}
                            color={colors.textMuted}
                          />
                          <Text style={styles.unavailToggleText}>
                            {`暂不可用的运行时（${unavailableRuntimes.length}）`}
                          </Text>
                        </Pressable>
                        {unavailableOpen ? (
                          <View style={styles.unavailList}>
                            {unavailableRuntimes.map(item => (
                              <View key={item.def.id} style={styles.unavailRow} testID={`quick-create-runtime-${item.def.id}`}>
                                <Text style={styles.unavailName}>{item.def.label}</Text>
                                <Text style={styles.unavailReason} numberOfLines={1}>
                                  {`${item.badgeText} · ${item.reason ?? ''}`}
                                </Text>
                              </View>
                            ))}
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </View>

                  {/* 3. 节点名称（预填默认名，回车直建） */}
                  <View style={styles.section}>
                    <View style={styles.sectionHeader}>
                      <Text style={styles.sectionLabel}>节点名称</Text>
                      <Text style={styles.sectionHint}>已自动起好名字，可直接回车创建</Text>
                    </View>
                    <TextInput
                      testID="quick-create-name-input"
                      autoFocus
                      value={name}
                      onChangeText={v => {
                        setNameManuallyEdited(true);
                        setName(v);
                      }}
                      onSubmitEditing={() => { void handleCreate(); }}
                      placeholder="例如 Claude助手1"
                      placeholderTextColor={colors.textMuted}
                      editable={!busy}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        styles.input,
                        !nameCheck.ok && nameCheck.error !== 'empty' && styles.inputErr,
                      ]}
                    />
                    {!nameCheck.ok && nameCheck.error !== 'empty' ? (
                      <Text style={styles.errHint} testID="quick-create-name-error">{nameCheck.message}</Text>
                    ) : (
                      <Text style={styles.fieldHint}>{NODE_NAME_HINT}</Text>
                    )}
                  </View>

                  {/* 4. 「更多选项」折叠区（工作目录原生选择 / 模型 / 部门 / 完整向导） */}
                  <View style={styles.moreWrap}>
                    <Pressable
                      testID="quick-create-more-toggle"
                      accessibilityRole="button"
                      onPress={() => setMoreOpen(v => !v)}
                      style={({ pressed }) => [styles.moreToggle, pressed && { opacity: 0.75 }]}
                    >
                      <View style={styles.moreToggleLeft}>
                        <Ionicons
                          name={moreOpen ? 'chevron-down' : 'chevron-forward'}
                          size={15}
                          color={colors.textSecondary}
                        />
                        <Text style={styles.moreToggleLabel}>更多选项</Text>
                      </View>
                      <Text style={styles.moreSummary} numberOfLines={1}>
                        {workdirEdited
                          ? `目录：${workdirEdited}`
                          : workdirRoot
                            ? '工作目录默认自动创建'
                            : activeRuntime && activeRuntime.def.models.length > 0
                              ? `模型：${model || activeRuntime.def.models[0]}`
                              : '模型与高级设置'}
                      </Text>
                    </Pressable>

                    {moreOpen ? (
                      <View style={styles.moreBody} testID="quick-create-more-body">
                        {/* 原生系统文件夹选择器 + 最近目录 */}
                        {workdirRoot ? (
                          <View style={styles.moreField}>
                            <Text style={styles.moreFieldLabel}>工作目录</Text>
                            <View style={styles.dirRow}>
                              <View style={styles.dirValueBox}>
                                <Text style={styles.dirValueText} numberOfLines={1} testID="quick-create-workdir-value">
                                  {effectiveWorkdir}
                                </Text>
                                <Text style={styles.dirValueSub} numberOfLines={1}>
                                  {workdirEdited ? '已指定本地目录' : '默认自动创建此目录'}
                                </Text>
                              </View>
                              <Pressable
                                testID="quick-create-pick-dir"
                                accessibilityRole="button"
                                disabled={busy}
                                onPress={() => { void handlePickDirectory(); }}
                                style={({ pressed }) => [styles.secondaryBtn, busy && styles.disabled, pressed && { opacity: 0.75 }]}
                              >
                                <Ionicons name="folder-open-outline" size={14} color={colors.text} />
                                <Text style={styles.secondaryBtnText}>选择文件夹…</Text>
                              </Pressable>
                              {workdirEdited ? (
                                <Pressable
                                  testID="quick-create-reset-dir"
                                  accessibilityRole="button"
                                  onPress={() => setWorkdirEdited(null)}
                                  style={({ pressed }) => [styles.linkBtn, pressed && { opacity: 0.7 }]}
                                >
                                  <Text style={styles.linkBtnText}>恢复默认</Text>
                                </Pressable>
                              ) : null}
                            </View>
                            {wdError ? (
                              <Text style={styles.errHint} testID="quick-create-workdir-error">{wdError}</Text>
                            ) : null}
                            {recentWorkdirs.length > 0 ? (
                              <View style={styles.recentWrap}>
                                <Text style={styles.recentTitle}>最近使用：</Text>
                                <View style={styles.chipRow}>
                                  {recentWorkdirs.map(dir => (
                                    <Pressable
                                      key={dir}
                                      accessibilityRole="button"
                                      onPress={() => setWorkdirEdited(dir)}
                                      style={({ pressed }) => [styles.recentChip, pressed && { opacity: 0.75 }]}
                                    >
                                      <Text style={styles.recentChipText} numberOfLines={1}>{dir}</Text>
                                    </Pressable>
                                  ))}
                                </View>
                              </View>
                            ) : null}
                          </View>
                        ) : null}

                        {/* 模型选择（有可选模型时显示） */}
                        {activeRuntime && activeRuntime.def.models.length > 0 ? (
                          <View style={styles.moreField}>
                            <Text style={styles.moreFieldLabel}>模型</Text>
                            <View style={styles.chipRow}>
                              {activeRuntime.def.models.slice(0, 8).map(m => {
                                const picked = (model || activeRuntime.def.models[0]) === m;
                                return (
                                  <Pressable
                                    key={m}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked: picked }}
                                    onPress={() => setModel(m)}
                                    style={({ pressed }) => [
                                      styles.optionChip,
                                      picked && styles.optionChipActive,
                                      pressed && { opacity: 0.8 },
                                    ]}
                                  >
                                    <Text style={[styles.optionChipText, picked && styles.optionChipTextActive]}>
                                      {m}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          </View>
                        ) : null}

                        {/* 部门选择（Hub 支持时显示） */}
                        {deptChoices.length > 0 ? (
                          <View style={styles.moreField}>
                            <Text style={styles.moreFieldLabel}>所属部门</Text>
                            <View style={styles.chipRow}>
                              {deptChoices.map(dc => {
                                const picked = deptValue === dc.id;
                                return (
                                  <Pressable
                                    key={dc.id}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked: picked }}
                                    onPress={() => setDeptValue(picked ? null : dc.id)}
                                    style={({ pressed }) => [
                                      styles.optionChip,
                                      picked && styles.optionChipActive,
                                      pressed && { opacity: 0.8 },
                                    ]}
                                  >
                                    <Text style={[styles.optionChipText, picked && styles.optionChipTextActive]}>
                                      {dc.name}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          </View>
                        ) : null}

                        {/* 高级向导入口 */}
                        <View style={styles.wizardLinkRow}>
                          <Pressable
                            testID="quick-create-open-wizard"
                            accessibilityRole="button"
                            onPress={() => onOpenWizard(selectedDaemon)}
                            style={({ pressed }) => [styles.linkBtn, pressed && { opacity: 0.7 }]}
                          >
                            <Text style={styles.linkBtnText}>需要自定义 Provider 或高级参数？打开完整向导 →</Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : null}
                  </View>

                  {/* 实时状态反馈 / 错误提示 */}
                  {phase !== 'idle' && statusMsg ? (
                    <View
                      style={[
                        styles.statusBanner,
                        phase === 'error' && styles.statusBannerErr,
                        phase === 'done' && styles.statusBannerOk,
                      ]}
                      testID="quick-create-status"
                    >
                      {phase === 'creating' || phase === 'awaiting' ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : (
                        <Ionicons
                          name={phase === 'done' ? 'checkmark-circle' : 'alert-circle'}
                          size={16}
                          color={phase === 'done' ? colors.running : colors.failed}
                        />
                      )}
                      <Text
                        style={[
                          styles.statusBannerText,
                          phase === 'error' && { color: colors.failed },
                          phase === 'done' && { color: colors.running },
                        ]}
                      >
                        {statusMsg}
                      </Text>
                    </View>
                  ) : null}

                  {/* 主按钮：2 次点击直达聊天 */}
                  <View style={styles.footerRow}>
                    <Pressable
                      testID="quick-create-submit"
                      accessibilityRole="button"
                      disabled={!canCreate}
                      onPress={() => { void handleCreate(); }}
                      style={({ pressed }) => [
                        styles.primaryBtn,
                        !canCreate && styles.disabled,
                        pressed && canCreate && { opacity: 0.85 },
                      ]}
                    >
                      {busy ? (
                        <ActivityIndicator size="small" color={colors.onAccent} />
                      ) : (
                        <Ionicons name="sparkles-outline" size={16} color={colors.onAccent} />
                      )}
                      <Text style={styles.primaryBtnText}>
                        {phase === 'creating'
                          ? '正在创建…'
                          : phase === 'awaiting'
                            ? '正在启动并连接…'
                            : phase === 'done'
                              ? '正在打开聊天…'
                              : '创建并开始聊天'}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
            </>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const makeStyles = () => StyleSheet.create({
  root: { flex: 1, backgroundColor: 'transparent' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    gap: spacing.md,
  },
  headerTitles: { flex: 1, minWidth: 0, gap: 2 },
  headerTitle: { color: colors.text, fontSize: 16, fontWeight: '600' },
  headerSub: { color: colors.textMuted, fontSize: 12 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  iconBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  iconBtnText: { color: colors.textSecondary, fontSize: 12, fontWeight: '500' },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: radius.item,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: { flex: 1 },
  scrollContent: {
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.xl,
    alignItems: 'center',
  },
  column: { width: '100%', maxWidth: 640, gap: spacing.md },
  loadingBox: {
    paddingVertical: 48,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  mutedText: { color: colors.textMuted, fontSize: 13, lineHeight: 19, flexShrink: 1 },
  alertCard: {
    backgroundColor: colors.card,
    borderRadius: radius.surface,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.sm,
    alignItems: 'flex-start',
  },
  alertTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  alertBody: { color: colors.textSecondary, fontSize: 13, lineHeight: 19 },
  daemonBanner: {
    backgroundColor: colors.card,
    borderRadius: radius.surface,
    borderWidth: 1,
    borderColor: colors.accent,
    padding: spacing.lg,
    gap: spacing.md,
  },
  daemonBannerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    flexWrap: 'wrap',
  },
  daemonBannerIcon: {
    width: 36,
    height: 36,
    borderRadius: radius.item,
    backgroundColor: colors.subtleFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  daemonBannerTitle: { color: colors.text, fontSize: 14, fontWeight: '600' },
  daemonBannerBody: { color: colors.textSecondary, fontSize: 12, lineHeight: 18 },
  bannerBtn: { ...buttonStyle('primary'), paddingHorizontal: 14, height: 34 },
  bannerBtnText: { ...buttonTextStyle('primary'), fontSize: 13 },
  confirmBox: {
    backgroundColor: colors.subtleFill,
    borderRadius: radius.item,
    padding: spacing.md,
    gap: spacing.sm,
  },
  confirmText: { color: colors.text, fontSize: 13, fontWeight: '500', lineHeight: 19 },
  confirmActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  inlineProgress: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  daemonErrBox: {
    backgroundColor: colors.subtleFill,
    borderRadius: radius.item,
    padding: spacing.md,
    gap: spacing.xs,
  },
  daemonErrTitle: { color: colors.failed, fontSize: 13, fontWeight: '600' },
  daemonErrNext: { color: colors.textSecondary, fontSize: 12, lineHeight: 18 },
  logBox: {
    marginTop: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.item,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.xs,
  },
  logStepTitle: { fontSize: 12, fontWeight: '600' },
  logStepOut: { color: colors.textMuted, fontSize: 11, lineHeight: 15 },
  card: {
    backgroundColor: colors.card,
    borderRadius: radius.surface,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.lg,
  },
  hostRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  hostRowLeft: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flex: 1, minWidth: 0 },
  hostName: { color: colors.text, fontSize: 14, fontWeight: '600' },
  localPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.subtleFill,
  },
  localPillText: { color: colors.accent, fontSize: 11, fontWeight: '600' },
  statusDot: { width: 7, height: 7, borderRadius: radius.pill, marginLeft: 4 },
  hostSub: { color: colors.textMuted, fontSize: 12, flexShrink: 1 },
  hostList: {
    gap: 6,
    paddingTop: 4,
  },
  hostOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  hostOptionActive: { borderColor: colors.accent, backgroundColor: colors.subtleFill },
  hostOptionName: { color: colors.text, fontSize: 13, fontWeight: '600' },
  hostOptionSub: { color: colors.textMuted, fontSize: 11 },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  section: { gap: spacing.sm },
  sectionHeader: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: spacing.sm, flexWrap: 'wrap' },
  sectionLabel: { color: colors.text, fontSize: 13, fontWeight: '600' },
  sectionHint: { color: colors.textMuted, fontSize: 12 },
  runtimeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  runtimeCard: {
    flexBasis: '48%',
    flexGrow: 1,
    minWidth: 210,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    gap: 4,
  },
  runtimeCardSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.subtleFill,
  },
  runtimeCardDisabled: { opacity: 0.52 },
  runtimeCardTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  runtimeLabel: { color: colors.text, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  runtimeLabelSelected: { color: colors.accent },
  runtimeLabelDisabled: { color: colors.textMuted },
  runtimeBadge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill },
  runtimeBadgeReady: { backgroundColor: colors.subtleFill },
  runtimeBadgeAvail: { backgroundColor: colors.subtleFill },
  runtimeBadgeOff: { backgroundColor: 'transparent' },
  runtimeBadgeText: { fontSize: 11, fontWeight: '500' },
  runtimeBadgeTextReady: { color: colors.running },
  runtimeBadgeTextMuted: { color: colors.textMuted },
  runtimeSub: { color: colors.textMuted, fontSize: 11 },
  unavailWrap: { gap: 6, paddingTop: 2 },
  unavailToggle: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start' },
  unavailToggleText: { color: colors.textMuted, fontSize: 12 },
  unavailList: { gap: 4, paddingLeft: 4 },
  unavailRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  unavailName: { color: colors.textMuted, fontSize: 12, fontWeight: '500' },
  unavailReason: { color: colors.textMuted, fontSize: 11, flexShrink: 1 },
  input: {
    height: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    color: colors.text,
    fontSize: 14,
  },
  inputErr: { borderColor: colors.failed },
  fieldHint: { color: colors.textMuted, fontSize: 12 },
  errHint: { color: colors.failed, fontSize: 12 },
  moreWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingTop: spacing.md,
    gap: spacing.md,
  },
  moreToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  moreToggleLeft: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  moreToggleLabel: { color: colors.textSecondary, fontSize: 13, fontWeight: '600' },
  moreSummary: { color: colors.textMuted, fontSize: 12, flexShrink: 1 },
  moreBody: { gap: spacing.md, paddingTop: 2 },
  moreField: { gap: spacing.xs },
  moreFieldLabel: { color: colors.textSecondary, fontSize: 12, fontWeight: '600' },
  dirRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  dirValueBox: {
    flex: 1,
    minWidth: 180,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    gap: 2,
  },
  dirValueText: { color: colors.text, fontSize: 12, fontWeight: '500' },
  dirValueSub: { color: colors.textMuted, fontSize: 11 },
  recentWrap: { gap: 4 },
  recentTitle: { color: colors.textMuted, fontSize: 11 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  recentChip: {
    maxWidth: 260,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.item,
    backgroundColor: colors.subtleFill,
    borderWidth: 1,
    borderColor: colors.border,
  },
  recentChipText: { color: colors.textSecondary, fontSize: 11 },
  optionChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  optionChipActive: { borderColor: colors.accent, backgroundColor: colors.subtleFill },
  optionChipText: { color: colors.textSecondary, fontSize: 12 },
  optionChipTextActive: { color: colors.accent, fontWeight: '600' },
  wizardLinkRow: { paddingTop: 4 },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  secondaryBtnText: { color: colors.text, fontSize: 12, fontWeight: '500' },
  linkBtn: { paddingVertical: 4, paddingHorizontal: 4 },
  linkBtnText: { color: colors.accent, fontSize: 12, fontWeight: '500' },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.item,
    backgroundColor: colors.subtleFill,
  },
  statusBannerErr: { borderWidth: 1, borderColor: colors.failed },
  statusBannerOk: { borderWidth: 1, borderColor: colors.running },
  statusBannerText: { color: colors.text, fontSize: 13, flex: 1 },
  footerRow: { paddingTop: 4 },
  primaryBtn: {
    ...buttonStyle('primary'),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 42,
  },
  primaryBtnText: { ...buttonTextStyle('primary'), fontSize: 14, fontWeight: '600' },
  disabled: { opacity: 0.45 },
});

let styles = makeStyles();
onThemeChange(() => { styles = makeStyles(); });
