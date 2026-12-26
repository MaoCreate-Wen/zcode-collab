#!/usr/bin/env node
// lead-plugin/scripts/session.mjs — A 端 CLI：ZCode 会话管理
//   node session.mjs list [--workspace "<dir>"]
//   node session.mjs read <sessionId> [--limit 30]
//   node session.mjs act <sessionId> <action> [--payload '{"mode":"yolo"}']
const BASE = (process.env.ZCODE_BRIDGE_URL || 'http://127.0.0.1:3081').replace(/\/$/, '') + '/api/zcode-bridge';
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};
const [cmd, sessionId, action] = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method, headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) { console.error(JSON.stringify(data, null, 2)); process.exit(1); }
  return data;
}

if (cmd === 'list') {
  const q = new URLSearchParams();
  if (opt('workspace')) q.set('workspace', opt('workspace'));
  const out = await call('GET', `/sessions?${q}`);
  console.log(JSON.stringify(out.sessions.map((s) => ({ sessionId: s.sessionId, title: s.title, status: s.status, mode: s.mode, workspace: s.workspace?.workspacePath, updatedAt: s.updatedAt })), null, 2));
} else if (cmd === 'read') {
  const out = await call('GET', `/sessions/${sessionId}?limit=${opt('limit') || 30}`);
  console.log(JSON.stringify(out, null, 2).slice(0, 200000));
} else if (cmd === 'act') {
  let payload = {};
  try { payload = JSON.parse(opt('payload') || '{}'); } catch { console.error('invalid --payload JSON'); process.exit(1); }
  console.log(JSON.stringify(await call('POST', `/sessions/${sessionId}/act`, { action, payload }), null, 2));
} else {
  console.error('usage: node session.mjs list|read <sessionId>|act <sessionId> <action>');
  process.exit(1);
}
