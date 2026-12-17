# FLEX（#1599）の現状と分解の入力

Issue #1599 は未完。このブランチは #1599 を完了しない（plugin 登録・ランタイム補完・E2E 有効化は未着手）。このファイルは現行 HEAD で再確認した事実と、次に切り出す作業だけを残す。試行ごとの経緯は git の履歴にある。

## 結論

- 製品コード（`lift/plugins/`・`lift/crates/`・`lift/runtime/`・`app/`・E2E）は変えていない。
- 登録（`plugin.tsv`・`plugins.rs`）だけを先に入れると回帰するかは未確定である（試行 236 で訂正。前提だった `ss_import_stop` は呼び出し元が無い）。未対応 import の実行時の停止経路は未計測。登録と補完を同じ変更で入れる方針は、計測で確かめるまでの安全側の扱いとして残す。
- PR 本文は `tools/harness-v2/format-pr-body.sh` の 10 行目が `Closes #N` を無条件に出す。保護領域のため製品側からは変えられない。この PR は #1599 を閉じるべきではない。マージしないか、閉じるキーワードを外すハーネス変更を先に入れる。
- 1 試行（約 45 分）では完了できない。下の「次に切り出す作業」の 0 から分解する。
- 上流の前提は描画サブシステムである。`lift/runtime/ss_opengl.c` の冒頭コメントは、描画（次の段階）を窓の表面へ出すと定めるが、その実装は無い。`glBegin`・`glVertex*`・テクスチャ・行列スタック・ブレンドは `lift/runtime`・`app/src`・`tools` のどこにも無く、`lift/harness/seeds/flex-held-imports.txt` にだけ現れる。opengl32 の 28 組はすべて即時モード・テクスチャ・描画状態であり、1 プラグイン分の配線では足りない。描画先の表面（`lift/runtime/ss_raster.c`・`lift/runtime/ss_desk.c`・`app/src/engine/desk-gl.ts`）への出力を、独立した Issue（規模は L 相当）として先に切り出す。

## 現在の状態

確認の基点: 試行 238（2026-12-17、ブランチ HEAD `ecd124a8`、`origin/main` `91a9bd81`）で下の項目を再確認した。以前の確認（`be3abead`、2026-12-15）の値は、再確認で一致したものだけを残す。

- `lift/plugins/flex/` は無い。`lift/harness/b2d2/modules.tsv` と `lift/crates/ss-build/src/` に FLEX の語は無い。
- `ci/extract-dlls.tsv` の FLEX は 143 行の本体 1 行だけ。補助 2 件（engine_x64・engineV2_x64）の行は無い。
- `inputs/plugin-hooks.tsv` の FLEX 行（100 行、本体の 3 hook）は既存。
- `lift/runtime/ss_opengl.c` の `ss_imp_` は 12 件（gdi32 3・opengl32 9）。`lift/harness/seeds/ship6-imports.txt` の 337〜349 行と対応する。即時モード描画（`glBegin` など）・テクスチャ・`wglGetProcAddress` は無い。
- `lift/runtime/ss_runtime.h` の `ss_import_stop`（135 行）は呼び出し元が無い（試行 236 で確認。下の節。試行 238 でも `lift/` 全体の検索で一致）。
- 試行 238 の再確認: `git grep -i flex -- lift/plugins lift/crates lift/harness/b2d2 lift/runtime` の該当は、テスト `lift/crates/ss-build/tests/wrp1_imports.rs` と `lift/runtime/ss_opengl.c` の冒頭コメントだけ。`lift/plugins/flex/` は無い。`ss_imp_` は 12 件（上と同じ）。
- 試行 238 の `flex-held-imports.txt` の内訳（direct 100・no-direct-call 12、計 112 組）: opengl32 28・user32 29・kernel32 15・ole32 4・shell32 7・dbghelp 4・gdi32 3・shlwapi 3・advapi32 1・comdlg32 2・d3d9 1・version 1・winmm 2。`node spec/plugin-import-gap.test.mjs`・`node spec/getproc-probes.test.mjs`・`node spec/import-refs.test.mjs` は通る。
- PR 本文の `Closes #N` は `tools/harness-v2/format-pr-body.sh` の 10 行目で無条件に出る（試行 238 で確認）。この PR は #1599 を閉じずにマージしない。
- `tools/e2e/scenarios/plugins/builtin-generators-flex-flex-x64.mjs` は `expectFail: '#1953'` のまま（生成元は `tools/e2e/scenarios/plugins/_generate.mjs`。直接編集しない）。`#1953` は `INSERT_MARK`（S-04: Plugin database の項目をまだ配置できないプラグインの印）である。`#1535` は同ファイルの `CLOSED_NUMBERS` に入った閉鎖済み Issue で、`pm-work/plan.md` の「基盤完了」（84 行）に Plugin database の自動生成が完了したと記録されている。
- 実物 3 本は `lift/out-app/host-extra/plugins/Plugins/Fruity/Generators/FLEX/` にある（`FLEX_x64.dll`・`engine_x64.dll`・`engineV2_x64.dll`）。`lift/target/release/ss-build` もある。

