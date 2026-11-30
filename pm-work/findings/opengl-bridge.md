# OpenGL の橋渡しの見込み(Issue #1554 ①)

## 観測の出所

- 補助 2 本は `lift/out-app/host-extra/plugins/Plugins/Fruity/Generators/FLEX/` の実物を読んだ。sha256 は `inputs/plugin-classes.tsv` の行 135・136 と一致する(engine_x64.dll `a45f66f3…572a`・5,673,984 B、engineV2_x64.dll `e4755e14…0c86`・8,119,808 B)。
- import の関数名は `objdump -p`(binutils)の import 表で取った。`fe-pe pe-info` は DLL 名までしか出さないため、関数名はこのツールで補った。
- 両補助 DLL の import は、opengl32・d3d9・dwmapi・WindowsCodecs の関数の並びが同じである(engine_x64.dll と engineV2_x64.dll)。opengl32 は両方とも 36 関数。
- 本体 `FLEX_x64.dll` の import は見ていない(本体の行は、この Issue の範囲から外した。`pm-work/findings/flex-rows-1554.md`)。

## 関数の表

「WebGL2 での対応」の意味: **対応** = WebGL2 に同じ呼び出しがある。**要の変換** = WebGL2 に同じ効果の呼び出しが無い、または引数・状態の変換が要るので、runtime が状態を持って写す。**無し** = WebGL2 に相当が無いので、runtime が C で処理する。「段」の**済**は ② で runtime に入れ、import の行を `lift/harness/seeds/ship6-imports.txt` の末尾に足したもの。**後**は次以降ステップ。

両 DLL の import 表に在る。どの関数を FLEX の engine が実際に呼ぶかは、こステップ階では未確認(実行の観測で確かめる)。

