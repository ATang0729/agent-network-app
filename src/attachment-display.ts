import { currentLanguage } from './i18n';

const FILE_ID = '[A-Za-z0-9_-]{8,64}';
const VALID_FILE_ID = new RegExp(`^${FILE_ID}$`);

export type ParsedAttachmentRef = {
  fileId: string;
  name: string;
  /** The legacy reply says "image" but often loses the concrete PNG/JPEG
   * MIME. The downloader can refine this from bytes; rendering must not wait. */
  mime?: string;
  size?: number;
  /** True when extracted from plain text / markdown rather than structured Hub `meta.attachments`. */
  fromText?: boolean;
  /** True when parsed from a bare `/api/files/<id>` reference without a user-supplied filename. */
  bareRef?: boolean;
};

/** hub 没给 `name` 时的兜底标题(#296 边界:以前退回 32 位 file_id,卡片上就是一串 hex)。
 *  口径:图片 →「图片」,其余 →「文件」;能从 mime 推出扩展名就带上,例如「文件.pdf」。
 *  只用 mime,不猜内容;推不出扩展名就只写「图片」/「文件」。 */
const MIME_EXTENSION: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/webm': '.weba',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/gzip': '.gz',
  'application/x-tar': '.tar',
  'application/x-7z-compressed': '.7z',
  'application/vnd.rar': '.rar',
  'application/json': '.json',
  'application/xml': '.xml',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/html': '.html',
  'text/csv': '.csv',
  'text/xml': '.xml',
  'text/yaml': '.yaml',
  'application/x-yaml': '.yaml',
};

export const normalizeMimeType = (mime: unknown): string =>
  typeof mime === 'string' ? mime.toLowerCase().split(';')[0].trim() : '';

export const extensionForMime = (mime: unknown): string => {
  const type = normalizeMimeType(mime);
  return type ? (MIME_EXTENSION[type] ?? '') : '';
};

/** 标题里不含内容的两个词,按当前语言取(界面语言切换后重新解析即生效)。 */
const GENERIC_TITLES: Record<string, { image: string; file: string }> = {
  zh: { image: '图片', file: '文件' },
  en: { image: 'Image', file: 'File' },
};
const genericTitles = () => GENERIC_TITLES[currentLanguage()] ?? GENERIC_TITLES.en;

export const attachmentDisplayName = (name: unknown, mime: unknown): string => {
  const given = typeof name === 'string' ? name.trim() : '';
  if (given) return given;
  const type = normalizeMimeType(mime);
  const ext = MIME_EXTENSION[type] ?? '';
  return (type.startsWith('image/') ? genericTitles().image : genericTitles().file) + ext;
};

/** Preserve the Hub's canonical `meta.attachments` fields rather than making
 * callers re-parse them into text. Malformed metadata is an empty attachment
 * set, never a reason to hide the surrounding message. */
/** #1823 —— agent 回复带的附件:hub 把它们写在任务行 meta_json.reply_attachments(不和提问者的
 *  attachments 混在一个键里)。旧 hub 没有这个键 → 空数组(回复附件仍只能靠正文里的 /api/files 引用)。 */
export const parseMetaReplyAttachmentRefs = (raw: unknown): ParsedAttachmentRef[] => parseMetaRefs(raw, 'reply_attachments');

export const parseMetaAttachmentRefs = (raw: unknown): ParsedAttachmentRef[] => parseMetaRefs(raw, 'attachments');

const parseMetaRefs = (raw: unknown, key: 'attachments' | 'reply_attachments'): ParsedAttachmentRef[] => {
  if (!raw) return [];
  try {
    const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!meta || typeof meta !== 'object' || !Array.isArray((meta as any)[key])) return [];
    return (meta as any)[key].flatMap((value: any) => {
      if (!value || value.type !== 'file' || typeof value.file_id !== 'string'
        || !VALID_FILE_ID.test(value.file_id)) return [];
      return [{
        fileId: value.file_id,
        name: attachmentDisplayName(value.name, value.mime),
        mime: typeof value.mime === 'string' ? value.mime : undefined,
        size: typeof value.size === 'number' ? value.size : undefined,
      }];
    });
  } catch {
    return [];
  }
};

/** #296 —— 主动消息只有附件时,气泡正文用「[图片]」/「[文件]」占位(否则那条消息连气泡都不存在);
 *  真画出附件卡片之后这行占位就是噪音。只认这两个与预览同源的字面量,正文别的任何内容都原样保留。 */
