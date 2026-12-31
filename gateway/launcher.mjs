// gateway/launcher.mjs — 网关进程的探测 / 拉起 / 停止 / 重启（供 MCP 端主动拉起使用）
// 设计要点：
//   - 探测：GET <url>/status（短超时），避免误判慢响应为掉线
//   - 拉起：detached spawn `node gateway/zcode-bridge.mjs`，stdout/stderr 追加到 <home>/gateway.log
//   - 单实例：<home>/gateway.lock 文件锁（wx 创建）+ pid 存活判断，防止多个 MCP 客户端并发重复拉起
//   - 停止：优先 POST /gateway/stop（优雅退出），失败再按 <home>/gateway.pid 强杀进程树
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'gateway', 'zcode-bridge.mjs');
const API = '/api/zcode-bridge';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

function paths() {
  const home = config.home;
  return {
    home,
    log: path.join(home, 'gateway.log'),
    pid: path.join(home, 'gateway.pid'),
    lock: path.join(home, 'gateway.lock'),
  };
}

export function normalizeUrl(url) {
  return String(url || `http://${config.host}:${config.port}`).replace(/\/$/, '');
}

export function isLoopbackUrl(url) {
  try {
    const u = new URL(url);
    return LOOPBACK.has(u.hostname);
  } catch { return false; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readPidFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(paths().pid, 'utf8'));
    return { pid: Number(raw.pid), port: raw.port ?? null, startedAt: raw.startedAt ?? null };
  } catch { return null; }
}

function readLock() {
  try { return JSON.parse(fs.readFileSync(paths().lock, 'utf8')); } catch { return null; }
}

async function probe(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}${API}/status`, { signal: controller.signal });
    if (!res.ok) return { up: false, statusCode: res.status };
    const data = await res.json().catch(() => ({}));
    return { up: data?.ok === true, version: data?.version || null, pid: data?.pid || null, status: data };
  } catch {
    return { up: false };
  } finally {
    clearTimeout(timer);
  }
}

/** 网关状态（不触发拉起） */
export async function gatewayStatus(url = normalizeUrl(), { timeoutMs = 1500 } = {}) {
  const u = normalizeUrl(url);
  const p = paths();
  const pidFile = readPidFile();
  const st = await probe(u, timeoutMs);
  return {
    ok: true,
    up: st.up,
    url: u,
    loopback: isLoopbackUrl(u),
    version: st.version || null,
    pid: st.pid || null,
    pidFile,
    pidFileAlive: Boolean(pidFile && pidAlive(pidFile.pid)),
    logFile: p.log,
    lockFile: p.lock,
    autoStart: autoStartEnabled(),
    bridgePath: BRIDGE,
  };
}

export function autoStartEnabled() {
  return process.env.ZCODE_BRIDGE_AUTOSTART !== '0';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 等网关就绪：轮询 /status 直到 up 或超时 */
async function waitUp(url, waitMs = 20000, intervalMs = 250) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const st = await probe(url, 1200);
    if (st.up) return st;
    await sleep(intervalMs);
  }
  return { up: false };
}

/**
 * 确保网关在运行：已运行直接返回；否则拉起并等待就绪。
 * @returns {{ok:boolean, started:boolean, already:boolean, waitedMs:number, status:object, error?:string}}
 */
export async function ensureGateway(url = normalizeUrl(), { waitMs = 20000, force = false } = {}) {
  const u = normalizeUrl(url);
  const t0 = Date.now();
  if (!force) {
    const before = await probe(u, 1500);
    if (before.up) {
      return { ok: true, started: false, already: true, waitedMs: 0, status: await gatewayStatus(u) };
    }
  } else {
    await stopGateway(u);
  }

  if (!isLoopbackUrl(u)) {
    return { ok: false, started: false, already: false, waitedMs: Date.now() - t0, status: await gatewayStatus(u), error: `gateway ${u} is not loopback; cannot spawn remotely` };
  }

  fs.mkdirSync(config.home, { recursive: true });
  const p = paths();

  // 单实例锁：已有其他客户端正在拉起 → 只等待
  let acquired = false;
  for (let i = 0; i < 3 && !acquired; i += 1) {
    try {
      const fd = fs.openSync(p.lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), url: u }));
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(p.lock, 'utf8')); } catch { /* broken lock */ }
      const ageMs = existing?.ts ? Date.now() - existing.ts : Infinity;
      if (existing && pidAlive(Number(existing.pid)) && ageMs < 30000) {
        break; // 别人在拉，等它
      }
      try { fs.unlinkSync(p.lock); } catch { /* ignore */ }
    }
  }

  let spawnError = null;
  let childPid = null;
  if (acquired) {
    try {
      const uObj = new URL(u);
      const env = { ...process.env };
      if (!env.ZCODE_BRIDGE_PORT) env.ZCODE_BRIDGE_PORT = uObj.port || '3081';
      if (!env.ZCODE_BRIDGE_HOST) env.ZCODE_BRIDGE_HOST = uObj.hostname;
      const logFd = fs.openSync(p.log, 'a');
      const child = spawn(process.execPath, [BRIDGE], {
        cwd: ROOT,
        env,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
      });
      childPid = child.pid || null;
      child.on('error', (err) => { spawnError = String(err?.message || err); });
      child.unref();
      // 父进程不再需要 fd
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    } catch (err) {
      spawnError = String(err?.message || err);
    }
  }

  const st = await waitUp(u, waitMs);
  if (acquired) {
    try {
      const lock = readLock();
      if (lock && lock.pid === process.pid) fs.unlinkSync(p.lock);
    } catch { /* ignore */ }
  }
  const status = await gatewayStatus(u);
  const ok = Boolean(st.up);
  return {
    ok,
    started: ok,
    spawned: acquired && ok,
    already: false,
    waitedMs: Date.now() - t0,
    spawnedPid: childPid,
    status,
    ...(ok ? {} : { error: spawnError || `gateway did not become ready within ${waitMs}ms` }),
  };
}

/** 停止网关：优先 HTTP 优雅退出，失败则按 pid 文件杀进程树 */
export async function stopGateway(url = normalizeUrl(), { waitMs = 8000 } = {}) {
  const u = normalizeUrl(url);
  const before = await probe(u, 1500);
  if (before.up) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      await fetch(`${u}${API}/gateway/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
        signal: controller.signal,
      }).catch(() => {});
    } finally {
      clearTimeout(timer);
    }
  }
  // 等进程退出
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const st = await probe(u, 600);
    if (!st.up && !pidAlive(Number(readPidFile()?.pid))) break;
    await sleep(200);
  }
  // 兜底：仍在跑就按 pid 杀
  const st = await probe(u, 800);
  if (st.up || pidAlive(Number(readPidFile()?.pid))) {
    const pid = st.pid || readPidFile()?.pid;
    if (pid) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          process.kill(pid, 'SIGKILL');
        }
      } catch { /* ignore */ }
    }
    const dl2 = Date.now() + 3000;
    while (Date.now() < dl2) {
      if (!(await probe(u, 500)).up) break;
      await sleep(150);
    }
  }
  try { fs.rmSync(paths().lock, { force: true }); } catch { /* ignore */ }
  const after = await gatewayStatus(u);
  return { ok: true, stopped: !after.up, status: after };
}

/** 重启网关 */
export async function restartGateway(url = normalizeUrl(), opts = {}) {
  await stopGateway(url);
  return ensureGateway(url, { ...opts, force: false });
}

export default { gatewayStatus, ensureGateway, stopGateway, restartGateway, autoStartEnabled, isLoopbackUrl, normalizeUrl, ROOT };
