// Pre-check of an edit plan (the same plan JSON for CapCut Build, Render-Plan and reel-kobo render): finds, before
// anyone watches, the kinds of things editors were told again and again (feedback history):
//   voice    a cut inside a sound (word head / tail cut off), the next word's onset left at a cut end,
//            too little margin around a word
//   words    fillers and restarts left in (from the source transcript: CapCut captions or whisper), voice that
//            whisper wrote no words for (whisper drops fillers)
//   bgm      level vs the voice, silent stretches / ending early, the same song placed twice (looped), a weak hit at 0
//   sfx      not from the sound-effect library, two within 0.6 s, two in one subtitle, too many, no opener (interview)
//   picture  zoom too far, framing changed in the middle of one continuous phrase
//   feedback open feedback for this project: which ones the machine checks, which ones need eyes and ears
// Every finding is NG (fix it) / WARN (look at it) / INFO. Times are output times (m:ss.ss).
import fs from 'node:fs';
import path from 'node:path';
import { envelope, voiceThreshold, parseWhisper } from '../build/voice.js';
import { measureLoudness, mediaInfo } from '../ffmpeg.js';
import * as K from '../knowledge.js';
import { kindsOf, KIND_LABEL } from './kinds.js';

const STRONG_FILLERS = new Set(['え', 'えー', 'ええ', 'えぇ', 'ええと', 'えーと', 'えっと', 'えーっと', 'あの', 'あのー', 'あのう', 'あー', 'うーん', 'んー', 'えと']);
const WEAK_FILLERS = new Set(['その', 'なんか', 'まあ', 'まぁ', 'こう', 'ま', 'ん']);
const LATE = 0.15;                       // whisper token times run ~0.1-0.2 s late
const PUNCT = /^[、。,.!?！？ー〜～…]+$/;
const strip = (x) => x.replace(/[、。,.!?！？ー〜～…]/g, '');
const isFiller = (x) => STRONG_FILLERS.has(x) || WEAK_FILLERS.has(x);
const fillerLevel = (raw) => { const w = strip(raw); return STRONG_FILLERS.has(raw) || STRONG_FILLERS.has(w) ? 'WARN' : WEAK_FILLERS.has(w) ? 'INFO' : null; };
// b comes right after a in the same whisper segment (whisper cuts words into pieces: もらえたら -> も ら え た ら)
const glued = (a, b, gap = 0.3) => !!(a && b && !PUNCT.test(a.text) && (a.seg === undefined || a.seg === b.seg) && b.t - a.t >= -0.05 && b.t - a.t <= gap);

