---
draft: "276"
title: "link の acorn-optimizer が使う memory を測り、減らす: `fe-build engine` が node の heap 12 GB に頼らないようにする"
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

`fe-build engine` の link ステップで、emscripten の acorn-optimizer(node)が heap を使い切る問題の根本原因を計測し、link に入る JS を減らして、必要な memory を減らす。目標は、node の heap の上限を 4 GB に戻しても build が通ること(acorn-optimizer の最大の常駐量が 3 GB 以下)。目標に届かなければ、測った値と届かない理由を所見に書く。

## 背景

- main の `e2e` の build が、`fe-build engine` の link ステップで落ちた。emscripten の acorn-optimizer(入力は link の出力の `flengine6.js`。`unsignPointers --closure-friendly --export-es6` で動く)が、node の heap 約 4 GB を使い切り、`FATAL ERROR: Ineffective mark-compacts near heap limit` で止まった。`agent.yml` の作業ジョブも同じ段を通るので、同じ失敗が起きうる。
- 応急として、`.github/workflows/e2e.yml` と `.github/workflows/agent.yml` のトップレベルに `NODE_OPTIONS: --max-old-space-size=12288` を足した。根本原因ではない。必要量は未計測で、12 GB を超える需要なら同じ失敗が出る。プラグインを足すほど需要が増える見込み。
- 最終の glue(`engine-glue.js`)は約 2.3 MB しかないのに、acorn-optimizer が 4 GB を超える。入力の `flengine6.js` が glue よりどれだけ大きいかは、未計測。
- 読んで分かったこと(所見 `pm-work/findings/acorn-heap-oom.md` の「読んで分かったこと」):
  - `lift/harness/web/link.rsp` は `-O0` と `-sMAXIMUM_MEMORY` を持つ。MAXIMUM_MEMORY が 2 GB を超えると、link の後処理で最終の JS 全体のポインタに unsigned の処理が掛かり、acorn-optimizer の `unsignPointers` が必要になる。
  - export の名前(7801 名)は、`lift/crates/fe-wasmgen/src/hybrid.rs` の `exports.rsp` から来る。hybrid モジュールの import 名を全部 link に渡している。プラグインを足すと増える。
  - `-O0` では ASSERTIONS の既定が 1 のままで、export ごとに `assert(typeof wasmExports[...])` と wrapper の行が JS に出るとみられる(推定。計測が要る)。
  - `--closure-friendly` は、コメントを残す経路を使う。メモリへの寄与は未計測。
- 製品の heap の設計(MAXIMUM_MEMORY など)を変えると、製品の動作に関わる。確かめ方は下の受け入れ(起動の確認・流れ A〜D・npm test)。依頼者の判断が要る変更は、直さず候補として所見に書く。

## 読む物

- `pm-work/findings/acorn-heap-oom.md`(事実・応急の対処・根本原因の調べ方の 4 段階階・次の一手)。
- `.github/workflows/agent.yml` と `.github/workflows/e2e.yml`(冒頭の `env: NODE_OPTIONS` と、`fe-build engine` ステップ)。
- `lift/crates/fe-build/src/main.rs`(`engine` ステップ。emcc の呼び出し。`engine-glue.js` の生成)、`lift/harness/web/glue.sed`。
- `lift/harness/web/link.rsp`(リンクの引数)、`lift/crates/fe-wasmgen/src/hybrid.rs`(`exports.rsp` の生成)。
- `tools/smoke/welcome-flow.mjs`・`tools/boot-check/boot-bundle.mjs`(冒頭のコメント)。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. 計測(所見の「根本原因の調べ方」の 1 と 2)

- 入力の大きさ: link ステップの中間の `flengine6.js` を残す。emcc 標準の環境変数 `EMCC_DEBUG=1` か `EMCC_DEBUG_SAVE=1` を、`fe-build engine` の実行にだけ付ける。これはビルドのツールの診断で、製品の経路と既定の値には、新しい環境変数を足さない。残ったファイルの大きさ(バイト)を、`flengine6-js-bytes: <整数>` の行として所見に書く。
- acorn-optimizer の最大の常駐量: emcc の debug の出力に残る acorn-optimizer の呼び出しの行を、`/usr/bin/time -v` で包み、残した中間ファイルに対して再実行する。`Maximum resident set size`(KB)を MB に直した値を、`acorn-max-rss-mb: <整数>` の行として所見に書く。
- この 2 つの値は、ビルドの log(CI の step の出力)にも残す。
- 一時の物は `.tmp-*` に置き、終わったら自分の物だけ消す。

