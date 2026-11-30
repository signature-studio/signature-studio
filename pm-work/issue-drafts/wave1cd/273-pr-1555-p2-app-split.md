---
draft: "273"
title: "PR #1555 の P2 の悪化の原因(app の側)を二分する: 入力・描画・提示の変更を、一つずつ元に戻して測る(測定のみ)"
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

パフォーマンス最適化の PR #1555 を入れると、1000 Hz の入力の下の最低の fps が悪化する(#{{270}} の所見)。この Issue は、悪化の原因が **app の側(TypeScript)の変更のどれにあるか** を、変更を一つずつ元に戻して測り、所見に書く。

この Issue は測定のみ。main には所見だけを commit する。PR #1555 は閉じない・触らない・マージしない。原因の直しは、この測定の後に別の Issue で行う。

## 背景

- #{{270}} の所見(`pm-work/findings/pr-1555-measure.md`)の結果: P3(音声の途切れ)は悪化しない。P2 は大きく悪化した。
  - 1000 Hz の入力の下の最低の fps(`minWindowFps`)の中央値: base 11.26 → PR 6.62(約 0.59 倍)
  - 提示の回数(`presentedPerSec`)の中央値: 約 18.3 → 約 7.2
  - 入力から提示までの遅れ(`inputToPresentMsP50`・`inputToPresentMsP95`)の中央値: 約 4.1 ms → 約 197 ms、約 141 ms → 約 270 ms
- 対象の版: PR #1555 の head は `dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc`(作業の最初に `git fetch origin pull/1555/head` で確かめる。違えば新しい方を使い、所見に書く)。基準(base)は `332cbd66ab0639a1157489b5e003896adc62d320`。PR の差分は 61 ファイル。
- この Issue が扱うのは **app の側の変更だけ**。runtime(C)の変更は #{{274}} が扱う。
- 仕組み(コードで確かめた): ページの app のコードは bundle に入らない。`tools/p2-frames/measure.mjs` と `tools/p3-audio-probe/measure-live.mjs` は、`--app <dir>` で指した dir の `dist` を `vite preview` で配信する。だから app の側の変種は、bundle を作り直さず、app の複写を作って vite build するだけでよい。engine と bundle は、この Issue の全ての版で PR の版のまま使う。
- `tools/boot-check/boot-bundle.mjs` は app を `app/` に決め打ちしていて、`--app` が無い。起動の確認だけは、後述の dist の差し替えで測る。
- PR の app/src の変更の意味(`pm-work/findings/pr-1555-review.md` の 1.2 節): 入力(MOVE の間引き・入力の答え・駆動の上限)、描画の要求(眠りの猶予・要求の出し方・WebGL2 の提示)、表示 Hz の上限(`hz.ts`)、マウスの MOVE でエンジンを起こさない(`client.ts`)、カーソルと描画の矩形のキャッシュ(`main.ts`・`ui/desktop.ts`)。タイマーフレーム(`worker.ts` の `DEADLINE_SLOTS`)は P2 と別の問題の候補で、この Issue では戻さない。
- 基準の数値(base と PR)は上の値を参照する。この Issue では base の build はしない。

## 読む物

- `pm-work/findings/pr-1555-measure.md`(§3 の数値、§4 のタイマー、§7 の判定)と `pm-work/findings/pr-1555-review.md`(§1.2 の群の分け方)。
- `tools/ab/run.mjs`・`tools/ab/gates.mjs`(冒頭のコメント)。
- `tools/p2-frames/measure.mjs`(冒頭のコメント。`--app`)・`tools/p3-audio-probe/measure-live.mjs`(冒頭のコメント)。
- `tools/boot-check/boot-bundle.mjs`(冒頭のコメント。`elapsedMs`・`state`・`standIn`・`error`)。
- `.github/workflows/e2e.yml` の build ステップ(build の順)。
- PR の app/src の差分: `git diff 332cbd66ab0639a1157489b5e003896adc62d320 "$PRHEAD" -- app/src`。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- `git fetch origin pull/1555/head` の直後に `PRHEAD=$(git rev-parse FETCH_HEAD)` と控え、以後は SHA で参照する(FETCH_HEAD は他の fetch で上書きされる)。`MAINSHA=$(git rev-parse HEAD)`、`MERGEBASE=$(git merge-base HEAD "$PRHEAD")`(`332cbd66…` のはず)。
- `git merge --no-commit --no-ff "$PRHEAD"`(commit しない)。`git diff --cached --name-only` が、PR の差分の 61 件と一致することを確かめる。

