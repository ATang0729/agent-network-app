// #5994 桌面端「本机」可见性 + 规则/技能/项目文件零 Hub 同机直读单测与源码守卫
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  activateLocalNodesScope,
  clearLocalNodesStore,
  clearLocalResourceCache,
  getLocalNodesSnapshot,
  isLocalNodeForScope,
  listLocalNodeFiles,
  listLocalNodeSkills,
  LOCAL_RESOURCE_COMMAND,
  localNodeCountForScope,
  logSourceBadgeLabel,
  readLocalNodeFile,
  readLocalNodeRules,
  readLocalNodeSkill,
  setLocalNodesForScope,
  setLocalResourceInvokerForTest,
} from './local-node-direct';
import {
  applyConversationTab,
  applyConversationTabToPeople,
  CONVERSATION_TABS,
  parseConversationTab,
  visibleConversationTabs,
} from './conversation-tab';
import { localNodeLogsScope } from './local-node-logs';

let pass = 0;
let total = 0;
const ck = (name: string, cond: boolean, detail?: unknown) => {
  total++;
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    console.error(`  ✗ ${name}`, detail ?? '');
  }
};

console.log('local-node-direct (#5994 本机可见性 + 多账号隔离 + 零 Hub 直读缓存)');

// 1. 多账号隔离（切换账号立即清空旧账号本机节点与缓存，晚到旧响应绝不污染新账号）
{
  clearLocalNodesStore();
  const cfgA = { serverUrl: 'https://hub.example.com', token: 'utok_account_a', networkId: 'net_a', profileId: 'p_a', username: 'alice' };
  const cfgB = { serverUrl: 'https://hub.example.com', token: 'utok_account_b', networkId: 'net_b', profileId: 'p_b', username: 'bob' };
  const scopeA = localNodeLogsScope(cfgA);
  const scopeB = localNodeLogsScope(cfgB);
  ck('不同账号作用域指纹严格不同', scopeA !== scopeB);

  activateLocalNodesScope(scopeA);
  setLocalNodesForScope(scopeA, [{ nodeId: 'n_a1', alias: '本机A' }]);
  ck('账号 A 命中本机节点',
    localNodeCountForScope(scopeA) === 1
    && isLocalNodeForScope(scopeA, { nodeId: 'n_a1' })
    && isLocalNodeForScope(scopeA, { alias: '本机A' })
    && !isLocalNodeForScope(scopeB, { nodeId: 'n_a1' }));

  // 切到账号 B：旧账号 A 的本机节点必须立刻消失
  activateLocalNodesScope(scopeB);
  ck('切到账号 B 后旧账号本机节点立即归零',
    localNodeCountForScope(scopeB) === 0
    && localNodeCountForScope(scopeA) === 0
    && !isLocalNodeForScope(scopeB, { nodeId: 'n_a1', alias: '本机A' })
    && getLocalNodesSnapshot().nodes.length === 0);

  // 晚到的旧账号 A 异步结果不得污染账号 B
  setLocalNodesForScope(scopeA, [{ nodeId: 'n_a1', alias: '本机A' }]);
  ck('晚到的账号 A 响应不会污染账号 B', localNodeCountForScope(scopeB) === 0);
  clearLocalNodesStore();
}

// 2. 「本机」作为第 4 选项的筛选逻辑
{
  ck('无本机节点时仅显示 3 项（全部/未读/进行中），有本机节点时追加第 4 项「本机」',
    JSON.stringify(visibleConversationTabs(false)) === JSON.stringify(CONVERSATION_TABS)
    && JSON.stringify(visibleConversationTabs(true)) === JSON.stringify(['all', 'unread', 'working', 'local']));
  ck('parseConversationTab 支持 local', parseConversationTab('local') === 'local');

  const rows = [
    { alias: '本机节点', node_id: 'n_local', status: 'idle' },
    { alias: '远端节点', node_id: 'n_remote', status: 'working' },
  ];
  const filtered = applyConversationTab(rows, 'local', { counts: {} }, null, r => r.node_id === 'n_local');
  ck('applyConversationTab(local) 仅保留本机节点', filtered.length === 1 && filtered[0]!.alias === '本机节点');
  ck('人员行在 local 视图返回空数组', applyConversationTabToPeople([{ username: 'u', unread: 2 }], 'local').length === 0);
}

