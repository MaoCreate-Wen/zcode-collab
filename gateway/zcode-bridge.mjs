// gateway/zcode-bridge.mjs — zcode-collab 网关（HTTP + SSE，零依赖）
//
// 端点前缀：/api/zcode-bridge
//   GET  /status                      网关健康 + 能力探测
//   POST /tasks                       下发任务（默认阻塞等待）
//   GET  /tasks  /tasks/:id           列表 / 详情
//   POST /tasks/:id/cancel            取消
//   POST /review                      独立审查任务
//   GET  /fs/read  /fs/list  /fs/grep 共享工作区只读
//   POST /fs/write                    共享工作区写入
//   POST /exec                        有界命令执行
//   GET  /sessions  /sessions/:id     会话列表 / 读取
//   POST /sessions/:id/act            会话动作（fork/compact/close/setModel/setMode/...）
//   GET  /skills  POST /skills/invoke 技能与斜杠命令
//   GET  /mcp  /mcp/tools  POST /mcp/call   ZCode 侧 MCP 工具
//   POST /asks  GET /asks  POST /asks/:id/answer   B→A 阻塞提问
//   POST /inbox  GET /inbox           A→B 消息投递
//   GET  /events  GET /stream         事件回放 / SSE 实时推送
//   POST /events                      钩子事件注入
//   POST /peers/register  GET /peers  POST /peers/call  GET /peers/pending  POST /peers/result
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { Store } from './store.mjs';
import { makeFsOps } from './fs-ops.mjs';
import { execCommand } from './exec.mjs';
import { startTask, cancelTask, extendTask, runningTaskIds, queuedCount, recoverOrphanTasks } from './worker.mjs';
import {
  listZcodeSessions, readZcodeSession, actOnSession,
} from './zcode-driver.mjs';
import { listZcodeMcp, listZcodeMcpTools, callZcodeMcp } from './zcode-mcp.mjs';
import { listAgentDefinitions } from './agents.mjs';
import { listNativeSubagents, getSessionMeta } from './task-index.mjs';

const API = config.apiBase;
const REVIEW_PROMPT = (diff, focus) => `[zcode-collab reviewer]
你是独立审查者（与实现者不是同一个会话）。请在当前工作区完成静态审查并实际运行构建/测试。
审查重点：${focus || '正确性、边界条件、安全性、可维护性'}
${diff ? `\n--- 变更内容 ---\n${diff}\n` : '\n请先运行 git status / git diff 获取变更内容。\n'}
输出结构化报告：
1. 结论（通过 / 需修改）
2. 发现的问题（文件:行号 + 原因 + 修复建议）
3. 实际执行过的命令与结果
`;

const store = new Store(config.home);
const fsOps = makeFsOps(config.workspace, { allowOutside: config.allowOutside });

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'access-control-allow-origin': '*',
  });
  res.end(text);
}

function fail(res, status, message, code = 'error') {
  json(res, status, { ok: false, error: { code, message } });
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(new Error(`invalid JSON: ${err.message}`)); }
    });
    req.on('error', reject);
  });
}

function normalizeCwd(cwd) {
  const target = cwd ? path.resolve(cwd) : config.workspace;
  fs.mkdirSync(target, { recursive: true });
  return target;
}

async function waitTask(taskId, timeoutSec) {
  const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;
  while (Date.now() < deadline) {
    const t = store.getTask(taskId);
    if (!t || !['queued', 'running'].includes(t.status)) return { task: t, timedOut: false };
    await new Promise((r) => setTimeout(r, 250));
  }
  return { task: store.getTask(taskId), timedOut: true };
}

async function waitPeerCall(id, timeoutSec) {
  const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;
  while (Date.now() < deadline) {
    const call = store.getPeerCall(id);
    if (call && call.status !== 'pending') return call;
    await new Promise((r) => setTimeout(r, 200));
  }
  return store.getPeerCall(id);
}


function publicTask(t) {
  if (!t) return null;
  const { stdoutTail, stderrTail, ...rest } = t;
  return { ...rest, queuePosition: t.status === 'queued' ? store.queuePosition(t.id) : 0 };
}

