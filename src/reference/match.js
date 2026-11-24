// From a reference reading to reproduction: a telop style made from a measured telop (with a side-by-side check image),
// and a "how close is our video to the reference" report (both read with the same analyzer).
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { drawTelop } from '../telop/draw.js';
import { loadStyles, expand } from '../telop/styles.js';
import { useFont, setFont } from '../telop/fonts.js';
import { homeDir } from '../knowledge.js';

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const lum = (h) => { const n = parseInt(String(h).slice(1, 7), 16); return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255); };
const hue = (h) => { const n = parseInt(String(h).slice(1, 7), 16); const r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b); const s = mx ? (mx - mn) / mx : 0; if (s < 0.25 || mx < 0.35) return mx > 0.8 ? 'white' : mx < 0.25 ? 'black' : 'grey'; const d = mx - mn; let hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hh = (hh * 60 + 360) % 360; return hh < 20 || hh >= 330 ? 'red' : hh < 45 ? 'orange' : hh < 70 ? 'yellow' : hh < 170 ? 'green' : hh < 260 ? 'blue' : 'purple'; };

// ---------------------------------------------------------------- style from a measured telop
const sat = (h) => { const n = parseInt(String(h).slice(1, 7), 16); const r = n >> 16, g = (n >> 8) & 255, b = n & 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx ? (mx - mn) / mx : 0; };
// letter size (1080-wide px) from the measured width of the widest line, with our own font: the OCR box height includes
// padding and shadow, the width does not (OCR box height / size came out 0.92 on our own captions but 1.1 on others)
function sizeFromWidth(t, text, font) {
  const lines = String(text || t.text).split('\n');
  const c = createCanvas(8, 8).getContext('2d'); const f = useFont(font); setFont(c, f, 100);
  const widest = Math.max(...lines.map(ln => c.measureText(ln).width / 100));
  if (t.ink && widest > 0) return Math.round((t.ink.w * 1080) / widest);   // the widest line sets the ink width
  const boxes = t.lines || []; let best = null;
  lines.forEach((ln, i) => { const b = boxes[i]; if (!b || !ln) return; const per = c.measureText(ln).width / 100; const s = (b.w * 1080) / per; if (!best || b.w > best.w) best = { w: b.w, s }; });
  return best ? Math.round(best.s) : null;
}
export function styleFromTelop(t, { font, kind, text } = {}) {
  const c = t.colors || {};
  // the reading of 2026-11-23 (look.js) knows boxes, glow / outline and the typeface; older readings go the old way
  if (c.edge_kind !== undefined) return styleFromLook(t, { font, kind, text });
  font = font || 'gothic';
  const lineH = t.px1080 ? t.px1080.line_h : 60;
  const size = sizeFromWidth(t, text, font) || Math.round(lineH / 0.92);
  // a real edge is near black, near white or a clearly different colour; mid tones next to the letters are the
  // anti-aliased rim of a soft shadow
  const edgeOk = c.edge && c.edge_em > 0.015 && Math.abs(lum(c.edge) - lum(c.fill || '#FFFFFF')) > 60 && (lum(c.edge) < 70 || lum(c.edge) > 210 || (sat(c.edge) > 0.5 && hue(c.edge) !== hue(c.fill || '#FFFFFF')));
  const k = kind || (edgeOk ? 'outline' : 'plain');
  const shadows = [{ color: '#000000', alpha: 0.38, blur: 0.15, dx: 0, dy: 0 }, { color: '#000000', alpha: 0.78, blur: 0.03, dx: 0.035, dy: 0.05 }];
  if (k === 'box') return { kind: 'box', font, size: Math.round(size), fill: c.edge && lum(c.edge) > 150 ? c.edge : '#FFFFFF', box_color: c.fill || '#000000', pad_x: 0.18, pad_y: 0.12, radius: 0.04, note: `参考 #${t.id} から` };
  if (k === 'band') {
    const body = c.edge && lum(c.edge) > 150 ? '#FFFFFF' : (c.edge || '#000000');
    return { kind: 'band', font, size, height: Math.round(lineH * 1.75), edge: 0, line: 0, edge_color: body, line_color: body, body1: body, body2: body, facets: [], slant: 0, max_width: 0.92, text_color: c.fill, text_dy: 0, shadow_dx: 2, shadow_dy: 2, shadow_color: '#000000', shadow_alpha: 1, note: `参考 #${t.id} から` };
  }
  if (k === 'outline') return { kind: 'outline', font, size, tracking: 0, max_width: 0.94, line_gap: 0.24, stroke: c.edge, stroke_width: Math.min(0.12, Math.max(0.02, c.edge_em)), outer: c.edge, outer_width: 0, split: 0.5, stops: [[0, c.fill_top || c.fill], [1, c.fill_bottom || c.fill]], shadows: [{ color: '#000000', alpha: 0.65, blur: 0.025, dx: 0, dy: 0.05 }], shadow_alpha: 0, close_holes: 0.03, note: `参考 #${t.id} から` };
  return { kind: 'plain', font, size, fill: c.fill || '#FFFFFF', line_gap: 0.22, shadows, note: `参考 #${t.id} から` };
}

