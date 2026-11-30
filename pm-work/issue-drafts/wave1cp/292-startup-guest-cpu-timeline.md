---
draft: "292"
title: "起動の間のゲストの仕事(画面が変わらない 3〜5 秒)を、関数の時系列で測り、起動の CPU を減らす(測定と、効きの大きい物の実装)"
type: "Task"
milestone: "M2 HiDPI と P2 の測定(P2)"
parent: "005"
blocked_by: []
labels: ["hidpi", "verify"]
size: "L"
priority: "High"
project: "signature-studio/3"
---

## 目的

起動の間(最初の描画から最初の idle まで)は、エンジン(ゲストの Worker)の CPU が約 99.5 % 使われている(Issue #1575 の所見 3.1 節。プロファイラの版)。この Issue は、その中身を関数の時系列で示す。特に、描画の無い区間(DPR 1 で 3.0〜5.1 秒)で何をしているかを、関数と host import から、フェーズに分けて説明する。そのうえで、起動の CPU を減らす候補を、効きの大きい順に 5 つまで示し、小さく安全で効きの大きい物を 1〜2 件入れる。

## 背景

- **実測**(`pm-work/findings/startup-fps-timeline.md` 3.1 節。プロファイラの版の割合): 2〜9 秒の間、guest の wasm と JS が 60 %、V8 の `(program)`(遅延コンパイルの候補)が 21 %、V8 の WebAssembly API(`Module`・`instantiate`・`Instance`・`imports`)が 15 %、GC が 4 %。自己時間の上位の guest の関数は `f_127c600`・`f_344fcf0`・`f_2120cb0`・`fle_hyb_dispatch`・`vs_block`・`f_27acd60`・`f_409c80`・`fle_cc`・`f_40ff70`・`main`。vfs の seed の SHA-256(`vs_sha256_hex`)は 1 % 未満。
- **所見** `pm-work/findings/startup-breakdown-head.md` 4.1・4.2 節: instantiate のウィンドウの内訳(名前の符号化・forwarder の組み立て・GC・`WebAssembly.instantiate`。`forwarders` は #1565 で扱う)。idle のウィンドウの内訳(`(program)` 43.6 %・wasm の関数 52.0 %。プロファイルの版の 1 回)。wasm の関数の上位 10 件は、ウィンドウの 26 % で、残りは長い尾。
- **未確認**: 描画の無い区間(DPR 1 で 3.0〜5.1 秒)の中身。関数の時系列が要る。
- **関連**: #1565(instantiate の forwarder)、#1566(`(program)` の V8 の設定の実験)、#1567・#1570(lazy の取得)、#1571(再訪の起動)。同じ場所に触れる物は、衝突したら作業の最後に `git pull --no-rebase --no-edit` で main を取り込み、受け入れをもう一度通す。
- **名前の対応**: `lift/out-app/hyb/wasm-func-names.tsv`(ビルドの後にできる。作り方は `lift/crates/fe-wasmgen/src/hybrid.rs`)。`f_<va>` は FL の関数(仮想アドレス `va`)。`fle_hyb_dispatch` は `lift/harness/hyb1/hybrid_glue.c`。

## 読む物

- `pm-work/findings/startup-fps-timeline.md`(1 節の測り方・3.1 節の割合)。
- `pm-work/findings/startup-breakdown-head.md`(4.1 節: host import の計数。4.2 節: Worker の CPU プロファイルの付け方と読み方)。
- `pm-work/findings/startup-lazy-defer.md`(1 節: `fe-wasmgen hybrid` ステップを手で再実行する方法)。
- `pm-work/findings/startup-program-cause.md`(`(program)` の仮説)。
- `tools/boot-check/cdp.mjs`(Chrome の CDP。Worker の Profiler を付けた先例)。
- `tools/startup-breakdown/measure.mjs`(`navToIdleMs` の測り方)。
- `app/src/engine/startup-imports.ts`(host import の計数)、`app/src/engine/fruity.ts`(instantiate)、`app/src/engine/worker.ts`(起動の印)。
- `lift/runtime/fle_vfs.c`(vfs の seed・`vs_*` の関数)、`lift/harness/hyb1/hybrid_glue.c`(`fle_hyb_dispatch`)、`lift/crates/fe-wasmgen/src/hybrid.rs`(関数名の表)。

## やること

0. 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

1. **Worker の CPU プロファイル**(測定の版。commit しない)。受け入れの式の build で bundle を作り、`tools/boot-check/cdp.mjs` の Chrome で、ページの CDP に `Target.setAutoAttach` を付け、Worker の `Profiler`(サンプリング間隔 500 µs)を付けて、起動(`first_pixel` → `idle`)のプロファイルを採る。プロファイルの時刻は、ページの `performance.now()` に合わせる(`startup-breakdown-head.md` 4.2 節)。プロファイラの負荷で起動は遅くなるので、割合で読む。
   - 起動の間の全区間を 0.5 秒ずつに分け、区間ごとのカテゴリの割合(guest の wasm・JS・`(program)`・V8 の WebAssembly API・GC)を出す。
   - 起動の間の全体の上位 20 の関数(自己時間)を表にする。wasm の関数は `lift/out-app/hyb/wasm-func-names.tsv` で名づけ、`f_<va>` は FL の関数の意味(その関数が参照する文字列と、呼ぶ import)を 1 行で書く。読めない物は「確認できない」と書く。
   - host import の計数(`app/src/engine/startup-imports.ts`)と、engine のログの `fle:` の行(在れば)で、描画の無い区間に何が呼ばれたかを見る。

2. **フェーズに分ける**: 描画の無い区間(DPR 1 で 3.0〜5.1 秒。`startup-fps-timeline.md` 3.1 節)の中身を、関数と import から、フェーズに分けて説明する(読み込み・初期化・DLL の読み込み・ウィンドウの作成・プラグインの走査、のうち実際に在る物。各フェーズの秒数はプロファイルから出す)。

3. **候補**: 起動の CPU を減らす候補を、効きの大きい順に 5 つまで、見込みの秒数つきで書く。見込みは、測った区間の値から計算し、式を書く。例(確かめていない。測定で決める): 同じ関数の繰り返しの呼び出し(結果を cache する)・host import の往復の回数の削減(まとめて 1 回にする)・hybrid の C 経路の熱い関数を wasm に下ろす・`fle_hyb_dispatch` の呼び出し頻度・V8 の遅延コンパイル(`(program)`)。

4. **実装**: 候補のうち、**小さく、安全で、効きが 0.3 秒以上の物を 1〜2 件**入れる。効かなければ入れない(所見に、入れなかった理由と見込みを書く)。
   - **前後の比べ**: `tools/startup-breakdown/measure.mjs` で `navToIdleMs` を、変更の前後で交互に 3 回ずつ測り、中央値を比べる。変更の前の版の bundle が手元に在るときだけ行う。無ければ、「確認できない」と所見に書き、後の値だけを `pm-work/findings/startup-breakdown-head.md` 2 節の 9 起動の中央値と並べる。
   - **合格の基準**: `idle` が、変更の前より +5 % を超えて増えないこと。
   - **build は 2 回まで**(1 回目: 測定用の bundle。2 回目: 実装を入れた後)。受け入れの式の build は、どちらにしても最後に 1 回走る。3 時間に入らないと見込むときは、実装を入れず、候補だけを書いて終える。

5. **所見** `pm-work/findings/startup-guest-timeline.md` を書く:
   - 1 測り方(プロファイルの版。区切りの幅・名づけの方法・割合の読み方・プロファイラの負荷)。
   - 2 区間の表(0.5 秒ごと。起動の間の全区間。1 区間 1 行。行頭は `| 0.0-0.5 |` の形で、ハイフンは ASCII。列: カテゴリの割合)。
   - 3 上位 20 の関数(起動の間の全体。列: 秒数・割合・区間ごとの秒・`f_<va>` の意味を 1 行)。
   - 4 描画の無い区間のフェーズ(秒数つき)。
   - 5 候補(効きの大きい順に 5 つまで。見込みと計算の式)。
   - 6 実装(入れた物・入れなかった物。前後の `navToIdleMs` の中央値と全数)。
   - 7 確認できなかった物(理由つき)。実測と推定は、行頭で分ける。
   - 最後に、行頭の `recommend:` の行を 1 つ(次に取る 1 件と、その理由)。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.preBootBytes<=cap;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && test -f pm-work/findings/startup-guest-timeline.md && node -e 'const t=require("fs").readFileSync("pm-work/findings/startup-guest-timeline.md","utf8");const rows=[...t.matchAll(/^\|\s*(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\s*\|/gm)].filter((m)=>Math.abs(Number(m[2])-Number(m[1])-0.5)<1e-9);process.exit(rows.length>=8&&/^recommend: \S/m.test(t)?0:1)' && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" --scene c > "$RUNNER_TEMP/plugin-run.jsonl" && node -e 'const L=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));process.exit(L.length>=2&&L.every((r)=>r.instantiated===true&&r.processed===true&&r.error===null&&r.engineStop===null)?0:1)' "$RUNNER_TEMP/plugin-run.jsonl" && npm test --prefix app && bash guard/scan.sh
```

判定の基準(式の外。作業者が確かめて所見に書く):
- 実装を入れたなら、`navToIdleMs` の前後の比べ(交互 3 回ずつ。中央値)と、`idle` が +5 % 以内であることを所見に書く。変更の前の版が無い場合は、「確認できない」と書く。
- 所見の区間の表は、0.5 秒ごとの区間が 8 行以上(式で判定する)。`recommend:` の行が在る(式で判定する)。

## 作業の進め方

- 作業は 3 時間で終える(判定が約 2 時間 30 分かかる。3 時間 30 分を超えると、ジョブの上限で取り消される)。作業の最初に `date -u` を記録する。
- ビルド・プロファイル・測定は、フォアグラウンドで直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- `fe-build engine` は 90 分を超えることがある。超えそうなら、`pm-work/findings/startup-lazy-defer.md` の 1 節の方法で、`fe-wasmgen hybrid` ステップを手で再実行してよい(記録を所見に書く)。
- 段ごとに commit する(測定の表・所見・実装は、それぞれ別の commit にする)。`git add` は、変えたファイルを 1 つずつ指定する。受け入れが通らなくても、作業の最後に作業ツリーを commit する(未 commit の変更が残ると、判定は失敗する)。
- プロファイルを付けるための診断の版(Chrome の CDP のツールの変更)は、commit しない。測ったあと戻す。
- sleep・`&`・先頭の `timeout` は使わない。待つときは、条件で待つ。
- 報告: 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。(a) 区間の表の要約(起動の間の主なカテゴリの割合)、(b) 描画の無い区間のフェーズ(実測と推定を分けて)、(c) 候補と見込み、(d) 実装の有無と、前後の `navToIdleMs` の値、(e) 受け入れの各判定の出力の行、(f) 確認できなかった物。「達成」「直った」とは書かず、「受理」「差し戻し」「未確認」のいずれかにする。

## 制約

- 製品(`app/`・`lift/`・`ci/`)に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。テストのための分岐を製品に入れない。
- Python と OCR を使わない(調査と検証にだけ使う)。
- 測る値を弱める、期待値を下げる、ウィンドウを狭める、停止や遅れを握りつぶす、の形の直しはしない。プロファイルの区切りや `navToIdleMs` の測り方を、結果が良く出るように変えない。
- 一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- `git stash` を使わない。ブランチを作らない。commit の名義は環境の設定のまま。commit・PR に AI の行を付けない。`[skip ci]` を書かない。
- AI のベンダー名、クラウドの管理の識別子、アカウント ID、ホスト名、キーを、ファイル・commit・報告に書かない。
- `app/`・`lift/`・`ci/` に触れる push は main の `deploy.yml` を動かすので、報告に書く。
