# 起動の間の合成の契機(Issue #1578)

起動の間、描いた画面が提示されるまでの遅れが最長で約 1 秒あった(`startup-fps-timeline.md` 3.1 節: DPR 1 で 978 ms、DPR 2 で 823 ms)。原因は、合成(`desk` の `deskTick`)の契機が、ゲストのスケジューラの確認点にしか無かったこと。確認点は、ゲストがコールバック(窓の手続き)の中で走るときには来ない。この所見は、その契機を、コールバックの中のスライスの末にも増やした結果を記録する。

## 1 測り方

- **試験(赤と緑)**: `cargo test --release --locked --manifest-path lift/Cargo.toml -p fe-lift --test desk_compose_cadence`。C の試験プログラムを、実物の runtime の `.c`(`gpu7_ring_poll.rs` と同じ一覧の 31 件)から native でコンパイルして走らせ、その出力を読む。
  - 直す前(計数の関数だけを入れ、通知の経路は無い版)の出力:
    ```
    (i) depth 2, 8 slice ends: 0 offers (must be at least 8)
    FAIL line 89: (i) inside a callback: 0 offers in 8 slice ends (must be at least 8)
    (ii) window table being written (count 1): 0 offers in 8 slice ends (must be 0)
    (ii) after the writes: 0 offer in 1 slice end (must be 1)
    FAIL line 107: (ii) after the writes: 0 offers in one slice end (must be 1)
    desk_compose_cadence: 6 checks, 2 failed
    ```
  - 直した後の出力(`cargo test ... -- --nocapture` で取った):
    ```
    (i) depth 2, 8 slice ends: 8 offers (must be at least 8)
    (ii) window table being written (count 1): 0 offers in 8 slice ends (must be 0)
    (ii) after the writes: 1 offer in 1 slice end (must be 1)
    desk_compose_cadence: 6 checks, 0 failed
    ```
  - (iii)(深さ 1 では、スライスの末は通知しない)は、同じ試験の中で確かめ、通る。
