# プラグインのイメージ領域を上げる(B1): GLOBAL_BASE 0x48000000・行数の上限 512(#1573)

測定: runner の値(この機械とは別枠)。開始 2026-11-29 11:26 UTC、終了の時刻は報告に書く。作業は HEAD `5c0a3af0` から始めた。変更の commit は `03f1afbf`(上限とアドレス)と、テストの期待値の commit。

## 1. 変更の前と後の表

| 項目 | 変更の前 | 変更の後 |
| --- | ---: | ---: |
| GLOBAL_BASE(plugins.rs・link.rsp -sGLOBAL_BASE) | 0x3AFD0000(989,659,136 B) | 0x48000000(1,207,959,552 B) |
| イメージ領域(0xC1D0000 から GLOBAL_BASE まで) | 786,432,000 B(750 MiB) | 1,004,732,416 B(958.4 MiB) |
| 165 行の SizeOfImage(64 KiB 切り上げの和。2.2 節と同じ) | 764,542,976 B | 764,542,976 B(変わらない) |
| 残り(イメージ領域 − 165 行) | 21,889,024 B(2.8%) | 240,189,440 B(23.9%) |
| 行数の上限(RM_MAX・SHARED_MODULE_REALMODS・MAIN_REAL_MAX) | 192 | 512 |
| IMG_MAX(fle_seh.c)・VQ_MAX_IMAGES(fle_vmap.c) | 193 | 513 |
| INITIAL_MEMORY(link.rsp) | 1,392,312,320 B | 1,610,612,736 B(GLOBAL_BASE + 384 MiB) |
| MAXIMUM_MEMORY | 4,294,967,296 B | 4,294,967,296 B(変えない) |
| 現在の行数(固定 8 + 第 2 波までの 165) | 173 | 173(変えない) |

## 2. データとヒープの上界(2.6 と同じ方法)

方法: `tools/smoke/welcome-flow.mjs` のコピー(一時の物。終わりに消した)で、各流れ A〜D の終わりに `window.__app.engineMemoryBytes` を読んだ。上界 = その値 − GLOBAL_BASE。

| 項目 | 変更の前 | 変更の後 |
| --- | ---: | ---: |
| 流れ A〜D の後の linear memory(4 本とも同じ) | 1,772,224,512 B | 2,007,564,288 B |
| データとヒープの上界(memory − GLOBAL_BASE) | 782,565,376 B(746.3 MiB) | 799,604,736 B(762.5 MiB) |
| 2 GiB(2,147,483,648 B)までの余り | 375,259,136 B(357.9 MiB) | 139,919,360 B(133.4 MiB) |

注: `engineMemoryBytes` は wasm の memory の大きさで、伸ばす刻みの分だけ大きい。実使用量ではない(実使用量は測っていない。2.6 の注)。変更の後の増え(+17,039,360 B。約 2.2%)は、刻みの違いを含むと見込む **[推定]**。

## 3. 起動の時間と流れ(runner の値)

| 項目 | 変更の前 | 変更の後 | 差 |
| --- | ---: | ---: | ---: |
| 起動確認 elapsedMs(boot-check) | 16,392 ms(cold 17,558) | 15,475 ms(cold 16,451) | −5.6% |
| 流れ A の elapsedMs(welcome-flow) | 16,429 | 16,188 | −1.5% |
| 流れ B の elapsedMs | 16,046 | 15,881 | −1.0% |
| 流れ C の elapsedMs | 16,011 | 16,330 | +2.0% |
| 流れ D の elapsedMs | 15,835 | 15,824 | −0.1% |
| 流れ A〜D の preBootBytes(4 本とも同じ) | 348,360,329 B | 348,360,329 B | 0% |

変更の前の流れは `welcome-flow.mjs` の 1 回目。変更の前の別の 1 回(写し)は A 15,839・B 16,144・C 16,209・D 15,867 ms。elapsedMs の幅は ±2% 程度で、+3% の基準は超えていない。preBootBytes は変わらない(起動の前の資産の大きさは、イメージ領域のアドレスに依らない)。

## 4. アドレスの式と行数の見積り

- 章 2 のアドレスの式(fle_loadimage.h・fle_cursor.c):
  - 実行中の module のハンドル: `0x7FDA0000 + 0x1000 * k + 4 * q`。k = 0(lift した DLL)〜512(RM_MAX の index + 1)、q = 1..6(序数の cursor)または 0x100..0x1FF(名前の cursor)。
  - 領域: `FLE_LI_REGION_SIZE` = 0x210000(`0x7FDA0000` 〜 `0x7FFB0000`)。最大のハンドルは `0x7FDA0000 + 0x200000 + 0x7FC = 0x7FFA07FC`。領域に収まる。
  - stride 0x1000 は変えない(q の最大 0x1FF の 4 倍 = 0x7FC が 1 つの module に収まる。stride を小さくすると、名前の cursor のアドレスと重なる)。
