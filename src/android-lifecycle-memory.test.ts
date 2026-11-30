// @ts-nocheck -- repository test scripts run directly under Bun.
// #5421: Android background/resume Surface lifecycle + cross-6-tab Native/JS memory hygiene.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  clearWarmResumeState,
  getSharedTaskTimeResolver,
  isResumableScreenName,
  recallLiveSessions,
  recallWarmAgentPane,
  recallWarmScreen,
  rememberLiveSessions,
  rememberWarmAgentPane,
  rememberWarmScreen,
  shouldApplyDiskSessionsCache,
  __warmResumeStats,
} from './warm-resume-state';
import {
  __conditionalReadsChars,
  __conditionalReadsSize,
  clearConditionalReads,
  readConditionalText,
  trimConditionalReads,
} from './conditional-get';
import { createConversationStore } from './conversation-store';
import { __setPinyinProvider, pinyinMatch } from './lib/pinyin';

const require = createRequire(import.meta.url);
const plugin = require('../plugins/with-android-lifecycle-and-memory');

let p = 0, t = 0;
const ck = (name: string, cond: boolean, detail?: unknown) => {
  t++;
  if (cond) { p++; console.log('✅', name); }
  else console.log('❌', name, detail === undefined ? '' : JSON.stringify(detail));
};

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

// ── 1. Expo config plugin registration & pure Android transforms ──────────────────────────
const appJson = JSON.parse(read('../app.json'));
const plugins: unknown[] = appJson?.expo?.plugins ?? [];
ck('app.json keeps with-user-hub-transport first', plugins[0] === './plugins/with-user-hub-transport');
ck('app.json registers with-android-lifecycle-and-memory plugin', plugins.includes('./plugins/with-android-lifecycle-and-memory'));

const sampleManifest = {
  manifest: {
    application: [{
      activity: [{
        $: {
          'android:name': '.MainActivity',
          'android:configChanges': 'keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode|smallestScreenSize',
          'android:launchMode': 'singleTask',
          'android:screenOrientation': 'unspecified',
        },
        'intent-filter': [{
          action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
          category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
        }],
      }],
    }],
  },
};
const patchedManifest = plugin.applyAndroidManifestLifecycle(structuredClone(sampleManifest));
const actAttrs = patchedManifest.manifest.application[0].activity[0].$;
const cfgFlags = String(actAttrs['android:configChanges']).split('|');
ck('manifest sets launchMode=singleTask and alwaysRetainTaskState=true',
  actAttrs['android:launchMode'] === 'singleTask' && actAttrs['android:alwaysRetainTaskState'] === 'true');
ck('manifest adds all required foldable/Android-17 configChanges without duplicates',
  plugin.REQUIRED_CONFIG_CHANGES.every((flag: string) => cfgFlags.includes(flag))
  && new Set(cfgFlags).size === cfgFlags.length);
ck('manifest preserves unspecified screenOrientation and never sets resizeableActivity=false',
  actAttrs['android:screenOrientation'] === 'unspecified' && actAttrs['android:resizeableActivity'] !== 'false');

const sampleMainActivity = `package com.anonymous.agentnetworkapp
class MainActivity : ReactActivity() {
  override fun invokeDefaultOnBackPressed() {
      if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
          if (!moveTaskToBack(false)) {
              super.invokeDefaultOnBackPressed()
          }
          return
      }
      super.invokeDefaultOnBackPressed()
  }
}
`;
const patchedActivity = plugin.patchMainActivityBackBehavior(sampleMainActivity, 'kt');
ck('MainActivity moves task to back on all API levels with balanced braces',
  patchedActivity.includes('if (moveTaskToBack(false))')
  && !patchedActivity.includes('Build.VERSION.SDK_INT <= Build.VERSION_CODES.R')
  && (patchedActivity.match(/\{/g) || []).length === (patchedActivity.match(/\}/g) || []).length);
ck('MainActivity patch is idempotent', plugin.patchMainActivityBackBehavior(patchedActivity, 'kt') === patchedActivity);