export const stripAttachmentPlaceholder = (text: string, hasAttachmentCards: boolean): string => {
  if (!hasAttachmentCards) return text;
  const trimmed = text.trim();
  return trimmed === '[图片]' || trimmed === '[文件]' ? '' : text;
};

/** Normalize both structured-link compatibility text and the legacy node
 * reply form into attachment records. New tasks use `meta.attachments`, but
 * task replies are still stored in a plain-text database column.
 *
 * Nodes currently emit:
 *
 *   图片 file_id: e697…
 *   取回: GET /api/files/e697… (需 Bearer)
 *
 * The previous parser saw only the GET, named it "文件 e697…", and selected
 * the generic-file renderer. The typed first line must win over that fallback. */
function parseHubOrigin(serverUrl?: string): { origin: string; basePath: string } | null {
  const raw = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    return { origin: parsed.origin, basePath: parsed.pathname.replace(/\/+$/, '') };
  } catch {
    return null;
  }
}

/**
 * Only allow relative `/api/files/<id>` paths or absolute URLs matching the
 * active Hub's exact origin (+ optional subpath prefix). Never turn external
 * hosts' `/api/files/<id>` links into authenticated Hub attachment lookups.
 */
export function extractSameOriginHubFileId(rawUrl: string, serverUrl?: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  // Relative path: `/api/files/<id>` (optional ?query / #hash), never protocol-relative `//host/...`
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const m = trimmed.match(new RegExp(`^\\/api\\/files\\/(${FILE_ID})(?:[?#].*)?$`));
    return m ? m[1] : null;
  }
  const hub = parseHubOrigin(serverUrl);
  if (!hub) return null;
  const candidate = trimmed.startsWith('//') ? `${new URL(hub.origin).protocol}${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.origin !== hub.origin) return null;
    const expectedPrefix = `${hub.basePath}/api/files/`;
    if (!parsed.pathname.startsWith(expectedPrefix)) return null;
    const rest = parsed.pathname.slice(expectedPrefix.length);
    if (!rest || rest.includes('/')) return null;
    let decoded = rest;
    try { decoded = decodeURIComponent(rest); } catch { return null; }
    return VALID_FILE_ID.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function isPrecededByExternalHost(text: string, slashIndex: number, serverUrl?: string): { allowed: boolean } {
  // Inspect immediate preceding URL token up to whitespace or delimiter.
  let start = slashIndex;
  while (start > 0 && !/[\s()[\]<>'"`「」『』【】（）,;，；。：]/.test(text[start - 1])) {
    start -= 1;
  }
  if (start === slashIndex) return { allowed: true };
  let prefix = text.slice(start, slashIndex);
  // Extract embedded URL scheme even after prefixes like `url=https://...` or `见:https://...`
  const schemeMatch = prefix.match(/(https?:\/\/[^\s]*)$/i);
  if (schemeMatch) {
    prefix = schemeMatch[1];
  } else {
    const protoRelIdx = prefix.indexOf('//');
    if (protoRelIdx >= 0) prefix = prefix.slice(protoRelIdx);
  }
  // Bare relative path directly preceded by non-URL prefix (e.g. `GET /api/files/...`, `path:/api/files/...`)
  if (!/^(?:https?:\/\/|\/\/)/i.test(prefix)) {
    // Reject `evil.com/api/files/...` without scheme too if prefix ends with a bare domain host
    const tailHost = prefix.replace(/^.*[:=]/, '');
    if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?$/.test(tailHost)) {
      return { allowed: false };
    }
    return { allowed: true };
  }
  const hub = parseHubOrigin(serverUrl);
  if (!hub) return { allowed: false };
  const normalizedPrefix = prefix.startsWith('//')
    ? `${new URL(hub.origin).protocol}${prefix}`
    : prefix;
  try {
    const parsed = new URL(`${normalizedPrefix}/api/files/placeholder`);
    if (parsed.origin !== hub.origin) return { allowed: false };
    if (parsed.pathname !== `${hub.basePath}/api/files/placeholder`) return { allowed: false };
    return { allowed: true };
  } catch {
    return { allowed: false };
  }
}

