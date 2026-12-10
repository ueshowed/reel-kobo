// Knowledge store: the shipped rules (knowledge/) + the user's own rules and feedback (~/.reel-kobo/).
// The user's rules override shipped ones with the same id; { "disabled": true } hides one.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASE_DIR = path.join(PKG_DIR, 'knowledge');
export function homeDir() { return process.env.REEL_KOBO_HOME || path.join(os.homedir(), '.reel-kobo'); }
const localRulesFile = () => path.join(homeDir(), 'knowledge', 'rules.local.json');
const feedbackFile = () => path.join(homeDir(), 'feedback.jsonl');

export const AREAS = {
  telop: 'テロップ', voice: '声の切り方', sound: '効果音・BGM・音量', picture: '画', export: '書き出し・納品',
  workflow: '進め方・報告', check: 'チェック', ref: '参考の分析'
};
export const TYPES = {
  all: '全部の型', interview: 'インタビュー', 'camera-pass': 'カメラ渡す', utsurundesu: '写ルンです渡してみた',
  reference: '参考の完全再現', 'ai-video': 'AI 生成動画', pv: 'PV', 'app-intro': 'アプリ・サービス紹介', gourmet: 'グルメ（ナレーション食レポ）',
  debate: '大学対決の討論', talk: '座談会トーク'
};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return fallback; }
}
function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8'); }

export function loadRules() {
  const base = readJson(path.join(BASE_DIR, 'rules.json'), []);
  const local = readJson(localRulesFile(), []);
  const byId = new Map();
  for (const r of base) byId.set(r.id, { ...r, origin: 'shipped' });
  for (const r of local) byId.set(r.id, { ...(byId.get(r.id) || {}), ...r, origin: 'local' });
  return [...byId.values()].filter(r => !r.disabled);
}

// ---------------------------------------------------------------- search (Japanese-friendly: character bigrams)
function grams(s) {
  const t = String(s || '').toLowerCase().replace(/[\s、。・「」『』（）()［］\[\]【】!！?？,.:：;；"'`~〜ー\-_/]+/g, '');
  const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); if (t.length === 1) g.add(t);
  return g;
}
export function similarity(a, b) {
  const A = grams(a), B = grams(b); if (!A.size || !B.size) return 0;
  let n = 0; for (const x of A) if (B.has(x)) n++;
  return n / Math.min(A.size, B.size);
}
export function findRules({ area, type, level, query, limit = 400 } = {}) {
  let rs = loadRules();
  if (area) rs = rs.filter(r => r.area === area || String(r.area).startsWith(area));
  if (type && type !== 'all') rs = rs.filter(r => (r.types || ['all']).some(t => t === 'all' || t === type));
  if (level) rs = rs.filter(r => r.level === level);
  if (query) rs = rs.map(r => ({ r, s: similarity(query, `${r.rule} ${r.why || ''} ${r.id}`) })).filter(x => x.s > 0.12).sort((a, b) => b.s - a.s).map(x => x.r);
  else rs.sort((a, b) => (a.level === b.level ? 0 : a.level === 'must' ? -1 : 1) || String(a.id).localeCompare(String(b.id)));
  return rs.slice(0, limit);
}
export function formatRule(r, compact = false) {
  const chk = { auto: '自動', visual: '目視', ear: '耳' }[r.check] || r.check || '';
  const lv = r.level === 'must' ? '必須' : '推奨';
  if (compact) return `- [${r.id}] ${r.rule}${r.origin === 'local' ? '（自分のルール）' : ''}`;
  const hasParams = r.params && Object.keys(r.params).length;
  return `- [${r.id}] (${lv}${chk ? '・' + chk : ''}${r.origin === 'local' ? '・自分のルール' : ''}) ${r.rule}` + (r.why ? `\n  理由: ${r.why}` : '') + (hasParams ? `\n  数値: ${JSON.stringify(r.params)}` : '');
}

// ---------------------------------------------------------------- knowledge files
export function listDocs() {
  const out = [];
  const walk = (d, rel) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('_') || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name), r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(p, r); else if (e.name.endsWith('.md')) out.push(r);
    }
  };
  walk(BASE_DIR, '');
  return out.sort();
}
export function readDoc(rel) {
  const clean = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.includes('..')) throw new Error('bad path');
  const p = path.join(BASE_DIR, clean);
  if (!p.startsWith(BASE_DIR) || !fs.existsSync(p)) throw new Error('not found: ' + rel);
  return fs.readFileSync(p, 'utf8');
}

