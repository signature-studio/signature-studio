# Vital の _finite・_dclass・_fdclass の入力の計数（Issue #3369、#3273 の続き）

計測: `lift/runtime/ss_env.c` の `ss_imp__finite`・`ss_imp__dclass`・`ss_imp__fdclass` に計数専用の呼び出しを足した。値は先に計算し、戻り値は変えていない。HEAD では #3294 の計数が `crt_math_*`（sin・exp・pow など）と `crt_vital_d1`（asin・sqrt など）にだけあり、この 3 関数には計数が無かった（#3320 の計数は HEAD に入っていない）。

記録の取得: 受け入れコマンド 1 回（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-state-null.mjs`）。下の出力は `vital-state-null.mjs` の標準出力をそのまま貼ったもの（`ss-build bundle` の lazy 行と upload 行の計 3,700 行超は省いた）。ok は真（両方の保存を読み戻して解析できた）。

## 変更の範囲

- `lift/runtime/ss_env.c`: 3 関数の戻り値を計算した後で `crt_class_count` を呼ぶ。`crt_class_count` は `SS_REALMOD_PRESENT()` のときだけ、戻りアドレス（`R[4] != 0 ? ss_ld(R[4], 8) : 0`）を添えて `ss_realmod_vital_classify` を呼ぶ。
- `lift/runtime/ss_realmod.c`: `ss_realmod_vital_classify`。関数ごとに (a) 全呼び出し、(b) 戻りアドレスが Vital.vst3 のイメージに入る呼び出し（既存の `vital_contains`）、(c) (b) のうち入力が NaN の件数と無限大の件数を数える。(c) が関数ごとに初めて 1 件以上になったとき、`fle: warn: vital.vst3 classify <関数名>: first non-finite input bits 0x<16進>` を 1 行出す（double は 16 桁、float は 8 桁、ビット列はそのまま）。総計行（`fle: warn: vital.vst3 totals:`）に `classify (...)` の項を足した。表は 4 関数まで。
- `lift/runtime/ss_realmod.h`: `ss_realmod_vital_classify` の宣言。
- `tools/plugin-run/vital-state-null.mjs`: 診断行の先頭表示を `classify` の行にも広げた。総計行は切り詰めず、保存 A・保存 B と終了時に出す。ok の条件は変えていない。
- 製品の値（`app/`）と `lift/crates/` は変えていない。`cargo build --release` はしていない。環境変数・`#ifdef`・URL パラメータ・ビルド変数は足していない（L-002）。

## 結果

総計行の `classify` の項（各時点で最後に出た総計行）。

| 関数 | 時点 | (a) 全呼び出し | (b) Vital.vst3 の内側 | (c) NaN | (c) 無限大 |
|---|---|---|---|---|---|
| `_dclass` | 保存 A | 2,032 | 2,032 | 0 | 0 |
| `_dclass` | 保存 B | 3,048 | 3,048 | 0 | 0 |
| `_dclass` | 終了時 | 3,048 | 3,048 | 0 | 0 |
| `_finite` | 保存 A・B・終了時 | 総計行に項が無い（この実行で一度も呼ばれていない） | - | - | - |
| `_fdclass` | 保存 A・B・終了時 | 総計行に項が無い（同上） | - | - | - |

- 数学関数の総計: 3 つの総計行とも `math non-finite (calls from vital.vst3): none`。Vital からの数学関数に、非有限の入力も結果も無かった。
- `fle: warn: vital.vst3 classify` の行は 1 行も出ていない。したがって「最初の NaN 入力のビット列」は無い。

## 陽性対照（必須）

- 保存 A の時点で (a) = 2,032、(b) = 2,032。どちらも 1 件以上なので、計数は働いた（`_dclass` で確認）。
- ただし (a) と (b) が等しく、Vital の外からの `_dclass` 呼び出しは 1 件も観測されなかった。境界（戻りアドレスが Vital.vst3 のイメージに入るか）が外の呼び出しを除くかは、この実行では示せていない。
- (b) が (a) と等しいので、境界が Vital の内側の呼び出しを取りこぼした可能性は無い。したがって (c) = 0 は、この実行で `_dclass` が受けた全ての計数済みの呼び出しについて成り立つ。
- (c) の陽性（非有限入力を計数し、行とビット列を出す）は取っていない。`classify` 行の書式は、この実行では一度も出ていないので確かめていない。

## 判定

「(b) が 1 件以上で (c) が 0 件」に当たる。ただし次の制約つき。

