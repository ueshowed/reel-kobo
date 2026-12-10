// First-run setup and health check, so a new user gets everything with one command:
//   reel-kobo setup   fonts (OFL) + sound effects (soundeffect-lab, fetched on this PC) + whisper.cpp and its model
//   reel-kobo doctor  what is ready and what to do next
// Everything goes under ~/.reel-kobo (REEL_KOBO_HOME). whisper.cpp crashes on a model path with non-ASCII letters, so on a
// Windows account with a Japanese user name it goes to the Public profile folder (%PUBLIC%\reel-kobo) instead.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { homeDir } from './knowledge.js';
import { config, whisperPaths } from './build/voice.js';
import zlib from 'node:zlib';
import { ffmpegPath, localFfmpeg, resetFfmpegPath } from './ffmpeg.js';
import { FONTS, fontDirs, downloadFonts } from './telop/fonts.js';

const PKG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SFX_LIST = path.join(PKG_DIR, 'knowledge', 'sfx', 'standard.json');
const SFX_CATALOG = path.join(PKG_DIR, 'knowledge', 'sfx', 'catalog.csv');
const WHISPER_WIN_ZIP = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip';   // the build checked with these tools
const WHISPER_MODEL = { name: 'ggml-large-v3-turbo-q8_0.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q8_0.bin', mb: 834 };

const configFile = () => path.join(homeDir(), 'config.json');
export function saveConfig(patch) {
  const c = { ...config(), ...patch };
  fs.mkdirSync(homeDir(), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(c, null, 2));
  return c;
}
const ascii = (p) => /^[\x20-\x7E]*$/.test(p);
export function whisperHome() {
  const h = path.join(homeDir(), 'whisper');
  if (ascii(h)) return h;
  const pub = process.platform === 'win32' ? (process.env.PUBLIC || path.join(process.env.SystemDrive || 'C:', path.sep, 'Users', 'Public')) : '/Users/Shared';
  return path.join(pub, 'reel-kobo', 'whisper');
}
export const sfxHome = () => path.join(homeDir(), 'sfx', 'lab');

async function download(url, dest, onLine, label, headers = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetch(url, { headers: { 'user-agent': 'reel-kobo-setup', ...headers } });
  if (!res.ok || !res.body) throw new Error(`${label} を取れません (${res.status}) ${url}`);
  const total = +res.headers.get('content-length') || 0;
  const tmp = dest + '.part'; const ws = fs.createWriteStream(tmp);
  let got = 0, shown = 0;
  for await (const chunk of res.body) {
    ws.write(chunk); got += chunk.length;
    if (total > 20e6 && got - shown > total / 10) { shown = got; onLine(`  ${label}: ${Math.round(got / total * 100)}%`); }
  }
  await new Promise((ok, ng) => ws.end(e => e ? ng(e) : ok()));
  fs.renameSync(tmp, dest);
  return dest;
}

