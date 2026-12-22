// 企业微信智能机器人长连接客户端（零外部依赖）。
//
// 为什么不用 globalThis.WebSocket（Undici）：
//   企业微信网关 `openws.work.weixin.qq.com` 的外层接入网关在 TLS 握手阶段声明支持 `h2` ALPN，
//   导致 Node 22+ / Electron 内置的 Undici WebSocket 协商进入 HTTP/2 流，但企微后端仅接受
//   HTTP/1.1 `101 Switching Protocols` Upgrade，结果每次握手直接触发 1006 断开。
//   因此这里基于 `node:https` / `node:http` / `node:tls` 显式锁定 `ALPNProtocols: ['http/1.1']`
//   完成 RFC 6455 握手与收发帧（同时自动兼容企业环境 HTTP(S)_PROXY 代理隧道）。

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

import { openProxyConnectTunnel, resolveEnvProxyUrl } from './http-client.mjs';
import {
  chunkMarkdown, describeError, maskToken, newFrameReqId, scrubSecrets, stripWeComThinkBlocks,
} from './sanitize.mjs';

export const DEFAULT_WECOM_GATEWAY = 'wss://openws.work.weixin.qq.com';
export const WECOM_STREAM_BYTE_LIMIT = 20_000;

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_INBOUND_FRAME_BYTES = 16 * 1024 * 1024;

export const GATEWAY_STATE = Object.freeze({
  OFFLINE: 'offline',
  CONNECTING: 'connecting',
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  AUTH_FAILED: 'auth_failed',
  CONFLICT: 'conflict',
});

export function gatewayStateLabel(state) {
  switch (state) {
    case GATEWAY_STATE.ONLINE: return '在线';
    case GATEWAY_STATE.CONNECTING: return '连接中';
    case GATEWAY_STATE.RECONNECTING: return '重连中';
    case GATEWAY_STATE.AUTH_FAILED: return '凭证无效';
    case GATEWAY_STATE.CONFLICT: return '异地抢占已暂停';
    default: return '未连接';
  }
}

export function computeSecWebSocketAccept(secKey) {
  return crypto
    .createHash('sha1')
    .update(`${secKey}${WS_MAGIC_GUID}`, 'utf8')
    .digest('base64');
}

export function encodeClientFrame(opcode, payloadBuf) {
  const body = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : Buffer.from(String(payloadBuf ?? ''), 'utf8');
  const len = body.length;
  const maskKey = crypto.randomBytes(4);

  let headerLen;
  if (len < 126) headerLen = 6;
  else if (len <= 0xffff) headerLen = 8;
  else headerLen = 14;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let maskOffset;
  if (len < 126) {
    frame[1] = 0x80 | len;
    maskOffset = 2;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    maskOffset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    maskOffset = 10;
  }

  maskKey.copy(frame, maskOffset);
  const dataOffset = maskOffset + 4;
  for (let i = 0; i < len; i++) {
    frame[dataOffset + i] = body[i] ^ maskKey[i & 3];
  }
  return frame;
}

export function decodeWireFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const rsv = first & 0x70;
    const opcode = first & 0x0f;
    if (rsv !== 0) {
      throw new Error(`收到不支持的 WebSocket RSV 扩展位 (0x${rsv.toString(16)})`);
    }

    const isMasked = (second & 0x80) !== 0;
    let payloadLen = second & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      if (bigLen > BigInt(MAX_INBOUND_FRAME_BYTES)) {
        throw new Error(`入站 WebSocket 帧体积超限 (${bigLen} bytes)`);
      }
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    if (payloadLen > MAX_INBOUND_FRAME_BYTES) {
      throw new Error(`入站 WebSocket 帧体积超限 (${payloadLen} bytes)`);
    }

    let maskKey = null;
    if (isMasked) {
      if (cursor + 4 > buffer.length) break;
      maskKey = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    if (cursor + payloadLen > buffer.length) break;

    let payload = buffer.subarray(cursor, cursor + payloadLen);
    if (isMasked) {
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ maskKey[i & 3];
      }
      payload = unmasked;
    } else {
      payload = Buffer.from(payload);
    }

    frames.push({ fin, opcode, payload });
    offset = cursor + payloadLen;
  }

  return {
    frames,
    rest: offset === 0 ? buffer : buffer.subarray(offset),
  };
}

function peekFirstFrameRequiredBytes(chunks, totalBytes) {
  if (totalBytes < 2) return Infinity;
  const needHdr = Math.min(totalBytes, 14);
  let hdr;
  if (chunks[0].length >= needHdr) {
    hdr = chunks[0];
  } else {
    hdr = Buffer.allocUnsafe(needHdr);
    let copied = 0;
    for (const c of chunks) {
      const take = Math.min(c.length, needHdr - copied);
      c.copy(hdr, copied, 0, take);
      copied += take;
      if (copied >= needHdr) break;
    }
  }
  if ((hdr[0] & 0x70) !== 0) return 0;
  const maskBytes = (hdr[1] & 0x80) !== 0 ? 4 : 0;
  const len7 = hdr[1] & 0x7f;
  if (len7 < 126) return 2 + maskBytes + len7;
  if (len7 === 126) {
    if (hdr.length < 4) return Infinity;
    const len16 = hdr.readUInt16BE(2);
    return len16 > MAX_INBOUND_FRAME_BYTES ? 0 : (4 + maskBytes + len16);
  }
  if (hdr.length < 10) return Infinity;
  const len64 = hdr.readBigUInt64BE(2);
  if (len64 > BigInt(MAX_INBOUND_FRAME_BYTES)) return 0;
  return 10 + maskBytes + Number(len64);
}

