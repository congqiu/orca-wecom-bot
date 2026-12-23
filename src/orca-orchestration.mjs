// 手机端编排决策门禁审批 (/gates + 后台主动推送) 与子 Worker 观测管控 (/workers) 模块（零外部依赖）：
//   - 对接本机 `orca orchestration run-list|run-current|gate-list|gate-resolve` 实现阻塞式 Decision Gate 发现、主动推卡与手机端一键裁决
//   - 对接本机 `orca orchestration worker-list|worker-show|worker-read|worker-stop|worker-release` 实现子 Worker 状态/等待探测、输出读取与生命周期管控
//   - 严格适配后台插件进程（无 ORCA_TERMINAL_HANDLE）：分页枚举 Run 携带 `--run <id>`，裁决门禁仅使用 Run 绑定或经 `run-current` 验真的协调者句柄

import {
  defaultOrcaCliExecutor,
  parseLooseJson,
  summarizeCliFailure,
  unwrapPayload,
} from './orca-cli-locator.mjs';
import { formatShortDateTime } from './orca-control.mjs';
import {
  clonePlain,
  digest24,
  formatTimeHMS,
  newFrameReqId,
  scrubSecrets,
  sliceCodePoints,
  tailCodePoints,
} from './sanitize.mjs';

export const ORCHESTRATION_CARD_KEYS = Object.freeze({
  GATE_SUBMIT_PREFIX: '__wecom_gate:submit:',
  GATE_APPROVE_PREFIX: '__wecom_gate:approve:',
  GATE_REJECT_PREFIX: '__wecom_gate:reject:',
  GATE_QUESTION_KEY: 'gate_option',
  WORKER_READ: '__wecom_worker:read',
  WORKER_SHOW: '__wecom_worker:show',
  WORKER_STOP: '__wecom_worker:stop',
  WORKER_RELEASE: '__wecom_worker:release',
  WORKER_QUESTION_KEY: 'worker_dispatch_id',
});

export const WORKER_TERMINAL_STATES = new Set([
  'active',
  'reclaimable',
  'retained',
  'release_pending',
  'release_unknown',
  'released',
]);

// ===========================================================================
// 1. 协调者终端句柄验真与卡片键安全编码（兼容后台无 ORCA_TERMINAL_HANDLE 进程）
// ===========================================================================

function extractHandleFromObject(obj, keys = []) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function extractRunFromHandle(run) {
  return extractHandleFromObject(run, [
    'coordinator_handle',
    'coordinatorHandle',
    'home_terminal_handle',
    'homeTerminalHandle',
    'bound_terminal_handle',
    'boundTerminalHandle',
    'caller_terminal_handle',
    'callerTerminalHandle',
    'created_by',
    'createdBy',
    'from_handle',
    'fromHandle',
    'from',
  ]);
}

function extractGateFromHandle(gate, run = null) {
  return extractHandleFromObject(gate, [
    'coordinator_handle',
    'coordinatorHandle',
    'created_by',
    'createdBy',
    'caller_terminal_handle',
    'callerTerminalHandle',
    'from_handle',
    'fromHandle',
    'from',
  ]) || extractRunFromHandle(run);
}

/**
 * 在 `run.coordinator_handle` 缺失或因宿主重启重铸（`terminal_handle_stale`）失效时，
 * 枚举活跃终端并通过 `orca orchestration run-current --from <handle> --json` 严格验真：
 *   - 绝不盲目抓取 `inbox` 消息句柄或 `terminal list` 首个终端（防止误拿子 Worker 终端或跨 Run 越权）；
 *   - 指定 `runId` 时，仅当终端的 `run-current` 返回 `run.id === runId` 才予以采信。
 */
export async function resolveCoordinatorTerminalHandleForRun({
  runId = '',
  excludeHandle = '',
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const targetRunId = String(runId ?? '').trim();
  const skipHandle = String(excludeHandle ?? '').trim();

  const termRes = await runCli(['terminal', 'list', '--limit', '30', '--json'], { timeoutMs: 4000 });
  if (!termRes.ok) return '';

  const termRoot = unwrapPayload(parseLooseJson(termRes.stdout)) || {};
  const terms = Array.isArray(termRoot.terminals)
    ? termRoot.terminals
    : (Array.isArray(termRoot.items) ? termRoot.items : (Array.isArray(termRoot) ? termRoot : []));

  const seen = new Set();
  for (const t of terms) {
    const handle = extractHandleFromObject(t, ['handle', 'terminalHandle', 'terminal_handle', 'id']);
    if (!handle || handle === skipHandle || seen.has(handle)) continue;
    seen.add(handle);

    const curRes = await runCli(['orchestration', 'run-current', '--from', handle, '--json'], { timeoutMs: 4000 });
    if (!curRes.ok) continue;
    const curRoot = unwrapPayload(parseLooseJson(curRes.stdout)) || {};
    const boundRunId = String(curRoot?.run?.id ?? '').trim();
    if (targetRunId) {
      if (boundRunId === targetRunId) return handle;
    } else if (boundRunId) {
      return handle;
    }
  }

  return '';
}

/**
 * 将 `gate.id` 编码为符合企业微信 `event_key`（上限 128 字节，前缀最长 21 字节）的安全后缀：
 *   - 编码后不超过 `maxBytes`（默认 96 ASCII 字节）时直接保留完整百分比编码串，绝不按字节硬切劈裂 `%XX`；
 *   - 超长 ID 自动切换为 `~<24位SHA-256摘要>` 短令牌，既可命中 `sentCards.meta.gateId`，也可在缓存淘汰后按摘要反查完整 ID。
 */
export function encodeGateIdForEventKey(gateId, maxBytes = 96) {
  const cleanId = String(gateId ?? '').trim();
  if (!cleanId) return { keySuffix: '', truncated: false };
  const rawEncoded = encodeURIComponent(cleanId);
  // `~` 为 RFC 3986 非保留字符不会被 encodeURIComponent 转义，开头显式编码为 %7E 以免与 ~<digest24> 前缀冲突
  const encoded = rawEncoded.startsWith('~') ? `%7E${rawEncoded.slice(1)}` : rawEncoded;
  if (encoded.length <= maxBytes) {
    return { keySuffix: encoded, truncated: false };
  }
  return { keySuffix: `~${digest24(cleanId)}`, truncated: true };
}

// ===========================================================================
// 2. /gates 编排决策门禁（Decision Gate）列表、主动推卡与手机端一键裁决
// ===========================================================================

export function normalizeGateOptions(rawOptions) {
  if (Array.isArray(rawOptions)) {
    return rawOptions
      .map((item) => {
        if (item && typeof item === 'object') {
          return String(item.label ?? item.text ?? item.value ?? item.id ?? '').trim();
        }
        return String(item ?? '').trim();
      })
      .filter(Boolean);
  }
  if (typeof rawOptions !== 'string') return [];
  const trimmed = rawOptions.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return normalizeGateOptions(parsed);
    } catch { /* fall through to delimiter split */ }
  }

  if (/[\n|｜]/.test(trimmed)) {
    return trimmed.split(/[\n|｜]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (/[,，]/.test(trimmed)) {
    return trimmed.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);
  }
  return [trimmed];
}