## 未対応 import（`tools/plugin-layout/import-gap.mjs`、実測）

| DLL | import 総数 | 行の無い import |
| --- | --- | --- |
| FLEX_x64.dll | 576 | 23 |
| engine_x64.dll | 338 | 90 |
| engineV2_x64.dll | 342 | 92 |

行の無い import の内訳（DLL ごと、件数）:
- FLEX_x64: user32 10（スクロールバー 5 を含む）・ole32 4・kernel32 3・shell32 2・gdi32 2・comdlg32 2。
- engine_x64: opengl32 28・user32 27・kernel32 12・shell32 7・dbghelp 6・shlwapi 3・comdlg32 2・winmm 2・d3d9 1・gdi32 1・version 1。
- engineV2_x64: engine_x64 とほぼ同じ内訳で kernel32 が 13、advapi32 1 を含む。

補助 2 本の opengl32 の 28 件は、即時モード描画（glBegin・glEnd・glVertex2f・glColor4f・glColor4b・glLineWidth）、テクスチャ（glTexImage2D・glTexSubImage2D・glGenTextures・glBindTexture・glDeleteTextures・glTexParameteri・glPixelStorei・glTexCoord2f）、行列・状態（glOrtho・glMatrixMode・glLoadIdentity・glEnable・glDisable・glBlendFunc・glScissor・glDepthFunc・glShadeModel・glClearDepth・glHint・glGetIntegerv・glVertex2i）、wglGetProcAddress の内訳。ほかに dbghelp 6・shlwapi 3・winmm 2（timeSetEvent・timeKillEvent）・d3d9 1（Direct3DCreate9）がある。

## 静的な参照（`tools/plugin-layout/import-refs.mjs`）

行の無い import について、逆アセンブルで「直接呼び出し（call・thunk 経由）」「IAT スロットの読み出しのみ」「参照なし」を数えた。

- FLEX_x64.dll: 23 件 = 直接呼び出し 14・読み出し 0・参照なし 9・名前なし 0。参照なしは GetOpenFileNameW・GetSaveFileNameW・DefMDIChildProcW・RtlUnwind と、スクロールバー 5（SetScrollPos・GetScrollPos・SetScrollRange・GetScrollRange・EnableScrollBar）。
- 直接呼び出し 14 件: user32 DefFrameProcW・TranslateMDISysAccel・GetDlgItem・FindWindowExW、shell32 Shell_NotifyIconW・SHAppBarMessage、kernel32 GetCPInfoExW・EnumCalendarInfoW、ole32 IsAccelerator・CoGetClassObject・OleDraw・OleSetMenuDescriptor、gdi32 CloseEnhMetaFile・CreateEnhMetaFileW。どれも実行で到達するかは未計測。
- engine_x64.dll: 90 件 = 直接呼び出し 84・読み出し 3（SetThreadAffinityMask・SymGetModuleBase64・SymFunctionTableAccess64）・参照なし 1（EnumDisplaySettingsA）・名前なし（序数）2。
- engineV2_x64.dll: 92 件 = 直接呼び出し 85・読み出し 4・参照なし 1・名前なし 2。

注意: 呼び出し箇所があることは、実行で呼ばれたことを意味しない（分岐の先にある、または未到達の可能性がある）。参照なしの組も、`GetProcAddress` で名前を引かれる場合があるため `tools/plugin-layout/getproc-probes.mjs` の結果と照合してから外す。FLEX_x64.dll の GetProcAddress 呼び出しは 12 件（名前が記憶域・レジスタから読まれるものは 6 件）。`getproc-probes.mjs` は GetModuleHandleW の直前 8 命令以内にある場合だけ名前を解決するため、解決できない呼び出しは「動的」（`-`）として報告され、欠落とは数えない。

## 実行時の停止（試行 155 の記録。現行 HEAD では未再計測）

- （試行 236 で訂正）行の無い import を呼ぶと `ss_import_stop` が止めるという記述は誤りだった。下の試行 236 の節を参照。
- 試行 155 で FLEX を一時登録して実行したところ、終了コード 134（SIGABRT）。登録の無い main では Channel 5 は Sampler 風の代替画面になるが、停止はしない。
- 停止の直前のログは `fle: indirect call to 0 is not a known function entry`。補助 DLL が読めないと `CreatePlugInstance` が NULL を返し、その vtbl を呼んで止まる。
- 補助 DLL を登録しても、未対応 import を呼んだときに止まるかは未計測（試行 236 の訂正）。止まるなら、未対応 import を先に埋めるまでは登録は代替画面から停止への悪化になる。
- 別の build で既定の曲を開くと `fle: indirect call to 0x2eff483e2eff483e` で止まった記録がある（`pm-work/findings/opengl-bridge.md`）。原因は未確定。

