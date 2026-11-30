# PR #1555 の P2 悪化の所見: runtime の変更の二分（R1）

Issue #1561 の所見。測定のみ。main には、この所見だけを commit する。PR #1555 は閉じない・触らない・マージしない。PR の差分・変種の作業ツリー・patch は commit していない。

## 1. 対象

- PRHEAD: dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc（作業の最初に `git fetch origin pull/1555/head` で確かめた。指示の値と同じ）
- MAINSHA: b0b5c90907d003a11b4170ba02fdc44e1d4673d4（作業の開始時の HEAD）
- MERGEBASE: 332cbd66ab0639a1157489b5e003896adc62d320（`git merge-base` の結果。指示と同じ）
- 取り込み: `git merge --no-commit --no-ff` の結果。`git diff --cached --name-only` は、PR の差分の 61 件と同じ集合だった。
- 作業の時刻（UTC）: 開始 22:42:40（2026-11-28）。PR の engine の 3 回目 23:21–00:15。PR の bundle 00:15–00:42。PR の起動 00:44。変種 R1 の engine 00:45–01:39。R1 の bundle 01:39–02:05。P2 の A/B 02:06–02:13。P3 の A/B 02:13–02:29。R1 の起動 02:29。
- PR の engine.wasm の sha256: 1d36b1fc62a741bfb27e4e615e32db9eeb584685ae296a24edb76b36db557f38
- 表の読み方: `tools/ab/run.mjs` の出力で、`base` は A（PR の bundle）、`changed` は B（変種 R1 の bundle）。app は両方とも PR の `app/`（dist）。

## 2. 変種の表

| 変種 | 戻したファイルとハンク | engine.wasm の sha256 | `fe-build engine` の時間 | minWindowFps（A → B の中央値） | presentedPerSec（B の中央値） | inputToPresentMsP50（B の中央値） | inputToPresentMsP95（B の中央値） | 戻ったか |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A（PR） | 戻さない | 1d36b1fc…（上の値） | 約 54 分（stage の合計 約 3234 s） | — | — | — | — | — |
| R1 | 下の 4 節 | 54dbf2d09ae3f2a9413bd5315676efb0fe8333805cdd6fc924fb9f5edf23ce2c（PR と違う） | 約 54 分（stage の合計 約 3216 s） | 6.18 → 5.97 | 6.84 | 206.55 | 283.21 | **否**（B の中央値 5.97。基準の 10 に届かない。A と同じ水準） |
| R2a | 未測定（R1 で戻らなかったので、R2a の条件に入らない） | — | — | — | — | — | — | — |
| R2b | 未測定（時間切れ。engine と bundle で約 80 分かかり、4 時間 30 分の期限 03:12 UTC に入らない） | — | — | — | — | — | — | — |

R1 の bundle は PR の bundle と、manifest の sha256 が 33 件違う（プラグインの wasm。`effects.*`・`generators.*`・`plugin-manager.*` など）。R1 の変更は bundle に入っている。

stage の時間（`fe-build engine`。PR は 3 回目の成功の run。R1 も同じ条件）:
- PR: plugins 0.2 s・lists 176.9 s・blend2d-compile 25.7 s・gen 107.3 s・compile 521.0 s・compile-extra 30.1 s・hybrid-n0 732.6 s・link 478.9 s・wasm-opt 95.1 s・hybrid 1066.2 s
- R1: plugins 0.2 s・lists 179.6 s・blend2d-compile 27.5 s・gen 113.4 s・compile 516.6 s・compile-extra 30.0 s・hybrid-n0 727.0 s・link 478.7 s・wasm-opt 95.9 s・hybrid 1047.1 s

`fe-build bundle` は、PR が 27 分（00:15:41→00:42:32）、R1 が 27 分（01:39:06→02:05:40）。

## 3. 数値

### 3.1 P2（1000 Hz の入力。30 秒・3 回。A と B を交互に測った）

