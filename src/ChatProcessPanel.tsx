// #5996 PR-B — 聊天页统一「过程」组件（DeepSeek 克制风：本机 IPC + 远程 task_stage 共用）。
//
// 交互口径：
// - 运行中：回复气泡上方一行 `正在思考… · 3 个步骤 · 12s` + 轻柔脉冲动效，默认展开最多露出最近 3 步，其余自动折叠；
// - 完成后：自动收起为一行灰字 `已思考 18 秒 · 5 个步骤 ›`，点击可展开复盘；重启缺失时显示「过程记录未保留」；
// - 展开内容：思考文字弱色；工具调用每个占一行（名称、状态、耗时，点击展开参数与精简输出）；stdout 默认末尾 6 行 +「展开全部」；
// - 零内部词：所有展示文案均经过 `chat-process.ts` 人话化；支持本机打断/停止及人话降级提示。

import { memo, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Animated, Pressable, StyleSheet, View } from 'react-native';
import { Text } from './ui-text';
import { Ionicons } from './icons';
import { t } from './i18n';
import {
  formatCompletedSummary,
  formatRunningSummary,
  formatStepDuration,
  selectVisibleRunningSteps,
  sliceStdoutTail,
  type ChatProcessStep,
  type ChatProcessTurn,
} from './chat-process';
import { colors, onThemeChange, radius, spacing, themeMode, weight } from './theme';
import { stopButtonPresentation, type InterruptState } from './turn-interrupt';
import { ds } from './ui-scale';

export interface ChatProcessPanelProps {
  turn: ChatProcessTurn;
  /** 外部时钟（仅运行中每秒推进，用于实时秒数展示）。 */
  nowMs?: number;
  /** 可选：提供行内停止入口（本机走 local IPC，远程与输入栏共用同一 Hub interrupt）。 */
  onInterrupt?: () => void;
  interrupting?: boolean;
  /** 远程节点与输入栏 ComposerStopButton 共享的停止状态（统一图标/语义色/禁用态）。 */
  stopState?: InterruptState;
  stopEnabled?: boolean;
  /** 控制降级人话提示（如 `not_supported` / `no_active_turn` / `rate_limited`）。 */
  controlHint?: string | null;
}

