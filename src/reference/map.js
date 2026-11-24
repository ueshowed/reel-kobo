// Where each shot of a reference comes from, when the reference was cut from the same footage we have:
// the source file and second (the shot's sound is the source's sound: waveform cross-correlation at 4 kHz), and the
// framing (which part of the source picture fills the frame: scale s and centre cx, cy, as in the plan's framings).
import { fft, decodeMono } from './sfx.js';
import { runFF, mediaInfo } from '../ffmpeg.js';

const AR = 4000;
const pre = (x) => { const y = new Float64Array(x.length); for (let i = 1; i < x.length; i++) y[i] = x[i] - 0.95 * x[i - 1]; return y; };

async function greyFrame(video, t, W, H) {
  const buf = await runFF(['-loglevel', 'error', '-ss', Math.max(0, t).toFixed(3), '-i', video, '-an', '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { stdout: 'buffer' });
  return buf.length >= W * H ? buf.subarray(0, W * H) : null;
}
// zero-mean NCC of ref (rw x rh) against the source window (centre cx, cy; size ww x wh in source px) sampled bilinearly
function nccWindow(ref, rw, rh, src, sw, sh, cx, cy, ww, wh) {
  const x0 = cx * sw - ww / 2, y0 = cy * sh - wh / 2;
  if (x0 < -0.5 || y0 < -0.5 || x0 + ww > sw + 0.5 || y0 + wh > sh + 0.5) return -2;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0; const n = rw * rh;
  for (let y = 0; y < rh; y++) {
    const fy = Math.min(sh - 1.001, Math.max(0, y0 + (y + 0.5) * wh / rh - 0.5)); const iy = fy | 0, ty = fy - iy;
    for (let x = 0; x < rw; x++) {
      const fx = Math.min(sw - 1.001, Math.max(0, x0 + (x + 0.5) * ww / rw - 0.5)); const ix = fx | 0, tx = fx - ix;
      const i = iy * sw + ix;
      const v = (src[i] * (1 - tx) + src[i + 1] * tx) * (1 - ty) + (src[i + sw] * (1 - tx) + src[i + sw + 1] * tx) * ty;
      const a = ref[y * rw + x]; sa += a; sb += v; saa += a * a; sbb += v * v; sab += a * v;
    }
  }
  const cov = sab / n - (sa / n) * (sb / n), va = saa / n - (sa / n) ** 2, vb = sbb / n - (sb / n) ** 2;
  return va > 1e-6 && vb > 1e-6 ? cov / Math.sqrt(va * vb) : -1;
}
const down = (img, W, H, w, h) => { const o = new Float32Array(w * h); const kx = W / w, ky = H / h; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, n = 0; for (let yy = Math.floor(y * ky); yy < Math.floor((y + 1) * ky); yy++) for (let xx = Math.floor(x * kx); xx < Math.floor((x + 1) * kx); xx++) { s += img[yy * W + xx]; n++; } o[y * w + x] = n ? s / n : 0; } return o; };

// the framing (s, cx, cy) that shows refFrame (CW x CH output aspect) from the source picture
export function findFraming(refG, RW, RH, srcG, SW, SH, outAspect = 9 / 16) {
  // window size in source px for scale s: the plan's k = min(CW/sw, CH/sh) * s
  const win = (s) => { const k = Math.min(outAspect / SW, 1 / SH) * s; return [outAspect / k, 1 / k]; };   // CW = aspect, CH = 1
  const rc = down(refG, RW, RH, 30, 54), rf = down(refG, RW, RH, 60, 108);
  let best = { r: -2 };
  for (let s = 1; s <= 2.6001; s += 0.04) {
    const [ww, wh] = win(s); if (ww > SW + 0.5 || wh > SH + 0.5) continue;
    const stepX = Math.max(1, (SW - ww) / 24), stepY = Math.max(1, (SH - wh) / 40);
    for (let px = ww / 2; px <= SW - ww / 2 + 0.01; px += stepX) for (let py = wh / 2; py <= SH - wh / 2 + 0.01; py += stepY) {
      const r = nccWindow(rc, 30, 54, srcG, SW, SH, px / SW, py / SH, ww, wh);
      if (r > best.r) best = { r, s, cx: px / SW, cy: py / SH };
    }
  }
  if (best.r < -1) return null;
  // refine
  for (let it = 0; it < 3; it++) {
    const ds = [0.02, 0.008, 0.003][it], dp = [0.02, 0.008, 0.003][it]; let b = best;
    for (let s = best.s - 2 * ds; s <= best.s + 2 * ds + 1e-9; s += ds) for (let cx = best.cx - 2 * dp; cx <= best.cx + 2 * dp + 1e-9; cx += dp) for (let cy = best.cy - 2 * dp; cy <= best.cy + 2 * dp + 1e-9; cy += dp) {
      if (s < 1) continue; const [ww, wh] = win(s);
      const r = nccWindow(rf, 60, 108, srcG, SW, SH, cx, cy, ww, wh);
      if (r > b.r) b = { r, s, cx, cy };
    }
    best = b;
  }
  return { s: +best.s.toFixed(3), cx: +best.cx.toFixed(3), cy: +best.cy.toFixed(3), r: +best.r.toFixed(3) };
}

// sources: { key: path }. Returns per shot { i, src, in, z, framing }.
export async function mapShots(refVideo, ref, sources, { onProgress, frameOf } = {}) {
  const log = (s) => onProgress && onProgress(s);
  const fps = ref.fps; const refA = pre(await decodeMono(refVideo, AR));
  const S = [];
  for (const [key, file] of Object.entries(sources)) {
    const x = pre(await decodeMono(file, AR));
    let N = 1; while (N < x.length + 20 * AR) N <<= 1;
    const re = new Float64Array(N), im = new Float64Array(N); re.set(x); fft(re, im, false);
    const E = new Float64Array(x.length + 1); for (let i = 0; i < x.length; i++) E[i + 1] = E[i] + x[i] * x[i];
    S.push({ key, file, x, N, re, im, E, mi: mediaInfo(file) });
    log(`map: source ${key} ${(x.length / AR).toFixed(1)} s`);
  }
  const out = [];
  for (const sh of ref.shots) {
    const a = Math.round(sh.f0 / fps * AR), b = Math.min(refA.length, Math.round(sh.f1 / fps * AR));
    const t = refA.subarray(a, b); let et = 0; for (const v of t) et += v * v;
    const res = { i: sh.i };
    if (t.length < 0.25 * AR || et < 1e-6) { out.push({ ...res, note: '短い・音がない' }); continue; }
    let best = null;
    for (const s of S) {
      if (t.length >= s.x.length) continue;
      const cr = new Float64Array(s.N), ci = new Float64Array(s.N); cr.set(t); fft(cr, ci, false);
      for (let i = 0; i < s.N; i++) { const p = s.re[i] * cr[i] + s.im[i] * ci[i], q = s.im[i] * cr[i] - s.re[i] * ci[i]; cr[i] = p; ci[i] = q; }
      fft(cr, ci, true);
      const K = s.x.length - t.length; let sum = 0, sq = 0, bi = 0, bv = -1;
      for (let i = 0; i < K; i++) { const e = s.E[i + t.length] - s.E[i]; const v = e > 1e-9 ? cr[i] / Math.sqrt(e * et) : 0; sum += v; sq += v * v; if (v > bv) { bv = v; bi = i; } }
      const m = sum / K, sd = Math.sqrt(Math.max(1e-12, sq / K - m * m)); const z = (bv - m) / sd;
      if (!best || z > best.z) best = { s, z, ncc: bv, at: bi / AR };
    }
    if (!best || best.z < 8) { out.push({ ...res, note: '音で見つからない', z: best ? +best.z.toFixed(1) : null }); continue; }
    Object.assign(res, { src: best.s.key, in: +best.at.toFixed(3), z: +best.z.toFixed(1), ncc: +best.ncc.toFixed(3) });
    // framing: the ref frame in the middle of the shot against the source frame at the same moment
    if (frameOf) {
      const fm = Math.round((sh.f0 + sh.f1) / 2); const tm = best.at + (fm - sh.f0) / fps;
      const mi = best.s.mi; const SW = mi.w >= mi.h ? 320 : 180, SH = Math.round(SW * mi.h / mi.w);
      const src = await greyFrame(best.s.file, tm, SW, SH);
      if (src) res.framing = findFraming(frameOf(fm), 180, 320, src, SW, SH, ref.width / ref.height);
    }
    out.push(res);
    log(`map: shot ${sh.i} -> ${res.src} ${res.in} s (z ${res.z})${res.framing ? ` s ${res.framing.s} (${res.framing.cx}, ${res.framing.cy}) r ${res.framing.r}` : ''}`);
  }
  return out;
}
