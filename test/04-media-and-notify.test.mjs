import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, test } from 'node:test';
import zlib from 'node:zlib';

import {
  WECOM_UPLOAD_MIN_BYTES, checkOutboundPathSafety, decodeWeComAesKey,
  decryptWeComMedia, downloadAndStageWeComMedia, encryptWeComMedia,
  enrichInboundMediaQuote, extractOutboundMediaDirectives, isBlockedIpAddress,
  isDisallowedDownloadUrl, isPathWithinAnyRoot, parseContentDispositionFilename,
  pkcs7Pad32, pkcs7Unpad32, prepareOutboundLocalMedia,
  resolveInboundMessageContent, sanitizeMediaFilename, sniffMediaExtension,
} from '../src/wecom-media.mjs';
import {
  buildNotifyHttpHandler, clearRuntimeDescriptor, installedMcpPath,
  saveRuntimeDescriptor, syncNotifyMcpScript, verifyLoopbackEndpoint,
} from '../src/notify-server.mjs';
import {
  buildMcpShellCommand, quoteShellArg,
} from '../src/orca-cli-locator.mjs';
import {
  DEFAULT_MCP_PROTOCOL_VERSION, invokeLocalNotify,
  negotiateMcpProtocolVersion, resolveBoundBotName, startStdioMcpServer,
} from '../mcp/notify-mcp.mjs';
import {
  PLUGIN_ROOT, flushAsync, makeEndpoint, setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-media-test-');
after(() => sandbox.cleanup());

describe('wecom-media.mjs 多模态加解密、全网段抗 SSRF 与出站边界防护', () => {
  test('AES-256-CBC + 32 字节 PKCS#7 全填充区间 (pad=1..32)、RFC 5987 中文文件名与魔数嗅探', () => {
    const rawKey = crypto.randomBytes(32);
    const key43 = rawKey.toString('base64').replace(/=+$/, '');
    assert.equal(key43.length, 43);
    assert.deepEqual(decodeWeComAesKey(key43), rawKey);

    for (let len = 0; len <= 64; len++) {
      const plain = crypto.randomBytes(len);
      const padded = pkcs7Pad32(plain);
      assert.equal(padded.length % 32, 0);
      const padByte = padded[padded.length - 1];
      assert.ok(padByte >= 1 && padByte <= 32);
      assert.deepEqual(pkcs7Unpad32(padded), plain);

      if (len > 0) {
        const enc = encryptWeComMedia(plain, key43);
        const dec = decryptWeComMedia(enc, key43);
        assert.deepEqual(dec, plain);
      }
    }

    assert.equal(
      parseContentDispositionFilename("attachment; filename*=UTF-8''%E6%9C%88%E5%BA%A6%E6%8A%A5%E8%A1%A8_2026.csv"),
      '月度报表_2026.csv',
    );
    assert.equal(
      parseContentDispositionFilename('attachment; filename="%E6%9E%B6%E6%9E%84%E5%9B%BE.png"'),
      '架构图.png',
    );
    const latin1Header = `attachment; filename="${Buffer.from('对账单.pdf', 'utf8').toString('latin1')}"`;
    assert.equal(parseContentDispositionFilename(latin1Header), '对账单.pdf');

    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const jpgMagic = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const pdfMagic = Buffer.from('%PDF-1.7\nhello', 'ascii');
    assert.equal(sniffMediaExtension(pngMagic, 'image'), '.png');
    assert.equal(sniffMediaExtension(jpgMagic, 'image'), '.jpg');
    assert.equal(sniffMediaExtension(pdfMagic, 'file'), '.pdf');
  });

  test('[P1-1] 入站媒体下载完整 CIDR 网段校验、302 重定向逐跳拦截与 DNS 重绑定防护', async () => {
    // 1) IPv4 / IPv6 / IPv4-mapped IPv6 CIDR 全覆盖
    for (const blockedIp of [
      '127.0.0.1', '127.0.0.2', '127.255.255.254', '0.0.0.0',
      '169.254.169.254', '100.100.100.200', '10.0.0.5', '172.20.1.1', '192.168.1.10',
      '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
      'fe80::1', 'fd00::1234', 'fc00::1',
    ]) {
      assert.ok(
        isBlockedIpAddress(blockedIp, { allowPrivateNetwork: false })?.includes('安全拦截'),
        `默认公有云网关模式下必须拦截敏感地址 ${blockedIp}`,
      );
    }
    // 私有化企业网关（allowPrivateNetwork: true）：允许 RFC1918 内网媒体节点，但仍严格阻断回环与云元数据网段
    assert.equal(isBlockedIpAddress('10.10.2.5', { allowPrivateNetwork: true }), null);
    assert.equal(isBlockedIpAddress('192.168.10.8', { allowPrivateNetwork: true }), null);
    assert.ok(isBlockedIpAddress('127.0.0.2', { allowPrivateNetwork: true })?.includes('安全拦截'));
    assert.ok(isBlockedIpAddress('::ffff:7f00:1', { allowPrivateNetwork: true })?.includes('安全拦截'));
    assert.ok(isBlockedIpAddress('169.254.169.254', { allowPrivateNetwork: true })?.includes('安全拦截'));
    assert.ok(isBlockedIpAddress('100.100.100.200', { allowPrivateNetwork: true })?.includes('安全拦截'));

    assert.ok(isDisallowedDownloadUrl(makeEndpoint('https', '[::ffff:127.0.0.1]', '/a'))?.includes('安全拦截'));
    assert.ok(isDisallowedDownloadUrl(makeEndpoint('https', 'sub.localhost', '/a'))?.includes('安全拦截'));
    assert.ok(isDisallowedDownloadUrl(makeEndpoint('http', 'media.wecom.local', '/plain'), { allowHttp: false })?.includes('拒绝非加密协议'));

    // 2) 302 重定向跳回本机回环 / 内网地址 -> redirect:'manual' 逐跳拦截
    const publicStartUrl = makeEndpoint('https', 'cdn.wecom.local', '/redirect-attack');
    const loopbackTarget = makeEndpoint('http', '127.0.0.1:52180', '/notify');
    await assert.rejects(
      () => downloadAndStageWeComMedia({
        url: publicStartUrl,
        allowHttp: true,
        inboxRoot: path.join(sandbox.tmpHome, 'ssrf-inbox'),
        fetchImpl: async (reqUrl, opts) => {
          assert.equal(opts.redirect, 'manual', '每次请求必须显式禁用自动跟随重定向');
          if (reqUrl === publicStartUrl) {
            return {
              ok: false,
              status: 302,
              headers: { get: (k) => (String(k).toLowerCase() === 'location' ? loopbackTarget : '') },
            };
          }
          throw new Error('不应真正请求重定向后的回环地址');
        },
      }),
      /安全拦截/,
    );

    // 3) DNS 重绑定拦截：表面合法域名解析出 127.0.0.2 时拒绝连接
    await assert.rejects(
      () => downloadAndStageWeComMedia({
        url: makeEndpoint('https', 'rebind.wecom.local', '/asset.png'),
        inboxRoot: path.join(sandbox.tmpHome, 'ssrf-inbox'),
        lookupFn: async () => [{ address: '127.0.0.2', family: 4 }],
        fetchImpl: async () => {
          throw new Error('DNS 解析命中回环网段时严禁发起 HTTP 连接');
        },
      }),
      /安全拦截.*127\.0\.0\.2/,
    );

    // 4) [Issue #6] 默认生产路径（不传 fetchImpl，走 http-client.mjs）：
    // 直连时在 request 的 lookup 回调内单次原子完成 DNS 解析与 IP 校验（零二次 DNS TOCTOU 窗口），且支持企业 HTTPS_PROXY 隧道
    const rawKey = crypto.randomBytes(32).toString('base64').replace(/=+$/, '');
    const plainSample = Buffer.from('%PDF-1.7\nATOMIC_LOOKUP_OK\n', 'ascii');
    const encSample = encryptWeComMedia(plainSample, rawKey);

    let lookupCalls = 0;
    let pinnedAddress = '';
    const atomicStaged = await downloadAndStageWeComMedia({
      url: makeEndpoint('https', 'wecom-cdn.external.test', '/doc.pdf'),
      aesKey: rawKey,
      kind: 'file',
      env: { NO_PROXY: '*' },
      inboxRoot: path.join(sandbox.tmpHome, 'atomic-inbox'),
      lookupFn: async () => {
        lookupCalls += 1;
        return [{ address: '203.0.113.25', family: 4 }];
      },
      requestImpl: (opts) => {
        assert.equal(typeof opts.lookup, 'function', '直连请求必须注入自定义原子 lookup');
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          opts.lookup(opts.host, {}, (err, addr, fam) => {
            if (err) { req.emit('error', err); return; }
            pinnedAddress = `${addr}:${fam}`;
            const res = new PassThrough();
            res.statusCode = 200;
            res.headers = { 'content-length': String(encSample.length) };
            req.emit('response', res);
            res.end(encSample);
          });
        };
        return req;
      },
    });
    assert.equal(lookupCalls, 1, '整个下载链路仅执行 1 次原子 DNS 解析，彻底消除二次解析 TOCTOU 窗口');
    assert.equal(pinnedAddress, '203.0.113.25:4');
    assert.deepEqual(fs.readFileSync(atomicStaged.savedPath), plainSample);

    // 企业 HTTPS_PROXY 代理隧道下载 + 代理前目标域名 SSRF 校验
    let proxyTunnelOpened = 0;
    const proxyEnv = {
      HTTPS_PROXY: makeEndpoint('http', 'proxy.corp.local:3128'),
      NO_PROXY: '',
      ORCA_WECOM_FORCE_PROXY: '1',
    };
    const proxiedStaged = await downloadAndStageWeComMedia({
      url: makeEndpoint('https', 'wecom-cdn.external.test', '/via-proxy.pdf'),
      aesKey: rawKey,
      kind: 'file',
      env: proxyEnv,
      inboxRoot: path.join(sandbox.tmpHome, 'proxy-inbox'),
      lookupFn: async () => [{ address: '203.0.113.99', family: 4 }],
      proxyTunnelImpl: async () => {
        proxyTunnelOpened += 1;
        return new PassThrough();
      },
      requestImpl: (opts) => {
        assert.equal(typeof opts.createConnection, 'function');
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          queueMicrotask(() => {
            const res = new PassThrough();
            res.statusCode = 200;
            res.headers = {};
            req.emit('response', res);
            res.end(encSample);
          });
        };
        return req;
      },
    });
    assert.equal(proxyTunnelOpened, 1, '入站媒体下载支持通过企业 HTTPS_PROXY CONNECT 隧道拉取');
    assert.deepEqual(fs.readFileSync(proxiedStaged.savedPath), plainSample);

    await assert.rejects(
      () => downloadAndStageWeComMedia({
        url: makeEndpoint('https', 'ssrf-via-proxy.external.test', '/meta'),
        env: proxyEnv,
        inboxRoot: path.join(sandbox.tmpHome, 'proxy-inbox'),
        lookupFn: async () => [{ address: '100.100.100.200', family: 4 }],
        proxyTunnelImpl: async () => {
          throw new Error('命中云元数据地址时严禁开启代理 CONNECT 隧道');
        },
      }),
      /安全拦截.*100\.100\.100\.200/,
    );

    // 5) 无公网 DNS 的企业代理内网（默认直连优先、未设 ORCA_WECOM_FORCE_PROXY）：
    // 本机 DNS 对外网 CDN 报 ENOTFOUND 时，直连保留 err.code 自动回退到 HTTPS_PROXY，且代理阶段放行 CONNECT 代解析域名
    let directAttempted = 0;
    let fallbackTunnels = 0;
    const noPublicDnsEnv = {
      HTTPS_PROXY: makeEndpoint('http', 'proxy.corp.local:3128'),
      NO_PROXY: '',
    };
    const fallbackStaged = await downloadAndStageWeComMedia({
      url: makeEndpoint('https', 'wwcdn.external.test', '/intranet-fallback.pdf'),
      aesKey: rawKey,
      kind: 'file',
      env: noPublicDnsEnv,
      inboxRoot: path.join(sandbox.tmpHome, 'fallback-proxy-inbox'),
      lookupFn: async (host) => {
        const dnsErr = new Error(`getaddrinfo ENOTFOUND ${host}`);
        dnsErr.code = 'ENOTFOUND';
        throw dnsErr;
      },
      proxyTunnelImpl: async (_pUrl, targetHost, targetPort) => {
        assert.equal(`${targetHost}:${targetPort}`, 'wwcdn.external.test:443');
        fallbackTunnels += 1;
        return new PassThrough();
      },
      requestImpl: (opts) => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          if (typeof opts.lookup === 'function') {
            directAttempted += 1;
            opts.lookup(opts.host, {}, (err) => {
              if (err) req.emit('error', err);
            });
            return;
          }
          assert.equal(typeof opts.createConnection, 'function', '回退后必须走 CONNECT 隧道连接');
          queueMicrotask(() => {
            const res = new PassThrough();
            res.statusCode = 200;
            res.headers = {};
            req.emit('response', res);
            res.end(encSample);
          });
        };
        return req;
      },
    });
    assert.equal(directAttempted, 1, '默认先尝试一次直连原子解析');
    assert.equal(fallbackTunnels, 1, '本机无外网 DNS 报 ENOTFOUND 时自动回退到企业代理 CONNECT 隧道并成功拉取');
    assert.deepEqual(fs.readFileSync(fallbackStaged.savedPath), plainSample);

    // 验证超时或中止发生时已建立的半开代理隧道 rawTunnel 被安全销毁，零 Socket 泄漏
    let tunnelDestroyed = false;
    await assert.rejects(
      () => downloadAndStageWeComMedia({
        url: makeEndpoint('https', 'wwcdn.external.test', '/stalled-after-connect.pdf'),
        env: proxyEnv,
        timeoutMs: 40,
        inboxRoot: path.join(sandbox.tmpHome, 'fallback-proxy-inbox'),
        lookupFn: async () => {
          const e = new Error('ENOTFOUND');
          e.code = 'ENOTFOUND';
          throw e;
        },
        proxyTunnelImpl: async () => {
          const sock = new PassThrough();
          const origDestroy = sock.destroy.bind(sock);
          sock.destroy = (...a) => {
            tunnelDestroyed = true;
            return origDestroy(...a);
          };
          return sock;
        },
        requestImpl: () => {
          const req = new EventEmitter();
          req.destroy = () => {};
          req.end = () => {}; // 模拟建连后上游迟迟不响应直至触发 hopTimer 超时
          return req;
        },
      }),
      /超时|取消|aborted/i,
    );
    assert.equal(tunnelDestroyed, true, '请求超时或取消时半开代理隧道 Socket 必须同步销毁');
  });

  test('[P0-2a & P0-2b] 出站路径纵深黑名单（CLI 凭据/AI Agent/Keychains/Windows）与非本人会话 allowedRoots 根目录白名单隔离', async () => {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const sampleDir = path.join(sandbox.tmpHome, 'outbound-samples');
    const outsideDir = path.join(sandbox.tmpHome, 'outside-repo');
    fs.mkdirSync(sampleDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const chartPng = path.join(sampleDir, 'chart.png');
    const shortTxt = path.join(sampleDir, 'tiny.txt');
    const outsideDb = path.join(outsideDir, 'business.sqlite');
    const envSecret = path.join(sampleDir, '.env.production');
    const pemKey = path.join(sampleDir, 'server.key');
    fs.writeFileSync(chartPng, Buffer.concat([pngMagic, Buffer.alloc(64, 0x42)]));
    fs.writeFileSync(shortTxt, 'ok\n', 'utf8');
    fs.writeFileSync(outsideDb, 'SQLITE_DATA_12345', 'utf8');
    fs.writeFileSync(envSecret, 'DB_PASS=secret123\n', 'utf8');
    fs.writeFileSync(pemKey, 'PRIVATE_KEY_DATA', 'utf8');

    const agentReply = [
      '图表与报表已生成：',
      `![耗时分布](${chartPng})`,
      '示例代码 `[[wecom:file:/tmp/should_ignore_inline.txt]]` 不会触发上传：',
      '```markdown',
      '[[wecom:file:/tmp/should_ignore_fenced.txt]]',
      '```',
      `[[wecom:file:${shortTxt}]]`,
      `[[wecom:image:${chartPng}]]`,
    ].join('\n');

    const extracted = extractOutboundMediaDirectives(agentReply);
    assert.equal(extracted.files.length, 2);
    assert.equal(extracted.files[0].path, chartPng);
    assert.equal(extracted.files[1].path, shortTxt);

    const prepImg = await prepareOutboundLocalMedia(chartPng);
    assert.equal(prepImg.ok, true);
    assert.equal(prepImg.mediaType, 'image');

    const prepTiny = await prepareOutboundLocalMedia(shortTxt);
    assert.equal(prepTiny.ok, true);
    assert.equal(prepTiny.size, WECOM_UPLOAD_MIN_BYTES);

    // [P0-2a] allowedRoots 限制：仅允许 sampleDir 内文件，拒绝跨目录读取 outsideDir（包括软链逃逸）
    assert.equal(isPathWithinAnyRoot('/work/bot-a/out/a.png', ['/work/bot-a']), true);
    assert.equal(isPathWithinAnyRoot('/work/bot-a-other/a.png', ['/work/bot-a']), false);

    const allowedInside = await prepareOutboundLocalMedia(chartPng, { allowedRoots: [sampleDir] });
    assert.equal(allowedInside.ok, true);

    const blockedOutside = await prepareOutboundLocalMedia(outsideDb, { allowedRoots: [sampleDir] });
    assert.equal(blockedOutside.ok, false);
    assert.equal(blockedOutside.blocked, true);

    if (process.platform !== 'win32') {
      const symEscape = path.join(sampleDir, 'escape-link.sqlite');
      fs.symlinkSync(outsideDb, symEscape);
      const blockedSymEscape = await prepareOutboundLocalMedia(symEscape, { allowedRoots: [sampleDir] });
      assert.equal(blockedSymEscape.ok, false, 'realpath 解析后拦截逃出 allowedRoots 的软链接');
      assert.equal(blockedSymEscape.blocked, true);
    }

    // [P0-2b & Issue #4] 纵深黑名单覆盖核验（含 Bot 工作区内的 /.git/ 仓库元数据目录）
    for (const sensitivePath of [
      '/Users/demo/bot-workspace/.git/config',
      '/Users/demo/bot-workspace/.git/HEAD',
      '/Users/demo/bot-workspace/.svn/entries',
      '/Users/demo/bot-workspace/.hg/hgrc',
      '/Users/demo/.ssh/id_rsa',
      '/etc/passwd',
      '/Users/demo/.orca-wecom-bot/runtime.json',
      '/Users/demo/.zsh_history',
      '/Users/demo/.bash_history',
      '/Users/demo/.local/share/fish/fish_history',
      '/Users/demo/.gitconfig',
      '/Users/demo/.git-credentials',
      '/Users/demo/.orca/settings.json',
      '/Users/demo/.hermes/SOUL.md',
      '/Users/demo/.config/gh/hosts.yml',
      '/Users/demo/.config/gcloud/credentials.db',
      '/Users/demo/.aliyun/config.json',
      '/Users/demo/.claude/credentials.json',
      '/Users/demo/.codex/auth.json',
      '/Users/demo/.gemini/oauth_creds.json',
      '/Users/demo/Library/Keychains/login.keychain-db',
      '/Users/demo/Library/Application Support/Google/Chrome/Default/Login Data',
      'C:\\Windows\\System32\\config\\SAM',
      'C:\\Users\\demo\\AppData\\Roaming\\gh\\hosts.yml',
    ]) {
      assert.ok(
        checkOutboundPathSafety(sensitivePath)?.includes('安全拦截'),
        `必须拦截敏感路径 ${sensitivePath}`,
      );
    }
    assert.ok(checkOutboundPathSafety('/custom/orca-state/db.sqlite', { ORCA_HOME: '/custom/orca-state' })?.includes('安全拦截'));
    assert.ok(checkOutboundPathSafety('D:\\custom\\orca-state\\db.sqlite', { ORCA_HOME: 'd:/custom/orca-state/' })?.includes('安全拦截'));
    assert.ok(checkOutboundPathSafety('/Users/demo/.pgpass')?.includes('安全拦截'));
    assert.ok(checkOutboundPathSafety('/Users/demo/.cargo/credentials.toml')?.includes('安全拦截'));
    assert.ok(checkOutboundPathSafety('/Users/demo/.m2/settings.xml')?.includes('安全拦截'));
    assert.ok(checkOutboundPathSafety('/Users/demo/prod.jks')?.includes('安全拦截'));
    assert.ok(checkOutboundPathSafety('/proc/self/environ')?.includes('安全拦截'));
    assert.ok(isDisallowedDownloadUrl(makeEndpoint('https', 'intranet', '/secret'))?.includes('安全拦截'));
    assert.equal(isDisallowedDownloadUrl(makeEndpoint('https', 'intranet', '/ok'), { allowPrivateNetwork: true }), null);

    // 软链路径（含尚未创建的子文件）下的自定义 ORCA_WECOM_BOT_RUNTIME / ORCA_HOME 经祖先 realpath 归一化后依然命中拦截
    const realRtDir = path.join(sandbox.tmpHome, 'real-rt-dir');
    const linkRtDir = path.join(sandbox.tmpHome, 'link-rt-dir');
    fs.mkdirSync(realRtDir, { recursive: true });
    const customRtFile = path.join(realRtDir, 'custom-rt.json');
    fs.writeFileSync(customRtFile, '{"token":"sec"}');
    try { fs.symlinkSync(realRtDir, linkRtDir, 'dir'); } catch { /* windows fallback */ }
    if (fs.existsSync(linkRtDir)) {
      const realResolved = fs.realpathSync(customRtFile);
      assert.ok(
        checkOutboundPathSafety(realResolved, { ORCA_WECOM_BOT_RUNTIME: path.join(linkRtDir, 'custom-rt.json') })?.includes('安全拦截'),
        'ORCA_WECOM_BOT_RUNTIME 含软链前缀时仍须精确拦截真实路径',
      );
      assert.ok(
        checkOutboundPathSafety(path.join(realRtDir, 'pending-sub', 'db.sqlite'), { ORCA_HOME: path.join(linkRtDir, 'pending-sub') })?.includes('安全拦截'),
        '未创建的子目录在软链/短路径祖先下同样保持对称 realpath 归一化拦截',
      );
    }

    assert.equal(checkOutboundPathSafety('/Users/demo/.orca-wecom-bot/inbox/ch_1/report.pdf'), null);

    const blockedEnv = await prepareOutboundLocalMedia(envSecret);
    assert.equal(blockedEnv.ok, false);
    assert.equal(blockedEnv.blocked, true);
  });

  test('[Phase 1] 无后缀 Office 文档 (.docx/.xlsx/.pptx) ZIP 容器嗅探还原 + video 视频加解密入站与出站指令', async () => {
    const buildMinimalZip = (entries) => {
      const localParts = [];
      const centralParts = [];
      let offset = 0;
      for (const ent of entries) {
        const nameBuf = Buffer.from(ent.name, 'utf8');
        const rawData = Buffer.from(ent.content || '', 'utf8');
        const deflate = Boolean(ent.deflate);
        const compData = deflate ? zlib.deflateRawSync(rawData) : rawData;
        const method = deflate ? 8 : 0;

        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(0, 6);
        lfh.writeUInt16LE(method, 8);
        lfh.writeUInt32LE(compData.length, 18);
        lfh.writeUInt32LE(rawData.length, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);
        localParts.push(lfh, nameBuf, compData);

        const cdh = Buffer.alloc(46);
        cdh.writeUInt32LE(0x02014b50, 0);
        cdh.writeUInt16LE(20, 4);
        cdh.writeUInt16LE(20, 6);
        cdh.writeUInt16LE(method, 10);
        cdh.writeUInt32LE(compData.length, 20);
        cdh.writeUInt32LE(rawData.length, 24);
        cdh.writeUInt16LE(nameBuf.length, 28);
        cdh.writeUInt32LE(offset, 42);
        centralParts.push(cdh, nameBuf);

        offset += 30 + nameBuf.length + compData.length;
      }
      const cdBuf = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, cdBuf, eocd]);
    };

    const docxZip = buildMinimalZip([
      { name: '[Content_Types].xml', content: '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
      { name: 'word/document.xml', content: '<w:document/>' },
    ]);
    const xlsxDeflatedZip = buildMinimalZip([
      { name: '[Content_Types].xml', content: '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>', deflate: true },
      { name: '_rels/.rels', content: '<Relationships/>', deflate: true },
    ]);
    const pptxZip = buildMinimalZip([
      { name: '_rels/.rels', content: '<Relationships/>' },
      { name: 'ppt/presentation.xml', content: '<p:presentation/>' },
    ]);
    const plainZip = buildMinimalZip([
      { name: 'bundle/readme.txt', content: 'hello' },
    ]);

    assert.equal(sniffMediaExtension(docxZip, 'file'), '.docx');
    assert.equal(sniffMediaExtension(xlsxDeflatedZip, 'file'), '.xlsx');
    assert.equal(sniffMediaExtension(pptxZip, 'file'), '.pptx');
    assert.equal(sniffMediaExtension(plainZip, 'file'), '.zip');
    assert.equal(sanitizeMediaFilename('季度架构评审', docxZip, 'file'), '季度架构评审.docx');
    assert.equal(sanitizeMediaFilename('attachment.bin', xlsxDeflatedZip, 'file'), 'attachment.xlsx');
    assert.equal(sanitizeMediaFilename('', pptxZip, 'file'), 'wecom-file.pptx');

    // 视频魔数嗅探（MP4 / MOV / WebM / AVI）+ 入站 video / mixed / quote 解密落盘
    const mp4Buf = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x01, 0x02, 0x03, 0x04]);
    const movBuf = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0xaa, 0xbb]);
    const webmBuf = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88]);
    const aviBuf = Buffer.from('RIFF   AVI LIST', 'ascii');
    assert.equal(sniffMediaExtension(mp4Buf, 'video'), '.mp4');
    assert.equal(sniffMediaExtension(movBuf, 'video'), '.mov');
    assert.equal(sniffMediaExtension(webmBuf, 'video'), '.webm');
    assert.equal(sniffMediaExtension(aviBuf, 'video'), '.avi');

    const aesKey = crypto.randomBytes(32).toString('base64').replace(/=+$/, '');
    const encVideo = encryptWeComMedia(mp4Buf, aesKey);
    const videoUrl = makeEndpoint('https', 'cdn.wecom.local', '/v/screen_record');
    const stageOpts = {
      channelId: 'ch_vid',
      chatTarget: 'single:alex',
      inboxRoot: path.join(sandbox.tmpHome, 'video-inbox'),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '' },
        arrayBuffer: async () => encVideo.buffer.slice(encVideo.byteOffset, encVideo.byteOffset + encVideo.byteLength),
      }),
    };

    const inboundVideo = await resolveInboundMessageContent({
      msgtype: 'video',
      video: { url: videoUrl, aeskey: aesKey },
    }, stageOpts);
    assert.equal(inboundVideo.ok, true);
    assert.equal(inboundVideo.attachments[0].kind, 'video');
    assert.ok(inboundVideo.attachments[0].filename.endsWith('.mp4'));
    assert.ok(inboundVideo.promptText.includes('[企业微信发来视频]'));
    assert.deepEqual(fs.readFileSync(inboundVideo.attachments[0].savedPath), mp4Buf);

    const quotedVideo = await enrichInboundMediaQuote({
      quote: { msgtype: 'video', video: { url: videoUrl, aeskey: aesKey } },
    }, null, stageOpts);
    assert.ok(quotedVideo?.text?.includes('[企业微信发来视频]'));

    const outMp4Path = path.join(sandbox.tmpHome, 'video-inbox', 'demo_out.mp4');
    fs.writeFileSync(outMp4Path, mp4Buf);
    const dirExtracted = extractOutboundMediaDirectives(`录屏回放如下：\n[[wecom:video:${outMp4Path}]]`);
    assert.equal(dirExtracted.files.length, 1);
    assert.equal(dirExtracted.files[0].preferredKind, 'video');
    const prepVid = await prepareOutboundLocalMedia(outMp4Path, { preferredKind: 'video' });
    assert.equal(prepVid.ok, true);
    assert.equal(prepVid.mediaType, 'video');
  });
});

