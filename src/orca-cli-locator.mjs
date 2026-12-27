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
export const LOCAL_ENVIRONMENT = '';

/**
 * 归一化 Orca 远端环境选择器（`--environment <selector>` / `--on <selector>`）：
 *   - 非字符串输入、空字符串、`local` / `localhost` / `this machine`、`ssh:*`（本机 runtime 管理的 SSH 目标）均归一化为本机 `''`；
 *   - 自动剥离 `--environment`、`--on` 与 `workspace.list` 的 `runtime:` 前缀；
 *   - 剔除控制字符并拒绝以 `-` 开头的值以防止 CLI 参数注入。
 */
export function normalizeEnvironmentSelector(raw) {
  if (typeof raw !== 'string') return LOCAL_ENVIRONMENT;
  let s = raw.replace(/[\r\n\0]/g, '').trim();
  if (!s) return LOCAL_ENVIRONMENT;
  s = s.replace(/^--(?:environment|on)(?:=|\s+)/i, '').trim();
  if (!s) return LOCAL_ENVIRONMENT;
  if (/^ssh:/i.test(s)) return LOCAL_ENVIRONMENT;
  s = s.replace(/^runtime:/i, '').trim();
  if (!s) return LOCAL_ENVIRONMENT;
  if (/^(?:local|localhost|this\s+machine)$/i.test(s)) return LOCAL_ENVIRONMENT;
  if (s.startsWith('-')) return LOCAL_ENVIRONMENT;
  return s.slice(0, 120);
}

export function isRemoteEnvironment(raw) {
  return Boolean(normalizeEnvironmentSelector(raw));
}

export function sameEnvironment(a, b, knownEnvironments = []) {
  const na = normalizeEnvironmentSelector(a);
  const nb = normalizeEnvironmentSelector(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  const la = na.toLowerCase();
  const lb = nb.toLowerCase();
  if (la === lb) return true;
  if (Array.isArray(knownEnvironments)) {
    for (const env of knownEnvironments) {
      if (!env || typeof env !== 'object') continue;
      const aliases = Array.isArray(env.aliases)
        ? env.aliases
        : [env.id, env.selector, env.name, env.displayName]
          .map((x) => normalizeEnvironmentSelector(x).toLowerCase())
          .filter(Boolean);
      if (aliases.includes(la) && aliases.includes(lb)) return true;
    }
  }
  return false;
}

export function resolveCanonicalEnvironment(rawEnv, knownEnvironments = [], fallbackName = '') {
  const norm = normalizeEnvironmentSelector(rawEnv);
  if (!norm) return { selector: LOCAL_ENVIRONMENT, name: '' };
  const lower = norm.toLowerCase();
  if (Array.isArray(knownEnvironments)) {
    for (const env of knownEnvironments) {
      if (!env || typeof env !== 'object') continue;
      const aliases = Array.isArray(env.aliases)
        ? env.aliases
        : [env.id, env.selector, env.name, env.displayName]
          .map((x) => normalizeEnvironmentSelector(x).toLowerCase())
          .filter(Boolean);
      if (aliases.includes(lower)) {
        const selector = normalizeEnvironmentSelector(env.selector || env.id || env.name) || norm;
        const name = String(env.name || env.displayName || env.id || selector).trim();
        return { selector, name };
      }
    }
  }
  const cleanFallback = String(fallbackName ?? '').replace(/[\r\n\0]/g, '').trim();
  return { selector: norm, name: cleanFallback || norm };
}

export function formatBotDisplayLabel(botName, environment = '', environmentName = '') {
  const cleanBot = String(botName ?? '').trim();
  const env = normalizeEnvironmentSelector(environment);
  if (!env) return cleanBot;
  const label = String(environmentName ?? '').replace(/[\r\n\0]/g, '').trim() || env;
  return cleanBot ? `${cleanBot} @ ${label}` : label;
}

/**
 * 为远端 Orca 环境包装 CLI 执行器，在每条支持远端路由的命令末尾自动附加 `--environment <selector>`。
 * 当 `environment` 为本机（`''` / `'local'`）时原样透传 `runCli`，零额外开销且与既有行为完全一致。
 */
export function scopeCliExecutor(runCli = defaultOrcaCliExecutor, environment = '') {
  const base = typeof runCli === 'function' ? runCli : defaultOrcaCliExecutor;
  const env = normalizeEnvironmentSelector(environment);
  if (!env) return base;
  return (args, opts = {}) => {
    const list = Array.isArray(args) ? args : [];
    if (list.includes('--environment')) {
      return base(list, opts);
    }
    return base([...list, '--environment', env], opts);
  };
}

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

export function isTerminalSessionSelector(idOrSelector) {
  const s = String(idOrSelector ?? '').trim();
  return /^(?:terminal:)?term_[A-Za-z0-9_-]+$/i.test(s);
}

export function formatSessionSelector(idOrSelector) {
  const s = String(idOrSelector ?? '').trim();
  if (!s) return '';
  if (isTerminalSessionSelector(s)) {
    return s.replace(/^terminal:/i, '');
  }
  return s.startsWith('orca_session_id:') ? s : `orca_session_id:${s}`;
}

export function bareSessionId(idOrSelector) {
  const s = String(idOrSelector ?? '').trim();
  if (!s) return '';
  if (s.startsWith('orca_session_id:')) return s.slice('orca_session_id:'.length);
  if (/^terminal:/i.test(s)) return s.slice('terminal:'.length);
  return s;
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

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeWorktreeSelector(raw, { preferFolder = false } = {}) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (/^(?:identity|worktree|id|path|folder|branch|name|issue):/.test(s)) return s;
  if (s.includes('::')) return `id:${s}`;
  if (s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s)) return `path:${s}`;
  if (preferFolder && UUID_LIKE_RE.test(s)) return `folder:${s}`;
  return s;
}

export function stripSelectorPrefix(raw) {
  return String(raw ?? '').trim().replace(/^(?:path|folder):/i, '').trim();
}

