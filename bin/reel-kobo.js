#!/usr/bin/env node
// reel-kobo CLI.  reel-kobo setup | doctor | mcp | guide [type] | rules [query] | feedback "text" | learn | where | sfx [name]
import * as K from '../src/knowledge.js';

const [cmd, ...args] = process.argv.slice(2);
const out = (s) => process.stdout.write(s + '\n');
function flags(a) {
  const o = { _: [] };
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('--')) { o._.push(a[i]); continue; }
    const k = a[i].slice(2); const v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
    o[k] = /^-?\d+(\.\d+)?$/.test(v) ? +v : v;
  }
  return o;
}
switch (cmd) {
  case 'render': {
    const f = flags(args);
    if (!f._[0]) { out('使い方: reel-kobo render <計画.json> [--out 出力.mp4] [--from 0 --to 90] [--proxy] [--width 1080 --height 1920] [--encoder x264|qsv|videotoolbox] [--preset medium] [--crf 14] [--keep-cache]（書き出しの後、古い版だけが使っていた中間ファイルを消す。--keep-cache で残す）'); break; }
    const { renderPlan } = await import('../src/render.js');
    const r = await renderPlan(f._[0], { out: f.out, from: f.from, to: f.to, proxy: !!f.proxy, encoder: f.encoder, preset: f.preset, crf: f.crf, mbps: f.mbps, root: f.root, width: f.width, height: f.height, keepCache: !!f['keep-cache'], onProgress: out });
    out('OUT ' + r.out); process.exitCode = r.warnings.some(w => w.startsWith('フレーム数')) ? 1 : 0;
    break;
  }
  case 'mcp': { const { startMcp } = await import('../src/mcp.js'); await startMcp(); break; }
  case 'telop': {
    const f = flags(args);
    if (!f.text || !f.style) { out('使い方: reel-kobo telop --style a --text "文字\\n2行目" [--out a.png] [--anim slam+shine]'); break; }
    const { renderTelops, renderAnim, lintTelop } = await import('../src/telop/index.js');
    const o = f.out || `${f.style}.png`;
    const [r] = await renderTelops({ scale: 2, items: [{ out: o, style: f.style, text: String(f.text).replace(/\\n/g, '\n') }] }, { force: true });
    out(`${r.out}  ${r.w}x${r.h}  width_frac ${(r.w / 2160).toFixed(4)}`);
    for (const w of lintTelop(String(f.text).replace(/\\n/g, '\n'))) out('  ! ' + w);
    if (f.anim) { const a = await renderAnim(o, f.anim, 6, { force: true }); out(`${f.anim}: ${a.frames.length} 区切り（最後に本体）`); }
    break;
  }
  case 'telops': {
    const fs = await import('node:fs');
    const { renderTelops } = await import('../src/telop/index.js');
    const spec = JSON.parse(fs.readFileSync(args[0], 'utf8').replace(/^﻿/, ''));
    out(JSON.stringify(await renderTelops(spec, { force: args.includes('--force') })));
    break;
  }
  case 'reference': {
    const f = flags(args);
    if (!f._[0]) { out('使い方: reel-kobo reference <参考動画> [--out フォルダ] [--step 4] [--bgm 曲のファイルかフォルダ] [--no-sfx] [--sfx-dir 効果音のフォルダ] [--reuse]'); break; }
    const { analyzeReference } = await import('../src/reference/analyze.js');
    const r = await analyzeReference(f._[0], { outDir: f.out, step: f.step, reuse: !!f.reuse, sfx: !f['no-sfx'], sfxDirs: f['sfx-dir'] ? [String(f['sfx-dir'])] : undefined, bgm: f.bgm ? String(f.bgm).split(';') : undefined, onProgress: out });
    out('OUT ' + r.json);
    break;
  }
  case 'map': {
    // reel-kobo map <reference.json> --source A=素材.mov [--source B=...]  -> map.json next to reference.json
    const f = flags(args); const fs = await import('node:fs'); const path = await import('node:path');
    const srcs = [].concat(args.flatMap((a, i) => a === '--source' ? [args[i + 1]] : [])).filter(Boolean);
    if (!f._[0] || !srcs.length) { out('使い方: reel-kobo map <reference.json> --source A=素材のパス [--source B=...]（参考が手元の素材から作られたとき、各カットが素材の何秒・どの大きさか）'); break; }
    const ref = JSON.parse(fs.readFileSync(f._[0], 'utf8')); const dir = path.dirname(f._[0]);
    const rawP = path.join(dir, 'work', 'gray_180x320.raw'); const raw = fs.existsSync(rawP) ? fs.readFileSync(rawP) : null; const FS = 180 * 320;
    const sources = Object.fromEntries(srcs.map(s => { const k = s.indexOf('='); return [s.slice(0, k), path.resolve(s.slice(k + 1))]; }));
    const { mapShots } = await import('../src/reference/map.js');
    const m = await mapShots(ref.source, ref, sources, { onProgress: out, frameOf: raw ? (fr) => raw.subarray(fr * FS, (fr + 1) * FS) : null });
    const o = path.join(dir, 'map.json'); fs.writeFileSync(o, JSON.stringify({ sources, shots: m }, null, 1));
    out(`OUT ${o}  ${m.filter(x => x.src).length} / ${m.length} カットが素材と一致`);
    break;
  }
  case 'template': {
    // reel-kobo template <reference.json> [--map map.json] [--out 構成.json]
    const f = flags(args); const fs = await import('node:fs'); const path = await import('node:path');
    if (!f._[0]) { out('使い方: reel-kobo template <reference.json> [--map map.json] [--out 構成.json]'); break; }
    const ref = JSON.parse(fs.readFileSync(f._[0], 'utf8')); const dir = path.dirname(f._[0]);
    const mp = f.map ? String(f.map) : path.join(dir, 'map.json'); const mapJ = fs.existsSync(mp) ? JSON.parse(fs.readFileSync(mp, 'utf8')) : null;
    const { referenceToStoryboard } = await import('../src/reference/template.js');
    const sb = await referenceToStoryboard(ref, { map: mapJ ? mapJ.shots : null, sources: mapJ ? mapJ.sources : {}, refDir: dir, onProgress: out });
    const o = f.out ? String(f.out) : path.join(dir, 'storyboard.json'); fs.writeFileSync(o, JSON.stringify(sb, null, 1));
    out(`OUT ${o}  カット ${sb.cuts.length}（素材の秒あり ${sb.cuts.filter(c => c.src).length}）、テロップ ${sb.telops.length}、重ね物 ${sb.overlays.length}、効果音 ${sb.sfx.length}、BGM ${sb.bgm ? 'あり' : 'なし'}、色 ${sb.grade ? 'あり' : 'なし'}`);
    break;
  }
  case 'compare': {
    // reel-kobo compare <ours: video or reference.json> <reference: video or reference.json> [--out folder]
    const f = flags(args); const fs = await import('node:fs'); const path = await import('node:path');
    if (f._.length < 2) { out('使い方: reel-kobo compare <作った動画か reference.json> <参考の動画か reference.json> [--out 比較のフォルダ]'); break; }
    const { analyzeReference } = await import('../src/reference/analyze.js');
    const { compareToReference } = await import('../src/reference/match.js');
    const { compareDetailed } = await import('../src/reference/compare.js');
    const refR = f._[1].endsWith('.json') ? JSON.parse(fs.readFileSync(f._[1], 'utf8')) : (await analyzeReference(f._[1], { reuse: true, onProgress: out })).result;
    // ours is read the same way, with the reference's song as the BGM candidate
    const oursR = f._[0].endsWith('.json') ? JSON.parse(fs.readFileSync(f._[0], 'utf8')) : (await analyzeReference(f._[0], { reuse: true, bgm: refR.bgm && refR.bgm.file ? [refR.bgm.file] : undefined, onProgress: out })).result;
    const r = compareToReference(oursR, refR);
    out(`全体の傾向: ${r.pass} / ${r.total}\n\n${r.markdown}\n`);
    const dir = f.out ? String(f.out) : path.join(path.dirname(oursR.source), '_kobo_compare', path.basename(oursR.source).replace(/\.\w+$/, ''));
    const d = await compareDetailed(oursR, refR, { outDir: dir });
    out(fs.readFileSync(path.join(dir, 'compare.md'), 'utf8'));
    out(`\nOUT ${path.join(dir, 'compare.md')}  比較画像: ${d.sheets.frames}  ${d.sheets.telops}`);
    break;
  }
  case 'refstyle': {
    // reel-kobo refstyle <reference.json> <telop id> [--font gothic|serif|round] [--kind plain|outline|box] [--text ...] [--save key]
    const f = flags(args); const fs = await import('node:fs'); const path = await import('node:path');
    const ref = JSON.parse(fs.readFileSync(f._[0], 'utf8')); const t = ref.telops.find(x => x.id === +f._[1]);
    if (!t) { out('そのテロップがありません'); break; }
    const { styleFromTelop, compareStyle, saveStyle } = await import('../src/reference/match.js');
    const st = styleFromTelop(t, { font: f.font || 'gothic', kind: f.kind, text: f.text ? String(f.text).replace(/\\n/g, '\n') : undefined });
    const png = path.join(path.dirname(f._[0]), `style_t${t.id}.png`);
    await compareStyle(t, st, png, f.text ? String(f.text).replace(/\\n/g, '\n') : undefined);
    out(JSON.stringify(st)); out('比較: ' + png);
    if (f.save) out('保存: ' + saveStyle(String(f.save), st));
    break;
  }
  case 'build': {
    // reel-kobo build <storyboard.json> [--out plan.json] [--render]
    const f = flags(args); const fs = await import('node:fs');
    const sbPath = f._[0]; if (!sbPath) { out('使い方: reel-kobo build <構成.json> [--out 計画.json] [--render]'); break; }
    const sb = JSON.parse(fs.readFileSync(sbPath, 'utf8').replace(/^﻿/, ''));
    const planOut = f.out || sbPath.replace(/\.json$/i, '') + '_plan.json';
    const { buildPlan } = await import('../src/build/build.js'); const { voiceCheck } = await import('../src/build/check.js');
    const b = await buildPlan(sb, { planOut, onProgress: out });
    const vc = voiceCheck(b, sb);
    out(`plan: ${planOut}  ${b.report.frames} frames (${b.report.seconds} s), ${b.report.telops.length} telops, ${b.report.sfx.length} sfx`);
    for (const w of b.report.warnings) out('  ! ' + w);
    for (const v of vc) out(`  ? ${v.at} ${v.msg}${v.text ? '「' + v.text.replace(/\n/g, ' ') + '」' : ''}${v.heard ? ' 聞こえる:「' + v.heard + '」' : ''}`);
    fs.writeFileSync(planOut.replace(/\.json$/i, '') + '_voicecheck.json', JSON.stringify(vc, null, 1));
    if (f.render) { const { renderPlan } = await import('../src/render.js'); const r = await renderPlan(planOut, { onProgress: out }); out('OUT ' + r.out); }
    break;
  }
  case 'editor': {
    // reel-kobo editor [--root folder] [--port 8765] [--allow other-folder]
    const f = flags(args);
    const { startEditor } = await import('../src/editor/server.js');
    const r = await startEditor({ root: f.root || process.cwd(), port: f.port ?? 8765, allow: f.allow ? [String(f.allow)] : [] });
    out(`editor: ${r.url}   (root ${f.root || process.cwd()})  Ctrl+C で止める`);
    break;
  }
  case 'precheck': {
    // reel-kobo precheck <計画.json> [--type interview] [--project 案件フォルダ] [--out フォルダ]
    const f = flags(args); const path = await import('node:path');
    if (!f._[0]) { out('使い方: reel-kobo precheck <計画.json> [--type interview] [--project 案件フォルダ] [--out 出力フォルダ]（声の切れ目・フィラー・BGM・効果音・寄り引き・前回の指摘を、見せる前に機械で探す）'); break; }
    const { precheck, writeReport } = await import('../src/check/precheck.js');
    const t0 = Date.now();
    const r = await precheck(f._[0], { type: f.type, project: f.project, onProgress: f.quiet ? null : (s) => process.stderr.write(s + '\n') });
    const proj = f.project ? String(f.project) : path.dirname(path.dirname(path.resolve(f._[0])));
    const o = writeReport(r, f.out ? String(f.out) : path.join(proj, '_check', r.name));
    out(r.text); out(`\nOUT ${o}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    process.exitCode = r.counts.NG ? 2 : 0;
    break;
  }
  case 'styles': { const { loadStyles } = await import('../src/telop/index.js'); for (const [k, s] of Object.entries(loadStyles())) out(`${k.padEnd(8)} ${s.kind.padEnd(8)} ${s.note || ''}`); break; }
  case 'fonts': { const { downloadFonts } = await import('../src/telop/index.js'); await downloadFonts(out); break; }
  case 'guide': { const { guideText } = await import('../src/mcp.js'); out(guideText(args[0])); break; }
  case 'rules': { const rs = K.findRules({ query: args.join(' ') || undefined }); out(rs.map(K.formatRule).join('\n') || '(none)'); break; }
  case 'feedback': { const r = K.addFeedback({ text: args.join(' ') }); out(`${r.item.id}  related: ${r.item.related.join(', ') || '-'}  repeats: ${r.repeats.join(', ') || '-'}`); break; }
  case 'learn': {
    const { kindsOf, KIND_LABEL } = await import('../src/check/kinds.js');
    for (const f of K.openFeedback()) {
      const ks = kindsOf(f.text), m = ks.filter(k => KIND_LABEL[k].machine);
      out(`${f.id}  ${f.text}\n    ${m.length ? '機械チェックあり: ' + m.map(k => KIND_LABEL[k].where).join('、') : 'チェック候補（機械では見ていない）: ' + (ks.map(k => KIND_LABEL[k].label).join('・') || '分類なし')}`);
    }
    break;
  }
  case 'get': {
    // reel-kobo get <URL> <保存先フォルダ> [--name 名前] [--list] [--skip-existing]
    const f = flags(args);
    if (!f._[0] || !f._[1] || f.help) { out('使い方: reel-kobo get <URL> <保存先フォルダ> [--name 保存名] [--list] [--skip-existing]\n  Google ドライブ（ファイル・フォルダ）、Dropbox（ファイル・フォルダは zip を展開）、直接の URL を落とす。\n  --list はドライブのフォルダの中身を見るだけ。--skip-existing は落とし済みを飛ばす（途中で止まったときのやり直しに）。'); break; }
    const { getMaterial } = await import('../src/get.js');
    const r = await getMaterial(String(f._[0]), String(f._[1]), { name: f.name ? String(f.name) : undefined, listOnly: !!f.list, skipExisting: !!f['skip-existing'], onProgress: out });
    if (f.list) for (const e of r.listed) out(`  ${e.path}${e.skipped ? '（Google ドキュメント類は落とせない）' : ''}`);
    else out(`OUT ${r.files.length} 個${r.skipped.length ? `（飛ばした ${r.skipped.length} 個）` : ''}`);
    break;
  }
  case 'start': {
    // reel-kobo start <案件名> --material <URL> [--material <URL2>] [--reference <URL>] [--root 作業フォルダ] [--no-whisper] [--prompt "固有名詞"]
    const f = flags(args);
    const many = (k) => args.flatMap((a, i) => a === k && args[i + 1] && !args[i + 1].startsWith('--') ? [args[i + 1]] : []);
    if (!f._[0] || f.help) { out('使い方: reel-kobo start <案件名> --material <素材の URL> [--material <2 本目>] [--reference <参考の URL>] [--root 作業フォルダ] [--no-whisper] [--prompt "固有名詞, 地名"]\n  <作業フォルダ>/<案件名>/ に 素材/01・02…、リファレンス、plans、出力 を作り、ダウンロード → 全動画の分析（長さ・解像度・カット表・コマの一覧）→ 文字起こし → _kickoff.md まで 1 回で。\n  同じコマンドをもう一度打つと、途中から続きをやる（落とし済み・分析済みは飛ばす）。URL の代わりに手元のファイルやフォルダのパスも渡せる。'); break; }
    const { startProject } = await import('../src/start.js');
    const r = await startProject({ root: f.root ? String(f.root) : process.cwd(), name: String(f._[0]), materials: many('--material'), references: many('--reference'), transcribe: !f['no-whisper'], prompt: f.prompt ? String(f.prompt) : undefined, onProgress: out });
    out(`\nOUT ${r.kickoff}（${r.seconds} 秒）`); for (const s of [...r.failed, ...r.notes]) out('  ! ' + s);
    process.exitCode = r.failed.length ? 1 : 0;
    break;
  }
  case 'init': {
    const f = flags(args);
    if (!f._[0]) { out('使い方: reel-kobo init <作業フォルダ> [--setup]（.claude のスキル・設定、CLAUDE.md、.mcp.json の入った作業フォルダを作る。--setup でフォント・効果音・文字起こしも入れる）'); break; }
    const { initWorkspace } = await import('../src/init.js');
    const r = initWorkspace(f._[0], { force: !!f.force }); for (const l of r.log) out(l);
    if (f.setup) { const S = await import('../src/setup.js'); const x = await S.setupAll(out); out('\n' + S.doctorText(x.doctor)); }
    out(`\nできました: ${r.dir}\nこのフォルダを Claude Code で開き、「使い方を教えて」と送ってください。`); break;
  }
  case 'doctor': { const { doctorText } = await import('../src/setup.js'); out(doctorText()); break; }
  case 'setup': {
    const f = flags(args); const S = await import('../src/setup.js');
    const only = f.only ? String(f.only).split(',') : null;
    const r = await S.setupAll(out, only ? { ffmpeg: only.includes('ffmpeg'), fonts: only.includes('fonts'), sfx: only.includes('sfx'), whisper: only.includes('whisper') } : {});
    out('\n' + S.doctorText(r.doctor)); process.exitCode = r.failed.length ? 1 : 0; break;
  }
  case 'sfx': {
    const S = await import('../src/setup.js');
    if (!args.length) { out('使い方: reel-kobo sfx <効果音ラボの名前…>（例: decision5 「ビシッとツッコミ2」）。標準の 33 個は reel-kobo setup で入る。'); for (const s of S.standardSfx()) out(`  ${s.name.padEnd(18)} ${s.label}（${s.use}）`); break; }
    await S.setupSfx(out, { names: args }); break;
  }
  case 'where': out(`knowledge: ${K.BASE_DIR}\nyour rules and feedback: ${K.homeDir()}`); break;
  case 'clean': {
    // reel-kobo clean --delivered <mp4> [<mp4> ...] [--dry]   the cache of delivered videos
    // reel-kobo clean <フォルダ> [--days 14] [--all] [--dry]      every _render/kobo below the folder: unused for N days (--all: everything)
    const f = flags(args);
    const C = await import('../src/cache.js');
    const dry = !!f.dry; let total = 0;
    if (f.delivered) {
      for (const mp4 of [f.delivered, ...f._].filter(x => typeof x === 'string')) {
        const r = C.cleanDelivered(mp4, { dry }); total += r.bytes;
        out(r.found ? `${dry ? '(試し) ' : ''}${r.stem}: ${r.removed} 個 ${C.gb(r.bytes)}  ${r.rc}` : `記録なし: ${mp4}（${r.note}）`);
        for (const e of r.failed) out('  ! ' + e);
      }
    } else if (f._[0]) {
      const days = f.all ? 0.000001 : (f.days ?? C.cacheDays());
      for (const rc of C.findCaches(f._[0])) { const r = C.pruneStale(rc, days, { dry }); total += r.bytes; if (r.removed) out(`${dry ? '(試し) ' : ''}${C.gb(r.bytes).padStart(10)}  ${rc}`); for (const e of r.failed) out('  ! ' + e); }
    } else { out('使い方: reel-kobo clean --delivered <納品した mp4> [--dry]  /  reel-kobo clean <フォルダ> [--days 14] [--all] [--dry]（書き出しの中間ファイル _render/kobo を消す。消しても次の書き出しで作り直されるだけ）'); break; }
    out(`${dry ? '消せる' : '消した'}合計: ${C.gb(total)}`);
    break;
  }
  default:
    out(`reel-kobo — 大学メディアの縦型リールを AI と作る道具箱

  reel-kobo init <フォルダ> [--setup]  作業フォルダを作る（.claude のスキル・設定、CLAUDE.md、.mcp.json）
  reel-kobo setup [--only ffmpeg,fonts,sfx,whisper]  フォント・効果音・文字起こしをまとめて入れる
  reel-kobo doctor            準備の確認
  reel-kobo sfx [名前…]       効果音ラボの音を足す（名前なしで標準の一覧）
  reel-kobo mcp               MCP サーバー
  reel-kobo guide [型]        作業の前に読むガイド（interview / camera-pass / utsurundesu / reference / ai-video / pv / app-intro / gourmet / debate / talk）
  reel-kobo rules [言葉]      ルールを探す
  reel-kobo feedback "指摘"   指摘を記録
  reel-kobo learn             まだルールにしていない指摘
  reel-kobo where             ファイルの場所
  reel-kobo clean --delivered <mp4>   納品した動画の書き出しの中間ファイルを消す（<フォルダ> [--days N|--all] で溜まった分も）`);
}
