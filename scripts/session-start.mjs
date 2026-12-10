// Plugin SessionStart hook. Node built-ins only until the packages are there.
// 1. packages: Claude Code installs them from package-lock.json, but if that failed (60 s limit) run npm install here.
// 2. ffmpeg: the plugin install skips npm scripts, so ffmpeg-static has no binary -> fetch it into ~/.reel-kobo/bin.
// 3. print the always-on rules (workspace/CLAUDE.md minus the folder parts) and what is still missing, as additionalContext.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const notes = [];
const log = (s) => process.stderr.write('[reel-kobo] ' + s + '\n');

function packagesReady() { return ['@modelcontextprotocol/sdk', '@napi-rs/canvas', 'zod', 'ffmpeg-static'].every(p => fs.existsSync(path.join(ROOT, 'node_modules', ...p.split('/'), 'package.json'))); }

if (!packagesReady() && !process.env.REEL_KOBO_SKIP_INSTALL) {
  log('部品（npm のパッケージ）を入れています…（初回だけ。1〜3 分）');
  const opts = { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 540000 };
  const r = process.platform === 'win32'   // npm is npm.cmd on Windows: run it through the shell as one command line
    ? spawnSync('npm install --omit=dev --no-audit --no-fund', { ...opts, shell: true })
    : spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], opts);
  if (r.status !== 0 || !packagesReady()) notes.push('リール工房の部品を入れられませんでした（npm install が失敗）。Node.js 20 以上が入っているか確かめ、リール工房のフォルダ ' + ROOT + ' で `npm install` を実行してから Claude Code を開き直すよう、使う人に伝える。' + (r.stderr ? ' エラー: ' + r.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') : ''));
  else notes.push('リール工房の部品を今入れたので、MCP（kobo_ の道具）が見えないときは Claude Code を開き直すよう使う人に伝える。');
}

let missing = [];
if (packagesReady()) {
  try {
    const S = await import(pathToFileURL(path.join(ROOT, 'src', 'setup.js')).href);
    if (!S.hasFfmpeg() && !process.env.REEL_KOBO_SKIP_INSTALL) { log('ffmpeg を入れています…'); await S.setupFfmpeg(log); }
    missing = S.doctor().filter(i => !i.ok).map(i => i.name);
  } catch (e) { notes.push('リール工房の準備の確認に失敗: ' + e.message); }
}
if (missing.length) notes.push(`リール工房の準備で足りないもの: ${missing.join('・')}。編集を始める前に、使う人に一言断ってから kobo_setup で入れる（/reel-kobo:reel-setup）。`);

// always-on rules: the workspace CLAUDE.md without the folder layout (the plugin works in any folder)
let rules = '';
try {
  const md = fs.readFileSync(path.join(ROOT, 'workspace', 'CLAUDE.md'), 'utf8');
  rules = md.split(/\n(?=## )/).filter(sec => !/^## フォルダ/.test(sec)).join('\n').replace(/^# .*\n/, '');
} catch { }
const ctx = ['# リール工房（プラグイン）が入っています。縦型リールの編集では次を守る。', notes.join('\n'), rules.trim()].filter(Boolean).join('\n\n');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx.slice(0, 9500) } }));
