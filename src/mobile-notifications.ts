// 手机端系统通知的副作用层:expo-notifications(本地通知,不走任何推送服务 —— 小米/HyperOS
// 没有 Google Play 服务,FCM 不可用;本地通知不依赖它)。只在 android / ios 上调用;
// 桌面端仍走 DesktopNotifier(@tauri-apps/plugin-notification),互不相干。
//
// 什么时候发、发什么在 mobile-notify-model.ts / notify-policy.ts(纯逻辑、有测试)。

import { AppState, Platform } from 'react-native';
import { ANDROID_PACKAGE } from './android-update-core';
import { AnetKeepAlive } from '../modules/anet-keepalive';
import { normalizeApnsDeviceToken, shouldSuppressNotificationInForeground } from './apns-push-model';
import { loadNotifySettings } from './notify-settings';
import {
  harmonyCancelNotification,
  harmonyPostNotification,
  harmonyRequestNotificationPermission,
  hasHarmonyNotificationBridge,
} from './harmony-bridge';
import {
  setupAndroidChannels,
  type ChannelEnums,
  type PermissionStatus,
  type PostPlan,
} from './mobile-notify-model';

type NotificationsModule = typeof import('expo-notifications');

const isHarmonyNotifications = (): boolean => Platform.OS === 'web' && hasHarmonyNotificationBridge();

export const mobileNotificationsSupported = (): boolean =>
  Platform.OS === 'android' || Platform.OS === 'ios' || isHarmonyNotifications();

let modPromise: Promise<NotificationsModule> | null = null;
function mod(): Promise<NotificationsModule> {
  if (!modPromise) modPromise = import('expo-notifications');
  return modPromise;
}

let setupPromise: Promise<void> | null = null;

/** 按当前设置下发安卓渠道(「免打扰时仍然提醒」→ 消息渠道 bypassDnd)。 */
async function applyAndroidChannels(N: NotificationsModule): Promise<void> {
  // 渠道配置与迁移(删 0.2.107/0.2.108 的旧渠道)在 mobile-notify-model.setupAndroidChannels,有测试。
  await setupAndroidChannels({
    enums: N as unknown as ChannelEnums,
    set: (id, input) => N.setNotificationChannelAsync(id, input),
    del: id => N.deleteNotificationChannelAsync(id),
    bypassDnd: loadNotifySettings().dndBypass,
  });
}

/** 前台展示策略 + 安卓渠道。幂等;安卓 13+ 要先有渠道再请求权限。 */
export function ensureNotificationSetup(): Promise<void> {
  if (!mobileNotificationsSupported() || isHarmonyNotifications()) return Promise.resolve();
  if (setupPromise) return setupPromise;
  setupPromise = (async () => {
    const N = await mod();
    // 该不该发由我们自己判(decide),本地发出来的一律展示 —— 应用在前台时系统默认不弹横幅。
    // #5966:前台收到远程 APNs 推送(data.v === 1)时抑制系统横幅与提示音,统一走本地 notifier-runtime 避免双弹。
    N.setNotificationHandler({
      handleNotification: async notification => {
        const data = notification?.request?.content?.data;
        if (shouldSuppressNotificationInForeground({ appActive: AppState.currentState === 'active', data })) {
          return { shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false, shouldSetBadge: false };
        }
        return { shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false };
      },
    });
    if (Platform.OS === 'android') await applyAndroidChannels(N);
  })().catch(error => {
    setupPromise = null;
    throw error;
  });
  return setupPromise;
}

/**
 * 重新下发渠道(不走 ensure 的缓存)。🔴 bypassDnd 只有在用户授予勿扰权限**之后**再下发一次才生效
 * (AOSP:无权限时建/改渠道,bypassDnd 被忽略)—— 所以从系统「勿扰权限」页回到应用、或开关改了,都要调。
 */
export async function reapplyNotificationChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await ensureNotificationSetup();
  await applyAndroidChannels(await mod());
}

