# Vital の分類関数の非有限入力の計数（Issue #3320、#3273 の null の起点）

計測: `lift/runtime/ss_env.c` の分類関数 `ss_imp__finite`・`ss_imp__dclass`・`ss_imp__fdclass` に、Vital.vst3 の内側からの呼び出しを数える診断を入れた。計数の境界は `lift/runtime/ss_realmod.c` の既存の `vital_idx`・`vital_contains` を使う（新しい境界判定は作っていない）。値と戻り値は変えていない。

## 結論

判定: **(c)**。この実行の範囲で、分類関数の入力に非有限値は 0 件だった。

- `_dclass` は Vital.vst3 の内側から呼ばれている（総計行で保存 A の時点 2032 件、保存 B の時点 3048 件）。戻り値は 0x100（PN、有限値）。
- `_finite`・`_fdclass` は、この実行では Vital.vst3 の内側から呼ばれていない（総計行に載らない）。
- 非有限 0 件の根拠: 総計行の `non-finite 0`。加えて、非有限の入力の初回は総計行の上限と別に必ず 1 行出る。この実行の `vital.vst3 math classify` の行は 1 行だけで、上限 `VCL_PRINT_MAX`（6 行）に達していない。非有限の行は 1 行も出ていない。
- したがって null は分類関数の入力では決まっていない。次の一手は (c) の経路の特定（「残り」を参照）。

注意: idle 報告の総計行は 3 回で上限に達した。保存 B の 3048 件より後の呼び出し総数は、この実行の出力には出ていない。実行は停止しなかったので、停止時の総計行も出ていない。

## 変更の範囲

- `lift/runtime/ss_env.c`: `crt_classify` が入力のビット列・戻り値・非有限の有無を `ss_realmod_vital_classify` に渡す（`SS_REALMOD_PRESENT()` の下だけ。呼び出し元は `ss_ld(R[4], 8)`）。3 関数がこれを呼ぶ。`stop_line` は `vital_at_stop` を 1 にして総計行を出す。`vital_counts_print();` の 2 箇所は、`lift/crates/ss-build/tests/c_runtime_fixes.rs` が数えるため残した。
- `lift/runtime/ss_realmod.c`: `ss_realmod_vital_classify`（関数ごとの呼び出し総数・非有限の入力の数・有限の入力の数・最後の入力ビット・戻り値・呼び出し元）。出力は `fle: warn: vital.vst3 math classify ...` の接頭辞の行。上限: 最初の呼び出しと最初の非有限の呼び出しの行は計 `VCL_PRINT_MAX`（6 行）。総計行は idle 報告だけ `VCL_TOTALS_MAX`（3 回）で打ち切る。停止前の総計行は件数が変わったときに出し、上限に数えない。
- `lift/runtime/ss_realmod.h`: `ss_realmod_vital_classify` の宣言と、`ss_realmod_vital_totals(int at_stop)`。
- 変えていないもの: `tools/plugin-run/vital-state-null.mjs`、`app/`、`lift/crates/`。環境変数・`#ifdef`・URL パラメータ・ビルド変数は足していない（L-002）。`cargo build --release` はしていない（`lift/target/release/ss-build` を使用）。

## 前回のレビュー指摘への対応

- 指摘（総計行の上限の共有）: idle 報告と停止報告が総計行の上限 4 回を共有していたため、件数が変わった idle 報告が 4 回続くと、停止時の最終総計行が出なくなっていた。
  - 修正: 上限の共有をやめた。idle 報告の総計行は 3 回まで。停止前の総計行は件数が変わったときだけ出し、上限に数えない。上限を 4 から 3 にしたのは、`vital-state-null.mjs` が先頭 10 行（`LINE_HEAD`）に math 行を優先して出すため。最初の呼び出し行（最大 6）・idle 総計行（3）・停止時の総計行（1）が 10 行に収まる。
  - 確認: 下の陽性対照（一時の probe）で、idle の 4 回目以降が抑止されること、抑止された後の停止時の総計行が出ることを確かめた。
