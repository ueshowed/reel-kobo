// Starting a job in one call: project folder -> download -> analyze every video -> transcribe -> <project>/_kickoff.md.
// Every step skips work already done, so the same call can be repeated after a failure or with more URLs.
//   <root>/<name>/素材/01, 02, ...   one folder per material URL (in the order given)
//   <root>/<name>/リファレンス/        reference URLs
//   <root>/<name>/plans/, 出力/
// Per video: <video folder>/_analysis/<video name>/ summary.md, info.json, shot_001.jpg..., shots_01.jpg (4x3 sheets of the
// first frame of each shot), overview_01.jpg (4x3 sheets of evenly spaced frames); whisper.json + whisper_captions.txt.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ffmpegPath, runFF, mediaInfo } from './ffmpeg.js';
import { getMaterial } from './get.js';

export const DIRS = { material: '素材', reference: 'リファレンス', plans: 'plans', output: '出力' };
export const VIDEO_EXT = /\.(mov|mp4|m4v|avi|mkv|webm|mts|m2ts)$/i;
export const AUDIO_EXT = /\.(wav|mp3|m4a|aac|flac|aif|aiff)$/i;
const IMAGE_EXT = /\.(jpe?g|png|webp|heic|gif)$/i;
const f2 = (v) => (Math.round(v * 100) / 100).toFixed(2);
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';

export function checkProjectName(name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('案件の名前（name）を渡してください。例: 20261211_店舗PR');
  if (/[\\/:*?"<>|\x00-\x1f]/.test(n) || n === '.' || n === '..' || /[. ]$/.test(n)) throw new Error(`案件の名前にフォルダ名で使えない文字があります: ${n}`);
  return n;
}
export const materialDir = (proj, i) => path.join(proj, DIRS.material, String(i + 1).padStart(2, '0'));

// Every file below dir except _analysis folders and hidden / partial downloads.
export function listFiles(dir) {
  const out = [];
  const walk = (p) => {
    if (!fs.existsSync(p)) return;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === '_analysis' || e.name === '__MACOSX') continue;
      const q = path.join(p, e.name);
      if (e.isDirectory()) walk(q); else out.push(q);
    }
  };
  walk(dir);
  return out.sort();
}
export const analysisDir = (file) => path.join(path.dirname(file), '_analysis', path.basename(file, path.extname(file)));

