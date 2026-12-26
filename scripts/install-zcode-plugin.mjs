#!/usr/bin/env node
// scripts/install-zcode-plugin.mjs — 把 zcode-plugin 安装进本机 ZCode
//   node scripts/install-zcode-plugin.mjs [--dry-run] [--no-install]
//   1. 生成 marketplace/（marketplace.json + plugins/zcode-collab 副本）
//   2. zcode plugins validate / marketplace add / install / enable
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../gateway/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKET_NAME = 'zcode-collab-local';
const PLUGIN_ID = `zcode-collab@${MARKET_NAME}`;
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const noInstall = args.includes('--no-install');

function copyDir(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

function run(cmdArgs, { allowFail = false } = {}) {
  const printable = `${config.node} ${config.zcodeCjs} ${cmdArgs.join(' ')}`;
  console.log(`$ ${printable}`);
  if (dryRun) return { status: 0, stdout: '', stderr: '' };
  const res = spawnSync(config.node, [config.zcodeCjs, ...cmdArgs], { encoding: 'utf8', windowsHide: true });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0 && !allowFail) {
    console.error(`command failed (${res.status}): ${printable}`);
    process.exit(res.status || 1);
  }
  return res;
}

// 1) marketplace 目录
const marketDir = path.join(ROOT, 'marketplace');
const pluginDir = path.join(marketDir, 'plugins', 'zcode-collab');
fs.mkdirSync(marketDir, { recursive: true });
copyDir(path.join(ROOT, 'zcode-plugin'), pluginDir);
const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, '.zcode-plugin', 'plugin.json'), 'utf8'));
fs.writeFileSync(path.join(marketDir, 'marketplace.json'), JSON.stringify({
  name: MARKET_NAME,
  version: manifest.version,
  description: 'zcode-collab 本地插件市场：ZCode 端协作桥（B 端 MCP 工具 + hooks + skill/command/agent）',
  owner: { name: 'zcode-collab' },
  plugins: [{
    name: 'zcode-collab',
    source: './plugins/zcode-collab',
    version: manifest.version,
    description: manifest.description,
    displayName: 'ZCode Collab',
    description_i18n: manifest.description_i18n,
    category: 'developer-tools',
    keywords: manifest.keywords,
  }],
}, null, 2));
console.log(`[zcode-collab] marketplace written: ${marketDir}`);

// 2) 注册 + 安装 + 启用
if (!config.zcodeCjs) {
  console.error('[zcode-collab] zcode.cjs not found; set ZCODE_CJS and rerun.');
  process.exit(1);
}
run(['plugins', 'validate', marketDir]);
if (!noInstall) {
  run(['plugins', 'marketplace', 'add', marketDir], { allowFail: true });
  run(['plugins', 'install', PLUGIN_ID], { allowFail: true });
  run(['plugins', 'enable', PLUGIN_ID], { allowFail: true });
  run(['plugins', 'list', '--json'], { allowFail: true });
}

console.log('\n[zcode-collab] Lead 端 MCP 配置片段：');
console.log(`# ZCode / Claude（~/.zcode/cli/config.json 或 claude_desktop_config.json）`);
console.log(JSON.stringify({
  mcpServers: {
    'zcode-collab': {
      command: config.node,
      args: [path.join(ROOT, 'mcp', 'zcode-mcp.mjs')],
      env: { ZCODE_BRIDGE_URL: `http://${config.host}:${config.port}` },
    },
  },
}, null, 2));
console.log('\n# Codex (~/.codex/config.toml)');
console.log(`[mcp_servers.zcode_collab]\ncommand = '${config.node.replace(/\\/g, '\\\\')}'\nargs = ['${path.join(ROOT, 'mcp', 'zcode-mcp.mjs').replace(/\\/g, '\\\\')}']\nstartup_timeout_sec = 120`);
