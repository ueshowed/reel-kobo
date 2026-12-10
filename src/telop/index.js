// Telop PNGs: renderTelops(spec) keeps the spec format of the earlier renderer
// ({ scale, styles?, items: [{ out, style, text }] }); makeTelop() renders one telop (+ motion) and returns what a plan needs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { drawTelop } from './draw.js';
import { loadStyles, expand } from './styles.js';
import { renderAnim } from './anim.js';

export { loadStyles } from './styles.js';
export { downloadFonts } from './fonts.js';
export { lintTelop } from './lint.js';
export { renderAnim } from './anim.js';

export async function renderTelops(spec, { force = false } = {}) {
  const k = +spec.scale || 2;
  const styles = { ...loadStyles() };
  for (const [n, s] of Object.entries(spec.styles || {})) styles[n] = expand(s);
  const out = [];
  for (const it of spec.items) {
    const st = styles[it.style]; if (!st) throw new Error('スタイルがありません: ' + it.style);
    const p = path.normalize(it.out);
    if (!force && fs.existsSync(p)) { const { loadImage } = await import('@napi-rs/canvas'); const im = await loadImage(fs.readFileSync(p)); out.push({ out: it.out, w: im.width, h: im.height }); continue; }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const c = drawTelop(it.text, st, k);
    fs.writeFileSync(p, await c.encode('png'));
    out.push({ out: it.out, w: c.width, h: c.height });
  }
  return out;
}

// One telop for a 4K plan. Returns the plan "images" entries (still telop, with its motion frames in front of it).
// { text, style, outDir, f0, f1, x = 0.5, y, anim?, layer? }
export async function makeTelop({ text, style, outDir, f0, f1, x = 0.5, y = 0.55, anim, layer = 'sub', styles: extra }) {
  const styles = { ...loadStyles(), ...Object.fromEntries(Object.entries(extra || {}).map(([k, v]) => [k, expand(v)])) };
  const st = styles[style]; if (!st) throw new Error('スタイルがありません: ' + style + '（' + Object.keys(styles).join(', ') + '）');
  const h = crypto.createHash('md5').update(`${style}|${text}|${JSON.stringify(st)}` + (/<[a-z]+>/.test(String(text)) ? '|colortags2' : '')).digest('hex').slice(0, 12);   // 2026-12-05: outline/box learnt color tags; tagged telops drawn before that showed the tags as letters
  fs.mkdirSync(outDir, { recursive: true });
  const png = path.join(outDir, `${style}_${h}.png`);
  const [r] = await renderTelops({ scale: 2, styles: { [style]: st }, items: [{ out: png, style, text }] });
  const CW = 2160;
  const images = [];
  let start = f0;
  if (anim) {
    const a = await renderAnim(png, anim, [...String(text).replace(/\s/g, '')].length);
    for (const fr of a.frames) {
      if (start >= f1 - 1) break;
      images.push({ path: fr.path.replace(/\\/g, '/'), w: fr.w, h: fr.h, f0: start, f1: Math.min(f1 - 1, start + fr.n), x, y, width_frac: +(fr.w / CW).toFixed(6), layer, text, style, anim });
      start += fr.n;
    }
  }
  // text / style / anim ride along on the plan images (the renderers ignore them): the editor shows and edits them
  images.push({ path: png.replace(/\\/g, '/'), w: r.w, h: r.h, f0: start, f1, x, y, width_frac: +(r.w / CW).toFixed(6), layer, text, style, ...(anim ? { anim } : {}) });
  return { png, w: r.w, h: r.h, widthFrac: r.w / CW, images, wide: r.w > CW * 0.96 };
}
