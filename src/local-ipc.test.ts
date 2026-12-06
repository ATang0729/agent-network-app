import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCAL_IPC_ALLOWED_EVENT_KINDS,
  LOCAL_IPC_COMMAND,
  LOCAL_IPC_EVENT_NAME,
  activateLocalIpcScope,
  canUseLocalIpc,
  clearLocalIpcScope,
  connectLocalIpc,
  describeLocalIpcError,
  disconnectLocalIpc,
  getLocalIpcStatus,
  interruptLocalIpc,
  isValidLocalIpcNodeId,
  parseLocalIpcNotification,
  resetLocalIpcClientStateForTest,
  setLocalIpcEventListenerForTest,
  setLocalIpcInvokerForTest,
  stopLocalIpc,
  subscribeLocalIpcEvents,
  type LocalIpcEvent,
  type LocalIpcSessionConfig,
  type LocalIpcStateNotification,
} from './local-ipc';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    resetLocalIpcClientStateForTest();
    setLocalIpcInvokerForTest(null);
    setLocalIpcEventListenerForTest(null);
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    throw err;
  } finally {
    setLocalIpcInvokerForTest(null);
    setLocalIpcEventListenerForTest(null);
    resetLocalIpcClientStateForTest();
  }
}

const CFG_A: LocalIpcSessionConfig = {
  serverUrl: 'https://hub.example.test:8443',
  token: 'utok_account_a_secret_value_1111',
  networkId: 'net_alpha',
  profileId: 'prof_a',
  username: 'alice',
};

const CFG_B: LocalIpcSessionConfig = {
  serverUrl: 'https://hub.example.test:8443',
  token: 'utok_account_b_secret_value_2222',
  networkId: 'net_beta',
  profileId: 'prof_b',
  username: 'bob',
};

