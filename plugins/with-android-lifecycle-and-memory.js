const {
  AndroidConfig,
  withAndroidManifest,
  withMainActivity,
  withMainApplication,
} = require('expo/config-plugins');

// Android lifecycle & Native Heap hygiene plugin (#5421):
// 1. Keep MainActivity alive across background/resume and foldable/Android 17
//    config deltas (density/fontScale/layoutDirection/locale/navigation/touchscreen/mcc/mnc/colorMode)
//    so Fabric Surface [1] is not torn down and rebuilt (`Running "main"`).
// 2. Keep root-back from finishing MainActivity when predictiveBackGestureEnabled=false
//    (`enableOnBackInvokedCallback="false"`), moving the task to back on all API levels.
// 3. Release Fresco's decoded/encoded Native Heap image caches on UI hide and OS memory
//    trim callbacks (`onTrimMemory` / `onLowMemory`).
//
// Preserves `android:screenOrientation` (never locks) and never sets `resizeableActivity=false`
// so `android-build.yml` APK manifest guards stay green.

const REQUIRED_CONFIG_CHANGES = [
  'keyboard',
  'keyboardHidden',
  'orientation',
  'screenSize',
  'screenLayout',
  'uiMode',
  'smallestScreenSize',
  'density',
  'fontScale',
  'layoutDirection',
  'locale',
  'navigation',
  'touchscreen',
  'mcc',
  'mnc',
  'colorMode',
];

function mergeConfigChanges(existing) {
  const parts = String(existing || '')
    .split('|')
    .map(s => s.trim())
    .filter(Boolean);
  for (const flag of REQUIRED_CONFIG_CHANGES) {
    if (!parts.includes(flag)) parts.push(flag);
  }
  return parts.join('|');
}

function findMainActivity(androidManifest) {
  try {
    return AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  } catch {
    const apps = androidManifest?.manifest?.application;
    const app = Array.isArray(apps) ? apps[0] : apps;
    const activities = Array.isArray(app?.activity) ? app.activity : [];
    return activities.find(a => a?.$?.['android:name'] === '.MainActivity') || activities[0] || null;
  }
}

function applyAndroidManifestLifecycle(androidManifest) {
  const activity = findMainActivity(androidManifest);
  if (!activity) return androidManifest;
  activity.$ = activity.$ || {};
  activity.$['android:launchMode'] = 'singleTask';
  activity.$['android:alwaysRetainTaskState'] = 'true';
  activity.$['android:configChanges'] = mergeConfigChanges(activity.$['android:configChanges']);
  return androidManifest;
}

const BACK_OVERRIDE_MARKER = 'Keep MainActivity + Fabric root surface alive when back exits the root screen';

function patchMainActivityBackBehavior(contents, language = 'kt') {
  if (language === 'java' || !contents || contents.includes(BACK_OVERRIDE_MARKER)) return contents;
  const header = /override fun invokeDefaultOnBackPressed\(\)\s*\{/.exec(contents);
  if (!header) return contents;
  const start = header.index;
  let depth = 0;
  let end = -1;
  for (let i = start + header[0].length - 1; i < contents.length; i++) {
    const ch = contents[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return contents;
  const replacement = [
    'override fun invokeDefaultOnBackPressed() {',
    `      // ${BACK_OVERRIDE_MARKER}`,
    '      // (predictiveBackGestureEnabled=false sets enableOnBackInvokedCallback=false, where',
    '      // super.invokeDefaultOnBackPressed() otherwise finishes MainActivity on Android 12+).',
    '      if (moveTaskToBack(false)) {',
    '          return',
    '      }',
    '      super.invokeDefaultOnBackPressed()',
    '  }',
  ].join('\n');
  return contents.slice(0, start) + replacement + contents.slice(end);
}

const MEMORY_TRIM_MARKER = 'private fun clearFrescoMemoryCaches()';

function ensureKotlinImports(contents, imports) {
  let out = contents;
  const missing = imports.filter(imp => !out.includes(`import ${imp}`));
  if (!missing.length) return out;
  const pkgMatch = out.match(/^package\s+[^\n]+\n/m);
  const block = missing.map(imp => `import ${imp}`).join('\n') + '\n';
  if (pkgMatch) {
    const at = pkgMatch.index + pkgMatch[0].length;
    return out.slice(0, at) + block + out.slice(at);
  }
  return block + out;
}

function patchMainApplicationMemoryTrim(contents, language = 'kt') {
  if (language === 'java' || !contents || contents.includes(MEMORY_TRIM_MARKER)) return contents;
  let out = ensureKotlinImports(contents, [
    'android.content.ComponentCallbacks2',
    'com.facebook.drawee.backends.pipeline.Fresco',
    'com.facebook.react.modules.fresco.FrescoModule',
  ]);
  const lastBrace = out.lastIndexOf('}');
  if (lastBrace < 0) return contents;
  const snippet = [
    '',
    '  @Suppress("DEPRECATION")',
    '  override fun onTrimMemory(level: Int) {',
    '    super.onTrimMemory(level)',
    '    if (',
    '      level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN ||',
    '      level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||',
    '      level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL',
    '    ) {',
    '      clearFrescoMemoryCaches()',
    '    }',
    '  }',
    '',
    '  override fun onLowMemory() {',
    '    super.onLowMemory()',
    '    clearFrescoMemoryCaches()',
    '  }',
    '',
    '  private fun clearFrescoMemoryCaches() {',
    '    try {',
    '      if (FrescoModule.hasBeenInitialized()) {',
    '        Fresco.getImagePipeline().clearMemoryCaches()',
    '      }',
    '    } catch (_: Throwable) {',
    '      // Best-effort Native Heap image cache trim; never crash on trim callbacks.',
    '    }',
    '  }',
    '',
  ].join('\n');
  return out.slice(0, lastBrace) + snippet + out.slice(lastBrace);
}

function withAndroidLifecycleAndMemory(config) {
  config = withAndroidManifest(config, mod => {
    mod.modResults = applyAndroidManifestLifecycle(mod.modResults);
    return mod;
  });
  config = withMainActivity(config, mod => {
    mod.modResults.contents = patchMainActivityBackBehavior(mod.modResults.contents, mod.modResults.language);
    return mod;
  });
  config = withMainApplication(config, mod => {
    mod.modResults.contents = patchMainApplicationMemoryTrim(mod.modResults.contents, mod.modResults.language);
    return mod;
  });
  return config;
}

module.exports = withAndroidLifecycleAndMemory;
module.exports.REQUIRED_CONFIG_CHANGES = REQUIRED_CONFIG_CHANGES;
module.exports.mergeConfigChanges = mergeConfigChanges;
module.exports.applyAndroidManifestLifecycle = applyAndroidManifestLifecycle;
module.exports.patchMainActivityBackBehavior = patchMainActivityBackBehavior;
module.exports.patchMainApplicationMemoryTrim = patchMainApplicationMemoryTrim;
