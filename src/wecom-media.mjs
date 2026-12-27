// 企业微信智能机器人多模态媒体加解密、收件箱落盘与本机文件出站预处理（零外部依赖）。
//
// 协议要点（企业微信智能机器人长连接官方规范）：
//   1. 入站 image / file / mixed 子项携带 5 分钟有效的下载 `url` 与单资源独立 `aeskey`：
//      - `aeskey` 为 Base64 编码的 32 字节密钥（常见 43 字符无 `=` 补位或 44 字符带 `=`）
//      - 算法：`AES-256-CBC`，`IV = key.subarray(0, 16)`
//      - 填充：`PKCS#7` 填充至 **32 字节**倍数（填充长度可为 1..32，因此必须关闭 Node/OpenSSL 默认
//        16 字节上限的 `autoPadding`，改为手动校验并剥离 1..32 字节 PKCS#7 填充）
//   2. 出站上传采用 WebSocket 三步分片协议（init → chunk × N → finish）：
//      - 单分片原始字节 <= 512 KiB（Base64 编码前），最多 100 个分片
//      - 文件总大小最少 5 字节；`image` 类型仅接受 png / jpg / jpeg / gif 且 <= 10 MiB，
//        其余格式或 10~20 MiB 文件自动归类为 `file`（上限 20 MiB）确保可靠送达。

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { requestHttpBuffer } from './http-client.mjs';
import { describeError, digest24 } from './sanitize.mjs';

export const WECOM_UPLOAD_CHUNK_BYTES = 512 * 1024;
export const WECOM_UPLOAD_MAX_CHUNKS = 100;
export const WECOM_UPLOAD_MIN_BYTES = 5;
export const WECOM_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const WECOM_VIDEO_MAX_BYTES = 10 * 1024 * 1024;
export const WECOM_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const WECOM_INBOUND_MAX_BYTES = 25 * 1024 * 1024;
export const WECOM_INBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_MIXED_ATTACHMENTS = 10;
export const MAX_OUTBOUND_ATTACHMENTS = 8;

const NATIVE_WECOM_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif']);
const LOCAL_MD_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const TEXT_LIKE_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml',
  '.toml', '.ini', '.conf', '.log', '.xml', '.html', '.htm', '.css', '.js', '.mjs',
  '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.sh', '.bash', '.zsh', '.sql', '.diff', '.patch',
]);

export function resolveMediaInboxRoot(env = process.env) {
  const base = String(env?.ORCA_WECOM_BOT_HOME || '').trim()
    || path.join(env?.HOME || env?.USERPROFILE || os.homedir(), '.orca-wecom-bot');
  return path.join(base, 'inbox');
}

export function resolveScopedMediaDir(baseRoot, channelId = 'default', chatTarget = '') {
  const safeChannel = String(channelId || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'default';
  const cleanTarget = String(chatTarget ?? '').trim();
  if (!cleanTarget) {
    return path.join(baseRoot, safeChannel);
  }
  const prefix = cleanTarget.startsWith('group:') ? 'grp' : 'dm';
  const slotSlug = `${prefix}_${digest24(cleanTarget).slice(0, 16)}`;
  return path.join(baseRoot, safeChannel, slotSlug);
}

export function decodeWeComAesKey(aesKey) {
  if (Buffer.isBuffer(aesKey) && aesKey.length === 32) {
    return Buffer.from(aesKey);
  }
  const raw = String(aesKey ?? '').trim();
  if (!raw) {
    throw new Error('缺少企业微信媒体解密密钥 aeskey');
  }

  const compact = raw.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    const std = compact.replace(/-/g, '+').replace(/_/g, '/');
    const rem = std.length % 4;
    const padded = rem === 0 ? std : `${std}${'='.repeat(4 - rem)}`;
    const decoded = Buffer.from(padded, 'base64');
    if (decoded.length === 32) return decoded;
  }

  if (compact.length === 64 && /^[0-9a-fA-F]+$/.test(compact)) {
    return Buffer.from(compact, 'hex');
  }

  if (Buffer.byteLength(raw, 'utf8') === 32) {
    return Buffer.from(raw, 'utf8');
  }

  throw new Error(`无效的企业微信媒体 aeskey（长度 ${raw.length}，解码后须为 32 字节）`);
}

export function pkcs7Pad32(plainBuffer) {
  const buf = Buffer.isBuffer(plainBuffer)
    ? plainBuffer
    : Buffer.from(plainBuffer ?? '');
  const blockSize = 32;
  const rem = buf.length % blockSize;
  const padLen = rem === 0 ? blockSize : (blockSize - rem);
  return Buffer.concat([buf, Buffer.alloc(padLen, padLen)]);
}

export function pkcs7Unpad32(paddedBuffer) {
  if (!Buffer.isBuffer(paddedBuffer) || paddedBuffer.length === 0 || (paddedBuffer.length % 16) !== 0) {
    throw new Error('加密媒体数据长度非法（不是 AES 块大小的整数倍）');
  }
  const padLen = paddedBuffer[paddedBuffer.length - 1];
  if (padLen < 1 || padLen > 32 || padLen > paddedBuffer.length) {
    throw new Error(`PKCS#7 填充字节非法 (${padLen})`);
  }
  for (let i = paddedBuffer.length - padLen; i < paddedBuffer.length; i++) {
    if (paddedBuffer[i] !== padLen) {
      throw new Error('PKCS#7 填充尾部校验未通过');
    }
  }
  return paddedBuffer.subarray(0, paddedBuffer.length - padLen);
}

export function encryptWeComMedia(plainBuffer, aesKey) {
  const key = decodeWeComAesKey(aesKey);
  const iv = key.subarray(0, 16);
  const padded = pkcs7Pad32(plainBuffer);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

export function decryptWeComMedia(encryptedBuffer, aesKey) {
  const enc = Buffer.isBuffer(encryptedBuffer)
    ? encryptedBuffer
    : Buffer.from(encryptedBuffer ?? '');
  if (enc.length === 0) {
    throw new Error('下载到的加密媒体内容为空');
  }
  const key = decodeWeComAesKey(aesKey);
  const iv = key.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  const raw = Buffer.concat([decipher.update(enc), decipher.final()]);
  return pkcs7Unpad32(raw);
}

export function parseContentDispositionFilename(disposition) {
  const header = String(disposition ?? '').trim();
  if (!header) return '';

  // 1. RFC 5987: filename*=UTF-8''%E4%B8%AD%E6%96%87.pdf
  const starMatch = /filename\*\s*=\s*(?:[A-Za-z0-9_-]+'')?("?)([^";\r\n]+)\1/i.exec(header);
  if (starMatch && starMatch[2]) {
    const raw = starMatch[2].trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  // 2. filename="..." 或 filename=...
  const plainMatch = /filename\s*=\s*(?:"([^"\r\n]+)"|([^;\s\r\n]+))/i.exec(header);
  const candidate = String(plainMatch?.[1] ?? plainMatch?.[2] ?? '').trim();
  if (!candidate) return '';

  if (/%[0-9A-Fa-f]{2}/.test(candidate)) {
    try {
      return decodeURIComponent(candidate);
    } catch { /* fall through */ }
  }

  if (/[\u0080-\u00ff]/.test(candidate) && !/[\u0100-\uffff]/.test(candidate)) {
    const utf8 = Buffer.from(candidate, 'latin1').toString('utf8');
    if (!utf8.includes('\uFFFD')) return utf8;
  }

  return candidate;
}

