# fe-build engine の link が acorn-optimizer で heap を使い切る(応急と根本原因の調べ方)

日付: 2026-11-28(UTC 23:57 に開始)。読みと設定の変更だけ。製品のビルドは、この機械では行っていない。

## 事実(PM の確認)

- run 46196478978(head b0b5c909、job `build`、step `lift/target/release/fe-build engine`)の link の段で、emscripten の acorn-optimizer(`unsignPointers --closure-friendly --export-es6`、入力 `/tmp/emscripten_temp_*/flengine6.js`)が、node の heap 約 4 GB を使い切って落ちた。`FATAL ERROR: Ineffective mark-compacts near heap limit`(Mark-Compact 4049 MB、220 秒)。`emcc: ... SIGABRT`、`fe-build: emcc: exit status: 1`。
- 直前の成功は run 46157834747(head 7c9790a1)。以後に main に入ったのは、第 2 波の内蔵プラグイン(#1437・#1438・#1439 ほか)。
- `agent.yml` の `work` も `fe-build engine` を同じ形で走らせるので、今から始まる作業は同じ段で落ちる。

## 今回の対処(応急。根本原因ではない)

- `.github/workflows/e2e.yml` と `.github/workflows/agent.yml` のトップレベルに `env: {NODE_OPTIONS: "--max-old-space-size=12288"}` を足した。emcc が起こす node(acorn-optimizer)の heap 上限を 12 GB にする。
- 限界: (1) 必要量は計測していない。12 GB を超える需要なら、同じ失敗が出る。(2) 16 GB の runner で 12 GB の heap が実際に物理メモリを使うと、heap 上限の失敗ではなく OOM killer による強制終了になるおそれがある(確認できない)。(3) プラグインを足すほど需要が増える見込みで、上限を上げ続けるのは持たない。
- `e2e-full.yml` と `deploy.yml` は `fe-build endpoint`(と deploy の `fe-build upload`)だけを呼び、`engine` を呼ばない(grep で確認)。emcc は走らないので変えていない。

## 読んで分かったこと

emscripten の版: 以下は `main` の tools を読んだもの。CI の emsdk は 7.0.0 で、版が違えば挙動も違う(確認できない)。

- `lift/harness/web/link.rsp` は `-O0`(:1)と `-sMAXIMUM_MEMORY=4294967296`(:26)を持つ。
- `unsignPointers` が必要な理由: MAXIMUM_MEMORY が 2 GB を超えると `CAN_ADDRESS_2GB` になり、link の後処理で `use_unsigned_pointers_in_js` が**最終の JS 全体**に掛かる(main の `tools/link.py` のコメント「>=2GB heap support requires pointers in JS to be unsigned」)。acorn-optimizer の `unsignPointers` 自体は AST を 1 回歩く(`fullWalk`)ので、pass の複雑さが悪いとは読めない。重いのは、全体の parse と terser への変換(`minify_sync`、spidermonkey 経路)とみられる(推定)。
- acorn-optimizer の入力は link の出力 `flengine6.js`(`link.rsp` の `-o`)。`engine-glue.js` は、そこから `glue()` で、`function _f_<hex>(...args` から `stub = true;` までの範囲と、`f_<hex>: _f_<hex>,` の行を削った物(`fe-build/src/main.rs:153-190`、`lift/harness/web/glue.sed`)。つまり 2.3 MB の glue は入力より小さい。入力が 2.3 MB よりどれだけ大きいかは未計測。削られる stub の数と量が、その差の候補(未確認)。
- 7801 名は `fe-wasmgen hybrid-n0` の `exports.rsp: N names`(`lift/crates/fe-wasmgen/src/hybrid.rs:512`)。hybrid モジュールの `c` からの import 名を全部 `-Wl,--export-if-defined=` と `__wrap_` の双子で link に渡す(`hybrid.rs:509-511`)。プラグインを足すと N が増える。
- `-O0` では ASSERTIONS の既定が 1 のまま(link.py は `OPT_LEVEL >= 1` のときだけ既定を 0 にする)。ASSERTIONS の下では、wasm の export ごとに `assert(typeof wasmExports[...])` と wrapper の行が glue に出る(`emscripten.py` の `create_receiving`)。export 数に比例して JS が増える(推定。計測が要る)。
- `--closure-friendly` は、コメントを全部残す経路(acorn の `onComment`・`sourceComments`、terser の comments)を使う。メモリへの寄与は未計測。

## 根本原因の調べ方(この順に計測する)

1. 入力の大きさ: 計測用に一時的な CI の環境変数(製品には入れない)`EMCC_DEBUG_SAVE=1` を `fe-build engine` の段に付け、中間の `flengine6.js` を artifact に残す(acorn-optimizer の失敗メッセージが、このための変数を案内している)。`wc -c`、`grep -c 'function _f_'`、stub の行数と合計バイト、`grep -c 'assert(typeof wasmExports'` を取る。
2. 実際のピーク: 同じ入力に対して `node --max-old-space-size=…` と `/usr/bin/time -v` で最大常駐量を取り、入力のバイト数に対する倍率を出す。倍率が極端なら、terser 経路か入力の異常。
3. 要因の分離: export 数(exports.rsp)を減らした版と、stub を除いた入力で、ピークがどう変わるかを見る。線形か段階かで、原因が変わる。
4. 履歴: 成功の 7c9790a1 と失敗の b0b5c909 の間の main を二分して(e2e の build だけ回す)、入力かピークが跳ねた commit を探す。

## 次の一手(計測の後に決める)

- 入力が大きい(stub か export が主)なら、stub の生成を減らすか、export 数を絞る(`exports.rsp` の対象)。製品の生成物が変わるので、影響を評価してから。
- terser 経路が主なら、emsdk の版の変更を検討する。
- MAXIMUM_MEMORY を 2 GB 以下にすれば `unsignPointers` の経路は消えるが、製品の heap の設計に関わる。依頼者の判断。
- `-sASSERTIONS=0`(-O0 の既定を変える)は、ビルドの挙動を変えるので、影響を評価してから。
