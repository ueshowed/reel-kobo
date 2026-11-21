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