## 補助 DLL の置き場所（試行 210 で先例により決定）

- 決定: 先例（`lift/plugins/3x-osc/plugin.tsv`）と同じく、補助はプラグインのフォルダに置き、フォルダ付きキーで持つ。`generators.flex.engine_x64.dll`（guest `Plugins\Fruity\Generators\FLEX\engine_x64.dll`、補助、hook `none`）と `generators.flex.enginev2_x64.dll`（同 `engineV2_x64.dll`）。`Shared\` は使わない。FLEX が補助を名前で読むことは静的に確認済み（下の「補助 DLL の名前参照」）。探すディレクトリは「補助 DLL の探索（試行 225）」の節で確認した（`[0x84ab68]` の値。ホストが与えるため静的には決まらない）。
- 探索先: `lift/runtime/ss_vfs.c` の `module_path()`（2237 行）は、モジュールのハンドルに対して `C:\Program Files\Image-Line\FL Studio 21\Shared\` とファイル名を返す。一方、補助 2 本はインストーラ上で `Plugins\Fruity\Generators\FLEX\` にある（`inputs/installer-files.tsv` の 25408・25409 行）。
- 前例: `lift/plugins/3x-osc/plugin.tsv` は補助を `Plugins\Fruity\Generators\3x Osc\engine_x64.dll`、キー `generators.3x-osc.engine_x64.dll` で持つ。`Shared\` に置くのはシステム共有の補助だけ（`lift/plugins/reverb/`・`sg/`・`ilsvg/`・`lameenc/`、キーは裸の名前）。
- 案: FLEX 専用フォルダの補助として `Plugins\Fruity\Generators\FLEX\` とフォルダ付きキー（`generators.flex.engine_x64.dll`・`generators.flex.enginev2_x64.dll`）。FLEX が補助を名前で読むかどうかは未確認。
- 名前照合: `lift/runtime/ss_load.c` の `normalize()`（129 行）は ASCII を小文字化して照合する。`FLEngine_x64.dll` はホスト本体の名前（`lift/crates/ss-build/src/plugins.rs` の `FLENGINE_PE`）で、補助ではない（UTF-16 の `Engine_x64.dll` の一致 VA `0x5c38e8` は、この文字列の末尾の一部）。

## 補助 DLL の名前参照（試行 215、現行 HEAD、静的確認）

`FLEX_x64.dll` の実物（`lift/out-app/host-extra/plugins/Plugins/Fruity/Generators/FLEX/`）を `objdump -d -M intel` で逆アセンブルして確認した。VA は `.text`（file offset 0x400 ↔ VA 0x401000）・`.data`（file offset 0x3f6800 ↔ VA 0x7f8000）の対応による。

- 名前の文字列ポインタ表: `.data` の VA `0x848fa0` に `Engine_x64.dll` の文字列の VA `0x7dd248`、`0x848fa8` に `EngineV2_x64.dll` の文字列の VA `0x7dd274` が 8 バイト間隔で並ぶ。文字列は `.text` 内にある（rip 相対の直接参照は無く、この表経由で参照される）。
- 表を読むコード: VA `0x7e25fd` の `lea rbx,[rip+...]`（`0x848fa0`）と `mov r8,QWORD PTR [rbx]` が `Engine_x64.dll` のポインタを読み、`call 0x413ab0` の 3 番目の引数に渡す。続けて `call 0x7472e0` を呼ぶ。
- 表全体を渡すコード: VA `0x7e3032` の `lea rcx,[rip+...]`（`0x848fa0`）・`mov r8d,0x2` が 2 要素の配列として `call 0x414f70` に渡す（`0x7e304b` は `0x848fb0` を同じ形で渡す）。
- 結論: FLEX は補助 2 本を名前で参照する。ただし 0x7472e0 の先でどのディレクトリを探すか（プラグインフォルダか `Shared\`）は未確認。登録後の実測（手順 0 の計測）で決める。
- 未解決: 0x414f70 の中身は読んでいない（配列を渡す側）。0x7472e0・0x413ab0 は「補助 DLL の探索（試行 225）」で読んだ。

## 補助 DLL の探索（試行 225、静的確認、`origin/main` `4bb910a7` 上の実物 `FLEX_x64.dll` sha256 `b5d2bc32…`）

- 呼び出し経路（objdump の VA。各 call は実物で 1 箇所ずつ確認）:
  - 唯一の呼び出し元は VA `0x7e25e0`（呼び出しは `0x7dd44f`）。名前の表 `0x848fa0`（`Engine_x64.dll`、`EngineV2_x64.dll`）を回し、各要素について `0x413ab0` で名前を組み立て、`0x7472e0` を呼ぶ。
  - `0x413ab0` は第 2 引数（ディレクトリ）と第 3 引数（名前）を連結すると読める（`0x4123f0` を 2 回、`0x4139f0` を 1 回呼ぶ。未実機確認）。
  - 組み立てのディレクトリは `[0x84ab68]` の指す値（`0x7e2628` の `mov rax,[rip+…]`→`mov rdx,[rax]`）。
  - `0x7472e0` の唯一の呼び出しは `0x7e2667`。第 5 引数は `mov BYTE PTR [rsp+0x20],0x0` で 0 のため、`0x7471b0`（別の探索）の分岐は通らない。
- `0x7472e0` の動作: スロットが空なら `0x6fc320`→`0x437bc0` で `GetFileAttributesW` 相当（`cmp eax,-1`、IAT `0x421160`）によりファイルの有無を確かめ、有れば `0x4473d0` で読み込んでスロットへ格納する。続けて `CreatePlugInstance`（文字列 `0x7473e8`）を `0x421220` で引いて呼ぶ。
- 結論（確定）: 補助 2 本は「`[0x84ab68]` の値＋`\`＋名前」の 1 つのパスに存在する必要がある。`Shared\` への探索は、この経路には無い。
- 未確定: `[0x84ab68]` の値。FLEX 本体はこのアドレスへ rip 相対の書き込みを持たず（格納 0 件、読み出し 3 箇所 `0x7b4342`・`0x7d4f2d`・`0x7e2628`）、値はイメージの外（ホスト側）から入る。このため、補助の配置先が `Plugins\Fruity\Generators\FLEX\`（前節の案）で正しいかは、ホストが渡す値を実行時に読むまで決まらない。step 0 の計測に「`[0x84ab68]` の指す文字列」の取得を含める。

## CI の起動ゲート（試行 215、前回 CI の実測）

- `tools/harness-v2/verify-engine-bundle.sh:170` の起動ゲートは `elapsedMs <= 15000`（P1 の 10 秒より緩い上限。`docs/HARNESS_V2.md` の `<=15s`）。
- PR `#1722`（ヘッド `d1a7d2e1`）の run `49699117830` の `Build Engine & Bundle` は、起動中央値 `elapsedMs = 15301`（サンプル 16722・15301・14499、cold 15536）で失敗した。PR の差分は診断スクリプトと spec だけで、エンジン本体は変えていない。
- `main` 側の同じゲートの結果は、この作業環境では `gh` が認証されていないため確認できていない（未確認）。次の作業の前に `engine-build.yml` の `main` の実行履歴で確認する。
- この失敗は FLEX とは別の起動時間の問題として PM が扱う。FLEX の作業だけでは解消しない。

