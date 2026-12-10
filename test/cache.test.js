import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-cache-'));
process.env.REEL_KOBO_HOME = path.join(tmp, 'home');
const C = await import('../src/cache.js');

const mk = (p, bytes = 10, ageMs = 0) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(bytes)); if (ageMs) { const t = new Date(Date.now() - ageMs); fs.utimesSync(p, t, t); } return p; };
const H = 3600 * 1000, D = 24 * H;

test('stem of a plan name', () => {
  assert.equal(C.stemOf('karen_v13.storyboard_plan'), 'karen');
  assert.equal(C.stemOf('k1_v04'), 'k1');
  assert.equal(C.stemOf('i5_v06_proxy'), 'i5');
  assert.equal(C.stemOf('plain'), 'plain');
});

test('delivered: that video goes, another video in the same case stays', () => {
  const rc = path.join(tmp, 'case1', '_render', 'kobo');
  const a1 = mk(path.join(rc, 'shots_2160', 'a1.avi'), 100, 3 * H);
  const a2 = mk(path.join(rc, 'shots_2160', 'a2.avi'), 100);          // made just now by the delivered video
  const shared = mk(path.join(rc, 'shots_2160', 'shared.avi'), 100, 3 * H);
  const b1 = mk(path.join(rc, 'shots_2160', 'b1.avi'), 100, 3 * H);
  const orphanOld = mk(path.join(rc, 'ov', 'old.png'), 50, 3 * H);     // made before the records existed
  const orphanNew = mk(path.join(rc, 'ov', 'new.png'), 50);            // maybe a render running now
  mk(path.join(rc, 'work', 'a_v02', 'mix.wav'), 30);
  mk(path.join(rc, 'work', 'b_v01', 'mix.wav'), 30);
  const outA1 = path.join(tmp, 'case1', 'out', 'A_v01.mp4'), outA2 = path.join(tmp, 'case1', 'out', 'A_v02.mp4');
  C.recordUse(rc, 'a_v01', { files: [a1, shared], out: outA1 });
  C.recordUse(rc, 'a_v02', { files: [a2, shared], out: outA2 });
  C.recordUse(rc, 'b_v01', { files: [b1, shared], out: path.join(tmp, 'case1', 'out', 'B_v01.mp4') });
  const dry = C.cleanDelivered(outA2, { dry: true });
  assert.ok(dry.found && dry.bytes > 0);
  assert.ok(fs.existsSync(a1), 'dry run removes nothing');
  const r = C.cleanDelivered(outA2);
  assert.equal(r.stem, 'a');
  assert.ok(!fs.existsSync(a1) && !fs.existsSync(a2), 'every version of the delivered video goes');
  assert.ok(fs.existsSync(shared) && fs.existsSync(b1), 'what another video lists stays');
  assert.ok(!fs.existsSync(orphanOld), 'old files nobody lists go');
  assert.ok(fs.existsSync(orphanNew), 'new files nobody lists stay (a render may be making them)');
  assert.ok(!fs.existsSync(path.join(rc, 'work', 'a_v02')) && fs.existsSync(path.join(rc, 'work', 'b_v01')));
  assert.ok(!fs.existsSync(path.join(rc, 'used', 'a_v01.json')) && fs.existsSync(path.join(rc, 'used', 'b_v01.json')));
  assert.equal(C.cleanDelivered(outA2).found, false, 'the record is gone after the clean');
});

test('delivered: the last video takes the whole cache folder with it', () => {
  const rc = path.join(tmp, 'case2', 'plans', 'x', '_render', 'kobo');
  const f = mk(path.join(rc, 'shots_2160', 's.avi'), 100);
  const out = path.join(tmp, 'case2', 'out', 'X_v03.mp4');
  C.recordUse(rc, 'x_v03.storyboard_plan', { files: [f], out });
  C.cleanDelivered(out);
  assert.ok(!fs.existsSync(path.join(tmp, 'case2', 'plans', 'x', '_render')));
});

