// Sound of a reference: which sound effect at which second (matched filter), which song from which second (waveform
// cross-correlation), on made-up audio: noise as "voice", a chirp as the sound effect, coloured noise as the song.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFF } from '../src/ffmpeg.js';
import { matchSfx } from '../src/reference/sfx.js';
import { matchBgm } from '../src/reference/music.js';
import { curvesFor, colourDiff } from '../src/reference/color.js';

test('sound: sound effect and BGM found at the right seconds', { timeout: 300000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-snd-'));
  try {
    const sfx = path.join(dir, 'chirp.wav'), other = path.join(dir, 'other.wav'), song = path.join(dir, 'song.wav'), vid = path.join(dir, 'ref.wav');
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*(400+1800*t)*t)*exp(-3*t)':s=44100:d=0.6", sfx]);
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*900*t)*exp(-6*t)':s=44100:d=0.4", other]);
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=12:c=pink:a=0.5:seed=7:r=44100', song]);
    // video sound (8 s): voice-like noise all along, the song from its 3.0 s entering at 1.5 s and 14 dB down, the chirp at 4.2 s
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=8:c=brown:a=0.3:seed=3:r=44100', '-i', song, '-i', sfx, '-filter_complex',
      '[1:a]atrim=start=3,asetpts=PTS-STARTPTS,volume=0.2,adelay=1500|1500[s];[2:a]adelay=4200|4200[x];[0:a][s][x]amix=inputs=3:normalize=0:duration=first[o]', '-map', '[o]', vid]);
    const m = await matchSfx(vid, { files: [{ name: 'chirp', file: sfx }, { name: 'other', file: other }] });
    const h = m.hits.find(x => x.name === 'chirp');
    assert.ok(h, 'chirp found: ' + JSON.stringify(m.hits));
    assert.ok(Math.abs(h.t - 4.2) < 0.02, 'chirp at ' + h.t);
    assert.ok(h.sure, 'sure: z ' + h.z + ' ncc ' + h.ncc);
    assert.ok(!m.hits.some(x => x.name === 'other' && x.sure), 'no other');
    const b = await matchBgm(vid, [song]);
    assert.ok(b && b.file, 'song found');
    assert.ok(Math.abs(b.enters_at - 1.5) <= 1.0, 'enters at ' + b.enters_at);
    const seg = b.heard[0]; assert.ok(Math.abs((seg.song_at - seg.from) - 1.5) < 0.05, 'song offset ' + (seg.song_at - seg.from));
    assert.ok(Math.abs(b.gain_db - (-14)) < 3, 'gain ' + b.gain_db);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('colour: curves move our quantiles to the reference', () => {
  const q = [0.02, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98];
  const ours = { q, r: [10, 30, 60, 110, 160, 200, 240], g: [10, 30, 60, 110, 160, 200, 240], b: [10, 30, 60, 110, 160, 200, 240], y: [10, 30, 60, 110, 160, 200, 240], sat: 0.2, vignette: 1 };
  const ref = { ...ours, r: [12, 36, 70, 125, 175, 210, 245] };
  const c = curvesFor(ours, ref);
  assert.match(c, /^curves=r='0\.000\/0\.000 0\.039\/0\.047/);
  assert.equal(colourDiff(ours, ours).r, 0);
});
