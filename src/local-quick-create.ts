// #5997 Local 体验 ⑥｜桌面端「本机创建节点」一屏极速创建纯逻辑。
//
// 严格遵循 ANet负责人 审定口径与 3 条硬标准：
// 1. 本机 daemon 自动识别并置顶为「这台电脑（本机）」默认主机；
// 2. 自动探测并按就绪态排序本机可用 AI 运行时；
// 3. 默认名按 AI + 序号自动生成（符合 checkNodeName 无空格规则，如 Claude助手1 / Claude助手2），预填可回车直建；
// 4. 工作目录默认自动创建，原生系统文件夹选择框（tauri-plugin-dialog open）与最近目录记忆收在「更多选项」；
// 5. 首次安装本机后台服务前弹 1 句人话确认（LOCAL_DAEMON_CONFIRM_TEXT），确认后记住不再询问；
// 6. 本机已装 daemon 时 2 次点击直达新节点聊天页。
// 纯逻辑，不 import react-native。

import type { HostSupervisorDaemon } from './api';
import { isTauriDesktop } from './desktop-download';
import type { LocalDaemonScan } from './local-daemon';
import { checkNodeName, normalizeNodeName } from './node-name';
import { readinessFor } from './runtime-readiness';

export const LOCAL_DAEMON_CONFIRM_TEXT = '将在这台电脑上安装 ANet 后台服务，用于运行 AI';
export const LOCAL_DAEMON_CONFIRMED_KEY = 'anet_local_daemon_install_confirmed_v1';
const RECENT_WORKDIRS_KEY_PREFIX = 'anet_quick_create_recent_workdirs_v1:';
const RECENT_WORKDIRS_MAX = 5;

export interface QuickCreateRuntimeDef {
  id: string;
  label: string;
  /** 自动起名前缀（无空格，确保满足 Hub checkNodeName 规则）。 */
  namePrefix: string;
  models: string[];
  subtitle: string;
}

/** 一屏主路径展示的 7 个正式 AI 运行时（与 CreateNodeWizardScreen 主列表一致，排除实验性共存项）。 */
export const QUICK_CREATE_RUNTIMES: readonly QuickCreateRuntimeDef[] = [
  { id: 'claude-agent-sdk', label: 'Claude Agent SDK', namePrefix: 'Claude', models: ['deepseek-v4-pro', 'MiniMax-M3', 'claude-sonnet-4-6', 'claude-opus-4-x'], subtitle: '托管 API / 密钥模式' },
  { id: 'claude-code-cli', label: 'Claude Code', namePrefix: 'Claude', models: [], subtitle: '复用本机 Claude 登录' },
  { id: 'codex-app-server', label: 'Codex', namePrefix: 'Codex', models: [], subtitle: '复用本机 Codex 登录' },
  { id: 'codex-sdk', label: 'Codex SDK', namePrefix: 'Codex', models: ['gpt-5.5'], subtitle: '托管 API / 密钥模式' },
  { id: 'antigravity-acp', label: 'Antigravity', namePrefix: 'Antigravity', models: ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-argon', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium'], subtitle: 'Google 账号登录（ACP）' },
  { id: 'opencode-cli', label: 'OpenCode', namePrefix: 'OpenCode', models: ['opencode/mimo-v2.6-flash-free', 'opencode/north-mini-code-free'], subtitle: '自带免费模型，开箱即用' },
  { id: 'grok-build-acp', label: 'Grok', namePrefix: 'Grok', models: ['grok-build'], subtitle: 'Grok ACP 运行时' },
];

export interface OrderedDaemonItem {
  daemon: HostSupervisorDaemon;
  isLocal: boolean;
  readyToCreate: boolean;
  displayLabel: string;
}

function normalizeHost(host: string | null | undefined): string {
  return (host ?? '').trim().toLowerCase().replace(/\.local$/i, '');
}

/** 判定某台 host_supervisor 是否就是当前这台电脑（本机）。 */
export function isLocalDaemonMatch(
  daemon: Pick<HostSupervisorDaemon, 'daemon_node_id' | 'alias' | 'hostname'>,
  scan: Pick<LocalDaemonScan, 'nodeId' | 'daemonName' | 'hostname' | 'localDaemonIds'> | null | undefined,
): boolean {
  if (!scan) return false;
  if (scan.nodeId && daemon.daemon_node_id === scan.nodeId) return true;
  if (Array.isArray(scan.localDaemonIds) && scan.localDaemonIds.includes(daemon.daemon_node_id)) return true;
  const localHost = normalizeHost(scan.hostname);
  const daemonHost = normalizeHost(daemon.hostname);
  if (localHost && daemonHost && localHost === daemonHost) return true;
  if (scan.daemonName && daemon.alias === scan.daemonName && !daemonHost) return true;
  return false;
}

