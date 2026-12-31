#!/usr/bin/env node
// mcp/zcode-mcp.mjs — zcode-collab 的 A 端 MCP 服务器（零依赖）
//   stdio:  node zcode-mcp.mjs
//   http :  node zcode-mcp.mjs --http 127.0.0.1:4800   (Streamable HTTP, POST/GET /mcp)
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { gatewayStatus, ensureGateway, stopGateway, restartGateway, autoStartEnabled, isLoopbackUrl, normalizeUrl } from '../gateway/launcher.mjs';

const GATEWAY = (process.env.ZCODE_BRIDGE_URL || 'http://127.0.0.1:3081').replace(/\/$/, '');
const API = '/api/zcode-bridge';
const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'zcode-collab', version: '0.3.2' };

// ------------------------------------------------------------------ gateway
const isConnectionError = (err) => {
  const code = err?.cause?.code || err?.code || '';
  if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) return true;
  const msg = String(err?.message || '');
  return /fetch failed|ECONNREFUSED|socket hang up|Unable to connect/i.test(msg);
};

async function gwRaw(method, path, body, timeoutMs) {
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
    if (!res.ok || data.ok === false) {
      const e = new Error(data?.error?.message || `gateway ${res.status}: ${text.slice(0, 300)}`);
      e.httpStatus = res.status;
      throw e;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

let lastAutoStart = 0;
/** 调网关；掉线时（仅 loopback）自动拉起网关后重试一次 */
async function gw(method, path, body, timeoutMs = 60000) {
  try {
    return await gwRaw(method, path, body, timeoutMs);
  } catch (err) {
    if (!isConnectionError(err) || !autoStartEnabled() || !isLoopbackUrl(GATEWAY)) throw err;
    // 防抖：同一秒内并发工具调用只拉起一次
    const now = Date.now();
    if (now - lastAutoStart > 800) {
      lastAutoStart = now;
      const r = await ensureGateway(GATEWAY, { waitMs: 20000 });
      if (!r.ok) {
        const e = new Error(`gateway down and auto-start failed: ${r.error || 'unknown'}`);
        e.cause = err;
        throw e;
      }
    } else {
      const r = await ensureGateway(GATEWAY, { waitMs: 20000 });
      if (!r.ok) throw err;
    }
    return gwRaw(method, path, body, timeoutMs);
  }
}

const qs = (obj) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
};

// ------------------------------------------------------------------ tools
const TOOLS = [
  {
    name: 'zcode_gateway',
    description: '网关进程管理（主动拉起）：status 查看是否在线；start 拉起（关掉网关后用它恢复）；stop 停掉；restart 重启。网关掉线时其它 zcode_* 工具也会自动拉起并重试。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'stop', 'restart'], description: 'status=查询；start=拉起；stop=停止；restart=重启' },
        waitMs: { type: 'number', description: '拉起/停止等待上限（毫秒，默认 20000）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_status',
    description: '查看 zcode-collab 网关状态：版本、工作区、zcode 可用性、任务计数、已注册 peer、待处理提问。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'zcode_task',
    description: '向 ZCode 下发编码任务。默认立即返回 taskId（wait:false），之后用 zcode_wait 事件驱动等待；wait:true 时才阻塞到结束。支持工作目录、lane 串行化、会话续跑、附件、目标、git 自动提交。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '任务说明' },
        title: { type: 'string', description: '任务标题（显示在 ZCode GUI 任务列表；缺省从 prompt 首行推导）' },
        cwd: { type: 'string', description: '共享工作目录（默认网关工作区）' },
        lane: { type: 'string', description: '同 lane 任务串行，不同 lane 并行' },
        mode: { type: 'string', enum: ['plan', 'build', 'edit', 'yolo', 'guarded'], description: '权限模式；plan 保持只读，其余（build/edit/guarded/yolo）在 headless 无权限客户端时统一按 yolo 全权限执行（可写文件 + 执行命令）' },
        resume: { type: 'string', description: '续跑已有会话 sess_xxx' },
        attach: { type: 'array', items: { type: 'string' }, description: '附加文件路径' },
        target: { type: 'string', description: '会话目标（--target）' },
        workflowMode: { type: 'string', enum: ['disabled', 'onDemand', 'alwaysOn'] },
        commit: { type: 'boolean', description: '完成后 git add -A && git commit' },
        parentTaskId: { type: 'string', description: '父任务 taskId（组成任务树；depth 自动 +1）' },
        agent: { type: 'string', description: 'agent 角色名（zcode_agent list 可见，如 code-reviewer / Explore / zcode-bridge）' },
        maxDepth: { type: 'number', description: '子树最大深度（默认 3）' },
        tokenBudget: { type: 'number', description: 'token 预算；超过时在结果标 budgetExceeded' },
        idempotencyKey: { type: 'string', description: '幂等键：同 key 的重复派单返回已有任务' },
        freshSession: { type: 'boolean', description: 'true=强制新开会话（默认同类任务自动续在原会话以省 token）' },
        noDigest: { type: 'boolean', description: 'true=不注入项目画像' },
        refreshDigest: { type: 'boolean', description: 'true=重建项目画像' },
        resultJson: { type: 'boolean', description: '要求 worker 以 JSON 对象作答，解析到 task.result' },
        timeoutSec: { type: 'number', description: '硬超时（默认 3600s）；任务在活动时达 80% 会自动延长一次（最多 4 次），也可 zcode_task_extend 手动延长' },
        idleTimeoutSec: { type: 'number', description: '无任何活动的空闲超时（默认 600s，最小 300s）' },
        wait: { type: 'boolean', description: 'true 才阻塞到结束；默认 false 立即返回' },
        waitSec: { type: 'number' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_task_status',
    description: '查询单个任务详情（状态、会话 ID、结果、usage、错误、提交信息）。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false },
  },
  {
    name: 'zcode_task_list',
    description: '列出任务，可按状态或 lane 过滤。',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string' }, lane: { type: 'string' }, limit: { type: 'number' } },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_task_cancel',
    description: '取消排队中或运行中的任务；默认级联取消其所有子任务（cascade:false 只取消自己）。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, cascade: { type: 'boolean' } }, required: ['taskId'], additionalProperties: false },
  },
  {
    name: 'zcode_wait',
    description: '事件驱动等待：阻塞到出现新事件（钩子/通知/软超时）、待回答的 ask、待处理的 peer 调用或终态即返回（≤30s）。单个任务传 taskId；批量传 taskIds + mode(any|all)。返回 {state, since, events, ask/asks, peerCalls, task/tasks}。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        taskIds: { type: 'array', items: { type: 'string' }, description: '批量等待（配合 mode: any|all）' },
        mode: { type: 'string', enum: ['any', 'all'], description: '批量等待语义，默认 any' },
        since: { type: 'number', description: '上次返回的 since（事件 seq），首次传 0' },
        timeoutSec: { type: 'number', description: '1-30，默认 20' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_task_batch',
    description: '批量派发（扇出）：一次下发多个任务（各自 agent/cwd/mode/lane），立即返回 taskIds；之后用 zcode_wait {taskIds, mode:"any"|"all"} 聚合等待。',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: { type: 'array', items: { type: 'object' }, description: '[{prompt*, title?, cwd?, lane?, mode?, agent?, timeoutSec?, parentTaskId?, ...}]' },
        parentTaskId: { type: 'string', description: '批次默认父任务' },
        join: { type: 'string', enum: ['all', 'any'], description: '仅回显给调用方，默认 all' },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_task_tree',
    description: '读取任务树（rootTaskId 或任意节点 taskId）：各节点状态、agent、sessionId、usage、children。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false },
  },
  {
    name: 'zcode_agent',
    description: '列出可用的 agent 角色（内置 general-purpose/Explore + 插件 agents/*.md，如 code-reviewer、zcode-bridge）。',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list'] } }, required: ['action'], additionalProperties: false },
  },
  {
    name: 'zcode_subagent',
    description: '查看某个任务会话下的原生 subagent 子会话（ZCode Agent 工具创建，task_type=subagent_child）。',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list'] }, taskId: { type: 'string' } }, required: ['action', 'taskId'], additionalProperties: false },
  },
  {
    name: 'zcode_task_extend',
    description: '给运行中的任务延长硬超时（deadline）。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, addSec: { type: 'number', description: '默认 300' } },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_task_steer',
    description: '向运行中的任务投递追加指令（进 inbox，worker 用 zcode_bridge_inbox 领取）。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, text: { type: 'string' } },
      required: ['taskId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_review',
    description: '派发独立审查子任务（与实现者不同会话）：读真实文件、跑构建/测试、输出结构化审查报告。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        diff: { type: 'string', description: 'git | @文件路径 | 直接 diff 文本；省略则让审查者自行 git diff' },
        focus: { type: 'string' },
        timeoutSec: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_read_file',
    description: '读取共享工作区文件（按行分页，返回 sha256 / 总行数）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_write_file',
    description: '写入共享工作区文件（overwrite / append / create），支持 dryRun。',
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
    name: 'zcode_exec',
    description: '在共享工作区执行一条有界 shell 命令（超时、输出截断、进程树清理）。',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeoutSec: { type: 'number' } },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_session',
    description: 'ZCode 会话管理：list / read / resume / fork / compact / close / setModel / setMode / setThoughtLevel / goal / send。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'resume', 'fork', 'compact', 'close', 'setModel', 'setMode', 'setThoughtLevel', 'goal', 'send'] },
        sessionId: { type: 'string' },
        workspace: { type: 'string' },
        limit: { type: 'number' },
        payload: { type: 'object', description: '动作参数，如 {mode:"yolo"} / {model:"..."} / {content:"..."}' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_skill',
    description: '列出或调用 ZCode 的 skill / 斜杠命令（skills list / commands list）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'invoke'] },
        name: { type: 'string' },
        args: { type: 'string' },
        cwd: { type: 'string' },
        timeoutSec: { type: 'number' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_mcp',
    description: '查看或调用 ZCode 配置中的 MCP 服务器工具（list / tools / call）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'tools', 'call'] },
        server: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_ask',
    description: '处理 ZCode 侧发来的阻塞式提问（list / status / answer）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'status', 'answer'] },
        askId: { type: 'string' }, answer: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_events',
    description: '读取网关事件流（任务、bridge 通知、hook 事件、peer 调用）；可按 taskId 过滤，可带 waitSec 长轮询等待新事件。',
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'number' }, limit: { type: 'number' }, waitSec: { type: 'number' }, taskId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_peer',
    description: 'A 端 peer 能力：register（声明可被 ZCode 反向调用的工具）/ list / poll（领取请求）/ respond（回结果）/ call（调用 B 端）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['register', 'list', 'poll', 'respond', 'call'] },
        name: { type: 'string' },
        tools: { type: 'array', items: { type: 'object' } },
        peer: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' },
        requestId: { type: 'string' }, result: {}, error: { type: 'string' },
        timeoutSec: { type: 'number' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_inbox',
    description: 'A→B 消息投递：send 投递消息给运行中的 ZCode 任务/会话；list 查看未读消息。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['send', 'list'] },
        taskId: { type: 'string' }, sessionId: { type: 'string' },
        text: { type: 'string' }, kind: { type: 'string' }, drain: { type: 'boolean' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

async function callTool(name, a = {}, ctx = {}) {
  switch (name) {
    case 'zcode_gateway': {
      const action = a.action || 'status';
      const waitMs = Math.min(60000, Math.max(1000, Number(a.waitMs || 20000)));
      if (action === 'status') {
        const st = await gatewayStatus(GATEWAY);
        if (st.up) {
          try { st.status = await gwRaw('GET', '/status', null, 3000); } catch { /* keep */ }
        }
        return st;
      }
      if (action === 'start') {
        const r = await ensureGateway(GATEWAY, { waitMs });
        if (r.ok) {
          try { r.status.status = await gwRaw('GET', '/status', null, 3000); } catch { /* keep */ }
        }
        return r;
      }
      if (action === 'stop') return stopGateway(GATEWAY, { waitMs });
      if (action === 'restart') return restartGateway(GATEWAY, { waitMs });
      throw new Error(`unknown gateway action: ${action}`);
    }

    case 'zcode_status':
      return gw('GET', '/status');

    case 'zcode_task': {
      const wait = a.wait === true;
      const timeoutSec = a.timeoutSec || 3600;
      if (!wait) return gw('POST', '/tasks', { ...a, wait: false }, 30000);
      progress(ctx, 0, 100, 'task dispatched, waiting');
      const r = await gw('POST', '/tasks', { ...a, wait: true, waitSec: a.waitSec || timeoutSec + 15 }, (timeoutSec + 30) * 1000);
      progress(ctx, 100, 100, 'task finished');
      return r;
    }

    case 'zcode_task_status':
      return gw('GET', `/tasks/${encodeURIComponent(a.taskId)}`);

    case 'zcode_task_list':
      return gw('GET', `/tasks${qs({ status: a.status, lane: a.lane, limit: a.limit })}`);

    case 'zcode_task_cancel':
      return gw('POST', `/tasks/${encodeURIComponent(a.taskId)}/cancel`, { cascade: a.cascade !== false });

    case 'zcode_wait': {
      const timeoutSec = Math.min(30, Math.max(1, Number(a.timeoutSec || 20)));
      progress(ctx, 0, 100, 'waiting for task events');
      let r;
      if (Array.isArray(a.taskIds) && a.taskIds.length) {
        r = await gw('POST', '/tasks/wait', { taskIds: a.taskIds, mode: a.mode || 'any', since: a.since, timeoutSec }, (timeoutSec + 10) * 1000);
      } else if (a.taskId) {
        r = await gw('GET', `/tasks/${encodeURIComponent(a.taskId)}/wait${qs({ since: a.since, timeoutSec })}`, null, (timeoutSec + 10) * 1000);
      } else {
        throw new Error('taskId or taskIds is required');
      }
      progress(ctx, 100, 100, r.state || 'done');
      return r;
    }

    case 'zcode_task_batch': {
      if (!Array.isArray(a.tasks) || a.tasks.length === 0) throw new Error('tasks is required');
      const results = [];
      const taskIds = [];
      for (const t of a.tasks) {
        try {
          const payload = { ...t, wait: false };
          if (!payload.parentTaskId && a.parentTaskId) payload.parentTaskId = a.parentTaskId;
          const r = await gw('POST', '/tasks', payload, 30000);
          results.push({ ok: true, taskId: r.taskId, status: r.status });
          if (r.taskId) taskIds.push(r.taskId);
        } catch (err) {
          results.push({ ok: false, error: String(err?.message || err), prompt: String(t.prompt || '').slice(0, 60) });
        }
      }
      return { ok: true, taskIds, tasks: results, join: a.join || 'all' };
    }

    case 'zcode_task_tree':
      return gw('GET', `/tasks/tree/${encodeURIComponent(a.taskId)}`);

    case 'zcode_agent':
      return gw('GET', '/agents');

    case 'zcode_subagent':
      return gw('GET', `/tasks/${encodeURIComponent(a.taskId)}/subagents`);

    case 'zcode_task_extend':
      return gw('POST', `/tasks/${encodeURIComponent(a.taskId)}/extend`, { addSec: a.addSec || 300 });

    case 'zcode_task_steer':
      return gw('POST', `/tasks/${encodeURIComponent(a.taskId)}/steer`, { text: a.text });

    case 'zcode_review':
      return gw('POST', '/review', a, ((a.timeoutSec || 600) + 30) * 1000);

    case 'zcode_read_file':
      return gw('GET', `/fs/read${qs({ path: a.path, offset: a.offset, limit: a.limit })}`);

    case 'zcode_write_file':
      return gw('POST', '/fs/write', a);

    case 'zcode_exec':
      return gw('POST', '/exec', a, ((a.timeoutSec || 120) + 15) * 1000);

    case 'zcode_session': {
      if (a.action === 'list') return gw('GET', `/sessions${qs({ workspace: a.workspace, limit: a.limit })}`);
      if (a.action === 'read') return gw('GET', `/sessions/${encodeURIComponent(a.sessionId)}${qs({ limit: a.limit })}`);
      return gw('POST', `/sessions/${encodeURIComponent(a.sessionId)}/act`, { action: a.action, payload: a.payload || {} }, 180000);
    }

    case 'zcode_skill': {
      if (a.action === 'list') return gw('GET', '/skills');
      return gw('POST', '/skills/invoke', a, ((a.timeoutSec || 600) + 30) * 1000);
    }

    case 'zcode_mcp': {
      if (a.action === 'list') return gw('GET', '/mcp');
      if (a.action === 'tools') return gw('GET', `/mcp/tools${qs({ server: a.server })}`);
      return gw('POST', '/mcp/call', { server: a.server, tool: a.tool, args: a.args || {} }, 120000);
    }

    case 'zcode_ask': {
      if (a.action === 'list') return gw('GET', '/asks');
      if (a.action === 'status') return gw('GET', `/asks/${encodeURIComponent(a.askId)}`);
      return gw('POST', `/asks/${encodeURIComponent(a.askId)}/answer`, { answer: a.answer });
    }

    case 'zcode_events': {
      const since = Number(a.since || 0);
      const limit = Number(a.limit || 100);
      const waitSec = Number(a.waitSec || 0);
      const first = await gw('GET', `/events${qs({ since, limit, taskId: a.taskId })}`);
      if (first.events.length > 0 || waitSec <= 0) return first;
      const deadline = Date.now() + waitSec * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        const next = await gw('GET', `/events${qs({ since, limit, taskId: a.taskId })}`);
        if (next.events.length > 0) return next;
      }
      return first;
    }

    case 'zcode_peer': {
      if (a.action === 'register') return gw('POST', '/peers/register', { name: a.name, tools: a.tools || [] });
      if (a.action === 'list') return gw('GET', `/peers${qs({ peer: a.peer })}`);
      if (a.action === 'poll') return gw('GET', `/peers/pending${qs({ peer: a.peer })}`);
      if (a.action === 'respond') return gw('POST', '/peers/result', { id: a.requestId, result: a.result, error: a.error });
      return gw('POST', '/peers/call', { peer: a.peer, tool: a.tool, args: a.args || {}, timeoutSec: a.timeoutSec || 60 }, ((a.timeoutSec || 60) + 15) * 1000);
    }

    case 'zcode_inbox': {
      if (a.action === 'send') return gw('POST', '/inbox', { taskId: a.taskId, sessionId: a.sessionId, text: a.text, kind: a.kind });
      return gw('GET', `/inbox${qs({ taskId: a.taskId, sessionId: a.sessionId, drain: a.drain ? 1 : 0 })}`);
    }

    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

// ------------------------------------------------------------------ JSON-RPC
let notifyClient = () => {};
function progress(ctx, value, total = 100, message) {
  if (!ctx || ctx.progressToken === undefined) return;
  try {
    notifyClient('notifications/progress', {
      progressToken: ctx.progressToken,
      progress: value,
      total,
      ...(message ? { message: String(message) } : {}),
    });
  } catch { /* ignore */ }
}
function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

async function handleRpc(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return rpcResult(id, {
      protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
  if (method === 'ping') return rpcResult(id, {});
  if (method === 'tools/list') return rpcResult(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const ctx = { progressToken: params?._meta?.progressToken };
    if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `unknown tool: ${name}`);
    try {
      const result = await callTool(name, args, ctx);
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

async function handleBatch(body) {
  const messages = Array.isArray(body) ? body : [body];
  const out = [];
  for (const m of messages) {
    if (m?.id === undefined && !m?.method) continue;
    const r = await handleRpc(m);
    if (r) out.push(r);
  }
  return out;
}

// ------------------------------------------------------------------ stdio
function runStdio() {
  notifyClient = (method, params) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const responses = await handleBatch(msg);
    for (const r of responses) process.stdout.write(`${JSON.stringify(r)}\n`);
  });
}

// ------------------------------------------------------------------ http
function runHttp(host, port) {
  const sseClients = new Set();
  notifyClient = (method, params) => {
    const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`;
    for (const res of sseClients) { try { res.write(frame); } catch { /* ignore */ } }
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || host}`);
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type, mcp-session-id, mcp-protocol-version',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { ...cors, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found; use /mcp' }));
    }

    if (req.method === 'GET') {
      res.writeHead(200, {
        ...cors,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write(': zcode-collab mcp stream\n\n');
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
      return undefined;
    }

    if (req.method === 'DELETE') {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { ...cors, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'method not allowed' }));
    }

    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body;
      try { body = JSON.parse(raw || '{}'); } catch {
        res.writeHead(400, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify(rpcError(null, -32700, 'parse error')));
        return;
      }
      const sessionId = req.headers['mcp-session-id'] || crypto.randomUUID();
      const isNotification = !Array.isArray(body) && body.id === undefined && body.method?.startsWith('notifications/');
      const responses = await handleBatch(body);
      if (isNotification || responses.length === 0) {
        res.writeHead(202, { ...cors, 'mcp-session-id': sessionId });
        res.end();
        return;
      }
      const payload = JSON.stringify(Array.isArray(body) ? responses : responses[0]);
      res.writeHead(200, {
        ...cors,
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'mcp-session-id': sessionId,
      });
      res.end(payload);
    });
    return undefined;
  });

  server.listen(port, host, () => {
    console.error(`[zcode-collab] MCP Streamable HTTP on http://${host}:${port}/mcp (gateway ${GATEWAY})`);
  });
  return server;
}

// ------------------------------------------------------------------ main
const argv = process.argv.slice(2);
const httpIdx = argv.indexOf('--http');
if (httpIdx !== -1) {
  const target = argv[httpIdx + 1] || '127.0.0.1:4800';
  const [host, port] = target.split(':');
  runHttp(host || '127.0.0.1', Number(port || 4800));
} else {
  runStdio();
}