## 現行 HEAD での再現（attempt 207、2026-12-15）

- 基点は `origin/main` `518b1b6f`（前節の `be3abead` から進んでいる）。`git grep -i flex origin/main -- lift/plugins lift/crates lift/harness/b2d2` は空。`lift/plugins/flex/` は無い。登録の状態は前節のとおり変わっていない。
- `tools/e2e/scenarios/plugins/builtin-generators-flex-flex-x64.mjs` は `expectFail: '#1953'` のまま（生成物。直接編集しない）。
- `lift/runtime/ss_opengl.c` の `ss_imp_` は 12 件（`origin/main` でも同じ）。
- `node tools/plugin-layout/import-gap.mjs` を実物 3 本に実行した結果は前節の表と一致: FLEX_x64.dll 576 import・行なし 23、engine_x64.dll 338・90、engineV2_x64.dll 342・92。
- `node tools/plugin-layout/getproc-probes.mjs` を FLEX_x64.dll に実行: 12 件（covered 4・gap 2・動的 6）。gap は `SetThreadPreferredUILanguages`（0x417bc0）と `GetLongPathNameW`（0x4184cc）。実物の objdump 出力を解析して 12 件を返すため、正規表現が実出力と合わないという懸念は当たらない。
- `spec/plugin-import-gap.test.mjs`・`spec/getproc-probes.test.mjs`・`spec/import-refs.test.mjs` は実物を見つけて、スキップせずに通る（件数 12・23/90/92 を assert する）。
- 未確定のまま残るのは「行の無い import のうち実行で呼ばれるもの」。これは静的解析では決まらないため、前節の step 0（実行時計測）が要る。
- PR 本文の `Closes #1599` は `tools/harness-v2/format-pr-body.sh` が無条件に出す。この PR は未完成のままマージしない。

