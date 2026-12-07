import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractSameOriginHubFileId,
  parseAttachmentRefs,
  type ParsedAttachmentRef,
} from './attachment-display';
import {
  applyAttachmentMetadata,
  attachmentMetadataScope,
  buildSameOriginFileMetadataUrls,
  clearAttachmentMetadataCache,
  ensureAttachmentMetadata,
  fetchAttachmentMetadata,
  getAttachmentMetadataCacheStatsForTest,
  mergeAttachmentWithMetadata,
  needsAttachmentMetadata,
  parseContentDispositionFilename,
  prefetchAttachmentMetadata,
  subscribeAttachmentMetadata,
  type EnrichableAttachmentView,
  type MetadataFetchLike,
} from './attachment-metadata';
import { filePresentation } from './attachment-file-model';
import { viewerImageFor } from './image-viewer-model';
import { clearSwrMemoryCaches, stopScopeWork } from './swr-cache';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  clearAttachmentMetadataCache();
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    throw err;
  } finally {
    clearAttachmentMetadataCache();
  }
}

const HUB = 'https://hub.example.test:8443';
const CFG_A = { serverUrl: HUB, token: 'utok_alice_secret_1111', networkId: 'net_alpha', profileId: 'prof_a' };
const CFG_B = { serverUrl: HUB, token: 'utok_bob_secret_2222', networkId: 'net_alpha', profileId: 'prof_b' };
const CFG_A_NET2 = { serverUrl: HUB, token: 'utok_alice_secret_1111', networkId: 'net_beta', profileId: 'prof_a' };

