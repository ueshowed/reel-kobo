// Downloading material from a share link: Google Drive (file or folder), Dropbox (file or folder = zip), or a direct URL.
// Only the URL the user gave is fetched (plus, for a Drive folder, the files listed inside it).
// - Drive file links go to the direct-download endpoint (the large-file warning is skipped; if the warning page still
//   comes back, its form is followed once).
// - Drive folders are listed through the embeddable folder view (works without sign-in when shared as "Anyone with the
//   link"); subfolders go to same-named subfolders, Google Docs / Sheets / Slides are skipped.
// - Dropbox links get dl=1; a folder arrives as a zip and is extracted into its own subfolder.
// - Downloads resume: the partial file is kept as <dest>/.kobo-dl-<hash>.part, retried with a Range request, and a
//   transfer slower than 1 KB/s for 60 s is cut and retried.
// - An HTML page instead of a file means the link is not public: a clear error says so.
// - <dest>/.kobo-downloads.json remembers which URL gave which files, so skipExisting skips a link already fetched.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const DRIVE = 'https://drive.google.com';
const DRIVE_DL = 'https://drive.usercontent.google.com';
const RECORD = '.kobo-downloads.json';
const EXT_BY_TYPE = {
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/wav': '.wav',
  'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/zip': '.zip'
};
export const NOT_PUBLIC = 'ファイルではなくウェブページが返ってきました。共有設定が「リンクを知っている全員」になっていない可能性があります。共有した人に、共有設定を「リンクを知っている全員（閲覧者）」にしてもらってください。';

// ------------------------------------------------------------------ URL kinds
// { kind: 'drive-file' | 'drive-folder' | 'dropbox' | 'dropbox-folder' | 'direct' | 'local', id?, url (what to fetch) }
export function classifyUrl(u) {
  u = String(u || '').trim();
  if (!u) throw new Error('URL が空です。');
  if (!/^https?:\/\//i.test(u)) {
    if (fs.existsSync(u)) return { kind: 'local', url: path.resolve(u) };
    throw new Error(`URL ではなく、その名前のファイルも見つかりません: ${u}`);
  }
  let x; try { x = new URL(u); } catch { throw new Error(`URL の形が正しくありません: ${u}`); }
  const host = x.hostname.toLowerCase();
  if (/(^|\.)(drive|docs)\.google\.com$/.test(host) || host === 'drive.usercontent.google.com') {
    let m = x.pathname.match(/\/folders\/([\w-]+)/);
    if (m) return { kind: 'drive-folder', id: m[1], url: `${DRIVE}/embeddedfolderview?id=${m[1]}` };
    if (/\/folderview$/.test(x.pathname) && x.searchParams.get('id')) { const id = x.searchParams.get('id'); return { kind: 'drive-folder', id, url: `${DRIVE}/embeddedfolderview?id=${id}` }; }
    if (/^\/(document|spreadsheets|presentation|forms)\//.test(x.pathname)) throw new Error('Google ドキュメント・スプレッドシート・スライドは動画の素材として落とせません（ファイルのリンクを渡してください）。');
    m = x.pathname.match(/\/file\/d\/([\w-]+)/);
    const id = m ? m[1] : x.searchParams.get('id');
    if (id && /^[\w-]+$/.test(id)) return { kind: 'drive-file', id, url: driveFileUrl(id) };
    throw new Error(`Google ドライブのリンクの形が分かりません（ファイルかフォルダの共有リンクを渡してください）: ${u}`);
  }
  if (/(^|\.)dropbox\.com$/.test(host) && !/dropboxusercontent/.test(host)) {
    const folder = /^\/(sh|scl\/fo)\//.test(x.pathname);
    x.searchParams.delete('dl'); x.searchParams.set('dl', '1');
    return { kind: folder ? 'dropbox-folder' : 'dropbox', url: x.toString() };
  }
  return { kind: 'direct', url: u };
}
export const driveFileUrl = (id) => `${DRIVE_DL}/download?id=${id}&export=download&confirm=t`;

// ------------------------------------------------------------------ small helpers
export function safeName(n) {
  let s = String(n || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, '');
  if (!s || s === '.' || s === '..') s = '_';
  return s;
}
export function htmlDecode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (all, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') { const c = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return Number.isFinite(c) ? String.fromCodePoint(c) : all; }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k] ?? all;
  });
}
// header values arrive as latin1 code units; a raw UTF-8 file name needs decoding again
function fixLatin1(s) {
  if (!/[\x80-\xff]/.test(s) || /[^\x00-\xff]/.test(s)) return s;
  const d = Buffer.from(s, 'latin1').toString('utf8');
  return d.includes('\ufffd') ? s : d;
}
export function fileNameFromDisposition(cd) {
  if (!cd) return null;
  let m = cd.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (m) { try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch { } }
  m = cd.match(/filename\s*=\s*"([^"]+)"/); if (m) return fixLatin1(m[1]);
  m = cd.match(/filename\s*=\s*([^;]+)/); if (m) return fixLatin1(m[1].trim());
  return null;
}
// The files listed by a Drive embeddedfolderview page: [{ id, title, href, folder, doc }]
export function parseDriveFolder(html) {
  if (!/flip-entry|folderlandingpage/.test(html)) return null;
  const out = [];
  const re = /<div class="flip-entry" id="entry-([\w-]+)"[\s\S]*?<a href="([^"]+)"[\s\S]*?<div class="flip-entry-title">([^<]*)<\/div>/g;
  for (const m of html.matchAll(re)) {
    const href = htmlDecode(m[2]);
    out.push({ id: m[1], title: htmlDecode(m[3]).trim(), href, folder: /\/folders\//.test(href), doc: /docs\.google\.com\/(document|spreadsheets|presentation|forms)/.test(href) });
  }
  return out;
}
// Drive's "can't scan this file for viruses" page: a form with hidden inputs that leads to the file.
export function driveConfirmUrl(html) {
  const f = html.match(/<form[^>]*id="download-form"[^>]*action="([^"]+)"[\s\S]*?<\/form>/);
  if (!f) return null;
  const u = new URL(htmlDecode(f[1]));
  for (const m of f[0].matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
    const n = m[0].match(/name="([^"]*)"/), v = m[0].match(/value="([^"]*)"/);
    if (n) u.searchParams.set(htmlDecode(n[1]), v ? htmlDecode(v[1]) : '');
  }
  return u.toString();
}
const uniquePath = (dir, file) => {
  const ext = path.extname(file), base = path.basename(file, ext);
  let p = path.join(dir, file);
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
};
const readRecord = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, RECORD), 'utf8')); } catch { return {}; } };
function writeRecord(dir, url, files) {
  const r = readRecord(dir); r[url] = { files: files.map(f => path.relative(dir, f).split(path.sep).join('/')), at: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, RECORD), JSON.stringify(r, null, 1));
}
function recorded(dir, url) {
  const e = readRecord(dir)[url]; if (!e || !e.files?.length) return null;
  const files = e.files.map(f => path.join(dir, f));
  return files.every(f => fs.existsSync(f)) ? files : null;
}
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (reel-kobo)';

