// Read a reference reel into numbers: shots, telops (exact frames, box, colours, how they come in), sound hits.
// The machine measures; the AI reads the sheets (text, typeface, mood) and decides how to reproduce.
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { runFF, mediaInfo, measureLoudness } from '../ffmpeg.js';
import { ocrImages } from './ocr.js';
import { useFont, setFont } from '../telop/fonts.js';

const LW = 180, LH = 320;   // low-res grey frames for cuts and exact telop timing
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
function grams(t) { const g = new Set(); const s = String(t).replace(/\s/g, ''); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); if (s.length === 1) g.add(s); return g; }
function textSim(a, b) { if (!a || !b) return 0; if (a.includes(b) || b.includes(a)) return 1; const A = grams(a), B = grams(b); let n = 0; for (const x of A) if (B.has(x)) n++; return n / Math.max(1, Math.min(A.size, B.size)); }
const iou = (a, b) => { const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h); const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0); return i / (a.w * a.h + b.w * b.h - i || 1); };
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
  const raw = await runFF(['-loglevel', 'error', '-i', video, '-an', '-vf', `scale=${LW}:${LH},format=gray`, '-f', 'rawvideo', '-'], { stdout: 'buffer' });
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
  log(`telops: ${telops.length}`);

  // ---------------------------------------------------------------- full-res crops + colours
  // three frames while it is on (letters stay, a hand-held background moves) + the frame before it
  const onFrames = (t) => { const a = Math.min(t.f1 - 1, t.settle + 1), b = t.f1 - 2; return [...new Set([a, Math.round((a + b) / 2), Math.max(a, b)])].filter(f => f >= 0 && f < N); };
  const need = new Set(); for (const t of telops) { for (const f of onFrames(t)) need.add(f); need.add(Math.min(N - 1, Math.max(t.settle, Math.round((t.settle + t.f1) / 2) - 1))); if (t.f0 > 0) need.add(t.f0 - 1); }
  const list = [...need].sort((a, b) => a - b);
  const fullDir = path.join(tmp, 'full'); fs.mkdirSync(fullDir, { recursive: true });
  for (const f of fs.readdirSync(fullDir)) fs.rmSync(path.join(fullDir, f));
  if (list.length) {
    const sel = path.join(tmp, 'select.txt'); fs.writeFileSync(sel, `select=${list.map(f => `eq(n\\,${f})`).join('+')}`);
    await runFF(['-loglevel', 'error', '-y', '-i', video, '-an', '-filter_script:v', sel, '-fps_mode', 'passthrough', path.join(fullDir, 'f_%05d.png')]);
  }
  const fullOf = new Map(list.map((f, i) => [f, path.join(fullDir, `f_${String(i + 1).padStart(5, '0')}.png`)]));
  const cropDir = path.join(out, 'telops'); fs.mkdirSync(cropDir, { recursive: true });
  for (const t of telops) {
    const mid = Math.min(N - 1, Math.max(t.settle, Math.round((t.settle + t.f1) / 2) - 1));
    const im = await loadImage(fs.readFileSync(fullOf.get(mid)));
    const pre = t.f0 > 0 && fullOf.has(t.f0 - 1) ? await loadImage(fs.readFileSync(fullOf.get(t.f0 - 1))) : null;
    // wide to the sides: OCR often drops a misread first / last letter, and its box with it
    const lh = median(t.lines.map(l => l.h)) || t.box.h;
    const m = 0.03, mx = Math.max(0.03, 2.5 * lh * im.height / im.width);
    const x = Math.max(0, Math.floor((t.box.x - mx) * im.width)), y = Math.max(0, Math.floor((t.box.y - m) * im.height));
    const w = Math.min(im.width - x, Math.ceil((t.box.w + 2 * mx) * im.width)), h = Math.min(im.height - y, Math.ceil((t.box.h + 2 * m) * im.height));
    const c = createCanvas(w, h); c.getContext('2d').drawImage(im, x, y, w, h, 0, 0, w, h);
    t.crop = path.join(cropDir, `t${String(t.id).padStart(2, '0')}.png`); fs.writeFileSync(t.crop, await c.encode('png'));
    const ons = []; for (const f of onFrames(t)) { const o = await loadImage(fs.readFileSync(fullOf.get(f))); const oc = createCanvas(w, h); oc.getContext('2d').drawImage(o, x, y, w, h, 0, 0, w, h); ons.push(oc); }
    let pc = null; const cutIn = cuts.some(cf => Math.abs(cf - t.f0) <= 1);
    if (pre && !cutIn) { pc = createCanvas(w, h); pc.getContext('2d').drawImage(pre, x, y, w, h, 0, 0, w, h); }
    t.colors = colorsOf(c, ons, pc, t.lines.length, { x0: Math.max(0, Math.round(t.box.x * im.width) - x), x1: Math.min(w, Math.round((t.box.x + t.box.w) * im.width) - x) });
    if (t.colors && t.colors.ink_px) {   // ink box in frame fractions (more exact than the OCR box, which follows misread letters)
      const k = t.colors.ink_px; delete t.colors.ink_px;
      t.ink = { x: +((x + k.x0) / im.width).toFixed(4), y: +((y + k.y0) / im.height).toFixed(4), w: +((k.x1 - k.x0) / im.width).toFixed(4), h: +((k.y1 - k.y0) / im.height).toFixed(4) };
    }
    const B = t.ink || t.box;
    t.px1080 = { line_h: +(median(t.lines.map(l => l.h)) * 1920).toFixed(1), ink_w: +(B.w * 1080).toFixed(1), y_center: +((B.y + B.h / 2)).toFixed(4), x_center: +((B.x + B.w / 2)).toFixed(4) };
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

  // ---------------------------------------------------------------- sheets + json
  const result = {
    source: video, width: mi.w, height: mi.h, fps, frames: N, seconds: +(N / fps).toFixed(3),
    shots, tempo: { shots: shots.length, median_shot_s: +median(shots.map(s => s.sec)).toFixed(3), cuts_per_10s: +(shots.length / (N / fps) * 10).toFixed(2) },
    telops, sound: { lufs: loud ? loud.lufs : null, hits, hits_with_telop: telops.filter(t => t.sfx_at != null).length },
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

// Fill / edge colours of a telop. Letter pixels = the same in every frame while the telop is on (the background of a
// hand-held shot moves) and, when the telop did not come in on a cut, different from the frame before it. Then clustered.
function colorsOf(c, ons, p, nLines, ocrBox) {
  const W = c.width, H = c.height;
  const a = c.getContext('2d').getImageData(0, 0, W, H).data;
  const others = ons.map(o => o.getContext('2d').getImageData(0, 0, W, H).data);
  const b = p ? p.getContext('2d').getImageData(0, 0, W, H).data : null;
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    let stable = true;
    for (const o of others) if (Math.abs(a[i * 4] - o[i * 4]) + Math.abs(a[i * 4 + 1] - o[i * 4 + 1]) + Math.abs(a[i * 4 + 2] - o[i * 4 + 2]) > 30) { stable = false; break; }
    if (!stable) continue;
    if (b && Math.abs(a[i * 4] - b[i * 4]) + Math.abs(a[i * 4 + 1] - b[i * 4 + 1]) + Math.abs(a[i * 4 + 2] - b[i * 4 + 2]) <= 60) continue;
    mask[i] = 1;
  }
  if (others.length < 2 && !b) return null;   // nothing to tell letters from background
  // colours from the OCR box only (mostly letters); the wide crop is for finding letters OCR dropped
  const idxAll = []; for (let i = 0; i < W * H; i++) if (mask[i]) idxAll.push(i);
  const idx = ocrBox ? idxAll.filter(i => { const x = i % W; return x >= ocrBox.x0 && x < ocrBox.x1; }) : idxAll;
  if (idx.length < 50) return null;
  // k-means (k=3) on the changed pixels
  const K = 3; const sample = idx.filter((_, i) => i % Math.max(1, Math.floor(idx.length / 20000)) === 0);
  let cen = [0, 0.5, 0.99].map(q => { const s = sample[Math.floor(q * (sample.length - 1))]; return [a[s * 4], a[s * 4 + 1], a[s * 4 + 2]]; });
  const lab = new Uint8Array(W * H);
  for (let it = 0; it < 12; it++) {
    const acc = cen.map(() => [0, 0, 0, 0]);
    for (const s of sample) { let bi = 0, bd = 1e18; for (let k = 0; k < K; k++) { const d = (a[s * 4] - cen[k][0]) ** 2 + (a[s * 4 + 1] - cen[k][1]) ** 2 + (a[s * 4 + 2] - cen[k][2]) ** 2; if (d < bd) { bd = d; bi = k; } } acc[bi][0] += a[s * 4]; acc[bi][1] += a[s * 4 + 1]; acc[bi][2] += a[s * 4 + 2]; acc[bi][3]++; }
    cen = acc.map((v, k) => v[3] ? [v[0] / v[3], v[1] / v[3], v[2] / v[3]] : cen[k]);
  }
  const cnt = cen.map(() => 0), inner = cen.map(() => 0);
  for (const i of idx) { let bi = 0, bd = 1e18; for (let k = 0; k < K; k++) { const d = (a[i * 4] - cen[k][0]) ** 2 + (a[i * 4 + 1] - cen[k][1]) ** 2 + (a[i * 4 + 2] - cen[k][2]) ** 2; if (d < bd) { bd = d; bi = k; } } lab[i] = bi + 1; cnt[bi]++; }
  for (const i of idx) { const x = i % W, y = (i / W) | 0; if (x > 0 && x < W - 1 && y > 0 && y < H - 1 && lab[i - 1] === lab[i] && lab[i + 1] === lab[i] && lab[i - W] === lab[i] && lab[i + W] === lab[i]) inner[lab[i] - 1]++; }
  const ord = cen.map((c0, k) => ({ k, c: c0, n: cnt[k], inner: cnt[k] ? inner[k] / cnt[k] : 0 })).filter(o => o.n > idx.length * 0.04);
  const fill = [...ord].sort((x, y) => y.inner * Math.sqrt(y.n) - x.inner * Math.sqrt(x.n))[0];
  const lum = (c0) => 0.299 * c0[0] + 0.587 * c0[1] + 0.114 * c0[2];
  const edge = ord.filter(o => o !== fill && Math.abs(lum(o.c) - lum(fill.c)) > 60).sort((x, y) => x.inner - y.inner)[0] || null;
  // fill gradient: fill pixels in the top / bottom 30 % of the rows that have them
  let ys = []; for (const i of idx) if (lab[i] === fill.k + 1) ys.push((i / W) | 0);
  ys.sort((x, y) => x - y); const yTop = ys[Math.floor(ys.length * 0.3)] ?? 0, yBot = ys[Math.floor(ys.length * 0.7)] ?? H;
  const top = [0, 0, 0, 0], bot = [0, 0, 0, 0];
  for (const i of idx) if (lab[i] === fill.k + 1) { const y = (i / W) | 0; const t = y <= yTop ? top : y >= yBot ? bot : null; if (t) { t[0] += a[i * 4]; t[1] += a[i * 4 + 1]; t[2] += a[i * 4 + 2]; t[3]++; } }
  let per = 0; for (const i of idx) if (lab[i] === fill.k + 1) { const x = i % W; if ((x > 0 && lab[i - 1] !== lab[i]) || (x < W - 1 && lab[i + 1] !== lab[i])) per++; }
  const lineH = (ys[ys.length - 1] - ys[0] + 1) / Math.max(1, nLines);
  const edgePx = edge ? edge.n / Math.max(1, per) * 2 : 0;
  // ink extent: columns with letter pixels of the fill (or edge) colour, grown out from the OCR box across gaps of up to
  // 0.6 line heights (the space between letters), so static background of other colours does not count
  const near = (i, col) => (a[i * 4] - col[0]) ** 2 + (a[i * 4 + 1] - col[1]) ** 2 + (a[i * 4 + 2] - col[2]) ** 2 < 45 * 45;
  const colN = new Uint32Array(W), rowN = new Uint32Array(H);
  for (const i of idxAll) if (near(i, fill.c)) colN[i % W]++;   // fill colour only: dark edge / shadow colours also match static background
  const th = Math.max(2, 0.04 * lineH);
  // a gap of up to one letter: background of the letters' own colour leaves holes in the letter mask
  const gap = Math.max(4, Math.round(1.0 * lineH));
  let ix0 = ocrBox ? ocrBox.x0 : 0, ix1 = ocrBox ? ocrBox.x1 : W;
  { let s = ix0, e = ix1 - 1; while (s < e && colN[s] < th) s++; while (e > s && colN[e] < th) e--; if (e > s) { ix0 = s; ix1 = e + 1; } }
  while (ix0 > 0 && colN[ix0 - 1] >= th || (ix0 > 0 && [...Array(Math.min(gap, ix0)).keys()].some(k => colN[ix0 - 1 - k] >= th))) ix0--;
  while (ix1 < W && colN[ix1] >= th || (ix1 < W && [...Array(Math.min(gap, W - ix1)).keys()].some(k => colN[ix1 + k] >= th))) ix1++;
  while (ix0 < ix1 && colN[ix0] < th) ix0++; while (ix1 > ix0 && colN[ix1 - 1] < th) ix1--;
  for (const i of idxAll) { const x = i % W; if (x >= ix0 && x < ix1 && near(i, fill.c)) rowN[(i / W) | 0]++; }
  let iy0 = 0, iy1 = H; while (iy0 < H && rowN[iy0] < th) iy0++; while (iy1 > iy0 && rowN[iy1 - 1] < th) iy1--;
  return {
    fill: hex(fill.c), fill_top: top[3] ? hex(top.slice(0, 3).map(v => v / top[3])) : hex(fill.c), fill_bottom: bot[3] ? hex(bot.slice(0, 3).map(v => v / bot[3])) : hex(fill.c),
    edge: edge ? hex(edge.c) : null, edge_em: edge ? +(edgePx / lineH).toFixed(3) : 0, clusters: ord.map(o => ({ color: hex(o.c), share: +(o.n / idx.length).toFixed(2), inner: +o.inner.toFixed(2) })),
    ink_px: { x0: ix0, y0: iy0, x1: ix1, y1: iy1 }
  };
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
  const items = []; for (const t of r.telops) items.push({ t, im: await loadImage(fs.readFileSync(t.crop)) });
  const W = 1100; let H = 10; const sc2 = 0.5;
  for (const it of items) H += Math.max(60, it.im.height * Math.min(sc2, 700 / it.im.width)) + 44;
  const tc = createCanvas(W, Math.ceil(H)); const tg = tc.getContext('2d'); tg.fillStyle = '#6f7378'; tg.fillRect(0, 0, W, tc.height);
  let y = 10;
  for (const { t, im } of items) {
    const s = Math.min(sc2, 700 / im.width);
    tg.fillStyle = '#000'; setFont(tg, f, 17);
    tg.fillText(`#${t.id}  ${(t.f0 / fps).toFixed(2)}-${(t.f1 / fps).toFixed(2)}s (f${t.f0}-${t.f1})  y=${t.px1080.y_center}  ${t.anim.guess}${t.sfx_at != null ? '  音あり' : ''}${t.sure ? '' : '  ?'}`, 8, y + 18);
    setFont(tg, f, 15); tg.fillText(`OCR: ${t.text.replace(/\n/g, ' / ')}${t.colors ? `  fill ${t.colors.fill_top}->${t.colors.fill_bottom} edge ${t.colors.edge || '-'} ${t.colors.edge_em}` : ''}`, 8, y + 38);
    tg.drawImage(im, 8, y + 44, im.width * s, im.height * s);
    y += Math.max(60, im.height * s) + 44;
  }
  const telopsPng = path.join(out, 'telops.png'); fs.writeFileSync(telopsPng, await tc.encode('png'));
  return { shots: shotsPng, telops: telopsPng };
}

function summaryOf(r) {
  const L = [];
  L.push(`# 参考の読み取り: ${path.basename(r.source)}`, '');
  L.push(`- ${r.width}x${r.height}、${r.fps} fps、${r.seconds} 秒（${r.frames} フレーム）`);
  L.push(`- カット ${r.tempo.shots} 個、中央値 ${r.tempo.median_shot_s} 秒、10 秒あたり ${r.tempo.cuts_per_10s} カット`);
  L.push(`- テロップ ${r.telops.length} 個（うち出だしに音があるもの ${r.sound.hits_with_telop}）、音量 ${r.sound.lufs} LUFS、音の立ち上がり ${r.sound.hits.length} か所`);
  L.push(`- 文字の読み取り: ${r.ocr === 'os' ? 'OS の OCR' : 'なし（シートを見て読む）'}`, '');
  L.push('| # | 出る〜消える（秒） | 縦の中心 | 文字の高さ(1080幅 px) | 入り方 | 塗り → | 縁 | 文字（OCR） |', '|---|---|---|---|---|---|---|---|');
  for (const t of r.telops) L.push(`| ${t.id} | ${(t.f0 / r.fps).toFixed(2)}〜${(t.f1 / r.fps).toFixed(2)}${t.sure ? '' : ' ?'} | ${t.px1080.y_center} | ${t.px1080.line_h} | ${t.anim.guess}${t.sfx_at != null ? '＋音' : ''} | ${t.colors ? t.colors.fill_top + '→' + t.colors.fill_bottom : '-'} | ${t.colors && t.colors.edge ? t.colors.edge + ' ' + t.colors.edge_em : '-'} | ${t.text.replace(/\n/g, ' / ')} |`);
  L.push('', '次に: telops.png を見て、各テロップの書体（ゴシック / 明朝 / 丸ゴシック / 手書き）・役割（答え・質問・オチ・肩書き・帯）を決め、kobo_reference_style で形を作る。OCR の文字は誤読があるので、シートの画で確かめる。');
  return L.join('\n');
}