function classifyOoxmlEntries(entryNames, contentTypesXml = '') {
  for (const rawName of entryNames) {
    const lower = String(rawName ?? '').replace(/\\/g, '/').toLowerCase();
    if (lower === 'word/document.xml' || lower.startsWith('word/')) return '.docx';
    if (lower === 'xl/workbook.xml' || lower.startsWith('xl/')) return '.xlsx';
    if (lower === 'ppt/presentation.xml' || lower.startsWith('ppt/')) return '.pptx';
  }
  const xmlLower = String(contentTypesXml ?? '').toLowerCase();
  if (xmlLower) {
    if (xmlLower.includes('wordprocessingml')) return '.docx';
    if (xmlLower.includes('spreadsheetml')) return '.xlsx';
    if (xmlLower.includes('presentationml')) return '.pptx';
  }
  return '.zip';
}

/**
 * 解析 ZIP 容器条目清单与 `[Content_Types].xml`，精准还原企微无后缀 Office 文档（.docx / .xlsx / .pptx）。
 */
export function sniffZipContainerExtension(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (b.length < 30 || b.readUInt32LE(0) !== 0x04034b50) return '.zip';

  const entryNames = [];
  let contentTypesXml = '';

  // 1) 优先从末尾 End of Central Directory (0x06054b50) 定位中央目录，O(1) 覆盖含大型内嵌媒体的 20MB Office 文档
  const minEocd = Math.max(0, b.length - 65_557);
  for (let p = b.length - 22; p >= minEocd; p--) {
    if (b.readUInt32LE(p) === 0x06054b50) {
      const cdSize = b.readUInt32LE(p + 12);
      const cdOffset = b.readUInt32LE(p + 16);
      if (cdOffset < b.length && (cdOffset + cdSize) <= b.length) {
        let cur = cdOffset;
        const cdEnd = cdOffset + cdSize;
        for (let count = 0; count < 256 && (cur + 46) <= cdEnd; count++) {
          if (b.readUInt32LE(cur) !== 0x02014b50) break;
          const nameLen = b.readUInt16LE(cur + 28);
          const extraLen = b.readUInt16LE(cur + 30);
          const commentLen = b.readUInt16LE(cur + 32);
          if ((cur + 46 + nameLen) > cdEnd) break;
          entryNames.push(b.subarray(cur + 46, cur + 46 + nameLen).toString('utf8'));
          cur += 46 + nameLen + extraLen + commentLen;
        }
      }
      break;
    }
  }

  // 2) 顺序扫描头部 Local File Headers (0x04034b50)，并按需读取 [Content_Types].xml
  let pos = 0;
  for (let count = 0; count < 64 && (pos + 30) <= b.length; count++) {
    if (b.readUInt32LE(pos) !== 0x04034b50) break;
    const flags = b.readUInt16LE(pos + 6);
    const method = b.readUInt16LE(pos + 8);
    const compSize = b.readUInt32LE(pos + 18);
    const nameLen = b.readUInt16LE(pos + 26);
    const extraLen = b.readUInt16LE(pos + 28);
    const dataStart = pos + 30 + nameLen + extraLen;
    if ((pos + 30 + nameLen) > b.length) break;
    const name = b.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    entryNames.push(name);

    if (
      !contentTypesXml
      && name.replace(/\\/g, '/').toLowerCase() === '[content_types].xml'
      && compSize > 0
      && compSize <= 65_536
      && (dataStart + compSize) <= b.length
    ) {
      const rawSlice = b.subarray(dataStart, dataStart + compSize);
      if (method === 0) {
        contentTypesXml = rawSlice.toString('utf8');
      } else if (method === 8) {
        try {
          contentTypesXml = zlib.inflateRawSync(rawSlice, { maxOutputLength: 262_144 }).toString('utf8');
        } catch { /* ignore malformed deflate */ }
      }
    }

    if ((flags & 0x08) !== 0 && compSize === 0) break;
    const nextPos = dataStart + compSize;
    if (nextPos <= pos || nextPos > b.length) break;
    pos = nextPos;
  }

  return classifyOoxmlEntries(entryNames, contentTypesXml);
}

export function sniffMediaExtension(buffer, fallbackKind = 'file') {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (b.length >= 8
    && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return '.png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return '.jpg';
  }
  if (b.length >= 6) {
    const h6 = b.subarray(0, 6).toString('ascii');
    if (h6 === 'GIF87a' || h6 === 'GIF89a') return '.gif';
  }
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF') {
    const riffType = b.subarray(8, 12).toString('ascii');
    if (riffType === 'WEBP') return '.webp';
    if (riffType === 'AVI ') return '.avi';
  }
  if (b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = b.subarray(8, 12).toString('ascii');
    return brand === 'qt  ' ? '.mov' : '.mp4';
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return '.webm';
  }
  if (b.length >= 5 && b.subarray(0, 5).toString('ascii') === '%PDF-') {
    return '.pdf';
  }
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    return sniffZipContainerExtension(b);
  }
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) {
    return '.gz';
  }
  if (fallbackKind === 'image') return '.png';
  if (fallbackKind === 'video') return '.mp4';
  return '.bin';
}