// ------------------------------------------------------------------ the transfer (resume, retry, stall)
class Fatal extends Error { }
// Fetch url into the partial file `part` (resuming what is there). Returns { type, disposition, finalUrl } or { html }.
export async function fetchToFile(url, part, { onProgress, retries = 5, stallSec = 60, minBps = 1024, fetchImpl = fetch } = {}) {
  const metaFile = part + '.json';
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) { onProgress && onProgress(`  再試行 ${attempt}/${retries}（${lastErr?.message || ''}）`); await sleep(Math.min(30000, 2000 * attempt)); }
    let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    let meta = null; try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { }
    if (have && !meta) { fs.rmSync(part, { force: true }); have = 0; }
    const ac = new AbortController(); let stalled = false, timer = null;
    try {
      const res = await fetchImpl(url, { redirect: 'follow', signal: ac.signal, headers: { 'User-Agent': UA, ...(have ? { Range: `bytes=${have}-` } : {}) } });
      if (res.status === 416 && have && meta) { if (!meta.total || meta.total === have) return meta; fs.rmSync(part, { force: true }); throw new Error('途中のファイルが合わない'); }
      if (!res.ok) {
        const e = new (res.status >= 500 || res.status === 408 || res.status === 429 ? Error : Fatal)(`サーバーの返事が ${res.status} でした` + (res.status === 404 ? '（リンクが間違っているか、消されています）' : res.status === 403 || res.status === 401 ? '（共有設定が「リンクを知っている全員」になっていない可能性があります）' : ''));
        try { await res.body?.cancel(); } catch { }
        throw e;
      }
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (type === 'text/html') return { html: await res.text(), finalUrl: res.url };
      const partial = res.status === 206 && have > 0;
      if (!partial) have = 0;
      const len = +res.headers.get('content-length') || 0;
      const cr = (res.headers.get('content-range') || '').match(/\/(\d+)$/);
      const total = cr ? +cr[1] : len ? have + len : 0;
      if (!partial || !meta) { meta = { type, disposition: res.headers.get('content-disposition') || '', finalUrl: res.url, total }; fs.writeFileSync(metaFile, JSON.stringify(meta)); }
      const fd = fs.openSync(part, partial ? 'a' : 'w');
      let got = have; const samples = [[Date.now(), got]]; let lastSay = Date.now();
      timer = setInterval(() => {
        const now = Date.now(); samples.push([now, got]);
        while (samples.length > 1 && now - samples[1][0] >= stallSec * 1000) samples.shift();
        const [t0, b0] = samples[0];
        if (now - t0 >= stallSec * 1000 && (got - b0) / ((now - t0) / 1000) < minBps) { stalled = true; ac.abort(); }
      }, Math.min(5000, stallSec * 250));
      try {
        for await (const chunk of res.body) {
          fs.writeSync(fd, chunk); got += chunk.length;
          if (onProgress && Date.now() - lastSay > 5000) { lastSay = Date.now(); onProgress(`  ${mb(got)}${total ? ' / ' + mb(total) : ''}`); }
        }
      } finally { fs.closeSync(fd); }
      if (total && got < total) throw new Error(`途中で切れました（${mb(got)} / ${mb(total)}）`);
      return meta;
    } catch (e) {
      lastErr = stalled ? new Error(`${stallSec} 秒のあいだ 1 KB/s より遅かった`) : e?.cause?.code ? new Error(`${e.message} (${e.cause.code})`) : e;
      if (e instanceof Fatal) throw e;
    } finally { if (timer) clearInterval(timer); }
  }
  throw new Error(`ダウンロードに失敗しました（${retries} 回やり直しました）: ${lastErr?.message || ''}`);
}

