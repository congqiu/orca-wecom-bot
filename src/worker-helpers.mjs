// WeCom Bot 纯函数协议、配置归一化、权限判定、斜杠指令、模板卡片与巡检退避辅助模块：
//   - 与 WeComBotService 有状态锁/定时器/网关实例解耦，保持纯函数可独立单测
//   - worker.mjs 统一重导出本模块符号，保证对外 API 100% 兼容

import {
  clampInt, clonePlain, formatTimeHMS, maskToken, newChannelId, newFrameReqId,
  normalizeChatTarget, normalizeUserAliases, parseUserList, sanitizeUserAlias,
  sliceCodePoints,
} from './sanitize.mjs';
import {
  formatBotDisplayLabel,
  isRemoteEnvironment,
  matchKnownOrcaBot,
  normalizeEnvironmentSelector,
  sameEnvironment,
  stripSelectorPrefix,
} from './orca-cli-locator.mjs';
import { GATEWAY_STATE, gatewayStateLabel } from './wecom-ws.mjs';

export const PLUGIN_VERSION = '0.2.0';

export const SESSION_MODES = Object.freeze({
  SHARED: 'shared',
  PERSONAL: 'personal',
  STATELESS: 'stateless',
  PERSISTENT: 'personal',
});

export const STATELESS_SLOT = '__stateless__';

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
export const INBOX_PRUNE_INTERVAL_MS = 30 * 60 * 1000;
export const PERSIST_DEBOUNCE_MS = 500;
export const PERSIST_WARN_COOLDOWN_MS = 60 * 1000;
export const SESSION_IDLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_SESSION_SLOTS = 200;
export const INBOUND_TEXT_COALESCE_MS = 650;
export const INBOUND_MEDIA_COALESCE_MS = 1200;
export const INBOUND_PAIR_SETTLE_MS = 160;
export const PAIRING_REQUEST_COOLDOWN_MS = 10 * 60 * 1000;

export const BUILTIN_CARD_KEYS = Object.freeze({
  HELP: '__wecom_builtin:help',
  NEW: '__wecom_builtin:new',
  PS: '__wecom_builtin:ps',
  PAIR_APPLY: '__wecom_pair_req:apply',
  PAIR_APPROVE_PREFIX: '__wecom_pair_admin:approve:',
  PAIR_REJECT_PREFIX: '__wecom_pair_admin:reject:',
});

export const RUNTIME_DEFAULTS = Object.freeze({
  gatewayUrl: '',
  requestTimeoutSec: 900,
  concurrency: 1,
  notifyPort: 0,
  showStatusBar: true,
});

export const UNSUPPORTED_MSG_HINT = '当前暂不支持该消息类型（目前已支持文本、图片、视频、文件、图文混排及语音消息）。';

export function normalizeSessionMode(raw, fallback = SESSION_MODES.SHARED) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'stateless') return SESSION_MODES.STATELESS;
  if (v === 'personal' || v === 'persistent') return SESSION_MODES.PERSONAL;
  if (v === 'shared') return SESSION_MODES.SHARED;
  return fallback;
}

/**
 * 解析当前通道生效的创建者本人（Owner）企微 userid：
 *   - 要求显式点亮 👑（设置 `ownerUserId`），不再将白名单唯一成员隐式提权为本人，
 *     防止个人分身模式下误先放行外部同事即自动解锁 Home Chat、`/ps` 与 `/send`。
 */
