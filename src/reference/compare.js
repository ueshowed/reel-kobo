// Our video against the reference, one thing at a time (both read with the same analyzer): each cut, each telop
// (frames, place, size, colour, edge, box, motion), each sound effect, the BGM, the colour, the loudness. Writes
// compare.md / compare.json and two sheets: the same moments side by side, and each telop pair cut out at full size.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { runFF } from '../ffmpeg.js';
import { useFont, setFont } from '../telop/fonts.js';
import { colourDiff } from './color.js';
import { matchSfx } from './sfx.js';

const lab = (h) => {
  if (!h) return null; const n = parseInt(String(h).slice(1, 7), 16); const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  const X = (0.4124 * c[0] + 0.3576 * c[1] + 0.1805 * c[2]) / 0.9505, Y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2], Z = (0.0193 * c[0] + 0.1192 * c[1] + 0.9505 * c[2]) / 1.089;
  const f = (t) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
};
export const deltaE = (a, b) => { const A = lab(a), B = lab(b); return A && B ? +Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]).toFixed(1) : null; };
function grams(t) { const s = String(t || '').replace(/\s/g, ''); const g = new Set(); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); if (s.length === 1) g.add(s); return g; }
const textSim = (a, b) => { const A = grams(a), B = grams(b); if (!A.size || !B.size) return 0; let n = 0; for (const x of A) if (B.has(x)) n++; return n / Math.min(A.size, B.size); };
const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const r2 = (x) => x == null ? null : Math.round(x * 100) / 100;

function pairTelops(A, B, fps) {
  // greedy on time overlap (and text when both were read)
  const cands = [];
  for (const b of B) for (const a of A) {
    const ov = Math.min(a.f1, b.f1) - Math.max(a.f0, b.f0); if (ov <= 0 && Math.abs(a.f0 - b.f0) > 0.3 * fps) continue;
    const u = Math.max(a.f1, b.f1) - Math.min(a.f0, b.f0); const sc = Math.max(0, ov) / u + 0.5 * textSim(a.text, b.text) - Math.abs((a.px1080?.y_center ?? 0.5) - (b.px1080?.y_center ?? 0.5));
    cands.push({ a, b, sc });
  }
  cands.sort((x, y) => y.sc - x.sc);
  const ua = new Set(), ub = new Set(), pairs = [];
  for (const c of cands) { if (c.sc < 0.25 || ua.has(c.a) || ub.has(c.b)) continue; ua.add(c.a); ub.add(c.b); pairs.push(c); }
  return { pairs: pairs.sort((x, y) => x.b.f0 - y.b.f0), missing: B.filter(b => !ub.has(b)), extra: A.filter(a => !ua.has(a)) };
}

