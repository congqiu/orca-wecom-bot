import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');

export function setupIsolatedTempHome(prefix = 'orca-wecom-bot-test-') {
  const rawTmpHome = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let tmpHome = rawTmpHome;
  try { tmpHome = fs.realpathSync(rawTmpHome); } catch { /* keep rawTmpHome */ }
  process.env.ORCA_WECOM_BOT_HOME = tmpHome;
  delete process.env.ORCA_WECOM_BOT_RUNTIME;
  return {
    tmpHome,
    cleanup() {
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

export const makeEndpoint = (proto, hostPort, suffix = '') => `${proto}://${hostPort}${suffix}`;
export const flushAsync = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function gfMulTest(a, b) {
  let r = 0;
  let x = a & 0xff;
  let y = b & 0xff;
  for (let i = 0; i < 8; i++) {
    if (y & 1) r ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi) x ^= 0x1d;
    y >>= 1;
  }
  return r;
}

function gfPow2Test(exp) {
  let r = 1;
  for (let i = 0; i < exp; i++) r = gfMulTest(r, 0x02);
  return r;
}

function rsSyndromeZero(block, ecCount) {
  for (let j = 0; j < ecCount; j++) {
    const alphaJ = gfPow2Test(j);
    let evalVal = 0;
    for (const byte of block) {
      evalVal = gfMulTest(evalVal, alphaJ) ^ byte;
    }
    if (evalVal !== 0) return false;
  }
  return true;
}

const TEST_RS_TABLE = {
  L: [
    null,
    [7, 1, 19, 0, 0], [10, 1, 34, 0, 0], [15, 1, 55, 0, 0], [20, 1, 80, 0, 0],
    [26, 1, 108, 0, 0], [18, 2, 68, 0, 0], [20, 2, 78, 0, 0], [24, 2, 97, 0, 0],
    [30, 2, 116, 0, 0], [18, 2, 68, 2, 69], [20, 4, 81, 0, 0], [24, 2, 92, 2, 93],
  ],
  M: [
    null,
    [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0], [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37], [26, 4, 43, 1, 44], [30, 1, 50, 4, 51], [22, 6, 36, 2, 37],
  ],
};

export function decodeIsoQrMatrix(matrix) {
  const n = matrix.length;
  const version = (n - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 12, `非法二维码尺寸 ${n}`);

  for (const [tr, tc] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
    assert.equal(matrix[tr][tc], 1);
    assert.equal(matrix[tr + 3][tc + 3], 1);
    assert.equal(matrix[tr + 1][tc + 1], 0);
  }
  assert.equal(matrix[n - 8][8], 1, '固定暗模块必须为 1');

  let fmt1 = 0;
  const setBit = (v, idx, b) => (b ? (v | (1 << idx)) : v);
  for (let i = 0; i <= 5; i++) fmt1 = setBit(fmt1, i, matrix[i][8]);
  fmt1 = setBit(fmt1, 6, matrix[7][8]);
  fmt1 = setBit(fmt1, 7, matrix[8][8]);
  fmt1 = setBit(fmt1, 8, matrix[8][7]);
  for (let i = 9; i < 15; i++) fmt1 = setBit(fmt1, i, matrix[8][14 - i]);

  let fmt2 = 0;
  for (let i = 0; i < 8; i++) fmt2 = setBit(fmt2, i, matrix[8][n - 1 - i]);
  for (let i = 8; i < 15; i++) fmt2 = setBit(fmt2, i, matrix[n - 15 + i][8]);
  assert.equal(fmt1, fmt2, '主副 Format Info 拷贝不一致');

  const unmaskedFmt = fmt1 ^ 0x5412;
  let bchRem = unmaskedFmt;
  for (let i = 14; i >= 10; i--) {
    if ((bchRem >>> i) & 1) bchRem ^= (0x537 << (i - 10));
  }
  assert.equal(bchRem, 0, 'Format Info BCH(15,5) 校验未通过');

  const data5 = unmaskedFmt >>> 10;
  const ecBits = data5 >>> 3;
  const maskId = data5 & 0b111;
  const level = ecBits === 0b01 ? 'L' : 'M';

  const isFunc = Array.from({ length: n }, () => new Uint8Array(n));
  const markBox = (r0, c0, r1, c1) => {
    for (let r = Math.max(0, r0); r <= Math.min(n - 1, r1); r++) {
      for (let c = Math.max(0, c0); c <= Math.min(n - 1, c1); c++) isFunc[r][c] = 1;
    }
  };
  markBox(0, 0, 8, 8);
  markBox(0, n - 8, 8, n - 1);
  markBox(n - 8, 0, n - 1, 8);
  for (let i = 8; i < n - 8; i++) { isFunc[6][i] = 1; isFunc[i][6] = 1; }
  const centers = version <= 1 ? [] : (version <= 6 ? [6, 10 + 4 * version] : [6, 8 + 2 * version, 10 + 4 * version]);
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) continue;
      markBox(centers[i] - 2, centers[j] - 2, centers[i] + 2, centers[j] + 2);
    }
  }
  if (version >= 7) {
    markBox(0, n - 11, 5, n - 9);
    markBox(n - 11, 0, n - 9, 5);
  }

  const maskFn = (r, c) => {
    switch (maskId) {
      case 0: return ((r + c) % 2) === 0;
      case 1: return (r % 2) === 0;
      case 2: return (c % 3) === 0;
      case 3: return ((r + c) % 3) === 0;
      case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0;
      case 5: return (((r * c) % 2) + ((r * c) % 3)) === 0;
      case 6: return ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0;
      default: return ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0;
    }
  };

  const rawBits = [];
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? (n - 1 - vert) : vert;
        if (!isFunc[r][c]) {
          const bit = matrix[r][c] ^ (maskFn(r, c) ? 1 : 0);
          rawBits.push(bit);
        }
      }
    }
  }

  const codewords = [];
  for (let i = 0; i + 8 <= rawBits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | rawBits[i + k];
    codewords.push(b);
  }

  const [ecCw, g1B, g1D, g2B, g2D] = TEST_RS_TABLE[level][version];
  const totalBlocks = g1B + g2B;
  const dataBlocks = Array.from({ length: totalBlocks }, () => []);
  const ecBlocks = Array.from({ length: totalBlocks }, () => []);

  let ptr = 0;
  const maxD = Math.max(g1D, g2D);
  for (let col = 0; col < maxD; col++) {
    for (let bIdx = 0; bIdx < totalBlocks; bIdx++) {
      const cap = bIdx < g1B ? g1D : g2D;
      if (col < cap) dataBlocks[bIdx].push(codewords[ptr++]);
    }
  }
  for (let col = 0; col < ecCw; col++) {
    for (let bIdx = 0; bIdx < totalBlocks; bIdx++) {
      ecBlocks[bIdx].push(codewords[ptr++]);
    }
  }

  for (let bIdx = 0; bIdx < totalBlocks; bIdx++) {
    const fullBlock = [...dataBlocks[bIdx], ...ecBlocks[bIdx]];
    assert.ok(rsSyndromeZero(fullBlock, ecCw), `Version ${version} (${level}) 块 #${bIdx} RS 伴随式非零`);
  }

  const dataBytes = dataBlocks.flat();
  const streamBits = [];
  for (const byte of dataBytes) {
    for (let k = 7; k >= 0; k--) streamBits.push((byte >>> k) & 1);
  }
  const readBits = (pos, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | streamBits[pos + i];
    return v;
  };
  const mode = readBits(0, 4);
  assert.equal(mode, 0b0100, '必须为 Byte Mode (0100)');
  const countBits = version < 10 ? 8 : 16;
  const byteLen = readBits(4, countBits);
  const out = Buffer.alloc(byteLen);
  let bitPos = 4 + countBits;
  for (let i = 0; i < byteLen; i++) {
    out[i] = readBits(bitPos, 8);
    bitPos += 8;
  }
  return { text: out.toString('utf8'), version, level, maskId };
}