## 試行 210 で再確認した値（現行 HEAD `cbd93f14`、基点 `origin/main` `9636fbcf`）

- 登録に使う値（実物の `sha256sum`・`stat` と一致を確認）:

| 行 | key | guest | role | sha256 | size | hook |
| --- | --- | --- | --- | --- | --- | --- |
| 本体 | `generators.flex.flex_x64.dll` | `Plugins\Fruity\Generators\FLEX\FLEX_x64.dll` | 本体 | `b5d2bc32c9113e17f9a53bb1dc880d9f5c3907ea9441d37e15999b5713bf7dfc` | 5194752 | `rva:0x1b4b0,0x37930,0x37950`（`inputs/plugin-hooks.tsv`） |
| 補助 | `generators.flex.engine_x64.dll` | `Plugins\Fruity\Generators\FLEX\engine_x64.dll` | 補助 | `a45f66f386732aec35a0bf3d0fc09985d949662c255bdd2100a335e1c3db572a` | 5673984 | `none` |
| 補助 | `generators.flex.enginev2_x64.dll` | `Plugins\Fruity\Generators\FLEX\engineV2_x64.dll` | 補助 | `e4755e1430e2870c9947a221f53bf565ee646ce9e93030c507479b77995c0c86` | 8119808 | `none`（未確認） |

- 本体の値は `ci/extract-dlls.tsv`（143 行）と `inputs/installer-files.tsv`（25410 行）と一致。補助は `inputs/installer-files.tsv` の 25408・25409 行と一致。
- 未対応 import を再計測（`node tools/plugin-layout/import-gap.mjs`、実物 3 本）: FLEX_x64 576 件中 23、engine_x64 338 件中 90、engineV2_x64 342 件中 92。前回の数と一致。
- 登録の停止: 未対応 IAT 参照の呼び出しが `lift/runtime/ss_runtime.h:135` の `ss_import_stop` で止まるという記述は、試行 236 で誤りと分かった（呼び出し元が無い）。どの呼び出しが Channel 5 の経路で実行されるかは未計測（下記）。
- 実行環境の制約: この作業環境には Playwright のブラウザ（`~/.cache/ms-playwright`）・`app/dist`・バンドル（`lift/out-app/xmod` を含む）が無い。登録後の再生と停止箇所の特定は、ビルドとブラウザを用意できる CI の専用ジョブで行う。作業者の 1 試行（約 45 分）では完了しない。

## 試行 212 で確かめたこと（現行 HEAD）

- `tools/plugin-layout/getproc-probes.mjs` の後方走査が `cmp`・`test`・`bt`・`(u)comis*` で打ち切られる不具合を直した（これらは右オペランドを読むだけで書かないので読み飛ばす。`READS_ONLY`）。`spec/getproc-probes.test.mjs` に `cmp`・`test` を挟む場合と `mov` で rdx を書き換える場合の合成ケースを足した。
- 実物 FLEX_x64.dll への結果は変わらない（12 件、covered 4・gap 2・動的 6）。動的 6 件（0x41c619・0x42124e・0x421279・0x44d9da・0x74f593・0x7e2683）は、名前の `lea` が無く、rdx がスタック・レジスタの計算結果から来る呼び出しで、逆アセンブルで確認した。欠落とは数えない。
- import-refs の「参照なし」の 5 件（SetScrollPos・GetScrollPos・SetScrollRange・GetScrollRange・EnableScrollBar）は、FLEX からの直接呼び出しも IAT 読み出しも無い。実装しても FLEX の挙動は変わらないため、ランタイムの補完（step 1）の対象から外す。
- 直接呼び出しのある 14 件の意味論（例: `GetDlgItem`・`FindWindowExW`・`CreateEnhMetaFileW`・`CoGetClassObject`）は、実行で到達するかが未計測のため決められない。step 0 の計測結果を待つ。

## 試行 216（現行 HEAD `bc61f0cb`、2026-12-16）で確かめたこと

- 像領域（`lift/crates/ss-build/src/plugins.rs` の `assign_bases`・`GLOBAL_BASE` 0x4800_0000）は FLEX の登録を阻まない。現行の `lift/plugins/*/plugin.tsv` 81 行の `SizeOfImage` を 64 KiB 単位に切り上げた合計は 339,738,624 B。FLEX の 3 本を足すと 40,501,248 B（本体 `FLEX_x64.dll` 5,308,416、`engine_x64.dll` 26,869,760、`engineV2_x64.dll` 8,323,072）で、終端は約 0x22C7_0000。上の「第 2 波と FLEX は同時に入らない」は 159 本の第 2 波の見積もりであり、現行の 81 行には当たらない。
  - 計算は一時スクリプトで行った（コミットしていない）。`ss-build tables` は登録の展開（抽出と seed の表）だけを行い、配置は `engine` 段で走る。
