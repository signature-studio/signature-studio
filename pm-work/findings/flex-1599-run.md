# FLEX（#1599）の現状と分解の入力

Issue #1599 は未完。このファイルは現在の HEAD で確かめた事実と、次に切り出す作業だけを残す。試行ごとの経緯は git の履歴にある。

## 現在の状態

- `lift/plugins/flex/` は無い。`lift/crates/ss-build/` と `ci/extract-dlls.tsv` は main と同じで、FLEX の登録はまだ無い。
- このブランチの差分:
  - `inputs/plugin-image-sizes.tsv` の補助 DLL 2 行（`FLEX\engine_x64.dll`・`FLEX\engineV2_x64.dll` の sha256 と SizeOfImage。`lift/out-app/host-extra/plugins/Plugins/Fruity/Generators/FLEX/` の実物と sha256 が一致することを確認済み）。ディスク上の名前は小文字。
  - `tools/plugin-layout/import-gap.mjs`・`tools/plugin-layout/getproc-probes.mjs` と、それぞれの spec（`spec/plugin-import-gap.test.mjs`・`spec/getproc-probes.test.mjs`。`node --test` で通過）。
  - 製品コード（`app/`・`lift/runtime/`・`lift/crates/`）は変えていない。

## 実測と静的確認の事実