1. 計数したのは `_dclass` だけ。`_finite` と `_fdclass` はこの実行で一度も呼ばれていない。したがって、この 2 つについては何も言えない。
2. 総計行は、64 回ごとの idle 報告（`ss_warn_idle`）と stop の前にだけ出る（`lift/runtime/ss_env.c` の `stop_line`）。保存 A・B の数字は保存の瞬間の値ではなく、直前に出た最後の総計行の値。保存中の呼び出しが含まれない可能性がある。
3. 数学関数（sin・exp など）と guest の SSE・x87 演算は、#3294 と同じく対象の外、または計数の時点までの値。

よって「Vital が `_dclass` に渡した入力に非有限値は無かった（計数した範囲）」と言える。保存の値（903 件の null）を説明する非有限値は、この計数では見つからなかった。null の元は書き出し側の型の扱い（または書き出し前の状態）にあると見るのが次の仮説。ただし、保存の瞬間の値が有限だったとは、この計数では言い切れない。

## 次に必要なこと

- 書き出し関数を直接見る計測: 保存の直前と直後に総計行を強制的に出す（stop の前と同じ経路）か、Vital の JSON 書き出しで null になる分岐の入口を数える。
- `_finite` と `_fdclass` が Vital から呼ばれるかを確かめる（この実行では 0 件）。
- (c) の陽性対照: 非有限入力を 1 回入れて、`classify` 行と (c) の計数、ビット列の書式を確かめる。
- 境界の陰性対照: Vital の外からの呼び出しを 1 件以上含めて、(b) が (a) より小さくなることを確かめる。
- 原因が確定したら、この計数（`ss_env.c` の `crt_class_count`、`ss_realmod.c` の `ss_realmod_vital_classify` と総計行の項、`ss_realmod.h` の宣言、`vital-state-null.mjs` の classify 表示）を修正側の作業で削除する。

## 確認できないこと

- 保存の瞬間の値（総計行は直前の出力時点の値）。
- 非有限値が Vital の内部の設定値の変数にあるか。計数は関数の入力だけを見ている。
- guest の SSE・VEX 演算の非有限値（この計数の対象外）。
- 境界の陰性（Vital の外からの呼び出しを除くか）。
- `_finite`・`_fdclass` が Vital から呼ばれるか（この実行では 0 件）。
- (c) の行の書式（この実行では出ていない）。

## 出力（そのまま）

