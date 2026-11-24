// A reference reading -> a storyboard (the input of `reel-kobo build`) that copies the reference: cut lengths, framings and
// zooms, telops (text, look, place, frames, motion), overlays, sound effects (which and when), BGM (song, where, how loud)
// and the colour grade. With a shot map (the reference was cut from our footage) the cuts get their source seconds; else
// they keep only their lengths and the AI fills in which source second to use.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { styleFromTelop } from './match.js';
import { statsOf, curvesFor, vignetteFor } from './color.js';
import { runFF, mediaInfo } from '../ffmpeg.js';

const ANIM = [[/^stamp/, 'stamp'], [/^pop/, 'pop'], [/choko|zoom-in/, 'choko'], [/slam|drop from above/, 'slam'], [/wipe|type/, 'wipe'], [/^fade/, 'fade']];
const animOf = (g) => { for (const [re, k] of ANIM) if (re.test(String(g || ''))) return k; return null; };

// colour of our source as the reference would show it: frames at the mapped seconds, cropped to the framing
async function sourceColour(items) {
  const list = [];
  for (const it of items) {
    const mi = mediaInfo(it.file); const W = 216, H = Math.round(216 * mi.h / mi.w);
    const buf = await runFF(['-loglevel', 'error', '-ss', Math.max(0, it.t).toFixed(3), '-i', it.file, '-an', '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=area,format=rgb24`, '-f', 'rawvideo', '-'], { stdout: 'buffer' }).catch(() => null);
    if (!buf || buf.length < W * H * 3) continue;
    // the framing window (same arithmetic as the renderer), resampled to 216 x 384
    const fr = it.framing || { s: 1, cx: 0.5, cy: 0.5 }; const k = Math.min((9 / 16) / W, 1 / H) * fr.s; const ww = (9 / 16) / k, wh = 1 / k;
    const x0 = fr.cx * W - ww / 2, y0 = fr.cy * H - wh / 2; const out = Buffer.alloc(216 * 384 * 3);
    for (let y = 0; y < 384; y++) for (let x = 0; x < 216; x++) {
      const sx = Math.min(W - 1, Math.max(0, Math.round(x0 + (x + 0.5) * ww / 216 - 0.5))), sy = Math.min(H - 1, Math.max(0, Math.round(y0 + (y + 0.5) * wh / 384 - 0.5)));
      for (let c = 0; c < 3; c++) out[(y * 216 + x) * 3 + c] = buf[(sy * W + sx) * 3 + c];
    }
    list.push({ px: out, boxes: it.boxes || [] });
  }
  return statsOf(list);
}

export async function referenceToStoryboard(ref, { map, sources = {}, refDir, onProgress } = {}) {
  const log = (s) => onProgress && onProgress(s);
  const fps = ref.fps; const r3 = (x) => Math.round(x * 1000) / 1000;
  const sb = { fps, comment: `参考 ${path.basename(ref.source)} の写し（reel-kobo template）。OCR の文字は誤読があるので、telops の text を画で確かめて直す。`, sources: {}, framings: {}, cuts: [], telops: [], overlays: [], sfx: [], styles: {}, jet_gap: 99 };
  for (const [k, v] of Object.entries(sources)) sb.sources[k] = v;
  // ---- framings: the measured ones, rounded and shared
  const fkey = (f) => `F${Math.round(f.s * 20) / 20}_${Math.round(f.cx * 50) / 50}_${Math.round(f.cy * 50) / 50}`;
  const byShot = new Map((map || []).map(m => [m.i, m]));
  for (const sh of ref.shots) {
    const m = byShot.get(sh.i);
    const cut = { len: sh.sec, note: `参考 #${sh.i}（${(sh.f0 / fps).toFixed(2)} 秒〜）` };
    if (m && m.src) {
      const fr = m.framing && m.framing.r > 0.5 ? m.framing : { s: 1, cx: 0.5, cy: 0.5 };
      const key = fkey(fr); if (!sb.framings[key]) sb.framings[key] = { s: +(Math.round(fr.s * 20) / 20).toFixed(2), cx: +(Math.round(fr.cx * 50) / 50).toFixed(2), cy: +(Math.round(fr.cy * 50) / 50).toFixed(2) };
      Object.assign(cut, { src: m.src, in: r3(m.in), out: r3(m.in + (sh.f1 - sh.f0) / fps), framing: key, exact: true, jet: false });
    } else Object.assign(cut, { src: null, in: null, out: null, framing: null, todo: 'どの素材の何秒を使うか（長さ len 秒）' });
    if (sh.zoom && sh.zoom.scale && Math.abs(sh.zoom.scale - 1) >= 0.015) cut.zoom = sh.zoom.scale > 1 ? { from: 1, to: sh.zoom.scale } : { from: +(1 / sh.zoom.scale).toFixed(3), to: 1 };
    sb.cuts.push(cut);
  }
  // ---- telops: text, a style made from the measured look, place, exact frames, motion
  for (const t of ref.telops) {
    const key = `r${t.id}`; sb.styles[key] = { ...styleFromTelop(t, {}), fit_width: t.px1080 && t.px1080.ink_w ? t.px1080.ink_w : undefined };
    const tel = { text: t.text, style: key, frame: t.f0, frame_end: t.f1, x: t.px1080.x_center, y: t.px1080.y_center, note: `参考 #${t.id}` };
    const a = animOf(t.anim && t.anim.guess); if (a) tel.anim = a;
    // a picture shown with this telop (the reference's crop as a stand-in)
    if (t.pictures && t.pictures[0] && t.pictures[0].crop) { const pc = t.pictures[0]; tel.insert = { png: pc.crop, x: +(pc.x + pc.w / 2).toFixed(4), y: +(pc.y + pc.h / 2).toFixed(4), width: pc.w, border: 0, note: "参考の挿絵（自分の画に差し替える）" }; }
    sb.telops.push(tel);
  }
  for (const o of ref.overlays || []) {
    if (o.kind === 'insert') {
      // the picture as the reference shows it (its box, a little wider), as a stand-in to be replaced with our own
      const dir = path.join(refDir || path.dirname(o.crop || os.tmpdir()), 'inserts'); fs.mkdirSync(dir, { recursive: true });
      const B = { x: Math.max(0, o.box.x - 0.01), y: Math.max(0, o.box.y - 0.006), w: Math.min(1 - Math.max(0, o.box.x - 0.01), o.box.w + 0.02), h: Math.min(1 - Math.max(0, o.box.y - 0.006), o.box.h + 0.012) };
      const png = path.join(dir, `${o.id}.png`); const mid = Math.round((o.f0 + o.f1) / 2);
      await runFF(['-loglevel', 'error', '-y', '-i', ref.source, '-an', '-vf', `select=eq(n\\,${mid}),crop=iw*${B.w.toFixed(4)}:ih*${B.h.toFixed(4)}:iw*${B.x.toFixed(4)}:ih*${B.y.toFixed(4)}`, '-frames:v', '1', '-fps_mode', 'passthrough', png]);
      sb.overlays.push({ png, frame: o.f0, frame_end: o.f1, x: +(B.x + B.w / 2).toFixed(4), y: +(B.y + B.h / 2).toFixed(4), width_frac: +B.w.toFixed(4), layer: 'insert', note: `参考 ${o.id}（文字の多い画像。自分の画に差し替える）` });
      continue;
    }
    const key = `r${o.id}`; sb.styles[key] = styleFromTelop(o, {});
    for (const [s, e] of o.spans) sb.overlays.push({ text: o.text, style: key, frame: s, frame_end: e, x: o.px1080.x_center, y: o.px1080.y_center, layer: 'title', note: `参考 ${o.id}（カットをまたいで居続ける）` });
  }
  // ---- sound effects: the sure ones at their seconds, as loud as in the reference
  // the very file that matched (another file of the same name may be trimmed or set to another level)
  if (ref.sfx) for (const h of ref.sfx.hits.filter(x => x.sure)) sb.sfx.push({ name: h.file && fs.existsSync(h.file) ? h.file : h.name, at: +Math.max(0, h.t).toFixed(3), volume: +Math.min(2, Math.pow(10, h.gain_db / 20)).toFixed(3), why: `参考 ${h.t.toFixed(2)} 秒 z ${h.z}` });
  // ---- BGM: where it is heard and from which second of the song
  if (ref.bgm && ref.bgm.file) {
    const segs = ref.bgm.heard.map(h => ({ from: h.from, to: h.to, song_at: h.song_at }));
    // the 1-s windows are coarse at the start: a song that starts inside the video starts where its second 0 falls
    if (segs.length) { const lag = segs[0].song_at - segs[0].from; if (lag < 0 && segs[0].song_at < 1.5) { segs[0].from = +(-lag).toFixed(3); segs[0].song_at = 0; } else if (segs[0].from <= 1) segs[0].from = 0, segs[0].song_at = +lag.toFixed(3); }
    if (segs.length) segs[segs.length - 1].to = +(ref.frames / fps).toFixed(3);
    sb.bgm = { path: ref.bgm.file, segments: segs, lufs: ref.bgm.est_lufs ?? -30, fade_out: 0 };
  }
  // ---- colour: our source (as framed) moved to the reference
  if (map && ref.colour) {
    const items = [];
    for (const sh of ref.shots) { const m = byShot.get(sh.i); if (!m || !m.src || !sources[m.src]) continue; for (const p of [0.3, 0.7]) items.push({ file: sources[m.src], t: m.in + p * (sh.f1 - sh.f0) / fps, framing: m.framing }); }
    const ours = await sourceColour(items);
    if (ours) {
      const vig = await vignetteFor(ours.vignette, ref.colour.vignette);
      sb.grade = curvesFor(ours, ref.colour) + (vig ? `,vignette=angle=${vig}` : '');
      sb.colour_note = { ours_y: ours.y, ref_y: ref.colour.y, ours_sat: ours.sat, ref_sat: ref.colour.sat };
      log('grade: ' + sb.grade);
    }
  }
  return sb;
}
