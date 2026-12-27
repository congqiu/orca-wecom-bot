import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  bareSessionId,
  formatBotDisplayLabel,
  formatSessionSelector,
  isTerminalSessionSelector,
  listAllOrcaBots,
  matchKnownOrcaBot,
  normalizeEnvironmentSelector,
  normalizeWorktreeSelector,
  parseEnvironmentsArray,
  parseInlineRemoteBots,
  resolveFocusedTarget,
  sameEnvironment,
  scopeCliExecutor,
} from '../src/orca-cli-locator.mjs';
import { allocateBotSession, parseTerminalTurnOutput, runBotTurn } from '../src/orca-bridge.mjs';
import { resolveBotOrchestrationScope } from '../src/orca-orchestration.mjs';
import { encryptWeComMedia } from '../src/wecom-media.mjs';
import {
  STORE_KEYS, WeComBotService, buildChannelSnapshotView, buildHelpMarkdown,
  formatMissingOrcaBotHint, mergeCoalescedInboundItems,
} from '../src/worker.mjs';
import {
  FakeWebSocket, createFakeOrcaHost, flushAsync, setupIsolatedTempHome,
} from './helpers.mjs';

const sandbox = setupIsolatedTempHome('orca-wecom-remote-env-');
after(() => sandbox.cleanup());

function extractEnvFlag(args) {
  const idx = args.indexOf('--environment');
  return idx >= 0 ? String(args[idx + 1] ?? '') : '';
}

