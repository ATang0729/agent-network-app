import { readFileSync } from 'node:fs';
import { setLanguagePreference, t } from './i18n';
import { promptPendingTranslations } from './i18n-prompt-pending';
import {
  PROMPT_EXCERPT_MAX,
  PROMPT_PENDING_KINDS,
  formatPromptDetectedAt,
  nextPromptPendingOnPoll,
  parsePromptPending,
  promptPendingFromNode,
  promptPendingKindKey,
  resolvePromptPendingView,
  truncatePromptExcerpt,
} from './prompt-pending';

let p = 0;
let total = 0;
const ck = (name: string, ok: boolean) => {
  total++;
  if (ok) p++;
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}`);
};

// 1. All 6 kinds have bilingual human-readable copy (ZH + EN), distinct and non-empty.
const zhLabels = new Set<string>();
const enLabels = new Set<string>();
for (const kind of PROMPT_PENDING_KINDS) {
  const key = promptPendingKindKey(kind);
  setLanguagePreference('zh');
  const zh = t(key);
  setLanguagePreference('en');
  const en = t(key);
  ck(`kind=${kind} has translated ZH and EN copy`, zh !== key && en !== key && zh.length > 0 && en.length > 0);
  zhLabels.add(zh);
  enLabels.add(en);
}
ck('all 6 kinds have distinct ZH labels', zhLabels.size === 6);
ck('all 6 kinds have distinct EN labels', enLabels.size === 6);

// 2. Unknown / unrecognized kind falls back safely to 'unknown'.
const unrecognized = parsePromptPending({
  kind: 'some_future_prompt',
  excerpt: 'Choose 1 or 2',
  detected_at: '2026-11-30T01:00:00Z',
});
ck('unrecognized kind maps to unknown', unrecognized !== null && unrecognized.kind === 'unknown');

// 3. null / undefined / non-object / array => null (collapse / not rendered).
ck('null raw returns null', parsePromptPending(null) === null);
ck('undefined raw returns null', parsePromptPending(undefined) === null);
ck('primitive raw returns null', parsePromptPending('codex_update') === null);
ck('array raw returns null', parsePromptPending([]) === null);
const nullView = resolvePromptPendingView({ signal: null, previousKey: 'codex_update:t:e', expanded: true });
ck('null signal collapses view immediately and resets expanded', !nullView.visible && nullView.signal === null && !nullView.expanded && !nullView.canExpand);

// 4. Incomplete fields (missing kind or detected_at) => null (collapse).
ck('missing detected_at returns null', parsePromptPending({ kind: 'codex_update', excerpt: 'Update available' }) === null);
ck('blank detected_at returns null', parsePromptPending({ kind: 'codex_update', excerpt: 'Update available', detected_at: '   ' }) === null);
ck('missing kind returns null', parsePromptPending({ excerpt: 'Update available', detected_at: '2026-11-30T01:00:00Z' }) === null);
ck('blank kind returns null', parsePromptPending({ kind: ' ', excerpt: 'Update available', detected_at: '2026-11-30T01:00:00Z' }) === null);

// 5. Reads top-level prompt_pending ONLY (never config_snapshot).
const nodeWithSnapshotOnly = {
  prompt_pending: null,
  config_snapshot: { interactive_prompt: { kind: 'codex_trust', excerpt: 'Trust?', detected_at: '2026-11-30T01:00:00Z' } },
} as any;
ck('top-level null wins over config_snapshot.interactive_prompt', promptPendingFromNode(nodeWithSnapshotOnly) === null);

// 6. Signal disappearance clears stale state (no old kind left behind).
const poll1 = nextPromptPendingOnPoll(
  [{ node_id: 'n_1', alias: 'codex-a', prompt_pending: { kind: 'codex_trust', excerpt: 'Do you trust this folder?', detected_at: '2026-11-30T01:00:00Z' } }],
  { nodeId: 'n_1', alias: 'codex-a' },
);
ck('poll 1 parses active codex_trust signal', poll1 !== null && poll1.kind === 'codex_trust');

const view1Default = resolvePromptPendingView({ signal: poll1 });
ck('new signal starts visible with excerpt collapsed by default', view1Default.visible && view1Default.canExpand && !view1Default.expanded);

const view1Expanded = resolvePromptPendingView({ signal: poll1, previousKey: view1Default.signalKey, expanded: true });
ck('same signal stays expanded after user opens excerpt', view1Expanded.visible && view1Expanded.expanded);

const poll2Gone = nextPromptPendingOnPoll(
  [{ node_id: 'n_1', alias: 'codex-a', prompt_pending: null }],
  { nodeId: 'n_1', alias: 'codex-a' },
);
const view2Gone = resolvePromptPendingView({ signal: poll2Gone, previousKey: view1Expanded.signalKey, expanded: true });
ck('poll 2 null clears old kind and collapses immediately', poll2Gone === null && !view2Gone.visible && view2Gone.signal === null && !view2Gone.expanded);

const poll3Broken = nextPromptPendingOnPoll(
  [{ node_id: 'n_1', alias: 'codex-a', prompt_pending: { kind: 'codex_trust', excerpt: 'stale', detected_at: '' } }],
  { nodeId: 'n_1', alias: 'codex-a' },
);
ck('poll with broken prompt_pending returns null', poll3Broken === null);

const poll4NewKind = nextPromptPendingOnPoll(
  [{ node_id: 'n_1', alias: 'codex-a', prompt_pending: { kind: 'claude_trust', excerpt: 'Trust files?', detected_at: '2026-11-30T01:05:00Z' } }],
  { nodeId: 'n_1', alias: 'codex-a' },
);
const view4New = resolvePromptPendingView({ signal: poll4NewKind, previousKey: view1Expanded.signalKey, expanded: true });
ck('switching to a new signal resets excerpt back to collapsed by default', view4New.visible && view4New.signal?.kind === 'claude_trust' && !view4New.expanded);

const poll5MissingNode = nextPromptPendingOnPoll(
  [{ node_id: 'n_other', alias: 'other', prompt_pending: { kind: 'login_required', excerpt: 'Login', detected_at: '2026-11-30T01:00:00Z' } }],
  { nodeId: 'n_1', alias: 'codex-a' },
);
ck('missing target node in poll clears signal to null', poll5MissingNode === null);

// 7. excerpt = null / empty => shows kind + time only, not expandable.
const noExcerpt = parsePromptPending({ kind: 'login_required', excerpt: null, detected_at: '2026-11-30T01:00:00Z' });
const noExcerptView = resolvePromptPendingView({ signal: noExcerpt });
ck('null excerpt keeps signal visible without expand toggle', noExcerpt !== null && noExcerpt.excerpt === null && noExcerptView.visible && !noExcerptView.canExpand && !noExcerptView.expanded);

const blankExcerpt = parsePromptPending({ kind: 'opencode_update', excerpt: '  \n\t  ', detected_at: '2026-11-30T01:00:00Z' });
ck('whitespace-only excerpt normalizes to null', blankExcerpt !== null && blankExcerpt.excerpt === null);

// 8. Overlong excerpt (>200 chars) truncated safely to <=200 chars with ellipsis.
const longText = `Update available: ${'A'.repeat(260)}`;
const truncated = truncatePromptExcerpt(longText);
ck('overlong excerpt is truncated to <= 200 chars with ellipsis', truncated !== null && truncated.length === PROMPT_EXCERPT_MAX && truncated.endsWith('…'));

const exact200 = 'B'.repeat(200);
ck('200-char excerpt is preserved intact', truncatePromptExcerpt(exact200) === exact200);

const parsedLong = parsePromptPending({ kind: 'codex_update', excerpt: `  line1\n\x07line2 ${'X'.repeat(240)}`, detected_at: '2026-11-30T01:00:00Z' });
ck('parsePromptPending sanitizes control chars and truncates >200 excerpt', parsedLong !== null && parsedLong.excerpt !== null && parsedLong.excerpt.length <= PROMPT_EXCERPT_MAX && !/[\u0000-\u001f]/.test(parsedLong.excerpt));

// 9. Red-line copy & neutral empty copy invariants.
const [manualZh, manualEn] = promptPendingTranslations['promptPending.manualOnly'];
ck('red-line copy explicitly states observation-only manual selection (ZH & EN)', manualZh.includes('只观测') && manualZh.includes('手动选择') && /observation only/i.test(manualEn) && /manually/i.test(manualEn));

const [emptyZh, emptyEn] = promptPendingTranslations['promptPending.emptyNeutral'];
ck('empty copy is neutral and never claims not waiting', emptyZh === '当前没有可见的等待项' && !emptyZh.includes('没在等') && !/not waiting/i.test(emptyEn));

// 10. Detected time formatting (ZH & EN).
const baseNow = Date.parse('2026-11-30T08:00:00Z');
ck('formatPromptDetectedAt <1m ZH', formatPromptDetectedAt('2026-11-30T07:59:40Z', 'zh', baseNow) === '刚刚');
ck('formatPromptDetectedAt <1m EN', formatPromptDetectedAt('2026-11-30T07:59:40Z', 'en', baseNow) === 'Just now');
ck('formatPromptDetectedAt 5m ZH', formatPromptDetectedAt('2026-11-30T07:55:00Z', 'zh', baseNow) === '5 分钟前');
ck('formatPromptDetectedAt 5m EN', formatPromptDetectedAt('2026-11-30T07:55:00Z', 'en', baseNow) === '5m ago');
ck('formatPromptDetectedAt invalid falls back to raw string', formatPromptDetectedAt('raw-ts', 'zh', baseNow) === 'raw-ts');

// 11. Component & screen wiring invariants (strictly read-only, no keystroke/confirm buttons).
const cardSrc = readFileSync(new URL('./PromptPendingCard.tsx', import.meta.url), 'utf8');
const pressableCount = (cardSrc.match(/<Pressable\b/g) ?? []).length;
ck('PromptPendingCard has only the excerpt toggle Pressable (no action/confirm buttons)', pressableCount === 1 && cardSrc.includes('excerpt-toggle') && cardSrc.includes("t('promptPending.manualOnly')"));
ck('PromptPendingCard resets expand state when signal disappears or changes', cardSrc.includes('if (!view.visible)') && cardSrc.includes('expandState.key !== view.signalKey'));

const detailSrc = readFileSync(new URL('./NodeDetailScreen.tsx', import.meta.url), 'utf8');
ck('NodeDetailScreen renders PromptPendingCard from top-level node.prompt_pending', detailSrc.includes('promptPendingFromNode(node)') && detailSrc.includes('<PromptPendingCard'));

const chatSrc = readFileSync(new URL('./ChatScreen.tsx', import.meta.url), 'utf8');
ck('ChatScreen renders PromptPendingCard and resets on conversation switch', chatSrc.includes('<PromptPendingCard') && chatSrc.includes('setPromptPending(null)') && chatSrc.includes('nextPromptPendingOnPoll('));

console.log(`${p}/${total} passed`);
process.exit(p === total ? 0 : 1);
