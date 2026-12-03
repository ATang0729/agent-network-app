// #5924 PR C Round-5 回归测试（全部 6 项审查缺陷，含假 Hub 真 HTTP 断言与 TypeScript AST 单点调用检查，无源码字符串匹配）：
//   1. 节点详情选 1 把且改变量名 + 选有效期（如 24h）→ 走 createSecretGrantsApi（真 HTTP 断言发出 ttl_seconds + target_env_name，0 次走无 TTL 的 scoped-secrets 通道）；Hub 不支持时禁用有效期并写明原因；
//   2. 老 Hub / 老节点不丢有效期：授权接口 unsupported 时选非「永久」禁止提交且 0 次走旧推送；新 Hub 含老节点（grantsCapable: false）时确认页默认不勾、不发送给未勾选老节点，勾选后才发；
//   3. correctNetworkId 不清 SWR 内存缓存：发消息纠正网络后，旧网络批量授权立刻停发后续分段，但聊天与组织 SWR 内存缓存完好保留；App.tsx 不多 import 额外模块；
//   4. 令牌刷新不中断批量授权也不删结果：同一 profileId / username 仅换 token 不触发 stopBatchGrantScope；仅无 profileId 且无 username 时 token 才算账号键；
//   5. 节点详情（ScopedSecretsSection）完整接入 secret-batch-session：离开页面不中断推送、Hub 页可看到正在跑、切页回来即见进行中/已完成结果与重试核对；
//   6. 单点调用不变量（TypeScript AST 解析，零源码字符串匹配）：mergeBatchRetryResults / extractLegacyCellsForFallback / executeBatchSecretGrantsWithFallback / reconcileUnknownBatchCells / detectBatchResultDrift / summarizeBatchResults 在非测试生产代码中仅由 secret-batch-session.ts 调用。
import assert from 'node:assert/strict';
import http from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  sendTask,
  setNetworkIdPersister,
  forgetSendIdentity,
  type HubConfig,
  type HubNode,
} from './api';
import { forgetAuthMe } from './user-admin-api';
import {
  __resetSwrCaches,
  recallConversation,
  recallOrg,
  rememberConversation,
  rememberOrg,
} from './swr-cache';
import { vaultTargetsFromHubNodes, type VaultDistributeTarget } from './vault-distribution';
import * as batchMod from './secret-group-batch';
import * as sessionMod from './secret-batch-session';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`✗ ${name}\n  ${err?.stack || err}`);
  }
}

interface RecordedRequest {
  method: string;
  pathname: string;
  query: string;
  body: any;
}

async function startFakeHub(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = undefined;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const rec: RecordedRequest = {
        method: req.method || 'GET',
        pathname: parsed.pathname,
        query: parsed.search,
        body,
      };
      requests.push(rec);
      void Promise.resolve(handler(rec, res)).catch(err => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(err) }));
        }
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function makeTarget(id: string, kind: 'node' | 'daemon', alias: string, extra: Partial<VaultDistributeTarget> = {}): VaultDistributeTarget {
  return { id: `${kind}:${id}`, kind, nodeId: id, alias, daemonId: null, ...extra };
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.(ts|tsx)$/.test(ent.name) && !/\.test\.(ts|tsx)$/.test(ent.name)) out.push(full);
  }
  return out;
}

