// Merge knowledge/_parts/*.rules.json into knowledge/rules.json and check them.
import fs from 'node:fs';
import path from 'node:path';
import { BASE_DIR, AREAS, TYPES } from '../src/knowledge.js';

const partsDir = path.join(BASE_DIR, '_parts');
const errors = [], warnings = [];
const all = [];
for (const f of fs.readdirSync(partsDir).filter(f => f.endsWith('.rules.json')).sort()) {
  let arr;
  try { arr = JSON.parse(fs.readFileSync(path.join(partsDir, f), 'utf8').replace(/^﻿/, '')); } catch (e) { errors.push(`${f}: JSON を読めない (${e.message})`); continue; }
  if (!Array.isArray(arr)) { errors.push(`${f}: 配列ではない`); continue; }
  for (const r of arr) all.push({ ...r, _part: f });
}
const seen = new Map();
for (const r of all) {
  const where = `${r._part} ${r.id}`;
  if (!r.id || !/^[a-z][a-z0-9-]*-[a-z]?\d{3}$/.test(r.id)) errors.push(`${where}: id の形が違う`);
  if (seen.has(r.id)) errors.push(`${where}: id が重複（${seen.get(r.id)} にもある）`); else seen.set(r.id, r._part);
  const area = String(r.area || '');
  if (!AREAS[area] && !area.startsWith('type-')) warnings.push(`${where}: 分野 ${area} は一覧に無い`);
  for (const t of r.types || []) if (!TYPES[t]) errors.push(`${where}: 型 ${t} は一覧に無い`);
  if (!['must', 'should'].includes(r.level)) errors.push(`${where}: level は must/should`);
  if (!['auto', 'visual', 'ear'].includes(r.check)) errors.push(`${where}: check は auto/visual/ear`);
  if (!r.rule || r.rule.length < 4) errors.push(`${where}: rule が空`);
}
const rules = all.map(({ _part, ...r }) => r);
fs.writeFileSync(path.join(BASE_DIR, 'rules.json'), JSON.stringify(rules, null, 1) + '\n', 'utf8');
const byArea = {}; for (const r of rules) byArea[r.area] = (byArea[r.area] || 0) + 1;
console.log(`rules.json: ${rules.length} rules ${JSON.stringify(byArea)}`);
for (const w of warnings) console.log('WARN ' + w);
for (const e of errors) console.log('NG   ' + e);
process.exitCode = errors.length ? 1 : 0;
