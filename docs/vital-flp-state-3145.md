# Vital の .flp 保存・再読込の実測（#3145）

**保存は確認できたが、再読込は未検証。** 復元済みの `ss-Oz` バンドルでは、ゲストが自分で保存したプロジェクトを開くと購入画面を表示する。Vital が入っていない対照プロジェクトでも同じなので、まずこの環境でホストの保存・再読込を正規の手順で完了できるようにする必要がある。

## 再現と結果

`tools/plugin-run/run.mjs` の scene (d) で Vital を Fruity Wrapper 経由で読み込み、プロジェクトの読込完了を待つ。同じセッションで再生を始める前に、次を行った。

1. Save As（Ctrl+Shift+S）で OPFS ダイアログを開き、Projects フォルダーに新しい名前で保存する。完了通知に含まれる `opfsPath` から実ファイルを読む。入力プロジェクトや保存先の選択結果を、保存されたファイルの代わりに使わない。
2. File → Open（Ctrl+O）で同じフォルダーの保存済みファイルを選択する。再アップロードせず、既存の OPFS ファイルを選ぶ。
3. Sytrus を使う scene (d) でも、別の新規ブラウザープロファイルで同じ操作を行う。

| プロジェクト | ゲストが OPFS に書いたサイズ | File → Open の結果 |
| --- | ---: | --- |
| Vital | 315,421 バイト | ダイアログ履歴は `answered`。その後 `TInAppShopForm`（`Buy FL Studio`）が表示された。 |
| Sytrus（対照、Vital なし） | 125,873 バイト | 同じく `answered` の後に `TInAppShopForm` が表示された。 |

再読込の操作前から、保存先のファイル名がメインウィンドウのタイトルに付いている。したがって、操作後も同じタイトルであることや `engine-idle` に戻ることは、再読込成功の証拠にならない。購入画面が出た時点で計測を止めたため、再読込後の保存ファイルはない。

## 保存内容とコード上の境界

- Vital の実出力には、Fruity Wrapper のイベント 213（191,240 バイト）内に `Vital` を名乗るチャンクと、`VstW` / `CcnK` / `FBCh` / `Vita` ヘッダーを持つ状態チャンクがあった。`tools/plugin-run/vital-state.mjs` はこの状態チャンクの JSON を読み取れた。テスト用の非既定プリセットは設定していないため、この保存が任意のプリセット名や編集値を保持することまでは示していない。
- `app/src/files/engine-dialog.ts` の `EngineFiles.answer` は Save As の保存先と File → Open のファイル情報をゲストへ返す。`app/src/engine/wasm-runtime.ts` の `ss_filedlg_host_pick` はそれらをゲスト側の VFS に渡す。`lift/runtime/ss_filedlg.c` の `ss_filedlg_saved_poll` と `app/src/engine/worker.ts` の `pollSavedFiles` は、ゲストが書いたファイルの完了を報告する。いずれも Vital の状態を生成しない。
- `tools/e2e/lib/file.mjs` の `writeAndWait` は書き込み時の購入画面を閉じて完了通知を待つ。今回の阻害は書き込み時ではなく、完了を確認したファイルを **開く時** に再現した。

## 残件

購入画面によって再読込が止まらない、正規に利用できる検証環境を用意する。まず対照プロジェクトで保存・再読込・再保存を完了させ、その後、既知の非既定プリセット名とパラメータを設定した Vital で同じ手順を実行して、両方の実出力を期待値と照合する。

`app/test/unit/vital-state.test.ts` は合成バイト列に対する判定器の単体テストである。`npm --prefix app test` が成功しても、ゲストが Vital の状態を保存・復元できたことにはならない。#3145 は未完了。
