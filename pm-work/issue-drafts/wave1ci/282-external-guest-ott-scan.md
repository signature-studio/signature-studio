---
draft: "282"
title: "外部プラグイン(OTT)を、FL のゲストから見つけて読み込めるか: VST3 のフォルダに置き、FL 自身の走査と読み込みを通して、止まる所と欠けている物を表にする(測定・小さな直し)"
type: "Task"
milestone: "M6 外部プラグイン"
parent: "024"
blocked_by: []
labels: ["plugin-external"]
size: "XL"
priority: "High"
project: "signature-studio/3"
---

## 目的

依頼者の是正(2026-11-29): 作成済みの Serum 2・Vital のチャンネルを押すと Sampler の UI しか出ず、Plugin database にも Serum 2・Vital の名前が無い。OTT を、FL のゲストから見つけて読み込めるかを、FL 自身の走査と読み込みの操作で確かめる。止まった所と、欠けている物を表にする。小さく直せる物は直す。大きな設計の選択は、この Issue では行わない(次の Issue を PM が切る)。

## 背景

- OTT は VST3 のプラグインである。インストーラ(外部のインストーラ。作業ステップが `lift/out-app/external/` に置く。commit しない)から、`lift/harness/web/mt1/plugin-worker/build.sh` が VST3 の PE(`<名前>.vst3`)を取り出し、`lift/out-app/plugins/ott/` に `vst-ext.wasm`・`<名前>.vst3`・`seed.tsv` を作る。`fe-build bundle` は、インストーラが在るとき、この build.sh を OTT・Serum 2・Vital の順に走らせる(`lift/crates/fe-build/src/main.rs` の `plugin_steps`)。
- 単体の VST3 ホストの wasm(別の Worker)は、OTT が 1 ブロック(4,096 フレーム)の音声を処理し、非無音の出力を返すところまで実測されている(`pm-work/findings/c5-ott-1337.md`)。この wasm は FL のゲストに届いていない。Channel Rack と Plugin database からは使えない。
- ゲストに届かない理由は、`c5-ott-1337.md` の 4 に 5 つ挙がっている。(1) OTT の VST3 の行が、guest の VFS の表(`lift/harness/seeds/vfs-seed-idle1.tsv`)に無い。VST の行は `Data\Patches\Plugin presets\VST.nfo` の 1 行だけ。(2) 実モジュールの表(`lift/harness/b2d2/modules.tsv`)に OTT の行が無い。(3) PE の配信が無い(bundle に入るのは wasm だけ)。(4) ブラウザ用の WorkerHandle が無い。(5) guest の COM 呼び出しの代理が無い。
- 内蔵のプラグインは `lift/plugins/<名前>/plugin.tsv` で定義する(列は key・guest・role・sha256・size・hook・args・omit。見本は `lift/plugins/fruity-balance/plugin.tsv`)。ビルドが表と生成物を作る(`lift/crates/fe-build/src/plugins.rs`)。Plugin database の項目は、内蔵の 15 件だけを作っている(`plugin_db_rows`)。
- 2 つの案がある。案 A は、プラグインを別の Worker のホストで動かし、guest の COM 呼び出しを代理する。案 B は、`.vst3` を内蔵と同じ形で lift し、FL の VST3 のホストの code が guest の中で `LoadLibraryW` → `GetPluginFactory` → COM を実行する。案 B では、プラグイン自身のウィンドウを guest の GDI で描けるので、FL のウィンドウに出しやすい(PM の推定。未検証)。どちらにするかは、この Issue の測定で決める。
- AVX: `lift/runtime/fle_cpuid.c` の cpuid は、AVX と OSXSAVE が無いと答える。xgetbv は名前つきの停止である(`lift/crates/fe-lift/src/cpuid.rs`)。リフタは VEX 系の命令を扱わない。`pm-work/findings/vital-read-1338.md` には、"mnemonic outside minimal set" の行が 228 件ある(Vital の記録)。
- E2E: `tools/e2e/scenarios/plugins/plugin-manager-opens.mjs` は、Options から Plugin Manager(`PluginManager.exe`)のウィンドウを開く。engine の標準エラーの行は `fle:` で始まる。