export function sanitizeMediaFilename(rawName, buffer, fallbackKind = 'file') {
  const baseRaw = String(rawName ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || '';
  const cleaned = baseRaw
    .replace(/[\u0000-\u001f\u007f<>:"|?*`]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');

  let ext = path.extname(cleaned);
  let stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  const extLower = ext.toLowerCase();

  if (!ext || ext === '.' || ext.length > 12 || extLower === '.bin' || extLower === '.dat') {
    const sniffed = sniffMediaExtension(buffer, fallbackKind);
    if (!ext || ext === '.' || ext.length > 12 || sniffed !== '.bin') {
      ext = sniffed;
    }
  }
  stem = stem.replace(/^[-\s.]+|[-\s.]+$/g, '').slice(0, 80);
  if (!stem) {
    stem = fallbackKind === 'image'
      ? 'wecom-image'
      : (fallbackKind === 'video' ? 'wecom-video' : 'wecom-file');
  }
  return `${stem}${ext}`;
}

export function formatByteSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

const MAX_MEDIA_REDIRECTS = 3;

function checkIpv4Octets(a, b, _c, _d, allowPrivateNetwork = false) {
  if (a === 127 || a === 0) {
    return '安全拦截：禁止从本机回环地址 (127.0.0.0/8, 0.0.0.0/8) 拉取外部媒体';
  }
  if (a === 169 && b === 254) {
    return '安全拦截：禁止从链路本地或云元数据地址 (169.254.0.0/16) 拉取外部媒体';
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return '安全拦截：禁止从运营商级 NAT / 云元数据网段 (100.64.0.0/10) 拉取外部媒体';
  }
  if (a >= 224) {
    return '安全拦截：禁止从组播或保留地址网段拉取外部媒体';
  }
  if (!allowPrivateNetwork) {
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return '安全拦截：禁止从内网私有地址网段 (RFC1918) 拉取外部媒体';
    }
  }
  return null;
}

function expandIpv6Words(ipStr) {
  if (!net.isIPv6(ipStr)) return null;
  let normalized = ipStr;
  const v4Tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (v4Tail && net.isIPv4(v4Tail[1])) {
    const [o1, o2, o3, o4] = v4Tail[1].split('.').map(Number);
    const hi = ((o1 << 8) | o2).toString(16);
    const lo = ((o3 << 8) | o4).toString(16);
    normalized = `${normalized.slice(0, v4Tail.index)}:${hi}:${lo}`;
  }
  const parts = normalized.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':').filter(Boolean) : [];
  const fill = 8 - (left.length + right.length);
  if ((parts.length === 1 && fill !== 0) || fill < 0) return null;
  const full = [...left, ...Array(fill).fill('0'), ...right];
  if (full.length !== 8) return null;
  return full.map((w) => Number.parseInt(w, 16));
}

export function isBlockedIpAddress(rawIp, { allowPrivateNetwork = false } = {}) {
  const cleaned = String(rawIp ?? '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!cleaned) return null;

  if (net.isIPv4(cleaned)) {
    const [a, b, c, d] = cleaned.split('.').map(Number);
    return checkIpv4Octets(a, b, c, d, allowPrivateNetwork);
  }

  const words = expandIpv6Words(cleaned);
  if (!words) return null;

  const isAllZeroPrefix = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
  if (isAllZeroPrefix && words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
    return '安全拦截：禁止从 IPv6 本机回环或未指定地址 (::1 / ::) 拉取外部媒体';
  }

  const isV4Mapped = isAllZeroPrefix && words[5] === 0xffff;
  const isV4Compat = isAllZeroPrefix && words[5] === 0 && (words[6] !== 0 || words[7] > 1);
  const isNat64 = words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0;
  if (isV4Mapped || isV4Compat || isNat64) {
    const a = (words[6] >> 8) & 0xff;
    const b = words[6] & 0xff;
    const c = (words[7] >> 8) & 0xff;
    const d = words[7] & 0xff;
    return checkIpv4Octets(a, b, c, d, allowPrivateNetwork);
  }

  if ((words[0] & 0xffc0) === 0xfe80) {
    return '安全拦截：禁止从 IPv6 链路本地地址 (fe80::/10) 拉取外部媒体';
  }
  if ((words[0] & 0xff00) === 0xff00) {
    return '安全拦截：禁止从 IPv6 组播地址 (ff00::/8) 拉取外部媒体';
  }
  if (!allowPrivateNetwork && (words[0] & 0xfe00) === 0xfc00) {
    return '安全拦截：禁止从 IPv6 内网唯一本地地址 (fc00::/7) 拉取外部媒体';
  }
  return null;
}

export function isDisallowedDownloadUrl(urlStr, { allowHttp = false, allowPrivateNetwork = false } = {}) {
  let u;
  try {
    u = new URL(String(urlStr ?? '').trim());
  } catch {
    return '媒体下载链接不是合法的 URL';
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) {
    return `拒绝非加密协议媒体链接 (${u.protocol})`;
  }
  if (u.username || u.password) {
    return '安全拦截：拒绝携带内嵌凭据的媒体下载链接';
  }
  const bareHost = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bareHost || bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
    return '安全拦截：禁止从本机 localhost 地址拉取外部媒体';
  }
  const ipReason = isBlockedIpAddress(bareHost, { allowPrivateNetwork });
  if (ipReason) return ipReason;
  if (!allowPrivateNetwork && !net.isIP(bareHost) && !bareHost.includes('.')) {
    return `安全拦截：禁止从内网单标签主机名拉取外部媒体 (${bareHost})`;
  }
  return null;
}

async function assertSafeDownloadDestination(urlStr, {
  allowHttp = false,
  allowPrivateNetwork = false,
  shouldResolveDns = true,
  lookupFn = null,
} = {}) {
  const staticReason = isDisallowedDownloadUrl(urlStr, { allowHttp, allowPrivateNetwork });
  if (staticReason) throw new Error(staticReason);

  const u = new URL(String(urlStr).trim());
  const bareHost = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(bareHost) || !shouldResolveDns) return;

  const resolver = typeof lookupFn === 'function'
    ? lookupFn
    : ((host) => dns.lookup(host, { all: true, verbatim: true }));
  let records;
  try {
    records = await resolver(bareHost);
  } catch (err) {
    throw new Error(`媒体域名解析失败 (${bareHost})：${describeError(err)}`);
  }
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (list.length === 0) {
    throw new Error(`媒体域名未解析到有效地址 (${bareHost})`);
  }
  for (const item of list) {
    const addr = typeof item === 'string' ? item : String(item?.address ?? '');
    const ipReason = isBlockedIpAddress(addr, { allowPrivateNetwork });
    if (ipReason) throw new Error(`${ipReason} (域名 ${bareHost} 解析至 ${addr})`);
  }
}

async function readResponseWithCap(res, maxBytes, signal = null) {
  const lenHeader = Number(res?.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    throw new Error(`媒体文件超过大小上限（${formatByteSize(lenHeader)} > ${formatByteSize(maxBytes)}）`);
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const onAbort = () => {
      try { reader.cancel(); } catch { /* ignore */ }
    };
    if (signal?.aborted) onAbort();
    else if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          const e = new Error('入站附件下载已取消');
          e.code = 'ABORT_ERR';
          e.aborted = true;
          throw e;
        }
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error(`媒体文件超过大小上限（>${formatByteSize(maxBytes)}）`);
        }
        chunks.push(buf);
      }
    } finally {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
    return Buffer.concat(chunks, total);
  }

  if (typeof res?.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`媒体文件超过大小上限（>${formatByteSize(maxBytes)}）`);
    }
    return Buffer.from(ab);
  }

  throw new Error('媒体下载响应不支持二进制读取');
}

