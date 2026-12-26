#!/usr/bin/env node
// zcode-plugin/hooks/bridge-hook.mjs — 把 ZCode 生命周期事件转发到 zcode-collab 网关
// 由 hooks/hooks.json 调用：node bridge-hook.mjs <EventName>
// 行为：读 stdin 的钩子 JSON，POST /api/zcode-bridge/events；永不阻塞、永不报错退出（exit 0）。
const event = process.argv[2] || 'Unknown';
const GATEWAY = (process.env.ZCODE_BRIDGE_URL || 'http://127.0.0.1:3081').replace(/\/$/, '');
const TASK_ID = process.env.ZCODE_BRIDGE_TASK_ID || null;

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    const timer = setTimeout(() => resolve(raw), 1500);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { raw += c; });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(raw); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(raw); });
  });
}

function summarize(payload) {
  const data = {};
  if (!payload || typeof payload !== 'object') return data;
  for (const key of ['session_id', 'sessionId', 'cwd', 'hook_event_name', 'tool_name', 'toolName', 'prompt', 'message', 'reason', 'stop_reason']) {
    if (payload[key] !== undefined) data[key] = payload[key];
  }
  const input = payload.tool_input ?? payload.toolInput;
  if (input && typeof input === 'object') {
    data.toolInput = {};
    for (const k of ['file_path', 'path', 'command', 'pattern', 'url', 'description']) {
      if (input[k] !== undefined) data.toolInput[k] = String(input[k]).slice(0, 500);
    }
  }
  return data;
}

const raw = await readStdin();
let payload = {};
try { payload = JSON.parse(raw); } catch { payload = { raw: raw.slice(0, 1000) }; }

const body = {
  type: `hook.${event}`,
  taskId: TASK_ID,
  sessionId: payload.session_id || payload.sessionId || null,
  data: summarize(payload),
};

try {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  await fetch(`${GATEWAY}/api/zcode-bridge/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  clearTimeout(timer);
} catch { /* 网关未启动时静默跳过 */ }
process.exit(0);
