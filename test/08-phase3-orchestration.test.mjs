import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import {
  ORCHESTRATION_CARD_KEYS,
  buildDecisionGateCard,
  buildWorkersControlCard,
  classifyWorkerAgentWait,
  encodeGateIdForEventKey,
  inspectOrcaWorker,
  listOrcaDecisionGates,
  normalizeGateOptions,
  parseGateCardEventKey,
  parseGatesCommandArg,
  parseWorkersCommandArg,
  readOrcaWorkerOutput,
  releaseOrcaWorker,
  resolveOrcaDecisionGate,
  resolveTargetDecisionGate,
  resolveTargetWorker,
  stopOrcaWorker,
} from '../src/orca-orchestration.mjs';
import {
  sliceCodePoints,
  tailCodePoints,
} from '../src/sanitize.mjs';
import {
  WeComBotService,
  buildConsoleCardAckUpdate,
  buildHelpMarkdown,
  parseInboundSlash,
} from '../src/worker.mjs';
import {
  FakeWebSocket,
  createFakeOrcaHost,
  flushAsync,
  setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-p3-test-');
after(() => sandbox.cleanup());

function hasLoneSurrogate(str) {
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('Phase 3：手机端编排决策门禁审批 (/gates + 后台主动推卡) 与子 Worker 观测管控 (/workers) 全链路测试', () => {
  test('orca-orchestration.mjs 纯函数：斜杠指令解析、门禁候选项归一化、agentWait 三态契约、Emoji 码点无损截断与企微卡片线规洁净度', () => {
    assert.deepEqual(parseInboundSlash('/gates'), { kind: 'gates', arg: '' });
    assert.deepEqual(parseInboundSlash('@Orca /gate approve 1 继续推进'), { kind: 'gates', arg: 'approve 1 继续推进' });
    assert.deepEqual(parseInboundSlash('/workers active'), { kind: 'workers', arg: 'active' });
    assert.deepEqual(parseInboundSlash('/worker read 2 50'), { kind: 'workers', arg: 'read 2 50' });

    const ownerHelp = buildHelpMarkdown({ sessionMode: 'personal', canUseOwnerTools: true });
    const sharedHelp = buildHelpMarkdown({ sessionMode: 'shared', canUseOwnerTools: false });
    assert.ok(ownerHelp.includes('/gates') && ownerHelp.includes('/workers'));
    assert.ok(!sharedHelp.includes('/gates') && !sharedHelp.includes('/workers'));

    assert.deepEqual(normalizeGateOptions('["方案 A：全量发布", "方案 B：5% 灰度"]'), ['方案 A：全量发布', '方案 B：5% 灰度']);
    assert.deepEqual(normalizeGateOptions('回滚旧版 | 保持观察 ｜ 扩容节点'), ['回滚旧版', '保持观察', '扩容节点']);
    assert.deepEqual(normalizeGateOptions([{ label: '同意' }, { text: '拒绝' }]), ['同意', '拒绝']);
    assert.deepEqual(normalizeGateOptions(''), []);

    assert.deepEqual(parseGatesCommandArg(''), { action: 'list', includeResolved: false });
    assert.deepEqual(parseGatesCommandArg('all'), { action: 'list', includeResolved: true });
    assert.deepEqual(parseGatesCommandArg('approve 1 压测已绿灯'), {
      action: 'approve',
      target: '1',
      resolution: 'Approved: 压测已绿灯',
    });
    assert.deepEqual(parseGatesCommandArg('reject gate_99 峰值期间禁止变更'), {
      action: 'reject',
      target: 'gate_99',
      resolution: 'Rejected: 峰值期间禁止变更',
    });
    assert.deepEqual(parseGatesCommandArg('resolve #2 采用双写迁移方案'), {
      action: 'resolve',
      target: '#2',
      resolution: '采用双写迁移方案',
    });
    assert.deepEqual(parseGatesCommandArg('resolve 1'), { action: 'missing_resolution', target: '1' });
    assert.deepEqual(parseGatesCommandArg('approve'), { action: 'missing_target', verb: 'approve' });

    assert.deepEqual(parseWorkersCommandArg(''), { action: 'list', terminalState: '' });
    assert.deepEqual(parseWorkersCommandArg('active'), { action: 'list', terminalState: 'active' });
    assert.deepEqual(parseWorkersCommandArg('list reclaimable'), { action: 'list', terminalState: 'reclaimable' });
    assert.equal(parseWorkersCommandArg('list invalid_foo').action, 'invalid_state');
    assert.deepEqual(parseWorkersCommandArg('read 1 45'), { action: 'read', target: '1', limit: 45 });
    assert.deepEqual(parseWorkersCommandArg('show ctx_01'), { action: 'show', target: 'ctx_01' });
    assert.deepEqual(parseWorkersCommandArg('2'), { action: 'show', target: '2' });
    assert.deepEqual(parseWorkersCommandArg('stop ctx_01'), { action: 'stop', target: 'ctx_01' });
    assert.deepEqual(parseWorkersCommandArg('release #2'), { action: 'release', target: '#2' });
    assert.deepEqual(parseWorkersCommandArg('stop'), { action: 'missing_target', verb: 'stop' });

    // 严格校验 worker-show observation.agentWait 三态语义：unknown / none / waiting 绝不混同
    assert.equal(classifyWorkerAgentWait(undefined).status, 'unknown');
    assert.equal(classifyWorkerAgentWait({}).status, 'unknown');
    assert.equal(classifyWorkerAgentWait({ status: 'ok' }).status, 'unknown');
    assert.equal(classifyWorkerAgentWait({ agentWait: null }).status, 'none');
    const waitingState = classifyWorkerAgentWait({
      agentWait: { source: 'claude_hook', reason: 'Allow git push --force?' },
    });
    assert.equal(waitingState.status, 'waiting');
    assert.ok(waitingState.label.includes('Allow git push --force?') && waitingState.label.includes('claude_hook'));

    const sampleGates = [
      { index: 1, id: 'gate_mig_01', taskId: 'task_db', question: '是否执行生产索引变更？', options: [] },
      { index: 2, id: 'gate_mig_02', taskId: 'task_api', question: '选择 API 兼容策略', options: ['v1+v2 双栈', '仅 v2'] },
    ];
    assert.equal(resolveTargetDecisionGate(sampleGates, '#2').gate?.id, 'gate_mig_02');
    assert.equal(resolveTargetDecisionGate(sampleGates, 'task_db').gate?.id, 'gate_mig_01');
    assert.equal(resolveTargetDecisionGate(sampleGates, 'API 兼容').gate?.id, 'gate_mig_02');
    assert.equal(resolveTargetDecisionGate(sampleGates, 'gate_mig').ambiguous, true);

    const sampleWorkers = [
      { index: 1, dispatchId: 'ctx_alpha_1', shortId: 'ctx_alpha_1', taskId: 'task_lint', terminalState: 'active', terminalHandle: 'term_w1' },
      { index: 2, dispatchId: 'ctx_alpha_2', shortId: 'ctx_alpha_2', taskId: 'task_test', terminalState: 'reclaimable', terminalHandle: 'term_w2' },
    ];
    assert.equal(resolveTargetWorker(sampleWorkers, '1').worker?.dispatchId, 'ctx_alpha_1');
    assert.equal(resolveTargetWorker(sampleWorkers, 'task_test').worker?.dispatchId, 'ctx_alpha_2');
    assert.equal(resolveTargetWorker(sampleWorkers, 'term_w1').worker?.dispatchId, 'ctx_alpha_1');
    assert.equal(resolveTargetWorker(sampleWorkers, 'ctx_alpha').ambiguous, true);

    // 校验 Emoji 代理对码点安全截断（绝不产生半个 UTF-16 孤立代理码元）与超长非 ASCII gateId 摘要令牌
    const emojiBurst = '🚀'.repeat(40);
    for (let n = 1; n <= 35; n++) {
      assert.equal(hasLoneSurrogate(sliceCodePoints(emojiBurst, n)), false);
      assert.equal(hasLoneSurrogate(tailCodePoints(emojiBurst, n)), false);
    }
    const cjkGateId = `gate_${'核心网关灰度审批门禁'.repeat(6)}`;
    const encodedLong = encodeGateIdForEventKey(cjkGateId, 96);
    assert.equal(encodedLong.truncated, true);
    assert.ok(encodedLong.keySuffix.startsWith('~') && encodedLong.keySuffix.length === 25);
    const parsedLongKey = parseGateCardEventKey(`${ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX}${encodedLong.keySuffix}`);
    assert.equal(parsedLongKey.mode, 'submit');
    assert.equal(parsedLongKey.truncated, true);
    assert.equal(
      resolveTargetDecisionGate([{ index: 1, id: cjkGateId, taskId: '', question: 'q', options: [] }], `digest:${parsedLongKey.gateDigest}`).gate?.id,
      cjkGateId,
    );

    // 校验企微 button_selection.option_list 线规：仅包含 { id, text }，无自定义冗余字段，且完整长选项保存在 gateMeta
    const longOpt = `方案 B：${'🚀'.repeat(30)}先灰度 5% 生产流量并持续观察 30 分钟核心错误率指标再推进全量`;
    const builtGate = buildDecisionGateCard({
      id: 'gate_wire_1',
      taskId: `task_${'🔥'.repeat(35)}`,
      runObjective: `v0.2.0 ${'🧪'.repeat(35)}灰度发布`,
      question: `请选择线上发布推进策略 ${'🚦'.repeat(110)}`,
      options: ['方案 A：直接全量', longOpt, ...Array.from({ length: 10 }, (_, i) => `方案 #${i + 3}`)],
      fromHandle: 'term_coord_1',
    });
    assert.equal(builtGate.gateMeta.options[1], longOpt);
    assert.ok(builtGate.card.main_title.desc.includes('前10项'));
    assert.equal(hasLoneSurrogate(JSON.stringify(builtGate.card)), false, '卡片任意字段截断后绝不含孤立 UTF-16 代理对');
    for (const opt of builtGate.card.button_selection.option_list) {
      assert.deepEqual(Object.keys(opt).sort(), ['id', 'text']);
      assert.ok(Array.from(opt.text).length <= 32);
    }
    assert.deepEqual(
      parseGateCardEventKey(builtGate.card.button_list[0].key),
      { mode: 'submit', gateId: 'gate_wire_1', gateDigest: '', truncated: false },
    );

    const manyWorkers = Array.from({ length: 12 }, (_, idx) => ({
      index: idx + 1,
      dispatchId: `ctx_many_${idx + 1}`,
      shortId: `ctx_many_${idx + 1}`,
      taskId: `task_${'🛠️'.repeat(28)}_${idx + 1}`,
      terminalState: idx === 0 ? 'active' : 'reclaimable',
      terminalHandle: `term_${idx + 1}`,
    }));
    const wrkCard = buildWorkersControlCard({ workers: manyWorkers });
    assert.equal(wrkCard.button_selection.selected_id, 'ctx_many_1');
    assert.equal(wrkCard.button_selection.option_list.length, 10);
    assert.ok(wrkCard.main_title.desc.includes('前 10 项'));
    assert.equal(hasLoneSurrogate(JSON.stringify(wrkCard)), false);

    // 校验可复用控制台卡片回执：保持 button_selection 未锁定（无 disable），失败时不打 ✓
    const failedAck = buildConsoleCardAckUpdate(wrkCard, {
      taskId: wrkCard.task_id,
      eventKey: ORCHESTRATION_CARD_KEYS.WORKER_STOP,
      selectedItems: [{ questionKey: ORCHESTRATION_CARD_KEYS.WORKER_QUESTION_KEY, optionIds: ['ctx_many_2'] }],
      succeeded: false,
    });
    assert.equal(failedAck.card.button_selection.disable, undefined);
    assert.equal(failedAck.card.button_selection.selected_id, 'ctx_many_2');
    assert.ok(!failedAck.card.button_list.some((b) => b.text.startsWith('✓')), '命令失败时绝不在按钮前打 ✓');

    const okAck = buildConsoleCardAckUpdate(failedAck.card, {
      taskId: wrkCard.task_id,
      eventKey: ORCHESTRATION_CARD_KEYS.WORKER_READ,
      selectedItems: [{ questionKey: ORCHESTRATION_CARD_KEYS.WORKER_QUESTION_KEY, optionIds: ['ctx_many_3'] }],
      succeeded: true,
    });
    assert.equal(okAck.card.button_selection.disable, undefined);
    assert.equal(okAck.card.button_selection.selected_id, 'ctx_many_3');
    assert.equal(okAck.card.button_list[0].text, '✓ 📄 读取输出');
  });

  test('端到端：后台主动发现阻塞 Decision Gate 推卡 + Stale 协调者句柄经 run-current 验真重铸 + 手机端长选项无损裁决 + /workers 多次卡片复用不锁死 + 非本人门禁', async () => {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;

    let clock = 1_830_000_000_000;
    const host = createFakeOrcaHost({
      initialWorkspace: { displayName: 'coordinator-hub', branch: '' },
    });

    const runsDb = [
      {
        id: 'run_rel_01',
        objective: 'v0.2.0 核心网关灰度发布与数据库迁移',
        coordinator_handle: 'term_coord_stale_old',
        legacy: 0,
      },
    ];
    const fullCanaryOption = '方案 B：先切 5% 灰度流量观察 30 分钟 P99 与错误率后再全量发布';
    const gatesDb = [
      {
        id: 'gate_canary_01',
        run_id: 'run_rel_01',
        task_id: 'task_rollout',
        question: '生产网关压测已通过，请选择下一步流量切换方案？',
        options: JSON.stringify(['方案 A：立即 100% 全量切换', fullCanaryOption]),
        status: 'pending',
        resolution: '',
      },
      {
        id: 'gate_clean_02',
        run_id: 'run_rel_01',
        task_id: 'task_cleanup',
        question: '是否允许清理 staging 环境 7 天前的历史快照？',
        status: 'pending',
        resolution: '',
      },
    ];

    const workersDb = [
      {
        dispatchId: 'ctx_mig_01',
        taskId: 'task_db_mig',
        runId: 'run_rel_01',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        agentTerminalHandle: 'term_worker_1',
        terminalState: 'active',
        stage: 'executing',
        observation: {
          status: 'evaluated',
          exactWorker: true,
          agentWait: {
            source: 'pty_prompt',
            reason: 'Apply destructive index drop on orders_legacy? [y/N]',
          },
        },
        transcriptMessages: [
          {
            role: 'assistant',
            blocks: [
              { type: 'text', text: '准备执行迁移脚本，连接凭据 token=sec_p3_secret 已加载。' },
              { type: 'tool-call', name: 'bash', input: { cmd: 'npm run db:migrate' } },
              { type: 'tool-result', isError: false, output: 'Waiting for confirmation [y/N]' },
            ],
          },
        ],
      },
      {
        dispatchId: 'ctx_bench_02',
        taskId: 'task_bench',
        runId: 'run_rel_01',
        workerState: 'settled',
        dispatchStatus: 'completed',
        agentTerminalHandle: 'term_worker_2',
        terminalState: 'reclaimable',
        stage: 'settled',
        observation: {
          status: 'evaluated',
          exactWorker: true,
          agentWait: null,
        },
        terminalTail: [
          '\x1b[32m✓ Benchmark completed: 18,400 req/s (P99 = 4.2ms)\x1b[0m',
          'All assertions passed (secret=sec_p3_secret).',
        ],
      },
    ];

    // 活跃终端中混有子 Worker 终端、其他 Run 协调者终端与真实绑定 run_rel_01 的协调者终端
    const activeTerminals = [
      { handle: 'term_worker_1', title: 'Sub-worker PTY' },
      { handle: 'term_coord_foreign', title: 'Other Run Coordinator' },
      { handle: 'term_coord_home', title: 'Release Coordinator' },
    ];
    const paneRunBindings = new Map([
      ['term_worker_1', null],
      ['term_coord_foreign', { id: 'run_other_99', objective: 'unrelated' }],
      ['term_coord_home', { id: 'run_rel_01', objective: runsDb[0].objective }],
    ]);

    const cliLog = [];
    const fakeRunCli = async (args) => {
      cliLog.push(args);
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ bots: [{ id: 'b1', name: 'Coordinator', path: '/Users/demo/orca/coordinator-hub' }] }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_home',
            chats: [{ id: 'sess_home', title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ result: { terminals: activeTerminals } }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'run-current') {
        const fromIdx = args.indexOf('--from');
        const handle = fromIdx >= 0 ? args[fromIdx + 1] : '';
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ result: { run: paneRunBindings.get(handle) ?? null } }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'run-list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ result: { runs: runsDb, nextCursor: null } }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-list') {
        const runIdx = args.indexOf('--run');
        const fromIdx = args.indexOf('--from');
        if (runIdx < 0 && fromIdx < 0) {
          return { ok: false, code: 1, stdout: '', stderr: 'no_active_terminal: ORCA_TERMINAL_HANDLE is not set' };
        }
        const runId = runIdx >= 0 ? args[runIdx + 1] : '';
        const statusIdx = args.indexOf('--status');
        const filterStatus = statusIdx >= 0 ? args[statusIdx + 1] : '';
        const matched = gatesDb.filter((g) => (!runId || g.run_id === runId) && (!filterStatus || g.status === filterStatus));
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ result: { gates: matched, count: matched.length, runId } }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-resolve') {
        const fromIdx = args.indexOf('--from');
        const callerHandle = fromIdx >= 0 ? args[fromIdx + 1] : '';
        if (!callerHandle) {
          return { ok: false, code: 1, stdout: '', stderr: 'no_active_sender_terminal: Pass --from <terminal-handle>' };
        }
        if (callerHandle === 'term_coord_stale_old') {
          return { ok: false, code: 1, stdout: '', stderr: 'terminal_handle_stale: terminal reminted after restart' };
        }
        const boundRun = paneRunBindings.get(callerHandle);
        if (!boundRun) {
          return { ok: false, code: 1, stdout: '', stderr: 'run_required: caller terminal is not bound to an orchestration run' };
        }
        const id = args[args.indexOf('--id') + 1];
        const resolution = args[args.indexOf('--resolution') + 1];
        const gate = gatesDb.find((g) => g.id === id);
        if (!gate || gate.run_id !== boundRun.id) {
          return { ok: false, code: 1, stdout: '', stderr: `Gate not found: ${id}` };
        }
        gate.status = 'resolved';
        gate.resolution = resolution;
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              gate: { id: gate.id, task_id: gate.task_id, status: 'resolved', resolution },
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        const tsIdx = args.indexOf('--terminal-state');
        const filterTs = tsIdx >= 0 ? args[tsIdx + 1] : '';
        const list = filterTs ? workersDb.filter((w) => w.terminalState === filterTs) : workersDb;
        const counts = {};
        for (const w of workersDb) {
          counts[w.terminalState] = (counts[w.terminalState] || 0) + 1;
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ result: { workers: list, counts } }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        const dispId = args[args.indexOf('--dispatch') + 1];
        const hit = workersDb.find((w) => w.dispatchId === dispId);
        if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'dispatch not found' };
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              dispatch: { id: hit.dispatchId, task_id: hit.taskId, status: hit.dispatchStatus },
              worker: { state: hit.workerState, stage: hit.stage, agent_terminal_handle: hit.agentTerminalHandle },
              observation: hit.observation,
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-read') {
        const dispId = args[args.indexOf('--dispatch') + 1];
        const hit = workersDb.find((w) => w.dispatchId === dispId);
        if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'dispatch not found' };
        if (hit.transcriptMessages) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                dispatchId: hit.dispatchId,
                source: 'transcript',
                transcript: { messages: hit.transcriptMessages, nextCursor: 'owr1_next' },
              },
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              dispatchId: hit.dispatchId,
              source: 'terminal',
              terminal: { tail: hit.terminalTail || [], status: 'exited', nextCursor: '2' },
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-stop') {
        const dispId = args[args.indexOf('--dispatch') + 1];
        const hit = workersDb.find((w) => w.dispatchId === dispId);
        if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'dispatch not found' };
        hit.workerState = 'stopped';
        hit.terminalState = 'retained';
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              dispatchId: hit.dispatchId,
              state: 'stopped',
              processAction: 'none',
              warning: 'The assignment was stopped without closing its unsupervised terminal process.',
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-release') {
        const dispId = args[args.indexOf('--dispatch') + 1];
        const hit = workersDb.find((w) => w.dispatchId === dispId);
        if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'dispatch not found' };
        hit.terminalState = 'released';
        hit.agentTerminalHandle = null;
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              dispatchId: hit.dispatchId,
              state: 'released',
              processAction: 'closed',
              archive: { source: 'terminal', status: 'captured' },
            },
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
      followUpIntervalMs: 0,
      gateProbeIntervalMs: 15_000,
      streamPollMs: 0,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_p3_1',
        secret: 'sec_p3_secret',
        sessionMode: 'personal',
        allowedUsers: 'alex, alice',
      });
      assert.equal(created.ok, true);
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync(20);
      const sock = FakeWebSocket.instances[0];

      // 1) 安全门禁：非本人 (alice) 私聊、群聊 (alex) 发送 /gates 或 /workers，以及伪造点击门禁审批卡片均须严格拒绝
      for (const [reqId, body] of [
        ['cb_alice_gates_deny', { msgid: 'mp3_d1', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: '/gates' } }],
        ['cb_alice_workers_deny', { msgid: 'mp3_d2', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: '/workers' } }],
        ['cb_grp_gates_deny', { aibotid: 'aib_p3_1', msgid: 'mp3_d3', chattype: 'group', chatid: 'wr_p3', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/gates' } }],
      ]) {
        sock.emitServerFrame({ cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body });
      }
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_alice_spoof_gate' },
        body: {
          msgid: 'mp3_d4',
          aibotid: 'aib_p3_1',
          chattype: 'single',
          from: { userid: 'alice' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: `${ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX}gate_clean_02`,
              task_id: 'fake_gate_task',
            },
          },
        },
      });
      await flushAsync(50);

      for (const reqId of ['cb_alice_gates_deny', 'cb_alice_workers_deny', 'cb_grp_gates_deny']) {
        const denyMsg = sock.sentFrames.find((f) => f.headers?.req_id === reqId && f.body?.stream?.finish === true)?.body?.stream?.content || '';
        assert.ok(
          denyMsg.includes('个人分身') && !denyMsg.includes('gate_canary_01') && !denyMsg.includes('ctx_mig_01'),
          `${reqId} 必须严格拦截且零编排隐私泄露`,
        );
      }
      assert.equal(gatesDb[1].status, 'pending', '非本人伪造卡片点击绝不能触发 gate-resolve');

      // 2) 后台巡检自动发现 2 个 pending Decision Gate 并主动推送审批卡片至创建者单聊（幂等去重不重复刷屏）
      await svc.pollAsyncFollowUps({ respectBackoff: true });
      const gatePushFrames = sock.sentFrames.filter(
        (f) => f.cmd === 'aibot_send_msg'
          && f.body?.chatid === 'alex'
          && f.body?.template_card?.source?.desc === 'WeCom Bot · 编排决策门禁',
      );
      assert.equal(gatePushFrames.length, 2, '两个待审批门禁均自动推送交互卡片至创建者手机企微');

      clock += 20_000;
      await svc.pollAsyncFollowUps({ respectBackoff: true });
      const gatePushFramesAfterSecondPoll = sock.sentFrames.filter(
        (f) => f.cmd === 'aibot_send_msg'
          && f.body?.chatid === 'alex'
          && f.body?.template_card?.source?.desc === 'WeCom Bot · 编排决策门禁',
      );
      assert.equal(gatePushFramesAfterSecondPoll.length, 2, '已推送过的 pending 门禁保持幂等静默');

      // 3) 创建者在手机卡片下拉选择第 2 项 (`opt_1`) 并点击「✅ 确认提交所选决策」：
      //    先试 stale coordinator_handle → 自动经 `terminal list` + `run-current` 跳过 worker/异构 run 终端精准定位 `term_coord_home` 重试成功！
      const canaryCard = gatePushFrames[0].body.template_card;
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_owner_resolve_canary' },
        body: {
          msgid: 'mev_p3_g1',
          aibotid: 'aib_p3_1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: `${ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX}gate_canary_01`,
              task_id: canaryCard.task_id,
              selected_items: {
                selected_item: [
                  { question_key: ORCHESTRATION_CARD_KEYS.GATE_QUESTION_KEY, option_ids: { option_id: ['opt_1'] } },
                ],
              },
            },
          },
        },
      });
      await flushAsync(60);

      assert.equal(gatesDb[0].status, 'resolved');
      assert.equal(gatesDb[0].resolution, fullCanaryOption, '卡片下拉提交必须无损还原超过 32 字的完整决策方案文本');
      const resolveCliCalls = cliLog.filter((c) => c[0] === 'orchestration' && c[1] === 'gate-resolve');
      assert.equal(resolveCliCalls.length, 2, '首次 stale 句柄失败后应自动经 run-current 验真新句柄重试一次');
      assert.ok(resolveCliCalls[0].includes('term_coord_stale_old'));
      assert.ok(resolveCliCalls[1].includes('term_coord_home'));

      const updatedGateCardFrame = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_owner_resolve_canary',
      );
      assert.ok(Boolean(updatedGateCardFrame), '裁决成功后必须原位更新企微门禁卡片');
      assert.equal(updatedGateCardFrame.body.template_card.button_selection.disable, true);
      assert.ok(updatedGateCardFrame.body.template_card.main_title.title.includes('已完成裁决'));

      // 4) 创建者通过 `/gates reject 1 staging 快照仍需保留排查` 裁决剩余唯一待决门禁 `gate_clean_02`，并用 `/gates all` 复核
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_gates_reject_remaining' },
        body: {
          msgid: 'mp3_g2',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'text',
          text: { content: '/gates reject 1 staging 快照仍需保留排查' },
        },
      });
      await flushAsync(50);
      assert.equal(gatesDb[1].status, 'resolved');
      assert.equal(gatesDb[1].resolution, 'Rejected: staging 快照仍需保留排查');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_gates_all' },
        body: {
          msgid: 'mp3_g3',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'text',
          text: { content: '/gates all' },
        },
      });
      await flushAsync(50);
      const allGatesMd = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_gates_all' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(allGatesMd.includes('共 2 个 · 待审批 0 个') && allGatesMd.includes(fullCanaryOption));

      // 5) 创建者发送 `/workers`：查看子 Worker 列表及快捷控制卡片，连续点击多次验证下拉框绝不被 disable 锁死
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_list' },
        body: {
          msgid: 'mp3_w1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'text',
          text: { content: '/workers' },
        },
      });
      await flushAsync(60);

      const workersCardFrame = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_send_msg'
          && f.body?.chatid === 'alex'
          && f.body?.template_card?.button_selection?.question_key === ORCHESTRATION_CARD_KEYS.WORKER_QUESTION_KEY,
      );
      assert.ok(Boolean(workersCardFrame), '必须下发子 Worker 快捷控制台卡片');

      // 第一次点击「🔍 状态详情」
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_worker_show_default' },
        body: {
          msgid: 'mev_p3_w_show',
          aibotid: 'aib_p3_1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: ORCHESTRATION_CARD_KEYS.WORKER_SHOW,
              task_id: workersCardFrame.body.template_card.task_id,
            },
          },
        },
      });
      await flushAsync(50);

      const workerShowCardAck = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_worker_show_default',
      );
      assert.ok(Boolean(workerShowCardAck));
      assert.equal(
        workerShowCardAck.body.template_card.button_selection.disable,
        undefined,
        '控制台卡片点击后必须保持下拉框可继续操作（绝不设置 disable: true）',
      );
      assert.ok(
        sock.sentFrames.some(
          (f) => f.cmd === 'aibot_send_msg'
            && f.body?.chatid === 'alex'
            && f.body?.markdown?.content?.includes('等待人工输入：Apply destructive index drop on orders_legacy? [y/N]'),
        ),
      );

      // 第二次点击同一卡片的「📄 读取输出」（验证 transcript 脱敏）
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_worker_read_1' },
        body: {
          msgid: 'mev_p3_w_read',
          aibotid: 'aib_p3_1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: ORCHESTRATION_CARD_KEYS.WORKER_READ,
              task_id: workersCardFrame.body.template_card.task_id,
            },
          },
        },
      });
      await flushAsync(50);
      const read1Push = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_send_msg'
          && f.body?.chatid === 'alex'
          && f.body?.markdown?.content?.includes('子 Worker 最新输出 · `ctx_mig_01`'),
      )?.body?.markdown?.content || '';
      assert.ok(read1Push.includes('[tool bash]') && !read1Push.includes('sec_p3_secret'));

      // 发送 `/workers read 2` 读取已完结 Worker #2 的终端输出
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_worker_read_2' },
        body: {
          msgid: 'mp3_w2',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'text',
          text: { content: '/workers read 2' },
        },
      });
      await flushAsync(50);
      const read2Stream = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_worker_read_2' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(
        read2Stream.includes('Benchmark completed: 18,400 req/s')
        && !read2Stream.includes('\x1b[')
        && !read2Stream.includes('sec_p3_secret'),
      );

      // 发送 `/workers stop 1` 停止 Worker #1
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_worker_stop_1' },
        body: {
          msgid: 'mp3_w3',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'text',
          text: { content: '/workers stop 1' },
        },
      });
      await flushAsync(50);
      const stopStream = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_worker_stop_1' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.equal(workersDb[0].workerState, 'stopped');
      assert.ok(stopStream.includes('已停止子 Worker **`ctx_mig_01`**') && stopStream.includes('unsupervised terminal process'));

      // 第三次在同一卡片切换下拉选中 `ctx_bench_02` 并点击「♻️ 回收终端」
      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_worker_release_2' },
        body: {
          msgid: 'mev_p3_w_rel',
          aibotid: 'aib_p3_1',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: ORCHESTRATION_CARD_KEYS.WORKER_RELEASE,
              task_id: workersCardFrame.body.template_card.task_id,
              selected_items: {
                selected_item: [
                  { question_key: ORCHESTRATION_CARD_KEYS.WORKER_QUESTION_KEY, option_ids: { option_id: ['ctx_bench_02'] } },
                ],
              },
            },
          },
        },
      });
      await flushAsync(50);
      assert.equal(workersDb[1].terminalState, 'released');
      const releaseCardAck = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_worker_release_2',
      );
      assert.equal(releaseCardAck.body.template_card.button_selection.selected_id, 'ctx_bench_02');
      assert.equal(releaseCardAck.body.template_card.button_list[3].text, '✓ ♻️ 回收终端');
      assert.equal(releaseCardAck.body.template_card.button_list[1].text, '🔍 状态详情', '旧按钮上的 ✓ 必须被清理');
    } finally {
      await svc.stop();
    }
  });

  test('回归边界与失败路径：run-list 游标分页与失败显式告警、无协调者终端 fail-closed、stop_unknown/release_unknown 退出码 1 结构化诊断、/workers active 过滤序号快照一致性、超长 gateId 摘要回调、推卡失败重试与 Owner 切换清缓存', async () => {
    // 1) run-list 多页游标翻页 + 子集 Run gate-list 失败显式告警 + 全部失败返回 ok:false
    const pagedCli = async (args) => {
      if (args[0] === 'orchestration' && args[1] === 'run-list') {
        const curIdx = args.indexOf('--cursor');
        const cursor = curIdx >= 0 ? args[curIdx + 1] : '';
        if (!cursor) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                runs: [{ id: 'run_p1', objective: '第一页 Run' }, { id: 'run_broken', objective: '损坏 Run' }],
                nextCursor: 'cur_page_2',
              },
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              runs: [{ id: 'run_p2', objective: '第二页 Run', coordinator_handle: 'term_p2' }],
              nextCursor: null,
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-list') {
        const rid = args[args.indexOf('--run') + 1];
        if (rid === 'run_broken') {
          return { ok: false, code: 1, stdout: '', stderr: 'sqlite busy: database locked' };
        }
        if (rid === 'run_p2') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                gates: [{ id: 'gate_deep_page2', run_id: 'run_p2', task_id: 't_deep', question: '第二页门禁可见？', status: 'pending' }],
              },
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ result: { gates: [] } }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    const pagedRes = await listOrcaDecisionGates({ runCli: pagedCli });
    assert.equal(pagedRes.ok, true);
    assert.equal(pagedRes.partialFailure, true);
    assert.equal(pagedRes.pendingGates.length, 1);
    assert.equal(pagedRes.pendingGates[0].id, 'gate_deep_page2', '必须跨 nextCursor 分页找到第二页 Run 的待审批门禁');
    assert.ok(pagedRes.markdown.includes('run_broken') && pagedRes.markdown.includes('database locked'));

    // 服务端小页（如每页仅返回 1 条、连续 5 页）在默认 maxRuns=100 下绝不提前在第 2 页停扫，且末页含重复 ID 恰好凑满时不误报截断
    const smallPagesRes = await listOrcaDecisionGates({
      runCli: async (args) => {
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          const curIdx = args.indexOf('--cursor');
          const cur = curIdx >= 0 ? Number(args[curIdx + 1]) : 0;
          const idx = cur + 1;
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                runs: [{ id: `run_sp_${idx}` }],
                nextCursor: idx < 5 ? String(idx) : null,
              },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-list') {
          const rid = args[args.indexOf('--run') + 1];
          const gates = rid === 'run_sp_5'
            ? [{ id: 'gate_page5_hit', run_id: 'run_sp_5', question: '第 5 页门禁', status: 'pending' }]
            : [];
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { gates } }), stderr: '' };
        }
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(smallPagesRes.ok, true);
    assert.equal(smallPagesRes.truncatedRuns, false);
    assert.equal(smallPagesRes.runs.length, 5);
    assert.equal(smallPagesRes.pendingGates[0]?.id, 'gate_page5_hit');

    const exactFullWithDupRes = await listOrcaDecisionGates({
      maxRuns: 2,
      runCli: async (args) => {
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                runs: [{ id: 'run_dup_1' }, { id: 'run_dup_1' }, { id: 'run_dup_2' }],
                nextCursor: null,
              },
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ result: { gates: [] } }), stderr: '' };
      },
    });
    assert.equal(exactFullWithDupRes.ok, true);
    assert.equal(exactFullWithDupRes.runs.length, 2);
    assert.equal(exactFullWithDupRes.truncatedRuns, false, '末页恰好凑满且无剩余未消费 Run 时绝不误报已截断');

    const allFailRes = await listOrcaDecisionGates({
      runCli: async (args) => {
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { runs: [{ id: 'r1' }] } }), stderr: '' };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'rpc_timeout' };
      },
    });
    assert.equal(allFailRes.ok, false);
    assert.ok(allFailRes.markdown.includes('rpc_timeout'));

    // 2) 无匹配协调者终端时必须 fail-closed（严禁误拿 worker 终端或其他 Run 终端调 gate-resolve），且拦截未展开的 opt_N
    let illegalResolveCalled = false;
    const failClosedRes = await resolveOrcaDecisionGate({
      target: 'gate_orphan_1',
      resolution: 'Approved',
      runCli: async (args) => {
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ result: { runs: [{ id: 'run_orphan', coordinator_handle: null }] } }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: { gates: [{ id: 'gate_orphan_1', run_id: 'run_orphan', question: 'q', status: 'pending' }] },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ result: { terminals: [{ handle: 'term_only_worker' }, { handle: 'term_other_run' }] } }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'run-current') {
          const h = args[args.indexOf('--from') + 1];
          const run = h === 'term_other_run' ? { id: 'run_foreign' } : null;
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { run } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-resolve') {
          illegalResolveCalled = true;
        }
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(failClosedRes.ok, false);
    assert.equal(illegalResolveCalled, false, '无绑定协调者终端时严禁使用不相关终端触发 gate-resolve');
    assert.ok(failClosedRes.markdown.includes('run-use --id run_orphan'));

    const unexpandedOptRes = await resolveOrcaDecisionGate({
      target: 'gate_opt_expired',
      resolution: 'opt_1',
      requireOptionExpansion: true,
      runCli: async () => ({ ok: false, code: 1, stdout: '', stderr: 'offline' }),
    });
    assert.equal(unexpandedOptRes.ok, false);
    assert.ok(unexpandedOptRes.markdown.includes('卡片选项缓存已过期'));

    // 未知所属 Run（如 gate-list 失败后按裸 gate_* ID 提交）时严禁跨 Run 借用其他活跃协调者终端
    let crossRunBorrowed = false;
    const unknownRunGateRes = await resolveOrcaDecisionGate({
      target: 'gate_unknown_run_99',
      resolution: 'Approved',
      runCli: async (args) => {
        if (args[1] === 'run-list') return { ok: false, code: 1, stdout: '', stderr: 'db_locked' };
        if (args[0] === 'terminal' || args[1] === 'gate-resolve') crossRunBorrowed = true;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(unknownRunGateRes.ok, false);
    assert.equal(crossRunBorrowed, false, '未能确认门禁所属 Run 时绝不枚举或借用其他 Run 的终端句柄');

    // `~` 开头的短 gateId 必须编码为 %7E 前缀，严禁与 ~<digest24> 摘要前缀混淆
    const tildeEncoded = encodeGateIdForEventKey('~gate_tilde_head', 96);
    assert.equal(tildeEncoded.truncated, false);
    assert.ok(tildeEncoded.keySuffix.startsWith('%7E'));
    assert.deepEqual(
      parseGateCardEventKey(`${ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX}${tildeEncoded.keySuffix}`),
      { mode: 'approve', gateId: '~gate_tilde_head', gateDigest: '', truncated: false },
    );

    // inspectOrcaWorker / classifyWorkerAgentWait 必须对终端交互提示中的敏感凭据做脱敏
    const secretWaitShow = await inspectOrcaWorker({
      target: 'ctx_wait_secret',
      knownSecrets: ['sec_leak_tok_99'],
      runCli: async (args) => {
        if (args[1] === 'worker-list') return { ok: true, code: 0, stdout: JSON.stringify({ result: { workers: [] } }), stderr: '' };
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              dispatch: { id: 'ctx_wait_secret', task_id: 't_sec', status: 'dispatched' },
              worker: { state: 'ready', stage: 'waiting', agent_terminal_handle: 'term_sec' },
              observation: {
                agentWait: {
                  source: 'hook_sec_leak_tok_99',
                  reason: 'Confirm curl -H "Bearer sec_leak_tok_99"? [y/N]',
                },
              },
            },
          }),
          stderr: '',
        };
      },
    });
    assert.equal(secretWaitShow.ok, true);
    assert.ok(!secretWaitShow.markdown.includes('sec_leak_tok_99'), 'agentWait reason/source 必须严格擦除通道密钥');

    // 多下拉框 select_list 更新时不得将未匹配 questionKey 的项跨框覆盖
    const multiSelCard = {
      card_type: 'button_interaction',
      select_list: [
        { question_key: 'q_env', selected_id: 'staging', option_list: [{ id: 'staging', text: 'S' }, { id: 'prod', text: 'P' }] },
        { question_key: 'q_mode', selected_id: 'canary', option_list: [{ id: 'canary', text: 'C' }, { id: 'full', text: 'F' }] },
      ],
      button_list: [{ text: '执行', style: 1, key: 'go' }],
    };
    const multiAck = buildConsoleCardAckUpdate(multiSelCard, {
      eventKey: 'go',
      selectedItems: [{ questionKey: 'q_env', optionIds: ['prod'] }],
      succeeded: true,
    });
    assert.equal(multiAck.card.select_list[0].selected_id, 'prod');
    assert.equal(multiAck.card.select_list[1].selected_id, 'canary', '不得把 q_env 的选中值误覆盖到 q_mode');

    // 3) worker-stop / worker-release 退出码 1 (ok: false) 但返回 stop_unknown / release_unknown 结构化 JSON 时完整保留诊断与恢复建议
    const stopUnknown = await stopOrcaWorker({
      target: 'ctx_stuck_1',
      runCli: async (args) => {
        if (args[1] === 'worker-list') return { ok: true, code: 0, stdout: JSON.stringify({ result: { workers: [] } }), stderr: '' };
        return {
          ok: false,
          code: 1,
          stdout: JSON.stringify({
            result: {
              dispatchId: 'ctx_stuck_1',
              state: 'stop_unknown',
              processAction: 'close_failed',
              lastError: 'ESRCH: process group unresponsive',
              warning: 'Manual inspection required.',
            },
          }),
          stderr: '',
        };
      },
    });
    assert.equal(stopUnknown.ok, false);
    assert.equal(stopUnknown.state, 'stop_unknown');
    assert.ok(stopUnknown.markdown.includes('ESRCH: process group unresponsive') && stopUnknown.markdown.includes('Manual inspection required.'));

    const releaseUnknown = await releaseOrcaWorker({
      target: 'ctx_stuck_2',
      runCli: async (args) => {
        if (args[1] === 'worker-list') return { ok: true, code: 0, stdout: JSON.stringify({ result: { workers: [] } }), stderr: '' };
        return {
          ok: false,
          code: 1,
          stdout: JSON.stringify({
            result: {
              dispatchId: 'ctx_stuck_2',
              state: 'release_unknown',
              processAction: 'close_failed',
              archive: { source: 'transcript', status: 'captured' },
              lastError: 'PTY kill timed out',
              recovery: 'Retry `orca orchestration worker-release --dispatch ctx_stuck_2` after checking terminal.',
            },
          }),
          stderr: '',
        };
      },
    });
    assert.equal(releaseUnknown.ok, false);
    assert.equal(releaseUnknown.state, 'release_unknown');
    assert.ok(
      releaseUnknown.markdown.includes('transcript [captured]')
      && releaseUnknown.markdown.includes('PTY kill timed out')
      && releaseUnknown.markdown.includes('Retry `orca orchestration worker-release --dispatch ctx_stuck_2`'),
    );

    // 4) Emoji 输出尾部裁剪绝不产生孤立代理对
    const emojiTailOut = await readOrcaWorkerOutput({
      target: 'ctx_emoji_out',
      maxChars: 25,
      runCli: async (args) => {
        if (args[1] === 'worker-list') return { ok: true, code: 0, stdout: JSON.stringify({ result: { workers: [] } }), stderr: '' };
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              dispatchId: 'ctx_emoji_out',
              source: 'terminal',
              terminal: { tail: [`prefix-${'🎉'.repeat(40)}-done`], status: 'active' },
            },
          }),
          stderr: '',
        };
      },
    });
    assert.equal(emojiTailOut.ok, true);
    assert.equal(hasLoneSurrogate(emojiTailOut.markdown), false);

    // 5) 服务集成：/workers active 过滤序号 #1 快照绑定 + 超长 gateId 摘要回调 + /gates 超过 3 张溢出提示 + 推卡失败重试 + setOwner 清空门禁去重缓存
    FakeWebSocket.instances = [];
    let clock = 1_835_000_000_000;
    const host = createFakeOrcaHost({ initialWorkspace: { displayName: 'coordinator-hub', branch: '' } });

    const longGateId = `gate_${'跨区域主从切换人工审批门禁'.repeat(5)}_01`;
    const intGates = [
      { id: longGateId, run_id: 'run_int', task_id: 't1', question: '超长 ID 门禁审批？', options: JSON.stringify(['批准切换', '暂缓']), status: 'pending', resolution: '' },
      { id: 'gate_int_2', run_id: 'run_int', task_id: 't2', question: '门禁 2', status: 'pending', resolution: '' },
      { id: 'gate_int_3', run_id: 'run_int', task_id: 't3', question: '门禁 3', status: 'pending', resolution: '' },
      { id: 'gate_int_4', run_id: 'run_int', task_id: 't4', question: '门禁 4', status: 'pending', resolution: '' },
    ];
    const intWorkers = [
      { dispatchId: 'ctx_reclaim_first', taskId: 'task_old', runId: 'run_int', workerState: 'settled', terminalState: 'reclaimable' },
      { dispatchId: 'ctx_active_second', taskId: 'task_live', runId: 'run_int', workerState: 'running', terminalState: 'active' },
    ];
    const stoppedDispatchIds = [];

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      followUpIntervalMs: 0,
      gateProbeIntervalMs: 15_000,
      streamPollMs: 0,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return { ok: true, code: 0, stdout: JSON.stringify({ bots: [{ id: 'b1', name: 'Coordinator', path: '/tmp/coord' }] }), stderr: '' };
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ result: { terminals: [{ handle: 'term_int_coord', worktreePath: '/tmp/coord' }] } }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ result: { runs: [{ id: 'run_int', coordinator_handle: 'term_int_coord' }] } }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-list') {
          const pendingOnly = args.includes('pending');
          const rows = pendingOnly ? intGates.filter((g) => g.status === 'pending') : intGates;
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { gates: rows } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-resolve') {
          const gid = args[args.indexOf('--id') + 1];
          const resText = args[args.indexOf('--resolution') + 1];
          const hit = intGates.find((g) => g.id === gid);
          if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'not found' };
          hit.status = 'resolved';
          hit.resolution = resText;
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { gate: { id: gid, status: 'resolved', resolution: resText } } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          const tsIdx = args.indexOf('--terminal-state');
          const filterTs = tsIdx >= 0 ? args[tsIdx + 1] : '';
          const rows = filterTs ? intWorkers.filter((w) => w.terminalState === filterTs) : intWorkers;
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { workers: rows, counts: { active: 1, reclaimable: 1 } } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-stop') {
          const dispId = args[args.indexOf('--dispatch') + 1];
          stoppedDispatchIds.push(dispId);
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { dispatchId: dispId, state: 'stopped', processAction: 'closed' } }), stderr: '' };
        }
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'Coordinator',
        botId: 'aib_p3_reg',
        secret: 'sec_p3_reg',
        sessionMode: 'personal',
        allowedUsers: 'alex, bob',
      });
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'alex' });
      await flushAsync(20);
      const sock = FakeWebSocket.instances[0];
      const ch = svc.channels.get(created.id);

      // (a) 模拟第一次 `/gates` 时推卡全部因瞬态网关错误失败：notifiedGateIds 绝不能被提前标记污染，且返回 >3 张溢出提示
      const origPushCard = ch.gateway.pushCard.bind(ch.gateway);
      ch.gateway.pushCard = async () => ({ ok: false, error: 'transient_gateway_busy' });

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_gates_4_failpush' },
        body: { msgid: 'm_reg_1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/gates' } },
      });
      await flushAsync(50);

      const gates4Md = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_gates_4_failpush' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(gates4Md.includes('当前共有 4 个待审批门禁，已推送前 3 张审批卡片'), '超过 3 个待审批门禁时必须给出明确提示');
      assert.equal(ch.notifiedGateIds.size, 0, '推卡失败时绝不能将门禁记入 notifiedGateIds');

      // 模拟后台巡检第 1 张卡片抛异常 reject：不得中断后续 3 张门禁卡片推送，下一轮再补推第 1 张即可全部送达
      let throwFirstOnce = true;
      ch.gateway.pushCard = async (...pArgs) => {
        if (throwFirstOnce) {
          throwFirstOnce = false;
          throw new Error('ws_write_econnreset');
        }
        return origPushCard(...pArgs);
      };
      const partialPoll = await svc.pollPendingDecisionGates();
      assert.equal(partialPoll.pushed, 3, '单张卡片抛错不得中断同轮其余 3 张门禁卡片推送');

      ch.gateway.pushCard = origPushCard;
      clock += 20_000;
      const pollRes = await svc.pollPendingDecisionGates();
      assert.equal(pollRes.pushed, 1, '恢复后下一轮探测精准补推此前抛错未送达的最后 1 张门禁卡片');

      // (b) 模拟 sentCards 缓存已被 LRU 淘汰后，点击超长非 ASCII gateId 的 `~<digest24>` 卡片按钮仍可通过 digest 反查并展开选项完成裁决
      const longGateFrame = sock.sentFrames.find(
        (f) => f.cmd === 'aibot_send_msg'
          && f.body?.template_card?.button_list?.[0]?.key?.startsWith(`${ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX}~`),
      );
      assert.ok(Boolean(longGateFrame), '超长中文 gateId 必须编码为 ~digest24 安全短键');
      assert.ok(Buffer.byteLength(longGateFrame.body.template_card.button_list[0].key, 'utf8') <= 128);
      ch.sentCards.clear(); // 模拟 120 张卡片淘汰后缓存缺失

      sock.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_long_gate_after_evict' },
        body: {
          msgid: 'm_reg_ev_long',
          aibotid: 'aib_p3_reg',
          chattype: 'single',
          from: { userid: 'alex' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: longGateFrame.body.template_card.button_list[0].key,
              task_id: longGateFrame.body.template_card.task_id,
              selected_items: {
                selected_item: [
                  { question_key: ORCHESTRATION_CARD_KEYS.GATE_QUESTION_KEY, option_ids: { option_id: ['opt_0'] } },
                ],
              },
            },
          },
        },
      });
      await flushAsync(60);
      assert.equal(intGates[0].status, 'resolved');
      assert.equal(intGates[0].resolution, '批准切换', '缓存淘汰后点击 ~digest24 卡片仍须精准反查超长 gateId 并还原选项文本');

      // (c) 过滤快照与实时查询边界：
      //     1) `/workers active`（展示 #1 ctx_active_second）记录 lastWorkersFilter='active' → `/workers stop 1` 严格命中 ctx_active_second；
      //     2) 过滤状态下越界序号 `/workers stop 3` 显式提示超出 `/workers active` 筛选范围；
      //     3) 空结果过滤 `/workers retained`（0 条）后 `/workers stop 1` 绝不回落误停全量列表 #1；
      //     4) 无过滤 `/workers` 清空 lastWorkersFilter，后续后台新派发第 3 个 Worker (`ctx_late_third`) 后直接发 `/workers stop 3` 走实时查询命中。
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_active_only' },
        body: { msgid: 'm_reg_w_act', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers active' } },
      });
      await flushAsync(40);
      assert.equal(ch.lastWorkersFilter, 'active');
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_stop_filtered_1' },
        body: { msgid: 'm_reg_w_stop1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers stop 1' } },
      });
      await flushAsync(40);
      assert.deepEqual(stoppedDispatchIds, ['ctx_active_second'], '过滤列表后按序号 #1 操作必须严格绑定用户刚看到的 active 列表快照');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_stop_filtered_oob' },
        body: { msgid: 'm_reg_w_oob', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers stop 3' } },
      });
      await flushAsync(40);
      const oobFilteredMd = sock.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_workers_stop_filtered_oob' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(oobFilteredMd.includes('/workers active') && oobFilteredMd.includes('#3'), '过滤态越界序号必须指明当前 active 过滤上下文');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_empty_filter' },
        body: { msgid: 'm_reg_w_emp', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers retained' } },
      });
      await flushAsync(40);
      assert.equal(ch.lastWorkersFilter, 'retained');
      assert.equal(ch.lastWorkersList.length, 0);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_stop_after_empty_filter' },
        body: { msgid: 'm_reg_w_emp_s1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers stop 1' } },
      });
      await flushAsync(40);
      assert.deepEqual(stoppedDispatchIds, ['ctx_active_second'], '0 条结果的过滤快照下发 /workers stop 1 绝不能静默误停全量列表 #1');

      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_unfiltered_reset' },
        body: { msgid: 'm_reg_w_all', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers' } },
      });
      await flushAsync(40);
      assert.equal(ch.lastWorkersFilter, '');
      assert.equal(ch.lastWorkersList.length, 0, '无状态过滤的默认 /workers 不得驻留过期快照锁死后续实时序号查询');

      intWorkers.push({
        dispatchId: 'ctx_4a8b1c2d9e0f',
        taskId: 'task_late_3',
        runId: 'run_int',
        workerState: 'running',
        terminalState: 'active',
      });
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_live_idx_3' },
        body: { msgid: 'm_reg_w_live3', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers stop 3' } },
      });
      await flushAsync(40);
      assert.deepEqual(
        stoppedDispatchIds,
        ['ctx_active_second', 'ctx_4a8b1c2d9e0f'],
        '默认 /workers 后新派发的 #3 Worker 无需重刷列表即可按序号实时命中',
      );

      // 补充校验 12 位 shortId 前缀（如 ctx_4a8b1c2d）可直接经 resolveDispatchIdOrError 命中完整 dispatchId
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_shortid_12' },
        body: { msgid: 'm_reg_w_sid12', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers stop ctx_4a8b1c2d' } },
      });
      await flushAsync(40);
      assert.deepEqual(stoppedDispatchIds, ['ctx_active_second', 'ctx_4a8b1c2d9e0f', 'ctx_4a8b1c2d9e0f']);

      // 先挂回 active 过滤态再切换 Owner，验证 setOwner 同时清空 lastWorkersList 与 lastWorkersFilter
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_rearm_filter' },
        body: { msgid: 'm_reg_w_rearm', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers active' } },
      });
      await flushAsync(40);
      assert.equal(ch.lastWorkersFilter, 'active');

      // (d) 切换通道 Owner (`alex` -> `bob`) 时必须清空 notifiedGateIds 与过滤快照，新 Owner 可立即收到当前剩余 3 个未决门禁的主动推卡
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'bob' });
      assert.equal(ch.notifiedGateIds.size, 0);
      assert.equal(ch.lastWorkersList.length, 0);
      assert.equal(ch.lastWorkersFilter, '');
      clock += 20_000;
      const bobPoll = await svc.pollPendingDecisionGates();
      assert.equal(bobPoll.pushed, 3, '新任 Owner 必须立即收到剩余 3 个未决门禁卡片');
    } finally {
      await svc.stop();
    }
  });

  test('多 Bot / 多 Owner 编排权限隔离（channel -> botName -> Run/Worker）与门禁完成卡重复点击幂等性（零模型队列污染）', async () => {
    // 1) 单元校验：所有门禁 `:done` 事件键均被显式识别为 `{ done: true }`，不再返回 null
    assert.deepEqual(
      parseGateCardEventKey(`${ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX}done`),
      { mode: 'submit', gateId: 'done', gateDigest: '', truncated: false, done: true },
    );
    assert.deepEqual(
      parseGateCardEventKey(`${ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX}done`),
      { mode: 'approve', gateId: 'done', gateDigest: '', truncated: false, done: true },
    );
    assert.deepEqual(
      parseGateCardEventKey(`${ORCHESTRATION_CARD_KEYS.GATE_REJECT_PREFIX}done`),
      { mode: 'reject', gateId: 'done', gateDigest: '', truncated: false, done: true },
    );

    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthReject = false;
    let clock = 1_840_000_000_000;
    const host = createFakeOrcaHost({ initialWorkspace: { displayName: 'bot-a', branch: '' } });

    const botsDb = [
      { id: 'bot_a', name: 'BotA', workspaceId: 'folder:fw_a', path: '/ws/bot-a' },
      { id: 'bot_b', name: 'BotB', workspaceId: 'folder:fw_b', path: '/ws/bot-b' },
    ];
    const terminalsDb = [
      { handle: 'term_coord_a', worktreeId: 'folder:fw_a', worktreePath: '/ws/bot-a', tabId: 'tab_a', leafId: 'leaf_a' },
      { handle: 'term_coord_b', worktreeId: 'folder:fw_b', worktreePath: '/ws/bot-b', tabId: 'tab_b', leafId: 'leaf_b' },
      { handle: 'term_proj_x', worktreeId: 'repo_x::/ws/proj-x', worktreePath: '/ws/proj-x', tabId: 'tab_x', leafId: 'leaf_x' },
    ];
    const runsDb = [
      { id: 'run_a', objective: 'BotA 专属支付核心编排', coordinator_handle: 'term_coord_a', coordinator_pane_key: 'tab_a:leaf_a' },
      { id: 'run_b', objective: 'BotB 专属数据仓库编排', coordinator_handle: 'term_coord_b', coordinator_pane_key: 'tab_b:leaf_b' },
      { id: 'run_x', objective: '未绑定桌面项目编排', coordinator_handle: 'term_proj_x', coordinator_pane_key: 'tab_x:leaf_x' },
    ];
    const gatesDb = [
      {
        id: 'gate_only_a',
        run_id: 'run_a',
        task_id: 'task_pay_a',
        question: 'BotA：是否执行支付账本切换？',
        options: JSON.stringify(['确认切换账本', '回滚保持观察']),
        status: 'pending',
        resolution: '',
      },
      {
        id: 'gate_only_x',
        run_id: 'run_x',
        task_id: 'task_proj_x',
        question: 'ProjX：无关项目的待审批门禁',
        status: 'pending',
        resolution: '',
      },
    ];
    const workersDb = [
      {
        dispatchId: 'ctx_worker_a1',
        taskId: 'task_a_mig',
        runId: 'run_a',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        agentTerminalHandle: 'term_sub_a1',
        terminalState: 'active',
        transcript: 'BotA 机密迁移日志 payload_a',
      },
      {
        dispatchId: 'ctx_worker_b1',
        taskId: 'task_b_etl',
        runId: 'run_b',
        workerState: 'settled',
        dispatchStatus: 'completed',
        agentTerminalHandle: 'term_sub_b1',
        terminalState: 'reclaimable',
        transcript: 'BotB 数仓同步日志 payload_b',
      },
      {
        dispatchId: 'ctx_worker_x1',
        taskId: 'task_x_ci',
        runId: 'run_x',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        agentTerminalHandle: 'term_sub_x1',
        terminalState: 'active',
        transcript: 'ProjX 无关日志 payload_x',
      },
    ];
    const manualContextOnlyDispatch = {
      id: 'ctx_manual_a2',
      run_id: 'run_a',
      task_id: 'task_a_manual',
      status: 'dispatched',
    };

    let agentSendCount = 0;
    let gateResolveCalls = 0;
    const stoppedDispatches = [];
    const releasedDispatches = [];

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      followUpIntervalMs: 0,
      gateProbeIntervalMs: 15_000,
      streamPollMs: 0,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return { ok: true, code: 0, stdout: JSON.stringify({ bots: botsDb }), stderr: '' };
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          const bIdx = args.indexOf('--bot');
          const bName = bIdx >= 0 ? args[bIdx + 1] : '';
          const bot = botsDb.find((b) => b.name.toLowerCase() === String(bName).toLowerCase());
          if (!bot) return { ok: false, code: 1, stdout: '', stderr: 'bot not found' };
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              homeChatId: `home_${bot.id}`,
              workspaceSelector: `path:${bot.path}`,
              chats: [{ id: `home_${bot.id}`, title: 'Home Chat', isHome: true }],
            }),
            stderr: '',
          };
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          // 故意返回全量终端列表以同时验证客户端侧 worktreePath/worktreeId 归属强校验
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { terminals: terminalsDb } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { runs: runsDb, nextCursor: null } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'run-current') {
          const h = args[args.indexOf('--from') + 1];
          const hit = runsDb.find((r) => r.coordinator_handle === h) || null;
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { run: hit } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-list') {
          const runId = args[args.indexOf('--run') + 1];
          const pendingOnly = args.includes('pending');
          const rows = gatesDb.filter((g) => g.run_id === runId && (!pendingOnly || g.status === 'pending'));
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { gates: rows } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-resolve') {
          gateResolveCalls += 1;
          const gid = args[args.indexOf('--id') + 1];
          const from = args[args.indexOf('--from') + 1];
          const resText = args[args.indexOf('--resolution') + 1];
          const gate = gatesDb.find((g) => g.id === gid);
          const ownerRun = runsDb.find((r) => r.id === gate?.run_id);
          if (!gate || !ownerRun || ownerRun.coordinator_handle !== from) {
            return { ok: false, code: 1, stdout: '', stderr: 'unauthorized_or_not_found' };
          }
          gate.status = 'resolved';
          gate.resolution = resText;
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { gate } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          const tsIdx = args.indexOf('--terminal-state');
          const filterTs = tsIdx >= 0 ? args[tsIdx + 1] : '';
          const rows = filterTs ? workersDb.filter((w) => w.terminalState === filterTs) : workersDb;
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ result: { workers: rows, counts: { active: 2, reclaimable: 1 } } }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-show') {
          const dispId = args[args.indexOf('--dispatch') + 1];
          if (dispId === manualContextOnlyDispatch.id) {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({
                result: {
                  dispatch: manualContextOnlyDispatch,
                  worker: { state: 'unsupervised', stage: 'dispatched', agent_terminal_handle: 'term_manual_a' },
                  observation: { agentWait: null },
                },
              }),
              stderr: '',
            };
          }
          const hit = workersDb.find((w) => w.dispatchId === dispId);
          if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'not found' };
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                dispatch: { id: hit.dispatchId, run_id: hit.runId, task_id: hit.taskId, status: hit.dispatchStatus },
                worker: { state: hit.workerState, stage: 'running', agent_terminal_handle: hit.agentTerminalHandle },
                observation: { agentWait: null },
              },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-read') {
          const dispId = args[args.indexOf('--dispatch') + 1];
          const hit = workersDb.find((w) => w.dispatchId === dispId);
          if (!hit) return { ok: false, code: 1, stdout: '', stderr: 'not found' };
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: { dispatchId: dispId, source: 'terminal', terminal: { tail: [hit.transcript], status: 'running' } },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-stop') {
          const dispId = args[args.indexOf('--dispatch') + 1];
          stoppedDispatches.push(dispId);
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { dispatchId: dispId, state: 'stopped', processAction: 'closed' } }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-release') {
          const dispId = args[args.indexOf('--dispatch') + 1];
          releasedDispatches.push(dispId);
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { dispatchId: dispId, state: 'released', processAction: 'closed' } }), stderr: '' };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          agentSendCount += 1;
        }
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    await svc.start();

    try {
      const chARes = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'BotA',
        botId: 'aib_iso_a',
        secret: 'sec_iso_a',
        sessionMode: 'personal',
        allowedUsers: 'alice',
      });
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: chARes.id, userId: 'alice' });

      const chBRes = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botName: 'BotB',
        botId: 'aib_iso_b',
        secret: 'sec_iso_b',
        sessionMode: 'personal',
        allowedUsers: 'bob',
      });
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: chBRes.id, userId: 'bob' });
      await flushAsync(30);

      const sockA = FakeWebSocket.instances[0];
      const sockB = FakeWebSocket.instances[1];
      const chA = svc.channels.get(chARes.id);
      const chB = svc.channels.get(chBRes.id);

      // 2) 后台门禁主动推送隔离：BotA 的门禁 gate_only_a 仅推给 alice (sockA)，bob (sockB) 零误收，且未绑定项目 gate_only_x 不外泄
      const pollOut = await svc.pollPendingDecisionGates();
      assert.equal(pollOut.pushed, 1);

      const aliceGateCards = sockA.sentFrames.filter(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.template_card?.source?.desc === 'WeCom Bot · 编排决策门禁',
      );
      const bobGateCards = sockB.sentFrames.filter(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.template_card?.source?.desc === 'WeCom Bot · 编排决策门禁',
      );
      assert.equal(aliceGateCards.length, 1, 'BotA Owner alice 应且仅应收到 BotA 的 1 张待审批门禁卡');
      assert.equal(bobGateCards.length, 0, 'BotB Owner bob 绝不能收到 BotA 或无关项目的门禁卡');

      // 3) bob 在 BotB 通道尝试枚举 /gates、跨 Bot 裁决 gate_only_a、伪造门禁卡片点击：全部严格拦截且零状态篡改
      sockB.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_gates' },
        body: { msgid: 'm_iso_b1', chattype: 'single', from: { userid: 'bob' }, msgtype: 'text', text: { content: '/gates all' } },
      });
      sockB.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_hijack_gate' },
        body: { msgid: 'm_iso_b2', chattype: 'single', from: { userid: 'bob' }, msgtype: 'text', text: { content: '/gates approve gate_only_a' } },
      });
      sockB.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_bob_forged_gate_card' },
        body: {
          msgid: 'm_iso_b3',
          aibotid: 'aib_iso_b',
          chattype: 'single',
          from: { userid: 'bob' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: `${ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX}gate_only_a`,
              task_id: 'forged_gate_tid',
            },
          },
        },
      });
      await flushAsync(60);

      const bobGatesText = sockB.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_bob_gates' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(
        bobGatesText.includes('共 0 个') && !bobGatesText.includes('gate_only_a') && !bobGatesText.includes('gate_only_x'),
        'BotB /gates all 不得暴露其他 Bot 门禁',
      );
      const bobHijackGateText = sockB.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_bob_hijack_gate' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(bobHijackGateText.includes('🔒'), '跨 Bot 命令行裁决门禁必须显式拒绝');
      assert.equal(gatesDb[0].status, 'pending', 'BotB Owner 跨 Bot 攻击绝不能修改 BotA 门禁状态');
      assert.equal(gateResolveCalls, 0);

      // 4) bob 在 BotB 通道执行 `/workers` 及跨 Bot 操作 BotA 的 Worker（show/read/stop/release + 卡片回调）：严格隔离
      sockB.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_bob_workers_list' },
        body: { msgid: 'm_iso_bw1', chattype: 'single', from: { userid: 'bob' }, msgtype: 'text', text: { content: '/workers' } },
      });
      for (const [reqId, mid, cmdTxt] of [
        ['cb_bob_w_show_a', 'm_iso_bw2', '/workers show ctx_worker_a1'],
        ['cb_bob_w_read_a', 'm_iso_bw3', '/workers read ctx_worker_a1'],
        ['cb_bob_w_stop_a', 'm_iso_bw4', '/workers stop ctx_worker_a1'],
        ['cb_bob_w_rel_a', 'm_iso_bw5', '/workers release ctx_worker_a1'],
        ['cb_bob_w_manual_a', 'm_iso_bw6', '/workers show ctx_manual_a2'],
      ]) {
        sockB.emitServerFrame({
          cmd: 'aibot_msg_callback',
          headers: { req_id: reqId },
          body: { msgid: mid, chattype: 'single', from: { userid: 'bob' }, msgtype: 'text', text: { content: cmdTxt } },
        });
      }
      sockB.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_bob_forged_worker_stop' },
        body: {
          msgid: 'm_iso_bw7',
          aibotid: 'aib_iso_b',
          chattype: 'single',
          from: { userid: 'bob' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: ORCHESTRATION_CARD_KEYS.WORKER_STOP,
              task_id: 'forged_wrk_tid',
              selected_items: {
                selected_item: [
                  { question_key: ORCHESTRATION_CARD_KEYS.WORKER_QUESTION_KEY, option_ids: { option_id: ['ctx_worker_a1'] } },
                ],
              },
            },
          },
        },
      });
      await flushAsync(80);

      const bobWorkersListMd = sockB.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_bob_workers_list' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(
        bobWorkersListMd.includes('ctx_worker_b1')
        && bobWorkersListMd.includes('reclaimable=1')
        && !bobWorkersListMd.includes('active=')
        && !bobWorkersListMd.includes('ctx_worker_a1')
        && !bobWorkersListMd.includes('ctx_worker_x1'),
        'BotB /workers 仅列出归属 BotB 的 Worker 与终端计数，绝不混入全局或其他 Bot 数据',
      );
      for (const reqId of ['cb_bob_w_show_a', 'cb_bob_w_read_a', 'cb_bob_w_stop_a', 'cb_bob_w_rel_a', 'cb_bob_w_manual_a']) {
        const txt = sockB.sentFrames.find((f) => f.headers?.req_id === reqId && f.body?.stream?.finish === true)?.body?.stream?.content || '';
        assert.ok(txt.includes('🔒') && !txt.includes('payload_a') && !txt.includes('task_a_manual'), `${reqId} 必须严格拦截跨 Bot 访问`);
      }
      assert.deepEqual(stoppedDispatches, [], '跨 Bot stop 指令与伪造卡片均不得触发 worker-stop');
      assert.deepEqual(releasedDispatches, [], '跨 Bot release 指令不得触发 worker-release');
      assert.equal(chB.queue.tasks.length, 0);

      // BotA Owner alice 在本通道可正常查询同属 run_a 的 context-only 手动派发实例 ctx_manual_a2
      sockA.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_alice_manual_show' },
        body: { msgid: 'm_iso_a_m1', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: '/workers show ctx_manual_a2' } },
      });
      await flushAsync(40);
      const aliceManualShowMd = sockA.sentFrames.find(
        (f) => f.headers?.req_id === 'cb_alice_manual_show' && f.body?.stream?.finish === true,
      )?.body?.stream?.content || '';
      assert.ok(aliceManualShowMd.includes('task_a_manual'), '同 Bot 归属的 context-only dispatch 允许本人正常查看');

      // 5) Issue #2 回归：alice 首次点击门禁卡完成裁决 → 卡片按钮变为 `__wecom_gate:submit:done`；
      //    随后连续重复点击完成卡（含缓存命中 + 缓存淘汰后 + approve:done + 残缺内置键），均静默/回执忽略，绝不向 chA.queue 排入模型回调任务！
      const pushedGateCard = aliceGateCards[0].body.template_card;
      sockA.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_alice_resolve_1' },
        body: {
          msgid: 'm_iso_a_ev1',
          aibotid: 'aib_iso_a',
          chattype: 'single',
          from: { userid: 'alice' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: pushedGateCard.button_list[0].key,
              task_id: pushedGateCard.task_id,
              selected_items: {
                selected_item: [
                  { question_key: ORCHESTRATION_CARD_KEYS.GATE_QUESTION_KEY, option_ids: { option_id: ['opt_0'] } },
                ],
              },
            },
          },
        },
      });
      await flushAsync(50);

      assert.equal(gatesDb[0].status, 'resolved');
      assert.equal(gatesDb[0].resolution, '确认切换账本');
      assert.equal(gateResolveCalls, 1);

      const resolvedUpdateFrame = sockA.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_alice_resolve_1',
      );
      assert.ok(Boolean(resolvedUpdateFrame));
      const doneKey = resolvedUpdateFrame.body.template_card.button_list[0].key;
      assert.equal(doneKey, `${ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX}done`);

      const msgFramesBeforeRepeat = sockA.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length;

      // 重复点击 #1：sentCards 缓存仍在
      sockA.emitServerFrame({
        cmd: 'aibot_event_callback',
        headers: { req_id: 'ev_alice_done_repeat_1' },
        body: {
          msgid: 'm_iso_a_done_1',
          aibotid: 'aib_iso_a',
          chattype: 'single',
          from: { userid: 'alice' },
          msgtype: 'event',
          event: {
            eventtype: 'template_card_event',
            template_card_event: {
              card_type: 'button_interaction',
              event_key: doneKey,
              task_id: pushedGateCard.task_id,
            },
          },
        },
      });
      await flushAsync(40);

      // 重复点击 #2：sentCards 缓存已淘汰清空 + approve:done + 残缺内置前缀 `__wecom_gate:submit:`
      chA.sentCards.clear();
      for (const [idx, keyCandidate] of [
        [2, doneKey],
        [3, `${ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX}done`],
        [4, ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX],
      ]) {
        sockA.emitServerFrame({
          cmd: 'aibot_event_callback',
          headers: { req_id: `ev_alice_done_repeat_${idx}` },
          body: {
            msgid: `m_iso_a_done_${idx}`,
            aibotid: 'aib_iso_a',
            chattype: 'single',
            from: { userid: 'alice' },
            msgtype: 'event',
            event: {
              eventtype: 'template_card_event',
              template_card_event: {
                card_type: 'button_interaction',
                event_key: keyCandidate,
                task_id: pushedGateCard.task_id,
              },
            },
          },
        });
      }
      await flushAsync(50);

      assert.equal(chA.queue.tasks.length, 0, '重复点击完成卡绝不能排入 [企业微信模板卡片交互回调] 模型任务');
      assert.equal(agentSendCount, 0, '重复点击完成卡绝不能触发 orca agent send');
      assert.equal(gateResolveCalls, 1, '重复点击完成卡绝不能重复调用 gate-resolve');
      assert.equal(
        sockA.sentFrames.filter((f) => f.cmd === 'aibot_send_msg').length,
        msgFramesBeforeRepeat,
        '重复点击完成卡绝不能额外刷屏推送新聊天消息',
      );
      assert.ok(
        sockA.sentFrames.some((f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_alice_done_repeat_1')
        && sockA.sentFrames.some((f) => f.cmd === 'aibot_respond_update_msg' && f.headers?.req_id === 'ev_alice_done_repeat_2'),
        '点击门禁完成卡应直接返回原位卡片成功回执',
      );
    } finally {
      await svc.stop();
    }
  });
});