function styleFromLook(t, { font, kind, text } = {}) {
  const c = t.colors || {};
  const f = font || (c.font && ['gothic', 'serif', 'round'].includes(c.font.guess) ? c.font.guess : 'gothic');
  const lineH = t.px1080 ? t.px1080.line_h : 60;
  const size = sizeFromWidth(t, text, f) || Math.round(lineH / 0.92);
  const note = `参考 #${t.id} から`;
  const fillTop = c.fill_top || c.fill || '#FFFFFF', fillBot = c.fill_bottom || c.fill || '#FFFFFF';
  const box = c.boxes && c.boxes[0];
  const sh = c.shadow && c.shadow.bands && c.shadow.bands[1] && c.shadow.bands[1].darker > 15 ? c.shadow : null;
  const dark = sh ? [{ color: '#000000', alpha: +Math.min(0.9, sh.bands[1].darker / 110).toFixed(2), blur: 0.06, dx: +Math.max(-0.15, Math.min(0.15, sh.dx_em || 0)).toFixed(3), dy: +Math.max(-0.15, Math.min(0.15, sh.dy_em || 0)).toFixed(3) }] : [];
  const k = kind || (box ? 'box' : c.edge && c.edge_kind === 'outline' ? 'outline' : c.edge && c.edge_kind === 'glow' ? 'glow' : 'plain');
  if (k === 'box') {
    const B = box || { w: (t.ink || t.box).w * 1.2, h: (t.ink || t.box).h * 1.5 }; const I = t.ink || t.box;
    return { kind: 'box', font: f, size, fill: fillTop, box_color: box ? box.color : (c.edge || '#000000'), pad_x: +Math.max(0.05, ((B.w - I.w) / 2 * 1080) / size).toFixed(3), pad_y: +Math.max(0.03, ((B.h - I.h) / 2 * 1920) / size).toFixed(3), radius: 0.02, note };
  }
  if (k === 'outline') {
    const w = Math.min(0.2, Math.max(0.02, c.edge_detail && c.edge_detail.width_em ? c.edge_detail.width_em : c.edge_em));
    return { kind: 'outline', font: f, size, tracking: 0, max_width: 0.96, line_gap: 0.24, stroke: c.edge, stroke_width: +w.toFixed(3), outer: c.edge2 || c.edge, outer_width: c.edge2 ? +(w * 0.8).toFixed(3) : 0, split: 0.5, stops: [[0, fillTop], [1, fillBot]], shadows: dark, shadow_alpha: 0, close_holes: 0.03, note };
  }
  if (k === 'glow') {
    const reach = Math.min(0.6, Math.max(0.05, (c.edge_detail && c.edge_detail.reach_em) || 0.15));
    return { kind: 'outline', font: f, size, tracking: 0, max_width: 0.96, line_gap: 0.24, stroke: fillTop, stroke_width: 0, outer: fillTop, outer_width: 0, split: 0.5, stops: [[0, fillTop], [1, fillBot]], shadows: [{ color: c.edge, alpha: 0.95, blur: +(reach * 0.35).toFixed(3), dx: 0, dy: 0, spread: 0.03 }, { color: c.edge, alpha: 0.7, blur: +(reach * 0.8).toFixed(3), dx: 0, dy: 0 }, ...dark], shadow_alpha: 0, close_holes: 0.03, note };
  }
  // a hard drop shadow (one side), else the measured soft darkening, else the usual soft shadow
  const hard = c.edge && c.edge_kind === 'shadow' ? [{ color: '#000000', alpha: 0.4, blur: 0.15, dx: 0, dy: 0 }, { color: c.edge, alpha: 0.8, blur: 0.03, dx: +Math.max(-0.12, Math.min(0.12, c.edge_detail.dx_em)).toFixed(3), dy: +Math.max(-0.12, Math.min(0.12, c.edge_detail.dy_em)).toFixed(3) }] : null;
  return { kind: 'plain', font: f, size, fill: fillTop, line_gap: 0.22, shadows: hard || (dark.length ? dark : [{ color: '#000000', alpha: 0.38, blur: 0.15, dx: 0, dy: 0 }]), note };
}