// 3. 日志来源标签（本机直连 / 经 Hub，无强调色）
{
  ck('logSourceBadgeLabel 准确映射 local / remote / null',
    logSourceBadgeLabel('local') === '本机直连'
    && logSourceBadgeLabel('remote') === '经 Hub'
    && logSourceBadgeLabel(null) === null);
}

// 4. 零 Hub 受控直读 + 缓存命中 ≤ 100ms + 路径/技能名非法拦截 + 非同机静默回退
{
  clearLocalResourceCache();
  const cfg = { serverUrl: 'https://hub.example.com', token: 'utok_test', networkId: 'net_1' };
  let invokeCount = 0;

  setLocalResourceInvokerForTest(async (cmd, { req }) => {
    invokeCount++;
    if (cmd !== LOCAL_RESOURCE_COMMAND) throw new Error('bad cmd');
    if (req.node_id === 'n_remote') return { matched: false } as any;
    if (req.op === 'read_rules') {
      return { matched: true, file_name: 'CLAUDE.md', exists: true, content: '# 本地规则' } as any;
    }
    if (req.op === 'list_skills') {
      return {
        matched: true,
        skills: [{ name: 'clean-ui', scope: 'project', path_rel: '.agents/skills/clean-ui/SKILL.md', description: '极简 UI' }],
        roots: ['.agents/skills'],
        warnings: [],
      } as any;
    }
    if (req.op === 'read_skill') {
      return {
        matched: true,
        skill: { name: req.name, scope: 'project', path_rel: '.agents/skills/clean-ui/SKILL.md', description: '极简 UI', content: '# 正文' },
      } as any;
    }
    if (req.op === 'list_files') {
      return {
        matched: true,
        listing: { path: req.path ?? '', entries: [{ name: 'src', type: 'dir' }, { name: 'README.md', type: 'file', size: 42 }], truncated: false, total: 2 },
      } as any;
    }
    if (req.op === 'read_file') {
      return {
        matched: true,
        file: { path: req.path, name: 'README.md', kind: 'text', size: 42, content: '# Hello' },
      } as any;
    }
    return { matched: false } as any;
  });

  // 规则直读 + 缓存命中（≤ 100ms 且不重复 invoke）
  const r1 = await readLocalNodeRules(cfg, 'n_local');
  const t0 = performance.now();
  const r2 = await readLocalNodeRules(cfg, 'n_local');
  const dt = performance.now() - t0;
  ck('规则文件直读成功且第二次命中内存缓存（≤ 100ms，零重扫）',
    r1.matched && r1.ok && r1.fileName === 'CLAUDE.md'
    && r2.matched && r2.ok && r2.content === '# 本地规则'
    && invokeCount === 1
    && dt < 100, { invokeCount, dt });

  // 技能列表 & 正文直读 + 缓存命中
  const sl1 = await listLocalNodeSkills(cfg, 'n_local');
  const sl2 = await listLocalNodeSkills(cfg, 'n_local');
  const sd1 = await readLocalNodeSkill(cfg, 'n_local', 'clean-ui');
  ck('技能列表与正文直读成功且命中缓存',
    sl1.matched && sl1.ok && sl1.payload.skills.length === 1
    && sl2.matched && sl2.ok && sd1.matched && sd1.ok && sd1.skill.content === '# 正文'
    && invokeCount === 3);

  // 文件列表 & 预览直读 + 缓存命中
  const fl1 = await listLocalNodeFiles(cfg, 'n_local', '');
  const fl2 = await listLocalNodeFiles(cfg, 'n_local', '');
  const fr1 = await readLocalNodeFile(cfg, 'n_local', 'README.md');
  ck('项目文件夹列目录与文件预览直读成功且命中缓存',
    fl1.matched && fl1.ok && fl1.listing.entries.length === 2
    && fl2.matched && fl2.ok
    && fr1.matched && fr1.ok && fr1.file.kind === 'text' && fr1.file.content === '# Hello'
    && invokeCount === 5);

  // 路径穿越与非法技能名在前端入口即拦截，不发 invoke
  const beforeBad = invokeCount;
  const badSkill = await readLocalNodeSkill(cfg, 'n_local', '../etc');
  const badDir = await listLocalNodeFiles(cfg, 'n_local', '../outside');
  const badFile = await readLocalNodeFile(cfg, 'n_local', '/etc/passwd');
  ck('非法技能名与越界路径零 invoke 拦截并返回人话提示',
    badSkill.matched && !badSkill.ok
    && badDir.matched && !badDir.ok
    && badFile.matched && !badFile.ok
    && invokeCount === beforeBad);

  // 非同机远端节点返回 matched=false，静默回退 Hub
  const remRules = await readLocalNodeRules(cfg, 'n_remote');
  const remFiles = await listLocalNodeFiles(cfg, 'n_remote', '');
  ck('远端节点静默返回 matched=false 以无感回退 Hub', !remRules.matched && !remFiles.matched);

  setLocalResourceInvokerForTest(null);
  clearLocalResourceCache();
}

