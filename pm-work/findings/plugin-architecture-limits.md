# プラグインの構造の限界: (A) C 化した部分の混入と (B) 像の領域の固定

PM の所見(2026-11-29 JST。読んだ HEAD: `afdbeb12`)。下書き 271(A)と 272(B)の入力。依頼者の方針: 内蔵のエフェクトとインストゥルメントを、1 プラグイン 1 wasm で、lazy(起動の後に取る)に入れる。各 1 GB 未満。

## 出典の区別

- **[実測]** この作業ツリーのファイルと、そこから計算した値(計算の式を併記)。`tools/plugin-layout/wave2-plugins.mjs` を一時の場所で走らせた(読み取りだけ。出力は消した)。製品のビルドと cargo は、この機械では行っていない。
- **[コード]** 読んだコードの経路(ファイルと行を併記)。動かして確かめてはいない。
- **[記録]** 依頼文と既存の所見・コミットメッセージの数値。この作業ツリーに元の報告は無い(`.tmp-art/1545/report.md`・`.tmp-art/1554/report.md` は無い。`.tmp-art2/` には 1386〜1552 だけ)。ここでは検証していない。
- **[推定]** 明記する。

## 0. 要点

1. **(A)** 起動の前に取る量のうち、プラグインに依る増えは engine.wasm に入る **[推定。強い]**。engine.wasm には、プラグインの C 化した部分(生成 C のうち、wasm にできなかった関数の本体)がリンクされる **[コード]**。**測った(1.4。runner の値)**: この木の 18 本の C 化した部分は、71 単位・2,484 関数・obj 合計 10,936,825 B。engine 内の合計は 2,966,180 B(`link.map` の CODE。wasm-opt の前の値)で、link 全体の CODE 177,173,760 B の約 1.7%。寄与の大きい順は Sytrus・plugin-manager・lameenc。記録の「1 本あたり約 83 KB」は 3 本の平均で、「100 本で数十〜百数十 MB」は外挿にすぎない **[推定]**。この木の 18 本では 1 本あたり約 165 KB(engine 内・wasm-opt の前)で、本数が増えても 1 本ごとの寄与は、本体ごとに 150〜270 KB の範囲に収まる。大きな C 部分を持つ本(FLEX の補助。記録で +21.4 MB)は、この木には無く、確かめられない **[未確認]**。
2. **(B)** 像の領域は固定で、**第 2 波までの 165 行で、残りは 21,889,024 B(2.8%)** **[実測]**。像の基底は生成コードの絶対番地に入るため、像を使う時に割り当てるには、生成の仕組みを基底に依らないように変える必要がある **[コード]**。最も小さい第一歩は GLOBAL_BASE を上げること(要: データとヒープの最大使用量の実測。未測定)。
3. **数の上限も近い**。固定の 8 行とプラグインの 165 行で 173 行。realmod の上限 192 まで **残り 19 行** **[実測・コード]**。外部のプラグイン 3 本と FLEX の補助で、数行で届く。(B) の設計は、この上限も扱う。

## 1. (A) プラグインの C 化した部分が engine.wasm に入る

### 1.1 経路 [コード]

