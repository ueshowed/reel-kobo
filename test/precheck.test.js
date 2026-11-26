// precheck on a made-up plan: "speech" = tone bursts with a little noise floor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFF } from '../src/ffmpeg.js';
import { precheck, fillerAt, levelMatch } from '../src/check/precheck.js';
import { parseWhisper } from '../src/build/voice.js';
import { kindsOf } from '../src/check/kinds.js';

test('precheck: cut inside a sound, sfx too close / not from the library, BGM placed twice, zoom back out', { timeout: 300000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-pre-'));
  try {
    const voice = path.join(dir, 'voice.wav');
    // speech 0.5-2.5 (one long run) and 3.0-4.0; a quiet noise floor so that the threshold is meaningful
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
      "aevalsrc=0.3*sin(2*PI*440*t)*(between(t\\,0.5\\,2.5)+between(t\\,3.0\\,4.0))+0.002*sin(2*PI*1500*t):s=48000:d=5", voice]);
    const bgm = path.join(dir, 'bgm.wav');
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.05*sin(2*PI*220*t):s=48000:d=5', bgm]);
    const sfxLab = path.join(dir, 'sfx', 'lab'); fs.mkdirSync(sfxLab, { recursive: true });
    const pon = path.join(sfxLab, 'pon.wav'), other = path.join(dir, 'builtin_pon.wav');
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*880*t):s=48000:d=0.3', pon]);
    fs.copyFileSync(pon, other);
    const plan = {
      fps: 30, comment: 'test', framings: { W: { s: 1, cx: 0.5, cy: 0.5 }, C: { s: 1.6, cx: 0.5, cy: 0.5 } },
      shots: [
        { src_in: 0.4, frames: 30, framing: 'C', video: voice, voice },   // 0.4-1.4: ends inside the sound -> NG
        { src_in: 1.4, frames: 30, framing: 'W', video: voice, voice },   // continues the sound (no edge), zoom back out mid-phrase
        { src_in: 2.9, frames: 33, framing: 'W', video: voice, voice },   // 2.9-4.0: clean
      ],
      images: [{ path: path.join(dir, 'telop', 'a.png'), f0: 0, f1: 60, layer: 'sub', text: 'テスト' }],
      sfx: [
        { path: bgm, duration: 3.1, f0: 0, volume: 0.3 }, { path: bgm, duration: 3.1, f0: 0, volume: 0.3 },
        { path: pon, duration: 0.3, f0: 2, volume: 0.5 }, { path: other, duration: 0.3, f0: 8, volume: 0.5 },
      ],
    };
    const pp = path.join(dir, 'edit_plans', 'p.json'); fs.mkdirSync(path.dirname(pp)); fs.writeFileSync(pp, JSON.stringify(plan));
    const r = await precheck(pp, { project: dir, type: 'interview' });
    const has = (lv, area, rx) => r.items.some(x => x.level === lv && x.area === area && rx.test(x.msg));
    assert.ok(has('NG', 'voice', /語尾の欠け/), r.text);
    assert.ok(!r.items.some(x => x.area === 'voice' && x.sec > 2.0 && x.sec < 2.1 && x.level === 'NG'), 'continuous shots are not an edge\n' + r.text);
    assert.ok(has('NG', 'bgm', /2 回/), r.text);
    assert.ok(has('WARN', 'sfx', /効果音ラボ以外/), r.text);
    assert.ok(has('WARN', 'sfx', /近い/), r.text);
    assert.ok(has('WARN', 'sfx', /1 枚のテロップ/), r.text);
    assert.ok(has('WARN', 'picture', /寄りから引き/), r.text);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// a whisper.cpp -ojf segment: tokens [text, dtw seconds]
const seg = (from, to, text, toks) => ({ offsets: { from: from * 1000, to: to * 1000 }, text, tokens: toks.map(([tx, t]) => ({ text: tx, t_dtw: Math.round(t * 100), offsets: { from: from * 1000, to: to * 1000 } })) });
const Q = (from, to, ts) => seg(from, to, 'どういう人に', [['どう', ts[0]], ['いう', ts[1]], ['人', ts[2]], ['に', ts[3]]]);

