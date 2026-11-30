# プラグインの構造の限界: (A) C 化した部分の混入と (B) イメージ領域の固定

PM の所見(2026-11-29 JST。読んだ HEAD: `afdbeb12`)。下書き 271(A)と 272(B)の入力。依頼者の方針: 内蔵のエフェクトとインストゥルメントを、1 プラグイン 1 wasm で、lazy(起動の後に取る)に入れる。各 1 GB 未満。

## 出典の区別

- **[実測]** この作業ツリーのファイルと、そこから計算した値(計算の式を併記)。`tools/plugin-layout/wave2-plugins.mjs` を一時の場所で走らせた(読み取りだけ。出力は消した)。製品のビルドと cargo は、この機械では行っていない。
- **[コード]** 読んだコードの経路(ファイルと行を併記)。動かして確かめてはいない。
- **[記録]** 依頼文と既存の所見・コミットメッセージの数値。この作業ツリーに元の報告は無い(`.tmp-art/1545/report.md`・`.tmp-art/1554/report.md` は無い。`.tmp-art2/` には 1386〜1552 だけ)。ここでは検証していない。
- **[推定]** 明記する。

## 0. 要点

1. **(A)** 起動の前に取る量のうち、プラグインに依る増えは engine.wasm に入る **[推定。強い]**。engine.wasm には、プラグインの C 化した部分(生成 C のうち、wasm にできなかった関数の本体)がリンクされる **[コード]**。**測った(1.4。runner の値。ただし afdbeb12 のツリーの 18 本の値。05fed8b0 の 33 本の値は 1.7)**: そのツリーの 18 本の C 化した部分は、71 単位・2,484 関数・obj 合計 10,936,825 B。engine 内の合計は 2,966,180 B(`link.map` の CODE。wasm-opt の前の値)で、link 全体の CODE 177,173,760 B の約 1.7%。寄与の大きい順は Sytrus・plugin-manager・lameenc。05fed8b0 のツリーでは、33 本・135 単位・4,671 関数・obj 20,595,534 B・engine 内 5,465,153 B(CODE 177,255,326 B の約 3.1%)。記録の「1 本あたり約 83 KB」は 3 本の平均で、「100 本で数十〜百数十 MB」は外挿にすぎない **[推定]**。このツリーの 18 本では 1 本あたり約 165 KB(engine 内・wasm-opt の前)で、本数が増えても 1 本ごとの寄与は、本体ごとに 150〜270 KB の範囲に収まる。大きな C 部分を持つ本(FLEX の補助。記録で +21.4 MB)は、このツリーには無く、確かめられない **[未確認]**。
2. **(B)** イメージ領域は固定で、**第 2 波までの 165 行で、残りは 21,889,024 B(2.8%)** **[実測]**。イメージの基底は生成コードの絶対アドレスに入るため、イメージを使う時に割り当てるには、生成の仕組みを基底に依らないように変える必要がある **[コード]**。データとヒープの上界は実測した(2.6: 788,398,080 B)。GLOBAL_BASE を上げる B1 は、2 GiB を越える前に、ページの符号つき読みの監査が要る(2.8)。採る案は B2(2.10)。
3. **数の上限も近い**。固定の 8 行とプラグインの 165 行で 173 行。realmod の上限 192 まで **残り 19 行** **[実測・コード]**。外部のプラグイン 3 本と FLEX の補助で、数行で届く。(B) の設計は、この上限も扱う。

## 1. (A) プラグインの C 化した部分が engine.wasm に入る

### 1.1 経路 [コード]

