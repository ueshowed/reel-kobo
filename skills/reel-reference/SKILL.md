---
name: reel-reference
description: 参考動画（お手本のリール）と同じ雰囲気・テンポ・テロップ・音で作りたいとき（完全再現）に使う。参考を数値にして、作った動画と 1 対 1 で比べる。
---

# 参考の完全再現

先に `kobo_read types/reference.md` を読む。

1. **読む**: `kobo_analyze_reference`（video に参考のパス。曲が分かれば bgm に候補のフォルダ）→ `kobo_job`（1 分の参考で 3〜4 分）。summary.md・telops.png・shots.png を見て、OCR の読み違いを直す。
2. **素材に当てる**（参考が手元の素材から作られているとき）: `kobo_reference_map`（各カットが素材の何秒・どの寄りか）。
3. **雛形**: `kobo_reference_template` → 構成メモの雛形。テロップの文言を telops.png で直す。
4. **テロップの見た目**: `kobo_reference_style`（参考のテロップの番号と正しい文字）で同じ見た目の形を作り、並べた比較画像で確かめる。気に入ったら save でキーを付ける。
5. **作る**: `/reel-edit` の流れ（kobo_build_plan → kobo_precheck → kobo_render。確認は 1080x1920 で速く）。
6. **比べる**: `kobo_compare_reference`（作った動画と reference.json）→ compare.md と比較画像 2 枚。違う所を直して 5〜6 を繰り返す。わざと変えた所は報告に書く。

- まねるのは編集の形だけ。参考の画・声・歌詞は使わない。
- 参考が自分たちの過去の納品物のことがある。先に `出力/` の過去の版と比べる。
