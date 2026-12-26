// gateway/zcode-driver.mjs — ZCode Protocol（app-server）双向 JSONL 驱动
//
// 协议要点（zcode 0.17.x 实测）：
//   - 帧格式：一行一个 JSON，没有 jsonrpc 字段
//   - 请求：{id, method, params}；响应：{id, result} / {id, error}
//   - 通知：{method, params}（无 id）
//   - 服务端也会反向发请求（id 形如 "server-1"），客户端必须回 {id, result}
//     常见：session/requestRuntimePreferences、interaction/requestPermission、
//           interaction/requestUserInput、interaction/requestProviderRuntimeHeaders
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import { config } from './config.mjs';

const DEFAULT_SERVER_REQUESTS = {
  'session/requestRuntimePreferences': () => ({ nativeSearchEnhancementsEnabled: false }),
  'interaction/requestProviderRuntimeHeaders': () => ({}),
  'interaction/requestOfficialMcpAuthHeaders': () => ({}),
  'interaction/requestPermission': () => ({ optionId: 'deny', freeText: 'denied by zcode-collab default policy' }),
  'interaction/requestUserInput': () => ({ action: 'decline' }),
};

export class ZcodeAppServer {
  constructor({
    zcodeCjs = config.zcodeCjs,
    node = config.node,
    env = {},
    cwd = config.workspace,
    onNotification = () => {},
    onServerRequest = null,
    requestTimeoutMs = 30000,
  } = {}) {
    this.zcodeCjs = zcodeCjs;
    this.node = node;
    this.env = env;
    this.cwd = cwd;
    this.onNotification = onNotification;
    this.onServerRequest = onServerRequest;
    this.requestTimeoutMs = requestTimeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.ready = false;
    this.readyWaiters = [];
    this.lastError = null;
  }

  async start() {
    if (!this.zcodeCjs) throw new Error('zcode.cjs not found; set ZCODE_CJS');
    try { fs.mkdirSync(this.cwd, { recursive: true }); } catch { /* ignore */ }
    this.proc = spawn(this.node, [this.zcodeCjs, 'app-server'], {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stderr.on('data', (chunk) => { this.lastError = chunk.toString('utf8').slice(-2000); });
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => this.#handleLine(line));
    this.proc.on('exit', (code) => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`app-server exited (${code})`));
      }
      this.pending.clear();
      this.#markReady();
    });
    await this.#waitReady(10000);
    return this;
  }

  #waitReady(ms) {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.ready = true; resolve(); }, ms);
      this.readyWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  #markReady() {
    if (this.ready) return;
    this.ready = true;
    for (const w of this.readyWaiters.splice(0)) w();
  }

  #write(obj) {
    if (!this.proc || this.proc.killed) return;
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  #handleLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    // 服务端 → 客户端 请求
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.#answerServerRequest(msg);
      return;
    }
    // 响应
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'app-server error');
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    // 通知
    if (msg.method) {
      if (msg.method === 'startup/storageState' && msg.params?.phase === 'ready') this.#markReady();
      this.onNotification(msg.method, msg.params || {});
    }
  }

  async #answerServerRequest(msg) {
    let result;
    try {
      if (this.onServerRequest) result = await this.onServerRequest(msg.method, msg.params || {});
      if (result === undefined) {
        const fallback = DEFAULT_SERVER_REQUESTS[msg.method];
        result = fallback ? fallback(msg.params || {}) : {};
      }
      this.#write({ id: msg.id, result });
    } catch (err) {
      this.#write({ id: msg.id, error: { code: -32603, message: String(err?.message || err) } });
    }
  }

  request(method, params = {}, timeoutMs = this.requestTimeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.#write({ id, method, params });
    });
  }

  async stop() {
    try { this.proc?.stdin.end(); } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (!this.proc || this.proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { this.proc.kill(); } catch { /* ignore */ } resolve(); }, 1500);
      this.proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}

/** 一次性启动 app-server 执行 fn(app)，结束后自动关闭 */
export async function withAppServer(fn, opts = {}) {
  const app = new ZcodeAppServer(opts);
  try {
    await app.start();
    return await fn(app);
  } finally {
    await app.stop();
  }
}

/** 会话列表（可按工作区过滤） */
export async function listZcodeSessions({ workspace, limit = 50 } = {}) {
  return withAppServer(async (app) => {
    const res = await app.request('session/list', {}, 20000);
    let sessions = res.sessions || [];
    if (workspace) {
      const target = String(workspace).toLowerCase().replace(/\//g, '\\');
      sessions = sessions.filter((s) => String(s.workspace?.workspacePath || '').toLowerCase().replace(/\//g, '\\') === target);
    }
    return sessions.slice(0, limit);
  });
}

/** 读取会话（resume 会加载会话并返回 messages） */
export async function readZcodeSession(sessionId, { onNotification, onServerRequest } = {}) {
  return withAppServer(async (app) => {
    const res = await app.request('session/resume', { sessionId }, 60000);
    return { sessionId, messages: res.messages || [] };
  }, { onNotification, onServerRequest });
}

/** 会话动作：resume/fork/compact/close/setModel/setMode/setThoughtLevel/goal/send */
export async function actOnSession(sessionId, action, payload = {}) {
  return withAppServer(async (app) => {
    const loaded = await app.request('session/resume', { sessionId }, 60000);
    switch (action) {
      case 'resume':
        return { sessionId, messages: loaded.messages || [] };
      case 'fork':
        return app.request('session/fork', { sessionId, ...payload }, 60000);
      case 'compact':
        return app.request('session/compact', { sessionId, ...payload }, 60000);
      case 'close':
        return app.request('session/close', { sessionId }, 30000);
      case 'setModel':
        return app.request('session/setModel', { sessionId, ...payload }, 30000);
      case 'setMode':
        return app.request('session/setMode', { sessionId, ...payload }, 30000);
      case 'setThoughtLevel':
        return app.request('session/setThoughtLevel', { sessionId, ...payload }, 30000);
      case 'goal':
        return app.request('session/goal', { sessionId, ...payload }, 30000);
      case 'send':
        return app.request('session/send', { sessionId, ...payload }, 120000);
      default:
        throw new Error(`unknown session action: ${action}`);
    }
  });
}