## 読む物

- `pm-work/findings/c5-ott-1337.md`(特に 4)、`pm-work/findings/plugin-database-rows.md`、`pm-work/findings/vital-read-1338.md`
- `lift/harness/web/mt1/plugin-worker/build.sh`、`tools/external-inputs/extract.mjs`、`lift/harness/web/pack.args`
- `lift/crates/fe-build/src/main.rs`(`plugin_steps`・`bundle`・`external_present`)、`lift/crates/fe-build/src/plugins.rs`(`plugin_db_rows`・`seed_row`)、`lift/crates/fe-build/tests/plan/bundle.txt`
- `lift/harness/seeds/vfs-seed-idle1.tsv`、`lift/harness/b2d2/modules.tsv`、`lift/plugins/fruity-balance/plugin.tsv`、`lift/plugins/plugin-manager/plugin.tsv`
- `lift/runtime/fle_cpuid.c`、`lift/crates/fe-lift/src/cpuid.rs`
- `tools/e2e/run.mjs`(冒頭のコメント。実行の引数)、`tools/e2e/scenarios/plugins/plugin-manager-opens.mjs`、`tools/e2e/lib/plugins.mjs`

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- 外部のインストーラが `lift/out-app/external/` に無ければ、作業は止まり、報告に書く(作業ステップが置く物である)。

### 1. build と起動の確認

- 受け入れの式の build と起動ステップを、前景で 1 回行う。

### 2. FL 自身の走査と読み込みを測る

- `tools/e2e` の仕組みで、Options から Plugin Manager を開き、「Find installed plugins」(走査)を実行する。`tools/e2e/scenarios/plugins/plugin-manager-opens.mjs` の操作を写して、新しいシナリオを 1 件 `tools/e2e/scenarios/plugins/` に足す(生成物の `external-*.mjs` は手で直さない)。依存は `(cd tools/e2e && npm ci && npx playwright install chromium)` で入れる。
- 走査の後、engine の標準エラーの `fle:` の行を全て保存し、所見の付録に貼る(長い行は 300 字で切る)。
- 表を作る。列は、FL が見たパス、要求(存在の確認・ファイルの読み・モジュールの読み込み・プロシージャの取得など)、結果、停止の名前。OTT に関係する行は全て載せる。

### 3. 止まる所と欠けている物を全て列挙する

- (a) FL が OTT の VST3 を見つけるか。VST3 の置き場を列挙する行と、FL が列挙したパスの一覧。
- (b) 見つけた後、`LoadLibraryW` が OTT の PE に届くか。届かなければ、止まった行と、原因(実モジュールの表・VFS・配信のどれか)。
- (c) `GetPluginFactory` まで進むか。
- (d) cpuid・xgetbv・VEX 系の命令の扱い。止まった行があれば、その VA と命令。
- 各項目に、止まった時の `fle:` の行を 1 行貼る。観測できなかった物は「確認できない」と書く。

### 4. 案 B の最小の行を足し、走査を先に進める(小さな直し)

- (a) build.sh が作る `lift/out-app/plugins/ott/<名前>.vst3`(PE)を、FL の VST3 の置き場の guest パスに、seed の行として置く。行の host は `@lazy-file:` の形にする(`lift/crates/fe-build/src/plugins.rs` の `plugin_db_rows` と同じ作り)。PE の配信は `lift/harness/web/pack.args` の `--lazy-file` で行う。起動前に取る量を増やさない。pack.args を変えたら、`lift/crates/fe-build/tests/plan/bundle.txt` の期待値も合わせる。
- (b) `lift/plugins/ott/plugin.tsv` を、内蔵と同じ 8 列の形で足す。role は 本体、hook は none。PE の sha256 と size は build.sh の出力から取る。base は既存のアドレスと衝突しない値にする。`lift/plugins/ott/`(表)と `lift/out-app/plugins/ott/`(build.sh の出力)は別の物である。
- (c) 2 の (b)・(c)・(d) で止まった所を、最小の範囲で直す。直すのは、測定を次ステップへ進める 1 ステップだけにする。全部は直さない。
- 直したら 2 を再度行い、止まる所が進んだかを確かめる。進まなければ、止まった所を所見に書き、直さずに終える。

