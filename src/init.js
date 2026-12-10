// `reel-kobo init <folder>`: a work folder that Claude Code understands from the first message.
// Copies workspace/CLAUDE.md, skills/ -> .claude/skills and agents/ -> .claude/agents (the same files the plugin ships) and writes .mcp.json, .claude/settings.json and
// .claude/launch.json pointing at this install of reel-kobo. Existing files are kept (merged for the JSON ones).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = path.join(PKG_DIR, 'workspace');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { return null; } };
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2) + '\n'); };

function copyTree(src, dst, log, force) {
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copyTree(s, d, log, force); continue; }
    if (fs.existsSync(d) && !force) {
      if (fs.readFileSync(d).equals(fs.readFileSync(s))) continue;
      if (e.name === 'CLAUDE.md') {   // the user's own CLAUDE.md stays; ours goes next to it and is imported
        const side = path.join(dst, 'CLAUDE.reel-kobo.md'); fs.copyFileSync(s, side);
        const cur = fs.readFileSync(d, 'utf8');
        const imp = '@' + 'CLAUDE.reel-kobo.md';   // a Claude Code import line
        if (!cur.includes(imp)) fs.appendFileSync(d, `\n\n# リール工房\n${imp}\n`);
        log.push('CLAUDE.md は今のものを残し、リール工房の分を CLAUDE.reel-kobo.md に置いて読み込むようにしました');
      } else log.push('そのまま残しました（--force で上書き）: ' + path.relative(dst, d));
      continue;
    }
    fs.copyFileSync(s, d);
  }
}

export function initWorkspace(dir, { force = false } = {}) {
  const root = path.resolve(dir); fs.mkdirSync(root, { recursive: true });
  const log = [];
  copyTree(TEMPLATE, root, log, force);
  for (const [from, to] of [['skills', ['.claude', 'skills']], ['agents', ['.claude', 'agents']]]) {
    const d = path.join(root, ...to); fs.mkdirSync(d, { recursive: true }); copyTree(path.join(PKG_DIR, from), d, log, force);
  }
  const bin = path.join(PKG_DIR, 'bin', 'reel-kobo.js').replace(/\\/g, '/');
  const node = process.execPath.replace(/\\/g, '/');   // full path: the Claude desktop app may not see node on PATH

  const mcpFile = path.join(root, '.mcp.json'); const mcp = readJson(mcpFile) || {};
  mcp.mcpServers = { ...(mcp.mcpServers || {}), 'reel-kobo': { command: node, args: [bin, 'mcp'] } };
  writeJson(mcpFile, mcp);

  const setFile = path.join(root, '.claude', 'settings.json'); const set = readJson(setFile) || {};
  set.enabledMcpjsonServers = [...new Set([...(set.enabledMcpjsonServers || []), 'reel-kobo'])];
  set.permissions = set.permissions || {};
  set.permissions.allow = [...new Set([...(set.permissions.allow || []), 'mcp__reel-kobo'])];
  writeJson(setFile, set);

  const lFile = path.join(root, '.claude', 'launch.json'); const l = readJson(lFile) || { version: '0.0.1', configurations: [] };
  l.configurations = (l.configurations || []).filter(c => c.name !== 'reel-editor');
  l.configurations.push({ name: 'reel-editor', runtimeExecutable: node, runtimeArgs: [bin, 'editor', '--root', '.', '--port', '8765'], port: 8765 });
  writeJson(lFile, l);

  log.push(`作業フォルダ: ${root}`, `  .claude/skills（${fs.readdirSync(path.join(root, '.claude', 'skills')).length} 個）・.claude/agents・CLAUDE.md・.mcp.json（reel-kobo → ${bin}）`);
  return { dir: root, log };
}
