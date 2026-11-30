---
draft: "288"
title: "起動の間と起動後 40 秒の、秒ごとの提示数を測り、約 2 fps の原因を特定する(測定と原因の特定。直しは、原因が小さければ入れる)"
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

依頼者の指摘: 「起動後10秒間ほど2fpsくらいしか出ていない問題」。起動の画面と、その直後の画面の更新が、約 2 fps にしか出ていない。この Issue の目的は 2 つ。

1. ページの読み込みの開始から 40 秒の、秒ごとの記録を E2E で取る。記録には、エンジンの提示数・ページの描画の回数・メインスレッドの長いタスク・起動の印(`first_pixel`・`wasm_instantiated`・`lazy_done`・`idle`)を入れる。起動の間(`first_pixel` から `idle` まで)と、起動の後(`idle` から 40 秒まで)の、どこで何 fps になるかを、時系列で示す。
2. 原因を特定する。原因が小さく明確なら直し、直す前後の秒ごとの表を比べる。大きな変更は、所見に書いて次の Issue にする。

## 背景

- 前回の #1548(起動の間のスプラッシュの提示)は、提示の仕組みを直さず、目標を「FL が描いた画面が全て提示される(`presented >= 0.8 * changes`)」に下げて閉じた。所見 `pm-work/findings/splash-fps-1548.md` の実測: 起動の間の提示は中央値 4〜6 fps・最小 0〜1 fps。FL の描画の回数(`writes`)は約 61〜68 回。仮想クロックと実時間の比は 0.05〜0.07(ゲストの時間が実時間の 14〜20 倍遅い)。切り替えの無い区間が最長で約 1.2〜2.3 秒続く。
- 原因は未特定。最初の 10 回の描画は、ウィンドウの手続きの外の、ゲストの 1 つの呼び出し位置(リターンアドレス 0x71E00C)から来ている。61 回の全部の契機は確かめていない。
- **起動の後の約 10 秒の fps は、測っていない。** `tools/e2e/scenarios/page/startup-splash-fps.mjs` は最初の idle で止まる。`tools/p2-frames/measure.mjs` の idle の後の 30 秒は、1000 Hz の入力の下の値で、起動の直後のウィンドウではない。`tools/startup-breakdown/measure.mjs` に、fps の測りは無い。
- 起動の間と直後に、画面の更新を妨げうる仕事がある(推定。確認できない物も含む):
  - lazy の取得(375 件・約 681 MB。SHA-256 と OPFS への書き込み)。runner では最初の idle の前に終わるが、実網での時間は確認できない。
  - wasm の遅延コンパイル(`(program)`。所見 `pm-work/findings/startup-program-cause.md`。idle のウィンドウの約 43 %)。
  - 描画の担当(`app/src/engine/render-worker.ts`・`app/src/engine/desk-gl.ts`)。
  - ゲストの起動(最初の idle まで約 6〜8 秒)。
- 依頼者の言う「起動後」が、起動の間(スプラッシュ)を指すか、最初の idle の後を指すかは確認できない。両方を測る。

## 読む物

- `app/src/main.ts`: `window.__app`(`timeline`・`deskStats`・`idles`・`details`)。`timeline` の印(`lazy_done` は `stamp` で 864 行付近)。
- `app/src/engine/render-worker.ts`(`onFrame`・`presenter.present()`・`first_pixel` の印は 177 行付近)、`app/src/engine/desk.ts`・`desk-gl.ts`(`presents` の数え方)。
- `app/src/engine/worker.ts`(`inputPoll`・`DESK_POLL_MS`・`deskPoll`・`deskTick`)、`app/src/engine/idle-driver.ts`(実時間への同期)、`app/src/engine/fruity.ts`(`wasm_instantiated`・`files_ready`)、`app/src/engine/startup-imports.ts`(ゲストの host import の計数)。
- `lift/runtime/fle_sys.c`(仮想クロック)、`lift/runtime/fle_thread.c`(切り替えの点と `fle_progress_slice`)、`lift/runtime/fle_win.c`・`lift/runtime/fle_desk.c`(描画の記録 `fle_win_wrote_site`)。
- `pm-work/findings/splash-fps-1548.md`(1・3・8 節)、`pm-work/findings/startup-breakdown-head.md`(4.2 節: Worker の CPU プロファイルの付け方と読み方)、`pm-work/findings/startup-lazy-defer.md`(V1: lazy の取得を最初の idle の後に回す変種の作り方と、使い始めの懸念)、`pm-work/findings/pr-1555-p2-app-split.md`(3.2 節: app だけを変える変種の作り方)、`pm-work/findings/startup-program-cause.md`。
- `tools/e2e/scenarios/page/startup-splash-fps.mjs`(`RECORDER` とウィンドウの数え方。型を流用する)、`tools/e2e/lib/scenario.mjs`(`defineScenario`)、`tools/e2e/run.mjs`(報告の行の形: 表示ごとに 1 行。`scenarios` の配列を持つ)、`tools/e2e/features/page.tsv`。

