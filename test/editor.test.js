// Editor server: plans list, plan + labels, byte ranges, save as a new name only, nothing served outside the allowed folders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startEditor } from '../src/editor/server.js';

test('editor server API', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-ed-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-out-'));
  const cs = path.join(root, 'case1'); fs.mkdirSync(path.join(cs, 'edit_plans'), { recursive: true }); fs.mkdirSync(path.join(cs, 'media'));
  const media = path.join(cs, 'media', 'a.bin'); fs.writeFileSync(media, Buffer.from([...Array(100).keys()]));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'no');
  const plan = { fps: 30, framings: { W: { s: 1, cx: 0.5, cy: 0.5 } }, shots: [{ src_in: 0, frames: 30, framing: 'W', video: media.replace(/\\/g, '/'), voice: '' }], images: [], sfx: [], texts: [] };
  const pp = path.join(cs, 'edit_plans', 'p_v01.json'); fs.writeFileSync(pp, JSON.stringify(plan));
  const { server, url } = await startEditor({ root, port: 0 });
  try {
    const get = (p, h) => fetch(url.replace(/\/$/, '') + p, { headers: h });
    const projects = await (await get('/api/projects')).json();
    assert.equal(projects.length, 1); assert.equal(projects[0].plans[0].name, 'p_v01');
    const r = await (await get('/api/plan?path=' + encodeURIComponent(pp))).json();
    assert.equal(r.base, 'p_v01'); assert.equal(JSON.parse(r.text).fps, 30);
    const part = await get('/file?path=' + encodeURIComponent(media), { Range: 'bytes=10-19' });
    assert.equal(part.status, 206); assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    assert.equal((await get('/file?path=' + encodeURIComponent(path.join(outside, 'secret.txt')))).status, 403);
    const save = (name) => fetch(url + 'api/save?path=' + encodeURIComponent(pp) + '&name=' + name, { method: 'POST', body: JSON.stringify(plan) });
    assert.equal((await save('p_v02')).status, 200);
    assert.ok(fs.existsSync(path.join(cs, 'edit_plans', 'p_v02.json')));
    assert.equal((await save('p_v02')).status, 409);
    assert.equal((await save('..%2Fevil')).status, 400);
    assert.equal((await get('/')).status, 200);
  } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});