const sampleMainApp = `package com.anonymous.agentnetworkapp

import android.app.Application
import android.content.res.Configuration

class MainApplication : Application(), ReactApplication {
  override fun onCreate() {
    super.onCreate()
  }
}
`;
const patchedApp = plugin.patchMainApplicationMemoryTrim(sampleMainApp, 'kt');
ck('MainApplication imports Fresco + ComponentCallbacks2 and trims Fresco memory caches on trim/low-memory',
  patchedApp.includes('import android.content.ComponentCallbacks2')
  && patchedApp.includes('import com.facebook.drawee.backends.pipeline.Fresco')
  && patchedApp.includes('import com.facebook.react.modules.fresco.FrescoModule')
  && patchedApp.includes('override fun onTrimMemory(level: Int)')
  && patchedApp.includes('override fun onLowMemory()')
  && patchedApp.includes('FrescoModule.hasBeenInitialized()')
  && patchedApp.includes('Fresco.getImagePipeline().clearMemoryCaches()')
  && (patchedApp.match(/\{/g) || []).length === (patchedApp.match(/\}/g) || []).length);
ck('MainApplication patch is idempotent', plugin.patchMainApplicationMemoryTrim(patchedApp, 'kt') === patchedApp);

// ── 2. Warm-resume continuity & stale sessions disk-cache guard ───────────────────────────
clearWarmResumeState();
const scopeA = 'p1|https://hub.example|net-1';
const scopeB = 'p2|https://hub.example|net-2';
rememberWarmScreen(scopeA, { name: 'chat', alias: '通信鸽' });
ck('warm screen recalls open chat for matching account+hub+network',
  recallWarmScreen<{ name: string; alias?: string }>(scopeA)?.alias === '通信鸽');
ck('warm screen never leaks across accounts/networks', recallWarmScreen(scopeB) === null);
rememberWarmScreen(scopeA, { name: 'login' });
ck('non-resumable screen (login) never overwrites remembered warm screen',
  !isResumableScreenName('login') && recallWarmScreen<{ name: string; alias?: string }>(scopeA)?.alias === '通信鸽');

rememberWarmAgentPane({ scope: scopeA, screen: { name: 'chat', alias: '通信鸽' }, stale: null });
ck('warm agent pane memory recalls for matching scope only',
  recallWarmAgentPane(scopeA)?.screen?.name === 'chat' && recallWarmAgentPane(scopeB) === null);

ck('cold start allows disk sessions cache before live fetch', shouldApplyDiskSessionsCache(0, scopeA) === true);
rememberLiveSessions(scopeA, [{ alias: '通信鸽', status: 'idle' }]);
ck('after live sessions arrive, disk cache is blocked so old timestamps never roll back',
  shouldApplyDiskSessionsCache(0, scopeA) === false
  && recallLiveSessions<{ alias: string }>(scopeA)?.[0]?.alias === '通信鸽');
rememberLiveSessions(scopeB, [{ alias: 'B', status: 'idle' }]);
rememberLiveSessions('p3|https://hub.example|net-3', [{ alias: 'C', status: 'idle' }]);
ck('live sessions memory cache is bounded (LRU max 2 scopes)',
  __warmResumeStats().liveScopes === 2 && recallLiveSessions(scopeA) === null);

const r1 = getSharedTaskTimeResolver('hub|t|n1', async () => []);
const r2 = getSharedTaskTimeResolver('hub|t|n1', async () => []);
const r3 = getSharedTaskTimeResolver('hub|t|n2', async () => []);
const r4 = getSharedTaskTimeResolver('hub|t|n3', async () => []);
ck('shared TaskTimeResolver reuses instance per scope and bounds total scopes to 2',
  r1 === r2 && r1 !== r3 && r3 !== r4 && __warmResumeStats().taskTimeScopes === 2);

clearWarmResumeState();
ck('clearWarmResumeState wipes all warm screen, pane, live sessions, and task-time entries',
  recallWarmScreen(scopeA) === null && __warmResumeStats().liveScopes === 0 && __warmResumeStats().taskTimeScopes === 0 && !__warmResumeStats().hasScreen);

// ── 3. Bounded JS caches & background trim ────────────────────────────────────────────────
clearConditionalReads();
const cfg = { serverUrl: 'http://hub.invalid', token: 'tok', profileId: 'p1' };
const fakeRes = (body: string, etag: string) => ({
  status: 200,
  ok: true,
  headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? etag : null) },
  text: async () => body,
});
for (let i = 0; i < 6; i++) {
  await readConditionalText(cfg, `/api/status?n=${i}`, fakeRes('x'.repeat(100), `"e${i}"`));
}
ck('conditional-get tracks entry count and char budget', __conditionalReadsSize() === 6 && __conditionalReadsChars() === 600);
trimConditionalReads(2);
ck('trimConditionalReads retains only the newest N entries and updates char total',
  __conditionalReadsSize() === 2 && __conditionalReadsChars() === 200);
