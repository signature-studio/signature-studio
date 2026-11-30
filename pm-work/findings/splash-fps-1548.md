# 起動の間のスプラッシュの提示(Issue #1548。3 回目の試行。2026-11-28〜29)

- 区分: 「実測」は runner での観測(この run の出力)。「推定」は実測からの推論。「確認できない」は、この作業のツールでは確かめられなかった物。
- 結論(3 回目): 取りこぼしは無い。**FL が描いた画素の変わる合成(`changes`)は、起動の間にすべて提示された**(DPR 1・2・乱数の 4 行とも 100 %)。提示の中央値は約 4〜6 /s だが、FL が起動の間に描く回数(`writes` 61〜68)で決まっている(推定。下の 3 節)。
- 本文の受け入れの式は、4 回目の試行で `presented>=0.8*changes`(取りこぼしの式)に替わった。この式で、4 回目の試行の受け入れは通った(下の 8 節)。

## 1. 測り直した値(実測。この run。`node tools/e2e/run.mjs --only page/startup-splash-fps`)

| 表示 | presented(提示の総数) | changes(画素の変わった合成) | 取りこぼし(share) | writes(FL の描画) | median | min | windows × 秒 | ratio(仮想/壁) | DwmFlush(idle まで) |
|---|---|---|---|---|---|---|---|---|---|
| 4k-dpr1 (DPR 1) | 26 | 26 | 1.000 | 61 | 4 | 0 | 5 × 1 s | 0.061 | 30 |
| 4k-dpr2 (DPR 2) | 28 | 28 | 1.000 | 67 | 3.5 | 1 | 7 × 1 s | 0.055 | 34 |
| 4k-random (DPR 1.24) | 30 | 30 | 1.000 | 68 | 5 | 0 | 6 × 1 s | 0.060 | 未取得 |
| 4k-random (DPR 2.83) | 30 | 30 | 1.000 | 64 | 6 | 0 | 8 × 1 s | 0.049 | 未取得 |

- 判定(差し替え後の式): `changes>0 && presented >= 0.8 * changes` は、DPR 1・2 の 2 行とも true。乱数の 2 行も true(share 1.000)。
- 直す前の値(前回の試行の表。HEAD と同じ動き): dpr1 median 4.5・min 2・5 ウィンドウ、dpr2 median 6・min 1・6 ウィンドウ。今回の値(4 / 0、3.5 / 1)は同じ範囲で、この Issue の動きは変えていないので、差は runner の揺らぎ(推定)。
- `changes` は、エンジンの合成で画素が変わった回数(`details.start_counts.changes`)。`presented` は、描画の担当が数えた提示の数(`deskStats.presents`)を、最初の idle の時点で読んだ値。`writes` は `fle_desk_wrote` の呼び出し(画素が変わったかどうかによらない)。

## 2. 仮説(H1〜H4)と判定(前回の結論を、この run の値で確かめた)

| 仮説 | 判定 | 根拠(実測) |
|---|---|---|
| 取りこぼし(合成したのに提示されない) | **否定** | 4 行とも presented = changes(share 1.000)。提示の経路(`deskTick` → `gate.publish` → 描画の担当の `present()`)は、変化を 1 つも落とさない |
| FL の描画の回数が少ない | **有力(実測と整合)** | writes は 61・67・68・64。画素の変わった合成は 26〜30。実時間(8〜12 s)にも、DwmFlush(30〜34)にも比例しない |
| 仮想クロックが遅い(H1) | 提示の回数の原因ではない | ratio は 0.049〜0.061。前回の試行(実時間への同期)でも提示は増えなかった |

## 3. FL の描画の契機(診断。最初の 10 回の書き込み。直していない)

`details.start_counts.sites` に、`fle_desk_wrote` の最初の 10 回について、その時のウィンドウの手続き(`proc`)、メッセージ(`msg`)、その dispatch を作った API(`api`)、ゲストのリターンアドレス(`ret`。実行中の API のリターンアドレス `[R[4]]`)、ウィンドウ(`lid`)を記録した(`lift/runtime/fle_win.c` の `fle_win_wrote_site`、`lift/runtime/fle_desk.c`)。

