// OCR through the OS (Windows.Media.Ocr / macOS Vision). Returns null when it is not available.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export function ocrImages(files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-ocr-'));
  const list = path.join(tmp, 'list.txt'), out = path.join(tmp, 'out.json');
  fs.writeFileSync(list, files.join('\n'), 'utf8');
  let r;
  if (process.platform === 'win32') r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'ocr-win.ps1'), '-List', list, '-Out', out], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 });
  else if (process.platform === 'darwin') r = spawnSync('osascript', ['-l', 'JavaScript', path.join(here, 'ocr-mac.js'), list, out], { encoding: 'utf8', maxBuffer: 1 << 26 });
  else return { ok: false, error: 'この OS の OCR にはまだ対応していません' };
  try {
    if (r.status !== 0 || !fs.existsSync(out)) return { ok: false, error: (r.stderr || r.stdout || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' | ') || 'OCR failed' };
    return { ok: true, results: JSON.parse(fs.readFileSync(out, 'utf8').replace(/^﻿/, '')) };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
