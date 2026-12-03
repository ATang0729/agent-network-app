// 0.2.107 手机端新消息系统通知的挂载点。只做两件事:把当前账号交给运行时(登录/换号/登出),
// 把「点通知 → 打开会话」接到导航上。拉消息、判定、发通知都在 notifier-runtime.ts(模块级,
// 界面卸载后「后台保持连接」开着时仍要继续)。桌面端不挂这个组件(桌面有 DesktopNotifier)。
import { useEffect, useRef } from 'react';
import type { HubConfig } from './api';
import type { RemotePushTarget } from './apns-push-model';
import { attachNotifierUi, setNotifierConfig } from './notifier-runtime';

export default function MobileNotifier({ cfg, onOpenChat, onOpenTask, onOpenRequirement, onOpenRemotePush }: {
  cfg: HubConfig | null;
  /** #1543 —— 第二个参数是那条主动消息的 id;没有就只打开会话。 */
  onOpenChat: (alias: string, messageId?: string) => void;
  onOpenTask?: (taskId: string) => void;
  /** #499 点「任务提醒」的到期提醒通知 → 打开那张任务卡片。 */
  onOpenRequirement?: (requirementId: string, networkId: string | null) => void;
  /** #5966 点远程 APNs 推送 → 按会话类型（agent/dm/group）直达。 */
  onOpenRemotePush?: (target: RemotePushTarget) => void;
}) {
  const open = useRef(onOpenChat);
  open.current = onOpenChat;
  // 0.2.109 任务状态通知带 taskId:点它进任务详情(没有任务详情入口时退回会话)。
  const openTask = useRef(onOpenTask);
  openTask.current = onOpenTask;
  const openRequirement = useRef(onOpenRequirement);
  openRequirement.current = onOpenRequirement;
  const openRemotePush = useRef(onOpenRemotePush);
  openRemotePush.current = onOpenRemotePush;
  useEffect(() => { void setNotifierConfig(cfg).catch(() => { /* 通知是附带功能 */ }); }, [cfg?.profileId, cfg?.serverUrl, cfg?.token, cfg?.username, cfg?.networkId]);
  useEffect(() => attachNotifierUi(
    (alias, taskId, messageId) => {
      if (taskId && openTask.current) openTask.current(taskId);
      else open.current(alias, messageId ?? undefined);
    },
    (requirementId, networkId) => openRequirement.current?.(requirementId, networkId),
    target => {
      if (openRemotePush.current) openRemotePush.current(target);
      else if (target.type === 'chat') open.current(target.alias, target.messageId ?? target.taskId ?? undefined);
    },
  ), []);
  return null;
}