- DPR 1(10 件): 全件 `proc=0`・`msg=0`・`api=""`(ウィンドウの手続きの外。ゲストの直接の描画)。リターンアドレスは全件 **0x71E00C**(同じ呼び出し位置。`lid` 8)。
- DPR 2(10 件): 1 件目は `CreateWindowExW` の中の `WM_SIZE`(`msg` 5、`proc` あり)。残り 9 件は、DPR 1 と同じ(ウィンドウの手続きの外。リターンアドレス 0x71E00C)。
- 乱数の 2 行: 1.24 は DPR 1 と同じ(1 件目もウィンドウの手続きの外)、2.83 は DPR 2 と同じ(1 件目が `CreateWindowExW` の `WM_SIZE`)。
- **答え(PM の問い)**: 最初の 10 回の中に、**WM_TIMER も WM_PAINT(Update)のウィンドウの手続きの中で描いた書き込みも無い**。描いているのは、ウィンドウの手続きの外にある、ゲストの 1 つの呼び出し位置(0x71E00C)。その呼び出しは、起動の仕事の進みの中で走る(推定)。1 件だけの `WM_SIZE` は、ウィンドウの作成のとき。
- 確認できない: 61 回の全部の契機(記録は 10 回まで)。0x71E00C の周辺のゲストのコード(どの関数の、どの API か)。逆アセンブルは、この機械には無い。

## 4. 直したこと(この試行)

1. **E2E の判定を取りこぼしに替えた**(`tools/e2e/scenarios/page/startup-splash-fps.mjs`): `ok` = engine-idle・ウィンドウ 3 以上・`changes > 0`・`presented >= 0.8 * changes`。`median`・`min` は記録のみ。結果に `presented`・`changes`・`writes`・`presentedShare`・`sites`・仮想/壁の比を入れた。feature 行(`tools/e2e/features/page.tsv`)も同じ判定に替えた。
2. **書き込みの呼び出し元の記録**(既定で入れる。オプションにしない): `lift/runtime/fle_win.c`(ウィンドウの手続きの呼び出し `call_wndproc` の前後で、手続き・メッセージ・API を保存・復元。TIMERPROC の経路も同じ)、`lift/runtime/fle_desk.c`(最初の 10 回を記録)、`lift/runtime/fle_desk.h`、`lift/harness/fruity_idle.c`(輸出 `fle_g3_write_sites`・`fle_g3_write_site`)、`app/src/engine/fruity.ts`(`deskWriteSites()`)、`app/src/engine/worker.ts`(最初の idle の `start_counts` に `sites`)。
   - 読みの誤り(直した): 最初の版は、記録を `TextDecoder` で読んでいた。メモリは共有(SharedArrayBuffer)なので、`TextDecoder.decode` が例外になり、最初の idle の処理で `state: error` になった(起動確認が `cold start: state error` で落ちた)。1 文字ずつの読みに替えた。
3. **engine のビルドの JS 段の OOM の回避**(`lift/crates/fe-build/src/main.rs`): 最初の engine のビルドは、emcc の JS 段(`acorn-optimizer`)で `JavaScript heap out of memory` で止まった(node の既定の上限 4288 MB)。`engine()` で、ビルドの子プロセスだけに `NODE_OPTIONS=--max-old-space-size=8192` を入れた(既に設定があればそれを使う)。利用者向けの環境変数ではない。**この差分の前の HEAD で同じ OOM が起きるかは確かめていない**(ビルドが 67 分かかるため。推定: 内蔵エフェクトの追加で JS が大きくなり、上限に触れた)。
4. **直さなかったこと**: 起動の速さ(P1)、切り替えの時間の条件(H2)、I/O の分割、実時間への同期、`DESK_POLL_MS`。PM の 3 回目の決定に従った(起動の速さを変えない)。

## 5. P1・P3・試験・流れ A〜D(この run の実測)

