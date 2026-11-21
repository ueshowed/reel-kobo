// Telop drawing with Skia (@napi-rs/canvas). Port of the GDI+ renderer that the telop quality review was done on.
// Kinds: outline (gradient fill + inner/outer edge + shadows/glow), plain (fill + shadows; {braces} = emphasis),
// label (fill + edge), band (full-width bar with text), box (text on a rounded box).
// Sizes are in 1080-wide canvas px times k (k = 2 for a 4K canvas). PNGs are cropped to the ink plus a margin;
// "plain" keeps the em box of a kanji vertically, so captions share one baseline.
import { createCanvas } from '@napi-rs/canvas';
import { useFont, setFont } from './fonts.js';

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

// ---------------------------------------------------------------- outline
function renderOutline(text, st, k) {
  const f = useFont(st.font);
  const mc = createCanvas(8, 8).getContext('2d');
  let em = st.size * k; setFont(mc, f, em);
  const lines = String(text).split('\n'); const trk = num(st, 'tracking');
  const maxW = num(st, 'max_width', 0.94) * 1080 * k;
  const wmax = Math.max(...lines.map(l => widthOf(mc, l, trk, em)));
  const outerW = (num(st, 'stroke_width') + 2 * num(st, 'outer_width')) * em;
  if (wmax + outerW > maxW) { em = em * (maxW - outerW) / wmax; setFont(mc, f, em); }
  const innerPen = num(st, 'stroke_width') * em * 2, outerPen = innerPen + 2 * num(st, 'outer_width') * em;
  const M = metrics(mc); const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const L = lines.map((s, i) => { const w = widthOf(mc, s, trk, em); return { s, x: -w / 2, base: M.asc + i * pitch }; });   // baseline of line 0 = ascent (cell-top origin as in GDI+)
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
    t.fillStyle = lineGradient(t, top - dy, bot - dy, st); textOp(t, 'fillText', l.s, l.x, l.base, trk, em);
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
  return out;
}

// ---------------------------------------------------------------- plain (+ {emphasis})
function renderPlain(text, st, k) {
  if (String(text).includes('{') && st.emph) return renderRich(text, st, k);
  const f = useFont(st.font); const em = st.size * k;
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em);
  const lines = String(text).split('\n'); const M = metrics(mc); const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const L = lines.map((s, i) => ({ s, x: -mc.measureText(s).width / 2, base: M.asc + i * pitch }));
  const paint = (g, op) => { setFont(g, f, em); for (const l of L) g[op](l.s, l.x, l.base); };
  const lw = Math.max(...L.map(l => -l.x * 2)) + 4 * em, lh = lines.length * pitch + 4 * em;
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
  const f = useFont(st.font); const em = st.size * k; const ep = st.emph; const emE = em * num(ep, 'scale', 1.3); const gapE = num(ep, 'gap', 0.04);
  const mc = createCanvas(8, 8).getContext('2d'); setFont(mc, f, em); const M = metrics(mc); const ar = M.fasc / em;
  const pitch = (M.asc + M.desc) * (1 + num(st, 'line_gap'));
  const runsAll = []; let y = M.asc;
  String(text).split('\n').forEach((ln, li) => {
    const runs = [...ln.matchAll(/\{([^}]*)\}|[^{]+/g)].map(m => (m[1] != null ? { s: m[1], e: true } : { s: m[0], e: false }));
    const hasE = runs.some(r => r.e);
    if (hasE && li > 0) y += (emE - em) * ar * 0.85;
    let w = 0;
    for (const r of runs) { setFont(mc, f, r.e ? emE : em); w += mc.measureText(r.s).width + (r.e ? 2 * gapE * em : 0); }
    let x = -w / 2;
    for (const r of runs) { if (r.e) x += gapE * em; setFont(mc, f, r.e ? emE : em); runsAll.push({ ...r, x, base: y }); x += mc.measureText(r.s).width + (r.e ? gapE * em : 0); }
    y += pitch;
  });
  const paint = (g, op, which) => { for (const r of runsAll) { if (which === 'n' && r.e || which === 'e' && !r.e) continue; setFont(g, f, r.e ? emE : em); g[op](r.s, r.x, r.base); } };
  const lw = Math.max(...runsAll.map(r => Math.abs(r.x) * 2)) + 6 * emE, lh = y + 4 * emE;
  const b = inkBounds(lw, lh, lw / 2, 2 * emE, (g) => { g.fillStyle = '#000'; paint(g, 'fillText'); });
  const top = Math.min(0, b.top), bot = Math.max(y - pitch + M.desc, b.bottom);
  const shList = st.shadows || []; const eW = num(ep, 'edge_width', 0.05) * emE;
  const pad = Math.trunc(eW + shadowPad(shList, emE) + 6);
  const W = Math.ceil(b.right - b.left) + 2 * pad, H = Math.ceil(bot - top) + 2 * pad;
  const dx = pad - b.left, dy = pad - top;
  const out = createCanvas(W, H); const g = out.getContext('2d'); g.lineJoin = 'round';
  const at = (gg, op, which) => { gg.save(); gg.translate(dx, dy); paint(gg, op, which); gg.restore(); };
  if (shList.length) drawShadows(g, W, H, em, shList, eW, (gg, op) => at(gg, op));
  g.fillStyle = rgba(st.fill); at(g, 'fillText', 'n');
  if (eW > 0.5) { g.strokeStyle = rgba(ep.edge_color); g.lineWidth = eW; at(g, 'strokeText', 'e'); }
  const eb = inkBounds(lw, lh, lw / 2, 2 * emE, (gg) => { gg.fillStyle = '#000'; paint(gg, 'fillText', 'e'); });
  const gr = g.createLinearGradient(0, eb.top + dy - 1, 0, eb.bottom + dy + 1);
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
  const lines = String(text).split('\n'); const multi = lines.length > 1;
  const pitch = (M.fasc + M.fdesc) * (1 + num(st, 'line_gap'));
  const L = lines.map((s, i) => ({ s, x: -mc.measureText(s).width / 2, base: M.asc + i * pitch }));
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
  g.translate(px - b.left, py - topY); g.fillStyle = rgba(st.fill); paint(g);
  return out;
}

export function drawTelop(text, st, k = 2) {
  switch (st.kind) {
    case 'outline': return renderOutline(text, st, k);
    case 'plain': return renderPlain(text, st, k);
    case 'label': return renderLabel(text, st, k);
    case 'band': return renderBand(text, st, k);
    case 'box': return renderBox(text, st, k);
    default: throw new Error('テロップの種類が分かりません: ' + st.kind);
  }
}