function filenameFromUrlPath(urlStr) {
  try {
    const u = new URL(urlStr);
    const tail = decodeURIComponent(u.pathname.split('/').pop() || '').trim();
    if (tail && tail.includes('.') && tail.length <= 120) return tail;
  } catch { /* ignore */ }
  return '';
}

export async function downloadAndStageWeComMedia({
  url,
  aesKey = '',
  kind = 'file',
  filenameHint = '',
  channelId = 'default',
  chatTarget = '',
  inboxRoot = resolveMediaInboxRoot(),
  fetchImpl = null,
  lookupFn = null,
  env = process.env,
  requestImpl = null,
  proxyTunnelImpl = null,
  allowHttp = false,
  allowPrivateNetwork = false,
  maxBytes = WECOM_INBOUND_MAX_BYTES,
  timeoutMs = 30_000,
  signal = null,
  now = () => Date.now(),
} = {}) {
  const makeCancelledError = () => {
    const e = new Error('入站附件下载已取消');
    e.code = 'ABORT_ERR';
    e.aborted = true;
    return e;
  };
  if (signal?.aborted) {
    throw makeCancelledError();
  }
  const hasCustomFetch = typeof fetchImpl === 'function';
  const ctrl = new AbortController();
  let externalAborted = false;
  const onExternalAbort = () => {
    externalAborted = true;
    try { ctrl.abort(); } catch { /* ignore */ }
  };
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  let rawBuffer;
  let disposition = '';
  let finalUrl = String(url ?? '').trim();
  try {
    if (hasCustomFetch) {
      const shouldResolveDns = typeof lookupFn === 'function';
      for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
        await assertSafeDownloadDestination(finalUrl, {
          allowHttp,
          allowPrivateNetwork,
          shouldResolveDns,
          lookupFn,
        });
        const res = await fetchImpl(finalUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: ctrl.signal,
        });
        const st = Number(res?.status ?? 0);
        if (st >= 300 && st < 400) {
          try { await res?.body?.cancel?.(); } catch { /* ignore */ }
          if (hop >= MAX_MEDIA_REDIRECTS) {
            throw new Error(`媒体下载重定向次数超过上限 (${MAX_MEDIA_REDIRECTS})`);
          }
          const loc = String(res?.headers?.get?.('location') ?? '').trim();
          if (!loc) {
            throw new Error(`媒体下载重定向缺少 Location 响应头 (HTTP ${st})`);
          }
          finalUrl = new URL(loc, finalUrl).toString();
          continue;
        }
        if (!res?.ok) {
          throw new Error(`下载企业微信媒体失败 (HTTP ${res?.status ?? 'unknown'})`);
        }
        disposition = String(res.headers?.get?.('content-disposition') ?? '');
        rawBuffer = await readResponseWithCap(res, maxBytes, ctrl.signal);
        break;
      }
    } else {
      const res = await requestHttpBuffer(finalUrl, {
        method: 'GET',
        timeoutMs,
        maxBytes,
        maxRedirects: MAX_MEDIA_REDIRECTS,
        env,
        signal: ctrl.signal,
        onValidateUrl: (u) => isDisallowedDownloadUrl(u, { allowHttp, allowPrivateNetwork }),
        validateHostIp: (ip) => isBlockedIpAddress(ip, { allowPrivateNetwork }),
        lookupFn,
        requestImpl,
        proxyTunnelImpl,
      });
      if (!res.ok) {
        throw new Error(`下载企业微信媒体失败 (HTTP ${res.status || 'unknown'})`);
      }
      disposition = String(res.headers.get('content-disposition') || '');
      rawBuffer = res.buffer;
    }
  } catch (err) {
    if (externalAborted || signal?.aborted || err?.aborted) {
      throw makeCancelledError();
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/重定向次数超过上限/.test(msg)) {
      throw new Error(`媒体下载重定向次数超过上限 (${MAX_MEDIA_REDIRECTS})`);
    }
    if (/响应体超过大小上限/.test(msg)) {
      throw new Error(`媒体文件超过大小上限（>${formatByteSize(maxBytes)}）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }

  if (externalAborted || signal?.aborted) {
    throw makeCancelledError();
  }

  const plainBuffer = String(aesKey ?? '').trim()
    ? decryptWeComMedia(rawBuffer, aesKey)
    : rawBuffer;

  const rawFilename = String(filenameHint ?? '').trim()
    || parseContentDispositionFilename(disposition)
    || filenameFromUrlPath(url);
  const safeName = sanitizeMediaFilename(rawFilename, plainBuffer, kind);

  const scopedDir = resolveScopedMediaDir(inboxRoot, channelId, chatTarget);
  await fsp.mkdir(scopedDir, { recursive: true, mode: 0o700 });

  const ts = new Date(now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
  const nonce = crypto.randomBytes(3).toString('hex');
  const savedPath = path.join(scopedDir, `${ts}-${nonce}-${safeName}`);
  await fsp.writeFile(savedPath, plainBuffer, { mode: 0o600 });

  const ext = path.extname(safeName).toLowerCase();
  return {
    kind: (kind === 'image' || kind === 'video') ? kind : 'file',
    filename: safeName,
    savedPath,
    size: plainBuffer.length,
    sizeText: formatByteSize(plainBuffer.length),
    isTextLike: TEXT_LIKE_EXTS.has(ext),
  };
}

export async function pruneStaleInboxFiles({
  inboxRoot = resolveMediaInboxRoot(),
  maxAgeMs = WECOM_INBOX_TTL_MS,
  now = () => Date.now(),
} = {}) {
  let removed = 0;
  const cutoff = now() - Math.max(60_000, Number(maxAgeMs) || WECOM_INBOX_TTL_MS);

  const walkDir = async (dirPath, depth) => {
    let entries;
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return false;
    }
    let remainingEntries = 0;
    for (const ent of entries) {
      const fullPath = path.join(dirPath, ent.name);
      if (ent.isDirectory()) {
        if (depth < 3) {
          const childEmpty = await walkDir(fullPath, depth + 1);
          if (childEmpty && depth >= 1) {
            await fsp.rmdir(fullPath).catch(() => {});
          } else {
            remainingEntries += 1;
          }
        } else {
          remainingEntries += 1;
        }
      } else if (ent.isFile()) {
        try {
          const st = await fsp.stat(fullPath);
          if (st.mtimeMs < cutoff) {
            await fsp.unlink(fullPath);
            removed += 1;
          } else {
            remainingEntries += 1;
          }
        } catch {
          remainingEntries += 1;
        }
      }
    }
    return remainingEntries === 0;
  };

  await walkDir(inboxRoot, 0);
  return { removed };
}

function extractFilenameField(node) {
  if (!node || typeof node !== 'object') return '';
  return String(node.filename ?? node.file_name ?? node.name ?? node.title ?? '').trim();
}

const REMOTE_INLINE_TEXT_MAX_BYTES = 32 * 1024;
const REMOTE_INLINE_TEXT_MAX_CHARS = 16_000;

async function readRemoteInlineText(staged) {
  if (!staged?.isTextLike || Number(staged.size || 0) > REMOTE_INLINE_TEXT_MAX_BYTES || !staged.savedPath) {
    return '';
  }
  try {
    const content = await fsp.readFile(staged.savedPath, 'utf8');
    return content ? content.slice(0, REMOTE_INLINE_TEXT_MAX_CHARS) : '';
  } catch {
    return '';
  }
}

function buildRemoteUnreadableMediaHint(kindLabel) {
  return `[跨机器提示] 该${kindLabel}保存在配对宿主机的本地磁盘，当前远端 Bot 无法直接读取宿主机本地路径，也请勿尝试读取该路径或使用 \`[[wecom:file:...]]\` 回传远端文件；如需完整图片/文件能力，建议将 WeCom Bot 插件直接安装到本 Bot 所在机器的 Orca 上。`;
}

/**
 * 解析企业微信入站消息（支持 `text` / `voice` / `image` / `file` / `mixed`），
 * 自动下载并 AES-256-CBC 解密附件至本机收件箱，组装可直接发送给 Orca 会话的文本提示。
 * 当 `stageOpts.isRemote === true`（绑定远端配对机器上的 Bot）时，不再输出本机路径读取或
 * `[[wecom:file:...]]` 回传指令：小型文本文件直接内联正文，二进制/超大附件明确提示远端不可读。
 */
export async function resolveInboundMessageContent(body, stageOpts = {}) {
  const isRemote = Boolean(stageOpts?.isRemote);
  const msgType = String(body?.msgtype ?? body?.msg_type ?? 'unknown').trim().toLowerCase();

  if (msgType === 'text') {
    const text = typeof body?.text?.content === 'string'
      ? body.text.content
      : (typeof body?.content === 'string' ? body.content : '');
    return { ok: true, supported: true, msgType, promptText: text, attachments: [] };
  }

  if (msgType === 'voice') {
    const voiceText = String(body?.voice?.content ?? '').trim();
    if (!voiceText) {
      return {
        ok: false,
        supported: true,
        msgType,
        userError: '语音消息未能识别出文字内容，请重试或改发文字。',
      };
    }
    return {
      ok: true,
      supported: true,
      msgType,
      promptText: `[企业微信语音转文字]\n${voiceText}`,
      attachments: [],
    };
  }

  if (msgType === 'image') {
    const img = body?.image || {};
    const url = String(img.url ?? '').trim();
    if (!url) {
      return { ok: false, supported: true, msgType, userError: '未获取到图片下载链接，请重新发送。' };
    }
    try {
      const staged = await downloadAndStageWeComMedia({
        ...stageOpts,
        url,
        aesKey: img.aeskey ?? img.aes_key ?? '',
        kind: 'image',
        filenameHint: extractFilenameField(img),
      });
      const lines = isRemote
        ? [
          '[企业微信发来图片]',
          `- 文件名: \`${staged.filename}\`（${staged.sizeText}）`,
          buildRemoteUnreadableMediaHint('图片'),
        ]
        : [
          '[企业微信发来图片]',
          `- 本地路径: \`${staged.savedPath}\`（${staged.filename} · ${staged.sizeText}）`,
          '请直接读取并查看该本地图片文件后回应用户；如需向企微回传生成的本地图片或文件，可在回复末尾附上 `[[wecom:file:/绝对路径]]`。',
        ];
      return { ok: true, supported: true, msgType, promptText: lines.join('\n'), attachments: [staged] };
    } catch (err) {
      if (err?.aborted || stageOpts?.signal?.aborted) {
        return { ok: false, aborted: true, supported: true, msgType };
      }
      return { ok: false, supported: true, msgType, userError: `图片下载或解密失败：${describeError(err)}` };
    }
  }

  if (msgType === 'file') {
    const fileObj = body?.file || {};
    const url = String(fileObj.url ?? '').trim();
    if (!url) {
      return { ok: false, supported: true, msgType, userError: '未获取到文件下载链接，请重新发送。' };
    }
    try {
      const staged = await downloadAndStageWeComMedia({
        ...stageOpts,
        url,
        aesKey: fileObj.aeskey ?? fileObj.aes_key ?? '',
        kind: 'file',
        filenameHint: extractFilenameField(fileObj),
      });
      let lines;
      if (isRemote) {
        const inlineText = await readRemoteInlineText(staged);
        lines = inlineText
          ? [
            '[企业微信发来文本文件]',
            `- 文件名: \`${staged.filename}\`（${staged.sizeText}）`,
            `--- 文件内容开始 ---\n${inlineText}\n--- 文件内容结束 ---`,
            '请直接根据上述内联文本内容回应用户（当前 Bot 运行在远端机器，请勿尝试读取宿主机本地路径或使用 `[[wecom:file:...]]` 回传远端文件）。',
          ]
          : [
            '[企业微信发来文件]',
            `- 文件名: \`${staged.filename}\`（${staged.sizeText}）`,
            buildRemoteUnreadableMediaHint('文件'),
          ];
      } else {
        lines = [
          '[企业微信发来文件]',
          `- 文件名: \`${staged.filename}\`（${staged.sizeText}）`,
          `- 本地路径: \`${staged.savedPath}\``,
          '请直接读取并分析该本地文件后回应用户；如需向企微回传处理后的文件或图表，可在回复末尾附上 `[[wecom:file:/绝对路径]]`。',
        ];
      }
      return { ok: true, supported: true, msgType, promptText: lines.join('\n'), attachments: [staged] };
    } catch (err) {
      if (err?.aborted || stageOpts?.signal?.aborted) {
        return { ok: false, aborted: true, supported: true, msgType };
      }
      return { ok: false, supported: true, msgType, userError: `文件下载或解密失败：${describeError(err)}` };
    }
  }

  if (msgType === 'video') {
    const videoObj = body?.video || {};
    const url = String(videoObj.url ?? '').trim();
    if (!url) {
      return { ok: false, supported: true, msgType, userError: '未获取到视频下载链接，请重新发送。' };
    }
    try {
      const staged = await downloadAndStageWeComMedia({
        ...stageOpts,
        url,
        aesKey: videoObj.aeskey ?? videoObj.aes_key ?? '',
        kind: 'video',
        filenameHint: extractFilenameField(videoObj),
      });
      const lines = isRemote
        ? [
          '[企业微信发来视频]',
          `- 文件名: \`${staged.filename}\`（${staged.sizeText}）`,
          buildRemoteUnreadableMediaHint('视频'),
        ]
        : [
          '[企业微信发来视频]',
          `- 文件名: \`${staged.filename}\`（${staged.sizeText}）`,
          `- 本地路径: \`${staged.savedPath}\``,
          '请直接读取并分析该本地视频文件后回应用户；如需向企微回传处理后的文件或图表，可在回复末尾附上 `[[wecom:file:/绝对路径]]`。',
        ];
      return { ok: true, supported: true, msgType, promptText: lines.join('\n'), attachments: [staged] };
    } catch (err) {
      if (err?.aborted || stageOpts?.signal?.aborted) {
        return { ok: false, aborted: true, supported: true, msgType };
      }
      return { ok: false, supported: true, msgType, userError: `视频下载或解密失败：${describeError(err)}` };
    }
  }

  if (msgType === 'mixed') {
    const items = Array.isArray(body?.mixed?.msg_item) ? body.mixed.msg_item : [];
    if (items.length === 0) {
      return { ok: false, supported: true, msgType, userError: '图文混排消息内容为空。' };
    }
    const segments = [];
    const attachments = [];
    let mediaIdx = 0;
    let hasRemoteUnreadable = false;

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const subType = String(item.msgtype ?? '').trim().toLowerCase();
      if (subType === 'text') {
        const txt = String(item.text?.content ?? item.content ?? '').trim();
        if (txt) segments.push(txt);
      } else if ((subType === 'image' || subType === 'file' || subType === 'video') && attachments.length < MAX_MIXED_ATTACHMENTS) {
        const subObj = item[subType] || {};
        const url = String(subObj.url ?? '').trim();
        if (!url) continue;
        mediaIdx += 1;
        try {
          const staged = await downloadAndStageWeComMedia({
            ...stageOpts,
            url,
            aesKey: subObj.aeskey ?? subObj.aes_key ?? '',
            kind: subType,
            filenameHint: extractFilenameField(subObj),
          });
          attachments.push(staged);
          const tag = subType === 'image'
            ? `附图 #${mediaIdx}`
            : (subType === 'video' ? `附视频 #${mediaIdx}` : `附文件 #${mediaIdx}`);
          if (isRemote) {
            const inlineText = await readRemoteInlineText(staged);
            if (inlineText) {
              segments.push(`[${tag}: ${staged.filename} (${staged.sizeText})]\n--- 文件内容开始 ---\n${inlineText}\n--- 文件内容结束 ---`);
            } else {
              hasRemoteUnreadable = true;
              segments.push(`[${tag}: ${staged.filename} (${staged.sizeText})，保存于配对宿主机，远端无法直接读取]`);
            }
          } else {
            segments.push(`[${tag}: \`${staged.savedPath}\` (${staged.filename} · ${staged.sizeText})]`);
          }
        } catch (err) {
          if (err?.aborted || stageOpts?.signal?.aborted) {
            return { ok: false, aborted: true, supported: true, msgType };
          }
          return {
            ok: false,
            supported: true,
            msgType,
            userError: `图文消息中的第 ${mediaIdx} 个附件下载或解密失败：${describeError(err)}`,
          };
        }
      }
    }

    if (segments.length === 0) {
      return { ok: false, supported: true, msgType, userError: '图文混排消息未包含可解析的文本或图片。' };
    }
    if (attachments.length > 0) {
      if (isRemote) {
        if (hasRemoteUnreadable) {
          segments.push(buildRemoteUnreadableMediaHint('附件'));
        }
      } else {
        segments.push('（上面括号内为已解密落盘的本机文件路径，请直接读取查看；如需回传本地图片或文件给企微，可在回复末尾附上 `[[wecom:file:/绝对路径]]`。）');
      }
    }
    return {
      ok: true,
      supported: true,
      msgType,
      promptText: segments.join('\n\n'),
      attachments,
    };
  }

  return { ok: false, supported: false, msgType };
}

/**
 * 若入站长按引用（`body.quote`）指向一条图片、文件、视频或图文混排消息，补充下载解密被引用附件。
 */
export async function enrichInboundMediaQuote(body, baseQuote = null, stageOpts = {}) {
  const quoteObj = body?.quote || body?.quoted_msg || body?.msg_quote || null;
  if (!quoteObj || typeof quoteObj !== 'object') return baseQuote;

  const qType = String(quoteObj.msgtype ?? '').trim().toLowerCase();
  if (qType !== 'image' && qType !== 'file' && qType !== 'video' && qType !== 'mixed') {
    if (!baseQuote && qType === 'voice' && quoteObj.voice?.content) {
      return { text: String(quoteObj.voice.content).trim().slice(0, 800), taskTag: '' };
    }
    return baseQuote;
  }

  const res = await resolveInboundMessageContent({ ...quoteObj, msgtype: qType }, stageOpts);
  if (!res.ok) return baseQuote;

  const mergedText = baseQuote?.text
    ? `${baseQuote.text}\n${res.promptText}`
    : res.promptText;
  return {
    text: mergedText.slice(0, 1200),
    taskTag: baseQuote?.taskTag || '',
  };
}

// ===========================================================================
// 出站本机文件安全校验、分类与回复内联指令提取
// ===========================================================================

function expandLocalFileInput(rawSpec, env = process.env) {
  let s = String(rawSpec ?? '').trim();
  if (!s) return '';
  if (
    (s.startsWith('"') && s.endsWith('"'))
    || (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith('file://')) {
    try {
      s = fileURLToPath(s);
    } catch {
      return '';
    }
  } else if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    const home = env?.HOME || env?.USERPROFILE || os.homedir() || '';
    if (home) s = path.join(home, s.slice(2));
  }
  return s;
}

function resolvePathWithExistingAncestorSync(inputPath) {
  const abs = path.isAbsolute(inputPath) ? path.normalize(inputPath) : inputPath;
  try {
    return fs.realpathSync(abs);
  } catch {
    // 若末级文件或子目录尚未创建，向上回溯到最近已存在的祖先目录做 realpath，
    // 兼容 macOS (/tmp -> /private/tmp) 与 Windows 8.3 短路径 (RUNNER~1 -> runneradmin)
    const tail = [];
    let cur = abs;
    while (cur) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...tail);
      } catch { /* keep walking up */ }
    }
    try {
      if (!/^[a-zA-Z]:[\\/]/.test(inputPath) && path.isAbsolute(inputPath)) {
        return path.resolve(inputPath);
      }
    } catch { /* keep inputPath */ }
    return inputPath;
  }
}