| run | A minWindowFps | A presentedPerSec | A inputToPresentMsP50 | A inputToPresentMsP95 | B minWindowFps | B presentedPerSec | B inputToPresentMsP50 | B inputToPresentMsP95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 6.63 | 7.16 | 198.445 | 271.615 | 5.89 | 6.84 | 206.55 | 283.21 |
| 2 | 5.52 | 6.51 | 211.14 | 291.27 | 5.97 | 6.75 | 207.285 | 284.82 |
| 3 | 6.18 | 7.03 | 200.385 | 274.895 | 6.00 | 6.99 | 203.67 | 279.275 |
| 中央値 | **6.18** | 7.03 | 200.385 | 274.895 | **5.97** | 6.84 | 206.55 | 283.21 |

- inputDropped は、全 run で 0（A も B も）。error は全 run で null。inputRateOk は全 run で true。
- ツールの関門（`tools/ab/gates.mjs`）: minWindowFps（B の中央値 5.97 ≥ A の中央値 6.18 × 0.90 = 5.56）は合。inputToPresentMsP95（B の中央値 283.21 ≤ A の中央値 274.895 × 1.20 = 329.9）は合。`pass` は true。
- 読み方: B（R1 を戻した版）は A（PR）と同じ水準。A と B の差（−0.21 fps）は、A の run の揺れ（5.52〜6.63）の中に収まる。R1 を戻しても、最低 fps は戻らない。
- 生の結果: `lift/out-app/ab/p2-base-*.json`・`p2-changed-*.json`（git の管理外）。

### 3.2 P3（音声。--play 1・--hz 1000・--sound。3 回）

| run | A underrunDelta | A last60sUnderruns | A nonSilentDelta | A pcmRepeat8192 | B underrunDelta | B last60sUnderruns | B nonSilentDelta | B pcmRepeat8192 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0 | 0 | 1150 | 0 | 0 | 0 | 1150 | 0 |
| 2 | 0 | 0 | 1150 | 0 | 0 | 0 | 1150 | 0 |
| 3 | 0 | 0 | 1150 | 0 | 0 | 0 | 1150 | 0 |
| 中央値 | 0 | 0 | 1150 | 0 | 0 | 0 | 1150 | 0 |

- 関門: error は全 run で null。playing・inputRateOk は全 run で true。nonSilentDelta は全 run で 1150（> 0）。pcmRepeat8192 は全 run で 0。underrunDelta と last60sUnderruns の B の中央値 0 ≤ A の最大 0 + 4 は合。`pass` は true。
- 生の結果: `lift/out-app/ab/p3-base-*.json`・`p3-changed-*.json`。

### 3.3 起動（`tools/boot-check/boot-bundle.mjs`。cold 1 回と warm 3 回）

| bundle | bootMs（elapsedMs。warm の中央値） | warm の 3 回 | coldMs | error | standIn | state |
| --- | --- | --- | --- | --- | --- | --- |
| A（PR） | 13549 | 13428・13563・13549 | 15605 | null | false | engine-idle |
| B（R1） | 13459 | 13459・13457・13578 | 13282 | null | false | engine-idle |

- P1（10 秒以内）には、どちらも届かない（この runner の値）。#1557 の所見の PR の値（11,389 ms）は別の runner の値で、直接は比べない。

## 4. ハンクの割り当て（R1）

作業ツリーの戻し（PR の差分を、基準の版へ戻したもの）:

- ファイル単位（`git checkout 332cbd66… -- <path>`）: `lift/runtime/fle_thread.c`（(a)・(b)・(c)・(d) をすべて）、`lift/runtime/fle_thread.h`（後退辺の切り替え 4096→1024 と、起床の宣言）、`lift/harness/web/threads/fle_thread_lib.js`（4 ms ごとの MessageChannel の返し）、`lift/runtime/fle_event.c`（SetEvent の起床）、`lift/runtime/fle_input.c`（MOVE のまとめ）、`lift/harness/two/main_two.c`（`fle_thread_set_priorities`・`fle_host_on_idle`）。
- `fle_thread.c` の (a)〜(d) は、個別に分けていない。(a) `pick_ui_pacing`・(b) `vclock_wall_sync`・(c) `fle_thread_wake_cs`/`fle_thread_wake_event`・(d) `is_dwm` は、ファイルごと戻した（R2a の分割は未測定）。
- ハンク単位（`git diff` の patch から、戻すハンクだけを `git apply -R`）:
  - `lift/runtime/fle_sys.c` 1 件: `LeaveCriticalSection` の起床（PR の 412 行付近）。`fle_host_protect` の変更（1 件）は PR のまま残した。
  - `lift/runtime/fle_win.c` 20 件: CM_ACTIONUPDATE（0xB03F）の 200 ms の間引き（`g_action_*`・`action_note_msg` の定義と、SendMessageW の間引き、GetMessageW・PeekMessageW・WaitMessage の通知。9 件）と、タイマーの走査範囲（`timer_hi` の宣言・使用・縮め。11 件）。`unc_*`・`scroll_copy_region` の 5 件は PR のまま残した。
