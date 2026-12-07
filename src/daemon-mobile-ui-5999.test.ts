// #5999 — ANet 手机端 Daemon / 宿主机设置页 UI 与信息架构重做单测
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setLanguagePreference, t } from './i18n';
import './i18n-daemon';
import {
  daemonHeaderShowsDesktopActions,
  daemonMobileSectionScopeKey,
  daemonMobileSectionTitleKey,
  daemonMobileSummaryMeta,
  daemonMgmtLayout,
} from './daemon-management';

let passed = 0;
let total = 0;
const ck = (name: string, cond: boolean, detail?: unknown) => {
  total++;
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    console.error(`  ✗ ${name}`, detail ?? '');
  }
};

console.log('daemon-mobile-ui-5999 (#5999 手机端 Daemon / 宿主机设置页重做)');

// 1. 顶栏动作严格按端分离：桌面分栏保留原动作，手机窄屏禁止横排溢出长胶囊
ck('仅桌面 split 布局在顶栏展示长文字动作，手机 stack 布局隐藏以避免截断',
  daemonHeaderShowsDesktopActions('split') === true
  && daemonHeaderShowsDesktopActions('stack') === false
  && daemonHeaderShowsDesktopActions(daemonMgmtLayout(390)) === false
  && daemonHeaderShowsDesktopActions(daemonMgmtLayout(1440)) === true);

// 2. 顶部机器状态总览摘要元数据拼接（无数据时不虚构，有数据时紧凑点分）
setLanguagePreference('zh');
ck('顶部总览摘要准确拼接主机名、版本与节点数', (() => {
  const full = daemonMobileSummaryMeta({ hostname: 'prod-hk-01', version: '2.5.0', managedCount: 42 });
  const minimal = daemonMobileSummaryMeta({ hostname: '  ', version: null, managedCount: 0 });
  const prefixed = daemonMobileSummaryMeta({ hostname: 'mac-mini', version: 'v2.6.1', managedCount: 3 });
  return full.join(' · ') === 'prod-hk-01 · v2.5.0 · 42 个节点'
    && minimal.join(' · ') === '0 个节点'
    && prefixed.join(' · ') === 'mac-mini · v2.6.1 · 3 个节点';
})());

// 3. 手机端分组与条目全部使用自然中文人话（零「Daemon 节点设置 / 虚拟机域设置 / Daemon 域集成」与重复「设置」）
ck('手机端中文文案使用自然人话且分组标题互不重复', (() => {
  const groups = [
    t('daemon.mobile.groupRuntime'),
    t('daemon.mobile.groupConfig'),
    t('daemon.mobile.groupIntegrations'),
  ];
  const uniqueGroups = new Set(groups);
  const mobileStrings = [
    ...groups,
    t('daemon.mobile.overviewTitle'),
    t('daemon.mobile.managedNodes'),
    t('daemon.mobile.nodeSettings'),
    t('daemon.mobile.hostSettings'),
    t('daemon.mobile.tab.skills'),
    t('daemon.mobile.tab.tokens'),
    t('daemon.mobile.tab.provider'),
    t('daemon.mobile.tab.runtime'),
  ];
  const noJargon = mobileStrings.every(s => !s.includes('Daemon 节点设置') && !s.includes('虚拟机域') && !s.includes('Daemon 域集成'));
  const noBareSettingsTitle = groups.every(g => g !== '设置');
  return uniqueGroups.size === 3 && noJargon && noBareSettingsTitle;
})());

// 4. 二级页标题与作用范围映射完整（含中英文）
ck('每个手机端二级页均有清晰标题与作用范围说明', (() => {
  const sections = ['overview', 'nodes', 'skills', 'tokens', 'provider', 'runtime'] as const;
  return sections.every(s => {
    const title = t(daemonMobileSectionTitleKey(s));
    const scope = t(daemonMobileSectionScopeKey(s));
    return title.length > 0 && scope.length > 0 && !title.startsWith('daemon.') && !scope.startsWith('daemon.');
  });
})());

setLanguagePreference('en');
ck('英文手机端文案完整无缺漏 key', (() => {
  const keys = [
    'daemon.mobile.groupRuntime',
    'daemon.mobile.groupConfig',
    'daemon.mobile.groupIntegrations',
    'daemon.mobile.nodeSettings',
    'daemon.mobile.hostSettings',
    'daemon.mobile.tab.skills',
    'daemon.mobile.tab.tokens',
    'daemon.mobile.tab.provider',
    'daemon.mobile.tab.runtime',
  ];
  return keys.every(k => {
    const val = t(k);
    return val.length > 0 && val !== k;
  });
})());
setLanguagePreference('system');

// 5. 源码结构守卫：手机端采用 Inset Grouped 白卡片、干净顶栏，桌面端保留分栏与全套动作
{
  const root = join(import.meta.dir, '..');
  const screen = readFileSync(join(root, 'src/DaemonManagementScreen.tsx'), 'utf8');

  ck('DaemonManagementScreen 按 daemonHeaderShowsDesktopActions 区分桌面与手机顶栏',
    screen.includes('daemonHeaderShowsDesktopActions(layout)'));

  ck('手机端采用 groupedBg + SettingsGroup + SettingsRow 分组卡片与顶部状态总览卡',
    screen.includes('colors.groupedBg')
    && screen.includes('testID="daemon-mobile-menu"')
    && screen.includes('testID="daemon-mobile-summary-card"')
    && screen.includes("t('daemon.mobile.groupRuntime')")
    && screen.includes("t('daemon.mobile.groupConfig')")
    && screen.includes("t('daemon.mobile.groupIntegrations')"));

  ck('手机端二级页由顶栏单返回键回目录（消除双顶栏），并显示机器名与作用范围副标题',
    screen.includes('testID="daemon-section-menu-back"')
    && screen.includes('daemonMobileSectionTitleKey(')
    && screen.includes('daemonMobileSectionScopeKey('));
}

console.log(`${passed}/${total} passed`);
process.exit(passed === total ? 0 : 1);
