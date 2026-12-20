// 零依赖企业微信扫码建连协议与轻量级 ISO/IEC 18004 二维码 SVG 生成器（纯算法实现，不走任何外部二维码服务）。
//
// 1) 企业微信官方智能机器人扫码协议（参考 WeComTeam/wecom-cli 公开接口）：
//    - GET https://work.weixin.qq.com/ai/qc/generate?source=wecom_cli_external&plat=<1|2|3>
//    - GET https://work.weixin.qq.com/ai/qc/query_result?scode=<scode>
// 2) 本地 ISO/IEC 18004 Byte-Mode 二维码编码（支持 Version 1..12，覆盖所有企微授权 URL）：
//    - GF(256) 本原多项式 0x11d Reed-Solomon 纠错 + BCH(15,5)/BCH(18,6) 格式/版本校验
//    - 自动评估全部 8 种掩码惩罚分选出最易扫矩阵，并以水平游程压缩 <path> 输出明暗主题皆安全的 SVG。

import { requestHttpBuffer } from './http-client.mjs';
import { scrubSecrets } from './sanitize.mjs';

export const WECOM_QR_GENERATE_ENDPOINT = 'https://work.weixin.qq.com/ai/qc/generate';
export const WECOM_QR_QUERY_ENDPOINT = 'https://work.weixin.qq.com/ai/qc/query_result';
export const WECOM_QR_SOURCE = 'wecom_cli_external';
export const QR_EXPIRE_MS = 5 * 60 * 1000;
export const QR_POLL_MS = 2500;

export function platformCode(platform = process.platform) {
  if (platform === 'darwin') return 1;
  if (platform === 'win32') return 2;
  if (platform === 'linux') return 3;
  return 0;
}

export async function createQrSession({
  fetchImpl = null,
  env = process.env,
  platform = process.platform,
  timeoutMs = 15_000,
  requestImpl = null,
  proxyTunnelImpl = null,
} = {}) {
  const url = `${WECOM_QR_GENERATE_ENDPOINT}?source=${WECOM_QR_SOURCE}&plat=${platformCode(platform)}`;
  const json = await fetchJson(url, { fetchImpl, env, timeoutMs, requestImpl, proxyTunnelImpl });
  const data = json && typeof json === 'object' ? json.data : null;
  const scode = typeof data?.scode === 'string' ? data.scode.trim() : '';
  const authUrl = typeof data?.auth_url === 'string' ? data.auth_url.trim() : '';
  if (!scode || !authUrl) {
    return { ok: false, error: '企业微信未返回有效的扫码会话（scode / auth_url 缺失）。' };
  }
  return { ok: true, scode, authUrl };
}

export async function queryQrSession(scode, {
  fetchImpl = null,
  env = process.env,
  timeoutMs = 12_000,
  requestImpl = null,
  proxyTunnelImpl = null,
} = {}) {
  const token = String(scode ?? '').trim();
  if (!token) return { kind: 'error', status: '', error: '缺少扫码会话标识 scode。' };
  const url = `${WECOM_QR_QUERY_ENDPOINT}?scode=${encodeURIComponent(token)}`;
  const json = await fetchJson(url, { fetchImpl, env, timeoutMs, requestImpl, proxyTunnelImpl });
  return interpretQrPollPayload(json);
}

export function interpretQrPollPayload(payload) {
  const data = payload && typeof payload === 'object' ? payload.data : null;
  const status = typeof data?.status === 'string' ? data.status.trim().toLowerCase() : '';
  if (!status) {
    return { kind: 'error', status: '', error: '企业微信返回的扫码状态为空。' };
  }
  if (status === 'success') {
    const info = data.bot_info && typeof data.bot_info === 'object' ? data.bot_info : {};
    const botId = typeof info.botid === 'string' ? info.botid.trim() : '';
    const secret = typeof info.secret === 'string' ? info.secret.trim() : '';
    if (!botId || !secret) {
      return { kind: 'error', status, error: '扫码已确认，但未返回机器人凭证（botid / secret），请重新扫码。' };
    }
    return { kind: 'success', status, botId, secret };
  }
  if (status.includes('expire')) {
    return { kind: 'expired', status, error: '二维码已超时过期，请重新点击扫码即连。' };
  }
  if (status.includes('cancel')) {
    return { kind: 'cancelled', status, error: '手机端已取消授权，如需连接请重新扫码。' };
  }
  if (status.includes('fail') || status.includes('error')) {
    return { kind: 'failed', status, error: '企业微信返回扫码创建失败，请重试。' };
  }
  if (status.includes('scan') || status.includes('continue') || status.includes('confirm')) {
    return { kind: 'scanned', status };
  }
  return { kind: 'waiting', status };
}

