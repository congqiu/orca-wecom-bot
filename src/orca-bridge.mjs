// 本机 Orca CLI 原生直连引擎：
//   - 跨平台（macOS / Linux AppImage & deb/rpm / Windows）定位当前 Orca 实例自带 CLI，剥离 AppImage 挂载根与 ELECTRON_RUN_AS_NODE 污染
//   - Bot 列表探测与当前聚焦工作区识别（配合 workspace.readContext 实现「点进哪个 Bot 就只配哪个 Bot」）
//   - 持久多轮会话（自动绑定 Home Chat + 多用户独立会话标签页 + 关闭自愈）与单次无状态会话（复用单槽位原地 /clear）
//   - 生成期间增量流式读取 + 子 Worker 异步完成后唤醒的第二段/第三段回复自动追踪（SHA-256 脱敏摘要水位）
//   - /ps 实时查询本机 Worktree 运行状态 & 可选主动推送 MCP（wecom_notify）一键挂载

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

import { digest24, scrubSecrets } from './sanitize.mjs';

export const NOTIFY_MCP_NAME = 'wecom-notify';

export function isAppImageRootPath(dirPath) {
  const norm = String(dirPath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^\/tmp\/\.mount_[^/]+(?:\/usr\/bin)?$/.test(norm);
}

export function isAppImageMainBinary(filePath) {
  const norm = String(filePath ?? '').trim().replace(/\\/g, '/');
  return /^\/tmp\/\.mount_[^/]+\/(?:orca-ide|orca|Orca)$/.test(norm);
}

export function buildCleanChildEnv(
  baseEnv = process.env,
  { platform = process.platform, runAsNode = false } = {},
) {
  const home = baseEnv.HOME || baseEnv.USERPROFILE || os.homedir() || '';
  const sep = platform === 'win32' ? ';' : ':';
  const extraPaths = [
    home ? path.join(home, '.local', 'bin') : '',
    home ? path.join(home, '.orca', 'bin') : '',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/opt/Orca/resources/bin',
    '/opt/orca-ide/resources/bin',
    '/opt/orca/resources/bin',
    '/Applications/Orca.app/Contents/Resources/bin',
  ].filter(Boolean);

  const existing = String(baseEnv.PATH ?? baseEnv.Path ?? '')
    .split(sep)
    .map((p) => p.trim())
    .filter((p) => Boolean(p) && !isAppImageRootPath(p));

  for (const dir of extraPaths) {
    if (!existing.includes(dir)) existing.push(dir);
  }

  const env = { ...baseEnv, PATH: existing.join(sep) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.NODE_REPL_EXTERNAL_MODULE;
  if (runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

export function candidateResourcesDirs({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  resourcesPath = process.resourcesPath || '',
  cwd = process.cwd(),
} = {}) {
  const out = [];
  const pushDir = (d) => {
    const s = String(d ?? '').trim();
    if (s && !out.includes(s)) out.push(s);
  };

  if (resourcesPath) pushDir(resourcesPath);
  if (env.APPDIR) pushDir(path.join(env.APPDIR, 'resources'));

  const cwdMount = /^(\/tmp\/\.mount_[^/]+)(?:\/|$)/.exec(String(cwd ?? '').replace(/\\/g, '/'));
  if (cwdMount) pushDir(path.join(cwdMount[1], 'resources'));

  const binPath = String(execPath ?? '').trim();
  if (binPath) {
    const execMount = /^(\/tmp\/\.mount_[^/]+)(?:\/|$)/.exec(binPath.replace(/\\/g, '/'));
    if (execMount) pushDir(path.join(execMount[1], 'resources'));

    if (platform === 'darwin') {
      const norm = binPath.replace(/\\/g, '/');
      let pos = norm.indexOf('.app/Contents/');
      while (pos >= 0) {
        const bundleRoot = norm.slice(0, pos + '.app'.length);
        pushDir(path.join(bundleRoot, 'Contents', 'Resources'));
        pos = norm.indexOf('.app/Contents/', pos + 1);
      }
    } else {
      const dir = path.dirname(binPath);
      pushDir(path.join(dir, 'resources'));
      pushDir(path.join(path.dirname(dir), 'resources'));
    }
  }
  return out;
}

export function locateOrcaCli({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  resourcesPath = process.resourcesPath || '',
  cwd = process.cwd(),
  existsSync = fs.existsSync,
} = {}) {
  const exists = (p) => {
    try { return Boolean(p && existsSync(p)); } catch { return false; }
  };

  const manualBin = String(env.ORCA_CLI_BIN || '').trim();
  if (manualBin && !isAppImageMainBinary(manualBin)) {
    return { command: manualBin, prefixArgs: [], runAsNode: false };
  }

  const binName = platform === 'linux'
    ? 'orca-ide'
    : (platform === 'win32' ? 'orca.exe' : 'orca');

  for (const resDir of candidateResourcesDirs({ platform, env, execPath, resourcesPath, cwd })) {
    const launcher = path.join(resDir, 'bin', binName);
    if (exists(launcher)) {
      return { command: launcher, prefixArgs: [], runAsNode: false };
    }
    const cliEntry = path.join(resDir, 'app.asar.unpacked', 'out', 'cli', 'index.js');
    if (execPath && exists(cliEntry) && exists(execPath)) {
      return { command: execPath, prefixArgs: [cliEntry], runAsNode: true };
    }
  }

  const home = env.HOME || env.USERPROFILE || os.homedir() || '';

  if (platform === 'linux') {
    const paths = [
      home ? path.join(home, '.local', 'bin', 'orca-ide') : '',
      '/usr/local/bin/orca-ide',
      '/usr/bin/orca-ide',
      '/opt/Orca/resources/bin/orca-ide',
      '/opt/orca-ide/resources/bin/orca-ide',
      '/opt/orca/resources/bin/orca-ide',
    ].filter(Boolean);
    for (const p of paths) {
      if (!isAppImageMainBinary(p) && exists(p)) {
        return { command: p, prefixArgs: [], runAsNode: false };
      }
    }
    return { command: 'orca-ide', prefixArgs: [], runAsNode: false };
  }

  if (platform === 'darwin') {
    const paths = [
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      home ? path.join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca') : '',
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca',
      home ? path.join(home, '.local', 'bin', 'orca') : '',
      home ? path.join(home, '.orca', 'bin', 'orca') : '',
    ].filter(Boolean);
    for (const p of paths) {
      if (exists(p)) return { command: p, prefixArgs: [], runAsNode: false };
    }
    return { command: 'orca', prefixArgs: [], runAsNode: false };
  }

  if (platform === 'win32') {
    const localApp = env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
    const candidate = localApp ? path.join(localApp, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe') : '';
    if (candidate && exists(candidate)) {
      return { command: candidate, prefixArgs: [], runAsNode: false };
    }
  }

  return { command: 'orca', prefixArgs: [], runAsNode: false };
}

export function locateNodeRuntime({
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
} = {}) {
  const exists = (p) => {
    try { return Boolean(p && existsSync(p)); } catch { return false; }
  };
  const exe = platform === 'win32' ? 'node.exe' : 'node';
  const sep = platform === 'win32' ? ';' : ':';
  const pathDirs = String(env.PATH ?? env.Path ?? '')
    .split(sep)
    .map((d) => d.trim())
    .filter((d) => Boolean(d) && !isAppImageRootPath(d));

  for (const d of pathDirs) {
    if (exists(path.join(d, exe))) return 'node';
  }

  const home = env.HOME || env.USERPROFILE || os.homedir() || '';
  const wellKnown = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
    home ? path.join(home, '.volta', 'bin', exe) : '',
    home ? path.join(home, '.local', 'share', 'mise', 'shims', exe) : '',
    home ? path.join(home, '.asdf', 'shims', exe) : '',
    home ? path.join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin', exe) : '',
    home ? path.join(home, '.fnm', 'aliases', 'default', 'bin', exe) : '',
  ].filter(Boolean);

  for (const p of wellKnown) {
    if (exists(p)) return p;
  }

  if (home && platform !== 'win32') {
    const nvmRoot = env.NVM_DIR || path.join(home, '.nvm');
    const verRoot = path.join(nvmRoot, 'versions', 'node');
    try {
      const vers = readdirSync(verRoot)
        .filter((v) => /^v\d+\./.test(v))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const v of vers) {
        const candidate = path.join(verRoot, v, 'bin', 'node');
        if (exists(candidate)) return candidate;
      }
    } catch { /* no nvm */ }
  }

  return 'node';
}

export function createOrcaCliExecutor({ timeoutMs = 25_000, env = process.env } = {}) {
  return (args, opts = {}) => new Promise((resolve) => {
    const spec = locateOrcaCli({ env });
    const childEnv = buildCleanChildEnv(env, { runAsNode: spec.runAsNode });
    const home = env.HOME || env.USERPROFILE || os.homedir() || '';
    let cwd = os.tmpdir();
    try { if (home && fs.existsSync(home)) cwd = home; } catch { /* use tmpdir */ }

    const budget = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : timeoutMs;
    execFile(spec.command, [...spec.prefixArgs, ...args], {
      timeout: budget,
      maxBuffer: 2 * 1024 * 1024,
      env: childEnv,
      cwd,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      const out = String(stdout ?? '');
      const errOut = String(stderr ?? '');
      if (!err) {
        resolve({ ok: true, code: 0, stdout: out, stderr: errOut, error: '' });
        return;
      }
      resolve({
        ok: false,
        code: typeof err.code === 'number' ? err.code : (err.code || 1),
        stdout: out,
        stderr: errOut,
        error: String(err.message || err),
        notFound: err.code === 'ENOENT',
      });
    });
  });
}

// ===========================================================================
// JSON 解析与辅助函数
// ===========================================================================

export function parseLooseJson(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* try finding json root */ }
  const idx = s.search(/[\[{]/);
  if (idx > 0) {
    try { return JSON.parse(s.slice(idx)); } catch { /* ignore */ }
  }
  return null;
}

function unwrapPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  if (parsed.result && typeof parsed.result === 'object') return parsed.result;
  if (parsed.data && typeof parsed.data === 'object') return parsed.data;
  return parsed;
}

function summarizeCliFailure(res, secrets = []) {
  const joined = [res?.stderr, res?.stdout, res?.error]
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .join(' | ');
  return scrubSecrets(joined.slice(0, 320) || `退出码 ${res?.code ?? 1}`, secrets);
}

export function formatSessionSelector(idOrSelector) {
  const s = String(idOrSelector ?? '').trim();
  if (!s) return '';
  return s.startsWith('orca_session_id:') ? s : `orca_session_id:${s}`;
}

export function bareSessionId(idOrSelector) {
  const s = String(idOrSelector ?? '').trim();
  return s.startsWith('orca_session_id:') ? s.slice('orca_session_id:'.length) : s;
}

function pathTail(rawPath) {
  const clean = String(rawPath ?? '')
    .trim()
    .replace(/^(?:path|folder|id|name):/i, '')
    .replace(/[\\/]+$/, '');
  if (!clean) return '';
  const segs = clean.split(/[\\/]/).filter(Boolean);
  return segs.length ? segs[segs.length - 1] : '';
}

function normalizeWorktreeSelector(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^(?:id|path|folder|branch|name):/.test(s)) return s;
  if (s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s)) return `path:${s}`;
  return s;
}

// ===========================================================================
// Bot 探测、聚焦工作区匹配与可选主动通知 MCP 挂载
// ===========================================================================

export function parseBotsArray(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const key of ['bots', 'items', 'rows', 'list']) {
    if (Array.isArray(root[key])) return root[key];
  }
  return [];
}

