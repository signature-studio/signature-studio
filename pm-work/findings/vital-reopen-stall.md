# Vital の開き直しの停止の位置（Issue #3301、#3283 の続き）

計測: `tools/plugin-run/vital-reopen-stall.mjs`（実ブラウザ、`ss-Oz` バンドル、vite preview）。既定のプロジェクトを Welcome の Default から開き、plugin-run の scene (d) の経路（`run.mjs` の `sceneProjectFor` で Vital を generator のスロットに入れた `.flp` を `openProjectInDialog` で開く）で Vital を挿入する。読込の完了後に File > Save as（File > #5）で保存 A を書く（保存名は実行ごとに一意）。保存 A の後に出た trial window（TInAppShopForm）は Escape で閉じて出現を記録する。その後、保存 A を Ctrl+O で開き直し、読込の完了か待ち切れまで見る。開き直しの各段（Ctrl+O 押下、ファイル選択、Open 押下、読込完了待ち）の開始と終了を、スクリプト開始からの ms で記録する。

読込の完了の判定（前回の差し戻しに対応して変えた）: `run.mjs` の `waitForProjectLoad` は使わない。保存 A の名前はそのとき既にタイトルに出ているため、開き直しの前から「タイトルに名前がある」が真になり、完了の根拠にならないからである。代わりに、Open 押下より後（エンジンのログの位置で判定）に次の 3 つがそろったときだけ完了とする。(1) エンジンがその `.flp` を開き（`vfs-open` の行）、ファイルのサイズ分（241728 バイト）を読んだ（`vfs-read` の行）。(2) メインフォームのタイトルがその名前を示す。(3) エンジンが idle で、新しいファイルの行が出ないまま 2 秒たつ。ファイルの行は、窓 API トレース（`window.__app.windowApiTrace`、e2e のメニュー操作と同じ試験用の切り替え）を Open 押下の直前に入れ、読込の終わりに切って得る。この判定は、ファイルの読込の完了を示すだけで、プラグインの起動の完了までは示さない。