/**
 * 显式锁定 `ALPNProtocols: ['http/1.1']` 的标准接口兼容 WebSocket 传输层。
 */
export class Http1WebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  #socket = null;
  #req = null;
  #handshakeTimer = null;
  #directProbeTimeoutMs = 4500;
  #requestImpl = null;
  #proxyTunnelImpl = null;
  #rxChunks = [];
  #rxBytes = 0;
  #fragChunks = [];
  #fragBytes = 0;
  #fragOpcode = 0;

  constructor(url, {
    handshakeTimeoutMs = 15_000,
    directProbeTimeoutMs = 4500,
    env = process.env,
    requestImpl = null,
    proxyTunnelImpl = null,
  } = {}) {
    this.url = String(url ?? '');
    this.readyState = Http1WebSocket.CONNECTING;
    this.#directProbeTimeoutMs = Math.max(20, Number(directProbeTimeoutMs) || 4500);
    this.#requestImpl = typeof requestImpl === 'function' ? requestImpl : null;
    this.#proxyTunnelImpl = typeof proxyTunnelImpl === 'function' ? proxyTunnelImpl : null;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;

    this.#initiate(handshakeTimeoutMs, env);
  }

  send(data) {
    if (this.readyState !== Http1WebSocket.OPEN || !this.#socket) {
      throw new Error('WebSocket 尚未处于 OPEN 状态');
    }
    const isBin = Buffer.isBuffer(data) || ArrayBuffer.isView(data) || data instanceof ArrayBuffer;
    const buf = Buffer.isBuffer(data)
      ? data
      : (data instanceof ArrayBuffer
        ? Buffer.from(data)
        : (ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(String(data ?? ''), 'utf8')));
    this.#socket.write(encodeClientFrame(isBin ? 0x2 : 0x1, buf));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === Http1WebSocket.CLOSED || this.readyState === Http1WebSocket.CLOSING) return;
    this.#clearHandshakeTimer();

    if (this.#req) {
      const pendingReq = this.#req;
      this.#req = null;
      pendingReq.on?.('error', () => {});
      try { pendingReq.destroy(); } catch { /* ignore */ }
    }

    const wasOpen = this.readyState === Http1WebSocket.OPEN;
    this.readyState = Http1WebSocket.CLOSING;

    if (wasOpen && this.#socket && !this.#socket.destroyed) {
      const reasonBytes = Buffer.from(String(reason ?? ''), 'utf8').subarray(0, 120);
      const closePayload = Buffer.allocUnsafe(2 + reasonBytes.length);
      closePayload.writeUInt16BE(Number.isInteger(code) ? code : 1000, 0);
      reasonBytes.copy(closePayload, 2);
      try { this.#socket.write(encodeClientFrame(0x8, closePayload)); } catch { /* ignore */ }
    }

    const sock = this.#socket;
    this.#socket = null;
    const finalize = () => {
      try { sock?.end(); } catch { /* ignore */ }
      try { sock?.destroy(); } catch { /* ignore */ }
      this.#finalizeClose(code, reason);
    };
    if (wasOpen && sock) {
      const t = setTimeout(finalize, 50);
      t?.unref?.();
    } else {
      finalize();
    }
  }

  async #initiate(timeoutMs, env) {
    let target;
    try {
      target = new URL(this.url);
    } catch {
      queueMicrotask(() => this.#abortWithError(new Error(`无效的网关 URL: ${this.url}`)));
      return;
    }
    if (target.protocol !== 'wss:' && target.protocol !== 'ws:') {
      queueMicrotask(() => this.#abortWithError(new Error(`不支持的协议: ${target.protocol}`)));
      return;
    }

    const proxyUrl = resolveEnvProxyUrl(target, env);
    const forceProxy = env?.ORCA_WECOM_FORCE_PROXY === '1' && Boolean(proxyUrl);

    if (forceProxy) {
      await this.#attemptUpgrade(target, timeoutMs, proxyUrl, null);
      return;
    }

    // 默认优先直连（避免开发机为海外 AI 工具配置的代理劫持国内企微长连接），直连不可达或黑洞超时且存在代理配置时自动回退代理隧道
    await this.#attemptUpgrade(target, timeoutMs, null, proxyUrl);
  }

  async #attemptUpgrade(target, timeoutMs, activeProxyUrl, fallbackProxyUrl) {
    if (this.readyState !== Http1WebSocket.CONNECTING) return;

    const isSecure = target.protocol === 'wss:';
    const port = Number(target.port) || (isSecure ? 443 : 80);
    const reqPath = `${target.pathname || '/'}${target.search || ''}`;
    const secKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeSecWebSocketAccept(secKey);
    const attemptBudgetMs = fallbackProxyUrl
      ? Math.min(timeoutMs, this.#directProbeTimeoutMs)
      : timeoutMs;

    let fallbackTriggered = false;
    const switchToFallbackProxy = () => {
      if (fallbackTriggered || !fallbackProxyUrl || this.readyState !== Http1WebSocket.CONNECTING) {
        return false;
      }
      fallbackTriggered = true;
      this.#clearHandshakeTimer();
      const curReq = this.#req;
      this.#req = null;
      if (curReq) {
        curReq.removeAllListeners?.('upgrade');
        curReq.removeAllListeners?.('response');
        curReq.on?.('error', () => {});
        try { curReq.destroy(); } catch { /* ignore */ }
      }
      this.#attemptUpgrade(target, timeoutMs, fallbackProxyUrl, null).catch((e) => this.#abortWithError(e));
      return true;
    };

    this.#clearHandshakeTimer();
    this.#handshakeTimer = setTimeout(() => {
      if (switchToFallbackProxy()) return;
      this.#abortWithError(new Error(`WebSocket 握手超时 (${attemptBudgetMs}ms)`));
    }, attemptBudgetMs);

    let rawTunnel = null;
    if (activeProxyUrl) {
      try {
        const tunnelFn = this.#proxyTunnelImpl || openProxyConnectTunnel;
        rawTunnel = await tunnelFn(activeProxyUrl, target.hostname, port, attemptBudgetMs, {
          onRequest: (proxyReq) => { this.#req = proxyReq; },
        });
        this.#req = null;
        if (this.readyState !== Http1WebSocket.CONNECTING) {
          rawTunnel.destroy();
          return;
        }
      } catch (err) {
        this.#req = null;
        if (this.readyState !== Http1WebSocket.CONNECTING) return;
        this.#abortWithError(err);
        return;
      }
    }

    if (this.readyState !== Http1WebSocket.CONNECTING) {
      rawTunnel?.destroy();
      return;
    }

    const transport = isSecure ? https : http;
    const makeReq = this.#requestImpl || ((opts) => transport.request(opts));
    const req = makeReq({
      host: target.hostname,
      port,
      path: reqPath,
      method: 'GET',
      agent: false,
      ...(rawTunnel ? {
        createConnection: () => (isSecure
          ? tls.connect({
            socket: rawTunnel,
            servername: target.hostname,
            ALPNProtocols: ['http/1.1'],
          })
          : rawTunnel),
      } : {}),
      ...(isSecure ? { servername: target.hostname, ALPNProtocols: ['http/1.1'] } : {}),
      headers: {
        Host: target.host,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': secKey,
        'Sec-WebSocket-Version': '13',
      },
    });
    this.#req = req;

    req.once('upgrade', (res, socket, head) => {
      if (fallbackTriggered) {
        socket.destroy();
        return;
      }
      this.#req = null;
      this.#clearHandshakeTimer();

      if (this.readyState !== Http1WebSocket.CONNECTING) {
        socket.destroy();
        return;
      }

      const actualAccept = String(res.headers['sec-websocket-accept'] ?? '').trim();
      if (res.statusCode !== 101 || actualAccept !== expectedAccept) {
        socket.destroy();
        this.#abortWithError(new Error(`网关握手校验未通过 (HTTP ${res.statusCode})`));
        return;
      }

      this.#socket = socket;
      this.readyState = Http1WebSocket.OPEN;
      socket.setNoDelay?.(true);
      socket.setKeepAlive?.(true, 15_000);

      socket.on('data', (chunk) => this.#consumeChunk(chunk));
      socket.once('error', (err) => this.#abortWithError(err));
      socket.once('close', () => {
        if (this.readyState !== Http1WebSocket.CLOSED) {
          this.#finalizeClose(1006, 'TCP 连接已中断');
        }
      });

      this.#safeFire('onopen', {});
      if (head && head.length > 0) {
        this.#consumeChunk(head);
      }
    });

    req.once('response', (res) => {
      if (fallbackTriggered) {
        res.resume();
        return;
      }
      this.#req = null;
      res.resume();
      this.#abortWithError(new Error(`网关未升级 WebSocket（返回 HTTP ${res.statusCode}）`));
    });

    req.once('error', (err) => {
      if (fallbackTriggered) return;
      if (this.#req === req) this.#req = null;
      const code = String(err?.code ?? '');
      const canFallbackProxy = Boolean(
        fallbackProxyUrl
        && this.readyState === Http1WebSocket.CONNECTING
        && /^(?:ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET)$/.test(code),
      );
      if (canFallbackProxy && switchToFallbackProxy()) {
        return;
      }
      this.#abortWithError(err);
    });

    req.end();
  }

  #consumeChunk(chunk) {
    if (this.readyState === Http1WebSocket.CLOSED || !chunk || chunk.length === 0) return;
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.#rxChunks.push(bufChunk);
    this.#rxBytes += bufChunk.length;

    const needed = peekFirstFrameRequiredBytes(this.#rxChunks, this.#rxBytes);
    if (this.#rxBytes < needed) return;

    const combined = this.#rxChunks.length === 1
      ? this.#rxChunks[0]
      : Buffer.concat(this.#rxChunks, this.#rxBytes);

    let decoded;
    try {
      decoded = decodeWireFrames(combined);
    } catch (err) {
      this.#abortWithError(err);
      return;
    }
    this.#rxChunks = decoded.rest.length > 0 ? [decoded.rest] : [];
    this.#rxBytes = decoded.rest.length;

    for (const frame of decoded.frames) {
      this.#dispatchWireFrame(frame);
      if (this.readyState === Http1WebSocket.CLOSED) return;
    }
  }

  #dispatchWireFrame({ fin, opcode, payload }) {
    // RFC 6455 §5.5：控制帧（0x8 Close / 0x9 Ping / 0xA Pong）可穿插在分片消息中间，独立处理
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      if (this.readyState === Http1WebSocket.OPEN && this.#socket && !this.#socket.destroyed) {
        const echo = Buffer.allocUnsafe(2);
        echo.writeUInt16BE(code === 1005 ? 1000 : code, 0);
        try { this.#socket.write(encodeClientFrame(0x8, echo)); } catch { /* ignore */ }
      }
      const sock = this.#socket;
      this.#socket = null;
      try { sock?.end(); } catch { /* ignore */ }
      this.#finalizeClose(code, reason);
      return;
    }

    if (opcode === 0x9) {
      if (this.readyState === Http1WebSocket.OPEN && this.#socket && !this.#socket.destroyed) {
        try { this.#socket.write(encodeClientFrame(0xa, payload)); } catch { /* ignore */ }
      }
      return;
    }

    if (opcode === 0xa) {
      return;
    }

    // 数据帧（0x1 Text / 0x2 Binary / 0x0 Continuation）
    if (opcode === 0x0) {
      if (this.#fragOpcode === 0) {
        this.#abortWithError(new Error('收到无起始帧的 WebSocket 分片续帧'));
        return;
      }
      const nextTotal = this.#fragBytes + payload.length;
      if (nextTotal > MAX_INBOUND_FRAME_BYTES) {
        this.#abortWithError(new Error(`入站 WebSocket 分片累计体积超限 (${nextTotal} bytes)`));
        return;
      }
      this.#fragChunks.push(payload);
      this.#fragBytes = nextTotal;
    } else if (opcode === 0x1 || opcode === 0x2) {
      if (this.#fragOpcode !== 0) {
        this.#abortWithError(new Error('WebSocket 分片消息尚未闭合前收到新起始数据帧'));
        return;
      }
      this.#fragOpcode = opcode;
      this.#fragChunks = [payload];
      this.#fragBytes = payload.length;
    } else {
      return;
    }

    if (!fin) return;

    const fullPayload = this.#fragChunks.length === 1
      ? this.#fragChunks[0]
      : Buffer.concat(this.#fragChunks, this.#fragBytes);
    const msgOp = this.#fragOpcode;
    this.#fragChunks = [];
    this.#fragBytes = 0;
    this.#fragOpcode = 0;

    if (msgOp === 0x1) {
      this.#safeFire('onmessage', { data: fullPayload.toString('utf8') });
    } else {
      this.#safeFire('onmessage', { data: fullPayload });
    }
  }

  #abortWithError(err) {
    if (this.readyState === Http1WebSocket.CLOSED) return;
    this.#clearHandshakeTimer();
    const msg = err?.message || String(err ?? '连接错误');
    this.#safeFire('onerror', { error: err, message: msg });
    const req = this.#req;
    this.#req = null;
    req?.on?.('error', () => {});
    try { req?.destroy(); } catch { /* ignore */ }
    const sock = this.#socket;
    this.#socket = null;
    try { sock?.destroy(); } catch { /* ignore */ }
    this.#finalizeClose(1006, msg);
  }

  #finalizeClose(code, reason) {
    if (this.readyState === Http1WebSocket.CLOSED) return;
    this.#clearHandshakeTimer();
    this.readyState = Http1WebSocket.CLOSED;
    this.#rxChunks = [];
    this.#rxBytes = 0;
    this.#fragChunks = [];
    this.#fragBytes = 0;
    this.#fragOpcode = 0;
    this.#safeFire('onclose', { code, reason, wasClean: code === 1000 });
  }

  #clearHandshakeTimer() {
    if (this.#handshakeTimer) {
      clearTimeout(this.#handshakeTimer);
      this.#handshakeTimer = null;
    }
  }

  #safeFire(handlerName, event) {
    const fn = this[handlerName];
    if (typeof fn === 'function') {
      try { fn(event); } catch { /* ignore */ }
    }
  }
}

function decodeWsDataSync(raw) {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  }
  if (raw && typeof raw.text === 'function') return null;
  return String(raw ?? '');
}

async function decodeWsData(raw) {
  const sync = decodeWsDataSync(raw);
  if (sync !== null) return sync;
  return await raw.text();
}

const PERMANENT_AUTH_ERRCODES = new Set([
  40001, 40003, 40013, 40014, 40056, 40093, 40094,
  41001, 41002, 41004, 42001, 48002, 48009, 60020,
  84019, 93000, 93004, 93008, 301002,
]);

export function isPermanentSubscribeAuthError(errcode) {
  return PERMANENT_AUTH_ERRCODES.has(Number(errcode));
}

export class WeComGatewayClient {
  #secret = '';
  #ws = null;
  #pendingAcks = new Map();
  #pingTimer = null;
  #reconnectTimer = null;
  #backoffStep = 0;
  #active = false;
  #lastSocketErr = '';

  constructor({
    channelId,
    label = '',
    botId,
    secret,
    gatewayUrl = DEFAULT_WECOM_GATEWAY,
    WebSocketImpl = Http1WebSocket,
    onInbound = null,
    onStateChange = null,
    logger = null,
    pingIntervalMs = 25_000,
    ackTimeoutMs = 12_000,
    uploadRetryBaseMs = 60,
  } = {}) {
    this.channelId = channelId;
    this.label = label || channelId;
    this.botId = String(botId ?? '').trim();
    this.#secret = String(secret ?? '').trim();
    this.gatewayUrl = String(gatewayUrl || DEFAULT_WECOM_GATEWAY).trim() || DEFAULT_WECOM_GATEWAY;
    this.WebSocketImpl = WebSocketImpl || Http1WebSocket;
    this.onInbound = onInbound;
    this.onStateChange = onStateChange;
    this.logger = logger;
    this.pingIntervalMs = pingIntervalMs;
    this.ackTimeoutMs = ackTimeoutMs;
    this.uploadRetryBaseMs = Math.max(0, Number(uploadRetryBaseMs ?? 60));

    this.state = GATEWAY_STATE.OFFLINE;
    this.detail = '';
    this.onlineAt = 0;
    this.lastActiveAt = 0;
  }

  get isOnline() {
    return this.state === GATEWAY_STATE.ONLINE && Boolean(this.#ws);
  }

  snapshot() {
    return {
      state: this.state,
      stateLabel: gatewayStateLabel(this.state),
      detail: this.detail,
      onlineAt: this.onlineAt,
      lastActiveAt: this.lastActiveAt,
    };
  }

  configure({ label, botId, secret, gatewayUrl } = {}) {
    let needRestart = false;
    if (typeof label === 'string' && label.trim()) this.label = label.trim();
    if (typeof botId === 'string' && botId.trim() && botId.trim() !== this.botId) {
      this.botId = botId.trim();
      needRestart = true;
    }
    if (typeof secret === 'string' && secret.trim() && secret.trim() !== this.#secret) {
      this.#secret = secret.trim();
      needRestart = true;
    }
    if (typeof gatewayUrl === 'string') {
      const nextGw = gatewayUrl.trim() || DEFAULT_WECOM_GATEWAY;
      if (nextGw !== this.gatewayUrl) {
        this.gatewayUrl = nextGw;
        needRestart = true;
      }
    }
    if (needRestart && this.#active) {
      this.stop();
      this.start();
    }
  }

  start() {
    if (typeof this.WebSocketImpl !== 'function') {
      this.#transition(GATEWAY_STATE.OFFLINE, '缺少可用的 WebSocket 传输实现');
      return;
    }
    if (this.#active && this.#ws) return;
    this.#active = true;
    this.#backoffStep = 0;
    this.#openSocket(GATEWAY_STATE.CONNECTING);
  }

  stop() {
    this.#active = false;
    this.#clearTimers();
    this.#rejectAllPending('连接已关闭');
    const sock = this.#ws;
    this.#ws = null;
    if (sock) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try { sock.close(1000, 'plugin_stop'); } catch { /* ignore */ }
    }
    this.onlineAt = 0;
    this.#transition(GATEWAY_STATE.OFFLINE, '');
  }

  async replyStream(callbackReqId, content, { streamId = '', finish = false } = {}) {
    const reqId = String(callbackReqId ?? '').trim();
    if (!reqId) return { ok: false, error: '缺少回调 req_id' };
    const text = String(content ?? '');
    if (Buffer.byteLength(text, 'utf8') > WECOM_STREAM_BYTE_LIMIT) {
      return { ok: false, error: '超出企微单条 stream 流式气泡 20KB 上限' };
    }
    const sid = String(streamId || `st_${reqId}`).trim();
    return this.#requestFrame({
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: {
        msgtype: 'stream',
        stream: {
          id: sid,
          finish: Boolean(finish),
          content: text,
        },
      },
    });
  }

  async replyOnce(callbackReqId, content) {
    return this.replyStream(callbackReqId, content, {
      streamId: `once_${callbackReqId}`,
      finish: true,
    });
  }

  /**
   * 响应 enter_chat 进入会话事件下发欢迎语或欢迎卡片（官方限制须在收到事件后 5 秒内调用）。
   */
  async replyWelcome(callbackReqId, welcomeBody) {
    const reqId = String(callbackReqId ?? '').trim();
    if (!reqId) return { ok: false, error: '缺少欢迎语回调 req_id' };
    let body = null;
    if (typeof welcomeBody === 'string') {
      const content = welcomeBody.trim();
      if (!content) return { ok: false, error: '欢迎语文本为空' };
      body = { msgtype: 'text', text: { content } };
    } else if (welcomeBody && typeof welcomeBody === 'object') {
      if (welcomeBody.msgtype === 'text' && welcomeBody.text?.content) {
        body = { msgtype: 'text', text: { content: String(welcomeBody.text.content) } };
      } else if (welcomeBody.msgtype === 'template_card' && welcomeBody.template_card) {
        body = { msgtype: 'template_card', template_card: welcomeBody.template_card };
      } else if (welcomeBody.card_type) {
        body = { msgtype: 'template_card', template_card: welcomeBody };
      }
    }
    if (!body) return { ok: false, error: '无效的欢迎语消息体' };
    return this.#requestFrame({
      cmd: 'aibot_respond_welcome_msg',
      headers: { req_id: reqId },
      body,
    }, { timeoutMs: Math.min(this.ackTimeoutMs, 5000) });
  }

  async replyTemplateCard(callbackReqId, templateCard) {
    const reqId = String(callbackReqId ?? '').trim();
    if (!reqId || !templateCard || typeof templateCard !== 'object') {
      return { ok: false, error: '缺少模板卡片回复回调 req_id 或 template_card' };
    }
    return this.#requestFrame({
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: {
        msgtype: 'template_card',
        template_card: templateCard,
      },
    });
  }

  async pushMarkdown(chatId, markdown, { chatType = 0, labelPrefix = '', maxChunks = 6 } = {}) {
    const target = String(chatId ?? '').trim();
    if (!target) return { ok: false, error: '目标 chatId 为空' };
    const cleanMd = stripWeComThinkBlocks(markdown);
    const chunks = chunkMarkdown(cleanMd, { labelPrefix, maxChunks });
    if (chunks.length === 0) return { ok: false, error: '推送内容为空' };
    const cType = (chatType === 1 || chatType === 2) ? chatType : 0;
    for (const part of chunks) {
      const r = await this.#requestFrame({
        cmd: 'aibot_send_msg',
        headers: { req_id: newFrameReqId('push') },
        body: {
          chatid: target,
          ...(cType ? { chat_type: cType } : {}),
          msgtype: 'markdown',
          markdown: { content: part },
        },
      });
      if (!r.ok) return r;
    }
    return { ok: true, chunks: chunks.length };
  }

  async pushCard(chatId, card, { chatType = 0 } = {}) {
    const target = String(chatId ?? '').trim();
    if (!target || !card || typeof card !== 'object') {
      return { ok: false, error: '无效的模板卡片参数' };
    }
    const cType = (chatType === 1 || chatType === 2) ? chatType : 0;
    return this.#requestFrame({
      cmd: 'aibot_send_msg',
      headers: { req_id: newFrameReqId('card') },
      body: {
        chatid: target,
        ...(cType ? { chat_type: cType } : {}),
        msgtype: 'template_card',
        template_card: card,
      },
    });
  }

  /**
   * 响应 template_card_event 事件原位更新模板卡片（官方限制须在收到事件后 5 秒内调用）。
   */
  async updateTemplateCard(callbackReqId, templateCard, { userIds = [] } = {}) {
    const reqId = String(callbackReqId ?? '').trim();
    if (!reqId || !templateCard || typeof templateCard !== 'object') {
      return { ok: false, error: '缺少卡片更新回调 req_id 或 template_card' };
    }
    const scopedUsers = Array.isArray(userIds)
      ? userIds.map((u) => String(u ?? '').trim()).filter(Boolean)
      : [];
    return this.#requestFrame({
      cmd: 'aibot_respond_update_msg',
      headers: { req_id: reqId },
      body: {
        response_type: 'update_template_card',
        ...(scopedUsers.length > 0 ? { userids: scopedUsers } : {}),
        template_card: templateCard,
      },
    }, { timeoutMs: Math.min(this.ackTimeoutMs, 5000) });
  }

  /**
   * 通过企业微信长连接执行三步分片上传临时素材（init → chunk × N → finish），返回 media_id。
   * 单个分片原始字节 <= 512 KiB，最多 100 片；按片数自适应并发并带单分片最多 2 次幂等重试。
   */
  async uploadMedia(fileBuffer, {
    type = 'file',
    filename = 'attachment.bin',
    md5 = '',
    chunkSize = 512 * 1024,
    maxRetries = 2,
    retryBaseDelayMs = this.uploadRetryBaseMs,
  } = {}) {
    const buf = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer ?? '');
    if (buf.length < 5) {
      return { ok: false, error: '上传素材大小不能少于 5 字节' };
    }
    const mediaType = /^(?:file|image|voice|video)$/.test(type) ? type : 'file';
    const stepBytes = Math.max(1024, Math.min(512 * 1024, Number(chunkSize) || (512 * 1024)));
    const totalChunks = Math.ceil(buf.length / stepBytes);
    if (totalChunks > 100) {
      return { ok: false, error: `文件分片数 (${totalChunks}) 超过企业微信 100 片上限` };
    }
    const digestMd5 = String(md5 || '').trim() || crypto.createHash('md5').update(buf).digest('hex');
    const safeFilename = String(filename || 'attachment.bin').trim().slice(0, 240) || 'attachment.bin';
    const uploadTimeoutMs = Math.max(this.ackTimeoutMs, 30_000);

    const initRes = await this.#requestFrame({
      cmd: 'aibot_upload_media_init',
      headers: { req_id: newFrameReqId('up_init') },
      body: {
        type: mediaType,
        filename: safeFilename,
        total_size: buf.length,
        total_chunks: totalChunks,
        md5: digestMd5,
      },
    }, { timeoutMs: uploadTimeoutMs });
    if (!initRes.ok) return initRes;

    const uploadId = String(initRes.frame?.body?.upload_id ?? initRes.frame?.upload_id ?? '').trim();
    if (!uploadId) {
      return { ok: false, error: '企业微信未返回有效的 upload_id' };
    }

    const concurrency = totalChunks <= 4 ? totalChunks : (totalChunks <= 10 ? 3 : 2);
    let nextIndex = 0;
    let chunkError = null;

    const uploadOneChunk = async (idx) => {
      const start = idx * stepBytes;
      const slice = buf.subarray(start, Math.min(buf.length, start + stepBytes));
      const b64 = slice.toString('base64');
      let lastRes = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (chunkError) return;
        if (attempt > 0 && retryBaseDelayMs > 0) {
          const expMs = Math.min(2500, retryBaseDelayMs * (2 ** (attempt - 1)));
          const jitterMs = Math.max(1, Math.round(expMs * (0.8 + Math.random() * 0.4)));
          await new Promise((r) => {
            setTimeout(r, jitterMs);
          });
          if (chunkError || !this.#active) return;
        }
        lastRes = await this.#requestFrame({
          cmd: 'aibot_upload_media_chunk',
          headers: { req_id: newFrameReqId(`up_c${idx}`) },
          body: {
            upload_id: uploadId,
            chunk_index: idx,
            base64_data: b64,
          },
        }, { timeoutMs: uploadTimeoutMs });
        if (lastRes.ok) return;
      }
      if (!chunkError) {
        chunkError = lastRes || { ok: false, error: `上传第 ${idx + 1}/${totalChunks} 分片失败` };
      }
    };

    const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
      while (!chunkError) {
        const idx = nextIndex++;
        if (idx >= totalChunks) break;
        await uploadOneChunk(idx);
      }
    });
    await Promise.all(workers);
    if (chunkError) return chunkError;

    const finRes = await this.#requestFrame({
      cmd: 'aibot_upload_media_finish',
      headers: { req_id: newFrameReqId('up_fin') },
      body: { upload_id: uploadId },
    }, { timeoutMs: uploadTimeoutMs });
    if (!finRes.ok) return finRes;

    const mediaId = String(finRes.frame?.body?.media_id ?? finRes.frame?.media_id ?? '').trim();
    if (!mediaId) {
      return { ok: false, error: '企业微信合并素材后未返回 media_id' };
    }
    return {
      ok: true,
      mediaId,
      type: String(finRes.frame?.body?.type || mediaType),
      chunks: totalChunks,
    };
  }

  async replyMedia(callbackReqId, mediaType, mediaId, videoMeta = null) {
    const reqId = String(callbackReqId ?? '').trim();
    const mid = String(mediaId ?? '').trim();
    const mType = /^(?:file|image|voice|video)$/.test(mediaType) ? mediaType : 'file';
    if (!reqId || !mid) return { ok: false, error: '缺少媒体回复参数' };
    const mediaPayload = { media_id: mid };
    if (mType === 'video' && videoMeta && typeof videoMeta === 'object') {
      if (videoMeta.title) mediaPayload.title = String(videoMeta.title).slice(0, 64);
      if (videoMeta.description) mediaPayload.description = String(videoMeta.description).slice(0, 512);
    }
    return this.#requestFrame({
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: {
        msgtype: mType,
        [mType]: mediaPayload,
      },
    });
  }

  async pushMedia(chatId, mediaType, mediaId, { chatType = 0, videoMeta = null } = {}) {
    const target = String(chatId ?? '').trim();
    const mid = String(mediaId ?? '').trim();
    const mType = /^(?:file|image|voice|video)$/.test(mediaType) ? mediaType : 'file';
    if (!target || !mid) return { ok: false, error: '目标会话或 media_id 为空' };
    const cType = (chatType === 1 || chatType === 2) ? chatType : 0;
    const mediaPayload = { media_id: mid };
    if (mType === 'video' && videoMeta && typeof videoMeta === 'object') {
      if (videoMeta.title) mediaPayload.title = String(videoMeta.title).slice(0, 64);
      if (videoMeta.description) mediaPayload.description = String(videoMeta.description).slice(0, 512);
    }
    return this.#requestFrame({
      cmd: 'aibot_send_msg',
      headers: { req_id: newFrameReqId('media') },
      body: {
        chatid: target,
        ...(cType ? { chat_type: cType } : {}),
        msgtype: mType,
        [mType]: mediaPayload,
      },
    });
  }

  // ------------------------------------------------------------------ 内部协议

  #openSocket(initialState) {
    if (!this.#active) return;
    this.#clearTimers();
    this.#lastSocketErr = '';
    this.#transition(initialState, '');

    let sock;
    try {
      sock = new this.WebSocketImpl(this.gatewayUrl);
    } catch (err) {
      const reason = describeError(err, [this.#secret]);
      this.logger?.warn(`[${this.label}] 创建 WebSocket 失败：${reason}`);
      this.#scheduleReconnect(reason);
      return;
    }

    this.#ws = sock;

    sock.onopen = () => {
      if (this.#ws !== sock || !this.#active) return;
      this.#authenticate(sock);
    };

    sock.onmessage = (ev) => {
      if (this.#ws !== sock || !this.#active) return;
      const payload = ev?.data ?? ev;
      const syncText = decodeWsDataSync(payload);
      if (syncText !== null) {
        this.#handleFrameText(sock, syncText);
        return;
      }
      decodeWsData(payload).then((raw) => {
        if (this.#active) this.#handleFrameText(sock, raw);
      }).catch(() => {});
    };

    sock.onerror = (ev) => {
      if (this.#ws !== sock || !this.#active) return;
      const errMsg = ev?.message ? scrubSecrets(ev.message, [this.#secret]) : '网络链路波动';
      this.#lastSocketErr = errMsg;
      this.detail = errMsg;
    };

    sock.onclose = (ev) => {
      if (this.#ws !== sock) return;
      this.#ws = null;
      this.#clearPing();
      this.#rejectAllPending('连接已断开');
      if (!this.#active || this.state === GATEWAY_STATE.AUTH_FAILED) return;
      const closeReason = ev?.reason ? scrubSecrets(String(ev.reason), [this.#secret]) : '';
      const extra = closeReason || this.#lastSocketErr;
      const code = ev?.code ? `code=${ev.code}` : '连接中断';
      const summary = extra && extra !== code ? `${code} · ${extra}` : code;
      this.logger?.warn(`[${this.label}] 企业微信长连接断开（${summary}），准备自动重连。`);
      this.#scheduleReconnect(summary);
    };
  }

  async #authenticate(sock) {
    const authReqId = newFrameReqId('sub');
    const res = await this.#requestFrame({
      cmd: 'aibot_subscribe',
      headers: { req_id: authReqId },
      body: {
        bot_id: this.botId,
        secret: this.#secret,
      },
    }, { sock });

    if (this.#ws !== sock || !this.#active) return;

    if (res.ok) {
      this.#backoffStep = 0;
      this.onlineAt = Date.now();
      this.lastActiveAt = this.onlineAt;
      this.#transition(GATEWAY_STATE.ONLINE, '');
      this.logger?.info(`[${this.label}] 已连通企业微信网关（BotID ${maskToken(this.botId)}）`);
      this.#startPingLoop(sock);
      return;
    }

    if (res.authRejected) {
      this.#active = false;
      const reason = scrubSecrets(res.error || 'BotID 或 Secret 校验未通过', [this.#secret]);
      this.logger?.error(`[${this.label}] 企业微信认证被拒绝：${reason}`);
      try { sock.close(1000, 'auth_failed'); } catch { /* ignore */ }
      this.#ws = null;
      this.#transition(GATEWAY_STATE.AUTH_FAILED, reason);
      return;
    }

    const reason = scrubSecrets(res.error || '订阅握手超时', [this.#secret]);
    try { sock.close(4000, 'subscribe_timeout'); } catch { /* ignore */ }
    this.#ws = null;
    this.#scheduleReconnect(reason);
  }

  #startPingLoop(sock) {
    this.#clearPing();
    if (this.pingIntervalMs <= 0) return;
    this.#pingTimer = setInterval(async () => {
      if (this.#ws !== sock || !this.isOnline) return;
      const r = await this.#requestFrame({
        cmd: 'ping',
        headers: { req_id: newFrameReqId('ping') },
      }, { sock });
      if (!r.ok && this.#ws === sock && this.#active) {
        this.logger?.warn(`[${this.label}] 心跳超时，主动触发重连。`);
        try { sock.close(4001, 'ping_timeout'); } catch { /* ignore */ }
      }
    }, this.pingIntervalMs);
    this.#pingTimer?.unref?.();
  }

  #handleFrameText(sock, rawText) {
    let frame;
    try {
      frame = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    this.lastActiveAt = Date.now();

    const cmd = typeof frame.cmd === 'string' ? frame.cmd.trim() : '';
    const reqId = String(frame.headers?.req_id ?? frame.req_id ?? '').trim();

    if (cmd === 'ping') {
      this.#sendRaw(sock, { cmd: 'pong', headers: { req_id: reqId || newFrameReqId('pong') } });
      return;
    }

    if (cmd === 'aibot_msg_callback') {
      Promise.resolve(this.onInbound?.('message', frame.body || {}, frame.headers || {}))
        .catch((err) => this.logger?.error(`[${this.label}] 处理入站消息异常：${describeError(err, [this.#secret])}`));
      return;
    }

    if (cmd === 'aibot_event_callback') {
      const evType = String(frame.body?.event?.eventtype ?? frame.body?.eventtype ?? '').trim().toLowerCase();
      if (evType === 'disconnected_event') {
        const conflictMsg = '检测到另一台设备或进程使用相同 BotID 建立了新长连接，已自动熔断暂停重连以避免双端互踢风暴（点击「重新接管连接」可恢复本机接管）';
        this.#active = false;
        this.#clearTimers();
        this.#rejectAllPending('连接被新实例抢占');
        if (this.#ws === sock) this.#ws = null;
        sock.onopen = null;
        sock.onmessage = null;
        sock.onerror = null;
        sock.onclose = null;
        try { sock.close(1000, 'preempted_by_another_connection'); } catch { /* ignore */ }
        this.onlineAt = 0;
        this.logger?.warn(`[${this.label}] ${conflictMsg}`);
        this.#transition(GATEWAY_STATE.CONFLICT, conflictMsg);
      }
      Promise.resolve(this.onInbound?.('event', frame.body || {}, frame.headers || {}))
        .catch((err) => this.logger?.error(`[${this.label}] 处理入站事件异常：${describeError(err, [this.#secret])}`));
      return;
    }

    if (reqId && this.#pendingAcks.has(reqId)) {
      const pending = this.#pendingAcks.get(reqId);
      this.#pendingAcks.delete(reqId);
      clearTimeout(pending.timer);
      const errcode = Number(frame.errcode ?? 0);
      if (errcode === 0) {
        pending.resolve({ ok: true, frame });
      } else {
        const errmsg = scrubSecrets(String(frame.errmsg || `errcode=${errcode}`), [this.#secret]);
        pending.resolve({
          ok: false,
          errcode,
          error: errmsg,
          authRejected: Boolean(pending.isSubscribe && isPermanentSubscribeAuthError(errcode)),
        });
      }
    }
  }

  #requestFrame(frame, { sock = this.#ws, timeoutMs = 0 } = {}) {
    return new Promise((resolve) => {
      if (!sock || (typeof sock.readyState === 'number' && sock.readyState !== 1)) {
        resolve({ ok: false, error: 'WebSocket 尚未就绪' });
        return;
      }
      const reqId = String(frame?.headers?.req_id ?? '').trim() || newFrameReqId('f');
      frame.headers = { ...frame.headers, req_id: reqId };

      const prev = this.#pendingAcks.get(reqId);
      if (prev) {
        clearTimeout(prev.timer);
        this.#pendingAcks.delete(reqId);
      }

      const budgetMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.ackTimeoutMs;
      const timer = setTimeout(() => {
        this.#pendingAcks.delete(reqId);
        resolve({ ok: false, timedOut: true, error: `等待企业微信网关应答超时（${budgetMs}ms）` });
      }, budgetMs);

      this.#pendingAcks.set(reqId, {
        resolve,
        timer,
        isSubscribe: frame.cmd === 'aibot_subscribe',
      });

      const sent = this.#sendRaw(sock, frame);
      if (!sent) {
        clearTimeout(timer);
        this.#pendingAcks.delete(reqId);
        resolve({ ok: false, error: '写入 WebSocket 帧失败' });
      }
    });
  }

  #sendRaw(sock, payload) {
    try {
      sock.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  #scheduleReconnect(detail) {
    if (!this.#active) return;
    this.#clearTimers();
    const baseMs = Math.min(30_000, 1000 * (2 ** Math.min(this.#backoffStep, 5)));
    this.#backoffStep += 1;
    const jitterMs = Math.floor(baseMs * (0.85 + Math.random() * 0.3));
    this.#transition(GATEWAY_STATE.RECONNECTING, detail ? `${detail}（${Math.round(jitterMs / 1000)}s 后重连）` : '');
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#openSocket(GATEWAY_STATE.RECONNECTING);
    }, jitterMs);
    this.#reconnectTimer?.unref?.();
  }

  #rejectAllPending(reason) {
    for (const [, entry] of this.#pendingAcks) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: reason });
    }
    this.#pendingAcks.clear();
  }

  #clearPing() {
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }

  #clearTimers() {
    this.#clearPing();
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #transition(nextState, detail = '') {
    const changed = this.state !== nextState || this.detail !== detail;
    this.state = nextState;
    this.detail = detail;
    if (changed) {
      try { this.onStateChange?.(nextState, detail); } catch { /* ignore */ }
    }
  }
}
