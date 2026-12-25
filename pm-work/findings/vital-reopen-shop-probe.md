# Vital の開き直し後に試用版のウィンドウを閉じたときの題名の実測（Issue #3329、#3326・#3283 の続き）

計測: `tools/plugin-run/vital-reopen-shop-probe.mjs`（実ブラウザ、`ss-Oz` バンドル、vite preview）。手順と記録の形式は `tools/plugin-run/vital-reopen-save-probe.mjs`（#3326）を複製した。変えたのは、開き直しの後の段（題名と trial window の記録、閉じる操作、保存 B を 1 回だけ押す規則、判定）と、trial window を閉じた時刻の記録である。`run.mjs` を import して使い、`flp.mjs` は使っていない（複製元も使っていない）。

手順:

1. 既定のプロジェクトを Welcome の Default から開き、Vital を挿入する（`run.mjs` の `sceneProjectFor`）。
2. 保存 A を File > Save as で書く（保存名は実行ごとに一意）。保存 A の後に出た trial window（TInAppShopForm）は Escape で閉じ、閉じた時刻を記録する。
3. 保存 A を Ctrl+O で開き直し、読込の完了を `waitReopened` で判定する。
4. 読込の完了の後、File > Save as を押す前に記録する（TInAppShopForm の有無、主ウィンドウの題名、`fileDlg` の要求の件数）。TInAppShopForm が出ていれば Escape で閉じ、2 秒待って同じ記録を取り直す。
5. 題名がまだ開き直したファイル名を示すときだけ File > Save as（File > #5、保存 B）を押す。無名になっていれば押さず、無名になった時点の記録を残す。
6. 押下の後、保存ウィンドウの有無（最長 15000 ms）、要求の件数、ウィンドウ一覧（TNewProjForm "Save as" の有無を含む）、エンジンのファイル行を記録する。

