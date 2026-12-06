// 桌面端同机节点日志直连（#5987）纯逻辑、安全边界与接线单测 — run: bun src/local-node-logs.test.ts
// @ts-expect-error app tsconfig 不带 node 类型; 运行时由 bun 提供。
import { readFileSync } from 'node:fs';
import {
  AUTH_SYNC_THROTTLE_MS,
  LOCAL_LOGS_COMMAND,
  LOCAL_LOGS_INITIAL_LINES,
  LOCAL_LOGS_PAGE_LINES,
  canUseLocalNodeLogs,
  clearCachedLogTails,
  consumeAuthSyncSlot,
  listAuthorizedLocalNodes,
  localNodeLogsScope,
  mergeOfflineAuthorizedSessions,
  nodeIdSetFingerprint,
  normalizeAuthorizedLocalNodes,
  normalizeLocalLogLines,
  normalizeLocalLogPage,
  peekCachedLogTail,
  peekNodeIdForAlias,
  prependOlderLocalLines,
  readNodeLogDirect,
  rememberCachedLogTail,
  rememberNodeIdForAlias,
  replaceAuthorizedNodeIdsForScope,
  resolveAuthorizedNodeIdForAlias,
  watchLocalNodeLogs,
} from './local-node-logs';
import type { Session } from './api';

let pass = 0, total = 0;
const ck = (name: string, cond: boolean, extra = '') => {
  total++;
  if (cond) { pass++; console.log('✅', name); }
  else console.log('❌', name, extra);
};

// 1. 非 Tauri 环境：静默未命中，绝不抛错
{
  ck('非 Tauri 环境下 canUseLocalNodeLogs() = false', canUseLocalNodeLogs() === false);
  const res = await readNodeLogDirect({
    nodeId: 'n_1',
    cfg: { serverUrl: 'https://hub.example', token: 'utok_test', networkId: 'net_1' },
  });
  ck('非 Tauri 环境 readNodeLogDirect 返回 matched=false（静默回退远程）', res.ok && res.page.matched === false);
  let threw = false;
  try {
    const stop = watchLocalNodeLogs({
      nodeId: 'n_1',
      cfg: { serverUrl: 'https://hub.example', token: 'utok_test', networkId: 'net_1' },
      onLines: () => undefined,
    });
    stop();
  } catch { threw = true; }
  ck('非 Tauri 环境 watchLocalNodeLogs 返回无副作用清理函数', !threw);
}

