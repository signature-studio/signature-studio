---
draft: "283"
title: "起動: lazy の取得を最初の idle の後に回す(約 17 % 速くなる見込み)を製品に入れる。idle の後の使い始めが遅れないことを、交互の測定で確かめる"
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

lazy の取得(manifest の `lazy` の 375 件・約 681 MB)を、engine の開始の直後ではなく、最初の idle の後に回す。それで起動(navigate から最初の idle まで)が速くなるかを、**交互の測定**で確かめる。**速くなり、かつ、最初の idle の後の使い始め(既定の曲を開く・プラグインを開く)が遅れないなら、製品に入れる。** どちらかが通らなければ、製品は変えず、所見だけを commit する。

## 背景

- 前の Issue #1567 の所見 `pm-work/findings/startup-lazy-defer.md`: 同じ engine・bundle で、今の HEAD(V0)と、最初の idle の後に lazy を取る版(V1)を、V0 を先に 3 起動ずつ測った。navToIdleMs の中央値は、V0 18,393.7 ms、V1 15,240.6 ms(−17.1 %)。ただし、V0 と V1 を交互に測っていない。最初の idle の後の使い始めは、測っていない。そのため、製品には入れなかった。
- V1 の変更は、`app/src/main.ts` の `boot()` で、`startLazy(...)` の呼び出し(今は `engine_start` の直後)を、最初の idle の印(`clock.firstIdleAt` を決める所)の後に移すこと。引数(`lazyRefs`・`lazyShared`・`store`・`recorder`・`keep`)は、その時まで保持する。所見の作業ツリーの差分は戻してあり、commit されていない。所見の 3 節と 5 節の記述から作り直す。
- **危険**: 最初の idle の前に、engine が lazy のバイトを要る読みをすると、取得が始まるまで読みが待つ(`lazy_wait` の印。待ちは最大 120 秒)。だから、**起動の間(最初の idle の前)にバイトが要る読みがある lazy は、遅らせない**。開く・stat だけの呼びは待たない(`app/src/engine/lazy-file.ts` の設計)ので、遅らせてよい。
- 所見の V1 の 3 起動では、`lazy_wait` の印は 0 件だった。起動の間にバイトが要る読みは無かった(3 起動の範囲で)。ただし、読まれた file の名前の一覧は確かめていない。

## 読む物

- `pm-work/findings/startup-lazy-defer.md`(全部)。`pm-work/findings/startup-breakdown-head.md`(2.2 節・3.4 節・5 節)。
- `app/src/main.ts`(`boot()`・`startLazy`・`stamp`・最初の idle の処理)。
- `app/src/bundle/lazy.ts`(`downloadLazy`)、`app/src/bundle/loader.ts`(`fetchAsset`)、`app/src/engine/lazy-file.ts`(`LazyFileFeed`・読みの待ち)、`app/src/engine/worker.ts`(`LAZY_TIMEOUT_MS`・`lazy_wait`)。
- `pm-work/findings/pr-1555-p2-app-split.md` の 3.2 節(dist を差し替えて測る方法)。
- `tools/startup-breakdown/measure.mjs`(冒頭のコメント)、`tools/e2e/run.mjs`(`--only`・`--displays`。出力の `scenarios[].ms` と `notes`)、`tools/plugin-run/run.mjs`(冒頭のコメント)。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. build は 1 回(HEAD の engine と bundle)

- 前景で、次の順に行う: `npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`rm -rf lift/out-app/b2d-src lift/out-app/gen`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle`。
- `fe-build engine` は 90 分を超えることがある(所見 `startup-lazy-defer.md` の 1 節)。90 分で止まったら、止まった段だけを、所見の 1 節に書いた方法で手で完了させ、その手順を所見に書く。engine と bundle は、この 1 回だけ作る。作り直さない。
- V0 と V1 は、この bundle を使い、`app/dist` を差し替えて測る(所見 `pr-1555-p2-app-split.md` の 3.2 節の方法)。

### 2. V0(今の HEAD)の dist を保存する

- `npm run build --prefix app` の dist(HEAD の app)を `.tmp-dist-v0` に複写する。

### 3. V1 を作る(`app/src/main.ts` だけ)

- `startLazy` の呼び出しを、最初の idle の後に移す。引数は保持する。
- **起動の間に、バイトが要る読みの file の名前を一覧にする。** `app/src/engine/lazy-file.ts` と `app/src/engine/worker.ts` の読みの経路に、最初の idle の前の読みを記録する診断を一時的に入れる。診断の差分は commit しない。測った後に消す。一覧が空でなければ、その file の取得は起動の間に残す(遅らせない)。一覧と判定を、所見に書く。
- 変えるのは `app/src/main.ts` と、必要なら `app/src/bundle/lazy.ts`。`lift/` と `tools/` は変えない。
- `npm run build --prefix app` の dist を `.tmp-dist-v1` に複写する。

### 4. 速さを、交互に測る

- `app/dist` を、`.tmp-dist-v0` または `.tmp-dist-v1` の複写に差し替えてから、`node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"` を実行する(1 回の実行で 3 起動)。
- **V0・V1・V0・V1・V0・V1 の順に、計 6 回実行する。** 差し替えは `rm -rf app/dist && cp -r .tmp-dist-v0 app/dist` のように行う(複写は `.tmp-*` に残す)。
- 版ごとに 9 起動(3 回 × 3 起動)の `navToIdleMs` の中央値と範囲を、表にする(行頭を `| V0 |` と `| V1 |` にする)。列は、navToIdleMs の中央値・範囲、`phases.idle` の中央値、`phases.instantiate` の中央値、stderr の `lazy_wait` の件数。
- **判定: V1 の navToIdleMs の中央値が、V0 より 8 % 以上速い**(V1 ≤ V0 × 0.92)。

