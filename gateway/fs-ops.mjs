// gateway/fs-ops.mjs — 共享工作区读写（带越界保护）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const IGNORED_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '__pycache__', '.venv', 'dist', 'build', '.next']);

export function makeFsOps(root, { allowOutside = false } = {}) {
  const realRoot = (() => {
    fs.mkdirSync(root, { recursive: true });
    return fs.realpathSync(root);
  })();

  function realpathOfNearest(abs) {
    let cur = path.resolve(abs);
    const tail = [];
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
    let real = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
    for (const part of tail) real = path.join(real, part);
    return real;
  }

  function resolveInside(rel) {
    const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(realRoot, rel);
    if (allowOutside) return abs;
    const probe = realpathOfNearest(abs);
    if (probe !== realRoot && !probe.startsWith(realRoot + path.sep)) {
      throw new Error(`path escapes workspace: ${rel}`);
    }
    return probe;
  }

  function read(rel, { offset = 1, limit = 2000 } = {}) {
    const abs = resolveInside(rel);
    const buf = fs.readFileSync(abs);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const lines = buf.toString('utf8').split('\n');
    const start = Math.max(0, Number(offset) - 1);
    const slice = lines.slice(start, start + Number(limit));
    return {
      path: abs,
      size: buf.length,
      sha256,
      totalLines: lines.length,
      offset: start + 1,
      limit: Number(limit),
      truncated: start + slice.length < lines.length,
      content: slice.join('\n'),
    };
  }

  function write(rel, content, { mode = 'overwrite', dryRun = false } = {}) {
    const abs = resolveInside(rel);
    const exists = fs.existsSync(abs);
    if (mode === 'create' && exists) throw new Error(`file already exists: ${rel}`);
    const before = exists ? fs.statSync(abs).size : 0;
    if (!dryRun) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (mode === 'append') fs.appendFileSync(abs, content, 'utf8');
      else fs.writeFileSync(abs, content, 'utf8');
    }
    const after = dryRun ? before + Buffer.byteLength(content) : fs.statSync(abs).size;
    return {
      path: abs,
      mode,
      dryRun,
      bytesBefore: before,
      bytesAfter: after,
      sha256: crypto.createHash('sha256').update(fs.existsSync(abs) ? fs.readFileSync(abs) : content).digest('hex'),
    };
  }

  function list(rel = '.') {
    const abs = resolveInside(rel);
    const entries = fs.readdirSync(abs, { withFileTypes: true }).map((d) => {
      let size = 0;
      let mtime = 0;
      try {
        const st = fs.statSync(path.join(abs, d.name));
        size = st.size;
        mtime = st.mtimeMs;
      } catch { /* ignore */ }
      return { name: d.name, type: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other', size, mtime };
    });
    return { path: abs, entries: entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)) };
  }

  function grep(pattern, { path: rel = '.', max = 200, ignoreCase = false } = {}) {
    const abs = resolveInside(rel);
    const re = new RegExp(pattern, ignoreCase ? 'i' : '');
    const hits = [];
    const walk = (dir) => {
      if (hits.length >= max) return;
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (hits.length >= max) return;
        if (d.isDirectory()) {
          if (IGNORED_DIRS.has(d.name)) continue;
          walk(path.join(dir, d.name));
        } else if (d.isFile()) {
          const file = path.join(dir, d.name);
          let text;
          try {
            const st = fs.statSync(file);
            if (st.size > 2 * 1024 * 1024) continue;
            text = fs.readFileSync(file, 'utf8');
          } catch { continue; }
          if (text.includes('\u0000')) continue;
          text.split('\n').forEach((line, i) => {
            if (hits.length < max && re.test(line)) {
              hits.push({ file: path.relative(realRoot, file), line: i + 1, text: line.slice(0, 400) });
            }
          });
        }
      }
    };
    const st = fs.statSync(abs);
    if (st.isFile()) {
      fs.readFileSync(abs, 'utf8').split('\n').forEach((line, i) => {
        if (hits.length < max && re.test(line)) hits.push({ file: path.relative(realRoot, abs), line: i + 1, text: line.slice(0, 400) });
      });
    } else {
      walk(abs);
    }
    return { pattern, hits, truncated: hits.length >= max };
  }

  return { root: realRoot, resolveInside, read, write, list, grep };
}