test('superseded: after v03, what only v01 / v02 used goes; other videos and the proxy keep their newest', () => {
  const rc = path.join(tmp, 'case4', '_render', 'kobo');
  const old = (rel) => mk(path.join(rc, rel), 100, 5 * H);
  const v1 = old('shots_2160/v1.avi'), both = old('shots_2160/both.avi'), v3 = old('shots_2160/v3.avi');
  const ov1 = old('ov/v1.png'), ov3 = old('ov/v3.png');
  const other = old('shots_2160/other.avi'), otherOld = old('shots_2160/other_old.avi');
  const prx = old('shots_540/p.avi'), orphan = old('shots_2160/orphan.avi'), running = mk(path.join(rc, 'shots_2160', 'running.avi'), 100);
  mk(path.join(rc, 'work', 'm_v01', 'mix.wav'), 30, 5 * H); mk(path.join(rc, 'work', 'm_v03', 'mix.wav'), 30);
  const at = (base, ms) => { const f = path.join(rc, 'used', base + '.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.at = new Date(Date.now() - ms).toISOString(); fs.writeFileSync(f, JSON.stringify(j)); };
  C.recordUse(rc, 'm_v01', { files: [v1, both, ov1], kind: 2160 }); at('m_v01', 9 * H);
  C.recordUse(rc, 'm_v02', { files: [both], kind: 2160 }); at('m_v02', 6 * H);
  C.recordUse(rc, 'm_v02_proxy', { files: [prx], kind: 540 }); at('m_v02_proxy', 6 * H);
  C.recordUse(rc, 'n_v05', { files: [otherOld], kind: 2160 }); at('n_v05', 8 * H);
  C.recordUse(rc, 'n_v06', { files: [other], kind: 2160 }); at('n_v06', 7 * H);
  C.recordUse(rc, 'm_v03', { files: [v3], kind: 2160 });
  C.recordUse(rc, 'm_v03', { files: [both, ov3], kind: 2160, merge: true });   // a part render adds, it does not replace
  for (const f of [v1, both, v3, ov1, ov3, other, otherOld, prx, orphan]) { const t = new Date(Date.now() - 5 * H); fs.utimesSync(f, t, t); }
  const r = C.pruneSuperseded(rc);
  const left = (f) => fs.existsSync(f);
  assert.ok(!left(v1) && !left(ov1), 'only v01 used them');
  assert.ok(left(both) && left(v3) && left(ov3), 'v03 (newest) uses them');
  assert.ok(left(other) && !left(otherOld), 'the other video keeps its newest version only');
  assert.ok(left(prx), 'the proxy is its own group');
  assert.ok(!left(orphan) && left(running), 'unlisted: old goes, just written stays');
  assert.ok(!left(path.join(rc, 'work', 'm_v01')) && left(path.join(rc, 'work', 'm_v03')));
  assert.ok(!left(path.join(rc, 'used', 'm_v01.json')) && left(path.join(rc, 'used', 'm_v03.json')));
  assert.ok(r.removed >= 6);
});

test('stale: files not used for N days go, used ones are touched and stay', () => {
  const rc = path.join(tmp, 'case3', '_render', 'kobo');
  const old = mk(path.join(rc, 'shots_2160', 'old.avi'), 100, 20 * D);
  const reused = mk(path.join(rc, 'shots_2160', 'reused.avi'), 100, 20 * D);
  const fresh = mk(path.join(rc, 'ov', 'fresh.png'), 100, 2 * D);
  C.recordUse(rc, 'c_v01', { files: [reused] });
  const r = C.pruneStale(rc, 14);
  assert.equal(r.removed, 1);
  assert.ok(!fs.existsSync(old) && fs.existsSync(reused) && fs.existsSync(fresh));
  assert.deepEqual(C.findCaches(tmp).map(p => path.relative(tmp, p)).sort(), ['case1', 'case3', 'case4'].map(c => path.join(c, '_render', 'kobo')).sort());
  assert.equal(C.pruneStale(rc, 0).removed, 0, '0 days = never');
});