// 2. 面板秒开缓存（<100ms）与跨账号隔离
{
  clearCachedLogTails();
  rememberCachedLogTail('acctA|n_1|a|all|', {
    source: 'local',
    lines: [{ ts: 1, level: 'info', text: 'cached-a', key: '2026-12-05.log:0' }],
    files: 1,
    truncated: false,
    matched: 1,
    nodeNow: 1,
    hasMore: true,
    nextCursor: 128,
  });
  ck('同账号再次打开直接命中缓存尾部', peekCachedLogTail('acctA|n_1|a|all|')?.lines[0].text === 'cached-a');
  ck('不同账号 key 绝不串读缓存', peekCachedLogTail('acctB|n_1|a|all|') === null);
  rememberNodeIdForAlias('scopeA', '节点甲', 'n_a');
  ck('离线节点 id 按账号 scope 记忆且隔离', peekNodeIdForAlias('scopeA', '节点甲') === 'n_a' && peekNodeIdForAlias('scopeB', '节点甲') === null);

  // 跨账号/跨网络 scope 隔离且绝不含明文 token
  const scopeA = localNodeLogsScope({ serverUrl: 'https://hub.example', token: 'utok_secret_user_A', networkId: 'net_1', username: 'alice' });
  const scopeB = localNodeLogsScope({ serverUrl: 'https://hub.example', token: 'utok_secret_user_B', networkId: 'net_1', username: 'bob' });
  const scopeNet2 = localNodeLogsScope({ serverUrl: 'https://hub.example', token: 'utok_secret_user_A', networkId: 'net_2', username: 'alice' });
  ck('localNodeLogsScope 按账号与网络严格隔离且不含明文 token',
    scopeA !== scopeB && scopeA !== scopeNet2 && !scopeA.includes('utok_secret_user_A') && !scopeB.includes('utok_secret_user_B'));

  // 刷新权威授权列表时收回已移除节点，且绝不污染其他账号
  rememberNodeIdForAlias(scopeA, '节点甲', 'n_a');
  rememberNodeIdForAlias(scopeA, '节点乙', 'n_b');
  rememberNodeIdForAlias(scopeB, '节点甲', 'n_other');
  replaceAuthorizedNodeIdsForScope(scopeA, [{ alias: '节点甲', nodeId: 'n_a' }]);
  ck('replaceAuthorizedNodeIdsForScope 收回已取消可见性的节点且不污染其他账号',
    peekNodeIdForAlias(scopeA, '节点甲') === 'n_a'
    && peekNodeIdForAlias(scopeA, '节点乙') === null
    && peekNodeIdForAlias(scopeB, '节点甲') === 'n_other');

  // 冷启动断网合并本机已授权节点列表
  const authNodes = normalizeAuthorizedLocalNodes({
    op: 'authorized_nodes',
    nodes: [
      { node_id: 'n_home', alias: '本机甲' },
      { node_id: 'n_proj', alias: '项目乙' },
      { node_id: '', alias: 'bad' },
    ],
  });
  ck('normalizeAuthorizedLocalNodes 过滤脏项并保留合法 alias→nodeId',
    authNodes.length === 2 && authNodes[0].alias === '本机甲' && authNodes[1].nodeId === 'n_proj');
  const mergedOffline = mergeOfflineAuthorizedSessions(
    [{ alias: '本机甲', status: 'offline' } as Session],
    authNodes,
  );
  ck('mergeOfflineAuthorizedSessions 补全已有会话 node_id 并追加冷启动本机已授权离线节点',
    mergedOffline.length === 2
    && mergedOffline[0].node_id === 'n_home'
    && mergedOffline[1].alias === '项目乙'
    && mergedOffline[1].node_id === 'n_proj'
    && mergedOffline[1].status === 'offline');

  // 非 Tauri 环境冷启动辅助接口静默返回空
  const nonTauriList = await listAuthorizedLocalNodes({ serverUrl: 'https://hub.example', token: 'utok_test', networkId: 'net_1' });
  const nonTauriId = await resolveAuthorizedNodeIdForAlias({ serverUrl: 'https://hub.example', token: 'utok_test', networkId: 'net_1' }, '本机甲');
  ck('非 Tauri 环境 listAuthorizedLocalNodes / resolveAuthorizedNodeIdForAlias 静默返回空',
    nonTauriList.length === 0 && nonTauriId === null);

  // 离线授权同步节流：10 分钟 + 节点 ID 集合变化立刻同步，不给 Hub 加常驻负载
  clearCachedLogTails();
  ck('AUTH_SYNC_THROTTLE_MS = 10 分钟（600_000ms）', AUTH_SYNC_THROTTLE_MS === 10 * 60_000);
  ck('nodeIdSetFingerprint 忽略顺序、空值与重复项',
    nodeIdSetFingerprint(['n_2', 'n_1', null, 'n_1', '']) === nodeIdSetFingerprint(['n_1', 'n_2']));
  const t0 = 1_700_000_000_000;
  ck('首次同步立刻放行', consumeAuthSyncSlot(scopeA, t0, { nodeIds: ['n_1', 'n_2'], source: 'sessions' }) === true);
  ck('10 分钟内同集合（乱序）跳过，不重复拉 /api/nodes',
    consumeAuthSyncSlot(scopeA, t0 + 30_000, { nodeIds: ['n_2', 'n_1'], source: 'sessions' }) === false
    && consumeAuthSyncSlot(scopeA, t0 + 9 * 60_000, { nodeIds: ['n_1', 'n_2'], source: 'sessions' }) === false);
  ck('同账号 10 分钟内首次切到 nodes 数据源建立基线不双拉',
    consumeAuthSyncSlot(scopeA, t0 + 35_000, { nodeIds: ['n_1', 'n_2', 'n_reg'], source: 'nodes' }) === false);
  ck('节点集合新增节点 → 10 分钟内立刻触发同步',
    consumeAuthSyncSlot(scopeA, t0 + 60_000, { nodeIds: ['n_1', 'n_2', 'n_3'], source: 'sessions' }) === true);
  ck('新增触发后同集合继续节流',
    consumeAuthSyncSlot(scopeA, t0 + 90_000, { nodeIds: ['n_1', 'n_2', 'n_3'], source: 'sessions' }) === false);
  ck('节点集合删除节点 → 10 分钟内立刻触发同步',
    consumeAuthSyncSlot(scopeA, t0 + 120_000, { nodeIds: ['n_1', 'n_3'], source: 'sessions' }) === true);
  ck('满 10 分钟无变化后再次放行一次并重置计时',
    consumeAuthSyncSlot(scopeA, t0 + 120_000 + AUTH_SYNC_THROTTLE_MS - 1, { nodeIds: ['n_1', 'n_3'], source: 'sessions' }) === false
    && consumeAuthSyncSlot(scopeA, t0 + 120_000 + AUTH_SYNC_THROTTLE_MS, { nodeIds: ['n_1', 'n_3'], source: 'sessions' }) === true);
  ck('切换账号 scopeB 独立放行，不受 scopeA 节流影响',
    consumeAuthSyncSlot(scopeB, t0 + 125_000, { nodeIds: ['n_x'], source: 'sessions' }) === true);

  clearCachedLogTails();
}