### 5. 所見 `pm-work/findings/external-guest-ott.md`

次の節を、この順に書く。

1. 測り方(build・起動・シナリオの名前と実行の引数。runner の値と、nproc・loadavg)。
2. FL の走査の観測の表(3 の表)と、`fle:` の行(付録)。
3. 欠けている物の一覧(優先順)。
4. 案 A と案 B の比較: GUI が FL のウィンドウに出せるか、P3(音声の処理がどの Worker で動くか)、サイズ(起動前に増えたバイト数)。
5. 変えた物と、その効果(実測と推定を分ける)。
6. 次の Issue の案。`recommend: A` か `recommend: B` のどちらかを 1 行で書く。続けて、Plugin database の名前・Channel Rack で作る・プラグイン自身のウィンドウの 3 点の順に、次に要る物を書く。
7. 確認できなかった物(理由つき)。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app && test -f pm-work/findings/external-guest-ott.md && node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8");process.exit(["LoadLibraryW","GetPluginFactory","fle:","recommend:"].every((w)=>s.includes(w))?0:1)' pm-work/findings/external-guest-ott.md && bash guard/scan.sh
```

判定の基準:

- 受け入れの式が 0 で終わる(起動が engine-idle・standIn が false・error が null・elapsedMs が 20,000 以下。流れ A〜D が 4 行あり、全て error が null・engine-idle・standIn が false・trapped が false・hostErrors が 0・opened が true。B と D は welcomeClosed が true)。
- 所見 `pm-work/findings/external-guest-ott.md` に、`LoadLibraryW`・`GetPluginFactory`・`fle:`・`recommend:` の語が在る(式で確かめる)。
- 新しい E2E の走査のシナリオは、走査が完了し、`fle:` の行が取れていれば ok とする。取れなければ ok false とし、所見に「確認できない」と書く(式では見ない)。
- 外部の `expectFail '#1324'` の印(`tools/e2e/scenarios/plugins/external-*.mjs`)は変えない。

## 作業の進め方

- **3 時間 15 分を過ぎたら**、受け入れが通らなくても、作業ツリーを commit して、所見と報告を書いて終える。判定は受け入れの式を全部実行し、build を含む(推定で約 2 時間 15 分)。
- ビルドは前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して待たない。作業の中の build は必要最小限にする(判定でも走るため)。
- 段ごとに commit する。`git add` は 1 件ずつパスを指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。オプトインを作らない(既定で有効にする)。
- Python と OCR を使わない。
- ベンダー名と Cloudflare の識別子を、ファイルにも報告にも書かない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author`・`GIT_*` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。リポジトリの外に作らない。
- 変えてよいのは、`lift/plugins/ott/`・`lift/harness/web/pack.args`・`lift/harness/seeds/vfs-seed-idle1.tsv`・`lift/harness/b2d2/modules.tsv`・`lift/crates/fe-build/`(`src/` と `tests/plan/`)・`lift/runtime/`・`lift/crates/fe-lift/`(最小)・`tools/e2e/scenarios/plugins/`(新規 1 件)・`pm-work/findings/`。`app/` を変えると、main の `deploy.yml` が動く(報告に書く)。
- `tools/e2e/scenarios/plugins/external-*.mjs`(生成物)は手で直さない。`expectFail '#1324'` の印は変えない。

## 他のタスクとの関係

- #1324(外部プラグイン)の子。#1336(Serum 2)・#1337(OTT)・#1338(Vital)は閉じている。この Issue の結果を見てから、Serum 2 と Vital の同じ経路を次の Issue で扱う。
