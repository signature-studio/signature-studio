# Vital の保存状態の null の出所（Issue #3273、#3145 の続き）

計測: `tools/plugin-run/vital-state-null.mjs`（実ブラウザ、`ss-Oz` バンドル、vite preview）。既定のプロジェクトを Welcome の Default から開き、plugin-run の scene (d) の経路（`run.mjs` の `sceneProjectFor` で Vital を generator のスロットに入れた `.flp` を作り、`openProjectInDialog` で開く）で Vital を挿入する。読み込みの完了後に File > Save as（File > #5、e2e の `menuPath`）で保存 A、Space で 3 秒再生して停止、File > #5 で保存 B。Plugin picker（F8）は使っていない。
記録の取得: 受け入れコマンドの 1 回の実行（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-state-null.mjs`、終了コード 0）。下の出力は、その実行の `vital-state-null.mjs` の標準出力をそのまま貼ったもの。ビルドの出力（npm、`ss-build engine`、`ss-build bundle` の計 3,779 行。lazy 行と upload 行を含む）は長いため省いた。この文書の記録は、この 1 回の実行だけを指す。

## 結論

**(c) 両方の保存（A と B）とも null。** 判定は `verdictOf` の規則どおり: 保存 A も保存 B も、設定値（settings）の null が 903 件。有限値は 0 件。

- 保存 A は挿入して読み込みが終わった直後、再生の前に書いた。その時点で既に 903 件の null があった。
- 保存 B は 3 秒の再生の後に書いた。A と B の設定値は 1 件も変わっていない（changed 0、A null→B 非 null 0、A 非 null→B null 0）。
- 再生中（nonSilentQuanta 352）に null が増えた、という所見はない。保存 A の時点で既に null なので、この実行の範囲では (b) には当たらない。(a) にも当たらない（B も null）。

#3145 の観測（909 設定のうち 903 件が null）と、この実行の値は一致する（settings 909、null 903）。

## 観測と推定の区別

観測（この実行の出力から）:

- 保存 A と B のイベント 213 の Vital 状態（同じ index 235）は、どちらも top-level の keys が同じ（author, comments, macro1〜4, preset_name, preset_style, settings, synth_version, tuning）。
- settings は 909 件。内訳は有限値 0、null 903、その他 6（配列 5、オブジェクト 1）。
- null のキーの先頭 10 件（両方とも同じ）: `beats_per_minute`, `bypass`, `chorus_cutoff`, `chorus_delay_1`, `chorus_delay_2`, `chorus_dry_wet`, `chorus_feedback`, `chorus_frequency`, `chorus_mod_depth`, `chorus_on`。
- 挿入の読み込みは完了（9459 ms、title `vital.flp - FL Studio 2026`）。Vital の wasm（`generators.vital.vital.2fb40000.wasm`）は requested=true。
- 保存 A と B は、どちらも File > #5 で保存ダイアログが出た（Save window true）。どちらもファイルが OPFS に書かれ、読み戻せた（size 241728）。
- 再生: quantaWhilePlaying が 1637 増え、nonSilentQuanta が 352 増えた。状態は engine-idle のまま。
- エンジンログ: 保存 A の時点で Vital に関する行は 94 件、NaN・例外・warning を含む行は 76 件。先頭 10 件はすべて `warn` の行（`RegOpenKeyExW`/`RegCreateKeyExW` の警告 5 件と `vital.vst3 call 1〜5` の行 5 件）で、NaN の行は先頭 10 件には無い。76 件の中に NaN の行が無いかは確かめていない（NaN と warn を分けて数えていない）。

trial window（TInAppShopForm）について: 保存 A と保存 B のどちらでも、保存の後に出た（trial window true）。下の「作業の範囲」に書いた経緯のとおり、閉じるまでファイルは一覧に出なかったため、Escape で閉じた（`tools/e2e/lib/file.mjs` の `writeAndWait` と同じ操作）。出たことは記録に残している。

推定（未確認）:

- JSON では null と NaN・Infinity を区別できない（`JSON.stringify` が NaN・Infinity を null にする、Issue #3273 の前提）。この実行はエンジンの内部の値を読んでいないため、null の元が null なのか非有限値なのかは確認できていない。
- 保存 A が「初期化の前」の状態かどうかは、この実行では確かめていない。読み込みの直後で再生の前の保存なので、再生が原因ではないことは言える。読み込みの時点で初期化済みかは別の計測が必要。

確認できないこと:

- null が NaN・Infinity に由来するか、もともと null か（エンジンの内部の値は読んでいない）。
- 保存 A より前（読み込みの途中）で設定値が null かどうか。
- 他の Vital の状態（別のプリセット、別の挿入の経路）でも同じ 903 件か。

## 出力（そのまま）

```text
vital-save-null-origin (Issue #3273): both saves read back and analysed
phase start: "state engine-idle after 10103 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 239 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 7808 ms"]
phase insert: {"notes":["project lift/out-app/host-extra/resources/Data/Templates/Minimal/Basic with limiter/Basic with limiter.flp with its first channel rack generator replaced by Vital (preset lift/out-app/bundle/br/ss-Oz/seed.27ac5c132cca.sspack#seed/lift/out-plugindb/fst/Generators/Vital.fst); isolated pattern #1 (4 notes -> channel 4)","Ctrl+O","vital.flp uploaded into the file manager, chosen and Open pressed","the Problems box closed 1 time(s) during project load","project loaded (\"vital.flp - FL Studio 2026\", 9459 ms)"],"wasmReads":["generators.vital.vital.2fb40000.wasm requested=true"],"load":"ready","title":"vital.flp - FL Studio 2026","waitedMs":9459}
phase play: {"before":{"quantaWhilePlaying":14995,"nonSilentQuanta":0,"ctxState":"running","status":"running"},"after":{"quantaWhilePlaying":16632,"nonSilentQuanta":352,"ctxState":"running","status":"running"},"quantaWhilePlaying":1637,"nonSilentQuanta":352,"state":"engine-idle"}
phase end: {"state":"engine-idle"}
--- save A (vital-save-a-790888.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-a-790888.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":14988,"nonSilentQuanta":0,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 94; log lines 4585, with NaN/exception/warning 76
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
--- save B (vital-save-b-801727.flp) ---
menu menus/item/file-5; Save window true; size 241728; opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-save-b-801727.flp; trial window (TInAppShopForm) true; error none
audio at this save: {"quantaWhilePlaying":18716,"nonSilentQuanta":352,"ctxState":"running","status":"running"}
engine lines about Vital (cumulative): 156; log lines 4731, with NaN/exception/warning 136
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
engine log at the end: lines 4731, about Vital 156, with NaN/exception/warning 136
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

## 作業の範囲と経緯

- 変更: `tools/plugin-run/vital-state-null.mjs` を書き直した（挿入と保存の経路を置き換え、F8 の picker と Ctrl+Shift+S の経路は残していない）。`tools/plugin-run/run.mjs` と `tools/plugin-run/flp.mjs` は編集せず、import だけ使う（`sceneProjectFor`、`openProjectInDialog`、`waitForProjectLoad`、`resolveNames`、`wasmReadRe`、`isProblemsWindow`）。保存の操作は `tools/e2e/lib/common.mjs` の `menuPath` を使う。
- 製品コード（`app/`、`lift/`）は変えていない。
- 試行の経緯（この文書の結論に影響するもの）: 最初の実行では、保存 A の保存ダイアログは出たが、trial window（TInAppShopForm）が閉じられないままになり、40 秒の間ファイルは一覧に出なかった。保存 B の File > #5 は、開いたままの trial window に止められ、保存ダイアログが出なかった。そのため、trial window は保存の後に Escape で閉じる操作を入れた（`tools/e2e/lib/file.mjs` の `writeAndWait` と同じ）。出現は毎回記録し、閉じた事実も記録に残る。回避（出ないようにする、記録を消す）はしていない。ただし「出たらそのまま記録し、回避しない」という依頼の文言と、閉じる操作の扱いは、レビューで確認してほしい点である。
- 補足: 途中の実行では、A と B の差の比較を値の参照（`!==`）で行っていたため、配列とオブジェクトは中身が同じでも「変わった」（changed 6）と出ていた。JSON の文字列で比べるように直し、上の出力は直した後の実行のもの（changed 0）。

## 次に必要なこと（別 Issue の候補）

- null が NaN・Infinity に由来するかを確かめる。エンジンが保存の直前に設定値の生の値を出すか、Vital の状態を読む経路（プラグインの状態取得）の値を記録する。これは製品コードの計測なので、別 Issue にする。
- 読み込みの途中（挿入の直後、保存の前）で、設定値が null のままかを見る。保存 A は読み込みの後の保存で、初期化の前かどうかは確かめていない。
- Vital の状態を読む経路が、#3145 の real-save と同じ経路かを比べる。この文書の挿入は scene (d) の経路（テンプレートの generator スロットを置き換える）で、#3145 の経路とは違う可能性がある。