export function parseGatesCommandArg(rawArg) {
  const s = String(rawArg ?? '').trim();
  if (!s || /^(?:list|ls|pending)$/i.test(s)) {
    return { action: 'list', includeResolved: false };
  }
  if (/^(?:all|history)$/i.test(s)) {
    return { action: 'list', includeResolved: true };
  }
  if (/^(?:help|\?)$/i.test(s)) {
    return { action: 'help' };
  }

  const resolveMatch = /^(?:resolve|decide|answer|reply)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(s);
  if (resolveMatch) {
    const target = String(resolveMatch[1] ?? '').trim();
    const resolution = String(resolveMatch[2] ?? '').trim();
    if (!resolution) return { action: 'missing_resolution', target };
    return { action: 'resolve', target, resolution };
  }

  const approveMatch = /^(?:approve|ok|pass|yes)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(s);
  if (approveMatch) {
    const target = String(approveMatch[1] ?? '').trim();
    const note = String(approveMatch[2] ?? '').trim();
    return {
      action: 'approve',
      target,
      resolution: note ? `Approved: ${note}` : 'Approved',
    };
  }

  const rejectMatch = /^(?:reject|deny|block|no)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(s);
  if (rejectMatch) {
    const target = String(rejectMatch[1] ?? '').trim();
    const reason = String(rejectMatch[2] ?? '').trim();
    return {
      action: 'reject',
      target,
      resolution: reason ? `Rejected: ${reason}` : 'Rejected',
    };
  }

  if (/^(?:resolve|decide|answer|reply|approve|ok|pass|yes|reject|deny|block|no)$/i.test(s)) {
    return { action: 'missing_target', verb: s.toLowerCase() };
  }

  return { action: 'help' };
}

function parseRunsPayload(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const k of ['runs', 'items', 'rows']) {
    if (Array.isArray(root[k])) return root[k];
  }
  return [];
}

function parseGatesPayload(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const k of ['gates', 'items', 'rows']) {
    if (Array.isArray(root[k])) return root[k];
  }
  return [];
}