// ---------------------------------------------------------------- feedback -> rules (the loop that makes the app grow)
export function loadFeedback() {
  if (!fs.existsSync(feedbackFile())) return [];
  return fs.readFileSync(feedbackFile(), 'utf8').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
function saveFeedback(list) { fs.mkdirSync(homeDir(), { recursive: true }); fs.writeFileSync(feedbackFile(), list.map(x => JSON.stringify(x)).join('\n') + (list.length ? '\n' : ''), 'utf8'); }
export function relatedRules(text, n = 5) {
  return loadRules().map(r => ({ r, s: similarity(text, r.rule + ' ' + (r.why || '')) })).filter(x => x.s >= 0.25).sort((a, b) => b.s - a.s).slice(0, n);
}
export function addFeedback({ text, area, type, project, version, at }) {
  const list = loadFeedback();
  const item = { id: 'fb-' + crypto.randomBytes(4).toString('hex'), time: new Date().toISOString(), text, area: area || null, type: type || null, project: project || null, version: version || null, at: at || null, status: 'open' };
  const rel = relatedRules(text);
  item.related = rel.map(x => x.r.id);
  const repeats = list.filter(f => similarity(f.text, text) >= 0.45).map(f => f.id);
  item.repeats = repeats;
  list.push(item); saveFeedback(list);
  return { item, related: rel, repeats };
}
export function openFeedback() { return loadFeedback().filter(f => f.status === 'open'); }
export function nextId(area) {
  const used = new Set(loadRules().map(r => r.id).concat(readJson(localRulesFile(), []).map(r => r.id)));
  for (let i = 1; i < 1000; i++) { const id = `${area}-l${String(i).padStart(3, '0')}`; if (!used.has(id)) return id; }
  throw new Error('no id left');
}
export function addRule(rule, feedbackIds = []) {
  const local = readJson(localRulesFile(), []);
  const r = { ...rule };
  if (!r.id) r.id = nextId(r.area || 'workflow');
  r.types = r.types && r.types.length ? r.types : ['all'];
  r.level = r.level || 'must'; r.check = r.check || 'visual';
  r.added = new Date().toISOString().slice(0, 10);
  if (feedbackIds.length) r.from_feedback = feedbackIds;
  const i = local.findIndex(x => x.id === r.id);
  if (i >= 0) local[i] = { ...local[i], ...r }; else local.push(r);
  writeJson(localRulesFile(), local);
  if (feedbackIds.length) {
    const fb = loadFeedback();
    for (const f of fb) if (feedbackIds.includes(f.id)) { f.status = 'learned'; f.rule = r.id; }
    saveFeedback(fb);
  }
  return r;
}
export function closeFeedback(ids, note) {
  const fb = loadFeedback();
  for (const f of fb) if (ids.includes(f.id)) { f.status = 'closed'; f.note = note || null; }
  saveFeedback(fb);
}
export function exportContribution(outDir) {
  const local = readJson(localRulesFile(), []);
  const file = path.join(outDir || homeDir(), `contribution-${new Date().toISOString().slice(0, 10)}.json`);
  writeJson(file, { app: 'reel-kobo', kind: 'rules-contribution', rules: local.map(({ from_feedback, origin, ...r }) => r) });
  return { file, count: local.length };
}
