# リール工房（reel-kobo）

大学メディアの縦型リール（Instagram リール・TikTok）を、AI と一緒に作るための道具箱です。

- **編集のルールが最初から入っている**: テロップの形と出だし、声の切り方、効果音と BGM、書き出しの規定、納品前のチェック、動画の型（街頭インタビュー・カメラを渡す企画・写ルンです企画・参考の完全再現・AI 動画・PV・サービス紹介）。実際の編集で受けた指摘と、参考アカウントの実測から作ったものです。
- **指摘を受けるたびに育つ**: AI は直しを言われたら記録し、たまった指摘を「ルール」にします（あなたが承認したものだけ）。次からは言わなくても守ります。
- **どの AI からも使える**: MCP サーバーなので、Claude Code・Claude デスクトップ・Cursor など MCP に対応した AI から同じルールで使えます。

- **CapCut なしで書き出せる**: カット・テロップ PNG・音を書いた計画 JSON（CapCut のタイムラインと同じ形）から、4K・H.264・30fps・-14 LUFS／-1 dBTP の mp4 を作ります。置き方は CapCut と同じ計算で、CapCut の書き出しとコマ単位で照合済みです。拡大は lanczos、変換は x264 なので、CapCut より細部が残ります。

- **質の高いテロップを作れる**: 編集チームが判定を重ねて決めた形（白の字幕・聞き手の黄・前向きなオチのつや明朝・やらかしの青・怖い・熱い・爽やか・事実・和・かわいい・大きい掛け声のメタリック、肩書きの箱、質問帯、答えの白帯）と、動き 10 種類（pop・stamp・choko・slam・glitch・slow・wipe・type・fade・shine）。文言の規定（句読点・16 字・2 行・全角英数・最上級・0.7 秒・8 字/秒）も確かめます。

- **参考動画を数字にして、近づける**: 参考のリールから、カット（1 コマ単位）・テロップ（出る・消えるフレーム、位置、大きさ、塗りと縁の色、入り方、出だしの音）・音量を読み取ります。参考のテロップから同じ見た目の形を作り、作った動画と参考を同じ物差しで比べて「どこが違うか」を数字で出します。

- **構成メモから計画を作る**: AI は「どの秒を使うか・どんなテロップか」だけを書き、切る位置（声の前後の余白、語の途中で切らない）、間の詰め、テロップの出だし（声の頭の 5 フレーム前）と終わり、効果音の間隔、声と BGM の音量は道具が規定どおりに決めます。できた計画は声とテロップを突き合わせ、「言い切る前に切ったカット」「テロップと声のずれ」「テロップの無い発言」を先に出します。

- **確認画面**: ブラウザで計画を開き、下絵の動画の上にテロップを重ねて再生。テロップの文字・形・動きをその場で直す・足す（形は実物の見本から選ぶ）、プレビューでドラッグして位置を、タイムラインで出だし・終わりを直す（カットの頭・再生位置・ほかのテロップの端に吸い付く）、Delete で消して「元に戻す」、右クリックのメニュー、インスタの UI が重なる所の目安、書き出しの進み具合。何も選んでいないときはテロップの一覧から探して選べ、タイムラインの高さは境目をドラッグで変えられます（次回も覚えます）。アイコンは 1 つの作りにそろえ、狭い画面ではボタンがアイコンだけになります。保存は新しい版の名前で、4K の書き出しも画面から。`?` でショートカットの一覧。

> 第 1〜3 段階（知識とルール、指摘の学習、書き出しエンジン、テロップ、参考の読み取りと比較、構成メモからの計画、確認画面）がそろいました。残りは `設計.md` の「まだ」。

## 入れ方

Node.js 22 以上が必要です（Windows / Mac）。

**Claude Code**
```
claude mcp add reel-kobo -- npx -y reel-kobo mcp
```

**Claude デスクトップ・Cursor など**（設定の `mcpServers` に追加）
```json
{
  "mcpServers": {
    "reel-kobo": { "command": "npx", "args": ["-y", "reel-kobo", "mcp"] }
  }
}
```

### いま（非公開リポジトリの間）の入れ方

リポジトリに招待されたアカウントで、次のようにします（Windows / Mac 共通。Node.js 20 以上と Git が要ります）。

```
git clone https://github.com/ueshowed/reel-kobo.git
cd reel-kobo
npm install
npx reel-kobo fonts            # テロップのフォント（無料の OFL）
claude mcp add reel-kobo -- node "<reel-kobo のフォルダ>/bin/reel-kobo.js" mcp
```

更新は `git pull` と `npm install`。文字起こしを使うときは、下の「whisper.cpp」の設定もします。

## 使い方

AI に「インタビューのリールを作る」のように頼むと、AI が最初に `kobo_guide` を呼んでルールを読みます。

