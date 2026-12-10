// The render cache (<case>/_render/kobo) and how it is cleaned (2026-12-08).
// A 4K render keeps one lossless clip per shot (shots_2160/*.avi) and one PNG per overlay state (ov/*.png) so the next
// version renders fast. Nothing removed them, and one month of work left ~430 GB. Now:
//   - every render writes used/<plan>.json (which cache files it needs, where its mp4 went) and touches those files,
//     and adds "mp4 -> cache" to ~/.reel-kobo/renders.json
//   - cleanDelivered(mp4): after the mp4 is delivered, the cache of that video (all its versions) goes. Files another
//     video still lists stay; files nobody lists go unless they were written in the last 2 hours (a render running now)
//   - pruneStale(rc, days): files not used for `days` days go (every render does this for its own cache, default 14,
//     ~/.reel-kobo/config.json "render_cache_days", 0 = never)
// All of it is cache: a removed file is made again by the next render (that render is slower, nothing else changes).
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './knowledge.js';

const FRESH_MS = 2 * 3600 * 1000;
const DAY_MS = 86400 * 1000;
const CACHE_DIRS = /^(shots_\d+|ov)$/;

export function stemOf(base) {
  const m = String(base).match(/^(.*?)_v\d+(?=$|[._-])/);
  return m ? m[1] : String(base).replace(/\.storyboard_plan$/, '');
}
const key = (p) => { const r = path.resolve(p); return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r; };
const indexFile = () => path.join(homeDir(), 'renders.json');
function readJson(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); } catch { return d; } }
function writeJson(p, v) { fs.mkdirSync(path.dirname(p), { recursive: true }); const t = p + '.' + process.pid + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 1)); fs.renameSync(t, p); }

export function cacheDays() {
  const c = readJson(path.join(homeDir(), 'config.json'), {});
  const d = c.render_cache_days;
  return d === undefined || d === null || isNaN(+d) ? 14 : +d;
}

// Called by the render: before the shots are made (files = the shot clips) and again with the overlays.
// kind: the picture size (2160 / 1080 / 540 = proxy), so a quick check render never pushes out the 4K one.
// merge: a render of a part (--from / --to) adds its files to the plan's record instead of replacing it.
export function recordUse(rc, base, { files = [], out = null, kind = null, merge = false } = {}) {
  const dir = path.join(rc, 'used');
  fs.mkdirSync(dir, { recursive: true });
  let rel = files.map(f => path.relative(rc, f).replace(/\\/g, '/'));
  const mf = path.join(dir, base + '.json');
  const prev = merge ? readJson(mf, null) : null;
  if (prev && Array.isArray(prev.files)) rel = prev.files.concat(rel);
  rel = [...new Set(rel)];
  const now = new Date();
  for (const f of files) { try { fs.utimesSync(f, now, now); } catch { } }
  writeJson(mf, { base, stem: stemOf(base), kind: kind ?? prev?.kind ?? null, out: out ? path.resolve(out) : (prev?.out ?? null), at: now.toISOString(), files: rel });
  if (out) {
    const idx = readJson(indexFile(), {});
    idx[key(out)] = { rc: path.resolve(rc), base, at: now.toISOString() };
    const ks = Object.keys(idx);
    if (ks.length > 3000) ks.sort((a, b) => String(idx[a].at).localeCompare(String(idx[b].at))).slice(0, ks.length - 3000).forEach(k => delete idx[k]);
    try { writeJson(indexFile(), idx); } catch { }
  }
}

function manifests(rc) {
  const dir = path.join(rc, 'used');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(n => ({ file: path.join(dir, n), ...readJson(path.join(dir, n), {}) }));
}
function cacheFiles(rc) {
  const out = [];
  if (!fs.existsSync(rc)) return out;
  for (const d of fs.readdirSync(rc, { withFileTypes: true })) {
    if (!d.isDirectory() || !CACHE_DIRS.test(d.name)) continue;
    for (const f of fs.readdirSync(path.join(rc, d.name), { withFileTypes: true })) if (f.isFile()) out.push(path.join(rc, d.name, f.name));
  }
  return out;
}
function sizeOf(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return st.size;
    return fs.readdirSync(p).reduce((a, n) => a + sizeOf(path.join(p, n)), 0);
  } catch { return 0; }
}
function rm(p, dry, res) {
  const s = sizeOf(p);
  if (!dry) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { res.failed.push(`${p}: ${e.message}`); return; } }
  res.bytes += s; res.removed++;
}
function tidy(rc, dry) {
  if (dry) return;
  for (const d of [path.join(rc, 'used'), ...['shots_540', 'shots_1080', 'shots_2160', 'ov', 'work', 'proxy', 'editor'].map(n => path.join(rc, n)), rc, path.dirname(rc)]) {
    try { if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d); } catch { }
  }
}

// Cache that has not been used for `days` days.
export function pruneStale(rc, days = cacheDays(), { dry = false, now = Date.now(), keepDirs = false } = {}) {
  const res = { rc, bytes: 0, removed: 0, failed: [] };
  if (!(days > 0) || !fs.existsSync(rc)) return res;
  const limit = now - days * DAY_MS;
  for (const f of cacheFiles(rc)) { let m; try { m = fs.statSync(f).mtimeMs; } catch { continue; } if (m < limit) rm(f, dry, res); }
  for (const m of manifests(rc)) if (Date.parse(m.at || 0) < limit) rm(m.file, dry, res);
  for (const sub of ['work', 'proxy', 'editor']) {
    const d = path.join(rc, sub); if (!fs.existsSync(d)) continue;
    for (const n of fs.readdirSync(d)) { const p = path.join(d, n); let m; try { m = fs.statSync(p).mtimeMs; } catch { continue; } if (m < limit) rm(p, dry, res); }
  }
  if (!keepDirs) tidy(rc, dry);   // a render in progress keeps its (maybe still empty) folders
  return res;
}

