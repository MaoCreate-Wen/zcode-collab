// gateway/zcode-mcp.mjs — 直接复用 ZCode 配置里的 MCP 服务器（列出 / 调用工具）
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { config } from './config.mjs';

export function readZcodeConfig() {
  try {
    return JSON.parse(fs.readFileSync(config.zcodeConfigPath, 'utf8'));
  } catch {
    return {};
  }
}

export function listZcodeMcp() {
  const cfg = readZcodeConfig();
  const servers = cfg?.mcp?.servers || {};
  return Object.entries(servers).map(([name, s]) => ({
    name,
    type: s.type || (s.url ? 'http' : 'stdio'),
    command: s.command || null,
    args: s.args || [],
    url: s.url || null,
    enabled: s.enabled !== false && s.disabled !== true,
  }));
}

function createStdioClient(server) {
  const child = spawn(server.command, server.args || [], {
    env: { ...process.env, ...(server.env || {}) },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'mcp error'));
      else resolve(msg.result);
    }
  });
  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const request = (method, params, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`mcp timeout: ${method}`)); }, timeoutMs);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    send({ jsonrpc: '2.0', id, method, params });
  });
  return {
    async init() {
      await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'zcode-collab', version: config.version },
      });
      send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    },
    request,
    close() { try { child.kill(); } catch { /* ignore */ } },
  };
}

async function createHttpClient(server) {
  const url = server.url;
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(server.headers || {}) };
  const send = async (obj) => {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(obj) });
    const text = await res.text();
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('text/event-stream')) {
      const line = text.split('\n').find((l) => l.startsWith('data:'));
      return line ? JSON.parse(line.slice(5).trim()) : null;
    }
    try { return JSON.parse(text); } catch { return null; }
  };
  let nextId = 1;
  const request = async (method, params) => {
    const msg = await send({ jsonrpc: '2.0', id: nextId++, method, params });
    if (!msg) throw new Error('empty mcp response');
    if (msg.error) throw new Error(msg.error.message || 'mcp error');
    return msg.result;
  };
  return {
    async init() {
      await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'zcode-collab', version: config.version } });
      await send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    },
    request,
    close() {},
  };
}

export async function callZcodeMcp(serverName, toolName, args = {}) {
  const server = listZcodeMcp().find((s) => s.name === serverName);
  if (!server) throw new Error(`unknown zcode mcp server: ${serverName}`);
  const client = server.type === 'http' ? await createHttpClient(server) : createStdioClient(server);
  try {
    await client.init();
    return await client.request('tools/call', { name: toolName, arguments: args }, 60000);
  } finally {
    client.close();
  }
}

export async function listZcodeMcpTools(serverName) {
  const server = listZcodeMcp().find((s) => s.name === serverName);
  if (!server) throw new Error(`unknown zcode mcp server: ${serverName}`);
  const client = server.type === 'http' ? await createHttpClient(server) : createStdioClient(server);
  try {
    await client.init();
    return await client.request('tools/list', {}, 30000);
  } finally {
    client.close();
  }
}