### 1. PR の版を build する(1 回。全工程)

`.github/workflows/e2e.yml` の build ステップの順に行う: `npm ci --prefix app`、`npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`lift/target/release/fe-build endpoint`、`fe-build extract`(host の cache ステップと同じ条件)、resources の取り出し、`lift/target/release/fe-build external`、emsdk の準備、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle`。

- 1 回の全工程は、約 60 分から 85 分(#{{270}} の所見の時刻の差からの目安)。
- build の後、`cp -a app/dist .tmp-pr-dist` で PR の dist を取っておく(起動の確認の差し替えで使う)。
- PR の起動: `node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > .tmp-boot-pr.json`。`elapsedMs` を所見の `bootMs` の PR の欄に書く。`error` が null・`standIn` が false・`state` が engine-idle であることも書く。

### 2. 変種の作り方(app だけを変える)

変種は bundle を作り直さない。engine と bundle は PR の版のまま使う。各変種は次の手順で作る。作業ツリーの `app/src` は、変種の複写を作った後で必ず PR の版に戻す。

1. 戻すファイルは `git checkout "$MERGEBASE" -- <path>` で戻す(ファイル単位)。
2. ハンク単位で戻す所(`app/src/engine/worker.ts` の一部)は、`git diff "$MERGEBASE" "$PRHEAD" -- app/src/engine/worker.ts > .tmp-<変種>.patch` の出力から、**戻すハンクだけを残した** patch を作り、`git apply -R .tmp-<変種>.patch` で作業ツリーに逆向きに当てる(index は変わらない)。
3. 変種の複写: `rm -rf .tmp-app-<変種>` の後、`app/` を node_modules と dist を除いて `.tmp-app-<変種>/` に複写する(`tar` の `--exclude=node_modules --exclude=dist`)。`ln -s "$PWD/app/node_modules" .tmp-app-<変種>/node_modules` で依存を共有する。
4. 作業ツリーを PR の版へ戻す: `git checkout "$PRHEAD" -- app/src`。
5. 変種の dist: `(cd .tmp-app-<変種> && npx vite build)`。**型の検査(`npm run typecheck`)は省く**(test/ は PR の版のままなので、戻した src と噛み合わず落ちうる。この変種は測定にだけ使う)。`.tmp-app-<変種>/dist/index.html` が在ることを確かめる。
6. 確かめ: `diff -rq app/dist .tmp-app-<変種>/dist` が差を出すこと。差が無ければ、変更が反映されていない。その変種は測らず、理由を所見に書く。

変種の定義(戻す範囲):

- **V4(app の側の全部)**: `app/src/` で PR が変えたファイル(`git diff --name-only "$MERGEBASE" "$PRHEAD" -- app/src`)を、MERGEBASE の内容に戻す。ただし `app/src/engine/worker.ts` は、タイマーフレーム(`DEADLINE_SLOTS`・`deadlineWords`・`nextDeadlineSlot`・`deadlineWait`・`cancelDeadlineWait` と、その型・コメント)の PR の版を残し、それ以外の全ハンクを戻す。
- **V1(表示 Hz の上限)**: `app/src/engine/hz.ts` を戻す(`git checkout "$MERGEBASE" -- app/src/engine/hz.ts`)。`hz.test.ts` は戻さない(test は build の対象でない)。
- **V2(入力の間引き・入力の答え)**: `app/src/engine/client.ts`(マウスの MOVE でエンジンを起こさない)と `app/src/engine/idle-driver.ts`(`takeAwaiting(count)`)を戻す。`worker.ts` のうち、`MOVE_PACE_MS`・`pendingMove`・`mergedMoveSeqs`・`inlineSettledCount`・`pushDeferredAnswers`・`flushPendingMoveToDriver`・`drainRing`・`onInput`・`ensureDriver`(駆動の上限 `maxLeadMs`・`maxLagMs` を含む)・`inputPoll`・`inputDone`・`completeInline`・`answerInline`・`moveFlushTimer`・`clearMoveTimer` に関わるハンクを戻す。
- **V3(描画の要求・提示)**: `app/src/engine/render-worker.ts`(眠りの猶予 100 → 500 ms・要求の出し方・`want` の応答)・`app/src/engine/desk-link.ts`(`WANT` のフレーム)・`app/src/engine/desk-gl.ts`・`app/src/engine/desk.ts`・`app/src/engine/fruity.ts`(`sceneDirty`)を戻す。`worker.ts` のうち、`serviceRenderWant`・`onRender` の `want`・`deskTick`・`onEngineIdle` の `serviceRenderWant` の呼び出しに関わるハンクを戻す。
- **V5(残り)**: `app/src/main.ts`(カーソル画像のキャッシュ・`displayFrameTimes`)・`app/src/ui/desktop.ts`(描画の矩形のキャッシュ)・`app/src/engine/protocol.ts`、`worker.ts` の `sendCursorPicture` のハンク。V5 は、V4 で戻り、かつ V1〜V3 のどれも単独では戻らないときだけ測る。

`worker.ts` の PR のハンクは 38 ある(`git diff -U0 "$MERGEBASE" "$PRHEAD" -- app/src/engine/worker.ts` の `@@` の行)。どのハンクをどの変種に入れたかは、ハンクの中の識別子で決め、所見に書く。V1〜V3・V5 のどれにも入らないハンクは、V4 でだけ戻す(所見に書く)。

### 3. 測り方と判定

順序: V4 → (V4 が戻った時だけ) V1・V2・V3 を、それぞれ単独で → (V1〜V3 のどれも戻さず、V4 だけ戻したときだけ) V5 → P3 と起動(V4)。

- **P2(1000 Hz の入力)**: A が PR の版、B が変種。bundle は両方とも PR の bundle。app だけが変わる。
  ```
  node tools/ab/run.mjs p2 "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/.tmp-app-<変種>" 3 > .tmp-ab-p2-<変種>.json
  ```
  `run.mjs` は A と B を交互に測る(1 組が 2 run。n=3 で計 6 run)。所見に、A と B の各 run の `minWindowFps`・`presentedPerSec`・`inputToPresentMsP50`・`inputToPresentMsP95`・`inputDropped` と、中央値を書く。
- **「戻った」の定義**: B(変種)の `minWindowFps` の中央値が **10 以上**(base の中央値 11.26 の水準まで戻ったこと)。`inputToPresentMsP95` の中央値が base の中央値の 1.20 倍以下かも併記するが、戻ったかの判定は fps で行う。
- **P3 の A/B(V4 で 1 回。n=3)**: `--hz 1000 --mouse 20 --sound` はツールが固定で付ける。
  ```
  node tools/ab/run.mjs p3 "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/.tmp-app-V4" 3 > .tmp-ab-p3-V4.json
  ```
  関門(ツールの判定): `pass` が true。所見の `underrunDelta`・`last60sUnderruns` に、A と B の各 run の値、中央値、A の最大を書く。
- **起動(V4)**: `boot-bundle.mjs` は `app/dist` を使うため、次の順で行う。(1) `rm -rf app/dist && cp -a .tmp-app-V4/dist app/dist`。(2) `node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > .tmp-boot-V4.json`。(3) 失敗しても必ず `rm -rf app/dist && cp -a .tmp-pr-dist app/dist` で PR の dist に戻す。`elapsedMs` を所見の `bootMs` の V4 の欄に書く。
- `run.mjs` の終了コードが 0 でないとき(どれかの関門が落ちた時)は、落ちた関門と、その run の `error`・`inputRateOk` を所見に書く。run の結果は捨てない。

### 4. 所見を書く

`pm-work/findings/pr-1555-p2-app-split.md` に、次の順で書く。下の語は、そのまま書く(受け入れがこの語を探す): `PRHEAD`・`minWindowFps`・`presentedPerSec`・`inputToPresentMsP95`・`bootMs`・`underrunDelta`・`recommend:`。

1. 対象: `PRHEAD` の 40 桁の SHA、`MAINSHA`、`MERGEBASE`、測った時刻(`date -u`)。
2. 変種の表: 変種ごとに、戻したファイルとハンク、`minWindowFps`(A と B の中央値)、`presentedPerSec`(B の中央値)、`inputToPresentMsP50`・`inputToPresentMsP95`(B の中央値)、`bootMs`(測った場合)、`underrunDelta`(測った場合。V4 のみ)、「戻ったか」。測らなかった変種は「未測定(理由)」と書く。
3. 数値: P2 の各 run(A と B)、P3 の各 run と中央値、起動の値(PR と V4)。
4. ハンクの割り当て(どのハンクをどの変種に入れたか)。
5. 結論: どの変種で戻ったか(戻った中で最小の変種)。各変更について「この変更が原因」「この変更は原因でない」「確認できない」のどれかを書き、その根拠(測った変種)を添える。
6. 確認できなかった物(理由つき。時間切れを含む)。
7. `recommend:` の行を 1 つ、行頭に置く。取り込んでよい群と、除くべき変更を書く(例: `recommend: 原因は V2 の入力の間引き。取り込むなら V2 のハンクを除く。` のように)。

### 5. 所見だけを commit する

- 所見を書き終えたら、`git merge --abort`(merge の状態が無ければ `git reset --hard HEAD`)で PR の取り込みを捨てる。`.tmp-*` の作業用の物は、自分の物だけ消す。
- `git status --porcelain` が、`?? pm-work/findings/pr-1555-p2-app-split.md` の 1 行だけになることを確かめる。
- `git add -- pm-work/findings/pr-1555-p2-app-split.md` の後に commit する(日本語の題名。AI の行・`[skip ci]` を付けない)。push は手で行わない(判定ステップが、通ったときだけ push する)。

## 受け入れ

所見が、測定の語と `recommend:` の行と SHA を含むことを確かめ、規則の検査を通す(1 行のコマンド)。

```accept
test -f pm-work/findings/pr-1555-p2-app-split.md || exit 1 && node -e 'const s=require("fs").readFileSync("pm-work/findings/pr-1555-p2-app-split.md","utf8");const k=["minWindowFps","presentedPerSec","inputToPresentMsP95","bootMs","underrunDelta"];process.exit(/\b[0-9a-f]{40}\b/.test(s)&&k.every((w)=>s.includes(w))&&/^recommend:/m.test(s)?0:1)' || exit 1 && bash guard/scan.sh || exit 1
```

判定の基準: 所見が上の語を全て含み、40 桁の SHA と `recommend:` の行を持つこと。`guard/scan.sh` の指摘が 0 件であること。判定は、受け入れの式だけを実行する(ビルドを再実行しない)。

## 作業の進め方

- 作業の最初に `date -u` を記録する。**4 時間 30 分を過ぎたら**、結果が揃わなくても、取れた物と取れなかった物(理由つき)を所見に書き、5 の手順で commit して終える。ジョブの上限は 5 時間 50 分で、時間切れでは報告が書けない。
- 長いコマンド(build・A/B・起動の確認)は、フォアグラウンドで直接実行し、シェルツールの `timeout` 引数に 5400000(90 分)以下を渡す。背景で起動して、終わりを待たない。`sleep`・`&`・先頭の `timeout` は使わない。
- 時間の目安(推定。実測ではない): PR の build 60〜85 分、変種の vite build は数分、P2 の A/B は 1 回約 8 分、P3 の A/B は約 20 分。
- 結果が出るたびに、所見に追記する。V4 が戻らなかった時点で、V1〜V3 を測らずに 3 と 4 へ進んでよい。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。計測のための分岐も入れない。
- Python と OCR を使わない。
- main へは、所見だけを commit する。PR の差分・変種の作業ツリー・patch は commit しない。
- `git stash` を使わない。`git add` は所見のパスだけ。ブランチを作らない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit・所見に AI の行を付けない。`[skip ci]` を書かない。
- PR #1555 は閉じない・触らない・ラベルを付けない・マージしない。
- `gh workflow run`・`gh secret`・`gh auth` を使わない。
- 一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- 内部の台帳の ID・URL・ベンダーの名前・クラウドの識別子を、ファイルと所見に書かない。

## 他のタスクとの関係

- `blocked_by` は無い(起動は即時)。
- #{{274}}(runtime 側の二分)と並行する。両方が同じ PR の版を build する。
- この所見は、PR の取り込み(#{{269}})の判断の入力になる。この Issue は #{{269}} を変えない。
