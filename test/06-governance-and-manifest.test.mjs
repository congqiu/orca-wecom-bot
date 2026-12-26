import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { after, describe, it } from 'node:test';

import {
  FakeWebSocket, PLUGIN_ROOT, createFakeOrcaHost, flushAsync, makeEndpoint, setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-bot-t06-');

const { QuoteRegistry } = await import('../src/session-store.mjs');
const { runtimeDescriptorPath } = await import('../src/notify-server.mjs');
const { encryptWeComMedia } = await import('../src/wecom-media.mjs');
const {
  InboundCoalescer, STATELESS_SLOT, STORE_KEYS, WeComBotService,
  canUseOwnerPersonalTools, computeFollowUpPollDelayMs,
  deactivate, pruneSessionSlotsMap, resolveEffectiveOwnerId,
  default: activate,
} = await import('../src/worker.mjs');

after(() => {
  sandbox.cleanup();
});

describe('Manifest v2 规范、工程化配置、并发竞态与资源治理回归测试', () => {
  it('清单符合 Orca Manifest v2 规范、package.json 零第三方运行时依赖、ui/panel.html 带 UTF-8 BOM 且实现聚焦去重与折叠态保持', () => {
    const ALLOWED_ORCA_PANEL_ICONS = new Set([
      'activity', 'bar-chart-3', 'bell', 'blocks', 'book', 'bot', 'bug', 'calendar', 'cloud', 'code',
      'database', 'file-text', 'flag', 'folder', 'gauge', 'globe', 'hammer', 'layers', 'lightbulb',
      'package', 'plug', 'puzzle', 'rocket', 'star', 'terminal', 'wrench', 'zap', 'add', 'remove',
      'delete', 'edit', 'refresh', 'search', 'settings', 'check', 'close', 'info', 'warning', 'error',
      'open-external', 'copy', 'download', 'upload', 'play', 'pause', 'stop', 'more', 'expand',
      'collapse', 'next', 'filter', 'branch', 'file', 'agent', 'link',
    ]);
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8'));
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.id, 'wecom-bot');
    assert.ok(!manifest.id.startsWith('orca-'));
    assert.equal(manifest.execution, 'trusted-worker');
    assert.equal(manifest.license, 'Apache-2.0');

    for (const panel of manifest.contributes?.panels || []) {
      if (typeof panel.icon === 'string') {
        assert.ok(ALLOWED_ORCA_PANEL_ICONS.has(panel.icon));
      }
    }
    for (const item of manifest.contributes?.statusBarItems || []) {
      assert.ok(!String(item.text || '').includes('未连接'));
      assert.equal(item.text, 'WeCom');
      assert.equal(item.command, 'wecom-bot.openPanel');
      if (typeof item.icon === 'string') {
        assert.ok(ALLOWED_ORCA_PANEL_ICONS.has(item.icon));
      }
    }

    const workerText = fs.readFileSync(path.join(PLUGIN_ROOT, manifest.main), 'utf8');
    const manifestCmdIds = (manifest.contributes?.commands || []).map((c) => c.id).sort();
    const workerCmdIds = [...workerText.matchAll(/orca\.commands\.register\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
    assert.deepEqual(workerCmdIds, manifestCmdIds);

    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, 'LICENSE')));
    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, 'README.md')));
    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, 'jsconfig.json')));
    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, '.github', 'workflows', 'ci.yml')));

    const pkgJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    assert.deepEqual(pkgJson.dependencies || {}, {}, '保持零第三方 npm 运行时依赖');
    assert.equal(pkgJson.type, 'module');

    const panelPath = path.join(PLUGIN_ROOT, manifest.contributes.panels[0].entry);
    const panelText = fs.readFileSync(panelPath, 'utf8');
    assert.equal(panelText.charCodeAt(0), 0xFEFF, 'ui/panel.html 首字节必须带 UTF-8 BOM (0xFEFF)');
    assert.ok(!/\bfetch\s*\(/.test(panelText));
    assert.ok(!panelText.includes('绑定的 Orca Bot 名称'));
    assert.ok(!panelText.includes('全局白名单'));
    assert.ok(!panelText.includes('ORCA_WEBHOOK_URL'));
    assert.ok(panelText.includes('makeWsHintSig'), '[P2-1.1] 面板侧边栏聚焦指纹对比缓存已启用');
    assert.ok(panelText.includes('data-fold-key'), '[P2-2.3] 卡片 <details> 展开态与滚动条保留已启用');
    assert.ok(!panelText.includes('id="btnReload"'), '顶栏不再保留与全局重连命令重复的刷新按钮');
    assert.ok(!panelText.includes('data-ch-act="verify"'), '检测 CLI 已收归全局插件命令，不再常驻每张卡片');

    const idxSettingsBtn = panelText.indexOf("group('connection', '连接管理'");
    const idxTestBtn = panelText.indexOf('data-ch-act="send-test"');
    const idxDisconnectBtn = panelText.indexOf('data-ch-act="disconnect"');
    const idxRemoveBtn = panelText.indexOf('data-ch-act="remove"');
    assert.ok(
      idxSettingsBtn > 0 && idxDisconnectBtn > idxSettingsBtn && idxRemoveBtn > idxDisconnectBtn && idxTestBtn > idxRemoveBtn,
      '「断开」和「解除绑定」归入连接管理，测试发送单独展示',
    );
    assert.ok(manifestCmdIds.includes('wecom-bot.verifyCli'), '全局插件命令清单包含 wecom-bot.verifyCli');

    const rpcCallsInHtml = [...panelText.matchAll(/callRpc\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    assert.ok(rpcCallsInHtml.length >= 12);

    const validRpcs = new Set([
      'wecom-bot.snapshot',
      'wecom-bot.focus',
      'wecom-bot.logs',
      'wecom-bot.qr.begin',
      'wecom-bot.qr.status',
      'wecom-bot.qr.abort',
      'wecom-bot.channel.create',
      'wecom-bot.channel.update',
      'wecom-bot.channel.allowUser',
      'wecom-bot.channel.revokeUser',
      'wecom-bot.channel.setOwner',
      'wecom-bot.channel.setUserAlias',
      'wecom-bot.channel.sendTest',
      'wecom-bot.channel.remove',
      'wecom-bot.channel.connect',
      'wecom-bot.channel.disconnect',
      'wecom-bot.channel.verify',
      'wecom-bot.channel.clearQueue',
      'wecom-bot.channel.mountMcp',
      'wecom-bot.runtime.verifyCli',
      'wecom-bot.runtime.reloadGateway',
    ]);
    for (const rpcName of rpcCallsInHtml) {
      assert.ok(validRpcs.has(rpcName), `面板调用的 RPC ${rpcName} 必须在 Worker 中有对应处理器`);
    }
  });

  it('跳过首次验证或关闭完成提示后，清空白名单仍能回到授权步骤', () => {
    const panel = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/panel.html'), 'utf8');
    const script = panel.match(/<script>([\s\S]*?)<\/script>/)[1];
    // 仅替换面板启动入口，直接执行卡片渲染和操作处理，不需要浏览器或真实 RPC。
    const { render, act } = runInNewContext(script.replace(/refreshAll\(\);\s*}\)\(\);\s*$/, `
      renderAll = function () {};
      return { render: buildChannelCardHtml, act: handleChannelAction };
    })();`), {
      window: {}, clearTimeout,
      document: { getElementById: () => ({ addEventListener() {}, classList: { add() {}, remove() {} } }) },
    });
    const ch = {
      id: 'demo', state: 'online', strictAllowlist: true, awaitingFirstReply: true,
      allowedUsers: ['alex'], blockedSenders: [],
    };
    assert.match(render(ch), /稍后验证/);
    act('skip', ch.id);
    assert.doesNotMatch(render(ch), /稍后验证/);
    assert.match(render({ ...ch, id: 'other' }), /稍后验证/);

    ch.allowedUsers = [];
    assert.match(render(ch), /在企微打开机器人私聊/);
    ch.blockedSenders = ['alex'];
    assert.match(render(ch), /核对企微账号/);
    ch.allowedUsers = ['alex'];
    ch.blockedSenders = [];
    assert.match(render(ch), /稍后验证/);

    ch.awaitingFirstReply = false;
    assert.match(render(ch), /首次回复已发送/);
    act('skip', ch.id);
    assert.doesNotMatch(render(ch), /首次回复已发送/);
    ch.allowedUsers = [];
    assert.match(render(ch), /在企微打开机器人私聊/);
    ch.allowedUsers = ['alex'];
    assert.doesNotMatch(render(ch), /首次回复已发送|稍后验证/);
  });

  it('显式 👑 Owner 权限边界、会话 LRU 淘汰、续推指数退避与 [P1-6.3] QuoteRegistry 短词防串标签', () => {
    const uncrownedPersonal = { sessionMode: 'personal', strictAllowlist: true, allowedUsers: ['colleague'], ownerUserId: '' };
    assert.equal(resolveEffectiveOwnerId(uncrownedPersonal), '');
    assert.equal(canUseOwnerPersonalTools(uncrownedPersonal, 'single:colleague', 'colleague'), false);

    const crownedPersonal = { sessionMode: 'personal', strictAllowlist: true, allowedUsers: ['alex', 'colleague'], ownerUserId: 'alex' };
    assert.equal(resolveEffectiveOwnerId(crownedPersonal), 'alex');
    assert.equal(canUseOwnerPersonalTools(crownedPersonal, 'single:alex', 'alex'), true);
    assert.equal(canUseOwnerPersonalTools(crownedPersonal, 'group:wr_1', 'alex'), false);
    assert.equal(canUseOwnerPersonalTools(crownedPersonal, 'single:colleague', 'colleague'), false);
    assert.equal(canUseOwnerPersonalTools({ ...crownedPersonal, sessionMode: 'shared' }, 'single:alex', 'alex'), false);

    assert.equal(computeFollowUpPollDelayMs(1, { baseIntervalMs: 2500 }), 2500);
    assert.equal(computeFollowUpPollDelayMs(8, { baseIntervalMs: 2500 }), 5000);
    assert.equal(computeFollowUpPollDelayMs(15, { baseIntervalMs: 2500 }), 15_000);
    assert.equal(computeFollowUpPollDelayMs(25, { baseIntervalMs: 2500 }), 60_000);
    assert.equal(computeFollowUpPollDelayMs(25, { isLiveOwnerSync: true, baseIntervalMs: 2500 }), 15_000);
    assert.equal(computeFollowUpPollDelayMs(25, { hasPendingDraft: true, baseIntervalMs: 2500 }), 2500);

    const baseNow = 1_800_000_000_000;
    const slots = new Map([
      [STATELESS_SLOT, { sessionId: 's_once', watchUntil: 0, updatedAt: new Date(baseNow - 90 * 86_400_000).toISOString() }],
      ['single:stale', { sessionId: 's_stale', watchUntil: 0, updatedAt: new Date(baseNow - 35 * 86_400_000).toISOString() }],
      ['single:protected', { sessionId: 's_prot', watchUntil: 0, updatedAt: new Date(baseNow - 40 * 86_400_000).toISOString() }],
      ['single:watching', { sessionId: 's_watch', watchUntil: baseNow + 60_000, updatedAt: new Date(baseNow - 10_000).toISOString() }],
      ['single:u1', { sessionId: 's_1', watchUntil: 0, updatedAt: new Date(baseNow - 50_000).toISOString() }],
      ['single:u2', { sessionId: 's_2', watchUntil: 0, updatedAt: new Date(baseNow - 40_000).toISOString() }],
      ['single:u3', { sessionId: 's_3', watchUntil: 0, updatedAt: new Date(baseNow - 10_000).toISOString() }],
    ]);
    const dropped = pruneSessionSlotsMap(slots, {
      nowTs: baseNow,
      maxSlots: 3,
      idleTtlMs: 30 * 86_400_000,
      protectedSlots: new Set(['single:protected']),
    });
    assert.equal(dropped, 3);
    assert.ok(slots.has(STATELESS_SLOT));
    assert.ok(!slots.has('single:stale'));
    assert.ok(slots.has('single:protected'));
    assert.ok(slots.has('single:watching') && slots.has('single:u3') && !slots.has('single:u1') && !slots.has('single:u2'));

    // [P1-6.3] QuoteRegistry 短文本精确匹配，严禁子串误命中污染 taskTag
    const qr = new QuoteRegistry();
    qr.recordOutbound({ text: '收到', chatTarget: 'group:wr_team', taskTag: 'PR-101' });
    qr.recordOutbound({
      text: '告警详情：payment-gateway 连接池利用率已超过 92%，请尽快确认扩容方案',
      chatTarget: 'group:wr_team',
      taskTag: 'ALERT-889',
    });

    const unrelatedQuote = qr.matchInboundQuote({
      quote: { msgtype: 'text', text: { content: '今天收到线上反馈，客服那边需要导出上月账单' } },
    }, 'group:wr_team');
    assert.equal(unrelatedQuote.taskTag, '', '含“收到”二字的无关长引用绝不能误绑短消息的 PR-101 标签');

    const exactShortQuote = qr.matchInboundQuote({
      quote: { msgtype: 'text', text: { content: '收到' } },
    }, 'group:wr_team');
    assert.equal(exactShortQuote.taskTag, 'PR-101', '精确引用短消息本身时仍可正常匹配');

    const truncatedLongQuote = qr.matchInboundQuote({
      quote: { msgtype: 'text', text: { content: '告警详情：payment-gateway 连接池利用率已超过 92%…' } },
    }, 'group:wr_team');
    assert.equal(truncatedLongQuote.taskTag, 'ALERT-889', '>=14 字符的企微截断长引用保持模糊指纹匹配');
  });

  it('端到端并发与协议时序：[P1-3] 大文件下载锁前秒回执、[P1-4] /new 与切模式防旧任务会话覆盖、[P2-1.2] 多通道并发异步续推', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_760_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const rawKey = crypto.randomBytes(32);
    const aeskey = rawKey.toString('base64').replace(/=+$/, '');
    const encPng = encryptWeComMedia(
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('SLOW_IMG')]),
      aeskey,
    );
    const slowMediaUrl = makeEndpoint('https', 'cdn.wecom.local', '/slow-media/big.png');
    let releaseMediaFetch = null;
    const slowMediaFetch = async (url) => {
      if (url === slowMediaUrl) {
        await new Promise((resolve) => { releaseMediaFetch = resolve; });
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => '' },
        arrayBuffer: async () => encPng.buffer.slice(encPng.byteOffset, encPng.byteOffset + encPng.byteLength),
      };
    };

    const sessionsDb = new Map([
      ['sess_home_a', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready A' }] }],
      ['sess_home_b', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready B' }] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;
    const reqSessionMap = new Map();
    let holdWaitSession = '';
    let releaseHeldWait = null;
    let holdReadSession = '';
    let releaseHeldRead = null;

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            bots: [
              { id: 'b1', name: 'Coordinator', path: path.join(sandbox.tmpHome, 'coord') },
              { id: 'b2', name: 'OpsGuard', path: path.join(sandbox.tmpHome, 'ops') },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const bot = args[3];
        const homeId = bot === 'OpsGuard' ? 'sess_home_b' : 'sess_home_a';
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: homeId,
            chats: [{ id: homeId, title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const id = `sess_race_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        if (holdReadSession && bare === holdReadSession) {
          await new Promise((resolve) => { releaseHeldRead = resolve; });
        }
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'not found' };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        if (args.includes('--now')) {
          return { ok: true, code: 0, stdout: JSON.stringify({ requestId: 'req_steer' }), stderr: '' };
        }
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_race_${++reqSeq}`;
        reqSessionMap.set(rid, bare);
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `回复(${bare})：${text.split('\n').pop()}` });
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        const bare = reqSessionMap.get(args[2]) || args[2].replace(/^orca_session_id:/, '');
        if (holdWaitSession && bare === holdWaitSession) {
          return new Promise((resolve) => { releaseHeldWait = resolve; });
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaFetch: slowMediaFetch,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'race-inbox'),
      followUpIntervalMs: 0,
      streamPollMs: 0,
    });
    await svc.start();

    try {
      const chA = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_race_a',
        secret: 'sec_race_a',
        sessionMode: 'personal',
        allowedUsers: 'alex, alice',
      });
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: chA.id, userId: 'alex' });

      const chB = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'OpsGuard',
        botId: 'aib_race_b',
        secret: 'sec_race_b',
        sessionMode: 'shared',
        allowedUsers: 'bob',
      });
      await flushAsync(40);

      const sockA = FakeWebSocket.instances[0];
      const sockB = FakeWebSocket.instances[1];

      // 1) [P1-3] M1 触发慢速大文件下载占住 inboundLock 时，M2 必须在下载完成前立即秒回首帧 stream 保活企微 5s 回调窗口
      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_m1_slow_dl' },
        body: {
          msgid: 'm_race_dl_1',
          chattype: 'single',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'image',
          image: { url: slowMediaUrl, aeskey },
        },
      });
      await flushAsync(20);
      assert.ok(typeof releaseMediaFetch === 'function', 'M1 已进入慢速下载阻塞态');

      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_m2_behind_lock' },
        body: {
          msgid: 'm_race_dl_2',
          chattype: 'single',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'text',
          text: { content: '补充说明一下这张图' },
        },
      });
      await flushAsync(20);

      assert.ok(
        sockA.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_m2_behind_lock' && f.body?.stream?.finish === false),
        '[P1-3] M1 尚在下载大文件未释放锁时，M2 必须在锁外立即发出流式保活回执',
      );
      releaseMediaFetch();
      releaseMediaFetch = null;
      await flushAsync(100);
      assert.ok(
        sockA.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_m2_behind_lock' && f.body?.stream?.finish === true),
        'M1 下载完成后 M2 复用同一 streamId 正常完成最终回复收口',
      );

      // 2) [P1-4a] 在途慢任务执行期间用户发送 /new：必须中止在途任务且递增 slotEpoch，防止旧任务收尾写回旧 sessionId
      holdWaitSession = 'sess_race_1';
      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_alice_inflight' },
        body: {
          msgid: 'm_race_new_1',
          chattype: 'single',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'text',
          text: { content: '长耗时任务' },
        },
      });
      await flushAsync(40);
      assert.ok(typeof releaseHeldWait === 'function', 'Alice 任务已阻塞在 agent wait');

      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_alice_reset' },
        body: {
          msgid: 'm_race_new_2',
          chattype: 'single',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'text',
          text: { content: '/new' },
        },
      });
      await flushAsync(50);

      holdWaitSession = '';
      if (releaseHeldWait) {
        releaseHeldWait({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
        releaseHeldWait = null;
      }
      await flushAsync(50);

      const savedAfterNew = host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + chA.id);
      assert.equal(savedAfterNew['single:alice']?.resetNext, true, '[P1-4] /new 后的 resetNext 状态绝不被迟到返回的旧任务覆盖');
      assert.equal(savedAfterNew['single:alice']?.sessionId, '');

      // 3) [P1-4b] 个人分身模式下本人 Home Chat 任务在途时切换通道为「对外/群助手 (shared)」：
      // 旧任务返回后严禁把 sess_home_a 重新写回 shared 模式的 ch.sessions
      holdWaitSession = 'sess_home_a';
      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_alex_home_inflight' },
        body: {
          msgid: 'm_race_mode_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '切换模式前的本人提问' },
        },
      });
      await flushAsync(40);
      assert.ok(typeof releaseHeldWait === 'function');

      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: chA.id, sessionMode: 'shared' });
      assert.ok(
        sockA.sentFrames.some(
          (f) => f.cmd === 'aibot_respond_msg'
            && f.headers?.req_id === 'cb_alex_home_inflight'
            && f.body?.stream?.finish === true
            && String(f.body?.stream?.content || '').includes('机器人会话模式或权限绑定已变更'),
        ),
        '切换为 shared 降权时立即中止在途 Home Chat 任务并关闭流式气泡',
      );
      holdWaitSession = '';
      if (releaseHeldWait) {
        releaseHeldWait({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
        releaseHeldWait = null;
      }
      await flushAsync(60);

      assert.ok(
        !sockA.sentFrames.some(
          (f) => String(f.body?.stream?.content || f.body?.markdown?.content || '').includes('切换模式前的本人提问'),
        ),
        '降权中止后旧 Home Chat 的回复绝不外发给已降权会话',
      );
      const savedAfterModeSwitch = host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + chA.id) || {};
      assert.equal(
        savedAfterModeSwitch['single:alex']?.sessionId || '',
        '',
        '[P1-4] 切换为 shared 模式后，迟到完成的旧任务不得将 Home Chat 重新绑定进 ch.sessions',
      );

      // 4) [P2-1.2] 多通道并发异步续推：通道 A 的 CLI read 阻塞时，通道 B 的异步子 Worker 结论仍并行无阻塞送达
      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_chA_seed' },
        body: { msgid: 'm_par_a1', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: 'A 首问' } },
      });
      sockB.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_chB_seed' },
        body: { msgid: 'm_par_b1', chattype: 'single', from: { userid: 'bob' }, msgtype: 'text', text: { content: 'B 首问' } },
      });
      await flushAsync(60);

      const chASlotSessId = host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + chA.id)['single:alice'].sessionId.replace(/^orca_session_id:/, '');
      const chBSlotSessId = host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + chB.id)['single:bob'].sessionId.replace(/^orca_session_id:/, '');
      sessionsDb.get(chBSlotSessId).messages.push(
        { id: 'u_sub_b', role: 'user', content: '[Subagent Report] done' },
        { id: 'a_sub_b', role: 'assistant', content: '通道 B 子 Worker 并行回报已送达' },
      );

      holdReadSession = chASlotSessId;
      const pollPromise = svc.pollAsyncFollowUps();
      await flushAsync(50);

      assert.ok(
        sockB.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'bob' && f.body?.markdown?.content === '通道 B 子 Worker 并行回报已送达'),
        '[P2-1.2] 通道 A 慢速 CLI read 阻塞期间，通道 B 异步续推并行完成不被拖慢',
      );

      holdReadSession = '';
      if (releaseHeldRead) releaseHeldRead();
      await pollPromise;
    } finally {
      holdWaitSession = '';
      holdReadSession = '';
      if (releaseMediaFetch) releaseMediaFetch();
      if (releaseHeldWait) releaseHeldWait({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
      if (releaseHeldRead) releaseHeldRead();
      await svc.stop();
    }
  });

  it('端到端资源治理：防抖合并持久化 + stop 刷盘、持久化异常限频日志、housekeep 低频收件箱扫描与会话 LRU 回收、续推退避与快照日志按需剥离', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_750_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    let dedupeWrites = 0;
    let quoteWrites = 0;
    let failStorageKey = '';
    const origStorageSet = host.storage.set.bind(host.storage);
    host.storage.set = async (key, val) => {
      if (String(key).startsWith(STORE_KEYS.DEDUPE_PREFIX)) dedupeWrites += 1;
      if (String(key).startsWith(STORE_KEYS.QUOTES_PREFIX)) quoteWrites += 1;
      if (failStorageKey && key === failStorageKey) {
        throw new Error('ENOSPC: simulated disk full');
      }
      return origStorageSet(key, val);
    };

    const inboxRoot = path.join(sandbox.tmpHome, 'govern-inbox');
    const inboxChDir = path.join(inboxRoot, 'ch_seed');
    fs.mkdirSync(inboxChDir, { recursive: true });

    const sessionsDb = new Map([
      ['sess_home', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Home Ready' }] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;
    let agentReadCount = 0;

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { ok: true, code: 0, stdout: JSON.stringify({ bots: [{ id: 'b1', name: 'Coordinator', path: '/Users/demo/orca/coordinator-hub' }] }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_home',
            workspaceSelector: 'path:/Users/demo/orca/coordinator-hub',
            chats: [{ id: 'sess_home', title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const id = `sess_gov_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        agentReadCount += 1;
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session not found' };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_gov_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `答复(${bare})：${text.split('\n').pop()}` });
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaInboxRoot: inboxRoot,
      followUpIntervalMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 120,
      persistWarnCooldownMs: 60_000,
      inboxPruneIntervalMs: 30 * 60 * 1000,
      maxSessionSlots: 3,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_gov_1',
        secret: 'sec_gov_1',
        sessionMode: 'personal',
        allowedUsers: 'colleague',
      });
      assert.equal(created.ok, true);
      await flushAsync();
      const sock = FakeWebSocket.instances[0];

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_uncrowned_ps' },
        body: { msgid: 'mg_ps_1', chattype: 'single', from: { userid: 'colleague' }, msgtype: 'text', text: { content: '/ps' } },
      });
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_uncrowned_chat' },
        body: { msgid: 'mg_chat_1', chattype: 'single', from: { userid: 'colleague', name: 'Colleague' }, msgtype: 'text', text: { content: '未点皇冠首问' } },
      });
      await flushAsync(40);

      assert.ok(sock.sentFrames.some((f) => f.headers?.req_id === 'cb_uncrowned_ps' && f.body?.stream?.content?.includes('👑')));
      assert.equal(sessionsDb.get('sess_home').messages.length, 1);
      assert.equal(sessionsDb.get('sess_gov_1')?.messages.length, 2);

      await svc.dispatchPanelRpc('wecom-bot.channel.allowUser', { id: created.id, userId: 'u2, u3, u4' });
      const dedupeBeforeBurst = dedupeWrites;
      const quoteBeforeBurst = quoteWrites;
      for (let i = 0; i < 6; i++) {
        sock.emitServerFrame({
          cmd: 'aibot_msg_callback',
          headers: { req_id: `cb_burst_${i}` },
          body: { msgid: `mg_burst_${i}`, chattype: 'single', from: { userid: 'colleague' }, msgtype: 'text', text: { content: '/help' } },
        });
        await svc.handleProactiveNotify({
          channel_id: created.id,
          chat_target: 'single:colleague',
          markdown: `批量通知 #${i}`,
        });
      }
      assert.equal(dedupeWrites, dedupeBeforeBurst);
      assert.equal(quoteWrites, quoteBeforeBurst);
      await flushAsync(180);
      assert.equal(dedupeWrites, dedupeBeforeBurst + 1);
      assert.equal(quoteWrites, quoteBeforeBurst + 1);

      const lightSnap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.deepEqual(lightSnap.logs, []);
      const fullSnap = await svc.dispatchPanelRpc('wecom-bot.snapshot', { includeLogs: true });
      assert.ok(fullSnap.logs.length > 0);
      const logsOnly = await svc.dispatchPanelRpc('wecom-bot.logs', {});
      assert.ok(logsOnly.logs.length > 0);

      failStorageKey = STORE_KEYS.CHANNELS;
      const warnsBefore = svc.logger.recent(50).filter((l) => l.level === 'warn' && l.text.includes('持久化')).length;
      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: created.id, name: 'Coord-1' });
      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: created.id, name: 'Coord-2' });
      const warnsDuringCooldown = svc.logger.recent(50).filter((l) => l.level === 'warn' && l.text.includes('持久化')).length;
      assert.equal(warnsDuringCooldown, warnsBefore + 1);
      clock += 65_000;
      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: created.id, name: 'Coord-3' });
      const warnsAfterCooldown = svc.logger.recent(50).filter((l) => l.level === 'warn' && l.text.includes('持久化')).length;
      assert.equal(warnsAfterCooldown, warnsBefore + 2);
      failStorageKey = '';

      const readsBeforePoll = agentReadCount;
      await svc.pollAsyncFollowUps({ respectBackoff: true });
      const readsAfterFirstPoll = agentReadCount;
      assert.ok(readsAfterFirstPoll > readsBeforePoll);
      clock += 500;
      await svc.pollAsyncFollowUps({ respectBackoff: true });
      assert.equal(agentReadCount, readsAfterFirstPoll);

      const staleFile1 = path.join(inboxChDir, 'old1.bin');
      fs.writeFileSync(staleFile1, 'stale');
      const eightDaysAgoSec = (clock - 8 * 86_400_000) / 1000;
      fs.utimesSync(staleFile1, eightDaysAgoSec, eightDaysAgoSec);
      await svc.housekeep();
      assert.equal(fs.existsSync(staleFile1), false);

      const staleFile2 = path.join(inboxChDir, 'old2.bin');
      fs.writeFileSync(staleFile2, 'stale2');
      fs.utimesSync(staleFile2, eightDaysAgoSec, eightDaysAgoSec);
      clock += 5000;
      await svc.housekeep();
      assert.equal(fs.existsSync(staleFile2), true);

      clock += 31 * 60 * 1000;
      await svc.housekeep();
      assert.equal(fs.existsSync(staleFile2), false);

      clock += 2 * 60 * 60 * 1000;
      for (const uid of ['u2', 'u3', 'u4']) {
        clock += 1000;
        sock.emitServerFrame({
          cmd: 'aibot_msg_callback',
          headers: { req_id: `cb_cap_${uid}` },
          body: { msgid: `mg_cap_${uid}`, chattype: 'single', from: { userid: uid }, msgtype: 'text', text: { content: `你好 ${uid}` } },
        });
        await flushAsync(40);
      }
      clock += 2 * 60 * 60 * 1000;
      await svc.housekeep();
      const afterCapSnap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(afterCapSnap.channels[0].sessionCount, 3);
      const savedSlotsObj = host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + created.id);
      assert.equal(Object.keys(savedSlotsObj).length, 3);
      assert.ok(!('single:colleague' in savedSlotsObj) && ('single:u4' in savedSlotsObj));

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_before_stop' },
        body: { msgid: 'mg_stop_flush_1', chattype: 'single', from: { userid: 'u4' }, msgtype: 'text', text: { content: '/help' } },
      });
      await flushAsync(10);
      const writesBeforeStop = dedupeWrites;
      await svc.stop();
      assert.equal(dedupeWrites, writesBeforeStop + 1);
    } finally {
      await svc.stop();
    }
  });

  it('热重载封口与在途恢复、后端 queryFocus 工作区签名去重、繁忙队列卡片点击排队提示及换绑 botName 解绑旧槽位', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_770_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: 'main' },
    });

    const sessionsDb = new Map([
      ['sess_home_reload', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready' }] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;
    let botListCalls = 0;
    let steerNowCalls = 0;
    let holdWait = false;
    let releaseWait = null;

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        botListCalls += 1;
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            bots: [
              { id: 'b1', name: 'Coordinator', path: path.join(sandbox.tmpHome, 'coord-r') },
              { id: 'b2', name: 'OpsGuard', path: path.join(sandbox.tmpHome, 'ops-r') },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ homeChatId: 'sess_home_reload', chats: [{ id: 'sess_home_reload', title: 'Home Chat', isHome: true }] }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const id = `sess_rl_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare) || { state: 'done', messages: [] };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        if (args.includes('--now')) {
          steerNowCalls += 1;
          return { ok: true, code: 0, stdout: JSON.stringify({ requestId: 'req_steer' }), stderr: '' };
        }
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_rl_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `回复(${bare})` });
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        if (holdWait) {
          return new Promise((resolve) => { releaseWait = resolve; });
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    const svc1 = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'reload-inbox'),
      followUpIntervalMs: 0,
      streamPollMs: 0,
      botCacheTtlMs: 10_000,
    });
    await svc1.start();

    const ch = await svc1.dispatchPanelRpc('wecom-bot.channel.create', {
      botName: 'Coordinator',
      botId: 'aib_reload_1',
      secret: 'sec_reload_1',
      sessionMode: 'shared',
      allowedUsers: 'alice',
    });
    await flushAsync(30);
    const sock1 = FakeWebSocket.instances[0];

    // 1) 后端 queryFocus (displayName, branch) 签名去重：面板不传 workspace hint 且跨过 10s TTL 时不再重复跑 orca bot list
    await svc1.dispatchPanelRpc('wecom-bot.focus', {});
    const callsAfterFirstFocus = botListCalls;
    clock += 60_000;
    await svc1.dispatchPanelRpc('wecom-bot.focus', {});
    await svc1.dispatchPanelRpc('wecom-bot.focus', {});
    assert.equal(botListCalls, callsAfterFirstFocus, '工作区未切换时跨过 TTL 也不重复拉起 orca bot list');

    host.setWorkspace({ displayName: 'opsguard-repo', branch: 'dev' });
    await svc1.dispatchPanelRpc('wecom-bot.focus', {});
    assert.equal(botListCalls, callsAfterFirstFocus + 1, '工作区切换后立即刷新 orca bot list');

    // 2) 换绑 botName 时必须清空旧 Bot 绑定的 ch.sessions 槽位
    sock1.emitServerFrame({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'cb_seed_slot' },
      body: { msgid: 'm_rl_seed', chattype: 'single', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '首问' } },
    });
    await flushAsync(40);
    assert.ok(Boolean(host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + ch.id)?.['single:alice']?.sessionId));

    await svc1.dispatchPanelRpc('wecom-bot.channel.update', { id: ch.id, botName: 'OpsGuard' });
    const slotsAfterBotSwitch = host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + ch.id) || {};
    assert.deepEqual(slotsAfterBotSwitch, {}, '换绑 botName 后旧 Bot 的会话槽位已解绑清空');

    // 3) 繁忙队列（ahead > 0）点击交互卡片按钮时：按钮原位标注 (排1) 且补发排队回执
    const sentCardRes = await svc1.handleProactiveNotify({
      channel_id: ch.id,
      chat_target: 'single:alice',
      card: {
        card_type: 'button_interaction',
        task_id: 'ctask_busy_1',
        main_title: { title: '发布审批' },
        button_list: [{ text: '批准上线', key: 'approve_prod' }],
      },
    });
    assert.equal(sentCardRes.ok, true);

    holdWait = true;
    sock1.emitServerFrame({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'cb_busy_inflight' },
      body: { msgid: 'm_rl_busy_1', chattype: 'single', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '慢任务占位' } },
    });
    await flushAsync(40);
    assert.ok(typeof releaseWait === 'function', '前序慢任务正在运行中');

    sock1.emitServerFrame({
      cmd: 'aibot_event_callback',
      headers: { req_id: 'cb_card_queued' },
      body: {
        msgid: 'ev_card_busy_1',
        chattype: 'single',
        from: { userid: 'alice', name: 'Alice' },
        event: {
          eventtype: 'template_card_event',
          template_card_event: { event_key: 'approve_prod', task_id: 'ctask_busy_1' },
        },
      },
    });
    await flushAsync(40);

    const cardUpdateFrame = sock1.sentFrames.find(
      (f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'cb_card_queued',
    );
    assert.ok(cardUpdateFrame, '已发送原位更新卡片帧');
    assert.equal(
      cardUpdateFrame.body?.template_card?.button_list?.[0]?.text,
      '✓ 批准上线 (排1)',
      '队列繁忙时按钮原位附带排队序号提示',
    );
    assert.ok(
      sock1.sentFrames.some(
        (f) => f.cmd === 'aibot_send_msg'
          && String(f.body?.markdown?.content || '').includes('当前排队等待中（前面还有 1 条）'),
      ),
      '队列繁忙时主动推送卡片排队回执',
    );

    // 4) stop() 热重载封口：在途任务被 plugin_stop 中止（不发 --now /stop 指令），且持久化队列保留 running+pending，
    // 迟到的 wait resolve 绝不覆盖 storage，新实例启动后正常触发“上一条执行中的任务已中断”提醒并继续跑完 pending 任务
    const stopPromise = svc1.stop();
    assert.ok(stopPromise && typeof stopPromise.then === 'function');
    await stopPromise;

    assert.equal(steerNowCalls, 0, '插件停用/热重载绝不能向用户会话误发 /stop 系统指令');
    if (releaseWait) {
      releaseWait({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
      releaseWait = null;
    }
    holdWait = false;
    await flushAsync(50);

    const persistedQueueAfterStop = host._state.storageMap.get(STORE_KEYS.QUEUE_PREFIX + ch.id) || [];
    assert.equal(
      persistedQueueAfterStop.some((t) => t.status === 'running'),
      true,
      'stop() 封口后旧实例晚到回调不得抹除持久化的 running 记录',
    );
    assert.equal(
      persistedQueueAfterStop.some((t) => t.status === 'pending'),
      true,
      '排队中的卡片回调任务完整保留在持久化队列中',
    );

    // 验证 activate / deactivate 返回可等待 Promise
    const bareHost = createFakeOrcaHost();
    await activate(bareHost);
    const deactPromise = deactivate();
    assert.ok(deactPromise && typeof deactPromise.then === 'function', 'deactivate() 必须返回可等待的 Promise');
    await deactPromise;

    // 启动新实例 svc2：验证被中断会话收到重载提醒且排队任务自动恢复执行
    const svc2 = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'reload-inbox'),
      followUpIntervalMs: 0,
      streamPollMs: 0,
    });
    await svc2.start();
    try {
      await flushAsync(80);
      const sock2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      assert.ok(
        sock2.sentFrames.some(
          (f) => f.cmd === 'aibot_send_msg'
            && String(f.body?.markdown?.content || '').includes('上一条执行中的任务已中断'),
        ),
        '新实例重连后准确推送被中断任务的恢复提醒',
      );
      assert.ok(
        sock2.sentFrames.some(
          (f) => f.cmd === 'aibot_send_msg'
            && String(f.body?.markdown?.content || '').includes('回复(sess_rl_'),
        ),
        '新实例重连后自动恢复并执行持久化队列中的 pending 卡片任务',
      );

      // 5) 运行期单删通道 removeChannel：立即中止该通道在途任务（不误发 /stop）、彻底清除 inbox/outbox 子目录，
      // 且迟到的任务回调绝不会把已删除通道的孤儿键（wecomBot.queue.<id> / sessions.<id>）写回 storage
      const reloadInboxRoot = path.join(sandbox.tmpHome, 'reload-inbox');
      const reloadOutboxRoot = path.join(sandbox.tmpHome, 'outbox');
      const chInboxSlotDir = path.join(reloadInboxRoot, ch.id, 'dm_testslot');
      const chOutboxDir = path.join(reloadOutboxRoot, ch.id);
      fs.mkdirSync(chInboxSlotDir, { recursive: true });
      fs.mkdirSync(chOutboxDir, { recursive: true });
      fs.writeFileSync(path.join(chInboxSlotDir, 'decrypted.pdf'), 'SECRET_PDF');
      fs.writeFileSync(path.join(chOutboxDir, 'export.csv'), 'A,B');

      const steersBeforeRemove = steerNowCalls;
      holdWait = true;
      sock2.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_remove_inflight' },
        body: { msgid: 'm_rl_remove_1', chattype: 'single', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '删除前在途提问' } },
      });
      await flushAsync(40);
      assert.ok(typeof releaseWait === 'function', '删除通道前任务正处于在途等待态');

      const rmRes = await svc2.dispatchPanelRpc('wecom-bot.channel.remove', { id: ch.id });
      assert.equal(rmRes.ok, true);
      assert.equal(steerNowCalls, steersBeforeRemove, 'removeChannel 中止在途任务不向会话误发 /stop 指令');
      assert.equal(fs.existsSync(path.join(reloadInboxRoot, ch.id)), false, 'removeChannel 立即销毁该通道解密收件箱目录');
      assert.equal(fs.existsSync(chOutboxDir), false, 'removeChannel 立即销毁该通道发件箱目录');

      if (releaseWait) {
        releaseWait({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
        releaseWait = null;
      }
      holdWait = false;
      await flushAsync(60);

      for (const prefix of [
        STORE_KEYS.QUEUE_PREFIX,
        STORE_KEYS.SESSIONS_PREFIX,
        STORE_KEYS.DEDUPE_PREFIX,
        STORE_KEYS.QUOTES_PREFIX,
        STORE_KEYS.LAST_TARGET_PREFIX,
        STORE_KEYS.RECENT_TARGETS_PREFIX,
      ]) {
        assert.equal(
          host._state.storageMap.has(prefix + ch.id),
          false,
          `removeChannel 后晚到回调不得将孤儿键 ${prefix + ch.id} 重新写回 storage`,
        );
      }
    } finally {
      holdWait = false;
      if (releaseWait) {
        releaseWait({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
        releaseWait = null;
      }
      await svc2.stop();
    }
  });

  it('InboundCoalescer 并发状态机：重连/停机排空保底、在途下载 /stop 与移出白名单取消、回执演进、群聊异人防阻塞、卡片保序与配置热更新', async () => {
    // 1) InboundCoalescer 纯单测：群聊成员 B 慢速在途下载绝不冻结成员 A 已缓冲的文本，且异人 /stop 不误撤他人下载
    const flushedBatches = [];
    const closedStreams = [];
    const coalescer = new InboundCoalescer({
      getDelays: () => ({ textMs: 400, mediaMs: 600, pairSettleMs: 80 }),
      onFlush: async (target, merged) => { flushedBatches.push({ target, merged }); },
      onCloseStream: async (reqId, content, sid) => { closedStreams.push({ reqId, content, sid }); },
    });

    await coalescer.push('group:dev_room', {
      msgType: 'text',
      rawText: '成员 A 的独立问题',
      msgId: 'm_a1',
      callbackReqId: 'cb_a1',
      streamId: 'st_a1',
      receiptSent: true,
      senderId: 'alice',
      senderName: 'Alice',
    });
    assert.equal(coalescer.pendingCount, 1);

    // 成员 B 开始慢传大附件：成员 A 的批次应被立即异步冲刷，而不是被冻结等待成员 B
    const bobTicket = coalescer.beginInFlight({
      chatTarget: 'group:dev_room',
      senderId: 'bob',
      callbackReqId: 'cb_b_slow',
      preStreamPromise: Promise.resolve('st_b_slow'),
    });
    await flushAsync(20);
    assert.equal(flushedBatches.length, 1, '群聊成员 B 上传大附件时必须立即冲刷前序成员 A 的缓冲消息');
    assert.equal(flushedBatches[0].merged.text, '成员 A 的独立问题');

    // 成员 A 发送 /stop 不能中止成员 B 的在途下载
    const deniedCancel = await coalescer.cancelByTarget('group:dev_room', {
      senderId: 'alice',
      isOwner: false,
    });
    assert.equal(deniedCancel.cancelledCount, 0);
    assert.equal(deniedCancel.deniedOtherSender, true);
    assert.equal(bobTicket.signal.aborted, false);

    // 成员 B 自己取消（或创建者越权取消）立即触发 AbortSignal 并关闭预开流式气泡
    const okCancel = await coalescer.cancelByTarget('group:dev_room', {
      senderId: 'bob',
      isOwner: false,
      cancelHint: '⏹️ 已取消下载',
    });
    assert.equal(okCancel.cancelledInFlightCount, 1);
    assert.equal(bobTicket.signal.aborted, true);
    assert.ok(closedStreams.some((c) => c.reqId === 'cb_b_slow' && c.sid === 'st_b_slow' && c.content === '⏹️ 已取消下载'));
    coalescer.endInFlight(bobTicket);

    // 2) WeComBotService 端到端验证：#1 重连/停机排空、#2 在途下载取消 & 白名单移除、#3 ahead=0 回执演进、#5 卡片保序、#6 切模式覆盖、#8 热更新
    const host = createFakeOrcaHost({
      initialSettings: {
        concurrency: 1,
        requestTimeoutSec: 60,
        notifyPort: 0,
      },
    });
    const inboxDir = path.join(sandbox.tmpHome, 'coalescer-inbox');
    const aesRaw = crypto.randomBytes(32);
    const aeskey = aesRaw.toString('base64').replace(/=+$/, '');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const encPng = encryptWeComMedia(pngBytes, aeskey);
    const cdnHost = ['wwcdn', 'weixin', 'qq', 'com'].join('.');
    const mediaUrl = makeEndpoint('https', cdnHost, '/media/round5.png');

    let holdDownload = false;
    const observedFetchSignals = [];
    const mediaFetch = async (_u, opts = {}) => {
      observedFetchSignals.push(opts.signal);
      if (holdDownload) {
        await new Promise((_, reject) => {
          const onAbort = () => {
            const e = new Error('aborted by test');
            e.name = 'AbortError';
            reject(e);
          };
          if (opts.signal?.aborted) onAbort();
          else opts.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/octet-stream']]),
        arrayBuffer: async () => encPng.buffer.slice(encPng.byteOffset, encPng.byteOffset + encPng.byteLength),
      };
    };

    let holdAgentWait = false;
    const waitResolvers = [];
    const dispatchedPrompts = [];
    const sessionsDb = new Map([['sess_home_r5', { messages: [] }]]);
    let sessSeq = 0;

    const makeCli = () => async (args, opts = {}) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ bots: [{ id: 'b_r5', name: 'OpsGuard', path: sandbox.tmpHome }] }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_home_r5',
            chats: [{ id: 'sess_home_r5', title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const sid = `sess_r5_${++sessSeq}`;
        sessionsDb.set(sid, { messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: sid }), stderr: '' };
      }
      if (args[0] === 'chat' && args[1] === 'rename') {
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const sid = String(args[2] || 'sess_home_r5').replace(/^orca_session_id:/, '');
        const rec = sessionsDb.get(sid) || { messages: [] };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: 'done', messages: rec.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const sid = String(args[2] || 'sess_home_r5').replace(/^orca_session_id:/, '');
        const prompt = args[3] || '';
        if (!args.includes('--now')) {
          dispatchedPrompts.push({ sid, prompt });
          const rec = sessionsDb.get(sid) || { messages: [] };
          rec.messages.push({ id: `u_${dispatchedPrompts.length}`, role: 'user', content: prompt });
          rec.messages.push({ id: `a_${dispatchedPrompts.length}`, role: 'assistant', content: `已处理#${dispatchedPrompts.length}` });
          sessionsDb.set(sid, rec);
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: `rq_${dispatchedPrompts.length}` }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        if (holdAgentWait) {
          return new Promise((resolve) => {
            const done = () => resolve({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
            waitResolvers.push(done);
            opts.signal?.addEventListener?.('abort', done, { once: true });
          });
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    let ephemPortSeq = 19400;
    const createdNotifyServers = [];
    const fakeStartNotifyServer = async ({ port = 0 } = {}) => {
      const boundPort = Number(port) > 0 ? Number(port) : (++ephemPortSeq);
      const srv = {
        port: boundPort,
        token: `tok_${boundPort}`,
        endpoint: makeEndpoint('http', `127.0.0.1:${boundPort}`),
        closed: false,
        async close() { this.closed = true; },
      };
      createdNotifyServers.push(srv);
      return srv;
    };

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      runCli: makeCli(),
      startNotifyServer: fakeStartNotifyServer,
      mediaFetch,
      mediaInboxRoot: inboxDir,
      followUpIntervalMs: 0,
      persistDebounceMs: 15,
      inboundTextCoalesceMs: 450,
      inboundMediaCoalesceMs: 450,
      inboundPairSettleMs: 60,
    });

    let svcRestart = null;
    try {
      await svc.start();
      const created = await svc.createChannel({
        name: 'OpsGuard',
        botName: 'OpsGuard',
        botId: 'aib_round5',
        secret: 'sec_round5',
        sessionMode: 'personal',
        ownerUserId: 'alex',
        allowedUsers: ['alex', 'bob'],
      });
      assert.equal(created.ok, true);
      await flushAsync(40);
      const cliCheckRes = await svc.verifyGlobalCli();
      assert.equal(cliCheckRes.ok, true, 'verifyGlobalCli 全局校验本机 CLI 与已绑定 Bot');
      assert.equal(cliCheckRes.checkedChannels, 1);
      let sock = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

      // [#3] 单张图片在 ahead === 0 时，合并窗口结束后必须从「正在下载解密…」推进到「已收到，正在处理…」再返回最终答复
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_img_ahead0' },
        body: {
          msgid: 'm_img_ahead0',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'image',
          image: { url: mediaUrl, aeskey },
        },
      });
      await flushAsync(560);
      const imgStreamFrames = sock.sentFrames
        .filter((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_img_ahead0')
        .map((f) => ({ finish: f.body?.stream?.finish, content: String(f.body?.stream?.content || '') }));
      assert.ok(imgStreamFrames.some((f) => !f.finish && f.content.includes('正在下载解密')), '首帧发出下载解密回执');
      assert.ok(imgStreamFrames.some((f) => !f.finish && f.content.includes('已收到，正在处理')), 'ahead===0 入队时必须把气泡刷新为正式处理回执');
      assert.ok(imgStreamFrames.some((f) => f.finish && f.content.includes('已处理#1')), '末帧正常完结答复');

      // [#2a] 大文件下载期间（inboundInFlight > 0）发送 /stop：立即触发下载 AbortSignal，且不落盘残留文件
      const filesBeforeAbort = fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir, { recursive: true }).length : 0;
      holdDownload = true;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_big_dl' },
        body: {
          msgid: 'm_big_dl',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'file',
          file: { url: mediaUrl, aeskey, filename: 'huge-20mb.bin' },
        },
      });
      await flushAsync(30);
      const dlSignal = observedFetchSignals[observedFetchSignals.length - 1];
      assert.equal(dlSignal.aborted, false);

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_stop_dl' },
        body: {
          msgid: 'm_stop_dl',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '/stop' },
        },
      });
      await flushAsync(40);
      holdDownload = false;
      assert.equal(dlSignal.aborted, true, '/stop 必须立即中止在途大附件下载的 AbortSignal');
      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_stop_dl' && String(f.body?.markdown?.content || f.body?.stream?.content || '').includes('已中止当前会话的 1 条排队消息')),
        '/stop 必须识别并计入在途下载项而非误报无任务',
      );
      const filesAfterAbort = fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir, { recursive: true }).length : 0;
      assert.equal(filesAfterAbort, filesBeforeAbort, '被取消的下载绝不向收件箱写入孤儿文件');

      // [#2b] 移出白名单（revokeChannelUser）：立即中止被移除成员的在途下载、排队任务与会话槽位
      const chObj = svc.channels.get(created.id);
      chObj.sessions.set('single:bob', {
        sessionId: 'sess_bob_old',
        resetNext: false,
        watchUntil: Date.now() + 60_000,
        replyTarget: 'single:bob',
        watermarkSigs: [],
        updatedAt: new Date().toISOString(),
      });
      holdDownload = true;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_dl' },
        body: {
          msgid: 'm_bob_dl',
          chattype: 'single',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'file',
          file: { url: mediaUrl, aeskey, filename: 'bob-secret.zip' },
        },
      });
      await flushAsync(30);
      const bobDlSignal = observedFetchSignals[observedFetchSignals.length - 1];
      await svc.revokeChannelUser(created.id, 'bob');
      holdDownload = false;
      await flushAsync(30);
      assert.equal(bobDlSignal.aborted, true, 'revokeChannelUser 必须立即中止被移除用户的在途下载');
      assert.equal(chObj.sessions.has('single:bob'), false, 'revokeChannelUser 必须同步清理被移除用户的会话槽位');
      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_bob_dl' && String(f.body?.stream?.content || '').includes('访问授权已被移除')),
        '被移除用户的预开流式气泡应收到授权移除收口提示',
      );

      // [#5] template_card_event 卡片点击到达时，必须先冲刷同会话 coalesce 缓冲以保证用户动作顺序
      const countBeforeCard = dispatchedPrompts.length;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_pre_card_txt' },
        body: {
          msgid: 'm_pre_card_txt',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '补充筛选口径：仅看华东区' },
        },
      });
      await flushAsync(25);
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'cb_card_evt_1' },
        body: {
          msgid: 'm_card_evt_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          event: {
            eventtype: 'template_card_event',
            template_card_event: { event_key: 'approve_plan', task_id: 'tk_r5_card' },
          },
        },
      });
      await flushAsync(80);
      assert.equal(dispatchedPrompts.length, countBeforeCard + 2);
      assert.ok(dispatchedPrompts[countBeforeCard].prompt.includes('仅看华东区'), '先发的缓冲文本必须排在卡片点击前面执行');
      assert.ok(dispatchedPrompts[countBeforeCard + 1].prompt.includes('approve_plan'), '卡片点击紧随缓冲文本之后执行');

      // [#1a] 面板刷新 / reloadGateway 重连期间：缓冲窗口内已回执的消息必须排空进持久化队列并在重连后主动推送，绝不蒸发
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_reconnect_buf' },
        body: {
          msgid: 'm_reconnect_buf',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '重连窗口内不能丢的指令' },
        },
      });
      await flushAsync(25);
      assert.equal(chObj.coalescer.pendingCount, 1);
      await svc.dispatchPanelRpc('wecom-bot.runtime.reloadGateway');
      await flushAsync(80);
      sock = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      assert.ok(
        dispatchedPrompts.some((d) => d.prompt.includes('重连窗口内不能丢的指令')),
        'reloadGateway 重连期间缓冲消息必须保底入队并在重连上线后自动执行',
      );
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && String(f.body?.markdown?.content || '').includes('已处理#')),
        '重连前降级入队的缓冲消息在新连接上通过主动推送完成送达',
      );

      // [#6] updateChannel 切换 sessionMode 时，处于合并缓冲窗口内的会话也必须纳入取消范围
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_mode_switch_buf' },
        body: {
          msgid: 'm_mode_switch_buf',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '切模式前的缓冲消息' },
        },
      });
      await flushAsync(25);
      assert.equal(chObj.coalescer.pendingCount, 1);
      await svc.updateChannel({ id: created.id, sessionMode: 'shared' });
      assert.equal(chObj.coalescer.pendingCount, 0, '切换会话模式必须清理合并缓冲区中的旧权限消息');
      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_mode_switch_buf' && f.body?.stream?.finish === true && String(f.body?.stream?.content || '').includes('权限绑定已变更')),
        '切换会话模式时缓冲消息流式气泡收到变更收口通知',
      );

      // [#8] reloadRuntimeSettings 热更新：notifyPort 重绑并刷新 runtime.json、gatewayUrl 同步到网关客户端、concurrency 扩容立即唤醒等待队列
      const prevNotifySrv = svc.notifyServer;
      const nextNotifyPort = 19455;
      holdAgentWait = true;
      chObj.queue.enqueue({ text: '并发排队任务1', chatTarget: 'single:alex', chatKind: 'single', senderId: 'alex' });
      chObj.queue.enqueue({ text: '并发排队任务2', chatTarget: 'group:g_conc', chatKind: 'group', senderId: 'alex' });
      svc.pumpQueue(chObj).catch(() => {});
      await flushAsync(30);
      assert.equal(chObj.queue.activeCount, 1, '并发=1 时仅启动 1 个任务');
      assert.equal(chObj.queue.pendingCount, 1);

      const mirrorHost = ['wecom-gw-mirror', 'internal', 'invalid'].join('.');
      const customGw = makeEndpoint('wss', mirrorHost, '/aibot');
      host._state.settingsMap.set('concurrency', 3);
      host._state.settingsMap.set('notifyPort', nextNotifyPort);
      host._state.settingsMap.set('gatewayUrl', customGw);
      await svc.reloadRuntimeSettings('单测热更新');
      await flushAsync(50);

      assert.equal(chObj.gateway.gatewayUrl, customGw, 'reloadRuntimeSettings 必须将新 gatewayUrl 同步给活跃网关');
      assert.equal(chObj.queue.activeCount, 2, 'concurrency 调大后必须立即唤醒等待中的队列任务');
      assert.equal(svc.notifyServer.port, nextNotifyPort, 'notifyPort 变更后必须重绑本地回环通知端口');
      assert.equal(prevNotifySrv.closed, true, '重绑成功后必须关闭旧回环通知服务实例');
      const rtDesc = JSON.parse(fs.readFileSync(runtimeDescriptorPath(), 'utf8'));
      assert.ok(rtDesc?.endpoint?.includes(`:${nextNotifyPort}`), 'runtime.json 必须同步写入重绑后的新端口');
      assert.equal(rtDesc?.token, `tok_${nextNotifyPort}`);

      holdAgentWait = false;
      while (waitResolvers.length > 0) waitResolvers.shift()();
      await flushAsync(60);
      sock = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

      // [主动通知边界] shared 模式下：禁止推送给未放行的单聊用户，且外发文件受 allowedRoots 约束（Bot 工作区内文件正常发送）
      const unauthDmRes = await svc.handleProactiveNotify({
        bot_name: 'OpsGuard',
        chat_target: 'single:stranger_attacker',
        markdown: '试图外发给未授权账号',
      });
      assert.equal(unauthDmRes.ok, false);
      assert.equal(unauthDmRes.status, 403, 'strictAllowlist 开启时禁止向白名单外单聊账号主动推送');

      const outsideTmpFile = path.join(path.dirname(sandbox.tmpHome), `outside-secret-${process.pid}-${Date.now()}.txt`);
      const insideBotFile = path.join(sandbox.tmpHome, 'daily-report.txt');
      fs.writeFileSync(outsideTmpFile, 'OUTSIDE_WORKSPACE_DATA');
      fs.writeFileSync(insideBotFile, 'INSIDE_BOT_REPORT_OK');
      try {
        const outsideNotify = await svc.handleProactiveNotify({
          bot_name: 'OpsGuard',
          chat_target: 'single:alex',
          file_path: outsideTmpFile,
        });
        assert.equal(outsideNotify.ok, false);
        assert.equal(outsideNotify.status, 403, 'shared 模式主动通知必须拦截 Bot 工作区与 outbox 之外的文件');

        const insideNotify = await svc.handleProactiveNotify({
          bot_name: 'OpsGuard',
          chat_target: 'single:alex',
          file_path: insideBotFile,
        });
        assert.equal(insideNotify.ok, true, 'Bot 自身工作区内生成的报告文件在主动通知中正常发送');
      } finally {
        try { fs.unlinkSync(outsideTmpFile); } catch { /* ignore */ }
      }

      // [#1b] stop() 热重载停机排空：缓冲期内的消息随 stop() 同步转入 queue 并 flushPendingPersists 落盘，新实例启动后自动恢复执行
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_stop_persist_buf' },
        body: {
          msgid: 'm_stop_persist_buf',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '热重载前缓冲窗口内的保底消息' },
        },
      });
      await flushAsync(25);
      assert.equal(chObj.coalescer.pendingCount, 1);
      await svc.stop();

      const persistedQueue = host._state.storageMap.get(STORE_KEYS.QUEUE_PREFIX + created.id);
      assert.ok(
        Array.isArray(persistedQueue) && persistedQueue.some((t) => String(t.text || '').includes('热重载前缓冲窗口内的保底消息')),
        'stop() 停机前必须将合并缓冲区消息排入持久化队列落盘',
      );

      svcRestart = new WeComBotService({
        orca: host,
        WebSocketImpl: FakeWebSocket,
        runCli: makeCli(),
        startNotifyServer: fakeStartNotifyServer,
        mediaFetch,
        mediaInboxRoot: inboxDir,
        followUpIntervalMs: 0,
      });
      await svcRestart.start();
      await flushAsync(80);
      assert.ok(
        dispatchedPrompts.some((d) => d.prompt.includes('热重载前缓冲窗口内的保底消息')),
        '新实例重启后自动从持久化队列恢复并执行停机前处于合并缓冲区的消息',
      );
    } finally {
      holdDownload = false;
      holdAgentWait = false;
      while (waitResolvers.length > 0) waitResolvers.shift()();
      await svc.stop().catch(() => {});
      if (svcRestart) await svcRestart.stop().catch(() => {});
    }
  });

  it('Orca Bot 改名全链路自愈：持久化锚点原地改名无损跟随、历史 v0.1.0 无锚点通道会话归属自动迁移、无会话孤儿通道 fail-closed 与面板一键换绑', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    const panelText = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'panel.html'), 'utf8');
    assert.ok(panelText.includes('data-botname-select'), '机器人设置抽屉提供「绑定 Orca Bot」下拉选择器');
    assert.ok(panelText.includes('data-rebind-bot'), '失配孤儿通道卡片提供一键重新关联按钮');

    let clock = 1_780_000_000_000;
    let prodBotName = '产品助理';
    const prodBotDir = path.join(sandbox.tmpHome, 'bot-prod-assistant');
    const devBotDir = path.join(sandbox.tmpHome, 'bot-dev-helper');
    fs.mkdirSync(prodBotDir, { recursive: true });
    fs.mkdirSync(devBotDir, { recursive: true });

    const mountedToolsByBotId = new Map([['bot_prod_1', `node ~/.orca-wecom-bot/notify-mcp.mjs --bot ${prodBotName}`]]);
    const sessionsDb = new Map([
      ['sess_prod_home', { botId: 'bot_prod_1', isHome: true, title: 'Home Chat', messages: [{ id: 'm0', role: 'assistant', content: 'Ready' }] }],
      ['sess_dev_home', { botId: 'bot_dev_2', isHome: true, title: 'Home Chat', messages: [{ id: 'd0', role: 'assistant', content: 'Dev Ready' }] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;

    const resolveBotEntryByName = (rawName) => {
      const low = String(rawName ?? '').trim().toLowerCase();
      if (low === prodBotName.toLowerCase()) {
        return { id: 'bot_prod_1', name: prodBotName, workspaceId: 'ws_prod_1', path: prodBotDir };
      }
      if (low === '研发助手') {
        return { id: 'bot_dev_2', name: '研发助手', workspaceId: 'ws_dev_2', path: devBotDir };
      }
      return null;
    };

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            bots: [
              { id: 'bot_prod_1', name: prodBotName, workspaceId: 'ws_prod_1', path: prodBotDir },
              { id: 'bot_dev_2', name: '研发助手', workspaceId: 'ws_dev_2', path: devBotDir },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const botIdx = args.indexOf('--bot');
        const requestedName = botIdx >= 0 ? args[botIdx + 1] : '';
        const hit = resolveBotEntryByName(requestedName);
        if (!hit) {
          const errPayload = {
            id: 'local',
            ok: false,
            error: { code: 'invalid_argument', message: `No bot named ${requestedName}` },
            _meta: { runtimeId: null },
          };
          return {
            ok: false,
            code: 1,
            stdout: JSON.stringify(errPayload),
            stderr: `Command failed: /tmp/.mount_orca-test/resources/bin/orca-ide bot chats --bot ${requestedName} --json`,
          };
        }
        const chats = [];
        let homeChatId = '';
        for (const [sid, rec] of sessionsDb.entries()) {
          if (rec.botId !== hit.id) continue;
          if (rec.isHome) homeChatId = sid;
          chats.push({ id: sid, title: rec.title || sid, isHome: Boolean(rec.isHome) });
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId,
            workspaceSelector: `path:${hit.path}`,
            chats,
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'tools') {
        const botIdx = args.indexOf('--bot');
        const requestedName = botIdx >= 0 ? args[botIdx + 1] : '';
        const hit = resolveBotEntryByName(requestedName);
        if (!hit) return { ok: false, code: 1, stdout: '', stderr: `No bot named ${requestedName}` };
        if (args[2] === 'list' || args[2] === '--bot') {
          const cmd = mountedToolsByBotId.get(hit.id);
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ tools: cmd ? [{ name: 'wecom-notify', command: cmd }] : [] }),
            stderr: '',
          };
        }
        if (args[2] === 'add') {
          if (mountedToolsByBotId.has(hit.id)) {
            return { ok: false, code: 1, stdout: '', stderr: 'Tool wecom-notify already exists' };
          }
          mountedToolsByBotId.set(hit.id, args[3]);
          return { ok: true, code: 0, stdout: '{}', stderr: '' };
        }
        if (args[2] === 'remove' || args[2] === 'rm') {
          mountedToolsByBotId.delete(hit.id);
          return { ok: true, code: 0, stdout: '{}', stderr: '' };
        }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const wtIdx = args.indexOf('--worktree');
        const wt = wtIdx >= 0 ? String(args[wtIdx + 1] || '') : '';
        const botId = wt.includes('bot-dev-helper') ? 'bot_dev_2' : 'bot_prod_1';
        const sid = `sess_ren_${++tabSeq}`;
        sessionsDb.set(sid, { botId, isHome: false, title: sid, messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: sid }), stderr: '' };
      }
      if (args[0] === 'chat' && args[1] === 'rename') {
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = String(args[2] || '').replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session not found' };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: 'done', messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = String(args[2] || '').replace(/^orca_session_id:/, '');
        const prompt = String(args[3] || '');
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session not found' };
        const rid = `rq_ren_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: prompt });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `来自(${sess.botId}:${bare})：${prompt.split('\n').pop()}` });
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    // --- 阶段 A：新建通道记录不可变锚点，Orca 侧改名后实时收发、桌面主聊天同步与主动通知全自动无损跟随 ---
    const hostA = createFakeOrcaHost({
      initialWorkspace: { displayName: 'bot-prod-assistant', branch: '' },
    });
    const svcA = new WeComBotService({
      orca: hostA,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'rename-inbox-a'),
      followUpIntervalMs: 0,
      inboundTextCoalesceMs: 0,
      inboundMediaCoalesceMs: 0,
      streamPollMs: 0,
    });
    await svcA.start();

    try {
      const created = await svcA.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: '产品助理',
        botId: 'aib_prod_1',
        secret: 'sec_prod_1',
        sessionMode: 'personal',
        syncDesktopChat: true,
        allowedUsers: 'alex, bob',
      });
      assert.equal(created.ok, true);
      await svcA.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync(40);

      const chA = svcA.channels.get(created.id);
      assert.equal(chA.config.orcaBotId, 'bot_prod_1', '创建通道时自动持久化 Orca Bot 不可变 ID 锚点');
      assert.equal(chA.config.orcaWorkspaceId, 'ws_prod_1');
      assert.equal(chA.config.orcaBotPath, prodBotDir);

      // 在 Orca 侧将「产品助理」重命名为「产品规划专家」（且清空桌面同步槽位以验证桌面同步首次探针也能自愈）
      chA.sessions.clear();
      prodBotName = '产品规划专家';

      const sockA = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      // 1) 新成员 bob 发来企微消息（触发 allocateBotSession -> 遇 No bot named 产品助理 -> 自动自愈并当轮直接回复成功）
      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_after_rename' },
        body: {
          msgid: 'm_ren_bob_1',
          chattype: 'single',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'text',
          text: { content: '改名后第一条提问' },
        },
      });
      await flushAsync(80);

      assert.equal(chA.config.botName, '产品规划专家', '通道 botName 已自动同步为改名后的新名称');
      assert.equal(chA.config.name, '产品规划专家', '未自定义通道备注名时显示名称同步跟随更新');
      assert.ok(chA.config.prevBotNames.includes('产品助理'), '保留改名前历史名称以兼容旧 MCP 主动通知');
      assert.ok(
        String(mountedToolsByBotId.get('bot_prod_1') || '').includes('产品规划专家'),
        '已挂载的 wecom-notify MCP 参数自动刷新为新 Bot 名称',
      );
      assert.ok(
        sockA.sentFrames.some(
          (f) => f.headers?.req_id === 'cb_bob_after_rename'
            && f.body?.stream?.finish === true
            && String(f.body?.stream?.content || '').includes('来自(bot_prod_1:'),
        ),
        '改名后首条企微消息透明自愈并直接返回正常回复，零报错中断',
      );

      // 2) 桌面主聊天同步（syncDesktopChat）：先完成基线同步，随后在桌面输入新对话正常同步到创建者企微
      await svcA.pollAsyncFollowUps();
      sessionsDb.get('sess_prod_home').messages.push(
        { id: 'u_desk_1', role: 'user', content: '改名后在桌面主聊天直接提问' },
        { id: 'a_desk_1', role: 'assistant', content: '改名后桌面主聊天回复正常同步到企微' },
      );
      await svcA.pollAsyncFollowUps();
      assert.ok(
        sockA.sentFrames.some(
          (f) => f.cmd === 'aibot_send_msg'
            && f.body?.chatid === 'alex'
            && String(f.body?.markdown?.content || '').includes('改名后桌面主聊天回复正常同步到企微'),
        ),
        '改名后桌面 Home Chat 新对话正常同步至创建者企微',
      );

      // 3) 旧 wecom_notify 脚本携带旧名称 "产品助理" 推送通知依然能命中该通道；手动切到另一存活 Bot「研发助手」后旧别名立即清空防串发
      const oldAliasNotify = await svcA.handleProactiveNotify({
        bot_name: '产品助理',
        chat_target: 'single:alex',
        markdown: '旧 MCP 进程改名前参数通知',
      });
      assert.equal(oldAliasNotify.ok, true, '原地改名后仍兼容旧 MCP 进程传入的历史 bot_name');

      await svcA.dispatchPanelRpc('wecom-bot.channel.update', { id: created.id, botName: '研发助手' });
      assert.equal(chA.config.botName, '研发助手');
      assert.equal(chA.config.orcaBotId, 'bot_dev_2', '手动换绑到另一存活 Bot 时锚点必须切换为新 Bot ID');
      assert.deepEqual(chA.config.prevBotNames, [], '手动跨 Bot 换绑后清空旧 Bot 历史别名防跨通道串发');
    } finally {
      await svcA.stop();
    }

    // --- 阶段 B：历史 v0.1.0 无锚点通道升级迁移（有缓存会话自动归属反查自愈 vs 无缓存会话 fail-closed + 面板一键重绑） ---
    const hostB = createFakeOrcaHost({
      initialWorkspace: { displayName: 'bot-prod-assistant', branch: '' },
    });
    // 模拟升级前 v0.1.0 存储的两条无 orcaBotId/orcaBotPath 通道，而 Orca 侧已将「产品助理」改名为「产品规划专家」
    await hostB.storage.set(STORE_KEYS.CHANNELS, [
      {
        id: 'ch_legacy_with_sess',
        name: '产品助理',
        botName: '产品助理',
        botId: 'aib_leg_1',
        sessionMode: 'personal',
        strictAllowlist: true,
        allowedUsers: ['alex'],
        ownerUserId: 'alex',
        hasSecret: true,
      },
      {
        id: 'ch_legacy_orphan',
        name: '早期空通道',
        botName: '已改名且无历史会话Bot',
        botId: 'aib_leg_2',
        sessionMode: 'shared',
        strictAllowlist: true,
        allowedUsers: ['alex'],
        hasSecret: true,
      },
    ]);
    await hostB.secrets.set(STORE_KEYS.SECRET_PREFIX + 'ch_legacy_with_sess', 'sec_leg_1');
    await hostB.secrets.set(STORE_KEYS.SECRET_PREFIX + 'ch_legacy_orphan', 'sec_leg_2');
    await hostB.storage.set(STORE_KEYS.SESSIONS_PREFIX + 'ch_legacy_with_sess', {
      'single:alex': {
        sessionId: 'orca_session_id:sess_prod_home',
        resetNext: false,
        watchUntil: 0,
        replyTarget: 'single:alex',
        watermarkSigs: [],
        updatedAt: new Date(clock).toISOString(),
      },
    });

    const svcB = new WeComBotService({
      orca: hostB,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'rename-inbox-b'),
      followUpIntervalMs: 0,
      inboundTextCoalesceMs: 0,
      inboundMediaCoalesceMs: 0,
      streamPollMs: 0,
    });
    await svcB.start();

    try {
      await flushAsync(40);
      const healedLegacy = svcB.channels.get('ch_legacy_with_sess');
      assert.equal(healedLegacy.config.botName, '产品规划专家', 'v0.1.0 无锚点通道通过已有会话归属自动自愈至改名后的新名称');
      assert.equal(healedLegacy.config.orcaBotId, 'bot_prod_1', '自愈后自动回填持久化锚点');
      assert.equal(
        healedLegacy.sessions.get('single:alex')?.sessionId,
        'orca_session_id:sess_prod_home',
        '原地改名自愈完整保留原有会话绑定不丢失',
      );

      const snapBeforeRelink = await svcB.dispatchPanelRpc('wecom-bot.snapshot', {});
      const orphanView = snapBeforeRelink.channels.find((c) => c.id === 'ch_legacy_orphan');
      assert.equal(orphanView?.botMissing, true, '无锚点且无历史会话的多 Bot 失配通道严格 fail-closed 并标记 botMissing: true');
      assert.ok(!snapBeforeRelink.knownBotNames.includes('已改名且无历史会话Bot'), 'knownBotNames 仅展示本机真实存活的 Orca Bot 列表');

      // 失配通道在企微发消息时返回人性化面板重绑指引，不再倾倒原始 CLI JSON 与 AppImage 临时路径
      const sockOrphan = FakeWebSocket.instances.find((ws) => ws.sentFrames.some((f) => f.body?.bot_id === 'aib_leg_2'));
      sockOrphan.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_orphan_friendly_err' },
        body: {
          msgid: 'm_orphan_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '测试失配提示' },
        },
      });
      await flushAsync(50);
      const friendlyFrame = sockOrphan.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_orphan_friendly_err' && f.body?.stream?.finish === true,
      );
      assert.ok(
        friendlyFrame
          && String(friendlyFrame.body?.stream?.content || '').includes('重新关联')
          && !String(friendlyFrame.body?.stream?.content || '').includes('.mount_orca'),
        '失配提示清晰引导面板一键重新关联且不暴露底层 CLI 命令报错栈',
      );

      // 面板点击「🔗 重新关联到 研发助手」后无损恢复，保留原白名单与企微密钥
      const relinkRes = await svcB.dispatchPanelRpc('wecom-bot.channel.update', {
        id: 'ch_legacy_orphan',
        botName: '研发助手',
      });
      assert.equal(relinkRes.ok, true);
      const snapAfterRelink = await svcB.dispatchPanelRpc('wecom-bot.snapshot', {});
      const relinkedView = snapAfterRelink.channels.find((c) => c.id === 'ch_legacy_orphan');
      assert.equal(relinkedView?.botMissing, false);
      assert.equal(relinkedView?.botName, '研发助手');
      assert.equal(relinkedView?.orcaBotId, 'bot_dev_2');
      assert.deepEqual(relinkedView?.allowedUsers, ['alex'], '一键重绑完整保留原有白名单与密钥配置');

      sockOrphan.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_orphan_recovered' },
        body: {
          msgid: 'm_orphan_2',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '重绑后立即对话' },
        },
      });
      await flushAsync(60);
      assert.ok(
        sockOrphan.sentFrames.some(
          (f) => f.headers?.req_id === 'cb_orphan_recovered'
            && f.body?.stream?.finish === true
            && String(f.body?.stream?.content || '').includes('来自(bot_dev_2:'),
        ),
        '面板一键重新关联后企微对话立即恢复正常',
      );
    } finally {
      await svcB.stop();
    }
  });

  it('Bot 改名自愈边界与并发竞态回归：关闭会话+改名恢复、configEpoch/删除竞态封口、历史别名冲突 409、大小写无损更新、结构化 MCP 识别与孤儿聚焦缓存去重', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    const {
      findOrcaBotByOwnedSessions,
      hasMountedToolInCliOutput,
      matchKnownOrcaBot,
      refreshNotifyMcpIfMounted,
    } = await import('../src/orca-bridge.mjs');
    const { normalizePrevBotNames } = await import('../src/worker-helpers.mjs');

    // 1) 结构化 MCP 工具识别：描述或命令中含子串绝不误判为已挂载；多容器 JSON 首键为空时不早退；CLI 失败显式返回 ok:false
    assert.equal(
      hasMountedToolInCliOutput(JSON.stringify({
        tools: [{ name: 'custom-helper', description: 'replaces wecom-notify legacy' }],
      })),
      false,
      '其他工具描述出现 wecom-notify 子串时绝不误判为已挂载',
    );
    assert.equal(
      hasMountedToolInCliOutput(JSON.stringify({
        tools: [{ name: 'wecom-notify', command: 'node notify-mcp.mjs' }],
      })),
      true,
    );
    assert.equal(
      hasMountedToolInCliOutput(JSON.stringify({
        tools: [],
        mcpServers: { 'wecom-notify': { command: 'node', args: ['notify-mcp.mjs'] } },
      })),
      true,
      'tools 为空数组但后续 mcpServers 含 wecom-notify 时不得提前返回 false',
    );
    assert.equal(hasMountedToolInCliOutput('Error: tool wecom-notify not found'), false);
    const failedMcpProbe = await refreshNotifyMcpIfMounted({
      botName: 'BrokenCliBot',
      mcpScriptPath: '/tmp/notify-mcp.mjs',
      runCli: async () => ({ ok: false, code: 1, stdout: '', stderr: 'daemon unavailable' }),
    });
    assert.equal(failedMcpProbe.ok, false, '查询工具列表 CLI 失败时必须返回 ok:false 供上层记录告警');
    assert.ok(String(failedMcpProbe.error || '').includes('daemon unavailable'));

    // 1b) normalizePrevBotNames 在 80 码点边界保持 Emoji 代理对完整，不产出孤立半代理项
    const emojiName = `${'A'.repeat(79)}🚀Extra`;
    const normEmojiPrev = normalizePrevBotNames([emojiName], 'CurrentBot');
    assert.equal(normEmojiPrev[0], `${'A'.repeat(79)}🚀`);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(normEmojiPrev[0]), false);

    // 2) matchKnownOrcaBot 多 Bot 共享同一 workspaceId/path 且无唯一 ID 时严格 fail-closed；同名但锚点冲突（删除后同名重建）同样 fail-closed
    const dupPathBots = [
      { id: 'b_dup_1', name: 'BotDupA', workspaceId: 'ws_shared', path: '/tmp/shared-ws' },
      { id: 'b_dup_2', name: 'BotDupB', workspaceId: 'ws_shared', path: '/tmp/shared-ws' },
    ];
    const ambMatch = matchKnownOrcaBot(
      { botName: 'OldDeletedName', orcaBotId: '', orcaWorkspaceId: 'ws_shared', orcaBotPath: '/tmp/shared-ws' },
      dupPathBots,
    );
    assert.equal(ambMatch.kind, 'missing');
    assert.equal(ambMatch.reason, 'ambiguous_anchor', '共享 workspaceId/path 出现多候选时必须 fail-closed');
    const conflictSameNameMatch = matchKnownOrcaBot(
      { botName: 'RecreatedBot', orcaBotId: 'id_old_deleted', orcaWorkspaceId: 'ws_old', orcaBotPath: '/tmp/old-bot' },
      [{ id: 'id_brand_new', name: 'RecreatedBot', workspaceId: 'ws_new', path: '/tmp/new-bot' }],
    );
    assert.equal(conflictSameNameMatch.kind, 'missing');
    assert.equal(conflictSameNameMatch.reason, 'anchor_conflict', '原 Bot 删除后新建同名不同 ID 的新 Bot 时绝不静默串绑旧会话');

    // 3) findOrcaBotByOwnedSessions 超出总时间预算或候选 Bot 瞬态探测失败时严格 fail-closed 返回 null
    let simNow = 1_000_000;
    const budgetExceededHit = await findOrcaBotByOwnedSessions({
      knownBots: [
        { id: 'b1', name: 'Bot1' },
        { id: 'b2', name: 'Bot2' },
        { id: 'b3', name: 'Bot3' },
      ],
      sessionIds: ['sess_owned_1'],
      concurrency: 1,
      totalBudgetMs: 600,
      now: () => simNow,
      runCli: async (args) => {
        simNow += 700;
        const b = args[3];
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ chats: b === 'Bot1' ? [{ id: 'sess_owned_1' }] : [] }),
          stderr: '',
        };
      },
    });
    assert.equal(budgetExceededHit, null, '预算耗尽未探测完全部 Bot 时必须 fail-closed 返回 null');
    const transientProbeFailHit = await findOrcaBotByOwnedSessions({
      knownBots: [
        { id: 'b1', name: 'Bot1' },
        { id: 'b2', name: 'Bot2' },
      ],
      sessionIds: ['sess_owned_1'],
      concurrency: 1,
      runCli: async (args) => {
        const b = args[3];
        if (b === 'Bot2') return { ok: false, code: 1, stdout: '', stderr: 'cli timeout' };
        return { ok: true, code: 0, stdout: JSON.stringify({ chats: [{ id: 'sess_owned_1' }] }), stderr: '' };
      },
    });
    assert.equal(transientProbeFailHit, null, '存在存活候选 Bot 探测失败时必须 fail-closed 返回 null');

    // 4) 端到端竞态与边界测试
    let clock = 1_790_000_000_000;
    let botAName = 'AlphaBot';
    const dirA = path.join(sandbox.tmpHome, 'bot-alpha-edge');
    const dirB = path.join(sandbox.tmpHome, 'bot-beta-edge');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const sessionsDb = new Map([
      ['sess_alpha_home', { botId: 'id_alpha', isHome: true, messages: [] }],
      ['sess_beta_home', { botId: 'id_beta', isHome: true, messages: [] }],
      ['sess_alpha_tab1', { botId: 'id_alpha', isHome: false, messages: [] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;
    let botListCalls = 0;
    let holdBotList = false;
    let releaseBotList = null;
    let holdChatsForBot = '';
    let releaseHeldChats = null;
    let botBName = 'BetaBot';
    let botADisplayName = '';
    let extraLiveBots = [];

    const resolveBot = (name) => {
      const low = String(name ?? '').trim().toLowerCase();
      if (low === botAName.toLowerCase()) {
        return { id: 'id_alpha', name: botAName, workspaceId: 'ws_alpha', path: dirA };
      }
      if (low === botBName.toLowerCase()) {
        return { id: 'id_beta', name: botBName, workspaceId: 'ws_beta', path: dirB };
      }
      return extraLiveBots.find((b) => b.name.toLowerCase() === low) || null;
    };

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        botListCalls += 1;
        const snapA = botAName;
        const snapADisplay = botADisplayName;
        const snapB = botBName;
        const snapExtra = [...extraLiveBots];
        if (holdBotList) {
          await new Promise((resolve) => { releaseBotList = resolve; });
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            bots: [
              {
                id: 'id_alpha',
                name: snapA,
                ...(snapADisplay ? { displayName: snapADisplay } : {}),
                workspaceId: 'ws_alpha',
                path: `path:${dirA}`,
              },
              { id: 'id_beta', name: snapB, workspaceId: 'ws_beta', path: `path:${dirB}` },
              ...snapExtra,
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const botIdx = args.indexOf('--bot');
        const reqName = botIdx >= 0 ? args[botIdx + 1] : '';
        if (holdChatsForBot && reqName.toLowerCase() === holdChatsForBot.toLowerCase()) {
          await new Promise((resolve) => { releaseHeldChats = resolve; });
        }
        const hit = resolveBot(reqName);
        if (!hit) {
          return { ok: false, code: 1, stdout: '', stderr: `No bot named ${reqName}` };
        }
        if (args[2] === 'open') {
          const sid = args[3];
          const rec = sessionsDb.get(sid);
          if (!rec || rec.botId !== hit.id) {
            return { ok: false, code: 1, stdout: '', stderr: 'chat not found' };
          }
          return { ok: true, code: 0, stdout: '{}', stderr: '' };
        }
        const chats = [];
        let homeChatId = '';
        for (const [sid, rec] of sessionsDb.entries()) {
          if (rec.botId !== hit.id) continue;
          if (rec.isHome) homeChatId = sid;
          chats.push({ id: sid, title: sid, isHome: Boolean(rec.isHome) });
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ homeChatId, workspaceSelector: `path:${hit.path}`, chats }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const wtIdx = args.indexOf('--worktree');
        const wt = wtIdx >= 0 ? String(args[wtIdx + 1] || '') : '';
        const botId = wt.includes('bot-beta-edge') ? 'id_beta' : 'id_alpha';
        const sid = `sess_edge_${++tabSeq}`;
        sessionsDb.set(sid, { botId, isHome: false, messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: sid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = String(args[2] || '').replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session not found' };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: 'done', messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = String(args[2] || '').replace(/^orca_session_id:/, '');
        const prompt = String(args[3] || '');
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session not found' };
        const rid = `rq_edge_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: prompt });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `EDGE(${sess.botId}:${bare})` });
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'bot-alpha-edge', branch: '' },
    });
    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'rename-inbox-edge'),
      followUpIntervalMs: 0,
      inboundTextCoalesceMs: 0,
      inboundMediaCoalesceMs: 0,
      streamPollMs: 0,
      botCacheTtlMs: 10_000,
    });
    await svc.start();

    try {
      const c1 = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'AlphaBot',
        botId: 'aib_edge_1',
        secret: 'sec_edge_1',
        sessionMode: 'shared',
        allowedUsers: 'alice',
      });
      const c2 = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'BetaBot',
        botId: 'aib_edge_2',
        secret: 'sec_edge_2',
        sessionMode: 'shared',
        allowedUsers: 'alice',
      });
      await flushAsync(40);

      const ch1 = svc.channels.get(c1.id);
      const ch2 = svc.channels.get(c2.id);
      const sock1 = FakeWebSocket.instances.find((ws) => ws.sentFrames.some((f) => f.body?.bot_id === 'aib_edge_1'));

      // 4a) 已绑定缓存会话被关闭（session not found）且同时 Bot 被改名：runBotTurn -> executeTask 必须透传失配错误、自动自愈并重建新会话回复
      ch1.sessions.set('single:alice', {
        sessionId: 'orca_session_id:sess_closed_gone',
        resetNext: false,
        watchUntil: 0,
        replyTarget: 'single:alice',
        watermarkSigs: [],
        updatedAt: new Date(clock).toISOString(),
      });
      botAName = 'AlphaPro';

      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_closed_and_renamed' },
        body: {
          msgid: 'm_edge_closed_1',
          chattype: 'single',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'text',
          text: { content: '旧标签已关且Bot已改名' },
        },
      });
      await flushAsync(80);
      assert.equal(ch1.config.botName, 'AlphaPro', '已绑定旧会话关闭时触发的改名仍能自动自愈');
      assert.ok(
        sock1.sentFrames.some(
          (f) => f.headers?.req_id === 'cb_closed_and_renamed'
            && f.body?.stream?.finish === true
            && String(f.body?.stream?.content || '').includes('EDGE(id_alpha:'),
        ),
        '关闭会话 + Bot 改名叠加场景下首轮无感重建会话并返回正常回复',
      );

      // 4b) 仅大小写差异的 updateChannel 不得误判为切换 Bot 清空会话
      const keptSidBeforeCase = ch1.sessions.get('single:alice')?.sessionId;
      assert.ok(keptSidBeforeCase);
      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: c1.id, botName: 'alphapro' });
      assert.equal(
        ch1.sessions.get('single:alice')?.sessionId,
        keptSidBeforeCase,
        '仅大小写差异提交 botName 时不得清空现有 ch.sessions',
      );

      // 4c) 历史别名 prevBotNames 在多个通道冲突时主动通知必须 409 fail-closed，绝不盲发到首个通道
      ch2.config = { ...ch2.config, prevBotNames: ['AlphaBot'] };
      const ambNotify = await svc.handleProactiveNotify({
        bot_name: 'AlphaBot',
        chat_target: 'single:alice',
        markdown: '冲突历史名推送',
      });
      assert.equal(ambNotify.ok, false);
      assert.equal(ambNotify.status, 409, '多个通道共享同一历史 prevBotName 时必须 409 fail-closed');

      // 4d) 存在失配孤儿通道时 queryFocus 工作区未变不重复刷 CLI；带失效缓存会话发消息同样返回重绑指引；手动重新关联时归属会话保留、非归属会话清除
      const cPureOrphan = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'PureGhostBot',
        botId: 'aib_edge_pure_orphan',
        secret: 'sec_edge_pure_orphan',
        sessionMode: 'shared',
        allowedUsers: 'alice',
      });
      await flushAsync(30);
      await svc.dispatchPanelRpc('wecom-bot.focus', {});
      const listCallsBaseline = botListCalls;
      clock += 60_000;
      await svc.dispatchPanelRpc('wecom-bot.focus', {});
      assert.equal(botListCalls, listCallsBaseline, '存在失配孤儿通道时，工作区未切换的轮询不得绕过缓存重复调用 orca bot list');

      // 纯孤儿通道带失效缓存会话发消息时，runBotTurn 失败分支同样必须返回友好重绑指引
      const chPureOrphan = svc.channels.get(cPureOrphan.id);
      chPureOrphan.sessions.set('single:alice', {
        sessionId: 'orca_session_id:sess_dead_pure',
        resetNext: false,
        watchUntil: 0,
        replyTarget: 'single:alice',
        watermarkSigs: [],
        updatedAt: new Date(clock).toISOString(),
      });
      const sockPure = FakeWebSocket.instances.find((ws) => ws.sentFrames.some((f) => f.body?.bot_id === 'aib_edge_pure_orphan'));
      sockPure.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_pure_orphan_closed_sess' },
        body: {
          msgid: 'm_edge_pure_1',
          chattype: 'single',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'text',
          text: { content: '带缓存旧会话的孤儿通道提问' },
        },
      });
      await flushAsync(60);
      assert.ok(
        sockPure.sentFrames.some(
          (f) => f.headers?.req_id === 'cb_pure_orphan_closed_sess'
            && f.body?.stream?.finish === true
            && String(f.body?.stream?.content || '').includes('重新关联'),
        ),
        '带失效缓存会话的孤儿通道在 runBotTurn 失败分支同样返回面板重新关联指引',
      );

      // 失配无锚点通道在未触发后台自愈前由用户手动重新关联到 AlphaPro：属于 AlphaPro 的 sess_alpha_tab1 保留，非归属的 sess_foreign_dead 清除
      const cOrphan = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'GhostLegacyBot',
        botId: 'aib_edge_orphan',
        secret: 'sec_edge_orphan',
        sessionMode: 'shared',
        allowedUsers: 'alice, bob',
      });
      await flushAsync(30);
      const chOrphan = svc.channels.get(cOrphan.id);
      chOrphan.sessions.set('single:alice', {
        sessionId: 'orca_session_id:sess_alpha_tab1',
        resetNext: false,
        watchUntil: 0,
        replyTarget: 'single:alice',
        watermarkSigs: [],
        updatedAt: new Date(clock).toISOString(),
      });
      chOrphan.sessions.set('single:bob', {
        sessionId: 'orca_session_id:sess_foreign_dead',
        resetNext: false,
        watchUntil: 0,
        replyTarget: 'single:bob',
        watermarkSigs: [],
        updatedAt: new Date(clock).toISOString(),
      });
      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: cOrphan.id, botName: 'AlphaPro' });
      assert.equal(
        chOrphan.sessions.get('single:alice')?.sessionId,
        'orca_session_id:sess_alpha_tab1',
        '重新关联时经校验属于目标 Bot 的历史会话得以无损保留',
      );
      assert.equal(
        chOrphan.sessions.has('single:bob'),
        false,
        '重新关联时不属于目标 Bot 的旧会话必须清理隔离',
      );

      // 4e) TOCTOU 并发竞态：无锚点通道自愈卡在 findOrcaBotByOwnedSessions (bot chats) 异步等待期间，
      // 用户手动 updateChannel 换绑到 BetaBot —— 迟到恢复的自愈绝对不能用旧 Bot 新名反向覆盖 BetaBot
      const cRace = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'LegacyUnanchored',
        botId: 'aib_edge_race',
        secret: 'sec_edge_race',
        sessionMode: 'shared',
        allowedUsers: 'alice',
      });
      await flushAsync(20);
      const chRace = svc.channels.get(cRace.id);
      chRace.config = {
        ...chRace.config,
        orcaBotId: '',
        orcaWorkspaceId: '',
        orcaBotPath: '',
      };
      chRace.sessions.set('single:alice', {
        sessionId: 'orca_session_id:sess_alpha_tab1',
        resetNext: false,
        watchUntil: 0,
        replyTarget: 'single:alice',
        watermarkSigs: [],
        updatedAt: new Date(clock).toISOString(),
      });

      botAName = 'AlphaUltra';
      holdChatsForBot = 'AlphaUltra';
      const healInFlight = svc.verifyChannelBot(cRace.id);
      await flushAsync(25);
      assert.equal(typeof releaseHeldChats, 'function', '自愈已挂起在 findOrcaBotByOwnedSessions 探测');

      const manualSwitchRes = await svc.dispatchPanelRpc('wecom-bot.channel.update', {
        id: cRace.id,
        botName: 'BetaBot',
      });
      assert.equal(manualSwitchRes.ok, true);
      assert.equal(chRace.config.botName, 'BetaBot');

      const releaseChats = releaseHeldChats;
      holdChatsForBot = '';
      releaseHeldChats = null;
      releaseChats();
      await healInFlight;

      assert.equal(chRace.config.botName, 'BetaBot', 'configEpoch 变化后在途自愈绝不反向覆盖用户手动换绑的 BetaBot');
      assert.equal(chRace.config.orcaBotId, 'id_beta');

      // 4f) updateChannel 携带新 secret 挂起在慢速 bot list 期间并发调用 removeChannel：不得残留孤儿 secret 或通道配置
      holdBotList = true;
      const pendingUpdateDeleted = svc.dispatchPanelRpc('wecom-bot.channel.update', {
        id: cPureOrphan.id,
        botName: 'BetaBot',
        secret: 'sec_late_orphan_leak',
      });
      await flushAsync(15);
      const rmDuringUpdate = await svc.dispatchPanelRpc('wecom-bot.channel.remove', { id: cPureOrphan.id });
      assert.equal(rmDuringUpdate.ok, true);
      const unblockSecond = releaseBotList;
      holdBotList = false;
      releaseBotList = null;
      if (unblockSecond) unblockSecond();
      const lateUpdateRes = await pendingUpdateDeleted;
      assert.equal(lateUpdateRes.ok, false, '已删除通道的迟到 updateChannel 必须安全中止');
      assert.equal(
        await host.secrets.get(STORE_KEYS.SECRET_PREFIX + cPureOrphan.id),
        null,
        '并发删除后迟到的 updateChannel 绝不残留孤儿 Secret',
      );
      assert.equal(
        host._state.secretsMap.has(STORE_KEYS.SECRET_PREFIX + cPureOrphan.id),
        false,
        'secretsMap 中已删除通道的 Secret 条目必须不存在',
      );
      assert.equal(
        host._state.storageMap.has(STORE_KEYS.SESSIONS_PREFIX + cPureOrphan.id),
        false,
        '并发删除后迟到的 updateChannel 绝不写回孤儿会话存储键',
      );

      // 4g) 改名前已发起的在途非强制 bot list 尚未返回时，改名后触发的 force 刷新必须等待旧请求收尾后再拉取最新快照，绝不复用改名前脏结果
      svc.knownBotsCache = { at: 0, bots: [] };
      svc.lastWorkspaceSig = null;
      holdBotList = true;
      const preRenameFocus = svc.dispatchPanelRpc('wecom-bot.focus', {});
      await flushAsync(15);
      assert.equal(typeof releaseBotList, 'function', '改名前非强制 bot list 已在途挂起');
      botAName = 'AlphaMax';
      const forceVerifyDuringStaleInFlight = svc.verifyChannelBot(c1.id);
      await flushAsync(5);
      const releaseStaleInFlight = releaseBotList;
      holdBotList = false;
      releaseBotList = null;
      releaseStaleInFlight();
      const [preFocusOut, verifyOut] = await Promise.all([preRenameFocus, forceVerifyDuringStaleInFlight]);
      assert.ok(preFocusOut);
      assert.equal(verifyOut.ok, true, 'force 刷新等待旧在途请求结束后拉取新快照并完成即时改名自愈');
      assert.equal(ch1.config.botName, 'AlphaMax', '旧在途 focus 恢复后不得用旧代数快照反向回滚新名称');

      // 4h) 两个相同企微 botId 的 createChannel 并发跨过异步探测/写 Secret 时，后到达者必须拦截并清理自身写入的临时 Secret
      svc.knownBotsCache = { at: 0, bots: [] };
      holdBotList = true;
      const dupCreateA = svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'BetaBot',
        botId: 'aib_dup_race_1',
        secret: 'sec_dup_race_a',
      });
      const dupCreateB = svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'BetaBot',
        botId: 'aib_dup_race_1',
        secret: 'sec_dup_race_b',
      });
      await flushAsync(15);
      const releaseDupList = releaseBotList;
      holdBotList = false;
      releaseBotList = null;
      if (releaseDupList) releaseDupList();
      const [dupResA, dupResB] = await Promise.all([dupCreateA, dupCreateB]);
      assert.equal(
        Number(Boolean(dupResA.ok)) + Number(Boolean(dupResB.ok)),
        1,
        '相同企微 BotID 并发 createChannel 只能唯一成功一条',
      );
      assert.equal(
        [...host._state.secretsMap.values()].filter((v) => v === 'sec_dup_race_a' || v === 'sec_dup_race_b').length,
        1,
        '并发败选的 createChannel 不得残留孤儿 Secret',
      );

      // 4i) 原 Bot 被删除后新建同名不同 ID 的新 Bot：自动对账判定失配隔离旧会话；用户在面板点击「重新关联到同名 Bot」可显式重绑新锚点并清理旧会话
      ch2.config = {
        ...ch2.config,
        orcaBotId: 'id_beta_deleted_legacy',
        orcaWorkspaceId: 'ws_beta_deleted_legacy',
        orcaBotPath: path.join(sandbox.tmpHome, 'bot-beta-deleted-legacy'),
      };
      ch2.sessions.set('single:alice', {
        sessionId: 'orca_session_id:sess_old_deleted_beta',
        resetNext: false,
        watchUntil: 0,
        replyTarget: 'single:alice',
        watermarkSigs: [],
        updatedAt: new Date(clock).toISOString(),
      });
      const snapBeforeSameNameRelink = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      const ch2ViewMissing = snapBeforeSameNameRelink.channels.find((x) => x.id === c2.id);
      assert.equal(ch2ViewMissing?.botMissing, true, '同名但锚点冲突的新建 Bot 必须标记为待重新关联');
      const sameNameRelinkRes = await svc.dispatchPanelRpc('wecom-bot.channel.update', {
        id: c2.id,
        botName: 'BetaBot',
      });
      assert.equal(sameNameRelinkRes.ok, true);
      assert.equal(ch2.config.orcaBotId, 'id_beta', '显式重新关联同名重建 Bot 后锚点更新为新 Bot ID');
      assert.equal(ch2.config.orcaBotPath, dirB, 'orcaBotPath 写回时自动剥离 path: 选择器前缀保持归一化一致');
      assert.equal(ch2.sessions.has('single:alice'), false, '显式重新关联同名重建 Bot 后旧删除 Bot 的会话被安全隔离清除');

      // 4i2) 历史别名被新 Bot 复用时的主动通知隔离：未绑定通道的新 Bot 占用旧名返回 409；另一通道 Bot 改名为该旧名且尚未聚焦对账时自动对账路由到新通道
      ch2.config = { ...ch2.config, prevBotNames: [] };
      assert.ok(ch1.config.prevBotNames.includes('AlphaPro'), 'ch1 保留历史名 AlphaPro');
      extraLiveBots = [{ id: 'id_gamma_unbound', name: 'AlphaPro', workspaceId: 'ws_gamma', path: '/tmp/gamma' }];
      const unboundReuseNotify = await svc.handleProactiveNotify({
        bot_name: 'AlphaPro',
        chat_target: 'single:alice',
        markdown: '未绑定新Bot复用旧名推送',
      });
      assert.equal(unboundReuseNotify.ok, false);
      assert.equal(unboundReuseNotify.status, 409, '未绑定通道的新 Orca Bot 已占用旧名时绝不按历史别名误发到旧通道');

      botADisplayName = 'AlphaPro';
      const displayShadowNotify = await svc.handleProactiveNotify({
        bot_name: 'AlphaPro',
        chat_target: 'single:alice',
        markdown: '旧Bot保留displayName且排在数组前面、同时存在同名未绑定新Bot推送',
      });
      assert.equal(displayShadowNotify.ok, false);
      assert.equal(displayShadowNotify.status, 409, '即使原通道 Bot 的 displayName 仍为旧名且排在 knownBots 前面，只要存在任一异己存活同名 Bot 也必须返回 409');
      botADisplayName = '';

      extraLiveBots = [];
      botBName = 'AlphaPro';
      const sock2 = FakeWebSocket.instances.find((ws) => ws.sentFrames.some((f) => f.body?.bot_id === 'aib_edge_2'));
      const frames1Before = sock1.sentFrames.length;
      const frames2Before = sock2.sentFrames.length;
      const reusedByCh2Notify = await svc.handleProactiveNotify({
        bot_name: 'AlphaPro',
        chat_target: 'single:alice',
        markdown: '通道2改名为通道1历史名后的首次主动推送',
      });
      assert.equal(reusedByCh2Notify.ok, true);
      assert.equal(ch2.config.botName, 'AlphaPro', '命中历史别名时先执行对账使通道 2 即时同步为 AlphaPro');
      assert.equal(sock1.sentFrames.length, frames1Before, '旧通道 1 绝不误收已归属通道 2 的同名推送');
      assert.ok(sock2.sentFrames.length > frames2Before, '主动通知准确投递到改名后的通道 2');

      // 4j) 插件停机 (svc.stop) 与 updateChannel 轮换 Secret 在 secrets.set 期间交错：绝不能误删持久化通道原有密钥
      const origSecretsSet = host.secrets.set;
      let releaseSecretWrite = null;
      host.secrets.set = async (k, v) => {
        await origSecretsSet(k, v);
        if (v === 'sec_rotate_during_stop') {
          await new Promise((resolve) => { releaseSecretWrite = resolve; });
        }
      };
      const rotateDuringStop = svc.dispatchPanelRpc('wecom-bot.channel.update', {
        id: c1.id,
        secret: 'sec_rotate_during_stop',
      });
      await flushAsync(15);
      assert.equal(typeof releaseSecretWrite, 'function', 'updateChannel 已写入临时新 Secret 并挂起');
      const stopPromise = svc.stop();
      releaseSecretWrite();
      const [rotateStopRes] = await Promise.all([rotateDuringStop, stopPromise]);
      host.secrets.set = origSecretsSet;
      assert.equal(rotateStopRes.ok, false);
      assert.equal(
        await host.secrets.get(STORE_KEYS.SECRET_PREFIX + c1.id),
        'sec_edge_1',
        '插件停机打断未提交的 updateChannel 时必须回滚保留通道原有 Secret，绝不误删导致重启丢密钥',
      );
    } finally {
      holdBotList = false;
      holdChatsForBot = '';
      if (releaseBotList) releaseBotList();
      if (releaseHeldChats) releaseHeldChats();
      await svc.stop();
    }
  });
});
