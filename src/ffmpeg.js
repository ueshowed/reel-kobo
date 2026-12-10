// Finding and running ffmpeg on Windows and macOS.
// Order: REEL_KOBO_FFMPEG -> ffmpeg-static (npm) -> ~/.reel-kobo/bin (reel-kobo setup; a plugin install skips npm scripts) -> ffmpeg on PATH.
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { homeDir } from './knowledge.js';

const require = createRequire(import.meta.url);
let cached = null;
export const localFfmpeg = () => path.join(homeDir(), 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
export function resetFfmpegPath() { cached = null; }
export function ffmpegPath() {
  if (cached) return cached;
  const cands = [];
  if (process.env.REEL_KOBO_FFMPEG) cands.push(process.env.REEL_KOBO_FFMPEG);
  try { const p = require('ffmpeg-static'); if (p) cands.push(p); } catch { }
  cands.push(localFfmpeg());
  cands.push(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  for (const c of cands) {
    const ok = (c.includes('/') || c.includes('\\')) ? fs.existsSync(c) : spawnSync(c, ['-version'], { stdio: 'ignore' }).status === 0;
    if (ok) return (cached = c);
  }
  throw new Error('ffmpeg が見つかりません。`reel-kobo setup --only ffmpeg`（Claude からは kobo_setup）で入れるか、ffmpeg を入れて PATH に通すか、REEL_KOBO_FFMPEG に場所を書いてください。');
}

// Run ffmpeg; resolves with stderr text (or stdout with { stdout: true }). Rejects with the last lines on a non-zero exit.
export function runFF(args, { onLine, stdout } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), ['-hide_banner', '-nostdin', ...args], { stdio: ['ignore', stdout ? 'pipe' : 'ignore', 'pipe'], windowsHide: true });
    let err = '', so = ''; const chunks = [];
    if (stdout === 'buffer') p.stdout.on('data', (d) => chunks.push(d));
    else if (stdout) { p.stdout.setEncoding(stdout === 'binary' ? 'latin1' : 'utf8'); p.stdout.on('data', (d) => { so += d; }); }
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => { err += d; if (err.length > 4e6) err = err.slice(-2e6); if (onLine) for (const l of d.split(/\r|\n/)) if (l.trim()) onLine(l); });
    p.on('error', reject);
    p.on('close', (code) => code === 0 ? resolve(stdout === 'buffer' ? Buffer.concat(chunks) : stdout ? so : err) : reject(new Error(`ffmpeg failed (${code}): ` + err.split(/\r?\n/).filter(Boolean).slice(-6).join(' | '))));
  });
}

// Media info from `ffmpeg -i` (ffprobe is not shipped by ffmpeg-static).
const infoCache = new Map();
export function mediaInfo(file) {
  if (infoCache.has(file)) return infoCache.get(file);
  const r = spawnSync(ffmpegPath(), ['-hide_banner', '-nostdin', '-i', file], { encoding: 'utf8', windowsHide: true });
  const o = (r.stderr || '') + (r.stdout || '');
  const info = { w: 0, h: 0, fps: 0, dur: 0, ch: 0, rot: 0 };
  let m = o.match(/Duration: (\d+):(\d+):([\d.]+)/); if (m) info.dur = +m[1] * 3600 + +m[2] * 60 + +m[3];
  m = o.match(/Video: .*?, (\d{2,5})x(\d{2,5})/); if (m) { info.w = +m[1]; info.h = +m[2]; }
  m = o.match(/Video: .*?([\d.]+) fps/); if (m) info.fps = +m[1];
  m = o.match(/Audio: .*?Hz, (mono|stereo|[\d.]+)/); if (m) info.ch = m[1] === 'mono' ? 1 : 2;
  m = o.match(/rotate\s*:\s*(-?\d+)|displaymatrix: rotation of (-?[\d.]+)/); if (m) info.rot = +(m[1] || m[2]);
  // phones store portrait video as landscape + a rotation; ffmpeg turns the frames upright when decoding, so the
  // size we place and crop by is the upright one (coded_w/coded_h keep the stored size)
  if (Math.abs(Math.round(info.rot)) % 180 === 90) { info.coded_w = info.w; info.coded_h = info.h; [info.w, info.h] = [info.h, info.w]; }
  m = o.match(/Video: [^\n]*?(bt2020[^,)]*|arib-std-b67|smpte2084)/); if (m) info.hdr = /arib-std-b67/.test(o) ? 'hlg' : /smpte2084/.test(o) ? 'pq' : 'bt2020';
  infoCache.set(file, info);
  return info;
}

// Integrated loudness and true peak (ebur128).
export async function measureLoudness(file) {
  const o = await runFF(['-nostats', '-i', file, '-map', '0:a', '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const I = [...o.matchAll(/^\s+I:\s+([-\d.]+) LUFS/gm)].pop();
  const P = [...o.matchAll(/^\s+Peak:\s+([-\d.inf]+) dBFS/gm)].pop();
  return { lufs: I ? +I[1] : -70, peak: P && !/inf/.test(P[1]) ? +P[1] : -120 };
}

// Encoders that this ffmpeg has (for picking the H.264 encoder).
let encCache = null;
export function hasEncoder(name) {
  if (!encCache) { const r = spawnSync(ffmpegPath(), ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true }); encCache = r.stdout || ''; }
  return new RegExp('\\s' + name + '\\s').test(encCache);
}
