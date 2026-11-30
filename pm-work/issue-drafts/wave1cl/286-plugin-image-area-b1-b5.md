---
draft: "286"
title: "イメージ領域を広げる(B1)と、行数の上限を上げる(B5): 外部プラグイン(HeartCore 103 MB ほか)と大きな内蔵プラグインが入る領域にする"
type: "Task"
milestone: "M5 内蔵のエフェクトとインストゥルメント"
parent: "021"
blocked_by: []
labels: ["plugin-builtin"]
size: "L"
priority: "High"
project: "signature-studio/3"
---

## 目的

外部プラグイン(Fresh Air・GClip・Kilohearts 系)と、大きな内蔵プラグインを、1 つの 32 ビットの address space に入れられるようにする。そのために、(a) プラグインのイメージ領域の上限(`GLOBAL_BASE`)を上げ、(b) 1 つの build に入れられるイメージの数の上限(行数の上限。今は 192)を上げる。製品の動作(起動・流れ・プラグインの再生)は変えない。

## 背景

- 所見 `pm-work/findings/plugin-architecture-limits.md` の 2 節(B)。イメージ領域は、Balance の基底 0xC1D0000 から `GLOBAL_BASE`(今は 0x3AFD0000 = 989,659,136 B)までの 786,432,000 B。第 2 波までの 165 行で、残りは 21,889,024 B(2.8%)。
- 入れたい物: Kilohearts 系の共有コア `HeartCore.core_64`(SizeOfImage 約 103 MB)と、Fresh Air の共有コア(SizeOfImage 約 36.8 MB)。値は所見 `pm-work/findings/external-inventory-2026-11.md` による。残りの 21.9 MB では入らない。
- 基底の割り当て(`lift/crates/fe-build/src/plugins.rs` の `assign_bases`)は、イメージを Balance の基底から 64 KiB 単位で詰め、`GLOBAL_BASE` を超えると止まる。生成コードは基底のアドレスを定数で含むため、既存のイメージのアドレスは変えてはならない。この変更では、割り当ての式は変えず、上限の定数だけを上げる。
- 2 GiB の手前に保つ。0x48000000 は 1,207,959,552 B。所見の上界(データとヒープ 788,398,080 B)を足しても、2 GiB(2,147,483,648 B)に 151,126,016 B の余りがある。2 GiB を越えると、ページの符号つき読み(`app/src/engine/worker.ts` など)の監査が要る(所見 2.8)。
- 行数の上限は 4 箇所: `lift/runtime/fle_realmod.c` の `RM_MAX 192`、`lift/runtime/fle_cursor.c` の `SHARED_MODULE_REALMODS 192`、`lift/harness/two/main_two.c` の `MAIN_REAL_MAX 192`(配列の大きさだけを決める)、`lift/runtime/fle_seh.c` の `IMG_MAX 193`。`plugins.rs` の `generate` も、`fixed.len() + dlls.len() > limit` で止める。
- ハンドルのアドレス: `lift/runtime/fle_loadimage.h` は、モジュールごとのアドレスの幅を `FLE_LI_REALMOD_STRIDE`(0x1000)とし、領域を `FLE_LI_REGION_SIZE`(0x100000 = 1 MiB)とする。1 MiB ÷ 0x1000 = 256 で、512 行には足りない。コメントの前提は「高々 16 モジュール」。
- 関連: #{{287}}(プラグインの C 化した部分の分離)は、同じ `plugins.rs` に触れる。

## 読む物

