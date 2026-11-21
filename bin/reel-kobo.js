#!/usr/bin/env node
// reel-kobo CLI.  reel-kobo mcp | guide [type] | rules [query] | feedback "text" | learn | where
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
    if (!f._[0]) { out('使い方: reel-kobo render <計画.json> [--out 出力.mp4] [--from 0 --to 90] [--proxy] [--encoder x264|qsv|videotoolbox] [--preset medium] [--crf 14]'); break; }
    const { renderPlan } = await import('../src/render.js');
    const r = await renderPlan(f._[0], { out: f.out, from: f.from, to: f.to, proxy: !!f.proxy, encoder: f.encoder, preset: f.preset, crf: f.crf, mbps: f.mbps, root: f.root, onProgress: out });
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
    if (!f._[0]) { out('使い方: reel-kobo reference <参考動画> [--out フォルダ] [--step 4]'); break; }
    const { analyzeReference } = await import('../src/reference/analyze.js');
    const r = await analyzeReference(f._[0], { outDir: f.out, step: f.step, reuse: !!f.reuse, onProgress: out });
    out('OUT ' + r.json);
    break;
  }
  case 'compare': {
    // reel-kobo compare <ours: video or reference.json> <reference: video or reference.json>
    const fs = await import('node:fs');
    const { analyzeReference } = await import('../src/reference/analyze.js');
    const { compareToReference } = await import('../src/reference/match.js');
    const read = async (p) => p.endsWith('.json') ? JSON.parse(fs.readFileSync(p, 'utf8')) : (await analyzeReference(p, { reuse: true, onProgress: () => { } })).result;
    const r = compareToReference(await read(args[0]), await read(args[1]));
    out(`参考との一致: ${r.pass} / ${r.total}\n\n${r.markdown}`);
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
  case 'styles': { const { loadStyles } = await import('../src/telop/index.js'); for (const [k, s] of Object.entries(loadStyles())) out(`${k.padEnd(8)} ${s.kind.padEnd(8)} ${s.note || ''}`); break; }
  case 'fonts': { const { downloadFonts } = await import('../src/telop/index.js'); await downloadFonts(out); break; }
  case 'guide': { const { guideText } = await import('../src/mcp.js'); out(guideText(args[0])); break; }
  case 'rules': { const rs = K.findRules({ query: args.join(' ') || undefined }); out(rs.map(K.formatRule).join('\n') || '(none)'); break; }
  case 'feedback': { const r = K.addFeedback({ text: args.join(' ') }); out(`${r.item.id}  related: ${r.item.related.join(', ') || '-'}  repeats: ${r.repeats.join(', ') || '-'}`); break; }
  case 'learn': { for (const f of K.openFeedback()) out(`${f.id}  ${f.text}`); break; }
  case 'where': out(`knowledge: ${K.BASE_DIR}\nyour rules and feedback: ${K.homeDir()}`); break;
  default:
    out(`reel-kobo — 大学メディアの縦型リールを AI と作る道具箱

  reel-kobo mcp               MCP サーバー（Claude Code: claude mcp add reel-kobo -- npx -y reel-kobo mcp）
  reel-kobo guide [型]        作業の前に読むガイド（interview / camera-pass / utsurundesu / reference / ai-video / pv / app-intro）
  reel-kobo rules [言葉]      ルールを探す
  reel-kobo feedback "指摘"   指摘を記録
  reel-kobo learn             まだルールにしていない指摘
  reel-kobo where             ファイルの場所`);
}
