// #5966 iOS 后台推送（Apple APNs）纯逻辑模型。
// 不 import react-native / expo —— 副作用在 mobile-notifications.ts / push-device-id.ts / notifier-runtime.ts。

import { mutedAgents, type NotifySettings } from './notify-settings';

export const IOS_APNS_BUNDLE_ID = 'top.vansin.agentnetwork';
export const APNS_PAYLOAD_VERSION = 1;
/** 24h 保活重注册间隔（ms）。 */
export const APNS_KEEPALIVE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type ApnsEnv = 'production' | 'sandbox';
export type RemotePushKind = 'agent_reply' | 'desktop_message' | 'human_dm' | 'group_message';

const REMOTE_PUSH_KINDS = new Set<string>(['agent_reply', 'desktop_message', 'human_dm', 'group_message']);
const APNS_HEX_RE = /^[0-9a-f]{64,200}$/i;

export interface PushQuietHoursPayload {
  enabled: boolean;
  start: string;
  end: string;
  /** 东正西负的本地 UTC 偏移分钟数（如 Asia/Shanghai = +480）。 */
  tz_offset_minutes: number;
}

export interface PushDeviceRegistrationPayload {
  platform: 'ios';
  device_token: string;
  bundle_id: string;
  apns_env: ApnsEnv;
  device_id: string;
  network_id?: string;
  enabled: boolean;
  show_preview: boolean;
  sound_enabled: boolean;
  group_notifications: boolean;
  muted_agents: string[];
  muted_groups: string[];
  muted_dms: string[];
  quiet_hours: PushQuietHoursPayload;
  locale: string;
}

export interface PushDeviceRegisterResponse {
  supported: boolean;
  ok: boolean;
  device_key?: string;
  push_enabled?: boolean;
  show_preview?: boolean;
}

export interface PushDeviceUnregisterResponse {
  supported: boolean;
  ok: boolean;
  removed: number;
}

export interface PushCapabilitiesResponse {
  supported: boolean;
  ok: boolean;
  ios_apns: boolean;
  status: 'ready' | 'disabled' | 'degraded';
  message?: string;
}

export type RemotePushTarget =
  | {
      readonly type: 'chat';
      readonly kind: 'agent_reply' | 'desktop_message';
      readonly alias: string;
      readonly networkId: string | null;
      readonly senderName: string | null;
      readonly messageId: string | null;
      readonly taskId: string | null;
    }
  | {
      readonly type: 'dm';
      readonly kind: 'human_dm';
      readonly userId: string;
      readonly networkId: string | null;
      readonly senderName: string | null;
      readonly messageId: string | null;
    }
  | {
      readonly type: 'group';
      readonly kind: 'group_message';
      readonly groupId: string;
      readonly networkId: string | null;
      readonly senderName: string | null;
      readonly messageId: string | null;
    };

/** 校验并归一原生 APNs hex device token（64–200 hex）。不合法返回 null。 */
export function normalizeApnsDeviceToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!APNS_HEX_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function detectApnsEnv(isDev: boolean): ApnsEnv {
  return isDev ? 'sandbox' : 'production';
}

/** 东正西负的 UTC 偏移分钟数（UTC+8 → 480，UTC+0 → 0，避免 -0）。 */
export function localTzOffsetMinutes(date: Date = new Date()): number {
  const offset = -date.getTimezoneOffset();
  return offset === 0 ? 0 : offset;
}

export function pushLocaleFromLanguage(lang: string): string {
  return lang === 'en' ? 'en-US' : 'zh-CN';
}

export function buildPushDevicePayload(input: {
  deviceToken: string;
  deviceId: string;
  networkId?: string | null;
  profileKey: string;
  settings: NotifySettings;
  isDev: boolean;
  locale: string;
  tzOffsetMinutes: number;
  bundleId?: string;
  groupNotifications?: boolean;
  mutedGroups?: readonly string[];
  mutedDms?: readonly string[];
}): PushDeviceRegistrationPayload {
  const payload: PushDeviceRegistrationPayload = {
    platform: 'ios',
    device_token: input.deviceToken,
    bundle_id: input.bundleId || IOS_APNS_BUNDLE_ID,
    apns_env: detectApnsEnv(input.isDev),
    device_id: input.deviceId,
    enabled: input.settings.enabled,
    show_preview: input.settings.showPreview === true,
    sound_enabled: input.settings.soundEnabled,
    group_notifications: input.groupNotifications ?? true,
    muted_agents: [...mutedAgents(input.settings, input.profileKey)].sort(),
    muted_groups: [...(input.mutedGroups ?? [])].sort(),
    muted_dms: [...(input.mutedDms ?? [])].sort(),
    quiet_hours: {
      enabled: input.settings.quiet.enabled,
      start: input.settings.quiet.start,
      end: input.settings.quiet.end,
      tz_offset_minutes: input.tzOffsetMinutes,
    },
    locale: input.locale,
  };
  const net = input.networkId?.trim();
  if (net) payload.network_id = net;
  return payload;
}