/** 诊断:这些渠道此刻在系统里的真实设置(不存在 → exists=false)。 */
export async function readNotificationChannels(ids: readonly string[]): Promise<Array<{ id: string; exists: boolean; importance: number | null; sound: string | null; bypassDnd: boolean | null }>> {
  if (Platform.OS !== 'android') return [];
  const N = await mod();
  const out = [];
  for (const id of ids) {
    const c: any = await N.getNotificationChannelAsync(id).catch(() => null);
    out.push(c ? { id, exists: true, importance: c.importance ?? null, sound: c.sound ?? null, bypassDnd: typeof c.bypassDnd === 'boolean' ? c.bypassDnd : null } : { id, exists: false, importance: null, sound: null, bypassDnd: null });
  }
  return out;
}

/** 用户是否授予了「勿扰权限」;null = 不知道(非安卓 / 旧 APK 没有这个原生函数)。 */
export function dndAccessGranted(): boolean | null {
  if (Platform.OS !== 'android') return null;
  try { const v = AnetKeepAlive?.isNotificationPolicyAccessGranted?.(); return typeof v === 'boolean' ? v : null; } catch { return null; }
}

/** 当前勿扰状态(1=关 2=仅优先 3=完全静音 4=仅闹钟);null = 不知道。 */
export function currentInterruptionFilter(): number | null {
  if (Platform.OS !== 'android') return null;
  try { const v = AnetKeepAlive?.currentInterruptionFilter?.(); return typeof v === 'number' ? v : null; } catch { return null; }
}

export async function notificationPermission(): Promise<{ status: PermissionStatus; canAskAgain: boolean }> {
  if (isHarmonyNotifications()) return { status: 'granted', canAskAgain: true };
  if (!mobileNotificationsSupported()) return { status: 'denied', canAskAgain: false };
  const N = await mod();
  const p = await N.getPermissionsAsync();
  return { status: p.status as PermissionStatus, canAskAgain: p.canAskAgain !== false };
}

export async function requestNotificationPermission(): Promise<PermissionStatus> {
  if (isHarmonyNotifications()) {
    harmonyRequestNotificationPermission();
    return 'granted';
  }
  if (!mobileNotificationsSupported()) return 'denied';
  await ensureNotificationSetup();
  const N = await mod();
  const p = await N.requestPermissionsAsync();
  return p.status as PermissionStatus;
}

/** 发一条(同 identifier = 原地更新那条)。 */
export async function postNotification(plan: Pick<PostPlan, 'identifier' | 'title' | 'body' | 'channelId' | 'alert' | 'data'>): Promise<void> {
  if (isHarmonyNotifications()) {
    harmonyPostNotification(plan.identifier, plan.title, plan.body);
    return;
  }
  if (!mobileNotificationsSupported()) return;
  await ensureNotificationSetup();
  const N = await mod();
  await N.scheduleNotificationAsync({
    identifier: plan.identifier,
    content: {
      title: plan.title,
      body: plan.body,
      data: plan.data,
      sound: plan.alert ? 'default' : false,
      // 安卓:点了就收起;打开会话时我们再按 identifier 清一次(见 notifier-runtime)。
      autoDismiss: true,
    },
    trigger: Platform.OS === 'android' ? { channelId: plan.channelId } : null,
  });
}

export async function dismissNotification(identifier: string): Promise<void> {
  if (isHarmonyNotifications()) {
    harmonyCancelNotification(identifier);
    return;
  }
  if (!mobileNotificationsSupported()) return;
  const N = await mod();
  await N.dismissNotificationAsync(identifier).catch(() => undefined);
}

export type TapHandler = (data: unknown, responseKey: string) => void;

function responseKeyOf(r: { notification: { request: { identifier: string }; date: number } }): string {
  return `${r.notification.request.identifier}@${r.notification.date}`;
}

