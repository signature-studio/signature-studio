---
draft: "278"
title: "起動: engine の instantiate の forwarder の組み立て(約 3.4 秒)を、build 時に作る形か、不要にする形に変える"
type: "Task"
milestone: "M8 起動 10 秒以内とサイズ(P1)"
parent: "033"
blocked_by: []
labels: ["startup"]
size: "XL"
priority: "High"
project: "signature-studio/3"
---

## 目的

起動(P1)の engine の instantiate(`engine_start` から `wasm_instantiated` まで)を短くする。中央値を、今の 3,446.6 ms から **1,500 ms 以下** にする。直し方は、engine の import を供給する forwarder の組み立てを、build 時に作る形にするか、組み立て自体を要らない形にする。プラグインの遅延の読み込み(実モジュールを使う時に読む)と、JSPI の挙動は変えない。

## 背景

- 所見 `pm-work/findings/startup-breakdown-head.md`(HEAD ステップの測り直し。9 起動の中央値)。instantiate は **3,446.6 ms**(範囲 3,353.0〜3,724.5 ms)。前の所見の 40 ms から増えた分は、所見 3.3 節のとおり、この組み立てによると見られる(コードの位置とプロファイルからの推定。取得量の増加ではない)。
- engine の wasm は、import を 405,795 件持つ。そのうち **405,737 件が `env.f_<va>`**(関数)。残りの 58 件は env と wasi の import(内訳は所見 3.3 節)。
- 組み立ての流れ: `app/src/engine/fruity.ts` の `instantiateWasm` が、`WebAssembly.instantiate(assets.module, imports)` の前に `installXmod(imports, assets.module, xmod)` を呼ぶ。`app/src/engine/xmod.ts` の `installXmod` は、engine の `f_` の import の名前を全部集め、`XmodLoader.bind(names)` を呼ぶ。`bind` は table を作り、`forwarders(names)` で、名前の数だけの関数(table の slot を呼ぶ)を持つ wasm module を、JS の配列から組み立てる。名前は `str` で 1 つずつ符号化する。
- Worker の CPU プロファイル(1 回。ウィンドウ 3.80 秒。所見 4.2 節): `str`(名前の符号化)0.73 秒、`forwarders` 0.64 秒、GC 0.54 秒、`installXmod` 0.45 秒、V8 の forwarder の Instance 0.45 秒、`WebAssembly.instantiate`(import の解決)0.29 秒、`Module.imports` の列挙 0.19 秒、セクション helper 0.14 秒、`new WebAssembly.Module` 0.10 秒。JS と GC の分はウィンドウの約 76 %。
- この仕組みは commit `212eaf59`(2026-11-24)で入った。
- `f_<va>` の役目(`xmod.ts` のコメント): engine が呼ぶと、table の slot を経由して、その関数の実体へ進む。実体は、使う時に読まれる実モジュール(`fle_xmod_load` → `XmodLoader.loadAt`)。読まれていない slot は trap する。
- この所見は、起動の間にどの `f_<va>` が呼ばれるかを確かめていない(JS の計数では、wasm から wasm への呼び出しを数えられない)。また、**なぜ engine が 405,737 件を import するか**も確かめていない(手順 1 で確かめる)。

## 読む物

- `pm-work/findings/startup-breakdown-head.md`(3.3 節と 4.2 節)。
- `app/src/engine/xmod.ts`(全部)、`app/src/engine/fruity.ts`(`instantiateWasm` と、その前後の `importCounts`・`installHostFiles`)、`app/src/engine/startup-imports.ts`、`app/test/unit/xmod.test.ts`。
- `lift/crates/fe-wasmgen/src/hybrid.rs`(冒頭のコメント。`f_` の名前の生成と `exports.rsp`)、`lift/crates/fe-build/src/plugins.rs`(`XMOD_DIR`)、`lift/crates/fe-build/src/main.rs`(`engine` と `bundle` ステップ)。
- `lift/harness/two/xmod_glue.c`、`lift/harness/two/main_two.c`(`fle_realmod_map_image`)、`lift/harness/web/fruity/fle_idle_lib.js`。
- `grep -rn xmod lift app --include=*.ts --include=*.rs --include=*.c --include=*.js | head -30` で、他の場所も探す。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. 原因を確かめる(直す前)

- 405,795 件の import を、一時の計数スクリプト(`.tmp-*` に置き、終わったら消す)で数える: `f_<va>` の件数、xmod の module が export する名前の件数(`lift/out-app/xmod` の wasm の export)、残りの import の件数。
- `f_<va>` が engine の wasm に import される仕組みを、`hybrid.rs` と `fe-build` ステップで確かめ、所見に 3〜5 行で書く。確かめたことと推定を分けて書く。
- 起動の間に呼ばれる `f_<va>` の数は、JS の計数では数えられない。確かめられなければ、「確認できない」と書く。