- `lift/crates/fe-build/src/main.rs` の `plan_with`: `units` の段(`FindUnits`)が、一覧に無い `m<K>-<NN>.c` を gen の出力から求める(`plugins::check_units`)。`compile-extra` の段がそれを obj にする。`link` の段は `plugins::EXTRA_OBJS` の語を engine の link の末尾に足す(`Step::RunWords`)。**→ プラグインの C 化した単位は engine.wasm にリンクされる。**
- `lift/harness/b2d2/gen.args`: `--omit-list lift/out-app/plugins/lowered-all.txt --split-bytes 10000000`。`lowered-all.txt` は、各プラグインの `lowered-<key>.txt` の和(`plugins::merge_lists`)。fe-wasmgen が wasm にした関数の VA。
- `lift/crates/fe-lift/src/split.rs` の冒頭: 単位の切り方は、**省く前の**生成 C の大きさで決まる。省いた関数の本体は単位から抜き、プロトタイプは残す。**→ 単位の数は、C 化した部分の残りの量を表さない。** 関数の振り分けの結果は、単位の中身で決まる。dispatch table(VA と関数の組)は `PREFIX-tables.txt` に出る。
- `lift/crates/fe-wasmgen/src/hybrid.rs` の冒頭と 559 行付近: 直接の wasm(lowered の関数)は、C 化した部分の関数を `c.<name>` で import する(`exports.rsp` が、その名前を C 部分の export にする)。C 化した部分は、lowered の関数を `env.f_<va>` で import する。`--separate`(#1342)のプラグインは、engine と別の module で、import は `c` だけ。
- `app/src/engine/xmod.ts` の冒頭: 別 module は LoadLibrary の時に読んで instantiate し、`f_<va>` の import を供給する(`forwarders`)。
- `lift/runtime/fle_runtime.h:64`: `fle_ld`・`fle_st` は `static inline`。C 化した部分の番地の読み書きは、module の境界を越えない。越えるのは、非 inline の runtime 関数と、間接呼び出しの表。

### 1.2 記録の値 [記録]

- 単位 98 本、obj 22,077,694 B(`lift/out-app/plugins/extra-units.txt`。この作業ツリーには無い。**確認できない**)。
- 起動の前の取得の内訳(#1545 の実測): engine wasm 175,841,173 B・DLL pack 77,444,112 B(固定の 8 DLL)・seed pack 66,851,297 B・glue 2,313,776 B。計 322,450,358 B(コミット `94dbfe01` のメッセージ。上限を 330,000,000 にした)。
- 1 本あたりの増加: 3 本(Chorus・Compressor・Convolver)で 250,750 B(#1439。約 83.6 KB/本)。
- FLEX(#1554): 補助の `engine_x64.dll`・`engineV2_x64.dll` の C 部分で +21.4 MB。

### 1.3 推定と、その確かめ方

- 推定(強い): 4 種のうち、プラグインに依る増えは engine wasm に入る。DLL pack は固定の 8 DLL。seed pack は固定の表と、lazy の目録。glue は JS で一定。→ 確かめ: 下書き 271 の「測る」の 1。
- 外挿の誤り: 「100 本で数十〜百数十 MB」は、1 本の平均 83 KB と、FLEX 1 本の +21.4 MB を混ぜた値ではない。プラグインごとの C 部分は、大きく違うはず(`fe-wasmgen` が wasm にできた割合による。下の 1.4)。**プラグイン間の差を測るのが最初の仕事。**

### 1.4 プラグインごとの C 化した部分 [実測の表 + 未測定の列]

現在の `lift/plugins/*/plugin.tsv` の 18 行(HEAD `afdbeb12`)。`omit` の数と hook の型は、plugin.tsv の値 [実測]。C 化した部分の大きさは **未測定**(build の出力 `lift/out-app/` がこの機械に無いため)。

| key | 役割 | DLL の大きさ (B) | hook | omit の数 | C 化の単位 (m<K>) | C 化の関数 | obj (B) | engine 内 (B) |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| effects.fruity-balance.fruity_balance_x64.dll | 本体 | 3,718,656 | 既存の 3 点 | 1 | 4 (m9) | 138 | 597,064 | 150,641 |
| effects.fruity-delay-bank.fruity_delay_bank_x64.dll | 本体 | 3,917,312 | 個別の 3 点 | 0 | 4 (m10) | 139 | 599,100 | 152,229 |
| effects.fruity-delay.fruity_delay_x64.dll | 本体 | 3,773,440 | 個別の 3 点 | 0 | 4 (m11) | 138 | 597,064 | 150,641 |
| effects.fruity-fast-dist.fruity_fast_dist_x64.dll | 本体 | 3,703,296 | 個別の 3 点 | 0 | 4 (m12) | 138 | 597,064 | 150,641 |
| effects.fruity-fast-lp.fruity_fast_lp_x64.dll | 本体 | 3,752,448 | 個別の 3 点 | 0 | 4 (m13) | 138 | 597,064 | 150,641 |
| effects.fruity-filter.fruity_filter_x64.dll | 本体 | 3,780,608 | 既存の 3 点 | 0 | 4 (m14) | 138 | 597,064 | 150,641 |
| effects.fruity-flanger.fruity_flanger_x64.dll | 本体 | 3,716,608 | 個別の 3 点 | 0 | 4 (m15) | 138 | 597,064 | 150,641 |
| effects.fruity-flangus.fruity_flangus_x64.dll | 本体 | 3,686,912 | 個別の 3 点 | 0 | 4 (m16) | 138 | 597,064 | 150,641 |
| effects.fruity-notebook-2.fruity_notebook_2_x64.dll | 本体 | 3,612,672 | 個別の 3 点 | 0 | 4 (m17) | 141 | 603,380 | 155,598 |
| effects.fruity-panomatic.fruity_panomatic_x64.dll | 本体 | 3,759,616 | 個別の 3 点 | 0 | 4 (m18) | 138 | 597,064 | 150,641 |
| effects.fruity-parametric-eq.fruity_parametric_eq_x64.dll | 本体 | 3,816,960 | 個別の 3 点 | 0 | 4 (m19) | 139 | 599,100 | 152,229 |
| effects.fruity-phaser.fruity_phaser_x64.dll | 本体 | 3,708,928 | 個別の 3 点 | 0 | 4 (m20) | 138 | 597,064 | 150,641 |
| effects.fruity-reeverb-2.fruity_reeverb_2_x64.dll | 本体 | 3,831,808 | 個別の 3 点 | 0 | 4 (m21) | 138 | 597,064 | 150,641 |
| effects.fruity-reeverb.fruity_reeverb_x64.dll | 本体 | 3,714,048 | 個別の 3 点 | 0 | 4 (m22) | 138 | 597,064 | 150,641 |
| lameenc_x64.dll | 補助 | 465,720 | なし | 0 | 1 (m24) | 46 | 305,503 | 173,947 |
| plugin-manager.pluginmanager.dll(.exe) | 補助 | 7,158,856 | 個別の 3 点 | 0 | 6 (m25) | 207 | 931,729 | 255,657 |
| reverb_x64.dll | 補助 | 492,544 | なし | 0 | 1 (m26) | 81 | 279,399 | 147,548 |
| generators.sytrus.sytrus_x64.dll | 本体 | 6,269,440 | 個別の 3 点 | 1 | 7 (m23) | 213 | 1,050,910 | 271,921 |
| **合計(18 本)** | | | | | 71 | 2,484 | 10,936,825 | 2,966,180 |

数え方(この木で測った。runner の値。すべて `lift/out-app/` の build の出力):
- **C 化の単位**: `lift/out-app/plugins/extra-units.txt` の行のうち `m<K>-` で始まる物。K は `lift/out-app/plugins/modules.tsv` の行番号(1 始まり。8 行の固定の後の 9〜26)。
- **C 化の関数**: `lift/out-app/hyb/n0-<key>.tsv` の行数(ヘッダを除く。生成の全関数)− `lift/out-app/plugins/lists/lowered-<key>.txt` の行数。status が ok 以外の関数の数と一致する(18 本とも一致)。照合: m9 の C の定義のうち、n0 の表で ok 以外の関数は 138 で、同じ(残りの定義 51 は n0 の表に無い。**未確認**)。
- **obj**: `lift/out-app/obj/mod/m<K>-*.o` の大きさの和。
- **engine 内**: `lift/out-app/web/link.map` の CODE 節で、入力が `m<K>-*.o` の関数の大きさの和(`f_<va>` の関数と、各 obj に複製された static inline の helper を含む。helper は 483,764 B(全体)。**wasm-opt の前**の値。最終の engine.wasm は wasm-opt と hybrid の後で、関数ごとの最終の大きさは、名前の無い module からは取れない(未確認)。`flengine6.c.opt.wasm` と `flengine6.wasm` の比は 0.78 で、最終の大きさは概ねこの比で縮むと見込む **[推定]**)。
- 寄与の大きい順(engine 内): Sytrus 271,921 B・plugin-manager 255,657 B・lameenc 173,947 B。
- 記録との差: 記録の「単位 98 本、obj 22,077,694 B」は、この木の 71 本・10,936,825 B と一致しない。元の木が違う可能性。**未確認**。

注: この表は現在の木の 18 行。`effector`・`emphasis`・`fl-studio-mobile-rack-fx` は、コミット `be37a971` で main から外れた(#1546 が入れ直す)。**Sytrus は generator。`tools/plugin-run` は effect(`effects.*`)だけを名前で解決する**(`tools/plugin-run/run.mjs` の `resolveNames`。#1553 が直す)。

### 1.5 設計の選択肢

- **A1: C 化した部分を、プラグインごとの separate wasm にする**(#1342 の形の延長)。
  - 必要なこと: (i) C 化した単位の外部参照を、`c`(engine の export)からの import にする。export の一覧は、今の `exports.rsp` と同じ作り方で足す。(ii) 間接呼び出しの表(VA → 関数)の参照を、別 module の `f_<va>` の export に結ぶ(`xmod.ts` の forwarders の仕組みを使う)。(iii) 単位の static データと `__tls_base`・memory の共有。(iv) JSPI と setjmp(`-sSUPPORT_LONGJMP=wasm`・`-sJSPI`)の、module の境界をまたぐ扱い。(v) fe-build に、単位の wasm をリンクする段を足す。
  - 推定: engine.wasm の増えは、C 化した部分の wasm の大きさの分だけ減る。性能: `fle_ld`・`fle_st` は inline なので影響は小さいと見込む。境界を越える呼び出しの頻度は未測定。
- **A2: C 化した関数を減らす**: fe-wasmgen で wasm にできる関数を増やす。どの関数が C に残るかの理由(report の `status` 列)の表が要る。
- **A3: A1 と A2 の併用。** どちらが効くかは、1.4 の表(未測定の列)で決める。
- 注意: A1 でも、生成 C の番地は基底に依存する(2.1)。**A1 は (B) の制限を変えない**。
- **C 化の理由の内訳 [実測。18 本の合計 2,484 関数の `status` 列]**: atomic RMW(fle_cas・fle_xchg・fle_xadd)が C 経路 **1,291(52.0%)**(`lift/crates/fe-wasmgen/src/lower.rs:1565` が Err を返す)。import が C ランタイムで未対応 **543(21.9%)**(`lower.rs:1447`・`5284`)。メモリの可変ビット番号の bit test 218(8.8%)。hybrid で未選択 86(3.5%)。flag の定義が無い 116(4.7%)。その他 230(Imul 1-byte 52・32-bit addressing 49・RSP 37・sse destination 32・Xgetbv 20・FS/GS 16・Emms 16・8/16-bit rotate 4・Pmulld 3・undecodable 1)。
- 採る案: **A2 の第 1 段(atomic RMW を wasm の原子命令で下ろす)**。理由: (i) A1 の効き目の上限は、この木の engine 内の 2,966,180 B(wasm-opt の前。最終は概ね 0.78 倍 **[推定]**)で、A1 の境界(import・export・間接表・`__tls_base`・memory・JSPI)の変更は、この量に対して大きい **[判断]**。(ii) A2 の第 1 段は、52% の理由が 1 箇所の拒否(`lower.rs:1565`)なので、境界を変えずに wasm 側で受けられる見込み **[推定。原子命令と共有 memory(スレッド)の扱いは未確認]**。下ろした関数は、プラグインの直接の wasm(lazy)へ移り、起動の前の engine から外れる。残る 543(import 未対応)は C のまま。A1 は、その残りに対してだけ後で検討する。

### 1.6 測る順序(提案)

1. 変更の前の木で、build と bundle を 1 回行い、engine.wasm の復号後の大きさを記録する(下書き 271 の「測る」の 1。比べる基準の値になる)。所見に `engine-wasm-baseline: <整数>` の行として書き、commit する。
2. プラグインごとに、C 化した単位の数・関数の数(生成 C の関数 − `lowered-<key>.txt` の行数)・obj の大きさ・wasm の大きさを表にする(1.4 の未測定の列を埋める)。
3. 寄与の大きい順に、A1 か A2 かを選ぶ。

engine-wasm-baseline: 168070182

## 2. (B) プラグインの像の領域が固定

### 2.1 経路 [コード]

- `lift/crates/fe-build/src/plugins.rs` 29 行: `GLOBAL_BASE = 0x3AFD_0000`(989,659,136 B)。`assign_bases(static_end, sizes)`(496 行)は、64 KiB 単位で、前の像の後ろに詰める。`cur > GLOBAL_BASE` で止まる(503 行)。
- `lift/harness/web/link.rsp`: `-sGLOBAL_BASE=989659136`・`-sINITIAL_MEMORY=1392312320`・`-sMAXIMUM_MEMORY=4294967296`(wasm32 の上限 4 GiB)。JS の側には、基底の値は無い(`app/src` と `tools/` を検索した)。
- **基底が生成コードに入る**: `lift/crates/fe-lift/src/lib.rs` の `ea`(285 行)は、RIP 相対のメモリ参照を `UINT64_C(<VA>)` の定数で出す(290 行)。呼び出しの戻り番地(`UINT64_C({next:#x})`。683 行)も、VA の定数。関数名は `f_<va>`。`image_base` は 1216 行で、RVA の計算に使う。→ **基底を変えると、生成コードを作り直す必要がある**。
- `fe-pe rebase` は、DIR64 の再配置を適用する(`lift/crates/fe-pe/src/rebase.rs`)。データの中のポインタは直るが、生成コードの定数は直らない。
- 画像は LoadLibrary の時に写す(`lift/runtime/fle_realmod.h`。#1341 の `fle_realmod_map_image`)。HMODULE は基底そのもの(decision 0080 D5 の記録)。
- 行数の上限: `RM_MAX 192`(`lift/runtime/fle_realmod.c:21`)・`SHARED_MODULE_REALMODS 192`(`fle_cursor.c:56`)・`MAIN_REAL_MAX 192`(`lift/harness/two/main_two.c:60`)・`IMG_MAX 193`(`lift/runtime/fle_seh.c:77`)。`plugins.rs` の `generate` は、`fixed.len() + dlls.len() > limit` で止まる(816 行)。固定の行は `lift/harness/b2d2/modules.tsv` の 8 行。

### 2.2 実測 [実測]

計算(HEAD `afdbeb12`): `lift/plugins/*/plugin.tsv` の 18 行 と、`tools/plugin-layout/wave2-plugins.mjs` が出す第 2 波の 159 行の和集合(guest の一致で 1 本に数える)。大きさは `inputs/plugin-image-sizes.tsv`(SHA-256 で引く)。残りの領域は 786,432,000 B(= 0x3AFD0000 − 0xC1D0000 = 750 MiB)。

| 項目 | 値 |
| --- | ---: |
| 第 2 波の表の行 | 159(131 本体。ファイル合計 602,251,576 B。ツールの注釈と一致) |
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

- 記録: FLEX を足すと、超過は 18,612,224 B(#1554)。上の残り 21,889,024 B に当てると、FLEX の像の合計は約 40.5 MB の計算になる(40,501,248 B = 21,889,024 + 18,612,224。[推定])。FLEX の補助の SizeOfImage は、`inputs/plugin-image-sizes.tsv` に無い(FLEX_x64.dll の 5,283,840 B だけ)。**確認できない**。
- 記録: 「100 を超える大きなプラグイン(Edison 6 MB・FLEX 19 MB・Serum 2 など)」。Edison の SizeOfImage は 6,389,760 B(表)。FLEX と Serum 2 の値は、表に無い。

### 2.4 外部のプラグインの扱い [記録・コード・推定]

- 記録(依頼者の方針): 外部の DLL(Serum 2・OTT・Vital)は、実行時にユーザーが持ち込む物。build の時に基底を決められない。
- コード: 現在の build は、外部の 3 本を `ci/artifacts.lock` の `installers/` の行から、build の時に取得する(`lift/crates/fe-build/src/main.rs` の `external_keys`・`external_steps`。SHA-256 で固定)。`inputs/external-plugins.tsv` の 3 行も、build の時に知っている物。
- 推定: 2 つは両立しない。実行時に持ち込む DLL は、build の時に固定の基底を割り当てられない。だから、**B1(固定の領域を広げる)は、build の時に知っている DLL を増やすだけで、依頼者の方針の外部の DLL は入らない。** 入れるには、生成コードが基底に依らない形(B2)が要る。基底を読み込みの時に決めてから、そのまま lift し直すことは、ブラウザの中では行えない(lift は build の道具)。

### 2.5 設計の選択肢

- **B1: GLOBAL_BASE を上げる**(変更は小さい)。像の領域は GLOBAL_BASE − 0xC1D0000。データとヒープとスタックは、GLOBAL_BASE から 4 GiB までの間(現在は 3,305,308,160 B)。例: 2 GiB(2,147,483,648 B)に上げると、像の領域は 1,944,256,512 B(今の約 2.5 倍)で、データとヒープの上限は 2 GiB になる。**ヒープとデータの最大使用量は未測定**(記録の memoryBytes 約 1.98 GB は、像を含む値で、内訳は不明)。変更は `link.rsp`・`plugins.rs` の定数と試験 `the_global_base_is_the_one_of_the_link`。
- **B2: 基底を実行時に決める**(生成の仕組みを変える)。生成コードの RIP 相対の定数・戻り番地の定数・`f_<va>` の名前・dispatch の VA・seeds と hooks の VA を、基底からの相対にする(fe-lift の `ea` と `gen_all.rs`、fe-wasmgen、`dispatch.rs`、`fe-decode` の seeds)。影響は大きい(XL 以上)。得られるもの: 像を使う時に割り当てられ、使わない像は領域を取らない。**同時に読まれうる像は、同じ番地に置けない**(どの組み合わせも起こりうる。推定)。だから「使い終えたら外す」の区間の再利用は、B2 の上でしか成り立たない。
- **B3: memory64**: 4 GiB の上限を超える。全体のビルドと性能の評価が要る。ブラウザの対応範囲は **確認できない**。
- **B4: SizeOfImage の余りを減らす**: 4 本で 114 MB。余りの中身が確かめられれば、像の領域を減らせるかもしれない。**未確認**(DLL の本体が要る)。
- **B5: 行数の上限を上げる**: RM_MAX 192 は 4 箇所(2.1)。B1〜B4 のどれでも、192 行を超えるなら要る。残り 19 行。

採る案: 未決。(B) の 1 回目で、B1〜B5 から選び、この行を決めた案の文に書き換える(例: `採る案: B1 と、ヒープの実測。`)。

## 3. 起票と依存

| 下書き | Issue | 題名 | Size | Priority | blocked_by | 親 |
| --- | --- | --- | --- | --- | --- | --- |
| 271 | #1558 | (A) プラグインの C 化した部分を、プラグインごとの lazy の wasm に分ける | XL | High | なし | #1322 |
| 272 | #1559 | (B) プラグインの DLL の像を、使う時に address space へ割り当てる | XL | High | なし | #1322 |

- 両方 `blocked_by: []`(依頼文の指示)。両方とも `lift/crates/fe-build/src/plugins.rs` と `lift/` の生成の段に触れる。衝突は後から入る方が直す。
- (A) と (B) は、#1545(下書き 259)の `pack_args` と `plugins.rs` に触れる。
- (B) の 1 回目は、設計の所見までで終えてよい。実装は 2 回目以降。

## 4. 確認できなかった物(理由つき)

- `.tmp-art/1545/report.md`・`.tmp-art/1554/report.md`: この作業ツリーに無い。記録の数値(4 種の内訳・+21.4 MB・18,612,224 B)は検証していない。
- 98 単位の obj・wasm の大きさ・プラグインごとの C 化の寄与: 測った(1.4。runner の値。この木で 71 単位)。98 と 22,077,694 B の記録とは一致せず、元の木の違いは確かめていない。最終の engine.wasm の中の関数ごとの大きさは、名前の無い module からは取れず、未確認(link.map の値は wasm-opt の前)。
- m9 の C の定義のうち、n0 の表に無い約 51 件(138 件の C 化と別。何の関数かは未確認)。
- engine.wasm の `engine-wasm-baseline` の値(168,070,182 B)は、変更の前の木の runner の値(`fe-build engine` と `fe-build bundle` の 1 回)。
- ヒープとデータの最大使用量、memoryBytes の内訳: 測っていない。
- DLL の本体(セクションの表): リポジトリには `binaries/win64/FLEngine_x64.dll` しか無い。
- FLEX の補助と Serum 2・OTT・Vital の SizeOfImage: 表に無い。
- wasm64 の対応範囲: 確認していない。
- `cargo test -p fe-build` の既存の失敗(#1540): この所見では実行していない。