// ------------------------------------------------------------------ zip
export function extractZip(zip, dir) {
  fs.mkdirSync(dir, { recursive: true });
  let r;
  if (process.platform === 'win32') {
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    r = spawnSync(fs.existsSync(tar) ? tar : 'tar', ['-xf', zip, '-C', dir], { encoding: 'utf8', windowsHide: true });
  } else if (process.platform === 'darwin' && spawnSync('ditto', ['-h'], { stdio: 'ignore' }).error == null) {
    r = spawnSync('ditto', ['-x', '-k', zip, dir], { encoding: 'utf8' });
  } else {
    r = spawnSync('unzip', ['-q', '-o', zip, '-d', dir], { encoding: 'utf8' });
    if (r.status === 1) r.status = 0;                      // unzip: 1 = warnings only
  }
  if (r.error || r.status !== 0) throw new Error('zip を展開できませんでした: ' + (r.error?.message || (r.stderr || '').split(/\r?\n/).filter(Boolean).slice(-2).join(' | ')));
  const files = [];
  const walk = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); if (e.isDirectory()) { if (e.name !== '__MACOSX') walk(q); } else files.push(q); } };
  walk(dir);
  return files;
}

// ------------------------------------------------------------------ one file
async function saveUrl(dl, destDir, wantName, { onProgress, fetchImpl, kind }) {
  fs.mkdirSync(destDir, { recursive: true });
  const part = path.join(destDir, '.kobo-dl-' + crypto.createHash('sha1').update(dl).digest('hex').slice(0, 12) + '.part');
  let r = await fetchToFile(dl, part, { onProgress, fetchImpl });
  if (r.html && kind === 'drive-file') {
    const next = driveConfirmUrl(r.html);
    if (next) r = await fetchToFile(next, part, { onProgress, fetchImpl });
  }
  if (r.html) { fs.rmSync(part, { force: true }); fs.rmSync(part + '.json', { force: true }); throw new Error(NOT_PUBLIC); }

  let name = fileNameFromDisposition(r.disposition);
  if (!name) { try { const seg = decodeURIComponent(new URL(r.finalUrl || dl).pathname.split('/').pop() || ''); if (/\.\w{2,4}$/.test(seg)) name = seg; } catch { } }
  if (!name) name = 'download_' + new Date().toISOString().replace(/\D/g, '').slice(0, 14) + (EXT_BY_TYPE[r.type] || '');
  if (wantName) name = path.extname(wantName) ? wantName : wantName + path.extname(name);
  name = safeName(name);
  const target = uniquePath(destDir, name);
  fs.renameSync(part, target); fs.rmSync(part + '.json', { force: true });

  if (path.extname(target).toLowerCase() === '.zip' || r.type === 'application/zip') {
    const base = path.basename(target, path.extname(target));
    let dir = path.join(destDir, base); for (let i = 2; fs.existsSync(dir); i++) dir = path.join(destDir, `${base} (${i})`);
    const files = extractZip(target, dir); fs.rmSync(target, { force: true });
    onProgress && onProgress(`zip を展開しました: ${dir}（${files.length} 個）`);
    for (const f of files) onProgress && onProgress(`  ${path.relative(destDir, f)}  (${mb(fs.statSync(f).size)})`);
    return files;
  }
  onProgress && onProgress(`保存しました: ${target}  (${mb(fs.statSync(target).size)}, ${r.type || '種類不明'})`);
  return [target];
}

