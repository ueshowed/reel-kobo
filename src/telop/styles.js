// Shipped telop styles (styles.json) expanded to full drawing styles; user styles in ~/.reel-kobo/styles.json override them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeDir } from '../knowledge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const STOPS = {
  fire: [[0, '#FFB04A'], [0.40, '#FF6A1A'], [0.72, '#D22A0A'], [1, '#6E0A02']],
  sky: [[0, '#7FE0FF'], [0.40, '#2FA8F5'], [0.72, '#1462C8'], [1, '#0A2C72']],
  mono: [[0, '#FFFFFF'], [0.47, '#FFFFFF'], [0.53, '#E6E6E6'], [1, '#A8A8A8']],
  shu: [[0, '#FF6A4A'], [0.40, '#E03A1E'], [0.72, '#A81E10'], [1, '#5A0A04']]
};
const GLOSS_TOP = [[0, 0.42], [0.22, 0.12], [0.32, 0], [1, 0]];
const DROP = [{ color: '#000000', alpha: 0.65, blur: 0.025, dx: 0, dy: 0.05 }];
const HARD = [{ color: '#000000', alpha: 0.7, blur: 0.03, dx: 0.03, dy: 0.05 }];
const glow = (c, a, k = 1) => [{ color: c, alpha: a, blur: 0.14 * k }, { color: c, alpha: a, blur: 0.05 * k }];

// shorthand { base, size, stroke, stroke_width, stops, glow | drop | hard, gloss } -> outline style
export function expand(s) {
  if (s.kind || !s.base) return { ...s };
  const stops = typeof s.stops === 'string' ? STOPS[s.stops] : s.stops;
  const shadows = s.shadows || (s.glow ? glow(...s.glow) : s.drop ? DROP : s.hard ? HARD : []);
  const o = {
    kind: 'outline', font: s.font || s.base, size: s.size, tracking: s.tracking ?? 0, max_width: s.max_width ?? 0.94, line_gap: s.line_gap ?? 0.24,
    stroke: s.stroke, stroke_width: s.stroke_width, outer: s.outer || s.stroke, outer_width: s.outer_width ?? 0, split: 0.5,
    stops, shadows, shadow_alpha: 0, close_holes: s.close_holes ?? 0.03, note: s.note
  };
  if (s.gloss) o.gloss = s.gloss === 'top' ? GLOSS_TOP : s.gloss;
  if (s.slant) o.slant = s.slant;
  // 2026-12-06: keep per-word colors (university colors) on styles built from a base (shibou v14 found they were dropped)
  if (s.word_colors) o.word_colors = s.word_colors;
  if (s.word_edge != null) o.word_edge = s.word_edge;
  return o;
}
export function loadStyles() {
  const read = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); } catch { return {}; } };
  const all = { ...read(path.join(here, 'styles.json')), ...read(path.join(homeDir(), 'styles.json')) };
  delete all._about;
  const out = {}; for (const [k, v] of Object.entries(all)) out[k] = expand(v);
  return out;
}