```text
vital-save-null-origin (Issue #3273): both saves read back and analysed
phase start: "state engine-idle after 16224 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 339 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 9470 ms"]
phase insert: {"notes":["project lift/out-app/host-extra/resources/Data/Templates/Minimal/Basic with limiter/Basic with limiter.flp with its first channel rack generator replaced by Vital (preset lift/out-app/bundle/br/ss-Oz/seed.27ac5c132cca.sspack#seed/lift/out-plugindb/fst/Generators/Vital.fst); isolated pattern #1 (4 notes -> channel 4)","Ctrl+O","vital.flp uploaded into the file manager, chosen and Open pressed","the Problems box closed 1 time(s) during project load","project loaded (\"vital.flp - FL Studio 2026\", 12922 ms)"],"wasmReads":["generators.vital.vital.2fb40000.wasm requested=true"],"load":"ready","title":"vital.flp - FL Studio 2026","waitedMs":12922}
phase play: {"before":{"quantaWhilePlaying":18465,"nonSilentQuanta":0,"ctxState":"running","status":"running"},"after":{"quantaWhilePlaying":20105,"nonSilentQuanta":181,"ctxState":"running","status":"running"},"quantaWhilePlaying":1640,"nonSilentQuanta":181,"state":"engine-idle"}
phase end: {"state":"engine-idle"}
--- save A (vital-save-a-936491.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-a-936491.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":18444,"nonSilentQuanta":0,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 95; log lines 4582, with NaN/exception/warning 77
  totals (last line before this save): [err] fle: warn: vital.vst3 totals: calls 1009947 (by what: "generators.vital.vital.dll" 6, "a callback into a plugin" 6561, "an indirect call into a plugin" 1003395), guard faults 0 (last what "-"), GetProcAddress 2, math non-finite (calls from vital.vst3): none, classify (all, inside vital.vst3, NaN and infinite inputs of the inside): _dclass all 2032 inside 2032 nan 0 inf 0
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Registrations\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\" (caller 0x5af704)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Devices\MIDI output\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x291869f4)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Shared\Plugins\Fruity wrapper\Shell plugins\" (caller 0x200e54fc)
  fault: [err] fle: warn: vital.vst3 call 1 "generators.vital.vital.dll" at 0x30002148
  fault: [err] fle: warn: vital.vst3 call 2 "a callback into a plugin" at 0x2fdfe810
  fault: [err] fle: warn: vital.vst3 call 3 "a callback into a plugin" at 0x2fdfe920
  fault: [err] fle: warn: vital.vst3 call 4 "a callback into a plugin" at 0x2fdfe8b0
  fault: [err] fle: warn: vital.vst3 call 5 "a callback into a plugin" at 0x2fdfe860
event 213 (index 235) Vital state: top-level keys ["author","comments","macro1","macro2","macro3","macro4","preset_name","preset_style","settings","synth_version","tuning"]
  settings 909: finite 0, null 903, other 6 {"array":5,"object":1}
  null keys (first 10 of 903): ["beats_per_minute","bypass","chorus_cutoff","chorus_delay_1","chorus_delay_2","chorus_dry_wet","chorus_feedback","chorus_frequency","chorus_mod_depth","chorus_on"]
--- save B (vital-save-b-948709.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-b-948709.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":22579,"nonSilentQuanta":189,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 128; log lines 4697, with NaN/exception/warning 108
  totals (last line before this save): [err] fle: warn: vital.vst3 totals: calls 1424789 (by what: "generators.vital.vital.dll" 10, "a callback into a plugin" 6561, "an indirect call into a plugin" 1418227), guard faults 0 (last what "-"), GetProcAddress 2, math non-finite (calls from vital.vst3): none, classify (all, inside vital.vst3, NaN and infinite inputs of the inside): _dclass all 3048 inside 3048 nan 0 inf 0
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Registrations\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\" (caller 0x5af704)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Devices\MIDI output\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x291869f4)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Shared\Plugins\Fruity wrapper\Shell plugins\" (caller 0x200e54fc)
  fault: [err] fle: warn: vital.vst3 call 1 "generators.vital.vital.dll" at 0x30002148
  fault: [err] fle: warn: vital.vst3 call 2 "a callback into a plugin" at 0x2fdfe810
  fault: [err] fle: warn: vital.vst3 call 3 "a callback into a plugin" at 0x2fdfe920
  fault: [err] fle: warn: vital.vst3 call 4 "a callback into a plugin" at 0x2fdfe8b0
  fault: [err] fle: warn: vital.vst3 call 5 "a callback into a plugin" at 0x2fdfe860
event 213 (index 235) Vital state: top-level keys ["author","comments","macro1","macro2","macro3","macro4","preset_name","preset_style","settings","synth_version","tuning"]
  settings 909: finite 0, null 903, other 6 {"array":5,"object":1}
  null keys (first 10 of 903): ["beats_per_minute","bypass","chorus_cutoff","chorus_delay_1","chorus_delay_2","chorus_dry_wet","chorus_feedback","chorus_frequency","chorus_mod_depth","chorus_on"]
difference A -> B: changed 0 (A not null -> B null 0; A null -> B not null 0); only in A 0; only in B 0; first changed []
verdict: (c) both saves have null
engine log at the end: lines 4697, about Vital 128, with NaN/exception/warning 108
totals (last line at the end): [err] fle: warn: vital.vst3 totals: calls 1424789 (by what: "generators.vital.vital.dll" 10, "a callback into a plugin" 6561, "an indirect call into a plugin" 1418227), guard faults 0 (last what "-"), GetProcAddress 2, math non-finite (calls from vital.vst3): none, classify (all, inside vital.vst3, NaN and infinite inputs of the inside): _dclass all 3048 inside 3048 nan 0 inf 0
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Registrations\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\" (caller 0x5af704)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Devices\MIDI output\" (caller 0x5b0d58)
  fault: [err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x291869f4)
  fault: [err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Shared\Plugins\Fruity wrapper\Shell plugins\" (caller 0x200e54fc)
  fault: [err] fle: warn: vital.vst3 call 1 "generators.vital.vital.dll" at 0x30002148
  fault: [err] fle: warn: vital.vst3 call 2 "a callback into a plugin" at 0x2fdfe810
  fault: [err] fle: warn: vital.vst3 call 3 "a callback into a plugin" at 0x2fdfe920
  fault: [err] fle: warn: vital.vst3 call 4 "a callback into a plugin" at 0x2fdfe8b0
  fault: [err] fle: warn: vital.vst3 call 5 "a callback into a plugin" at 0x2fdfe860
```
