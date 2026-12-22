import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { after, describe, test } from 'node:test';

import {
  GATEWAY_STATE, Http1WebSocket, WeComGatewayClient,
  computeSecWebSocketAccept, decodeWireFrames, encodeClientFrame,
  isPermanentSubscribeAuthError,
} from '../src/wecom-ws.mjs';
import { WeComBotService } from '../src/worker.mjs';
import {
  FakeWebSocket, createFakeOrcaHost, flushAsync, makeEndpoint, setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-ws-test-');
after(() => sandbox.cleanup());

function encodeUnmaskedServerFrame(opcode, payloadBuf, { fin = true } = {}) {
  const body = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf ?? ''), 'utf8');
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.from([(fin ? 0x80 : 0x00) | (opcode & 0x0f), len]);
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}

function createFakeHttpReq(onEnd) {
  const req = new EventEmitter();
  req.destroyed = false;
  req.destroy = (err) => {
    if (req.destroyed) return;
    req.destroyed = true;
    if (err) req.emit('error', err);
  };
  req.end = () => {
    queueMicrotask(() => {
      if (!req.destroyed) onEnd(req);
    });
  };
  return req;
}

describe('wecom-ws.mjs 锁定 ALPN http/1.1 的 RFC 6455 长连接客户端', () => {
  test('RFC 6455 握手签名、7/16 位掩码帧编解码、半包拼接与默认 Http1WebSocket 绑定', () => {
    assert.equal(
      computeSecWebSocketAccept('dGhlIHNhbXBsZSBub25jZQ=='),
      's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
    );

    const shortBuf = Buffer.from('{"cmd":"ping"}', 'utf8');
    const medBuf = Buffer.from('企业微信长连接帧内容-'.repeat(40), 'utf8');
    const f1 = encodeClientFrame(0x1, shortBuf);
    const f2 = encodeClientFrame(0x1, medBuf);
    assert.ok((f1[1] & 0x80) !== 0 && (f2[1] & 0x80) !== 0);

    const combined = Buffer.concat([f1, f2.subarray(0, 19)]);
    const step1 = decodeWireFrames(combined);
    assert.equal(step1.frames.length, 1);
    assert.equal(step1.frames[0].payload.toString('utf8'), shortBuf.toString('utf8'));
    assert.equal(step1.rest.length, 19);

    const step2 = decodeWireFrames(Buffer.concat([step1.rest, f2.subarray(19)]));
    assert.equal(step2.frames.length, 1);
    assert.equal(step2.frames[0].payload.toString('utf8'), medBuf.toString('utf8'));
    assert.equal(step2.rest.length, 0);

    const defaultSvc = new WeComBotService({ orca: createFakeOrcaHost() });
    assert.equal(defaultSvc.WebSocketImpl, Http1WebSocket);
    const defaultGw = new WeComGatewayClient({ channelId: 'c0', botId: 'b0', secret: 's0' });
    assert.equal(defaultGw.WebSocketImpl, Http1WebSocket);
  });

  test('aibot_subscribe 握手、ping/pong、20KB 流式保护、永久凭证错误熔断 vs [P1-5.2] 瞬态错误自动重连 + [P1-5.3] 分片退避重试', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    assert.equal(isPermanentSubscribeAuthError(40001), true);
    assert.equal(isPermanentSubscribeAuthError(60020), true);
    assert.equal(isPermanentSubscribeAuthError(-1), false);
    assert.equal(isPermanentSubscribeAuthError(45009), false);

    const states = [];
    const inbounds = [];
    const gwEndpoint = makeEndpoint('wss', '127.0.0.1:19443');
    const client = new WeComGatewayClient({
      channelId: 'ch_1',
      label: 'Coordinator',
      botId: 'aib_ws_1',
      secret: 'sec_ws_1',
      gatewayUrl: gwEndpoint,
      WebSocketImpl: FakeWebSocket,
      pingIntervalMs: 0,
      uploadRetryBaseMs: 35,
      onStateChange: (st) => states.push(st),
      onInbound: (kind, body, headers) => inbounds.push({ kind, body, headers }),
    });

    client.start();
    await flushAsync();
    assert.ok(client.isOnline);
    assert.ok(states.includes(GATEWAY_STATE.CONNECTING) && states.includes(GATEWAY_STATE.ONLINE));

    const sock = FakeWebSocket.instances[0];
    assert.equal(sock.url, gwEndpoint);

    sock.emitServerFrame({ cmd: 'ping', headers: { req_id: 'srv_ping_1' } }, { asBinary: true });
    sock.emitServerFrame({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'cb_1' },
      body: { msgid: 'm1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '你好' } },
    }, { asBinary: true });
    await flushAsync();

    assert.ok(sock.sentFrames.some((f) => f.cmd === 'pong' && f.headers?.req_id === 'srv_ping_1'));
    assert.equal(inbounds.length, 1);
    assert.equal(inbounds[0].body.text.content, '你好');

    const over20k = '啊'.repeat(7000);
    const tooBig = await client.replyStream('cb_1', over20k, { finish: true });
    assert.equal(tooBig.ok, false);

    const multiPush = await client.pushMarkdown('alex', '段落内容 '.repeat(2600));
    assert.equal(multiPush.ok, true);
    assert.ok(multiPush.chunks >= 2);

    sock.failOnceChunkIndex = 0;
    const t0 = Date.now();
    const upRes = await client.uploadMedia(Buffer.from('hello-jitter-backoff-media'), {
      type: 'file',
      filename: 'jitter.txt',
    });
    const elapsed = Date.now() - t0;
    assert.equal(upRes.ok, true);
    assert.ok(elapsed >= 18, `分片重试应有退避等待（实际 ${elapsed}ms）`);
    client.stop();

    const badClient = new WeComGatewayClient({
      channelId: 'ch_bad',
      botId: 'aib_bad',
      secret: 'BAD_SECRET',
      gatewayUrl: gwEndpoint,
      WebSocketImpl: FakeWebSocket,
      pingIntervalMs: 0,
    });
    badClient.start();
    await flushAsync();
    assert.equal(badClient.state, GATEWAY_STATE.AUTH_FAILED);
    assert.ok(!badClient.detail.includes('BAD_SECRET'));

    let subscribeAttempt = 0;
    class TransientSubscribeSocket extends FakeWebSocket {
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame.cmd === 'aibot_subscribe') {
          this.sentFrames.push(frame);
          subscribeAttempt += 1;
          const reqId = frame?.headers?.req_id;
          queueMicrotask(() => {
            if (this.closed) return;
            if (subscribeAttempt === 1) {
              this.emitServerFrame({ headers: { req_id: reqId }, errcode: -1, errmsg: 'system busy' });
            } else {
              this.emitServerFrame({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' });
            }
          });
          return;
        }
        super.send(raw);
      }
    }

    const transientClient = new WeComGatewayClient({
      channelId: 'ch_transient',
      botId: 'aib_transient',
      secret: 'sec_ok',
      gatewayUrl: gwEndpoint,
      WebSocketImpl: TransientSubscribeSocket,
      pingIntervalMs: 0,
    });
    transientClient.start();
    await flushAsync(25);
    assert.equal(transientClient.state, GATEWAY_STATE.RECONNECTING, '瞬态 -1 错误必须进入自动重连而非 AUTH_FAILED');
    transientClient.stop();
  });

  test('[P1-5.1 & P1-5.4] Http1WebSocket 黑洞超时自动回退代理 + close 销毁在途 CONNECT、百段 TCP 缓冲重组、RFC 6455 交错帧与 16MB 分片上限拦截', async () => {
    const gwUrl = makeEndpoint('ws', 'openws.wecom.local:8080');

    // A) 直连遭遇防火墙静默 DROP（黑洞超时） -> 自动销毁直连请求并回退 HTTP_PROXY CONNECT 隧道完成握手收帧
    let directReqRef = null;
    let proxyConnectCalls = 0;
    const proxiedMsg = await new Promise((resolve, reject) => {
      const ws = new Http1WebSocket(`${gwUrl}/via-proxy`, {
        handshakeTimeoutMs: 2000,
        directProbeTimeoutMs: 45,
        env: { HTTP_PROXY: makeEndpoint('http', 'proxy.corp.local:3128'), NO_PROXY: '' },
        proxyTunnelImpl: async (_proxyUrl, _host, _port, _budget, { onRequest }) => {
          proxyConnectCalls += 1;
          const pReq = new EventEmitter();
          pReq.destroyed = false;
          pReq.destroy = () => { pReq.destroyed = true; };
          onRequest?.(pReq);
          await flushAsync(10);
          return new PassThrough();
        },
        requestImpl: (opts) => createFakeHttpReq((req) => {
          const isViaTunnel = typeof opts.createConnection === 'function';
          if (!isViaTunnel) {
            // 直连探针：模拟防火墙 SYN 黑洞静默挂起，不触发 upgrade 也不触发 error
            directReqRef = req;
            return;
          }
          const accept = computeSecWebSocketAccept(opts.headers['Sec-WebSocket-Key']);
          const sock = opts.createConnection();
          req.emit('upgrade', { statusCode: 101, headers: { 'sec-websocket-accept': accept } }, sock, Buffer.alloc(0));
          sock.write(encodeUnmaskedServerFrame(0x1, Buffer.from('{"proxied":true}')));
        }),
      });
      ws.onmessage = (ev) => {
        ws.close();
        resolve(String(ev.data));
      };
      ws.onerror = (ev) => reject(ev.error || new Error(ev.message));
    });
    assert.equal(proxiedMsg, '{"proxied":true}', '直连黑洞超时后自动回退代理隧道并成功收发 WebSocket 帧');
    assert.equal(proxyConnectCalls, 1);
    assert.equal(directReqRef?.destroyed, true, '回退代理前必须立即销毁挂起的直连请求');

    // A2) 在途代理 CONNECT 阶段调用 ws.close() -> 立即销毁底层 CONNECT 请求句柄不泄漏
    let heldProxyReq = null;
    const closingWs = new Http1WebSocket(`${gwUrl}/abort-connect`, {
      env: {
        HTTP_PROXY: makeEndpoint('http', 'proxy.corp.local:3128'),
        NO_PROXY: '',
        ORCA_WECOM_FORCE_PROXY: '1',
      },
      proxyTunnelImpl: (_proxyUrl, _host, _port, _budget, { onRequest }) => new Promise(() => {
        heldProxyReq = new EventEmitter();
        heldProxyReq.destroyed = false;
        heldProxyReq.destroy = () => { heldProxyReq.destroyed = true; };
        onRequest?.(heldProxyReq);
      }),
    });
    await flushAsync(10);
    assert.ok(heldProxyReq && !heldProxyReq.destroyed);
    closingWs.close();
    assert.equal(heldProxyReq.destroyed, true, 'ws.close() 必须立即销毁尚未完成的代理 CONNECT 请求句柄');

    const connectMockStream = (urlPath, onUpgradedSocket) => new Http1WebSocket(`${gwUrl}${urlPath}`, {
      env: { NO_PROXY: '*' },
      requestImpl: (opts) => createFakeHttpReq((req) => {
        const accept = computeSecWebSocketAccept(opts.headers['Sec-WebSocket-Key']);
        const sock = new PassThrough();
        req.emit('upgrade', { statusCode: 101, headers: { 'sec-websocket-accept': accept } }, sock, Buffer.alloc(0));
        onUpgradedSocket(sock);
      }),
    });

    // B) 120 片细碎 TCP chunk 到达 -> #rxChunks + peekFirstFrameRequiredBytes 零丢字节还原完整消息
    const reassembled = await new Promise((resolve, reject) => {
      const ws = connectMockStream('/multi-chunk', (sock) => {
        const bigJson = JSON.stringify({ text: 'TCP细粒度分段测试-'.repeat(300) });
        const wire = encodeUnmaskedServerFrame(0x1, Buffer.from(bigJson, 'utf8'));
        const step = Math.max(1, Math.ceil(wire.length / 120));
        for (let off = 0; off < wire.length; off += step) {
          sock.write(wire.subarray(off, Math.min(wire.length, off + step)));
        }
      });
      ws.onmessage = (ev) => {
        ws.close();
        resolve(JSON.parse(String(ev.data)));
      };
      ws.onerror = (ev) => reject(ev.error || new Error(ev.message));
    });
    assert.equal(reassembled.text, 'TCP细粒度分段测试-'.repeat(300));

    // C) 未闭合分片期间收到新起始数据帧（违反 RFC 6455 §5.4） -> 立即按协议错误断开
    const interleaveErr = await new Promise((resolve) => {
      const ws = connectMockStream('/bad-interleave', (sock) => {
        sock.write(encodeUnmaskedServerFrame(0x1, Buffer.from('part1'), { fin: false }));
        sock.write(encodeUnmaskedServerFrame(0x1, Buffer.from('illegal_new_start'), { fin: true }));
      });
      ws.onerror = (ev) => resolve(String(ev.message));
    });
    assert.ok(interleaveErr.includes('尚未闭合前收到新起始数据帧'));

    // D) 多帧分片累计超过 16MB -> 立即触发上限保护断开
    const overCapErr = await new Promise((resolve) => {
      const ws = connectMockStream('/over-16mb-frag', (sock) => {
        const nineMb = Buffer.alloc(9 * 1024 * 1024, 0x61);
        sock.write(encodeUnmaskedServerFrame(0x2, nineMb, { fin: false }));
        sock.write(encodeUnmaskedServerFrame(0x0, nineMb, { fin: true }));
      });
      ws.onerror = (ev) => resolve(String(ev.message));
    });
    assert.ok(overCapErr.includes('累计体积超限'));
  });
});