### 2. 設計を決める(所見に、候補ごとの見込みと採否の理由を書く)

候補(1 つ、または組み合わせ):

- (a) forwarder の wasm を build 時に作り、起動の時は取得して `WebAssembly.compile` するだけにする(JS で組み立てない)。新しい asset が増えるなら、起動の前に取る量と、`pm-work/findings/wave2-round2.md` の `startup-cap-bytes` への影響を所見に書く。
- (b) 名前の符号化を 1 回だけにし、`WebAssembly.Module.imports` の列挙をやめる(名前の表は build の出力から取る)。
- (c) 供給する `f_<va>` を、xmod の実モジュールが export する名前に限り、残りは同じ形の trap の関数で埋める(起動の間に呼ばれないことを、手順 1 の計数で確かめた上で)。
- (d) engine が 405k 件の関数を import する形を、table を共有する形に変える。大きな変更。(a)〜(c) で目標に届くなら採らない。届かない理由を所見に書いてから採る。

制約:

- JSPI の前提を崩さない: 呼び出しの間に JS のフレームを挟まない(forwarder は wasm の関数のままにする)。
- 実モジュールの遅延の読み込み(使う時に読み、table の slot を埋める)の挙動を変えない。
- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。

### 3. 実装

- 変更ステップごとに commit する。`git add` は 1 つずつパスを指定する。
- `app/test/unit/xmod.test.ts` を、変えた形に合わせる(テストを弱めない。必要なら増やす)。

### 4. 測る(同じツールで)

- `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"` を 1 回(3 起動)。`phases.instantiate` の中央値を所見に書く。基準は所見の 3,446.6 ms(同じ runner の値)。
- 目標は中央値 1,500 ms 以下。届かなければ、届かない理由と、残りの内訳(V8 の Instance・instantiate・Module の時間)を書く。
- `idle` と `navToIdleMs` も、同じ表に書く(挙動の変化の確認)。

### 5. 挙動を確かめる

- 受け入れの式の中の、起動の確認・流れ A〜D・`plugin-run` の 2 行・`npm test --prefix app`・`guard/scan.sh` を、最後に、同じ bundle で通す。

### 6. 所見と commit

- `pm-work/findings/startup-instantiate-forwarders.md` に、1〜5 の結果を書く。最後に `recommend:` の行を 1 つ、行頭に置く。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/startup.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const v=L.map((r)=>r.phases.instantiate).filter((x)=>typeof x==="number").sort((a,b)=>a-b);process.exit(L.length===3&&L.every((r)=>r.error===null)&&v.length===3&&v[1]<=1500?0:1)' "$RUNNER_TEMP/startup.jsonl" && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" --scene c > "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length===2&&L.every((r)=>r.instantiated===true&&r.processed===true&&r.error===null&&r.engineStop===null)?0:1)' "$RUNNER_TEMP/plugin-run.jsonl" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app && test -f pm-work/findings/startup-instantiate-forwarders.md && node -e 'process.exit(/^recommend:/m.test(require("fs").readFileSync(process.argv[1],"utf8"))?0:1)' pm-work/findings/startup-instantiate-forwarders.md && bash guard/scan.sh
```

判定の基準:

- 起動(`boot.json`): engine-idle、standIn が false、elapsedMs が 20,000 以下。
- 測定(`startup.jsonl`、3 行): error が全て null。`phases.instantiate` の中央値(3 つの値の真ん中)が 1,500 以下。
- `plugin-run`(Fruity Balance・Fruity Filter。`--scene c`): 2 行。instantiated と processed が true、error と engineStop が null。
- 流れ A〜D: 4 行。条件が通り、B と D は welcomeClosed が true(#{{269}} の式を写す)。
- `npm test --prefix app` が通る。所見 `pm-work/findings/startup-instantiate-forwarders.md` があり、行頭の `recommend:` の行が在る。`bash guard/scan.sh` の指摘が 0 件。

## 作業の進め方

- **3 時間 15 分を過ぎたら**、受け入れが通っていなくても、作業ツリーを commit して、報告を書いて終える。判定は受け入れの式を全部実行する(build を含む。約 2 時間 15 分)。
- build は 2 回まで(engine 約 35 分・bundle 約 27 分)。`npm run build --prefix app`・`cargo build --release --locked --manifest-path lift/Cargo.toml`・`lift/target/release/fe-build engine`・`lift/target/release/fe-build bundle` は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。
- Python と OCR を使わない。
- クラウドの資格情報・アカウントの識別子・ホスト名・キーを、ファイルと所見に書かない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。

## 他のタスクとの関係

- blocked_by は無い(起動は即時)。
- #{{275}} の所見が入力。#{{279}}(V8 の設定の実験)と #{{280}}(lazy の取得の遅らせ)は、別のジョブで動く。この Issue は `app/src/engine/`・`app/test/unit/` と、`lift/` の build ステップを中心に変える。
