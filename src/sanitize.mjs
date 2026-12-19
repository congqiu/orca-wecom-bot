// 脱敏、文本切分、短哈希与环形日志工具（零外部依赖）。

import crypto from 'node:crypto';

const KV_SECRET_RE = /\b(secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)\s*([:=])\s*(Bearer\s+)?([^\s"',;}\]]+)/gi;
const URL_WITH_PATH_RE = /\b(https?|wss?):\/\/([^\s/:?#]+(?::\d+)?)(\/[^\s)"'<>]+|\?[^\s)"'<>]+)/gi;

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

  out = out.replace(URL_WITH_PATH_RE, (_m, proto, host) => `${proto}://${host}/…`);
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

/**
 * 按换行优先规则切分超长 Markdown，保证每段不超过企微单条主动消息字符上限（默认 3800 字符，留足安全余量）。
 */
export function chunkMarkdown(rawText, { maxChars = 3800, maxChunks = 6 } = {}) {
  const text = String(rawText ?? '').trim();
  if (!text) return [];
  if (text.length <= maxChars) return [text];

  const bodyBudget = Math.max(200, maxChars - 64);
  const rawChunks = [];
  let cursor = 0;
  let truncated = false;

  while (cursor < text.length) {
    if (rawChunks.length >= maxChunks) {
      truncated = true;
      break;
    }
    let end = Math.min(text.length, cursor + bodyBudget);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      if (nl > cursor + Math.floor(bodyBudget * 0.4)) {
        end = nl + 1;
      }
    }
    rawChunks.push(text.slice(cursor, end).trimEnd());
    cursor = end;
  }

  const total = rawChunks.length;
  return rawChunks.map((part, idx) => {
    const suffix = (truncated && idx === total - 1) ? '\n\n> ⚠️ 内容超长，后续部分已省略，请在桌面端 Orca 查看完整记录。' : '';
    return total > 1 ? `*(${idx + 1}/${total})*\n${part}${suffix}` : `${part}${suffix}`;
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
