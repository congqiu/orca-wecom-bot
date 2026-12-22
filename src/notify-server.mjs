// 本地 127.0.0.1 主动通知回环服务与运行时描述符管理（严禁绑定非回环网卡，所有凭证文件强制 0600 原子落盘）。

import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

import { scrubSecrets } from './sanitize.mjs';

const MAX_BODY_BYTES = 256 * 1024;

export function resolveBridgeHome(env = process.env) {
  const custom = String(env.ORCA_WECOM_BOT_HOME || '').trim();
  if (custom) return custom;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.orca-wecom-bot');
}

export function runtimeDescriptorPath(env = process.env) {
  const explicit = String(env.ORCA_WECOM_BOT_RUNTIME || '').trim();
  if (explicit) return explicit;
  return path.join(resolveBridgeHome(env), 'runtime.json');
}

export function installedMcpPath(env = process.env) {
  return path.join(resolveBridgeHome(env), 'notify-mcp.mjs');
}

/**
 * 严格校验本地回环通知基址，仅允许 `http://127.0.0.1:<1..65535>` 且无额外路径/查询参数，防止篡改 runtime.json 触发 SSRF。
 */
export function verifyLoopbackEndpoint(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (parsed.hostname !== '127.0.0.1') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://127.0.0.1:${port}`;
}

export async function saveRuntimeDescriptor({ endpoint, token, version = '0.1.0' }, env = process.env) {
  const safeEndpoint = verifyLoopbackEndpoint(endpoint);
  if (!safeEndpoint) {
    throw new Error(`拒绝写入非 127.0.0.1 回环通知地址：${endpoint}`);
  }
  const dir = resolveBridgeHome(env);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = runtimeDescriptorPath(env);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  const body = JSON.stringify({
    endpoint: safeEndpoint,
    token: String(token ?? ''),
    version,
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  }, null, 2);
  await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, target);
  return target;
}

export async function clearRuntimeDescriptor(opts = {}, maybeEnv = process.env) {
  const isOptionsObj = Boolean(
    opts
    && typeof opts === 'object'
    && ('expectedToken' in opts || 'expectedPid' in opts || 'env' in opts),
  );
  const env = isOptionsObj ? (opts.env ?? maybeEnv) : (opts || process.env);
  const expectedToken = isOptionsObj ? String(opts.expectedToken ?? '').trim() : '';
  const expectedPid = isOptionsObj ? Number(opts.expectedPid || 0) : 0;
  const target = runtimeDescriptorPath(env);

  if (expectedToken || expectedPid > 0) {
    try {
      const raw = await fs.readFile(target, 'utf8');
      const parsed = JSON.parse(raw);
      if (expectedToken && String(parsed?.token ?? '') !== expectedToken) {
        return { removed: false, reason: 'token_mismatch' };
      }
      if (expectedPid > 0 && Number(parsed?.pid || 0) !== expectedPid) {
        return { removed: false, reason: 'pid_mismatch' };
      }
    } catch (err) {
      if (err?.code === 'ENOENT') return { removed: false, reason: 'missing' };
      return { removed: false, reason: 'unreadable' };
    }
  }

  await fs.unlink(target).catch(() => {});
  return { removed: true };
}

export async function syncNotifyMcpScript(sourceScriptPath, env = process.env) {
  const dir = resolveBridgeHome(env);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = installedMcpPath(env);
  const nextContent = await fs.readFile(sourceScriptPath, 'utf8');
  let prevContent = null;
  try { prevContent = await fs.readFile(target, 'utf8'); } catch { /* not installed yet */ }
  if (prevContent !== nextContent) {
    const tmp = `${target}.tmp.${process.pid}`;
    await fs.writeFile(tmp, nextContent, { encoding: 'utf8', mode: 0o644 });
    await fs.chmod(tmp, 0o644).catch(() => {});
    await fs.rename(tmp, target);
    return { path: target, updated: true };
  }
  return { path: target, updated: false };
}

function safeTokenEquals(expected, provided) {
  const a = Buffer.from(String(expected ?? ''), 'utf8');
  const b = Buffer.from(String(provided ?? ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function writeJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function isLoopbackHostHeader(rawHost) {
  const s = String(rawHost ?? '').trim();
  if (!s) return true;
  const hostOnly = s.replace(/:\d+$/, '').toLowerCase();
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost';
}

export function buildNotifyHttpHandler({ token, onNotify, getSecrets = () => [] }) {
  return (req, res) => {
    const method = String(req.method || '').toUpperCase();
    const urlPath = String(req.url || '').split('?')[0];

    if (method !== 'POST' || (urlPath !== '/notify' && urlPath !== '/callback/notify')) {
      writeJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    if (!isLoopbackHostHeader(req.headers?.host)) {
      writeJson(res, 403, { ok: false, error: 'forbidden_host' });
      return;
    }

    const authHeader = String(req.headers?.authorization || '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (!match || !safeTokenEquals(token, match[1].trim())) {
      writeJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        aborted = true;
        writeJson(res, 413, { ok: false, error: 'payload_too_large' });
        try { req.destroy?.(); } catch { /* ignore */ }
        return;
      }
      chunks.push(buf);
    });

    req.on('end', async () => {
      if (aborted) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        writeJson(res, 400, { ok: false, error: 'invalid_json' });
        return;
      }
      try {
        const result = await onNotify(body || {});
        if (result?.ok) {
          writeJson(res, 200, { ok: true, ...(result.data || {}) });
        } else {
          writeJson(res, Number(result?.status) || 400, {
            ok: false,
            error: scrubSecrets(String(result?.error || 'notify_failed'), getSecrets()),
          });
        }
      } catch (err) {
        writeJson(res, 500, {
          ok: false,
          error: scrubSecrets(String(err?.message || 'internal_error'), getSecrets()),
        });
      }
    });
  };
}

export async function startLoopbackNotifyServer({ port = 0, onNotify, getSecrets = () => [] } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const handler = buildNotifyHttpHandler({ token, onNotify, getSecrets });
  const server = http.createServer(handler);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const endpoint = `http://127.0.0.1:${boundPort}`;

  return {
    port: boundPort,
    endpoint,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
