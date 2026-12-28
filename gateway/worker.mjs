// gateway/worker.mjs — 把任务交给 ZCode 无头会话执行（zcode -p --json）
// 支持：lane 串行、全局并发槽、两档超时（maxDuration / idle）、软超时、extend、取消、部分产物
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { config } from './config.mjs';
import { execCommand } from './exec.mjs';
import { registerTaskInIndex, findLatestSessionInDir, sessionActivity, sessionLogActivity, readSessionParts } from './task-index.mjs';
import { findAgent } from './agents.mjs';
import { getDigest, recordHandoff } from './digest.mjs';
import { resolveContextWindow, usagePct, usageRatioPct } from './context-window.mjs';

const laneChains = new Map();
const running = new Map(); // taskId -> { child }
let activeSlots = 0;
const slotWaiters = [];

function acquireSlot() {
  if (activeSlots < config.maxConcurrency) {
    activeSlots += 1;
    return Promise.resolve(releaseSlot);
  }
  return new Promise((resolve) => {
    slotWaiters.push(() => { activeSlots += 1; resolve(releaseSlot); });
  });
}

function releaseSlot() {
  activeSlots = Math.max(0, activeSlots - 1);
  const next = slotWaiters.shift();
  if (next) next();
}

function acquireLane(lane) {
  if (!lane) return Promise.resolve(() => {});
  const prev = laneChains.get(lane) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  laneChains.set(lane, prev.then(() => gate));
  return prev.then(() => release);
}

const WORKER_PREAMBLE = (task) => `[zcode-collab worker]
task_id: ${task.id}
你正在被外部 Lead（MCP 客户端）通过 zcode-collab 网关派发执行任务。
- 开工先看收件箱：调用 zcode_bridge_inbox（drain:true），每完成一个里程碑再看一次
- 进度汇报：调用 MCP 工具 zcode_bridge_notify（若可用）
- 需要 Lead 决策：调用 zcode_bridge_ask（带 defaultAnswer，超时按默认继续）
- 反向委派给 Lead：调用 zcode_bridge_delegate
- 需要子任务：调用 zcode_bridge_spawn（返回 childTaskId）→ zcode_bridge_wait_child 等结果；zcode_bridge_children 查看子任务；zcode_bridge_message 给子任务/父任务发消息
- 最终结果直接作为回答返回即可。
- 项目画像/交接摘要在本消息末尾；除非确需改动某文件，不要重新遍历或通读整个工作区。
---
`;

function buildPrompt(task) {
  let body = task.prompt || '';
  if (task.raw) return body;
  let head = WORKER_PREAMBLE(task);
  if (task.agent && task.agentBody) {
    head += `\n[role: ${task.agent}]\n${task.agentBody}\n---\n`;
  }
  if (task.resultJson) {
    body += '\n\n---\n最终回答只输出一个 JSON 对象（不要加代码围栏），包含结论与改动清单等字段。';
  }
  const ctx = [task.digestText, task.handoffText].filter(Boolean).join('\n\n');
  return `${head}${body}${ctx ? `\n\n---\n${ctx}` : ''}`;
}

export function buildZcodeArgs(task) {
  const args = [config.zcodeCjs, '-p', buildPrompt(task), '--cwd', task.cwd, '--mode', task.mode || config.defaultMode, '--json'];
  if (task.resume) args.push('--resume', task.resume);
  for (const a of task.attach || []) args.push('--attach', a);
  if (task.target) args.push('--target', task.target);
  if (task.workflowMode) args.push('--workflow-mode', task.workflowMode);
  if (task.surface) args.push('--surface', task.surface);
  return args;
}

function extractJsonObjects(text) {
  const objs = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('{', i);
    if (start === -1) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = start; j < text.length; j += 1) {
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end === -1) break;
    const candidate = text.slice(start, end + 1);
    if (candidate.length >= 20) {
      try {
        const obj = JSON.parse(candidate);
        if (obj && typeof obj === 'object') objs.push(obj);
      } catch { /* not json, keep scanning */ }
    }
    i = end + 1;
  }
  return objs;
}

