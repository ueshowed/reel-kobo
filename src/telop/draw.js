// Telop drawing with Skia (@napi-rs/canvas). Port of the GDI+ renderer that the telop quality review was done on.
// Kinds: outline (gradient fill + inner/outer edge + shadows/glow), plain (fill + shadows; {braces} = emphasis),
// label (fill + edge), band (full-width bar with text), box (text on a rounded box; optional gradient letters),
// dual (a caption + a small translation line under it), tag (name tag with a small flag).
// Sizes are in 1080-wide canvas px times k (k = 2 for a 4K canvas). PNGs are cropped to the ink plus a margin;
// "plain" keeps the em box of a kanji vertically, so captions share one baseline.
import { createCanvas } from '@napi-rs/canvas';
import fs from 'node:fs';
import path from 'node:path';
import { useFont, setFont } from './fonts.js';
import { homeDir } from '../knowledge.js';

const REF = '漢';   // a kanji: its em box is the line box
export function rgba(hex, mul = 1) {
  const h = String(hex).replace('#', '');
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  const a = (h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1) * mul;
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, a)).toFixed(4)})`;
}
const num = (o, k, d = 0) => (o && o[k] != null ? +o[k] : d);
// GDI+ soft shadow = down/up scaling by max(2, radius); a Gaussian of 0.55 x radius came closest (0.35-0.65 tried,
// 22 styles compared with the GDI+ renders: the difference hardly moves, it is mostly sub-pixel glyph placement)
const BLUR_K = +(process.env.REEL_KOBO_BLUR_K || 0.55);
const sigmaOf = (radius) => (radius < 1 ? 0 : radius * BLUR_K);

function metrics(ctx) {
  const m = ctx.measureText(REF);
  return { asc: m.actualBoundingBoxAscent, desc: m.actualBoundingBoxDescent, fasc: m.fontBoundingBoxAscent, fdesc: m.fontBoundingBoxDescent };
}
function widthOf(ctx, s, trk, em) {
  if (!trk) return ctx.measureText(s).width;
  let w = 0; for (const ch of [...s]) w += ctx.measureText(ch).width;
  return w + trk * em * Math.max(0, [...s].length - 1);
}
function textOp(ctx, op, s, x, y, trk, em) {
  if (!trk) { ctx[op](s, x, y); return; }
  for (const ch of [...s]) { ctx[op](ch, x, y); x += ctx.measureText(ch).width + trk * em; }
}
// ink bounds of a drawing done in layout coordinates (scan of the alpha channel)
function inkBounds(w, h, ox, oy, draw) {
  const c = createCanvas(Math.max(1, Math.ceil(w)), Math.max(1, Math.ceil(h))); const g = c.getContext('2d');
  g.translate(ox, oy); draw(g);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  let l = c.width, t = c.height, r = -1, b = -1;
  for (let y = 0; y < c.height; y++) { const row = y * c.width * 4; for (let x = 0; x < c.width; x++) if (d[row + x * 4 + 3] > 0) { if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y; } }
  if (r < 0) return { left: 0, top: 0, right: 1, bottom: 1 };
  return { left: l - ox, top: t - oy, right: r + 1 - ox, bottom: b + 1 - oy };
}
function shadowPad(list, em) {
  let m = 0; for (const s of list || []) m = Math.max(m, (num(s, 'blur') * 2 + Math.max(Math.abs(num(s, 'dx')), Math.abs(num(s, 'dy'))) + num(s, 'spread') / 2) * em);
  return m;
}
// shadows: [{ color, alpha, blur, dx, dy, spread }] (em), back to front, under the letters
function drawShadows(g, W, H, em, list, basePen, paint) {
  for (const s of list || []) {
    const a = num(s, 'alpha', 1); if (a <= 0) continue;
    const c = createCanvas(W, H); const sg = c.getContext('2d');
    sg.translate(num(s, 'dx') * em, num(s, 'dy') * em);
    const col = rgba(s.color, a);
    sg.fillStyle = col; paint(sg, 'fillText');
    const pw = basePen + num(s, 'spread') * em;
    if (pw > 0.5) { sg.strokeStyle = col; sg.lineWidth = pw; sg.lineJoin = 'round'; paint(sg, 'strokeText'); }
    const sig = sigmaOf(num(s, 'blur') * em);
    g.save(); if (sig > 0) g.filter = `blur(${sig.toFixed(2)}px)`; g.drawImage(c, 0, 0); g.restore();
  }
}
// Fill see-through pin-holes enclosed by ink (not touching the border): blobs up to maxArea px, or thinner than maxThin px
// (a counter inside a heavy kanji that the edge pen almost covers). Same idea as the GDI+ renderer's Fill-Small + hole fill.
function closeHoles(c, maxArea, maxThin, hex, thr = 250) {
  const g = c.getContext('2d'); const W = c.width, H = c.height;
  const img = g.getImageData(0, 0, W, H); const d = img.data; const n = W * H;
  const lab = new Uint8Array(n); const q = new Int32Array(n);
  const cr = parseInt(hex.slice(1, 3), 16), cg = parseInt(hex.slice(3, 5), 16), cb = parseInt(hex.slice(5, 7), 16);
  let filled = 0;
  for (let s = 0; s < n; s++) {
    if (lab[s] || d[s * 4 + 3] >= thr) continue;
    let head = 0, tail = 0; q[tail++] = s; lab[s] = 1; let border = false; let x0 = W, x1 = 0, y0 = H, y1 = 0;
    while (head < tail) {
      const p = q[head++]; const x = p % W, y = (p / W) | 0;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) border = true;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && !lab[p - 1] && d[(p - 1) * 4 + 3] < thr) { lab[p - 1] = 1; q[tail++] = p - 1; }
      if (x < W - 1 && !lab[p + 1] && d[(p + 1) * 4 + 3] < thr) { lab[p + 1] = 1; q[tail++] = p + 1; }
      if (y > 0 && !lab[p - W] && d[(p - W) * 4 + 3] < thr) { lab[p - W] = 1; q[tail++] = p - W; }
      if (y < H - 1 && !lab[p + W] && d[(p + W) * 4 + 3] < thr) { lab[p + W] = 1; q[tail++] = p + W; }
    }
    if (border) continue;
    if (tail > maxArea && Math.min(x1 - x0 + 1, y1 - y0 + 1) > maxThin) continue;
    for (let i = 0; i < tail; i++) {
      const p = q[i] * 4; const fa = d[p + 3] / 255;
      d[p] = Math.round(d[p] * fa + cr * (1 - fa)); d[p + 1] = Math.round(d[p + 1] * fa + cg * (1 - fa)); d[p + 2] = Math.round(d[p + 2] * fa + cb * (1 - fa)); d[p + 3] = 255;
      filled++;
    }
  }
  if (filled) g.putImageData(img, 0, 0);
  return filled;
}
function lineGradient(g, top, bot, st) {
  const gr = g.createLinearGradient(0, top - 1, 0, bot + 1);
  if (st.stops) for (const [p, c] of st.stops) gr.addColorStop(Math.max(0, Math.min(1, +p)), rgba(c));
  else { const s = +st.split; gr.addColorStop(0, rgba(st.top1)); gr.addColorStop(s, rgba(st.top2)); gr.addColorStop(Math.min(0.999, s + 0.002), rgba(st.bot1)); gr.addColorStop(1, rgba(st.bot2)); }
  return gr;
}

// ---------------------------------------------------------------- colored words in any kind
// "<g>金</g>" / "<p>話題の言葉</p>" / "<red>…</red>" etc. Your own tags (a school / brand color: "<a>…</a>") go in
// ~/.reel-kobo/config.json as { "word_colors": { "a": { "fill": "#3B1E8F", "edge": "#FFFFFF" } } }; a style may also carry word_colors.
const BASE_WORD_COLORS = {
  g: { fill: '#E0A92E', edge: '#3A2200' }, p: { fill: '#FF4FA3', edge: '#000000' },
  red: { fill: '#E60012', edge: '#FFFFFF' }, orange: { fill: '#F08300', edge: '#FFFFFF' }, green: { fill: '#00653B', edge: '#FFFFFF' },
  navy: { fill: '#0B2A6E', edge: '#FFFFFF' }, purple: { fill: '#3B1E8F', edge: '#FFFFFF' }, wine: { fill: '#8E1630', edge: '#FFFFFF' }
};
function userWordColors() {
  try { return JSON.parse(fs.readFileSync(path.join(homeDir(), 'config.json'), 'utf8')).word_colors || {}; } catch { return {}; }
}
const WORD_COLORS = { ...BASE_WORD_COLORS, ...userWordColors() };
const stripTags = (s) => String(s).replace(/<\/?[a-z]+>/g, '');
// colored runs of one raw line, with their x offset from the line start (same advance as textOp)
function colorRuns(raw, ctx, trk, em) {
  const out = []; let prefix = '';
  for (const m of String(raw).matchAll(/<([a-z]+)>([^<]*)<\/\1>|[^<]+/g)) {
    const s = m[1] ? m[2] : m[0];
    if (m[1] && s) out.push({ s, c: m[1], dx: prefix ? widthOf(ctx, prefix, trk, em) + trk * em : 0 });
    prefix += s;
  }
  return out;
}
// edge first (under the letters of the whole line), then the color fill (over them)
function colorEdges(g, runs, x, base, WC, ew, trk, em) {
  if (!(ew > 0)) return;
  g.lineJoin = 'round';
  for (const r of runs) { const wc = WC[r.c] || WC.purple; g.strokeStyle = rgba(wc.edge); g.lineWidth = ew; textOp(g, 'strokeText', r.s, x + r.dx, base, trk, em); }
}
function colorFills(g, runs, x, base, WC, trk, em) {
  for (const r of runs) { const wc = WC[r.c] || WC.purple; g.fillStyle = rgba(wc.fill); textOp(g, 'fillText', r.s, x + r.dx, base, trk, em); }
}

// ---------------------------------------------------------------- outline
function renderOutline(text, st, k) {
  const f = useFont(st.font);
  const mc = createCanvas(8, 8).getContext('2d');
  let em = st.size * k; setFont(mc, f, em);
  const raw = String(text).split('\n'); const lines = raw.map(stripTags); const trk = num(st, 'tracking');
  const WC = Object.assign({}, WORD_COLORS, st.word_colors || {});
  const maxW = num(st, 'max_width', 0.94) * 1080 * k;
  const wmax = Math.max(...lines.map(l => widthOf(mc, l, trk, em)));
  const outerW = (num(st, 'stroke_width') + 2 * num(st, 'outer_width')) * em;
  if (wmax + outerW > maxW) { em = em * (maxW - outerW) / wmax; setFont(mc, f, em); }
  const innerPen = num(st, 'stroke_width') * em * 2, outerPen = innerPen + 2 * num(st, 'outer_width') * em;
  const M = metrics(mc); const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const L = lines.map((s, i) => { const w = widthOf(mc, s, trk, em); return { s, x: -w / 2, base: M.asc + i * pitch, runs: colorRuns(raw[i], mc, trk, em) }; });   // baseline of line 0 = ascent (cell-top origin as in GDI+)
  const paint = (g, op) => { setFont(g, f, em); for (const l of L) textOp(g, op, l.s, l.x, l.base, trk, em); };
  const lw = Math.max(...L.map(l => -l.x * 2)) + 4 * em, lh = lines.length * pitch + 4 * em;
  const b = inkBounds(lw, lh, lw / 2, 2 * em, (g) => { g.fillStyle = '#000'; paint(g, 'fillText'); });
  const shList = st.shadows || [];
  const sdx = num(st, 'shadow_dx');
  const pad = Math.trunc(outerPen / 2 + num(st, 'shadow_blur') * em + Math.abs(num(st, 'shadow_dy')) * em + Math.abs(sdx) * em + shadowPad(shList, em) + 6);
  const W = Math.ceil(b.right - b.left) + 2 * pad, H = Math.ceil(b.bottom - b.top) + 2 * pad;
  const dx = pad - b.left, dy = pad - b.top;
  const out = createCanvas(W, H); const g = out.getContext('2d');
  const at = (gg, op) => { gg.save(); gg.translate(dx, dy); paint(gg, op); gg.restore(); };
  if (shList.length) drawShadows(g, W, H, em, shList, outerPen, at);
  else if (num(st, 'shadow_alpha') > 0) drawShadows(g, W, H, em, [{ color: st.shadow_color, alpha: st.shadow_alpha, blur: st.shadow_blur, dx: sdx, dy: st.shadow_dy }], outerPen, at);
  // letters on their own layer (pin-holes are found without the shadow under them)
  const tl = createCanvas(W, H); const t = tl.getContext('2d'); t.lineJoin = 'round';
  if (outerPen > 0.5) { t.strokeStyle = rgba(st.outer || st.stroke); t.lineWidth = outerPen; at(t, 'strokeText'); t.fillStyle = rgba(st.outer || st.stroke); at(t, 'fillText'); }
  if (innerPen > 0.5) { t.strokeStyle = rgba(st.stroke); t.lineWidth = innerPen; at(t, 'strokeText'); }
  for (const l of L) {
    const top = l.base - M.asc + dy, bot = l.base + M.desc + dy;
    t.save(); t.translate(dx, dy); setFont(t, f, em);
    colorEdges(t, l.runs, l.x, l.base, WC, num(st, 'word_edge', 0.08) * em, trk, em);
    t.fillStyle = lineGradient(t, top - dy, bot - dy, st); textOp(t, 'fillText', l.s, l.x, l.base, trk, em);
    colorFills(t, l.runs, l.x, l.base, WC, trk, em);
    if (st.gloss) {
      const gr = t.createLinearGradient(0, top - dy - 1, 0, bot - dy + 1);
      for (const [p, a] of st.gloss) gr.addColorStop(+p, `rgba(255,255,255,${(+a).toFixed(4)})`);
      t.fillStyle = gr; textOp(t, 'fillText', l.s, l.x, l.base, trk, em);
    }
    t.restore();
  }
  const hole = num(st, 'close_holes');
  if (hole > 0 && innerPen > 0.5) closeHoles(tl, Math.max(4, Math.pow(hole * em, 2)), innerPen * 0.2 + 1, (outerPen > innerPen + 0.5 ? (st.outer || st.stroke) : st.stroke).slice(0, 7));
  g.drawImage(tl, 0, 0);
  return slanted(out, num(st, 'slant'));
}
// Italic look (st.slant, e.g. 0.18): shear the finished telop (letters, edge and shadow together), top to the right.
function slanted(c, s) {
  if (!s) return c;
  const ext = Math.ceil(Math.abs(s) * c.height);
  const o = createCanvas(c.width + ext, c.height); const g = o.getContext('2d');
  g.setTransform(1, 0, -s, 1, s > 0 ? ext : 0, 0); g.drawImage(c, 0, 0);
  return o;
}

// ---------------------------------------------------------------- plain (+ {emphasis})
// "<purple>A大学</purple>" in a plain caption: the word gets its own fill color + a thin edge (tags: BASE_WORD_COLORS + config word_colors)
function renderColored(text, st, k) {
  const f = useFont(st.font); const em = st.size * k;
  const WC = Object.assign({}, WORD_COLORS, st.word_colors || {});   // p: the topic word in the question (「<p>恋愛</p>」, 2026-12-04)
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em); const M = metrics(mc);
  const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const runs = []; let y = M.asc;
  String(text).split('\n').forEach((ln) => {
    const parts = [...ln.matchAll(/<([a-z]+)>([^<]*)<\/\1>|[^<]+/g)].map(m => (m[1] ? { s: m[2], c: m[1] } : { s: m[0], c: null }));
    let w = 0; for (const r of parts) w += mc.measureText(r.s).width;
    let x = -w / 2; for (const r of parts) { runs.push({ ...r, x, base: y }); x += mc.measureText(r.s).width; }
    y += pitch;
  });
  const paint = (g, op, which) => { setFont(g, f, em); for (const r of runs) { if (which === 'n' && r.c || which && which !== 'n' && r.c !== which) continue; g[op](r.s, r.x, r.base); } };
  const lw = Math.max(...runs.map(r => Math.abs(r.x) * 2 + mc.measureText(r.s).width * 2)) + 4 * em, lh = y + 4 * em;
  const b = inkBounds(lw, lh, lw / 2, 2 * em, (g) => { g.fillStyle = '#000'; paint(g, 'fillText'); });
  const top = 0, bot = M.asc + M.desc + (y / pitch - 1) * pitch;
  const edgeW = num(st, 'edge_width') * em, cEdge = num(st, 'word_edge', 0.09) * em;
  const shList = st.shadows || [];
  const pad = Math.trunc(Math.max(edgeW, cEdge) + shadowPad(shList, em) + 6);
  const W = Math.ceil(b.right - b.left) + 2 * pad, H = Math.ceil(Math.max(bot, b.bottom) - Math.min(top, b.top)) + 2 * pad;
  const dx = pad - b.left, dy = pad - Math.min(top, b.top);
  const out = createCanvas(W, H); const g = out.getContext('2d'); g.lineJoin = 'round';
  const at = (gg, op, which) => { gg.save(); gg.translate(dx, dy); paint(gg, op, which); gg.restore(); };
  if (shList.length) drawShadows(g, W, H, em, shList, Math.max(edgeW, cEdge), (gg, op) => at(gg, op));
  if (edgeW > 0) { g.strokeStyle = rgba(st.edge_color); g.lineWidth = edgeW; at(g, 'strokeText', 'n'); }
  for (const c of new Set(runs.filter(r => r.c).map(r => r.c))) { const wc = WC[c] || WC.purple; g.strokeStyle = rgba(wc.edge); g.lineWidth = cEdge; at(g, 'strokeText', c); }
  g.fillStyle = rgba(st.fill); at(g, 'fillText', 'n');
  for (const c of new Set(runs.filter(r => r.c).map(r => r.c))) { g.fillStyle = rgba((WC[c] || WC.purple).fill); at(g, 'fillText', c); }
  return out;
}

function renderPlain(text, st, k) {
  if (/<([a-z]+)>[^<]*<\/\1>/.test(String(text))) return renderColored(text, st, k);
  if (String(text).includes('{') && st.emph) return renderRich(text, st, k);
  const f = useFont(st.font); const em = st.size * k;
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em);
  const lines = String(text).split('\n'); const M = metrics(mc); const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const al = st.align || 'center';   // left / right: lines share their left / right edge (the PNG is still placed by its center)
  const L = lines.map((s, i) => { const w = mc.measureText(s).width; return { s, w, x: al === 'left' ? 0 : al === 'right' ? -w : -w / 2, base: M.asc + i * pitch }; });
  const paint = (g, op) => { setFont(g, f, em); for (const l of L) g[op](l.s, l.x, l.base); };
  const lw = Math.max(...L.map(l => Math.max(Math.abs(l.x), Math.abs(l.x + l.w)) * 2)) + 4 * em, lh = lines.length * pitch + 4 * em;
  const b = inkBounds(lw, lh, lw / 2, 2 * em, (g) => { g.fillStyle = '#000'; paint(g, 'fillText'); });
  let top = 0, bot = M.asc + M.desc + (lines.length - 1) * pitch;   // em box of the kanji
  if (st.ink_v) { top = b.top; bot = b.bottom; }
  const thick = num(st, 'thicken') * em, spread = num(st, 'shadow_spread') * em, edgeW = num(st, 'edge_width') * em;
  const shList = st.shadows || [];
  const pad = Math.trunc(thick + edgeW + spread / 2 + num(st, 'shadow_blur') * em * 2 + Math.abs(num(st, 'shadow_dy')) * em + shadowPad(shList, em) + 6);
  const W = Math.ceil(b.right - b.left) + 2 * pad, H = Math.ceil(bot - top) + 2 * pad;
  const dx = pad - b.left, dy = pad - top;
  const out = createCanvas(W, H); const g = out.getContext('2d'); g.lineJoin = 'round';
  const at = (gg, op) => { gg.save(); gg.translate(dx, dy); paint(gg, op); gg.restore(); };
  if (shList.length) drawShadows(g, W, H, em, shList, thick, at);
  else if (num(st, 'shadow_alpha') > 0) drawShadows(g, W, H, em, [{ color: st.shadow_color, alpha: st.shadow_alpha, blur: st.shadow_blur, dx: 0, dy: st.shadow_dy, spread: num(st, 'shadow_spread') }], thick, at);
  if (edgeW > 0) { g.strokeStyle = rgba(st.edge_color); g.lineWidth = thick + edgeW; at(g, 'strokeText'); }
  g.fillStyle = rgba(st.fill); at(g, 'fillText');
  if (thick > 0) { g.strokeStyle = rgba(st.fill); g.lineWidth = thick; at(g, 'strokeText'); }
  return out;
}
// "{word}" in a plain caption: bigger, gradient, thin edge; baselines aligned with the normal words
function renderRich(text, st, k) {
  const f = useFont(st.font); const ep = st.emph; const fE = ep.font ? useFont(ep.font) : f; const em = st.size * k; const emE = em * num(ep, 'scale', 1.3); const gapE = num(ep, 'gap', 0.04);
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em); const M = metrics(mc); const ar = M.fasc / em;
  const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const runsAll = []; let y = M.asc;
  String(text).split('\n').forEach((ln, li) => {
    const runs = [...ln.matchAll(/\{([^}]*)\}|[^{]+/g)].map(m => (m[1] != null ? { s: m[1], e: true } : { s: m[0], e: false }));
    const hasE = runs.some(r => r.e);
    if (hasE && li > 0) y += (emE - em) * ar * 0.85;
    let w = 0;
    for (const r of runs) { setFont(mc, r.e ? fE : f, r.e ? emE : em); w += mc.measureText(r.s).width + (r.e ? 2 * gapE * em : 0); }
    let x = -w / 2;
    for (const r of runs) { if (r.e) x += gapE * em; setFont(mc, r.e ? fE : f, r.e ? emE : em); runsAll.push({ ...r, x, base: y }); x += mc.measureText(r.s).width + (r.e ? gapE * em : 0); }
    y += pitch;
  });
  const paint = (g, op, which) => { for (const r of runsAll) { if (which === 'n' && r.e || which === 'e' && !r.e) continue; setFont(g, r.e ? fE : f, r.e ? emE : em); g[op](r.s, r.x, r.base); } };
  const lw = Math.max(...runsAll.map(r => Math.abs(r.x) * 2)) + 6 * emE, lh = y + 4 * emE;
  const b = inkBounds(lw, lh, lw / 2, 2 * emE, (g) => { g.fillStyle = '#000'; paint(g, 'fillText'); });
  const top = Math.min(0, b.top), bot = Math.max(y - pitch + M.desc, b.bottom);
  const shList = st.shadows || []; const eW = num(ep, 'edge_width', 0.05) * emE;
  const glow = ep.glow ? (Array.isArray(ep.glow) && typeof ep.glow[0] === 'string' ? [{ color: ep.glow[0], alpha: ep.glow[1] ?? 0.9, blur: 0.22 }, { color: ep.glow[0], alpha: (ep.glow[1] ?? 0.9) * 0.6, blur: 0.08 }] : ep.glow) : [];
  const pad = Math.trunc(eW + Math.max(shadowPad(shList, emE), shadowPad(glow, emE)) + 6);
  const W = Math.ceil(b.right - b.left) + 2 * pad, H = Math.ceil(bot - top) + 2 * pad;
  const dx = pad - b.left, dy = pad - top;
  const out = createCanvas(W, H); const g = out.getContext('2d'); g.lineJoin = 'round';
  const at = (gg, op, which) => { gg.save(); gg.translate(dx, dy); paint(gg, op, which); gg.restore(); };
  if (shList.length) drawShadows(g, W, H, em, shList, eW, (gg, op) => at(gg, op));
  if (glow.length) drawShadows(g, W, H, emE, glow, eW, (gg, op) => at(gg, op, 'e'));   // glow behind the key word only
  const nW = num(st, 'edge_width') * em; if (nW > 0.5) { g.strokeStyle = rgba(st.edge_color || '#1A1A1A'); g.lineWidth = nW; at(g, 'strokeText', 'n'); }
  g.fillStyle = rgba(st.fill); at(g, 'fillText', 'n');
  if (eW > 0.5) { g.strokeStyle = rgba(ep.edge_color); g.lineWidth = eW; at(g, 'strokeText', 'e'); }
  const eb = inkBounds(lw, lh, lw / 2, 2 * emE, (gg) => { gg.fillStyle = '#000'; paint(gg, 'fillText', 'e'); });
  const gr = g.createLinearGradient(0, eb.top - 1, 0, eb.bottom + 1);   // in the translated space of at() (adding dy put the gradient one offset too low)
  for (const [p, c] of ep.stops) gr.addColorStop(+p, rgba(c));
  g.fillStyle = gr; at(g, 'fillText', 'e');
  return out;
}

// ---------------------------------------------------------------- label / band / box
function renderLabel(text, st, k) {
  const f = useFont(st.font); const em = st.size * k; const pen = num(st, 'stroke_width') * em * 2;
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em); const M = metrics(mc); const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const align = st.align || 'right';
  const L = String(text).split('\n').map((s, i) => { const w = mc.measureText(s).width; return { s, x: align === 'right' ? -w : align === 'left' ? 0 : -w / 2, base: M.asc + i * pitch }; });
  const paint = (g, op) => { setFont(g, f, em); for (const l of L) g[op](l.s, l.x, l.base); };
  const lw = Math.max(...L.map(l => Math.abs(l.x))) * 2 + 4 * em, lh = L.length * pitch + 4 * em;
  const b = inkBounds(lw, lh, lw / 2, 2 * em, (g) => { g.fillStyle = '#000'; paint(g, 'fillText'); });
  const pad = Math.trunc(pen / 2 + 6);
  const W = Math.ceil(b.right - b.left) + 2 * pad, H = Math.ceil(b.bottom - b.top) + 2 * pad;
  const out = createCanvas(W, H); const g = out.getContext('2d'); g.translate(pad - b.left, pad - b.top); g.lineJoin = 'round';
  g.strokeStyle = rgba(st.stroke); g.lineWidth = pen; paint(g, 'strokeText'); g.fillStyle = rgba(st.fill); paint(g, 'fillText');
  return out;
}
function renderBand(text, st, k) {
  const W = Math.trunc(1080 * k), H = Math.trunc(st.height * k);
  const out = createCanvas(W, H); const g = out.getContext('2d');
  const edge = num(st, 'edge') * k, line = num(st, 'line') * k;
  g.fillStyle = rgba(st.edge_color); g.fillRect(0, 0, W, H);
  g.clearRect(0, edge, W, H - 2 * edge); g.fillStyle = rgba(st.line_color); g.fillRect(0, edge, W, H - 2 * edge);
  const top = edge + line, bh = H - 2 * (edge + line);
  const gr = g.createLinearGradient(0, 0, W, 0); gr.addColorStop(0, rgba(st.body1)); gr.addColorStop(1, rgba(st.body2));
  g.clearRect(0, top, W, bh); g.fillStyle = gr; g.fillRect(0, top, W, bh);
  g.save(); g.beginPath(); g.rect(0, top, W, bh); g.clip();
  for (const fc of st.facets || []) {
    const x0 = fc[0] * W, sl = num(st, 'slant') * bh, yA = top + fc[2] * bh;
    g.beginPath(); g.moveTo(x0 + sl * (1 - fc[2]), yA); g.lineTo(W * 1.2, yA); g.lineTo(W * 1.2, top + bh); g.lineTo(x0, top + bh); g.closePath();
    g.fillStyle = rgba(fc[3], fc[4]); g.fill();
  }
  g.restore();
  const f = useFont(st.font); let em = st.size * k; setFont(g, f, em);
  const txt = String(text); const maxW = num(st, 'max_width', 0.92) * W;
  let tw = g.measureText(txt).width; if (tw > maxW) { em = em * maxW / tw; setFont(g, f, em); tw = maxW; }
  const M = metrics(g); const cy0 = (-M.asc + M.desc) / 2;   // local: baseline at 0
  const shear = num(st, 'shear');
  const put = (ox, oy) => { g.save(); g.translate((W - tw) / 2 + ox, top + bh / 2 - cy0 + num(st, 'text_dy') * k + oy); if (shear) g.transform(1, 0, shear, 1, -shear * cy0, 0); setFont(g, f, em); g.fillText(txt, 0, 0); g.restore(); };
  const sdx = st.shadow_dx != null ? +st.shadow_dx : 2.5, sdy = st.shadow_dy != null ? +st.shadow_dy : 3;
  if (num(st, 'shadow_alpha') > 0) { g.fillStyle = rgba(st.shadow_color, st.shadow_alpha); put(sdx * k, sdy * k); }
  g.fillStyle = rgba(st.text_color); put(0, 0);
  return out;
}
function renderBox(text, st, k) {
  const f = useFont(st.font); const em = st.size * k;
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em); const M = metrics(mc);
  const raw = String(text).split('\n'); const lines = raw.map(stripTags); const multi = lines.length > 1;
  const WC = Object.assign({}, WORD_COLORS, st.word_colors || {});
  const pitch = (M.fasc + M.fdesc) * (1 + num(st, 'line_gap'));
  const L = lines.map((s, i) => ({ s, x: -mc.measureText(s).width / 2, base: M.asc + i * pitch, runs: colorRuns(raw[i], mc, 0, em) }));
  const paint = (g) => { setFont(g, f, em); for (const l of L) g.fillText(l.s, l.x, l.base); };
  const lw = Math.max(...L.map(l => -l.x * 2)) + 4 * em, lh = lines.length * pitch + 4 * em;
  const b = inkBounds(lw, lh, lw / 2, 2 * em, (g) => { g.fillStyle = '#000'; paint(g); });
  const px = num(st, 'pad_x') * em, py = num(st, 'pad_y') * em, r = num(st, 'radius') * em;
  let W = Math.ceil(b.right - b.left + 2 * px), H = Math.ceil(M.asc + M.desc + 2 * py), topY = 0;
  if (multi) { H = Math.ceil(b.bottom - b.top + 2 * py); topY = b.top; }
  const out = createCanvas(W, H); const g = out.getContext('2d');
  g.beginPath();
  if (r > 0) { g.moveTo(r, 0); g.arcTo(W, 0, W, H, r); g.arcTo(W, H, 0, H, r); g.arcTo(0, H, 0, 0, r); g.arcTo(0, 0, W, 0, r); g.closePath(); } else g.rect(0, 0, W, H);
  g.fillStyle = rgba(st.box_color); g.fill();
  g.translate(px - b.left, py - topY);
  if (st.stops) {   // gradient letters: left -> right (stops_dir "h", default) or top -> bottom ("v")
    const gr = st.stops_dir === 'v' ? g.createLinearGradient(0, b.top, 0, b.bottom) : g.createLinearGradient(b.left, 0, b.right, 0);
    for (const [p, c] of st.stops) gr.addColorStop(Math.max(0, Math.min(1, +p)), rgba(c));
    g.fillStyle = gr;
  } else g.fillStyle = rgba(st.fill);
  const fs0 = g.fillStyle; setFont(g, f, em);
  for (const l of L) colorEdges(g, l.runs, l.x, l.base, WC, num(st, 'word_edge', 0.08) * em, 0, em);
  g.fillStyle = fs0; paint(g);
  for (const l of L) colorFills(g, l.runs, l.x, l.base, WC, 0, em);
  return out;
}

// ---------------------------------------------------------------- dual: a caption line with a small translation under it
// text "日本語|번역" (the part after "|" is optional). st.main / st.sub are full style objects (any kind), st.gap = px at 1080
// between the two images (negative pulls the sub line up into the main line's shadow margin).
function renderDual(text, st, k) {
  const i = String(text).indexOf('|');
  const a = i < 0 ? String(text) : String(text).slice(0, i), b = i < 0 ? '' : String(text).slice(i + 1).trim();
  const top = drawTelop(a, st.main, k);
  if (!b) return top;
  const bot = drawTelop(b, st.sub, k);
  const gap = num(st, 'gap') * k;
  const W = Math.max(top.width, bot.width), H = Math.ceil(top.height + gap + bot.height);
  const out = createCanvas(W, H); const g = out.getContext('2d');
  g.drawImage(top, Math.round((W - top.width) / 2), 0);
  g.drawImage(bot, Math.round((W - bot.width) / 2), Math.round(top.height + gap));
  return out;
}

// ---------------------------------------------------------------- tag: name tag (rounded box + name + small flag)
// text "Name|jp" (flag code after "|": jp / cn / kr; none = no flag). st: font, size, height, radius, pad_l, pad_r,
// flag_w, flag_h, flag_gap (px at 1080), fill (text color), box_color, colors { jp, cn, kr } (box color per flag).
function drawFlag(g, cc, x, y, w, h, k) {
  g.save(); g.translate(x, y);
  const r = Math.min(w, h) * 0.08;
  const clip = () => { g.beginPath(); g.moveTo(r, 0); g.arcTo(w, 0, w, h, r); g.arcTo(w, h, 0, h, r); g.arcTo(0, h, 0, 0, r); g.arcTo(0, 0, w, 0, r); g.closePath(); };
  clip(); g.save(); g.clip();
  const star = (cx, cy, R, rot) => { g.beginPath(); for (let i = 0; i < 10; i++) { const a = rot - Math.PI / 2 + i * Math.PI / 5; const rr = i % 2 ? R * 0.382 : R; g.lineTo(cx + rr * Math.cos(a), cy + rr * Math.sin(a)); } g.closePath(); g.fill(); };
  if (cc === 'jp') {
    g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#BC002D'; g.beginPath(); g.arc(w / 2, h / 2, h * 0.3, 0, Math.PI * 2); g.fill();
  } else if (cc === 'cn') {
    g.fillStyle = '#DE2910'; g.fillRect(0, 0, w, h); g.fillStyle = '#FFDE00';
    const u = w / 30, v = h / 20;
    star(5 * u, 5 * v, 3 * v, 0);
    for (const [sx, sy] of [[10, 2], [12, 4], [12, 7], [10, 9]]) star(sx * u, sy * v, 1 * v, Math.atan2(5 - sy, 5 - sx) + Math.PI / 2);
  } else if (cc === 'kr') {
    g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, w, h);
    const R = h * 0.25, ang = Math.atan2(2, 3);
    g.save(); g.translate(w / 2, h / 2); g.rotate(ang);
    g.fillStyle = '#0047A0'; g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#CD2E3A'; g.beginPath(); g.arc(0, 0, R, Math.PI, 0); g.fill();
    g.beginPath(); g.arc(-R / 2, 0, R / 2, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#0047A0'; g.beginPath(); g.arc(R / 2, 0, R / 2, 0, Math.PI * 2); g.fill();
    g.restore();
    // trigrams (simplified: three bars per corner, along the diagonals)
    g.fillStyle = '#000000';
    const bw = h * 0.25, bh = h * 0.042, bg = h * 0.03, d = h * 0.43;
    const corners = [[-1, -1, [0, 0, 0]], [1, 1, [1, 1, 1]], [1, -1, [1, 0, 1]], [-1, 1, [0, 1, 0]]];
    for (const [sx, sy, brk] of corners) {
      const a = Math.atan2(sy * 2, sx * 3);
      g.save(); g.translate(w / 2 + Math.cos(a) * d * 1.25, h / 2 + Math.sin(a) * d); g.rotate(a + Math.PI / 2);
      for (let j = 0; j < 3; j++) {
        const yy = (j - 1) * (bh + bg) - bh / 2;
        if (brk[j]) { g.fillRect(-bw / 2, yy, bw * 0.45, bh); g.fillRect(bw * 0.05, yy, bw * 0.45, bh); } else g.fillRect(-bw / 2, yy, bw, bh);
      }
      g.restore();
    }
  } else { g.restore(); g.restore(); return; }
  g.restore();
  clip(); g.strokeStyle = 'rgba(0,0,0,0.18)'; g.lineWidth = Math.max(1, 0.8 * k); g.stroke();
  g.restore();
}
// text "Name|code" or "Name|code|sub line" (sub line = affiliation under the name, in st.sub_font / st.sub_size).
// code: jp / cn / kr draw a flag; any other code only picks the box color from st.colors.
function renderTag(text, st, k) {
  const parts = String(text).split('|');
  const name = parts[0], cc = (parts[1] || '').trim().toLowerCase(), sub = (parts[2] || '').trim();
  const f = useFont(st.font); const em = st.size * k;
  const r = num(st, 'radius', 28) * k, pl = num(st, 'pad_l', 40) * k, pr = num(st, 'pad_r', 32) * k;
  const hasFlag = ['jp', 'cn', 'kr'].includes(cc);
  const fw = num(st, 'flag_w', 66) * k, fh = num(st, 'flag_h', 44) * k, fg = num(st, 'flag_gap', 20) * k;
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em);
  const tw = mc.measureText(name).width; const cap = mc.measureText(/[぀-鿿]/.test(name) ? '漢' : 'H').actualBoundingBoxAscent;
  let sf = null, sem = 0, sw = 0, scap = 0;
  if (sub) { sf = useFont(st.sub_font || st.font); sem = num(st, 'sub_size', 30) * k; setFont(mc, sf, sem); sw = mc.measureText(sub).width; scap = mc.measureText('漢').actualBoundingBoxAscent; }
  const gapL = num(st, 'sub_gap', 14) * k;
  const H = sub ? Math.max(num(st, 'height', 112) * k, cap + gapL + scap + 2 * num(st, 'pad_v', 22) * k) : num(st, 'height', 112) * k;
  const W = Math.ceil(pl + Math.max(tw + (hasFlag ? fg + fw : 0), sw) + pr);
  const out = createCanvas(W, Math.ceil(H)); const g = out.getContext('2d');
  g.beginPath(); g.moveTo(r, 0); g.arcTo(W, 0, W, H, r); g.arcTo(W, H, 0, H, r); g.arcTo(0, H, 0, 0, r); g.arcTo(0, 0, W, 0, r); g.closePath();
  g.fillStyle = rgba((st.colors && st.colors[cc]) || st.box_color || '#EBE5E5'); g.fill();
  const top = (H - (sub ? cap + gapL + scap : cap)) / 2;
  setFont(g, f, em); g.fillStyle = rgba(st.fill || '#111111'); g.fillText(name, pl, top + cap + num(st, 'text_dy') * k);
  if (hasFlag) drawFlag(g, cc, pl + tw + fg, top + cap / 2 - fh / 2, fw, fh, k);
  if (sub) { setFont(g, sf, sem); g.fillStyle = rgba(st.sub_fill || st.fill || '#111111'); g.fillText(sub, pl, top + cap + gapL + scap); }
  return out;
}

export function drawTelop(text, st, k = 2) {
  if (/<([a-z]+)>[^<]*<\/\1>/.test(String(text)) && !['plain', 'outline', 'box', 'dual'].includes(st.kind)) throw new Error(`色タグ（<red> など）はこの種類のテロップでは使えません（${st.kind}）: ${text}`);
  switch (st.kind) {
    case 'outline': return renderOutline(text, st, k);
    case 'plain': return renderPlain(text, st, k);
    case 'label': return renderLabel(text, st, k);
    case 'band': return renderBand(text, st, k);
    case 'box': return renderBox(text, st, k);
    case 'dual': return renderDual(text, st, k);
    case 'tag': return renderTag(text, st, k);
    default: throw new Error('テロップの種類が分かりません: ' + st.kind);
  }
}
