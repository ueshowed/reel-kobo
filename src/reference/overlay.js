// Things that stay on screen while the picture under them changes: a running title, a logo, a frame.
// A pixel that keeps its value across a cut is not the camera picture. Such pixels are grouped into regions, and each
// region gets the times it is on. OCR readings inside a region are pieces of the same overlay, not separate telops.
const LIM = 8;

export function findPersistent(frame, N, LW, LH, cuts, fps) {
  const FS = LW * LH;
  const cutPre = new Int32Array(N + 1); { const set = new Set(cuts.filter(c => c > 0)); for (let f = 0; f < N; f++) cutPre[f + 1] = cutPre[f] + (set.has(f) ? 1 : 0); }
  const nCross = (s, e) => Math.max(0, cutPre[Math.max(s, Math.min(N, e - 3))] - cutPre[Math.min(N, s + 4)]);   // cuts well inside [s, e)
  const minLen = Math.round(1.2 * fps);
  // per pixel: runs where the value stays within LIM of the run's start (mean of its first 3 frames); 3 bad frames in a
  // row end it. Camera pictures are noisy and move; an overlay keeps its value to a few grey levels. A dark jacket can
  // keep its value across one cut by chance, so a run must cross two big cuts, or one and last 4 s.
  const cover = new Map();   // pixel -> [[s, e], ...] of runs that cross a cut
  const frames = []; for (let f = 0; f < N; f++) frames.push(frame(f));
  const anchor = (i, f) => (frames[f][i] + frames[Math.min(N - 1, f + 1)][i] + frames[Math.min(N - 1, f + 2)][i]) / 3;
  for (let i = 0; i < FS; i++) {
    let s = 0, a = anchor(i, 0), bad = 0;
    const close = (e) => { if (e - s < minLen) return; const c = nCross(s, e); if (c >= 2 || (c >= 1 && e - s >= 4 * fps)) { let l = cover.get(i); if (!l) cover.set(i, l = []); l.push([s, e]); } };
    for (let f = 1; f < N; f++) {
      if (Math.abs(frames[f][i] - a) > LIM) { bad++; if (bad >= 3) { close(f - 2); s = f - 2; a = anchor(i, s); bad = 0; } }
      else bad = 0;
    }
    close(N);
  }

  if (process.env.KOBO_DEBUG) console.error("persistent pixels", cover.size);
  // regions: connected pixels with persistent runs (grown by 1 px to join the letters of one title)
  const on = new Uint8Array(FS); for (const i of cover.keys()) on[i] = 1;
  const grown = new Uint8Array(FS);
  for (let i = 0; i < FS; i++) if (on[i]) { const x = i % LW, y = (i / LW) | 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; if (X >= 0 && X < LW && Y >= 0 && Y < LH) grown[Y * LW + X] = 1; } }
  const seen = new Uint8Array(FS); const regions = [];
  for (let s0 = 0; s0 < FS; s0++) {
    if (!grown[s0] || seen[s0]) continue;
    const st = [s0]; seen[s0] = 1; const px = []; let x0 = LW, y0 = LH, x1 = 0, y1 = 0;
    while (st.length) { const i = st.pop(); const x = i % LW, y = (i / LW) | 0; if (on[i]) { px.push(i); if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      for (const j of [x > 0 ? i - 1 : -1, x < LW - 1 ? i + 1 : -1, i - LW, i + LW]) if (j >= 0 && j < FS && grown[j] && !seen[j]) { seen[j] = 1; st.push(j); } }
    if (px.length < 60) continue;
    // texture: a flat bar (letterbox, a plain colour) is not a title; letters vary inside the region
    const f0 = frames[(cover.get(px[0]) || [[0]])[0][0]]; let m = 0; for (const i of px) m += f0[i]; m /= px.length; let v = 0; for (const i of px) v += (f0[i] - m) ** 2; const sd = Math.sqrt(v / px.length);
    // times: frames where at least 35 % of the region's pixels are inside a persistent run
    const cnt = new Int32Array(N + 1);
    for (const i of px) for (const [s, e] of cover.get(i)) { cnt[s]++; cnt[e]--; }
    const spans = []; let run = 0, st0 = -1;
    for (let f = 0; f < N; f++) { run += cnt[f]; const isOn = run >= 0.35 * px.length; if (isOn && st0 < 0) st0 = f; if (!isOn && st0 >= 0) { spans.push([st0, f]); st0 = -1; } }
    if (st0 >= 0) spans.push([st0, N]);
    // join spans broken by a short animation (the title popping again at a new section)
    const joined = []; for (const sp of spans) { const l = joined[joined.length - 1]; if (l && sp[0] - l[1] <= Math.round(0.8 * fps)) l[1] = sp[1]; else joined.push([...sp]); }
    const total = joined.reduce((s, [a, b]) => s + b - a, 0);
    const nCuts = joined.reduce((s, [a, b]) => s + (cutPre[b] - cutPre[a]), 0);
    if (total < 3 * fps && nCuts < 2) continue;
    regions.push({ box: { x: x0 / LW, y: y0 / LH, w: (x1 - x0 + 1) / LW, h: (y1 - y0 + 1) / LH }, pixels: px.length, texture: +sd.toFixed(1), flat: sd < 10, spans: joined, seconds: +(total / fps).toFixed(2), cuts_crossed: nCuts });
  }
  return regions.sort((p, q) => q.pixels - p.pixels);
}

// telops (OCR blocks) that are pieces of a persistent region, by place and time
export function insideRegion(t, r, fps) {
  const b = t.box, R = r.box, m = 0.02;
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  if (cx < R.x - m || cx > R.x + R.w + m || cy < R.y - m || cy > R.y + R.h + m) return false;
  const dur = Math.max(1, t.f1 - t.f0); let ov = 0;
  for (const [s, e] of r.spans) ov += Math.max(0, Math.min(e + fps * 0.3, t.f1) - Math.max(s - fps * 0.3, t.f0));
  return ov >= 0.5 * dur;
}
