import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  FakeWebSocket, PLUGIN_ROOT, createFakeOrcaHost, flushAsync, makeEndpoint, setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-bot-t06-');

const { QuoteRegistry } = await import('../src/session-store.mjs');
const { encryptWeComMedia } = await import('../src/wecom-media.mjs');
const {
  STATELESS_SLOT, STORE_KEYS, WeComBotService,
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
      'wecom-bot.runtime.reloadGateway',
    ]);
    for (const rpcName of rpcCallsInHtml) {
      assert.ok(validRpcs.has(rpcName), `面板调用的 RPC ${rpcName} 必须在 Worker 中有对应处理器`);
    }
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
});
