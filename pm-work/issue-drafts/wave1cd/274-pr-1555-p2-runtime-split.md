---
draft: "274"
title: "PR #1555 の P2 の悪化の原因(runtime の側)を測る: thread の切り替え・起床・入力の C の変更を、元に戻して測る(測定のみ)"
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

パフォーマンス最適化の PR #1555 を入れると、1000 Hz の入力の下の最低の fps が悪化する(#{{270}} の所見)。#{{273}} は app の側を二分する。この Issue は **runtime(C)の側の変更** のどれが悪化の原因かを、元に戻して測り、所見に書く。

この Issue は測定のみ。main には所見だけを commit する。PR #1555 は閉じない・触らない・マージしない。原因の直しは、この測定の後に別の Issue で行う。

## 背景

- #{{270}} の所見(`pm-work/findings/pr-1555-measure.md`)の結果: P3(音声の途切れ)は悪化しない。P2 は大きく悪化した。
  - 1000 Hz の入力の下の最低の fps(`minWindowFps`)の中央値: base 11.26 → PR 6.62(約 0.59 倍)
  - 提示の回数(`presentedPerSec`)の中央値: 約 18.3 → 約 7.2
  - 入力から提示までの遅れ(`inputToPresentMsP50`・`inputToPresentMsP95`)の中央値: 約 4.1 ms → 約 197 ms、約 141 ms → 約 270 ms