// ------------------------------------------------------------------ analysis of one video (port of the cut-table tool)
function probeLines(file) {
  const r = spawnSync(ffmpegPath(), ['-hide_banner', '-nostdin', '-i', file], { encoding: 'utf8', windowsHide: true });
  return (r.stderr || '') + (r.stdout || '');
}
export async function analyzeVideo(file, { outDir, sceneThreshold = 0.3, overviewFrames = 24, onProgress } = {}) {
  file = path.resolve(file);
  outDir = outDir || analysisDir(file);
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of fs.readdirSync(outDir)) if (/\.jpg$/i.test(f)) fs.rmSync(path.join(outDir, f), { force: true });

  const mi = mediaInfo(file);
  if (!mi.w || !mi.h) throw new Error(`映像が入っていません: ${file}`);
  const probe = probeLines(file);
  const am = probe.match(/Stream #[^\n]*Audio:\s*([^\n]+)/);
  const audio = am ? am[1].trim() : null;
  const vertical = mi.h > mi.w;
  const scale = vertical ? 'scale=-2:320' : 'scale=320:-2';

  // shots: frame 0 plus every scene change (times from pts * time_base: some ffmpeg builds print pts_time badly)
  onProgress && onProgress(`  カットを探しています: ${path.basename(file)}`);
  const log = await runFF(['-i', file, '-vf', `${scale},select='eq(n,0)+gt(scene,${sceneThreshold})',showinfo`, '-fps_mode', 'vfr', '-q:v', '3', path.join(outDir, 'shot_%03d.jpg')]);
  const tb = log.match(/Parsed_showinfo[^\n]*config in time_base: (\d+)\/(\d+)/);
  if (!tb) throw new Error('コマを取り出せませんでした: ' + log.split(/\r?\n/).filter(Boolean).slice(-4).join(' | '));
  const tbs = +tb[1] / +tb[2];
  const starts = [...log.matchAll(/Parsed_showinfo[^\n]*\bn:\s*\d+\s+pts:\s*(-?\d+)/g)].map(m => Math.max(0, +m[1] * tbs));
  if (!starts.length) throw new Error('コマを取り出せませんでした（カットが 1 つも見つからない）');
  const dur = mi.dur || 0;

  const shotJpgs = fs.readdirSync(outDir).filter(f => /^shot_\d+\.jpg$/.test(f)).sort();
  if (shotJpgs.length > 1) await runFF(['-loglevel', 'error', '-y', '-i', path.join(outDir, 'shot_%03d.jpg'), '-vf', 'tile=4x3', '-q:v', '3', path.join(outDir, 'shots_%02d.jpg')]);

  const interval = dur > 0 ? dur / overviewFrames : 1;
  onProgress && onProgress(`  等間隔のコマを並べています`);
  await runFF(['-loglevel', 'error', '-y', '-i', file, '-vf', `fps=1/${interval.toFixed(3)},${scale},tile=4x3`, '-q:v', '3', path.join(outDir, 'overview_%02d.jpg')]);

  const shots = starts.map((s, i) => { const e = i + 1 < starts.length ? starts[i + 1] : dur; return { n: i + 1, start: +s.toFixed(3), end: +e.toFixed(3), len: +(e - s).toFixed(3), frame: `shot_${String(i + 1).padStart(3, '0')}.jpg` }; });
  const sheets = fs.readdirSync(outDir).filter(f => /^shots_\d+\.jpg$/.test(f)).sort();
  const overviews = fs.readdirSync(outDir).filter(f => /^overview_\d+\.jpg$/.test(f)).sort();
  const info = { file: path.basename(file), dur: +dur.toFixed(3), w: mi.w, h: mi.h, fps: mi.fps, vertical, rot: mi.rot || 0, hdr: mi.hdr || null, audio, sceneThreshold, shots, sheets, overviews };
  fs.writeFileSync(path.join(outDir, 'info.json'), JSON.stringify(info, null, 1));

  const md = [`# ${path.basename(file)}`, '', `- Path: ${file}`, `- Duration: ${f2(dur)} s`, `- Video: ${mi.w}x${mi.h}${vertical ? ' (vertical)' : ''}, ${mi.fps || '?'} fps${mi.hdr ? ', ' + mi.hdr.toUpperCase() : ''}`,
    `- Audio: ${audio || 'none'}`, `- Shots: ${shots.length} (avg ${f2(shots.length ? dur / shots.length : 0)} s, scene threshold ${sceneThreshold})`, '',
    '| # | start | end | length | frame |', '|---|---|---|---|---|',
    ...shots.map(s => `| ${s.n} | ${f2(s.start)} | ${f2(s.end)} | ${f2(s.len)} | ${s.frame} |`), '', '## Sheets (4x3, row-major)',
    ...sheets.map((s, k) => `- ${s}: shots ${k * 12 + 1}-${Math.min((k + 1) * 12, shots.length)}`),
    ...overviews.map((s, k) => `- ${s}: frames every ${f2(interval)} s, starting at ${f2(k * 12 * interval)} s`)];
  fs.writeFileSync(path.join(outDir, 'summary.md'), md.join('\n') + '\n');
  return { outDir, info };
}