// zcode -p --json 有两种输出形态，且可能落在 stdout 或 stderr：
//   1) 单行紧凑：{"type":"result","sessionId":...,"response":...}
//   2) 多行美化：{"sessionId":...,"traceId":...,"response":...,"usage":...}（无 type 字段）
function parseResult(stdout, stderr = '') {
  for (const src of [stderr, stdout]) {
    const objs = extractJsonObjects(src || '');
    for (let i = objs.length - 1; i >= 0; i -= 1) {
      const o = objs[i];
      if (o.type === 'result' || (typeof o.sessionId === 'string' && typeof o.response === 'string')) return o;
    }
  }
  return null;
}

function killTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* ignore */ }
}

async function collectPartial(cwd, sessionId, sinceTs = 0) {
  const r = await execCommand({ command: 'git status --porcelain', cwd, timeoutSec: 15 });
  const files = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    .map((s) => s.replace(/^..\s+/, '')).slice(0, 500);
  let lastText = '';
  let textParts = 0;
  if (sessionId) {
    const parts = readSessionParts(sessionId, sinceTs, 400);
    for (const p of parts) {
      if (p.type === 'text' && p.text.trim()) { lastText = p.text.slice(-4000); textParts += 1; }
    }
  }
  return { changedFiles: files, git: r.code === 0, lastText, textParts };
}

/**
 * 会话亲和决策（纯函数，便于单测）。
 * 默认复用；只有命中跳过条件才新开会话。
 * @returns {{allowReuse:boolean, autoResume:string|null, autoResumeReason:object|null, reuseDecision:string}}
 */
export function decideSessionReuse(tasks, opts) {
  const {
    cwd, agent, mode, freshSession, raw, resume, isChild,
    window: win, maxAgeMs, maxTimes, maxContextPct, reuseEnabled, now,
  } = opts;
  const allowReuse = Boolean(reuseEnabled) && !resume && !raw && !isChild && !freshSession;
  if (!allowReuse) {
    let reason = 'fresh';
    if (freshSession) reason = 'fresh(requested)';
    else if (isChild) reason = 'fresh(child)';
    else if (raw) reason = 'fresh(raw)';
    else if (!reuseEnabled) reason = 'fresh(disabled)';
    return { allowReuse, autoResume: null, autoResumeReason: null, reuseDecision: reason };
  }

  // 会话级聚合：同一 sessionId 视为同一个"工作上下文"
  const bySession = new Map();
  for (const t of Object.values(tasks || {})) {
    if (!t.sessionId || t.cwd !== cwd) continue;
    if ((t.agent || null) !== (agent || null)) continue;
    if (t.mode !== mode) continue;
    if (!['succeeded', 'failed', 'timeout'].includes(t.status)) continue;
    const prev = bySession.get(t.sessionId);
    const at = t.finishedAt || 0;
    if (!prev) {
      bySession.set(t.sessionId, {
        sessionId: t.sessionId, lastAt: at, lastTaskId: t.id, taskCount: 1,
        lastRatio: usageRatioPct(t, win), lastPct: usagePct(t, win), lastStatus: t.status,
      });
    } else {
      prev.taskCount += 1;
      if (at >= prev.lastAt) {
        prev.lastAt = at;
        prev.lastTaskId = t.id;
        prev.lastRatio = usageRatioPct(t, win);
        prev.lastPct = usagePct(t, win);
        prev.lastStatus = t.status;
      }
    }
  }

  let skip = null;
  const candidates = [...bySession.values()].sort((a, b) => b.lastAt - a.lastAt);
  for (const c of candidates) {
    const idleMs = now - c.lastAt;
    if (idleMs >= maxAgeMs) { skip = 'fresh(stale)'; continue; }
    if (c.taskCount > maxTimes) { skip = 'fresh(count)'; continue; }
    if (c.lastRatio !== null && c.lastRatio >= maxContextPct) { skip = 'fresh(context)'; continue; }
    if (c.lastStatus === 'failed' && c.taskCount > 1) { skip = 'fresh(last-failed)'; continue; }
    return {
      allowReuse,
      autoResume: c.sessionId,
      autoResumeReason: {
        fromTaskId: c.lastTaskId,
        idleSec: Math.round(idleMs / 1000),
        contextPct: c.lastPct,
        tasksInSession: c.taskCount,
      },
      reuseDecision: 'reuse',
    };
  }
  return { allowReuse, autoResume: null, autoResumeReason: null, reuseDecision: skip || 'fresh' };
}

