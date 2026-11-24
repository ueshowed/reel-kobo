// How a measured telop looks: fill (and its top / bottom gradient), edge (outline or glow), boxes / bands behind the
// letters, a shadow offset, and which of our typefaces it is closest to.
//
// Letters are told from the background by where the colours are, not only by what moved: the crop has margins above
// and below the text rows, and a background colour (a dark jacket, a wall) is in those margins as much as between the
// letters, while letter colours are packed into the text rows. Of the colours packed into the rows, the fill is the one
// that is surrounded by the others (an outline or a glow surrounds the fill, and the background surrounds the outline).
import { createCanvas } from '@napi-rs/canvas';
import fsDbg from 'node:fs';
const require_fs = () => fsDbg;
import { useFont, setFont } from '../telop/fonts.js';

const hex = (c) => '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
const lumOf = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
const d2 = (a, i, c) => (a[i * 4] - c[0]) ** 2 + (a[i * 4 + 1] - c[1]) ** 2 + (a[i * 4 + 2] - c[2]) ** 2;
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

// chamfer distance (3-4) from the set pixels, in px
export function distanceFrom(set, W, H) {
  const INF = 1e9, d = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) d[i] = set[i] ? 0 : INF;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; let v = d[i]; if (v === 0) continue;
    if (x > 0) v = Math.min(v, d[i - 1] + 3); if (y > 0) { v = Math.min(v, d[i - W] + 3); if (x > 0) v = Math.min(v, d[i - W - 1] + 4); if (x < W - 1) v = Math.min(v, d[i - W + 1] + 4); } d[i] = v; }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) { const i = y * W + x; let v = d[i]; if (v === 0) continue;
    if (x < W - 1) v = Math.min(v, d[i + 1] + 3); if (y < H - 1) { v = Math.min(v, d[i + W] + 3); if (x < W - 1) v = Math.min(v, d[i + W + 1] + 4); if (x > 0) v = Math.min(v, d[i + W - 1] + 4); } d[i] = v; }
  for (let i = 0; i < W * H; i++) d[i] /= 3;
  return d;
}

function kmeans(a, idx, K, iters = 14) {
  const step = Math.max(1, Math.floor(idx.length / 25000)); const sample = idx.filter((_, i) => i % step === 0);
  // seeds spread over brightness
  const byL = [...sample].sort((p, q) => lumOf([a[p * 4], a[p * 4 + 1], a[p * 4 + 2]]) - lumOf([a[q * 4], a[q * 4 + 1], a[q * 4 + 2]]));
  let cen = Array.from({ length: K }, (_, k) => { const s = byL[Math.floor((k + 0.5) / K * (byL.length - 1))]; return [a[s * 4], a[s * 4 + 1], a[s * 4 + 2]]; });
  for (let it = 0; it < iters; it++) {
    const acc = cen.map(() => [0, 0, 0, 0]);
    for (const s of sample) { let bi = 0, bd = 1e18; for (let k = 0; k < K; k++) { const d = d2(a, s, cen[k]); if (d < bd) { bd = d; bi = k; } } acc[bi][0] += a[s * 4]; acc[bi][1] += a[s * 4 + 1]; acc[bi][2] += a[s * 4 + 2]; acc[bi][3]++; }
    cen = acc.map((v, k) => v[3] ? [v[0] / v[3], v[1] / v[3], v[2] / v[3]] : cen[k]);
  }
  // merge near-equal centres
  const out = []; for (const c of cen) if (!out.some(o => Math.sqrt((o[0] - c[0]) ** 2 + (o[1] - c[1]) ** 2 + (o[2] - c[2]) ** 2) < 28)) out.push(c);
  return out;
}