async function waitTaskState(taskId, since = 0, timeoutSec = 20) {
  const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;
  const cursor = Number(since) || 0;
  while (true) {
    const task = store.getTask(taskId);
    if (!task) return { found: false };
    const events = store.listTaskEvents(taskId, cursor, 100);
    const asks = store.pendingAsksFor(taskId);
    const peerCalls = store.pendingPeerCallsFor(taskId);
    const terminal = ['succeeded', 'failed', 'timeout', 'cancelled'].includes(task.status);
    if (events.length || asks.length || peerCalls.length || terminal) {
      const lastSeq = events.length ? events[events.length - 1].seq : cursor;
      let state = 'running';
      if (terminal) state = task.status;
      else if (asks.length) state = 'needs_answer';
      else if (peerCalls.length) state = 'needs_peer';
      return {
        taskId, state, terminal, since: lastSeq, events,
        ask: asks[0] ? { id: asks[0].id, question: asks[0].question, options: asks[0].options, createdAt: asks[0].createdAt } : null,
        peerCalls,
        task: publicTask(task),
      };
    }
    if (Date.now() >= deadline) {
      return { taskId, state: 'waiting', terminal: false, since: cursor, events: [], ask: null, peerCalls: [], task: publicTask(task) };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}


async function waitTasksState(taskIds, since = 0, timeoutSec = 20, mode = 'any') {
  const ids = [...new Set(taskIds)];
  const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;
  const cursor = Number(since) || 0;
  while (true) {
    const tasks = ids.map((id) => store.getTask(id)).filter(Boolean);
    if (tasks.length === 0) return { taskIds: ids, found: false };
    const events = store.events.filter((e) => e.seq > cursor && e.taskId && ids.includes(e.taskId)).slice(0, 200);
    const asks = tasks.flatMap((t) => store.pendingAsksFor(t.id));
    const peerCalls = tasks.flatMap((t) => store.pendingPeerCallsFor(t.id));
    const terminals = tasks.filter((t) => ['succeeded', 'failed', 'timeout', 'cancelled'].includes(t.status));
    const allTerminal = terminals.length === tasks.length;
    const lastSeq = events.length ? events[events.length - 1].seq : cursor;
    if (asks.length || peerCalls.length || allTerminal || (mode === 'any' && (terminals.length || events.length))) {
      const state = allTerminal ? 'done' : asks.length ? 'needs_answer' : peerCalls.length ? 'needs_peer' : 'running';
      return {
        taskIds: ids, state, mode, terminal: allTerminal, doneCount: terminals.length, total: tasks.length,
        since: lastSeq, events,
        asks: asks.map((a) => ({ id: a.id, taskId: a.taskId, question: a.question, options: a.options })),
        peerCalls,
        tasks: tasks.map(publicTask),
      };
    }
    if (Date.now() >= deadline) {
      return {
        taskIds: ids, state: 'waiting', mode, terminal: false, doneCount: terminals.length, total: tasks.length,
        since: cursor, events: [], asks: [], peerCalls: [], tasks: tasks.map(publicTask),
      };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function zcodeCliJson(args, timeoutSec = 60) {
  const res = await execCommand({
    command: `"${config.node}" "${config.zcodeCjs}" ${args}`,
    cwd: config.workspace,
    timeoutSec,
    maxBytes: config.maxOutputBytes,
  });
  if (res.code !== 0) throw new Error((res.stderr || res.stdout || 'zcode cli failed').slice(-2000));
  try { return JSON.parse(res.stdout); } catch { return { raw: res.stdout }; }
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = url.pathname;
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    return res.end();
  }

  if (p === `${API}/stream` && method === 'GET') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    });
    res.write(': zcode-collab stream connected\n\n');
    const unsub = store.subscribe((ev) => {
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); unsub(); });
    return undefined;
  }

  if (p === `${API}/gateway/stop` && method === 'POST') {
    json(res, 200, { ok: true, stopping: true, pid: process.pid });
    setTimeout(() => shutdown('gateway/stop'), 120);
    return undefined;
  }

  if (p === `${API}/status` && method === 'GET') {
    const tasks = Object.values(store.tasks);
    const count = (s) => tasks.filter((t) => t.status === s).length;
    return json(res, 200, {
      ok: true,
      name: 'zcode-collab',
      version: config.version,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      workspace: config.workspace,
      zcodeCjs: config.zcodeCjs || null,
      zcodeCli: config.zcodeCjs ? 'ready' : 'missing',
      tasks: { total: tasks.length, queued: count('queued'), running: count('running'), succeeded: count('succeeded'), failed: count('failed'), timeout: count('timeout'), cancelled: count('cancelled') },
      running: runningTaskIds(),
      queued: queuedCount(),
      peers: store.listPeers().map((x) => ({ name: x.name, tools: (x.tools || []).map((t) => t.name) })),
      pendingAsks: store.pendingAsks().length,
      pendingPeerCalls: store.pendingPeerCalls().length,
    });
  }

  // ---------------- tasks ----------------
  if (p === `${API}/tasks` && method === 'POST') {
    const body = await readBody(req);
    if (!body.prompt || typeof body.prompt !== 'string') return fail(res, 400, 'prompt is required');
    if (body.idempotencyKey) {
      const existing = store.findByIdempotencyKey(body.idempotencyKey);
      if (existing) return json(res, 200, { ok: true, taskId: existing.id, deduped: true, task: publicTask(existing) });
    }
    const cwd = normalizeCwd(body.cwd);
    const requestedMode = body.mode || config.defaultMode;
    // lane 策略：显式 lane 优先；子任务用独立 lane（避免与父任务同 lane 死锁）；
    // 只读任务用独立 lane（cwd#ro）允许并行；其余按 cwd 串行
    const parentIdForLane = body.parentTaskId || null;
    const lane = body.lane !== undefined
      ? (body.lane || null)
      : parentIdForLane
        ? `child:${parentIdForLane}`
        : (requestedMode === 'plan' ? `${cwd}#ro` : cwd);
    let started;
    try {
      started = await startTask(store, {
        prompt: body.prompt,
        title: body.title || null,
        cwd,
        lane,
        idleTimeoutSec: body.idleTimeoutSec,
        mode: body.mode,
        parentTaskId: body.parentTaskId || null,
        agent: body.agent || null,
        maxDepth: body.maxDepth,
        tokenBudget: body.tokenBudget,
        idempotencyKey: body.idempotencyKey || null,
        resultJson: body.resultJson,
        noDigest: body.noDigest,
        refreshDigest: body.refreshDigest,
        freshSession: body.freshSession,
        resume: body.resume || null,
        attach: body.attach || [],
        target: body.target || null,
        workflowMode: body.workflowMode || null,
        surface: body.surface || null,
        commit: body.commit,
        raw: body.raw,
        timeoutSec: body.timeoutSec,
        kind: 'task',
      });
    } catch (err) {
      return fail(res, 400, String(err?.message || err));
    }
    const { task, done } = started;
    if (body.wait === false) return json(res, 202, { ok: true, taskId: task.id, status: task.status, parentTaskId: task.parentTaskId || null, depth: task.depth || 0 });
    const waited = await waitTask(task.id, body.waitSec || body.timeoutSec || config.defaultTimeoutSec + 15);
    return json(res, 200, { ok: true, taskId: task.id, timedOut: waited.timedOut, task: waited.task });
  }

  if (p === `${API}/tasks` && method === 'GET') {
    return json(res, 200, {
      ok: true,
      tasks: store.listTasks({
        status: url.searchParams.get('status') || undefined,
        lane: url.searchParams.get('lane') || undefined,
        limit: Number(url.searchParams.get('limit') || 50),
      }),
    });
  }

  const taskMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)$`));
  if (taskMatch && method === 'GET') {
    const task = store.getTask(taskMatch[1]);
    if (!task) return fail(res, 404, 'task not found');
    const out = publicTask(task);
    if (task.sessionId) out.nativeSubagents = listNativeSubagents(task.sessionId);
    return json(res, 200, { ok: true, task: out });
  }

  const treeMatch = p.match(new RegExp(`^${API}/tasks/tree/([^/]+)$`));
  if (treeMatch && method === 'GET') {
    const root = store.getTask(treeMatch[1]);
    if (!root) return fail(res, 404, 'task not found');
    const tree = store.taskTree(root.rootTaskId || root.id);
    return json(res, 200, { ok: true, tree });
  }

  const childrenMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)/children$`));
  if (childrenMatch && method === 'GET') {
    const task = store.getTask(childrenMatch[1]);
    if (!task) return fail(res, 404, 'task not found');
    return json(res, 200, { ok: true, taskId: task.id, children: store.listChildren(task.id).map(publicTask) });
  }

  const subagentsMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)/subagents$`));
  if (subagentsMatch && method === 'GET') {
    const task = store.getTask(subagentsMatch[1]);
    if (!task) return fail(res, 404, 'task not found');
    return json(res, 200, {
      ok: true, taskId: task.id, sessionId: task.sessionId || null,
      nativeSubagents: task.sessionId ? listNativeSubagents(task.sessionId) : [],
    });
  }

  if (p === `${API}/tasks/wait` && method === 'POST') {
    const body = await readBody(req);
    const ids = Array.isArray(body.taskIds) ? body.taskIds : (body.taskId ? [body.taskId] : []);
    if (!ids.length) return fail(res, 400, 'taskIds is required');
    const out = await waitTasksState(ids, body.since || 0, body.timeoutSec || 20, body.mode || 'any');
    return json(res, 200, { ok: true, ...out });
  }

  const cancelMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)/cancel$`));
  if (cancelMatch && method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    const task = cancelTask(store, cancelMatch[1], { cascade: body.cascade !== false });
    if (!task) return fail(res, 404, 'task not found');
    return json(res, 200, { ok: true, task });
  }

  const taskEventsMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)/events$`));
  if (taskEventsMatch && method === 'GET') {
    const task = store.getTask(taskEventsMatch[1]);
    if (!task) return fail(res, 404, 'task not found');
    const since = Number(url.searchParams.get('since') || 0);
    const events = store.listTaskEvents(task.id, since, Number(url.searchParams.get('limit') || 200));
    return json(res, 200, { ok: true, taskId: task.id, seq: store.seq, events });
  }

  const taskWaitMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)/wait$`));
  if (taskWaitMatch && method === 'GET') {
    const taskId = taskWaitMatch[1];
    if (!store.getTask(taskId)) return fail(res, 404, 'task not found');
    const since = Number(url.searchParams.get('since') || 0);
    const timeoutSec = Math.min(30, Math.max(1, Number(url.searchParams.get('timeoutSec') || 20)));
    const out = await waitTaskState(taskId, since, timeoutSec);
    return json(res, 200, { ok: true, ...out });
  }

  const taskExtendMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)/extend$`));
  if (taskExtendMatch && method === 'POST') {
    const body = await readBody(req);
    const task = extendTask(store, taskExtendMatch[1], body.addSec || 300);
    if (!task) return fail(res, 404, 'task not found');
    return json(res, 200, { ok: true, task });
  }

  const taskSteerMatch = p.match(new RegExp(`^${API}/tasks/([^/]+)/steer$`));
  if (taskSteerMatch && method === 'POST') {
    const body = await readBody(req);
    if (!body.text) return fail(res, 400, 'text is required');
    const task = store.getTask(taskSteerMatch[1]);
    if (!task) return fail(res, 404, 'task not found');
    const msg = store.pushInbox({ taskId: task.id, sessionId: task.sessionId || null, text: body.text, kind: 'steer' });
    store.addEvent('task.steer', { taskId: task.id, inboxId: msg.id, text: body.text });
    return json(res, 200, { ok: true, mode: 'inbox', inboxId: msg.id, note: 'worker delivers it via zcode_bridge_inbox' });
  }

  // ---------------- review ----------------
  if (p === `${API}/review` && method === 'POST') {
    const body = await readBody(req);
    const cwd = normalizeCwd(body.cwd);
    let diff = body.diff || '';
    if (diff === 'git') {
      const g = await execCommand({ command: 'git diff HEAD', cwd, timeoutSec: 30 });
      diff = g.stdout.slice(0, 20000);
    } else if (diff.startsWith('@')) {
      const file = diff.slice(1);
      diff = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').slice(0, 20000) : '';
    }
    const { task } = await startTask(store, {
      prompt: REVIEW_PROMPT(diff, body.focus),
      cwd,
      mode: body.mode || 'yolo',
      raw: true,
      timeoutSec: body.timeoutSec || config.defaultTimeoutSec,
      kind: 'review',
    });
    const waited = await waitTask(task.id, body.waitSec || body.timeoutSec || config.defaultTimeoutSec + 15);
    return json(res, 200, { ok: true, taskId: task.id, timedOut: waited.timedOut, task: waited.task });
  }

  // ---------------- fs ----------------
  if (p === `${API}/fs/read` && method === 'GET') {
    try {
      const out = fsOps.read(url.searchParams.get('path') || '.', {
        offset: Number(url.searchParams.get('offset') || 1),
        limit: Number(url.searchParams.get('limit') || 2000),
      });
      return json(res, 200, { ok: true, ...out });
    } catch (err) { return fail(res, 400, err.message); }
  }
  if (p === `${API}/fs/write` && method === 'POST') {
    try {
      const body = await readBody(req);
      if (typeof body.path !== 'string' || typeof body.content !== 'string') return fail(res, 400, 'path and content are required');
      const out = fsOps.write(body.path, body.content, { mode: body.mode || 'overwrite', dryRun: Boolean(body.dryRun) });
      store.addEvent('fs.write', { path: out.path, bytes: out.bytesAfter, dryRun: out.dryRun });
      return json(res, 200, { ok: true, ...out });
    } catch (err) { return fail(res, 400, err.message); }
  }
  if (p === `${API}/fs/list` && method === 'GET') {
    try { return json(res, 200, { ok: true, ...fsOps.list(url.searchParams.get('path') || '.') }); }
    catch (err) { return fail(res, 400, err.message); }
  }
  if (p === `${API}/fs/grep` && method === 'GET') {
    try {
      const out = fsOps.grep(url.searchParams.get('pattern') || '', {
        path: url.searchParams.get('path') || '.',
        max: Number(url.searchParams.get('max') || 200),
        ignoreCase: url.searchParams.get('ignoreCase') === '1',
      });
      return json(res, 200, { ok: true, ...out });
    } catch (err) { return fail(res, 400, err.message); }
  }

  // ---------------- exec ----------------
  if (p === `${API}/exec` && method === 'POST') {
    const body = await readBody(req);
    if (!body.command) return fail(res, 400, 'command is required');
    const cwd = normalizeCwd(body.cwd);
    const out = await execCommand({
      command: body.command,
      cwd,
      timeoutSec: body.timeoutSec || config.execTimeoutSec,
      maxBytes: body.maxBytes || config.maxOutputBytes,
    });
    store.addEvent('exec', { command: body.command, cwd, code: out.code, durationMs: out.durationMs });
    return json(res, 200, { ok: true, cwd, ...out });
  }

  // ---------------- sessions ----------------
  if (p === `${API}/sessions` && method === 'GET') {
    try {
      const sessions = await listZcodeSessions({
        workspace: url.searchParams.get('workspace') || undefined,
        limit: Number(url.searchParams.get('limit') || 50),
      });
      return json(res, 200, { ok: true, sessions });
    } catch (err) { return fail(res, 500, err.message); }
  }
  const sessMatch = p.match(new RegExp(`^${API}/sessions/([^/]+)$`));
  if (sessMatch && method === 'GET') {
    try {
      const out = await readZcodeSession(sessMatch[1]);
      const limit = Number(url.searchParams.get('limit') || 50);
      return json(res, 200, { ok: true, sessionId: out.sessionId, messages: out.messages.slice(-limit) });
    } catch (err) { return fail(res, 500, err.message); }
  }
  const sessActMatch = p.match(new RegExp(`^${API}/sessions/([^/]+)/act$`));
  if (sessActMatch && method === 'POST') {
    try {
      const body = await readBody(req);
      const out = await actOnSession(sessActMatch[1], body.action, body.payload || {});
      store.addEvent('session.act', { sessionId: sessActMatch[1], action: body.action });
      return json(res, 200, { ok: true, result: out });
    } catch (err) { return fail(res, 500, err.message); }
  }

  if (p === `${API}/agents` && method === 'GET') {
    return json(res, 200, {
      ok: true,
      agents: listAgentDefinitions().map(({ body, ...rest }) => rest),
    });
  }

  // ---------------- skills / commands ----------------
  if (p === `${API}/skills` && method === 'GET') {
    try {
      const skills = await zcodeCliJson('skills list --json');
      const commands = await zcodeCliJson('commands list --json');
      return json(res, 200, { ok: true, skills, commands });
    } catch (err) { return fail(res, 500, err.message); }
  }
  if (p === `${API}/skills/invoke` && method === 'POST') {
    const body = await readBody(req);
    if (!body.name) return fail(res, 400, 'name is required');
    const prompt = `/${String(body.name).replace(/^\//, '')}${body.args ? ` ${body.args}` : ''}`;
    const { task } = await startTask(store, {
      prompt,
      cwd: normalizeCwd(body.cwd),
      mode: body.mode || config.defaultMode,
      raw: true,
      timeoutSec: body.timeoutSec || config.defaultTimeoutSec,
      kind: 'skill',
    });
    const waited = await waitTask(task.id, body.waitSec || body.timeoutSec || config.defaultTimeoutSec + 15);
    return json(res, 200, { ok: true, taskId: task.id, timedOut: waited.timedOut, task: waited.task });
  }

  // ---------------- zcode mcp ----------------
  if (p === `${API}/mcp` && method === 'GET') {
    return json(res, 200, { ok: true, servers: listZcodeMcp() });
  }
  if (p === `${API}/mcp/tools` && method === 'GET') {
    try {
      const server = url.searchParams.get('server');
      if (!server) return fail(res, 400, 'server is required');
      return json(res, 200, { ok: true, server, ...(await listZcodeMcpTools(server)) });
    } catch (err) { return fail(res, 500, err.message); }
  }
  if (p === `${API}/mcp/call` && method === 'POST') {
    try {
      const body = await readBody(req);
      const out = await callZcodeMcp(body.server, body.tool, body.args || {});
      return json(res, 200, { ok: true, result: out });
    } catch (err) { return fail(res, 500, err.message); }
  }

  // ---------------- asks (B → A) ----------------
  if (p === `${API}/asks` && method === 'POST') {
    const body = await readBody(req);
    if (!body.question) return fail(res, 400, 'question is required');
    const ask = store.createAsk({
      taskId: body.taskId || null,
      sessionId: body.sessionId || null,
      question: body.question,
      options: body.options || null,
      timeoutSec: body.timeoutSec || 120,
    });
    store.addEvent('bridge.ask', { askId: ask.id, taskId: ask.taskId, question: ask.question, options: ask.options });
    const answer = await store.waitAsk(ask.id, ask.timeoutSec);
    return json(res, 200, { ok: true, askId: ask.id, answer, timedOut: answer === null });
  }
  if (p === `${API}/asks` && method === 'GET') {
    return json(res, 200, { ok: true, asks: store.pendingAsks() });
  }
  const askAnswerMatch = p.match(new RegExp(`^${API}/asks/([^/]+)/answer$`));
  if (askAnswerMatch && method === 'POST') {
    const body = await readBody(req);
    const ask = store.answerAsk(askAnswerMatch[1], body.answer ?? body);
    if (!ask) return fail(res, 404, 'ask not found');
    store.addEvent('bridge.ask.answered', { askId: ask.id, answer: ask.answer });
    return json(res, 200, { ok: true, ask });
  }
  const askGetMatch = p.match(new RegExp(`^${API}/asks/([^/]+)$`));
  if (askGetMatch && method === 'GET') {
    const ask = store.getAsk(askGetMatch[1]);
    if (!ask) return fail(res, 404, 'ask not found');
    return json(res, 200, { ok: true, ask });
  }

  // ---------------- inbox (A → B) ----------------
  if (p === `${API}/inbox` && method === 'POST') {
    const body = await readBody(req);
    if (!body.text) return fail(res, 400, 'text is required');
    const msg = store.pushInbox({ taskId: body.taskId || null, sessionId: body.sessionId || null, text: body.text, kind: body.kind || 'message' });
    store.addEvent('inbox.push', { inboxId: msg.id, taskId: msg.taskId, kind: msg.kind });
    return json(res, 200, { ok: true, message: msg });
  }
  if (p === `${API}/inbox` && method === 'GET') {
    const taskId = url.searchParams.get('taskId') || undefined;
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const drain = url.searchParams.get('drain') === '1';
    const messages = drain ? store.drainInbox({ taskId, sessionId }) : store.inbox.filter((m) => !m.read && (!taskId || m.taskId === taskId) && (!sessionId || m.sessionId === sessionId));
    return json(res, 200, { ok: true, messages });
  }

  // ---------------- events ----------------
  if (p === `${API}/events` && method === 'GET') {
    return json(res, 200, {
      ok: true,
      seq: store.seq,
      events: store.listEvents(
        Number(url.searchParams.get('since') || 0),
        Number(url.searchParams.get('limit') || 200),
        url.searchParams.get('taskId') || undefined,
      ),
    });
  }
  if (p === `${API}/events` && method === 'POST') {
    const body = await readBody(req);
    const type = body.type || 'bridge.event';
    const extra = {};
    if (body.sessionId) {
      const meta = getSessionMeta(body.sessionId);
      if (meta && (meta.task_type === 'subagent_child' || meta.task_type === 'workflow_child')) {
        extra.isSubagent = true;
        extra.parentSessionId = meta.parent_id || null;
        extra.subagentType = meta.task_type;
      }
    }
    const ev = store.addEvent(type, { taskId: body.taskId || null, sessionId: body.sessionId || null, ...extra, data: body.data || body });
    return json(res, 200, { ok: true, seq: ev.seq });
  }

  // ---------------- peers ----------------
  if (p === `${API}/peers/register` && method === 'POST') {
    const body = await readBody(req);
    if (!body.name) return fail(res, 400, 'name is required');
    const peer = store.registerPeer(body.name, body.tools || []);
    store.addEvent('peer.registered', { name: peer.name, tools: peer.tools.map((t) => t.name) });
    return json(res, 200, { ok: true, peer });
  }
  if (p === `${API}/peers` && method === 'GET') {
    return json(res, 200, { ok: true, peers: store.listPeers(), pending: store.pendingPeerCalls(url.searchParams.get('peer') || undefined) });
  }
  if (p === `${API}/peers/call` && method === 'POST') {
    const body = await readBody(req);
    if (!body.peer || !body.tool) return fail(res, 400, 'peer and tool are required');
    const call = store.addPeerCall({ peer: body.peer, tool: body.tool, args: body.args || {}, taskId: body.taskId || null });
    store.addEvent('peer.call', { callId: call.id, peer: call.peer, tool: call.tool, taskId: call.taskId });
    const done = await waitPeerCall(call.id, body.timeoutSec || 60);
    return json(res, 200, { ok: true, call: done, timedOut: done.status === 'pending' });
  }
  if (p === `${API}/peers/pending` && method === 'GET') {
    return json(res, 200, { ok: true, calls: store.pendingPeerCalls(url.searchParams.get('peer') || undefined) });
  }
  if (p === `${API}/peers/result` && method === 'POST') {
    const body = await readBody(req);
    if (!body.id) return fail(res, 400, 'id is required');
    const call = store.resolvePeerCall(body.id, body.result, body.error);
    if (!call) return fail(res, 404, 'peer call not found');
    store.addEvent('peer.result', { callId: call.id, peer: call.peer, ok: !call.error });
    return json(res, 200, { ok: true, call });
  }

  return fail(res, 404, `no route: ${method} ${p}`, 'not_found');
}