function makeBareView(fileId: string, overrides: Partial<EnrichableAttachmentView> = {}): EnrichableAttachmentView {
  return {
    key: fileId,
    name: `文件 ${fileId.slice(0, 8)}…`,
    isImage: false,
    isVideo: false,
    isAudio: false,
    uri: `${HUB}/api/files/${fileId}`,
    needsAuth: true,
    fromText: true,
    bareRef: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function main(): Promise<void> {
  await test('优先使用 Hub /direct 描述符 JSON（mode=hub 与 mode=direct），零文件体下载且不访问预签名 URL', async () => {
    for (const mode of ['hub', 'direct'] as const) {
      const requests: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];
      const fetcher: MetadataFetchLike = async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        requests.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), redirect: init?.redirect });
        if (url.endsWith('/direct')) {
          return jsonResponse({
            ok: true,
            mode,
            file_id: '01f264e9a1b2c3d4',
            url: mode === 'direct' ? 'https://s3.external.test/signed-download?sig=abc' : '/api/files/01f264e9a1b2c3d4',
            name: '系统截图 01.png',
            mime: 'image/png',
            size: 84200,
          });
        }
        throw new Error(`unexpected request: ${init?.method} ${url}`);
      };

      const meta = await fetchAttachmentMetadata({
        serverUrl: HUB,
        token: CFG_A.token,
        fileId: '01f264e9a1b2c3d4',
        fetchImpl: fetcher,
      });
      assert.ok(meta);
      assert.equal(meta.source, 'direct');
      assert.equal(meta.name, '系统截图 01.png');
      assert.equal(meta.mime, 'image/png');
      assert.equal(meta.size, 84200);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'GET');
      assert.equal(requests[0].url, `${HUB}/api/files/01f264e9a1b2c3d4/direct`);
      assert.equal(requests[0].auth, `Bearer ${CFG_A.token}`);
      assert.equal(requests[0].redirect, 'manual');
    }
  });

  await test('旧 Hub 不支持 /direct 时自动回退 HEAD /api/files/:id，解析 RFC 5987 中文文件名且绝不触发 GET 文件体', async () => {
    const requests: Array<{ url: string; method: string; redirect?: RequestRedirect }> = [];
    const fetcher: MetadataFetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, redirect: init?.redirect });
      if (url.endsWith('/direct')) {
        return jsonResponse({ ok: false, error: 'bad_file_id' }, 400);
      }
      if (method === 'HEAD' && url === `${HUB}/api/files/01f264e9a1b2c3d4`) {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': '2048',
            'content-disposition': `attachment; filename="01f264e9a1b2c3d4.pptx"; filename*=UTF-8''${encodeURIComponent('中文汇报.pptx')}`,
          },
        });
      }
      throw new Error(`must never GET file body: ${method} ${url}`);
    };

    const meta = await fetchAttachmentMetadata({
      serverUrl: HUB,
      token: CFG_A.token,
      fileId: '01f264e9a1b2c3d4',
      fetchImpl: fetcher,
    });
    assert.ok(meta);
    assert.equal(meta.source, 'head');
    assert.equal(meta.name, '中文汇报.pptx');
    assert.equal(meta.mime, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
    assert.equal(meta.size, 2048);
    assert.deepEqual(requests.map(r => r.method), ['GET', 'HEAD']);
    assert.equal(requests[1].redirect, 'manual');
  });

  await test('旧 Hub /direct 返回通用 404 {error:"not_found"} + HEAD 返回 200 时继续走 HEAD 兜底恢复原名或按 MIME 补后缀', async () => {
    // 子用例 A：HEAD 带 Content-Disposition 中文原名
    {
      const requests: Array<{ url: string; method: string; redirect?: RequestRedirect }> = [];
      const meta = await fetchAttachmentMetadata({
        serverUrl: HUB,
        token: CFG_A.token,
        fileId: '404head0011223344',
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          requests.push({ url, method, redirect: init?.redirect });
          if (url.endsWith('/direct')) {
            return jsonResponse({ error: 'not_found' }, 404);
          }
          if (method === 'HEAD' && url === `${HUB}/api/files/404head0011223344`) {
            return new Response(null, {
              status: 200,
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': '8192',
                'content-disposition': `attachment; filename="fallback.pptx"; filename*=UTF-8''${encodeURIComponent('旧Hub方案.pptx')}`,
              },
            });
          }
          throw new Error(`must never GET file body: ${method} ${url}`);
        },
      });
      assert.ok(meta);
      assert.equal(meta.source, 'head');
      assert.equal(meta.name, '旧Hub方案.pptx');
      assert.equal(meta.mime, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
      assert.equal(meta.size, 8192);
      assert.deepEqual(requests.map(r => r.method), ['GET', 'HEAD']);
      assert.equal(requests[1].redirect, 'manual');
    }

    // 子用例 B：HEAD 无 Content-Disposition 仅带 Content-Type → 恢复 MIME 与大小，合并后按 MIME 补齐扩展名（文件.pdf）
    {
      const requests: Array<{ url: string; method: string; redirect?: RequestRedirect }> = [];
      const meta = await fetchAttachmentMetadata({
        serverUrl: HUB,
        token: CFG_A.token,
        fileId: '404head5566778899',
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          requests.push({ url, method, redirect: init?.redirect });
          if (url.endsWith('/direct')) {
            return jsonResponse({ ok: false, error: 'not_found' }, 404);
          }
          if (method === 'HEAD' && url === `${HUB}/api/files/404head5566778899`) {
            return new Response(null, {
              status: 200,
              headers: {
                'content-type': 'application/pdf',
                'content-length': '4096',
              },
            });
          }
          throw new Error(`must never GET file body: ${method} ${url}`);
        },
      });
      assert.ok(meta);
      assert.equal(meta.source, 'head');
      assert.equal(meta.name, undefined);
      assert.equal(meta.mime, 'application/pdf');
      assert.equal(meta.size, 4096);
      assert.deepEqual(requests.map(r => r.method), ['GET', 'HEAD']);
      assert.equal(requests[1].redirect, 'manual');

      const merged = mergeAttachmentWithMetadata(makeBareView('404head5566778899'), meta);
      assert.match(merged.name, /\.pdf$/i);
      assert.equal(filePresentation(merged.name, merged.mime).badge, 'PDF');
    }
  });

  await test('/direct 返回 404 {error:"not_found"} + HEAD 同样返回 404 时干净落入负缓存终态，绝不发 GET 文件体', async () => {
    const requests: Array<{ url: string; method: string; redirect?: RequestRedirect }> = [];
    const fetcher: MetadataFetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, redirect: init?.redirect });
      if (url.endsWith('/direct')) {
        return jsonResponse({ ok: false, error: 'not_found' }, 404);
      }
      if (method === 'HEAD' && url === `${HUB}/api/files/deadbeef12345678`) {
        return jsonResponse({ ok: false, error: 'not_found' }, 404);
      }
      throw new Error(`must never GET file body: ${method} ${url}`);
    };

    const meta = await ensureAttachmentMetadata({
      cfg: CFG_A,
      fileId: 'deadbeef12345678',
      fetchImpl: fetcher,
    });
    assert.ok(meta);
    assert.equal(meta.source, 'miss');
    assert.equal(meta.notFound, true);
    assert.deepEqual(requests.map(r => r.method), ['GET', 'HEAD']);
    assert.equal(requests[1].redirect, 'manual');

    // 命中负缓存后二次查询不再发任何请求
    const cachedMiss = await ensureAttachmentMetadata({
      cfg: CFG_A,
      fileId: 'deadbeef12345678',
      fetchImpl: fetcher,
    });
    assert.equal(cachedMiss?.source, 'miss');
    assert.equal(cachedMiss?.notFound, true);
    assert.equal(requests.length, 2);
  });

  await test('401/403 在 /direct 阶段立即终止，不发多余 HEAD', async () => {
    for (const [status, body] of [[401, { ok: false, error: 'unauthorized' }], [403, { ok: false, error: 'forbidden' }]] as const) {
      let calls = 0;
      const meta = await fetchAttachmentMetadata({
        serverUrl: HUB,
        token: CFG_A.token,
        fileId: 'deadbeef12345678',
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse(body, status);
        },
      });
      assert.equal(calls, 1);
      assert.equal(meta?.source, 'miss');
      assert.equal(meta?.notFound, true);
    }
  });

  await test('parseContentDispositionFilename 支持 RFC 5987 中文/空格、引号转义与路径清洗', () => {
    assert.equal(
      parseContentDispositionFilename(`attachment; filename="fallback.pdf"; filename*=UTF-8''${encodeURIComponent('2026 Q4 季度报告.pdf')}`),
      '2026 Q4 季度报告.pdf',
    );
    assert.equal(
      parseContentDispositionFilename("attachment; filename*=utf-8'zh-CN'%E6%88%AA%E5%9B%BE.png"),
      '截图.png',
    );
    assert.equal(parseContentDispositionFilename('attachment; filename="notes \\"v2\\".md"'), 'notes "v2".md');
    assert.equal(parseContentDispositionFilename('attachment; filename=../../etc/passwd.txt'), 'passwd.txt');
    assert.equal(parseContentDispositionFilename('attachment; filename=..'), undefined);
    assert.equal(parseContentDispositionFilename('inline'), undefined);
  });

  await test('图片裸引用补齐后切换为缩略图预览与图库项（携带真实文件名与扩展名）', () => {
    const bare = makeBareView('01f264e9a1b2c3d4');
    assert.equal(bare.isImage, false);

    // 1. 有真实图片原名
    const withName = mergeAttachmentWithMetadata(bare, {
      fileId: '01f264e9a1b2c3d4',
      name: '实机截图.png',
      mime: 'image/png',
      size: 123456,
      source: 'direct',
      resolvedAt: Date.now(),
    });
    assert.equal(withName.isImage, true);
    assert.equal(withName.name, '实机截图.png');
    assert.equal(withName.mime, 'image/png');
    assert.equal(withName.size, 123456);
    const galleryItem = viewerImageFor(withName, { os: 'web', tauri: true });
    assert.ok(galleryItem);
    assert.equal(galleryItem.name, '实机截图.png');
    assert.equal(galleryItem.mime, 'image/png');

    // 2. 服务端无原名（或仅返回 fileId 占位）但有 image/jpeg MIME → 仍升级为图片缩略图并补 .jpg 扩展名
    const noNameImg = mergeAttachmentWithMetadata(bare, {
      fileId: '01f264e9a1b2c3d4',
      name: '01f264e9a1b2c3d4.jpg',
      mime: 'image/jpeg',
      size: 65432,
      source: 'direct',
      resolvedAt: Date.now(),
    });
    assert.equal(noNameImg.isImage, true);
    assert.match(noNameImg.name, /\.jpg$/i);
    assert.equal(noNameImg.name.includes('01f264e9'), false);
  });

  await test('非图片裸引用补齐真实文件名/扩展名/MIME 图标，缺失文件名时按 MIME 补后缀', () => {
    const bare = makeBareView('01f264e9a1b2c3d4');

    // 1. 真实中文原名 + 扩展名
    const ppt = mergeAttachmentWithMetadata(bare, {
      fileId: '01f264e9a1b2c3d4',
      name: '架构汇报.pptx',
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      size: 20480,
      source: 'direct',
      resolvedAt: Date.now(),
    });
    assert.equal(ppt.isImage, false);
    assert.equal(ppt.name, '架构汇报.pptx');
    assert.equal(filePresentation(ppt.name, ppt.mime).badge, 'PPT');
    assert.equal(filePresentation(ppt.name, ppt.mime).extension, '.pptx');

    // 2. 服务端只有 MIME（application/pdf）无原名 → 文件.pdf + PDF 图标
    const pdfFallback = mergeAttachmentWithMetadata(bare, {
      fileId: '01f264e9a1b2c3d4',
      mime: 'application/pdf',
      size: 4096,
      source: 'head',
      resolvedAt: Date.now(),
    });
    assert.equal(pdfFallback.isImage, false);
    assert.match(pdfFallback.name, /\.pdf$/i);
    assert.equal(filePresentation(pdfFallback.name, pdfFallback.mime).badge, 'PDF');

    // 3. 服务端返回无后缀真名 + MIME → 自动拼后缀
    const extlessName = mergeAttachmentWithMetadata(bare, {
      fileId: '01f264e9a1b2c3d4',
      name: '季度总结',
      mime: 'application/pdf',
      size: 8192,
      source: 'direct',
      resolvedAt: Date.now(),
    });
    assert.equal(extlessName.name, '季度总结.pdf');

    // 4. Markdown 链接给出可读标题但无后缀，服务端仅存 id.pdf → 保留可读标题并补 .pdf
    const mdLink = makeBareView('01f264e9a1b2c3d4', { name: '部署方案', bareRef: false, fromText: true });
    const mdMerged = mergeAttachmentWithMetadata(mdLink, {
      fileId: '01f264e9a1b2c3d4',
      name: '01f264e9a1b2c3d4.pdf',
      mime: 'application/pdf',
      size: 1024,
      source: 'direct',
      resolvedAt: Date.now(),
    });
    assert.equal(mdMerged.name, '部署方案.pdf');

    // 5. 音频 / 视频裸引用自动识别对应播放器类别
    const audio = mergeAttachmentWithMetadata(bare, {
      fileId: '01f264e9a1b2c3d4',
      name: '语音说明.mp3',
      mime: 'audio/mpeg',
      size: 9000,
      source: 'direct',
      resolvedAt: Date.now(),
    });
    assert.equal(audio.isAudio, true);
    assert.equal(audio.isImage, false);

    // 6. 查无结果（miss）→ 原样保留兜底不崩溃
    const missed = mergeAttachmentWithMetadata(bare, {
      fileId: '01f264e9a1b2c3d4',
      source: 'miss',
      resolvedAt: Date.now(),
    });
    assert.equal(missed, bare);
  });

  await test('内存并发去重与缓存命中 + 已完整结构化 meta.attachments 零多余请求', async () => {
    const completeStructured: EnrichableAttachmentView = {
      key: 'a1b2c3d4e5f6a7b8',
      name: 'already-complete.pdf',
      mime: 'application/pdf',
      size: 4096,
      isImage: false,
      needsAuth: true,
    };
    assert.equal(needsAttachmentMetadata(completeStructured), false);
    assert.equal(needsAttachmentMetadata(makeBareView('01f264e9a1b2c3d4')), true);
    assert.equal(needsAttachmentMetadata({ ...completeStructured, name: 'noext', mime: 'application/octet-stream' }), true);
    assert.equal(needsAttachmentMetadata({ ...completeStructured, needsAuth: false }), false);

    let fetchCount = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const fetcher: MetadataFetchLike = async () => {
      fetchCount += 1;
      await gate;
      return jsonResponse({ ok: true, mode: 'hub', name: 'dedupe.png', mime: 'image/png', size: 777 });
    };

    let notified = 0;
    const unsub = subscribeAttachmentMetadata(() => { notified += 1; });
    try {
      const p1 = ensureAttachmentMetadata({ cfg: CFG_A, fileId: '01f264e9a1b2c3d4', fetchImpl: fetcher });
      const p2 = ensureAttachmentMetadata({ cfg: CFG_A, fileId: '01f264e9a1b2c3d4', fetchImpl: fetcher });
      const p3 = prefetchAttachmentMetadata({
        cfg: CFG_A,
        items: [{ fileId: '01f264e9a1b2c3d4' }, { fileId: '01f264e9a1b2c3d4' }],
        fetchImpl: fetcher,
      });
      assert.equal(fetchCount, 1);
      release();
      const [r1, r2] = await Promise.all([p1, p2, p3]);
      assert.equal(fetchCount, 1);
      assert.equal(r1?.name, 'dedupe.png');
      assert.equal(r2?.name, 'dedupe.png');
      assert.equal(notified, 1);

      // 再次查询直接命中缓存，零请求
      const r3 = await ensureAttachmentMetadata({ cfg: CFG_A, fileId: '01f264e9a1b2c3d4', fetchImpl: fetcher });
      assert.equal(fetchCount, 1);
      assert.equal(r3?.name, 'dedupe.png');

      const enriched = applyAttachmentMetadata([makeBareView('01f264e9a1b2c3d4')], attachmentMetadataScope(CFG_A));
      assert.equal(enriched[0].isImage, true);
      assert.equal(enriched[0].name, 'dedupe.png');
    } finally {
      unsub();
    }
  });

  await test('切账号 / 切网络 / 登出严格隔离与清空缓存，丢弃在途晚到旧响应', async () => {
    const scopeA = attachmentMetadataScope(CFG_A);
    const scopeB = attachmentMetadataScope(CFG_B);
    const scopeANet2 = attachmentMetadataScope(CFG_A_NET2);
    assert.notEqual(scopeA, scopeB);
    assert.notEqual(scopeA, scopeANet2);

    // 账号 A 解析写入缓存后，账号 B 与网络 B 均不可见
    await ensureAttachmentMetadata({
      cfg: CFG_A,
      fileId: '01f264e9a1b2c3d4',
      fetchImpl: async () => jsonResponse({ ok: true, mode: 'hub', name: 'alice-secret.png', mime: 'image/png', size: 500 }),
    });
    assert.equal(applyAttachmentMetadata([makeBareView('01f264e9a1b2c3d4')], scopeA)[0].name, 'alice-secret.png');
    assert.equal(applyAttachmentMetadata([makeBareView('01f264e9a1b2c3d4')], scopeB)[0].name, '文件 01f264e9…');
    assert.equal(applyAttachmentMetadata([makeBareView('01f264e9a1b2c3d4')], scopeANet2)[0].name, '文件 01f264e9…');

    // 在途请求遇 clearSwrMemoryCaches()（登出/切账号）必须立刻清空并丢弃晚到响应
    let resolveSlow!: () => void;
    const slowGate = new Promise<void>(r => { resolveSlow = r; });
    const pending = ensureAttachmentMetadata({
      cfg: CFG_A,
      fileId: '99887766aabbccdd',
      fetchImpl: async () => {
        await slowGate;
        return jsonResponse({ ok: true, mode: 'hub', name: 'late-leak.pdf', mime: 'application/pdf', size: 99 });
      },
    });
    clearSwrMemoryCaches();
    assert.equal(getAttachmentMetadataCacheStatsForTest().entries, 0);
    assert.equal(applyAttachmentMetadata([makeBareView('01f264e9a1b2c3d4')], scopeA)[0].name, '文件 01f264e9…');
    resolveSlow();
    const lateResult = await pending;
    assert.equal(lateResult, null);
    assert.equal(getAttachmentMetadataCacheStatsForTest().entries, 0);

    // 单作用域 stopScopeWork 只清目标网络/账号，不影响其他窗口/账号缓存
    await ensureAttachmentMetadata({
      cfg: CFG_A,
      fileId: '1111222233334444',
      fetchImpl: async () => jsonResponse({ ok: true, mode: 'hub', name: 'a.pdf', mime: 'application/pdf', size: 10 }),
    });
    await ensureAttachmentMetadata({
      cfg: CFG_B,
      fileId: '1111222233334444',
      fetchImpl: async () => jsonResponse({ ok: true, mode: 'hub', name: 'b.pdf', mime: 'application/pdf', size: 20 }),
    });
    stopScopeWork({ serverUrl: CFG_A.serverUrl, token: CFG_A.token, networkId: CFG_A.networkId, profileId: CFG_A.profileId });
    assert.equal(applyAttachmentMetadata([makeBareView('1111222233334444')], scopeA)[0].name, '文件 11112222…');
    assert.equal(applyAttachmentMetadata([makeBareView('1111222233334444')], scopeB)[0].name, 'b.pdf');
  });

  await test('同源安全边界：拒绝外站 URL / 错误端口 / 伪造主机名 / 路径穿越，绝不向外部 URL 泄露 token', async () => {
    const evilInputs = [
      'https://evil.test/api/files/01f264e9a1b2c3d4',
      'http://hub.example.test:8443/api/files/01f264e9a1b2c3d4', // scheme mismatch
      'https://hub.example.test:9999/api/files/01f264e9a1b2c3d4', // port mismatch
      'https://hub.example.test.evil.com/api/files/01f264e9a1b2c3d4',
      'https://hub.example.test@evil.com/api/files/01f264e9a1b2c3d4',
      '//evil.test/api/files/01f264e9a1b2c3d4',
    ];

    for (const url of evilInputs) {
      assert.equal(extractSameOriginHubFileId(url, HUB), null, `should reject ${url}`);
      assert.equal(buildSameOriginFileMetadataUrls(HUB, '01f264e9a1b2c3d4', url), null, `metadata url should reject ${url}`);
    }

    // 路径穿越与非法 fileId 全部拒绝
    for (const badId of ['../secret', 'a/b', 'short', 'id?x=1', 'id#frag', 'has space']) {
      assert.equal(buildSameOriginFileMetadataUrls(HUB, badId), null, `should reject bad id ${badId}`);
    }

    // 正文解析测试：同源相对/绝对路径允许，外站 URL（含中文冒号前缀、裸域名、Markdown 链接）全部拒收
    const mixedText = [
      '同源相对：/api/files/01f264e9a1b2c3d4',
      `同源绝对：${HUB}/api/files/2222333344445555`,
      '外站绝对：https://evil.test/api/files/aaaaaaaaaaaaaaaa',
      '外站协议相对：//evil.test/api/files/bbbbbbbbbbbbbbbb',
      '外站裸域：evil.test/api/files/cccccccccccccccc',
      '外站链接：[点我](https://evil.test/api/files/dddddddddddddddd)',
      `同源链接：[设计图](${HUB}/api/files/6666777788889999)`,
    ].join('\n');
    const refs: ParsedAttachmentRef[] = parseAttachmentRefs(mixedText, HUB);
    assert.deepEqual(refs.map(r => r.fileId), ['6666777788889999', '01f264e9a1b2c3d4', '2222333344445555']);

    // 外站 sourceUrl 调用 ensureAttachmentMetadata 必须零网络请求（token 零泄漏）
    let leakedCalls = 0;
    const res = await ensureAttachmentMetadata({
      cfg: CFG_A,
      fileId: '01f264e9a1b2c3d4',
      sourceUrl: 'https://evil.test/api/files/01f264e9a1b2c3d4',
      fetchImpl: async () => {
        leakedCalls += 1;
        return jsonResponse({ ok: true });
      },
    });
    assert.equal(res, null);
    assert.equal(leakedCalls, 0);
  });

  await test('源码接线守卫：ChatScreen 与 ScheduleRunResult 均接入元数据补齐与同源解析', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const chat = fs.readFileSync(path.join(repoRoot, 'src/ChatScreen.tsx'), 'utf8');
    const sched = fs.readFileSync(path.join(repoRoot, 'src/ScheduleRunResult.tsx'), 'utf8');
    assert.match(chat, /applyAttachmentMetadata/);
    assert.match(chat, /prefetchAttachmentMetadata/);
    assert.match(chat, /needsAttachmentMetadata/);
    assert.match(chat, /subscribeAttachmentMetadata/);
    assert.match(chat, /parseAttachmentRefs\(text, serverUrl\)/);
    assert.match(sched, /applyAttachmentMetadata/);
    assert.match(sched, /prefetchAttachmentMetadata/);
  });

  console.log(`\nattachment-metadata.test.ts: ${passed} passed`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
