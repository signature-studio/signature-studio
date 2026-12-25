# Vital の保存状態の null の診断（Issue #3263、#3145 の続き）

計測: `tools/plugin-run/vital-state-null.mjs`（実ブラウザ、`ss-Oz` バンドル、vite preview。既定のプロジェクトを Welcome の Default から開き、F8 の Plugin picker から Vital を入れ、Ctrl+Shift+S で保存 A、再生 3 秒、停止、Ctrl+Shift+S で保存 B を行う計画）。

記録の取得: 受け入れコマンドの 1 回の実行（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-state-null.mjs`）。下の出力は、その実行の `vital-state-null.mjs` の標準出力をそのまま貼ったもの。ビルドの出力（npm、`ss-build engine`、`ss-build bundle` の計 3,728 行。lazy 行と upload 行を含む）は長いため省いた。この文書の記録は、この 1 回の実行だけを指す。この実行は、保存名と OPFS パスを `Runtime.callFunctionOn` の引数で渡す版（CodeQL の指摘への対応後）で行った。

## 結論

- ok は true（スクリプトは例外なく最後まで回った）。ただし、この ok は診断の成否を表さない。
- **#3263 の診断は完了していない。** 保存 A も保存 B も成立せず、`.flp` を OPFS から読み戻せなかった。したがって、イベント 213 の Vital JSON は 1 件も観測できていない。null の件数・キー名・出所は、この実行では **確認できない**。
- 観測できたのは次の 3 点だけ。(1) 既定のプロジェクトは開き、engine-idle になった。(2) F8 で Plugin picker（TPlugListForm、1836x1056 at 0,0）は開いたが、Vital の文字は 15 秒の間に描かれなかった。そのため Vital のタイルを二度押しできず、Vital は挿入できていない。(3) Ctrl+Shift+S では、3 回の試行（各 6 秒待ち）のどれでも保存ダイアログが開かなかった。
- #3145 の推定（(a) 保存時の NaN、(b) 初期化より前の保存）は、この実行では検証できていない。

## 出力（そのまま）

```text
vital-state-null (Issue #3263): ran to the end
phase start: "state engine-idle after 16343 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 322 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 9383 ms"]
phase insert: ["F8 presses: 1","F8: the picker 1836x1056 at 0,0; the Vital tile not drawn within 15000 ms","inserted NO (no tile); the picker closed by Escape: yes (press 1); engine lines about Vital since the picker: 4"]
phase play: "skipped (no save A)"
phase end: {"state":"engine-idle"}
--- save A (no name) ---
dialog false (Ctrl+Shift+S tries 0); size none; opfsPath none; trial window false; error no Save window after 3 Ctrl+Shift+S tries
  Ctrl+Shift+S (save a): not taken after 3 tries
audio at this save: null
engine lines about Vital (cumulative): none; log lines none, with NaN/exception/warning none
event 213 Vital state: none
--- save B (no name) ---
dialog false (Ctrl+Shift+S tries 0); size none; opfsPath none; trial window false; error no Save window after 3 Ctrl+Shift+S tries
  Ctrl+Shift+S (save b): not taken after 3 tries
audio at this save: null
engine lines about Vital (cumulative): none; log lines none, with NaN/exception/warning none
event 213 Vital state: none
engine log at the end: lines 6817, about Vital 8, with NaN/exception/warning 4
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Registrations\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\" (caller 0x5af704)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Devices\MIDI output\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x291869f4)
```

## 観測と推定の区別

観測（この実行の出力から）:

- 既定のプロジェクトは Welcome の No thanks と Default の行（2 クリック）で開いた。タイトルは `FL Studio 2026` になり、読み込みは 4 秒の静穏後に完了と見なした（9383 ms）。
- F8 で Plugin picker は開いた（1836x1056 at 0,0）。Vital の文字は描かれなかった（15000 ms）。挿入はしていない。Escape の 1 回で picker は閉じた。
- Ctrl+Shift+S で保存ダイアログは開かなかった（3 回試行）。OPFS へ書かれたファイルは無く、読み戻していない。
- 保存は行われていないため、audio の状態（quantaWhilePlaying・nonSilentQuanta）は保存時点で記録できていない。
- エンジンログは 6817 行。Vital に関する行は 8 行。NaN・例外・警告（`warn` を含む行）は 4 行で、いずれも `fle: warn: Reg...Key...W: empty component` の登録処理の警告。NaN と例外の行は 0 行。

推定（未確認。この実行では検証していない）:

- Ctrl+Shift+S で保存ダイアログが開かない理由。候補は、キーがアクセラレータに届いていない、保存ダイアログの検出条件が合っていない、Vital 挿入の前後で焦点が変わった、のいずれか。どれかは確認していない。
- picker の Vital の文字が描かれない理由。#3173（`28623889`、picker に Vital を描画させる修正）が効いていない可能性がある。確認していない。

確認できないこと:

- Vital の JSON の null の件数、null のキー名、非 null のキー名（イベント 213 を読めていない）。
- 保存時点の audio の状態と、保存ごとの Vital に関するログの件数。
- #3145 の推定 (a)（保存時点で NaN）と (b)（初期化より前の保存）の、どちらが正しいか。

## 次に必要なこと（別 Issue の候補）

- Ctrl+Shift+S で保存ダイアログが開く条件を先に確かめる。`File > Save as`（`menuPath` の `#5`）は既存のシナリオ（`file/save-shows-opfs-window`）で保存ダイアログを開けているので、そちらを保存の代替経路にできるかを確かめる。
- F8 の picker で Vital の文字が描かれない原因を切り分ける（#3173 の修正の効果の確認）。
- 保存が成立した後に、この文書の計画（保存 A、再生 3 秒、保存 B、OPFS からの読み戻し）を再実行する。

## 作業の範囲

- 新規: `tools/plugin-run/vital-state-null.mjs`。保存名・OPFS パス・ログの範囲の値は、コードの文字列に埋め込まず `Runtime.callFunctionOn` の引数で渡す（CodeQL の Improper code sanitization の指摘、PR #3267 への対応）。
- 参照のみ: `tools/plugin-run/flp.mjs`（HEAD にあるもの）、`tools/plugin-run/run.mjs` と `tools/boot-check/*.mjs`（起動と CDP の部品）。
- 変更していない: `lift/`、`app/`、既存のファイル、#3145 の検証スクリプト。
- #3145 の `tools/plugin-run/vital-state.mjs` は HEAD に無い（`agent/issue-3145` ブランチにだけある）ため、読んでいない。判定のための Vital の状態チャンクの読み方は、その commit の内容を参考に、`vital-state-null.mjs` の中で独立に書いた。
- 製品の挙動（NaN の計測）は足していない。