export async function listOrcaBots({ runCli = createOrcaCliExecutor() } = {}) {
  const res = await runCli(['bot', 'list', '--json'], { timeoutMs: 6000 });
  if (!res.ok) return { ok: false, bots: [] };
  const rawList = parseBotsArray(parseLooseJson(res.stdout));
  const bots = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? item.displayName ?? item.handle ?? '').trim();
    if (!name) continue;
    const dir = String(
      item.path ?? item.folder ?? item.folderPath ?? item.directory ?? item.cwd ?? item.worktreePath ?? item.folderSelector ?? item.workspaceSelector ?? '',
    ).trim();
    bots.push({
      id: String(item.id ?? item.botId ?? '').trim(),
      name,
      displayName: String(item.displayName ?? name).trim(),
      handle: String(item.handle ?? '').trim(),
      workspaceId: String(item.workspaceId ?? item.folderId ?? '').trim(),
      path: dir,
      folderBase: pathTail(dir),
    });
  }
  return { ok: true, bots };
}

/**
 * 将 Orca `workspace.readContext` 返回的工作区信息匹配为当前聚焦对象：
 *   - `{ kind: 'bot', botName, workspaceName, branch }`
 *   - `{ kind: 'project', botName: '', workspaceName, branch }`
 *   - `{ kind: 'unknown', botName: '', workspaceName, branch }`
 */