- **P1(起動の確認 `boot-bundle.mjs`)**: `state` engine-idle、`standIn` false、`error` null、`elapsedMs` **13,238**(warm: 13,235・13,238・13,264。cold 13,250)、`timelineIdle` 12,693 ms。**直す前の値は、この runner の状態では測っていない**(engine のビルドが 67 分、bundle が 27 分かかり、HEAD の再ビルドは時間内にできない)。前回の試行の値は 11,183 ms(warm。別の HEAD・別の runner 状態)。この差(+18 %)が、この差分の影響か runner の揺らぎかは **確認できない**。この差分が起動の経路に足すものは、最初の 10 回の書き込みの記録、ウィンドウの手続きの呼び出しごとの数回の代入、切り替え点ごとの `performance.now()`(起動の間だけ)。いずれも小さい。
- **P3(音)**: `audio/gap-free-playing-5s`: `gapFrames` 0・`skippedFrames` 0(ok true)。`audio/fill-margin-playing-8s`: `fillMinFrames` 12718(ok true)。`underrun` という項目は E2E の結果には無い(上の 2 項目が音の判定)。前回の試行と同じ値。クロックには触れていない。
- **仮想クロックの試験**: `cargo test --release --locked --manifest-path lift/Cargo.toml --test dwm_timing`: 6 件とも ok(`test result: ok. 6 passed; 0 failed`)。
- **流れ A〜D**(`node tools/smoke/welcome-flow.mjs`): A・B・C・D とも `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true。B と D は `welcomeClosed` true。
- `npm test --prefix app`: 80 files passed(1 skipped)、1493 tests passed、10 skipped。
- `node --test tools/e2e/test/*.test.mjs`: exit 0。
- `bash guard/scan.sh`: `scan: 0 finding(s) in 0 file(s).`

## 6. 受け入れの式(本文)について(PM の判断が要る)

- 本文の式の `s.results.median>=30&&s.results.min>=15` は、3 回目の決定の式(`s.results.changes>0&&s.results.presented>=0.8*s.results.changes`)に替えるべきだが、本文はまだ替わっていない(本文の該当の箇所には、同じ式が 2 回書かれている)。本文のままでは、median 3.5〜6 のため、受け入れは落ちる。
- 替えた式での確認(この run の `splash.jsonl`): `S.every(s => s.ok && s.error===null && s.results.changes>0 && s.results.presented>=0.8*s.results.changes)` が、4k-dpr1・4k-dpr2 で true。乱数(4k-random)の 2 行も同じ判定で true。

## 8. 4 回目の試行(PM の決定。直さず、受け入れを通す。この run の実測)

| 表示 | presented | changes | 取りこぼし(share) | writes | median | min | windows × 秒 | ratio(仮想/壁) | DwmFlush(idle まで) |
|---|---|---|---|---|---|---|---|---|---|
| 4k-dpr1 (DPR 1) | 28 | 28 | 1.000 | 61 | 4 | 0 | 6 × 1 s | 0.059 | 30 |
| 4k-dpr2 (DPR 2) | 28 | 28 | 1.000 | 61 | 6 | 1 | 6 × 1 s | 0.061 | 33 |

- 判定(本文の式): `changes>0 && presented>=0.8*changes` は、2 行とも true(`ok` true・`error` null)。
- 起動の確認(`boot-bundle.mjs`): engine-idle・`standIn` false・`elapsedMs` **13,255**(≤ 20,000)。`timelineIdle` 12,724 ms。
- 流れ A〜D: `error` null・engine-idle・`standIn` false・`trapped` false・`hostErrors` 0・`opened` true。B と D は `welcomeClosed` true。
- `npm test --prefix app`: exit 0。`node --test tools/e2e/test/*.test.mjs`: 150 pass・0 fail。
- `dwm_timing`(`cargo test --release --locked --test dwm_timing`): `test result: ok. 6 passed; 0 failed`。この差分は仮想クロックに触れていないので、直す前後の差は無い。
- 音(P3。E2E の 4k-dpr1): `audio/gap-free-playing-5s` は `gapFrames` 0・`skippedFrames` 0(ok true)。`audio/fill-margin-playing-8s` は `fillMinFrames` 11,950(ok true)。
- `bash guard/scan.sh`: `scan: 0 finding(s) in 0 file(s).`
- 切り替え点の間の最長(`startCounts.gapMaxMs`): dpr1 1,580 ms・dpr2 1,188 ms(切り替え 53,486・24,294 回)。
- FL の描画の契機(`sites`、最初の 10 回): DPR 1 は全件 ウィンドウの手続きの外(リターンアドレス 0x71E00C)。DPR 2 は 1 件目が `CreateWindowExW` の `WM_SIZE`、残りはウィンドウの手続きの外。WM_TIMER・WM_PAINT の中の描画は、最初の 10 回には無い(前回と同じ)。

## 7. 次にすること(PM の決定が要る)

1. 本文の受け入れの式を、取りこぼしの式に替える(6 節)。
2. FL の描画の契機(61 回の全部)を調べる: 0x71E00C の呼び出し元(どの関数・どの API か)を、記録の件数を増やして(`FLE_WRITE_SITES` を 61 以上に)確かめる。逆アセンブルは、この機械には無い。
3. P1 の直す前の値を、同じ runner の状態で測る(HEAD の engine のビルドが 67 分かかるため、別の Issue で)。
4. engine の JS 段の OOM(`NODE_OPTIONS` の上限 8192 MB)が、HEAD でも起きるかを確かめる(推定: プラグインの追加で JS が大きくなった)。