function bareWorkspaceAnchorId(raw) {
  return String(raw ?? '').trim().replace(/^(?:id:)?(?:folder|worktree):/i, '').trim();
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
// 远端环境发现、Bot 探测、聚焦工作区匹配、面板唤起、MCP 挂载与 /ps 巡检
// ===========================================================================

export function parseEnvironmentsArray(parsed) {
  const root = unwrapPayload(parsed);
  let rows = [];
  if (Array.isArray(root)) {
    rows = root;
  } else if (root && typeof root === 'object') {
    for (const key of ['environments', 'items', 'rows', 'list', 'servers', 'runtimes']) {
      if (Array.isArray(root[key])) {
        rows = root[key];
        break;
      }
    }
  }
  const out = [];
  const seen = new Set();
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    if (item.isLocal === true || item.local === true || item.self === true) continue;
    const kindText = String(item.kind ?? item.type ?? '').trim().toLowerCase();
    if (kindText === 'local' || kindText === 'ssh') continue;

    const explicitCandidates = [
      item.selector,
      item.on,
      item.id,
      item.environmentId,
      item.runtimeId,
      item.environment,
    ].filter((v) => typeof v === 'string' && v.trim());
    const rawId = explicitCandidates.length > 0
      ? (explicitCandidates.map((v) => normalizeEnvironmentSelector(v)).find(Boolean) || '')
      : '';
    if (explicitCandidates.length > 0 && !rawId) continue;

    const rawName = String(
      item.name ?? item.displayName ?? item.label ?? item.hostname ?? item.host ?? rawId ?? '',
    ).replace(/[\r\n\0]/g, '').trim();
    const selector = rawId || normalizeEnvironmentSelector(rawName);
    if (!selector) continue;
    const dedupeKey = selector.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const aliases = [...new Set([
      rawId,
      normalizeEnvironmentSelector(rawName),
      normalizeEnvironmentSelector(item.displayName),
      normalizeEnvironmentSelector(item.label),
      normalizeEnvironmentSelector(item.hostname),
      normalizeEnvironmentSelector(item.selector),
    ].filter(Boolean).map((x) => x.toLowerCase()))];
    const statusText = String(item.status ?? item.state ?? '').trim().toLowerCase();
    const online = item.online !== false
      && item.connected !== false
      && !/^(?:offline|disconnected|error|stopped|unreachable)$/.test(statusText);
    out.push({
      id: rawId || selector,
      name: rawName || selector,
      selector,
      aliases,
      online,
      platform: String(item.platform ?? '').trim(),
    });
  }
  return out;
}

export async function listOrcaEnvironments({
  runCli = defaultOrcaCliExecutor,
  timeoutMs = 5000,
} = {}) {
  const res = await runCli(['environment', 'list', '--json'], { timeoutMs });
  if (!res.ok) return { ok: false, environments: [] };
  return {
    ok: true,
    environments: parseEnvironmentsArray(parseLooseJson(res.stdout)),
  };
}

export function parseBotsArray(parsed) {
  const root = unwrapPayload(parsed);
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const key of ['bots', 'items', 'rows', 'list']) {
    if (Array.isArray(root[key])) return root[key];
  }
  return [];
}

function extractRowEnvironmentMeta(item) {
  if (!item || typeof item !== 'object') return { rawEnv: '', envNameHint: '', hasExplicitServer: false };
  if (item.server && typeof item.server === 'object') {
    const srv = item.server;
    const explicitSelectors = [srv.on, srv.id, srv.selector]
      .filter((v) => typeof v === 'string' && v.trim());
    let rawEnv = '';
    if (explicitSelectors.length > 0) {
      // 显式给出了 on/id/selector（例如 'local'）：严格以选择器归一化结果为准，不回退到展示名 srv.name
      rawEnv = explicitSelectors.map((v) => normalizeEnvironmentSelector(v)).find(Boolean) || '';
    } else {
      rawEnv = [srv.name, srv.displayName]
        .map((v) => normalizeEnvironmentSelector(v))
        .find(Boolean) || '';
    }
    const envNameHint = rawEnv
      ? ([srv.name, srv.displayName, srv.label, rawEnv]
        .find((v) => typeof v === 'string' && v.trim()) || '')
      : '';
    return {
      rawEnv,
      envNameHint: String(envNameHint).replace(/[\r\n\0]/g, '').trim(),
      hasExplicitServer: Boolean(rawEnv),
    };
  }
  let rawEnv = '';
  for (const cand of [item.environment, item.environmentId, item.server, item.runtimeId, item.hostId]) {
    const norm = normalizeEnvironmentSelector(cand);
    if (norm) {
      rawEnv = norm;
      break;
    }
  }
  const envNameHint = [item.environmentName, item.serverName, item.hostName]
    .find((v) => typeof v === 'string' && v.trim()) || '';
  return {
    rawEnv,
    envNameHint: String(envNameHint).replace(/[\r\n\0]/g, '').trim(),
    hasExplicitServer: Boolean(rawEnv),
  };
}

function normalizeBotRow(item, { defaultEnvironment = '', defaultEnvironmentName = '', knownEnvironments = [] } = {}) {
  if (!item || typeof item !== 'object') return null;
  const name = String(item.name ?? item.displayName ?? item.handle ?? '').trim();
  if (!name) return null;
  const dir = String(
    item.path ?? item.folder ?? item.folderPath ?? item.directory ?? item.cwd ?? item.worktreePath ?? item.folderSelector ?? item.workspaceSelector ?? '',
  ).trim();
  const { rawEnv, envNameHint, hasExplicitServer } = extractRowEnvironmentMeta(item);
  const normDefault = normalizeEnvironmentSelector(defaultEnvironment);
  const rowEnv = rawEnv || normDefault;
  const rowEnvNameHint = envNameHint || String(defaultEnvironmentName ?? '').replace(/[\r\n\0]/g, '').trim();
  const canon = resolveCanonicalEnvironment(rowEnv, knownEnvironments, rowEnvNameHint);
  return {
    id: String(item.id ?? item.botId ?? '').trim(),
    name,
    displayName: String(item.displayName ?? name).trim(),
    handle: String(item.handle ?? '').trim(),
    agent: String(item.agent ?? item.agentId ?? item.agentType ?? '').trim(),
    workspaceId: String(item.workspaceId ?? item.folderId ?? '').trim(),
    path: stripSelectorPrefix(dir),
    folderBase: pathTail(dir),
    environment: canon.selector,
    environmentName: canon.name,
    _hasExplicitServer: hasExplicitServer,
  };
}

