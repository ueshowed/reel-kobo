// Storyboard -> plan on a made-up source: "speech" = tone bursts, transcript = a cached fake whisper.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFF } from '../src/ffmpeg.js';
import { buildPlan } from '../src/build/build.js';
import { voiceCheck } from '../src/build/check.js';

test('build: cuts snap to the voice, pauses are cut, telops start 5 frames before the voice', { timeout: 300000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-build-'));
  try {
    const vid = path.join(dir, 'src.mp4');
    // voice: 0.5-1.2, 1.6-2.4, 2.5-3.0 (a 0.1 s gap: kept), 4.0-5.0
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=540x960:r=30:d=6', '-f', 'lavfi', '-i',
      "aevalsrc=0.3*sin(2*PI*440*t)*(between(t\\,0.5\\,1.2)+between(t\\,1.6\\,2.4)+between(t\\,2.5\\,3.0)+between(t\\,4.0\\,5.0)):s=48000:d=6",
      '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', vid]);
    const an = path.join(dir, '_analysis', 'src'); fs.mkdirSync(an, { recursive: true });
    const tok = (t, text) => ({ text, t_dtw: Math.round(t * 100), offsets: { from: t * 1000, to: t * 1000 + 100 } });
    fs.writeFileSync(path.join(an, 'whisper.json'), JSON.stringify({ transcription: [
      { text: 'テストです', offsets: { from: 500, to: 1200 }, tokens: [tok(0.62, 'テスト'), tok(0.95, 'です')] },
      { text: 'ですね', offsets: { from: 1600, to: 3000 }, tokens: [tok(1.76, 'です'), tok(2.1, 'ね')] },
      { text: '次です', offsets: { from: 4000, to: 5000 }, tokens: [tok(4.16, '次'), tok(4.4, 'です')] }] }));
    const sb = {
      fps: 30, sources: { A: vid }, framings: { W: { s: 1, cx: 0.5, cy: 0.5 } },
      cuts: [{ src: 'A', in: 0.3, out: 3.3, framing: 'W' }, { src: 'A', in: 3.85, out: 5.4, framing: 'W' }],
      telops: [{ text: 'テストです', style: 'a', cut: 0 }, { text: 'ですね', style: 'a', cut: 0 }, { text: '次です', style: 'q', cut: 1 }],
      out_dir: path.join(dir, 'edit')
    };
    const b = await buildPlan(sb, { planOut: path.join(dir, 'plan.json') });
    const P = b.pieces.map(p => [p.a, p.b]);
    assert.equal(P.length, 3, JSON.stringify(P));
    const near = (x, y, tol = 0.035) => Math.abs(x - y) <= tol;
    assert.ok(near(P[0][0], 0.44) && near(P[0][1], 1.27), 'piece 1 ' + P[0]);   // 0.06 before / 0.07 after the voice
    assert.ok(near(P[1][0], 1.54) && near(P[1][1], 3.07), 'piece 2 ' + P[1]);   // the 0.4 s pause is cut, the 0.1 s gap kept
    assert.ok(near(P[2][0], 3.94) && near(P[2][1], 5.07), 'piece 3 ' + P[2]);
    const T = b.report.telops.map(t => t.f0);
    const head3 = b.pieces[2].f0;
    assert.equal(T[0], 0, 'first telop with the cut');
    assert.equal(T[1], b.pieces[1].f0 + Math.round((1.6 - P[1][0]) * 30) - 5, 'second telop 5 frames before the voice');
    assert.equal(T[2], head3, 'third telop with its cut (voice within 5 frames of the cut)');
    assert.equal(b.report.telops[0].f1, T[1]); assert.equal(b.report.telops[1].f1, T[2]);
    assert.equal(b.plan.shots.length, 3);
    assert.ok(b.plan.images.length >= 3);
    assert.ok(Object.keys(b.plan.voices).length === 1);
    const vc = voiceCheck(b, sb);
    assert.ok(!vc.some(v => v.kind === 'cut-ends-mid-speech'), JSON.stringify(vc));
    assert.ok(!vc.some(v => v.kind === 'telop-mismatch'), JSON.stringify(vc));
    // a cut that stops while the speaker goes on is reported
    const sb2 = { ...sb, cuts: [{ src: 'A', in: 0.3, out: 1.45, framing: 'W', exact: true }], telops: [{ text: 'テストです', style: 'a', cut: 0 }] };
    const b2 = await buildPlan(sb2, {});
    assert.ok(voiceCheck(b2, sb2).some(v => v.kind === 'cut-ends-mid-speech'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
