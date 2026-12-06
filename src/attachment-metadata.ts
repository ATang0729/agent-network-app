// #5916 — 裸文件引用 / 缺失扩展名附件的 Hub 元数据解析与作用域隔离缓存。
//
// 安全与协议边界（纯逻辑，不 import react-native，可直接 bun 单测）：
// 1. 严格同源守卫：仅允许向当前登录 Hub 的同源 `/api/files/:id/direct`（优先）或 `HEAD /api/files/:id`
//    （旧 Hub 兜底）发请求，绝不向外部任意 URL 发送 Bearer token，绝不跟随 302 下载文件体。
// 2. 零文件体下载：元数据补齐只读 `/direct` JSON（name / mime / size）或 `HEAD` 响应头
//    （Content-Disposition RFC 5987 filename* / filename、Content-Type、Content-Length），
//    绝不回落到 `GET /api/files/:id` 拉取文件字节，也不读取 `/direct` 返回的预签名下载 URL。
// 3. 内存去重与有界 LRU 缓存：并发相同 (scope, fileId) 共享单次请求；切账号 / 切网络 / 登出
//    通过 `swr-cache` 钩子自动清空缓存并递增代数丢弃晚到响应，零串号。

import { attachmentCacheScope, extOf, mimeFromName } from './attach-download';
import { attachmentDisplayName, extensionForMime, normalizeMimeType } from './attachment-display';
import { isPlayableAudio } from './attachment-audio-model';
import { registerClearMemoryCacheHook, registerStopScopeHook } from './swr-cache';

const VALID_FILE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_METADATA_CACHE_ENTRIES = 512;
const MISS_RETRY_TTL_MS = 30_000;
const NOT_FOUND_TTL_MS = 5 * 60_000;
const DEFAULT_PREFETCH_CONCURRENCY = 4;

export type MetadataFetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface AttachmentMetadataConfig {
  serverUrl: string;
  token: string;
  networkId?: string | null;
  profileId?: string | null;
}

export interface ResolvedAttachmentMetadata {
  fileId: string;
  name?: string;
  mime?: string;
  size?: number;
  source: 'direct' | 'head' | 'miss';
  notFound?: boolean;
  resolvedAt: number;
}

export interface EnrichableAttachmentView {
  key: string;
  name: string;
  isImage: boolean;
  isVideo?: boolean;
  isAudio?: boolean;
  uri?: string;
  needsAuth?: boolean;
  mime?: string;
  size?: number;
  fromText?: boolean;
  bareRef?: boolean;
}

const GENERIC_STUB_RE = /^(?:文件|图片|File|Image)(?:\s+[A-Za-z0-9_-]{6,}…)?$/i;

function sanitizeHeaderFilename(raw: string): string | undefined {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  if (!cleaned) return undefined;
  const base = cleaned.split(/[\\/]/).pop()?.trim() ?? '';
  if (!base || base === '.' || base === '..') return undefined;
  return base;
}

function isIdStubFilename(name: string, fileId: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (trimmed === fileId) return true;
  const ext = extOf(trimmed);
  if (ext && trimmed.slice(0, -ext.length) === fileId) return true;
  if (fileId.length >= 8 && trimmed === `${fileId.slice(0, 8)}…`) return true;
  return false;
}

export function isGenericOrExtensionlessName(name: string, fileId: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (GENERIC_STUB_RE.test(trimmed)) return true;
  if (isIdStubFilename(trimmed, fileId)) return true;
  return !extOf(trimmed);
}

/**
 * 解析 HTTP `Content-Disposition` 响应头里的文件名：
 * - 优先取 RFC 5987 `filename*=UTF-8''...`（支持中文与空格）；
 * - 缺失时回落 `filename="..."` / `filename=...`；
 * - 去除目录分隔符与控制字符。
 */