/** 点通知(应用在跑时)+ 冷启动时启动应用的那一次点击。返回取消订阅。 */
export async function subscribeNotificationTaps(onTap: TapHandler): Promise<() => void> {
  if (!mobileNotificationsSupported() || isHarmonyNotifications()) return () => {};
  const N = await mod();
  const sub = N.addNotificationResponseReceivedListener(r => onTap(r.notification.request.content.data, responseKeyOf(r)));
  try {
    const last = N.getLastNotificationResponse();
    if (last) onTap(last.notification.request.content.data, responseKeyOf(last));
  } catch { /* 取不到就算了 */ }
  return () => sub.remove();
}

export async function clearLastNotificationTap(): Promise<void> {
  if (!mobileNotificationsSupported() || isHarmonyNotifications()) return;
  const N = await mod();
  try { N.clearLastNotificationResponse(); } catch { /* 老版本没有 */ }
}

/** #5966:获取原生 Apple APNs hex device token（非 Expo Push Token）。非 iOS 或取不到时返回 null。 */
export async function getNativeApnsDeviceToken(): Promise<string | null> {
  if (Platform.OS !== 'ios') return null;
  const N = await mod();
  const res = await N.getDevicePushTokenAsync();
  return normalizeApnsDeviceToken(res?.data);
}

/** #5966:监听 iOS APNs device token 轮换。返回取消订阅函数。 */
export async function subscribeApnsPushToken(onToken: (token: string) => void): Promise<() => void> {
  if (Platform.OS !== 'ios') return () => {};
  const N = await mod();
  if (typeof N.addPushTokenListener !== 'function') return () => {};
  const sub = N.addPushTokenListener(event => {
    const token = normalizeApnsDeviceToken((event as { data?: unknown } | null)?.data);
    if (token) onToken(token);
  });
  return () => sub.remove();
}

/** #5966:iOS 回到前台时清零应用角标（aps.badge）。 */
export async function clearBadgeCount(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  const N = await mod();
  if (typeof N.setBadgeCountAsync === 'function') {
    await N.setBadgeCountAsync(0).catch(() => undefined);
  }
}

// ── 系统设置页 ──
type IntentExtras = { data?: string; extra?: Record<string, unknown>; packageName?: string; className?: string };
async function startActivity(action: string, params: IntentExtras): Promise<boolean> {
  try {
    const IntentLauncher = await import('expo-intent-launcher');
    await IntentLauncher.startActivityAsync(action, params as any);
    return true;
  } catch {
    return false;
  }
}

/** 本应用的「应用详情」页 —— HyperOS 上「自启动」和「省电策略」都在这一页里。 */
export async function openAppDetailsSettings(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await startActivity('android.settings.APPLICATION_DETAILS_SETTINGS', { data: `package:${ANDROID_PACKAGE}` });
}

/** 系统「勿扰权限」页(授予后渠道的 bypassDnd 才生效)。 */
export async function openDndAccessSettings(): Promise<void> {
  if (Platform.OS !== 'android') return;
  const ok = await startActivity('android.settings.NOTIFICATION_POLICY_ACCESS_SETTINGS', {});
  if (!ok) await openAppNotificationSettings();
}

/** 本应用的通知设置页(权限被永久拒绝后,只能让人去这里开)。 */
export async function openAppNotificationSettings(): Promise<void> {
  if (Platform.OS !== 'android') return;
  const ok = await startActivity('android.settings.APP_NOTIFICATION_SETTINGS', {
    extra: { 'android.provider.extra.APP_PACKAGE': ANDROID_PACKAGE },
  });
  if (!ok) await openAppDetailsSettings();
}

/**
 * 小米安全中心的「自启动管理」。MIUI / HyperOS 的私有页面,换 ROM 版本可能不存在 → 退回应用详情页。
 */
export async function openXiaomiAutostartSettings(): Promise<void> {
  if (Platform.OS !== 'android') return;
  const ok = await startActivity('android.intent.action.MAIN', {
    packageName: 'com.miui.securitycenter',
    className: 'com.miui.permcenter.autostart.AutoStartManagementActivity',
  });
  if (!ok) await openAppDetailsSettings();
}