### 5. 使い始めが遅れないことを、交互に測る

- 版を差し替えて、`node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2 > .tmp-e2e-<版>-<回>.jsonl` を、V0・V1・V0・V1 の順に計 4 回(各版 2 回ずつ)行う。1 回で、DPR 1 と DPR 2 の 2 行が出る。
- 比べる値(各版の 2 回・2 行の平均): (i) 各行の `scenarios[].ms`(file-open-demo の所要時間。起動を含む)。(ii) 各行の `notes` の `demo open true after N ms` の N(既定の曲が開いてから、デモの曲が開くまでの時間)。
- **判定: V1 の (i) と (ii) が、V0 の 1.20 倍以下。** V1 の e2e で `file-open-demo` が ok でない(`error` が null でない、または `engineStops` が 0 でない)なら、V1 は入れない。
- 音が出るまでは、この e2e では見ていない。所見に「音が出るまでは確認できない」と書く。

### 6. 入れるかを決める

- 4 の判定と 5 の判定が両方通れば、V1 を製品に残して commit する。
- どちらかが通らなければ、V1 の差分を作業ツリーから消す(パスを指定して `git checkout -- app/src/main.ts` など。`git stash` は使わない)。所見だけを commit する。
- 最後に `npm run build --prefix app` で dist を作り直す(残した版の dist になる)。

### 7. 所見と commit

- `pm-work/findings/startup-lazy-defer-2.md` に次の節を書く: 1 測り方(build・dist の差し替え・測定の回数)、2 V0 と V1 の表(行頭の `| V0 |` と `| V1 |`)、3 起動の間にバイトが要る読みの一覧(名前と判定)、4 使い始め(file-open-demo の 2 回ずつの値と N)、5 判定(入れた・入れない)、6 確認できなかった物(理由つき)。
- 最後に `recommend:` の行を 1 つ、行頭に置く。

## 受け入れ

```accept
(cd tools/e2e && npm ci && npx playwright install chromium) && npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" --scene c > "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length===2&&L.every((r)=>r.instantiated===true&&r.processed===true&&r.error===null&&r.engineStop===null)?0:1)' "$RUNNER_TEMP/plugin-run.jsonl" && node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2 > "$RUNNER_TEMP/e2e.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length>=1&&L.every((r)=>r.error===null&&r.scenarios.length>0&&r.scenarios.every((s)=>s.ok===true&&s.engineStops===0))?0:1)' "$RUNNER_TEMP/e2e.jsonl" && node -e 'const s=require("fs").readFileSync("pm-work/findings/startup-lazy-defer-2.md","utf8");process.exit(/^\|\s*V0\s*\|/m.test(s)&&/^\|\s*V1\s*\|/m.test(s)&&/^recommend:/m.test(s)?0:1)' && bash guard/scan.sh
```

判定の基準:

- 所見 `pm-work/findings/startup-lazy-defer-2.md` に、行頭の `| V0 |` と `| V1 |` の行が在り、行頭の `recommend:` の行が在る。
- build が通り、起動(`boot.json`)が engine-idle・standIn が false・elapsedMs が 20,000 以下。
- 流れ A〜D: 4 行。条件が通り、B と D は welcomeClosed が true。
- plugin-run の 2 行(Fruity Balance・Fruity Filter): instantiated と processed が true、error と engineStop が null。
- `npm test --prefix app` が通る。e2e の smoke の `file-open-demo`(DPR 1・2)が、error が null で、全てのシナリオの ok が true、engineStops が 0。
- `bash guard/scan.sh` の指摘が 0 件。
- 判定は、V1 を入れたかどうかを見ない(入れない判定でも、所見が在れば通る)。

## 作業の進め方

- 作業を始めてから **3 時間 15 分を過ぎたら**、受け入れが通らなくても、作業ツリーを commit して、報告を書いて終える。
- 判定(受け入れの式の全部。build を含み、約 2 時間 15 分)は、作業の後に、同じジョブの最終ステップで行われる。ジョブの上限は、`.github/workflows/agent.yml` の `work` の `timeout-minutes`(350 分)。
- ビルド・測定・e2e は、前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。`git add` は 1 つずつパスを指定する(`git add -A`・`git add .` は使わない)。診断の差分と `.tmp-*` は commit しない。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。新しいフラグを作らない。
- Python と OCR を使わない。
- 製品の既定の挙動を、測定のためだけに変えない。入れない判定なら、V1 を残さない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。

## 他のタスクとの関係

- 前の Issue #1567 の続き。この Issue の V0 と V1 は、同じ bundle の中で比べる(他の Issue の結果とは比べない)。
- #1565(instantiate の forwarder)・#1566(`(program)` の原因)・#1568(`fe-build engine` の時間)とは、別のジョブで動く。製品の同じ行を触るなら、commit の前に `git pull --no-rebase --no-edit` で main を取り込み、衝突を直す。
- `file-open-demo` が V0 でも V1 でも落ちるなら、V1 の差ではない。その旨と、落ちた行の `error` と `engineStops` を所見に書く。