- R1 の戻しの後も、app・描画（`fle_desk.c`・`fle_raster.c`・`fle_gdi.c`）・音声（`fle_dsound.c`・`fle_audio_ring.c`・`fle_audio_transport.c`・`.h`）・生成コード（`lower.rs`・`lib.rs`・`hybrid.rs`・`fle_x87.c`）・cflags は PR のまま。
- R2 は作らなかった（下の 6 節）。

## 5. 結論

判定の読み方（Issue の規則）: R1 で P2 が戻らなかった（B の中央値 5.97。基準の 10 に届かず、A と同じ水準）。したがって R2b の条件。R2b は、時間切れで未測定。

各変更の判定（R1 の結果からの読み。個別の R2a は未測定）:

- (a) UI の順番（`pick_ui_pacing`）: **原因でない**（単独の原因なら、R1 で戻った時に P2 が戻っていたはず。戻らなかった）。
- (b) 仮想クロックを実時間へ寄せる（`vclock_wall_sync`）: **原因でない**（R1 の結果から）。
- (c) 起床の通知型（`fle_thread_wake_cs`・`fle_thread_wake_event`・`LeaveCriticalSection`・`SetEvent`）: **原因でない**（R1 の結果から）。
- (d) `is_dwm`: **原因でない**（R1 の結果から）。
- 後退辺の切り替え（4096）と、`fle_thread_lib.js` の MessageChannel の返し: **原因でない**（R1 の結果から）。
- 入力の MOVE のまとめ（`fle_input.c`）: **原因でない**（R1 の結果から）。
- 起動の `fle_thread_set_priorities`・`fle_host_on_idle`（`main_two.c`）: **原因でない**（R1 の結果から）。
- タイマーの 200 ms の間引き（CM_ACTIONUPDATE）と、タイマーの走査範囲 `timer_hi`（`fle_win.c`）: **原因でない**（R1 の結果から）。
- 音声の 4 ファイル（`fle_dsound.c`・`fle_audio_ring.c`・`fle_audio_transport.c`・`.h`）: **確認できない**（R2b は未測定）。
- 描画・生成コード・cflags（`fle_desk.c`・`fle_raster.c`・`fle_gdi.c`・`lower.rs`・`lib.rs`・`fle_x87.c`・cflags）: **確認できない**（この Issue では戻さない。候補として残る）。
- app 側（`desk-gl.ts`・`desktop.ts`・`client.ts`・`worker.ts` の MOVE の間引き・`hz.ts` など）: **確認できない**（#1560 の対象。この Issue では PR のまま）。

注意: 「R1 の群の全体が原因でない」は、(a)〜(d) を含む群を戻して P2 が戻らなかったことからの推論。戻した群と、戻さなかった群（音声・描画・生成コード・app）の組み合わせの原因は分けていない。

P3（音声）への影響: R1 を戻しても、P3 の関門（underrun 0・nonSilentDelta 1150）は PR と同じ。P3 の悪化は、この測定では見えなかった（PR の版でも同じ）。

## 6. 確認できなかった物（理由つき）

