#!/usr/bin/env node
// zcode-plugin/mcp/bridge-server.mjs — B 端 MCP 工具（在 ZCode 会话内运行）
// 把 ZCode 会话里的进度 / 提问 / 反向委派 / 文件 / 命令 能力接到 zcode-collab 网关。
import readline from 'node:readline';

const GATEWAY = (process.env.ZCODE_BRIDGE_URL || 'http://127.0.0.1:3081').replace(/\/$/, '');
const TASK_ID = process.env.ZCODE_BRIDGE_TASK_ID || null;
const PROJECT_DIR = process.env.ZCODE_PROJECT_DIR || process.cwd();
const API = '/api/zcode-bridge';

async function gw(method, path, body, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${GATEWAY}${API}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: res.ok, raw: text }; }
    if (!res.ok || data.ok === false) throw new Error(data?.error?.message || `gateway ${res.status}: ${text.slice(0, 300)}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function sessionIdFromEnv() {
  return process.env.ZCODE_SESSION_ID || null;
}

const TOOLS = [
  {
    name: 'zcode_bridge_notify',
    description: '向外部 Lead 推送进度/中间结果（事件流）。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        level: { type: 'string', enum: ['info', 'warn', 'error', 'done'] },
        progress: { type: 'number', description: '0-100' },
        data: { type: 'object' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_ask',
    description: '向外部 Lead 发起阻塞式提问并等待回答（选择或自由文本）。默认等 45s；超时若有 defaultAnswer 则按默认答案继续，不阻塞任务。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        timeoutSec: { type: 'number', description: '默认 45' },
        defaultAnswer: { type: 'string', description: '超时/无人回答时自动采用的答案' },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_delegate',
    description: '把子任务反向委派给外部 Lead 注册的 peer 工具，并等待结果。默认等 30s；超时若有 fallback 则采用 fallback。',
    inputSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string' },
        tool: { type: 'string' },
        args: { type: 'object' },
        timeoutSec: { type: 'number', description: '默认 30' },
        fallback: { description: '超时/无响应时返回的兜底结果' },
      },
      required: ['peer', 'tool'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_inbox',
    description: '领取某个任务的消息（默认当前任务；drain 后标记已读）。',
    inputSchema: {
      type: 'object',
      properties: { drain: { type: 'boolean' }, taskId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_read_file',
    description: '读取共享工作区文件（行分页 + sha256）。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_write_file',
    description: '写入共享工作区文件（overwrite / append / create，支持 dryRun）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' }, content: { type: 'string' },
        mode: { type: 'string', enum: ['overwrite', 'append', 'create'] },
        dryRun: { type: 'boolean' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_exec',
    description: '在共享工作区执行有界命令（超时 / 输出截断）。',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeoutSec: { type: 'number' } },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_spawn',
    description: '派生子任务（子 agent）：以当前任务为父，创建 child task 并立即返回 childTaskId；用 zcode_bridge_wait_child 等结果。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        agent: { type: 'string', description: '角色名（code-reviewer / Explore / general-purpose / zcode-bridge ...）' },
        mode: { type: 'string', enum: ['plan', 'build', 'edit', 'yolo', 'guarded'] },
        lane: { type: 'string' },
        title: { type: 'string' },
        timeoutSec: { type: 'number' },
        tokenBudget: { type: 'number' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_children',
    description: '查看当前任务派生的子任务列表（状态 / response / sessionId）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'zcode_bridge_wait_child',
    description: '等待某个子任务：出现新事件 / ask / peer / 终态即返回（≤30s）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        since: { type: 'number' },
        timeoutSec: { type: 'number' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_message',
    description: '给指定任务投递消息（进其 inbox，例如父→子、子→父、兄弟任务）。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, text: { type: 'string' } },
      required: ['taskId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_bridge_status',
    description: '查看网关状态与当前任务绑定信息。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

async function callTool(name, a = {}) {
  switch (name) {
    case 'zcode_bridge_notify':
      return gw('POST', '/events', {
        type: 'bridge.notify',
        taskId: TASK_ID,
        sessionId: sessionIdFromEnv(),
        data: { message: a.message, level: a.level || 'info', progress: a.progress ?? null, ...a.data },
      });

    case 'zcode_bridge_ask': {
      const timeoutSec = a.timeoutSec || 45;
      const res = await gw('POST', '/asks', {
        taskId: TASK_ID,
        sessionId: sessionIdFromEnv(),
        question: a.question,
        options: a.options || null,
        timeoutSec,
      }, (timeoutSec + 15) * 1000);
      if (res.timedOut && a.defaultAnswer !== undefined) {
        return { ...res, answer: a.defaultAnswer, answeredBy: 'default' };
      }
      if (res.answer !== null && res.answer !== undefined) return { ...res, answeredBy: 'lead' };
      return res;
    }

    case 'zcode_bridge_delegate': {
      const timeoutSec = a.timeoutSec || 30;
      const res = await gw('POST', '/peers/call', {
        peer: a.peer, tool: a.tool, args: a.args || {}, taskId: TASK_ID, timeoutSec,
      }, (timeoutSec + 15) * 1000);
      if ((res.timedOut || res.call?.status === 'pending' || res.call?.error) && a.fallback !== undefined) {
        return { ...res, result: a.fallback, usedFallback: true };
      }
      if (res.call?.status === 'done') return { ...res, result: res.call.result, usedFallback: false };
      return res;
    }

    case 'zcode_bridge_inbox': {
      const q = new URLSearchParams();
      const tid = a.taskId || TASK_ID;
      if (tid) q.set('taskId', tid);
      if (a.drain !== false) q.set('drain', '1');
      return gw('GET', `/inbox?${q.toString()}`);
    }

    case 'zcode_bridge_spawn': {
      const payload = {
        prompt: a.prompt,
        title: a.title || null,
        cwd: PROJECT_DIR,
        wait: false,
        parentTaskId: TASK_ID || null,
        mode: a.mode || 'build',
        agent: a.agent || null,
        lane: a.lane,
        timeoutSec: a.timeoutSec,
        tokenBudget: a.tokenBudget,
      };
      return gw('POST', '/tasks', payload, 30000);
    }

    case 'zcode_bridge_children': {
      if (!TASK_ID) return { ok: true, taskId: null, children: [] };
      return gw('GET', `/tasks/${encodeURIComponent(TASK_ID)}/children`);
    }

    case 'zcode_bridge_wait_child': {
      const timeoutSec = Math.min(30, Math.max(1, Number(a.timeoutSec || 20)));
      const q = new URLSearchParams({ since: String(a.since || 0), timeoutSec: String(timeoutSec) });
      return gw('GET', `/tasks/${encodeURIComponent(a.taskId)}/wait?${q.toString()}`, null, (timeoutSec + 10) * 1000);
    }

    case 'zcode_bridge_message':
      return gw('POST', '/inbox', { taskId: a.taskId, text: a.text, kind: 'message' });

    case 'zcode_bridge_read_file': {
      const q = new URLSearchParams({ path: a.path });
      if (a.offset) q.set('offset', String(a.offset));
      if (a.limit) q.set('limit', String(a.limit));
      return gw('GET', `/fs/read?${q.toString()}`);
    }

    case 'zcode_bridge_write_file':
      return gw('POST', '/fs/write', a);

    case 'zcode_bridge_exec':
      return gw('POST', '/exec', { ...a, cwd: a.cwd || PROJECT_DIR }, ((a.timeoutSec || 120) + 15) * 1000);

    case 'zcode_bridge_status':
      return gw('GET', '/status').then((s) => ({ ...s, boundTaskId: TASK_ID, boundSessionId: sessionIdFromEnv(), projectDir: PROJECT_DIR }));

    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

async function handleRpc(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return rpcResult(id, {
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'zcode-bridge', version: '0.3.2' },
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
  if (method === 'ping') return rpcResult(id, {});
  if (method === 'tools/list') return rpcResult(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `unknown tool: ${name}`);
    try {
      const result = await callTool(name, args);
      return rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: false,
      });
    } catch (err) {
      return rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(err?.message || err) }) }],
        isError: true,
      });
    }
  }
  if (id === undefined) return null;
  return rpcError(id, -32601, `method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const r = await handleRpc(msg);
  if (r) process.stdout.write(`${JSON.stringify(r)}\n`);
});
