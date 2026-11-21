# 構成メモ（storyboard）の書き方

AI が決めるのは「何を使うか」だけ。秒の細かい合わせ（切る位置、間、テロップの出だし、音量）は `kobo_build_plan` が規定どおりに決めるので、ここには書かない。

```json
{
  "fps": 30,
  "sources": { "A": "素材の動画のフルパス", "B": { "video": "動画", "voice": "別に録った音声", "lag": 0.42 } },
  "framings": { "W": { "s": 1.0, "cx": 0.5, "cy": 0.5 }, "C": { "s": 1.5, "cx": 0.47, "cy": 0.43 } },
  "cuts": [
    { "src": "A", "in": 190.44, "out": 192.54, "framing": "W", "note": "みんなが金持ちなので" },
    { "src": "A", "in": 192.78, "out": 194.92, "framing": "C", "jet": false },
    { "src": "A", "in": 324.5, "out": 325.4, "framing": "W", "mute": true, "note": "余韻" }
  ],
  "telops": [
    { "text": "みんなが\n金持ちなので", "style": "a", "cut": 0 },
    { "text": "レストランが\nめちゃくちゃ高いです", "style": "kr", "cut": 1, "sfx": ["tsukkomi-1", 0.3] },
    { "text": "怖いサークル", "style": "fd", "cut": 3, "anim": "glitch", "at": 264.1 }
  ],
  "overlays": [ { "text": "聞き手\n2年", "style": "title_l", "from": 0, "to": 2, "x": 0.22, "y": 0.2 } ],
  "bgm": { "path": "曲のフルパス", "start": 26.38, "lufs": -30 },
  "open_sfx": ["hyoushigi1", 0.5],
  "caption_y": 0.55,
  "jet_gap": 0.2,
  "out_dir": "テロップ PNG と声の wav を置くフォルダ"
}
```

- **cuts**: `in` / `out` は素材の秒で、だいたいでよい（話し始め・話し終わりに道具が寄せる）。言い直しやフィラーを除くときは、カットを分けて書く。
  - `jet: false`: 間を詰めない（間を見せたいとき）。
  - `exact: true`: 寄せない（音楽に合わせた切り替えなど）。
  - `mute: true`: 声を入れない。
- **telops**: 文言は発話どおり（句読点なし、16 字・2 行まで）。`style` は役割で選ぶ（`kobo_telop_styles` と styles/telop-quality.md）。出だしは道具が文字起こしと声の音量から決める。
  - `cut`: どのカットの言葉か。
  - `at`: 素材の秒で、言葉の頭の近く。見つからないときだけ書く。
  - `until`: 普通は次のテロップまで出ている。ある場所までにしたいときは、そのカットの番号を書く。
  - `anim`: 動き。`sfx`: 効果音。どちらも山場だけに付ける。
- **overlays**: 肩書き・質問帯など、カットをまたいで出し続けるもの。`from` から `to` の手前のカットまで出す。`png` で画像そのものも置ける。
- **sfx の名前**: 効果音ラボのファイル名（`decision22`、`hyoushigi1` など）。`~/.reel-kobo/config.json` の `sfx_dirs` か環境変数 `REEL_KOBO_SFX` のフォルダから探す。
- 作った後の確認: `kobo_build_plan` は、声とテロップの突き合わせ（言い切る前に切ったカット、テロップと声のずれ、テロップの無い発言、言葉の無い声）も返す。「?」の付いた行は全部、耳か画で確かめる。
