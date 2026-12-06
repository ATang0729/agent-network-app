// #5993 手机端两页视觉重做单测（聊天信息页 + Agent 首页「分组·部门」极简连续列表 + 开关对比度 ≥ 3:1）
// run: bun src/mobile-redesign-5993.test.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  chatInfoGroupTitleKey,
  chatInfoGroups,
  chatInfoRowVisual,
  resolveChatInfoStatusTone,
} from './chat-info-model';
import {
  PHONE_LIST_BOTTOM_BREATHING,
  deptCardIndent,
  isPhoneDeptCardMode,
  isPhoneGroupedListMode,
} from './agent-dept-card-model';
import { colors, setThemeMode } from './theme';

let pass = 0, total = 0;
const ck = (name: string, cond: boolean, extra = '') => {
  total++;
  if (cond) { pass++; console.log('✅', name); }
  else console.log('❌', name, extra);
};

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const r = toLinear(parseInt(clean.slice(0, 2), 16) / 255);
  const g = toLinear(parseInt(clean.slice(2, 4), 16) / 255);
  const b = toLinear(parseInt(clean.slice(4, 6), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

// ── 1. 聊天信息页纯模型与去重 ──
{
  const groups = chatInfoGroups({
    alias: '通信鸽',
    canOpenNode: true,
    pin: { value: true },
    mute: { value: false },
    fork: true,
    hasRulesTarget: true,
    skillsCapable: true,
    secretsCapable: false,
    department: { label: 'ANet / 客户端' },
    modelSummary: 'claude-sonnet-4',
  });
  ck('chatInfoGroups 将 modelSummary 仅透传给「模型与运行时」右侧摘要，Fork 行无多余右侧文案',
    groups.flat().find(r => r.key === 'section:model')?.detail === 'claude-sonnet-4'
    && groups.flat().find(r => r.key === 'fork')?.detail === undefined);
  ck('chatInfoGroupTitleKey 按组返回克制小号标题 i18n key（头像卡为 null）',
    chatInfoGroupTitleKey(groups[0]!) === null
    && chatInfoGroupTitleKey(groups[1]!) === 'chat.info.group.actions'
    && chatInfoGroupTitleKey(groups[2]!) === 'chat.info.group.preferences'
    && chatInfoGroupTitleKey(groups[3]!) === 'chat.info.group.node');
  ck('chatInfoRowVisual 为全部条目提供线性图标与淡彩语义',
    chatInfoRowVisual('search').icon === 'search-outline'
    && chatInfoRowVisual('fork').icon === 'git-branch-outline'
    && chatInfoRowVisual('pin').icon === 'pin-outline'
    && chatInfoRowVisual('section:model').icon === 'hardware-chip-outline'
    && chatInfoRowVisual('section:skills').icon === 'sparkles-outline');
  ck('resolveChatInfoStatusTone 正确区分在线/工作中/离线并兼容仅传 subtitle',
    resolveChatInfoStatusTone('idle', false) === 'online'
    && resolveChatInfoStatusTone('working', false) === 'working'
    && resolveChatInfoStatusTone('offline', false) === 'offline'
    && resolveChatInfoStatusTone('idle', true) === 'working'
    && resolveChatInfoStatusTone(null, false, '在线') === 'online'
    && resolveChatInfoStatusTone(null, false, '离线') === 'offline'
    && resolveChatInfoStatusTone(null, false, '') === null);
}

// ── 2. 手机端全分组视图（部门 / 名称前缀 / 在线态 / 运行时）连续列表模型 ──
{
  ck('isPhoneGroupedListMode 在手机非窄栏下对全部分组视图开启，桌面与窄栏零回归',
    isPhoneGroupedListMode({ compact: false, isNarrow: false, hasSections: true }) === true
    && isPhoneGroupedListMode({ compact: true, isNarrow: false, hasSections: true }) === false
    && isPhoneGroupedListMode({ compact: false, isNarrow: true, hasSections: true }) === false
    && isPhoneGroupedListMode({ compact: false, isNarrow: false, hasSections: false }) === false);
  ck('isPhoneDeptCardMode 保持向后兼容',
    isPhoneDeptCardMode({ compact: false, isNarrow: false, deptTreeView: true }) === true
    && isPhoneDeptCardMode({ compact: true, isNarrow: false, deptTreeView: true }) === false);
  ck('deptCardIndent 按层级递进且在 3 级封顶保护 375px 窄屏',
    deptCardIndent(0) === 0
    && deptCardIndent(1) === 16
    && deptCardIndent(2) === 32
    && deptCardIndent(5) === 48);
  ck('底部安全留白 ≥ 40dp 防 Tab 栏截断', PHONE_LIST_BOTTOM_BREATHING >= 40);
}

// ── 3. AppSwitch 关闭态轨道对比度守卫（相对卡片底面 ≥ 3.0:1）──
{
  setThemeMode('light');
  const lightRatio = contrastRatio(colors.switchTrackOff, colors.card);
  ck(`AppSwitch 浅色关闭态轨道相对白卡对比度 ≥ 3.0:1 (实测 ${lightRatio.toFixed(2)}:1)`,
    lightRatio >= 3.0, `${colors.switchTrackOff} on ${colors.card} = ${lightRatio.toFixed(2)}`);

  setThemeMode('dark');
  const darkRatio = contrastRatio(colors.switchTrackOff, colors.card);
  ck(`AppSwitch 深色关闭态轨道相对深卡对比度 ≥ 3.0:1 (实测 ${darkRatio.toFixed(2)}:1)`,
    darkRatio >= 3.0, `${colors.switchTrackOff} on ${colors.card} = ${darkRatio.toFixed(2)}`);
  setThemeMode('light');
}

// ── 4. 源码级守卫 ──
{
  const panel = readFileSync(join(import.meta.dir, 'ChatInfoPanel.tsx'), 'utf8');
  const chat = readFileSync(join(import.meta.dir, 'ChatScreen.tsx'), 'utf8');
  const agents = readFileSync(join(import.meta.dir, 'AgentsScreen.tsx'), 'utf8');
  const appSwitch = readFileSync(join(import.meta.dir, 'AppSwitch.tsx'), 'utf8');

  ck('ChatInfoPanel 使用 inset 圆角卡片 + 隐藏滚动条 + 无脏边头像 + 无 Fork 重复文案',
    panel.includes('borderRadius: radius.surface')
    && panel.includes('showsVerticalScrollIndicator={false}')
    && panel.includes('borderless')
    && panel.includes('testID="chat-info-status-dot"')
    && panel.includes('testID="chat-info-status-pill"')
    && !panel.includes('chat.info.forkHint'));

  ck('ChatScreen 聊天信息头像下方仅传运行时友好名，模型名只留模型行不重复',
    chat.includes('const chatInfoModelSummary = footerModel || null;')
    && chat.includes('const chatInfoProfileMeta = chatInfoRuntimeName || null;'));

  ck('AppSwitch 统一使用 colors.switchTrackOff',
    appSwitch.includes('colors.switchTrackOff'));

  ck('AgentsScreen 手机全分组模式为单块连续列表（去蓝条、去重复图标、支持折叠未读与语义计数、留底部留白）',
    agents.includes('const phoneDeptCards = isPhoneGroupedListMode({ compact, isNarrow, hasSections: shownSections.length > 0 });')
    && agents.includes('rowStyles.deptListShell')
    && agents.includes('agent-group-count-')
    && !agents.includes('agent-group-count-pill-')
    && !agents.includes('deptIconBadge')
    && !agents.includes('deptSubDot')
    && agents.includes('testID="agents-list-bottom-spacer"')
    && agents.includes('showsVerticalScrollIndicator={compact}'));
}

console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exit(1);
