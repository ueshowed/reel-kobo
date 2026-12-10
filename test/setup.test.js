// First-run pieces: init (the .claude work folder), doctor, the sound-effect list and the mp3 -> lab wav conversion. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-setup-'));
process.env.REEL_KOBO_HOME = home;
const S = await import('../src/setup.js');
const { initWorkspace } = await import('../src/init.js');
const { ffmpegPath } = await import('../src/ffmpeg.js');

test('init: CLAUDE.md, skills, agent, .mcp.json and settings; an existing CLAUDE.md is kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-ws-'));
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# mine\n');
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  initWorkspace(dir);
  const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
  assert.ok(mcp.mcpServers.other && mcp.mcpServers['reel-kobo'].args[0].endsWith('bin/reel-kobo.js'));
  const set = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  assert.ok(set.enabledMcpjsonServers.includes('reel-kobo') && set.permissions.allow.includes('mcp__reel-kobo'));
  assert.match(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), /^# mine[\s\S]*@CLAUDE\.reel-kobo\.md/);
  assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.reel-kobo.md')));
  const skills = fs.readdirSync(path.join(dir, '.claude', 'skills'));
  assert.ok(skills.length >= 7);
  for (const s of skills) {   // each skill: frontmatter with its own name and a description
    const md = fs.readFileSync(path.join(dir, '.claude', 'skills', s, 'SKILL.md'), 'utf8');
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md); assert.ok(fm, s);
    assert.match(fm[1], new RegExp(`^name: ${s}$`, 'm')); assert.match(fm[1], /^description: .{20,}/m);
  }
  assert.ok(fs.existsSync(path.join(dir, '.claude', 'agents', 'reel-checker.md')));
  initWorkspace(dir);   // twice: nothing duplicated
  assert.equal((fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8').match(/@CLAUDE\.reel-kobo\.md/g) || []).length, 1);
});

test('skills only name MCP tools that exist', () => {
  const mcp = fs.readFileSync(path.join(PKG, 'src', 'mcp.js'), 'utf8');
  const have = new Set([...mcp.matchAll(/registerTool\('(kobo_[a-z_]+)'/g)].map(m => m[1]));
  const files = [...fs.readdirSync(path.join(PKG, 'skills')).map(s => path.join(PKG, 'skills', s, 'SKILL.md')), path.join(PKG, 'agents', 'reel-checker.md'), path.join(PKG, 'workspace', 'CLAUDE.md')];
  for (const f of files) for (const m of fs.readFileSync(f, 'utf8').replace(/mcp__reel-kobo__/g, '').matchAll(/\bkobo_[a-z_]+/g)) assert.ok(have.has(m[0]), `${path.basename(path.dirname(f))}: ${m[0]}`);
});

test('doctor lists what is missing in an empty home', () => {
  const items = S.doctor();
  const sfx = items.find(i => i.name.startsWith('効果音'));
  assert.equal(sfx.ok, false); assert.match(sfx.fix, /setup/);
  assert.match(S.doctorText(items), /足りないもの/);
});

test('sound list: 33 standard sounds with soundeffect-lab URLs; the catalog finds by file or Japanese name', () => {
  const list = S.standardSfx();
  assert.equal(list.length, 33);
  for (const s of list) assert.match(s.url, /^https:\/\/soundeffect-lab\.info\/sound\/.+\.mp3$/);
  assert.equal(S.catalogEntry('decision5')?.label, '決定ボタンを押す5');
  assert.equal(S.catalogEntry('決定ボタンを押す5')?.name, 'decision5');
});

test('mp3 -> lab wav: tail cut, peak -3 dBFS, optional length cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-sfx-'));
  const mp3 = path.join(dir, 'beep.mp3');
  spawnSync(ffmpegPath(), ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=880:d=0.4,volume=0.2,apad=pad_dur=1', mp3]);
  const wav = path.join(dir, 'beep.wav'); S.toLabWav(mp3, wav);
  const r = spawnSync(ffmpegPath(), ['-i', wav, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  assert.ok(Math.abs(+/max_volume: (-?[\d.]+)/.exec(r)[1] + 3) <= 0.3, r);
  const dur = (f) => { const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(spawnSync(ffmpegPath(), ['-i', f], { encoding: 'utf8' }).stderr); return +m[3] + 60 * m[2]; };
  assert.ok(dur(wav) < 0.7, 'tail cut: ' + dur(wav));
  const cap = path.join(dir, 'cap.wav'); S.toLabWav(mp3, cap, { maxS: 0.2 });
  assert.ok(Math.abs(dur(cap) - 0.2) < 0.03);
});

test('plugin: manifest, marketplace, MCP and hook files; the hook prints valid additionalContext', () => {
  const j = (f) => JSON.parse(fs.readFileSync(path.join(PKG, f), 'utf8'));
  assert.equal(j('.claude-plugin/plugin.json').name, 'reel-kobo');
  const mk = j('.claude-plugin/marketplace.json'); assert.equal(mk.plugins[0].name, 'reel-kobo'); assert.match(mk.plugins[0].source, /^\.\//); assert.ok(mk.owner.name);
  assert.deepEqual(j('.mcp.json').mcpServers['reel-kobo'].args, ['${CLAUDE_PLUGIN_ROOT}/bin/reel-kobo.js', 'mcp']);
  assert.match(j('hooks/hooks.json').hooks.SessionStart[0].hooks[0].command, /session-start\.mjs/);
  const r = spawnSync(process.execPath, [path.join(PKG, 'scripts', 'session-start.mjs')], { encoding: 'utf8', env: { ...process.env, REEL_KOBO_HOME: home, REEL_KOBO_SKIP_INSTALL: '1' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'SessionStart');
  assert.match(out.additionalContext, /kobo_guide/); assert.match(out.additionalContext, /足りないもの/);
  assert.ok(out.additionalContext.length < 10000);
});