- 登録の危険は現行 HEAD でも静的に変わらない。`lift/runtime/ss_runtime.h` の `ss_import_stop` は `abort()` する。補助 DLL の未対応 import を呼んだ時点で停止する。
- E2E の `expectFail` は停止を覆わない。`tools/e2e/lib/plan.mjs` の判定は、停止があり `expectStop` が無い場合は不合格とする。よって登録だけの PR は CI で止まり、自動マージされない。ただし製品の Channel 5 の既定表示（Sampler 風の代替画面）が、停止（終了コード 134）に変わる。これを避けるため、登録は未対応 import の補完と同じ変更で入れる。
- `tools/harness-v2/format-pr-body.sh` の 10 行目は、今も `Closes #%s` を無条件に出す（保護領域のため作業者は変えられない）。この PR はマージしない。
- 製品変更は今回の試行では行わない。次の一手は「次に切り出す作業」の 0（呼ばれる import の計測）。計測は CI の E2E か専用ジョブで行う。

## 試行 217（現行 HEAD `a3f5f830`、基点 `origin/main` `b9629f5f`、2026-12-16）で確かめたこと

- 再計測（`tools/plugin-layout/import-gap.mjs`、実物 3 本）: FLEX_x64 576 件中 23、engine_x64 338 件中 90、engineV2_x64 342 件中 92。前の記録と一致する。一意な (dll, API) の組は 112 である。
- 112 組のどれにも `ss_imp_<API>` の定義が無い（`lift/runtime/*.c` を検索して確認）。よって step 1 は、行を足すだけの配線では済まず、全件に新しい関数（意味論）が要る。`wrp1-held-imports.txt`（#1742）のような「定義はあるが行が無い」組は 0 件である。
- 組の状態一覧を `lift/harness/seeds/flex-held-imports.txt` に置いた（前例と同じ書式。直接呼び出しあり 100 組、呼び出しなし 12 組、序数 2 組）。`lift/crates/ss-build/tests/wrp1_imports.rs` の `the_flex_held_pairs_are_unwired_and_have_no_wall` が、各組が配線表に無いこと、および `ss_imp_<API>` が未定義であることを検査する。検査が効くことは、`ss_imp_GetDlgItem` を一時的に定義して失敗することを確かめ、すぐ戻して確認した。
- 登録（`lift/plugins/flex/plugin.tsv`）は本試行でも行っていない。未配線の import を呼んだ時点で停止するため（前の節）。
- 製品の実行パスは変えていない。追加は統合テストと種データだけで、どのビルド段も `flex-held-imports.txt` を読まない。
- 次の分解の入力: step 1 の作業量は `flex-held-imports.txt` の直接呼び出しあり 100 組である。DLL 別（`engine_x64`・`engineV2_x64` が大半、本体は 23 組中 14 組が直接呼び出し）と API 群（opengl32 即時モード、user32 ウィンドウ、kernel32、ole32 など）に分けて切り出す。どの組が実行で呼ばれるかは step 0 の計測で決まる。

## 試行 230（基点 `origin/main` `5217f030`、ブランチ HEAD `a2f56f40`、2026-12-16）で確かめたこと

- 製品差分は作っていない。登録・補完・配置はいずれも未着手で、この試行でも #1599 は完了しない。
- 再確認（現行 HEAD で実測）: `lift/plugins/flex/` は無い。`lift/harness/b2d2/modules.tsv` と `lift/crates/ss-build/src/` に FLEX の語は無い。`ci/extract-dlls.tsv` の FLEX 行は本体 1 行（143 行目）だけ。`lift/runtime/ss_opengl.c` の `ss_imp_` は 12 件。
- 未対応 import の一覧 `lift/harness/seeds/flex-held-imports.txt` は 112 組（直接呼び出しあり 100・呼び出しなし 12）。opengl32 の 28 組はすべて「直接呼び出しあり」である。
- 登録の仕組み（`lift/crates/ss-build/src/plugins.rs`）: `read_rows_from`（544 行付近）が `plugin_folders(dir)` で `lift/plugins/<folder>/plugin.tsv` を走査して読むため、登録用の一覧ファイルは無い。`lift/plugins/flex/plugin.tsv` を置いた時点で FLEX は登録される。したがって登録は補完と同じ変更で入れる必要がある（前の節の回帰の理由）。
- E2E の印: `builtin-generators-flex-flex-x64.mjs` は `expectFail: '#1953'`（`INSERT_MARK`）。前の記録の `#1535` は閉鎖済み。