function normalizeRawPathForCompare(rawInput, { caseFold = false } = {}) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) return '';
  const slashed = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  return caseFold ? slashed.toLowerCase() : slashed;
}

function normalizeCanonicalPathForCompare(rawInput, { caseFold = false } = {}) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) return '';
  const canonical = resolvePathWithExistingAncestorSync(trimmed);
  const slashed = canonical.replace(/\\/g, '/').replace(/\/+$/, '');
  return caseFold ? slashed.toLowerCase() : slashed;
}

export function checkOutboundPathSafety(resolvedPath, env = process.env) {
  const norm = String(resolvedPath ?? '').replace(/\\/g, '/');
  const lower = norm.toLowerCase();
  const base = norm.split('/').pop() || path.basename(norm);
  const baseLower = base.toLowerCase();
  const caseFold = process.platform === 'win32' || process.platform === 'darwin' || /^[a-z]:\//i.test(norm);
  const rawTarget = normalizeRawPathForCompare(resolvedPath, { caseFold });
  const cmpTarget = normalizeCanonicalPathForCompare(resolvedPath, { caseFold });

  // 禁止导出插件本地鉴权描述符与常见密钥/系统敏感文件
  if (
    lower.startsWith('/etc/')
    || lower.startsWith('/private/etc/')
    || lower.startsWith('/proc/')
    || lower.startsWith('/var/run/secrets/')
    || lower.startsWith('/run/secrets/')
    || /^[a-z]:\/windows\/(?:system32\/config|repair)(?:\/|$)/i.test(lower)
  ) {
    return '安全拦截：禁止向企业微信上传系统配置或运行时密钥目录中的敏感文件';
  }
  if (baseLower === '.git' || lower.endsWith('/.git')) {
    return '安全拦截：禁止向企业微信上传 Git 仓库元数据目录 (.git)';
  }
  const blockedDirSegments = [
    '/.git/', '/.svn/', '/.hg/',
    '/.ssh/', '/.gnupg/', '/.aws/', '/.kube/', '/.docker/', '/.terraform.d/',
    '/.orca/', '/.hermes/', '/.config/orca/', '/.config/git/',
    '/.config/gh/', '/.config/gcloud/', '/.gcloud/', '/.aliyun/', '/.azure/', '/.oci/',
    '/.claude/', '/.codex/', '/.gemini/', '/.cursor/', '/.continue/',
    '/.local/share/keyrings/', '/.password-store/',
    '/.cargo/credentials', '/.gem/credentials', '/.m2/settings.xml',
    '/.config/google-chrome/', '/.config/chromium/', '/.mozilla/firefox/',
    '/library/keychains/', '/library/cookies/',
    '/library/application support/google/chrome/', '/library/application support/chromium/',
    '/library/application support/firefox/', '/library/application support/arc/',
    '/library/application support/1password/', '/library/application support/bitwarden/',
    '/appdata/roaming/gh/', '/appdata/roaming/gcloud/', '/appdata/roaming/orca/',
    '/appdata/roaming/microsoft/credentials/', '/appdata/roaming/microsoft/protect/',
    '/appdata/local/microsoft/credentials/',
    '/appdata/local/google/chrome/user data/', '/appdata/local/microsoft/edge/user data/',
    '/windows/system32/config/', '/windows/repair/',
    '/var/run/secrets/', '/run/secrets/',
    '/etc/shadow', '/etc/passwd', '/etc/sudoers', '/private/etc/', '/var/db/',
  ];
  for (const seg of blockedDirSegments) {
    if (lower.includes(seg)) {
      return '安全拦截：禁止向企业微信上传系统、宿主配置、凭据库或密钥目录中的敏感文件';
    }
  }

  const orcaHomeRaw = normalizeRawPathForCompare(env?.ORCA_HOME, { caseFold });
  const orcaHomeCmp = normalizeCanonicalPathForCompare(env?.ORCA_HOME, { caseFold });
  if (
    (orcaHomeCmp && (cmpTarget === orcaHomeCmp || cmpTarget.startsWith(`${orcaHomeCmp}/`)))
    || (orcaHomeRaw && (rawTarget === orcaHomeRaw || rawTarget.startsWith(`${orcaHomeRaw}/`)))
  ) {
    return '安全拦截：禁止上传 Orca 宿主配置目录中的敏感文件';
  }

  if (lower.endsWith('/.orca-wecom-bot/runtime.json') || (baseLower === 'runtime.json' && lower.includes('orca-wecom-bot'))) {
    return '安全拦截：禁止上传插件内部鉴权文件 runtime.json';
  }
  const bridgeHomeRaw = normalizeRawPathForCompare(env?.ORCA_WECOM_BOT_HOME, { caseFold });
  const bridgeHomeCmp = normalizeCanonicalPathForCompare(env?.ORCA_WECOM_BOT_HOME, { caseFold });
  if (
    (bridgeHomeCmp && cmpTarget === `${bridgeHomeCmp}/runtime.json`)
    || (bridgeHomeRaw && rawTarget === `${bridgeHomeRaw}/runtime.json`)
  ) {
    return '安全拦截：禁止上传插件内部鉴权文件 runtime.json';
  }
  const rtEnvRaw = normalizeRawPathForCompare(env?.ORCA_WECOM_BOT_RUNTIME, { caseFold });
  const rtEnvCmp = normalizeCanonicalPathForCompare(env?.ORCA_WECOM_BOT_RUNTIME, { caseFold });
  if ((rtEnvCmp && cmpTarget === rtEnvCmp) || (rtEnvRaw && rawTarget === rtEnvRaw)) {
    return '安全拦截：禁止上传插件内部鉴权文件';
  }

  if (
    /^\.(?:bash|zsh|sh|ash|dash|fish|csh|tcsh|ksh|python|node_repl|psql|mysql|sqlite|rediscli)_history$/i.test(base)
    || /^(?:fish_history|\.lesshst)$/i.test(base)
  ) {
    return `安全拦截：禁止向企业微信上传终端或交互历史记录文件 (${base})`;
  }

  if (
    /^\.env(?:\..+)?$/i.test(base)
    || /^id_(?:rsa|ed25519|ecdsa|dsa)(?:_sk)?(?:\..+)?$/i.test(base)
    || /\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx|ovpn)$/i.test(base)
    || /^(?:\.npmrc|\.yarnrc\.yml|\.netrc|\.pypirc|\.pgpass|\.my\.cnf|\.s3cfg|\.boto|\.gitconfig|\.git-credentials|credentials\.json|credentials\.toml|secrets\.json|hosts\.yml|logins\.json|key4\.db|cookies\.sqlite|login data)$/i.test(base)
  ) {
    return `安全拦截：禁止向企业微信上传疑似凭证或私钥文件 (${base})`;
  }

  return null;
}