- **E2E**: `node tools/e2e/run.mjs --only page/startup-fps-timeline --displays 4k-dpr1,4k-dpr2 --budget 40m --report-only`(出力は `.tmp-runner/timeline.jsonl`。作業の後に消した)。結果の `startCounts`(`window.__app.details.start_counts`)を、この Issue で `results` に足した。判定 `ok` true、40 行、`gapMaxMs` ≤ 300 が、両方の DPR で通った。
- **A/B**: `node tools/ab/run.mjs p2 …` と `… p3 …`(両側に同じ bundle。`--hz 1000 --mouse 20 --sound` を含む P3 の設定)。3 対。
- **起動**: `tools/boot-check/boot-bundle.mjs`(`.tmp-runner/boot.json`)と `tools/smoke/welcome-flow.mjs`(`.tmp-runner/flow.jsonl`)。
- **ビルド**: `npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`node tools/place-plugin-dlls.mjs`(`placed 0 present 191 missing 0 mismatch 0`)、`lift/target/release/fe-build engine`(合計 1591.3 s。約 26.5 分。終了コード 0。途中で止まらず、手で段を続けてはいない)、`lift/target/release/fe-build bundle`(約 19 分。終了コード 0)。

## 2 合成の契機の表

契機の一覧(1 の答え)。行番号は、この変更の後の版。「直す前」は、この変更の前の版でも同じく有効な経路。

| 契機 | ファイル・関数(行) | 経路 | 直す前 | 直した後 |
|---|---|---|---|---|
| 確認点(スケジューラの先頭) | `lift/runtime/fle_thread.c` `schedule_ex` 938(`fle_input_ring_poll`)→ `lift/harness/fruity_idle.c` `fle_input_ring_poll` 52 → `lift/harness/web/fruity/fle_idle_lib.js` `fle_js_input_poll` 13 → `app/src/engine/fruity.ts` 154(`fleInputPoll` に `host.inputPoll` を結ぶ)→ `app/src/engine/worker.ts` `inputPoll` 281(`worker.ts` 139 の host に `inputPoll` を入れる) | `noteSwitch(true)`、`deskPoll()`(50 ms ごと)、`serviceRenderWant()` | 有効 | 有効(変えない) |
| アイドル(ゲストの待ち) | `fle_thread.c` 1016(`fle_thread_idle_hook`)→ `fruity_idle.c` 80 → `fle_idle_wait`(JSPI)→ `worker.ts` `onEngineIdle` 391 → `serviceRenderWant` 272/397 → `deskTick` 613 | 待ちに入った時 | 有効 | 有効 |
| 描画側の要求 | `worker.ts` `onRender` 583-588(`want`)→ `deskTick(true)` | render Worker が次の画を求めた時 | 有効 | 有効 |
| 入力の回答 | `worker.ts` `processed` 177-197(`deskTick(false, seqs)`)、`answerInline` 366-379 | 入力が処理された時 | 有効 | 有効 |
| 終了 | `worker.ts` `startFruity` 509 | 実行の終わり | 有効 | 有効 |
| **コールバックの中のスライスの末** | `fle_thread.c` `fle_progress_slice` の深さの分岐(`fle_callback_depth() > FLE_PREEMPT_MAX_DEPTH`)。直す前は `fle_audio_poll_in_callback` だけで戻っていた | — | **契機なし** | `desk_offer_in_callback`(`fle_thread.c` 1208)→ `fruity_idle.c` `fle_desk_poll_in_callback` 78 → `fle_idle_lib.js` `fle_js_desk_poll` → `fruity.ts` 155(`fleDeskPoll` に `host.deskPoll` を結ぶ)→ `worker.ts` `deskNotify` 721(`noteSwitch(false)`、`deskPoll()`)。ゲート: `fle_win_table_writing()` が 0 の時だけ(`fle_win.c` 147-149) |
| 残り: コールバックの中の `fle_loop_slice`・`fle_spin_slice` の深さの分岐 | `fle_thread.c` 1231-1232・1250 付近 | 音声の受け渡しだけ | 変えていない | 変えていない(下の 4 節) |

**確かめたこと**(コードを読んだ。`fleInputPoll` が `inputPoll` に結ばれることは、`fruity.ts` 154 と `worker.ts` 139 で確かめた)。

- 実測: 直す前の版の試験で、深さ 2 の中で 8 回のスライスの末を進めると、契機は 0 回(上の赤の出力)。
- 推定(コードから読んだ。`fle_thread.c` の `fle_progress_slice` の注釈の理由): コールバックの中では、切り替えると、ランタイムの関数が表の途中の位置を持ったまま止まるおそれがあるので、切り替えは飛ばす。合成は切り替えではないが、合成を窓の表の書き換えの途中で行うと、途中の状態を写すおそれがある。そこで、書き換えの間は計数で止める(4 節)。

## 3 `gapMaxMs` の直す前・直した後

定義: `startCounts.gapMaxMs` は、契機と契機の間隔の最長(ms)。直す前は「確認点だけ」だった。直した後は「確認点とコールバックのスライスの末(通知の入口)」。直す前の定義の値は、同じ版の `schedGapMaxMs` として、同じ実行の中に並べて出す(この変更は、確認点どうしの間隔の定義を変えていない。`switches` も同じ)。

| 実行 | 定義 | DPR 1 | DPR 2 |
|---|---|---|---|
| 直す前(`startup-fps-timeline.md` 3.1 節。1575 の実行) | 確認点だけ | 978 ms | 823 ms |
| 直す前の定義(この実行。同じ版の `schedGapMaxMs`) | 確認点だけ | 995.5 ms | 597.4 ms |
| **直した後**(この実行) | 確認点と通知の入口 | **221.9 ms** | **282.9 ms** |

- 受け入れの式の判定: 両方の DPR で `gapMaxMs` ≤ 300(通った)。DPR 2 は 282.9 ms で余裕が小さい。
- 注意: 1 回の実行。同じ定義の値も実行ごとに揺れる(DPR 2 は 823 ms と 597 ms)。このため、差は「ほぼ半分以下」と読めるが、統計にはなっていない。

**秒ごとの提示の表**(40 行。直す前は `startup-fps-timeline.md` 2 節の run A。直した後は、この実行の E2E。提示 = `presents`。各秒の値は、その秒に提示された増分。marks は直した後の秒の印):

| s | 直す前 DPR 1 | 直した後 DPR 1 | 直す前 DPR 2 | 直した後 DPR 2 | marks(直した後 DPR 1 / DPR 2) |
|---|---|---|---|---|---|
| 0 | - | - | - | - |  |
| 1 | - | - | - | - | wasm_instantiated |
| 2 | 1 | - | - | - | wasm_instantiated / lazy_done |
| 3 | 0 | 1 | - | 1 | first_pixel,lazy_done / first_pixel |
| 4 | 0 | 0 | 1 | 0 |  |
| 5 | 0 | 7 | 0 | 2 |  |
| 6 | 3 | 5 | 2 | 6 | idle |
| 7 | 9 | 17 | 2 | 7 |  |
| 8 | 15 | 14 | 5 | 9 | idle |
| 9 | 1 | 1 | 7 | 20 |  |
| 10 | 0 | 1 | 20 | 4 |  |
| 11 | 1 | 1 | 2 | 1 |  |
| 12 | 0 | 0 | 1 | 1 |  |
| 13 | 1 | 1 | 1 | 1 |  |
| 14 | 1 | 1 | 1 | 1 |  |
| 15 | 0 | 1 | 1 | 1 |  |
| 16 | 1 | 1 | 1 | 1 |  |
| 17 | 1 | 1 | 1 | 1 |  |
| 18 | 0 | 0 | 1 | 1 |  |
| 19 | 0 | 0 | 1 | 1 |  |
| 20 | 1 | 1 | 1 | 1 |  |
| 21 | 1 | 1 | 1 | 1 |  |
| 22 | 1 | 0 | 1 | 1 |  |
| 23 | 0 | 1 | 1 | 1 |  |
| 24 | 0 | 1 | 1 | 1 |  |
| 25 | 0 | 0 | 1 | 1 |  |
| 26 | 0 | 1 | 1 | 1 |  |
| 27 | 0 | 1 | 1 | 1 |  |
| 28 | 0 | 1 | 1 | 1 |  |
| 29 | 0 | 1 | 1 | 1 |  |
| 30 | 1 | 1 | 1 | 1 |  |
| 31 | 1 | 0 | 1 | 1 |  |
| 32 | 1 | 0 | 1 | 1 |  |
| 33 | 0 | 0 | 1 | 1 |  |
| 34 | 0 | 0 | 1 | 1 |  |
| 35 | 0 | 0 | 1 | 1 |  |
| 36 | 1 | 0 | 1 | 1 |  |
| 37 | 0 | 1 | 1 | 1 |  |
| 38 | 1 | 1 | 1 | 1 |  |
| 39 | 0 | 0 | 1 | 1 |  |

- 起動の間(DPR 1: 3.08〜6.91 秒、DPR 2: 3.65〜8.59 秒)の提示の数は、直す前と同じ程度(この変更の目的は提示の回数ではない)。起動の後は、1 秒ごとに 1 回の周期のまま(中央値 1)。

## 4 設計

- **印(計数)**: `lift/runtime/fle_win.c` の `fle_win_table_begin` / `fle_win_table_end` / `fle_win_table_writing`(計数。入れ子に対応)。括りを置いた場所(どれも、括りの中に窓の手続きの呼び出し(送信)が無いことを確かめた):
  - `apply_pos`(`SetWindowPos`・`MoveWindow`・`ShowWindow` の位置の変更が通る): `WM_WINDOWPOSCHANGING` の送信の後から、`WM_NCCALCSIZE` の送信の前まで。
  - `fle_imp_CreateWindowExW`: 窓の記録を作る部分から、`WM_NCCREATE` の前まで。
  - `fle_imp_ShowWindow`: 表示の状態の変更(`if (was != now || change)` の中)から、`WM_SHOWWINDOW` の送信の前まで。
  - `destroy_tree`(`DestroyWindow` が通る): 窓が z 順から外れて、`live = 0` になるまで。
  - `fle_imp_DestroyWindow` 本体には、表を書く所が無い(書くのは `destroy_tree`)。`SetWindowPos`・`MoveWindow` も、自分では表を書かず、`apply_pos` を呼ぶ。
- **通知**: `fle_progress_slice` の深さの分岐で、切り替えは飛ばし(従来どおり)、`fle_desk_poll_in_callback`(弱い参照。`fle_thread.c` の宣言)だけを呼ぶ。計数が 0 の時だけ呼ぶ。JS 側は `Worker` の `deskPoll`(50 ms の間隔 `DESK_POLL_MS` は、そこで既に効いている)。入力は読まず、キューにも入れない。
- **間隔**: C 側は、スライスの末ごとに呼ぶ(深さ 2 以上で、4,096 回の間接呼び出しごと。およそ 0.25 ms の仮想時間ごと)。間引きは JS 側(`deskPoll` の 50 ms)。
- **飛ばす理由と限界**:
  - 括りは、送信の前に閉じるので、窓の手続きの中で長く走るゲストは、計数を握らない(この点は、Issue の「限界」の心配と違う。括りは窓の手続きの中には無い)。
  - 括っていない表の書き込み(たとえば `SetWindowLongPtrW`・`SetWindowTextW` の中の書き込み)は、窓の手続きを呼ぶ前に表を整えているかを確かめていない。その書き込みの途中で通知が来ると、途中の表を合成するおそれが残る(推定。次の合成で直る)。
  - 窓の手続きの中で、間接呼び出しの無いループ(後ろ向きの枝だけ)が長く走る場合は、スライスの末が来ないので、通知も来ない。`fle_loop_slice` の深さの分岐は、音声の受け渡しだけで、通知を足していない。
  - 通知の回数は、ゲストの呼び出しの数に比例する(起動の間で約 1,300〜2,300 回。`offers`)。合成の回数は、`deskPoll` の 50 ms の間隔(入力の確認点と共通の印)で抑えられる(`composes` 59 / 95。`changes` 14 / 21)。通知そのものは、合成を起こさない回もある。

## 5 P2・P3、起動の `elapsedMs`

- **P2**(3 対。両側とも、この変更の後の同じ bundle): `minWindowFps` 22.98 / 26.00 / 24.01(中央値 24.01 ≥ 10 ✓)、`presentedPerSec` 28.22 / 28.92 / 28.48(中央値 28.48 ≥ 15 ✓)、`inputToPresentMsP95` 74.03 / 69.02 / 76.47(中央値 74.03 ≤ 170 ✓)。`inputRateOk` は 3 run とも true。
- **P3**(3 対。同じ)。3 run とも `playing` true、`underrunDelta` 0、`last60sUnderruns` 0、`nonSilentDelta` 1150、`pcmRepeat8192` 0、`rateOk` true(✓)。
- **起動**: `boot-check` の `elapsedMs` 8196 ms(`state` engine-idle、`standIn` false)。`welcome-flow` の A〜D の `elapsedMs` は 8110〜8198 ms(4 本とも ok)。
- **変更の前後の `elapsedMs`(交互に 3 回ずつ)**: **確認できない**。変更の前の版の bundle が手元に無い。作り直すには、`fe-build engine`(約 26 分)と `fe-build bundle`(約 19 分)が要り、この作業の時間内に終えられなかった。E2E の `idle` の時刻(DPR 1: 6,910 ms、DPR 2: 8,590 ms)は、1575 の実行(7,284 / 9,462 ms)と同じ程度だが、別の実行の値なので、比べの根拠にしない。

## 6 確認できなかった物

実測(この実行で見たこと):
- 起動の `elapsedMs` の、変更の前後の比較(上の 5 節。bundle が無い)。
- `gapMaxMs` の 1 回の実行の値は、実行ごとに揺れる(同じ定義で 597〜995 ms)。複数の実行の統計は取っていない。
- E2E の DPR 1 で、失敗した要求が 1 件あった(`failedRequests` 1。`pageErrors` 0、`consoleErrors` 0)。内容は確かめていない。`failLog` には、既存の `missing-path`(`GetFileAttributesW`)の行が並ぶ。この変更の前からある行かは、確かめていない。

推定(コードを読んだだけ。確かめていない):
- 括りの外で表を書く関数(`SetWindowLongPtrW` など)の途中で、計数が 0 のまま窓の手続きが呼ばれるおそれ。その時、一時的に途中の表を写すおそれがある。次の合成で直る。
- 起動の間の提示の数が直す前と同じ程度なのは、画面の変化の数(`changes`)が、ゲストの描画の数で決まるため(Issue の推定どおり)。
- `gapMaxMs` が 300 ms 以下なのは、コールバックの中で、スライスの末が一定の間隔で来るため。ゲストがコールバックの中で長く止まる場合は、この限りではない。
