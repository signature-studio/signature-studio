# startup-breakdown-head: 今の HEAD の起動ステップの測り直しと、前の所見との比較

- 種別: 測定。製品の既定の動作は変えていない。変えたのは、起動の間に呼ばれた host の import を数える計数(`app/src/engine/startup-imports.ts`、`app/src/engine/fruity.ts`)と、測定ツールの stderr への出力(`tools/startup-breakdown/measure.mjs`)だけ。計数は戻り値と順序を変えない。
- 前の所見: `pm-work/findings/startup-breakdown-1329.md`(Issue #1329)。
- 判定の材料: 測定 9 回(HEAD の build。計数を入れる前の app)と、計数版の 3 回。全ての回で `engine-idle` に達し、段の時刻が出た。
- 数字は、すべて runner の値(並列数 4)。

## 0. 要点

- navigate → 最初の idle(navToIdleMs)の中央値は **14,406 ms**(前の所見 7,410 ms。+6,996 ms)。10 秒を超えている。
- 増加の約 9 割は、`engine_start → wasm_instantiated`(+3,407 ms)と `wasm_instantiated → idle`(+2,842 ms)。取得(download)の増加は 0.4 秒前後。
- `instantiate` の増加(40 ms → 3,447 ms)は、取得量ではなく、xmod の forwarder の組み立て。engine の import 405,795 件のうち 405,737 件が `env.f_<va>` で、この組み立ては、前の所見の後(2026-11-24 の commit)に入った。
- first_pixel は、今は最初の idle より約 6.2 秒**前**(中央値 8,163 ms。前の所見は idle の 356 ms 後)。P1 の読みは、どの印で終わりとするかで 8.2 秒にも 14.4 秒にもなる(#1330 で決める)。

## 1. 測り方

手順(この Issue の手順どおり):

1. build(HEAD 1b7453cd の作業ツリー。計測の時点の HEAD):
   - `npm run build --prefix app`(型検査と vite の build。00:17 UTC)。
   - `cargo build --release --locked --manifest-path lift/Cargo.toml`(target が既に在り、0.00 秒で済んだ)。
   - `node tools/place-plugin-dlls.mjs` → `{"placed":0,"present":191,"missing":0,"mismatch":0}`、終了 0。
   - `lift/target/release/fe-build engine` → 終了 0。`stage hybrid took 2100.6 s`(約 35 分)。
   - `lift/target/release/fe-build bundle` → 終了 0。約 27 分(01:30 → 01:57 UTC)。raw は manifest.json だけで、本体は `lift/out-app/bundle/br/fl-Oz/`(brotli)に在る。
2. 測る: `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"` を 3 回(1 回の実行で 3 起動。計 9 起動)。stderr は回ごとにファイルに残した。段の値は JSON の `phases`・`navToIdleMs`・`timelineIdle`。first_pixel は stderr の `marks` から、`first_pixel − idle` を計算した。
3. 計数版: app を計数の変更の後に build し、`measure.mjs` を 1 回(3 起動)。idle の印の詳細 `imports` を stderr から読んだ(§4)。

並列数と負荷(`os.loadavg()` の 1 分値。起動ごとに stderr に出ている):

| 実行 | 起動 | 並列数 | 1 分の負荷 |
|---|---|---|---|
| 1 回目 | 3 起動 | 4 | 1.96・3.33・3.48 |
| 2 回目 | 3 起動 | 4 | 2.10・2.36・2.50 |
| 3 回目 | 3 起動 | 4 | 2.23・2.37・2.78 |
| 計数版 | 3 起動 | 4 | (stderr に記録。本文は省略) |

起動の前の負荷は、1 回目が 0.68、2 回目が 1.39、3 回目が 2.11(`/proc/loadavg`)。前の所見の負荷は 1.34〜1.90 で、今回の方が高い。

前の所見と違う点(同じツールで比べられない点):

- **Chrome の版**: 前は 157.0.8103.78、今は 158.0.8127.36(この runner の google-chrome)。157 は手元に無く、版の寄与は測れていない。
- **engine wasm の大きさ**: 前は 168,996,523 B、今は 176,671,333 B(§3)。
- **負荷**: 上の表のとおり、今回の方が高い。
- **起動の数**: 前は 3 起動、今回は 9 起動(段の表)と計数版の 3 起動。
- **ツール**: 段の計算は同じ。計数版の stderr に `imports`(§4)が加わっただけ。
- **lazy の取得**: 今の bundle には lazy の 375 件・681,470,248 B がある(前の所見には無い)。engine_start から lazy_done まで続く(§2)。

## 2. 段の表

### 2.1 ステップ(9 起動の中央値と範囲。前は 3 起動)

| 段 | 定義 | 今 中央値 (ms) | 今 範囲 (ms) | 前 中央値 (ms) | 前 範囲 (ms) | 差 (ms) |
|---|---|---|---|---|---|---|
| fetchWasm | engine wasm の転送(resource timing の responseEnd − startTime) | 1,788.2 | 1,616.6〜1,997.3 | 1,358.3 | 1,301.3〜1,413.1 | +430 |
| compileWasm | compile_done − engine wasm の responseEnd | 317.3 | 299.1〜339.5 | 372.3 | 281.8〜376.8 | −55 |
| fetchPacks | seed pack と DLL pack(早い開始〜遅い終わり) | 1,419.2 | 1,320.6〜1,623.3 | 1,134.8 | 1,097.5〜1,270.2 | +284 |
| instantiate | wasm_instantiated − engine_start | 3,446.6 | 3,353.0〜3,724.5 | 40.0 | 35.1〜45.8 | +3,407 |
| idle | wasm_instantiated → 最初の idle(ゲストの起動) | 8,286.2 | 8,029.9〜8,580.3 | 5,444.5 | 5,425.8〜5,539.0 | +2,842 |
| first_pixel(idle からの差) | first_pixel − idle(stderr の marks) | −6,177.2 | −6,381〜−5,975 | +356.4 | 352〜362(3 回) | 符号が逆 |
| navToIdleMs | navigate → 最初の idle | 14,406.2 | 14,032.9〜15,222.4 | 7,410.1 | 7,369.3〜7,565.9 | +6,996 |
| timelineIdle | navigation start → 最初の idle | 14,394.9 | 14,028.9〜15,214.6 | 7,402.6 | 7,364.3〜7,553.6 | +6,992 |

参考(今回の値だけ): first_pixel の絶対値(navigate から)は中央値 8,163.1 ms(7,851.7〜8,975.3)。

### 2.2 区間(マークの差。9 起動の中央値)

| 区間 | 今 中央値 (ms) | 今 範囲 (ms) | 前 中央値 (ms) | 差 (ms) |
|---|---|---|---|---|
| navigate → page_script | 102.5 | 87.1〜437.4 | 102.2 | +0.3 |
| page_script → manifest_loaded | 17.3 | 13.8〜116.0 | 13.0 | +4.3 |
| manifest_loaded → download_done(取得) | 2,137.6 | 2,024.6〜2,321.7 | 1,709.2 | +428.4 |
| download_done → engine_start | 421.5 | 365.4〜513.4 | 91.9 | +329.6 |
| engine_start → wasm_instantiated | 3,446.5 | 3,353.0〜3,724.6 | 40.0 | +3,406.5 |
| wasm_instantiated → idle | 8,286.2 | 8,029.9〜8,580.3 | 5,444.5 | +2,841.7 |

今回の区間の中身(マーク。9 起動の中央値):

- download_start → download_done(4 つの取得が並列): 2,072.0 ms。br の転送量の合計は 65,714,946 B(engine wasm 19,415,530・seed pack 30,185,986・DLL pack 15,953,166・glue 160,264)。
- download_done → modal_removed 8.9 ms、modal_removed → reg_state 75.2 ms、pack_source_dll → glue_loaded 304.5 ms(glue の読み込み。raw 2,743,515 B)、glue_loaded → worker_ready 0.5 ms。
- wasm_instantiated → files_ready 55.3 ms、files_ready → main_start 1.5 ms、main_start → first_pixel 2,007.6 ms、first_pixel → idle 6,177.2 ms。
- lazy の取得は engine_start で始まり、lazy_done(navigate からの印の中央値 9,971.1 ms、範囲 9,577.9〜11,157.8)で終わる。lazy_wait の印は 9 起動とも 0 件。

## 3. 増減の分け方

### 3.1 取得量の増加(前と今の大きさ)

大きさは manifest の値(raw)と br の実ファイルの大きさ。前の所見は engine wasm の大きさだけを書いていた。他の値は、所見に書かれた近い時点の記録(`c5-ott-1337.md:75` と `plugin-architecture-limits.md:32`)。

| 項目 | 前の所見 (1329) | 近い時点の記録 (raw / br) | 今 (raw / br) |
|---|---|---|---|
| engine wasm | 168,996,523 B(raw) | 165,619,829 / 17,889,995 B(c5)。175,841,173 B(raw。#1545 の記録) | 176,671,333 / 19,415,530 B |
| seed pack | 所見に無し | 66,707,009 / 30,158,097 B(c5)。66,851,297 B(raw。#1545) | 66,876,446 / 30,185,986 B |
| DLL pack | 所見に無し | 77,444,112 / 15,953,166 B(c5。#1545 も raw は同じ) | 77,444,112 / 15,953,166 B |
| engine glue | 所見に無し | 1,338,788 / 101,557 B(c5)。2,313,776 B(raw。#1545) | 2,743,515 / 160,264 B |

- engine wasm: 前の所見の raw からは +7,674,810 B(+4.5%)。br は c5 の時点から +1,525,535 B(+8.5%)。
- packs: seed は #1545 の時点からほぼ同じ(+0.04%)。DLL は変わらない。1329 の時点の packs の大きさは、所見に無く確かめられない。
- glue: c5 の時点から +1,404,727 B(raw)、br は +58,707 B。

### 3.2 navToIdleMs の増減の分け方(中央値の差。+6,996 ms)

| 区間 | 差 (ms) | 分類 |
|---|---|---|
| navigate → page_script、page_script → manifest_loaded | +4.6 | (なし) |
| manifest_loaded → download_done | +428.4 | (i)・(ii) の混在。下に分ける |
| download_done → engine_start | +329.6 | (i) の glue(取得量の大きさ)と、(ii)(モーダル・reg・Worker) |
| engine_start → wasm_instantiated | +3,406.5 | (ii)。取得量では説明できない(下) |
| wasm_instantiated → idle | +2,841.7 | (ii)。ゲストの起動 |

(中央値の差は加法的でないので、合計の +6,996 とは 15 ms ずれる。)

(i) 取得量の増加に入る分(推定):
- download のウィンドウの線形分: ウィンドウ 2,072 ms × 追加の br 分(約 1.58 MB ÷ 65.7 MB = 2.4%)≈ **+50 ms**(推定)。
- glue の読み込み(pack_source_dll → glue_loaded)304.5 ms。前の所見には glue の時間が無く、大きさも無いので、増えた分は**上限で約 0.3 秒**(推定)。
- (i) の合計: **約 0.1〜0.4 秒**(推定)。

(ii) 取得量が同じでも増えた分(前の所見の後の変更による。実測):
- **engine_start → wasm_instantiated(+3,407 ms)**: xmod の forwarder の組み立て。下の 3.3。
- **wasm_instantiated → idle(+2,842 ms)**: ゲストの起動。内訳は 3.4 と §4。
- download のウィンドウの、大きさで説明できない分: +約 0.38 秒(packs の大きさはほぼ同じ)(推定。負荷と Chrome の版の寄与を含む)。

(ii) の合計は、Δ の約 9 割(6,248 ms)。

### 3.3 instantiate の増加の原因(実測と、コードの位置)

- engine wasm の import 405,795 件のうち、405,737 件が `env.f_<va>`(function)。残りの 58 件は、env の 48 件(`memory` 1 件と `fle_*`・`exit` など)と、wasi_snapshot_preview1 の 9 件。(`WebAssembly.Module.imports` から数えた値。計数の表とは別。)
- `app/src/engine/xmod.ts` の `installXmod` が、`instantiateWasm` の中で `WebAssembly.instantiate(engine)` の前に、`forwarders(names)` で 405,737 関数の wasm module を JS の配列から組み立て、`new WebAssembly.Module` と `new WebAssembly.Instance` で作る。その export を env に入れてから、engine を instantiate する。
- この仕組みは commit 212eaf59(2026-11-24)で入った。前の所見の計測(commit bd5f6db6、2026-11-22)は、これより前。
- Worker の CPU プロファイル(§4.2。1 回。計測の値とは別の実行)で、instantiate のウィンドウ(3.80 s)の内訳:
  - JS の組み立て: 名前の符号化 `str`(0.73 s)、forwarders(0.64 s)、installXmod(0.45 s)、セクション helper(0.14 s)、その他の JS(0.21 s)。計 2.17 s。
  - GC: 0.54 s。
  - V8: forwarder の Instance(0.45 s)、WebAssembly.instantiate(0.29 s)、Module.imports の列挙(0.19 s)、new WebAssembly.Module(0.10 s)。計 1.03 s。
  - 開始関数 `__wasm_init_memory`(受動データの初期化): 0.01 s。
- 組み立ての JS と GC の割合はウィンドウの **約 76%**。中央値 3,446.6 ms に当てると、約 2.6 秒(推定)。

### 3.4 idle の増加(+2,842 ms)の中身

- 計数(§4)で、JS の host import の呼び出しは、1 起動あたり中央値 360,970 回・468 ms(計数の負荷を含む)。idle の 8.3 秒の 5.6%。
- プロファイル(§4.2)の idle のウィンドウ(9.33 s。プロファイル付きの実行)の内訳: wasm の関数 52%、(program)(JS・wasm のフレームが無い)44%、JS 3%、GC 1%。
- 前の所見には、idle のウィンドウの内訳が無い。増えた原因は、この測定だけでは決められない。

## 4. ゲストの起動の上位 20 件

### 4.1 host import(計数版。3 起動の中央値)

ウィンドウ: wasm_instantiated → 最初の idle。計数の対象は、engine の env と wasi_snapshot_preview1 にある関数(glue と hostfiles)。`f_<va>` は数えない(§6)。名前は 29 件(上限 256 件の内)。合計は中央値で 360,970 回・467.9 ms。

| 順 | 名前 | 回数 | 合計 ms | 1 回あたり µs | 合計 ms の範囲(3 起動) |
|---|---|---|---|---|---|
| 1 | fd_write | 18,427 | 122.2 | 6.6 | 56.9〜136.3 |
| 2 | fle_js_reg_put | 77 | 107.1 | 1,390.9 | 94.5〜120.7 |
| 3 | fle_js_consumed | 282,840 | 62.0 | 0.22 | 58.8〜72.7 |
| 4 | fle_js_input_poll | 52,895 | 55.1 | 1.04 | 45.4〜76.8 |
| 5 | fd_pread | 2,009 | 40.7 | 20.3 | 39.4〜41.0 |
| 6 | emscripten_resize_heap | 2 | 23.3 | 11,650 | 14.4〜24.0 |
| 7 | fd_read | 214 | 10.6 | 49.5 | 10.0〜11.0 |
| 8 | __syscall_stat64 | 1,706 | 8.0 | 4.7 | 8.0〜13.4 |
| 9 | fle_js_xmod_load | 5 | 6.3 | 1,260 | 5.8〜16.0 |
| 10 | fle_js_publish | 186 | 4.3 | 23.1 | 3.8〜7.3 |
| 11 | __syscall_openat | 136 | 2.0 | 14.7 | 2.0〜2.9 |
| 12 | fle_js_now | 2,175 | 1.4 | 0.6 | 1.4〜1.7 |
| 13 | fle_js_rewrite | 52 | 0.9 | 17.3 | 0.8〜2.9 |
| 14 | __syscall_fstat64 | 125 | 0.8 | 6.4 | 0.8〜0.9 |
| 15 | fle_js_pulse | 10 | 0.6 | 60.0 | 0.6〜0.7 |
| 16 | clock_time_get | 7 | 0.2 | 28.6 | 0.2〜0.3 |
| 17 | environ_sizes_get | 1 | 0.2 | 200 | 0.2 |
| 18 | environ_get | 1 | 0.2 | 200 | 0.2 |
| 19 | fle_js_unlock | 4 | 0.2 | 50.0 | 0.2 |
| 20 | _emscripten_init_main_thread_js | 1 | 0.1 | 100 | 0.1〜0.2 |

読み: 上位 4 件で 346 ms(合計の約 74%)。最も大きい回数は `fle_js_consumed`(28 万回)と `fle_js_input_poll`(5 万回)で、どちらも 1 回の時間は短い。起動の間に、入力の確認が繰り返し呼ばれている(待ちの形かどうかは未確認)。`fle_js_reg_put` は 1 回 1.4 ms で、77 回。計数の負荷(呼び出しごとの時刻の取得)は、この表の時間に入っている。

### 4.2 Worker の CPU プロファイル(1 回。計測の値とは別)

計測の起動とは別に、Worker のプロファイラ(サンプリング 500 µs)を付けて 1 回起動した(`Profiler` を Worker の CDP セッションに付けた)。wasm の関数名は `lift/out-app/hyb/wasm-func-names.tsv` で引いた。プロファイル付きの実行は、ウィンドウが約 1 割長い(instantiate 3.80 s に対し、計測の中央値 3.45 s。idle 9.33 s に対し 8.29 s)ので、割合を読む。

instantiate のウィンドウ(3.80 s):

| 項目 | 秒 | 割合 |
|---|---|---|
| `str`(名前の符号化。JS) | 0.729 | 19.2% |
| `forwarders`(JS の配列で forwarder の wasm を組み立てる) | 0.644 | 17.0% |
| GC | 0.536 | 14.1% |
| V8: forwarder の Instance(export 405,737 件) | 0.454 | 12.0% |
| `installXmod`(JS) | 0.453 | 11.9% |
| V8: WebAssembly.instantiate(import の解決) | 0.291 | 7.7% |
| V8: WebAssembly.Module.imports の列挙 | 0.191 | 5.0% |
| セクション helper(JS) | 0.140 | 3.7% |
| V8: new WebAssembly.Module | 0.095 | 2.5% |
| その他の JS(無名・create・bind など) | 0.206 | 5.4% |
| wasm `__wasm_init_memory`(開始関数) | 0.010 | 0.3% |

idle のウィンドウ(9.33 s):

| 項目 | 秒 | 割合 |
|---|---|---|
| (program)(JS と wasm のフレームが無い) | 4.071 | 43.6% |
| wasm の関数(合計) | 4.846 | 52.0% |
| JS(worker と glue) | 0.310 | 3.3% |
| GC | 0.079 | 0.8% |

wasm の関数(自己時間の上位。ウィンドウの割合):`f_127c600` 0.254 s(2.7%)、`f_2120cb0` 0.172 s(1.8%)、`fle_hyb_dispatch` 0.145 s(1.6%)、`vs_block` 0.137 s(1.5%)、`f_33d6e70` 0.106 s(1.1%)、`unnamed_525839` 0.100 s(1.1%)、`f_476e000` 0.089 s(1.0%)、`f_344fcf0` 0.082 s(0.9%)、`unnamed_530699` 0.073 s(0.8%)、`fle_cc` 0.072 s(0.8%)。上位 10 件で wasm の 26%。残りは長い尾で、1 件の集中は無い。

## 5. 直す候補(推定。直さない)

効きの大きい順。見込みは、どの測った値から計算したかを添えた。実測・推定の区別は行頭に書いた。

1. 推定: **instantiate の forwarder の組み立て**(xmod の forwarders と、名前の符号化・import の列挙)。見込み **約 2,600 ms(上限)**。計算: instantiate の中央値 3,446.6 ms × 組み立ての割合 76%(§4.2 のウィンドウの JS・GC・列挙の分 2.90 s ÷ 3.80 s)。残るのは V8 の Instance・instantiate・Module(約 0.8 s)。直し方の候補は、build 時に forwarder を作って読み込むこと、名前を 1 回だけ符号化すること、必要な f_ だけを供給すること。
2. 推定: **idle の中の (program)**(JS・wasm のフレームが無い時間)。見込み **約 3,600 ms(上限)**。計算: idle の中央値 8,286.2 ms × (program の割合 43.6%)。原因は未確認(§6)ので、直す前に原因を確かめる。
3. 推定: **lazy の取得の重なり**(681 MB・375 件を engine_start から lazy_done まで、idle と重ねて取っている)。見込み **未測定**(idle の増加 +2,842 ms が上限の目安)。確かめ方: lazy の取得を最初の idle の後に回す版で、3 起動ずつ比べる。
4. 推定: **取得の転送量**(wasm の br 19.4 MB。全体の br の 29.5%)。見込み **約 300 ms**。計算: download のウィンドウ 2,072.0 ms × 29.5% × 1/2(転送を半分にした場合)。
5. 実測(計数込み): **起動の間の JS 呼び出し**(fd_write 18,427 回、fle_js_reg_put 77 回、fle_js_consumed・fle_js_input_poll の計 約 33 万回)。見込み **約 300 ms(上限)**。計算: 上位 4 件の合計 346 ms(計数の負荷を含むので、上限の目安)。

## 6. 確認できなかった物(理由つき)

- **1329 の時点の pack の大きさ**: 前の所見に無い。近い時点の値(§3.1)は、packs がほぼ同じことを示すが、1329 の値そのものではない。
- **Chrome の版の寄与**: 前は 157、今は 158。手元に 157 が無く、版を変えて測れなかった。instantiate の増加は、コードの位置(xmod の組み立て)とプロファイルの内訳から説明できるが、版の寄与は 0 とは言えない。
- **f_<va> の呼び出し(wasm から wasm)の回数と時間**: JS を通らないので、JS の計数では数えられない。forwarder の形を変えて数えると、JSPI の前提(JS のフレームを挟まない)が崩れる。数えるには、C 側の計数が要り、engine の build(約 35 分)と bundle(約 27 分)が要る。そのため、idle の wasm の 52% の内訳は、関数の名前の表でしか言えない。
- **(program) の 4.07 秒(idle のウィンドウの 44%)**: プロファイルの samples に JS と wasm のフレームが無い(根が (program) だけ)。原因は未確認。候補は、wasm が JSPI の別のスタックで走っていて、プロファイラがフレームを辿れないこと、または wasm の遅延コンパイル。確かめるには、Chrome の V8 の flag を変えた計測が要る。
- **lazy の取得の重なりの効果**: A/B をしていない。lazy_wait の印は 0 件なので、engine が lazy の取得を待った跡は無い。CPU・網・OPFS の取り合いは、測っていない。
- **first_pixel が idle より前に出る理由**: 未確認。描画の印(render worker の最初の desktop の描画)が、engine の idle より前に出ている。前の所見では idle の 356 ms 後だった。
- **負荷**: 今回の 1 分の負荷は 2.0〜3.5(前は 1.3〜1.9)。段の値に負荷がどれだけ効いたかは、分けられない。
- **計数の負荷**: 呼び出しごとに時刻を 2 回取るので、計数版の値は、計数の無い版より大きい(数十 ms の程度と見込まれる)。計数版の navToIdleMs は 14,287〜14,599 ms(中央値 14,559 ms)で、計数の無い 9 起動(14,406 ms)と同じ範囲に入る。
- **プロファイルの 1 回**: 1 起動だけ。サンプリングの負荷でウィンドウが約 1 割長い。割合で読んだ。
- **P1 の値の読み**: 10 秒の判定は、どの印で終わりとするかで変わる(#1330 で決める)。この所見は、印ごとの値を出すだけで、判定はしない。

recommend: 効きが大きいのは、instantiate の forwarder の組み立て(実測 3,447 ms のうち約 2.6 秒。推定の見込み)と、idle の中の (program)(約 3.6 秒。推定の上限。原因は未確認)。次に直すのは、instantiate の forwarder の組み立て(#1330 で、build 時に作る形にする。見込み約 2.6 秒)。(program) の原因は、直す前に flag の実験で確かめる。
