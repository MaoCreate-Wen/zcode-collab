#!/usr/bin/env node
// lead-plugin/scripts/review.mjs — A 端 CLI：派发独立审查
//   node review.mjs --cwd "<dir>" [--diff git|@file|"diff text"] [--focus "..."]
const BASE = (process.env.ZCODE_BRIDGE_URL || 'http://127.0.0.1:3081').replace(/\/$/, '') + '/api/zcode-bridge';
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};

const res = await fetch(`${BASE}/review`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cwd: opt('cwd'), diff: opt('diff'), focus: opt('focus'), timeoutSec: opt('timeout') ? Number(opt('timeout')) : undefined }),
});
const data = await res.json();
if (!res.ok || data.ok === false) { console.error(JSON.stringify(data, null, 2)); process.exit(1); }
console.log(JSON.stringify({ taskId: data.taskId, status: data.task?.status, response: data.task?.response, error: data.task?.error }, null, 2));
