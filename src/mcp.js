// MCP server (stdio). Any MCP client (Claude Code, Claude Desktop, Cursor, ...) gets the same rules and the same feedback loop.
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as K from './knowledge.js';

const pkg = JSON.parse(fs.readFileSync(path.join(K.PKG_DIR, 'package.json'), 'utf8'));
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const areaEnum = z.enum(Object.keys(K.AREAS));
const typeEnum = z.enum(Object.keys(K.TYPES));

function tryDoc(rel) { try { return K.readDoc(rel); } catch { return null; } }

export function guideText(type) {
  const parts = [];
  parts.push(`# reel-kobo ${pkg.version}: 作業の前に読むこと`);
  parts.push(tryDoc('README.md') || '');
  if (type && type !== 'all') {
    const t = tryDoc(`types/${type}.md`);
    parts.push(t ? `## 型: ${K.TYPES[type]}\n\n${t}` : `（型 ${type} の説明はまだありません）`);
  }
  const must = K.findRules({ type: type || 'all', level: 'must' });
  const byArea = {};
  for (const r of must) (byArea[r.area] ||= []).push(r);
  parts.push(`## 必ず守るルール（${must.length} 個。理由と数値は kobo_rules、全文は kobo_read rules/<分野>.md）\n\n` +
    Object.entries(byArea).map(([a, rs]) => `### ${K.AREAS[a] || (a.startsWith('type-') ? '型: ' + (K.TYPES[a.slice(5)] || a) : a)}\n` + rs.map(r => K.formatRule(r, true)).join('\n')).join('\n\n'));
  const open = K.openFeedback();
  if (open.length) parts.push(`## まだルールにしていない指摘（${open.length} 件）\n` + open.map(f => `- ${f.id}: ${f.text}`).join('\n') + '\n→ kobo_learn でルールにまとめる。');
  const ck = tryDoc('rules/checklist.md'); if (ck) parts.push('## 納品前セルフチェック\n\n' + ck);
  return parts.filter(Boolean).join('\n\n');
}