async function fetchJson(url, { fetchImpl = null, env = process.env, timeoutMs = 15_000, requestImpl = null, proxyTunnelImpl = null }) {
  let raw = '';
  let status = 200;
  let ok = true;

  if (typeof fetchImpl === 'function') {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer?.unref?.();
    try {
      const res = await fetchImpl(url, { method: 'GET', signal: ctrl.signal });
      status = Number(res?.status ?? 0);
      ok = Boolean(res?.ok);
      raw = await res.text();
    } finally {
      clearTimeout(timer);
    }
  } else {
    const res = await requestHttpBuffer(url, {
      method: 'GET',
      timeoutMs,
      maxBytes: 2 * 1024 * 1024,
      env,
      requestImpl,
      proxyTunnelImpl,
    });
    status = res.status;
    ok = res.ok;
    raw = res.buffer.toString('utf8');
  }

  if (!ok) {
    throw new Error(`企业微信接口 HTTP ${status}：${scrubSecrets(raw.slice(0, 160))}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('企业微信接口响应不是合法 JSON，请检查本机网络或代理设置。');
  }
}

// ===========================================================================
// 纯算法 ISO/IEC 18004 二维码矩阵与 SVG 编码器（Byte Mode，Version 1..12，支持 L / M）
// ===========================================================================

// 每项为 [ecCodewordsPerBlock, group1Blocks, group1DataCw, group2Blocks, group2DataCw]，下标 1..12 对应 Version 1..12
const RS_SPECS = {
  L: [
    null,
    [7, 1, 19, 0, 0],
    [10, 1, 34, 0, 0],
    [15, 1, 55, 0, 0],
    [20, 1, 80, 0, 0],
    [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0],
    [20, 2, 78, 0, 0],
    [24, 2, 97, 0, 0],
    [30, 2, 116, 0, 0],
    [18, 2, 68, 2, 69],
    [20, 4, 81, 0, 0],
    [24, 2, 92, 2, 93],
  ],
  M: [
    null,
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44],
    [30, 1, 50, 4, 51],
    [22, 6, 36, 2, 37],
  ],
};

const EC_FORMAT_BITS = { L: 0b01, M: 0b00 };

function gfMul(x, y) {
  let r = 0;
  let a = x & 0xff;
  let b = y & 0xff;
  for (let i = 0; i < 8; i++) {
    if (b & 1) r ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1d;
    b >>= 1;
  }
  return r;
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
    root = gfMul(root, 0x02);
  }
  return poly.slice(1); // 去掉最高次项系数 1
}

function rsComputeRemainder(dataBytes, degree) {
  const gen = rsGeneratorPoly(degree);
  const rem = new Array(degree).fill(0);
  for (const byte of dataBytes) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < degree; i++) {
      rem[i] ^= gfMul(gen[i], factor);
    }
  }
  return rem;
}

function alignmentCenters(version) {
  if (version <= 1) return [];
  if (version <= 6) return [6, 10 + 4 * version];
  return [6, 8 + 2 * version, 10 + 4 * version];
}

function pickVersion(byteLen, level) {
  const table = RS_SPECS[level];
  if (!table) throw new Error(`不支持的纠错等级：${level}`);
  for (let v = 1; v < table.length; v++) {
    const [, g1B, g1D, g2B, g2D] = table[v];
    const totalDataCw = g1B * g1D + g2B * g2D;
    const countBits = v < 10 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= totalDataCw * 8) return v;
  }
  throw new Error(`二维码数据过长（${byteLen} 字节），超出本地编码上限`);
}

function encodeCodewords(utf8Bytes, version, level) {
  const [ecCw, g1B, g1D, g2B, g2D] = RS_SPECS[level][version];
  const totalDataCw = g1B * g1D + g2B * g2D;
  const countBits = version < 10 ? 8 : 16;

  const bits = [];
  const pushBits = (val, width) => {
    for (let i = width - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode indicator
  pushBits(utf8Bytes.length, countBits);
  for (const b of utf8Bytes) pushBits(b, 8);

  const capacityBits = totalDataCw * 8;
  pushBits(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    dataCw.push(byte);
  }
  const padBytes = [0xec, 0x11];
  for (let p = 0; dataCw.length < totalDataCw; p++) {
    dataCw.push(padBytes[p & 1]);
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1B; i++) {
    const blk = dataCw.slice(offset, offset + g1D);
    offset += g1D;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, ecCw));
  }
  for (let i = 0; i < g2B; i++) {
    const blk = dataCw.slice(offset, offset + g2D);
    offset += g2D;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, ecCw));
  }

  const interleaved = [];
  const maxDataLen = Math.max(g1D, g2D);
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) interleaved.push(blk[col]);
    }
  }
  for (let col = 0; col < ecCw; col++) {
    for (const blk of ecBlocks) interleaved.push(blk[col]);
  }
  return interleaved;
}

function drawFunctionPatterns(version) {
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const placeFinder = (topR, leftC) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(topR + dr, leftC + dc, inOuter && (onRing || inCore));
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    const dark = (i % 2) === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  const centers = alignmentCenters(version);
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const isFinderCorner = (i === 0 && j === 0)
        || (i === 0 && j === centers.length - 1)
        || (i === centers.length - 1 && j === 0);
      if (isFinderCorner) continue;
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // 预留 Format Info 与固定暗模块
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version >= 7 时写入 18 位 BCH(18,6) 版本信息块
  if (version >= 7) {
    let rem = version << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) rem ^= (0x1f25 << (i - 12));
    }
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  return { size, modules, isFunc };
}

function writeFormatBits(modules, size, level, maskId) {
  const data = (EC_FORMAT_BITS[level] << 3) | maskId;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= (0x537 << (i - 10));
  }
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bitAt = (idx) => ((bits >>> idx) & 1);

  for (let i = 0; i <= 5; i++) modules[i][8] = bitAt(i);
  modules[7][8] = bitAt(6);
  modules[8][8] = bitAt(7);
  modules[8][7] = bitAt(8);
  for (let i = 9; i < 15; i++) modules[8][14 - i] = bitAt(i);

  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = bitAt(i);
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = bitAt(i);
  modules[size - 8][8] = 1;
}

function maskPredicate(maskId, r, c) {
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
}

function computeMaskPenalty(grid, size) {
  let score = 0;

  const scoreLine = (getCell) => {
    let runColor = getCell(0);
    let runLen = 1;
    for (let i = 1; i < size; i++) {
      const cell = getCell(i);
      if (cell === runColor) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = cell;
        runLen = 1;
      }
    }
    // Finder-like 1:1:3:1:1 pattern check with 4 light modules on either side
    for (let i = 0; i <= size - 11; i++) {
      let pat1 = true;
      let pat2 = true;
      const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
      const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
      for (let k = 0; k < 11; k++) {
        const v = getCell(i + k);
        if (v !== p1[k]) pat1 = false;
        if (v !== p2[k]) pat2 = false;
        if (!pat1 && !pat2) break;
      }
      if (pat1 || pat2) score += 40;
    }
  };

  for (let r = 0; r < size; r++) scoreLine((c) => grid[r][c]);
  for (let c = 0; c < size; c++) scoreLine((r) => grid[r][c]);

  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) darkCount += 1;
      if (r < size - 1 && c < size - 1) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
          score += 3;
        }
      }
    }
  }

  const total = size * size;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  if (k > 0) score += k * 10;
  return score;
}

/**
 * 将文本编码为二维码 0/1 二维矩阵（默认纠错等级 M）。
 */
export function buildQrMatrix(text, { ecLevel = 'M' } = {}) {
  const level = ecLevel === 'L' ? 'L' : 'M';
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  if (bytes.length === 0) throw new Error('二维码内容不能为空');

  const version = pickVersion(bytes.length, level);
  const codewords = encodeCodewords(bytes, version, level);
  const base = drawFunctionPatterns(version);
  const { size, isFunc } = base;

  // Zigzag 写入数据与纠错位
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? (size - 1 - vert) : vert;
        if (!isFunc[r][c] && bitIdx < totalBits) {
          base.modules[r][c] = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1);
          bitIdx += 1;
        }
      }
    }
  }

  let bestGrid = null;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.modules.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskPredicate(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    writeFormatBits(candidate, size, level, mask);
    const penalty = computeMaskPenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestGrid = candidate;
    }
  }

  return bestGrid.map((row) => Array.from(row));
}

/**
 * 生成明暗双主题均安全（显式白底 + 深色前景 <path>）的紧凑 SVG 字符串。
 */
export function renderQrSvg(text, { margin = 3, ecLevel = 'M' } = {}) {
  const matrix = buildQrMatrix(text, { ecLevel });
  const n = matrix.length;
  const pad = Math.max(2, Number(margin) || 3);
  const viewSize = n + pad * 2;
  const cmds = [];

  for (let r = 0; r < n; r++) {
    const row = matrix[r];
    let c = 0;
    while (c < n) {
      if (!row[c]) { c += 1; continue; }
      let run = 1;
      while (c + run < n && row[c + run]) run += 1;
      cmds.push(`M${c + pad} ${r + pad}h${run}v1h-${run}z`);
      c += run;
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="企业微信扫码连接">`,
    `<rect width="${viewSize}" height="${viewSize}" rx="1.5" fill="#ffffff"/>`,
    `<path fill="#0f172a" d="${cmds.join('')}"/>`,
    '</svg>',
  ].join('');
}
