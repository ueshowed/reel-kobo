// Render an edit plan (the JSON that CapCut timelines are built from) straight to an mp4 — Windows and macOS.
// Placement follows CapCut: framing {s, cx, cy} (s = 1 is the source fitted inside the canvas, (cx, cy) of the source
// goes to the canvas centre), images {x, y, width_frac} centred, fade_in / fade_out in seconds, layers packed into tracks
// (later tracks on top), bgm {path, src_start, volume, mute, fade_out (s)}, sfx {path, f0, volume, length|duration}.
// Matched frame by frame against CapCut 9.8 exports:
//   - a shot starts on the first source frame at or after src_in
//   - image switches land exactly on their frame (images in ffconcat need "option framerate")
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { runFF, mediaInfo, measureLoudness, hasEncoder } from './ffmpeg.js';
import { recordUse, pruneStale, pruneSuperseded, cacheDays, gb } from './cache.js';

const N = (x) => { const s = (+x).toFixed(6); return s.replace(/\.?0+$/, '') || '0'; };
const hash = (s) => crypto.createHash('md5').update(s).digest('hex').slice(0, 16);
const local = (p) => path.normalize(String(p));
const fileSig = (p) => { const st = fs.statSync(p); return `${path.resolve(p)}|${st.size}|${st.mtimeMs}`; };

export function loadPlan(planPath) {
  return JSON.parse(fs.readFileSync(planPath, 'utf8').replace(/^﻿/, ''));
}

// Timeline of shots (frames) from a plan.
export function shotsOf(plan) {
  let f = 0;
  return plan.shots.map((sh) => {
    const fr = plan.framings[sh.framing] || { s: 1, cx: 0.5, cy: 0.5 };
    const s = { f0: f, n: sh.frames | 0, video: sh.video ?? plan.video, voice: ('voice' in sh) ? sh.voice : plan.voice, gain: +(sh.voice_gain || 0), src: +sh.src_in, s: +fr.s, cx: +fr.cx, cy: +fr.cy, note: sh.note || '', zoom: sh.zoom || null, grade: sh.grade ?? (plan.grade ? plan.grade.filter : '') };
    f += s.n; return s;
  });
}

// ffmpeg filter that puts one shot on the canvas ('' = nothing to do, null = nothing visible).
// .5 goes to the even neighbour (as .NET does): the PowerShell engine that was matched against CapCut rounds this way,
// and Math.round (.5 up) shifted three k1_v04 shots by 2 px.
const rne = (v) => { const f = Math.floor(v), d = v - f; return d > 0.5 + 1e-9 ? f + 1 : d < 0.5 - 1e-9 ? f : (f % 2 === 0 ? f : f + 1); };
export function shotFilter(sg, sw, sh, CW, CH) {
  const k = Math.min(CW / sw, CH / sh) * sg.s;
  const dw = sw * k, dh = sh * k;
  const x0 = CW / 2 - (sg.cx - 0.5) * sg.s * CW - dw / 2;
  const y0 = CH / 2 - (sg.cy - 0.5) * sg.s * CH - dh / 2;
  const ev = (v) => 2 * rne(v / 2);
  const ox0 = ev(Math.max(0, x0)), oy0 = ev(Math.max(0, y0)), ox1 = ev(Math.min(CW, x0 + dw)), oy1 = ev(Math.min(CH, y0 + dh));
  if (ox1 <= ox0 || oy1 <= oy0) return null;
  const ow = ox1 - ox0, oh = oy1 - oy0;
  let ix0 = 2 * Math.floor(((ox0 - x0) / k) / 2), iy0 = 2 * Math.floor(((oy0 - y0) / k) / 2);
  let ix1 = 2 * Math.ceil(((ox1 - x0) / k) / 2), iy1 = 2 * Math.ceil(((oy1 - y0) / k) / 2);
  ix0 = Math.max(0, ix0); iy0 = Math.max(0, iy0); ix1 = Math.min(sw, ix1); iy1 = Math.min(sh, iy1);
  const iw = ix1 - ix0, ih = iy1 - iy0;
  let tw = ev(iw * k), th = ev(ih * k);
  const offx = rne((ox0 - x0) - ix0 * k), offy = rne((oy0 - y0) - iy0 * k);
  tw = Math.max(tw, offx + ow); th = Math.max(th, offy + oh);
  const f = [];
  if (iw !== sw || ih !== sh) f.push(`crop=${iw}:${ih}:${ix0}:${iy0}`);
  if (tw !== iw || th !== ih) f.push(`scale=${tw}:${th}:flags=lanczos+accurate_rnd+full_chroma_int`);
  if (offx !== 0 || offy !== 0 || ow !== tw || oh !== th) f.push(`crop=${ow}:${oh}:${offx}:${offy}`);
  if (ow !== CW || oh !== CH) f.push(`pad=${CW}:${CH}:${ox0}:${oy0}:black`);
  return f.join(',');
}

