// Voice <-> telop check on a built plan, before anyone watches it:
//   - a telop whose words are not what is heard while it is on (cut off, or never said)
//   - speech that no telop covers
//   - a cut that ends (or starts) while the speaker is still talking: the sentence may be cut off
//   - voice with no words in the transcript (a filler? a word whisper skipped?)
const norm = (s) => String(s || '').replace(/[\s\n、。,.!?！？「」『』（）()・…ー〜～]/g, '');
function grams(s) { const g = new Set(); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); if (s.length === 1) g.add(s); return g; }
const contained = (shown, heard) => { const A = grams(shown), B = grams(heard); if (!A.size) return 1; let n = 0; for (const x of A) if (B.has(x)) n++; return n / A.size; };
const LATE = 0.15;   // whisper token times run ~0.1-0.2 s late

export function voiceCheck(built, sb) {
  const { pieces, sources: S, report } = built; const fps = sb.fps || 30;
  const out = [];
  const tokensIn = (src, a, b) => S[src].tokens.filter(k => k.t - LATE >= a - 0.05 && k.t - LATE < b).map(k => k.text).join('');
  const sec = (f) => (f / fps).toFixed(2) + ' s';
  // 1. each caption vs what is heard while it is on
  for (const t of report.telops) {
    let heard = '';
    for (const p of pieces) { const o0 = Math.max(p.f0, t.f0), o1 = Math.min(p.f0 + p.n, t.f1); if (o1 <= o0 || p.mute) continue; heard += tokensIn(p.src, p.a + (o0 - p.f0) / fps, p.a + (o1 - p.f0) / fps); }
    const c = contained(norm(String(t.text).split('|')[0].replace(/<\/?[a-z]+>/g, '')), norm(heard));   // "|" = translation line (dual)
    if (!norm(heard)) out.push({ kind: 'telop-without-voice', at: sec(t.f0), text: t.text, msg: 'テロップが出ている間に言葉が聞こえない（切れている? 文字起こしの漏れ?）' });
    else if (c < 0.5) out.push({ kind: 'telop-mismatch', at: sec(t.f0), text: t.text, heard: norm(heard), msg: `テロップと声が合わない（一致 ${(c * 100).toFixed(0)}%）` });
  }
  // 2. speech that no telop covers, and 4. voice without words
  for (const p of pieces) {
    if (p.mute) continue; const s = S[p.src];
    for (const [x, y] of s.isl) {
      const a = Math.max(p.a, x / 100), b = Math.min(p.b, y / 100); if (b - a < 0.25) continue;
      const fa = p.f0 + Math.round((a - p.a) * fps), fb = p.f0 + Math.round((b - p.a) * fps);
      const words = tokensIn(p.src, a, b);
      if (!p.noTelop && !report.telops.some(t => t.f0 < fb && t.f1 > fa)) out.push({ kind: 'voice-without-telop', at: sec(fa), heard: words, msg: '話しているのにテロップが無い' });
      if (!norm(words) && s.tokens.length) out.push({ kind: 'voice-without-words', at: sec(fa), seconds: +(b - a).toFixed(2), msg: '声があるのに文字起こしに言葉が無い（つなぎ言葉? 残すか切るか耳で確かめる）' });
    }
  }
  // 3. cut ends / starts while the speaker goes on. Not reported: the next (previous) cut carries on from about the
  // same second of the same source (the sentence continues there), or what was cut is a filler.
  const FILLER = /^(なんか|えー?と?|えっと|あの|あのー|その|まあ|うーん|ん+|え+)/;
  const cuts = [...new Set(pieces.map(p => p.cut))];
  for (const ci of cuts) {
    const ps = pieces.filter(p => p.cut === ci), s = S[ps[0].src], last = ps[ps.length - 1], first = ps[0];
    const nextCut = pieces.find(p => p.cut === ci + 1), prevCut = [...pieces].reverse().find(p => p.cut === ci - 1);
    const nx = s.isl.find(([x]) => x / 100 >= last.b - 0.02);
    const goesOn = nextCut && nextCut.src === last.src && nextCut.a >= last.b - 0.1 && nextCut.a <= last.b + 1.5;
    if (nx && nx[0] / 100 - last.b < 0.3 && !goesOn) {
      const w = tokensIn(last.src, nx[0] / 100, nx[0] / 100 + 1.2);
      if (norm(w) && !FILLER.test(norm(w))) out.push({ kind: 'cut-ends-mid-speech', at: sec(last.f0 + last.n), heard_after: w, msg: `カットの直後も話している（${((nx[0] / 100 - last.b) * 1000).toFixed(0)} ms 後に「${w}」）: 言い切る前に切っていないか（わざと切ったのならよい）` });
    }
    const pv = [...s.isl].reverse().find(([, y]) => y / 100 <= first.a + 0.02);
    const camePrev = prevCut && prevCut.src === first.src && prevCut.b <= first.a + 0.1 && prevCut.b >= first.a - 1.5;
    if (pv && first.a - pv[1] / 100 < 0.3 && !camePrev) {
      const w = tokensIn(first.src, pv[1] / 100 - 1.2, pv[1] / 100);
      const tail = norm(w).slice(-3);
      if (norm(w) && !FILLER.test(tail) && !/(なんか|えっと|あの|まあ)$/.test(norm(w))) out.push({ kind: 'cut-starts-mid-speech', at: sec(first.f0), heard_before: w, msg: `カットの直前まで話している（「${w}」）: 文の頭が欠けていないか` });
    }
  }
  return out;
}
