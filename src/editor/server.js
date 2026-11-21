// Local editor for edit plans: http://localhost:<port>/ . Preview = a 540x960 proxy rendered without telops, telops drawn
// live from the plan in the browser; edits saved as a NEW plan file; 4K render in a child process.
// Files are served only from the root folder and the folders of the media the opened plans use. Listens on localhost only.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runFF } from '../ffmpeg.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(here, '..', '..', 'bin', 'reel-kobo.js');
const MIME = { '.mp4': 'video/mp4', '.mov': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.json': 'application/json; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const OUT_NAMES = ['出力', 'output'];

export function caseOf(planPath) {
  const d = path.dirname(planPath);
  if (path.basename(d) === 'edit_plans') return path.dirname(d);
  if (path.basename(d) === 'editor' && path.basename(path.dirname(d)) === 'kobo') return path.dirname(path.dirname(path.dirname(d)));   // <case>/_render/kobo/editor
  return d;
}
const outDirOf = (cs) => { for (const n of OUT_NAMES) if (fs.existsSync(path.join(cs, n))) return path.join(cs, n); return path.join(cs, 'output'); };
function labelsOf(cs) {
  const m = {};
  const walk = (d, depth) => { if (depth > 6 || !fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, depth + 1); else if (/spec\.json$/i.test(e.name)) { try { const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); for (const it of j.items || []) if (it && it.out) m[String(it.out).replace(/\\/g, '/').toLowerCase()] = String(it.text); } catch { } } } };
  walk(path.join(cs, '_edit'), 0);
  return m;
}