/**
 * 解析 `orca bot list --json` 响应中混排在 `bots` 数组里的配对远端服务器 Bot 条目
 * （真实 Orca 输出形如 `{ id, name, ..., server: { name, on } }`）。
 */
export function parseInlineRemoteBots(parsed, knownEnvironments = []) {
  const rawList = parseBotsArray(parsed);
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const meta = extractRowEnvironmentMeta(item);
    if (!meta.rawEnv) continue;
    const bot = normalizeBotRow(item, { knownEnvironments });
    if (bot && bot.environment) {
      const { _hasExplicitServer: _unused, ...clean } = bot;
      out.push(clean);
    }
  }
  return out;
}

export async function listOrcaBots({
  environment = '',
  environmentName = '',
  knownEnvironments = [],
  timeoutMs = 6000,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const env = normalizeEnvironmentSelector(environment);
  const cli = scopeCliExecutor(runCli, env);
  const res = await cli(['bot', 'list', '--json'], { timeoutMs });
  if (!res.ok) return { ok: false, bots: [], inlineRemoteBots: [] };
  const parsed = parseLooseJson(res.stdout);
  const rawList = parseBotsArray(parsed);
  const bots = [];
  const inlineRemoteBots = [];
  for (const item of rawList) {
    const bot = normalizeBotRow(item, {
      defaultEnvironment: env,
      defaultEnvironmentName: environmentName,
      knownEnvironments,
    });
    if (!bot) continue;
    const { _hasExplicitServer: hasExplicitServer, ...clean } = bot;
    if (!env) {
      // 本地调用：只将本机 Bot 放进 bots，混排的远端 server 条目分离至 inlineRemoteBots
      if (clean.environment) {
        inlineRemoteBots.push(clean);
      } else {
        bots.push(clean);
      }
    } else if (!hasExplicitServer || sameEnvironment(clean.environment, env, knownEnvironments)) {
      // 远端 --environment 调用：排除该远端回传的再下一跳其他服务器条目，仅保留该环境自身 Bot
      bots.push(clean);
    }
  }
  return { ok: true, bots, inlineRemoteBots };
}

/**
 * 汇总发现本机及全部已配对远端 Orca 环境上的 Bot 列表：
 *   - 始终查询本机 `orca bot list --json`；
 *   - 当 `includeRemote !== false` 时，通过 `orca environment list --json` 枚举已保存的配对远端环境并并发拉取各环境的 Bot；
 *   - 显式记录 `loadedEnvironments` 与 `failedEnvironments`，避免远端机器临时离线时误判已绑定 Bot 丢失；
 *   - 远端直连探测失败时以失败为准，绝不用可能过期的本机内联花名册清除 `failedEnvironments`。
 */
export async function listAllOrcaBots({
  environments = null,
  includeRemote = true,
  concurrency = 4,
  perEnvTimeoutMs = 5000,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const [localRes, envRes] = await Promise.all([
    listOrcaBots({ runCli }),
    includeRemote
      ? (Array.isArray(environments)
        ? Promise.resolve({ ok: true, environments: parseEnvironmentsArray(environments) })
        : listOrcaEnvironments({ runCli, timeoutMs: Math.min(5000, perEnvTimeoutMs) }))
      : Promise.resolve({ ok: true, environments: [] }),
  ]);

  const savedEnvs = Array.isArray(envRes.environments) ? [...envRes.environments] : [];
  const loadedEnvironments = [];
  const failedEnvironments = [];
  const merged = [];
  const seenKeys = new Set();

  const botDedupeKey = (b) => {
    const envKey = normalizeEnvironmentSelector(b.environment).toLowerCase();
    const idKey = b.id
      ? `id:${b.id}`
      : (b.workspaceId ? `ws:${b.workspaceId}` : `name:${String(b.name || '').toLowerCase()}`);
    return `${envKey}\u0000${idKey}`;
  };

  const pushUniqueBot = (bot) => {
    if (!bot || !bot.name) return;
    const canon = resolveCanonicalEnvironment(bot.environment, savedEnvs, bot.environmentName);
    const normalized = {
      ...bot,
      environment: canon.selector,
      environmentName: canon.name,
    };
    const key = botDedupeKey(normalized);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    merged.push(normalized);
  };

  if (localRes.ok) {
    loadedEnvironments.push(LOCAL_ENVIRONMENT);
    for (const bot of localRes.bots) {
      pushUniqueBot(bot);
    }
  } else {
    failedEnvironments.push(LOCAL_ENVIRONMENT);
  }

  // 若本机 bot list 内联带出了 environment list 尚未包含的远端环境，补进待直连探测清单
  const inlineRemoteBots = Array.isArray(localRes.inlineRemoteBots) ? localRes.inlineRemoteBots : [];
  for (const ib of inlineRemoteBots) {
    if (ib.environment && !savedEnvs.some((e) => sameEnvironment(e.selector, ib.environment, savedEnvs))) {
      savedEnvs.push({
        id: ib.environment,
        name: ib.environmentName || ib.environment,
        selector: ib.environment,
        aliases: [ib.environment.toLowerCase(), ...(ib.environmentName ? [normalizeEnvironmentSelector(ib.environmentName).toLowerCase()].filter(Boolean) : [])],
        online: true,
        platform: '',
      });
    }
  }

  const reachableMap = new Map();
  if (includeRemote && savedEnvs.length > 0) {
    const probeEnvs = [];
    for (const env of savedEnvs) {
      if (!env?.selector) continue;
      if (env.online === false) {
        reachableMap.set(env.selector, false);
        failedEnvironments.push(env.selector);
      } else {
        probeEnvs.push(env);
      }
    }
    let cursor = 0;
    const workerCount = Math.min(Math.max(1, Number(concurrency) || 4), probeEnvs.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < probeEnvs.length) {
        const env = probeEnvs[cursor++];
        const r = await listOrcaBots({
          environment: env.selector,
          environmentName: env.name,
          knownEnvironments: savedEnvs,
          timeoutMs: perEnvTimeoutMs,
          runCli,
        });
        if (r.ok) {
          reachableMap.set(env.selector, true);
          loadedEnvironments.push(env.selector);
          for (const bot of r.bots) pushUniqueBot(bot);
        } else {
          reachableMap.set(env.selector, false);
          failedEnvironments.push(env.selector);
        }
      }
    });
    await Promise.all(workers);
  }

  const enrichedEnvs = savedEnvs.map((e) => ({
    ...e,
    reachable: reachableMap.has(e.selector) ? reachableMap.get(e.selector) : Boolean(e.online),
  }));

  return {
    ok: localRes.ok || merged.length > 0,
    localOk: localRes.ok,
    bots: merged,
    environments: enrichedEnvs,
    loadedEnvironments,
    failedEnvironments,
  };
}

