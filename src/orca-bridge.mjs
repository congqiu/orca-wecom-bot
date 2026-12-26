// 本机 Orca CLI 会话驱动、按需身份信封、实时工具进度与异步续推水位线引擎：
//   - 跨平台寻址、子进程执行器与工作区/MCP 辅助统一由 ./orca-cli-locator.mjs 提供并在此完整重导出
//   - 持久多轮会话（自动绑定 Home Chat + 多用户独立会话标签页 + 关闭自愈）与单次无状态会话（复用单槽位原地 /clear）
//   - 生成期间增量流式读取（严格后置锚点 + 单调工具步数）+ 子 Worker 异步回报与桌面主聊天同步（无纯文本哈希误吞）

import {
  composeStreamWithThinkBlock, digest24, sanitizeEnvelopeToken, scrubSecrets,
} from './sanitize.mjs';
import {
  NOTIFY_MCP_NAME,
  bareSessionId,
  buildCleanChildEnv,
  buildMcpShellCommand,
  candidateResourcesDirs,
  checkOrcaBotHealth,
  collectBotOwnedSessionIds,
  createOrcaCliExecutor,
  defaultOrcaCliExecutor,
  findOrcaBotByOwnedSessions,
  formatSessionSelector,
  hasMountedToolInCliOutput,
  inspectWorktreesMarkdown,
  isAppImageMainBinary,
  isAppImageRootPath,
  isUnknownOrcaBotError,
  listOrcaBots,
  locateNodeRuntime,
  locateOrcaCli,
  matchKnownOrcaBot,
  mountNotifyMcp,
  normalizeWorktreeSelector,
  openPluginPanel,
  parseBotChats,
  parseBotsArray,
  parseLooseJson,
  parsePluginKeyFromList,
  refreshNotifyMcpIfMounted,
  resolveFocusedTarget,
  stripSelectorPrefix,
  summarizeCliFailure,
  unwrapPayload,
} from './orca-cli-locator.mjs';

export {
  NOTIFY_MCP_NAME,
  bareSessionId,
  buildCleanChildEnv,
  buildMcpShellCommand,
  candidateResourcesDirs,
  checkOrcaBotHealth,
  collectBotOwnedSessionIds,
  createOrcaCliExecutor,
  defaultOrcaCliExecutor,
  findOrcaBotByOwnedSessions,
  formatSessionSelector,
  hasMountedToolInCliOutput,
  inspectWorktreesMarkdown,
  isAppImageMainBinary,
  isAppImageRootPath,
  isUnknownOrcaBotError,
  listOrcaBots,
  locateNodeRuntime,
  locateOrcaCli,
  matchKnownOrcaBot,
  mountNotifyMcp,
  normalizeWorktreeSelector,
  openPluginPanel,
  parseBotChats,
  parseBotsArray,
  parseLooseJson,
  parsePluginKeyFromList,
  refreshNotifyMcpIfMounted,
  resolveFocusedTarget,
  stripSelectorPrefix,
  summarizeCliFailure,
  unwrapPayload,
};

function sessionIdFromChatRow(row) {
  if (!row || typeof row !== 'object') return '';
  return String(
    row.orcaSessionId ?? row.sessionId ?? row.session_id ?? row.chatId ?? row.id ?? '',
  ).trim();
}

function isPrimaryHomeChat(row, homeChatId = '') {
  if (!row || typeof row !== 'object') return false;
  const id = bareSessionId(sessionIdFromChatRow(row));
  if (homeChatId && id && id === bareSessionId(homeChatId)) return true;
  if (row.isHome === true || row.home === true) return true;
  const kind = String(row.kind ?? row.type ?? row.role ?? '').toLowerCase();
  if (kind === 'home' || kind === 'home_chat' || kind === 'primary') return true;
  return /^home(?:\s+chat)?$/i.test(String(row.title ?? row.name ?? '').trim());
}

export function formatCallerEnvelope(caller = null) {
  if (!caller || typeof caller !== 'object') return '';
  const kind = caller.chatKind === 'group' ? 'group' : 'single';
  const chatTarget = sanitizeEnvelopeToken(caller.chatTarget, 64);
  const senderId = sanitizeEnvelopeToken(caller.senderId, 64);
  const senderName = sanitizeEnvelopeToken(caller.senderName, 36);
  const isOwner = caller.isOwner === true;

  const sourceLabel = kind === 'group'
    ? `企业微信群聊${chatTarget ? ` (${chatTarget})` : ''}`
    : '企业微信单聊';
  let speakerLabel = '未知成员';
  if (senderName && senderId && senderName !== senderId) {
    speakerLabel = `${senderName} (userid: ${senderId})`;
  } else if (senderId) {
    speakerLabel = `userid: ${senderId}`;
  } else if (senderName) {
    speakerLabel = senderName;
  }
  const roleLabel = isOwner ? 'Bot 创建者本人' : '外部协作成员';
  return `[消息来源: ${sourceLabel} | 发言人: ${speakerLabel} | 身份: ${roleLabel}]`;
}

const CALLER_ENVELOPE_LINE_RE = /^\[消息来源:\s*.+\|\s*发言人:\s*.+\|\s*身份:\s*(?:Bot 创建者本人|外部协作成员)\]$/;
const SPOOFED_ENVELOPE_HINT_RE = /\[\s*(?:消息来源|发言人|身份)\s*[:：]|身份\s*[:：]\s*(?:Bot\s*)?创建者/i;
const INTERNAL_WAKEUP_LINE_RE = /^\[\s*(?:subagent|system|internal)\b/i;

export const EMPTY_BASELINE_WATERMARK = '__seeded_empty__';

export function isInternalWakeupText(text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  if (INTERNAL_WAKEUP_LINE_RE.test(t)) return true;
  if (/^<(?:SYSTEM_MESSAGE|EPHEMERAL_MESSAGE)\b/i.test(t)) return true;
  if (t.startsWith('[系统指令] 用户已在企业微信发送 /stop')) return true;
  return false;
}

export function extractLeadingCallerEnvelope(entryText) {
  const firstLine = String(entryText ?? '').split('\n', 1)[0].trim();
  return CALLER_ENVELOPE_LINE_RE.test(firstLine) ? firstLine : '';
}

export function findLastDeclaredCallerEnvelope(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i];
    if (!m || m.role !== 'user') continue;
    const env = extractLeadingCallerEnvelope(m.text);
    if (env) return env;
  }
  return '';
}

function hasRealEntryId(entry) {
  const id = String(entry?.id ?? '').trim();
  return Boolean(id && id !== 'single' && id !== 'raw');
}

function entryWatermarkSig(entries, index) {
  const m = entries[index];
  const text = String(m?.text ?? '').trim();
  if (hasRealEntryId(m)) {
    return digest24(`entry|${String(m.id).trim()}|${text}`);
  }
  let ordinal = 0;
  let prevUser = '';
  for (let k = 0; k <= index; k++) {
    const item = entries[k];
    if (!item) continue;
    if (item.role === 'user' && k < index) {
      prevUser = String(item.text ?? '').trim();
      ordinal = 0;
    } else if (item.role === 'assistant' && String(item.text ?? '').trim() === text) {
      ordinal += 1;
    }
  }
  return digest24(`keyless|${ordinal}|${prevUser.slice(0, 120)}|${text}`);
}

export function computeAssistantWatermarks(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const assistantIndices = [];
  for (let i = 0; i < entries.length; i++) {
    const m = entries[i];
    if (m && m.role === 'assistant' && String(m.text ?? '').trim()) {
      assistantIndices.push(i);
    }
  }
  const tailIndices = assistantIndices.slice(-16);
  const out = [];
  for (const idx of tailIndices) {
    const sig = entryWatermarkSig(entries, idx);
    if (!out.includes(sig)) out.push(sig);
  }
  return out;
}