export const parseAttachmentRefs = (text: string, serverUrl?: string): ParsedAttachmentRef[] => {
  const out: ParsedAttachmentRef[] = [];
  const byId = new Map<string, number>();
  const push = (ref: ParsedAttachmentRef) => {
    const at = byId.get(ref.fileId);
    if (at === undefined) {
      byId.set(ref.fileId, out.length);
      out.push(ref);
      return;
    }
    const existing = out[at];
    if (!existing.mime && ref.mime) {
      out[at] = {
        ...ref,
        fromText: existing.fromText || ref.fromText,
        bareRef: existing.bareRef && ref.bareRef,
      };
    }
  };

  for (const m of text.matchAll(/(!?)\[([^\]]*)\]\(([^()\s]+)\)/g)) {
    const isMarkdownImage = m[1] === '!';
    const label = m[2].trim();
    const fileId = extractSameOriginHubFileId(m[3], serverUrl);
    if (!fileId) continue;
    const inferredImgMime = isMarkdownImage
      ? (label.match(/\.png$/i) ? 'image/png'
        : label.match(/\.jpe?g$/i) ? 'image/jpeg'
          : label.match(/\.gif$/i) ? 'image/gif'
            : label.match(/\.webp$/i) ? 'image/webp'
              : 'image/*')
      : undefined;
    push({
      fileId,
      name: label || (isMarkdownImage ? `图片 ${fileId.slice(0, 8)}…` : `文件 ${fileId.slice(0, 8)}…`),
      ...(inferredImgMime ? { mime: inferredImgMime } : {}),
      fromText: true,
      bareRef: !label,
    });
  }
  for (const m of text.matchAll(new RegExp(`^(?:\\s*(?:🖼️?\\s*)?)?(?:图片|图像|image)\\s+file[_ -]?id\\s*[:：]\\s*(${FILE_ID})(?:\\s+([^\\r\\n]+))?$`, 'gim'))) {
    const suppliedName = m[2]?.trim();
    push({
      fileId: m[1],
      name: suppliedName && /\.(?:png|jpe?g|gif|webp|heic)$/i.test(suppliedName)
        ? suppliedName
        : `图片 ${m[1].slice(0, 8)}…`,
      mime: suppliedName?.match(/\.png$/i) ? 'image/png'
        : suppliedName?.match(/\.jpe?g$/i) ? 'image/jpeg'
          : 'image/*',
      fromText: true,
      bareRef: !suppliedName,
    });
  }
  for (const m of text.matchAll(new RegExp(`\\/api\\/files\\/(${FILE_ID})(?![A-Za-z0-9_-]|\\/)`, 'g'))) {
    const idx = m.index ?? 0;
    if (!isPrecededByExternalHost(text, idx, serverUrl).allowed) continue;
    push({
      fileId: m[1],
      name: `文件 ${m[1].slice(0, 8)}…`,
      fromText: true,
      bareRef: true,
    });
  }
  return out;
};

/** Keep transport hints in the task payload for legacy runtimes, but never
 * expose Hub filesystem paths, raw file IDs, or authenticated GET instructions
 * as chat copy. The attachment card owns filename, retry, preview and download. */
/** 多图气泡已经用 3 列方格画出了这些图:再逐行列出「📎 附件 名字（image/…）」只是噪音
 *  (8 张图 = 8 行)。只删「名字在方格里」的那几行;文件行、别的文字原样保留。 */
export const hideGridImageLines = (text: string, gridNames: readonly string[]) => {
  if (gridNames.length < 2) return text;
  const names = new Set(gridNames);
  return text
    .split('\n')
    .filter(line => {
      const m = /^\s*📎\s*附件\s+(.+?)\s*[（(]image\/[^)）]*[)）]\s*$/.exec(line);
      return !(m && names.has(m[1]));
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

export const cleanAttachmentDebugText = (text: string) =>
  text
    .replace(/\[([^\]]+)\]\([^()\s]*\/api\/files\/[A-Za-z0-9_-]{8,64}\)/g, '$1')
    .replace(new RegExp(`^(?:\\s*(?:🖼️?\\s*)?)?(?:图片|图像|image)\\s+file[_ -]?id\\s*[:：]\\s*${FILE_ID}(?:\\s+[^\\r\\n]+)?(?:\\r?\\n|$)`, 'gim'), '')
    .replace(/^服务器路径\s*:\s*.*(?:\r?\n|$)/gim, '')
    .replace(new RegExp(`^(?:API|取回)\\s*[:：]\\s*GET\\s+\\S*\\/api\\/files\\/${FILE_ID}(?:\\s*\\([^\\r\\n]*\\))?\\s*(?:\\r?\\n|$)`, 'gim'), '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