/**
 * 将 Orca `workspace.readContext`（可选叠加 `workspace.list` 补齐的 `hostId` / `path`）返回的工作区信息匹配为当前聚焦对象：
 *   - `{ kind: 'bot', botName, workspaceName, branch, [environment, environmentName] }`
 *   - `{ kind: 'project', botName: '', workspaceName, branch }`
 *   - `{ kind: 'unknown', botName: '', workspaceName, branch }`
 */
export function resolveFocusedTarget(
  workspaceCtx,
  knownBots = [],
  configuredBotNames = [],
  knownEnvironments = [],
) {
  if (!workspaceCtx || typeof workspaceCtx !== 'object') {
    return { kind: 'unknown', botName: '', workspaceName: '', branch: '' };
  }
  const workspaceName = String(workspaceCtx.displayName ?? '').trim();
  const branch = String(workspaceCtx.branch ?? '').trim();
  const workspaceId = bareWorkspaceAnchorId(workspaceCtx.workspaceId);
  const workspacePath = stripSelectorPrefix(workspaceCtx.path ?? '').replace(/[\\/]+$/, '');
  if (!workspaceName && !workspaceId) {
    return { kind: 'unknown', botName: '', workspaceName: '', branch };
  }

  const hasExplicitHost = workspaceCtx.environment !== undefined
    || (workspaceCtx.hostId !== undefined && workspaceCtx.hostId !== null && String(workspaceCtx.hostId).trim() !== '');
  const rawHost = workspaceCtx.environment !== undefined ? workspaceCtx.environment : workspaceCtx.hostId;
  const wsEnv = hasExplicitHost ? normalizeEnvironmentSelector(rawHost) : '';
  const matchesWsEnv = (botEnv) => (
    !hasExplicitHost || sameEnvironment(botEnv, wsEnv, knownEnvironments)
  );

  const buildBotResult = (botName, rawEnv = '', rawEnvName = '') => {
    const canon = resolveCanonicalEnvironment(rawEnv, knownEnvironments, rawEnvName);
    return {
      kind: 'bot',
      botName: String(botName || workspaceName).trim(),
      ...(canon.selector ? { environment: canon.selector, environmentName: canon.name } : {}),
      workspaceName,
      branch,
    };
  };

  const lower = workspaceName.toLowerCase();
  const bots = Array.isArray(knownBots) ? knownBots : [];

  // 1. 优先按 workspaceId / 路径精确匹配（同名跨机器 Bot 绝不串台）
  if (workspaceId) {
    const wsHit = bots.find(
      (b) => b && typeof b === 'object'
        && matchesWsEnv(b.environment)
        && bareWorkspaceAnchorId(b.workspaceId) === workspaceId,
    );
    if (wsHit) {
      return buildBotResult(wsHit.name || wsHit.displayName, wsHit.environment, wsHit.environmentName);
    }
  }
  if (workspacePath) {
    const pathHit = bots.find(
      (b) => b && typeof b === 'object'
        && matchesWsEnv(b.environment)
        && stripSelectorPrefix(b.path ?? '').replace(/[\\/]+$/, '') === workspacePath,
    );
    if (pathHit) {
      return buildBotResult(pathHit.name || pathHit.displayName, pathHit.environment, pathHit.environmentName);
    }
  }

  // 2. 按名称 / 别名匹配（携带 hostId/environment 时严格限定在同一台机器内）
  if (lower) {
    const aliasHits = [];
    for (const bot of bots) {
      if (!bot || typeof bot !== 'object') continue;
      if (!matchesWsEnv(bot.environment)) continue;
      const aliases = [bot.name, bot.displayName, bot.handle, bot.folderBase, bot.id, bot.workspaceId]
        .map((v) => String(v ?? '').trim())
        .filter(Boolean);
      if (aliases.some((a) => a.toLowerCase() === lower)) {
        aliasHits.push(bot);
      }
    }
    if (aliasHits.length === 1) {
      const hit = aliasHits[0];
      return buildBotResult(hit.name || hit.displayName, hit.environment, hit.environmentName);
    }
    if (aliasHits.length > 1) {
      // 多台机器存在同名 Bot 且缺少明确 hostId（如 workspace.list 不可用或被截断）时 fail-closed，
      // 不静默误判为本机，交由面板 Bot 选择器显式区分本机与远端目标。
      if (!hasExplicitHost) {
        return { kind: 'unknown', botName: '', workspaceName, branch };
      }
      const picked = aliasHits[0];
      return buildBotResult(picked.name || picked.displayName, picked.environment, picked.environmentName);
    }
  }

  if (!branch && Array.isArray(configuredBotNames) && lower) {
    for (const entry of configuredBotNames) {
      if (typeof entry === 'string') {
        const n = entry.trim();
        if (n && n.toLowerCase() === lower && (!hasExplicitHost || !wsEnv)) {
          return buildBotResult(n);
        }
      } else if (entry && typeof entry === 'object') {
        const n = String(entry.botName ?? entry.name ?? '').trim();
        if (n && n.toLowerCase() === lower && matchesWsEnv(entry.environment)) {
          return buildBotResult(n, entry.environment, entry.environmentName);
        }
      }
    }
  }

  if (branch || bots.length > 0) {
    return { kind: 'project', botName: '', workspaceName, branch };
  }
  return { kind: 'unknown', botName: '', workspaceName, branch };
}