## やること

0. 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

1. **E2E `page/startup-fps-timeline` を書く**(`tools/e2e/scenarios/page/startup-fps-timeline.mjs`)。
   - 宣言: `covers: ['page/start/fps-timeline']`(`tools/e2e/features/page.tsv` に、この feature の行を足す)、`displays: ['4k-dpr1', '4k-dpr2', '4k-random']`。
   - 記録の初め: `page.addInitScript` で、読み込みの最初に `PerformanceObserver`(`longtask`)と rAF の計数を入れる。読み込みの後から入れると、最初の長いタスクを取り逃す。
   - 記録: ページの `performance.now()`(読み込みの開始が 0)で、rAF ごとに `window.__app.deskStats.presents`(取れないときは null)と rAF の回数を溜める。`startup-splash-fps.mjs` の `RECORDER` と同じ型。
   - ウィンドウ: 読み込みの開始から 40 秒を、1 秒ごとに区切り、40 行を作る。idle の後も、40 秒まで続ける。
   - 行(`results.seconds` に入れる。1 秒 1 行): `{ s, presents, raf, longTasks, longTaskMs, marks }`。`s` は秒(0 から始まる)。`presents` はその秒の提示の増分(`deskStats.presents` の差。取れないときは null)。`raf` はその秒の rAF の回数。`longTasks` と `longTaskMs` は長いタスクの本数と合計の時間。`marks` はその秒に出た印の名前の一覧。
   - 印(`results.marks` に入れる): `window.__app.timeline` の `first_pixel`・`wasm_instantiated`・`lazy_done`・`idle` の時刻(ページの `performance.now()` の ms)。無い印は null。
   - 結果: `results.seconds`(40 行以上)・`results.marks`・`results.engineState`(最後に読んだ状態)。
   - `ok` は、**記録が取れたことだけ**: `results.seconds.length >= 40`。数値の閾値(fps の目標)は、この Issue では付けない。目的が、測ることと原因の特定だから。

2. **原因を特定する**(build は 1 回。診断の版を作ってよい。commit しない)。
   - (i) 起動の間(`first_pixel` から `idle` まで):
     - FL の描画(`fle_desk_wrote`)の間隔(実時間)の分布と、1 秒を超える間隔の区間を表にする。
     - その区間で、ゲストが何をしていたかを、Worker の CPU プロファイルで見る(付け方は `startup-breakdown-head.md` の 4.2 節)。
     - 1 回の描画に要るゲストの実時間の時間(FL が `fle_desk_wrote` を呼ぶ間の、ゲストの実行時間)を測る。
     - 仮想クロックの比 0.05〜0.07 の意味を、`lift/runtime/fle_sys.c` の仮想クロックの進め方と、`fle_thread.c` の切り替えの点から説明する(ゲストの時間が実時間の 14〜20 倍遅い理由)。
   - (ii) 起動の後(`idle` から 40 秒まで):
     - 秒ごとの提示数が低い区間で、その間の Worker・描画の担当・メインスレッドの CPU の使い方(プロファイル)を見る。
     - lazy の取得・SHA-256・OPFS の書き込み・wasm の遅延コンパイルの影響を、lazy の取得を最初の idle の後に回した変種(`startup-lazy-defer.md` の V1 の方法)と比べて測る。変種が app だけの変更で足りるなら、engine を作り直さず、`pr-1555-p2-app-split.md` の 3.2 節の方法で作る。

3. **所見 `pm-work/findings/startup-fps-timeline.md` を書く**。
   - 1 測り方(E2E の引数・診断の版の作り方)、2 秒ごとの表(DPR 1 と DPR 2。各 40 行。列: `s`・`presents`・`raf`・`longTasks`・`longTaskMs`・`marks`)、3 区間の判定(どの区間が、何 fps で、原因は何か。**実測と推定を行頭で分ける**)、4 直す候補を、効きの大きい順に 5 つまで(見込みの fps を添える。推定は、どの測った値から計算したかを添える)、5 確認できなかった物(理由つき)。
   - 最後に、`recommend:` の行を 1 つ、行頭に置く。