/** 幂等上报指纹：只要服务器/令牌/上报体有任意变化就需要重新 PUT。 */
export function pushRegistrationFingerprint(
  cfg: { serverUrl: string; token: string },
  payload: PushDeviceRegistrationPayload,
): string {
  return JSON.stringify({
    s: cfg.serverUrl,
    t: cfg.token,
    p: payload,
  });
}

/** 判断此刻是否需要向 Hub PUT /api/push/devices（首次 / 配置变更 / 24h 保活 / 强制）。 */
export function shouldSyncPushDevice(input: {
  fingerprint: string;
  lastFingerprint: string | null;
  lastSyncedAt: number | null;
  now: number;
  force?: boolean;
}): boolean {
  if (input.force) return true;
  if (!input.lastFingerprint || input.fingerprint !== input.lastFingerprint) return true;
  if (input.lastSyncedAt === null) return true;
  return input.now - input.lastSyncedAt >= APNS_KEEPALIVE_INTERVAL_MS;
}

function nonEmptyString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s : null;
}

/** 是否为 #5966 约定（v=1）的远程 APNs 推送 payload。 */
export function isRemoteApnsPushData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  if (d.v !== APNS_PAYLOAD_VERSION && d.v !== String(APNS_PAYLOAD_VERSION)) return false;
  if (typeof d.kind !== 'string' || !REMOTE_PUSH_KINDS.has(d.kind)) return false;
  return nonEmptyString(d.conversation_id) !== null;
}

/**
 * 前台去重判定：
 * App 在前台收到 v=1 远程 APNs 推送时，抑制 iOS 系统横幅与响铃，交由现有本地 notifier-runtime
 * 统一按 message_id 去重并遵循会话免打扰 / 当前正在看会话抑制等策略。
 */
export function shouldSuppressNotificationInForeground(input: {
  appActive: boolean;
  data: unknown;
}): boolean {
  if (!input.appActive) return false;
  return isRemoteApnsPushData(input.data);
}

/** 从远程 APNs 推送 payload 中提取 message_id（用于前台去重或消息定位）。 */
export function remotePushMessageId(data: unknown): string | null {
  if (!isRemoteApnsPushData(data)) return null;
  return nonEmptyString((data as Record<string, unknown>).message_id);
}

/**
 * 解析点击远程 APNs 通知后的会话直达目标。
 * - agent_reply / desktop_message → chat (alias = conversation_id, 带 networkId / messageId / taskId)
 * - human_dm → dm (userId = conversation_id, senderName)
 * - group_message → group (groupId = conversation_id, senderName)
 * 若带 network_id 且与当前登录网络冲突（仅 dm/group 强依赖当前网络）→ 返回 null 避免误跳。
 */
export function remotePushTargetFromNotificationData(
  data: unknown,
  currentNetworkId?: string | null,
): RemotePushTarget | null {
  if (!isRemoteApnsPushData(data)) return null;
  const d = data as Record<string, unknown>;
  const kind = d.kind as RemotePushKind;
  const conversationId = nonEmptyString(d.conversation_id);
  if (!conversationId) return null;
  const networkId = nonEmptyString(d.network_id);
  const senderName = nonEmptyString(d.sender_name);
  const messageId = nonEmptyString(d.message_id);
  const taskId = nonEmptyString(d.task_id);
  const activeNet = nonEmptyString(currentNetworkId);

  if (kind === 'agent_reply' || kind === 'desktop_message') {
    return {
      type: 'chat',
      kind,
      alias: conversationId,
      networkId,
      senderName,
      messageId,
      taskId,
    };
  }
  if (networkId && activeNet && networkId !== activeNet) return null;
  if (kind === 'human_dm') {
    return {
      type: 'dm',
      kind,
      userId: conversationId,
      networkId,
      senderName,
      messageId,
    };
  }
  return {
    type: 'group',
    kind,
    groupId: conversationId,
    networkId,
    senderName,
    messageId,
  };
}