export function createFakeOrcaHost({
  initialWorkspace = { displayName: 'coordinator-hub', branch: '' },
  initialSettings = {},
} = {}) {
  const storageMap = new Map();
  const secretsMap = new Map();
  const settingsMap = new Map(Object.entries(initialSettings));
  const rpcHandlers = new Map();
  const commandsMap = new Map();
  const panelEvents = [];
  const hostCalls = [];
  const logs = [];
  let workspaceCtx = initialWorkspace;
  const settingsListeners = new Set();

  return {
    _state: { storageMap, secretsMap, settingsMap, rpcHandlers, commandsMap, panelEvents, hostCalls, logs },
    setWorkspace(next) { workspaceCtx = next; },
    setSetting(k, v) {
      settingsMap.set(k, v);
      for (const fn of settingsListeners) fn({ key: k, value: v });
    },
    log(line) { logs.push(String(line)); },
    workspace: {
      async readContext() {
        if (workspaceCtx instanceof Error) throw workspaceCtx;
        return workspaceCtx;
      },
    },
    storage: {
      async get(k) { return storageMap.get(k); },
      async set(k, v) { storageMap.set(k, JSON.parse(JSON.stringify(v))); },
      async delete(k) { storageMap.delete(k); },
    },
    secrets: {
      async get(k) { return secretsMap.get(k) ?? null; },
      async set(k, v) { secretsMap.set(k, String(v)); },
      async delete(k) { secretsMap.delete(k); },
    },
    settings: {
      async get(k) {
        if (k === undefined) return Object.fromEntries(settingsMap.entries());
        return settingsMap.get(k);
      },
      async set(k, v) {
        settingsMap.set(k, v);
        for (const fn of settingsListeners) fn({ key: k, value: v });
      },
      onDidChange(cb) {
        settingsListeners.add(cb);
        return { dispose: () => settingsListeners.delete(cb) };
      },
    },
    panels: {
      handle(method, fn) { rpcHandlers.set(method, fn); },
      post(event, payload) { panelEvents.push({ event, payload }); },
    },
    commands: {
      register(id, fn) { commandsMap.set(id, fn); },
    },
    host: {
      async call(method, payload) {
        hostCalls.push({ method, payload });
        if (method === 'workspace.readContext') {
          if (workspaceCtx instanceof Error) throw workspaceCtx;
          return workspaceCtx;
        }
        return { ok: true };
      },
    },
  };
}

