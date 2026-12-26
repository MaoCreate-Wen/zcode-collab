// gateway/agents.mjs — ZCode agent 角色目录（内置 + 插件 agents/*.md）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BUILTIN_AGENTS = [
  { name: 'general-purpose', description: 'General-purpose sub-agent for multi-step tasks (ZCode built-in Agent default).' },
  { name: 'Explore', description: 'Read-only exploration sub-agent for locating code and answering questions (ZCode built-in).' },
];

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const mm = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (mm) meta[mm[1].trim()] = mm[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return { meta, body: text.slice(m[0].length) };
}

function collectAgentFiles(root, out = [], depth = 0) {
  if (depth > 6) return out;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) {
      if (e.name === 'agents') {
        try {
          for (const f of fs.readdirSync(p)) {
            if (f.endsWith('.md')) out.push(path.join(p, f));
          }
        } catch { /* ignore */ }
      } else {
        collectAgentFiles(p, out, depth + 1);
      }
    }
  }
  return out;
}

export function listAgentDefinitions() {
  const cacheRoot = path.join(os.homedir(), '.zcode', 'cli', 'plugins', 'cache');
  const files = collectAgentFiles(cacheRoot);
  const map = new Map();
  for (const b of BUILTIN_AGENTS) map.set(b.name, { ...b, source: 'builtin', path: null });
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const { meta, body } = parseFrontmatter(text);
    const name = meta.name || path.basename(file, '.md');
    if (!name || map.has(name)) continue;
    map.set(name, {
      name,
      description: meta.description || '',
      source: path.basename(path.dirname(path.dirname(path.dirname(file)))),
      path: file,
      body,
    });
  }
  return [...map.values()];
}

export function findAgent(name) {
  if (!name) return null;
  const hit = listAgentDefinitions().find((a) => a.name === name);
  return hit || null;
}
