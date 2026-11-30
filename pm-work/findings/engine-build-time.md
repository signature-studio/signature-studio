# fe-build engine の build 時間(Issue #1568)

結論: engine total は、基準 2,636.6 s(約 44 分)から、変更後 1,799.6 s(約 30 分)になった。受け入れの 3,600 s 以下を満たす。engine.wasm の sha256 は、取り込み前の tree で基準と一致する(出力は変わっていない)。取り込み後の tree(upstream の変更を含む)の sha256 は基準と違う。その違いは upstream 由来(4 を参照)。取り込み後の tree も 1,774.1 s で受け入れの式を通った。この runner では、基準の時点で既に 3,600 s の内だった(依頼時点の 60〜110 分の実測より速い日)。変更の効きは、その余裕を増やすこと、直列ステップの CPU の使い方を変えたこと。

## 1 測り方

- 段の計測(a): `fe-build engine` が、段ごとに `stage <name> took <s> s, cpu <p> %` を標準出力に出し、終わりに段の表と `engine total took <s> s` を標準エラーに出す。CPU 使用率は `/proc/self/stat` の utime・stime・cutime・cstime の増分 ÷(段の実時間 × 4 cpu)× 100。clock tick は `getconf CLK_TCK`(100)。新しい crate と引数・環境変数は足していない(commit f68d2d97)。
- 基準: (a) を入れた binary(HEAD 1f1f9805 + (a))で、`npm run build --prefix app` → `cargo build --release --locked --manifest-path lift/Cargo.toml` → `rm -rf lift/out-app/b2d-src lift/out-app/gen` → `node tools/place-plugin-dlls.mjs` → `lift/target/release/fe-build engine` を、前景で 1 回。開始 07:01:09 UTC、終了 07:45:06 UTC。段の表は `$RUNNER_TEMP/engine-base.log`。
- 変更後: (b)(c)を入れた後、受け入れの式の build を、前景で。キャッシュ(`lift/out-app/obj-cache`)は空の状態(冷えた build)。開始 07:51:13 UTC、engine の終了 08:21:14 UTC(30 分)。段の表は `$RUNNER_TEMP/engine.log`。その後の bundle と起動確認は、受け入れの式の残りとして前景で実行した(4 の sha256 と、6 の起動確認の結果は、この run のもの)。
- runner: 4 vCPU、メモリ 15 GB。
- 変更の commit: f68d2d97(a)、a90d6bf0(b)、142982fa(c)、所見 1c8495ec。
- 取り込み後: origin/main を `git pull --no-rebase --no-edit` で取り込んだ(merge 19322f35。衝突なし)。取り込み後の tree で、受け入れの式を、前景で、冷えた状態から再実行: build 09:11 UTC、engine の終了 09:41 UTC(1,774.1 s)、bundle の終了 10:02 UTC、起動確認 engine-idle。段の表は 2 の「取り込み後」の行を見る。

## 2 段階の表

段の名前は、括弧の内訳を省いた(compile は「rt 92・h 14・gen 58・b2d 1、計 165 step」)。CPU は段の間の増分で、4 cpu に対する割合。

| 区分 | 段 | 実時間 (s) | CPU (%) |
|---|---|---:|---:|
| 基準 | plugins | 0.2 | 23.0 |
| 基準 | lists | 151.1 | 95.6 |
| 基準 | lowered-all | 0.0 | 25.2 |
| 基準 | blend2d | 0.7 | 2.2 |
| 基準 | blend2d-compile | 20.6 | 84.3 |
| 基準 | blend2d-archive | 0.1 | 22.4 |
| 基準 | gen | 90.7 | 25.0 |
| 基準 | units | 0.0 | 0.0 |
| 基準 | compile | 424.1 | 92.3 |
| 基準 | compile-extra | 21.7 | 98.6 |
| 基準 | hybrid-n0 | 586.1 | 25.0 |
| 基準 | link | 302.6 | 26.5 |
| 基準 | wasm-opt | 81.1 | 81.5 |
| 基準 | hybrid | 957.5 | 46.5 |
| 基準 | engine total | 2636.6 | - |
| 変更後 | plugins | 0.2 | 19.0 |
| 変更後 | lists | 139.6 | 95.4 |
| 変更後 | lowered-all | 0.0 | 25.0 |
| 変更後 | blend2d | 0.0 | 37.6 |
| 変更後 | blend2d-compile | 19.6 | 85.8 |
| 変更後 | blend2d-archive | 0.1 | 22.3 |
| 変更後 | gen | 80.9 | 24.7 |
| 変更後 | units | 0.0 | 0.0 |
| 変更後 | compile | 380.8 | 91.8 |
| 変更後 | compile-extra | 21.7 | 98.5 |
| 変更後 | hybrid-n0 | 211.6 | 94.9 |
| 変更後 | link | 304.2 | 26.4 |
| 変更後 | wasm-opt | 84.2 | 80.8 |
| 変更後 | hybrid | 556.6 | 94.9 |
| 変更後 | engine total | 1799.6 | - |

