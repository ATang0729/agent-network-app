// #5924 项 1(admin 2026-12-01「手机端没有看到密钥的设置」):手机 / 平板「服务器 → 操作」进密钥授权、密钥库,并能一层层返回。
import { readFileSync } from 'node:fs';
import { navActiveKey, navChromeFor, serverLeafBackTarget } from './nav-chrome';

let p = 0, t = 0;
const ck = (n: string, c: boolean) => { t++; if (c) { p++; console.log(`PASS: ${n}`); } else console.log(`FAIL: ${n}`); };
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');

for (const s of ['hubEnv', 'hubTokens']) {
  ck(`phone: ${s} is a leaf`, navChromeFor('phone', s) === 'none');
  ck(`two-pane: ${s} keeps the rail, 服务器 lit`, navChromeFor('twoPane', s) === 'rail' && navActiveKey(s) === 'server');
}
for (const s of ['hubEnv', 'hubTokens', 'hubProviders', 'logs', 'serverDaemon']) ck(`back from ${s} → server`, serverLeafBackTarget({ name: s }) === 'server');
ck('back from 密钥库 opened inside 密钥授权 → 密钥授权', serverLeafBackTarget({ name: 'hubTokens', back: 'hubEnv' }) === 'hubEnv');
for (const s of ['server', 'agents', 'chat', 'settings', 'wizard']) ck(`${s} is not a server leaf`, serverLeafBackTarget({ name: s }) === null);

const app = read('../App.tsx');
const start = app.indexOf('testID="nav-shell"'), end = app.indexOf('function DesktopWorkspace(');
const shell = app.slice(start, end), desk = app.slice(end);
ck('collection: both shells found', start > 0 && end > start && desk.length > 1000);
const server = shell.match(/<ServerScreen\b[\s\S]*?\/>/)?.[0] ?? '';
ck('server page opens both pages', server.includes("onOpenSecrets={() => setScreen({ name: 'hubEnv' })}") && server.includes("onOpenTokens={() => setScreen({ name: 'hubTokens' })}"));
const env = shell.match(/<HubSecretsPane\b.*\/>/)?.[0] ?? '', vault = shell.match(/<HubTokenManagementScreen\b.*\/>/)?.[0] ?? '';
ck('密钥授权: back → server; 添加密钥 remembers where it came from', env.includes("onBack={() => setScreen({ name: 'server' })}") && env.includes("setScreen({ name: 'hubTokens', back: 'hubEnv' })"));
ck('密钥库: back → where it was opened from', vault.includes("onBack={() => setScreen({ name: screen.back ?? 'server' } as Screen)}"));
const sysBack = app.slice(app.indexOf("addEventListener('hardwareBackPress'"), app.indexOf('return () => sub.remove();'));
ck('system back uses the same rule', /const serverBack = serverLeafBackTarget\(screen\);\s*if \(serverBack\) \{\s*setScreen\(\{ name: serverBack \} as Screen\);\s*return true;/.test(sysBack));
ck('desktop: neither page gets a back arrow or the server tiles', !/<HubSecretsPane\b[^>]*onBack/.test(desk) && !/<HubTokenManagementScreen\b[^>]*onBack/.test(desk) && !/onOpenSecrets=/.test(desk));
for (const f of ['./HubSecretsPane.tsx', './HubTokenManagementScreen.tsx']) {
  const s = read(f);
  ck(`${f}: back arrow only with onBack; taps work with the keyboard open`, /\{onBack \? <Pressable testID=\{PANE_BACK_TEST_ID\}/.test(s) && s.includes('keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets'));
}
const screen = read('./ServerScreen.tsx');
ck('tiles wired', screen.includes('onPress: onOpenSecrets') && screen.includes('onPress: onOpenTokens'));

console.log(`${p}/${t} passed`);
process.exit(p === t ? 0 : 1);
