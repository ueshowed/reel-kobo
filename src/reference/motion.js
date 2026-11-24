// Zoom inside a shot (a slow push-in) and the size step between two shots of the same picture (a jump cut that goes
// closer or wider). Measured on the small grey frames with edge profiles: the column sums of the edge strength scale
// with the picture, so the scale and shift that best map one profile onto the other give the zoom in x; rows give y.

function edges(F, LW, LH, skip) {
  const e = new Float32Array(LW * LH);
  for (let y = 1; y < LH - 1; y++) for (let x = 1; x < LW - 1; x++) { const i = y * LW + x; if (skip && skip[i]) continue; e[i] = Math.abs(F[i + 1] - F[i - 1]) + Math.abs(F[i + LW] - F[i - LW]); }
  return e;
}
function profiles(e, LW, LH) {
  const col = new Float64Array(LW), row = new Float64Array(LH);
  for (let y = 0; y < LH; y++) for (let x = 0; x < LW; x++) { const v = e[y * LW + x]; col[x] += v; row[y] += v; }
  return { col, row };
}
// best s, d with b(c + s*(x - c) + d) ~ a(x)? Here: a = earlier profile, b = later; zoom-in => later is a's middle spread out => s > 1
function fit1(a, b) {
  const n = a.length, c = (n - 1) / 2, lo = Math.floor(n * 0.12), hi = Math.ceil(n * 0.88);
  const at = (p, x) => { if (x < 0 || x > n - 1) return null; const i = Math.floor(x), f = x - i; return i + 1 < n ? p[i] * (1 - f) + p[i + 1] * f : p[i]; };
  let best = { s: 1, d: 0, r: -1 };
  for (let s = 0.8; s <= 1.3001; s += 0.0025) for (let d = -10; d <= 10; d += 0.5) {
    // later(x) should equal earlier(c + (x - c) / s - d / s)
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, m = 0;
    for (let x = lo; x < hi; x++) { const va = at(a, c + (x - c - d) / s); if (va == null) continue; const vb = b[x]; sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb; m++; }
    if (m < n * 0.5) continue;
    const cov = sab / m - (sa / m) * (sb / m), r = cov / Math.sqrt(Math.max(1e-9, (saa / m - (sa / m) ** 2) * (sbb / m - (sb / m) ** 2)));
    if (r > best.r) best = { s, d, r };
  }
  return best;
}
// scale of frame B relative to frame A (> 1: B is closer), with the agreement of x and y
export function scaleBetween(A, B, LW, LH, skip) {
  const pa = profiles(edges(A, LW, LH, skip), LW, LH), pb = profiles(edges(B, LW, LH, skip), LW, LH);
  const x = fit1(pa.col, pb.col), y = fit1(pa.row, pb.row);
  const ok = x.r > 0.8 && y.r > 0.8 && Math.abs(x.s - y.s) < 0.03;
  return { s: +((x.s + y.s) / 2).toFixed(3), sx: +x.s.toFixed(3), sy: +y.s.toFixed(3), r: +Math.min(x.r, y.r).toFixed(3), dx: +(x.d / LW).toFixed(3), dy: +(y.d / LH).toFixed(3), ok };
}

export function shotMotion(frame, shots, LW, LH, fps, skipAt) {
  const out = [];
  for (const s of shots) {
    const n = s.f1 - s.f0; const m = { i: s.i };
    if (n >= 12) {
      const a = s.f0 + 1, b = s.f1 - 2;
      const z = scaleBetween(frame(a), frame(b), LW, LH, skipAt ? skipAt(a, b) : null);
      if (z.ok && Math.abs(z.s - 1) >= 0.015) m.zoom = { scale: z.s, per_s: +((z.s - 1) / ((b - a) / fps)).toFixed(4), r: z.r };
      else if (z.ok) m.zoom = { scale: 1, r: z.r };
    }
    // the same picture as the shot before, closer or wider (a jump cut)
    if (s.i > 0) {
      const p = shots[s.i - 1]; const a = p.f1 - 1, b = s.f0 + 1;
      const z = scaleBetween(frame(a), frame(b), LW, LH, skipAt ? skipAt(a, b) : null);
      if (z.ok && z.r > 0.88) m.from_prev = { scale: z.s, dx: z.dx, dy: z.dy, r: z.r };
    }
    out.push(m);
  }
  return out;
}