- 所見 `pm-work/findings/plugin-architecture-limits.md`(2 節(B)の全部。特に 2.1・2.6・2.8・2.10)、`pm-work/findings/external-inventory-2026-11.md`(HeartCore と Fresh Air のコアの行)。
- `lift/crates/fe-build/src/plugins.rs`(`GLOBAL_BASE`・`assign_bases`・`generate` の行数の検査・試験 `the_global_base_is_the_one_of_the_link`・`start_up_the_measured_data_and_heap_end_below_2_gib`・`the_second_wave_is_160_dlls_and_fits_the_image_area`・`the_second_wave_with_its_data_fits_the_limits`)。
- `lift/harness/web/link.rsp`(`-sGLOBAL_BASE`・`-sINITIAL_MEMORY`・`-sMAXIMUM_MEMORY`)。
- `lift/runtime/fle_realmod.c`・`lift/runtime/fle_cursor.c`・`lift/runtime/fle_loadimage.h`・`lift/runtime/fle_seh.c`・`lift/harness/two/main_two.c`。
- `lift/harness/b2d2/modules.tsv`(固定の 8 行)。

## やること

### 1. 変更の前の値を測る

- HEAD のツリーで、`npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`rm -rf lift/out-app/b2d-src lift/out-app/gen`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle` を行い、起動確認(elapsedMs)と流れ A〜D(preBootBytes・elapsedMs)を所見に書く。
- build は 1 回 60〜90 分かかる。作業の時間の内に入れる。時間が足りなければ、この測定を省き、所見に「確認できない」と理由を書く。

### 2. 上限とアドレスを直す

- `GLOBAL_BASE` を `0x48000000`(1,207,959,552 B)にする。`plugins.rs` の定数と、`lift/harness/web/link.rsp` の `-sGLOBAL_BASE` を同じ値にする。`-sINITIAL_MEMORY` は `GLOBAL_BASE` + 384 MiB(1,610,612,736 B)。`-sMAXIMUM_MEMORY` は 4 GiB のまま。
- 行数の上限を 192 から 512 にする: `RM_MAX`・`SHARED_MODULE_REALMODS`・`MAIN_REAL_MAX` を 512、`IMG_MAX` を 513 にし、`plugins.rs` の `generate` の検査も合わせる。
- ハンドルのアドレスを 512 行に合わせる(`fle_loadimage.h` の `FLE_LI_REALMOD_STRIDE` と `FLE_LI_REGION_SIZE`、`fle_cursor.c` の共有モジュールのアドレス)。既存のアドレス(`fle_cursor.h`・`fle_gdi.h`・`fle_gdc.h` の領域)と重ならないこと。アドレスの式を所見に書く。
- 配列の大きさ・メモリの使用量が行数に比例して増える箇所は、見積りを所見に書く。

### 3. テストを新しい領域に合わせる

- `lift/crates/fe-build/src/plugins.rs` の `the_second_wave_is_160_dlls_and_fits_the_image_area`(`wave_total` の期待の値)と、`the_second_wave_with_its_data_fits_the_limits` の期待の定数を、新しい領域に合わせて直す。期待を弱めない(比べる上限の式を直し、期待の値は測った値に直す)。
- `start_up_the_measured_data_and_heap_end_below_2_gib` は残す(`GLOBAL_BASE` + 測った上界 < 2 GiB)。
- 受け入れの式は、上の 2 件(`the_second_wave_is_160_dlls` と `the_second_wave_with_its_data`)を飛ばす。この 2 件は、直した後に手で実行し、結果を報告に書く。

### 4. 変更の後の確認

- 起動確認・流れ A〜D・`plugin-run`(Fruity Balance・Fruity Filter の 2 行)・`smoke/file-open-demo`(DPR 1・2)が、変更の前と同じ結果であること。
- `elapsedMs` と `preBootBytes` が、変更の前の値から +3 % を超えて増えないこと。
- データとヒープの上界(流れ A〜D の後の linear memory − `GLOBAL_BASE`)を、所見 2.6 と同じ方法で測り、新しい `GLOBAL_BASE` での残り(MB)を表にする。

### 5. 所見 `pm-work/findings/image-area-b1.md`