- R2a: 未測定。R1 で戻らなかったため、R2a（(a) だけ）の条件に入らない。
- R2b（音声の 4 ファイル）: 未測定（時間切れ）。`fe-build engine`（約 54 分）と `fe-build bundle`（約 27 分）で約 80 分かかり、4 時間 30 分の期限（03:12 UTC）に入らない。
- 描画・生成コード・cflags: この Issue では戻さない（指示どおり）。
- base（332cbd66）の bundle: この runner では作っていない（この Issue の規則: base の build はしない）。そのため、この runner の base の値（P2・起動）は無い。#1557 の所見の base（minWindowFps 11.26）とは別の runner の値で、直接は比べない。この runner の PR の値（6.18）は、#1557 の PR の値（6.62）と近い。
- 起動（P1）: PR も R1 も 13.5 s（10 秒の目標に届かない）。
- extract（`fe-build extract`）: 実行していない。理由: この runner には R2 の資格（AWS 系の環境変数）が無く、`aws s3 cp` ができない。host のツリーは、作業の開始時に cache から復元されていたものを使った（`lift/out-app/host/binaries/win64/FLEngine_x64.dll` を確認）。PR の差分は `lift/crates/fe-build/src/main.rs` と `lift/harness/seeds/` を変えていて、e2e.yml の host のキーに main.rs が入るため、CI では抽出をやり直す。抽出の内容への影響は確認していない。
- external（`fe-build external`）: 失敗（`Unable to locate credentials`）。外部プラグインのインストーラが無いので、bundle は外部プラグインの wasm を含まない（`external_present` が false）。A と B で同じ条件。
- resources（`fl-installer-extract`）: 取り出しをやり直していない。`lift/out-app/host-extra/resources` が既にあり（`MANIFEST.tsv` は 2430 行）、それを使った。
- emsdk: 既存の emcc（7.0.0）を使った（`setup-emsdk` はやり直していない）。
- 測定の数: P2 と P3 は各 n=3（交互）。PR（A）の minWindowFps は 5.52〜6.63 と揺れる。差が 0.5 fps 程度の変化は、この n では見分けられない。

## 7. 手順からの逸脱（すべて記録）

1. PR の engine の 1 回目（22:44–23:16 UTC）は、link ステップで落ちた。エラー: `FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory`（emcc の acorn-optimizer の unsignPointers。emsdk の node の既定の heap 上限 4288 MB）。
2. 2 回目（23:17–23:21）は、1 回目の残り（`lift/out-app/gen`）が原因で、gen ステップで落ちた（`lift/out-app/gen/src/fle-tables.txt: File exists (os error 17)`）。
3. 3 回目（23:21–00:15）で通った。対策は 2 つ: (i) `fe-build engine` の実行に `NODE_OPTIONS=--max-old-space-size=8192` を付けた（リポジトリの変更は無い）。(ii) build の生成物（`b2d-src`・`b2d`・`bundle`・`dll`・`exports.rsp`・`gen`・`hyb`・`obj`・`plugins`・`seed`・`web`）を消してから、最初からやり直した。抽出物（`host`・`host-extra`）・blend2d の tarball・`external` は残した。
4. 変種 R1 の engine も、同じ条件（3 と同じ掃除と `NODE_OPTIONS`）で作った。bundle ステップには `NODE_OPTIONS` を付けていない。
5. 指示には「落ちた build を直さない」とある。3 の対策は、落ちた build の中身（コード・手順）を変えていないが、heap の上限を上げて作り直したもの。A と B の両方に同じ条件を付けた。出力の中身が同じかどうかは確認していない。この扱いは監査の判断に任せる。
6. 含意: PR の head の engine は、既定の heap では link ステップが落ちる。CI の runner も既定が同じなら、PR の e2e の build は落ちる見込み（CI の結果は確認していない）。

## 8. 結論の要約

- R1（協調スレッド・起床・入力・タイマーの C 側。(a)〜(d) を含む）を戻しても、1000 Hz の入力の下の最低 fps（minWindowFps）は戻らない（A 6.18 → B 5.97）。入力から提示までの P95（inputToPresentMsP95）も同じ（274.9 → 283.2 ms）。
- P3（音声）は、A と B のどちらも途切れない（underrunDelta 0）。
- 起動（bootMs）は、A 13,549 ms・B 13,459 ms（差は無い）。
- 原因は、R1 の群（上の 5 節の全部）ではない。残る候補は、音声の 4 ファイル（R2b。未測定）、描画・生成コード・cflags（未測定）、app 側（#1560 の対象）。

recommend: 原因は R1 の群（fle_thread.c の (a)〜(d)、起床・入力・タイマーの C 側）ではない（戻しても最低 fps は PR と同じ水準）。除くべき変更は、まだ特定できていない。音声の 4 ファイル（R2b）を戻して測るまで、PR の取り込み（#1556）は保留する。
