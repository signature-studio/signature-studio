---
draft: "280"
title: "起動: lazy の取得(375 件・約 681 MB)を最初の idle の後に回すと、起動が速くなるかを測り、速くなるなら入れる"
type: "Task"
milestone: "M8 起動 10 秒以内とサイズ(P1)"
parent: "033"
blocked_by: []
labels: ["startup"]
size: "M"
priority: "High"
project: "signature-studio/3"
---

## 目的

lazy の取得(manifest の `lazy` の 375 件・約 681 MB)を、engine の開始の直後ではなく、最初の idle の後に回す。それで起動(navigate から最初の idle まで)が速くなるかを測る。**3 % 以上速く、かつ、最初の idle の後の使い始め(プラグインを開く・既定の曲を開く)が遅れないなら、製品に入れる。** 速くならなければ、所見だけを commit し、製品は変えない。

## 背景

- 所見 `pm-work/findings/startup-breakdown-head.md`(2.2 節・3.4 節・5 節の 3 番)。lazy の取得は `engine_start` で始まり、`lazy_done`(navigate からの印の中央値 9,971.1 ms)で終わる。engine の idle と重なって続く。`lazy_wait` の印は 9 起動とも 0 件。効果は未測定(idle の増加 +2,842 ms が上限の目安)。
- 製品の現在の箇所(`app/src/main.ts` の `boot()`): `await client.init(...)` → `stamp('engine_start')` → `client.start()` → `startLazy(lazyRefs, lazyShared, store, recorder, keep)`。`startLazy` は、`downloadLazy`(`app/src/bundle/lazy.ts`)で、manifest の順に 1 つずつ取る(`fetchAsset`。OPFS に保存する)。
- 最初の idle の印: `app/src/main.ts` の `idle(m)` の中で、`clock.firstIdleAt === null` の時に `stamp('idle')`。
- lazy の読み込み側は engine の Worker。`app/src/engine/lazy-file.ts` では、読みがバイトの届く前に来ると、Worker のスレッドで待つ(印 `lazy_wait`。`worker.ts` の `onWait`)。
- **危険**: 取得を idle の後に回したとき、起動の間に engine が lazy を読むと、取得が始まらず、読みが待ち続ける。だから、遅らせる物は、起動の間に読まれない物に限るか、読みに来た時にその file の取得を先に始める形にする。
- 所見の時点で `lazy_wait` が 0 件だったのは、読まれなかったためとは限らない(取得が先に届いた可能性がある)。

## 読む物

- `pm-work/findings/startup-breakdown-head.md`(2.2 節・3.4 節・5 節)。
- `app/src/main.ts`(`boot()`・`startLazy`・`stamp`・`idle(m)`)。
- `app/src/bundle/lazy.ts`(`downloadLazy`)、`app/src/bundle/loader.ts`(`fetchAsset`)、`app/src/engine/lazy-file.ts`(`LazyFileFeed`・読みの待ち)、`app/src/engine/worker.ts`(`LAZY_TIMEOUT_MS`・`lazy_wait`)。
- `pm-work/findings/pr-1555-p2-app-split.md` の 3.2 節(app だけを変える変種の作り方。dist を差し替えて測り、元の dist に戻して確かめる)。
- `tools/startup-breakdown/measure.mjs`(冒頭のコメント)、`tools/e2e/run.mjs`(`--only`・`--displays`)、`tools/plugin-run/run.mjs`。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. build は 1 回(HEAD)

- `npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle`。前景で。約 65 分。
- この Issue の変更は app だけ。engine と bundle は、V0 と V1 の両方で同じ物を使う。

### 2. V0(基準)を測る

- `npm run build --prefix app` の dist(HEAD)を、`.tmp-dist-v0` に複写する(終わったら消す)。
- `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"` を 1 回(3 起動)。stderr の marks の `engine_start`・`idle`・`lazy_start`・`lazy_done` を、所見に書く。

### 3. V1(遅らせる版)を作る

- `app/src/main.ts` を変える: `startLazy` の呼び出しを、最初の idle(`stamp('idle')` の所)の後に移す。`startLazy` の引数は、`client.start()` の後で保持しておき、idle の時に呼ぶ(保持の形は作業で決める)。
- 遅らせる物と遅らせない物を決める。起動の間に engine が読む lazy を、既存の印(`lazy_wait`)と、`lazy-file.ts` の読みの記録で確かめる。読まれる物は遅らせない。または、読みに来た時にその file の取得を先に始める形にする。判定の結果を、所見に一覧で書く。
- 変えるのは `app/src/main.ts` と、必要なら `app/src/bundle/lazy.ts` だけ。`lift/` は変えない。