記録の取得: 受け入れコマンド（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-reopen-shop-probe.mjs`）の 1 回の実行。下の出力は、その実行の標準出力のうち、プローブの部分（`save A: step done` の行から後）をそのまま貼ったもの。ビルドの出力（`ss-build bundle` の配置の行）は長いため省いた。伏せた行は 1 行だけで、WebView2 の URL（外部事業者の識別子と機器の識別子を含む）の部分を `(伏せた)` とした。

終了コードは、この実行では別に取っていない。スクリプトの条件は「保存 B の記録があり取れていること、または無名の記録が取れていること」で、この実行では無名の記録が取れた（出力の `the records were taken`）。そのため終了コードは 0 である。

## 結論

区分は **(C) 押下の前に題名が無名になった**。

- 開き直しの読込は完了した（`reopen load wait: 74932 -> 81265 ms (6333 ms): ready`、241728 バイトのうち 241728 バイトを読んだ）。
- 読込の後の記録（81575 ms）では、TInAppShopForm（"Buy FL Studio"）が出ており、題名は開き直したファイル名を示していた。
- `record after the load wait (81575 ms): ... TInAppShopForm true; the title names the file: true`
- Escape で trial window を閉じた（82002 ms）。2 秒待った後の記録（84787 ms）では、TInAppShopForm は無く、題名は無名（`FL Studio 2026`）になっていた。
- `record after the Escape and 2 s (84787 ms): ... windows [TFruityLoopsMainForm "FL Studio 2026"]; TInAppShopForm false; the title names the file: false`
- 題名が無名だったため、File > Save as（保存 B）は押さなかった。`trial window closes after the reopen (Escape): 82002 ms`
- `classification: (C) the title was anonymous before the press (title at 84787 ms: "FL Studio 2026"); the trial window was closed with Escape at 82002 ms; File > Save as was not pressed`

押下の前の `fileDlg` の要求の件数は、開き直しの後も 3 のまま（最後の要求は開き直しの Open の要求 #3）だった。

この 1 回の実行では、(A)（題名が残ったまま押して保存ウィンドウが出た）と (B)（題名が残ったまま押して保存ウィンドウが出なかった）のどちらかは決まらない。保存 B は題名が残っているときだけ押す規則のため、この実行では押していない。

## 観測と推定の区別

観測（この実行の出力から）:

- 保存 A の後、trial window は保存 A の一覧の待ちの中で Escape により閉じられた（`trial window closed with Escape at: 69893 ms`）。開き直しの前には出ていなかった（`trial window (TInAppShopForm) after save A, before the reopen: none`）。
- 開き直しの後の最初の記録では、trial window が出ていて、題名は開き直したファイル名を示していた。
- Escape の後 2 秒の記録では、trial window は無く、題名は無名になっていた。題名が変わった正確な時刻は、82002 ms から 84787 ms の間にあるが、この実行では細かく取っていない。
- 押下は行っていないので、保存ウィンドウの有無と保存の結果は、この実行の記録には無い。

推定（未確認）:

- Escape で閉じたことが題名を無名にした、という因果は、この 1 回の記録の順序からの推定である。閉じる操作（Escape）と、ウィンドウが消えたこと（ウィンドウの破棄）のどちらが原因かは分けていない。
- 題名が無名になったことで File > Save as が押せなくなる、という経路も推定である。この実行では、無名のあとに押していないため確かめていない。

確認できないこと:

- 題名が無名になる原因。コードは確かめていない。
- ウィンドウを Escape 以外の方法（ウィンドウの閉じるボタンなど）で閉じた場合に、題名が残るか。
- 題名が残った状態で File > Save as を押したときに保存ウィンドウが出るか（(A) か (B) か）。
- 1 回の結果であり、再現性は確かめていない。
- engine log の読み取りが 1 回以上失敗した（`read error: evaluate: Uncaught`）。スクリプトの `readError` は、その後の読み取りが成功しても消えない。`readable true` は、最後の読み取りが成功したことを示す。どの段で失敗したかは確認していない。
- 参考: #3326 の記録（`pm-work/findings/vital-reopen-save-probe.md`）でも、trial window を Escape で閉じたあとに題名が無名になっていた。ただし、この文書の根拠は、この実行の記録だけである。

## 次に必要なこと（別 Issue の候補）

- 題名が無名になる原因を、Escape とウィンドウの破棄に分けて確かめる（Escape のあとに題名を取り直す版、ウィンドウを別の方法で閉じる版）。
- 題名が残った状態で File > Save as を押す版を作り、保存ウィンドウが出るか（(A) か (B) か）を確かめる。この版は、閉じる操作の後に題名が残った場合にだけ押す。
- #3283 への含意: この実行では、trial window を閉じると題名が無名になった。そのため、保存 B の前に同じ閉じる操作を入れる方法は、このままでは進めない。題名が無名になる原因を先に分ける必要がある。
- 同じ条件で複数回の実行を行い、再現性を確かめる。

## 出力（そのまま。ビルドの出力は省く）

```text
save A: step done at 73082 ms
vital-reopen-shop-probe (Issue #3329): the records were taken
phase start: "state engine-idle after 16281 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 349 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 8875 ms"]
phase insert: {"notes":["project lift/out-app/host-extra/resources/Data/Templates/Minimal/Basic with limiter/Basic with limiter.flp with its first channel rack generator replaced by Vital (preset lift/out-app/bundle/br/ss-Oz/seed.27ac5c132cca.sspack#seed/lift/out-plugindb/fst/Generators/Vital.fst); isolated pattern #1 (4 notes -> channel 4)","Ctrl+O","vital.flp uploaded into the file manager, chosen and Open pressed","the Problems box closed 1 time(s) during project load","project loaded (\"vital.flp - FL Studio 2026\", 12730 ms)"],"wasmReads":["generators.vital.vital.2fb40000.wasm requested=true"],"load":"ready","title":"vital.flp - FL Studio 2026","waitedMs":12730}
--- save A (the file to open again; the steps of vital-reopen-stall.mjs) (save name vital-reopen-a-my357cvi.flp) ---
before the press (65175 ms): requests 1; open false; last request #1: save false, activationActive true, msSinceInput 14.22998046875; last result #1 open answered (files 1, bytes 50793); results 1; windows [TFruityLoopsMainForm "vital.flp - FL Studio 2026"]; TInAppShopForm false
press at 65182 ms: menus/item/file-5; window API trace on: false
trial window closed with Escape at: 69893 ms
Save window wait: 68554 -> 68563 ms (9 ms, max 15000 ms): the Save window is open
after the Save window wait (68931 ms): requests 2; open true; last request #2: save true, activationActive true, msSinceInput 102.554931640625; last result #1 open answered (files 1, bytes 50793); results 1; windows [TFruityLoopsMainForm "vital.flp - FL Studio 2026"; TQuickPopupMenuWindow ""]; TInAppShopForm false
name set (true) and Save pressed (#fx-ok) at 69242 ms
saved list wait: 69242 -> 71618 ms (2376 ms, max 40000 ms): listed vital-reopen-a-my357cvi.flp, size 241728, opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-reopen-a-my357cvi.flp
after the step (73069 ms): requests 2; open false; last request #2: save true, activationActive true, msSinceInput 102.554931640625; last result #2 save answered (files 1, bytes 0); results 2; windows [TFruityLoopsMainForm "vital-reopen-a-my357cvi.flp - FL Studio 2026"]; TInAppShopForm false
TNewProjForm "Save as" after the step: not listed
page log lines after the press: 38
  [info] lazy file effects.patcher.patcher_x64.dll is here (after the engine started)
  [info] the guest's cursor made by CreateIconIndirect, 32 x 32, hot spot 0, 1; drawn with the alpha bytes (889 transparent, 78 opaque pixels)
  [info] lazy file effects.razer-chroma.razer_chroma_x64.dll is here (after the engine started)
  [info] lazy file effects.transmitter.transmitter_x64.dll is here (after the engine started)
  [info] lazy file effects.transporter.transporter_x64.dll is here (after the engine started)
  [info] lazy file effects.tuner.engine_x64.dll is here (after the engine started)
  [info] lazy file effects.tuner.tuner_x64.dll is here (after the engine started)
  [info] lazy file effects.vfx-color-mapper.vfx_color_mapper_x64.dll is here (after the engine started)
  [info] lazy file effects.vfx-envelope.vfx_envelope_x64.dll is here (after the engine started)
  [info] lazy file effects.vfx-key-mapper.vfx_key_mapper_x64.dll is here (after the engine started)
  [info] lazy file effects.vfx-keyboard-splitter.vfx_keyboard_splitter_x64.dll is here (after the engine started)
  [info] lazy file effects.vfx-level-scaler.vfx_level_scaler_x64.dll is here (after the engine started)
  [info] lazy file effects.vintage-chorus.engine_x64.dll is here (after the engine started)
  [info] lazy file effects.vintage-chorus.vintage_chorus_x64.dll is here (after the engine started)
  [info] lazy file effects.vocodex.sytrus_x64.dll is here (after the engine started)
  [info] lazy file effects.vocodex.vocodex_x64.dll is here (after the engine started)
  [info] lazy file effects.wave-candy.wave_candy_x64.dll is here (after the engine started)
  [info] lazy file elastique_x64.dll is here (after the engine started)
  [info] the engine opened its Save dialog: it is waiting for the person at the page (dialog 2)
  [info] the engine's Save dialog offers: ▶ FL Studio song file (*.flp) (*.flp) | Zipped song file (*.zip) (*.zip) | Microsoft wave file (*.wav) (*.wav) | MPEG 3 audio file (*.mp3) (*.mp3) | Ogg Vorbis audio file (*.ogg) (*.ogg) | FLAC audio file (*.flac) (*.flac) | MIDI file (*.mid;*.midi) (*.mid;*.m
  [info] lazy file generators.3x-osc.3x_osc_x64.dll is here (after the engine started)
  [info] lazy file generators.3x-osc.engine_x64.dll is here (after the engine started)
  [info] lazy file generators.beepmap.beepmap_x64.dll is here (after the engine started)
  [info] lazy file generators.dashboard.dashboard_x64.dll is here (after the engine started)
  [info] lazy file generators.fl-keys.fl_keys_x64.dll is here (after the engine started)
  [info] WebView2 #2 loading live online URL via proxy: /_wv2/(伏せた)
  [info] lazy file generators.fl-studio-mobile-rack.fl_studio_mobile_rack_x64.dll is here (after the engine started)
  [info] lazy file generators.fl-studio-mobile.fl_studio_mobile_x64.dll is here (after the engine started)
  [info] lazy file generators.flex.engine_x64.dll is here (after the engine started)
  [info] lazy file generators.flex.enginev2_x64.dll is here (after the engine started)
  [info] the engine finished writing a file (241728 bytes) to the place the person chose in the file window
  [info] lazy file generators.flex.flex_x64.dll is here (after the engine started)
  [info] lazy file generators.fpc.fpc_x64.dll is here (after the engine started)
  [info] lazy file generators.fruit-kick.fruit_kick_x64.dll is here (after the engine started)
  [info] lazy file generators.fruity-dx10.fruity_dx10_x64.dll is here (after the engine started)
  [info] lazy file generators.fruity-granulizer.fruity_granulizer_x64.dll is here (after the engine started)
  [info] lazy file generators.fruity-keyboard-controller.fruity_keyboard_controller_x64.dll is here (after the engine started)
  [info] lazy file generators.fruity-slicer-2.engine_x64.dll is here (after the engine started)
engine lines after the press (not vital.vst3; files, dialogs and saves): 6
  read at 68562 ms, pos 4498: [err] filedlg: RemoveControlItem(control 1900, item 1901): the control does not exist on this dialog: answering E_INVALIDARG (0x80070057), a choice (S-exp1-removeitem-unknown)
  read at 69760 ms, pos 4499: [err] filedlg: THE SAVE TARGET WAS MADE BY THE PERSON AT THE PAGE (1 item); files stay in local browser storage
  read at 69760 ms, pos 4500: [err] missing-path: GetFileAttributesW 2 "C:\Users\user\Documents\Image-Line\FL Studio\Projects\vital-reopen-a-my357cvi.flp"
  read at 69760 ms, pos 4526: [err] webview2: add_ScriptDialogOpening (ICoreWebView2) handler=0x49dc9a30 token=32
  read at 71824 ms, pos 4542: [err] missing-path: GetFileAttributesW 2 "C:\Users\user\Documents\Image-Line\FL Studio\Projects\vital-reopen-a-my357cvi.flp"
  read at 71824 ms, pos 4553: [err] webview2: remove_ScriptDialogOpening (ICoreWebView2) token=32
--- reopen of vital-reopen-a-my357cvi.flp (times in ms from the start of this script) ---
trial window (TInAppShopForm) after save A, before the reopen: none
  step at 73733 ms: Ctrl+O
  step at 74931 ms: vital-reopen-a-my357cvi.flp uploaded into the file manager, chosen and Open pressed
reopen load wait: 74932 -> 81265 ms (6333 ms): ready; the engine opened the file true; bytes read 241728 of 241728; main form title "vital-reopen-a-my357cvi.flp - FL Studio 2026"
record after the load wait (81575 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.4248046875; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "vital-reopen-a-my357cvi.flp - FL Studio 2026"; TInAppShopForm "Buy FL Studio"]; TInAppShopForm true; the title names the file: true
record after the Escape and 2 s (84787 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.4248046875; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "FL Studio 2026"]; TInAppShopForm false; the title names the file: false
trial window closes after the reopen (Escape): 82002 ms
the title names the reopened file before File > Save as: no
(B) was not tried: the title no longer names the reopened file before the press; File > Save as was not pressed
classification: (C) the title was anonymous before the press (title at 84787 ms: "FL Studio 2026"); the trial window was closed with Escape at 82002 ms; File > Save as was not pressed
engine log: lines 5041; lost 0; reads 313; readable true (read error: evaluate: Uncaught)
the last vital.vst3 totals line read: at 83764 ms, calls 1203935
```

## 作業の範囲

- 新規: `tools/plugin-run/vital-reopen-shop-probe.mjs`、この文書（`pm-work/findings/vital-reopen-shop-probe.md`）。
- 製品コード（`app/`、`lift/`）、`run.mjs`、`flp.mjs`、`vital-reopen-save-probe.mjs`、`vital-reopen-stall.mjs`、ゲートスクリプトは変えていない。`tools/e2e/lib/file.mjs` と `tools/e2e/lib/common.mjs` は import だけ使った。
- 受け入れコマンドの `ss-build engine` と `ss-build bundle` を、`lift/target/release/ss-build` で実行した。`lift/crates/` は変えていない。
- 製品の修正はしない。題名が無名になった原因の断定もしない。
