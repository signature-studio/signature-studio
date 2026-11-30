# fe-build engine の link が acorn-optimizer で heap を使い切る(応急と根本原因の調べ方)

日付: 2026-11-28(UTC 23:57 に開始)。読みと設定の変更だけ。製品のビルドは、この機械では行っていない。

## 事実(PM の確認)

- run 46196478978(head b0b5c909、job `build`、step `lift/target/release/fe-build engine`)の link ステップで、emscripten の acorn-optimizer(`unsignPointers --closure-friendly --export-es6`、入力 `/tmp/emscripten_temp_*/flengine6.js`)が、node の heap 約 4 GB を使い切って落ちた。`FATAL ERROR: Ineffective mark-compacts near heap limit`(Mark-Compact 4049 MB、220 秒)。`emcc: ... SIGABRT`、`fe-build: emcc: exit status: 1`。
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

1. 入力の大きさ: 計測用に一時的な CI の環境変数(製品には入れない)`EMCC_DEBUG_SAVE=1` を `fe-build engine` ステップに付け、中間の `flengine6.js` を artifact に残す(acorn-optimizer の失敗メッセージが、このための変数を案内している)。`wc -c`、`grep -c 'function _f_'`、stub の行数と合計バイト、`grep -c 'assert(typeof wasmExports'` を取る。
2. 実際のピーク: 同じ入力に対して `node --max-old-space-size=…` と `/usr/bin/time -v` で最大常駐量を取り、入力のバイト数に対する倍率を出す。倍率が極端なら、terser 経路か入力の異常。
3. 要因の分離: export 数(exports.rsp)を減らした版と、stub を除いた入力で、ピークがどう変わるかを見る。線形か段階かで、原因が変わる。
4. 履歴: 成功の 7c9790a1 と失敗の b0b5c909 の間の main を二分して(e2e の build だけ回す)、入力かピークが跳ねた commit を探す。

## 次の一手(計測の後に決める)

- 入力が大きい(stub か export が主)なら、stub の生成を減らすか、export 数を絞る(`exports.rsp` の対象)。製品の生成物が変わるので、影響を評価してから。
- terser 経路が主なら、emsdk の版の変更を検討する。
- MAXIMUM_MEMORY を 2 GB 以下にすれば `unsignPointers` の経路は消えるが、製品の heap の設計に関わる。依頼者の判断。
- `-sASSERTIONS=0`(-O0 の既定を変える)は、ビルドの挙動を変えるので、影響を評価してから。

## この作業の結果(計測と内訳。製品は変えていない)

計測の条件: この作業の runner(4 vCPU・15 GB)、emsdk 7.0.0(emcc が使う node は 24.19.0)。`NODE_OPTIONS=--max-old-space-size=12288` のまま、`EMCC_DEBUG=1` を付けた `fe-build engine` を 1 回(全体 59 分。link ステップ 284 秒、hybrid ステップ 1785 秒)。中間の `flengine6.js` は emcc が残した物を使い、計測の後に一時の物は消した。

flengine6-js-bytes: 65989256
acorn-max-rss-mb: 7662

- 入力(acorn が読む link の出力 `flengine6.js`): 65,989,256 バイト・2,914,421 行。最終の `engine-glue.js` は 2,743,515 バイト(入力の約 1/24)。読みの節で「未計測」とした入力の大きさは、これで測った。
- acorn の最大常駐量(`/usr/bin/time -v`。ログに残った呼び出しと同じ引数。MiB は KiB を 1024 で割った値):

| 呼び出し | 最大常駐量 (KiB) | MiB | 経過 |
| --- | --- | --- | --- |
| `unsignPointers --closure-friendly --export-es6` | 7,824,144 | 7,641 | 2 分 13 秒 |
| `growableHeap --closure-friendly --export-es6` | 7,845,968 | 7,662 | 2 分 13 秒 |

`acorn-max-rss-mb` は 2 回の最大。link 全体(emcc の呼び出しを再現した物)の最大常駐量も 7,845,872 KiB で一致した。

- export の数: `exports.rsp` は 7,801 名(15,602 行。`--export-if-defined` と `__wrap_` の対)。

内訳(acorn の入力 65,989,256 バイト。行は `flengine6.js` の定義の種類で分けた):

| 種類 | 行数 | バイト | 割合 |
| --- | --- | --- | --- |
| stub の本体(`) {`・`abort('missing function: …')`・`}`・`….stub = true;` の 4 行 × 412,513) | 1,650,052 | 31,734,468 | 48.1% |
| stub の先頭行(`function _f_<hex>(...args`) | 412,513 | 12,567,130 | 19.0% |
| `wasmImports` の `f_<hex>: _f_<hex>,` 行 | 412,513 | 11,521,331 | 17.5% |
| コメント(`/** @export */` の単独行を含む。`/**`・`*` で始まる行) | 412,686 | 7,842,078 | 11.9% |
| export の wrapper(`wasmExports[…]` を含む行) | 7,878 | 827,802 | 1.3% |
| export の assert(`assert(typeof wasmExports…`) | 7,866 | 747,770 | 1.1% |
| その他 | 10,408 | 716,731 | 1.1% |
| `//` のコメント | 505 | 31,947 | 0.05% |

