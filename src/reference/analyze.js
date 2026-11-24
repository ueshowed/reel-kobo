// Read a reference reel into numbers: shots, telops (exact frames, box, colours, how they come in), sound hits.
// The machine measures; the AI reads the sheets (text, typeface, mood) and decides how to reproduce.
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { runFF, mediaInfo, measureLoudness } from '../ffmpeg.js';
import { ocrImages } from './ocr.js';
import { useFont, setFont } from '../telop/fonts.js';
import { readLook } from './look.js';
import { findPersistent, insideRegion } from './overlay.js';
import { shotMotion } from './motion.js';
import { colourOfShots } from './color.js';
import { matchSfx } from './sfx.js';
import { matchBgm } from './music.js';

const LW = 180, LH = 320;   // low-res grey frames for cuts and exact telop timing
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
function grams(t) { const g = new Set(); const s = String(t).replace(/\s/g, ''); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); if (s.length === 1) g.add(s); return g; }
function textSim(a, b) { if (!a || !b) return 0; if (a.includes(b) || b.includes(a)) return 1; const A = grams(a), B = grams(b); let n = 0; for (const x of A) if (B.has(x)) n++; return n / Math.max(1, Math.min(A.size, B.size)); }
const iou = (a, b) => { const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h); const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0); return i / (a.w * a.h + b.w * b.h - i || 1); };
const inter = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const union = (bs) => { const x0 = Math.min(...bs.map(b => b.x)), y0 = Math.min(...bs.map(b => b.y)), x1 = Math.max(...bs.map(b => b.x + b.w)), y1 = Math.max(...bs.map(b => b.y + b.h)); return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; };
const hex = (c) => '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
// share of characters that real captions use (kana, kanji, digits, letters, a few marks); OCR noise on backgrounds is full of / , ′ 〃 etc.
const textLike = (t) => { const c = [...String(t)]; if (!c.length) return 0; return c.filter(ch => /[ぁ-ゖァ-ヺー一-鿿0-9A-Za-z０-９？！?!％%＆&・ー〜]/.test(ch)).length / c.length; };

