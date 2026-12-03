// #5966 iOS 后台推送（Apple APNs）运行时端到端测试：
// 登录注册 / 设置变更同步 / 24h 保活与清角标 / Token 轮换 / 切号先注销再注册 / 退登注销 / 老 Hub 降级 / 前台抑制不双弹 / 点击远程推送直达会话。
import { CFG, H, flush, makeCk, setAppState } from './test-support/notifier-harness';

H.platform = 'ios';
H.permission = 'granted';
H.apnsDeviceToken = 'AB'.repeat(32);

const runtime = await import('./notifier-runtime');
const settingsMod = await import('./notify-settings');
const diagMod = await import('./notify-diagnostics');
const { APNS_KEEPALIVE_INTERVAL_MS } = await import('./apns-push-model');
const { ck, done } = makeCk();

// 1. 登录注册 PUT /api/push/devices
await runtime.setNotifierConfig(CFG);
await flush();

ck('iOS 登录后自动注册 APNs device token', H.pushRegisterCalls.length === 1, H.pushRegisterCalls);
const firstReg = H.pushRegisterCalls[0]?.payload;
ck('首次注册字段符合 #5966 契约（token 小写、show_preview 默认 false、bundle_id 正确）',
  firstReg?.platform === 'ios' &&
  firstReg?.device_token === 'ab'.repeat(32) &&
  firstReg?.bundle_id === 'top.vansin.agentnetwork' &&
  firstReg?.device_id === '11111111-2222-4333-8444-555555555555' &&
  firstReg?.network_id === 'net-1' &&
  firstReg?.show_preview === false &&
  firstReg?.enabled === true,
  firstReg,
);
ck('启动时处于前台会清零角标', H.badgeCounts.includes(0));
ck('通知诊断记录已注册状态且不含明文 token', (() => {
  const txt = diagMod.formatDiagnostics(diagMod.getNotifyDiagnostics(), 'diag');
  return txt.includes('iOS 后台推送(APNs)') && txt.includes('已注册 是') && !txt.includes('ababab');
})());

// 2. 前台去重：v=1 远程推送抑制，本地通知正常展示
ck('已注册 setNotificationHandler', typeof H.notificationHandler === 'function');
const fgRemote = await H.notificationHandler!({
  request: { content: { data: { v: 1, kind: 'agent_reply', network_id: 'net-1', conversation_id: '通信鸽2号', message_id: 'm1' } } },
});
const fgLocal = await H.notificationHandler!({
  request: { content: { data: { kind: 'anet-agent-message', alias: '通信鸽2号', profileKey: 'p1' } } },
});
ck('前台收到 v=1 远程推送 → 抑制横幅与响铃;本地通知照常展示',
  fgRemote.shouldShowBanner === false && fgRemote.shouldShowList === false && fgRemote.shouldPlaySound === false &&
  fgLocal.shouldShowBanner === true && fgLocal.shouldPlaySound === true,
  { fgRemote, fgLocal },
);

// 3. 24h 内未变更切回前台不重复 PUT；修改 showPreview 后立即 PUT
await setAppState('background');
H.now += 60_000;
await setAppState('active');
ck('24h 内配置未变切回前台 → 不重复 PUT，但清角标', H.pushRegisterCalls.length === 1 && H.badgeCounts.length >= 2);

settingsMod.saveNotifySettings({ ...settingsMod.loadNotifySettings(), showPreview: true });
await flush();
ck('切换 showPreview=true → 立即重新 PUT 并携带 show_preview:true',
  H.pushRegisterCalls.length === 2 && H.pushRegisterCalls[1].payload.show_preview === true,
  H.pushRegisterCalls.map(x => x.payload.show_preview),
);

// 4. 满 24h 回前台触发保活重注册
await setAppState('background');
H.now += APNS_KEEPALIVE_INTERVAL_MS + 1000;
await setAppState('active');
ck('超过 24h 回到前台 → 触发保活 PUT', H.pushRegisterCalls.length === 3);