export function isPathWithinAnyRoot(targetRealPath, allowedRealRoots = []) {
  if (!Array.isArray(allowedRealRoots) || allowedRealRoots.length === 0) return false;
  const normTarget = String(targetRealPath ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normTarget) return false;
  const caseFold = process.platform === 'win32';
  const lhs = caseFold ? normTarget.toLowerCase() : normTarget;

  for (const rawRoot of allowedRealRoots) {
    const normRoot = String(rawRoot ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normRoot) continue;
    const rhs = caseFold ? normRoot.toLowerCase() : normRoot;
    if (lhs === rhs || lhs.startsWith(`${rhs}/`)) {
      return true;
    }
  }
  return false;
}

export async function prepareOutboundLocalMedia(rawPath, {
  env = process.env,
  allowedRoots = null,
  preferredKind = 'auto',
} = {}) {
  const candidate = expandLocalFileInput(rawPath, env);
  if (!candidate || !path.isAbsolute(candidate)) {
    return { ok: false, error: `无效的本地文件绝对路径：${rawPath}` };
  }

  let realPath;
  let stat;
  try {
    realPath = await fsp.realpath(candidate);
    stat = await fsp.stat(realPath);
  } catch {
    return { ok: false, error: `本地文件不存在或无权读取：${candidate}` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: `目标路径不是普通文件：${candidate}` };
  }

  const unsafe = checkOutboundPathSafety(realPath, env);
  if (unsafe) {
    return { ok: false, blocked: true, error: unsafe };
  }

  if (Array.isArray(allowedRoots)) {
    const resolvedRoots = await Promise.all(
      allowedRoots
        .map((r) => String(r ?? '').trim())
        .filter(Boolean)
        .map((r) => fsp.realpath(r).catch(() => resolvePathWithExistingAncestorSync(path.resolve(r)))),
    );
    if (!isPathWithinAnyRoot(realPath, resolvedRoots)) {
      return {
        ok: false,
        blocked: true,
        error: `安全拦截：非本人私聊会话仅允许回传当前 Bot 工作区或临时输出目录内生成的文件 (${path.basename(realPath)})`,
      };
    }
  }

  if (stat.size === 0) {
    return { ok: false, error: `文件为空（0 字节），无法上传：${path.basename(realPath)}` };
  }
  if (stat.size > WECOM_FILE_MAX_BYTES) {
    return {
      ok: false,
      error: `文件超过企业微信智能机器人 20MB 上传上限（当前 ${formatByteSize(stat.size)}）：${path.basename(realPath)}`,
    };
  }

  let buffer = await fsp.readFile(realPath);
  const ext = path.extname(realPath).toLowerCase();

  // 企微协议规定上传素材最少 5 字节；对 1~4 字节极短文本补齐尾部换行/空格避免网关拒收
  if (buffer.length < WECOM_UPLOAD_MIN_BYTES) {
    if (TEXT_LIKE_EXTS.has(ext) || !ext) {
      const pad = Buffer.alloc(WECOM_UPLOAD_MIN_BYTES - buffer.length, 0x20);
      buffer = Buffer.concat([buffer, pad]);
    } else {
      return { ok: false, error: `二进制文件不足企业微信 5 字节最小上传限制：${path.basename(realPath)}` };
    }
  }

  const isNativeImage = NATIVE_WECOM_IMAGE_EXTS.has(ext) && buffer.length <= WECOM_IMAGE_MAX_BYTES && preferredKind !== 'file';
  const isNativeVideo = preferredKind === 'video' && ext === '.mp4' && buffer.length <= WECOM_VIDEO_MAX_BYTES;
  const mediaType = isNativeVideo ? 'video' : (isNativeImage ? 'image' : 'file');

  // 文件名不能超过 256 UTF-8 字节
  let filename = path.basename(realPath);
  if (Buffer.byteLength(filename, 'utf8') > 240) {
    const safeExt = ext.slice(0, 16);
    filename = `${filename.slice(0, 60)}${safeExt}`;
  }

  return {
    ok: true,
    realPath,
    filename,
    mediaType,
    buffer,
    size: buffer.length,
    sizeText: formatByteSize(buffer.length),
    md5: crypto.createHash('md5').update(buffer).digest('hex'),
  };
}

