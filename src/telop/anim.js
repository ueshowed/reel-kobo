// Telop motions as one-frame PNGs made from a finished telop PNG (port of the motions approved in the telop review):
// pop (numbers), stamp (rank), choko (let-down), slam (the one biggest line; then shine), glitch (scary),
// slow (moving, blur-in), wipe (scene change / heading), type (narration, <= 10 chars), fade (whisper),
// shine (light sweeps once). Chain with "+", e.g. "slam+shine".
// Frame canvases can be larger than the telop (scale, drop) and are centred on the same point:
// place every frame at the telop centre with width_frac = w / 2160.
import fs from 'node:fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const lerp = (a, b, t) => a + (b - a) * t;
function key(keys, t) {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) if (t <= keys[i][0]) { const [t0, v0] = keys[i - 1], [t1, v1] = keys[i]; return lerp(v0, v1, (t - t0) / (t1 - t0)); }
  return keys[keys.length - 1][1];
}
const P = () => ({ sx: 1, sy: 1, rot: 0, dx: 0, dy: 0, alpha: 1, blur: 0, reveal: 1, t: 0, b: 1, shine: NaN, rgb: 0 });

export function motion(name, W, H, chars) {
  const fr = []; let kx = 1, ky = 1, shake = -1;
  const loop = (n, fn) => { for (let i = 0; i < n; i++) { const q = P(); fn(q, i, n); fr.push(q); } };
  switch (name) {
    case 'pop': kx = ky = 1.25; loop(4, (q, i, n) => { const t = (i + 1) / (n + 1); q.sx = q.sy = key([[0, 1.22], [0.7, 0.98], [1, 1]], t); q.alpha = key([[0, 0], [0.35, 1]], t); }); break;
    case 'stamp': kx = 2.0; ky = 2.6; loop(4, (q, i, n) => { const t = (i + 1) / (n + 1); q.sx = q.sy = key([[0, 1.9], [0.7, 0.96], [1, 1]], t); q.rot = key([[0, -14], [0.7, 1], [1, 0]], t); q.alpha = key([[0, 0], [0.7, 1]], t); }); break;
    case 'choko': kx = ky = 1.1; loop(6, (q, i, n) => { const t = (i + 1) / (n + 1); q.sx = q.sy = key([[0, 0.3], [0.7, 1.06], [1, 1]], t); q.alpha = key([[0, 0], [0.7, 1]], t); }); break;
    case 'slam': kx = 1.6; ky = 4.6; shake = 6;
      loop(8, (q, i, n) => {
        const t = (i + 1) / (n + 1); const e = Math.pow(t / 0.55, 2);
        q.dy = t <= 0.55 ? lerp(-1.4 * H, 0.05 * H, e) : key([[0.55, 0.05], [0.75, -0.02], [1, 0]], t) * H;
        q.sx = key([[0, 1.5], [0.55, 1.04], [0.75, 0.99], [1, 1]], t); q.sy = key([[0, 1.5], [0.55, 0.92], [0.75, 1.02], [1, 1]], t); q.alpha = key([[0, 0], [0.55, 1]], t);
      }); break;
    case 'glitch': {
      kx = 1.25; const em = H * 0.5;
      const keys = [[0.06, -0.06, 0.0, 0.45, 0.06], [0.22, 0.05, 0.45, 0.85, 0.06], [0.38, -0.03, 0.70, 1.0, 0.06], [0.54, 0.04, 0.10, 0.60, 0.06], [0.70, -0.015, 0.0, 1.0, 0.03]];
      loop(10, (q, i, n) => {
        const t = i / (n - 1);
        if (t < 0.06) q.alpha = 0;
        else if (t < 0.86) { let k = keys[0]; for (const kk of keys) if (t >= kk[0]) k = kk; q.dx = k[1] * W; q.t = k[2]; q.b = k[3]; q.rgb = k[4] * em; }
      }); break;
    }
    case 'slow': kx = 1.1; ky = 1.25; loop(14, (q, i, n) => { const t = (i + 1) / (n + 1); const e = 1 - Math.pow(1 - t, 2); q.alpha = e; q.blur = 12 * (1 - e); }); break;
    case 'wipe': loop(8, (q, i, n) => { const t = (i + 1) / (n + 1); q.reveal = 1 - Math.pow(1 - t, 2); }); break;
    case 'type': { const c = Math.max(1, chars | 0 || 6); loop(Math.ceil(c * 1.5), (q, i) => { q.reveal = Math.floor((i + 1) / 1.5) / c; }); break; }
    case 'fade': loop(3, (q, i, n) => { q.alpha = (i + 1) / (n + 1); }); break;
    case 'shine': loop(21, (q, i, n) => { const t = i / (n - 1); q.shine = lerp(-0.35, 1.35, 1 - Math.pow(1 - t, 2)); }); break;
    default: throw new Error('動きの名前が分かりません: ' + name);
  }
  return { frames: fr, kx, ky, shake };
}

