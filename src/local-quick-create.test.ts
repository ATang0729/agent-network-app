// #5997 桌面端「本机创建节点」一屏极速创建单测与源码守卫
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostSupervisorDaemon } from './api';
import { checkNodeName } from './node-name';
import {
  classifyRuntimesForDaemon,
  friendlyLocalDaemonError,
  isLocalDaemonMatch,
  loadRecentWorkdirs,
  LOCAL_DAEMON_CONFIRM_TEXT,
  needsLocalDaemonInstallConfirm,
  orderDaemonsLocalFirst,
  pickDefaultDaemon,
  pickNativeDirectory,
  pickRecommendedRuntime,
  rememberRecentWorkdir,
  setDirectoryPickerForTest,
  suggestDefaultNodeName,
} from './local-quick-create';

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

console.log('local-quick-create (#5997 桌面端一屏本机创建节点)');

const makeDaemon = (over: Partial<HostSupervisorDaemon>): HostSupervisorDaemon => ({
  daemon_node_id: 'd_remote_1',
  alias: 'remote-box',
  hostname: 'remote.lan',
  online: true,
  can_create_nodes: true,
  runtimes_supported: ['claude-code-cli', 'codex-app-server', 'opencode-cli'],
  ...over,
});

// 1. 本机 daemon 识别与置顶排序
{
  const remoteA = makeDaemon({ daemon_node_id: 'd_remote_a', alias: 'alpha-srv', hostname: 'alpha.prod' });
  const localD = makeDaemon({ daemon_node_id: 'd_local_1', alias: 'local-daemon', hostname: 'my-mac.local' });
  const remoteOffline = makeDaemon({ daemon_node_id: 'd_remote_off', alias: 'beta-off', online: false });

  const scan = { nodeId: 'd_local_1', daemonName: 'local-daemon', hostname: 'my-mac', localDaemonIds: ['d_local_1'] };
  ck('通过 nodeId / localDaemonIds / hostname 精准识别本机 daemon',
    isLocalDaemonMatch(localD, scan)
    && isLocalDaemonMatch({ daemon_node_id: 'd_manual', alias: 'dev', hostname: 'MY-MAC.local' }, { ...scan, nodeId: null, localDaemonIds: [] })
    && !isLocalDaemonMatch(remoteA, scan));

  const ordered = orderDaemonsLocalFirst([remoteA, remoteOffline, localD], scan);
  ck('本机 daemon 置顶并展示「这台电脑（本机）」，其余按在线可建优先排序',
    ordered[0]?.daemon.daemon_node_id === 'd_local_1'
    && ordered[0]?.isLocal === true
    && ordered[0]?.displayLabel === '这台电脑（本机）'
    && ordered[1]?.daemon.daemon_node_id === 'd_remote_a'
    && ordered[2]?.daemon.daemon_node_id === 'd_remote_off');

  ck('pickDefaultDaemon 优先默认选中本机可建 daemon',
    pickDefaultDaemon(ordered)?.daemon.daemon_node_id === 'd_local_1');
}

// 2. 自动探测并按就绪度排序 AI 运行时
{
  const d = makeDaemon({
    daemon_node_id: 'd_local_1',
    runtimes_supported: ['claude-code-cli', 'codex-app-server', 'opencode-cli', 'antigravity-acp'],
    runtime_readiness: {
      'claude-code-cli': { state: 'missing_cli', reason: '未安装 claude CLI' },
      'codex-app-server': { state: 'ready', cli: 'found' },
      'opencode-cli': { state: 'unknown' },
      'antigravity-acp': { state: 'ready', cli: 'found' },
    } as any,
  });
  const classified = classifyRuntimesForDaemon(d);
  const rec = pickRecommendedRuntime(classified);
  ck('已就绪运行时自动排最前，未就绪排后并携带原因且不可误选',
    classified[0]?.status === 'ready'
    && rec?.def.id === 'codex-app-server'
    && classified.find(x => x.def.id === 'claude-code-cli')?.selectable === false
    && classified.find(x => x.def.id === 'claude-code-cli')?.status === 'unavailable'
    && classified.find(x => x.def.id === 'grok-build-acp')?.status === 'unavailable');
}

// 3. ANet负责人 硬标准 1：按 AI + 序号自动生成默认名，且 100% 满足 Hub checkNodeName（无空格）
{
  const n1 = suggestDefaultNodeName('claude-code-cli', []);
  const n2 = suggestDefaultNodeName('claude-code-cli', ['Claude助手1', 'claude助手2']);
  const n3 = suggestDefaultNodeName('codex-app-server', ['Codex助手1']);
  const n4 = suggestDefaultNodeName('antigravity-acp', []);
  ck('默认名按 AI + 序号自动避重，且全部通过 Hub checkNodeName 校验',
    n1 === 'Claude助手1'
    && n2 === 'Claude助手3'
    && n3 === 'Codex助手2'
    && n4 === 'Antigravity助手1'
    && [n1, n2, n3, n4].every(n => checkNodeName(n).ok));
}

