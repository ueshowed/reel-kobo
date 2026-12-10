// Storyboard (what the AI decides) -> edit plan (what the renderer / CapCut builder reads).
// The AI writes which source seconds to use, framing, the telop texts and their roles. This file applies the rules that
// the team was corrected on again and again:
//   cuts sit 0.06 s before the first sound and 0.07 s after the last (weak consonants kept), never mid-word;
//   pauses of 0.2 s or more inside a cut are cut out (jet cut); a telop appears 5 frames before the voice
//   (with the cut if the voice starts within 5 frames of the cut), stays until the next telop; sound effects are
//   0.6 s apart; voice at -16 LUFS; BGM played once at its target loudness.
import fs from 'node:fs';
import path from 'node:path';
import { runFF, mediaInfo } from '../ffmpeg.js';
import { envelope, voiceThreshold, transcribe, config } from './voice.js';
import { makeTelop, lintTelop } from '../telop/index.js';
import { useFont, setFont } from '../telop/fonts.js';
import { createCanvas } from '@napi-rs/canvas';

// a style with fit_width (1080-wide px: the width of the reference's letters) gets the letter size that makes this text that
// wide (the size measured from the OCR text was off when OCR read 〇〇〇 as 000)
function fitStyle(styles, key, text) {
  const st = styles && styles[key];
  if (!st || !st.fit_width) return { key, styles };
  const f = useFont(st.font || 'gothic'); const g = createCanvas(8, 8).getContext('2d'); setFont(g, f, 100);
  const widest = Math.max(...String(text).split(/\n/).map(l => g.measureText(l).width / 100 + Math.max(0, [...l].length - 1) * (st.tracking || 0)));
  if (!(widest > 0)) return { key, styles };
  const size = Math.round(st.fit_width / widest); const k2 = key + '_' + size;
  return { key: k2, styles: { ...styles, [k2]: { ...st, size } } };
}

const r3 = (x) => Math.round(x * 1000) / 1000;
// old / new forms of kanji (whisper writes the new ones: 應 -> 応)
const VARIANT = { '應': '応', '學': '学', '國': '国', '體': '体', '會': '会', '經': '経', '濟': '済', '團': '団', '舊': '旧', '圓': '円', '驗': '験', '關': '関', '櫻': '桜', '邊': '辺', '邉': '辺', '齋': '斎', '齊': '斉', '髙': '高', '﨑': '崎' };
const norm = (s) => String(s || '').replace(/[\s\n、。,.!?！？「」『』（）()・…ー〜～]/g, '').replace(/./g, (c) => VARIANT[c] || c);
const bigrams = (s) => { const g = new Map(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); g.set(k, (g.get(k) || 0) + 1); } return g; };
const dice = (a, b) => { const A = bigrams(a), B = bigrams(b); let n = 0, na = 0, nb = 0; for (const v of A.values()) na += v; for (const v of B.values()) nb += v; for (const [k, v] of A) n += Math.min(v, B.get(k) || 0); return na + nb ? 2 * n / (na + nb) : 0; };

function islands(db, thr, bridge = 10, minLen = 6) {
  const out = []; let s = -1, last = -1;
  for (let i = 0; i < db.length; i++) {
    if (db[i] > thr) { if (s < 0) s = i; last = i; }
    else if (s >= 0 && i - last > bridge) { if (last - s + 1 >= minLen) out.push([s, last + 1]); s = -1; }
  }
  if (s >= 0 && last - s + 1 >= minLen) out.push([s, last + 1]);
  return out;   // [start, end) in 10 ms frames
}

function findSfx(name) {
  if (!name) return null;
  if (fs.existsSync(name)) return name;
  const dirs = [...(process.env.REEL_KOBO_SFX || '').split(path.delimiter).filter(Boolean), ...((config().sfx_dirs) || [])];
  const base = name.replace(/\.(wav|mp3)$/i, '');
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    const stack = [d];
    while (stack.length) {
      const cur = stack.pop();
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const p = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (/\.(wav|mp3)$/i.test(e.name) && e.name.replace(/\.(wav|mp3)$/i, '') === base) return p;
      }
    }
  }
  return null;
}