export async function listOrcaDecisionGates({
  includeResolved = false,
  allowLegacyProbe = true,
  maxRuns = 100,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const capRuns = Math.max(1, Number(maxRuns) || 100);
  const pageLimit = Math.min(100, capRuns);
  const maxPages = Math.max(10, capRuns);

  const rawRuns = [];
  const seenRunIds = new Set();
  const seenCursors = new Set();
  let cursor = '';
  let truncatedRuns = false;
  let runPageWarn = '';

  for (let page = 0; page < maxPages; page++) {
    const runArgs = [
      'orchestration',
      'run-list',
      '--limit',
      String(pageLimit),
      ...(cursor ? ['--cursor', cursor] : []),
      '--json',
    ];
    const runRes = await runCli(runArgs);
    if (runRes.notFound) {
      return {
        ok: false,
        runs: [],
        gates: [],
        pendingGates: [],
        failedRuns: [],
        truncatedRuns: false,
        markdown: '⚠️ 未找到本机 `orca` / `orca-ide` CLI，请确认 Orca 正在运行。',
      };
    }
    if (!runRes.ok) {
      const err = summarizeCliFailure(runRes, knownSecrets);
      if (rawRuns.length === 0) {
        return {
          ok: false,
          runs: [],
          gates: [],
          pendingGates: [],
          failedRuns: [],
          truncatedRuns: false,
          markdown: `⚠️ 读取 Orca 编排 Run 列表失败：${err}`,
        };
      }
      truncatedRuns = true;
      runPageWarn = err;
      break;
    }

    const parsedPage = parseLooseJson(runRes.stdout);
    const pageRoot = unwrapPayload(parsedPage) || {};
    const pageRuns = parseRunsPayload(parsedPage);
    let addedInPage = 0;
    let unconsumedInPage = false;
    for (const r of pageRuns) {
      if (!r || typeof r !== 'object') continue;
      const rid = String(r.id ?? '').trim();
      if (!rid || seenRunIds.has(rid)) continue;
      if (rawRuns.length >= capRuns) {
        unconsumedInPage = true;
        break;
      }
      seenRunIds.add(rid);
      rawRuns.push(r);
      addedInPage += 1;
    }

    const nextCursor = typeof pageRoot.nextCursor === 'string' ? pageRoot.nextCursor.trim() : '';
    if (rawRuns.length >= capRuns) {
      if (nextCursor || unconsumedInPage) truncatedRuns = true;
      cursor = '';
      break;
    }
    if (!nextCursor || addedInPage === 0 || seenCursors.has(nextCursor)) {
      cursor = '';
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  if (cursor) {
    truncatedRuns = true;
  }

  const collected = [];
  const seenGateIds = new Set();
  const failedRuns = [];

  for (const run of rawRuns) {
    const runId = String(run.id).trim();
    const args = [
      'orchestration',
      'gate-list',
      '--run',
      runId,
      ...(includeResolved ? [] : ['--status', 'pending']),
      '--json',
    ];
    const gateRes = await runCli(args);
    if (!gateRes.ok) {
      failedRuns.push({
        runId,
        error: summarizeCliFailure(gateRes, knownSecrets),
      });
      continue;
    }
    const gateRoot = unwrapPayload(parseLooseJson(gateRes.stdout)) || {};
    const rows = parseGatesPayload(gateRoot);
    for (const row of rows) {
      const gid = String(row?.id ?? '').trim();
      if (!gid || seenGateIds.has(gid)) continue;
      seenGateIds.add(gid);
      collected.push({ raw: row, run });
    }
  }

  if (rawRuns.length > 0 && failedRuns.length === rawRuns.length) {
    return {
      ok: false,
      runs: rawRuns,
      gates: [],
      pendingGates: [],
      failedRuns,
      truncatedRuns,
      markdown: `⚠️ 查询编排决策门禁失败（共 ${failedRuns.length} 个 Run 查询异常）：${failedRuns[0].error}`,
    };
  }

  // 若当前没有命名 Run 且允许兜底探测（用户主动输入 `/gates` 时），仅在存在已绑定 Run 的协调者终端时读取门禁
  if (rawRuns.length === 0 && allowLegacyProbe) {
    const verifiedHandle = await resolveCoordinatorTerminalHandleForRun({ runCli });
    if (verifiedHandle) {
      const args = [
        'orchestration',
        'gate-list',
        ...(includeResolved ? [] : ['--status', 'pending']),
        '--from',
        verifiedHandle,
        '--json',
      ];
      const gateRes = await runCli(args);
      if (gateRes.ok) {
        for (const row of parseGatesPayload(parseLooseJson(gateRes.stdout))) {
          const gid = String(row?.id ?? '').trim();
          if (!gid || seenGateIds.has(gid)) continue;
          seenGateIds.add(gid);
          collected.push({ raw: row, run: { id: String(row?.run_id ?? ''), coordinator_handle: verifiedHandle } });
        }
      }
    }
  }

  // 待审批门禁置顶，已裁决门禁排后
  collected.sort((a, b) => {
    const aPending = String(a.raw?.status ?? 'pending').toLowerCase() === 'pending' ? 0 : 1;
    const bPending = String(b.raw?.status ?? 'pending').toLowerCase() === 'pending' ? 0 : 1;
    return aPending - bPending;
  });

  const gates = collected.map(({ raw, run }, idx) => {
    const id = String(raw.id).trim();
    const status = String(raw.status ?? 'pending').trim().toLowerCase();
    const taskId = String(raw.task_id ?? raw.taskId ?? '').trim();
    const runId = String(raw.run_id ?? raw.runId ?? run?.id ?? '').trim();
    const runObjective = scrubSecrets(
      String(run?.objective ?? '').replace(/\s+/g, ' ').trim(),
      knownSecrets,
    );
    const question = scrubSecrets(String(raw.question ?? '').trim(), knownSecrets);
    const options = normalizeGateOptions(raw.options).map((opt) => scrubSecrets(opt, knownSecrets));
    const resolution = raw.resolution
      ? scrubSecrets(String(raw.resolution).trim(), knownSecrets)
      : '';
    const fromHandle = extractGateFromHandle(raw, run);
    const createdAt = raw.created_at ?? raw.createdAt ?? 0;

    return {
      index: idx + 1,
      id,
      shortId: sliceCodePoints(id, 12) || `#${idx + 1}`,
      status,
      isPending: status === 'pending',
      taskId,
      runId,
      runObjective,
      question,
      options,
      resolution,
      fromHandle,
      createdAt,
    };
  });

  const pendingCount = gates.filter((g) => g.isPending).length;
  const headerSuffix = includeResolved
    ? `共 ${gates.length} 个 · 待审批 ${pendingCount} 个`
    : `待审批 ${pendingCount} 个`;
  const lines = [`### 🚦 Orca 编排决策门禁（${headerSuffix}）`];

  if (gates.length === 0) {
    lines.push(
      includeResolved
        ? '- 当前没有任何编排决策门禁记录。'
        : '- 当前没有待审批的阻塞决策门禁（发送 `/gates all` 可查看历史已裁决门禁）。',
    );
  } else {
    for (const g of gates) {
      const badge = g.isPending ? '🟡 **待审批**' : '✅ 已裁决';
      const ctxParts = [];
      if (g.taskId) ctxParts.push(`task \`${g.taskId}\``);
      if (g.runId) ctxParts.push(`run \`${g.runId}\``);
      if (g.createdAt) ctxParts.push(formatShortDateTime(g.createdAt));
      const ctxSuffix = ctxParts.length > 0 ? ` · ${ctxParts.join(' · ')}` : '';
      lines.push(`${g.index}. ${badge} · \`${g.id}\`${ctxSuffix}`);
      if (g.runObjective) {
        const objPreview = sliceCodePoints(g.runObjective, 90);
        lines.push(`   - **编排目标**：${objPreview}${Array.from(g.runObjective).length > 90 ? '…' : ''}`);
      }
      lines.push(`   - **待决问题**：${g.question || '（无问题描述）'}`);
      if (g.options.length > 0) {
        lines.push(`   - **候选项**：${g.options.map((opt, i) => `(${i + 1}) ${opt}`).join(' ｜ ')}`);
      }
      if (!g.isPending && g.resolution) {
        lines.push(`   - **裁决结果**：${g.resolution}`);
      }
    }
    lines.push(
      '',
      '💡 **快捷操作**：`/gates approve <序号> [说明]` 批准 · `/gates reject <序号> [原因]` 拒绝 · `/gates resolve <序号> <裁决文本>` 自定义裁决 · `/gates all` 含历史记录',
    );
  }

  if (failedRuns.length > 0) {
    const failedSample = failedRuns.slice(0, 3).map((f) => f.runId).join('`、`');
    lines.push(
      `⚠️ 注意：有 ${failedRuns.length} 个 Run 的门禁列表读取失败（\`${failedSample}\`：${failedRuns[0].error}）。`,
    );
  }
  if (truncatedRuns) {
    lines.push(
      `ℹ️ 提示：已达到单次扫描上限，当前仅展示最近 ${rawRuns.length} 个编排 Run 的门禁${runPageWarn ? `（后续分页读取异常：${runPageWarn}）` : ''}。`,
    );
  }

  return {
    ok: true,
    partialFailure: failedRuns.length > 0,
    failedRuns,
    truncatedRuns,
    runs: rawRuns,
    gates,
    pendingGates: gates.filter((g) => g.isPending),
    markdown: lines.join('\n'),
  };
}

export function resolveTargetDecisionGate(gates = [], rawSelector = '') {
  const list = Array.isArray(gates) ? gates : [];
  const trimmedSel = String(rawSelector ?? '').trim();
  if (trimmedSel.startsWith('digest:')) {
    const hex = trimmedSel.slice('digest:'.length).trim();
    const byDigest = hex ? list.find((g) => digest24(g.id) === hex) : null;
    return byDigest
      ? { ok: true, gate: byDigest }
      : { ok: false, error: '该超长 ID 决策门禁已不存在或已清理，请先发 `/gates` 刷新。' };
  }

  const sel = trimmedSel.replace(/^#/, '');
  if (!sel) {
    return { ok: false, error: '请指定决策门禁序号或 ID（例如 `/gates approve 1` 或 `/gates resolve 1 采用方案A`）。' };
  }
  if (list.length === 0) {
    return { ok: false, error: '当前没有匹配的编排决策门禁，请发 `/gates` 或 `/gates all` 查看。' };
  }

  if (/^\d+$/.test(sel)) {
    const idx = Number(sel);
    const hit = list.find((g) => g.index === idx);
    if (hit) return { ok: true, gate: hit };
  }

  const lower = sel.toLowerCase();
  const exactId = list.find((g) => g.id.toLowerCase() === lower);
  if (exactId) return { ok: true, gate: exactId };

  if (lower.length >= 4) {
    const prefixHits = list.filter((g) => g.id.toLowerCase().startsWith(lower));
    if (prefixHits.length === 1) return { ok: true, gate: prefixHits[0] };
    if (prefixHits.length > 1) {
      return {
        ok: false,
        ambiguous: true,
        error: `门禁 ID 前缀「${sel}」匹配到多个记录（${prefixHits.map((g) => `#${g.index} \`${g.id}\``).join('、')}），请改用序号。`,
      };
    }
  }

  const exactTask = list.filter((g) => g.taskId && g.taskId.toLowerCase() === lower);
  if (exactTask.length === 1) return { ok: true, gate: exactTask[0] };

  const questionHits = list.filter((g) => g.question.toLowerCase().includes(lower));
  if (questionHits.length === 1) return { ok: true, gate: questionHits[0] };
  if (questionHits.length > 1) {
    return {
      ok: false,
      ambiguous: true,
      error: `关键字「${sel}」匹配到多个门禁（${questionHits.map((g) => `#${g.index} \`${g.id}\``).join('、')}），请改用序号。`,
    };
  }

  return { ok: false, error: `未找到匹配「${sel}」的决策门禁，请先发 \`/gates\` 查看待审批列表。` };
}

export async function resolveOrcaDecisionGate({
  target,
  resolution,
  fromHandleHint = '',
  runIdHint = '',
  requireOptionExpansion = false,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cleanTarget = String(target ?? '').trim();
  const cleanResolution = String(resolution ?? '').trim();
  if (!cleanTarget) {
    return { ok: false, markdown: '⚠️ 请指定要裁决的门禁序号或 ID（例如 `/gates resolve 1 同意合并`）。' };
  }
  if (!cleanResolution && !requireOptionExpansion) {
    return { ok: false, markdown: '⚠️ 裁决意见不能为空（用法：`/gates resolve <序号或ID> <裁决内容>`）。' };
  }

  const listed = await listOrcaDecisionGates({
    includeResolved: true,
    allowLegacyProbe: true,
    knownSecrets,
    runCli,
  });

  let gateObj = null;
  let gateId = '';

  if (listed.ok && listed.gates.length > 0) {
    const pendingList = listed.gates.filter((g) => g.isPending).map((g, idx) => ({ ...g, index: idx + 1 }));
    const pendingHit = /^\d+$/.test(cleanTarget.replace(/^#/, ''))
      ? resolveTargetDecisionGate(pendingList, cleanTarget)
      : { ok: false };
    const resolved = pendingHit.ok
      ? pendingHit
      : resolveTargetDecisionGate(listed.gates, cleanTarget);

    if (resolved.ok) {
      gateObj = resolved.gate;
      gateId = gateObj.id;
    } else if (/^gate_[A-Za-z0-9_-]+$/i.test(cleanTarget)) {
      gateId = cleanTarget;
    } else {
      return { ok: false, markdown: `⚠️ ${resolved.error}` };
    }
  } else if (/^gate_[A-Za-z0-9_-]+$/i.test(cleanTarget)) {
    gateId = cleanTarget;
  } else {
    return {
      ok: false,
      markdown: listed.ok ? 'ℹ️ 当前没有待审批的编排决策门禁。' : listed.markdown,
    };
  }

  if (gateObj && !gateObj.isPending) {
    const prevRes = gateObj.resolution || '已完成裁决';
    return {
      ok: true,
      alreadyResolved: true,
      gateId,
      gate: gateObj,
      resolution: prevRes,
      markdown: `ℹ️ 决策门禁 **\`${gateId}\`** 此前已完成裁决（结果：**${prevRes}**），无需重复提交。`,
    };
  }

  const isInternalOptToken = /^opt_(\d+)$/i.test(cleanResolution);
  let effectiveResolution = cleanResolution;
  let expandedInResolver = false;
  if (gateObj && Array.isArray(gateObj.options) && gateObj.options.length > 0) {
    const optIdxMatch = /^(?:opt_(\d+)|#(\d+))$/i.exec(cleanResolution);
    if (optIdxMatch) {
      const zeroBased = optIdxMatch[1] !== undefined
        ? Number(optIdxMatch[1])
        : (Number(optIdxMatch[2]) - 1);
      if (zeroBased >= 0 && zeroBased < gateObj.options.length) {
        effectiveResolution = gateObj.options[zeroBased];
        expandedInResolver = true;
      }
    }
  }

  // 严禁在卡片缓存失效且无法还原选项列表时把内部选项 ID（如 "opt_0"）或空选项误当作最终裁决文本提交给协调者
  if (
    !effectiveResolution
    || ((isInternalOptToken || requireOptionExpansion) && !expandedInResolver)
  ) {
    return {
      ok: false,
      gateId,
      markdown: `⚠️ 决策门禁 \`${gateId}\` 的卡片选项缓存已过期或未携带有效选项，为避免误提交内部选项代号，本次未执行裁决；请发送 \`/gates\` 重新获取最新卡片，或发送 \`/gates resolve ${gateObj?.index || gateId} <完整裁决内容>\`。`,
    };
  }

  const effectiveRunId = String(gateObj?.runId || runIdHint || '').trim();
  let fromHandle = String(fromHandleHint || gateObj?.fromHandle || '').trim();
  // 仅在明确知晓门禁所属 Run ID 时才枚举终端反查协调者句柄，严禁在 Run 未知时跨 Run 借用其他协调者终端
  if (!fromHandle && effectiveRunId) {
    fromHandle = await resolveCoordinatorTerminalHandleForRun({ runId: effectiveRunId, runCli });
  }
  if (!fromHandle) {
    const runNote = effectiveRunId
      ? `（请先在桌面端协调者终端执行 \`orca orchestration run-use --id ${effectiveRunId}\` 绑定该 Run）`
      : '（未能确认该门禁所属的编排 Run，请先发 `/gates` 刷新确认）';
    return {
      ok: false,
      gateId,
      markdown: `❌ 无法定位绑定到编排门禁 \`${gateId}\` 的活跃协调者终端句柄${runNote}，为防止跨终端误授权已中止提交。`,
    };
  }

  const buildResolveArgs = (handle) => [
    'orchestration',
    'gate-resolve',
    '--id',
    gateId,
    '--resolution',
    effectiveResolution,
    '--from',
    handle,
    '--json',
  ];

  let res = await runCli(buildResolveArgs(fromHandle));
  if (!res.ok) {
    const errText = `${res.stderr || ''} ${res.stdout || ''}`;
    const isStaleHandle = /terminal_handle_stale|terminal_gone|no_active_sender_terminal|no_active_terminal|consumer_fenced/i.test(errText);
    if (isStaleHandle && effectiveRunId) {
      const reminted = await resolveCoordinatorTerminalHandleForRun({
        runId: effectiveRunId,
        excludeHandle: fromHandle,
        runCli,
      });
      if (reminted && reminted !== fromHandle) {
        fromHandle = reminted;
        res = await runCli(buildResolveArgs(fromHandle));
      }
    }
  }

  if (!res.ok) {
    return {
      ok: false,
      gateId,
      markdown: `❌ 裁决决策门禁 \`${gateId}\` 失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const root = unwrapPayload(parseLooseJson(res.stdout)) || {};
  const resolvedGate = root.gate || root;
  const finalResolution = scrubSecrets(
    String(resolvedGate?.resolution || effectiveResolution).trim(),
    knownSecrets,
  );
  const taskNote = (resolvedGate?.task_id || gateObj?.taskId)
    ? `（关联任务：\`${resolvedGate?.task_id || gateObj?.taskId}\`）`
    : '';

  return {
    ok: true,
    alreadyResolved: false,
    gateId,
    gate: gateObj || resolvedGate,
    resolution: finalResolution,
    markdown: `✅ 已完成编排决策门禁 **\`${gateId}\`**${taskNote} 裁决：**${finalResolution}**。`,
  };
}

export function buildDecisionGateCard(gate, {
  botName = '',
  nowTs = Date.now(),
  taskId = '',
} = {}) {
  if (!gate || !gate.id) return null;
  const safeTaskId = String(taskId || newFrameReqId('gate_ui')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);
  const { keySuffix } = encodeGateIdForEventKey(gate.id, 96);
  const options = Array.isArray(gate.options) ? gate.options.filter(Boolean) : [];
  const cleanQuestion = String(gate.question || '编排任务请求人工决策').replace(/\s+/g, ' ').trim();

  const fields = [
    { keyname: '门禁 ID', value: sliceCodePoints(String(gate.id), 30) },
  ];
  if (gate.taskId) {
    fields.push({ keyname: '关联任务', value: sliceCodePoints(String(gate.taskId), 30) });
  }
  if (gate.runObjective) {
    fields.push({ keyname: '编排目标', value: sliceCodePoints(String(gate.runObjective), 30) });
  } else if (gate.runId) {
    fields.push({ keyname: '所属 Run', value: sliceCodePoints(String(gate.runId), 30) });
  }
  fields.push({ keyname: '发现时间', value: formatTimeHMS(nowTs) });

  const descText = options.length > 10
    ? `${botName ? `Bot：${botName} · ` : ''}下拉示前10项，其余发 /gates resolve`
    : `${botName ? `Bot：${botName} · ` : ''}也可发 /gates resolve 自定义回复`;

  const card = {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 编排决策门禁' },
    main_title: {
      title: '🚦 编排任务等待人工决策',
      desc: sliceCodePoints(descText, 42),
    },
    sub_title_text: sliceCodePoints(cleanQuestion, 108),
    horizontal_content_list: fields.slice(0, 4),
    task_id: safeTaskId,
  };

  if (options.length > 0) {
    const optionList = options.slice(0, 10).map((opt, idx) => ({
      id: `opt_${idx}`,
      text: sliceCodePoints(`#${idx + 1} ${opt}`, 32),
    }));
    card.button_selection = {
      question_key: ORCHESTRATION_CARD_KEYS.GATE_QUESTION_KEY,
      title: '决策方案',
      option_list: optionList,
      selected_id: optionList[0].id,
    };
    card.button_list = [
      {
        text: '✅ 确认提交所选决策',
        style: 1,
        key: `${ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX}${keySuffix}`,
      },
      {
        text: '🛑 拒绝中止',
        style: 2,
        key: `${ORCHESTRATION_CARD_KEYS.GATE_REJECT_PREFIX}${keySuffix}`,
      },
    ];
  } else {
    card.button_list = [
      {
        text: '✅ 批准继续',
        style: 1,
        key: `${ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX}${keySuffix}`,
      },
      {
        text: '🛑 拒绝中止',
        style: 2,
        key: `${ORCHESTRATION_CARD_KEYS.GATE_REJECT_PREFIX}${keySuffix}`,
      },
    ];
  }

  const gateMeta = {
    gateId: String(gate.id),
    taskId: String(gate.taskId || ''),
    runId: String(gate.runId || ''),
    fromHandle: String(gate.fromHandle || ''),
    question: cleanQuestion,
    options: [...options],
  };

  return { card, gateMeta };
}

export function parseGateCardEventKey(eventKey) {
  const key = String(eventKey ?? '').trim();
  const parseSuffix = (mode, rawSuffix) => {
    const trimmed = String(rawSuffix ?? '').trim();
    if (!trimmed || trimmed === 'done') return null;
    if (trimmed.startsWith('~')) {
      const gateDigest = trimmed.slice(1).trim();
      return gateDigest ? { mode, gateId: '', gateDigest, truncated: true } : null;
    }
    try {
      const decoded = decodeURIComponent(trimmed).trim();
      return (!decoded || decoded === 'done')
        ? null
        : { mode, gateId: decoded, gateDigest: '', truncated: false };
    } catch {
      return null;
    }
  };

  if (key.startsWith(ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX)) {
    return parseSuffix('submit', key.slice(ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX.length));
  }
  if (key.startsWith(ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX)) {
    return parseSuffix('approve', key.slice(ORCHESTRATION_CARD_KEYS.GATE_APPROVE_PREFIX.length));
  }
  if (key.startsWith(ORCHESTRATION_CARD_KEYS.GATE_REJECT_PREFIX)) {
    return parseSuffix('reject', key.slice(ORCHESTRATION_CARD_KEYS.GATE_REJECT_PREFIX.length));
  }
  return null;
}

export function buildResolvedDecisionGateCard(originalCard, {
  gateId = '',
  resolution = '',
  alreadyResolved = false,
  nowTs = Date.now(),
  taskId = '',
} = {}) {
  const safeTaskId = String(taskId || originalCard?.task_id || newFrameReqId('gate_done'))
    .replace(/[^0-9A-Za-z_-]/g, '_')
    .slice(0, 96);
  const fields = Array.isArray(originalCard?.horizontal_content_list)
    ? clonePlain(originalCard.horizontal_content_list)
    : (gateId ? [{ keyname: '门禁 ID', value: sliceCodePoints(String(gateId), 30) }] : []);

  const updated = {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 编排决策门禁' },
    main_title: {
      title: alreadyResolved ? 'ℹ️ 决策门禁此前已裁决' : '✅ 决策门禁已完成裁决',
      desc: sliceCodePoints(`${gateId ? `${gateId} · ` : ''}${formatTimeHMS(nowTs)}`, 42),
    },
    sub_title_text: sliceCodePoints(
      `裁决结果：${String(resolution || '已处理').replace(/\s+/g, ' ').trim()}`,
      108,
    ),
    ...(fields.length > 0 ? { horizontal_content_list: fields.slice(0, 4) } : {}),
    task_id: safeTaskId,
    button_list: [
      {
        text: '✓ 已提交裁决',
        style: 1,
        key: `${ORCHESTRATION_CARD_KEYS.GATE_SUBMIT_PREFIX}done`,
      },
    ],
  };

  if (originalCard?.button_selection && typeof originalCard.button_selection === 'object') {
    const lockedSel = clonePlain(originalCard.button_selection);
    lockedSel.disable = true;
    updated.button_selection = lockedSel;
  }

  return updated;
}

export function buildGatesHelpMarkdown() {
  return [
    '### 🚦 `/gates` 编排决策门禁指令用法（仅本人单聊）',
    '- `/gates`：查看当前所有 Run 下待审批（`pending`）的阻塞决策门禁并获取审批卡片',
    '- `/gates all`：查看包含历史已裁决记录在内的全部决策门禁',
    '- `/gates approve <序号或ID> [附加说明]`：快速批准指定门禁继续推进',
    '- `/gates reject <序号或ID> [拒绝原因]`：拒绝并退回指定门禁',
    '- `/gates resolve <序号或ID> <自定义裁决文本>`：向协调者提交任意自定义裁决意见或候选序号（如 `#2`）',
  ].join('\n');
}

// ===========================================================================
// 3. /workers 子 Worker 编排观测、输出读取与生命周期管控
// ===========================================================================

export function parseWorkersCommandArg(rawArg) {
  const s = String(rawArg ?? '').trim();
  if (!s || /^(?:list|ls|all)$/i.test(s)) {
    return { action: 'list', terminalState: '' };
  }
  if (/^(?:help|\?)$/i.test(s)) {
    return { action: 'help' };
  }

  const lower = s.toLowerCase();
  if (lower === 'active' || lower === 'running') {
    return { action: 'list', terminalState: 'active' };
  }
  if (WORKER_TERMINAL_STATES.has(lower)) {
    return { action: 'list', terminalState: lower };
  }

  const listStateMatch = /^(?:list|ls)\s+(\S+)$/i.exec(s);
  if (listStateMatch) {
    const st = listStateMatch[1].toLowerCase();
    if (st === 'all') return { action: 'list', terminalState: '' };
    if (st === 'running') return { action: 'list', terminalState: 'active' };
    if (WORKER_TERMINAL_STATES.has(st)) return { action: 'list', terminalState: st };
    return { action: 'invalid_state', state: listStateMatch[1] };
  }

  const readMatch = /^(?:read|tail|logs|output)\s+(\S+)(?:\s+(\d+))?$/i.exec(s);
  if (readMatch) {
    return {
      action: 'read',
      target: String(readMatch[1] ?? '').trim(),
      limit: readMatch[2] ? Math.max(5, Math.min(120, Number(readMatch[2]))) : 30,
    };
  }

  const showMatch = /^(?:show|info|status|wait|inspect)\s+([\s\S]+)$/i.exec(s);
  if (showMatch) {
    return { action: 'show', target: String(showMatch[1] ?? '').trim() };
  }

  const stopMatch = /^(?:stop|kill|halt)\s+([\s\S]+)$/i.exec(s);
  if (stopMatch) {
    return { action: 'stop', target: String(stopMatch[1] ?? '').trim() };
  }

  const releaseMatch = /^(?:release|reclaim|free)\s+([\s\S]+)$/i.exec(s);
  if (releaseMatch) {
    return { action: 'release', target: String(releaseMatch[1] ?? '').trim() };
  }

  if (/^(?:read|tail|logs|output|show|info|status|wait|inspect|stop|kill|halt|release|reclaim|free)$/i.test(s)) {
    return { action: 'missing_target', verb: s.toLowerCase() };
  }

  if (/^(?:#?\d+|[A-Za-z]+_[A-Za-z0-9_-]+)$/.test(s)) {
    return { action: 'show', target: s };
  }

  return { action: 'help' };
}

function formatWorkerStateBadge(workerState, terminalState = '') {
  const ws = String(workerState ?? '').toLowerCase();
  const ts = String(terminalState ?? '').toLowerCase();
  if (ws === 'stopped' || ws === 'abandoned' || ws === 'failed') return `🛑 ${workerState}`;
  if (ws === 'completed' || ws === 'succeeded' || ws === 'settled' || ws === 'done') {
    return ts === 'released' ? '✅ 已完结(已释放)' : `✅ ${workerState}`;
  }
  if (ts === 'active' || ws === 'ready' || ws === 'running' || ws === 'dispatched') {
    return `🟢 ${workerState || 'active'}`;
  }
  if (ts === 'reclaimable') return `♻️ ${workerState || 'reclaimable'}`;
  return `🔹 ${workerState || 'unknown'}`;
}

/**
 * 严格遵循 Orca `worker-show` 三态观测契约（orchestration-worker-show-wait-cli.test.ts）：
 *   1. `observation.agentWait` 为非空对象 → Worker 正阻塞等待人工交互输入（`waiting`）
 *   2. `observation.agentWait === null` → 已评估且无人工交互阻塞（`none`）
 *   3. `observation` 缺失或不含 `agentWait` → 未评估未知态（`unknown`，严禁与 `none` 混同）
 */
export function classifyWorkerAgentWait(observation, knownSecrets = []) {
  if (!observation || typeof observation !== 'object' || !('agentWait' in observation) || observation.agentWait === undefined) {
    return {
      status: 'unknown',
      label: '未知（宿主未探测交互等待态）',
      reason: '',
      source: '',
    };
  }
  if (observation.agentWait === null) {
    return {
      status: 'none',
      label: '无人工等待阻塞',
      reason: '',
      source: '',
    };
  }
  const waitObj = observation.agentWait;
  const reason = scrubSecrets(String(waitObj?.reason || '交互提示').trim(), knownSecrets);
  const source = scrubSecrets(String(waitObj?.source || 'terminal').trim(), knownSecrets);
  return {
    status: 'waiting',
    label: `⚠️ 等待人工输入：${reason}（来源：${source}）`,
    reason,
    source,
    since: waitObj?.since ?? null,
  };
}

function parseWorkersPayload(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return { workers: root, counts: {} };
  if (!root || typeof root !== 'object') return { workers: [], counts: {} };
  const workers = Array.isArray(root.workers)
    ? root.workers
    : (Array.isArray(root.items) ? root.items : []);
  const counts = (root.counts && typeof root.counts === 'object') ? root.counts : {};
  return { workers, counts };
}

export async function listOrcaWorkers({
  runId = '',
  terminalState = '',
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const cleanState = String(terminalState ?? '').trim().toLowerCase();
  if (cleanState && !WORKER_TERMINAL_STATES.has(cleanState)) {
    return {
      ok: false,
      workers: [],
      counts: {},
      markdown: `⚠️ 无效的终端状态过滤值「${terminalState}」，可选：\`${[...WORKER_TERMINAL_STATES].join('`、`')}\`。`,
    };
  }

  const args = [
    'orchestration',
    'worker-list',
    ...(runId ? ['--run', String(runId).trim()] : []),
    ...(cleanState ? ['--terminal-state', cleanState] : []),
    '--json',
  ];
  const res = await runCli(args);
  if (res.notFound) {
    return {
      ok: false,
      workers: [],
      counts: {},
      markdown: '⚠️ 未找到本机 `orca` / `orca-ide` CLI，请确认 Orca 正在运行。',
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      workers: [],
      counts: {},
      markdown: `⚠️ 读取 Orca 子 Worker 列表失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const { workers: rawWorkers, counts } = parseWorkersPayload(parseLooseJson(res.stdout));
  const workers = rawWorkers
    .filter((w) => w && typeof w === 'object' && String(w.dispatchId ?? w.dispatch_id ?? w.id ?? '').trim())
    .map((w, idx) => {
      const dispatchId = String(w.dispatchId ?? w.dispatch_id ?? w.id).trim();
      const taskId = scrubSecrets(String(w.taskId ?? w.task_id ?? '').trim(), knownSecrets);
      const wRunId = String(w.runId ?? w.run_id ?? '').trim();
      const workerState = String(w.workerState ?? w.worker_state ?? w.state ?? 'unknown').trim();
      const dispatchStatus = String(w.dispatchStatus ?? w.dispatch_status ?? w.status ?? '').trim();
      const terminalHandle = String(w.agentTerminalHandle ?? w.agent_terminal_handle ?? '').trim();
      const termState = String(w.terminalState ?? w.terminal_state ?? 'none').trim();
      return {
        index: idx + 1,
        dispatchId,
        shortId: sliceCodePoints(dispatchId, 12) || `#${idx + 1}`,
        taskId,
        runId: wRunId,
        workerState,
        dispatchStatus,
        terminalHandle,
        terminalState: termState,
      };
    });

  const countSummary = Object.entries(counts)
    .filter(([, v]) => Number(v) > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join(' · ');
  const filterNote = cleanState ? ` · 筛选 ${cleanState}` : '';
  const lines = [
    `### 👷 Orca 编排子 Worker 列表（共 ${workers.length} 个${filterNote}${countSummary ? ` · 终端 ${countSummary}` : ''}）`,
  ];

  if (workers.length === 0) {
    lines.push('- 当前没有匹配的子 Worker 派发记录。');
  } else {
    for (const w of workers) {
      const badge = formatWorkerStateBadge(w.workerState, w.terminalState);
      const taskNote = w.taskId ? ` · task \`${w.taskId}\`` : '';
      const termNote = ` · 终端 \`${w.terminalState || 'none'}\`${w.terminalHandle ? ` (${w.terminalHandle})` : ''}`;
      const runNote = w.runId ? ` · run \`${w.runId}\`` : '';
      lines.push(`${w.index}. ${badge} · \`${w.dispatchId}\`${taskNote}${termNote}${runNote}`);
    }
    if (workers.length > 10) {
      lines.push(`\n*（下方快捷卡片下拉框仅展示前 10 个实例，第 11..${workers.length} 个请用 \`/workers <动作> <序号>\` 操作）*`);
    }
    lines.push(
      '',
      '💡 **快捷指令**：`/workers read <序号>` 读取输出 · `/workers show <序号>` 查看人工等待/详情 · `/workers stop <序号>` 停止运行 · `/workers release <序号>` 回收终端',
    );
  }

  return {
    ok: true,
    workers,
    counts,
    markdown: lines.join('\n'),
  };
}

export function resolveTargetWorker(workers = [], rawSelector = '') {
  const list = Array.isArray(workers) ? workers : [];
  const sel = String(rawSelector ?? '').trim().replace(/^#/, '');
  if (!sel) {
    return { ok: false, error: '请指定子 Worker 序号或 Dispatch ID（例如 `/workers read 1`）。' };
  }
  if (list.length === 0) {
    return { ok: false, error: '当前没有任何子 Worker 记录，请发 `/workers` 查看。' };
  }

  if (/^\d+$/.test(sel)) {
    const idx = Number(sel);
    const hit = list.find((w) => w.index === idx);
    if (hit) return { ok: true, worker: hit };
  }

  const lower = sel.toLowerCase();
  const exactDisp = list.find((w) => w.dispatchId.toLowerCase() === lower);
  if (exactDisp) return { ok: true, worker: exactDisp };

  if (lower.length >= 4) {
    const prefixHits = list.filter((w) => w.dispatchId.toLowerCase().startsWith(lower));
    if (prefixHits.length === 1) return { ok: true, worker: prefixHits[0] };
    if (prefixHits.length > 1) {
      return {
        ok: false,
        ambiguous: true,
        error: `Dispatch ID 前缀「${sel}」匹配到多个 Worker（${prefixHits.map((w) => `#${w.index} \`${w.dispatchId}\``).join('、')}），请改用序号。`,
      };
    }
  }

  const exactTask = list.filter((w) => w.taskId && w.taskId.toLowerCase() === lower);
  if (exactTask.length === 1) return { ok: true, worker: exactTask[0] };
  if (exactTask.length > 1) {
    return {
      ok: false,
      ambiguous: true,
      error: `Task ID「${sel}」关联了多个派发实例（${exactTask.map((w) => `#${w.index} \`${w.dispatchId}\``).join('、')}），请改用序号或 Dispatch ID。`,
    };
  }

  const exactTerm = list.filter((w) => w.terminalHandle && w.terminalHandle.toLowerCase() === lower);
  if (exactTerm.length === 1) return { ok: true, worker: exactTerm[0] };

  return { ok: false, error: `未找到匹配「${sel}」的子 Worker，请先发 \`/workers\` 查看列表。` };
}

async function resolveDispatchIdOrError({
  target,
  preferredWorkers = null,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
}) {
  const clean = String(target ?? '').trim();
  if (!clean) {
    return { ok: false, markdown: '⚠️ 请指定子 Worker 序号或 Dispatch ID（例如 `/workers show 1`）。' };
  }

  const strippedNum = clean.replace(/^#/, '');
  const isNumericIndex = /^\d+$/.test(strippedNum);

  // 若用户在当前通道刚查看过带过滤的 `/workers active|reclaimable` 列表，按序号操作严格绑定上次所见快照，绝不跨筛选错指其他 Worker
  if (isNumericIndex && Array.isArray(preferredWorkers) && preferredWorkers.length > 0) {
    const idx = Number(strippedNum);
    const hit = preferredWorkers.find((w) => w.index === idx);
    if (hit) {
      return { ok: true, dispatchId: hit.dispatchId, workerRow: hit };
    }
    return {
      ok: false,
      markdown: `⚠️ 序号 \`#${idx}\` 超出上次 \`/workers\` 列表范围（共 ${preferredWorkers.length} 个），请重新发送 \`/workers\` 刷新列表或直接指定 Dispatch ID。`,
    };
  }

  const listed = await listOrcaWorkers({ knownSecrets, runCli });
  if (listed.ok && listed.workers.length > 0) {
    const resolved = resolveTargetWorker(listed.workers, clean);
    if (resolved.ok) {
      return { ok: true, dispatchId: resolved.worker.dispatchId, workerRow: resolved.worker };
    }
    if (/^(?:ctx|disp|dispatch|wrk|worker)_[A-Za-z0-9_-]+$/i.test(clean)) {
      return { ok: true, dispatchId: clean, workerRow: null };
    }
    return { ok: false, markdown: `⚠️ ${resolved.error}` };
  }
  if (/^(?:ctx|disp|dispatch|wrk|worker)_[A-Za-z0-9_-]+$/i.test(clean)) {
    return { ok: true, dispatchId: clean, workerRow: null };
  }
  return {
    ok: false,
    markdown: listed.ok ? 'ℹ️ 当前没有任何子 Worker 派发记录。' : listed.markdown,
  };
}

export async function inspectOrcaWorker({
  target,
  preferredWorkers = null,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const resolved = await resolveDispatchIdOrError({ target, preferredWorkers, knownSecrets, runCli });
  if (!resolved.ok) return resolved;

  const res = await runCli(['orchestration', 'worker-show', '--dispatch', resolved.dispatchId, '--json']);
  if (!res.ok) {
    return {
      ok: false,
      dispatchId: resolved.dispatchId,
      markdown: `⚠️ 读取子 Worker \`${resolved.dispatchId}\` 详情失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const root = unwrapPayload(parseLooseJson(res.stdout)) || {};
  const dispatch = root.dispatch || {};
  const worker = root.worker || {};
  const waitInfo = classifyWorkerAgentWait(root.observation, knownSecrets);

  const dispId = String(dispatch.id || resolved.dispatchId);
  const taskId = scrubSecrets(String(dispatch.task_id || resolved.workerRow?.taskId || '—'), knownSecrets);
  const dispStatus = String(dispatch.status || resolved.workerRow?.dispatchStatus || '—');
  const workerState = String(worker.state || resolved.workerRow?.workerState || '—');
  const workerStage = String(worker.stage || '—');
  const termHandle = String(worker.agent_terminal_handle ?? resolved.workerRow?.terminalHandle ?? '') || '已释放 / 无';

  const lines = [
    `### 🔍 子 Worker 详情 · \`${dispId}\``,
    `- **关联任务**：\`${taskId}\`（派发状态：\`${dispStatus}\`）`,
    `- **执行状态**：\`${workerState}\` · 阶段 \`${workerStage}\``,
    `- **绑定终端**：\`${termHandle}\`${resolved.workerRow?.terminalState ? `（资源态：\`${resolved.workerRow.terminalState}\`）` : ''}`,
    `- **交互等待探测**：${waitInfo.label}`,
    '',
    `💡 可发 \`/workers read ${dispId}\` 查看最新输出，或发 \`/workers stop ${dispId}\` 中止执行。`,
  ];

  return {
    ok: true,
    dispatchId: dispId,
    waitInfo,
    detail: root,
    markdown: lines.join('\n'),
  };
}

function formatTranscriptMessages(messages = [], knownSecrets = []) {
  const chunks = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || 'assistant').trim();
    if (Array.isArray(msg.blocks)) {
      const renderedBlocks = msg.blocks.map((b) => {
        if (!b || typeof b !== 'object') return '';
        if (b.type === 'text') return String(b.text ?? '');
        if (b.type === 'tool-call') {
          let inputStr = '';
          try { inputStr = JSON.stringify(b.input); } catch { inputStr = ''; }
          return `[tool ${b.name || 'call'}] ${sliceCodePoints(inputStr, 180)}`;
        }
        if (b.type === 'tool-result') {
          const out = sliceCodePoints(String(b.output ?? '').replace(/\s+/g, ' ').trim(), 220);
          return `[tool result${b.isError ? ' error' : ''}] ${out}`;
        }
        return '';
      }).filter(Boolean).join('\n');
      if (renderedBlocks) {
        chunks.push(`[${role}] ${scrubSecrets(renderedBlocks, knownSecrets)}`);
      }
    } else {
      const rawText = String(msg.content ?? msg.text ?? '').trim();
      if (rawText) {
        chunks.push(`[${role}] ${scrubSecrets(rawText, knownSecrets)}`);
      }
    }
  }
  return chunks.join('\n\n');
}

export async function readOrcaWorkerOutput({
  target,
  preferredWorkers = null,
  limit = 30,
  maxChars = 2400,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const resolved = await resolveDispatchIdOrError({ target, preferredWorkers, knownSecrets, runCli });
  if (!resolved.ok) return resolved;

  const safeLimit = Math.max(5, Math.min(120, Number(limit) || 30));
  const res = await runCli([
    'orchestration',
    'worker-read',
    '--dispatch',
    resolved.dispatchId,
    '--limit',
    String(safeLimit),
    '--json',
  ]);
  if (!res.ok) {
    return {
      ok: false,
      dispatchId: resolved.dispatchId,
      markdown: `⚠️ 读取子 Worker \`${resolved.dispatchId}\` 输出失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const root = unwrapPayload(parseLooseJson(res.stdout)) || {};
  const source = String(root.source || (root.transcript ? 'transcript' : 'terminal'));
  let bodyText = '';
  let statusNote = '';

  if (source === 'transcript' && Array.isArray(root.transcript?.messages)) {
    bodyText = formatTranscriptMessages(root.transcript.messages, knownSecrets);
  } else if (Array.isArray(root.terminal?.tail)) {
    statusNote = root.terminal.status ? ` · 终端 \`${root.terminal.status}\`` : '';
    bodyText = scrubSecrets(root.terminal.tail.join('\n'), knownSecrets);
  } else if (Array.isArray(root.transcript?.messages)) {
    bodyText = formatTranscriptMessages(root.transcript.messages, knownSecrets);
  }

  const cleaned = bodyText.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '').trim();
  const taskSuffix = resolved.workerRow?.taskId ? `（task \`${resolved.workerRow.taskId}\`）` : '';

  if (!cleaned) {
    return {
      ok: true,
      dispatchId: resolved.dispatchId,
      source,
      output: '',
      markdown: `### 📄 子 Worker 输出 · \`${resolved.dispatchId}\`${taskSuffix}\n- 当前暂无可读取的输出内容（来源：\`${source}\`${statusNote}）。`,
    };
  }

  const totalCodePoints = Array.from(cleaned).length;
  const clipped = totalCodePoints > maxChars
    ? `…（前文已省略，仅展示末尾 ${maxChars} 字）\n${tailCodePoints(cleaned, maxChars)}`
    : cleaned;
  const fenceSafe = clipped.replace(/```/g, '`\u200b``');

  return {
    ok: true,
    dispatchId: resolved.dispatchId,
    source,
    output: cleaned,
    markdown: [
      `### 📄 子 Worker 最新输出 · \`${resolved.dispatchId}\`${taskSuffix}（\`${source}\`${statusNote}）`,
      '```text',
      fenceSafe,
      '```',
    ].join('\n'),
  };
}

export async function stopOrcaWorker({
  target,
  preferredWorkers = null,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const resolved = await resolveDispatchIdOrError({ target, preferredWorkers, knownSecrets, runCli });
  if (!resolved.ok) return resolved;

  const res = await runCli(['orchestration', 'worker-stop', '--dispatch', resolved.dispatchId, '--json']);
  const root = unwrapPayload(parseLooseJson(res.stdout));
  const hasStructuredState = Boolean(root && typeof root === 'object' && typeof root.state === 'string');

  if (!res.ok && !hasStructuredState) {
    return {
      ok: false,
      dispatchId: resolved.dispatchId,
      markdown: `❌ 停止子 Worker \`${resolved.dispatchId}\` 失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const payload = (root && typeof root === 'object') ? root : {};
  const state = String(payload.state || (res.ok ? 'stopped' : 'stop_unknown'));
  const proc = String(payload.processAction || 'none');
  const warning = payload.warning ? scrubSecrets(String(payload.warning).trim(), knownSecrets) : '';
  const lastError = payload.lastError ? scrubSecrets(String(payload.lastError).trim(), knownSecrets) : '';
  const isOk = Boolean(res.ok && state !== 'stop_unknown');
  const taskNote = resolved.workerRow?.taskId ? `（task \`${resolved.workerRow.taskId}\`）` : '';

  const lead = isOk
    ? `⏹️ 已停止子 Worker **\`${resolved.dispatchId}\`**${taskNote}（状态：\`${state}\` · 进程动作：\`${proc}\`）。`
    : `⚠️ 子 Worker **\`${resolved.dispatchId}\`**${taskNote} 停止结果未决（状态：\`${state}\` · 进程动作：\`${proc}\`）。`;

  const lines = [lead];
  if (lastError) lines.push(`> ❌ 错误详情：${lastError}`);
  if (warning) lines.push(`> ⚠️ 注意：${warning}`);

  return {
    ok: isOk,
    dispatchId: resolved.dispatchId,
    state,
    processAction: proc,
    warning,
    lastError,
    markdown: lines.join('\n'),
  };
}

export async function releaseOrcaWorker({
  target,
  preferredWorkers = null,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const resolved = await resolveDispatchIdOrError({ target, preferredWorkers, knownSecrets, runCli });
  if (!resolved.ok) return resolved;

  const res = await runCli(['orchestration', 'worker-release', '--dispatch', resolved.dispatchId, '--json']);
  const root = unwrapPayload(parseLooseJson(res.stdout));
  const hasStructuredState = Boolean(root && typeof root === 'object' && typeof root.state === 'string');

  if (!res.ok && !hasStructuredState) {
    return {
      ok: false,
      dispatchId: resolved.dispatchId,
      markdown: `❌ 回收子 Worker \`${resolved.dispatchId}\` 终端失败：${summarizeCliFailure(res, knownSecrets)}`,
    };
  }

  const payload = (root && typeof root === 'object') ? root : {};
  const state = String(payload.state || (res.ok ? 'released' : 'release_unknown'));
  const proc = String(payload.processAction || 'none');
  const reason = payload.reason ? String(payload.reason).trim() : '';
  const archive = payload.archive && typeof payload.archive === 'object'
    ? `${payload.archive.source || 'none'} [${payload.archive.status || 'unknown'}]`
    : '';
  const recovery = payload.recovery ? scrubSecrets(String(payload.recovery).trim(), knownSecrets) : '';
  const lastError = payload.lastError ? scrubSecrets(String(payload.lastError).trim(), knownSecrets) : '';
  const isOk = Boolean(res.ok && state !== 'release_unknown');
  const taskNote = resolved.workerRow?.taskId ? `（task \`${resolved.workerRow.taskId}\`）` : '';

  const icon = isOk ? '♻️' : '⚠️';
  const lines = [
    `${icon} 子 Worker **\`${resolved.dispatchId}\`**${taskNote} 终端回收结果：\`${state}\`（进程动作：\`${proc}\`${reason ? ` · 原因：\`${reason}\`` : ''}${archive ? ` · 归档：\`${archive}\`` : ''}）。`,
  ];
  if (lastError) lines.push(`> ❌ 错误详情：${lastError}`);
  if (recovery) lines.push(`> 💡 恢复建议：${recovery}`);

  return {
    ok: isOk,
    dispatchId: resolved.dispatchId,
    state,
    processAction: proc,
    archive,
    recovery,
    lastError,
    markdown: lines.join('\n'),
  };
}

export function buildWorkersControlCard({
  workers = [],
  selectedDispatchId = '',
  taskId = '',
} = {}) {
  const list = Array.isArray(workers) ? workers.slice(0, 10) : [];
  if (list.length === 0) return null;
  const safeTaskId = String(taskId || newFrameReqId('wrk_ui')).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 96);

  const options = list.map((w) => {
    const dot = w.terminalState === 'active'
      ? '🟢'
      : (w.terminalState === 'reclaimable' ? '♻️' : (w.terminalState === 'released' ? '✅' : '🔹'));
    const labelTarget = w.taskId ? `${w.taskId} (${w.shortId})` : w.dispatchId;
    return {
      id: sliceCodePoints(w.dispatchId, 96),
      text: sliceCodePoints(`#${w.index} ${dot} ${labelTarget}`, 32),
    };
  });

  const activeCandidate = list.find((w) => w.terminalState === 'active');
  const defaultSelected = options.some((o) => o.id === selectedDispatchId)
    ? selectedDispatchId
    : (activeCandidate ? sliceCodePoints(activeCandidate.dispatchId, 96) : options[0].id);
  const activeCount = workers.filter((w) => w.terminalState === 'active').length;
  const descRaw = workers.length > 10
    ? `共 ${workers.length} 个（活跃 ${activeCount}，下拉示前 10 项）`
    : `共 ${workers.length} 个派发实例（活跃终端 ${activeCount} 个）`;

  return {
    card_type: 'button_interaction',
    source: { desc: 'WeCom Bot · 子 Worker 管控' },
    main_title: {
      title: '👷 Orca 子 Worker 快捷控制台',
      desc: sliceCodePoints(descRaw, 42),
    },
    button_selection: {
      question_key: ORCHESTRATION_CARD_KEYS.WORKER_QUESTION_KEY,
      title: '目标 Worker',
      option_list: options,
      selected_id: defaultSelected,
    },
    task_id: safeTaskId,
    button_list: [
      { text: '📄 读取输出', style: 1, key: ORCHESTRATION_CARD_KEYS.WORKER_READ },
      { text: '🔍 状态详情', style: 2, key: ORCHESTRATION_CARD_KEYS.WORKER_SHOW },
      { text: '⏹️ 停止运行', style: 2, key: ORCHESTRATION_CARD_KEYS.WORKER_STOP },
      { text: '♻️ 回收终端', style: 2, key: ORCHESTRATION_CARD_KEYS.WORKER_RELEASE },
    ],
  };
}

export function buildWorkersHelpMarkdown() {
  return [
    '### 👷 `/workers` 子 Worker 编排管控用法（仅本人单聊）',
    '- `/workers`（或 `/workers active`、`/workers reclaimable`）：查看子 Worker 列表、终端资源计数与快捷控制卡片',
    '- `/workers show <序号或dispatchId>`：查看 Worker 阶段与三态人工交互等待探测（`agentWait`）',
    '- `/workers read <序号或dispatchId> [行数]`：读取子 Worker 最新对话转录或终端输出尾部（已自动脱敏）',
    '- `/workers stop <序号或dispatchId>`：安全中止指定子 Worker（不删工作区与其他终端）',
    '- `/workers release <序号或dispatchId>`：回收已完结子 Worker 占用的受管终端并保留输出归档',
  ].join('\n');
}
