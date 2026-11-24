// precheck on a made-up plan: "speech" = tone bursts with a little noise floor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFF } from '../src/ffmpeg.js';
import { precheck } from '../src/check/precheck.js';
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

test('kinds: feedback text -> check kinds', () => {
  assert.ok(kindsOf('BGM が聞こえにくい').includes('bgm'));
  assert.ok(kindsOf('効果音が多すぎる').includes('sfx'));
  assert.ok(kindsOf('テロップが顔にかかっている').includes('face'));
  assert.ok(!kindsOf('2 人の笑顔とおじぎ').includes('face'));
  assert.ok(kindsOf('「あって」が変に途切れている').includes('voice-edge'));
});
