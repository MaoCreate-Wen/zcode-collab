// gateway/config.mjs — 路径与环境解析（零依赖）
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function firstExisting(list) {
  for (const p of list) {
    if (!p) continue;
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch { /* ignore */ }
  }
  return '';
}

/** 定位 zcode.cjs：环境变量 → 默认安装位置 → PATH 上的 zcode 可执行文件同目录 */
export function findZcodeCjs() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    process.env.ZCODE_CJS,
    path.join(local, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    path.join(process.env.ProgramFiles || 'C:/Program Files', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    '/opt/ZCode/resources/glm/zcode.cjs',
  ];
  const hit = firstExisting(candidates);
  if (hit) return hit;
  // 从 PATH 上的 zcode 命令反推
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const exe = path.join(dir, process.platform === 'win32' ? 'zcode.cmd' : 'zcode');
    if (!fs.existsSync(exe)) continue;
    const guess = path.join(path.dirname(exe), 'resources', 'glm', 'zcode.cjs');
    if (fs.existsSync(guess)) return guess;
  }
  return '';
}

const home = process.env.ZCODE_BRIDGE_HOME || path.join(os.homedir(), '.zcode-collab');

export const config = {
  version: '0.3.2',
  host: process.env.ZCODE_BRIDGE_HOST || '127.0.0.1',
  port: Number(process.env.ZCODE_BRIDGE_PORT || 3081),
  home,
  workspace: process.env.ZCODE_BRIDGE_WORKSPACE || path.join(home, 'workspace'),
  zcodeCjs: findZcodeCjs(),
  node: process.env.ZCODE_NODE || process.execPath,
  defaultMode: process.env.ZCODE_BRIDGE_MODE || 'yolo',
  defaultTimeoutSec: Number(process.env.ZCODE_BRIDGE_TIMEOUT || 3600),
  idleTimeoutSec: Number(process.env.ZCODE_BRIDGE_IDLE_TIMEOUT || 600),
  minIdleTimeoutSec: Number(process.env.ZCODE_BRIDGE_MIN_IDLE_TIMEOUT || 300),
  maxConcurrency: Number(process.env.ZCODE_BRIDGE_CONCURRENCY || 3),
  digest: process.env.ZCODE_BRIDGE_DIGEST !== '0',
  digestTtlMs: Number(process.env.ZCODE_BRIDGE_DIGEST_TTL || 900) * 1000,
  digestMaxChars: Number(process.env.ZCODE_BRIDGE_DIGEST_MAX || 2500),
  handoffCount: Number(process.env.ZCODE_BRIDGE_HANDOFF_COUNT || 3),
  reuseSession: process.env.ZCODE_BRIDGE_REUSE_SESSION !== '0',
  reuseMaxAgeMs: Number(process.env.ZCODE_BRIDGE_REUSE_MAX_AGE || 21600) * 1000,
  reuseMaxTimes: Number(process.env.ZCODE_BRIDGE_REUSE_MAX_TIMES || 8),
  reuseMaxContextPct: Number(process.env.ZCODE_BRIDGE_REUSE_MAX_CONTEXT_PCT || 70),
  maxDepth: Number(process.env.ZCODE_BRIDGE_MAX_DEPTH || 3),
  maxChildren: Number(process.env.ZCODE_BRIDGE_MAX_CHILDREN || 8),
  fullAccess: process.env.ZCODE_BRIDGE_FULL_ACCESS !== '0',
  autoExtend: process.env.ZCODE_BRIDGE_AUTO_EXTEND !== '0',
  autoExtendMax: Number(process.env.ZCODE_BRIDGE_AUTO_EXTEND_MAX || 4),
  autoExtendWindowSec: Number(process.env.ZCODE_BRIDGE_AUTO_EXTEND_WINDOW || 120),
  autoExtendMinSec: Number(process.env.ZCODE_BRIDGE_AUTO_EXTEND_MIN || 300),
  execTimeoutSec: Number(process.env.ZCODE_BRIDGE_EXEC_TIMEOUT || 120),
  maxOutputBytes: Number(process.env.ZCODE_BRIDGE_MAX_OUTPUT || 512 * 1024),
  allowOutside: process.env.ZCODE_BRIDGE_ALLOW_OUTSIDE === '1',
  zcodeConfigPath: process.env.ZCODE_CONFIG
    || path.join(os.homedir(), '.zcode', 'cli', 'config.json'),
  apiBase: '/api/zcode-bridge',
};

export function bridgeUrl() {
  return process.env.ZCODE_BRIDGE_URL || `http://${config.host}:${config.port}`;
}