/**
 * 从 Agent 回复 Markdown 中提取需要自动上传回传给企业微信的本机图片/文件指令，
 * 并自动忽略三反引号代码块（```...```）与行内反引号（`...`）中的示例文字，防止误触发上传。
 */
export function extractOutboundMediaDirectives(markdownText, {
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  const raw = String(markdownText ?? '');
  if (!raw) return { cleanedText: '', files: [] };

  // 暂存三反引号代码块与行内反引号片段，避免把文档/代码里的示例标签当作真实上传指令
  const stash = [];
  const maskTokenFn = (match) => {
    const idx = stash.length;
    stash.push(match);
    return `\u0000CODE_SPAN_${idx}\u0000`;
  };

  let working = raw
    .replace(/```[\s\S]*?```/g, maskTokenFn)
    .replace(/`[^`\n]+`/g, maskTokenFn);

  const seenPaths = new Set();
  const files = [];
  const pushCandidate = (rawPath, preferredKind = 'auto') => {
    if (files.length >= MAX_OUTBOUND_ATTACHMENTS) return;
    const expanded = expandLocalFileInput(rawPath, env);
    if (!expanded || !path.isAbsolute(expanded)) return;
    const key = expanded.replace(/\\/g, '/');
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    files.push({ path: expanded, preferredKind });
  };

  // 单遍按正文出现顺序提取：[[wecom:file:/abs/path]] / [[wecom:image:/abs/path]] / [[wecom:video:/abs/path.mp4]] 与本地图片 ![说明](/abs/path.png)
  working = working.replace(
    /\[\[wecom:(file|image|video):([^\]]+?)\]\]|!\[([^\]]*)\]\(([^)\n]+)\)/gi,
    (fullMatch, explicitKind, explicitPath, mdAlt, mdTargetRaw) => {
      if (explicitKind) {
        pushCandidate(explicitPath, String(explicitKind).toLowerCase());
        return '';
      }
      const trimmedTarget = String(mdTargetRaw ?? '').trim().replace(/\s+"[^"]*"$/, '');
      if (/^https?:\/\//i.test(trimmedTarget) || /^data:/i.test(trimmedTarget)) {
        return fullMatch;
      }
      const expanded = expandLocalFileInput(trimmedTarget, env);
      if (!expanded || !path.isAbsolute(expanded)) return fullMatch;
      const ext = path.extname(expanded).toLowerCase();
      if (!LOCAL_MD_IMAGE_EXTS.has(ext)) return fullMatch;
      let exists = false;
      try { exists = Boolean(existsSync(expanded)); } catch { exists = false; }
      if (!exists) return fullMatch;

      pushCandidate(expanded, 'image');
      const cleanAlt = String(mdAlt ?? '').trim();
      return cleanAlt ? `📎 *图片：${cleanAlt}*` : '';
    },
  );

  // 还原代码块与行内代码，并清理多余空行
  const restored = working
    .replace(/\u0000CODE_SPAN_(\d+)\u0000/g, (_, idx) => stash[Number(idx)] ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    cleanedText: restored,
    files,
  };
}
