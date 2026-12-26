// gateway/exec.mjs — 有界命令执行（超时 / 输出截断 / 进程树清理）
import { spawn } from 'node:child_process';

export function execCommand({
  command,
  cwd,
  timeoutSec = 120,
  maxBytes = 256 * 1024,
  shell = true,
  env = {},
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, {
      cwd,
      shell,
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;

    const collect = (chunk, which) => {
      const text = chunk.toString('utf8');
      const current = which === 'stdout' ? stdout : stderr;
      const room = maxBytes - Buffer.byteLength(current);
      if (room <= 0) { truncated = true; return; }
      const piece = Buffer.byteLength(text) > room ? text.slice(0, room) : text;
      if (Buffer.byteLength(text) > room) truncated = true;
      if (which === 'stdout') stdout += piece; else stderr += piece;
    };

    child.stdout.on('data', (c) => collect(c, 'stdout'));
    child.stderr.on('data', (c) => collect(c, 'stderr'));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch { /* ignore */ }
    }, Math.max(1, timeoutSec) * 1000);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut, truncated, durationMs: Date.now() - startedAt });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut, truncated, durationMs: Date.now() - startedAt });
    });
  });
}