test('parseWhisper: a line said twice in a row is kept, whisper\'s copies are dropped', () => {
  // asked quietly first, then for real: the segment times touch, the words are apart (楽しかった単位 0:13.55)
  let r = parseWhisper({ transcription: [Q(19.24, 23.8, [20.96, 21.1, 21.3, 21.5]), Q(23.8, 25.02, [23.9, 24.1, 24.4, 24.8])] });
  assert.ok(r.tokens.some(k => k.text === 'どう' && Math.abs(k.t - 23.9) < 0.01), 'the real (second) line keeps its words');
  assert.equal(r.segments.length, 2);
  // a loop over noise: the third and later copies go
  r = parseWhisper({ transcription: [0, 1, 2, 3].map(i => Q(10 + i, 11 + i, [10.1 + i, 10.3 + i, 10.5 + i, 10.7 + i])) });
  assert.equal(r.segments.length, 2);
  // a copy whose words are piled on one time (the last ありがとうございます twice)
  r = parseWhisper({ transcription: [Q(28.0, 28.7, [28.1, 28.2, 28.3, 28.4]), Q(28.7, 30.1, [29.58, 29.58, 29.58, 29.58])] });
  assert.equal(r.segments.length, 1);
  // a copy with no length, and a copy whose words sit outside its own time
  r = parseWhisper({ transcription: [Q(97.0, 98.6, [97.2, 97.5, 98.0, 98.5]), Q(98.6, 98.6, [99.0, 99.5, 100.0, 100.6])] });
  assert.equal(r.segments.length, 1);
  r = parseWhisper({ transcription: [Q(86.2, 88.7, [88.0, 88.3, 88.5, 88.6]), Q(88.7, 89.2, [90.2, 90.4, 90.6, 90.7])] });
  assert.equal(r.segments.length, 1);
  // a copy on the first line's words
  r = parseWhisper({ transcription: [Q(5, 7, [5.2, 5.6, 6.0, 6.4]), Q(7, 8, [6.2, 7.2, 7.4, 7.6])] });
  assert.equal(r.segments.length, 1);
  // 1 s or more apart: kept as before
  r = parseWhisper({ transcription: [Q(44.7, 47.2, [46.5, 46.7, 47.0, 47.2]), Q(48.7, 50.5, [48.8, 49.2, 49.6, 50.0])] });
  assert.equal(r.segments.length, 2);
  assert.deepEqual([...new Set(r.tokens.map(k => k.seg))], [0, 1]);
});

test('fillerAt: a letter inside a word is not a filler, a filler that starts a phrase is', () => {
  const W = (list) => list.map(([text, t, s = 0]) => ({ text, t, seg: s, from: 'whisper' }));
  const C = (list) => list.map(([text, t]) => ({ text, t, from: 'capcut' }));
  const at = (tk, text) => fillerAt(tk, tk.findIndex(k => k.text === text));
  // 是非取ってもらえたらいいんじゃないかな: whisper cuts it into 1-letter pieces
  const tk = W([['是', 31.8], ['非', 31.95], ['撮', 32.14], ['って', 32.37], ['も', 32.55], ['ら', 32.64], ['え', 32.72], ['た', 32.84], ['ら', 33.0], ['いい', 33.0, 1], ['ん', 33.17, 1], ['じゃない', 33.25, 1]]);
  assert.equal(at(tk, 'え'), null);
  assert.equal(at(tk, 'ん'), null);
  // real fillers: え at the head of a segment, え after a comma, pieces that make えっと / うーん / なんか / まあ
  assert.equal(fillerAt(W([['です', 18.9], ['え', 19.4, 1], ['日本', 19.6, 1]]), 1)?.level, 'WARN');
  assert.equal(fillerAt(W([['けど', 5.0], ['、', 5.1], ['え', 5.2], ['日本', 5.35]]), 2)?.level, 'WARN');
  assert.deepEqual(fillerAt(W([['ください', 218.0], ['え', 219.0, 1], ['っと', 219.26, 1], ['サークル', 219.5, 1]]), 1), { level: 'WARN', text: 'えっと', last: 2 });
  assert.deepEqual(fillerAt(W([['か', 245.8], ['?', 246.0], ['う', 246.02], ['ーん', 246.2], ['そう', 246.6, 1]]), 2), { level: 'WARN', text: 'うーん', last: 3 });
  assert.deepEqual(fillerAt(W([['けど', 77.8], ['、', 77.96], ['な', 78.04], ['ん', 78.12], ['か', 78.2], ['まあ', 78.36]]), 2), { level: 'INFO', text: 'なんか', last: 4 });
  assert.equal(fillerAt(W([['なぁ', 3.08], ['ま', 3.88], ['あ', 3.96], ['壊', 4.1]]), 1)?.text, 'まあ');
  // 向こう: こ+う is not こう here
  assert.equal(fillerAt(W([['向', 1.0], ['こ', 1.1], ['う', 1.2], ['に', 1.3]]), 1), null);
  // CapCut words are whole words: a lone え right after a word is a filler, ん glued to です is part of it
  assert.equal(fillerAt(C([['2', 52.0], ['位', 52.1], ['は', 52.21], ['え', 52.41], ['予', 52.93]]), 3)?.level, 'WARN');
  assert.equal(fillerAt(C([['たり', 25.5], ['する', 25.55], ['ん', 25.71], ['ですか', 25.79]]), 2), null);
});