// ---------------------------------------------------------------- ffmpeg
// A plugin install runs npm with --ignore-scripts, so ffmpeg-static never fetches its binary. Same build, fetched here into ~/.reel-kobo/bin.
const FFMPEG_RELEASE = 'b6.1.1';
export function hasFfmpeg() { try { ffmpegPath(); return true; } catch { return false; } }
export async function setupFfmpeg(onLine = () => { }) {
  resetFfmpegPath();
  if (hasFfmpeg()) { onLine('ffmpeg: もう入っています → ' + ffmpegPath()); return ffmpegPath(); }
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE}/ffmpeg-${process.platform}-${process.arch}.gz`;
  const dest = localFfmpeg(); const gz = dest + '.gz';
  onLine('ffmpeg（書き出しに使う。約 30〜40MB）をダウンロード中…');
  await download(url, gz, onLine, 'ffmpeg');
  fs.writeFileSync(dest, zlib.gunzipSync(fs.readFileSync(gz))); fs.rmSync(gz, { force: true });
  if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
  resetFfmpegPath(); onLine('ffmpeg: 入れました → ' + dest);
  return dest;
}

// ---------------------------------------------------------------- sound effects
export function standardSfx() { return JSON.parse(fs.readFileSync(SFX_LIST, 'utf8')).sounds; }
function peakDb(file) {
  const r = spawnSync(ffmpegPath(), ['-hide_banner', '-nostats', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /max_volume:\s*(-?[\d.]+) dB/.exec(r.stderr || ''); return m ? +m[1] : 0;
}
// mp3 -> wav (48 kHz stereo), silent tail cut, peak -3 dBFS: the same as the files the rules' volumes were measured with
export function toLabWav(mp3, wav, { trimHead = false, maxS = 0 } = {}) {
  const tail = 'areverse,silenceremove=start_periods=1:start_threshold=-60dB:start_silence=0.05,areverse';
  const af = (trimHead ? 'silenceremove=start_periods=1:start_threshold=-50dB,' : '') + tail +
    (maxS ? `,atrim=0:${maxS},afade=t=out:st=${Math.max(0, maxS - 0.05)}:d=0.05` : '');
  const tmp = wav + '.tmp.wav';
  let r = spawnSync(ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-i', mp3, '-af', af, '-ar', '48000', '-ac', '2', tmp]);
  if (r.status !== 0) throw new Error('効果音の変換に失敗: ' + path.basename(mp3));
  const gain = -3 - peakDb(tmp);
  r = spawnSync(ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmp, '-af', `volume=${gain.toFixed(2)}dB`, '-c:a', 'pcm_s16le', wav]);
  fs.rmSync(tmp, { force: true });
  if (r.status !== 0) throw new Error('効果音の音量合わせに失敗: ' + path.basename(mp3));
}
function addSfxDir(dir) {
  const c = config(); const dirs = c.sfx_dirs || [];
  if (!dirs.some(d => path.resolve(d) === path.resolve(dir))) saveConfig({ sfx_dirs: [...dirs, dir] });
}
export async function setupSfx(onLine = () => { }, { names } = {}) {
  const dir = sfxHome(); const raw = path.join(homeDir(), 'sfx', 'mp3'); fs.mkdirSync(dir, { recursive: true });
  let list = standardSfx();
  if (names && names.length) list = names.map(n => list.find(s => s.name === n || s.label === n) || catalogEntry(n)).filter(Boolean);
  let got = 0, had = 0;
  for (const s of list) {
    const wav = path.join(dir, s.name + '.wav');
    if (fs.existsSync(wav)) { had++; continue; }
    const mp3 = path.join(raw, path.basename(new URL(s.url).pathname));
    // the site serves its mp3 to its own pages (as the download button on the sound's page does)
    if (!fs.existsSync(mp3)) await download(s.url, mp3, onLine, s.label, { referer: s.url.replace(/mp3\/[^/]+$/, '') });
    toLabWav(mp3, wav, { trimHead: !!s.trim_head, maxS: s.max_s || 0 }); got++;
    onLine(`  効果音: ${s.name}（${s.label}）`);
  }
  addSfxDir(dir);
  onLine(`効果音: ${got} 個を入れました（前からあった ${had} 個）→ ${dir}。音は効果音ラボ（https://soundeffect-lab.info/）のもの。作品に使うのは自由、音源の再配布は不可。`);
  return { dir, got, had };
}
// any sound on soundeffect-lab by its file name (decision5) or its Japanese name (決定ボタンを押す5)
export function catalogEntry(q) {
  if (!fs.existsSync(SFX_CATALOG)) return null;
  for (const line of fs.readFileSync(SFX_CATALOG, 'utf8').split(/\r?\n/).slice(1)) {
    const f = line.match(/"((?:[^"]|"")*)"/g)?.map(x => x.slice(1, -1).replace(/""/g, '"')); if (!f || f.length < 5) continue;
    const file = path.basename(f[4]).replace(/\.mp3$/, '');
    if (file === q || f[2] === q) return { name: file, label: f[2], url: f[4], use: f[3] };
  }
  return null;
}

// ---------------------------------------------------------------- whisper.cpp
export async function setupWhisper(onLine = () => { }, { model = true } = {}) {
  const have = whisperPaths();
  if (have) { onLine(`文字起こし（whisper.cpp）: もう設定済み → ${have.cli}`); return have; }
  const home = whisperHome(); fs.mkdirSync(home, { recursive: true });
  let cli = config().whisper?.cli;
  if (!cli || !fs.existsSync(cli)) {
    if (process.platform === 'win32') {
      const zip = path.join(home, 'whisper-bin-x64.zip');
      onLine('文字起こしの本体（whisper.cpp、約 20MB）をダウンロード中…');
      if (!fs.existsSync(zip)) await download(WHISPER_WIN_ZIP, zip, onLine, 'whisper.cpp');
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');   // Windows' own bsdtar (a GNU tar on PATH reads "C:" as a host)
      const r = spawnSync(fs.existsSync(tar) ? tar : 'tar', ['-xf', zip, '-C', home], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error('whisper.cpp の zip を展開できません: ' + (r.stderr || ''));
      cli = findFile(home, 'whisper-cli.exe');
      if (!cli) throw new Error('whisper-cli.exe が zip の中に見つかりません');
    } else if (process.platform === 'darwin') {
      cli = which('whisper-cli');
      if (!cli) {
        if (!which('brew')) throw new Error('Mac では Homebrew（https://brew.sh/）を入れてから、もう一度 setup してください（whisper.cpp を brew で入れます）。');
        onLine('文字起こしの本体を Homebrew で入れています（brew install whisper-cpp）…');
        const r = spawnSync('brew', ['install', 'whisper-cpp'], { stdio: 'inherit' });
        if (r.status !== 0) throw new Error('brew install whisper-cpp に失敗しました');
        cli = which('whisper-cli');
      }
    } else cli = which('whisper-cli');
    if (!cli) throw new Error('whisper-cli が見つかりません');
  }
  const modelPath = path.join(home, 'models', WHISPER_MODEL.name);
  if (model && !fs.existsSync(modelPath)) {
    onLine(`文字起こしのモデル（${WHISPER_MODEL.name}、約 ${WHISPER_MODEL.mb}MB）をダウンロード中…（回線によって数分〜十数分）`);
    await download(WHISPER_MODEL.url, modelPath, onLine, 'モデル');
  }
  saveConfig({ whisper: { cli, model: modelPath } });
  onLine(`文字起こし: 設定しました → ${cli}`);
  return { cli, model: modelPath };
}
function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = findFile(p, name); if (r) return r; } else if (e.name.toLowerCase() === name.toLowerCase()) return p;
  }
  return null;
}
function which(cmd) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  const p = (r.stdout || '').split(/\r?\n/).find(Boolean); return r.status === 0 && p ? p.trim() : null;
}