async function main(): Promise<void> {
  await test('非 Tauri 环境默认 fail-closed 返回 unsupported 且不调用 invoke', async () => {
    assert.equal(canUseLocalIpc(), false);

    const conn = await connectLocalIpc(CFG_A, 'n_local_1');
    assert.equal(conn.ok, false);
    assert.equal(conn.matched, false);
    assert.equal(conn.supported, false);
    assert.equal(conn.code, 'unsupported');

    const status = await getLocalIpcStatus(CFG_A, 'n_local_1');
    assert.equal(status.ok, false);
    assert.equal(status.supported, false);
    assert.equal(status.code, 'unsupported');

    const intr = await interruptLocalIpc(CFG_A, 'n_local_1', 't_1');
    assert.equal(intr.ok, false);
    assert.equal(intr.interrupted, false);
    assert.equal(intr.supported, false);
    assert.equal(intr.code, 'unsupported');

    const stp = await stopLocalIpc(CFG_A, 'n_local_1');
    assert.equal(stp.ok, false);
    assert.equal(stp.interrupted, false);
    assert.equal(stp.code, 'unsupported');

    const disc = await disconnectLocalIpc('n_local_1');
    assert.equal(disc.ok, false);
    assert.equal(disc.supported, false);
    assert.equal(disc.code, 'unsupported');
  });

  await test('node_id 校验前置拦截空值、路径穿越与控制字符，绝不触发 invoke', async () => {
    let calls = 0;
    setLocalIpcInvokerForTest(async () => {
      calls += 1;
      return { ok: true } as never;
    });

    for (const bad of ['', '   ', '../secret', 'a/b', 'a\\b', 'node\x00x', 'node id', 'a'.repeat(129)]) {
      assert.equal(isValidLocalIpcNodeId(bad), false, `should reject ${JSON.stringify(bad)}`);
      const res = await connectLocalIpc(CFG_A, bad);
      assert.equal(res.ok, false);
      assert.equal(res.code, 'invalid_node_id');
    }
    assert.equal(calls, 0);
    assert.equal(isValidLocalIpcNodeId('node_2f8240eb-5150-4ad5-9aec-e5cc52953608'), true);
  });

  await test('connect / status / interrupt / stop / disconnect 仅传 node_id 与会话信息（零路径/零 IPC token）', async () => {
    const calls: Array<{ cmd: string; req: Record<string, unknown> }> = [];
    setLocalIpcInvokerForTest(async (cmd, args) => {
      calls.push({ cmd, req: args.req });
      switch (args.req.op) {
        case 'connect':
          return {
            ok: true,
            matched: true,
            supported: true,
            conn_id: 'ipc-conn-1',
            scope: 'sha256_scope_a',
            node_id: 'n_1',
            runtime: 'antigravity-acp',
            capabilities: { interrupt: true, stop: true, steer: false },
            subscribed: true,
            replay_from_seq: 1,
            latest_seq: 5,
          } as never;
        case 'status':
          return {
            ok: true,
            matched: true,
            supported: true,
            conn_id: 'ipc-conn-1',
            scope: 'sha256_scope_a',
            node_id: 'n_1',
            state: 'working',
            phase: 'thinking',
            active_task_id: 't_42',
            last_seq: 5,
          } as never;
        case 'interrupt':
          return {
            ok: true,
            matched: true,
            supported: true,
            conn_id: 'ipc-conn-1',
            scope: 'sha256_scope_a',
            node_id: 'n_1',
            interrupted: true,
            reason: 'turn_cancelled',
          } as never;
        case 'stop':
          return {
            ok: false,
            matched: true,
            supported: true,
            interrupted: false,
            code: 'no_active_turn',
            error: 'no active turn',
          } as never;
        case 'disconnect':
          return {
            ok: true,
            matched: true,
            supported: true,
            node_id: 'n_1',
          } as never;
        default:
          return { ok: true, matched: true, supported: true } as never;
      }
    });

    const conn = await connectLocalIpc(CFG_A, 'n_1', { afterSeq: 3 });
    assert.equal(conn.ok, true);
    if (conn.ok) {
      assert.equal(conn.connId, 'ipc-conn-1');
      assert.equal(conn.scope, 'sha256_scope_a');
      assert.equal(conn.runtime, 'antigravity-acp');
      assert.deepEqual(conn.capabilities, { interrupt: true, stop: true, steer: false });
      assert.equal(conn.replayFromSeq, 1);
      assert.equal(conn.latestSeq, 5);
    }

    const status = await getLocalIpcStatus(CFG_A, 'n_1');
    assert.equal(status.ok, true);
    if (status.ok) {
      assert.equal(status.state, 'working');
      assert.equal(status.phase, 'thinking');
      assert.equal(status.activeTaskId, 't_42');
      assert.equal(status.lastSeq, 5);
    }

    const intr = await interruptLocalIpc(CFG_A, 'n_1', 't_42');
    assert.equal(intr.ok, true);
    if (intr.ok) {
      assert.equal(intr.interrupted, true);
      assert.equal(intr.reason, 'turn_cancelled');
    }

    const stp = await stopLocalIpc(CFG_A, 'n_1');
    assert.equal(stp.ok, false);
    assert.equal(stp.interrupted, false);
    if (!stp.ok) {
      assert.equal(stp.code, 'no_active_turn');
    }

    const disc = await disconnectLocalIpc('n_1');
    assert.equal(disc.ok, true);
    assert.equal(disc.matched, true);

    // 验证所有 invoke 均走唯一命令且绝不含路径/IPC token 参数
    assert.equal(calls.length, 5);
    for (const call of calls) {
      assert.equal(call.cmd, LOCAL_IPC_COMMAND);
      assert.equal('endpoint' in call.req, false);
      assert.equal('socket_path' in call.req, false);
      assert.equal('ipc_token' in call.req, false);
      assert.equal('path' in call.req, false);
    }
    assert.equal(calls[0]!.req.after_seq, 3);
    assert.equal(calls[2]!.req.task_id, 't_42');
  });

  await test('subscribeLocalIpcEvents 严格按 nodeId / scope / connId 与切账号代数隔离过滤事件', async () => {
    let emitRaw: ((payload: unknown) => void) | null = null;
    let unlistened = 0;
    const clearCalls: Array<Record<string, unknown>> = [];

    setLocalIpcInvokerForTest(async (_cmd, args) => {
      clearCalls.push(args.req);
      return { ok: true, matched: true, supported: true } as never;
    });
    setLocalIpcEventListenerForTest(async (eventName, handler) => {
      assert.equal(eventName, LOCAL_IPC_EVENT_NAME);
      emitRaw = (payload) => handler({ payload });
      return () => {
        unlistened += 1;
      };
    });

    await activateLocalIpcScope(CFG_A);
    const receivedEvents: LocalIpcEvent[] = [];
    const receivedStates: LocalIpcStateNotification[] = [];

    const unsub = await subscribeLocalIpcEvents({
      nodeId: 'n_1',
      scope: 'rust_scope_a',
      connId: 'ipc-1',
      onEvent: (ev) => receivedEvents.push(ev),
      onState: (st) => receivedStates.push(st),
    });

    assert.ok(emitRaw);
    // 匹配事件应被接收
    emitRaw!({
      kind: 'event',
      scope: 'rust_scope_a',
      node_id: 'n_1',
      conn_id: 'ipc-1',
      event: { seq: 1, ts: '2026-12-06T15:00:00Z', task_id: 't_1', kind: 'thinking', data: { text: 'step 1' } },
    });
    emitRaw!({
      kind: 'state',
      scope: 'rust_scope_a',
      node_id: 'n_1',
      conn_id: 'ipc-1',
      state: 'connected',
    });
    // 其他 scope / 其他 node_id / 其他 conn_id / 非白名单事件 kind 必须全部被丢弃
    emitRaw!({
      kind: 'event',
      scope: 'rust_scope_b',
      node_id: 'n_1',
      conn_id: 'ipc-1',
      event: { seq: 2, ts: 't', task_id: null, kind: 'thinking', data: { text: 'wrong scope' } },
    });
    emitRaw!({
      kind: 'event',
      scope: 'rust_scope_a',
      node_id: 'n_other',
      conn_id: 'ipc-1',
      event: { seq: 3, ts: 't', task_id: null, kind: 'thinking', data: { text: 'wrong node' } },
    });
    emitRaw!({
      kind: 'event',
      scope: 'rust_scope_a',
      node_id: 'n_1',
      conn_id: 'ipc-stale',
      event: { seq: 4, ts: 't', task_id: null, kind: 'thinking', data: { text: 'stale conn' } },
    });
    emitRaw!({
      kind: 'event',
      scope: 'rust_scope_a',
      node_id: 'n_1',
      conn_id: 'ipc-1',
      event: { seq: 5, ts: 't', task_id: null, kind: 'raw_secret_dump', data: {} },
    });

    assert.equal(receivedEvents.length, 1);
    assert.equal(receivedEvents[0]!.kind, 'thinking');
    assert.equal(receivedStates.length, 1);
    assert.equal(receivedStates[0]!.state, 'connected');

    // 切账号到 CFG_B：同步触发 clear_scope，旧订阅即使尚未 unsub 也不再收到任何晚到事件
    await activateLocalIpcScope(CFG_B);
    assert.equal(clearCalls.filter((c) => c.op === 'clear_scope').length, 2);

    emitRaw!({
      kind: 'event',
      scope: 'rust_scope_a',
      node_id: 'n_1',
      conn_id: 'ipc-1',
      event: { seq: 6, ts: 't', task_id: 't_1', kind: 'text_delta', data: { text: 'late after switch' } },
    });
    assert.equal(receivedEvents.length, 1);

    unsub();
    assert.equal(unlistened, 1);
  });

  await test('clearLocalIpcScope 与 describeLocalIpcError 脱敏兜底（不泄露路径或 token）', async () => {
    setLocalIpcInvokerForTest(async (_cmd, args) => {
      assert.equal(args.req.op, 'clear_scope');
      return { ok: true, matched: true, supported: true } as never;
    });
    const cleared = await clearLocalIpcScope();
    assert.equal(cleared.ok, true);

    assert.match(describeLocalIpcError('peer_uid_mismatch'), /归属校验/);
    assert.match(describeLocalIpcError('unsupported'), /回退 Hub/);
    assert.match(describeLocalIpcError('rate_limited'), /频繁/);
    assert.match(describeLocalIpcError('no_active_turn'), /没有正在执行/);

    // 未知错误码若 fallback 含绝对路径或凭据 token，必须兜底替换为安全文案
    const safePath = describeLocalIpcError('unknown_err', 'failed at /Users/alice/.anet/run/abc.sock');
    assert.equal(safePath.includes('/Users/'), false);
    const safeTok = describeLocalIpcError('unknown_err', 'bad token utok_abcdef1234567890');
    assert.equal(safeTok.includes('utok_'), false);
  });

  await test('parseLocalIpcNotification 放行全部 8 种白名单事件并拒绝未知字段', () => {
    for (const kind of LOCAL_IPC_ALLOWED_EVENT_KINDS) {
      const parsed = parseLocalIpcNotification({
        kind: 'event',
        scope: 's1',
        node_id: 'n1',
        conn_id: 'c1',
        event: { seq: 10, ts: '2026-12-06T15:00:00Z', task_id: null, kind, data: { ok: true } },
      });
      assert.ok(parsed && parsed.kind === 'event');
      assert.equal(parsed.event.kind, kind);
    }
    assert.equal(
      parseLocalIpcNotification({
        kind: 'event',
        scope: 's1',
        node_id: 'n1',
        conn_id: 'c1',
        event: { seq: 11, ts: '', task_id: null, kind: 'bogus', data: {} },
      }),
      null,
    );
  });

  await test('Rust 源码安全门禁守卫：命令注册、SO_PEERCRED/getpeereid、0700/0600、SecretToken、Windows unsupported、local-ipc.json 阻断', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const libRs = fs.readFileSync(path.join(repoRoot, 'src-tauri/src/lib.rs'), 'utf8');
    const ipcRs = fs.readFileSync(path.join(repoRoot, 'src-tauri/src/local_ipc.rs'), 'utf8');
    const nodeFsRs = fs.readFileSync(path.join(repoRoot, 'src-tauri/src/local_node_fs.rs'), 'utf8');

    assert.match(libRs, /mod\s+local_ipc;/);
    assert.match(libRs, /local_ipc::local_ipc_command/);
    assert.match(libRs, /local_ipc::disconnect_all\(\)/);

    assert.match(ipcRs, /SO_PEERCRED/);
    assert.match(ipcRs, /getpeereid/);
    assert.match(ipcRs, /peer_uid_mismatch/);
    assert.match(ipcRs, /0o700/);
    assert.match(ipcRs, /0o600/);
    assert.match(ipcRs, /struct\s+SecretToken/);
    assert.match(ipcRs, /ensure_hub_authorized/);
    assert.match(ipcRs, /resolve_local_node_by_id/);
    assert.match(ipcRs, /"unsupported"/);

    assert.match(nodeFsRs, /local-ipc\.json/);
  });

  console.log(`\nlocal-ipc.test.ts: ${passed} passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