export class FakeWebSocket {
  static instances = [];
  static autoAuthReject = false;

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sentFrames = [];
    this.uploadedMedia = [];
    this._uploads = new Map();
    this._uploadSeq = 0;
    this.failOnceChunkIndex = -1;
    this.closed = false;
    this.closeCode = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);

    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  send(raw) {
    const frame = JSON.parse(raw);
    this.sentFrames.push(frame);
    const reqId = frame?.headers?.req_id;

    if (frame.cmd === 'aibot_subscribe') {
      queueMicrotask(() => {
        if (this.closed) return;
        if (FakeWebSocket.autoAuthReject || frame.body?.secret === 'BAD_SECRET') {
          this.emitServerFrame({ headers: { req_id: reqId }, errcode: 40001, errmsg: 'invalid secret BAD_SECRET' });
        } else {
          this.emitServerFrame({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' });
        }
      });
      return;
    }

    if (frame.cmd === 'aibot_upload_media_init') {
      queueMicrotask(() => {
        if (this.closed) return;
        const b = frame.body || {};
        if (!b.total_size || b.total_size < 5 || !b.total_chunks || b.total_chunks > 100) {
          this.emitServerFrame({ headers: { req_id: reqId }, errcode: 40004, errmsg: 'invalid media size or chunks' });
          return;
        }
        const uploadId = `up_${++this._uploadSeq}`;
        this._uploads.set(uploadId, {
          type: b.type,
          filename: b.filename,
          totalSize: b.total_size,
          totalChunks: b.total_chunks,
          md5: String(b.md5 || '').toLowerCase(),
          chunks: new Array(b.total_chunks).fill(null),
        });
        this.emitServerFrame({
          headers: { req_id: reqId },
          errcode: 0,
          errmsg: 'ok',
          body: { upload_id: uploadId },
        });
      });
      return;
    }

    if (frame.cmd === 'aibot_upload_media_chunk') {
      queueMicrotask(() => {
        if (this.closed) return;
        const b = frame.body || {};
        const rec = this._uploads.get(b.upload_id);
        if (!rec || !Number.isInteger(b.chunk_index) || b.chunk_index < 0 || b.chunk_index >= rec.totalChunks) {
          this.emitServerFrame({ headers: { req_id: reqId }, errcode: 40005, errmsg: 'invalid upload_id or chunk_index' });
          return;
        }
        if (this.failOnceChunkIndex === b.chunk_index) {
          this.failOnceChunkIndex = -1;
          this.emitServerFrame({ headers: { req_id: reqId }, errcode: 45009, errmsg: 'transient chunk network jitter' });
          return;
        }
        const chunkBuf = Buffer.from(String(b.base64_data || ''), 'base64');
        if (chunkBuf.length > 512 * 1024) {
          this.emitServerFrame({ headers: { req_id: reqId }, errcode: 40006, errmsg: 'chunk exceeds 512KB' });
          return;
        }
        rec.chunks[b.chunk_index] = chunkBuf;
        this.emitServerFrame({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' });
      });
      return;
    }

    if (frame.cmd === 'aibot_upload_media_finish') {
      queueMicrotask(() => {
        if (this.closed) return;
        const b = frame.body || {};
        const rec = this._uploads.get(b.upload_id);
        if (!rec || rec.chunks.some((c) => !Buffer.isBuffer(c))) {
          this.emitServerFrame({ headers: { req_id: reqId }, errcode: 40007, errmsg: 'missing upload chunks' });
          return;
        }
        const merged = Buffer.concat(rec.chunks);
        const actualMd5 = crypto.createHash('md5').update(merged).digest('hex');
        if (merged.length !== rec.totalSize || (rec.md5 && actualMd5 !== rec.md5)) {
          this.emitServerFrame({
            headers: { req_id: reqId },
            errcode: 40008,
            errmsg: `size/md5 mismatch (${merged.length}/${rec.totalSize}, ${actualMd5}/${rec.md5})`,
          });
          return;
        }
        const mediaId = `media_${this._uploadSeq}_${actualMd5.slice(0, 8)}`;
        this.uploadedMedia.push({
          uploadId: b.upload_id,
          mediaId,
          type: rec.type,
          filename: rec.filename,
          totalChunks: rec.totalChunks,
          md5: actualMd5,
          buffer: merged,
        });
        this._uploads.delete(b.upload_id);
        this.emitServerFrame({
          headers: { req_id: reqId },
          errcode: 0,
          errmsg: 'ok',
          body: {
            type: rec.type,
            media_id: mediaId,
            created_at: String(Math.floor(Date.now() / 1000)),
          },
        });
      });
      return;
    }

    if (
      frame.cmd === 'aibot_respond_msg'
      || frame.cmd === 'aibot_send_msg'
      || frame.cmd === 'aibot_respond_welcome_msg'
      || frame.cmd === 'aibot_respond_update_msg'
      || frame.cmd === 'ping'
    ) {
      queueMicrotask(() => {
        if (this.closed) return;
        this.emitServerFrame({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' });
      });
    }
  }

  emitServerFrame(obj, { asBinary = false } = {}) {
    const str = JSON.stringify(obj);
    const data = asBinary ? new TextEncoder().encode(str).buffer : str;
    this.onmessage?.({ data });
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.onclose?.({ code, reason });
  }
}