export function resolveFocusedTarget(workspaceCtx, knownBots = [], configuredBotNames = []) {
  if (!workspaceCtx || typeof workspaceCtx !== 'object') {
    return { kind: 'unknown', botName: '', workspaceName: '', branch: '' };
  }
  const workspaceName = String(workspaceCtx.displayName ?? '').trim();
  const branch = String(workspaceCtx.branch ?? '').trim();
  if (!workspaceName) {
    return { kind: 'unknown', botName: '', workspaceName: '', branch };
  }

  const lower = workspaceName.toLowerCase();
  const bots = Array.isArray(knownBots) ? knownBots : [];
  for (const bot of bots) {
    if (!bot || typeof bot !== 'object') continue;
    const aliases = [bot.name, bot.displayName, bot.handle, bot.folderBase, bot.id, bot.workspaceId]
      .map((v) => String(v ?? '').trim())
      .filter(Boolean);
    if (aliases.some((a) => a.toLowerCase() === lower)) {
      return {
        kind: 'bot',
        botName: String(bot.name || bot.displayName || workspaceName).trim(),
        workspaceName,
        branch,
      };
    }
  }

  if (!branch && Array.isArray(configuredBotNames)) {
    const matchedCfg = configuredBotNames
      .map((x) => String(x ?? '').trim())
      .find((n) => n && n.toLowerCase() === lower);
    if (matchedCfg) {
      return { kind: 'bot', botName: matchedCfg, workspaceName, branch };
    }
  }

  if (branch || bots.length > 0) {
    return { kind: 'project', botName: '', workspaceName, branch };
  }
  return { kind: 'unknown', botName: '', workspaceName, branch };
}

export async function checkOrcaBotHealth({ botName, runCli = createOrcaCliExecutor() } = {}) {
  const target = String(botName ?? '').trim();
  if (!target) return { ok: false, error: '未指定 Orca Bot 名称' };

  const chatsRes = await runCli(['bot', 'chats', '--bot', target, '--json']);
  if (chatsRes.notFound) {
    return { ok: false, error: '未找到本机 orca / orca-ide CLI，请确认 Orca 正在运行' };
  }
  if (chatsRes.ok) {
    const { chats } = parseBotChats(parseLooseJson(chatsRes.stdout));
    return {
      ok: true,
      botName: target,
      chatCount: chats.length,
      message: `本机 CLI 直连正常：Orca Bot「${target}」就绪（现有会话 ${chats.length} 个）`,
    };
  }

  const list = await listOrcaBots({ runCli });
  if (list.ok) {
    const hit = list.bots.find((b) => b.name.toLowerCase() === target.toLowerCase());
    if (hit) {
      return {
        ok: true,
        botName: hit.name,
        chatCount: 0,
        message: `本机 CLI 直连正常：已识别 Orca Bot「${hit.name}」`,
      };
    }
    const sample = list.bots.map((b) => b.name).slice(0, 6);
    return {
      ok: false,
      error: `本机 Orca 中未找到 Bot「${target}」${sample.length ? `（可用：${sample.join('、')}）` : ''}`,
    };
  }
  return { ok: false, error: `Orca CLI 检测失败：${summarizeCliFailure(chatsRes)}` };
}

export function buildMcpShellCommand(scriptPath, { nodeBin = 'node' } = {}) {
  const quote = (v) => {
    const s = String(v ?? '').trim();
    return /\s/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
  };
  return `${quote(nodeBin || 'node')} ${quote(scriptPath)}`;
}