export function createGateway() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      try { fail(res, 500, String(err?.message || err)); } catch { /* ignore */ }
    });
  });
  return server;
}

const PID_FILE = path.join(config.home, 'gateway.pid');
const ROOT_POINTER = path.join(config.home, 'zcode-collab-root.txt');

function writePidFile() {
  try {
    fs.mkdirSync(config.home, { recursive: true });
    fs.writeFileSync(PID_FILE, JSON.stringify({
      pid: process.pid,
      host: config.host,
      port: config.port,
      startedAt: Date.now(),
      version: config.version,
    }, null, 2), 'utf8');
    // 记录项目根目录：供外部（如启动脚本、其它客户端）找到 gateway/zcode-bridge.mjs
    fs.writeFileSync(ROOT_POINTER, path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..'), 'utf8');
  } catch { /* pid 文件失败不影响服务 */ }
}

function removePidFile() {
  try {
    const cur = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (Number(cur.pid) === process.pid) fs.rmSync(PID_FILE, { force: true });
  } catch { /* ignore */ }
}

function shutdown(reason = 'shutdown') {
  console.log(`[zcode-collab] gateway stopping (${reason})`);
  removePidFile();
  process.exit(0);
}

export function startGateway() {
  if (!config.zcodeCjs) {
    console.error('[zcode-collab] zcode.cjs not found. Set ZCODE_CJS to the absolute path of zcode.cjs.');
  }
  fs.mkdirSync(config.workspace, { recursive: true });
  const recovered = recoverOrphanTasks(store);
  if (recovered) console.log(`[zcode-collab] recovered ${recovered} orphaned task(s) as failed(gateway-restart)`);
  const server = createGateway();
  server.on('error', (err) => {
    console.error(`[zcode-collab] gateway listen failed: ${err?.message || err}`);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    writePidFile();
    console.log(`[zcode-collab] gateway listening on http://${config.host}:${config.port}${API}`);
    console.log(`[zcode-collab] workspace: ${config.workspace}`);
    console.log(`[zcode-collab] zcode: ${config.zcodeCjs || '(missing)'}`);
  });
  process.on('exit', removePidFile);
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) startGateway();