describe('notify-server.mjs & mcp/notify-mcp.mjs 回环鉴权、多实例保护与协议协商', () => {
  test('127.0.0.1 回环鉴权、0600 runtime.json、[P1-2] 多实例 expectedToken 防误删、MCP 版本白名单与 SSRF 拦截', async () => {
    const validLocal = makeEndpoint('http', '127.0.0.1:51234');
    assert.equal(verifyLoopbackEndpoint(validLocal), validLocal);
    assert.equal(verifyLoopbackEndpoint(makeEndpoint('http', '10.0.0.5:8080')), null);
    assert.equal(verifyLoopbackEndpoint(makeEndpoint('https', 'remote.invalid', '/hook')), null);
    assert.equal(verifyLoopbackEndpoint(makeEndpoint('http', '127.0.0.1:51234', '/extra')), null);

    const token = 'tok_test_notify_256bit_secret';
    const received = [];
    const handler = buildNotifyHttpHandler({
      token,
      onNotify: async (body) => {
        received.push(body);
        return { ok: true, data: { channelId: 'ch_demo', chatTarget: body.chat_target || 'single:alex' } };
      },
    });

    const dispatchHttp = (urlStr, init = {}) => new Promise((resolve) => {
      const u = new URL(urlStr);
      const req = new EventEmitter();
      req.method = init.method || 'GET';
      req.url = u.pathname + u.search;
      req.headers = Object.fromEntries(
        Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
      );
      let status = 200;
      let rawOut = '';
      const res = {
        writeHead(st) { status = st; },
        end(chunk) {
          if (chunk) rawOut += String(chunk);
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => JSON.parse(rawOut || '{}'),
          });
        },
      };
      handler(req, res);
      queueMicrotask(() => {
        if (init.body) req.emit('data', Buffer.from(String(init.body), 'utf8'));
        req.emit('end');
      });
    });

    const rtFile = await saveRuntimeDescriptor({ endpoint: validLocal, token });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(rtFile).mode & 0o777, 0o600);
    }

    // [P1-2] 当另一 Orca 实例覆写了新的 token 后，旧实例退出时不得误删新实例的 runtime.json
    const skipClear = await clearRuntimeDescriptor({ expectedToken: 'stale_old_instance_token' });
    assert.equal(skipClear.removed, false);
    assert.equal(skipClear.reason, 'token_mismatch');
    assert.equal(fs.existsSync(rtFile), true, '归属不匹配时完整保留活跃实例的 runtime.json');

    const unauth = await dispatchHttp(`${validLocal}/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong_token' },
      body: JSON.stringify({ markdown: 'hi' }),
    });
    assert.equal(unauth.status, 401);

    const syncRes = await syncNotifyMcpScript(path.join(PLUGIN_ROOT, 'mcp', 'notify-mcp.mjs'));
    assert.ok(fs.existsSync(installedMcpPath()) && syncRes.path === installedMcpPath());

    assert.equal(negotiateMcpProtocolVersion('2024-11-05'), '2024-11-05');
    assert.equal(negotiateMcpProtocolVersion('2025-03-26'), '2025-03-26');
    assert.equal(negotiateMcpProtocolVersion('2025-06-18'), '2025-06-18');
    assert.equal(negotiateMcpProtocolVersion('2099-99-99'), DEFAULT_MCP_PROTOCOL_VERSION);

    const inStream = new PassThrough();
    const outStream = new PassThrough();
    let stdoutBuf = '';
    outStream.on('data', (d) => { stdoutBuf += d.toString('utf8'); });
    const rl = startStdioMcpServer({
      input: inStream,
      output: outStream,
      env: process.env,
      fetchImpl: dispatchHttp,
    });

    for (const rpcReq of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '9999-01-01' } },
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'wecom_notify',
          arguments: { markdown: '✅ 每日 PR 巡检已完成', chat_target: 'single:alex', task_tag: 'PR-Daily' },
        },
      },
    ]) {
      inStream.write(`${JSON.stringify(rpcReq)}\n`);
    }
    inStream.end();
    await flushAsync(40);
    rl.close();

    const responses = stdoutBuf.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(responses.length, 4);
    assert.equal(responses[0].result.protocolVersion, '2025-03-26');
    assert.equal(responses[1].result.protocolVersion, DEFAULT_MCP_PROTOCOL_VERSION);
    assert.equal(responses[2].result.tools[0].name, 'wecom_notify');
    assert.equal(responses[3].result.isError, false);
    assert.equal(received.length, 1);

    // 自身 token 匹配时正常清理
    const okClear = await clearRuntimeDescriptor({ expectedToken: token });
    assert.equal(okClear.removed, true);
    assert.equal(fs.existsSync(rtFile), false);

    // Host 头校验与 500 异常密钥脱敏
    const errHandler = buildNotifyHttpHandler({
      token,
      getSecrets: () => ['SUPER_SECRET_BOT_KEY'],
      onNotify: async () => { throw new Error('boom with SUPER_SECRET_BOT_KEY leaked'); },
    });
    const callHandler = (headers, bodyObj = {}) => new Promise((resolve) => {
      const req = new EventEmitter();
      req.method = 'POST';
      req.url = '/notify';
      req.headers = headers;
      let st = 200;
      let out = '';
      errHandler(req, {
        writeHead(c) { st = c; },
        end(s) { out = String(s || ''); resolve({ status: st, body: JSON.parse(out || '{}') }); },
      });
      queueMicrotask(() => {
        req.emit('data', Buffer.from(JSON.stringify(bodyObj)));
        req.emit('end');
      });
    });
    const badHost = await callHandler({ host: ['evil', 'invalid'].join('.'), authorization: `Bearer ${token}` });
    assert.equal(badHost.status, 403, '非本机回环 Host 头必须返回 403');
    const scrubbed500 = await callHandler({ host: '127.0.0.1:51234', authorization: `Bearer ${token}` });
    assert.equal(scrubbed500.status, 500);
    assert.ok(!scrubbed500.body.error.includes('SUPER_SECRET_BOT_KEY'), '500 异常消息必须经过脱敏');

    // buildMcpShellCommand 跨平台 Shell 元字符转义 & notify-mcp --bot 通道锁定
    const posixCmd = buildMcpShellCommand('/opt/dir$(id)/`pwn`/a\'b/notify-mcp.mjs', {
      nodeBin: '/usr/local/bin/node',
      botName: 'Ops$Bot;rm',
      platform: 'darwin',
    });
    assert.equal(
      posixCmd,
      "/usr/local/bin/node '/opt/dir$(id)/`pwn`/a'\\''b/notify-mcp.mjs' --bot 'Ops$Bot;rm'",
      'POSIX 下必须采用单引号闭合阻断 $() 与反引号展开',
    );
    assert.equal(quoteShellArg('C:\\Program Files\\node%PATH%.exe', { platform: 'win32' }), '"C:\\Program Files\\node%%PATH%%.exe"');
    assert.equal(resolveBoundBotName(['node', 'notify-mcp.mjs', '--bot', 'OpsGuard'], {}), 'OpsGuard');

    const rtForBind = await saveRuntimeDescriptor({ endpoint: validLocal, token });
    const crossBotBlocked = await invokeLocalNotify(
      { markdown: '试图跨通道发送', bot_name: 'PersonalOwnerBot' },
      { argv: ['node', 'notify-mcp.mjs', '--bot', 'OpsGuard'], env: { ...process.env, ORCA_WECOM_BOT_RUNTIME: rtForBind }, fetchImpl: dispatchHttp },
    );
    assert.equal(crossBotBlocked.isError, true, '绑定 --bot 后必须拦截跨通道 bot_name 伪造');
    assert.ok(crossBotBlocked.content[0].text.includes('禁止跨通道推送'));
    await clearRuntimeDescriptor({ expectedToken: token });

    const tamperedPath = path.join(sandbox.tmpHome, 'tampered-runtime.json');
    fs.writeFileSync(tamperedPath, JSON.stringify({
      endpoint: makeEndpoint('http', '10.0.0.5:8080'),
      token: 'stolen_tok',
    }));
    const blockedRes = await invokeLocalNotify(
      { markdown: '不应发出' },
      { env: { ...process.env, ORCA_WECOM_BOT_RUNTIME: tamperedPath }, fetchImpl: dispatchHttp },
    );
    assert.equal(blockedRes.isError, true);
    assert.ok(blockedRes.content[0].text.includes('安全拦截'));
  });
});
