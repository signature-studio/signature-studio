# 設定ウィンドウ（F10）の縁と言語 de・es（Refs #3236）

## 今回の実測と変更

GitHub Actions の worker（試行 17、開始時の HEAD `750ecc5e6273`）で、キャッシュ済みのエンジンと現行のアプリを使い、`4k-dpr1` で比較した。

- `settings/language-de` と `settings/language-es` は修正前から `ok: true`、`engineState: engine-idle`、`engineStops: 0` で、`expectFail` があるため不合格扱いになっていた。両方の印（`expectFail`・`expectStop`）を外し、同じ `languageRun` を再実行した。どちらも判定を変えずに合格し、再読み込み後のパネルは英語表示と異なった。フランス語など他の 5 言語の印はこの変更の対象外。
- 既存の `visual/language-{de,es}-edge` は、言語選択後、再起動を要求されても直ちに測定する（`tools/e2e/lib/visual.mjs` の `pickLanguage` → `ensure` → `languageEdge`）。既存シナリオに加え、言語適用後の実測も行った。言語ごとに独立したページで `settings.mjs` の `languageRun(ctx, 1 または 2)` を完了させた後、ウィンドウを開く前の画像を取得し、F10 で再度開いた `TMIDIForm` のタイトルと四辺を `windowTable`・`edgeReadings(after, rect, before)` で読んだ。
- 再読み込み後のタイトルは de が `Einstellungen - MIDI-Ein- / Ausgangsger?te`（ウィンドウ表による ASCII への変換）、es が `Ajustes - Dispositivos de Entrada / Salida MIDI`。どちらも四辺の測定結果は既存シナリオおよび英語の `visual/window-tmidiform-edge` と同じだった。測定用の一時シナリオはコミットに含めない。

| 表示 | 左のコントラスト | 右 | 上 | 下 | フレーム（各辺） | 軟らかい帯（各辺） |
|---|---:|---:|---:|---:|---:|---:|
| de（再読み込み後） | 9 | 3 | 9 | 9 | 2 px | 0 px |
| es（再読み込み後） | 9 | 3 | 9 | 9 | 2 px | 0 px |
| en（対照） | 9 | 3 | 9 | 9 | 2 px | 0 px |

## 残る阻害要因：言語によらない描画

`app/src/engine/worker.ts` の `updateContrastFrames` は言語ではなくネイティブのクラス `TMIDIForm` を選ぶ。`app/src/engine/desk-gl.ts` のモード 4 はウィンドウの内側に 2 device px のフレームを描く。`tools/e2e/lib/visual.mjs` の `sideReading` はフレームより内側（添字 8〜11）と外側（添字 0〜3）の中央値の差をコントラストとして読む。実測では de・es とも、内側が 66.993、外側が左・上・下で 58.356、右で 64.356 だった。フレームはその間の添字 6〜7 にあるため、その色や 2 px 以下での幅を変えるだけではコントラストは改善しない。上・左の外側にある線はウィンドウを開く前から存在し、現行判定ではウィンドウのフレームに数えられない。

したがって、残作業は言語切り替えの修正ではなく、既定テーマの設定ウィンドウの面と背景を分離する共通の描画修正。言語別に色を切り替える根拠はない。共通経路を修正する前提タスクでは、de・es・en を含む言語、F10/F11、テーマ、DPR の関連シナリオを GitHub Actions で比較する。既存ゴールデンは更新せず、その許容範囲内かも確認する。`tools/e2e/run.mjs` と `judge.jq` は印付きの予期しない合格を拒否するため、共通修正で合格したシナリオの印は同じ変更で外す。de・es だけを扱う本件では、まだ不合格の `visual/language-{de,es}-edge` の印は残した。

既存の `visual/language-{de,es}-settings` は今回、再起動前の画像が既存ゴールデンの許容範囲内だったため予期せず合格した。ローカライズ済み画像の一致を意味しないので、本件ではこの 2 件の判定や印を変えていない。今後の言語別の縁の検証は、言語適用後のタイトルと四辺を同じウィンドウで確認する必要がある。

PR #3253 の `Closes #3236` は、縁の修正を取り込む前に課題を閉じないよう、マージ前に `Refs #3236` へ変更する必要がある。worker は PR や既存コミットの履歴を書き換えない。
