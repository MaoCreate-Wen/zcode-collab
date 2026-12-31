#!/usr/bin/env node
// scripts/smoke-test.mjs — 端到端冒烟：网关 HTTP、fs/exec、asks/inbox/peers、MCP stdio
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SMOKE_PORT || 3981);
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-collab-smoke-'));
const BASE = `http://127.0.0.1:${PORT}/api/zcode-bridge`;
const results = [];
let failed = 0;

function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond), detail: String(detail).slice(0, 300) });
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function api(method, p, body, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForGateway() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await api('GET', '/status');
      if (r.status === 200) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// ---------- 1. 启动网关 ----------
const gateway = spawn(process.execPath, [path.join(ROOT, 'gateway', 'zcode-bridge.mjs')], {
  env: {
    ...process.env,
    ZCODE_BRIDGE_PORT: String(PORT),
    ZCODE_BRIDGE_HOME: HOME,
    ZCODE_BRIDGE_WORKSPACE: path.join(HOME, 'workspace'),
    ZCODE_BRIDGE_GUI_INDEX: '0',
    ZCODE_BRIDGE_AUTO_EXTEND: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let gwLog = '';
gateway.stdout.on('data', (c) => { gwLog += c.toString(); });
gateway.stderr.on('data', (c) => { gwLog += c.toString(); });

const up = await waitForGateway();
check('gateway starts', up, up ? '' : gwLog.slice(-300));

try {
  if (up) {
    const status = (await api('GET', '/status')).body;
    check('status has version + workspace', status.ok && status.version && status.workspace, JSON.stringify({ v: status.version, z: status.zcodeCli }));

    // ---------- 2. fs ----------
    const w = (await api('POST', '/fs/write', { path: 'hello.txt', content: 'line1\nline2\nline3\n' })).body;
    check('fs write', w.ok && w.bytesAfter === 18, JSON.stringify(w).slice(0, 120));
    const r = (await api('GET', '/fs/read?path=hello.txt&offset=2&limit=2')).body;
    check('fs read pagination + sha256', r.ok && r.content === 'line2\nline3' && r.sha256?.length === 64, r.content);
    const l = (await api('GET', '/fs/list?path=.')).body;
    check('fs list', l.ok && l.entries.some((e) => e.name === 'hello.txt'));
    const g = (await api('GET', '/fs/grep?pattern=line2&path=.')).body;
    check('fs grep', g.ok && g.hits.length === 1 && g.hits[0].line === 2, JSON.stringify(g.hits));
    const esc = await api('GET', '/fs/read?path=../../etc/passwd');
    check('fs blocks escape', esc.status === 400, JSON.stringify(esc.body).slice(0, 120));

    // ---------- 3. exec ----------
    const e = (await api('POST', '/exec', { command: 'echo hello-exec' })).body;
    check('exec runs command', e.ok && e.stdout.includes('hello-exec'), e.stdout.trim());

    // ---------- 4. asks (B→A 阻塞提问) ----------
    const askPromise = api('POST', '/asks', { question: 'which?', options: ['a', 'b'], timeoutSec: 20 });
    await new Promise((res) => setTimeout(res, 400));
    const pending = (await api('GET', '/asks')).body;
    check('ask pending visible', pending.ok && pending.asks.length === 1, JSON.stringify(pending.asks.map((x) => x.id)));
    if (pending.asks.length) {
      await api('POST', `/asks/${pending.asks[0].id}/answer`, { answer: 'b' });
    }
    const asked = (await askPromise).body;
    check('ask answer delivered', asked.ok && asked.answer === 'b', JSON.stringify(asked));

    // ---------- 5. inbox (A→B) ----------
    await api('POST', '/inbox', { taskId: 'task_x', text: 'ping from lead' });
    const drained = (await api('GET', '/inbox?taskId=task_x&drain=1')).body;
    check('inbox drain', drained.ok && drained.messages.length === 1 && drained.messages[0].text === 'ping from lead');
    const drained2 = (await api('GET', '/inbox?taskId=task_x&drain=1')).body;
    check('inbox read-once', drained2.ok && drained2.messages.length === 0);

    // ---------- 6. peers (B→A 反向委派) ----------
    await api('POST', '/peers/register', { name: 'lead', tools: [{ name: 'web_search', description: 'search' }] });
    const callPromise = api('POST', '/peers/call', { peer: 'lead', tool: 'web_search', args: { q: 'x' }, timeoutSec: 10 });
    await new Promise((res) => setTimeout(res, 400));
    const pend = (await api('GET', '/peers/pending?peer=lead')).body;
    check('peer call pending', pend.ok && pend.calls.length === 1, JSON.stringify(pend.calls.map((c) => c.id)));
    if (pend.calls.length) {
      await api('POST', '/peers/result', { id: pend.calls[0].id, result: { hits: 3 } });
    }
    const called = (await callPromise).body;
    check('peer result delivered', called.ok && called.call.status === 'done' && called.call.result?.hits === 3, JSON.stringify(called.call?.result));

    // ---------- 7. events ----------
    const ev = (await api('GET', '/events?since=0&limit=500')).body;
    check('events recorded', ev.ok && ev.events.length > 0 && ev.seq > 0, `seq=${ev.seq}`);

    // ---------- 8. MCP stdio ----------
    const mcp = spawn(process.execPath, [path.join(ROOT, 'mcp', 'zcode-mcp.mjs')], {
      env: { ...process.env, ZCODE_BRIDGE_URL: `http://127.0.0.1:${PORT}`, ZCODE_BRIDGE_HOME: HOME, ZCODE_BRIDGE_WORKSPACE: path.join(HOME, 'workspace') },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: mcp.stdout });
    const mcpPending = new Map();
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && mcpPending.has(msg.id)) { mcpPending.get(msg.id)(msg); mcpPending.delete(msg.id); }
      } catch { /* ignore */ }
    });
    let nextId = 1;
    const mcpReq = (method, params) => new Promise((resolve) => {
      const id = nextId++;
      mcpPending.set(id, resolve);
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => resolve({ timeout: true }), 15000);
    });

    const init = await mcpReq('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0.1' } });
    check('mcp initialize', init.result?.serverInfo?.name === 'zcode-collab', JSON.stringify(init.result?.serverInfo));
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    const list = await mcpReq('tools/list', {});
    check('mcp tools/list (24 tools)', list.result?.tools?.length === 24, `count=${list.result?.tools?.length}`);
    const st = await mcpReq('tools/call', { name: 'zcode_status', arguments: {} });
    const stBody = JSON.parse(st.result?.content?.[0]?.text || '{}');
    check('mcp zcode_status', stBody.ok === true && stBody.version === '0.3.2');
    const rd = await mcpReq('tools/call', { name: 'zcode_read_file', arguments: { path: 'hello.txt', limit: 1 } });
    const rdBody = JSON.parse(rd.result?.content?.[0]?.text || '{}');
    check('mcp zcode_read_file', rdBody.ok === true && rdBody.content === 'line1', rdBody.content);
    // ---------- 8b. 网关主动拉起：zcode_gateway + 掉线自动拉起重试 ----------
    const gws = await mcpReq('tools/call', { name: 'zcode_gateway', arguments: { action: 'status' } });
    const gwsBody = JSON.parse(gws.result?.content?.[0]?.text || '{}');
    check('mcp zcode_gateway status', gwsBody.ok === true && gwsBody.up === true, JSON.stringify({ up: gwsBody.up, loopback: gwsBody.loopback }));
    const gwStop = await mcpReq('tools/call', { name: 'zcode_gateway', arguments: { action: 'stop', waitMs: 8000 } }, 20000);
    const gwStopBody = JSON.parse(gwStop.result?.content?.[0]?.text || '{}');
    check('mcp zcode_gateway stop', gwStopBody.ok === true && gwStopBody.stopped === true, JSON.stringify({ stopped: gwStopBody.stopped }));
    const downProbe = await fetch(`${BASE}/status`).then(() => false).catch(() => true);
    check('gateway is down after stop', downProbe === true);
    const autoStart = await mcpReq('tools/call', { name: 'zcode_status', arguments: {} }, 30000);
    const autoStartBody = JSON.parse(autoStart.result?.content?.[0]?.text || '{}');
    check('mcp auto-starts gateway on next call', autoStartBody.ok === true && Boolean(autoStartBody.version), JSON.stringify({ v: autoStartBody.version, pid: autoStartBody.pid }));
    const gwStatus2 = await mcpReq('tools/call', { name: 'zcode_gateway', arguments: { action: 'status' } });
    const gwStatus2Body = JSON.parse(gwStatus2.result?.content?.[0]?.text || '{}');
    check('gateway up after auto-start', gwStatus2Body.ok === true && gwStatus2Body.up === true, JSON.stringify({ up: gwStatus2Body.up, pid: gwStatus2Body.pid }));
    mcp.kill();

    // ---------- 9. task lifecycle（无推理也能走完状态机） ----------
    const t = (await api('POST', '/tasks', { prompt: 'Reply with exactly: PONG', cwd: path.join(HOME, 'workspace'), timeoutSec: 20, waitSec: 25 })).body;
    check('task lifecycle reaches terminal state', t.ok && ['succeeded', 'failed', 'timeout'].includes(t.task?.status), JSON.stringify({ id: t.taskId, status: t.task?.status }));

    // ---------- 10. 非阻塞事件流：wait / extend / steer / cancel / task events ----------
    const nb = (await api('POST', '/tasks', { prompt: 'noop', cwd: path.join(HOME, 'workspace'), timeoutSec: 15, wait: false })).body;
    check('non-blocking task returns immediately', nb.ok && nb.taskId && nb.status, JSON.stringify({ id: nb.taskId, s: nb.status }));
    await new Promise((r) => setTimeout(r, 1500));
    const wt = (await api('GET', `/tasks/${nb.taskId}/wait?since=0&timeoutSec=2`)).body;
    check('task wait returns state/events', wt.ok && ['waiting', 'running', 'needs_answer', 'needs_peer'].includes(wt.state), JSON.stringify({ state: wt.state, ev: wt.events?.length }));
    const before = (await api('GET', `/tasks/${nb.taskId}`)).body.task;
    const extRes = (await api('POST', `/tasks/${nb.taskId}/extend`, { addSec: 30 })).body;
    check('task extend pushes deadline', extRes.ok && extRes.task.deadlineAt > before.deadlineAt, `${before.deadlineAt} -> ${extRes.task.deadlineAt}`);
    const steerRes = (await api('POST', `/tasks/${nb.taskId}/steer`, { text: 'steer-message' })).body;
    check('task steer queues inbox', steerRes.ok && steerRes.inboxId, JSON.stringify({ mode: steerRes.mode }));
    const tk = (await api('GET', `/tasks/${nb.taskId}/events?since=0`)).body;
    check('task events endpoint', tk.ok && Array.isArray(tk.events));
    // ---------- 10b. wait 能感知 needs_answer（双工关键路径） ----------
    const askP = api('POST', '/asks', { taskId: nb.taskId, question: 'pick?', options: ['a', 'b'], timeoutSec: 15 });
    await new Promise((r) => setTimeout(r, 400));
    const w2 = (await api('GET', `/tasks/${nb.taskId}/wait?since=${wt.since}&timeoutSec=3`)).body;
    check('task wait surfaces pending ask', w2.state === 'needs_answer' && Boolean(w2.ask?.id), JSON.stringify({ state: w2.state, ask: w2.ask?.id }));
    if (w2.ask?.id) await api('POST', `/asks/${w2.ask.id}/answer`, { answer: 'a' });
    await askP.catch(() => {});

    const cc = (await api('POST', `/tasks/${nb.taskId}/cancel`, {})).body;
    await new Promise((r) => setTimeout(r, 1500));
    const cc2 = (await api('GET', `/tasks/${nb.taskId}`)).body.task;
    check('task cancel sticks', cc.ok && cc2.status === 'cancelled', cc2.status);

    // ---------- 10c. B 端 zcode_bridge_ask defaultAnswer ----------
    const { spawn: spawn2 } = await import('node:child_process');
    const bs = spawn2(process.execPath, [path.join(ROOT, 'zcode-plugin', 'mcp', 'bridge-server.mjs')], {
      env: { ...process.env, ZCODE_BRIDGE_URL: `http://127.0.0.1:${PORT}` },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const bsPending = new Map();
    const bsRl = readline.createInterface({ input: bs.stdout });
    bsRl.on('line', (line) => {
      try { const m = JSON.parse(line); if (m.id !== undefined && bsPending.has(m.id)) { bsPending.get(m.id)(m); bsPending.delete(m.id); } } catch { /* ignore */ }
    });
    let bsNext = 1;
    const bsReq = (method, params, ms = 20000) => new Promise((resolve) => {
      const id = bsNext++;
      bsPending.set(id, resolve);
      bs.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => resolve({ timeout: true }), ms);
    });
    await bsReq('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke-b', version: '0.1' } });
    bs.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    const bsTools = await bsReq('tools/list', {});
    check('bridge tools/list (12 tools)', bsTools.result?.tools?.length === 12, `count=${bsTools.result?.tools?.length}`);
    const bsAsk = await bsReq('tools/call', { name: 'zcode_bridge_ask', arguments: { question: 'auto?', timeoutSec: 2, defaultAnswer: 'auto-yes' } }, 15000);
    const bsAskBody = JSON.parse(bsAsk.result?.content?.[0]?.text || '{}');
    check('bridge ask defaultAnswer fallback', bsAskBody.answer === 'auto-yes' && bsAskBody.answeredBy === 'default', JSON.stringify({ answer: bsAskBody.answer, by: bsAskBody.answeredBy }));
    bs.kill();

    // ---------- 10d. 任务树：parent/child + agent + batch wait + 级联取消 ----------
    const par = (await api('POST', '/tasks', { prompt: 'parent noop', cwd: path.join(HOME, 'workspace'), timeoutSec: 15, wait: false })).body;
    const ch = (await api('POST', '/tasks', { prompt: 'child noop', cwd: path.join(HOME, 'workspace'), timeoutSec: 15, wait: false, parentTaskId: par.taskId, agent: 'Explore', mode: 'plan' })).body;
    check('child task created with parent', ch.ok && ch.parentTaskId === par.taskId, JSON.stringify({ p: par.taskId, c: ch.taskId }));
    const tree = (await api('GET', `/tasks/tree/${par.taskId}`)).body;
    check('task tree has child', tree.ok && tree.tree?.children?.length === 1 && tree.tree.children[0].id === ch.taskId, JSON.stringify({ kids: tree.tree?.children?.length }));
    const wAll = (await api('POST', '/tasks/wait', { taskIds: [par.taskId, ch.taskId], mode: 'any', timeoutSec: 2 })).body;
    check('batch wait returns tasks', wAll.ok && Array.isArray(wAll.tasks) && wAll.tasks.length === 2, wAll.state);
    const kids = (await api('GET', `/tasks/${par.taskId}/children`)).body;
    check('children endpoint', kids.ok && kids.children.length === 1);
    const ag = (await api('GET', '/agents')).body;
    check('agents list non-empty', ag.ok && ag.agents?.some((x) => x.name === 'Explore'), `count=${ag.agents?.length}`);
    await api('POST', `/tasks/${par.taskId}/cancel`, { cascade: true });
    await new Promise((r) => setTimeout(r, 1200));
    const parT = (await api('GET', `/tasks/${par.taskId}`)).body.task;
    const chT = (await api('GET', `/tasks/${ch.taskId}`)).body.task;
    check('cascade cancel cancels child', parT.status === 'cancelled' && chT.status === 'cancelled', `${parT.status}/${chT.status}`);
  }
} finally {
  try {
    await fetch(`${BASE}/gateway/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    for (let i = 0; i < 20; i += 1) {
      const alive = await fetch(`${BASE}/status`).then((r) => r.ok).catch(() => false);
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  } catch { /* ignore */ }
  gateway.kill();
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