// 4. ANet负责人 硬标准 2：首次装后台服务前弹 1 句人话确认，之后不再询问
{
  ck('首次安装确认文案准确为 1 句人话',
    LOCAL_DAEMON_CONFIRM_TEXT === '将在这台电脑上安装 ANet 后台服务，用于运行 AI');
  ck('未装过且未确认过 → 需要弹确认',
    needsLocalDaemonInstallConfirm({ profileExists: false }, false) === true);
  ck('已确认过 → 不再重复弹确认',
    needsLocalDaemonInstallConfirm({ profileExists: false }, true) === false);
  ck('本机已有 daemon profile → 不再弹首次安装确认',
    needsLocalDaemonInstallConfirm({ profileExists: true }, false) === false);
}

// 5. 失败原因人话化
{
  const e1 = friendlyLocalDaemonError('local Hub 0.9.0-preview.50 is incompatible; desktop requires Hub >= 0.9.0-preview.128');
  const e2 = friendlyLocalDaemonError('npm 安装超时(10 分钟)。');
  const e3 = friendlyLocalDaemonError('HTTP 401 unauthorized');
  ck('daemon 启动失败按场景给出人话原因与下一步指引',
    e1.summary.includes('Hub 版本较旧') && e1.nextStep.length > 0
    && e2.summary.includes('超时') && e2.nextStep.includes('重试')
    && e3.summary.includes('登录态') && e3.nextStep.includes('重新登录'));
}

// 6. 原生目录选择与最近目录记忆
{
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  setDirectoryPickerForTest(async def => def ? `${def}/picked` : '/Users/alice/projects/demo');
  const picked = await pickNativeDirectory('/Users/alice/projects');
  setDirectoryPickerForTest(null);
  ck('原生文件夹选择返回绝对路径', picked === '/Users/alice/projects/picked');

  rememberRecentWorkdir('scopeA', '/Users/alice/p1');
  rememberRecentWorkdir('scopeA', '/Users/alice/p2');
  const recents = rememberRecentWorkdir('scopeA', '/Users/alice/p1');
  ck('最近目录按新到旧去重记忆且按作用域隔离',
    JSON.stringify(recents) === JSON.stringify(['/Users/alice/p1', '/Users/alice/p2'])
    && loadRecentWorkdirs('scopeB').length === 0);
}

// 7. 源码与 Rust 权限接线守卫
{
  const root = join(import.meta.dir, '..');
  const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
  const cap = read('src-tauri/capabilities/default.json');
  const lib = read('src-tauri/src/lib.rs');
  const daemonRs = read('src-tauri/src/local_daemon.rs');
  ck('Tauri capability 放行 dialog:allow-open（兼容保留 dialog:allow-save）',
    cap.includes('"dialog:allow-open"') && cap.includes('"dialog:allow-save"'));
  ck('Rust 注册支持任意 Hub 的 local_daemon_scan_for_hub / local_daemon_install_for_hub 并暴露本机 hostname 与 local_daemon_ids',
    lib.includes('local_daemon_scan_for_hub,')
    && lib.includes('local_daemon_install_for_hub,')
    && daemonRs.includes('pub fn session_from_hub_args(')
    && daemonRs.includes('pub hostname: Option<String>')
    && daemonRs.includes('pub local_daemon_ids: Vec<String>'));
  ck('Rust local_daemon.rs 使用 RAII Drop 守卫在 daemon init 后立即擦除私有 HOME 中的用户 session.token',
    daemonRs.includes('struct PrivateHomeTokenGuard')
    && daemonRs.includes('impl Drop for PrivateHomeTokenGuard')
    && daemonRs.includes('fn run_daemon_init_with_scoped_token')
    && daemonRs.includes('private_home_token_is_scrubbed_after_init_success')
    && daemonRs.includes('private_home_token_is_scrubbed_on_init_failure_timeout_and_err'));

  const screen = read('src/LocalQuickCreateScreen.tsx');
  const app = read('App.tsx');
  ck('桌面端主侧栏点「+」直达一屏 LocalQuickCreateScreen，建完自动进入聊天页',
    app.includes("name: 'quickCreate'")
    && app.includes("onOpenPicker={() => setScreen({ name: 'quickCreate' })}")
    && app.includes('<LocalQuickCreateScreen')
    && app.includes("onCreated={(alias, networkId) => setScreen({ name: 'chat', alias, networkId })}"));
  ck('LocalQuickCreateScreen 具备本机置顶、预填名回车直建、更多选项原生选目录、首次安装 1 句人话确认与云端/本地一键拉起',
    screen.includes('orderDaemonsLocalFirst(')
    && screen.includes('suggestDefaultNodeName(')
    && screen.includes('onSubmitEditing={() => { void handleCreate(); }}')
    && screen.includes('pickNativeDirectory(')
    && screen.includes('LOCAL_DAEMON_CONFIRM_TEXT')
    && screen.includes('needsLocalDaemonInstallConfirm(')
    && screen.includes('installLocalDaemonForHub('));
}

console.log(`${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