function hasUnwatermarkedHumanTurn(beforeEntries = [], knownWatermarks = null) {
  if (!Array.isArray(knownWatermarks) || knownWatermarks.length === 0) return false;
  if (!Array.isArray(beforeEntries) || beforeEntries.length === 0) return false;

  const known = new Set(knownWatermarks);
  let anchorIdx = -1;
  for (let i = beforeEntries.length - 1; i >= 0; i--) {
    const m = beforeEntries[i];
    if (!m || m.role !== 'assistant') continue;
    if (known.has(entryWatermarkSig(beforeEntries, i))) {
      anchorIdx = i;
      break;
    }
  }
  if (anchorIdx < 0) return true;

  for (let i = anchorIdx + 1; i < beforeEntries.length; i++) {
    const m = beforeEntries[i];
    if (!m || m.role !== 'user') continue;
    if (!isInternalWakeupText(m.text)) return true;
  }
  return false;
}

/**
 * 智能按需决定当前轮次是否需要前置注入来信身份信封：
 *   1. 「个人分身」模式下创建者本人的单聊直连桌面 Home Chat，全程免注入前缀（与桌面直连体验一致）；
 *   2. 防提示词伪造：若消息体或引用文本含有疑似 `[消息来源:` / `[身份:` / `身份: Bot 创建者` 伪造标记，强制置顶注入真实信封；
 *   3. 若桌面端有人在该企微独立标签页插话（存在未纳入水位线的非唤醒 user 消息），重新注入信封明确切回企微发言人；
 *   4. 其余场景（对外单聊、非本人单聊、群聊、单次问答）：仅在会话首轮、清空重置后、超出最近上下文读取窗口、
 *      或群聊切换发言人/身份时注入一次；同一发言人连续追问不再重复注入。
 */
export function shouldInjectCallerEnvelope(
  caller,
  { beforeEntries = [], knownWatermarks = null, promptBody = '' } = {},
) {
  const envelope = formatCallerEnvelope(caller);
  if (!envelope) return false;

  if (
    caller?.sessionMode === 'personal'
    && caller?.chatKind !== 'group'
    && caller?.isOwner === true
  ) {
    return false;
  }

  if (SPOOFED_ENVELOPE_HINT_RE.test(String(promptBody ?? ''))) {
    return true;
  }

  if (hasUnwatermarkedHumanTurn(beforeEntries, knownWatermarks)) {
    return true;
  }

  const lastEnvelope = findLastDeclaredCallerEnvelope(beforeEntries);
  if (!lastEnvelope) return true;
  return lastEnvelope !== envelope;
}

