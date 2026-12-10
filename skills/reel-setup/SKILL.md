---
name: reel-setup
description: リール工房を初めて使うとき、または書き出し・文字起こし・テロップ・効果音がうまく動かないときに使う。準備の確認（kobo_doctor）と、足りないものの一括インストール（kobo_setup）。
---

# 準備の確認と初期設定

1. `kobo_doctor` を呼ぶ。○ と × の一覧が返る。
2. × があれば、使う人に一言（何を入れるか・時間の目安）伝えてから `kobo_setup` を呼ぶ。裏で動くので `kobo_job` で進み具合を見る。
   - テロップのフォント（Noto Sans JP・Noto Serif JP・M PLUS Rounded 1c。無料の OFL）: 数十秒。
   - 効果音（効果音ラボの標準 33 個。音源は配っていないので、このパソコンで効果音ラボから取ってくる）: 1〜2 分。
   - 文字起こし（whisper.cpp と、モデル約 830MB）: 回線によって 5〜20 分。Mac は Homebrew が要る（無ければ https://brew.sh/ を案内）。
   - 一部だけなら `only: ["fonts"]` など。
3. 終わったらもう一度 `kobo_doctor` で全部 ○ を確かめて、パソコンに詳しくない人にも分かる言葉で報告する。

## よくあること
- **MCP の道具（kobo_*）が見えない**: この作業フォルダの `.mcp.json` に reel-kobo が書かれているか、Claude Code を開き直したかを確かめる。CLI（`npx reel-kobo doctor`）でも同じことが見られる。
- **ffmpeg が無い**: リール工房のフォルダで `npm install` をやり直す。npm が取り込み処理を止めたときは `npm rebuild ffmpeg-static`。
- **参考動画の文字が読めない（Windows）**: 設定 → 時刻と言語 → 言語に「日本語」を入れる（OCR は Windows 内蔵）。
- **whisper が落ちる**: モデルのパスに日本語が入っていると落ちる。setup はユーザー名が日本語のときは「パブリック」のユーザーフォルダ（%PUBLIC%）の reel-kobo\whisper に置く。
- 効果音ラボのほかの音を足す: `kobo_setup` の `sfx_names`（例 `["decision5", "ビシッとツッコミ2"]`）。