// ---------------------------------------------------------------- stroke features (for the typeface)
// median run length of the fill across vertical strokes (horizontal runs) and across horizontal strokes (vertical runs),
// as a share of the line height; ratio = vertical strokes / horizontal strokes (Mincho: thick verticals, thin horizontals)
export function strokeFeatures(mask, W, H, lineH) {
  const lim = 0.35 * lineH; const hr = [], vr = [];
  for (let y = 0; y < H; y++) { let n = 0; for (let x = 0; x <= W; x++) { if (x < W && mask[y * W + x]) n++; else { if (n >= 2 && n < lim) hr.push(n); n = 0; } } }
  for (let x = 0; x < W; x++) { let n = 0; for (let y = 0; y <= H; y++) { if (y < H && mask[y * W + x]) n++; else { if (n >= 2 && n < lim) vr.push(n); n = 0; } } }
  if (hr.length < 20 || vr.length < 20) return null;
  const h = median(hr), v = median(vr);
  // spread of stroke widths: hand-written and Mincho strokes vary more than gothic ones
  const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(p * (s.length - 1))]; };
  return { weight: +((h + v) / 2 / lineH).toFixed(4), ratio: +(h / v).toFixed(3), spread: +((q(hr, 0.8) - q(hr, 0.2)) / Math.max(1, h)).toFixed(3) };
}
const fontRefs = new Map();
function fontReference(font, lineH) {
  const key = font + '|' + Math.round(lineH / 4);
  if (fontRefs.has(key)) return fontRefs.get(key);
  const f = useFont(font); const size = Math.round(lineH * 0.98); const text = '東西大学の楽しい単位授業ですね';
  const c = createCanvas(Math.ceil(size * text.length * 1.1), Math.ceil(size * 1.6)); const g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#fff'; setFont(g, f, size); g.textBaseline = 'middle'; g.fillText(text, size * 0.2, c.height / 2);
  const a = g.getImageData(0, 0, c.width, c.height).data; const m = new Uint8Array(c.width * c.height); for (let i = 0; i < m.length; i++) m[i] = a[i * 4] > 128 ? 1 : 0;
  let y0 = c.height, y1 = 0; for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) if (m[y * c.width + x]) { if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const r = strokeFeatures(m, c.width, c.height, y1 - y0 + 1); fontRefs.set(key, r); return r;
}
export function guessFont(feat, lineH) {
  if (!feat) return null;
  const scores = {};
  for (const font of ['gothic', 'serif', 'round']) {
    let r = null; try { r = fontReference(font, lineH); } catch { }
    if (!r) continue;
    scores[font] = +(Math.abs(Math.log(feat.ratio / r.ratio)) * 1.5 + Math.abs(feat.weight - r.weight) / r.weight + Math.abs(feat.spread - r.spread) * 0.5).toFixed(3);
  }
  const best = Object.entries(scores).sort((x, y) => x[1] - y[1])[0];
  if (!best) return null;
  const sorted = Object.values(scores).sort((x, y) => x - y);
  // a guess only when one typeface is clearly closer (outlines and glows thin the fill, so this is a hint)
  return { guess: best[1] > 0.9 ? 'other' : sorted.length > 1 && sorted[1] - sorted[0] < 0.15 ? 'unsure' : best[0], scores, ...feat };
}