function frame(src, cw, ch, q) {
  const W = src.width, H = src.height;
  let work = createCanvas(W, H); const g = work.getContext('2d'); g.drawImage(src, 0, 0);
  const img = g.getImageData(0, 0, W, H); const d = img.data;
  const rx = Math.round(q.reveal * W), y0 = Math.trunc(q.t * H), y1 = Math.ceil(q.b * H);
  const band = 0.11 * W, slope = Math.tan(20 * Math.PI / 180);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4; const a = d[i + 3]; if (!a) continue;
    if (x >= rx || y < y0 || y >= y1) { d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 0; continue; }
    if (!Number.isNaN(q.shine)) {
      const c = q.shine * W + (H / 2 - y) * slope; const t = 1 - Math.abs(x - c) / band;
      if (t > 0) { const kk = 0.9 * t * t * (a / 255) * (a / 255); d[i] += (255 - d[i]) * kk; d[i + 1] += (255 - d[i + 1]) * kk; d[i + 2] += (255 - d[i + 2]) * kk; }
    }
  }
  g.putImageData(img, 0, 0);
  if (q.rgb > 0.5) {   // red / cyan copies on either side
    const split = createCanvas(W, H); const sg = split.getContext('2d');
    for (const [sgn, col] of [[1, 'rgb(255,41,84)'], [-1, 'rgb(33,224,255)']]) {
      const tint = createCanvas(W, H); const tg = tint.getContext('2d');
      tg.drawImage(work, 0, 0); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = col; tg.fillRect(0, 0, W, H);
      sg.globalAlpha = 0.85; sg.drawImage(tint, Math.trunc(sgn * q.rgb), 0); sg.globalAlpha = 1;
    }
    sg.drawImage(work, 0, 0); work = split;
  }
  const o = createCanvas(cw, ch); const og = o.getContext('2d');
  og.imageSmoothingEnabled = true; og.imageSmoothingQuality = 'high';
  og.translate(cw / 2 + q.dx, ch / 2 + q.dy); og.rotate(q.rot * Math.PI / 180); og.scale(q.sx, q.sy);
  og.globalAlpha = Math.max(0, Math.min(1, q.alpha));
  if (q.blur >= 1) og.filter = `blur(${(q.blur * 0.5).toFixed(2)}px)`;
  og.drawImage(work, -Math.trunc(W / 2), -Math.trunc(H / 2), W, H);
  return o;
}

// Writes <src without .png>__<anim>_NN.png. Returns { src, anim, frames: [{ path, n, w, h }], shake }.
export async function renderAnim(srcPath, anim, chars = 6, { force = false } = {}) {
  const src = await loadImage(fs.readFileSync(srcPath)); const W = src.width, H = src.height;
  const seq = []; let shakeAt = -1, f = 0, idx = 0;
  const base = srcPath.replace(/\.png$/i, '') + '__' + anim.replace(/\+/g, '-');
  for (const m of anim.split('+')) {
    if (m === 'shine') { seq.push({ path: srcPath, n: 5, w: W, h: H }); f += 5; }   // the light passes 0.17 s after the telop is in
    const mo = motion(m, W, H, chars);
    if (mo.shake >= 0) shakeAt = f + mo.shake;
    const cw = Math.ceil(W * mo.kx), ch = Math.ceil(H * mo.ky);
    for (const q of mo.frames) {
      const p = `${base}_${String(idx).padStart(2, '0')}.png`; idx++;
      if (force || !fs.existsSync(p)) fs.writeFileSync(p, await frame(src, cw, ch, q).encode('png'));
      seq.push({ path: p, n: 1, w: cw, h: ch }); f++;
    }
  }
  return { src: srcPath, anim, frames: seq, shake: shakeAt };
}