- 変更の前と後の表(`GLOBAL_BASE`・イメージ領域・残り・行数)、heap の余裕、行数の見積り、アドレスの式、確認できなかった物(理由つき)。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.preBootBytes<=cap;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" --scene c > "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length===2&&L.every((r)=>r.instantiated===true&&r.processed===true&&r.error===null&&r.engineStop===null)?0:1)' "$RUNNER_TEMP/plugin-run.jsonl" && (cd tools/e2e && npm ci && npx playwright install chromium) && node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2 > "$RUNNER_TEMP/e2e.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length>=1&&L.every((r)=>r.error===null&&r.scenarios.length>0&&r.scenarios.every((s)=>s.ok===true&&s.engineStops===0))?0:1)' "$RUNNER_TEMP/e2e.jsonl" && cargo test --locked --manifest-path lift/Cargo.toml -p fe-build -- --skip the_second_wave_is_160_dlls --skip the_second_wave_with_its_data && test -f pm-work/findings/image-area-b1.md && npm test --prefix app && bash guard/scan.sh
```

判定の基準:
- 起動確認(`tools/boot-check/boot-bundle.mjs`): `state` が engine-idle、`standIn` が false、`error` が null、`elapsedMs` が 20,000 以下。
- 流れ A〜D(`tools/smoke/welcome-flow.mjs`): 4 行が揃い、条件(error・state・standIn・trapped・hostErrors・opened・preBootBytes)が通る。B と D は welcomeClosed が true。`preBootBytes` の上限は `pm-work/findings/wave2-round2.md` の `startup-cap-bytes`。
- `plugin-run`(Fruity Balance・Fruity Filter): 2 行。`instantiated`・`processed` が true、`error`・`engineStop` が null。
- `smoke/file-open-demo`(DPR 1・2): 全行の error が null、各シナリオの ok が true、engineStops が 0。
- テスト(上の 2 件を除く)・`test -f pm-work/findings/image-area-b1.md`・`npm test --prefix app`・`bash guard/scan.sh` の指摘が 0 件。

## 報告の規則

- 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。測定の値には「runner の値」と書く。
- 報告に書く: (a) 変更の前と後の `GLOBAL_BASE`・イメージ領域・残り(MB)、(b) データとヒープの上界、(c) elapsedMs・preBootBytes の前後の値、(d) 流れ A〜D・plugin-run・file-open-demo の結果、(e) 上の 2 件のテストの結果、(f) アドレスの式と、配列の見積り、(g) 確認できなかった物(理由つき)。
- 「達成」「直った」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。出力の行を付ける。
- `lift/` に触れるため、判定が通って push されると `deploy.yml` が動く。報告の末尾に書く。

## 作業の進め方

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- 作業を始めてから **3 時間 15 分** を過ぎたら、受け入れが通らなくても、作業ツリーを commit し、所見と報告を書いて終える(判定ステップが約 2 時間 30 分かかり、3 時間 30 分を超えるとジョブの上限で取り消される)。
- build(`fe-build engine`)は、変更の前に 1 回(測定)、変更の後に 1 回。判定ステップが受け入れで 1 回行うので、計 3 回になりうる。`fe-build engine` は 90 分を超えることがある。超えそうなら、設計・測った値・次の手順を所見に書いて commit し、終える。
- 長いコマンドは前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。`git add` は、変えたファイルを 1 つずつ指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、利用者向けの新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。上限は定数にし、オプションにしない。
- Python と OCR を使わない。
- ベンダー名と Cloudflare の識別子を、ファイルにも報告にも書かない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author`・`GIT_*` を使わない。commit と所見に AI の署名の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。リポジトリの外に作らない。

## 他のタスクとの関係

- #{{287}}(プラグインの C 化した部分を、プラグインごとの wasm に分ける)と並行してよい。両方が `lift/crates/fe-build/src/plugins.rs` に触れうる。衝突は、後から入る方が直す。
- 所見 `pm-work/findings/plugin-architecture-limits.md` の 2 節(B)が、この Issue の出どころ。