| 関数 | DLL | WebGL2 での対応 | 橋渡しの方法 | 段 |
| --- | --- | --- | --- | --- |
| glBegin | opengl32.dll | 要の変換 | 即時モードの頂点を runtime の頂点列に溜め、glEnd で三角形・線に展開してウィンドウサーフェスに描く(WebGL2 に即時モードは無い) | 後 |
| glEnd | opengl32.dll | 要の変換 | 溜めた頂点列を描いて閉じる(同上) | 後 |
| glVertex2f | opengl32.dll | 要の変換 | 頂点の (x, y) を現在の頂点列に積む(X[0], X[1] から読む) | 後 |
| glVertex2i | opengl32.dll | 要の変換 | 頂点の (x, y) を整数で積む | 後 |
| glColor4f | opengl32.dll | 要の変換 | 現在の色(float)をコンテキストの状態に持つ | 後 |
| glColor4b | opengl32.dll | 要の変換 | 現在の色を符号付き byte から 1/127 で正規化して持つ | 後 |
| glTexCoord2f | opengl32.dll | 要の変換 | 現在のテクスチャ座標を持ち、頂点に積む | 後 |
| glMatrixMode | opengl32.dll | 要の変換 | 行列スタックの選択を runtime が持つ(WebGL2 に固定機能の行列は無い) | 後 |
| glLoadIdentity | opengl32.dll | 要の変換 | 選んだ行列を単位行列にする(runtime の行列) | 後 |
| glOrtho | opengl32.dll | 要の変換 | 正射影行列を runtime で作り、頂点の変換に使う | 後 |
| glViewport | opengl32.dll | 対応 | gl.viewport に対応。ウィンドウサーフェスの中のコピー先として runtime が持つ | 済 |
| glScissor | opengl32.dll | 対応 | gl.scissor に対応 | 後 |
| glEnable | opengl32.dll | 対応 | gl.enable に対応(GL_BLEND・GL_SCISSOR_TEST・GL_DEPTH_TEST)。GL_TEXTURE_2D は WebGL2 に無いので、呼ばれたら要の変換として扱う | 後 |
| glDisable | opengl32.dll | 対応 | gl.disable に対応(同上) | 後 |
| glBlendFunc | opengl32.dll | 対応 | gl.blendFunc に対応(enum の一部) | 後 |
| glDepthFunc | opengl32.dll | 対応 | gl.depthFunc に対応 | 後 |
| glClear | opengl32.dll | 対応 | gl.clear に対応。ビットの検査は ② で入れた(GL_INVALID_VALUE)。ウィンドウサーフェスを消す描画は後続ステップ階 | 済 |
| glClearColor | opengl32.dll | 対応 | gl.clearColor に対応。値は [0, 1] に丸める | 済 |
| glClearDepth | opengl32.dll | 対応 | gl.clearDepth に対応 | 後 |
| glShadeModel | opengl32.dll | 無し | 固定機能の陰影の方式で、WebGL2 に無い。状態だけ持ち、描画には使わない | 後 |
| glHint | opengl32.dll | 無し | 実装の選択の既定。WebGL2 の hint は導関数だけ。状態だけ持つ | 後 |
| glLineWidth | opengl32.dll | 要の変換 | WebGL2 の lineWidth は 1 のみ。太い線は runtime が三角形で描く | 後 |
| glTexImage2D | opengl32.dll | 対応 | gl.texImage2D に対応 | 後 |
| glTexSubImage2D | opengl32.dll | 対応 | gl.texSubImage2D に対応 | 後 |
| glTexParameteri | opengl32.dll | 対応 | gl.texParameteri に対応 | 後 |
| glPixelStorei | opengl32.dll | 対応 | gl.pixelStorei に対応(UNPACK_ALIGNMENT など) | 後 |
| glGenTextures | opengl32.dll | 対応 | gl.createTexture に対応。名前の表は runtime が持つ | 後 |
| glBindTexture | opengl32.dll | 対応 | gl.bindTexture に対応(GL_TEXTURE_2D だけ) | 後 |
| glDeleteTextures | opengl32.dll | 対応 | gl.deleteTexture に対応 | 後 |
| glGetString | opengl32.dll | 対応 | runtime の固定の文字列を返す(GL_VENDOR・GL_RENDERER・GL_VERSION・GL_EXTENSIONS)。コンテキストが無いと NULL | 済 |
| glGetError | opengl32.dll | 対応 | 最初の誤りのフラグを返して消す(GL_INVALID_ENUM・GL_INVALID_VALUE)。両 DLL の import 表には無い(②の候補として登録した) | 済 |
| glGetIntegerv | opengl32.dll | 要の変換 | gl.getParameter の数値。runtime の状態から答える | 後 |
| wglCreateContext | opengl32.dll | 要の変換 | コンテキストの表を runtime が持ち、ハンドルを返す。画素の形式の無い DC は NULL | 済 |
| wglMakeCurrent | opengl32.dll | 要の変換 | 現在のコンテキストを runtime が切り替える。hglrc が NULL なら解除 | 済 |
| wglGetCurrentContext | opengl32.dll | 要の変換 | 現在のコンテキストのハンドル(無ければ 0) | 済 |
| wglDeleteContext | opengl32.dll | 要の変換 | コンテキストの表から外す。現在のコンテキストなら解除する | 済 |
| wglGetProcAddress | opengl32.dll | 要の変換 | 拡張の関数の名前から擬似のアドレスを返す。表に無い名前は NULL | 後 |
| ChoosePixelFormat | gdi32.dll | 無し | runtime が固定の画素の形式(番号 1: RGBA・32 ビット色・ダブルバッファ・深度 24)を返す | 済 |
| SetPixelFormat | gdi32.dll | 無し | DC に形式を一度だけ記録する(同じ DC への二度目は FALSE) | 済 |
| SwapBuffers | gdi32.dll | 要の変換 | ウィンドウサーフェスを既存の表示の経路に出す(WebGL2 の入れ替えは無く、canvas の合成で足りる)。②では形式の検査のみ | 済 |
| Direct3DCreate9 | d3d9.dll | 無し | Direct3D の無い環境として戻り値 0 を返す。FLEX が呼ぶかは未確認 | 後 |
| DwmFlush | dwmapi.dll | 対応 | 既存の仮想 DWM(fle_dwm.c・fle_thread.c)。行は TABLE に既に在る | 既存 |
| WICConvertBitmapSource | WindowsCodecs.dll | 無し | 画素の形式の変換を runtime の C で行う。FLEX が呼ぶかは未確認 | 後 |

