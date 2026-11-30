---
draft: "275"
title: "起動(P1)ステップごとの時間を、HEAD で測り直し、増えた段を特定する(測定のみ)"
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

起動(ページを開いてから最初の idle の印まで)ステップごとの時間を、今の HEAD で、以前の測定と同じツールで測り直す。以前より増えた段を特定し、直す候補を効きの大きい順に挙げる。この Issue は測定だけで、製品は直さない。

## 背景

- 以前の測定(所見 `pm-work/findings/startup-breakdown-1329.md`)では、ページを開いてから最初の idle までが約 7.4 秒だった(`timelineIdle` の中央値 7402 ms、範囲 7364〜7554 ms)。段の中央値は、fetchWasm 1358 ms、compileWasm 372 ms、fetchPacks 1135 ms、instantiate 40 ms、idle(wasm_instantiated → 最初の idle。ゲストの起動)5445 ms。first_pixel は最初の idle の約 356 ms 後(参考)。
- 今の作業ジョブの起動の確認(`tools/boot-check/boot-bundle.mjs` の `elapsedMs`)は 11〜17 秒で、P1(10 秒以内)を超えている。ただしツールが違う(boot-bundle は 1 秒おきの poll と、idle の後の手順を含む)。同じツールで比べないと、どれだけ増えたかは言えない。
- 増えた原因は、取得量の増加(engine wasm と packs の大きさ)か、ゲストの起動の増加のどちらか、または両方になる。所見の時点から、engine wasm と packs の大きさは変わっている可能性がある(前の所見の冒頭に、旧の大きさが書いてある)。両方を分けて読む。

## 読む物

- `pm-work/findings/startup-breakdown-1329.md`(1 節の測り方、2 節ステップの表、3 節の旧の値、5 節の比べる条件、6 節の次の手順)。
- `tools/startup-breakdown/measure.mjs`(冒頭のコメント。段の定義。1 回の実行で 3 行が出る。stderr には各回の marks(first_pixel を含む、`window.__app.timeline` の全部の印)と poll の読みが出る)。
- `tools/boot-check/boot-bundle.mjs`(`elapsedMs` と `timelineIdle` の定義)。
- `app/src/main.ts`(印の説明と `hostFiles`)、`app/src/engine/hostfiles.ts`(`HostFileStats`)、`app/src/engine/fruity.ts`(engine の起動と instantiate)。
- `lift/runtime/`(`fle_` で始まる宣言。起動の間に呼ばれる host の import)。
- `.github/workflows/agent.yml` の作業ジョブの build ステップ(「rust をそろえ、app の依存を入れてビルドし、fe-build を用意する」と、それに続く fe-build ステップ)。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. build(HEAD)

- 最低限、`npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle` を、`.github/workflows/agent.yml` の作業ジョブの build ステップの順で行う。

### 2. 測る

- `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"` を 3 回実行する。1 回の実行で 3 行(3 回の起動)が出るので、計 9 行になる。stderr は、回ごとにファイルに残す。
- 段の値は、JSON の `phases`・`navToIdleMs`・`timelineIdle` に出る。first_pixel は JSON に無い。stderr の `marks` の `first_pixel` から、`first_pixel` と `idle` の差を計算する(確認できない場合は、その旨を書く)。
- 各回の並列数(`parallelism`)と `loadavg` を、所見に書く。

### 3. 前の値と並べる

- `pm-work/findings/startup-breakdown-head.md` に、表を作る。段(fetchWasm・compileWasm・fetchPacks・instantiate・idle・first_pixel(idle からの差)・navToIdleMs・timelineIdle)ごとに、今回の中央値(9 行)と範囲、前の所見の中央値(3 行)を並べる。
- `navToIdleMs` の増減を、次の 2 つに分けて書く。(i) 取得量の増加: `manifest.json` の engine wasm・seed pack・DLL pack の大きさを、今と前の所見で比べる。(ii) ゲストの起動の増加: idle ステップの増減。取得量が同じなのに `navToIdleMs` が増えたなら、増加は (ii) に入る。