1. 登録を入れると、エンジンは停止する（試行 155。HEAD に一時登録して実行、コミットなし。終了コード 134 の SIGABRT）。登録の無い main では Channel 5 は Sampler 風の代替画面になるが、停止はしない。登録だけを入れると回帰になる。
2. 停止の直前のログは `fle: indirect call to 0 is not a known function entry`。`FLEX_x64.dll` は補助 DLL `Engine_x64.dll`・`EngineV2_x64.dll` を読み、`CreatePlugInstance` が返したハンドルを使う。読込に失敗すると戻り値が NULL になり、その vtbl を呼んで停止する。
3. 補助 DLL の探索先（`lift/runtime/ss_vfs.c` の `module_path()`。実モジュールのハンドルに対して `GetModuleFileNameW` は `C:\Program Files\Image-Line\FL Studio 21\Shared\` ＋ファイル名を返す）。FLEX は自モジュールのパスから補助 DLL を探すため、補助の guest は `Plugins\...\FLEX\` ではなく `Shared\Engine_x64.dll`・`Shared\EngineV2_x64.dll` にする（`lift/plugins/reverb/plugin.tsv` と同じ形）。これは静的確認の結論で、実行での確認はまだ。
4. 停止点より後の未実装（未検証。`tools/plugin-layout/import-gap.mjs` の出力と runtime の grep による）:
   - `Engine_x64.dll`・`EngineV2_x64.dll` の import 28 件（`glBegin`・`glVertex2f`・`glVertex2i`・`glTexImage2D`・`glBindTexture` など、`wglGetProcAddress` を含む）。`lift/runtime/ss_opengl.c` は初期化の 9 関数だけを持つ。
   - `FLEX_x64.dll` の UI 系 import 23 件（`GetDlgItem`・`GetScrollPos`・`GetOpenFileNameW`・`CreateEnhMetaFileW`・`OleDraw` など）。
   - 文字列が定数で決まる呼出しのうち未対応は 2 件（`SetThreadPreferredUILanguages`・`GetLongPathNameW`。`tools/plugin-layout/getproc-probes.mjs`）。戻り値の扱いは未確認。
   - 未対応 import に当たると `lift/runtime/ss_runtime.h` の `ss_import_stop` が `fle: import <dll> is not modeled` を出して `abort()` する。

5. 名前の照合（静的確認）。`FLEX_x64.dll` は補助 DLL を UTF-16 で `Engine_x64.dll`・`EngineV2_x64.dll`（先頭大文字）として参照する（`tr -d '\000'` で確認）。`lift/runtime/ss_load.c` の `normalize()` は ASCII 文字を小文字化してから名前表（`ss_realmod_find` は `strcmp`）と照合するため、テーブルのキーは小文字（`engine_x64.dll`・`enginev2_x64.dll` 相当）でよい。大文字小文字の差は解決経路では問題にならない。
6. 抽出定義（`ci/extract-dlls.tsv`）は FLEX について `FLEX_x64.dll` の 1 行（143 行目）だけで、補助 2 件は無い。`lift/out-app/host-extra/` には補助 DLL の実物がある。
7. `node tools/plugin-layout/import-gap.mjs` を `lift/out-app/host-extra/plugins/Plugins/Fruity/Generators/FLEX/FLEX_x64.dll` に実行: 576 import のうち行の無いものは 23 件（上の 3 の UI 系と一致）。`node --test spec/plugin-import-gap.test.mjs spec/getproc-probes.test.mjs` は、実物がある環境（ローカルの `lift/out-app/host-extra/`）で live の検証も含めて通過する。CI では `lift/out-app/host-extra/` が無く live 検証は飛ばされる。

## 次に切り出す作業（PM の分解の入力）

1. 登録と補助配置（M）。範囲は次のとおり。
   - `lift/plugins/flex/plugin.tsv`: 本体 1 行（`generators.flex.flex_x64.dll`・`Plugins\Fruity\Generators\FLEX\FLEX_x64.dll`・hook は `inputs/plugin-hooks.tsv` の FLEX 行）と補助 2 行（guest は `Shared\...`）。
   - `ci/extract-dlls.tsv`: 補助 2 行（`FLEX` フォルダ、本体行の直後）。
   - `tools/plugin-layout/wave2-plugins.mjs` の `FIRST_WAVE` と `lift/crates/ss-build/src/plugins.rs` の `first_wave_folder` に FLEX のフォルダを足し、2 波の表から外す。
   - `plugins.rs` のテストの固定値（`the_second_wave_is_160_dlls_and_fits_the_image_area` と `the_second_wave_with_its_data_fits_the_limits` の件数・サイズ合計・`want_dlls`）を再計算して更新する。
   - FLEX のデータ 8 件（`cache.json`・`data.json`・`missing.png`・`packbg.jpg`・`packtile.jpg`・`Plugin.nfo`・`styletags.txt`・`typetags.txt`）を `lift/plugins/flex/data.tsv` へ移す。
   - 受け入れ条件: `ss-build engine` → `bundle` → `plugin-run --scene c` でシーン (c) が停止せず、`processed: true` になること。停止するなら登録を取り消して記録する。
   - 注意: 登録と補助配置は、2 の対応と同じ変更で入れる。
2. ランタイムの補完（大きいので分割する）: `lift/runtime/ss_opengl.c` の即時モード描画（`glBegin`・`glVertex2f` など）と `wglGetProcAddress`。補助 DLL 側の import 28 件を含む。
3. `FLEX_x64.dll` の UI 系 import 23 件（2 とは別の Issue に分ける）。
4. E2E の有効化: 上記が通った後に、`tools/e2e/scenarios/plugins/builtin-generators-flex-flex-x64.mjs` の `expectFail: '#1535'` を外す（生成元は `tools/e2e/scenarios/plugins/_generate.mjs`。直接編集しない）。Channel 5（808 Astronomic）の非無音出力を確認する。

## 再現の手順

- 静的確認（引数は DLL のパス）:
  - `node tools/plugin-layout/import-gap.mjs <file.dll>... > import-gap.tsv`
  - `node tools/plugin-layout/getproc-probes.mjs <file.dll>... > probes.tsv`
- 計測時間（試行 155 の実測。キャッシュ有効時）: `ss-build engine` 約 16〜21 分、`bundle` 約 12 分、`plugin-run --scene c` 約 4 分。1 回の試行に実測は 1 回しか入らないため、登録と検証は 1 つの Issue にまとめる。
