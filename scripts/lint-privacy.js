// Fail if anything that must not ship (paths, mail, Drive links, private names) is in the files that are published.
// Private names come from a list kept OUTSIDE the repo: REEL_KOBO_DENYLIST=<file> (one word or /regex/ per line).
import fs from 'node:fs';
import path from 'node:path';
import { PKG_DIR } from '../src/knowledge.js';

const generic = [
  [/[A-Za-z]:\\Users\\[^\\\s]+/g, 'Windows のユーザーフォルダのパス'],
  [/\/Users\/[^/\s]+\//g, 'Mac のユーザーフォルダのパス'],
  [/[\w.+-]+@[\w-]+\.[\w.]+/g, 'メールアドレス'],
  [/drive\.google\.com\/[^\s)]+|docs\.google\.com\/[^\s)]+/g, 'Google ドライブのリンク'],
  [/\b1[A-Za-z0-9_-]{24,}\b/g, 'ドライブのファイル ID らしきもの'],
  [/dropbox\.com\/[^\s)]+/g, 'Dropbox のリンク']
];
const allowMail = /noreply@|example\.(com|org)/;
const deny = [];
const dl = process.env.REEL_KOBO_DENYLIST;
if (dl && fs.existsSync(dl)) {
  for (const line of fs.readFileSync(dl, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'))) {
    const m = line.match(/^\/(.*)\/([a-z]*)$/);
    deny.push([m ? new RegExp(m[1], (m[2] || '') + 'g') : new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '非公開の名前']);
  }
} else console.log('(REEL_KOBO_DENYLIST が無いので、名前の確認はしません)');

const roots = ['knowledge', 'src', 'bin', 'scripts', 'skills', 'agents', 'hooks', 'workspace', 'test', '.claude-plugin', '.mcp.json', 'README.md', '設計.md'];
const files = [];
const walk = (p) => { if (!fs.existsSync(p)) return; const st = fs.statSync(p); if (st.isDirectory()) { for (const e of fs.readdirSync(p)) if (e !== 'node_modules') walk(path.join(p, e)); } else if (/\.(md|json|js|mjs|txt|html|ps1)$/.test(p)) files.push(p); };   // no exceptions: a brief listing "names to remove" once carried the names themselves
for (const r of roots) walk(path.join(PKG_DIR, r));
let n = 0;
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
  lines.forEach((ln, i) => {
    for (const [re, what] of [...generic, ...deny]) {
      re.lastIndex = 0; let m;
      while ((m = re.exec(ln))) {
        if (what === 'メールアドレス' && allowMail.test(m[0])) continue;
        if (f.endsWith('lint-privacy.js')) continue;
        console.log(`NG ${path.relative(PKG_DIR, f)}:${i + 1}  ${what}: ${m[0]}`); n++;
      }
    }
  });
}
console.log(n ? `${n} か所` : `OK (${files.length} files)`);
process.exitCode = n ? 1 : 0;
