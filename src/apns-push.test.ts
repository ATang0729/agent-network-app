// #5966 iOS 后台推送（Apple APNs）纯逻辑单测：token 校验、上报体构造、幂等/24h保活、前台去重、点击直达路由、showPreview 默认关。
import {
  APNS_KEEPALIVE_INTERVAL_MS,
  IOS_APNS_BUNDLE_ID,
  buildPushDevicePayload,
  detectApnsEnv,
  isRemoteApnsPushData,
  localTzOffsetMinutes,
  normalizeApnsDeviceToken,
  pushLocaleFromLanguage,
  pushRegistrationFingerprint,
  remotePushMessageId,
  remotePushTargetFromNotificationData,
  shouldSuppressNotificationInForeground,
  shouldSyncPushDevice,
} from './apns-push-model';
import {
  DEFAULT_NOTIFY_SETTINGS,
  parseNotifySettings,
  serializeNotifySettings,
  toggleAgentMuted,
} from './notify-settings';
import { diagnosticsRows, getNotifyDiagnostics } from './notify-diagnostics';

let p = 0, t = 0;
const ck = (name: string, ok: boolean, extra?: unknown) => {
  t++;
  if (ok) { p++; console.log('✅', name); }
  else console.log('❌', name, extra === undefined ? '' : JSON.stringify(extra));
};

// 1. APNs token 校验与归一
const valid64 = 'A1B2C3D4'.repeat(8);
const valid128 = '0f'.repeat(64);
ck('64位 hex token 归一为小写', normalizeApnsDeviceToken(`  ${valid64}  `) === valid64.toLowerCase());
ck('128位 hex token 合法', normalizeApnsDeviceToken(valid128) === valid128);
ck('短于64位 / 非hex / ExpoPushToken 一律拒绝',
  normalizeApnsDeviceToken('a'.repeat(63)) === null &&
  normalizeApnsDeviceToken('a'.repeat(201)) === null &&
  normalizeApnsDeviceToken('z'.repeat(64)) === null &&
  normalizeApnsDeviceToken('ExponentPushToken[xxxxxx]') === null &&
  normalizeApnsDeviceToken(null) === null,
);

// 2. 环境、时区偏移与语言
ck('detectApnsEnv: dev=sandbox, prod=production', detectApnsEnv(true) === 'sandbox' && detectApnsEnv(false) === 'production');
ck('localTzOffsetMinutes: 避免 -0 且返回数字', typeof localTzOffsetMinutes() === 'number' && !Object.is(localTzOffsetMinutes({ getTimezoneOffset: () => 0 } as Date), -0) && localTzOffsetMinutes({ getTimezoneOffset: () => -480 } as Date) === 480);
ck('pushLocaleFromLanguage: zh→zh-CN, en→en-US', pushLocaleFromLanguage('zh') === 'zh-CN' && pushLocaleFromLanguage('en') === 'en-US');

// 3. NotifySettings.showPreview 默认关 & 持久化往返
ck('showPreview 默认关闭', DEFAULT_NOTIFY_SETTINGS.showPreview === false);
ck('旧配置缺失 showPreview → 回落 false', parseNotifySettings(JSON.stringify({ enabled: true })).showPreview === false);
const enabledPreview = { ...DEFAULT_NOTIFY_SETTINGS, showPreview: true };
ck('showPreview=true 序列化往返保持', parseNotifySettings(serializeNotifySettings(enabledPreview)).showPreview === true);

