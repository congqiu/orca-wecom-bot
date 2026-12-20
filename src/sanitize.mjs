// 脱敏、文本切分、短哈希与环形日志工具（零外部依赖）。

import crypto from 'node:crypto';

const KV_SECRET_RE = /\b(secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)\s*([:=])\s*(Bearer\s+)?([^\s"',;}\]]+)/gi;
const URL_USERINFO_RE = /\b(https?|wss?):\/\/([^/\s:@?#]+):([^/\s@#]+)@/gi;
const URL_SENSITIVE_QUERY_RE = /([?&](?:secret|token|access_token|auth|authkey|auth_key|aeskey|aes_key|key|api_key|apikey|signature|sig|scode|ticket|passwd|password)=)([^&\s)"'<>]+)/gi;

export function maskToken(value, head = 4, tail = 3) {
  const s = String(value ?? '').trim();
  if (!s) return '—';
  if (s.length <= head + tail + 1) {
    return `${s.slice(0, Math.min(2, s.length))}…`;
  }
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

export function scrubSecrets(input, knownSecrets = []) {
  let out = String(input ?? '');
  if (!out) return '';

  if (Array.isArray(knownSecrets)) {
    for (const raw of knownSecrets) {
      const secret = String(raw ?? '').trim();
      if (secret.length >= 4 && out.includes(secret)) {
        out = out.split(secret).join('[redacted-secret]');
      }
    }
  }

  out = out.replace(URL_USERINFO_RE, (_m, proto) => `${proto}://[redacted]@`);
  out = out.replace(URL_SENSITIVE_QUERY_RE, (_m, prefix) => `${prefix}[redacted]`);
  out = out.replace(KV_SECRET_RE, (_m, key, sep, bearer) => `${key}${sep}${bearer || ''}[redacted]`);
  return out;
}

export function digest24(payload) {
  return crypto.createHash('sha256').update(String(payload ?? ''), 'utf8').digest('hex').slice(0, 24);
}

export function parseUserList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))];
  }
  const parts = String(raw ?? '')
    .split(/[\n,，;；\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  return [...new Set(parts)];
}

export function normalizeChatTarget(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('single:') || s.startsWith('group:')) return s;
  return `single:${s}`;
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function newChannelId() {
  return `ch_${crypto.randomBytes(6).toString('hex')}`;
}

export function newFrameReqId(prefix = 'req') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function clonePlain(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

export function formatTimeHMS(ts) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return '—';
  const d = new Date(num);
  const pad = (v) => String(v).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function describeError(err, knownSecrets = []) {
  const raw = err instanceof Error ? (err.message || String(err)) : String(err ?? '未知错误');
  return scrubSecrets(raw, knownSecrets);
}

export function sanitizeUserAlias(raw, maxChars = 32) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, maxChars) : '';
}

/**
 * 清洗拼入 `[消息来源: ... | 发言人: ... | 身份: ...]` 身份信封的动态字段，
 * 彻底剥离换行、控制字符与信封定界符（`|`、`[`、`]`、`(`、`)`）及伪造键值头，防止昵称注入越权。
 */
export function sanitizeEnvelopeToken(raw, maxChars = 48) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f\r\n|[\]()<>]+/g, ' ')
    .replace(/(?:消息来源|发言人|身份)\s*[:：]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, maxChars) : '';
}

export function normalizeUserAliases(raw, maxEntries = 200) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= maxEntries) break;
    const uid = String(k ?? '').trim();
    const alias = sanitizeUserAlias(v);
    if (!uid || !alias) continue;
    out[uid] = alias;
    count += 1;
  }
  return out;
}

export function detectUnclosedCodeFence(markdownSlice) {
  const lines = String(markdownSlice ?? '').split('\n');
  let openMarker = '';
  let openLine = '';
  for (const line of lines) {
    const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (!m) continue;
    const marker = m[1];
    if (!openMarker) {
      openMarker = marker;
      openLine = line.trimEnd();
    } else if (marker[0] === openMarker[0] && marker.length >= openMarker.length && !m[2].trim()) {
      openMarker = '';
      openLine = '';
    }
  }
  return openMarker ? { marker: openMarker, openLine } : null;
}