export async function compareDetailed(ours, ref, { outDir } = {}) {
  const fps = ref.fps; const out = { items: [] };
  const item = (area, label, value, ok, detail) => out.items.push({ area, label, value, ok, detail });
  // ---- cuts
  const cutsA = ours.shots.map(s => s.f0).filter(f => f > 0), cutsB = ref.shots.map(s => s.f0).filter(f => f > 0);
  const cutRows = cutsB.map(fb => { let best = null; for (const fa of cutsA) if (Math.abs(fa - fb) <= 10 && (best == null || Math.abs(fa - fb) < Math.abs(best - fb))) best = fa; return { ref: fb, ours: best, d: best == null ? null : best - fb }; });
  const hit = cutRows.filter(r => r.d != null);
  const extraCuts = cutsA.filter(fa => !cutsB.some(fb => Math.abs(fa - fb) <= 10));
  item('カット', 'カットの位置が参考と 1 コマ以内', `${hit.filter(r => Math.abs(r.d) <= 1).length} / ${cutsB.length}`, hit.filter(r => Math.abs(r.d) <= 1).length >= 0.9 * cutsB.length, `見つからない ${cutsB.length - hit.length}、余分 ${extraCuts.length}、ずれの中央値 ${med(hit.map(r => Math.abs(r.d))) ?? '-'} コマ`);
  item('カット', '長さ（フレーム）', `${ours.frames} / ${ref.frames}`, Math.abs(ours.frames - ref.frames) <= 1, '');
  // ---- framing (jump-cut size steps and zooms) — as counts
  const zA = ours.shots.filter(s => s.zoom && s.zoom.scale !== 1).length, zB = ref.shots.filter(s => s.zoom && s.zoom.scale !== 1).length;
  item('寄り引き', 'カットの中で寄る・引くカット', `${zA} / ${zB}`, Math.abs(zA - zB) <= 1, '');
  // ---- telops
  const tp = pairTelops(ours.telops, ref.telops, fps);
  const rows = tp.pairs.map(({ a, b }) => ({
    ref_id: b.id, ours_id: a.id, text: b.text.replace(/\n/g, ' / '), d_f0: a.f0 - b.f0, d_f1: a.f1 - b.f1,
    d_y: r2(((a.px1080?.y_center ?? 0) - (b.px1080?.y_center ?? 0)) * 100), d_x: r2(((a.px1080?.x_center ?? 0) - (b.px1080?.x_center ?? 0)) * 100),
    size: b.px1080?.line_h ? r2(((a.px1080?.line_h ?? 0) / b.px1080.line_h - 1) * 100) : null,
    width: b.px1080?.ink_w ? r2(((a.px1080?.ink_w ?? 0) / b.px1080.ink_w - 1) * 100) : null,
    fill_dE: deltaE(a.colors?.fill_top, b.colors?.fill_top), edge: `${a.colors?.edge_kind || '-'}/${b.colors?.edge_kind || '-'}`, edge_dE: a.colors?.edge && b.colors?.edge ? deltaE(a.colors.edge, b.colors.edge) : null,
    box: `${(a.colors?.boxes || []).length ? 'あり' : '-'}/${(b.colors?.boxes || []).length ? 'あり' : '-'}`,
    anim: `${a.anim?.guess || '-'}/${b.anim?.guess || '-'}`, a, b
  }));
  
  item('テロップ', '参考のテロップに対応するもの', `${tp.pairs.length} / ${ref.telops.length}`, tp.missing.length === 0, `無い ${tp.missing.length}、余分 ${tp.extra.length}`);
  item('テロップ', '出るフレームが 2 コマ以内', `${rows.filter(r => Math.abs(r.d_f0) <= 2).length} / ${rows.length}`, rows.every(r => Math.abs(r.d_f0) <= 2), `ずれの中央値 ${med(rows.map(r => Math.abs(r.d_f0))) ?? '-'} コマ`);
  item('テロップ', '縦の位置が 2% 以内', `${rows.filter(r => Math.abs(r.d_y) <= 2).length} / ${rows.length}`, rows.every(r => Math.abs(r.d_y) <= 2), `中央値 ${med(rows.map(r => Math.abs(r.d_y))) ?? '-'}%`);
  // size by the width of the letters (the OCR line height swings with outlines and glows)
  item('テロップ', '文字の幅（大きさ）が 10% 以内', `${rows.filter(r => r.width != null && Math.abs(r.width) <= 10).length} / ${rows.length}`, rows.every(r => r.width == null || Math.abs(r.width) <= 10), `中央値 ${med(rows.filter(r => r.width != null).map(r => Math.abs(r.width))) ?? '-'}%`);
  item('テロップ', '塗りの色の差 ΔE 12 以内', `${rows.filter(r => r.fill_dE != null && r.fill_dE <= 12).length} / ${rows.length}`, rows.every(r => r.fill_dE == null || r.fill_dE <= 12), `中央値 ΔE ${med(rows.filter(r => r.fill_dE != null).map(r => r.fill_dE)) ?? '-'}`);
  item('テロップ', '縁（フチ / 光彩 / なし）と箱が同じ', `${rows.filter(r => r.edge.split('/')[0] === r.edge.split('/')[1] && r.box.split('/')[0] === r.box.split('/')[1]).length} / ${rows.length}`, null, '読み取りの誤りも入る（目で確かめる）');
  // ---- overlays
  const oA = (ours.overlays || []).filter(o => o.kind === 'overlay'), oB = (ref.overlays || []).filter(o => o.kind === 'overlay');
  item('重ね物', '居続けるタイトル', `${oA.length} / ${oB.length}`, oA.length === oB.length, oB.map(o => `参考 ${o.id}: ${o.spans.map(([x, y]) => (x / fps).toFixed(1) + '-' + (y / fps).toFixed(1)).join(', ')}`).join('; '));
  // ---- sfx
  let sfxRows = [];
  if (ref.sfx && ours.sfx) {
    const B = ref.sfx.hits.filter(h => h.sure);
    // look in our video for exactly the reference's sounds (a known sound is found at a lower z than in a blind search)
    let A = ours.sfx.hits.filter(h => h.sure || h.z >= 15);
    const files = [...new Map(B.filter(h => h.file && fs.existsSync(h.file)).map(h => [h.name, { name: h.name, file: h.file }])).values()];
    if (files.length && ours.source && fs.existsSync(ours.source)) { const m = await matchSfx(ours.source, { files, minZ: 8, maxPeaks: 10 }).catch(() => null); if (m) A = [...A.filter(h => !files.some(f => f.name === h.name)), ...m.hits.filter(h => h.ncc >= 0.08)]; }
    sfxRows = B.map(b => { const a = A.filter(x => Math.abs(x.t - b.t) <= 0.15).sort((p, q) => (p.name === b.name ? -1 : 0) - (q.name === b.name ? -1 : 0) || Math.abs(p.t - b.t) - Math.abs(q.t - b.t))[0]; return { t: b.t, name: b.name, ours: a ? a.name : null, d_t: a ? r2(a.t - b.t) : null, d_gain: a ? r2(a.gain_db - b.gain_db) : null }; });
    const same = sfxRows.filter(r => r.ours === r.name);
    const extra = A.filter(a => a.sure && !B.some(b => Math.abs(a.t - b.t) <= 0.15));
    item('効果音', '参考の音（確実なもの）が同じ秒に同じ音', `${same.length} / ${B.length}`, same.length === B.length, `違う音 ${sfxRows.filter(r => r.ours && r.ours !== r.name).length}、無い ${sfxRows.filter(r => !r.ours).length}、余分 ${extra.length}、音量の差の中央値 ${med(same.map(r => Math.abs(r.d_gain))) ?? '-'} dB`);
  }
  // ---- bgm
  if (ref.bgm && ref.bgm.file) {
    const a = ours.bgm;
    if (!a || !a.file) item('BGM', '同じ曲', 'なし', false, '作った動画を同じ曲の候補で読むと分かる（--bgm）');
    else item('BGM', '同じ曲・入りの秒・音量', `${path.basename(a.file) === path.basename(ref.bgm.file) ? '同じ曲' : '違う曲'}、入り ${a.enters_at} / ${ref.bgm.enters_at} 秒、${a.est_lufs} / ${ref.bgm.est_lufs} LUFS`, path.basename(a.file) === path.basename(ref.bgm.file) && Math.abs((a.enters_at ?? 0) - (ref.bgm.enters_at ?? 0)) <= 1.1 && Math.abs((a.est_lufs ?? 0) - (ref.bgm.est_lufs ?? 0)) <= 2, `曲の位置 ${a.song_start} / ${ref.bgm.song_start}`);
  }
  // ---- colour
  if (ours.colour && ref.colour) {
    const d = colourDiff(ours.colour, ref.colour);
    item('色', '全体の色（R/G/B の分位の差の平均、0-255）', `R ${d.r} G ${d.g} B ${d.b}`, Math.max(d.r, d.g, d.b) <= 8, `明るさ ${d.y}、彩度 ${d.sat >= 0 ? '+' : ''}${d.sat}、周辺 ${d.vignette ?? '-'}`);
    // per shot, paired by time
    const per = ref.shots.map(b => { const mid = (b.f0 + b.f1) / 2; const a = ours.shots.find(s => mid >= s.f0 && mid < s.f1); return a && a.colour && b.colour ? colourDiff(a.colour, b.colour) : null; }).filter(Boolean);
    if (per.length) item('色', 'カットごとの明るさの差の中央値', `${med(per.map(x => x.y))}`, med(per.map(x => x.y)) <= 10, `差が 15 を超えるカット ${per.filter(x => x.y > 15).length} / ${per.length}`);
  }
  item('音', '音量（LUFS）', `${ours.sound.lufs} / ${ref.sound.lufs}`, ours.sound.lufs != null && Math.abs(ours.sound.lufs - ref.sound.lufs) <= 1, '');
  out.cuts = cutRows; out.telops = rows.map(({ a, b, ...r }) => r); out.missing_telops = tp.missing.map(t => ({ id: t.id, text: t.text, f0: t.f0 })); out.extra_telops = tp.extra.map(t => ({ id: t.id, text: t.text, f0: t.f0 })); out.sfx = sfxRows;
  out.pass = out.items.filter(i => i.ok === true).length; out.total = out.items.filter(i => i.ok != null).length;
  // ---- sheets
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    out.sheets = { frames: await framesSheet(ours, ref, rows, path.join(outDir, 'compare_frames.png')), telops: await telopSheet(rows, path.join(outDir, 'compare_telops.png'), 1080 / (ours.width || 1080), 1080 / (ref.width || 1080)) };
    fs.writeFileSync(path.join(outDir, 'compare.json'), JSON.stringify(out, null, 1));
    fs.writeFileSync(path.join(outDir, 'compare.md'), markdown(out, fps));
  }
  return out;
}