記録の取得: 受け入れコマンド（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-reopen-stall.mjs`）の 1 回の実行。見出しは「were recorded」で、スクリプトはこのとき終了コード 0 を返す。下の出力は、その実行の `vital-reopen-stall.mjs` の標準出力をそのまま貼ったもの。ビルドの出力は長いため省いた。この文書の記録は、この 1 回の実行だけを指す。前回までの記録（完了の判定が題名だけだったため 2494 ms を完了とした値）は、判定が成り立たないため採らない。

## 結論

**この実行では、開き直しの読込は、上の 3 条件で完了と判定された（Open 押下 57581 ms から 6467 ms、load wait の終了は 64268 ms）。** ただし、この判定は読込の完了を示すもので、プラグインの起動の完了は示さない。#3283 の 90161 ms の待ち切れは、この 1 回では再現しなかった。

- 呼び出し数は、挿入の読込の途中（最初の観測は 38616 ms）から増え続けた。保存 A の終わり（56309 ms）までに 973886 回以上、開き直しの Ctrl+O を押す時点（56579 ms）で 983601 回以上だった。
- 1,048,576 回を超える呼び出し行は 58464 ms に読まれた。超過の時刻は 56563 ms と 58464 ms の読み取りの間にあり、Ctrl+O の押下、ファイル選択、Open 押下（57581 ms）、ファイルを開いた行（57790 ms）がこの間に入る。超過の開始は計測していない。
- 増加は 59534 ms の totals 行（1144619 回）で最後に観測された。その後 66579 ms まで、呼び出しの行も totals の行も読まれなかった（totals は件数が変わったときの idle 報告でだけ出る）。つまり、この実行では増加は約 59.5 秒で止まったように見える。ただし、止まった位置は読み取りの間隔（約 200 ms）と idle 報告の間隔で決まる粗い観測である。
- 増加が止まる少し前（59329 ms）に、読込の 2 回目の読み取り（ファイルの先頭から 22・36・41・46 バイト目）が読まれた。時刻が近いことだけを示し、因果は確かめていない。
- 増え始めの直前の呼び出し種別（上位 3 件、totals 行の by what の差分）: 押す前の 5 秒（51405→56563 ms）は "an indirect call into a plugin" 197433 回、"generators.vital.vital.dll" 2 回、種別に当てられない分 −2 回。開き直しの区間（56563→59534 ms）は、この区間に totals 行が無いため種別は「不明」。

## 観測と推定の区別

観測（この実行の出力から）:

- 段の時刻（ms、スクリプト開始から）: Ctrl+O 56579→56840（261 ms、押下 1 回）、ファイル選択 56840→57581（741 ms）、Open 押下 57581（Open 57581→57801、220 ms）、読込完了待ち 57801→64268（6467 ms、ready）。
- 完了の根拠（エンジンの行）: Open 押下の後、`vfs-open` が 57790 ms に読まれ（パス `C:\Users\user\Documents\Image-Line\FL Studio\Projects\vital-reopen-a-my2zlk39.flp`）、同じ時刻に 0 から 241728 バイトの `vfs-read` が 2 回（全量）、59329 ms に小さな `vfs-read` が 4 回。メインフォームのタイトルは `vital-reopen-a-my2zlk39.flp - FL Studio 2026`。
- 挿入の読込は 10889 ms で完了（ready）。挿入の開始は 34088 ms、終了は 49926 ms。保存 A は File > #5 で書け、OPFS に 241728 バイトで書かれた（56309 ms に終わる）。
- trial window（TInAppShopForm）は保存 A の後に出た（true、Escape で閉じた）。開き直しの前は出ていなかった（false）。開き直しの読込の後には出た（true）。手順に閉じる操作は入れていないため、閉じていない。
- エンジンログ: 行数 5003、取りこぼし 0、読み取り 279 回。vital.vst3 の guard fault は 0 件、GetProcAddress は 3 件。call 行と totals 行は 70 件観測した。
- 件数の観測点（最後に読んだ件数、下限）: 挿入の終了 49926 ms で ≥ 745704、保存 A の終了 56309 ms で ≥ 973886、Ctrl+O 56579 ms で ≥ 983601、読込の終了 64268 ms で ≥ 1144619。
- 1 秒ごとの観測値の推移（Ctrl+O から。表の change は観測値の差で、その秒の実際の増加数ではない）: +0 s 983601、+1 s 変化なし、+2 s（58579 ms）≥ 1048576（change 64975）、+3 s（59579 ms）≥ 1144619（change 96043）、+4 s 以降は変化なしで、その秒に読まれた行は 0。
- totals 行の by what の合計は、この実行の最後の totals 行（59534 ms）で calls と 2 回ずれた（種別の合計 1144621、calls 1144619）。

推定（未確認）:

- 呼び出し数の増加は、挿入の読込の途中から保存 A、開き直しの途中まで続いた。増加は 59.5 秒頃に止まったように見えるが、これは読み取りの粗さに依存する。
- 増加の止まる位置と、読込の 2 回目の読み取り（59329 ms）の時刻が近いこと。因果は確かめていない。
- 増加が止まった後に、呼び出し種別が変わったかどうかは確かめていない（この区間に totals 行が無い）。

確認できないこと:

- 増え始めた正確な時刻（挿入の読込の途中か）。挿入の開始（34088 ms）から最初の観測（38616 ms）までに vital.vst3 の行は無かった。その間に呼び出しが無かったかは確かめていない。
- 開き直しの区間の呼び出し種別（56563〜59534 ms の間に totals 行が無いため）。
- 1,048,576 回を超えた時刻の正確な値（56563〜58464 ms の読み取りの間）。
- 呼び出し元（どこから増えるか）。ログは呼び出し先の種別とアドレスだけを出す。
- 窓 API トレースを Open 押下から読込の終わりまで入れたことの影響。トレースは行を増やすため、読込の時間や件数の増え方に影響した可能性があるが、この 1 回では比べていない。
- 同じ条件での再現性。この 1 回の結果で、待ち切れの有無を判定できるほどの回数はない。
- 種別の合計と calls のずれ（−2 回、+2 回）の原因。エンジン側の計数の読み方が原因かは確かめていない。
- 設定値の null（#3282・#3294）と trial window の扱い（#2302）は扱わない。

## 出力（そのまま）

```text
vital-reopen-stall (Issue #3301): the reopen stages and the vital.vst3 counts were recorded
phase start: "state engine-idle after 12101 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 274 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 8327 ms"]
phase insert: {"notes":["project lift/out-app/host-extra/resources/Data/Templates/Minimal/Basic with limiter/Basic with limiter.flp with its first channel rack generator replaced by Vital (preset lift/out-app/bundle/br/ss-Oz/seed.27ac5c132cca.sspack#seed/lift/out-plugindb/fst/Generators/Vital.fst); isolated pattern #1 (4 notes -> channel 4)","Ctrl+O","vital.flp uploaded into the file manager, chosen and Open pressed","the Problems box closed 1 time(s) during project load","project loaded (\"vital.flp - FL Studio 2026\", 10889 ms)"],"wasmReads":["generators.vital.vital.2fb40000.wasm requested=true"],"load":"ready","title":"vital.flp - FL Studio 2026","waitedMs":10889}
--- save A (vital-reopen-a-my2zlk39.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-reopen-a-my2zlk39.flp; trial window (TInAppShopForm) true; error none
--- reopen of vital-reopen-a-my2zlk39.flp (times in ms from the start of this script) ---
trial window (TInAppShopForm) before the reopen false, after the load wait true
  step at 56840 ms: Ctrl+O
  step at 57801 ms: vital-reopen-a-my2zlk39.flp uploaded into the file manager, chosen and Open pressed
stage Ctrl+O: 56579 -> 56840 ms (261 ms); presses 1
stage file choice: 56840 -> 57581 ms (741 ms); file given to the file manager at none (the row was listed) ms
stage Open: 57581 -> 57801 ms (220 ms); Open press at 57581 ms
stage load wait: 57801 -> 64268 ms (6467 ms): ready; title "vital-reopen-a-my2zlk39.flp - FL Studio 2026"
reopen result: the load completed; the engine opened the file after the Open press: true; bytes read 241728 of 241728; main form title "vital-reopen-a-my2zlk39.flp - FL Studio 2026"
engine file lines after the Open press (window API trace on from the press to the end of the wait): open 1, read 6
  pos 4616 at 57790 ms open "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\vital-reopen-a-my2zlk39.flp"
  pos 4617 at 57790 ms read "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\vital-reopen-a-my2zlk39.flp" at 0 241728 bytes
  pos 4618 at 57790 ms read "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\vital-reopen-a-my2zlk39.flp" at 0 241728 bytes
  pos 4782 at 59329 ms read "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\vital-reopen-a-my2zlk39.flp" at 22 241706 bytes
  pos 4783 at 59329 ms read "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\vital-reopen-a-my2zlk39.flp" at 36 241692 bytes
  pos 4784 at 59329 ms read "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\vital-reopen-a-my2zlk39.flp" at 41 241687 bytes
  pos 4785 at 59329 ms read "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\vital-reopen-a-my2zlk39.flp" at 46 241682 bytes
engine log: lines 5003; lost 0; reads 279; vital.vst3 guard faults 0; GetProcAddress 3
vital.vst3 call and totals lines observed: 70; the last call line: call 1048576 "an indirect call into a plugin" at 0x30004450 (read at 58464 ms)
the last totals line: at 59534 ms, calls 1144619, by what {"generators.vital.vital.dll":8,"a callback into a plugin":6561,"an indirect call into a plugin":1138052}, other 0
the count at each mark (the last observed count at that time: a lower bound):
  insert start at 34088 ms: none observed
  insert end at 49926 ms: >= 745704
  save A start at 49926 ms: >= 745704
  save A end at 56309 ms: >= 973886
  reopen Ctrl+O at 56579 ms: >= 983601
  reopen load end at 64268 ms: >= 1144619
every observed line of the run (time, phase, line):
  38616 ms  insert  call 1 "generators.vital.vital.dll" at 0x30002148
  38616 ms  insert  call 2 "a callback into a plugin" at 0x2fdfe810
  38616 ms  insert  call 3 "a callback into a plugin" at 0x2fdfe920
  38616 ms  insert  call 4 "a callback into a plugin" at 0x2fdfe8b0
  38616 ms  insert  call 5 "a callback into a plugin" at 0x2fdfe860
  38616 ms  insert  call 6 "an indirect call into a plugin" at 0x30001d20
  38616 ms  insert  call 7 "a callback into a plugin" at 0x2fdfe880
  38616 ms  insert  call 8 "an indirect call into a plugin" at 0x30001d20
  38616 ms  insert  call 9 "a callback into a plugin" at 0x2fdfe8c0
  38616 ms  insert  call 10 "an indirect call into a plugin" at 0x30001d20
  38616 ms  insert  call 11 "a callback into a plugin" at 0x2fdfe830
  38616 ms  insert  call 12 "an indirect call into a plugin" at 0x30001d20
  38616 ms  insert  call 13 "a callback into a plugin" at 0x2fdfe8f0
  38616 ms  insert  call 14 "an indirect call into a plugin" at 0x30001d20
  38616 ms  insert  call 15 "a callback into a plugin" at 0x2fdfef70
  38616 ms  insert  call 16 "an indirect call into a plugin" at 0x2fe0fe70
  38616 ms  insert  call 17 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 18 "an indirect call into a plugin" at 0x30003fe0
  38616 ms  insert  call 19 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 20 "an indirect call into a plugin" at 0x2fe0fe70
  38616 ms  insert  call 21 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 22 "an indirect call into a plugin" at 0x30003fe0
  38616 ms  insert  call 23 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 24 "a callback into a plugin" at 0x2fdfec00
  38616 ms  insert  call 25 "an indirect call into a plugin" at 0x2fe0fe70
  38616 ms  insert  call 26 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 27 "an indirect call into a plugin" at 0x30003fe0
  38616 ms  insert  call 28 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 29 "an indirect call into a plugin" at 0x2fe0fe70
  38616 ms  insert  call 30 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 31 "an indirect call into a plugin" at 0x30003fe0
  38616 ms  insert  call 32 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 64 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 128 "a callback into a plugin" at 0x2fdff220
  38616 ms  insert  call 256 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 512 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 1024 "a callback into a plugin" at 0x2fe01470
  38616 ms  insert  call 2048 "an indirect call into a plugin" at 0x30003fe0
  38616 ms  insert  call 4096 "an indirect call into a plugin" at 0x2fe0fe70
  38616 ms  insert  call 8192 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 16384 "an indirect call into a plugin" at 0x30003ba0
  38616 ms  insert  call 32768 "an indirect call into a plugin" at 0x30001d20
  40353 ms  insert  call 65536 "an indirect call into a plugin" at 0x2fef6050
  40353 ms  insert  call 131072 "an indirect call into a plugin" at 0x2fef6050
  41144 ms  insert  call 262144 "an indirect call into a plugin" at 0x300017d4
  43931 ms  insert  call 524288 "an indirect call into a plugin" at 0x3004e650
  44945 ms  insert  totals 665105
  46358 ms  insert  totals 665225
  46903 ms  insert  totals 675642
  47115 ms  insert  totals 685561
  47689 ms  insert  totals 695402
  47890 ms  insert  totals 705312
  48424 ms  insert  totals 714954
  48851 ms  insert  totals 725132
  49367 ms  insert  totals 735020
  49573 ms  insert  totals 745704
  50176 ms  save A  totals 755778
  50579 ms  save A  totals 766369
  51002 ms  save A  totals 776608
  51405 ms  save A  totals 786168
  51806 ms  save A  totals 795854
  52257 ms  save A  totals 805458
  52465 ms  save A  totals 815062
  53792 ms  save A  totals 841995
  55404 ms  save A  totals 954328
  55605 ms  save A  totals 964014
  56222 ms  save A  totals 973886
  56563 ms  after save A  totals 983601
  58464 ms  reopen load wait  call 1048576 "an indirect call into a plugin" at 0x30004450
  59534 ms  reopen load wait  totals 1144619
calls per second from the Ctrl+O press (the last observed count at each second: a lower bound; the change is between observed values, not the calls of that second):
  +0 s (56579 ms): calls >= 983601; change -; lines in the second 0
  +1 s (57579 ms): calls >= 983601; change 0; lines in the second 0
  +2 s (58579 ms): calls >= 1048576; change 64975; lines in the second 1
  +3 s (59579 ms): calls >= 1144619; change 96043; lines in the second 1
  +4 s (60579 ms): calls >= 1144619; change 0; lines in the second 0
  +5 s (61579 ms): calls >= 1144619; change 0; lines in the second 0
  +6 s (62579 ms): calls >= 1144619; change 0; lines in the second 0
  +7 s (63579 ms): calls >= 1144619; change 0; lines in the second 0
  +8 s (64579 ms): calls >= 1144619; change 0; lines in the second 0
  +9 s (65579 ms): calls >= 1144619; change 0; lines in the second 0
  +10 s (66579 ms): calls >= 1144619; change 0; lines in the second 0
rise before the Ctrl+O press: the first observed count is call 1 "generators.vital.vital.dll" at 0x30002148, read at 38616 ms; calls by what in the 5 s before the press: 197433 calls (totals read at 51405 -> 56563 ms); top 3 by what: "an indirect call into a plugin" 197433, "generators.vital.vital.dll" 2; not named (other) 0; not attributed to a kind -2
first read above 983601 (the count at the Ctrl+O press): call 1048576 "an indirect call into a plugin" at 0x30004450, read at 58464 ms; the read before it at 56563 ms (983601); stage load wait
the rise above 983601 lies between the read at 56563 ms and the read at 58464 ms; its start is not timed
kinds before the rise (the 5 s before the read at 56563 ms): 197433 calls (totals read at 51405 -> 56563 ms); top 3 by what: "an indirect call into a plugin" 197433, "generators.vital.vital.dll" 2; not named (other) 0; not attributed to a kind -2
kinds of the rise (between the reads at 56563 ms and 58464 ms): unknown (no two totals lines read in the interval)
```

## 作業の範囲と経緯

- 変更: `tools/plugin-run/vital-reopen-stall.mjs` を変更し（新規作成は前回）、この文書を書き直した。製品コード（`app/`、`lift/`）は変えていない。`run.mjs` と `flp.mjs` は import だけ使い、編集していない。`vital-state-null.mjs` は補助関数を export していないため、必要な部分を複製した（同ファイルは編集していない）。
- 前回のレビュー指摘への対応（完了の判定）: 「読込の完了」を、タイトルだけで真になる `waitForProjectLoad` から、Open 押下より後のエンジンのファイルの行（`vfs-open`、全量の `vfs-read`）・メインフォームの名前・idle・新しい行の無い静定に変えた。`waitForProjectLoad` は挿入の読込だけに使う（挿入の名前は開く前のタイトルと違うため、タイトルの判定が成り立つ）。
- 位置の決め方: Open 押下の直前に `engineCount()` を取り、その位置より後の行だけを開き直しの行として扱う（読み取りの時刻ではなく、エンジンの行の位置で判定する）。
- 製品の修正はしない。停止の原因の断定もしない（次の Issue で扱う）。

## 次に必要なこと（別 Issue の候補）

- 挿入の読込の待ちの開始（挿入の開始の直後から最初の観測までの間）を、スクリプトに時刻で記録する。最初の観測の前に呼び出しが無かったかを確かめる。
- 開き直しの区間で totals 行が出ない原因（件数が変わった idle 報告でだけ出ること）を確かめ、呼び出し種別を読める観測点を増やす。
- 増加が止まる位置（約 59.5 秒）と、読込の 2 回目の読み取りの時刻の関係を、同じ条件の複数回の実行で確かめる。窓 API トレースの有無で比べ、影響を確かめる。
- 種別の合計と calls のずれ（数件）の原因を、エンジン側の計数の読み方から確かめる（製品コードの修正は別の Issue で扱う）。
- 増加の呼び出し元を、呼び出し先の種別とアドレスの対応から調べる。