export async function analyzeReference(video, opt = {}) {
  const log = (s) => opt.onProgress && opt.onProgress(s);
  const t0 = Date.now();
  video = path.resolve(video);
  const mi = mediaInfo(video); const fps = mi.fps || 30;
  const out = path.resolve(opt.outDir || path.join(path.dirname(video), '_kobo_ref', path.basename(video, path.extname(video))));
  const tmp = path.join(out, 'work'); fs.mkdirSync(tmp, { recursive: true });
  const step = opt.step || 4;

  // ---------------------------------------------------------------- frames (low res, grey)
  const rawCache = path.join(tmp, `gray_${LW}x${LH}.raw`);
  let raw;
  if (opt.reuse && fs.existsSync(rawCache) && fs.statSync(rawCache).mtimeMs > fs.statSync(video).mtimeMs) raw = fs.readFileSync(rawCache);
  else { raw = await runFF(['-loglevel', 'error', '-i', video, '-an', '-vf', `scale=${LW}:${LH},format=gray`, '-f', 'rawvideo', '-'], { stdout: 'buffer' }); fs.writeFileSync(rawCache, raw); }
  const FS = LW * LH, N = Math.floor(raw.length / FS);
  const frame = (i) => raw.subarray(i * FS, (i + 1) * FS);
  log(`frames: ${N} (${(N / fps).toFixed(2)} s, ${mi.w}x${mi.h}, ${fps} fps)`);

  // ---------------------------------------------------------------- shots
  const diff = new Float64Array(N);
  for (let i = 1; i < N; i++) { const a = frame(i), b = frame(i - 1); let s = 0; for (let k = 0; k < FS; k += 2) s += Math.abs(a[k] - b[k]); diff[i] = s / (FS / 2); }
  const cuts = [0];
  for (let i = 1; i < N; i++) {
    const loc = []; for (let j = Math.max(1, i - 15); j < Math.min(N, i + 16); j++) if (j !== i) loc.push(diff[j]);
    const m = median(loc);
    if (diff[i] > Math.max(14, 3.5 * m) && diff[i] >= diff[i - 1] * 1.8 && (i + 1 >= N || diff[i] >= diff[i + 1] * 1.8) && i - cuts[cuts.length - 1] >= 3) cuts.push(i);
  }
  const shots = cuts.map((c, i) => { const e = i + 1 < cuts.length ? cuts[i + 1] : N; return { i, f0: c, f1: e, sec: +((e - c) / fps).toFixed(3) }; });
  log(`shots: ${shots.length}, median ${median(shots.map(s => s.sec)).toFixed(2)} s`);

  // ---------------------------------------------------------------- OCR on samples (colour + "white / yellow letters only")
  const sampDir = path.join(tmp, 'ocr'); fs.mkdirSync(sampDir, { recursive: true });
  const ocrCache = path.join(tmp, `ocr_step${step}.json`);
  let samples = [], ocr = { ok: true };
  if (opt.reuse && fs.existsSync(ocrCache)) { samples = JSON.parse(fs.readFileSync(ocrCache, 'utf8')); for (const s of samples) s.lines = s.lines.filter(l => textLike(l.text) >= 0.75); log('OCR: reused ' + samples.length + ' samples'); }
  else {
  for (const f of fs.readdirSync(sampDir)) fs.rmSync(path.join(sampDir, f));
  const E = `255*(1-max(gt(min(min(r(X,Y),g(X,Y)),b(X,Y)),205),gt(r(X,Y),200)*gt(g(X,Y),170)*lt(b(X,Y),110)))`;
  await runFF(['-loglevel', 'error', '-y', '-i', video, '-an', '-filter_complex',
    `[0:v]select=not(mod(n\\,${step})),scale=720:1280,split[a][b];[b]format=rgb24,geq=r='${E}':g='${E}':b='${E}',format=gray[m]`,
    '-map', '[a]', '-fps_mode', 'passthrough', path.join(sampDir, 'c_%05d.png'), '-map', '[m]', '-fps_mode', 'passthrough', path.join(sampDir, 'm_%05d.png')]);
  const nS = fs.readdirSync(sampDir).filter(f => f.startsWith('c_')).length;
  const files = []; for (let k = 1; k <= nS; k++) { files.push(path.join(sampDir, `c_${String(k).padStart(5, '0')}.png`), path.join(sampDir, `m_${String(k).padStart(5, '0')}.png`)); }
  log(`OCR: ${nS} samples x 2 ...`);
  ocr = ocrImages(files);
  if (ocr.ok) {
    const byFile = new Map(ocr.results.map(r => [path.resolve(r.file), r.lines]));
    for (let k = 1; k <= nS; k++) {
      const L = [...(byFile.get(path.resolve(files[2 * k - 2])) || []), ...(byFile.get(path.resolve(files[2 * k - 1])) || [])]
        .filter(l => l.text && l.h > 0.01 && l.h < 0.13 && !(l.w / l.h < 0.6 && [...l.text].length > 2) && textLike(l.text) >= 0.75);
      const keep = [];
      for (const l of L.sort((a, b) => [...b.text].length - [...a.text].length)) if (!keep.some(o => iou(o, l) > 0.4)) keep.push(l);
      samples.push({ f: (k - 1) * step, lines: keep });
    }
    fs.writeFileSync(ocrCache, JSON.stringify(samples));
  }
  log(ocr.ok ? `OCR done (${((Date.now() - t0) / 1000).toFixed(0)} s)` : `OCR not available: ${ocr.error}`);
  }

  // ---------------------------------------------------------------- telop tracks -> blocks
  const tracks = []; const open = [];
  for (const s of samples) {
    for (const l of s.lines) {
      let best = null, bs = 0;
      for (const t of open) {
        if (s.f - t.last > 3 * step) continue;
        const b = t.box; const geo = Math.max(iou(b, l), (Math.abs((b.y + b.h / 2) - (l.y + l.h / 2)) < 0.5 * l.h && Math.abs(b.h / l.h - 1) < 0.35 && Math.abs((b.x + b.w / 2) - (l.x + l.w / 2)) < 0.15) ? 0.5 : 0);
        const sc = geo > 0.3 ? geo + textSim(t.text, l.text) : 0;
        if (sc > bs && textSim(t.text, l.text) >= 0.34) { bs = sc; best = t; }
      }
      if (best) { best.last = s.f; best.hits.push({ f: s.f, ...l }); if ([...l.text].length >= [...best.text].length) best.text = l.text; best.box = { x: median(best.hits.map(h => h.x)), y: median(best.hits.map(h => h.y)), w: median(best.hits.map(h => h.w)), h: median(best.hits.map(h => h.h)) }; }
      else { const t = { first: s.f, last: s.f, text: l.text, box: { x: l.x, y: l.y, w: l.w, h: l.h }, hits: [{ f: s.f, ...l }] }; tracks.push(t); open.push(t); }
    }
  }
  // a real telop is read in 2+ samples with (mostly) the same text
  const good = tracks.filter(t => t.hits.length >= 2 && t.hits.filter(h => textSim(h.text, t.text) >= 0.5).length >= Math.max(2, 0.5 * t.hits.length) && [...t.text].length >= 2);
  // tracks of one telop: same time and same place (the colour and the letters-only passes give slightly different boxes),
  // or the next line right under it
  const used = new Set(); const blocks = [];
  const timeOv = (t, u) => { const ov = Math.min(t.last, u.last) - Math.max(t.first, u.first) + step; return ov / (Math.min(t.last - t.first, u.last - u.first) + step); };
  for (const t of good.sort((a, b) => a.first - b.first || a.box.y - b.box.y)) {
    if (used.has(t)) continue; used.add(t); const parts = [t];
    let grew = true;
    while (grew) {
      grew = false;
      for (const u of good) {
        if (used.has(u) || timeOv(t, u) < 0.5) continue;
        const B = union(parts.map(p => p.box));
        const same = iou(B, u.box) > 0.2 || (u.box.y >= B.y - 0.3 * u.box.h && u.box.y + u.box.h <= B.y + B.h + 0.3 * u.box.h && u.box.x < B.x + B.w && u.box.x + u.box.w > B.x);
        const below = u.box.y - (B.y + B.h), above = B.y - (u.box.y + u.box.h);
        const near = (Math.min(Math.abs(below), Math.abs(above)) < 1.0 * Math.max(u.box.h, ...parts.map(p => p.box.h))) && Math.abs((u.box.x + u.box.w / 2) - (B.x + B.w / 2)) < 0.2;
        if (same || near) { parts.push(u); used.add(u); grew = true; }
      }
    }
    // lines: one per row (the longest reading of overlapping tracks), top to bottom
    const rows = [];
    for (const p of [...parts].sort((a, b) => a.box.y - b.box.y)) { const r = rows.find(r => Math.abs((r.box.y + r.box.h / 2) - (p.box.y + p.box.h / 2)) < 0.5 * Math.max(r.box.h, p.box.h)); if (!r) rows.push(p); else if (p.hits.length > r.hits.length || ([...p.text].length > [...r.text].length && p.hits.length >= r.hits.length)) rows[rows.indexOf(r)] = p; }
    blocks.push({ parts: rows, first: Math.min(...parts.map(p => p.first)), last: Math.max(...parts.map(p => p.last)), box: union(parts.map(p => p.box)), text: rows.map(p => p.text).join('\n') });
  }

  // ---------------------------------------------------------------- exact frames + how it comes in
  const rect = (b) => { const m = 0.01; const x0 = Math.max(0, Math.floor((b.x - m) * LW)), y0 = Math.max(0, Math.floor((b.y - m) * LH)), x1 = Math.min(LW, Math.ceil((b.x + b.w + m) * LW)), y1 = Math.min(LH, Math.ceil((b.y + b.h + m) * LH)); return { x0, y0, x1, y1 }; };
  const dist = (r, i, j) => { const a = frame(i), b = frame(j); let s = 0, n = 0; for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) { s += Math.abs(a[y * LW + x] - b[y * LW + x]); n++; } return s / (n || 1); };
  const telops = [];
  blocks.forEach((b, id) => {
    const r = rect(b.box);
    // letter pixels: the same in every sample where the telop was read, and different from a frame well before and
    // a frame well after it. Presence of a frame = share of letter pixels that look like the telop. A moving
    // background or a missed OCR sample does not move this.
    const hitF = [...new Set(b.parts.flatMap(p => p.hits.map(h => h.f)))].sort((x, y) => x - y);
    const picks = hitF.length > 2 ? hitF.slice(1) : hitF;   // the first read may still be moving in
    const sel = []; for (let i = 0; i < Math.min(5, picks.length); i++) sel.push(picks[Math.round(i * (picks.length - 1) / Math.max(1, Math.min(5, picks.length) - 1))]);
    const A = b.first - 3 * step >= 0 ? frame(b.first - 3 * step) : null, Z = b.last + 3 * step < N ? frame(b.last + 3 * step) : null;
    const ref = frame(sel[sel.length >> 1]);
    const mask = [];
    for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) {
      const i = y * LW + x; let mn = 255, mx = 0;
      for (const f of sel) { const v = frame(f)[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      if (mx - mn >= 12) continue;
      if (A && Math.abs(A[i] - ref[i]) <= 20) continue;
      if (Z && Math.abs(Z[i] - ref[i]) <= 20) continue;
      mask.push(i);
    }
    const presence = (f) => { const F = frame(f); let n = 0; for (const i of mask) if (Math.abs(F[i] - ref[i]) < 16) n++; return n / mask.length; };
    let appear = b.first, settle = b.first, gone = Math.min(N, b.last + Math.ceil(step / 2)); const sure = mask.length >= 30;
    if (sure) {
      appear = b.first; for (let f = Math.max(0, b.first - 3 * step); f <= b.first; f++) if (presence(f) >= 0.3) { appear = f; break; }
      settle = appear; for (let f = appear; f <= Math.min(N - 1, b.first + 30); f++) if (presence(f) >= 0.85) { settle = f; break; }
      gone = N; for (let f = b.last; f < Math.min(N, b.last + 3 * step + 1); f++) if (presence(f) < 0.5) { gone = f; break; }
      if (gone === N && b.last + 3 * step + 1 < N) gone = b.last + 3 * step + 1;
    }
    const sureEnd = sure;
    // how it comes in: change mask against the frame before, per frame up to settle
    const curve = [];
    if (appear > 0 && settle - appear >= 1) {
      const bb = (f) => { const a = frame(f), z = frame(appear - 1); let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, n = 0, s = 0; for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) { const d = Math.abs(a[y * LW + x] - z[y * LW + x]); if (d > 30) { n++; s += d; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } } return n ? { x0, y0, x1, y1, n, c: s / n } : null; };
      const S = bb(settle);
      if (S) for (let f = appear; f <= settle; f++) { const q = bb(f); if (!q) { curve.push({ f: f - appear, scale: 0, dx: 0, dy: 0, cover: 0, contrast: 0 }); continue; } curve.push({ f: f - appear, scale: +(((q.x1 - q.x0) / (S.x1 - S.x0 || 1) + (q.y1 - q.y0) / (S.y1 - S.y0 || 1)) / 2).toFixed(3), dx: +((((q.x0 + q.x1) - (S.x0 + S.x1)) / 2) / (S.x1 - S.x0 || 1)).toFixed(3), dy: +((((q.y0 + q.y1) - (S.y0 + S.y1)) / 2) / (S.y1 - S.y0 || 1)).toFixed(3), cover: +(q.n / S.n).toFixed(3), contrast: +(q.c / S.c).toFixed(3), left: +((q.x0 - S.x0) / (S.x1 - S.x0 || 1)).toFixed(3), right: +((q.x1 - S.x0) / (S.x1 - S.x0 || 1)).toFixed(3) }); }
    }
    telops.push({ id, f0: appear, settle, f1: gone, sure: sure && sureEnd, text: b.text, box: Object.fromEntries(Object.entries(b.box).map(([k, v]) => [k, +v.toFixed(4)])), lines: b.parts.map(p => ({ text: p.text, ...Object.fromEntries(Object.entries(p.box).map(([k, v]) => [k, +v.toFixed(4)])) })), anim: { guess: guessAnim(curve, settle - appear), frames: settle - appear, curve } });
  });
  // ---------------------------------------------------------------- one telop read twice (two OCR passes, two tracks)
  for (const t of telops) for (const u of telops) {
    if (t === u || t.dup || u.dup) continue;
    const ov = Math.min(t.f1, u.f1) - Math.max(t.f0, u.f0);
    if ((iou(t.box, u.box) > 0.45 || inter(t.box, u.box) > 0.6 * Math.min(t.box.w * t.box.h, u.box.w * u.box.h)) && ov > 0.6 * Math.min(t.f1 - t.f0, u.f1 - u.f0)) {
      const keep = [...t.text].length >= [...u.text].length ? t : u, drop = keep === t ? u : t;
      keep.box = union([keep.box, drop.box]); keep.f0 = Math.min(keep.f0, drop.f0); keep.f1 = Math.max(keep.f1, drop.f1); drop.dup = true;
    }
  }
  // ---------------------------------------------------------------- persistent overlays (a running title, a logo)
  // only cuts that change most of the picture count (a jump cut in the same framing keeps the wall behind the speaker)
  const big = cuts.filter(c => { if (c === 0) return false; const a = frame(c), b = frame(c - 1); let n = 0; for (let k = 0; k < FS; k += 3) if (Math.abs(a[k] - b[k]) > 20) n++; return n / (FS / 3) >= 0.5; });
  // a title or logo is small and stays a while; a big area that keeps its values is a still background
  const regions = findPersistent(frame, N, LW, LH, big, fps).filter(r => !r.flat && r.box.w * r.box.h <= 0.22 && (r.cuts_crossed >= 3 || r.seconds >= 8));
  const overlays = [];
  for (const r of regions) {
    const parts = telops.filter(t => !t.dup && !t.absorbed && insideRegion(t, r, fps));
    for (const p of parts) p.absorbed = true;
    // the reading most like the others (OCR misreads each piece differently)
    const best = parts.length ? [...parts].sort((p, q) => parts.reduce((s, o) => s + textSim(q.text, o.text), 0) - parts.reduce((s, o) => s + textSim(p.text, o.text), 0) || [...q.text].length - [...p.text].length)[0] : null;
    const sp = r.spans.reduce((x, y) => (y[1] - y[0] > x[1] - x[0] ? y : x));
    overlays.push({
      id: 'o' + overlays.length, kind: 'overlay', f0: r.spans[0][0], settle: sp[0], f1: r.spans[r.spans.length - 1][1], spans: r.spans, seconds: r.seconds, cuts_crossed: r.cuts_crossed,
      text: best ? best.text : '', box: Object.fromEntries(Object.entries(parts.length ? union([r.box, ...parts.map(p => p.box)]) : r.box).map(([k, v]) => [k, +v.toFixed(4)])),
      lines: best ? best.lines : [], sure: true,
      events: parts.map(p => ({ f0: p.f0, f1: p.f1, anim: p.anim.guess, text: p.text })), anim: { guess: 'cut', frames: 0, curve: [] }, _mid: Math.round((sp[0] + sp[1]) / 2)
    });
  }
  // a picture with a lot of small text (a syllabus, a screenshot): three or more readings that come and go on the same frames
  {
    // small text only (a document is set smaller than captions; an opening title + name boxes come in together too)
    const left = telops.filter(t => !t.dup && !t.absorbed && median(t.lines.map(l => l.h)) < 0.026);
    for (const t of left) {
      if (t.inserted) continue;
      const grp = left.filter(u => !u.inserted && Math.abs(u.f0 - t.f0) <= 2 && Math.abs(u.f1 - t.f1) <= 2);
      if (grp.length < 3) continue;
      for (const u of grp) u.inserted = true;
      const B = union(grp.map(u => u.box));
      overlays.push({ id: 'i' + overlays.filter(o => o.kind === 'insert').length, kind: 'insert', f0: Math.min(...grp.map(u => u.f0)), settle: t.settle, f1: Math.max(...grp.map(u => u.f1)), spans: [[t.f0, t.f1]], seconds: +((t.f1 - t.f0) / fps).toFixed(2),
        text: grp.sort((p, q) => p.box.y - q.box.y).map(u => u.text).join('\n'), box: Object.fromEntries(Object.entries(B).map(([k, v]) => [k, +v.toFixed(4)])), lines: [], sure: true, events: [], anim: grp[0].anim, _mid: Math.round((t.settle + t.f1) / 2) });
    }
  }
  const kept = telops.filter(t => !t.dup && !t.absorbed && !t.inserted); telops.length = 0; telops.push(...kept); telops.forEach((t, i) => { t.id = i; });
  log(`telops: ${telops.length}, overlays: ${overlays.length}`);

  // ---------------------------------------------------------------- pictures without text (an illustration shown with a telop)
  // While a telop is on, a pasted picture keeps its pixels while a hand-held picture under it moves: low change over the
  // telop's frames where the rest of the frame changes. (A still camera does not move, so nothing is found there.)
  for (const t of telops) {
    const a = t.f0 + 2, b = t.f1 - 2; if (b - a < 8) continue;
    const S = new Float32Array(FS), S2 = new Float32Array(FS); let n = 0;
    for (let f = a; f <= b; f += 2) { const F = frame(f); for (let i = 0; i < FS; i++) { S[i] += F[i]; S2[i] += F[i] * F[i]; } n++; }
    const sd = new Float32Array(FS); for (let i = 0; i < FS; i++) sd[i] = Math.sqrt(Math.max(0, S2[i] / n - (S[i] / n) ** 2));
    const moving = median(Array.from(sd.filter((_, i) => i % 7 === 0)));
    if (moving < 6) continue;
    const textBoxes = [...telops, ...overlays].filter(u => (u.spans ? u.spans.some(([x, y]) => x < b && y > a) : u.f0 < b && u.f1 > a)).map(u => u.box);
    const still = new Uint8Array(FS);
    for (let i = 0; i < FS; i++) { if (sd[i] >= 3.5) continue; const x = (i % LW) / LW, y = ((i / LW) | 0) / LH; if (textBoxes.some(bx => x >= bx.x - 0.02 && x <= bx.x + bx.w + 0.02 && y >= bx.y - 0.01 && y <= bx.y + bx.h + 0.01)) continue; still[i] = 1; }
    const seen = new Uint8Array(FS); const pics = [];
    for (let s0 = 0; s0 < FS; s0++) {
      if (!still[s0] || seen[s0]) continue;
      const st = [s0]; seen[s0] = 1; const px = []; let x0 = LW, y0 = LH, x1 = 0, y1 = 0;
      while (st.length) { const i = st.pop(); px.push(i); const x = i % LW, y = (i / LW) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= LW || Y >= LH) continue; const j = Y * LW + X; if (still[j] && !seen[j]) { seen[j] = 1; st.push(j); } } }
      if (px.length < 200) continue;
      const F = frame(Math.round((a + b) / 2)); let m = 0; for (const i of px) m += F[i]; m /= px.length; let v = 0; for (const i of px) v += (F[i] - m) ** 2;
      if (Math.sqrt(v / px.length) < 18) continue;   // flat: a wall or the sky that did not move
      const bw = (x1 - x0 + 1) / LW, bh = (y1 - y0 + 1) / LH; if (bw * bh > 0.3 || px.length / ((x1 - x0 + 1) * (y1 - y0 + 1)) < 0.35) continue;
      pics.push({ x: +(x0 / LW).toFixed(4), y: +(y0 / LH).toFixed(4), w: +bw.toFixed(4), h: +bh.toFixed(4), px: px.length });
    }
    if (pics.length) t.pictures = pics.sort((p, q) => q.px - p.px).slice(0, 2);
  }
  log('pictures with telops: ' + telops.filter(t => t.pictures).length);


  // ---------------------------------------------------------------- full-res crops + look (colours, edge, box, shadow, typeface)
  // three frames while it is on (letters stay, a hand-held background moves) + the frame before and after it
  const onFrames = (t) => {
    if (t.kind) { const sp = t.spans.find(s => t._mid >= s[0] && t._mid < s[1]) || t.spans[0]; return [...new Set([Math.min(sp[1] - 1, sp[0] + 2), t._mid, Math.max(sp[0], sp[1] - 3)])].filter(f => f >= 0 && f < N); }
    const a = Math.min(t.f1 - 1, t.settle + 1), b = t.f1 - 2; return [...new Set([a, Math.round((a + b) / 2), Math.max(a, b)])].filter(f => f >= 0 && f < N);
  };
  const midOf = (t) => t.kind ? t._mid : Math.min(N - 1, Math.max(t.settle, Math.round((t.settle + t.f1) / 2) - 1));
  const all = [...telops, ...overlays];
  const need = new Set(); for (const t of all) { for (const f of onFrames(t)) need.add(f); need.add(midOf(t)); if (!t.kind) { if (t.f0 > 0) need.add(t.f0 - 1); if (t.f1 < N) need.add(t.f1); } }
  const list = [...need].sort((a, b) => a - b);
  const fullDir = path.join(tmp, 'full'); fs.mkdirSync(fullDir, { recursive: true });
  for (const f of fs.readdirSync(fullDir)) fs.rmSync(path.join(fullDir, f));
  if (list.length) {
    const sel = path.join(tmp, 'select.txt'); fs.writeFileSync(sel, `select=${list.map(f => `eq(n\\,${f})`).join('+')}`);
    await runFF(['-loglevel', 'error', '-y', '-i', video, '-an', '-filter_script:v', sel, '-fps_mode', 'passthrough', path.join(fullDir, 'f_%05d.png')]);
  }
  const fullOf = new Map(list.map((f, i) => [f, path.join(fullDir, `f_${String(i + 1).padStart(5, '0')}.png`)]));
  const cropDir = path.join(out, 'telops'); fs.mkdirSync(cropDir, { recursive: true });
  for (const f of fs.readdirSync(cropDir)) fs.rmSync(path.join(cropDir, f));
  const isCut = (f) => cuts.some(cf => Math.abs(cf - f) <= 1);
  for (const t of all) {
    const mid = midOf(t);
    const im = await loadImage(fs.readFileSync(fullOf.get(mid)));
    // wide to the sides: OCR often drops a misread first / last letter, and its box with it
    const lh = median(t.lines.map(l => l.h)) || Math.min(t.box.h, 0.06);
    const m = 0.03, mx = Math.max(0.03, 2.5 * lh * im.height / im.width);
    const x = Math.max(0, Math.floor((t.box.x - mx) * im.width)), y = Math.max(0, Math.floor((t.box.y - m) * im.height));
    const w = Math.min(im.width - x, Math.ceil((t.box.w + 2 * mx) * im.width)), h = Math.min(im.height - y, Math.ceil((t.box.h + 2 * m) * im.height));
    const cropOf = (img) => { const oc = createCanvas(w, h); oc.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h); return oc; };
    const c = cropOf(im); t.crop_rect = { x: +(x / im.width).toFixed(4), y: +(y / im.height).toFixed(4), w: +(w / im.width).toFixed(4), h: +(h / im.height).toFixed(4) };
    t.crop = path.join(cropDir, `${t.kind ? '' : 't'}${String(t.id).padStart(2, '0')}.png`); fs.writeFileSync(t.crop, await c.encode('png'));
    const ons = []; for (const f of onFrames(t)) if (f !== mid) ons.push(cropOf(await loadImage(fs.readFileSync(fullOf.get(f)))));
    // the picture without the telop: the frame before it (not across a cut), else the frame after it
    let pc = null;
    if (!t.kind) {
      if (t.f0 > 0 && !isCut(t.f0) && fullOf.has(t.f0 - 1)) pc = cropOf(await loadImage(fs.readFileSync(fullOf.get(t.f0 - 1))));
      else if (t.f1 < N && !isCut(t.f1) && fullOf.has(t.f1)) pc = cropOf(await loadImage(fs.readFileSync(fullOf.get(t.f1))));
    }
    const lines = (t.lines.length ? t.lines : [t.box]).map(l => ({ x0: Math.round(l.x * im.width) - x, y0: Math.round(l.y * im.height) - y, x1: Math.round((l.x + l.w) * im.width) - x, y1: Math.round((l.y + l.h) * im.height) - y }));
    t.colors = t.kind === 'insert' ? null : ons.length || pc ? readLook(c, ons, pc, lines, lh * im.height, im.width / 1080) : null;
    if (t.colors && t.colors.ink_px) {   // ink box in frame fractions (more exact than the OCR box, which follows misread letters)
      const k = t.colors.ink_px; delete t.colors.ink_px;
      t.ink = { x: +((x + k.x0) / im.width).toFixed(4), y: +((y + k.y0) / im.height).toFixed(4), w: +((k.x1 - k.x0) / im.width).toFixed(4), h: +((k.y1 - k.y0) / im.height).toFixed(4) };
      if (t.colors.boxes) for (const bx of t.colors.boxes) Object.assign(bx, { x: +((x + bx.x0) / im.width).toFixed(4), y: +((y + bx.y0) / im.height).toFixed(4), w: +((bx.x1 - bx.x0) / im.width).toFixed(4), h: +((bx.y1 - bx.y0) / im.height).toFixed(4) }) && ['x0', 'y0', 'x1', 'y1'].forEach(k2 => delete bx[k2]);
    }
    const B = t.ink || t.box;
    t.px1080 = { line_h: +(lh * im.height * 1080 / im.width).toFixed(1), ink_w: +(B.w * 1080).toFixed(1), y_center: +((B.y + B.h / 2)).toFixed(4), x_center: +((B.x + B.w / 2)).toFixed(4) };
    if (t.pictures) for (const [k, pc] of t.pictures.entries()) { const px0 = Math.max(0, Math.floor((pc.x - 0.005) * im.width)), py0 = Math.max(0, Math.floor((pc.y - 0.003) * im.height)); const pw = Math.min(im.width - px0, Math.ceil((pc.w + 0.01) * im.width)), ph = Math.min(im.height - py0, Math.ceil((pc.h + 0.006) * im.height)); const pcv = createCanvas(pw, ph); pcv.getContext('2d').drawImage(im, px0, py0, pw, ph, 0, 0, pw, ph); pc.crop = path.join(cropDir, `t${String(t.id).padStart(2, '0')}_p${k}.png`); fs.writeFileSync(pc.crop, await pcv.encode('png')); Object.assign(pc, { x: +(px0 / im.width).toFixed(4), y: +(py0 / im.height).toFixed(4), w: +(pw / im.width).toFixed(4), h: +(ph / im.height).toFixed(4) }); }
    delete t._mid;
  }

  // ---------------------------------------------------------------- sound hits
  const pcm = mi.ch ? await runFF(['-loglevel', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { stdout: 'buffer' }) : Buffer.alloc(0);
  const hop = 160, env = [];
  for (let i = 0; i + hop <= pcm.length / 2; i += hop) { let s = 0; for (let k = 0; k < hop; k++) { const v = pcm.readInt16LE((i + k) * 2) / 32768; s += v * v; } env.push(Math.sqrt(s / hop)); }
  const hits = [];
  for (let i = 6; i < env.length - 3; i++) {
    const prev = (env[i - 6] + env[i - 5] + env[i - 4] + env[i - 3] + env[i - 2]) / 5;
    if (env[i] > 0.03 && env[i] > 2.4 * prev && env[i] >= Math.max(env[i + 1], env[i + 2], env[i - 1])) { const sec = i * 0.01; if (!hits.length || sec - hits[hits.length - 1] > 0.15) hits.push(+sec.toFixed(2)); }
  }
  const loud = mi.ch ? await measureLoudness(video).catch(() => null) : null;
  for (const t of telops) { const s = t.f0 / fps; const h = hits.find(x => Math.abs(x - s) <= 3 / fps + 0.03); if (h != null) t.sfx_at = h; }

  // ---------------------------------------------------------------- zoom, colour, which sound effects, which BGM
  const boxesAt = (f) => [...telops, ...overlays].filter(t => (t.spans ? t.spans.some(([a, b]) => f >= a && f < b) : f >= t.f0 && f < t.f1)).map(t => t.box);
  const skipAt = (a, b) => { const m = new Uint8Array(FS); for (const bx of [...boxesAt(a), ...boxesAt(b)]) { const x0 = Math.max(0, Math.floor((bx.x - 0.02) * LW)), x1 = Math.min(LW, Math.ceil((bx.x + bx.w + 0.02) * LW)), y0 = Math.max(0, Math.floor((bx.y - 0.01) * LH)), y1 = Math.min(LH, Math.ceil((bx.y + bx.h + 0.01) * LH)); for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * LW + x] = 1; } return m; };
  const motion = shotMotion(frame, shots, LW, LH, fps, skipAt);
  for (const m of motion) Object.assign(shots[m.i], m.zoom ? { zoom: m.zoom } : {}, m.from_prev ? { from_prev: m.from_prev } : {});
  log('zoom: ' + shots.filter(s => s.zoom && s.zoom.scale !== 1).length + ' shots move, ' + shots.filter(s => s.from_prev).length + ' jump cuts of the same picture');
  const colour = await colourOfShots(video, shots, boxesAt, fps);
  for (const c of colour.shots) { const { i, ...rest } = c; shots[i].colour = rest; }
  let sfx = null;
  if (opt.sfx !== false && mi.ch) {
    const m = await matchSfx(video, { dirs: opt.sfxDirs, onProgress: log });
    sfx = { candidates: m.candidates, note: m.note, hits: m.hits.filter(h => h.sure || (h.z >= 15 && h.ncc >= 0.15 && !h.ambiguous)).map(({ file, others, ...h }) => ({ ...h, file, others: others.slice(0, 3) })) };
    for (const t of telops) { const s = t.f0 / fps; const h = sfx.hits.filter(x => x.sure && x.t >= s - 0.2 && x.t <= s + 0.12).sort((a, b) => Math.abs(a.t - s) - Math.abs(b.t - s))[0]; if (h) t.sfx = { name: h.name, t: h.t, gain_db: h.gain_db }; }
    log(`sfx: ${sfx.hits.filter(h => h.sure).length} sure, ${sfx.hits.filter(h => !h.sure).length} maybe (${m.candidates} candidates)`);
  }
  const bgm = opt.bgm && mi.ch ? await matchBgm(video, opt.bgm, { onProgress: log }) : null;


  // ---------------------------------------------------------------- sheets + json
  const result = {
    source: video, width: mi.w, height: mi.h, fps, frames: N, seconds: +(N / fps).toFixed(3),
    shots, tempo: { shots: shots.length, median_shot_s: +median(shots.map(s => s.sec)).toFixed(3), cuts_per_10s: +(shots.length / (N / fps) * 10).toFixed(2) },
    telops, overlays, sound: { lufs: loud ? loud.lufs : null, hits, hits_with_telop: telops.filter(t => t.sfx_at != null).length }, sfx, bgm, colour: colour.overall,
    ocr: ocr.ok ? 'os' : 'none', step, elapsed_s: Math.round((Date.now() - t0) / 1000)
  };
  result.sheets = await makeSheets(video, out, result, fps);
  fs.writeFileSync(path.join(out, 'reference.json'), JSON.stringify(result, null, 1));
  fs.writeFileSync(path.join(out, 'summary.md'), summaryOf(result));
  log(`done (${result.elapsed_s} s): ${path.join(out, 'reference.json')}`);
  return { out, json: path.join(out, 'reference.json'), result };
}

