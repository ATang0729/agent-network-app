import type { HubNode, Session } from './api';
import type { HubStorageConfigState } from './hub-storage';
import { maskedHubHost } from './mask-hub-address';
import { nodeDirectStorageStatus, type NodeDirectStorageTone } from './node-direct-storage';
import { nodeLineageDetail } from './node-lineage';

export interface NodeInfoFact {
  label: string;
  value?: string | null;
  /** Long opaque values wrap in full (no 2-line ellipsis) so they stay readable and selectable. */
  wrap?: boolean;
  testID?: string;
  tone?: NodeDirectStorageTone;
}

/** Full-status resume id. Non-strings and blank values are absent (the cell shows 「—」). */
export function resumeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const TOKEN_SHAPE = /^(?:[aun]tok(?:[_\-.\s]|[A-Za-z0-9]{8})|bearer(?:\s|[_\-.])|sk[-_])\S*/i;
const CODEX_HOME_TOKEN = /(?:ntok_|atok_|sk-|bearer\s)/i;

export function isCodexNode(session: { agent?: string | null; runtime?: string | null }, node: { runtime?: string | null } | null): boolean {
  return [session.runtime, session.agent, node?.runtime].some(value => typeof value === "string" && value.toLowerCase().includes("codex"));
}

/** 只展示节点上报的绝对路径。推不出来就不编一个。 */
export function visibleCodexHome(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > 1024) return null;
  if (/[\u0000-\u001f\u007f]/.test(value) || CODEX_HOME_TOKEN.test(value)) return null;
  if (!(value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value))) return null;
  return value;
}
const SAFE_HOSTNAME = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
const SAFE_IP_LITERAL = /^\[[0-9A-Fa-f:]+\]$/;

