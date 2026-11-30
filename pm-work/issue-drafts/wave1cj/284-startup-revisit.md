---
draft: "284"
title: "起動: 再訪(2 回目以降)の起動時間を測る: 同じ profile で続けて起動して、wasm の compile の結果が再利用されるかを確かめる(測定のみ)"
type: "Task"
milestone: "M8 起動 10 秒以内とサイズ(P1)"
parent: "033"
blocked_by: []
labels: ["startup"]
size: "M"
priority: "Medium"
project: "signature-studio/3"
---

## 目的

起動(P1)の**再訪**(同じ利用者が 2 回目以降に開いたとき)の起動時間を測る。初回の起動では、wasm の遅延コンパイル(所見 `startup-program-cause.md` の `(program)`)が、ゲストの起動の約 4 割を占めた。再訪で、そのコンパイルの結果が再利用されて縮むかを、**同じ profile で続けて起動して**確かめる。**この Issue は測定のみ。製品は変えない。** 製品の直しは、結果を見て、別の Issue で行う。

## 背景

- 所見 `pm-work/findings/startup-program-cause.md`: 初回の起動で、`(program)`(wasm の遅延コンパイル)は、ウィンドウの約 43 %。遅延コンパイルを止めると、コンパイルは前に移り、全体は +2,032 ms 遅くなった(実測)。製品の側に効く見込みがあるのは、再訪で compile の結果を残す形だけ。見込みの上限は、初回の差の式からの推定で 2,937 ms(再訪のみ)。**これは推定で、再訪の値は測っていない。**
- 所見 `pm-work/findings/startup-breakdown-head.md`: 段の内訳(fetchWasm・compileWasm・instantiate・idle)の値。
- 測定ツール `tools/startup-breakdown/measure.mjs` は、起動ごとに別の profile(`profile-<n>`)を作る。ページは、`Target.createBrowserContext` で作った新しいコンテキストで開く。どちらも、再訪の測定には合わない(下の 2)。
- 配信の HTTP キャッシュ: `app/shared/headers.ts` の `cacheControlFor` は、manifest を `no-cache` にし、パスに版(`v` と数字)か内容の hash(8 桁以上の 16 進)を含む物を `public, max-age=31536000, immutable` にし、その他は `no-cache` にする。本番の配信(`app/worker/index.ts`)と、測定の preview(`app/vite.config.*`・`app/tools/assets-middleware.ts`)が、この値を使うかは確かめる。

## 読む物

- `pm-work/findings/startup-program-cause.md`(全部。特に 5 節と 6 節)、`pm-work/findings/startup-breakdown-head.md`(2 節・4 節)。
- `tools/startup-breakdown/measure.mjs`(全部。`oneRun`・`main`・`ISOLATION`)、`tools/boot-check/cdp.mjs`(`launchChrome` の `extraArgs` と profile の扱い)。
- `app/shared/headers.ts`(`cacheControlFor`)、`app/tools/assets-middleware.ts`、`app/worker/index.ts`、`app/vite.config.*`(preview の設定)。
- `app/src/bundle/loader.ts`(`loadWasm`・`WebAssembly.compileStreaming`)、`app/src/engine/fruity.ts`(`instantiateWasm`)。
- `lift/out-app/bundle/raw/fl-Oz/manifest.json`(build の出力。engine wasm・seed pack・DLL pack の URL の形)。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. build は 1 回(HEAD)

- 前景で、次の順に行う: `npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`rm -rf lift/out-app/b2d-src lift/out-app/gen`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle`。
- `fe-build engine` は 90 分を超えることがある。90 分で止まったら、止まった段だけを、所見 `startup-program-cause.md` の 1 節に書いた方法で手で完了させ、その手順を所見に書く。build は 1 回だけ。
- この Issue の変更は `tools/startup-breakdown/measure.mjs`(計測ツール)だけ。app は変えない。

### 2. 測定ツールに、同じ profile で続けて起動する引数を足す

- `tools/startup-breakdown/measure.mjs` の CLI に `--reuse-profile` を足す。引数が無いときは、今と同じに動く。
- 有効のとき、1 回の実行の 3 起動が、同じ profile(`profile-shared`)を使う。今は、起動ごとに別の profile を使う。
- **profile を共有するだけでは足りない。** `oneRun` は、`Target.createBrowserContext` で作った新しいコンテキストでページを開く。CDP の説明では、このコンテキストはシークレット(オフレコ)に似たもので、profile のディスクの HTTP キャッシュを使わない見込みが高い。`--reuse-profile` のときは、このコンテキストを使わず、profile の既定のコンテキストでページを開くようにする。そのコンテキストで、2 回目の取得がキャッシュから来ることを、実測(下の 3 の `wasmTransfer`)で確かめる。
- stdout の JSON に、`wasmTransfer`(engine wasm の resource timing の `transferSize` と `encodedBodySize`)と、`reuseProfile`(真偽)を足す。取得の経路を、実測で見るため。
- CLI の変更は、この引数と、上の stdout の項目だけにする。製品のフラグ・環境変数は足さない。

