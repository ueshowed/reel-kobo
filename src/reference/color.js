// Colour of a video, per shot: quantiles of R, G, B and luma, tint of shadows / mids / highlights, saturation and how
// much darker the corners are (vignette). Telop boxes are left out. From two such readings (our source and the
// reference) a per-channel curve (ffmpeg `curves`) and a vignette angle are made to move one towards the other.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runFF } from '../ffmpeg.js';

const CW = 216, CH = 384;
const QS = [0.02, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98];

// frames: [{ f, boxes: [{x,y,w,h}] }] -> stats per frame group
export async function readFrames(video, frames, fps) {
  if (!frames.length) return [];
  const uniq = [...new Set(frames.map(x => x.f))].sort((a, b) => a - b);
  const sel = path.join(os.tmpdir(), `kobo_colsel_${process.pid}_${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(sel, `select=${uniq.map(f => `eq(n\\,${f})`).join('+')},scale=${CW}:${CH}:flags=area,format=rgb24`);
  try {
    const buf = await runFF(['-loglevel', 'error', '-i', video, '-an', '-filter_script:v', sel, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { stdout: 'buffer' });
    const FS = CW * CH * 3; const out = new Map();
    uniq.forEach((f, k) => { if ((k + 1) * FS <= buf.length) out.set(f, buf.subarray(k * FS, (k + 1) * FS)); });
    return out;
  } finally { fs.rmSync(sel, { force: true }); }
}

export function statsOf(pixelsList) {
  // pixelsList: [{ px: Buffer rgb24 CWxCH, boxes }]
  const R = [], G = [], B = [], Y = [], S = [];
  let cIn = 0, nIn = 0, cOut = 0, nOut = 0;
  const tint = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  for (const { px, boxes = [] } of pixelsList) {
    for (let y = 0; y < CH; y += 2) for (let x = 0; x < CW; x += 2) {
      const fx = x / CW, fy = y / CH;
      if (boxes.some(b => fx >= b.x - 0.01 && fx < b.x + b.w + 0.01 && fy >= b.y - 0.01 && fy < b.y + b.h + 0.01)) continue;
      const i = (y * CW + x) * 3; const r = px[i], g = px[i + 1], b = px[i + 2];
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      R.push(r); G.push(g); B.push(b); Y.push(l);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b); S.push(mx ? (mx - mn) / mx : 0);
      const t = l < 70 ? tint[0] : l < 170 ? tint[1] : tint[2]; t[0] += r; t[1] += g; t[2] += b; t[3]++;
      const d = Math.hypot((fx - 0.5) * 9 / 16, fy - 0.5) / Math.hypot(0.5 * 9 / 16, 0.5);
      if (d < 0.35) { cIn += l; nIn++; } else if (d > 0.85) { cOut += l; nOut++; }
    }
  }
  if (!Y.length) return null;
  const q = (a) => { const s = Float32Array.from(a).sort(); return QS.map(p => +s[Math.floor(p * (s.length - 1))].toFixed(1)); };
  return {
    q: QS, r: q(R), g: q(G), b: q(B), y: q(Y),
    sat: +(S.reduce((x, y) => x + y, 0) / S.length).toFixed(3),
    tint: tint.map(t => t[3] ? [t[0] / t[3], t[1] / t[3], t[2] / t[3]].map(v => +v.toFixed(1)) : null),
    vignette: nIn && nOut ? +((cOut / nOut) / (cIn / nIn)).toFixed(3) : null
  };
}

// per-shot colour of a reading (analyze passes the shots and the telop boxes on each frame)
export async function colourOfShots(video, shots, boxesAt, fps) {
  const want = [];
  for (const s of shots) { const n = s.f1 - s.f0; for (const p of n > 8 ? [0.25, 0.5, 0.75] : [0.5]) want.push({ shot: s.i, f: Math.min(s.f1 - 1, s.f0 + Math.round(p * n)) }); }
  const px = await readFrames(video, want, fps);
  const per = shots.map(s => {
    const list = want.filter(w => w.shot === s.i && px.get(w.f)).map(w => ({ px: px.get(w.f), boxes: boxesAt(w.f) }));
    return { i: s.i, ...statsOf(list) };
  });
  const all = statsOf(want.filter(w => px.get(w.f)).map(w => ({ px: px.get(w.f), boxes: boxesAt(w.f) })));
  return { shots: per, overall: all };
}

// ---------------------------------------------------------------- moving our colour towards the reference
// per channel: our quantiles -> the reference's (monotone), as ffmpeg curves points (0-1)
export function curvesFor(ours, ref, strength = 1) {
  const ch = {};
  for (const c of ['r', 'g', 'b']) {
    const pts = [[0, 0]];
    for (let k = 0; k < QS.length; k++) {
      const x = ours[c][k] / 255; let y = ref[c][k] / 255; y = x + (y - x) * strength;
      const last = pts[pts.length - 1];
      if (x <= last[0] + 0.01) continue;
      pts.push([x, Math.max(last[1] + 0.002, Math.min(1, y))]);
    }
    if (pts[pts.length - 1][0] < 0.99) { const l = pts[pts.length - 1]; pts.push([1, Math.min(1, Math.max(l[1] + 0.002, l[1] + (1 - l[0])))]); }   // above the top quantile: slope 1
    ch[c] = pts.map(([x, y]) => `${x.toFixed(3)}/${Math.min(1, y).toFixed(3)}`).join(' ');
  }
  return `curves=r='${ch.r}':g='${ch.g}':b='${ch.b}'`;
}

// vignette angle (ffmpeg `vignette`) that makes corners/centre = ratio, measured on a flat grey picture once
let vigTable = null;
async function vignetteTable() {
  if (vigTable) return vigTable;
  vigTable = [];
  for (const a of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
    const buf = await runFF(['-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x808080:s=${CW}x${CH}:d=0.04`, '-vf', `vignette=angle=${a},format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'], { stdout: 'buffer' });
    vigTable.push({ a, ratio: statsOf([{ px: buf }]).vignette });
  }
  return vigTable;
}
export async function vignetteFor(oursRatio, refRatio) {
  if (oursRatio == null || refRatio == null) return null;
  const want = refRatio / oursRatio; if (want > 0.97) return null;   // the reference is not darker at the corners
  const t = await vignetteTable();
  let best = t[0]; for (const x of t) if (Math.abs(x.ratio - want) < Math.abs(best.ratio - want)) best = x;
  return best.a;
}

// colour difference between two readings: mean |quantile difference| per channel (0-255) and in luma
export function colourDiff(a, b) {
  if (!a || !b) return null;
  const d = (k) => a[k].reduce((s, v, i) => s + Math.abs(v - b[k][i]), 0) / a[k].length;
  return { r: +d('r').toFixed(1), g: +d('g').toFixed(1), b: +d('b').toFixed(1), y: +d('y').toFixed(1), sat: +(a.sat - b.sat).toFixed(3), vignette: a.vignette != null && b.vignette != null ? +(a.vignette - b.vignette).toFixed(3) : null };
}
