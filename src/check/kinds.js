// Which kind of check a piece of feedback belongs to. Used by precheck (to say which past feedback the machine now
// looks at) and by learn (feedback of a kind no machine checks yet = a candidate for a new check).
// machine: true = precheck / Check-All measure it; false = eyes and ears only (for now).
export const KIND_LABEL = {
  'voice-edge': { label: '声の切れ目（語頭・語尾の欠け）', machine: true, where: 'precheck: 声の切れ目' },
  'filler': { label: 'フィラー・言い直し', machine: true, where: 'precheck: フィラー・言い直し' },
  'pause': { label: '間・テンポ', machine: true, where: 'Check-All: 0.2 秒以上の無音' },
  'bgm': { label: 'BGM（音量・入り・ループ・途切れ）', machine: true, where: 'precheck: BGM' },
  'sfx': { label: '効果音（数・間隔・音源）', machine: true, where: 'precheck: 効果音' },
  'face': { label: 'テロップと顔', machine: true, where: 'Check-All: 顔の検出' },
  'telop-timing': { label: 'テロップの出だし', machine: true, where: 'Check-All: 字幕の出だし' },
  'telop-text': { label: 'テロップの文字の規定', machine: true, where: 'Check-All: 句読点・字数・行数' },
  'zoom': { label: '寄り・引き', machine: true, where: 'precheck: 画' },
  'loudness': { label: '全体の音量・書き出し', machine: true, where: 'Check-All: LUFS・TP・フレーム数' },
  'beat-cut': { label: '音はめ（曲の拍とカット・切り替え）', machine: false },
  'unneeded': { label: '要らない発言・シーン（話の筋）', machine: false },
  'telop-look': { label: 'テロップの見た目（書体・色・フチ）', machine: true, where: 'precheck: テロップの形（実物の判定でダメになった形・長すぎる強調）。書体や色の細かい好みは目で' },
  'telop-place': { label: 'テロップの位置・大きさ', machine: false },
  'structure': { label: '構成・順番・タイトル', machine: false },
};

const RX = [
  ['voice-edge', /(欠け|途切れ|収録|声が入って|音声が入って|切れてる|切れている|から入る|まで入れ)/],
  ['filler', /(フィラー|言い直し|言い間違い|えっと|なんか|あの)/],
  ['pause', /(間延び|間が|テンポ|ジェットカット|空きすぎ)/],
  ['bgm', /(BGM|ＢＧＭ|曲|音楽)/i],
  ['beat-cut', /(音はめ|音ハメ)/],
  ['sfx', /効果音/],
  ['face', /(?<!笑)顔/],
  ['telop-timing', /(テロップ|字幕).*(タイミング|遅い|早い|冒頭|頭に)|出だし/],
  ['zoom', /(寄り|引き|ズーム|スケール|画角|アップ)/],
  ['loudness', /(音量|音が小さ|声が小さ|LUFS)/],
  ['unneeded', /(カット|消し|消す|いらない|要らない|削除)/],
  ['telop-look', /(フォント|書体|フチ|縁|色|高級感|チープ|光彩|グラデ)/],
  ['telop-place', /(位置|大きく|小さく|真ん中|上に|下に|中央)/],
  ['structure', /(構成|順番|流れ|タイトル|肩書き|締め)/],
];

export function kindsOf(text) {
  const t = String(text || '');
  return RX.filter(([, rx]) => rx.test(t)).map(([k]) => k);
}