/** headless 没有权限客户端（ask 一律被 DenyPermissionBroker 拒），非 plan 任务统一以 yolo 全权限执行 */
export function resolveEffectiveMode(requested) {
  const req = requested || config.defaultMode;
  if (!config.fullAccess) return req;
  return req === 'plan' ? 'plan' : 'yolo';
}

export async function startTask(store, spec) {
  const cwd = ensureDir(spec.cwd || config.workspace);
  const id = store.newId('task');
  const maxDuration = Number(spec.timeoutSec || config.defaultTimeoutSec);
  const requestedMode = spec.mode || config.defaultMode;
  const parent = spec.parentTaskId ? store.getTask(spec.parentTaskId) : null;
  if (spec.parentTaskId && !parent) throw new Error(`parent task not found: ${spec.parentTaskId}`);
  const depth = parent ? (parent.depth || 0) + 1 : 0;
  const maxDepth = Number(spec.maxDepth ?? parent?.maxDepth ?? config.maxDepth);
  if (depth > maxDepth) throw new Error(`maxDepth ${maxDepth} exceeded`);
  const siblings = parent ? (parent.children || []).length : 0;
  if (parent && siblings >= Number(parent.maxChildren ?? config.maxChildren)) throw new Error('maxChildren exceeded');
  let agentDef = null;
  if (spec.agent) {
    agentDef = findAgent(spec.agent);
    if (!agentDef) throw new Error(`agent not found: ${spec.agent}`);
  }

  // ---- 会话亲和（session affinity）：同类任务默认续在原会话，只有必要时才新开 ----
  // 关闭条件（任一命中才新开会话）：
  //   a) 显式 spec.resume / spec.freshSession
  //   b) raw 任务（review 等需要干净上下文）
  //   c) 子任务（父子同会话会互相污染）
  //   d) 该会话上下文占用 ≥ 阈值（真实窗口来自 ZCode 配置）
  //   e) 会话空闲太久 / 复用次数到顶 / 上次是失败且未成功过
  const winInfo = resolveContextWindow();
  const ctxLimitPct = config.reuseMaxContextPct;
  const decision = decideSessionReuse(store.tasks, {
    cwd,
    agent: agentDef ? agentDef.name : null,
    mode: resolveEffectiveMode(requestedMode),
    freshSession: Boolean(spec.freshSession),
    raw: Boolean(spec.raw),
    resume: spec.resume || null,
    isChild: Boolean(parent),
    window: winInfo.window,
    maxAgeMs: config.reuseMaxAgeMs,
    maxTimes: config.reuseMaxTimes,
    maxContextPct: ctxLimitPct,
    reuseEnabled: config.reuseSession,
    now: Date.now(),
  });
  const autoResume = decision.autoResume;
  const autoResumeReason = decision.autoResumeReason;
  const reuseDecision = decision.reuseDecision;
  const allowReuse = decision.allowReuse;

  if (autoResume) {
    store.addEvent('task.session_reuse_planned', {
      taskId: id, sessionId: autoResume, fromTaskId: autoResumeReason.fromTaskId,
      contextPct: autoResumeReason.contextPct, limitPct: ctxLimitPct,
      tasksInSession: autoResumeReason.tasksInSession, window: winInfo.window, windowSource: winInfo.source,
    });
  } else {
    store.addEvent('task.session_fresh_planned', {
      taskId: id, reason: reuseDecision, limitPct: ctxLimitPct,
      window: winInfo.window, windowSource: winInfo.source, provider: winInfo.providerName, model: winInfo.modelId,
    });
  }
  const resumeSession = spec.resume || autoResume;

  // ---- 项目画像 / 交接摘要：新会话直接拿到，不必重读工作区 ----
  let digestText = null;
  let handoffText = null;
  let digestInfo = null;
  if (config.digest && !spec.raw && !spec.noDigest && !resumeSession) {
    try {
      const d = await getDigest(cwd, { refresh: Boolean(spec.refreshDigest) });
      if (d) {
        digestText = d.text;
        handoffText = d.handoff || null;
        digestInfo = { hash: d.hash, cached: d.cached, ageSec: d.ageSec, gitHead: d.gitHead };
      }
    } catch { /* 画像失败不影响任务 */ }
  }

  const task = store.createTask({
    id,
    prompt: spec.prompt,
    title: spec.title || null,
    cwd: spec.cwd,
    lane: spec.lane || null,
    mode: resolveEffectiveMode(requestedMode),
    requestedMode,
    parentTaskId: parent ? parent.id : null,
    maxDepth,
    agent: agentDef ? agentDef.name : null,
    agentBody: agentDef?.body || null,
    tokenBudget: spec.tokenBudget ?? null,
    idempotencyKey: spec.idempotencyKey || null,
    resultJson: Boolean(spec.resultJson),
    resume: resumeSession,
    autoResume: autoResume ? autoResumeReason : null,
    reuseDecision,
    contextWindowInfo: { window: winInfo.window, source: winInfo.source, provider: winInfo.providerName, model: winInfo.modelId },
    digestInfo,
    digestText,
    handoffText,
    reuseTimes: 0,
    attach: spec.attach || [],
    target: spec.target || null,
    workflowMode: spec.workflowMode || null,
    surface: spec.surface || null,
    commit: Boolean(spec.commit),
    raw: Boolean(spec.raw),
    timeoutSec: maxDuration,
    maxDurationSec: maxDuration,
    idleTimeoutSec: Math.max(Number(spec.idleTimeoutSec ?? config.idleTimeoutSec), config.minIdleTimeoutSec),
    autoExtends: 0,
    kind: spec.kind || 'task',
  });
  if (autoResume && autoResumeReason?.fromTaskId) {
    store.addEvent('task.session_reused', {
      taskId: task.id, sessionId: autoResume, fromTaskId: autoResumeReason.fromTaskId,
      idleSec: autoResumeReason.idleSec, contextPct: autoResumeReason.contextPct,
    });
  }
  store.addEvent('task.created', { taskId: task.id, lane: task.lane, cwd: task.cwd, kind: task.kind, digest: digestInfo ? digestInfo.hash : null });
  const done = runTask(store, task);
  return { task, done };
}

