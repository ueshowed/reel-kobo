// Fonts for telops, found the same way on Windows and macOS.
// Logical names: gothic (Noto Sans JP Black), serif (Noto Serif JP Black), round (M PLUS Rounded 1c Black).
// Search order: REEL_KOBO_FONTS, ~/.reel-kobo/fonts, the OS font folders. `reel-kobo fonts` downloads the OFL files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GlobalFonts } from '@napi-rs/canvas';
import { homeDir } from '../knowledge.js';

export const FONTS = {
  gothic: { family: 'Noto Sans JP', weight: 900, files: ['NotoSansJP-Black.otf', 'NotoSansJP-Black.ttf', 'NotoSansJP[wght].ttf', 'NotoSansJP-VF.ttf', 'NotoSansJP-VariableFont_wght.ttf', 'NotoSansCJKjp-Black.otf'],
    url: 'https://raw.githubusercontent.com/google/fonts/main/ofl/notosansjp/NotoSansJP%5Bwght%5D.ttf', save: 'NotoSansJP[wght].ttf' },
  serif: { family: 'Noto Serif JP', weight: 900, files: ['NotoSerifJP-Black.otf', 'NotoSerifJP-Black.ttf', 'NotoSerifJP[wght].ttf', 'NotoSerifJP-VF.ttf', 'NotoSerifJP-VariableFont_wght.ttf', 'NotoSerifCJKjp-Black.otf'],
    url: 'https://raw.githubusercontent.com/google/fonts/main/ofl/notoserifjp/NotoSerifJP%5Bwght%5D.ttf', save: 'NotoSerifJP[wght].ttf' },
  round: { family: 'M PLUS Rounded 1c', weight: 900, files: ['MPLUSRounded1c-Black.ttf'],
    url: 'https://raw.githubusercontent.com/google/fonts/main/ofl/mplusrounded1c/MPLUSRounded1c-Black.ttf', save: 'MPLUSRounded1c-Black.ttf' },
  kr: { family: 'Noto Sans KR', weight: 400, files: ['NotoSansKR[wght].ttf', 'NotoSansKR-VariableFont_wght.ttf', 'NotoSansKR-Regular.otf'],
    url: 'https://raw.githubusercontent.com/google/fonts/main/ofl/notosanskr/NotoSansKR%5Bwght%5D.ttf', save: 'NotoSansKR[wght].ttf' },
  antique: { family: 'Zen Antique', weight: 400, files: ['ZenAntique-Regular.ttf'],
    url: 'https://raw.githubusercontent.com/google/fonts/main/ofl/zenantique/ZenAntique-Regular.ttf', save: 'ZenAntique-Regular.ttf' }
};

export function fontDirs() {
  const d = [];
  if (process.env.REEL_KOBO_FONTS) d.push(...process.env.REEL_KOBO_FONTS.split(path.delimiter));
  d.push(path.join(homeDir(), 'fonts'));
  if (process.platform === 'win32') {
    d.push(path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'));
    if (process.env.LOCALAPPDATA) d.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
  } else if (process.platform === 'darwin') {
    d.push(path.join(os.homedir(), 'Library', 'Fonts'), '/Library/Fonts', '/System/Library/Fonts', '/System/Library/Fonts/Supplemental');
  } else d.push(path.join(os.homedir(), '.fonts'), '/usr/share/fonts', '/usr/local/share/fonts');
  return d.filter(x => x && fs.existsSync(x));
}

const loaded = new Map();   // key -> { alias, weight, variable }
// Resolve a style's font (logical name or a file path) and register it. Returns { alias, weight, variable }.
export function useFont(spec) {
  const key = String(spec || 'gothic');
  if (loaded.has(key)) return loaded.get(key);
  let file = null, weight = 900;
  if (FONTS[key]) {
    weight = FONTS[key].weight;
    outer: for (const name of FONTS[key].files) for (const d of fontDirs()) { const p = path.join(d, name); if (fs.existsSync(p)) { file = p; break outer; } }
    if (!file) throw new Error(`フォント「${FONTS[key].family}」が見つかりません。\`npx reel-kobo fonts\` で取ってくるか（OFL・無料）、REEL_KOBO_FONTS にフォントのフォルダを書いてください。`);
  } else if (fs.existsSync(key)) file = key;
  else {
    // an installed family name, e.g. "Noto Serif JP Black" / "HGMinchoE": weight words become the weight
    const W = { thin: 100, extralight: 200, light: 300, regular: 400, medium: 500, semibold: 600, bold: 700, extrabold: 800, heavy: 800, black: 900 };
    const m = key.match(/^(.*?)[\s-]+(Thin|ExtraLight|Light|Regular|Medium|SemiBold|Bold|ExtraBold|Heavy|Black)$/i);
    const family = m ? m[1] : key; weight = m ? W[m[2].toLowerCase()] : 400;
    const logical = Object.values(FONTS).find(f => f.family.toLowerCase() === family.toLowerCase());
    if (logical) { const k2 = Object.keys(FONTS).find(k => FONTS[k] === logical); const r = { ...useFont(k2), weight }; loaded.set(key, r); return r; }
    if (!GlobalFonts.has(family)) throw new Error('フォントが見つかりません: ' + key);
    const r = { alias: `"${family}"`, weight, variable: true, file: null }; loaded.set(key, r); return r;
  }
  const alias = 'kobo_' + loaded.size;
  if (!GlobalFonts.registerFromPath(file, alias)) throw new Error('フォントを読めません: ' + file);
  const variable = /\[wght\]|-VF|VariableFont/i.test(path.basename(file));
  const r = { alias, weight, variable, file };
  loaded.set(key, r);
  return r;
}
export function setFont(ctx, f, px) {
  ctx.font = `${f.weight} ${px}px ${f.alias}`;
  ctx.fontVariationSettings = f.variable ? `'wght' ${f.weight}` : 'normal';
}

export async function downloadFonts(onLine = () => { }) {
  const dir = path.join(homeDir(), 'fonts'); fs.mkdirSync(dir, { recursive: true });
  for (const [k, f] of Object.entries(FONTS)) {
    const have = fontDirs().some(d => f.files.some(n => fs.existsSync(path.join(d, n))));
    if (have) { onLine(`${f.family}: もう入っています`); continue; }
    onLine(`${f.family}: ダウンロード中…`);
    const res = await fetch(f.url); if (!res.ok) throw new Error(`${f.family} を取れません (${res.status})`);
    fs.writeFileSync(path.join(dir, f.save), Buffer.from(await res.arrayBuffer()));
    onLine(`${f.family}: ${dir} に保存（SIL Open Font License）`);
    void k;
  }
}