async function lufsOfRanges(media, ranges) {
  const fc = ranges.map(([a, b], i) => `[0:a]atrim=${a.toFixed(3)}:${b.toFixed(3)},asetpts=PTS-STARTPTS[s${i}]`).join(';') + ';' + ranges.map((_, i) => `[s${i}]`).join('') + `concat=n=${ranges.length}:v=0:a=1,ebur128[o]`;
  const o = await runFF(['-nostats', '-i', media, '-filter_complex', fc, '-map', '[o]', '-f', 'null', '-']);
  const m = [...o.matchAll(/^\s+I:\s+([-\d.]+) LUFS/gm)].pop();
  return m ? +m[1] : -23;
}

export async function buildPlan(sb, { planOut, onProgress } = {}) {
  const log = (s) => onProgress && onProgress(s);
  const fps = sb.fps || 30;
  const outDir = path.resolve(sb.out_dir || path.dirname(planOut || '.'));
  fs.mkdirSync(outDir, { recursive: true });
  const warn = [], notes = [];
  const jetGap = sb.jet_gap ?? 0.2, lead = sb.lead_frames ?? 5, padIn = 0.06, padOut = 0.07;

  // ---------------------------------------------------------------- sources: envelopes, transcripts
  const S = {};
  for (const [key, s0] of Object.entries(sb.sources)) {
    const s = typeof s0 === 'string' ? { video: s0 } : s0;
    const video = path.resolve(s.video), voice = s.voice ? path.resolve(s.voice) : video;
    const vi = mediaInfo(video);
    const db = await envelope(voice), dbc = await envelope(voice, { low: 2000, high: 8000 });
    const thr = Math.min(-30, Math.max(-50, voiceThreshold(db))), thrC = Math.min(-34, Math.max(-55, voiceThreshold(dbc, 8)));
    let tr = null; try { tr = await transcribe(voice, { onProgress: log }); } catch (e) { warn.push(`文字起こしなし（${key}）: ${e.message}`); }
    // isl: speech runs of 60 ms or more (word level); islFine: 30 ms or more, for the jet cut, so that a short syllable
    // between two pauses (「と」 in 「ぜひ と って」, 0.04 s) is not taken for silence and cut away
    S[key] = { key, video, voice, lag: +(s.lag || 0), vi, db, dbc, thr, thrC, isl: islands(db, thr), islFine: islands(db, thr, 10, 3), tokens: tr ? tr.tokens : [] };
    log(`source ${key}: ${vi.w}x${vi.h} ${vi.dur.toFixed(1)} s, voice threshold ${thr.toFixed(1)} dB, ${S[key].isl.length} speech runs, ${S[key].tokens.length} tokens`);
  }
  // voice-time <-> video-time: video_t = voice_t + lag
  const islAt = (s, t) => s.isl.find(([a, b]) => a <= t * 100 && t * 100 < b);
  const nextIsl = (s, t) => s.isl.find(([a]) => a >= t * 100);
  const prevIsl = (s, t) => [...s.isl].reverse().find(([, b]) => b <= t * 100);
  const consonantBefore = (s, t, max = 0.12) => { let u = t; for (let i = Math.round(t * 100) - 1; i >= Math.round((t - max) * 100) && i >= 0; i--) { if (s.dbc[i] > s.thrC) u = i / 100; else break; } return u; };
  // a dip (30 ms average, a local minimum at least 10 dB below the loudest in [t - before, t + after]) nearest to t:
  // the second the AI gave says which gap it meant (k1: a breath / filler 0.1 s before the word, the deeper dip before
  // that one would have put the filler back in)
  const dipNear = (s, t, before, after) => {
    const i0 = Math.max(3, Math.round((t - before) * 100)), i1 = Math.min(s.db.length - 4, Math.round((t + after) * 100));
    const avg = (i) => (s.db[i - 1] + s.db[i] + s.db[i + 1]) / 3;
    let top = -200; for (let i = i0; i <= i1; i++) top = Math.max(top, avg(i));
    let best = null;
    for (let i = i0; i <= i1; i++) {
      const v = avg(i); if (v > top - 10) continue;
      if (v > avg(i - 1) || v > avg(i + 1) || v > avg(i - 2) || v > avg(i + 2)) continue;
      const d = Math.abs(i - t * 100);
      if (!best || d < best.d - 2 || (Math.abs(d - best.d) <= 2 && v < best.v)) best = { i, v, d };
    }
    return best;
  };
  const riseAfter = (s, i, lvl) => { for (let k = i; k < Math.min(s.db.length, i + 60); k++) if (s.db[k] > lvl) return k / 100; return i / 100; };
  const fallBefore = (s, i, lvl) => { for (let k = i; k > Math.max(0, i - 60); k--) if (s.db[k] > lvl) return (k + 1) / 100; return i / 100; };
  // a voiceless ending (「す」 of 「思います」) can start a frame or two under the threshold: allow two quiet frames
  const consonantAfter = (s, t, max = 0.12) => { let u = t, miss = 0; for (let i = Math.round(t * 100); i < Math.round((t + max) * 100) && i < s.dbc.length; i++) { if (s.dbc[i] > s.thrC) { u = (i + 1) / 100; miss = 0; } else if (++miss > 2) break; } return u; };
  const voicedIn = (s, i0, i1) => { const out = []; for (let k = Math.max(0, i0); k <= Math.min(s.db.length - 1, i1); k++) if (s.db[k] > s.thr) out.push(k); return out; };

  // ---------------------------------------------------------------- cuts -> pieces
  const pieces = []; let f = 0;
  sb.cuts.forEach((c, ci) => {
    const s = S[c.src]; if (!s) throw new Error(`cut ${ci}: source ${c.src} がありません`);
    if (!Number.isFinite(+c.in) || !Number.isFinite(+c.out) || +c.out <= +c.in) throw new Error(`cut ${ci}: in / out が数でない、または out が in より前（${c.in} - ${c.out}）`);
    let a = +c.in - s.lag, b = +c.out - s.lag;   // in voice time
    if (!c.exact && !c.mute) {
      // inside speech: cut in the deepest dip near the given second (between two words, e.g. after a filler the AI
      // wants out), as a person reading the loudness graph would. Outside speech: 0.06 s before the next voice.
      const inI = islAt(s, a);
      if (inI) {
        let d = dipNear(s, a, 0.25, 0.10);
        // the dip is after the given second, and there is voice in between: that voice is the head of what the AI
        // wanted (a short syllable before a closure), so cut before it instead
        if (d && d.i > a * 100 + 2) { const v = voicedIn(s, Math.round(a * 100), d.i - 3); if (v.length) { const d2 = dipNear(s, v[0] / 100 - 0.02, 0.25, 0); d = d2; if (!d2) a = consonantBefore(s, v[0] / 100) - padIn; } }
        if (d) { const on = riseAfter(s, d.i, d.v + 6); a = Math.max(d.i / 100, consonantBefore(s, on) - padIn); }
        else if (a * 100 - inI[0] <= 30) a = consonantBefore(s, inI[0] / 100) - padIn;
        else warn.push(`cut ${ci}: 入りが言葉の途中かもしれない（${(+c.in).toFixed(2)}。近くに音の谷がない）`);
      } else { const n = nextIsl(s, a); if (n && n[0] / 100 - a <= 0.5 && n[0] / 100 < b) a = Math.max(a, consonantBefore(s, n[0] / 100) - padIn); }
      const outI = islAt(s, b);
      if (outI) {
        let d = dipNear(s, b, 0.10, 0.25);
        // the dip is before the given second, and there is voice in between (「て」 after the closure of 「っ」 in
        // 「なのかなって」): keep that syllable and end at the next dip after it
        if (d && d.i < b * 100 - 2) { const v = voicedIn(s, d.i + 3, Math.round(b * 100)); if (v.length) { const last = v[v.length - 1]; const d2 = dipNear(s, last / 100 + 0.02, 0, 0.25); d = d2; if (!d2) b = consonantAfter(s, (last + 1) / 100) + padOut; } }
        if (d) { const off = fallBefore(s, d.i, d.v + 6); b = Math.min(d.i / 100 + 0.01, consonantAfter(s, off) + padOut); }
        else if (outI[1] - b * 100 <= 30) b = consonantAfter(s, outI[1] / 100) + padOut;
        else warn.push(`cut ${ci}: 終わりが言葉の途中かもしれない（${(+c.out).toFixed(2)}。近くに音の谷がない）`);
      } else { const p = prevIsl(s, b); if (p && b - p[1] / 100 <= 0.5 && p[1] / 100 > a) b = Math.min(b, consonantAfter(s, p[1] / 100) + padOut); }
      const nx = nextIsl(s, b - padOut + 0.001); if (nx && nx[0] / 100 < b && nx[0] / 100 > a + 0.1) b = Math.max(nx[0] / 100 - 0.02, a + 0.1);   // no head of the next word ("n" hum)
      // exact_in / exact_out: keep that side at the given second (set from the loudness graph by hand)
      if (c.exact_in) a = +c.in - s.lag;
      if (c.exact_out) b = +c.out - s.lag;
    }
    // jet cut: pauses >= jetGap inside become cuts
    let parts = [[a, b]];
    if (c.jet !== false && !c.mute) {
      const inside = s.islFine.filter(([x, y]) => y / 100 > a && x / 100 < b).map(([x, y]) => [Math.max(a, x / 100), Math.min(b, y / 100)]);
      parts = []; let cur = a;
      for (let k = 0; k + 1 < inside.length; k++) {
        const gapS = inside[k][1], gapE = inside[k + 1][0];
        // a short pause next to a short run is inside one word (the closure of 「っ」 in 「楽しかった」, a particle):
        // cutting it shortens the word or drops the syllable
        const syllable = gapE - gapS < 0.35 && (inside[k][1] - inside[k][0] < 0.18 || inside[k + 1][1] - inside[k + 1][0] < 0.18);
        if (gapE - gapS >= jetGap && !syllable) { const e = consonantAfter(s, gapS) + padOut, n0 = consonantBefore(s, gapE) - padIn; if (e < n0) { parts.push([cur, e]); cur = n0; } }
      }
      parts.push([cur, b]);
    }
    const kept = [];
    for (const [x, y] of parts) {
      const n = Math.round((y - x) * fps); if (n < 2) continue;
      pieces.push({ cut: ci, src: c.src, a: r3(x), b: r3(x + n / fps), f0: f, n, framing: c.framing, mute: !!c.mute, noTelop: !!c.no_telop, blur: c.blur, note: c.note || '' });
      kept.push([r3(x), r3(x + n / fps)]); f += n;
    }
    notes.push(`cut ${ci} ${c.src} ${(+c.in).toFixed(2)}-${(+c.out).toFixed(2)} -> ${kept.map(([x, y]) => `${(x + s.lag).toFixed(2)}-${(y + s.lag).toFixed(2)}`).join(' + ')}${c.note ? '  ' + c.note : ''}`);
  });
  const total = f;
  const cutHead = (ci) => (pieces.find(p => p.cut === ci) || {}).f0;
  const cutEnd = (ci) => { const ps = pieces.filter(p => p.cut === ci); return ps.length ? ps[ps.length - 1].f0 + ps[ps.length - 1].n : null; };
  // voice time (of source key) -> timeline frame, within cut ci
  const toFrame = (ci, t) => {
    const ps = pieces.filter(p => p.cut === ci);
    for (const p of ps) { if (t < p.a) return p.f0; if (t < p.b) return p.f0 + Math.round((t - p.a) * fps); }
    return ps.length ? ps[ps.length - 1].f0 + ps[ps.length - 1].n - 1 : 0;
  };
  log(`cuts: ${sb.cuts.length} -> ${pieces.length} pieces, ${total} frames (${(total / fps).toFixed(2)} s)`);

  // ---------------------------------------------------------------- telops (captions): word head -> frame
  const subs = []; const usedTok = {};
  for (const [ti, t] of (sb.telops || []).entries()) {
    // frame / frame_end: timeline frames given as they are (reproducing a reference frame by frame)
    if (t.frame != null) { subs.push({ ti, t, ci: t.cut ?? null, f0: t.frame | 0, voiceFrame: null, how: 'frame', fixedEnd: t.frame_end }); continue; }
    let ci = t.cut; const near = t.onset ?? t.at;
    if (ci == null && near != null) ci = sb.cuts.findIndex(c => +near >= +c.in && +near < +c.out);
    if (ci == null || ci < 0) { warn.push(`telop ${ti}「${t.text}」: cut か at / onset が要る`); continue; }
    const c = sb.cuts[ci], s = S[c.src]; const ps = pieces.filter(p => p.cut === ci); if (!ps.length) continue;
    let tw = null, how = '';
    // onset: the second the voice starts (read on the loudness graph), used as it is.
    // at: a word time like a transcript token (they run 0.1-0.2 s late): the speech run near it is searched
    if (t.onset != null) {
      const on = +t.onset - s.lag; const vf = toFrame(ci, on), head = cutHead(ci);
      subs.push({ ti, t, ci, f0: vf - head <= lead ? head : vf - lead, voiceFrame: vf, onset: on, how: 'onset' }); usedTok[ci] = on + 0.15; continue;
    }
    if (t.at != null) { tw = +t.at - s.lag; how = 'at'; }
    else if (s.tokens.length) {
      // the telop's words in the transcript of this cut, after the previous telop of the same cut (tokens are ~0.1-0.2 s late).
      // 1) the longest common start; 2) else the best letter-pair overlap (whisper misreads words: 新歓期 -> 新換気)
      const from = Math.max(ps[0].a - 0.3, usedTok[ci] ?? -1), to = ps[ps.length - 1].b + 0.3;
      const tk = s.tokens.filter(x => x.t >= from && x.t <= to);
      const full = norm(String(t.text).split('|')[0].replace(/<\/?[a-z]+>/g, '')), want = full.slice(0, 6); let best = null;   // "|" = translation line (dual)
      for (let i = 0; i < tk.length; i++) {
        const cat = norm(tk.slice(i, i + 6).map(x => x.text).join(''));
        let k = 0; while (k < want.length && k < cat.length && want[k] === cat[k]) k++;
        if (k > 0 && (!best || k > best.k)) best = { k, t: tk[i].t };
      }
      if (best && best.k >= Math.min(2, want.length)) { tw = best.t; how = `transcript(${best.k})`; }
      else {
        let bd = null;
        for (let i = 0; i < tk.length; i++) {
          let cat = ''; for (let j = i; j < tk.length && cat.length < full.length + 2; j++) cat += norm(tk[j].text);
          const sc = dice(full, cat) + (cat[0] === full[0] ? 0.1 : 0);
          if (!bd || sc > bd.sc + 1e-9) bd = { sc, t: tk[i].t };
        }
        if (bd && bd.sc >= 0.35) { tw = bd.t; how = `transcript~${bd.sc.toFixed(2)}`; }
      }
      if (tw != null) usedTok[ci] = tw;
    }
    let onset;
    if (tw != null) {
      // the speech run that starts closest to 0.15 s before the token time
      const cand = s.isl.filter(([x]) => x / 100 >= tw - 0.45 && x / 100 <= tw + 0.15).sort((p, q) => Math.abs(p[0] / 100 - (tw - 0.15)) - Math.abs(q[0] / 100 - (tw - 0.15)));
      const inside = islAt(s, tw - 0.05);
      onset = cand.length ? cand[0][0] / 100 : inside ? Math.max(inside[0] / 100, tw - 0.2) : tw - 0.15;
      onset = consonantBefore(s, onset);
    } else {
      // not found: the next voice in this cut after the previous telop of the cut
      const after = usedTok[ci] != null ? usedTok[ci] + 0.2 : ps[0].a;
      const n = s.isl.find(([x, y]) => y / 100 > after && x / 100 < ps[ps.length - 1].b);
      onset = n ? consonantBefore(s, Math.max(n[0] / 100, after)) : ps[0].a + padIn;
      usedTok[ci] = onset + 0.15;
      how = 'first voice (not in the transcript)'; warn.push(`telop ${ti}「${t.text.replace(/\n/g, ' ')}」: 文字起こしで見つからないので、声の出だしに合わせた（確かめる）`);
    }
    const vf = toFrame(ci, onset), head = cutHead(ci);
    // at_head: the telop switches with the picture (a reaction cut whose words start right after the cut)
    let f0 = t.at_head || vf - head <= lead ? head : vf - lead;
    subs.push({ ti, t, ci, f0, voiceFrame: vf, onset, how });
  }
  subs.sort((x, y) => x.f0 - y.f0);
  for (let i = 0; i < subs.length; i++) {
    const nx = subs.slice(i + 1).find(o => (o.t.layer || 'sub') === (subs[i].t.layer || 'sub'));
    const u = subs[i].t.until;
    subs[i].f1 = subs[i].fixedEnd != null ? Math.min(total, subs[i].fixedEnd | 0) : u != null ? (cutEnd(u) ?? total) : nx ? nx.f0 : total;
    if (subs[i].f1 <= subs[i].f0) { subs[i].f1 = subs[i].f0 + 1; warn.push(`telop「${subs[i].t.text}」: 次のテロップと同じフレームに出る`); }
  }

  // ---------------------------------------------------------------- PNGs
  const images = []; const telopReport = []; const insertSfx = [];
  const telDir = path.join(outDir, 'telop');
  for (const o of subs) {
    const fitted = fitStyle(sb.styles, o.t.style, o.t.text);
    const r = await makeTelop({ text: o.t.text, style: fitted.key, outDir: telDir, f0: o.f0, f1: o.f1, x: o.t.x ?? 0.5, y: o.t.y ?? sb.caption_y ?? 0.55, anim: o.t.anim, layer: o.t.layer || 'sub', styles: fitted.styles });
    images.push(...r.images);
    for (const w of lintTelop(o.t.text, { f0: o.f0, f1: o.f1, fps })) warn.push(`「${o.t.text.replace(/\n/g, ' ')}」: ${w}`);
    if (r.wide) warn.push(`「${o.t.text.replace(/\n/g, ' ')}」: 画面幅の 96% を超える`);
    telopReport.push({ text: o.t.text, style: o.t.style, f0: o.f0, f1: o.f1, voice_frame: o.voiceFrame, how: o.how });
    // a picture shown exactly while this telop is on (rule: an insert comes and goes with the telop), on the talking
    // picture below the caption row, with a thin white frame
    if (o.t.insert) {
      const ins = typeof o.t.insert === 'string' ? { png: o.t.insert } : o.t.insert;
      if (!ins.png || !fs.existsSync(ins.png)) { warn.push(`「${o.t.text.replace(/\n/g, ' ')}」: 挿絵が見つからない: ${ins.png}`); continue; }
      const { createCanvas, loadImage } = await import('@napi-rs/canvas');
      const im = await loadImage(fs.readFileSync(ins.png)); const wf = ins.width ?? 0.5;
      const W = Math.round(2160 * wf), bd = ins.border === 0 ? 0 : Math.max(6, Math.round(W * (ins.border ?? 0.012))), iw = W - 2 * bd, ih = Math.round(iw * im.height / im.width);
      const cv = createCanvas(W, ih + 2 * bd), g = cv.getContext('2d'); g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, W, ih + 2 * bd); g.drawImage(im, bd, bd, iw, ih);
      const insDir = path.join(outDir, 'inserts'); fs.mkdirSync(insDir, { recursive: true });
      const op = path.join(insDir, path.basename(ins.png).replace(/\.\w+$/, '') + '_framed.png'); fs.writeFileSync(op, await cv.encode('png'));
      images.push({ path: op.replace(/\\/g, '/'), w: W, h: ih + 2 * bd, f0: o.f0, f1: o.f1, x: ins.x ?? 0.5, y: ins.y ?? 0.745, width_frac: wf, layer: 'insert' });
      if (ins.sfx) insertSfx.push({ spec: ins.sfx, f0: o.f0, why: 'insert ' + path.basename(ins.png) });
      if ((ins.y ?? 0.745) - (ih + 2 * bd) / 3840 / 2 < (o.t.y ?? sb.caption_y ?? 0.55) + 0.03) warn.push(`「${o.t.text.replace(/\n/g, ' ')}」: 挿絵が字幕の段にかかっているかもしれない（y を下げる）`);
    }
  }
  for (const ov of sb.overlays || []) {
    const f0 = ov.frame != null ? ov.frame | 0 : ov.from != null ? cutHead(ov.from) : 0, f1 = ov.frame_end != null ? Math.min(total, ov.frame_end | 0) : ov.to != null ? (cutHead(ov.to) ?? total) : total;
    if (ov.png) { const { loadImage } = await import('@napi-rs/canvas'); const im = await loadImage(fs.readFileSync(ov.png)); images.push({ path: ov.png.replace(/\\/g, '/'), w: im.width, h: im.height, f0, f1, x: ov.x ?? 0.5, y: ov.y ?? 0.1, width_frac: ov.width_frac ?? +(im.width / 2160).toFixed(6), layer: ov.layer || 'title' }); }
    else { const fitted = fitStyle(sb.styles, ov.style, ov.text); const r = await makeTelop({ text: ov.text, style: fitted.key, outDir: telDir, f0, f1, x: ov.x ?? 0.5, y: ov.y ?? 0.1, anim: ov.anim, layer: ov.layer || 'title', styles: fitted.styles }); images.push(...r.images); }
  }

  // ---------------------------------------------------------------- sound effects
  const sfx = [];
  const addSfx = (spec, f0, why) => {
    const [name, vol] = Array.isArray(spec) ? spec : [spec, 0.5];
    const p = findSfx(name); if (!p) { warn.push(`効果音が見つからない: ${name}（config.json の sfx_dirs か REEL_KOBO_SFX）`); return; }
    let d = mediaInfo(p).dur; const left = (total - f0) / fps - 0.02; if (d > left) d = Math.max(0.05, left);
    sfx.push({ path: p.replace(/\\/g, '/'), duration: r3(d), f0, volume: vol, why });
  };
  if (sb.open_sfx) addSfx(sb.open_sfx, 0, 'open');
  for (const o of subs) if (o.t.sfx) addSfx(o.t.sfx, o.f0, o.t.text);
  for (const x of insertSfx) if (!subs.some(o => o.t.sfx && o.f0 === x.f0)) addSfx(x.spec, x.f0, x.why);   // one sound per moment: the telop's own wins
  // sounds at given timeline times (reproducing a reference: where its sounds were found)
  for (const x of sb.sfx || []) { const f0 = x.frame != null ? x.frame | 0 : Math.round(+x.at * fps); if (f0 >= 0 && f0 < total) addSfx([x.name, x.volume ?? 0.5], f0, x.why || 'timeline'); }
  sfx.sort((x, y) => x.f0 - y.f0);
  for (let i = 1; i < sfx.length; i++) if (sfx[i].f0 - sfx[i - 1].f0 < 0.6 * fps) warn.push(`効果音が 0.6 秒より近い: ${(sfx[i].f0 / fps).toFixed(2)} s（${sfx[i].why}）`);

  // ---------------------------------------------------------------- voice tracks (-16 LUFS over the used parts)
  const voices = {}; const voiceOf = {};
  // one gain per voice FILE (all sources that share a microphone): a speaker who goes on over a cut to another
  // picture (a reaction shot) must not jump in level, which sounds like a change of microphone
  const fileGain = {};
  for (const s of Object.values(S)) {
    if (fileGain[s.voice] != null) continue;
    const keys = Object.values(S).filter(o => o.voice === s.voice).map(o => o.key);
    const used = pieces.filter(p => keys.includes(p.src) && !p.mute).map(p => [p.a, p.b]); if (!used.length) continue;
    fileGain[s.voice] = { I: await lufsOfRanges(s.voice, used) };
  }
  for (const s of Object.values(S)) {
    const used = pieces.filter(p => p.src === s.key && !p.mute).map(p => [p.a, p.b]); if (!used.length) continue;
    const I = fileGain[s.voice].I; const gain = (sb.voice_lufs ?? -16) - I;
    const wav = path.join(outDir, `voice_${s.key}.wav`);
    // voice-time -> video-time: shift by lag (video_t = voice_t + lag)
    const shift = s.lag > 0 ? `adelay=${Math.round(s.lag * 1000)}:all=1,` : s.lag < 0 ? `atrim=start=${(-s.lag).toFixed(3)},asetpts=PTS-STARTPTS,` : '';
    await runFF(['-loglevel', 'error', '-y', '-i', s.voice, '-vn', '-af', `${shift}aresample=48000,volume=${gain.toFixed(2)}dB`, '-ac', '2', '-c:a', 'pcm_s16le', wav]);
    voices[wav.replace(/\\/g, '/')] = r3(mediaInfo(wav).dur); voiceOf[s.key] = wav.replace(/\\/g, '/');
    notes.push(`voice ${s.key}: ${I.toFixed(1)} LUFS -> ${(sb.voice_lufs ?? -16)} (${gain >= 0 ? '+' : ''}${gain.toFixed(1)} dB)`);
  }

  // ---------------------------------------------------------------- plan
  const videos = {};
  for (const s of Object.values(S)) videos[s.video.replace(/\\/g, '/')] = { w: s.vi.w, h: s.vi.h, duration: r3(s.vi.dur) };
  const shots = pieces.map(p => ({ src_in: r3(p.a + S[p.src].lag), frames: p.n, framing: p.framing, ...(sb.cuts[p.cut].zoom ? { zoom: sb.cuts[p.cut].zoom } : {}), ...(sb.cuts[p.cut].grade ? { grade: sb.cuts[p.cut].grade } : {}), ...(sb.cuts[p.cut].gain ? { voice_gain: +sb.cuts[p.cut].gain } : {}), video: S[p.src].video.replace(/\\/g, '/'), voice: p.mute ? '' : (voiceOf[p.src] || ''), note: `${p.cut}: ${(p.a + S[p.src].lag).toFixed(2)}-${(p.b + S[p.src].lag).toFixed(2)} ${p.note}`.trim() }));
  // 2026-12-05: a cut whose framing is not in sb.framings was silently rendered at x1 (a commented-out framing in gakubu v05)
  { const known = new Set(Object.keys(sb.framings || {})); const miss = [...new Set(shots.map(x => x.framing).filter(f => f && !known.has(f)))]; if (miss.length) throw new Error('構図が framings にありません: ' + miss.join(', ')); }
  const plan = { fps, comment: `Built by reel-kobo from a storyboard (${new Date().toISOString().slice(0, 16)})`, framings: sb.framings, videos, voices, shots, styles: {}, texts: [], images, sfx };
  if (sb.grade) plan.grade = { filter: sb.grade };
  if (sb.bgm) {
    const bp = path.resolve(sb.bgm.path); const st = +(sb.bgm.start || 0);
    const I = await lufsOfRanges(bp, [[st, st + total / fps]]);
    // fade_out: rule sound-031 (fade over the last 1.5 s). 0 when the file already fades
    plan.bgm = { path: bp.replace(/\\/g, '/'), src_start: st, volume: r3(Math.pow(10, ((sb.bgm.lufs ?? -30) - I) / 20)), mute: sb.bgm.mute || [], fade_out: sb.bgm.fade_out ?? 1.5 };
    // segments (timeline seconds from / to, and the song second at from): the song comes in late, pauses, goes on
    if (Array.isArray(sb.bgm.segments) && sb.bgm.segments.length) {
      const g = sb.bgm.segments; const I2 = await lufsOfRanges(bp, g.map(x => [+x.song_at, +x.song_at + (+x.to - +x.from)]));
      plan.bgm.volume = r3(Math.pow(10, ((sb.bgm.lufs ?? -30) - I2) / 20));
      plan.bgm.segments = g.map(x => ({ f0: Math.round(+x.from * fps), f1: Math.min(total, Math.round(+x.to * fps)), ss: +x.song_at }));
    }
    notes.push(`BGM: ${I.toFixed(1)} LUFS -> ${sb.bgm.lufs ?? -30} (x${plan.bgm.volume})`);
  }
  const report = { frames: total, seconds: r3(total / fps), pieces: pieces.length, cuts: notes, telops: telopReport, sfx: sfx.map(x => `${(x.f0 / fps).toFixed(2)} s ${path.basename(x.path)} x${x.volume}`), warnings: warn };
  if (planOut) { fs.writeFileSync(planOut, JSON.stringify(plan, null, 1)); fs.writeFileSync(planOut.replace(/\.json$/i, '') + '_report.json', JSON.stringify(report, null, 1)); }
  return { plan, report, pieces, sources: S };
}
