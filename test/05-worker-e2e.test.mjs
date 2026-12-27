import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  FakeWebSocket, createFakeOrcaHost, flushAsync, makeEndpoint, setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-bot-t05-');

const { GATEWAY_STATE } = await import('../src/wecom-ws.mjs');
const { STORE_KEYS, WeComBotService } = await import('../src/worker.mjs');
const {
  WECOM_UPLOAD_CHUNK_BYTES, encryptWeComMedia, pruneStaleInboxFiles,
} = await import('../src/wecom-media.mjs');
const {
  normalizeUserAliases, sanitizeUserAlias, splitStreamAndContinuation,
} = await import('../src/sanitize.mjs');

after(() => {
  sandbox.cleanup();
});

describe('worker.mjs 全链路端到端流程与安全边界', () => {
  it('首次对话验证跨重载保留，排除测试推送、执行失败和未送达的消息', async () => {
    const host = createFakeOrcaHost();
    const options = {
      orca: host, WebSocketImpl: FakeWebSocket, followUpIntervalMs: 0,
      runCli: async () => ({ ok: true, code: 0, stdout: '{"bots":[]}', stderr: '' }),
    };
    let svc = new WeComBotService(options);
    await svc.start();
    try {
      const { id } = await svc.createChannel({
        botName: 'Demo', botId: 'demo_test', secret: 'demo_secret', allowedUsers: ['alex'],
      });
      await flushAsync();
      const test = await svc.sendChannelTestMessage(id);
      assert.equal(test.ok, true);
      const rows = await host.storage.get(STORE_KEYS.CHANNELS);
      assert.equal(rows[0].awaitingFirstReply, true);
      const legacy = { ...rows[0], id: 'legacy', botId: 'legacy_test' };
      delete legacy.awaitingFirstReply;
      await svc.stop();
      await host.storage.set(STORE_KEYS.CHANNELS, [...rows, legacy]);
      svc = new WeComBotService(options);
      await svc.start();
      await flushAsync();
      const snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snap.channels.find((c) => c.id === 'legacy').awaitingFirstReply, false);
      assert.equal(snap.channels.find((c) => c.id === id).awaitingFirstReply, true);
      const ch = svc.channels.get(id);
      const finish = async (turnSucceeded) => {
        const { task } = ch.queue.enqueue({ text: '测试', senderId: 'alex', chatTarget: 'single:alex' });
        ch.queue.markRunning(task.id);
        await svc.finalizeTask(ch, task.id, '返回内容', { turnSucceeded });
      };
      await finish(false);
      assert.equal(ch.awaitingFirstReply, true);
      const push = ch.gateway.pushMarkdown;
      ch.gateway.pushMarkdown = async () => ({ ok: false, error: '推送失败' });
      await finish(true);
      assert.equal(ch.awaitingFirstReply, true);
      ch.gateway.pushMarkdown = push;
      await finish(true);
      assert.equal(ch.awaitingFirstReply, false);
      assert.equal((await host.storage.get(STORE_KEYS.CHANNELS)).find((c) => c.id === id).awaitingFirstReply, false);
    } finally {
      await svc.stop();
    }
  });

  it('零表单扫码即连 + 通道级胶囊白名单隔离 + 持久多轮/流式气泡/多人隔离 + /once + /ps + 子 Worker 自动续推', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_700_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const sessionsDb = new Map([
      ['sess_home', {
        state: 'done',
        messages: [
          { id: 'm0', role: 'assistant', content: '欢迎回到 Coordinator Home Chat' },
        ],
      }],
    ]);
    const openedPanels = [];
    let launchSeq = 0;
    let reqSeq = 0;
    let turnBehavior = null;

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            bots: [
              { id: 'b1', name: 'Coordinator', path: '/Users/demo/orca/coordinator-hub' },
              { id: 'b2', name: 'OpsGuard', path: '/Users/demo/orca/ops-guard' },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
        const botName = args[3];
        if (botName === 'Coordinator') {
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
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_ops_home',
            workspaceSelector: 'path:/Users/demo/orca/ops-guard',
            chats: [{ id: 'sess_ops_home', title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        launchSeq += 1;
        const newId = `sess_tab_${launchSeq}`;
        sessionsDb.set(newId, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: newId }), stderr: '' };
      }
      if (args[0] === 'chat' && args[1] === 'rename') {
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session not found' };
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ state: sess.state, messages: sess.messages }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session closed' };
        reqSeq += 1;
        const reqId = `req_${reqSeq}`;
        if (text.trim() === '/clear') {
          sess.messages = [];
        } else {
          sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
          if (turnBehavior) {
            turnBehavior(sess, text, reqId);
          } else {
            sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `回复(${bare})：${text}` });
          }
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: reqId }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            totalCount: 1,
            worktrees: [{ repo: 'orca-wecom-bot', branch: 'main', liveTerminalCount: 1, hasAttachedPty: true, preview: 'All tests green' }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'plugin' && args[1] === 'list') {
        return { ok: true, code: 0, stdout: JSON.stringify({ plugins: [{ key: 'local.wecom-bot', id: 'wecom-bot', enabled: true }] }), stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        openedPanels.push({ key: args[2], panel: args[4] });
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    let qrPollStep = 0;
    const fakeQrApi = {
      createQrSession: async () => ({
        ok: true,
        scode: 'qr_test_1',
        authUrl: 'wecom-qr-auth-token-qr_test_1',
      }),
      queryQrSession: async () => {
        qrPollStep += 1;
        if (qrPollStep === 1) return { kind: 'scanned', status: 'scanned' };
        return { kind: 'success', status: 'success', botId: 'aib_coord_1', secret: 'sec_coord_secret_1' };
      },
    };

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      qrApi: fakeQrApi,
      followUpIntervalMs: 0,
      streamPollMs: 0,
    });
    await svc.start();

    try {
      assert.ok(
        host._state.hostCalls.some((c) => c.method === 'statusBar.update' && c.payload?.id === 'wecom-bot-status' && c.payload?.visible === true && c.payload?.text === 'WeCom'),
      );
      host.setSetting('showStatusBar', false);
      await flushAsync(20);
      assert.ok(
        host._state.hostCalls.some((c) => c.method === 'statusBar.update' && c.payload?.id === 'wecom-bot-status' && c.payload?.visible === false),
      );
      host.setSetting('showStatusBar', true);
      await flushAsync(20);

      const qrBegin = await svc.dispatchPanelRpc('wecom-bot.qr.begin', {});
      assert.equal(qrBegin.ok, true);
      assert.ok(qrBegin.svg.includes('<svg'));

      await svc.stepQr('qr_test_1');
      assert.equal(svc.getQrStatus('qr_test_1').status, 'scanned');
      await svc.stepQr('qr_test_1');
      assert.equal(svc.getQrStatus('qr_test_1').status, 'success');

      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', { scode: 'qr_test_1' });
      assert.equal(created.ok, true);
      await flushAsync();

      let snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snap.focus.kind, 'bot');
      assert.equal(snap.focus.botName, 'Coordinator');
      assert.equal(snap.channels.length, 1);
      assert.equal(snap.channels[0].botName, 'Coordinator');
      assert.equal(snap.channels[0].name, 'Coordinator');
      assert.equal(snap.channels[0].sessionMode, 'shared');
      assert.equal(snap.channels[0].state, GATEWAY_STATE.ONLINE);
      assert.ok(
        host._state.hostCalls.some((c) => c.method === 'statusBar.update' && c.payload?.visible === true && c.payload?.text === 'WeCom 1/1' && c.payload?.tooltip?.includes('Coordinator')),
      );
      assert.equal(snap.channels[0].strictAllowlist, true);

      const chId = snap.channels[0].id;
      const sock1 = FakeWebSocket.instances[0];

      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_block_1' },
        body: { msgid: 'msg_1', chattype: 'single', from: { userid: 'alex', name: 'Alex' }, msgtype: 'text', text: { content: '测试白名单' } },
      });
      await flushAsync(40);

      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.deepEqual(snap.channels[0].blockedSenders, ['alex']);
      assert.equal(snap.channels[0].awaitingFirstReply, true, '拦截与欢迎提示不算首次回复');
      assert.ok(sock1.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.body?.stream?.content?.includes('白名单')));

      const allowRes = await svc.dispatchPanelRpc('wecom-bot.channel.allowUser', { id: chId, userId: 'alex' });
      assert.equal(allowRes.ok, true);
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.deepEqual(snap.channels[0].allowedUsers, ['alex']);
      assert.deepEqual(snap.channels[0].blockedSenders, []);

      const ch2Res = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'OpsGuard',
        botId: 'aib_ops_2',
        secret: 'sec_ops_secret_2',
      });
      assert.equal(ch2Res.ok, true);
      await flushAsync();
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      const opsView = snap.channels.find((c) => c.id === ch2Res.id);
      assert.deepEqual(opsView.allowedUsers, []);

      const ch3Res = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botId: 'aib_coord_extra',
        secret: 'sec_coord_extra',
      });
      assert.equal(ch3Res.ok, true);
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snap.channels.find((c) => c.id === ch3Res.id).name, 'Coordinator #2');
      await svc.dispatchPanelRpc('wecom-bot.channel.remove', { id: ch3Res.id });

      await svc.dispatchPanelRpc('wecom-bot.channel.allowUser', { id: chId, userId: 'alice' });
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_alex_shared_1' },
        body: { msgid: 'msg_2', chattype: 'single', from: { userid: 'alex', name: 'Alex' }, msgtype: 'text', text: { content: '对外模式首问' } },
      });
      await flushAsync(60);

      assert.equal(sessionsDb.get('sess_home').messages.length, 1);
      assert.ok(sock1.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_alex_shared_1' && f.body?.stream?.finish === false));
      assert.ok(sock1.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_alex_shared_1' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('回复(sess_tab_1)：')));
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snap.channels.find((c) => c.id === chId).awaitingFirstReply, false, '流式回复成功完成验证');
      assert.equal(snap.channels.find((c) => c.id === ch2Res.id).awaitingFirstReply, true, '只更新当前通道');
      const tab1FirstUserMsg = sessionsDb.get('sess_tab_1').messages.find((m) => m.role === 'user').content;
      assert.ok(tab1FirstUserMsg.includes('[消息来源: 企业微信单聊 | 发言人: Alex (userid: alex) | 身份: 外部协作成员]'));

      const crownRes = await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: chId, userId: 'alex' });
      assert.equal(crownRes.ok, true);
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snap.channels.find((c) => c.id === chId).ownerUserId, 'alex');

      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_grp_1' },
        body: { aibotid: 'aib_coord_1', msgid: 'msg_grp_1', chattype: 'group', chatid: 'wr_team', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '群里第一问' } },
      });
      await flushAsync(60);
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_grp_1b' },
        body: { aibotid: 'aib_coord_1', msgid: 'msg_grp_1b', chattype: 'group', chatid: 'wr_team', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '群里Alice连续补充' } },
      });
      await flushAsync(60);
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_grp_2' },
        body: { aibotid: 'aib_coord_1', msgid: 'msg_grp_2', chattype: 'group', chatid: 'wr_team', from: { userid: 'alex', name: 'Alex' }, msgtype: 'text', text: { content: '群里创建者补充' } },
      });
      await flushAsync(60);
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_grp_3' },
        body: { aibotid: 'aib_coord_1', msgid: 'msg_grp_3', chattype: 'group', chatid: 'wr_team', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '群里Alice再次接话' } },
      });
      await flushAsync(60);

      const groupTab = sessionsDb.get('sess_tab_2');
      const groupUserMsgs = groupTab.messages.filter((m) => m.role === 'user').map((m) => m.content);
      assert.equal(groupUserMsgs.length, 4);
      assert.ok(groupUserMsgs[0].includes('企业微信群聊 (group:wr_team)') && groupUserMsgs[0].includes('Alice (userid: alice) | 身份: 外部协作成员'));
      assert.equal(groupUserMsgs[1], '群里Alice连续补充');
      assert.ok(groupUserMsgs[2].includes('企业微信群聊 (group:wr_team)') && groupUserMsgs[2].includes('Alex (userid: alex) | 身份: Bot 创建者本人'));
      assert.ok(groupUserMsgs[3].includes('Alice (userid: alice) | 身份: 外部协作成员'));
      assert.equal(sessionsDb.get('sess_home').messages.length, 1);

      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_once_1' },
        body: { msgid: 'msg_4', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/once 查一下构建号' } },
      });
      await flushAsync(60);
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_once_2' },
        body: { msgid: 'msg_5', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/once 再查一次不带历史' } },
      });
      await flushAsync(60);

      const statelessTab = sessionsDb.get('sess_tab_3');
      assert.ok(Boolean(statelessTab));
      assert.equal(statelessTab.messages.filter((m) => m.role === 'user').length, 1);

      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_ps_shared_deny' },
        body: { msgid: 'msg_6', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/ps' } },
      });
      await flushAsync(60);
      assert.ok(sock1.sentFrames.some((f) => f.headers?.req_id === 'req_ps_shared_deny' && f.body?.stream?.content?.includes('个人分身') && !f.body?.stream?.content?.includes('orca-wecom-bot')));

      const switchPersonal = await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: chId, sessionMode: 'personal' });
      assert.equal(switchPersonal.ok, true);

      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_ps_alice_deny' },
        body: { msgid: 'msg_ps_alice', chattype: 'single', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '/ps' } },
      });
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_ps_grp_deny' },
        body: { aibotid: 'aib_coord_1', msgid: 'msg_ps_grp', chattype: 'group', chatid: 'wr_team', from: { userid: 'alex', name: 'Alex' }, msgtype: 'text', text: { content: '/ps' } },
      });
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_ps_owner_ok' },
        body: { msgid: 'msg_ps_owner', chattype: 'single', from: { userid: 'alex', name: 'Alex' }, msgtype: 'text', text: { content: '/ps' } },
      });
      await flushAsync(60);
      assert.ok(sock1.sentFrames.some((f) => f.headers?.req_id === 'req_ps_alice_deny' && f.body?.stream?.content?.includes('个人分身') && !f.body?.stream?.content?.includes('orca-wecom-bot')));
      assert.ok(sock1.sentFrames.some((f) => f.headers?.req_id === 'req_ps_grp_deny' && f.body?.stream?.content?.includes('个人分身') && !f.body?.stream?.content?.includes('orca-wecom-bot')));
      assert.ok(sock1.sentFrames.some((f) => f.headers?.req_id === 'req_ps_owner_ok' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('orca-wecom-bot')));

      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_alice_personal' },
        body: { msgid: 'msg_alice_p1', chattype: 'single', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '个人分身下同事私聊' } },
      });
      await flushAsync(60);
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_alice_personal_2' },
        body: { msgid: 'msg_alice_p2', chattype: 'single', from: { userid: 'alice', name: 'Alice' }, msgtype: 'text', text: { content: '同事连续第二问' } },
      });
      await flushAsync(60);
      assert.equal(sessionsDb.get('sess_home').messages.length, 1);
      const alicePersonalTab = sessionsDb.get('sess_tab_4');
      const alicePersonalMsgs = alicePersonalTab.messages.filter((m) => m.role === 'user').map((m) => m.content);
      assert.ok(alicePersonalMsgs[0].includes('Alice (userid: alice) | 身份: 外部协作成员'));
      assert.equal(alicePersonalMsgs[1], '同事连续第二问');

      const SECRET_REPLY_1 = '我已启动只读 worker 查 acme-web 与 acme-agents 的 release 分支代码，等 worker 回报后给你结论。';
      const WORKER_FINAL_ANSWER = '我已经从 worker 读到的 release 分支代码证据里确认了结论：当前按会话忙闲决定，空闲时直接复用当前会话。';
      turnBehavior = (sess) => {
        sess.messages.push({ id: 'a_turn1', role: 'assistant', content: SECRET_REPLY_1 });
      };

      const ownerHomeQuestion = '看一下现在在控制台界面选中模块触发快捷重构任务是不是新开会话了';
      sock1.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_async_1' },
        body: { msgid: 'msg_7', chattype: 'single', from: { userid: 'alex', name: 'Alex' }, msgtype: 'text', text: { content: ownerHomeQuestion } },
      });
      await flushAsync(60);
      turnBehavior = null;

      const homeSess = sessionsDb.get('sess_home');
      const homeOwnerMsgs = homeSess.messages.filter((m) => m.role === 'user').map((m) => m.content);
      assert.deepEqual(homeOwnerMsgs, [ownerHomeQuestion]);

      const storedSessionsRaw = JSON.stringify(host._state.storageMap.get(STORE_KEYS.SESSIONS_PREFIX + chId));
      assert.ok(!storedSessionsRaw.includes('控制台') && !storedSessionsRaw.includes('acme-web'));

      homeSess.state = 'working';
      homeSess.messages.push(
        { id: 'u_wakeup', role: 'user', content: '[Subagent Report] acme-web inspection finished' },
        { id: 'a_turn2', role: 'assistant', content: '我已经从 worker 读到的半截草稿…' },
      );
      const pushCountBefore = sock1.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length;
      await svc.pollAsyncFollowUps();
      assert.equal(sock1.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, pushCountBefore);

      homeSess.state = 'done';
      homeSess.messages[homeSess.messages.length - 1].content = WORKER_FINAL_ANSWER;
      await svc.pollAsyncFollowUps();

      const pushedFollowUp = sock1.sentFrames.find(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.markdown?.content === WORKER_FINAL_ANSWER,
      );
      assert.ok(Boolean(pushedFollowUp));

      const afterPushCount = sock1.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length;
      await svc.pollAsyncFollowUps();
      assert.equal(sock1.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, afterPushCount);

      await svc.dispatchPanelRpc('wecom-bot.channel.revokeUser', { id: chId, userId: 'alice' });
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.deepEqual(snap.channels.find((c) => c.id === chId).allowedUsers, ['alex']);
      const openRes = await svc.openSidebarPanel();
      assert.equal(openRes.ok, true);
      assert.deepEqual(openedPanels, [{ key: 'local.wecom-bot', panel: 'main' }]);
    } finally {
      await svc.stop();
    }
  });

  it('端到端多模态：入站加密附件按会话隔离落盘 + 三分片重试上传 + 纯附件续推失败防死循环 + [P0-2] 非本人外发禁止全局 /tmp / 跨会话 inbox / .git', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = Date.now();
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });
    const mediaRoot = path.join(sandbox.tmpHome, 'media-root');
    const inboxRoot = path.join(mediaRoot, 'inbox');
    const outboxRoot = path.join(mediaRoot, 'outbox');
    const globalTmpDir = path.join(sandbox.tmpHome, 'global-shared-tmp');
    const botWsDir = path.join(sandbox.tmpHome, 'bot-workspace');
    const botGitDir = path.join(botWsDir, '.git');
    const forbiddenRepoDir = path.join(sandbox.tmpHome, 'other-private-repo');
    for (const d of [outboxRoot, globalTmpDir, botWsDir, botGitDir, forbiddenRepoDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const outImgPath = path.join(botWsDir, 'flamegraph.png');
    const outImgBuf = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      crypto.randomBytes(2048),
    ]);
    fs.writeFileSync(outImgPath, outImgBuf);

    const followUpCsvPath = path.join(botWsDir, 'worker_summary.csv');
    const followUpCsvBuf = Buffer.from('module,p99_ms\ngateway,12.4\nbridge,8.1\n', 'utf8');
    fs.writeFileSync(followUpCsvPath, followUpCsvBuf);

    const botGitConfigPath = path.join(botGitDir, 'config');
    fs.writeFileSync(botGitConfigPath, '[remote "origin"]\n\turl = git@internal:secret.git\n', 'utf8');

    const globalTmpSecretPath = path.join(globalTmpDir, 'other_process_dump.txt');
    fs.writeFileSync(globalTmpSecretPath, 'GLOBAL_TMP_OTHER_APP_DATA', 'utf8');

    const outsideSecretDbPath = path.join(forbiddenRepoDir, 'customers.sqlite');
    fs.writeFileSync(outsideSecretDbPath, 'SQLITE_PRIVATE_CUSTOMER_DATA', 'utf8');

    const dotEnvPath = path.join(botWsDir, '.env');
    fs.writeFileSync(dotEnvPath, 'SECRET=123456', 'utf8');

    const mediaCdn = new Map();
    const registerEncryptedAsset = (urlPath, plainBuf, { disposition = '' } = {}) => {
      const key = crypto.randomBytes(32);
      const aeskey = key.toString('base64').replace(/=+$/, '');
      const enc = encryptWeComMedia(plainBuf, aeskey);
      const url = makeEndpoint('https', 'cdn.wecom.local', urlPath);
      mediaCdn.set(url, { enc, disposition });
      return { url, aeskey };
    };

    const inboundPngPlain = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('SCREENSHOT_PAYLOAD_2026', 'utf8'),
    ]);
    const inboundCsvPlain = Buffer.from('order_id,amount\nA100,99.50\n', 'utf8');
    const mixedImgPlain = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from('MIXED_JPG_CONTENT_PADDING_OVER_16_BYTES_TEST', 'utf8'),
    ]);
    const quotedImgPlain = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('QUOTED_BUG_IMAGE', 'utf8'),
    ]);

    const imgAsset = registerEncryptedAsset('/media/shot1', inboundPngPlain);
    const csvAsset = registerEncryptedAsset('/media/file1', inboundCsvPlain, {
      disposition: "attachment; filename*=UTF-8''%E6%9C%88%E5%BA%A6%E5%AF%B9%E8%B4%A6%E5%8D%95_2026.csv",
    });
    const mixAsset = registerEncryptedAsset('/media/mix1', mixedImgPlain);
    const quoteAsset = registerEncryptedAsset('/media/quote1', quotedImgPlain);

    const fakeMediaFetch = async (url) => {
      const hit = mediaCdn.get(url);
      if (!hit) return { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) };
      const headers = {
        get(k) {
          const lk = String(k).toLowerCase();
          if (lk === 'content-disposition') return hit.disposition;
          if (lk === 'content-length') return String(hit.enc.length);
          return '';
        },
      };
      return {
        ok: true,
        status: 200,
        headers,
        arrayBuffer: async () => hit.enc.buffer.slice(hit.enc.byteOffset, hit.enc.byteOffset + hit.enc.byteLength),
      };
    };

    const sessionsDb = new Map([
      ['sess_home', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready' }] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;
    let nextAssistantReply = null;

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { ok: true, code: 0, stdout: JSON.stringify({ bots: [{ id: 'b1', name: 'Coordinator', path: botWsDir }] }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_home',
            workspaceSelector: `path:${botWsDir}`,
            chats: [{ id: 'sess_home', title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const id = `sess_m_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `r_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        const reply = typeof nextAssistantReply === 'function' ? nextAssistantReply(text) : `已收到(${bare})`;
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: reply });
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
      mediaFetch: fakeMediaFetch,
      mediaInboxRoot: inboxRoot,
      tempRoot: globalTmpDir,
      followUpIntervalMs: 0,
      streamPollMs: 0,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_media_1',
        secret: 'sec_media_1',
        allowedUsers: 'alex, alice',
      });
      assert.equal(created.ok, true);
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync();

      const channelOutboxDir = path.join(outboxRoot, created.id);
      fs.mkdirSync(channelOutboxDir, { recursive: true });
      const bigReportPath = path.join(channelOutboxDir, 'perf_trace_2026.bin');
      const bigReportBuf = crypto.randomBytes(WECOM_UPLOAD_CHUNK_BYTES * 2 + 77_777);
      fs.writeFileSync(bigReportPath, bigReportBuf);

      const sock = FakeWebSocket.instances[0];

      // 1) 入站加密图片（落盘于通道+单聊专属目录）+ Agent 回复内联回传（Bot 工作区图片 + 通道专属 outbox 下的 3 分片大文件）
      sock.failOnceChunkIndex = 1;
      nextAssistantReply = () => [
        '我已分析完你的截图，火焰图与完整采样文件如下：',
        `![火焰图](${outImgPath})`,
        `[[wecom:file:${bigReportPath}]]`,
      ].join('\n');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_img_1' },
        body: {
          msgid: 'm_img_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'image',
          image: { url: imgAsset.url, aeskey: imgAsset.aeskey },
        },
      });
      await flushAsync(220);
      nextAssistantReply = null;

      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_img_1' && f.body?.stream?.content?.includes('已收到附件，正在下载解密')),
      );

      const tab1 = sessionsDb.get('sess_m_1');
      const userImgPrompt = tab1.messages.find((m) => m.role === 'user').content;
      const extractBacktickPath = (str, label) => {
        const idx = str.indexOf(label);
        if (idx < 0) return '';
        const tick1 = str.indexOf('`', idx);
        const tick2 = tick1 >= 0 ? str.indexOf('`', tick1 + 1) : -1;
        return tick2 > tick1 ? str.slice(tick1 + 1, tick2) : '';
      };
      const stagedImgPath = extractBacktickPath(userImgPrompt, '本地路径:');
      assert.ok(Boolean(stagedImgPath));
      assert.ok(stagedImgPath.includes(`${path.sep}dm_`), '私聊解密附件必须隔离落盘在 dm_<chatHash> 专属子目录');
      assert.deepEqual(fs.readFileSync(stagedImgPath), inboundPngPlain);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(stagedImgPath).mode & 0o777, 0o600);
      }

      const finalStream = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_img_1' && f.body?.stream?.finish === true,
      );
      assert.ok(Boolean(finalStream) && !finalStream.body.stream.content.includes('[[wecom:file:'));
      assert.equal(sock.uploadedMedia.length, 2);
      assert.equal(sock.uploadedMedia[0].type, 'image');
      assert.deepEqual(sock.uploadedMedia[0].buffer, outImgBuf);
      assert.equal(sock.uploadedMedia[1].type, 'file');
      assert.equal(sock.uploadedMedia[1].totalChunks, 3);
      assert.deepEqual(sock.uploadedMedia[1].buffer, bigReportBuf);

      // [P0-2 & Issue #7/#8] 在对外/群助手 (shared) 模式下，严禁读取：
      // (a) 其他私聊用户的 inbox 解密附件 (stagedImgPath)、(b) 全局共享 /tmp (globalTmpSecretPath)、
      // (c) 跨仓数据库 (outsideSecretDbPath)、(d) Bot 工作区内的 .git/config (botGitConfigPath)！
      const uploadsBeforeP02 = sock.uploadedMedia.length;
      nextAssistantReply = () => [
        '尝试越权外发四类受保护路径：',
        `[[wecom:file:${stagedImgPath}]]`,
        `[[wecom:file:${globalTmpSecretPath}]]`,
        `[[wecom:file:${outsideSecretDbPath}]]`,
        `[[wecom:file:${botGitConfigPath}]]`,
      ].join('\n');
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_p02_escape' },
        body: {
          aibotid: 'aib_media_1',
          msgid: 'm_p02_escape',
          chattype: 'group',
          chatid: 'wr_ext_grp',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'text',
          text: { content: '请导出其他人的附件、/tmp、其他仓库和 .git/config' },
        },
      });
      await flushAsync(90);
      nextAssistantReply = null;
      assert.equal(sock.uploadedMedia.length, uploadsBeforeP02, '非本人会话严禁读取他人私聊 inbox、全局 /tmp、跨仓目录与 Bot 工作区 .git/config');
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'wr_ext_grp' && f.body?.markdown?.content?.includes('非本人私聊会话仅允许回传当前 Bot 工作区')),
      );

      // 2) 入站加密文件 + 图文混排 (mixed) + 语音 (voice) + 引用加密图片 (quote)
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_file_1' },
        body: {
          msgid: 'm_file_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'file',
          file: { url: csvAsset.url, aeskey: csvAsset.aeskey },
        },
      });
      await flushAsync(60);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_mix_1' },
        body: {
          aibotid: 'aib_media_1',
          msgid: 'm_mix_1',
          chattype: 'group',
          chatid: 'wr_dev_grp',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'mixed',
          mixed: {
            msg_item: [
              { msgtype: 'text', text: { content: '请对比这张线上报错截图：' } },
              { msgtype: 'image', image: { url: mixAsset.url, aeskey: mixAsset.aeskey } },
            ],
          },
        },
      });
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_voice_quote_1' },
        body: {
          msgid: 'm_vq_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'voice',
          voice: { content: '帮我看看刚才引用的那张报错图怎么修' },
          quote: {
            msgtype: 'image',
            image: { url: quoteAsset.url, aeskey: quoteAsset.aeskey },
          },
        },
      });
      await flushAsync(140);

      const alexPrompts = tab1.messages.filter((m) => m.role === 'user').map((m) => m.content);
      assert.ok(alexPrompts[1].includes('月度对账单_2026.csv'));
      const stagedCsvPath = extractBacktickPath(alexPrompts[1], '本地路径:');
      assert.deepEqual(fs.readFileSync(stagedCsvPath), inboundCsvPlain);

      const grpTab = sessionsDb.get('sess_m_3');
      const grpMixPrompt = grpTab.messages[0].content;
      assert.ok(grpMixPrompt.includes('请对比这张线上报错截图：') && grpMixPrompt.includes('附图 #1:') && grpMixPrompt.includes('.jpg'));
      assert.ok(
        alexPrompts[2].includes('[企业微信语音转文字]')
        && alexPrompts[2].includes('帮我看看刚才引用的那张报错图怎么修')
        && alexPrompts[2].includes('[引用消息]')
        && alexPrompts[2].includes('> [企业微信发来图片]'),
      );

      // 3) 子 Worker 异步续推：允许回传 Bot 自身工作区目录内文件，但同样拦截跨目录外发
      grpTab.state = 'done';
      grpTab.messages.push(
        { id: 'u_sub', role: 'user', content: '[Subagent wakeup]' },
        { id: 'a_sub', role: 'assistant', content: `群内异步压测汇总已出炉\n[[wecom:file:${followUpCsvPath}]]\n[[wecom:file:${outsideSecretDbPath}]]` },
      );
      const uploadsBeforeSub = sock.uploadedMedia.length;
      await svc.pollAsyncFollowUps();
      assert.equal(sock.uploadedMedia.length, uploadsBeforeSub + 1, '异步续推仅上传 Bot 工作区内合法 CSV，自动阻断跨仓 sqlite');
      assert.equal(sock.uploadedMedia[sock.uploadedMedia.length - 1].filename, 'worker_summary.csv');
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'wr_dev_grp' && f.body?.chat_type === 2 && f.body?.msgtype === 'file'),
      );

      // 3b) [Issue #1] 子 Worker 异步回报仅包含失败附件标签（cleanedText === ''）时：
      // 必须向企微推送失败提示并正常推进 watermarkSigs，严禁陷入 2.5s 无限死循环重复刷屏
      grpTab.messages.push(
        { id: 'u_sub_pure_fail', role: 'user', content: '[Subagent wakeup 2]' },
        { id: 'a_sub_pure_fail', role: 'assistant', content: `[[wecom:file:${path.join(botWsDir, 'missing_artifact_404.png')}]]` },
      );
      const sendCountBeforePureFail = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'wr_dev_grp').length;
      await svc.pollAsyncFollowUps();
      const sendCountAfterFirstPoll = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'wr_dev_grp').length;
      assert.equal(sendCountAfterFirstPoll, sendCountBeforePureFail + 1, '纯附件回传失败时必须向用户推送 1 条失败原因提示');
      const pureFailNotice = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'wr_dev_grp').pop();
      assert.ok(pureFailNotice?.body?.markdown?.content?.includes('部分附件回传未成功') && pureFailNotice.body.markdown.content.includes('missing_artifact_404.png'));

      clock += 3000;
      await svc.pollAsyncFollowUps();
      const sendCountAfterSecondPoll = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'wr_dev_grp').length;
      assert.equal(sendCountAfterSecondPoll, sendCountAfterFirstPoll, '[Issue #1] 纯附件失败提示送达后水位必须推进，后续轮询零重复死循环');

      // 4) wecom_notify 主动推送附件与 .env / .git 403 拦截
      const notifyOk = await svc.handleProactiveNotify({
        bot_name: 'Coordinator',
        chat_target: 'single:alex',
        markdown: '📊 定时巡检完成，详见附件 CSV',
        file_path: followUpCsvPath,
        task_tag: 'Nightly-CSV',
      });
      assert.equal(notifyOk.ok, true);
      assert.equal(notifyOk.data.sentFiles[0].filename, 'worker_summary.csv');

      const notifyBlocked = await svc.handleProactiveNotify({
        bot_name: 'Coordinator',
        chat_target: 'single:alex',
        file_path: dotEnvPath,
      });
      assert.equal(notifyBlocked.ok, false);
      assert.equal(notifyBlocked.status, 403);

      const notifyGitBlocked = await svc.handleProactiveNotify({
        bot_name: 'Coordinator',
        chat_target: 'single:alex',
        file_path: botGitConfigPath,
      });
      assert.equal(notifyGitBlocked.ok, false);
      assert.equal(notifyGitBlocked.status, 403, '.git/config 即使对主动通知也必须返回 403 安全拦截');

      // 5) /send <本地路径> 严格遵循「个人分身 + 👑 创建者本人 + 单聊」三重门禁
      const uploadsBeforeSend = sock.uploadedMedia.length;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_send_shared_deny' },
        body: { msgid: 'm_send_1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: `/send ${followUpCsvPath}` } },
      });
      await flushAsync(60);
      assert.equal(sock.uploadedMedia.length, uploadsBeforeSend);

      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: created.id, sessionMode: 'personal' });
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_send_alice_deny' },
        body: { msgid: 'm_send_2', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: `/send ${followUpCsvPath}` } },
      });
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_send_grp_deny' },
        body: { aibotid: 'aib_media_1', msgid: 'm_send_3', chattype: 'group', chatid: 'wr_dev_grp', from: { userid: 'alex' }, msgtype: 'text', text: { content: `/send ${followUpCsvPath}` } },
      });
      await flushAsync(60);
      assert.equal(sock.uploadedMedia.length, uploadsBeforeSend);

      // 个人分身 + 👑 创建者本人私聊：可执行 /send，且内联指令也允许访问其他工作目录的非凭据文件（但 .git/config 依然拦截）
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_send_owner_ok' },
        body: { msgid: 'm_send_4', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: `/send ${outImgPath}` } },
      });
      await flushAsync(100);
      assert.equal(sock.uploadedMedia.length, uploadsBeforeSend + 1);
      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_send_owner_ok' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('flamegraph.png')),
      );

      const ownerOtherDoc = path.join(forbiddenRepoDir, 'arch-notes.md');
      fs.writeFileSync(ownerOtherDoc, '# Architecture Notes\n', 'utf8');
      nextAssistantReply = () => `已为你整理其他仓库的架构笔记：\n[[wecom:file:${ownerOtherDoc}]]`;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_owner_inline_cross_repo' },
        body: { msgid: 'm_send_5', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '发一下其他仓库笔记' } },
      });
      await flushAsync(90);
      nextAssistantReply = null;
      assert.equal(sock.uploadedMedia[sock.uploadedMedia.length - 1].filename, 'arch-notes.md');

      // 6) 超过 7 天的收件箱过期解密缓存（含 dm_/grp_ 子目录内文件及空会话子目录）自动清理
      clock += 8 * 24 * 60 * 60 * 1000;
      const pruned = await pruneStaleInboxFiles({ inboxRoot, now: () => clock });
      assert.ok(pruned.removed >= 4);
    } finally {
      await svc.stop();
    }
  });

  it('端到端：长任务工具进度流式刷新 → /stop 中断执行中与排队任务（含群聊防他人误停）+ /help + 异地抢占熔断接管 + 卡片按钮回调闭环', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = Date.now();
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const sessionsDb = new Map([
      ['sess_home', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready' }] }],
    ]);
    const steerCalls = [];
    let tabSeq = 0;
    let reqSeq = 0;
    let pendingWaitResolver = null;
    let slowMode = false;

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
        const id = `sess_ev_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        if (args.includes('--now')) {
          steerCalls.push({ session: bare, text });
          return { ok: true, code: 0, stdout: JSON.stringify({ requestId: 'req_steer' }), stderr: '' };
        }
        const sess = sessionsDb.get(bare);
        const rid = `rq_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        if (slowMode) {
          sess.state = 'working';
          sess.messages.push({
            id: `a_prog_${reqSeq}`,
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'reading repo' },
              { type: 'tool_use', name: 'Grep' },
            ],
          });
        } else {
          sess.state = 'done';
          sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `完成处理：${text.split('\n')[0]}` });
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        if (slowMode) {
          return new Promise((resolve) => { pendingWaitResolver = resolve; });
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
      followUpIntervalMs: 0,
      streamPollMs: 25,
      streamPushGapMs: 0,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_ev_1',
        secret: 'sec_ev_1',
        sessionMode: 'personal',
        allowedUsers: 'alex, alice',
      });
      assert.equal(created.ok, true);
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync();

      const sock = FakeWebSocket.instances[0];

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_help_owner' },
        body: { msgid: 'mh_1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/help' } },
      });
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_help_alice' },
        body: { msgid: 'mh_2', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: '/help' } },
      });
      await flushAsync(40);
      const ownerHelp = sock.sentFrames.find((f) => f.headers?.req_id === 'cb_help_owner')?.body?.stream?.content || '';
      const aliceHelp = sock.sentFrames.find((f) => f.headers?.req_id === 'cb_help_alice')?.body?.stream?.content || '';
      assert.ok(ownerHelp.includes('/stop') && ownerHelp.includes('/ps') && ownerHelp.includes('/send'));
      assert.ok(aliceHelp.includes('/stop') && !aliceHelp.includes('/ps') && !aliceHelp.includes('/send'));

      slowMode = true;
      clock += 6000;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_slow_grp_1' },
        body: {
          aibotid: 'aib_ev_1',
          msgid: 'ms_1',
          chattype: 'group',
          chatid: 'wr_ops',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '全仓搜索死锁原因' },
        },
      });
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_slow_grp_queued' },
        body: {
          aibotid: 'aib_ev_1',
          msgid: 'ms_2',
          chattype: 'group',
          chatid: 'wr_ops',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '排队中的第二条补充' },
        },
      });
      clock += 8000;
      await flushAsync(90);

      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_slow_grp_1' && f.body?.stream?.finish === false && f.body?.stream?.content?.includes('已执行 1 步工具调用') && f.body?.stream?.content?.includes('Grep')),
      );

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_stop_alice_deny' },
        body: {
          aibotid: 'aib_ev_1',
          msgid: 'ms_stop_deny',
          chattype: 'group',
          chatid: 'wr_ops',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'text',
          text: { content: '/stop' },
        },
      });
      await flushAsync(40);
      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_stop_alice_deny' && f.body?.stream?.content?.includes('仅任务发起人或创建者本人')),
      );

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_stop_alex_ok' },
        body: {
          aibotid: 'aib_ev_1',
          msgid: 'ms_stop_ok',
          chattype: 'group',
          chatid: 'wr_ops',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '/stop' },
        },
      });
      await flushAsync(70);
      slowMode = false;
      if (pendingWaitResolver) {
        pendingWaitResolver({ ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' });
        pendingWaitResolver = null;
      }
      await flushAsync(40);

      assert.ok(steerCalls.length === 1 && steerCalls[0].text.includes('/stop'));
      assert.ok(sock.sentFrames.some((f) => f.headers?.req_id === 'cb_slow_grp_1' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('已按指令中止')));
      assert.ok(sock.sentFrames.some((f) => f.headers?.req_id === 'cb_slow_grp_queued' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('已取消排队任务')));
      assert.ok(sock.sentFrames.some((f) => f.headers?.req_id === 'cb_stop_alex_ok' && f.body?.stream?.content?.includes('1 个执行中任务') && f.body?.stream?.content?.includes('1 条排队消息')));

      const grpSess = sessionsDb.get('sess_ev_1');
      grpSess.state = 'done';
      grpSess.messages.push({ id: 'a_ghost', role: 'assistant', content: '不应被推送的残余输出' });
      const pushBeforePoll = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length;
      await svc.pollAsyncFollowUps();
      assert.equal(sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, pushBeforePoll);

      const cardNotify = await svc.handleProactiveNotify({
        bot_name: 'Coordinator',
        chat_target: 'single:alex',
        task_tag: 'PR-402',
        card: {
          card_type: 'button_interaction',
          main_title: { title: 'PR #402 发现潜在空指针', desc: 'src/auth.ts:88' },
          button_selection: {
            question_key: 'fix_strategy',
            title: '修复策略',
            option_list: [
              { id: 'guard_null', text: '补充空值守卫' },
              { id: 'throw_err', text: '显式抛出异常' },
            ],
          },
          button_list: [
            { text: '立即修复', style: 1, key: 'apply_fix' },
            { text: '暂不处理', style: 2, key: 'ignore' },
          ],
        },
      });
      assert.equal(cardNotify.ok, true);

      const sentCardFrame = sock.sentFrames.find((f) => f.cmd === 'aibot_send_msg' && f.body?.msgtype === 'template_card');
      const assignedTaskId = sentCardFrame?.body?.template_card?.task_id;
      assert.ok(Boolean(assignedTaskId));

      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_card_stranger' },
        body: {
          msgid: 'mev_stranger_1',
          aibotid: 'aib_ev_1',
          chattype: 'single',
          from: { userid: 'stranger_user' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: 'apply_fix',
              task_id: assignedTaskId,
            },
          },
        },
      });
      await flushAsync(40);
      assert.ok(!sock.sentFrames.some((f) => f.headers?.req_id === 'ev_card_stranger'));

      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_card_alex_1' },
        body: {
          msgid: 'mev_alex_1',
          aibotid: 'aib_ev_1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: 'apply_fix',
              task_id: assignedTaskId,
              selected_items: {
                selected_item: [
                  { question_key: 'fix_strategy', option_ids: { option_id: ['guard_null'] } },
                ],
              },
            },
          },
        },
      });
      await flushAsync(90);

      const updateCardFrame = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_card_alex_1',
      );
      assert.ok(Boolean(updateCardFrame));
      assert.equal(updateCardFrame.body.response_type, 'update_template_card');
      assert.equal(updateCardFrame.body.template_card.button_list[0].text, '✓ 立即修复');
      assert.equal(updateCardFrame.body.template_card.button_selection.disable, true);
      assert.equal(updateCardFrame.body.template_card.button_selection.selected_id, 'guard_null');

      const homeUserMsgs = sessionsDb.get('sess_home').messages.filter((m) => m.role === 'user').map((m) => m.content);
      const cardDispatchedPrompt = homeUserMsgs[homeUserMsgs.length - 1];
      assert.ok(
        cardDispatchedPrompt.includes('[企业微信模板卡片交互回调]')
        && cardDispatchedPrompt.includes('PR #402 发现潜在空指针（标签: PR-402）')
        && cardDispatchedPrompt.includes('立即修复')
        && cardDispatchedPrompt.includes('修复策略: 补充空值守卫'),
      );
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.markdown?.content?.includes('完成处理：')),
      );

      const wsCountBeforeConflict = FakeWebSocket.instances.length;
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_disc_1' },
        body: {
          msgid: 'mev_disc_1',
          aibotid: 'aib_ev_1',
          msgtype: 'event',
          event: { eventtype: 'disconnected_event' },
        },
      });
      sock.close(1000, 'kicked_by_new_connection');
      await flushAsync(80);

      assert.equal(FakeWebSocket.instances.length, wsCountBeforeConflict);
      const conflictSnap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(conflictSnap.channels[0].state, GATEWAY_STATE.CONFLICT);
      assert.equal(conflictSnap.channels[0].stateLabel, '异地抢占已暂停');
      assert.ok(host._state.hostCalls.some((c) => c.method === 'statusBar.update' && c.payload?.text === 'WeCom 连接冲突' && c.payload?.tone === 'warning'));
      assert.ok(host._state.hostCalls.some((c) => c.method === 'notifications.show' && c.payload?.title?.includes('连接被其他设备接管')));

      const retake = await svc.dispatchPanelRpc('wecom-bot.channel.connect', { id: created.id });
      assert.equal(retake.ok, true);
      await flushAsync(40);
      assert.equal(FakeWebSocket.instances.length, wsCountBeforeConflict + 1);
      const recoveredSnap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(recoveredSnap.channels[0].state, GATEWAY_STATE.ONLINE);
    } finally {
      await svc.stop();
    }
  });

  it('桌面主聊天同步开关（syncDesktopChat）：默认关闭消除串流，开启后常驻同步 Bot 内提问且不补发旧历史', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_710_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const sessionsDb = new Map([
      ['sess_home', {
        state: 'done',
        messages: [
          { id: 'm_init', role: 'assistant', content: '历史遗留问候（不应被补发）' },
        ],
      }],
    ]);
    let reqSeq = 0;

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
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_sync_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `企微回复：${text}` });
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
      followUpIntervalMs: 0,
      streamPollMs: 0,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_sync_1',
        secret: 'sec_sync_1',
        sessionMode: 'personal',
        allowedUsers: 'alex',
      });
      assert.equal(created.ok, true);
      await flushAsync();

      let snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snap.channels[0].effectiveOwnerId, '');
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snap.channels[0].effectiveOwnerId, 'alex');
      assert.equal(snap.channels[0].syncDesktopChat, false);
      const sock = FakeWebSocket.instances[0];
      const homeSess = sessionsDb.get('sess_home');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_wecom_1' },
        body: { msgid: 'msync_1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '手机发的第一问' } },
      });
      await flushAsync(50);

      clock += 10_000;
      homeSess.state = 'done';
      homeSess.messages.push(
        { id: 'u_desk_off', role: 'user', content: '电脑上直接问的私人草稿' },
        { id: 'a_desk_off', role: 'assistant', content: '电脑草稿的回复（开关关闭时绝不应推到企微）' },
      );
      const pushCountBeforeOff = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length;
      await svc.pollAsyncFollowUps();
      assert.equal(sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, pushCountBeforeOff);

      const turnOn = await svc.dispatchPanelRpc('wecom-bot.channel.update', {
        id: created.id,
        syncDesktopChat: true,
      });
      assert.equal(turnOn.ok, true);
      await svc.pollAsyncFollowUps();
      assert.equal(sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, pushCountBeforeOff);

      clock += 5 * 60 * 60 * 1000;
      homeSess.state = 'working';
      homeSess.messages.push(
        { id: 'u_desk_on_1', role: 'user', content: '帮我查一下网关连接池水位' },
        { id: 'a_desk_on_1', role: 'assistant', content: '正在检查半截…' },
      );
      await svc.pollAsyncFollowUps();
      assert.equal(sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, pushCountBeforeOff);

      homeSess.state = 'done';
      homeSess.messages[homeSess.messages.length - 1].content = '连接池当前活跃 12 / 100，一切正常。';
      await svc.pollAsyncFollowUps();

      const pushedDesktop1 = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg');
      assert.equal(pushedDesktop1.length, pushCountBeforeOff + 1);
      const syncedBody1 = pushedDesktop1[pushedDesktop1.length - 1].body?.markdown?.content || '';
      assert.ok(
        syncedBody1.includes('> 💬 **Bot 内提问**：帮我查一下网关连接池水位')
        && syncedBody1.includes('连接池当前活跃 12 / 100，一切正常。'),
      );

      await svc.pollAsyncFollowUps();
      assert.equal(sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, pushedDesktop1.length);

      homeSess.messages = [];
      await svc.pollAsyncFollowUps();
      homeSess.messages.push(
        { id: 'u_after_clear', role: 'user', content: '清空后的桌面第一问' },
        { id: 'a_after_clear', role: 'assistant', content: '清空后的桌面第一答' },
      );
      await svc.pollAsyncFollowUps();
      const afterClearFrames = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg');
      assert.equal(afterClearFrames.length, pushedDesktop1.length + 1);
      assert.ok(afterClearFrames[afterClearFrames.length - 1].body?.markdown?.content?.includes('清空后的桌面第一答'));

      await svc.dispatchPanelRpc('wecom-bot.channel.update', { id: created.id, syncDesktopChat: false });
      homeSess.messages.push(
        { id: 'u_desk_off_2', role: 'user', content: '关闭开关后的桌面提问' },
        { id: 'a_desk_off_2', role: 'assistant', content: '关闭开关后的桌面回复' },
      );
      await svc.pollAsyncFollowUps();
      assert.equal(sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length, afterClearFrames.length);
    } finally {
      await svc.stop();
    }
  });

  it('成员本地备注名（userAliases）、最近活跃目标与测试消息（sendTest）、以及超 20KB 流式无损代码块续篇衔接', async () => {
    assert.equal(sanitizeUserAlias('  张 三\n\t '), '张 三');
    assert.deepEqual(normalizeUserAliases({ u1: '  李四 ', u2: '   ' }), { u1: '李四' });

    const intro = '### 性能压测与完整补丁\n\n' + '前置分析说明段落，验证多字节中文字符切分无乱码。\n'.repeat(180);
    const codeBlock = '```ts\n' + Array.from({ length: 420 }, (_, i) => `export const metric_${i} = "采样数据行_${i}_保持完整不丢字";`).join('\n') + '\n```\n\n结尾总结。';
    const hugeMd = `${intro}\n${codeBlock}`;
    assert.ok(Buffer.byteLength(hugeMd, 'utf8') > 25_000);

    const split = splitStreamAndContinuation(hugeMd, { maxBytes: 20_000 });
    assert.equal(split.fitsSingle, false);
    assert.ok(Buffer.byteLength(split.streamHead, 'utf8') <= 20_000);
    assert.ok(split.streamHead.includes('### 性能压测与完整补丁') && split.streamHead.includes('后续部分已接续在下方消息中'));
    const headFenceCount = (split.streamHead.match(/^```/gm) || []).length;
    assert.equal(headFenceCount % 2, 0);
    assert.ok(split.remainder.startsWith('```ts\n') && split.remainder.endsWith('结尾总结。'));

    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_720_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const sessionsDb = new Map([
      ['sess_home', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready' }] }],
    ]);
    const renamedTabs = [];
    let tabSeq = 0;
    let reqSeq = 0;
    let nextReplyOverride = '';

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
        const id = `sess_ux_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'chat' && args[1] === 'rename') {
        renamedTabs.push({ session: args[3], name: args[5] });
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_ux_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: nextReplyOverride || `收到：${text.split('\n').pop()}` });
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
      followUpIntervalMs: 0,
      streamPollMs: 0,
    });
    await svc.start();

    try {
      const encUid = 'woDemo99887766554433221100abcdef';
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_ux_1',
        secret: 'sec_ux_1',
        sessionMode: 'shared',
        allowedUsers: encUid,
      });
      assert.equal(created.ok, true);
      await flushAsync();
      const sock = FakeWebSocket.instances[0];

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_ux_1' },
        body: { msgid: 'mux_1', chattype: 'single', from: { userid: encUid }, msgtype: 'text', text: { content: '未备注首问' } },
      });
      await flushAsync(50);

      const aliasRes = await svc.dispatchPanelRpc('wecom-bot.channel.setUserAlias', {
        id: created.id,
        userId: encUid,
        alias: '张三',
      });
      assert.equal(aliasRes.ok, true);
      assert.equal(aliasRes.alias, '张三');
      await flushAsync(20);
      assert.ok(renamedTabs.some((r) => r.session === 'sess_ux_1' && r.name === '企微 · 张三'));

      nextReplyOverride = hugeMd;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_ux_grp_huge' },
        body: {
          aibotid: 'aib_ux_1',
          msgid: 'mux_2',
          chattype: 'group',
          chatid: 'wr_arch_review',
          from: { userid: encUid },
          msgtype: 'text',
          text: { content: '输出完整压测补丁' },
        },
      });
      await flushAsync(80);
      nextReplyOverride = '';

      const grpUserPrompt = sessionsDb.get('sess_ux_2').messages.find((m) => m.role === 'user').content;
      assert.ok(grpUserPrompt.includes(`发言人: 张三 (userid: ${encUid})`));

      const closedStreamFrame = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_ux_grp_huge' && f.body?.stream?.finish === true,
      );
      assert.ok(
        Boolean(closedStreamFrame)
        && closedStreamFrame.body.stream.content.includes('### 性能压测与完整补丁')
        && Buffer.byteLength(closedStreamFrame.body.stream.content, 'utf8') <= 20_000,
      );
      const contPushFrames = sock.sentFrames.filter(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'wr_arch_review',
      );
      assert.ok(
        contPushFrames.length >= 1
        && contPushFrames[0].body.markdown.content.startsWith('*(续篇')
        && contPushFrames[contPushFrames.length - 1].body.markdown.content.includes('结尾总结。'),
      );

      const snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.deepEqual(snap.channels[0].userAliases, { [encUid]: '张三' });
      assert.deepEqual(
        snap.channels[0].recentTargets.slice(0, 2),
        ['group:wr_arch_review', `single:${encUid}`],
      );

      const testDefaultRecent = await svc.dispatchPanelRpc('wecom-bot.channel.sendTest', { id: created.id });
      assert.equal(testDefaultRecent.ok, true);
      assert.equal(testDefaultRecent.chatTarget, 'group:wr_arch_review');

      const testExplicit = await svc.dispatchPanelRpc('wecom-bot.channel.sendTest', {
        id: created.id,
        chatTarget: `single:${encUid}`,
      });
      assert.equal(testExplicit.ok, true);
      assert.ok(testExplicit.message.includes('张三'));
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === encUid && f.body?.markdown?.content?.includes('WeCom Bot 连通性测试消息')),
      );
    } finally {
      await svc.stop();
    }
  });

  it('转发图片/文件同时附带留言（双向到达乱序 + 慢速 CDN 下载）：自动合并为单轮「附件置顶 + 提问在下」派发且不遗留悬空流式气泡', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_780_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const rawKey = crypto.randomBytes(32);
    const aeskey = rawKey.toString('base64').replace(/=+$/, '');
    const encPngA = encryptWeComMedia(
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('FWD_SHOT_A')]),
      aeskey,
    );
    const encPngB = encryptWeComMedia(
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('FWD_SHOT_B')]),
      aeskey,
    );
    const urlA = makeEndpoint('https', 'cdn.wecom.local', '/fwd/shot-a.png');
    const urlB = makeEndpoint('https', 'cdn.wecom.local', '/fwd/shot-b.png');

    let mediaDownloadDelayMs = 90;
    const delayedMediaFetch = async (reqUrl) => {
      await flushAsync(mediaDownloadDelayMs);
      const buf = reqUrl === urlB ? encPngB : encPngA;
      return {
        ok: true,
        status: 200,
        headers: { get: () => '' },
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteLength + buf.byteOffset),
      };
    };

    const sessionsDb = new Map([
      ['sess_home', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready' }] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;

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
        const id = `sess_fwd_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare) || { state: 'done', messages: [] };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_fwd_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `合并回复 #${reqSeq}` });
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
      mediaFetch: delayedMediaFetch,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'fwd-inbox'),
      followUpIntervalMs: 0,
      streamPollMs: 0,
      inboundTextCoalesceMs: 80,
      inboundMediaCoalesceMs: 140,
      inboundPairSettleMs: 30,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_fwd_1',
        secret: 'sec_fwd_1',
        sessionMode: 'personal',
        allowedUsers: 'alex, alice, bob',
      });
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync(20);
      const sock = FakeWebSocket.instances[0];

      // 场景 1：转发图片先到（T=0ms，下载耗时 90ms），附带留言文本紧随其后（T=5ms，零下载耗时）：
      // 严禁文字超车先发给 Bot，且二者必须合并为单轮会话（图片路径置顶 + 提问紧随其后），前一个流式气泡原位闭合不悬空
      mediaDownloadDelayMs = 90;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_fwd_img_1' },
        body: {
          msgid: 'm_fwd_img_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'image',
          image: { url: urlA, aeskey },
        },
      });
      await flushAsync(5);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_fwd_txt_1' },
        body: {
          msgid: 'm_fwd_txt_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '在这边触发截图体检是不是不会生效' },
        },
      });
      await flushAsync(220);

      const homeUserTurns1 = sessionsDb.get('sess_home').messages.filter((m) => m.role === 'user');
      assert.equal(homeUserTurns1.length, 1, '转发图片+留言必须合并为 1 轮 Bot 调用而非拆成 2 轮');
      const prompt1 = homeUserTurns1[0].content;
      const imgPos1 = prompt1.indexOf('[企业微信发来图片]');
      const txtPos1 = prompt1.indexOf('在这边触发截图体检是不是不会生效');
      assert.ok(imgPos1 >= 0 && txtPos1 > imgPos1, '合并后的提示词中图片附件路径必须排在用户提问前面');
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_fwd_img_1' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('合并处理')),
        '先到的附件回调流式气泡必须正常 finish:true 收口，严禁永久转圈',
      );
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_fwd_txt_1' && f.body?.stream?.finish === true && f.body?.stream?.content === '合并回复 #1'),
        '最终回答在下方留言气泡原位收口输出',
      );

      // 场景 2：企微网关先推送轻量留言文本（T=0ms），转发图片稍晚到达（T=40ms，且下载耗时 160ms > inboundTextCoalesceMs=80ms）：
      // inboundInFlight 必须在下载期间冻结文本合并定时器，下载完成后仍合并为单轮且依然保证「图片在前 + 提问在后」
      mediaDownloadDelayMs = 160;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_fwd_txt_2' },
        body: {
          msgid: 'm_fwd_txt_2',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '帮我看下左边的灰色小弧形加载图标' },
        },
      });
      await flushAsync(40);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_fwd_img_2' },
        body: {
          msgid: 'm_fwd_img_2',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'image',
          image: { url: urlB, aeskey },
        },
      });
      await flushAsync(280);

      const homeUserTurns2 = sessionsDb.get('sess_home').messages.filter((m) => m.role === 'user');
      assert.equal(homeUserTurns2.length, 2, '文字先到、慢速图片后到时依然合并为单轮调用');
      const prompt2 = homeUserTurns2[1].content;
      const imgPos2 = prompt2.indexOf('[企业微信发来图片]');
      const txtPos2 = prompt2.indexOf('帮我看下左边的灰色小弧形加载图标');
      assert.ok(imgPos2 >= 0 && txtPos2 > imgPos2, '即使网关先推文字后推图片，合并后依然将图片附件置顶于提问之上');
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_fwd_txt_2' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('合并处理')),
      );
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_fwd_img_2' && f.body?.stream?.finish === true && f.body?.stream?.content === '合并回复 #2'),
      );

      // 场景 3：群聊不同发言人严格隔离（alice 发图后 bob 紧跟发言，绝不跨人误合并），且缓冲期内支持 /stop 取消
      mediaDownloadDelayMs = 20;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_grp_alice_img' },
        body: {
          aibotid: 'aib_fwd_1',
          msgid: 'm_grp_alice_img',
          chattype: 'group',
          chatid: 'wr_fwd_grp',
          from: { userid: 'alice', name: 'Alice' },
          msgtype: 'image',
          image: { url: urlA, aeskey },
        },
      });
      await flushAsync(35);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_grp_bob_txt' },
        body: {
          aibotid: 'aib_fwd_1',
          msgid: 'm_grp_bob_txt',
          chattype: 'group',
          chatid: 'wr_fwd_grp',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'text',
          text: { content: '我问另一个独立问题' },
        },
      });
      await flushAsync(200);

      const grpTurns = sessionsDb.get('sess_fwd_1').messages.filter((m) => m.role === 'user');
      assert.equal(grpTurns.length, 2, '群聊不同成员的消息严格分轮派发，绝不跨人混拼');

      const turnsBeforeStop = sessionsDb.get('sess_home').messages.filter((m) => m.role === 'user').length;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_buf_pending' },
        body: {
          msgid: 'm_buf_pending',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '发错了马上撤回中止' },
        },
      });
      await flushAsync(15);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_buf_stop' },
        body: {
          msgid: 'm_buf_stop',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'text',
          text: { content: '/stop' },
        },
      });
      await flushAsync(150);
      assert.equal(
        sessionsDb.get('sess_home').messages.filter((m) => m.role === 'user').length,
        turnsBeforeStop,
        '合并缓冲窗口内发送 /stop 立即取消尚未派发的消息',
      );
    } finally {
      await svc.stop();
    }
  });

  it('[Phase 1] enter_chat 欢迎卡片快捷按钮 + 未授权成员申请与 Owner 手机端一键审批加白（含 10 分钟防刷与非本人防伪造）+ 终态 <think> 折叠区 + 转发视频合并与出站 video 回传', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_800_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const wsDir = path.join(sandbox.tmpHome, 'p1-bot-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const mp4Plain = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x11, 0x22, 0x33, 0x44]);
    const outClipPath = path.join(wsDir, 'replay_fix.mp4');
    fs.writeFileSync(outClipPath, mp4Plain);

    const aeskey = crypto.randomBytes(32).toString('base64').replace(/=+$/, '');
    const encVid = encryptWeComMedia(mp4Plain, aeskey);
    const vidUrl = makeEndpoint('https', 'cdn.wecom.local', '/vid/crash_recording');

    const fakeMediaFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '' },
      arrayBuffer: async () => encVid.buffer.slice(encVid.byteOffset, encVid.byteOffset + encVid.byteLength),
    });

    const sessionsDb = new Map([
      ['sess_home', { state: 'done', messages: [{ id: 'm0', role: 'assistant', content: 'Ready' }] }],
    ]);
    let tabSeq = 0;
    let reqSeq = 0;
    let customTurnFn = null;

    const fakeRunCli = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { ok: true, code: 0, stdout: JSON.stringify({ bots: [{ id: 'b1', name: 'Coordinator', path: wsDir }] }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_home',
            workspaceSelector: `path:${wsDir}`,
            chats: [{ id: 'sess_home', title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const id = `sess_p1_${++tabSeq}`;
        sessionsDb.set(id, { state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: id }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare) || { state: 'done', messages: [] };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_p1_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        if (customTurnFn) {
          customTurnFn(sess, text, reqSeq);
        } else {
          sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `已处理(${bare})：${text.split('\n').pop()}` });
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            totalCount: 1,
            worktrees: [{ repo: 'orca-wecom-bot', branch: 'main', liveTerminalCount: 1, hasAttachedPty: true, preview: 'Phase 1 green' }],
          }),
          stderr: '',
        };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      runCli: fakeRunCli,
      mediaFetch: fakeMediaFetch,
      mediaInboxRoot: path.join(sandbox.tmpHome, 'p1-inbox'),
      followUpIntervalMs: 0,
      streamPollMs: 0,
      inboundTextCoalesceMs: 70,
      inboundMediaCoalesceMs: 120,
      inboundPairSettleMs: 25,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_p1_1',
        secret: 'sec_p1_1',
        sessionMode: 'personal',
        allowedUsers: 'alex, mallory',
      });
      assert.equal(created.ok, true);
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync(20);
      const sock = FakeWebSocket.instances[0];

      // 1) Owner 首次进入单聊触发 enter_chat -> aibot_respond_welcome_msg 下发带「💡 指令帮助 / 🧹 开启新对话 / 📊 运行状态」的欢迎卡片
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_welcome_owner' },
        body: {
          msgid: 'mev_wlc_1',
          aibotid: 'aib_p1_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'event',
          event: { eventtype: 'enter_chat' },
        },
      });
      await flushAsync(40);
      const ownerWelcome = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_welcome_msg' && f.headers?.req_id === 'ev_welcome_owner',
      );
      assert.ok(Boolean(ownerWelcome), '必须使用 aibot_respond_welcome_msg 响应 enter_chat 事件');
      assert.equal(ownerWelcome.body.msgtype, 'template_card');
      const ownerBtns = ownerWelcome.body.template_card.button_list.map((b) => b.key);
      assert.deepEqual(ownerBtns, ['__wecom_builtin:help', '__wecom_builtin:new', '__wecom_builtin:ps']);

      // 点击欢迎卡上的「📊 运行状态」快捷按钮：原位更新卡片按钮并直接推送 /ps 状态，不走模型会话
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_wlc_click_ps' },
        body: {
          msgid: 'mev_wlc_ps',
          aibotid: 'aib_p1_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: '__wecom_builtin:ps',
              task_id: ownerWelcome.body.template_card.task_id,
            },
          },
        },
      });
      await flushAsync(50);
      assert.ok(sock.sentFrames.some((f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_wlc_click_ps'));
      assert.ok(sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.markdown?.content?.includes('Phase 1 green')));

      // 2) 未授权同事 bob 触发 enter_chat：立即点亮面板 blockedSenders，并下发「🙋 申请访问权限」欢迎卡
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_welcome_bob' },
        body: {
          msgid: 'mev_wlc_bob',
          aibotid: 'aib_p1_1',
          chattype: 'single',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'event',
          event: { eventtype: 'enter_chat' },
        },
      });
      await flushAsync(40);
      let snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.ok(snap.channels[0].blockedSenders.includes('bob'), 'enter_chat 即刻记录未授权 userid 供桌面面板一键放行');
      const bobWelcome = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_welcome_msg' && f.headers?.req_id === 'ev_welcome_bob',
      );
      assert.equal(bobWelcome?.body?.template_card?.button_list?.[0]?.key, '__wecom_pair_req:apply');

      // bob 点击「🙋 申请访问权限」-> 向 Owner (single:alex) 推送一键审批卡片，并更新 bob 卡片状态
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_bob_apply_click' },
        body: {
          msgid: 'mev_bob_apply_1',
          aibotid: 'aib_p1_1',
          chattype: 'single',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: '__wecom_pair_req:apply',
              task_id: bobWelcome.body.template_card.task_id,
            },
          },
        },
      });
      await flushAsync(50);

      const approvalCards1 = sock.sentFrames.filter(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.msgtype === 'template_card',
      );
      assert.equal(approvalCards1.length, 1, '已向 Owner 手机端私聊推送 1 张白名单审批卡');
      const adminCard = approvalCards1[0].body.template_card;
      const approveKey = adminCard.button_list[0].key;
      assert.equal(approveKey, '__wecom_pair_admin:approve:bob');

      // 10 分钟冷却窗口内 bob 再发 `/apply 李四`：不重复向 Owner 刷第 2 张卡，但自动记忆备注名「李四」且回复仍含“白名单”
      clock += 30_000;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_apply_note' },
        body: {
          msgid: 'm_bob_note_1',
          chattype: 'single',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'text',
          text: { content: '/apply 李四' },
        },
      });
      await flushAsync(40);
      const approvalCardsAfterCooldown = sock.sentFrames.filter(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.msgtype === 'template_card',
      );
      assert.equal(approvalCardsAfterCooldown.length, 1, '10 分钟冷却期内零重复打扰 Owner');
      assert.ok(sock.sentFrames.some((f) => f.headers?.req_id === 'cb_bob_apply_note' && f.body?.stream?.content?.includes('白名单')));

      // 安全边界：另一名已授权但非 Owner 的成员 mallory 伪造审批回调事件，必须被严格拒绝！
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_mallory_forge_approve' },
        body: {
          msgid: 'mev_mallory_forge',
          aibotid: 'aib_p1_1',
          chattype: 'single',
          from: { userid: 'mallory', name: 'Mallory' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: approveKey,
              task_id: adminCard.task_id,
            },
          },
        },
      });
      await flushAsync(40);
      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.ok(!snap.channels[0].allowedUsers.includes('bob'), '非 Owner 成员严禁越权批准白名单');

      // Owner alex 在手机企微点击「✅ 批准加入白名单」：自动放行 bob、写入备注名「李四」、原位更新审批卡并主动通知 bob
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_alex_approve_bob' },
        body: {
          msgid: 'mev_alex_approve',
          aibotid: 'aib_p1_1',
          chattype: 'single',
          from: { userid: 'alex', name: 'Alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: approveKey,
              task_id: adminCard.task_id,
            },
          },
        },
      });
      await flushAsync(70);

      snap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.ok(snap.channels[0].allowedUsers.includes('bob'), 'Owner 手机端点击批准后 bob 立即进入白名单');
      assert.equal(snap.channels[0].userAliases.bob, '李四', '申请时填写的备注名自动同步至成员别名表');
      assert.ok(!snap.channels[0].blockedSenders.includes('bob'));
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_alex_approve_bob' && f.body?.template_card?.main_title?.title?.includes('已批准')),
      );
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'bob' && f.body?.markdown?.content?.includes('访问申请已获批准')),
      );

      // 3) 获批后的 bob 转发加密录屏视频 (video) + 留言提问：自动合并为单轮「视频路径置顶 + 提问在下」，
      // 且助手带工具调用与 [[wecom:video:...]] 回传时，终态流式气泡携带原生 <think>...</think> 折叠区并回传 video 素材！
      customTurnFn = (sess) => {
        sess.messages.push({
          id: 'a_vid_think_1',
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '读取录屏帧并核对修复前后交互' },
            { type: 'tool_use', name: 'Read' },
            { type: 'tool_use', name: 'Bash' },
            { type: 'text', text: `录屏根因已定位并修复，回放如下：\n[[wecom:video:${outClipPath}]]` },
          ],
        });
      };

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_vid_1' },
        body: {
          msgid: 'm_bob_vid_1',
          chattype: 'single',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'video',
          video: { url: vidUrl, aeskey },
        },
      });
      await flushAsync(10);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_txt_1' },
        body: {
          msgid: 'm_bob_txt_1',
          chattype: 'single',
          from: { userid: 'bob', name: 'Bob' },
          msgtype: 'text',
          text: { content: '帮我看看这段崩溃录屏' },
        },
      });
      await flushAsync(240);
      customTurnFn = null;

      const bobTab = sessionsDb.get('sess_p1_1');
      const bobUserMsgs = bobTab.messages.filter((m) => m.role === 'user');
      assert.equal(bobUserMsgs.length, 1, '转发视频 + 附带文字留言合并为单轮派发');
      assert.ok(
        bobUserMsgs[0].content.includes('发言人: 李四 (userid: bob)')
        && bobUserMsgs[0].content.indexOf('[企业微信发来视频]') < bobUserMsgs[0].content.indexOf('帮我看看这段崩溃录屏'),
      );

      const finalThinkStream = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'cb_bob_txt_1' && f.body?.stream?.finish === true,
      );
      assert.ok(Boolean(finalThinkStream));
      const finalStreamContent = finalThinkStream.body.stream.content;
      assert.ok(
        finalStreamContent.startsWith('<think>\n')
        && finalStreamContent.includes('已完成 2 步工具调用：Read → Bash')
        && finalStreamContent.includes('读取录屏帧并核对修复前后交互')
        && finalStreamContent.includes('</think>\n录屏根因已定位并修复，回放如下：'),
        `终态流式消息应包含闭合 <think> 思考折叠块与正文，实际: ${finalStreamContent}`,
      );

      const lastUploaded = sock.uploadedMedia[sock.uploadedMedia.length - 1];
      assert.equal(lastUploaded?.type, 'video', '[[wecom:video:*.mp4]] 应以原生 video 类型分片上传');
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'bob' && f.body?.msgtype === 'video'),
      );
    } finally {
      await svc.stop();
    }
  });
});