// 4. PUT /api/push/devices 上报体构造与指纹
const mutedSettings = toggleAgentMuted(toggleAgentMuted(DEFAULT_NOTIFY_SETTINGS, 'p1', 'z-bot'), 'p1', 'a-bot');
const payload = buildPushDevicePayload({
  deviceToken: valid64.toLowerCase(),
  deviceId: '11111111-2222-4333-8444-555555555555',
  networkId: 'net_abc',
  profileKey: 'p1',
  settings: mutedSettings,
  isDev: false,
  locale: 'zh-CN',
  tzOffsetMinutes: 480,
});
ck('payload 字段完全对齐 #5966 契约',
  payload.platform === 'ios' &&
  payload.device_token === valid64.toLowerCase() &&
  payload.bundle_id === IOS_APNS_BUNDLE_ID &&
  payload.apns_env === 'production' &&
  payload.device_id === '11111111-2222-4333-8444-555555555555' &&
  payload.network_id === 'net_abc' &&
  payload.enabled === true &&
  payload.show_preview === false &&
  payload.sound_enabled === true &&
  payload.group_notifications === true &&
  payload.muted_agents.join(',') === 'a-bot,z-bot' &&
  payload.muted_groups.length === 0 &&
  payload.muted_dms.length === 0 &&
  payload.quiet_hours.enabled === false &&
  payload.quiet_hours.start === '22:00' &&
  payload.quiet_hours.end === '08:00' &&
  payload.quiet_hours.tz_offset_minutes === 480 &&
  payload.locale === 'zh-CN',
  payload,
);

const fp1 = pushRegistrationFingerprint({ serverUrl: 'https://hub.example', token: 'utok_1' }, payload);
const fp2 = pushRegistrationFingerprint(
  { serverUrl: 'https://hub.example', token: 'utok_1' },
  { ...payload, show_preview: true },
);
ck('shouldSyncPushDevice: 首次/配置变更/24h保活/强制触发,24h内未变更跳过',
  shouldSyncPushDevice({ fingerprint: fp1, lastFingerprint: null, lastSyncedAt: null, now: 1000 }) &&
  !shouldSyncPushDevice({ fingerprint: fp1, lastFingerprint: fp1, lastSyncedAt: 1000, now: 1000 + APNS_KEEPALIVE_INTERVAL_MS - 1 }) &&
  shouldSyncPushDevice({ fingerprint: fp1, lastFingerprint: fp1, lastSyncedAt: 1000, now: 1000 + APNS_KEEPALIVE_INTERVAL_MS }) &&
  shouldSyncPushDevice({ fingerprint: fp2, lastFingerprint: fp1, lastSyncedAt: 1000, now: 2000 }) &&
  shouldSyncPushDevice({ fingerprint: fp1, lastFingerprint: fp1, lastSyncedAt: 1000, now: 2000, force: true }),
);

// 5. 前台去重判定
const remoteAgentData = {
  v: 1,
  kind: 'agent_reply',
  network_id: 'net_1',
  conversation_id: '通信鸽2号',
  sender_name: '通信鸽2号',
  message_id: 'msg_101',
  task_id: 'task_99',
  collapse_id: 'anet:net_1:agent_reply:通信鸽2号',
};
ck('isRemoteApnsPushData 识别 v=1 远程推送并提取 message_id',
  isRemoteApnsPushData(remoteAgentData) && remotePushMessageId(remoteAgentData) === 'msg_101',
);
ck('前台收到 v=1 远程推送 → 抑制系统横幅;后台不抑制',
  shouldSuppressNotificationInForeground({ appActive: true, data: remoteAgentData }) &&
  !shouldSuppressNotificationInForeground({ appActive: false, data: remoteAgentData }),
);
ck('前台收到本地通知(anet-agent-message) → 不抑制',
  !shouldSuppressNotificationInForeground({ appActive: true, data: { kind: 'anet-agent-message', alias: '通信鸽2号', profileKey: 'p1' } }),
);

