// WeCom Bot (orca-wecom-bot) 核心插件 Worker：
//   - 以「每个 Orca Bot 拥有独立企业微信通道（Channel）」为核心模型，零 Webhook、零云端依赖
//   - 结合 workspace.readContext 自动聚焦当前 Bot：手机扫码确认即自动绑定上线（扫码即连）
//   - 每个通道独立维护自己的成员白名单（默认严格拦截 + 面板胶囊式一键放行/移除）与默认主动通知目标
//   - 本机 Orca CLI 原生直连：持久多轮会话 + 单次无状态（/once）+ 企微 stream 原位流式回复 + 子 Worker 异步回报自动续推

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RingLogger, clampInt, clonePlain, describeError, formatTimeHMS,
  maskToken, newChannelId, newFrameReqId, normalizeChatTarget, normalizeUserAliases,
  parseUserList, sanitizeUserAlias, scrubSecrets, splitStreamAndContinuation,
} from './sanitize.mjs';
import {
  enrichInboundMediaQuote, extractOutboundMediaDirectives,
  prepareOutboundLocalMedia, pruneStaleInboxFiles,
  resolveInboundMessageContent, resolveMediaInboxRoot,
} from './wecom-media.mjs';
import {
  QR_EXPIRE_MS, QR_POLL_MS, createQrSession, queryQrSession, renderQrSvg,
} from './qr-svg.mjs';
import {
  DEFAULT_WECOM_GATEWAY, GATEWAY_STATE, Http1WebSocket, WECOM_STREAM_BYTE_LIMIT,
  WeComGatewayClient, gatewayStateLabel,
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
  createOrcaCliExecutor, detectAsyncFollowUp, inspectWorktreesMarkdown, listOrcaBots,
  mountNotifyMcp, openPluginPanel, resolveBotHomeSession, resolveFocusedTarget, runBotTurn,
} from './orca-bridge.mjs';

export const PLUGIN_VERSION = '0.1.0';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SESSION_MODES = Object.freeze({
  SHARED: 'shared',
  PERSONAL: 'personal',
  STATELESS: 'stateless',
  PERSISTENT: 'personal',
});

export const STATELESS_SLOT = '__stateless__';

export function normalizeSessionMode(raw, fallback = SESSION_MODES.SHARED) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'stateless') return SESSION_MODES.STATELESS;
  if (v === 'personal' || v === 'persistent') return SESSION_MODES.PERSONAL;
  if (v === 'shared') return SESSION_MODES.SHARED;
  return fallback;
}

export function resolveEffectiveOwnerId(config) {
  const explicit = String(config?.ownerUserId ?? '').trim();
  if (explicit) return explicit;
  if (
    config?.sessionMode === SESSION_MODES.PERSONAL
    && config?.strictAllowlist !== false
    && Array.isArray(config?.allowedUsers)
    && config.allowedUsers.length === 1
  ) {
    return config.allowedUsers[0];
  }
  return '';
}

export const STORE_KEYS = Object.freeze({
  CHANNELS: 'wecomBot.channels',
  QUEUE_PREFIX: 'wecomBot.queue.',
  DEDUPE_PREFIX: 'wecomBot.dedupe.',
  QUOTES_PREFIX: 'wecomBot.quotes.',
  SESSIONS_PREFIX: 'wecomBot.sessions.',
  LAST_TARGET_PREFIX: 'wecomBot.lastTarget.',
  RECENT_TARGETS_PREFIX: 'wecomBot.recentTargets.',
  SECRET_PREFIX: 'wecomBot.secret.',
});

export const STREAM_SAFE_WINDOW_MS = 5 * 60 * 1000;
export const STREAM_CLOSE_HINT_MAX_MS = 355 * 1000;
export const QR_CREDENTIAL_HOLD_MS = 10 * 60 * 1000;
export const FOLLOWUP_INTERVAL_MS = 2500;
export const FOLLOWUP_WATCH_WINDOW_MS = 60 * 60 * 1000;
export const FOLLOWUP_STABLE_MS = 3500;

export const RUNTIME_DEFAULTS = Object.freeze({
  gatewayUrl: '',
  requestTimeoutSec: 900,
  concurrency: 1,
  notifyPort: 0,
  showStatusBar: true,
});

export const UNSUPPORTED_MSG_HINT = '当前暂不支持该消息类型（目前已支持文本、图片、文件、图文混排及语音消息）。';

export function validateGatewayUrl(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  if (!/^wss?:\/\//i.test(v)) return '网关地址必须以 ws:// 或 wss:// 开头';
  try { new URL(v); return null; } catch { return '网关地址不是有效的 URL'; }
}

export function normalizeRuntimeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const gw = typeof src.gatewayUrl === 'string' ? src.gatewayUrl.trim() : '';
  return {
    gatewayUrl: validateGatewayUrl(gw) ? '' : gw,
    requestTimeoutSec: clampInt(src.requestTimeoutSec, 60, 14_400, RUNTIME_DEFAULTS.requestTimeoutSec),
    concurrency: clampInt(src.concurrency, 1, 5, RUNTIME_DEFAULTS.concurrency),
    notifyPort: clampInt(src.notifyPort, 0, 65_535, RUNTIME_DEFAULTS.notifyPort),
    showStatusBar: src.showStatusBar !== false,
  };
}

export function extractChatTarget(body) {
  if (!body || typeof body !== 'object') return '';
  const chatType = String(body.chattype ?? '').toLowerCase();
  const chatId = typeof body.chatid === 'string' ? body.chatid.trim() : '';
  if (chatType === 'group' || (chatId && chatType !== 'single')) {
    return chatId ? `group:${chatId}` : '';
  }
  const userId = String(body.from?.userid ?? body.userid ?? '').trim();
  return userId ? `single:${userId}` : '';
}