export function parsePluginKeyFromList(parsed, { pluginId = 'wecom-bot', pluginRoot = '' } = {}) {
  const root = unwrapPayload(parsed);
  let rows = [];
  if (Array.isArray(root)) rows = root;
  else if (root && typeof root === 'object') {
    for (const k of ['plugins', 'items', 'rows', 'list', 'installed']) {
      if (Array.isArray(root[k])) { rows = root[k]; break; }
    }
  }
  const normRoot = String(pluginRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
  let fallbackKey = '';
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.pluginKey ?? item.key ?? item.qualifiedId ?? item.id ?? '').trim();
    const bareId = String(item.manifestId ?? item.id ?? '').trim();
    const matchesId = bareId === pluginId || key === pluginId || key.endsWith(`.${pluginId}`);
    if (!matchesId) continue;
    const candKey = key.includes('.') ? key : `local.${pluginId}`;
    const itemPath = String(item.path ?? item.rootPath ?? item.pluginRoot ?? item.dir ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (normRoot && itemPath && itemPath === normRoot) return candKey;
    if (!fallbackKey || item.enabled !== false) fallbackKey = candKey;
  }
  return fallbackKey || `local.${pluginId}`;
}

export async function openPluginPanel({
  pluginKey = '',
  pluginId = 'wecom-bot',
  panelId = 'main',
  pluginRoot = '',
  runCli = createOrcaCliExecutor(),
} = {}) {
  let key = String(pluginKey || '').trim();
  if (!key || !key.includes('.')) {
    const listRes = await runCli(['plugin', 'list', '--json'], { timeoutMs: 5000 });
    if (listRes.ok) {
      key = parsePluginKeyFromList(parseLooseJson(listRes.stdout), { pluginId, pluginRoot });
    } else {
      key = `local.${pluginId}`;
    }
  }
  let openRes = await runCli(['plugin', 'open', key, '--panel', panelId, '--json'], { timeoutMs: 6000 });
  if (!openRes.ok && /unknown option.*--json|unexpected argument.*--json/i.test(`${openRes.stderr}\n${openRes.stdout}`)) {
    openRes = await runCli(['plugin', 'open', key, '--panel', panelId], { timeoutMs: 6000 });
  }
  if (openRes.ok) return { ok: true, pluginKey: key };
  return { ok: false, pluginKey: key, error: summarizeCliFailure(openRes) };
}

export async function mountNotifyMcp({
  botName,
  mcpScriptPath,
  nodeBin,
  runCli = createOrcaCliExecutor(),
} = {}) {
  const bot = String(botName ?? '').trim();
  const script = String(mcpScriptPath ?? '').trim();
  if (!bot) return { ok: false, error: '缺少目标 Orca Bot 名称。' };
  if (!script) return { ok: false, error: '主动通知 MCP 脚本路径未就绪。' };

  const nodeExe = nodeBin || locateNodeRuntime();
  const cmdStr = buildMcpShellCommand(script, { nodeBin: nodeExe });

  const addRes = await runCli(['bot', 'tools', 'add', cmdStr, '--name', NOTIFY_MCP_NAME, '--bot', bot]);
  if (addRes.notFound) {
    return { ok: false, error: '未找到本机 orca / orca-ide CLI。' };
  }
  if (addRes.ok) {
    return { ok: true, botName: bot, action: 'added' };
  }

  const combined = `${addRes.stdout}\n${addRes.stderr}\n${addRes.error}`;
  if (/already exists|duplicate|conflict|已存在/i.test(combined)) {
    let rmRes = await runCli(['bot', 'tools', 'remove', NOTIFY_MCP_NAME, '--bot', bot]);
    if (!rmRes.ok) {
      rmRes = await runCli(['bot', 'tools', 'rm', NOTIFY_MCP_NAME, '--bot', bot]);
    }
    if (rmRes.ok) {
      const reAdd = await runCli(['bot', 'tools', 'add', cmdStr, '--name', NOTIFY_MCP_NAME, '--bot', bot]);
      if (!reAdd.ok) {
        return { ok: false, error: `更新主动通知 MCP 失败：${summarizeCliFailure(reAdd)}` };
      }
      return { ok: true, botName: bot, action: 'updated' };
    }
    return { ok: true, botName: bot, action: 'already_exists' };
  }

  return { ok: false, error: `挂载主动通知 MCP 失败：${summarizeCliFailure(addRes)}` };
}

// ===========================================================================
// /ps 本机 Worktree 运行状态查询
// ===========================================================================