4. **直す**(原因が小さく明確なら。例: 描画の要求の間隔の上限、lazy の取得の優先度)。入れるなら、直す前後の秒ごとの表(同じ E2E の形)を比べて所見に書く。大きな変更は所見に書いて、次の Issue にする。直すときも、製品に新しい環境変数・フラグ・`#ifdef`・URL パラメータ・ビルド変数を足さない。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && (cd tools/e2e && npm ci && npx playwright install chromium) && node tools/e2e/run.mjs --only page/startup-fps-timeline --displays 4k-dpr1,4k-dpr2 --budget 40m --report-only > "$RUNNER_TEMP/timeline.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const S=L.flatMap((r)=>r.scenarios??[]);process.exit(L.length===2&&L.every((r)=>r.error===null)&&S.length===2&&S.every((s)=>s.id==="page/startup-fps-timeline"&&s.ok===true&&s.error===null&&s.skipped!==true&&s.results&&Array.isArray(s.results.seconds)&&s.results.seconds.length>=40)?0:1)' "$RUNNER_TEMP/timeline.jsonl" && test -f pm-work/findings/startup-fps-timeline.md && grep -q '^recommend:' pm-work/findings/startup-fps-timeline.md && node --test tools/e2e/test/*.test.mjs && npm test --prefix app && bash guard/scan.sh
```

判定の基準:
- 起動確認(`boot.json`)が engine-idle・`standIn` が false・`elapsedMs` が 20,000 以下。
- 流れ A〜D の 4 行が、`error` が null・engine-idle・`standIn` が false・`trapped` が false・`hostErrors` が 0・`opened` が true。B と D は `welcomeClosed` が true。
- `page/startup-fps-timeline` の 2 行(4k-dpr1・4k-dpr2)が、すべて `ok` が true・`error` が null・`skipped` でなく、`results.seconds` が 40 行以上。記録が取れたことだけを見る。fps の閾値は無い。
- 所見 `pm-work/findings/startup-fps-timeline.md` が在り、行頭の `recommend:` の行が在る。
- `node --test tools/e2e/test/*.test.mjs` と `npm test --prefix app` が通る。`bash guard/scan.sh` の指摘が 0 件。
- 報告に、DPR 1 と DPR 2 の、起動の間と起動の後の `presents` の中央値と最小を書く(受け入れの値ではなく、所見の要約)。

## 作業の進め方

- 作業は 3 時間で終える(判定が約 2 時間 30 分かかる。3 時間 30 分を超えると、ジョブの上限で取り消される)。作業の最初に `date -u` を記録する。
- ビルドは 1 回(受け入れの式の中の 1 回)。ビルドと E2E は、フォアグラウンドで直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- `fe-build engine` は 90 分を超えることがある。app の変更だけで済む作業は、engine を作り直さず、bundle を 1 回作って app の dist を差し替えて測る。
- 段ごとに commit する。`git add` は、変えたファイルを 1 つずつ指定する。受け入れが通らなくても、作業の最後に作業ツリーを commit する(未 commit の変更が残ると、判定は失敗する)。
- sleep・`&`・先頭の `timeout` は使わない。待つときは、条件で待つ。
- 報告: 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。(a) 秒ごとの表の要約、(b) 原因(実測と推定を分けて)、(c) 直したこと(無ければ、無いと書く)、(d) 受け入れの各判定の出力の行、(e) 確認できなかった物。「達成」「直った」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。

## 制約

- 製品(`app/`・`lift/`・`ci/`)に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。計測の数は既存の統計の経路に足し、オプションにしない。テストのための分岐を製品に入れない。
- Python と OCR を使わない(調査と検証にだけ使う)。
- 一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- `git stash` を使わない。ブランチを作らない。commit の名義は環境の設定のまま。commit・PR に AI の行を付けない。`[skip ci]` を書かない。
- AI のベンダー名、クラウドの管理の識別子、アカウント ID、ホスト名、キーを、ファイル・commit・報告に書かない。
- 測る値を弱める、期待値を下げる、ウィンドウを狭める、停止や遅れを握りつぶす、の形の直しはしない。
- `app/`・`lift/`・`ci/` に触れる push は main の `deploy.yml` を動かすので、報告に書く。

## 他のタスクとの関係

- `blocked_by` は無い(起動は即時)。
- 関連(blocked_by ではない): #1548(起動の間の提示。閉じた。この Issue の前の読み)、#1567(lazy の取得を最初の idle の後に回す測り)と #1570(その製品への取り込み。この Issue の lazy の変種と同じ場所に触れる)、#1565(instantiate の forwarder)、#1571(再訪の測り)、#1542(起動の最中の入力)、#1556(PR #1555 の取り込み。`worker.ts`・`desk-gl.ts`・`render-worker.ts` で重なる見込み)。
- 衝突したら、作業の最後に `git pull --no-rebase --no-edit` で main を取り込み、衝突を直し、受け入れをもう一度通す。
