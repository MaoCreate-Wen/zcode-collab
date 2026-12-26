// gateway/store.mjs — 任务 / 事件 / peer / inbox / ask 的落盘存储
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const EVENT_RING = 4000;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export class Store {
  constructor(home) {
    this.home = home;
    fs.mkdirSync(home, { recursive: true });
    this.files = {
      tasks: path.join(home, 'tasks.json'),
      events: path.join(home, 'events.ndjson'),
      peers: path.join(home, 'peers.json'),
      peerCalls: path.join(home, 'peer-calls.json'),
      inbox: path.join(home, 'inbox.json'),
      asks: path.join(home, 'asks.json'),
    };
    this.tasks = readJson(this.files.tasks, {});
    // 兼容旧版：key 与 task.id 不一致时按 task.id 重新挂载
    for (const [key, task] of Object.entries(this.tasks)) {
      if (task && task.id && key !== task.id) {
        this.tasks[task.id] = task;
        delete this.tasks[key];
      }
    }
    this.peers = readJson(this.files.peers, {});
    this.peerCalls = readJson(this.files.peerCalls, {});
    this.inbox = readJson(this.files.inbox, []);
    this.asks = readJson(this.files.asks, {});
    this.events = [];
    this.seq = 0;
    this.subscribers = new Set();
    this.askWaiters = new Map();
    this.#replayEvents();
  }

  #replayEvents() {
    try {
      const raw = fs.readFileSync(this.files.events, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      for (const line of lines.slice(-EVENT_RING)) {
        try {
          const ev = JSON.parse(line);
          this.events.push(ev);
          if (ev.seq > this.seq) this.seq = ev.seq;
        } catch { /* skip broken line */ }
      }
    } catch { /* first run */ }
  }

  newId(prefix) {
    return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
  }

  // ---------- tasks ----------
  createTask(spec) {
    const id = spec.id || this.newId('task');
    const now = Date.now();
    const parentId = spec.parentTaskId || null;
    const parent = parentId ? this.tasks[parentId] : null;
    const task = {
      id,
      status: 'queued',
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      parentTaskId: parent ? parent.id : null,
      rootTaskId: parent ? parent.rootTaskId : id,
      depth: parent ? (parent.depth || 0) + 1 : 0,
      children: [],
      ...spec,
    };
    this.tasks[id] = task;
    if (parent) {
      parent.children = Array.isArray(parent.children) ? parent.children : [];
      if (!parent.children.includes(id)) parent.children.push(id);
    }
    this.#saveTasks();
    return task;
  }

  updateTask(id, patch) {
    const task = this.tasks[id];
    if (!task) return null;
    Object.assign(task, patch);
    this.#saveTasks();
    return task;
  }

  getTask(id) {
    return this.tasks[id] || null;
  }

  listTasks({ status, lane, limit = 50 } = {}) {
    return Object.values(this.tasks)
      .filter((t) => (!status || t.status === status) && (!lane || t.lane === lane))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }


  listChildren(taskId) {
    const t = this.tasks[taskId];
    if (!t) return [];
    return (t.children || []).map((id) => this.tasks[id]).filter(Boolean);
  }

  descendants(taskId) {
    const out = [];
    const walk = (id) => {
      for (const cid of (this.tasks[id]?.children || [])) {
        const c = this.tasks[cid];
        if (c) { out.push(c); walk(cid); }
      }
    };
    walk(taskId);
    return out;
  }

  findByIdempotencyKey(key) {
    if (!key) return null;
    return Object.values(this.tasks).find((t) => t.idempotencyKey === key) || null;
  }

  taskTree(rootId) {
    const build = (t) => ({
      id: t.id,
      parentTaskId: t.parentTaskId || null,
      rootTaskId: t.rootTaskId || t.id,
      depth: t.depth || 0,
      status: t.status,
      kind: t.kind || 'task',
      agent: t.agent || null,
      title: t.title || null,
      cwd: t.cwd,
      lane: t.lane || null,
      sessionId: t.sessionId || null,
      response: t.status === 'succeeded' ? t.response : undefined,
      error: t.error || null,
      reason: t.reason || null,
      usage: t.usage || null,
      partial: t.partial || null,
      createdAt: t.createdAt,
      finishedAt: t.finishedAt || null,
      children: (t.children || []).map((id) => this.tasks[id]).filter(Boolean).map(build),
    });
    const root = this.tasks[rootId];
    return root ? build(root) : null;
  }

  #saveTasks() {
    writeJsonAtomic(this.files.tasks, this.tasks);
  }

  /** 轻量触摸：更新活动时间/会话 id，500ms 防抖落盘（hook 事件高频，避免每条都写盘） */
  touchTask(id, patch) {
    const t = this.tasks[id];
    if (!t) return null;
    Object.assign(t, patch);
    if (!this.touchTimer) {
      this.touchTimer = setTimeout(() => {
        this.touchTimer = null;
        try { this.#saveTasks(); } catch { /* ignore */ }
      }, 500);
      this.touchTimer.unref?.();
    }
    return t;
  }

  queuePosition(id) {
    const queued = Object.values(this.tasks)
      .filter((t) => t.status === 'queued' && !t.cancelled)
      .sort((a, b) => a.createdAt - b.createdAt);
    const idx = queued.findIndex((t) => t.id === id);
    return idx >= 0 ? idx + 1 : 0;
  }

  // ---------- events ----------
  addEvent(type, data = {}) {
    const ev = { seq: ++this.seq, ts: Date.now(), type, ...data };
    this.events.push(ev);
    if (this.events.length > EVENT_RING) this.events.splice(0, this.events.length - EVENT_RING);
    try {
      fs.appendFileSync(this.files.events, `${JSON.stringify(ev)}\n`, 'utf8');
    } catch { /* ignore disk errors */ }
    // 事件驱动任务状态：刷新 lastActivityAt，并尽早捕获 sessionId（hook SessionStart 等）
    if (data.taskId && this.tasks[data.taskId] && !String(type).startsWith('task.')) {
      const patch = { lastActivityAt: ev.ts };
      if (data.sessionId && !this.tasks[data.taskId].sessionId) patch.sessionId = data.sessionId;
      this.touchTask(data.taskId, patch);
    }
    for (const fn of this.subscribers) {
      try { fn(ev); } catch { /* ignore subscriber errors */ }
    }
    return ev;
  }

  listEvents(since = 0, limit = 200, taskId) {
    const list = taskId ? this.events.filter((e) => e.taskId === taskId) : this.events;
    return list.filter((e) => e.seq > since).slice(0, limit);
  }

  /** 某任务的事件（含 task.* 与 hook.* / bridge.*） */
  listTaskEvents(taskId, since = 0, limit = 200) {
    return this.events.filter((e) => e.taskId === taskId && e.seq > since).slice(0, limit);
  }

  /** 兼容：旧调用方传 2 个参数（since, limit），第三个参数 taskId 可选 */
  pendingAsksFor(taskId) {
    return this.pendingAsks().filter((a) => a.taskId === taskId);
  }

  pendingPeerCallsFor(taskId) {
    return Object.values(this.peerCalls).filter((c) => c.status === 'pending' && c.taskId === taskId);
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  // ---------- peers (A 端可被 B 端反向调用) ----------
  registerPeer(name, tools) {
    this.peers[name] = { name, tools, updatedAt: Date.now() };
    writeJsonAtomic(this.files.peers, this.peers);
    return this.peers[name];
  }

  listPeers() {
    return Object.values(this.peers);
  }

  addPeerCall(call) {
    const id = this.newId('pcall');
    const record = { id, status: 'pending', createdAt: Date.now(), ...call };
    this.peerCalls[id] = record;
    writeJsonAtomic(this.files.peerCalls, this.peerCalls);
    return record;
  }

  getPeerCall(id) {
    return this.peerCalls[id] || null;
  }

  pendingPeerCalls(peer) {
    return Object.values(this.peerCalls)
      .filter((c) => c.status === 'pending' && (!peer || c.peer === peer));
  }

  resolvePeerCall(id, result, error) {
    const call = this.getPeerCall(id);
    if (!call) return null;
    call.status = error ? 'error' : 'done';
    call.result = result ?? null;
    call.error = error || null;
    call.resolvedAt = Date.now();
    writeJsonAtomic(this.files.peerCalls, this.peerCalls);
    return call;
  }

  // ---------- inbox (A → B 消息投递) ----------
  pushInbox(msg) {
    const record = { id: this.newId('inbox'), createdAt: Date.now(), ...msg };
    this.inbox.push(record);
    if (this.inbox.length > 500) this.inbox.splice(0, this.inbox.length - 500);
    writeJsonAtomic(this.files.inbox, this.inbox);
    return record;
  }

  drainInbox({ taskId, sessionId } = {}) {
    const picked = this.inbox.filter((m) => !m.read && (!taskId || m.taskId === taskId)
      && (!sessionId || m.sessionId === sessionId));
    for (const m of picked) m.read = true;
    if (picked.length) writeJsonAtomic(this.files.inbox, this.inbox);
    return picked;
  }

  // ---------- asks (B → A 阻塞式提问) ----------
  createAsk({ taskId, sessionId, question, options, timeoutSec = 120 }) {
    const id = this.newId('ask');
    const record = {
      id, taskId, sessionId, question, options, timeoutSec,
      status: 'pending', createdAt: Date.now(), answer: null,
    };
    this.asks[id] = record;
    writeJsonAtomic(this.files.asks, this.asks);
    return record;
  }

  answerAsk(id, answer) {
    const ask = this.asks[id];
    if (!ask) return null;
    ask.status = 'answered';
    ask.answer = answer;
    ask.answeredAt = Date.now();
    writeJsonAtomic(this.files.asks, this.asks);
    const waiter = this.askWaiters.get(id);
    if (waiter) { waiter(answer); this.askWaiters.delete(id); }
    return ask;
  }

  waitAsk(id, timeoutSec) {
    const ask = this.asks[id];
    if (!ask) return Promise.resolve(null);
    if (ask.status === 'answered') return Promise.resolve(ask.answer);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.askWaiters.delete(id);
        ask.status = 'timeout';
        writeJsonAtomic(this.files.asks, this.asks);
        resolve(null);
      }, Math.max(1, timeoutSec) * 1000);
      this.askWaiters.set(id, (answer) => { clearTimeout(timer); resolve(answer); });
    });
  }

  pendingAsks() {
    return Object.values(this.asks).filter((a) => a.status === 'pending');
  }

  getAsk(id) {
    return this.asks[id] || null;
  }
}