test('precheck: a line whisper wrote twice is not "voice with no words", もらえたら is not a filler', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-pre2-'));
  try {
    const voice = path.join(dir, 'voice.wav');
    // a quiet question 0.3-1.3, the real one 2.0-3.2, the answer 4.0-5.0
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
      "aevalsrc=0.05*sin(2*PI*440*t)*between(t\\,0.3\\,1.3)+0.3*sin(2*PI*440*t)*(between(t\\,2.0\\,3.2)+between(t\\,4.0\\,5.0))+0.002*sin(2*PI*1500*t):s=48000:d=6", voice]);
    const an = path.join(dir, '_analysis', 'voice'); fs.mkdirSync(an, { recursive: true });
    fs.writeFileSync(path.join(an, 'whisper.json'), JSON.stringify({ transcription: [
      Q(0.0, 1.9, [0.5, 0.7, 0.9, 1.2]), Q(1.9, 3.4, [2.2, 2.5, 2.8, 3.1]),
      seg(3.9, 4.25, 'え', [['え', 4.2]]),
      seg(4.25, 5.1, 'もらえたら', [['も', 4.4], ['ら', 4.5], ['え', 4.6], ['た', 4.7], ['ら', 4.8]]),
    ] }));
    const plan = { fps: 30, comment: 'test', shots: [{ src_in: 1.9, frames: 45, video: voice, voice }, { src_in: 3.9, frames: 39, video: voice, voice }] };
    const pp = path.join(dir, 'edit_plans', 'p.json'); fs.mkdirSync(path.dirname(pp)); fs.writeFileSync(pp, JSON.stringify(plan));
    const r = await precheck(pp, { project: dir });
    assert.ok(!r.items.some(x => /言葉が無い/.test(x.msg)), r.text);
    const fillers = r.items.filter(x => /フィラー/.test(x.msg));
    assert.equal(fillers.length, 1, r.text);
    assert.ok(fillers[0].sec >= 1.5 && fillers[0].sec < 1.75, 'the real え at the head of the answer (shot 2 starts at 1.5 s)\n' + r.text);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('precheck: a voice track with no transcript borrows the one of its source (moved by the measured offset)', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-pre3-'));
  try {
    const src = path.join(dir, '素材', 'src.wav'); fs.mkdirSync(path.dirname(src));
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
      "aevalsrc=0.3*sin(2*PI*440*t)*(between(t\\,0.3\\,0.9)+between(t\\,1.4\\,1.6)+between(t\\,2.2\\,3.0)+between(t\\,3.5\\,3.7)+between(t\\,4.4\\,5.2))+0.002*sin(2*PI*1500*t):s=48000:d=6", src]);
    const an = path.join(path.dirname(src), '_analysis', 'src'); fs.mkdirSync(an, { recursive: true });
    fs.writeFileSync(path.join(an, 'whisper.json'), JSON.stringify({ transcription: [
      seg(2.1, 2.45, 'え', [['え', 2.35]]), seg(2.45, 3.1, 'そうですね', [['そう', 2.6], ['です', 2.8], ['ね', 2.95]]),
    ] }));
    // the voice track the build makes: -6 dB, 0.5 s later (a lag), no transcript of its own
    const voice = path.join(dir, '_work', 'voice_A.wav'); fs.mkdirSync(path.dirname(voice));
    await runFF(['-loglevel', 'error', '-y', '-i', src, '-af', 'adelay=500:all=1,volume=-6dB', voice]);
    const plan = { fps: 30, comment: 'test', shots: [{ src_in: 2.6, frames: 30, video: voice, voice }] };
    const pp = path.join(dir, 'edit_plans', 'p.json'); fs.mkdirSync(path.dirname(pp)); fs.writeFileSync(pp, JSON.stringify(plan));
    const r = await precheck(pp, { project: dir });
    assert.match(r.text, /voice_A\.wav ← src\.wav（ずれ \+0\.50 秒/, r.text);
    const fl = r.items.filter(x => /フィラー「え」/.test(x.msg));
    assert.equal(fl.length, 1, r.text);
    assert.ok(Math.abs(fl[0].sec - 0.1) < 0.05, 'え at src 2.20 s = voice 2.70 s = 0.10 s into the shot\n' + r.text);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('levelMatch: finds the offset of a copy, not a different recording', () => {
  const n = 3000, a = new Float32Array(n), other = new Float32Array(n);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) { a[i] = -70 + (Math.sin(i / 37) + Math.sin(i / 11) > 0.6 ? 40 + 10 * rnd() : 2 * rnd()); other[i] = -70 + (rnd() > 0.6 ? 40 : 0); }
  const copy = new Float32Array(n + 120).fill(-90); for (let i = 0; i < n; i++) copy[i + 120] = a[i] - 6;
  const m = levelMatch(copy, a);
  assert.equal(m.d, 120); assert.ok(m.r > 0.95);
  assert.ok(levelMatch(other, a).r < 0.5);
});

test('kinds: feedback text -> check kinds', () => {
  assert.ok(kindsOf('BGM が聞こえにくい').includes('bgm'));
  assert.ok(kindsOf('効果音が多すぎる').includes('sfx'));
  assert.ok(kindsOf('テロップが顔にかかっている').includes('face'));
  assert.ok(!kindsOf('2 人の笑顔とおじぎ').includes('face'));
  assert.ok(kindsOf('「あって」が変に途切れている').includes('voice-edge'));
});
