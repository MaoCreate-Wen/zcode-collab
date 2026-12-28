// gateway/digest.mjs — 项目画像 + 任务交接摘要（跨会话上下文缓存）
//
// 目的：让新会话/子 agent 不必再从零 Read 整个工作区。
// 缓存位置：~/.zcode-collab/digests/<sha1(cwd)>.json
// 失效条件：git HEAD 变化 / TTL 过期 / 手动 refresh
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { execCommand } from './exec.mjs';

const IGNORED = new Set(['node_modules', '.git', '.dart_tool', 'build', 'dist', '.next', 'target', 'obj', '.venv', '__pycache__', '.gradle', 'Pods', '.idea', '.vscode', '.zcode']);

function dirHash(cwd) {
  return crypto.createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 16);
}

function cachePath(cwd) {
  return path.join(config.home, 'digests', `${dirHash(cwd)}.json`);
}

function readCache(cwd) {
  try {
    return JSON.parse(fs.readFileSync(cachePath(cwd), 'utf8'));
  } catch {
    return null;
  }
}

function writeCache(cwd, data) {
  const file = cachePath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

/** 目录树（限深/限宽/跳过构建产物） */
function scanTree(root, maxDepth = 3, maxEntries = 120) {
  const lines = [];
  let count = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth || count >= maxEntries) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const dirs = entries.filter((e) => e.isDirectory() && !IGNORED.has(e.name) && !e.name.startsWith('.'));
    const files = entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
    for (const f of files) {
      if (count >= maxEntries) return;
      if (/\.(lock|log|png|jpg|jpeg|gif|ico|webp|pdf|zip|exe|dll|so|dylib|jar|class|o|obj)$/i.test(f.name)) continue;
      lines.push(`${'  '.repeat(depth)}${f.name}`);
      count += 1;
    }
    for (const d of dirs) {
      if (count >= maxEntries) return;
      lines.push(`${'  '.repeat(depth)}${d.name}/`);
      count += 1;
      walk(path.join(dir, d.name), depth + 1);
    }
  };
  walk(root, 0);
  return lines;
}

function detectStack(root) {
  const marks = [];
  const has = (f) => { try { return fs.existsSync(path.join(root, f)); } catch { return false; } };
  if (has('pubspec.yaml')) marks.push('Flutter/Dart');
  if (has('package.json')) marks.push('Node');
  if (has('pyproject.toml') || has('requirements.txt')) marks.push('Python');
  if (has('Cargo.toml')) marks.push('Rust');
  if (has('go.mod')) marks.push('Go');
  if (has('pom.xml') || has('build.gradle') || has('build.gradle.kts')) marks.push('JVM');
  if (has('*.sln')) marks.push('dotnet');
  return marks;
}

const TREE_CACHE = new Map();

async function buildDigest(cwd) {
  const gitHead = (await execCommand({ command: 'git rev-parse HEAD', cwd, timeoutSec: 10 })).stdout.trim();
  const branch = (await execCommand({ command: 'git rev-parse --abbrev-ref HEAD', cwd, timeoutSec: 10 })).stdout.trim();
  const status = (await execCommand({ command: 'git status --porcelain', cwd, timeoutSec: 15 })).stdout;
  const log = (await execCommand({ command: 'git log --oneline -8', cwd, timeoutSec: 10 })).stdout.trim();
  const changed = status.split('\n').map((s) => s.trim()).filter(Boolean);
  const stack = detectStack(cwd);
  const tree = scanTree(cwd);

  const now = Date.now();
  const parts = [];
  parts.push(`# 项目画像 ${path.basename(cwd)}`);
  parts.push(`路径: ${cwd}`);
  if (stack.length) parts.push(`技术栈: ${stack.join(', ')}`);
  if (gitHead) {
    parts.push(`Git: ${branch || 'detached'} @ ${gitHead.slice(0, 8)}${changed.length ? `，未提交改动 ${changed.length} 个文件` : '，工作区干净'}`);
  } else {
    parts.push('Git: 无（非 git 仓库）');
  }
  if (changed.length) {
    parts.push('改动前 12 个:');
    for (const c of changed.slice(0, 12)) parts.push(`  ${c}`);
  }
  if (log) {
    parts.push('最近提交:');
    for (const l of log.split('\n').slice(0, 6)) parts.push(`  ${l}`);
  }
  if (tree.length) {
    parts.push('目录（深度≤3，已略构建产物）:');
    parts.push(...tree.map((t) => `  ${t}`));
  }
  return {
    builtAt: now,
    gitHead: gitHead || null,
    branch: branch || null,
    changedCount: changed.length,
    text: parts.join('\n'),
    handoffs: (readCache(cwd)?.handoffs || []).slice(0, config.handoffCount),
  };
}

