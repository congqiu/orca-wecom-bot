import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import {
  CONTROL_CARD_KEYS,
  humanizeAutomationSchedule,
  parseChatsCommandArg,
  parseCronAddSpec,
  parseCronCommandArg,
  resolveTargetAutomation,
  resolveTargetChatSession,
} from '../src/orca-control.mjs';
import { WeComBotService } from '../src/worker.mjs';
import {
  FakeWebSocket, createFakeOrcaHost, flushAsync, setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-p2-test-');
after(() => sandbox.cleanup());

describe('Phase 2：手机端会话切换 (/chats) 与定时自动化管控 (/cron) 全链路测试', () => {
  test('orca-control.mjs 纯函数：会话/定时任务指令解析、RRULE 中文周期人性化与模糊匹配防歧义', () => {
    assert.deepEqual(parseChatsCommandArg(''), { action: 'list' });
    assert.deepEqual(parseChatsCommandArg('home'), { action: 'home' });
    assert.deepEqual(parseChatsCommandArg('new 线上死锁排查'), { action: 'new', title: '线上死锁排查' });
    assert.deepEqual(parseChatsCommandArg('rename 网关重构'), { action: 'rename', title: '网关重构' });
    assert.deepEqual(parseChatsCommandArg('2'), { action: 'switch', target: '2' });
    assert.deepEqual(parseChatsCommandArg('switch sess_abc'), { action: 'switch', target: 'sess_abc' });

    const sampleSessions = [
      { index: 1, bareId: 'sess_home', sessionId: 'orca_session_id:sess_home', title: 'Home Chat', isHome: true },
      { index: 2, bareId: 'sess_perf_01', sessionId: 'orca_session_id:sess_perf_01', title: '网关压测分析', isHome: false },
      { index: 3, bareId: 'sess_perf_02', sessionId: 'orca_session_id:sess_perf_02', title: '网关压测复盘', isHome: false },
    ];
    assert.equal(resolveTargetChatSession(sampleSessions, 'home').session?.bareId, 'sess_home');
    assert.equal(resolveTargetChatSession(sampleSessions, '#2').session?.bareId, 'sess_perf_01');
    assert.equal(resolveTargetChatSession(sampleSessions, '复盘').session?.bareId, 'sess_perf_02');
    const ambigPrefix = resolveTargetChatSession(sampleSessions, 'sess_perf');
    assert.equal(ambigPrefix.ok, false);
    assert.equal(ambigPrefix.ambiguous, true);

    assert.equal(humanizeAutomationSchedule('FREQ=HOURLY'), '每小时');
    assert.equal(humanizeAutomationSchedule('FREQ=DAILY;BYHOUR=9;BYMINUTE=5'), '每天 09:05');
    assert.equal(
      humanizeAutomationSchedule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30', 'Asia/Shanghai'),
      '工作日 09:30 (Asia/Shanghai)',
    );
    assert.equal(humanizeAutomationSchedule('FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=18;BYMINUTE=0'), '每周一、周四 18:00');

    const dailySpec = parseCronAddSpec('daily@09:05 | 晨间构建巡检 | 检查最新 CI 状态');
    assert.equal(dailySpec.ok, true);
    assert.deepEqual(dailySpec.spec.triggerFlags, ['--trigger', 'daily', '--time', '09:05']);
    assert.equal(dailySpec.spec.provider, 'codex');

    const weekdayClaudeSpec = parseCronAddSpec('weekdays@18:30 ｜ 工作日 PR 汇总 ｜ 汇总待审 PR 并用 wecom_notify 汇报 ｜ claude');
    assert.equal(weekdayClaudeSpec.ok, true);
    assert.deepEqual(weekdayClaudeSpec.spec.triggerFlags, ['--trigger', 'weekdays', '--time', '18:30']);
    assert.equal(weekdayClaudeSpec.spec.provider, 'claude');

    const weeklySpec = parseCronAddSpec('weekly@周一,10:00 | 周一例会前巡检 | 汇总上周故障单');
    assert.equal(weeklySpec.ok, true);
    assert.deepEqual(weeklySpec.spec.triggerFlags, ['--trigger', 'weekly', '--day', '1', '--time', '10:00']);

    const hourlyOffsetSpec = parseCronAddSpec('hourly@30 | 半点探针 | 检查存活');
    assert.equal(hourlyOffsetSpec.ok, true);
    assert.deepEqual(hourlyOffsetSpec.spec.triggerFlags, ['--trigger', '30 * * * *']);

    assert.equal(parseCronAddSpec('daily@25:99 | 非法时间 | 测试').ok, false);
    assert.equal(parseCronAddSpec('缺少分隔符').ok, false);

    assert.deepEqual(parseCronCommandArg(''), { action: 'list' });
    assert.deepEqual(parseCronCommandArg('run 1'), { action: 'run', target: '1' });
    assert.deepEqual(parseCronCommandArg('pause auto_1'), { action: 'pause', target: 'auto_1' });
    assert.deepEqual(parseCronCommandArg('resume #2'), { action: 'resume', target: '#2' });
    assert.deepEqual(parseCronCommandArg('runs 1'), { action: 'runs', target: '1' });
    assert.deepEqual(parseCronCommandArg('rm 2'), { action: 'remove', target: '2' });

    const sampleAutos = [
      { index: 1, id: 'auto_daily_01', name: '晨间巡检' },
      { index: 2, id: 'auto_weekly_02', name: '周度压测' },
    ];
    assert.equal(resolveTargetAutomation(sampleAutos, '2').automation?.id, 'auto_weekly_02');
    assert.equal(resolveTargetAutomation(sampleAutos, 'auto_daily').automation?.id, 'auto_daily_01');
    assert.equal(resolveTargetAutomation(sampleAutos, '压测').automation?.id, 'auto_weekly_02');
  });

  test('端到端：/chats 会话列表与交互卡片切换（含 syncDesktopChat 防历史重放、新建/重命名/切回主聊天）+ /cron 定时任务全生命周期与卡片操控 + 非本人严格门禁', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_820_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });
    const botWsPath = '/Users/demo/orca/coordinator-hub';

    const sessionsDb = new Map([
      ['sess_home', {
        title: 'Home Chat',
        isHome: true,
        state: 'done',
        messages: [{ id: 'mh_0', role: 'assistant', content: '主聊天就绪' }],
      }],
      ['sess_perf', {
        title: '网关压测专项',
        isHome: false,
        state: 'done',
        messages: [
          { id: 'mp_1', role: 'user', content: '桌面历史提问：分析 P99 尖刺' },
          { id: 'mp_2', role: 'assistant', content: '桌面历史结论：ALPN 握手回退导致首包延迟（不应在切换时被重放）' },
        ],
      }],
    ]);

    const automationsDb = [
      {
        id: 'auto_9f8811aa',
        name: '晨间构建巡检',
        prompt: '检查最新构建状态并通过 wecom_notify 推送摘要',
        agentId: 'codex',
        rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
        timezone: 'Asia/Shanghai',
        enabled: true,
        nextRunAt: clock + 3600_000,
      },
      {
        id: 'auto_7c2200bb',
        name: '每小时死锁扫描',
        prompt: '扫描活跃终端阻塞堆栈',
        agentId: 'claude',
        rrule: 'FREQ=HOURLY',
        timezone: 'Asia/Shanghai',
        enabled: false,
        nextRunAt: 0,
      },
    ];
    const runsDb = [
      {
        id: 'run_001',
        automationId: 'auto_9f8811aa',
        title: '晨间构建巡检 #12',
        status: 'completed',
        trigger: 'scheduled',
        startedAt: clock - 1800_000,
        usage: { totalTokens: 14_250 },
        outputSnapshot: {
          format: 'plain_text',
          content: '三平台 Node 22 CI 构建全部绿灯，token=sec_p2_secret 已自动脱敏校验。',
          capturedAt: clock - 1790_000,
          truncated: false,
        },
      },
    ];

    const cliLog = [];
    let launchSeq = 0;
    let reqSeq = 0;

    const fakeRunCli = async (args) => {
      cliLog.push(args);
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ bots: [{ id: 'b1', name: 'Coordinator', path: botWsPath }] }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const chats = [...sessionsDb.entries()].map(([id, s]) => ({
          id,
          title: s.title,
          isHome: Boolean(s.isHome),
        }));
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_home',
            workspaceSelector: `path:${botWsPath}`,
            chats,
          }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const newId = `sess_new_${++launchSeq}`;
        sessionsDb.set(newId, { title: newId, isHome: false, state: 'done', messages: [] });
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: newId }), stderr: '' };
      }
      if (args[0] === 'chat' && args[1] === 'rename') {
        const sid = args[args.indexOf('--session') + 1];
        const name = args[args.indexOf('--name') + 1];
        const hit = sessionsDb.get(sid);
        if (hit) hit.title = name;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const sess = sessionsDb.get(bare);
        if (!sess) return { ok: false, code: 1, stdout: '', stderr: 'session not found' };
        return { ok: true, code: 0, stdout: JSON.stringify({ state: sess.state, messages: sess.messages }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const bare = args[2].replace(/^orca_session_id:/, '');
        const text = args[3];
        const sess = sessionsDb.get(bare);
        const rid = `rq_p2_${++reqSeq}`;
        sess.messages.push({ id: `u_${reqSeq}`, role: 'user', content: text });
        sess.messages.push({ id: `a_${reqSeq}`, role: 'assistant', content: `[${bare}] 收到：${text}` });
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: rid }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      if (args[0] === 'automations' && args[1] === 'list') {
        return { ok: true, code: 0, stdout: JSON.stringify({ automations: automationsDb }), stderr: '' };
      }
      if (args[0] === 'automations' && args[1] === 'run') {
        const id = args[args.indexOf('--id') + 1];
        const hit = automationsDb.find((a) => a.id === id);
        if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'automation not found' };
        const newRun = {
          id: `run_manual_${runsDb.length + 1}`,
          automationId: hit.id,
          title: `${hit.name} (手动)`,
          status: 'dispatched',
          trigger: 'manual',
          startedAt: clock,
        };
        runsDb.unshift(newRun);
        return { ok: true, code: 0, stdout: JSON.stringify({ run: newRun }), stderr: '' };
      }
      if (args[0] === 'automations' && args[1] === 'edit') {
        const id = args[args.indexOf('--id') + 1];
        const hit = automationsDb.find((a) => a.id === id);
        if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'automation not found' };
        if (args.includes('--enabled')) hit.enabled = true;
        if (args.includes('--disabled')) hit.enabled = false;
        return { ok: true, code: 0, stdout: JSON.stringify({ automation: hit }), stderr: '' };
      }
      if (args[0] === 'automations' && args[1] === 'runs') {
        const idIdx = args.indexOf('--id');
        const filterId = idIdx >= 0 ? args[idIdx + 1] : '';
        const rows = filterId ? runsDb.filter((r) => r.automationId === filterId) : runsDb;
        return { ok: true, code: 0, stdout: JSON.stringify({ runs: rows }), stderr: '' };
      }
      if (args[0] === 'automations' && args[1] === 'create') {
        const getFlag = (name) => {
          const i = args.indexOf(name);
          return i >= 0 ? args[i + 1] : '';
        };
        const created = {
          id: `auto_created_${automationsDb.length + 1}`,
          name: getFlag('--name'),
          prompt: getFlag('--prompt'),
          agentId: getFlag('--provider') || 'codex',
          rrule: `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30`,
          workspaceId: getFlag('--workspace'),
          enabled: true,
          nextRunAt: clock + 7200_000,
        };
        automationsDb.push(created);
        return { ok: true, code: 0, stdout: JSON.stringify({ automation: created }), stderr: '' };
      }
      if (args[0] === 'automations' && args[1] === 'remove') {
        const id = args[args.indexOf('--id') + 1];
        const idx = automationsDb.findIndex((a) => a.id === id);
        if (idx >= 0) automationsDb.splice(idx, 1);
        return { ok: true, code: 0, stdout: JSON.stringify({ removed: true, id }), stderr: '' };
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
        botId: 'aib_p2_1',
        secret: 'sec_p2_secret',
        sessionMode: 'personal',
        syncDesktopChat: true,
        allowedUsers: 'alex, alice',
      });
      assert.equal(created.ok, true);
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync(20);
      const sock = FakeWebSocket.instances[0];

      // 1) 安全门禁：非本人私聊 (alice) 与群聊调用 /chats 或 /cron 必须严格拦截，绝不泄露主机会话标题或定时任务
      for (const [reqId, body] of [
        ['cb_alice_chats_deny', { msgid: 'mp2_d1', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: '/chats' } }],
        ['cb_alice_cron_deny', { msgid: 'mp2_d2', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: '/cron' } }],
        ['cb_grp_cron_deny', { aibotid: 'aib_p2_1', msgid: 'mp2_d3', chattype: 'group', chatid: 'wr_p2', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/cron' } }],
      ]) {
        sock.emitServerFrame({ cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body });
      }
      await flushAsync(50);
      for (const reqId of ['cb_alice_chats_deny', 'cb_alice_cron_deny', 'cb_grp_cron_deny']) {
        const denyContent = sock.sentFrames.find((f) => f.headers?.req_id === reqId && f.body?.stream?.finish === true)?.body?.stream?.content || '';
        assert.ok(
          denyContent.includes('个人分身') && !denyContent.includes('网关压测专项') && !denyContent.includes('晨间构建巡检'),
          `${reqId} 必须拦截且不泄露任何会话或定时任务名称`,
        );
      }

      // 2) Owner 发送 `/chats`：返回会话列表流式回复 + 下拉选择模板卡片
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_owner_chats_list' },
        body: { msgid: 'mp2_c1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/chats' } },
      });
      await flushAsync(60);

      const chatsListStream = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_owner_chats_list' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(chatsListStream.includes('Home Chat') && chatsListStream.includes('网关压测专项'));

      const chatsSelectorFrame = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.template_card?.button_selection?.question_key === CONTROL_CARD_KEYS.CHATS_QUESTION_KEY,
      );
      assert.ok(Boolean(chatsSelectorFrame), '必须下发企业微信原生下拉会话选择卡');

      // Owner 在手机卡片下拉选中 `sess_perf` 并点击「🔄 切换到所选会话」
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_chats_switch_perf' },
        body: {
          msgid: 'mev_p2_sw1',
          aibotid: 'aib_p2_1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: CONTROL_CARD_KEYS.CHATS_SWITCH,
              task_id: chatsSelectorFrame.body.template_card.task_id,
              selected_items: {
                selected_item: [
                  { question_key: CONTROL_CARD_KEYS.CHATS_QUESTION_KEY, option_ids: { option_id: ['sess_perf'] } },
                ],
              },
            },
          },
        },
      });
      await flushAsync(60);
      assert.ok(sock.sentFrames.some((f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_chats_switch_perf'));
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.markdown?.content?.includes('已切换到会话 **#2 网关压测专项**') && f.body?.markdown?.content?.includes('ALPN 握手回退')),
        '切换后自动展示目标会话最新上下文预览',
      );

      // 关键不变量：即使开启了 syncDesktopChat，切换到已有历史记录的 sess_perf 后首次巡检仅打基线，绝不把旧历史刷屏补发到企微！
      const pushCountBeforePoll = sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length;
      await svc.pollAsyncFollowUps();
      assert.equal(
        sock.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length,
        pushCountBeforePoll,
        '切换到已有历史记录的桌面标签页后零历史消息误重放',
      );

      // 切换后在企微直接提问：必须发送到 sess_perf 而非 sess_home
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_ask_in_perf' },
        body: { msgid: 'mp2_c2', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '继续跟进压测指标' } },
      });
      await flushAsync(60);
      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_ask_in_perf' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('[sess_perf] 收到：继续跟进压测指标')),
      );
      assert.equal(sessionsDb.get('sess_home').messages.length, 1, '主聊天 Home Chat 未被写入分流话题');

      // 新建会话 `/chats new 紧急故障排查` -> 重命名 `/chats rename 线上网关排障` -> `/chats home` 切回主聊天
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_chats_new' },
        body: { msgid: 'mp2_c3', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/chats new 紧急故障排查' } },
      });
      await flushAsync(60);
      assert.equal(sessionsDb.get('sess_new_1')?.title, '企微 · 紧急故障排查');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_chats_rename' },
        body: { msgid: 'mp2_c4', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/chats rename 线上网关排障' } },
      });
      await flushAsync(50);
      assert.equal(sessionsDb.get('sess_new_1')?.title, '线上网关排障');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_chats_home' },
        body: { msgid: 'mp2_c5', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/chats home' } },
      });
      await flushAsync(50);
      assert.ok(
        sock.sentFrames.some((f) => f.headers?.req_id === 'cb_chats_home' && f.body?.stream?.finish === true && f.body?.stream?.content?.includes('已切回主聊天') && f.body?.stream?.content?.includes('sess_home')),
      );

      // 3) Owner 发送 `/cron`：展示定时自动化列表 + 推送操作卡片（含默认预选项免展开下拉直接点击「▶️ 立即运行」+ 切换暂停/启用）
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cron_list' },
        body: { msgid: 'mp2_cr1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/cron' } },
      });
      await flushAsync(60);
      const cronListStream = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_cron_list' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(cronListStream.includes('晨间构建巡检') && cronListStream.includes('每天 09:00') && cronListStream.includes('每小时死锁扫描'));

      const cronCardFrame = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.template_card?.button_selection?.question_key === CONTROL_CARD_KEYS.CRON_QUESTION_KEY,
      );
      assert.ok(Boolean(cronCardFrame), '必须下发定时任务快捷控制台卡片');

      // 不传 selected_items 直接点击卡片「▶️ 立即运行」：自动回退读取卡片预选的默认任务 #1 (auto_9f8811aa) 并触发执行
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_cron_run_default' },
        body: {
          msgid: 'mev_p2_cr_run',
          aibotid: 'aib_p2_1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: CONTROL_CARD_KEYS.CRON_RUN,
              task_id: cronCardFrame.body.template_card.task_id,
            },
          },
        },
      });
      await flushAsync(60);
      assert.equal(runsDb[0].automationId, 'auto_9f8811aa');
      assert.equal(runsDb[0].trigger, 'manual');
      assert.ok(
        sock.sentFrames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.chatid === 'alex' && f.body?.markdown?.content?.includes('已触发定时任务 **#1 晨间构建巡检**')),
      );

      // 命令行恢复启用 #2 (`/cron resume 2`)、查询记录 (`/cron runs 1`，验证输出中 secret 自动脱敏)、创建新任务 (`/cron add`) 与删除 (`/cron rm 2`)
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cron_resume_2' },
        body: { msgid: 'mp2_cr2', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/cron resume 2' } },
      });
      await flushAsync(50);
      assert.equal(automationsDb[1].enabled, true);

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cron_runs_1' },
        body: { msgid: 'mp2_cr3', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/cron runs 1' } },
      });
      await flushAsync(50);
      const runsStream = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_cron_runs_1' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(runsStream.includes('14,250 tok') && !runsStream.includes('sec_p2_secret'), '运行记录展示 Token 用量并自动擦除泄露凭据');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cron_add' },
        body: {
          msgid: 'mp2_cr4',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'text',
          text: { content: '/cron add weekdays@09:30 | 工作日 PR 巡检 | 汇总待审 PR 并用 wecom_notify 汇报 | claude' },
        },
      });
      await flushAsync(60);
      const createCall = cliLog.find((c) => c[0] === 'automations' && c[1] === 'create');
      assert.ok(Boolean(createCall));
      assert.ok(
        createCall.includes('--trigger')
        && createCall.includes('weekdays')
        && createCall.includes('--time')
        && createCall.includes('09:30')
        && createCall.includes('--provider')
        && createCall.includes('claude')
        && createCall.includes('--workspace')
        && createCall.includes(`path:${botWsPath}`),
        `automations create 必须自动绑定当前 Bot 工作区与 provider，实际参数: ${JSON.stringify(createCall)}`,
      );

      const countBeforeRm = automationsDb.length;
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cron_rm' },
        body: { msgid: 'mp2_cr5', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/cron rm 2' } },
      });
      await flushAsync(50);
      assert.equal(automationsDb.length, countBeforeRm - 1);
    } finally {
      await svc.stop();
    }
  });
});