export function sliceUtf8PrefixByBytes(text, maxBytes) {
  const str = String(text ?? '');
  if (maxBytes <= 0 || !str) return 0;
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str.length;

  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // 避免截在 UTF-16 代理对（Emoji 等）中间
  if (lo > 0 && lo < str.length) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return lo;
}

/**
 * 将超出企微 stream 流式气泡上限（20,000 UTF-8 字节）的长回复无损拆分为：
 *   - `streamHead`：保留在原流式气泡中平滑收口的前半段正文（自动闭合被截断的三反引号代码块 + 续篇提示尾注，严格 <= maxBytes）；
 *   - `remainder`：供后续 `aibot_send_msg` 紧接补发的剩余正文（保留首行代码缩进，若截在代码块内则自动重开同语言代码块）。
 */
export function splitStreamAndContinuation(rawText, { maxBytes = 20_000 } = {}) {
  const text = String(rawText ?? '').trim();
  const limit = Math.max(512, Number(maxBytes) || 20_000);
  if (!text || Buffer.byteLength(text, 'utf8') <= limit) {
    return { fitsSingle: true, streamHead: text, remainder: '' };
  }

  const footer = '\n\n*(…内容较长，后续部分已接续在下方消息中)*';
  const footerBytes = Buffer.byteLength(footer, 'utf8');
  const fenceCloseReserveBytes = 24;
  const bodyByteBudget = Math.max(128, limit - footerBytes - fenceCloseReserveBytes);

  let cutIdx = sliceUtf8PrefixByBytes(text, bodyByteBudget);
  const minNaturalIdx = Math.floor(cutIdx * 0.45);
  const paraIdx = text.lastIndexOf('\n\n', cutIdx);
  if (paraIdx >= minNaturalIdx) {
    cutIdx = paraIdx;
  } else {
    const nlIdx = text.lastIndexOf('\n', cutIdx);
    if (nlIdx >= minNaturalIdx) {
      cutIdx = nlIdx;
    }
  }

  let headBody = text.slice(0, cutIdx).trimEnd();
  // 仅剥离切分点处的起始换行与整段尾部空白，保留续篇首行前导空格以防破坏 Python/YAML 代码块缩进
  let restBody = text.slice(cutIdx).replace(/^(?:\r?\n)+/, '').trimEnd();
  const unclosed = detectUnclosedCodeFence(headBody);
  if (unclosed) {
    headBody = `${headBody}\n${unclosed.marker}`;
    if (restBody) {
      restBody = `${unclosed.openLine}\n${restBody}`;
    }
  } else {
    restBody = restBody.trimStart();
  }

  let streamHead = `${headBody}${footer}`;
  if (Buffer.byteLength(streamHead, 'utf8') > limit) {
    const emergencyIdx = sliceUtf8PrefixByBytes(headBody, Math.max(64, limit - footerBytes));
    streamHead = `${headBody.slice(0, emergencyIdx).trimEnd()}${footer}`;
  }

  return {
    fitsSingle: false,
    streamHead,
    remainder: restBody,
  };
}

/**
 * 按 UTF-8 字节预算与换行优先规则切分超长 Markdown，保证每段严格不超过企微单条主动 markdown 消息
 * 4096 UTF-8 字节限制（默认预算 3800 UTF-8 字节，兼容旧参数名 `maxChars`），
 * 并在跨段切分代码块时自动补齐闭合围栏、在下一段首行重开同语言代码块且保留首行缩进。
 */
