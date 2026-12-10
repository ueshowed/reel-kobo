// Speech: transcription (whisper.cpp) and the 10 ms loudness of the voice band.
// whisper.cpp is found from REEL_KOBO_WHISPER / REEL_KOBO_WHISPER_MODEL or ~/.reel-kobo/config.json { "whisper": { "cli", "model" } }.
// Results are cached next to the source: <dir>/_analysis/<name>/whisper.json (the same place the earlier tools used).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { runFF } from '../ffmpeg.js';
import { homeDir } from '../knowledge.js';

export function config() { try { return JSON.parse(fs.readFileSync(path.join(homeDir(), 'config.json'), 'utf8')); } catch { return {}; } }

export function whisperPaths() {
  const c = config().whisper || {};
  const cli = process.env.REEL_KOBO_WHISPER || c.cli, model = process.env.REEL_KOBO_WHISPER_MODEL || c.model;
  if (!cli || !fs.existsSync(cli) || !model || !fs.existsSync(model)) return null;
  return { cli, model };
}

// tokens: [{ t (s), text, seg (index of its segment) }], segments: [{ from, to, text }]
const PUNCT_ONLY = /^[、。,.!?！？ー〜～…]+$/;
export function parseWhisper(j) {
  const tokens = [], segments = []; let prev = null;
  for (const s of j.transcription || []) {
    const tx = (s.text || '').trim(); if (!tx) continue;
    const from = s.offsets.from / 1000, to = s.offsets.to / 1000;
    const tks = [];
    for (const tk of s.tokens || []) {
      if (/^\[_/.test(tk.text)) continue;
      const t = tk.t_dtw >= 0 ? tk.t_dtw / 100 : tk.offsets.from / 1000;
      const text = (tk.text || '').replace(/\s/g, ''); if (text) tks.push({ t, text });
    }
    const wt = tks.filter(k => !PUNCT_ONLY.test(k.text)).map(k => k.t);
    const cur = { tx, from, to, wt, run: prev && prev.tx === tx ? prev.run + 1 : 1 };
    const last = prev; prev = cur;
    if (last && last.tx === tx && from - last.to < 1 && !realRepeat(cur, last)) continue;
    const seg = segments.length;
    segments.push({ from, to, text: tx.replace(/\s/g, '') });
    for (const k of tks) tokens.push({ ...k, seg });
  }
  return { tokens, segments };
}
// whisper sometimes repeats a segment right after itself (a loop over noise / music, or the last line twice). The same words
// can also really be said twice in a row (a question asked quietly while getting ready, then for real; 作ります 作ります).
// The segment times of the two then touch, so they cannot tell; the word times (DTW) can: a real second line has its
// words spread over its own time, after the first line's words. A copy has its words piled on one time, on the first
// line's words or outside its own time, or comes a third time in a row.
function realRepeat(b, a) {
  const n = b.wt.length; if (b.run > 2 || n < 2 || b.to - b.from < 0.3) return false;
  const lo = Math.min(...b.wt), hi = Math.max(...b.wt);
  if (hi - lo < 0.05 * (n - 1)) return false;                         // piled on one time
  if (a.wt.length && lo <= Math.max(...a.wt)) return false;            // on the first line's words
  const med = [...b.wt].sort((x, y) => x - y)[Math.floor(n / 2)];
  return med >= b.from - 0.5 && med <= b.to + 0.5;                     // its words are in its own time
}

export async function transcribe(media, { prompt, onProgress } = {}) {
  media = path.resolve(media);
  const name = path.basename(media, path.extname(media));
  const dir = path.join(path.dirname(media), '_analysis', name); fs.mkdirSync(dir, { recursive: true });
  const cache = path.join(dir, 'whisper.json');
  if (fs.existsSync(cache)) return { ...parseWhisper(JSON.parse(fs.readFileSync(cache, 'utf8'))), cached: true, file: cache };
  const w = whisperPaths();
  if (!w) throw new Error('whisper.cpp が設定されていません。~/.reel-kobo/config.json に { "whisper": { "cli": "whisper-cli のパス", "model": "ggml-large-v3-turbo-q8_0.bin のパス" } } を書いてください（モデルは英字だけのパスに置く）。');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-wh-'));
  try {
    const wav = path.join(tmp, 'a.wav');
    await runFF(['-loglevel', 'error', '-y', '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
    onProgress && onProgress('whisper: ' + name);
    const args = ['-m', w.model, '-l', 'ja', '-t', String(Math.max(2, os.cpus().length - 2)), '-nfa', '--dtw', 'large.v3.turbo', '-ojf', '-of', path.join(tmp, 'out'), '-np', '-f', wav];
    if (prompt) args.push('--prompt', prompt);
    // async: a sync spawn would freeze the MCP server (kobo_job could not answer) for the whole transcription
    const r = await new Promise((ok) => {
      const p = spawn(w.cli, args, { windowsHide: true }); let stderr = '';
      p.stderr.on('data', d => { stderr = (stderr + d).slice(-20000); }); p.stdout.on('data', () => { });
      p.on('error', e => ok({ status: -1, stderr: e.message })); p.on('close', code => ok({ status: code, stderr }));
    });
    if (r.status !== 0 || !fs.existsSync(path.join(tmp, 'out.json'))) throw new Error('whisper が失敗しました: ' + (r.stderr || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' | '));
    fs.copyFileSync(path.join(tmp, 'out.json'), cache);
    return { ...parseWhisper(JSON.parse(fs.readFileSync(cache, 'utf8'))), cached: false, file: cache };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// 10 ms dB of a band (default the voice band 200-4000 Hz). Returns Float32Array of dB.
const envCache = new Map();
export async function envelope(media, { low = 200, high = 4000 } = {}) {
  const key = `${path.resolve(media)}|${low}|${high}`;
  if (envCache.has(key)) return envCache.get(key);
  const pcm = await runFF(['-loglevel', 'error', '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-af', `highpass=f=${low},lowpass=f=${high}`, '-f', 's16le', '-'], { stdout: 'buffer' });
  const n = Math.floor(pcm.length / 2 / 160); const db = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < 160; k++) { const v = pcm.readInt16LE((i * 160 + k) * 2) / 32768; s += v * v; } db[i] = 10 * Math.log10(s / 160 + 1e-12); }
  envCache.set(key, db);
  return db;
}
// threshold of "voice": a quiet percentile of the track + margin (the noise floor of the place)
export function voiceThreshold(db, above = 9) { const s = Array.from(db).sort((a, b) => a - b); return s[Math.floor(s.length * 0.15)] + above; }
