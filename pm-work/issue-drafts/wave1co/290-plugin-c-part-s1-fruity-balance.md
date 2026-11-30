---
draft: "290"
title: "プラグインの C 化した部分を、プラグインごとの wasm に分ける(A1 ステップ階 S1): Fruity Balance 1 本で、境界(data・stack・tag・export)を通し、engine.wasm が、その 1 本の C 部分の分だけ小さくなる"
type: "Task"
milestone: "M5 内蔵のエフェクトとインストゥルメント"
parent: "021"
blocked_by: []
labels: ["plugin-builtin"]
size: "XL"
priority: "High"
project: "signature-studio/3"
---

## 目的

#1574 は、プラグインの C 化した部分を別の wasm に分ける案(A1)の設計と測定だけで閉じ、実装は入っていない。この Issue は、A1 ステップ階 S1 を、Fruity Balance の 1 本で実装する。境界(data・stack・tag・export)を通し、engine.wasm が、その 1 本の C 部分の分だけ小さくなることを、実測で示す。

依頼者の方針は、内蔵のエフェクトとインストゥルメントを 1 プラグイン 1 wasm で、起動の後に届けること。大きな C 部分を持つ本を入れる前に、この境界が要る。

## 背景

- 起動の前に取る量のうち、プラグインに依る増えは engine.wasm に入る。経路(`lift/crates/fe-build/src/main.rs` の `plan_with`): `units` ステップが、一覧に無い単位 `m<K>-<NN>.c` を求め、`compile-extra` ステップが obj にし、`link` ステップが `plugins::EXTRA_OBJS`(`lift/crates/fe-build/src/plugins.rs`)の語を engine の link の末尾に足す。
- 測った値(#1574 の木。runner の値): 33 本・単位 135・C 化の関数 4,671・obj 合計 20,595,534 B・engine 内 5,465,153 B(wasm-opt の前)。engine.wasm は 201,233,791 B。Fruity Balance の C 部分は、単位 `m11`・C 化の関数 138・engine 内 150,410 B(同じツリーの表。所見 `pm-work/findings/plugin-architecture-limits.md` の 1.4 節)。
- 大きな C 部分を持つ本では、増えが大きい。記録の値(このツリーでは確かめていない): FLEX の補助で +21.4 MB。Effector・Emphasis・FL Studio Mobile Rack FX を入れたツリーで engine.wasm が約 39 MB 増えた。外部の共有コアは、C 部分が数百 MB と見込まれる(推定)。
- 境界の測定(#1574 の木。`llvm-nm` の数): C 部分が参照する記号は 11,913 種類。うち `f_<va>` が 11,260 種類(lowered の関数。既存の env import と `app/src/engine/xmod.ts` の forwarders で足りる見込み)。`f_` 以外で engine の obj に定義が無い記号は 14 種類: `__stack_pointer`・`__c_longjmp`・`__wasm_longjmp`・`__wasm_setjmp`・`__wasm_setjmp_test`・`__indirect_function_table`・`__ashlti3`・`__lshrti3`・`__multi3`・`__udivti3`・`abort`・`fprintf`・`snprintf`・`stderr`。残りの約 639 種類は、engine の他の obj の定義(runtime の非 inline の関数と data)。C 部分の static data は 2,565 個・320,662 B(33 本の合計)。
- 既存の仕組み: `fe-wasmgen hybrid --separate`(#1342)は、プラグインの直接の wasm を engine と別の module にする。その module は `c` だけを import し、`env.f_<va>` を `app/src/engine/xmod.ts` が供給する。import の供給の形は #1565 で直った。
- `fle_ld`・`fle_st` は `static inline`(`lift/runtime/fle_runtime.h`)。アドレスの読み書きは module の境界を越えない。越えるのは、非 inline の runtime 関数と、間接呼び出しの表(`lift/runtime/fle_dispatch.h`)。
- 基底は変えない。生成コードのアドレスは基底の定数で、基底の変更は #1573(イメージ領域)の範囲。

## 読む物

- 所見 `pm-work/findings/plugin-architecture-limits.md`: 1.4 節(表の Balance の行と数え方)、1.5 節(A1)、1.7 節(境界の測定と、次の回の S1 の手順 (a)〜(e))。
- `lift/crates/fe-build/src/main.rs`(`plan_with` の units・compile-extra・link ステップ。link の引数に `exports.rsp` を入れる行)、`lift/crates/fe-build/src/plugins.rs`(`EXTRA_OBJS`・`EXTRA_UNITS`・`run_list`・`merge_lists`・`check_units`・`pack_args`・tests)。
- `lift/crates/fe-lift/src/split.rs`(単位の切り方と、省いた関数の扱い)、`lift/harness/b2d2/gen.args`。
- `lift/crates/fe-wasmgen/src/hybrid.rs`(`--separate`・`c` の import・export の名前・`--wrap`)、`app/src/engine/xmod.ts`(別 module の読み込みと forwarders)。
- `lift/runtime/fle_runtime.h`・`lift/runtime/fle_dispatch.h`。
- `pm-work/findings/startup-lazy-defer.md` の 1 節(`fe-build engine` が 90 分で止まった時の記録)。
- `pm-work/findings/wave2-round2.md`(`startup-cap-bytes` の行)。
- `tools/plugin-run/run.mjs`・`tools/smoke/welcome-flow.mjs`・`tools/boot-check/boot-bundle.mjs`・`tools/ab/run.mjs`・`tools/e2e/run.mjs`。

## やること

### 1. 変更の前の値を測る(作業の最初。HEAD のツリーで)

1. HEAD のツリーで、`npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`rm -rf lift/out-app/b2d-src lift/out-app/gen`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle` を 1 回行い、`lift/out-app/bundle/raw/fl-Oz/manifest.json` の `engine.wasm.size` を読む。
2. 所見 `pm-work/findings/plugin-architecture-limits.md` に、1.7 節の後(`## 2.` の前)で `### 1.8` の節を作る。行頭に、整数だけの行で `engine-wasm-baseline-2: <整数>`(このツリーの `engine.wasm.size`)を書く。受け入れの式が読む。古い値(`engine-wasm-baseline`)は使わない。
3. Balance の C 部分の engine 内の大きさを、`lift/out-app/web/link.map` の CODE 節で測る(入力が `lift/out-app/obj/mod/m11-*.o` の関数の大きさの和。所見 1.4 節の数え方と同じ)。`balance-c-engine-bytes: <整数>` の行で 1.8 節に書く。
4. 1.8 節に、`split-saving-bytes: <整数>` の行を書く。値は `balance-c-engine-bytes` の 0.78 倍を四捨五入した整数(0.78 は、所見 1.4 節の注の wasm-opt の縮みの比)。受け入れは、この値の 80 % 以上の縮みを求める。
5. ここまでを commit する(所見の 1.8 節だけ。build の出力は commit しない)。

### 2. 設計を決める(段階 S1。Fruity Balance の 1 本)

所見 1.5 節の A1 を、次の 5 つの点で決める。決めた形と「採る案:」の行を、1.8 節に書く。

- (i) 単位の外部参照: Balance の C 部分の `f_<va>`(lowered の関数)は、既存の env import と `xmod.ts` の forwarders で供給する形を確かめて使う。
- (ii) runtime への参照: 約 639 名の engine の定義は、engine の export にして、Balance の module から import する。export の一覧は、今の `exports.rsp` と同じ作り方で足す(現在 7,974 名)。
- (iii) stack・tag・table: `__stack_pointer`(global)・`__c_longjmp`・`__wasm_longjmp`(tag)・`__indirect_function_table`(table)は、engine の global・tag・table を import にする。obj に定義が無い残りの記号(`__wasm_setjmp`・`__wasm_setjmp_test`・`__ashlti3`・`__lshrti3`・`__multi3`・`__udivti3`・`abort`・`fprintf`・`snprintf`・`stderr`)は、engine が export できるか、module の側で持つかを決める。理由を 1.8 節に書く。
- (iv) static data: Balance の C 部分の static data の置き場を決める。最小の見込みは、engine の memory の区画に、module の起動の時に書く形。別の案を採るなら理由を書く。
- (v) `fe-build`: `plan_with` に、Balance の単位(`m11-*`)をリンクする段を足し、`plugins::EXTRA_OBJS` の Balance の分を engine の link から外す。この module は、Balance の直接の wasm と同じく、要求された時(LoadLibrary の時)に取る。起動の前に取る量は増やさない。

過大・不可能と判断したら、理由と代替を 1.8 節に書いて、その時点で commit して終える(作業の進め方を参照)。

### 3. 実装と試験

- 直す物: `lift/crates/fe-build/`(`plan_with`・`plugins.rs`・試験)、`lift/crates/fe-wasmgen/`(module の出力と、import・export の名前)、`lift/crates/fe-lift/`、`lift/harness/`(`exports.rsp` と link の引数)、`app/src/engine/`(別 module の読み込み)、`lift/runtime/`(export に要る物だけ)。
- テスト: `lift/crates/fe-build/src/plugins.rs` の tests に、名前が `split_` で始まるテストを 1 件以上足す(例: Balance の単位が、engine の link の入力(`EXTRA_OBJS`)に無く、Balance の module のリンクの入力にあること)。直す前のツリーで赤になることを確かめ、報告に、赤の出力の行と、直した後の緑の出力の行を書く。
- 起動の前に取る目録(名前・基底・大きさ)の量を増やさない。

### 4. 効きと、P2・P3 への影響(変更の後)

1. 変更の後に `fe-build engine` と `fe-build bundle` を 1 回行い、`engine.wasm.size` を読む。1.8 節に、`engine-wasm-after: <整数>` の行を書く(受け入れの式は読まない)。
2. 前後の差(`engine-wasm-baseline-2` と `engine-wasm-after` の差)を、`balance-c-engine-bytes` と比べて 1.8 節に書く。
3. 境界の呼び出し(C 部分 ↔ engine)の回数を、音の処理の 1 回あたりで計数して 1.8 節に書く。頻度が高いと判断したら、P3 の A/B を行う: `node tools/ab/run.mjs p3 <基準の bundle raw/fl-Oz> <基準の app> <変更後の bundle raw/fl-Oz> <変更後の app> 3`(基準の app の作り方は `tools/ab/base.mjs` と `tools/ab/run.mjs` の冒頭に従う)。`underrunDelta` が 0 のままであることを確かめ、出力の `pass` と中央値を報告に書く。頻度が低いと判断したら、その数と理由を書く。
4. 1.8 節に、次ステップ階の手順を書く。S2: 全てのプラグインに広げる(境界の形を汎用にする手順と、起動の前の取得量の確かめ)。S3: 大きな C 部分(Effector 系・外部の共有コア)で、効きを測る。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.preBootBytes<=cap;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" "Sytrus" --scene c > "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length===3&&L.every((r)=>r.instantiated===true&&r.processed===true&&r.error===null&&r.engineStop===null)?0:1)' "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const fs=require("fs");const m=fs.readFileSync("pm-work/findings/plugin-architecture-limits.md","utf8");const b=m.match(/^engine-wasm-baseline-2: (\d+)$/m);const s=m.match(/^split-saving-bytes: (\d+)$/m);const now=JSON.parse(fs.readFileSync("lift/out-app/bundle/raw/fl-Oz/manifest.json","utf8")).engine.wasm.size;process.exit(b&&s&&Number(s[1])>0&&now<=Number(b[1])-0.8*Number(s[1])?0:1)' && (cd tools/e2e && npm ci && npx playwright install chromium) && node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2 > "$RUNNER_TEMP/e2e.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length>=1&&L.every((r)=>r.error===null&&r.scenarios.length>0&&r.scenarios.every((s)=>s.ok===true&&s.engineStops===0))?0:1)' "$RUNNER_TEMP/e2e.jsonl" && cargo test --locked --manifest-path lift/Cargo.toml -p fe-build -- --skip the_second_wave_is_160_dlls --skip the_second_wave_with_its_data && npm test --prefix app && bash guard/scan.sh
```

判定の基準:
- 起動確認(`tools/boot-check/boot-bundle.mjs`): state が engine-idle、standIn が false、error が null、elapsedMs が 20,000 以下。
- 流れ A〜D(`tools/smoke/welcome-flow.mjs`): 4 行が揃い、error・state・standIn・trapped・hostErrors・opened が条件どおり。B と D は welcomeClosed が true。preBootBytes が `pm-work/findings/wave2-round2.md` の `startup-cap-bytes` 以下。
- plugin-run(Fruity Balance・Fruity Filter・Sytrus): 3 行。instantiated・processed が true、error・engineStop が null。
- engine.wasm の大きさ(`lift/out-app/bundle/raw/fl-Oz/manifest.json` の `engine.wasm.size`)が、1.8 節の `engine-wasm-baseline-2` の値から、`split-saving-bytes` の値の 80 % を引いた値以下。`split-saving-bytes` は 0 より大きいこと(0 以下なら落ちる)。
- e2e `file-open-demo`(4k-dpr1・4k-dpr2)の 2 行: error が null、各 scenario が ok で engineStops が 0。
- `cargo test -p fe-build`(`split_` のテストを含む。`the_second_wave_is_160_dlls` と `the_second_wave_with_its_data` の 2 テストは、イメージ領域(#1573)の範囲なので除く)、`npm test --prefix app`、`bash guard/scan.sh` の指摘が 0 件。

## 作業の進め方

- 作業の最初に `date -u` を記録する。作業ツリーに `.prior-work.md` が在れば、最初に読む。
- 作業は 3 時間で終える(判定が約 2 時間 30 分かかる。3 時間 30 分を超えると、ジョブの上限で取り消される)。
- 製品の build は、測定(変更の前)に 1 回、変更の後に 1 回。判定ステップで、もう 1 回走る。`fe-build engine` は 90 分を超えることがある。超えそうなら、`hybrid` 段の引数(`lift/out-app/plugins/hybrid.cmd` の行)で `fe-wasmgen` を直接通し、続けて残りステップを手で行ってよい(記録は `pm-work/findings/startup-lazy-defer.md` の 1 節)。
- 長いコマンドは前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。sleep・`&`・先頭の `timeout` は使わない。
- 段ごとに commit する。`git add` は、変えたファイルを 1 つずつ指定する(`git add -A`・`git add .` は使わない)。
- 1 回で終わらない前提。段階ごとに commit し、3 時間で終わらなければ、その時点の差分・設計の決定・次の手順を所見の 1.8 節に書いて commit して終える。受け入れが通らなくても、作業の最後に作業ツリーを commit する(未 commit の変更が残ると、判定は失敗する)。
- 作業の最後に main が進んでいたら、`git pull --no-rebase --no-edit` で取り込み、衝突を直して、受け入れをもう一度通す。
- 報告: 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。報告に書く: (a) `engine-wasm-baseline-2` と、変更の後の `engine.wasm.size`、(b) `balance-c-engine-bytes` と `split-saving-bytes`、(c) 決めた設計(data の置き場・stack・tag・export)と理由、(d) 起動確認の elapsedMs、流れ A〜D の preBootBytes、plugin-run の 3 行、(e) `split_` のテストの赤と緑の出力の行、(f) e2e の 2 行、(g) `bash guard/scan.sh` の結果、(h) P3 の A/B をしたか(しなかったなら計数と理由)、(i) 確認できなかった物。「達成」「直った」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。出力の行を付ける。
- 報告の末尾: `app/`・`lift/`・`ci/` に触れる commit が push されると、main の `deploy.yml` が動く。報告に書く。

## 制約

- 製品に、利用者向けの新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。
- Python と OCR を使わない。
- ベンダー名と、クラウドの識別子・アカウント ID・キーを、ファイル・commit・報告に書かない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author`・`GIT_*` を使わない。commit と所見に AI の署名の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。リポジトリの外に作らない。
- 基底は変えない(#1573 の範囲)。起動の挙動・流れ A〜D・plugin-run・e2e の挙動を変えない。
- 測る値を弱める、期待値を下げる、ウィンドウを狭める、停止や遅れを握りつぶす、の形の直しはしない。