export function chunkMarkdown(rawText, { maxBytes, maxChars = 3800, maxChunks = 6, labelPrefix = '' } = {}) {
  const text = String(rawText ?? '').trim();
  if (!text) return [];
  const pfx = String(labelPrefix ?? '').trim();
  const limitBytes = Math.max(240, Number(maxBytes ?? maxChars) || 3800);

  const singleCandidate = pfx ? `*(${pfx})*\n${text}` : text;
  if (Buffer.byteLength(singleCandidate, 'utf8') <= limitBytes) {
    return [singleCandidate];
  }

  const truncSuffix = '\n\n> ⚠️ 内容超长，后续部分已省略，请在桌面端 Orca 查看完整记录。';
  const truncSuffixBytes = Buffer.byteLength(truncSuffix, 'utf8');
  const tagHeaderReserveBytes = Buffer.byteLength(pfx ? `*(${pfx} 99/99)*\n` : '*(99/99)*\n', 'utf8');
  const fenceCloseReserveBytes = 24;

  const rawChunks = [];
  let cursor = 0;
  let reopenFenceLine = '';
  let truncated = false;

  while (cursor < text.length) {
    if (rawChunks.length >= maxChunks) {
      truncated = true;
      break;
    }
    const isLastAllowedChunk = rawChunks.length === maxChunks - 1;
    const reopenBytes = reopenFenceLine ? (Buffer.byteLength(reopenFenceLine, 'utf8') + 1) : 0;
    const suffixReserve = isLastAllowedChunk ? truncSuffixBytes : 0;
    const sliceByteBudget = Math.max(
      64,
      limitBytes - tagHeaderReserveBytes - fenceCloseReserveBytes - reopenBytes - suffixReserve,
    );

    const remaining = text.slice(cursor);
    let relEnd = sliceUtf8PrefixByBytes(remaining, sliceByteBudget);
    if (relEnd <= 0) relEnd = 1;

    if (relEnd < remaining.length) {
      const nl = remaining.lastIndexOf('\n', relEnd);
      if (nl > Math.floor(relEnd * 0.4)) {
        relEnd = nl + 1;
      }
    }

    let part = remaining.slice(0, relEnd).trimEnd();
    if (reopenFenceLine) {
      part = `${reopenFenceLine}\n${part}`;
      reopenFenceLine = '';
    }

    const nextCursor = cursor + relEnd;
    const unclosed = detectUnclosedCodeFence(part);
    if (unclosed && nextCursor < text.length) {
      part = `${part}\n${unclosed.marker}`;
      reopenFenceLine = unclosed.openLine;
    } else if (unclosed) {
      part = `${part}\n${unclosed.marker}`;
    }

    rawChunks.push(part);
    cursor = nextCursor;
    while (cursor < text.length && (text[cursor] === '\n' || text[cursor] === '\r')) {
      cursor += 1;
    }
  }

  const total = rawChunks.length;
  return rawChunks.map((part, idx) => {
    const suffix = (truncated && idx === total - 1) ? truncSuffix : '';
    if (total > 1) {
      const tag = pfx ? `${pfx} ${idx + 1}/${total}` : `${idx + 1}/${total}`;
      return `*(${tag})*\n${part}${suffix}`;
    }
    return pfx ? `*(${pfx})*\n${part}${suffix}` : `${part}${suffix}`;
  });
}

export class RingLogger {
  constructor({ capacity = 200, sink = null, getSecrets = () => [] } = {}) {
    this.capacity = capacity;
    this.sink = sink;
    this.getSecrets = getSecrets;
    this.entries = [];
  }

  #push(level, message) {
    const clean = scrubSecrets(message, this.getSecrets());
    const entry = {
      time: formatTimeHMS(Date.now()),
      level,
      text: clean,
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    if (typeof this.sink === 'function') {
      try { this.sink(`[WeCom Bot][${level.toUpperCase()}] ${clean}`); } catch { /* ignore */ }
    }
  }

  info(msg) { this.#push('info', msg); }
  warn(msg) { this.#push('warn', msg); }
  error(msg) { this.#push('error', msg); }

  recent(limit = 50) {
    return this.entries.slice(-Math.max(1, limit));
  }
}