// After a whole render: what the next version cannot use goes (2026-12-08 ユーザー「次のバージョン書き出しに不必要な
// ものは自動で消す」). The next version starts from the newest one, so for each video (stem) and picture size only the
// newest record counts; files only older versions listed go, and so do files nobody lists (made before the records
// existed). Kept anyway: anything a record from the last 2 hours lists or that was written in the last 2 hours (a render
// running in another session). The work / proxy folders of older versions go with them.
export function pruneSuperseded(rc, { dry = false, now = Date.now() } = {}) {
  const res = { rc, bytes: 0, removed: 0, failed: [] };
  if (!fs.existsSync(rc)) return res;
  const all = manifests(rc).filter(m => m.base);
  const groupOf = (m) => `${m.stem || stemOf(m.base)}|${m.kind ?? (/_proxy$/.test(m.base) ? 540 : '')}`;
  const newest = new Map();
  for (const m of all) { const g = groupOf(m); const cur = newest.get(g); if (!cur || Date.parse(m.at || 0) > Date.parse(cur.at || 0)) newest.set(g, m); }
  const live = all.filter(m => newest.get(groupOf(m)) === m || now - Date.parse(m.at || 0) < FRESH_MS);
  const dead = all.filter(m => !live.includes(m));
  const keep = new Set(live.flatMap(m => m.files || []));
  for (const f of cacheFiles(rc)) {
    if (keep.has(path.relative(rc, f).replace(/\\/g, '/')) || /\.tmp/.test(f)) continue;
    let m; try { m = fs.statSync(f).mtimeMs; } catch { continue; }
    if (now - m < FRESH_MS) continue;
    rm(f, dry, res);
  }
  for (const m of dead) rm(m.file, dry, res);
  const liveBases = new Set(live.map(m => m.base.replace(/_proxy$/, '')));
  const deadBases = new Set(dead.map(m => m.base.replace(/_proxy$/, '')).filter(b => !liveBases.has(b)));
  for (const sub of ['work', 'proxy']) {
    const d = path.join(rc, sub); if (!fs.existsSync(d)) continue;
    for (const n of fs.readdirSync(d)) if (deadBases.has(n.replace(/_proxy$/, '').replace(/\.mp4$/, ''))) rm(path.join(d, n), dry, res);
  }
  return res;
}

// After `mp4` is delivered: the cache of that video goes (every version of it).
export function cleanDelivered(mp4, { dry = false, now = Date.now() } = {}) {
  const idx = readJson(indexFile(), {});
  const hit = idx[key(mp4)];
  if (!hit) return { found: false, mp4, bytes: 0, removed: 0, failed: [], note: 'この mp4 を書き出した記録がない（2026-12-08 より前の書き出しか、CapCut の書き出し）。古い中間ファイルは書き出しのたびに日数で消える。' };
  const rc = hit.rc, stem = stemOf(hit.base);
  const res = { found: true, mp4, rc, stem, bytes: 0, removed: 0, failed: [] };
  const all = manifests(rc);
  const mine = all.filter(m => (m.stem || stemOf(m.base)) === stem);
  const others = all.filter(m => !mine.includes(m));
  const keep = new Set(others.flatMap(m => m.files || []));
  const minePlans = new Set(mine.flatMap(m => m.files || []));
  for (const f of cacheFiles(rc)) {
    const rel = path.relative(rc, f).replace(/\\/g, '/');
    if (keep.has(rel)) continue;
    if (/\.tmp/.test(f)) continue;
    let m; try { m = fs.statSync(f).mtimeMs; } catch { continue; }
    if (!minePlans.has(rel) && now - m < FRESH_MS) continue;   // someone else's render may be making it right now
    rm(f, dry, res);
  }
  for (const m of mine) rm(m.file, dry, res);
  const bases = new Set(mine.map(m => m.base).concat([hit.base]));
  for (const sub of ['work', 'proxy', 'editor']) {
    const d = path.join(rc, sub); if (!fs.existsSync(d)) continue;
    for (const n of fs.readdirSync(d)) {
      const b = n.replace(/_proxy$/, '').replace(/\.(mp4|json)$/, '');
      if (bases.has(b) || stemOf(b) === stem) rm(path.join(d, n), dry, res);
    }
  }
  tidy(rc, dry);
  if (!dry) { const i2 = readJson(indexFile(), {}); for (const k of Object.keys(i2)) if (i2[k].rc === rc && stemOf(i2[k].base) === stem) delete i2[k]; try { writeJson(indexFile(), i2); } catch { } }
  return res;
}

// Every _render/kobo under dir (for "clean up now").
export function findCaches(dir, depth = 6) {
  const out = [];
  const walk = (d, k) => {
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (!e.isDirectory() || /^(node_modules|\.git)$/.test(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.name === '_render') { const rc = path.join(p, 'kobo'); if (fs.existsSync(rc)) out.push(rc); continue; }
      if (k > 0) walk(p, k - 1);
    }
  };
  walk(path.resolve(dir), depth);
  return out;
}

export const gb = (b) => (b / 1073741824).toFixed(2) + ' GB';
