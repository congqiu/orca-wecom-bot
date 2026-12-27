// WeCom Bot (orca-wecom-bot) 核心插件 Worker：
//   - 以「每个 Orca Bot 拥有独立企业微信通道（Channel）」为核心模型，零 Webhook、零云端依赖
//   - 结合 workspace.readContext 自动聚焦当前 Bot：手机扫码确认即自动绑定上线（扫码即连）
//   - 每个通道独立维护自己的成员白名单（默认严格拦截 + 面板胶囊式一键放行/移除）与默认主动通知目标
//   - 本机 Orca CLI 原生直连：持久多轮会话 + 单次无状态（/once）+ 企微 stream 原位流式回复 + 子 Worker 异步回报自动续推

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RingLogger, clonePlain, composeStreamWithThinkBlock, describeError,
  maskToken, newFrameReqId, normalizeChatTarget, parseUserList,
  sanitizeEnvelopeToken, sanitizeUserAlias, scrubSecrets,
  sliceCodePoints, splitStreamAndContinuation, stripWeComThinkBlocks,
} from './sanitize.mjs';
import {
  enrichInboundMediaQuote, extractOutboundMediaDirectives,
  prepareOutboundLocalMedia, pruneStaleInboxFiles,
  resolveInboundMessageContent, resolveMediaInboxRoot, resolveScopedMediaDir,
} from './wecom-media.mjs';
import {
  QR_EXPIRE_MS, QR_POLL_MS, createQrSession, queryQrSession, renderQrSvg,
} from './qr-svg.mjs';
import {
  DEFAULT_WECOM_GATEWAY, GATEWAY_STATE, Http1WebSocket, WECOM_STREAM_BYTE_LIMIT,
  WeComGatewayClient,
} from './wecom-ws.mjs';
import {
  MessageDeduplicator, QuoteRegistry, TaskQueue,
} from './session-store.mjs';
import {
  clearRuntimeDescriptor, installedMcpPath, saveRuntimeDescriptor,
  startLoopbackNotifyServer, syncNotifyMcpScript,
} from './notify-server.mjs';
import {
  EMPTY_BASELINE_WATERMARK, allocateBotSession, bareSessionId, checkOrcaBotHealth,
  collectBotOwnedSessionIds, defaultOrcaCliExecutor, detectAsyncFollowUp,
  findOrcaBotByOwnedSessions, formatBotDisplayLabel, formatSessionSelector,
  inspectWorktreesMarkdown, isRemoteEnvironment, isTerminalSessionSelector, isUnknownOrcaBotError,
  listAllOrcaBots, matchKnownOrcaBot, mountNotifyMcp,
  normalizeEnvironmentSelector, normalizeWorktreeSelector, openPluginPanel, refreshNotifyMcpIfMounted,
  resolveBotHomeSession, resolveBotWorkspaceViaWorktreePs, resolveCanonicalEnvironment, resolveFocusedTarget,
  runBotTurn, sameEnvironment, scopeCliExecutor, stripSelectorPrefix,
} from './orca-bridge.mjs';

function preferFolderWorkspaceId(candidateWs, existingWs) {
  const cand = String(candidateWs ?? '').trim();
  const cur = String(existingWs ?? '').trim();
  if (/^folder:/i.test(cand)) return cand;
  if (/^folder:/i.test(cur)) return cur;
  return cand || cur;
}
import {
  CONTROL_CARD_KEYS, buildAutomationsControlCard, buildChatsSelectorCard,
  buildCronHelpMarkdown, createOrcaAutomation, inspectOrcaAutomationRuns,
  listBotChatSessions, listOrcaAutomations, parseChatsCommandArg,
  parseCronCommandArg, readSessionRecentPreview, removeOrcaAutomation,
  renameBotChatSession, resolveTargetChatSession, setOrcaAutomationEnabled,
  triggerOrcaAutomation,
} from './orca-control.mjs';
import {
  ORCHESTRATION_CARD_KEYS, buildDecisionGateCard, buildGatesHelpMarkdown,
  buildResolvedDecisionGateCard, buildWorkersControlCard, buildWorkersHelpMarkdown,
  classifyWorkerAgentWait, inspectOrcaWorker, listOrcaDecisionGates,
  listOrcaWorkers, parseGateCardEventKey, parseGatesCommandArg,
  parseWorkersCommandArg, readOrcaWorkerOutput, releaseOrcaWorker,
  resolveOrcaDecisionGate, stopOrcaWorker,
} from './orca-orchestration.mjs';
import { InboundCoalescer } from './inbound-coalescer.mjs';
import {
  BUILTIN_CARD_KEYS, FOLLOWUP_INTERVAL_MS, FOLLOWUP_STABLE_MS,
  FOLLOWUP_WATCH_WINDOW_MS, INBOUND_MEDIA_COALESCE_MS,
  INBOUND_PAIR_SETTLE_MS, INBOUND_TEXT_COALESCE_MS,
  INBOX_PRUNE_INTERVAL_MS, MAX_SESSION_SLOTS, PAIRING_REQUEST_COOLDOWN_MS,
  PERSIST_DEBOUNCE_MS, PERSIST_WARN_COOLDOWN_MS, PLUGIN_VERSION,
  QR_CREDENTIAL_HOLD_MS, RUNTIME_DEFAULTS, SESSION_IDLE_TTL_MS,
  SESSION_MODES, STATELESS_SLOT, STORE_KEYS, STREAM_CLOSE_HINT_MAX_MS,
  STREAM_SAFE_WINDOW_MS, UNSUPPORTED_MSG_HINT, bareChatId,
  buildApplicantRequestUpdatedCard, buildCardCallbackPrompt,
  buildChannelSnapshotView, buildChannelTestMarkdown,
  buildClickedTemplateCardUpdate, buildConsoleCardAckUpdate,
  buildEnterChatWelcomePayload,
  buildHelpMarkdown, buildOwnerPairingApprovalCard,
  buildResolvedOwnerPairingCard, buildStatusSummary,
  canUseOwnerPersonalTools, chatKindOf, computeFollowUpPollDelayMs,
  evaluateSenderPermission, extractChatTarget, formatMissingOrcaBotHint,
  formatQueueReceipt, mergeCoalescedInboundItems, normalizeChannelConfig,
  normalizePrevBotNames, normalizeRuntimeSettings, normalizeSessionMode,
  parseBuiltinPairingAdminKey, parseInboundSlash, parseTemplateCardEvent,
  pruneSessionSlotsMap, resolveEffectiveOwnerId, validateGatewayUrl,
  verifyGroupTargetBot,
} from './worker-helpers.mjs';

