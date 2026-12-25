# Vital の開き直し後の保存の段の実測（Issue #3326、#3283・#3301 の続き）

計測: `tools/plugin-run/vital-reopen-save-probe.mjs`（実ブラウザ、`ss-Oz` バンドル、vite preview）。手順と判定は `tools/plugin-run/vital-reopen-stall.mjs` を複製した。既定のプロジェクトを Welcome の Default から開き、Vital を挿入し、保存 A を File > Save as で書き、trial window（TInAppShopForm）を Escape で閉じ、保存 A を Ctrl+O で開き直して読込の完了を判定する（`waitReopened`）。読込が完了した後に、(a) File > Save as（File > #5）、(b) Ctrl+S の順に押す。保存名は実行ごとに一意にする（`vital-reopen-<a|save-as|ctrl-s>-<実行の識別子>.flp`）。

押下の前後に次を記録した。`window.__app.fileDlg` の要求の件数、最後の要求の `save`・`activationActive`・`msSinceInput`、最後の結果（`history`）、`open`、ゲストのウィンドウ一覧（クラスとタイトル）と TInAppShopForm の有無、`pageLog()` のうち押下の後に出た行、エンジンのログのうち押下の後に出た vital.vst3 以外の行（ファイル・ダイアログ・保存に関するもの）。時刻はスクリプト開始からの ms。保存ウィンドウの待ちは最長 15000 ms、一覧に出るまでの待ちは最長 40000 ms とし、各待ちの開始と終了を記録した。

