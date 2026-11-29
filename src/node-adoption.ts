import type { HostSupervisorDaemon, HubNode, NodeLifecycleRequest } from './api';
import { registerTranslations, t } from './i18n';
import { ADOPT_REFUSAL_COPY } from './adopt-refusal-copy';
registerTranslations({
  'adopt.title': ['daemon 管理', 'Daemon management'],
  'adopt.entry': ['交给 daemon 管理', 'Manage with a daemon'],
  'adopt.explain': ['进程不会重启。确认收编后，可以在这里停止和启动节点。请选择已知的 daemon，并填写该节点在其机器上的工作目录。', 'The process will not restart. After adoption, you can stop and start it here. Select the known daemon and enter the node workspace on that machine.'],
  'adopt.path': ['节点工作目录（绝对路径）', 'Node workspace (absolute path)'],
  'adopt.confirm': ['确认收编', 'Confirm adoption'],
  'adopt.cancel': ['取消', 'Cancel'],
  'adopt.start': ['启动', 'Start'], 'adopt.stop': ['停止', 'Stop'],
  'adopt.restart': ['重启', 'Restart'],
  'adopt.restartHint': ['收编节点请先停止再启动。', 'Stop then start an adopted node.'],
  'adopt.confirmStop': ['停止会中断节点进程，但保留配置。确认停止？', 'Stopping interrupts the node process but preserves configuration. Stop now?'],
  'adopt.confirmStart': ['按已验证的原启动方式启动此节点？', 'Start this node using its verified original launch method?'],
  'adopt.pending': ['请求已提交，等待 daemon 确认…', 'Request submitted. Waiting for daemon confirmation…'],
  'adopt.success': ['操作已完成', 'Operation completed'],
  'adopt.uncertain': ['暂时无法确认结果。请刷新节点状态，勿重复提交。', 'Result is not confirmed. Refresh node status before retrying.'],
  'adopt.empty': ['没有报告支持收编的在线 daemon。', 'No online daemon reports adoption support.'],
  'adopt.emptyNoHostDaemon': ['这台机器（{host}）上还没有 daemon，无法收编。请先在该机器上安装并启动 anet daemon。', 'No daemon is registered on this host ({host}). Install and start anet daemon on this machine first.'],
  'adopt.emptyHostOffline': ['这台机器（{host}）上的 daemon 当前离线，请先启动 daemon 后再收编。', 'The daemon on this host ({host}) is currently offline. Start it before adopting.'],
  'adopt.emptyHostUnsupported': ['这台机器（{host}）上的 daemon 暂不支持收编（请升级 anet 或配置允许收编的工作目录）。', 'The daemon on this host ({host}) does not report adoption support yet (upgrade anet or configure adoption roots).'],
  'adopt.loadingDaemons': ['正在读取 daemon 列表…', 'Loading daemons…'],
  'adopt.listFailed': ['读取 daemon 列表失败：{error}。这不代表没有可用 daemon，请重试。', 'Could not load daemons: {error}. This does not mean none are available; retry.'],
  'adopt.retry': ['重试', 'Retry'],
  'adopt.failed': ['操作未完成，请检查 daemon 状态或联系管理员。', 'Operation did not complete. Check the daemon or contact an administrator.'],
  'adopt.failedCode': ['操作未完成（{code}），请检查 daemon 状态或联系管理员。', 'Operation did not complete ({code}). Check the daemon or contact an administrator.'],
  'adopt.socket': ['需要验证过的私有 tmux socket；默认 socket 不允许远程启动。', 'A verified private tmux socket is required; the default socket cannot be started remotely.'],
  'adopt.evidence': ['缺少可靠的进程或启动证据，已拒绝操作。请在节点机器上检查。', 'Process or launch evidence is missing. Operation refused; check the node machine.'],
  'adopt.binding': ['收编绑定缺失或已撤销，请重新收编。', 'Adoption binding is missing or revoked. Adopt the node again.'],
  'adopt.denied': ['没有操作权限，或目标不在当前网络。', 'Permission denied or target is outside this network.'],
  'adopt.pathError': ['请填写 daemon 允许收编范围内的绝对工作目录。', 'Enter an absolute workspace within the daemon adoption roots.'],
});
export const adoptionSupported = (node: HubNode) =>
  (node.managed === 'none' || node.managed === 'adopted' || node.managed === 'created') && node.adoption !== undefined;
