---
draft: "271"
title: "プラグインの C 化した部分を、プラグインごとの lazy の wasm に分ける: 起動の前の取得量を、プラグインの数に依らなくする"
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

依頼者の方針: 内蔵のエフェクトとインストゥルメントを、1 プラグイン 1 wasm で、起動の後に届ける(lazy)。プラグインの DLL・wasm・seed・Data は、既に lazy で、起動の前には入らない(#{{259}} の実測)。しかし、プラグインの C 化した部分(生成 C のうち、wasm にできなかった関数の本体)が engine.wasm にリンクされ、起動の前に取る量を、プラグインを足すたびに増やす。

この Issue は、その C 化した部分を、プラグインごとの lazy の wasm に移し、起動の前に取るのを、プラグインの数に依らない目録(名前・基底・大きさ)だけにする。

## 背景

- 起動の前に取る 4 種類は、engine wasm・DLL pack(固定の 8 DLL)・seed pack・glue。プラグインに依る増えは engine wasm に入ると推定する(確かめは「やること」1)。
- 経路(コードで確認。`lift/crates/fe-build/src/main.rs` の `plan_with`): 一覧に無い単位 `m<K>-<NN>.c` を、`units` ステップが gen の出力から求め、`compile-extra` ステップが obj にし、`link` ステップが engine の link の末尾に足す。gen-all は `lowered-all.txt`(fe-wasmgen が wasm にした関数)の本体を C から抜く。残るのが C 化した部分。
- 単位の数は、C 化した部分の大きさを表さない。単位の切り方は、省く前の生成 C の大きさで決まる(`lift/crates/fe-lift/src/split.rs` の冒頭)。
- 規模の記録(この機械では測っていない): 単位 98 本、obj 22,077,694 B。プラグイン 1 本あたりの起動前の増加は、3 本で 250,750 B(#1439)。FLEX の補助の C 化した部分は +21.4 MB(#1554)。本の差が大きい。最初の仕事は、この差を測ること。
- 既存の仕組み(#1342): `fe-wasmgen hybrid --separate` は、プラグインの直接の wasm を engine と別の module にする。その module は `c` だけを import し、`env.f_<va>` を提供する(`lift/crates/fe-wasmgen/src/hybrid.rs` の冒頭と、`app/src/engine/xmod.ts` の冒頭)。C 化した部分を、同じ形で別 module にできるかが、この Issue の設計の問い。
- 制約(コード。`lift/crates/fe-lift/src/lib.rs` の `ea`): 生成 C は RIP 相対のアドレスを、基底の絶対の定数で書く。だから、基底は build の時の固定のまま。基底を変えるのは #{{272}}(イメージ領域)の範囲。この Issue は基底を変えない。
- `fle_ld`・`fle_st` は `static inline`(`lift/runtime/fle_runtime.h`)。アドレスの読み書きは module の境界を越えない。越えるのは、非 inline の runtime 関数と、間接呼び出しの表。
- 所見: `pm-work/findings/plugin-architecture-limits.md` の (A) 節(プラグインごとの表・設計の選択肢 A1〜A3・測る順序)。

## やること

### 1. 測る(最初の build は、変更の前のツリーで)

1. 変更の前のツリーで `fe-build engine` と `fe-build bundle` を行い、`lift/out-app/bundle/raw/fl-Oz/manifest.json` の `engine.wasm.size`(復号後の大きさ)を読む。所見 `pm-work/findings/plugin-architecture-limits.md` の `engine-wasm-baseline:` の行を、その整数の行に書き換えて commit する(変更より前の commit)。
2. プラグインごとの C 化した部分の表を、所見の (A) 節に書く。既存の 18 行の表の「C 化した部分」の列を埋める(行を足してよい)。列: 本体の key・C 化した単位の数(`lift/out-app/plugins/extra-units.txt` の行数。プラグインの module ごと)・C 化した関数の数(生成 C の関数の数 − `lift/out-app/plugins/lists/lowered-<key>.txt` の行数。数え方を所見に書く)・obj の大きさ・engine.wasm の中の大きさ(wasm の関数ごとの大きさ。ツールは `tools/` の既存の物を探す)。obj の大きさだけで決めない。
3. 寄与の大きい順に 3 本の名前と大きさを、報告に書く。

### 2. 設計を決める

所見の (A) 節の案 A1(別 module にする)・A2(wasm にできる関数を増やす)・A3(併用)から、表を見て 1 つを選ぶ。所見に「採る案:」の行を書く。

- A1 を選ぶなら、必要なこと: 単位の外部参照を `c`(engine の export)からの import にする。export の一覧は、今の `exports.rsp` と同じ作り方で足す。間接呼び出しの表から、別 module の `f_<va>` への結び付け(`app/src/engine/xmod.ts` の仕組み)。`__tls_base`・memory の共有。JSPI と setjmp の扱い。
- 不可能・過大なら、理由と代替(C 化した関数を最小にする: プラグインごとの `omit` と `lowered` の見直し)を所見に書いて止まる。

### 3. 実装と試験

- 直す物: `lift/crates/fe-build/`・`lift/crates/fe-wasmgen/`・`lift/crates/fe-lift/`・`lift/harness/`・`app/src/engine/`(別 module の読み込み)・`lift/plugins/` の値。
- 起動の前に取るのは目録(名前・基底・大きさ)だけにする。プラグインの C 化した部分の wasm は、要求された時(LoadLibrary の時)に取る。
- テスト: `lift/crates/fe-build/src/plugins.rs` の tests に、名前が `split_` で始まるテストを 1 件以上足す(例: 単位の一覧が、別 module のリンク段に入り、engine のリンク段に入らないこと)。直す前のツリーで赤になることを、報告に書く。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" --scene c > "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length===2&&L.every((r)=>r.instantiated===true&&r.processed===true&&r.error===null&&r.engineStop===null)?0:1)' "$RUNNER_TEMP/plugin-run.jsonl" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.elapsedMs<=20000&&r.preBootBytes<=cap&&(!/^[BD]$/.test(r.flow)||r.welcomeClosed===true);process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(L.find((r)=>r.flow===f)))?0:1)' "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const m=fs.readFileSync("pm-work/findings/plugin-architecture-limits.md","utf8").match(/^engine-wasm-baseline: (\d+)$/m);const now=JSON.parse(fs.readFileSync("lift/out-app/bundle/raw/fl-Oz/manifest.json","utf8")).engine.wasm.size;process.exit(m&&now<Number(m[1])?0:1)' && npm test --prefix app && bash guard/scan.sh
```

判定の基準:
- 起動確認(`tools/boot-check/boot-bundle.mjs`): `state` が engine-idle、`standIn` が false、`error` が null、`elapsedMs` が 20,000 以下。
- ツール(`tools/plugin-run/run.mjs`)の 2 行: Fruity Balance と Fruity Filter。`instantiated`・`processed` が true、`error`・`engineStop` が null。Sytrus(generator)は、このツールが名前で解決しない(#1553 が直す)。Sytrus の分は、流れ A〜D の `preBootBytes` で見る(bundle に入っている)。
- 流れ A〜D(`tools/smoke/welcome-flow.mjs`)の 4 行: 条件(error・state・standIn・trapped・hostErrors・opened・elapsedMs・welcomeClosed)が通り、`preBootBytes` が `pm-work/findings/wave2-round2.md` の `startup-cap-bytes` 以下。
- engine.wasm の復号後の大きさ(manifest の `engine.wasm.size`)が、所見の `engine-wasm-baseline:` の値より小さい。
- `npm test --prefix app` が通る。`bash guard/scan.sh` の指摘が 0 件。

## 読む物

- `pm-work/findings/plugin-architecture-limits.md`(A 節。この Issue の出どころ)。
- `lift/crates/fe-build/src/main.rs`(`plan_with` の units・compile-extra・link ステップ)、`lift/crates/fe-build/src/plugins.rs`(`run_list`・`merge_lists`・`check_units`・`pack_args`)。
- `lift/crates/fe-lift/src/split.rs`(単位の切り方と omit)、`lift/harness/b2d2/gen.args`。
- `lift/crates/fe-wasmgen/src/hybrid.rs`(`--separate` と `c` の import・`env.f_<va>`)、`app/src/engine/xmod.ts`(別 module の読み込み)。
- `lift/runtime/fle_runtime.h`(`fle_ld`・`fle_st` は inline)。

## 報告の規則

- 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。
- 測定の値には「runner の値。この機械とは別枠」と書く。
- 報告に書く: (a) 変更の前の `engine-wasm-baseline` の値と、変更の後の manifest の `engine.wasm.size`、(b) プラグインごとの表(所見の (A) 節の列を埋めたもの)の上位 3 本、(c) 採った案と、その理由、(d) 起動確認の elapsedMs、流れ A〜D の 4 行、ツールの 2 行、(e) 試験 `split_` の結果(直す前は赤、直した後は緑)、(f) `bash guard/scan.sh` の結果。
- 「達成」「直った」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。出力の行を付ける。
- 報告の末尾に、判定が通って push されると `deploy.yml` が動く(`lift/` に触れるため)と書く。

## 制約

- 製品に、利用者向けの新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。
- Python・OCR を使わない。
- sleep・timeout のコマンド・nohup・末尾の `&` を使わない。一時ファイルは `.tmp-*` に置き、終わったら消す。
- `git add` は、変えたファイルを 1 つずつ指定する(`git add -A`・`git add .` は使わない)。
- commit の名義は、環境の git の設定のまま。commit・所見に AI の署名の行を付けない。必要の無いブランチを作らない。
- この機械で製品のビルドや測定をしない。製品の作業は Actions の作業ジョブで行う。

## 作業の進め方

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- ビルド(`fe-build engine`)は、変更の前のツリーで 1 回(測定)、直したツリーで 1 回(受け入れ)。判定ステップがもう 1 回走るため、計 3 回になりうる。長いコマンドはフォアグラウンドで直接実行し、シェルツールの `timeout` 引数に 5400000 を渡す。背景で起動して待たない。
- 作業を始めてから 3 時間 15 分を過ぎたら、受け入れが通らなくても、作業ツリーを commit し、報告を書いて終える。
- 受け入れが通らなくても、作業の最後に作業ツリーを commit する。未 commit の変更が残ると、判定は失敗する。

## 他のタスクとの関係

- blocked_by: なし。
- #{{272}}(イメージ領域)と並行してよい。両方が `lift/crates/fe-build/src/plugins.rs` に触れうる。衝突は、後から入る方が直す。
- #{{259}}(#1545)の `pack_args` の変更と重なりうる。