export {
  BUILTIN_CARD_KEYS, CONTROL_CARD_KEYS, FOLLOWUP_INTERVAL_MS, FOLLOWUP_STABLE_MS,
  FOLLOWUP_WATCH_WINDOW_MS, INBOUND_MEDIA_COALESCE_MS,
  INBOUND_PAIR_SETTLE_MS, INBOUND_TEXT_COALESCE_MS,
  INBOX_PRUNE_INTERVAL_MS, InboundCoalescer, MAX_SESSION_SLOTS,
  ORCHESTRATION_CARD_KEYS, PAIRING_REQUEST_COOLDOWN_MS, PERSIST_DEBOUNCE_MS,
  PERSIST_WARN_COOLDOWN_MS, PLUGIN_VERSION, QR_CREDENTIAL_HOLD_MS, RUNTIME_DEFAULTS,
  SESSION_IDLE_TTL_MS, SESSION_MODES, STATELESS_SLOT, STORE_KEYS,
  STREAM_CLOSE_HINT_MAX_MS, STREAM_SAFE_WINDOW_MS, UNSUPPORTED_MSG_HINT,
  bareChatId, buildApplicantRequestUpdatedCard, buildCardCallbackPrompt,
  buildChannelSnapshotView, buildChannelTestMarkdown,
  buildClickedTemplateCardUpdate, buildConsoleCardAckUpdate,
  buildEnterChatWelcomePayload,
  buildHelpMarkdown, buildOwnerPairingApprovalCard,
  buildResolvedOwnerPairingCard, buildStatusSummary,
  canUseOwnerPersonalTools, chatKindOf, classifyWorkerAgentWait,
  computeFollowUpPollDelayMs, evaluateSenderPermission, extractChatTarget,
  formatMissingOrcaBotHint, formatQueueReceipt, mergeCoalescedInboundItems,
  normalizeChannelConfig, normalizePrevBotNames, normalizeRuntimeSettings,
  normalizeSessionMode, parseBuiltinPairingAdminKey, parseInboundSlash,
  parseTemplateCardEvent, pruneSessionSlotsMap, resolveEffectiveOwnerId,
  validateGatewayUrl, verifyGroupTargetBot,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 核心 Worker 服务
// ---------------------------------------------------------------------------

export class WeComBotService {
  #secrets = new Map();
  #pendingPersists = new Map();
  #persistWarnAt = new Map();
  #storageClosed = false;
  #notifyRebindChain = Promise.resolve();
  #knownBotsInFlight = null;
  #knownBotsSeq = 0;
  #knownBotsGens = new WeakMap();

  constructor(deps = {}) {
    this.orca = deps.orca;
    this.WebSocketImpl = deps.WebSocketImpl ?? Http1WebSocket;
    this.now = deps.now ?? (() => Date.now());
    this.runCli = deps.runCli ?? null;
    this.qrApi = deps.qrApi ?? { createQrSession, queryQrSession };
    this.startNotifyServer = deps.startNotifyServer ?? startLoopbackNotifyServer;
    this.mediaFetch = deps.mediaFetch ?? null;
    this.mediaInboxRoot = deps.mediaInboxRoot ?? resolveMediaInboxRoot();
    this.tempRoot = deps.tempRoot ?? os.tmpdir();
    this.mcpSourcePath = deps.mcpSourcePath ?? path.join(__dirname, '..', 'mcp', 'notify-mcp.mjs');

    this.streamSafeWindowMs = deps.streamSafeWindowMs ?? STREAM_SAFE_WINDOW_MS;
    this.waitSliceSec = deps.waitSliceSec ?? 60;
    this.streamPollMs = deps.streamPollMs ?? 2200;
    this.streamPushGapMs = deps.streamPushGapMs ?? 1100;
    this.followUpIntervalMs = deps.followUpIntervalMs ?? FOLLOWUP_INTERVAL_MS;
    this.followUpWatchWindowMs = deps.followUpWatchWindowMs ?? FOLLOWUP_WATCH_WINDOW_MS;
    this.followUpStableMs = deps.followUpStableMs ?? FOLLOWUP_STABLE_MS;
    this.followUpConcurrency = Math.max(1, Number(deps.followUpConcurrency) || 3);
    this.gateProbeIntervalMs = Math.max(
      0,
      Number(deps.gateProbeIntervalMs ?? (this.followUpIntervalMs > 0 ? 15_000 : 0)) || 0,
    );
    this.inboxPruneIntervalMs = deps.inboxPruneIntervalMs ?? INBOX_PRUNE_INTERVAL_MS;
    this.persistDebounceMs = deps.persistDebounceMs ?? PERSIST_DEBOUNCE_MS;
    this.persistWarnCooldownMs = deps.persistWarnCooldownMs ?? PERSIST_WARN_COOLDOWN_MS;
    this.maxSessionSlots = deps.maxSessionSlots ?? MAX_SESSION_SLOTS;
    this.sessionIdleTtlMs = deps.sessionIdleTtlMs ?? SESSION_IDLE_TTL_MS;
    this.botCacheTtlMs = deps.botCacheTtlMs ?? 10_000;
    const defaultTextCoalesce = deps.followUpIntervalMs === 0 ? 0 : INBOUND_TEXT_COALESCE_MS;
    const defaultMediaCoalesce = deps.followUpIntervalMs === 0 ? 0 : INBOUND_MEDIA_COALESCE_MS;
    this.inboundTextCoalesceMs = Math.max(0, Number(deps.inboundTextCoalesceMs ?? deps.inboundCoalesceMs ?? defaultTextCoalesce) || 0);
    this.inboundMediaCoalesceMs = Math.max(0, Number(deps.inboundMediaCoalesceMs ?? deps.inboundCoalesceMs ?? defaultMediaCoalesce) || 0);
    this.inboundPairSettleMs = Math.max(0, Number(deps.inboundPairSettleMs ?? (
      (this.inboundTextCoalesceMs > 0 || this.inboundMediaCoalesceMs > 0) ? INBOUND_PAIR_SETTLE_MS : 0
    )) || 0);

    this.timers = {
      setInterval: deps.timers?.setInterval ?? setInterval,
      clearInterval: deps.timers?.clearInterval ?? clearInterval,
      setTimeout: deps.timers?.setTimeout ?? setTimeout,
      clearTimeout: deps.timers?.clearTimeout ?? clearTimeout,
    };

    this.logger = new RingLogger({
      sink: (line) => { try { this.orca?.log?.(line); } catch { /* ignore */ } },
      getSecrets: () => [...this.#secrets.values()],
    });

    this.channels = new Map();
    this.qrSessions = new Map();
    this.knownBotsCache = {
      at: 0,
      bots: [],
      environments: [],
      loadedEnvironments: [],
      failedEnvironments: [],
    };
    this.workspaceListCache = { at: 0, workspaces: [] };
    this.lastWorkspaceSig = null;
    this.resolvedPluginKey = '';
    this.settings = { ...RUNTIME_DEFAULTS };
    this.settingsSub = null;
    this.notifyServer = null;
    this.notifyServerToken = '';
    this.followUpTimer = null;
    this.housekeepTimer = null;
    this.lastInboxPruneAt = 0;
    this.gateProbeBusy = false;
    this.lastGateProbeAt = 0;
    this.started = false;
    this.stopped = false;
  }

  // ------------------------------------------------------------------ 生命周期

  async start() {
    this.started = true;
    this.settings = normalizeRuntimeSettings(await this.#loadRuntimeSettings());
    if (/^ws:\/\//i.test(this.settings.gatewayUrl || '')) {
      this.logger.warn('当前配置了非加密 ws:// 网关地址，机器人 Secret 与消息将明文传输，请仅在受信任私有内网使用。');
    }
    await this.#restoreChannels();
    if (this.channels.size > 0) {
      await this.#reconcileAllChannelsWithKnownBots({ allowSessionProbe: true }).catch((err) => {
        this.logger.warn(`启动期 Orca Bot 绑定对账异常：${describeError(err)}`);
      });
    }
    await this.#bootNotifyServer();
    await this.#ensureMcpScript();

    for (const ch of this.channels.values()) {
      if (ch.config.hasSecret) {
        this.connectChannel(ch.config.id).catch(() => {});
      }
    }

    if (this.followUpIntervalMs > 0) {
      this.followUpTimer = this.timers.setInterval(() => {
        this.pollAsyncFollowUps({ respectBackoff: true }).catch((e) => this.logger.warn(`异步续推巡检异常：${describeError(e)}`));
      }, this.followUpIntervalMs);
      this.followUpTimer?.unref?.();
    }

    this.housekeepTimer = this.timers.setInterval(() => {
      this.housekeep().catch((e) => this.logger.warn(`定时清理异常：${describeError(e)}`));
    }, 5000);
    this.housekeepTimer?.unref?.();

    this.#watchHostSettings();
    this.logger.info(`WeCom Bot v${PLUGIN_VERSION} 已就绪（已绑定 ${this.channels.size} 个机器人）`);
    this.#emitStatusChange();
  }

  async stop() {
    this.stopped = true;
    try { this.settingsSub?.dispose?.(); } catch { /* ignore */ }
    this.settingsSub = null;

    for (const t of [this.followUpTimer, this.housekeepTimer]) {
      if (t) this.timers.clearInterval(t);
    }
    this.followUpTimer = null;
    this.housekeepTimer = null;

    for (const qr of this.qrSessions.values()) {
      if (qr.timer) this.timers.clearInterval(qr.timer);
    }
    this.qrSessions.clear();

    for (const ch of this.channels.values()) {
      this.#drainChannelCoalescer(ch);
      try { ch.coalescer?.abortAllInFlight(); } catch { /* ignore */ }
      try { ch.queue?.abortInFlight('plugin_stop'); } catch { /* ignore */ }
      try { ch.gateway?.stop(); } catch { /* ignore */ }
      ch.gateway = null;
      ch.notifiedGateIds?.clear();
      ch.sentCards?.clear();
      ch.pairingRequests?.clear();
      ch.lastWorkersList = [];
      ch.lastWorkersFilter = '';
    }

    await this.#notifyRebindChain.catch(() => {});
    await this.flushPendingPersists();
    this.#storageClosed = true;

    const ownedNotifyToken = this.notifyServerToken;
    this.notifyServerToken = '';
    if (this.notifyServer) {
      await this.notifyServer.close().catch(() => {});
      this.notifyServer = null;
    }
    if (ownedNotifyToken) {
      await clearRuntimeDescriptor({ expectedToken: ownedNotifyToken }).catch(() => {});
    }
    this.logger.info('WeCom Bot 已停止。');
  }

  async #loadRuntimeSettings() {
    const merged = { ...RUNTIME_DEFAULTS };
    const settingsApi = this.orca?.settings;
    if (settingsApi && typeof settingsApi.get === 'function') {
      let bulk = null;
      try { bulk = await settingsApi.get(); } catch { /* ignore */ }
      for (const key of Object.keys(RUNTIME_DEFAULTS)) {
        try {
          let val = await settingsApi.get(key);
          if (val === undefined && bulk && typeof bulk === 'object') val = bulk[key];
          if (val !== undefined && val !== null) merged[key] = val;
        } catch { /* ignore */ }
      }
    }
    return merged;
  }

  #watchHostSettings() {
    if (typeof this.orca?.settings?.onDidChange !== 'function') return;
    try {
      this.settingsSub = this.orca.settings.onDidChange(() => {
        this.reloadRuntimeSettings('宿主设置变更').catch(() => {});
      });
    } catch { /* ignore */ }
  }

  async reloadRuntimeSettings(reason = '设置已刷新', { skipGatewayRebind = false } = {}) {
    const prevSettings = { ...this.settings };
    const raw = await this.#loadRuntimeSettings();
    const badGw = validateGatewayUrl(raw.gatewayUrl);
    if (badGw) {
      this.logger.warn(`配置的 gatewayUrl 无效（${badGw}），已回退默认网关。`);
    }
    this.settings = normalizeRuntimeSettings(raw);
    if (/^ws:\/\//i.test(this.settings.gatewayUrl || '') && this.settings.gatewayUrl !== prevSettings.gatewayUrl) {
      this.logger.warn('当前配置了非加密 ws:// 网关地址，机器人 Secret 与消息将明文传输，请仅在受信任私有内网使用。');
    }

    const prevGwUrl = prevSettings.gatewayUrl || DEFAULT_WECOM_GATEWAY;
    const nextGwUrl = this.settings.gatewayUrl || DEFAULT_WECOM_GATEWAY;
    const gwUrlChanged = prevGwUrl !== nextGwUrl;
    const concurrencyIncreased = this.settings.concurrency > (prevSettings.concurrency || 0);
    const notifyPortChanged = prevSettings.notifyPort !== this.settings.notifyPort;

    for (const ch of this.channels.values()) {
      ch.queue.concurrency = this.settings.concurrency;
      if (!skipGatewayRebind && gwUrlChanged && ch.gateway) {
        this.#drainChannelCoalescer(ch);
        ch.gateway.configure({ gatewayUrl: nextGwUrl });
      }
      if (concurrencyIncreased && ch.queue.pendingCount > 0) {
        this.pumpQueue(ch).catch((err) => {
          this.logger.error(`[${ch.config.name}] 并发扩容调度失败：${describeError(err)}`);
        });
      }
    }

    if (!this.stopped && this.started && notifyPortChanged) {
      this.#notifyRebindChain = this.#notifyRebindChain.then(
        () => this.#rebindNotifyServer(),
        () => this.#rebindNotifyServer(),
      );
      await this.#notifyRebindChain;
    }

    this.logger.info(`${reason}（并发=${this.settings.concurrency} · 超时=${this.settings.requestTimeoutSec}s）`);
    this.#emitStatusChange();
    return { ...this.settings };
  }

  async #rebindNotifyServer() {
    if (this.stopped) return;
    const targetPort = this.settings.notifyPort;
    if (this.notifyServer && targetPort > 0 && this.notifyServer.port === targetPort) return;
    try {
      const nextServer = await this.startNotifyServer({
        port: targetPort,
        onNotify: (body) => this.handleProactiveNotify(body),
        getSecrets: () => [...this.#secrets.values()],
      });
      if (this.stopped) {
        await nextServer.close().catch(() => {});
        return;
      }
      try {
        await saveRuntimeDescriptor({
          endpoint: nextServer.endpoint,
          token: nextServer.token,
          version: PLUGIN_VERSION,
        });
      } catch (descErr) {
        await nextServer.close().catch(() => {});
        throw descErr;
      }
      const prevServer = this.notifyServer;
      this.notifyServer = nextServer;
      this.notifyServerToken = nextServer.token;
      if (prevServer) {
        await prevServer.close().catch(() => {});
      }
      this.logger.info(`本地主动通知端口已重绑：127.0.0.1:${nextServer.port}`);
    } catch (err) {
      this.logger.error(`重绑本地主动通知服务失败（保留原端口）：${describeError(err)}`);
    }
  }

  async #bootNotifyServer() {
    try {
      this.notifyServer = await this.startNotifyServer({
        port: this.settings.notifyPort,
        onNotify: (body) => this.handleProactiveNotify(body),
        getSecrets: () => [...this.#secrets.values()],
      });
      this.notifyServerToken = this.notifyServer.token;
      await saveRuntimeDescriptor({
        endpoint: this.notifyServer.endpoint,
        token: this.notifyServer.token,
        version: PLUGIN_VERSION,
      });
      this.logger.info(`本地主动通知端口已就绪：127.0.0.1:${this.notifyServer.port}`);
    } catch (err) {
      this.logger.error(`启动本地主动通知服务失败：${describeError(err)}`);
    }
  }

  async #ensureMcpScript() {
    try {
      await syncNotifyMcpScript(this.mcpSourcePath);
    } catch (err) {
      this.logger.warn(`同步主动通知 MCP 脚本失败：${describeError(err)}`);
    }
  }

  // ------------------------------------------------------------------ 持久化合并写入与限频告警

  #warnPersistFailure(key, label, err) {
    const nowTs = this.now();
    const prevAt = this.#persistWarnAt.get(key) || 0;
    if (prevAt > 0 && (nowTs - prevAt) < this.persistWarnCooldownMs) return;
    this.#persistWarnAt.set(key, nowTs);
    this.logger.warn(`持久化 ${label || key} 失败：${describeError(err)}`);
  }

  #cancelPendingPersist(key) {
    const hit = this.#pendingPersists.get(key);
    if (!hit) return;
    if (hit.timer) this.timers.clearTimeout(hit.timer);
    this.#pendingPersists.delete(key);
  }

  #cancelChannelPendingPersists(channelId) {
    const suffix = `.${channelId}`;
    for (const key of [...this.#pendingPersists.keys()]) {
      if (key.endsWith(suffix)) {
        this.#cancelPendingPersist(key);
      }
    }
  }

  async #persistStorage(key, value, label = key) {
    this.#cancelPendingPersist(key);
    if (this.#storageClosed) return false;
    try {
      await this.orca.storage.set(key, value);
      return true;
    } catch (err) {
      this.#warnPersistFailure(key, label, err);
      return false;
    }
  }

  #schedulePersistStorage(key, producerFn, label = key) {
    if (this.#storageClosed) return;
    if (this.stopped || this.persistDebounceMs <= 0) {
      let val;
      try { val = producerFn(); } catch { return; }
      this.#persistStorage(key, val, label).catch(() => {});
      return;
    }
    const existing = this.#pendingPersists.get(key);
    if (existing) {
      existing.producerFn = producerFn;
      existing.label = label;
      return;
    }
    const entry = { producerFn, label, timer: null };
    entry.timer = this.timers.setTimeout(() => {
      this.#pendingPersists.delete(key);
      let val;
      try { val = entry.producerFn(); } catch { return; }
      this.#persistStorage(key, val, entry.label).catch(() => {});
    }, this.persistDebounceMs);
    entry.timer?.unref?.();
    this.#pendingPersists.set(key, entry);
  }

  async flushPendingPersists() {
    if (this.#pendingPersists.size === 0) return;
    const entries = [...this.#pendingPersists.entries()];
    this.#pendingPersists.clear();
    const ops = [];
    for (const [key, entry] of entries) {
      if (entry.timer) this.timers.clearTimeout(entry.timer);
      let val;
      try { val = entry.producerFn(); } catch { continue; }
      ops.push(this.#persistStorage(key, val, entry.label));
    }
    if (ops.length > 0) await Promise.all(ops);
  }

  // ------------------------------------------------------------------ 通道状态构建与持久化

  #createChannelObject(config, secret = null) {
    const id = config.id;
    const ch = {
      config: { ...config, hasSecret: Boolean(secret || config.hasSecret) },
      secret: secret || null,
      removed: false,
      gateway: null,
      lastChatTarget: '',
      recentTargets: [],
      blockedSenders: [],
      awaitingFirstReply: true,
      rebootInterruptedChats: [],
      sentCards: new Map(),
      pairingRequests: new Map(),
      notifiedGateIds: new Set(),
      lastWorkersList: [],
      lastWorkersFilter: '',
      sessions: new Map(),
      configEpoch: 0,
      sessionEpoch: 0,
      slotEpochs: new Map(),
      followUpBusy: false,
      nextHomeProbeAt: 0,
      nextBotHealProbeAt: 0,
      configUpdateLock: Promise.resolve(),
      botHealLock: Promise.resolve(),
      allocLock: Promise.resolve(),
      coalescer: null,
      inboundLocks: new Map(),
      slotLocks: new Map(),
      dedupe: new MessageDeduplicator({ now: this.now }),
      queue: new TaskQueue({
        channelId: id,
        concurrency: this.settings.concurrency,
        now: this.now,
        onPersist: (rows) => (ch.removed
          ? Promise.resolve(false)
          : this.#persistStorage(
            STORE_KEYS.QUEUE_PREFIX + id,
            clonePlain(rows),
            `[${ch.config.name}] 任务队列`,
          )),
      }),
      quotes: null,
    };
    ch.coalescer = this.#createChannelCoalescer(ch);
    ch.quotes = new QuoteRegistry({
      now: this.now,
      getSecrets: () => [...this.#secrets.values()],
      onPersist: () => {
        if (ch.removed) return;
        this.#schedulePersistStorage(
          STORE_KEYS.QUOTES_PREFIX + id,
          () => ch.quotes.exportRows(),
          `[${ch.config.name}] 引用记录`,
        );
      },
    });
    return ch;
  }

  #currentSlotEpoch(ch, slotKey) {
    return `${ch.sessionEpoch}:${ch.slotEpochs.get(slotKey) || 0}`;
  }

  #bumpSlotEpoch(ch, slotKey) {
    ch.slotEpochs.set(slotKey, (ch.slotEpochs.get(slotKey) || 0) + 1);
  }

  #scheduleSaveChannelDedupe(ch) {
    if (ch.removed) return;
    const id = ch.config.id;
    this.#schedulePersistStorage(
      STORE_KEYS.DEDUPE_PREFIX + id,
      () => ch.dedupe.exportRows(),
      `[${ch.config.name}] 消息去重表`,
    );
  }

  #pruneChannelSessions(ch) {
    const protectedSlots = new Set(ch.slotLocks.keys());
    const ownerSyncSlot = this.#resolveOwnerDesktopSyncSlotKey(ch);
    if (ownerSyncSlot) protectedSlots.add(ownerSyncSlot);
    for (const t of ch.queue.tasks) {
      if (t?.chatTarget) protectedSlots.add(t.chatTarget);
    }
    if (ch.coalescer) {
      for (const target of ch.coalescer.activeTargets()) {
        protectedSlots.add(target);
      }
    }
    return pruneSessionSlotsMap(ch.sessions, {
      nowTs: this.now(),
      maxSlots: this.maxSessionSlots,
      idleTtlMs: this.sessionIdleTtlMs,
      protectedSlots,
    });
  }

  async #restoreChannels() {
    let savedList = [];
    try {
      const raw = await this.orca.storage.get(STORE_KEYS.CHANNELS);
      if (Array.isArray(raw)) savedList = raw;
    } catch (err) {
      this.logger.error(`读取通道配置失败：${describeError(err)}`);
    }

    const startupIso = new Date(this.now()).toISOString();
    for (const item of savedList) {
      if (!item || typeof item !== 'object' || !item.id) continue;
      const { config } = normalizeChannelConfig(item, { isNew: false, existing: item });
      let secret = null;
      try { secret = await this.orca.secrets.get(STORE_KEYS.SECRET_PREFIX + config.id); } catch { /* ignore */ }
      if (secret) this.#secrets.set(config.id, secret);

      const ch = this.#createChannelObject(config, secret);
      // 已有通道没有此标志，升级后直接进入日常管理。
      ch.awaitingFirstReply = item.awaitingFirstReply === true;

      try {
        const savedQueue = await this.orca.storage.get(STORE_KEYS.QUEUE_PREFIX + config.id);
        if (Array.isArray(savedQueue)) {
          const { resumed, interruptedChats } = ch.queue.restore(savedQueue);
          ch.rebootInterruptedChats = interruptedChats;
          if (resumed > 0) this.logger.info(`[${config.name}] 恢复 ${resumed} 条待执行消息。`);
        }
      } catch (err) {
        this.logger.warn(`[${config.name}] 读取持久化队列失败：${describeError(err)}`);
      }

      try {
        const savedDedupe = await this.orca.storage.get(STORE_KEYS.DEDUPE_PREFIX + config.id);
        if (Array.isArray(savedDedupe)) ch.dedupe.restoreRows(savedDedupe);
      } catch (err) {
        this.logger.warn(`[${config.name}] 读取消息去重表失败：${describeError(err)}`);
      }

      try {
        const savedQuotes = await this.orca.storage.get(STORE_KEYS.QUOTES_PREFIX + config.id);
        if (Array.isArray(savedQuotes)) ch.quotes.restore(savedQuotes);
      } catch (err) {
        this.logger.warn(`[${config.name}] 读取引用记录失败：${describeError(err)}`);
      }

      try {
        const savedSessions = await this.orca.storage.get(STORE_KEYS.SESSIONS_PREFIX + config.id);
        if (savedSessions && typeof savedSessions === 'object' && !Array.isArray(savedSessions)) {
          for (const [slot, val] of Object.entries(savedSessions)) {
            if (!slot || !val || typeof val !== 'object') continue;
            ch.sessions.set(slot, {
              sessionId: String(val.sessionId || ''),
              resetNext: Boolean(val.resetNext),
              watchUntil: Number.isFinite(Number(val.watchUntil)) ? Number(val.watchUntil) : 0,
              replyTarget: String(val.replyTarget || (slot !== STATELESS_SLOT ? slot : '')),
              watermarkSigs: Array.isArray(val.watermarkSigs)
                ? val.watermarkSigs.filter((x) => typeof x === 'string' && x.length <= 64).slice(-32)
                : [],
              desktopSyncSeeded: Boolean(val.desktopSyncSeeded),
              pendingDraft: null,
              idlePolls: 0,
              nextPollAt: 0,
              updatedAt: String(val.updatedAt || startupIso),
            });
          }
          this.#pruneChannelSessions(ch);
        }
      } catch (err) {
        this.logger.warn(`[${config.name}] 读取会话绑定缓存失败：${describeError(err)}`);
      }

      try {
        const lastTarget = await this.orca.storage.get(STORE_KEYS.LAST_TARGET_PREFIX + config.id);
        if (typeof lastTarget === 'string' && lastTarget) ch.lastChatTarget = lastTarget;
      } catch { /* ignore */ }

      try {
        const savedRecent = await this.orca.storage.get(STORE_KEYS.RECENT_TARGETS_PREFIX + config.id);
        if (Array.isArray(savedRecent)) {
          ch.recentTargets = savedRecent.map(normalizeChatTarget).filter(Boolean).slice(0, 6);
        } else if (ch.lastChatTarget) {
          ch.recentTargets = [ch.lastChatTarget];
        }
      } catch { /* ignore */ }

      this.channels.set(config.id, ch);
    }
  }

  async #saveChannelsConfig() {
    const rows = [...this.channels.values()].map((ch) => ({
      ...ch.config, awaitingFirstReply: ch.awaitingFirstReply,
    }));
    await this.#persistStorage(STORE_KEYS.CHANNELS, clonePlain(rows), '通道配置列表');
  }

  async #saveChannelSessions(ch) {
    if (ch?.removed) return;
    const serialized = {};
    for (const [slot, sess] of ch.sessions.entries()) {
      if (!slot || !sess) continue;
      serialized[slot] = {
        sessionId: String(sess.sessionId || ''),
        resetNext: Boolean(sess.resetNext),
        watchUntil: Number.isFinite(Number(sess.watchUntil)) ? Number(sess.watchUntil) : 0,
        replyTarget: String(sess.replyTarget || ''),
        watermarkSigs: Array.isArray(sess.watermarkSigs)
          ? sess.watermarkSigs.filter((x) => typeof x === 'string' && x.length <= 64).slice(-32)
          : [],
        desktopSyncSeeded: Boolean(sess.desktopSyncSeeded),
        updatedAt: String(sess.updatedAt || new Date(this.now()).toISOString()),
      };
    }
    await this.#persistStorage(
      STORE_KEYS.SESSIONS_PREFIX + ch.config.id,
      clonePlain(serialized),
      `[${ch.config.name}] 会话槽位`,
    );
  }

  #resolveDisplaySenderName(ch, senderId, fromObj = null) {
    const uid = String(senderId ?? '').trim();
    const alias = uid ? sanitizeEnvelopeToken(ch?.config?.userAliases?.[uid], 36) : '';
    if (alias) return alias;
    return sanitizeEnvelopeToken(fromObj?.name ?? fromObj?.alias ?? uid ?? '', 36);
  }

  #canUseOwnerTools(ch, chatTargetOrKind, senderId) {
    return canUseOwnerPersonalTools(ch?.config, chatTargetOrKind, senderId);
  }

  #isCustomPrivateGateway() {
    const gw = String(this.settings.gatewayUrl || '').trim();
    if (!gw) return false;
    try {
      const host = new URL(gw).hostname.toLowerCase();
      return host !== 'openws.work.weixin.qq.com' && !host.endsWith('.weixin.qq.com');
    } catch {
      return false;
    }
  }

  #isChannelAlive(ch) {
    return Boolean(ch && !ch.removed && !this.stopped && this.channels.get(ch.config?.id) === ch);
  }

  #cliForEnvironment(environment = '') {
    const base = this.runCli ?? defaultOrcaCliExecutor;
    return scopeCliExecutor(base, environment);
  }

  #cliOptForChannel(ch) {
    const env = normalizeEnvironmentSelector(ch?.config?.environment);
    return {
      ...(env ? { environment: env } : {}),
      ...(this.runCli ? { runCli: this.runCli } : {}),
    };
  }

  #formatChannelOrcaHostLabel(ch) {
    if (!isRemoteEnvironment(ch?.config?.environment)) return '本机 Orca';
    const canon = resolveCanonicalEnvironment(
      ch?.config?.environment,
      this.knownBotsCache.environments || [],
      ch?.config?.environmentName || '',
    );
    return `远端 Orca（${canon.name || canon.selector}）`;
  }

  #formatRemoteOutboundMediaBlockedNotice(ch, count = 1) {
    const hostLabel = this.#formatChannelOrcaHostLabel(ch);
    return `⚠️ 已拦截 ${count} 个跨机附件回传指令：当前 Bot 运行在${hostLabel}，为防止越权读取本机磁盘文件，远端 Bot 输出不支持通过 \`[[wecom:file:...]]\` 读取本机文件。`;
  }

  #channelBotLaunchHints(ch) {
    const bots = Array.isArray(this.knownBotsCache.bots) ? this.knownBotsCache.bots : [];
    const hit = (ch?.config && bots.length > 0)
      ? matchKnownOrcaBot(ch.config, bots, this.#matchOpts()).bot
      : null;
    const agent = String(hit?.agent || ch?.config?.orcaBotAgent || '').trim();
    const workspaceId = preferFolderWorkspaceId(hit?.workspaceId, ch?.config?.orcaWorkspaceId);
    const botPath = stripSelectorPrefix(hit?.path || ch?.config?.orcaBotPath || '');
    return {
      ...(agent ? { agent } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(botPath ? { botPath } : {}),
    };
  }

  #cacheResolvedBotLaunchMeta(ch, alloc, expectedConfigEpoch) {
    if (!alloc?.ok || !this.#isChannelAlive(ch) || ch.configEpoch !== expectedConfigEpoch) return;
    const cur = ch.config;
    const nextAgent = sliceCodePoints(String(alloc.resolvedAgent || cur.orcaBotAgent || '').trim(), 80);
    const nextWs = sliceCodePoints(
      preferFolderWorkspaceId(alloc.resolvedWorkspaceId, cur.orcaWorkspaceId),
      160,
    );
    const nextPath = sliceCodePoints(
      stripSelectorPrefix(cur.orcaBotPath || alloc.resolvedBotPath || ''),
      512,
    );
    if (
      nextAgent !== (cur.orcaBotAgent || '')
      || nextWs !== (cur.orcaWorkspaceId || '')
      || nextPath !== (cur.orcaBotPath || '')
    ) {
      ch.config = {
        ...cur,
        orcaBotAgent: nextAgent,
        orcaWorkspaceId: nextWs,
        orcaBotPath: nextPath,
      };
      this.#schedulePersistStorage(
        STORE_KEYS.CHANNELS,
        () => [...this.channels.values()].map((c) => ({
          ...c.config,
          awaitingFirstReply: c.awaitingFirstReply,
        })),
        '通道配置列表',
      );
    }
  }

  #matchOpts() {
    return {
      knownEnvironments: Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [],
      failedEnvironments: Array.isArray(this.knownBotsCache.failedEnvironments) ? this.knownBotsCache.failedEnvironments : [],
      loadedEnvironments: this.knownBotsCache.at > 0 && Array.isArray(this.knownBotsCache.loadedEnvironments)
        ? this.knownBotsCache.loadedEnvironments
        : null,
    };
  }

  #knownBotNamesForEnvironment(environment = '') {
    const targetEnv = normalizeEnvironmentSelector(environment);
    const knownEnvs = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
    const bots = Array.isArray(this.knownBotsCache.bots) ? this.knownBotsCache.bots : [];
    return bots
      .filter((b) => b && sameEnvironment(b.environment, targetEnv, knownEnvs))
      .map((b) => b.name)
      .filter(Boolean);
  }

  async #refreshChannelNotifyMcpOnRename(newBotName, environment = '') {
    if (isRemoteEnvironment(environment)) return;
    const clean = String(newBotName ?? '').trim();
    if (!clean || this.stopped) return;
    let scriptPath = '';
    try { scriptPath = installedMcpPath(); } catch { return; }
    if (!scriptPath) return;
    try {
      await this.#ensureMcpScript();
      if (this.stopped) return;
      const res = await refreshNotifyMcpIfMounted({
        botName: clean,
        mcpScriptPath: scriptPath,
        ...(this.runCli ? { runCli: this.runCli } : {}),
      });
      if (this.stopped) return;
      if (res.refreshed) {
        this.logger.info(`[MCP 自愈] 已自动将 Bot「${clean}」上的 wecom_notify 绑定刷新为新名称`);
      } else if (!res.ok && res.error) {
        this.logger.warn(`[MCP 自愈] 刷新 Bot「${clean}」的 wecom_notify 绑定未成功：${scrubSecrets(res.error)}`);
      }
    } catch (err) {
      if (!this.stopped) {
        this.logger.warn(`[MCP 自愈] 刷新 Bot「${clean}」的 wecom_notify 绑定异常：${describeError(err)}`);
      }
    }
  }

  /**
   * 校验并对账单个通道绑定的 Orca Bot 身份（支持改名无损自动跟随与历史 v0.1.0 通道会话归属迁移）：
   *   - 原地改名（同一 Bot ID / Workspace ID / 工作区路径 / 唯一会话归属）仅原地刷新 `botName` 与锚点，完整保留现有 `ch.sessions` 与水位线，零断连；
   *   - 严格校验 `configEpoch` 与通道存活态，避免与并发 `updateChannel` / `removeChannel` / `stop()` 产生 TOCTOU 覆盖；
   *   - 无法唯一匹配时严格 fail-closed，记录 15s 探测冷却期避免后台轮询高频重复调用 CLI。
   */
  async #syncChannelBotIdentity(ch, {
    knownBots = null,
    forceList = false,
    allowSessionProbe = false,
    persist = true,
  } = {}) {
    if (!this.#isChannelAlive(ch)) {
      return { ok: false, changed: false, renamed: false, missing: false };
    }

    const run = async () => {
      if (!this.#isChannelAlive(ch)) {
        return { ok: false, changed: false, renamed: false, missing: false };
      }

      const startConfigEpoch = ch.configEpoch;
      const configSnap = ch.config;
      const callerBots = (!forceList && Array.isArray(knownBots) && knownBots.length > 0)
        ? this.#upgradeStaleKnownBots(knownBots)
        : null;
      const hasCallerBots = Boolean(callerBots && callerBots.length > 0);
      let bots = hasCallerBots
        ? callerBots
        : await this.#loadKnownBots({ force: forceList });
      if (!this.#isChannelAlive(ch) || ch.configEpoch !== startConfigEpoch) {
        return { ok: false, changed: false, renamed: false, missing: false, bots: Array.isArray(bots) ? bots : [] };
      }
      if (!Array.isArray(bots) || bots.length === 0) {
        return { ok: true, indeterminate: true, changed: false, renamed: false, missing: false, bots: [] };
      }

      let match = matchKnownOrcaBot(configSnap, bots, this.#matchOpts());
      if (match.kind === 'missing' && !hasCallerBots && !forceList && (this.now() - Number(this.knownBotsCache.at || 0)) > 500) {
        bots = await this.#loadKnownBots({ force: true });
        if (!this.#isChannelAlive(ch) || ch.configEpoch !== startConfigEpoch) {
          return { ok: false, changed: false, renamed: false, missing: false, bots: Array.isArray(bots) ? bots : [] };
        }
        match = matchKnownOrcaBot(configSnap, bots, this.#matchOpts());
      }

      if (match.kind === 'missing' && allowSessionProbe) {
        const nowTs = this.now();
        if (forceList || nowTs >= Number(ch.nextBotHealProbeAt || 0)) {
          const sessionIds = [...ch.sessions.values()]
            .map((s) => s?.sessionId)
            .filter(Boolean);
          if (sessionIds.length > 0) {
            const owned = await findOrcaBotByOwnedSessions({
              knownBots: bots,
              environment: configSnap.environment || '',
              knownEnvironments: this.knownBotsCache.environments || [],
              sessionIds,
              now: this.now,
              ...(this.runCli ? { runCli: this.runCli } : {}),
            });
            if (!this.#isChannelAlive(ch) || ch.configEpoch !== startConfigEpoch) {
              return { ok: false, changed: false, renamed: false, missing: false, bots };
            }
            if (owned?.bot) {
              const exactName = String(owned.bot.name).trim() === String(configSnap.botName ?? '').trim();
              match = {
                kind: exactName ? 'exact' : 'renamed',
                bot: owned.bot,
                reason: 'owned_session',
              };
            }
          }
          if (match.kind === 'missing' && this.#isChannelAlive(ch) && ch.configEpoch === startConfigEpoch) {
            ch.nextBotHealProbeAt = this.now() + 15_000;
          }
        }
      }

      if (!this.#isChannelAlive(ch) || ch.configEpoch !== startConfigEpoch) {
        return { ok: false, changed: false, renamed: false, missing: false, bots };
      }

      if (match.kind === 'indeterminate') {
        return { ok: true, indeterminate: true, changed: false, renamed: false, missing: false, bots };
      }

      if (match.kind === 'exact' || match.kind === 'renamed') {
        const bot = match.bot;
        ch.nextBotHealProbeAt = 0;
        const oldBotName = String(configSnap.botName ?? '').trim();
        const nextBotName = String(bot.name ?? '').trim();
        const renamed = Boolean(nextBotName && nextBotName !== oldBotName);
        const canonEnv = resolveCanonicalEnvironment(
          bot.environment || configSnap.environment || '',
          this.knownBotsCache.environments || [],
          bot.environmentName || configSnap.environmentName || '',
        );
        const nextEnvironment = canonEnv.selector;
        const nextEnvironmentName = canonEnv.name;
        const nextOrcaBotId = sliceCodePoints(String(bot.id || configSnap.orcaBotId || '').trim(), 120);
        const nextOrcaBotAgent = sliceCodePoints(String(bot.agent || configSnap.orcaBotAgent || '').trim(), 80);
        const nextOrcaWorkspaceId = sliceCodePoints(preferFolderWorkspaceId(bot.workspaceId, configSnap.orcaWorkspaceId), 160);
        const nextOrcaBotPath = sliceCodePoints(stripSelectorPrefix(bot.path || configSnap.orcaBotPath || ''), 512);
        const anchorsChanged = nextOrcaBotId !== (configSnap.orcaBotId || '')
          || nextOrcaBotAgent !== (configSnap.orcaBotAgent || '')
          || nextOrcaWorkspaceId !== (configSnap.orcaWorkspaceId || '')
          || nextOrcaBotPath !== (configSnap.orcaBotPath || '')
          || nextEnvironment !== normalizeEnvironmentSelector(configSnap.environment || '')
          || nextEnvironmentName !== String(configSnap.environmentName || '');

        if (renamed || anchorsChanged) {
          const nextPrevNames = renamed
            ? normalizePrevBotNames([oldBotName, ...(configSnap.prevBotNames || [])], nextBotName)
            : normalizePrevBotNames(configSnap.prevBotNames || [], nextBotName);
          const shouldFollowDisplayName = renamed
            && String(configSnap.name ?? '').trim().toLowerCase() === oldBotName.toLowerCase();
          const nextDisplayName = shouldFollowDisplayName
            ? this.#suggestChannelName(nextBotName, { excludeChannelId: configSnap.id })
            : configSnap.name;

          ch.config = {
            ...configSnap,
            name: nextDisplayName,
            botName: nextBotName,
            environment: nextEnvironment,
            environmentName: nextEnvironmentName,
            orcaBotId: nextOrcaBotId,
            orcaBotAgent: nextOrcaBotAgent,
            orcaWorkspaceId: nextOrcaWorkspaceId,
            orcaBotPath: nextOrcaBotPath,
            prevBotNames: nextPrevNames,
            updatedAt: new Date(this.now()).toISOString(),
          };
          ch.nextHomeProbeAt = 0;
          if (shouldFollowDisplayName && ch.gateway && this.#isChannelAlive(ch)) {
            ch.gateway.configure({
              label: ch.config.name,
              botId: ch.config.botId,
              secret: ch.secret,
              gatewayUrl: this.settings.gatewayUrl || DEFAULT_WECOM_GATEWAY,
            });
          }
          if (persist && this.#isChannelAlive(ch) && ch.configEpoch === startConfigEpoch) {
            await this.#saveChannelsConfig();
            if (!this.#isChannelAlive(ch) || ch.configEpoch !== startConfigEpoch) {
              return { ok: false, changed: false, renamed: false, missing: false, bots };
            }
            this.#emitStatusChange();
          }
          if (!this.#isChannelAlive(ch) || ch.configEpoch !== startConfigEpoch) {
            return { ok: false, changed: false, renamed: false, missing: false, bots };
          }
          if (renamed) {
            this.logger.info(
              `[${ch.config.name}] 检测到 Orca Bot 已改名：「${oldBotName}」→「${nextBotName}」，已自动同步绑定（${match.reason}）`,
            );
            this.#refreshChannelNotifyMcpOnRename(nextBotName, nextEnvironment).catch((err) => {
              this.logger.warn(`[MCP 自愈] 刷新 Bot「${nextBotName}」绑定失败：${describeError(err)}`);
            });
          }
          return {
            ok: true,
            changed: true,
            renamed,
            missing: false,
            oldBotName,
            botName: nextBotName,
            bot,
            bots,
          };
        }
        return {
          ok: true,
          changed: false,
          renamed: false,
          missing: false,
          oldBotName,
          botName: nextBotName,
          bot,
          bots,
        };
      }

      return { ok: false, changed: false, renamed: false, missing: true, bots };
    };

    const p = (ch.botHealLock || Promise.resolve()).then(run, run);
    ch.botHealLock = p.catch(() => {});
    return p;
  }

  async #reconcileAllChannelsWithKnownBots({
    knownBots = null,
    forceList = false,
    allowSessionProbe = false,
  } = {}) {
    if (this.stopped || this.channels.size === 0) return { changedCount: 0, bots: [] };
    const bots = (!forceList && Array.isArray(knownBots) && knownBots.length > 0)
      ? this.#upgradeStaleKnownBots(knownBots)
      : await this.#loadKnownBots({ force: forceList });
    if (this.stopped || !Array.isArray(bots) || bots.length === 0) return { changedCount: 0, bots: [] };

    let changedCount = 0;
    for (const ch of [...this.channels.values()]) {
      if (!this.#isChannelAlive(ch)) continue;
      const res = await this.#syncChannelBotIdentity(ch, {
        knownBots: bots,
        forceList: false,
        allowSessionProbe,
        persist: false,
      });
      if (res.changed) changedCount += 1;
    }
    if (changedCount > 0 && !this.stopped) {
      await this.#saveChannelsConfig();
      if (!this.stopped) this.#emitStatusChange();
    }
    return { changedCount, bots };
  }

  async #resolveChannelBotWorktreePath(ch) {
    if (!ch) return '';
    await this.#syncChannelBotIdentity(ch, { allowSessionProbe: true });
    const targetBot = String(ch?.config?.botName ?? '').trim().toLowerCase();
    if (!targetBot) return String(ch?.config?.orcaBotPath ?? '').trim();
    let bots = this.knownBotsCache.bots;
    if (!Array.isArray(bots) || bots.length === 0) {
      bots = await this.#loadKnownBots();
    }
    const matched = matchKnownOrcaBot(ch.config, bots, this.#matchOpts());
    if (matched.bot?.path) {
      return String(matched.bot.path).trim();
    }
    return String(ch?.config?.orcaBotPath ?? '').trim();
  }

  async #resolveChannelBotWorkspaceSelector(ch) {
    if (!ch) return '';
    await this.#syncChannelBotIdentity(ch, { allowSessionProbe: true });
    const cfgEpoch = ch.configEpoch;
    let bots = this.knownBotsCache.bots;
    if (!Array.isArray(bots) || bots.length === 0) {
      bots = await this.#loadKnownBots();
    }
    const matched = ch?.config ? matchKnownOrcaBot(ch.config, bots, this.#matchOpts()) : { bot: null };
    const preferredWs = preferFolderWorkspaceId(matched.bot?.workspaceId, ch?.config?.orcaWorkspaceId);
    if (/^folder:/i.test(preferredWs)) {
      return normalizeWorktreeSelector(preferredWs, { preferFolder: true });
    }
    const botName = String(ch?.config?.botName ?? '').trim();
    const environment = normalizeEnvironmentSelector(ch?.config?.environment);
    if (botName) {
      const psHit = await resolveBotWorkspaceViaWorktreePs({
        botName,
        environment,
        ...(this.runCli ? { runCli: this.runCli } : {}),
      });
      if (psHit) {
        this.#cacheResolvedBotLaunchMeta(ch, {
          ok: true,
          resolvedAgent: psHit.agent || '',
          resolvedWorkspaceId: psHit.workspaceId || psHit.worktreeSelector || '',
          resolvedBotPath: psHit.path || '',
        }, cfgEpoch);
        const psFolder = preferFolderWorkspaceId(psHit.worktreeSelector, psHit.workspaceId);
        if (psFolder) {
          return normalizeWorktreeSelector(psFolder, { preferFolder: /^folder:/i.test(psFolder) });
        }
        if (psHit.path) {
          return normalizeWorktreeSelector(psHit.path);
        }
      }
    }
    const fallbackPath = String(matched.bot?.path || ch?.config?.orcaBotPath || '').trim();
    if (fallbackPath) return normalizeWorktreeSelector(fallbackPath);
    return preferredWs ? normalizeWorktreeSelector(preferredWs) : '';
  }

  async #resolveRestrictedOutboundRoots(ch, chatTarget = '') {
    const outboxRoot = path.join(path.dirname(this.mediaInboxRoot), 'outbox');
    const chId = ch?.config?.id || 'default';
    const cleanTarget = String(chatTarget ?? '').trim();
    // 非本人会话严禁读取全局 os.tmpdir() 或跨通道/跨用户共享的 inbox 父目录：
    // 仅放行当前会话专属收发目录、当前通道专用 outbox/<channelId> 与目标 Bot 自身工作区目录
    const roots = cleanTarget
      ? [
        resolveScopedMediaDir(this.mediaInboxRoot, chId, cleanTarget),
        resolveScopedMediaDir(outboxRoot, chId, cleanTarget),
        resolveScopedMediaDir(outboxRoot, chId, ''),
      ]
      : [resolveScopedMediaDir(outboxRoot, chId, '')];

    // 远端 Bot 的 worktree 路径属于另一台机器的文件系统，严禁加入本机出站读取白名单
    if (!isRemoteEnvironment(ch?.config?.environment)) {
      const botPath = await this.#resolveChannelBotWorktreePath(ch);
      if (botPath) roots.push(botPath);
    }
    return [...new Set(roots.filter(Boolean))];
  }

  async #bindChatSlotToSession(ch, chatTarget, targetSessionId, { excludeTicketId = '' } = {}) {
    await this.#cancelChatTasksAndCloseStreams(ch, chatTarget, {
      isOwner: true,
      stopHint: '🔄 已切换对话标签页，本次生成已中止。',
      cancelPendingHint: '🔄 已切换对话标签页，排队任务已取消。',
      excludeTicketId,
    });
    this.#bumpSlotEpoch(ch, chatTarget);
    ch.sessions.set(chatTarget, {
      sessionId: formatSessionSelector(targetSessionId),
      resetNext: false,
      watchUntil: 0,
      replyTarget: chatTarget,
      watermarkSigs: [],
      desktopSyncSeeded: false,
      pendingDraft: null,
      idlePolls: 0,
      nextPollAt: 0,
      updatedAt: new Date(this.now()).toISOString(),
    });
    await this.#saveChannelSessions(ch);
    this.#emitStatusChange();
    this.pumpQueue(ch).catch(() => {});
  }

  async #executeChatsCommand(ch, chatTarget, senderId, rawArg = '', { excludeTicketId = '' } = {}) {
    if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
      return {
        ok: false,
        markdown: '🔒 `/chats` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放；如需重置当前对话请发送 `/new`。',
        card: null,
      };
    }
    await this.#syncChannelBotIdentity(ch, { allowSessionProbe: true });
    const cliOpt = this.#cliOptForChannel(ch);
    const knownSecrets = [...this.#secrets.values()];
    const curSlot = ch.sessions.get(chatTarget);
    const activeSessionId = (!curSlot?.resetNext && curSlot?.sessionId) ? curSlot.sessionId : '';
    const cmd = parseChatsCommandArg(rawArg);

    const listSessionsWithHeal = async () => {
      let listed = await listBotChatSessions({
        botName: ch.config.botName,
        activeSessionId,
        knownSecrets,
        ...cliOpt,
      });
      if (!listed.ok && isUnknownOrcaBotError(listed.markdown)) {
        const healed = await this.#syncChannelBotIdentity(ch, {
          forceList: true,
          allowSessionProbe: true,
        });
        if (healed.renamed) {
          listed = await listBotChatSessions({
            botName: ch.config.botName,
            activeSessionId,
            knownSecrets,
            ...cliOpt,
          });
        }
      }
      return listed;
    };

    if (cmd.action === 'list') {
      const listed = await listSessionsWithHeal();
      const card = (listed.ok && listed.sessions.length > 0)
        ? buildChatsSelectorCard({
          botName: ch.config.botName,
          sessions: listed.sessions,
          activeBareId: listed.activeBareId,
        })
        : null;
      return { ok: listed.ok, markdown: listed.markdown, card };
    }

    if (cmd.action === 'new') {
      const customTitle = cmd.title || '企微 · 独立对话';
      const occupiedIds = [];
      for (const [k, v] of ch.sessions.entries()) {
        if (k !== chatTarget && v?.sessionId) occupiedIds.push(v.sessionId);
      }
      const cfgEpochBeforeNew = ch.configEpoch;
      let alloc = await allocateBotSession({
        botName: ch.config.botName,
        slotLabel: customTitle,
        occupiedIds,
        preferHomeChat: false,
        protectHomeChat: true,
        forceFresh: true,
        ...this.#channelBotLaunchHints(ch),
        ...cliOpt,
      });
      if (!alloc.ok && isUnknownOrcaBotError(alloc.error)) {
        const healed = await this.#syncChannelBotIdentity(ch, {
          forceList: true,
          allowSessionProbe: true,
        });
        if (healed.renamed) {
          alloc = await allocateBotSession({
            botName: ch.config.botName,
            slotLabel: customTitle,
            occupiedIds,
            preferHomeChat: false,
            protectHomeChat: true,
            forceFresh: true,
            ...this.#channelBotLaunchHints(ch),
            ...cliOpt,
          });
        }
      }
      if (!alloc.ok) {
        return {
          ok: false,
          markdown: `❌ 新建会话标签页失败：${scrubSecrets(alloc.error || '未知错误', knownSecrets)}`,
          card: null,
        };
      }
      this.#cacheResolvedBotLaunchMeta(ch, alloc, cfgEpochBeforeNew);
      await this.#bindChatSlotToSession(ch, chatTarget, alloc.sessionId, { excludeTicketId });
      return {
        ok: true,
        markdown: `➕ 已在 Bot「${ch.config.botName}」新建并切换到会话 **${customTitle}**（\`${bareSessionId(alloc.sessionId)}\`）。`,
        card: null,
      };
    }

    if (cmd.action === 'rename') {
      let targetSid = activeSessionId;
      if (!targetSid) {
        let homeRes = await resolveBotHomeSession({ botName: ch.config.botName, ...cliOpt });
        if (!homeRes.ok && isUnknownOrcaBotError(homeRes.error)) {
          const healed = await this.#syncChannelBotIdentity(ch, {
            forceList: true,
            allowSessionProbe: true,
          });
          if (healed.renamed) {
            homeRes = await resolveBotHomeSession({ botName: ch.config.botName, ...cliOpt });
          }
        }
        if (homeRes.ok) targetSid = homeRes.sessionId;
      }
      const ren = await renameBotChatSession({
        sessionId: targetSid,
        title: cmd.title,
        knownSecrets,
        ...cliOpt,
      });
      return {
        ok: ren.ok,
        markdown: ren.ok
          ? `✏️ 已将当前会话（\`${ren.bareId}\`）重命名为 **${ren.title}**。`
          : `⚠️ ${ren.error}`,
        card: null,
      };
    }

    const listed = await listSessionsWithHeal();
    if (!listed.ok) return { ok: false, markdown: listed.markdown, card: null };

    const selector = cmd.action === 'home' ? 'home' : cmd.target;
    const resolved = resolveTargetChatSession(listed.sessions, selector);
    if (!resolved.ok) {
      return { ok: false, markdown: `⚠️ ${resolved.error}`, card: null };
    }

    const targetSess = resolved.session;
    await this.#bindChatSlotToSession(ch, chatTarget, targetSess.sessionId, { excludeTicketId });
    const preview = await readSessionRecentPreview({
      sessionId: targetSess.sessionId,
      knownSecrets,
      ...cliOpt,
    });
    const headIcon = targetSess.isHome ? '🏠 已切回主聊天' : '🔄 已切换到会话';
    return {
      ok: true,
      markdown: `${headIcon} **#${targetSess.index} ${targetSess.title}**（\`${targetSess.bareId}\`）。${preview ? `\n> ${preview}` : ''}`,
      card: null,
    };
  }

  async #executeCronCommand(ch, chatTarget, senderId, rawArg = '') {
    if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
      return {
        ok: false,
        markdown: '🔒 `/cron` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。',
        card: null,
      };
    }
    const cliOpt = this.#cliOptForChannel(ch);
    const knownSecrets = [...this.#secrets.values()];
    const cmd = parseCronCommandArg(rawArg);

    if (cmd.action === 'list') {
      const listed = await listOrcaAutomations({ knownSecrets, ...cliOpt });
      const card = (listed.ok && listed.automations.length > 0)
        ? buildAutomationsControlCard({ automations: listed.automations })
        : null;
      return { ok: listed.ok, markdown: listed.markdown, card };
    }
    if (cmd.action === 'run') {
      const res = await triggerOrcaAutomation({ target: cmd.target, knownSecrets, ...cliOpt });
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'pause' || cmd.action === 'resume' || cmd.action === 'toggle') {
      const enabled = cmd.action === 'pause' ? false : (cmd.action === 'resume' ? true : null);
      const res = await setOrcaAutomationEnabled({ target: cmd.target, enabled, knownSecrets, ...cliOpt });
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'runs') {
      const res = await inspectOrcaAutomationRuns({ target: cmd.target, knownSecrets, ...cliOpt });
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'remove') {
      const res = await removeOrcaAutomation({ target: cmd.target, knownSecrets, ...cliOpt });
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'add') {
      const botWsSelector = await this.#resolveChannelBotWorkspaceSelector(ch);
      const res = await createOrcaAutomation({
        rawSpec: cmd.rawSpec,
        botWorktreePath: botWsSelector,
        knownSecrets,
        ...cliOpt,
      });
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'missing_target') {
      return {
        ok: false,
        markdown: `⚠️ 请指定要操作的定时任务序号或 ID（例如 \`/cron ${cmd.verb} 1\`）。`,
        card: null,
      };
    }
    return { ok: cmd.action === 'help', markdown: buildCronHelpMarkdown(), card: null };
  }

  #rememberNotifiedGate(ch, gateId) {
    const id = String(gateId ?? '').trim();
    if (!id || !ch?.notifiedGateIds) return;
    ch.notifiedGateIds.add(id);
    if (ch.notifiedGateIds.size > 200) {
      const oldest = ch.notifiedGateIds.values().next().value;
      if (oldest) ch.notifiedGateIds.delete(oldest);
    }
  }

  #markGateNotifiedForOwner(ownerUserId, gateId, botName = '', environment = '') {
    const uid = String(ownerUserId ?? '').trim();
    const gid = String(gateId ?? '').trim();
    const targetBot = String(botName ?? '').trim().toLowerCase();
    const knownEnvs = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
    if (!uid || !gid) return;
    for (const c of this.channels.values()) {
      if (c.config.sessionMode !== SESSION_MODES.PERSONAL) continue;
      if (resolveEffectiveOwnerId(c.config) !== uid) continue;
      if (targetBot && String(c.config.botName ?? '').trim().toLowerCase() !== targetBot) continue;
      if (targetBot && !sameEnvironment(c.config.environment, environment, knownEnvs)) continue;
      this.#rememberNotifiedGate(c, gid);
    }
  }

  async #resolveChannelOrchestrationScopeOpts(ch) {
    await this.#syncChannelBotIdentity(ch, { allowSessionProbe: true });
    let knownBots = this.knownBotsCache.bots;
    if (!Array.isArray(knownBots) || knownBots.length === 0) {
      knownBots = await this.#loadKnownBots();
    }
    if (Array.isArray(knownBots) && knownBots.length > 0 && matchKnownOrcaBot(ch?.config, knownBots, this.#matchOpts()).kind === 'missing') {
      const healed = await this.#syncChannelBotIdentity(ch, {
        forceList: true,
        allowSessionProbe: true,
      });
      if (Array.isArray(healed.bots) && healed.bots.length > 0) {
        knownBots = healed.bots;
      }
    }
    const botName = String(ch?.config?.botName ?? '').trim();
    const environment = normalizeEnvironmentSelector(ch?.config?.environment);
    const knownEnvironments = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
    const botWorktreePath = await this.#resolveChannelBotWorktreePath(ch);
    return { botName, environment, knownEnvironments, botWorktreePath, knownBots };
  }

  async #executeGatesCommand(ch, chatTarget, senderId, rawArg = '') {
    if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
      return {
        ok: false,
        markdown: '🔒 `/gates` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。',
        cards: [],
      };
    }
    const cliOpt = this.#cliOptForChannel(ch);
    const knownSecrets = [...this.#secrets.values()];
    const cmd = parseGatesCommandArg(rawArg);

    if (cmd.action === 'list') {
      const scopeOpts = await this.#resolveChannelOrchestrationScopeOpts(ch);
      const listed = await listOrcaDecisionGates({
        includeResolved: Boolean(cmd.includeResolved),
        allowLegacyProbe: true,
        ...scopeOpts,
        knownSecrets,
        ...cliOpt,
      });
      const cards = [];
      let markdown = listed.markdown;
      if (listed.ok && Array.isArray(listed.pendingGates)) {
        const nowTs = this.now();
        for (const gate of listed.pendingGates.slice(0, 3)) {
          const built = buildDecisionGateCard(gate, {
            botName: ch.config.botName,
            nowTs,
          });
          if (built) cards.push(built);
        }
        if (listed.pendingGates.length > 3) {
          markdown = `${markdown}\n\nℹ️ 当前共有 ${listed.pendingGates.length} 个待审批门禁，已推送前 3 张审批卡片；其余 ${listed.pendingGates.length - 3} 个可直接发 \`/gates approve|reject|resolve <序号>\` 处理。`;
        }
      }
      return { ok: listed.ok, markdown, cards };
    }

    if (cmd.action === 'missing_resolution') {
      return {
        ok: false,
        markdown: `⚠️ 请补充裁决意见（用法：\`/gates resolve ${cmd.target} <裁决文本或候选序号如 #1>\`）。`,
        cards: [],
      };
    }
    if (cmd.action === 'missing_target') {
      return {
        ok: false,
        markdown: `⚠️ 请指定要操作的决策门禁序号或 ID（例如 \`/gates ${cmd.verb} 1\`）。`,
        cards: [],
      };
    }

    if (cmd.action === 'approve' || cmd.action === 'reject' || cmd.action === 'resolve') {
      const scopeOpts = await this.#resolveChannelOrchestrationScopeOpts(ch);
      const res = await resolveOrcaDecisionGate({
        target: cmd.target,
        resolution: cmd.resolution,
        ...scopeOpts,
        knownSecrets,
        ...cliOpt,
      });
      if (res.ok && res.gateId) {
        this.#markGateNotifiedForOwner(senderId, res.gateId, ch.config.botName, ch.config.environment);
      }
      return { ok: res.ok, markdown: res.markdown, cards: [] };
    }

    return { ok: cmd.action === 'help', markdown: buildGatesHelpMarkdown(), cards: [] };
  }

  async #executeWorkersCommand(ch, chatTarget, senderId, rawArg = '') {
    if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
      return {
        ok: false,
        markdown: '🔒 `/workers` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。',
        card: null,
      };
    }
    const cliOpt = this.#cliOptForChannel(ch);
    const knownSecrets = [...this.#secrets.values()];
    const cmd = parseWorkersCommandArg(rawArg);

    if (cmd.action === 'list') {
      const scopeOpts = await this.#resolveChannelOrchestrationScopeOpts(ch);
      const listed = await listOrcaWorkers({
        terminalState: cmd.terminalState,
        ...scopeOpts,
        knownSecrets,
        ...cliOpt,
      });
      if (listed.ok) {
        if (cmd.terminalState) {
          ch.lastWorkersFilter = cmd.terminalState;
          ch.lastWorkersList = listed.workers;
        } else {
          ch.lastWorkersFilter = '';
          ch.lastWorkersList = [];
        }
      }
      const card = (listed.ok && listed.workers.length > 0)
        ? buildWorkersControlCard({ workers: listed.workers })
        : null;
      return { ok: listed.ok, markdown: listed.markdown, card };
    }
    if (cmd.action === 'invalid_state') {
      return {
        ok: false,
        markdown: `⚠️ 无效的终端状态参数「${cmd.state}」，支持 \`active\`、\`reclaimable\`、\`retained\`、\`release_pending\`、\`release_unknown\`、\`released\` 或 \`all\`。`,
        card: null,
      };
    }
    if (cmd.action === 'missing_target') {
      return {
        ok: false,
        markdown: `⚠️ 请指定子 Worker 序号或 Dispatch ID（例如 \`/workers ${cmd.verb} 1\`）。`,
        card: null,
      };
    }
    const scopeOpts = await this.#resolveChannelOrchestrationScopeOpts(ch);
    const activeFilter = String(ch.lastWorkersFilter ?? '').trim();
    const preferredWorkers = activeFilter && Array.isArray(ch.lastWorkersList)
      ? ch.lastWorkersList
      : null;
    const workerActionOpts = {
      target: cmd.target,
      preferredWorkers,
      preferredWorkersFilter: activeFilter,
      ...scopeOpts,
      knownSecrets,
      ...cliOpt,
    };
    if (cmd.action === 'show') {
      const res = await inspectOrcaWorker(workerActionOpts);
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'read') {
      const res = await readOrcaWorkerOutput({
        ...workerActionOpts,
        limit: cmd.limit,
      });
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'stop') {
      const res = await stopOrcaWorker(workerActionOpts);
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    if (cmd.action === 'release') {
      const res = await releaseOrcaWorker(workerActionOpts);
      return { ok: res.ok, markdown: res.markdown, card: null };
    }
    return { ok: cmd.action === 'help', markdown: buildWorkersHelpMarkdown(), card: null };
  }

  async #recordLastTarget(ch, chatTarget) {
    if (ch?.removed) return;
    const norm = normalizeChatTarget(chatTarget);
    if (!norm) return;
    const prevLast = ch.lastChatTarget;
    const prevRecent = Array.isArray(ch.recentTargets) ? ch.recentTargets : [];
    ch.lastChatTarget = norm;
    ch.recentTargets = [norm, ...prevRecent.filter((t) => t !== norm)].slice(0, 6);
    const ops = [];
    if (prevLast !== norm) {
      ops.push(this.#persistStorage(
        STORE_KEYS.LAST_TARGET_PREFIX + ch.config.id,
        norm,
        `[${ch.config.name}] 最近活跃目标`,
      ));
    }
    if (prevRecent[0] !== norm) {
      ops.push(this.#persistStorage(
        STORE_KEYS.RECENT_TARGETS_PREFIX + ch.config.id,
        [...ch.recentTargets],
        `[${ch.config.name}] 最近目标列表`,
      ));
    }
    if (ops.length > 0) await Promise.all(ops);
  }

  // ------------------------------------------------------------------ 网关建连与出站发送

  async connectChannel(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };

    if (!ch.secret) {
      ch.secret = await this.orca.secrets.get(STORE_KEYS.SECRET_PREFIX + channelId).catch(() => null);
      if (ch.secret) this.#secrets.set(channelId, ch.secret);
    }
    if (!ch.secret) {
      this.logger.error(`[${ch.config.name}] 缺少 Secret，请在「连接管理」中重新填入。`);
      return { ok: false, error: '缺少机器人 Secret' };
    }

    const gwUrl = this.settings.gatewayUrl || DEFAULT_WECOM_GATEWAY;
    if (!ch.gateway) {
      ch.gateway = new WeComGatewayClient({
        channelId: ch.config.id,
        label: ch.config.name,
        botId: ch.config.botId,
        secret: ch.secret,
        gatewayUrl: gwUrl,
        WebSocketImpl: this.WebSocketImpl,
        logger: this.logger,
        onInbound: (kind, body, headers) => this.onGatewayInbound(ch, kind, body, headers),
        onStateChange: (state, detail) => {
          this.#emitStatusChange();
          if (state === GATEWAY_STATE.AUTH_FAILED) {
            this.notifyHost(`[${ch.config.name}] 企业微信认证失败`, detail || '请检查 BotID 与 Secret');
          } else if (state === GATEWAY_STATE.CONFLICT) {
            this.notifyHost(`[${ch.config.name}] 连接被其他设备接管`, detail || '检测到同一 BotID 在另一处登录，已暂停自动重连');
          } else if (state === GATEWAY_STATE.ONLINE) {
            this.#flushRebootNotices(ch).catch(() => {});
            this.pumpQueue(ch).catch(() => {});
            if (ch.config.sessionMode === SESSION_MODES.PERSONAL && ch.config.syncDesktopChat) {
              this.#pollChannelFollowUps(ch).catch(() => {});
            }
          }
        },
      });
    } else {
      ch.gateway.configure({
        label: ch.config.name,
        botId: ch.config.botId,
        secret: ch.secret,
        gatewayUrl: gwUrl,
      });
    }

    ch.gateway.start();
    return { ok: true };
  }

  disconnectChannel(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
    this.#drainChannelCoalescer(ch);
    ch.gateway?.stop();
    ch.gateway = null;
    this.#emitStatusChange();
    return { ok: true };
  }

  async #flushRebootNotices(ch) {
    if (!Array.isArray(ch.rebootInterruptedChats) || ch.rebootInterruptedChats.length === 0) return;
    const targets = [...ch.rebootInterruptedChats];
    ch.rebootInterruptedChats = [];
    for (const target of targets) {
      await this.#pushMarkdownToTarget(ch, target, '⚠️ 插件刚完成重载，上一条执行中的任务已中断，请重新发送。');
    }
  }

  async #pushMarkdownToTarget(ch, chatTarget, text, { taskTag = '', labelPrefix = '', maxChunks = 6 } = {}) {
    if (!ch?.gateway?.isOnline) return { ok: false, error: '企业微信通道未连接' };
    const chatId = bareChatId(chatTarget);
    if (!chatId) return { ok: false, error: '目标会话无效' };
    const chatType = chatKindOf(chatTarget) === 'group' ? 2 : 1;
    const res = await ch.gateway.pushMarkdown(chatId, text, { chatType, labelPrefix, maxChunks });
    if (res.ok) {
      ch.quotes.recordOutbound({ text, chatTarget, taskTag });
      return { ok: true };
    }
    return { ok: false, error: res.error || '发送失败' };
  }

  async #pushCardToTarget(ch, chatTarget, card, summaryText = '', { taskTag = '', meta = null } = {}) {
    if (!ch?.gateway?.isOnline) return { ok: false, error: '企业微信通道未连接' };
    const chatId = bareChatId(chatTarget);
    if (!chatId) return { ok: false, error: '目标会话无效' };
    const cardPayload = clonePlain(card);
    const cTypeName = String(cardPayload?.card_type ?? '').trim().toLowerCase();
    const isInteractiveCard = (
      cTypeName === 'button_interaction'
      || cTypeName === 'vote_interaction'
      || cTypeName === 'multiple_interaction'
      || Array.isArray(cardPayload?.button_list)
      || Boolean(cardPayload?.submit_button)
      || Boolean(cardPayload?.action_menu)
    );
    if (isInteractiveCard && !String(cardPayload.task_id ?? '').trim()) {
      cardPayload.task_id = newFrameReqId('ctask');
    }
    const chatType = chatKindOf(chatTarget) === 'group' ? 2 : 1;
    const res = await ch.gateway.pushCard(chatId, cardPayload, { chatType });
    if (res.ok) {
      const refText = summaryText || cardPayload?.sub_title_text || cardPayload?.main_title?.title || '';
      if (refText) ch.quotes.recordOutbound({ text: refText, chatTarget, taskTag });
      const tid = String(cardPayload?.task_id ?? '').trim();
      if (tid) {
        ch.sentCards.set(tid, {
          card: cardPayload,
          chatTarget,
          taskTag: String(taskTag ?? '').trim(),
          summaryText: refText,
          meta: meta ? clonePlain(meta) : null,
          sentAt: this.now(),
        });
        if (ch.sentCards.size > 120) {
          const oldestKey = ch.sentCards.keys().next().value;
          if (oldestKey) ch.sentCards.delete(oldestKey);
        }
      }
      return { ok: true, taskId: tid };
    }
    return { ok: false, error: res.error || '发送卡片失败' };
  }

  async #pushLocalFileToTarget(ch, chatTarget, rawFilePath, {
    callbackReqId = '',
    taskTag = '',
    allowedRoots = null,
    preferredKind = 'auto',
  } = {}) {
    if (!ch?.gateway?.isOnline) return { ok: false, error: '企业微信通道未连接' };
    const chatId = bareChatId(chatTarget);
    if (!chatId) return { ok: false, error: '目标会话无效' };

    const prepared = await prepareOutboundLocalMedia(rawFilePath, { allowedRoots, preferredKind });
    if (!prepared.ok) {
      this.logger.warn(`[${ch.config.name}] 准备上传文件失败：${scrubSecrets(prepared.error)}`);
      return prepared;
    }

    const uploaded = await ch.gateway.uploadMedia(prepared.buffer, {
      type: prepared.mediaType,
      filename: prepared.filename,
      md5: prepared.md5,
    });
    if (!uploaded.ok) {
      const errMsg = scrubSecrets(uploaded.error || '素材分片上传失败');
      this.logger.warn(`[${ch.config.name}] 上传素材「${prepared.filename}」失败：${errMsg}`);
      return { ok: false, error: errMsg };
    }

    const chatType = chatKindOf(chatTarget) === 'group' ? 2 : 1;
    const effectiveMediaType = uploaded.type || prepared.mediaType;
    const kindLabel = effectiveMediaType === 'image' ? '图片' : (effectiveMediaType === 'video' ? '视频' : '文件');
    let sendRes = null;
    if (callbackReqId) {
      sendRes = await ch.gateway.replyMedia(callbackReqId, effectiveMediaType, uploaded.mediaId);
    }
    if (!sendRes?.ok) {
      sendRes = await ch.gateway.pushMedia(chatId, effectiveMediaType, uploaded.mediaId, { chatType });
    }
    if (!sendRes.ok) {
      const errMsg = scrubSecrets(sendRes.error || '发送媒体消息失败');
      this.logger.warn(`[${ch.config.name}] 推送媒体「${prepared.filename}」失败：${errMsg}`);
      return { ok: false, error: errMsg };
    }

    ch.quotes.recordOutbound({
      text: `[已发送${kindLabel}: ${prepared.filename}]`,
      chatTarget,
      taskTag,
    });
    this.logger.info(`[${ch.config.name}] 已上传并发送${kindLabel}「${prepared.filename}」（${prepared.sizeText} · ${uploaded.chunks} 片）→ ${chatTarget}`);
    return {
      ok: true,
      filename: prepared.filename,
      mediaType: effectiveMediaType,
      mediaId: uploaded.mediaId,
      chunks: uploaded.chunks,
    };
  }

  async #dispatchPairingRequestToOwner(ch, { applicantId = '', applicantName = '', note = '' } = {}) {
    const uid = String(applicantId ?? '').trim();
    const effectiveOwnerId = resolveEffectiveOwnerId(ch?.config);
    if (!uid || !effectiveOwnerId || uid === effectiveOwnerId || !ch?.gateway?.isOnline) {
      return { sent: false, alreadyPending: false };
    }
    const nowTs = this.now();
    const cleanAlias = sanitizeUserAlias(note || applicantName || '');
    const prev = ch.pairingRequests.get(uid);
    if (prev && (nowTs - Number(prev.lastSentAt || 0)) < PAIRING_REQUEST_COOLDOWN_MS) {
      if (cleanAlias) prev.alias = cleanAlias;
      return { sent: false, alreadyPending: true };
    }
    const card = buildOwnerPairingApprovalCard({
      channelName: ch.config.name,
      botName: ch.config.botName,
      applicantId: uid,
      applicantName,
      note,
      nowTs,
    });
    const pushed = await this.#pushCardToTarget(
      ch,
      `single:${effectiveOwnerId}`,
      card,
      `[白名单访问申请] ${cleanAlias ? `${cleanAlias} (${uid})` : uid}`,
      { taskTag: '白名单审批' },
    );
    if (!pushed.ok) {
      this.logger.warn(`[${ch.config.name}] 推送白名单审批卡片至管理员失败：${scrubSecrets(pushed.error || '')}`);
      return { sent: false, alreadyPending: false };
    }
    ch.pairingRequests.set(uid, {
      lastSentAt: nowTs,
      alias: cleanAlias || prev?.alias || '',
      taskId: pushed.taskId || card.task_id,
    });
    if (ch.pairingRequests.size > 100) {
      const oldest = ch.pairingRequests.keys().next().value;
      if (oldest) ch.pairingRequests.delete(oldest);
    }
    this.logger.info(`[${ch.config.name}] 已向创建者推送白名单审批卡片（申请人：${maskToken(uid)}）`);
    return { sent: true, alreadyPending: false };
  }

  // ------------------------------------------------------------------ 入站消息路由

  #createChannelCoalescer(ch) {
    return new InboundCoalescer({
      timers: this.timers,
      getDelays: () => ({
        textMs: this.inboundTextCoalesceMs,
        mediaMs: this.inboundMediaCoalesceMs,
        pairSettleMs: this.inboundPairSettleMs,
      }),
      onFlush: (chatTarget, merged) => this.#deliverCoalescedBatch(ch, chatTarget, merged),
      onCloseStream: async (callbackReqId, content, streamId) => {
        if (!callbackReqId) return;
        if (streamId) {
          const done = await ch.gateway?.replyStream(callbackReqId, content, {
            streamId,
            finish: true,
          }).catch(() => null);
          if (done?.ok) return;
        }
        await ch.gateway?.replyOnce(callbackReqId, content).catch(() => {});
      },
      onError: (err) => {
        this.logger.error(`[${ch.config.name}] 合并入站消息派发异常：${describeError(err)}`);
      },
    });
  }

  async #deliverCoalescedBatch(ch, chatTarget, merged) {
    if (this.stopped || ch?.removed || !merged?.text) return;

    for (const sup of merged.supersededStreams) {
      await ch.gateway?.replyStream(
        sup.callbackReqId,
        '📎 已与相邻消息合并处理，详见下方回复。',
        { streamId: sup.streamId, finish: true },
      ).catch(() => {});
    }

    const { task, ahead } = ch.queue.enqueue({
      text: merged.text,
      chatTarget,
      chatKind: chatKindOf(chatTarget),
      senderId: merged.senderId,
      senderName: merged.senderName,
      msgId: merged.msgId,
      callbackReqId: merged.callbackReqId,
      streamId: merged.streamId,
      quoted: merged.quoted,
      stateless: false,
    });

    if (merged.callbackReqId && (ahead > 0 || !merged.streamId || !merged.primaryReceiptSent)) {
      await ch.gateway?.replyStream(merged.callbackReqId, formatQueueReceipt(ahead), {
        streamId: task.streamId,
        finish: false,
      }).catch(() => {});
    }
    if (merged.coalescedCount > 1) {
      this.logger.info(`[${ch.config.name}] 已合并连续入站消息 ${merged.coalescedCount} 条（${chatTarget}）→ 单轮一并派发`);
    }
    this.#emitStatusChange();
    this.pumpQueue(ch).catch((err) => this.logger.error(`[${ch.config.name}] 队列启动失败：${describeError(err)}`));
  }

  #drainChannelCoalescer(ch) {
    if (!ch?.coalescer || ch.removed) return 0;
    const drained = ch.coalescer.drainSync((chatTarget, merged) => {
      ch.queue.enqueue({
        text: merged.text,
        chatTarget,
        chatKind: chatKindOf(chatTarget),
        senderId: merged.senderId,
        senderName: merged.senderName,
        msgId: merged.msgId,
        callbackReqId: '',
        streamId: '',
        quoted: merged.quoted,
        stateless: false,
      });
    });
    if (drained > 0) {
      this.logger.info(`[${ch.config.name}] 已将 ${drained} 组待合并消息降级转入持久化队列保底`);
    }
    return drained;
  }

  async #cancelChatTasksAndCloseStreams(ch, chatTarget, {
    senderId = '',
    isOwner = false,
    stopHint = '⏹️ 已按指令中止本次生成。',
    cancelPendingHint = '⏹️ 已取消排队任务。',
    excludeTicketId = '',
  } = {}) {
    const bufCancelled = ch?.coalescer
      ? await ch.coalescer.cancelByTarget(chatTarget, {
        senderId,
        isOwner,
        cancelHint: cancelPendingHint,
        excludeTicketId,
      })
      : { cancelledCount: 0, deniedOtherSender: false };
    const cancelled = ch.queue.cancelChatTasks(chatTarget, { senderId, isOwner });
    const extraPending = bufCancelled.cancelledCount > 0
      ? Array.from({ length: bufCancelled.cancelledCount }, (_, idx) => ({
        id: `coalesce_${idx}`,
        chatTarget,
        status: 'pending',
        streamOpen: false,
      }))
      : [];
    const mergedCancelled = {
      running: cancelled.running,
      pending: [...extraPending, ...cancelled.pending],
      deniedOtherSender: Boolean(cancelled.deniedOtherSender || bufCancelled.deniedOtherSender),
    };
    if (mergedCancelled.running.length === 0 && mergedCancelled.pending.length === 0) {
      return { ...mergedCancelled, touchedSessions: false };
    }

    let touchedSessions = false;
    const disarmSlotWatch = (slotKey) => {
      const s = ch.sessions.get(slotKey);
      if (s) {
        s.watchUntil = 0;
        s.pendingDraft = null;
        touchedSessions = true;
      }
    };

    for (const rt of mergedCancelled.running) {
      disarmSlotWatch(rt.stateless ? STATELESS_SLOT : rt.chatTarget);
      if (rt.streamOpen && rt.callbackReqId) {
        rt.streamOpen = false;
        await ch.gateway?.replyStream(rt.callbackReqId, stopHint, {
          streamId: rt.streamId,
          finish: true,
        }).catch(() => {});
      }
    }
    for (const pt of mergedCancelled.pending) {
      if (pt.streamOpen && pt.callbackReqId) {
        pt.streamOpen = false;
        await ch.gateway?.replyStream(pt.callbackReqId, cancelPendingHint, {
          streamId: pt.streamId,
          finish: true,
        }).catch(() => {});
      }
    }

    return { ...mergedCancelled, touchedSessions };
  }

  async #handleEnterChatEvent(ch, body, callbackReqId) {
    const msgId = String(body?.msgid ?? body?.msg_id ?? '').trim();
    if (msgId) {
      if (!ch.dedupe.acceptOnce(msgId)) return;
      this.#scheduleSaveChannelDedupe(ch);
    }
    const senderId = String(body?.from?.userid ?? body?.userid ?? '').trim();
    const chatTarget = extractChatTarget(body) || (senderId ? `single:${senderId}` : '');
    const perm = evaluateSenderPermission(ch.config, senderId);
    if (!perm.allowed) {
      if (senderId) {
        ch.blockedSenders = [senderId, ...ch.blockedSenders.filter((u) => u !== senderId)].slice(0, 6);
        this.#emitStatusChange();
      }
    } else if (chatTarget) {
      this.#recordLastTarget(ch, chatTarget).catch(() => {});
    }
    if (!callbackReqId) return;

    const welcomePayload = buildEnterChatWelcomePayload({
      config: ch.config,
      senderId,
      allowed: perm.allowed,
      permReply: perm.reply,
      canUseOwnerTools: perm.allowed && this.#canUseOwnerTools(ch, chatTarget || 'single', senderId),
    });
    if (welcomePayload.msgtype === 'template_card' && welcomePayload.template_card?.task_id) {
      const tid = welcomePayload.template_card.task_id;
      ch.sentCards.set(tid, {
        card: welcomePayload.template_card,
        chatTarget,
        taskTag: '欢迎卡片',
        summaryText: '',
        sentAt: this.now(),
      });
      if (ch.sentCards.size > 120) {
        const oldestKey = ch.sentCards.keys().next().value;
        if (oldestKey) ch.sentCards.delete(oldestKey);
      }
    }
    const wRes = await ch.gateway?.replyWelcome(callbackReqId, welcomePayload);
    if (!wRes?.ok && welcomePayload.msgtype === 'template_card') {
      const fallbackTxt = welcomePayload.template_card?.sub_title_text || `👋 欢迎使用 ${ch.config.name || 'Orca 助手'}`;
      await ch.gateway?.replyWelcome(callbackReqId, fallbackTxt).catch(() => {});
    }
  }

  async #handleGatewayEvent(ch, body, headers) {
    const callbackReqId = String(headers?.req_id ?? headers?.reqId ?? '').trim();
    const parsed = parseTemplateCardEvent(body);
    if (parsed.eventType === 'enter_chat') {
      await this.#handleEnterChatEvent(ch, body, callbackReqId);
      return;
    }
    if (parsed.eventType !== 'template_card_event') {
      return;
    }

    const cached = parsed.taskId ? ch.sentCards.get(parsed.taskId) : null;
    const chatTarget = extractChatTarget(body) || cached?.chatTarget || '';
    if (!chatTarget) return;

    const ownership = verifyGroupTargetBot({ chatTarget, body, expectedBotId: ch.config.botId });
    if (ownership === 'mismatch') return;

    const msgId = String(body?.msgid ?? body?.msg_id ?? '').trim();
    if (!ch.dedupe.acceptOnce(msgId)) return;
    this.#scheduleSaveChannelDedupe(ch);

    const senderId = String(body?.from?.userid ?? body?.userid ?? '').trim();
    const perm = evaluateSenderPermission(ch.config, senderId);

    // 未授权成员在 enter_chat 欢迎卡上点击「🙋 申请访问权限」：向已点亮 👑 的管理员私聊推送一键审批卡
    if (parsed.eventKey === BUILTIN_CARD_KEYS.PAIR_APPLY) {
      if (perm.allowed) {
        if (callbackReqId) {
          const alreadyOkCard = buildApplicantRequestUpdatedCard(cached?.card, { alreadyPending: false, taskId: parsed.taskId });
          alreadyOkCard.sub_title_text = '✅ 你已在当前机器人的白名单内，直接发送消息即可对话。';
          alreadyOkCard.button_list = [{ text: '✓ 已获得访问权限', style: 1, key: BUILTIN_CARD_KEYS.PAIR_APPLY }];
          await ch.gateway?.updateTemplateCard(callbackReqId, alreadyOkCard).catch(() => {});
        }
        return;
      }
      if (senderId) {
        ch.blockedSenders = [senderId, ...ch.blockedSenders.filter((u) => u !== senderId)].slice(0, 6);
        this.#emitStatusChange();
      }
      const pairRes = await this.#dispatchPairingRequestToOwner(ch, {
        applicantId: senderId,
        applicantName: body?.from?.name ?? body?.from?.alias ?? '',
      });
      if (callbackReqId) {
        const updatedReqCard = buildApplicantRequestUpdatedCard(cached?.card, {
          alreadyPending: Boolean(pairRes.alreadyPending),
          taskId: parsed.taskId,
        });
        await ch.gateway?.updateTemplateCard(callbackReqId, updatedReqCard).catch(() => {});
      }
      return;
    }

    if (!perm.allowed) {
      if (senderId) {
        ch.blockedSenders = [senderId, ...ch.blockedSenders.filter((u) => u !== senderId)].slice(0, 6);
        this.#emitStatusChange();
      }
      this.logger.info(`[${ch.config.name}] 已拦截未授权成员的卡片按钮点击 ${maskToken(senderId)}`);
      return;
    }

    this.#recordLastTarget(ch, chatTarget).catch(() => {});

    // 管理员手机端点击白名单审批卡片（严格校验单聊 + senderId === effectiveOwnerId）
    const adminDecision = parseBuiltinPairingAdminKey(parsed.eventKey);
    if (adminDecision) {
      const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
      if (chatKindOf(chatTarget) !== 'single' || !effectiveOwnerId || senderId !== effectiveOwnerId) {
        this.logger.warn(`[${ch.config.name}] 拒绝非创建者执行白名单审批按钮 (${maskToken(senderId)})`);
        return;
      }
      const applicantId = adminDecision.applicantId;
      if (!applicantId || applicantId === 'done') return;
      const pendingRec = ch.pairingRequests.get(applicantId);
      const alias = sanitizeUserAlias(pendingRec?.alias || '');
      ch.pairingRequests.delete(applicantId);

      const approved = adminDecision.decision === 'approve';
      if (approved) {
        await this.allowChannelUser(ch.config.id, applicantId);
        if (alias && !ch.config.userAliases?.[applicantId]) {
          await this.setChannelUserAlias(ch.config.id, applicantId, alias);
        }
      }
      if (callbackReqId) {
        const resolvedCard = buildResolvedOwnerPairingCard(cached?.card, {
          approved,
          applicantId,
          alias,
          nowTs: this.now(),
          taskId: parsed.taskId,
        });
        const upRes = await ch.gateway?.updateTemplateCard(callbackReqId, resolvedCard);
        if (upRes?.ok && parsed.taskId && cached) cached.card = resolvedCard;
      }
      if (approved) {
        await this.#pushMarkdownToTarget(
          ch,
          `single:${applicantId}`,
          `🎉 你的访问申请已获批准！现在可以直接向 **${ch.config.name}** 发送文字、图片、视频或文档开始对话（发送 \`/help\` 查看指令速查）。`,
          { taskTag: '白名单已批准' },
        ).catch(() => {});
      }
      return;
    }

    // 内置欢迎卡片快捷按钮（指令帮助 / 开启新对话 / 运行状态）
    if (
      parsed.eventKey === BUILTIN_CARD_KEYS.HELP
      || parsed.eventKey === BUILTIN_CARD_KEYS.NEW
      || parsed.eventKey === BUILTIN_CARD_KEYS.PS
    ) {
      await ch.coalescer.flushTarget(chatTarget);
      if (callbackReqId) {
        const { card: ackCard } = buildClickedTemplateCardUpdate(cached?.card, { ...parsed, aheadCount: 0 });
        const upRes = await ch.gateway?.updateTemplateCard(callbackReqId, ackCard);
        if (upRes?.ok && parsed.taskId && cached) cached.card = ackCard;
      }
      if (parsed.eventKey === BUILTIN_CARD_KEYS.HELP) {
        const helpMd = buildHelpMarkdown({
          sessionMode: ch.config.sessionMode,
          canUseOwnerTools: this.#canUseOwnerTools(ch, chatTarget, senderId),
          environment: ch.config.environment || '',
          environmentName: ch.config.environmentName || '',
        });
        await this.#pushMarkdownToTarget(ch, chatTarget, helpMd).catch(() => {});
        return;
      }
      if (parsed.eventKey === BUILTIN_CARD_KEYS.NEW) {
        if (ch.config.sessionMode === SESSION_MODES.STATELESS) {
          await this.#pushMarkdownToTarget(ch, chatTarget, '🧹 当前机器人已设为「单次问答」模式，每条消息都会自动清空上下文独立执行。').catch(() => {});
          return;
        }
        const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
        const isOwner = Boolean(effectiveOwnerId && senderId && senderId === effectiveOwnerId);
        await this.#cancelChatTasksAndCloseStreams(ch, chatTarget, {
          senderId,
          isOwner,
          stopHint: '🧹 会话已重置，本次生成已中止。',
          cancelPendingHint: '🧹 会话已重置，排队任务已取消。',
        });
        this.#bumpSlotEpoch(ch, chatTarget);
        ch.sessions.set(chatTarget, {
          sessionId: '',
          resetNext: true,
          watchUntil: 0,
          replyTarget: chatTarget,
          watermarkSigs: [],
          pendingDraft: null,
          idlePolls: 0,
          nextPollAt: 0,
          updatedAt: new Date(this.now()).toISOString(),
        });
        await this.#saveChannelSessions(ch);
        this.#emitStatusChange();
        this.pumpQueue(ch).catch(() => {});
        await this.#pushMarkdownToTarget(ch, chatTarget, '🧹 已为你重置会话，下一条消息将在 Orca Bot 中开启全新的独立对话。').catch(() => {});
        return;
      }
      if (parsed.eventKey === BUILTIN_CARD_KEYS.PS) {
        if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
          await this.#pushMarkdownToTarget(ch, chatTarget, '🔒 `/ps` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。').catch(() => {});
          return;
        }
        const queueOverview = {
          running: [...this.channels.values()].reduce((n, c) => n + c.queue.activeCount, 0),
          pending: [...this.channels.values()].reduce((n, c) => n + c.queue.pendingCount + c.coalescer.pendingCount, 0),
        };
        const ps = await inspectWorktreesMarkdown({
          queueOverview,
          knownSecrets: [...this.#secrets.values()],
          environment: ch.config.environment || '',
          environmentName: ch.config.environmentName || '',
          ...this.#cliOptForChannel(ch),
        });
        await this.#pushMarkdownToTarget(ch, chatTarget, ps.markdown).catch(() => {});
        return;
      }
    }

    // Phase 2：手机端会话切换卡片 (__wecom_chats:*) 与定时任务控制卡片 (__wecom_cron:*)
    if (
      parsed.eventKey === CONTROL_CARD_KEYS.CHATS_SWITCH
      || parsed.eventKey === CONTROL_CARD_KEYS.CHATS_NEW
      || parsed.eventKey === CONTROL_CARD_KEYS.CRON_RUN
      || parsed.eventKey === CONTROL_CARD_KEYS.CRON_TOGGLE
      || parsed.eventKey === CONTROL_CARD_KEYS.CRON_RUNS
    ) {
      await ch.coalescer.flushTarget(chatTarget);
      if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
        await this.#pushMarkdownToTarget(
          ch,
          chatTarget,
          '🔒 会话切换与定时自动化管控仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。',
        ).catch(() => {});
        return;
      }
      const resolvePickedOption = (qKey) => (
        parsed.selectedItems.find((s) => s.questionKey === qKey)?.optionIds?.[0]
        || parsed.selectedItems[0]?.optionIds?.[0]
        || String(cached?.card?.button_selection?.selected_id ?? '').trim()
      );

      let out;
      const isChatsCard = parsed.eventKey === CONTROL_CARD_KEYS.CHATS_NEW
        || parsed.eventKey === CONTROL_CARD_KEYS.CHATS_SWITCH;
      if (parsed.eventKey === CONTROL_CARD_KEYS.CHATS_NEW) {
        out = await this.#executeChatsCommand(ch, chatTarget, senderId, 'new');
      } else if (parsed.eventKey === CONTROL_CARD_KEYS.CHATS_SWITCH) {
        const pickedSid = resolvePickedOption(CONTROL_CARD_KEYS.CHATS_QUESTION_KEY);
        out = await this.#executeChatsCommand(ch, chatTarget, senderId, pickedSid ? `switch ${pickedSid}` : 'list');
      } else if (parsed.eventKey === CONTROL_CARD_KEYS.CRON_RUN) {
        const pickedAutoId = resolvePickedOption(CONTROL_CARD_KEYS.CRON_QUESTION_KEY);
        out = await this.#executeCronCommand(ch, chatTarget, senderId, pickedAutoId ? `run ${pickedAutoId}` : 'list');
      } else if (parsed.eventKey === CONTROL_CARD_KEYS.CRON_TOGGLE) {
        const pickedAutoId = resolvePickedOption(CONTROL_CARD_KEYS.CRON_QUESTION_KEY);
        out = await this.#executeCronCommand(ch, chatTarget, senderId, pickedAutoId ? `toggle ${pickedAutoId}` : 'list');
      } else {
        const pickedAutoId = resolvePickedOption(CONTROL_CARD_KEYS.CRON_QUESTION_KEY);
        out = await this.#executeCronCommand(ch, chatTarget, senderId, pickedAutoId ? `runs ${pickedAutoId}` : 'runs');
      }

      if (callbackReqId) {
        const { card: ackCard } = buildConsoleCardAckUpdate(cached?.card, {
          ...parsed,
          succeeded: out?.ok !== false,
        });
        if (ackCard) {
          const upRes = await ch.gateway?.updateTemplateCard(callbackReqId, ackCard);
          if (upRes?.ok && parsed.taskId && cached) cached.card = ackCard;
        }
      }
      if (out?.markdown) {
        await this.#pushMarkdownToTarget(ch, chatTarget, out.markdown).catch(() => {});
      }
      if (out?.card) {
        await this.#pushCardToTarget(ch, chatTarget, out.card, '', {
          taskTag: isChatsCard ? '会话切换' : '定时自动化',
        }).catch(() => {});
      }
      return;
    }

    // Phase 3a：手机端编排决策门禁审批卡片 (__wecom_gate:submit|approve|reject:<gateId|done>)
    const gateDecision = parseGateCardEventKey(parsed.eventKey);
    if (gateDecision) {
      if (gateDecision.done || gateDecision.gateId === 'done') {
        if (callbackReqId && this.#canUseOwnerTools(ch, chatTarget, senderId)) {
          const doneCard = cached?.card || buildResolvedDecisionGateCard(null, {
            alreadyResolved: true,
            nowTs: this.now(),
            taskId: parsed.taskId,
          });
          await ch.gateway?.updateTemplateCard(callbackReqId, doneCard).catch(() => {});
        }
        return;
      }

      await ch.coalescer.flushTarget(chatTarget);
      if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
        this.logger.warn(`[${ch.config.name}] 拒绝非创建者操作编排决策门禁卡片 (${maskToken(senderId)})`);
        await this.#pushMarkdownToTarget(
          ch,
          chatTarget,
          '🔒 编排决策门禁仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。',
        ).catch(() => {});
        return;
      }

      let resolution = 'Approved';
      let expandedFromCache = false;
      if (gateDecision.mode === 'reject') {
        resolution = 'Rejected';
      } else if (gateDecision.mode === 'submit') {
        const pickedOptId = parsed.selectedItems.find(
          (s) => s.questionKey === ORCHESTRATION_CARD_KEYS.GATE_QUESTION_KEY,
        )?.optionIds?.[0]
          || parsed.selectedItems[0]?.optionIds?.[0]
          || String(cached?.card?.button_selection?.selected_id ?? '').trim();
        const optMatch = /^opt_(\d+)$/i.exec(pickedOptId);
        const cachedOpts = Array.isArray(cached?.meta?.options) ? cached.meta.options : [];
        if (optMatch && Number(optMatch[1]) < cachedOpts.length) {
          resolution = cachedOpts[Number(optMatch[1])];
          expandedFromCache = true;
        } else {
          resolution = pickedOptId;
        }
      }

      const targetGate = String(
        cached?.meta?.gateId
        || (gateDecision.gateDigest ? `digest:${gateDecision.gateDigest}` : gateDecision.gateId)
        || '',
      ).trim();
      const cliOpt = this.#cliOptForChannel(ch);
      const scopeOpts = await this.#resolveChannelOrchestrationScopeOpts(ch);
      const res = await resolveOrcaDecisionGate({
        target: targetGate,
        resolution,
        fromHandleHint: String(cached?.meta?.fromHandle || ''),
        runIdHint: String(cached?.meta?.runId || ''),
        ...scopeOpts,
        requireOptionExpansion: gateDecision.mode === 'submit' && !expandedFromCache,
        knownSecrets: [...this.#secrets.values()],
        ...cliOpt,
      });

      if (res.ok) {
        const resolvedGateId = String(res.gateId || cached?.meta?.gateId || gateDecision.gateId || '').trim();
        if (resolvedGateId) {
          this.#markGateNotifiedForOwner(senderId, resolvedGateId, ch.config.botName, ch.config.environment);
        }
        if (callbackReqId) {
          const resolvedCard = buildResolvedDecisionGateCard(cached?.card, {
            gateId: resolvedGateId,
            resolution: res.resolution,
            alreadyResolved: Boolean(res.alreadyResolved),
            nowTs: this.now(),
            taskId: parsed.taskId,
          });
          const upRes = await ch.gateway?.updateTemplateCard(callbackReqId, resolvedCard);
          if (upRes?.ok && parsed.taskId && cached) cached.card = resolvedCard;
        }
      }
      if (res.markdown) {
        await this.#pushMarkdownToTarget(ch, chatTarget, res.markdown, {
          taskTag: '决策门禁已裁决',
        }).catch(() => {});
      }
      return;
    }

    // Phase 3b：手机端子 Worker 快捷控制卡片 (__wecom_worker:read|show|stop|release)
    if (
      parsed.eventKey === ORCHESTRATION_CARD_KEYS.WORKER_READ
      || parsed.eventKey === ORCHESTRATION_CARD_KEYS.WORKER_SHOW
      || parsed.eventKey === ORCHESTRATION_CARD_KEYS.WORKER_STOP
      || parsed.eventKey === ORCHESTRATION_CARD_KEYS.WORKER_RELEASE
    ) {
      await ch.coalescer.flushTarget(chatTarget);
      if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
        await this.#pushMarkdownToTarget(
          ch,
          chatTarget,
          '🔒 子 Worker 编排管控仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。',
        ).catch(() => {});
        return;
      }
      const pickedDispatchId = parsed.selectedItems.find(
        (s) => s.questionKey === ORCHESTRATION_CARD_KEYS.WORKER_QUESTION_KEY,
      )?.optionIds?.[0]
        || parsed.selectedItems[0]?.optionIds?.[0]
        || String(cached?.card?.button_selection?.selected_id ?? '').trim();

      let verb = 'list';
      if (pickedDispatchId) {
        if (parsed.eventKey === ORCHESTRATION_CARD_KEYS.WORKER_READ) verb = `read ${pickedDispatchId}`;
        else if (parsed.eventKey === ORCHESTRATION_CARD_KEYS.WORKER_SHOW) verb = `show ${pickedDispatchId}`;
        else if (parsed.eventKey === ORCHESTRATION_CARD_KEYS.WORKER_STOP) verb = `stop ${pickedDispatchId}`;
        else verb = `release ${pickedDispatchId}`;
      }
      const out = await this.#executeWorkersCommand(ch, chatTarget, senderId, verb);
      if (callbackReqId) {
        const { card: ackCard } = buildConsoleCardAckUpdate(cached?.card, {
          ...parsed,
          succeeded: out?.ok !== false,
        });
        if (ackCard) {
          const upRes = await ch.gateway?.updateTemplateCard(callbackReqId, ackCard);
          if (upRes?.ok && parsed.taskId && cached) cached.card = ackCard;
        }
      }
      if (out?.markdown) {
        await this.#pushMarkdownToTarget(ch, chatTarget, out.markdown).catch(() => {});
      }
      if (out?.card) {
        await this.#pushCardToTarget(ch, chatTarget, out.card, '', {
          taskTag: '子 Worker 管控',
        }).catch(() => {});
      }
      return;
    }

    // 兜底防线：所有内置 __wecom_* 命名空间事件键（含已完成态或残缺键）严禁回落至通用卡片回调排入模型任务队列
    if (String(parsed.eventKey ?? '').trim().startsWith('__wecom_')) {
      this.logger.info(`[${ch.config.name}] 已静默忽略内置卡片回调（${parsed.eventKey}）`);
      return;
    }

    await ch.coalescer.flushTarget(chatTarget);
    const aheadEstimate = ch.queue.tasks.length;
    const { card: updatedCard, cardTitle, clickedLabel, optionLabels } = buildClickedTemplateCardUpdate(
      cached?.card,
      { ...parsed, aheadCount: aheadEstimate },
    );
    if (callbackReqId) {
      const upRes = await ch.gateway?.updateTemplateCard(callbackReqId, updatedCard);
      if (!upRes?.ok) {
        this.logger.warn(`[${ch.config.name}] 原位更新模板卡片状态未成功：${scrubSecrets(upRes?.error || '')}`);
      } else if (parsed.taskId && cached) {
        cached.card = updatedCard;
      }
    }

    const promptText = buildCardCallbackPrompt({
      cardTitle,
      taskTag: cached?.taskTag || '',
      clickedLabel,
      eventKey: parsed.eventKey,
      taskId: parsed.taskId,
      optionLabels,
      selectedItems: parsed.selectedItems,
    });

    const senderName = this.#resolveDisplaySenderName(ch, senderId, body?.from);
    const { ahead } = ch.queue.enqueue({
      text: promptText,
      chatTarget,
      chatKind: chatKindOf(chatTarget),
      senderId,
      senderName,
      msgId,
      callbackReqId: '',
      quoted: cached?.summaryText
        ? { text: cached.summaryText, taskTag: cached.taskTag || '' }
        : null,
      stateless: false,
    });
    if (ahead > 0) {
      await this.#pushMarkdownToTarget(
        ch,
        chatTarget,
        `⏳ 已受理卡片操作「${clickedLabel || parsed.eventKey || '提交'}」，当前排队等待中（前面还有 ${ahead} 条）…`,
      ).catch(() => {});
    }
    this.logger.info(`[${ch.config.name}] 收到卡片按钮回调「${clickedLabel || parsed.eventKey}」（${chatTarget}）→ 已更新卡片并排入会话队列`);
    this.#emitStatusChange();
    this.pumpQueue(ch).catch((err) => this.logger.error(`[${ch.config.name}] 卡片回调调度失败：${describeError(err)}`));
  }

  async onGatewayInbound(ch, kind, body, headers) {
    const callbackReqId = String(headers?.req_id ?? headers?.reqId ?? '').trim();

    if (kind === 'event') {
      await this.#handleGatewayEvent(ch, body, headers);
      return;
    }

    const chatTarget = extractChatTarget(body);
    if (!chatTarget) return;

    const ownership = verifyGroupTargetBot({ chatTarget, body, expectedBotId: ch.config.botId });
    if (ownership === 'mismatch') return;

    const msgId = String(body?.msgid ?? body?.msg_id ?? '').trim();
    if (!ch.dedupe.acceptOnce(msgId)) return;
    this.#scheduleSaveChannelDedupe(ch);

    const senderId = String(body?.from?.userid ?? body?.userid ?? '').trim();
    const perm = evaluateSenderPermission(ch.config, senderId);
    if (!perm.allowed) {
      if (senderId) {
        ch.blockedSenders = [senderId, ...ch.blockedSenders.filter((u) => u !== senderId)].slice(0, 6);
        this.#emitStatusChange();
      }
      this.logger.info(`[${ch.config.name}] 已拦截未授权企微用户 ${maskToken(senderId)}`);
      let replyText = perm.reply;
      if (chatKindOf(chatTarget) === 'single' && senderId && resolveEffectiveOwnerId(ch.config)) {
        const msgTypeRaw = String(body?.msgtype ?? body?.msg_type ?? '').trim().toLowerCase();
        const rawTxt = msgTypeRaw === 'text'
          ? String(body?.text?.content ?? body?.content ?? '').trim()
          : '';
        const slashReq = rawTxt ? parseInboundSlash(rawTxt) : null;
        const note = slashReq?.kind === 'apply' ? slashReq.note : '';
        const pairRes = await this.#dispatchPairingRequestToOwner(ch, {
          applicantId: senderId,
          applicantName: body?.from?.name ?? body?.from?.alias ?? '',
          note,
        });
        if (pairRes.sent) {
          replyText = `${perm.reply}\n\n📨 已自动向机器人管理员推送白名单审批卡片，批准后将通知你直接开始对话（也可发送 \`/apply 你的姓名\` 补充备注）。`;
        } else if (pairRes.alreadyPending) {
          replyText = `${perm.reply}\n\n⏳ 访问申请已提交给机器人管理员，请稍候审批。`;
        }
      }
      await ch.gateway?.replyOnce(callbackReqId, replyText);
      return;
    }

    this.#recordLastTarget(ch, chatTarget).catch(() => {});

    const msgType = String(body?.msgtype ?? body?.msg_type ?? 'unknown').trim().toLowerCase();
    const instantText = msgType === 'text'
      ? (typeof body?.text?.content === 'string' ? body.text.content : (typeof body?.content === 'string' ? body.content : ''))
      : '';
    const instantSlash = msgType === 'text' ? parseInboundSlash(instantText) : null;

    if (instantSlash?.kind === 'apply') {
      await ch.gateway?.replyOnce(callbackReqId, '✅ 你已在当前机器人的访问白名单中，可直接发送消息对话。');
      return;
    }

    if (instantSlash?.kind === 'help') {
      await ch.gateway?.replyOnce(callbackReqId, buildHelpMarkdown({
        sessionMode: ch.config.sessionMode,
        canUseOwnerTools: this.#canUseOwnerTools(ch, chatTarget, senderId),
        environment: ch.config.environment || '',
        environmentName: ch.config.environmentName || '',
      }));
      return;
    }

    if (instantSlash?.kind === 'stop') {
      const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
      const isOwner = Boolean(effectiveOwnerId && senderId && senderId === effectiveOwnerId);
      const cancelled = await this.#cancelChatTasksAndCloseStreams(ch, chatTarget, { senderId, isOwner });
      if (cancelled.running.length === 0 && cancelled.pending.length === 0) {
        const msg = cancelled.deniedOtherSender
          ? '🔒 当前群聊正在执行其他成员发起的任务，仅任务发起人或创建者本人可发送 `/stop` 中止。'
          : 'ℹ️ 当前会话没有正在执行或排队的任务。';
        await ch.gateway?.replyOnce(callbackReqId, msg);
        return;
      }
      if (cancelled.touchedSessions) {
        await this.#saveChannelSessions(ch);
      }
      const parts = [];
      if (cancelled.running.length > 0) parts.push(`${cancelled.running.length} 个执行中任务`);
      if (cancelled.pending.length > 0) parts.push(`${cancelled.pending.length} 条排队消息`);
      const summary = `⏹️ 已中止当前会话的 ${parts.join('，')}。`;
      this.logger.info(`[${ch.config.name}] 用户触发 /stop（${chatTarget}）：${parts.join('，')}`);
      this.#emitStatusChange();
      this.pumpQueue(ch).catch(() => {});
      await ch.gateway?.replyOnce(callbackReqId, summary);
      return;
    }

    let resetPreDeniedOtherSender = false;
    if (instantSlash?.kind === 'reset' && ch.config.sessionMode !== SESSION_MODES.STATELESS) {
      const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
      const isOwner = Boolean(effectiveOwnerId && senderId && senderId === effectiveOwnerId);
      const preCancel = await ch.coalescer.cancelByTarget(chatTarget, {
        senderId,
        isOwner,
        cancelHint: '🧹 会话已重置，排队任务已取消。',
      });
      resetPreDeniedOtherSender = Boolean(preCancel.deniedOtherSender);
      if (
        resetPreDeniedOtherSender
        && preCancel.cancelledCount === 0
        && !ch.queue.tasks.some((t) => t.chatTarget === chatTarget && (!t.senderId || t.senderId === senderId))
        && ch.coalescer.hasBufferedOrInFlight(chatTarget)
      ) {
        await ch.gateway?.replyOnce(
          callbackReqId,
          '🔒 当前群聊正在执行其他成员发起的任务，仅任务发起人或创建者本人可发送 `/new` 重置会话。',
        );
        return;
      }
    }

    // [P1-3 & 转发图文保序合并] 若当前消息需要下载附件，或同会话前一条消息正在锁内处理，
    // 立即异步发出首帧流式回执保活企微 ~5s 回调窗口，但严禁在进入 #withInboundLock 前 await 网络 ACK，
    // 确保先到的转发图片同步占位入站锁，绝不被紧随其后零下载开销的留言文本超车。
    const quoteType = String((body?.quote || body?.quoted_msg || body?.msg_quote)?.msgtype ?? '').trim().toLowerCase();
    const needsMediaDownload = msgType === 'image' || msgType === 'file' || msgType === 'video' || msgType === 'mixed'
      || quoteType === 'image' || quoteType === 'file' || quoteType === 'video' || quoteType === 'mixed';
    const lockContended = ch.inboundLocks.has(chatTarget) || ch.coalescer.inFlightCount(chatTarget) > 0;

    let preStreamPromise = null;
    if (callbackReqId && (needsMediaDownload || lockContended)) {
      const candidateStreamId = newFrameReqId('st_in');
      const holdHint = needsMediaDownload
        ? '📥 已收到附件，正在下载解密…'
        : '⏳ 已收到，正在等待前一条消息处理…';
      preStreamPromise = Promise.resolve(
        ch.gateway?.replyStream(callbackReqId, holdHint, {
          streamId: candidateStreamId,
          finish: false,
        }),
      ).then((ack) => (ack?.ok ? candidateStreamId : ''), () => '');
    }
    const ticket = ch.coalescer.beginInFlight({
      chatTarget,
      senderId,
      callbackReqId,
      preStreamPromise,
    });

    return this.#withInboundLock(ch, chatTarget, async () => {
      try {
        if (ticket.cancelled || this.stopped || ch.removed) return;
        const preStreamId = ticket.preStreamPromise ? await ticket.preStreamPromise : '';
        if (ticket.cancelled || this.stopped || ch.removed) return;
        const replyFast = async (content) => {
          if (!callbackReqId) return;
          ticket.streamClosed = true;
          if (preStreamId) {
            const done = await ch.gateway?.replyStream(callbackReqId, content, {
              streamId: preStreamId,
              finish: true,
            });
            if (done?.ok) return;
          }
          await ch.gateway?.replyOnce(callbackReqId, content);
        };

        const stageOpts = {
          channelId: ch.config.id,
          chatTarget,
          inboxRoot: this.mediaInboxRoot,
          fetchImpl: this.mediaFetch,
          allowHttp: /^ws:\/\//i.test(this.settings.gatewayUrl || ''),
          allowPrivateNetwork: this.#isCustomPrivateGateway(),
          isRemote: isRemoteEnvironment(ch.config.environment),
          signal: ticket.signal,
          now: this.now,
        };
        const inbound = await resolveInboundMessageContent(body, stageOpts);
        if (inbound.aborted || ticket.cancelled || this.stopped || ch.removed) {
          return;
        }
        if (!inbound.supported) {
          await replyFast(UNSUPPORTED_MSG_HINT);
          return;
        }
        if (!inbound.ok) {
          await replyFast(`⚠️ ${scrubSecrets(inbound.userError || '解析消息失败')}`);
          return;
        }

        const rawText = String(inbound.promptText ?? '');
        if (!rawText.trim()) {
          await replyFast('消息内容为空，请直接输入你的问题。');
          return;
        }
        if (inbound.attachments?.length > 0) {
          this.logger.info(`[${ch.config.name}] 已解密落盘 ${inbound.attachments.length} 个企微附件（${inbound.attachments.map((a) => a.filename).join('、')}）`);
        }

        const slash = instantSlash;
        if (slash?.kind === 'reset') {
          if (ch.config.sessionMode === SESSION_MODES.STATELESS) {
            await replyFast('🧹 当前机器人已设为「单次问答」模式，每条消息都会自动清空上下文独立执行。');
            return;
          }
          const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
          const isOwner = Boolean(effectiveOwnerId && senderId && senderId === effectiveOwnerId);
          const cancelled = await this.#cancelChatTasksAndCloseStreams(ch, chatTarget, {
            senderId,
            isOwner,
            stopHint: '🧹 会话已重置，本次生成已中止。',
            cancelPendingHint: '🧹 会话已重置，排队任务已取消。',
            excludeTicketId: ticket.id,
          });
          if (
            (cancelled.deniedOtherSender || resetPreDeniedOtherSender)
            && cancelled.running.length === 0
            && (
              ch.queue.tasks.some((t) => t.chatTarget === chatTarget && t.status === 'running')
              || ch.coalescer.hasBufferedOrInFlight(chatTarget)
            )
          ) {
            await replyFast('🔒 当前群聊正在执行其他成员发起的任务，仅任务发起人或创建者本人可发送 `/new` 重置会话。');
            return;
          }

          this.#bumpSlotEpoch(ch, chatTarget);
          ch.sessions.set(chatTarget, {
            sessionId: '',
            resetNext: true,
            watchUntil: 0,
            replyTarget: chatTarget,
            watermarkSigs: [],
            pendingDraft: null,
            idlePolls: 0,
            nextPollAt: 0,
            updatedAt: new Date(this.now()).toISOString(),
          });
          await this.#saveChannelSessions(ch);
          this.#emitStatusChange();
          this.pumpQueue(ch).catch(() => {});
          await replyFast('🧹 已为你重置会话，下一条消息将在 Orca Bot 中开启全新的独立对话。');
          return;
        }

        if (
          slash?.kind === 'chats'
          || slash?.kind === 'cron'
          || slash?.kind === 'gates'
          || slash?.kind === 'workers'
        ) {
          await ch.coalescer.flushTarget(chatTarget);
          if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
            const cmdName = `/${slash.kind}`;
            const extra = slash.kind === 'chats' ? '；如需重置当前对话请发送 `/new`' : '';
            await replyFast(`🔒 \`${cmdName}\` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放${extra}。`);
            return;
          }
          const streamId = preStreamId || `${slash.kind}_${callbackReqId}`;
          if (callbackReqId) {
            ticket.streamClosed = true;
            const hostLabel = this.#formatChannelOrcaHostLabel(ch);
            const waitHintMap = {
              chats: `⏳ 正在同步${hostLabel}会话标签页…`,
              cron: '⏳ 正在执行 Orca 定时自动化操作…',
              gates: '⏳ 正在查询 Orca 编排决策门禁…',
              workers: '⏳ 正在读取 Orca 编排子 Worker 状态…',
            };
            await ch.gateway?.replyStream(callbackReqId, waitHintMap[slash.kind], { streamId, finish: false });
          }

          let res;
          if (slash.kind === 'chats') {
            res = await this.#executeChatsCommand(ch, chatTarget, senderId, slash.arg, { excludeTicketId: ticket.id });
          } else if (slash.kind === 'cron') {
            res = await this.#executeCronCommand(ch, chatTarget, senderId, slash.arg);
          } else if (slash.kind === 'gates') {
            res = await this.#executeGatesCommand(ch, chatTarget, senderId, slash.arg);
          } else {
            res = await this.#executeWorkersCommand(ch, chatTarget, senderId, slash.arg);
          }

          const done = callbackReqId
            ? await ch.gateway?.replyStream(callbackReqId, res.markdown, { streamId, finish: true })
            : null;
          if (!done?.ok) {
            await this.#pushMarkdownToTarget(ch, chatTarget, res.markdown);
          }
          if (res.card) {
            const tagMap = { chats: '会话切换', cron: '定时自动化', workers: '子 Worker 管控' };
            await this.#pushCardToTarget(ch, chatTarget, res.card, '', {
              taskTag: tagMap[slash.kind] || '',
            }).catch(() => {});
          }
          if (Array.isArray(res.cards) && res.cards.length > 0) {
            for (const item of res.cards) {
              const sent = await this.#pushCardToTarget(
                ch,
                chatTarget,
                item.card,
                `[待决门禁 ${item.gateMeta?.gateId || ''}] ${item.gateMeta?.question || ''}`,
                { taskTag: '编排决策门禁', meta: item.gateMeta },
              ).catch(() => null);
              if (sent?.ok && item.gateMeta?.gateId) {
                this.#markGateNotifiedForOwner(senderId, item.gateMeta.gateId, ch.config.botName, ch.config.environment);
              }
            }
          }
          return;
        }

        if (slash?.kind === 'ps') {
          await ch.coalescer.flushTarget(chatTarget);
          if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
            await replyFast('🔒 `/ps` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。');
            return;
          }
          const streamId = preStreamId || `ps_${callbackReqId}`;
          if (callbackReqId) {
            ticket.streamClosed = true;
            const hostLabel = this.#formatChannelOrcaHostLabel(ch);
            await ch.gateway?.replyStream(callbackReqId, `⏳ 正在读取${hostLabel} Worktree 状态…`, { streamId, finish: false });
          }
          const queueOverview = {
            running: [...this.channels.values()].reduce((n, c) => n + c.queue.activeCount, 0),
            pending: [...this.channels.values()].reduce((n, c) => n + c.queue.pendingCount + c.coalescer.pendingCount, 0),
          };
          const ps = await inspectWorktreesMarkdown({
            queueOverview,
            knownSecrets: [...this.#secrets.values()],
            environment: ch.config.environment || '',
            environmentName: ch.config.environmentName || '',
            ...this.#cliOptForChannel(ch),
          });
          const done = callbackReqId
            ? await ch.gateway?.replyStream(callbackReqId, ps.markdown, { streamId, finish: true })
            : null;
          if (!done?.ok) {
            await this.#pushMarkdownToTarget(ch, chatTarget, ps.markdown);
          }
          return;
        }

        if (slash?.kind === 'send') {
          await ch.coalescer.flushTarget(chatTarget);
          if (!this.#canUseOwnerTools(ch, chatTarget, senderId)) {
            await replyFast('🔒 `/send` 仅在「个人分身」模式下对已点亮 👑 的创建者本人私聊开放。');
            return;
          }
          if (!slash.filePath) {
            await replyFast('用法：`/send <本机文件绝对路径>`（将本机图片或文件分片上传并发送到当前企微私聊）');
            return;
          }
          const sId = preStreamId || `send_${callbackReqId}`;
          if (callbackReqId) {
            ticket.streamClosed = true;
            await ch.gateway?.replyStream(callbackReqId, '📤 正在读取并分片上传本机文件…', { streamId: sId, finish: false });
          }
          const sent = await this.#pushLocalFileToTarget(ch, chatTarget, slash.filePath);
          const sentKindLabel = sent.mediaType === 'image' ? '图片' : (sent.mediaType === 'video' ? '视频' : '文件');
          const summary = sent.ok
            ? `✅ 已回传${sentKindLabel}：\`${sent.filename}\`（共 ${sent.chunks} 片）`
            : `❌ 上传失败：${scrubSecrets(sent.error || '未知错误')}`;
          if (callbackReqId) {
            const done = await ch.gateway?.replyStream(callbackReqId, summary, { streamId: sId, finish: true });
            if (!done?.ok) await this.#pushMarkdownToTarget(ch, chatTarget, summary);
          } else {
            await this.#pushMarkdownToTarget(ch, chatTarget, summary);
          }
          return;
        }

        let promptText = rawText;
        let forceStateless = false;
        if (slash?.kind === 'once') {
          await ch.coalescer.flushTarget(chatTarget);
          if (!slash.prompt) {
            await replyFast('用法：`/once <问题或指令>`（在独立单次槽位无状态执行，不影响当前持久对话上下文）');
            return;
          }
          promptText = slash.prompt;
          forceStateless = true;
        }

        const baseQuoted = ch.quotes.matchInboundQuote(body, chatTarget);
        const quoted = await enrichInboundMediaQuote(body, baseQuoted, stageOpts);
        if (ticket.cancelled || this.stopped || ch.removed) return;
        const senderName = this.#resolveDisplaySenderName(ch, senderId, body?.from);

        const coalesceEnabled = !forceStateless
          && ch.config.sessionMode !== SESSION_MODES.STATELESS
          && (this.inboundTextCoalesceMs > 0 || this.inboundMediaCoalesceMs > 0);

        if (coalesceEnabled) {
          let itemStreamId = preStreamId;
          let receiptSent = false;
          if (callbackReqId && !itemStreamId) {
            const sid = newFrameReqId('st_in');
            const aheadEstimate = ch.queue.tasks.length;
            const ack = await ch.gateway?.replyStream(callbackReqId, formatQueueReceipt(aheadEstimate), {
              streamId: sid,
              finish: false,
            });
            if (ack?.ok) {
              itemStreamId = sid;
              receiptSent = true;
            }
          }
          ticket.streamClosed = true;
          await ch.coalescer.push(chatTarget, {
            msgType,
            rawText: promptText,
            attachments: inbound.attachments || [],
            isRemote: stageOpts.isRemote,
            msgId,
            callbackReqId,
            streamId: itemStreamId,
            receiptSent,
            quoted,
            senderId,
            senderName,
          });
          this.#emitStatusChange();
          return;
        }

        ticket.streamClosed = true;
        const { task, ahead } = ch.queue.enqueue({
          text: promptText,
          chatTarget,
          chatKind: chatKindOf(chatTarget),
          senderId,
          senderName,
          msgId,
          callbackReqId,
          streamId: preStreamId,
          quoted,
          stateless: forceStateless,
        });

        if (callbackReqId) {
          await ch.gateway?.replyStream(callbackReqId, formatQueueReceipt(ahead), {
            streamId: task.streamId,
            finish: false,
          });
        }

        this.#emitStatusChange();
        this.pumpQueue(ch).catch((err) => this.logger.error(`[${ch.config.name}] 队列启动失败：${describeError(err)}`));
      } finally {
        ch.coalescer.endInFlight(ticket);
      }
    });
  }

  // ------------------------------------------------------------------ 本机 CLI 派发与流式回传

  #withInboundLock(ch, chatTarget, fn) {
    const prev = ch.inboundLocks.get(chatTarget) || Promise.resolve();
    const next = prev.then(fn, fn);
    const wrapped = next.catch(() => {}).finally(() => {
      if (ch.inboundLocks.get(chatTarget) === wrapped) ch.inboundLocks.delete(chatTarget);
    });
    ch.inboundLocks.set(chatTarget, wrapped);
    return next;
  }

  #withAllocLock(ch, fn) {
    const p = (ch.allocLock || Promise.resolve()).then(fn, fn);
    ch.allocLock = p.catch(() => {});
    return p;
  }

  #withSlotLock(ch, slotKey, fn) {
    const prev = ch.slotLocks.get(slotKey) || Promise.resolve();
    const next = prev.then(fn, fn);
    const wrapped = next.catch(() => {}).finally(() => {
      if (ch.slotLocks.get(slotKey) === wrapped) ch.slotLocks.delete(slotKey);
    });
    ch.slotLocks.set(slotKey, wrapped);
    return next;
  }

  async pumpQueue(ch) {
    if (this.stopped || !ch.gateway?.isOnline) return;
    ch.queue.concurrency = this.settings.concurrency;
    const runnable = ch.queue.takeRunnable();
    for (const task of runnable) {
      this.executeTask(ch, task.id).catch((err) => {
        this.logger.error(`[${ch.config.name}] 执行任务异常：${describeError(err)}`);
        this.finalizeTask(ch, task.id, `⚠️ 执行异常：${describeError(err)}`);
      });
    }
  }

  async executeTask(ch, taskId) {
    const task = ch.queue.find(taskId);
    if (!task || task.status !== 'pending') return;
    ch.queue.markRunning(taskId);
    this.#emitStatusChange();

    const stateless = Boolean(task.stateless) || ch.config.sessionMode === SESSION_MODES.STATELESS;
    const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
    const isOwner = Boolean(effectiveOwnerId && task.senderId && task.senderId === effectiveOwnerId);
    const canBindHomeChat = Boolean(!stateless && this.#canUseOwnerTools(ch, task.chatKind, task.senderId));
    const slotKey = stateless ? STATELESS_SLOT : task.chatTarget;
    const slotLabel = stateless
      ? '企微 · 单次问答'
      : (task.chatKind === 'group'
        ? `企微群 · ${bareChatId(task.chatTarget)}`
        : `企微 · ${task.senderName || task.senderId || bareChatId(task.chatTarget)}`);

    return this.#withSlotLock(ch, slotKey, async () => {
      if (!ch.queue.find(taskId)) return;
      const taskEpoch = this.#currentSlotEpoch(ch, slotKey);

      const abortCtrl = new AbortController();
      ch.queue.registerController(taskId, abortCtrl);

      const existing = ch.sessions.get(slotKey);
      let boundSessionId = (!existing?.resetNext && existing?.sessionId) ? existing.sessionId : '';
      let freshlyAllocatedSession = false;

      if (!boundSessionId) {
        const allocated = await this.#withAllocLock(ch, async () => {
          const cur = ch.sessions.get(slotKey);
          if (!cur?.resetNext && cur?.sessionId) {
            return { ok: true, sessionId: cur.sessionId, launched: false };
          }
          const occupiedIds = [];
          for (const [k, v] of ch.sessions.entries()) {
            if (k !== slotKey && v?.sessionId) occupiedIds.push(v.sessionId);
          }
          const allowHomeNow = canBindHomeChat && !cur?.resetNext;
          const protectHome = !allowHomeNow;
          let cfgEpochBeforeAlloc = ch.configEpoch;
          let res = await allocateBotSession({
            botName: ch.config.botName,
            slotLabel,
            occupiedIds,
            preferHomeChat: allowHomeNow,
            protectHomeChat: protectHome,
            forceFresh: stateless || protectHome || Boolean(cur?.resetNext),
            signal: abortCtrl.signal,
            ...this.#channelBotLaunchHints(ch),
            ...this.#cliOptForChannel(ch),
          });
          if (!res.ok && !res.aborted && !abortCtrl.signal.aborted && isUnknownOrcaBotError(res.error)) {
            const healed = await this.#syncChannelBotIdentity(ch, {
              forceList: true,
              allowSessionProbe: true,
            });
            if (healed.renamed) {
              cfgEpochBeforeAlloc = ch.configEpoch;
              res = await allocateBotSession({
                botName: ch.config.botName,
                slotLabel,
                occupiedIds,
                preferHomeChat: allowHomeNow,
                protectHomeChat: protectHome,
                forceFresh: stateless || protectHome || Boolean(cur?.resetNext),
                signal: abortCtrl.signal,
                ...this.#channelBotLaunchHints(ch),
                ...this.#cliOptForChannel(ch),
              });
            }
          }
          this.#cacheResolvedBotLaunchMeta(ch, res, cfgEpochBeforeAlloc);
          if (res.ok && res.sessionId && !abortCtrl.signal.aborted && this.#currentSlotEpoch(ch, slotKey) === taskEpoch) {
            ch.sessions.set(slotKey, {
              sessionId: res.sessionId,
              resetNext: false,
              watchUntil: 0,
              replyTarget: task.chatTarget,
              watermarkSigs: [],
              pendingDraft: null,
              idlePolls: 0,
              nextPollAt: 0,
              updatedAt: new Date(this.now()).toISOString(),
            });
            this.#pruneChannelSessions(ch);
            await this.#saveChannelSessions(ch);
            this.#emitStatusChange();
          }
          return res;
        });

        if (this.stopped || ch.removed || allocated.aborted || abortCtrl.signal.aborted || !ch.queue.find(taskId)) {
          return;
        }

        if (!allocated.ok) {
          if (ch.queue.find(taskId)) {
            const botLabel = formatBotDisplayLabel(ch.config.botName, ch.config.environment, ch.config.environmentName);
            const hostPrefix = isRemoteEnvironment(ch.config.environment) ? '远端' : '本机';
            const errMsg = isUnknownOrcaBotError(allocated.error)
              ? formatMissingOrcaBotHint(
                ch.config.botName,
                this.#knownBotNamesForEnvironment(ch.config.environment),
                { environment: ch.config.environment, environmentName: ch.config.environmentName },
              )
              : `❌ 无法连接${hostPrefix} Orca Bot「${botLabel}」：${scrubSecrets(allocated.error)}`;
            await this.finalizeTask(ch, taskId, errMsg);
          }
          return;
        }
        boundSessionId = allocated.sessionId;
        freshlyAllocatedSession = Boolean(allocated.launched);
      }

      const occupiedIds = [];
      for (const [k, v] of ch.sessions.entries()) {
        if (k !== slotKey && v?.sessionId) occupiedIds.push(v.sessionId);
      }

      const caller = {
        chatKind: task.chatKind,
        chatTarget: task.chatTarget,
        senderId: task.senderId,
        senderName: task.senderName,
        isOwner,
        sessionMode: ch.config.sessionMode,
      };

      let lastStreamSentAt = 0;
      let streamCapFlushed = false;
      const roleNote = stateless
        ? '单次无状态'
        : (canBindHomeChat ? '创建者主聊天' : (isOwner ? '创建者独立会话' : '外部成员独立会话'));
      const botLogLabel = formatBotDisplayLabel(ch.config.botName, ch.config.environment, ch.config.environmentName);
      this.logger.info(`[${ch.config.name}] 派发 → Bot「${botLogLabel}」（${boundSessionId} · ${task.chatTarget} · ${roleNote}）`);

      const activeSlot = ch.sessions.get(slotKey);
      const knownWatermarks = (!stateless && Array.isArray(activeSlot?.watermarkSigs) && activeSlot.watermarkSigs.length > 0)
        ? activeSlot.watermarkSigs
        : null;

      const invokeTurn = () => runBotTurn({
        botName: ch.config.botName,
        slotLabel,
        text: task.text,
        quoted: task.quoted,
        caller,
        knownWatermarks,
        sessionId: boundSessionId,
        occupiedIds,
        preferHomeChat: canBindHomeChat,
        protectHomeChat: !canBindHomeChat,
        stateless,
        freshlyAllocatedSession,
        timeoutSec: this.settings.requestTimeoutSec,
        waitSliceSec: this.waitSliceSec,
        streamPollMs: this.streamPollMs,
        signal: abortCtrl.signal,
        knownSecrets: [...this.#secrets.values()],
        now: this.now,
        onHeartbeat: () => ch.queue.touch(taskId),
        onStreamDelta: async (deltaText) => {
          const liveTask = ch.queue.find(taskId);
          if (!liveTask || !liveTask.streamOpen || !liveTask.callbackReqId || !ch.gateway?.isOnline) return;
          ch.queue.touch(taskId);
          const nowTs = this.now();
          if (this.streamPushGapMs > 0 && lastStreamSentAt > 0 && (nowTs - lastStreamSentAt) < this.streamPushGapMs) {
            return;
          }
          if ((nowTs - liveTask.createdAt) > this.streamSafeWindowMs) {
            liveTask.streamOpen = false;
            return;
          }
          const trimmed = String(deltaText ?? '').trim();
          if (!trimmed) return;
          let streamPreview = trimmed;
          if (Buffer.byteLength(trimmed, 'utf8') > WECOM_STREAM_BYTE_LIMIT) {
            if (streamCapFlushed) return;
            streamPreview = splitStreamAndContinuation(trimmed, { maxBytes: WECOM_STREAM_BYTE_LIMIT }).streamHead;
            streamCapFlushed = true;
          }
          lastStreamSentAt = nowTs;
          const sr = await ch.gateway.replyStream(liveTask.callbackReqId, streamPreview, {
            streamId: liveTask.streamId,
            finish: false,
          });
          if (!sr.ok) liveTask.streamOpen = false;
        },
        ...this.#channelBotLaunchHints(ch),
        ...this.#cliOptForChannel(ch),
      });

      let turn = await invokeTurn();
      if (!turn.ok && !turn.aborted && isUnknownOrcaBotError(turn.error)) {
        const healed = await this.#syncChannelBotIdentity(ch, {
          forceList: true,
          allowSessionProbe: true,
        });
        if (healed.renamed) {
          turn = await invokeTurn();
        }
      }

      if (this.stopped || ch.removed || turn.stopReason === 'plugin_stop') {
        return;
      }

      const epochUnchanged = this.#currentSlotEpoch(ch, slotKey) === taskEpoch;

      if (turn.aborted || !ch.queue.find(taskId)) {
        if (epochUnchanged) {
          const curSlot = ch.sessions.get(slotKey);
          if (curSlot) {
            if (turn.sessionId && turn.sessionId !== boundSessionId) {
              curSlot.sessionId = turn.sessionId;
              curSlot.resetNext = false;
              curSlot.watermarkSigs = [];
              curSlot.idlePolls = 0;
              curSlot.nextPollAt = 0;
            }
            curSlot.watchUntil = 0;
            curSlot.pendingDraft = null;
            curSlot.updatedAt = new Date(this.now()).toISOString();
            await this.#saveChannelSessions(ch);
          } else if (turn.sessionId && turn.sessionId !== boundSessionId) {
            ch.sessions.set(slotKey, {
              sessionId: turn.sessionId,
              resetNext: false,
              watchUntil: 0,
              replyTarget: task.chatTarget,
              watermarkSigs: [],
              pendingDraft: null,
              idlePolls: 0,
              nextPollAt: 0,
              updatedAt: new Date(this.now()).toISOString(),
            });
            this.#pruneChannelSessions(ch);
            await this.#saveChannelSessions(ch);
          }
        }
        return;
      }

      const effectiveSession = turn.sessionId || boundSessionId;
      if (turn.ok) {
        if (epochUnchanged) {
          const isOwnerDesktopSync = Boolean(canBindHomeChat && ch.config.syncDesktopChat);
          const nextSigs = Array.isArray(turn.watermarkSigs) && turn.watermarkSigs.length > 0
            ? turn.watermarkSigs
            : (isOwnerDesktopSync ? [EMPTY_BASELINE_WATERMARK] : []);
          ch.sessions.set(slotKey, {
            sessionId: effectiveSession,
            resetNext: false,
            watchUntil: this.now() + this.followUpWatchWindowMs,
            replyTarget: task.chatTarget,
            watermarkSigs: nextSigs,
            desktopSyncSeeded: isOwnerDesktopSync || Boolean(ch.sessions.get(slotKey)?.desktopSyncSeeded),
            pendingDraft: null,
            idlePolls: 0,
            nextPollAt: 0,
            updatedAt: new Date(this.now()).toISOString(),
          });
          this.#pruneChannelSessions(ch);
          await this.#saveChannelSessions(ch);
        }
        await this.finalizeTask(ch, taskId, turn.answer, {
          turnSucceeded: true,
          thinkingSummary: turn.thinkingSummary || '',
        });
      } else {
        if (epochUnchanged && turn.sessionId && turn.sessionId !== boundSessionId) {
          const prev = ch.sessions.get(slotKey) || {};
          ch.sessions.set(slotKey, {
            ...prev,
            sessionId: turn.sessionId,
            resetNext: false,
            watchUntil: 0,
            watermarkSigs: [],
            pendingDraft: null,
            idlePolls: 0,
            nextPollAt: 0,
            updatedAt: new Date(this.now()).toISOString(),
          });
          await this.#saveChannelSessions(ch);
        }
        const failMsg = isUnknownOrcaBotError(turn.error)
          ? formatMissingOrcaBotHint(
            ch.config.botName,
            this.#knownBotNamesForEnvironment(ch.config.environment),
            { environment: ch.config.environment, environmentName: ch.config.environmentName },
          )
          : `❌ 处理未完成：${scrubSecrets(turn.error || '执行失败')}`;
        await this.finalizeTask(ch, taskId, failMsg);
      }
    });
  }

  async finalizeTask(ch, taskId, replyText, { thinkingSummary = '', turnSucceeded = false } = {}) {
    if (this.stopped || ch?.removed) return;
    const task = ch.queue.find(taskId);
    if (!task) return;
    const raw = String(replyText ?? '').trim();
    if (raw) {
      const { cleanedText, files } = extractOutboundMediaDirectives(raw);
      const remoteMediaBlocked = files.length > 0 && isRemoteEnvironment(ch.config.environment);
      const textToDeliver = cleanedText || (
        files.length > 0
          ? (remoteMediaBlocked
            ? this.#formatRemoteOutboundMediaBlockedNotice(ch, files.length)
            : `📎 已生成并回传 ${files.length} 个附件。`)
          : ''
      );
      if (textToDeliver) {
        const delivered = await this.#deliverTaskReply(ch, task, textToDeliver, { thinkingSummary });
        // 指令、测试推送、执行错误及未被网关确认的回复都不能完成首次对话验证。
        if (turnSucceeded && delivered && cleanedText && ch.awaitingFirstReply
            && this.#isChannelAlive(ch) && ch.queue.find(taskId)) {
          ch.awaitingFirstReply = false;
          await this.#saveChannelsConfig();
        }
      }
      if (files.length > 0) {
        if (remoteMediaBlocked) {
          if (cleanedText) {
            await this.#pushMarkdownToTarget(
              ch,
              task.chatTarget,
              this.#formatRemoteOutboundMediaBlockedNotice(ch, files.length),
            );
          }
        } else {
          const canFullDisk = !task.stateless && this.#canUseOwnerTools(ch, task.chatKind, task.senderId);
          const allowedRoots = canFullDisk ? null : await this.#resolveRestrictedOutboundRoots(ch, task.chatTarget);
          const failedFiles = [];
          for (const item of files) {
            const up = await this.#pushLocalFileToTarget(ch, task.chatTarget, item.path, {
              allowedRoots,
              preferredKind: item.preferredKind || 'auto',
            });
            if (!up.ok) {
              failedFiles.push(up.error);
            }
          }
          if (failedFiles.length > 0) {
            await this.#pushMarkdownToTarget(ch, task.chatTarget, `⚠️ 部分附件回传未成功：\n- ${failedFiles.join('\n- ')}`);
          }
        }
      }
    }
    if (this.stopped || ch?.removed) return;
    ch.queue.complete(taskId);
    this.#emitStatusChange();
    this.pumpQueue(ch).catch(() => {});
  }

  async #deliverTaskReply(ch, task, content, { thinkingSummary = '' } = {}) {
    const ageMs = Math.max(0, this.now() - Number(task.createdAt || 0));
    const cleanBody = stripWeComThinkBlocks(content) || content;
    const streamContent = thinkingSummary
      ? composeStreamWithThinkBlock(content, thinkingSummary)
      : content;
    const fitsStream = Buffer.byteLength(streamContent, 'utf8') <= WECOM_STREAM_BYTE_LIMIT;
    const canStream = Boolean(task.streamOpen && task.callbackReqId && ch.gateway?.isOnline);

    if (canStream && ageMs <= this.streamSafeWindowMs) {
      if (fitsStream) {
        const sr = await ch.gateway.replyStream(task.callbackReqId, streamContent, {
          streamId: task.streamId,
          finish: true,
        });
        task.streamOpen = false;
        if (sr.ok) {
          ch.quotes.recordOutbound({ text: cleanBody, chatTarget: task.chatTarget });
          return true;
        }
      } else {
        // 超出 20KB 流式上限时：原流式气泡无损保留前半段正文（含 <think> 折叠区）并闭合代码块/表格收口，仅将溢出部分作为续篇紧接补发
        const split = splitStreamAndContinuation(streamContent, { maxBytes: WECOM_STREAM_BYTE_LIMIT });
        const sr = await ch.gateway.replyStream(task.callbackReqId, split.streamHead, {
          streamId: task.streamId,
          finish: true,
        });
        task.streamOpen = false;
        if (sr.ok) {
          ch.quotes.recordOutbound({
            text: stripWeComThinkBlocks(split.streamHead) || cleanBody,
            chatTarget: task.chatTarget,
          });
          if (split.remainder) {
            const cont = await this.#pushMarkdownToTarget(ch, task.chatTarget, split.remainder, {
              labelPrefix: '续篇',
              maxChunks: 10,
            });
            if (!cont.ok) {
              this.logger.warn(`[${ch.config.name}] 发送超长回复续篇失败：${scrubSecrets(cont.error || '')}`);
              return false;
            }
          }
          return true;
        }
      }
    } else if (canStream && ageMs <= STREAM_CLOSE_HINT_MAX_MS) {
      task.streamOpen = false;
      await ch.gateway.replyStream(task.callbackReqId, '✅ 任务已完成，完整回复如下：', {
        streamId: task.streamId,
        finish: true,
      }).catch(() => {});
    }

    task.streamOpen = false;
    const pushed = await this.#pushMarkdownToTarget(ch, task.chatTarget, cleanBody);
    if (!pushed.ok) {
      this.logger.warn(`[${ch.config.name}] 发送回复失败：${scrubSecrets(pushed.error || '')}`);
    }
    return pushed.ok;
  }

  // ------------------------------------------------------------------ 异步子 Worker 后续回复接力推送 & 桌面主聊天常驻同步

  async pollAsyncFollowUps({ respectBackoff = false } = {}) {
    if (this.stopped) return;
    if (this.gateProbeIntervalMs > 0) {
      await this.pollPendingDecisionGates({ respectInterval: respectBackoff }).catch((err) => {
        this.logger.warn(`编排决策门禁后台探测异常：${describeError(err)}`);
      });
    }
    const candidates = [...this.channels.values()].filter(
      (ch) => ch.gateway?.isOnline && !ch.followUpBusy,
    );
    if (candidates.length === 0) return;

    let cursor = 0;
    const workerCount = Math.min(this.followUpConcurrency, candidates.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!this.stopped) {
        const idx = cursor++;
        if (idx >= candidates.length) break;
        await this.#pollChannelFollowUps(candidates[idx], { respectBackoff });
      }
    });
    await Promise.all(workers);
  }

  /**
   * 后台主动探测阻塞式编排决策门禁（Decision Gate）并推送审批卡片至创建者手机企微：
   *   - 严格限定：通道在线 + `personal` 个人分身模式 + 已显式点亮 👑 的创建者本人（`single:${effectiveOwnerId}`）
   *   - 严格按 `channel -> botName -> 工作区终端/Run -> Gate` 归属隔离：每个 Bot 的门禁仅推送给绑定该 Bot 的创建者，绝不跨 Bot / 跨 Owner 串发
   *   - 按 `(botName, ownerId, gate.id)` 幂等去重（同一门禁仅主动推送一次）
   */
  async pollPendingDecisionGates({ respectInterval = false } = {}) {
    if (this.stopped || this.gateProbeBusy) return { checked: false, pushed: 0 };
    const hasCandidate = [...this.channels.values()].some(
      (ch) => !ch.removed
        && ch.gateway?.isOnline
        && ch.config.sessionMode === SESSION_MODES.PERSONAL
        && Boolean(String(ch.config.botName ?? '').trim())
        && Boolean(resolveEffectiveOwnerId(ch.config)),
    );
    if (!hasCandidate) return { checked: false, pushed: 0 };

    const nowTs = this.now();
    if (
      respectInterval
      && this.gateProbeIntervalMs > 0
      && this.lastGateProbeAt > 0
      && (nowTs - this.lastGateProbeAt) < this.gateProbeIntervalMs
    ) {
      return { checked: false, pushed: 0 };
    }

    this.gateProbeBusy = true;
    this.lastGateProbeAt = nowTs;
    let pushedCount = 0;
    try {
      const knownSecrets = [...this.#secrets.values()];
      let knownBots = this.knownBotsCache.bots;
      if (!Array.isArray(knownBots) || knownBots.length === 0) {
        knownBots = await this.#loadKnownBots();
      }
      if (Array.isArray(knownBots) && knownBots.length > 0) {
        await this.#reconcileAllChannelsWithKnownBots({
          knownBots,
          allowSessionProbe: true,
        });
      }
      const knownEnvironments = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];

      const eligibleByBot = new Map();
      for (const ch of this.channels.values()) {
        if (ch.removed || !ch.gateway?.isOnline) continue;
        if (ch.config.sessionMode !== SESSION_MODES.PERSONAL) continue;
        const botName = String(ch.config.botName ?? '').trim();
        const ownerId = resolveEffectiveOwnerId(ch.config);
        if (!botName || !ownerId) continue;
        const env = normalizeEnvironmentSelector(ch.config.environment);
        const botKey = `${env.toLowerCase()}\u0000${botName.toLowerCase()}`;
        if (!eligibleByBot.has(botKey)) {
          eligibleByBot.set(botKey, { botName, environment: env, entries: [] });
        }
        eligibleByBot.get(botKey).entries.push({ ch, ownerId });
      }
      if (eligibleByBot.size === 0) return { checked: false, pushed: 0 };

      for (const { botName, environment, entries } of eligibleByBot.values()) {
        if (this.stopped) break;
        const botWorktreePath = await this.#resolveChannelBotWorktreePath(entries[0].ch);
        const listed = await listOrcaDecisionGates({
          includeResolved: false,
          allowLegacyProbe: false,
          botName,
          environment,
          knownEnvironments,
          botWorktreePath,
          knownBots,
          knownSecrets,
          ...this.#cliOptForChannel(entries[0].ch),
        });
        if (!listed.ok || !Array.isArray(listed.pendingGates) || listed.pendingGates.length === 0) {
          continue;
        }

        for (const gate of listed.pendingGates) {
          if (this.stopped) break;
          const notifiedOwnersThisRound = new Set();
          for (const { ch, ownerId } of entries) {
            if (ch.removed || !ch.gateway?.isOnline) continue;
            if (ch.notifiedGateIds.has(gate.id) || notifiedOwnersThisRound.has(ownerId)) continue;

            const built = buildDecisionGateCard(gate, {
              botName: ch.config.botName,
              nowTs: this.now(),
            });
            if (!built) continue;

            const sent = await this.#pushCardToTarget(
              ch,
              `single:${ownerId}`,
              built.card,
              `[待决门禁 ${gate.id}] ${gate.question}`,
              { taskTag: '编排决策门禁', meta: built.gateMeta },
            ).catch((err) => ({ ok: false, error: describeError(err) }));
            if (sent?.ok) {
              pushedCount += 1;
              notifiedOwnersThisRound.add(ownerId);
              this.#markGateNotifiedForOwner(ownerId, gate.id, ch.config.botName, ch.config.environment);
              this.logger.info(
                `[${ch.config.name}] 已自动向创建者推送编排决策门禁卡片（${gate.id}${gate.taskId ? ` · ${gate.taskId}` : ''}）`,
              );
            } else {
              this.logger.warn(
                `[${ch.config.name}] 自动推送编排决策门禁卡片失败（${gate.id}）：${scrubSecrets(sent?.error || '未知错误')}`,
              );
            }
          }
        }
      }
      return { checked: true, pushed: pushedCount };
    } finally {
      this.gateProbeBusy = false;
    }
  }

  #resolveOwnerDesktopSyncSlotKey(ch) {
    if (ch?.config?.sessionMode !== SESSION_MODES.PERSONAL || ch?.config?.syncDesktopChat !== true) {
      return '';
    }
    const ownerId = resolveEffectiveOwnerId(ch.config);
    return ownerId ? `single:${ownerId}` : '';
  }

  async #ensureOwnerDesktopSyncSlot(ch, ownerSlotKey) {
    if (!ownerSlotKey || ch.slotLocks.has(ownerSlotKey)) return;
    const existing = ch.sessions.get(ownerSlotKey);
    if (existing?.sessionId && !existing.resetNext) return;
    const nowTs = this.now();
    if (ch.nextHomeProbeAt > 0 && nowTs < ch.nextHomeProbeAt) return;
    ch.nextHomeProbeAt = nowTs + 10_000;

    await this.#withSlotLock(ch, ownerSlotKey, async () => {
      const probeEpoch = this.#currentSlotEpoch(ch, ownerSlotKey);
      const cur = ch.sessions.get(ownerSlotKey);
      if (cur?.sessionId && !cur.resetNext) return;
      const occupiedIds = [];
      for (const [k, v] of ch.sessions.entries()) {
        if (k !== ownerSlotKey && v?.sessionId) occupiedIds.push(v.sessionId);
      }
      let resolved = await resolveBotHomeSession({
        botName: ch.config.botName,
        occupiedIds,
        ...this.#cliOptForChannel(ch),
      });
      if (!resolved.ok && isUnknownOrcaBotError(resolved.error)) {
        const healed = await this.#syncChannelBotIdentity(ch, {
          forceList: true,
          allowSessionProbe: true,
        });
        if (healed.renamed) {
          resolved = await resolveBotHomeSession({
            botName: ch.config.botName,
            occupiedIds,
            ...this.#cliOptForChannel(ch),
          });
        }
      }
      if (!resolved.ok || !resolved.sessionId) return;
      if (this.#currentSlotEpoch(ch, ownerSlotKey) !== probeEpoch) return;
      ch.nextHomeProbeAt = 0;
      ch.sessions.set(ownerSlotKey, {
        sessionId: resolved.sessionId,
        resetNext: false,
        watchUntil: 0,
        replyTarget: ownerSlotKey,
        watermarkSigs: [],
        desktopSyncSeeded: false,
        pendingDraft: null,
        idlePolls: 0,
        nextPollAt: 0,
        updatedAt: new Date(this.now()).toISOString(),
      });
      await this.#saveChannelSessions(ch);
      this.#emitStatusChange();
    });
  }

  async #pollChannelFollowUps(ch, { respectBackoff = false } = {}) {
    if (this.stopped || ch?.removed || !ch?.gateway?.isOnline || ch.followUpBusy) return;
    ch.followUpBusy = true;
    try {
      const ownerSyncSlot = this.#resolveOwnerDesktopSyncSlotKey(ch);
      if (ownerSyncSlot) {
        await this.#ensureOwnerDesktopSyncSlot(ch, ownerSyncSlot);
      }

      const basePollMs = this.followUpIntervalMs || FOLLOWUP_INTERVAL_MS;
      for (const [slotKey, sess] of [...ch.sessions.entries()]) {
        if (this.stopped || !ch.gateway?.isOnline) break;
        if (!sess?.sessionId || sess.resetNext) continue;
        const isOwnerSyncSlot = Boolean(ownerSyncSlot && slotKey === ownerSyncSlot);
        const preNow = this.now();
        if (!isOwnerSyncSlot && Number(sess.watchUntil || 0) <= preNow) continue;
        if (respectBackoff && Number(sess.nextPollAt || 0) > preNow) continue;
        const dest = sess.replyTarget || (slotKey !== STATELESS_SLOT ? slotKey : '');
        if (!dest) continue;
        if (ch.slotLocks.has(slotKey)) continue;

        await this.#withSlotLock(ch, slotKey, async () => {
          const cur = ch.sessions.get(slotKey);
          if (!cur?.sessionId || cur.resetNext || !ch.gateway?.isOnline) return;
          const pollEpoch = this.#currentSlotEpoch(ch, slotKey);
          const liveOwnerSync = Boolean(this.#resolveOwnerDesktopSyncSlotKey(ch) === slotKey);
          const nowTs = this.now();
          if (!liveOwnerSync && Number(cur.watchUntil || 0) <= nowTs) return;
          if (respectBackoff && Number(cur.nextPollAt || 0) > nowTs) return;

          const effectiveWatermarks = (liveOwnerSync && !cur.desktopSyncSeeded)
            ? []
            : (cur.watermarkSigs || []);

          const res = await detectAsyncFollowUp({
            sessionId: cur.sessionId,
            watermarkSigs: effectiveWatermarks,
            pendingDraft: cur.pendingDraft || null,
            minStableMs: this.followUpStableMs,
            includeDesktopTurns: liveOwnerSync,
            now: nowTs,
            ...this.#cliOptForChannel(ch),
          });

          if (this.#currentSlotEpoch(ch, slotKey) !== pollEpoch) return;

          const stepClock = this.now();
          if (res.status === 'error') {
            if (res.closed) {
              if (liveOwnerSync) {
                cur.sessionId = '';
                cur.desktopSyncSeeded = false;
              }
              cur.watchUntil = 0;
              cur.pendingDraft = null;
              cur.idlePolls = 0;
              cur.nextPollAt = 0;
              await this.#saveChannelSessions(ch);
            } else {
              cur.idlePolls = (Number(cur.idlePolls) || 0) + 1;
              cur.nextPollAt = stepClock + computeFollowUpPollDelayMs(cur.idlePolls, {
                isLiveOwnerSync: liveOwnerSync,
                baseIntervalMs: basePollMs,
              });
            }
            return;
          }
          if (res.status === 'desktop_skipped') {
            cur.watchUntil = 0;
            cur.pendingDraft = null;
            cur.idlePolls = 0;
            cur.nextPollAt = 0;
            await this.#saveChannelSessions(ch);
            return;
          }
          if (res.status === 'baseline') {
            cur.watermarkSigs = res.watermarkSigs || [];
            if (liveOwnerSync) cur.desktopSyncSeeded = true;
            cur.pendingDraft = null;
            cur.idlePolls = 0;
            cur.nextPollAt = stepClock + computeFollowUpPollDelayMs(0, {
              isLiveOwnerSync: liveOwnerSync,
              baseIntervalMs: basePollMs,
            });
            await this.#saveChannelSessions(ch);
            return;
          }
          if (res.status === 'idle') {
            cur.pendingDraft = null;
            cur.idlePolls = (Number(cur.idlePolls) || 0) + 1;
            cur.nextPollAt = stepClock + computeFollowUpPollDelayMs(cur.idlePolls, {
              isLiveOwnerSync: liveOwnerSync,
              baseIntervalMs: basePollMs,
            });
            return;
          }
          if (res.status === 'working' || res.status === 'stabilizing') {
            cur.pendingDraft = { text: res.draftText, since: res.since };
            cur.idlePolls = 0;
            cur.nextPollAt = stepClock + computeFollowUpPollDelayMs(0, {
              isLiveOwnerSync: liveOwnerSync,
              hasPendingDraft: true,
              baseIntervalMs: basePollMs,
            });
            return;
          }
          if (res.status === 'ready' && res.text) {
            const target = cur.replyTarget || (slotKey !== STATELESS_SLOT ? slotKey : '');
            const { cleanedText, files } = extractOutboundMediaDirectives(res.text);
            let textDelivered = false;
            let anyFileDelivered = false;
            let failureNoticeDelivered = false;
            if (cleanedText) {
              const sent = await this.#pushMarkdownToTarget(ch, target, cleanedText);
              textDelivered = Boolean(sent.ok);
            }
            const failedFiles = [];
            if (files.length > 0) {
              if (isRemoteEnvironment(ch.config.environment)) {
                const warnSent = await this.#pushMarkdownToTarget(
                  ch,
                  target,
                  this.#formatRemoteOutboundMediaBlockedNotice(ch, files.length),
                );
                failureNoticeDelivered = Boolean(warnSent.ok);
                failedFiles.push('remote_outbound_media_blocked');
              } else {
                const canFullDisk = chatKindOf(target) === 'single' && this.#canUseOwnerTools(ch, target, bareChatId(target));
                const allowedRoots = canFullDisk ? null : await this.#resolveRestrictedOutboundRoots(ch, target);
                for (const item of files) {
                  const up = await this.#pushLocalFileToTarget(ch, target, item.path, {
                    allowedRoots,
                    preferredKind: item.preferredKind || 'auto',
                  });
                  if (up.ok) anyFileDelivered = true;
                  else failedFiles.push(scrubSecrets(up.error || '附件上传失败'));
                }
                if (failedFiles.length > 0) {
                  const warnSent = await this.#pushMarkdownToTarget(
                    ch,
                    target,
                    `⚠️ 部分附件回传未成功：\n- ${failedFiles.join('\n- ')}`,
                  );
                  failureNoticeDelivered = Boolean(warnSent.ok);
                }
              }
            }
            const shouldAdvance = cleanedText
              ? textDelivered
              : (anyFileDelivered || failureNoticeDelivered || files.length === 0);
            if (this.#currentSlotEpoch(ch, slotKey) !== pollEpoch) return;
            const doneTs = this.now();
            if (shouldAdvance) {
              cur.watermarkSigs = res.watermarkSigs || [];
              if (liveOwnerSync) cur.desktopSyncSeeded = true;
              cur.pendingDraft = null;
              cur.idlePolls = 0;
              cur.nextPollAt = doneTs + computeFollowUpPollDelayMs(0, {
                isLiveOwnerSync: liveOwnerSync,
                baseIntervalMs: basePollMs,
              });
              cur.watchUntil = res.disarmWatch
                ? 0
                : (liveOwnerSync ? cur.watchUntil : (doneTs + this.followUpWatchWindowMs));
              cur.updatedAt = new Date(doneTs).toISOString();
              await this.#saveChannelSessions(ch);
              const tag = liveOwnerSync && cleanedText.includes('**Bot 内提问**')
                ? '已同步 Bot 内主聊天对话'
                : '已自动续推异步后续结论';
              this.logger.info(`[${ch.config.name}] ${tag} → ${target}（文本 ${cleanedText.length} 字 · 附件 ${files.length - failedFiles.length}/${files.length} 个）`);
            } else {
              cur.idlePolls = (Number(cur.idlePolls) || 0) + 1;
              cur.nextPollAt = doneTs + computeFollowUpPollDelayMs(cur.idlePolls, {
                isLiveOwnerSync: liveOwnerSync,
                baseIntervalMs: basePollMs,
              });
            }
          }
        });
      }
    } finally {
      ch.followUpBusy = false;
    }
  }

  // ------------------------------------------------------------------ 可选主动推送（POST /notify）

  async handleProactiveNotify({ markdown, card, file_path, file_paths, bot_name, environment, channel_id, chat_target, chat_key, task_tag } = {}) {
    const hasMd = typeof markdown === 'string' && markdown.trim().length > 0;
    const hasCard = Boolean(card && typeof card === 'object');
    const rawFiles = [
      ...(typeof file_path === 'string' && file_path.trim() ? [file_path.trim()] : []),
      ...(Array.isArray(file_paths) ? file_paths.map((x) => String(x ?? '').trim()).filter(Boolean) : []),
    ];
    if (!hasMd && !hasCard && rawFiles.length === 0) {
      return { ok: false, status: 400, error: 'markdown、card 或 file_path/file_paths 至少需要提供一项' };
    }

    let ch = null;
    const cid = String(channel_id ?? '').trim();
    const rawBotName = String(bot_name ?? '').trim();
    const bname = rawBotName.toLowerCase();
    const hasExplicitEnv = environment !== undefined && environment !== null && String(environment).trim() !== '';
    const targetEnv = hasExplicitEnv ? normalizeEnvironmentSelector(environment) : '';
    const getKnownEnvs = () => (Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : []);
    const envMatches = (item) => {
      if (!hasExplicitEnv) {
        return !isRemoteEnvironment(item.config.environment);
      }
      const knownEnvs = getKnownEnvs();
      if (sameEnvironment(item.config.environment, targetEnv, knownEnvs)) return true;
      if (!targetEnv) return !isRemoteEnvironment(item.config.environment);
      const itemEnvNameNorm = normalizeEnvironmentSelector(item.config.environmentName);
      return Boolean(itemEnvNameNorm && itemEnvNameNorm.toLowerCase() === targetEnv.toLowerCase());
    };
    const findChannelByBotOrPrevName = (targetLower) => {
      const exactHits = [];
      for (const item of this.channels.values()) {
        if (!envMatches(item)) continue;
        if (item.config.botName.toLowerCase() === targetLower || item.config.name.toLowerCase() === targetLower) {
          exactHits.push(item);
        }
      }
      if (exactHits.length > 0) {
        const rank = (it) => (
          ((!isRemoteEnvironment(it.config.environment)) ? 2 : 0)
          + (it.gateway?.isOnline ? 1 : 0)
        );
        exactHits.sort((a, b) => rank(b) - rank(a));
        return { channel: exactHits[0], ambiguous: false, matchedBy: 'exact' };
      }
      const aliasHits = [];
      for (const item of this.channels.values()) {
        if (!envMatches(item)) continue;
        const prevs = Array.isArray(item.config.prevBotNames) ? item.config.prevBotNames : [];
        if (prevs.some((p) => String(p ?? '').trim().toLowerCase() === targetLower)) {
          aliasHits.push(item);
        }
      }
      if (aliasHits.length > 1) {
        return { channel: null, ambiguous: true, matchedBy: 'alias' };
      }
      return {
        channel: aliasHits[0] || null,
        ambiguous: false,
        matchedBy: aliasHits.length === 1 ? 'alias' : '',
      };
    };

    if (cid) {
      ch = this.channels.get(cid) || null;
    } else if (bname) {
      let lookup = findChannelByBotOrPrevName(bname);
      if (((!lookup.channel && !lookup.ambiguous) || lookup.matchedBy === 'alias') && this.channels.size > 0) {
        await this.#reconcileAllChannelsWithKnownBots({ forceList: true, allowSessionProbe: true });
        lookup = findChannelByBotOrPrevName(bname);
      }
      if (lookup.ambiguous) {
        this.logger.warn(`[主动通知] 历史 Bot 名称「${scrubSecrets(rawBotName)}」同时匹配多个企业微信通道，已拒绝盲发`);
        return {
          ok: false,
          status: 409,
          error: `历史 Bot 名称「${rawBotName}」同时匹配多个企业微信通道，为防止跨通道误发已拦截；请改传最新 Bot 名称或显式指定 channel_id`,
        };
      }
      if (lookup.channel && lookup.matchedBy === 'alias') {
        const knownBots = Array.isArray(this.knownBotsCache.bots) ? this.knownBotsCache.bots : [];
        const knownEnvs = getKnownEnvs();
        const chBot = matchKnownOrcaBot(lookup.channel.config, knownBots, this.#matchOpts()).bot;
        const hasForeignLiveOwner = knownBots.some(
          (b) => sameEnvironment(b?.environment, lookup.channel.config.environment, knownEnvs)
            && (String(b?.name ?? '').trim().toLowerCase() === bname
              || String(b?.displayName ?? '').trim().toLowerCase() === bname)
            && (!chBot || b !== chBot),
        );
        if (hasForeignLiveOwner) {
          this.logger.warn(`[主动通知] Bot 名称「${scrubSecrets(rawBotName)}」当前已归属本机另一 Orca Bot，拒绝按历史别名投递到旧通道`);
          return {
            ok: false,
            status: 409,
            error: `Bot 名称「${rawBotName}」当前已被本机另一未绑定通道的 Orca Bot 使用，为防止跨 Bot 误发已拒绝按历史别名路由`,
          };
        }
      }
      ch = lookup.channel;
    } else {
      const pickScopedFallback = () => {
        const scoped = [...this.channels.values()].filter((item) => envMatches(item));
        return scoped.find((item) => item.gateway?.isOnline)
          || (scoped.length === 1 ? scoped[0] : null);
      };
      ch = pickScopedFallback();
      if (!ch && hasExplicitEnv && this.channels.size > 0 && getKnownEnvs().length === 0) {
        await this.#reconcileAllChannelsWithKnownBots({ forceList: true, allowSessionProbe: true });
        ch = pickScopedFallback();
      }
    }

    if (!ch) return { ok: false, status: 404, error: '未找到匹配的企业微信通道' };
    if (!ch.gateway?.isOnline) return { ok: false, status: 503, error: `通道「${ch.config.name}」当前未在线` };

    const target = normalizeChatTarget(chat_target ?? chat_key)
      || ch.config.defaultChatTarget
      || ch.lastChatTarget
      || '';
    if (!target) {
      return {
        ok: false,
        status: 400,
        error: `通道「${ch.config.name}」尚无最近活跃会话，也未配置默认推送目标 defaultChatTarget`,
      };
    }
    if (
      ch.config.strictAllowlist !== false
      && chatKindOf(target) === 'single'
      && target !== ch.config.defaultChatTarget
      && !evaluateSenderPermission(ch.config, bareChatId(target)).allowed
    ) {
      return {
        ok: false,
        status: 403,
        error: `安全拦截：目标单聊用户不在通道「${ch.config.name}」的放行白名单内`,
      };
    }

    const tag = String(task_tag ?? '').trim();
    const effectiveOwner = resolveEffectiveOwnerId(ch.config);
    const allowedRoots = (rawFiles.length > 0 && !this.#canUseOwnerTools(ch, target, effectiveOwner))
      ? await this.#resolveRestrictedOutboundRoots(ch, target)
      : null;

    if (hasCard) {
      const sent = await this.#pushCardToTarget(ch, target, card, hasMd ? markdown.trim() : '', { taskTag: tag });
      if (!sent.ok) return { ok: false, status: 502, error: scrubSecrets(sent.error || '发送卡片失败') };
    } else if (hasMd) {
      const sent = await this.#pushMarkdownToTarget(ch, target, markdown.trim(), { taskTag: tag });
      if (!sent.ok) return { ok: false, status: 502, error: scrubSecrets(sent.error || '发送失败') };
    }

    const sentFiles = [];
    for (const fp of rawFiles) {
      const up = await this.#pushLocalFileToTarget(ch, target, fp, { taskTag: tag, allowedRoots });
      if (!up.ok) {
        return {
          ok: false,
          status: up.blocked ? 403 : 400,
          error: scrubSecrets(up.error || '上传附件失败'),
        };
      }
      sentFiles.push({ filename: up.filename, mediaType: up.mediaType, mediaId: up.mediaId });
    }
    this.logger.info(`[${ch.config.name}] 主动通知已送达 ${target}${tag ? `（${tag}）` : ''}${sentFiles.length ? ` · 附件 ${sentFiles.length} 个` : ''}`);
    return { ok: true, data: { channelId: ch.config.id, chatTarget: target, sentFiles } };
  }

  // ------------------------------------------------------------------ 定时巡检与聚焦识别

  async housekeep() {
    const budgetMs = this.settings.requestTimeoutSec * 1000;
    let sessionsPruned = false;
    for (const ch of this.channels.values()) {
      if (ch.queue.pendingCount > 0 && ch.gateway?.isOnline) {
        this.pumpQueue(ch).catch((e) => this.logger.error(`[${ch.config.name}] 队列调度异常：${describeError(e)}`));
      }
      for (const expired of ch.queue.expiredTasks(budgetMs)) {
        this.logger.warn(`[${ch.config.name}] 任务超时（${this.settings.requestTimeoutSec}s）：${expired.id}`);
        const canSuggestPs = this.#canUseOwnerTools(ch, expired.chatKind, expired.senderId);
        const timeoutMsg = canSuggestPs
          ? '⏱️ 执行超时，请稍后重试或发送 `/ps` 查看状态。'
          : '⏱️ 执行超时，请稍后重试，或发送 `/new` 开启新对话。';
        await this.finalizeTask(ch, expired.id, timeoutMsg);
      }
      ch.dedupe.prune();
      const evicted = this.#pruneChannelSessions(ch);
      if (evicted > 0) {
        sessionsPruned = true;
        await this.#saveChannelSessions(ch);
      }
    }
    if (sessionsPruned) {
      this.#emitStatusChange();
    }
    this.#cleanupExpiredQr();

    const nowTs = this.now();
    if (this.lastInboxPruneAt === 0 || (nowTs - this.lastInboxPruneAt) >= this.inboxPruneIntervalMs) {
      this.lastInboxPruneAt = nowTs;
      await pruneStaleInboxFiles({ inboxRoot: this.mediaInboxRoot, now: this.now }).catch(() => {});
    }
  }

  #cleanupExpiredQr() {
    const nowTs = this.now();
    for (const [scode, qr] of this.qrSessions.entries()) {
      if (qr.status === 'success' && qr.succeededAt && (nowTs - qr.succeededAt) > QR_CREDENTIAL_HOLD_MS) {
        if (qr.timer) this.timers.clearInterval(qr.timer);
        qr.secret = '';
        this.qrSessions.delete(scode);
      }
    }
  }

  #storeKnownBots(bots, meta = {}) {
    const list = Array.isArray(bots) ? bots : [];
    const seq = ++this.#knownBotsSeq;
    this.#knownBotsGens.set(list, seq);
    this.knownBotsCache = {
      at: this.now(),
      bots: list,
      environments: Array.isArray(meta.environments)
        ? meta.environments
        : (Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : []),
      loadedEnvironments: Array.isArray(meta.loadedEnvironments)
        ? meta.loadedEnvironments
        : (Array.isArray(this.knownBotsCache.loadedEnvironments) ? this.knownBotsCache.loadedEnvironments : []),
      failedEnvironments: Array.isArray(meta.failedEnvironments)
        ? meta.failedEnvironments
        : [],
    };
    return list;
  }

  #upgradeStaleKnownBots(candidateBots) {
    if (!Array.isArray(candidateBots) || candidateBots.length === 0) return candidateBots;
    const candSeq = this.#knownBotsGens.get(candidateBots) || 0;
    const latest = this.knownBotsCache?.bots;
    const latestSeq = Array.isArray(latest) ? (this.#knownBotsGens.get(latest) || 0) : 0;
    if (candSeq > 0 && latestSeq > candSeq && latest.length > 0) {
      return latest;
    }
    return candidateBots;
  }

  async #loadKnownBots({ force = false, workspaceUnchanged = false } = {}) {
    const nowTs = this.now();
    if (!force && this.knownBotsCache.at > 0) {
      if (workspaceUnchanged || (nowTs - this.knownBotsCache.at) < this.botCacheTtlMs) {
        return this.knownBotsCache.bots;
      }
    }
    const prevInFlight = this.#knownBotsInFlight;
    if (prevInFlight) {
      if (!force) {
        return prevInFlight;
      }
      await prevInFlight.catch(() => {});
      if (this.#knownBotsInFlight && this.#knownBotsInFlight !== prevInFlight) {
        return this.#knownBotsInFlight;
      }
    }
    const task = (async () => {
      try {
        const res = await listAllOrcaBots({ ...(this.runCli ? { runCli: this.runCli } : {}) });
        if (res.ok || (Array.isArray(res.environments) && res.environments.length > 0)) {
          const enrichedBots = await this.#enrichKnownBotsWithWorkspaceList(res.bots, res.environments);
          return this.#storeKnownBots(enrichedBots, {
            environments: res.environments,
            loadedEnvironments: res.loadedEnvironments,
            failedEnvironments: res.failedEnvironments,
          });
        }
      } catch { /* ignore */ }
      return this.knownBotsCache.bots;
    })();
    this.#knownBotsInFlight = task;
    try {
      return await task;
    } finally {
      if (this.#knownBotsInFlight === task) {
        this.#knownBotsInFlight = null;
      }
    }
  }

  async #loadWorkspaceListCached({ force = false } = {}) {
    const nowTs = this.now();
    if (!force && this.workspaceListCache.at > 0 && (nowTs - this.workspaceListCache.at) < this.botCacheTtlMs) {
      return this.workspaceListCache.workspaces;
    }
    if (typeof this.orca?.host?.call !== 'function') {
      return this.workspaceListCache.workspaces;
    }
    try {
      const res = await this.orca.host.call('workspace.list', {});
      const rows = Array.isArray(res?.workspaces)
        ? res.workspaces
        : (Array.isArray(res) ? res : []);
      this.workspaceListCache = { at: this.now(), workspaces: rows };
      return rows;
    } catch {
      return this.workspaceListCache.workspaces;
    }
  }

  /**
   * 真实 `orca bot list --json` 行不包含 `workspaceId`/`path`：利用宿主 `workspace.list`
   * 在同环境唯一命中时为 Bot 补齐 `workspaceId` 与 `path` 锚点（无唯一命中或 host API 不可用时保持原值）。
   */
  async #enrichKnownBotsWithWorkspaceList(bots = [], knownEnvironments = []) {
    if (!Array.isArray(bots) || bots.length === 0) return bots;
    if (!bots.some((b) => b && (!b.workspaceId || !b.path))) return bots;
    const rows = await this.#loadWorkspaceListCached();
    if (!Array.isArray(rows) || rows.length === 0) return bots;
    return bots.map((b) => {
      if (!b || (b.workspaceId && b.path)) return b;
      const bNameLower = String(b.name || '').trim().toLowerCase();
      if (!bNameLower) return b;
      const candidates = rows.filter((r) => {
        if (!r || typeof r !== 'object') return false;
        if (r.branch) return false;
        const rName = String(r.name ?? '').trim().toLowerCase();
        if (rName !== bNameLower) return false;
        return sameEnvironment(r.hostId ?? '', b.environment ?? '', knownEnvironments);
      });
      if (candidates.length !== 1) return b;
      const hit = candidates[0];
      return {
        ...b,
        workspaceId: b.workspaceId || String(hit.id ?? '').trim(),
        path: b.path || stripSelectorPrefix(hit.path ?? ''),
      };
    });
  }

  async #enrichWorkspaceWithHostMeta(ws, { forceList = false } = {}) {
    if (!ws || typeof ws !== 'object') return ws;
    if (ws.environment !== undefined || (ws.hostId !== undefined && ws.hostId !== null && String(ws.hostId).trim() !== '')) {
      return ws;
    }
    const wsId = String(ws.workspaceId ?? '').trim();
    const wsName = String(ws.displayName ?? '').trim();
    if (!wsId && !wsName) return ws;

    const findRow = (rows) => {
      if (!Array.isArray(rows) || rows.length === 0) return null;
      if (wsId) {
        const byId = rows.find((r) => r && typeof r === 'object' && String(r.id ?? '').trim() === wsId);
        if (byId) return byId;
      }
      if (wsName) {
        const wsBranch = String(ws.branch ?? '').trim();
        const byName = rows.filter(
          (r) => r && typeof r === 'object'
            && String(r.name ?? '').trim().toLowerCase() === wsName.toLowerCase()
            && String(r.branch ?? '').trim() === wsBranch,
        );
        if (byName.length === 1) return byName[0];
      }
      return null;
    };

    let rows = await this.#loadWorkspaceListCached({ force: forceList });
    let hit = findRow(rows);
    if (!hit && !forceList && wsId) {
      rows = await this.#loadWorkspaceListCached({ force: true });
      hit = findRow(rows);
    }
    if (!hit) return ws;
    return {
      ...ws,
      ...(hit.hostId !== undefined && hit.hostId !== null ? { hostId: String(hit.hostId) } : {}),
      ...(hit.path && !ws.path ? { path: String(hit.path) } : {}),
    };
  }

  async #readActiveWorkspace(panelHint = null) {
    let rawWs = null;
    if (panelHint && typeof panelHint === 'object') {
      rawWs = panelHint;
    } else {
      try {
        if (typeof this.orca?.workspace?.readContext === 'function') {
          const ctx = await this.orca.workspace.readContext();
          if (ctx && typeof ctx === 'object') rawWs = ctx;
        }
      } catch { /* fallback to host.call */ }
      if (!rawWs) {
        try {
          if (typeof this.orca?.host?.call === 'function') {
            const ctx = await this.orca.host.call('workspace.readContext', {});
            if (ctx && typeof ctx === 'object' && ('displayName' in ctx || 'branch' in ctx || 'workspaceId' in ctx)) {
              rawWs = ctx;
            }
          }
        } catch { /* workspace:read not approved yet */ }
      }
    }
    if (!rawWs) return null;
    return this.#enrichWorkspaceWithHostMeta(rawWs);
  }

  #serializeKnownBots(bots = []) {
    const knownEnvs = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
    const seen = new Set();
    const out = [];
    for (const b of (Array.isArray(bots) ? bots : [])) {
      if (!b || !b.name) continue;
      const canon = resolveCanonicalEnvironment(b.environment, knownEnvs, b.environmentName);
      const dedupeKey = `${canon.selector.toLowerCase()}\u0000${String(b.name).toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        name: b.name,
        displayName: b.displayName || b.name,
        environment: canon.selector,
        environmentName: canon.name,
        isRemote: isRemoteEnvironment(canon.selector),
        label: formatBotDisplayLabel(b.name, canon.selector, canon.name),
      });
    }
    return out;
  }

  async queryFocus(panelHint = null) {
    const ws = await this.#readActiveWorkspace(panelHint);
    const wsSig = (ws && typeof ws === 'object')
      ? `${String(ws.workspaceId ?? '')}\u0000${String(ws.hostId ?? ws.environment ?? '')}\u0000${String(ws.displayName ?? '')}\u0000${String(ws.branch ?? '')}`
      : null;
    const workspaceUnchanged = wsSig !== null && wsSig === this.lastWorkspaceSig;
    this.lastWorkspaceSig = wsSig;
    let bots = await this.#loadKnownBots({ workspaceUnchanged });
    if (bots.length > 0 && this.channels.size > 0) {
      await this.#reconcileAllChannelsWithKnownBots({
        knownBots: bots,
        allowSessionProbe: true,
      });
      bots = this.#upgradeStaleKnownBots(bots);
    }
    const knownEnvs = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
    const configuredBots = [...this.channels.values()]
      .filter((c) => Boolean(c.config.botName))
      .map((c) => ({
        botName: c.config.botName,
        environment: c.config.environment || '',
        environmentName: c.config.environmentName || '',
      }));
    const focus = resolveFocusedTarget(ws, bots, bots.length > 0 ? [] : configuredBots, knownEnvs);
    const knownBots = bots.length > 0
      ? this.#serializeKnownBots(bots)
      : this.#serializeKnownBots(configuredBots.map((c) => ({
        name: c.botName,
        environment: c.environment,
        environmentName: c.environmentName,
      })));
    const knownBotNames = [...new Set(knownBots.map((b) => b.name).filter(Boolean))];
    const environments = knownEnvs.map((e) => ({
      id: e.id,
      name: e.name,
      selector: e.selector,
      online: Boolean(e.online),
      reachable: e.reachable !== false,
    }));
    return { focus, knownBotNames, knownBots, environments };
  }

  #suggestChannelName(botName, { excludeChannelId = '' } = {}) {
    const base = String(botName ?? '').trim() || '企微机器人';
    const used = new Set(
      [...this.channels.values()]
        .filter((c) => c.config.id !== excludeChannelId)
        .map((c) => c.config.name),
    );
    if (!used.has(base)) return base;
    for (let n = 2; n <= 99; n++) {
      const candidate = `${base} #${n}`;
      if (!used.has(candidate)) return candidate;
    }
    return base;
  }

  // ------------------------------------------------------------------ 扫码流程

  async beginQr() {
    let created;
    try {
      created = await this.qrApi.createQrSession({});
    } catch (err) {
      return { ok: false, error: `请求企业微信二维码失败：${describeError(err)}` };
    }
    if (!created.ok) return created;

    let svg;
    try {
      svg = renderQrSvg(created.authUrl);
    } catch (err) {
      return { ok: false, error: `本地生成二维码失败：${describeError(err)}` };
    }

    this.abortQr();
    const session = {
      scode: created.scode,
      svg,
      startedAt: this.now(),
      succeededAt: 0,
      status: 'waiting',
      message: '请使用手机企业微信扫码并确认创建…',
      botId: '',
      botIdMasked: '',
      secret: '',
      busy: false,
      timer: null,
    };
    session.timer = this.timers.setInterval(() => {
      this.stepQr(created.scode).catch(() => {});
    }, QR_POLL_MS);
    session.timer?.unref?.();
    this.qrSessions.set(created.scode, session);
    return this.#formatQrView(session);
  }

  async stepQr(scode) {
    const sess = this.qrSessions.get(scode);
    if (!sess || sess.busy) return;
    if ((this.now() - sess.startedAt) > QR_EXPIRE_MS) {
      if (sess.timer) this.timers.clearInterval(sess.timer);
      this.qrSessions.delete(scode);
      return;
    }
    sess.busy = true;
    try {
      const res = await this.qrApi.queryQrSession(scode, {});
      if (res.kind === 'success') {
        sess.status = 'success';
        sess.message = '扫码已确认，正在自动绑定并启动长连接…';
        sess.botId = res.botId;
        sess.botIdMasked = maskToken(res.botId);
        sess.secret = res.secret;
        sess.succeededAt = this.now();
        if (sess.timer) this.timers.clearInterval(sess.timer);
        sess.timer = null;
      } else if (res.kind === 'scanned') {
        sess.status = 'scanned';
        sess.message = '手机已扫码，请在企业微信点击确认…';
      } else if (res.kind === 'waiting') {
        sess.status = 'waiting';
        sess.message = '等待手机企业微信扫码…';
      } else {
        sess.status = res.kind;
        sess.message = res.error || '二维码已失效，请重新扫码。';
        if (sess.timer) this.timers.clearInterval(sess.timer);
        this.qrSessions.delete(scode);
      }
    } catch (err) {
      sess.message = `正在重试查询扫码结果：${describeError(err)}`;
    } finally {
      sess.busy = false;
    }
  }

  getQrStatus(scode) {
    this.#cleanupExpiredQr();
    const sess = this.qrSessions.get(String(scode ?? ''));
    if (!sess) return { ok: false, error: '二维码已过期或已取消，请重新点击「扫码连接」。' };
    return this.#formatQrView(sess);
  }

  abortQr(scode = '') {
    const keys = scode ? [String(scode)] : [...this.qrSessions.keys()];
    for (const k of keys) {
      const s = this.qrSessions.get(k);
      if (!s) continue;
      if (s.timer) this.timers.clearInterval(s.timer);
      s.secret = '';
      this.qrSessions.delete(k);
    }
  }

  consumeQrCredential(scode) {
    this.#cleanupExpiredQr();
    const sess = this.qrSessions.get(String(scode ?? ''));
    if (!sess || sess.status !== 'success' || !sess.secret) return null;
    return { botId: sess.botId, secret: sess.secret };
  }

  #formatQrView(sess) {
    const deadline = sess.status === 'success' && sess.succeededAt
      ? (sess.succeededAt + QR_CREDENTIAL_HOLD_MS)
      : (sess.startedAt + QR_EXPIRE_MS);
    return {
      ok: true,
      scode: sess.scode,
      svg: sess.svg,
      status: sess.status,
      message: sess.message,
      remainSec: Math.max(0, Math.round((deadline - this.now()) / 1000)),
      botIdMasked: sess.botIdMasked,
    };
  }

  // ------------------------------------------------------------------ 通道增删改与白名单原子操作

  async createChannelFromPanel(input = {}) {
    const payload = { ...input };
    const panelWs = payload.workspace ?? null;
    delete payload.workspace;

    if (!String(payload.botName ?? '').trim()) {
      const { focus, knownBots } = await this.queryFocus(panelWs);
      if (focus.kind === 'bot' && focus.botName) {
        payload.botName = focus.botName;
        if (payload.environment === undefined && focus.environment) {
          payload.environment = focus.environment;
          payload.environmentName = focus.environmentName || focus.environment;
        }
      } else if (Array.isArray(knownBots) && knownBots.length === 1) {
        payload.botName = knownBots[0].name;
        if (payload.environment === undefined && knownBots[0].environment) {
          payload.environment = knownBots[0].environment;
          payload.environmentName = knownBots[0].environmentName || knownBots[0].environment;
        }
      }
    }

    if (!String(payload.name ?? '').trim() && String(payload.botName ?? '').trim()) {
      payload.name = this.#suggestChannelName(payload.botName);
    }

    if (payload.scode) {
      const cred = this.consumeQrCredential(payload.scode);
      if (!cred) return { ok: false, errors: ['扫码凭证已过期，请重新点击「扫码连接」。'] };
      payload.botId = cred.botId;
      payload.secret = cred.secret;
    }

    const res = await this.createChannel(payload);
    if (res.ok && payload.scode) this.abortQr(payload.scode);
    return res;
  }

  async createChannel(input = {}) {
    const { ok, errors, config, secret } = normalizeChannelConfig(input, { isNew: true });
    if (!ok) return { ok: false, errors };

    if ([...this.channels.values()].some((c) => c.config.botId === config.botId)) {
      return { ok: false, errors: ['该企业微信机器人（同一 BotID）已绑定，不可重复建立长连接。'] };
    }

    const bots = await this.#loadKnownBots();
    if (this.stopped) {
      return { ok: false, errors: ['服务已停止'] };
    }
    if ([...this.channels.values()].some((c) => c.config.botId === config.botId)) {
      return { ok: false, errors: ['该企业微信机器人（同一 BotID）已绑定，不可重复建立长连接。'] };
    }
    const knownEnvs = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
    if (config.environment) {
      const canonEnv = resolveCanonicalEnvironment(config.environment, knownEnvs, config.environmentName);
      config.environment = canonEnv.selector;
      config.environmentName = canonEnv.name;
    }
    if (bots.length > 0) {
      const hit = matchKnownOrcaBot(config, bots, this.#matchOpts());
      if (hit.bot) {
        const hitCanon = resolveCanonicalEnvironment(hit.bot.environment, knownEnvs, hit.bot.environmentName);
        config.botName = sliceCodePoints(String(hit.bot.name || config.botName || '').trim(), 80);
        config.environment = hitCanon.selector;
        config.environmentName = hitCanon.name;
        config.orcaBotId = sliceCodePoints(String(hit.bot.id || config.orcaBotId || '').trim(), 120);
        config.orcaBotAgent = sliceCodePoints(String(hit.bot.agent || config.orcaBotAgent || '').trim(), 80);
        config.orcaWorkspaceId = sliceCodePoints(preferFolderWorkspaceId(hit.bot.workspaceId, config.orcaWorkspaceId), 160);
        config.orcaBotPath = sliceCodePoints(stripSelectorPrefix(hit.bot.path || config.orcaBotPath || ''), 512);
      }
    }

    await this.orca.secrets.set(STORE_KEYS.SECRET_PREFIX + config.id, secret);
    if (this.stopped || [...this.channels.values()].some((c) => c.config.botId === config.botId)) {
      await this.orca.secrets.delete(STORE_KEYS.SECRET_PREFIX + config.id).catch(() => {});
      return {
        ok: false,
        errors: [this.stopped ? '服务已停止' : '该企业微信机器人（同一 BotID）已绑定，不可重复建立长连接。'],
      };
    }
    this.#secrets.set(config.id, secret);
    const ch = this.#createChannelObject(config, secret);
    this.channels.set(config.id, ch);
    this.knownBotsCache.at = 0;
    await this.#saveChannelsConfig();
    if (!this.#isChannelAlive(ch)) {
      return { ok: false, errors: ['通道已移除或服务已停止'] };
    }

    const createdBotLabel = formatBotDisplayLabel(config.botName, config.environment, config.environmentName);
    this.logger.info(`[${config.name}] 已创建企微通道 → Orca Bot「${createdBotLabel}」（BotID ${maskToken(config.botId)}）`);
    this.#emitStatusChange();
    await this.connectChannel(config.id);
    return { ok: true, id: config.id };
  }

  async updateChannel(input = {}) {
    const ch = this.channels.get(input?.id);
    if (!ch || !this.#isChannelAlive(ch)) return { ok: false, errors: ['通道不存在'] };
    const runUpdate = () => this.#applyChannelUpdate(ch, input);
    const p = (ch.configUpdateLock || Promise.resolve()).then(runUpdate, runUpdate);
    ch.configUpdateLock = p.catch(() => {});
    return p;
  }

  async #applyChannelUpdate(ch, input = {}) {
    if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道不存在'] };

    const prevBotId = ch.config.botId;
    const prevBotName = ch.config.botName;
    const prevSecret = ch.secret || this.#secrets.get(ch.config.id) || null;
    const prevConfigSnap = { ...ch.config };
    const prevMode = ch.config.sessionMode;
    const prevEffectiveOwner = resolveEffectiveOwnerId(ch.config);
    const prevSyncDesktop = Boolean(ch.config.syncDesktopChat);
    const prevAllowedUsers = [...(ch.config.allowedUsers || [])];

    const { ok, errors, config, secret } = normalizeChannelConfig(input, {
      isNew: false,
      existing: ch.config,
    });
    if (!ok) return { ok: false, errors };

    if ([...this.channels.values()].some((o) => o.config.id !== config.id && o.config.botId === config.botId)) {
      return { ok: false, errors: ['已有另一个机器人绑定了相同的企业微信 BotID。'] };
    }

    const explicitBotInput = (typeof input?.botName === 'string' && Boolean(input.botName.trim()))
      || input?.environment !== undefined;
    const knownEnvsPre = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
    const requestedEnvChanged = !sameEnvironment(prevConfigSnap.environment, config.environment, knownEnvsPre);
    const requestedBotChanged = requestedEnvChanged || prevBotName.toLowerCase() !== config.botName.toLowerCase();
    if (!requestedBotChanged) {
      config.botName = prevBotName;
    }
    const cachedBots = Array.isArray(this.knownBotsCache.bots) ? this.knownBotsCache.bots : [];
    const cachedPrevMissing = explicitBotInput && (
      cachedBots.length === 0 || matchKnownOrcaBot(prevConfigSnap, cachedBots, this.#matchOpts()).kind === 'missing'
    );
    let relinkedFromMissingBot = false;
    let sameUnderlyingBot = !requestedBotChanged;
    let retainedOwnedSessionIds = null;

    if (requestedBotChanged || cachedPrevMissing || (!config.orcaBotId && !config.orcaWorkspaceId && !config.orcaBotPath)) {
      const bots = await this.#loadKnownBots({ force: requestedBotChanged || cachedPrevMissing });
      if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };
      const knownEnvsNow = Array.isArray(this.knownBotsCache.environments) ? this.knownBotsCache.environments : [];
      if (config.environment) {
        const canonEnv = resolveCanonicalEnvironment(config.environment, knownEnvsNow, config.environmentName);
        config.environment = canonEnv.selector;
        config.environmentName = canonEnv.name;
      }
      if (bots.length > 0) {
        const matchOptsNow = this.#matchOpts();
        const prevMatch = matchKnownOrcaBot(prevConfigSnap, bots, matchOptsNow);
        const sameNameRelink = !requestedBotChanged && explicitBotInput && prevMatch.kind === 'missing';
        const lookupConfig = sameNameRelink
          ? { ...config, orcaBotId: '', orcaWorkspaceId: '', orcaBotPath: '' }
          : config;
        const nextMatch = matchKnownOrcaBot(lookupConfig, bots, matchOptsNow);
        if (requestedBotChanged || sameNameRelink) {
          relinkedFromMissingBot = !requestedEnvChanged && prevMatch.kind === 'missing';
          if (requestedEnvChanged || (sameNameRelink && nextMatch.bot)) {
            sameUnderlyingBot = false;
          } else if (prevMatch.bot && nextMatch.bot) {
            const sameId = Boolean(prevMatch.bot.id && nextMatch.bot.id && prevMatch.bot.id === nextMatch.bot.id);
            const sameName = prevMatch.bot.name.toLowerCase() === nextMatch.bot.name.toLowerCase();
            if ((sameId || sameName) && sameEnvironment(prevMatch.bot.environment, nextMatch.bot.environment, knownEnvsNow)) {
              sameUnderlyingBot = true;
            }
          }
        }
        if (nextMatch.bot) {
          const keepSameBotCachedMeta = !requestedEnvChanged && (!requestedBotChanged || sameUnderlyingBot);
          const nextCanon = resolveCanonicalEnvironment(nextMatch.bot.environment, knownEnvsNow, nextMatch.bot.environmentName);
          config.botName = sliceCodePoints(String(nextMatch.bot.name || config.botName || '').trim(), 80);
          config.environment = nextCanon.selector;
          config.environmentName = nextCanon.name;
          config.orcaBotId = sliceCodePoints(String(nextMatch.bot.id || (keepSameBotCachedMeta ? prevConfigSnap.orcaBotId : '') || '').trim(), 120);
          config.orcaBotAgent = sliceCodePoints(String(nextMatch.bot.agent || (keepSameBotCachedMeta ? prevConfigSnap.orcaBotAgent : '') || '').trim(), 80);
          config.orcaWorkspaceId = sliceCodePoints(
            keepSameBotCachedMeta
              ? preferFolderWorkspaceId(nextMatch.bot.workspaceId, prevConfigSnap.orcaWorkspaceId)
              : String(nextMatch.bot.workspaceId || '').trim(),
            160,
          );
          config.orcaBotPath = sliceCodePoints(
            stripSelectorPrefix(nextMatch.bot.path || (keepSameBotCachedMeta ? prevConfigSnap.orcaBotPath : '') || ''),
            512,
          );
        }
        if (!requestedEnvChanged && requestedBotChanged && (relinkedFromMissingBot || sameUnderlyingBot) && input?.prevBotNames === undefined) {
          config.prevBotNames = normalizePrevBotNames(
            [prevBotName, ...(prevConfigSnap.prevBotNames || [])],
            config.botName,
          );
        }
      }
      if (!requestedEnvChanged && relinkedFromMissingBot && !sameUnderlyingBot && ch.sessions.size > 0) {
        const cachedPersistentIds = [...ch.sessions.entries()]
          .filter(([slot, s]) => slot !== STATELESS_SLOT && Boolean(s?.sessionId))
          .map(([, s]) => bareSessionId(s.sessionId))
          .filter(Boolean);
        if (cachedPersistentIds.length > 0) {
          const owned = await collectBotOwnedSessionIds(config.botName, {
            environment: config.environment || '',
            timeoutMs: 5000,
            ...this.#cliOptForChannel({ config }),
          });
          if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };
          if (owned.ok && cachedPersistentIds.some((sid) => owned.sessionIds.has(sid))) {
            retainedOwnedSessionIds = owned.sessionIds;
          }
        }
      }
    }

    if (secret) {
      await this.orca.secrets.set(STORE_KEYS.SECRET_PREFIX + config.id, secret);
      if (!this.#isChannelAlive(ch)) {
        const channelRemoved = Boolean(ch.removed || this.channels.get(config.id) !== ch);
        if (channelRemoved) {
          await this.orca.secrets.delete(STORE_KEYS.SECRET_PREFIX + config.id).catch(() => {});
          this.#secrets.delete(config.id);
        } else if (prevSecret) {
          await this.orca.secrets.set(STORE_KEYS.SECRET_PREFIX + config.id, prevSecret).catch(() => {});
        } else if (!prevConfigSnap.hasSecret) {
          await this.orca.secrets.delete(STORE_KEYS.SECRET_PREFIX + config.id).catch(() => {});
        }
        return { ok: false, errors: [channelRemoved ? '通道已移除' : '服务已停止'] };
      }
      ch.secret = secret;
      this.#secrets.set(config.id, secret);
    }

    ch.config = config;
    ch.configEpoch = (ch.configEpoch || 0) + 1;
    ch.nextHomeProbeAt = 0;
    ch.nextBotHealProbeAt = 0;
    const nextEffectiveOwner = resolveEffectiveOwnerId(config);
    const botNameChanged = prevBotName !== config.botName;
    const botIdentityChanged = !sameUnderlyingBot;
    const modeChanged = prevMode !== config.sessionMode;
    const ownerChanged = prevEffectiveOwner !== nextEffectiveOwner;
    if (botNameChanged && (relinkedFromMissingBot || sameUnderlyingBot)) {
      this.#refreshChannelNotifyMcpOnRename(config.botName, config.environment).catch((err) => {
        this.logger.warn(`[MCP 自愈] 刷新 Bot「${config.botName}」绑定失败：${describeError(err)}`);
      });
    }

    const candidateUids = new Set(prevAllowedUsers);
    for (const t of ch.queue.tasks) {
      if (t?.senderId) candidateUids.add(t.senderId);
    }
    for (const slotKey of ch.sessions.keys()) {
      if (slotKey.startsWith('single:')) candidateUids.add(slotKey.slice(7));
    }
    for (const target of ch.coalescer.activeTargets()) {
      if (target.startsWith('single:')) candidateUids.add(target.slice(7));
    }
    const revokedUsers = [...candidateUids].filter((uid) => uid && !evaluateSenderPermission(config, uid).allowed);

    // 切换通道角色定位、换绑目标 Bot 或变更创建者本人标识时：
    // 递增 sessionEpoch、立即中止受影响在途任务以防旧 Home Chat 结果外发给降权会话，并解绑非目标 Bot 会话槽位
    let sessionsMutated = false;
    if (botIdentityChanged || modeChanged || ownerChanged) {
      ch.sessionEpoch += 1;
      ch.notifiedGateIds.clear();
      ch.sentCards.clear();
      ch.pairingRequests.clear();
      ch.lastWorkersList = [];
      ch.lastWorkersFilter = '';
      const affectedTargets = new Set();
      if (botIdentityChanged || modeChanged) {
        for (const t of ch.queue.tasks) {
          if (t?.chatTarget) affectedTargets.add(t.chatTarget);
        }
        for (const target of ch.coalescer.activeTargets()) {
          affectedTargets.add(target);
        }
      } else if (ownerChanged) {
        if (prevEffectiveOwner) affectedTargets.add(`single:${prevEffectiveOwner}`);
        if (nextEffectiveOwner) affectedTargets.add(`single:${nextEffectiveOwner}`);
      }
      for (const target of affectedTargets) {
        await this.#cancelChatTasksAndCloseStreams(ch, target, {
          isOwner: true,
          stopHint: '🔄 机器人会话模式或权限绑定已变更，本次生成已中止，请重新发送。',
          cancelPendingHint: '🔄 机器人会话模式或权限绑定已变更，排队任务已取消。',
        });
        if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };
      }
      for (const slotKey of [...ch.sessions.keys()]) {
        if (botIdentityChanged) {
          const boundSid = bareSessionId(ch.sessions.get(slotKey)?.sessionId);
          const ownerSlotAffected = ownerChanged && (
            slotKey === `single:${prevEffectiveOwner}` || slotKey === `single:${nextEffectiveOwner}`
          );
          const keepVerifiedSlot = Boolean(
            !modeChanged
            && !ownerSlotAffected
            && slotKey !== STATELESS_SLOT
            && boundSid
            && retainedOwnedSessionIds?.has(boundSid),
          );
          if (!keepVerifiedSlot) {
            ch.sessions.delete(slotKey);
          }
        } else if (slotKey !== STATELESS_SLOT) {
          ch.sessions.delete(slotKey);
        }
      }
      sessionsMutated = true;
    } else if (!prevSyncDesktop && config.syncDesktopChat) {
      // 新开启「同步桌面对话」时，强制以当前最新历史重新打基线，避免把开关开启前的旧桌面聊天记录批量补发到企微
      for (const sess of ch.sessions.values()) {
        if (sess) {
          sess.desktopSyncSeeded = false;
          sess.idlePolls = 0;
          sess.nextPollAt = 0;
        }
      }
      sessionsMutated = true;
    }

    if (revokedUsers.length > 0) {
      const revokeHint = '🔒 你的访问授权已被移除，当前任务已取消。';
      const coalRevoked = await ch.coalescer.cancelBySenders(revokedUsers, { cancelHint: revokeHint });
      if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };
      const qRevoked = ch.queue.cancelTasksBySenders(revokedUsers);
      for (const rt of qRevoked.running) {
        const slotKey = rt.stateless ? STATELESS_SLOT : rt.chatTarget;
        this.#bumpSlotEpoch(ch, slotKey);
        const slot = ch.sessions.get(slotKey);
        if (slot) {
          slot.watchUntil = 0;
          slot.pendingDraft = null;
          sessionsMutated = true;
        }
        if (rt.streamOpen && rt.callbackReqId) {
          rt.streamOpen = false;
          await ch.gateway?.replyStream(rt.callbackReqId, revokeHint, {
            streamId: rt.streamId,
            finish: true,
          }).catch(() => {});
        }
      }
      for (const pt of qRevoked.pending) {
        if (pt.streamOpen && pt.callbackReqId) {
          pt.streamOpen = false;
          await ch.gateway?.replyStream(pt.callbackReqId, revokeHint, {
            streamId: pt.streamId,
            finish: true,
          }).catch(() => {});
        }
      }
      for (const uid of revokedUsers) {
        const dmKey = `single:${uid}`;
        this.#bumpSlotEpoch(ch, dmKey);
        if (ch.sessions.delete(dmKey)) {
          sessionsMutated = true;
        }
      }
      for (const target of coalRevoked.affectedTargets) {
        this.#bumpSlotEpoch(ch, target);
      }
      if (qRevoked.running.length > 0 && ch.queue.pendingCount > 0) {
        this.pumpQueue(ch).catch(() => {});
      }
    }

    if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };
    if (sessionsMutated) {
      await this.#saveChannelSessions(ch);
      if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };
    }

    const allowSet = new Set(config.allowedUsers);
    ch.blockedSenders = ch.blockedSenders.filter((u) => !allowSet.has(u));
    this.knownBotsCache.at = 0;
    await this.#saveChannelsConfig();
    if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };

    if (ch.gateway) {
      ch.gateway.configure({
        label: config.name,
        botId: config.botId,
        secret: ch.secret,
        gatewayUrl: this.settings.gatewayUrl || DEFAULT_WECOM_GATEWAY,
      });
    }

    const credRotated = Boolean(secret) || prevBotId !== config.botId;
    if (credRotated || !ch.gateway) {
      await this.connectChannel(config.id);
    }
    if (!this.#isChannelAlive(ch)) return { ok: false, errors: ['通道已移除或服务已停止'] };
    if (config.sessionMode === SESSION_MODES.PERSONAL && config.syncDesktopChat && ch.gateway?.isOnline) {
      await this.#pollChannelFollowUps(ch).catch(() => {});
    }
    if (this.#isChannelAlive(ch)) this.#emitStatusChange();
    return { ok: true, id: config.id };
  }

  async allowChannelUser(channelId, userId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, errors: ['通道不存在'] };
    const nextUsers = parseUserList([...ch.config.allowedUsers, ...parseUserList(userId)]);
    return this.updateChannel({ id: channelId, allowedUsers: nextUsers });
  }

  async revokeChannelUser(channelId, userId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, errors: ['通道不存在'] };
    const drop = new Set(parseUserList(userId));
    const nextUsers = ch.config.allowedUsers.filter((u) => !drop.has(u));
    const nextOwner = drop.has(ch.config.ownerUserId) ? '' : ch.config.ownerUserId;
    const nextAliases = { ...(ch.config.userAliases || {}) };
    for (const u of drop) delete nextAliases[u];
    return this.updateChannel({
      id: channelId,
      allowedUsers: nextUsers,
      ownerUserId: nextOwner,
      userAliases: nextAliases,
    });
  }

  async setChannelOwner(channelId, userId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, errors: ['通道不存在'] };
    const uid = String(userId ?? '').trim();
    if (!uid) {
      return this.updateChannel({ id: channelId, ownerUserId: '' });
    }
    const nextUsers = parseUserList([...ch.config.allowedUsers, uid]);
    return this.updateChannel({ id: channelId, allowedUsers: nextUsers, ownerUserId: uid });
  }

  async setChannelUserAlias(channelId, userId, rawAlias) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, errors: ['通道不存在'] };
    const uid = String(userId ?? '').trim();
    if (!uid) return { ok: false, errors: ['缺少成员 userid'] };
    const alias = sanitizeUserAlias(rawAlias);
    const nextAliases = { ...(ch.config.userAliases || {}) };
    if (alias) nextAliases[uid] = alias;
    else delete nextAliases[uid];

    const res = await this.updateChannel({ id: channelId, userAliases: nextAliases });
    if (res.ok) {
      const effectiveOwner = resolveEffectiveOwnerId(ch.config);
      const isHomeBoundOwner = ch.config.sessionMode === SESSION_MODES.PERSONAL && uid === effectiveOwner;
      const bound = ch.sessions.get(`single:${uid}`);
      if (!isHomeBoundOwner && bound?.sessionId) {
        const cli = this.#cliForEnvironment(ch.config.environment);
        const tabTitle = `企微 · ${sliceCodePoints(alias || uid, 32)}`;
        const renameArgs = isTerminalSessionSelector(bound.sessionId)
          ? ['terminal', 'rename', '--terminal', bareSessionId(bound.sessionId), '--title', tabTitle, '--json']
          : ['chat', 'rename', '--session', bareSessionId(bound.sessionId), '--name', tabTitle, '--json'];
        Promise.resolve(cli(renameArgs)).catch(() => {});
      }
    }
    return { ...res, alias };
  }

  async sendChannelTestMessage(channelId, { chatTarget = '' } = {}) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
    if (!ch.gateway?.isOnline) {
      return { ok: false, error: `机器人「${ch.config.name}」当前未在线，请先连接企业微信网关` };
    }

    const effectiveOwner = resolveEffectiveOwnerId(ch.config);
    const target = normalizeChatTarget(chatTarget)
      || ch.config.defaultChatTarget
      || ch.lastChatTarget
      || (effectiveOwner ? `single:${effectiveOwner}` : '')
      || (ch.config.allowedUsers.length === 1 ? `single:${ch.config.allowedUsers[0]}` : '');
    if (!target) {
      return {
        ok: false,
        error: '尚无可用的推送目标：请先在企微给该机器人发一条消息，或在设置中填写默认推送目标',
      };
    }

    const bare = bareChatId(target);
    const alias = chatKindOf(target) === 'single' ? String(ch.config.userAliases?.[bare] ?? '').trim() : '';
    const targetDisplay = alias ? `${alias} (${target})` : target;
    const testMd = buildChannelTestMarkdown({
      channelConfig: ch.config,
      targetDisplay,
      nowTs: this.now(),
    });

    const sent = await this.#pushMarkdownToTarget(ch, target, testMd, { taskTag: '连通测试' });
    if (!sent.ok) {
      return { ok: false, error: scrubSecrets(sent.error || '发送测试消息失败') };
    }
    this.logger.info(`[${ch.config.name}] 测试消息已发送至 ${targetDisplay}`);
    return {
      ok: true,
      chatTarget: target,
      message: `测试消息已送达 ${alias || target}`,
    };
  }

  async removeChannel(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, errors: ['通道不存在'] };
    ch.removed = true;
    ch.configEpoch = (ch.configEpoch || 0) + 1;
    ch.sessionEpoch += 1;
    ch.notifiedGateIds.clear();
    ch.sentCards.clear();
    ch.pairingRequests.clear();
    ch.lastWorkersList = [];
    ch.lastWorkersFilter = '';
    ch.coalescer?.dropAll();
    try { ch.queue?.abortInFlight('plugin_stop'); } catch { /* ignore */ }
    try { ch.gateway?.stop(); } catch { /* ignore */ }
    ch.gateway = null;
    this.#cancelChannelPendingPersists(channelId);
    const channelInboxDir = resolveScopedMediaDir(this.mediaInboxRoot, channelId, '');
    const channelOutboxDir = resolveScopedMediaDir(
      path.join(path.dirname(this.mediaInboxRoot), 'outbox'),
      channelId,
      '',
    );
    await Promise.all([
      this.orca.secrets.delete(STORE_KEYS.SECRET_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.QUEUE_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.DEDUPE_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.QUOTES_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.SESSIONS_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.LAST_TARGET_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.RECENT_TARGETS_PREFIX + channelId).catch(() => {}),
      fsp.rm(channelInboxDir, { recursive: true, force: true }).catch(() => {}),
      fsp.rm(channelOutboxDir, { recursive: true, force: true }).catch(() => {}),
    ]);
    this.#secrets.delete(channelId);
    this.channels.delete(channelId);
    await this.#saveChannelsConfig();
    this.logger.info(`[${ch.config.name}] 已移除通道并销毁本地密钥、会话缓存与附件目录。`);
    this.#emitStatusChange();
    return { ok: true };
  }

  async verifyChannelBot(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
    await this.#syncChannelBotIdentity(ch, { forceList: true, allowSessionProbe: true });
    const res = await checkOrcaBotHealth({
      botName: ch.config.botName,
      environment: ch.config.environment || '',
      environmentName: ch.config.environmentName || '',
      ...this.#cliOptForChannel(ch),
    });
    const text = res.message || res.error || (res.ok ? '直连检测通过' : '直连检测未通过');
    this.logger[res.ok ? 'info' : 'warn'](`[${ch.config.name}] ${text}`);
    return { ok: res.ok, message: text, chatCount: res.chatCount ?? 0, botName: ch.config.botName, environment: ch.config.environment || '' };
  }

  async verifyGlobalCli() {
    const cliOpt = this.runCli ? { runCli: this.runCli } : {};
    const list = await listAllOrcaBots(cliOpt);
    if (!list.ok) {
      const msg = list.error || '未找到本机 orca / orca-ide CLI，请确认 Orca 正在运行';
      this.logger.warn(`[CLI 检测] ${msg}`);
      return { ok: false, botCount: 0, checkedChannels: 0, missingBots: [], message: msg };
    }

    const enrichedBots = await this.#enrichKnownBotsWithWorkspaceList(list.bots, list.environments);
    const freshBots = this.#storeKnownBots(enrichedBots, {
      environments: list.environments,
      loadedEnvironments: list.loadedEnvironments,
      failedEnvironments: list.failedEnvironments,
    });
    if (freshBots.length > 0 && this.channels.size > 0) {
      await this.#reconcileAllChannelsWithKnownBots({
        knownBots: freshBots,
        allowSessionProbe: true,
      });
    }

    const knownEnvs = Array.isArray(list.environments) ? list.environments : [];
    const seenTargets = new Set();
    const missingBots = [];
    for (const ch of this.channels.values()) {
      const botName = String(ch?.config?.botName || '').trim();
      const env = normalizeEnvironmentSelector(ch?.config?.environment);
      if (!botName) continue;
      const targetKey = `${env.toLowerCase()}\u0000${botName.toLowerCase()}`;
      if (seenTargets.has(targetKey)) continue;
      seenTargets.add(targetKey);
      const hit = list.bots.some(
        (b) => String(b?.name || '').toLowerCase() === botName.toLowerCase()
          && sameEnvironment(b?.environment, env, knownEnvs),
      );
      if (hit) continue;
      const probe = await checkOrcaBotHealth({
        botName,
        environment: env,
        environmentName: ch.config.environmentName || '',
        ...this.#cliOptForChannel(ch),
      });
      if (!probe.ok) {
        missingBots.push(formatBotDisplayLabel(botName, env, ch.config.environmentName));
      }
    }

    const remoteEnvCount = knownEnvs.length;
    const remoteNote = remoteEnvCount > 0 ? `，含 ${remoteEnvCount} 个配对远端环境` : '';
    if (missingBots.length > 0) {
      const msg = `本机 CLI 可用（识别到 ${list.bots.length} 个 Bot${remoteNote}），但未找到或无法连通已绑定的 Bot：${missingBots.join('、')}`;
      this.logger.warn(`[CLI 检测] ${msg}`);
      return {
        ok: false,
        botCount: list.bots.length,
        checkedChannels: this.channels.size,
        missingBots,
        message: msg,
      };
    }

    const msg = this.channels.size > 0
      ? `Orca CLI 直连正常（已识别 ${list.bots.length} 个 Bot${remoteNote}，已绑定的 ${this.channels.size} 个机器人全部就绪）`
      : `Orca CLI 直连正常（已识别 ${list.bots.length} 个 Bot${remoteNote}）`;
    this.logger.info(`[CLI 检测] ${msg}`);
    return {
      ok: true,
      botCount: list.bots.length,
      checkedChannels: this.channels.size,
      missingBots: [],
      message: msg,
    };
  }

  async clearChannelQueue(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
    ch.sessionEpoch += 1;
    let bufferedCleared = 0;
    for (const chatTarget of ch.coalescer.activeTargets()) {
      const res = await ch.coalescer.cancelByTarget(chatTarget, {
        isOwner: true,
        cancelHint: '⏹️ 队列已从桌面面板清空。',
      });
      bufferedCleared += res.cancelledCount;
    }
    const dropped = ch.queue.clearAll();
    let touched = false;
    for (const t of dropped) {
      if (t.status === 'running') {
        const slot = ch.sessions.get(t.stateless ? STATELESS_SLOT : t.chatTarget);
        if (slot) {
          slot.watchUntil = 0;
          slot.pendingDraft = null;
          touched = true;
        }
      }
    }
    if (touched) {
      await this.#saveChannelSessions(ch);
    }
    this.#emitStatusChange();
    const totalCleared = dropped.length + bufferedCleared;
    return {
      ok: true,
      cleared: totalCleared,
      message: totalCleared > 0 ? `已清空 ${totalCleared} 条排队/执行中任务` : '队列本来就是空的',
    };
  }

  async mountChannelNotifyMcp(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
    if (isRemoteEnvironment(ch.config.environment)) {
      const envLabel = ch.config.environmentName || ch.config.environment;
      const msg = `当前通道绑定的是远端机器「${envLabel}」上的 Bot，wecom_notify 依赖本机 127.0.0.1 回环端口，暂不支持跨机器挂载；如需定时主动通知，请将 WeCom Bot 插件直接安装到该远端机器的 Orca 上。`;
      this.logger.warn(`[${ch.config.name}] ${msg}`);
      return { ok: false, error: msg };
    }
    await this.#syncChannelBotIdentity(ch, { forceList: true, allowSessionProbe: true });
    await this.#ensureMcpScript();
    const res = await mountNotifyMcp({
      botName: ch.config.botName,
      mcpScriptPath: installedMcpPath(),
      ...(this.runCli ? { runCli: this.runCli } : {}),
    });
    if (!res.ok) {
      this.logger.warn(`[${ch.config.name}] 挂载主动通知 MCP 失败：${scrubSecrets(res.error)}`);
      return { ok: false, error: res.error };
    }
    const verb = res.action === 'updated' ? '已刷新' : (res.action === 'already_exists' ? '已就绪' : '已挂载');
    const message = `${verb}主动通知工具 wecom_notify（Bot「${res.botName}」可在定时任务中主动向企微推送消息）`;
    this.logger.info(`[${ch.config.name}] ${message}`);
    return { ok: true, action: res.action, message };
  }

  // ------------------------------------------------------------------ 面板快照与 RPC 分发

  async buildSnapshot(panelWs = null, { includeLogs = false } = {}) {
    const { focus, knownBotNames, knownBots: knownBotViews, environments } = await this.queryFocus(panelWs);
    const rawKnownBots = Array.isArray(this.knownBotsCache.bots) ? this.knownBotsCache.bots : [];
    const matchOpts = this.#matchOpts();
    const channelViews = [...this.channels.values()].map(
      (ch) => buildChannelSnapshotView(ch, { knownBots: rawKnownBots, ...matchOpts }),
    );
    const onlineCount = channelViews.filter((c) => c.state === GATEWAY_STATE.ONLINE).length;

    return {
      version: PLUGIN_VERSION,
      focus,
      knownBotNames,
      knownBots: knownBotViews,
      environments,
      onlineCount,
      totalCount: channelViews.length,
      channels: channelViews,
      notifyPort: this.notifyServer?.port ?? null,
      mcpScriptPath: (() => { try { return installedMcpPath(); } catch { return ''; } })(),
      settings: { ...this.settings },
      logs: includeLogs ? this.logger.recent(50) : [],
    };
  }

  async dispatchPanelRpc(method, input = {}) {
    switch (method) {
      case 'wecom-bot.snapshot':
        return clonePlain(await this.buildSnapshot(input?.workspace ?? null, {
          includeLogs: Boolean(input?.includeLogs),
        }));
      case 'wecom-bot.focus':
        return clonePlain(await this.queryFocus(input?.workspace ?? null));
      case 'wecom-bot.logs':
        return { logs: this.logger.recent(50) };
      case 'wecom-bot.qr.begin':
        return clonePlain(await this.beginQr());
      case 'wecom-bot.qr.status':
        return clonePlain(this.getQrStatus(input?.scode));
      case 'wecom-bot.qr.abort':
        this.abortQr(input?.scode);
        return { ok: true };
      case 'wecom-bot.channel.create':
        return clonePlain(await this.createChannelFromPanel(input));
      case 'wecom-bot.channel.update':
        return clonePlain(await this.updateChannel(input));
      case 'wecom-bot.channel.allowUser':
        return clonePlain(await this.allowChannelUser(input?.id, input?.userId));
      case 'wecom-bot.channel.revokeUser':
        return clonePlain(await this.revokeChannelUser(input?.id, input?.userId));
      case 'wecom-bot.channel.setOwner':
        return clonePlain(await this.setChannelOwner(input?.id, input?.userId));
      case 'wecom-bot.channel.setUserAlias':
        return clonePlain(await this.setChannelUserAlias(input?.id, input?.userId, input?.alias));
      case 'wecom-bot.channel.sendTest':
        return clonePlain(await this.sendChannelTestMessage(input?.id, { chatTarget: input?.chatTarget }));
      case 'wecom-bot.channel.remove':
        return clonePlain(await this.removeChannel(input?.id));
      case 'wecom-bot.channel.connect':
        return clonePlain(await this.connectChannel(input?.id));
      case 'wecom-bot.channel.disconnect':
        return clonePlain(this.disconnectChannel(input?.id));
      case 'wecom-bot.channel.verify':
        return clonePlain(await this.verifyChannelBot(input?.id));
      case 'wecom-bot.channel.clearQueue':
        return clonePlain(await this.clearChannelQueue(input?.id));
      case 'wecom-bot.channel.mountMcp':
        return clonePlain(await this.mountChannelNotifyMcp(input?.id));
      case 'wecom-bot.runtime.verifyCli':
        return clonePlain(await this.verifyGlobalCli());
      case 'wecom-bot.runtime.reloadGateway': {
        const settings = await this.reloadRuntimeSettings('重连企业微信网关', { skipGatewayRebind: true });
        let count = 0;
        for (const ch of this.channels.values()) {
          if (!ch.config.hasSecret && !ch.secret) continue;
          this.disconnectChannel(ch.config.id);
          await this.connectChannel(ch.config.id).catch(() => {});
          count += 1;
        }
        return { ok: true, reconnected: count, gatewayUrl: settings.gatewayUrl || DEFAULT_WECOM_GATEWAY };
      }
      default:
        throw new Error(`未知的面板请求：${method}`);
    }
  }

  #emitStatusChange() {
    const { online, total, statusPayload } = buildStatusSummary(this.channels.values(), {
      showStatusBar: this.settings.showStatusBar !== false,
    });
    try {
      this.orca?.panels?.post?.('wecom-bot.changed', { online, total });
    } catch { /* ignore */ }
    try {
      const p = this.orca?.host?.call?.('statusBar.update', statusPayload);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* ignore */ }
  }

  async openSidebarPanel() {
    const hintKey = String(this.orca?.pluginId ?? this.orca?.pluginKey ?? '').trim();
    const cachedKey = (hintKey && hintKey.includes('.')) ? hintKey : this.resolvedPluginKey;
    const res = await openPluginPanel({
      pluginKey: cachedKey,
      pluginId: 'wecom-bot',
      panelId: 'main',
      pluginRoot: path.resolve(__dirname, '..'),
      ...(this.runCli ? { runCli: this.runCli } : {}),
    });
    if (res.pluginKey) this.resolvedPluginKey = res.pluginKey;
    if (!res.ok) {
      this.notifyHost('请先选择一个 Bot 或工作区', 'Orca 仅在左侧选中某个 Bot 或工作区时展示右侧插件面板；选中后点击即可展开。');
    }
    return res;
  }

  notifyHost(title, body) {
    try {
      const p = this.orca?.host?.call?.('notifications.show', {
        title: title ? `WeCom Bot · ${title}` : 'WeCom Bot',
        body: scrubSecrets(body, [...this.#secrets.values()]),
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Orca 插件入口导出
// ---------------------------------------------------------------------------

let ACTIVE_SERVICE = null;

export default async function activate(orca) {
  const service = new WeComBotService({ orca });
  ACTIVE_SERVICE = service;

  const rpcMethods = [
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
  ];

  for (const method of rpcMethods) {
    orca.panels.handle(method, async (input) => service.dispatchPanelRpc(method, input ?? {}));
  }

  try {
    orca.commands.register('wecom-bot.openPanel', async () => service.openSidebarPanel());
    orca.commands.register('wecom-bot.verifyCli', async () => {
      const res = await service.verifyGlobalCli();
      service.notifyHost(res.ok ? 'CLI 检测通过' : 'CLI 检测未通过', res.message);
      return res.message;
    });
    orca.commands.register('wecom-bot.reconnect', async () => {
      const res = await service.dispatchPanelRpc('wecom-bot.runtime.reloadGateway');
      const count = Number(res?.reconnected || 0);
      const msg = count > 0 ? `已触发重连 ${count} 个企业微信机器人` : '当前尚未绑定任何企业微信机器人';
      service.notifyHost('重连企业微信', msg);
      return msg;
    });
    orca.commands.register('wecom-bot.disconnect', async () => {
      const ids = [...service.channels.keys()];
      for (const id of ids) service.disconnectChannel(id);
      const msg = ids.length > 0 ? `已断开 ${ids.length} 个企业微信机器人` : '当前尚未绑定任何企业微信机器人';
      service.notifyHost('已断开连接', msg);
      return msg;
    });
  } catch (err) {
    service.logger.warn(`注册命令异常：${describeError(err)}`);
  }

  try {
    await service.start();
  } catch (err) {
    service.logger.error(`WeCom Bot 启动异常：${describeError(err)}`);
  }
  return service;
}

export function deactivate() {
  const svc = ACTIVE_SERVICE;
  ACTIVE_SERVICE = null;
  return svc ? svc.stop().catch(() => {}) : Promise.resolve();
}