export function resolveEffectiveOwnerId(config) {
  const explicit = String(config?.ownerUserId ?? '').trim();
  if (!explicit) return '';
  if (
    config?.strictAllowlist !== false
    && Array.isArray(config?.allowedUsers)
    && !config.allowedUsers.includes(explicit)
  ) {
    return '';
  }
  return explicit;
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

/**
 * 单一权限边界入口：仅「个人分身」模式 + 单聊 + 已显式标记 👑 的创建者本人返回 true。
 * 同时用于 `/help` 指令展示、`/ps`、`/send`、主聊天（Home Chat）绑定与超时诊断提示。
 */
export function canUseOwnerPersonalTools(config, chatTargetOrKind, senderId) {
  if (config?.sessionMode !== SESSION_MODES.PERSONAL) return false;
  const targetStr = String(chatTargetOrKind ?? '').trim();
  const isSingle = targetStr === 'single' || (targetStr !== 'group' && targetStr !== '' && chatKindOf(targetStr) === 'single');
  if (!isSingle) return false;
  const effectiveOwnerId = resolveEffectiveOwnerId(config);
  const uid = String(senderId ?? '').trim();
  return Boolean(effectiveOwnerId && uid && uid === effectiveOwnerId);
}

export function evaluateSenderPermission(config, senderId) {
  const uid = String(senderId ?? '').trim();
  const allow = Array.isArray(config?.allowedUsers) ? config.allowedUsers : [];
  const strict = config?.strictAllowlist !== false;
  const botLabel = formatBotDisplayLabel(config?.botName, config?.environment, config?.environmentName);

  if (allow.length === 0) {
    if (!strict) return { allowed: true };
    return {
      allowed: false,
      reason: 'unconfigured',
      reply: `🔒 当前机器人启用了白名单保护，尚未添加允许访问的成员。若你是本人，请在桌面端 Orca 打开 Bot「${botLabel}」右上角的 **WeCom Bot** 面板，核对账号后点击「放行」或「这是我」，授权后请重新发送消息（你的企微 userid：\`${uid || '未知'}\`）。`,
    };
  }
  if (uid && allow.includes(uid)) return { allowed: true };
  return {
    allowed: false,
    reason: 'denied',
    reply: `🔒 你不在当前机器人的白名单内（userid：\`${uid || '未知'}\`），可在 Orca Bot「${botLabel}」的 WeCom Bot 面板中放行。`,
  };
}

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
  const apply = /^\/(?:apply|pair|request)(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (apply) return { kind: 'apply', note: String(apply[1] ?? '').trim() };
  const chats = /^\/(?:chats|chat|sessions)(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (chats) return { kind: 'chats', arg: String(chats[1] ?? '').trim() };
  const cron = /^\/(?:cron|auto|automations)(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (cron) return { kind: 'cron', arg: String(cron[1] ?? '').trim() };
  const gates = /^\/(?:gates|gate)(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (gates) return { kind: 'gates', arg: String(gates[1] ?? '').trim() };
  const workers = /^\/(?:workers|worker)(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (workers) return { kind: 'workers', arg: String(workers[1] ?? '').trim() };
  const ps = /^\/ps(?:\s+(.*))?$/i.exec(stripped);
  if (ps) return { kind: 'ps', arg: String(ps[1] ?? '').trim() };
  const send = /^\/send(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (send) return { kind: 'send', filePath: String(send[1] ?? '').trim() };
  const once = /^\/once(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (once) return { kind: 'once', prompt: String(once[1] ?? '').trim() };
  return null;
}

export function buildHelpMarkdown({
  sessionMode = SESSION_MODES.SHARED,
  canUseOwnerTools = false,
  environment = '',
  environmentName = '',
} = {}) {
  const modeLabel = sessionMode === SESSION_MODES.PERSONAL
    ? '个人分身'
    : (sessionMode === SESSION_MODES.STATELESS ? '单次问答' : '对外 / 群助手');
  const env = normalizeEnvironmentSelector(environment);
  const orcaTargetLabel = env ? `远端 Orca（${String(environmentName || '').trim() || env}）` : '本机 Orca ';
  const lines = [
    `### 💡 企业微信对话指令速查（当前模式：${modeLabel}）`,
    '- **多轮对话 & 多模态**：直接发送文字、图片、视频、Office 文档/文件、图文混排或语音即可；长按历史消息点「引用」可带上下文追问。',
    '- `/stop`（或 `/abort`）：立即中止当前会话正在执行或排队中的任务。',
    '- `/new`（或 `/clear`）：重置当前会话上下文，下一条消息开启全新对话。',
    '- `/once <问题>`：在独立无状态槽位单次执行，不污染当前持久会话。',
  ];
  if (canUseOwnerTools) {
    lines.push(
      '- `/chats [序号|home|new 标题|rename 标题]`：查看并切换桌面 Bot 会话标签页（仅本人单聊）。',
      `- \`/cron [run|pause|resume|runs|add|rm]\`：管理与触发${orcaTargetLabel}定时自动化任务（仅本人单聊）。`,
      '- `/gates [all|approve|reject|resolve]`：查看并手机端一键审批编排阻塞决策门禁（仅本人单聊）。',
      '- `/workers [active|read|show|stop|release]`：查看子 Worker 状态/等待、读取输出与回收终端（仅本人单聊）。',
      `- \`/ps\`：查看${orcaTargetLabel}活跃 Worktree、终端与排队进度（仅本人单聊）。`,
      '- `/send <本机文件绝对路径>`：将本机图片、视频或文件分片上传并发送到当前私聊（仅本人单聊）。',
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
  aheadCount = 0,
} = {}) {
  const ahead = Math.max(0, Number(aheadCount) || 0);
  const formatConfirmedBtnText = (baseLabel) => {
    const cleanBase = String(baseLabel || '已提交').replace(/^✓\s*/, '').replace(/\s*\(排队?\d+.*$/, '').trim();
    if (ahead > 0) {
      const suffix = ` (排${ahead})`;
      const maxBaseChars = Math.max(4, 24 - 2 - suffix.length);
      return `✓ ${sliceCodePoints(cleanBase, maxBaseChars)}${suffix}`;
    }
    return sliceCodePoints(`✓ ${cleanBase}`, 24);
  };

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
          btn.text = formatConfirmedBtnText(clickedLabel);
        }
      }
    }
    if (updated.submit_button && typeof updated.submit_button === 'object') {
      if (!eventKey || String(updated.submit_button.key ?? '') === eventKey) {
        if (!clickedLabel) clickedLabel = String(updated.submit_button.text ?? '').trim();
        updated.submit_button.text = formatConfirmedBtnText(clickedLabel || '已提交');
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
      desc: ahead > 0
        ? `排队等待中（前面还有 ${ahead} 条）…`
        : (eventKey ? `触发动作：${eventKey}` : '正在交由 Orca Bot 处理…'),
    },
    ...(taskId ? { task_id: taskId } : {}),
    button_list: [
      {
        text: ahead > 0 ? sliceCodePoints(`✓ 已入队 (前${ahead}条)`, 24) : '✓ 已受理，处理中',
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

/**
 * 为可复用的手机端控制台选择器卡片（`/chats`、`/cron`、`/workers`）生成原位回执更新：
 *   - 保持 `button_selection` / `select_list` 可继续下拉选择（绝不写入 `disable: true`），同步更新 `selected_id`；
 *   - 每次点击先清理相邻按钮残留的 `✓ ` 前缀，仅在本次命令执行成功（`succeeded !== false`）时为当前按钮打上 `✓ `。
 */
export function buildConsoleCardAckUpdate(originalCard, {
  taskId = '',
  eventKey = '',
  selectedItems = [],
  succeeded = true,
} = {}) {
  if (!originalCard || typeof originalCard !== 'object') {
    return { card: null };
  }
  const updated = clonePlain(originalCard);
  if (taskId && !updated.task_id) updated.task_id = taskId;

  const selectedMap = new Map();
  for (const item of selectedItems) {
    if (item?.questionKey && Array.isArray(item.optionIds) && item.optionIds.length > 0) {
      selectedMap.set(item.questionKey, item.optionIds);
    }
  }

  const hasMultiSelectList = Array.isArray(updated.select_list) && updated.select_list.length > 0;
  const syncSelect = (sel, allowPositionalFallback = false) => {
    if (!sel || typeof sel !== 'object') return;
    delete sel.disable;
    const qKey = String(sel.question_key ?? '');
    const exactChosen = qKey ? selectedMap.get(qKey) : null;
    const fallbackChosen = (
      allowPositionalFallback
      && selectedItems.length === 1
      && (!selectedItems[0]?.questionKey || !qKey)
    )
      ? selectedItems[0]?.optionIds
      : null;
    const chosen = exactChosen || fallbackChosen;
    if (chosen && chosen.length > 0) {
      sel.selected_id = chosen[0];
    }
  };
  if (updated.button_selection) {
    syncSelect(updated.button_selection, !hasMultiSelectList);
  }
  if (Array.isArray(updated.select_list)) {
    const allowSingleFallback = updated.select_list.length === 1 && !updated.button_selection;
    for (const sel of updated.select_list) {
      syncSelect(sel, allowSingleFallback);
    }
  }

  if (Array.isArray(updated.button_list)) {
    for (const btn of updated.button_list) {
      if (!btn || typeof btn !== 'object') continue;
      const cleanBase = String(btn.text ?? '').replace(/^✓\s*/, '').trim();
      if (succeeded !== false && eventKey && String(btn.key ?? '') === eventKey) {
        btn.text = sliceCodePoints(`✓ ${cleanBase || '已执行'}`, 24);
      } else if (cleanBase) {
        btn.text = sliceCodePoints(cleanBase, 24);
      }
    }
  }

  return { card: updated };
}

export function buildCardCallbackPrompt({
  cardTitle = '',
  taskTag = '',
  clickedLabel = '',
  eventKey = '',
  taskId = '',
  optionLabels = [],
  selectedItems = [],
} = {}) {
  const promptLines = ['[企业微信模板卡片交互回调]'];
  if (cardTitle || taskTag) {
    promptLines.push(`- 关联卡片: ${cardTitle || '交互卡片'}${taskTag ? `（标签: ${taskTag}）` : ''}`);
  }
  promptLines.push(
    `- 点击动作: ${clickedLabel || '提交'}${eventKey ? ` (\`event_key: ${eventKey}\`)` : ''}${taskId ? ` · \`task_id: ${taskId}\`` : ''}`,
  );
  if (optionLabels.length > 0) {
    promptLines.push(`- 提交选项: ${optionLabels.join('；')}`);
  } else if (selectedItems.length > 0) {
    const rawSummary = selectedItems.map((s) => `${s.questionKey}=${s.optionIds.join(',')}`).join('；');
    promptLines.push(`- 提交选项: ${rawSummary}`);
  }
  promptLines.push('请根据用户在企业微信卡片上触发的上述动作继续执行相应处理，并直接回复执行结果。');
  return promptLines.join('\n');
}

export function formatQueueReceipt(aheadCount) {
  return aheadCount > 0
    ? `已收到，排队等待中（前面还有 ${aheadCount} 条）…`
    : '已收到，正在处理…';
}

export function normalizePrevBotNames(raw, currentBotName = '') {
  const curLower = String(currentBotName ?? '').trim().toLowerCase();
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = sliceCodePoints(String(item ?? '').trim(), 80);
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (low === curLower || seen.has(low)) continue;
    seen.add(low);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}

export function formatMissingOrcaBotHint(botName, knownBotNames = [], {
  environment = '',
  environmentName = '',
} = {}) {
  const clean = String(botName ?? '').trim() || '未知';
  const env = normalizeEnvironmentSelector(environment);
  const envLabel = String(environmentName ?? '').trim() || env;
  const hostLabel = env ? `远端机器「${envLabel}」的 Orca ` : '本机 Orca ';
  const available = (Array.isArray(knownBotNames) ? knownBotNames : [])
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .slice(0, 6);
  const availHint = available.length > 0 ? `（当前${env ? `「${envLabel}」` : '本机'}可用 Bot：${available.join('、')}）` : '';
  return `❌ 未在${hostLabel}中找到绑定的 Bot「${clean}」${availHint}。若该 Bot 已被重命名或重建，请在桌面端 Orca 打开目标 Bot 右上角的 **WeCom Bot** 面板，点击卡片上的「🔗 重新关联」或在「连接管理 → 绑定 Orca Bot」中一键切换即可恢复（企微密钥、白名单及归属该 Bot 的历史会话均保留）。`;
}

export function normalizeChannelConfig(input, { isNew = false, existing = null } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = [];

  const botId = String(src.botId ?? existing?.botId ?? '').trim();
  const botName = sliceCodePoints(String(src.botName ?? existing?.botName ?? '').trim(), 80);
  const prevExistingBotName = String(existing?.botName ?? '').trim();
  const prevEnvironment = normalizeEnvironmentSelector(existing?.environment ?? '');
  const environment = src.environment !== undefined
    ? normalizeEnvironmentSelector(src.environment)
    : prevEnvironment;
  const envChanged = Boolean(existing && !sameEnvironment(environment, prevEnvironment));
  const environmentName = !environment
    ? ''
    : (src.environmentName !== undefined
      ? sliceCodePoints(String(src.environmentName ?? '').replace(/[\r\n\0]/g, '').trim(), 80)
      : (envChanged
        ? sliceCodePoints(environment, 80)
        : sliceCodePoints(String(existing?.environmentName ?? '').replace(/[\r\n\0]/g, '').trim() || environment, 80)));

  const botNameChanged = Boolean(
    existing
    && (
      envChanged
      || (prevExistingBotName && botName.toLowerCase() !== prevExistingBotName.toLowerCase())
    ),
  );
  const rawName = typeof src.name === 'string' ? src.name.trim() : '';
  const name = sliceCodePoints(rawName || String(existing?.name ?? '').trim() || botName, 60);

  const orcaBotId = src.orcaBotId !== undefined
    ? sliceCodePoints(String(src.orcaBotId ?? '').trim(), 120)
    : (botNameChanged ? '' : sliceCodePoints(String(existing?.orcaBotId ?? '').trim(), 120));
  const orcaBotAgent = src.orcaBotAgent !== undefined
    ? sliceCodePoints(String(src.orcaBotAgent ?? '').trim(), 80)
    : (botNameChanged ? '' : sliceCodePoints(String(existing?.orcaBotAgent ?? '').trim(), 80));
  const orcaWorkspaceId = src.orcaWorkspaceId !== undefined
    ? sliceCodePoints(String(src.orcaWorkspaceId ?? '').trim(), 160)
    : (botNameChanged ? '' : sliceCodePoints(String(existing?.orcaWorkspaceId ?? '').trim(), 160));
  const orcaBotPath = src.orcaBotPath !== undefined
    ? sliceCodePoints(stripSelectorPrefix(src.orcaBotPath), 512)
    : (botNameChanged ? '' : sliceCodePoints(stripSelectorPrefix(existing?.orcaBotPath ?? ''), 512));
  const prevBotNames = src.prevBotNames !== undefined
    ? normalizePrevBotNames(src.prevBotNames, botName)
    : (botNameChanged ? [] : normalizePrevBotNames(existing?.prevBotNames ?? [], botName));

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
    environment,
    environmentName,
    orcaBotId,
    orcaBotAgent,
    orcaWorkspaceId,
    orcaBotPath,
    prevBotNames,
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

/**
 * 异步子任务续推与桌面主聊天同步的自适应退避间隔（2.5s → 5s → 15s → 60s）：
 *   - 刚对话完或存在 `pendingDraft`（生成/稳定中）时保持 2.5s 高响应度；
 *   - 持续空闲后指数退避至 60s（常驻同步主聊天上限 15s），消除 1 小时固定高频 spawn 开销。
 */
export function computeFollowUpPollDelayMs(idlePolls, {
  isLiveOwnerSync = false,
  hasPendingDraft = false,
  baseIntervalMs = FOLLOWUP_INTERVAL_MS,
} = {}) {
  const base = Math.max(200, Number(baseIntervalMs) || FOLLOWUP_INTERVAL_MS);
  const n = Math.max(0, Number(idlePolls) || 0);
  if (hasPendingDraft || n <= 4) return base;
  if (n <= 10) return base * 2;
  if (n <= 18) return base * 6;
  return isLiveOwnerSync ? base * 6 : base * 24;
}

/**
 * 对通道 `sessions` Map 执行过期清理与 LRU 容量淘汰，防止长期对外群助手运行后持久化无界膨胀：
 *   1. 永不淘汰：`STATELESS_SLOT`、`protectedSlots`（正在加锁/排队执行中或常驻同步中的槽位）、`watchUntil > nowTs` 的活跃监听槽位；
 *   2. 空闲超期淘汰：`watchUntil <= nowTs` 且 `updatedAt` 距今超过 `idleTtlMs`（默认 30 天）；
 *   3. 容量上限淘汰：非无状态槽位数超过 `maxSlots`（默认 200）时，按 `updatedAt` 最久未使用顺序淘汰。
 */
export function pruneSessionSlotsMap(sessionsMap, {
  nowTs = Date.now(),
  maxSlots = MAX_SESSION_SLOTS,
  idleTtlMs = SESSION_IDLE_TTL_MS,
  protectedSlots = new Set(),
} = {}) {
  if (!(sessionsMap instanceof Map) || sessionsMap.size === 0) return 0;
  const cap = Math.max(1, Number(maxSlots) || MAX_SESSION_SLOTS);
  const ttl = Math.max(60_000, Number(idleTtlMs) || SESSION_IDLE_TTL_MS);
  let evicted = 0;

  const parseUpdatedTs = (sess) => {
    const parsed = Date.parse(String(sess?.updatedAt ?? ''));
    return Number.isFinite(parsed) ? parsed : nowTs;
  };

  for (const [slotKey, sess] of [...sessionsMap.entries()]) {
    if (slotKey === STATELESS_SLOT || protectedSlots.has(slotKey)) continue;
    if (!sess || typeof sess !== 'object') {
      sessionsMap.delete(slotKey);
      evicted += 1;
      continue;
    }
    const watchUntil = Number(sess.watchUntil || 0);
    if (watchUntil > nowTs) continue;
    const updatedTs = parseUpdatedTs(sess);
    if ((nowTs - updatedTs) > ttl) {
      sessionsMap.delete(slotKey);
      evicted += 1;
    }
  }

  let persistentCount = 0;
  const evictable = [];
  for (const [slotKey, sess] of sessionsMap.entries()) {
    if (slotKey === STATELESS_SLOT) continue;
    persistentCount += 1;
    if (protectedSlots.has(slotKey)) continue;
    const watchUntil = Number(sess?.watchUntil || 0);
    if (watchUntil > nowTs && sess?.pendingDraft) continue;
    evictable.push({
      slotKey,
      tier: watchUntil <= nowTs ? 0 : 1,
      updatedTs: parseUpdatedTs(sess),
    });
  }

  if (persistentCount > cap && evictable.length > 0) {
    evictable.sort((a, b) => (a.tier - b.tier) || (a.updatedTs - b.updatedTs));
    const needDrop = Math.min(persistentCount - cap, evictable.length);
    for (let i = 0; i < needDrop; i++) {
      sessionsMap.delete(evictable[i].slotKey);
      evicted += 1;
    }
  }

  return evicted;
}

export function buildChannelTestMarkdown({ channelConfig, targetDisplay, nowTs }) {
  const modeLabel = channelConfig?.sessionMode === SESSION_MODES.PERSONAL
    ? '个人分身'
    : (channelConfig?.sessionMode === SESSION_MODES.STATELESS ? '单次问答' : '对外 / 群助手');
  const timeStr = formatTimeHMS(nowTs);
  const botLabel = formatBotDisplayLabel(
    channelConfig?.botName || '',
    channelConfig?.environment || '',
    channelConfig?.environmentName || '',
  );
  return [
    '🔔 **WeCom Bot 连通性测试消息**',
    `- 机器人：\`${channelConfig?.name || ''}\` → Orca Bot「${botLabel}」（${modeLabel}）`,
    `- 送达会话：\`${targetDisplay}\``,
    `- 发送时间：${timeStr}`,
  ].join('\n');
}

export function buildStatusSummary(channelsIter, { showStatusBar = true } = {}) {
  const channels = [...channelsIter];
  const total = channels.length;
  let online = 0;
  let hasAuthFailed = false;
  let hasConflict = false;
  let hasConnecting = false;
  const details = [];

  for (const ch of channels) {
    const snap = ch.gateway?.snapshot();
    const st = snap?.state || GATEWAY_STATE.OFFLINE;
    const label = snap?.stateLabel || gatewayStateLabel(st);
    if (st === GATEWAY_STATE.ONLINE) online += 1;
    else if (st === GATEWAY_STATE.AUTH_FAILED) hasAuthFailed = true;
    else if (st === GATEWAY_STATE.CONFLICT) hasConflict = true;
    else if (st === GATEWAY_STATE.CONNECTING || st === GATEWAY_STATE.RECONNECTING) hasConnecting = true;
    details.push(`${ch.config.name}（${label}）`);
  }

  let statusPayload;
  if (showStatusBar === false) {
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

  return { online, total, statusPayload };
}

export function buildChannelSnapshotView(ch, {
  knownBots = null,
  knownEnvironments = [],
  failedEnvironments = [],
  loadedEnvironments = null,
} = {}) {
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
  const effectiveOwner = resolveEffectiveOwnerId(ch.config);
  const env = normalizeEnvironmentSelector(ch.config.environment);
  const envName = env ? (String(ch.config.environmentName || '').trim() || env) : '';
  const botMatch = Array.isArray(knownBots) && (knownBots.length > 0 || (Array.isArray(loadedEnvironments) && loadedEnvironments.length > 0) || failedEnvironments.length > 0)
    ? matchKnownOrcaBot(ch.config, knownBots, {
      knownEnvironments,
      failedEnvironments,
      loadedEnvironments,
    })
    : { kind: 'indeterminate', reason: '' };

  return {
    id: ch.config.id,
    name: ch.config.name,
    botName: ch.config.botName,
    environment: env,
    environmentName: envName,
    isRemote: isRemoteEnvironment(env),
    botDisplayLabel: formatBotDisplayLabel(ch.config.botName, env, envName),
    orcaBotId: ch.config.orcaBotId || '',
    orcaWorkspaceId: ch.config.orcaWorkspaceId || '',
    botMissing: botMatch.kind === 'missing',
    envUnreachable: isRemoteEnvironment(env) && botMatch.reason === 'environment_unreachable',
    botIdMasked: maskToken(ch.config.botId),
    sessionMode: ch.config.sessionMode,
    sessionCount: persistentSessions,
    strictAllowlist: ch.config.strictAllowlist !== false,
    allowedUsers: [...ch.config.allowedUsers],
    userAliases: { ...(ch.config.userAliases || {}) },
    ownerUserId: ch.config.ownerUserId || '',
    effectiveOwnerId: effectiveOwner,
    syncDesktopChat: Boolean(ch.config.syncDesktopChat),
    defaultChatTarget: ch.config.defaultChatTarget || '',
    lastChatTarget: ch.lastChatTarget || '',
    recentTargets: [...new Set([
      ...(Array.isArray(ch.recentTargets) ? ch.recentTargets : []),
      ch.lastChatTarget || '',
      ...(effectiveOwner ? [`single:${effectiveOwner}`] : []),
    ].filter(Boolean))].slice(0, 6),
    blockedSenders: pendingBlocked,
    awaitingFirstReply: Boolean(ch.awaitingFirstReply),
    state: gw.state,
    stateLabel: gw.stateLabel,
    detail: gw.detail,
    pendingTasks: ch.queue.pendingCount + (
      typeof ch.coalescer?.pendingCount === 'number'
        ? ch.coalescer.pendingCount
        : (ch.coalesceBuffers instanceof Map ? ch.coalesceBuffers.size : 0)
    ),
    runningTasks: ch.queue.activeCount,
    lastActiveText: gw.lastActiveAt ? formatTimeHMS(gw.lastActiveAt) : '—',
  };
}

const STANDALONE_MEDIA_PROMPT_TAIL_RE = /\n请直接读取并(?:查看该本地图片|分析该本地(?:视频)?)文件后回应用户[^\n]*$/;

/**
 * 将同一发送者在突发窗口内连续到达的多条企微消息（例如「转发图片/文件 + 附带给朋友留言」被企微拆成两条独立回调）
 * 合并为单轮连贯提示词：
 *   - 无论网关先推图片还是先推留言文字，始终将本地附件路径块置顶、用户提问紧随其后，消除先答空问题再单独读图的割裂轮次；
 *   - 自动选定最末尾回调作为主回复流式气泡，并返回需原位收口的早期已开启流式气泡列表（`supersededStreams`）。
 */
export function mergeCoalescedInboundItems(items = []) {
  const valid = Array.isArray(items) ? items.filter(Boolean) : [];
  if (valid.length === 0) {
    return {
      text: '',
      msgId: '',
      callbackReqId: '',
      streamId: '',
      primaryReceiptSent: false,
      quoted: null,
      senderId: '',
      senderName: '',
      supersededStreams: [],
      coalescedCount: 0,
    };
  }

  if (valid.length === 1) {
    const only = valid[0];
    return {
      text: String(only.rawText ?? '').trim(),
      msgId: String(only.msgId ?? ''),
      callbackReqId: String(only.callbackReqId ?? ''),
      streamId: String(only.streamId ?? ''),
      primaryReceiptSent: Boolean(only.receiptSent),
      quoted: only.quoted || null,
      senderId: String(only.senderId ?? ''),
      senderName: String(only.senderName ?? ''),
      supersededStreams: [],
      coalescedCount: 1,
    };
  }

  let primaryIdx = -1;
  for (let i = valid.length - 1; i >= 0; i--) {
    if (valid[i].callbackReqId && valid[i].streamId) {
      primaryIdx = i;
      break;
    }
  }
  if (primaryIdx < 0) {
    for (let i = valid.length - 1; i >= 0; i--) {
      if (valid[i].callbackReqId) {
        primaryIdx = i;
        break;
      }
    }
  }
  if (primaryIdx < 0) primaryIdx = valid.length - 1;

  const primary = valid[primaryIdx];
  const supersededStreams = [];
  for (let i = 0; i < valid.length; i++) {
    if (i === primaryIdx) continue;
    const it = valid[i];
    if (it.callbackReqId && it.streamId) {
      supersededStreams.push({
        callbackReqId: String(it.callbackReqId),
        streamId: String(it.streamId),
      });
    }
  }

  const pureMediaBlocks = [];
  const textBlocks = [];
  for (const it of valid) {
    const raw = String(it.rawText ?? '').trim();
    if (!raw) continue;
    if (it.msgType === 'image' || it.msgType === 'file' || it.msgType === 'video') {
      pureMediaBlocks.push(raw.replace(STANDALONE_MEDIA_PROMPT_TAIL_RE, '').trim());
    } else {
      textBlocks.push(raw);
    }
  }

  const isRemoteBatch = valid.some((it) => Boolean(it.isRemote));
  let combinedText = '';
  if (pureMediaBlocks.length > 0 && textBlocks.length > 0) {
    combinedText = isRemoteBatch
      ? [pureMediaBlocks.join('\n\n'), textBlocks.join('\n\n')].join('\n\n')
      : [
        pureMediaBlocks.join('\n\n'),
        textBlocks.join('\n\n'),
        '（请直接读取并结合上述本地附件回应用户；如需向企微回传生成的本地图片或文件，可在回复末尾附上 `[[wecom:file:/绝对路径]]`。）',
      ].join('\n\n');
  } else if (pureMediaBlocks.length > 0) {
    combinedText = isRemoteBatch
      ? pureMediaBlocks.join('\n\n')
      : [
        pureMediaBlocks.join('\n\n'),
        '请直接读取并查看上述本地附件文件后回应用户；如需向企微回传生成的本地图片或文件，可在回复末尾附上 `[[wecom:file:/绝对路径]]`。',
      ].join('\n\n');
  } else {
    combinedText = textBlocks.join('\n\n');
  }

  const quoteTexts = [];
  let quoteTaskTag = '';
  for (const it of valid) {
    const qt = String(it.quoted?.text ?? '').trim();
    if (qt && !quoteTexts.includes(qt)) quoteTexts.push(qt);
    if (!quoteTaskTag && it.quoted?.taskTag) {
      quoteTaskTag = String(it.quoted.taskTag).trim();
    }
  }
  const mergedQuote = (quoteTexts.length > 0 || quoteTaskTag)
    ? { text: quoteTexts.join('\n').slice(0, 1200), taskTag: quoteTaskTag }
    : null;

  const lastItem = valid[valid.length - 1];
  return {
    text: combinedText,
    msgId: String(primary.msgId || lastItem.msgId || ''),
    callbackReqId: String(primary.callbackReqId ?? ''),
    streamId: String(primary.streamId ?? ''),
    primaryReceiptSent: Boolean(primary.receiptSent),
    quoted: mergedQuote,
    senderId: String(lastItem.senderId ?? ''),
    senderName: String(lastItem.senderName ?? ''),
    supersededStreams,
    coalescedCount: valid.length,
  };
}

export function buildEnterChatWelcomePayload({
  config,
  senderId = '',
  allowed = false,
  permReply = '',
  canUseOwnerTools = false,
  taskId = '',
} = {}) {
  const botTitle = sliceCodePoints(String(config?.name || config?.botName || 'Orca 助手').trim(), 24);
  const modeLabel = config?.sessionMode === SESSION_MODES.PERSONAL
    ? '个人分身'
    : (config?.sessionMode === SESSION_MODES.STATELESS ? '单次问答' : '对外 / 群助手');
  const safeTaskId = String(taskId || newFrameReqId('wlc')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);

  const env = normalizeEnvironmentSelector(config?.environment);
  const envLabel = env ? (String(config?.environmentName || '').trim() || env) : '';

  if (allowed) {
    const buttons = [
      { text: '💡 指令帮助', style: 1, key: BUILTIN_CARD_KEYS.HELP },
      { text: '🧹 开启新对话', style: 2, key: BUILTIN_CARD_KEYS.NEW },
    ];
    if (canUseOwnerTools) {
      buttons.push({ text: '📊 运行状态', style: 2, key: BUILTIN_CARD_KEYS.PS });
    }
    return {
      msgtype: 'template_card',
      template_card: {
        card_type: 'button_interaction',
        source: { desc: 'WeCom Bot · Orca' },
        main_title: {
          title: sliceCodePoints(`👋 欢迎使用 ${botTitle}`, 34),
          desc: sliceCodePoints(
            env ? `模式：${modeLabel} · 远端 Orca (${envLabel})` : `模式：${modeLabel} · 已连接本机 Orca`,
            42,
          ),
        },
        sub_title_text: '直接发送文字、图片、视频、Office 文档或语音即可对话，也可点击快捷操作：',
        task_id: safeTaskId,
        button_list: buttons,
      },
    };
  }

  const effectiveOwnerId = resolveEffectiveOwnerId(config);
  const uid = String(senderId ?? '').trim();
  if (effectiveOwnerId && uid) {
    return {
      msgtype: 'template_card',
      template_card: {
        card_type: 'button_interaction',
        source: { desc: 'WeCom Bot · 访问保护' },
        main_title: {
          title: sliceCodePoints(`🔒 ${botTitle} 需授权访问`, 34),
          desc: sliceCodePoints(`你的企微账号：${uid}`, 42),
        },
        sub_title_text: '点击下方按钮可一键向机器人管理员发送白名单审批卡片，也可以直接发 /apply 你的姓名 附带备注：',
        task_id: safeTaskId,
        button_list: [
          { text: '🙋 申请访问权限', style: 1, key: BUILTIN_CARD_KEYS.PAIR_APPLY },
        ],
      },
    };
  }

  const fallbackText = String(permReply || '').replace(/[*`]/g, '').trim()
    || `当前机器人启用了白名单保护，请在桌面端 Orca 的 WeCom Bot 面板中放行账号 ${uid || ''}。`;
  return {
    msgtype: 'text',
    text: { content: fallbackText },
  };
}

export function buildApplicantRequestUpdatedCard(originalCard, { alreadyPending = false, taskId = '' } = {}) {
  const baseTitle = sliceCodePoints(String(originalCard?.main_title?.title || '🔒 访问权限申请已提交'), 34);
  const baseDesc = sliceCodePoints(String(originalCard?.main_title?.desc || '等待机器人管理员审批'), 42);
  const safeTaskId = String(taskId || originalCard?.task_id || newFrameReqId('pair_req')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);
  return {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 访问保护' },
    main_title: { title: baseTitle, desc: baseDesc },
    sub_title_text: alreadyPending
      ? '访问申请已在等待管理员审批中，批准后将第一时间通知你。'
      : '已向机器人管理员推送审批卡片，批准后将自动通知你开始对话。',
    task_id: safeTaskId,
    button_list: [
      { text: '✓ 已发送申请', style: 2, key: BUILTIN_CARD_KEYS.PAIR_APPLY },
    ],
  };
}

export function buildOwnerPairingApprovalCard({
  channelName = '',
  botName = '',
  applicantId = '',
  applicantName = '',
  note = '',
  nowTs = Date.now(),
  taskId = '',
} = {}) {
  const uid = String(applicantId ?? '').trim();
  const cleanAlias = sanitizeUserAlias(note || applicantName || '');
  const safeTaskId = String(taskId || newFrameReqId('pair_adm')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);
  let encodedUid = encodeURIComponent(uid);
  if (encodedUid.length > 88) {
    let cut = 88;
    if (encodedUid[cut - 1] === '%') cut -= 1;
    else if (encodedUid[cut - 2] === '%') cut -= 2;
    encodedUid = encodedUid.slice(0, cut);
  }
  const fields = [
    { keyname: '申请人', value: sliceCodePoints(uid, 30) || '未知' },
  ];
  if (cleanAlias && cleanAlias !== uid) {
    fields.push({ keyname: '备注', value: sliceCodePoints(cleanAlias, 30) });
  }
  fields.push(
    { keyname: '机器人', value: sliceCodePoints(String(channelName || botName || 'Orca'), 30) },
    { keyname: '时间', value: formatTimeHMS(nowTs) },
  );
  return {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 白名单审批' },
    main_title: {
      title: '🔑 收到新的机器人访问申请',
      desc: sliceCodePoints(`绑定 Orca Bot：${String(botName || channelName || 'Orca')}`, 42),
    },
    sub_title_text: '批准后将自动把该成员加入当前机器人的独立白名单并通知对方：',
    horizontal_content_list: fields,
    task_id: safeTaskId,
    button_list: [
      { text: '✅ 批准加入白名单', style: 1, key: `${BUILTIN_CARD_KEYS.PAIR_APPROVE_PREFIX}${encodedUid}` },
      { text: '❌ 忽略 / 拒绝', style: 2, key: `${BUILTIN_CARD_KEYS.PAIR_REJECT_PREFIX}${encodedUid}` },
    ],
  };
}

export function parseBuiltinPairingAdminKey(eventKey) {
  const key = String(eventKey ?? '').trim();
  if (key.startsWith(BUILTIN_CARD_KEYS.PAIR_APPROVE_PREFIX)) {
    const raw = key.slice(BUILTIN_CARD_KEYS.PAIR_APPROVE_PREFIX.length);
    try { return { decision: 'approve', applicantId: decodeURIComponent(raw).trim() }; } catch { return { decision: 'approve', applicantId: raw.trim() }; }
  }
  if (key.startsWith(BUILTIN_CARD_KEYS.PAIR_REJECT_PREFIX)) {
    const raw = key.slice(BUILTIN_CARD_KEYS.PAIR_REJECT_PREFIX.length);
    try { return { decision: 'reject', applicantId: decodeURIComponent(raw).trim() }; } catch { return { decision: 'reject', applicantId: raw.trim() }; }
  }
  return null;
}

export function buildResolvedOwnerPairingCard(originalCard, {
  approved = false,
  applicantId = '',
  alias = '',
  nowTs = Date.now(),
  taskId = '',
} = {}) {
  const uid = String(applicantId ?? '').trim();
  const display = alias && alias !== uid ? `${alias} (${uid})` : uid;
  const safeTaskId = String(taskId || originalCard?.task_id || newFrameReqId('pair_done')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);
  const fields = Array.isArray(originalCard?.horizontal_content_list)
    ? clonePlain(originalCard.horizontal_content_list)
    : [{ keyname: '申请人', value: sliceCodePoints(uid, 30) || '未知' }];
  return {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 白名单审批' },
    main_title: {
      title: approved ? '✅ 已批准加入白名单' : '🚫 已忽略该访问申请',
      desc: sliceCodePoints(`${display} · ${formatTimeHMS(nowTs)}`, 42),
    },
    sub_title_text: approved
      ? '该成员现已获得当前机器人的对话权限，如需撤回可在桌面端 WeCom Bot 面板移除。'
      : '本次未授予访问权限，对方仍处于白名单拦截状态。',
    horizontal_content_list: fields,
    task_id: safeTaskId,
    button_list: [
      {
        text: approved ? '✓ 已批准放行' : '✓ 已拒绝申请',
        style: approved ? 1 : 2,
        key: approved ? `${BUILTIN_CARD_KEYS.PAIR_APPROVE_PREFIX}done` : `${BUILTIN_CARD_KEYS.PAIR_REJECT_PREFIX}done`,
      },
    ],
  };
}