- 指摘（陽性対照の経路）: 直接呼び出しは `ss_realmod_vital_classify` で、`ss_imp__finite` から `crt_classify` までの経路を通していなかった。
  - 修正: 下の probe は `ss_imp__finite`・`ss_imp__dclass` を呼び、`crt_classify` の経路を通した。
- 指摘（出力の省略）: 受け入れコマンドの出力を省いていた。
  - 修正: 下の「出力」に `vital-state-null.mjs` の標準出力を全文貼った。ビルド部分は、終了コードと省いた行数を明記した。

## 陽性対照（実経路、一時の probe）

probe（`.tmp-vcl/probe.c`、確認後に削除）: `lift/runtime/ss_env.c` を取り込み、`lift/runtime/ss_realmod.c` とリンクした。Vital の行が無い状態なので、全ての呼び出しが数えられる（`all calls, no vital.vst3 row`）。probe は次の順に行った。

1. `ss_imp__finite` に 1.0・+inf・NaN、`ss_imp__dclass` に 2.0 を与える（戻り値は呼び出し側の R[0] で確かめた）。
2. `ss_imp__dclass` に 3.0 から 7.0 を与え、その都度 `ss_realmod_vital_totals(0)`（idle 報告の代わり）を呼ぶ。
3. fork した子で `ss_imp__dclass(99.0)` の後に `ss_stop("probe", ...)` を呼ぶ。

出力（stdout は行バッファでないため、stdout の行と stderr の行の順序は実行の表示のとおり入れ替わっている）:

```text
fle: warn: vital.vst3 math classify _finite: call 1 (finite input), input bits 0x3ff0000000000000, result 0x1, caller 0x30002148
fle: warn: vital.vst3 math classify _finite: call 2 (non-finite input), input bits 0x7ff0000000000000, result 0, caller 0x30002148
fle: warn: vital.vst3 math classify _dclass: call 1 (finite input), input bits 0x4000000000000000, result 0x100, caller 0x30002148
_finite(1) -> 1
_finite(inf) -> 0
_finite(nan) -> 0
_dclass(2) -> 256
fle: warn: vital.vst3 math classify totals (all calls, no vital.vst3 row): _finite calls 3 (non-finite 2, finite 1; last input bits 0x7ff8000000000000, result 0, caller 0x30002148), _dclass calls 2 (non-finite 0, finite 2; last input bits 0x4008000000000000, result 0x100, caller 0x30002148)
fle: warn: vital.vst3 math classify totals (all calls, no vital.vst3 row): _finite calls 3 (non-finite 2, finite 1; last input bits 0x7ff8000000000000, result 0, caller 0x30002148), _dclass calls 3 (non-finite 0, finite 3; last input bits 0x4010000000000000, result 0x100, caller 0x30002148)
fle: warn: vital.vst3 math classify totals (all calls, no vital.vst3 row): _finite calls 3 (non-finite 2, finite 1; last input bits 0x7ff8000000000000, result 0, caller 0x30002148), _dclass calls 4 (non-finite 0, finite 4; last input bits 0x4014000000000000, result 0x100, caller 0x30002148)
_dclass(3) -> 256
_dclass(4) -> 256
_dclass(5) -> 256
_dclass(6) -> 256
_dclass(7) -> 256
-- idle reports done; now a stop after a changed count
fle: warn: vital.vst3 math classify totals (all calls, no vital.vst3 row): _finite calls 3 (non-finite 2, finite 1; last input bits 0x7ff8000000000000, result 0, caller 0x30002148), _dclass calls 7 (non-finite 0, finite 7; last input bits 0x4058c00000000000, result 0x100, caller 0x30002148)
fle: probe: stop after the idle cap
child exit status 134
```

読み方:

- `ss_imp__finite(+inf)`・`ss_imp__finite(NaN)` は 0 を返し、非有限として計数された（`_finite calls 3 (non-finite 2, finite 1)`）。`crt_classify` の経路は正しく通っている。
- idle 報告の総計行は 3 回（`_dclass` の 2・3・4 件）で止まり、5 件目と 6 件目の報告は出ていない（上限）。
- 停止（子の `ss_stop`）では、上限を超えた後でも総計行が出ている（`_dclass calls 7`）。その後に停止行 `fle: probe: stop after the idle cap` が出て、子は abort（終了状態 134）。
- `_fdclass` は probe で呼んでいない（float 入力の同型の関数で、経路は `_dclass` と同じ `crt_classify`）。