// reference crop (left) and our telop with the given style (right), same height of the letters
export async function compareStyle(t, style, outFile, text) {
  const ref = await loadImage(fs.readFileSync(t.crop));
  const ours = drawTelop(text || t.text, expand(style), 1);   // 1080-wide scale, as the crop is from a 1080 frame
  const H = Math.max(ref.height, ours.height) + 40, W = ref.width + ours.width + 60;
  const c = createCanvas(W, H); const g = c.getContext('2d');
  g.fillStyle = '#707478'; g.fillRect(0, 0, W, H);
  g.drawImage(ref, 20, 30); g.drawImage(ours, ref.width + 40, 30 + (ref.height - ours.height) / 2);
  const f = useFont('gothic'); setFont(g, f, 16); g.fillStyle = '#000'; g.fillText('参考', 20, 20); g.fillText('reel-kobo', ref.width + 40, 20);
  fs.writeFileSync(outFile, await c.encode('png'));
  return outFile;
}
export function saveStyle(key, style) {
  const p = path.join(homeDir(), 'styles.json');
  let cur = {}; try { cur = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { }
  cur[key] = style; fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(cur, null, 1));
  return p;
}

// ---------------------------------------------------------------- how close is a video to the reference
function profile(r) {
  const sec = r.seconds;
  const tel = r.telops.filter(t => t.text && [...t.text.replace(/\s/g, '')].length >= 2 && t.px1080);
  const sub = tel.filter(t => t.px1080.y_center > 0.35 && t.px1080.y_center < 0.75);   // captions in the middle band
  const byHue = {}; for (const t of tel) { const h = t.colors ? hue(t.colors.fill) : 'unknown'; byHue[h] = (byHue[h] || 0) + 1; }
  return {
    seconds: +sec.toFixed(2),
    median_shot_s: r.tempo.median_shot_s,
    cuts_per_10s: r.tempo.cuts_per_10s,
    telops_per_10s: +(tel.length / sec * 10).toFixed(2),
    caption_y: median(sub.map(t => t.px1080.y_center)),
    caption_line_px: median(sub.map(t => t.px1080.line_h)),
    caption_s: sub.length ? +median(sub.map(t => (t.f1 - t.f0) / r.fps)).toFixed(2) : null,
    animated_share: +(tel.filter(t => t.anim && t.anim.guess !== 'cut').length / Math.max(1, tel.length)).toFixed(2),
    sfx_with_telop_share: +(tel.filter(t => t.sfx_at != null).length / Math.max(1, tel.length)).toFixed(2),
    lufs: r.sound.lufs,
    colours: byHue
  };
}
// relative difference within t (equal values pass, also 0 and 0: a reference without telops compared with itself)
const rel = (t) => (a, b) => a === b || (b !== 0 && Math.abs(a - b) / Math.abs(b) <= t);
const ITEMS = [
  ['median_shot_s', 'カットの長さ（中央値・秒）', rel(0.2)],
  ['cuts_per_10s', '10 秒あたりのカット', rel(0.2)],
  ['telops_per_10s', '10 秒あたりのテロップ', rel(0.25)],
  ['caption_y', '字幕の縦の中心（0=上）', (a, b) => Math.abs(a - b) <= 0.03],
  ['caption_line_px', '字幕の文字の高さ（1080 幅 px）', rel(0.15)],
  ['caption_s', '字幕 1 枚の表示（中央値・秒）', rel(0.25)],
  ['animated_share', '動きの付いたテロップの割合', (a, b) => Math.abs(a - b) <= 0.15],
  ['sfx_with_telop_share', '出だしに音があるテロップの割合', (a, b) => Math.abs(a - b) <= 0.15],
  ['lufs', '音量（LUFS）', (a, b) => Math.abs(a - b) <= 1]
];
export function compareToReference(ours, ref) {
  const A = profile(ours), B = profile(ref);
  const rows = ITEMS.map(([k, label, ok]) => ({ item: label, ours: A[k], reference: B[k], ok: A[k] == null || B[k] == null ? null : ok(A[k], B[k]) }));
  const score = rows.filter(r => r.ok != null); const pass = score.filter(r => r.ok).length;
  const colourRow = { ours: A.colours, reference: B.colours };
  const md = ['| 項目 | こちら | 参考 | 判定 |', '|---|---|---|---|', ...rows.map(r => `| ${r.item} | ${r.ours ?? '-'} | ${r.reference ?? '-'} | ${r.ok == null ? '-' : r.ok ? 'OK' : '違う'} |`),
    `| テロップの塗りの色（数） | ${JSON.stringify(colourRow.ours)} | ${JSON.stringify(colourRow.reference)} | 目視 |`].join('\n');
  return { pass, total: score.length, rows, colours: colourRow, markdown: md };
}