// Is token i of a source transcript a filler? -> { level, text, last (index of its last token) } or null.
//  whisper: pieces that together make a filler count as one (う+ーん, え+っと, ま+あ, な+ん+か) when they start a phrase
//           (after a pause, a comma, another segment or another filler). A 1-letter piece glued to the piece before it
//           is the inside of a word (もら|え|たら, いい|ん|じゃない), not a filler. A real filler starts a phrase.
//  capcut:  words are whole words, so a lone え is a filler; only ん glued to a word is part of it (する|ん|です).
export function fillerAt(tk, i) {
  const k = tk[i], w = strip(k.text);
  if (k.from === 'whisper') {
    const opensPhrase = (j) => { const p = tk[j - 1]; return !glued(p, tk[j]) || isFiller(strip(p.text)); };
    for (const n of [3, 2]) {
      const g = tk.slice(i, i + n);
      if (g.length < n || g.some(x => strip(x.text).length > 2 || PUNCT.test(x.text)) || !g.every((x, q) => q === 0 || glued(g[q - 1], x))) continue;
      const raw = g.map(x => x.text).join('').replace(/[、。,.!?！？…]/g, '');
      const lv = fillerLevel(raw);
      if (lv && opensPhrase(i)) return { level: lv, text: raw, last: i + n - 1 };
    }
    if (w.length === 1 && isFiller(w) && !opensPhrase(i)) return null;
  } else if (w === 'ん') {
    const p = tk[i - 1], nx = tk[i + 1];
    if ((glued(p, k, 0.25) && !isFiller(strip(p.text))) || (nx && glued(k, nx, 0.25) && !isFiller(strip(nx.text)))) return null;
  }
  const lv = fillerLevel(k.text);
  return lv ? { level: lv, text: k.text, last: i } : null;
}
const tc = (s) => { const m = Math.floor(s / 60); return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`; };
const r2 = (x) => Math.round(x * 100) / 100;

// ---- transcript of a source: CapCut captions (<project>/_work/captions_words.txt, keep fillers) or whisper.json
function captionsWords(project, base) {
  const f = path.join(project, '_work', 'captions_words.txt');
  if (!fs.existsSync(f)) return null;
  const txt = fs.readFileSync(f, 'utf8').replace(/^﻿/, '');
  const sec = txt.split(/^=== /m).find(s => s.split(/\r?\n/)[0].trim() === base);
  if (!sec) return null;
  const tokens = [];
  for (const m of sec.matchAll(/(\d+(?:\.\d+)?):(\S+)/g)) tokens.push({ t: +m[1], text: m[2], from: 'capcut' });
  return tokens.length ? tokens : null;
}
function whisperWords(file) {
  const j = path.join(path.dirname(file), '_analysis', path.basename(file, path.extname(file)), 'whisper.json');
  if (!fs.existsSync(j)) return null;
  try { return parseWhisper(JSON.parse(fs.readFileSync(j, 'utf8'))).tokens.map(k => ({ t: k.t - LATE, text: k.text, seg: k.seg, from: 'whisper' })); } catch { return null; }
}
const ownWords = (project, file) => captionsWords(project, path.basename(file, path.extname(file))) || whisperWords(file);

// ---- an edit copy has no transcript of its own (a 30p / upright copy of the video, a -16 LUFS voice track made by the
// build): it borrows the transcript of the source whose sound it is. The voice-band level curves (10 ms) are compared;
// the source that matches (r >= 0.8) gives its words, moved by the measured offset.
const MEDIA = /\.(mov|mp4|m4v|mkv|avi|mts|wav|m4a|mp3|aac|flac)$/i;
function transcribedSources(project) {
  const out = [];
  const walk = (d, depth) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory() || /^(node_modules|\.git|_render|_check|_backup|出力)$/.test(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.name !== '_analysis') { if (depth < 4) walk(p, depth + 1); continue; }
      let names; try { names = fs.readdirSync(d); } catch { continue; }
      for (const a of fs.readdirSync(p)) {
        if (!fs.existsSync(path.join(p, a, 'whisper.json'))) continue;
        const media = names.find(f => MEDIA.test(f) && path.parse(f).name === a);
        if (media) out.push(path.join(d, media));
      }
    }
  };
  walk(project, 0);
  return out;
}
// the shift d (in 10 ms steps) with a[i] ~ b[i - d] and its correlation; levels are clipped at each one's quiet floor
// (the noise and the gain of a copy differ, the speech curve does not)
export function levelMatch(a, b, maxShift = 3000) {
  const clip = (x) => { const s = Array.from(x).sort((p, q) => p - q), fl = s[Math.floor(s.length * 0.15)] ?? 0; return Float32Array.from(x, v => Math.max(v, fl)); };
  const A = clip(a), B = clip(b);
  const minOver = Math.max(300, 0.5 * Math.min(A.length, B.length));
  const corr = (X, Y, d, unit) => {   // unit: 10 ms samples per element
    let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (let i = Math.max(0, d); i < Math.min(X.length, Y.length + d); i++) { const x = X[i], y = Y[i - d]; n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; }
    if (n * unit < minOver) return -1;
    const v = (sxx - sx * sx / n) * (syy - sy * sy / n); return v > 0 ? (sxy - sx * sy / n) / Math.sqrt(v) : -1;
  };
  // 100 ms means first, then 10 ms around the best
  const down = (X) => { const o = new Float32Array(Math.floor(X.length / 10)); for (let i = 0; i < o.length; i++) { let s = 0; for (let k = 0; k < 10; k++) s += X[i * 10 + k]; o[i] = s / 10; } return o; };
  const a10 = down(A), b10 = down(B); let best = { d: 0, r: -1 };
  for (let d = -Math.floor(maxShift / 10); d <= Math.floor(maxShift / 10); d++) { const r = corr(a10, b10, d, 10); if (r > best.r) best = { d: d * 10, r }; }
  let fine = best;
  for (let d = best.d - 15; d <= best.d + 15; d++) { const r = corr(A, B, d, 1); if (r > fine.r) fine = { d, r }; }
  return fine;
}
async function borrowWords(project, file, partners, sourcesOf) {
  const fd = mediaInfo(file).dur || 0;
  const cands = [...new Set([...partners, ...sourcesOf()])].filter(c => path.resolve(c) !== path.resolve(file) && fs.existsSync(c) && ownWords(project, c));
  cands.sort((x, y) => (partners.includes(y) - partners.includes(x)) || Math.abs((mediaInfo(x).dur || 0) - fd) - Math.abs((mediaInfo(y).dur || 0) - fd));
  let a; try { a = await envelope(file, { low: 200, high: 3500 }); } catch { return null; }
  for (const c of cands.slice(0, 8)) {
    let b; try { b = await envelope(c, { low: 200, high: 3500 }); } catch { continue; }
    const m = levelMatch(a, b);
    if (m.r >= 0.8) return { from: c, shift: m.d / 100, r: m.r, tokens: ownWords(project, c).map(k => ({ ...k, t: k.t + m.d / 100 })) };
  }
  return null;
}

function islands(active, bridge = 10, minLen = 6) {
  const out = []; let s = -1, lastOn = -1e9;
  for (let i = 0; i <= active.length; i++) {
    const on = i < active.length && active[i];
    if (on) { if (s < 0 || i - lastOn > bridge) { if (s >= 0 && lastOn - s + 1 >= minLen) out.push([s, lastOn + 1]); s = i; } lastOn = i; }
  }
  if (s >= 0 && lastOn - s + 1 >= minLen) out.push([s, lastOn + 1]);
  return out;
}

const audioCache = new Map();
async function sourceAudio(file) {
  if (audioCache.has(file)) return audioCache.get(file);
  const v = await envelope(file, { low: 200, high: 3500 });
  const c = await envelope(file, { low: 3500, high: 7900 });
  const thrV = voiceThreshold(v, 9), thrC = voiceThreshold(c, 9);
  const n = Math.min(v.length, c.length);
  const active = new Uint8Array(n), strong = new Uint8Array(n);
  // the noise floor of the place right there (cafeteria, street, music): 20th percentile of 0.5 s blocks, the lowest
  // within +-1.5 s. Against one threshold for the whole file, a noisy stretch reads as "voice all the way".
  const B = 50, nb = Math.ceil(n / B), bp = new Float32Array(nb), bpc = new Float32Array(nb);
  for (let k = 0; k < nb; k++) {
    const a = Array.from(v.subarray(k * B, Math.min(n, k * B + B))).sort((x, y) => x - y), b = Array.from(c.subarray(k * B, Math.min(n, k * B + B))).sort((x, y) => x - y);
    bp[k] = a[Math.floor(a.length * 0.2)]; bpc[k] = b[Math.floor(b.length * 0.2)];
  }
  const floorAt = (arr, k) => { let m = Infinity; for (let j = Math.max(0, k - 3); j <= Math.min(nb - 1, k + 3); j++) m = Math.min(m, arr[j]); return m; };
  for (let i = 0; i < n; i++) {
    const k = Math.floor(i / B), fv = floorAt(bp, k), fc = floorAt(bpc, k);
    active[i] = v[i] > Math.max(thrV, fv + 8) || c[i] > Math.max(thrC, fc + 8) ? 1 : 0;
    strong[i] = v[i] > Math.max(thrV + 6, fv + 14) ? 1 : 0;
  }
  const r = { v, c, thrV, thrC, active, strong, n };
  audioCache.set(file, r);
  return r;
}
const count = (arr, a, b) => { let k = 0; for (let i = Math.max(0, a); i < Math.min(arr.length, b); i++) k += arr[i]; return k; };

export async function precheck(planPath, { video, type, project, onProgress } = {}) {
  const log = onProgress || (() => { });
  planPath = path.resolve(planPath);
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8').replace(/^﻿/, ''));
  const fps = plan.fps || 30;
  const name = path.basename(planPath, '.json');
  project = project || path.dirname(path.dirname(planPath));
  const items = []; const add = (level, area, sec, msg) => items.push({ level, area, at: sec == null ? '' : tc(sec), sec, msg });
  const shots = plan.shots || []; let f = 0;
  const S = shots.map((s, i) => { const o = { i, f0: f, n: s.frames, a: +s.src_in, b: +s.src_in + s.frames / fps, video: s.video || plan.video, voice: s.voice === undefined ? plan.voice : s.voice, framing: s.framing, speed: s.speed || 1, mute: !!s.mute, note: s.note || '' }; f += s.frames; return o; });
  const F = f, T = F / fps;
  type = type || (/Make-Meiji/i.test(plan.comment || '') ? 'interview' : null);
  const sfxAll = plan.sfx || [];
  const isVoice = (x) => /voice/i.test(path.basename(x.path));
  const isBgm = (x) => /bgm/i.test(path.basename(x.path)) || (!isVoice(x) && x.duration >= 0.5 * T && x.f0 <= 3);
  const voiceMix = sfxAll.find(isVoice);
  const bgms = sfxAll.filter(isBgm);
  const sfx = sfxAll.filter(x => !isVoice(x) && !isBgm(x));
  const telops = mergeTelops(plan.images || []);
  const out = await outputVoice(voiceMix, fps);

  // ================= voice: cut edges
  log('precheck: voice edges');
  // transcripts: the voice of each shot (else its video); a file with none borrows the one of the source it was made from
  const tokCache = new Map(), borrowed = [];
  let srcList = null; const sourcesOf = () => (srcList = srcList || transcribedSources(project));
  const resolveWords = async (file) => {
    if (!file || tokCache.has(file) || !fs.existsSync(file)) return;
    let tk = ownWords(project, file);
    if (!tk) {
      const partners = [...new Set(S.flatMap(s => s.voice === file ? [s.video] : s.video === file ? [s.voice] : []).filter(Boolean))];
      const b = await borrowWords(project, file, partners, sourcesOf);
      if (b) { tk = b.tokens; borrowed.push(`${path.basename(file)} ← ${path.basename(b.from)}（ずれ ${b.shift >= 0 ? '+' : ''}${b.shift.toFixed(2)} 秒、一致 ${b.r.toFixed(2)}）`); }
    }
    tokCache.set(file, tk || null);
  };
  for (const s of S) if (!s.mute) await resolveWords(s.voice);
  for (const s of S) if (!s.mute && !(s.voice && tokCache.get(s.voice))) await resolveWords(s.video);
  const tokensOf = (file) => (file && tokCache.get(file)) || null;
  const camePrev = (prev, s, file) => prev && (prev.voice || prev.video) === file && prev.b <= s.a + 0.1 && prev.b >= s.a - 1.5;
  let edges = 0, nVoiced = 0;
  for (let j = 0; j < S.length; j++) {
    const s = S[j]; if (s.mute || s.speed !== 1) continue;
    const file = s.voice || s.video; if (!file || !fs.existsSync(file)) continue;
    let A; try { A = await sourceAudio(file); } catch { continue; }
    const prev = S[j - 1], next = S[j + 1];
    const sameFile = (o) => o && (o.voice || o.video) === file;
    // a different wav that is a cut-out of the same recording (a premixed 4-person voice, say) still goes straight on:
    // the sound on both sides of the join is the same sound (envelope corr >= 0.97, level within 1.5 dB, 0.3 s each way)
    const sameSound = async (o, oSec, mineSec, before) => {
      const f2 = o && !o.mute && o.speed === 1 && (o.voice || o.video); if (!f2 || f2 === file || !fs.existsSync(f2)) return false;
      let B; try { B = await sourceAudio(f2); } catch { return false; }
      const W = 30, i1 = Math.round(mineSec * 100), i2 = Math.round(oSec * 100);
      const x1 = before ? i1 - W : i1, x2 = before ? i2 - W : i2;
      if (x1 < 0 || x2 < 0 || x1 + W > A.v.length || x2 + W > B.v.length) return false;
      let m1 = 0, m2 = 0; for (let k = 0; k < W; k++) { m1 += A.v[x1 + k]; m2 += B.v[x2 + k]; } m1 /= W; m2 /= W;
      if (Math.abs(m1 - m2) > 1.5) return false;
      let sab = 0, saa = 0, sbb = 0; for (let k = 0; k < W; k++) { const p = A.v[x1 + k] - m1, q = B.v[x2 + k] - m2; sab += p * q; saa += p * p; sbb += q * q; }
      if (saa < 1 || sbb < 1) return Math.abs(m1 - m2) < 0.5;
      return sab / Math.sqrt(saa * sbb) >= 0.97;
    };
    // head: the other file's sound just before its out = this file's sound just before this in
    const contHead = (sameFile(prev) && Math.abs(prev.b - s.a) < 0.03) || (prev && await sameSound(prev, prev.b, s.a, true));
    const contTail = (sameFile(next) && Math.abs(next.a - s.b) < 0.03) || (next && await sameSound(next, next.a, s.b, false));
    const ia = Math.round(s.a * 100), ib = Math.round(s.b * 100);
    // only where this shot's voice is really heard (a premixed voice track: muted / ducked parts are skipped)
    const heardHead = out ? out.loudAt(s.f0 / fps, s.f0 / fps + 0.08) : true;
    const heardTail = out ? out.loudAt((s.f0 + s.n) / fps - 0.08, (s.f0 + s.n) / fps) : true;
    if (count(A.active, ia, ib) > 10) nVoiced++;
    // the source goes back: the end of the previous shot is heard again
    if (sameFile(prev) && s.a < prev.b - 0.05 && s.a > prev.b - 1.5 && count(A.active, ia, Math.round(prev.b * 100)) > 5 && heardHead)
      add('WARN', 'voice', s.f0 / fps, `前のカットと素材が ${(prev.b - s.a).toFixed(2)} 秒重なる（素材 ${s.a.toFixed(2)}〜${prev.b.toFixed(2)} 秒の声が 2 回聞こえる。言い直しのつなぎなら共通の無音の中で）`);
    const words = (a, b) => { const tk = tokensOf(file) || []; return tk.filter(k => k.t >= a && k.t < b).map(k => k.text).join(''); };
    // speech glued to speech: is the cut at least at a dip between syllables (a word boundary) or inside a syllable?
    const dip = (i) => { let mn; let l = -200, r = -200; for (let k = i - 14; k < i - 2; k++) l = Math.max(l, A.v[k] ?? -200); for (let k = i + 2; k < i + 14; k++) r = Math.max(r, A.v[k] ?? -200); mn = Math.min(...[-2, -1, 0, 1, 2].map(d => A.v[i + d] ?? 0)); return Math.min(l - mn, r - mn); };
    if (!contHead && heardHead) {
      edges++; const n0 = items.length;
      if (count(A.strong, ia - 4, ia) >= 3 && count(A.strong, ia, ia + 4) >= 3) {
        let st = ia - 1; while (st > ia - 300 && A.active[st - 1]) st--;
        const w = words(st / 100 - 0.1, s.a);
        if (dip(ia) >= 6) add('WARN', 'voice', s.f0 / fps, `カットの頭の直前まで声が続いている（素材 ${(st / 100).toFixed(2)}〜${s.a.toFixed(2)} 秒${w ? '「' + w + '」' : ''}を切った。音の谷で切っているので、要らない言葉を切ったのならよい。言葉の頭が欠けていないか聞く）`);
        else add('NG', 'voice', s.f0 / fps, `カットの頭が音の途中から入る（語頭の欠け）。素材 ${(st / 100).toFixed(2)}〜${s.a.toFixed(2)} 秒の声（${((ia - st) / 100).toFixed(2)} 秒${w ? '「' + w + '」' : ''}）の途中で切っている → 入りを声の頭の 0.05 秒前か、音の谷へ`);
      }
      else if (!camePrev(prev, s, file)) {
        // the sentence started just before the cut (a question's or an answer's head cut off)
        let st = ia - 1; while (st > ia - 30 && !A.active[st]) st--;
        if (ia - st < 30 && ia - st > 3) {
          let s0 = st; while (s0 > st - 300 && A.active[s0 - 1]) s0--;
          const w = words(s0 / 100 - 0.1, st / 100 + 0.1);
          if (st - s0 > 15 && !/^(えー?|えっと|あの|まあ|なんか|はい|うん|ん+)$/.test(w)) add('WARN', 'voice', s.f0 / fps, `カットの頭の ${((ia - st) / 100).toFixed(2)} 秒前まで話している${w ? '「' + w + '」' : ''}（文の頭を落としていないか。わざと切ったのならよい）`);
        }
      }
      if (items.length === n0) {
        // the tail of the previous word left at the head: a run that started before the cut and ends just after it
        let k = ia; while (k < ia + 16 && A.active[k]) k++;
        let back = ia - 1; while (back > ia - 40 && A.active[back]) back--;
        if (k > ia + 1 && k < ia + 16 && ia - back > 4 && count(A.active, k, k + 8) === 0) add('WARN', 'voice', s.f0 / fps, `カットの頭に前の言葉の尻尾が ${(k - ia) * 10}ms 残る`);
        else if (A.active[ia] && !A.active[ia - 1] && count(A.active, ia - 6, ia) === 0) { /* starts right on an onset: margin 0 */ add('WARN', 'voice', s.f0 / fps, '語頭の前の余白が 0 秒（0.05 秒以上ほしい。弱い子音が欠けやすい）'); }
      }
    }
    if (!contTail && heardTail) {
      edges++; const n1 = items.length;
      const t = (s.f0 + s.n) / fps;
      const goesOn = next && sameFile(next) && next.a >= s.b - 0.1 && next.a <= s.b + 1.5;
      if (count(A.strong, ib - 4, ib) >= 3 && count(A.strong, ib, ib + 4) >= 3) {
        let en = ib; while (en < ib + 300 && en < A.n && A.active[en]) en++;
        const w = words(s.b - 0.15, en / 100);
        if (dip(ib) >= 6) add('WARN', 'voice', t, `カットの終わりの直後も声が続いている（素材 ${s.b.toFixed(2)}〜${(en / 100).toFixed(2)} 秒${w ? '「' + w + '」' : ''}を切った。音の谷で切っているので、次の言葉を切ったのならよい。語尾が欠けていないか聞く）`);
        else add('NG', 'voice', t, `カットの終わりが音の途中（語尾の欠け）。素材 ${s.b.toFixed(2)}〜${(en / 100).toFixed(2)} 秒の声（${((en - ib) / 100).toFixed(2)} 秒${w ? '「' + w + '」' : ''}）の途中で切っている → 言い終わり＋0.05〜0.08 秒まで`);
      }
      else if (!goesOn) {
        // the speaker goes on right after the cut (a sentence cut before its end: 「〜先生で」「〜ください」)
        let nx = ib; while (nx < ib + 30 && nx < A.n && !A.active[nx]) nx++;
        if (nx < ib + 30 && nx > ib + 3) {
          let e0 = nx; while (e0 < nx + 300 && e0 < A.n && A.active[e0]) e0++;
          const w = words(nx / 100 - 0.05, Math.min(e0 / 100, nx / 100 + 1.2) + 0.1);
          if (e0 - nx > 15 && !/^(えー?|えっと|あの|まあ|なんか|はい|うん|ん+)/.test(w)) add('WARN', 'voice', t, `カットの ${((nx - ib) / 100).toFixed(2)} 秒後も話している${w ? '「' + w + '」' : ''}（言い切る前に切っていないか。わざと切ったのならよい）`);
        }
      }
      if (items.length === n1) {
        // an onset just before the end: the next word's beginning ("ん", breath) is left
        let st = ib - 1; while (st > ib - 16 && A.active[st]) st--;
        const runLen = ib - 1 - st;
        if (A.active[ib - 1] && runLen >= 2 && runLen < 15 && count(A.active, st - 8, st + 1) === 0 && count(A.active, ib, ib + 5) >= 3) add('WARN', 'voice', t, `カットの終わりに次の言葉の出だしが ${runLen * 10}ms 残る（うなり・息）`);
        else if (count(A.active, ib - 3, ib) >= 2 && count(A.active, ib, ib + 4) >= 2) add('WARN', 'voice', t, `語尾の後ろの余白が足りない（素材 ${s.b.toFixed(2)} 秒の直後も音がある。語末の「す」「か」が欠けていないか）`);
      }
    }
  }

  // ================= words: fillers, restarts, voice with no words
  log('precheck: words');
  const seen = new Set(); let wordsFrom = null;
  const shotText = [];
  for (const s of S) {
    if (s.mute) { shotText.push(''); continue; }
    let tk = null, src = null;
    for (const file of [s.voice, s.video].filter(Boolean)) { tk = tokensOf(file); src = file; if (tk) break; }
    if (!tk) { shotText.push(''); continue; }
    wordsFrom = wordsFrom || tk[0].from;
    const inShot = tk.filter(k => k.t >= s.a - 0.02 && k.t < s.b - 0.03);
    shotText.push(inShot.map(k => k.text).join(''));
    for (let i = 0; i < tk.length; i++) {
      const k = tk[i]; if (!(k.t >= s.a - 0.02 && k.t < s.b - 0.03)) continue;
      const key = src + '|' + i;
      if (seen.has(key)) continue; seen.add(key);
      const fl = fillerAt(tk, i); if (!fl) continue;
      for (let q = i + 1; q <= fl.last; q++) seen.add(src + '|' + q);
      const at = (s.f0 + (k.t - s.a) * fps) / fps;
      if (fl.level === 'WARN') add('WARN', 'words', at, `フィラー「${fl.text}」が残っている（切る）`);
      else add('INFO', 'words', at, `つなぎ言葉かもしれない「${fl.text}」（文の中で要る言葉か耳で確かめる）`);
    }
  }
  // restarts: the same 2-6 letters twice in a row inside a shot, or across a cut (the particle heard twice)
  for (let j = 0; j < S.length; j++) {
    const t = shotText[j].replace(/[、。,.!?！？\s]/g, ''); if (!t) continue;
    const m = t.match(/(.{2,6})\1/);
    if (m && !/^(.)\1+$/.test(m[1]) && !/^(ありがとう|どんどん|まだまだ|いろいろ|だんだん|そろそろ|もっともっと|ちょこちょこ)/.test(m[0])) add('WARN', 'words', S[j].f0 / fps, `言い直し・繰り返しかもしれない「${m[0]}」`);
    const nx = (shotText[j + 1] || '').replace(/[、。,.!?！？\s]/g, '');
    for (let k = 5; k >= 3; k--) if (nx && t.length >= k && nx.startsWith(t.slice(-k)) && !(Math.abs(S[j + 1].a - S[j].b) < 0.05)) { add('WARN', 'words', (S[j].f0 + S[j].n) / fps, `つなぎ目で同じ言葉が 2 回聞こえる「${t.slice(-k)}｜${nx.slice(0, k)}」（言い直しは両方に共通する無音の中でつなぐ）`); break; }
  }
  // voice that has no words: whisper drops fillers (えー, まあ ...). Only with a whisper transcript.
  if (wordsFrom === 'whisper') {
    for (const s of S) {
      if (s.mute || s.speed !== 1) continue;
      const file = s.voice || s.video; const tk = tokensOf(s.voice || '') || tokensOf(s.video || ''); if (!tk) continue;
      let A; try { A = await sourceAudio(file); } catch { continue; }
      const ia = Math.round(s.a * 100), ib = Math.round(s.b * 100);
      const sub = A.active.subarray(Math.max(0, ia), Math.min(A.n, ib));
      for (const [x, y] of islands(sub, 8, 25)) {
        const a = s.a + x / 100, b = s.a + y / 100;
        if (tk.some(k => k.t >= a - 0.25 && k.t <= b + 0.1)) continue;
        if (out && !out.loudAt(s.f0 / fps + x / 100, s.f0 / fps + y / 100)) continue;
        add('WARN', 'words', (s.f0 + x * fps / 100) / fps, `声があるのに文字起こしに言葉が無い ${(b - a).toFixed(2)} 秒（フィラー・言いかけ・相づちの可能性。耳で確かめる）`);
      }
    }
  }
  if (!wordsFrom) add('INFO', 'words', null, '素材の文字起こし（_work/captions_words.txt か 素材の _analysis/<名前>/whisper.json）が無いので、フィラーと言い直しは見ていない');

  // ================= BGM
  log('precheck: bgm');
  const bgmList = [...bgms.map(x => ({ path: x.path, volume: x.volume ?? 1, f0: x.f0 || 0, dur: x.duration, start: x.src_in || 0 }))];
  if (plan.bgm && plan.bgm.path) bgmList.push({ path: plan.bgm.path, volume: plan.bgm.volume ?? 1, f0: 0, dur: Math.max(0, (mediaInfo(plan.bgm.path).dur || 0) - (plan.bgm.src_start || 0)), start: plan.bgm.src_start || 0, segments: plan.bgm.segments, mute: plan.bgm.mute });
  if (!bgmList.length) add('INFO', 'bgm', null, 'BGM が計画に無い（BGM なしの型ならよい）');
  else {
    const byPath = {}; for (const b of bgmList) byPath[b.path] = (byPath[b.path] || 0) + 1;
    for (const [p, n] of Object.entries(byPath)) if (n > 1) add('NG', 'bgm', null, `同じ BGM（${path.basename(p)}）を ${n} 回置いている → BGM はつながず 1 回だけ流す（足りなければ長い音源をもらう）`);
    if (plan.bgm && plan.bgm.segments && plan.bgm.segments.length > 1) {
      const sg = plan.bgm.segments; for (let i = 1; i < sg.length; i++) if (sg[i].ss < sg[i - 1].ss + (sg[i - 1].f1 - sg[i - 1].f0) / fps - 0.5) add('WARN', 'bgm', sg[i].f0 / fps, 'BGM の同じ所をもう一度流している（ループに聞こえる）');
    }
    const b = bgmList[0];
    if (fs.existsSync(b.path)) {
      // level: BGM (with its clip volume) vs the voice
      let bl = null, vl = null;
      try { bl = (await measureLoudness(b.path)).lufs + 20 * Math.log10(Math.max(1e-4, b.volume)); } catch { }
      if (voiceMix && fs.existsSync(voiceMix.path)) { try { vl = (await measureLoudness(voiceMix.path)).lufs + 20 * Math.log10(Math.max(1e-4, voiceMix.volume ?? 1)); } catch { } }
      else { const vf = S.find(s => s.voice) ; if (vf) { try { vl = (await measureLoudness(vf.voice)).lufs; } catch { } } }
      if (bl != null && vl != null) {
        const d = vl - bl;
        const msg = `BGM ${bl.toFixed(1)} LUFS、声 ${vl.toFixed(1)} LUFS（差 ${d.toFixed(1)} dB。目安 10〜15 dB。インタビューは BGM -29 LUFS）`;
        if (d < 8) add('WARN', 'bgm', null, msg + ' → BGM が大きく、声の邪魔をしていないか');
        else if (d > 15.5) add('WARN', 'bgm', null, msg + ' → BGM が小さい（-32 LUFS・差 16.6 dB で「聞こえにくい」と言われた）');
        else add('OK', 'bgm', null, msg);
      }
      // audible to the end, no long silent stretch, a hit at the first frame
      try {
        const env = await envelope(b.path, { low: 40, high: 7900 });
        const g = 20 * Math.log10(Math.max(1e-4, b.volume));
        const at = (t) => env[Math.round((b.start + t - b.f0 / fps) * 100)];
        const play = Math.min(T, b.f0 / fps + (env.length / 100 - b.start));
        if (!(plan.bgm && plan.bgm.segments)) {
          if (play < T - 1.0) add('WARN', 'bgm', play, `BGM が ${tc(play)} で終わる（動画は ${tc(T)}。最後まで流す）`);
          let run = 0, runAt = 0;
          for (let t = b.f0 / fps; t < Math.min(T, play); t += 0.01) {
            const v = at(t); if (v === undefined) break;
            if (v + g < -55) { if (!run) runAt = t; run += 0.01; } else { if (run > 1.5) add('WARN', 'bgm', runAt, `BGM が ${run.toFixed(1)} 秒聞こえない（わざと止めた所でなければ、曲の静かな所。曲の差し替えか入りの調整）`); run = 0; }
          }
          if (run > 1.5) add('WARN', 'bgm', runAt, `BGM が ${run.toFixed(1)} 秒聞こえない`);
          // onset strength in the first 0.12 s vs the song's typical onsets
          const on = []; for (let i = 1; i < env.length; i++) on.push(Math.max(0, env[i] - env[i - 1]));
          const i0 = Math.round(b.start * 100); let head = 0; for (let i = i0; i < i0 + 12 && i < on.length; i++) head = Math.max(head, on[i]);
          // a fade-in from silence also reads as an onset: count it only if the level right after is near the song's level
          const sorted = [...on].sort((x, y) => x - y); const p90 = sorted[Math.floor(sorted.length * 0.9)];
          if (b.f0 <= 3 && head < p90) add('INFO', 'bgm', 0, `BGM の頭（0 フレーム目）に強い打音が無い（入りの強さ ${head.toFixed(1)} dB、曲の打音の目安 ${p90.toFixed(1)} dB）。音はめの型なら、曲の一番強い打音を頭に`);
          // a loop inside one (premixed) BGM file: a stretch that is a sample-exact copy of an earlier one
          const loop = findLoop(env, Math.round(b.start * 100), Math.round((b.start + play - b.f0 / fps) * 100));
          if (loop) add(loop.from - b.start < 1.0 ? 'NG' : 'WARN', 'bgm', b.f0 / fps + loop.at - b.start, `BGM がループしている（${tc(b.f0 / fps + loop.at - b.start)} から、${tc(b.f0 / fps + loop.from - b.start)} の所がもう一度流れる。一致 ${(loop.r * 100).toFixed(1)}%）→ 曲の頭に戻っているならループ。1 回だけ流す（足りなければ長い音源をもらう）。曲の中の繰り返しならよい`);
        }
      } catch { }
    }
  }

  // ================= sound effects
  log('precheck: sfx');
  const lab = (p) => /sfx[\\/]+lab|_sfx_lab|soundeffect|効果音ラボ/i.test(p);
  const nonLab = sfx.filter(x => !lab(x.path));
  if (nonLab.length) add('WARN', 'sfx', nonLab[0].f0 / fps, `効果音ラボ以外の音 ${nonLab.length} 個（${[...new Set(nonLab.map(x => path.basename(x.path)))].slice(0, 4).join(', ')}）`);
  const ss = [...sfx].sort((a, b) => a.f0 - b.f0);
  for (let i = 1; i < ss.length; i++) {
    const d = (ss[i].f0 - ss[i - 1].f0) / fps;
    if (d < 0.6) add('WARN', 'sfx', ss[i].f0 / fps, `効果音が近い（${path.basename(ss[i - 1].path)} → ${path.basename(ss[i].path)}、${d.toFixed(2)} 秒。0.6 秒以上あける。並べた言葉を 1 語ずつ鳴らす所ならよい）`);
  }
  for (const t of telops) {
    const inT = ss.filter(x => x.f0 >= t.f0 && x.f0 < t.f1 - 2 && x.f0 > 0);
    if (inT.length > 1) add('WARN', 'sfx', t.f0 / fps, `1 枚のテロップ（1 文節）に効果音が ${inT.length} つ${t.text ? '「' + t.text.replace(/\n/g, ' ') + '」' : ''}（1 つまで）`);
  }
  const per10 = ss.length / Math.max(1, T) * 10;
  if (per10 > 5) add('WARN', 'sfx', null, `効果音が多い（${ss.length} 個、10 秒あたり ${per10.toFixed(1)} 個。「多すぎる」と言われたのは 1 文に何回も鳴った版）`);
  if (type === 'interview' && !ss.some(x => x.f0 <= 3)) add('WARN', 'sfx', 0, '冒頭の入りに効果音が無い（インタビュー型は参考どおり入りに 1 つ）');
  if (ss.length) add('OK', 'sfx', null, `効果音 ${ss.length} 個（10 秒あたり ${per10.toFixed(1)}）`);

  // ================= picture: zoom and framing inside a phrase
  log('precheck: picture');
  const fr = plan.framings || {};
  const scaleOf = (s) => (fr[s.framing] && fr[s.framing].s) || 1;
  const big = S.filter(s => scaleOf(s) > 1.85);
  if (big.length) add('WARN', 'picture', big[0].f0 / fps, `拡大しすぎ（${[...new Set(big.map(s => s.framing + ' x' + scaleOf(s)))].join(', ')}。1 人の寄りで 1.6〜1.7、4K 素材で 1.85 まで）`);
  for (let j = 1; j < S.length; j++) {
    const p = S[j - 1], s = S[j];
    if (!fr[p.framing] || !fr[s.framing] || (p.voice || p.video) !== (s.voice || s.video)) continue;
    // stepping in on one line (1 -> 1.25 -> 1.5) is a punch-in; going back out (寄り -> 引き) inside a phrase is what was pointed out
    if (scaleOf(p) - scaleOf(s) < 0.08) continue;
    // one continuous phrase = the source goes straight on (or a jet cut of a short pause) and someone is talking across it
    if (s.a < p.b - 0.03 || s.a - p.b > 0.35) continue;
    let A; try { A = await sourceAudio(s.voice || s.video); } catch { continue; }
    const ib = Math.round(p.b * 100), ia = Math.round(s.a * 100);
    const talking = count(A.active, ib - 20, ib) >= 12 && count(A.active, ia, ia + 20) >= 12;
    const gapQuiet = s.a - p.b > 0.12;
    if (talking && !gapQuiet) add('WARN', 'picture', s.f0 / fps, `一続きの発言の途中で寄りから引きに戻る（${p.framing} x${scaleOf(p)} → ${s.framing} x${scaleOf(s)}）。話の区切りでだけ変える`);
  }
  // 2026-12-07 (user: 「必ず全員、個人で写ってる時はこれ付けて欲しい」): when the video uses name tags, every 1-person shot
  // (framing scale >= 1.5) has one over the whole shot, not only the first appearance
  const tagImgs = (plan.images || []).filter(im => /(^|[\\/])tag_[^\\/]*\.png$/i.test(String(im.path || '')));
  if (tagImgs.length) {
    const solo = S.filter(s => !s.mute && scaleOf(s) >= 1.5);
    const bare = solo.filter(s => !tagImgs.some(im => im.f0 <= s.f0 + 1 && im.f1 >= s.f0 + s.n - 1));
    if (bare.length) add('NG', 'picture', bare[0].f0 / fps, `1 人の画に名札が無い ${bare.length} カット（${bare.slice(0, 8).map(s => `${(s.f0 / fps).toFixed(2)}s ${s.framing}`).join(', ')}${bare.length > 8 ? ' …' : ''}）。個人で映る所は全部その人の名札を付ける`);
    else add('OK', 'picture', null, `1 人の画 ${solo.length} カットすべてに名札`);
  }

  // ================= telop looks (2026-12-04: the team judged every emphasized telop of 4 delivered videos, cropped at full size)
  // Gothic gradient fills with a white edge were "bad" in real videos every time (hot 6/6, blue 4/4, blueg, ice, dusk; hotg 1 bad 3 so-so),
  // while the mincho fills and glows were "good" (br 6/6, brb, brbt 3/3, aka 2/2, hbg/hbm). mono 2 bad 1 so-so, np 1 bad.
  log('precheck: telop looks');
  const RETIRED = {
    hot: '普通の字幕か br・akag', hotg: '普通の字幕か br・akag', blue: '普通の字幕か br', blueg: '普通の字幕か br',
    ice: '普通の字幕', dusk: '普通の字幕', mono: '普通の字幕', monog: '普通の字幕', np: 'fa（怖い・灰に沈む）', kiaka: '定義にある形', hbr: 'hbm（白金）', hbc: 'hbm（白金）', hbs: 'hbm（白金）',
    fb: 'fd（怖い・紫→黒）', nb: 'zanm か brbt', redg: '普通の字幕（強いツッコミの形は壁打ちで決め直す）', redg_p: '普通の字幕（強いツッコミの形は壁打ちで決め直す）',
  };
  const looks = new Map();
  for (const im of plan.images || []) {
    if (im.layer === 'insert') continue;
    const file = path.basename(im.path || ''); if (!file || file.includes('__')) continue;
    const key = im.style || file.replace(/\.png$/i, '').replace(/_[0-9a-f]{6,}$/i, '');
    const t = (im.text || '').replace(/<[^>]+>/g, '');
    const k0 = key.replace(/_(s|big)$/, '');
    if (!looks.has(file)) looks.set(file, { key, k0, f0: im.f0, text: t });
  }
  const shown = (x) => (x.text ? '「' + x.text.replace(/\n/g, ' ') + '」' : '');
  const len = (x) => x.text.replace(/\s/g, '').length;
  for (const x of looks.values()) {
    if (RETIRED[x.k0]) add('NG', 'telop', x.f0 / fps, `使わない形 ${x.key}${shown(x)}（実物の判定でダメ。代わりに ${RETIRED[x.k0]}）`);
    else if (x.k0 === 'pinkt' && (len(x) > 10 || x.text.includes('\n'))) add('WARN', 'telop', x.f0 / fps, `pinkt が長い ${shown(x)}（実物では 2 行・長い文で「微妙」「ダメ」。1 行 10 字までの一言に。長いなら普通の字幕）`);
    else if (/^(fa|fb|fd)$/.test(x.k0) && len(x) > 10) add('WARN', 'telop', x.f0 / fps, `怖い形 ${x.key} が長い ${shown(x)}（良いのは「怖い」のような一言。文は普通の字幕にして一言だけを怖い形に）`);
  }
  // 2026-12-05 第 11 弾: fa は「微妙・あんまり多用しない」→ 1 本に 1 枚まで
  const faList = [...looks.values()].filter(x => x.k0 === 'fa');
  if (faList.length > 1) add('WARN', 'telop', faList[1].f0 / fps, `怖い・灰に沈む（fa）が ${faList.length} 枚（実物で「微妙・あんまり多用しない」。1 本に 1 枚まで。ほかは fd か普通の字幕）`);
  const ctaBig = [...looks.values()].find(x => x.k0 === 'cta_big');
  const ctaSmall = [...looks.values()].filter(x => x.k0 === 'jck_cta');
  if (ctaBig && ctaSmall.length) add('WARN', 'telop', ctaSmall[0].f0 / fps, `締めの問いかけ（cta_big）の後に小さい「コメント欄で〜」（jck_cta）を足している（実物で「ダメ」「微妙」。問いかけ 1 枚で終える）`);
  // 2026-12-07: a telop pinned with frame: kept its old frame after a cut earlier in the video got shorter -> shown for 1 frame (caught by the reviewer, not by us)
  for (const t of telops) {
    const n = t.f1 - t.f0;
    if (n < 6) add('NG', 'telop', t.f0 / fps, `テロップが ${n} フレームしか出ない${t.text ? '「' + t.text.replace(/<[^>]+>/g, '').replace(/\n/g, ' ') + '」' : ' ' + path.basename(t.base)}（frame: で固定した秒が、前のカットを詰めた後も古いまま？ 付け直す）`);
  }
  if (![...items].some(x => x.area === 'telop')) add('OK', 'telop', null, `テロップの形 ${looks.size} 枚に、実物の判定でダメになった形なし`);

  // ================= open feedback for this project
  const proj = path.basename(project);
  const open = K.openFeedback().filter(x => (x.project || '').includes(proj) || proj.includes((x.project || '').split(/\s/)[0] || '\u0000'));
  const kindsHere = new Set(items.map(x => x.area));
  for (const fb of open) {
    const ks = kindsOf(fb.text);
    const mech = ks.filter(k => KIND_LABEL[k] && KIND_LABEL[k].machine);
    const tag = mech.length ? `機械で見た: ${mech.map(k => KIND_LABEL[k].label).join('・')}` : '目と耳で確かめる';
    add('TODO', 'feedback', null, `前回の指摘 ${fb.id}${fb.version ? ' (' + fb.version + ')' : ''}${fb.at ? ' ' + fb.at : ''} [${tag}] ${fb.text.slice(0, 140)}`);
  }

  // ================= report
  const counts = { NG: 0, WARN: 0, INFO: 0, TODO: 0 }; for (const x of items) if (counts[x.level] != null) counts[x.level]++;
  const AREA = { voice: '声の切れ目', words: 'フィラー・言い直し', bgm: 'BGM', sfx: '効果音', picture: '画（寄り・引き）', telop: 'テロップの形', feedback: '前回の指摘（直したか確かめる）' };
  const lines = [`先回りチェック  ${name}  ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, `計画: ${S.length} カット ${F} フレーム (${T.toFixed(2)} 秒)、声の切れ目 ${edges} か所、効果音 ${ss.length}、テロップ ${telops.length}、文字起こし: ${wordsFrom || 'なし'}${type ? '、型: ' + type : ''}`, ...(borrowed.length ? [`文字起こしの無い素材は、元の素材のものを音で合わせて使った: ${borrowed.join('、')}`] : []), `結果: NG ${counts.NG}、WARN ${counts.WARN}、INFO ${counts.INFO}、前回の指摘 ${counts.TODO}`, ''];
  for (const a of Object.keys(AREA)) {
    const xs = items.filter(x => x.area === a); if (!xs.length && a !== 'voice') continue;
    lines.push(`== ${AREA[a]}`);
    if (!xs.length) lines.push('OK   切れ目はすべて声の外');
    for (const x of xs.sort((p, q) => (p.sec ?? -1) - (q.sec ?? -1))) lines.push(`${x.level.padEnd(4)} ${x.at ? x.at.padStart(7) + '  ' : ''}${x.msg}`);
    lines.push('');
  }
  lines.push('（耳と目でしか分からないもの: 話の筋に要らない発言、オチの効果音の選び方、参考との見比べ。指摘を受けたら kobo_feedback に記録すると、次の版からここに並ぶ）');
  return { name, items, counts, text: lines.join('\n'), frames: F };
}