// 3. 游标分页规范化与去重拼接
{
  const page = normalizeLocalLogPage({
    matched: true,
    files: ['C:\\Users\\demo\\.anet\\nodes\\a\\logs\\2026-12-05.log'],
    lines: [
      { ts: 1000, level: 'info', text: 'hello\r\n', key: 'C:\\x\\2026-12-05.log:20' },
      { ts: 1001, level: 'error', text: 'boom\r', key: 'logs/2026-12-05.log:40' },
      { ts: null, level: 'unknown', text: 'raw', key: '2026-12-05.log:60' },
      { ts: 1002, level: 'info', text: 123, key: 'bad' },
    ],
    truncated: true,
    matched_count: 3,
    has_more: true,
    next_cursor: 20,
    now_ts: 9999,
  })!;
  ck('normalizeLocalLogPage 文件名与 key 规范化、游标保留',
    page.matched === true
    && JSON.stringify(page.tail.files) === JSON.stringify(['2026-12-05.log'])
    && page.tail.lines.length === 3
    && page.tail.lines[0].key === '2026-12-05.log:20'
    && page.hasMore === true
    && page.nextCursor === 20);
  ck('matched=false 规范化为未命中', normalizeLocalLogPage({ matched: false })?.matched === false && normalizeLocalLogLines('bad').length === 0);

  const merged = prependOlderLocalLines(
    page.tail.lines,
    [
      { ts: 999, level: 'info', text: 'older', key: '2026-12-05.log:0' },
      { ts: 1000, level: 'info', text: 'dup', key: '2026-12-05.log:20' },
    ],
  );
  ck('prependOlderLocalLines 去重保序', merged.length === 4 && merged[0].key === '2026-12-05.log:0' && merged[1].key === '2026-12-05.log:20');
  ck('初始与翻页块行数合理（只读尾部，不一次读全文件）', LOCAL_LOGS_INITIAL_LINES === 500 && LOCAL_LOGS_PAGE_LINES === 500);
}

