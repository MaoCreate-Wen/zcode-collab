#!/usr/bin/env node
// lead-plugin/scripts/task.mjs — A 端 CLI：派发 / 查询 / 取消 ZCode 任务
//   node task.mjs --in "<instruction>" --cwd "<dir>" [--lane backend] [--mode yolo]
//                  [--resume sess_xxx] [--attach file]... [--target "..."] [--commit] [--no-wait]
//   node task.mjs --list [--status running] [--lane backend]
//   node task.mjs --status <taskId>
//   node task.mjs --cancel <taskId>
const BASE = (process.env.ZCODE_BRIDGE_URL || 'http://127.0.0.1:3081').replace(/\/$/, '') + '/api/zcode-bridge';

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};
const many = (name) => argv.reduce((acc, a, i) => (a === `--${name}` && argv[i + 1] ? [...acc, argv[i + 1]] : acc), []);

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    console.error(JSON.stringify(data, null, 2));
    process.exit(1);
  }
  return data;
}

const list = opt('list');
const status = opt('status');
const cancel = opt('cancel');

if (list) {
  const q = new URLSearchParams();
  if (opt('status')) q.set('status', opt('status'));
  if (opt('lane')) q.set('lane', opt('lane'));
  const out = await call('GET', `/tasks?${q}`);
  console.log(JSON.stringify(out.tasks.map((t) => ({ id: t.id, status: t.status, lane: t.lane, kind: t.kind, prompt: String(t.prompt).slice(0, 80) })), null, 2));
  process.exit(0);
}
if (status) {
  console.log(JSON.stringify((await call('GET', `/tasks/${status}`)).task, null, 2));
  process.exit(0);
}
if (cancel) {
  console.log(JSON.stringify((await call('POST', `/tasks/${cancel}/cancel`, {})).task, null, 2));
  process.exit(0);
}

const prompt = opt('in');
if (!prompt) {
  console.error('usage: node task.mjs --in "<instruction>" [--cwd dir] [--lane name] [--mode build|plan|edit|yolo|guarded] [--resume sess_x] [--attach file] [--target goal] [--commit] [--no-wait]');
  process.exit(1);
}
const body = {
  prompt,
  cwd: opt('cwd'),
  lane: opt('lane'),
  mode: opt('mode'),
  resume: opt('resume'),
  attach: many('attach'),
  target: opt('target'),
  workflowMode: opt('workflow-mode'),
  commit: Boolean(opt('commit')),
  wait: !opt('no-wait'),
  timeoutSec: opt('timeout') ? Number(opt('timeout')) : undefined,
};
const out = await call('POST', '/tasks', body);
const t = out.task;
console.log(JSON.stringify({
  taskId: out.taskId,
  status: t?.status,
  timedOut: out.timedOut,
  sessionId: t?.sessionId,
  durationMs: t?.durationMs,
  usage: t?.usage,
  commit: t?.commit,
  response: t?.response,
  error: t?.error,
}, null, 2));
