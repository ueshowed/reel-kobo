// Which song a video uses as BGM, from what second of the song, where it is heard (and paused), and how loud.
// The BGM in the video is the song's own waveform under the voice, so the song is found by waveform cross-correlation
// (8 kHz, pre-emphasised, by FFT), as the sound effects are: voice adds to the video but does not correlate with the song.
// The global peak gives the song and its main offset; the next peaks are other offsets (BGM paused and resumed, or
// restarted). Then every 2-s window of the video is checked at those offsets.
import fs from 'node:fs';
import path from 'node:path';
import { fft, decodeMono, RATE } from './sfx.js';
import { measureLoudness } from '../ffmpeg.js';

const pre = (x) => { const y = new Float64Array(x.length); for (let i = 1; i < x.length; i++) y[i] = x[i] - 0.95 * x[i - 1]; return y; };

function xcorr(a, b) {   // c[k] = sum_i a[i] * b[i + k - (a.length - 1)], k over all overlaps
  let N = 1; while (N < a.length + b.length) N <<= 1;
  const ar = new Float64Array(N), ai = new Float64Array(N), br = new Float64Array(N), bi = new Float64Array(N);
  for (let i = 0; i < a.length; i++) ar[a.length - 1 - i] = a[i];   // reversed: convolution = correlation
  br.set(b);
  fft(ar, ai, false); fft(br, bi, false);
  for (let i = 0; i < N; i++) { const r = ar[i] * br[i] - ai[i] * bi[i], m = ar[i] * bi[i] + ai[i] * br[i]; ar[i] = r; ai[i] = m; }
  fft(ar, ai, true);
  return ar.subarray(0, a.length + b.length - 1);   // index k -> lag (k - (a.length - 1)) of b against a
}

export async function matchBgm(video, songs, { onProgress } = {}) {
  const files = [];
  for (const s of [].concat(songs || [])) { if (!s || !fs.existsSync(s)) continue; if (fs.statSync(s).isDirectory()) { for (const f of fs.readdirSync(s)) if (/\.(mp3|wav|m4a|mp4|aac|ogg|flac)$/i.test(f)) files.push(path.join(s, f)); } else files.push(s); }
  if (!files.length) return null;
  const v = pre(await decodeMono(video, RATE)); const nV = v.length;
  let best = null;
  for (const file of files) {
    let s; try { s = pre(await decodeMono(file, RATE)); } catch { continue; }
    const c = xcorr(v, s);   // lag L = song sample at video sample 0
    // z of the peak against all lags; also the next distinct peaks (other offsets)
    let sum = 0, sq = 0; for (const x of c) { sum += x; sq += x * x; } const m = sum / c.length, sd = Math.sqrt(Math.max(1e-18, sq / c.length - m * m));
    const peaks = [];
    for (let p = 0; p < 6; p++) { let bi = -1, bv = -Infinity; for (let k = 0; k < c.length; k++) { if (c[k] <= bv) continue; if (peaks.some(q => Math.abs(q.k - k) < RATE / 2)) continue; bv = c[k]; bi = k; } if (bi < 0) break; peaks.push({ k: bi, lag: bi - (nV - 1), z: (bv - m) / sd }); }
    if (onProgress) onProgress(`bgm: ${path.basename(file)} z ${peaks[0].z.toFixed(1)} at song ${(peaks[0].lag / RATE).toFixed(2)} s`);
    if (!best || peaks[0].z > best.peaks[0].z) best = { file, s, peaks };
  }
  if (!best || best.peaks[0].z < 8) return { file: null, note: '曲の候補のどれとも合わない', tried: files.map(f => path.basename(f)) };
  const lags = best.peaks.filter(p => p.z >= Math.max(6, 0.35 * best.peaks[0].z)).map(p => p.lag);
  // 2-s windows: NCC at each offset; the best one heard if NCC is clearly above chance
  const W = 2 * RATE, ST = RATE, s = best.s; const wins = [];
  for (let a = 0; a + W <= nV; a += ST) {
    let bl = null, bn = 0, bg = 0;
    for (const L of lags) {
      if (a + L < 0 || a + L + W > s.length) continue;
      let vs = 0, ss = 0, vv = 0; for (let i = 0; i < W; i++) { const x = v[a + i], y = s[a + L + i]; vs += x * y; ss += y * y; vv += x * x; }
      const ncc = ss > 1e-9 && vv > 1e-9 ? vs / Math.sqrt(ss * vv) : 0;
      if (ncc > bn) { bn = ncc; bl = L; bg = vs / ss; }
    }
    wins.push({ a, lag: bl, ncc: bn, gain: bg });
  }
  const TH = 0.08; const segs = [];
  for (const w of wins) {
    if (w.lag == null || w.ncc < TH) continue;
    const l = segs[segs.length - 1];
    if (l && l.lag === w.lag && w.a <= l.b) { l.b = w.a + W; l.n.push(w.ncc); l.g.push(w.gain); } else segs.push({ a: w.a, b: w.a + W, lag: w.lag, n: [w.ncc], g: [w.gain] });
  }
  // edges to 0.05 s: 0.4-s windows at the segment's offset, around the coarse start and end; the first / last one whose
  // NCC reaches half of the segment's median
  const nccAt = (a, L, len) => { if (a < 0 || a + len > nV || a + L < 0 || a + L + len > s.length) return 0; let vs = 0, ss = 0, vv = 0; for (let i = 0; i < len; i++) { const x = v[a + i], y = s[a + L + i]; vs += x * y; ss += y * y; vv += x * x; } return ss > 1e-9 && vv > 1e-9 ? vs / Math.sqrt(ss * vv) : 0; };
  const SW = Math.round(0.4 * RATE), SS = Math.round(0.05 * RATE);
  for (const x of segs) {
    const m = [...x.n].sort((p, q) => p - q)[x.n.length >> 1], th = 0.5 * m;
    for (let a = Math.max(0, x.a - RATE); a <= x.a + W; a += SS) if (nccAt(a, x.lag, SW) >= th) { x.a = a; break; }
    for (let b = Math.min(nV, x.b + RATE); b >= x.b - W; b -= SS) if (nccAt(b - SW, x.lag, SW) >= th) { x.b = b; break; }
  }
  const gains = segs.flatMap(x => x.g).filter(g => g > 0).sort((x, y) => x - y);
  const gain = gains.length ? gains[gains.length >> 1] : null;
  const gainDb = gain ? +(20 * Math.log10(gain)).toFixed(1) : null;
  const songLufs = await measureLoudness(best.file).then(r => r.lufs).catch(() => null);
  const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
  return {
    file: best.file, z: +best.peaks[0].z.toFixed(1), song_start: segs.length ? +((segs[0].lag) / RATE).toFixed(3) : +(best.peaks[0].lag / RATE).toFixed(3), enters_at: segs.length ? +(segs[0].a / RATE).toFixed(2) : null,
    heard: segs.map(x => ({ from: +(x.a / RATE).toFixed(2), to: +(Math.min(nV, x.b) / RATE).toFixed(2), song_at: +((x.a + x.lag) / RATE).toFixed(2), ncc: +med(x.n).toFixed(2) })),
    gain_db: gainDb, song_lufs: songLufs, est_lufs: songLufs != null && gainDb != null ? +(songLufs + gainDb).toFixed(1) : null
  };
}