// 5. 全链路源码接线守卫
{
  const root = join(import.meta.dir, '..');
  const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
  const agents = read('src/AgentsScreen.tsx');
  const chat = read('src/ChatScreen.tsx');
  const rail = read('src/ChatToolRail.tsx');
  const detail = read('src/NodeDetailScreen.tsx');
  const rules = read('src/NodeRulesSection.tsx');
  const skills = read('src/NodeSkillsSection.tsx');
  const files = read('src/NodeFilesSection.tsx');
  const rustLib = read('src-tauri/src/lib.rs');
  const rustLogs = read('src-tauri/src/local_logs.rs');
  const rustFs = read('src-tauri/src/local_node_fs.rs');

  ck('左侧列表接入第 4 选项「本机」、列表行灰色小字「本机」与切账号清空作用域',
    agents.includes('activateLocalNodesScope(localScope)')
    && agents.includes('testID="conversation-tab-local"')
    && agents.includes('agent-local-tag-${item.alias}')
    && agents.includes('hasLocalNodes'));
  ck('聊天页头部展示克制的灰色小字「本机」',
    chat.includes('testID="chat-header-local-tag"')
    && chat.includes('isLocalNodeForScope('));
  ck('日志面板标题旁展示克制中性来源标（本机直连 / 经 Hub，无强调色）',
    rail.includes('testID="node-logs-source-badge"')
    && detail.includes('testID="node-logs-source-badge"')
    && rail.includes('logSourceBadgeLabel(')
    && detail.includes('logSourceBadgeLabel('));
  ck('右侧栏规则/技能/项目文件三大只读面板全部接入零 Hub 同机直读',
    rules.includes('readLocalNodeRules(')
    && skills.includes('listLocalNodeSkills(')
    && skills.includes('readLocalNodeSkill(')
    && files.includes('listLocalNodeFiles(')
    && files.includes('readLocalNodeFile(')
    && rail.includes('<NodeRulesSection'));
  ck('Rust 侧注册单一受控命令 read_local_node_resource + 发现缓存 + 禁软链逃逸 + 凭据脱敏',
    rustLib.includes('local_node_fs::read_local_node_resource')
    && rustLogs.includes('DISCOVERY_CACHE')
    && rustFs.includes('resolve_confined_rel_path')
    && rustFs.includes('file_type().is_symlink()')
    && rustFs.includes('auth_scope_fingerprint')
    && rustFs.includes('redact_multiline'));
  ck('Rust 侧 1:1 移植 agent-node secretReasonFor / noDescendReasonFor 并消费共享 JSON fixture',
    rustFs.includes('SECRET_DIRS')
    && rustFs.includes('SKIPPED_DIRS')
    && rustFs.includes('SECRET_EXACT')
    && rustFs.includes('fn secret_reason_for(')
    && rustFs.includes('fn no_descend_reason_for(')
    && rustFs.includes('no_descend_reason_for(&norm_path, &root_abs)')
    && rustFs.includes('no_descend_reason_for(&rel_real, &root_abs)')
    && rustFs.includes('include_str!("../../src/node-files-secret-fixtures.json")'));
}

