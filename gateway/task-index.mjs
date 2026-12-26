// gateway/task-index.mjs — 把无头任务写入 ZCode Desktop 的任务索引（GUI 任务列表）
//
// 背景：`zcode -p` 的会话只写 session 库（~/.zcode/cli/db/db.sqlite），
// 而 ZCode Desktop 的「任务列表」读的是 ~/.zcode/v2/tasks-index.sqlite 的 tasks 表
// （过滤条件：provider='glm' AND deleted=0 AND coalesce(cli_deleted,0)=0 AND cli_created_at IS NOT NULL）。
// 本模块在任务结束后把 session 登记进该表，GUI 切换/刷新工作区即可看到并可点开继续。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_DB = path.join(os.homedir(), '.zcode', 'v2', 'tasks-index.sqlite');
const DEFAULT_SESSION_DB = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');

function cleanTitle(text, max = 60) {
  const line = String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  const stripped = line.replace(/^#+\s*/, '').replace(/`/g, '').trim();
  return stripped.length > max ? `${stripped.slice(0, max - 1)}…` : stripped;
}

export function deriveTitle(task) {
  if (task.title) return cleanTitle(task.title);
  if (task.kind === 'review') return `审查：${path.basename(task.cwd || '')}`;
  if (task.kind === 'skill') return `技能：${cleanTitle(task.prompt)}`;
  const prompt = String(task.prompt || '');
  const marker = '---\n';
  const idx = prompt.indexOf(marker);
  const body = idx >= 0 ? prompt.slice(idx + marker.length) : prompt;
  return cleanTitle(body) || `任务 ${String(task.id || '').slice(-6)}`;
}


function ensureProject(db, workspacePath) {
  const existing = db.prepare(`SELECT p.project_id FROM projects p JOIN project_roots r USING(project_id)
    WHERE p.host_id='local' AND p.deleted=0 AND r.root_path=? LIMIT 2`).all(workspacePath);
  if (existing.length === 1) return existing[0].project_id;
  if (process.env.ZCODE_BRIDGE_GUI_PROJECT === '0') return null;
  const base = path.basename(workspacePath) || 'workspace';
  if (/^zcode-collab-smoke-/.test(base)) return null;
  const isGatewayWorkspace = path.basename(workspacePath) === 'workspace' && path.basename(path.dirname(workspacePath)) === '.zcode-collab';
  const projectName = isGatewayWorkspace ? 'zcode-collab' : base;
  const projectId = randomUUID();
  const now = Date.now();
  const pos = db.prepare('SELECT coalesce(max(position), -1) + 1 AS n FROM projects WHERE host_id=?').get('local')?.n ?? 0;
  db.prepare(`INSERT INTO projects(project_id, host_id, name, name_overridden, position, pinned, pinned_at,
      deleted, deleted_at, created_at, updated_at) VALUES(?, 'local', ?, 0, ?, 0, NULL, 0, NULL, ?, ?)`)
    .run(projectId, projectName, pos, now, now);
  db.prepare('INSERT INTO project_roots(project_id, root_path, position, is_primary) VALUES(?, ?, 0, 1)').run(projectId, workspacePath);
  return projectId;
}

/**
 * 将任务登记到 ZCode Desktop 任务索引。
 * @param {object} task store 中的任务对象（需要 sessionId / cwd / status）
 * @returns {{ok:boolean, skipped?:string, error?:string}}
 */
export function registerTaskInIndex(task, { dbPath = process.env.ZCODE_TASKS_INDEX || DEFAULT_DB } = {}) {
  if (process.env.ZCODE_BRIDGE_GUI_INDEX === '0') return { ok: false, skipped: 'disabled by ZCODE_BRIDGE_GUI_INDEX=0' };
  if (!task || !task.sessionId) return { ok: false, skipped: 'no sessionId' };
  if (!fs.existsSync(dbPath)) return { ok: false, skipped: `tasks-index not found: ${dbPath}` };

  const workspacePath = path.resolve(task.cwd || process.cwd());
  const title = deriveTitle(task);
  const createdAt = Number(task.createdAt || Date.now());
  const updatedAt = Number(task.finishedAt || Date.now());
  const status = task.status === 'succeeded' ? 'completed'
    : task.status === 'failed' ? 'error'
      : task.status === 'cancelled' ? 'interrupted'
        : 'interrupted';
  const meta = {
    taskId: task.sessionId,
    title,
    workspacePath,
    mode: task.mode || 'build',
    createdAt,
    updatedAt,
    status,
    kind: task.kind || 'task',
    zcodeCollabTaskId: task.id,
  };

  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec("INSERT OR IGNORE INTO hosts(host_id,kind,position) VALUES('local','local',(SELECT count(*) FROM hosts))");
    const projectId = ensureProject(db, workspacePath);

    db.prepare(`INSERT INTO tasks (
        workspace_key, workspace_path, workspace_identity, task_id, title, task_status,
        provider, mode, model, created_at, updated_at, last_unread_at,
        pinned, archived, deleted, title_overridden, meta_json, searchable_text,
        host_id, root_path, project_id,
        cli_title, cli_title_source, cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted
      ) VALUES (
        @workspace_key, @workspace_path, NULL, @task_id, @title, @task_status,
        'glm', @mode, NULL, @created_at, @updated_at, 0,
        0, 0, 0, 0, @meta_json, @searchable_text,
        'local', @root_path, @project_id,
        @cli_title, 'generated', @cli_created_at, @cli_updated_at, @cli_last_outcome, 0
      )
      ON CONFLICT(workspace_key, task_id) DO UPDATE SET
        workspace_path=excluded.workspace_path,
        title=excluded.title,
        task_status=excluded.task_status,
        provider=excluded.provider,
        mode=excluded.mode,
        created_at=excluded.created_at,
        updated_at=excluded.updated_at,
        deleted=0,
        meta_json=excluded.meta_json,
        searchable_text=excluded.searchable_text,
        root_path=excluded.root_path,
        project_id=excluded.project_id,
        cli_title=excluded.cli_title,
        cli_title_source=excluded.cli_title_source,
        cli_created_at=excluded.cli_created_at,
        cli_updated_at=excluded.cli_updated_at,
        cli_last_outcome=excluded.cli_last_outcome,
        cli_deleted=0`).run({
      workspace_key: workspacePath,
      workspace_path: workspacePath,
      task_id: task.sessionId,
      title,
      task_status: status,
      mode: task.mode || 'build',
      created_at: createdAt,
      updated_at: updatedAt,
      meta_json: JSON.stringify(meta),
      searchable_text: String(task.prompt || title).slice(0, 4000),
      root_path: workspacePath,
      project_id: projectId,
      cli_title: title,
      cli_created_at: createdAt,
      cli_updated_at: updatedAt,
      cli_last_outcome: status === 'completed' ? 'completed' : status === 'error' ? 'error' : 'interrupted',
    });
    return { ok: true, title, workspacePath, projectId };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** 列出 GUI 会展示的 CLI 任务（与 Desktop readTasks 的过滤一致），用于自检 */
export function listIndexedTasks({ dbPath = process.env.ZCODE_TASKS_INDEX || DEFAULT_DB, limit = 20 } = {}) {
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    return db.prepare(`SELECT task_id, title, task_status, workspace_path, cli_last_outcome, cli_updated_at
      FROM tasks WHERE provider='glm' AND deleted=0 AND coalesce(cli_deleted,0)=0 AND cli_created_at IS NOT NULL
      ORDER BY cli_updated_at DESC, task_id LIMIT ?`).all(limit);
  } finally {
    db.close();
  }
}


/** 在 session 库中查找某目录下最近创建的会话（用于超时任务的 GUI 登记） */
export function findLatestSessionInDir(cwd, since = 0, { dbPath = process.env.ZCODE_SESSION_DB || DEFAULT_SESSION_DB } = {}) {
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const row = db.prepare(`SELECT id FROM session
      WHERE directory = ? AND time_created >= ? AND time_deleted IS NULL
      ORDER BY time_created DESC LIMIT 1`).get(path.resolve(cwd), Number(since) || 0);
    return row ? row.id : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}


/** 读取会话最后更新时间（模型思考期间也会刷新，用作 idle 心跳） */
export function sessionActivity(sessionId, { dbPath = process.env.ZCODE_SESSION_DB || DEFAULT_SESSION_DB } = {}) {
  if (!sessionId || !fs.existsSync(dbPath)) return 0;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    const row = db.prepare('SELECT time_updated FROM session WHERE id = ?').get(sessionId);
    return row?.time_updated || 0;
  } catch {
    return 0;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}


/** 读取会话的新 part（文本/推理），用于任务进度流 */
export function readSessionParts(sessionId, sinceTs = 0, limit = 100, { dbPath = process.env.ZCODE_SESSION_DB || DEFAULT_SESSION_DB } = {}) {
  if (!sessionId || !fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    const rows = db.prepare(`SELECT p.time_created, p.data, m.data AS message_data FROM part p
      JOIN message m ON m.id = p.message_id
      WHERE p.session_id = ? AND p.time_created > ? ORDER BY p.time_created ASC LIMIT ?`).all(sessionId, Number(sinceTs) || 0, limit);
    const out = [];
    for (const row of rows) {
      try {
        const msg = JSON.parse(row.message_data);
        if (msg?.role !== 'assistant') continue;
        const o = JSON.parse(row.data);
        if (!o || (o.type !== 'text' && o.type !== 'reasoning') || typeof o.text !== 'string') continue;
        if (!o.text.replace(/​/g, '').trim()) continue;
        out.push({ ts: row.time_created, type: o.type, text: o.text.replace(/​/g, '') });
      } catch { /* skip broken part */ }
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}


function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 从 ZCode 日志尾部读取该 session 的最新活动时间（模型重试/失败也会落日志，作为心跳） */
export function sessionLogActivity(sessionId, { logDir = path.join(os.homedir(), '.zcode', 'cli', 'log') } = {}) {
  if (!sessionId) return 0;
  const now = new Date();
  const files = [localDateStr(now), localDateStr(new Date(now.getTime() - 86400000))]
    .map((d) => path.join(logDir, `zcode-${d}.jsonl`))
    .filter((f) => fs.existsSync(f));
  let max = 0;
  for (const file of files) {
    let fd;
    try {
      const size = fs.statSync(file).size;
      const start = Math.max(0, size - 262144);
      const len = size - start;
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.includes(sessionId)) continue;
        const m = line.match(/"timestamp":"([^"]+)"/);
        if (!m) continue;
        const t = Date.parse(m[1]);
        if (t > max) max = t;
      }
    } catch { /* ignore */ } finally {
      try { if (fd !== undefined) fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return max;
}


/** 父会话下的原生 subagent 子会话（ZCode Agent 工具创建，task_type=subagent_child） */
export function listNativeSubagents(parentSessionId, { dbPath = process.env.ZCODE_SESSION_DB || DEFAULT_SESSION_DB } = {}) {
  if (!parentSessionId || !fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    return db.prepare(`SELECT id, title, task_type, permission, time_created, time_updated, last_outcome
      FROM session WHERE parent_id = ? AND task_type IN ('subagent_child','workflow_child','selection_side_chat')
      AND time_deleted IS NULL ORDER BY time_created ASC LIMIT 100`).all(parentSessionId).map((r) => ({
      childSessionId: r.id,
      title: r.title || '',
      taskType: r.task_type,
      permission: r.permission || null,
      createdAt: r.time_created,
      updatedAt: r.time_updated,
      outcome: r.last_outcome || null,
    }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** 读取会话元信息（用于把 subagent 钩子事件标注到父任务） */
export function getSessionMeta(sessionId, { dbPath = process.env.ZCODE_SESSION_DB || DEFAULT_SESSION_DB } = {}) {
  if (!sessionId || !fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    const r = db.prepare('SELECT id, parent_id, task_type, title FROM session WHERE id = ?').get(sessionId);
    return r || null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