function parseAst(filePath: string): ts.SourceFile {
  const text = readFileSync(filePath, 'utf8');
  return ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

// ── R5-1. 单把改变量名 + 选有效期（24h）→ 真 HTTP 走 createSecretGrantsApi 带 ttl_seconds，0 次走无 TTL 通道 ──
await check('R5-1. Single key + custom target_env_name + TTL 24h sends POST /api/secrets/grants with ttl_seconds & target_env_name, zero no-TTL channel calls', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const hub = await startFakeHub((req, res) => {
    if (req.method === 'GET' && req.pathname === '/api/secrets/grants') {
      return sendJson(res, 200, { ok: true, grants: [] });
    }
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants') {
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r5_1',
        grants: [{
          grant_id: 'g_custom_1',
          vault_key: req.body.vault_key,
          target_type: 'node',
          target_id: 'node_mod',
          target_env_name: req.body.target_env_name,
          status: 'active',
          sync_state: 'synced',
          synced_version: 1,
          vault_version: 1,
          delivery_mode: 'disk_0600',
          expires_at: Date.now() + 86_400_000,
          node_grants_capable: true,
        }],
        notified_count: 1,
        legacy_targets: [],
      });
    }
    return sendJson(res, 500, { ok: false, error: `unexpected ${req.method} ${req.pathname}` });
  });

  try {
    const cfg: HubConfig = {
      serverUrl: hub.baseUrl,
      token: 'utok_r5_1',
      profileId: 'prof_r5_1',
      networkId: 'net_r5_1',
    };
    const modernNode = makeTarget('node_mod', 'node', '现代节点', { grantsCapable: true } as any);
    let legacyPushCalls = 0;

    const state = await (sessionMod.startBatchGrantJob as any)(cfg, {
      vaultKeys: ['OPENAI_API_KEY'],
      targets: [modernNode],
      targetEnvName: 'MY_CUSTOM_OPENAI_KEY',
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: async () => {
        legacyPushCalls++;
        return { summaryText: 'pushed', cellOutcomes: {} };
      },
    });

    assert.equal(state.phase, 'done', `expected done, got ${state.phase} (${state.error})`);
    const grantPosts = hub.requests.filter(r => r.method === 'POST' && r.pathname === '/api/secrets/grants');
    const batchPosts = hub.requests.filter(r => r.method === 'POST' && r.pathname === '/api/secrets/grants/batch');
    const noTtlSecretPosts = hub.requests.filter(r => /\/(nodes|daemons)\/.*\/secrets/.test(r.pathname));

    assert.equal(grantPosts.length, 1, `must call POST /api/secrets/grants once, got ${grantPosts.length}`);
    assert.equal(grantPosts[0].body.vault_key, 'OPENAI_API_KEY');
    assert.equal(grantPosts[0].body.target_env_name, 'MY_CUSTOM_OPENAI_KEY');
    assert.equal(grantPosts[0].body.ttl_seconds, 86_400, 'must send exact selected ttl_seconds=86400');
    assert.deepEqual(grantPosts[0].body.targets, [{ target_type: 'node', target_id: 'node_mod' }]);
    assert.equal(batchPosts.length, 0, 'custom target_env_name must not call batch endpoint');
    assert.equal(noTtlSecretPosts.length, 0, 'must NOT call no-TTL scoped-secrets HTTP channel');
    assert.equal(legacyPushCalls, 0, 'modern node must NOT invoke legacy push runner');

    assert.equal(
      (batchMod as any).HUB_TTL_UNSUPPORTED_MESSAGE,
      '这个 Hub 不支持有效期，授权会一直有效',
      'must export exact Hub unsupported TTL copy',
    );
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R5-2. 老 Hub / 老节点防丢有效期（假 Hub 真 HTTP） ──
await check('R5-2. Legacy Hub rejects non-permanent TTL with zero no-TTL push; legacy nodes default unchecked on confirm and excluded from HTTP submit', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();

  // 2a: Old Hub (404 not_found on all /api/secrets/grants* endpoints)
  const oldHub = await startFakeHub((req, res) => {
    if (req.pathname.startsWith('/api/secrets/grants')) {
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    }
    return sendJson(res, 200, { ok: true });
  });

  // 2b: New Hub (records exact batch POST payload)
  const newHub = await startFakeHub((req, res) => {
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      const results = [];
      for (const vk of req.body.vault_keys) {
        for (const t of req.body.targets) {
          results.push({
            vault_key: vk,
            target_type: t.target_type,
            target_id: t.target_id,
            ok: true,
            created: true,
            grant_id: `g_${vk}_${t.target_id}`,
          });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r5_2',
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: results.length,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    // Vault target mapping must preserve secret_grants_capable as grantsCapable
    const mapped = vaultTargetsFromHubNodes([
      { node_id: 'd_old', alias: '旧宿主机', role: 'host_supervisor', secret_grants_capable: false } as HubNode,
      { node_id: 'n_mod', alias: '新节点', role: 'agent', secret_grants_capable: true } as HubNode,
    ]);
    const legacyDaemon = mapped.find(t => t.nodeId === 'd_old')!;
    const modernNode = mapped.find(t => t.nodeId === 'n_mod')!;
    assert(legacyDaemon && modernNode, 'both targets should appear');

    // 2a-ii: Real HTTP against Old Hub with TTL=86400 refuses fallback and runs ZERO legacy pushes
    const oldCfg: HubConfig = { serverUrl: oldHub.baseUrl, token: 'utok_old', profileId: 'p_old', networkId: 'net_old' };
    let oldLegacyPushes = 0;
    const oldBatchState = await sessionMod.startBatchGrantJob(oldCfg, {
      vaultKeys: ['K1'],
      targets: [modernNode],
      ttlSeconds: 86_400,
      runLegacyPush: async () => {
        oldLegacyPushes++;
        return { summaryText: 'pushed', cellOutcomes: { 'K1|node:n_mod': { ok: true } } };
      },
    });
    assert.equal(oldBatchState.phase, 'failed', 'Old Hub + non-permanent TTL must fail instead of falling back to no-TTL push');
    assert.equal(oldLegacyPushes, 0, 'Old Hub + non-permanent TTL must run 0 legacy pushes');
    assert.equal(
      oldHub.requests.filter(r => /\/(nodes|daemons)\/.*\/secrets/.test(r.pathname)).length,
      0,
      'Old Hub + non-permanent TTL must send 0 no-TTL secret HTTP requests',
    );

    // 2a-iii: Old Hub + custom targetEnvName + TTL=86400 also refuses with 0 legacy pushes
    sessionMod.resetAllBatchGrantSessionsForTest();
    const oldCustomState = await (sessionMod.startBatchGrantJob as any)(oldCfg, {
      vaultKeys: ['K1'],
      targets: [modernNode],
      targetEnvName: 'K1_RENAMED',
      ttlSeconds: 86_400,
      runLegacyPush: async () => {
        oldLegacyPushes++;
        return { summaryText: 'pushed', cellOutcomes: {} };
      },
    });
    assert.equal(oldCustomState.phase, 'failed', 'Old Hub + custom targetEnvName + non-permanent TTL must fail');
    assert.equal(oldLegacyPushes, 0, 'Old Hub + custom targetEnvName + non-permanent TTL must run 0 legacy pushes');

    const evalFn = (batchMod as any).evaluateBatchTtlAndLegacyTargets;
    assert.equal(typeof evalFn, 'function', 'must export evaluateBatchTtlAndLegacyTargets');
    assert.equal((legacyDaemon as any).grantsCapable, false, 'legacy daemon must carry grantsCapable=false');
    assert.equal((modernNode as any).grantsCapable, true, 'modern node must carry grantsCapable=true');

    // 2a-i: Pure helper blocks submit on unsupported Hub when TTL != null
    const oldEval = evalFn({
      selectedTargets: [modernNode],
      ttlSeconds: 86_400,
      grantsUnsupported: true,
      confirmedLegacyTargetIds: [],
    });
    assert.equal(oldEval.hubTtlBlocked, true, 'must block submit when Hub unsupported and TTL is non-permanent');
    assert.equal(oldEval.effectiveTargets.length, 0);

    // 2b: New Hub with modernNode + legacyDaemon and TTL=86400: default unchecked excludes legacyDaemon
    const mixedEvalDefault = evalFn({
      selectedTargets: [modernNode, legacyDaemon],
      ttlSeconds: 86_400,
      grantsUnsupported: false,
      confirmedLegacyTargetIds: [],
    });
    assert.deepEqual(mixedEvalDefault.legacyTargetsWithoutExpiry.map((t: any) => t.id), ['daemon:d_old']);
    assert.deepEqual(mixedEvalDefault.effectiveTargets.map((t: any) => t.id), ['node:n_mod'], 'legacy target must be excluded by default (默认不勾)');

    const onlyLegacyEval = evalFn({
      selectedTargets: [legacyDaemon],
      ttlSeconds: 86_400,
      grantsUnsupported: false,
      confirmedLegacyTargetIds: [],
    });
    assert.equal(onlyLegacyEval.effectiveTargets.length, 0, 'all-legacy selection with none checked must yield 0 effective targets');

    // Real HTTP submit with effectiveTargets sends ONLY modernNode + ttl_seconds=86400, zero legacy pushes
    const newCfg: HubConfig = { serverUrl: newHub.baseUrl, token: 'utok_new', profileId: 'p_new', networkId: 'net_r5_2' };
    let newLegacyPushes = 0;
    const newState = await sessionMod.startBatchGrantJob(newCfg, {
      vaultKeys: ['K1'],
      targets: mixedEvalDefault.effectiveTargets,
      ttlSeconds: 86_400,
      preSubmitGrants: [],
      runLegacyPush: async () => {
        newLegacyPushes++;
        return { summaryText: 'pushed', cellOutcomes: {} };
      },
    });
    assert.equal(newState.phase, 'done');
    const batchReqs = newHub.requests.filter(r => r.method === 'POST' && r.pathname === '/api/secrets/grants/batch');
    assert.equal(batchReqs.length, 1);
    assert.equal(batchReqs[0].body.ttl_seconds, 86_400, 'must send exact selected ttl_seconds=86400');
    assert.deepEqual(batchReqs[0].body.targets, [{ target_type: 'node', target_id: 'n_mod' }], 'unchecked legacy target must not be sent');
    assert.equal(newLegacyPushes, 0);

    // Explicitly checking legacy target opts it in
    const mixedEvalConfirmed = evalFn({
      selectedTargets: [modernNode, legacyDaemon],
      ttlSeconds: 86_400,
      grantsUnsupported: false,
      confirmedLegacyTargetIds: ['daemon:d_old'],
    });
    assert.deepEqual(mixedEvalConfirmed.effectiveTargets.map((t: any) => t.id), ['node:n_mod', 'daemon:d_old']);
  } finally {
    await oldHub.close();
    await newHub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R5-3. correctNetworkId 只停旧网络批量授权、不清聊天/组织 SWR 缓存，App.tsx 不多 import ──
await check('R5-3. Network correction on send path stops old-network batch chunks while preserving chat & org SWR memory caches', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  __resetSwrCaches();
  forgetSendIdentity();
  forgetAuthMe();

  const PERSONAL = 'net_personal_r5';
  const TEAM = 'net_team_r5';
  const PROFILE = 'prof_r5_swr';

  // Populate chat & org SWR memory caches BEFORE network correction
  rememberConversation(PROFILE, 'chat_agent_1', [{ task_id: 't_keep', text: 'do not flash empty' }]);
  rememberOrg(PROFILE, TEAM, { ok: true, departments: [{ id: 'd1', name: 'Ops', parent_id: null }], members: [] } as any);
  // Let rememberConversation's async mirror settle
  await new Promise(r => setTimeout(r, 20));
  const beforeChat = await recallConversation<{ task_id: string; text: string }>(PROFILE, 'chat_agent_1');
  assert.equal(beforeChat?.length, 1, 'precondition: chat SWR memory cache populated');

  let releaseChunk1!: () => void;
  const chunk1Started = new Promise<void>(resolve => { releaseChunk1 = resolve; });
  let unblockChunk1!: () => void;
  const chunk1Gate = new Promise<void>(resolve => { unblockChunk1 = resolve; });

  const hub = await startFakeHub(async (req, res) => {
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      const batchCalls = hub.requests.filter(r => r.pathname === '/api/secrets/grants/batch').length;
      if (batchCalls === 1) {
        releaseChunk1();
        await chunk1Gate;
      }
      const results = [];
      for (const vk of req.body.vault_keys) {
        for (const t of req.body.targets) {
          results.push({ vault_key: vk, target_type: t.target_type, target_id: t.target_id, ok: true, created: true });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        network_id: PERSONAL,
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: results.length,
      });
    }
    if (req.method === 'GET' && req.pathname === '/api/auth/me') {
      return sendJson(res, 200, {
        ok: true,
        user: { user_id: 'u_r5', username: 'alice', role: 'user' },
        current_network: null,
        networks: [
          { network_id: PERSONAL, member_role: 'owner', agent_access: 'all' },
          { network_id: TEAM, member_role: 'member', agent_access: 'granted' },
        ],
      });
    }
    if (req.method === 'POST' && req.pathname === '/api/task') {
      if (req.body.network_id !== TEAM) {
        return sendJson(res, 404, { ok: false, error: 'alias_not_found', alias: req.body.alias, queued: false });
      }
      return sendJson(res, 200, { ok: true, task_id: 'task_r5_ok' });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  const offPersister = setNetworkIdPersister(() => {});
  try {
    const cfg: HubConfig = {
      serverUrl: hub.baseUrl,
      token: 'utok_r5_3',
      profileId: PROFILE,
      username: 'alice',
      networkId: PERSONAL,
    };
    const keys = ['K1', 'K2', 'K3', 'K4'];
    const targets = Array.from({ length: 200 }, (_, i) => makeTarget(`n_${i}`, 'node', `node-${i}`)); // 4 chunks (800 cells)

    const jobP = sessionMod.startBatchGrantJob(cfg, { vaultKeys: keys, targets, ttlSeconds: null });
    await chunk1Started;

    // Trigger sendTask on the stale personal network -> auto-corrects to TEAM
    const sendRes = await sendTask(cfg, '通信牛', 'hi', undefined, 'normal', 'dreq_00000000000000000000000000000r53');
    assert.equal(sendRes.ok, true);
    assert.equal(cfg.networkId, TEAM);

    // Unblock chunk 1: chunks 2..4 MUST NOT be sent on PERSONAL!
    unblockChunk1();
    await jobP;

    const batchPosts = hub.requests.filter(r => r.method === 'POST' && r.pathname === '/api/secrets/grants/batch');
    assert.equal(batchPosts.length, 1, `network correction must stop chunks 2..4 (expected 1 chunk sent, got ${batchPosts.length})`);

    // Chat and org SWR memory caches MUST still be intact!
    const afterChat = await recallConversation<{ task_id: string; text: string }>(PROFILE, 'chat_agent_1');
    assert.deepEqual(afterChat, [{ task_id: 't_keep', text: 'do not flash empty' }], 'chat SWR memory cache must NOT be cleared on network correction');
    const afterOrg = recallOrg(PROFILE, TEAM);
    assert(afterOrg !== null, 'org SWR memory cache must NOT be cleared on network correction');

    // TypeScript AST check on App.tsx: correctNetworkId must NOT call clearSwrMemoryCaches, must stop scope BEFORE setting target.networkId, and must NOT add secret-batch-session import
    const appPath = fileURLToPath(new URL('../App.tsx', import.meta.url));
    const appAst = parseAst(appPath);
    const appImportedModules: string[] = [];
    let correctFn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | null = null;
    const visitApp = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        appImportedModules.push(node.moduleSpecifier.text);
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'correctNetworkId' && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
        correctFn = node.initializer;
      }
      ts.forEachChild(node, visitApp);
    };
    visitApp(appAst);
    assert(!appImportedModules.some(m => m.includes('secret-batch-session')), 'App.tsx must not add a new import for secret-batch-session');
    assert(correctFn !== null, 'App.tsx must declare correctNetworkId');

    const callsInCorrect: Array<{ name: string; pos: number }> = [];
    let networkAssignPos = -1;
    const visitCorrect = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        callsInCorrect.push({ name: node.expression.text, pos: node.getStart(appAst) });
      }
      if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left)
        && node.left.name.text === 'networkId'
      ) {
        networkAssignPos = node.getStart(appAst);
      }
      ts.forEachChild(node, visitCorrect);
    };
    visitCorrect(correctFn!);

    assert(!callsInCorrect.some(c => c.name === 'clearSwrMemoryCaches'), 'correctNetworkId must NOT call clearSwrMemoryCaches()');
    const stopCall = callsInCorrect.find(c => c.name === 'stopScopeWork');
    assert(stopCall !== undefined, 'correctNetworkId must call stopScopeWork()');
    assert(networkAssignPos > 0 && stopCall.pos < networkAssignPos, 'stopScopeWork(oldCfg) must be called BEFORE mutating target.networkId');
  } finally {
    offPersister();
    await hub.close();
    __resetSwrCaches();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R5-4. 令牌刷新不中断批量授权、不删除结果；仅无 profileId 且无 username 时 token 才算账号键 ──
await check('R5-4. Token refresh on same profile preserves running batch job and results; token-only config treats token change as scope change', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const scopeKeyOfFn = (sessionMod as any).batchGrantScopeKeyOf;
  const shouldStopOnCfgChange = (sessionMod as any).shouldStopBatchScopeOnConfigChange;
  assert.equal(typeof scopeKeyOfFn, 'function', 'must export batchGrantScopeKeyOf');
  assert.equal(typeof shouldStopOnCfgChange, 'function', 'must export shouldStopBatchScopeOnConfigChange');

  const cfgProfileV1: HubConfig = { serverUrl: 'https://hub.r5.test', networkId: 'net_1', profileId: 'prof_1', username: 'alice', token: 'utok_v1' };
  const cfgProfileV2: HubConfig = { ...cfgProfileV1, token: 'utok_v2' };
  assert.equal(scopeKeyOfFn(cfgProfileV1), scopeKeyOfFn(cfgProfileV2), 'same profileId with refreshed token must share identical scopeKey');
  assert.equal(shouldStopOnCfgChange(cfgProfileV1, cfgProfileV2), false, 'token refresh on same profileId must NOT stop batch scope');

  const cfgUserV1: HubConfig = { serverUrl: 'https://hub.r5.test', networkId: 'net_1', username: 'alice', token: 'utok_v1' };
  const cfgUserV2: HubConfig = { ...cfgUserV1, token: 'utok_v2' };
  assert.equal(scopeKeyOfFn(cfgUserV1), scopeKeyOfFn(cfgUserV2), 'same username with refreshed token must share identical scopeKey');
  assert.equal(shouldStopOnCfgChange(cfgUserV1, cfgUserV2), false, 'token refresh on same username must NOT stop batch scope');

  // Token-only cfg (no profileId, no username): token change MUST trigger stop
  const cfgAnonA: HubConfig = { serverUrl: 'https://hub.r5.test', networkId: 'net_1', token: 'utok_a' };
  const cfgAnonB: HubConfig = { serverUrl: 'https://hub.r5.test', networkId: 'net_1', token: 'utok_b' };
  assert.notEqual(scopeKeyOfFn(cfgAnonA), scopeKeyOfFn(cfgAnonB), 'token-only cfg must distinguish accounts by token');
  assert.equal(shouldStopOnCfgChange(cfgAnonA, cfgAnonB), true, 'token-only cfg token change must stop previous scope');

  // Profile / server / network changes MUST stop
  assert.equal(shouldStopOnCfgChange(cfgProfileV1, { ...cfgProfileV1, profileId: 'prof_2' }), true);
  assert.equal(shouldStopOnCfgChange(cfgProfileV1, { ...cfgProfileV1, networkId: 'net_2' }), true);
  assert.equal(shouldStopOnCfgChange(cfgProfileV1, { ...cfgProfileV1, serverUrl: 'https://other.r5.test' }), true);

  // Runtime test: multi-chunk batch survives mid-flight token refresh & results remain readable under refreshed cfg
  let releaseChunk1!: () => void;
  const hitChunk1 = new Promise<void>(resolve => { releaseChunk1 = resolve; });
  let unblockChunk1!: () => void;
  const gateChunk1 = new Promise<void>(resolve => { unblockChunk1 = resolve; });

  const hub = await startFakeHub(async (req, res) => {
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      const n = hub.requests.filter(r => r.pathname === '/api/secrets/grants/batch').length;
      if (n === 1) {
        releaseChunk1();
        await gateChunk1;
      }
      const results = [];
      for (const vk of req.body.vault_keys) {
        for (const t of req.body.targets) {
          results.push({ vault_key: vk, target_type: t.target_type, target_id: t.target_id, ok: true, created: true });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_1',
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: results.length,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const liveV1: HubConfig = { serverUrl: hub.baseUrl, networkId: 'net_1', profileId: 'prof_1', username: 'alice', token: 'utok_v1' };
    const liveV2: HubConfig = { ...liveV1, token: 'utok_v2' };
    const targets = Array.from({ length: 200 }, (_, i) => makeTarget(`n_${i}`, 'node', `node-${i}`));
    const jobP = sessionMod.startBatchGrantJob(liveV1, { vaultKeys: ['K1', 'K2'], targets, ttlSeconds: null });
    await hitChunk1;

    // Simulate HubSecretsPane config effect firing on token refresh
    if (shouldStopOnCfgChange(liveV1, liveV2)) {
      sessionMod.stopBatchGrantScope(liveV1);
    }
    unblockChunk1();
    const finalState = await jobP;

    assert.equal(finalState.phase, 'done', 'batch job must finish cleanly across token refresh');
    assert.equal(hub.requests.filter(r => r.pathname === '/api/secrets/grants/batch').length, 2, 'all chunks must finish');
    const seenAfterRefresh = sessionMod.getBatchGrantSession(liveV2);
    assert.equal(seenAfterRefresh?.phase, 'done');
    assert.equal(seenAfterRefresh?.outcome?.summary.created, 400);
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R5-5. 节点详情（ScopedSecretsSection）接 session：切页不中断推送、Hub 页可见、回来见进度/结果 ──
await check('R5-5. ScopedSecretsSection uses secret-batch-session so unmount does not abort legacy push, Hub pane sees running state, and remount restores results', async () => {
  sessionMod.resetAllBatchGrantSessionsForTest();
  const createRunnerFn = (sessionMod as any).createLegacyPushRunner;
  assert.equal(typeof createRunnerFn, 'function', 'must export createLegacyPushRunner for session-owned unmount-safe legacy pushes');

  // AST check: ScopedSecretsSection must wire startBatchGrantJob / retryBatchGrantSession / reconcileBatchGrantSession / subscribeBatchGrantSession
  const scopedPath = fileURLToPath(new URL('./ScopedSecretsSection.tsx', import.meta.url));
  const scopedAst = parseAst(scopedPath);
  const importedFromSession = new Set<string>();
  const calledNames = new Set<string>();
  const visitScoped = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === './secret-batch-session'
      && node.importClause?.namedBindings
      && ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const el of node.importClause.namedBindings.elements) {
        importedFromSession.add((el.propertyName ?? el.name).text);
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      calledNames.add(node.expression.text);
    }
    ts.forEachChild(node, visitScoped);
  };
  visitScoped(scopedAst);

  for (const required of ['startBatchGrantJob', 'retryBatchGrantSession', 'reconcileBatchGrantSession', 'subscribeBatchGrantSession']) {
    assert(importedFromSession.has(required), `ScopedSecretsSection must import ${required} from ./secret-batch-session`);
    assert(calledNames.has(required), `ScopedSecretsSection must call ${required}`);
  }

  // Runtime leave-page & return ("切页再回来") + Hub visibility test
  const hub = await startFakeHub((req, res) => {
    if (req.method === 'POST' && req.pathname === '/api/secrets/grants/batch') {
      const results = req.body.vault_keys.map((vk: string) => ({
        vault_key: vk,
        target_type: 'node',
        target_id: 'n_legacy',
        ok: true,
        created: true,
        legacy: true,
        grant_id: `g_${vk}`,
      }));
      return sendJson(res, 200, {
        ok: true,
        network_id: 'net_r5_5',
        summary: { total: results.length, created: results.length, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 },
        results,
        notified_count: 0,
      });
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  try {
    const cfg: HubConfig = { serverUrl: hub.baseUrl, token: 'utok_r5_5', profileId: 'prof_r5_5', networkId: 'net_r5_5' };
    const nodeTarget = makeTarget('n_legacy', 'node', '旧版节点');

    let releasePush1!: () => void;
    const push1Started = new Promise<void>(resolve => { releasePush1 = resolve; });
    let unblockPush1!: () => void;
    const push1Gate = new Promise<void>(resolve => { unblockPush1 = resolve; });

    const pushedKeys: string[] = [];
    const runner = createRunnerFn(cfg, {
      runScopedSecrets: async (_c: any, _scope: any, _sig: any, write?: any) => {
        if (!write) return { kind: 'ready', snapshot: { revision: 1, keys: [], pending: [] } };
        pushedKeys.push(write.key);
        if (pushedKeys.length === 1) {
          releasePush1();
          await push1Gate;
        }
        return { kind: 'ready', snapshot: { revision: 2, keys: [{ key: write.key, source: 'node' }], pending: [], activation: 'hot_applied' } };
      },
    });

    // ScopedSecretsSection mounts & subscribes
    const scopedEvents: string[] = [];
    const unsubScoped = sessionMod.subscribeBatchGrantSession(cfg, s => {
      if (s) scopedEvents.push(`${s.phase}:${s.progress?.stage ?? 'idle'}`);
    });

    // HubSecretsPane mounts & subscribes to the EXACT same session
    const hubSeenPhases: string[] = [];
    const unsubHub = sessionMod.subscribeBatchGrantSession(cfg, s => {
      if (s) hubSeenPhases.push(`${s.phase}:${s.progress?.stage ?? 'idle'}`);
    });

    const jobP = sessionMod.startBatchGrantJob(cfg, {
      vaultKeys: ['K1', 'K2'],
      targets: [nodeTarget],
      ttlSeconds: null,
      preSubmitGrants: [],
      runLegacyPush: runner,
    });

    await push1Started;
    // Simulate user leaving ScopedSecretsSection (unmount!) mid-legacy-push!
    unsubScoped();

    // Hub page MUST see the running legacy_push session started by ScopedSecretsSection
    assert(hubSeenPhases.some(e => e.startsWith('running:')), `Hub pane must observe running job from ScopedSecretsSection, saw ${JSON.stringify(hubSeenPhases)}`);
    assert.equal(sessionMod.getBatchGrantSession(cfg)?.phase, 'running');

    // Unblock K1 push -> K2 push MUST still run & complete even though ScopedSecretsSection unmounted!
    unblockPush1();
    const doneState = await jobP;
    assert.equal(doneState.phase, 'done');
    assert.deepEqual(pushedKeys, ['K1', 'K2'], 'leaving ScopedSecretsSection must NOT abort remaining legacy pushes');

    // Simulate returning to ScopedSecretsSection ("切页再回来"): remount immediately reads completed results
    const restoredOnReturn = sessionMod.getBatchGrantSession(cfg);
    assert.equal(restoredOnReturn?.phase, 'done');
    assert.equal(restoredOnReturn?.outcome?.summary.created, 2);
    assert(restoredOnReturn?.targetIds.includes('node:n_legacy'));

    unsubHub();
  } finally {
    await hub.close();
    sessionMod.resetAllBatchGrantSessionsForTest();
  }
});

// ── R5-6. 单点调用不变量（TypeScript AST 检查，绝非源码字符串匹配） ──
await check('R5-6. TypeScript AST invariant: batch execution/merge/legacy/reconcile helpers are only imported/called by secret-batch-session.ts', () => {
  const srcRoot = fileURLToPath(new URL('./', import.meta.url));
  const appFile = fileURLToPath(new URL('../App.tsx', import.meta.url));
  const files = [...walkTsFiles(srcRoot), appFile];
  const sessionOwnedSymbols = new Set([
    'mergeBatchRetryResults',
    'extractLegacyCellsForFallback',
    'executeBatchSecretGrantsWithFallback',
    'reconcileUnknownBatchCells',
    'detectBatchResultDrift',
    'summarizeBatchResults',
  ]);

  const violations: string[] = [];
  const sessionCalls = new Set<string>();

  for (const file of files) {
    const rel = relative(join(srcRoot, '..'), file).replace(/\\/g, '/');
    if (rel === 'src/secret-group-batch.ts') continue; // defining module

    const ast = parseAst(file);
    const visit = (node: ts.Node) => {
      if (ts.isImportSpecifier(node)) {
        const importedName = (node.propertyName ?? node.name).text;
        if (sessionOwnedSymbols.has(importedName)) {
          if (rel === 'src/secret-batch-session.ts') sessionCalls.add(importedName);
          else violations.push(`${rel}: imports ${importedName}`);
        }
      }
      if (ts.isCallExpression(node)) {
        let callee: string | null = null;
        if (ts.isIdentifier(node.expression)) callee = node.expression.text;
        else if (ts.isPropertyAccessExpression(node.expression)) callee = node.expression.name.text;
        if (callee && sessionOwnedSymbols.has(callee)) {
          if (rel === 'src/secret-batch-session.ts') sessionCalls.add(callee);
          else violations.push(`${rel}: calls ${callee}()`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }

  assert.equal(violations.length, 0, `Only src/secret-batch-session.ts may call session-owned helpers, found:\n  ${violations.join('\n  ')}`);
  for (const sym of sessionOwnedSymbols) {
    assert(sessionCalls.has(sym), `src/secret-batch-session.ts must be the active caller of ${sym}`);
  }
});

await check('R5-7. Desktop cross-window session reload (reloadMainSession) and onLogin clear SWR caches & stop in-flight batch chunks', () => {
  const appAst = parseAst(fileURLToPath(new URL('../App.tsx', import.meta.url)));
  const hasCall = (root: ts.Node, fnName: string): boolean => {
    let found = false;
    const walk = (n: ts.Node) => {
      if (found) return;
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === fnName) {
        found = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(root);
    return found;
  };
  let reloadNode: ts.Node | null = null;
  let onLoginNode: ts.Node | null = null;
  const findTargets = (n: ts.Node) => {
    if (
      ts.isBinaryExpression(n)
      && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(n.left)
      && ts.isIdentifier(n.left.expression)
      && n.left.expression.text === 'reloadMainSession'
      && n.left.name.text === 'current'
    ) {
      reloadNode = n.right;
    }
    if (
      ts.isJsxAttribute(n)
      && ts.isIdentifier(n.name)
      && n.name.text === 'onLogin'
      && n.initializer
    ) {
      onLoginNode = n.initializer;
    }
    ts.forEachChild(n, findTargets);
  };
  findTargets(appAst);
  assert(reloadNode, 'reloadMainSession.current assignment must exist in App.tsx');
  assert(
    hasCall(reloadNode, 'clearSwrMemoryCaches'),
    'reloadMainSession.current MUST call clearSwrMemoryCaches() so desktop cross-window account switches stop in-flight batch chunks',
  );
  assert(onLoginNode, 'LoginScreen onLogin JSX attribute must exist in App.tsx');
  assert(
    hasCall(onLoginNode, 'clearSwrMemoryCaches'),
    'onLogin MUST call clearSwrMemoryCaches() when switching/adding an account',
  );
});

console.log(`\n${passed}/${passed + failed} Round-5 checks passed`);
if (failed > 0) process.exit(1);