export function parseContentDispositionFilename(headerValue: string | null | undefined): string | undefined {
  if (!headerValue || typeof headerValue !== 'string') return undefined;

  // 1. RFC 5987: filename*=UTF-8''%E4%B8%AD%E6%96%87.pptx（支持可选语言标签与引号包裹）
  const extMatch = headerValue.match(/filename\*\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
  if (extMatch) {
    const raw = (extMatch[1] ?? extMatch[2] ?? '').trim();
    const parts = raw.split("'");
    const encoded = parts.length >= 3 ? parts.slice(2).join("'") : raw;
    let decoded = encoded;
    try {
      decoded = decodeURIComponent(encoded);
    } catch {
      /* keep raw slice when malformed percent sequence */
    }
    const safe = sanitizeHeaderFilename(decoded);
    if (safe) return safe;
  }

  // 2. Quoted filename="..."
  const quotedMatch = headerValue.match(/(?:^|[;\s])filename\s*=\s*"((?:\\.|[^"\\])*)"/i);
  if (quotedMatch) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, '$1');
    const safe = sanitizeHeaderFilename(unescaped);
    if (safe) return safe;
  }

  // 3. Unquoted token filename=report.pdf
  const bareMatch = headerValue.match(/(?:^|[;\s])filename\s*=\s*([^;\r\n"]+)/i);
  if (bareMatch) {
    const safe = sanitizeHeaderFilename(bareMatch[1]);
    if (safe) return safe;
  }

  return undefined;
}

function normalizeHubBase(serverUrl: string): { origin: string; basePath: string; baseUrl: string } | null {
  const trimmed = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return {
      origin: parsed.origin,
      basePath,
      baseUrl: `${parsed.origin}${basePath}`,
    };
  } catch {
    return null;
  }
}

/**
 * 严格按同源 Hub 地址构造 `/api/files/:id/direct` 与 `HEAD /api/files/:id` URL。
 * 若传入 `sourceUrl`，会额外核验其 origin 与路径完全属于当前 Hub，绝不向外部 URL 泄露 token。
 */
export function buildSameOriginFileMetadataUrls(
  serverUrl: string,
  fileId: string,
  sourceUrl?: string,
): { directUrl: string; headUrl: string; origin: string } | null {
  const cleanId = typeof fileId === 'string' ? fileId.trim() : '';
  if (!VALID_FILE_ID.test(cleanId)) return null;
  const hub = normalizeHubBase(serverUrl);
  if (!hub) return null;

  if (sourceUrl !== undefined) {
    const raw = sourceUrl.trim();
    if (!raw) return null;
    if (raw.startsWith('/') && !raw.startsWith('//')) {
      const m = raw.match(/^\/api\/files\/([A-Za-z0-9_-]{8,64})(?:[?#].*)?$/);
      if (!m || m[1] !== cleanId) return null;
    } else {
      let parsed: URL;
      try {
        const candidate = raw.startsWith('//') ? `${new URL(hub.origin).protocol}${raw}` : raw;
        parsed = new URL(candidate);
      } catch {
        return null;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.origin !== hub.origin) return null;
      const expectedPath = `${hub.basePath}/api/files/${encodeURIComponent(cleanId)}`;
      const decodedPath = (() => {
        try { return decodeURIComponent(parsed.pathname); } catch { return ''; }
      })();
      if (parsed.pathname !== expectedPath && decodedPath !== `${hub.basePath}/api/files/${cleanId}`) {
        return null;
      }
    }
  }

  const encodedId = encodeURIComponent(cleanId);
  return {
    directUrl: `${hub.baseUrl}/api/files/${encodedId}/direct`,
    headUrl: `${hub.baseUrl}/api/files/${encodedId}`,
    origin: hub.origin,
  };
}

function isConcreteMime(mime?: string): boolean {
  const m = normalizeMimeType(mime);
  return Boolean(m && m !== 'application/octet-stream' && m !== 'image/*' && m !== '*/*');
}

function resolveBestMime(rawMime: unknown, name?: string): string | undefined {
  const cleaned = normalizeMimeType(rawMime);
  if (isConcreteMime(cleaned)) return cleaned;
  const fromName = mimeFromName(name);
  if (fromName) return fromName;
  return cleaned || undefined;
}

function parseContentLength(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/**
 * 仅查询文件元数据（优先 Hub `/direct` JSON 描述符，旧 Hub 回退 `HEAD /api/files/:id`）。
 * 绝不下载文件体，绝不跟随 302 跳转，绝不访问外部预签名 URL。
 */
export async function fetchAttachmentMetadata(opts: {
  serverUrl: string;
  token: string;
  fileId: string;
  sourceUrl?: string;
  fetchImpl: MetadataFetchLike;
  now?: () => number;
}): Promise<ResolvedAttachmentMetadata | null> {
  const now = opts.now ?? (() => Date.now());
  const token = opts.token.trim();
  if (!token) return null;
  const urls = buildSameOriginFileMetadataUrls(opts.serverUrl, opts.fileId, opts.sourceUrl);
  if (!urls) return null;

  const cleanId = opts.fileId.trim();
  const authHeaders = { Authorization: `Bearer ${token}` };

  // 1. 优先查 `/api/files/:id/direct` 元数据 JSON（不拉取文件体，也不访问返回的预签名 URL）
  let shouldFallbackToHead = false;
  try {
    const res = await opts.fetchImpl(urls.directUrl, {
      method: 'GET',
      headers: { ...authHeaders, Accept: 'application/json' },
      redirect: 'manual',
    });
    const ct = normalizeMimeType(res.headers?.get?.('content-type'));
    if (res.status === 200 && ct.includes('application/json')) {
      const body: any = await res.json().catch(() => null);
      if (body && body.ok === true) {
        const rawName = typeof body.name === 'string' ? sanitizeHeaderFilename(body.name) : undefined;
        const mime = resolveBestMime(body.mime, rawName);
        const size = typeof body.size === 'number' && Number.isFinite(body.size) && body.size >= 0
          ? Math.floor(body.size)
          : undefined;
        return {
          fileId: cleanId,
          ...(rawName ? { name: rawName } : {}),
          ...(mime ? { mime } : {}),
          ...(size !== undefined ? { size } : {}),
          source: 'direct',
          resolvedAt: now(),
        };
      }
      shouldFallbackToHead = true;
    } else if (res.status === 401 || res.status === 403) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { fileId: cleanId, source: 'miss', notFound: true, resolvedAt: now() };
    } else if (res.status === 404 && ct.includes('application/json')) {
      const body: any = await res.json().catch(() => null);
      if (body && body.error === 'not_found') {
        return { fileId: cleanId, source: 'miss', notFound: true, resolvedAt: now() };
      }
      shouldFallbackToHead = true;
    } else {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      // 400 (老 Hub 把 `<id>/direct` 判 bad_file_id) / 404 (非 JSON) / 405 / 501 等回退 HEAD
      shouldFallbackToHead = res.status === 400 || res.status === 404 || res.status === 405 || res.status === 501 || res.status === 302;
    }
  } catch {
    shouldFallbackToHead = true;
  }

  if (!shouldFallbackToHead) {
    return { fileId: cleanId, source: 'miss', resolvedAt: now() };
  }

  // 2. 旧 Hub 兜底：仅发 `HEAD /api/files/:id`（redirect: 'manual' 绝不跟随 302 或下载文件体）
  try {
    const res = await opts.fetchImpl(urls.headUrl, {
      method: 'HEAD',
      headers: authHeaders,
      redirect: 'manual',
    });
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return { fileId: cleanId, source: 'miss', notFound: true, resolvedAt: now() };
    }
    if ((res.status >= 200 && res.status < 300) || res.status === 302) {
      const name = parseContentDispositionFilename(res.headers?.get?.('content-disposition'));
      const mime = resolveBestMime(res.headers?.get?.('content-type'), name);
      const size = parseContentLength(res.headers?.get?.('content-length'));
      if (name || isConcreteMime(mime) || size !== undefined) {
        return {
          fileId: cleanId,
          ...(name ? { name } : {}),
          ...(mime ? { mime } : {}),
          ...(size !== undefined ? { size } : {}),
          source: 'head',
          resolvedAt: now(),
        };
      }
    }
  } catch {
    /* network failure → miss */
  }

  return { fileId: cleanId, source: 'miss', resolvedAt: now() };
}

/**
 * 判断某个附件视图是否需要补齐元数据：
 * - 结构化 `meta.attachments` 若已具备带后缀真实文件名 + 明确 MIME + 大小，零请求；
 * - 正文裸链接 / Markdown 链接 / 缺失后缀 / 缺失或泛化 MIME 才触发一次去重元数据查询。
 */
export function needsAttachmentMetadata(view: Pick<EnrichableAttachmentView, 'key' | 'name' | 'mime' | 'size' | 'needsAuth' | 'fromText' | 'bareRef'>): boolean {
  if (!view.needsAuth) return false;
  if (!VALID_FILE_ID.test(view.key)) return false;
  if (view.bareRef || view.fromText) return true;
  if (isGenericOrExtensionlessName(view.name, view.key)) return true;
  if (!isConcreteMime(view.mime)) return true;
  return false;
}

const isImageAttachmentMeta = (name?: string, mime?: string): boolean =>
  normalizeMimeType(mime).startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif|avif|bmp)$/i.test(name ?? '');

const isVideoAttachmentMeta = (name?: string, mime?: string): boolean =>
  normalizeMimeType(mime).startsWith('video/') || /\.(mp4|mov|webm|mkv)$/i.test(name ?? '');

/**
 * 将 Hub 返回的文件元数据合并到现有附件视图：
 * - 优先采用真实原文件名（中文/含空格原样保留）；
 * - 原名无后缀或缺失时按 MIME / 回退扩展名补齐扩展名；
 * - 若识别为 `image/*`（或图片扩展名），切换 `isImage = true` 走缩略图预览与图库；
 * - 若查无结果（miss），保留原占位名，不破坏已有降级展示。
 */
export function mergeAttachmentWithMetadata<T extends EnrichableAttachmentView>(
  view: T,
  meta: ResolvedAttachmentMetadata | null | undefined,
): T {
  if (!meta || meta.source === 'miss') return view;

  const metaName = meta.name?.trim() || '';
  const metaHasRealName = Boolean(metaName && !GENERIC_STUB_RE.test(metaName) && !isIdStubFilename(metaName, view.key));
  const metaExt = extOf(metaName);

  const viewName = view.name.trim();
  const viewHasRealName = Boolean(viewName && !GENERIC_STUB_RE.test(viewName) && !isIdStubFilename(viewName, view.key));

  // 先确定最准确的 MIME（优先 Hub 明确 MIME，再从真实文件名扩展名推导，最后保留原明确 MIME）
  const concreteMetaMime = isConcreteMime(meta.mime) ? normalizeMimeType(meta.mime) : undefined;
  const concreteViewMime = isConcreteMime(view.mime) ? normalizeMimeType(view.mime) : undefined;
  const resolvedMime =
    concreteMetaMime
    ?? mimeFromName(metaName)
    ?? concreteViewMime
    ?? mimeFromName(viewName)
    ?? (meta.mime ? normalizeMimeType(meta.mime) : undefined)
    ?? view.mime;

  const inferredExt = extensionForMime(resolvedMime) || metaExt;

  let nextName = view.name;
  if (metaHasRealName) {
    nextName = !extOf(metaName) && inferredExt ? `${metaName}${inferredExt}` : metaName;
  } else if (viewHasRealName) {
    nextName = !extOf(viewName) && inferredExt ? `${viewName}${inferredExt}` : viewName;
  } else if (isConcreteMime(resolvedMime)) {
    nextName = attachmentDisplayName('', resolvedMime);
    if (!extOf(nextName) && metaExt) nextName = `${nextName}${metaExt}`;
  } else if (metaExt) {
    nextName = `${attachmentDisplayName('', '')}${metaExt}`;
  }

  const nextSize = typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size >= 0
    ? meta.size
    : view.size;
  const nextIsImage = isImageAttachmentMeta(nextName, resolvedMime);
  const nextIsVideo = isVideoAttachmentMeta(nextName, resolvedMime);
  const nextIsAudio = isPlayableAudio(nextName, resolvedMime);

  if (
    nextName === view.name
    && resolvedMime === view.mime
    && nextSize === view.size
    && nextIsImage === view.isImage
    && nextIsVideo === Boolean(view.isVideo)
    && nextIsAudio === Boolean(view.isAudio)
  ) {
    return view;
  }

  return {
    ...view,
    name: nextName,
    mime: resolvedMime,
    size: nextSize,
    isImage: nextIsImage,
    isVideo: nextIsVideo,
    isAudio: nextIsAudio,
  };
}

// ── 作用域隔离 LRU 缓存 + 并发去重 + 切账号/切网络/登出清理 ──

const metadataCache = new Map<string, ResolvedAttachmentMetadata>();
const inFlightRequests = new Map<string, Promise<ResolvedAttachmentMetadata | null>>();
const listeners = new Set<() => void>();
let cacheVersion = 0;
let cacheGeneration = 0;

function notifyMetadataListeners(): void {
  cacheVersion += 1;
  for (const fn of listeners) {
    try { fn(); } catch { /* listener error isolated */ }
  }
}

export function subscribeAttachmentMetadata(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getAttachmentMetadataVersion(): number {
  return cacheVersion;
}

export function attachmentMetadataScope(cfg: AttachmentMetadataConfig): string {
  const cred = attachmentCacheScope(cfg.serverUrl, cfg.token);
  const net = cfg.networkId?.trim() ?? '';
  const profile = cfg.profileId?.trim() ?? '';
  return `${profile}|${net}|${cred}`;
}

function cacheKeyOf(scope: string, fileId: string): string {
  return `${scope}::${fileId}`;
}

function putBoundedCache(key: string, value: ResolvedAttachmentMetadata): void {
  metadataCache.delete(key);
  metadataCache.set(key, value);
  while (metadataCache.size > MAX_METADATA_CACHE_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest === undefined) break;
    metadataCache.delete(oldest);
  }
}

function isCacheEntryFresh(entry: ResolvedAttachmentMetadata, now: number): boolean {
  if (entry.source !== 'miss') return true;
  const ttl = entry.notFound ? NOT_FOUND_TTL_MS : MISS_RETRY_TTL_MS;
  return now - entry.resolvedAt < ttl;
}

export function peekAttachmentMetadata(
  scope: string,
  fileId: string,
  now = Date.now(),
): ResolvedAttachmentMetadata | null {
  if (!scope || !fileId) return null;
  const key = cacheKeyOf(scope, fileId);
  const hit = metadataCache.get(key);
  if (!hit) return null;
  if (!isCacheEntryFresh(hit, now)) {
    metadataCache.delete(key);
    return null;
  }
  metadataCache.delete(key);
  metadataCache.set(key, hit);
  return hit;
}

export function applyAttachmentMetadata<T extends EnrichableAttachmentView>(
  views: readonly T[],
  scope: string,
  now = Date.now(),
): T[] {
  if (!views.length || !scope) return views as T[];
  let changed = false;
  const out = views.map(v => {
    if (!v.needsAuth) return v;
    const meta = peekAttachmentMetadata(scope, v.key, now);
    const merged = mergeAttachmentWithMetadata(v, meta);
    if (merged !== v) changed = true;
    return merged;
  });
  return changed ? out : (views as T[]);
}

export function ensureAttachmentMetadata(opts: {
  cfg: AttachmentMetadataConfig;
  fileId: string;
  sourceUrl?: string;
  fetchImpl: MetadataFetchLike;
  now?: () => number;
}): Promise<ResolvedAttachmentMetadata | null> {
  const nowFn = opts.now ?? (() => Date.now());
  const cleanId = opts.fileId.trim();
  if (!VALID_FILE_ID.test(cleanId) || !opts.cfg.serverUrl.trim() || !opts.cfg.token.trim()) {
    return Promise.resolve(null);
  }
  // 校验 sourceUrl 同源，非法外链直接短路，不建缓存项也不发请求
  if (opts.sourceUrl !== undefined && !buildSameOriginFileMetadataUrls(opts.cfg.serverUrl, cleanId, opts.sourceUrl)) {
    return Promise.resolve(null);
  }

  const scope = attachmentMetadataScope(opts.cfg);
  const cached = peekAttachmentMetadata(scope, cleanId, nowFn());
  if (cached) return Promise.resolve(cached);

  const key = cacheKeyOf(scope, cleanId);
  const existing = inFlightRequests.get(key);
  if (existing) return existing;

  const gen = cacheGeneration;
  const promise = fetchAttachmentMetadata({
    serverUrl: opts.cfg.serverUrl,
    token: opts.cfg.token,
    fileId: cleanId,
    sourceUrl: opts.sourceUrl,
    fetchImpl: opts.fetchImpl,
    now: nowFn,
  })
    .then(result => {
      const stillTracked = inFlightRequests.get(key) === promise;
      if (stillTracked) {
        inFlightRequests.delete(key);
      }
      // 切账号 / 切网络 / 登出或当前作用域已清空后，晚到的响应一律丢弃，绝不污染新账号缓存
      if (!stillTracked || gen !== cacheGeneration || !result) return null;
      putBoundedCache(key, result);
      if (result.source !== 'miss') {
        notifyMetadataListeners();
      }
      return result;
    })
    .catch(() => {
      if (inFlightRequests.get(key) === promise) {
        inFlightRequests.delete(key);
      }
      return null;
    });

  inFlightRequests.set(key, promise);
  return promise;
}

export async function prefetchAttachmentMetadata(opts: {
  cfg: AttachmentMetadataConfig;
  items: readonly { fileId: string; sourceUrl?: string }[];
  fetchImpl: MetadataFetchLike;
  concurrency?: number;
  now?: () => number;
}): Promise<void> {
  if (!opts.items.length) return;
  const unique: Array<{ fileId: string; sourceUrl?: string }> = [];
  const seen = new Set<string>();
  const scope = attachmentMetadataScope(opts.cfg);
  const nowFn = opts.now ?? (() => Date.now());

  for (const item of opts.items) {
    const cleanId = item.fileId.trim();
    if (!VALID_FILE_ID.test(cleanId) || seen.has(cleanId)) continue;
    seen.add(cleanId);
    if (peekAttachmentMetadata(scope, cleanId, nowFn())) continue;
    unique.push({ fileId: cleanId, sourceUrl: item.sourceUrl });
  }
  if (!unique.length) return;

  const limit = Math.max(1, Math.min(opts.concurrency ?? DEFAULT_PREFETCH_CONCURRENCY, unique.length));
  let cursor = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < unique.length) {
      const target = unique[cursor++];
      await ensureAttachmentMetadata({
        cfg: opts.cfg,
        fileId: target.fileId,
        sourceUrl: target.sourceUrl,
        fetchImpl: opts.fetchImpl,
        now: nowFn,
      });
    }
  });
  await Promise.all(workers);
}