記録の取得: 受け入れコマンド（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/vital-reopen-save-probe.mjs`）の 1 回の実行。下の出力は、その実行の標準出力をそのまま貼ったもの。ビルドの出力は長いため省いた。両方の記録が取れたため、スクリプトの規則により終了コードは 0 である（終了コードそのものは別に取っていない）。伏せた行は 1 行だけで、WebView2 の URL（外部事業者の識別子と機器の識別子を含む）の部分を `(伏せた)` とした。

## 結論

区分は **(i) 要求が page に届かない**。(a) と (b) の両方で、押下の後も `fileDlg` の要求の件数が 3 のまま増えなかった。

- (a) File > Save as: 押下の前の件数は 3。保存ウィンドウの待ち（76451 → 91723 ms、15272 ms）でウィンドウは開かず（`open false`）、一覧の待ち（91954 → 132630 ms、40676 ms）でも一覧に出なかった。根拠: `classification: (i) the file dialog requests did not rise (3 -> 3)`。
- (b) Ctrl+S: 押下の前の件数は 3。保存ウィンドウの待ち（134263 → 149330 ms、15067 ms）で page の保存ウィンドウは開かず、一覧の待ち（149574 → 189607 ms、40033 ms）でも一覧に出なかった。根拠: `classification: (i) the file dialog requests did not rise (3 -> 3)`。
- (b) の押下の後、ゲストのウィンドウ一覧に `TNewProjForm "Save as"` が現れた（押下の前は無し）。ゲストは自前の「Save as」のウィンドウを出したが、page への要求は届かなかった。#3283 の 8 回目で見た `TNewProjForm|Save as` と同じウィンドウである。ウィンドウの出現と要求が届かない原因の関係は、この 1 回では確かめていない。
- (ii) と (iii) は、この実行では該当しない（要求の件数が増えていないため、保存ウィンドウの区分に進まない）。参考として、最後の要求は開き直しの Open の要求（#3、`save false`、`activationActive true`、`msSinceInput 8.4`）で、(a)・(b) の押下に対応する要求ではない。
- (iv) は、下の「確認できないこと」に挙げたものだけで、区分を裏づける材料はない。

## 観測と推定の区別

観測（この実行の出力から）:

- 開き直しの読込は完了した（`reopen load wait: 67208 -> 72810 ms (5602 ms): ready`、241728 バイトのうち 241728 バイトを読んだ）。停止は読込の後の保存の段にある、という #3301 の前提と合う。
- (a) の押下の前に TInAppShopForm（"Buy FL Studio"）が開いていた（`before the press (73303 ms): ... TInAppShopForm true`）。(b) の押下の前は開いていなかった（`TInAppShopForm false`）。
- (a) の一覧の待ちの中で、trial window を Escape で閉じた（`closeShop`）。(a) の手順の終わりには TInAppShopForm は無かった。
- (a) の一覧の待ちの間に、主ウィンドウの題名が `vital-reopen-a-my32b1qm.flp - FL Studio 2026` から `FL Studio 2026`（無名）に変わった。
- (b) の押下の後のページのログは 0 行、エンジンのファイル・ダイアログ・保存に関する行も 0 行だった。ただし、ページのログの数え方は、基準線の照合に失敗すると 0 行になる作りである（`slicePageLogSince`）。0 行は「新しい行が無い」とは言い切れない。

推定（未確認）:

- (a) と (b) の要求が届かなかった原因として、trial window が前面にあったために File メニューの操作と保存の操作が通らなかった、ということが考えられる。(a) は trial window が開いたままで押したため、区分 (i) が trial window によるのか、保存の経路そのものによるのかは、この実行からは分けられない。
- (b) の `TNewProjForm "Save as"` は、無名になったプロジェクトに Ctrl+S を押したために出たものと見られる。

確認できないこと:

- (a) の一覧の待ちの間に題名が無名に戻った理由。閉じた trial window（Escape）と時期が重なるが、因果は確かめていない。
- `TNewProjForm "Save as"` がどの経路で出て、どの処理が page の要求を出さなかったか。エンジンのログには要求の行も、その拒否の行も出ていない。
- trial window を閉じてから (a) を押した場合の結果。この実行には無い。
- 同じ条件での再現性。1 回の結果である。
- 読み取りの一時的な失敗。実行の途中で engine log の読み取りが 1 回以上失敗した（`evaluate: Uncaught`）。スクリプトの `readError` は、その後の読み取りが成功しても消えない。出力の `(read error: ...)` は、その後の読み取りが成功した（`readable true`）ことを示す。どの段で失敗したかは確認できない。
- ウィンドウ API のトレース。(a)・(b) の押下では、押下から手順の終わりまでトレースを on にした（file lines を得るため）。保存 A の手順ではトレースを off のままにし、開き直しは Open の押下から読込の終わりまで on にした。トレースが押下の時間に影響した可能性はあるが、比べていない。

## 次に必要なこと（別 Issue の候補）

- (a) の押下の前に trial window を Escape で閉じ、同じ手順で押す版と比べ、(i) が trial window によるのかを分ける。
- `TNewProjForm "Save as"` の出現と、page の要求が出ない経路の関係を、エンジン側の行で確かめる。
- 同じ条件で複数回の実行を行い、再現性を確かめる。

## 出力（そのまま）

```text
save A: step done at 65522 ms
(a) File > Save as (File > #5): step done at 133885 ms
(b) Ctrl+S: step done at 190881 ms
vital-reopen-save-probe (Issue #3326): the records of (a) and (b) were taken
phase start: "state engine-idle after 12312 ms"
phase open: ["the Welcome: No thanks, then the Default row (2 clicks)","the Welcome gone after 284 ms; title \"FL Studio 2026\" (before \"Welcome to FL Studio - in trial mode\")","the project loaded: engine engine-idle, quiet 4000 ms after 8464 ms"]
phase insert: {"notes":["project lift/out-app/host-extra/resources/Data/Templates/Minimal/Basic with limiter/Basic with limiter.flp with its first channel rack generator replaced by Vital (preset lift/out-app/bundle/br/ss-Oz/seed.27ac5c132cca.sspack#seed/lift/out-plugindb/fst/Generators/Vital.fst); isolated pattern #1 (4 notes -> channel 4)","Ctrl+O","vital.flp uploaded into the file manager, chosen and Open pressed","the Problems box closed 1 time(s) during project load","project loaded (\"vital.flp - FL Studio 2026\", 10207 ms)"],"wasmReads":["generators.vital.vital.2fb40000.wasm requested=true"],"load":"ready","title":"vital.flp - FL Studio 2026","waitedMs":10207}
--- save A (the file to open again; the steps of vital-reopen-stall.mjs) (save name vital-reopen-a-my32b1qm.flp) ---
before the press (58618 ms): requests 1; open false; last request #1: save false, activationActive true, msSinceInput 17.199951171875; last result #1 open answered (files 1, bytes 50793); results 1; windows [TFruityLoopsMainForm "vital.flp - FL Studio 2026"]; TInAppShopForm false
press at 58627 ms: menus/item/file-5; window API trace on: false
Save window wait: 61846 -> 61876 ms (30 ms, max 15000 ms): the Save window is open
after the Save window wait (62111 ms): requests 2; open true; last request #2: save true, activationActive true, msSinceInput 134.255126953125; last result #1 open answered (files 1, bytes 50793); results 1; windows [TFruityLoopsMainForm "vital.flp - FL Studio 2026"; TQuickPopupMenuWindow ""]; TInAppShopForm false
name set (true) and Save pressed (#fx-ok) at 62415 ms
saved list wait: 62415 -> 64215 ms (1800 ms, max 40000 ms): listed vital-reopen-a-my32b1qm.flp, size 241728, opfsPath /Users/user/Documents/Image-Line/FL Studio/Projects/vital-reopen-a-my32b1qm.flp
after the step (65505 ms): requests 2; open false; last request #2: save true, activationActive true, msSinceInput 134.255126953125; last result #2 save answered (files 1, bytes 0); results 2; windows [TFruityLoopsMainForm "vital-reopen-a-my32b1qm.flp - FL Studio 2026"]; TInAppShopForm false
page log lines after the press: 38
  [info] lazy file generators.fruity-video-player.fruity_video_player_x64.dll is here (after the engine started)
  [info] lazy file generators.fruity-voltage-controller.fruity_voltage_controller_x64.dll is here (after the engine started)
  [info] the guest's cursor made by CreateIconIndirect, 32 x 32, hot spot 0, 1; drawn with the alpha bytes (889 transparent, 78 opaque pixels)
  [info] lazy file generators.fruity-wrapper-generators.fruity_wrapper_x64.dll is here (after the engine started)
  [info] lazy file generators.harmless.harmless_x64.dll is here (after the engine started)
  [info] lazy file generators.patcher.patcher_x64.dll is here (after the engine started)
  [info] lazy file generators.plucked.plucked__x64.dll is here (after the engine started)
  [info] lazy file generators.rewired.rewired_x64.dll is here (after the engine started)
  [info] lazy file generators.soundfont-player.soundfont_player_x64.dll is here (after the engine started)
  [info] lazy file generators.sytrus.sytrus_x64.dll is here (after the engine started)
  [info] lazy file generators.wasp-xt.wasp_xt_x64.dll is here (after the engine started)
  [info] lazy file generators.wasp.wasp_x64.dll is here (after the engine started)
  [info] lazy file generators.wave-traveller.wave_traveller_x64.dll is here (after the engine started)
  [info] lazy file ilsvg_x64.dll is here (after the engine started)
  [info] lazy file lameenc_x64.dll is here (after the engine started)
  [info] lazy file oggio.oggio_x64.dll is here (after the engine started)
  [info] lazy file reverb_x64.dll is here (after the engine started)
  [info] lazy file sg_x64.dll is here (after the engine started)
  [info] lazy file control-creator.controlcreator.c1d0000.wasm is here (after the engine started)
  [info] lazy file effects.control-surface.control_surface_x64.26930000.wasm is here (after the engine started)
  [info] lazy file effects.distructor.distructor_x64.c830000.wasm is here (after the engine started)
  [info] lazy file effects.distructor.module_x64.cc20000.wasm is here (after the engine started)
  [info] the engine opened its Save dialog: it is waiting for the person at the page (dialog 2)
  [info] the engine's Save dialog offers: ▶ FL Studio song file (*.flp) (*.flp) | Zipped song file (*.zip) (*.zip) | Microsoft wave file (*.wav) (*.wav) | MPEG 3 audio file (*.mp3) (*.mp3) | Ogg Vorbis audio file (*.ogg) (*.ogg) | FLAC audio file (*.flac) (*.flac) | MIDI file (*.mid;*.midi) (*.mid;*.m
  [info] lazy file effects.equo.equo_x64.d0c0000.wasm is here (after the engine started)
  [info] lazy file effects.frequency-splitter.engine_x64.d480000.wasm is here (after the engine started)
  [info] WebView2 #2 loading live online URL via proxy: /_wv2/(伏せた)
  [info] lazy file effects.frequency-splitter.frequency_splitter_x64.d7c0000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-7-band-eq.fruity_7_band_eq_x64.dc10000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-balance.fruity_balance_x64.dfb0000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-bass-boost.fruity_bass_boost_x64.e360000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-blood-overdrive.fruity_blood_overdrive_x64.e710000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-center.fruity_center_x64.eac0000.wasm is here (after the engine started)
  [info] the engine finished writing a file (241728 bytes) to the place the person chose in the file window
  [info] lazy file effects.fruity-chorus.fruity_chorus_x64.ee50000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-compressor.fruity_compressor_x64.f200000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-convolver.fruity_convolver_x64.f5b0000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-db-meter.fruity_db_meter_x64.fbc0000.wasm is here (after the engine started)
engine lines after the press (not vital.vst3; files, dialogs and saves): 6
  read at 61869 ms, pos 4503: [err] filedlg: RemoveControlItem(control 1900, item 1901): the control does not exist on this dialog: answering E_INVALIDARG (0x80070057), a choice (S-exp1-removeitem-unknown)
  read at 62792 ms, pos 4504: [err] filedlg: THE SAVE TARGET WAS MADE BY THE PERSON AT THE PAGE (1 item); files stay in local browser storage
  read at 62792 ms, pos 4505: [err] missing-path: GetFileAttributesW 2 "C:\Users\user\Documents\Image-Line\FL Studio\Projects\vital-reopen-a-my32b1qm.flp"
  read at 62792 ms, pos 4531: [err] webview2: add_ScriptDialogOpening (ICoreWebView2) handler=0x49dc9170 token=32
  read at 64214 ms, pos 4546: [err] missing-path: GetFileAttributesW 2 "C:\Users\user\Documents\Image-Line\FL Studio\Projects\vital-reopen-a-my32b1qm.flp"
  read at 64214 ms, pos 4557: [err] webview2: remove_ScriptDialogOpening (ICoreWebView2) token=32
classification: the file was listed (vital-reopen-a-my32b1qm.flp, 241728 bytes); none of (i) to (iii)
--- reopen of vital-reopen-a-my32b1qm.flp (times in ms from the start of this script) ---
trial window (TInAppShopForm) before the reopen false, after the load wait true
  step at 66057 ms: Ctrl+O
  step at 67207 ms: vital-reopen-a-my32b1qm.flp uploaded into the file manager, chosen and Open pressed
reopen load wait: 67208 -> 72810 ms (5602 ms): ready; the engine opened the file true; bytes read 241728 of 241728; main form title "vital-reopen-a-my32b1qm.flp - FL Studio 2026"
--- (a) File > Save as (File > #5) (save name vital-reopen-save-as-my32b1qm.flp) ---
before the press (73303 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.425048828125; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "vital-reopen-a-my32b1qm.flp - FL Studio 2026"; TInAppShopForm "Buy FL Studio"]; TInAppShopForm true
press at 73320 ms: menus/item/file-5; window API trace on: true
Save window wait: 76451 -> 91723 ms (15272 ms, max 15000 ms): no Save window
after the Save window wait (91954 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.425048828125; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "vital-reopen-a-my32b1qm.flp - FL Studio 2026"; TInAppShopForm "Buy FL Studio"]; TInAppShopForm true
saved list wait: 91954 -> 132630 ms (40676 ms, max 40000 ms): not listed
after the step (133874 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.425048828125; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "FL Studio 2026"]; TInAppShopForm false
page log lines after the press: 110
  [info] lazy file effects.fruity-stereo-shaper.fruity_stereo_shaper_x64.166f0000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-vocoder.fruity_vocoder_x64.16ab0000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-waveshaper.fruity_waveshaper_x64.16e70000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-wrapper-effects.fruity_wrapper_x64.17410000.wasm is here (after the engine started)
  [info] lazy file effects.fruity-x-y-controller.fruity_x_y_controller_x64.179e0000.wasm is here (after the engine started)
  [info] lazy file effects.hardcore.hardcore_x64.17d90000.wasm is here (after the engine started)
  [info] lazy file effects.hyper-chorus.engine_x64.17e50000.wasm is here (after the engine started)
  [info] lazy file effects.hyper-chorus.hyper_chorus_x64.17ea0000.wasm is here (after the engine started)
  [info] lazy file effects.khs-filter.heartcore.298e0000.wasm is here (after the engine started)
  [info] lazy file effects.khs-filter.khs_filter.29890000.wasm is here (after the engine started)
  [info] lazy file effects.low-lifter.low_lifter_x64.18280000.wasm is here (after the engine started)
  [info] lazy file effects.luxeverb.luxeverb_x64.18640000.wasm is here (after the engine started)
  [info] lazy file effects.ott.ott.29560000.wasm is here (after the engine started)
  [info] lazy file effects.patcher.patcher_x64.18a80000.wasm is here (after the engine started)
  [info] lazy file effects.razer-chroma.razer_chroma_x64.19210000.wasm is here (after the engine started)
  [info] lazy file effects.transmitter.transmitter_x64.19610000.wasm is here (after the engine started)
  [info] lazy file effects.transporter.transporter_x64.19a30000.wasm is here (after the engine started)
  [info] lazy file effects.tuner.engine_x64.241e0000.wasm is here (after the engine started)
  [info] lazy file effects.tuner.tuner_x64.19e40000.wasm is here (after the engine started)
  [info] lazy file effects.vfx-color-mapper.vfx_color_mapper_x64.1a200000.wasm is here (after the engine started)
  [info] lazy file effects.vfx-envelope.vfx_envelope_x64.1a5e0000.wasm is here (after the engine started)
  [info] lazy file effects.vfx-key-mapper.vfx_key_mapper_x64.1ab80000.wasm is here (after the engine started)
  [info] lazy file effects.vfx-keyboard-splitter.vfx_keyboard_splitter_x64.1af70000.wasm is here (after the engine started)
  [info] lazy file effects.vfx-level-scaler.vfx_level_scaler_x64.1b500000.wasm is here (after the engine started)
  [info] lazy file effects.vintage-chorus.engine_x64.24220000.wasm is here (after the engine started)
  [info] lazy file effects.vintage-chorus.vintage_chorus_x64.1b900000.wasm is here (after the engine started)
  [info] lazy file effects.vocodex.sytrus_x64.1bce0000.wasm is here (after the engine started)
  [info] lazy file effects.vocodex.vocodex_x64.1c300000.wasm is here (after the engine started)
  [info] lazy file effects.wave-candy.wave_candy_x64.1c8e0000.wasm is here (after the engine started)
  [info] lazy file generators.3x-osc.3x_osc_x64.1cd20000.wasm is here (after the engine started)
  [info] lazy file generators.3x-osc.engine_x64.1d1c0000.wasm is here (after the engine started)
  [info] lazy file generators.beepmap.beepmap_x64.1d200000.wasm is here (after the engine started)
  [info] lazy file generators.dashboard.dashboard_x64.1d690000.wasm is here (after the engine started)
  [info] lazy file generators.fl-keys.fl_keys_x64.1db80000.wasm is here (after the engine started)
  [info] lazy file generators.fl-studio-mobile-rack.fl_studio_mobile_rack_x64.24260000.wasm is here (after the engine started)
  [info] lazy file generators.fl-studio-mobile.fl_studio_mobile_x64.30cc0000.wasm is here (after the engine started)
  [info] lazy file generators.flex.engine_x64.26ec0000.wasm is here (after the engine started)
  [info] lazy file generators.flex.enginev2_x64.28860000.wasm is here (after the engine started)
  [info] lazy file generators.fpc.fpc_x64.1dfa0000.wasm is here (after the engine started)
  [info] lazy file generators.fruit-kick.fruit_kick_x64.1e590000.wasm is here (after the engine started)
  [info] lazy file generators.fruity-dx10.fruity_dx10_x64.1ea20000.wasm is here (after the engine started)
  [info] lazy file generators.fruity-granulizer.fruity_granulizer_x64.1eec0000.wasm is here (after the engine started)
  [info] lazy file generators.fruity-keyboard-controller.fruity_keyboard_controller_x64.1f380000.wasm is here (after the engine started)
  [info] lazy file generators.fruity-slicer-2.engine_x64.38cd0000.wasm is here (after the engine started)
  [info] lazy file generators.fruity-slicer-2.fruity_slicer_2_x64.38f80000.wasm is here (after the engine started)
  [info] lazy file generators.fruity-video-player.fruity_video_player_x64.1f770000.wasm is here (after the engine started)
  [info] lazy file generators.fruity-voltage-controller.fruity_voltage_controller_x64.1fba0000.wasm is here (after the engine started)
  [info] lazy file generators.harmless.harmless_x64.20570000.wasm is here (after the engine started)
  [info] lazy file generators.patcher.patcher_x64.20a30000.wasm is here (after the engine started)
  [info] lazy file generators.plucked.plucked__x64.211c0000.wasm is here (after the engine started)
  [info] lazy file generators.rewired.rewired_x64.21560000.wasm is here (after the engine started)
  [info] lazy file generators.soundfont-player.soundfont_player_x64.21950000.wasm is here (after the engine started)
  [info] lazy file generators.sytrus.sytrus_x64.21dc0000.wasm is here (after the engine started)
  [info] lazy file generators.wasp-xt.wasp_xt_x64.223e0000.wasm is here (after the engine started)
  [info] lazy file generators.wave-traveller.wave_traveller_x64.22770000.wasm is here (after the engine started)
  [info] lazy file ilsvg_x64.22bd0000.wasm is here (after the engine started)
  [info] lazy file lameenc_x64.22d50000.wasm is here (after the engine started)
  [info] lazy file plugin-manager.pluginmanager.22e00000.wasm is here (after the engine started)
  [info] lazy file reverb_x64.23500000.wasm is here (after the engine started)
  [info] lazy file sg_x64.23580000.wasm is here (after the engine started)
  [info] lazy file Algo17.dat is here (after the engine started)
  [info] lazy file Algo18.dat is here (after the engine started)
  [info] lazy file Algo19.dat is here (after the engine started)
  [info] lazy file Algo2.dat is here (after the engine started)
  [info] lazy file Algo20.dat is here (after the engine started)
  [info] lazy file Algo21.dat is here (after the engine started)
  [info] lazy file Algo22.dat is here (after the engine started)
  [info] lazy file Algo23.dat is here (after the engine started)
  [info] lazy file Algo24.dat is here (after the engine started)
  [info] lazy file Algo25.dat is here (after the engine started)
  [info] lazy file Algo26.dat is here (after the engine started)
  [info] lazy file Algo27.dat is here (after the engine started)
  [info] lazy file Algo28.dat is here (after the engine started)
  [info] lazy file Algo29.dat is here (after the engine started)
  [info] lazy file Algo3.dat is here (after the engine started)
  [info] lazy file Algo30.dat is here (after the engine started)
  [info] lazy file Algo31.dat is here (after the engine started)
  [info] lazy file Algo32.dat is here (after the engine started)
  [info] lazy file Algo4.dat is here (after the engine started)
  [info] lazy file Algo5.dat is here (after the engine started)
  ... 30 more
engine lines after the press (not vital.vst3; files, dialogs and saves): 7
  read at 92392 ms, pos 5243: [err] webview2: remove_ScriptDialogOpening (ICoreWebView2) token=53
  read at 93002 ms, pos 5315: [err] vfs-attr: "C:\Users\user\Documents" -> 0x10
  read at 93002 ms, pos 5316: [err] vfs-attr: "C:\Users\user\Documents" -> 0x10
  read at 93002 ms, pos 5317: [err] vfs-attr: "C:\Users\user\Documents" -> 0x10
  read at 93002 ms, pos 5328: [err] vfs-attr: "C:\Users\user\Documents" -> 0x10
  read at 93002 ms, pos 5329: [err] vfs-attr: "C:\Users\user\Documents" -> 0x10
  read at 93002 ms, pos 5330: [err] vfs-attr: "C:\Users\user\Documents" -> 0x10
classification: (i) the file dialog requests did not rise (3 -> 3); last request #3: save false, activationActive true, msSinceInput 8.425048828125
--- (b) Ctrl+S (save name vital-reopen-ctrl-s-my32b1qm.flp) ---
before the press (134113 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.425048828125; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "FL Studio 2026"]; TInAppShopForm false
press at 134120 ms: Ctrl+S (ControlLeft, then KeyS with the Ctrl modifier); window API trace on: true
Save window wait: 134263 -> 149330 ms (15067 ms, max 15000 ms): no Save window
after the Save window wait (149574 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.425048828125; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "FL Studio 2026"; TNewProjForm "Save as"]; TInAppShopForm false
saved list wait: 149574 -> 189607 ms (40033 ms, max 40000 ms): not listed
after the step (190869 ms): requests 3; open false; last request #3: save false, activationActive true, msSinceInput 8.425048828125; last result #3 open answered (files 1, bytes 241728); results 3; windows [TFruityLoopsMainForm "FL Studio 2026"; TNewProjForm "Save as"]; TInAppShopForm false
page log lines after the press: 0
engine lines after the press (not vital.vst3; files, dialogs and saves): 0
classification: (i) the file dialog requests did not rise (3 -> 3); last request #3: save false, activationActive true, msSinceInput 8.425048828125
engine log: lines 5697; lost 0; reads 786; readable true (read error: evaluate: Uncaught)
the last vital.vst3 totals line read: at 93204 ms, calls 1170070
```

## 作業の範囲

- 新規: `tools/plugin-run/vital-reopen-save-probe.mjs`、この文書（`pm-work/findings/vital-reopen-save-probe.md`）。
- 製品コード（`app/`、`lift/`）、`run.mjs`、`flp.mjs`、`vital-reopen-stall.mjs`、`vital-state-null.mjs` は変えていない。`tools/e2e/lib/file.mjs` と `tools/e2e/lib/common.mjs` は import だけ使った。
- 製品の修正はしない。停止の原因の断定もしない。