async function grab(video, frames, W, H) {
  const sel = path.join(os.tmpdir(), `kobo_cmp_${process.pid}_${Math.random().toString(36).slice(2)}.txt`);
  const uniq = [...new Set(frames)].sort((a, b) => a - b);
  fs.writeFileSync(sel, `select=${uniq.map(f => `eq(n\\,${f})`).join('+')},scale=${W}:${H},format=rgba`);
  try {
    const buf = await runFF(['-loglevel', 'error', '-i', video, '-an', '-filter_script:v', sel, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { stdout: 'buffer' });
    const m = new Map(); uniq.forEach((f, k) => { if ((k + 1) * W * H * 4 <= buf.length) m.set(f, buf.subarray(k * W * H * 4, (k + 1) * W * H * 4)); }); return m;
  } finally { fs.rmSync(sel, { force: true }); }
}
async function framesSheet(ours, ref, rows, file) {
  // the middle of every reference shot (ours at the same frame), 6 pairs a row
  const fr = ref.shots.map(s => Math.min(ref.frames - 1, Math.round((s.f0 + s.f1) / 2)));
  const W = 135, H = 240; const A = await grab(ours.source, fr.filter(f => f < ours.frames), W, H), B = await grab(ref.source, fr, W, H);
  const cols = 6, cw = 2 * W + 14, ch = H + 22; const rowsN = Math.ceil(fr.length / cols);
  const c = createCanvas(cols * cw, rowsN * ch); const g = c.getContext('2d'); g.fillStyle = '#2b2b2b'; g.fillRect(0, 0, c.width, c.height);
  const f = useFont('gothic'); setFont(g, f, 13);
  fr.forEach((fn, i) => {
    const x = (i % cols) * cw, y = Math.floor(i / cols) * ch;
    for (const [m, dx] of [[B, 0], [A, W + 2]]) { const px = m.get(fn); if (!px) continue; const id = g.createImageData(W, H); id.data.set(px); g.putImageData(id, x + dx, y + 20); }
    g.fillStyle = '#fff'; g.fillText(`#${i} ${(fn / ref.fps).toFixed(2)}s  参考 | こちら`, x + 2, y + 15);
  });
  fs.writeFileSync(file, await c.encode('png')); return file;
}
async function telopSheet(rows, file, ka = 1, kb = 1) {
  // both at the scale of a 1080-wide frame, so the sizes can be compared by eye
  const items = [];
  for (const r of rows) { try { items.push({ r, A: await loadImage(fs.readFileSync(r.a.crop)), B: await loadImage(fs.readFileSync(r.b.crop)) }); } catch { } }
  const sc = 0.5; let H = 10; const W = 1200;
  for (const it of items) H += Math.max(it.A.height * ka, it.B.height * kb) * sc + 30;
  const c = createCanvas(W, Math.max(40, Math.ceil(H))); const g = c.getContext('2d'); g.fillStyle = '#6f7378'; g.fillRect(0, 0, W, c.height);
  const f = useFont('gothic'); let y = 10;
  for (const { r, A, B } of items) {
    g.fillStyle = '#000'; setFont(g, f, 14);
    g.fillText(`参考 #${r.ref_id} | こちら #${r.ours_id}  出る ${r.d_f0 >= 0 ? '+' : ''}${r.d_f0} コマ  縦 ${r.d_y >= 0 ? '+' : ''}${r.d_y}%  大きさ ${r.size ?? '-'}%  塗り ΔE ${r.fill_dE ?? '-'}  縁 ${r.edge}  箱 ${r.box}`, 8, y + 16);
    const bw = Math.min(B.width * kb * sc, W / 2 - 16), aw = Math.min(A.width * ka * sc, W / 2 - 16);
    g.drawImage(B, 8, y + 22, bw, B.height * bw / B.width); g.drawImage(A, W / 2 + 4, y + 22, aw, A.height * aw / A.width);
    y += Math.max(A.height * aw / A.width, B.height * bw / B.width) + 30;
  }
  fs.writeFileSync(file, await c.encode('png')); return file;
}
function markdown(o, fps) {
  const L = [`# 参考との比較: 一致 ${o.pass} / ${o.total}`, '', '| 分野 | 項目 | こちら / 参考 | 判定 | 詳しく |', '|---|---|---|---|---|'];
  for (const i of o.items) L.push(`| ${i.area} | ${i.label} | ${i.value} | ${i.ok == null ? '目視' : i.ok ? 'OK' : '違う'} | ${i.detail || ''} |`);
  L.push('', '## テロップごと（こちら − 参考）', '', '| 参考 # | 文字 | 出る(コマ) | 消える(コマ) | 縦(%) | 横(%) | 大きさ(%) | 幅(%) | 塗り ΔE | 縁 | 箱 | 動き |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of o.telops) L.push(`| ${r.ref_id} | ${r.text.slice(0, 18)} | ${r.d_f0} | ${r.d_f1} | ${r.d_y} | ${r.d_x} | ${r.size ?? '-'} | ${r.width ?? '-'} | ${r.fill_dE ?? '-'} | ${r.edge} | ${r.box} | ${r.anim} |`);
  if (o.missing_telops.length) L.push('', '参考にあってこちらに無い: ' + o.missing_telops.map(t => `#${t.id} ${(t.f0 / fps).toFixed(2)}s「${t.text.replace(/\n/g, ' ')}」`).join('、'));
  if (o.extra_telops.length) L.push('', 'こちらにだけある: ' + o.extra_telops.map(t => `#${t.id} ${(t.f0 / fps).toFixed(2)}s「${t.text.replace(/\n/g, ' ')}」`).join('、'));
  if (o.sfx.length) { L.push('', '## 効果音', '', '| 秒 | 参考 | こちら | 秒の差 | 音量の差(dB) |', '|---|---|---|---|---|'); for (const r of o.sfx) L.push(`| ${r.t.toFixed(2)} | ${r.name} | ${r.ours ?? '無い'} | ${r.d_t ?? '-'} | ${r.d_gain ?? '-'} |`); }
  L.push('', '## カット（参考のカット位置、こちらのずれ）', '', o.cuts.map(c => `${c.ref}${c.d == null ? '(無い)' : c.d ? `(${c.d > 0 ? '+' : ''}${c.d})` : ''}`).join(' '));
  return L.join('\n');
}
