// 节点详情页头运行时 LOGO 替换：支持 Antigravity / Claude / Codex / OpenCode / Grok，未知运行时回退纯文本
import { readFileSync } from 'node:fs';
import {
  resolveRuntimeBrand,
  runtimeBrandMeta,
  runtimeBrandTooltip,
  type RuntimeBrand,
} from './runtime-brand';
import { headerChipItems, headerChips } from './node-page-model';

let passed = 0;
let total = 0;
function ck(name: string, ok: boolean, detail?: string) {
  total++;
  if (ok) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ''}`);
  }
}

// 1. All 5 known runtime families resolve cleanly
ck('antigravity family resolves to antigravity',
  resolveRuntimeBrand('antigravity-acp') === 'antigravity'
  && resolveRuntimeBrand('antigravity-sdk') === 'antigravity'
  && resolveRuntimeBrand('antigravity') === 'antigravity'
  && resolveRuntimeBrand('agy') === 'antigravity'
  && resolveRuntimeBrand('agy-acp') === 'antigravity');

ck('claude family resolves to claude',
  resolveRuntimeBrand('claude-code-cli') === 'claude'
  && resolveRuntimeBrand('claude-acp') === 'claude'
  && resolveRuntimeBrand('claude') === 'claude');

ck('codex family resolves to codex',
  resolveRuntimeBrand('codex-app-server') === 'codex'
  && resolveRuntimeBrand('codex-sdk') === 'codex'
  && resolveRuntimeBrand('codex') === 'codex');

ck('opencode family (including v2 label) resolves to opencode',
  resolveRuntimeBrand('opencode-cli') === 'opencode'
  && resolveRuntimeBrand('opencode-sdk') === 'opencode'
  && resolveRuntimeBrand('opencode-sdk · v2') === 'opencode');

ck('grok family resolves to grok',
  resolveRuntimeBrand('grok-build-acp') === 'grok'
  && resolveRuntimeBrand('grok-build-cli') === 'grok'
  && resolveRuntimeBrand('grok') === 'grok');

ck('unknown / empty runtime falls back to null (text chip)',
  resolveRuntimeBrand('custom-runner-v1') === null
  && resolveRuntimeBrand('') === null
  && resolveRuntimeBrand(null) === null
  && resolveRuntimeBrand(undefined) === null);

// 2. Every brand has complete light/dark metadata and tooltip
const brands: RuntimeBrand[] = ['antigravity', 'claude', 'codex', 'opencode', 'grok'];
ck('all 5 brands have non-empty label and light/dark hex colors',
  brands.every(b => {
    const m = runtimeBrandMeta(b);
    return m.brand === b && m.label.length > 0 && /^#[0-9a-fA-F]{6}$/.test(m.colorLight) && /^#[0-9a-fA-F]{6}$/.test(m.colorDark);
  }));

ck('tooltip preserves full raw runtime alongside friendly brand name',
  runtimeBrandTooltip('antigravity-acp') === 'Antigravity (antigravity-acp)'
  && runtimeBrandTooltip('Antigravity') === 'Antigravity'
  && runtimeBrandTooltip('custom-runner') === 'custom-runner');

// 3. headerChipItems keeps structured kinds while headerChips stays backward-compatible
{
  const facts = [
    { label: 'Runtime', value: 'antigravity-acp' },
    { label: '模型', value: 'gemini-4-neon-high' },
    { label: '版本', value: '2.5.0-preview.239' },
    { label: 'Hostname', value: 'iZrj93pr2rcf5r2y9uo1oyZ' },
  ];
  const items = headerChipItems(facts);
  ck('headerChipItems emits typed engine/model/version/host chips',
    items.length === 4
    && items[0].kind === 'engine' && items[0].value === 'antigravity-acp'
    && items[1].kind === 'model' && items[1].value === 'gemini-4-neon-high'
    && items[2].kind === 'version' && items[2].value === 'v2.5.0-preview.239'
    && items[3].kind === 'host' && items[3].value === 'iZrj93pr2rcf5r2y9uo1oyZ');
  ck('headerChips keeps exact string array contract',
    JSON.stringify(headerChips(facts)) === JSON.stringify(['antigravity-acp', 'gemini-4-neon-high', 'v2.5.0-preview.239', 'iZrj93pr2rcf5r2y9uo1oyZ']));
}

// 4. Wiring guards
{
  const detail = readFileSync(new URL('./NodeDetailScreen.tsx', import.meta.url), 'utf8');
  const logo = readFileSync(new URL('./RuntimeLogo.tsx', import.meta.url), 'utf8');
  ck('NodeDetailScreen renders RuntimeLogo for known runtime chips with text fallback',
    detail.includes('headerChipItems(facts)')
    && detail.includes('resolveRuntimeBrand(')
    && detail.includes('<RuntimeLogo')
    && detail.includes('node-detail-runtime-logo-'));
  ck('RuntimeLogo renders SVG geometry for all 5 brands via react-native-svg',
    logo.includes("from 'react-native-svg'")
    && logo.includes("case 'antigravity'")
    && logo.includes("case 'claude'")
    && logo.includes("case 'codex'")
    && logo.includes("case 'opencode'")
    && logo.includes("case 'grok'"));
}

console.log(`\n${passed}/${total} passed`);
if (passed !== total) process.exit(1);