// Images packed into tracks the way the CapCut timeline builder does (same layer, no overlap; later track = on top).
export function packImages(images) {
  const tracks = [];
  return images.map((im, i) => {
    const layer = im.layer || '';
    let t = tracks.findIndex(tr => tr.layer === layer && !tr.spans.some(s => im.f0 < s[1] && im.f1 > s[0]));
    if (t < 0) { tracks.push({ layer, spans: [] }); t = tracks.length - 1; }
    tracks[t].spans.push([im.f0, im.f1]);
    return { ...im, i, z: t };
  });
}

async function pool(items, n, fn) {
  let i = 0; const run = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.max(1, n) }, run));
}

export async function renderPlan(planPath, opt = {}) {
  const t0 = Date.now();
  const log = (s) => { if (opt.onProgress) opt.onProgress(s); };
  planPath = path.resolve(planPath);
  const plan = loadPlan(planPath);
  const planDir = path.dirname(planPath);
  const root = opt.root ? path.resolve(opt.root) : (path.basename(planDir) === 'edit_plans' ? path.dirname(planDir) : planDir);
  const base = path.basename(planPath, path.extname(planPath));
  const fps = plan.fps || 30;
  const proxy = !!opt.proxy;
  const CW = proxy ? 540 : (opt.width || 2160), CH = proxy ? 960 : (opt.height || 3840);
  const noImages = proxy || !!opt.noImages;
  const rc = path.join(root, '_render', 'kobo');
  const shotDir = path.join(rc, `shots_${CW}`), ovDir = path.join(rc, 'ov'), work = path.join(rc, 'work', base + (proxy ? '_proxy' : ''));
  const outDirDefault = fs.existsSync(path.join(root, '出力')) ? path.join(root, '出力') : path.join(root, 'output');
  const out = path.resolve(opt.out || (proxy ? path.join(rc, 'proxy', base + '.mp4') : path.join(outDirDefault, base + '_kobo.mp4')));
  for (const d of [shotDir, ovDir, work, path.dirname(out)]) fs.mkdirSync(d, { recursive: true });
  const warn = [];

  // ---------------------------------------------------------------- timeline
  const segs = shotsOf(plan);
  const total = segs.reduce((a, s) => a + s.n, 0);
  const r0 = Math.max(0, opt.from | 0), r1 = opt.to == null || opt.to < 0 ? total : Math.min(opt.to, total);
  if (r1 <= r0) throw new Error(`範囲が空です: ${r0}-${r1}（全部で ${total} フレーム）`);
  log(`plan ${base}: ${segs.length} shots, ${total} frames (${(total / fps).toFixed(2)} s), frames ${r0}-${r1} at ${CW}x${CH}`);

  // ---------------------------------------------------------------- 1. shots
  const need = segs.filter(s => s.f0 < r1 && s.f0 + s.n > r0);
  let made = 0;
  const jobs = [];
  for (const sg of need) {
    const vp = local(sg.video);
    if (!fs.existsSync(vp)) throw new Error('動画がありません: ' + vp);
    const mi = mediaInfo(vp);
    let sw = mi.w, sh = mi.h;
    const pv = plan.videos && plan.videos[sg.video];
    if (pv && mi.w && (pv.w !== mi.w || pv.h !== mi.h)) warn.push(`計画の大きさ (${pv.w}x${pv.h}) とファイル (${mi.w}x${mi.h}) が違う: ${path.basename(vp)}`);
    if (!sw && pv) { sw = pv.w; sh = pv.h; }
    // iPhone HLG (bt2020 + arib-std-b67): convert to SDR bt709 so the picture looks like the original. Without it the
    // bt2020 values are read as bt709 and skin and walls turn grey ("washed out"). No colour grading beyond this.
    // The settings were matched to the browser's own SDR rendering of the source (2026-12-01).
    const hlgToSdr = mi.hdr === 'hlg' && !(sg.grade && /arib-std-b67/.test(sg.grade))
      ? 'zscale=tin=arib-std-b67:min=2020_ncl:pin=2020:rin=limited:t=linear:npl=450,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.7:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,' : '';
    if (mi.hdr && mi.hdr !== 'hlg' && !warn.some(w => w.includes(path.basename(vp)) && w.includes('HDR'))) warn.push(`HDR の素材（${mi.hdr}）を色の変換なしで SDR にしている（色が浅く見えることがある）: ${path.basename(vp)}`);
    const sfps = mi.fps || fps;
    const x = sg.src * sfps;
    const rule = opt.frameRule || 'ceil';
    const n0 = rule === 'floor' ? Math.floor(x + 1e-6) : rule === 'round' ? Math.round(x) : Math.ceil(x - 1e-6);
    const ss = Math.max(0, (n0 - 0.5) / sfps);
    if (n0 / sfps + sg.n / fps > mi.dur + 0.02) warn.push(`${(sg.f0 / fps).toFixed(2)}s のカットが素材の終わりを越える（最後のコマを伸ばす）: ${path.basename(vp)}`);
    const geo = shotFilter(sg, sw, sh, CW, CH);
    let vf = geo === null ? `scale=${CW}:${CH},drawbox=c=black:t=fill,` : hlgToSdr + (geo === '' ? '' : geo + ',');
    // a zoom inside the shot (z from / to >= 1, around cx, cy of the framed picture), then the colour grade
    if (sg.zoom && geo !== null) { const z0 = Math.max(1, +sg.zoom.from || 1), z1 = Math.max(1, +sg.zoom.to || 1), zc = sg.zoom.cx ?? 0.5, zy = sg.zoom.cy ?? 0.5; if (Math.abs(z1 - z0) > 1e-4 || z0 > 1) vf += `zoompan=z='${N(z0)}+(${N(z1 - z0)})*on/${Math.max(1, sg.n - 1)}':x='(iw-iw/zoom)*${N(zc)}':y='(ih-ih/zoom)*${N(zy)}':d=1:s=${CW}x${CH}:fps=${fps},`; }
    if (sg.grade && geo !== null) vf += sg.grade.replace(/,$/, '') + ',';
    vf += `fps=${fps},setsar=1,format=yuv420p,tpad=stop=-1:stop_mode=clone`;
    const k = hash(`v2|${fileSig(vp)}|${n0}|${sg.n}|${vf}`);
    sg.file = path.join(shotDir, k + '.avi');
    if (!fs.existsSync(sg.file)) jobs.push({ sg, vp, ss, vf });
  }
  // the cache this render needs (so a clean while it runs leaves it alone), then the cache nobody used for N days goes
  const useName = base + (proxy ? '_proxy' : '');
  const whole = r0 === 0 && r1 === total;
  const use = (files) => recordUse(rc, useName, { files, out: proxy || !whole ? null : out, kind: CW, merge: !whole });
  try {
    use(need.map(s => s.file));
    const pr = pruneStale(rc, cacheDays(), { keepDirs: true });
    if (pr.removed) log(`cache: ${pr.removed} files unused for ${cacheDays()} days removed (${gb(pr.bytes)})`);
  } catch (e) { warn.push('中間ファイルの記録・片付けに失敗（書き出しには影響なし）: ' + e.message); }
  await pool(jobs, opt.jobs || Math.min(3, Math.max(1, Math.floor(os.cpus().length / 4))), async (j) => {
    const tmp = j.sg.file + '.tmp.avi';
    await runFF(['-loglevel', 'error', '-y', '-ss', N(j.ss), '-i', j.vp, '-an', '-sn', '-dn', '-vf', j.vf, '-frames:v', String(j.sg.n), '-c:v', 'utvideo', '-pred', 'median', tmp]);
    fs.renameSync(tmp, j.sg.file); made++;
  });
  log(`shots: ${need.length} needed, ${made} rendered, ${need.length - made} from cache (${((Date.now() - t0) / 1000).toFixed(0)} s)`);

  // ---------------------------------------------------------------- 2. images -> overlay states
  const texts = (plan.texts || []).filter(Boolean);
  if (texts.length) warn.push(`CapCut の文字（texts）${texts.length} 個は描かない（PNG の画像だけ描く）`);
  let imgs = [];
  if (!noImages) {
    const ok = [];
    for (const im of (plan.images || []).filter(Boolean)) {
      const p = local(im.path);
      if (!fs.existsSync(p)) { warn.push('画像がないので飛ばした: ' + p); continue; }
      if (/\.(mp4|mov)$/i.test(p)) { warn.push('動画の重ねはまだ描けない: ' + path.basename(p)); continue; }
      ok.push({ ...im, path: p });
    }
    imgs = packImages(ok).map(m => ({ ...m, fin: (+m.fade_in || 0) * fps, fout: (+m.fade_out || 0) * fps }));
  }
  const ovList = [];
  if (imgs.length) {
    const byZ = [...imgs].sort((a, b) => a.z - b.z || a.i - b.i);
    const states = []; let prev = null, run = 0;
    for (let f = r0; f < r1; f++) {
      const parts = [];
      for (const m of byZ) {
        if (f < m.f0 || f >= m.f1) continue;
        let a = 1;
        if (m.fin > 0) a = Math.min(a, (f - m.f0) / m.fin);
        if (m.fout > 0) a = Math.min(a, (m.f1 - f) / m.fout);
        const a8 = Math.round(Math.max(0, Math.min(1, a)) * 255);
        if (a8 > 0) parts.push(`${m.i}:${a8}`);
      }
      const sig = parts.join(',');
      if (sig === prev) run++; else { if (prev !== null) states.push({ sig: prev, n: run }); prev = sig; run = 1; }
    }
    states.push({ sig: prev, n: run });
    const bmp = new Map();
    const getImg = async (p) => { if (!bmp.has(p)) bmp.set(p, await loadImage(fs.readFileSync(p))); return bmp.get(p); };
    let newStates = 0;
    for (const st of states) {
      const ps = st.sig ? st.sig.split(',') : [];
      const desc = ps.map(pt => { const [ii, a] = pt.split(':'); const m = imgs.find(x => x.i === +ii); return `${fileSig(m.path)}|${m.x}|${m.y}|${m.width_frac}|${a}`; });
      const file = path.join(ovDir, hash(`ov1|${CW}|${CH}|` + desc.join(';')) + '.png');
      if (!fs.existsSync(file)) {
        const cv = createCanvas(CW, CH); const ctx = cv.getContext('2d');
        for (const pt of ps) {
          const [ii, a] = pt.split(':'); const m = imgs.find(x => x.i === +ii);
          const im = await getImg(m.path);
          let tw = Math.round(m.width_frac * CW), th = Math.round(tw * im.height / im.width);
          if (Math.abs(tw - im.width) <= 1 && Math.abs(th - im.height) <= 1) { tw = im.width; th = im.height; }
          const lx = Math.round(m.x * CW - tw / 2), ty = Math.round(m.y * CH - th / 2);
          ctx.globalAlpha = +a / 255;
          if (tw === im.width && th === im.height) { ctx.imageSmoothingEnabled = false; ctx.drawImage(im, lx, ty); }
          else { ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(im, lx, ty, tw, th); }
        }
        fs.writeFileSync(file + '.tmp', await cv.encode('png')); fs.renameSync(file + '.tmp', file);
        newStates++;
      }
      ovList.push({ file, n: st.n });
    }
    log(`images: ${imgs.length} on ${new Set(imgs.map(m => m.z)).size} tracks -> ${ovList.length} overlay states (${newStates} new) (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    try { use(need.map(s => s.file).concat(ovList.map(o => o.file))); } catch { }
  }

  // ---------------------------------------------------------------- 3. sound
  const totalS = total / fps;
  const aud = [];
  for (const sg of segs) {
    if (!sg.voice) continue;
    const len = sg.n / fps, at = sg.f0 / fps, last = aud[aud.length - 1], vol = sg.gain ? Math.pow(10, sg.gain / 20) : 1;
    if (last && last.path === sg.voice && last.vol === vol && Math.abs(last.ss + last.len - sg.src) < 0.002 && Math.abs(last.at + last.len - at) < 0.002) { last.len += len; continue; }
    aud.push({ path: sg.voice, ss: sg.src, len, at, vol, fade: true });
  }
  if (plan.bgm) {
    const b = plan.bgm; let cur = 0; const spans = [];
    // segments: [{ f0, f1, ss }] = where the song is heard and from what second of the song (enters late, pauses, goes on)
    if (Array.isArray(b.segments) && b.segments.length) { const fo = Math.max(0, +(b.fade_out || 0)); for (const sgm of b.segments) { const a0 = Math.max(0, sgm.f0 | 0), a1 = Math.min(total, sgm.f1 | 0); if (a1 > a0) aud.push({ path: b.path, ss: +sgm.ss, len: (a1 - a0) / fps, at: a0 / fps, vol: +(sgm.volume ?? b.volume), fade: false, fadeOut: a1 === total && fo > 0 ? Math.min(fo, (a1 - a0) / fps) : 0 }); } }
    else {
    for (const m of (b.mute || []).filter(Boolean)) { spans.push([cur, m[0] | 0]); cur = m[1] | 0; }
    spans.push([cur, total]);
    // fade_out (s): the BGM fades over the last seconds of the video (rule: about 1.5 s); 0 / missing = cut at the end
    const fo = Math.max(0, +(b.fade_out || 0));
    for (const [a0, a1] of spans) if (a1 > a0) aud.push({ path: b.path, ss: +b.src_start + a0 / fps, len: (a1 - a0) / fps, at: a0 / fps, vol: +b.volume, fade: false, fadeOut: a1 === total && fo > 0 ? Math.min(fo, (a1 - a0) / fps) : 0 });
    }
  }
  for (const fx of (plan.sfx || []).filter(Boolean)) {
    let len = +(fx.length ?? fx.duration); const at = (fx.f0 | 0) / fps;
    if (at + len > totalS + 0.001) { warn.push(`音が終わりを ${(at + len - totalS).toFixed(2)} 秒越えるので切った: ${path.basename(fx.path)}`); len = totalS - at; }
    if (len > 0) aud.push({ path: fx.path, ss: 0, len, at, vol: +fx.volume, fade: false });
  }
  const mixWav = path.join(work, 'mix.wav');
  if (!aud.length) await runFF(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', N(totalS), '-c:a', 'pcm_f32le', mixWav]);
  else {
    const ain = [], afc = [];
    aud.forEach((a, k) => {
      const ap = local(a.path); if (!fs.existsSync(ap)) throw new Error('音がありません: ' + ap);
      const mono = mediaInfo(ap).ch === 1;
      ain.push('-ss', N(a.ss), '-t', N(a.len + 0.05), '-i', ap);
      const fd = (a.fade ? `,afade=t=in:d=0.002,afade=t=out:st=${N(a.len - 0.002)}:d=0.002` : '') + (a.fadeOut ? `,afade=t=out:st=${N(a.len - a.fadeOut)}:d=${N(a.fadeOut)}` : '');
      const dl = Math.round(a.at * 48000);
      afc.push(`[${k}:a]${mono ? 'pan=stereo|c0=c0|c1=c0,' : ''}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${N(a.len)},asetpts=PTS-STARTPTS${fd},volume=${N(a.vol)},adelay=${dl}S|${dl}S[a${k}]`);
    });
    afc.push(aud.map((_, k) => `[a${k}]`).join('') + `amix=inputs=${aud.length}:normalize=0:duration=longest:dropout_transition=0,apad=whole_dur=${N(totalS)},atrim=0:${N(totalS)}[out]`);
    const fcPath = path.join(work, 'mix_fc.txt'); fs.writeFileSync(fcPath, afc.join(';\n'));
    await runFF(['-loglevel', 'error', '-y', ...ain, '-filter_complex_script', fcPath, '-map', '[out]', '-c:a', 'pcm_f32le', mixWav]);
  }
  const lufs = opt.lufs ?? -14, maxPeak = opt.maxPeak ?? -1;
  const m0 = await measureLoudness(mixWav);
  let gain = lufs - m0.lufs, limit = maxPeak - 0.4, mA = m0;
  const master = path.join(work, 'master.wav'), aac = path.join(work, 'audio.m4a');
  const full = r0 === 0 && r1 === total;
  for (let it = 0; it < 4; it++) {
    const af = `volume=${N(gain)}dB,aresample=192000,alimiter=limit=${N(Math.pow(10, limit / 20))}:attack=1:release=60:level=0:latency=1,aresample=48000`;
    await runFF(['-loglevel', 'error', '-y', '-i', mixWav, '-af', af, '-c:a', 'pcm_f32le', master]);
    await runFF(['-loglevel', 'error', '-y', '-ss', N(r0 / fps), '-t', N((r1 - r0) / fps), '-i', master, '-c:a', 'aac', '-b:a', proxy ? '192k' : '320k', '-ar', '48000', aac]);
    mA = await measureLoudness(full ? aac : master);
    const okI = Math.abs(mA.lufs - lufs) <= 0.3, okP = mA.peak <= maxPeak;
    if (okI && okP) break;
    if (!okP) limit -= (mA.peak - maxPeak) + 0.2;
    if (!okI) gain += lufs - mA.lufs;
  }
  if (mA.peak > maxPeak) warn.push(`True Peak が ${maxPeak} dBTP を超えたまま: ${mA.peak}`);
  log(`sound: ${aud.length} pieces, mix ${m0.lufs.toFixed(1)} LUFS -> ${mA.lufs.toFixed(1)} LUFS, true peak ${mA.peak.toFixed(1)} dBTP (${((Date.now() - t0) / 1000).toFixed(0)} s)`);

  // ---------------------------------------------------------------- 4. picture
  const ff = (p) => p.replace(/\\/g, '/').replace(/'/g, "'\\''");
  // whole shots, then cut by frame number: concat "inpoint" on the AVI clips started 2 frames early
  let lst = 'ffconcat version 1.0\n';
  for (const sg of need) lst += `file '${ff(sg.file)}'\n`;
  const lstPath = path.join(work, 'shots.ffconcat'); fs.writeFileSync(lstPath, lst);
  // 2026-12-07: a render read the shot clips only up to ~1880 of 1996 frames (one clip could not be read at that
  // moment); the overlay kept the length, so the last picture froze for 4 s and nothing warned. Count first.
  {
    const crc0 = await runFF(['-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', lstPath, '-map', '0:v', '-c', 'copy', '-f', 'framecrc', '-'], { stdout: true });
    const got = crc0.split(/\r?\n/).filter(l => /^\s*0,/.test(l)).length, want = need.reduce((a, s) => a + s.n, 0);
    if (got < want) throw new Error(`カットのクリップを全部読めない: ${got} / ${want} フレーム（_render\\kobo\\shots_* の読み込み失敗。もう一度書き出す）`);
  }
  const vin = ['-f', 'concat', '-safe', '0', '-i', lstPath];
  const off = r0 - need[0].f0;
  let fc = `[0:v]setpts=N/(${fps}*TB)` + (off > 0 || r1 < need[need.length - 1].f0 + need[need.length - 1].n ? `,trim=start_frame=${off}:end_frame=${off + r1 - r0},setpts=N/(${fps}*TB)` : '') + `,format=yuv420p[bv]`;
  if (ovList.length) {
    let ol = 'ffconcat version 1.0\n';
    for (const o of ovList) ol += `file '${ff(o.file)}'\noption framerate ${fps}\nduration ${N(o.n / fps)}\n`;
    ol += `file '${ff(ovList[ovList.length - 1].file)}'\noption framerate ${fps}\n`;
    const olPath = path.join(work, 'overlay.ffconcat'); fs.writeFileSync(olPath, ol);
    vin.push('-f', 'concat', '-safe', '0', '-i', olPath);
    fc += `;[1:v]fps=${fps}:round=near,scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[ov];[bv][ov]overlay=0:0:format=yuv420:eof_action=repeat:shortest=0[v]`;
  } else fc = fc.replace(/\[bv\]$/, '[v]');
  const aIdx = ovList.length ? 2 : 1;
  const dur = (r1 - r0) / fps;
  const mbps = proxy ? 5 : (opt.mbps || Math.min(60, Math.floor(0.9 * 480 * 8.388608 / dur - 0.4)));
  const encName = opt.encoder || (proxy ? 'x264fast' : 'x264');
  let enc;
  if (encName === 'qsv' && hasEncoder('h264_qsv')) enc = ['-c:v', 'h264_qsv', '-preset', 'veryslow', '-b:v', `${mbps}M`, '-maxrate', `${Math.round(mbps * 1.5)}M`, '-bufsize', `${mbps * 2}M`, '-pix_fmt', 'nv12'];
  else if (encName === 'videotoolbox' && hasEncoder('h264_videotoolbox')) enc = ['-c:v', 'h264_videotoolbox', '-b:v', `${mbps}M`, '-maxrate', `${Math.round(mbps * 1.5)}M`, '-pix_fmt', 'yuv420p'];
  else if (encName === 'x264fast') enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p'];
  else enc = ['-c:v', 'libx264', '-preset', opt.preset || 'medium', '-crf', String(opt.crf ?? 14), '-maxrate', `${mbps}M`, '-bufsize', `${mbps * 2}M`, '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
  enc.push('-g', String(fps), '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv');
  const fcPath = path.join(work, 'video_fc.txt'); fs.writeFileSync(fcPath, fc);
  const tmpOut = path.join(path.dirname(out), `tmp_kobo_${crypto.randomBytes(4).toString('hex')}.mp4`);
  let lastPct = -1;
  const encErr = await runFF(['-y', ...vin, '-i', aac, '-filter_complex_script', fcPath, '-map', '[v]', '-map', `${aIdx}:a`, '-frames:v', String(r1 - r0), '-r', String(fps), ...enc, '-c:a', 'copy', '-movflags', '+faststart', tmpOut], {
    onLine: (l) => { const m = l.match(/frame=\s*(\d+)/); if (m) { const pct = Math.floor(100 * +m[1] / (r1 - r0) / 10) * 10; if (pct !== lastPct) { lastPct = pct; log(`encode ${pct}%`); } } }
  });
  fs.renameSync(tmpOut, out);
  const readErr = String(encErr || '').split(/\r?\n/).filter(l => /Impossible to open|Error while|error reading|Invalid data|corrupt/i.test(l));
  if (readErr.length) warn.push(`書き出し中に読み込みエラー（映像が途中で止まっていないか確かめる）: ${readErr.slice(0, 3).join(' | ')}`);

  // ---------------------------------------------------------------- 5. verify
  // count packets (one per frame) without decoding: framecrc of a stream copy, on stdout
  const crc = await runFF(['-loglevel', 'error', '-i', out, '-map', '0:v', '-c', 'copy', '-f', 'framecrc', '-'], { stdout: true });
  const frames = crc.split(/\r?\n/).filter(l => /^\s*0,/.test(l)).length;
  if (frames !== r1 - r0) warn.push(`フレーム数 ${frames}（計画 ${r1 - r0}）`);
  // what the next version cannot use (older versions' clips and overlays) goes now; only after a good whole render
  if (whole && frames === r1 - r0 && opt.keepCache !== true) {
    try { const ps = pruneSuperseded(rc); if (ps.removed) log(`cache: ${ps.removed} files of older versions removed (${gb(ps.bytes)})`); }
    catch (e) { warn.push('古い版の中間ファイルの片付けに失敗（書き出しには影響なし）: ' + e.message); }
  }
  const size = fs.statSync(out).size / 1048576;
  const report = { out, frames, seconds: +(frames / fps).toFixed(3), width: CW, height: CH, mbps, encoder: enc[1], lufs: mA.lufs, truePeak: mA.peak, sizeMB: +size.toFixed(1), elapsedS: Math.round((Date.now() - t0) / 1000), warnings: warn };
  fs.writeFileSync(path.join(work, 'report.json'), JSON.stringify(report, null, 1));
  log(`${path.basename(out)}: ${frames} frames, ${CW}x${CH}, ${enc[1]}, ${size.toFixed(1)} MB, ${mA.lufs.toFixed(1)} LUFS / ${mA.peak.toFixed(1)} dBTP, ${report.elapsedS} s`);
  for (const w of warn) log('  ! ' + w);
  return report;
}