/** 将本机 daemon 置顶，其次按「在线可建 > 在线 > 名称」排序。 */
export function orderDaemonsLocalFirst(
  daemons: readonly HostSupervisorDaemon[],
  scan: Pick<LocalDaemonScan, 'nodeId' | 'daemonName' | 'hostname' | 'localDaemonIds'> | null | undefined,
): OrderedDaemonItem[] {
  const items: OrderedDaemonItem[] = daemons.map(daemon => {
    const isLocal = isLocalDaemonMatch(daemon, scan);
    const readyToCreate = daemon.online === true && daemon.can_create_nodes !== false;
    const displayLabel = isLocal
      ? '这台电脑（本机）'
      : daemon.alias || daemon.hostname || daemon.daemon_node_id;
    return { daemon, isLocal, readyToCreate, displayLabel };
  });
  return items.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    if (a.readyToCreate !== b.readyToCreate) return a.readyToCreate ? -1 : 1;
    const aOnline = a.daemon.online === true ? 1 : 0;
    const bOnline = b.daemon.online === true ? 1 : 0;
    if (aOnline !== bOnline) return bOnline - aOnline;
    return (a.daemon.alias || '').localeCompare(b.daemon.alias || '');
  });
}

/** 默认首选主机：优先本机可建 → 本机 → 远程可建 → 第一台。 */
export function pickDefaultDaemon(ordered: readonly OrderedDaemonItem[]): OrderedDaemonItem | null {
  return (
    ordered.find(x => x.isLocal && x.readyToCreate)
    ?? ordered.find(x => x.isLocal)
    ?? ordered.find(x => x.readyToCreate)
    ?? ordered[0]
    ?? null
  );
}

export type QuickRuntimeStatus = 'ready' | 'available' | 'unavailable';

export interface ClassifiedQuickRuntime {
  def: QuickCreateRuntimeDef;
  status: QuickRuntimeStatus;
  selectable: boolean;
  badgeText: string;
  reason: string | null;
}

/** 自动探测并按就绪度排序当前主机的可用 AI 运行时。 */
export function classifyRuntimesForDaemon(
  daemon: HostSupervisorDaemon | null | undefined,
  catalog: readonly QuickCreateRuntimeDef[] = QUICK_CREATE_RUNTIMES,
): ClassifiedQuickRuntime[] {
  if (!daemon) {
    return catalog.map(def => ({
      def,
      status: 'available',
      selectable: true,
      badgeText: '可选',
      reason: null,
    }));
  }
  const supported = daemon.runtimes_supported;
  const declared = Array.isArray(supported) && supported.length > 0;
  const rows: ClassifiedQuickRuntime[] = catalog.map(def => {
    const isSupported = !declared || supported!.includes(def.id);
    if (!isSupported) {
      return {
        def,
        status: 'unavailable',
        selectable: false,
        badgeText: '未支持',
        reason: '该主机暂不支持此运行时',
      };
    }
    const r = readinessFor(daemon, def.id);
    if (!r.selectable) {
      return {
        def,
        status: 'unavailable',
        selectable: false,
        badgeText: r.state === 'not_logged_in' ? '未登录' : '未就绪',
        reason: r.note ?? '本机未安装或未登录',
      };
    }
    if (r.state === 'ready') {
      return {
        def,
        status: 'ready',
        selectable: true,
        badgeText: '已就绪',
        reason: r.sharedLoginWarning ?? null,
      };
    }
    if (r.cliDetected) {
      return {
        def,
        status: 'ready',
        selectable: true,
        badgeText: '已检测到',
        reason: r.sharedLoginWarning ?? null,
      };
    }
    return {
      def,
      status: 'available',
      selectable: true,
      badgeText: '可用',
      reason: r.note ?? null,
    };
  });
  const rank: Record<QuickRuntimeStatus, number> = { ready: 0, available: 1, unavailable: 2 };
  return rows.sort((a, b) => rank[a.status] - rank[b.status]);
}

export function pickRecommendedRuntime(classified: readonly ClassifiedQuickRuntime[]): ClassifiedQuickRuntime | null {
  return (
    classified.find(x => x.status === 'ready')
    ?? classified.find(x => x.selectable)
    ?? classified[0]
    ?? null
  );
}

/**
 * ANet负责人 硬标准 1：按 AI 加序号自动生成默认名（如「Claude助手1」「Claude助手2」），
 * 避开已有节点别名（大小写不敏感），且严格通过 Hub checkNodeName（不含空格）。
 */
export function suggestDefaultNodeName(
  runtimeId: string,
  existingAliases: readonly string[],
  catalog: readonly QuickCreateRuntimeDef[] = QUICK_CREATE_RUNTIMES,
): string {
  const def = catalog.find(r => r.id === runtimeId);
  const prefix = `${def?.namePrefix ?? 'AI'}助手`;
  const used = new Set(existingAliases.map(a => normalizeNodeName(a).toLowerCase()).filter(Boolean));
  for (let n = 1; n <= 999; n++) {
    const candidate = `${prefix}${n}`;
    if (!used.has(candidate.toLowerCase()) && checkNodeName(candidate).ok) {
      return candidate;
    }
  }
  return `${prefix}${Date.now() % 10000}`;
}