表の数(43 行): 対応 19、要の変換 18、無し 6。内訳は、両 DLL の import 表の opengl32 の 36 関数、gdi32 の 3 関数、d3d9・dwmapi・WindowsCodecs の 3 関数に、② の候補の glGetError(import 表に無い)を 1 行足したもの。段「済」は 12 行(② の関数。runtime/fle_opengl.c の 12 関数)。

## 設計の選択: (a) runtime が GL の呼び出しを受け、ウィンドウサーフェスに描く

依頼者の方針(描画は engine の描画の呼び出しとして canvas に出す。ページが画を独自に描かない)に合う案として、(a) を選ぶ。

- 呼び出しの扱い: opengl32 の関数は runtime(`lift/runtime/fle_opengl.c`)が受け、コンテキストごとの GL の状態を持つ。描画の命令は、その DC が属するウィンドウサーフェス(`fle_raster.c` の面)に書く。
- 表示: ウィンドウサーフェスは既存の経路で出る(`fle_desk.c` の合成、または `fle_desk_scene` と `app/src/engine/desk-gl.ts` のウィンドウごとのテクスチャ)。ページは、ウィンドウサーフェスを他のウィンドウと同じに表示するだけで、FLEX の画を描く経路を持たない。
- テスト: 描画の結果は画素の値として C のテストで確かめられる(`lift/crates/fe-lift/tests/opengl_bridge.rs` の形)。

選ばなかった案:

- (b) 命令の列を Worker の WebGL2 へ渡し、そこで実行する。実行環境が増え、ページ側で GL の解釈を持つことになる。テストを、この機械の中で行えない。
- (c) ウィンドウサーフェスを経ずに runtime の中で描き、別の画を作る。ウィンドウ一覧示の経路を二重に持つことになり、(a) の利点(既存のウィンドウの経路を使う)が無くなる。

(a) の危険: 固定機能の描画を runtime の C で行うので、1 フレームの CPU の負担が増える。P2(120 fps)は、FLEX の画を描き始めた段で測る。

## イメージ領域(計測の結果)

最初の見積もり(残り 21.9 MB で入らない)は誤りだった。その数字は `plugins.rs` のテスト(`the_second_wave_is_160_dlls_and_fits_the_image_area`)が仮定する**第 2 波 159 本を含む構成**の値である。実際の build の配置は `lift/plugins` の行だけで決まり、第 2 波は含まれない(`lift/out-app/plugins/modules.tsv` は 33 行)。

- **実際の build(FLEX を含む)**: 補助 engine_x64.dll の基底は 0x124a0000、engineV2_x64.dll は 0x13e40000、本体 FLEX_x64.dll は 0x14630000。末尾は 0x14B40000 で、`GLOBAL_BASE` 0x3AFD0000 まで約 609 MiB の余裕がある。`fe-build engine` の plugins ステップは 0.1 秒で通った。
- **第 2 波を含む構成**: 整列後の SizeOfImage の合計は 789,905,408 B で、Balance の基底から `GLOBAL_BASE` までの 786,432,000 B を **18,612,224 B 超える**(テストの出力: `the plugins end at 0x3c190000, past GLOBAL_BASE 0x3afd0000`)。補助 2 本だけでも 13,303,808 B 超える。FLEX を入れると、第 2 波は入らなくなる。

## 受け入れの連鎖(この変更: ①・② のみ。FLEX の行は無い。2026-11-29 00:49〜02:36 UTC。runner の値。nproc 4。loadavg 起動時 2.79 1.63 1.46)

