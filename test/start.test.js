// Kickoff without the network: URL kinds, the not-public HTML page, resume of a cut transfer, folder layout,
// and analysis + summary of a short video made with ffmpeg (whisper not set up).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as G from '../src/get.js';
import { runFF } from '../src/ffmpeg.js';

const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'reel-kobo.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-start-'));
// made-up ids (not real files)
const FID = 'AbCdEfGhIjKlMnOpQrStUv_-x';
const GD = 'https://drive.google' + '.com';
const DB = 'https://www.dropbox' + '.com';

test('URL kinds: Drive file / folder, Dropbox file / folder, direct, docs refused', () => {
  for (const u of [`${GD}/file/d/${FID}/view?usp=sharing`, `${GD}/open?id=${FID}`, `${GD}/uc?id=${FID}&export=download`]) {
    const c = G.classifyUrl(u);
    assert.equal(c.kind, 'drive-file'); assert.equal(c.id, FID);
    assert.match(c.url, new RegExp(`usercontent\\.google\\.com/download\\?id=${FID}&export=download&confirm=t`));
  }
  for (const u of [`${GD}/drive/folders/${FID}?usp=sharing`, `${GD}/drive/u/1/folders/${FID}`]) {
    const c = G.classifyUrl(u); assert.equal(c.kind, 'drive-folder'); assert.equal(c.id, FID); assert.match(c.url, /embeddedfolderview\?id=/);
  }
  assert.throws(() => G.classifyUrl('https://docs.google' + '.com/document/d/' + FID + '/edit'), /ドキュメント/);
  let c = G.classifyUrl(`${DB}/scl/fi/abc123/clip.mp4?rlkey=xyz&dl=0`);
  assert.equal(c.kind, 'dropbox'); assert.match(c.url, /dl=1/); assert.doesNotMatch(c.url, /dl=0/); assert.match(c.url, /rlkey=xyz/);
  c = G.classifyUrl(`${DB}/s/abc123/clip.mov`); assert.equal(c.kind, 'dropbox'); assert.match(c.url, /\?dl=1$/);
  assert.equal(G.classifyUrl(`${DB}/scl/fo/abc123/def?rlkey=k&dl=0`).kind, 'dropbox-folder');
  assert.equal(G.classifyUrl(`${DB}/sh/abc123/def?dl=0`).kind, 'dropbox-folder');
  assert.equal(G.classifyUrl('https://example.com/a.mp4').kind, 'direct');
  assert.throws(() => G.classifyUrl('not a url and not a file'), /見つかりません/);
});

test('names: Content-Disposition (UTF-8 and raw bytes), unsafe characters, HTML entities, Drive folder page', () => {
  assert.equal(G.fileNameFromDisposition(`attachment; filename="x.mp4"; filename*=UTF-8''%E7%B4%A0%E6%9D%90.mp4`), '素材.mp4');
  assert.equal(G.fileNameFromDisposition('attachment; filename="' + Buffer.from('素材.mov', 'utf8').toString('latin1') + '"'), '素材.mov');
  assert.equal(G.safeName('a/b:c?.mp4'), 'a_b_c_.mp4');
  assert.equal(G.safeName('..'), '_');
  assert.equal(G.htmlDecode('A &amp; B &#39;c&#x27; &quot;'), `A & B 'c' "`);
  const html = `<div class="flip-entry" id="entry-${FID}"><a href="${GD}/file/d/${FID}/view?usp=drive_web"><div class="flip-entry-title">IMG_0001.MOV</div></a></div>` +
    `<div class="flip-entry" id="entry-F2"><a href="${GD}/drive/folders/F2"><div class="flip-entry-title">sub &amp; more</div></a></div>` +
    `<div class="flip-entry" id="entry-D3"><a href="https://docs.google` + `.com/document/d/D3/edit"><div class="flip-entry-title">memo</div></a></div>`;
  const e = G.parseDriveFolder(html);
  assert.deepEqual(e.map(x => [x.title, x.folder, x.doc]), [['IMG_0001.MOV', false, false], ['sub & more', true, false], ['memo', false, true]]);
  assert.equal(G.parseDriveFolder('<html>sign in</html>'), null);
  const warn = `<form id="download-form" action="https://drive.usercontent.google.com/download" method="get"><input type="hidden" name="id" value="${FID}"><input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="u-1"></form>`;
  const u = new URL(G.driveConfirmUrl(warn));
  assert.equal(u.searchParams.get('id'), FID); assert.equal(u.searchParams.get('uuid'), 'u-1');
});