### 4. ゲストの起動の中身(idle ステップ)

- wasm_instantiated → 最初の idle の間に呼ばれた host の import(`lift/runtime/` の `fle_` で始まる名前など)を、名前ごとの回数と合計の時間で上位 20 件にする。
- 既存の記録を使う: `app/src/engine/hostfiles.ts` の `HostFileStats`(opens・reads・bytes・callMs など)は、ファイルの系統の呼び出しを集計した物で、名前ごとではない。名前ごとの記録が無ければ、`lift/runtime/` の import の入口に、起動の間だけ回数と時間を数える計数を足す。
- 計数の条件: 回数の上限を付ける(名前は 256 件まで。それ以上は 1 件にまとめる)。オプションにしない。環境変数や URL パラメータで切り替えない。呼び出しの戻り値と順序は変えない。
- 結果は、所見に、名前・回数・合計 ms・1 回あたり ms の表で書く。

### 5. 直す候補(推定。直さない)

- 効きの大きい順に 5 つまで、見込みの時間(ms)つきで所見に書く。各候補の行頭に「実測」か「推定」を付け、推定は、どの測った値から計算したかを添える。
- この Issue では直さない。直すのは #{{035}} の作業。

### 6. 所見と commit

- 所見 `pm-work/findings/startup-breakdown-head.md` に、次の節を書く: 1 測り方(この Issue の手順。前の所見と違う点)、2 段階の表、3 増減の分け方、4 ゲストの起動の上位 20 件、5 直す候補、6 確認できなかった物(理由つき)。
- 最後に `recommend:` の行を 1 つ、行頭に置く(例: `recommend: 効きが大きいのは (…)。次に直すのは (…)。`)。
- 計数を足したときは、その変更も commit する。commit は段ごとに行う。

## 受け入れ

所見が、段の語と `recommend:` の行を含むことを確かめ、規則の検査を通す(1 行のコマンド)。

```accept
test -f pm-work/findings/startup-breakdown-head.md || exit 1 && node -e 'const s=require("fs").readFileSync("pm-work/findings/startup-breakdown-head.md","utf8");const k=["fetchWasm","compileWasm","fetchPacks","instantiate","idle","first_pixel","navToIdleMs"];process.exit(k.every((w)=>s.includes(w))&&/^recommend:/m.test(s)?0:1)' || exit 1 && bash guard/scan.sh || exit 1
```

判定の基準: 所見に上ステップの語が全て在り、行頭の `recommend:` の行が在り、`guard/scan.sh` の指摘が 0 件であること。判定は、受け入れの式だけを実行する(ビルドを再実行しない)。

## 作業の進め方

- 作業の最初に `date -u` を記録する。**4 時間を過ぎたら**、結果が揃わなくても、取れた物と取れなかった物(理由つき)を所見に書き、commit して終える。ジョブの上限は 5 時間 50 分で、時間切れでは報告が書けない。
- ビルドと測定は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。`sleep`・`&`・先頭の `timeout` は使わない。
- commit は段ごとに行う。`git add` は 1 つずつパスを指定する(`git add -A`・`git add .` は使わない)。
- 測った値が出るたびに、所見に追記する。
- 未 commit の変更を残さない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。計数も、オプションにしない。
- Python と OCR を使わない。
- 製品の既定の起動の動作を、測定のためだけに変えない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。
- 一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- 内部の台帳の ID・URL・ベンダーの名前・クラウドの識別子を、ファイルと所見に書かない。

## 他のタスクとの関係

- blocked_by は無い(起動は即時)。
- #{{034}}(前の測定。測り方の確定)の後続。この所見は、#{{035}}(P1 の直し)の入力になる。この Issue は #{{035}} を変えない。
- #{{276}}(link の memory)と並行してよい(それぞれ別のジョブで動く)。