export const isAdopted = (node: HubNode) => adoptionSupported(node) && (node.managed === 'adopted' || node.adoption?.status === 'active');
export function adoptionOutcome(kind: NodeLifecycleRequest['kind'], status: string): 'pending' | 'success' | 'failed' {
  if (status === 'pending' || status === 'delivered') return 'pending';
  return status === ({ adopt: 'active', start: 'started', stop: 'stopped' }[kind]) ? 'success' : 'failed';
}
export function adoptionError(error: unknown): string {
  // Hub refusal codes (board #747): a specific problem + fix, never the generic text.
  if (typeof error === 'string' && Object.prototype.hasOwnProperty.call(ADOPT_REFUSAL_COPY, error)) return t(`adopt.code.${error}`);
  const key = error === 'adopt_explicit_private_socket_required' ? 'socket'
    : ['adopt_start_evidence_missing', 'adopt_stop_evidence_missing', 'adopt_process_generation_changed'].includes(String(error)) ? 'evidence'
    : ['adopt_active_binding_required', 'adopt_binding_revoked_during_start', 'adopt_binding_unavailable'].includes(String(error)) ? 'binding'
    : ['adopt_forbidden', 'user_token_required'].includes(String(error)) ? 'denied'
    : ['invalid_workdir', 'adopt_workdir_outside_roots', 'adopt_roots_not_configured'].includes(String(error)) ? 'pathError'
    : error === 'adopted_restart_requires_daemon' ? 'restartHint' : 'failed';
  // Unknown code: show it so the owner can report it; free text (may hold paths) stays hidden.
  if (key === 'failed' && typeof error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(error)) return t('adopt.failedCode', { code: error });
  return t(`adopt.${key}`);
}

/** 主机名比较：忽略大小写和域名后缀（daemon 可能报 FQDN，节点报短名）。 */
export function sameHost(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (h: string | null | undefined) => (h ?? '').trim().toLowerCase().split('.')[0];
  return !!norm(a) && norm(a) === norm(b);
}

/** 节点所在机器上的 daemon。节点没报主机名时不按机器筛（由人挑）。 */
export function daemonsOnHost(daemons: readonly HostSupervisorDaemon[], hostname: string | null | undefined): HostSupervisorDaemon[] {
  return hostname && hostname.trim() ? daemons.filter(d => sameHost(d.hostname, hostname)) : [...daemons];
}

export type AdoptEmptyReason = 'no_daemon_on_host' | 'host_daemon_offline' | 'host_daemon_not_capable' | 'no_adopt_capable';

/** Daemon picker state. A failed/timed-out list read is NOT "no daemon supports adoption":
 * a slow Hub (12 s client timeout) used to show that sentence and grey out the confirm button. */
export type AdoptDaemonList =
  | { kind: 'loading' }
  | { kind: 'failed'; error: string }
  | { kind: 'ready'; daemons: HostSupervisorDaemon[]; emptyReason?: AdoptEmptyReason; hostname?: string };

/**
 * 筛选可收编当前节点的候选 daemon（admin 2026-11-29 截图：Windows 节点收编弹窗列出了 3 台别的 Linux daemon，含离线）：
 * 1. 节点有主机名时，只保留同一台机器上的 daemon（跨机不可能收编）；
 * 2. 排除明确离线的 daemon（online === false）；
 * 3. 只保留上报了 adopt_capable === true 的 daemon；
 * 4. 结果为空时给出具体原因（本机无 daemon / 本机 daemon 离线 / 本机 daemon 不支持收编），不再误列跨机或离线 daemon。
 */
export function adoptDaemonList(
  result: { ok: true; daemons: HostSupervisorDaemon[] } | { ok: false; error?: string },
  hostname?: string | null,
): AdoptDaemonList {
  if (!result.ok) return { kind: 'failed', error: result.error || 'unknown' };
  const host = hostname?.trim() || '';
  const onHost = daemonsOnHost(result.daemons, host || null);
  const onlineOnHost = onHost.filter(d => d.online !== false);
  const capable = onlineOnHost.filter(d => d.adopt_capable === true);
  if (capable.length > 0) return { kind: 'ready', daemons: capable };
  if (host) {
    const emptyReason: AdoptEmptyReason =
      onHost.length === 0 ? 'no_daemon_on_host'
        : onlineOnHost.length === 0 ? 'host_daemon_offline'
          : 'host_daemon_not_capable';
    return { kind: 'ready', daemons: [], emptyReason, hostname: host };
  }
  return { kind: 'ready', daemons: [], emptyReason: 'no_adopt_capable' };
}

export function adoptEmptyMessage(list: Extract<AdoptDaemonList, { kind: 'ready' }>): string {
  const host = list.hostname ?? '';
  switch (list.emptyReason) {
    case 'no_daemon_on_host': return t('adopt.emptyNoHostDaemon', { host });
    case 'host_daemon_offline': return t('adopt.emptyHostOffline', { host });
    case 'host_daemon_not_capable': return t('adopt.emptyHostUnsupported', { host });
    default: return t('adopt.empty');
  }
}