## 試行 236（現行 HEAD `47e2b450`、2026-12-17）で確かめたこと

- 現行 HEAD の再現: `lift/plugins/flex/` は無い。`grep -ril flex` の該当は `lift/runtime/ss_opengl.c` だけ（`lift/crates/ss-build/src`・`lift/plugins`・`lift/harness/b2d2` には無い）。`ss_opengl.c` の `ss_imp_` は 12 件。
- 訂正（前の節の「`ss_import_stop` で abort する」は現行コードで成り立たない）:
  - `lift/runtime/ss_runtime.h:135` の `ss_import_stop` は定義だけで、呼び出し元が `lift/` 配下に無い（`grep -rn ss_import_stop lift/ --exclude-dir=target --exclude-dir=out-app`）。よって `fle: import <dll> is not modeled` は現行の実行経路では出ない。
  - C モードの生成では、`c_imp` に行の無い直接呼び出しは `lift/crates/ss-wasmgen/src/lower.rs` の `call_indirect` が `Err("import {key} is not modelled by the C runtime")` を返す。`lift/crates/ss-wasmgen/src/lib.rs` の dry lowering（1455 行付近の `Err(e)` 分岐）は、その関数の `f.err` と `f.direct` に理由を残す。つまり未対応 import の影響は、ビルド時にその関数を wasm 化から外すこととして現れる。
  - 実行時に未解決の関数へ入った場合の停止は、読んだ範囲では `lift/runtime/ss_dispatch.h` の `ss_dispatch_miss`（→ `ss_win_try_thunk` → `ss_interp_call` → `ss_dispatch_stop`）である。`ss_dispatch_stop`（125 行）は呼び出し元の戻り番地を表示する。IAT スロットの中身が未解決のときどの値になるかは未追跡（`lift/runtime/ss_load.c`・`ss_modules.c` を読んでいない）。
- 結論: 「登録だけでは回帰する」は根拠が未検証である。登録の可否は step 0 の計測で決める。
- step 0 の計測点（訂正後）: (a) ビルド時は `lower.rs` の `call_indirect` が返す `not modelled` の `Err` を、関数ごとに `lib.rs` の dry lowering から集計する（どの組がどの関数の wasm 化を外したか）。(b) 実行時は `ss_dispatch_stop` の呼び出しと、その戻り番地（`caller`）を記録する。`ss_import_stop` へのログ追加は計測点として無効。
- 計測の実行環境（確認済み）: `lift/target/release/ss-build` があり、`lift/out-app/` には `host`・`host-extra`・`hyb`・`obj-cache`・`plugins` がある。`lift/out-app/xmod` とバンドルは無い。`/usr/bin/chromium` は存在する。エンジン本体のビルドと、バンドル、Channel 5 の再生を続けて行う計測は、残り時間（約 45 分）では完了できない。CI 上の専用ジョブとして切り出す。
- 本試行では製品コードを変えていない。登録・補完・配置は行っていない（理由は上の未検証の訂正。登録を入れる前に計測が必要）。

## 次に切り出す作業（PM の分解の入力）

0. **先行: 呼ばれる import の計測**（最初に切る Issue。ほかの 1〜4 はこの結果を待つ）。計測専用の一時ブランチ（マージしない）で次を行う。(a) FLEX の本体と補助 2 本を登録した engine を作る。(b) 未対応 import の停止を「名前を記録して既定値を返す」に差し替える。製品に環境変数・`#ifdef`・URL パラメータは足さない。(c) Channel 5（808 Astronomic）を再生し、呼ばれた `(DLL, API)` の一覧を `pm-work/findings/` へ書く。このブランチのコードは計測後に捨てる。所要の目安（試行 155 の記録、未再計測）は engine 約 16〜21 分・bundle 約 12 分・plugin-run 約 4 分で、1 試行の時間枠（約 45 分）に収まらない。CI 上の専用ジョブとして切り出すのが第一候補。
   - 試行 241（`origin/main` `7e77a1cd`、ブランチ `a4ccf07b`）で再確認した、まだ未確定の分岐: 未配線 import を静的に呼ぶ関数は、`lift/crates/ss-wasmgen/src/lower.rs` の `call_indirect`（1979 行）と `TailImport`（8129 行）が C モードで `Err("import … is not modelled by the C runtime")` を返し、`lift/crates/ss-wasmgen/src/lib.rs` の dry lowering が `f.err` に残す（wasm 化されない）。実行時の未解決間接呼び出しは `lift/runtime/ss_dispatch.h` の `ss_dispatch_miss`（164 行）が、`ss_win_try_thunk`、`ss_vmap_is_exec_image` が真のときだけ `ss_interp_call`、残りは `ss_dispatch_stop`（abort）の順に扱う。未確定は、未配線 import を含む関数が実行時にどの経路へ入るか（ss-interp へ落ちるか、abort するか）である。`lift/runtime/*.c` に IAT スロットへの書き込みは見つからなかった（`iat` の語は `ss_env.c` のみ）。`ss_import_stop` は依然として呼び出し元が無い（`grep -rn ss_import_stop lift --exclude-dir=target --exclude-dir=out-app`）。この 1 点が計測で決まるまで、登録を補完より先に入れてよいかは判断できない。
