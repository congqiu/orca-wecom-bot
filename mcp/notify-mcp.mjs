#!/usr/bin/env node
// WeCom Bot 可选主动通知 MCP 服务（stdio JSON-RPC 2.0，零外部依赖）。
// 仅暴露单一工具 `wecom_notify`：供定时巡检或后台异步脚本主动向企业微信推送通知。
// 日常问答由插件通过本机 Orca CLI 直接读取回复，无需挂载本工具。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export function runtimeFilePath(env = process.env) {
  const explicit = String(env.ORCA_WECOM_BOT_RUNTIME || '').trim();
  if (explicit) return explicit;
  const dir = String(env.ORCA_WECOM_BOT_HOME || '').trim()
    || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.orca-wecom-bot');
  return path.join(dir, 'runtime.json');
}

export function validateLoopback(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl ?? '').trim()); } catch { return null; }
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1') return null;
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  const p = Number(u.port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  return `http://127.0.0.1:${p}`;
}

export const TOOL_SPEC = {
  name: 'wecom_notify',
  description: '主动向企业微信会话推送 Markdown 消息、模板卡片或本机图片/文件附件（适用于定时巡检、构建告警、报告导出等主动通知场景）。',
  inputSchema: {
    type: 'object',
    properties: {
      markdown: {
        type: 'string',
        description: '可选：要发送的 Markdown 正文（与 card / file_path / file_paths 至少提供一项）。',
      },
      card: {
        type: 'object',
        description: '可选：企业微信 template_card 对象。',
      },
      file_path: {
        type: 'string',
        description: '可选：单个本机图片或文件的绝对路径（<= 20MB），插件将自动通过长连接分片上传并推送至企业微信。',
      },
      file_paths: {
        type: 'array',
        items: { type: 'string' },
        description: '可选：多个本机图片或文件的绝对路径数组。',
      },
      bot_name: {
        type: 'string',
        description: '可选：指定使用哪个 Orca Bot 绑定的企微通道发送；留空自动选择当前在线通道。',
      },
      chat_target: {
        type: 'string',
        description: '可选：目标会话（如 single:userid 或 group:chatid，直接填 userid 默认单聊）；留空自动使用该通道配置的默认推送目标或最近活跃会话。',
      },
      task_tag: {
        type: 'string',
        description: '可选：任务标签（如 "PR #402"），用户在企微长按引用本条推送追问时会自动带回该标签。',
      },
    },
  },
};

export function resolveBoundBotName(argv = process.argv, env = process.env) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] ?? '').trim();
    if (arg === '--bot' && i + 1 < list.length) {
      const val = String(list[i + 1] ?? '').trim();
      if (val) return val;
    } else if (arg.startsWith('--bot=')) {
      const val = arg.slice(6).trim();
      if (val) return val;
    }
  }
  return String(env?.ORCA_WECOM_NOTIFY_BOT ?? '').trim();
}

export async function invokeLocalNotify(args = {}, opts = {}) {
  const env = opts?.env ?? process.env;
  const argv = opts?.argv ?? process.argv;
  const boundBot = resolveBoundBotName(argv, env);
  const requestedBot = String(args?.bot_name ?? '').trim();
  if (boundBot && requestedBot && requestedBot.toLowerCase() !== boundBot.toLowerCase()) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `安全拦截：当前 wecom_notify 已绑定至 Bot「${boundBot}」，禁止跨通道推送至「${requestedBot}」。`,
      }],
    };
  }
  const effectiveBotName = boundBot || requestedBot || undefined;

  const fetchFn = typeof opts?.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const rtPath = runtimeFilePath(env);
  let desc;
  try {
    desc = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
  } catch {
    return {
      isError: true,
      content: [{ type: 'text', text: `无法读取 WeCom Bot 运行状态（${rtPath}），请确认 Orca 与 WeCom Bot 插件正在运行。` }],
    };
  }

  const baseUrl = validateLoopback(desc?.endpoint || desc?.callbackUrl);
  if (!baseUrl) {
    return {
      isError: true,
      content: [{ type: 'text', text: '安全拦截：runtime.json 中的通知地址不是合法的 127.0.0.1 本机回环端口，已拒绝发送。' }],
    };
  }
  const token = String(desc?.token || '').trim();
  if (!token) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'runtime.json 缺少鉴权 token，请重启 WeCom Bot 插件后重试。' }],
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    const res = await fetchFn(`${baseUrl}/notify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        markdown: args.markdown,
        card: args.card,
        file_path: args.file_path,
        file_paths: args.file_paths,
        bot_name: effectiveBotName,
        chat_target: args.chat_target ?? args.chat_key,
        task_tag: args.task_tag,
      }),
      signal: ctrl.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload?.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: `推送未成功（HTTP ${res.status}）：${payload?.error || '未知原因'}` }],
      };
    }
    return {
      isError: false,
      content: [{ type: 'text', text: `已推送至企业微信（会话 ${payload.chatTarget || '默认'}）。` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: `连接本地 WeCom Bot 通知端口失败：${err?.message || err}` }],
    };
  } finally {
    clearTimeout(timer);
  }
}

export const DEFAULT_MCP_PROTOCOL_VERSION = '2024-11-05';
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
]);

export function negotiateMcpProtocolVersion(requestedVersion) {
  const v = String(requestedVersion ?? '').trim();
  return SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(v) ? v : DEFAULT_MCP_PROTOCOL_VERSION;
}

export function startStdioMcpServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const sendRpc = (obj) => {
    output.write(`${JSON.stringify(obj)}\n`);
  };
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return;

    if (method === 'initialize') {
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateMcpProtocolVersion(params?.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: 'orca-wecom-notify', version: '0.2.0' },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: { tools: [TOOL_SPEC] },
      });
      return;
    }

    if (method === 'tools/call') {
      if (params?.name !== TOOL_SPEC.name) {
        sendRpc({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${params?.name}` },
        });
        return;
      }
      const result = await invokeLocalNotify(params?.arguments || {}, { env, fetchImpl });
      sendRpc({ jsonrpc: '2.0', id, result });
      return;
    }

    sendRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });
  return rl;
}

const isDirectMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url));
  } catch {
    return import.meta.url.endsWith(path.basename(process.argv[1]));
  }
})();

if (isDirectMain) {
  startStdioMcpServer();
}