注: 基準と変更後の compile(424 s と 381 s)、lists(151 s と 140 s)の差は、変えていない段の run ごとの揺れ。変えた段は hybrid-n0 と hybrid だけ。

取り込み後の tree(冷えた状態。merge 19322f35。段の値のみ): plugins 0.2、lists 143.0、gen 84.8、compile 414.3、compile-extra 24.4、hybrid-n0 226.5(CPU 95.5 %)、link 323.5、wasm-opt 78.6、hybrid 459.1(CPU 93.7 %)、engine total 1,774.1。

参考(温かいキャッシュの再実行。同じ変更後の binary): plugins 0.2 s、lists 145.2 s、gen 81.4 s、compile 1.8 s(CPU 34 %)、compile-extra 0.4 s、hybrid-n0 213.6 s、link 287.7 s、wasm-opt 77.0 s、hybrid 545.5 s、engine total 1,353.6 s。

## 3 効いた変更・効かなかった変更

効いた変更:

- hybrid-n0: 586.1 s → 211.6 s(−374 s)。CPU 25.0 % → 94.9 %。`lift/crates/fe-wasmgen/src/hybrid.rs` の `n0()` で、モジュールごとの compile を `par_map`(ワーカー = available_parallelism、既定 4)で並列にした。`exports.rsp` は BTreeSet で集めるので、順序に依らない。
- hybrid: 957.5 s → 556.6 s(−401 s)。CPU 46.5 % → 94.9 %。`hybrid()` で、モジュールごとの compile・check・`wasm-opt -Oz`・分離モジュールの書き出しを並列にした。結果は `modules` の順に集め、`wasm-merge` に渡す引数の順は元のまま。
- 共有の状態の確認(並列にする前): fe-wasmgen の中にはスレッドが無い。compile の中で設定して読む共有の static は 3 つだけあった。`rcgen::HELPER`(関数番号。`install` が設定)、`lib.rs` の `INDIRECT_READS_RAX`、`xabi::XMEM`。3 つとも thread-local にした(値は、同じ compile の中で設定して読むので、スレッドごとの値で同じ結果になる)。`lower::MX_FORCE_SLOW` と `locshare::LOCSHARE_*` は CLI と試験だけが設定し、engine の引数では既定の false のまま、共有の書き込みは無い。`thread_local!` の `wasm.rs` の状態は、各 compile の先頭でリセットされる(lib.rs の compile)。
- メモリ: 4 本同時のピークを、単独の compile で測った: FLEngine_x64.dll(hyb-args の fle)は最大常駐 1,008,788 kB(74.6 s)、dsp_ippv2_x64.2000000.dll は 1,796,572 kB(86.6 s)。他の 39 モジュールは DLL が 3〜7 MB なので、4 本同時でも数 GB と見込む(推定。この 2 つ以外は未測定)。15 GB は超えない見込み。

効かなかった、または変えなかった段:

- link(302.6 s、CPU 26.5 %)。1 回の emcc(wasm-ld と、node で動く acorn-optimizer)。step の中に並列の余地が無い。段の依存も崩せない(`link` は `hybrid-n0` が書く `exports.rsp` を読む)。変えていない。
- wasm-opt(84.2 s、CPU 80.8 %)。`link` の出力を読む 1 回の呼び出し。CPU は既に 80 % 程度で、並列化の余地は小さい。変えていない。
- gen(80.9 s、CPU 24.7 %)。`fe-lift gen-all` の 1 プロセス。並列化は fe-lift の内部の変更が要るので、この Issue の範囲外。次の候補。
- hybrid-n0 と compile の重ね: hybrid-n0 は object を読まないので重ねられる。ただし compile が CPU を 92 % 使うので、重ねても得るのは末尾の空きの数十秒と見込む。変えていない。
- 出力に効かない段の除去: 候補は見つけていない。`units` は後続ステップが使う一覧を作る(0 s)。`hybrid` の `Copy(wasm-func-names.tsv)` は、bundle が読むかを確かめていない。どちらも取り除いていない。
- 変えたのは、並列化と object の再利用(c)だけ。sha256 は変わっていない(4 で確認)。

## 4 engine.wasm の sha256

- 基準: `c0a8c65bb63da76d1ca0790c6482142f16c0a7c3f2e181c9f1ef754e50651c58`
- 変更後: `c0a8c65bb63da76d1ca0790c6482142f16c0a7c3f2e181c9f1ef754e50651c58`(一致)
- 取り込み後の tree(merge 19322f35): engine.wasm の sha256 は `3aa8e4c7fbe6d35a32e28d3cbb2b52d951c3c9e402fbbe598f7e16890bfe7fb9`。基準と違う。違いは取り込みで入った upstream の変更による: `git diff 1c8495ec HEAD -- lift` の 26 ファイル(`lift/crates/fe-wasmgen/src/lower.rs` と `lib.rs`、`lift/harness/hyb/n0.args` の `--hybrid-mx` の削除、`hybrid()` の `--hybrid-mx` の削除、`lift/harness/hyb/lists/lowered-fruity_delay2.txt` の追加、runtime の C など)。この所見の sha256 一致は、取り込み前の tree で確かめた。取り込み後の tree で (b)(c) だけを外した基準 build は取っていない(6)。取り込み後続ステップ階の値: hybrid-n0 226.5 s、hybrid 459.1 s、compile 414.3 s、link 323.5 s、wasm-opt 78.6 s、engine total 1,774.1 s(冷えた状態)。
- 補足: (c) で `-MMD -MF` を compile に足した。その object が基準の object と一致することも、個別に確かめた(`lift/runtime/fle_acm.c` の object と、`lift/out-app/gen/src/m1-00.c` の object を、同じ引数で再コンパイルし、基準の object と sha256 が一致)。

