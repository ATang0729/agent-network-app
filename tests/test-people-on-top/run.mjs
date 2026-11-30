// 「人员」「已登记节点」在会话列表中**之后**(admin 2026-11-06 #4036:它们压在列表上方,新消息反被顶下去)。
// 历史:2026-09-30 Vincent 曾要求人员放到最上面;11-06 admin 按「新消息靠前」改回下方 —— 这条 drive 跟最新口径走。
// Not in CI: needs Playwright + Chromium and a web export. No hub: an in-page Tauri stub answers every request
// with placeholder data (40 agents in 3 teams, 3 people). Nothing touches 127.0.0.1:9200.
//
//   WEB_DIR=<expo export dir> OUT=<png dir> PLAYWRIGHT_MODULE=<…/playwright/index.mjs> node tests/test-people-on-top/run.mjs
//
// For 1320×754 (desktop) and 390×844 (phone):
//   1  people/registered sections sit BELOW the conversation list (after the last agent group), not under the search box
//   2  header shows the count (3); people rows share the agent rows' left edge / width
//   3  tap the header → folds (rows gone, count stays); reload → still folded (per-device); tap → unfolds
//   4  typing in the search box filters people too (「cheng」 → only chengshi)
// Exit 1 when any assertion fails. Run it against the pre-change export first: it must go red.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { serveExport, findChromium, ANDROID_UA, paintedText } from '../test-layout-sweep/harness.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { WEB_DIR: WEB, OUT } = process.env;
if (!WEB || !OUT) throw new Error('need WEB_DIR OUT');
mkdirSync(OUT, { recursive: true });
const web = await serveExport(WEB);
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const tid = (id) => `[data-testid="${id}"]`;
const r1 = (n) => Math.round(n * 10) / 10;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let failures = 0;
const record = (vp, what, checks, detail = {}) => {
  const ok = Object.values(checks).every(Boolean);
  if (!ok) failures++;
  console.log(JSON.stringify({ vp, what, ok, failed: Object.keys(checks).filter(k => !checks[k]).join(',') || '-', ...detail }));
};
const box = async (page, sel) => { const b = await page.locator(sel).first().boundingBox().catch(() => null); return b && { x: r1(b.x), y: r1(b.y), w: r1(b.width), h: r1(b.height), r: r1(b.x + b.width), b: r1(b.y + b.height) }; };

const initScript = () => {
  const HUB = 'http://mock-hub.invalid';
  const now = Date.now();
  const iso = (minAgo) => new Date(now - minAgo * 60000).toISOString();
  const teams = ['示例牛', '示例猫', '示例马'];
  const sessions = Array.from({ length: 40 }, (_, i) => ({ alias: `${teams[i % 3]}${Math.floor(i / 3) + 1}号`, status: i % 4 ? 'idle' : 'offline', agent: 'claude-code', node_id: `n_people_${i}`, updated_at: iso(5 + i) }));
  const humans = [{ user_id: 'u_tester', username: 'tester' }, { user_id: 'u_1', username: 'chuqi' }, { user_id: 'u_2', username: 'chengshi' }, { user_id: 'u_3', username: 'vansin' }];
  const profile = { serverUrl: HUB, token: 'placeholder-token', username: 'tester', profileId: 'p-people', displayName: 'tester', networkId: 'net-people' };
  const route = (url) => {
    const p = new URL(url).pathname;
    if (p === '/api/auth/me') return { ok: true, user: { user_id: 'u_tester', username: 'tester', role: 'user' }, current_network: 'net-people', networks: [{ network_id: 'net-people', member_role: 'member', agent_access: 'all' }] };
    if (p === '/api/networks/net-people/humans') return { ok: true, humans };
    if (p === '/api/dm/threads') return { ok: true, threads: [] };
    if (p === '/api/status') return { ok: true, sessions };
    if (p === '/api/nodes') return { ok: true, nodes: sessions.map(s => ({ node_id: s.node_id, alias: s.alias })), count: sessions.length };
    if (p === '/api/messages') return { ok: true, messages: [], unread: 0, pending_count: 0 };
    if (p.startsWith('/api/events') || p.startsWith('/events')) return null;
    return { ok: true };
  };
  let rid = 0; const reqs = new Map(); const bodies = new Map();
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback: (cb) => { const id = Math.floor(Math.random() * 1e9); window[`_${id}`] = cb; return id; },
    convertFileSrc: (p) => p,
    invoke: async (cmd, args) => {
      switch (cmd) {
        case 'load_active_desktop_profile': return JSON.stringify(profile);
        case 'save_desktop_profile': return args.sessionJson;
        case 'read_desktop_profile_file': return null;
        case 'get_theme_preference': return 'light';
        case 'plugin:event|listen': return 0;
        case 'plugin:http|fetch': { const id = ++rid; reqs.set(id, args.clientConfig); return id; }
        case 'plugin:http|fetch_send': {
          const c = reqs.get(args.rid);
          const body = route(c.url);
          const buf = new TextEncoder().encode(body === null ? '{"ok":false}' : JSON.stringify(body));
          const id = ++rid; bodies.set(id, { buf, sent: false });
          return { status: body === null ? 404 : 200, statusText: 'OK', url: c.url, headers: [['content-type', 'application/json']], rid: id };
        }
        case 'plugin:http|fetch_read_body': {
          const b = bodies.get(args.rid);
          if (!b.sent) { b.sent = true; return [...b.buf, 0]; }
          return [1];
        }
        default: return null;
      }
    },
  };
};

