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

  // ---------------------------------------------------------------- render (runs in the background; a 4K render takes minutes)
  const jobs = new Map(); let jobN = 0;
  server.registerTool('kobo_render', {
    title: '計画を動画に書き出す',
    description: '計画 JSON（カット・テロップ PNG・音。CapCut のタイムラインと同じ形）を、CapCut を使わずに mp4 にする。4K・H.264・30fps・-14 LUFS／-1 dBTP。裏で動くので、返ってきた job を kobo_job で確かめる。proxy=true は 540x960 のテロップなしの下絵（確認画面用）。',
    inputSchema: {
      plan: z.string().describe('計画 JSON のフルパス'), out: z.string().optional().describe('出力 mp4 のフルパス（省略: 案件の 出力/ か output/ に <計画名>_kobo.mp4）'),
      from: z.number().int().min(0).optional(), to: z.number().int().optional(), proxy: z.boolean().optional(),
      encoder: z.enum(['x264', 'qsv', 'videotoolbox']).optional().describe('x264（既定・高画質）/ qsv（Intel の速い方式）/ videotoolbox（Mac の速い方式）')
    }
  }, async (a) => {
    const { renderPlan } = await import('./render.js');
    const id = 'r' + (++jobN); const job = { log: [], done: false, report: null, error: null, started: Date.now() };
    jobs.set(id, job);
    renderPlan(a.plan, { ...a, onProgress: (s) => job.log.push(s) })
      .then(r => { job.report = r; }).catch(e => { job.error = e.message; }).finally(() => { job.done = true; });
    return text(`書き出しを始めました: ${id}。kobo_job で進み具合を確かめる（4K で 1 分の動画なら 3〜6 分）。`);
  });
  server.registerTool('kobo_job', {
    title: '書き出しの進み具合',
    description: 'kobo_render の job の進み具合と結果（フレーム数・音量・警告）。',
    inputSchema: { id: z.string() }
  }, async ({ id }) => {
    const j = jobs.get(id); if (!j) return text('その job はありません（サーバーが再起動すると消えます）。');
    const s = Math.round((Date.now() - j.started) / 1000);
    if (!j.done) return text(`実行中（${s} 秒）\n` + j.log.slice(-6).join('\n'));
    if (j.error) return text(`失敗しました: ${j.error}\n` + j.log.join('\n'));
    return text(`できました（${s} 秒）: ${j.report.out}\n` + j.log.join('\n') + '\n\n納品前チェック（rules/checklist.md）を通してから報告すること。');
  });

  // ---------------------------------------------------------------- telops
  server.registerTool('kobo_telop_styles', {
    title: 'テロップの形の一覧',
    description: 'テロップの形（キー）と用途。どの内容にどれを使うかは kobo_read styles/telop-quality.md の「使い分けの表」。自分の形は ~/.reel-kobo/styles.json に足せる。',
    inputSchema: {}
  }, async () => {
    const { loadStyles } = await import('./telop/index.js');
    const st = loadStyles();
    return text(Object.entries(st).map(([k, s]) => `- ${k} (${s.kind}, ${s.font}, ${s.size}px): ${s.note || ''}`).join('\n'));
  });
  server.registerTool('kobo_make_telops', {
    title: 'テロップを作る',
    description: 'テロップの PNG（4K 用）と動きのコマを作り、計画 JSON の images にそのまま入れられる形で返す。文言の規定（句読点・16 字・2 行・全角英数・最上級・0.7 秒・8 字/秒）も確かめて警告を返す。出だし f0 は声の頭の 5 フレーム前（カットの頭なら同時）。',
    inputSchema: {
      out_dir: z.string().describe('PNG を置くフォルダ（素材と同じ案件フォルダの中に）'),
      items: z.array(z.object({
        text: z.string().describe('改行は \\n。強調したい語は {波かっこ}（a / q などの plain の形で emph があるとき）'),
        style: z.string().describe('形のキー（kobo_telop_styles）'),
        f0: z.number().int(), f1: z.number().int(),
        x: z.number().optional(), y: z.number().optional().describe('中心の高さ（0〜1）。字幕は胸の高さ 0.55 前後、顔にかけない'),
        anim: z.string().optional().describe('動き（pop / stamp / choko / slam / glitch / slow / wipe / type / fade / shine、+ でつなぐ）。普通の字幕には付けない'),
        layer: z.string().optional()
      })),
      fps: z.number().optional()
    }
  }, async ({ out_dir, items, fps }) => {
    const { makeTelop, lintTelop } = await import('./telop/index.js');
    const images = [], warns = [];
    for (const it of items) {
      const r = await makeTelop({ ...it, outDir: out_dir });
      images.push(...r.images);
      for (const w of lintTelop(it.text, { f0: it.f0, f1: it.f1, fps: fps || 30 })) warns.push(`「${it.text.replace(/\n/g, ' ')}」: ${w}`);
      if (r.wide) warns.push(`「${it.text.replace(/\n/g, ' ')}」: 画面幅の 96% を超える`);
    }
    return text((warns.length ? '注意:\n' + warns.map(w => '- ' + w).join('\n') + '\n\n' : '') + '計画の images に足すもの:\n' + JSON.stringify(images, null, 1));
  });
  // ---------------------------------------------------------------- editor
  let editor = null;
  server.registerTool('kobo_editor', {
    title: '確認画面を開く',
    description: '計画の確認画面（ブラウザ）を立ち上げて URL を返す。プレビューの上でテロップをドラッグして位置を、タイムラインで出だし・終わりを直せる。保存は新しい版の名前で（上書きしない）、4K の書き出しも画面から。root は案件フォルダ（edit_plans/ がある所）か、その上のフォルダ。',
    inputSchema: { root: z.string().describe('案件フォルダか、案件フォルダを並べた親フォルダ'), plan: z.string().optional().describe('開く計画のフルパス'), port: z.number().int().optional() }
  }, async ({ root, plan, port }) => {
    const { startEditor } = await import('./editor/server.js');
    if (!editor) editor = await startEditor({ root, port: port ?? 0 });
    const url = editor.url + (plan ? '?plan=' + encodeURIComponent(plan) : '');
    return text(`確認画面: ${url}\n（このサーバーが動いている間だけ開ける。ユーザーにこの URL を伝えるか、ブラウザで開く）`);
  });

  // ---------------------------------------------------------------- storyboard -> plan
  server.registerTool('kobo_build_plan', {
    title: '構成メモから計画を作る',
    description: '構成メモ（storyboard JSON。書き方は kobo_read storyboard.md）から計画 JSON を作る。切る位置（声の前後の余白・語の途中で切らない・次の語の頭を残さない）、0.2 秒以上の間、テロップの出だし（声の頭の 5 フレーム前、カットの頭なら同時）と終わり（次のテロップまで）、テロップの PNG と動き、効果音（0.6 秒あける）、声 -16 LUFS、BGM の音量は道具が規定どおりに決める。続けて声とテロップを突き合わせ、言い切る前に切ったカット・テロップと声のずれ・テロップの無い発言を出す。裏で動くので kobo_job で確かめる。',
    inputSchema: { storyboard: z.string().describe('構成メモの JSON ファイルのフルパス'), plan_out: z.string().optional().describe('計画の出力先（省略: 構成メモの横に _plan.json）'), render: z.boolean().optional().describe('続けて書き出す') }
  }, async ({ storyboard, plan_out, render }) => {
    const fs = await import('node:fs');
    const sb = JSON.parse(fs.readFileSync(storyboard, 'utf8').replace(/^﻿/, ''));
    const planOut = plan_out || storyboard.replace(/\.json$/i, '') + '_plan.json';
    const id = 'b' + (++jobN); const job = { log: [], done: false, report: null, error: null, started: Date.now() };
    jobs.set(id, job);
    (async () => {
      const { buildPlan } = await import('./build/build.js'); const { voiceCheck } = await import('./build/check.js');
      const b = await buildPlan(sb, { planOut, onProgress: (s) => job.log.push(s) });
      const vc = voiceCheck(b, sb);
      fs.writeFileSync(planOut.replace(/\.json$/i, '') + '_voicecheck.json', JSON.stringify(vc, null, 1));
      job.log.push(`計画: ${planOut}（${b.report.seconds} 秒、テロップ ${b.report.telops.length}、効果音 ${b.report.sfx.length}）`);
      for (const c of b.report.cuts) job.log.push('  ' + c);
      for (const t of b.report.telops) job.log.push(`  telop ${(t.f0 / (sb.fps || 30)).toFixed(2)}-${(t.f1 / (sb.fps || 30)).toFixed(2)} s ${t.style} ${t.how}: ${t.text.replace(/\n/g, ' ')}`);
      for (const w of b.report.warnings) job.log.push('  ! ' + w);
      for (const v of vc) job.log.push(`  ? ${v.at} ${v.msg}${v.text ? '「' + v.text.replace(/\n/g, ' ') + '」' : ''}${v.heard ? ' 聞こえる「' + v.heard + '」' : ''}`);
      if (render) { const { renderPlan } = await import('./render.js'); const r = await renderPlan(planOut, { onProgress: (s) => job.log.push(s) }); job.report = r; }
      else job.report = { out: planOut };
    })().catch(e => { job.error = e.message; }).finally(() => { job.done = true; });
    return text(`計画づくりを始めました: ${id}。kobo_job で確かめる（文字起こしが無い素材は、その長さの 0.9 倍ほどかかる）。`);
  });

  // ---------------------------------------------------------------- reference reproduction
  server.registerTool('kobo_analyze_reference', {
    title: '参考動画を読み取る',
    description: '参考のリールを数値にする: カット（フレーム）、テロップ（出る・消えるフレーム、位置、文字の高さ、塗りと縁の色、入り方の動き、出だしの音）、音量と音の立ち上がり。文字は OS の OCR（Windows / macOS）で読む。結果の reference.json・summary.md・telops.png（原寸の切り出し）・shots.png を見て、書体と役割を判断する。裏で動くので kobo_job で確かめる（1 分の動画で 2〜3 分）。',
    inputSchema: { video: z.string().describe('参考動画のフルパス'), out_dir: z.string().optional(), step: z.number().int().min(1).max(10).optional().describe('OCR をかける間隔（フレーム。既定 4）') }
  }, async ({ video, out_dir, step }) => {
    const { analyzeReference } = await import('./reference/analyze.js');
    const id = 'a' + (++jobN); const job = { log: [], done: false, report: null, error: null, started: Date.now() };
    jobs.set(id, job);
    analyzeReference(video, { outDir: out_dir, step, onProgress: (s) => job.log.push(s) })
      .then(r => { job.report = { out: r.json }; job.log.push('summary: ' + r.out + '/summary.md、テロップの切り出し: ' + r.result.sheets.telops + '、カット: ' + r.result.sheets.shots); })
      .catch(e => { job.error = e.message; }).finally(() => { job.done = true; });
    return text(`読み取りを始めました: ${id}。kobo_job で確かめる。`);
  });
  server.registerTool('kobo_reference_style', {
    title: '参考のテロップから形を作る',
    description: '読み取ったテロップ（reference.json の id）の色・縁・大きさから reel-kobo の形を作り、参考の切り出しと並べた確認画像を出す。書体（font）と種類（kind）は telops.png を見て決めて渡す。text には正しい文字（OCR は誤読がある）。save_as を付けると ~/.reel-kobo/styles.json にその名前で保存し、kobo_make_telops で使える。',
    inputSchema: {
      reference_json: z.string(), id: z.number().int(),
      font: z.string().optional().describe('gothic / serif / round / フォントファイルのパス / フォント名'),
      kind: z.enum(['plain', 'outline', 'box', 'band']).optional(),
      text: z.string().optional(), save_as: z.string().optional(),
      override: z.record(z.string(), z.any()).optional().describe('形の数値を直接直す（例: {"size": 60, "stroke_width": 0.05}）')
    }
  }, async ({ reference_json, id, font, kind, text: tx, save_as, override }) => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const { styleFromTelop, compareStyle, saveStyle } = await import('./reference/match.js');
    const ref = JSON.parse(fs.readFileSync(reference_json, 'utf8')); const t = ref.telops.find(x => x.id === id);
    if (!t) return text('その id のテロップはありません。');
    const st = { ...styleFromTelop(t, { font: font || 'gothic', kind, text: tx }), ...(override || {}) };
    const png = path.join(path.dirname(reference_json), `style_t${id}${save_as ? '_' + save_as : ''}.png`);
    await compareStyle(t, st, png, tx);
    const saved = save_as ? saveStyle(save_as, st) : null;
    return text(`形:\n${JSON.stringify(st, null, 1)}\n\n比較画像（左が参考）: ${png}${saved ? `\n保存しました（${save_as}）: ${saved}` : ''}\n画像を見て、違う所は override で直してもう一度呼ぶ。`);
  });
  server.registerTool('kobo_compare_reference', {
    title: '参考とどれだけ近いか',
    description: '作った動画（または読み取り済みの reference.json）と参考を同じ物差しで比べる: カットのテンポ、テロップの数・縦の位置・文字の高さ・表示時間・動きと音の割合、音量、塗りの色。違う項目を直して、書き出し直して、また比べる。',
    inputSchema: { ours: z.string().describe('作った動画か、その reference.json'), reference: z.string().describe('参考の reference.json（か動画）') }
  }, async ({ ours, reference }) => {
    const fs = await import('node:fs');
    const { analyzeReference } = await import('./reference/analyze.js');
    const { compareToReference } = await import('./reference/match.js');
    const read = async (p) => p.endsWith('.json') ? JSON.parse(fs.readFileSync(p, 'utf8')) : (await analyzeReference(p, { reuse: true })).result;
    const r = compareToReference(await read(ours), await read(reference));
    return text(`参考との一致: ${r.pass} / ${r.total}\n\n${r.markdown}`);
  });

  server.registerTool('kobo_fonts', {
    title: 'テロップのフォントを入れる',
    description: 'テロップのフォント（Noto Sans JP・Noto Serif JP・M PLUS Rounded 1c。どれも SIL Open Font License で無料）を Google Fonts の公式リポジトリから ~/.reel-kobo/fonts に入れる。入っていれば何もしない。',
    inputSchema: {}
  }, async () => {
    const { downloadFonts } = await import('./telop/index.js');
    const log = []; await downloadFonts((s) => log.push(s)); return text(log.join('\n'));
  });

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