1a. **先行: 描画サブシステム**（1 の前提。L 相当）。`ss_opengl.c` の「次の段階」を実装する。即時モードの頂点記録と三角形のラスタ化、テクスチャ、行列スタック、ブレンドとシザーを、窓の表面へ出す。出力経路は既存の `ss_raster.c`・`ss_desk.c`・`app/src/engine/desk-gl.ts` を使い、ピクセルを JS と WASM の境界へコピーしない（`L-107`）。描画の性能（P2）と起動時間（P1）への影響を CI の計測で確かめる。
1. **ランタイムの未対応 import の補完**（最大。補助 2 本の 90／92 件）。1a の後、0 の一覧に載った import だけを対象にする。分け方の案は次のとおり。
   - opengl32 28 件: GL の即時モード（`glBegin`・`glEnd`・`glVertex2f`・`glColor4f` など）と `wglGetProcAddress`、描画先のウィンドウサーフェス。
   - user32・kernel32・shell32 など: ウィンドウ・メニュー・ダイアログ・タイマー・ファイル操作。
   - dbghelp・winmm・version など: 実行で呼ばれるかを先に確かめ、呼ばれないなら対象から外す。
   - 行と `ss_imp_<API>` の定義は同時に入れる（`lift/crates/ss-build/tests/wrp1_imports.rs` が一致を検査する）。
2. **登録と補助配置**（M）。`lift/plugins/flex/plugin.tsv`（本体 1 行と補助 2 行。補助の置き場は上の案）。抽出の行は `plugin.tsv` から生成されるため `ci/extract-dlls.tsv` へ手で足さない。`plugins.rs` の第 2 波の集合の定義と `tools/plugin-layout/wave2-plugins.mjs` の `FIRST_WAVE` の扱いを確かめ、件数と試験の固定値を再計算する。**1 の補完と同じ変更で入れる**（登録だけでは回帰する）。
3. **FLEX_x64.dll の UI 系 import**（ole32 4 を含む。直接呼び出しのある 14 件と、参照なしの 9 件を分ける）。1・2 とは別の Issue に分ける。
4. **E2E の有効化**（`expectFail: '#1953'` の解除。解除には Plugin database への配置が前提で、登録は手順 2 の `lift/plugins/flex/plugin.tsv` の追加で行われる）。1〜3 が通った後にだけ行う。Channel 5（808 Astronomic）の非無音出力、クラッシュ 0、アンダーラン 0 を確かめる。

## 既知の制約（ハーネス側。作業者は変えられない）

- `spec/plugin-import-gap.test.mjs`・`spec/getproc-probes.test.mjs`・`spec/import-refs.test.mjs` は単体で通るが、CI の実行一覧（`spec/workflow.test.sh`）に入っていない。一覧は自己採点対象（`guard/judge.sh` が外部の信頼済みツリーでの判定時に変更を拒否する）なので、この PR から足すと拒否される。配線は PM／ハーネスの判断に任せる。
- `getproc-probes.mjs` の spec の固定 VA は GNU objdump 2.46 の出力に依存する。

## 他の文書からの記録（未再確認）

- `preBootBytes` は FLEX の分（+21.4 MB）を足すと上限 330,000,000 を超える（`pm-work/findings/opengl-bridge.md`）。プラグインごとの遅延 `xmod/*.wasm` と FLEX の遅延 VFS（L-127）で扱う。
- イメージ領域: 第 2 波（159 本）と FLEX は同時に入らない（約 18.6 MB 超え）。`GLOBAL_BASE` は変えない。

## 再現の手順

- 静的確認（引数は DLL のパス）:
  - `node tools/plugin-layout/import-gap.mjs <file.dll>...`（件数は標準エラー、行は標準出力）
  - `node tools/plugin-layout/import-refs.mjs <file.dll>...`
  - `node tools/plugin-layout/getproc-probes.mjs <file.dll>...`
- 回帰テスト:
  - `node spec/plugin-import-gap.test.mjs`（合成 PE）
  - `node spec/getproc-probes.test.mjs`（合成入力。FLEX の実物が `lift/out-app/host-extra/` にあるときだけ実物も確かめる）
  - `node spec/import-refs.test.mjs`（同上）