export function safeServerLabel(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (!trimmed.includes('://')) {
    // Plain labels are deliberately ASCII-only. Unicode hostnames must arrive
    // as a parsed URL (URL normalizes them to punycode); never accept free-form
    // strings containing credentials, paths, query text, fragments or spaces.
    if (TOKEN_SHAPE.test(trimmed)) return undefined;
    const match = trimmed.match(/^(\[[0-9A-Fa-f:]+\]|[^:]+)(?::([0-9]{1,5}))?$/);
    if (!match || (!SAFE_HOSTNAME.test(match[1]) && !SAFE_IP_LITERAL.test(match[1]))) return undefined;
    const port = match[2];
    if (port && Number(port) > 65535) return undefined;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    // origin intentionally strips userinfo, path, query, and fragment.
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function safeServerUrl(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !trimmed.includes('://')) return undefined;
  return safeServerLabel(trimmed);
}

/** URL 形态一律打码(本端 Hub 地址、或节点把 Hub 地址当 server 报上来);不带协议但就是本端 Hub 主机
 *  (`hub.example.com` / `hub.example.com:9300`)也打码;其他普通主机名标签原样。 */
const serverFact = (label: string | undefined, hubOrigin: string | undefined): string | undefined => {
  if (label === undefined) return undefined;
  if (label.includes('://')) return maskedHubHost(label);
  const hubHostPort = hubOrigin?.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').toLowerCase();
  const hubHostname = hubHostPort?.replace(/:\d+$/, '');
  const l = label.toLowerCase();
  return hubHostPort && (l === hubHostPort || l === hubHostname || l.replace(/:\d+$/, '') === hubHostname) ? maskedHubHost(label) : label;
};

/** Build the safe, read-only node facts shown from a chat header.
 * Deliberately allowlists public fields: tokens, config contents and arbitrary
 * session keys can never become rows by accident. */
export function nodeInfoFacts(
  session: Session,
  node: HubNode | null,
  serverUrl: string,
  hubStorage?: Pick<HubStorageConfigState, 'supported' | 'configured' | 'enabled' | 'provider'> | null,
): NodeInfoFact[] {
  const hubOrigin = safeServerUrl(serverUrl);
  const directStorage = nodeDirectStorageStatus({ session, node, hubStorage });
  const lineage = nodeLineageDetail(node);
  return [
    { label: '节点名称', value: node?.node_name ?? session.alias },
    { label: '节点 ID', value: node?.node_id ?? session.node_id },
    ...(lineage ? [{ label: '创建来源', value: lineage, testID: 'node-lineage-fact' }] : []),
    // #649:URL 形态的「服务器」(节点报上来的是 Hub 地址,或兜底用本端 Hub 地址)只出打码值;普通主机名标签原样。
    { label: '服务器', value: serverFact(safeServerLabel(node?.server ?? session.server), hubOrigin) ?? serverFact(hubOrigin, hubOrigin) },
    { label: 'Hostname', value: node?.hostname ?? session.hostname },
    { label: 'IP', value: session.ip },
    // Only explicit runtime-reported identities are accepted. In particular,
    // never parse `/home/alice/...` or `C:\\Users\\alice` from project_dir.
    { label: '系统用户', value: session.os_user ?? session.system_user ?? '未上报' },
    { label: '工作路径', value: session.project_dir },
    // Codex 节点才有这一行。值只来自会话上报的 codex_home，没有就写「未上报」。
    ...(isCodexNode(session, node) ? [{ label: 'codex_home', value: visibleCodexHome(session.codex_home) ?? '未上报' }] : []),
    { label: '文件直传', value: directStorage.label, tone: directStorage.tone, testID: 'node-direct-storage' },
    { label: '节点类型', value: node?.role ?? node?.config_snapshot?.role },
    // admin 2026-10-25：「OpenCodeV2 Runtime 看不出来」——代际就在 config_snapshot.flags 里，
    // 这里直接拼进 Runtime 值，头部小标签与「模型与运行时」摘要卡会一起显示。
    { label: 'Runtime', value: runtimeLabel(session.runtime ?? node?.runtime ?? session.agent, opencodeFlagsOf(node)) },
    // 共用的是哪台 OpenCode Server / 哪个端口：节点自己才知道（loopback serve）。
    // 目前节点还没上报 → 明写「端口未上报」，不猜、不编。
    { label: 'OpenCode Server', value: opencodeServerLabel(opencodeFlagsOf(node), node?.opencode_server ?? node?.config_snapshot?.opencode_server) },
    { label: 'Agent', value: session.agent },
    { label: '模型', value: session.model ?? node?.model ?? node?.config_snapshot?.model },
    { label: '版本', value: session.version },
    // Resume id sits in the cell beside 版本 on 「模型与运行时」. Always emit the row:
    // a missing / blank / non-string session_id is an empty value, and FactCell shows 「—」.
    { label: 'session-id', value: resumeSessionId(session.session_id), wrap: true, testID: 'node-runtime-session-id' },
    { label: '状态', value: session.status },
  ];
}

/**
 * #2293 —— `/api/nodes` 不带整个 config_snapshot（终端 #312 的约定），所以代际/模式
 * 改从顶层标量 `opencode_generation` / `opencode_mode` 读；老 Hub 或测试夹具只给
 * 快照时退回快照。合并成一个「像 flags 的对象」，继续复用下面两个纯函数。
 */
export function opencodeFlagsOf(node: HubNode | null | undefined): Record<string, unknown> | undefined {
  const snapshot = node?.config_snapshot?.flags;
  const generation = node?.opencode_generation ?? (typeof snapshot?.opencodeGeneration === 'string' ? snapshot.opencodeGeneration : undefined);
  const mode = node?.opencode_mode ?? (typeof snapshot?.opencodeMode === 'string' ? snapshot.opencodeMode : undefined);
  if (!generation && !mode) return snapshot;
  return { ...(snapshot ?? {}), ...(generation ? { opencodeGeneration: generation } : {}), ...(mode ? { opencodeMode: mode } : {}) };
}

/** 代际的唯一读法（2026-11-04）。`/api/nodes` 给顶层 `opencode_generation`，老 Hub / 夹具只给
 *  `config_snapshot.flags.opencodeGeneration`。UI 与判定逻辑一律走这里，别再各处自己读字段
 *  —— 0.425~0.428 连续两处写错就是「只读了一处来源」。返回原字符串或 undefined。 */
export function generationOf(node: HubNode | null | undefined): string | undefined {
  const gen = opencodeFlagsOf(node)?.opencodeGeneration;
  return typeof gen === 'string' && gen ? gen : undefined;
}

/** Runtime 值的展示：OpenCode 代际从 config_snapshot.flags.opencodeGeneration 读，读不到就只显示 runtime。 */
export function runtimeLabel(runtime: string | null | undefined, flags: Record<string, unknown> | undefined): string | string | null | undefined {
  const base = runtime ?? '';
  const gen = typeof flags?.opencodeGeneration === 'string' ? flags.opencodeGeneration : '';
  if (!base) return base;
  if (!/^opencode/i.test(base)) return base;
  if (gen === 'v2') return `${base} · V2`;
  if (gen === 'v1') return `${base} · V1`;
  return base;
}

/** 「共用哪台 OpenCode Server」：模式来自 flags.opencodeMode；endpoint 只有节点上报了才有。
 *  没上报就明写「端口未上报」——不拿 127.0.0.1 之类的猜测充数。 */
export function opencodeServerLabel(flags: Record<string, unknown> | undefined, endpoint: unknown): string | null {
  const mode = typeof flags?.opencodeMode === 'string' ? flags.opencodeMode : '';
  const url = typeof endpoint === 'string' && endpoint.trim() ? endpoint.trim() : '';
  if (!mode && !url) return null;
  const modeText = mode === 'copresence' ? '共享（copresence）' : mode || '未知模式';
  return url ? `${modeText} · ${url}` : `${modeText} · 端口未上报`;
}