- `lift/crates/fe-build/src/main.rs` の `plan_with`: `units` ステップ(`FindUnits`)が、一覧に無い `m<K>-<NN>.c` を gen の出力から求める(`plugins::check_units`)。`compile-extra` ステップがそれを obj にする。`link` ステップは `plugins::EXTRA_OBJS` の語を engine の link の末尾に足す(`Step::RunWords`)。**→ プラグインの C 化した単位は engine.wasm にリンクされる。**
- `lift/harness/b2d2/gen.args`: `--omit-list lift/out-app/plugins/lowered-all.txt --split-bytes 10000000`。`lowered-all.txt` は、各プラグインの `lowered-<key>.txt` の和(`plugins::merge_lists`)。fe-wasmgen が wasm にした関数の VA。
- `lift/crates/fe-lift/src/split.rs` の冒頭: 単位の切り方は、**省く前の**生成 C の大きさで決まる。省いた関数の本体は単位から抜き、プロトタイプは残す。**→ 単位の数は、C 化した部分の残りの量を表さない。** 関数の振り分けの結果は、単位の中身で決まる。dispatch table(VA と関数の組)は `PREFIX-tables.txt` に出る。
- `lift/crates/fe-wasmgen/src/hybrid.rs` の冒頭と 559 行付近: 直接の wasm(lowered の関数)は、C 化した部分の関数を `c.<name>` で import する(`exports.rsp` が、その名前を C 部分の export にする)。C 化した部分は、lowered の関数を `env.f_<va>` で import する。`--separate`(#1342)のプラグインは、engine と別の module で、import は `c` だけ。
- `app/src/engine/xmod.ts` の冒頭: 別 module は LoadLibrary の時に読んで instantiate し、`f_<va>` の import を供給する(`forwarders`)。
- `lift/runtime/fle_runtime.h:64`: `fle_ld`・`fle_st` は `static inline`。C 化した部分のアドレスの読み書きは、module の境界を越えない。越えるのは、非 inline の runtime 関数と、間接呼び出しの表。

### 1.2 記録の値 [記録]

- 単位 98 本、obj 22,077,694 B(`lift/out-app/plugins/extra-units.txt`。この作業ツリーには無い。**確認できない**)。
- 起動の前の取得の内訳(#1545 の実測): engine wasm 175,841,173 B・DLL pack 77,444,112 B(固定の 8 DLL)・seed pack 66,851,297 B・glue 2,313,776 B。計 322,450,358 B(コミット `94dbfe01` のメッセージ。上限を 330,000,000 にした)。
- 1 本あたりの増加: 3 本(Chorus・Compressor・Convolver)で 250,750 B(#1439。約 83.6 KB/本)。
- FLEX(#1554): 補助の `engine_x64.dll`・`engineV2_x64.dll` の C 部分で +21.4 MB。

### 1.3 推定と、その確かめ方

- 推定(強い): 4 種類のうち、プラグインに依る増えは engine wasm に入る。DLL pack は固定の 8 DLL。seed pack は固定の表と、lazy の目録。glue は JS で一定。→ 確かめ: 下書き 271 の「測る」の 1。
- 外挿の誤り: 「100 本で数十〜百数十 MB」は、1 本の平均 83 KB と、FLEX 1 本の +21.4 MB を混ぜた値ではない。プラグインごとの C 部分は、大きく違うはず(`fe-wasmgen` が wasm にできた割合による。下の 1.4)。**プラグイン間の差を測るのが最初の仕事。**

### 1.4 プラグインごとの C 化した部分 [実測の表 + 未測定の列]

現在の `lift/plugins/*/plugin.tsv` の 33 本(HEAD `05fed8b0`。#1574 で測り直した。runner の値)。`omit` の数と hook の型は、plugin.tsv の値 [実測]。C 化した部分の大きさは、`lift/out-app/` の build の出力から測った [実測](数え方は下)。

| key | 役割 | DLL の大きさ (B) | hook | omit の数 | C 化の単位 (m<K>) | C 化の関数 | obj (B) | engine 内 (B) |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| generators.sytrus.sytrus_x64.dll | 本体 | 6269440 | rva | 1 | 7 (m38) | 213 | 1,051,498 | 271,632 |
| effects.fruity-love-philter.fruity_love_philter_x64.dll | 本体 | 5997056 | rva | 0 | 7 (m27) | 212 | 1,034,117 | 257,428 |
| plugin-manager.pluginmanager.dll | 補助 | 7158856 | rva | 0 | 7 (m40) | 207 | 1,030,685 | 255,527 |
| effects.fruity-convolver.fruity_convolver_x64.dll | 本体 | 6156288 | rva | 0 | 7 (m16) | 215 | 1,026,250 | 251,247 |
| effects.fruity-formula-controller.fruity_formula_controller_x64.dll | 本体 | 3869696 | rva | 0 | 4 (m24) | 148 | 636,202 | 181,823 |
| lameenc_x64.dll | 補助 | 465720 | none | 0 | 1 (m39) | 46 | 306,067 | 174,334 |
| effects.fruity-multiband-compressor.comp_eng_x64.dll | 補助 | 537600 | none | 0 | 1 (m28) | 89 | 289,772 | 156,394 |
| effects.fruity-notebook-2.fruity_notebook_2_x64.dll | 本体 | 3612672 | rva | 0 | 4 (m31) | 141 | 603,303 | 155,007 |
| effects.equo.equo_x64.dll | 本体 | 3817472 | rva | 0 | 4 (m9) | 140 | 599,528 | 152,383 |
| effects.fruity-limiter.fruity_limiter_x64.dll | 本体 | 3868160 | rva | 0 | 4 (m26) | 140 | 599,502 | 152,023 |
| effects.fruity-delay-bank.fruity_delay_bank_x64.dll | 本体 | 3917312 | rva | 0 | 4 (m17) | 139 | 599,061 | 151,998 |
| effects.fruity-parametric-eq.fruity_parametric_eq_x64.dll | 本体 | 3816960 | rva | 0 | 4 (m33) | 139 | 599,028 | 151,638 |
| effects.fruity-compressor.fruity_compressor_x64.dll | 本体 | 3722752 | rva | 0 | 4 (m15) | 139 | 598,636 | 151,637 |
| effects.fruity-7-band-eq.fruity_7_band_eq_x64.dll | 本体 | 3670528 | rva | 0 | 4 (m10) | 138 | 597,025 | 150,410 |
| effects.fruity-balance.fruity_balance_x64.dll | 本体 | 3718656 | existing | 1 | 4 (m11) | 138 | 597,025 | 150,410 |
| effects.fruity-center.fruity_center_x64.dll | 本体 | 3588608 | rva | 0 | 4 (m13) | 138 | 597,025 | 150,410 |
| effects.fruity-chorus.fruity_chorus_x64.dll | 本体 | 3744256 | rva | 0 | 4 (m14) | 138 | 597,025 | 150,410 |
| effects.fruity-delay.fruity_delay_x64.dll | 本体 | 3773440 | rva | 0 | 4 (m18) | 138 | 597,025 | 150,410 |
| effects.fruity-fast-dist.fruity_fast_dist_x64.dll | 本体 | 3703296 | rva | 0 | 4 (m19) | 138 | 597,025 | 150,410 |
| effects.fruity-fast-lp.fruity_fast_lp_x64.dll | 本体 | 3752448 | rva | 0 | 4 (m20) | 138 | 597,025 | 150,410 |
| effects.fruity-filter.fruity_filter_x64.dll | 本体 | 3780608 | existing | 0 | 4 (m21) | 138 | 597,025 | 150,410 |
| effects.fruity-flanger.fruity_flanger_x64.dll | 本体 | 3716608 | rva | 0 | 4 (m22) | 138 | 597,025 | 150,410 |
| effects.fruity-flangus.fruity_flangus_x64.dll | 本体 | 3686912 | rva | 0 | 4 (m23) | 138 | 597,025 | 150,410 |
| effects.fruity-free-filter.fruity_free_filter_x64.dll | 本体 | 3777536 | rva | 0 | 4 (m25) | 138 | 596,698 | 150,050 |
| effects.fruity-multiband-compressor.fruity_multiband_compressor_x64.dll | 本体 | 3852800 | rva | 0 | 4 (m29) | 138 | 596,988 | 150,050 |
| effects.fruity-mute-2.fruity_mute_2_x64.dll | 本体 | 3692032 | rva | 0 | 4 (m30) | 138 | 596,988 | 150,050 |
| effects.fruity-panomatic.fruity_panomatic_x64.dll | 本体 | 3759616 | rva | 0 | 4 (m32) | 138 | 596,988 | 150,050 |
| effects.fruity-phase-inverter.fruity_phase_inverter_x64.dll | 本体 | 3689984 | rva | 0 | 4 (m34) | 138 | 596,988 | 150,050 |
| effects.fruity-phaser.fruity_phaser_x64.dll | 本体 | 3708928 | rva | 0 | 4 (m35) | 138 | 596,988 | 150,050 |
| effects.fruity-reeverb-2.fruity_reeverb_2_x64.dll | 本体 | 3831808 | rva | 0 | 4 (m36) | 138 | 596,988 | 150,050 |
| effects.fruity-reeverb.fruity_reeverb_x64.dll | 本体 | 3714048 | rva | 0 | 4 (m37) | 138 | 596,988 | 150,050 |
| effects.fruity-blood-overdrive.fruity_blood_overdrive_x64.dll | 本体 | 3727360 | rva | 0 | 4 (m12) | 138 | 596,600 | 150,049 |
| reverb_x64.dll | 補助 | 492544 | none | 0 | 1 (m41) | 81 | 279,421 | 147,533 |
| **合計(33 本)** | | | | | 135 | 4671 | 20,595,534 | 5,465,153 |

数え方(このツリーで測った。runner の値。すべて `lift/out-app/` の build の出力):
- **C 化の単位**: `lift/out-app/plugins/extra-units.txt` の行のうち `m<K>-` で始まる物。K は `lift/out-app/plugins/modules.tsv` の行番号(1 始まり。8 行の固定の後の 9〜26)。
- **C 化の関数**: `lift/out-app/hyb/n0-<key>.tsv` の行数(ヘッダを除く。生成の全関数)− `lift/out-app/plugins/lists/lowered-<key>.txt` の行数。status が ok 以外の関数の数と一致する(18 本とも一致)。照合: m9 の C の定義のうち、n0 の表で ok 以外の関数は 138 で、同じ(残りの定義 51 は n0 の表に無い。**未確認**)。
- **obj**: `lift/out-app/obj/mod/m<K>-*.o` の大きさの和。
- **engine 内**: `lift/out-app/web/link.map` の CODE 節で、入力が `m<K>-*.o` の関数の大きさの和(`f_<va>` の関数と、各 obj に複製された static inline の helper を含む。helper は 483,764 B(全体)。**wasm-opt の前**の値。最終の engine.wasm は wasm-opt と hybrid の後で、関数ごとの最終の大きさは、名前の無い module からは取れない(未確認)。`flengine6.c.opt.wasm` と `flengine6.wasm` の比は 0.78 で、最終の大きさは概ねこの比で縮むと見込む **[推定]**)。
- 寄与の大きい順(engine 内): Sytrus 271,921 B・plugin-manager 255,657 B・lameenc 173,947 B。
- 記録との差: 記録の「単位 98 本、obj 22,077,694 B」は、このツリーの 71 本・10,936,825 B と一致しない。元のツリーが違う可能性。**未確認**。

注: この表は HEAD `05fed8b0` のツリーの 33 本(`lift/plugins/*/plugin.tsv` の DLL の行は 33 行で、全部が C 化の単位を持つ)。Effector・Emphasis・FL Studio Mobile Rack FX は、この作業ツリーに無い(`be37a971` で main から外れた。#1546 が入れ直す)。**Sytrus は generator。`tools/plugin-run` は effect(`effects.*`)だけを名前で解決する**(`tools/plugin-run/run.mjs` の `resolveNames`。#1553 が直す)。

### 1.5 設計の選択肢

- **A1: C 化した部分を、プラグインごとの separate wasm にする**(#1342 の形の延長)。
  - 必要なこと: (i) C 化した単位の外部参照を、`c`(engine の export)からの import にする。export の一覧は、今の `exports.rsp` と同じ作り方で足す。(ii) 間接呼び出しの表(VA → 関数)の参照を、別 module の `f_<va>` の export に結ぶ(`xmod.ts` の forwarders の仕組みを使う)。(iii) 単位の static データと `__tls_base`・memory の共有。(iv) JSPI と setjmp(`-sSUPPORT_LONGJMP=wasm`・`-sJSPI`)の、module の境界をまたぐ扱い。(v) fe-build に、単位の wasm をリンクする段を足す。
  - 推定: engine.wasm の増えは、C 化した部分の wasm の大きさの分だけ減る。性能: `fle_ld`・`fle_st` は inline なので影響は小さいと見込む。境界を越える呼び出しの頻度は未測定。
- **A2: C 化した関数を減らす**: fe-wasmgen で wasm にできる関数を増やす。どの関数が C に残るかの理由(report の `status` 列)の表が要る。
- **A3: A1 と A2 の併用。** どちらが効くかは、1.4 の表(未測定の列)で決める。
- 注意: A1 でも、生成 C のアドレスは基底に依存する(2.1)。**A1 は (B) の制限を変えない**。
- **C 化の理由の内訳 [実測。18 本の合計 2,484 関数の `status` 列]**: atomic RMW(fle_cas・fle_xchg・fle_xadd)が C 経路 **1,291(52.0%)**(`lift/crates/fe-wasmgen/src/lower.rs:1565` が Err を返す)。import が C ランタイムで未対応 **543(21.9%)**(`lower.rs:1447`・`5284`)。メモリの可変ビット番号の bit test 218(8.8%)。hybrid で未選択 86(3.5%)。flag の定義が無い 116(4.7%)。その他 230(Imul 1-byte 52・32-bit addressing 49・RSP 37・sse destination 32・Xgetbv 20・FS/GS 16・Emms 16・8/16-bit rotate 4・Pmulld 3・undecodable 1)。
- 採る案: **A2 の第 1 ステップ(atomic RMW を wasm の原子命令で下ろす)**。理由: (i) A1 の効き目の上限は、このツリーの engine 内の 2,966,180 B(wasm-opt の前。最終は概ね 0.78 倍 **[推定]**)で、A1 の境界(import・export・間接表・`__tls_base`・memory・JSPI)の変更は、この量に対して大きい **[判断]**。(ii) A2 の第 1 ステップは、52% の理由が 1 箇所の拒否(`lower.rs:1565`)なので、境界を変えずに wasm 側で受けられる見込み **[推定。原子命令と共有 memory(スレッド)の扱いは未確認]**。下ろした関数は、プラグインの直接の wasm(lazy)へ移り、起動の前の engine から外れる。残る 543(import 未対応)は C のまま。A1 は、その残りに対してだけ後で検討する。

### 1.6 測る順序(提案)

1. 変更の前のツリーで、build と bundle を 1 回行い、engine.wasm の復号後の大きさを記録する(下書き 271 の「測る」の 1。比べる基準の値になる)。所見に `engine-wasm-baseline: <整数>` の行として書き、commit する。
2. プラグインごとに、C 化した単位の数・関数の数(生成 C の関数 − `lowered-<key>.txt` の行数)・obj の大きさ・wasm の大きさを表にする(1.4 の未測定の列を埋める)。
3. 寄与の大きい順に、A1 か A2 かを選ぶ。

engine-wasm-baseline: 201233791

### 1.7 #1574 の測定と判断(HEAD `05fed8b0`。runner の値)

- 変更の前の基準: `engine-wasm-baseline: 201233791`(`lift/out-app/bundle/raw/fl-Oz/manifest.json` の `engine.wasm.size`。`fe-build engine` 2,831.6 秒、`fe-build bundle` 約 31 分。hybrid の出力の `201233791 bytes` と一致) [実測]。
- 受け入れの式を同じツリーで走らせた(HEAD `05fed8b0` の木。製品の変更は無い。所見の変更のみ)。起動確認: elapsedMs 14,372(上限 20,000)。流れ A〜D: preBootBytes 348,360,329 B(4 本とも同じ。上限 `startup-cap-bytes` 370,000,000)。plugin-run(Fruity Balance・Fruity Filter・Sytrus): 3 行とも instantiated・processed が true、error・engineStop が null。`npm test`: 1498 件通過。`scan.sh`: 0 件 [実測]。
- このツリーの C 化の部分: C 化の単位を持つ DLL は 33 本、単位 135、C 化の関数 4,671、obj 20,595,534 B、engine 内 5,465,153 B(wasm-opt の前。`link.map` の関数の行の和)。`link.map` の CODE 節は 177,255,326 B で、engine 内の C 部分はその約 3.1% [実測]。
- 寄与の大きい順(engine 内): Sytrus 271,632 B・Fruity Love Philter 257,428 B・plugin-manager 255,527 B [実測]。1.4 節の 18 本のツリーでは Sytrus・plugin-manager・lameenc だった。Fruity Love Philter は、このツリーで増えた行。
- A1 で切り出せる量の見積もり: 5,465,153 B × 0.78(wasm-opt の縮み。1.4 の推定)≈ 4.3 MB。engine.wasm の約 2% [推定]。
- A1 の境界(C 部分の obj の記号表。`llvm-nm`) [実測]:
  - C 部分が参照する記号は 11,913 種類。うち `f_<va>` が 11,260 種類(lowered の関数。既存の env import と `xmod.ts` の forwarders で足りる見込み [推定])。
  - `f_` 以外で、engine の obj に定義が無い記号は 14 種類: `__stack_pointer`・`__c_longjmp`・`__wasm_longjmp`・`__wasm_setjmp`・`__wasm_setjmp_test`・`__indirect_function_table`・`__ashlti3`・`__lshrti3`・`__multi3`・`__udivti3`・`abort`・`fprintf`・`snprintf`・`stderr`。
  - 残り約 639 種類は、engine の他の obj の定義(runtime の非 inline の関数と data)。A1 では、これを `exports.rsp` に足す(現在 7,974 名)。
  - C 部分の static data: 2,565 個・320,662 B(D・B・R の記号)。別 module に置く場所(engine の memory の区画か、module ごとの区画か)は未決。
- 判断(#1574): **採る案: A1 ステップ階 S1**(このツリーの 1 本で、data・stack・tag・export の 4 境界を通す)。**この Issue の 1 回の作業では実装しない(過大)**。理由:
  1. 効きが小さい: このツリーで約 2%(推定 4.3 MB)。大きな効きは、C 部分が大きい本(記録の FLEX の補助 +21.4 MB)で見込むが、その本は main に無く測れない。
  2. 境界の変更は engine・runtime・fe-build・fe-wasmgen・`app/src/engine/xmod.ts` に跨る。1 回の検証が engine の build 約 47 分と bundle 約 31 分で、作業の残りでは試行を 1 回しか回せない。
  3. テスト(`split_`)は、実装と同時に入れないと「直す前は赤、直した後は緑」の組にならない。実装の無いまま入れると、赤のまま残る。
- 目標(Effector・Emphasis・FL Studio Mobile Rack FX を入れたツリーで、engine.wasm が 201,233,791 B + 10 MB 以内): **確認できない**(その 3 本は main に無い)。
- 代替: A2(atomic RMW を wasm の原子命令で下ろす)は、C 部分の 52% の理由を減らす(1.5 の採る案)。範囲外。
- 次の回の S1 の手順: (a) 1 本(Fruity Balance)の C 部分の obj を、別の wasm にリンクする(import: `f_<va>` と runtime の約 639 名。export: C 部分の関数)。(b) `__stack_pointer`・`__c_longjmp`・`__wasm_longjmp` を、engine の global と tag の import にする。(c) C 部分の static data の置き場を決める(未決)。(d) fe-build の `plan_with` に、その wasm のリンク段を足し、`EXTRA_OBJS` を engine の link から外す。(e) 受け入れ: 起動確認・流れ A〜D・plugin-run の 3 行。engine.wasm が、その 1 本の C 部分の分だけ小さくなること。


## 2. (B) プラグインのイメージ領域が固定

### 2.1 経路 [コード]

- `lift/crates/fe-build/src/plugins.rs` 29 行: `GLOBAL_BASE = 0x3AFD_0000`(989,659,136 B)。`assign_bases(static_end, sizes)`(496 行)は、64 KiB 単位で、前のイメージの後ろに詰める。`cur > GLOBAL_BASE` で止まる(503 行)。
- `lift/harness/web/link.rsp`: `-sGLOBAL_BASE=989659136`・`-sINITIAL_MEMORY=1392312320`・`-sMAXIMUM_MEMORY=4294967296`(wasm32 の上限 4 GiB)。JS の側には、基底の値は無い(`app/src` と `tools/` を検索した)。
- **基底が生成コードに入る**: `lift/crates/fe-lift/src/lib.rs` の `ea`(285 行)は、RIP 相対のメモリ参照を `UINT64_C(<VA>)` の定数で出す(290 行)。呼び出しのリターンアドレス(`UINT64_C({next:#x})`。683 行)も、VA の定数。関数名は `f_<va>`。`image_base` は 1216 行で、RVA の計算に使う。→ **基底を変えると、生成コードを作り直す必要がある**。
- `fe-pe rebase` は、DIR64 の再配置を適用する(`lift/crates/fe-pe/src/rebase.rs`)。データの中のポインタは直るが、生成コードの定数は直らない。
- 画像は LoadLibrary の時に写す(`lift/runtime/fle_realmod.h`。#1341 の `fle_realmod_map_image`)。HMODULE は基底そのもの(decision 0080 D5 の記録)。
- 行数の上限: `RM_MAX 192`(`lift/runtime/fle_realmod.c:21`)・`SHARED_MODULE_REALMODS 192`(`fle_cursor.c:56`)・`MAIN_REAL_MAX 192`(`lift/harness/two/main_two.c:60`)・`IMG_MAX 193`(`lift/runtime/fle_seh.c:77`)。`plugins.rs` の `generate` は、`fixed.len() + dlls.len() > limit` で止まる(816 行)。固定の行は `lift/harness/b2d2/modules.tsv` の 8 行。

### 2.2 実測 [実測]

計算(HEAD `afdbeb12`): `lift/plugins/*/plugin.tsv` の 18 行 と、`tools/plugin-layout/wave2-plugins.mjs` が出す第 2 波の 159 行の和集合(guest の一致で 1 本に数える)。大きさは `inputs/plugin-image-sizes.tsv`(SHA-256 で引く)。残りの領域は 786,432,000 B(= 0x3AFD0000 − 0xC1D0000 = 750 MiB)。

| 項目 | 値 |
| --- | ---: |
| 第 2 波の表の行 | 159(131 本体。ファイル合計 602,251,576 B。ツールのコメントと一致) |
| lift/plugins の行 | 18 |
| 和集合(本数) | 165 |
| 和集合のファイルの大きさ | 624,137,400 B |
| 和集合の SizeOfImage | 759,181,312 B |
| 和集合の SizeOfImage(64 KiB 切り上げ)の和 | 764,542,976 B |
| 残り(786,432,000 − 764,542,976) | **21,889,024 B(2.8%)** |
| 上の式の検算: テストの定数(`the_second_wave_is_160_dlls_and_fits_the_image_area` の `wave_total`) | 749,404,160 B。764,542,976 から Balance・Filter・PluginManager.exe(15,138,816 B)を引くと一致 |
| 固定の行 + 本数(RM_MAX 192 に対して) | 8 + 165 = 173(**残り 19**) |
| SizeOfImage が大きい順の上位 14(本) | 下の表 |

SizeOfImage が大きい順(上位 14。単位は B。ratio は SizeOfImage ÷ ファイルの大きさ):

| DLL | ファイル | SizeOfImage | ratio |
| --- | ---: | ---: | ---: |
| FL Studio Mobile\FL Studio Mobile_x64.dll | 12,141,568 | 44,601,344 | 3.67 |
| FL Studio Mobile Rack\FL Studio Mobile Rack_x64.dll | 8,231,936 | 40,673,280 | 4.94 |
| FL Studio Mobile Rack FX\FL Studio Mobile Rack FX_x64.dll | 8,228,864 | 40,669,184 | 4.94 |
| DirectWave\DirectWave_x64.dll | 1,120,256 | 17,997,824 | 16.07 |
| Patcher(Effects)\Patcher_x64.dll | 7,056,384 | 7,872,512 | 1.12 |
| Patcher(Generators)\Patcher_x64.dll | 7,052,800 | 7,868,416 | 1.12 |
| System\Tools\Plugin Manager\PluginManager.exe | 7,158,856 | 7,315,456 | 1.02 |
| Harmor\Harmor_x64.dll | 6,478,336 | 6,639,616 | 1.02 |
| Soundgoodizer\Soundgoodizer_x64.dll | 6,407,680 | 6,500,352 | 1.01 |
| Autogun\Autogun_x64.dll | 6,291,456 | 6,455,296 | 1.03 |
| Slicex\Slicex_x64.dll | 6,282,240 | 6,447,104 | 1.03 |
| Vocodex\Synthesizer\Sytrus_x64.dll | 6,308,352 | 6,402,048 | 1.01 |
| Edison\Edison_x64.dll | 6,223,360 | 6,389,760 | 1.03 |
| Generators\Sytrus\Sytrus_x64.dll | 6,269,440 | 6,361,088 | 1.01 |

- SizeOfImage のうち、ファイルに無い部分の合計: 135,043,912 B(ファイルの大きさより大きい行だけの和)。そのうち **4 本(FL Studio Mobile ×3・DirectWave)で 114,219,008 B**。この余りが何のセクションか(`.bss` かどうか)は、DLL の本体がこの機械に無いため **確認できない**。

### 2.3 記録との照合 [記録・推定]

- 記録: FLEX を足すと、超過は 18,612,224 B(#1554)。上の残り 21,889,024 B に当てると、FLEX のイメージの合計は約 40.5 MB の計算になる(40,501,248 B = 21,889,024 + 18,612,224。[推定])。FLEX の補助の SizeOfImage は、`inputs/plugin-image-sizes.tsv` に無い(FLEX_x64.dll の 5,283,840 B だけ)。**確認できない**。
- 記録: 「100 を超える大きなプラグイン(Edison 6 MB・FLEX 19 MB・Serum 2 など)」。Edison の SizeOfImage は 6,389,760 B(表)。FLEX と Serum 2 の値は、表に無い。

### 2.4 外部のプラグインの扱い [記録・コード・推定]

- 記録(依頼者の方針): 外部の DLL(Serum 2・OTT・Vital)は、実行時にユーザーが持ち込む物。build の時に基底を決められない。
- コード: 現在の build は、外部の 3 本を `ci/artifacts.lock` の `installers/` の行から、build の時に取得する(`lift/crates/fe-build/src/main.rs` の `external_keys`・`external_steps`。SHA-256 で固定)。`inputs/external-plugins.tsv` の 3 行も、build の時に知っている物。
- 推定: 2 つは両立しない。実行時に持ち込む DLL は、build の時に固定の基底を割り当てられない。だから、**B1(固定の領域を広げる)は、build の時に知っている DLL を増やすだけで、依頼者の方針の外部の DLL は入らない。** 入れるには、生成コードが基底に依らない形(B2)が要る。基底を読み込みの時に決めてから、そのまま lift し直すことは、ブラウザの中では行えない(lift は build のツール)。**採る案への答え(2.10)**: B2 はアドレスの部分に答える(イメージの基底を読み込みの時に決め、DIR64 を .reloc の表で当てる)。lift の部分には答えない(S3。別の決定)。

### 2.5 設計の選択肢

- **B1: GLOBAL_BASE を上げる**(変更は小さい)。イメージ領域は GLOBAL_BASE − 0xC1D0000。データとヒープとスタックは、GLOBAL_BASE から 4 GiB までの間(現在は 3,305,308,160 B)。例: 2 GiB(2,147,483,648 B)に上げると、イメージ領域は 1,944,256,512 B(今の約 2.5 倍)で、データとヒープの上限は 2 GiB になる。**ヒープとデータの上界は実測した**(2.6。788,398,080 B)。変更は `link.rsp`・`plugins.rs` の定数と試験 `the_global_base_is_the_one_of_the_link`。
- **B2: 基底を実行時に決める**(生成の仕組みを変える)。生成コードの RIP 相対の定数・リターンアドレスの定数・`f_<va>` の名前・dispatch の VA・seeds と hooks の VA を、基底からの相対にする(fe-lift の `ea` と `gen_all.rs`、fe-wasmgen、`dispatch.rs`、`fe-decode` の seeds)。影響は大きい(XL 以上。数は 2.9)。得られるもの: イメージを使う時に割り当てられ、使わないイメージは領域を取らない。**同時に読まれうるイメージは、同じアドレスに置けない**(どの組み合わせも起こりうる。推定)。だから「使い終えたら外す」の区間の再利用は、B2 の上でしか成り立たない。
- **B3: memory64**: 4 GiB の上限を超える。全体のビルドと性能の評価が要る。ブラウザの対応範囲は **確認できない**。
- **B4: SizeOfImage の余りを減らす**: 4 本で 114 MB。余りの中身が確かめられれば、イメージ領域を減らせるかもしれない。**確認した**(2.7): 余りは `.data` の 0 埋めの尾で、DLL の中身を変えずには縮められない。
- **B5: 行数の上限を上げる**: RM_MAX 192 は 4 箇所(2.1)。B1〜B4 のどれでも、192 行を超えるなら要る。残り 19 行。

採る案: B2(イメージの基底を、イメージを使う時に割り当てる。読み込みの時に `.reloc` の DIR64 を当てる)。段階は 2.10。B1 は、2 GiB の監査の後に限る一時の手(2.8)。B3 は確認できないので採らない。B4 は縮められない(2.7)。B5 は B2 の S2 で扱う(2.10)。

### 2.6 先に測った値 [実測。runner の値。この機械とは別枠]

測り方: 製品の build(`fe-build engine` と `fe-build bundle`。HEAD `88c1a608` の木)の bundle を Chrome で起動し、`window.__app.engineMemoryBytes`(linear memory の大きさ)を読んだ。流れ A〜D は `tools/smoke/welcome-flow.mjs` のコピー(各流れの終わりに同じ値を読む。写しは一時の物で、消した)。

| 項目 | 値 |
| --- | ---: |
| 起動の直後(first idle)の linear memory | 1,773,600,768 B |
| 流れ A・B・C・D の後の linear memory(4 本とも同じ) | 1,778,057,216 B |
| GLOBAL_BASE | 989,659,136 B |
| **データとヒープの上界**(流れ後の memory − GLOBAL_BASE) | **788,398,080 B(752 MiB)** |
| 起動確認: elapsedMs(中央値。cold 17,547 ms) | 15,282 ms |
| 流れ A〜D の preBootBytes(4 本とも同じ) | 314,447,080 B(上限 330,000,000) |
| 流れ A〜D の elapsedMs | 14,942・15,120・15,051・14,957 ms |

- 上界の理由: linear memory は伸びるだけで縮まない。伸ばすのは malloc の sbrk なので、memory の大きさは使った最も高いアドレスより大きい(伸ばす刻みの分だけ)。
- 測れなかった物: 実使用量(mallinfo の uordblks)。`lift/harness/wasm/heap_probe.c`(決定 0134)は、製品の link に入っていない。入れると製品の変更になるので、この 1 回では入れない。
- 流れ A〜D の間の増え: 4,456,448 B(起動の直後から)。曲を読む流れは、まだ測っていない。
- この回の木(HEAD `88de08c5` に `start_up_` のテストを足した木)の値: 製品の bundle の起動確認は elapsedMs 18,452 ms。流れ A〜D の preBootBytes は 323,735,406 B(上限 330,000,000 の内、余り 6,264,594 B)で、上の 314,447,080 B より 9,288,326 B 多い。engine.wasm は 176,671,333 B。この回は、データとヒープの上界(memoryBytes)を読んでいない。上界の値は、上の表のツリーのものである。

### 2.7 SizeOfImage の余り(B4)の中身 [実測。抽出ツリー(lift/out-app/host)の DLL のセクション表]

| DLL | SizeOfImage | ファイルの大きさ | SizeOfImage − ファイル | `.data` の仮想サイズ | `.data` の raw |
| --- | ---: | ---: | ---: | ---: | ---: |
| FL Studio Mobile_x64.dll | 44,601,344 | 12,141,568 | 32,459,776 | 32,776,484 | 340,480 |
| FL Studio Mobile Rack_x64.dll | 40,673,280 | 8,231,936 | 32,441,344 | 32,608,468 | 188,928 |
| DirectWave_x64.dll | 17,997,824 | 1,120,256 | 16,877,568 | 16,870,740 | 10,240 |
| Harmor_x64.dll | 6,639,616 | 6,478,336 | 161,280 | 378,344(`.bss` 135,496 を別に持つ) | 378,368 |
| Edison_x64.dll | 6,389,760 | 6,223,360 | 166,400 | 386,008(`.bss` 136,788 を別に持つ) | 386,048 |

- 上の 4 本(FL Studio Mobile ×3・DirectWave)の余りの和 114,219,008 B の、ほぼ全部は `.data` の仮想サイズの尾(raw に無い、0 で埋まる部分)。FL Studio Mobile Rack FX は、この表に無い(未測定。同じ形と見込む。推定)。
- 答え: 余りは、ファイルに中身の無い書き込める 0 の領域で、guest は使える。DLL の中身を変えずに縮める方法は無い。B4 は縮める案として採らない。B2 で、読み込んだイメージだけが領域を取るようになれば、この尾も同時に使われる時だけ領域を取る。

### 2.8 B1 の見積もり [計算。GLOBAL_BASE の値と 2.6 の上界から]

| GLOBAL_BASE | 値(B) | イメージ領域(GLOBAL_BASE − 0xC1D0000) | 165 行の和(764,542,976 B)の残り | データとヒープの空き(4 GiB − GLOBAL_BASE) | 上界の時の合計が 2 GiB に届くまでの余り |
| --- | ---: | ---: | ---: | ---: | ---: |
| 0x3AFD0000(現在) | 989,659,136 | 786,432,000 | 21,889,024 | 3,305,308,160 | 369,426,432 |
| 0x44000000 | 1,140,850,688 | 937,623,552 | 173,080,576 | 3,154,116,608 | 218,234,880 |
| 0x48000000 | 1,207,959,552 | 1,004,732,416 | 240,189,440 | 3,087,007,744 | 151,126,016 |
| 0x60000000 | 1,610,612,736 | 1,407,385,600 | 642,842,624 | 2,684,354,560 | −251,527,168(2 GiB を越える) |
| 0x80000000 | 2,147,483,648 | 1,944,256,512 | 1,179,713,536 | 2,147,483,648 | −788,398,080(ヒープの全部が 2 GiB より上) |

- 2 GiB を越えない範囲の上限は 0x51020000(1,359,085,568 B)。余りが 0 になる。
- 0x48000000 なら、2 GiB 未満で 240 MB の空き(現在の約 11 倍)。FLEX の超過 18,612,224 B は入る。
- 2 GiB を越える案は、ページの符号つき読みの監査が前提。grep で見えた箇所: `app/src/engine/worker.ts` の 231(`ptr >> 2`)・244・258・481(`new Int32Array(mem.buffer, ptr, …)`)、`lift/harness/web/clip/fle_clip_lib.js` 13(`HEAPU8.slice(units, …)`)、`lift/harness/web/fruity/fle_idle_lib.js` 22・24、`lift/harness/web/filedlg/fle_filedlg_lib.js` 49(`_malloc` の戻り値は符号つきで読まれる)。全部は数えていない(推定)。
- 初期の memory は GLOBAL_BASE + 384 MiB(現在の差と同じ。推定: wasm-ld は、データの終わりより小さい初期の大きさを許さない。未確認)。0x48000000 では初期 1,610,612,736 B(現在 1,392,312,320 B)。コミットの増分は約 0.2 GB(推定。ブラウザのコミットの扱いは未確認)。

### 2.9 B2 の影響範囲 [grep と読み取りの数。数え方を併記]

数え方: 各 crate の `src/` の下(tests を除く)で `grep -rn` と `grep -c` の行数。1 行に複数あれば 1 と数える。`base` の語は、基底以外の意味も含むので、上限として見る。

| 場所 | 数 | 基底に依る形 |
| --- | ---: | --- |
| fe-lift/src: `UINT64_C({` の format(VA を定数で書く) | 53(22 ファイル) | RIP 相対のアドレス・リターンアドレス・分岐先。`lib.rs` が 9 |
| fe-lift/src: `image_base` | 21 | RVA の計算(`va − image_base`)、ヘッダの読み |
| fe-lift/src: `f_{…}` の関数名 | 13(7 ファイル) | 関数名が VA(`f_<va>`) |
| fe-lift/src: `dispatch.rs`・`gen_all.rs` の VA の表 | 2 + 1 | 間接呼び出しの表(VA をキー)・モジュールの表(base) |
| fe-wasmgen/src: `f_` の import・export 名 | 12(テストの行 4 を含む) | VA の名前(`c.f_<va>`・`env.f_<va>`) |
| fe-decode/src: base・image_base を使う | 8 ファイル | 解析は、基底で書き換えた DLL(rebased)の上で行う |
| fe-pe/src/rebase.rs | 1 ファイル | DIR64 の書き換えの本体(build の時) |
| fe-build/src/plugins.rs: `base` の語 | 52 | `assign_bases`・モジュールの行・rebased の名前 |
| fe-build/src/plugins.rs: hook・omit・seeds の `base + r` | 3(556・844・825 行) | hook の VA・omit の VA・seeds の VA |
| 全体: DIR64 の数(抽出ツリーの 167 の DLL) | 10,652,803(最大 Patcher_x64.dll の 134,528) | 基底に依るデータのアドレス。読み込みの時に当てる量 |

- DIR64 の数: `.reloc` の表を読んだ(HIGHLOW は 2,477)。DLL の中のアドレス(データと、命令の中の絶対アドレス)の両方を含む。読み込みの時にこれを当てれば、基底は実行時に決まる。

### 2.10 採る案(B2)の理由と段階

理由:
1. 目的(Issue の本文)は「イメージを使う時に割り当てる設計」。B1 は、使わないイメージも含めた和で領域を取るので、目的を満たさない。
2. B1 は 2 GiB の手前で 240 MB まで(2.8)。2.6 の上界は伸びるので、この余りは監査の無しには使い切れない。
3. 外部のプラグインのアドレスの部分に答えるのは B2 だけ(2.4)。`.reloc` の DIR64 の表(2.9)が、基底に依るアドレスの一覧になっている。

段階(1 回目は、設計と測定まで。実装は次の回から):
- **S1**: Fruity Balance 1 本を、基底に依らない形で lift する。RIP 相対と DIR64 のアドレスを「イメージの基底 + RVA」にし、読み込みの時(`fle_realmod` の読み込み)に `.reloc` の DIR64 を当てる。受け入れの案: 基底を 2 通り(0xC1D0000 と別の値)にして、起動確認と流れ A〜D が同じ結果になる。lift の出力の大きさと、fps の差は未測定(測る)。
- **S2**: 165 行を同じ形にする。`assign_bases` は、読み込みの時の割り当て(空いた区間に置く)に変える。GLOBAL_BASE の検査は、同時に写すイメージの合計の検査になる。行数の上限(B5: 192。残り 19)は S2 で見直す。同時に写すイメージの数は未測定(boot の log の 30 行の切り出しには無い)。
- **S3**: 外部のプラグイン(実行時に持ち込む DLL)。B2 はアドレスの部分だけ答える。lift を、ブラウザの中で行うか、x86 を解釈するかは、別の決定。この所見では決めない。
- **S0(任意)**: S1 の前に B1 を 0x48000000 まで入れると、FLEX の超過が入る。ただし 2 GiB の監査(2.8 の箇所)が先。この回では入れない。

## 3. 起票と依存

| 下書き | Issue | 題名 | Size | Priority | blocked_by | 親 |
| --- | --- | --- | --- | --- | --- | --- |
| 271 | #1558 | (A) プラグインの C 化した部分を、プラグインごとの lazy の wasm に分ける | XL | High | なし | #1322 |
| 272 | #1559 | (B) プラグインの DLL イメージを、使う時に address space へ割り当てる | XL | High | なし | #1322 |

- 両方 `blocked_by: []`(依頼文の指示)。両方とも `lift/crates/fe-build/src/plugins.rs` と `lift/` の生成ステップに触れる。衝突は後から入る方が直す。
- (A) と (B) は、#1545(下書き 259)の `pack_args` と `plugins.rs` に触れる。
- (B) の 1 回目は、設計の所見までで終えてよい。実装は 2 回目以降。

## 4. 確認できなかった物(理由つき)

- `.tmp-art/1545/report.md`・`.tmp-art/1554/report.md`: この作業ツリーに無い。記録の数値(4 種類の内訳・+21.4 MB・18,612,224 B)は検証していない。
- 98 単位の obj・wasm の大きさ・プラグインごとの C 化の寄与: 測った(1.4。runner の値。このツリーで 71 単位)。98 と 22,077,694 B の記録とは一致せず、元のツリーの違いは確かめていない。最終の engine.wasm の中の関数ごとの大きさは、名前の無い module からは取れず、未確認(link.map の値は wasm-opt の前)。
- m9 の C の定義のうち、n0 の表に無い約 51 件(138 件の C 化と別。何の関数かは未確認)。
- engine.wasm の `engine-wasm-baseline` の値(168,070,182 B)は、変更の前のツリーの runner の値(`fe-build engine` と `fe-build bundle` の 1 回)。
- データとヒープの実使用量(mallinfo の uordblks): 測っていない。製品の link に計測の口が無い(`lift/harness/wasm/heap_probe.c` は製品の link に入っていない。2.6)。測れたのは上界(linear memory の大きさ)だけ。
- DLL の本体(セクションの表): リポジトリには `binaries/win64/FLEngine_x64.dll` しか無い。抽出ツリー(lift/out-app/host)の DLL は、この runner で読んだ(2.7・2.9)。FL Studio Mobile Rack FX の表は未測定。
- FLEX の補助と Serum 2・OTT・Vital の SizeOfImage: 表に無い。
- wasm64 の対応範囲: 確認していない。
- `cargo test -p fe-build` の既存の失敗(#1540): この所見では実行していない。