// ------------------------------------------------------------------ Drive folder
async function listDriveFolder(id, fetchImpl) {
  const res = await fetchImpl(`${DRIVE}/embeddedfolderview?id=${id}`, { redirect: 'follow', headers: { 'User-Agent': UA } });
  const html = await res.text();
  const entries = res.ok ? parseDriveFolder(html) : null;
  if (!entries) throw new Error('Google ドライブのフォルダを読めませんでした。共有設定が「リンクを知っている全員」になっていない可能性があります。');
  return entries;
}
async function saveDriveFolder(id, destDir, rel, o, out) {
  const entries = await listDriveFolder(id, o.fetchImpl);
  if (!entries.length) o.onProgress && o.onProgress(`${rel || '.'}: （空のフォルダ）`);
  for (const e of entries) {
    const title = safeName(e.title), relP = rel ? `${rel}/${title}` : title;
    if (e.folder) { out.listed.push({ path: relP + '/', folder: true }); o.onProgress && o.onProgress(`[フォルダ] ${relP}`); await saveDriveFolder(e.id, path.join(destDir, title), relP, o, out); continue; }
    if (e.doc) { out.listed.push({ path: relP, skipped: 'google-docs' }); out.skipped.push(relP); o.onProgress && o.onProgress(`[Google ドキュメント類なので飛ばす] ${relP}`); continue; }
    out.listed.push({ path: relP, id: e.id });
    if (o.listOnly) { o.onProgress && o.onProgress(relP); continue; }
    const dl = driveFileUrl(e.id);
    const had = o.skipExisting && (recorded(destDir, dl) || (fs.existsSync(path.join(destDir, title)) ? [path.join(destDir, title)] : null));
    if (had) { out.skipped.push(relP); out.files.push(...had); o.onProgress && o.onProgress(`${relP}（もうあるので飛ばす）`); continue; }
    o.onProgress && o.onProgress(relP);
    const files = await saveUrl(dl, destDir, null, { ...o, kind: 'drive-file' });
    writeRecord(destDir, dl, files); out.files.push(...files);
  }
}

// ------------------------------------------------------------------ entry
// getMaterial(url, dest, { listOnly, skipExisting, name, onProgress }) -> { kind, files: [full paths], skipped: [..], listed: [..] }
export async function getMaterial(url, dest, { listOnly = false, skipExisting = false, name, onProgress, fetchImpl = fetch } = {}) {
  const c = classifyUrl(url);
  dest = path.resolve(dest);
  const out = { kind: c.kind, files: [], skipped: [], listed: [] };
  const o = { listOnly, skipExisting, onProgress, fetchImpl };
  if (c.kind === 'drive-folder') { if (!listOnly) fs.mkdirSync(dest, { recursive: true }); await saveDriveFolder(c.id, dest, '', o, out); return out; }
  if (listOnly) throw new Error('中身の一覧（listOnly）は Google ドライブのフォルダのリンクだけで使えます。');
  fs.mkdirSync(dest, { recursive: true });
  const key = String(url).trim();
  if (skipExisting) {
    const had = recorded(dest, key);
    if (had) { out.files = had; out.skipped = had.map(f => path.relative(dest, f)); onProgress && onProgress(`もう落としてあるので飛ばす: ${key}`); return out; }
  }
  if (c.kind === 'local') {
    const src = c.url; const st = fs.statSync(src);
    const copyOne = (f, dir) => { const t = uniquePath(dir, safeName(path.basename(f))); fs.copyFileSync(f, t); return t; };
    if (st.isDirectory()) {
      const walk = (p, d) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { if (e.name.startsWith('.') || e.name === '_analysis') continue; const q = path.join(p, e.name); if (e.isDirectory()) { const nd = path.join(d, safeName(e.name)); fs.mkdirSync(nd, { recursive: true }); walk(q, nd); } else out.files.push(copyOne(q, d)); } };
      walk(src, dest);
    } else {
      const t = uniquePath(dest, safeName(name ? (path.extname(name) ? name : name + path.extname(src)) : path.basename(src)));
      fs.copyFileSync(src, t); out.files.push(t);
    }
    onProgress && onProgress(`コピーしました: ${src} → ${dest}（${out.files.length} 個）`);
  } else {
    out.files = await saveUrl(c.url, dest, name, { onProgress, fetchImpl, kind: c.kind });
  }
  writeRecord(dest, key, out.files);
  return out;
}
