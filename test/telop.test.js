// Every shipped telop style renders; motions chain into plan images; text rules are caught.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadStyles, renderTelops, makeTelop, lintTelop, downloadFonts } from '../src/telop/index.js';
import { useFont } from '../src/telop/fonts.js';

before(async () => { try { useFont('gothic'); useFont('serif'); useFont('round'); } catch { await downloadFonts(); } });

test('every shipped style renders a sane PNG', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-telop-'));
  try {
    const st = loadStyles();
    const items = Object.keys(st).map(k => ({ out: path.join(dir, k + '.png'), style: k, text: st[k].kind === 'box' ? '聞き手\n2年' : '単位頑張る' }));
    const r = await renderTelops({ scale: 2, items });
    assert.equal(r.length, items.length);
    for (const x of r) {
      const k = path.basename(x.out, '.png');
      assert.ok(x.w > 50 && x.h > 30, `${k}: ${x.w}x${x.h}`);
      if (st[k].kind === 'band') assert.equal(x.w, 2160); else assert.ok(x.w < 2160, `${k} too wide: ${x.w}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a telop with slam+shine becomes back-to-back plan images, the still one last', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-telop-'));
  try {
    const r = await makeTelop({ text: 'めちゃくちゃ楽しい', style: 'br', outDir: dir, f0: 100, f1: 160, y: 0.55, anim: 'slam+shine' });
    const im = r.images;
    assert.equal(im[0].f0, 100);
    for (let i = 1; i < im.length; i++) assert.equal(im[i].f0, im[i - 1].f1, 'no gap / overlap');
    assert.equal(im[im.length - 1].path, r.png.replace(/\\/g, '/'));
    assert.equal(im[im.length - 1].f1, 160);
    assert.equal(im.length, 8 + 1 + 21 + 1);   // 8 slam frames, the still wait (5), 21 shine frames, the still
    assert.ok(im.every(x => x.width_frac > 0 && x.width_frac < 3));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('text rules', () => {
  assert.deepEqual(lintTelop('楽しいです'), []);
  assert.ok(lintTelop('楽しい、です。').some(w => w.includes('句読点')));
  assert.ok(lintTelop('１年生').some(w => w.includes('全角')));
  assert.ok(lintTelop('あいうえおかきくけこさしすせそたち').some(w => w.includes('16 字')));
  assert.ok(lintTelop('最高の大学').some(w => w.includes('最上級')));
  assert.ok(lintTelop('短い', { f0: 0, f1: 15 }).some(w => w.includes('0.7 秒')));
});