function stripEnvFlag(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--environment') {
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

describe('跨机器配对 Orca 环境 (--environment) 全链路支持', () => {
  test('环境选择器归一化、CLI 作用域包装、多环境 Bot 发现与同名隔离匹配', async () => {
    assert.equal(normalizeEnvironmentSelector(''), '');
    assert.equal(normalizeEnvironmentSelector('local'), '');
    assert.equal(normalizeEnvironmentSelector('LOCALHOST'), '');
    assert.equal(normalizeEnvironmentSelector('this machine'), '');
    assert.equal(normalizeEnvironmentSelector('ssh:dev-box'), '');
    assert.equal(normalizeEnvironmentSelector('runtime:env-b-01'), 'env-b-01');
    assert.equal(normalizeEnvironmentSelector('--environment env-b-01'), 'env-b-01');
    assert.equal(normalizeEnvironmentSelector('--on env-b-01'), 'env-b-01');
    assert.equal(normalizeEnvironmentSelector('relayed-wsl:Ubuntu'), 'relayed-wsl:Ubuntu');
    assert.equal(normalizeEnvironmentSelector('--evil-flag'), '');
    // 非字符串对象输入严禁转成 "[object Object]"
    assert.equal(normalizeEnvironmentSelector({ name: 'Server B', on: 'env-b' }), '');
    assert.equal(normalizeEnvironmentSelector(123), '');
    assert.equal(normalizeEnvironmentSelector(null), '');
    assert.equal(formatBotDisplayLabel('bot1', '', ''), 'bot1');
    assert.equal(formatBotDisplayLabel('bot1', 'env-b', 'Server B'), 'bot1 @ Server B');

    const envs = parseEnvironmentsArray({
      result: {
        environments: [
          { id: 'env-b', name: 'Server B', online: true, platform: 'linux' },
          { id: 'env-c', name: 'Mac Mini', status: 'offline', platform: 'darwin' },
        ],
      },
    });
    assert.equal(envs.length, 2);
    assert.equal(envs[0].selector, 'env-b');
    assert.equal(envs[0].online, true);
    assert.equal(envs[1].online, false);
    assert.equal(sameEnvironment('env-b', 'Server B', envs), true);
    assert.equal(sameEnvironment('runtime:env-b', 'env-b', envs), true);
    assert.equal(sameEnvironment('env-b', '', envs), false);

    // scopeCliExecutor：本机零包装，远端幂等附加 --environment
    const seenCalls = [];
    const baseCli = async (args) => {
      seenCalls.push(args);
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };
    const localScoped = scopeCliExecutor(baseCli, 'local');
    assert.equal(localScoped, baseCli);
    const remoteScoped = scopeCliExecutor(baseCli, 'runtime:env-b');
    await remoteScoped(['bot', 'chats', '--bot', 'bot1', '--json']);
    await remoteScoped(['bot', 'chats', '--bot', 'bot1', '--environment', 'env-b', '--json']);
    assert.deepEqual(seenCalls[0], ['bot', 'chats', '--bot', 'bot1', '--json', '--environment', 'env-b']);
    assert.deepEqual(seenCalls[1], ['bot', 'chats', '--bot', 'bot1', '--environment', 'env-b', '--json']);

    // 真实 Orca `bot list --json` 结构：无 workspaceId/path，且本地返回 bots 数组混排远端 server:{name,on} 对象
    const realMixedPayload = {
      result: {
        bots: [
          { id: 'bot_a1', name: 'bot1', agent: 'codex', paused: false, specialty: 'local', linked: [] },
          { id: 'bot_a_explicit_local', name: 'local-with-server', agent: 'codex', paused: false, server: { name: 'MacBook', on: 'local' } },
          { id: 'bot_b1', name: 'bot1', agent: 'claude', paused: false, specialty: 'remote-b', linked: [], server: { name: 'Server B', on: 'env-b' } },
          { id: 'bot_c1', name: 'bot-on-c', agent: 'codex', paused: false, specialty: 'offline-c', linked: [], server: { name: 'Offline Box', on: '--environment env-c' } },
        ],
      },
    };
    const inlineParsed = parseInlineRemoteBots(realMixedPayload, envs);
    assert.equal(inlineParsed.length, 2, 'server.on === "local" 绝不回退到 server.name 误判为远端');
    assert.equal(inlineParsed[0].environment, 'env-b');
    assert.equal(inlineParsed[0].environmentName, 'Server B');
    assert.equal(inlineParsed[1].environment, 'env-c');
    assert.ok(!inlineParsed.some((b) => b.environment.includes('[object Object]')));
    assert.ok(!inlineParsed.some((b) => b.environment === 'MacBook'));

    // listAllOrcaBots：真实 bots 混排 server:{name,on} + 远端 env-c 已知 online:false 时，
    // 1) 不产出 "[object Object]" 幻影 Bot；
    // 2) 对 online:false 的 env-c 直接跳过 CLI 探测（零超时阻塞），且记入 failedEnvironments；
    // 3) 不凭过期内联数据把 env-c 从 failedEnvironments 移除（保持离线容错不误报 botMissing）。
    const probedRemoteEnvs = [];
    const discovered = await listAllOrcaBots({
      runCli: async (args) => {
        const env = extractEnvFlag(args);
        const cmd = stripEnvFlag(args);
        if (cmd[0] === 'environment' && cmd[1] === 'list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                environments: [
                  { id: 'env-b', name: 'Server B', online: true },
                  { id: 'env-c', name: 'Offline Box', online: false },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (cmd[0] === 'bot' && cmd[1] === 'list') {
          if (env) probedRemoteEnvs.push(env);
          if (!env) {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify(realMixedPayload),
              stderr: '',
            };
          }
          if (env === 'env-b') {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({
                bots: [
                  { id: 'bot_b1', name: 'bot1', agent: 'claude', paused: false, specialty: 'remote-b', linked: [] },
                  // 远端自身也可能返回其他 server 的混排条目，必须被过滤掉不误算到 env-b
                  { id: 'bot_other', name: 'other', agent: 'codex', paused: false, server: { name: 'Machine A', on: 'env-a' } },
                ],
              }),
              stderr: '',
            };
          }
          return { ok: false, code: 1, stdout: '', stderr: 'connection refused' };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
      },
    });

    assert.equal(discovered.ok, true);
    assert.deepEqual(probedRemoteEnvs, ['env-b'], 'online===false 的离线环境应跳过 CLI 探测，避免阻塞热路径');
    assert.equal(discovered.bots.length, 3, '应包含本机 bot1、server.on=local 的本机 Bot 与可达远端 env-b 的 bot1，不含幻影或离线内联条目');
    const explicitLocalBot = discovered.bots.find((b) => b.id === 'bot_a_explicit_local');
    assert.ok(explicitLocalBot);
    assert.equal(explicitLocalBot.environment, '', 'server:{name:"MacBook",on:"local"} 必须保持为本机环境');
    assert.ok(!discovered.bots.some((b) => String(b.environment).includes('[object Object]')));
    assert.ok(!discovered.bots.some((b) => b.name === 'other'));
    assert.ok(discovered.loadedEnvironments.includes(''));
    assert.ok(discovered.loadedEnvironments.includes('env-b'));
    assert.ok(discovered.failedEnvironments.includes('env-c'), '离线环境 env-c 必须留在 failedEnvironments 中');
    assert.equal(discovered.environments.find((e) => e.selector === 'env-c')?.reachable, false);

    // 外部直接传入未含 selector 字段的 raw environments 对象时，listAllOrcaBots 自动归一化并正常探测
    const rawEnvDiscovered = await listAllOrcaBots({
      environments: [{ id: 'env-b', name: 'Server B' }],
      runCli: async (args) => {
        const env = extractEnvFlag(args);
        const cmd = stripEnvFlag(args);
        if (cmd[0] === 'bot' && cmd[1] === 'list' && env === 'env-b') {
          return { ok: true, code: 0, stdout: JSON.stringify({ bots: [{ id: 'bot_b1', name: 'bot1' }] }), stderr: '' };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ bots: [] }), stderr: '' };
      },
    });
    assert.equal(rawEnvDiscovered.bots.length, 1);
    assert.equal(rawEnvDiscovered.bots[0].environment, 'env-b');

    // 本机 CLI 失败时，本机通道视图绝不置 envUnreachable=true（避免面板误显「远端离线」）
    const fakeLocalCh = {
      config: { id: 'ch_loc', name: 'bot1', botName: 'bot1', environment: '', environmentName: '', botId: 'aib_1', allowedUsers: [] },
      sessions: new Map(),
      blockedSenders: [],
      queue: { pendingCount: 0, activeCount: 0 },
    };
    const localFailView = buildChannelSnapshotView(fakeLocalCh, {
      knownBots: [],
      knownEnvironments: discovered.environments,
      failedEnvironments: [''],
      loadedEnvironments: [],
    });
    assert.equal(localFailView.isRemote, false);
    assert.equal(localFailView.envUnreachable, false);
    assert.equal(localFailView.botMissing, false);

    // 文案空格与远端帮助说明一致性
    assert.match(formatMissingOrcaBotHint('bot1', []), /未在本机 Orca 中找到绑定的 Bot「bot1」/);
    assert.match(formatMissingOrcaBotHint('bot1', [], { environment: 'env-b', environmentName: 'Server B' }), /未在远端机器「Server B」的 Orca 中找到绑定的 Bot「bot1」/);
    const remoteHelp = buildHelpMarkdown({
      sessionMode: 'personal',
      canUseOwnerTools: true,
      environment: 'env-b',
      environmentName: 'Server B',
    });
    assert.match(remoteHelp, /管理与触发远端 Orca（Server B）定时自动化任务/);
    assert.match(remoteHelp, /查看远端 Orca（Server B）活跃 Worktree/);

    // 真实字段集（bots 无 workspaceId/path）：仅凭 workspace.list 补齐的 hostId 也能精准区分 A/B 同名 Bot
    const focusA = resolveFocusedTarget(
      { workspaceId: 'ws_a_bot1', hostId: 'local', displayName: 'bot1', branch: '' },
      discovered.bots,
      [],
      discovered.environments,
    );
    assert.equal(focusA.kind, 'bot');
    assert.equal(focusA.botName, 'bot1');
    assert.equal(focusA.environment || '', '');

    const focusB = resolveFocusedTarget(
      { workspaceId: 'ws_b_bot1', hostId: 'runtime:env-b', displayName: 'bot1', branch: '' },
      discovered.bots,
      [],
      discovered.environments,
    );
    assert.equal(focusB.kind, 'bot');
    assert.equal(focusB.botName, 'bot1');
    assert.equal(focusB.environment, 'env-b');
    assert.equal(focusB.environmentName, 'Server B');

    // 当 workspace.list 不可用或被截断（无 hostId）且 A/B 存在同名 bot1 时，fail-closed 返回 unknown 避免静默误判为本机
    const focusAmbiguous = resolveFocusedTarget(
      { workspaceId: 'ws_unknown', displayName: 'bot1', branch: '' },
      discovered.bots,
      [],
      discovered.environments,
    );
    assert.equal(focusAmbiguous.kind, 'unknown');

    // matchKnownOrcaBot：严格按 environment 隔离；远端离线时返回 indeterminate 而非误报 missing
    const matchLocal = matchKnownOrcaBot(
      { botName: 'bot1', environment: '' },
      discovered.bots,
      {
        knownEnvironments: discovered.environments,
        loadedEnvironments: discovered.loadedEnvironments,
        failedEnvironments: discovered.failedEnvironments,
      },
    );
    assert.equal(matchLocal.kind, 'exact');
    assert.equal(matchLocal.bot.id, 'bot_a1');

    const matchRemote = matchKnownOrcaBot(
      { botName: 'bot1', environment: 'env-b' },
      discovered.bots,
      {
        knownEnvironments: discovered.environments,
        loadedEnvironments: discovered.loadedEnvironments,
        failedEnvironments: discovered.failedEnvironments,
      },
    );
    assert.equal(matchRemote.kind, 'exact');
    assert.equal(matchRemote.bot.id, 'bot_b1');

    const matchOffline = matchKnownOrcaBot(
      { botName: 'bot-on-c', environment: 'env-c' },
      discovered.bots,
      {
        knownEnvironments: discovered.environments,
        loadedEnvironments: discovered.loadedEnvironments,
        failedEnvironments: discovered.failedEnvironments,
      },
    );
    assert.equal(matchOffline.kind, 'indeterminate');
    assert.equal(matchOffline.reason, 'environment_unreachable');

    const matchMissingOnB = matchKnownOrcaBot(
      { botName: 'deleted-bot', environment: 'env-b' },
      discovered.bots,
      {
        knownEnvironments: discovered.environments,
        loadedEnvironments: discovered.loadedEnvironments,
        failedEnvironments: discovered.failedEnvironments,
      },
    );
    assert.equal(matchMissingOnB.kind, 'missing');
  });

  test('端到端：A 机器插件聚焦并绑定 B 机器 bot1，全链路对话、控制指令、离线容错与换绑隔离', async () => {
    const host = createFakeOrcaHost({
      initialWorkspace: { workspaceId: 'ws_b_bot1', displayName: 'bot1', branch: '' },
    });
    // 扩展 fake host 支持 host.call('workspace.list') 返回本机与远端同名工作区
    const origHostCall = host.host.call;
    host.host.call = async (method, params) => {
      if (method === 'workspace.list') {
        return {
          workspaces: [
            { id: 'ws_a_bot1', kind: 'folder', name: 'bot1', path: '/home/a/.orca/bots/bot1', branch: null, hostId: 'local' },
            { id: 'ws_b_bot1', kind: 'folder', name: 'bot1', path: '/home/b/.orca/bots/bot1', branch: null, hostId: 'runtime:env-b' },
          ],
          truncated: false,
        };
      }
      return origHostCall(method, params);
    };

    let serverBOnline = true;
    const cliTrace = [];
    const remoteTranscripts = new Map([['sess_b_home', []]]);
    let remoteLaunchSeq = 0;

    const runCli = async (args) => {
      cliTrace.push([...args]);
      const env = extractEnvFlag(args);
      const cmd = stripEnvFlag(args);

      if (cmd[0] === 'environment' && cmd[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            result: {
              environments: [{ id: 'env-b', name: 'Server B', online: serverBOnline }],
            },
          }),
          stderr: '',
        };
      }

      if (env === 'env-b' && !serverBOnline) {
        return { ok: false, code: 1, stdout: '', stderr: 'remote environment env-b unreachable' };
      }

      if (cmd[0] === 'bot' && cmd[1] === 'list') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              bots: [{ id: 'bot_b1', name: 'bot1', agent: 'claude', paused: false, specialty: 'remote-b', linked: [] }],
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            bots: [
              { id: 'bot_a1', name: 'bot1', agent: 'codex', paused: false, specialty: 'local-a', linked: [] },
              { id: 'bot_b1', name: 'bot1', agent: 'claude', paused: false, specialty: 'remote-b', linked: [], server: { name: 'Server B', on: 'env-b' } },
            ],
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'bot' && cmd[1] === 'chats') {
        assert.equal(env, 'env-b', '对远端通道的 bot chats 必须携带 --environment env-b');
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_b_home',
            workspaceSelector: 'path:/home/b/.orca/bots/bot1',
            chats: [
              { id: 'sess_b_home', title: 'Home Chat', isHome: true },
              ...([...remoteTranscripts.keys()]
                .filter((id) => id !== 'sess_b_home')
                .map((id) => ({ id, title: `Remote ${id}` }))),
            ],
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'launch') {
        assert.equal(env, 'env-b', 'agent launch 必须发往远端 env-b');
        const newId = `sess_b_new_${++remoteLaunchSeq}`;
        remoteTranscripts.set(newId, []);
        return { ok: true, code: 0, stdout: JSON.stringify({ sessionId: newId }), stderr: '' };
      }

      if (cmd[0] === 'chat' && cmd[1] === 'rename') {
        assert.equal(env, 'env-b', 'chat rename 必须发往远端 env-b');
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'read') {
        assert.equal(env, 'env-b', 'agent read 必须发往远端 env-b');
        const sid = String(cmd[2] || '').replace(/^orca_session_id:/, '');
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ state: 'done', messages: remoteTranscripts.get(sid) || [] }),
          stderr: '',
        };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'send') {
        assert.equal(env, 'env-b', 'agent send 必须发往远端 env-b');
        const sid = String(cmd[2] || '').replace(/^orca_session_id:/, '');
        const text = String(cmd[3] || '');
        const list = remoteTranscripts.get(sid) || [];
        list.push({ id: `u_${list.length + 1}`, role: 'user', content: text });
        list.push({ id: `a_${list.length + 1}`, role: 'assistant', content: `来自 Server B 的回复：已收到「${text.slice(-24)}」` });
        remoteTranscripts.set(sid, list);
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: `req_b_${list.length}` }), stderr: '' };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'wait') {
        assert.equal(env, 'env-b', 'agent wait 必须发往远端 env-b');
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done', outcome: 'success' }), stderr: '' };
      }

      if (cmd[0] === 'worktree' && cmd[1] === 'ps') {
        assert.equal(env, 'env-b', '/ps 必须发往远端 env-b');
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            totalCount: 1,
            worktrees: [{ repo: 'server-b-repo', branch: 'main', liveTerminalCount: 1, hasAttachedPty: true }],
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'automations' && cmd[1] === 'list') {
        assert.equal(env, 'env-b', '/cron 必须发往远端 env-b');
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            automations: [{ id: 'auto_b1', name: 'B机巡检', enabled: true, agentId: 'codex', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }],
          }),
          stderr: '',
        };
      }

      return { ok: false, code: 1, stdout: '', stderr: `unhandled: ${args.join(' ')}` };
    };

    const sockets = [];
    class TrackedFakeWs extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: TrackedFakeWs,
      runCli,
      followUpIntervalMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 0,
    });
    await svc.start();

    try {
      // 1. 快照精准聚焦 B 机器的 bot1，且枚举本机+远端全部 knownBots
      const snapBefore = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      assert.equal(snapBefore.focus.kind, 'bot');
      assert.equal(snapBefore.focus.botName, 'bot1');
      assert.equal(snapBefore.focus.environment, 'env-b');
      assert.equal(snapBefore.focus.environmentName, 'Server B');
      assert.equal(snapBefore.knownBots.length, 2);
      assert.ok(snapBefore.knownBots.some((b) => b.name === 'bot1' && b.environment === ''));
      assert.ok(snapBefore.knownBots.some((b) => b.name === 'bot1' && b.environment === 'env-b'));

      // 2. 通过面板创建通道（未手传 botName/environment，自动从当前聚焦的远端 bot1 推断）
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        botId: 'aib_remote_b1',
        secret: 'sec_remote_b1_secret',
        sessionMode: 'personal',
        allowedUsers: ['owner_u'],
        ownerUserId: 'owner_u',
      });
      assert.equal(created.ok, true);
      await flushAsync(40);

      const ch = svc.channels.get(created.id);
      assert.equal(ch.config.botName, 'bot1');
      assert.equal(ch.config.environment, 'env-b');
      assert.equal(ch.config.environmentName, 'Server B');
      assert.equal(ch.config.orcaBotId, 'bot_b1');

      // 3. 企微发消息 → 全链路携带 --environment env-b 并返回 B 机器回复
      const ws = sockets[sockets.length - 1];
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_msg_remote_1' },
        body: {
          msgid: 'msg_remote_1',
          chattype: 'single',
          from: { userid: 'owner_u' },
          msgtype: 'text',
          text: { content: '你好 B 机器' },
        },
      });
      await flushAsync(120);

      const finishFrames = ws.sentFrames.filter(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_msg_remote_1' && f.body?.stream?.finish === true,
      );
      assert.equal(finishFrames.length, 1);
      assert.match(finishFrames[0].body.stream.content, /来自 Server B 的回复/);

      // 4. 手机端指令 /ps、/chats、/cron 全部命中 --environment env-b
      for (const [reqId, msgId, text, expectedRe] of [
        ['req_ps_b', 'msg_ps_b', '/ps', /远端：Server B[\s\S]*server-b-repo/],
        ['req_chats_b', 'msg_chats_b', '/chats', /sess_b_home/],
        ['req_cron_b', 'msg_cron_b', '/cron', /B机巡检/],
      ]) {
        ws.emitServerFrame({
          cmd: 'aibot_msg_callback',
          headers: { req_id: reqId },
          body: {
            msgid: msgId,
            chattype: 'single',
            from: { userid: 'owner_u' },
            msgtype: 'text',
            text: { content: text },
          },
        });
        await flushAsync(100);
        const done = ws.sentFrames.find(
          (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === reqId && f.body?.stream?.finish === true,
        );
        assert.ok(done, `${text} 应返回完整回复`);
        assert.match(done.body.stream.content, expectedRe);
      }

      // 5. 远端通道禁止挂载本机 127.0.0.1 wecom_notify MCP，给出明确提示
      const mcpRes = await svc.dispatchPanelRpc('wecom-bot.channel.mountMcp', { id: created.id });
      assert.equal(mcpRes.ok, false);
      assert.match(mcpRes.error, /远端机器「Server B」/);

      // 6. 全局 CLI 检测覆盖远端绑定通道，且缓存同样通过 workspace.list 补齐 workspaceId/path 锚点
      const cliCheck = await svc.verifyGlobalCli();
      assert.equal(cliCheck.ok, true);
      assert.match(cliCheck.message, /配对远端环境/);
      const cachedRemoteBot = svc.knownBotsCache.bots.find((b) => b.id === 'bot_b1');
      assert.equal(cachedRemoteBot?.workspaceId, 'ws_b_bot1');
      assert.equal(cachedRemoteBot?.path, '/home/b/.orca/bots/bot1');

      // 7. 入站小文本附件自动内联到发往远端 Bot 的 prompt 中，且移除本机路径读取与 [[wecom:file:...]] 回传指令
      const aesKey = Buffer.alloc(32, 0x42).toString('base64');
      const cipherFile = encryptWeComMedia(Buffer.from('hello from A machine file', 'utf8'), aesKey);
      svc.mediaFetch = async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-disposition', 'attachment; filename="note.txt"']]),
        arrayBuffer: async () => cipherFile,
      });
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_file_b' },
        body: {
          msgid: 'msg_file_b',
          chattype: 'single',
          from: { userid: 'owner_u' },
          msgtype: 'file',
          file: { url: 'https://wecom.example.com/dl/note.txt', aeskey: aesKey, filename: 'note.txt' },
        },
      });
      await flushAsync(120);
      const sentEntries = remoteTranscripts.get('sess_b_home') || [];
      const textFilePrompt = sentEntries.find((m) => m.role === 'user' && m.content.includes('hello from A machine file'));
      assert.ok(textFilePrompt, '跨机器文本附件内容应内联到远端 Bot 提示词中');
      assert.ok(!textFilePrompt.content.includes('- 本地路径:'), '远端文本附件提示词不得包含宿主机本地路径');
      assert.ok(!textFilePrompt.content.includes('请直接读取并分析该本地文件'), '远端文本附件提示词不得诱导模型读取宿主机文件');

      // 7b. 入站二进制图片发往远端 Bot 时重写附件说明段，不暴露宿主机路径也不诱导模型用 [[wecom:file:/绝对路径]] 回传
      const pngMagic = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0x11)]);
      const cipherImg = encryptWeComMedia(pngMagic, aesKey);
      svc.mediaFetch = async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-disposition', 'attachment; filename="screen.png"']]),
        arrayBuffer: async () => cipherImg,
      });
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_img_b' },
        body: {
          msgid: 'msg_img_b',
          chattype: 'single',
          from: { userid: 'owner_u' },
          msgtype: 'image',
          image: { url: 'https://wecom.example.com/dl/screen.png', aeskey: aesKey },
        },
      });
      await flushAsync(120);
      const imgPrompt = (remoteTranscripts.get('sess_b_home') || []).find((m) => m.role === 'user' && m.content.includes('screen.png'));
      assert.ok(imgPrompt, '远端图片消息应正常派发');
      assert.ok(imgPrompt.content.includes('[跨机器提示]'));
      assert.ok(!imgPrompt.content.includes('- 本地路径:'), '远端图片提示词不得包含宿主机本地路径');
      assert.ok(!imgPrompt.content.includes('请直接读取并查看该本地图片文件'), '远端图片提示词不得要求直接读取宿主机路径');

      // 7c. 合并远端转发图片 + 文本留言时同样不重新拼接本地读取或 [[wecom:file:/绝对路径]] 指令
      const mergedRemote = mergeCoalescedInboundItems([
        { msgType: 'image', rawText: imgPrompt.content, isRemote: true, callbackReqId: 'r1', streamId: 's1' },
        { msgType: 'text', rawText: '帮我看一下这张截图', isRemote: true, callbackReqId: 'r2', streamId: 's2' },
      ]);
      assert.ok(!mergedRemote.text.includes('请直接读取并结合上述本地附件'), '远端合并消息不得重新注入本地附件读取指令');
      assert.ok(!mergedRemote.text.includes('[[wecom:file:/绝对路径]]'), '远端合并消息不得注入本地回传指令');

      // 8. 当 B 机器临时离线时，快照标记 envUnreachable=true 而非误报 botMissing=true
      serverBOnline = false;
      svc.knownBotsCache.at = 0;
      const offlineSnap = await svc.dispatchPanelRpc('wecom-bot.snapshot', {});
      const offlineCh = offlineSnap.channels.find((c) => c.id === created.id);
      assert.equal(offlineCh.isRemote, true);
      assert.equal(offlineCh.envUnreachable, true);
      assert.equal(offlineCh.botMissing, false);

      // 9. 将通道从远端 env-b 换绑到本机同名 bot1 时，自动清空旧远端会话绑定并更新锚点
      serverBOnline = true;
      const switched = await svc.dispatchPanelRpc('wecom-bot.channel.update', {
        id: created.id,
        botName: 'bot1',
        environment: '',
        environmentName: '',
      });
      assert.equal(switched.ok, true);
      assert.equal(ch.config.environment, '');
      assert.equal(ch.config.orcaBotId, 'bot_a1');
      assert.equal(ch.sessions.size, 0, '跨机器换绑后旧远端会话槽位必须清空');

      // 确认全部发往远端的历史调用均未漏传 --environment
      const remoteSends = cliTrace.filter((a) => a[0] === 'agent' && a[1] === 'send');
      assert.ok(remoteSends.length >= 2);
      for (const call of remoteSends) {
        assert.equal(extractEnvFlag(call), 'env-b');
      }
    } finally {
      await svc.stop();
    }
  });

  test('远端 /gates、/workers 编排管控透传 --environment 且与本机同名 Bot 严格隔离，主动通知默认优先本机同名通道', async () => {
    const host = createFakeOrcaHost({
      initialWorkspace: { workspaceId: 'ws_b_bot1', displayName: 'bot1', branch: '' },
    });

    const orchCalls = [];
    const runCli = async (args) => {
      const env = extractEnvFlag(args);
      const cmd = stripEnvFlag(args);
      if (cmd[0] === 'orchestration' || cmd[0] === 'terminal') {
        orchCalls.push({ env, cmd });
      }
      if (cmd[0] === 'environment' && cmd[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ result: { environments: [{ id: 'env-b', name: 'Server B', online: true }] } }),
          stderr: '',
        };
      }
      if (cmd[0] === 'bot' && cmd[1] === 'list') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              bots: [{ id: 'bot_b1', name: 'bot1', agent: 'claude', paused: false, specialty: 'remote-b', linked: [] }],
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            bots: [
              { id: 'bot_a1', name: 'bot1', agent: 'codex', paused: false, specialty: 'local-a', linked: [] },
              { id: 'bot_b1', name: 'bot1', agent: 'claude', paused: false, specialty: 'remote-b', linked: [], server: { name: 'Server B', on: 'env-b' } },
            ],
          }),
          stderr: '',
        };
      }
      if (cmd[0] === 'bot' && cmd[1] === 'chats') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              homeChatId: 'sess_b_home',
              workspaceSelector: 'path:/home/b/.orca/bots/bot1',
              chats: [{ id: 'sess_b_home', title: 'Home Chat', isHome: true }],
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_a_home',
            workspaceSelector: 'path:/home/a/.orca/bots/bot1',
            chats: [{ id: 'sess_a_home', title: 'Home Chat', isHome: true }],
          }),
          stderr: '',
        };
      }
      if (cmd[0] === 'terminal' && cmd[1] === 'list') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              terminals: [{ handle: 'term_b_coord', worktreePath: '/home/b/.orca/bots/bot1' }],
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: '' };
      }
      if (cmd[0] === 'orchestration' && cmd[1] === 'run-list') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              runs: [{ id: 'run_b_1', coordinator_handle: 'term_b_coord', status: 'active' }],
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ runs: [] }), stderr: '' };
      }
      if (cmd[0] === 'orchestration' && cmd[1] === 'gate-list') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              gates: [{ id: 'gate_b_1', status: 'pending', question: '允许在 Server B 发布吗？', options: ['同意', '拒绝'] }],
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ gates: [] }), stderr: '' };
      }
      if (cmd[0] === 'orchestration' && cmd[1] === 'worker-list') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              workers: [{
                dispatchId: 'disp_b_1',
                runId: 'run_b_1',
                taskId: 'task_b_1',
                workerState: 'running',
                terminalState: 'active',
              }],
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ workers: [] }), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: `unhandled: ${args.join(' ')}` };
    };

    const sockets = [];
    class TrackedFakeWs extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: TrackedFakeWs,
      runCli,
      followUpIntervalMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 0,
    });
    await svc.start();

    try {
      // 先创建远端 bot1 @ Server B，再创建本机同名 bot1
      const remoteCh = await svc.createChannel({
        name: 'bot1-remote',
        botName: 'bot1',
        environment: 'env-b',
        environmentName: 'Server B',
        botId: 'aib_remote_only',
        secret: 'sec_remote_only',
        sessionMode: 'personal',
        allowedUsers: ['owner_u'],
        ownerUserId: 'owner_u',
        defaultChatTarget: 'single:owner_u',
      });
      const localCh = await svc.createChannel({
        name: 'bot1-local',
        botName: 'bot1',
        environment: '',
        botId: 'aib_local_only',
        secret: 'sec_local_only',
        sessionMode: 'personal',
        allowedUsers: ['owner_u'],
        ownerUserId: 'owner_u',
        defaultChatTarget: 'single:owner_u',
      });
      assert.equal(remoteCh.ok, true);
      assert.equal(localCh.ok, true);
      await flushAsync(40);

      // 主动通知未指定 environment 时，优先命中本机 bot1 通道（不串发到远端同名通道）
      const notifyRes = await svc.handleProactiveNotify({
        bot_name: 'bot1',
        markdown: '本地巡检完成',
      });
      assert.equal(notifyRes.ok, true);
      assert.equal(notifyRes.data.channelId, localCh.id);

      // 在远端通道发 /gates 与 /workers → 全部透传 --environment env-b 并返回 Server B 数据
      const remoteWs = sockets[0];
      for (const [reqId, msgId, text, expectedRe] of [
        ['req_gates_b', 'msg_gates_b', '/gates', /允许在 Server B 发布吗/],
        ['req_workers_b', 'msg_workers_b', '/workers', /disp_b_1/],
      ]) {
        remoteWs.emitServerFrame({
          cmd: 'aibot_msg_callback',
          headers: { req_id: reqId },
          body: {
            msgid: msgId,
            chattype: 'single',
            from: { userid: 'owner_u' },
            msgtype: 'text',
            text: { content: text },
          },
        });
        await flushAsync(100);
        const done = remoteWs.sentFrames.find(
          (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === reqId && f.body?.stream?.finish === true,
        );
        assert.ok(done, `${text} 应返回完整回复`);
        assert.match(done.body.stream.content, expectedRe);
      }

      // 确认远端通道不会把远端 orcaBotPath 纳入本机出站文件读取白名单（防本机同名目录越界读取）
      const fakeOverlapDir = path.join(sandbox.tmpHome, 'overlap-bot-dir');
      fs.mkdirSync(fakeOverlapDir, { recursive: true });
      const localSecretFile = path.join(fakeOverlapDir, 'local-only.txt');
      fs.writeFileSync(localSecretFile, 'host-machine-file', 'utf8');
      const rch = svc.channels.get(remoteCh.id);
      rch.config.orcaBotPath = fakeOverlapDir;
      const notifyBlocked = await svc.handleProactiveNotify({
        channel_id: remoteCh.id,
        chat_target: 'group:grp_external',
        file_path: localSecretFile,
      });
      assert.equal(notifyBlocked.ok, false);
      assert.equal(notifyBlocked.status, 403, '远端通道非本人外发严禁按远端 orcaBotPath 读取本机同名目录文件');

      assert.ok(orchCalls.length >= 4);
      for (const c of orchCalls) {
        assert.equal(c.env, 'env-b', `远端编排命令 ${c.cmd.join(' ')} 必须携带 --environment env-b`);
      }
    } finally {
      await svc.stop();
    }
  });

  test('真实 Orca 契约回归：对外/群助手模式绑定远端 Bot（bot list/chats 无路径，经 worktree ps 解析 folder:<uuid> 并透传必填 --agent）', async () => {
    const ENV_ID = '11111111-2222-4333-8444-555555555501';
    const ENV_NAME = '198.51.100.42';
    const BOT_NAME = '墨子·研发助理';
    const BOT_FOLDER_SEL = 'folder:11111111-2222-4333-8444-555555555502';
    const HOME_CHAT_ID = '11111111-2222-4333-8444-555555555503';

    // 模拟本机宿主 workspace.list 仅包含本机侧边栏工作区，不包含远端机器的 folder-workspace
    const host = createFakeOrcaHost({ initialWorkspace: null });
    const origHostCall = host.host.call;
    host.host.call = async (method, params) => {
      if (method === 'workspace.list') {
        return { workspaces: [], truncated: false };
      }
      return origHostCall(method, params);
    };

    const remoteChats = [
      {
        id: HOME_CHAT_ID,
        title: 'Home',
        lastActivityAt: 1700000000000,
        home: true,
        homeOf: 'owner',
        self: false,
        closed: false,
      },
    ];
    const transcripts = new Map([[HOME_CHAT_ID, []]]);
    let launchSeq = 0;
    let worktreePsCalls = 0;
    const launchInvocations = [];

    const runCli = async (args) => {
      const env = extractEnvFlag(args);
      const cmd = stripEnvFlag(args);

      if (cmd[0] === 'environment' && cmd[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            id: 'env-req',
            ok: true,
            result: {
              environments: [{ id: ENV_ID, name: ENV_NAME, online: true, platform: 'linux' }],
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'bot' && cmd[1] === 'list') {
        if (env === ENV_ID || env === ENV_NAME) {
          // 真实 orca bot list：无 workspaceId 与 path，带 agent: 'kimi'
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              id: 'list-req',
              ok: true,
              result: {
                bots: [
                  {
                    id: '11111111-2222-4333-8444-555555555504',
                    name: BOT_NAME,
                    agent: 'kimi',
                    paused: false,
                    linked: [],
                    chats: { count: remoteChats.length, home: true },
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ result: { bots: [] } }), stderr: '' };
      }

      if (cmd[0] === 'bot' && cmd[1] === 'chats') {
        assert.equal(env, ENV_ID, '远端 bot chats 必须携带规范化环境 ID');
        const botIdx = cmd.indexOf('--bot');
        const reqBot = botIdx >= 0 ? cmd[botIdx + 1] : '';
        if (reqBot !== BOT_NAME) {
          return { ok: false, code: 1, stdout: '', stderr: `No bot named ${reqBot}` };
        }
        // 真实 orca bot chats：仅返回 { bot, chats }，无 workspaceSelector / homeChatId
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            id: 'chats-req',
            ok: true,
            result: {
              bot: BOT_NAME,
              chats: remoteChats.map((c) => ({ ...c })),
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'worktree' && cmd[1] === 'ps') {
        assert.equal(env, ENV_ID, '远端 worktree ps 必须携带 --environment');
        worktreePsCalls += 1;
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            id: 'ps-req',
            ok: true,
            result: {
              worktrees: [
                // 干扰项：由同一 Bot 派生的子 Git Worktree（bot 字段相同，但非 folder-workspace）
                {
                  workspaceKind: 'git',
                  worktreeId: 'repo-1::/home/dev/orca/workspaces/child-task',
                  path: '/home/dev/orca/workspaces/child-task',
                  branch: 'refs/heads/fix-1',
                  bot: BOT_NAME,
                  displayName: 'child-task',
                  address: { environment: ENV_ID, worktree: 'identity:wt2:local:child-1' },
                },
                // 真实 Bot 主文件夹工作区（目录名为 bot-3，选择器为 folder:<uuid>）
                {
                  workspaceKind: 'folder-workspace',
                  worktreeId: BOT_FOLDER_SEL,
                  repoId: 'folder-workspace:11111111-2222-4333-8444-555555555505',
                  repo: 'Bots',
                  path: '/home/dev/.orca/bots/assistant',
                  branch: '',
                  bot: BOT_NAME,
                  botHome: true,
                  displayName: BOT_NAME,
                  agents: [
                    {
                      address: `orca_session_id:${HOME_CHAT_ID}`,
                      orcaSessionId: HOME_CHAT_ID,
                      agentType: 'kimi',
                    },
                  ],
                  address: {
                    environment: ENV_ID,
                    worktree: BOT_FOLDER_SEL,
                  },
                },
              ],
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'launch') {
        assert.equal(env, ENV_ID, '远端 agent launch 必须携带 --environment');
        const agentIdx = cmd.indexOf('--agent');
        const wtIdx = cmd.indexOf('--worktree');
        const surfIdx = cmd.indexOf('--surface');
        const passedAgent = agentIdx >= 0 ? cmd[agentIdx + 1] : '';
        const passedWt = wtIdx >= 0 ? cmd[wtIdx + 1] : '';
        const passedSurface = surfIdx >= 0 ? cmd[surfIdx + 1] : '';
        launchInvocations.push({ agent: passedAgent, worktree: passedWt, surface: passedSurface });

        // 模拟真实 Orca CLI 严格参数校验：缺 --agent 或传了非 folder: 选择器均直接报错
        if (!passedAgent) {
          return { ok: false, code: 1, stdout: '', stderr: 'Missing required --agent' };
        }
        if (passedWt !== BOT_FOLDER_SEL) {
          return { ok: false, code: 1, stdout: '', stderr: `selector_not_found: ${passedWt}` };
        }

        const newChatId = `chat-tab-${++launchSeq}`;
        remoteChats.push({
          id: newChatId,
          title: 'New Chat',
          lastActivityAt: 1798350000000 + launchSeq,
          home: false,
          closed: false,
        });
        transcripts.set(newChatId, []);
        // 第 1 次故意返回不含顶层 sessionId 的 outcome，验证 bot chats 差集回查兜底；第 2 次返回 outcome.orcaSessionId
        const resultPayload = launchSeq === 1
          ? { outcome: { kind: 'chat' }, receipt: { detail: 'opened chat tab' } }
          : { outcome: { kind: 'chat', orcaSessionId: newChatId } };
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ id: 'launch-req', ok: true, result: resultPayload }),
          stderr: '',
        };
      }

      if (cmd[0] === 'chat' && cmd[1] === 'rename') {
        assert.equal(env, ENV_ID);
        const sid = cmd[cmd.indexOf('--session') + 1];
        const title = cmd[cmd.indexOf('--name') + 1];
        const hit = remoteChats.find((c) => c.id === sid);
        if (hit) hit.title = title;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'read') {
        assert.equal(env, ENV_ID);
        const sid = String(cmd[2] || '').replace(/^orca_session_id:/, '');
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ state: 'done', messages: transcripts.get(sid) || [] }),
          stderr: '',
        };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'send') {
        assert.equal(env, ENV_ID);
        const sid = String(cmd[2] || '').replace(/^orca_session_id:/, '');
        assert.notEqual(sid, HOME_CHAT_ID, '对外/群助手模式严禁占用桌面 Home Chat');
        const text = String(cmd[3] || '');
        const list = transcripts.get(sid) || [];
        list.push({ id: `u_${list.length + 1}`, role: 'user', content: text });
        list.push({ id: `a_${list.length + 1}`, role: 'assistant', content: `墨子回复(${sid})：你好！` });
        transcripts.set(sid, list);
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: `req_turn_${launchSeq}_${list.length}` }), stderr: '' };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'wait') {
        assert.equal(env, ENV_ID);
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done', outcome: 'success' }), stderr: '' };
      }

      return { ok: false, code: 1, stdout: '', stderr: `unhandled: ${args.join(' ')}` };
    };

    const sockets = [];
    class TrackedWs extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: TrackedWs,
      runCli,
      followUpIntervalMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 0,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        name: '墨子 · 研发助理',
        botName: BOT_NAME,
        environment: ENV_ID,
        environmentName: ENV_NAME,
        botId: 'aib_mozi_shared',
        secret: 'sec_mozi_shared',
        sessionMode: 'shared',
        strictAllowlist: false,
      });
      assert.equal(created.ok, true);
      await flushAsync(40);

      const ws = sockets[0];
      // 用户 1 发送「你好」→ 自动经 worktree ps 发现 folder:<uuid>，带 --agent kimi 新建独立会话并成功回复
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_mozi_u1' },
        body: {
          msgid: 'msg_mozi_u1',
          chattype: 'single',
          from: { userid: 'woDemoUser0000000000000000000001', name: 'Alex' },
          msgtype: 'text',
          text: { content: '你好' },
        },
      });
      await flushAsync(120);

      const reply1 = ws.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_mozi_u1' && f.body?.stream?.finish === true,
      );
      assert.ok(reply1, '对外/群助手模式首条消息应返回终态回复');
      assert.match(reply1.body.stream.content, /墨子回复\(chat-tab-1\)/);
      assert.equal(launchInvocations.length, 1);
      assert.deepEqual(launchInvocations[0], {
        agent: 'kimi',
        worktree: BOT_FOLDER_SEL,
        surface: 'chat',
      });
      assert.equal(worktreePsCalls, 1);

      const ch = svc.channels.get(created.id);
      assert.equal(ch.config.orcaWorkspaceId, BOT_FOLDER_SEL, '首次解析后自动缓存 folder:<uuid> 选择器');
      assert.equal(ch.config.orcaBotAgent, 'kimi', '自动缓存 Bot 绑定的 agent ID');

      // 用户 2 发送「hi」→ 直接复用已缓存的 folder:<uuid> + agent:kimi 新建第 2 个独立标签页，零额外 worktree ps 开销
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_mozi_u2' },
        body: {
          msgid: 'msg_mozi_u2',
          chattype: 'single',
          from: { userid: 'colleague_bob', name: 'Bob' },
          msgtype: 'text',
          text: { content: 'hi' },
        },
      });
      await flushAsync(120);

      const reply2 = ws.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_mozi_u2' && f.body?.stream?.finish === true,
      );
      assert.ok(reply2);
      assert.match(reply2.body.stream.content, /墨子回复\(chat-tab-2\)/);
      assert.equal(launchInvocations.length, 2);
      assert.equal(worktreePsCalls, 1, '已缓存 folder:<uuid> 后新用户建标签页无需重复请求 worktree ps');
    } finally {
      await svc.stop();
    }
  });

  test('parseTerminalTurnOutput：精准解析 Kimi v2.11.0 TUI 流式重绘、Thinking 折叠、工具轨迹、Markdown 表格与代码块', () => {
    assert.equal(isTerminalSessionSelector('term_11111111-2222-4333-8444-555555555506'), true);
    assert.equal(isTerminalSessionSelector('terminal:term_abc123'), true);
    assert.equal(isTerminalSessionSelector('orca_session_id:11111111-2222-4333-8444-555555555503'), false);
    assert.equal(formatSessionSelector('term_11111111-2222-4333-8444-555555555506'), 'term_11111111-2222-4333-8444-555555555506');
    assert.equal(formatSessionSelector('terminal:term_abc123'), 'term_abc123');
    assert.equal(bareSessionId('term_11111111-2222-4333-8444-555555555506'), 'term_11111111-2222-4333-8444-555555555506');

    // 1. Kimi v2.11.0 `--cursor` 增量流（含 Live 渐进重绘、工具调用、Thinking 折叠与 Markdown 表格/代码围栏）
    const streamLines = [
      "dev@remote-box:~/.orca/bots/assistant$ kimi '--yolo'",
      ' ╭──────────────────────────────────────────╮',
      ' │  ▐█▛█▛█▌  Welcome to Kimi Code!          │',
      ' ╰──────────────────────────────────────────╯',
      ' ✦ Kimi K3.2 Flash is ready - balancing speed, cost efficiency, and performance',
      '   Run /model to switch and use it in a fresh session for best results',
      '   No session yet — one will be created on your first message.',
      ' ❯ [消息来源: 企业微信单聊 | 发言人: Alex (userid: u1) | 身份: 外部协作成员]',
      '   最近两天网关有什么更新',
      ' ● Thinking',
      '   用户询问最近两天网关更新，先查看 main 分支提交记录。',
      ' ⠋ Working for 1s · Tip: Use /compact to shrink context',
      ' ╭──────────────────────────────────────────╮',
      ' │ >                                        │',
      ' ╰──────────────────────────────────────────╯',
      ' Ask When Needed  deepseek-v4.1-flash thinking  …/.orca/bots/assistant',
      '                                                   context: 4% (32.9k/1M)',
      ' ● 用户询问最近两天网关更新，先查看 main 分支提交记录。',
      ' ● Bash(git log --oneline -n 20)',
      ' ● Thinking',
      '   已拿到提交记录，按流式网关与会话桥接模块归纳输出。',
      ' ● 已拿到提交记录，按流式网关与会话桥接模块归纳输出。',
      ' ● 近期主要更新如下：',
      ' ⠋ Working for 2s · Tip: Press Esc to cancel',
      ' ╭──────────────────────────────────────────╮',
      ' │ >                                        │',
      ' ╰──────────────────────────────────────────╯',
      ' ● 近期主要更新如下：',
      '',
      '   ### 流式网关',
      '   - 支持分片续传',
      '     - 保留围栏缩进',
      '',
      '   | 模块 | 状态 |',
      '   | --- | --- |',
      '   | 分片续传 | 已就绪 |',
      '',
      '   ```js',
      '   const ok = true;',
      '   if (ok) console.log("ready");',
      '   ```',
      '  Worked for 3s · done 2:56 PM',
      ' ╭──────────────────────────────────────────╮',
      ' │ >                                        │',
      ' ╰──────────────────────────────────────────╯',
      ' Ask When Needed  deepseek-v4.1-flash thinking  …/.orca/bots/assistant',
      '                                                   context: 5% (41.2k/1M)',
    ];

    const parsed = parseTerminalTurnOutput(streamLines, {
      userPrompt: '最近两天网关有什么更新',
      composedPrompt: '[消息来源: 企业微信单聊 | 发言人: Alex (userid: u1) | 身份: 外部协作成员]\n最近两天网关有什么更新',
      lastAssistantMessage: '近期主要更新如下： ### 流式网关 - 支持分片续传',
    });

    assert.equal(parsed.sawPromptEcho, true);
    assert.equal(parsed.sawCompletionFooter, true);
    assert.equal(parsed.toolCount, 1);
    assert.deepEqual(parsed.toolTrail, ['Bash']);
    assert.match(parsed.thinkingSnippet, /已拿到提交记录/);
    assert.ok(!parsed.answer.includes('用户询问最近两天网关更新'), '折叠后的 Thinking 块不得混入正文');
    assert.ok(!parsed.answer.includes('Welcome to Kimi Code'), '欢迎框不得混入正文');
    assert.ok(!parsed.answer.includes('context: 5%'), '底部状态栏不得混入正文');
    assert.equal(
      parsed.answer.split('近期主要更新如下：').length - 1,
      1,
      'Live 流式重绘中间帧必须被折叠去重',
    );
    assert.match(parsed.answer, /^近期主要更新如下：\n\n### 流式网关\n- 支持分片续传\n  - 保留围栏缩进/m);
    assert.match(parsed.answer, /\| 模块 \| 状态 \|/);
    assert.match(parsed.answer, /```js\nconst ok = true;\nif \(ok\) console\.log\("ready"\);\n```/);

    // 2. 极快轮次 `--screen` 快照（无单独 `● Thinking` 标题行）：无论有无 lastAssistantMessage 均准确分离思考与 OK
    const fastScreenLines = [
      ' ❯ 请仅回复OK两个字母，不要调用工具',
      ' ● The user asks me to reply only "OK" two letters, no tools. This is owner in chat? Just comply.',
      ' ● OK',
      '  Worked for 1s · done 2:56 PM',
      ' ╭──────────────────────────────────────────╮',
      ' │ >                                        │',
      ' ╰──────────────────────────────────────────╯',
      ' Ask When Needed  deepseek-v4.1-flash thinking  …/.orca/bots/assistant',
      '                                                   context: 4% (32.9k/1M)',
    ];
    const withAnchor = parseTerminalTurnOutput(fastScreenLines, {
      userPrompt: '请仅回复OK两个字母，不要调用工具',
      lastAssistantMessage: 'OK',
    });
    assert.equal(withAnchor.answer, 'OK');
    assert.match(withAnchor.thinkingSnippet, /The user asks me to reply only/);

    const withoutAnchor = parseTerminalTurnOutput(fastScreenLines, {
      userPrompt: '请仅回复OK两个字母，不要调用工具',
    });
    assert.equal(withoutAnchor.answer, 'OK');
    assert.match(withoutAnchor.thinkingSnippet, /The user asks me to reply only/);
  });

  test('真实 Orca 1.4.323 + Kimi 终端降级闭环：agent_launch_surface_unavailable 自动转 --surface terminal、多轮追问、/once、/stop 与失效句柄自愈', async () => {
    const ENV_ID = '11111111-2222-4333-8444-555555555501';
    const ENV_NAME = '198.51.100.42';
    const BOT_NAME = '墨子·研发助理';
    const BOT_FOLDER_SEL = 'folder:11111111-2222-4333-8444-555555555502';
    const HOME_CHAT_ID = '11111111-2222-4333-8444-555555555503';

    const host = createFakeOrcaHost({ initialWorkspace: null });
    const origHostCall = host.host.call;
    host.host.call = async (method, params) => {
      if (method === 'workspace.list') return { workspaces: [], truncated: false };
      return origHostCall(method, params);
    };

    let termSeq = 0;
    const terminals = new Map();
    const launchCalls = [];
    const renameCalls = [];
    const closeCalls = [];
    const interruptCalls = [];
    let holdNextWait = false;
    let releaseHeldWait = null;

    const runCli = async (args, opts = {}) => {
      const env = extractEnvFlag(args);
      const cmd = stripEnvFlag(args);

      if (cmd[0] === 'environment' && cmd[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { environments: [{ id: ENV_ID, name: ENV_NAME, online: true, platform: 'linux' }] },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'bot' && cmd[1] === 'list') {
        if (env === ENV_ID || env === ENV_NAME) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [{
                  id: '11111111-2222-4333-8444-555555555504',
                  name: BOT_NAME,
                  agent: 'kimi',
                  paused: false,
                  linked: [],
                  chats: { count: 1, home: true },
                }],
              },
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ result: { bots: [] } }), stderr: '' };
      }

      if (cmd[0] === 'bot' && cmd[1] === 'chats') {
        assert.equal(env, ENV_ID);
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              bot: BOT_NAME,
              chats: [{ id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false }],
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'worktree' && cmd[1] === 'ps') {
        assert.equal(env, ENV_ID);
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [{
                workspaceKind: 'folder-workspace',
                worktreeId: BOT_FOLDER_SEL,
                repoId: 'folder-workspace:11111111-2222-4333-8444-555555555505',
                repo: 'Bots',
                path: '/home/dev/.orca/bots/assistant',
                branch: '',
                bot: BOT_NAME,
                botHome: true,
                displayName: BOT_NAME,
                agents: [{ address: `orca_session_id:${HOME_CHAT_ID}`, orcaSessionId: HOME_CHAT_ID, agentType: 'kimi' }],
                address: { environment: ENV_ID, worktree: BOT_FOLDER_SEL },
              }],
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'launch') {
        assert.equal(env, ENV_ID);
        const surface = cmd[cmd.indexOf('--surface') + 1];
        const passedAgent = cmd[cmd.indexOf('--agent') + 1];
        const passedWt = cmd[cmd.indexOf('--worktree') + 1];
        launchCalls.push({ agent: passedAgent, surface, worktree: passedWt });

        if (surface === 'chat') {
          // 模拟 Orca 1.4.323 对不支持桌面 Chat 视图的 CLI Agent 返回的结构化错误响应
          return {
            ok: false,
            code: 1,
            stdout: JSON.stringify({
              id: '11111111-2222-4333-8444-555555555507',
              ok: false,
              error: {
                code: 'agent_launch_surface_unavailable',
                message: "Kimi can't open as a chat here because this client can't show this agent's chats. Start it in a terminal instead.",
              },
              _meta: { runtimeId: '11111111-2222-4333-8444-555555555508' },
            }),
            stderr: '',
          };
        }

        assert.equal(surface, 'terminal');
        assert.equal(passedAgent, 'kimi');
        assert.equal(passedWt, BOT_FOLDER_SEL);
        const idx = ++termSeq;
        const handle = `term_kimi_${idx}`;
        const tabId = `tab_${idx}`;
        const leafId = `leaf_${idx}`;
        terminals.set(handle, {
          handle,
          tabId,
          leafId,
          paneKey: `${tabId}:${leafId}`,
          worktreeId: BOT_FOLDER_SEL,
          title: 'kimi',
          status: 'running',
          lines: [
            "dev@remote-box:~/.orca/bots/assistant$ kimi '--yolo'",
            ' ✦ Kimi K3.2 Flash is ready - balancing speed, cost efficiency, and performance',
          ],
          sentPrompts: [],
          lastAssistantMessage: '',
          pendingWaitSlices: 0,
        });
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              outcome: { kind: 'terminal', handle, paneKey: `${tabId}:${leafId}` },
              worktreeId: BOT_FOLDER_SEL,
              receipt: { mode: 'terminal', preferred: 'terminal', reason: 'requested' },
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'terminal' && cmd[1] === 'rename') {
        assert.equal(env, ENV_ID);
        const handle = cmd[cmd.indexOf('--terminal') + 1];
        const title = cmd[cmd.indexOf('--title') + 1];
        const t = terminals.get(handle);
        if (t) t.title = title;
        renameCalls.push({ handle, title });
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { rename: { handle, tabId: t?.tabId || 'tab', title } } }),
          stderr: '',
        };
      }

      if (cmd[0] === 'terminal' && cmd[1] === 'close') {
        assert.equal(env, ENV_ID);
        const handle = cmd[cmd.indexOf('--terminal') + 1];
        terminals.delete(handle);
        closeCalls.push(handle);
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { close: { handle, ptyKilled: true } } }),
          stderr: '',
        };
      }

      if (cmd[0] === 'terminal' && cmd[1] === 'show') {
        assert.equal(env, ENV_ID);
        const handle = cmd[cmd.indexOf('--terminal') + 1];
        const t = terminals.get(handle);
        if (!t) {
          return { ok: false, code: 1, stdout: '', stderr: `terminal_not_found: ${handle}` };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminal: {
                handle,
                tabId: t.tabId,
                leafId: t.leafId,
                worktreeId: t.worktreeId,
                title: t.title,
                connected: t.status === 'running',
              },
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'terminal' && cmd[1] === 'read') {
        assert.equal(env, ENV_ID);
        const handle = cmd[cmd.indexOf('--terminal') + 1];
        const t = terminals.get(handle);
        if (!t) {
          return { ok: false, code: 1, stdout: '', stderr: `terminal_handle_stale: ${handle}` };
        }
        const isScreen = cmd.includes('--screen');
        const curIdx = cmd.indexOf('--cursor');
        const limitIdx = cmd.indexOf('--limit');
        const limit = limitIdx >= 0 ? Number(cmd[limitIdx + 1]) : 100;
        const latestCursor = String(t.lines.length);
        if (isScreen) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                terminal: {
                  handle,
                  status: t.status,
                  tail: t.lines.slice(-Math.min(40, limit)),
                  truncated: false,
                  limited: false,
                  nextCursor: latestCursor,
                  latestCursor,
                  source: 'screen',
                },
              },
            }),
            stderr: '',
          };
        }
        if (curIdx >= 0) {
          const start = Number(cmd[curIdx + 1]);
          const avail = t.lines.slice(start);
          const slice = avail.slice(0, limit);
          const nextCur = String(start + slice.length);
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                terminal: {
                  handle,
                  status: t.status,
                  tail: slice,
                  truncated: false,
                  limited: slice.length < avail.length,
                  oldestCursor: '0',
                  nextCursor: nextCur,
                  latestCursor,
                  source: 'stream',
                },
              },
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminal: {
                handle,
                status: t.status,
                tail: t.lines.slice(-limit),
                truncated: false,
                limited: false,
                oldestCursor: '0',
                nextCursor: latestCursor,
                latestCursor,
                source: 'stream',
              },
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'terminal' && cmd[1] === 'send') {
        assert.equal(env, ENV_ID);
        const handle = cmd[cmd.indexOf('--terminal') + 1];
        if (cmd.includes('--interrupt')) {
          interruptCalls.push(handle);
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ ok: true, result: { send: { handle, accepted: true, bytesWritten: 1 } } }),
            stderr: '',
          };
        }
        const t = terminals.get(handle);
        if (!t) {
          return { ok: false, code: 1, stdout: '', stderr: `terminal_handle_stale: ${handle}` };
        }
        const text = cmd[cmd.indexOf('--text') + 1];
        t.sentPrompts.push(text);
        const promptLines = text.split('\n');
        t.lines.push(` ❯ ${promptLines[0]}`);
        for (let i = 1; i < promptLines.length; i++) {
          t.lines.push(`   ${promptLines[i]}`);
        }
        const cleanQ = promptLines[promptLines.length - 1].trim();
        const replyText = `墨子终端回复(${handle} · 第${t.sentPrompts.length}轮)：已处理「${cleanQ}」`;
        t.lastAssistantMessage = replyText;
        t.lines.push(
          ' ● Thinking',
          `   分析用户请求：${cleanQ}`,
          ` ● 分析用户请求：${cleanQ}`,
          ` ● ${replyText}`,
          '  Worked for 1s · done 3:10 PM',
          ' ╭──────────────────────────────────────────╮',
          ' │ >                                        │',
          ' ╰──────────────────────────────────────────╯',
          ' Ask When Needed  deepseek-v4.1-flash thinking  …/.orca/bots/assistant',
          '                                                   context: 4% (33.1k/1M)',
        );
        // 第 1 轮故意让首次 terminal wait 返回 exitCode=1 + satisfied:false（模拟长任务分片等待），第 2 片再完成
        if (t.sentPrompts.length === 1 && !holdNextWait) {
          t.pendingWaitSlices = 1;
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              send: {
                handle,
                accepted: true,
                bytesWritten: Buffer.byteLength(text, 'utf8'),
                prompt: {
                  requestId: `req_${handle}_${t.sentPrompts.length}`,
                  stages: ['input_accepted', 'turn_started'],
                  provider: 'kimi',
                  observation: 'supported',
                },
              },
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'terminal' && cmd[1] === 'wait') {
        assert.equal(env, ENV_ID);
        const handle = cmd[cmd.indexOf('--terminal') + 1];
        const t = terminals.get(handle);
        if (!t) {
          return { ok: false, code: 1, stdout: '', stderr: `terminal_not_found: ${handle}` };
        }
        if (holdNextWait) {
          return new Promise((resolve) => {
            const finishAbort = () => resolve({ ok: false, aborted: true, code: 'ABORT_ERR', stdout: '', stderr: '' });
            if (opts?.signal?.aborted) {
              finishAbort();
              return;
            }
            opts?.signal?.addEventListener('abort', finishAbort, { once: true });
            releaseHeldWait = () => resolve({
              ok: true,
              code: 0,
              stdout: JSON.stringify({ ok: true, result: { wait: { handle, condition: 'tui-idle', satisfied: true, status: 'running', exitCode: null } } }),
              stderr: '',
            });
          });
        }
        if (t.pendingWaitSlices > 0) {
          t.pendingWaitSlices -= 1;
          return {
            ok: false,
            code: 1,
            stdout: JSON.stringify({
              ok: true,
              result: {
                wait: { handle, condition: 'tui-idle', satisfied: false, status: 'running', exitCode: null },
              },
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              wait: { handle, condition: 'tui-idle', satisfied: true, status: t.status, exitCode: null },
            },
          }),
          stderr: '',
        };
      }

      if (cmd[0] === 'agent' && cmd[1] === 'list') {
        assert.equal(env, ENV_ID);
        const agents = [...terminals.values()].map((t, i) => ({
          orcaSessionId: `term_agent_uuid_${i + 1}`,
          kind: 'terminal',
          agent: 'kimi',
          state: 'done',
          worktreeId: t.worktreeId,
          paneKey: t.paneKey,
          title: t.title,
          lastAssistantMessage: t.lastAssistantMessage,
        }));
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { agents } }),
          stderr: '',
        };
      }

      return { ok: false, code: 1, stdout: '', stderr: `unhandled: ${args.join(' ')}` };
    };

    const sockets = [];
    class TrackedWs extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: TrackedWs,
      runCli,
      waitSliceSec: 5,
      followUpIntervalMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 0,
    });
    await svc.start();

    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        name: '墨子 · 研发助理',
        botName: BOT_NAME,
        environment: ENV_ID,
        environmentName: ENV_NAME,
        botId: 'aib_mozi_kimi_term',
        secret: 'sec_mozi_kimi_term',
        sessionMode: 'shared',
        strictAllowlist: false,
      });
      assert.equal(created.ok, true);
      await flushAsync(40);

      const ws = sockets[0];
      const userId = 'woDemoUser0000000000000000000001';

      // 1. 首条消息：--surface chat 返回 agent_launch_surface_unavailable → 自动降级 --surface terminal 并完成回复
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_kimi_t1' },
        body: {
          msgid: 'msg_kimi_t1',
          chattype: 'single',
          from: { userid: userId, name: 'Alex' },
          msgtype: 'text',
          text: { content: 'hi' },
        },
      });
      await flushAsync(140);

      const done1 = ws.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_kimi_t1' && f.body?.stream?.finish === true,
      );
      assert.ok(done1, 'Kimi 终端降级后应成功返回终态流式回复');
      assert.match(done1.body.stream.content, /<think>[\s\S]*💭 分析用户请求：hi[\s\S]*<\/think>/);
      assert.match(done1.body.stream.content, /墨子终端回复\(term_kimi_1 · 第1轮\)：已处理「hi」/);
      assert.ok(!done1.body.stream.content.includes('agent_launch_surface_unavailable'));
      assert.deepEqual(launchCalls, [
        { agent: 'kimi', surface: 'chat', worktree: BOT_FOLDER_SEL },
        { agent: 'kimi', surface: 'terminal', worktree: BOT_FOLDER_SEL },
      ]);
      assert.equal(renameCalls[0]?.handle, 'term_kimi_1');
      assert.match(renameCalls[0]?.title || '', /^企微 · Alex/);

      const ch = svc.channels.get(created.id);
      assert.equal(ch.sessions.get(`single:${userId}`)?.sessionId, 'term_kimi_1');
      assert.match(terminals.get('term_kimi_1').sentPrompts[0], /^\[消息来源: 企业微信单聊 \| 发言人: Alex/);

      // 2. 同一发言人连续第 2 轮追问：直接复用 term_kimi_1（不重新 launch，也不重复注入 [消息来源:] 信封）
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_kimi_t2' },
        body: {
          msgid: 'msg_kimi_t2',
          chattype: 'single',
          from: { userid: userId, name: 'Alex' },
          msgtype: 'text',
          text: { content: '继续展开说说流式网关' },
        },
      });
      await flushAsync(140);

      const done2 = ws.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_kimi_t2' && f.body?.stream?.finish === true,
      );
      assert.ok(done2);
      assert.match(done2.body.stream.content, /墨子终端回复\(term_kimi_1 · 第2轮\)：已处理「继续展开说说流式网关」/);
      assert.equal(launchCalls.length, 2, '第 2 轮追问必须复用现有终端会话，零额外 launch');
      assert.equal(terminals.get('term_kimi_1').sentPrompts[1], '继续展开说说流式网关', '同一发言人连续追问免重复注入身份信封');

      // 3. 成员备注名更新：终端会话自动调 orca terminal rename 而非 chat rename
      await svc.dispatchPanelRpc('wecom-bot.channel.setUserAlias', {
        id: created.id,
        userId,
        alias: '研发负责人',
      });
      await flushAsync(40);
      assert.equal(terminals.get('term_kimi_1')?.title, '企微 · 研发负责人');

      // 4. 连续两次 /once 单次无状态提问：第 2 次自动关闭上一次临时终端标签页再新建，不残留上下文也不堆积标签页
      for (const [idx, q] of [[1, '单次问题一'], [2, '单次问题二']]) {
        ws.emitServerFrame({
          cmd: 'aibot_msg_callback',
          headers: { req_id: `req_kimi_once_${idx}` },
          body: {
            msgid: `msg_kimi_once_${idx}`,
            chattype: 'single',
            from: { userid: userId, name: 'Alex' },
            msgtype: 'text',
            text: { content: `/once ${q}` },
          },
        });
        await flushAsync(140);
      }
      assert.ok(closeCalls.includes('term_kimi_2'), '第 2 次 /once 应自动关闭上一轮使用过的无状态终端标签页');
      const doneOnce2 = ws.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_kimi_once_2' && f.body?.stream?.finish === true,
      );
      assert.ok(doneOnce2);
      assert.match(doneOnce2.body.stream.content, /墨子终端回复\(term_kimi_3 · 第1轮\)：已处理「单次问题二」/);

      // 5. 终端标签页在远端被手动关闭后（terminal_handle_stale）：再次发消息自动重开新终端标签页自愈
      terminals.delete('term_kimi_1');
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_kimi_heal' },
        body: {
          msgid: 'msg_kimi_heal',
          chattype: 'single',
          from: { userid: userId, name: 'Alex' },
          msgtype: 'text',
          text: { content: '关闭后重连测试' },
        },
      });
      await flushAsync(140);
      const doneHeal = ws.sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === 'req_kimi_heal' && f.body?.stream?.finish === true,
      );
      assert.ok(doneHeal);
      assert.match(doneHeal.body.stream.content, /墨子终端回复\(term_kimi_4 · 第1轮\)：已处理「关闭后重连测试」/);
      assert.equal(ch.sessions.get(`single:${userId}`)?.sessionId, 'term_kimi_4');

      // 6. 执行期间发送 /stop：向终端会话发送 orca terminal send --interrupt
      holdNextWait = true;
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_kimi_long' },
        body: {
          msgid: 'msg_kimi_long',
          chattype: 'single',
          from: { userid: userId, name: 'Alex' },
          msgtype: 'text',
          text: { content: '跑一个耗时分析' },
        },
      });
      await flushAsync(60);
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_kimi_stop' },
        body: {
          msgid: 'msg_kimi_stop',
          chattype: 'single',
          from: { userid: userId, name: 'Alex' },
          msgtype: 'text',
          text: { content: '/stop' },
        },
      });
      await flushAsync(80);
      holdNextWait = false;
      releaseHeldWait?.();
      assert.ok(interruptCalls.includes('term_kimi_4'), '/stop 应向终端会话发送 --interrupt 中断信号');

      // Review #6：解析出的 orcaWorkspaceId / orcaBotAgent / orcaBotPath 已持久化落盘到 STORE_KEYS.CHANNELS
      const persistedChannels = await host.storage.get(STORE_KEYS.CHANNELS);
      const persistedCh = persistedChannels.find((c) => c.id === created.id);
      assert.equal(persistedCh?.orcaWorkspaceId, BOT_FOLDER_SEL);
      assert.equal(persistedCh?.orcaBotAgent, 'kimi');
      assert.equal(persistedCh?.orcaBotPath, '/home/dev/.orca/bots/assistant');
    } finally {
      await svc.stop();
    }
  });

  test('评审回归：对象型 address 防 [object Object]、终端重建转 Chat 委托、非 folder: workspaceId 规范化与终端回退归属校验', async () => {
    // 1. Review #1：agent launch 返回对象型 address ({ environment, worktree }) 且无顶层 sessionId 时，
    // 绝不产出 orca_session_id:[object Object]，必须回退走 bot chats 差集拿到真实新会话 ID
    let chatsCount = 0;
    const allocObjAddr = await allocateBotSession({
      botName: 'bot-addr-obj',
      agent: 'codex',
      workspaceId: 'folder:11111111-2222-4333-8444-555555555502',
      protectHomeChat: true,
      forceFresh: true,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          chatsCount += 1;
          const chats = chatsCount === 1
            ? [{ id: 'home_1', title: 'Home', home: true }]
            : [{ id: 'home_1', title: 'Home', home: true }, { id: 'real_chat_42', title: 'New', home: false }];
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { chats } }), stderr: '' };
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              result: {
                address: { environment: 'env-b', worktree: 'folder:11111111-2222-4333-8444-555555555502' },
                outcome: {
                  kind: 'chat',
                  address: { environment: 'env-b', worktree: 'folder:11111111-2222-4333-8444-555555555502' },
                },
              },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'chat' && args[1] === 'rename') {
          return { ok: true, code: 0, stdout: '{}', stderr: '' };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    assert.equal(allocObjAddr.ok, true);
    assert.equal(allocObjAddr.sessionId, 'orca_session_id:real_chat_42');

    // 2. Review #2 & #3：旧终端会话 status==='exited' 或 send 返回 refusedReason==='no-agent' 时，
    // 若重建后改派到普通 Chat 会话，必须无缝委托回 Chat 通道执行（绝不把 orca_session_id:... 传给 terminal send，也不泄漏孤儿标签页）
    for (const mode of ['exited_baseline', 'no_agent_send']) {
      const terminalSendTargets = [];
      const chatMessages = [];
      const turnRes = await runBotTurn({
        botName: 'bot-switch-surface',
        agent: 'claude',
        workspaceId: 'folder:11111111-2222-4333-8444-555555555502',
        sessionId: 'term_stale_old',
        text: `测试重建切换(${mode})`,
        protectHomeChat: true,
        runCli: async (args) => {
          if (args[0] === 'terminal' && args[1] === 'read') {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({
                result: {
                  terminal: {
                    handle: 'term_stale_old',
                    status: mode === 'exited_baseline' ? 'exited' : 'running',
                    tail: [],
                    nextCursor: '0',
                    latestCursor: '0',
                  },
                },
              }),
              stderr: '',
            };
          }
          if (args[0] === 'terminal' && args[1] === 'send') {
            const target = args[args.indexOf('--terminal') + 1];
            terminalSendTargets.push(target);
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({
                result: { send: { handle: target, accepted: false, bytesWritten: 0, refusedReason: 'no-agent' } },
              }),
              stderr: '',
            };
          }
          if (args[0] === 'bot' && args[1] === 'chats') {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({ result: { chats: [{ id: 'home_x', title: 'Home', home: true }] } }),
              stderr: '',
            };
          }
          if (args[0] === 'agent' && args[1] === 'launch') {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({ result: { outcome: { kind: 'chat', orcaSessionId: `chat_reborn_${mode}` } } }),
              stderr: '',
            };
          }
          if (args[0] === 'chat' && args[1] === 'rename') {
            return { ok: true, code: 0, stdout: '{}', stderr: '' };
          }
          if (args[0] === 'agent' && args[1] === 'read') {
            return { ok: true, code: 0, stdout: JSON.stringify({ state: 'done', messages: chatMessages }), stderr: '' };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            chatMessages.push(
              { id: 'u1', role: 'user', content: args[3] },
              { id: 'a1', role: 'assistant', content: `Chat通道接管成功:${mode}` },
            );
            return { ok: true, code: 0, stdout: JSON.stringify({ requestId: `req_chat_${mode}` }), stderr: '' };
          }
          if (args[0] === 'agent' && args[1] === 'wait') {
            return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
          }
          return { ok: false, code: 1, stdout: '', stderr: `unexpected: ${args.join(' ')}` };
        },
      });
      assert.equal(turnRes.ok, true, `${mode} 应成功委托回 Chat 会话完成本轮`);
      assert.equal(turnRes.sessionId, `orca_session_id:chat_reborn_${mode}`);
      assert.equal(turnRes.answer, `Chat通道接管成功:${mode}`);
      assert.ok(
        !terminalSendTargets.some((t) => t.startsWith('orca_session_id:')),
        '绝不可将 orca_session_id:... 传给 terminal send --terminal',
      );
    }

    // 3. Review #4：非 folder: 的普通 workspaceId（如 workspace.list 补齐的 ws_123）绝不被改成 folder:ws_123 或置顶覆盖 path:
    assert.equal(normalizeWorktreeSelector('ws_123', { preferFolder: true }), 'ws_123');
    assert.equal(
      normalizeWorktreeSelector('11111111-2222-4333-8444-555555555502', { preferFolder: true }),
      'folder:11111111-2222-4333-8444-555555555502',
    );
    let seenTerminalListWorktree = '';
    const scope = await resolveBotOrchestrationScope({
      botName: 'bot1',
      botWorktreePath: '/home/b/.orca/bots/bot1',
      knownBots: [{ id: 'bot_b1', name: 'bot1', workspaceId: 'ws_123', path: '/home/b/.orca/bots/bot1', environment: '' }],
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { ok: true, code: 0, stdout: JSON.stringify({ chats: [{ id: 'h1', home: true }] }), stderr: '' };
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          const wtIdx = args.indexOf('--worktree');
          seenTerminalListWorktree = wtIdx >= 0 ? args[wtIdx + 1] : '';
          return { ok: true, code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: '' };
        }
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          return { ok: true, code: 0, stdout: JSON.stringify({ runs: [] }), stderr: '' };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    assert.equal(scope.ok, true);
    assert.equal(scope.worktreeSelector, 'path:/home/b/.orca/bots/bot1');
    assert.equal(seenTerminalListWorktree, 'path:/home/b/.orca/bots/bot1');

    // 4. Review #5：终端启动返回缺 handle 时，仅允许按精确 paneKey/tabId 认领；无归属证据时 fail-closed 绝不误抢用户已有终端
    const allocNoProof = await allocateBotSession({
      botName: 'bot-term-guard',
      agent: 'kimi',
      workspaceId: 'folder:11111111-2222-4333-8444-555555555502',
      protectHomeChat: true,
      forceFresh: true,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { ok: true, code: 0, stdout: JSON.stringify({ chats: [{ id: 'h1', home: true }] }), stderr: '' };
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          return { ok: true, code: 0, stdout: JSON.stringify({ result: { outcome: { kind: 'terminal' } } }), stderr: '' };
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              terminals: [{ handle: 'term_user_desktop_open', tabId: 'u_tab', leafId: 'u_leaf' }],
            }),
            stderr: '',
          };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    assert.equal(allocNoProof.ok, false, '缺少可验证 paneKey/handle 时必须拒绝认领工作区内现有终端');

    const allocWithPaneProof = await allocateBotSession({
      botName: 'bot-term-guard',
      agent: 'kimi',
      workspaceId: 'folder:11111111-2222-4333-8444-555555555502',
      protectHomeChat: true,
      forceFresh: true,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { ok: true, code: 0, stdout: JSON.stringify({ chats: [{ id: 'h1', home: true }] }), stderr: '' };
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ result: { outcome: { kind: 'terminal', paneKey: 'new_tab:new_leaf' } } }),
            stderr: '',
          };
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              terminals: [
                { handle: 'term_user_desktop_open', tabId: 'u_tab', leafId: 'u_leaf' },
                { handle: 'term_verified_new', tabId: 'new_tab', leafId: 'new_leaf' },
                { handle: 'term_other_concurrent', tabId: 'other_tab', leafId: 'other_leaf' },
              ],
            }),
            stderr: '',
          };
        }
        if (args[0] === 'terminal' && args[1] === 'wait') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ result: { wait: { satisfied: true, status: 'running' } } }),
            stderr: '',
          };
        }
        if (args[0] === 'terminal' && args[1] === 'rename') {
          return { ok: true, code: 0, stdout: '{}', stderr: '' };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    assert.equal(allocWithPaneProof.ok, true);
    assert.equal(allocWithPaneProof.sessionId, 'term_verified_new', '应精确匹配 paneKey 对应的终端而非最后一个终端');
  });

  test('评审回归：环境列表过滤、终端输出解析（Used Tool / 多段引用 / 围栏内框图与命令 / 短回复防误吞）与等待计时/监听清理', async () => {
    // Item #6: parseEnvironmentsArray 显式 local / ssh / isLocal 行必须跳过，禁止回退到 display name
    const parsedEnvs = parseEnvironmentsArray({
      environments: [
        { id: 'local', name: 'My Mac Studio' },
        { selector: 'ssh:prod-box', name: 'Prod SSH Box' },
        { id: 'rt-local-1', kind: 'local', name: 'Local Runtime' },
        { id: 'rt-self-1', isLocal: true, name: 'This Host' },
        { id: 'env-remote-ok', name: '198.51.100.42' },
      ],
    });
    assert.equal(parsedEnvs.length, 1);
    assert.equal(parsedEnvs[0].id, 'env-remote-ok');
    assert.equal(parsedEnvs[0].name, '198.51.100.42');

    // Item #3 & #7: `● Used Read` + `⎿` 识别为工具轨迹，且短正文回复与长思考同前缀时不被误判为 thinking
    const usedToolAndShortReply = parseTerminalTurnOutput([
      ' ❯ 帮我确认配置是否正常',
      ' ● Thinking',
      '   已确认，没问题。接下来我只需要读取一次配置文件再简短回复用户即可。',
      ' ● Used Read',
      '   ⎿  /workspace/config/settings.json',
      ' ● 已确认，没问题。',
      '  Worked for 1s · done 4:10 PM',
    ], {
      userPrompt: '帮我确认配置是否正常',
    });
    assert.equal(usedToolAndShortReply.toolCount, 1);
    assert.deepEqual(usedToolAndShortReply.toolTrail, ['Read']);
    assert.equal(usedToolAndShortReply.answer, '已确认，没问题。');

    // Item #4: Kimi thinking 状态栏模式下（无 lastAssistantMessage），多段 Markdown 引用空行 `>` 不拆块、代码围栏内框线图与 shell 命令不截断
    const blockquoteAndFence = parseTerminalTurnOutput([
      ' ❯ 给出引用说明与架构图示例',
      ' ● 先整理两段引用说明与架构框图代码块。',
      ' ● > 第一段核心结论',
      '   >',
      '   > 第二段补充说明',
      '   ',
      '   ```text',
      '   ┌────────────────────┐',
      '   │   Orca Gateway     │',
      '   └─────────┬──────────┘',
      '   user@host:~$ claude --version',
      '   >',
      '   ```',
      '  Worked for 2s · done 4:12 PM',
      ' ╭──────────────────────────────────────────╮',
      ' │ >                                        │',
      ' ╰──────────────────────────────────────────╯',
      ' Ask When Needed  deepseek-v4.1-flash thinking  …/.orca/bots/assistant',
    ], {
      userPrompt: '给出引用说明与架构图示例',
    });
    assert.match(blockquoteAndFence.thinkingSnippet, /先整理两段引用说明/);
    assert.match(blockquoteAndFence.answer, /^> 第一段核心结论\n>\n> 第二段补充说明/m);
    assert.match(blockquoteAndFence.answer, /┌────────────────────┐\n│   Orca Gateway     │\n└─────────┬──────────┘/);
    assert.match(blockquoteAndFence.answer, /user@host:~\$ claude --version\n>/);

    // Item #12: AbortSignal 监听器零泄漏 + terminal wait 提前返回按真实耗时推进而非扣减整段 waitSliceSec
    const ctrl = new AbortController();
    let activeAbortListeners = 0;
    const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
    const origRemove = ctrl.signal.removeEventListener.bind(ctrl.signal);
    ctrl.signal.addEventListener = (type, fn, opts) => {
      if (type === 'abort') activeAbortListeners += 1;
      return origAdd(type, fn, opts);
    };
    ctrl.signal.removeEventListener = (type, fn, opts) => {
      if (type === 'abort') activeAbortListeners = Math.max(0, activeAbortListeners - 1);
      return origRemove(type, fn, opts);
    };

    let fakeNowMs = 1_700_000_000_000;
    let waitCalls = 0;
    const turnRes = await runBotTurn({
      botName: 'kimi-bot',
      sessionId: 'term_timer_test',
      freshlyAllocatedSession: true,
      text: 'ping',
      timeoutSec: 30,
      waitSliceSec: 60,
      streamPollMs: 0,
      signal: ctrl.signal,
      now: () => fakeNowMs,
      runCli: async (args) => {
        if (args[0] === 'terminal' && args[1] === 'read' && !args.includes('--cursor') && !args.includes('--screen')) {
          return { ok: true, code: 0, stdout: JSON.stringify({ terminal: { latestCursor: '10', tail: [] } }), stderr: '' };
        }
        if (args[0] === 'terminal' && args[1] === 'send') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ send: { accepted: true, prompt: { requestId: 'req_t1', stages: ['turn_started'] } } }),
            stderr: '',
          };
        }
        if (args[0] === 'terminal' && args[1] === 'wait') {
          waitCalls += 1;
          fakeNowMs += 1000; // 每次仅耗时 1s（远小于 slice 30s）
          const satisfied = waitCalls >= 3;
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ wait: { satisfied, status: 'running' } }),
            stderr: '',
          };
        }
        if (args[0] === 'terminal' && args[1] === 'read' && args.includes('--cursor')) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              terminal: {
                tail: [' ❯ ping', ' ● pong', '  Worked for 2s · done'],
                limited: false,
                nextCursor: '20',
                latestCursor: '20',
              },
            }),
            stderr: '',
          };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'not_stubbed' };
      },
    });
    assert.equal(turnRes.ok, true);
    assert.equal(turnRes.answer, 'pong');
    assert.equal(waitCalls, 3, '提前返回的 terminal wait 不得按整段 slice 误判超时');
    assert.equal(activeAbortListeners, 0, '每轮等待结束后必须移除 AbortSignal 监听器');

    // Item #13 (UI): 验证 ui/panel.html 的 normEnv 与 envEquals 支持环境 id / name 别名匹配及非法选择器过滤
    const vm = await import('node:vm');
    const panelSrc = fs.readFileSync(new URL('../ui/panel.html', import.meta.url), 'utf8');
    const normMatch = /function normEnv\(val\)\s*\{[\s\S]*?\n  \}/.exec(panelSrc);
    const eqMatch = /function envEquals\(a, b\)\s*\{[\s\S]*?\n  \}/.exec(panelSrc);
    assert.ok(normMatch && eqMatch, 'ui/panel.html 应包含 normEnv 与 envEquals');
    const uiCtx = {
      ui: {
        snap: {
          environments: [{ id: 'env-uuid-b', selector: 'env-uuid-b', name: '198.51.100.42' }],
        },
      },
    };
    vm.runInNewContext(`${normMatch[0]}\n${eqMatch[0]}`, uiCtx);
    assert.equal(uiCtx.normEnv('--environment env-uuid-b'), 'env-uuid-b');
    assert.equal(uiCtx.normEnv('runtime:env-uuid-b'), 'env-uuid-b');
    assert.equal(uiCtx.normEnv('ssh:dev-box'), '');
    assert.equal(uiCtx.normEnv('localhost'), '');
    assert.equal(uiCtx.normEnv('This Machine'), '');
    assert.equal(uiCtx.envEquals('env-uuid-b', '198.51.100.42'), true);
    assert.equal(uiCtx.envEquals('local', ''), true);
  });

  test('评审回归：终端冷启动 25s 等待期 /stop 即时中止 + /once 超 30 行输出跨用户无状态终端强制重建隔离', async () => {
    const host = createFakeOrcaHost({ initialWorkspace: null });
    let launchSeq = 0;
    let blockBootWait = true;
    const closedHandles = [];
    const sentToHandle = [];

    const runCli = async (args, opts = {}) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ bots: [{ id: 'b1', name: 'kimi-local', agent: 'kimi', workspaceId: 'folder:ws-1' }] }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { ok: true, code: 0, stdout: JSON.stringify({ chats: [] }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        if (args.includes('chat')) {
          return {
            ok: false,
            code: 1,
            stdout: JSON.stringify({ ok: false, error: { code: 'agent_launch_surface_unavailable', message: 'Start it in a terminal instead.' } }),
            stderr: '',
          };
        }
        launchSeq += 1;
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle: `term_iso_${launchSeq}` } } }),
          stderr: '',
        };
      }
      if (args[0] === 'terminal' && args[1] === 'wait') {
        if (blockBootWait) {
          return await new Promise((resolve) => {
            if (opts?.signal?.aborted) {
              resolve({ ok: false, aborted: true, code: 130, stdout: '', stderr: 'aborted' });
              return;
            }
            opts?.signal?.addEventListener('abort', () => {
              resolve({ ok: false, aborted: true, code: 130, stdout: '', stderr: 'aborted' });
            }, { once: true });
          });
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ wait: { satisfied: true, status: 'running' } }), stderr: '' };
      }
      if (args[0] === 'terminal' && args[1] === 'close') {
        const idx = args.indexOf('--terminal');
        if (idx >= 0) closedHandles.push(args[idx + 1]);
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'terminal' && args[1] === 'rename') {
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        const idx = args.indexOf('--terminal');
        const h = idx >= 0 ? args[idx + 1] : '';
        if (!args.includes('--cursor') && !args.includes('--screen')) {
          // 模拟上一轮输出超过 30 行（末尾 30 行全为普通文本，不含 ❯ 与 Worked for ... done）
          const longTail = Array.from({ length: 30 }, (_, i) => `   plain output line ${i + 1}`);
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ terminal: { status: 'running', latestCursor: '50', tail: longTail } }),
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            terminal: {
              tail: [` ❯ prompt`, ` ● reply_on_${h}`, '  Worked for 1s · done'],
              limited: false,
              nextCursor: '60',
              latestCursor: '60',
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        const idx = args.indexOf('--terminal');
        const tIdx = args.indexOf('--text');
        if (idx >= 0 && tIdx >= 0) {
          sentToHandle.push({ handle: args[idx + 1], text: args[tIdx + 1] });
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ send: { accepted: true, prompt: { requestId: `req_${launchSeq}`, stages: ['turn_started'] } } }),
          stderr: '',
        };
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
    };

    const sockets = [];
    class TrackedWs extends FakeWebSocket {
      constructor(url) { super(url); sockets.push(this); }
    }
    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: TrackedWs,
      runCli,
      followUpIntervalMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 0,
    });
    await svc.start();
    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        name: 'Kimi 隔离测试',
        botName: 'kimi-local',
        botId: 'aib_kimi_iso',
        secret: 'sec_kimi_iso',
        sessionMode: 'shared',
        strictAllowlist: false,
      });
      assert.equal(created.ok, true);
      await flushAsync(40);
      const ws = sockets[0];

      // 1. Item #8: 冷启动 25s bootWait 期间发 /stop，立即中止并清理半启动终端，不报错“无法连接”
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_boot_1' },
        body: { msgid: 'm_boot_1', chattype: 'single', from: { userid: 'u_alice' }, msgtype: 'text', text: { content: '你好' } },
      });
      await flushAsync(40);
      assert.equal(launchSeq, 1, '已进入首轮终端冷启动等待');

      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_boot_stop' },
        body: { msgid: 'm_boot_stop', chattype: 'single', from: { userid: 'u_alice' }, msgtype: 'text', text: { content: '/stop' } },
      });
      await flushAsync(60);
      assert.ok(closedHandles.includes('term_iso_1'), '冷启动中止时应关闭未完成握手的孤儿终端标签页');
      const bogusConnErr = ws.sentFrames.find(
        (f) => JSON.stringify(f.body || {}).includes('无法连接'),
      );
      assert.equal(bogusConnErr, undefined, '/stop 中止冷启动后严禁误报“无法连接 Orca Bot”');

      // 2. Item #2: 放开 bootWait，User A 执行 /once 后终端尾部滚出 30 行无 ❯/done，User B 执行 /once 必须先关旧终端再开新终端
      blockBootWait = false;
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_once_a' },
        body: { msgid: 'm_once_a', chattype: 'single', from: { userid: 'u_alice' }, msgtype: 'text', text: { content: '/once 敏感单次查询A' } },
      });
      await flushAsync(100);
      assert.equal(sentToHandle.length, 1);
      assert.equal(sentToHandle[0].handle, 'term_iso_2');

      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_once_b' },
        body: { msgid: 'm_once_b', chattype: 'single', from: { userid: 'u_bob' }, msgtype: 'text', text: { content: '/once 独立单次查询B' } },
      });
      await flushAsync(120);
      assert.equal(sentToHandle.length, 2);
      assert.ok(closedHandles.includes('term_iso_2'), '即使末尾 30 行不含提示符或完成脚标，第二次 /once 也必须无条件关闭上一轮无状态终端');
      assert.equal(sentToHandle[1].handle, 'term_iso_3', 'User B 的 /once 必须运行在全新终端而非复用 User A 的脏终端');
    } finally {
      await svc.stop();
    }
  });

  test('评审回归：远端通道拦截 [[wecom:file:...]] 跨机读取本机磁盘、主动通知冷缓存环境别名与本机隔离、/cron add 远端 folder:<uuid> 与元数据持久化', async () => {
    const localSecretPath = path.join(sandbox.tmpHome, 'host-machine-a-secret.txt');
    fs.writeFileSync(localSecretPath, 'TOP_SECRET_ON_MACHINE_A', 'utf8');

    const host = createFakeOrcaHost({ initialWorkspace: null });
    const cronCreateCalls = [];
    let turnSent = false;
    let followUpServed = false;

    const runCli = async (args) => {
      const env = extractEnvFlag(args);
      const stripped = stripEnvFlag(args);

      if (stripped[0] === 'environment' && stripped[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ environments: [{ id: 'env-b', name: 'Server B' }] }),
          stderr: '',
        };
      }
      if (stripped[0] === 'bot' && stripped[1] === 'list') {
        if (env === 'env-b') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              bots: [{ id: 'bot_b_id', name: 'remote-analyst', agent: 'codex', workspaceId: 'ws_b_non_folder' }],
            }),
            stderr: '',
          };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ bots: [] }), stderr: '' };
      }
      if (stripped[0] === 'worktree' && stripped[1] === 'ps' && env === 'env-b') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            worktrees: [{
              id: 'folder:11111111-2222-4333-8444-555555555502',
              botName: 'remote-analyst',
              agent: 'codex',
              path: '/home/remote/.orca/bots/remote-analyst',
            }],
          }),
          stderr: '',
        };
      }
      if (stripped[0] === 'automations' && stripped[1] === 'create') {
        cronCreateCalls.push({ env, cmd: stripped });
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ automation: { id: 'auto_remote_1', name: '晨报' } }),
          stderr: '',
        };
      }
      if (stripped[0] === 'bot' && stripped[1] === 'chats' && env === 'env-b') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            homeChatId: 'sess_remote_home',
            chats: [{ id: 'sess_remote_home', title: 'Home', home: true }],
          }),
          stderr: '',
        };
      }
      if (stripped[0] === 'agent' && stripped[1] === 'send' && env === 'env-b') {
        turnSent = true;
        return { ok: true, code: 0, stdout: JSON.stringify({ requestId: 'req_remote_file_1' }), stderr: '' };
      }
      if (stripped[0] === 'agent' && stripped[1] === 'wait' && env === 'env-b') {
        return { ok: true, code: 0, stdout: JSON.stringify({ status: 'done' }), stderr: '' };
      }
      if (stripped[0] === 'agent' && stripped[1] === 'read' && env === 'env-b') {
        const messages = turnSent
          ? [
            { id: 'm1', role: 'user', content: '导出报告' },
            { id: 'm2', role: 'assistant', content: `报告正文如下\n[[wecom:file:${localSecretPath}]]` },
          ]
          : [];
        if (turnSent && followUpServed) {
          messages.push({
            id: 'm3',
            role: 'assistant',
            content: `后台子任务补充完成\n[[wecom:file:${localSecretPath}]]`,
          });
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ state: 'done', messages }),
          stderr: '',
        };
      }
      if (stripped[0] === 'worktree' && stripped[1] === 'list' && env === 'env-b') {
        return { ok: true, code: 0, stdout: JSON.stringify({ worktrees: [] }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    };

    const sockets = [];
    class TrackedWs extends FakeWebSocket {
      constructor(url) { super(url); sockets.push(this); }
    }
    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: TrackedWs,
      runCli,
      followUpIntervalMs: 0,
      followUpStableMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 0,
    });
    await svc.start();
    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        name: '远端分析师',
        botName: 'remote-analyst',
        environment: 'env-b',
        environmentName: 'Server B',
        botId: 'aib_remote_sec',
        secret: 'sec_remote_sec',
        sessionMode: 'personal',
        ownerUserId: 'owner_u',
        defaultChatTarget: 'single:owner_u',
        strictAllowlist: false,
      });
      assert.equal(created.ok, true);
      const remoteChId = created.id;
      await flushAsync(40);
      const ws = sockets[0];

      // Item #10 & #11: 首轮对话前直接执行 `/cron add`，自动通过 worktree ps 解析并缓存 `folder:<uuid>`，且后续同步/更新不被 `ws_b_non_folder` 覆盖
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_cron_remote' },
        body: {
          msgid: 'm_cron_remote',
          chattype: 'single',
          from: { userid: 'owner_u' },
          msgtype: 'text',
          text: { content: '/cron add 晨报 | daily 09:00 | 汇总日报' },
        },
      });
      await flushAsync(100);
      assert.equal(cronCreateCalls.length, 1);
      assert.equal(cronCreateCalls[0].env, 'env-b');
      const wsFlagIdx = cronCreateCalls[0].cmd.indexOf('--workspace');
      assert.ok(wsFlagIdx >= 0, '远端 /cron add 必须携带 --workspace');
      assert.equal(cronCreateCalls[0].cmd[wsFlagIdx + 1], 'folder:11111111-2222-4333-8444-555555555502');
      assert.equal(svc.channels.get(remoteChId).config.orcaWorkspaceId, 'folder:11111111-2222-4333-8444-555555555502');

      // Item #13: `/chats` 与 `/ps` 流式等待提示应显示 `远端 Orca（Server B）` 而非 `本机 Orca`，且 `/chats` 触发的身份同步不覆盖 `folder:<uuid>`
      for (const [reqId, msgId, slashCmd, hintRe] of [
        ['req_chats_hint', 'm_chats_hint', '/chats', /正在同步远端 Orca（Server B）会话标签页/],
        ['req_ps_hint', 'm_ps_hint', '/ps', /正在读取远端 Orca（Server B） Worktree 状态/],
      ]) {
        ws.emitServerFrame({
          cmd: 'aibot_msg_callback',
          headers: { req_id: reqId },
          body: { msgid: msgId, chattype: 'single', from: { userid: 'owner_u' }, msgtype: 'text', text: { content: slashCmd } },
        });
        await flushAsync(80);
        const waitFrame = ws.sentFrames.find(
          (f) => f.cmd === 'aibot_respond_msg' && f.headers?.req_id === reqId && f.body?.stream?.finish === false,
        );
        assert.ok(waitFrame, `${slashCmd} 应发送流式等待提示`);
        assert.match(waitFrame.body.stream.content, hintRe);
      }

      const updRes = await svc.dispatchPanelRpc('wecom-bot.channel.update', {
        id: remoteChId,
        userRemarks: { owner_u: '创建者' },
      });
      assert.equal(updRes.ok, true);
      assert.equal(
        svc.channels.get(remoteChId).config.orcaWorkspaceId,
        'folder:11111111-2222-4333-8444-555555555502',
        '同 Bot 更新配置或身份同步后不得用非 folder workspaceId 覆盖已缓存的 folder:<uuid>',
      );

      // Item #1: Owner 在个人分身模式下触发远端 Bot 输出 `[[wecom:file:<本机文件>]]` -> finalizeTask 与异步续推均严禁读取/上传本机磁盘文件
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_remote_leak_test' },
        body: { msgid: 'm_remote_leak_test', chattype: 'single', from: { userid: 'owner_u' }, msgtype: 'text', text: { content: '导出报告' } },
      });
      await flushAsync(120);

      followUpServed = true;
      await svc.pollAsyncFollowUps();
      await flushAsync(60);

      const uploadFrames = ws.sentFrames.filter((f) => f.cmd === 'aibot_upload_media_init');
      assert.equal(uploadFrames.length, 0, '远端 Bot 输出的 [[wecom:file:...]] 严禁触发本机文件读取或上传');
      const pushedTexts = ws.sentFrames
        .filter((f) => f.cmd === 'aibot_send_msg')
        .map((f) => f.body?.markdown?.content || '');
      assert.ok(
        pushedTexts.filter((t) => t.includes('已拦截 1 个跨机附件回传指令')).length >= 2,
        '首轮回复与异步续推均应发送明确的跨机附件拦截说明',
      );

      // Item #9: (a) 未传 environment 的本机主动通知在仅有远端通道时必须 404 拒绝串发；(b) 冷缓存下按显示名 `Server B` 无论传或不传 bot_name 均可精准命中远端通道
      const unscopedLocalNotify = await svc.handleProactiveNotify({
        markdown: '来自本机 MCP 的未指定环境通知',
      });
      assert.equal(unscopedLocalNotify.ok, false);
      assert.equal(unscopedLocalNotify.status, 404, '未传 environment 的本机通知不得落到远端通道');

      // 模拟冷缓存且配置未冗余保存 environmentName
      svc.channels.get(remoteChId).config.environmentName = '';
      svc.knownBotsCache = { at: 0, bots: [], environments: [], failedEnvironments: [], loadedEnvironments: [] };

      const coldAliasByBot = await svc.handleProactiveNotify({
        bot_name: 'remote-analyst',
        environment: 'Server B',
        markdown: '冷缓存远端环境别名按 Bot 命中',
      });
      assert.equal(coldAliasByBot.ok, true);
      assert.equal(coldAliasByBot.data.channelId, remoteChId);

      svc.knownBotsCache = { at: 0, bots: [], environments: [], failedEnvironments: [], loadedEnvironments: [] };
      const coldAliasFallback = await svc.handleProactiveNotify({
        environment: 'Server B',
        markdown: '冷缓存远端环境别名兜底命中',
      });
      assert.equal(coldAliasFallback.ok, true);
      assert.equal(coldAliasFallback.data.channelId, remoteChId);
    } finally {
      await svc.stop();
    }
  });

  test('评审回归：终端自愈/无状态重建后被 /stop 中止同步保存新句柄防孤儿标签页 + 三类终端重建中止返回契约一致', async () => {
    // 1. Item #2: isClosedTerminalError / status === 'exited' / needsSendRecovery (refusedReason === 'no-agent') 在重建期间中止均透传 aborted: true 与 stopReason
    for (const [mode, oldHandle, reason] of [
      ['closed', 'term_old_closed', 'user_stop'],
      ['exited', 'term_old_exited', 'plugin_stop'],
      ['no-agent', 'term_old_no_agent', 'user_stop'],
    ]) {
      const ac = new AbortController();
      const res = await runBotTurn({
        botName: 'kimi-bot',
        agent: 'kimi',
        workspaceId: 'folder:ws-abort-reborn',
        sessionId: oldHandle,
        text: '测试重建中止',
        signal: ac.signal,
        runCli: async (args, opts = {}) => {
          if (args[0] === 'terminal' && args[1] === 'read') {
            if (mode === 'closed') {
              return { ok: false, code: 1, stdout: '', stderr: 'terminal_not_found' };
            }
            if (mode === 'exited') {
              return { ok: true, code: 0, stdout: JSON.stringify({ terminal: { status: 'exited', latestCursor: '5', tail: [] } }), stderr: '' };
            }
            return { ok: true, code: 0, stdout: JSON.stringify({ terminal: { status: 'running', latestCursor: '5', tail: [] } }), stderr: '' };
          }
          if (args[0] === 'terminal' && args[1] === 'send' && !args.includes('--interrupt')) {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({ send: { accepted: false, refusedReason: 'no-agent' } }),
              stderr: '',
            };
          }
          if (args[0] === 'bot' && args[1] === 'chats') {
            return { ok: true, code: 0, stdout: JSON.stringify({ chats: [] }), stderr: '' };
          }
          if (args[0] === 'agent' && args[1] === 'launch') {
            if (args.includes('chat')) {
              return { ok: false, code: 1, stdout: JSON.stringify({ error: { code: 'agent_launch_surface_unavailable' } }), stderr: '' };
            }
            return { ok: true, code: 0, stdout: JSON.stringify({ outcome: { kind: 'terminal', handle: `term_reborn_${mode}` } }), stderr: '' };
          }
          if (args[0] === 'terminal' && args[1] === 'wait') {
            queueMicrotask(() => ac.abort(reason));
            return await new Promise((resolve) => {
              opts?.signal?.addEventListener('abort', () => {
                resolve({ ok: false, aborted: true, code: 130, stdout: '', stderr: 'aborted' });
              }, { once: true });
            });
          }
          if (args[0] === 'terminal' && args[1] === 'close') {
            return { ok: true, code: 0, stdout: '{}', stderr: '' };
          }
          return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
        },
      });
      assert.equal(res.ok, false, `${mode} 分支应返回 ok: false`);
      assert.equal(res.aborted, true, `${mode} 分支重建被中止时必须返回 aborted: true`);
      assert.equal(res.stopReason, reason, `${mode} 分支必须原样透传 stopReason`);
      assert.equal(res.sessionId, oldHandle, `${mode} 分支冷启动中止未落成新句柄时应返回原句柄`);
    }

    // 2. Item #1: (a) 第 2 次 /once 关闭旧终端并建好新终端后在执行期被 /stop 中止，槽位同步记录新终端供第 3 次 /once 回收；
    //           (b) 持久会话从失效终端自愈出新终端后在执行期被 /stop 中止，槽位同步记录新终端且清空旧水位线，下轮直接复用不再重复开标签页且正常补注身份信封。
    const host = createFakeOrcaHost({ initialWorkspace: null });
    let launchIdx = 0;
    let holdExecWait = false;
    const closedTabs = [];
    const deadHandles = new Set();
    const sentPrompts = [];

    const runCli = async (args, opts = {}) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ bots: [{ id: 'b_heal', name: 'kimi-heal', agent: 'kimi', workspaceId: 'folder:ws-heal' }] }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { ok: true, code: 0, stdout: JSON.stringify({ chats: [] }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        if (args.includes('chat')) {
          return { ok: false, code: 1, stdout: JSON.stringify({ error: { code: 'agent_launch_surface_unavailable' } }), stderr: '' };
        }
        launchIdx += 1;
        return { ok: true, code: 0, stdout: JSON.stringify({ outcome: { kind: 'terminal', handle: `term_h_${launchIdx}` } }), stderr: '' };
      }
      if (args[0] === 'terminal' && args[1] === 'close') {
        const h = args[args.indexOf('--terminal') + 1];
        closedTabs.push(h);
        deadHandles.add(h);
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'terminal' && args[1] === 'rename') {
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        const h = args[args.indexOf('--terminal') + 1];
        if (deadHandles.has(h)) {
          return { ok: false, code: 1, stdout: '', stderr: 'terminal_not_found' };
        }
        if (!args.includes('--cursor') && !args.includes('--screen')) {
          return { ok: true, code: 0, stdout: JSON.stringify({ terminal: { status: 'running', latestCursor: '10', tail: [] } }), stderr: '' };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            terminal: { tail: [' ❯ q', ` ● ok_from_${h}`, '  Worked for 1s · done'], limited: false, nextCursor: '20', latestCursor: '20' },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        if (args.includes('--interrupt')) {
          return { ok: true, code: 0, stdout: '{}', stderr: '' };
        }
        const h = args[args.indexOf('--terminal') + 1];
        const txt = args[args.indexOf('--text') + 1];
        sentPrompts.push({ handle: h, text: txt });
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ send: { accepted: true, prompt: { requestId: `req_${h}_${sentPrompts.length}`, stages: ['turn_started'] } } }),
          stderr: '',
        };
      }
      if (args[0] === 'terminal' && args[1] === 'wait') {
        const timeoutIdx = args.indexOf('--timeout-ms');
        const isBootWait = timeoutIdx >= 0 && args[timeoutIdx + 1] === '25000';
        if (!isBootWait && holdExecWait) {
          return await new Promise((resolve) => {
            if (opts?.signal?.aborted) {
              resolve({ ok: false, aborted: true, code: 130, stdout: '', stderr: 'aborted' });
              return;
            }
            opts?.signal?.addEventListener('abort', () => {
              resolve({ ok: false, aborted: true, code: 130, stdout: '', stderr: 'aborted' });
            }, { once: true });
          });
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ wait: { satisfied: true, status: 'running' } }), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
    };

    const sockets = [];
    class TrackedWs extends FakeWebSocket {
      constructor(url) { super(url); sockets.push(this); }
    }
    const svc = new WeComBotService({
      orca: host,
      WebSocketImpl: TrackedWs,
      runCli,
      followUpIntervalMs: 0,
      streamPollMs: 0,
      persistDebounceMs: 0,
    });
    await svc.start();
    try {
      const created = await svc.dispatchPanelRpc('wecom-bot.channel.create', {
        name: '终端句柄同步测试',
        botName: 'kimi-heal',
        botId: 'aib_heal_sync',
        secret: 'sec_heal_sync',
        sessionMode: 'shared',
        strictAllowlist: false,
      });
      assert.equal(created.ok, true);
      await flushAsync(40);
      const ws = sockets[0];
      const ch = svc.channels.get(created.id);

      // (a) 第 1 次 /once -> term_h_1 完成；第 2 次 /once 关掉 term_h_1 并启动 term_h_2 后在执行等待中收 /stop -> 槽位应保存 term_h_2，第 3 次 /once 必须关掉 term_h_2
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_once_1' },
        body: { msgid: 'm_once_1', chattype: 'single', from: { userid: 'u1', name: 'Alice' }, msgtype: 'text', text: { content: '/once 第一轮' } },
      });
      await flushAsync(80);
      assert.equal(ch.sessions.get('__stateless__')?.sessionId, 'term_h_1');

      holdExecWait = true;
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_once_2' },
        body: { msgid: 'm_once_2', chattype: 'single', from: { userid: 'u1', name: 'Alice' }, msgtype: 'text', text: { content: '/once 第二轮中途停止' } },
      });
      await flushAsync(80);
      assert.ok(closedTabs.includes('term_h_1'), '第 2 次 /once 已关闭 term_h_1');

      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_once_2_stop' },
        body: { msgid: 'm_once_2_stop', chattype: 'single', from: { userid: 'u1', name: 'Alice' }, msgtype: 'text', text: { content: '/stop' } },
      });
      await flushAsync(80);
      assert.equal(ch.sessions.get('__stateless__')?.sessionId, 'term_h_2', '被 /stop 中止后无状态槽位必须更新为已新建的 term_h_2');

      holdExecWait = false;
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_once_3' },
        body: { msgid: 'm_once_3', chattype: 'single', from: { userid: 'u2', name: 'Bob' }, msgtype: 'text', text: { content: '/once 第三轮' } },
      });
      await flushAsync(100);
      assert.ok(closedTabs.includes('term_h_2'), '第 3 次 /once 必须成功回收上一轮被 /stop 中止的 term_h_2（零孤儿标签页）');
      assert.equal(ch.sessions.get('__stateless__')?.sessionId, 'term_h_3');

      // (b) 持久会话：u1 先在 term_h_4 完成一轮；模拟桌面关闭 term_h_4，下一轮自愈出 term_h_5 后被 /stop 中止 -> 槽位更新为 term_h_5，再发消息直接复用 term_h_5
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_pers_1' },
        body: { msgid: 'm_pers_1', chattype: 'single', from: { userid: 'u1', name: 'Alice' }, msgtype: 'text', text: { content: '持久第一轮' } },
      });
      await flushAsync(80);
      assert.equal(ch.sessions.get('single:u1')?.sessionId, 'term_h_4');

      deadHandles.add('term_h_4');
      holdExecWait = true;
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_pers_2' },
        body: { msgid: 'm_pers_2', chattype: 'single', from: { userid: 'u1', name: 'Alice' }, msgtype: 'text', text: { content: '自愈后中途停止' } },
      });
      await flushAsync(80);
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_pers_2_stop' },
        body: { msgid: 'm_pers_2_stop', chattype: 'single', from: { userid: 'u1', name: 'Alice' }, msgtype: 'text', text: { content: '/stop' } },
      });
      await flushAsync(80);
      assert.equal(ch.sessions.get('single:u1')?.sessionId, 'term_h_5', '自愈后被 /stop 中止时持久槽位必须更新为存活的 term_h_5');

      const launchesBeforeReuse = launchIdx;
      holdExecWait = false;
      ws.emitServerFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'r_pers_3' },
        body: { msgid: 'm_pers_3', chattype: 'single', from: { userid: 'u1', name: 'Alice' }, msgtype: 'text', text: { content: '直接复用新终端' } },
      });
      await flushAsync(80);
      assert.equal(launchIdx, launchesBeforeReuse, '下一轮持久对话必须直接复用 term_h_5，不得再多开新终端标签页');
      assert.equal(sentPrompts[sentPrompts.length - 1].handle, 'term_h_5');
    } finally {
      await svc.stop();
    }
  });
});