// A loop: a 3 s stretch of the level curve (10 ms) that matches an earlier stretch almost exactly (r >= 0.995).
// A song's chorus coming back is similar (r ~0.8-0.95) but not a copy; a looped file is a copy.
function findLoop(env, i0, i1) {
  const W = 300; i1 = Math.min(i1, env.length);
  const z = (a) => { let m = 0; for (const x of a) m += x; m /= a.length; let s = 0; for (const x of a) s += (x - m) ** 2; s = Math.sqrt(s) || 1; return a.map(x => (x - m) / s); };
  for (let t = i0 + W + 200; t + W <= i1; t += 50) {
    const B = z(Array.from(env.subarray(t, t + W)));
    if (Math.max(...env.subarray(t, t + W)) < -45) continue;   // silence matches silence
    // 2026-12-06: a window with a silent stretch (BGM stopped on purpose, the song's silent lead-in) correlates with any other silence-to-music step at r > 0.99 -> compare only windows that are almost all music
    const quiet = (a) => { let q = 0; for (let k = 0; k < W; k++) if (a[k] < -60) q++; return q > W * 0.1; };
    if (quiet(env.subarray(t, t + W))) continue;
    for (let u = i0; u + W <= t - 100; u += 1) {
      const A = env.subarray(u, u + W); if (quiet(A)) continue; let m = 0; for (let k = 0; k < W; k++) m += A[k]; m /= W; let s = 0; for (let k = 0; k < W; k++) s += (A[k] - m) ** 2; s = Math.sqrt(s) || 1;
      let r = 0; for (let k = 0; k < W; k++) r += ((A[k] - m) / s) * B[k];
      if (r >= 0.995) {
        // walk back to where the copy starts
        let at = t, from = u; while (at > i0 && from > i0 && Math.abs(env[at - 1] - env[from - 1]) < 0.8 && !(env[at - 1] < -60 && env[from - 1] < -60)) { at--; from--; }
        return { at: at / 100, from: from / 100, r };
      }
    }
  }
  return null;
}