export async function inspectWorktreesMarkdown({
  limit = 12,
  queueOverview = null,
  knownSecrets = [],
  runCli = createOrcaCliExecutor(),
} = {}) {
  const cap = Math.max(1, Math.min(30, Number(limit) || 12));
  let res = await runCli(['worktree', 'ps', '--limit', String(cap), '--json']);
  if (!res.ok && /unknown option.*--limit|unexpected argument.*--limit/i.test(`${res.stderr}\n${res.stdout}`)) {
    res = await runCli(['worktree', 'ps', '--json']);
  }

  const lines = ['### 📊 Orca 运行状态'];
  if (queueOverview && typeof queueOverview === 'object') {
    lines.push(`- **企业微信队列**：执行中 **${Number(queueOverview.running || 0)}** · 排队 **${Number(queueOverview.pending || 0)}**`);
  }

  if (res.notFound) {
    lines.push('- ⚠️ 未找到本机 `orca` / `orca-ide` CLI。');
    return { ok: false, count: 0, markdown: lines.join('\n') };
  }
  if (!res.ok) {
    const err = summarizeCliFailure(res, knownSecrets);
    lines.push(`- ⚠️ 读取 Worktree 状态失败：${err}`);
    return { ok: false, count: 0, markdown: lines.join('\n') };
  }

  const root = unwrapPayload(parseLooseJson(res.stdout));
  const list = Array.isArray(root)
    ? root
    : (Array.isArray(root?.worktrees) ? root.worktrees : (Array.isArray(root?.items) ? root.items : []));
  const totalCount = Number.isFinite(Number(root?.totalCount)) ? Number(root.totalCount) : list.length;

  if (list.length === 0) {
    lines.push('- **活跃工作区**：当前没有打开的 Worktree。');
    return { ok: true, count: 0, markdown: lines.join('\n') };
  }

  const liveCount = list.filter((w) => Number(w?.liveTerminalCount || 0) > 0 || Boolean(w?.hasAttachedPty)).length;
  const unreadCount = list.filter((w) => Boolean(w?.unread)).length;
  lines.push(`- **工作区概览**：共 **${totalCount}** 个（活跃 **${liveCount}** · 未读 **${unreadCount}**）`, '');

  for (let i = 0; i < list.length; i++) {
    const w = list[i] || {};
    const terms = Number(w.liveTerminalCount || 0);
    const active = terms > 0 || Boolean(w.hasAttachedPty);
    const dot = active ? '🟢' : '⚪';
    const repo = scrubSecrets(String(w.repo || w.projectName || w.displayName || 'workspace').trim(), knownSecrets);
    const br = scrubSecrets(String(w.branch || w.name || '—').trim(), knownSecrets);
    const tags = [`终端 ${terms}`];
    if (w.hasAttachedPty) tags.push('PTY 活跃');
    if (w.unread) tags.push('🔴未读');
    lines.push(`${i + 1}. ${dot} **${repo}** · \`${br}\`（${tags.join(' · ')}）`);

    const preview = String(w.preview || w.comment || '').replace(/\s+/g, ' ').trim();
    if (preview) {
      const safePreview = scrubSecrets(preview.slice(0, 120), knownSecrets);
      lines.push(`   > ${safePreview}${preview.length > 120 ? '…' : ''}`);
    }
  }

  if (Boolean(root?.truncated) || totalCount > list.length) {
    lines.push(`\n*（仅展示前 ${list.length}/${totalCount} 个工作区）*`);
  }

  return { ok: true, count: totalCount, markdown: lines.join('\n') };
}

// ===========================================================================
// 会话分配、执行与子 Worker 异步回报追踪
// ===========================================================================