function ChatProcessPanelInner({
  turn,
  nowMs = Date.now(),
  onInterrupt,
  interrupting = false,
  stopState,
  stopEnabled = true,
  controlHint = null,
}: ChatProcessPanelProps) {
  const isRunning = turn.status === 'running';
  // 运行中默认展开；完成后自动收起为一行灰字
  const [expanded, setExpanded] = useState<boolean>(isRunning);
  const [showEarlier, setShowEarlier] = useState<boolean>(false);
  const [openToolIds, setOpenToolIds] = useState<Record<string, boolean>>({});
  const [openStdoutIds, setOpenStdoutIds] = useState<Record<string, boolean>>({});
  const prevRunningRef = useRef<boolean>(isRunning);
  const pulseAnim = useRef(new Animated.Value(0.95)).current;

  // 运行中 → 完成：自动收起为一行灰字
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isRunning;
    if (wasRunning && !isRunning) {
      setExpanded(false);
      setShowEarlier(false);
    } else if (!wasRunning && isRunning) {
      setExpanded(true);
    }
  }, [isRunning]);

  // 运行中轻柔呼吸脉冲动效（非运行态零动画开销）
  useEffect(() => {
    if (!isRunning) {
      pulseAnim.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 0.35, duration: 850, useNativeDriver: false }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 850, useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [isRunning, pulseAnim]);

  const toggleTool = (id: string) => {
    setOpenToolIds(prev => ({ ...prev, [id]: !prev[id] }));
  };
  const toggleStdout = (id: string) => {
    setOpenStdoutIds(prev => ({ ...prev, [id]: !prev[id] }));
  };

  // 重启后仅留任务索引、过程记录缺失时：克制一行灰字「过程记录未保留」，不留空白
  if (turn.historyMissing) {
    return (
      <View style={styles.missingRow} testID="chat-process-missing">
        <Text style={styles.missingText}>{formatCompletedSummary(turn)}</Text>
      </View>
    );
  }

  const summaryText = isRunning
    ? formatRunningSummary(turn, nowMs)
    : formatCompletedSummary(turn);

  const { hiddenCount, visibleSteps } = isRunning
    ? selectVisibleRunningSteps(turn.steps, showEarlier)
    : { hiddenCount: 0, visibleSteps: turn.steps };

  const renderStep = (step: ChatProcessStep) => {
    if (step.kind === 'thinking') {
      return (
        <View key={step.id} style={styles.thinkingRow} testID={`chat-process-thinking-${step.id}`}>
          <Text style={styles.thinkingText} selectable>
            {step.detail || step.label}
          </Text>
        </View>
      );
    }

    if (step.kind === 'tool') {
      const hasDetails = Boolean(step.argsSummary || step.outputSummary);
      const isOpen = Boolean(openToolIds[step.id]);
      const dur = formatStepDuration(step.durationMs);
      return (
        <View key={step.id} style={styles.toolBlock} testID={`chat-process-tool-${step.id}`}>
          <Pressable
            accessibilityRole="button"
            disabled={!hasDetails}
            onPress={() => { if (hasDetails) toggleTool(step.id); }}
            style={({ pressed }) => [
              styles.toolRow,
              hasDetails && pressed && { opacity: 0.72 },
            ]}
          >
            <View style={styles.toolStatusSlot}>
              {step.status === 'running' ? (
                <ActivityIndicator size={11} color={colors.textMuted} />
              ) : step.status === 'error' ? (
                <Ionicons name="alert-circle-outline" size={13} color={colors.failed} />
              ) : (
                <Ionicons name="checkmark" size={13} color={colors.running} />
              )}
            </View>
            <Text style={styles.toolLabel} numberOfLines={1}>
              {step.label}
            </Text>
            {dur ? <Text style={styles.stepDuration}>{dur}</Text> : null}
            {hasDetails ? (
              <Ionicons
                name={isOpen ? 'chevron-down' : 'chevron-forward'}
                size={12}
                color={colors.textMuted}
              />
            ) : null}
          </Pressable>
          {hasDetails && isOpen ? (
            <View style={styles.toolDetailBox} testID={`chat-process-tool-detail-${step.id}`}>
              {step.argsSummary ? (
                <View style={styles.toolDetailSection}>
                  <Text style={styles.toolDetailHeading}>参数</Text>
                  <Text style={styles.codeText} selectable>{step.argsSummary}</Text>
                </View>
              ) : null}
              {step.outputSummary ? (
                <View style={styles.toolDetailSection}>
                  <Text style={styles.toolDetailHeading}>输出</Text>
                  <Text style={styles.codeText} selectable>{step.outputSummary}</Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      );
    }

    if (step.kind === 'stdout') {
      const isExpandedOut = Boolean(openStdoutIds[step.id]);
      const sliced = sliceStdoutTail(step.detail ?? '', isExpandedOut);
      if (!sliced.text) return null;
      return (
        <View key={step.id} style={styles.stdoutBlock} testID={`chat-process-stdout-${step.id}`}>
          <View style={styles.stdoutHeader}>
            <Text style={styles.stdoutLabel}>{step.label}</Text>
            {sliced.truncated || isExpandedOut ? (
              <Pressable
                testID={`chat-process-stdout-toggle-${step.id}`}
                accessibilityRole="button"
                onPress={() => toggleStdout(step.id)}
                style={({ pressed }) => [styles.inlineLinkBtn, pressed && { opacity: 0.7 }]}
              >
                <Text style={styles.inlineLinkText}>
                  {isExpandedOut ? '收起输出' : `展开全部（共 ${sliced.totalLines} 行）`}
                </Text>
              </Pressable>
            ) : null}
          </View>
          <View style={styles.stdoutBox}>
            <Text style={styles.codeText} selectable>{sliced.text}</Text>
          </View>
        </View>
      );
    }

    // stage / notice
    const dur = formatStepDuration(step.durationMs);
    return (
      <View key={step.id} style={styles.stageRow} testID={`chat-process-step-${step.id}`}>
        <View
          style={[
            styles.stageDot,
            step.status === 'running'
              ? styles.stageDotRunning
              : step.status === 'error'
                ? styles.stageDotError
                : styles.stageDotDone,
          ]}
        />
        <Text style={styles.stageText} numberOfLines={2}>
          {step.label}
        </Text>
        {dur ? <Text style={styles.stepDuration}>{dur}</Text> : null}
      </View>
    );
  };

  return (
    <View style={styles.wrap} testID="chat-process-panel">
      {/* 顶部克制一行摘要（运行中带轻柔呼吸动效，完成后自动收起为一行灰字） */}
      <View style={styles.headerRow}>
        <Pressable
          testID={isRunning ? 'chat-process-header-running' : 'chat-process-header-completed'}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(v => !v)}
          style={({ pressed }) => [styles.headerToggle, pressed && { opacity: 0.72 }]}
        >
          {isRunning ? (
            <Animated.View style={[styles.pulseDot, { opacity: pulseAnim }]} />
          ) : null}
          <Text
            style={[styles.summaryText, isRunning ? styles.summaryRunning : styles.summaryDone]}
            numberOfLines={1}
            testID="chat-process-summary"
          >
            {summaryText}
          </Text>
          <Ionicons
            name={expanded ? 'chevron-down' : 'chevron-forward'}
            size={13}
            color={colors.textMuted}
          />
        </Pressable>

        {isRunning && onInterrupt ? (() => {
          const effectiveStopState: InterruptState = stopState ?? {
            phase: interrupting ? 'sending' : 'idle',
            detail: null,
          };
          const stopBusy = effectiveStopState.phase === 'sending' || effectiveStopState.phase === 'waiting';
          const stopView = stopButtonPresentation(effectiveStopState.phase);
          const stopLabel = t(stopView.labelKey);
          const stopActionable = stopEnabled && !stopBusy && effectiveStopState.phase !== 'interrupted';
          const isDark = themeMode() === 'dark';
          const stopAccent = stopView.tone === 'success'
            ? colors.running
            : stopView.tone === 'muted'
              ? colors.textMuted
              : colors.failed;
          const stopBg = stopView.tone === 'muted'
            ? colors.subtleFill
            : `${stopAccent}${isDark ? '22' : '14'}`;
          const stopBorder = stopView.tone === 'muted'
            ? colors.border
            : `${stopAccent}${isDark ? '52' : '38'}`;

          return (
            <Pressable
              testID="chat-process-interrupt"
              accessibilityRole="button"
              accessibilityLabel={stopLabel}
              accessibilityHint={stopEnabled ? t('chat.interrupt.a11y') : t('chat.interrupt.idleHint')}
              disabled={!stopActionable}
              onPress={onInterrupt}
              hitSlop={{ top: 6, bottom: 6 }}
              style={({ pressed }) => [
                styles.stopChip,
                { backgroundColor: stopBg, borderColor: stopBorder },
                !stopActionable && !stopBusy && stopView.tone !== 'success' && { opacity: 0.5 },
                pressed && stopActionable && { opacity: 0.72 },
              ]}
            >
              {stopView.kind === 'spinner' ? (
                <ActivityIndicator size="small" color={stopAccent} style={{ transform: [{ scale: 0.68 }] }} />
              ) : stopView.kind === 'check' ? (
                <Ionicons name="checkmark" size={12} color={stopAccent} />
              ) : stopView.kind === 'retry' ? (
                <Ionicons name="refresh" size={11} color={stopAccent} />
              ) : (
                <Ionicons name="stop" size={10} color={stopAccent} />
              )}
              <Text style={[styles.stopChipText, { color: stopAccent }]} numberOfLines={1}>
                {stopLabel}
              </Text>
            </Pressable>
          );
        })() : null}
      </View>

      {isRunning && turn.slowStartHint ? (
        <Text style={styles.slowHint} testID="chat-process-slow-hint">
          这类 AI 启动较慢，通常 10–30 秒
        </Text>
      ) : null}

      {controlHint ? (
        <Text style={styles.controlHint} testID="chat-process-control-hint">
          {controlHint}
        </Text>
      ) : null}

      {/* 展开区：DeepSeek 风格左侧细竖线，层次安静清晰 */}
      {expanded && visibleSteps.length > 0 ? (
        <View style={styles.body} testID="chat-process-body">
          {hiddenCount > 0 ? (
            <Pressable
              testID="chat-process-show-earlier"
              accessibilityRole="button"
              onPress={() => setShowEarlier(true)}
              style={({ pressed }) => [styles.earlierBtn, pressed && { opacity: 0.7 }]}
            >
              <Text style={styles.earlierText}>{`查看更早的 ${hiddenCount} 个步骤`}</Text>
            </Pressable>
          ) : null}
          {visibleSteps.map(renderStep)}
        </View>
      ) : null}
    </View>
  );
}

const ChatProcessPanel = memo(ChatProcessPanelInner);
export default ChatProcessPanel;

const makeStyles = () => StyleSheet.create({
  wrap: {
    marginBottom: spacing.xs + 2,
    gap: 5,
    maxWidth: '100%',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  headerToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 2,
    maxWidth: '100%',
    flexShrink: 1,
  },
  pulseDot: {
    width: 7,
    height: 7,
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
  },
  summaryText: {
    fontSize: 12,
    lineHeight: 17,
    flexShrink: 1,
  },
  summaryRunning: {
    color: colors.textSecondary,
    fontWeight: '500',
  },
  summaryDone: {
    color: colors.textMuted,
    fontWeight: '400',
  },
  stopChip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: ds(4),
    height: ds(24),
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.subtleFill,
  },
  stopChipText: {
    color: colors.failed,
    fontSize: 11,
    fontWeight: weight.strong,
  },
  slowHint: {
    color: colors.textMuted,
    fontSize: 11,
    lineHeight: 16,
  },
  controlHint: {
    color: colors.textSecondary,
    fontSize: 11,
    lineHeight: 16,
  },
  missingRow: {
    marginBottom: 4,
    paddingVertical: 1,
  },
  missingText: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 17,
  },
  body: {
    borderLeftWidth: 2,
    borderLeftColor: colors.border,
    paddingLeft: spacing.md,
    paddingVertical: 2,
    gap: 6,
  },
  earlierBtn: {
    alignSelf: 'flex-start',
    paddingVertical: 1,
  },
  earlierText: {
    color: colors.textMuted,
    fontSize: 11,
    textDecorationLine: 'underline',
  },
  thinkingRow: {
    paddingVertical: 1,
  },
  thinkingText: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 18,
  },
  stageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  stageDot: {
    width: 5,
    height: 5,
    borderRadius: radius.pill,
  },
  stageDotRunning: {
    backgroundColor: colors.accent,
  },
  stageDotDone: {
    backgroundColor: colors.textMuted,
  },
  stageDotError: {
    backgroundColor: colors.failed,
  },
  stageText: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 17,
    flexShrink: 1,
  },
  toolBlock: {
    gap: 4,
  },
  toolRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 3,
    paddingHorizontal: 8,
    borderRadius: radius.item,
    backgroundColor: colors.subtleFill,
  },
  toolStatusSlot: {
    width: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolLabel: {
    color: colors.textSecondary,
    fontSize: 12,
    lineHeight: 17,
    flex: 1,
  },
  stepDuration: {
    color: colors.textMuted,
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  toolDetailBox: {
    marginLeft: 8,
    padding: spacing.sm,
    borderRadius: radius.item,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    gap: 6,
  },
  toolDetailSection: {
    gap: 2,
  },
  toolDetailHeading: {
    color: colors.textMuted,
    fontSize: 11,
    fontWeight: '600',
  },
  stdoutBlock: {
    gap: 4,
  },
  stdoutHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  stdoutLabel: {
    color: colors.textMuted,
    fontSize: 11,
    fontWeight: '500',
  },
  stdoutBox: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.item,
    backgroundColor: colors.subtleFill,
  },
  codeText: {
    color: colors.textSecondary,
    fontSize: 11,
    lineHeight: 16,
    fontFamily: 'monospace',
  },
  inlineLinkBtn: {
    paddingVertical: 1,
  },
  inlineLinkText: {
    color: colors.accent,
    fontSize: 11,
    fontWeight: '500',
  },
});

let styles = makeStyles();
onThemeChange(() => { styles = makeStyles(); });