await readConditionalText(cfg, '/api/huge', fakeRes('y'.repeat(5 * 1024 * 1024), '"huge"'));
ck('conditional-get refuses to retain single bodies larger than budget', __conditionalReadsSize() === 2);
clearConditionalReads();

const convStore = createConversationStore<string>(10);
for (let i = 0; i < 8; i++) convStore.put(`k${i}`, [`m${i}`]);
convStore.trim(3);
ck('conversation-store trim keeps only the 3 most recent conversations',
  convStore.size() === 3 && convStore.peek('k0') === null && convStore.peek('k7')?.messages[0] === 'm7');

let pinyinCalls = 0;
__setPinyinProvider((text) => { pinyinCalls++; return [text.toLowerCase(), text.slice(0, 1).toLowerCase()]; });
for (let i = 0; i < 2050; i++) pinyinMatch(`测试节点${i}`, 'zz');
const callsBeforeRequery = pinyinCalls;
pinyinMatch('测试节点0', 'zz');
ck('pinyin cache evicts oldest entries past cap (2000) instead of growing unbounded',
  pinyinCalls === callsBeforeRequery + 1);
__setPinyinProvider(null);

// ── 4. Source wiring guards (SVG cadence, Android resizeMethod, virtualization, trim) ────
const liveOrg = read('./LiveOrgMapNative.tsx');
ck('LiveOrgMapNative drops 60Hz Animated.loop addListener and uses foreground-gated low-freq breath + memoized SVG layers',
  !liveOrg.includes('Animated.loop')
  && !liveOrg.includes('phase.addListener')
  && liveOrg.includes('BREATH_TICK_MS')
  && liveOrg.includes('AppState.addEventListener')
  && liveOrg.includes('staticClustersAndDots'));

for (const file of ['./AliasAvatar.tsx', './HumanAvatar.tsx', './UserAvatarImage.tsx', './AuthedThumb.tsx', './MobileWindowGlow.tsx']) {
  ck(`${file} enables Android resizeMethod="resize" downsampling`, read(file).includes("Platform.OS === 'android' ? 'resize'"));
}

const sched = read('./ScheduledTasksScreen.tsx');
ck('ScheduledTasksScreen virtualizes hub schedule list with FlatList',
  sched.includes('<FlatList') && sched.includes('keyExtractor={row => row.schedule_id}') && sched.includes('windowSize={Platform.OS === \'android\' ? 5 : 9}'));

const reqBoard = read('./RequirementBoard.tsx');
ck('RequirementBoard virtualizes Kanban columns with FlatList on Android',
  reqBoard.includes("Platform.OS === 'android' ? (") && reqBoard.includes('<FlatList') && reqBoard.includes('nestedScrollEnabled'));

const dmChat = read('./DmChatScreen.tsx');
ck('DmChatScreen configures bounded FlatList virtualization window',
  dmChat.includes('initialNumToRender={12}') && dmChat.includes('windowSize={7}'));

const agents = read('./AgentsScreen.tsx');
ck('AgentsScreen uses warm live sessions, shared TaskTimeResolver, and tightened Android windowSize',
  agents.includes('recallLiveSessions<Session>(queryScope)')
  && agents.includes('shouldApplyDiskSessionsCache')
  && agents.includes('getSharedTaskTimeResolver')
  && agents.includes("windowSize={Platform.OS === 'android' ? 5 : 9}"));

const appTsx = read('../App.tsx');
ck('App.tsx wires warm-resume restore, account-switch cleanup, and mobile background cache trim',
  appTsx.includes('recallWarmScreen<Screen>')
  && appTsx.includes('rememberWarmScreen(paneScope, screen)')
  && appTsx.includes('clearWarmResumeState()')
  && appTsx.includes('clearSwrMemoryCaches()')
  && appTsx.includes('trimConditionalReads(4)')
  && appTsx.includes('trimSwrMemoryCaches()')
  && appTsx.includes('trimChatConversationCache(6)'));

const swr = read('./swr-cache.ts');
ck('swr-cache uses compact fingerprint for board dedupe and caps orgMemory',
  swr.includes('bodyFingerprint(')
  && swr.includes('MAX_ORG_MEMORY')
  && swr.includes('export function trimSwrMemoryCaches'));

console.log(`\n${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
