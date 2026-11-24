// Which library sound effects a finished video uses, and where (a port of the matched filter in Match-Sfx.ps1).
// Each candidate (8 kHz mono, pre-emphasised, leading silence trimmed, first 1.2 s) is cross-correlated with the video's
// sound by FFT and normalised by the local energy (NCC). z = how far the peak stands out from that candidate's own NCC
// values; voice and BGM lower the NCC, so z is the main measure (z >= 20 and NCC >= 0.2: certain).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runFF } from '../ffmpeg.js';
import { homeDir } from '../knowledge.js';

export const RATE = 8000;

export function fft(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = 2 * Math.PI / len * (inv ? -1 : 1), wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
  if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

export async function decodeMono(file, rate = RATE) {
  const buf = await runFF(['-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { stdout: 'buffer' });
  const x = new Float32Array(buf.length >> 1); for (let i = 0; i < x.length; i++) x[i] = buf.readInt16LE(i * 2) / 32768; return x;
}
const pre = (x) => { const y = new Float64Array(x.length); for (let i = 1; i < x.length; i++) y[i] = x[i] - 0.95 * x[i - 1]; return y; };

export function sfxDirs(extra = []) {
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(path.join(homeDir(), 'config.json'), 'utf8').replace(/^﻿/, '')); } catch { }
  return [...extra, ...(process.env.REEL_KOBO_SFX || '').split(path.delimiter).filter(Boolean), ...(cfg.sfx_dirs || [])].filter(d => d && fs.existsSync(d));
}
// every sound file under the folders, one per name (the same sound is often in two folders)
export function listSfx(dirs) {
  const seen = new Map();
  for (const d of dirs) {
    const st = [d];
    while (st.length) { const cur = st.pop(); for (const e of fs.readdirSync(cur, { withFileTypes: true })) { const p = path.join(cur, e.name); if (e.isDirectory()) st.push(p); else if (/\.(mp3|wav|m4a|ogg)$/i.test(e.name)) { const name = e.name.replace(/\.[^.]+$/, ''); if (!seen.has(name)) seen.set(name, p); } } }
  }
  return [...seen.entries()].map(([name, file]) => ({ name, file }));
}

// the first maxLen s after the leading silence, cached per file
async function template(file, maxLen) {
  const st = fs.statSync(file);
  const key = crypto.createHash('sha1').update(`${file}|${st.size}|${st.mtimeMs}|${RATE}|${maxLen}`).digest('hex').slice(0, 20);
  const dir = path.join(homeDir(), 'cache', 'sfx'); fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, key + '.f32');
  if (fs.existsSync(p)) { const b = fs.readFileSync(p); const lead = b.readFloatLE(0); return { lead, t: new Float32Array(b.buffer.slice(b.byteOffset + 4, b.byteOffset + b.length)) }; }
  const x = await decodeMono(file);
  let pk = 0; for (const v of x) pk = Math.max(pk, Math.abs(v));
  let s = 0; if (pk > 1e-4) while (s < x.length && Math.abs(x[s]) < pk * 0.05) s++;
  const m = Math.max(0, Math.min(x.length - s, Math.round(maxLen * RATE)));
  const t = x.slice(s, s + m);
  const out = Buffer.alloc(4 + t.length * 4); out.writeFloatLE(s / RATE, 0); Buffer.from(t.buffer, t.byteOffset, t.byteLength).copy(out, 4); fs.writeFileSync(p, out);
  return { lead: s / RATE, t };
}

async function pool(items, n, fn) { let i = 0; const run = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }; await Promise.all(Array.from({ length: n }, run)); }

// returns hits sorted by time: { t (s, where the file starts), name, file, z, ncc, gain_db (vs the file), sure, others }
export async function matchSfx(video, { dirs, maxLen = 1.2, minZ = 10, maxPeaks = 6, onProgress, files } = {}) {
  const list = files || listSfx(sfxDirs(dirs));
  if (!list.length) return { hits: [], candidates: 0, note: '効果音のフォルダが見つからない（~/.reel-kobo/config.json の sfx_dirs）' };
  const ref = pre(await decodeMono(video));
  const L = ref.length; let N = 1; while (N < L + Math.round(maxLen * RATE) + 16) N <<= 1;
  const R = new Float64Array(N), I = new Float64Array(N); R.set(ref); fft(R, I, false);
  const E = new Float64Array(L + 1); for (let i = 0; i < L; i++) E[i + 1] = E[i] + ref[i] * ref[i];
  const tmpl = new Array(list.length);
  await pool(list, 6, async (c, k) => { try { tmpl[k] = await template(c.file, maxLen); } catch { tmpl[k] = null; } });
  if (onProgress) onProgress(`sfx: ${list.length} candidates decoded`);
  const raw = [];
  const cr = new Float64Array(N), ci = new Float64Array(N);
  for (let k = 0; k < list.length; k++) {
    const T = tmpl[k]; if (!T || T.t.length < RATE / 10) continue;
    const t = pre(T.t); const m = t.length; let et = 0; for (const v of t) et += v * v; if (et < 1e-9) continue;
    cr.fill(0); ci.fill(0); cr.set(t); fft(cr, ci, false);
    for (let i = 0; i < N; i++) { const a = R[i] * cr[i] + I[i] * ci[i], b = I[i] * cr[i] - R[i] * ci[i]; cr[i] = a; ci[i] = b; }
    fft(cr, ci, true);
    const K = L - m; if (K <= 0) continue;
    let sum = 0, sq = 0; const ncc = new Float32Array(K);
    for (let i = 0; i < K; i++) { const e = E[i + m] - E[i]; const v = e > 1e-9 ? cr[i] / Math.sqrt(e * et) : 0; ncc[i] = v; sum += v; sq += v * v; }
    const mean = sum / K, sd = Math.sqrt(Math.max(1e-12, sq / K - mean * mean));
    const used = [];
    for (let p = 0; p < maxPeaks; p++) {
      let bi = -1, bv = 0;
      for (let i = 0; i < K; i++) { if (ncc[i] <= bv) continue; if (used.some(u => Math.abs(u - i) < RATE / 4)) continue; bv = ncc[i]; bi = i; }
      if (bi < 0) break; const z = (bv - mean) / sd; if (z < minZ) break; used.push(bi);
      raw.push({ t: +(bi / RATE - T.lead).toFixed(3), at: +(bi / RATE).toFixed(3), name: list[k].name, file: list[k].file, z: +z.toFixed(1), ncc: +bv.toFixed(3), gain_db: +(20 * Math.log10(Math.max(1e-6, cr[bi] / et))).toFixed(1), len: +(m / RATE).toFixed(2) });
    }
    if (onProgress && k % 200 === 199) onProgress(`sfx: ${k + 1} / ${list.length}`);
  }
  // one sound per moment: hits within 0.1 s of each other are the same moment; the best z wins. Three or more names with
  // similar z at one moment are a chance match with the music (button sounds lined up on a beat)
  raw.sort((a, b) => b.z - a.z);
  const hits = [];
  for (const h of raw) {
    const same = hits.find(x => Math.abs(x.at - h.at) < 0.1);
    if (same) { same.others.push(`${h.name} z${h.z}`); continue; }
    hits.push({ ...h, others: [] });
  }
  for (const h of hits) { h.sure = h.z >= 20 && h.ncc >= 0.2; h.ambiguous = h.others.length >= 2 && !h.sure; }
  hits.sort((a, b) => a.t - b.t);
  return { hits, candidates: list.length };
}