// 6. 共享 JSON fixture 校验（与 agent-node/src/runtime/node-files.ts L65-104 及 Rust local_node_fs.rs 同源）
{
  type FixtureCase = {
    name: string;
    root_abs: string;
    rel_posix: string;
    secret: 'secret' | null;
    no_descend: 'secret' | 'skipped' | null;
  };
  const SECRET_DIRS = new Set(['.git', 'codex-home', '.codex', '.grok', '.claude', '.ssh', '.gnupg', '.aws']);
  const SKIPPED_DIRS = new Set(['node_modules']);
  const SECRET_EXACT = new Set(['auth.json', '.npmrc', '.netrc', '.git-credentials']);
  const ANET_PRIVATE_FILES = ['config.json', 'secrets.env', 'vault-grants.json', 'local-ipc.json'];
  const splitSegs = (p: string) => p.split(/[\\/]/).filter(s => s !== '' && s !== '.').map(s => s.toLowerCase());
  const secretReasonFor = (relPosix: string, rootAbs = ''): 'secret' | null => {
    const rootSegs = splitSegs(rootAbs);
    const lower = splitSegs(relPosix);
    for (const s of rootSegs) if (SECRET_DIRS.has(s)) return 'secret';
    if (lower.length === 0) return null;
    for (const s of lower) if (SECRET_DIRS.has(s)) return 'secret';
    const base = lower[lower.length - 1]!;
    if (base.startsWith('.env')) return 'secret';
    if (SECRET_EXACT.has(base)) return 'secret';
    if (base.endsWith('.npmrc') || base.endsWith('.netrc')) return 'secret';
    if (base.startsWith('id_')) return 'secret';
    if (base.startsWith('credentials')) return 'secret';
    if (/\.(pem|key|p12|pfx)$/.test(base)) return 'secret';
    if (ANET_PRIVATE_FILES.some(n => base.startsWith(n)) && [...rootSegs, ...lower.slice(0, -1)].includes('.anet')) return 'secret';
    return null;
  };
  const noDescendReasonFor = (relPosix: string, rootAbs = ''): 'secret' | 'skipped' | null => {
    if (secretReasonFor(relPosix, rootAbs)) return 'secret';
    const segs = splitSegs(relPosix);
    for (const s of segs) if (SKIPPED_DIRS.has(s)) return 'skipped';
    return null;
  };

  const fixtures: FixtureCase[] = JSON.parse(
    readFileSync(new URL('./node-files-secret-fixtures.json', import.meta.url), 'utf8'),
  );
  const mismatches: string[] = [];
  for (const c of fixtures) {
    const gotSecret = secretReasonFor(c.rel_posix, c.root_abs);
    const gotNoDescend = noDescendReasonFor(c.rel_posix, c.root_abs);
    if (gotSecret !== c.secret || gotNoDescend !== c.no_descend) {
      mismatches.push(`${c.name}: got (${gotSecret}, ${gotNoDescend}), expected (${c.secret}, ${c.no_descend})`);
    }
  }
  ck(`共享凭据/no_descend JSON fixture 全量通过（${fixtures.length} 条正反用例）`,
    fixtures.length >= 40 && mismatches.length === 0, mismatches);
}

console.log(`${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