### 3. 測る(9 起動)

- 組は 3 つ。各組は、`node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" --reuse-profile` を 1 回行う(その中で 3 起動。1 回目・2 回目・3 回目)。組ごとに、新しい profile になる(1 回の実行ごとに profile を作り直す)。
- 表を作る。行は `| 1 回目 |`・`| 2 回目 |`・`| 3 回目 |`(各行は 3 組の中央値と範囲)。列は、navToIdleMs・fetchWasm・compileWasm・instantiate・idle。受け入れの式は、この行頭を見る。
- 再訪で縮む量(2 回目・3 回目 − 1 回目)を、段ごとに、実測の差で書く。
- 各起動の `wasmTransfer` の値を、表の下に書く(0 はキャッシュからの取り出し。304 の再検証は小さい値になる)。

### 4. 配信の条件を読んで、表にする

- engine wasm・seed pack・DLL pack の URL を、`lift/out-app/bundle/raw/fl-Oz/manifest.json` から取り、URL ごとに、`app/shared/headers.ts` の `cacheControlFor` が返す `Cache-Control` を書く(immutable か no-cache か)。
- 測定の preview(`app/vite.config.*`)と、本番(`app/worker/index.ts`)の header が、この値と違うかを確かめ、違うなら、表に書く。ETag が在るかも書く。
- 2 回目の取得が、キャッシュからの取り出しか、再検証(304)かを、`wasmTransfer` と合わせて所見に書く。

### 5. compileStreaming の結果が再利用される条件

- 仮説(読みで確かめる): Chrome は、`WebAssembly.compileStreaming` で得た wasm の compile の結果を、HTTP キャッシュの項目に残すことがある。条件の仮説: 同じ URL・十分な大きさ・`Content-Type: application/wasm`・同じ profile。
- 各条件を、読みと実測で確かめる。読みで確かめた出典だけを書き、推定は推定と書く。確かめられない条件は「確認できない」と書く。
- 実測: 2 回目・3 回目の `compileWasm`(compile_done − engine wasm の responseEnd)が、1 回目に比べて縮んだか。縮んだら、縮んだ量を段ごとに書く。

### 6. 製品の側の直し(推定。直さない)

- 効きの大きい順に、見込みの時間(ms)を添えて書く。例: 配信の header の変更、`compileStreaming` の使い方、engine の wasm の URL を内容の hash にすること。
- 実測と推定を行頭で分ける。推定は、どの測った値から計算したかを添える。
- この Issue では直さない。直すのは、判定の後の別の Issue。

### 7. 所見と commit

- `pm-work/findings/startup-revisit.md` に次の節を書く: 1 測り方(引数・profile の扱い・ページのコンテキスト)、2 1 回目・2 回目・3 回目の表(行頭の `| 1 回目 |`・`| 2 回目 |`・`| 3 回目 |`)、3 配信の条件(URL ごとの表)、4 compileStreaming の結果が再利用される条件(読みと実測)、5 製品の側の直し(見込み)、6 確認できなかった物(理由つき)。
- 最後に `recommend:` の行を 1 つ、行頭に置く。

## 受け入れ

```accept
test -f pm-work/findings/startup-revisit.md && node -e 'const s=require("fs").readFileSync("pm-work/findings/startup-revisit.md","utf8");process.exit(/^\|\s*1\s*回目\s*\|/m.test(s)&&/^\|\s*2\s*回目\s*\|/m.test(s)&&/^\|\s*3\s*回目\s*\|/m.test(s)&&/^recommend:/m.test(s)?0:1)' && bash guard/scan.sh
```

判定の基準:

- 所見 `pm-work/findings/startup-revisit.md` に、行頭の `| 1 回目 |`・`| 2 回目 |`・`| 3 回目 |` の行が在り、行頭の `recommend:` の行が在る。
- `bash guard/scan.sh` の指摘が 0 件。
- 判定は、受け入れの式だけを実行する(build を再実行しない)。

## 作業の進め方

- 作業を始めてから **4 時間を過ぎたら**、取れた値と取れなかった物(理由つき)を所見に書き、commit して、報告を書いて終える。
- build は 1 回(約 65〜90 分)。測定の 1 回(3 起動)は、約 1〜2 分。ビルドと測定は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。`git add` は 1 つずつパスを指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。
- 測った値が出るたびに、所見に追記する。

## 制約

- 製品(`app/`・`lift/`・`ci/`)の既定の動作を、測定のためだけに変えない。製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。
- 計測ツールに足すのは、CLI の引数(`--reuse-profile`)と、stdout の項目(`wasmTransfer`・`reuseProfile`)だけ。
- Python と OCR を使わない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。

## 他のタスクとの関係

- #1566(`(program)` の原因。所見 `startup-program-cause.md`)の後続。#1566 の推定(再訪で最大 2,937 ms)を、この Issue で測る。
- #1565(instantiate の forwarder)・#1567(lazy の取得を遅らせる)とは、別のジョブで動く。この Issue は製品を変えない。
- 直しは、この Issue の後の別の Issue で行う。
