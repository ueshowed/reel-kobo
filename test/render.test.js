// Renders a tiny plan made on the spot (test video, telop PNG, tone) and checks frames, timing and loudness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { runFF, mediaInfo } from '../src/ffmpeg.js';
import { renderPlan, shotFilter } from '../src/render.js';
// renders record "mp4 -> cache" in REEL_KOBO_HOME/renders.json: keep the test ones out of the user's record
process.env.REEL_KOBO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-home-'));

test('shot framing follows CapCut (scale 1 centred = untouched, zoom = crop+scale)', () => {
  assert.equal(shotFilter({ s: 1, cx: 0.5, cy: 0.5 }, 2160, 3840, 2160, 3840), '');
  assert.equal(shotFilter({ s: 1.45, cx: 0.47, cy: 0.43 }, 2160, 3840, 2160, 3840), 'crop=1492:2650:270:326,scale=2164:3842:flags=lanczos+accurate_rnd+full_chroma_int,crop=2160:3840:1:2');
  assert.match(shotFilter({ s: 1, cx: 0.5, cy: 0.5 }, 1920, 1080, 2160, 3840), /pad=2160:3840/);   // landscape source: letterboxed
});

test('a phone video stored landscape with a rotation is placed upright (no letterbox)', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-rot-'));
  try {
    const a = path.join(dir, 'a.mp4'), vid = path.join(dir, 'rot.mp4');
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=384x216:r=30:d=1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', a]);
    await runFF(['-loglevel', 'error', '-y', '-display_rotation', '90', '-i', a, '-c', 'copy', vid]);
    const mi = mediaInfo(vid);
    assert.deepEqual([mi.w, mi.h, Math.abs(mi.rot)], [216, 384, 90]);
    const plan = { fps: 30, framings: { W: { s: 1, cx: 0.5, cy: 0.5 } }, videos: { [vid]: { w: 216, h: 384, duration: 1 } }, shots: [{ src_in: 0, frames: 10, framing: 'W', video: vid, voice: '' }], images: [], sfx: [], texts: [] };
    const pp = path.join(dir, 'plan.json'); fs.writeFileSync(pp, JSON.stringify(plan));
    const out = path.join(dir, 'out.mp4');
    const r = await renderPlan(pp, { out, proxy: true, preset: 'ultrafast' });
    assert.equal(r.frames, 10);
    assert.ok(!r.warnings.some(w => w.includes('大きさ')), r.warnings.join(' / '));
    // the top edge is the video, not a black bar
    const raw = await runFF(['-loglevel', 'error', '-i', out, '-vf', 'select=eq(n\\,5),crop=2:2:iw/2:4,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { stdout: 'binary' });
    assert.ok(raw.charCodeAt(0) > 180, 'top edge should be red, got ' + raw.charCodeAt(0));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('BGM fades out over its last fade_out seconds', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-fade-'));
  try {
    const vid = path.join(dir, 'v.mp4'), bgm = path.join(dir, 'bgm.wav');
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=4', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', vid]);
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=330:d=6:sample_rate=48000', bgm]);
    const plan = { fps: 30, framings: { W: { s: 1, cx: 0.5, cy: 0.5 } }, videos: { [vid]: { w: 1080, h: 1920, duration: 4 } }, shots: [{ src_in: 0, frames: 90, framing: 'W', video: vid, voice: '' }], images: [], sfx: [], texts: [], bgm: { path: bgm, src_start: 0, volume: 0.3, mute: [], fade_out: 1.5 } };
    const pp = path.join(dir, 'plan.json'); fs.writeFileSync(pp, JSON.stringify(plan));
    const out = path.join(dir, 'out.mp4');
    await renderPlan(pp, { out, proxy: true, preset: 'ultrafast' });
    const rms = async (ss, t) => { const o = await runFF(['-ss', String(ss), '-t', String(t), '-i', out, '-af', 'astats=measure_overall=RMS_level:measure_perchannel=none', '-f', 'null', '-']); const m = o.match(/RMS level dB:\s*(-?[\d.]+|-inf)/); return m && m[1] !== '-inf' ? +m[1] : -120; };
    const mid = await rms(0.5, 0.5), end = await rms(2.85, 0.1);
    assert.ok(end < mid - 12, `end ${end} dB should be well under the middle ${mid} dB`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('render: frame count, telop on its exact frame, -14 LUFS', { timeout: 300000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-render-'));
  try {
    const vid = path.join(dir, 'src.mp4'), wav = path.join(dir, 'tone.wav'), png = path.join(dir, 'telop.png');
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '18', vid]);
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=3:sample_rate=48000', '-af', 'volume=-20dB', wav]);
    const cv = createCanvas(800, 200); const g = cv.getContext('2d'); g.fillStyle = '#ff0000'; g.fillRect(0, 0, 800, 200);
    fs.writeFileSync(png, await cv.encode('png'));
    const plan = {
      fps: 30, framings: { W: { s: 1, cx: 0.5, cy: 0.5 }, Z: { s: 1.3, cx: 0.5, cy: 0.4 } },
      videos: { [vid]: { w: 1080, h: 1920, duration: 3 } },
      shots: [{ src_in: 0, frames: 30, framing: 'W', video: vid, voice: '' }, { src_in: 1, frames: 30, framing: 'Z', video: vid, voice: '' }],
      images: [{ path: png, w: 800, h: 200, f0: 20, f1: 45, x: 0.5, y: 0.5, width_frac: 800 / 2160 }],
      sfx: [{ path: wav, duration: 3, f0: 0, volume: 1 }], texts: []
    };
    const pp = path.join(dir, 'plan.json'); fs.writeFileSync(pp, JSON.stringify(plan));
    const out = path.join(dir, 'out.mp4');
    const r = await renderPlan(pp, { out, preset: 'ultrafast' });
    assert.equal(r.frames, 60);
    assert.ok(Math.abs(r.lufs + 14) <= 0.3, 'loudness ' + r.lufs);
    assert.ok(r.truePeak <= -1, 'true peak ' + r.truePeak);
    // the red telop: absent on frame 19, present on 20 and 44, gone on 45 (centre pixel's red vs green)
    const redAt = async (n) => {
      const raw = await runFF(['-loglevel', 'error', '-i', out, '-vf', `select=eq(n\\,${n}),crop=2:2:1079:1919,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'], { stdout: 'binary' });
      return raw;
    };
    const f19 = await redAt(19), f20 = await redAt(20), f44 = await redAt(44), f45 = await redAt(45);
    const isRed = (b) => b.charCodeAt(0) > 200 && b.charCodeAt(1) < 60;
    assert.equal(isRed(f19), false, 'frame 19 should not have the telop');
    assert.equal(isRed(f20), true, 'frame 20 should have the telop');
    assert.equal(isRed(f44), true, 'frame 44 should have the telop');
    assert.equal(isRed(f45), false, 'frame 45 should not have the telop');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