export async function resolveBotHomeSession({
  botName,
  occupiedIds = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const bot = String(botName ?? '').trim();
  if (!bot) return { ok: false, error: '未指定目标 Orca Bot 名称' };

  const occupied = new Set((Array.isArray(occupiedIds) ? occupiedIds : []).map(bareSessionId).filter(Boolean));
  const chatsRes = await runCli(['bot', 'chats', '--bot', bot, '--json']);
  if (!chatsRes.ok) {
    return { ok: false, error: summarizeCliFailure(chatsRes) };
  }
  const info = parseBotChats(parseLooseJson(chatsRes.stdout));
  if (info.homeChatId && !occupied.has(bareSessionId(info.homeChatId))) {
    return { ok: true, sessionId: formatSessionSelector(info.homeChatId) };
  }
  const homeRow = info.chats.find((r) => isPrimaryHomeChat(r, info.homeChatId));
  const homeRowId = sessionIdFromChatRow(homeRow);
  if (homeRowId && !occupied.has(bareSessionId(homeRowId))) {
    return { ok: true, sessionId: formatSessionSelector(homeRowId) };
  }
  return { ok: false, error: '尚未找到主聊天（Home Chat）会话' };
}

export async function allocateBotSession({
  botName,
  slotLabel = '企微会话',
  occupiedIds = [],
  preferHomeChat = false,
  protectHomeChat = false,
  forceFresh = false,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const bot = String(botName ?? '').trim();
  if (!bot) return { ok: false, error: '未指定目标 Orca Bot 名称' };

  const occupied = new Set((Array.isArray(occupiedIds) ? occupiedIds : []).map(bareSessionId).filter(Boolean));
  const chatsRes = await runCli(['bot', 'chats', '--bot', bot, '--json']);
  if (chatsRes.notFound) {
    return { ok: false, error: '未找到本机 orca / orca-ide CLI，请确认 Orca 正在运行' };
  }

  let chats = [];
  let homeChatId = '';
  let worktreeSelector = '';
  if (chatsRes.ok) {
    const info = parseBotChats(parseLooseJson(chatsRes.stdout));
    chats = info.chats;
    homeChatId = info.homeChatId;
    worktreeSelector = info.worktreeSelector;
  }

  if (!forceFresh && preferHomeChat && !protectHomeChat) {
    if (homeChatId && !occupied.has(bareSessionId(homeChatId))) {
      return { ok: true, sessionId: formatSessionSelector(homeChatId), launched: false };
    }
    const homeRow = chats.find((r) => isPrimaryHomeChat(r, homeChatId));
    const homeRowId = sessionIdFromChatRow(homeRow);
    if (homeRowId && !occupied.has(bareSessionId(homeRowId))) {
      return { ok: true, sessionId: formatSessionSelector(homeRowId), launched: false };
    }
    const spare = chats.find((r) => {
      const id = bareSessionId(sessionIdFromChatRow(r));
      return id && !occupied.has(id);
    });
    if (spare) {
      return { ok: true, sessionId: formatSessionSelector(sessionIdFromChatRow(spare)), launched: false };
    }
  }

  if (!worktreeSelector) {
    const botsRes = await listOrcaBots({ runCli });
    if (botsRes.ok) {
      const hit = botsRes.bots.find((b) => b.name.toLowerCase() === bot.toLowerCase());
      if (hit) {
        worktreeSelector = normalizeWorktreeSelector(hit.path || hit.workspaceId);
      }
    }
  }

  if (worktreeSelector) {
    let launchRes = await runCli(['agent', 'launch', '--surface', 'chat', '--worktree', worktreeSelector, '--json']);
    if (!launchRes.ok) {
      launchRes = await runCli(['agent', 'launch', '--worktree', worktreeSelector, '--json']);
    }
    if (launchRes.ok) {
      const root = unwrapPayload(parseLooseJson(launchRes.stdout)) || {};
      const newId = String(
        root.orcaSessionId ?? root.sessionId ?? root.session_id ?? root.outcome?.sessionId ?? root.agent?.sessionId ?? root.id ?? '',
      ).trim();
      if (newId) {
        const cleanLabel = String(slotLabel || '会话').trim();
        const title = cleanLabel.startsWith('企微')
          ? cleanLabel.slice(0, 36)
          : `企微 · ${cleanLabel.slice(0, 32)}`;
        await runCli(['chat', 'rename', '--session', bareSessionId(newId), '--name', title, '--json']).catch(() => {});
        return { ok: true, sessionId: formatSessionSelector(newId), launched: true };
      }
    }
  }

  if (protectHomeChat) {
    const nonHomeSpare = chats.find((r) => {
      if (isPrimaryHomeChat(r, homeChatId)) return false;
      const id = bareSessionId(sessionIdFromChatRow(r));
      return id && !occupied.has(id);
    });
    if (nonHomeSpare) {
      return { ok: true, sessionId: formatSessionSelector(sessionIdFromChatRow(nonHomeSpare)), launched: false };
    }
    const detail = !chatsRes.ok
      ? summarizeCliFailure(chatsRes)
      : `无法为 Bot「${bot}」新建独立企微会话标签页（已保护桌面主聊天 Home Chat 不被占用），请确认该 Bot 工作区已在 Orca 中就绪`;
    return { ok: false, error: detail };
  }

  const fallback = homeChatId || sessionIdFromChatRow(chats[0]);
  if (fallback) {
    return { ok: true, sessionId: formatSessionSelector(fallback), launched: false };
  }

  const detail = !chatsRes.ok
    ? summarizeCliFailure(chatsRes)
    : `Bot「${bot}」下暂无可用聊天会话，请先在 Orca 左侧打开一次该 Bot`;
  return { ok: false, error: detail };
}

const TRANSIENT_MODEL_RETRY_SINGLE_LINE_RE = /^\s*Model request failed;\s*retrying\s*\(attempt\s+\d+(?:\/\d+)?\)\s*·\s*in\s+\S+.*$/i;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const NON_REPLY_BLOCK_KINDS = new Set([
  'thinking', 'reasoning', 'tool_use', 'tool_result', 'tool_call',
  'mcp_tool_call', 'mcp_tool_result', 'function_call', 'function_call_output',
  'command_execution', 'status', 'notice', 'system', 'event', 'retry', 'error_retry',
]);

export function stripTransientRetryBanners(raw) {
  const s = String(raw ?? '').trim();
  if (!s || !/Model request failed;/i.test(s)) return s;

  const lines = s.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let fenceChar = '';
  let fenceMinLen = 0;
  let droppedAny = false;
  let outsideBlankCount = 0;

  for (const line of lines) {
    if (fenceChar) {
      kept.push(line);
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceMinLen
        && trimmed[0] === fenceChar
        && [...trimmed].every((ch) => ch === fenceChar)
      ) {
        fenceChar = '';
        fenceMinLen = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      outsideBlankCount = 0;
      fenceChar = fenceMatch[1][0];
      fenceMinLen = fenceMatch[1].length;
      kept.push(line);
      continue;
    }

    if (TRANSIENT_MODEL_RETRY_SINGLE_LINE_RE.test(line)) {
      droppedAny = true;
      continue;
    }

    if (line.trim() === '') {
      outsideBlankCount += 1;
      if (outsideBlankCount <= 1 || !droppedAny) {
        kept.push('');
      }
      continue;
    }

    outsideBlankCount = 0;
    kept.push(line);
  }

  if (!droppedAny) return s;
  return kept.join('\n').trim();
}

function flattenContentBlocks(content, { stripRetryBanners = true } = {}) {
  const cleanText = (val) => (
    stripRetryBanners ? stripTransientRetryBanners(val) : String(val ?? '').trim()
  );
  if (typeof content === 'string') return cleanText(content);
  if (Array.isArray(content)) {
    const pieces = [];
    for (const blk of content) {
      if (typeof blk === 'string') {
        const cleaned = cleanText(blk);
        if (cleaned) pieces.push(cleaned);
      } else if (blk && typeof blk === 'object') {
        const kind = String(blk.type ?? blk.kind ?? 'text').toLowerCase();
        if (NON_REPLY_BLOCK_KINDS.has(kind)) {
          continue;
        }
        const txt = blk.text ?? blk.content ?? blk.markdown ?? '';
        if (typeof txt === 'string') {
          const cleaned = cleanText(txt);
          if (cleaned) pieces.push(cleaned);
        }
      }
    }
    return pieces.join('\n').trim();
  }
  if (content && typeof content === 'object') {
    const kind = String(content.type ?? content.kind ?? 'text').toLowerCase();
    if (NON_REPLY_BLOCK_KINDS.has(kind)) return '';
    return cleanText(content.text ?? content.content ?? content.markdown ?? '');
  }
  return '';
}

function extractRawTranscriptRows(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return root;
  if (root && typeof root === 'object') {
    for (const k of ['messages', 'turns', 'transcript', 'items', 'entries', 'history']) {
      if (Array.isArray(root[k])) return root[k];
    }
  }
  return [];
}

function rawRowQuickSig(row) {
  if (!row || typeof row !== 'object') return '';
  const id = String(row.id ?? row.messageId ?? row.turnId ?? '').trim();
  const role = String(row.role ?? row.author ?? row.sender ?? row.type ?? '').trim().toLowerCase();
  const isUserRole = role === 'user' || role === 'human' || role === 'owner';
  const text = typeof row.user === 'string'
    ? row.user
    : (typeof row.assistant === 'string'
      ? row.assistant
      : flattenContentBlocks(row.content ?? row.text ?? row.body ?? row.message, { stripRetryBanners: !isUserRole }));
  return `${id}|${role}|${text.slice(0, 96)}|${text.length}`;
}

export function parseTranscriptEntries(parsed, fallbackText = '') {
  const root = unwrapPayload(parsed);
  const rows = extractRawTranscriptRows(parsed);
  if (rows.length === 0 && root && typeof root === 'object' && !Array.isArray(root)) {
    if (typeof (root.reply ?? root.output ?? root.text) === 'string') {
      const one = stripTransientRetryBanners(root.reply ?? root.output ?? root.text);
      return one ? [{ id: 'single', role: 'assistant', text: one }] : [];
    }
  }

  const entries = [];
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (!m || typeof m !== 'object') continue;
    if (typeof m.user === 'string' || typeof m.assistant === 'string') {
      if (m.user?.trim()) entries.push({ id: `${m.id || i}:u`, role: 'user', text: m.user.trim() });
      const cleanedAsst = typeof m.assistant === 'string' ? stripTransientRetryBanners(m.assistant) : '';
      if (cleanedAsst) entries.push({ id: `${m.id || i}:a`, role: 'assistant', text: cleanedAsst });
      continue;
    }
    const rawRole = String(m.role ?? m.author ?? m.sender ?? m.type ?? '').toLowerCase();
    let role = '';
    if (rawRole === 'user' || rawRole === 'human' || rawRole === 'owner') role = 'user';
    else if (rawRole === 'assistant' || rawRole === 'agent' || rawRole === 'bot' || rawRole === 'model') role = 'assistant';
    if (!role) continue;
    const text = role === 'user'
      ? String(
        typeof (m.content ?? m.text) === 'string'
          ? (m.content ?? m.text)
          : flattenContentBlocks(m.content ?? m.text ?? m.body ?? m.message, { stripRetryBanners: false }),
      ).trim()
      : flattenContentBlocks(m.content ?? m.text ?? m.body ?? m.message, { stripRetryBanners: true });
    if (!text) continue;
    entries.push({
      id: String(m.id ?? m.messageId ?? m.turnId ?? '').trim(),
      role,
      text,
    });
  }

  if (entries.length === 0 && !parsed && fallbackText) {
    const raw = stripTransientRetryBanners(fallbackText);
    if (raw) return [{ id: 'raw', role: 'assistant', text: raw }];
  }
  return entries;
}

function cleanToolDisplayName(rawName, knownSecrets = []) {
  const s = scrubSecrets(String(rawName ?? '').trim(), knownSecrets)
    .replace(/[\r\n`]/g, ' ')
    .trim();
  if (!s) return '';
  const firstToken = s.split(/\s+/)[0];
  return firstToken.slice(0, 28);
}

function cleanThinkingExcerpt(rawVal, knownSecrets = [], maxChars = 280) {
  let raw = '';
  if (typeof rawVal === 'string') {
    raw = rawVal;
  } else if (rawVal && typeof rawVal === 'object') {
    raw = String(rawVal.thinking ?? rawVal.reasoning ?? rawVal.summary ?? rawVal.text ?? '');
  }
  if (!raw) return '';
  const cleaned = scrubSecrets(raw, knownSecrets)
    .replace(/<\/?(?:think|thinking|thought)>/gi, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars).trimEnd()}…` : cleaned;
}

function formatToolTrailPreview(toolTrail = [], maxItems = 6) {
  if (!Array.isArray(toolTrail) || toolTrail.length === 0) return '';
  const folded = [];
  for (const raw of toolTrail) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    const last = folded[folded.length - 1];
    if (last && last.name === name) {
      last.count += 1;
    } else {
      folded.push({ name, count: 1 });
    }
  }
  if (folded.length === 0) return '';
  const rendered = folded.map((it) => (it.count > 1 ? `${it.name}×${it.count}` : it.name));
  if (rendered.length <= maxItems) return rendered.join(' → ');
  return `… → ${rendered.slice(-maxItems).join(' → ')}`;
}

export function buildTurnThinkingSummary({
  toolCount = 0,
  latestTool = '',
  toolTrail = [],
  hasThinking = false,
  thinkingSnippet = '',
  elapsedSec = 0,
  finished = false,
  knownSecrets = [],
} = {}) {
  const sec = Math.max(0, Math.round(Number(elapsedSec) || 0));
  const lines = [];
  const cleanSnippet = cleanThinkingExcerpt(thinkingSnippet, knownSecrets);
  if (cleanSnippet) {
    lines.push(`💭 ${cleanSnippet}`);
  } else if (hasThinking && toolCount === 0 && !finished) {
    lines.push(`💭 正在分析上下文与拆解执行步骤…${sec >= 4 ? `（${sec}s）` : ''}`);
  }
  if (toolCount > 0) {
    const cleanedTrail = Array.isArray(toolTrail)
      ? toolTrail.map((t) => cleanToolDisplayName(t, knownSecrets)).filter(Boolean)
      : [];
    const cleanLatest = cleanToolDisplayName(latestTool, knownSecrets);
    const trailStr = formatToolTrailPreview(cleanedTrail);
    if (finished) {
      lines.push(`✅ 已完成 ${toolCount} 步工具调用${trailStr ? `：${trailStr}` : ''}${sec >= 2 ? `（耗时 ${sec}s）` : ''}`);
    } else {
      const tailMeta = [];
      if (cleanLatest) tailMeta.push(`当前 \`${cleanLatest}\``);
      if (sec >= 4) tailMeta.push(`${sec}s`);
      lines.push(`🔧 工具轨迹 (${toolCount} 步)${trailStr ? `：${trailStr}` : ''}${tailMeta.length > 0 ? `（${tailMeta.join(' · ')}）` : ''}`);
    }
  }
  return lines.join('\n').trim();
}

/**
 * 在大模型生成期间与收尾阶段提取本轮工具调用轨迹与思考摘要，并组装企微原生 `<think>...</think>` 折叠面板：
 *   - 优先基于 `lastBeforeRowSig` 定位上轮末尾锚点，避免连续发送相同短语（如“继续”）误统计上轮工具块；
 *   - 支持 `minToolCount` 单调递增水位，即使超长工具链滚动超出单次窗口也不会出现步数回跳。
 */
export function inspectLiveTurnProgress(
  parsed,
  {
    beforeCount = 0,
    lastBeforeRowSig = '',
    userPrompt = '',
    elapsedSec = 0,
    minToolCount = 0,
    fallbackToolTrail = [],
    fallbackThinkingSnippet = '',
    finished = false,
    knownSecrets = [],
  } = {},
) {
  const rows = extractRawTranscriptRows(parsed);
  const snippet = String(userPrompt ?? '').trim().slice(0, 48);

  const isMatchingUserRow = (m) => {
    if (!m || typeof m !== 'object') return false;
    const rawRole = String(m.role ?? m.author ?? m.sender ?? m.type ?? '').toLowerCase();
    const isUser = rawRole === 'user' || rawRole === 'human' || rawRole === 'owner' || typeof m.user === 'string';
    if (!isUser) return false;
    const txt = typeof m.user === 'string'
      ? m.user
      : flattenContentBlocks(m.content ?? m.text ?? m.body ?? m.message);
    return !snippet || txt.includes(snippet);
  };

  let tailRows = [];
  if (lastBeforeRowSig) {
    let anchorRowIdx = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rawRowQuickSig(rows[i]) === lastBeforeRowSig) {
        anchorRowIdx = i;
        break;
      }
    }
    if (anchorRowIdx >= 0) {
      const postAnchor = rows.slice(anchorRowIdx + 1);
      let relUserIdx = -1;
      for (let i = postAnchor.length - 1; i >= 0; i--) {
        if (isMatchingUserRow(postAnchor[i])) {
          relUserIdx = i;
          break;
        }
      }
      tailRows = relUserIdx >= 0 ? postAnchor.slice(relUserIdx + 1) : postAnchor;
    } else {
      let userIdx = -1;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (isMatchingUserRow(rows[i])) {
          userIdx = i;
          break;
        }
      }
      tailRows = userIdx >= 0 ? rows.slice(userIdx + 1) : rows;
    }
  } else {
    const floor = Math.max(0, Number(beforeCount || 0));
    let userIdx = -1;
    for (let i = rows.length - 1; i >= floor; i--) {
      if (isMatchingUserRow(rows[i])) {
        userIdx = i;
        break;
      }
    }
    if (userIdx >= 0) {
      tailRows = rows.slice(userIdx + 1);
    } else if (floor === 0) {
      tailRows = rows;
    } else {
      let anyUserIdx = -1;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (isMatchingUserRow(rows[i])) {
          anyUserIdx = i;
          break;
        }
      }
      tailRows = anyUserIdx >= 0 ? rows.slice(anyUserIdx + 1) : rows;
    }
  }

  let toolCount = 0;
  let toolResultOnlyCount = 0;
  let latestTool = '';
  let hasThinking = false;
  let thinkingSnippet = '';
  const toolTrail = [];

  const recordThinking = (candidate) => {
    hasThinking = true;
    const excerpt = cleanThinkingExcerpt(candidate, knownSecrets);
    if (excerpt) thinkingSnippet = excerpt;
  };

  const recordTool = (nameCandidate) => {
    toolCount += 1;
    const cleaned = cleanToolDisplayName(nameCandidate, knownSecrets);
    if (cleaned) {
      latestTool = cleaned;
      toolTrail.push(cleaned);
    }
  };

  for (const row of tailRows) {
    if (!row || typeof row !== 'object') continue;
    const roleOrType = String(row.role ?? row.type ?? row.kind ?? '').toLowerCase();
    if (roleOrType === 'thinking' || roleOrType === 'reasoning') {
      recordThinking(row.thinking ?? row.reasoning ?? row.summary ?? row.content ?? row.text);
    } else if (row.thinking || row.reasoning) {
      recordThinking(row.thinking ?? row.reasoning);
    }
    if (
      roleOrType === 'tool_use'
      || roleOrType === 'tool_call'
      || roleOrType === 'mcp_tool_call'
      || roleOrType === 'function_call'
      || roleOrType === 'command_execution'
    ) {
      recordTool(row.name ?? row.toolName ?? row.tool ?? row.function?.name ?? (roleOrType === 'command_execution' ? 'Bash' : ''));
    } else if (roleOrType === 'tool' || roleOrType === 'tool_result') {
      toolResultOnlyCount += 1;
      const cleaned = cleanToolDisplayName(row.name ?? row.toolName ?? row.tool ?? '', knownSecrets);
      if (cleaned) {
        latestTool = cleaned;
        if (toolCount === 0) toolTrail.push(cleaned);
      }
    }

    if (Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        recordTool(tc?.function?.name ?? tc?.name ?? tc?.type ?? '');
      }
    }
    if (Array.isArray(row.toolCalls)) {
      for (const tc of row.toolCalls) {
        recordTool(tc?.function?.name ?? tc?.name ?? tc?.type ?? '');
      }
    }
    if (Array.isArray(row.content)) {
      for (const blk of row.content) {
        if (!blk || typeof blk !== 'object') continue;
        const kind = String(blk.type ?? blk.kind ?? '').toLowerCase();
        if (kind === 'thinking' || kind === 'reasoning') {
          recordThinking(blk);
        } else if (
          kind === 'tool_use'
          || kind === 'tool_call'
          || kind === 'mcp_tool_call'
          || kind === 'function_call'
          || kind === 'command_execution'
        ) {
          recordTool(blk.name ?? blk.toolName ?? blk.tool ?? blk.function?.name ?? (kind === 'command_execution' ? 'Bash' : ''));
        }
      }
    }
  }

  const effectiveTrail = toolTrail.length > 0
    ? toolTrail
    : (Array.isArray(fallbackToolTrail) ? fallbackToolTrail : []);
  const effectiveSnippet = thinkingSnippet || String(fallbackThinkingSnippet ?? '').trim();
  if (effectiveSnippet) hasThinking = true;

  const observedNow = toolCount > 0 ? toolCount : toolResultOnlyCount;
  const effectiveTools = Math.max(Math.max(0, Number(minToolCount) || 0), observedNow);
  const sec = Math.max(0, Math.round(Number(elapsedSec) || 0));
  const thinkingSummary = buildTurnThinkingSummary({
    toolCount: effectiveTools,
    latestTool,
    toolTrail: effectiveTrail,
    hasThinking,
    thinkingSnippet: effectiveSnippet,
    elapsedSec: sec,
    finished,
    knownSecrets,
  });

  let statusText = '';
  if (thinkingSummary) {
    let progressTail = '⏳ 正在思考分析中…';
    if (effectiveTools > 0) {
      const tailMeta = [];
      if (latestTool) tailMeta.push(`当前 \`${latestTool}\``);
      if (sec >= 4) tailMeta.push(`已耗时 ${sec}s`);
      progressTail = `⏳ 已执行 ${effectiveTools} 步工具调用${tailMeta.length > 0 ? `（${tailMeta.join(' · ')}）` : ''}…`;
    }
    statusText = composeStreamWithThinkBlock(progressTail, thinkingSummary);
  } else if (sec >= 10) {
    statusText = `⏳ 正在处理中…（已耗时 ${sec}s，发送 \`/stop\` 可随时中止）`;
  }

  return {
    toolCount: effectiveTools,
    latestTool,
    toolTrail: effectiveTrail,
    hasThinking,
    thinkingSnippet: effectiveSnippet,
    thinkingSummary,
    statusText,
  };
}

