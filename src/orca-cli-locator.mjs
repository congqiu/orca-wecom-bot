// 本机 Orca CLI 跨平台寻址、子进程环境清洗、带缓存执行器与聚焦工作区 / MCP / Worktree 巡检模块：
//   - 跨平台（macOS / Linux AppImage & deb/rpm / Windows）定位当前 Orca 实例自带 CLI，剥离 AppImage 挂载根与 ELECTRON_RUN_AS_NODE 污染
//   - 闭包内缓存 CLI 寻址与干净环境变量，遇 ENOENT 自动失效重探测
//   - Bot 列表探测、聚焦工作区识别、/ps Worktree 状态查询与 wecom_notify MCP 一键挂载

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

import { scrubSecrets } from './sanitize.mjs';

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

let cachedDefaultNodeRuntime = '';

export function locateNodeRuntime(opts) {
  const isDefaultCall = opts === undefined;
  if (isDefaultCall && cachedDefaultNodeRuntime) {
    if (cachedDefaultNodeRuntime === 'node') return cachedDefaultNodeRuntime;
    try {
      if (fs.existsSync(cachedDefaultNodeRuntime)) return cachedDefaultNodeRuntime;
    } catch { /* re-probe */ }
    cachedDefaultNodeRuntime = '';
  }

  const {
    platform = process.platform,
    env = process.env,
    existsSync = fs.existsSync,
    readdirSync = fs.readdirSync,
  } = opts || {};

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
    if (exists(path.join(d, exe))) {
      if (isDefaultCall) cachedDefaultNodeRuntime = 'node';
      return 'node';
    }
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
    if (exists(p)) {
      if (isDefaultCall) cachedDefaultNodeRuntime = p;
      return p;
    }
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
        if (exists(candidate)) {
          if (isDefaultCall) cachedDefaultNodeRuntime = candidate;
          return candidate;
        }
      }
    } catch { /* no nvm */ }
  }

  return 'node';
}

export function createOrcaCliExecutor({
  timeoutMs = 25_000,
  env = process.env,
  locateFn = locateOrcaCli,
  execFileFn = execFile,
} = {}) {
  let cachedCtx = null;
  const resolveExecContext = () => {
    if (cachedCtx) return cachedCtx;
    const spec = locateFn({ env });
    const childEnv = buildCleanChildEnv(env, { runAsNode: spec.runAsNode });
    const home = env.HOME || env.USERPROFILE || os.homedir() || '';
    let cwd = os.tmpdir();
    try { if (home && fs.existsSync(home)) cwd = home; } catch { /* use tmpdir */ }
    cachedCtx = { spec, childEnv, cwd };
    return cachedCtx;
  };

  return (args, opts = {}) => new Promise((resolve) => {
    if (opts?.signal?.aborted) {
      resolve({
        ok: false,
        aborted: true,
        code: 'ABORT_ERR',
        stdout: '',
        stderr: '',
        error: 'CLI 执行已按信号中止',
        notFound: false,
      });
      return;
    }
    const { spec, childEnv, cwd } = resolveExecContext();
    const budget = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : timeoutMs;
    execFileFn(spec.command, [...spec.prefixArgs, ...args], {
      timeout: budget,
      maxBuffer: 2 * 1024 * 1024,
      env: childEnv,
      cwd,
      windowsHide: true,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    }, (err, stdout, stderr) => {
      const out = String(stdout ?? '');
      const errOut = String(stderr ?? '');
      if (!err) {
        resolve({ ok: true, code: 0, stdout: out, stderr: errOut, error: '' });
        return;
      }
      if (err.code === 'ENOENT') {
        cachedCtx = null;
      }
      const isAborted = Boolean(
        err.code === 'ABORT_ERR'
        || err.name === 'AbortError'
        || opts?.signal?.aborted,
      );
      resolve({
        ok: false,
        ...(isAborted ? { aborted: true } : {}),
        code: typeof err.code === 'number' ? err.code : (err.code || 1),
        stdout: out,
        stderr: errOut,
        error: String(err.message || err),
        notFound: err.code === 'ENOENT',
      });
    });
  });
}

export const defaultOrcaCliExecutor = createOrcaCliExecutor();

// ===========================================================================
// JSON 解析与选择器辅助函数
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

export function unwrapPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  if (parsed.result && typeof parsed.result === 'object') return parsed.result;
  if (parsed.data && typeof parsed.data === 'object') return parsed.data;
  return parsed;
}

export function summarizeCliFailure(res, secrets = []) {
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

export function normalizeWorktreeSelector(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^(?:id|path|folder|branch|name):/.test(s)) return s;
  if (s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s)) return `path:${s}`;
  return s;
}

export function stripSelectorPrefix(raw) {
  return String(raw ?? '').trim().replace(/^(?:path|folder):/i, '').trim();
}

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

// ===========================================================================
// Bot 探测、聚焦工作区匹配、面板唤起、MCP 挂载与 /ps 巡检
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

export async function listOrcaBots({ runCli = defaultOrcaCliExecutor } = {}) {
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
      path: stripSelectorPrefix(dir),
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

export async function checkOrcaBotHealth({ botName, runCli = defaultOrcaCliExecutor } = {}) {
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

export function quoteShellArg(raw, { platform = process.platform } = {}) {
  const s = String(raw ?? '').replace(/[\r\n\0]/g, '').trim();
  if (!s) return platform === 'win32' ? '""' : "''";
  if (platform === 'win32') {
    if (/^[A-Za-z0-9_./\\:@=-]+$/.test(s)) return s;
    return `"${s.replace(/%/g, '%%').replace(/"/g, '\\"')}"`;
  }
  if (/^[A-Za-z0-9_./:@=-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function buildMcpShellCommand(scriptPath, {
  nodeBin = 'node',
  botName = '',
  platform = process.platform,
} = {}) {
  const parts = [
    quoteShellArg(nodeBin || 'node', { platform }),
    quoteShellArg(scriptPath, { platform }),
  ];
  const cleanBot = String(botName ?? '').replace(/[\r\n\0]/g, '').trim();
  if (cleanBot) {
    parts.push('--bot', quoteShellArg(cleanBot, { platform }));
  }
  return parts.join(' ');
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
  runCli = defaultOrcaCliExecutor,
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
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const bot = String(botName ?? '').trim();
  const script = String(mcpScriptPath ?? '').trim();
  if (!bot) return { ok: false, error: '缺少目标 Orca Bot 名称。' };
  if (!script) return { ok: false, error: '主动通知 MCP 脚本路径未就绪。' };

  const nodeExe = nodeBin || locateNodeRuntime();
  const cmdStr = buildMcpShellCommand(script, { nodeBin: nodeExe, botName: bot });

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

export async function inspectWorktreesMarkdown({
  limit = 12,
  queueOverview = null,
  knownSecrets = [],
  runCli = defaultOrcaCliExecutor,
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