// ---------------------------------------------------------------- the telop's look
// c: crop canvas (middle of the telop), ons: other on-frames (same crop), pre: the frame before it (or after it), when
// that frame is the same shot; lines: OCR line boxes in crop px; lineH: letter height in crop px; k: crop px per 1080-wide px
export function readLook(c, ons, pre, lines, lineH, k = 1) {
  const W = c.width, H = c.height;
  const a = c.getContext('2d').getImageData(0, 0, W, H).data;
  const others = ons.map(o => o.getContext('2d').getImageData(0, 0, W, H).data);
  const b = pre ? pre.getContext('2d').getImageData(0, 0, W, H).data : null;
  const stable = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) { let s = 1; for (const o of others) if (Math.abs(a[i * 4] - o[i * 4]) + Math.abs(a[i * 4 + 1] - o[i * 4 + 1]) + Math.abs(a[i * 4 + 2] - o[i * 4 + 2]) > 36) { s = 0; break; } stable[i] = s; }
  // text rows and the margins (rows clearly away from any text row)
  const ly0 = Math.max(0, Math.min(...lines.map(l => l.y0))), ly1 = Math.min(H, Math.max(...lines.map(l => l.y1)));
  const inLine = new Uint8Array(W * H); let inN = 0;
  for (const l of lines) for (let y = Math.max(0, l.y0); y < Math.min(H, l.y1); y++) for (let x = Math.max(0, l.x0); x < Math.min(W, l.x1); x++) if (!inLine[y * W + x]) { inLine[y * W + x] = 1; inN++; }
  const gapM = Math.round(0.6 * lineH);
  const isMargin = (y) => y < ly0 - gapM || y >= ly1 + gapM;
  let marN = 0; for (let y = 0; y < H; y++) if (isMargin(y)) marN += W;
  // a telop that drifts (a slow zoom) is not stable itself: then do not use stability at all
  { let st = 0; for (let i = 0; i < W * H; i++) if (inLine[i] && stable[i]) st++; if (st < 0.85 * inN) stable.fill(1); }
  // colours: k-means over the stable pixels of the text band
  const band = []; for (let y = Math.max(0, ly0 - gapM); y < Math.min(H, ly1 + gapM); y++) for (let x = 0; x < W; x++) { const i = y * W + x; if (stable[i]) band.push(i); }
  if (band.length < 200) return null;
  const cen = kmeans(a, band, 6);
  const lab = new Int8Array(W * H).fill(-1);
  for (let i = 0; i < W * H; i++) { if (!stable[i]) continue; let bi = 0, bd = 1e18; for (let q = 0; q < cen.length; q++) { const d = d2(a, i, cen[q]); if (d < bd) { bd = d; bi = q; } } lab[i] = bi; }
  const K = cen.length;
  if (process.env.KOBO_LOOK_DEBUG) { const dc = createCanvas(W, H * 2); const g = dc.getContext("2d"); g.drawImage(c, 0, 0); const im = g.getImageData(0, H, W, H); for (let i = 0; i < W * H; i++) { const q = lab[i]; const col = q < 0 ? [255, 0, 255] : cen[q]; im.data[i * 4] = col[0]; im.data[i * 4 + 1] = col[1]; im.data[i * 4 + 2] = col[2]; im.data[i * 4 + 3] = 255; } g.putImageData(im, 0, H); require_fs().writeFileSync(process.env.KOBO_LOOK_DEBUG + "/look_" + (globalThis.__lookN = (globalThis.__lookN || 0) + 1) + ".png", dc.toBuffer("image/png")); }
  const cnt = new Array(K).fill(0), cIn = new Array(K).fill(0), cMar = new Array(K).fill(0);
  for (let i = 0; i < W * H; i++) { const q = lab[i]; if (q < 0) continue; cnt[q]++; if (inLine[i]) cIn[q]++; if (isMargin((i / W) | 0)) cMar[q]++; }
  // stable pixels are fewer in the margins of a hand-held shot; compare densities among stable pixels
  let stIn = 0, stMar = 0; for (let i = 0; i < W * H; i++) if (stable[i]) { if (inLine[i]) stIn++; if (isMargin((i / W) | 0)) stMar++; }
  const conc = cen.map((_, q) => (cIn[q] / Math.max(1, stIn)) / (cMar[q] / Math.max(1, stMar) + 0.004));

  // ---- boxes / bands: one colour filling most of a rectangle that holds a text row
  const boxes = [];
  for (let q = 0; q < K; q++) {
    // a band with a slight gradient comes out as two near colours: take them as one
    const same = (r) => r >= 0 && (r === q || Math.hypot(cen[r][0] - cen[q][0], cen[r][1] - cen[q][1], cen[r][2] - cen[q][2]) < 45);
    if (cIn.reduce((sm, v, r) => sm + (same(r) ? v : 0), 0) < 0.15 * inN) continue;
    // biggest connected component of this colour that touches the text rows
    const seen = new Uint8Array(W * H); let best = null;
    for (let s0 = 0; s0 < W * H; s0++) {
      if (seen[s0] || !same(lab[s0]) || !inLine[s0]) continue;
      const st = [s0]; seen[s0] = 1; let n = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
      while (st.length) { const i = st.pop(); n++; const x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const j of [i - 1, i + 1, i - W, i + W]) { if (j < 0 || j >= W * H || seen[j] || !same(lab[j])) continue; if ((j === i - 1 && x === 0) || (j === i + 1 && x === W - 1)) continue; seen[j] = 1; st.push(j); } }
      if (!best || n > best.n) best = { n, x0, y0, x1, y1 };
    }
    if (!best) continue;
    const bw = best.x1 - best.x0 + 1, bh = best.y1 - best.y0 + 1;
    // letters cut holes in a box; count the box's pixels plus pixels of other colours enclosed by it (rows between its first and last pixel)
    let encl = 0; for (let y = best.y0; y <= best.y1; y++) { let f = -1, l = -1; for (let x = best.x0; x <= best.x1; x++) if (same(lab[y * W + x])) { if (f < 0) f = x; l = x; } if (f >= 0) encl += l - f + 1; }
    const fillRatio = best.n / (bw * bh), enclRatio = encl / (bw * bh);
    // straight sides: a box has its colour along all four edges (a thick outline or a jacket does not)
    const side = (xa, xb, ya, yb) => { let n = 0, t = 0; for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) { t++; if (same(lab[y * W + x])) n++; } return n / Math.max(1, t); };
    const e3 = 2;
    const sides = Math.min(side(best.x0, best.x1, best.y0, best.y0 + e3), side(best.x0, best.x1, best.y1 - e3, best.y1), side(best.x0, best.x0 + e3, best.y0, best.y1), side(best.x1 - e3, best.x1, best.y0, best.y1));
    let sl = 0, sl2 = 0, sn = 0; for (let y = best.y0; y <= best.y1; y += 2) for (let x = best.x0; x <= best.x1; x += 2) { const i = y * W + x; if (!same(lab[i])) continue; const l = lumOf([a[i * 4], a[i * 4 + 1], a[i * 4 + 2]]); sl += l; sl2 += l * l; sn++; }
    const sdL = sn ? Math.sqrt(Math.max(0, sl2 / sn - (sl / sn) ** 2)) : 99;
    // the text must sit in the box: most of the OCR line boxes inside it
    let inBoxN = 0, lineN = 0; for (const l of lines) { const ax = Math.max(l.x0, best.x0), bx = Math.min(l.x1, best.x1 + 1), ay = Math.max(l.y0, best.y0), by = Math.min(l.y1, best.y1 + 1); inBoxN += Math.max(0, bx - ax) * Math.max(0, by - ay); lineN += (l.x1 - l.x0) * (l.y1 - l.y0); }
    const inOk = inBoxN >= 0.6 * lineN;
    const flat = inOk && bw > 1.5 * lineH && bh >= 0.9 * lineH && bh < 3.2 * lineH * Math.max(1, lines.length) && enclRatio > 0.8 && fillRatio > 0.42 && sides >= 0.6 && sdL <= 22;
    if (process.env.KOBO_BOX_DEBUG) console.error("box?", hex(cen[q]), JSON.stringify({ W, H, bw, bh, lineH: +lineH.toFixed(1), fillRatio: +fillRatio.toFixed(2), enclRatio: +enclRatio.toFixed(2), sides: +sides.toFixed(2), sdL: +sdL.toFixed(1), inBox: +(inBoxN / lineN).toFixed(2), flat }));
    // a see-through band joins things of its colour behind it (a purple toy behind a purple band), so its blob is not a
    // rectangle: find it by profiles instead. Rows where the colour fills most of the width, as one run through the
    // text rows (letters take part of those rows); then the columns where it fills those rows.
    if (!flat && sdL <= 22) {
      const rowF = new Float32Array(H); for (let y = 0; y < H; y++) { let n = 0; for (let x = 0; x < W; x++) if (same(lab[y * W + x])) n++; rowF[y] = n / W; }
      const mid = Math.round((ly0 + ly1) / 2);
      if (rowF[mid] >= 0.3) {
        let r0 = mid, r1 = mid; while (r0 > 0 && rowF[r0 - 1] >= 0.3) r0--; while (r1 < H - 1 && rowF[r1 + 1] >= 0.3) r1++;
        const colF = new Float32Array(W); for (let x = 0; x < W; x++) { let n = 0; for (let y = r0; y <= r1; y++) if (same(lab[y * W + x])) n++; colF[x] = n / (r1 - r0 + 1); }
        let c0 = 0, c1 = W - 1; while (c0 < W && colF[c0] < 0.5) c0++; while (c1 > c0 && colF[c1] < 0.5) c1--;
        const bh2 = r1 - r0 + 1, bw2 = c1 - c0 + 1; let n2 = 0; for (let y = r0; y <= r1; y++) for (let x = c0; x <= c1; x++) if (same(lab[y * W + x])) n2++;
        // the band edges are straight: the top and bottom rows of the run are mostly the colour across [c0, c1]
        const edgeRow = (y) => { let n = 0; for (let x = c0; x <= c1; x++) if (same(lab[y * W + x])) n++; return n / bw2; };
        const ok2 = bh2 >= 0.9 * lineH && bh2 < 3.2 * lineH * Math.max(1, lines.length) && bw2 > 2 * lineH && n2 / (bw2 * bh2) > 0.45 && Math.min(edgeRow(Math.min(H - 1, r0 + 1)), edgeRow(Math.max(0, r1 - 1))) > 0.6 && ly0 >= r0 - 2 && ly1 <= r1 + 2;
        if (process.env.KOBO_BOX_DEBUG) console.error('band?', hex(cen[q]), JSON.stringify({ r0, r1, c0, c1, fill: +(n2 / (bw2 * bh2)).toFixed(2), top: +edgeRow(Math.min(H - 1, r0 + 1)).toFixed(2), bot: +edgeRow(Math.max(0, r1 - 1)).toFixed(2), ok2 }));
        if (ok2) { boxes.push({ color: hex(cen[q]), q, x0: c0, y0: r0, x1: c1 + 1, y1: r1 + 1, fill_ratio: +(n2 / (bw2 * bh2)).toFixed(2), see_through: true }); continue; }
      }
    }
    if (flat) boxes.push({ color: hex(cen[q]), q, x0: best.x0, y0: best.y0, x1: best.x1 + 1, y1: best.y1 + 1, fill_ratio: +fillRatio.toFixed(2) });
  }
  // ---- letter colours: packed into the text rows (inside a box: any colour other than the box's)
  const boxQ = new Set(); for (const b of boxes) for (let r = 0; r < K; r++) if (r === b.q || Math.hypot(cen[r][0] - cen[b.q][0], cen[r][1] - cen[b.q][1], cen[r][2] - cen[b.q][2]) < 45) boxQ.add(r);
  const inBox = (i) => { const x = i % W, y = (i / W) | 0; return boxes.some(bx => x >= bx.x0 && x < bx.x1 && y >= bx.y0 && y < bx.y1); };
  let cand = [];
  for (let q = 0; q < K; q++) {
    if (boxQ.has(q)) continue;
    let nBox = 0; if (boxes.length) for (let i = 0; i < W * H; i++) if (lab[i] === q && inBox(i)) nBox++;
    const packed = conc[q] >= 2.2 || (boxes.length && nBox > 0.5 * cnt[q]);
    if (packed && cIn[q] >= 0.015 * inN) cand.push(q);
  }
  if (!cand.length) { const q = conc.indexOf(Math.max(...conc.filter((_, x) => !boxQ.has(x)))); if (q >= 0) cand = [q]; }
  // neighbours: for each candidate, the labels next to its boundary pixels
  const nb = cen.map(() => new Array(K + 1).fill(0));
  for (let i = 0; i < W * H; i++) {
    const q = lab[i]; if (q < 0 || !cand.includes(q)) continue; const x = i % W;
    for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i - W, i + W]) { if (j < 0 || j >= W * H) continue; const r = lab[j]; if (r === q) continue; nb[q][r < 0 ? K : r]++; }
  }
  const nMax = Math.max(...cand.map(q => cIn[q]));
  // layers, peeled from the background inwards: the colour that touches the background most (in a ring 2-4 px out; the
  // 1 px next to it is an anti-aliased mix) is the outermost layer (outer outline, glow, shadow); take it away and repeat.
  // What is left is the fill (a thick outline is outside the fill even when it has more pixels).
  const layers = cand.filter(q => cIn[q] >= 0.12 * nMax);
  const peeled = [];
  const bgTouch = (q, gone) => { const m = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) if (lab[i] === q) m[i] = 1; const d = distanceFrom(m, W, H); let o = 0, t = 0; for (let i = 0; i < W * H; i++) { if (d[i] < 2 || d[i] > 4 || !((((i / W) | 0) >= ly0 - gapM) && (((i / W) | 0) < ly1 + gapM))) continue; const r = lab[i]; t++; if (r < 0 || boxQ.has(r) || !layers.includes(r) || gone.includes(r)) o++; } return t ? o / t : 1; };
  const ranked = [];
  while (layers.filter(q => !peeled.includes(q)).length > 1) {
    const left = layers.filter(q => !peeled.includes(q)).map(q => ({ q, touch: bgTouch(q, peeled), n: cIn[q] }));
    left.sort((x, y) => y.touch - x.touch);
    // the last two: a fill with no outline touches the background as much as a background colour caught in the rows;
    // when they touch about the same, the one with more of the rows is the fill
    if (left.length === 2 && left[0].touch - left[1].touch < 0.15 && left[0].n > left[1].n) left.reverse();
    ranked.push({ ...left[0], layer: peeled.length }); peeled.push(left[0].q);
  }
  let fillQ = layers.find(q => !peeled.includes(q)) ?? cand[0];
  // a soft glow or shadow is mostly counted as background, so a fill without a hard outline looks like an outer layer:
  // when the last layer is small and the biggest layer touched the background all round, the biggest is the fill
  { const big = ranked.reduce((x, y) => (y.n > x.n ? y : x), { n: 0 });
    if (big.q != null && cIn[fillQ] < 0.5 * big.n && big.touch >= 0.75) { peeled.splice(peeled.indexOf(big.q), 1); peeled.push(fillQ); ranked.splice(ranked.indexOf(big), 1); ranked.push({ q: fillQ, touch: 1, n: cIn[fillQ], layer: -1 }); fillQ = big.q; } }
  ranked.push({ q: fillQ, touch: 0, n: cIn[fillQ], layer: peeled.length });
  const fill = cen[fillQ];
  // edge = the layer right outside the fill (if it differs enough from the fill); the one outside that, if any, is a second outline
  const diff = (c1, c2) => Math.abs(lumOf(c1) - lumOf(c2)) + Math.sqrt((c1[0] - c2[0]) ** 2 + (c1[1] - c2[1]) ** 2 + (c1[2] - c2[2]) ** 2);
  const outer = [...peeled].reverse().filter(q => diff(cen[q], fill) > 70);
  const edgeQ = outer[0];
  const edge = edgeQ != null ? cen[edgeQ] : null;
  const edge2 = outer[1] != null ? cen[outer[1]] : null;

  // fill mask, its gradient, and its stroke features
  const fm = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) if (lab[i] === fillQ && (inLine[i] || inBox(i) || (((i / W) | 0) >= ly0 - 4 && ((i / W) | 0) < ly1 + 4))) fm[i] = 1;
  const ys = []; for (let i = 0; i < W * H; i++) if (fm[i]) ys.push((i / W) | 0);
  ys.sort((x, y) => x - y);
  const yTop = ys[Math.floor(ys.length * 0.3)] ?? 0, yBot = ys[Math.floor(ys.length * 0.7)] ?? H;
  const top = [0, 0, 0, 0], bot = [0, 0, 0, 0];
  for (let i = 0; i < W * H; i++) if (fm[i]) { const y = (i / W) | 0; const t = y <= yTop ? top : y >= yBot ? bot : null; if (t) { t[0] += a[i * 4]; t[1] += a[i * 4 + 1]; t[2] += a[i * 4 + 2]; t[3]++; } }
  let per = 0; for (let i = 0; i < W * H; i++) if (fm[i]) { const x = i % W; if ((x > 0 && !fm[i - 1]) || (x < W - 1 && !fm[i + 1])) per++; }
  const lineHf = (ys.length ? ys[ys.length - 1] - ys[0] + 1 : lineH) / Math.max(1, lines.length);

  // edge: outline (a sharp band of one colour) or glow (fades out with distance)
  const dist = distanceFrom(fm, W, H);
  let edgeInfo = { kind: 'none' };
  if (edge) {
    const prof = []; const R = Math.max(6, Math.round(0.45 * lineH));
    for (let d = 1; d <= R; d++) { let n = 0, e = 0; for (let i = 0; i < W * H; i++) { if (dist[i] <= d - 1 || dist[i] > d || lab[i] < 0) continue; n++; if (d2(a, i, edge) < 50 * 50) e++; } prof.push(n ? e / n : 0); }
    const peak = Math.max(...prof); const thick = prof.filter(p => p >= 0.5 * peak).length;
    let fall = prof.findIndex((p, j) => j > prof.indexOf(peak) && p < 0.25 * peak); if (fall < 0) fall = R;
    const soft = fall - prof.indexOf(peak) > Math.max(3, 0.7 * thick);
    edgeInfo = { kind: soft ? 'glow' : 'outline', color: hex(edge), width_em: +((thick / k) / (lineHf / k)).toFixed(3), reach_em: +(fall / lineHf).toFixed(3), profile: prof.map(p => +p.toFixed(2)) };
    // an outline goes all round the letters; a drop shadow is on one side: look 2-3 px out from the fill's edge in four
    // directions, and at the offset of the edge colour's pixels from the fill's
    const off = Math.max(2, Math.round(0.04 * lineHf)); const cov = { l: [0, 0], r: [0, 0], u: [0, 0], d: [0, 0] };
    let fx = 0, fy = 0, fn = 0, ex = 0, ey = 0, en = 0;
    for (let i = 0; i < W * H; i++) {
      const x = i % W, y = (i / W) | 0;
      if (fm[i]) { fx += x; fy += y; fn++;
        for (const [key, dx, dy] of [['l', -1, 0], ['r', 1, 0], ['u', 0, -1], ['d', 0, 1]]) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= W || Y >= H || fm[Y * W + X]) continue; const X2 = x + dx * off, Y2 = y + dy * off; if (X2 < 0 || Y2 < 0 || X2 >= W || Y2 >= H) continue; cov[key][1]++; if (lab[Y2 * W + X2] === edgeQ) cov[key][0]++; } }
      else if (lab[i] === edgeQ && dist[i] <= Math.max(3, 0.25 * lineHf)) { ex += x; ey += y; en++; }
    }
    const c4 = Object.fromEntries(Object.entries(cov).map(([kk, [n, t]]) => [kk, t ? n / t : 0]));
    const lo = Math.min(c4.l, c4.u), hi = Math.max(c4.r, c4.d);
    if (!soft && hi > 0.3 && lo < 0.75 * hi && fn && en) edgeInfo = { kind: 'shadow', color: hex(edge), dx_em: +(((ex / en) - (fx / fn)) / lineHf).toFixed(3), dy_em: +(((ey / en) - (fy / fn)) / lineHf).toFixed(3), sides: Object.fromEntries(Object.entries(c4).map(([kk, v]) => [kk, +v.toFixed(2)])) };
    else edgeInfo.sides = Object.fromEntries(Object.entries(c4).map(([kk, v]) => [kk, +v.toFixed(2)]));
  }
  // shadow / dark glow against the frame before (or after) it: how much darker, how far out, which way
  let shadow = null;
  if (b && !boxes.length) {
    const bands = []; let sx = 0, sy = 0, sw = 0, lx = 0, ly = 0, ln = 0;
    for (let i = 0; i < W * H; i++) if (fm[i]) { lx += i % W; ly += (i / W) | 0; ln++; }
    for (const de of [0.05, 0.1, 0.2, 0.3]) {
      const lo = de * lineHf * 0.5, hi = de * lineHf; let s = 0, n = 0;
      for (let i = 0; i < W * H; i++) { if (dist[i] <= lo || dist[i] > hi || lab[i] === fillQ || (edgeQ != null && lab[i] === edgeQ) || boxQ.size && inBox(i)) continue; const dl = lumOf([b[i * 4], b[i * 4 + 1], b[i * 4 + 2]]) - lumOf([a[i * 4], a[i * 4 + 1], a[i * 4 + 2]]); s += dl; n++; if (dl > 12) { sx += (i % W) * dl; sy += ((i / W) | 0) * dl; sw += dl; } }
      bands.push({ at_em: de, darker: n ? +(s / n).toFixed(1) : null });
    }
    if (ln && sw) shadow = { bands, dx_em: +(((sx / sw) - lx / ln) / lineHf).toFixed(3), dy_em: +(((sy / sw) - ly / ln) / lineHf).toFixed(3) };
    else shadow = { bands };
  }
  // ink extent of the fill colour over all stable pixels (letters OCR dropped still count), as before
  const colN = new Uint32Array(W), rowN = new Uint32Array(H);
  // only in the text rows: the same colour elsewhere in the crop (white road markings beside white letters) is not ink
  { const ya = Math.max(0, Math.floor(ly0 - 0.25 * lineH)), yb = Math.min(H, Math.ceil(ly1 + 0.25 * lineH)); for (let i = ya * W; i < yb * W; i++) if (lab[i] === fillQ) colN[i % W]++; }
  const th = Math.max(2, 0.04 * lineHf), gap = Math.max(4, Math.round(1.0 * lineHf));
  const lx0 = Math.min(...lines.map(l => l.x0)), lx1 = Math.max(...lines.map(l => l.x1));
  let ix0 = Math.max(0, lx0), ix1 = Math.min(W, lx1);
  { let s = ix0, e = ix1 - 1; while (s < e && colN[s] < th) s++; while (e > s && colN[e] < th) e--; if (e > s) { ix0 = s; ix1 = e + 1; } }
  const anyNear = (from, dir) => { for (let k2 = 0; k2 < gap; k2++) { const x = from + dir * k2; if (x < 0 || x >= W) return false; if (colN[x] >= th) return true; } return false; };
  while (ix0 > 0 && anyNear(ix0 - 1, -1)) ix0--;
  while (ix1 < W && anyNear(ix1, 1)) ix1++;
  while (ix0 < ix1 && colN[ix0] < th) ix0++; while (ix1 > ix0 && colN[ix1 - 1] < th) ix1--;
  for (let i = 0; i < W * H; i++) { const x = i % W; if (x >= ix0 && x < ix1 && lab[i] === fillQ) rowN[(i / W) | 0]++; }
  let iy0 = Math.max(0, ly0 - gapM), iy1 = Math.min(H, ly1 + gapM); while (iy0 < iy1 && rowN[iy0] < th) iy0++; while (iy1 > iy0 && rowN[iy1 - 1] < th) iy1--;
  const font = guessFont(strokeFeatures(fm, W, H, lineHf), lineHf);
  return {
    fill: hex(fill), fill_top: top[3] ? hex(top.slice(0, 3).map(v => v / top[3])) : hex(fill), fill_bottom: bot[3] ? hex(bot.slice(0, 3).map(v => v / bot[3])) : hex(fill),
    edge: edge ? hex(edge) : null, edge_em: edge ? +((cIn[edgeQ] + 0) / Math.max(1, per) * 2 / lineHf).toFixed(3) : 0, edge_kind: edgeInfo.kind, edge_detail: edgeInfo,
    boxes: boxes.map(({ q, ...x }) => x), shadow, font, layers: ranked.map(r => ({ color: hex(cen[r.q]), touch: +r.touch.toFixed(2), share: +(r.n / Math.max(1, inN)).toFixed(2) })), edge2: edge2 ? hex(edge2) : null,
    clusters: cen.map((cc, q) => ({ color: hex(cc), in_rows: +(cIn[q] / Math.max(1, inN)).toFixed(2), packed: +conc[q].toFixed(1), role: q === fillQ ? 'fill' : q === edgeQ && edge ? 'edge' : boxQ.has(q) ? 'box' : cand.includes(q) ? 'letter?' : 'bg' })),
    ink_px: { x0: ix0, y0: iy0, x1: ix1, y1: iy1 }
  };
}