// subtitles: images on the "sub" layer, animation frames (name__anim_00.png) joined to their telop
function mergeTelops(images) {
  // subtitles only (titles, labels and bands sit on other layers and stay on for long)
  const hasSub = images.some(x => x.layer === 'sub');
  const subs = images.filter(x => (hasSub ? x.layer === 'sub' : /[\\/]telop[\\/]/i.test(x.path)) && x.f1 - x.f0 < 30 * 8);
  const out = [];
  for (const x of [...subs].sort((a, b) => a.f0 - b.f0)) {
    const base = x.path.replace(/__\w+?_\d+\.png$/i, '.png');
    const last = out[out.length - 1];
    if (last && last.base === base && x.f0 <= last.f1 + 1) { last.f1 = Math.max(last.f1, x.f1); continue; }
    out.push({ base, f0: x.f0, f1: x.f1, text: x.text || '' });
  }
  return out;
}

// the premixed voice track (Make-Meiji): where it is loud enough to count as "heard"
async function outputVoice(v, fps) {
  if (!v || !fs.existsSync(v.path)) return null;
  try {
    const db = await envelope(v.path, { low: 200, high: 3500 }); const thr = voiceThreshold(db, 9); const off = (v.f0 || 0) / fps;
    return { loudAt: (t0, t1) => { let k = 0, n = 0; for (let i = Math.round((t0 - off) * 100); i < Math.round((t1 - off) * 100); i++) { n++; if (db[i] > thr) k++; } return n ? k / n > 0.25 : false; } };
  } catch { return null; }
}

export function writeReport(r, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'precheck.txt'), '﻿' + r.text);
  fs.writeFileSync(path.join(outDir, 'precheck.json'), JSON.stringify({ name: r.name, counts: r.counts, items: r.items }, null, 1));
  return path.join(outDir, 'precheck.txt');
}
