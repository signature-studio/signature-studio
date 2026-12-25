# Vital の Plugin picker の段の実測（Issue #3265、#3173 の診断）

計測: `tools/e2e/scenarios/plugins/vital-picker-stage.mjs`（4k-dpr1、既定のプロジェクトが開いた後の共有ページ、実キーのみ。F8 で Plugin picker（TPlugListForm）を開き、検索欄に `Vital` を入力する）。
記録の取得: 受け入れコマンドの 1 回の実行（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/e2e/run.mjs --only plugins/vital-picker-stage --displays 4k-dpr1`）。終了コードは 0。`ss-build engine` の engine total は 158.6 s。結果は ok true、engine-idle、エラー 0/0/0（ページの未捕捉例外・コンソールエラー・失敗した要求）、stuck 0、29662 ms。下の notes の全文は、その実行でシナリオが返した値そのもの（出力の JSON から取り出した）。この文書の記録は、この 1 回の実行だけを指す。
基準の HEAD: `0539f01f`。変更は未 commit の作業ツリーで実行した。

## 変更

- `lift/harness/hooks/sigengine-hle-entries.txt`: `rva:0x2c99c0 trace_picker_label` と `rva:0x2c01a0 trace_picker_tile_blit` を追加した（読み取り専用の tap）。
- `lift/runtime/ss_hle.c`: `ss_hle_trace_picker_label` と `ss_hle_trace_picker_tile_blit` を追加した。両方とも常に 0 を返し（リフトされた本体が走る）、ゲストの状態には書かない。window-API trace が on のときだけ 1 行ずつ stderr に書く。
- `tools/e2e/scenarios/plugins/vital-picker-stage.mjs`: 新規の診断シナリオ（id `plugins/vital-picker-stage`）。
- 変更していない: `plugins.rs`、`plugin.tsv`、既存の列挙・描画ロジック、既存の E2E シナリオ、`expectFail`。環境変数・URL パラメータ・独自 UI も追加していない。

## 現在の HEAD の実コードでの確認

対象は `lift/out-app/host/binaries/win64/FLEngine_x64.dll`（sha256 の先頭 `b2c64da4`。`lift/out-app/host-extra/resources/` の同名ファイルと一致）。PE の `.pdata` と `objdump` で確認した。

- `0x2c99c0` は `.pdata` の関数の先頭（範囲 `0x2c99c0`〜`0x2c9d30`）。先頭は `push %rbp` で、rcx・rdx・r9 をフレームに保存する。r8 は rbx に入り、後で `call *0x18(%rbx)`（インターフェースの呼び出し）に使われる。引数の型は未特定。
- `0x2c01a0` は `.pdata` の関数の先頭（範囲 `0x2c01a0`〜`0x2c02f9`）。r8d と r9d をフレームに保存し、そのアドレスを別の関数へ渡す。r8d・r9d が x・y であることは、この読みからの推定（呼び先は未確認）。
- `0x2ca1f0` も `.pdata` の関数の先頭。PR #3262 の `f_6ca1f0` に当たるかは名前からの推定で、確認していない。

## 結論（観測）

1. 一覧: F8 を押した後 3200 ms で TPlugListForm が出た（3840x2160 at 0,0、画面全体）。
2. 文字描画: F8 から入力の前まで、TextOutW・ExtTextOutW・DrawTextW の描画は 0 件。入力の後も 0 件。この実行では、ピッカーの文字はこの 3 API の経路に乗っていない。
3. 検索: 入力 `Vital` は検索欄に届いた（検索欄の幅 0 → 82 px）。入力の後の Vital の文字の描画（window-API）は 0 件。
4. 読み: 入力の前の Plugin database 配下の読みは 1597 件で、そのうち Vital のファイルの読みが 2 件（パスは記録していない）。入力の後の Plugin database 配下の読みは 0 件で、Vital のファイルの読みも 0 件。
5. 列挙: ページのログの Plugin database の Installed の列挙は 0 件。このシナリオは Plugin database を開かない。
6. トレース: 入力の前に trace_picker_label 663 件、trace_picker_tile_blit 13722 件。入力の後に trace_picker_label 1943 件、trace_picker_tile_blit 34140 件。
7. 段（シナリオの判定）: 描画トレース（入力の後に label と blit の trace があるが、Vital の文字は window-API の文字描画に出ない）。

## 観測と推定

- 観測: 上の 1〜6。
- 推定（未確認）: ピッカーのラベルの文字は 0x2c99c0 の経路で描かれ、window-API の文字描画を通らない。根拠は 2 と 6 の件数（入力の前にも後にも文字描画は 0 件で、label の呼び出しは両方にある）。
- 推定（未確認）: 入力の後に label と blit の呼び出しが増えたのは、検索語で一覧が描き直されたため。
- 確認できないこと: 入力の後のラベルに Vital の名が描かれたか（label の文字列の引数は読んでいない）。Vital が一覧の候補に残ったか。Vital のタイルの位置（blit の r8d・r9d の意味は推定）。
- 確認できないこと: 入力の前の Vital のファイルの読み 2 件が何のための読みか。入力の後に 0 件になった理由。

## ok の根拠と限界

ok は、手順が例外なく最後まで回ったときだけ true とする（`errors` は 0 件）。一覧・Vital の読みと文字・trace の件数は ok の条件にしない。この実行は (1) から (5) の段で例外がなく、ページの未捕捉例外 0 件、engine-idle。

## 読み方の注意

- 件数は engine log の行数。trace の件数は label と blit の行をそれぞれ数えたもの。
- 抜粋は先頭 5 件と末尾 5 件で、途中は `…` で省いた。
- `trace_picker_label` の行は生のレジスタ値（rcx・rdx・r8・r9）と戻りアドレス（ret）だけを書く。引数の文字列は読んでいない（ゲストのポインタを検査せずに読むと ss_ld が範囲外で例外になるため。`lift/runtime/ss_runtime.h` の `ss_addr`）。
- `trace_picker_tile_blit` の行は rcx・rdx と r8d・r9d（符号付き）を書く。

## 次の段（推定。未確認）

- ラベルの文字列の引数の型を逆アセンブルで特定し、範囲を検証してから読めるようにする。
- 入力の前の Vital の読み 2 件のパスを、シナリオの notes に記録する。

## accept の出力（抜粋、改変なし）

```text
plugins/vital-picker-stage: stage: 描画トレース: "Vital" の入力の後に trace_picker_label 1943 件、trace_picker_tile_blit 34140 件があるが、Vital の文字は window-API の文字描画に出ない; engine engine-idle, page errors 0
plugins/vital-picker-stage (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 29662 ms
07:09:19 rows 1, accepted true
```

## notes の全文（シナリオが返した順）

```text
(1) F8 を押した後 3200 ms: 一覧（TPlugListForm）あり（3840x2160 at 0,0）
(1) F8 から入力の前までの描かれた文字（重複を除く、0 件まで）: []
(3) F8 から入力の前までの Plugin database 配下の読み: 1597 件、Vital のファイルの読み 2 件（取りこぼし 0 行）
(5) F8 から入力の前までの picker-trace: trace_picker_label 663 件、trace_picker_tile_blit 13722 件
(4) "Vital" を入力した後 9621 ms（検索欄の幅 0 → 82 px）: 描かれた文字（重複を除く、0 件まで）: []
(4) Vital の文字 0 件（重複を除く: []）
(3) "Vital" の入力の後の Plugin database 配下の読み: 0 件、Vital のファイルの読み 0 件（取りこぼし 0 行）
(5) "Vital" の入力の後の picker-trace: trace_picker_label 1943 件、trace_picker_tile_blit 34140 件
(5) trace_picker_label の抜粋（先頭 5 件、末尾 5 件）: ["[err] picker-trace: trace_picker_label ret=0xeca49c rcx=0x57cd5650 rdx=0x53196a20 r8=0xecbd2c r9=0x4a874fb4","[err] picker-trace: trace_picker_label ret=0xeca596 rcx=0x57cd5650 rdx=0x53195790 r8=0xecbd1c r9=0x4a874fb4","[err] picker-trace: trace_picker_label ret=0xeca7d1 rcx=0x57cd5650 rdx=0x53196990 r8=0x57c41d20 r9=0x4a874fb4","[err] picker-trace: trace_picker_label ret=0xeca8ce rcx=0x57cd5650 rdx=0x53196990 r8=0x57c42110 r9=0x4a874fb4","[err] picker-trace: trace_picker_label ret=0xeca49c rcx=0x57cd5650 rdx=0x53196a20 r8=0xecbd2c r9=0x4a874fb4","…","[err] picker-trace: trace_picker_label ret=0xeca7d1 rcx=0x57cd5650 rdx=0x53196990 r8=0x57c41ea0 r9=0x4a874fb4","[err] picker-trace: trace_picker_label ret=0xeca8ce rcx=0x57cd5650 rdx=0x53196990 r8=0x57c41d20 r9=0x4a874fb4","[err] picker-trace: trace_picker_label ret=0xecb8f9 rcx=0x57cd5650 rdx=0x53196750 r8=0x531766a0 r9=0x4a874f94","[err] picker-trace: trace_picker_label ret=0xecba11 rcx=0x57cd5650 rdx=0x53196870 r8=0x53176730 r9=0x4a874f94","[err] picker-trace: trace_picker_label ret=0xecbb1e rcx=0x57cd5650 rdx=0x53196bd0 r8=0x53176b50 r9=0x4a874f94"]
(5) trace_picker_tile_blit の抜粋（先頭 5 件、末尾 5 件）: ["[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x530de200 rdx=0x57cd5650 r8d=-3 r9d=1390","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x530de0a0 rdx=0x57cd5650 r8d=1900 r9d=1381","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x530ddf40 rdx=0x57cd5650 r8d=33 r9d=1390","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x57cdb530 rdx=0x57cd5650 r8d=272 r9d=1390","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x57cdb3d0 rdx=0x57cd5650 r8d=470 r9d=1390","…","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x57cd8670 rdx=0x57cd5650 r8d=601 r9d=984","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x57cd8d50 rdx=0x57cd5650 r8d=697 r9d=976","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x57cd8eb0 rdx=0x57cd5650 r8d=842 r9d=974","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x57cd9f30 rdx=0x57cd5650 r8d=954 r9d=974","[err] picker-trace: trace_picker_tile_blit ret=0xec8f78 rcx=0x57cd7f90 rdx=0x57cd5650 r8d=1085 r9d=976"]
閉じた後: 残った新しい窓 0 件、Channel rack の表示 true
段: 描画トレース: "Vital" の入力の後に trace_picker_label 1943 件、trace_picker_tile_blit 34140 件があるが、Vital の文字は window-API の文字描画に出ない
(2) Plugin database の Installed の列挙: 0 件（この page のログに列挙の行が無い。列挙は Plugin database を開いたときに書かれ、この scenario は開かない）
audio.detail(): {"status":"running","nodeReady":true,"ctxState":"running","sampleRate":44100,"baseLatencyMs":10,"outputLatencyMs":32,"autoplayPolicy":null,"gestures":30,"resumeAttempts":0,"lastResume":null,"softSinkFrames":0,"capFrames":32768,"error":null,"engineGapFrames":0,"engineSkippedFrames":0,"engineGapFramesLast60s":0,"engineLateWrites":0,"engineLateWriteApplied":0,"engineLateWriteLost":0,"asioQuanta":4387
engine の状態: engine-idle
ページの未捕捉例外: 0 件
ok true: 実行が例外なく最後まで回ったか。一覧・Vital の読みと文字・trace の件数は ok の条件にしない
```