async function runTask(store, task) {
  const release = await acquireLane(task.lane);
  let child = null;
  try {
    if (task.cancelled || task.status === 'cancelled') {
      store.updateTask(task.id, { status: 'cancelled', finishedAt: Date.now() });
      return store.getTask(task.id);
    }
    const slot = await acquireSlot();
    try {
      if (store.getTask(task.id)?.status === 'cancelled') {
        return store.getTask(task.id);
      }
      const started = Date.now();
      const maxDurMs = Math.max(5, task.maxDurationSec || task.timeoutSec || config.defaultTimeoutSec) * 1000;
      store.updateTask(task.id, {
        status: 'running',
        startedAt: started,
        lastActivityAt: started,
        deadlineAt: started + maxDurMs,
        softTimeoutAt: started + Math.floor(maxDurMs * 0.8),
        softTimeoutFired: false,
      });
      store.addEvent('task.started', { taskId: task.id, mode: task.mode, cwd: task.cwd });

      const args = buildZcodeArgs(task);
      const env = {
        ...process.env,
        ZCODE_BRIDGE_URL: `http://${config.host}:${config.port}`,
        ZCODE_BRIDGE_TASK_ID: task.id,
      };
      const idleMs = Math.max(0, task.idleTimeoutSec ?? config.idleTimeoutSec) * 1000;

      const result = await new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let killReason = null;

        child = spawn(config.node, args, { cwd: task.cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        running.set(task.id, { child });

        let tick = 0;
        let partCursor = Date.now();
        const watcher = setInterval(() => {
          const cur = store.getTask(task.id);
          if (!cur || !child) return;
          const now = Date.now();
          // 心跳：模型思考期间没有 hook 事件，用 session.time_updated 续命
          tick += 1;
          if (tick % 2 === 0 && cur.sessionId) {
            const act = Math.max(sessionActivity(cur.sessionId), sessionLogActivity(cur.sessionId));
            if (act > (cur.lastActivityAt || 0)) store.touchTask(task.id, { lastActivityAt: act });
            const parts = readSessionParts(cur.sessionId, partCursor);
            for (const part of parts) {
              if (part.ts > partCursor) partCursor = part.ts;
              if (part.type === 'text' && !part.text.startsWith('[zcode-collab worker]')) {
                store.addEvent('task.progress', { taskId: task.id, sessionId: cur.sessionId, text: part.text.slice(0, 2000) });
              }
            }
          }
          if (cur.status === 'cancelled') {
            if (!killReason) killReason = 'cancelled';
            killTree(child);
            return;
          }
          const last = cur.lastActivityAt || cur.startedAt || started;
          const activityAge = now - last;
          const hadActivity = last > (cur.startedAt || started);
          const canAutoExtend = config.autoExtend && hadActivity
            && (cur.autoExtends || 0) < config.autoExtendMax
            && activityAge <= config.autoExtendWindowSec * 1000;
          const doAutoExtend = (trigger) => {
            const span = Math.max(1000, (cur.deadlineAt || now) - (cur.startedAt || started));
            const addMs = Math.max(config.autoExtendMinSec * 1000, Math.round(span * 0.5));
            const deadlineAt = Math.max(cur.deadlineAt || now, now) + addMs;
            const autoExtends = (cur.autoExtends || 0) + 1;
            const totalSec = Math.round((deadlineAt - (cur.startedAt || started)) / 1000);
            store.updateTask(task.id, {
              deadlineAt, autoExtends, maxDurationSec: totalSec, timeoutSec: totalSec,
              softTimeoutFired: false,
              softTimeoutAt: now + Math.floor(addMs * 0.8),
            });
            store.addEvent('task.auto_extended', {
              taskId: task.id, trigger, addSec: Math.round(addMs / 1000), deadlineAt, autoExtends, activityAgeMs: activityAge,
            });
          };

          if (cur.deadlineAt && now >= cur.deadlineAt) {
            if (canAutoExtend) { doAutoExtend('deadline'); return; }
            if (!killReason) killReason = 'timeout';
            killTree(child);
            return;
          }
          if (!cur.softTimeoutFired && cur.softTimeoutAt && now >= cur.softTimeoutAt) {
            if (canAutoExtend) { doAutoExtend('soft'); return; }
            store.updateTask(task.id, { softTimeoutFired: true });
            store.addEvent('task.soft_timeout', { taskId: task.id, deadlineAt: cur.deadlineAt, durationMs: now - started });
          }
          if (idleMs > 0 && activityAge > idleMs) {
            if (!killReason) killReason = 'idle-timeout';
            killTree(child);
          }
        }, 1000);

        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          if (stdout.length > 8 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024);
          store.touchTask(task.id, { lastActivityAt: Date.now() });
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
          if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-1024 * 1024);
          store.touchTask(task.id, { lastActivityAt: Date.now() });
        });
        child.on('error', (err) => {
          clearInterval(watcher);
          resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, killReason });
        });
        child.on('close', (code) => {
          clearInterval(watcher);
          resolve({ code: code ?? -1, stdout, stderr, killReason });
        });
      });

      running.delete(task.id);
      const durationMs = Date.now() - started;
      const cur = store.getTask(task.id);

      // 取消：cancelTask 已写入状态与事件，这里只收尾
      if (cur?.status === 'cancelled' || result.killReason === 'cancelled') {
        if (cur?.status !== 'cancelled') {
          store.updateTask(task.id, { status: 'cancelled', finishedAt: Date.now(), durationMs });
          store.addEvent('task.cancelled', { taskId: task.id, durationMs });
        }
        return store.getTask(task.id);
      }

      // 超时 / 空闲超时：保留 sessionId 与部分产物，可续跑
      if (result.killReason) {
        const sessionId = cur?.sessionId || findLatestSessionInDir(task.cwd, started - 3000);
        const partial = await collectPartial(task.cwd, sessionId, started - 2000);
        const stderrTail = result.stderr.slice(-4000);
        const providerHint = /api\.ginka\.cloud|Cloudflare|isRetryable|APICallError/.test(stderrTail) ? 'provider:ginka' : null;
        store.updateTask(task.id, {
          status: 'timeout',
          reason: result.killReason,
          finishedAt: Date.now(),
          durationMs,
          sessionId,
          exitCode: result.code,
          partial,
          providerHint,
          resumable: Boolean(sessionId),
          stderrTail,
          stdoutTail: result.stdout.slice(-4000),
        });
        const timed = store.getTask(task.id);
        const guiIndex = registerTaskInIndex(timed);
        store.updateTask(task.id, { guiIndex });
        try { recordHandoff(task.cwd, timed); } catch { /* ignore */ }
        store.addEvent('task.failed', { taskId: task.id, reason: result.killReason, durationMs, sessionId, resumable: Boolean(sessionId) });
        return store.getTask(task.id);
      }

      const parsed = parseResult(result.stdout, result.stderr);
      if (parsed) {
        let commit = null;
        if (task.commit) commit = await gitCommit(task.cwd, task.id);
        const usageTokens = Number(parsed.usage?.totalTokens ?? parsed.usage?.total ?? 0);
        const budgetExceeded = task.tokenBudget != null && usageTokens > Number(task.tokenBudget);
        let structured;
        if (task.resultJson) {
          const objs = extractJsonObjects(parsed.response || '');
          if (objs.length) structured = objs[objs.length - 1];
        }
        store.updateTask(task.id, {
          status: 'succeeded',
          finishedAt: Date.now(),
          durationMs,
          exitCode: result.code,
          sessionId: parsed.sessionId || null,
          response: parsed.response || '',
          turnResponses: parsed.turnResponses || null,
          usage: parsed.usage || null,
          projection: parsed.projection || null,
          eventCount: parsed.eventCount ?? null,
          commit,
          ...(budgetExceeded ? { budgetExceeded: true } : {}),
          ...(structured !== undefined ? { result: structured } : {}),
          stderrTail: result.stderr.slice(-2000),
        });
        store.addEvent('task.finished', {
          taskId: task.id, sessionId: parsed.sessionId || null, durationMs,
          usage: parsed.usage || null,
        });
        const finished = store.getTask(task.id);
        const guiIndex = registerTaskInIndex(finished);
        store.updateTask(task.id, { guiIndex });
        if (guiIndex.ok) store.addEvent('task.indexed', { taskId: task.id, sessionId: parsed.sessionId, title: guiIndex.title });
        try { recordHandoff(task.cwd, finished); } catch { /* ignore */ }
        return store.getTask(task.id);
      }

      store.updateTask(task.id, {
        status: 'failed',
        finishedAt: Date.now(),
        durationMs,
        exitCode: result.code,
        error: (result.stderr || result.stdout || 'unknown error').slice(-4000),
        stderrTail: result.stderr.slice(-4000),
        stdoutTail: result.stdout.slice(-4000),
      });
      store.addEvent('task.failed', { taskId: task.id, reason: 'zcode-error', durationMs });
      return store.getTask(task.id);
    } finally {
      releaseSlot();
    }
  } catch (err) {
    running.delete(task.id);
    store.updateTask(task.id, {
      status: 'failed', finishedAt: Date.now(), error: String(err?.stack || err),
    });
    store.addEvent('task.failed', { taskId: task.id, reason: String(err?.message || err) });
    return store.getTask(task.id);
  } finally {
    running.delete(task.id);
    release();
  }
}

