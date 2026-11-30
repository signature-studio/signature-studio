---
draft: "272"
title: "プラグインの DLL イメージを、使う時に address space へ割り当てる: 100 を超える大きなプラグインと外部のプラグインを、固定の領域の上限を超えて入れる"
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

依頼者の方針: 内蔵のエフェクトとインストゥルメントを、1 プラグイン 1 wasm で、各 1 GB 未満で入れる。外部のプラグイン(Serum 2・OTT・Vital)は、実行時にユーザーが持ち込む物で、build の時にイメージの基底を決められない。

今の構造では、全てのプラグインの DLL イメージが、build の時に、固定の基底で 1 つの 32 ビットの address space に並ぶ。第 2 波までで、その領域(750 MiB)は残り約 2.8% しかない。この Issue は、イメージを使う時に割り当てられる設計を決め、段階的に実装する。1 回目は、設計の所見までで終えてよい。

## 背景

- [実測] 領域: `GLOBAL_BASE` は 0x3AFD0000。Balance の基底 0xC1D0000 から 750 MiB(786,432,000 B)。
- [実測] 今の本数: 165 行(`lift/plugins` の 18 行と、第 2 波の表の 159 行の和集合)。64 KiB に切り上げた SizeOfImage の和は 764,542,976 B。残りは 21,889,024 B(2.8%)。固定の modules の 8 行を足すと 173 行で、realmod の上限 192 まで残り 19 行。
- [実測] SizeOfImage は、ファイルの大きさより大きいことがある(DirectWave は、ファイル 1,120,256 B で SizeOfImage 17,997,824 B)。上位 4 本(FL Studio Mobile ×3・DirectWave)の、ファイルに無い部分の合計は 114,219,008 B。その中身(セクション)は、この機械では確認できない。
- [コード] 基底は生成コードに入る: `lift/crates/fe-lift/src/lib.rs` の `ea`(285 行)は、RIP 相対のアドレスを `UINT64_C(<VA>)` の定数で書く(290 行)。リターンアドレスの定数と、`f_<va>` の関数名も VA から作る。基底を変えると、生成コードを作り直す必要がある。`fe-pe rebase`(`lift/crates/fe-pe/src/rebase.rs`)は DIR64 の再配置を当てるが、生成コードの定数は直らない。
- [コード] HMODULE は基底そのもの(`lift/runtime/fle_realmod.h`)。イメージは LoadLibrary の時に写す(#1341 の `fle_realmod_map_image`)。
- [コード] 基底の決まり方: `lift/crates/fe-build/src/plugins.rs` の `assign_bases`(64 KiB 単位で、前のイメージの後ろに詰める。GLOBAL_BASE を超えると止まる)。
- [コード] 行数の上限は 4 箇所: `RM_MAX 192`(`lift/runtime/fle_realmod.c`)・`SHARED_MODULE_REALMODS 192`(`fle_cursor.c`)・`MAIN_REAL_MAX 192`(`lift/harness/two/main_two.c`)・`IMG_MAX 193`(`lift/runtime/fle_seh.c`)。
- [記録] FLEX(#{{268}})を足すと、領域の超過は 18,612,224 B。
- [コード] 外部の 3 本は、build の時に `ci/artifacts.lock` の SHA-256 で取得される(`lift/crates/fe-build/src/main.rs` の `external_steps`)。依頼者の方針(実行時に持ち込む)と、今の build の取得は一致しない。
- 所見: `pm-work/findings/plugin-architecture-limits.md` の (B) 節。イメージの基底の依存、表(SizeOfImage の大きい順の上位 14)、設計の選択肢 B1〜B5、外部のプラグインの扱い、確認できなかった物。

## 読む物

- `pm-work/findings/plugin-architecture-limits.md`(B 節)。
- `lift/crates/fe-build/src/plugins.rs`(GLOBAL_BASE・`assign_bases`・`generate` の行数の検査・試験 `the_second_wave_is_160_dlls_and_fits_the_image_area`)。
- `lift/harness/web/link.rsp`(`-sGLOBAL_BASE`・`-sINITIAL_MEMORY`・`-sMAXIMUM_MEMORY`)。
- `lift/crates/fe-lift/src/lib.rs`(`ea`・`image_base`)、`lift/crates/fe-pe/src/rebase.rs`。
- `lift/runtime/fle_realmod.c`・`fle_realmod.h`・`fle_loadimage.h`・`fle_vmap.c`・`fle_seh.c`・`fle_cursor.c`、`lift/harness/two/main_two.c`。
- `app/src/engine/xmod.ts`(別 module の読み込み)。
- `tools/plugin-run/run.mjs`(実装ステップで、イメージの割り当てを確かめるのに使ってよい。この Issue の受け入れでは使わない)。

## やること

### 1. 設計(この Issue の 1 回目の中心)

所見の (B) 節の案 B1〜B5 を、数字で比べて 1 つを選ぶ。選んだ案を、所見の (B) 節に「採る案:」の行として、「未決」を外した文で書く。受け入れがこの行を読む。

- 先に測る: engine の実行で、データとヒープ(GLOBAL_BASE より上)の最大使用量。測れない場合は、測れない理由と、代わりの値(記録の memoryBytes の内訳など)を所見に書く。これが無いと、B1 の上限を決められない。
- B1(GLOBAL_BASE を上げる)の見積もり: 上げた後のイメージ領域と、データとヒープの余裕を、所見に表で書く。
- B2(基底に依らない生成)の影響範囲: `fe-lift`・`fe-wasmgen`・`gen_all`・`dispatch`・seeds と hooks の中で、基底に依る箇所を数え、表にする(grep で数える。数え方を書く)。
- 外部のプラグイン: 実行時に持ち込む DLL を入れるには、B1 では足りない(所見 2.4)。採る案がそれに答えるかを、所見に書く。
- 段階: 1 回目は、設計と測定まで。実装は 2 回目以降(採った案が B1 なら、この 1 回で済むかもしれない)。

### 2. 実装(採った案による。2 回目以降も可)

- B1 を採るなら: `lift/harness/web/link.rsp` の `-sGLOBAL_BASE` と、`plugins.rs` の `GLOBAL_BASE` を同じ値にする(試験 `the_global_base_is_the_one_of_the_link` が通ること)。データとヒープの余裕を、起動確認(`elapsedMs`・`memoryBytes`)で確かめる。
- B2 を採るなら: 段階を所見に書き、最初ステップを実装する(例: 1 本の DLL で、基底に依らない生成で、基底を変えても起動できること)。
- 行数の上限(RM_MAX など)を上げるなら、その 4 箇所と、`fle_loadimage.h` のハンドルの領域(1 MiB・stride 0x1000)を合わせて直す。

### 3. 試験

- `lift/crates/fe-build/src/plugins.rs` の tests に、名前が `start_up_` で始まるテストを 1 件以上足す(例: 採った案の上限で、165 行の和集合が収まること)。直す前のツリーで赤になることを、報告に書く。

## 受け入れ

```accept
test -f pm-work/findings/plugin-architecture-limits.md && node -e 'const L=require("fs").readFileSync("pm-work/findings/plugin-architecture-limits.md","utf8").split("\n");const st=L.findIndex((l)=>/^## .*\(B\)/.test(l));const en=L.findIndex((l,i)=>i>st&&/^## /.test(l));const sec=L.slice(st,en<0?L.length:en);const rows=sec.filter((l)=>/^\| /.test(l)).length-2;process.exit(st>=0&&rows>=10&&sec.some((l)=>/採る案:/.test(l))&&!sec.some((l)=>/採る案: *未決/.test(l))?0:1)' && npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.elapsedMs<=20000&&r.preBootBytes<=cap&&(!/^[BD]$/.test(r.flow)||r.welcomeClosed===true);process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(L.find((r)=>r.flow===f)))?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app && bash guard/scan.sh
```

判定の基準:
- 所見(`pm-work/findings/plugin-architecture-limits.md`)の (B) 節に、表が 10 行以上あり、「採る案:」の行が「未決」でなく書かれている(受け入れの 1 つ目の式)。
- 起動確認(`tools/boot-check/boot-bundle.mjs`): `state` が engine-idle、`standIn` が false、`error` が null、`elapsedMs` が 20,000 以下。
- 流れ A〜D(`tools/smoke/welcome-flow.mjs`)の 4 行: 条件(error・state・standIn・trapped・hostErrors・opened・elapsedMs・welcomeClosed)が通り、`preBootBytes` が `startup-cap-bytes`(`pm-work/findings/wave2-round2.md`)以下。
- `npm test --prefix app` が通る。`bash guard/scan.sh` の指摘が 0 件。

## 報告の規則

- 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。
- 測定の値には「runner の値。この機械とは別枠」と書く。
- 報告に書く: (a) データとヒープの最大使用量(測れたか。測れない場合の理由と代わりの値)、(b) 採った案と、その根拠(所見の表の数字)、(c) B1 を採った場合は、上げた後の GLOBAL_BASE と、イメージ領域・データとヒープの余裕、(d) 外部のプラグインの扱い(採った案が答えるか)、(e) 起動確認の elapsedMs と、流れ A〜D の 4 行、(f) 試験 `start_up_` の結果(実装した場合)、(g) 確認できなかった物(理由つき)。
- 「達成」「直った」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。出力の行を付ける。
- 報告の末尾に、判定が通って push されると `deploy.yml` が動く(`lift/` に触れる場合)と書く。

## 制約

- 製品に、利用者向けの新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。上限は定数にし、オプションにしない。
- Python・OCR を使わない。
- sleep・timeout のコマンド・nohup・末尾の `&` を使わない。一時ファイルは `.tmp-*` に置き、終わったら消す。
- `git add` は、変えたファイルを 1 つずつ指定する(`git add -A`・`git add .` は使わない)。
- commit の名義は、環境の git の設定のまま。commit・所見に AI の署名の行を付けない。必要の無いブランチを作らない。
- この機械で製品のビルドや測定をしない。製品の作業は Actions の作業ジョブで行う。

## 作業の進め方

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- ビルド(`fe-build engine`)は 1 回が目安。判定ステップが受け入れを走らせるため、計 2 回になりうる。長いコマンドはフォアグラウンドで直接実行し、シェルツールの `timeout` 引数に 5400000 を渡す。背景で起動して待たない。
- 作業を始めてから 3 時間 15 分を過ぎたら、受け入れが通らなくても、作業ツリーを commit し、報告を書いて終える。
- 受け入れが通らなくても、作業の最後に作業ツリーを commit する。未 commit の変更が残ると、判定は失敗する。
- この Issue は、設計の所見までで 1 回目を終えてよい。実装は 2 回目以降。

## 他のタスクとの関係

- blocked_by: なし。
- #{{271}}(C 化した部分を、プラグインごとの wasm に分ける)と並行してよい。両方が `lift/crates/fe-build/src/plugins.rs` に触れうる。衝突は、後から入る方が直す。
- B1 を採る場合は、`lift/harness/web/link.rsp` と `plugins.rs` の定数に触れる。#{{259}}(#1545)の `pack_args` の変更とも重なりうる。
