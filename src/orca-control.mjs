// 手机端会话管理切换 (/chats) 与定时自动化管控 (/cron) 模块（零外部依赖）：
//   - 对接本机 `orca bot chats` / `orca chat rename` / `orca agent read` 实现多会话列表、切换、新建、重命名与上下文预览
//   - 对接本机 `orca automations list|run|edit|remove|runs|create` 实现定时任务列表、手动触发、启停、创建、删除与运行历史查询
//   - 配套生成企业微信原生 `button_interaction` 下拉选择交互卡片，免除手机端手敲长 ID

import {
  bareSessionId,
  defaultOrcaCliExecutor,
  formatSessionSelector,
  isTerminalSessionSelector,
  normalizeWorktreeSelector,
  parseBotChats,
  parseLooseJson,
  scopeCliExecutor,
  summarizeCliFailure,
  unwrapPayload,
} from './orca-cli-locator.mjs';
import { parseTerminalTurnOutput, parseTranscriptEntries } from './orca-bridge.mjs';
import {
  newFrameReqId, sanitizeUserAlias, scrubSecrets, sliceCodePoints,
} from './sanitize.mjs';

export const CONTROL_CARD_KEYS = Object.freeze({
  CHATS_SWITCH: '__wecom_chats:switch',
  CHATS_NEW: '__wecom_chats:new',
  CHATS_QUESTION_KEY: 'chat_session_id',
  CRON_RUN: '__wecom_cron:run',
  CRON_TOGGLE: '__wecom_cron:toggle',
  CRON_RUNS: '__wecom_cron:runs',
  CRON_QUESTION_KEY: 'automation_id',
});

const WEEKDAY_MAP = new Map([
  ['0', 0], ['7', 0], ['sun', 0], ['sunday', 0], ['su', 0], ['日', 0], ['天', 0], ['周日', 0], ['星期日', 0],
  ['1', 1], ['mon', 1], ['monday', 1], ['mo', 1], ['一', 1], ['周一', 1], ['星期一', 1],
  ['2', 2], ['tue', 2], ['tuesday', 2], ['tu', 2], ['二', 2], ['周二', 2], ['星期二', 2],
  ['3', 3], ['wed', 3], ['wednesday', 3], ['we', 3], ['三', 3], ['周三', 3], ['星期三', 3],
  ['4', 4], ['thu', 4], ['thursday', 4], ['th', 4], ['四', 4], ['周四', 4], ['星期四', 4],
  ['5', 5], ['fri', 5], ['friday', 5], ['fr', 5], ['五', 5], ['周五', 5], ['星期五', 5],
  ['6', 6], ['sat', 6], ['saturday', 6], ['sa', 6], ['六', 6], ['周六', 6], ['星期六', 6],
]);

const RRULE_DAY_LABELS = Object.freeze({
  SU: '周日',
  MO: '周一',
  TU: '周二',
  WE: '周三',
  TH: '周四',
  FR: '周五',
  SA: '周六',
});

const KNOWN_PROVIDERS = new Set([
  'claude', 'claude-agent-teams', 'openclaude', 'codex', 'autohand', 'ante',
  'trae', 'opencode', 'mimo-code', 'pi', 'omp', 'prime-agent', 'gemini',
  'antigravity', 'aider', 'goose', 'amp', 'kilo', 'kiro', 'crush', 'aug',
  'cline', 'codebuff', 'command-code', 'continue', 'cursor', 'droid', 'kimi',
  'mistral-vibe', 'qwen-code', 'rovo', 'hermes', 'openclaw', 'copilot',
  'grok', 'devin',
]);

function pad2(n) {
  return String(Math.max(0, Math.trunc(Number(n) || 0))).padStart(2, '0');
}