/**
 * 取项目画像（带缓存）。
 * @returns {{text:string, hash:string, cached:boolean, ageSec:number, handoff:string}}
 */
export async function getDigest(cwd, { refresh = false, maxChars = config.digestMaxChars } = {}) {
  if (!config.digest) return null;
  const cache = readCache(cwd);
  let digest = cache;
  let cached = true;

  if (!digest || refresh) {
    digest = await buildDigest(cwd);
    cached = false;
  } else {
    const fresh = Date.now() - (digest.builtAt || 0) < config.digestTtlMs;
    const head = (await execCommand({ command: 'git rev-parse HEAD', cwd, timeoutSec: 8 })).stdout.trim();
    if (!fresh || (digest.gitHead && head && digest.gitHead !== head)) {
      digest = await buildDigest(cwd);
      cached = false;
    }
  }

  let text = digest.text || '';
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…（画像已截断，需要细节请读 ~/.zcode-collab/digests/）`;

  const handoff = (digest.handoffs || [])
    .slice(0, config.handoffCount)
    .map((h) => `- [${new Date(h.at).toISOString().slice(0, 16)}] ${h.summary}`)
    .join('\n');

  digest.text = text;
  digest.handoffs = digest.handoffs || [];
  if (!cached) writeCache(cwd, digest);

  return {
    text,
    handoff: handoff ? `# 最近交接（同目录历史任务）\n${handoff}` : '',
    hash: crypto.createHash('sha1').update(text).digest('hex').slice(0, 12),
    cached,
    ageSec: Math.round((Date.now() - (digest.builtAt || Date.now())) / 1000),
    gitHead: digest.gitHead || null,
  };
}

/** 任务结束后写入交接摘要（供下一个会话直接接手，避免重读） */
export function recordHandoff(cwd, task) {
  if (!config.digest) return null;
  const cache = readCache(cwd) || { handoffs: [] };
  const summaryBits = [];
  if (task.title) summaryBits.push(String(task.title).slice(0, 80));
  summaryBits.push(`status=${task.status}`);
  const files = (task.partial?.changedFiles || []).slice(0, 6);
  if (files.length) summaryBits.push(`改动 ${task.partial.changedFiles.length} 文件: ${files.join(', ')}`);
  const resp = String(task.response || '').replace(/\s+/g, ' ').trim();
  if (resp) summaryBits.push(`结论: ${resp.slice(0, 220)}`);
  if (task.sessionId) summaryBits.push(`会话 ${task.sessionId}`);

  cache.handoffs = [{ at: Date.now(), taskId: task.id, summary: summaryBits.join(' | ') }, ...(cache.handoffs || [])]
    .slice(0, Math.max(config.handoffCount, 5));
  cache.builtAt = cache.builtAt || Date.now();
  cache.text = cache.text || '';
  writeCache(cwd, cache);
  return cache.handoffs[0];
}

export function dropDigest(cwd) {
  const file = cachePath(cwd);
  try { fs.rmSync(file, { force: true }); return true; } catch { return false; }
}

export function digestPath(cwd) {
  return cachePath(cwd);
}

export function clearTreeCache() {
  TREE_CACHE.clear();
}
