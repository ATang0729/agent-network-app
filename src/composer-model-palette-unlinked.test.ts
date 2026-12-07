// ck-style（scripts/run-tests.mjs 执行）—— 2026-12-07 tang：旧版 dsh-anet 上报的会话没有 node_id，
// 聊天里点模型只弹「会话没有 node_id：拒绝用 alias 或其它节点代替」：既看不到模型，也不知道该怎么办。
// 守护两件事：
//   1) 换模型仍然拒绝（不能拿 alias / 别的节点兜底，会把 A 节点的模型写进 B 节点）；
//   2) 但「查看」不能失败 —— 面板给只读卡，显示会话上报的模型 + 原因，不查目录、不猜节点。
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

let passed = 0;
let total = 0;
const ck = (name: string, cond: boolean) => { total += 1; if (cond) passed += 1; else console.log(`❌ ${name}`); };

const palette = readFileSync(new URL('./ComposerModelPalette.tsx', import.meta.url), 'utf8');
const chat = readFileSync(new URL('./ChatScreen.tsx', import.meta.url), 'utf8');
const chatI18n = readFileSync(new URL('./i18n-chat.ts', import.meta.url), 'utf8');

// —— 只读卡：没有 node 时先画卡，不是先画「读目录」的转圈或红字。
const unlinkedCard = palette.indexOf('testID="model-palette-unlinked"');
const unlinked = palette.lastIndexOf('if (!node) {', unlinkedCard);
ck('palette has an explicit unlinked branch', unlinked > 0);
ck('unlinked branch is before the ACP branch', unlinked < palette.indexOf('if (acpRuntime) {'));
ck('unlinked branch is before the non-V2 read-only gate', unlinked < palette.indexOf('if (knownNonV2) {'));
ck('unlinked card is rendered as a sheet, not an error box', (() => {
  const body = palette.slice(unlinked, palette.indexOf('// admin 2026-11-13', unlinked));
  return body.includes('testID="composer-model-sheet"') && body.includes('testID="model-palette-unlinked-note"');
})());
ck('unlinked card shows the reported model', (() => {
  const body = palette.slice(unlinked, palette.indexOf('// admin 2026-11-13', unlinked));
  return body.includes('testID="model-palette-unlinked-model"') && body.includes('currentModel || t(');
})());
ck('unlinked card explains why in both languages', palette.includes("t('chat.modelPicker.nodeUnregistered')"));
ck('unlinked card does not invent a catalog', !(() => {
  const end = palette.indexOf('// admin 2026-11-13', unlinked);
  return /reportedCatalogWithVariants|peerCatalog|queueOpenCodeCatalog/.test(palette.slice(unlinked, end));
})());

// —— 换模型仍然拒绝：没有 node_id 不按 alias 找节点。
const guard = chat.indexOf('if (!wanted) {');
ck('chat still refuses to switch without node_id', guard > 0);
ck('chat never substitutes a node by alias here', !chat.slice(guard, guard + 400).includes('.find('));
ck('chat no longer shows the raw node_id refusal while viewing', !chat.includes("t('chat.forkNoNodeId')"));
ck('chat points the sheet at the readable reason', chat.includes("t('chat.modelPicker.nodeUnregistered')"));

// —— 文案：中英都要有，且说清「能看、不能切」。
{
  const m = chatI18n.match(/'chat\.modelPicker\.nodeUnregistered': \['([^']*)', '([^']*)'\]/);
  ck('copy exists for zh and en', !!m);
  ck('zh copy says it can be viewed but not switched', !!m && m[1].includes('只能查看') && m[1].includes('不能在聊天里切换'));
  ck('en copy says it can be viewed but not switched', !!m && /can see|cannot switch/.test(m[2]) && m[2].includes('cannot switch'));
  ck('copy names the cause without internal field names', !!m && m[1].includes('还没登记到 Hub') && m[2].includes('not registered with the Hub') && !/node_id|alias/.test(m[1] + m[2]));
}

console.log(`composer-model-palette-unlinked: ${passed}/${total}`);
if (passed !== total) process.exit(1);