function guessAnim(c, n) {
  if (n <= 1 || !c.length) return 'cut';   // on in one frame
  const first = c.find(x => x.cover > 0.05) || c[0];
  if (first.scale > 1.25 && c.some(x => x.scale > 1.5)) return 'stamp';
  if (first.scale > 1.08) return 'pop';
  if (first.scale > 0 && first.scale < 0.8) return 'zoom-in (choko)';
  if (Math.abs(first.dy) > 0.5) return first.dy < 0 ? 'drop from above (slam)' : 'rise from below';
  if (Math.abs(first.dx) > 0.3) return first.dx < 0 ? 'slide from the left' : 'slide from the right';
  if (first.left < 0.1 && first.right < 0.8) return 'wipe / type (left to right)';
  if (first.cover > 0.6 && first.contrast < 0.7) return 'fade';
  return `${n} frames (look at the curve)`;
}

async function makeSheets(video, out, r, fps) {
  const f = useFont('gothic');
  // shots: first frame of every shot
  const sDir = path.join(out, 'work', 'shots'); fs.mkdirSync(sDir, { recursive: true }); for (const x of fs.readdirSync(sDir)) fs.rmSync(path.join(sDir, x));
  const sel = path.join(out, 'work', 'shots.txt'); fs.writeFileSync(sel, `select=${r.shots.map(s => `eq(n\\,${Math.min(r.frames - 1, s.f0 + 1)})`).join('+')},scale=180:320`);
  await runFF(['-loglevel', 'error', '-y', '-i', video, '-an', '-filter_script:v', sel, '-fps_mode', 'passthrough', path.join(sDir, 's_%04d.png')]);
  const cols = 8, cw = 180, ch = 320 + 26; const rows = Math.ceil(r.shots.length / cols);
  const sc = createCanvas(cols * cw, rows * ch); const g = sc.getContext('2d'); g.fillStyle = '#222'; g.fillRect(0, 0, sc.width, sc.height);
  for (let i = 0; i < r.shots.length; i++) {
    const p = path.join(sDir, `s_${String(i + 1).padStart(4, '0')}.png`); if (!fs.existsSync(p)) continue;
    const im = await loadImage(fs.readFileSync(p)); const x = (i % cols) * cw, y = Math.floor(i / cols) * ch;
    g.drawImage(im, x, y + 26, 178, 318); g.fillStyle = '#fff'; setFont(g, f, 15); g.fillText(`#${i} ${(r.shots[i].f0 / fps).toFixed(2)}s ${r.shots[i].sec}s`, x + 4, y + 19);
  }
  const shotsPng = path.join(out, 'shots.png'); fs.writeFileSync(shotsPng, await sc.encode('png'));
  // telops: each crop with its numbers
  const items = []; for (const t of [...(r.overlays || []), ...r.telops]) items.push({ t, im: await loadImage(fs.readFileSync(t.crop)) });
  const W = 1100; let H = 10; const sc2 = 0.5;
  for (const it of items) H += Math.max(60, it.im.height * Math.min(sc2, 700 / it.im.width)) + 44;
  const tc = createCanvas(W, Math.ceil(H)); const tg = tc.getContext('2d'); tg.fillStyle = '#6f7378'; tg.fillRect(0, 0, W, tc.height);
  let y = 10;
  for (const { t, im } of items) {
    const s = Math.min(sc2, 700 / im.width);
    tg.fillStyle = '#000'; setFont(tg, f, 17);
    tg.fillText(t.kind ? `#${t.id} ${t.kind === 'insert' ? '文字の多い画像' : '居続ける重ね物'}  ${t.spans.map(([a, b]) => (a / fps).toFixed(2) + '-' + (b / fps).toFixed(2)).join(', ')}s  y=${t.px1080.y_center}  入り直し ${t.events.length} 回` : `#${t.id}  ${(t.f0 / fps).toFixed(2)}-${(t.f1 / fps).toFixed(2)}s (f${t.f0}-${t.f1})  y=${t.px1080.y_center}  ${t.anim.guess}${t.sfx_at != null ? '  音あり' : ''}${t.sure ? '' : '  ?'}`, 8, y + 18);
    setFont(tg, f, 15); tg.fillText(`OCR: ${t.text.replace(/\n/g, ' / ')}  ${lookLine(t.colors)}`, 8, y + 38);
    tg.drawImage(im, 8, y + 44, im.width * s, im.height * s);
    y += Math.max(60, im.height * s) + 44;
  }
  const telopsPng = path.join(out, 'telops.png'); fs.writeFileSync(telopsPng, await tc.encode('png'));
  return { shots: shotsPng, telops: telopsPng };
}