// ---------------------------------------------------------------- everything
export async function setupAll(onLine = () => { }, { ffmpeg = true, fonts = true, sfx = true, whisper = true } = {}) {
  const done = [], failed = [];
  const step = async (name, fn) => { try { await fn(); done.push(name); } catch (e) { failed.push(`${name}: ${e.message}`); onLine(`× ${name}: ${e.message}`); } };
  if (ffmpeg) await step('ffmpeg', () => setupFfmpeg(onLine));
  if (fonts) await step('フォント', () => downloadFonts(onLine));
  if (sfx) await step('効果音', () => setupSfx(onLine));
  if (whisper) await step('文字起こし', () => setupWhisper(onLine));
  onLine(failed.length ? `\n終わりました（うまくいかなかったもの ${failed.length} 件。上の × を見てください）` : '\n準備ができました。');
  return { done, failed, doctor: doctor() };
}

export function doctor() {
  const items = [];
  const add = (name, ok, detail, fix) => items.push({ name, ok, detail, fix: ok ? undefined : fix });
  const major = +process.versions.node.split('.')[0];
  add('Node.js', major >= 20, process.versions.node, 'Node.js 22 以上を https://nodejs.org/ から入れる');
  let ff = null; try { ff = ffmpegPath(); } catch { }
  add('ffmpeg（書き出し）', !!ff && fs.existsSync(ff), ff || '見つからない', 'reel-kobo setup --only ffmpeg（Claude からは kobo_setup）');
  const fontsMissing = Object.values(FONTS).filter(f => !fontDirs().some(d => f.files.some(n => fs.existsSync(path.join(d, n))))).map(f => f.family);
  add('テロップのフォント', fontsMissing.length === 0, fontsMissing.length ? '無い: ' + fontsMissing.join('・') : Object.values(FONTS).map(f => f.family).join('・'), 'reel-kobo setup（または reel-kobo fonts）');
  const dirs = [...(process.env.REEL_KOBO_SFX || '').split(path.delimiter).filter(Boolean), ...(config().sfx_dirs || [])].filter(d => fs.existsSync(d));
  const missing = standardSfx().filter(s => !dirs.some(d => fs.existsSync(path.join(d, s.name + '.wav')) || fs.existsSync(path.join(d, s.name + '.mp3')))).map(s => s.name);
  add('効果音（効果音ラボ）', missing.length === 0, missing.length ? `${standardSfx().length - missing.length}/${standardSfx().length} 個（無い: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}）` : `${standardSfx().length} 個 → ${dirs.join(', ')}`, 'reel-kobo setup --only sfx');
  const w = whisperPaths();
  add('文字起こし（whisper.cpp）', !!w, w ? w.cli : '未設定（構成メモからの計画・先回りチェックの文字起こしに使う）', 'reel-kobo setup --only whisper');
  add('参考動画の文字読み取り（OCR）', process.platform === 'win32' || process.platform === 'darwin', process.platform === 'win32' ? 'Windows 内蔵（日本語の言語パックが要る）' : process.platform === 'darwin' ? 'macOS 内蔵' : 'この OS では使えない', 'Windows か Mac で使う');
  add('あなたのデータの場所', true, homeDir());
  return items;
}
export function doctorText(items = doctor()) {
  const lines = items.map(i => `${i.ok ? '○' : '×'} ${i.name}: ${i.detail}${i.fix ? `\n    → ${i.fix}` : ''}`);
  const ng = items.filter(i => !i.ok).length;
  return lines.join('\n') + (ng ? `\n\n足りないもの ${ng} 件。「reel-kobo setup」で入れられます。` : '\n\n全部そろっています。');
}