- `npm run build --prefix app`・`cargo build --release --locked`: 通る。
- `cargo test -p fe-lift --test opengl_bridge`: `test result: ok. 2 passed`。red は、`fle_opengl.c` を外した時に `test result: FAILED. 0 passed; 2 failed`(`clang: error: no such file or directory: …/runtime/fle_opengl.c`)。
- `cargo test -p fe-lift --test wall_ia2`: `test result: ok. 25 passed`(ship6 の順序のテストを含む)。
- `cargo test -p fe-build`: 32 件通る、2 件落ちる。`plugins::tests::the_sytrus_data_rows_are_the_ones_the_seed_table_had`(left 158、right 109)と `plugins::tests::the_second_wave_with_its_data_fits_the_limits`(`the guest path is not unique`)。どちらも `lift/plugins/` の Data(main の fruity-convolver・fruity-love-philter の data.tsv)に依る。この変更は `lift/plugins`・`lift/crates/fe-build/src` に触れていない。受け入れの式には入っていない。
- `node tools/place-plugin-dlls.mjs`: `{"placed":0,"present":191,"missing":0,"mismatch":0}`。
- `fe-build engine`: 完走(exit 0)。00:49〜02:05 UTC(76 分)。hybrid 2,167.0 s。イメージ領域の超過では止まらなかった(FLEX が無いため)。
- `fe-build bundle`: 完走(exit 0。02:05〜02:32)。
- 起動確認 `boot-bundle.mjs`: `state` engine-idle、`standIn` false、`error` null、`elapsedMs` 15,328(20,000 以下。通る)。
- 流れ A〜D `welcome-flow.mjs`: **通る**。4 本とも `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true、B と D は `welcomeClosed` true。`elapsedMs` 14,205〜14,490、`preBootBytes` 323,738,154(上限 330,000,000 以下)。`imageReadsAfterIdle` は全て空。
- `npm test --prefix app`: 通る(80 files passed、1 skipped。1,493 tests passed、10 skipped)。

判定: 受け入れの式は通った(受理)。FLEX は、この build に入っていないので、既定の曲で FLEX は読まれない。FLEX の `plugin-run` の確認は、この Issue では行わない(範囲の外)。

## 前回の受け入れの連鎖(③ を含む build。2026-11-28 20:19〜22:20 UTC。runner の値。nproc 4。FLEX の行は、この Issue の変更から外した)

- `npm run build --prefix app`・`cargo build --release --locked`: 通る。
- `cargo test -p fe-lift --test opengl_bridge`: `test result: ok. 2 passed`。先に red を確認した(`fle_opengl.c` を外すと `test result: FAILED. 0 passed; 2 failed`。`clang: error: no such file or directory: …/runtime/fle_opengl.c`)。
- `cargo test -p fe-build`: 34 件通る(`the_second_wave_is_160_dlls_and_fits_the_image_area` を含む)。
- `node tools/place-plugin-dlls.mjs`: `{"placed":3,"present":131,"missing":0,"mismatch":0}`。
- `fe-build engine`: 完走(exit 0)。段の時間は stage compile 681 s、hybrid 2,642 s、合計 約 89 分。イメージ領域の超過では止まらなかった。
- `fe-build bundle`: 完走(exit 0。27 分)。
- 起動確認 `boot-bundle.mjs`: `state` engine-idle、`standIn` false、`error` null、`elapsedMs` 16,443(20,000 以下。通る)。
- 流れ A〜D `welcome-flow.mjs`: **落ちる**。4 本とも `error` "state exited"、`trapped` true、`opened` true、`welcomeClosed` true、`preBootBytes` 332,566,348(上限 330,000,000 を超える)。既定の曲を開くと、FLEX の本体の読みの後に engine が止まる。
- `npm test --prefix app`: 通る(79 files passed、1 skipped。1,491 tests passed、10 skipped)。

判定: 流れ A〜D で **差し戻し**。最終の目標(既定の曲を開いても止まらない)は達成していない。

## 既定の曲で止まる原因(停止の記録。flow D。③ を含む build の記録)

`tools/smoke/welcome-flow.mjs` は engine の標準エラーの行を結果に出さない。作業者は、その `lines`(末尾 30 行)を出すための一時の複製(`tools/smoke/.tmp-welcome-dbg.mjs`。終わって消した)で、流れ A〜D を回した。flow D の停止の行(抜粋。runner の値):

```
[err] fle: warn: RegCreateKeyExW: empty component in "Software\Image-Line\Shared\Plugins\FLEX\" (caller 0x147669f4)
[err] missing-path: GetFileAttributesW 2 "C:\Program Files\Image-Line\FL Studio 21\Shared\Engine_x64.dll"
[err] fle: regs R[0]=0x63736d65 R[1]=0x0 … R[15]=0x0
[err] fle: indirect call to 0x2eff483e2eff483e is not a known function entry (caller ?, near ?)
```

- 読み取り:
  - 直前の RegCreateKeyExW の警告は、末尾の `\` を落として作成する(`fle_reg.c` の決め)ため、失敗ではない。原因ではない。
  - PM の仮説(NULL の関数ポインタ)とは違う。呼んだ先は 0 ではなく、4 バイトの繰り返し `0x2eff483e` の値(関数アドレスではない。メモリ破損の型。#260 のバッチと同じ型)。
  - `R[0]=0x63736d65`(`csm` の並び)は、C++ 例外の経路の疑い(推定)。
  - `imageReadsAfterIdle` は、本体 `generators.flex.flex_x64.14630000.dll` と `.wasm` だけ。補助 2 本は既定の曲の後に読まれていない。FLEX は `Shared\Engine_x64.dll` の存在を確かめて(無い)、補助を読まずに、例外の経路へ進む。
  - `Shared\Engine_x64.dll` は、インストーラの目録(`inputs/fl-installer-files.tsv`)に無い。実の FL では、この探索の後にどこへ進むかは、こステップ階では未確認。
  - `caller ?` と `near ?`: リターンアドレスを関数名に写せない。
- 補助 2 本を入れても止まりは消えなかった(③ の build に補助 2 本は入っていた)。「補助が読めれば消える」の見込みは、この観測では支持されない。

## FLEX の plugin-run の確認(受け入れの外。③ を含む build の記録)

`node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "FLEX" --scene c`: **確認できない**。`no effect plug-in named "FLEX"`(tools/plugin-run は effects.* の本体だけを名前で解決する。インストゥルメントの解決は #1553 で、main に直しが無い)。

## 段の状態(3 回目の試行。PM の決定による範囲)

- ① 済: この表と設計の選択。
- ② 済: `lift/runtime/fle_opengl.c`・`.h`、試験 `lift/crates/fe-lift/tests/opengl_bridge.rs`、`lift/harness/seeds/ship6-imports.txt` の 12 行(gdi32 の 3 関数、opengl32 の 9 関数)、`wall_ia2.rs` の順序のテストの直し、`engine.txt` の plan(rt 92・total 165)。テストは、`fle_opengl.c` を外すと red(`clang failed`)、入れると green。
- ③ 外した: FLEX の行(`lift/plugins/flex/plugin.tsv`・`ci/extract-dlls.tsv` の補助 2 行・`inputs/plugin-image-sizes.tsv` の 2 行・`FIRST_WAVE` の FLEX・`plugins.rs` の件数と試験)。差分は `pm-work/findings/flex-rows-1554.md` に残した。この Issue の build には FLEX が入らない。
- 受け入れ: 式の全項目が通った(上の「受け入れの連鎖」)。

## 残りの課題(FLEX の Issue が受け持つ)

1. 既定の曲で止まる原因(上の停止の記録。③ の build で観測): リターンアドレスを関数名に写す(`caller ?`)ことと、`Shared\Engine_x64.dll` が無い時の FLEX の経路を確かめる。NULL の関数ポインタという仮説は、この記録では当たらない。
2. `preBootBytes` は、FLEX の分(+21.4 MB)を足すと上限 330,000,000 を超える。FLEX の Issue が、プラグインごとの lazy の wasm(#1558)で扱う。
3. イメージ領域: 第 2 波と FLEX は同時に入らない(18,612,224 B 超え)。解くのは別の Issue(`GLOBAL_BASE` は変えていない)。