### 4. V1 を測る

- `npm run build --prefix app`(V1 の dist)。V0 と同じ条件で、`measure.mjs` を 1 回(3 起動)。
- 表にする: `navToIdleMs`・`phases.idle`(`wasm_instantiated → idle`)・`lazy_done`(navigate からの印)の中央値と範囲。V0 と V1 の行を、所見の表の `| V0 |` と `| V1 |` の行にする。
- 判定: V1 の `navToIdleMs` の中央値が、V0 より **3 % 以上**速い。

### 5. 使い始めが遅れないことを確かめる

- V1 の dist で、`node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2`(受け入れの式と同じ)と、`node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" --scene c` を行う。結果を所見に書く。

### 6. 入れるかを決める

- 4 の判定と 5 の確認が両方通れば、V1 を残して commit する。
- 通らなければ、`app/src/main.ts` の変更を作業ツリーから消す(commit しない)。所見だけを commit する。
- どちらの場合も、最後に dist を `npm run build --prefix app` で作り直す。

### 7. 所見と commit

- `pm-work/findings/startup-lazy-defer.md` に次の節を書く: 1 測り方、2 V0 と V1 の表(行頭に `| V0 |` と `| V1 |`)、3 起動の間に読まれた lazy の一覧(確かめた範囲を含む)、4 使い始めの確認、5 判定(入れた・入れない)、6 確認できなかった物。
- 最後に `recommend:` の行を 1 つ、行頭に置く。

## 受け入れ

```accept
(cd tools/e2e && npm ci && npx playwright install chromium) && npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app && node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2 > "$RUNNER_TEMP/e2e-demo.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length>=1&&L.every((r)=>r.error===null&&r.scenarios.length>0&&r.scenarios.every((s)=>s.ok===true&&s.engineStops===0))?0:1)' "$RUNNER_TEMP/e2e-demo.jsonl" && node -e 'const s=require("fs").readFileSync("pm-work/findings/startup-lazy-defer.md","utf8");process.exit(/^\|\s*V0\s*\|/m.test(s)&&/^\|\s*V1\s*\|/m.test(s)&&/^recommend:/m.test(s)?0:1)' && bash guard/scan.sh
```

判定の基準:

- 所見 `pm-work/findings/startup-lazy-defer.md` に、行頭の `| V0 |` と `| V1 |` の行が在り、行頭の `recommend:` の行が在る。
- build が通り、起動(`boot.json`)が engine-idle・standIn が false・elapsedMs が 20,000 以下。
- 流れ A〜D: 4 行。条件が通り、B と D は welcomeClosed が true(#{{269}} の式を写す)。
- `npm test --prefix app` が通る。e2e の smoke の `file-open-demo`(DPR 1・2)が、`error` が null で、全てのシナリオの `ok` が true、`engineStops` が 0。(#{{260}} の式を写す)
- `bash guard/scan.sh` の指摘が 0 件。
- 判定は、V1 を入れたかどうかを見ない(入れない判定でも、所見が在れば通る)。

## 作業の進め方

- **3 時間 15 分を過ぎたら**、受け入れが通っていなくても、作業ツリーを commit して、報告を書いて終える。判定は受け入れの式を全部実行する(build を含む。約 2 時間 15 分)。
- build は 1 回(約 65 分)。V0 と V1 の測定は、dist を差し替えて行う。ビルドと測定は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。`git add` は 1 つずつパスを指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。新しいフラグを作らない。
- Python と OCR を使わない。
- 製品の既定の挙動を、測定のためだけに変えない。入れない判定なら、V1 を残さない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。

## 他のタスクとの関係

- #{{275}} の所見が入力。
- #{{278}}(instantiate の forwarder)と #{{279}}(V8 の設定の実験)とは、別のジョブで動く。この Issue の V0 と V1 は、同じ build の中で比べる(他の Issue の結果とは比べない)。
- #{{260}} の件: 所見 `pm-work/findings/pr-1555-measure.md` では、base で `file-open-demo` が SIGABRT で落ちた(#{{260}} の対象)。現在の main でこの行が通るかは、確かめていない。落ちた場合は、落ちた行と、その出力の `engineStops` と `error` を報告に書く。
