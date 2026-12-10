// Telop text rules (knowledge/rules/telop.md): no 、。…, 〜 -> ー, 16 chars a line, 2 lines, half-width digits and
// letters, no superlatives / absolutes unless the speaker said them, at least 0.7 s on screen, 8 chars a second.
export function lintTelop(text, { f0, f1, fps = 30 } = {}) {
  const w = [];
  const t = String(text).split('|')[0].replace(/<\/?[a-z]+>/g, '').replace(/[{}]/g, '');   // <red>..</red> = colored word   // after "|" = translation line of a dual caption / flag of a tag
  const lines = t.split('\n');
  if (/[、。…]/.test(t)) w.push('句読点（、。）と「…」は使わない');
  if (/[〜～]/.test(t)) w.push('「〜」は「ー」にする');
  if (/[０-９Ａ-Ｚａ-ｚ]/.test(t)) w.push('全角の英数字は半角にする');
  if (lines.length > 2) w.push(`${lines.length} 行（2 行まで）`);
  for (const l of lines) if ([...l].length > 16) w.push(`1 行 ${[...l].length} 字（16 字まで）: ${l}`);
  const sup = t.match(/最高|最強|No\.?1|ナンバーワン|世界一|日本一|絶対/i);
  if (sup) w.push(`最上級・断定「${sup[0]}」（本人の発言そのままなら報告に書く）`);
  if (f0 != null && f1 != null) {
    const sec = (f1 - f0) / fps; const n = [...t.replace(/\s/g, '')].length;
    if (sec < 0.7) w.push(`表示 ${sec.toFixed(2)} 秒（0.7 秒以上）`);
    if (sec > 0 && n / sec > 8) w.push(`${(n / sec).toFixed(1)} 字/秒（8 字/秒まで。文言は変えず、次のテロップまで残す）`);
  }
  return w;
}