export function isUnknownOrcaBotError(raw) {
  const text = typeof raw === 'string'
    ? raw
    : `${raw?.stderr ?? ''}\n${raw?.stdout ?? ''}\n${raw?.error ?? ''}\n${raw?.message ?? ''}`;
  if (!text) return false;
  return /no\s+bot\s+named\b|bot\s+["'「]?[^"'\n」]+["'」]?\s+not\s+found\b|unknown\s+bot\b|未找到\s*(?:Orca\s*)?Bot/i.test(text);
}

/**
 * 在已知 Orca Bot 列表中匹配通道绑定的目标 Bot（支持改名自动跟随与跨机器环境隔离）：
 *   0. 严格按 `config.environment` 限定在同一台机器（本机或指定配对远端环境）内匹配，绝不跨机器串台；
 *      若目标远端环境本次未连通（`failedEnvironments`）或尚未拉取，返回 `indeterminate` 避免误报丢失；
 *   1. 优先按持久化不可变锚点（`orcaBotId` -> `orcaWorkspaceId` -> `orcaBotPath`）精确关联，锚点命中但名称变化时判定为 `renamed`；
 *   2. 其次按 `name` / `displayName` 大小写无关匹配；
 *   3. 对尚无持久化锚点的历史 `v0.1.0` 通道，若名称失配但唯一命中某个 Bot 的底层 `handle` 或目录名 `folderBase`，判定为 `renamed`；
 *   4. 候选列表为空时返回 `indeterminate`（避免 CLI 未就绪时误报丢失）。
 */
export function matchKnownOrcaBot(config, knownBots = [], opts = {}) {
  const targetEnv = normalizeEnvironmentSelector(config?.environment);
  const knownEnvironments = Array.isArray(opts?.knownEnvironments) ? opts.knownEnvironments : [];
  const failedEnvironments = Array.isArray(opts?.failedEnvironments) ? opts.failedEnvironments : [];
  const loadedEnvironments = Array.isArray(opts?.loadedEnvironments) ? opts.loadedEnvironments : null;

  if (failedEnvironments.some((fe) => sameEnvironment(fe, targetEnv, knownEnvironments))) {
    return { kind: 'indeterminate', bot: null, reason: 'environment_unreachable' };
  }

  const allBots = Array.isArray(knownBots)
    ? knownBots.filter((b) => b && typeof b === 'object' && String(b.name ?? '').trim())
    : [];
  const bots = allBots.filter((b) => sameEnvironment(b.environment, targetEnv, knownEnvironments));

  const targetBot = String(config?.botName ?? '').trim();
  const targetLower = targetBot.toLowerCase();
  const anchorId = String(config?.orcaBotId ?? '').trim();
  const anchorWs = bareWorkspaceAnchorId(config?.orcaWorkspaceId);
  const anchorPath = stripSelectorPrefix(config?.orcaBotPath ?? '').replace(/[\\/]+$/, '');
  const hasAnchor = Boolean(anchorId || anchorWs || anchorPath);

  if (bots.length === 0) {
    const envExplicitlyLoaded = Boolean(
      loadedEnvironments
      && loadedEnvironments.some((le) => sameEnvironment(le, targetEnv, knownEnvironments)),
    );
    if (envExplicitlyLoaded && targetLower) {
      return {
        kind: 'missing',
        bot: null,
        reason: hasAnchor ? 'anchored_missing' : 'unanchored_missing',
      };
    }
    return {
      kind: 'indeterminate',
      bot: null,
      reason: targetEnv ? 'environment_not_loaded' : '',
    };
  }

  let anchoredHit = null;
  let anchorAmbiguous = false;
  const pickUniqueAnchor = (predicate) => {
    const hits = bots.filter(predicate);
    if (hits.length > 1) {
      anchorAmbiguous = true;
      return null;
    }
    return hits.length === 1 ? hits[0] : null;
  };

  if (anchorId) {
    anchoredHit = pickUniqueAnchor((b) => String(b.id ?? '').trim() === anchorId);
  }
  if (!anchoredHit && !anchorAmbiguous && anchorWs) {
    anchoredHit = pickUniqueAnchor((b) => bareWorkspaceAnchorId(b.workspaceId) === anchorWs);
  }
  if (!anchoredHit && !anchorAmbiguous && anchorPath) {
    anchoredHit = pickUniqueAnchor(
      (b) => stripSelectorPrefix(b.path ?? '').replace(/[\\/]+$/, '') === anchorPath,
    );
  }
  if (anchorAmbiguous) {
    return {
      kind: 'missing',
      bot: null,
      reason: 'ambiguous_anchor',
    };
  }

  if (anchoredHit) {
    const exactName = String(anchoredHit.name).trim() === targetBot;
    return {
      kind: exactName ? 'exact' : 'renamed',
      bot: anchoredHit,
      reason: 'anchor',
    };
  }

  const hasConflictingAnchor = (b) => {
    if (!hasAnchor || !b || typeof b !== 'object') return false;
    const bId = String(b.id ?? '').trim();
    const bWs = bareWorkspaceAnchorId(b.workspaceId);
    const bPath = stripSelectorPrefix(b.path ?? '').replace(/[\\/]+$/, '');
    return Boolean(
      (anchorId && bId && bId !== anchorId)
      || (anchorWs && bWs && bWs !== anchorWs)
      || (anchorPath && bPath && bPath !== anchorPath),
    );
  };

  if (targetLower) {
    const exactNameHits = bots.filter(
      (b) => String(b.name ?? '').trim().toLowerCase() === targetLower,
    );
    if (exactNameHits.length === 1) {
      const byName = exactNameHits[0];
      if (hasConflictingAnchor(byName)) {
        return {
          kind: 'missing',
          bot: null,
          reason: 'anchor_conflict',
        };
      }
      const exactName = String(byName.name).trim() === targetBot;
      return {
        kind: exactName ? 'exact' : 'renamed',
        bot: byName,
        reason: exactName ? 'name' : 'name_alias',
      };
    }
    if (exactNameHits.length === 0) {
      const displayHits = bots.filter(
        (b) => String(b.displayName ?? '').trim().toLowerCase() === targetLower,
      );
      if (displayHits.length === 1) {
        const byDisplay = displayHits[0];
        if (hasConflictingAnchor(byDisplay)) {
          return {
            kind: 'missing',
            bot: null,
            reason: 'anchor_conflict',
          };
        }
        const exactName = String(byDisplay.name).trim() === targetBot;
        return {
          kind: exactName ? 'exact' : 'renamed',
          bot: byDisplay,
          reason: exactName ? 'name' : 'name_alias',
        };
      }
    }

    if (!hasAnchor) {
      const bySlug = bots.filter(
        (b) => (b.handle && String(b.handle).trim().toLowerCase() === targetLower)
          || (b.folderBase && String(b.folderBase).trim().toLowerCase() === targetLower),
      );
      if (bySlug.length === 1) {
        return {
          kind: 'renamed',
          bot: bySlug[0],
          reason: 'folder_or_handle',
        };
      }
    }
  }

  return {
    kind: 'missing',
    bot: null,
    reason: hasAnchor ? 'anchored_missing' : 'unanchored_missing',
  };
}