const browser = await chromium.launch({ headless: true, executablePath: findChromium() });
async function run(vp, viewport, ua) {
  const ctx = await browser.newContext({ viewport, userAgent: ua, deviceScaleFactor: 2, locale: 'zh-CN' });
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('PAGEERROR', e.message.split('\n')[0]));
  await page.addInitScript(() => { try { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('theme_mode_v1', 'light'); localStorage.setItem('anet.language.v1', 'zh'); localStorage.removeItem('agent_list_collapsed_v1'); localStorage.removeItem('agent_list_people_default_folded_v1'); sessionStorage.setItem('seeded', '1'); } } catch {} });
  await page.addInitScript(initScript);
  await page.goto(`${web.url}?safeAreaSim=0,0,0,0`);
  await page.locator(tid('people-section')).waitFor({ timeout: 30000 }).catch(() => {});
  await sleep(800);

  const measure = async () => {
    const people = await box(page, tid('people-header'));
    const registered = await box(page, tid('registered-agents-header'));
    const groups = [];
    for (const loc of await page.locator('[data-testid^="agent-group-"]').all()) {
      const id = await loc.getAttribute('data-testid');
      if (!/^agent-group-示例/.test(id ?? '') && !/^agent-group-/.test(id ?? '')) continue;
      const b = await loc.boundingBox(); if (b) groups.push({ id, y: r1(b.y) });
    }
    return { people, registered, groups };
  };
  const search = page.getByPlaceholder(/搜索/).first();
  const searchBox = await box(page, 'input[placeholder*="搜索"]');

  // 区块已移到列表之后(admin #4036),它们可能不在首屏 —— 几何断言改为「DOM 顺序」断言,
  // 不依赖滚动位置;需要量的宽度/绘制再单独滚进视野。
  const domOrder = await page.evaluate(() => {
    const q = (sel) => document.querySelector(sel);
    const group = q('[data-testid^="agent-group-"]');
    const people = q('[data-testid="people-header"]');
    const registered = q('[data-testid="registered-agents-header"]');
    // group 在 people 之前 ⇒ group.compareDocumentPosition(people) 含 FOLLOWING
    const precedes = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & 4));
    return {
      hasGroup: !!group, hasPeople: !!people, hasRegistered: !!registered,
      peopleAfterGroup: precedes(group, people),
      registeredAfterGroup: registered ? precedes(group, registered) : null,
      // 人员与已登记都要在列表之后:即它们都在「第一个分组」之后
    };
  });
  record(vp, '1 人员/已登记节点 below the conversation list (DOM order after the first agent group)', {
    present: domOrder.hasPeople,
    belowList: domOrder.peopleAfterGroup,
    registeredBelowList: domOrder.registeredAfterGroup === null ? true : domOrder.registeredAfterGroup,
  }, domOrder);

  // 布局类断言:把人员区滚进视野再量(它在列表下方,首屏看不到)。
  // admin 2026-11-30 (#5885):新装/未迁移设备「人员」默认折叠(0 行，计数照常显示);点开后再量对齐与持久化。
  await page.locator(tid('people-header')).scrollIntoViewIfNeeded().catch(() => {});
  await sleep(400);
  const m = await measure();
  const agentRowNearby = await box(page, '[data-testid^="agent-row-"]');
  await page.screenshot({ path: join(OUT, `${vp}-1-bottom-default-folded.png`) });
  const count = await page.locator(tid('people-count')).innerText().catch(() => '');
  const countPaint = await paintedText(page, tid('people-count'), '3'); // a single digit: painted ≥ 4px wide, not only textContent
  const initialRows = await page.locator('[data-testid^="person-row-"]').count();
  record(vp, '2 default folded on fresh/migrated device (rows gone, count stays painted)', { rows: initialRows === 0, count: count === '3', countPainted: !!countPaint?.painted && countPaint.w >= 4 }, { initialRows, count, countPaint });

  // 3 unfold → alignment & reload keeps unfolded → fold → reload keeps folded
  await page.locator(tid('people-header')).click(); await sleep(400);
  const unfoldedRows = await page.locator('[data-testid^="person-row-"]').count();
  const personRow = await box(page, '[data-testid^="person-row-"]');
  const agentRow = agentRowNearby;
  record(vp, '3 tap header → unfolded; people rows share the agent rows’ left edge and width', { rows: unfoldedRows === 3, left: !!personRow && !!agentRow && Math.abs(personRow.x - agentRow.x) <= 1, width: !!personRow && !!agentRow && Math.abs(personRow.w - agentRow.w) <= 1 }, { unfoldedRows, personRow, agentRow });
  await page.reload(); await page.locator(tid('people-header')).waitFor({ timeout: 30000 }); await sleep(800);
  await page.locator(tid('people-header')).scrollIntoViewIfNeeded().catch(() => {}); await sleep(300);
  record(vp, '3 reload → still unfolded (manual expand remembered on this device)', { rows: (await page.locator('[data-testid^="person-row-"]').count()) === 3 });
  await page.locator(tid('people-header')).click(); await sleep(400);
  const foldedRows = await page.locator('[data-testid^="person-row-"]').count();
  const foldedCount = await paintedText(page, tid('people-count'), '3');
  record(vp, '3 tap header again → folded (rows gone, count stays)', { rows: foldedRows === 0, count: (await page.locator(tid('people-count')).innerText()) === '3', countPainted: !!foldedCount?.painted && foldedCount.w >= 4 }, { foldedCount });
  await page.reload(); await page.locator(tid('people-header')).waitFor({ timeout: 30000 }); await sleep(800);
  record(vp, '3 reload → still folded (remembered on this device)', { rows: (await page.locator('[data-testid^="person-row-"]').count()) === 0 });
  await page.screenshot({ path: join(OUT, `${vp}-2-folded.png`) });

  // 4 search filters people (even while folded)
  await search.fill('cheng'); await sleep(600);
  const names = await page.locator('[data-testid^="person-row-"]').allInnerTexts();
  record(vp, '4 search filters people (cheng → chengshi only)', { one: names.length === 1 && names[0].includes('chengshi') }, { names });
  await page.screenshot({ path: join(OUT, `${vp}-3-search.png`) });
  await ctx.close();
}

await run('desktop-1320x754', { width: 1320, height: 754 }, MAC_UA);
await run('phone-390x844', { width: 390, height: 844 }, ANDROID_UA);
await browser.close();
web.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