// A fake fetch: serves `body` with Content-Disposition, honours Range, can cut the first transfer short, or serve HTML.
function fakeFetch({ body, name = 'clip.mp4', html = false, cutFirstAt = 0, status = 200 }) {
  let calls = 0; const seen = [];
  const f = async (url, opt = {}) => {
    calls++; seen.push({ url, range: opt.headers?.Range });
    if (status !== 200) return new Response('no', { status });
    if (html) return new Response('<html><body>Sign in</body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const m = (opt.headers?.Range || '').match(/bytes=(\d+)-/); const from = m ? +m[1] : 0;
    const part = body.subarray(from);
    const headers = { 'content-type': 'video/mp4', 'content-length': String(part.length), 'content-disposition': `attachment; filename="${name}"` };
    if (from) headers['content-range'] = `bytes ${from}-${body.length - 1}/${body.length}`;
    if (calls === 1 && cutFirstAt) {
      let n = 0;   // first read gets the head, the second read fails (error() would drop a queued chunk)
      const stream = new ReadableStream({ pull(c) { if (n++ === 0) c.enqueue(part.subarray(0, cutFirstAt)); else c.error(new Error('connection reset')); } });
      return new Response(stream, { status: 200, headers });
    }
    return new Response(part, { status: from ? 206 : 200, headers });
  };
  f.seen = seen; return f;
}

test('download: saved under the server name, resumed with Range after a cut, skipped when asked again', async () => {
  const dir = tmp();
  try {
    const body = Buffer.alloc(200000, 7); body[199999] = 9;
    const ff = fakeFetch({ body, cutFirstAt: 50000 });
    const r = await G.getMaterial('https://example.com/x?id=1', dir, { fetchImpl: ff });
    assert.equal(r.files.length, 1); assert.equal(path.basename(r.files[0]), 'clip.mp4');
    assert.ok(fs.readFileSync(r.files[0]).equals(body));
    assert.equal(ff.seen[1].range, 'bytes=50000-');
    assert.deepEqual(fs.readdirSync(dir).filter(f => f.startsWith('.kobo-dl')), []);
    const again = await G.getMaterial('https://example.com/x?id=1', dir, { fetchImpl: fakeFetch({ body }), skipExisting: true });
    assert.equal(again.skipped.length, 1);
    assert.deepEqual(fs.readdirSync(dir).filter(f => !f.startsWith('.')), ['clip.mp4']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('download: a stalled transfer is cut and resumed', async () => {
  const dir = tmp();
  try {
    const body = Buffer.from('0123456789abcdef'); let calls = 0; const ranges = [];
    const fetchImpl = async (url, opt) => {
      calls++; ranges.push(opt.headers?.Range);
      const from = +((opt.headers?.Range || '').match(/(\d+)-/)?.[1] || 0);
      const headers = { 'content-type': 'video/mp4', 'content-length': String(body.length - from), ...(from ? { 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` } : {}) };
      if (calls === 1) {   // sends 4 bytes, then nothing until aborted
        let n = 0;
        return new Response(new ReadableStream({ pull(c) { if (n++ === 0) { c.enqueue(body.subarray(0, 4)); return; } return new Promise((_, rej) => opt.signal.addEventListener('abort', () => rej(new Error('aborted')))); } }), { headers });
      }
      return new Response(body.subarray(from), { status: from ? 206 : 200, headers });
    };
    const part = path.join(dir, 'x.part');
    const r = await G.fetchToFile('https://example.com/s', part, { fetchImpl, stallSec: 1, minBps: 1024 });
    assert.equal(r.type, 'video/mp4');
    assert.equal(fs.readFileSync(part, 'utf8'), '0123456789abcdef');
    assert.deepEqual(ranges, [undefined, 'bytes=4-']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('download: an HTML page means "not shared with anyone with the link"; 404 is not retried', async () => {
  const dir = tmp();
  try {
    await assert.rejects(G.getMaterial(`${GD}/file/d/${FID}/view`, dir, { fetchImpl: fakeFetch({ html: true }) }), /リンクを知っている全員/);
    const nf = fakeFetch({ status: 404 });
    await assert.rejects(G.getMaterial('https://example.com/gone.mp4', dir, { fetchImpl: nf }), /404/);
    assert.equal(nf.seen.length, 1);
    await assert.rejects(G.getMaterial('https://example.com/a.mp4', dir, { listOnly: true }), /フォルダのリンクだけ/);
    assert.deepEqual(fs.readdirSync(dir).filter(f => !f.startsWith('.')), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('download: Drive folder (fake listing) -> files and subfolder, docs skipped, listOnly lists', async () => {
  const dir = tmp();
  try {
    const page = (entries) => entries.map(([id, t, href]) => `<div class="flip-entry" id="entry-${id}"><a href="${href}"><div class="flip-entry-title">${t}</div></a></div>`).join('') || '<div class="folderlandingpage"></div>';
    const fetchImpl = async (url) => {
      const m = String(url).match(/embeddedfolderview\?id=([\w-]+)/);
      if (m && m[1] === 'ROOT') return new Response(page([['A1', 'a.mp4', `${GD}/file/d/A1/view`], ['SUB', 'sub', `${GD}/drive/folders/SUB`], ['D1', 'memo', 'https://docs.google' + '.com/document/d/D1/edit']]), { headers: { 'content-type': 'text/html' } });
      if (m && m[1] === 'SUB') return new Response(page([['B1', 'b.mov', `${GD}/file/d/B1/view`]]), { headers: { 'content-type': 'text/html' } });
      const id = String(url).match(/id=(\w+)/)[1];
      return new Response(Buffer.from('data-' + id), { headers: { 'content-type': 'video/mp4', 'content-disposition': `attachment; filename="${id === 'A1' ? 'a.mp4' : 'b.mov'}"` } });
    };
    const list = await G.getMaterial(`${GD}/drive/folders/ROOT`, dir, { listOnly: true, fetchImpl });
    assert.deepEqual(list.listed.map(x => x.path), ['a.mp4', 'sub/', 'sub/b.mov', 'memo']);
    assert.deepEqual(fs.readdirSync(dir), []);
    const r = await G.getMaterial(`${GD}/drive/folders/ROOT`, dir, { fetchImpl });
    assert.equal(r.files.length, 2);
    assert.equal(fs.readFileSync(path.join(dir, 'sub', 'b.mov'), 'utf8'), 'data-B1');
    assert.deepEqual(r.skipped, ['memo']);
    const again = await G.getMaterial(`${GD}/drive/folders/ROOT`, dir, { skipExisting: true, fetchImpl });
    assert.deepEqual(again.skipped.sort(), ['a.mp4', 'memo', 'sub/b.mov']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('zip is extracted into its own folder (Dropbox folder links arrive as zip)', async () => {
  const dir = tmp();
  try {
    // make a zip with the platform's own tool
    const src = path.join(dir, 'src'); fs.mkdirSync(path.join(src, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(src, 'inner', 'x.txt'), 'hello');
    const zip = path.join(dir, 'pack.zip');
    const tarExe = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : null;
    const r = tarExe ? spawnSync(tarExe, ['-a', '-cf', zip, '-C', src, 'inner']) : spawnSync('zip', ['-qr', zip, 'inner'], { cwd: src });
    if (r.status !== 0 || !fs.existsSync(zip)) return; // no zip tool here: nothing to test
    const body = fs.readFileSync(zip);
    const fetchImpl = async () => new Response(body, { headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="pack.zip"' } });
    const out = path.join(dir, 'dest');
    const g = await G.getMaterial(`${DB}/scl/fo/abc/def?rlkey=k&dl=0`, out, { fetchImpl });
    assert.equal(g.kind, 'dropbox-folder');
    assert.equal(fs.readFileSync(path.join(out, 'pack', 'inner', 'x.txt'), 'utf8'), 'hello');
    assert.ok(!fs.existsSync(path.join(out, 'pack.zip')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('start: folders, local material copied, video analyzed, kickoff written, second run skips; whisper not set up', async () => {
  const root = tmp(); const home = tmp();
  const saved = { h: process.env.REEL_KOBO_HOME, w: process.env.REEL_KOBO_WHISPER, m: process.env.REEL_KOBO_WHISPER_MODEL };
  process.env.REEL_KOBO_HOME = home; delete process.env.REEL_KOBO_WHISPER; delete process.env.REEL_KOBO_WHISPER_MODEL;
  try {
    // 4 s vertical clip with a hard cut at 2 s (red -> blue) and a tone
    const clip = path.join(root, 'clip.mp4');
    await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=180x320:r=30:d=2', '-f', 'lavfi', '-i', 'color=c=blue:s=180x320:r=30:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-map', '2:a', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-shortest', clip]);
    const { startProject } = await import('../src/start.js');
    const r = await startProject({ root, name: 'test_case', materials: [clip], references: [clip] });
    const proj = path.join(root, 'test_case');
    for (const d of ['素材', 'リファレンス', 'plans', '出力']) assert.ok(fs.existsSync(path.join(proj, d)), d);
    const mat = path.join(proj, '素材', '01', 'clip.mp4');
    assert.ok(fs.existsSync(mat));
    const a = path.join(proj, '素材', '01', '_analysis', 'clip');
    const info = JSON.parse(fs.readFileSync(path.join(a, 'info.json'), 'utf8'));
    assert.equal(info.w, 180); assert.equal(info.h, 320); assert.equal(info.vertical, true);
    assert.ok(Math.abs(info.dur - 4) < 0.15, 'dur ' + info.dur);
    assert.equal(info.shots.length, 2); assert.ok(Math.abs(info.shots[1].start - 2) < 0.05);
    assert.ok(fs.existsSync(path.join(a, 'shots_01.jpg'))); assert.ok(fs.existsSync(path.join(a, 'overview_01.jpg')));
    assert.match(fs.readFileSync(path.join(a, 'summary.md'), 'utf8'), /Duration: 4\.\d\d s[\s\S]*Video: 180x320 \(vertical\)[\s\S]*\| 2 \| 2\.0/);
    assert.ok(fs.existsSync(path.join(proj, 'リファレンス', '_analysis', 'clip', 'summary.md')));
    const k = fs.readFileSync(r.kickoff, 'utf8');
    assert.match(k, /素材\/01\/clip\.mp4 \| 動画 \|[^\n]*\| 180x320 \| 縦 \|/);
    assert.match(k, /whisper\.cpp が設定されていません/);
    assert.equal(r.materials.length, 1); assert.equal(r.references.length, 1);

    // again: nothing is copied or analyzed twice
    const before = fs.statSync(path.join(a, 'summary.md')).mtimeMs;
    const log = []; await startProject({ root, name: 'test_case', materials: [clip], references: [clip], onProgress: (s) => log.push(s) });
    assert.equal(fs.statSync(path.join(a, 'summary.md')).mtimeMs, before);
    assert.deepEqual(fs.readdirSync(path.join(proj, '素材', '01')).filter(f => !f.startsWith('.') && f !== '_analysis'), ['clip.mp4']);
    assert.ok(log.some(s => /もう落としてある/.test(s)));
    await assert.rejects(startProject({ root, name: '../x' }), /使えない文字/);
  } finally {
    for (const [k, v] of [['REEL_KOBO_HOME', saved.h], ['REEL_KOBO_WHISPER', saved.w], ['REEL_KOBO_WHISPER_MODEL', saved.m]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CLI: start and get print their usage', () => {
  for (const c of ['start', 'get']) {
    const r = spawnSync(process.execPath, [bin, c, '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0); assert.match(r.stdout, /使い方: reel-kobo /);
  }
});