export async function collectBotOwnedSessionIds(botName, {
  environment = '',
  timeoutMs = 6000,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const bot = String(botName ?? '').trim();
  if (!bot) return { ok: false, unknownBot: false, sessionIds: new Set() };
  const cli = scopeCliExecutor(runCli, environment);
  const res = await cli(['bot', 'chats', '--bot', bot, '--json'], { timeoutMs });
  if (!res.ok) {
    return { ok: false, unknownBot: isUnknownOrcaBotError(res), sessionIds: new Set() };
  }
  const info = parseBotChats(parseLooseJson(res.stdout));
  const sessionIds = new Set();
  if (info.homeChatId) sessionIds.add(bareSessionId(info.homeChatId));
  for (const row of info.chats) {
    if (!row || typeof row !== 'object') continue;
    const sid = bareSessionId(
      row.orcaSessionId ?? row.sessionId ?? row.session_id ?? row.chatId ?? row.id ?? '',
    );
    if (sid) sessionIds.add(sid);
  }
  return { ok: true, sessionIds };
}

/**
 * 面向历史无锚点通道的会话归属反查（fail-closed + 并发限流 + 总时间预算）：
 *   - 仅当目标环境（本机或指定远端）内全部候选 Bot 在时间预算内探测完毕，且缓存的 `sessionIds` 在唯一一个 Bot 的 `bot chats` 中命中时，才返回该 Bot；
 *   - 0 个、多个 Bot 命中或总预算耗尽未扫完候选集均返回 `null`，绝不盲猜跨 Bot / 跨机器归属。
 */
export async function findOrcaBotByOwnedSessions({
  knownBots = [],
  environment = '',
  knownEnvironments = [],
  sessionIds = [],
  concurrency = 4,
  perBotTimeoutMs = 4000,
  totalBudgetMs = 10_000,
  now = () => Date.now(),
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const targetEnv = normalizeEnvironmentSelector(environment);
  const bots = Array.isArray(knownBots)
    ? knownBots.filter((b) => (
      b && typeof b === 'object'
      && String(b.name ?? '').trim()
      && sameEnvironment(b.environment, targetEnv, knownEnvironments)
    ))
    : [];
  const cleanIds = new Set(
    (Array.isArray(sessionIds) ? sessionIds : [])
      .map(bareSessionId)
      .filter(Boolean),
  );
  if (bots.length === 0 || cleanIds.size === 0) return null;

  const budget = Math.max(500, Number(totalBudgetMs) || 10_000);
  const perTimeout = Math.max(300, Number(perBotTimeoutMs) || 4000);
  const startedAt = now();
  const matched = [];
  let cursor = 0;
  let ambiguous = false;
  let budgetExceeded = false;
  let probeFailed = false;
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 4), bots.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (!ambiguous && !budgetExceeded && !probeFailed) {
      const idx = cursor++;
      if (idx >= bots.length) break;
      const elapsed = Math.max(0, now() - startedAt);
      const remaining = budget - elapsed;
      if (remaining <= 0) {
        budgetExceeded = true;
        break;
      }
      const bot = bots[idx];
      const probed = await collectBotOwnedSessionIds(bot.name, {
        environment: targetEnv,
        timeoutMs: Math.max(250, Math.min(perTimeout, remaining)),
        runCli,
      });
      if ((now() - startedAt) > budget) {
        budgetExceeded = true;
        break;
      }
      if (!probed.ok) {
        if (!probed.unknownBot) {
          probeFailed = true;
          break;
        }
        continue;
      }
      let hitSid = '';
      for (const wanted of cleanIds) {
        if (probed.sessionIds.has(wanted)) {
          hitSid = wanted;
          break;
        }
      }
      if (hitSid) {
        matched.push({ bot, matchedSessionId: hitSid });
        if (matched.length > 1) {
          ambiguous = true;
          break;
        }
      }
    }
  });

  await Promise.all(workers);
  if (ambiguous || budgetExceeded || probeFailed) return null;
  return matched.length === 1 ? matched[0] : null;
}