function lookLine(c) {
  if (!c) return '';
  const parts = [`塗り ${c.fill_top}${c.fill_bottom !== c.fill_top ? '→' + c.fill_bottom : ''}`];
  if (c.edge) parts.push(c.edge_kind === 'shadow' ? `影（片側） ${c.edge} (${c.edge_detail.dx_em}, ${c.edge_detail.dy_em})` : `${c.edge_kind === 'glow' ? '光彩' : 'フチ'} ${c.edge} ${c.edge_kind === 'glow' ? c.edge_detail.reach_em + 'em' : c.edge_em}`);
  if (c.boxes && c.boxes.length) parts.push('箱 ' + c.boxes.map(b => b.color).join(' '));
  if (c.shadow && c.shadow.bands && c.shadow.bands[1] && c.shadow.bands[1].darker > 15) parts.push(`影 ${c.shadow.bands[1].darker} (${c.shadow.dx_em ?? 0}, ${c.shadow.dy_em ?? 0})`);
  if (c.font) parts.push('書体 ' + c.font.guess);
  return parts.join('  ');
}

function summaryOf(r) {
  const L = [];
  L.push(`# 参考の読み取り: ${path.basename(r.source)}`, '');
  L.push(`- ${r.width}x${r.height}、${r.fps} fps、${r.seconds} 秒（${r.frames} フレーム）`);
  L.push(`- カット ${r.tempo.shots} 個、中央値 ${r.tempo.median_shot_s} 秒、10 秒あたり ${r.tempo.cuts_per_10s} カット`);
  L.push(`- テロップ ${r.telops.length} 個（うち出だしに音があるもの ${r.sound.hits_with_telop}）、音量 ${r.sound.lufs} LUFS、音の立ち上がり ${r.sound.hits.length} か所`);
  L.push(`- 文字の読み取り: ${r.ocr === 'os' ? 'OS の OCR' : 'なし（シートを見て読む）'}`, '');
  if (r.bgm) L.push('## BGM', '', r.bgm.file ? `- ${path.basename(r.bgm.file)}（一致 z ${r.bgm.z}）: 動画の ${r.bgm.enters_at} 秒から、曲の ${r.bgm.song_start >= 0 ? r.bgm.song_start : 0} 秒の所を流す。推定 ${r.bgm.est_lufs} LUFS（曲のまま ${r.bgm.song_lufs}、${r.bgm.gain_db} dB）` : `- 候補の曲と合わない（${(r.bgm.tried || []).join('、')}）`, ...(r.bgm.heard || []).map(h => `  - ${h.from}〜${h.to} 秒: 曲の ${h.song_at} 秒から（相関 ${h.ncc}）`), '');
  if (r.sfx) {
    L.push('## 効果音（効果音ラボと照合）', '', r.sfx.note ? '- ' + r.sfx.note : `- 候補 ${r.sfx.candidates} 個。確実 = z 20 以上かつ相関 0.2 以上`, '');
    if (r.sfx.hits.length) { L.push('| 秒 | 音 | z | 相関 | 元の音から | 確実 | ほかの候補 |', '|---|---|---|---|---|---|---|'); for (const h of r.sfx.hits) L.push(`| ${h.t.toFixed(2)} | ${h.name} | ${h.z} | ${h.ncc} | ${h.gain_db} dB | ${h.sure ? '○' : ''} | ${h.others.join(' ')} |`); L.push(''); }
  }
  if (r.colour) L.push('## 色（テロップを除いた全体）', '', `- 明るさの分位（2・10・25・50・75・90・98%）: ${r.colour.y.join(' / ')}`, `- R ${r.colour.r.join(' / ')}`, `- G ${r.colour.g.join(' / ')}`, `- B ${r.colour.b.join(' / ')}`, `- 彩度の平均 ${r.colour.sat}、周辺の明るさ / 中央 ${r.colour.vignette}（1 より小さいほど周辺減光）`, `- 暗部・中間・明部の平均色: ${r.colour.tint.map(t => t ? '#' + t.map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase() : '-').join(' / ')}`, '');
  L.push('## カット表', '', '| # | 秒 | 長さ | カット内のズーム | 前のカットと同じ画（大きさ） | 明るさの中央 |', '|---|---|---|---|---|---|');
  for (const s of r.shots) L.push(`| ${s.i} | ${(s.f0 / r.fps).toFixed(2)} | ${s.sec} | ${s.zoom && s.zoom.scale !== 1 ? `×${s.zoom.scale}（1 秒あたり ${s.zoom.per_s}）` : s.zoom ? '止まっている' : '-'} | ${s.from_prev ? '×' + s.from_prev.scale : ''} | ${s.colour && s.colour.y ? s.colour.y[3] : '-'} |`);
  L.push('');
  if (r.overlays && r.overlays.length) {
    L.push('## 重ね物（o = カットをまたいで居続けるタイトル・ロゴ、i = 文字の多い画像）', '', '| # | 出ている秒 | 縦の中心 | 文字の高さ | 見た目 | 文字（OCR） |', '|---|---|---|---|---|---|');
    for (const o of r.overlays) L.push(`| ${o.id} | ${o.spans.map(([a, b]) => (a / r.fps).toFixed(2) + '〜' + (b / r.fps).toFixed(2)).join('、')} | ${o.px1080.y_center} | ${o.px1080.line_h} | ${lookLine(o.colors)} | ${o.text.replace(/\n/g, ' / ')} |`);
    L.push('');
  }
  L.push('## テロップ', '', '| # | 出る〜消える（秒） | 縦の中心 | 文字の高さ(1080幅 px) | 入り方 | 見た目 | 文字（OCR） |', '|---|---|---|---|---|---|---|');
  for (const t of r.telops) L.push(`| ${t.id} | ${(t.f0 / r.fps).toFixed(2)}〜${(t.f1 / r.fps).toFixed(2)}${t.sure ? '' : ' ?'} | ${t.px1080.y_center} | ${t.px1080.line_h} | ${t.anim.guess}${t.sfx_at != null ? '＋音' : ''} | ${lookLine(t.colors)}${t.pictures ? '  挿絵 ' + t.pictures.length : ''} | ${t.text.replace(/\n/g, ' / ')} |`);
  L.push('', '次に: telops.png を見て、各テロップの書体（ゴシック / 明朝 / 丸ゴシック / 手書き）・役割（答え・質問・オチ・肩書き・帯）を決め、kobo_reference_style で形を作る。OCR の文字は誤読があるので、シートの画で確かめる。');
  return L.join('\n');
}