export function parseTurnRunState(parsed) {
  const root = unwrapPayload(parsed);
  if (!root || typeof root !== 'object') return 'unknown';
  const raw = String(
    root.state ?? root.turnState ?? root.status ?? root.agent?.state ?? root.agent?.status ?? parsed?.state ?? '',
  ).trim().toLowerCase();
  if (!raw) return 'unknown';
  if (/^(?:working|running|streaming|in_progress|busy|queued|pending|thinking|executing|active)$/.test(raw)) {
    return 'working';
  }
  if (/^(?:done|idle|completed|complete|ready|finished|stopped|waiting_for_input)$/.test(raw)) {
    return 'done';
  }
  return 'unknown';
}

function quickSig(m) {
  return m ? `${m.id || ''}|${m.role}|${m.text.slice(0, 96)}|${m.text.length}` : '';
}

function findBeforeAnchorIndex(afterEntries, beforeEntries) {
  const beforeCount = Array.isArray(beforeEntries) ? beforeEntries.length : 0;
  if (beforeCount === 0 || !Array.isArray(afterEntries) || afterEntries.length === 0) {
    return -1;
  }
  const lastSig = quickSig(beforeEntries[beforeCount - 1]);
  const prevSig = beforeCount >= 2 ? quickSig(beforeEntries[beforeCount - 2]) : '';

  if (prevSig) {
    for (let i = afterEntries.length - 1; i >= 1; i--) {
      if (quickSig(afterEntries[i]) === lastSig && quickSig(afterEntries[i - 1]) === prevSig) {
        return i;
      }
    }
  }
  for (let i = afterEntries.length - 1; i >= 0; i--) {
    if (quickSig(afterEntries[i]) === lastSig) {
      return i;
    }
  }
  return -1;
}

