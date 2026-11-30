---
draft: "279"
title: "起動: ゲストの起動(最初の idle まで 8.3 秒)の `(program)` 44 % の原因を、V8 の設定の実験で確かめる(測定のみ)"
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

ゲストの起動(`wasm_instantiated` → 最初の idle。中央値 8,286.2 ms)の中で、プロファイルの `(program)`(JS と wasm のフレームが無い時間)が 44 % を占める。その原因を、V8 と Chrome の設定の実験で確かめ、製品の側で入れられる直しを、見込みの時間つきで所見に書く。**この Issue は測定のみ。製品は変えない。**

## 背景

- 所見 `pm-work/findings/startup-breakdown-head.md` の 4.2 節(idle のウィンドウ 9.33 秒のプロファイル。1 回): `(program)` 4.071 秒(43.6 %)、wasm の関数 4.846 秒(52.0 %)、JS 3.3 %、GC 0.8 %。6 節: `(program)` の原因は未確認。候補は、wasm が JSPI の別のスタックで走り、プロファイラがフレームを辿れないこと、または wasm の遅延コンパイル。
- 4.1 節: 起動の間の host import は 1 起動あたり中央値 360,970 回・約 468 ms(idle の約 5.6 %)。
- 計測ツール `tools/startup-breakdown/measure.mjs` は、Chrome の引数を固定している(`ISOLATION`)。V8 の flag は、今はこのツールから変えられない。
- ユーザーの Chrome の flag は、製品からは変えられない。flag の実験は、原因の確定だけに使う。

## 読む物

- `pm-work/findings/startup-breakdown-head.md`(全部。特に 1 節・4.2 節・6 節)。
- `tools/startup-breakdown/measure.mjs`(冒頭のコメント。`ISOLATION`。`oneRun` の `launchChrome`)、`tools/boot-check/cdp.mjs`(`launchChrome` の `extraArgs`)。
- `app/src/bundle/loader.ts`(`loadWasm`。`WebAssembly.compileStreaming`)、`app/src/engine/fruity.ts`(`instantiateWasm`)、`app/src/engine/worker.ts`。
- `lift/out-app/hyb/wasm-func-names.tsv`(build の出力。wasm の関数の名前の表。プロファイルの名前引きに使う)。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

### 1. 測りツールに、Chrome の引数を渡せるようにする

- `tools/startup-breakdown/measure.mjs` の CLI に、引数 `--chrome-arg=<引数>`(複数可)を足す。`launchChrome` の `extraArgs` に、既定の `ISOLATION` の後ろに付ける。引数が無ければ、今の動作と同じにする(`ISOLATION` は変えない)。
- stderr の各行に、使った引数(`chromeArgs`)を出す。
- `tools/` の変更は、CLI の引数だけにする。製品のフラグではない。commit する。

### 2. build(HEAD で 1 回)

- 次の順に、前景で行う: `npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`node tools/place-plugin-dlls.mjs`、`lift/target/release/fe-build engine`、`lift/target/release/fe-build bundle`。約 65 分。
- この bundle で、以下の全ての実験を行う。build は 1 回だけ。

### 3. 実験(各 3 起動。中央値)

各実験を `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" --chrome-arg=…` で行い、`navToIdleMs`・`phases.idle`(`wasm_instantiated → idle`)の中央値と範囲を表にする。

- X0: 引数なし(基準)。
- X1: `--chrome-arg=--js-flags=--no-wasm-lazy-compilation`(wasm の遅延コンパイルをやめる)。
- X2: `--chrome-arg=--js-flags=--liftoff-only`(最適化ステップをやめ、Liftoff だけにする)。
- X3: `--chrome-arg=--js-flags=--no-liftoff`(Liftoff を切り、最適化ステップだけにする)。
- X4: 手元の Chrome が受け付ける、wasm の遅延検証・遅延コンパイルの関連の flag を 2 つ以内(例: `--js-flags=--wasm-lazy-validation`)。名前は `google-chrome --help` や `chrome://flags` の一覧で確かめる。受け付ける flag が無ければ、その旨を X4 の行に書く。

