import { View } from 'react-native';
import { Text } from './ui-text';
import { t } from './i18n';
import './i18n-tasks';
import './i18n-chat';
import { useTranslation } from './i18n-react';
import type { HubTask } from './api';
import { taskExecutionState, type TaskDiagnostic } from './task-execution';
import { resolveChatWaitingState } from './chat-waiting-stage';
import { colors, spacing } from './theme';

/** Pure receipt view: chat/list reuse their existing poll, only detail reads diagnostic. */
export default function TaskExecutionNotice({
  task,
  diagnostic,
  detail = false,
  chatMode = false,
  runtime,
  sessionStatus,
  isLatestWaiting = false,
  nowMs,
}: {
  task: HubTask;
  diagnostic?: TaskDiagnostic | null;
  detail?: boolean;
  chatMode?: boolean;
  runtime?: string | null;
  sessionStatus?: string | null;
  isLatestWaiting?: boolean;
  nowMs?: number;
}) {
  useTranslation();

  if (chatMode) {
    const waiting = resolveChatWaitingState({ task, runtime, sessionStatus, isLatestWaiting, nowMs });
    if (!waiting) return null;
    const label = waiting.stage === 'delivered'
      ? t('chat.waiting.delivered')
      : waiting.stage === 'starting'
        ? (waiting.runtimeName ? t('chat.waiting.starting', { runtime: waiting.runtimeName }) : t('chat.waiting.startingGeneric'))
        : waiting.stage === 'thinking'
          ? t('chat.waiting.thinking')
          : waiting.stage === 'failed'
            ? t('execution.failed')
            : t('execution.ended');
    return (
      <View
        testID={`chat-waiting-stage-${waiting.stage}`}
        style={{ alignItems: 'flex-end', marginTop: 3, gap: 2 }}
      >
        <Text
          style={{
            color: waiting.stage === 'failed' ? colors.failed : colors.textSecondary,
            fontSize: 11,
            textAlign: 'right',
          }}
        >
          {label}
        </Text>
        {waiting.showSlowHint ? (
          <Text
            testID="chat-waiting-slow-hint"
            style={{
              color: colors.textMuted,
              fontSize: 11,
              textAlign: 'right',
            }}
          >
            {t('chat.waiting.slowHint')}
          </Text>
        ) : null}
      </View>
    );
  }

  const state = taskExecutionState(task, diagnostic);
  const hint = state === 'received' || state === 'submitted' ? 'waitHint'
    : state === 'evidenceAbsent' || state === 'unconfirmed' ? 'evidenceHint'
    : ['missing', 'offline', 'disconnected'].includes(state) ? 'connectionHint' : null;
  return <View testID={`task-execution-${state}`} style={{ gap: spacing.xs }}>
    <Text style={{ color: state === 'failed' ? colors.failed : colors.textSecondary, fontSize: detail ? 14 : 11 }}>
      {t(`execution.${state}`)}
    </Text>
    {detail && hint ? <Text style={{ color: colors.textSecondary, fontSize: 13 }}>{t(`execution.${hint}`)}</Text> : null}
  </View>;
}
