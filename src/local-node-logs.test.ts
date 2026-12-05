// 桌面端同机节点日志本机直连（#5987）纯逻辑与接线单测 — run: bun src/local-node-logs.test.ts
// @ts-expect-error app tsconfig 不带 node 类型; 运行时由 bun 提供。
import { readFileSync } from 'node:fs';
import {
  LOCAL_LOGS_INITIAL_LINES,
  LOCAL_LOGS_KEEP_MAX,
  LOCAL_LOGS_MAX_LINES,
  LOCAL_LOGS_MORE_STEP,
  canUseLocalNodeLogs,
  localMoreLinesCount,
  logSourceLabel,
  normalizeLocalLogLines,
  normalizeLocalLogsTail,
  probeLocalNodeLogs,
  readLocalNodeLogs,
  watchLocalNodeLogs,
} from './local-node-logs';

let pass = 0, total = 0;
const ck = (name: string, cond: boolean, extra = '') => {
  total++;
  if (cond) { pass++; console.log('✅', name); }
  else console.log('❌', name, extra);
};

// 1. 非 Tauri 环境：安全降级，绝不抛错
{
  ck('非 Tauri 环境下 canUseLocalNodeLogs() = false', canUseLocalNodeLogs() === false);
  const probe = await probeLocalNodeLogs({ nodeId: 'n_1', configPath: '/tmp/config.json' });
  ck('非 Tauri 环境 probeLocalNodeLogs 返回 matched=false', probe.matched === false && probe.files.length === 0);
  const readRes = await readLocalNodeLogs({ nodeId: 'n_1' });
  ck('非 Tauri 环境 readLocalNodeLogs 安全返回 ok=false', readRes.ok === false);
  let threw = false;
  try {
    const stop = watchLocalNodeLogs({ nodeId: 'n_1', onLines: () => undefined });
    stop();
  } catch { threw = true; }
  ck('非 Tauri 环境 watchLocalNodeLogs 返回无副作用清理函数', !threw);
}

// 2. 突破 Hub 2000 行上限翻页逻辑
{
  ck('本机直连默认首屏 2000 行、上限 20000 行', LOCAL_LOGS_INITIAL_LINES === 2000 && LOCAL_LOGS_MAX_LINES === 20_000 && LOCAL_LOGS_KEEP_MAX === 20_000);
  ck('本机翻页突破 2000 行上限：2000 → 4000', localMoreLinesCount(2000, 8000) === 2000 + LOCAL_LOGS_MORE_STEP);
  ck('本机翻页不超过 20000 行上限', localMoreLinesCount(19_000, 30_000) === LOCAL_LOGS_MAX_LINES);
  ck('本机翻页已全部加载或到上限 → null', localMoreLinesCount(2000, 2000) === null && localMoreLinesCount(20_000, 25_000) === null);
  ck('状态徽章文案：本机直连 / 经 Hub 远程', logSourceLabel('local') === '本机直连' && logSourceLabel('remote') === '经 Hub 远程');
}

// 3. 返回结构规范化（POSIX 化、CRLF 去尾、坏行过滤）
{
  const tail = normalizeLocalLogsTail({
    files: ['C:\\Users\\demo\\.anet\\nodes\\a\\logs\\2026-12-05.log'],
    lines: [
      { ts: 1000, level: 'info', text: 'hello\r\n', key: 'C:\\x\\2026-12-05.log:0' },
      { ts: 1001, level: 'error', text: 'boom\r', key: 'logs/2026-12-05.log:20' },
      { ts: null, level: 'unknown', text: 'raw', key: '2026-12-05.log:40' },
      { ts: 1002, level: 'info', text: 123, key: 'bad' },
    ],
    truncated: false,
    matched: 3,
    now_ts: 9999,
  })!;
  ck('normalizeLocalLogsTail 文件名去目录', JSON.stringify(tail.files) === JSON.stringify(['2026-12-05.log']));
  ck('normalizeLocalLogsTail 清理 CRLF/CR 并规范化 key', tail.lines.length === 3 && tail.lines[0].text === 'hello' && tail.lines[0].key === '2026-12-05.log:0' && tail.lines[1].text === 'boom' && tail.lines[1].key === '2026-12-05.log:20');
  ck('normalizeLocalLogsTail 未知级别收成 null，非对象/坏字段丢弃', tail.lines[2].level === null && normalizeLocalLogLines('bad').length === 0 && normalizeLocalLogsTail(null) === null);
}

// 4. 源码接线与安全红线守护
{
  const detail = readFileSync(new URL('./NodeDetailScreen.tsx', import.meta.url), 'utf8');
  const rail = readFileSync(new URL('./ChatToolRail.tsx', import.meta.url), 'utf8');
  const section = readFileSync(new URL('./NodeLogsSection.tsx', import.meta.url), 'utf8');
  const rustLib = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8');
  const rustLogs = readFileSync(new URL('../src-tauri/src/local_logs.rs', import.meta.url), 'utf8');

  ck('NodeDetailScreen 传入 nodeId / configPath / projectDir', /<NodeLogsSection[^>]*nodeId=\{node\?\.node_id \?\? s\.node_id \?\? null\}[^>]*configPath=\{node\?\.config_path \?\? null\}/.test(detail));
  ck('ChatToolRail 传入 nodeId / projectDir', /<NodeLogsSection[^>]*nodeId=\{realSession\.node_id \?\? null\}[^>]*projectDir=\{realSession\.project_dir \?\? null\}/.test(rail));
  ck('NodeLogsSection 桌面端优先探测本机直连，展示来源徽章与手动切换', section.includes('probeLocalNodeLogs') && section.includes('testID="node-logs-source-badge"') && section.includes('testID="node-logs-source-switch"'));
  ck('NodeLogsSection 本机跟随走 watchLocalNodeLogs 且不触发 Hub 轮询', section.includes('watchLocalNodeLogs({') && section.includes("if (source !== 'remote') return;") && section.includes('return () => stopWatch();'));
  ck('src-tauri/src/lib.rs 注册 4 个本机日志命令并在退出时释放全部 watcher',
    rustLib.includes('local_logs::probe_local_node_logs')
    && rustLib.includes('local_logs::read_local_node_logs')
    && rustLib.includes('local_logs::start_local_node_logs_watch')
    && rustLib.includes('local_logs::stop_local_node_logs_watch')
    && rustLib.includes('local_logs::stop_all_watches()'));
  ck('local_logs.rs 强校验 config.json、防符号链接、核验 node_id、先脱敏后过滤',
    rustLogs.includes('is_config_json_name')
    && rustLogs.includes('file_type().is_symlink()')
    && rustLogs.includes('file_node_id != expected_node_id')
    && rustLogs.includes('line.text = verified.redactor.redact(&line.text);'));
}

console.log(`\nlocal node logs: ${pass}/${total} checks passed`);
if (pass !== total) (globalThis as any).process.exit(1);
