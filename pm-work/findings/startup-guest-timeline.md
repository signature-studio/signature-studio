# startup-guest-timeline: 起動の間のエンジン(guest の Worker)の CPU を関数の時系列で見る(Issue #1579)

- 区分: 「実測」は、この作業の runner での測定(下の出力・数字)。「推定」は、実測からの計算や推論。「確認できない」は、この道具では確かめられなかった物。
- 製品は変えていない(実装なし。6 節)。プロファイルを付けるための診断の道具(CDP の Profiler を付ける一時のスクリプト)は commit しておらず、測ったあと消した。
- 元の数字: `pm-work/findings/startup-fps-timeline.md` 3.1 節(プロファイルの版の割合)と、`pm-work/findings/startup-breakdown-head.md` 4.2 節(instantiate の内訳。今回の build では別の値になった。6 節)。
- 結論(要点): 起動の間(first_pixel から idle まで)の guest の CPU は、関数が 73 %、V8 の `(program)` が 25 %。描画の無い区間では、host の往復がほぼ無く、guest の計算と `(program)` だけが進んでいる。候補のうち効きが大きいのは、instantiate(#1565 の領域)と `(program)`(機構は未確認)。小さく安全で 0.3 秒以上の物は無いので、実装は入れなかった。

## 1. 測り方

- build(HEAD。1 回だけ): `npm run build --prefix app`・`cargo build --release --locked --manifest-path lift/Cargo.toml`・`rm -rf lift/out-app/b2d-src lift/out-app/gen`・`node tools/place-plugin-dlls.mjs`(`{"placed":0,"present":191,"missing":0,"mismatch":0}`)・`lift/target/release/fe-build engine`(exit 0。総計 2,839 s。`hybrid` 698 s・`link` 543 s)・`lift/target/release/fe-build bundle`(exit 0。約 31 分)。
- 起動の確認(同じ bundle。`tools/startup-breakdown/measure.mjs`、計測の版ではない): 3 起動とも `engine-idle`、`error` null(値は 6 節)。
- プロファイル(測定の版。commit しない): Chrome(headless。`tools/boot-check/cdp.mjs` の起動と、`measure.mjs` と同じ隔離の引数)。ページは 3840 × 2160 の表示を DPR 1 で作った(e2e の `4k-dpr1` と同じ大きさ)。`Target.setAutoAttach` で、ページの Worker のうち `static/worker-*.js`(エンジンの Worker)だけに、`Profiler`(サンプリング 500 µs)を付けた。描画の担当(render-worker)と音声の worklet には付けていない(付けると起動が約 2 倍遅くなった。最初の版で確かめた)。
- 時刻の合わせ: Worker の `Profiler.stop` の直前に、ページの `performance.now()` を読んだ(`pe`)。サンプルの時刻 = `pe + (t − endTime) / 1000`(±数 ms。`endTime` は Profiler の開始からの TimeTicks)。区間の値(表の秒)は、各サンプルの「次のサンプルまでの間隔」で重みをつけた。
- 区切り: 葉のフレームで分けた。`(program)`・`(garbage collector)`・`(idle)` はその名前。`wasm://` の URL のフレームは「guest の wasm」(`wasm-function[N]` の N を `lift/out-app/hyb/wasm-func-names.tsv` の行 N で名づけた。表の名前は、C の関数と blend2d の関数だけで、FL の関数は `f_<va>` の名前が無い)。`instantiate`・`Module`・`Instance`・`imports`・`receiveInstance` と、`js-to-wasm`・`wasm-to-js` の包み役は「V8 の WebAssembly API」。`http`・`blob:` の URL の JS は「JS」。残りは「V8 の他」。
- 描画の時刻: ページの `window.__app.displayFrameTimes`(エポック ms。`timeOrigin` を引いてページの時計にした)。
- プロファイルの run は 3 回。1 回目は 3 つの Worker(エンジン・描画・音声の worklet)に全部付けた版で、負荷が大きすぎたので表には使わなかった。2 回目はエンジンだけの版(表示は読まず、起動の間の guest 73.6 %・`(program)` 23.9 %)。3 回目(表示を読む版)が本体で、表と区間の値はこの run。2 回と 3 回の割合は近い(guest 73.6 % と 72.7 %、`(program)` 23.9 % と 24.6 %)。
- プロファイラの負荷: 起動の間(first_pixel → idle)は、プロファイル付きで約 9.7 秒、付け無しの版(6 節)で約 7.2 秒。約 1.34 倍。総時間の割合で読み、秒は付け無しの版の推定の式(k = 1.3〜1.34)で換算した値を別に書く。

## 2. 区間の表(0.5 秒ごと。起動の間の全区間。3 回目の run)

ページの時計(navigate からの秒)。起動の間は first_pixel 6.61 s から idle 16.26 s。最初と最後の区間は、起動の間の端だけ(秒は区間の中の秒)。列: guest の wasm・JS・`(program)`・V8 の WebAssembly API・GC・V8 の他・空き の割合(%)、区間の秒、その区間で長い JS の葉(ms)。

| 区間(s) | guest wasm % | JS % | (program) % | V8 WebAssembly API % | GC % | V8 他 % | 空き % | 秒 | 長い JS の葉(ms) |
|---|---|---|---|---|---|---|---|---|---|
| 6.5-7.0 | 76.9 | 0.6 | 19.3 | 0.1 | 0.0 | 3.1 | 0.0 | 0.39 | now:11,An:1,(anon):1 |
| 7.0-7.5 | 31.0 | 0.2 | 65.5 | 0.0 | 0.1 | 0.4 | 2.8 | 0.50 | now:2,handover:1,Gt:1 |
| 7.5-8.0 | 46.6 | 0.1 | 52.0 | 0.2 | 0.0 | 1.1 | 0.0 | 0.50 | now:6,_fle_js_input_poll:1 |
| 8.0-8.5 | 60.2 | 0.4 | 37.3 | 0.2 | 0.0 | 1.8 | 0.0 | 0.50 | now:9,(anon):2 |
| 8.5-9.0 | 52.7 | 1.0 | 44.5 | 0.0 | 0.0 | 0.7 | 1.1 | 0.50 | now:3,E:3,add:1 |
| 9.0-9.5 | 63.9 | 0.4 | 34.9 | 0.2 | 0.0 | 0.6 | 0.0 | 0.50 | now:3,An:1,fleInputPoll:1 |
| 9.5-10.0 | 76.6 | 0.6 | 20.6 | 0.8 | 0.0 | 1.4 | 0.0 | 0.50 | now:7,fle_js_now:1,Gt:1 |
| 10.0-10.5 | 77.0 | 0.6 | 20.1 | 0.5 | 0.0 | 1.8 | 0.0 | 0.50 | now:9,(anon):1,jn:1 |
| 10.5-11.0 | 80.0 | 0.5 | 18.8 | 0.1 | 0.0 | 0.7 | 0.0 | 0.50 | now:3,(anon):1,An:1 |
| 11.0-11.5 | 56.8 | 1.5 | 39.9 | 0.0 | 0.2 | 0.6 | 1.0 | 0.50 | (anon):3,now:2,_fle_wasm_thread_switch:1 |
| 11.5-12.0 | 79.7 | 2.5 | 14.5 | 0.1 | 0.0 | 2.0 | 1.2 | 0.50 | postMessage:6,(anon):4,Z:3 |
| 12.0-12.5 | 72.4 | 1.6 | 24.5 | 0.6 | 0.0 | 0.5 | 0.5 | 0.50 | (anon):3,fle_js_now:2,now:2 |
| 12.5-13.0 | 88.9 | 0.9 | 9.8 | 0.0 | 0.0 | 0.2 | 0.1 | 0.50 | (anon):3,add:1,get buffer:1 |
| 13.0-13.5 | 88.7 | 0.2 | 9.8 | 0.1 | 0.0 | 1.1 | 0.0 | 0.50 | now:6,(anon):1,fle_js_publish:0 |
| 13.5-14.0 | 77.2 | 0.1 | 19.6 | 0.7 | 0.0 | 2.4 | 0.0 | 0.50 | now:12,(anon):1 |
| 14.0-14.5 | 83.0 | 0.5 | 15.2 | 0.1 | 0.0 | 1.1 | 0.1 | 0.50 | now:3,_fd_write:2,postMessage:2 |
| 14.5-15.0 | 83.7 | 0.7 | 14.3 | 0.3 | 0.0 | 0.7 | 0.2 | 0.50 | now:3,(anon):1,postMessage:1 |
| 15.0-15.5 | 91.1 | 0.5 | 5.6 | 0.9 | 0.0 | 1.6 | 0.3 | 0.50 | postMessage:5,now:3,add:1 |
| 15.5-16.0 | 92.9 | 0.2 | 5.5 | 0.1 | 0.0 | 1.0 | 0.2 | 0.50 | now:4,add:1,(anon):1 |
| 16.0-16.5 | 78.5 | 1.8 | 14.0 | 1.9 | 0.0 | 2.3 | 1.5 | 0.26 | get buffer:3,postMessage:2,readAppView:2 |

- 起動の間の全体(6.61〜16.26 s。9.658 s): guest の wasm 7.022 s(72.7 %)・`(program)` 2.374 s(24.6 %)・V8 の他 0.117 s(1.2 %)・JS 0.071 s(0.7 %)・空き 0.042 s(0.4 %)・V8 の WebAssembly API 0.031 s(0.3 %)・GC 0.001 s。
- 読み(実測): `(program)` の割合は、7.0〜7.5 s で 65.5 % に上がり、その後は下がる。9.5 s 以降は 20 % 以下、12.5 s 以降は 10 % 前後。guest の wasm は、7.0〜9.5 s の間に 31〜64 %、9.5 s 以降は 77〜93 %。
- 描画の無い区間は、最初の表示(6.82 s)の後、次の表示(12.99 s)まで(この run。4 節)。

## 3. 上位 20 の関数(起動の間の全体。自己時間)

「秒」「割合」は起動の間(9.658 s)に対して。「描画無」は描画の無い区間(6.61〜12.99 s)の秒、「描画後」は 12.99〜16.26 s の秒。「呼び元」は、その関数を呼んでいる上位の関数(包含の時間の順)。`f_<va>` の意味: FL の関数には名前が無く、参照する文字列は読んでいない(確認できない)。「呼ぶ import」は、プロファイルで JS の枠を挟んで呼ばれた host の関数(無ければ「無し」)。

| 順 | 関数 | 秒 | 割合 % | 描画無 | 描画後 | 呼び元 | 意味 |
|---|---|---|---|---|---|---|---|
| 1 | (program)(V8 の枠が無い時間) | 2.374 | 24.6 | 1.987 | 0.387 | (根のみ) | 機構は確認できない(3 節の注。候補 2) |
| 2 | f_127c600 | 0.312 | 3.2 | 0 | 0.312 | f_127c670・f_127c600 | 確認できない。呼ぶ import 無し。描画後のみ |
| 3 | f_344fcf0 | 0.256 | 2.7 | 0 | 0.256 | fle_hyb_dispatch | 確認できない。hybrid の経路から呼ばれる。呼ぶ import 無し |
| 4 | fle_hyb_dispatch | 0.203 | 2.1 | 0.164 | 0.039 | f_60c3e0・f_410090 | hybrid の振り分け(C の関数。`lift/harness/hyb1/hybrid_glue.c`) |
| 5 | sha_update_426121 | 0.202 | 2.1 | 0.021 | 0.181 | report_surface | SHA-256 の更新(C。呼び元は report_surface。目的は確認できない) |
| 6 | blend2d の放射グラデーションの塗り(FillBoxA) | 0.200 | 2.1 | 0 | 0.200 | bl::RasterEngine::fillUncli | blend2d の描画。描画後のみ |
| 7 | f_476e000 | 0.161 | 1.7 | 0.149 | 0.012 | f_4758e40 | 確認できない。呼ぶ import 無し |
| 8 | describe_view | 0.142 | 1.5 | 0.142 | 0 | __wrap_fle_raster_wrote | 描画の書き込みの後の記述(名前から推定。C の関数) |
| 9 | fle_cc | 0.123 | 1.3 | 0.098 | 0.025 | f_476e000・f_1046a30 | C の関数(名前のみ。内容は確認できない) |
| 10 | f_40ff70 | 0.111 | 1.2 | 0.089 | 0.022 | f_410090 | 確認できない。fle_loop_slice を呼ぶ |
| 11 | f_409c80 | 0.107 | 1.1 | 0.071 | 0.036 | f_50a8c0・f_413060 | 確認できない。fle_loop_slice を呼ぶ |
| 12 | f_27acd60 | 0.094 | 1.0 | 0 | 0.094 | f_27abd80 | 確認できない。SSE の模倣(fle_mx_*)を呼ぶ。描画後のみ |
| 13 | now(JS の performance.now) | 0.093 | 1.0 | 0.061 | 0.032 | (JS の host 関数) | fle_js_now の中の呼び出し |
| 14 | fle_imp_VirtualAlloc | 0.078 | 0.8 | 0.019 | 0.058 | f_4073c0・create_thread_core | Windows の VirtualAlloc の模倣(名前から) |
| 15 | fle_r_blit | 0.074 | 0.8 | 0 | 0.074 | blit_call | 描画の転送(名前から推定。描画後のみ) |
| 16 | fle_st | 0.068 | 0.7 | 0.044 | 0.025 | f_1046a30・f_9cfdd0 | メモリ書き込みの補助(名前から推定) |
| 17 | f_527130 | 0.064 | 0.7 | 0.064 | 0 | f_608ca0 | 確認できない。fle_hyb_dispatch を呼ぶ |
| 18 | f_407a50 | 0.064 | 0.7 | 0.054 | 0.009 | fle_hyb_dispatch | 確認できない。f_407770 を呼ぶ |
| 19 | f_4758e40 | 0.063 | 0.7 | 0.061 | 0.002 | f_47592b0 | 確認できない。f_476e000 と fle_cc を呼ぶ |
| 20 | f_7cf9b0 | 0.061 | 0.6 | 0.052 | 0.009 | fle_hyb_dispatch | 確認できない。f_6cb710 を呼ぶ |

- 注(実測): `(program)` の 2,374 ms のうち 1,987 ms(84 %)は描画の無い区間にある。`(program)` は 944 回の run になる。その直後に、新しく呼ばれた関数の最初のサンプルが続く run は 231 回(時間で 0.70 秒、29.6 %)。`(program)` の直後に `fle_imp_VirtualAlloc` が続いた run の合計は 0.29 秒。
- 注(推定): 上の 2 つは、遅延コンパイル(wasm の関数は最初の呼び出しで初めてコンパイルされる)と、メモリの伸張(VirtualAlloc の後の新しいページ)の両方と合う。どちらかは確かめていない(7 節)。
- 注: 関数の呼び元の「包含の時間」は、その関数の下の全部を含むので、自己時間より大きい。

## 4. 描画の無い区間のフェーズ(秒数つき)

区間はページの時計(秒)。秒は 3 回目の run(プロファイルの版)の実測。「推定」は、名前と呼ぶ先からの読み。

| 区間(s) | 秒 | 内訳(割合) | 中身 |
|---|---|---|---|
| 3.23〜4.91(instantiate) | 1.679 | V8 の WebAssembly API 70.0 %・JS 15.0 %・GC 14.1 %・guest 0.8 % | 実測: `engine_start` から `wasm_instantiated` まで。JS の `self.onmessage`(1.43 s)の中で、`WebAssembly.Module`・`instantiate`・`Instance`・`imports` と forwarder の組み立て。#1565 の領域。 |
| 4.91〜6.61(main と初期化) | 1.694 | guest 45.3 %・(program) 46.5 %・V8 API 5.4 %・JS 2.0 % | 実測の top: f_2120cb0 0.189 s・vs_block 0.101 s・vs_sha256_hex 0.081 s(vfs の seed の SHA-256)・main 0.074 s・image_load 0.047 s。host の往復は約 0.02 s。推定: vfs の seed 検証と、画像の読み込み。 |
| 6.61〜8.71(描画無・前半) | 2.100 | guest 51.0 %・(program) 46.1 %・host 約 0.01 s | 実測: 名前の無い FL の関数の計算。top: fle_hyb_dispatch 0.065・f_527130 0.045・f_517ff0 0.036。host の往復がほぼ無い。確認できない: 何の初期化か(窓の作成・プラグインの走査・DLL の読み込みのどれか)。この区間の上位の host の呼びに fle_js_xmod_load(DLL の読み込み)は無い。 |
| 8.71〜12.43(描画無・後半。lazy の終わりまで) | 3.721 | guest 71.7 %・(program) 25.3 %・JS 1.1 % | 実測の top: f_476e000 0.135・fle_cc 0.091・fle_hyb_dispatch 0.081・f_40ff70 0.070。推定: 計算の続き。`lazy_done` は 12.43 s(この run)。 |
| 12.43〜16.26(表示の後) | 3.837 | guest 85.5 %・(program) 12.1 % | 実測: 表示は 12.99 s に来た(この区間の中)。top: f_127c600 0.312・f_344fcf0 0.256・blend2d の塗り 0.200・sha_update 0.202(report_surface から)。推定: 描画と、表示の後の計算。 |

- 描画の無い区間(起動の間の first_pixel 6.61 s から、次の表示 12.99 s まで。6.38 s)の合計(実測): guest 4.22 s(66 %)・(program) 1.99 s(31 %)・JS 0.06 s・V8 の他 0.07 s・V8 の WebAssembly API 0.02 s・空き 0.03 s。host の往復はほぼ無い。
- 付け無しの版の区間(6 節): `first_pixel` の中央値 6,379 ms・`wasm_instantiated` 4,862〜4,874 ms・`lazy_done` 11,585〜11,759 ms・`idle` 13,305〜13,662 ms。プロファイルの版は、`first_pixel` 6,606 ms・`idle` 16,264 ms。

## 5. 候補(効きの大きい順。見込みは測った値から計算した)

k は付け無しの版の時間に換算する係数(起動の間 9.658 s ÷ 7.2 s = 1.34。engine_start から idle まで 13.03 s ÷ 約 10.0 s = 1.30)。

1. **instantiate(V8 の WebAssembly API と JS の組み立て)**。見込み(上限): 約 1.3 s(推定)。式: (V8 API 1.176 + JS 0.252 + GC 0.237)s ÷ k 1.3 ≈ 1.3 s(実測 1.679 s の大部分)。付け無しの instantiate の中央値は 1,616 ms(6 節)。直す場所は、xmod の forwarder の組み立て(#1565 が扱う)。**この Issue では入れない**(#1565 の領域)。
2. **`(program)`(V8 の枠が無い時間)**。見込み(上限): 約 2.4 s(起動の全体)。式: 3.161 s(engine_start から idle の `(program)`)÷ 1.30 ≈ 2.4 s。描画の無い区間では 1.99 s ÷ 1.34 ≈ 1.5 s。機構は未確認(3 節の注)。確かめ方: V8 の遅延コンパイルの計測(flag の名前は未確認)を 1 回。**製品の変更は、機構が分かるまで決められない**。
3. **host の往復(JS の呼び出し)**。見込み: 0.2〜0.4 s(推定)。式: wasm_instantiated から idle までの host の計数の計 0.534 s(プロファイルの版の計数。fle_js_input_poll 134 ms・fle_js_reg_put 113 ms・fle_js_consumed 91 ms・fd_write 85 ms・fd_pread 61 ms・fle_js_now 49 ms)÷ k 1.34 ≈ 0.40 s が上限。まとめて 1 回にできる分(input_poll・consumed・now の計 275 ms ÷ 1.34 ≈ 0.21 s)が現実的。
4. **SHA-256(vs_sha256_hex と sha_update)**。見込み(上限): 約 0.21 s(推定)。式: (0.081 + 0.202) s ÷ 1.34 ≈ 0.21 s。検査を外すと整合性を弱めるので、検査の結果を作る時点で持つ形だけが候補(この Issue の範囲外)。
5. **fle_hyb_dispatch(hybrid の振り分け)**。見込み(上限): 約 0.15 s(推定)。式: 自己時間 0.203 s(描画無 0.164 s)÷ 1.34 ≈ 0.15 s。振り分けの回数を減らすか、熱い関数を wasm に下ろす(lift の変更。engine の build 約 47 分が要る)。

## 6. 実装(入れた物・入れなかった物と、前後の値)

- **入れた物: なし。**
- 理由: 候補 1〜5 のうち、0.3 秒以上の見込みは 1 と 2 だけ。1 は #1565 の領域。2 は機構が未確認で、直すと engine(lift)の変更になり、build を 2 回以上する時間が無い(この作業の時間の中では確かめられない)。3 と 4 と 5 は見込みが 0.2 秒前後で、0.3 秒の基準に届かない。効かないものは入れない(指示どおり)。
- 前後の比べ: 変更が無いので、navToIdleMs の前後は測らない。今の HEAD(測定の版ではない、付け無し)の 3 起動の値:
  - navToIdleMs: 13,314.8・13,596.0・13,675.3 ms(中央値 13,596.0 ms。範囲 13,315〜13,675 ms)。
  - phases(中央値): fetchWasm 2,197.8 ms・compileWasm 436.6 ms・fetchPacks 1,724.4 ms・instantiate 1,615.9 ms・idle 8,715.7 ms(3 起動の中央値)。
  - 印(中央値): first_pixel 6,379 ms・lazy_done 11,666 ms・idle 13,590 ms(3 起動の中央値)。
  - 比べ: `pm-work/findings/startup-breakdown-head.md` 2.1 節の 9 起動の中央値 14,406 ms とは、runner の状態が違うので直接は比べない。first_pixel は、その所見の 8,163 ms に対して今は 6,379 ms。
- 全数: この作業の付け無しの起動は 3 起動(測定の値)とプロファイルの版 3 回。

## 7. 確認できなかった物(理由つき)

- **(program) の機構**: 遅延コンパイル(29.6 % の直後が新しい関数の最初の区間)と、メモリの伸張(`fle_imp_VirtualAlloc` の直前 0.29 s)の両方と合う。どちらかを確かめるには、V8 の計測(flag)か、Liftoff だけの版の測定が要る。この作業では時間が足りず、flag の実験はしていない。
- **FL の関数(`f_<va>`)の意味**: 名前の表には、FL の関数の名前が無い(表の `f` の 121,664 件は `f_<va>` だけ)。参照する文字列は、data segment を読まないと分からない。読めない物は「確認できない」と書いた。
- **描画の無い区間の phase 名**(窓の作成・プラグインの走査・DLL の読み込み): host の呼びでは、xmod_load と plugin の走査が起動の間に見えなかった(数は少ない)。名前の無い関数では確かめられない。4 節は、時間の区切りと host の呼びだけで書いた。
- **report_surface の目的**: sha_update の呼び元だが、名前の表に説明が無い。
- **プロファイルの負荷**: 付け無しの版(idle 13.6 s)との比は約 1.3。値の割合は 3 回の run で一致したが、秒の値は付け無しの版と同じとは限らない。
- **e2e の表示の時系列**(`page/startup-fps-timeline`): この runner では playwright が入っておらず、`tools/e2e` の実行ができなかった(エラー: package 'playwright' が無い。依存の導入はしていない)。表示の時刻は、プロファイルの版の run で `window.__app.displayFrameTimes` から読んだ。付け無しの版の表示の時刻は確かめていない。
- **この runner の起動の遅さ**: 付け無しの first_pixel は 6.4 s(`pm-work/findings/startup-fps-timeline.md` の 2.9 s、`startup-breakdown-head.md` の 8.2 s と違う)。違いの原因は確かめていない(engine の build の違い、runner の負荷、Chrome の版のどれか)。
- **プロファイルの時刻の合わせ**: `pe` は止める直前に読んだ値。サンプルの時刻との差は数 ms(±数 ms)。

recommend: 次に取る 1 件は、`(program)` の機構の確認(V8 の遅延コンパイルの計測を 1 回。製品は変えず、測定だけ)。理由: 起動の間の `(program)` の上限は約 2.4 s(5 節の 2)で、この作業で一番大きい未確認の項目。instantiate の約 1.3 s は #1565 の領域で、この作業では直さない。