- 大半の正体: 412,513 個の `f_<hex>` の import(C から hybrid 側の関数を呼ぶ名前)。C 側の `fle` の dispatch 表(`lift/out-app/gen/src/*-tables.txt` の `{ UINT64_C(0x…), f_… }`)が、x86 の関数を名前で参照する。hybrid 側に定義がある名前は C では未定義なので、link が import にする(412,513 名は全て表に現れることを確かめた)。emcc は import ごとに abort の stub を JS に出し、stub と `wasmImports` の行を `glue.sed` が acorn の後で消す。最終の glue には入らない。つまり f_ の import 関係が、入力の約 96% を占める。
- export 関係(wrapper と assert)は約 2.4%(1.6 MB)。export 数(7,801 名)より、import 数の方が効く。

直した内容と測った値(試した物。製品には入れていない):

| 試した変更 | 結果 |
| --- | --- |
| link に `-Wl,--gc-sections` を足す | wasm が同一のバイト列で、import 数は 412,513 のまま。死んだコードからの参照ではなかった。効かない。 |
| `glue.sed` を掛けた入力(stub と `f_` の行を除く。コメントの単独行 412,571 行は残る)を acorn に通す | 最大常駐量 550,936 KiB(1.5 秒)。stub が常駐量の大半を占めることの測定。 |
| `--closure-friendly` を外す(unsignPointers の pass だけ。stub は残す) | 4,799,360 KiB(4,687 MiB)。-O0 では常に付くので、製品では外せない(下の候補 2)。 |
| `NODE_OPTIONS=--max-old-space-size=4096` で acorn を走らせる | 終了コード 134(JavaScript heap out of memory)。2 分 43 秒。常駐 4,347,432 KiB。 |
| 同じ link を 4096 の heap で走らせる(emcc の link の呼び出しを再現) | 終了コード 1。`FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory`。2 分 56 秒。常駐 4,355,116 KiB。 |

目標の達成: **届かない**。4096 の heap では link が通らない(上の 2 行)。`fe-build engine` 全体の 4096 での実行は、1 時間掛かるので行っていない。ただし engine の他ステップは node を使わない(この作業の log で、acorn の呼び出しは link の 2 回だけ)ので、link の結果が engine の結果になる。目標の 3 GB 以下には、現状の 7,662 MiB から約 60% の削減が要る。

届かない理由: acorn の常駐量は入力の大きさにほぼ比例し(AST を 1 回の pass で作る)、入力の約 96% が C から hybrid への import の stub。その数は製品の設計(dispatch 表の作り方)から来る。emcc には、未定義の import の JS を出さない設定が無い(jsifier が import ごとに stub を出す。`WEAK_IMPORTS` でも出る)。だから link の設定の変更だけでは届かない。

残った候補(効果の大きさ順。製品の生成物と起動の経路に関わるので、依頼者の判断が要る。この作業では直していない):

1. (根本)dispatch 表の hybrid 側の entry を、link の import にしない(表の値を hybrid ステップで埋める、など)。効果の上限は、stub を除いた入力の実測 550,936 KiB。fe-lift(gen-all)と hybrid の両方の変更になる。
2. `--closure-friendly`: -O0 では必ず付く(link.py で、MINIFY_WHITESPACE がモックのとき MAYBE_CLOSURE_COMPILER が立つ)。外すには -O2 相当の minify が要る(製品の最適化の変更)。効果は unsignPointers の pass で 7,641 → 4,687 MiB(実測)。growableHeap の pass は未計測。
3. `MAXIMUM_MEMORY` を 2 GiB 以下にする: unsignPointers の pass は消えるが、growableHeap の pass は同じ入力で 7,662 MiB のまま。単独では最大常駐量は下がらない(実測)。heap の設計の変更なので、依頼者の判断。
4. ASSERTIONS と export の削減: 関連する JS は約 2.4%。exports.rsp の 7,801 名は hybrid の c 側の参照で、減らすには hybrid の依存を変える。単独の効果は小さく、未計測。

応急の 12 GB は残す。実測の最大常駐量 7,662 MiB は、12 GiB の heap に収まる。#1330 の測定の前提は変わらない(この作業で製品の JS は変えていない)。

recommend: 応急の 12 GB は残す(実測の最大常駐量 7,662 MiB)。4 GB で通すには、link の JS に入る 412,513 個の C から hybrid への import の stub を消す必要がある。その設計の変更(dispatch 表の作り方)は、依頼者の判断を待つ。