- 他の領域との重なり: 既存のアドレスは、fle_gdc.h(0x7FA90000)・fle_gdi.h(0x7FBA0000)・fle_cursor.h(0x7FCA0000 〜 0x7FDA0000)のまま。
- **モニターの領域を移した**(`fle_monitor.h`): 0x7FEA0000(1 MiB)にあると、DLL の cursor の領域(0x210000)と重なる。HMONITOR は `base + 4`。新しい base は 0x7FFB0000、領域は 64 KiB(1 つのアドレスしか使わない)。`fle_monitor.c` の静的検査と `tests/monitor.rs` の期待値を、この値に直した。`fle_win.c` の静的検査(ウィンドウの領域が monitor より下)は、そのまま成り立つ。HMONITOR の値は 0x7FEA0004 から 0x7FFB0004 に変わる(アドレスの値だけで、利用者に見える動作ではない)。
- 配列の見積り(行数に比例する静的な配列。sizeof は計算していない。構造の大きさの見積り **[推定]**):
  - `vq_images[VQ_MAX_IMAGES]`: vq_image は base・size・nruns と `vq_run runs[25]`(1 件 24 B)で約 632 B。320 件増えて約 0.20 MB。
  - `mods[RM_MAX]`(rm_t): 1 件 数十 B(数 B の名前と先頭の値を含む)。320 件で 0.02 MB 程度。
  - `imgs[IMG_MAX]`(img_t: 3 × 8 B + 4 B、パディング込み 32 B): 320 件で 0.01 MB。
  - `rpath[MAIN_REAL_MAX]` と `rm_file_of`(8 B + 4 B): 320 件で 0.004 MB。
  - `ih_mods[IH_MAX_MODS]` と `ih_pages`: 変えない(IH_MAX_MODS は既に 512)。
  - 合計 **約 0.23〜0.3 MB** の静的な領域(data の中)。linear memory の増えの中に入る。
  - 行数に比例する表の生成(modules.tsv・plugins.tsv・hyb-args.tsv・seeds)は、今の行数 173 のまま。変えない。
- 行数の上限と、この変更の後の余り: 512 − 173 = 339 行。外部のプラグイン(Fresh Air 1 本・GClip 1 本・Kilohearts 系の共有コア 1 件、ラッパー 47 本(所見の 5 節の見積り))の追加で、行数は 51 本ほど増えると見込む **[推定]**。

## 5. 確認できた物と、確認できなかった物

確認できた(runner の値):
- `fe-build engine`(変更の前: 2852.4 s。変更の後: 2045.5 s。どちらも `lift/out-app` を `rm -rf` の後の、冷えた状態からの build)。
- `fe-build bundle`(変更の前 31 分、変更の後 31 分)。
- 起動確認: state engine-idle・standIn false・error null・elapsedMs 15,475(≤ 20,000)。
- 流れ A〜D: 4 行、error null・state engine-idle・standIn false・trapped false・hostErrors 0・opened true・welcomeClosed true(B と D も)。preBootBytes 348,360,329 ≤ 370,000,000(`startup-cap-bytes`)。
- `plugin-run`(Fruity Balance・Fruity Filter): 2 行。instantiated・processed true、error・engineStop null。
- `cargo test -p fe-build`(skip の 2 件を除く): 34 passed。`the_second_wave_is_160_dlls_and_fits_the_image_area`・`the_second_wave_with_its_data_fits_the_limits`(手で実行): 2 passed。`start_up_the_measured_data_and_heap_end_below_2_gib`(上界を 799,604,736 に直した): passed。`the_global_base_is_the_one_of_the_link`(INITIAL_MEMORY の検査を足した): passed。`the_row_limits_are_512_and_the_unwinder_holds_one_image_more`(足した): passed。
- `smoke/file-open-demo`(`tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2`): 2 行、error null、各シナリオ ok true、engineStops 0(DPR 1・2 とも)。
- `npm test --prefix app`: exit 0(app/ は変えていない)。
- `cargo test -p fe-lift`(期待値を新しいアドレスに直した 4 ファイル): `monitor` 25 passed、`wall_dec1` 3 passed(RM_MAX 512 の検査)、`plugin_table_capacity` 7 passed、`window` 38 passed、`loadimage` 33 passed(領域 0x210000)。`gdi` 102 passed。`realmod` は **実行できない**: この機械に `x86_64-w64-mingw32-gcc` が無く、`tests/realmod.rs:48` で「cannot run」と止まる(テストの本体に入る前。変更とは無関係の環境の欠け)。
- `bash guard/scan.sh`: 0 finding(s) in 14 file(s)。
- `pm-work/findings/image-area-b1.md`(この所見): 存在する。

確認できなかった(理由つき):
- `tools/plugin-run` の変更の前の値: 変更の前の plugin-run は測っていない(変更の後で 2 行とも通った)。
- `fe-lift` の `tests/realmod.rs` のテスト(上の「実行できない」)。判定ステップの環境で確認する。
- 配列の sizeof の正確な値(章 4 の見積り)。
- 外部のプラグインの実際のイメージ(Fresh Air・Kilohearts の共有コア)は、この変更では入れていない。入るかは、イメージのアドレスと配置の別の作業(#1559 の設計)。

既存の失敗(この作業とは別):
- `tests::plans_match_recorded_texts`(fe-build)は、HEAD の時点で失敗していた。原因は `67cdd9ba`(#1572)が `ci/artifacts.lock` に 3 行(Fresh Air・GClip・Kilohearts)を足したのに、記録の `lift/crates/fe-build/tests/plan/external.txt` が 5 段階のままだったこと。記録を実際の出力(8 段階)に直した(差分は 3 行の `aws s3 cp` と段の数)。
- 上の 3 行の `aws s3 cp` の引数は、空白を含むファイル名をそのまま書いている(`Fresh Air.Win.zip` など)。記録の表示の問題で、この作業では直していない。