export function startEditor({ root = process.cwd(), port = 8765, allow = [] } = {}) {
  root = path.resolve(root);
  const allowed = new Set([root, ...allow.map(a => path.resolve(a))]);
  const isAllowed = (p) => { const f = path.resolve(String(p || '')); for (const a of allowed) if (f === a || f.startsWith(a + path.sep)) return true; return false; };
  const allowPlanMedia = (plan) => {
    const add = (p) => { if (p) allowed.add(path.dirname(path.resolve(String(p)))); };
    for (const k of Object.keys(plan.videos || {})) add(k); for (const k of Object.keys(plan.voices || {})) add(k);
    for (const s of plan.shots || []) { add(s.video); add(s.voice); } for (const i of plan.images || []) add(i.path); for (const x of plan.sfx || []) add(x.path); if (plan.bgm) add(plan.bgm.path);
  };
  const jobs = new Map(); let jobN = 0;

  const send = (res, code, body, type = 'text/plain; charset=utf-8') => { const b = Buffer.isBuffer(body) ? body : Buffer.from(String(body)); res.writeHead(code, { 'Content-Type': type, 'Content-Length': b.length, 'Cache-Control': 'no-store' }); res.end(b); };
  const json = (res, obj, code = 200) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');
  const body = (req) => new Promise((ok) => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => ok(Buffer.concat(c).toString('utf8'))); });
  const sendFile = (req, res, p) => {
    p = path.resolve(p);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return send(res, 404, 'not found: ' + p);
    const size = fs.statSync(p).size; const type = MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = m[1] ? +m[1] : 0; const end = m[2] ? Math.min(+m[2], size - 1) : Math.min(size - 1, start + 8 * 1048576 - 1);
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'no-store' });
      fs.createReadStream(p, { start, end }).pipe(res);
    } else { res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size, 'Cache-Control': 'no-store' }); fs.createReadStream(p).pipe(res); }
  };
  const proxyOf = (cs, base) => path.join(cs, '_render', 'kobo', 'proxy', base + '.mp4');
  const waveOf = (cs, base) => path.join(cs, '_render', 'kobo', 'work', base + '_proxy', 'wave.png');

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://localhost'); const q = Object.fromEntries(u.searchParams);
      switch (u.pathname) {
        case '/': return sendFile(req, res, path.join(here, 'index.html'));
        case '/api/projects': {
          const list = [];
          const dirs = [root, ...fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => path.join(root, e.name)).sort().reverse()];
          for (const d of dirs) {
            const ep = path.join(d, 'edit_plans'); if (!fs.existsSync(ep)) continue;
            const plans = fs.readdirSync(ep).filter(f => /\.json$/i.test(f) && !/_report\.json$|_voicecheck\.json$/i.test(f)).map(f => { const p = path.join(ep, f); const st = fs.statSync(p); return { name: f.replace(/\.json$/i, ''), path: p, mtime: st.mtime.toISOString().slice(0, 16).replace('T', ' '), t: st.mtimeMs }; }).sort((a, b) => b.t - a.t);
            if (plans.length) list.push({ name: path.basename(d), path: d, plans });
          }
          return json(res, list);
        }
        case '/api/plan': {
          const p = path.resolve(q.path || ''); if (!isAllowed(p)) return send(res, 403, 'path not allowed');
          const text = fs.readFileSync(p, 'utf8').replace(/^﻿/, ''); const plan = JSON.parse(text); allowPlanMedia(plan);
          const cs = caseOf(p), base = path.basename(p, path.extname(p));
          const r = { path: p, case: cs, base, text, labels: labelsOf(cs) };
          const px = proxyOf(cs, base); if (fs.existsSync(px)) { r.proxy = px; r.proxyStale = fs.statSync(px).mtimeMs < fs.statSync(p).mtimeMs; }
          const wv = waveOf(cs, base); if (fs.existsSync(wv)) r.wave = wv;
          allowed.add(cs);
          return json(res, r);
        }
        case '/api/save': {
          const p = path.resolve(q.path || ''); if (!isAllowed(p)) return send(res, 403, 'path not allowed');
          if (!/^[\w\-.]+$/.test(q.name || '')) return send(res, 400, 'bad name (letters, digits, - _ . only)');
          const t = await body(req); JSON.parse(t);
          const dst = path.join(caseOf(p), 'edit_plans', q.name + '.json');
          if (fs.existsSync(dst)) return send(res, 409, `exists: ${q.name}.json (pick a new version name)`);
          fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, t);
          return json(res, { path: dst });
        }
        case '/api/render': {
          const p = path.resolve(q.path || ''); if (!isAllowed(p)) return send(res, 403, 'path not allowed');
          const cs = caseOf(p), base = path.basename(p, path.extname(p)); const t = await body(req);
          let planFile = p;
          if (t) { JSON.parse(t); const ed = path.join(cs, '_render', 'kobo', 'editor'); fs.mkdirSync(ed, { recursive: true }); planFile = path.join(ed, base + '.json'); fs.writeFileSync(planFile, t); }
          let out; const args = [BIN, 'render', planFile, '--root', cs];
          if (q.mode === 'proxy') { out = proxyOf(cs, base); args.push('--proxy', '--out', out); }
          else {
            const on = q.out || base + '_kobo'; if (!/^[\w\-.]+$/.test(on)) return send(res, 400, 'bad output name');
            out = path.join(outDirOf(cs), on + '.mp4'); if (fs.existsSync(out)) return send(res, 409, `exists: ${on}.mp4 (pick a new name)`);
            args.push('--out', out);
          }
          const id = 'j' + (++jobN); const job = { log: '', done: false, ok: false, out, mode: q.mode, cs, base };
          const ch = spawn(process.execPath, args, { windowsHide: true });
          ch.stdout.on('data', d => { job.log += d.toString('utf8'); }); ch.stderr.on('data', d => { job.log += d.toString('utf8'); });
          ch.on('close', async (code) => {
            job.ok = code === 0 && /OUT /.test(job.log);
            if (job.ok && q.mode === 'proxy') {
              const mix = path.join(cs, '_render', 'kobo', 'work', base + '_proxy', 'mix.wav'), wv = waveOf(cs, base);
              try { if (fs.existsSync(mix)) await runFF(['-loglevel', 'error', '-y', '-i', mix, '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=8000x120:colors=0x7aa2c8:scale=sqrt', '-frames:v', '1', wv]); job.wave = wv; } catch { }
            }
            job.done = true;
          });
          jobs.set(id, job);
          return json(res, { job: id, out });
        }
        case '/api/styles': {
          const { loadStyles } = await import('../telop/index.js');
          const st = loadStyles();
          return json(res, Object.entries(st).map(([key, s]) => ({ key, kind: s.kind, font: s.font, note: s.note || '' })));
        }
        case '/api/stylepreview': {
          // a small sample of a style (cached), for the style picker
          const key = String(q.key || ''); if (!/^[\w\-]+$/.test(key)) return send(res, 400, 'bad key');
          const dir = path.join(os.tmpdir(), 'kobo-style-previews'); fs.mkdirSync(dir, { recursive: true });
          const p = path.join(dir, key + '.png');
          if (!fs.existsSync(p)) {
            const { renderTelops, loadStyles } = await import('../telop/index.js');
            const st = loadStyles()[key]; if (!st) return send(res, 404, 'no style');
            const sample = st.kind === 'box' ? '肩書き' : st.kind === 'band' ? 'テロップ' : 'テロップ';
            await renderTelops({ scale: 0.6, styles: { [key]: st }, items: [{ out: p, style: key, text: sample }] }, { force: true });
          }
          return sendFile(req, res, p);
        }
        case '/api/telop': {
          // render one telop (and its motion frames) for the opened plan's case: { plan, text, style, anim }
          const b = JSON.parse(await body(req) || '{}');
          const pp = path.resolve(String(b.plan || '')); if (!isAllowed(pp)) return send(res, 403, 'path not allowed');
          if (!b.text || !b.style) return send(res, 400, 'text and style are needed');
          const { renderTelops, renderAnim, loadStyles, lintTelop } = await import('../telop/index.js');
          const st = loadStyles()[b.style]; if (!st) return send(res, 400, 'no such style: ' + b.style);
          const dir = path.join(caseOf(pp), '_render', 'kobo', 'telops'); fs.mkdirSync(dir, { recursive: true });
          const h = crypto.createHash('md5').update(`${b.style}|${b.text}|${JSON.stringify(st)}`).digest('hex').slice(0, 12);
          const png = path.join(dir, `${b.style}_${h}.png`);
          const [r] = await renderTelops({ scale: 2, styles: { [b.style]: st }, items: [{ out: png, style: b.style, text: b.text }] });
          let frames = [];
          if (b.anim) frames = (await renderAnim(png, b.anim, [...String(b.text).replace(/\s/g, '')].length)).frames.map(f => ({ path: f.path, n: f.n, w: f.w, h: f.h }));
          return json(res, { png, w: r.w, h: r.h, frames, warnings: lintTelop(b.text) });
        }
        case '/api/job': {
          const j = jobs.get(q.id); if (!j) return send(res, 404, 'no such job');
          return json(res, { done: j.done, ok: j.ok, log: j.log, out: j.out, wave: j.wave });
        }
        case '/file': {
          if (!isAllowed(q.path)) return send(res, 403, 'path not allowed');
          return sendFile(req, res, q.path);
        }
        default: return send(res, 404, 'not found');
      }
    } catch (e) { try { send(res, 500, 'error: ' + e.message); } catch { } }
  });
  return new Promise((ok, ng) => { server.once('error', ng); server.listen(port, '127.0.0.1', () => ok({ server, url: `http://127.0.0.1:${server.address().port}/`, port: server.address().port })); });
}
