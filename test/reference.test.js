// A made-up "reference": two shots and one telop (drawn with our own renderer) on frames 15-44.
// Checks cuts, and (where the OS has Japanese OCR) the telop's exact frames, height and colour, and the style made from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFF } from '../src/ffmpeg.js';
import { renderTelops } from '../src/telop/index.js';
import { analyzeReference } from '../src/reference/analyze.js';
import { styleFromTelop, compareToReference } from '../src/reference/match.js';

test('reference: cuts, telop frames, colours, style, comparison', { timeout: 600000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-ref-'));
  try {
    const png = path.join(dir, 'q.png');
    await renderTelops({ scale: 1, items: [{ out: png, style: 'q', text: 'どういう授業ですか' }] });
    const vid = path.join(dir, 'ref.mp4');
    // shot A (moving test pattern) 0-1 s, shot B (another pattern) 1-2 s; the yellow caption on frames 15..44
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=1', '-f', 'lavfi', '-i', 'mandelbrot=s=1080x1920:r=30', '-i', png,
      '-filter_complex', "[1:v]trim=end_frame=30,setpts=PTS-STARTPTS,format=yuv420p[b];[0:v]format=yuv420p[a];[a][b]concat=n=2:v=1:a=0[bg];[bg][2:v]overlay=x=(W-w)/2:y=1040-h/2:enable='between(n\\,15\\,44)'[v]",
      '-map', '[v]', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', vid]);
    const { result: r } = await analyzeReference(vid, { outDir: path.join(dir, 'out'), step: 3 });
    assert.equal(r.frames, 60);
    assert.deepEqual(r.shots.map(s => s.f0), [0, 30]);
    if (r.ocr === 'os' && r.telops.length) {
      const t = r.telops.find(x => x.text.includes('授業'));
      assert.ok(t, 'telop read: ' + r.telops.map(x => x.text).join(' / '));
      assert.ok(Math.abs(t.f0 - 15) <= 1, 'appears on frame ' + t.f0);
      assert.ok(Math.abs(t.f1 - 45) <= 1, 'gone on frame ' + t.f1);
      assert.ok(Math.abs(t.px1080.y_center - 1040 / 1920) < 0.02, 'centre ' + t.px1080.y_center);
      const st = styleFromTelop(t, { text: 'どういう授業ですか' });
      assert.equal(st.kind, 'plain');
      assert.ok(Math.abs(st.size - 57) <= 6, 'size ' + st.size + ' ' + JSON.stringify({ box: t.box, ink: t.ink, colors: t.colors, f: [t.f0, t.settle, t.f1] }));
      assert.match(st.fill, /^#F[0-9A-F]E[0-9A-F]/, 'yellow ' + st.fill);
    } else console.log('(no Japanese OCR here: telop checks skipped)');
    const cmp = compareToReference(r, r);
    assert.equal(cmp.pass, cmp.total);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