export async function startMcp() {
  const server = new McpServer({ name: 'reel-kobo', version: pkg.version }, {
    instructions: '大学メディアの縦型リール（9:16）を編集するときは、作業を始める前に kobo_guide を呼び、その型のルールと納品前チェックを読むこと。' +
      'ユーザーから直し・指摘・好みを言われたら、その場で kobo_feedback に記録すること（同じ指摘を二度受けないため）。' +
      'kobo_feedback が「既にあるルール」を返したら、そのルールを守れていなかったということなので、原因を報告すること。' +
      '区切りのよい所（納品の後など）で kobo_learn を呼び、たまった指摘をルールにする（ユーザーの承認を取ってから kobo_add_rule）。'
  });

  server.registerTool('kobo_guide', {
    title: '作業の前に読むガイド',
    description: 'リール編集を始める前に必ず呼ぶ。型（interview など）を渡すと、その型の構成・必須ルール・まだルールにしていない指摘・納品前チェックをまとめて返す。',
    inputSchema: { type: typeEnum.optional().describe('動画の型。分からなければ省略（全部の型に共通のものだけ返す）') }
  }, async ({ type }) => text(guideText(type)));

  server.registerTool('kobo_rules', {
    title: 'ルールを探す',
    description: '分野・型・キーワードでルールを引く。例: area=telop、query="出だし 遅い"。',
    inputSchema: {
      area: areaEnum.optional(), type: typeEnum.optional(), level: z.enum(['must', 'should']).optional(),
      query: z.string().optional().describe('探したい言葉（日本語可）'), limit: z.number().int().min(1).max(400).optional()
    }
  }, async (a) => {
    const rs = K.findRules(a);
    return text(rs.length ? `${rs.length} 個\n\n` + rs.map(K.formatRule).join('\n') : '見つかりませんでした。area を外すか、言葉を変えてください。');
  });

  server.registerTool('kobo_read', {
    title: '知識の文書を読む',
    description: 'knowledge/ の文書を読む。path を省くと一覧。rules/telop.md、styles/telop-quality.md、types/interview.md、references/README.md、feedback-history.md など。',
    inputSchema: { path: z.string().optional() }
  }, async ({ path: p }) => {
    if (!p) return text('文書の一覧:\n' + K.listDocs().map(d => '- ' + d).join('\n'));
    return text(K.readDoc(p));
  });

  server.registerTool('kobo_feedback', {
    title: '指摘を記録する',
    description: 'ユーザーからの直し・指摘・好みを、言われたらすぐ記録する。似ている既存のルールと、前にも同じことを言われたかを返す。',
    inputSchema: {
      text: z.string().describe('言われたこと（なるべくユーザーの言葉のまま）'),
      area: areaEnum.optional(), type: typeEnum.optional(),
      project: z.string().optional().describe('案件名（手元にだけ残る）'), version: z.string().optional().describe('版（v03 など）'),
      at: z.string().optional().describe('動画の中の位置（秒・フレーム・テロップの文字など）')
    }
  }, async (a) => {
    const { item, related, repeats } = K.addFeedback(a);
    const lines = [`記録しました: ${item.id}`];
    if (repeats.length) lines.push(`⚠ 前にも似た指摘があります: ${repeats.join(', ')}（繰り返し。ルールにするべき）`);
    if (related.length) lines.push('⚠ 既にあるルールに近い指摘です。守れていなかった可能性があります:\n' + related.map(x => K.formatRule(x.r)).join('\n'));
    else lines.push('近いルールはまだありません。kobo_learn で新しいルールにできます。');
    return text(lines.join('\n'));
  });

  server.registerTool('kobo_learn', {
    title: '指摘をルールに育てる',
    description: 'まだルールにしていない指摘を、近いルールと一緒に一覧にする。これを見てルール案を作り、ユーザーに見せて承認を取ってから kobo_add_rule で登録する。ルールにしない指摘は kobo_close_feedback で閉じる。',
    inputSchema: {}
  }, async () => {
    const open = K.openFeedback();
    if (!open.length) return text('まだルールにしていない指摘はありません。');
    const out = open.map(f => {
      const rel = K.relatedRules(f.text, 3);
      return `## ${f.id}（${f.time.slice(0, 10)}${f.version ? ' ' + f.version : ''}${f.at ? ' @' + f.at : ''}）\n${f.text}` +
        (f.repeats?.length ? `\n繰り返し: ${f.repeats.join(', ')}` : '') +
        (rel.length ? '\n近いルール:\n' + rel.map(x => K.formatRule(x.r)).join('\n') : '\n近いルール: なし');
    });
    return text(`${open.length} 件。\n各指摘について「新しいルール」「既にあるルールの書き換え（同じ id で kobo_add_rule）」「ルールにしない」のどれかを決める。` +
      'ルールは短い言い切り＋理由＋確かめ方（auto/visual/ear）、数値があれば params に入れる。案件名・人名は入れない。\n\n' + out.join('\n\n'));
  });

  server.registerTool('kobo_add_rule', {
    title: 'ルールを登録する',
    description: 'ユーザーが承認したルールを、このパソコンのルールに足す（同じ id なら書き換え）。次から kobo_guide / kobo_rules に出る。',
    inputSchema: {
      id: z.string().optional().describe('書き換えるときは既存の id。新しいときは省略'),
      area: areaEnum, types: z.array(typeEnum).optional(), level: z.enum(['must', 'should']).optional(),
      rule: z.string(), why: z.string().optional(), check: z.enum(['auto', 'visual', 'ear']).optional(),
      params: z.record(z.string(), z.any()).optional(), feedback_ids: z.array(z.string()).optional()
    }
  }, async ({ feedback_ids, ...r }) => {
    const saved = K.addRule(r, feedback_ids || []);
    return text('登録しました:\n' + K.formatRule({ ...saved, origin: 'local' }));
  });

  server.registerTool('kobo_close_feedback', {
    title: '指摘を閉じる',
    description: 'ルールにしない指摘（その案件だけのこと、ただの依頼など）を閉じる。',
    inputSchema: { ids: z.array(z.string()), note: z.string().optional() }
  }, async ({ ids, note }) => { K.closeFeedback(ids, note); return text(`${ids.length} 件を閉じました。`); });

  server.registerTool('kobo_share', {
    title: '自分のルールを共有用に書き出す',
    description: 'このパソコンで育てたルールを 1 つの JSON にまとめる（案件名・指摘の本文は含めない）。reel-kobo のリポジトリへの提案に添付すると、皆のアプリに入る。',
    inputSchema: {}
  }, async () => { const r = K.exportContribution(); return text(`${r.count} 個のルールを書き出しました: ${r.file}`); });

  for (const rel of K.listDocs()) {
    server.registerResource(rel, `kobo://knowledge/${rel}`, { title: rel, mimeType: 'text/markdown' }, async (uri) => ({ contents: [{ uri: uri.href, text: K.readDoc(rel) }] }));
  }

  server.registerPrompt('reel_start', {
    title: 'リールの編集を始める',
    description: '型を選んで、ルールを読んでから作業を始める。',
    argsSchema: { type: z.string().optional().describe(Object.keys(K.TYPES).join(' / ')) }
  }, ({ type }) => ({
    messages: [{ role: 'user', content: { type: 'text', text: `これから縦型リールを編集します。型: ${type || '未定'}。まず kobo_guide${type ? `(type=${type})` : ''} を呼んでルールを読み、素材と参考を確かめてから、構成をファイルに書いて進めてください。直しを受けたら kobo_feedback に記録してください。` } }]
  }));

  await server.connect(new StdioServerTransport());
}