## 5 コンパイルの結果の再利用(c。実装済み。受け入れは冷えた状態で測った)

実装は `lift/crates/fe-build/src/main.rs`(commit 142982fa)。対象は、`compile`(`compile_unit`)、`compile-extra`(`CompileList`)、`blend2d-compile`(`blend2d_compile_steps`)の compile。計画の表示の文字は従来の `Run` と同じで、計画のテストの期待値は変えていない。

- キーは 2 段階:
  - prekey = sha256(`emcc --version` の出力、引数の各行、`@file` の内容、ソースの sha256)。
  - キー = sha256(prekey、依存ヘッダの sha256 の列)。依存ヘッダは `-MMD -MF` の make 形式から取る(継続行をつなぐ。エスケープや別の target、読めないファイルがあれば、その compile は保存しない)。
- 保存先: `lift/out-app/obj-cache/`(固定)。`<鍵>.o` が object、`<prekey>.headers` が前回の依存ヘッダの一覧。
- 動き: `<prekey>.headers` が在り、その依存でキーを作った `<鍵>.o` が在れば、複写する(コンパイルしない。`cache hit: <obj>` を出す)。無ければ、`-MMD -MF` を付けてコンパイルし、object と `.headers` を保存する。
- 冷えた build の結果: `obj-cache` に 458 組(`.o` 458、`.headers` 458)、容量 267 MB。
- 効きの実測(温かいキャッシュで、同じ engine を再実行。08:47:26 → 09:10:00 UTC): 458 件すべて `cache hit`。compile 1.8 s(冷えた時 380.8 s)、compile-extra 0.4 s(21.7 s)、blend2d-compile 0.5 s(19.6 s)。3 段階の合計は 2.7 s(冷えた時 422 s)。engine total は 1,353.6 s。engine.wasm の sha256 は基準と一致(`c0a8c65b…1c58`)。複写した object は、コンパイルした object と同じバイト列。
- 一部の入力だけが変わった run では、変わった unit だけをコンパイルする(未測定。キーの作りから見て、そうなる)。
- runner 間での保存と復元(案。`.github/` は変えていない。PM 側の作業者が行う): `e2e.yml` の `fe-build engine` の前に `lift/out-app/obj-cache` を `runs-on/cache` で復元し、engine の後に保存する。キーは固定の接頭辞(例 `obj-cache-v1-`)で十分。キーが内容の hash なので、古い entry は当たらないだけで害は無い。保存の容量は run ごとに増えるので、上限を決める(例: 最後に使われてから N 日の entry を消す)。
- 既知の限界: 依存ヘッダの検索の経路の変化(同じ名前の新しいファイルが先に見つかる)は検出しない。依存ヘッダの内容の変化は検出する。

## 6 確認できなかった物(理由つき)

- 再利用の効き: 温かいキャッシュの再実行を 1 回測った(5 を参照)。runner 間の復元(`runs-on/cache`)は未実装で、CI の実時間の効きは未測定。一部だけ入力が変わった run の効きも未測定。
- 4 本同時のピークのメモリ: 測ったのは単独の 2 モジュールだけ。他は推定。`wasm-opt -Oz` の子プロセスのメモリも未測定。
- 基準の 60〜110 分: この runner では再現しなかった(基準は 44 分)。依頼時点の実測との差は、runner の日による差と見る。
- bundle と起動確認(取り込み前の tree。08:22:50 → 08:45:42 UTC、bundle の exit 0): 起動確認の結果は、state が engine-idle、standIn が false、error が null、elapsedMs が 13,208(20,000 以下)。取り込み後の tree でも、bundle(09:41 → 10:02 UTC)の exit 0、起動確認 engine-idle、standIn false、elapsedMs 10,172。
- 取り込み後の tree の基準 build(取り込みの内容を入れたまま (b)(c) を外した build)は取っていない。時間の上限のため。取り込み後の sha256 の違いを (b)(c) のせいにしないための切り分けは、この所見では行っていない。
- テスト: `cargo test -p fe-build` は 35 件すべて通った(`plans_match_recorded_texts`・`the_real_plan_has_its_stages_in_order`を含む。#1540 の 2 件も通った)。`cargo test -p fe-wasmgen --lib`(1 件)と `--bins`(7 件、hybrid の単体テストを含む)も通った。
- `guard/flags.sh` と `guard/scan.sh` は、変更分に対して 0 件(この所見を書く前に確認。所見を書いた後の scan は、受け入れの式の最終ステップ)。
