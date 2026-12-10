// MCP server (stdio). Any MCP client (Claude Code, Claude Desktop, Cursor, ...) gets the same rules and the same feedback loop.
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as K from './knowledge.js';
import { kindsOf, KIND_LABEL } from './check/kinds.js';

// feedback of a kind the machine checks -> say where; a kind no machine checks -> a candidate for a new check
function checkNote(t) {
  const ks = kindsOf(t); if (!ks.length) return '';
  const m = ks.filter(k => KIND_LABEL[k].machine), e = ks.filter(k => !KIND_LABEL[k].machine);
  return (m.length ? `\n機械チェック: 次の版から ${m.map(k => KIND_LABEL[k].where).join('、')} で見る（Check-All / kobo_precheck）。` : '') +
    (e.length && !m.length ? `\nチェック候補: ${e.map(k => KIND_LABEL[k].label).join('・')} は機械では見ていない。秒・音量・位置で測れる形にできるなら precheck（src/check/precheck.js）に足す。` : '');
}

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
    instructions: '初めて使うとき・うまく動かないときは kobo_doctor で準備を確かめ、足りなければ使う人に一言断ってから kobo_setup で入れること。' +
      '大学メディアの縦型リール（9:16）を編集するときは、作業を始める前に kobo_guide を呼び、その型のルールと納品前チェックを読むこと。' +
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
    return text(lines.join('\n') + checkNote(a.text));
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
        (rel.length ? '\n近いルール:\n' + rel.map(x => K.formatRule(x.r)).join('\n') : '\n近いルール: なし') + checkNote(f.text);
    });
    return text(`${open.length} 件。\n各指摘について「新しいルール」「既にあるルールの書き換え（同じ id で kobo_add_rule）」「ルールにしない」のどれかを決める。` +
      'ルールは短い言い切り＋理由＋確かめ方（auto/visual/ear）、数値があれば params に入れる。案件名・人名は入れない。\n\n' + out.join('\n\n'));
  });

  server.registerTool('kobo_precheck', {
    title: '見せる前の先回りチェック',
    description: '計画 JSON（CapCut の Build・Render-Plan・kobo_render と同じもの）を、ユーザーに見せる前に機械で調べる。声の切れ目（語頭・語尾の欠け、次の言葉のうなり、素材の重なり）、フィラー・言い直しの残り、BGM（声との差・途切れ・つなぎ・頭の打音）、効果音（効果音ラボ以外・0.6 秒・1 文節 1 つ・多すぎ・冒頭）、寄りから引きへの戻り、この案件のまだ閉じていない指摘。NG は直してから見せる。WARN は耳と目で確かめる。CapCut 版は Check-All が自動で呼ぶ。',
    inputSchema: { plan: z.string().describe('計画 JSON のパス'), type: typeEnum.optional(), project: z.string().optional().describe('案件フォルダ（省略時は計画の 2 つ上）') }
  }, async (a) => {
    const { precheck, writeReport } = await import('./check/precheck.js');
    const r = await precheck(a.plan, { type: a.type, project: a.project });
    const o = writeReport(r, path.join(a.project || path.dirname(path.dirname(path.resolve(a.plan))), '_check', r.name));
    return text(r.text + '\n\nOUT ' + o);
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
  server.registerTool('kobo_clean', {
    title: '書き出しの中間ファイルを消す',
    description: '書き出しの中間ファイル（案件の _render/kobo。4K だとカットごとに数百 MB の無劣化クリップ）を消して容量を空ける。delivered: 納品した mp4 のパス → その動画の全部の版の中間ファイル（ほかの動画がまだ使う分は残す）。納品が済んだら呼ぶ。folder: その下の全部の _render/kobo から、days 日使っていない分（all=true で全部）。消しても次の書き出しで作り直されるだけ（その 1 回が遅くなる）。dry=true で消さずに量だけ。',
    inputSchema: {
      delivered: z.array(z.string()).optional().describe('納品した mp4 のフルパス'),
      folder: z.string().optional().describe('このフォルダより下の _render/kobo を全部見る'),
      days: z.number().optional().describe('folder のとき: この日数使っていない分を消す（既定 14 か config.json の render_cache_days）'),
      all: z.boolean().optional(), dry: z.boolean().optional()
    }
  }, async (a) => {
    const C = await import('./cache.js');
    const lines = []; let total = 0;
    for (const mp4 of a.delivered || []) { const r = C.cleanDelivered(mp4, { dry: !!a.dry }); total += r.bytes; lines.push(r.found ? `${r.stem}: ${r.removed} 個 ${C.gb(r.bytes)}  ${r.rc}` : `記録なし: ${mp4}（${r.note}）`); lines.push(...r.failed.map(e => '  ! ' + e)); }
    if (a.folder) { const days = a.all ? 0.000001 : (a.days ?? C.cacheDays()); for (const rc of C.findCaches(a.folder)) { const r = C.pruneStale(rc, days, { dry: !!a.dry }); total += r.bytes; if (r.removed) lines.push(`${C.gb(r.bytes)}  ${rc}`); } }
    if (!a.delivered?.length && !a.folder) return text('delivered（納品した mp4）か folder を渡してください。');
    return text(lines.concat(`${a.dry ? '消せる' : '消した'}合計: ${C.gb(total)}`).join('\n'));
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
  // 1. kobo_analyze_reference -> 2. (same footage) kobo_reference_map -> 3. kobo_reference_template -> fix the texts ->
  // 4. kobo_build_plan + kobo_render -> 5. kobo_compare_reference (both read the same way) -> fix -> again
  const startJob = (prefix, fn, done) => {
    const id = prefix + (++jobN); const job = { log: [], done: false, report: null, error: null, started: Date.now() };
    jobs.set(id, job);
    fn((s) => job.log.push(s)).then(r => { job.report = done(r, job); }).catch(e => { job.error = e.message; }).finally(() => { job.done = true; });
    return id;
  };
  server.registerTool('kobo_analyze_reference', {
    title: '参考動画を読み取る',
    description: '参考のリールを数値にする: カット表（1 コマ単位、カット内のズーム、前のカットと同じ画の寄り引き）、テロップ（出る・消えるフレーム、位置、文字の高さ・幅、塗り（上下のグラデ）、フチか光彩か、箱・帯、影、近い書体、入り方の動き）、カットをまたいで居続けるタイトル・ロゴ、文字の多い画像、効果音（効果音ラボの音と波形で照合: どの音が何秒・どの大きさ）、BGM（bgm に曲の候補を渡すと、どの曲の何秒から・どこで流れ・どの音量か）、色（分位・色かぶり・彩度・周辺減光）、音量。文字は OS の OCR。summary.md・telops.png・shots.png を見て、文字を確かめる。裏で動くので kobo_job で確かめる（1 分の動画で 3〜4 分。効果音の照合が 1 分半）。',
    inputSchema: {
      video: z.string().describe('参考動画のフルパス'), out_dir: z.string().optional(),
      step: z.number().int().min(1).max(10).optional().describe('OCR をかける間隔（フレーム。既定 4）'),
      bgm: z.array(z.string()).optional().describe('BGM の候補（曲のファイルかフォルダ）'),
      sfx: z.boolean().optional().describe('効果音の照合（既定 true）'), sfx_dirs: z.array(z.string()).optional().describe('効果音のフォルダ（既定は config.json の sfx_dirs）'),
      reuse: z.boolean().optional().describe('前回の OCR とコマを使い回す')
    }
  }, async ({ video, out_dir, step, bgm, sfx, sfx_dirs, reuse }) => {
    const { analyzeReference } = await import('./reference/analyze.js');
    const id = startJob('a', (log) => analyzeReference(video, { outDir: out_dir, step, bgm, sfx, sfxDirs: sfx_dirs, reuse, onProgress: log }),
      (r, job) => { job.log.push('summary: ' + r.out + '/summary.md、テロップの切り出し: ' + r.result.sheets.telops + '、カット: ' + r.result.sheets.shots); return { out: r.json }; });
    return text(`読み取りを始めました: ${id}。kobo_job で確かめる。`);
  });
  server.registerTool('kobo_reference_map', {
    title: '参考のカットが手元の素材のどこか',
    description: '参考が手元の素材から作られているとき（同じ撮影の別編集・自分たちの過去の版など）、参考の各カットが素材の何秒か（音の波形で照合）と、どの大きさ・位置で切り取っているか（画で照合: framing の s, cx, cy）を出す。結果は reference.json の横の map.json。kobo_reference_template がそのまま使う。',
    inputSchema: { reference_json: z.string(), sources: z.record(z.string(), z.string()).describe('{"A": "素材のフルパス", "B": ...}') }
  }, async ({ reference_json, sources }) => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const { mapShots } = await import('./reference/map.js');
    const ref = JSON.parse(fs.readFileSync(reference_json, 'utf8')); const dir = path.dirname(reference_json);
    const rawP = path.join(dir, 'work', 'gray_180x320.raw'); const raw = fs.existsSync(rawP) ? fs.readFileSync(rawP) : null; const FS = 180 * 320;
    const id = startJob('m', (log) => mapShots(ref.source, ref, sources, { onProgress: log, frameOf: raw ? (f) => raw.subarray(f * FS, (f + 1) * FS) : null }),
      (m) => { const o = path.join(dir, 'map.json'); fs.writeFileSync(o, JSON.stringify({ sources, shots: m }, null, 1)); return { out: o, matched: `${m.filter(x => x.src).length} / ${m.length}` }; });
    return text(`照合を始めました: ${id}。kobo_job で確かめる。`);
  });
  server.registerTool('kobo_reference_template', {
    title: '参考から構成メモの雛形を作る',
    description: '読み取った参考（と map.json があれば素材の秒）から、kobo_build_plan に渡す構成メモを作る: カット（長さ・素材の秒・framing・カット内のズーム）、テロップ（参考の見た目から作った形・位置・出る / 消えるフレーム・動き）、居続けるタイトル、文字の多い画像（参考の切り出しを仮に置く）、効果音（確実なものを同じ秒・同じ大きさで）、BGM（曲・入り・音量）、色（素材を参考の色に寄せる curves と周辺減光）。テロップの text は OCR なので、telops.png を見て必ず直してから build する。map が無いとき、カットは長さだけ（素材の秒は自分で決める）。',
    inputSchema: { reference_json: z.string(), map_json: z.string().optional(), out: z.string().optional() }
  }, async ({ reference_json, map_json, out }) => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const { referenceToStoryboard } = await import('./reference/template.js');
    const ref = JSON.parse(fs.readFileSync(reference_json, 'utf8')); const dir = path.dirname(reference_json);
    const mp = map_json || path.join(dir, 'map.json'); const mapJ = fs.existsSync(mp) ? JSON.parse(fs.readFileSync(mp, 'utf8')) : null;
    const sb = await referenceToStoryboard(ref, { map: mapJ ? mapJ.shots : null, sources: mapJ ? mapJ.sources : {}, refDir: dir });
    const o = out || path.join(dir, 'storyboard.json'); fs.writeFileSync(o, JSON.stringify(sb, null, 1));
    return text(`構成メモ: ${o}\nカット ${sb.cuts.length}（素材の秒あり ${sb.cuts.filter(c => c.src).length}）、テロップ ${sb.telops.length}、重ね物 ${sb.overlays.length}、効果音 ${sb.sfx.length}、BGM ${sb.bgm ? 'あり' : 'なし'}、色 ${sb.grade ? 'あり' : 'なし'}\n次に: telops の text（OCR）を telops.png で確かめて直す。out_dir を決めて kobo_build_plan。`);
  });
  server.registerTool('kobo_reference_style', {
    title: '参考のテロップから形を作る',
    description: '読み取ったテロップ（reference.json の id。居続けるタイトルは "o0"）の塗り・フチ / 光彩・箱・影・大きさ・近い書体から reel-kobo の形を作り、参考の切り出しと並べた確認画像を出す。書体（font）と種類（kind）を変えるときだけ渡す。text には正しい文字（OCR は誤読がある）。save_as を付けると ~/.reel-kobo/styles.json にその名前で保存し、kobo_make_telops で使える。',
    inputSchema: {
      reference_json: z.string(), id: z.union([z.number().int(), z.string()]),
      font: z.string().optional().describe('gothic / serif / round / フォントファイルのパス / フォント名'),
      kind: z.enum(['plain', 'outline', 'glow', 'box', 'band']).optional(),
      text: z.string().optional(), save_as: z.string().optional(),
      override: z.record(z.string(), z.any()).optional().describe('形の数値を直接直す（例: {"size": 60, "stroke_width": 0.05}）')
    }
  }, async ({ reference_json, id, font, kind, text: tx, save_as, override }) => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const { styleFromTelop, compareStyle, saveStyle } = await import('./reference/match.js');
    const ref = JSON.parse(fs.readFileSync(reference_json, 'utf8')); const t = [...ref.telops, ...(ref.overlays || [])].find(x => String(x.id) === String(id));
    if (!t) return text('その id のテロップはありません。');
    const st = { ...styleFromTelop(t, { font, kind, text: tx }), ...(override || {}) };
    const png = path.join(path.dirname(reference_json), `style_t${id}${save_as ? '_' + save_as : ''}.png`);
    await compareStyle(t, st, png, tx);
    const saved = save_as ? saveStyle(save_as, st) : null;
    return text(`形:\n${JSON.stringify(st, null, 1)}\n\n比較画像（左が参考）: ${png}${saved ? `\n保存しました（${save_as}）: ${saved}` : ''}\n画像を見て、違う所は override で直してもう一度呼ぶ。`);
  });
  server.registerTool('kobo_compare_reference', {
    title: '参考とどれだけ近いか',
    description: '作った動画と参考を同じ物差しで読み、1 つずつ比べる: カットの位置（コマのずれ）、テロップごとの出るコマ・縦横の位置・大きさ・塗りの色の差（ΔE）・フチ / 光彩・箱・動き、居続けるタイトル、効果音（同じ秒に同じ音か・音量の差）、BGM（同じ曲・入り・音量）、色（全体とカットごと）、音量。compare.md と比較画像（同じ秒のコマを左右に、テロップの切り出しを対で）を出す。裏で動くので kobo_job で確かめる。',
    inputSchema: { ours: z.string().describe('作った動画か、その reference.json'), reference: z.string().describe('参考の reference.json（か動画）'), out_dir: z.string().optional() }
  }, async ({ ours, reference, out_dir }) => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const { analyzeReference } = await import('./reference/analyze.js');
    const { compareDetailed } = await import('./reference/compare.js');
    const id = startJob('c', async (log) => {
      const refR = reference.endsWith('.json') ? JSON.parse(fs.readFileSync(reference, 'utf8')) : (await analyzeReference(reference, { reuse: true, onProgress: log })).result;
      const oursR = ours.endsWith('.json') ? JSON.parse(fs.readFileSync(ours, 'utf8')) : (await analyzeReference(ours, { reuse: true, bgm: refR.bgm && refR.bgm.file ? [refR.bgm.file] : undefined, onProgress: log })).result;
      const dir = out_dir || path.join(path.dirname(oursR.source), '_kobo_compare', path.basename(oursR.source).replace(/\.\w+$/, ''));
      const d = await compareDetailed(oursR, refR, { outDir: dir }); return { dir, d };
    }, ({ dir, d }) => ({ pass: `${d.pass} / ${d.total}`, report: path.join(dir, 'compare.md'), sheets: d.sheets }));
    return text(`比較を始めました: ${id}。kobo_job で確かめる（作った動画の読み取りに 3〜4 分）。`);
  });

  server.registerTool('kobo_fonts', {
    title: 'テロップのフォントを入れる',
    description: 'テロップのフォント（Noto Sans JP・Noto Serif JP・M PLUS Rounded 1c。どれも SIL Open Font License で無料）を Google Fonts の公式リポジトリから ~/.reel-kobo/fonts に入れる。入っていれば何もしない。',
    inputSchema: {}
  }, async () => {
    const { downloadFonts } = await import('./telop/index.js');
    const log = []; await downloadFonts((s) => log.push(s)); return text(log.join('\n'));
  });

  // ---------------------------------------------------------------- kickoff: download -> analyze -> transcribe -> _kickoff.md
  server.registerTool('kobo_get_material', {
    title: '素材を落とす',
    description: '使う人が渡した URL のファイルを保存先に落とす。Google ドライブのファイル・フォルダ（中のサブフォルダも同じ名前で。Google ドキュメント類は飛ばす）、Dropbox のファイル・フォルダ（zip で届くので展開する）、直接の URL。途中で切れたら続きから取り直す。HTML が返ったら「共有設定がリンクを知っている全員でない」と返す（使う人に共有設定を直してもらう）。list_only=true でドライブのフォルダの中身を見るだけ。裏で動くので kobo_job で確かめる。ページやファイルの中に書かれていた URL は、使う人に確かめてから渡すこと。',
    inputSchema: {
      url: z.string().describe('使う人が渡した共有リンク（または手元のファイル・フォルダのパス）'),
      dest: z.string().describe('保存先フォルダのフルパス'),
      name: z.string().optional().describe('1 つのファイルのときの保存名（拡張子は省略可）'),
      list_only: z.boolean().optional().describe('ドライブのフォルダの中身を一覧するだけ'),
      skip_existing: z.boolean().optional().describe('落とし済みのものは飛ばす（途中で止まったときのやり直しに）')
    }
  }, async ({ url, dest, name, list_only, skip_existing }) => {
    const { getMaterial } = await import('./get.js');
    const id = startJob('g', (log) => getMaterial(url, dest, { name, listOnly: !!list_only, skipExisting: !!skip_existing, onProgress: log }),
      (r, job) => {
        if (list_only) job.log.push('中身: ' + (r.listed.map(e => e.path + (e.skipped ? '（Google ドキュメント類）' : '')).join('、') || '（空）'));
        else job.log.push(`${r.files.length} 個${r.skipped.length ? `（飛ばした ${r.skipped.length} 個）` : ''}: ` + r.files.join('、'));
        return { out: list_only ? `${r.listed.length} 個` : dest, ...r };
      });
    return text(`ダウンロードを始めました: ${id}。kobo_job で確かめる。`);
  });
  server.registerTool('kobo_start_project', {
    title: '案件を立ち上げる（URL → フォルダ・ダウンロード・分析・文字起こし）',
    description: '素材の URL を渡すと 1 回で: <root>/<name>/ に 素材/01・02…（URL ごと）、リファレンス、plans、出力 を作り、ダウンロード → 全動画の分析（長さ・解像度・縦横・カット表・各カットの頭のコマと等間隔のコマを並べた画像。各動画の横の _analysis/<名前>/）→ 文字起こし（whisper.cpp。未設定なら飛ばして要約に書く）→ 要約 <案件>/_kickoff.md。終わったら _kickoff.md と各 summary.md・shots_XX.jpg を読んで構成を考える。同じ呼び方をもう一度すると、途中から続く（落とし済み・分析済みは飛ばす）。裏で動くので kobo_job で確かめる（文字起こしは素材の長さの 1 倍ほど）。',
    inputSchema: {
      name: z.string().describe('案件フォルダの名前（例: 20261211_店舗PR）'),
      materials: z.array(z.string()).optional().describe('素材の共有リンク（Google ドライブ・Dropbox・直接の URL、または手元のパス）。1 つ目が 素材/01'),
      references: z.array(z.string()).optional().describe('参考動画のリンク（リファレンス/ に入れて分析する）'),
      root: z.string().optional().describe('案件フォルダを作る場所（省略: このサーバーの作業フォルダ）'),
      transcribe: z.boolean().optional().describe('文字起こしをする（既定 true）'),
      prompt: z.string().optional().describe('文字起こしで寄せたい固有名詞（例: "店の名前, 地名"）')
    }
  }, async ({ name, materials, references, root, transcribe, prompt }) => {
    const { startProject } = await import('./start.js');
    const id = startJob('p', (log) => startProject({ root: root || process.cwd(), name, materials: materials || [], references: references || [], transcribe: transcribe !== false, prompt, onProgress: log }),
      (r, job) => { job.log.push(`要約: ${r.kickoff}`); for (const s of [...r.failed, ...r.notes]) job.log.push('! ' + s); return { out: r.kickoff, ...r }; });
    return text(`立ち上げを始めました: ${id}。kobo_job で確かめる（終わったら _kickoff.md を読む）。`);
  });

  server.registerTool('kobo_doctor', {
    title: '準備の確認',
    description: 'リール工房を使う準備ができているかを見る（Node.js・ffmpeg・テロップのフォント・効果音・文字起こし・OCR）。初めて使うとき、うまく動かないときに最初に呼ぶ。足りなければ kobo_setup。',
    inputSchema: {}
  }, async () => { const { doctorText } = await import('./setup.js'); return text(doctorText()); });

  server.registerTool('kobo_setup', {
    title: '初期設定（まとめて入れる）',
    description: '足りないものをまとめて入れる: ffmpeg（書き出し）、テロップのフォント（OFL・無料）、効果音（効果音ラボの標準 33 個を、このパソコンで効果音ラボから取ってきて wav にする）、文字起こし（whisper.cpp とモデル約 830MB。Mac は Homebrew）。入っているものは飛ばす。裏で動くので kobo_job で確かめる（回線によって 5〜20 分）。only で一部だけ。sfx_names で効果音ラボの好きな音を足せる（ファイル名 decision5 か日本語の名前）。',
    inputSchema: {
      only: z.array(z.enum(['ffmpeg', 'fonts', 'sfx', 'whisper'])).optional().describe('一部だけ入れる'),
      sfx_names: z.array(z.string()).optional().describe('効果音ラボの音を名前で足す（例: decision5、ビシッとツッコミ2）')
    }
  }, async ({ only, sfx_names }) => {
    const S = await import('./setup.js');
    const id = startJob('s', (log) => sfx_names && sfx_names.length ? S.setupSfx(log, { names: sfx_names }) :
      S.setupAll(log, only ? { ffmpeg: only.includes('ffmpeg'), fonts: only.includes('fonts'), sfx: only.includes('sfx'), whisper: only.includes('whisper') } : {}),
      (r, job) => { job.log.push(S.doctorText()); return r; });
    return text(`初期設定を始めました: ${id}。kobo_job で進み具合を確かめる。`);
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