// 6. 点击远程 APNs 通知路由解析
const tAgent = remotePushTargetFromNotificationData(remoteAgentData, 'net_1');
ck('agent_reply 路由到 chat 并保留 alias/networkId/messageId/taskId',
  tAgent?.type === 'chat' && tAgent.alias === '通信鸽2号' && tAgent.networkId === 'net_1' && tAgent.messageId === 'msg_101' && tAgent.taskId === 'task_99',
  tAgent,
);
const tDesk = remotePushTargetFromNotificationData({ v: 1, kind: 'desktop_message', network_id: 'net_2', conversation_id: '通信鸽', message_id: 'dm_1' }, 'net_1');
ck('desktop_message 路由到 chat 并保留跨网 networkId',
  tDesk?.type === 'chat' && tDesk.alias === '通信鸽' && tDesk.networkId === 'net_2' && tDesk.messageId === 'dm_1',
);
const tDm = remotePushTargetFromNotificationData({ v: 1, kind: 'human_dm', network_id: 'net_1', conversation_id: 'u_42', sender_name: 'Alice', message_id: 'm_9' }, 'net_1');
ck('human_dm 路由到 dm',
  tDm?.type === 'dm' && tDm.userId === 'u_42' && tDm.senderName === 'Alice' && tDm.messageId === 'm_9',
);
const tDmWrongNet = remotePushTargetFromNotificationData({ v: 1, kind: 'human_dm', network_id: 'net_other', conversation_id: 'u_42', sender_name: 'Alice' }, 'net_1');
ck('human_dm 跨不同网络 → 拦截防误跳', tDmWrongNet === null);
const tGroup = remotePushTargetFromNotificationData({ v: 1, kind: 'group_message', network_id: 'net_1', conversation_id: 'grp_7', sender_name: 'Bob', message_id: 'g_1' }, 'net_1');
ck('group_message 路由到 group',
  tGroup?.type === 'group' && tGroup.groupId === 'grp_7' && tGroup.senderName === 'Bob',
);
ck('非法或非 v=1 payload → 返回 null',
  remotePushTargetFromNotificationData({ v: 2, kind: 'agent_reply', conversation_id: 'A' }, 'net_1') === null &&
  remotePushTargetFromNotificationData({ v: 1, kind: 'unknown', conversation_id: 'A' }, 'net_1') === null &&
  remotePushTargetFromNotificationData({ v: 1, kind: 'agent_reply', conversation_id: '  ' }, 'net_1') === null,
);

// 7. 诊断面板：老 Hub / 未开推送不标红且显示人话；仅 Hub 支持且开启但注册失败/报错时才标红
{
  const apnsRowOf = (apnsPush: NonNullable<ReturnType<typeof getNotifyDiagnostics>['apnsPush']>) =>
    diagnosticsRows({ ...getNotifyDiagnostics(), platform: 'ios', apnsPush }, Date.now()).find(r => r.label === 'iOS 后台推送(APNs)');
  const oldHub = apnsRowOf({ tokenReady: true, registered: false, pushEnabled: false, hubSupported: false, lastSyncedAt: 1000, lastError: null });
  ck('老 Hub(hubSupported=false)：不标红且展示人话提示',
    oldHub?.warn === false && oldHub?.value === '这台 Hub 还没开启后台推送，切到后台时不会提醒',
    oldHub,
  );
  const disabledHub = apnsRowOf({ tokenReady: true, registered: true, pushEnabled: false, hubSupported: true, lastSyncedAt: 1000, lastError: null });
  ck('新 Hub 未开推送(pushEnabled=false)：不标红且展示人话提示',
    disabledHub?.warn === false && disabledHub?.value === '这台 Hub 还没开启后台推送，切到后台时不会提醒',
    disabledHub,
  );
  const okHub = apnsRowOf({ tokenReady: true, registered: true, pushEnabled: true, hubSupported: true, lastSyncedAt: 1000, lastError: null });
  ck('Hub 已开推送且已注册：不标红',
    okHub?.warn === false && !!okHub?.value.includes('已注册 是'),
    okHub,
  );
  const failedReg = apnsRowOf({ tokenReady: true, registered: false, pushEnabled: true, hubSupported: true, lastSyncedAt: 1000, lastError: null });
  const erroredReg = apnsRowOf({ tokenReady: true, registered: true, pushEnabled: true, hubSupported: true, lastSyncedAt: 1000, lastError: 'HTTP 500' });
  ck('Hub 支持且已开推送，但未注册或有错误：标红提醒',
    failedReg?.warn === true && erroredReg?.warn === true && !!erroredReg?.value.includes('错误:HTTP 500'),
    { failedReg, erroredReg },
  );
}

console.log(`\n${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