export function parseBotChats(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return { chats: root, homeChatId: '', worktreeSelector: '' };
  if (!root || typeof root !== 'object') return { chats: [], homeChatId: '', worktreeSelector: '' };

  let chats = [];
  for (const k of ['chats', 'items', 'sessions', 'rows']) {
    if (Array.isArray(root[k])) { chats = root[k]; break; }
  }
  const homeChatId = String(
    root.homeChatId ?? root.homeSessionId ?? root.home_chat_id ?? root.bot?.homeChatId ?? '',
  ).trim();
  const rawFolder = String(
    root.workspaceSelector ?? root.folderSelector ?? root.workspaceId ?? root.folderId ?? root.worktree ?? root.bot?.workspaceId ?? root.bot?.path ?? '',
  ).trim();
  return {
    chats,
    homeChatId,
    worktreeSelector: normalizeWorktreeSelector(rawFolder),
  };
}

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
  const chatTarget = String(caller.chatTarget ?? '').trim();
  const senderId = String(caller.senderId ?? '').trim();
  const senderName = String(caller.senderName ?? '').trim();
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
const SPOOFED_ENVELOPE_HINT_RE = /\[\s*消息来源\s*[:：]/;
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

function hasUnwatermarkedHumanTurn(beforeEntries = [], knownWatermarks = null) {
  if (!Array.isArray(knownWatermarks) || knownWatermarks.length === 0) return false;
  if (!Array.isArray(beforeEntries) || beforeEntries.length === 0) return false;

  const known = new Set(knownWatermarks);
  let anchorIdx = -1;
  for (let i = beforeEntries.length - 1; i >= 0; i--) {
    const m = beforeEntries[i];
    if (!m || m.role !== 'assistant') continue;
    if (known.has(hashEntryWithId(m)) || known.has(hashEntryBody(m.text))) {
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
 *   2. 防提示词伪造：若消息体或引用文本含有疑似 `[消息来源:` 伪造标记，强制置顶注入真实信封；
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

/**
 * 只读定位目标 Bot 的主聊天（Home Chat）会话 ID，不新建任何标签页（供「同步桌面主聊天到企微」初始化基线使用）。
 */
export async function resolveBotHomeSession({
  botName,
  occupiedIds = [],
  runCli = createOrcaCliExecutor(),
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
  runCli = createOrcaCliExecutor(),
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

function flattenContentBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const pieces = [];
    for (const blk of content) {
      if (typeof blk === 'string') {
        pieces.push(blk);
      } else if (blk && typeof blk === 'object') {
        const kind = String(blk.type ?? blk.kind ?? 'text').toLowerCase();
        if (kind === 'thinking' || kind === 'reasoning' || kind === 'tool_use' || kind === 'tool_result' || kind === 'tool_call') {
          continue;
        }
        const txt = blk.text ?? blk.content ?? blk.markdown ?? '';
        if (typeof txt === 'string' && txt.trim()) pieces.push(txt.trim());
      }
    }
    return pieces.join('\n').trim();
  }
  if (content && typeof content === 'object') {
    return String(content.text ?? content.content ?? content.markdown ?? '').trim();
  }
  return '';
}

export function parseTranscriptEntries(parsed, fallbackText = '') {
  const root = unwrapPayload(parsed);
  let rows = [];
  if (Array.isArray(root)) {
    rows = root;
  } else if (root && typeof root === 'object') {
    for (const k of ['messages', 'turns', 'transcript', 'items', 'entries', 'history']) {
      if (Array.isArray(root[k])) { rows = root[k]; break; }
    }
    if (rows.length === 0 && typeof (root.reply ?? root.output ?? root.text) === 'string') {
      const one = String(root.reply ?? root.output ?? root.text).trim();
      return one ? [{ id: 'single', role: 'assistant', text: one }] : [];
    }
  }

  const entries = [];
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (!m || typeof m !== 'object') continue;
    if (typeof m.user === 'string' || typeof m.assistant === 'string') {
      if (m.user?.trim()) entries.push({ id: `${m.id || i}:u`, role: 'user', text: m.user.trim() });
      if (m.assistant?.trim()) entries.push({ id: `${m.id || i}:a`, role: 'assistant', text: m.assistant.trim() });
      continue;
    }
    const rawRole = String(m.role ?? m.author ?? m.sender ?? m.type ?? '').toLowerCase();
    let role = '';
    if (rawRole === 'user' || rawRole === 'human' || rawRole === 'owner') role = 'user';
    else if (rawRole === 'assistant' || rawRole === 'agent' || rawRole === 'bot' || rawRole === 'model') role = 'assistant';
    if (!role) continue;
    const text = flattenContentBlocks(m.content ?? m.text ?? m.body ?? m.message);
    if (!text) continue;
    entries.push({
      id: String(m.id ?? m.messageId ?? m.turnId ?? '').trim(),
      role,
      text,
    });
  }

  if (entries.length === 0 && !parsed && fallbackText) {
    const raw = String(fallbackText).trim();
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

/**
 * 在大模型尚未产出最终回复正文前，从会话最新轮次的原始消息块中提取工具调用步数与思考状态，
 * 用于在长耗时编码/检索任务中实时刷新企业微信流式气泡，避免界面长时间静止。
 */
export function inspectLiveTurnProgress(
  parsed,
  { beforeCount = 0, userPrompt = '', elapsedSec = 0, knownSecrets = [] } = {},
) {
  const root = unwrapPayload(parsed);
  let rows = [];
  if (Array.isArray(root)) {
    rows = root;
  } else if (root && typeof root === 'object') {
    for (const k of ['messages', 'turns', 'transcript', 'items', 'entries', 'history']) {
      if (Array.isArray(root[k])) { rows = root[k]; break; }
    }
  }

  const snippet = String(userPrompt ?? '').trim().slice(0, 48);
  const floor = Math.max(0, Number(beforeCount || 0) - 2);
  let userIdx = -1;
  for (let i = rows.length - 1; i >= floor; i--) {
    const m = rows[i];
    if (!m || typeof m !== 'object') continue;
    const rawRole = String(m.role ?? m.author ?? m.sender ?? m.type ?? '').toLowerCase();
    const isUser = rawRole === 'user' || rawRole === 'human' || rawRole === 'owner' || typeof m.user === 'string';
    if (!isUser) continue;
    const txt = typeof m.user === 'string'
      ? m.user
      : flattenContentBlocks(m.content ?? m.text ?? m.body ?? m.message);
    if (!snippet || txt.includes(snippet)) {
      userIdx = i;
      break;
    }
  }

  const tailRows = userIdx >= 0 ? rows.slice(userIdx + 1) : rows.slice(Math.max(0, Number(beforeCount || 0)));
  let toolCount = 0;
  let toolResultOnlyCount = 0;
  let latestTool = '';
  let hasThinking = false;

  const recordTool = (nameCandidate) => {
    toolCount += 1;
    const cleaned = cleanToolDisplayName(nameCandidate, knownSecrets);
    if (cleaned) latestTool = cleaned;
  };

  for (const row of tailRows) {
    if (!row || typeof row !== 'object') continue;
    const roleOrType = String(row.role ?? row.type ?? row.kind ?? '').toLowerCase();
    if (roleOrType === 'thinking' || roleOrType === 'reasoning' || row.thinking || row.reasoning) {
      hasThinking = true;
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
      if (cleaned) latestTool = cleaned;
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
          hasThinking = true;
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

  const effectiveTools = toolCount > 0 ? toolCount : toolResultOnlyCount;
  const sec = Math.max(0, Math.round(Number(elapsedSec) || 0));
  let statusText = '';
  if (effectiveTools > 0) {
    statusText = `⏳ 正在处理中…（已执行 ${effectiveTools} 步工具调用${latestTool ? ` · 当前 \`${latestTool}\`` : ''}${sec >= 4 ? ` · ${sec}s` : ''}）`;
  } else if (hasThinking) {
    statusText = `⏳ 正在思考分析中…${sec >= 4 ? `（${sec}s）` : ''}`;
  } else if (sec >= 10) {
    statusText = `⏳ 正在处理中…（已耗时 ${sec}s，发送 \`/stop\` 可随时中止）`;
  }

  return {
    toolCount: effectiveTools,
    latestTool,
    hasThinking,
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

function hashEntryWithId(m) {
  return digest24(`entry|${m?.id || ''}|${String(m?.text ?? '').trim()}`);
}

function hashEntryBody(text) {
  return digest24(`body|${String(text ?? '').trim()}`);
}

export function computeAssistantWatermarks(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const tail = entries
    .filter((m) => m && m.role === 'assistant' && String(m.text ?? '').trim())
    .slice(-12);
  const out = [];
  for (const m of tail) {
    const d1 = hashEntryWithId(m);
    const d2 = hashEntryBody(m.text);
    if (!out.includes(d1)) out.push(d1);
    if (!out.includes(d2)) out.push(d2);
  }
  return out;
}

function quickSig(m) {
  return m ? `${m.id || ''}|${m.role}|${m.text.slice(0, 96)}|${m.text.length}` : '';
}

export function pickTurnAssistantText(afterEntries, { beforeEntries = [], userPrompt = '' } = {}) {
  if (!Array.isArray(afterEntries) || afterEntries.length === 0) return '';
  const beforeCount = Array.isArray(beforeEntries) ? beforeEntries.length : 0;
  const lastBeforeSig = beforeCount > 0 ? quickSig(beforeEntries[beforeCount - 1]) : '';
  const snippet = String(userPrompt ?? '').trim().slice(0, 48);

  let userIdx = -1;
  const floor = Math.max(0, beforeCount - 2);
  for (let i = afterEntries.length - 1; i >= floor; i--) {
    if (afterEntries[i].role === 'user' && (!snippet || afterEntries[i].text.includes(snippet))) {
      userIdx = i;
      break;
    }
  }
  if (userIdx < 0) {
    for (let i = afterEntries.length - 1; i >= 0; i--) {
      if (afterEntries[i].role === 'user' && (!snippet || afterEntries[i].text.includes(snippet))) {
        userIdx = i;
        break;
      }
    }
  }
  if (userIdx >= 0) {
    return afterEntries
      .slice(userIdx + 1)
      .filter((m) => m.role === 'assistant' && m.text.trim())
      .map((m) => m.text.trim())
      .join('\n\n');
  }

  if (lastBeforeSig) {
    for (let i = afterEntries.length - 1; i >= 0; i--) {
      if (quickSig(afterEntries[i]) === lastBeforeSig) {
        return afterEntries
          .slice(i + 1)
          .filter((m) => m.role === 'assistant' && m.text.trim())
          .map((m) => m.text.trim())
          .join('\n\n');
      }
    }
  }

  if (beforeCount === 0) {
    return afterEntries
      .filter((m) => m.role === 'assistant' && m.text.trim())
      .map((m) => m.text.trim())
      .join('\n\n');
  }

  const last = afterEntries[afterEntries.length - 1];
  return (last?.role === 'assistant' && quickSig(last) !== lastBeforeSig) ? last.text.trim() : '';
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
  runCli = createOrcaCliExecutor(),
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

  let beforeEntries = [];
  const preRead = await runCli(['agent', 'read', selector, '--limit', '20', '--json']);
  if (preRead.ok) {
    beforeEntries = parseTranscriptEntries(parseLooseJson(preRead.stdout));
  }

  // 单次无状态执行：在同一专用槽位原地发 /clear 清空历史，避免侧边栏不断堆积临时标签页
  if (stateless && beforeEntries.length > 0) {
    const clrRes = await sendPromptToSession(runCli, selector, '/clear');
    if (clrRes.ok) {
      const clrId = parseSendReceiptId(parseLooseJson(clrRes.stdout), clrRes.stdout);
      if (clrId) {
        await runCli(['agent', 'wait', clrId, '--timeout', '15', '--json'], { timeoutMs: 20_000 }).catch(() => {});
      }
      const postClr = await runCli(['agent', 'read', selector, '--limit', '20', '--json']);
      beforeEntries = postClr.ok ? parseTranscriptEntries(parseLooseJson(postClr.stdout)) : [];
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

  let sendRes = await sendPromptToSession(runCli, selector, composedPrompt);
  if (!sendRes.ok && isClosedSessionError(sendRes)) {
    const bareId = bareSessionId(selector);
    if (bareId && botName) {
      const reopen = await runCli(['bot', 'chats', 'open', bareId, '--bot', String(botName).trim(), '--json']);
      if (reopen.ok) {
        sendRes = await sendPromptToSession(runCli, selector, composedPrompt);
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
        const freshPre = await runCli(['agent', 'read', selector, '--limit', '20', '--json']);
        beforeEntries = freshPre.ok ? parseTranscriptEntries(parseLooseJson(freshPre.stdout)) : [];
        composedPrompt = composePromptForSession(beforeEntries, null);
        sendRes = await sendPromptToSession(runCli, selector, composedPrompt);
      }
    }
  }

  if (!sendRes.ok) {
    return {
      ok: false,
      sessionId: selector,
      error: `向 Orca 会话发送消息失败：${summarizeCliFailure(sendRes)}`,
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

  if (signal?.aborted) {
    await steerAbortSession();
    return {
      ok: false,
      aborted: true,
      sessionId: selector,
      requestId,
      error: '已按指令中止任务',
    };
  }

  const pollProgress = async () => {
    if (reading || settled || signal?.aborted || typeof onStreamDelta !== 'function') return;
    reading = true;
    try {
      const r = await runCli(['agent', 'read', selector, '--limit', '25', '--json'], { timeoutMs: 8000 });
      if (!r.ok || settled || signal?.aborted) return;
      const parsedJson = parseLooseJson(r.stdout);
      const entries = parseTranscriptEntries(parsedJson);
      const draft = pickTurnAssistantText(entries, { beforeEntries, userPrompt: rawQuestion });
      if (draft) {
        if (lastSnapshot === '' || (draft !== lastSnapshot && Math.abs(draft.length - lastSnapshot.length) >= 8)) {
          lastSnapshot = draft;
          await Promise.resolve(onStreamDelta(draft)).catch(() => {});
        }
        return;
      }

      const nowMs = now();
      const elapsedSec = Math.max(0, Math.round((nowMs - turnStartedAt) / 1000));
      const prog = inspectLiveTurnProgress(parsedJson, {
        beforeCount: beforeEntries.length,
        userPrompt: rawQuestion,
        elapsedSec,
        knownSecrets,
      });
      if (!prog.statusText) return;
      const sig = `${prog.toolCount}|${prog.latestTool}|${prog.hasThinking ? 1 : 0}`;
      const stepChanged = sig !== '0||0' && sig !== lastStatusSig;
      if (stepChanged || (nowMs - lastStatusPushAt) >= 6000) {
        lastStatusSig = sig;
        lastStatusPushAt = nowMs;
        await Promise.resolve(onStreamDelta(prog.statusText)).catch(() => {});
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
        { timeoutMs: (slice + 15) * 1000 },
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
    await steerAbortSession();
    return {
      ok: false,
      aborted: true,
      sessionId: selector,
      requestId,
      error: '已按指令中止任务',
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

  const finalRead = await runCli(['agent', 'read', selector, '--limit', '40', '--json']);
  let afterEntries = [];
  let reply = '';
  if (finalRead.ok) {
    afterEntries = parseTranscriptEntries(parseLooseJson(finalRead.stdout), finalRead.stdout);
    reply = pickTurnAssistantText(afterEntries, { beforeEntries, userPrompt: rawQuestion });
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
 *     一旦检测到在 Bot 内直接输入了新提问，立即跳过该轮次并通知上层解除本轮监听（`desktop_skipped`），彻底消除 60 分钟窗口内的意外串流。
 *   - `includeDesktopTurns === true`（开启「同步 Bot 内对话到企微」）：常驻同步 Bot 主聊天内新对话（附 `> 💬 **Bot 内提问**` 引用头）与异步子任务结论。
 */
export async function detectAsyncFollowUp({
  sessionId,
  watermarkSigs = [],
  pendingDraft = null,
  minStableMs = 3500,
  includeDesktopTurns = false,
  now = Date.now(),
  runCli = createOrcaCliExecutor(),
} = {}) {
  const selector = formatSessionSelector(sessionId);
  if (!selector) return { status: 'idle' };

  const readRes = await runCli(['agent', 'read', selector, '--limit', '50', '--json'], { timeoutMs: 8000 });
  if (!readRes.ok) {
    return {
      status: 'error',
      closed: isClosedSessionError(readRes),
      error: summarizeCliFailure(readRes),
    };
  }

  const parsed = parseLooseJson(readRes.stdout);
  const entries = parseTranscriptEntries(parsed, readRes.stdout);
  if (entries.length === 0) {
    const hadNonEmptyBaseline = Array.isArray(watermarkSigs)
      && watermarkSigs.length > 0
      && !(watermarkSigs.length === 1 && watermarkSigs[0] === EMPTY_BASELINE_WATERMARK);
    if (includeDesktopTurns && hadNonEmptyBaseline) {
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
  let anchorIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].role !== 'assistant') continue;
    if (known.has(hashEntryWithId(entries[i])) || known.has(hashEntryBody(entries[i].text))) {
      anchorIdx = i;
      break;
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
    if (lastUser < 0) {
      const seeded = computeAssistantWatermarks(entries);
      return {
        status: 'baseline',
        watermarkSigs: seeded.length > 0 ? seeded : [EMPTY_BASELINE_WATERMARK],
      };
    }
    tailStartIdx = lastUser;
  }

  const tail = entries.slice(tailStartIdx);
  if (tail.length === 0) return { status: 'idle' };

  const isFreshAssistant = (m) => (
    m.role === 'assistant'
    && Boolean(m.text.trim())
    && !known.has(hashEntryWithId(m))
    && !known.has(hashEntryBody(m.text))
  );

  const firstHumanInTail = tail.findIndex(
    (m) => m.role === 'user' && !isInternalWakeupText(m.text),
  );

  let effectiveTail = tail;
  let watermarkCutoff = entries.length;
  let disarmWatch = false;

  if (!includeDesktopTurns && firstHumanInTail >= 0) {
    effectiveTail = tail.slice(0, firstHumanInTail);
    const preHumanAssistants = effectiveTail.filter(isFreshAssistant);
    if (preHumanAssistants.length === 0) {
      return { status: 'desktop_skipped' };
    }
    watermarkCutoff = tailStartIdx + firstHumanInTail;
    disarmWatch = true;
  }

  const freshAssistants = effectiveTail.filter(isFreshAssistant);
  if (freshAssistants.length === 0) return { status: 'idle' };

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
    for (const m of effectiveTail) {
      if (m.role === 'user') {
        if (!isInternalWakeupText(m.text)) {
          flushSegment();
          currentPromptQuote = formatDesktopPromptQuote(m.text);
        }
        continue;
      }
      if (isFreshAssistant(m)) {
        currentReplies.push(m.text.trim());
      }
    }
    flushSegment();
    draftText = renderedBlocks.join('\n\n');
  } else {
    draftText = freshAssistants.map((m) => m.text.trim()).join('\n\n');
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