export async function checkOrcaBotHealth({
  botName,
  environment = '',
  environmentName = '',
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const target = String(botName ?? '').trim();
  if (!target) return { ok: false, error: '未指定 Orca Bot 名称' };

  const env = normalizeEnvironmentSelector(environment);
  const cli = scopeCliExecutor(runCli, env);
  const hostPrefix = env ? `远端「${environmentName || env}」` : '本机';

  const chatsRes = await cli(['bot', 'chats', '--bot', target, '--json']);
  if (chatsRes.notFound) {
    return { ok: false, error: '未找到本机 orca / orca-ide CLI，请确认 Orca 正在运行' };
  }
  if (chatsRes.ok) {
    const { chats } = parseBotChats(parseLooseJson(chatsRes.stdout));
    return {
      ok: true,
      botName: target,
      environment: env,
      chatCount: chats.length,
      message: `${hostPrefix} CLI 直连正常：Orca Bot「${formatBotDisplayLabel(target, env, environmentName)}」就绪（现有会话 ${chats.length} 个）`,
    };
  }

  const list = await listOrcaBots({ environment: env, environmentName, runCli });
  if (list.ok) {
    const hit = list.bots.find((b) => b.name.toLowerCase() === target.toLowerCase());
    if (hit) {
      return {
        ok: true,
        botName: hit.name,
        environment: env,
        chatCount: 0,
        message: `${hostPrefix} CLI 直连正常：已识别 Orca Bot「${formatBotDisplayLabel(hit.name, env, environmentName)}」`,
      };
    }
    const sample = list.bots.map((b) => b.name).slice(0, 6);
    return {
      ok: false,
      error: `${hostPrefix} Orca 中未找到 Bot「${target}」${sample.length ? `（可用：${sample.join('、')}）` : ''}`,
    };
  }
  return { ok: false, error: `${hostPrefix} Orca CLI 检测失败：${summarizeCliFailure(chatsRes)}` };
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

export function hasMountedToolInCliOutput(stdout, toolName = NOTIFY_MCP_NAME) {
  const target = String(toolName ?? '').trim();
  const raw = String(stdout ?? '').trim();
  if (!target || !raw) return false;

  const parsed = parseLooseJson(raw);
  if (parsed !== null) {
    const root = unwrapPayload(parsed);
    const matchesEntry = (entry) => {
      if (typeof entry === 'string') return entry.trim() === target;
      if (!entry || typeof entry !== 'object') return false;
      const cand = String(
        entry.name ?? entry.id ?? entry.serverName ?? entry.server_name ?? entry.key ?? entry.tool ?? '',
      ).trim();
      return cand === target;
    };
    if (Array.isArray(root)) {
      return root.some(matchesEntry);
    }
    if (root && typeof root === 'object') {
      for (const key of ['tools', 'mcpServers', 'mcp_servers', 'servers', 'items', 'rows', 'list']) {
        const container = root[key];
        if (Array.isArray(container)) {
          if (container.some(matchesEntry)) return true;
          continue;
        }
        if (container && typeof container === 'object') {
          if (Object.prototype.hasOwnProperty.call(container, target)) return true;
          if (Object.values(container).some(matchesEntry)) return true;
        }
      }
      return false;
    }
    return false;
  }

  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokenRe = new RegExp(`(?:^|[\\s"'\`\\[(|:])${escaped}(?:$|[\\s"'\`\\])|:])`);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/\b(?:not\s+found|no\s+tools?|error|failed|missing)\b/i.test(trimmed)) continue;
    if (tokenRe.test(trimmed)) return true;
  }
  return false;
}

/**
 * 当目标 Orca Bot 已预先挂载 `wecom-notify` MCP 时，在 Bot 改名后静默将其 `--bot <旧名>` 刷新为新名称：
 *   - 严格先查询 `bot tools list` 并结构化核验工具名，未挂载 `wecom-notify` 的 Bot 绝不擅自挂载。
 */
