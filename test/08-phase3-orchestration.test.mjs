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

      // (c) 用户先执行 `/workers active`（展示 #1 ctx_active_second），随后执行 `/workers stop 1`：必须命中 ctx_active_second 而非全局第 1 项 ctx_reclaim_first！
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_active_only' },
        body: { msgid: 'm_reg_w_act', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers active' } },
      });
      await flushAsync(40);
      sock.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_workers_stop_filtered_1' },
        body: { msgid: 'm_reg_w_stop1', chattype: 'single', from: { userid: 'alex' }, msgtype: 'text', text: { content: '/workers stop 1' } },
      });
      await flushAsync(40);
      assert.deepEqual(stoppedDispatchIds, ['ctx_active_second'], '过滤列表后按序号 #1 操作必须严格绑定用户刚看到的 active 列表快照');

      // (d) 切换通道 Owner (`alex` -> `bob`) 时必须清空 notifiedGateIds，新 Owner 可立即收到当前剩余 3 个未决门禁的主动推卡
      await svc.dispatchPanelRpc('wecom-bot.channel.setOwner', { id: created.id, userId: 'bob' });
      assert.equal(ch.notifiedGateIds.size, 0);
      assert.equal(ch.lastWorkersList.length, 0);
      clock += 20_000;
      const bobPoll = await svc.pollPendingDecisionGates();
      assert.equal(bobPoll.pushed, 3, '新任 Owner 必须立即收到剩余 3 个未决门禁卡片');
    } finally {
      await svc.stop();
    }
  });
});