## 出力（受け入れコマンドの出力）

受け入れコマンド: `npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-state-null.mjs`（フォアグラウンド、この 1 回の実行。全出力は 3,792 行）。

- `npm --prefix app run build`・`ss-build engine`・`ss-build bundle` は `&&` でつながっており、後段の `node` が実行されたので、三つとも終了コード 0。その出力の先頭 3,739 行は貼らない（うち 678 行は `lazy`・`upload` の一覧、263 行は `cache hit` の行）。CI のログの参照はない（この実行は作業者のシェルで行った）。
- `vital-state-null.mjs` の標準出力は全文を、改変せずに貼る（3,740 行目から末尾の 53 行）。終了コードは 0（`report.ok` は両保存を読み戻せたときに真で、この実行では両方読めた）。

```text
vital-save-null-origin (Issue #3273): both saves read back and analysed
phase start: "state engine-idle after 14204 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 283 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 8981 ms"]
phase insert: {"notes":["project lift/out-app/host-extra/resources/Data/Templates/Minimal/Basic with limiter/Basic with limiter.flp with its first channel rack generator replaced by Vital (preset lift/out-app/bundle/br/ss-Oz/seed.27ac5c132cca.sspack#seed/lift/out-plugindb/fst/Generators/Vital.fst); isolated pattern #1 (4 notes -> channel 4)","Ctrl+O","vital.flp uploaded into the file manager, chosen and Open pressed","the Problems box closed 1 time(s) during project load","project loaded (\"vital.flp - FL Studio 2026\", 10941 ms)"],"wasmReads":["generators.vital.vital.2fb40000.wasm requested=true"],"load":"ready","title":"vital.flp - FL Studio 2026","waitedMs":10941}
phase play: {"before":{"quantaWhilePlaying":17511,"nonSilentQuanta":0,"ctxState":"running","status":"running"},"after":{"quantaWhilePlaying":19137,"nonSilentQuanta":83,"ctxState":"running","status":"running"},"quantaWhilePlaying":1626,"nonSilentQuanta":83,"state":"engine-idle"}
phase end: {"state":"engine-idle"}
--- save A (vital-save-a-91070.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-a-91070.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":17497,"nonSilentQuanta":0,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 99; log lines 4586, with NaN/exception/warning 81
  fault: [err] fle: warn: vital.vst3 math classify _dclass: call 1 (finite input), input bits 0x4000000000000000, result 0x100, caller 0x2fec717e
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 1016 (non-finite 0, finite 1016; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 2032 (non-finite 0, finite 2032; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Registrations\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\" (caller 0x5af704)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Devices\MIDI output\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x291869f4)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Shared\Plugins\Fruity wrapper\Shell plugins\" (caller 0x200e54fc)
  fault: [err] fle: warn: vital.vst3 call 1 "generators.vital.vital.dll" at 0x30002148
  fault: [err] fle: warn: vital.vst3 call 2 "a callback into a plugin" at 0x2fdfe810
event 213 (index 235) Vital state: top-level keys ["author","comments","macro1","macro2","macro3","macro4","preset_name","preset_style","settings","synth_version","tuning"]
  settings 909: finite 0, null 903, other 6 {"array":5,"object":1}
  null keys (first 10 of 903): ["beats_per_minute","bypass","chorus_cutoff","chorus_delay_1","chorus_delay_2","chorus_dry_wet","chorus_feedback","chorus_frequency","chorus_mod_depth","chorus_on"]
--- save B (vital-save-b-104955.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-b-104955.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":21952,"nonSilentQuanta":108,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 133; log lines 4700, with NaN/exception/warning 113
  fault: [err] fle: warn: vital.vst3 math classify _dclass: call 1 (finite input), input bits 0x4000000000000000, result 0x100, caller 0x2fec717e
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 1016 (non-finite 0, finite 1016; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 2032 (non-finite 0, finite 2032; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 3048 (non-finite 0, finite 3048; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Registrations\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\" (caller 0x5af704)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Devices\MIDI output\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x291869f4)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Shared\Plugins\Fruity wrapper\Shell plugins\" (caller 0x200e54fc)
  fault: [err] fle: warn: vital.vst3 call 1 "generators.vital.vital.dll" at 0x30002148
event 213 (index 235) Vital state: top-level keys ["author","comments","macro1","macro2","macro3","macro4","preset_name","preset_style","settings","synth_version","tuning"]
  settings 909: finite 0, null 903, other 6 {"array":5,"object":1}
  null keys (first 10 of 903): ["beats_per_minute","bypass","chorus_cutoff","chorus_delay_1","chorus_delay_2","chorus_dry_wet","chorus_feedback","chorus_frequency","chorus_mod_depth","chorus_on"]
difference A -> B: changed 0 (A not null -> B null 0; A null -> B not null 0); only in A 0; only in B 0; first changed []
verdict: (c) both saves have null
engine log at the end: lines 4700, about Vital 133, with NaN/exception/warning 113
  fault: [err] fle: warn: vital.vst3 math classify _dclass: call 1 (finite input), input bits 0x4000000000000000, result 0x100, caller 0x2fec717e
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 1016 (non-finite 0, finite 1016; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 2032 (non-finite 0, finite 2032; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: vital.vst3 math classify totals (calls from vital.vst3): _dclass calls 3048 (non-finite 0, finite 3048; last input bits 0x4028000000000000, result 0x100, caller 0x2fec717e)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Registrations\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\" (caller 0x5af704)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Devices\MIDI output\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x291869f4)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Shared\Plugins\Fruity wrapper\Shell plugins\" (caller 0x200e54fc)
  fault: [err] fle: warn: vital.vst3 call 1 "generators.vital.vital.dll" at 0x30002148
```