export async function refreshNotifyMcpIfMounted({
  botName,
  mcpScriptPath,
  nodeBin,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const bot = String(botName ?? '').trim();
  const script = String(mcpScriptPath ?? '').trim();
  if (!bot || !script) return { ok: false, refreshed: false, error: '缺少 Bot 名称或 MCP 脚本路径' };

  let listRes = await runCli(['bot', 'tools', 'list', '--bot', bot, '--json'], { timeoutMs: 6000 });
  if (!listRes.ok) {
    listRes = await runCli(['bot', 'tools', '--bot', bot, '--json'], { timeoutMs: 6000 });
  }
  if (!listRes.ok) {
    return {
      ok: false,
      refreshed: false,
      error: `查询已挂载工具失败：${summarizeCliFailure(listRes)}`,
    };
  }
  if (!hasMountedToolInCliOutput(listRes.stdout, NOTIFY_MCP_NAME)) {
    return { ok: true, refreshed: false };
  }
  const mounted = await mountNotifyMcp({ botName: bot, mcpScriptPath: script, nodeBin, runCli });
  return { ok: mounted.ok, refreshed: mounted.ok, ...(mounted.error ? { error: mounted.error } : {}) };
}

/**
 * 从 `orca worktree ps [--environment <env>] --json` 响应中提取目标 Bot 的真实 `folder-workspace` 选择器与元数据。
 * 真实 `orca bot list` / `orca bot chats` 不返回 `folder:<uuid>` 或路径，而 `worktree ps` 对本机与配对远端均包含
 * `{ workspaceKind: 'folder-workspace', worktreeId: 'folder:<uuid>', path, bot, botHome: true, address: { worktree }, agents }`。
 * 严格区分 Bot 主文件夹工作区与该 Bot 派生的子 Git Worktree（`workspaceKind: 'git'`），同名多命中时 fail-closed 返回 `null`。
 */
export function parseBotWorkspaceFromWorktreePs(parsed, botName) {
  const targetLower = String(botName ?? '').trim().toLowerCase();
  if (!targetLower) return null;
  const root = unwrapPayload(parsed);
  const rows = Array.isArray(root)
    ? root
    : (
      Array.isArray(root?.worktrees)
        ? root.worktrees
        : (Array.isArray(root?.items) ? root.items : (Array.isArray(root?.rows) ? root.rows : []))
    );
  if (rows.length === 0) return null;

  const primaryByKey = new Map();
  const parentFolders = new Set();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rawAddrWt = String(row.address?.worktree ?? '').trim();
    const rawWtId = String(row.worktreeId ?? row.workspaceId ?? row.id ?? '').trim();
    const wsKind = String(row.workspaceKind ?? row.kind ?? '').trim().toLowerCase();
    const repoTag = String(row.repo ?? '').trim().toLowerCase();
    const repoId = String(row.repoId ?? '').trim().toLowerCase();
    const isFolderWorkspace = Boolean(
      row.botHome === true
      || wsKind === 'folder-workspace'
      || wsKind === 'folder'
      || /^folder:/i.test(rawAddrWt)
      || /^folder:/i.test(rawWtId)
      || repoId.startsWith('folder-workspace:'),
    );

    const rowBot = String(row.bot ?? row.botName ?? '').trim().toLowerCase();
    const rowDisplay = String(row.displayName ?? row.name ?? '').trim().toLowerCase();

    if (!isFolderWorkspace) {
      if (rowBot === targetLower) {
        const parentSel = String(
          row.parent?.address?.worktree
          ?? row.parent?.selector
          ?? row.workspaceLineage?.parentWorkspaceKey
          ?? '',
        ).trim();
        if (/^folder:/i.test(parentSel)) {
          parentFolders.add(parentSel);
        }
      }
      continue;
    }

    const matched = rowBot === targetLower
      || (
        (!rowBot || row.botHome === true || repoTag === 'bots')
        && rowDisplay === targetLower
      );
    if (!matched) continue;

    const rawFolderSel = /^folder:/i.test(rawAddrWt)
      ? rawAddrWt
      : (/^folder:/i.test(rawWtId) ? rawWtId : (rawAddrWt || rawWtId));
    const selector = normalizeWorktreeSelector(rawFolderSel, { preferFolder: Boolean(rawFolderSel) });
    const dir = stripSelectorPrefix(row.path ?? '');
    const workspaceId = /^folder:/i.test(rawWtId)
      ? rawWtId
      : (/^folder:/i.test(rawAddrWt) ? rawAddrWt : (rawWtId || selector));
    const agentFromRow = String(
      row.agent
      ?? row.agentId
      ?? (
        Array.isArray(row.agents)
          ? (row.agents.find((a) => a && typeof a.agentType === 'string' && a.agentType.trim())?.agentType ?? '')
          : ''
      )
      ?? '',
    ).trim();
    const dedupeKey = (bareWorkspaceAnchorId(workspaceId || selector) || dir).toLowerCase();
    if (!dedupeKey) continue;
    const prev = primaryByKey.get(dedupeKey);
    primaryByKey.set(dedupeKey, {
      worktreeSelector: selector || prev?.worktreeSelector || normalizeWorktreeSelector(dir),
      workspaceId: workspaceId || prev?.workspaceId || '',
      path: dir || prev?.path || '',
      agent: agentFromRow || prev?.agent || '',
    });
  }

  if (primaryByKey.size > 1) return null;
  if (primaryByKey.size === 1) {
    return [...primaryByKey.values()][0];
  }
  if (parentFolders.size === 1) {
    const [folderSel] = [...parentFolders];
    return {
      worktreeSelector: folderSel,
      workspaceId: folderSel,
      path: '',
      agent: '',
    };
  }
  return null;
}

export async function resolveBotWorkspaceViaWorktreePs({
  botName,
  environment = '',
  limit = 200,
  timeoutMs = 6000,
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const bot = String(botName ?? '').trim();
  if (!bot) return null;
  const env = normalizeEnvironmentSelector(environment);
  const cli = scopeCliExecutor(runCli, env);
  const cap = Math.max(20, Math.min(500, Number(limit) || 200));
  let res = await cli(['worktree', 'ps', '--limit', String(cap), '--json'], { timeoutMs });
  if (!res.ok && /unknown option.*--limit|unexpected argument.*--limit/i.test(`${res.stderr}\n${res.stdout}`)) {
    res = await cli(['worktree', 'ps', '--json'], { timeoutMs });
  }
  if (!res.ok) return null;
  return parseBotWorkspaceFromWorktreePs(parseLooseJson(res.stdout), bot);
}

export async function inspectWorktreesMarkdown({
  limit = 12,
  queueOverview = null,
  knownSecrets = [],
  environment = '',
  environmentName = '',
  runCli = defaultOrcaCliExecutor,
} = {}) {
  const env = normalizeEnvironmentSelector(environment);
  const cli = scopeCliExecutor(runCli, env);
  const cap = Math.max(1, Math.min(30, Number(limit) || 12));
  let res = await cli(['worktree', 'ps', '--limit', String(cap), '--json']);
  if (!res.ok && /unknown option.*--limit|unexpected argument.*--limit/i.test(`${res.stderr}\n${res.stdout}`)) {
    res = await cli(['worktree', 'ps', '--json']);
  }

  const lines = [env ? `### 📊 Orca 运行状态（远端：${environmentName || env}）` : '### 📊 Orca 运行状态'];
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