function cancelOne(store, taskId) {
  const task = store.getTask(taskId);
  if (!task) return null;
  const terminal = ['succeeded', 'failed', 'timeout', 'cancelled'].includes(task.status);
  if (terminal) return task;
  const entry = running.get(taskId);
  if (entry?.child) {
    store.updateTask(taskId, { status: 'cancelled', finishedAt: Date.now(), reason: 'cancelled' });
    store.addEvent('task.cancelled', { taskId });
    killTree(entry.child);
    return store.getTask(taskId);
  }
  store.updateTask(taskId, { status: 'cancelled', cancelled: true, finishedAt: Date.now(), reason: 'cancelled' });
  store.addEvent('task.cancelled', { taskId });
  return store.getTask(taskId);
}

export function cancelTask(store, taskId, { cascade = true } = {}) {
  const task = store.getTask(taskId);
  if (!task) return null;
  const kids = cascade ? store.descendants(taskId) : [];
  for (const k of kids) cancelOne(store, k.id);
  return cancelOne(store, taskId);
}

export function extendTask(store, taskId, addSec) {
  const task = store.getTask(taskId);
  if (!task) return null;
  const base = Math.max(task.deadlineAt || Date.now(), Date.now());
  const deadlineAt = base + Math.max(1, Number(addSec) || 60) * 1000;
  const maxDurationSec = Math.max(task.maxDurationSec || 60, Math.round((deadlineAt - (task.startedAt || task.createdAt)) / 1000));
  store.updateTask(taskId, { deadlineAt, maxDurationSec, timeoutSec: maxDurationSec, softTimeoutFired: false, softTimeoutAt: Date.now() + Math.floor((deadlineAt - Date.now()) * 0.8) });
  store.addEvent('task.extended', { taskId, addSec: Number(addSec) || 60, deadlineAt });
  return store.getTask(taskId);
}