## 読み方（この実行で分かったこと）

- 保存 A・B とも、設定値 909 件のうち null が 903 件、有限値は 0 件。#3273 の観測と同じ。
- `_dclass` の入力は有限（最初が 2.0 の `0x4000000000000000`、最後が 12.0 の `0x4028000000000000`）。戻り値は 0x100（PN）。呼び出し元 0x2fec717e は Vital.vst3 の内側。
- 総計行の件数: 保存 A の時点で 2032 件（idle 報告 2 回目）、保存 B の時点で 3048 件（idle 報告 3 回目）。3 回で上限に達したので、3048 件より後の件数は出ていない。
- 非有限の入力の初回行、`vital.vst3 math` の関数ごとの非有限行（#3294）は、どれも出ていない。
- mjs の `verdict` は `(c) both saves have null`。この計数の結果と矛盾しない。

## 残り（特定できていない範囲）

- 総計行の範囲: idle 報告の総計行は 3 回で打ち切る。この実行は停止しなかったので、保存 B の後の呼び出し総数は見えていない。非有限の判定は、非有限の初回行が上限と別に出るため、保存 B の後も有効（この実行は上限 6 行のうち 1 行しか使っていない）。
- null を決める経路（次の一手）: 呼び出し元 0x2fec717e（Vital.vst3 のイメージの内側）が `_dclass` の戻り値 0x100 をどう使うか、その先で null（JSON の `null`）を書く条件は何か。Vital.vst3 の逆アセンブルで確かめる。
- SSE・x87 の算術結果の非有限値は、この計数の対象外（#3294 は C ランタイムの数学関数の境界だけ）。null の元が guest の算術にあるなら、次はその命令単位の計数。
- `_fdclass` は、この実行で Vital.vst3 から呼ばれていない（総計行に無い）。
- 撤去: 原因が確定したら、この計数（`ss_env.c` の `crt_classify`・`vital_at_stop`、`ss_realmod.c` の `ss_realmod_vital_classify`・`vcl_*`、`ss_realmod.h` の宣言）を修正側の Task で削除する。