export function formatShortDateTime(ts) {
  const num = typeof ts === 'string' && !/^\d+$/.test(ts) ? Date.parse(ts) : Number(ts);
  if (!Number.isFinite(num) || num <= 0) return '—';
  const d = new Date(num);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// ===========================================================================
// 1. /chats 手机端会话列表、切换、新建、重命名与选择卡片
// ===========================================================================

export function parseChatsCommandArg(rawArg) {
  const s = String(rawArg ?? '').trim();
  if (!s || /^(?:list|ls)$/i.test(s)) {
    return { action: 'list' };
  }
  if (/^(?:home|main|primary)$/i.test(s)) {
    return { action: 'home' };
  }
  const newMatch = /^(?:new|create)(?:\s+([\s\S]+))?$/i.exec(s);
  if (newMatch) {
    return { action: 'new', title: sanitizeUserAlias(newMatch[1] || '', 36) };
  }
  const renameMatch = /^(?:rename|title)\s+([\s\S]+)$/i.exec(s);
  if (renameMatch) {
    return { action: 'rename', title: sanitizeUserAlias(renameMatch[1] || '', 36) };
  }
  if (/^(?:rename|title)$/i.test(s)) {
    return { action: 'rename', title: '' };
  }
  const switchMatch = /^(?:switch|use|open|select)\s+([\s\S]+)$/i.exec(s);
  if (switchMatch) {
    return { action: 'switch', target: String(switchMatch[1] ?? '').trim() };
  }
  return { action: 'switch', target: s };
}

function extractChatRowId(row) {
  if (!row || typeof row !== 'object') return '';
  for (const cand of [row.orcaSessionId, row.sessionId, row.session_id, row.chatId, row.id]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

function isHomeRow(row, homeChatId = '') {
  if (!row || typeof row !== 'object') return false;
  const bare = bareSessionId(extractChatRowId(row));
  if (homeChatId && bare && bare === bareSessionId(homeChatId)) return true;
  if (row.isHome === true || row.home === true) return true;
  const kind = String(row.kind ?? row.type ?? row.role ?? '').toLowerCase();
  if (kind === 'home' || kind === 'home_chat' || kind === 'primary') return true;
  return /^home(?:\s+chat)?$/i.test(String(row.title ?? row.name ?? '').trim());
}

export async function listBotChatSessions({
  botName,
  environment = '',
  activeSessionId = '',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const bot = String(botName ?? '').trim();
  if (!bot) {
    return { ok: false, error: '未指定目标 Orca Bot 名称', sessions: [], markdown: '⚠️ 未指定目标 Orca Bot 名称。' };
  }

  const res = await cli(['bot', 'chats', '--bot', bot, '--json']);
  if (res.notFound) {
    return { ok: false, error: '未找到本机 orca / orca-ide CLI', sessions: [], markdown: '⚠️ 未找到本机 `orca` / `orca-ide` CLI，请确认 Orca 正在运行。' };
  }
  if (!res.ok) {
    const err = summarizeCliFailure(res, knownSecrets);
    return { ok: false, error: err, sessions: [], markdown: `⚠️ 读取 Bot「${bot}」会话列表失败：${err}` };
  }

  const info = parseBotChats(parseLooseJson(res.stdout));
  const homeBare = bareSessionId(info.homeChatId);
  const explicitActiveBare = bareSessionId(activeSessionId);

  const normalized = [];
  const seen = new Set();
  for (const row of info.chats) {
    const rawId = extractChatRowId(row);
    const bare = bareSessionId(rawId);
    if (!bare || seen.has(bare)) continue;
    seen.add(bare);
    const isHome = isHomeRow(row, homeBare);
    const rawTitle = String(row?.title ?? row?.name ?? row?.label ?? '').trim();
    const title = scrubSecrets(rawTitle || (isHome ? 'Home Chat' : bare), knownSecrets);
    const updatedAt = row?.updatedAt ?? row?.lastMessageAt ?? row?.createdAt ?? 0;
    normalized.push({
      sessionId: formatSessionSelector(bare),
      bareId: bare,
      title,
      isHome,
      isTerminal: false,
      updatedAt,
    });
  }

  if (explicitActiveBare && isTerminalSessionSelector(explicitActiveBare) && !seen.has(explicitActiveBare)) {
    seen.add(explicitActiveBare);
    let termTitle = explicitActiveBare;
    let termUpdatedAt = 0;
    const showRes = await cli(['terminal', 'show', '--terminal', explicitActiveBare, '--json'], { timeoutMs: 4000 }).catch(() => null);
    if (showRes?.ok) {
      const root = unwrapPayload(parseLooseJson(showRes.stdout));
      const term = (root && typeof root === 'object' && root.terminal && typeof root.terminal === 'object')
        ? root.terminal
        : root;
      const rawTermTitle = String(term?.title ?? '').trim();
      if (rawTermTitle) termTitle = scrubSecrets(rawTermTitle, knownSecrets);
      termUpdatedAt = Number(term?.lastOutputAt || 0);
    }
    normalized.push({
      sessionId: formatSessionSelector(explicitActiveBare),
      bareId: explicitActiveBare,
      title: termTitle,
      isHome: false,
      isTerminal: true,
      updatedAt: termUpdatedAt,
    });
  }

  // 主聊天置顶，其余保持 Orca 原有顺序
  normalized.sort((a, b) => (b.isHome ? 1 : 0) - (a.isHome ? 1 : 0));

  const effectiveActiveBare = explicitActiveBare
    || normalized.find((s) => s.isHome)?.bareId
    || normalized[0]?.bareId
    || '';

  const sessions = normalized.map((s, idx) => ({
    ...s,
    index: idx + 1,
    isActive: Boolean(effectiveActiveBare && s.bareId === effectiveActiveBare),
  }));

  const lines = [`### 💬 Bot「${bot}」会话列表（共 ${sessions.length} 个）`];
  if (sessions.length === 0) {
    lines.push('- 当前暂无会话标签页，发送任意消息或 `/chats new [名称]` 即可自动创建。');
  } else {
    for (const s of sessions) {
      const icon = s.isHome ? '🏠' : (s.isTerminal ? '🖥️' : '💬');
      const activeBadge = s.isActive ? ' · 📍 **当前绑定**' : '';
      const timeNote = s.updatedAt ? ` · ${formatShortDateTime(s.updatedAt)}` : '';
      lines.push(`${s.index}. ${icon} **${s.title}** · \`${s.bareId}\`${timeNote}${activeBadge}`);
    }
    lines.push(
      '',
      '💡 **快捷操作**：`/chats <序号或ID>` 切换 · `/chats home` 切回主聊天 · `/chats new [标题]` 新建会话 · `/chats rename <新标题>` 重命名当前会话',
    );
  }

  return {
    ok: true,
    botName: bot,
    homeChatId: homeBare || sessions.find((s) => s.isHome)?.bareId || '',
    worktreeSelector: info.worktreeSelector,
    activeBareId: effectiveActiveBare,
    sessions,
    markdown: lines.join('\n'),
  };
}

export function resolveTargetChatSession(sessions = [], rawSelector = '') {
  const list = Array.isArray(sessions) ? sessions : [];
  const sel = String(rawSelector ?? '').trim().replace(/^#/, '');
  if (!sel) {
    return { ok: false, error: '请指定要切换的会话序号、ID 或标题关键字（例如 `/chats 2` 或 `/chats home`）。' };
  }
  if (list.length === 0) {
    return { ok: false, error: '当前 Bot 下暂无可切换的会话，请使用 `/chats new [名称]` 新建。' };
  }

  if (/^(?:home|main|primary)$/i.test(sel)) {
    const home = list.find((s) => s.isHome);
    return home
      ? { ok: true, session: home }
      : { ok: false, error: '未找到主聊天（Home Chat）会话。' };
  }

  if (/^\d+$/.test(sel)) {
    const idx = Number(sel);
    const byIdx = list.find((s) => s.index === idx);
    if (byIdx) return { ok: true, session: byIdx };
  }

  const selBare = bareSessionId(sel).toLowerCase();
  const exactId = list.find((s) => s.bareId.toLowerCase() === selBare);
  if (exactId) return { ok: true, session: exactId };

  if (selBare.length >= 4) {
    const prefixHits = list.filter((s) => s.bareId.toLowerCase().startsWith(selBare));
    if (prefixHits.length === 1) return { ok: true, session: prefixHits[0] };
    if (prefixHits.length > 1) {
      return {
        ok: false,
        ambiguous: true,
        error: `ID 前缀「${sel}」匹配到多个会话（${prefixHits.map((s) => `#${s.index} \`${s.bareId}\``).join('、')}），请改用序号切换。`,
      };
    }
  }

  const exactTitleHits = list.filter((s) => s.title.toLowerCase() === sel.toLowerCase());
  if (exactTitleHits.length === 1) return { ok: true, session: exactTitleHits[0] };

  const titleHits = list.filter((s) => s.title.toLowerCase().includes(sel.toLowerCase()));
  if (titleHits.length === 1) return { ok: true, session: titleHits[0] };
  if (titleHits.length > 1) {
    return {
      ok: false,
      ambiguous: true,
      error: `关键字「${sel}」匹配到多个会话（${titleHits.map((s) => `#${s.index} ${s.title}`).join('、')}），请使用 `/chats <序号>` 精确指定。`,
    };
  }

  return { ok: false, error: `未在当前 Bot 中找到匹配「${sel}」的会话，请先发 \`/chats\` 查看可用列表。` };
}

export async function readSessionRecentPreview({
  sessionId,
  environment = '',
  knownSecrets = [],
  maxChars = 140,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const selector = formatSessionSelector(sessionId);
  if (!selector) return '';
  if (isTerminalSessionSelector(selector)) {
    const res = await cli(['terminal', 'read', '--terminal', selector, '--limit', '40', '--json'], { timeoutMs: 5000 });
    if (!res.ok) return '';
    const root = unwrapPayload(parseLooseJson(res.stdout));
    const term = (root && typeof root === 'object' && root.terminal && typeof root.terminal === 'object')
      ? root.terminal
      : root;
    const tail = Array.isArray(term?.tail) ? term.tail : [];
    const parsed = parseTerminalTurnOutput(tail, { knownSecrets });
    const compact = scrubSecrets(String(parsed.answer || ''), knownSecrets)
      .replace(/\s+/g, ' ')
      .trim();
    if (!compact) return '';
    const clipped = Array.from(compact).length > maxChars
      ? `${sliceCodePoints(compact, maxChars)}…`
      : compact;
    return `最新回复：${clipped}`;
  }
  const res = await cli(['agent', 'read', selector, '--limit', '6', '--json'], { timeoutMs: 5000 });
  if (!res.ok) return '';
  const entries = parseTranscriptEntries(parseLooseJson(res.stdout), res.stdout);
  if (entries.length === 0) return '';
  const last = entries[entries.length - 1];
  const compact = scrubSecrets(String(last.text || ''), knownSecrets)
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return '';
  const roleTag = last.role === 'user' ? '上一问' : '最新回复';
  const clipped = Array.from(compact).length > maxChars
    ? `${sliceCodePoints(compact, maxChars)}…`
    : compact;
  return `${roleTag}：${clipped}`;
}

export async function renameBotChatSession({
  sessionId,
  environment = '',
  title,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const bare = bareSessionId(sessionId);
  const cleanTitle = sanitizeUserAlias(title, 36);
  if (!bare) return { ok: false, error: '当前尚未绑定任何持久会话，请先发一条消息或通过 `/chats` 选择会话。' };
  if (!cleanTitle) return { ok: false, error: '用法：`/chats rename <新会话标题>`' };

  const renameArgs = isTerminalSessionSelector(bare)
    ? ['terminal', 'rename', '--terminal', bare, '--title', cleanTitle, '--json']
    : ['chat', 'rename', '--session', bare, '--name', cleanTitle, '--json'];
  const res = await cli(renameArgs);
  if (!res.ok) {
    return { ok: false, error: `重命名会话失败：${summarizeCliFailure(res, knownSecrets)}` };
  }
  return { ok: true, bareId: bare, title: cleanTitle };
}

export function buildChatsSelectorCard({
  botName = '',
  sessions = [],
  activeBareId = '',
  taskId = '',
} = {}) {
  const list = Array.isArray(sessions) ? sessions.slice(0, 10) : [];
  if (list.length === 0) return null;
  const safeTaskId = String(taskId || newFrameReqId('chats_ui')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);
  const options = list.map((s) => {
    const badge = s.isHome ? '🏠 ' : '';
    const activeMark = s.bareId === activeBareId ? ' (当前)' : '';
    const label = sliceCodePoints(`#${s.index} ${badge}${s.title}${activeMark}`, 32);
    return {
      id: sliceCodePoints(s.bareId, 96),
      text: label || sliceCodePoints(`#${s.index} ${s.bareId}`, 32),
    };
  });
  const selectedId = options.some((o) => o.id === activeBareId)
    ? activeBareId
    : options[0].id;
  const descRaw = sessions.length > 10
    ? `共 ${sessions.length} 个（下拉示前 10 项，其余发 /chats 序号）`
    : `共 ${sessions.length} 个会话 · 选择后点击切换`;

  return {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 会话切换' },
    main_title: {
      title: sliceCodePoints(`💬 切换 ${String(botName || 'Orca')} 对话标签页`, 34),
      desc: sliceCodePoints(descRaw, 42),
    },
    button_selection: {
      question_key: CONTROL_CARD_KEYS.CHATS_QUESTION_KEY,
      title: '目标会话',
      option_list: options,
      selected_id: selectedId,
    },
    task_id: safeTaskId,
    button_list: [
      { text: '🔄 切换到所选会话', style: 1, key: CONTROL_CARD_KEYS.CHATS_SWITCH },
      { text: '➕ 新建独立会话', style: 2, key: CONTROL_CARD_KEYS.CHATS_NEW },
    ],
  };
}

// ===========================================================================
// 2. /cron 手机端定时自动化（orca automations）全生命周期管控与操作卡片
// ===========================================================================

export function humanizeAutomationSchedule(rrule, timezone = '') {
  const raw = String(rrule ?? '').trim();
  if (!raw) return '未设置周期';
  const tzNote = timezone ? ` (${timezone})` : '';

  if (/^FREQ=/i.test(raw)) {
    const parts = Object.fromEntries(
      raw.split(';').map((kv) => {
        const idx = kv.indexOf('=');
        return idx > 0
          ? [kv.slice(0, idx).trim().toUpperCase(), kv.slice(idx + 1).trim()]
          : [kv.trim().toUpperCase(), ''];
      }),
    );
    const freq = String(parts.FREQ || '').toUpperCase();
    const hour = parts.BYHOUR !== undefined && parts.BYHOUR !== '' ? pad2(parts.BYHOUR) : '09';
    const minute = parts.BYMINUTE !== undefined && parts.BYMINUTE !== '' ? pad2(parts.BYMINUTE) : '00';
    const timeStr = `${hour}:${minute}`;

    if (freq === 'HOURLY') {
      const minSuffix = parts.BYMINUTE ? `（每小时 :${pad2(parts.BYMINUTE)}）` : '';
      return `每小时${minSuffix}`;
    }
    if (freq === 'DAILY') {
      return `每天 ${timeStr}${tzNote}`;
    }
    if (freq === 'WEEKLY') {
      const byDay = String(parts.BYDAY || '').toUpperCase();
      if (byDay === 'MO,TU,WE,TH,FR') {
        return `工作日 ${timeStr}${tzNote}`;
      }
      const days = byDay
        .split(',')
        .map((d) => RRULE_DAY_LABELS[d.trim()] || d.trim())
        .filter(Boolean);
      return `${days.length > 0 ? `每${days.join('、')}` : '每周'} ${timeStr}${tzNote}`;
    }
  }

  return `${raw}${tzNote}`;
}

export function parseCronAddSpec(rawSpec, { defaultProvider = 'codex' } = {}) {
  const raw = String(rawSpec ?? '').trim();
  const usage = [
    '用法：`/cron add <触发周期> | <任务名称> | <执行提示词> [| <provider>]`',
    '- 示例 1：`/cron add daily@09:00 | 晨间巡检 | 检查最新构建状态并用 wecom_notify 汇报`',
    '- 示例 2：`/cron add weekdays@18:30 | 工作日日报 | 汇总今日提交记录`',
    '- 示例 3：`/cron add hourly | 每小时健康检查 | 检查服务心跳`（也支持标准 5 段 Cron 如 `0 */2 * * *`）',
  ].join('\n');

  if (!raw) return { ok: false, error: usage };

  const segments = raw.split(/\s*[|｜]\s*/).map((x) => x.trim()).filter(Boolean);
  if (segments.length < 3) {
    return { ok: false, error: `参数不足（需用 \`|\` 分隔触发周期、任务名称与提示词）。\n${usage}` };
  }

  const rawTrigger = segments[0];
  const name = sliceCodePoints(segments[1], 80);
  let provider = String(defaultProvider || 'codex').trim().toLowerCase();
  let promptSegments = segments.slice(2);

  // 允许可选第 4 段指定 provider（如 `| claude` 或 `| provider=claude`）
  if (promptSegments.length >= 2) {
    const tail = promptSegments[promptSegments.length - 1];
    const explicitProv = /^(?:provider\s*=\s*)?([a-z0-9-]+)$/i.exec(tail);
    if (explicitProv && KNOWN_PROVIDERS.has(explicitProv[1].toLowerCase())) {
      provider = explicitProv[1].toLowerCase();
      promptSegments = promptSegments.slice(0, -1);
    }
  }
  const prompt = promptSegments.join(' | ').trim();
  if (!name || !prompt) {
    return { ok: false, error: usage };
  }

  const validateHHMM = (val) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(val ?? '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return `${pad2(h)}:${pad2(min)}`;
  };

  let triggerFlags = [];
  const lowerTrig = rawTrigger.toLowerCase();
  if (lowerTrig === 'hourly') {
    triggerFlags = ['--trigger', 'hourly'];
  } else if (/^hourly@/i.test(rawTrigger)) {
    const minPart = rawTrigger.slice('hourly@'.length).trim();
    const minMatch = /^(?::)?(\d{1,2})$/.exec(minPart);
    if (!minMatch || Number(minMatch[1]) > 59) {
      return { ok: false, error: `无效的小时分钟偏移「${rawTrigger}」，请用 \`hourly\` 或 \`30 * * * *\`。` };
    }
    triggerFlags = ['--trigger', `${Number(minMatch[1])} * * * *`];
  } else if (/^(?:daily|weekdays)(?:@(.+))?$/i.test(rawTrigger)) {
    const m = /^(daily|weekdays)(?:@(.+))?$/i.exec(rawTrigger);
    const preset = m[1].toLowerCase();
    if (m[2]) {
      const hhmm = validateHHMM(m[2]);
      if (!hhmm) {
        return { ok: false, error: `无效的时间格式「${m[2]}」，请使用 24 小时制 \`HH:MM\`（例如 \`${preset}@09:00\`）。` };
      }
      triggerFlags = ['--trigger', preset, '--time', hhmm];
    } else {
      triggerFlags = ['--trigger', preset];
    }
  } else if (/^weekly(?:@(.+))?$/i.test(rawTrigger)) {
    const m = /^weekly(?:@(.+))?$/i.exec(rawTrigger);
    triggerFlags = ['--trigger', 'weekly'];
    if (m[1]) {
      const subParts = m[1].split(/[,，@]/).map((x) => x.trim()).filter(Boolean);
      let dayNum = null;
      let hhmm = null;
      for (const sp of subParts) {
        if (sp.includes(':')) {
          hhmm = validateHHMM(sp);
          if (!hhmm) return { ok: false, error: `无效的时间格式「${sp}」，请使用 \`HH:MM\`（例如 \`weekly@周一,09:00\`）。` };
        } else {
          const mapped = WEEKDAY_MAP.get(sp.toLowerCase());
          if (mapped === undefined) {
            return { ok: false, error: `无效的星期参数「${sp}」，支持 \`周一..周日\`、\`mon..sun\` 或 \`0..6\`。` };
          }
          dayNum = mapped;
        }
      }
      if (dayNum !== null) triggerFlags.push('--day', String(dayNum));
      if (hhmm) triggerFlags.push('--time', hhmm);
    }
  } else {
    triggerFlags = ['--trigger', rawTrigger];
  }

  return {
    ok: true,
    spec: {
      name,
      prompt,
      provider,
      rawTrigger,
      triggerFlags,
    },
  };
}

export function parseCronCommandArg(rawArg) {
  const s = String(rawArg ?? '').trim();
  if (!s || /^(?:list|ls|all)$/i.test(s)) {
    return { action: 'list' };
  }
  const runsMatch = /^(?:runs|history|logs)(?:\s+([\s\S]+))?$/i.exec(s);
  if (runsMatch) {
    return { action: 'runs', target: String(runsMatch[1] ?? '').trim() };
  }
  const verbTarget = /^(run|trigger|now|pause|disable|off|resume|enable|on|toggle|remove|rm|delete)\s+([\s\S]+)$/i.exec(s);
  if (verbTarget) {
    const v = verbTarget[1].toLowerCase();
    const target = String(verbTarget[2] ?? '').trim();
    if (v === 'run' || v === 'trigger' || v === 'now') return { action: 'run', target };
    if (v === 'pause' || v === 'disable' || v === 'off') return { action: 'pause', target };
    if (v === 'resume' || v === 'enable' || v === 'on') return { action: 'resume', target };
    if (v === 'toggle') return { action: 'toggle', target };
    return { action: 'remove', target };
  }
  if (/^(?:run|trigger|now|pause|disable|off|resume|enable|on|toggle|remove|rm|delete)$/i.test(s)) {
    return { action: 'missing_target', verb: s.toLowerCase() };
  }
  const addMatch = /^(?:add|create|new)(?:\s+([\s\S]*))?$/i.exec(s);
  if (addMatch) {
    return { action: 'add', rawSpec: String(addMatch[1] ?? '').trim() };
  }
  return { action: 'help' };
}

function parseAutomationsPayload(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const k of ['automations', 'items', 'rows', 'jobs']) {
    if (Array.isArray(root[k])) return root[k];
  }
  return [];
}

function normalizeAutomationRow(raw, idx, knownSecrets = []) {
  const id = String(raw?.id ?? '').trim();
  const name = scrubSecrets(String(raw?.name ?? id ?? `任务 #${idx + 1}`).trim(), knownSecrets);
  const enabled = raw?.enabled !== false;
  const agentId = String(raw?.agentId ?? raw?.provider ?? 'codex').trim();
  const rrule = String(raw?.rrule ?? raw?.schedule ?? '').trim();
  const timezone = String(raw?.timezone ?? '').trim();
  const scheduleText = humanizeAutomationSchedule(rrule, timezone);
  const nextRunAt = Number(raw?.nextRunAt || 0);
  const lastRunAt = Number(raw?.lastRunAt || 0);
  const promptPreview = scrubSecrets(
    sliceCodePoints(String(raw?.prompt ?? '').replace(/\s+/g, ' ').trim(), 90),
    knownSecrets,
  );
  const workspacePath = String(raw?.runContext?.path ?? raw?.workspaceId ?? '').trim();
  return {
    index: idx + 1,
    id,
    shortId: id.slice(0, 8) || `#${idx + 1}`,
    name,
    enabled,
    agentId,
    rrule,
    timezone,
    scheduleText,
    nextRunAt,
    lastRunAt,
    promptPreview,
    workspacePath,
  };
}

export async function listOrcaAutomations({
  environment = '',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const res = await cli(['automations', 'list', '--json']);
  if (res.notFound) {
    return { ok: false, automations: [], markdown: '⚠️ 未找到本机 `orca` / `orca-ide` CLI，请确认 Orca 正在运行。' };
  }
  if (!res.ok) {
    const err = summarizeCliFailure(res, knownSecrets);
    return { ok: false, automations: [], markdown: `⚠️ 读取 Orca 定时任务失败：${err}` };
  }

  const rawRows = parseAutomationsPayload(parseLooseJson(res.stdout));
  const automations = rawRows
    .filter((r) => r && typeof r === 'object' && String(r.id ?? '').trim())
    .map((r, i) => normalizeAutomationRow(r, i, knownSecrets));

  const enabledCount = automations.filter((a) => a.enabled).length;
  const lines = [
    `### ⏰ Orca 定时自动化任务（共 ${automations.length} 个 · 启用 ${enabledCount} 个）`,
  ];

  if (automations.length === 0) {
    lines.push(
      '- 当前尚未创建定时自动化任务。',
      '- 可在手机端直接创建：`/cron add daily@09:00 | 晨间巡检 | 检查最新状态并用 wecom_notify 推送汇报`',
    );
  } else {
    for (const a of automations) {
      const dot = a.enabled ? '🟢' : '⏸️';
      const nextNote = a.enabled && a.nextRunAt > 0
        ? ` · 下次 ${formatShortDateTime(a.nextRunAt)}`
        : (!a.enabled ? ' · 已暂停' : '');
      lines.push(
        `${a.index}. ${dot} **${a.name}**（\`${a.shortId}\` · ${a.agentId}）— ${a.scheduleText}${nextNote}`,
      );
      if (a.promptPreview) {
        lines.push(`   > ${a.promptPreview}${a.promptPreview.length >= 90 ? '…' : ''}`);
      }
    }
    lines.push(
      '',
      '💡 **快捷指令**：`/cron run <序号>` 立即运行 · `/cron pause|resume <序号>` 暂停/恢复 · `/cron runs [序号]` 运行记录 · `/cron add <周期> | <名称> | <提示词>` 新建 · `/cron rm <序号>` 删除',
    );
  }

  return {
    ok: true,
    automations,
    markdown: lines.join('\n'),
  };
}

export function resolveTargetAutomation(automations = [], rawSelector = '') {
  const list = Array.isArray(automations) ? automations : [];
  const sel = String(rawSelector ?? '').trim().replace(/^#/, '');
  if (!sel) {
    return { ok: false, error: '请指定定时任务序号、ID 或名称（例如 `/cron run 1`）。' };
  }
  if (list.length === 0) {
    return { ok: false, error: '当前没有任何定时自动化任务，可发 `/cron add ...` 创建。' };
  }

  if (/^\d+$/.test(sel)) {
    const idx = Number(sel);
    const hit = list.find((a) => a.index === idx);
    if (hit) return { ok: true, automation: hit };
  }

  const lower = sel.toLowerCase();
  const exactId = list.find((a) => a.id.toLowerCase() === lower);
  if (exactId) return { ok: true, automation: exactId };

  if (lower.length >= 4) {
    const prefixHits = list.filter((a) => a.id.toLowerCase().startsWith(lower));
    if (prefixHits.length === 1) return { ok: true, automation: prefixHits[0] };
    if (prefixHits.length > 1) {
      return {
        ok: false,
        error: `ID 前缀「${sel}」匹配到多个任务（${prefixHits.map((a) => `#${a.index} ${a.name}`).join('、')}），请改用序号。`,
      };
    }
  }

  const exactName = list.filter((a) => a.name.toLowerCase() === lower);
  if (exactName.length === 1) return { ok: true, automation: exactName[0] };

  const nameHits = list.filter((a) => a.name.toLowerCase().includes(lower));
  if (nameHits.length === 1) return { ok: true, automation: nameHits[0] };
  if (nameHits.length > 1) {
    return {
      ok: false,
      error: `关键字「${sel}」匹配到多个定时任务（${nameHits.map((a) => `#${a.index} ${a.name}`).join('、')}），请改用序号指定。`,
    };
  }

  return { ok: false, error: `未找到匹配「${sel}」的定时任务，请发 \`/cron\` 查看列表。` };
}

export async function triggerOrcaAutomation({
  target,
  environment = '',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const listed = await listOrcaAutomations({ knownSecrets, runCli: cli });
  if (!listed.ok) return { ok: false, markdown: listed.markdown };
  const resolved = resolveTargetAutomation(listed.automations, target);
  if (!resolved.ok) return { ok: false, markdown: `⚠️ ${resolved.error}` };

  const auto = resolved.automation;
  const runRes = await cli(['automations', 'run', '--id', auto.id, '--json']);
  if (!runRes.ok) {
    return {
      ok: false,
      markdown: `❌ 触发定时任务「${auto.name}」失败：${summarizeCliFailure(runRes, knownSecrets)}`,
    };
  }
  const root = unwrapPayload(parseLooseJson(runRes.stdout)) || {};
  const runObj = root.run || root;
  const status = String(runObj?.status || 'dispatched');
  const runId = String(runObj?.id || '').slice(0, 8);
  return {
    ok: true,
    automation: auto,
    markdown: `▶️ 已触发定时任务 **#${auto.index} ${auto.name}** 立即执行（状态：\`${status}\`${runId ? ` · run \`${runId}\`` : ''}）。可稍后发 \`/cron runs ${auto.index}\` 查看执行输出。`,
  };
}

export async function setOrcaAutomationEnabled({
  target,
  enabled = null,
  environment = '',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const listed = await listOrcaAutomations({ knownSecrets, runCli: cli });
  if (!listed.ok) return { ok: false, markdown: listed.markdown };
  const resolved = resolveTargetAutomation(listed.automations, target);
  if (!resolved.ok) return { ok: false, markdown: `⚠️ ${resolved.error}` };

  const auto = resolved.automation;
  const nextEnabled = typeof enabled === 'boolean' ? enabled : !auto.enabled;
  const flag = nextEnabled ? '--enabled' : '--disabled';
  const editRes = await cli(['automations', 'edit', '--id', auto.id, flag, '--json']);
  if (!editRes.ok) {
    return {
      ok: false,
      markdown: `❌ 更新定时任务「${auto.name}」状态失败：${summarizeCliFailure(editRes, knownSecrets)}`,
    };
  }
  const icon = nextEnabled ? '🟢' : '⏸️';
  const verb = nextEnabled ? '已恢复启用' : '已暂停';
  return {
    ok: true,
    automation: { ...auto, enabled: nextEnabled },
    enabled: nextEnabled,
    markdown: `${icon} 定时任务 **#${auto.index} ${auto.name}** ${verb}（周期：${auto.scheduleText}）。`,
  };
}

export async function removeOrcaAutomation({
  target,
  environment = '',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const listed = await listOrcaAutomations({ knownSecrets, runCli: cli });
  if (!listed.ok) return { ok: false, markdown: listed.markdown };
  const resolved = resolveTargetAutomation(listed.automations, target);
  if (!resolved.ok) return { ok: false, markdown: `⚠️ ${resolved.error}` };

  const auto = resolved.automation;
  const rmRes = await cli(['automations', 'remove', '--id', auto.id, '--json']);
  if (!rmRes.ok) {
    return {
      ok: false,
      markdown: `❌ 删除定时任务「${auto.name}」失败：${summarizeCliFailure(rmRes, knownSecrets)}`,
    };
  }
  return {
    ok: true,
    automation: auto,
    markdown: `🗑️ 已删除定时任务 **#${auto.index} ${auto.name}**（\`${auto.shortId}\`）。`,
  };
}

function formatRunStatusBadge(status) {
  const st = String(status ?? '').toLowerCase();
  if (st === 'completed') return '✅ 完成';
  if (st === 'dispatched' || st === 'dispatching' || st === 'pending') return `🚀 ${st}`;
  if (st.startsWith('skipped')) return `⏭️ ${st}`;
  if (st === 'dispatch_failed' || st === 'failed') return '❌ 失败';
  return st || 'unknown';
}

export async function inspectOrcaAutomationRuns({
  target = '',
  limit = 8,
  environment = '',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  let targetAuto = null;
  if (String(target ?? '').trim()) {
    const listed = await listOrcaAutomations({ knownSecrets, runCli: cli });
    if (!listed.ok) return { ok: false, markdown: listed.markdown };
    const resolved = resolveTargetAutomation(listed.automations, target);
    if (!resolved.ok) return { ok: false, markdown: `⚠️ ${resolved.error}` };
    targetAuto = resolved.automation;
  }

  const args = ['automations', 'runs', ...(targetAuto ? ['--id', targetAuto.id] : []), '--json'];
  const res = await cli(args);
  if (!res.ok) {
    return {
      ok: false,
      markdown: `⚠️ 读取定时任务运行记录失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const root = unwrapPayload(parseLooseJson(res.stdout)) || {};
  const rawRuns = Array.isArray(root) ? root : (Array.isArray(root.runs) ? root.runs : []);
  const cap = Math.max(1, Math.min(20, Number(limit) || 8));
  const slice = rawRuns.slice(0, cap);

  const headerTitle = targetAuto
    ? `### 📜 定时任务「${targetAuto.name}」最近运行记录`
    : '### 📜 Orca 定时自动化最近运行记录';
  const lines = [headerTitle];

  if (slice.length === 0) {
    lines.push('- 暂无历史运行记录。');
    return { ok: true, runs: [], markdown: lines.join('\n') };
  }

  for (let i = 0; i < slice.length; i++) {
    const r = slice[i] || {};
    const title = scrubSecrets(String(r.title || targetAuto?.name || r.automationId || `Run #${i + 1}`).trim(), knownSecrets);
    const when = formatShortDateTime(r.startedAt || r.dispatchedAt || r.scheduledFor || r.createdAt);
    const badge = formatRunStatusBadge(r.status);
    const trig = r.trigger === 'manual' ? '手动' : '定时';
    const tok = Number(r.usage?.totalTokens || 0);
    const tokNote = tok > 0 ? ` · ${tok.toLocaleString()} tok` : '';
    lines.push(`${i + 1}. ${badge} · **${title}**（${trig} · ${when}${tokNote}）`);
    const errText = r.error ? scrubSecrets(sliceCodePoints(String(r.error).replace(/\s+/g, ' ').trim(), 140), knownSecrets) : '';
    const outText = r.outputSnapshot?.content
      ? scrubSecrets(sliceCodePoints(String(r.outputSnapshot.content).replace(/\s+/g, ' ').trim(), 140), knownSecrets)
      : '';
    if (errText) {
      lines.push(`   > ⚠️ ${errText}`);
    } else if (outText) {
      lines.push(`   > ${outText}${outText.length >= 140 ? '…' : ''}`);
    }
  }
  if (rawRuns.length > slice.length) {
    lines.push(`\n*（仅展示最近 ${slice.length}/${rawRuns.length} 条记录）*`);
  }

  return { ok: true, runs: slice, markdown: lines.join('\n') };
}

export async function createOrcaAutomation({
  rawSpec,
  botWorktreePath = '',
  environment = '',
  defaultProvider = 'codex',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cli = scopeCliExecutor(runCli, environment);
  const parsed = parseCronAddSpec(rawSpec, { defaultProvider });
  if (!parsed.ok) return { ok: false, markdown: parsed.error };

  const { spec } = parsed;
  const wsSelector = normalizeWorktreeSelector(botWorktreePath);
  const args = [
    'automations', 'create',
    '--name', spec.name,
    ...spec.triggerFlags,
    '--prompt', spec.prompt,
    '--provider', spec.provider,
    ...(wsSelector ? ['--workspace', wsSelector] : []),
    '--json',
  ];

  const res = await cli(args);
  if (!res.ok) {
    return {
      ok: false,
      markdown: `❌ 创建定时自动化任务失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const root = unwrapPayload(parseLooseJson(res.stdout)) || {};
  const created = root.automation || root;
  const id = String(created?.id || '').trim();
  const sched = humanizeAutomationSchedule(created?.rrule || spec.rawTrigger, created?.timezone || '');
  const nextNote = created?.nextRunAt ? ` · 下次执行 ${formatShortDateTime(created.nextRunAt)}` : '';

  return {
    ok: true,
    automation: created,
    markdown: [
      `✅ 已创建定时自动化任务 **${scrubSecrets(spec.name, knownSecrets)}**${id ? `（\`${id.slice(0, 8)}\`）` : ''}`,
      `- **触发周期**：${sched}${nextNote}`,
      `- **执行引擎**：\`${spec.provider}\`${wsSelector ? ` · 绑定当前 Bot 工作区` : ''}`,
      '💡 若希望定时任务无人值守时主动推送结果到企微，请确保已在面板机器人设置中挂载 `wecom_notify`。',
    ].join('\n'),
  };
}

export function buildAutomationsControlCard({
  automations = [],
  selectedId = '',
  taskId = '',
} = {}) {
  const list = Array.isArray(automations) ? automations.slice(0, 10) : [];
  if (list.length === 0) return null;
  const safeTaskId = String(taskId || newFrameReqId('cron_ui')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);
  const options = list.map((a) => {
    const dot = a.enabled ? '🟢' : '⏸️';
    return {
      id: sliceCodePoints(a.id, 96),
      text: sliceCodePoints(`#${a.index} ${dot} ${a.name}`, 32),
    };
  });
  const chosenId = options.some((o) => o.id === selectedId)
    ? selectedId
    : options[0].id;
  const enabledCount = automations.filter((a) => a.enabled).length;
  const descRaw = automations.length > 10
    ? `共 ${automations.length} 个（启用 ${enabledCount}，下拉示前 10 项）`
    : `共 ${automations.length} 个任务（启用 ${enabledCount} 个）`;

  return {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 定时自动化' },
    main_title: {
      title: '⏰ Orca 定时任务快捷控制台',
      desc: sliceCodePoints(descRaw, 42),
    },
    button_selection: {
      question_key: CONTROL_CARD_KEYS.CRON_QUESTION_KEY,
      title: '选择任务',
      option_list: options,
      selected_id: chosenId,
    },
    task_id: safeTaskId,
    button_list: [
      { text: '▶️ 立即运行', style: 1, key: CONTROL_CARD_KEYS.CRON_RUN },
      { text: '⏯️ 暂停/恢复', style: 2, key: CONTROL_CARD_KEYS.CRON_TOGGLE },
      { text: '📜 最近记录', style: 2, key: CONTROL_CARD_KEYS.CRON_RUNS },
    ],
  };
}

export function buildCronHelpMarkdown() {
  return [
    '### ⏰ `/cron` 定时自动化指令用法（仅本人单聊）',
    '- `/cron`：查看本机 Orca 定时任务列表与快捷操作卡片',
    '- `/cron run <序号或ID>`：立即手动触发一次指定定时任务',
    '- `/cron pause <序号>` / `/cron resume <序号>`：暂停或恢复启用定时任务',
    '- `/cron runs [序号]`：查看最近运行记录、状态与输出摘要',
    '- `/cron add <周期> | <名称> | <提示词>`：新建定时任务（支持 `hourly`、`daily@09:00`、`weekdays@09:30`、`weekly@周一,10:00` 或 5 段 Cron）',
    '- `/cron rm <序号>`：删除指定定时任务',
  ].join('\n');
}
