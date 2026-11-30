---
draft: "281"
title: "`fe-build engine` の時間を、段ごとに測り、60 分以内に縮める(並列化・不要な段の除去・コンパイルの結果の再利用)"
type: "Task"
milestone: "M8 起動 10 秒以内とサイズ(P1)"
parent: "033"
blocked_by: []
labels: ["startup"]
size: "L"
priority: "High"
project: "signature-studio/3"
---

## 目的

`fe-build engine`(engine の build)の全体の実時間を、4 vCPU の runner で **3,600 秒(60 分)以内** にする。段ごとの実時間と CPU の使用率を測れるようにし、CPU を使い切っていない直列ステップを並列にし、コンパイルの結果を再利用できる形にする。**出力(`lift/out-app/web/engine.wasm`)のバイト列は変えない。**

## 背景

- `fe-build engine`(`lift/crates/fe-build/src/main.rs` の `engine()`)は、段(`plan_with` の `Stage`)を順に走らせる。並列ステップは `run_parallel` で `available_parallelism()` 個(runner では 4)のワーカーを立てる。直列ステップは 1 つずつ走らせる。
- 依頼時点の実測(段の時間の幅。秒。runner と日で変わる): lists 177〜230、blend2d-compile 26〜28、gen 107〜138、compile 517〜552、compile-extra 30〜51、hybrid-n0 715〜875、link 284〜709、wasm-opt 95〜429、hybrid 1047〜2100(最長)。合計は約 60〜110 分。
- engine の時間は、e2e の build(約 96 分)と、各 Issue の判定(受け入れの中で build を 1 回やり直す)に比例して効く。作業者のシェルの `timeout` の上限(90 分)を超えて、作業が止まった例がある。
- `hybrid-n0` と `hybrid` は、`lift/crates/fe-wasmgen/src/hybrid.rs` の `n0()`・`hybrid()` の `for m in &modules` のループで、モジュールごとに直列に処理する。`compile_module` は子プロセスではなく、同じ process の `compile_cli` を呼ぶ。`hybrid` は、モジュールごとの `wasm-opt -Oz` も直列に走らせる。モジュールごとの出力のファイル名は、モジュールの名前で分かれている。
- 段の依存は、入出力のファイルで決まる: `hybrid-n0` が `lift/out-app/exports.rsp` を書き、`link` が読む。`wasm-opt` は `link` の出力(`lift/out-app/web/flengine6.wasm`)を読んで `flengine6.c.opt.wasm` を書く。`hybrid` は、それと `lift/out-app/web/link.map` を読む。
- 同じ `main.rs` を触る Issue(`link` の memory の #{{276}})が、別のジョブで同時に動くことがある。push の前に `git pull --no-rebase --no-edit` で最新を取り込み、衝突は両方の変更を残す形で解く。

## 読む物

- `lift/crates/fe-build/src/main.rs`: `Stage`・`plan_with`(段の並び)・`run_parallel`・`exec`・`engine()`。
- `lift/crates/fe-build/tests/plan/engine.txt`、同じ `main.rs` の試験 `plans_match_recorded_texts` と `the_real_plan_has_its_stages_in_order`。
- `lift/crates/fe-build/src/plugins.rs`(`generate`。`lift/out-app/plugins/hybrid.cmd` を書く)。
- `lift/crates/fe-wasmgen/src/hybrid.rs`(`n0()`・`hybrid()`・`compile_module`・`run_tool`)、`lift/crates/fe-wasmgen/src/main.rs`(`compile_cli`)。
- `lift/harness/hyb/n0.args`・`lift/harness/hyb/hybrid.cmd`・`lift/harness/hyb/h.args`・`lift/harness/web/link.rsp`・`lift/harness/web/wasm-opt-c.cmd`・`lift/harness/web/wasm-opt.args`。
- `.github/workflows/agent.yml` と `.github/workflows/e2e.yml`(`runs-on/cache` の使い方。読むだけ)。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. 段ごとの時間と CPU の使用率を測る(a)

- `engine()` ステップの行 `stage <name> took <s> s` に、使用率を足す(`stage <name> took <s> s, cpu <p> %`)。使用率は、段の間の増分で、`/proc/self/stat` の utime と stime(この process)と、cutime と cstime(待ち終えた子)の和 ÷(段の実時間 × nproc)× 100。clock tick は `getconf CLK_TCK` で確かめる。新しい crate を足さない(`--locked`)。
- 終わりに、段の表を**標準エラー**に出す(受け入れの式は標準エラーを読む)。段ごとに、段名・実時間(秒)・CPU 使用率(%)の行を並べる。最後の行は、次の形の 1 行にする(受け入れの式がこの行を読む。形を変えない): `engine total took <秒> s`(秒は小数 1 桁)。
- 既定で出す(オプションにしない)。`fe-build` に新しい引数・環境変数を足さない。
- この変更は出力を変えない(ログが増えるだけ)。

### 2. 基準を取る(HEAD の build。(a) を入れた後に 1 回)

- 次を前景で 1 回: `npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`rm -rf lift/out-app/b2d-src lift/out-app/gen`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine 2> "$RUNNER_TEMP/engine-base.log"`。
- 段の表と、`lift/out-app/web/engine.wasm` の sha256 を、所見の「基準」に書く。
- engine 1 回の時間は、依頼時点の実測で 60〜110 分。90 分の上限で打ち切られたら、ログに出た段までを基準にし、残りステップと sha256 の基準は「確認できない」と所見に書く。

### 3. 並列化と不要な段の除去(b)

- (a) の表で、CPU の使用率が 50 % 未満の直列ステップを特定し、並列にする。特に次を見る。
  - `hybrid-n0` と `hybrid`: モジュールごとのループを、ワーカーで並列にする。結果は元の順序で集め、`wasm-merge` に渡す引数の順を変えない。`compile_module` が `compile_cli` を同じ process で呼ぶので、並列にする前に、`compile_cli` が共有の状態(static・global)を持たないかを確かめる。
  - `link`・`wasm-opt`: それぞれ 1 つの emcc・wasm-opt の呼び出し。中を並列にできるかを確かめる。できないなら、段の依存(`hybrid-n0` → `link` → `wasm-opt` → `hybrid`)の中で、他ステップと重ねられるかを、入出力のファイルで確かめる。例: `hybrid-n0` が `compile` の出力を読まないかを確かめ、読まないなら重ねる。
  - 段の並びを変えたら、`plan_with`・`tests/plan/engine.txt`・`the_real_plan_has_its_stages_in_order` の期待値を、変えた形に合わせる(テストを弱めない)。
  - 出力に効かない段(同じ物を作り直す段など)があれば、取り除く候補を所見に書く。取り除くのは、出力が変わらないと確かめた物だけ。
- **出力の sha256 が、変更の前後で同じであること**(決定的な build のため)。違う変更は入れず、理由を所見に書く。
- 並列にするときは、同時に走るプロセスのメモリの合計が、runner のメモリ(15 GB)を超えないこと。`engine()` と `exec()` が設定する `NODE_OPTIONS` は変えない。

### 4. コンパイルの結果の再利用(c。build の側だけ)

- 対象: `compile` 段(`compile_unit` の emcc -c)、`compile-extra`(`CompileList`)、`blend2d-compile`(em++ -c)。
- object のキーは、入力の内容の hash にする。入力は、ソースの内容・フラグのファイルの内容・追加の引数・コンパイラの版(`emcc --version` の出力)・依存のヘッダの内容。依存のヘッダは、`-MMD -MF` の出力から取る(取れない物は、再利用しない)。キーの細部は作業で決め、所見に書く。
- 保存先は、固定の 1 か所(`lift/out-app/obj-cache/`)。キーの付いた object が在れば、コンパイルせずに複写する。無ければコンパイルし、その結果を保存する。環境変数・引数で場所を変えない。
- runner の間での保存と復元(`runs-on/cache` の設定)は、この Issue では行わない。`.github/workflows/` は読むだけにする。案は所見に書き、PM の側の作業者が行う。
- 受け入れの 60 分は、キャッシュが空の状態(冷えた build)で測る。再利用の効きは、受け入れでは見えない。効きの見込み(段の時間の幅からの計算。推定と書く)を所見に書く。

### 5. 受け入れを 1 回(変更後の測定)と所見

- 受け入れの式を、`&&` の区切りごとに前景で実行する(1 回の呼び出しが 90 分を超えるため。順序は変えない)。`fe-build engine` の表と sha256 を、基準と比べて所見に書く。
- 所見 `pm-work/findings/engine-build-time.md` に、次を書く: 1 測り方、2 段階の表(行頭を `| 基準 |` と `| 変更後 |` にして、段ごとの行を並べる)、3 効いた変更・効かなかった変更(理由つき)、4 engine.wasm の sha256(基準と変更後)、5 コンパイルの結果の再利用の案(キー・保存先・`runs-on/cache` の使い方の案・効きの見込み)、6 確認できなかった物(理由つき)。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine 2> "$RUNNER_TEMP/engine.log" && node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8");const m=s.match(/^engine total took ([0-9]+(?:\.[0-9]+)?) s$/m);process.exit(m&&Number(m[1])<=3600?0:1)' "$RUNNER_TEMP/engine.log" && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && test -f pm-work/findings/engine-build-time.md && bash guard/scan.sh
```

判定の基準:

- `fe-build engine` の標準エラー(`$RUNNER_TEMP/engine.log`)に、`engine total took <秒> s` の行が在り、秒が 3,600 以下。
- 起動(`boot.json`): engine-idle、standIn が false、elapsedMs が 20,000 以下。
- 所見 `pm-work/findings/engine-build-time.md` が在る。`bash guard/scan.sh` の指摘が 0 件。
- sha256 の一致は、式では見ない。作業者は、基準と違う変更を入れていないことを、所見と報告で示す。

## 作業の進め方

- **3 時間 15 分を過ぎたら**、受け入れが通っていなくても、作業ツリーを commit して、所見と報告を書いて終える。
- build は 2 回(基準 1 回・受け入れ 1 回)。ビルドは前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。`git add` は 1 つずつパスを指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。`fe-build` に、新しい引数・環境変数を足さない。
- Python と OCR を使わない。
- 変えるのは、`lift/crates/fe-build/`・`lift/crates/fe-wasmgen/`・`lift/harness/`(段の入力が要る場合だけ)と、`pm-work/findings/`。`app/`・`ci/`・`.github/` は変えない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author`・`GIT_*` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- 出力(`engine.wasm`)のバイト列は、上の sha256 の規則を守る。

## 他のタスクとの関係

- #{{276}}(link の acorn-optimizer の memory)と、`link` ステップの周辺を触る。別のジョブで同時に動くので、上の背景の手順で取り込んでから push する。
- #{{254}} の 2 件(第 2 波の試験 `the_second_wave_*`)は、この Issue の対象外。`cargo test -p fe-build` でその 2 件が落ちたままでも、`plans_match_recorded_texts` と `the_real_plan_has_its_stages_in_order` が通れば、この Issue の範囲では通ったとみなす。落ちたままなら、報告に書く。