export function bareChatId(chatTarget) {
  const s = String(chatTarget ?? '');
  const idx = s.indexOf(':');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export function chatKindOf(chatTarget) {
  return String(chatTarget ?? '').startsWith('group:') ? 'group' : 'single';
}

export function verifyGroupTargetBot({ chatTarget, body, expectedBotId }) {
  if (chatKindOf(chatTarget) !== 'group') return 'ok';
  const expected = String(expectedBotId ?? '').trim();
  const actual = String(body?.aibotid ?? '').trim();
  if (!expected || !actual) return 'missing';
  return expected === actual ? 'ok' : 'mismatch';
}

export function parseInboundSlash(rawText) {
  const stripped = String(rawText ?? '').trim().replace(/^(?:@[^\s]+\s+)+/, '').trim();
  if (!stripped.startsWith('/')) return null;
  if (/^\/(?:new|clear|reset)(?:\s+.*)?$/i.test(stripped)) return { kind: 'reset' };
  if (/^\/(?:stop|abort|cancel)(?:\s+.*)?$/i.test(stripped)) return { kind: 'stop' };
  if (/^\/help(?:\s+.*)?$/i.test(stripped)) return { kind: 'help' };
  const ps = /^\/ps(?:\s+(.*))?$/i.exec(stripped);
  if (ps) return { kind: 'ps', arg: String(ps[1] ?? '').trim() };
  const send = /^\/send(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (send) return { kind: 'send', filePath: String(send[1] ?? '').trim() };
  const once = /^\/once(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (once) return { kind: 'once', prompt: String(once[1] ?? '').trim() };
  return null;
}

export function buildHelpMarkdown({ sessionMode = SESSION_MODES.SHARED, canUseOwnerTools = false } = {}) {
  const modeLabel = sessionMode === SESSION_MODES.PERSONAL
    ? '个人分身'
    : (sessionMode === SESSION_MODES.STATELESS ? '单次问答' : '对外 / 群助手');
  const lines = [
    `### 💡 企业微信对话指令速查（当前模式：${modeLabel}）`,
    '- **多轮对话 & 多模态**：直接发送文字、图片、文件、图文混排或语音即可；长按历史消息点「引用」可带上下文追问。',
    '- `/stop`（或 `/abort`）：立即中止当前会话正在执行或排队中的任务。',
    '- `/new`（或 `/clear`）：重置当前会话上下文，下一条消息开启全新对话。',
    '- `/once <问题>`：在独立无状态槽位单次执行，不污染当前持久会话。',
  ];
  if (canUseOwnerTools) {
    lines.push(
      '- `/ps`：查看本机 Orca 活跃 Worktree、终端与排队进度（仅本人单聊）。',
      '- `/send <本机文件绝对路径>`：将本机图片或文件分片上传并发送到当前私聊（仅本人单聊）。',
    );
  }
  lines.push('- `/help`：显示本帮助说明。');
  return lines.join('\n');
}

export function parseTemplateCardEvent(body) {
  const evRoot = (body?.event && typeof body.event === 'object') ? body.event : {};
  const eventType = String(evRoot.eventtype ?? body?.eventtype ?? '').trim().toLowerCase();
  const detail = (evRoot.template_card_event && typeof evRoot.template_card_event === 'object')
    ? evRoot.template_card_event
    : evRoot;

  const cardType = String(detail.card_type ?? detail.cardtype ?? evRoot.card_type ?? '').trim();
  const eventKey = String(detail.event_key ?? detail.eventkey ?? evRoot.event_key ?? '').trim();
  const taskId = String(detail.task_id ?? detail.taskid ?? evRoot.task_id ?? '').trim();

  const rawSelected = Array.isArray(detail.selected_items?.selected_item)
    ? detail.selected_items.selected_item
    : (Array.isArray(detail.selected_items) ? detail.selected_items : []);

  const selectedItems = [];
  for (const item of rawSelected) {
    if (!item || typeof item !== 'object') continue;
    const questionKey = String(item.question_key ?? item.questionkey ?? '').trim();
    const rawIds = Array.isArray(item.option_ids?.option_id)
      ? item.option_ids.option_id
      : (Array.isArray(item.option_ids)
        ? item.option_ids
        : (Array.isArray(item.optionids?.optionid) ? item.optionids.optionid : []));
    const optionIds = rawIds.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (questionKey || optionIds.length > 0) {
      selectedItems.push({ questionKey, optionIds });
    }
  }

  return { eventType, cardType, eventKey, taskId, selectedItems };
}

export function buildClickedTemplateCardUpdate(originalCard, {
  cardType = '',
  taskId = '',
  eventKey = '',
  selectedItems = [],
} = {}) {
  const selectedMap = new Map();
  for (const item of selectedItems) {
    if (item.questionKey) selectedMap.set(item.questionKey, item.optionIds);
  }

  if (originalCard && typeof originalCard === 'object') {
    const updated = clonePlain(originalCard);
    if (taskId && !updated.task_id) updated.task_id = taskId;
    const cardTitle = String(
      updated.main_title?.title ?? updated.sub_title_text ?? updated.emphasis_content?.title ?? '',
    ).trim();

    let clickedLabel = '';
    if (Array.isArray(updated.button_list)) {
      for (const btn of updated.button_list) {
        if (!btn || typeof btn !== 'object') continue;
        if (eventKey && String(btn.key ?? '') === eventKey) {
          clickedLabel = String(btn.text ?? '').trim();
          const base = clickedLabel.replace(/^✓\s*/, '');
          btn.text = `✓ ${base}`.slice(0, 24);
        }
      }
    }
    if (updated.submit_button && typeof updated.submit_button === 'object') {
      if (!eventKey || String(updated.submit_button.key ?? '') === eventKey) {
        if (!clickedLabel) clickedLabel = String(updated.submit_button.text ?? '').trim();
        const base = (clickedLabel || '已提交').replace(/^✓\s*/, '');
        updated.submit_button.text = `✓ ${base}`.slice(0, 24);
      }
    }
    if (!clickedLabel && Array.isArray(updated.action_menu?.action_list)) {
      const hit = updated.action_menu.action_list.find((a) => String(a?.key ?? '') === eventKey);
      if (hit?.text) clickedLabel = String(hit.text).trim();
    }

    const optionLabels = [];
    const applySelectLock = (sel) => {
      if (!sel || typeof sel !== 'object') return;
      sel.disable = true;
      const chosen = selectedMap.get(String(sel.question_key ?? ''));
      if (chosen && chosen.length > 0) {
        sel.selected_id = chosen[0];
        const opt = Array.isArray(sel.option_list)
          ? sel.option_list.find((o) => String(o?.id ?? '') === chosen[0])
          : null;
        optionLabels.push(`${sel.title || sel.question_key}: ${opt?.text || chosen[0]}`);
      }
    };

    if (updated.button_selection) applySelectLock(updated.button_selection);
    if (Array.isArray(updated.select_list)) {
      for (const sel of updated.select_list) applySelectLock(sel);
    }
    if (updated.checkbox && typeof updated.checkbox === 'object') {
      updated.checkbox.disable = true;
      const chosen = selectedMap.get(String(updated.checkbox.question_key ?? ''))
        || (selectedItems[0]?.optionIds ?? []);
      if (Array.isArray(updated.checkbox.option_list) && chosen.length > 0) {
        const chosenSet = new Set(chosen);
        const pickedTexts = [];
        for (const opt of updated.checkbox.option_list) {
          if (!opt || typeof opt !== 'object') continue;
          opt.is_checked = chosenSet.has(String(opt.id ?? ''));
          if (opt.is_checked) pickedTexts.push(opt.text || opt.id);
        }
        if (pickedTexts.length > 0) {
          optionLabels.push(`已选: ${pickedTexts.join('、')}`);
        }
      }
    }

    return {
      card: updated,
      cardTitle,
      clickedLabel: clickedLabel || eventKey,
      optionLabels,
    };
  }

  const fallbackOptionLabels = selectedItems.map(
    (s) => `${s.questionKey || '选项'}: ${s.optionIds.join(', ')}`,
  );
  const fallbackCard = {
    card_type: 'button_interaction',
    main_title: {
      title: '已收到卡片交互指令',
      desc: eventKey ? `触发动作：${eventKey}` : '正在交由 Orca Bot 处理…',
    },
    ...(taskId ? { task_id: taskId } : {}),
    button_list: [
      {
        text: '✓ 已受理，处理中',
        style: 1,
        key: eventKey || 'ack',
      },
    ],
  };
  return {
    card: fallbackCard,
    cardTitle: '',
    clickedLabel: eventKey || cardType || '卡片提交',
    optionLabels: fallbackOptionLabels,
  };
}

export function formatQueueReceipt(aheadCount) {
  return aheadCount > 0
    ? `已收到，排队等待中（前面还有 ${aheadCount} 条）…`
    : '已收到，正在处理…';
}

export function normalizeChannelConfig(input, { isNew = false, existing = null } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = [];

  const botId = String(src.botId ?? existing?.botId ?? '').trim();
  const botName = String(src.botName ?? existing?.botName ?? '').trim().slice(0, 80);
  const rawName = typeof src.name === 'string' ? src.name.trim() : '';
  const name = (rawName || String(existing?.name ?? '').trim() || botName).slice(0, 60);

  const fallbackMode = existing
    ? normalizeSessionMode(existing.sessionMode, SESSION_MODES.SHARED)
    : SESSION_MODES.SHARED;
  const sessionMode = normalizeSessionMode(src.sessionMode, fallbackMode);

  const strictAllowlist = typeof src.strictAllowlist === 'boolean'
    ? src.strictAllowlist
    : (typeof existing?.strictAllowlist === 'boolean' ? existing.strictAllowlist : true);

  const allowedUsers = src.allowedUsers !== undefined
    ? parseUserList(src.allowedUsers)
    : parseUserList(existing?.allowedUsers ?? []);

  const rawOwner = src.ownerUserId !== undefined
    ? String(src.ownerUserId ?? '').trim()
    : String(existing?.ownerUserId ?? '').trim();
  const ownerUserId = (rawOwner && (allowedUsers.includes(rawOwner) || !strictAllowlist))
    ? rawOwner
    : '';

  const defaultChatTarget = src.defaultChatTarget !== undefined
    ? normalizeChatTarget(src.defaultChatTarget)
    : normalizeChatTarget(existing?.defaultChatTarget ?? '');

  const syncDesktopChat = typeof src.syncDesktopChat === 'boolean'
    ? src.syncDesktopChat
    : Boolean(existing?.syncDesktopChat);

  const userAliases = src.userAliases !== undefined
    ? normalizeUserAliases(src.userAliases)
    : normalizeUserAliases(existing?.userAliases);

  const secret = typeof src.secret === 'string' ? src.secret.trim() : '';

  if (!botName) errors.push('未识别到要绑定的 Orca Bot，请先在 Orca 左侧打开目标 Bot 页面。');
  if (!name) errors.push('机器人名称不能为空。');
  if (!botId) errors.push('缺少企业微信机器人 BotID。');
  if (isNew && !secret) errors.push('缺少企业微信机器人 Secret。');

  const nowIso = new Date().toISOString();
  const config = {
    id: src.id || existing?.id || newChannelId(),
    name,
    botName,
    botId,
    sessionMode,
    strictAllowlist,
    allowedUsers,
    ownerUserId,
    userAliases,
    defaultChatTarget,
    syncDesktopChat,
    hasSecret: Boolean(secret || existing?.hasSecret),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  return { ok: errors.length === 0, errors, config, secret };
}

// ---------------------------------------------------------------------------
// 核心 Worker 服务
// ---------------------------------------------------------------------------

export class WeComBotService {
  #secrets = new Map();

  constructor(deps = {}) {
    this.orca = deps.orca;
    this.WebSocketImpl = deps.WebSocketImpl ?? Http1WebSocket;
    this.now = deps.now ?? (() => Date.now());
    this.runCli = deps.runCli ?? null;
    this.qrApi = deps.qrApi ?? { createQrSession, queryQrSession };
    this.mediaFetch = deps.mediaFetch ?? null;
    this.mediaInboxRoot = deps.mediaInboxRoot ?? resolveMediaInboxRoot();
    this.mcpSourcePath = deps.mcpSourcePath ?? path.join(__dirname, '..', 'mcp', 'notify-mcp.mjs');

    this.streamSafeWindowMs = deps.streamSafeWindowMs ?? STREAM_SAFE_WINDOW_MS;
    this.waitSliceSec = deps.waitSliceSec ?? 60;
    this.streamPollMs = deps.streamPollMs ?? 2200;
    this.streamPushGapMs = deps.streamPushGapMs ?? 1100;
    this.followUpIntervalMs = deps.followUpIntervalMs ?? FOLLOWUP_INTERVAL_MS;
    this.followUpWatchWindowMs = deps.followUpWatchWindowMs ?? FOLLOWUP_WATCH_WINDOW_MS;
    this.followUpStableMs = deps.followUpStableMs ?? FOLLOWUP_STABLE_MS;
    this.botCacheTtlMs = deps.botCacheTtlMs ?? 10_000;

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
    this.knownBotsCache = { at: 0, bots: [] };
    this.resolvedPluginKey = '';
    this.settings = { ...RUNTIME_DEFAULTS };
    this.settingsSub = null;
    this.notifyServer = null;
    this.dispatchTimer = null;
    this.followUpTimer = null;
    this.housekeepTimer = null;
    this.followUpBusy = false;
    this.stopped = false;
  }

  // ------------------------------------------------------------------ 生命周期

  async start() {
    this.settings = normalizeRuntimeSettings(await this.#loadRuntimeSettings());
    await this.#restoreChannels();
    await this.#bootNotifyServer();
    await this.#ensureMcpScript();

    for (const ch of this.channels.values()) {
      if (ch.config.hasSecret) {
        this.connectChannel(ch.config.id).catch(() => {});
      }
    }

    this.dispatchTimer = this.timers.setInterval(() => {
      for (const ch of this.channels.values()) {
        if (ch.queue.pendingCount > 0 && ch.gateway?.isOnline) {
          this.pumpQueue(ch).catch((e) => this.logger.error(`[${ch.config.name}] 队列调度异常：${describeError(e)}`));
        }
      }
    }, 1000);
    this.dispatchTimer?.unref?.();

    if (this.followUpIntervalMs > 0) {
      this.followUpTimer = this.timers.setInterval(() => {
        this.pollAsyncFollowUps().catch((e) => this.logger.warn(`异步续推巡检异常：${describeError(e)}`));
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

    for (const t of [this.dispatchTimer, this.followUpTimer, this.housekeepTimer]) {
      if (t) this.timers.clearInterval(t);
    }
    this.dispatchTimer = null;
    this.followUpTimer = null;
    this.housekeepTimer = null;

    for (const qr of this.qrSessions.values()) {
      if (qr.timer) this.timers.clearInterval(qr.timer);
    }
    this.qrSessions.clear();

    for (const ch of this.channels.values()) {
      try { ch.gateway?.stop(); } catch { /* ignore */ }
      ch.gateway = null;
    }

    if (this.notifyServer) {
      await this.notifyServer.close().catch(() => {});
      this.notifyServer = null;
    }
    await clearRuntimeDescriptor().catch(() => {});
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

  async reloadRuntimeSettings(reason = '设置已刷新') {
    const raw = await this.#loadRuntimeSettings();
    const badGw = validateGatewayUrl(raw.gatewayUrl);
    if (badGw) {
      this.logger.warn(`配置的 gatewayUrl 无效（${badGw}），已回退默认网关。`);
    }
    this.settings = normalizeRuntimeSettings(raw);
    for (const ch of this.channels.values()) {
      ch.queue.concurrency = this.settings.concurrency;
    }
    this.logger.info(`${reason}（并发=${this.settings.concurrency} · 超时=${this.settings.requestTimeoutSec}s）`);
    this.#emitStatusChange();
    return { ...this.settings };
  }

  async #bootNotifyServer() {
    try {
      this.notifyServer = await startLoopbackNotifyServer({
        port: this.settings.notifyPort,
        onNotify: (body) => this.handleProactiveNotify(body),
      });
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

  // ------------------------------------------------------------------ 通道状态构建与持久化

  #createChannelObject(config, secret = null) {
    const id = config.id;
    return {
      config: { ...config, hasSecret: Boolean(secret || config.hasSecret) },
      secret: secret || null,
      gateway: null,
      lastChatTarget: '',
      recentTargets: [],
      blockedSenders: [],
      rebootInterruptedChats: [],
      sentCards: new Map(),
      sessions: new Map(),
      nextHomeProbeAt: 0,
      allocLock: Promise.resolve(),
      inboundLocks: new Map(),
      slotLocks: new Map(),
      dedupe: new MessageDeduplicator({ now: this.now }),
      queue: new TaskQueue({
        channelId: id,
        concurrency: this.settings.concurrency,
        now: this.now,
        onPersist: (rows) => this.orca.storage.set(STORE_KEYS.QUEUE_PREFIX + id, clonePlain(rows)).catch(() => {}),
      }),
      quotes: new QuoteRegistry({
        now: this.now,
        getSecrets: () => [...this.#secrets.values()],
        onPersist: (rows) => this.orca.storage.set(STORE_KEYS.QUOTES_PREFIX + id, clonePlain(rows)).catch(() => {}),
      }),
    };
  }

  async #restoreChannels() {
    let savedList = [];
    try {
      const raw = await this.orca.storage.get(STORE_KEYS.CHANNELS);
      if (Array.isArray(raw)) savedList = raw;
    } catch (err) {
      this.logger.error(`读取通道配置失败：${describeError(err)}`);
    }

    for (const item of savedList) {
      if (!item || typeof item !== 'object' || !item.id) continue;
      const { config } = normalizeChannelConfig(item, { isNew: false, existing: item });
      let secret = null;
      try { secret = await this.orca.secrets.get(STORE_KEYS.SECRET_PREFIX + config.id); } catch { /* ignore */ }
      if (secret) this.#secrets.set(config.id, secret);

      const ch = this.#createChannelObject(config, secret);

      try {
        const savedQueue = await this.orca.storage.get(STORE_KEYS.QUEUE_PREFIX + config.id);
        if (Array.isArray(savedQueue)) {
          const { resumed, interruptedChats } = ch.queue.restore(savedQueue);
          ch.rebootInterruptedChats = interruptedChats;
          if (resumed > 0) this.logger.info(`[${config.name}] 恢复 ${resumed} 条待执行消息。`);
        }
      } catch { /* ignore */ }

      try {
        const savedDedupe = await this.orca.storage.get(STORE_KEYS.DEDUPE_PREFIX + config.id);
        if (Array.isArray(savedDedupe)) ch.dedupe.restoreRows(savedDedupe);
      } catch { /* ignore */ }

      try {
        const savedQuotes = await this.orca.storage.get(STORE_KEYS.QUOTES_PREFIX + config.id);
        if (Array.isArray(savedQuotes)) ch.quotes.restore(savedQuotes);
      } catch { /* ignore */ }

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
              updatedAt: String(val.updatedAt || ''),
            });
          }
        }
      } catch { /* ignore */ }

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
    const rows = [...this.channels.values()].map((ch) => ch.config);
    await this.orca.storage.set(STORE_KEYS.CHANNELS, clonePlain(rows));
  }

  async #saveChannelSessions(ch) {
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
    await this.orca.storage.set(STORE_KEYS.SESSIONS_PREFIX + ch.config.id, clonePlain(serialized)).catch(() => {});
  }

  #resolveDisplaySenderName(ch, senderId, fromObj = null) {
    const uid = String(senderId ?? '').trim();
    const alias = uid ? String(ch?.config?.userAliases?.[uid] ?? '').trim() : '';
    if (alias) return alias;
    return String(fromObj?.name ?? fromObj?.alias ?? uid ?? '').trim();
  }

  async #recordLastTarget(ch, chatTarget) {
    const norm = normalizeChatTarget(chatTarget);
    if (!norm) return;
    const prevLast = ch.lastChatTarget;
    const prevRecent = Array.isArray(ch.recentTargets) ? ch.recentTargets : [];
    ch.lastChatTarget = norm;
    ch.recentTargets = [norm, ...prevRecent.filter((t) => t !== norm)].slice(0, 6);
    const ops = [];
    if (prevLast !== norm) {
      ops.push(this.orca.storage.set(STORE_KEYS.LAST_TARGET_PREFIX + ch.config.id, norm).catch(() => {}));
    }
    if (prevRecent[0] !== norm) {
      ops.push(this.orca.storage.set(STORE_KEYS.RECENT_TARGETS_PREFIX + ch.config.id, [...ch.recentTargets]).catch(() => {}));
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
      this.logger.error(`[${ch.config.name}] 缺少 Secret，请在机器人设置中重新填入。`);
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

  async #pushCardToTarget(ch, chatTarget, card, summaryText = '', { taskTag = '' } = {}) {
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

  async #pushLocalFileToTarget(ch, chatTarget, rawFilePath, { callbackReqId = '', taskTag = '' } = {}) {
    if (!ch?.gateway?.isOnline) return { ok: false, error: '企业微信通道未连接' };
    const chatId = bareChatId(chatTarget);
    if (!chatId) return { ok: false, error: '目标会话无效' };

    const prepared = await prepareOutboundLocalMedia(rawFilePath);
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
    let sendRes = null;
    if (callbackReqId) {
      sendRes = await ch.gateway.replyMedia(callbackReqId, uploaded.type || prepared.mediaType, uploaded.mediaId);
    }
    if (!sendRes?.ok) {
      sendRes = await ch.gateway.pushMedia(chatId, uploaded.type || prepared.mediaType, uploaded.mediaId, { chatType });
    }
    if (!sendRes.ok) {
      const errMsg = scrubSecrets(sendRes.error || '发送媒体消息失败');
      this.logger.warn(`[${ch.config.name}] 推送媒体「${prepared.filename}」失败：${errMsg}`);
      return { ok: false, error: errMsg };
    }

    ch.quotes.recordOutbound({
      text: `[已发送${prepared.mediaType === 'image' ? '图片' : '文件'}: ${prepared.filename}]`,
      chatTarget,
      taskTag,
    });
    this.logger.info(`[${ch.config.name}] 已上传并发送${prepared.mediaType === 'image' ? '图片' : '文件'}「${prepared.filename}」（${prepared.sizeText} · ${uploaded.chunks} 片）→ ${chatTarget}`);
    return {
      ok: true,
      filename: prepared.filename,
      mediaType: uploaded.type || prepared.mediaType,
      mediaId: uploaded.mediaId,
      chunks: uploaded.chunks,
    };
  }

  // ------------------------------------------------------------------ 入站消息路由

  #evaluateSenderPermission(ch, senderId) {
    const uid = String(senderId ?? '').trim();
    const allow = Array.isArray(ch.config.allowedUsers) ? ch.config.allowedUsers : [];
    const strict = ch.config.strictAllowlist !== false;

    if (allow.length === 0) {
      if (!strict) return { allowed: true };
      return {
        allowed: false,
        reason: 'unconfigured',
        reply: `🔒 当前机器人启用了白名单保护，尚未添加允许访问的成员。若你是本人，请在桌面端 Orca 打开 Bot「${ch.config.botName}」右上角的 **WeCom Bot** 面板，点击「+ 放行 ${uid || '你的userid'}」即可（你的企微 userid：\`${uid || '未知'}\`）。`,
      };
    }
    if (uid && allow.includes(uid)) return { allowed: true };
    return {
      allowed: false,
      reason: 'denied',
      reply: `🔒 你不在当前机器人的白名单内（userid：\`${uid || '未知'}\`），可在 Orca Bot「${ch.config.botName}」的 WeCom Bot 面板中放行。`,
    };
  }

  async #handleGatewayEvent(ch, body, headers) {
    const callbackReqId = String(headers?.req_id ?? headers?.reqId ?? '').trim();
    const parsed = parseTemplateCardEvent(body);
    if (parsed.eventType === 'disconnected_event') {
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
    this.orca.storage.set(STORE_KEYS.DEDUPE_PREFIX + ch.config.id, ch.dedupe.exportRows()).catch(() => {});

    const senderId = String(body?.from?.userid ?? body?.userid ?? '').trim();
    const perm = this.#evaluateSenderPermission(ch, senderId);
    if (!perm.allowed) {
      if (senderId) {
        ch.blockedSenders = [senderId, ...ch.blockedSenders.filter((u) => u !== senderId)].slice(0, 6);
        this.#emitStatusChange();
      }
      this.logger.info(`[${ch.config.name}] 已拦截未授权成员的卡片按钮点击 ${maskToken(senderId)}`);
      return;
    }

    this.#recordLastTarget(ch, chatTarget).catch(() => {});

    const { card: updatedCard, cardTitle, clickedLabel, optionLabels } = buildClickedTemplateCardUpdate(
      cached?.card,
      parsed,
    );
    if (callbackReqId) {
      const upRes = await ch.gateway?.updateTemplateCard(callbackReqId, updatedCard);
      if (!upRes?.ok) {
        this.logger.warn(`[${ch.config.name}] 原位更新模板卡片状态未成功：${scrubSecrets(upRes?.error || '')}`);
      } else if (parsed.taskId && cached) {
        cached.card = updatedCard;
      }
    }

    const promptLines = ['[企业微信模板卡片交互回调]'];
    if (cardTitle || cached?.taskTag) {
      promptLines.push(`- 关联卡片: ${cardTitle || '交互卡片'}${cached?.taskTag ? `（标签: ${cached.taskTag}）` : ''}`);
    }
    promptLines.push(
      `- 点击动作: ${clickedLabel || '提交'}${parsed.eventKey ? ` (` + '`' + `event_key: ${parsed.eventKey}` + '`' + `)` : ''}${parsed.taskId ? ` · ` + '`' + `task_id: ${parsed.taskId}` + '`' : ''}`,
    );
    if (optionLabels.length > 0) {
      promptLines.push(`- 提交选项: ${optionLabels.join('；')}`);
    } else if (parsed.selectedItems.length > 0) {
      const rawSummary = parsed.selectedItems.map((s) => `${s.questionKey}=${s.optionIds.join(',')}`).join('；');
      promptLines.push(`- 提交选项: ${rawSummary}`);
    }
    promptLines.push('请根据用户在企业微信卡片上触发的上述动作继续执行相应处理，并直接回复执行结果。');

    const senderName = this.#resolveDisplaySenderName(ch, senderId, body?.from);
    ch.queue.enqueue({
      text: promptLines.join('\n'),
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
    this.orca.storage.set(STORE_KEYS.DEDUPE_PREFIX + ch.config.id, ch.dedupe.exportRows()).catch(() => {});

    const senderId = String(body?.from?.userid ?? body?.userid ?? '').trim();
    const perm = this.#evaluateSenderPermission(ch, senderId);
    if (!perm.allowed) {
      if (senderId) {
        ch.blockedSenders = [senderId, ...ch.blockedSenders.filter((u) => u !== senderId)].slice(0, 6);
        this.#emitStatusChange();
      }
      this.logger.info(`[${ch.config.name}] 已拦截未授权企微用户 ${maskToken(senderId)}`);
      await ch.gateway?.replyOnce(callbackReqId, perm.reply);
      return;
    }

    this.#recordLastTarget(ch, chatTarget).catch(() => {});

    const msgType = String(body?.msgtype ?? body?.msg_type ?? 'unknown').trim().toLowerCase();
    const instantText = msgType === 'text'
      ? (typeof body?.text?.content === 'string' ? body.text.content : (typeof body?.content === 'string' ? body.content : ''))
      : '';
    const instantSlash = msgType === 'text' ? parseInboundSlash(instantText) : null;

    if (instantSlash?.kind === 'help') {
      const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
      const canUseOwnerTools = Boolean(
        ch.config.sessionMode === SESSION_MODES.PERSONAL
        && chatKindOf(chatTarget) === 'single'
        && effectiveOwnerId
        && senderId
        && senderId === effectiveOwnerId,
      );
      await ch.gateway?.replyOnce(callbackReqId, buildHelpMarkdown({
        sessionMode: ch.config.sessionMode,
        canUseOwnerTools,
      }));
      return;
    }

    if (instantSlash?.kind === 'stop') {
      const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
      const isOwner = Boolean(effectiveOwnerId && senderId && senderId === effectiveOwnerId);
      const cancelled = ch.queue.cancelChatTasks(chatTarget, { senderId, isOwner });
      if (cancelled.running.length === 0 && cancelled.pending.length === 0) {
        const msg = cancelled.deniedOtherSender
          ? '🔒 当前群聊正在执行其他成员发起的任务，仅任务发起人或创建者本人可发送 `/stop` 中止。'
          : 'ℹ️ 当前会话没有正在执行或排队的任务。';
        await ch.gateway?.replyOnce(callbackReqId, msg);
        return;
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

      for (const rt of cancelled.running) {
        disarmSlotWatch(rt.stateless ? STATELESS_SLOT : rt.chatTarget);
        if (rt.streamOpen && rt.callbackReqId) {
          rt.streamOpen = false;
          await ch.gateway?.replyStream(rt.callbackReqId, '⏹️ 已按指令中止本次生成。', {
            streamId: rt.streamId,
            finish: true,
          }).catch(() => {});
        }
      }
      for (const pt of cancelled.pending) {
        if (pt.streamOpen && pt.callbackReqId) {
          pt.streamOpen = false;
          await ch.gateway?.replyStream(pt.callbackReqId, '⏹️ 已取消排队任务。', {
            streamId: pt.streamId,
            finish: true,
          }).catch(() => {});
        }
      }
      if (touchedSessions) {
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

    return this.#withInboundLock(ch, chatTarget, async () => {
      const quoteType = String((body?.quote || body?.quoted_msg || body?.msg_quote)?.msgtype ?? '').trim().toLowerCase();
      const needsMediaDownload = msgType === 'image' || msgType === 'file' || msgType === 'mixed'
        || quoteType === 'image' || quoteType === 'file' || quoteType === 'mixed';

      let preStreamId = '';
      if (needsMediaDownload && callbackReqId) {
        preStreamId = newFrameReqId('st_in');
        await ch.gateway?.replyStream(callbackReqId, '📥 已收到附件，正在下载解密…', {
          streamId: preStreamId,
          finish: false,
        });
      }

      const stageOpts = {
        channelId: ch.config.id,
        inboxRoot: this.mediaInboxRoot,
        fetchImpl: this.mediaFetch,
        allowHttp: /^ws:\/\//i.test(this.settings.gatewayUrl || ''),
        now: this.now,
      };
      const inbound = await resolveInboundMessageContent(body, stageOpts);
      if (!inbound.supported) {
        await ch.gateway?.replyOnce(callbackReqId, UNSUPPORTED_MSG_HINT);
        return;
      }
      if (!inbound.ok) {
        const errText = `⚠️ ${scrubSecrets(inbound.userError || '解析消息失败')}`;
        if (preStreamId && callbackReqId) {
          await ch.gateway?.replyStream(callbackReqId, errText, { streamId: preStreamId, finish: true });
        } else {
          await ch.gateway?.replyOnce(callbackReqId, errText);
        }
        return;
      }

      const rawText = String(inbound.promptText ?? '');
      if (!rawText.trim()) {
        await ch.gateway?.replyOnce(callbackReqId, '消息内容为空，请直接输入你的问题。');
        return;
      }
      if (inbound.attachments?.length > 0) {
        this.logger.info(`[${ch.config.name}] 已解密落盘 ${inbound.attachments.length} 个企微附件（${inbound.attachments.map((a) => a.filename).join('、')}）`);
      }

      const slash = instantSlash;
      if (slash?.kind === 'reset') {
        if (ch.config.sessionMode === SESSION_MODES.STATELESS) {
          await ch.gateway?.replyOnce(callbackReqId, '🧹 当前机器人已设为「单次问答」模式，每条消息都会自动清空上下文独立执行。');
          return;
        }
        ch.sessions.set(chatTarget, {
          sessionId: '',
          resetNext: true,
          watchUntil: 0,
          replyTarget: chatTarget,
          watermarkSigs: [],
          pendingDraft: null,
          updatedAt: new Date(this.now()).toISOString(),
        });
        await this.#saveChannelSessions(ch);
        this.#emitStatusChange();
        await ch.gateway?.replyOnce(callbackReqId, '🧹 已为你重置会话，下一条消息将在 Orca Bot 中开启全新的独立对话。');
        return;
      }

      if (slash?.kind === 'ps') {
        const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
        const canRunPs = Boolean(
          ch.config.sessionMode === SESSION_MODES.PERSONAL
          && chatKindOf(chatTarget) === 'single'
          && effectiveOwnerId
          && senderId
          && senderId === effectiveOwnerId,
        );
        if (!canRunPs) {
          await ch.gateway?.replyOnce(callbackReqId, '🔒 `/ps` 仅在「个人分身」模式下对创建者本人私聊开放。');
          return;
        }
        const streamId = `ps_${callbackReqId}`;
        if (callbackReqId) {
          await ch.gateway?.replyStream(callbackReqId, '⏳ 正在读取本机 Orca Worktree 状态…', { streamId, finish: false });
        }
        const queueOverview = {
          running: [...this.channels.values()].reduce((n, c) => n + c.queue.activeCount, 0),
          pending: [...this.channels.values()].reduce((n, c) => n + c.queue.pendingCount, 0),
        };
        const ps = await inspectWorktreesMarkdown({
          queueOverview,
          knownSecrets: [...this.#secrets.values()],
          ...(this.runCli ? { runCli: this.runCli } : {}),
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
        const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
        const canRunSend = Boolean(
          ch.config.sessionMode === SESSION_MODES.PERSONAL
          && chatKindOf(chatTarget) === 'single'
          && effectiveOwnerId
          && senderId
          && senderId === effectiveOwnerId,
        );
        if (!canRunSend) {
          await ch.gateway?.replyOnce(callbackReqId, '🔒 `/send` 仅在「个人分身」模式下对创建者本人私聊开放。');
          return;
        }
        if (!slash.filePath) {
          await ch.gateway?.replyOnce(callbackReqId, '用法：`/send <本机文件绝对路径>`（将本机图片或文件分片上传并发送到当前企微私聊）');
          return;
        }
        const sId = preStreamId || `send_${callbackReqId}`;
        if (callbackReqId) {
          await ch.gateway?.replyStream(callbackReqId, '📤 正在读取并分片上传本机文件…', { streamId: sId, finish: false });
        }
        const sent = await this.#pushLocalFileToTarget(ch, chatTarget, slash.filePath);
        const summary = sent.ok
          ? `✅ 已回传${sent.mediaType === 'image' ? '图片' : '文件'}：\`${sent.filename}\`（共 ${sent.chunks} 片）`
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
        if (!slash.prompt) {
          await ch.gateway?.replyOnce(callbackReqId, '用法：`/once <问题或指令>`（在独立单次槽位无状态执行，不影响当前持久对话上下文）');
          return;
        }
        promptText = slash.prompt;
        forceStateless = true;
      }

      const baseQuoted = ch.quotes.matchInboundQuote(body, chatTarget);
      const quoted = await enrichInboundMediaQuote(body, baseQuoted, stageOpts);
      const senderName = this.#resolveDisplaySenderName(ch, senderId, body?.from);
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
    const canBindHomeChat = Boolean(
      !stateless
      && ch.config.sessionMode === SESSION_MODES.PERSONAL
      && task.chatKind === 'single'
      && isOwner,
    );
    const slotKey = stateless ? STATELESS_SLOT : task.chatTarget;
    const slotLabel = stateless
      ? '企微 · 单次问答'
      : (task.chatKind === 'group'
        ? `企微群 · ${bareChatId(task.chatTarget)}`
        : `企微 · ${task.senderName || task.senderId || bareChatId(task.chatTarget)}`);

    return this.#withSlotLock(ch, slotKey, async () => {
      if (!ch.queue.find(taskId)) return;

      const existing = ch.sessions.get(slotKey);
      let boundSessionId = (!existing?.resetNext && existing?.sessionId) ? existing.sessionId : '';

      if (!boundSessionId) {
        const allocated = await this.#withAllocLock(ch, async () => {
          const cur = ch.sessions.get(slotKey);
          if (!cur?.resetNext && cur?.sessionId) return { ok: true, sessionId: cur.sessionId };
          const occupiedIds = [];
          for (const [k, v] of ch.sessions.entries()) {
            if (k !== slotKey && v?.sessionId) occupiedIds.push(v.sessionId);
          }
          const allowHomeNow = canBindHomeChat && !cur?.resetNext;
          const protectHome = !allowHomeNow;
          const res = await allocateBotSession({
            botName: ch.config.botName,
            slotLabel,
            occupiedIds,
            preferHomeChat: allowHomeNow,
            protectHomeChat: protectHome,
            forceFresh: stateless || protectHome || Boolean(cur?.resetNext),
            ...(this.runCli ? { runCli: this.runCli } : {}),
          });
          if (res.ok && res.sessionId) {
            ch.sessions.set(slotKey, {
              sessionId: res.sessionId,
              resetNext: false,
              watchUntil: 0,
              replyTarget: task.chatTarget,
              watermarkSigs: [],
              pendingDraft: null,
              updatedAt: new Date(this.now()).toISOString(),
            });
            await this.#saveChannelSessions(ch);
            this.#emitStatusChange();
          }
          return res;
        });

        if (!allocated.ok) {
          if (ch.queue.find(taskId)) {
            await this.finalizeTask(ch, taskId, `❌ 无法连接本机 Orca Bot「${ch.config.botName}」：${scrubSecrets(allocated.error)}`);
          }
          return;
        }
        boundSessionId = allocated.sessionId;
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
      this.logger.info(`[${ch.config.name}] 派发 → Bot「${ch.config.botName}」（${boundSessionId} · ${task.chatTarget} · ${roleNote}）`);

      const activeSlot = ch.sessions.get(slotKey);
      const knownWatermarks = (!stateless && Array.isArray(activeSlot?.watermarkSigs) && activeSlot.watermarkSigs.length > 0)
        ? activeSlot.watermarkSigs
        : null;

      const abortCtrl = new AbortController();
      ch.queue.registerController(taskId, abortCtrl);

      const turn = await runBotTurn({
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
        ...(this.runCli ? { runCli: this.runCli } : {}),
      });

      if (turn.aborted || !ch.queue.find(taskId)) {
        const curSlot = ch.sessions.get(slotKey);
        if (curSlot) {
          curSlot.watchUntil = 0;
          curSlot.pendingDraft = null;
          await this.#saveChannelSessions(ch);
        }
        return;
      }

      const effectiveSession = turn.sessionId || boundSessionId;
      if (turn.ok) {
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
          updatedAt: new Date(this.now()).toISOString(),
        });
        await this.#saveChannelSessions(ch);
        await this.finalizeTask(ch, taskId, turn.answer);
      } else {
        if (turn.sessionId && turn.sessionId !== boundSessionId) {
          const prev = ch.sessions.get(slotKey) || {};
          ch.sessions.set(slotKey, {
            ...prev,
            sessionId: turn.sessionId,
            resetNext: false,
            updatedAt: new Date(this.now()).toISOString(),
          });
          await this.#saveChannelSessions(ch);
        }
        await this.finalizeTask(ch, taskId, `❌ 处理未完成：${scrubSecrets(turn.error || '执行失败')}`);
      }
    });
  }

  async finalizeTask(ch, taskId, replyText) {
    const task = ch.queue.find(taskId);
    if (!task) return;
    const raw = String(replyText ?? '').trim();
    if (raw) {
      const { cleanedText, files } = extractOutboundMediaDirectives(raw);
      const textToDeliver = cleanedText || (files.length > 0 ? `📎 已生成并回传 ${files.length} 个附件。` : '');
      if (textToDeliver) {
        await this.#deliverTaskReply(ch, task, textToDeliver);
      }
      const failedFiles = [];
      for (const item of files) {
        const up = await this.#pushLocalFileToTarget(ch, task.chatTarget, item.path);
        if (!up.ok) failedFiles.push(up.error);
      }
      if (failedFiles.length > 0) {
        await this.#pushMarkdownToTarget(ch, task.chatTarget, `⚠️ 部分附件回传未成功：\n- ${failedFiles.join('\n- ')}`);
      }
    }
    ch.queue.complete(taskId);
    this.#emitStatusChange();
    this.pumpQueue(ch).catch(() => {});
  }

  async #deliverTaskReply(ch, task, content) {
    const ageMs = Math.max(0, this.now() - Number(task.createdAt || 0));
    const fitsStream = Buffer.byteLength(content, 'utf8') <= WECOM_STREAM_BYTE_LIMIT;
    const canStream = Boolean(task.streamOpen && task.callbackReqId && ch.gateway?.isOnline);

    if (canStream && ageMs <= this.streamSafeWindowMs) {
      if (fitsStream) {
        const sr = await ch.gateway.replyStream(task.callbackReqId, content, {
          streamId: task.streamId,
          finish: true,
        });
        task.streamOpen = false;
        if (sr.ok) {
          ch.quotes.recordOutbound({ text: content, chatTarget: task.chatTarget });
          return;
        }
      } else {
        // 超出 20KB 流式上限时：原流式气泡无损保留前半段正文并闭合代码块收口，仅将溢出部分作为续篇紧接补发
        const split = splitStreamAndContinuation(content, { maxBytes: WECOM_STREAM_BYTE_LIMIT });
        const sr = await ch.gateway.replyStream(task.callbackReqId, split.streamHead, {
          streamId: task.streamId,
          finish: true,
        });
        task.streamOpen = false;
        if (sr.ok) {
          ch.quotes.recordOutbound({ text: split.streamHead, chatTarget: task.chatTarget });
          if (split.remainder) {
            const cont = await this.#pushMarkdownToTarget(ch, task.chatTarget, split.remainder, {
              labelPrefix: '续篇',
              maxChunks: 10,
            });
            if (!cont.ok) {
              this.logger.warn(`[${ch.config.name}] 发送超长回复续篇失败：${scrubSecrets(cont.error || '')}`);
            }
          }
          return;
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
    const pushed = await this.#pushMarkdownToTarget(ch, task.chatTarget, content);
    if (!pushed.ok) {
      this.logger.warn(`[${ch.config.name}] 发送回复失败：${scrubSecrets(pushed.error || '')}`);
    }
  }

  // ------------------------------------------------------------------ 异步子 Worker 后续回复接力推送 & 桌面主聊天常驻同步

  async pollAsyncFollowUps() {
    if (this.stopped || this.followUpBusy) return;
    this.followUpBusy = true;
    try {
      for (const ch of this.channels.values()) {
        if (this.stopped || !ch.gateway?.isOnline) continue;
        await this.#pollChannelFollowUps(ch);
      }
    } finally {
      this.followUpBusy = false;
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
      const cur = ch.sessions.get(ownerSlotKey);
      if (cur?.sessionId && !cur.resetNext) return;
      const occupiedIds = [];
      for (const [k, v] of ch.sessions.entries()) {
        if (k !== ownerSlotKey && v?.sessionId) occupiedIds.push(v.sessionId);
      }
      const resolved = await resolveBotHomeSession({
        botName: ch.config.botName,
        occupiedIds,
        ...(this.runCli ? { runCli: this.runCli } : {}),
      });
      if (!resolved.ok || !resolved.sessionId) return;
      ch.nextHomeProbeAt = 0;
      ch.sessions.set(ownerSlotKey, {
        sessionId: resolved.sessionId,
        resetNext: false,
        watchUntil: 0,
        replyTarget: ownerSlotKey,
        watermarkSigs: [],
        desktopSyncSeeded: false,
        pendingDraft: null,
        updatedAt: new Date(this.now()).toISOString(),
      });
      await this.#saveChannelSessions(ch);
      this.#emitStatusChange();
    });
  }

  async #pollChannelFollowUps(ch) {
    const ownerSyncSlot = this.#resolveOwnerDesktopSyncSlotKey(ch);
    if (ownerSyncSlot) {
      await this.#ensureOwnerDesktopSyncSlot(ch, ownerSyncSlot);
    }

    for (const [slotKey, sess] of [...ch.sessions.entries()]) {
      if (this.stopped || !ch.gateway?.isOnline) break;
      if (!sess?.sessionId || sess.resetNext) continue;
      const isOwnerSyncSlot = Boolean(ownerSyncSlot && slotKey === ownerSyncSlot);
      if (!isOwnerSyncSlot && Number(sess.watchUntil || 0) <= this.now()) continue;
      const dest = sess.replyTarget || (slotKey !== STATELESS_SLOT ? slotKey : '');
      if (!dest) continue;
      if (ch.slotLocks.has(slotKey)) continue;

      await this.#withSlotLock(ch, slotKey, async () => {
        const cur = ch.sessions.get(slotKey);
        if (!cur?.sessionId || cur.resetNext || !ch.gateway?.isOnline) return;
        const liveOwnerSync = Boolean(this.#resolveOwnerDesktopSyncSlotKey(ch) === slotKey);
        if (!liveOwnerSync && Number(cur.watchUntil || 0) <= this.now()) return;

        const effectiveWatermarks = (liveOwnerSync && !cur.desktopSyncSeeded)
          ? []
          : (cur.watermarkSigs || []);

        const res = await detectAsyncFollowUp({
          sessionId: cur.sessionId,
          watermarkSigs: effectiveWatermarks,
          pendingDraft: cur.pendingDraft || null,
          minStableMs: this.followUpStableMs,
          includeDesktopTurns: liveOwnerSync,
          now: this.now(),
          ...(this.runCli ? { runCli: this.runCli } : {}),
        });

        if (res.status === 'error') {
          if (res.closed) {
            if (liveOwnerSync) {
              cur.sessionId = '';
              cur.desktopSyncSeeded = false;
            }
            cur.watchUntil = 0;
            cur.pendingDraft = null;
            await this.#saveChannelSessions(ch);
          }
          return;
        }
        if (res.status === 'desktop_skipped') {
          cur.watchUntil = 0;
          cur.pendingDraft = null;
          await this.#saveChannelSessions(ch);
          return;
        }
        if (res.status === 'baseline') {
          cur.watermarkSigs = res.watermarkSigs || [];
          if (liveOwnerSync) cur.desktopSyncSeeded = true;
          cur.pendingDraft = null;
          await this.#saveChannelSessions(ch);
          return;
        }
        if (res.status === 'idle') {
          cur.pendingDraft = null;
          return;
        }
        if (res.status === 'working' || res.status === 'stabilizing') {
          cur.pendingDraft = { text: res.draftText, since: res.since };
          return;
        }
        if (res.status === 'ready' && res.text) {
          const target = cur.replyTarget || (slotKey !== STATELESS_SLOT ? slotKey : '');
          const { cleanedText, files } = extractOutboundMediaDirectives(res.text);
          let deliveredOk = false;
          if (cleanedText) {
            const sent = await this.#pushMarkdownToTarget(ch, target, cleanedText);
            deliveredOk = Boolean(sent.ok);
          }
          for (const item of files) {
            const up = await this.#pushLocalFileToTarget(ch, target, item.path);
            if (up.ok) deliveredOk = true;
          }
          if (deliveredOk) {
            cur.watermarkSigs = res.watermarkSigs || [];
            if (liveOwnerSync) cur.desktopSyncSeeded = true;
            cur.pendingDraft = null;
            cur.watchUntil = res.disarmWatch
              ? 0
              : (liveOwnerSync ? cur.watchUntil : (this.now() + this.followUpWatchWindowMs));
            cur.updatedAt = new Date(this.now()).toISOString();
            await this.#saveChannelSessions(ch);
            const tag = liveOwnerSync && cleanedText.includes('**Bot 内提问**')
              ? '已同步 Bot 内主聊天对话'
              : '已自动续推异步后续结论';
            this.logger.info(`[${ch.config.name}] ${tag} → ${target}（文本 ${cleanedText.length} 字 · 附件 ${files.length} 个）`);
          }
        }
      });
    }
  }

  // ------------------------------------------------------------------ 可选主动推送（POST /notify）

  async handleProactiveNotify({ markdown, card, file_path, file_paths, bot_name, channel_id, chat_target, chat_key, task_tag } = {}) {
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
    const bname = String(bot_name ?? '').trim().toLowerCase();
    if (cid) {
      ch = this.channels.get(cid) || null;
    } else if (bname) {
      for (const item of this.channels.values()) {
        if (item.config.botName.toLowerCase() === bname || item.config.name.toLowerCase() === bname) {
          if (item.gateway?.isOnline) { ch = item; break; }
          if (!ch) ch = item;
        }
      }
    } else {
      for (const item of this.channels.values()) {
        if (item.gateway?.isOnline) { ch = item; break; }
      }
      if (!ch && this.channels.size === 1) ch = [...this.channels.values()][0];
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

    const tag = String(task_tag ?? '').trim();
    if (hasCard) {
      const sent = await this.#pushCardToTarget(ch, target, card, hasMd ? markdown.trim() : '', { taskTag: tag });
      if (!sent.ok) return { ok: false, status: 502, error: scrubSecrets(sent.error || '发送卡片失败') };
    } else if (hasMd) {
      const sent = await this.#pushMarkdownToTarget(ch, target, markdown.trim(), { taskTag: tag });
      if (!sent.ok) return { ok: false, status: 502, error: scrubSecrets(sent.error || '发送失败') };
    }

    const sentFiles = [];
    for (const fp of rawFiles) {
      const up = await this.#pushLocalFileToTarget(ch, target, fp, { taskTag: tag });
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
    for (const ch of this.channels.values()) {
      const effectiveOwnerId = resolveEffectiveOwnerId(ch.config);
      for (const expired of ch.queue.expiredTasks(budgetMs)) {
        this.logger.warn(`[${ch.config.name}] 任务超时（${this.settings.requestTimeoutSec}s）：${expired.id}`);
        const canSuggestPs = Boolean(
          ch.config.sessionMode === SESSION_MODES.PERSONAL
          && expired.chatKind === 'single'
          && effectiveOwnerId
          && expired.senderId === effectiveOwnerId,
        );
        const timeoutMsg = canSuggestPs
          ? '⏱️ 执行超时，请稍后重试或发送 `/ps` 查看状态。'
          : '⏱️ 执行超时，请稍后重试，或发送 `/new` 开启新对话。';
        await this.finalizeTask(ch, expired.id, timeoutMsg);
      }
      ch.dedupe.prune();
    }
    this.#cleanupExpiredQr();
    await pruneStaleInboxFiles({ inboxRoot: this.mediaInboxRoot, now: this.now }).catch(() => {});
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

  async #loadKnownBots({ force = false } = {}) {
    const nowTs = this.now();
    if (!force && this.knownBotsCache.at > 0 && (nowTs - this.knownBotsCache.at) < this.botCacheTtlMs) {
      return this.knownBotsCache.bots;
    }
    try {
      const res = await listOrcaBots({ ...(this.runCli ? { runCli: this.runCli } : {}) });
      if (res.ok) {
        this.knownBotsCache = { at: nowTs, bots: res.bots };
        return res.bots;
      }
    } catch { /* ignore */ }
    return this.knownBotsCache.bots;
  }

  async #readActiveWorkspace(panelHint = null) {
    if (panelHint && typeof panelHint === 'object') return panelHint;
    try {
      if (typeof this.orca?.workspace?.readContext === 'function') {
        const ctx = await this.orca.workspace.readContext();
        if (ctx && typeof ctx === 'object') return ctx;
      }
    } catch { /* fallback to host.call */ }
    try {
      if (typeof this.orca?.host?.call === 'function') {
        const ctx = await this.orca.host.call('workspace.readContext', {});
        if (ctx && typeof ctx === 'object' && ('displayName' in ctx || 'branch' in ctx)) return ctx;
      }
    } catch { /* workspace:read not approved yet */ }
    return null;
  }

  async queryFocus(panelHint = null) {
    const [ws, bots] = await Promise.all([
      this.#readActiveWorkspace(panelHint),
      this.#loadKnownBots(),
    ]);
    const configuredBots = [...new Set([...this.channels.values()].map((c) => c.config.botName).filter(Boolean))];
    const focus = resolveFocusedTarget(ws, bots, configuredBots);
    const knownBotNames = [...new Set([...bots.map((b) => b.name), ...configuredBots].filter(Boolean))];
    return { focus, knownBotNames };
  }

  #suggestChannelName(botName) {
    const base = String(botName ?? '').trim() || '企微机器人';
    const used = new Set([...this.channels.values()].map((c) => c.config.name));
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
    if (!sess) return { ok: false, error: '二维码已过期或已取消，请重新点击扫码即连。' };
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
      const { focus, knownBotNames } = await this.queryFocus(panelWs);
      if (focus.kind === 'bot' && focus.botName) {
        payload.botName = focus.botName;
      } else if (knownBotNames.length === 1) {
        payload.botName = knownBotNames[0];
      }
    }

    if (!String(payload.name ?? '').trim() && String(payload.botName ?? '').trim()) {
      payload.name = this.#suggestChannelName(payload.botName);
    }

    if (payload.scode) {
      const cred = this.consumeQrCredential(payload.scode);
      if (!cred) return { ok: false, errors: ['扫码凭证已过期，请重新点击扫码即连。'] };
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

    await this.orca.secrets.set(STORE_KEYS.SECRET_PREFIX + config.id, secret);
    this.#secrets.set(config.id, secret);
    const ch = this.#createChannelObject(config, secret);
    this.channels.set(config.id, ch);
    this.knownBotsCache.at = 0;
    await this.#saveChannelsConfig();

    this.logger.info(`[${config.name}] 已创建企微通道 → Orca Bot「${config.botName}」（BotID ${maskToken(config.botId)}）`);
    this.#emitStatusChange();
    await this.connectChannel(config.id);
    return { ok: true, id: config.id };
  }

  async updateChannel(input = {}) {
    const ch = this.channels.get(input?.id);
    if (!ch) return { ok: false, errors: ['通道不存在'] };

    const prevBotId = ch.config.botId;
    const prevMode = ch.config.sessionMode;
    const prevEffectiveOwner = resolveEffectiveOwnerId(ch.config);
    const prevSyncDesktop = Boolean(ch.config.syncDesktopChat);

    const { ok, errors, config, secret } = normalizeChannelConfig(input, {
      isNew: false,
      existing: ch.config,
    });
    if (!ok) return { ok: false, errors };

    if ([...this.channels.values()].some((o) => o.config.id !== config.id && o.config.botId === config.botId)) {
      return { ok: false, errors: ['已有另一个机器人绑定了相同的企业微信 BotID。'] };
    }

    if (secret) {
      await this.orca.secrets.set(STORE_KEYS.SECRET_PREFIX + config.id, secret);
      ch.secret = secret;
      this.#secrets.set(config.id, secret);
    }

    ch.config = config;
    ch.nextHomeProbeAt = 0;
    const nextEffectiveOwner = resolveEffectiveOwnerId(config);

    // 切换通道角色定位（如 对外/群助手 <-> 个人分身）或变更创建者本人标识时，解绑旧持久会话槽位，使新路由（保护/共用 Home Chat）立即生效
    if (prevMode !== config.sessionMode || prevEffectiveOwner !== nextEffectiveOwner) {
      for (const slotKey of [...ch.sessions.keys()]) {
        if (slotKey !== STATELESS_SLOT) ch.sessions.delete(slotKey);
      }
      await this.#saveChannelSessions(ch);
    } else if (!prevSyncDesktop && config.syncDesktopChat) {
      // 新开启「同步桌面对话」时，强制以当前最新历史重新打基线，避免把开关开启前的旧桌面聊天记录批量补发到企微
      for (const sess of ch.sessions.values()) {
        if (sess) sess.desktopSyncSeeded = false;
      }
      await this.#saveChannelSessions(ch);
    }

    const allowSet = new Set(config.allowedUsers);
    ch.blockedSenders = ch.blockedSenders.filter((u) => !allowSet.has(u));
    this.knownBotsCache.at = 0;
    await this.#saveChannelsConfig();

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
    if (config.sessionMode === SESSION_MODES.PERSONAL && config.syncDesktopChat && ch.gateway?.isOnline) {
      await this.#pollChannelFollowUps(ch).catch(() => {});
    }
    this.#emitStatusChange();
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
        const cli = this.runCli ?? createOrcaCliExecutor();
        const tabTitle = `企微 · ${(alias || uid).slice(0, 32)}`;
        Promise.resolve(
          cli(['chat', 'rename', '--session', bareSessionId(bound.sessionId), '--name', tabTitle, '--json']),
        ).catch(() => {});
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
    const modeLabel = ch.config.sessionMode === SESSION_MODES.PERSONAL
      ? '个人分身'
      : (ch.config.sessionMode === SESSION_MODES.STATELESS ? '单次问答' : '对外 / 群助手');
    const timeStr = formatTimeHMS(this.now());
    const testMd = [
      '🔔 **WeCom Bot 连通性测试消息**',
      `- 机器人：\`${ch.config.name}\` → Orca Bot「${ch.config.botName}」（${modeLabel}）`,
      `- 送达会话：\`${targetDisplay}\``,
      `- 发送时间：${timeStr}`,
    ].join('\n');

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
    try { ch.gateway?.stop(); } catch { /* ignore */ }
    await Promise.all([
      this.orca.secrets.delete(STORE_KEYS.SECRET_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.QUEUE_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.DEDUPE_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.QUOTES_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.SESSIONS_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.LAST_TARGET_PREFIX + channelId).catch(() => {}),
      this.orca.storage.delete(STORE_KEYS.RECENT_TARGETS_PREFIX + channelId).catch(() => {}),
    ]);
    this.#secrets.delete(channelId);
    this.channels.delete(channelId);
    await this.#saveChannelsConfig();
    this.logger.info(`[${ch.config.name}] 已移除通道并销毁本地密钥与会话缓存。`);
    this.#emitStatusChange();
    return { ok: true };
  }

  async verifyChannelBot(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
    const res = await checkOrcaBotHealth({
      botName: ch.config.botName,
      ...(this.runCli ? { runCli: this.runCli } : {}),
    });
    const text = res.message || res.error || (res.ok ? '直连检测通过' : '直连检测未通过');
    this.logger[res.ok ? 'info' : 'warn'](`[${ch.config.name}] ${text}`);
    return { ok: res.ok, message: text, chatCount: res.chatCount ?? 0 };
  }

  async clearChannelQueue(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
    const dropped = ch.queue.clearAll();
    for (const t of dropped) {
      if (t.status === 'running') {
        const slot = ch.sessions.get(t.stateless ? STATELESS_SLOT : t.chatTarget);
        if (slot) { slot.watchUntil = 0; slot.pendingDraft = null; }
      }
    }
    this.#emitStatusChange();
    return {
      ok: true,
      cleared: dropped.length,
      message: dropped.length > 0 ? `已清空 ${dropped.length} 条排队/执行中任务` : '队列本来就是空的',
    };
  }

  async mountChannelNotifyMcp(channelId) {
    const ch = this.channels.get(channelId);
    if (!ch) return { ok: false, error: '通道不存在' };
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

  async buildSnapshot(panelWs = null) {
    const { focus, knownBotNames } = await this.queryFocus(panelWs);
    const channelViews = [];

    for (const ch of this.channels.values()) {
      const gw = ch.gateway?.snapshot() ?? {
        state: GATEWAY_STATE.OFFLINE,
        stateLabel: gatewayStateLabel(GATEWAY_STATE.OFFLINE),
        detail: '',
        onlineAt: 0,
        lastActiveAt: 0,
      };
      const persistentSessions = [...ch.sessions.entries()]
        .filter(([slot, s]) => slot !== STATELESS_SLOT && Boolean(s?.sessionId))
        .length;
      const allowSet = new Set(ch.config.allowedUsers);
      const pendingBlocked = ch.blockedSenders.filter((u) => !allowSet.has(u));

      channelViews.push({
        id: ch.config.id,
        name: ch.config.name,
        botName: ch.config.botName,
        botIdMasked: maskToken(ch.config.botId),
        sessionMode: ch.config.sessionMode,
        sessionCount: persistentSessions,
        strictAllowlist: ch.config.strictAllowlist !== false,
        allowedUsers: [...ch.config.allowedUsers],
        userAliases: { ...(ch.config.userAliases || {}) },
        ownerUserId: ch.config.ownerUserId || '',
        effectiveOwnerId: resolveEffectiveOwnerId(ch.config),
        syncDesktopChat: Boolean(ch.config.syncDesktopChat),
        defaultChatTarget: ch.config.defaultChatTarget || '',
        lastChatTarget: ch.lastChatTarget || '',
        recentTargets: [...new Set([
          ...(Array.isArray(ch.recentTargets) ? ch.recentTargets : []),
          ch.lastChatTarget || '',
          ...(resolveEffectiveOwnerId(ch.config) ? [`single:${resolveEffectiveOwnerId(ch.config)}`] : []),
        ].filter(Boolean))].slice(0, 6),
        blockedSenders: pendingBlocked,
        state: gw.state,
        stateLabel: gw.stateLabel,
        detail: gw.detail,
        pendingTasks: ch.queue.pendingCount,
        runningTasks: ch.queue.activeCount,
        lastActiveText: gw.lastActiveAt ? formatTimeHMS(gw.lastActiveAt) : '—',
      });
    }

    const onlineCount = channelViews.filter((c) => c.state === GATEWAY_STATE.ONLINE).length;
    return {
      version: PLUGIN_VERSION,
      focus,
      knownBotNames,
      onlineCount,
      totalCount: channelViews.length,
      channels: channelViews,
      notifyPort: this.notifyServer?.port ?? null,
      mcpScriptPath: (() => { try { return installedMcpPath(); } catch { return ''; } })(),
      settings: { ...this.settings },
      logs: this.logger.recent(50),
    };
  }

  async dispatchPanelRpc(method, input = {}) {
    switch (method) {
      case 'wecom-bot.snapshot':
        return clonePlain(await this.buildSnapshot(input?.workspace ?? null));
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
      case 'wecom-bot.runtime.reloadGateway': {
        const settings = await this.reloadRuntimeSettings('重连企业微信网关');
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
    const total = this.channels.size;
    let online = 0;
    let hasAuthFailed = false;
    let hasConflict = false;
    let hasConnecting = false;
    const details = [];
    for (const ch of this.channels.values()) {
      const snap = ch.gateway?.snapshot();
      const st = snap?.state || GATEWAY_STATE.OFFLINE;
      const label = snap?.stateLabel || gatewayStateLabel(st);
      if (st === GATEWAY_STATE.ONLINE) online += 1;
      else if (st === GATEWAY_STATE.AUTH_FAILED) hasAuthFailed = true;
      else if (st === GATEWAY_STATE.CONFLICT) hasConflict = true;
      else if (st === GATEWAY_STATE.CONNECTING || st === GATEWAY_STATE.RECONNECTING) hasConnecting = true;
      details.push(`${ch.config.name}（${label}）`);
    }
    try {
      this.orca?.panels?.post?.('wecom-bot.changed', { online, total });
    } catch { /* ignore */ }

    let statusPayload;
    if (this.settings.showStatusBar === false) {
      statusPayload = { id: 'wecom-bot-status', visible: false };
    } else if (total === 0) {
      statusPayload = {
        id: 'wecom-bot-status',
        visible: true,
        text: 'WeCom',
        tone: 'neutral',
        tooltip: 'WeCom Bot（尚未绑定机器人）｜点击打开右侧配置面板',
      };
    } else {
      let text;
      let tone;
      if (online === total) {
        text = `WeCom ${online}/${total}`;
        tone = 'success';
      } else if (hasAuthFailed) {
        text = 'WeCom 认证异常';
        tone = 'danger';
      } else if (hasConflict) {
        text = 'WeCom 连接冲突';
        tone = 'warning';
      } else if (online > 0 || hasConnecting) {
        text = online > 0 ? `WeCom ${online}/${total}` : 'WeCom 连接中';
        tone = 'warning';
      } else {
        text = 'WeCom 已断开';
        tone = 'neutral';
      }
      const tooltip = `WeCom Bot（${online}/${total} 在线）：${details.join('、')}｜点击打开右侧配置面板`;
      statusPayload = { id: 'wecom-bot-status', visible: true, text, tone, tooltip };
    }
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
    'wecom-bot.runtime.reloadGateway',
  ];

  for (const method of rpcMethods) {
    orca.panels.handle(method, async (input) => service.dispatchPanelRpc(method, input ?? {}));
  }

  try {
    orca.commands.register('wecom-bot.openPanel', async () => service.openSidebarPanel());
    orca.commands.register('wecom-bot.reconnect', async () => {
      const ids = [...service.channels.keys()];
      for (const id of ids) {
        service.disconnectChannel(id);
        await service.connectChannel(id).catch(() => {});
      }
      const msg = ids.length > 0 ? `已触发重连 ${ids.length} 个企业微信机器人` : '当前尚未绑定任何企业微信机器人';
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
  if (svc) svc.stop().catch(() => {});
}
