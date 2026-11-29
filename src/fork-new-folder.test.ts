// admin 2026-11-10「fork 到新目录」：交接消息的口径（旧 → 新、有上限、空对话也说清楚）+ 中文进度。
//   run: bun src/fork-new-folder.test.ts
import { readFileSync } from 'node:fs';
import {
  DEFAULT_FORK_CARRY,
  buildForkHandoff,
  forkCarrySummaryLabels,
  forkFolderHint,
  forkNewFolderStepLabel,
} from './fork-new-folder';

let passed = 0;
let total = 0;
const ck = (name: string, condition: boolean) => {
  total++;
  if (condition) passed++;
  else console.log('❌', name);
};
const task = (at: string, content: string, result = '') => ({ task_id: at, from_name: 'admin', to_name: '源', content, result, created_at: at });

{
  const text = buildForkHandoff({ sourceAlias: 'TMA客户端欧2号', tasks: [
    task('2026-11-10T12:00:00Z', '第二件事', '做完了二'),
    task('2026-11-10T11:00:00Z', '第一件事', '做完了一'),
  ] });
  ck('handoff names the source', text.includes('从「TMA客户端欧2号」fork 出来'));
  ck('handoff is oldest first', text.indexOf('第一件事') < text.indexOf('第二件事'));
  ck('handoff shows the asker', text.includes('【admin】第一件事'));
  ck('handoff shows the source answer', text.includes('【TMA客户端欧2号】做完了一'));
  ck('handoff says not to redo finished work', text.includes('已经做完的不要重做'));
}
{
  const tasks = Array.from({ length: 30 }, (_, i) => task(`2026-11-10T${String(i).padStart(2, '0')}:00:00Z`, `问题${i} ${'x'.repeat(500)}`, `答${i}`));
  const text = buildForkHandoff({ sourceAlias: 'S', tasks, maxChars: 3000 });
  ck('handoff stays under the cap', text.length <= 3040);
  ck('handoff keeps the newest turn', text.includes('问题29'));
  ck('handoff drops the oldest turn', !text.includes('问题0 '));
  ck('handoff says how many were dropped', /更早的 \d+ 轮已省略/.test(text));
}
ck('empty conversation is stated', buildForkHandoff({ sourceAlias: 'S', tasks: [task('t', '  ', '')] }).includes('源节点最近没有可交接的对话'));
ck('long single turn is clipped, not dropped', buildForkHandoff({ sourceAlias: 'S', tasks: [task('t', 'y'.repeat(5000))], perItem: 100 }).includes('（已截断）'));
ck('waiting label names the new node', forkNewFolderStepLabel({ kind: 'waiting_online', alias: '欧7号' }) === '等「欧7号」上线…');
ck('handoff label is Chinese', forkNewFolderStepLabel({ kind: 'handoff_sent', alias: '欧7号' }).includes('已把源节点最近的对话交接过去'));
ck('share_source step label reflects same-folder clone', forkNewFolderStepLabel({ kind: 'submitting', workdirPolicy: 'share_source' }).includes('同目录'));
ck('share_source handoff reflects shared working directory', buildForkHandoff({ sourceAlias: '通信鸽2号', tasks: [task('t', 'hi', 'ok')], workdirPolicy: 'share_source' }).includes('共用同一个工作目录'));

ck('new-folder hint shows the sibling -N path', forkFolderHint('new', '/data/workspaces/agent-network-client-oe-6x') === '→ /data/workspaces/agent-network-client-oe-6x-2（被占用时自动顺延 -3、-4…）');
ck('a source already ending in -N counts from its stem', forkFolderHint('new', '/data/ws/client-oe-3/').includes('/data/ws/client-oe-2'));
ck('same-folder hint shows the source path', forkFolderHint('same', '/data/ws/a') === '→ /data/ws/a');
ck('no reported path still explains the rule', forkFolderHint('new', null).includes('<源目录名>-2'));
const palette = readFileSync(new URL('./NodeSourcePalette.tsx', import.meta.url), 'utf8');
ck('palette defaults to the new folder', palette.includes("useState<ForkFolder>('new')"));
ck('palette shows the folder path line', palette.includes('testID="source-fork-folder-path"') && palette.includes('forkFolderHint(forkFolder, selectedRow?.path)'));
ck('default fork carry options enable secrets, skills, rules, and context',
  DEFAULT_FORK_CARRY.copySecrets && DEFAULT_FORK_CARRY.copySkills && DEFAULT_FORK_CARRY.copyRules && DEFAULT_FORK_CARRY.copyContext);
ck('carry summary reflects new folder defaults',
  JSON.stringify(forkCarrySummaryLabels(DEFAULT_FORK_CARRY, 'new', true)) === JSON.stringify(['密钥', 'Skills', '规则文件', '最近对话']));
ck('carry summary marks skills/rules as shared in same folder for clone mode',
  JSON.stringify(forkCarrySummaryLabels(DEFAULT_FORK_CARRY, 'same', true)) === JSON.stringify(['密钥', 'Skills（共用）', '规则文件（共用）', '最近对话']));
ck('carry summary excludes secrets for native OpenCode same-folder fork',
  !forkCarrySummaryLabels(DEFAULT_FORK_CARRY, 'same', false).includes('密钥') && forkCarrySummaryLabels(DEFAULT_FORK_CARRY, 'same', false).includes('原会话'));
ck('clean step label explains fresh session without handoff',
  forkNewFolderStepLabel({ kind: 'done_clean', alias: '通信鸽4号' }).includes('全新干净会话'));
ck('palette wires carry option checkboxes and done banner',
  palette.includes('testID="source-fork-carry"')
  && palette.includes('testID={`source-fork-carry-${item.id}`}')
  && palette.includes('testID="source-fork-inherited"')
  && palette.includes('testID="source-fork-done-banner"'));

console.log(`fork-new-folder: ${passed}/${total}`);
process.exit(passed === total ? 0 : 1);
