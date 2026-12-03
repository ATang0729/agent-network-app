// 聊天里的「密钥输入卡」（admin 2026-11-20 插队需求）。
//
// 只在 agent 举手（secret_request_ui）时出现，替代那条原始 tool-call 文本。
// 样式与交互抄 NodeSecretsSection 的「输入 key → 请求 → 等 revision → 轮询」，尺寸收成气泡大小。
//
// 值的边界（和节点密钥页同一条规矩）：
//   · 值只存在于这张卡片的输入框状态与 onSubmit 的参数里；
//   · 不写日志、不进消息正文、不进任何提示文案；保存后父级发的是「{KEY} 已保存。」；
//   · agent 从头到尾看不到值。
import type { ReactNode } from 'react';
import { useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';
import { Ionicons } from './icons';
import { Text, TextInput } from './ui-text';
import { colors, radius, spacing, type, weight } from './theme';
import type { SecretRequest } from './secret-request';
import { secretDisplayName } from './chat-secret-request';

export type SecretRequestPhase = 'idle' | 'saving' | 'saved' | 'error';

export interface SecretCardVaultOptions {
  /** ANet Hub 保险库中与 request.key 同名的 key（支持一键直接授权）。 */
  exactKey?: string | null;
  /** ANet Hub 保险库中语义相近的候选 key（支持别名映射一键授权）。 */
  suggestedKeys?: readonly string[];
  /** 可选：各保险库密钥的用途描述（仅元数据，绝不含明文）。 */
  vaultDescriptions?: Readonly<Record<string, string>>;
  onAuthorizeFromVault: (vaultKey: string) => void;
  /** 手动输入明文时，可选勾选「同时存入 ANet Hub 保险库」以便下次复用。 */
  saveToVaultChecked?: boolean;
  onToggleSaveToVault?: () => void;
}

const MONO = Platform.OS === 'ios'
  ? 'Menlo'
  : Platform.OS === 'web'
    ? 'ui-monospace, SFMono-Regular, Menlo, monospace'
    : 'monospace';

export default function SecretRequestCard({
  request, phase, error, onSave, savedFooter, vaultOptions, testID = 'secret-request-card', bare = false,
}: {
  request: SecretRequest;
  phase: SecretRequestPhase;
  error?: string;
  /** 只在用户点保存时调用；值作为参数传出，不落到卡片以外的地方。 */
  onSave: (value: string) => void;
  /** 保存完成后可选的底部操作区（例如 #5505 的「立即重启使其生效」按钮）。 */
  savedFooter?: ReactNode;
  /** 可选：ANet Hub 保险库一键授权与顺手入库入口（永不触碰明文）。 */
  vaultOptions?: SecretCardVaultOptions;
  testID?: string;
  /** 放在聊天回复气泡里时不再画自己的边框（气泡已经是框）。 */
  bare?: boolean;
}) {
  const [value, setValue] = useState('');
  const [shown, setShown] = useState(false);
  const [focused, setFocused] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  // AI 常把变量名也写进标题(「更新 GitHub 密钥 (GITHUB_TOKEN)」):去掉,变量名在顶部徽章单独显示一次。
  const title = secretDisplayName(request);
  const saved = phase === 'saved';
  const saving = phase === 'saving';
  const disabled = saved || saving || !value.trim();
  const hasExactVault = !!vaultOptions?.exactKey;
  const showManualInput = !hasExactVault || manualOpen;

  return (
    <View testID={testID} style={bare ? { minWidth: 280, maxWidth: 440, gap: 10 } : {
      maxWidth: 440,
      gap: 10,
      padding: 14,
      borderRadius: radius.surface,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.card,
    }}>
      {/* 顶部两层结构：等宽变量名徽章独立一行不截断，标题独占下方整行不再左右撞车 */}
      <View style={{ gap: 6 }}>
        <View style={{
          alignSelf: 'flex-start',
          flexDirection: 'row',
          alignItems: 'center',
          gap: 5,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: radius.item,
          backgroundColor: saved ? colors.subtleFill : colors.tonalBg,
        }}>
          <Ionicons
            name={saved ? 'checkmark-circle' : 'key-outline'}
            size={13}
            color={saved ? colors.running : colors.accent}
          />
          <Text
            testID={`${testID}-key`}
            selectable
            style={{
              color: saved ? colors.running : colors.accent,
              fontFamily: MONO,
              fontSize: 12,
              lineHeight: 16,
              fontWeight: weight.strong,
            }}
          >
            {request.key}
          </Text>
        </View>
        <Text style={{ color: colors.text, fontSize: 15, lineHeight: 21, fontWeight: weight.strong }}>
          {request.hint ? title : `需要你的${title}`}
        </Text>
      </View>

      {saved ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Ionicons name="checkmark-circle" size={15} color={colors.running} />
            <Text testID={`${testID}-saved`} style={{ color: colors.running, fontSize: type.small, fontWeight: weight.medium }}>
              {`${request.key} 已保存。`}
            </Text>
          </View>
          {savedFooter ?? null}
        </View>
      ) : (
        <>
          <Text style={{ color: colors.textSecondary, fontSize: type.small, lineHeight: 19 }}>
            {request.hint || '内容不会出现在聊天里，agent 也看不到。'}
          </Text>

          {hasExactVault ? (
            <View style={{ gap: 6 }}>
              <Pressable
                testID={`${testID}-vault-exact`}
                accessibilityRole="button"
                accessibilityLabel={`从 ANet Hub 保险库一键授权 ${request.key}`}
                disabled={saving}
                onPress={() => vaultOptions!.onAuthorizeFromVault(vaultOptions!.exactKey!)}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 7,
                  minHeight: 40,
                  paddingHorizontal: spacing.md,
                  paddingVertical: 9,
                  borderRadius: radius.control,
                  backgroundColor: colors.accent,
                  opacity: saving ? 0.6 : pressed ? 0.88 : 1,
                })}
              >
                {saving
                  ? <ActivityIndicator size="small" color={colors.onAccent} />
                  : (
                    <>
                      <Ionicons name="shield-checkmark-outline" size={16} color={colors.onAccent} />
                      <Text style={{ color: colors.onAccent, fontSize: type.body, fontWeight: weight.strong }}>
                        从保险库一键授权
                      </Text>
                    </>
                  )}
              </Pressable>
              {vaultOptions?.vaultDescriptions?.[vaultOptions.exactKey!] ? (
                <Text style={{ color: colors.textMuted, fontSize: 12, lineHeight: 17 }}>
                  {vaultOptions.vaultDescriptions[vaultOptions.exactKey!]}
                </Text>
              ) : null}
              <Pressable
                testID={`${testID}-manual-toggle`}
                accessibilityRole="button"
                accessibilityState={{ expanded: manualOpen }}
                disabled={saving}
                onPress={() => setManualOpen(v => !v)}
                style={({ pressed }) => ({
                  alignSelf: 'flex-start',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 3,
                  paddingVertical: 2,
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                <Text style={{ color: colors.textMuted, fontSize: 12.5 }}>
                  {manualOpen ? '收起手动粘贴' : '或手动粘贴新值'}
                </Text>
                <Ionicons name={manualOpen ? 'chevron-up' : 'chevron-down'} size={13} color={colors.textMuted} />
              </Pressable>
            </View>
          ) : null}

          {!hasExactVault && vaultOptions?.suggestedKeys && vaultOptions.suggestedKeys.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.textMuted, fontSize: 12 }}>
                保险库已有相近密钥，可直接授权映射为 {request.key}：
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {vaultOptions.suggestedKeys.map(vk => {
                  const desc = vaultOptions.vaultDescriptions?.[vk];
                  return (
                    <Pressable
                      key={vk}
                      testID={`${testID}-vault-suggest-${vk}`}
                      accessibilityRole="button"
                      accessibilityLabel={`使用保险库 ${vk} 授权 ${request.key}`}
                      disabled={saving}
                      onPress={() => vaultOptions.onAuthorizeFromVault(vk)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: radius.item,
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: colors.tonalBg,
                        opacity: saving ? 0.5 : pressed ? 0.8 : 1,
                        gap: 2,
                      })}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                        <Ionicons name="key-outline" size={12} color={colors.accent} />
                        <Text style={{ color: colors.accent, fontFamily: MONO, fontSize: 12, fontWeight: weight.strong }}>
                          {vk}
                        </Text>
                      </View>
                      {desc ? (
                        <Text style={{ color: colors.textMuted, fontSize: 11 }} numberOfLines={1}>
                          {desc}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {showManualInput ? (
            <View style={{ gap: 8 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <View style={{
                  flex: 1,
                  flexDirection: 'row',
                  alignItems: 'center',
                  minHeight: 38,
                  paddingLeft: 12,
                  paddingRight: 6,
                  borderRadius: radius.control,
                  borderWidth: 1,
                  borderColor: focused ? colors.accent : colors.border,
                  backgroundColor: colors.inputBg,
                }}>
                  <TextInput
                    testID={`${testID}-input`}
                    value={value}
                    onChangeText={setValue}
                    onFocus={() => setFocused(true)}
                    onBlur={() => setFocused(false)}
                    placeholder={`粘贴 ${request.key}`}
                    placeholderTextColor={colors.textMuted}
                    secureTextEntry={!shown}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!saving}
                    onSubmitEditing={() => { if (!disabled) onSave(value); }}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      paddingVertical: 7,
                      color: colors.text,
                      fontSize: 13.5,
                      outlineStyle: 'none',
                    } as object}
                  />
                  <Pressable
                    testID={`${testID}-reveal`}
                    accessibilityRole="button"
                    accessibilityLabel={shown ? '隐藏' : '显示'}
                    hitSlop={6}
                    onPress={() => setShown(s => !s)}
                    style={({ pressed }) => ({
                      padding: 5,
                      borderRadius: radius.item,
                      opacity: pressed ? 0.6 : 1,
                    })}
                  >
                    <Ionicons name={shown ? 'eye-off-outline' : 'eye-outline'} size={16} color={colors.textMuted} />
                  </Pressable>
                </View>
                <Pressable
                  testID={`${testID}-submit`}
                  accessibilityRole="button"
                  accessibilityLabel={`保存 ${request.key}`}
                  disabled={disabled}
                  onPress={() => onSave(value)}
                  style={({ pressed }) => ({
                    minHeight: 38,
                    paddingHorizontal: 16,
                    borderRadius: radius.control,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: disabled && !saving ? colors.subtleFill : colors.accent,
                    opacity: saving ? 0.65 : pressed && !disabled ? 0.88 : 1,
                  })}
                >
                  {saving
                    ? <ActivityIndicator size="small" color={colors.onAccent} />
                    : (
                      <Text style={{
                        color: disabled ? colors.textMuted : colors.onAccent,
                        fontSize: type.small,
                        fontWeight: weight.strong,
                      }}>
                        {saved ? '已保存' : '保存'}
                      </Text>
                    )}
                </Pressable>
              </View>
              {vaultOptions?.onToggleSaveToVault && !hasExactVault ? (
                <Pressable
                  testID={`${testID}-save-to-vault`}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: !!vaultOptions.saveToVaultChecked }}
                  disabled={saving}
                  onPress={vaultOptions.onToggleSaveToVault}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 6, opacity: saving ? 0.5 : 1 }}
                >
                  <Ionicons
                    name={vaultOptions.saveToVaultChecked ? 'checkbox' : 'square-outline'}
                    size={15}
                    color={vaultOptions.saveToVaultChecked ? colors.accent : colors.textMuted}
                  />
                  <Text style={{ color: colors.textSecondary, fontSize: 12.5 }}>
                    同时存入 ANet Hub 保险库（方便以后一键授权）
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {phase === 'error' && error ? (
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 5 }}>
              <Ionicons name="alert-circle-outline" size={14} color={colors.failed} style={{ marginTop: 2 }} />
              <Text testID={`${testID}-error`} style={{ flex: 1, color: colors.failed, fontSize: 12.5, lineHeight: 18 }}>
                {error}
              </Text>
            </View>
          ) : null}

          {request.hint ? (
            <View style={{
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: 5,
              paddingTop: 8,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: colors.border,
            }}>
              <Ionicons name="lock-closed-outline" size={12} color={colors.textMuted} style={{ marginTop: 2 }} />
              <Text style={{ flex: 1, color: colors.textMuted, fontSize: 12, lineHeight: 17 }}>
                安全保存，AI 看不到内容；下次启动后作为环境变量生效。
              </Text>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}