- 対象の版: PR #1555 の head は `dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc`(作業の最初に `git fetch origin pull/1555/head` で確かめる。違えば新しい方を使い、所見に書く)。基準(base)は `332cbd66ab0639a1157489b5e003896adc62d320`。
- この Issue が扱うのは **runtime の変更だけ**(`lift/` の C・JS)。app の側は PR の版のまま(app の変更の二分は #{{273}})。
- 仕組み: engine は `fe-build engine` が C から作り、`fe-build bundle` が bundle にする。app は bundle に入らない。だから、runtime の変種は bundle だけを作り直し、A(PR)と B(変種)の両方に app は `app/`(PR の dist)を使う。
- 変更の意味(`pm-work/findings/pr-1555-review.md` の 1.3 節。PR の版の行):
  - (a) UI の順番: `lift/runtime/fle_thread.c` の `pick_ui_pacing`(820 行付近。呼び出しは 959 行付近)。音声の余裕で、UI のフレームを 2.4〜4.2 ms の間で決める。
  - (b) 仮想クロックを実時間へ寄せる: `vclock_wall_sync`(885 行付近。呼び出しは 939 行付近)。
  - (c) 起床の通知型: `fle_thread_wake_cs`(485 行付近)・`fle_thread_wake_event`(506 行付近)。`lift/runtime/fle_sys.c` の `LeaveCriticalSection` と `lift/runtime/fle_event.c` の `SetEvent` が、その待ちだけを起こす。
  - (d) `is_dwm`(1416 行付近)。
  - `lift/runtime/fle_thread.h` の後退辺の切り替え(`FLE_LOOP_SLICE_BACKEDGES`。1024 → 4096。98 行付近)と起床の宣言。`lift/harness/web/threads/fle_thread_lib.js` の 4 ms ごとの MessageChannel の返し。
  - 入力: `lift/runtime/fle_input.c` の MOVE のまとめ(148–158 行付近)。
  - タイマー: `lift/runtime/fle_win.c` の `CM_ACTIONUPDATE`(0xB03F)の 200 ms の間引き(1042–1058 行付近)と、タイマーの走査範囲 `timer_hi`(5551 行付近の宣言。`SetTimer`・`fle_win_host_timer` など)。
  - 起動: `lift/harness/two/main_two.c` の `fle_thread_set_priorities(1)`(318 行付近)と `fle_host_on_idle`(58–72 行付近。固定のアドレスを読み書きする)。
  - 音声: `lift/runtime/fle_dsound.c`・`fle_audio_ring.c`・`fle_audio_transport.c`・`fle_audio_transport.h`(P3 に効く。この Issue では P2 の切り分けの第 2 段階で戻す)。
  - 描画・生成コード・cflags(`fle_desk.c`・`fle_raster.c`・`fle_gdi.c`・`lower.rs`・`lib.rs`・`fle_x87.c`・cflags)は、この Issue では戻さない。戻して測るのは、この Issue の後の候補。
- 基準の数値(base と PR)は上の値を参照する。この Issue では base の build はしない。

## 読む物

- `pm-work/findings/pr-1555-measure.md`(§3 の数値、§7 の判定)と `pm-work/findings/pr-1555-review.md`(§1.3 の群の分け方)。
- `tools/ab/run.mjs`・`tools/ab/gates.mjs`(冒頭のコメント)。
- `tools/p2-frames/measure.mjs`・`tools/p3-audio-probe/measure-live.mjs`(冒頭のコメント)。
- `tools/boot-check/boot-bundle.mjs`(冒頭のコメント。`elapsedMs`)。
- `.github/workflows/e2e.yml` の build ステップ(build の順)。
- `lift/runtime/fle_thread.c` の (a)〜(d) の場所(上の行を見る)。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- `git fetch origin pull/1555/head` の直後に `PRHEAD=$(git rev-parse FETCH_HEAD)` と控え、以後は SHA で参照する。`MAINSHA=$(git rev-parse HEAD)`、`MERGEBASE=$(git merge-base HEAD "$PRHEAD")`(`332cbd66…` のはず)。
- `git merge --no-commit --no-ff "$PRHEAD"`(commit しない)。`git diff --cached --name-only` が、PR の差分の 61 件と一致することを確かめる。

### 1. PR の版を build する(1 回目。全工程)

`.github/workflows/e2e.yml` の build ステップの順に行う: `npm ci --prefix app`、`npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`lift/target/release/fe-build endpoint`、`fe-build extract`(host の cache ステップと同じ条件)、resources の取り出し、`lift/target/release/fe-build external`、emsdk の準備、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle`。

- 1 回の全工程は、約 60 分から 85 分(#{{270}} の所見の時刻の差からの目安)。
- build の後、次を控える。
  - `sha256sum lift/out-app/web/engine.wasm` の値(PR の engine の sha256。変種と比べる)。
  - `cp -a lift/out-app/bundle .tmp-bundle-pr`(A の bundle。raw と br の両方が複写される)。
  - `node tools/boot-check/boot-bundle.mjs "$PWD/.tmp-bundle-pr/raw/fl-Oz" > .tmp-boot-pr.json`。`elapsedMs` を所見の `bootMs` の PR の欄に書く。`error` が null・`standIn` が false・`state` が engine-idle であることも書く。

### 2. 変種の作り方(runtime の C だけを変える)

変種は、作業ツリーの runtime の C・JS を戻してから、`fe-build engine` と `fe-build bundle` だけで作る。cargo と npm と extract は、やり直さない(Rust も app も変えないため)。作業ツリーの戻しは、次の 2 つのツールで行う。

- ファイル単位: `git checkout "$MERGEBASE" -- <path>`。
- ハンク単位: `git diff "$MERGEBASE" "$PRHEAD" -- <path> > .tmp-<変種>.patch` の出力から、戻すハンクだけを残した patch を作り、`git apply -R .tmp-<変種>.patch` で作業ツリーに逆向きに当てる(index は変わらない)。

変種を作るたびに次を行う。

1. 戻しを作業ツリーに当てる(上のツール)。
2. `lift/target/release/fe-build engine` と `lift/target/release/fe-build bundle`。
3. `sha256sum lift/out-app/web/engine.wasm` の値が、PR の値と**違う**ことを確かめる。同じなら、C の変更が反映されていない。その時は `rm -rf lift/out-app/b2d-src lift/out-app/gen` をしてから 2 を行い直す。それでも同じなら、その変種は「確認できない」と所見に書き、測らない。
4. `cp -a lift/out-app/bundle .tmp-bundle-<変種>`(変種の bundle を取っておく)。
5. R1 の P2 を測って R2 を決めた後、R2a を作る時だけ、作業ツリーを PR の版へ戻す: `git checkout "$PRHEAD" -- <戻したファイル>`(ファイル単位で戻したもの・ハンク単位で戻したもの、両方を含める)。R2b は R1 の状態を保ったまま追加で戻すので、この戻しはしない。

build が落ちたら、落ちた行(エラーの行)を所見に書き、その変種は未測定にする。落ちた build を直さない。

変種の定義:

- **R1(thread・起床・入力・タイマーの C 側)**: 次を戻す。
  - ファイル単位(`git checkout "$MERGEBASE" -- <path>`): `lift/runtime/fle_thread.c`(a・b・c・d をすべて)、`lift/runtime/fle_thread.h`、`lift/harness/web/threads/fle_thread_lib.js`、`lift/runtime/fle_event.c`、`lift/runtime/fle_input.c`、`lift/harness/two/main_two.c`。
  - ハンク単位: `lift/runtime/fle_sys.c` の `LeaveCriticalSection` の起床(412 行付近。`fle_host_protect` の変更は PR のまま残す)、`lift/runtime/fle_win.c` の `CM_ACTIONUPDATE` の 200 ms の間引き(1042–1058 行付近)と、タイマーの走査範囲 `timer_hi` のハンク(宣言と、その使用箇所。`fle_win.c` の他の変更は PR のまま残す)。
  - それ以外(app・描画・音声・生成コード・cflags)は PR のまま。
- **R2(R1 の結果で、次のどちらか 1 つ)**:
  - **R2a(R1 で P2 が戻った時)**: 作業ツリーの R1 のファイル(上のすべて)を `git checkout "$PRHEAD" -- <path>` で PR の版に戻し、`lift/runtime/fle_thread.c` の **(a) だけ** のハンクを逆向きに当てる。(a) の範囲は `git diff "$MERGEBASE" "$PRHEAD" -- lift/runtime/fle_thread.c` を読んで決め、所見に書く(`pick_ui_pacing` の関数と、その呼び出し・関係する変数)。(b)・(c)・(d) と R1 の他のファイルは PR のまま残す。
  - **R2b(R1 で P2 が戻らなかった時)**: R1 の状態のまま、`git checkout "$MERGEBASE" -- lift/runtime/fle_dsound.c lift/runtime/fle_audio_ring.c lift/runtime/fle_audio_transport.c lift/runtime/fle_audio_transport.h` で音声の 4 ファイルを追加で戻す。

### 3. 測り方と判定

順序: R1 → (R2a または R2b のどちらか 1 つ) → 起動と P3 の A/B(最後に作った変種で 1 回ずつ)。

- **P2(1000 Hz の入力)**: A が PR の bundle(`.tmp-bundle-pr`)、B が変種の bundle。app は両方とも `app/`(PR の dist)。
  ```
  node tools/ab/run.mjs p2 "$PWD/.tmp-bundle-pr/raw/fl-Oz" "$PWD/app" "$PWD/.tmp-bundle-<変種>/raw/fl-Oz" "$PWD/app" 3 > .tmp-ab-p2-<変種>.json
  ```
  `run.mjs` は A と B を交互に測る(n=3 で計 6 run)。所見に、A と B の各 run の `minWindowFps`・`presentedPerSec`・`inputToPresentMsP50`・`inputToPresentMsP95`・`inputDropped` と、中央値を書く。
- **「戻った」の定義**: B(変種)の `minWindowFps` の中央値が **10 以上**(base の中央値 11.26 の水準まで戻ったこと)。`inputToPresentMsP95` の中央値が base の中央値の 1.20 倍以下かも併記するが、戻ったかの判定は fps で行う。
- **P3 の A/B(最後に作った変種で 1 回。n=3)**:
  ```
  node tools/ab/run.mjs p3 "$PWD/.tmp-bundle-pr/raw/fl-Oz" "$PWD/app" "$PWD/.tmp-bundle-<変種>/raw/fl-Oz" "$PWD/app" 3 > .tmp-ab-p3-<変種>.json
  ```
  関門(ツールの判定): `pass` が true。所見の `underrunDelta`・`last60sUnderruns` に、A と B の各 run の値、中央値、A の最大を書く。
- **起動(最後に作った変種で 1 回)**: `node tools/boot-check/boot-bundle.mjs "$PWD/.tmp-bundle-<変種>/raw/fl-Oz" > .tmp-boot-<変種>.json`。`elapsedMs` を所見の `bootMs` の変種の欄に書く。
- `run.mjs` の終了コードが 0 でないとき(どれかの関門が落ちた時)は、落ちた関門と、その run の `error`・`inputRateOk` を所見に書く。run の結果は捨てない。

判定の読み方(所見の結論に書く):

- R1 で戻った → R2a: (a) だけで戻れば、**(a)(UI の順番)が原因**。(a) だけでは戻らなければ、(a) は単独では原因でない。残りの原因は、(b)・(c)・(d) か、R1 の他のファイルの群のどれか(または組み合わせ)。どれかを特定したい時は、後続の Issue で分ける。
- R1 で戻らなかった → R2b: 音声の 4 ファイルを戻して戻れば、**音声系(`fle_dsound.c`・`fle_audio_ring.c`・`fle_audio_transport.c`)が原因**。戻らなければ、所見に「描画・生成コード・cflags が原因の候補」と書く(この Issue では測っていない)。

### 4. 所見を書く

`pm-work/findings/pr-1555-p2-runtime-split.md` に、次の順で書く。下の語は、そのまま書く(受け入れがこの語を探す): `PRHEAD`・`minWindowFps`・`presentedPerSec`・`inputToPresentMsP95`・`bootMs`・`underrunDelta`・`recommend:`。

1. 対象: `PRHEAD` の 40 桁の SHA、`MAINSHA`、`MERGEBASE`、測った時刻(`date -u`)、PR の engine の sha256。
2. 変種の表: 変種ごとに、戻したファイルとハンク、engine の sha256(PR と違うこと)、build の時間(`fe-build` の `stage ... took` の行)、`minWindowFps`(A と B の中央値)、`presentedPerSec`(B の中央値)、`inputToPresentMsP50`・`inputToPresentMsP95`(B の中央値)、「戻ったか」。測らなかった変種は「未測定(理由)」と書く。
3. 数値: P2 の各 run(A と B)、P3 の各 run と中央値、起動の値(PR と最後の変種)。
4. ハンクの割り当て(R1 と R2 で、どのハンクを戻したか。`fle_thread.c` の (a)〜(d) の対応も書く)。
5. 結論: 上の「判定の読み方」に沿って、各変更について「この変更が原因」「この変更は原因でない」「確認できない」のどれかを書き、根拠(測った変種)を添える。
6. 確認できなかった物(理由つき。時間切れを含む)。
7. `recommend:` の行を 1 つ、行頭に置く。取り込んでよい群と、除くべき変更を書く(例: `recommend: 原因は fle_thread.c の UI の順番(a)。取り込むなら (a) を除く。` のように)。

### 5. 所見だけを commit する

- 所見を書き終えたら、`git merge --abort`(merge の状態が無ければ `git reset --hard HEAD`)で PR の取り込みと、作業ツリーの戻しを捨てる。`.tmp-*` の作業用の物は、自分の物だけ消す。
- `git status --porcelain` が、`?? pm-work/findings/pr-1555-p2-runtime-split.md` の 1 行だけになることを確かめる。
- `git add -- pm-work/findings/pr-1555-p2-runtime-split.md` の後に commit する(日本語の題名。AI の行・`[skip ci]` を付けない)。push は手で行わない(判定ステップが、通ったときだけ push する)。

## 受け入れ

所見が、測定の語と `recommend:` の行と SHA を含むことを確かめ、規則の検査を通す(1 行のコマンド)。

```accept
test -f pm-work/findings/pr-1555-p2-runtime-split.md || exit 1 && node -e 'const s=require("fs").readFileSync("pm-work/findings/pr-1555-p2-runtime-split.md","utf8");const k=["minWindowFps","presentedPerSec","inputToPresentMsP95","bootMs","underrunDelta"];process.exit(/\b[0-9a-f]{40}\b/.test(s)&&k.every((w)=>s.includes(w))&&/^recommend:/m.test(s)?0:1)' || exit 1 && bash guard/scan.sh || exit 1
```

判定の基準: 所見が上の語を全て含み、40 桁の SHA と `recommend:` の行を持つこと。`guard/scan.sh` の指摘が 0 件であること。判定は、受け入れの式だけを実行する(ビルドを再実行しない)。

## 作業の進め方

- 作業の最初に `date -u` を記録する。**4 時間 30 分を過ぎたら**、結果が揃わなくても、取れた物と取れなかった物(理由つき)を所見に書き、5 の手順で commit して終える。ジョブの上限は 5 時間 50 分で、時間切れでは報告が書けない。
- 長いコマンド(build・A/B・起動の確認)は、フォアグラウンドで直接実行し、シェルツールの `timeout` 引数に 5400000(90 分)以下を渡す。背景で起動して、終わりを待たない。`sleep`・`&`・先頭の `timeout` は使わない。
- 時間の目安(推定。実測ではない): PR の全工程 60〜85 分。変種の `fe-build engine` と `fe-build bundle` は、全工程より短い見込み(確認できない。所見の `stage ... took` の行で測る)。P2 の A/B は 1 回約 8 分、P3 の A/B は約 20 分。
- R1 の build の後、R2 を作る前に、R1 の P2 の A/B を先に走らせる(R2 の形を決めるため)。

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
- `app/` は変えない(この Issue は runtime だけを扱う)。

## 他のタスクとの関係

- `blocked_by` は無い(起動は即時)。
- #{{273}}(app 側の二分)と並行する。両方が同じ PR の版を build する。
- この所見は、PR の取り込み(#{{269}})の判断の入力になる。この Issue は #{{269}} を変えない。