### 2. 内訳(所見の「根本原因の調べ方」の 3)

- 中間の JS を、定義の種類ごとに、行数と合計のバイトで分ける: `function _f_` の stub、export の wrapper(`assert(typeof wasmExports` を含む行)、関数表、`wasmImports` の行、コメント、その他。分け方は作業で決める)。表を所見に書く。
- export の数(`exports.rsp` の N)を、内訳と並べて書く。

### 3. 減らす(効く物を入れる)

- 候補: (a) 不要な export を外す(`exports.rsp` の対象を減らす)。(b) export の wrapper や ASSERTIONS による JS の増え方を減らす設定の見直し。(c) `--closure-friendly` の影響を測り、効くなら外す。(d) MAXIMUM_MEMORY の変更(2 GB 以下にすると unsignPointers の経路が消える。ただし製品の heap の設計に関わるので、依頼者の判断が要る。直さず候補として書く)。
- 1 つずつ直し、その都度、acorn-optimizer の最大の常駐量を測る。効かない変更は戻す。
- 製品の動作を変える変更は、下の受け入れで確かめる。
- 目標: `fe-build engine` の前に `NODE_OPTIONS=--max-old-space-size=4096` を付けて(ワークフローの env は変えない)実行しても、build が通ること。acorn-optimizer の最大の常駐量が 3 GB 以下であること。届かなければ、測った値と届かない理由を所見に書く。応急の 12 GB は残す。

### 4. 所見

- `pm-work/findings/acorn-heap-oom.md` に、「この作業の結果」の節を追記する。内容: 計測の値、内訳の表、直した内容と、その前後の値、目標の達成(達成・届かない・確認できない)と、届かない理由、残った候補。
- 行頭の `flengine6-js-bytes: <整数>` と `acorn-max-rss-mb: <整数>` は、それぞれ 1 行だけにして、最後の状態の値を書く。直す前の値は、表の中に書く。
- 最後に `recommend:` の行を 1 つ、行頭に置く。

## 受け入れ

build と起動の確認、流れ A〜D、`npm test --prefix app`、所見の 2 つの値と `recommend:` の行、規則の検査を、順に通す(1 行のコマンド)。

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.elapsedMs<=20000&&r.preBootBytes<=cap&&(!/^[BD]$/.test(r.flow)||r.welcomeClosed===true);process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(L.find((r)=>r.flow===f)))?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app && node -e 'const s=require("fs").readFileSync("pm-work/findings/acorn-heap-oom.md","utf8");process.exit(/^acorn-max-rss-mb: \d+$/m.test(s)&&/^flengine6-js-bytes: \d+$/m.test(s)&&/^recommend:/m.test(s)?0:1)' && bash guard/scan.sh
```

判定の基準: 上の式が全て 0 で終わること。目標(4 GB の heap での build)の達成は、この式では見ない。達成・届かないは、所見の表と `recommend:` の行で報告する。

## 作業の進め方

- 作業の最初に `date -u` を記録する。**3 時間 15 分を過ぎたら**、受け入れが通らなくても、所見を書き、作業ツリーを commit して、報告を書いて終える。
- build と計測は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。`sleep`・`&`・先頭の `timeout` は使わない。
- 1 ステップの作業(計測・内訳・直し・所見)が終わるごとに commit する。`git add` は 1 つずつパスを指定する(`git add -A`・`git add .` は使わない)。
- 未 commit の変更を残さない。受け入れが通らなくても、作業ツリーを commit する。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。計測は、emcc 標準の環境変数と、ビルドのツールの診断だけで行う。
- Python と OCR を使わない。
- 製品の heap の設計(MAXIMUM_MEMORY の変更など)は、製品の動作に関わるので、確かめてから入れる。依頼者の判断が要る変更は、直さず候補として書く。
- 応急の `NODE_OPTIONS`(12 GB)は、この Issue では外さない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。
- 一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- 内部の台帳の ID・URL・ベンダーの名前・クラウドの識別子を、ファイルと所見に書かない。

## 他のタスクとの関係

- blocked_by は無い(起動は即時)。
- #{{035}}(起動の P1)と製品の起動の経路を共有する。この Issue で製品の JS の内容が変わるなら、#{{035}} の測定の前提が変わるので、所見に書く。
- #{{275}}(起動ステップごとの測定)と並行してよい(それぞれ別のジョブで動く)。