/**
 * ANet负责人 硬标准 2：首次安装本机后台服务前弹 1 句人话确认；
 * 若已安装过 profile 或已确认过，则不再重复询问。
 */
export function needsLocalDaemonInstallConfirm(
  scan: Pick<LocalDaemonScan, 'profileExists'> | null | undefined,
  alreadyConfirmed: boolean,
): boolean {
  if (scan?.profileExists) return false;
  return !alreadyConfirmed;
}

export function loadLocalDaemonInstallConfirmed(): boolean {
  try {
    return globalThis.localStorage?.getItem(LOCAL_DAEMON_CONFIRMED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markLocalDaemonInstallConfirmed(): void {
  try {
    globalThis.localStorage?.setItem(LOCAL_DAEMON_CONFIRMED_KEY, '1');
  } catch { /* ignore storage unavailable */ }
}

/** 人话解释本机 daemon 启动/安装失败原因与下一步建议。 */
export function friendlyLocalDaemonError(rawError: string | null | undefined): { summary: string; nextStep: string } {
  const raw = (rawError ?? '').trim();
  const lower = raw.toLowerCase();
  if (!raw) {
    return {
      summary: '本机后台服务暂时没有响应',
      nextStep: '请点击「重试」再次拉起；若仍失败可展开详情查看日志。',
    };
  }
  if (lower.includes('incompatible') || lower.includes('hub >=')) {
    return {
      summary: '当前服务器 Hub 版本较旧，暂不支持桌面端一键拉起本机服务',
      nextStep: '请先将服务器 Hub 升级到最新版本，或切换其他可用服务器。',
    };
  }
  if (lower.includes('timeout') || lower.includes('超时') || lower.includes('etimedout') || lower.includes('enotfound') || lower.includes('network')) {
    return {
      summary: '下载组件或连接服务器超时',
      nextStep: '请检查网络连接或代理设置后点击「重试」。',
    };
  }
  if (lower.includes('正在安装')) {
    return {
      summary: '本机后台服务正在安装中',
      nextStep: '请稍等当前安装完成后再试。',
    };
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('凭据')) {
    return {
      summary: '当前账号登录态已过期或无权限注册本机服务',
      nextStep: '请重新登录当前账号后点击「重试」。',
    };
  }
  if (lower.includes('90 秒内') || lower.includes('未确认在线')) {
    return {
      summary: '本机服务已安装，但 90 秒内尚未成功连上服务器',
      nextStep: '请检查当前网络是否能访问服务器地址，然后点击「重试」或展开日志排查。',
    };
  }
  return {
    summary: raw.length > 90 ? `${raw.slice(0, 90)}…` : raw,
    nextStep: '可以点击「重试」，或展开下方详细日志查看具体报错步骤。',
  };
}

// ── 原生系统文件夹选择器 + 最近目录记忆（收在「更多选项」）──

type DirectoryPickerFn = (defaultPath?: string) => Promise<string | null>;
let testDirectoryPicker: DirectoryPickerFn | null = null;

export function setDirectoryPickerForTest(fn: DirectoryPickerFn | null): void {
  testDirectoryPicker = fn;
}

export async function pickNativeDirectory(defaultPath?: string): Promise<string | null> {
  if (testDirectoryPicker) return testDirectoryPicker(defaultPath);
  if (!isTauriDesktop()) return null;
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      defaultPath: defaultPath?.trim() || undefined,
      title: '选择节点工作目录',
    });
    if (typeof selected === 'string' && selected.trim()) return selected.trim();
    if (Array.isArray(selected) && typeof selected[0] === 'string' && selected[0].trim()) {
      return selected[0].trim();
    }
    return null;
  } catch {
    return null;
  }
}

export function loadRecentWorkdirs(scopeKey: string): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(`${RECENT_WORKDIRS_KEY_PREFIX}${scopeKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, RECENT_WORKDIRS_MAX);
  } catch {
    return [];
  }
}

export function rememberRecentWorkdir(scopeKey: string, dir: string): string[] {
  const clean = dir.trim();
  const prev = loadRecentWorkdirs(scopeKey);
  if (!clean) return prev;
  const next = [clean, ...prev.filter(x => x !== clean)].slice(0, RECENT_WORKDIRS_MAX);
  try {
    globalThis.localStorage?.setItem(`${RECENT_WORKDIRS_KEY_PREFIX}${scopeKey}`, JSON.stringify(next));
  } catch { /* ignore */ }
  return next;
}