/**
 * 从轮次后转录记录中提取本轮新增的 Assistant 回复：
 *   - 严格先定位 `beforeEntries` 末尾锚点（`anchorIdx`），仅在 `anchorIdx + 1` 之后提取本轮消息，
 *     彻底杜绝连续两轮发送相同短消息（如“继续”、“好的”）时误把上一轮旧回复推送到本轮流式气泡。
 */
export function pickTurnAssistantText(afterEntries, { beforeEntries = [], userPrompt = '' } = {}) {
  if (!Array.isArray(afterEntries) || afterEntries.length === 0) return '';
  const beforeCount = Array.isArray(beforeEntries) ? beforeEntries.length : 0;
  const snippet = String(userPrompt ?? '').trim().slice(0, 48);

  const pickAssistantsFromSlice = (slice) => {
    if (slice.length === 0) return '';
    let userIdx = -1;
    for (let i = slice.length - 1; i >= 0; i--) {
      if (slice[i].role === 'user' && (!snippet || slice[i].text.includes(snippet))) {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) {
      for (let i = slice.length - 1; i >= 0; i--) {
        if (slice[i].role === 'user') {
          userIdx = i;
          break;
        }
      }
    }
    const target = userIdx >= 0 ? slice.slice(userIdx + 1) : slice;
    return target
      .filter((m) => m.role === 'assistant' && m.text.trim())
      .map((m) => m.text.trim())
      .join('\n\n');
  };

  if (beforeCount > 0) {
    const anchorIdx = findBeforeAnchorIndex(afterEntries, beforeEntries);
    if (anchorIdx >= 0) {
      return pickAssistantsFromSlice(afterEntries.slice(anchorIdx + 1));
    }
    // 单轮新增条目极多导致 beforeEntries 滚出当前读取窗口时，窗口内消息全部属于当前轮
    return pickAssistantsFromSlice(afterEntries);
  }

  return pickAssistantsFromSlice(afterEntries);
}

function isClosedSessionError(res) {
  const combined = `${res?.stderr ?? ''}\n${res?.stdout ?? ''}\n${res?.error ?? ''}`;
  return /agent_unknown|unknown.*session|session.*not found|chat.*not found|fenced|closed|no such session/i.test(combined);
}

function parseSendReceiptId(parsed, rawStdout = '') {
  const root = unwrapPayload(parsed);
  if (root && typeof root === 'object') {
    for (const v of [root.requestId, root.request_id, root.receipt?.requestId, root.receipt?.request_id, root.turn?.requestId, root.id]) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  const hit = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|req_[A-Za-z0-9_-]+)\b/i.exec(String(rawStdout ?? ''));
  return hit ? hit[1] : '';
}

async function sendPromptToSession(runCli, selector, text) {
  const guarded = String(text ?? '').startsWith('-') ? ` ${text}` : String(text ?? '');
  let res = await runCli(['agent', 'send', selector, guarded, '--json']);
  if (!res.ok && /--id|--text|missing required|unexpected argument/i.test(`${res.stderr}\n${res.stdout}`)) {
    res = await runCli(['agent', 'send', '--id', selector, '--text', guarded, '--json']);
  }
  return res;
}

export async function runBotTurn({
  botName,
  slotLabel = '企微会话',
  text,
  quoted = null,
  caller = null,
  knownWatermarks = null,
  sessionId = '',
  occupiedIds = [],
  preferHomeChat = false,
  protectHomeChat = false,
  stateless = false,
  timeoutSec = 900,
  waitSliceSec = 60,
  streamPollMs = 2200,
  signal = null,
  knownSecrets = [],
  now = () => Date.now(),
  onStreamDelta = null,
  onHeartbeat = null,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const effectiveProtectHome = Boolean(protectHomeChat || stateless);
  let selector = sessionId ? formatSessionSelector(sessionId) : '';
  if (!selector) {
    const alloc = await allocateBotSession({
      botName,
      slotLabel,
      occupiedIds,
      preferHomeChat: effectiveProtectHome ? false : preferHomeChat,
      protectHomeChat: effectiveProtectHome,
      forceFresh: stateless || effectiveProtectHome,
      runCli,
    });
    if (!alloc.ok) return { ok: false, error: alloc.error };
    selector = alloc.sessionId;
  }

  const capturePreSnapshot = async () => {
    const r = await runCli(['agent', 'read', selector, '--limit', '40', '--json']);
    if (!r.ok) return { entries: [], lastRowSig: '' };
    const parsed = parseLooseJson(r.stdout);
    const rawRows = extractRawTranscriptRows(parsed);
    const lastRowSig = rawRows.length > 0 ? rawRowQuickSig(rawRows[rawRows.length - 1]) : '';
    return {
      entries: parseTranscriptEntries(parsed),
      lastRowSig,
    };
  };

  let { entries: beforeEntries, lastRowSig: lastBeforeRowSig } = await capturePreSnapshot();

  // 单次无状态执行：在同一专用槽位原地发 /clear 清空历史，避免侧边栏不断堆积临时标签页
  if (stateless && beforeEntries.length > 0) {
    const clrRes = await sendPromptToSession(runCli, selector, '/clear');
    if (clrRes.ok) {
      const clrId = parseSendReceiptId(parseLooseJson(clrRes.stdout), clrRes.stdout);
      if (clrId) {
        await runCli(['agent', 'wait', clrId, '--timeout', '15', '--json'], { timeoutMs: 20_000 }).catch(() => {});
      }
      const postSnap = await capturePreSnapshot();
      beforeEntries = postSnap.entries;
      lastBeforeRowSig = postSnap.lastRowSig;
    }
  }

  const rawQuestion = String(text ?? '').trim();
  let basePrompt = rawQuestion;
  if (quoted?.text) {
    const badge = quoted.taskTag ? ` · ${quoted.taskTag}` : '';
    const quoteLines = String(quoted.text).trim().split('\n').map((l) => `> ${l}`).join('\n');
    basePrompt = `[引用消息${badge}]\n${quoteLines}\n\n${rawQuestion}`;
  }
  const envelope = formatCallerEnvelope(caller);
  const composePromptForSession = (entries, watermarks) => (
    envelope && shouldInjectCallerEnvelope(caller, {
      beforeEntries: entries,
      knownWatermarks: watermarks,
      promptBody: basePrompt,
    })
      ? `${envelope}\n${basePrompt}`
      : basePrompt
  );
  let composedPrompt = composePromptForSession(beforeEntries, stateless ? null : knownWatermarks);

  let recoveryFailureDetail = '';
  let sendRes = await sendPromptToSession(runCli, selector, composedPrompt);
  if (!sendRes.ok && isClosedSessionError(sendRes)) {
    const bareId = bareSessionId(selector);
    let reopenErr = '';
    if (bareId && botName) {
      const reopen = await runCli(['bot', 'chats', 'open', bareId, '--bot', String(botName).trim(), '--json']);
      if (reopen.ok) {
        sendRes = await sendPromptToSession(runCli, selector, composedPrompt);
      } else if (isUnknownOrcaBotError(reopen)) {
        reopenErr = summarizeCliFailure(reopen);
      }
    }
    if (!sendRes.ok) {
      const reborn = await allocateBotSession({
        botName,
        slotLabel,
        occupiedIds: [...occupiedIds, selector],
        preferHomeChat: false,
        protectHomeChat: effectiveProtectHome,
        forceFresh: true,
        runCli,
      });
      if (reborn.ok) {
        selector = reborn.sessionId;
        const freshSnap = await capturePreSnapshot();
        beforeEntries = freshSnap.entries;
        lastBeforeRowSig = freshSnap.lastRowSig;
        composedPrompt = composePromptForSession(beforeEntries, null);
        sendRes = await sendPromptToSession(runCli, selector, composedPrompt);
      } else {
        recoveryFailureDetail = reborn.error || reopenErr;
      }
    }
  }

  if (!sendRes.ok) {
    const baseFailure = summarizeCliFailure(sendRes);
    const fullDetail = recoveryFailureDetail
      ? `${baseFailure}（自动恢复会话失败：${recoveryFailureDetail}）`
      : baseFailure;
    return {
      ok: false,
      sessionId: selector,
      error: `向 Orca 会话发送消息失败：${fullDetail}`,
    };
  }

  const requestId = parseSendReceiptId(parseLooseJson(sendRes.stdout), sendRes.stdout);
  if (!requestId) {
    return {
      ok: false,
      sessionId: selector,
      error: 'Orca agent send 未返回 requestId，请确认目标 Bot 会话处于 Chat 模式。',
    };
  }

  const maxSec = Math.max(10, Math.min(14_400, Number(timeoutSec) || 900));
  const sliceMax = Math.max(1, Math.min(600, Number(waitSliceSec) || 60));
  const turnStartedAt = now();
  let spentSec = 0;
  let lastSnapshot = '';
  let lastStatusSig = '';
  let lastStatusPushAt = 0;
  let maxObservedTools = 0;
  let latestObservedToolName = '';
  let latestToolTrail = [];
  let latestThinkingSnippet = '';
  let latestThinkingSummary = '';
  let reading = false;
  let settled = false;

  const steerAbortSession = async () => {
    await runCli(
      [
        'agent', 'send', selector,
        '[系统指令] 用户已在企业微信发送 /stop 中止当前任务，请立即停止后续工具调用并简短结束本轮。',
        '--now', '--json',
      ],
      { timeoutMs: 4000 },
    ).catch(() => {});
  };

  const isPluginStopAbort = () => signal?.reason === 'plugin_stop';

  if (signal?.aborted) {
    if (!isPluginStopAbort()) await steerAbortSession();
    return {
      ok: false,
      aborted: true,
      stopReason: String(signal?.reason ?? ''),
      sessionId: selector,
      requestId,
      error: isPluginStopAbort() ? '插件已停止' : '已按指令中止任务',
    };
  }

  const pollProgress = async () => {
    if (reading || settled || signal?.aborted || typeof onStreamDelta !== 'function') return;
    reading = true;
    try {
      const readLimit = Math.min(180, Math.max(40, 40 + maxObservedTools * 2));
      const r = await runCli(
        ['agent', 'read', selector, '--limit', String(readLimit), '--json'],
        { timeoutMs: 8000, ...(signal ? { signal } : {}) },
      );
      if (!r.ok || settled || signal?.aborted) return;
      const parsedJson = parseLooseJson(r.stdout);
      const nowMs = now();
      const elapsedSec = Math.max(0, Math.round((nowMs - turnStartedAt) / 1000));
      const prog = inspectLiveTurnProgress(parsedJson, {
        beforeCount: beforeEntries.length,
        lastBeforeRowSig,
        userPrompt: rawQuestion,
        elapsedSec,
        minToolCount: maxObservedTools,
        fallbackToolTrail: latestToolTrail,
        fallbackThinkingSnippet: latestThinkingSnippet,
        knownSecrets,
      });
      if (prog.toolCount > maxObservedTools) {
        maxObservedTools = prog.toolCount;
      }
      if (prog.latestTool) {
        latestObservedToolName = prog.latestTool;
      }
      if (prog.toolTrail.length > 0) {
        latestToolTrail = prog.toolTrail;
      }
      if (prog.thinkingSnippet) {
        latestThinkingSnippet = prog.thinkingSnippet;
      }
      if (prog.thinkingSummary) {
        latestThinkingSummary = prog.thinkingSummary;
      }

      const entries = parseTranscriptEntries(parsedJson);
      const draft = pickTurnAssistantText(entries, { beforeEntries, userPrompt: rawQuestion });
      if (draft) {
        if (lastSnapshot === '' || (draft !== lastSnapshot && Math.abs(draft.length - lastSnapshot.length) >= 8)) {
          lastSnapshot = draft;
          await Promise.resolve(onStreamDelta(composeStreamWithThinkBlock(draft, latestThinkingSummary))).catch(() => {});
        }
        return;
      }

      let statusText = prog.statusText;
      if (maxObservedTools > 0 && !prog.latestTool && latestObservedToolName) {
        const mergedSummary = buildTurnThinkingSummary({
          toolCount: maxObservedTools,
          latestTool: latestObservedToolName,
          toolTrail: latestToolTrail,
          hasThinking: prog.hasThinking,
          thinkingSnippet: latestThinkingSnippet,
          elapsedSec,
          finished: false,
          knownSecrets,
        });
        latestThinkingSummary = mergedSummary;
        const tailMeta = [`当前 \`${latestObservedToolName}\``];
        if (elapsedSec >= 4) tailMeta.push(`已耗时 ${elapsedSec}s`);
        statusText = composeStreamWithThinkBlock(
          `⏳ 已执行 ${maxObservedTools} 步工具调用（${tailMeta.join(' · ')}）…`,
          mergedSummary,
        );
      }
      if (!statusText) return;
      const sig = `${maxObservedTools}|${prog.latestTool || latestObservedToolName}|${prog.hasThinking ? 1 : 0}|${latestThinkingSnippet.slice(0, 48)}`;
      const stepChanged = sig !== '0||0|' && sig !== lastStatusSig;
      if (stepChanged || (nowMs - lastStatusPushAt) >= 6000) {
        lastStatusSig = sig;
        lastStatusPushAt = nowMs;
        await Promise.resolve(onStreamDelta(statusText)).catch(() => {});
      }
    } finally {
      reading = false;
    }
  };

  const progressTimer = (typeof onStreamDelta === 'function' && streamPollMs > 0)
    ? setInterval(() => { pollProgress().catch(() => {}); }, streamPollMs)
    : null;
  progressTimer?.unref?.();

  const waitForAbortSignal = () => new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) { resolve({ aborted: true }); return; }
    const onAbort = () => resolve({ aborted: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });

  let finished = false;
  let aborted = false;
  let failReason = '';
  try {
    while (spentSec < maxSec) {
      if (signal?.aborted) {
        aborted = true;
        break;
      }
      const slice = Math.min(sliceMax, maxSec - spentSec);
      const waitPromise = runCli(
        ['agent', 'wait', requestId, '--timeout', String(slice), '--json'],
        { timeoutMs: (slice + 15) * 1000, ...(signal ? { signal } : {}) },
      );
      const waitRes = signal
        ? await Promise.race([waitPromise, waitForAbortSignal()])
        : await waitPromise;
      if (waitRes?.aborted || signal?.aborted) {
        aborted = true;
        break;
      }

      spentSec += slice;
      try { onHeartbeat?.(); } catch { /* ignore */ }

      const root = unwrapPayload(parseLooseJson(waitRes.stdout)) || {};
      const state = String(root.status ?? root.state ?? root.outcome ?? '').toLowerCase();
      if (waitRes.ok || state === 'done' || state === 'success' || state === 'completed' || state === 'shared') {
        finished = true;
        break;
      }
      if (waitRes.code === 2 || state === 'timed_out' || /timed?_?out/i.test(`${waitRes.stdout}\n${waitRes.stderr}`)) {
        if (!progressTimer) await pollProgress().catch(() => {});
        continue;
      }
      failReason = summarizeCliFailure(waitRes);
      break;
    }
  } finally {
    settled = true;
    if (progressTimer) clearInterval(progressTimer);
  }

  if (aborted) {
    if (!isPluginStopAbort()) await steerAbortSession();
    return {
      ok: false,
      aborted: true,
      stopReason: String(signal?.reason ?? ''),
      sessionId: selector,
      requestId,
      error: isPluginStopAbort() ? '插件已停止' : '已按指令中止任务',
    };
  }

  if (!finished) {
    return {
      ok: false,
      timedOut: !failReason,
      sessionId: selector,
      requestId,
      error: failReason
        ? `等待 Orca Bot 执行异常：${failReason}`
        : `等待 Orca Bot 超过 ${maxSec} 秒（后台可能仍在运行，${caller?.sessionMode === 'personal' && caller?.chatKind === 'single' && caller?.isOwner ? '可发 /ps 查看状态' : '完成后将自动续推结果'}）`,
    };
  }

  const finalLimit = Math.min(200, Math.max(60, 48 + maxObservedTools * 2));
  const finalRead = await runCli(['agent', 'read', selector, '--limit', String(finalLimit), '--json']);
  let afterEntries = [];
  let reply = '';
  let finalThinkingSummary = '';
  const finalElapsedSec = Math.max(0, Math.round((now() - turnStartedAt) / 1000));
  if (finalRead.ok) {
    const finalParsed = parseLooseJson(finalRead.stdout);
    afterEntries = parseTranscriptEntries(finalParsed, finalRead.stdout);
    reply = pickTurnAssistantText(afterEntries, { beforeEntries, userPrompt: rawQuestion });
    const finalProg = inspectLiveTurnProgress(finalParsed, {
      beforeCount: beforeEntries.length,
      lastBeforeRowSig,
      userPrompt: rawQuestion,
      elapsedSec: finalElapsedSec,
      minToolCount: maxObservedTools,
      fallbackToolTrail: latestToolTrail,
      fallbackThinkingSnippet: latestThinkingSnippet,
      finished: true,
      knownSecrets,
    });
    finalThinkingSummary = finalProg.thinkingSummary;
  } else if (maxObservedTools > 0 || latestThinkingSnippet) {
    finalThinkingSummary = buildTurnThinkingSummary({
      toolCount: maxObservedTools,
      latestTool: latestObservedToolName,
      toolTrail: latestToolTrail,
      hasThinking: Boolean(latestThinkingSnippet),
      thinkingSnippet: latestThinkingSnippet,
      elapsedSec: finalElapsedSec,
      finished: true,
    });
  }
  if (!reply && lastSnapshot) reply = lastSnapshot;
  if (afterEntries.length === 0 && reply) {
    afterEntries = [...beforeEntries, { id: '', role: 'assistant', text: reply }];
  }
  const watermarkSigs = computeAssistantWatermarks(afterEntries);

  return {
    ok: true,
    sessionId: selector,
    requestId,
    answer: reply || '（Orca Bot 本轮已完成，但未输出文本内容）',
    thinkingSummary: finalThinkingSummary,
    watermarkSigs,
  };
}

export function formatDesktopPromptQuote(rawPrompt, maxLen = 220) {
  const compact = String(rawPrompt ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/`{2,}/g, "'")
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');
  if (!compact) return '';
  const clipped = compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
  return `> 💬 **Bot 内提问**：${clipped}`;
}

/**
 * 检测已绑定会话中的后续异步回复或 Orca Bot 内直接发起的新对话：
 *   - `includeDesktopTurns === false`（默认）：仅续推由企业微信提问触发的异步子任务（Subagent）后台回报；
 *     一旦检测到在 Bot 内直接输入了新提问，立即跳过该轮次并通知上层解除本轮监听（`desktop_skipped`）。
 *   - `includeDesktopTurns === true`（开启「同步 Bot 内对话到企微」）：常驻同步 Bot 主聊天内新对话（附 `> 💬 **Bot 内提问**` 引用头）与异步子任务结论。
 */
export async function detectAsyncFollowUp({
  sessionId,
  watermarkSigs = [],
  pendingDraft = null,
  minStableMs = 3500,
  includeDesktopTurns = false,
  now = Date.now(),
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const selector = formatSessionSelector(sessionId);
  if (!selector) return { status: 'idle' };

  const INITIAL_LIMIT = 60;
  const EXPANDED_LIMIT = 240;

  const readWindow = async (limit) => {
    const r = await runCli(['agent', 'read', selector, '--limit', String(limit), '--json'], { timeoutMs: 8000 });
    if (!r.ok) return { ok: false, res: r, parsed: null, rawRows: [], entries: [] };
    const p = parseLooseJson(r.stdout);
    return {
      ok: true,
      res: r,
      parsed: p,
      rawRows: extractRawTranscriptRows(p),
      entries: parseTranscriptEntries(p, r.stdout),
    };
  };

  let win = await readWindow(INITIAL_LIMIT);
  if (!win.ok) {
    return {
      status: 'error',
      closed: isClosedSessionError(win.res),
      error: summarizeCliFailure(win.res),
    };
  }

  let { parsed, rawRows, entries } = win;
  if (entries.length === 0) {
    const hadNonEmptyBaseline = Array.isArray(watermarkSigs)
      && watermarkSigs.length > 0
      && !(watermarkSigs.length === 1 && watermarkSigs[0] === EMPTY_BASELINE_WATERMARK);
    if (includeDesktopTurns && hadNonEmptyBaseline && rawRows.length < INITIAL_LIMIT) {
      return { status: 'baseline', watermarkSigs: [EMPTY_BASELINE_WATERMARK] };
    }
    return { status: 'idle' };
  }

  if (!Array.isArray(watermarkSigs) || watermarkSigs.length === 0) {
    const seeded = computeAssistantWatermarks(entries);
    return {
      status: 'baseline',
      watermarkSigs: seeded.length > 0 ? seeded : [EMPTY_BASELINE_WATERMARK],
    };
  }

  const known = new Set(watermarkSigs);
  const isEmptyBaseline = known.size === 1 && known.has(EMPTY_BASELINE_WATERMARK);
  const findKnownAnchor = (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role !== 'assistant') continue;
      if (known.has(entryWatermarkSig(list, i))) return i;
    }
    return -1;
  };

  let activeLimit = INITIAL_LIMIT;
  let anchorIdx = findKnownAnchor(entries);
  if (!isEmptyBaseline && anchorIdx < 0 && rawRows.length >= INITIAL_LIMIT) {
    const expanded = await readWindow(EXPANDED_LIMIT);
    if (expanded.ok && expanded.entries.length > 0) {
      parsed = expanded.parsed;
      rawRows = expanded.rawRows;
      entries = expanded.entries;
      activeLimit = EXPANDED_LIMIT;
      anchorIdx = findKnownAnchor(entries);
    }
  }

  let tailStartIdx = 0;
  if (anchorIdx >= 0) {
    tailStartIdx = anchorIdx + 1;
  } else if (isEmptyBaseline) {
    tailStartIdx = 0;
  } else {
    let lastUser = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].role === 'user') { lastUser = i; break; }
    }
    if (lastUser >= 0) {
      tailStartIdx = lastUser;
    } else if (rawRows.length >= activeLimit) {
      // 单轮包含大量工具调用导致本轮 user 与上轮水位锚点均滑出原始行窗口时，保留当前窗口内的最终回复而不误判为 baseline
      tailStartIdx = 0;
    } else {
      const seeded = computeAssistantWatermarks(entries);
      return {
        status: 'baseline',
        watermarkSigs: seeded.length > 0 ? seeded : [EMPTY_BASELINE_WATERMARK],
      };
    }
  }

  const tail = entries.slice(tailStartIdx);
  if (tail.length === 0) return { status: 'idle' };

  const isFreshAssistantAt = (absIdx) => {
    const m = entries[absIdx];
    return Boolean(
      m
      && m.role === 'assistant'
      && m.text.trim()
      && !known.has(entryWatermarkSig(entries, absIdx)),
    );
  };

  const firstHumanRelIdx = tail.findIndex(
    (m) => m.role === 'user' && !isInternalWakeupText(m.text),
  );

  let effectiveEndAbsIdx = entries.length;
  let watermarkCutoff = entries.length;
  let disarmWatch = false;

  if (!includeDesktopTurns && firstHumanRelIdx >= 0) {
    effectiveEndAbsIdx = tailStartIdx + firstHumanRelIdx;
    let hasPreHumanFresh = false;
    for (let abs = tailStartIdx; abs < effectiveEndAbsIdx; abs++) {
      if (isFreshAssistantAt(abs)) {
        hasPreHumanFresh = true;
        break;
      }
    }
    if (!hasPreHumanFresh) {
      return { status: 'desktop_skipped' };
    }
    watermarkCutoff = effectiveEndAbsIdx;
    disarmWatch = true;
  }

  const freshAssistantTexts = [];
  for (let abs = tailStartIdx; abs < effectiveEndAbsIdx; abs++) {
    if (isFreshAssistantAt(abs)) {
      freshAssistantTexts.push(entries[abs].text.trim());
    }
  }
  if (freshAssistantTexts.length === 0) return { status: 'idle' };

  let draftText = '';
  if (includeDesktopTurns) {
    const renderedBlocks = [];
    let currentPromptQuote = '';
    let currentReplies = [];
    const flushSegment = () => {
      if (currentReplies.length === 0) return;
      const body = currentReplies.join('\n\n');
      renderedBlocks.push(currentPromptQuote ? `${currentPromptQuote}\n\n${body}` : body);
      currentReplies = [];
    };
    for (let abs = tailStartIdx; abs < effectiveEndAbsIdx; abs++) {
      const m = entries[abs];
      if (m.role === 'user') {
        if (!isInternalWakeupText(m.text)) {
          flushSegment();
          currentPromptQuote = formatDesktopPromptQuote(m.text);
        }
        continue;
      }
      if (isFreshAssistantAt(abs)) {
        currentReplies.push(m.text.trim());
      }
    }
    flushSegment();
    draftText = renderedBlocks.join('\n\n');
  } else {
    draftText = freshAssistantTexts.join('\n\n');
  }

  const since = (pendingDraft && pendingDraft.text === draftText && Number.isFinite(pendingDraft.since))
    ? pendingDraft.since
    : now;

  if (!disarmWatch) {
    const readState = parseTurnRunState(parsed);
    if (readState === 'working') {
      return { status: 'working', draftText, since };
    }

    if (readState === 'unknown') {
      const showRes = await runCli(['agent', 'show', selector, '--json'], { timeoutMs: 5000 });
      const showState = showRes.ok ? parseTurnRunState(parseLooseJson(showRes.stdout)) : 'unknown';
      if (showState === 'working') {
        return { status: 'working', draftText, since };
      }
      if (showState !== 'done' && minStableMs > 0 && (now - since) < minStableMs) {
        return { status: 'stabilizing', draftText, since };
      }
    }
  }

  const nextWatermarks = computeAssistantWatermarks(entries.slice(0, watermarkCutoff));
  return {
    status: 'ready',
    text: draftText,
    watermarkSigs: nextWatermarks.length > 0 ? nextWatermarks : [EMPTY_BASELINE_WATERMARK],
    ...(disarmWatch ? { disarmWatch: true } : {}),
  };
}
