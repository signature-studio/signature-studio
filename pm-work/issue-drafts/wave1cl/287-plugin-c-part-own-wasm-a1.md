---
draft: "287"
title: "プラグインの C 化した部分を、プラグインごとの wasm に分ける(A1): 起動の前の取得量を、プラグインの大きさ・本数に依らなくする"
type: "Task"
milestone: "M5 内蔵のエフェクトとインストゥルメント"
parent: "021"
blocked_by: ["278"]
labels: ["plugin-builtin"]
size: "XL"
priority: "High"
project: "signature-studio/3"
---

## 目的

プラグインの C 化した部分(生成 C のうち、hybrid の lowering で wasm にできなかった関数の本体)を、engine.wasm にリンクせず、そのプラグインの wasm にリンクする。起動の前に取る量を、プラグインの大きさ・本数に依らない目録(名前・基底・大きさ)だけにする。依頼者の方針(内蔵のエフェクトとインストゥルメントを 1 プラグイン 1 wasm で、起動の後に届ける)に沿い、大きな外部のプラグインを入れる前提を作る。

## 背景

- 起動の前に取る 4 種類(engine wasm・DLL pack・seed pack・glue)のうち、プラグインに依る増えは engine wasm に入る。経路(`lift/crates/fe-build/src/main.rs` の `plan_with`): `units` ステップが、一覧に無い `m<K>-<NN>.c` を gen の出力から求め、`compile-extra` ステップが obj にし、`link` ステップが `plugins::EXTRA_OBJS` を engine の link の末尾に足す。
- 所見 `pm-work/findings/plugin-architecture-limits.md` の 1 節(A)。現在のツリーの 18 本の C 化した部分は、71 単位・2,484 関数・obj の合計 10,936,825 B。engine の中の合計は 2,966,180 B(wasm-opt の前)。寄与の大きい順は Sytrus・plugin-manager・lameenc。
- 大きなプラグインでは増えが大きい。記録では、Effector・Emphasis・FL Studio Mobile Rack FX を入れたツリーで engine.wasm が約 39 MB 増え(#1546)、Python312 のコメントを足したツリーでも増えた(#1386)。記録の値で、この機械では確かめていない。
- C 化の理由(所見 1.5 節の内訳): atomic RMW(`fle_cas`・`fle_xchg`・`fle_xadd`)が 52.0%、C ランタイムで import が未対応が 21.9%。この Issue は A1(C 化した部分を別の wasm にする)を扱う。A2(wasm にできる関数を増やす)は、この Issue の範囲外。
- 既存の仕組み: `fe-wasmgen hybrid --separate`(#1342)は、プラグインの直接の wasm を engine と別の module にする。その module は `c` だけを import し、`env.f_<va>` を提供する(`lift/crates/fe-wasmgen/src/hybrid.rs` の冒頭と 559 行付近)。`app/src/engine/xmod.ts` は、別 module を LoadLibrary の時に読んで instantiate し、`f_<va>` の import を供給する。
- `lift/runtime/fle_runtime.h`: `fle_ld`・`fle_st` は `static inline`。アドレスの読み書きは module の境界を越えない。越えるのは、非 inline の runtime 関数と、間接呼び出しの表(`lift/runtime/fle_dispatch.h`)。
- 基底は変えない。生成コードのアドレスは基底の定数で、基底の変更は #{{286}}(イメージ領域)の範囲。
- 先に #{{278}}(#1565。engine の instantiate の forwarder の組み立て)が入る。同じ境界(engine と module の間の呼び出し)を触るため。

## 読む物

- 所見 `pm-work/findings/plugin-architecture-limits.md`(1 節(A)の全部。1.4 の表・1.5 の案 A1〜A3・1.6 の測る順序)。
- 所見 `pm-work/findings/external-inventory-2026-11.md`(HeartCore と Fresh Air のコアの行)。
- `lift/crates/fe-build/src/main.rs`(`plan_with` の units・compile-extra・link ステップ)、`lift/crates/fe-build/src/plugins.rs`(`run_list`・`merge_lists`・`check_units`・`pack_args`・`EXTRA_OBJS`)。
- `lift/crates/fe-lift/src/split.rs`(単位の切り方と、省いた関数の扱い)、`lift/harness/b2d2/gen.args`。
- `lift/crates/fe-wasmgen/src/hybrid.rs`(`--separate` と `c` の import・`env.f_<va>`)、`app/src/engine/xmod.ts`(別 module の読み込み)。
- `lift/runtime/fle_runtime.h`・`lift/runtime/fle_dispatch.h`。
- `tools/plugin-run/run.mjs`(effects.* と generators.* の解決)。

## やること

### 1. 変更の前の値を測る

- HEAD のツリーで、`npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`rm -rf lift/out-app/b2d-src lift/out-app/gen`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle` を行い、`lift/out-app/bundle/raw/fl-Oz/manifest.json` の `engine.wasm.size` を読む。
- 所見 `pm-work/findings/plugin-architecture-limits.md` の `engine-wasm-baseline:` の行を、その整数に書き換える。この行は受け入れの式が読む。古い値を信じない。
- 所見の 1.4 節の表を、このツリーで測り直す(C 化の単位の数・C 化の関数の数・obj の大きさ・engine の中の大きさ。数え方は所見に書いてある)。
- 寄与の大きい順に、上位 3 本の名前と大きさを報告に書く。

### 2. 設計を決める

- 所見の 1.5 節の A1 を、次の点で決める。(i) 単位の外部参照を、engine の export からの `c` の import にする(`exports.rsp` と同じ作り方で export を足す)。(ii) 間接呼び出しの表(VA → 関数)の参照を、別 module の `f_<va>` の export に結ぶ(`app/src/engine/xmod.ts` の仕組み)。(iii) 単位の static データ・`__tls_base`・memory の共有。(iv) JSPI と setjmp(`-sSUPPORT_LONGJMP=wasm`・`-sJSPI`)の、module の境界をまたぐ扱い。(v) `fe-build` に、単位の wasm をリンクする段を足す。
- 不可能・過大なら、理由と代替(A2: C 化した関数を減らす)を所見に書いて終える。
- 採った案を、所見に「採る案:」の行として書く。

### 3. 実装と試験

- 直す物: `lift/crates/fe-build/`・`lift/crates/fe-wasmgen/`・`lift/crates/fe-lift/`・`lift/harness/`・`app/src/engine/`(別 module の読み込み)・`lift/plugins/` の値。
- 起動の前に取るのは目録(名前・基底・大きさ)だけにする。プラグインの C 化した部分の wasm は、要求された時(LoadLibrary の時)に取る。
- テスト: `lift/crates/fe-build/src/plugins.rs` の tests に、名前が `split_` で始まるテストを 1 件以上足す(例: 単位の一覧が、別 module のリンク段に入り、engine のリンク段に入らないこと)。直す前のツリーで赤になることを、報告に書く。
- 目標: Effector・Emphasis・FL Studio Mobile Rack FX・Python312 を入れたツリーで、engine.wasm の大きさが、これらを入れる前の木(`engine-wasm-baseline` の値)に近い(+10 MB 以内)こと。この目標は、これらのプラグインが main に在る時に測る。main に無い時は測れないので、報告に「確認できない」と書く。受け入れの式には入れない。

### 4. 変更の後の確認

- 受け入れの式の範囲(起動確認・流れ A〜D・plugin-run の 3 行・engine.wasm の大きさ)が通ること。
- 上の目標を測れた場合は、その値(engine.wasm の大きさ)と、測った木(どのプラグインを入れたか)を報告に書く。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.preBootBytes<=cap;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" "Sytrus" --scene c > "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length===3&&L.every((r)=>r.instantiated===true&&r.processed===true&&r.error===null&&r.engineStop===null)?0:1)' "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const fs=require("fs");const m=fs.readFileSync("pm-work/findings/plugin-architecture-limits.md","utf8").match(/^engine-wasm-baseline: (\d+)$/m);const now=JSON.parse(fs.readFileSync("lift/out-app/bundle/raw/fl-Oz/manifest.json","utf8")).engine.wasm.size;process.exit(m&&now<=Number(m[1])+10000000?0:1)' && npm test --prefix app && bash guard/scan.sh
```

判定の基準:
- 起動確認(`tools/boot-check/boot-bundle.mjs`): `state` が engine-idle、`standIn` が false、`error` が null、`elapsedMs` が 20,000 以下。
- 流れ A〜D(`tools/smoke/welcome-flow.mjs`): 4 行が揃い、条件(error・state・standIn・trapped・hostErrors・opened・preBootBytes)が通る。B と D は welcomeClosed が true。`preBootBytes` の上限は `pm-work/findings/wave2-round2.md` の `startup-cap-bytes`。
- `plugin-run`(Fruity Balance・Fruity Filter・Sytrus): 3 行。`instantiated`・`processed` が true、`error`・`engineStop` が null。
- `manifest.json` の `engine.wasm.size` が、所見の `engine-wasm-baseline:` の値 + 10,000,000 B 以下。
- `npm test --prefix app` が通る。`bash guard/scan.sh` の指摘が 0 件。

## 報告の規則

- 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。測定の値には「runner の値」と書く。
- 報告に書く: (a) 変更の前の `engine-wasm-baseline`(測った値)と、変更の後の `engine.wasm.size`、(b) 所見の 1.4 節の表の上位 3 本、(c) 採った案と、その理由、(d) 起動確認の elapsedMs と、流れ A〜D の preBootBytes、plugin-run の 3 行、(e) `split_` のテスト(直す前は赤、直した後は緑)、(f) 目標のツリーでの測定(測れたか。測れない時は理由)、(g) `bash guard/scan.sh` の結果。
- 「達成」「直った」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。出力の行を付ける。
- `lift/` に触れるため、判定が通って push されると `deploy.yml` が動く。報告の末尾に書く。

## 作業の進め方

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- 作業を始めてから **3 時間 15 分** を過ぎたら、受け入れが通らなくても、作業ツリーを commit し、所見と報告を書いて終える(判定ステップが約 2 時間 30 分かかり、3 時間 30 分を超えるとジョブの上限で取り消される)。
- build(`fe-build engine`)は、測定用(変更の前)に 1 回、変更の後に 1 回。判定ステップが受け入れで 1 回行うので、計 3 回になりうる。`fe-build engine` は 90 分を超えることがある。超えそうなら、設計・測った値・次の手順を所見に書いて commit し、終える。
- 長いコマンドは前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。`git add` は、変えたファイルを 1 つずつ指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、利用者向けの新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。
- Python と OCR を使わない。
- ベンダー名と Cloudflare の識別子を、ファイルにも報告にも書かない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author`・`GIT_*` を使わない。commit と所見に AI の署名の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。リポジトリの外に作らない。

## 他のタスクとの関係

- blocked_by: #{{278}}(#1565)。
- #{{286}}(イメージ領域と行数の上限)と並行してよい。両方が `lift/crates/fe-build/src/plugins.rs` に触れうる。衝突は、後から入る方が直す。
- 所見 `pm-work/findings/plugin-architecture-limits.md` の 1 節(A)が、この Issue の出どころ。
