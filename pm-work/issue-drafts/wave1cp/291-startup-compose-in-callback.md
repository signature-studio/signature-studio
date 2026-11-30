---
draft: "291"
title: "起動の間の画面の合成を、ゲストの入力の確認点に縛らない: コールバックの中でも、一定の間隔で、ウィンドウ一覧を描画の担当へ渡す(画面の遅れ 約 1 秒 → 0.3 秒以下)"
type: "Task"
milestone: "M2 HiDPI と P2 の測定(P2)"
parent: "005"
blocked_by: []
labels: ["hidpi", "verify"]
size: "L"
priority: "High"
project: "signature-studio/3"
---

## 目的

起動の間(最初の描画から最初の idle まで。DPR 1 で約 3〜7 秒、DPR 2 で約 4〜9 秒)は、描いた画面が提示されるまでの遅れが最長で約 1 秒ある(DPR 1 で 978 ms、DPR 2 で 823 ms。Issue #1575 の実測)。この Issue は、画面の合成の契機を、ゲストの入力の確認点に縛らないようにし、起動の間の画面の遅れを 0.3 秒以下にする。

提示の回数そのものは、この Issue の目的ではない(推定: 合成の回数は、ゲストが描いた回数で決まる)。目的は、描いた物が 1 秒近く合成されずに待たされないことである。

## 背景

- **実測**(`pm-work/findings/startup-fps-timeline.md` 3.1 節): 起動の間、描画の記録(`writes`)は、描画の無い区間(DPR 1 で 3.0〜5.1 秒)の後に、約 1 秒の間に 68 回まとめて増えた。その間、合成は行われず、最長の遅れ(`start_counts.gapMaxMs`)は DPR 1 で 978 ms、DPR 2 で 823 ms だった。
- **合成の契機**(コードの読み): 合成(`app/src/engine/worker.ts` の `deskTick`)は、ゲストのスケジューラの確認点でしか呼ばれない。流れは次のとおり。`lift/runtime/fle_thread.c` の `schedule_ex` の先頭が `fle_input_ring_poll` を呼ぶ。`lift/harness/fruity_idle.c` の `fle_input_ring_poll` が JS の import `fle_js_input_poll` を呼ぶ(`lift/harness/web/fruity/fle_idle_lib.js`)。それが `app/src/engine/fruity.ts` 経由で Worker の `inputPoll` に入り、`deskPoll`(50 ms ごと。`DESK_POLL_MS`)を経て `deskTick` を呼ぶ。
- **飛ばされる理由**(推定。コードから読んだ。確かめていない): `lift/runtime/fle_thread.c` の `fle_progress_slice`(4,096 回の間接呼び出しごとのスライスの末)は、ゲストの呼び出しがウィンドウの手続き(コールバック。`fle_callback_depth() > FLE_PREEMPT_MAX_DEPTH`)の中にあると、切り替えを飛ばし、`fle_audio_poll_in_callback` を呼んで戻る。`schedule_ex` を呼ばないので、確認点も来ない。関数のコメントの理由は、コールバックの下の runtime の関数が、表の中の位置を持ったままになっていて、切り替えると壊れうるため。確認点が来るのは、ゲストが待ち(`park` → `schedule`)に入ったときと、コールバックの外のスライスの末だけ。
- **今の場所で合成しない理由**(推定): 合成の `lift/runtime/fle_desk.c` の `gather` は、ウィンドウ一覧(`fle_win_input_toplevels`・`fle_win_input_view`)を読む。ウィンドウ一覧は、`lift/runtime/fle_win.c` の `fle_imp_CreateWindowExW`・`fle_imp_SetWindowPos`・`fle_imp_MoveWindow`・`fle_imp_ShowWindow`・`fle_imp_DestroyWindow` の中で書き換えられ、その中からウィンドウの手続きへ通知(WM_ 系)が送られる。書き換えの途中で読むと、途中の状態を写すおそれがある。
- **先例**: `lift/runtime/fle_dsound.c` の `fle_audio_poll_in_callback` は、コールバックの中でも、音声の受け渡しだけを行う。この Issue は、描画の合成の通知にも同じ型を使う。
- **関連**: #1548(起動の間の提示)、#1575(この測定)。#1556(PR #1555 の取り込み)は、`app/src/engine/worker.ts`・`desk-gl.ts`・`render-worker.ts` で重なる見込み。衝突したら、作業の最後に `git pull --no-rebase --no-edit` で main を取り込み、衝突を直し、受け入れをもう一度通す。

## 読む物

- `lift/runtime/fle_thread.c`: `schedule_ex`(926 行付近。先頭で `fle_input_ring_poll`)・`park`・`fle_progress_slice`(1186 行付近)・`fle_loop_slice`・`fle_spin_slice`。`lift/runtime/fle_thread.h`(`FLE_PREEMPT_SLICE_DISPATCHES`・`FLE_PREEMPT_MAX_DEPTH`)。`lift/runtime/fle_callback.c`(深さ)。
- `lift/runtime/fle_dsound.c`(`fle_audio_poll_in_callback`)。
- `lift/harness/fruity_idle.c`(`fle_input_ring_poll`)、`lift/harness/web/fruity/fle_idle_lib.js`(`fle_js_input_poll` の import)、`lift/harness/gpu7/ring_poll.c`(ring poll のテストの形)。
- `lift/runtime/fle_desk.c`(`fle_desk_wrote`・`gather`・`fle_desk_compose`・`fle_desk_scene`・`fle_desk_scene_dirty`)。
- `lift/runtime/fle_win.c`(ウィンドウ一覧を書き換える `fle_imp_*` の関数)。
- `app/src/engine/worker.ts`(`inputPoll`・`deskPoll`・`DESK_POLL_MS`・`deskTick`・`noteSwitch`・`startCounts`)、`app/src/engine/fruity.ts`(`fleInputPoll` の結び)、`app/src/engine/render-worker.ts`。
- `lift/crates/fe-lift/tests/desk_scene.rs`・`lift/crates/fe-lift/tests/desk1_compose.rs`(テストの形: C の試験プログラムをコンパイルして走らせ、出力を読む)。
- `pm-work/findings/startup-fps-timeline.md`(3.1 節・4 節 1)。
- `tools/e2e/scenarios/page/startup-fps-timeline.mjs`(秒ごとの記録。この Issue で `results` に `startCounts` を足す)。
- `tools/ab/run.mjs`(P2・P3 の A/B のツール)。

## やること

0. 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

1. **読んで、報告の先頭に書く**(実測と推定を分ける): (a) 合成が行われる契機の一覧(ファイル・関数・行)。(b) コールバックの中で、合成と切り替えが飛ばされる理由。上の背景を、コードで確かめる。`fleInputPoll` が Worker の `inputPoll` に結ばれることを、`app/src/engine/fruity.ts` で確かめる。

2. **テストを先に赤にする**(`cargo test` だけ)。新しい試験 `lift/crates/fe-lift/tests/desk_compose_cadence.rs` を、`desk1_compose.rs` の形で作る。C の試験プログラムをコンパイルして走らせる。確かめる内容:
   - (i) ウィンドウの手続きの深さ(`fle_callback_depth`)を `FLE_PREEMPT_MAX_DEPTH` より大きくしたまま、スライスの末を `FLE_PREEMPT_SLICE_DISPATCHES` の数倍の回数だけ進める。合成の通知(下の 3 の新しい import)が、一定の回数(試験に数を書く)以上来る。
   - (ii) ウィンドウ一覧の書き換えの途中(書き換え中の計数が 0 でない)では、通知が来ない。書き換えが終わると、通知が来る。
   - 今の版では (i) が落ちることを確かめ、出力を所見に貼る(赤)。

3. **直す**(切り替えと、合成の契機を分ける):
   - `lift/runtime/fle_thread.c` の `fle_progress_slice` の深さの分岐で、**切り替えは飛ばし、合成の通知だけを行う**。通知は、新しい weak の hook(例: `fle_desk_poll_in_callback`)が、新しい JS の import(例: `fle_js_desk_poll`。`lift/harness/web/fruity/fle_idle_lib.js` の `fle_js_input_poll` と同じ型)を呼ぶ形にする。JS 側は Worker の `deskPoll` だけを呼ぶ。入力は読まず、キューにも入れない。
   - **間隔**: JS 側で、実時間で 50 ms 以下(既存の `DESK_POLL_MS` と同じ値を使う)。C 側は、スライスの末ごとに呼んでよい(間引きは JS 側で行う)。
   - **整合の印**: ウィンドウ一覧を書き換える関数(`lift/runtime/fle_win.c` の `fle_imp_CreateWindowExW`・`fle_imp_SetWindowPos`・`fle_imp_MoveWindow`・`fle_imp_ShowWindow`・`fle_imp_DestroyWindow`)の入口で「書き換え中」の計数を増やし、表が整った後(ウィンドウの手続きへ通知を送る前)に減らす。通知は計数が 0 のときだけ送る。各関数で、表が整う箇所を確かめる。`lift/runtime/fle_desk.c` の `fle_desk_scene_dirty` と同じ型の仕組みが既にあれば、それを使ってよい。
   - 既存の経路(スケジューラの確認点)は変えない。
   - **`gapMaxMs` の定義**: `app/src/engine/worker.ts` の `noteSwitch` は、今はスケジューラの確認点だけを数える。通知の入口でも数えるようにし、`gapMaxMs` が、合成の契機の間隔の最長を指すようにする。直す前の定義(確認点だけ)の値も、所見に並べて書く。
   - 製品に、新しい環境変数・フラグ・`#ifdef`・URL パラメータ・ビルド変数を足さない。新しい import は、常に有効にする。

4. **E2E**: `tools/e2e/scenarios/page/startup-fps-timeline.mjs` の結果 `results` に、`startCounts`(`window.__app.details.start_counts` の値。`gapMaxMs`・`switches`・`composes`・`changes` を含む)を足す。読み取りの `READ` で取り、結果に入れる。

5. **P2・P3**: 受け入れの式の中の A/B を走らせる(同じ bundle を両側に渡す。`tools/ab/run.mjs` が `--hz 1000 --mouse 20 --sound` で P3 を測る)。

6. **所見** `pm-work/findings/startup-compose-trigger.md` を書く:
   - 1 測り方(E2E の引数・テストの出力・A/B の出力の場所)。
   - 2 合成の契機の表(ファイル・関数・行。1 の答え)。
   - 3 `gapMaxMs` の直す前・直した後(DPR 1・DPR 2。直す前の値は、`pm-work/findings/startup-fps-timeline.md` 3.1 節の 978 ms・823 ms を基準にし、定義が同じかを確かめて書く)。秒ごとの提示の表(40 行。直す前後)。
   - 4 設計(印・通知・飛ばす理由と、その限界。例: ウィンドウの手続きの中で長く走るゲストは、書き換えの計数が 0 にならない間、通知が来ない)。
   - 5 P2・P3、起動の `elapsedMs` の前後(交互の測定)。
   - 6 確認できなかった物(理由つき)。実測と推定を、行頭で分ける。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.preBootBytes<=cap;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && cargo test --release --locked --manifest-path lift/Cargo.toml -p fe-lift --test desk_scene --test desk1_compose --test desk_compose_cadence && (cd tools/e2e && npm ci && npx playwright install chromium) && node tools/e2e/run.mjs --only page/startup-fps-timeline --displays 4k-dpr1,4k-dpr2 --budget 40m --report-only > "$RUNNER_TEMP/timeline.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const S=L.flatMap((r)=>r.scenarios??[]);process.exit(L.length===2&&L.every((r)=>r.error===null)&&S.length===2&&S.every((s)=>s.id==="page/startup-fps-timeline"&&s.ok===true&&s.error===null&&s.skipped!==true&&Array.isArray(s.results?.seconds)&&s.results.seconds.length>=40&&Number.isFinite(s.results?.startCounts?.gapMaxMs)&&s.results.startCounts.gapMaxMs<=300)?0:1)' "$RUNNER_TEMP/timeline.jsonl" && (node tools/ab/run.mjs p2 "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" 3 > "$RUNNER_TEMP/ab-p2.json" || test -s "$RUNNER_TEMP/ab-p2.json") && node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const md=(k)=>{const v=o.runs.changed.map((r)=>r[k]);if(!v.every(Number.isFinite))return NaN;v.sort((a,b)=>a-b);const m=v.length>>1;return v.length%2?v[m]:(v[m-1]+v[m])/2};process.exit(o.runs.changed.length===3&&o.runs.changed.every((r)=>r.error===null&&r.inputRateOk===true)&&md("minWindowFps")>=10&&md("presentedPerSec")>=15&&md("inputToPresentMsP95")<=170?0:1)' "$RUNNER_TEMP/ab-p2.json" && (node tools/ab/run.mjs p3 "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" 3 > "$RUNNER_TEMP/ab-p3.json" || test -s "$RUNNER_TEMP/ab-p3.json") && node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(o.runs.changed.length===3&&o.runs.changed.every((r)=>r.error===null&&r.playing===true&&r.inputRateOk===true&&r.underrunDelta===0&&r.last60sUnderruns===0&&r.nonSilentDelta>0&&r.pcmRepeat8192===0)?0:1)' "$RUNNER_TEMP/ab-p3.json" && npm test --prefix app && test -f pm-work/findings/startup-compose-trigger.md && bash guard/scan.sh
```

判定の基準(式の外。作業者が確かめて所見に書く):
- 試験 `desk_compose_cadence` の (i)(ii) が通る。直す前の赤の出力を所見に貼る。
- E2E の 2 行(4k-dpr1・4k-dpr2)の `gapMaxMs` が 300 以下(式で判定する)。
- 起動の `elapsedMs` が、変更の前より +5 % を超えて増えない。受け入れの式には入れていない(変更の前の値が要るため)。`tools/startup-breakdown/measure.mjs` の `navToIdleMs` を、変更の前後で交互に 3 回ずつ測って比べる。変更の前の版の bundle が手元に無ければ、「確認できない」と所見に書く。
- P3: 変更の後の 3 run で `underrunDelta`・`last60sUnderruns` が 0(式で判定)。P2: `minWindowFps` の中央値が 10 以上、`presentedPerSec` の中央値が 15 以上(式で判定)。

## 作業の進め方

- 作業は 3 時間で終える(判定が約 2 時間 30 分かかる。3 時間 30 分を超えると、ジョブの上限で取り消される)。作業の最初に `date -u` を記録する。
- テスト(`cargo test`)は、先に赤を確かめ、直した後に緑にする。ビルド(受け入れの式の中の 1 回)と E2E・A/B は、フォアグラウンドで直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- `fe-build engine` は 90 分を超えることがある。超えそうなら、`pm-work/findings/startup-lazy-defer.md` の 1 節の方法で、`fe-wasmgen hybrid` ステップを手で再実行してよい(記録を所見に書く)。
- 段ごとに commit する。`git add` は、変えたファイルを 1 つずつ指定する。受け入れが通らなくても、作業の最後に作業ツリーを commit する(未 commit の変更が残ると、判定は失敗する)。
- sleep・`&`・先頭の `timeout` は使わない。待つときは、条件で待つ。
- 報告: 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。(a) 合成の契機と、飛ばされる理由(実測と推定を分けて)、(b) `gapMaxMs` の直す前・後(DPR 1・2)、(c) 秒ごとの提示の要約、(d) 受け入れの各判定の出力の行、(e) 確認できなかった物。「達成」「直った」とは書かず、「受理」「差し戻し」「未確認」のいずれかにする。

## 制約

- 製品(`app/`・`lift/`・`ci/`)に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。テストのための分岐を製品に入れない。
- Python と OCR を使わない(調査と検証にだけ使う)。
- 測る値を弱める、期待値を下げる、ウィンドウを狭める、停止や遅れを握りつぶす、の形の直しはしない。合成の間隔を、測る前に間引かない。`gapMaxMs` の定義を、下がるように変えない(定義を変えたなら、直す前の定義の値も所見に並べる)。
- 一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- `git stash` を使わない。ブランチを作らない。commit の名義は環境の設定のまま。commit・PR に AI の行を付けない。`[skip ci]` を書かない。
- AI のベンダー名、クラウドの管理の識別子、アカウント ID、ホスト名、キーを、ファイル・commit・報告に書かない。
- `app/`・`lift/`・`ci/` に触れる push は main の `deploy.yml` を動かすので、報告に書く。
