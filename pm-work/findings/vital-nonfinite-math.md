# Vital の数学関数の非有限値の診断（Issue #3294、#3282 の前提）

計測: `lift/runtime` の数学関数ラッパーに、入力と出力の非有限値（NaN・Inf）を数える診断を入れた。計数の対象は Vital.vst3 の呼び出しの内側だけ（呼び出し元の戻りアドレスが Vital.vst3 のイメージ（メモリ上のモジュール本体）に入る呼び出し）。値の計算と戻り値は変えていない。

記録の取得: 受け入れコマンドの 1 回の実行（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-state-null.mjs`）。下の出力は、その実行の `vital-state-null.mjs` の標準出力をそのまま貼ったもの。ビルドの出力（`ss-build bundle` の lazy 行と upload 行の計 3,700 行超）は長いため省いた。

## 結論

判定: **(c) どちらも 0 件**（この診断の範囲で。ただし下の制約つき）。

- 関数名ごとの件数: 0。Vital.vst3 の内側で非有限値を持つ数学関数の呼び出しは、保存 A・保存 B・終了時点のどれでも、最初の発生の診断行（`fle: warn: vital.vst3 math <関数名>: ...`）が 1 行も出なかった。`vital-state-null.mjs` は診断行を優先して表示するため、出ていれば報告に現れる。
- 入力に非有限値が来ている（a）も、出力で非有限値を作っている（b）も、この実行では観測されなかった。
- 保存 A・B とも設定値 909 件のうち null が 903 件、有限値は 0 件。#3273 の観測と同じ。

### (c) の制約（この 0 件の読み方）

1. **対象は数学関数だけ。** 診断は `ss_crt_vital.c` の 61 関数（asin・sqrt・floor など）と、`ss_env.c` の 26 関数（sin・cos・exp・log・pow・atan2・fmod など）に限る。guest 自身の SSE 算術（`mulss`・`divss` など）や x87 の結果は対象外。したがって、null の元が guest の算術にある場合は（c）に当たる。
2. **陽性対照を取っていない。** 非有限値を入れた呼び出しが実際に計数されることは、この実行では確かめていない。境界（戻りアドレスが Vital.vst3 のイメージに入るか）が働かない場合も、0 件になる。0 件は「非有限値が無い」とも「境界が効いていない」とも区別できない。
3. **尾呼び出しを境界の外として数える。** Vital のコードが数学関数を `jmp` で尾呼び出しすると、戻りアドレスは Vital の呼び出し元（Vital の外）になり、計数されない。この尾呼び出しの有無は確かめていない。
4. **総計行を見ていない。** 報告は診断行の先頭 10 件（`LINE_HEAD`）だけを示し、総計行（`vital.vst3 totals` の `math non-finite (...)` の部分）は含まれない。件数は総計行で確認できるが、この記録では総計行を取っていない。

## 変更の範囲

- `lift/runtime/ss_crt_vital.c`: 4 つの数学関数ラッパー（`crt_vital_d1`・`crt_vital_d2`・`crt_vital_f1`・`crt_vital_f2`）に、関数名を渡す引数を足した。入力か出力が非有限のときだけ `ss_realmod_vital_nonfinite` を呼ぶ（有限のときは 3 回の `isfinite` だけ）。
- `lift/runtime/ss_env.c`: 数学関数の別経路 `crt_math_d1`・`crt_math_d2`・`crt_math_f1`・`crt_math_f2` に、同じ診断を入れた。**依頼の範囲（`ss_crt_vital.c` の 4 ラッパー）を超えている。** 理由: 作業前の調査で、Vital が使う sin・cos・exp・log・pow・atan2・fmod などは `ss_crt_vital.c` ではなく `ss_env.c` が答えていると分かった（`ss_imp_sin` 等が `crt_math_d1` を呼ぶ）。`ss_crt_vital.c` だけに入れると、合成器で多く使われる関数が診断から抜け、（c）の判定が誤りになる。
- `lift/runtime/ss_realmod.c`: 件数の表（関数名ごとに入力・出力の非有限値の呼び出し数、上限 128 関数、超えた分は `other`）と、最初の発生の行（関数ごとに 1 行、`fle: warn: vital.vst3 math ...`）を足した。件数は既存の `ss_realmod_vital_totals` の行に載せた（新しい出力口は作っていない）。境界は既存の `vital_idx`・`vital_contains` を使う。Vital.vst3 の行が表に無い場合は境界を検出できないため、全ての呼び出しを数え、総計行に `all calls, no vital.vst3 row` と書く。
- `lift/runtime/ss_realmod.h`: `ss_realmod_vital_nonfinite` の宣言（弱い参照）。
- `lift/runtime/ss_realmod.c` に `<math.h>` を足した（`isfinite` のため）。
- `tools/plugin-run/vital-state-null.mjs`: `logFacts` の表示だけを変えた。`vital.vst3 math` の診断行が先頭 10 件に入らない場合に限り、診断行を先頭に出す。ok の条件は変えていない。
- 製品の値（`app/`）と `lift/crates/` は変えていない。`cargo build --release` はしていない。環境変数・`#ifdef`・URL パラメータ・ビルド変数は足していない（L-002）。