// 4. 安全与体验红线（源码守护）
{
  const bridge = readFileSync(new URL('./local-node-logs.ts', import.meta.url), 'utf8');
  const agents = readFileSync(new URL('./AgentsScreen.tsx', import.meta.url), 'utf8');
  const detail = readFileSync(new URL('./NodeDetailScreen.tsx', import.meta.url), 'utf8');
  const rail = readFileSync(new URL('./ChatToolRail.tsx', import.meta.url), 'utf8');
  const section = readFileSync(new URL('./NodeLogsSection.tsx', import.meta.url), 'utf8');
  const rustLib = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8');
  const rustLogs = readFileSync(new URL('../src-tauri/src/local_logs.rs', import.meta.url), 'utf8');

  ck('单一专用命令 read_node_log，lib.rs 只注册这一个日志命令',
    LOCAL_LOGS_COMMAND === 'read_node_log'
    && rustLib.includes('local_logs::read_node_log')
    && !rustLib.includes('probe_local_node_logs')
    && !rustLib.includes('read_local_node_logs')
    && rustLib.includes('local_logs::stop_all_watches()'));
  ck('前端绝不传 config_path / project_dir 等任何路径参数',
    !bridge.includes('config_path') && !bridge.includes('project_dir')
    && !section.includes('configPath') && !section.includes('projectDir')
    && !detail.includes('configPath={') && !rail.includes('projectDir={'));
  ck('界面零切换开关与内部词，日志标题旁显式克制来源标（本机直连/经 Hub）且节点离线展示自然提示',
    !section.includes('经 Hub 远程')
    && !section.includes('本机文件监听') && !section.includes('node-logs-source-switch')
    && !section.includes('node-logs-direct-mark')
    && section.includes('onSourceChange')
    && detail.includes('node-logs-source-badge')
    && rail.includes('node-logs-source-badge')
    && section.includes('节点离线了，下面是它这台电脑上的日志'));
  ck('NodeDetailScreen 与 AgentsScreen 支持冷启动断网从 Rust 持久化离线授权恢复节点与日志',
    detail.includes('testID="node-detail-offline-logs"')
    && detail.includes('resolveAuthorizedNodeIdForAlias')
    && detail.includes('syncAuthorizedLocalNodes')
    && agents.includes('listAuthorizedLocalNodes')
    && agents.includes('mergeOfflineAuthorizedSessions')
    && agents.includes('syncAuthorizedLocalNodes'));
  ck('Rust 侧强制 anet 根目录 canonicalize 禁逃逸 + Hub 可见节点双重核验 + 冷启动持久化列表 + watcher 上限 8 + 先脱敏后过滤 + 共享脱敏样例',
    rustLogs.includes('starts_with(canonical_root)')
    && rustLogs.includes('file_type().is_symlink()')
    && rustLogs.includes('ensure_hub_authorized')
    && rustLogs.includes('authorize_with_outcome')
    && rustLogs.includes('ListAuthorized')
    && rustLogs.includes('list_authorized_local_nodes_in_grants')
    && rustLogs.includes('MAX_ACTIVE_WATCHES: usize = 8')
    && rustLogs.includes('log-redaction-fixtures.json')
    && rustLogs.includes('line.text = verified.redactor.redact(&line.text);'));

  const fixtures = JSON.parse(readFileSync(new URL('./log-redaction-fixtures.json', import.meta.url), 'utf8')) as Array<{ name: string; input: string; expected: string }>;
  ck('共享脱敏样例 fixture 完整且无明文泄漏',
    Array.isArray(fixtures)
    && fixtures.length >= 8
    && fixtures.every(f => typeof f.input === 'string' && typeof f.expected === 'string' && (f.name === 'ordinary_log_unchanged' || f.expected.includes('[REDACTED]'))));
}

console.log(`\nlocal node logs: ${pass}/${total} checks passed`);
if (pass !== total) (globalThis as any).process.exit(1);