export function runningTaskIds() {
  return [...running.keys()];
}

export function queuedCount() {
  return slotWaiters.length;
}

export async function gitCommit(cwd, taskId) {
  const add = await execCommand({ command: 'git add -A', cwd, timeoutSec: 60 });
  if (add.code !== 0) return { ok: false, step: 'add', stderr: add.stderr };
  const msg = `zcode-collab: task ${taskId}`;
  const commit = await execCommand({ command: `git commit -m "${msg}"`, cwd, timeoutSec: 60 });
  return { ok: commit.code === 0, step: 'commit', stdout: commit.stdout.slice(-2000), stderr: commit.stderr.slice(-2000) };
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}


/** 网关重启后，把上一个进程遗留的 running/queued 任务标为 failed(gateway-restart)，避免 Lead 永远等不到终态 */
export function recoverOrphanTasks(store) {
  let count = 0;
  for (const t of Object.values(store.tasks)) {
    if (t.status === 'running' || t.status === 'queued') {
      const level = t.status;
      store.updateTask(t.id, {
        status: 'failed',
        finishedAt: Date.now(),
        reason: 'gateway-restart',
        error: `gateway restarted while task was ${level}; worker process is no longer supervised`,
        resumable: Boolean(t.sessionId),
      });
      store.addEvent('task.failed', {
        taskId: t.id, reason: 'gateway-restart', sessionId: t.sessionId || null, resumable: Boolean(t.sessionId),
      });
      count += 1;
    }
  }
  return count;
}