| 道具 | すること |
|---|---|
| `kobo_guide` | 作業の前に読むガイド（型の構成・必須ルール・まだルールにしていない指摘・納品前チェック） |
| `kobo_rules` | 分野・型・言葉でルールを探す |
| `kobo_read` | 知識の文書を読む |
| `kobo_feedback` | 直し・指摘を記録（前にも言われたか、既にあるルールに当たるかを返す） |
| `kobo_learn` | たまった指摘をルールにする候補の一覧 |
| `kobo_add_rule` | 承認したルールを登録 |
| `kobo_close_feedback` | ルールにしない指摘を閉じる |
| `kobo_share` | 自分で育てたルールを共有用に書き出す |
| `kobo_precheck` | 見せる前の先回りチェック（声の切れ目・フィラーと言い直し・BGM・効果音・寄り引き・この案件の未解決の指摘）。CLI は `reel-kobo precheck <計画.json>` |
| `kobo_render` | 計画 JSON を mp4 に書き出す（裏で動く） |
| `kobo_job` | 書き出しの進み具合と結果 |
| `kobo_telop_styles` | テロップの形の一覧と用途 |
| `kobo_make_telops` | テロップ PNG と動きのコマを作り、計画の images にそのまま入れられる形で返す（文言の警告つき） |
| `kobo_fonts` | テロップのフォント（Noto Sans JP・Noto Serif JP・M PLUS Rounded 1c、OFL）を入れる |
| `kobo_editor` | 確認画面を立ち上げて URL を返す |
| `kobo_build_plan` | 構成メモ（knowledge/storyboard.md）から計画を作り、声とテロップを突き合わせる（裏で動く） |
| `kobo_analyze_reference` | 参考動画を読み取る（カット・テロップ・音。文字は OS の OCR） |
| `kobo_reference_style` | 参考のテロップから同じ見た目の形を作り、並べた比較画像を出す |
| `kobo_compare_reference` | 作った動画と参考を比べる（テンポ・テロップの位置と大きさと時間・動き・音・音量） |

コマンドでも使えます: `npx reel-kobo guide interview`、`npx reel-kobo rules 出だし`、`npx reel-kobo feedback "テロップが遅い"`、`npx reel-kobo render 計画.json [--from 0 --to 90] [--proxy] [--encoder x264|qsv|videotoolbox]`、`npx reel-kobo telop --style br --text "めちゃくちゃ楽しい" --anim slam+shine`、`npx reel-kobo styles`、`npx reel-kobo fonts`、`npx reel-kobo reference 参考.mp4`、`npx reel-kobo refstyle reference.json 5 --text "正しい文字"`、`npx reel-kobo compare 作った.mp4 reference.json`、`npx reel-kobo build 構成.json --render`、`npx reel-kobo editor --root 案件のフォルダ`（http://127.0.0.1:8765/）。

テロップのフォントは、`REEL_KOBO_FONTS`（フォルダ、複数は区切り文字で）→ `~/.reel-kobo/fonts` → OS のフォントフォルダの順に探します。無ければ `npx reel-kobo fonts` で Google Fonts の公式リポジトリから入れます。自分の形は `~/.reel-kobo/styles.json` に同じ書き方で足せます（同じキーなら上書き）。

文字起こしは whisper.cpp を使います。`~/.reel-kobo/config.json` に `{ "whisper": { "cli": "whisper-cli のパス", "model": "ggml-large-v3-turbo-q8_0.bin のパス" }, "sfx_dirs": ["効果音のフォルダ"] }` を書いてください（モデルは英字だけのパスに置く）。Mac は `brew install whisper-cpp` で入ります。結果は素材の横の `_analysis/<名前>/whisper.json` に残し、2 回目からは使い回します。

ffmpeg は `ffmpeg-static` が自動で入れます。npm が取り込み処理を止めたときは `npm install-scripts approve ffmpeg-static` → `npm rebuild ffmpeg-static`、または ffmpeg を入れて PATH に通すか、`REEL_KOBO_FFMPEG` に場所を書いてください。書き出しの途中のファイルは、案件フォルダの `_render/kobo/` に置きます（いつ消しても大丈夫です）。

## あなたのデータ

指摘と自分のルールは、あなたのパソコンの `~/.reel-kobo/` にだけ保存されます（`REEL_KOBO_HOME` で変えられます）。外へは送りません。
皆に効くルールができたら、`kobo_share` で書き出したファイルを、このリポジトリへの提案（プルリクエスト）に添えてください。取り込まれると、全員のアプリに入ります。

## 開発

```
npm install
npm run build:rules      # knowledge/_parts → knowledge/rules.json
npm run lint:privacy     # 配ってはいけないもの（パス・メール・ドライブのリンク・非公開の名前）が無いか
npm test
```

## ライセンス

MIT。効果音（効果音ラボ）・市販フォントは同梱していません。