flag が効いたかは、測定の値の変化か、`chrome://version` の出力で確かめる。効かなかった行は「効かなかった」と書く。

### 4. `(program)` の割合の変化(プロファイル。実験ごとに 1 回)

- 所見 4.2 節の方法(Worker の CDP セッションに、サンプリング 500 µs のプロファイラを付ける)で、X0・X1・X2 の idle のウィンドウの内訳(`(program)`・wasm の関数・JS・GC の割合)を取る。効いた X3・X4 も取る。
- プロファイル付きの実行は、ウィンドウが 1 割ほど長い。割合で読む。

### 5. 原因を判定する

- (i) wasm の遅延コンパイル: X1 で `(program)` が減り、ウィンドウが縮む。
- (ii) 最適化・Liftoff ステップ: X2・X3 でウィンドウが変わる。
- (iii) JSPI の別のスタック: flag で `(program)` が変わらない。この場合は、プロファイラがフレームを辿れないことの可能性が高いが、確かめられない。
- 判定は、「(i)」「(ii)」「(iii)」「確認できない」のいずれかを、所見の `原因の判定:` の行に書く。

### 6. 製品の側の直し(推定。直さない)

- 効きの大きい順に、見込みの時間(ms)を添えて書く。実測と推定を行頭で分ける。推定は、どの測った値から計算したかを添える。
- 候補(確かめて書く。候補に無い物も可): `WebAssembly.compile` を、engine の取得と並べる。`compileStreaming` の結果を、再訪の時に使えるように残す(HTTP キャッシュ・Cache API・OPFS のどれか。取得と compile を省く見込み)。wasm の compilation hints(カスタムセクション)。遅延に読む wasm の分割。
- この Issue では直さない。直すのは、判定の後の別の Issue。

### 7. 所見と commit

- `pm-work/findings/startup-program-cause.md` に次の節を書く: 1 測り方(引数の追加・build・実験の条件)、2 実験の結果(X0〜X4 の表。各行は `| X0 |` の形で始める)、3 `(program)` の割合の変化、4 原因の判定、5 製品の側の直し(見込み)、6 確認できなかった物(理由つき)。
- 最後に `recommend:` の行を 1 つ、行頭に置く。

## 受け入れ

```accept
test -f pm-work/findings/startup-program-cause.md && node -e 'const s=require("fs").readFileSync("pm-work/findings/startup-program-cause.md","utf8");const ids=new Set([...s.matchAll(/^\|\s*(X[0-4])\s*\|/gm)].map((m)=>m[1]));process.exit(ids.size===5&&/^recommend:/m.test(s)?0:1)' && bash guard/scan.sh
```

判定の基準: 所見に `| X0 |` から `| X4 |` までの行が在り(受け付けない flag の行も含む)、行頭に `recommend:` の行が在る。`bash guard/scan.sh` の指摘が 0 件。判定は、受け入れの式だけを実行する(build を再実行しない)。

## 作業の進め方

- **4 時間を過ぎたら**、取れた値と取れなかった物(理由つき)を所見に書き、commit して、報告を書いて終える。
- build は 1 回(約 65 分)。実験の 1 回は 3 起動(約 1〜2 分)。ビルドと測定は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する。`git add` は 1 つずつパスを指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。
- 測った値が出るたびに、所見に追記する。

## 制約

- 製品の既定の起動の動作を、測定のためだけに変えない。製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。
- `measure.mjs` に足すのは、CLI の引数だけ(`--chrome-arg`)。
- Python と OCR を使わない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。

## 他のタスクとの関係

- #{{275}} の所見(4.2 節と 6 節の未確認の原因)の後続。
- #{{278}}(instantiate の forwarder)と #{{280}}(lazy の取得の遅らせ)とは、別のジョブで動く。この Issue は製品を変えない。
- 直しは、この Issue の後の別の Issue で行う。