// 5. APNs token 系统轮换 → 立即强制重注册新 token
const rotated = 'CD'.repeat(32);
H.apnsTokenListener?.({ data: rotated });
await flush();
ck('APNs token 轮换 → 立即用新 hex token 重新 PUT',
  H.pushRegisterCalls.length === 4 && H.pushRegisterCalls[3].payload.device_token === rotated.toLowerCase(),
);

// 6. 点击远程 APNs 推送路由（冷/热启动：agent_reply / human_dm / group_message）
const remoteRoutes: any[] = [];
const detach = runtime.attachNotifierUi(() => {}, () => {}, target => remoteRoutes.push(target));
H.tapListener?.({
  notification: {
    date: 1001,
    request: {
      identifier: 'apns-1',
      content: { data: { v: 1, kind: 'agent_reply', network_id: 'net-1', conversation_id: '通信鸽2号', message_id: 'msg_7', task_id: 'task_3' } },
    },
  },
});
H.tapListener?.({
  notification: {
    date: 1002,
    request: {
      identifier: 'apns-2',
      content: { data: { v: 1, kind: 'human_dm', network_id: 'net-1', conversation_id: 'u_9', sender_name: 'Alice', message_id: 'dm_8' } },
    },
  },
});
H.tapListener?.({
  notification: {
    date: 1003,
    request: {
      identifier: 'apns-3',
      content: { data: { v: 1, kind: 'group_message', network_id: 'net-1', conversation_id: 'grp_5', sender_name: 'Bob', message_id: 'gm_2' } },
    },
  },
});
ck('点击远程 APNs 推送按 kind 路由到 chat / dm / group',
  remoteRoutes.length === 3 &&
  remoteRoutes[0].type === 'chat' && remoteRoutes[0].alias === '通信鸽2号' && remoteRoutes[0].messageId === 'msg_7' &&
  remoteRoutes[1].type === 'dm' && remoteRoutes[1].userId === 'u_9' && remoteRoutes[1].senderName === 'Alice' &&
  remoteRoutes[2].type === 'group' && remoteRoutes[2].groupId === 'grp_5',
  remoteRoutes,
);
detach();

// 7. 切账号 → 旧账号 DELETE + 新账号 PUT（且模拟老 Hub 不支持时静默降级）
H.pushRegisterResponse = { supported: false, ok: false, push_enabled: false };
const CFG2 = { serverUrl: 'https://hub2.example', token: 'utok_2', username: 'bob', profileId: 'p2', networkId: 'net-2' } as any;
await runtime.setNotifierConfig(CFG2);
await flush();
ck('切账号先注销旧账号设备令牌，再向新 Hub 注册',
  H.pushUnregisterCalls.length === 1 &&
  H.pushUnregisterCalls[0].cfg.serverUrl === 'https://hub.example' &&
  H.pushUnregisterCalls[0].body.device_token === rotated.toLowerCase() &&
  H.pushRegisterCalls.length === 5 &&
  H.pushRegisterCalls[4].cfg.serverUrl === 'https://hub2.example',
  { unreg: H.pushUnregisterCalls, regCount: H.pushRegisterCalls.length },
);
ck('老 Hub 返回 supported:false 时静默降级，不记错误且诊断行不标红并显示人话', (() => {
  const d = diagMod.getNotifyDiagnostics();
  const row = diagMod.diagnosticsRows(d, H.now).find(r => r.label === 'iOS 后台推送(APNs)');
  return d.apnsPush?.hubSupported === false &&
    d.apnsPush?.lastError === null &&
    row?.warn === false &&
    row?.value === '这台 Hub 还没开启后台推送，切到后台时不会提醒';
})(), diagMod.getNotifyDiagnostics().apnsPush);

// 8. 退登 → 注销当前账号设备令牌
await runtime.setNotifierConfig(null);
await flush();
ck('退登(cfg=null)自动调用 DELETE /api/push/devices',
  H.pushUnregisterCalls.length === 2 &&
  H.pushUnregisterCalls[1].cfg.serverUrl === 'https://hub2.example',
  H.pushUnregisterCalls,
);

done();