/** 清空全部内存附件元数据缓存并阻断在途旧响应（登出 / 切账号 / 清本地数据时自动调用）。 */
export function clearAttachmentMetadataCache(): void {
  cacheGeneration += 1;
  const hadEntries = metadataCache.size > 0 || inFlightRequests.size > 0;
  metadataCache.clear();
  inFlightRequests.clear();
  if (hadEntries) notifyMetadataListeners();
}

/** 仅清空指定作用域（如切网络 / 单账号停用）下的附件元数据缓存。 */
export function clearAttachmentMetadataScope(cfg: AttachmentMetadataConfig): void {
  const scope = attachmentMetadataScope(cfg);
  const prefix = `${scope}::`;
  let removed = false;
  for (const key of Array.from(metadataCache.keys())) {
    if (key.startsWith(prefix)) {
      metadataCache.delete(key);
      removed = true;
    }
  }
  for (const key of Array.from(inFlightRequests.keys())) {
    if (key.startsWith(prefix)) {
      inFlightRequests.delete(key);
      removed = true;
    }
  }
  if (removed) {
    notifyMetadataListeners();
  }
}

export function getAttachmentMetadataCacheStatsForTest(): { entries: number; inFlight: number; generation: number } {
  return {
    entries: metadataCache.size,
    inFlight: inFlightRequests.size,
    generation: cacheGeneration,
  };
}

// 接入全局登出 / 切账号 / 切网络清理总线，无需修改 App.tsx 或 SettingsScreen.tsx
registerClearMemoryCacheHook(() => clearAttachmentMetadataCache());
registerStopScopeHook(cfg => clearAttachmentMetadataScope(cfg));