診断が保存 A・B の値に影響しないこと（戻り値と計算結果は変えない）は、コードの構造（値を読んで書き戻すだけ、計数は副作用だけ）で確かめた。実行時の差は、この 1 回の実行では比較していない。

## 出力（そのまま）

```text
vital-save-null-origin (Issue #3273): both saves read back and analysed
phase start: "state engine-idle after 9597 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 198 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 7143 ms"]
phase insert: {"notes":["project lift/out-app/host-extra/resources/Data/Templates/Minimal/Basic with limiter/Basic with limiter.flp with its first channel rack generator replaced by Vital (preset lift/out-app/bundle/br/ss-Oz/seed.27ac5c132cca.sspack#seed/lift/out-plugindb/fst/Generators/Vital.fst); isolated pattern #1 (4 notes -> channel 4)","Ctrl+O","vital.flp uploaded into the file manager, chosen and Open pressed","the Problems box closed 1 time(s) during project load","project loaded (\"vital.flp - FL Studio 2026\", 8544 ms)"],"wasmReads":["generators.vital.vital.2fb40000.wasm requested=true"],"load":"ready","title":"vital.flp - FL Studio 2026","waitedMs":8544}
phase play: {"before":{"quantaWhilePlaying":14337,"nonSilentQuanta":0,"ctxState":"running","status":"running"},"after":{"quantaWhilePlaying":15971,"nonSilentQuanta":1038,"ctxState":"running","status":"running"},"quantaWhilePlaying":1634,"nonSilentQuanta":1038,"state":"engine-idle"}
phase end: {"state":"engine-idle"}
--- save A (vital-save-a-66166.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-a-66166.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":14331,"nonSilentQuanta":0,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 95; log lines 4575, with NaN/exception/warning 77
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
--- save B (vital-save-b-76814.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-b-76814.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":17755,"nonSilentQuanta":1038,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 152; log lines 4724, with NaN/exception/warning 132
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
engine log at the end: lines 4724, about Vital 152, with NaN/exception/warning 132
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

## 次に必要なこと

- 陽性対照を取る: 非有限値を返す数学関数の呼び出しを 1 つ入れて、`vital.vst3 math` の行と総計行の件数が出ることを確かめる（境界の正しさの確認）。
- 総計行を報告に含める（`vital.vst3 totals` の `math non-finite` の部分）。
- guest の SSE 算術の非有限値を見る経路は、この診断の外。（c) の原因として残る場合は、別の計測（SSE 命令の結果の検査）が要る。
- 尾呼び出しの有無を、Vital の DLL の逆アセンブルで確かめる。
- 原因が確定したら、この診断（`ss_crt_vital.c`・`ss_env.c` の計数、`ss_realmod.c` の非有限値の表と総計行の追記、`ss_realmod.h` の宣言、`vital-state-null.mjs` の表示）を修正側の Task で削除する。