// ------------------------------------------------------------------ the whole kickoff
// startProject({ root, name, materials, references, transcribe, onProgress }) -> { dir, kickoff, materials, references, notes }
export async function startProject({ root = process.cwd(), name, materials = [], references = [], transcribe = true, prompt, onProgress, fetchImpl } = {}) {
  name = checkProjectName(name);
  const t0 = Date.now();
  const log = []; const say = (s) => { log.push(s); onProgress && onProgress(s); };
  const notes = [];
  const proj = path.resolve(root, name);
  const existed = fs.existsSync(proj);
  for (const d of Object.values(DIRS)) fs.mkdirSync(path.join(proj, d), { recursive: true });
  say(existed ? `案件のフォルダはもうあります: ${proj}（まだの工程だけ行います）` : `案件のフォルダを作りました: ${proj}`);

  // 1. downloads (one folder per material URL; already fetched links are skipped)
  const failed = [];
  for (const [i, u] of materials.entries()) {
    const dest = materialDir(proj, i);
    say(`素材 ${i + 1} を取ってきます → ${path.relative(proj, dest)}`);
    try { await getMaterial(u, dest, { skipExisting: true, onProgress: say, fetchImpl }); }
    catch (e) { failed.push(`素材 ${i + 1}: ${e.message}`); say(`  ! 素材 ${i + 1}: ${e.message}`); }
  }
  for (const [i, u] of references.entries()) {
    say(`参考 ${i + 1} を取ってきます → ${DIRS.reference}`);
    try { await getMaterial(u, path.join(proj, DIRS.reference), { skipExisting: true, onProgress: say, fetchImpl }); }
    catch (e) { failed.push(`参考 ${i + 1}: ${e.message}`); say(`  ! 参考 ${i + 1}: ${e.message}`); }
  }

  // 2. analysis of every video (material and reference)
  const mats = listFiles(path.join(proj, DIRS.material));
  const refs = listFiles(path.join(proj, DIRS.reference));
  for (const f of [...mats, ...refs].filter(f => VIDEO_EXT.test(f))) {
    if (fs.existsSync(path.join(analysisDir(f), 'summary.md')) && fs.existsSync(path.join(analysisDir(f), 'info.json'))) continue;
    say(`分析: ${path.relative(proj, f)}`);
    try { await analyzeVideo(f, { onProgress: say }); }
    catch (e) { failed.push(`分析 ${path.basename(f)}: ${e.message}`); say(`  ! ${e.message}`); }
  }

  // 3. transcription of material voice (whisper.cpp; skipped with a note when it is not set up)
  const media = mats.filter(f => VIDEO_EXT.test(f) || AUDIO_EXT.test(f));
  if (transcribe && media.length) {
    const V = await import('./build/voice.js');
    const todo = media.filter(f => !fs.existsSync(path.join(analysisDir(f), 'whisper.json')));
    if (todo.length && !V.whisperPaths()) {
      notes.push('文字起こしはしていません: whisper.cpp が設定されていません（kobo_doctor で確かめ、kobo_setup の whisper で入れられます）。');
      say('文字起こしは飛ばします（whisper.cpp が未設定）');
    } else {
      for (const f of media) {
        const cached = fs.existsSync(path.join(analysisDir(f), 'whisper.json'));
        if (!cached) say(`文字起こし: ${path.relative(proj, f)}（素材の長さの 1 倍ほどかかります）`);
        try {
          const w = await V.transcribe(f, { prompt, onProgress: say });
          const cap = path.join(analysisDir(f), 'whisper_captions.txt');
          if (!fs.existsSync(cap) || !cached) fs.writeFileSync(cap, w.segments.map(s => `${s.from.toFixed(2)}-${s.to.toFixed(2)} ${s.text}`).join('\n') + '\n');
        } catch (e) { failed.push(`文字起こし ${path.basename(f)}: ${e.message}`); say(`  ! ${e.message}`); }
      }
    }
  } else if (!transcribe && media.length) notes.push('文字起こしは指定により飛ばしました。');

  // 4. summary
  const describe = (f) => {
    const row = { file: path.relative(proj, f).split(path.sep).join('/'), size: fs.statSync(f).size };
    const a = analysisDir(f);
    try { Object.assign(row, JSON.parse(fs.readFileSync(path.join(a, 'info.json'), 'utf8'))); row.file = path.relative(proj, f).split(path.sep).join('/'); } catch {
      if (AUDIO_EXT.test(f)) { try { row.dur = +(mediaInfo(f).dur || 0).toFixed(3); } catch { } }
    }
    try { row.whisper = JSON.parse(fs.readFileSync(path.join(a, 'whisper.json'), 'utf8')); } catch { }
    return row;
  };
  const matRows = mats.map(describe), refRows = refs.map(describe);
  const P = await import('./build/voice.js').catch(() => null);
  const heard = (row) => {
    if (!row.whisper || !P) return '';
    const segs = P.parseWhisper(row.whisper).segments;
    return segs.length ? `${segs.length} 文。頭: ` + segs.slice(0, 4).map(s => s.text).join(' / ') : '（声は聞き取れませんでした）';
  };
  const kind = (f) => VIDEO_EXT.test(f) ? '動画' : AUDIO_EXT.test(f) ? '音声' : IMAGE_EXT.test(f) ? '画像' : 'その他';
  const table = (rows) => rows.length ? ['| ファイル | 種類 | 大きさ | 長さ | 解像度 | 縦横 | fps | カット |', '|---|---|---|---|---|---|---|---|',
    ...rows.map(r => `| ${r.file} | ${kind(r.file)} | ${mb(r.size)} | ${r.dur ? f2(r.dur) + ' 秒' : '-'} | ${r.w ? `${r.w}x${r.h}` : '-'} | ${r.w ? (r.vertical ? '縦' : r.w === r.h ? '正方形' : '横') : '-'} | ${r.fps || '-'} | ${r.shots ? r.shots.length : '-'} |`)] : ['（なし）'];
  const heardLines = (rows) => rows.filter(r => r.whisper).map(r => `- ${r.file}: ${heard(r)}`);
  const totalDur = matRows.reduce((s, r) => s + (VIDEO_EXT.test(r.file) || AUDIO_EXT.test(r.file) ? r.dur || 0 : 0), 0);
  const sec = Math.round((Date.now() - t0) / 1000);
  const now = new Date(); const pad = (n) => String(n).padStart(2, '0');
  const md = [`# 立ち上げ: ${name}`, '', `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}（${sec} 秒）`, '',
    `## 素材（${matRows.length} 個、動画と音声の合計 ${f2(totalDur)} 秒）`, '', ...table(matRows), '',
    ...(heardLines(matRows).length ? ['### 聞こえた文の頭（whisper）', '', ...heardLines(matRows), ''] : []),
    `## 参考（${refRows.length} 個）`, '', ...table(refRows), ''];
  if (failed.length || notes.length) md.push('## うまくいかなかったこと・注意', '', ...failed.map(s => '- ' + s), ...notes.map(s => '- ' + s), '');
  md.push('## 分析の場所', '', '- 各動画の横の `_analysis/<名前>/`: summary.md（長さ・解像度・カット表）、shots_XX.jpg（各カットの頭のコマを 4x3 に並べたもの）、overview_XX.jpg（等間隔のコマ）、whisper_captions.txt（文字起こし）', '',
    '## 次にやること', '', '- 各 `_analysis` の summary.md とコマの画像、文字起こしを読んで、素材の中身をつかむ',
    '- 参考動画は kobo_analyze_reference（`reel-kobo reference`）で、カット・テロップ・音を数値にする',
    '- 型を決めて kobo_guide を読み、構成メモを書いて kobo_build_plan → kobo_render', '',
    '## 記録', '', ...log.map(s => '- ' + s.trim()), '');
  const kickoff = path.join(proj, '_kickoff.md');
  fs.writeFileSync(kickoff, md.join('\n'));
  return { dir: proj, kickoff, failed, notes, materials: matRows.map(({ whisper, ...r }) => r), references: refRows.map(({ whisper, ...r }) => r), seconds: sec };
}
