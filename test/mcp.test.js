// Starts the MCP server like an AI client does (stdio) and walks the feedback -> rule loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'reel-kobo.js');
const txt = (r) => r.content.map(c => c.text).join('\n');

test('MCP: guide, rules, feedback -> learn -> add_rule, share', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-'));
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], env: { ...process.env, REEL_KOBO_HOME: home } }));
  try {
    const tools = (await client.listTools()).tools.map(t => t.name).sort();
    for (const t of ['kobo_add_rule', 'kobo_analyze_reference', 'kobo_build_plan', 'kobo_clean', 'kobo_close_feedback', 'kobo_compare_reference', 'kobo_editor', 'kobo_feedback', 'kobo_fonts', 'kobo_guide', 'kobo_job', 'kobo_learn', 'kobo_make_telops', 'kobo_precheck', 'kobo_read', 'kobo_reference_map', 'kobo_reference_style', 'kobo_reference_template', 'kobo_render', 'kobo_rules', 'kobo_share', 'kobo_telop_styles', 'kobo_doctor', 'kobo_setup', 'kobo_get_material', 'kobo_start_project']) assert.ok(tools.includes(t), t);

    const g = txt(await client.callTool({ name: 'kobo_guide', arguments: { type: 'interview' } }));
    assert.match(g, /必ず守るルール/);

    const f1 = txt(await client.callTool({ name: 'kobo_feedback', arguments: { text: 'テロップの出だしが声より遅い', area: 'telop', version: 'v02' } }));
    assert.match(f1, /記録しました: fb-/);
    const f2 = txt(await client.callTool({ name: 'kobo_feedback', arguments: { text: 'またテロップの出だしが声より遅い' } }));
    assert.match(f2, /前にも似た指摘/);

    const l = txt(await client.callTool({ name: 'kobo_learn', arguments: {} }));
    assert.match(l, /2 件/);
    const ids = [...l.matchAll(/## (fb-[0-9a-f]+)/g)].map(m => m[1]);
    const add = txt(await client.callTool({ name: 'kobo_add_rule', arguments: { area: 'telop', rule: 'テスト用のルール: 出だしは声の頭の5フレーム前', check: 'auto', params: { lead_frames: 5 }, feedback_ids: ids } }));
    assert.match(add, /telop-l001/);
    const after = txt(await client.callTool({ name: 'kobo_learn', arguments: {} }));
    assert.match(after, /ありません/);
    const found = txt(await client.callTool({ name: 'kobo_rules', arguments: { query: '出だし 5フレーム' } }));
    assert.match(found, /telop-l001/);

    const share = txt(await client.callTool({ name: 'kobo_share', arguments: {} }));
    const file = share.split(': ').pop().trim();
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(j.rules.length, 1);
    assert.equal(j.rules[0].from_feedback, undefined);
  } finally { await client.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
