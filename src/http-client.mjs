// 零依赖共享 HTTP/HTTPS 请求器与企业代理 CONNECT 隧道：
//   - 统一为 WebSocket 网关、官方扫码建连与入站加密媒体下载提供「直连优先 + 黑洞/不可达自动回退 HTTP(S)_PROXY」能力
//   - 直连模式下通过 http/https.request 自定义 lookup 回调单次原子完成 DNS 解析与 IP 网段校验，彻底消除二次解析 TOCTOU 重绑定窗口

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { describeError } from './sanitize.mjs';

export function shouldBypassProxy(hostname, noProxyRaw = '') {
  const host = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
  const rules = String(noProxyRaw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const rule of rules) {
    if (rule === '*') return true;
    const clean = rule.split(':')[0];
    if (host === clean) return true;
    const suffix = clean.startsWith('.') ? clean : `.${clean}`;
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

export function resolveEnvProxyUrl(targetUrl, env = process.env) {
  const noProxy = env?.NO_PROXY || env?.no_proxy || '';
  if (shouldBypassProxy(targetUrl.hostname, noProxy)) return null;
  const isTls = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:';
  const raw = isTls
    ? (env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || '')
    : (env?.HTTP_PROXY || env?.http_proxy || '');
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u;
  } catch { /* ignore non-http proxy */ }
  return null;
}

export function openProxyConnectTunnel(proxyUrl, targetHost, targetPort, timeoutMs, {
  onRequest = null,
  proxyRequestImpl = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const isProxyTls = proxyUrl.protocol === 'https:';
    const headers = { Host: `${targetHost}:${targetPort}` };
    if (proxyUrl.username || proxyUrl.password) {
      const cred = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(cred, 'utf8').toString('base64')}`;
    }
    const makeProxyReq = typeof proxyRequestImpl === 'function'
      ? proxyRequestImpl
      : ((opts) => (isProxyTls ? https : http).request(opts));
    const req = makeProxyReq({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port) || (isProxyTls ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
    });
    onRequest?.(req);
    const timer = setTimeout(() => {
      req.destroy(new Error('HTTP 代理 CONNECT 隧道超时'));
    }, timeoutMs);

    req.once('connect', (res, socket, head) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`HTTP 代理拒绝 CONNECT 隧道 (HTTP ${res.statusCode})`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

const DNS_RESOLUTION_ERR_RE = /^(?:ENOTFOUND|EAI_AGAIN|EAI_FAIL|ENODATA|ESERVFAIL|EREFUSED|ETIMEOUT)$/;
const PROXY_FALLBACK_ERR_RE = /^(?:ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EAI_FAIL|ENODATA|ESERVFAIL|EREFUSED)$/;

function createBlockedHostError(message) {
  const err = new Error(message);
  err.code = 'ESSRF_BLOCKED';
  err.blocked = true;
  return err;
}

export async function resolveAndValidateHostIps(hostname, {
  validateHostIp = null,
  lookupFn = null,
} = {}) {
  const bareHost = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  const directIpVer = net.isIP(bareHost);
  if (directIpVer) {
    if (typeof validateHostIp === 'function') {
      const reason = validateHostIp(bareHost);
      if (reason) throw createBlockedHostError(reason);
    }
    return [{ address: bareHost, family: directIpVer }];
  }

  const resolver = typeof lookupFn === 'function'
    ? lookupFn
    : ((host) => dns.lookup(host, { all: true, verbatim: true }));
  let records;
  try {
    records = await resolver(bareHost);
  } catch (err) {
    if (err && typeof err === 'object' && err.blocked) throw err;
    const wrapped = new Error(`域名解析失败 (${bareHost})：${describeError(err)}`);
    if (err && typeof err === 'object' && err.code) {
      wrapped.code = err.code;
    }
    throw wrapped;
  }

  const list = Array.isArray(records) ? records : (records ? [records] : []);
  const normalized = [];
  for (const item of list) {
    const addr = typeof item === 'string'
      ? item.trim()
      : String(item?.address ?? '').trim();
    if (!addr) continue;
    const fam = (typeof item === 'object' && (item?.family === 4 || item?.family === 6))
      ? item.family
      : (net.isIP(addr) || 4);
    if (typeof validateHostIp === 'function') {
      const reason = validateHostIp(addr);
      if (reason) {
        throw createBlockedHostError(`${reason} (域名 ${bareHost} 解析至 ${addr})`);
      }
    }
    normalized.push({ address: addr, family: fam });
  }

  if (normalized.length === 0) {
    const emptyErr = new Error(`域名未解析到有效地址 (${bareHost})`);
    emptyErr.code = 'ENODATA';
    throw emptyErr;
  }
  return normalized;
}

export function createPinnedLookup({ validateHostIp = null, lookupFn = null } = {}) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const wantAll = typeof options === 'object' && options !== null && options.all === true;
    resolveAndValidateHostIps(hostname, { validateHostIp, lookupFn })
      .then((records) => {
        if (wantAll) {
          cb(null, records);
        } else {
          cb(null, records[0].address, records[0].family);
        }
      })
      .catch((err) => {
        cb(err);
      });
  };
}

function executeSingleHopRequest(target, {
  method = 'GET',
  headers = {},
  timeoutMs = 15_000,
  directProbeTimeoutMs = 4500,
  maxBytes = 25 * 1024 * 1024,
  activeProxyUrl = null,
  fallbackProxyUrl = null,
  validateHostIp = null,
  lookupFn = null,
  signal = null,
  requestImpl = null,
  proxyTunnelImpl = null,
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'));
      return;
    }

    const isSecure = target.protocol === 'https:';
    const port = Number(target.port) || (isSecure ? 443 : 80);
    const reqPath = `${target.pathname || '/'}${target.search || ''}`;
    const budgetMs = fallbackProxyUrl
      ? Math.min(timeoutMs, Math.max(20, Number(directProbeTimeoutMs) || 4500))
      : timeoutMs;

    let currentReq = null;
    let rawTunnel = null;
    let settled = false;
    let fallbackTriggered = false;
    let hopTimer = null;

    const destroyInFlight = () => {
      if (currentReq) {
        const prev = currentReq;
        currentReq = null;
        prev.removeAllListeners?.('response');
        prev.on?.('error', () => {});
        try { prev.destroy(); } catch { /* ignore */ }
      }
      if (rawTunnel) {
        const sock = rawTunnel;
        rawTunnel = null;
        sock.on?.('error', () => {});
        try { sock.destroy(); } catch { /* ignore */ }
      }
    };

    const cleanup = () => {
      if (hopTimer) {
        clearTimeout(hopTimer);
        hopTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onSignalAbort);
      }
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finishOk = (resObj) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(resObj);
    };

    const switchToProxy = () => {
      if (fallbackTriggered || settled || !fallbackProxyUrl) return false;
      fallbackTriggered = true;
      cleanup();
      destroyInFlight();
      settled = true;
      executeSingleHopRequest(target, {
        method,
        headers,
        timeoutMs,
        directProbeTimeoutMs,
        maxBytes,
        activeProxyUrl: fallbackProxyUrl,
        fallbackProxyUrl: null,
        validateHostIp,
        lookupFn,
        signal,
        requestImpl,
        proxyTunnelImpl,
      }).then(resolve, reject);
      return true;
    };

    function onSignalAbort() {
      destroyInFlight();
      finishErr(signal?.reason instanceof Error ? signal.reason : new Error('请求已取消'));
    }

    if (signal) {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }

    hopTimer = setTimeout(() => {
      if (switchToProxy()) return;
      destroyInFlight();
      finishErr(new Error(`HTTP 请求超时 (${budgetMs}ms)`));
    }, budgetMs);

    const run = async () => {
      if (activeProxyUrl) {
        if (typeof validateHostIp === 'function' || typeof lookupFn === 'function') {
          try {
            await resolveAndValidateHostIps(target.hostname, { validateHostIp, lookupFn });
          } catch (dnsErr) {
            // 无外网 DNS 的企业内网依赖代理 CONNECT host:port 代解析外网域名：
            // 本机可解析出内网/元数据 IP 时（dnsErr.blocked）严格阻断；仅本机纯 DNS 未命中（ENOTFOUND/EAI_AGAIN 等）时放行交由代理隧道连接
            const errCode = String(dnsErr?.code ?? '');
            if (dnsErr?.blocked || !DNS_RESOLUTION_ERR_RE.test(errCode)) {
              throw dnsErr;
            }
          }
        }
        const tunnelFn = typeof proxyTunnelImpl === 'function' ? proxyTunnelImpl : openProxyConnectTunnel;
        rawTunnel = await tunnelFn(activeProxyUrl, target.hostname, port, budgetMs, {
          onRequest: (pReq) => { currentReq = pReq; },
        });
        currentReq = null;
        if (settled || fallbackTriggered) {
          destroyInFlight();
          return;
        }
      }

      const usePinnedLookup = !rawTunnel && (typeof validateHostIp === 'function' || typeof lookupFn === 'function');
      const transport = isSecure ? https : http;
      const makeReq = typeof requestImpl === 'function'
        ? requestImpl
        : ((opts) => transport.request(opts));

      const req = makeReq({
        host: target.hostname,
        port,
        path: reqPath,
        method,
        agent: false,
        headers: {
          Host: target.host,
          ...headers,
        },
        ...(usePinnedLookup ? { lookup: createPinnedLookup({ validateHostIp, lookupFn }) } : {}),
        ...(rawTunnel ? {
          createConnection: () => (isSecure
            ? tls.connect({
              socket: rawTunnel,
              servername: target.hostname,
              ALPNProtocols: ['http/1.1'],
            })
            : rawTunnel),
        } : {}),
        ...(isSecure ? { servername: target.hostname } : {}),
      });
      currentReq = req;

      req.once('response', (res) => {
        if (fallbackTriggered || settled) {
          res.resume?.();
          return;
        }
        const status = Number(res.statusCode ?? 0);
        const normHeaders = new Map();
        for (const [k, v] of Object.entries(res.headers || {})) {
          normHeaders.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? ''));
        }
        const headerMap = {
          get(name) {
            return normHeaders.get(String(name ?? '').toLowerCase()) || '';
          },
        };

        if (status >= 300 && status < 400) {
          res.resume?.();
          finishOk({ status, ok: false, headers: headerMap, buffer: Buffer.alloc(0) });
          return;
        }

        const contentLen = Number(headerMap.get('content-length') || 0);
        if (maxBytes > 0 && Number.isFinite(contentLen) && contentLen > maxBytes) {
          res.destroy?.();
          finishErr(new Error(`响应体超过大小上限 (${contentLen} > ${maxBytes} bytes)`));
          return;
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (maxBytes > 0 && total > maxBytes) {
            res.destroy?.();
            finishErr(new Error(`响应体超过大小上限 (>${maxBytes} bytes)`));
            return;
          }
          chunks.push(buf);
        });
        res.once('end', () => {
          finishOk({
            status,
            ok: status >= 200 && status < 300,
            headers: headerMap,
            buffer: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total),
          });
        });
        res.once('error', (err) => finishErr(err));
      });

      req.once('error', (err) => {
        if (fallbackTriggered || settled) return;
        const code = String(err?.code ?? '');
        const canFallback = Boolean(
          fallbackProxyUrl
          && !err?.blocked
          && PROXY_FALLBACK_ERR_RE.test(code),
        );
        if (canFallback && switchToProxy()) return;
        finishErr(err);
      });

      req.end();
    };

    run().catch((err) => {
      if (fallbackTriggered || settled) return;
      const code = String(err?.code ?? '');
      if (fallbackProxyUrl && !err?.blocked && PROXY_FALLBACK_ERR_RE.test(code) && switchToProxy()) {
        return;
      }
      finishErr(err);
    });
  });
}

export async function requestHttpBuffer(urlStr, {
  method = 'GET',
  headers = {},
  timeoutMs = 15_000,
  directProbeTimeoutMs = 4500,
  maxBytes = 25 * 1024 * 1024,
  maxRedirects = 3,
  env = process.env,
  onValidateUrl = null,
  validateHostIp = null,
  lookupFn = null,
  signal = null,
  requestImpl = null,
  proxyTunnelImpl = null,
} = {}) {
  let currentUrl = String(urlStr ?? '').trim();
  const startedAt = Date.now();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (typeof onValidateUrl === 'function') {
      const badReason = onValidateUrl(currentUrl);
      if (badReason) throw new Error(badReason);
    }

    let target;
    try {
      target = new URL(currentUrl);
    } catch {
      throw new Error(`无效的请求 URL: ${currentUrl}`);
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new Error(`不支持的协议: ${target.protocol}`);
    }

    const elapsed = Date.now() - startedAt;
    const minBudgetMs = Math.min(200, Math.max(10, Number(timeoutMs) || 200));
    const remainMs = Math.max(minBudgetMs, timeoutMs - elapsed);
    const proxyUrl = resolveEnvProxyUrl(target, env);
    const forceProxy = env?.ORCA_WECOM_FORCE_PROXY === '1' && Boolean(proxyUrl);

    const res = await executeSingleHopRequest(target, {
      method,
      headers,
      timeoutMs: remainMs,
      directProbeTimeoutMs,
      maxBytes,
      activeProxyUrl: forceProxy ? proxyUrl : null,
      fallbackProxyUrl: forceProxy ? null : proxyUrl,
      validateHostIp,
      lookupFn,
      signal,
      requestImpl,
      proxyTunnelImpl,
    });

    if (res.status >= 300 && res.status < 400) {
      if (hop >= maxRedirects) {
        throw new Error(`HTTP 重定向次数超过上限 (${maxRedirects})`);
      }
      const loc = String(res.headers.get('location') || '').trim();
      if (!loc) {
        throw new Error(`HTTP 重定向缺少 Location 响应头 (HTTP ${res.status})`);
      }
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }

    return {
      ...res,
      finalUrl: currentUrl,
    };
  }

  throw new Error(`HTTP 重定向次数超过上限 (${maxRedirects})`);
}
