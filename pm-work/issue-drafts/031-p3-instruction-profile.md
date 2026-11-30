---
draft: "031"
title: "P3 の再生中の命令の内訳を採り、直接 wasm でない関数の割合を測る"
type: Task
milestone: "M7 エンジンの性能(P3 のホットパス)"
parent: "030"
blocked_by: ["003", "004"]
labels: ["perf", "verify"]
size: M
priority: Medium
project: signature-studio/3
---

## 目的

P3 の再生中に実行される命令の内訳を、関数ごとに採る。直接 wasm でない関数の割合を、P3 の再生の中で実測する。#{{032}} の対象の選び方の根拠にする。

## 背景

- #{{030}} の読み: 既存の表(`pm-work/inputs/lift-function-classes.tsv`)の命令数の 99.65% は、直接 wasm の関数に入っている。表の出典(どの実行か)は未確認。このため、P3 の再生中の内訳を、この Issue で採り直す。
- 入力のプロジェクトは、#{{004}} が選んで commit する `inputs/p3-project.tsv` の 1 件(インストーラに含まれる demo・テンプレートの `.flp`)。依頼者の個人のファイルは使わない。
- 命令数を関数ごとに採るツールが、リポジトリに在るかは未確認。無ければ作る。
- #{{003}} の音声のツール(AudioContext の開始と、Song Mode の再生)を使う。

## 読む物

- `tools/p3-audio-probe/measure.mjs`(#{{003}} のツール)
- `inputs/p3-project.tsv`(#{{004}} の成果物)
- `pm-work/inputs/lift-function-classes.tsv`(表の形。列: va・module・instructions)
- `lift/harness/hyb/lists/lowered-b2d.txt` ほか 7 件(直接 wasm の一覧。形は VA の 1 列)
- `lift/harness/seeds/mt4-atomic-functions.tsv`(直接 wasm にしない関数の一覧。atomic)
- `pm-work/inputs/lower-rejected.tsv`(直接 wasm にしたが起動が通らなかった関数)

## やること

1. 入力が runner にあることを確かめる(`.tmp-p3-project.flp` の有無を報告に書く)。無ければ、ここで止めて「実エンジン: 実行なし(入力が無い)」と報告する。
2. 関数ごとの命令数を、P3 の再生の中で採る。採り方が既存に無ければ、採り方を作る。採り方と限界を報告に書く。
3. 採った内訳を `inputs/p3-profile.tsv` にする(列: `va`・`module`・`instructions`。見出し行を 1 行残す)。
4. 直接 wasm でない関数の命令数の割合を、モジュール別に出す。計算のツール `tools/instr-coverage/measure.mjs` を作り、JSON の 1 行を出す: `{"instrTotal","instrDirect","coveragePct","baselinePct"}`。`baselinePct` は、最初の計算の値を `inputs/p3-profile.tsv` の隣に記録する(#{{032}} の判定の基準)。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false?0:1)' "$RUNNER_TEMP/boot.json" && test -s inputs/p3-profile.tsv && node tools/instr-coverage/measure.mjs inputs/p3-profile.tsv > "$RUNNER_TEMP/cov.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim());process.exit(r.instrTotal>0&&typeof r.coveragePct==="number"&&typeof r.baselinePct==="number"?0:1)' "$RUNNER_TEMP/cov.json"
```

判定の基準: 採った内訳が空でなく、割合が計算でき、基準の値が記録されていること。割合の目標は、直接 wasm の割合が 99% 以上(M7 の完了の条件)。

## 報告の規則

- 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。
- 測定の値には「runner の値。この機械とは別枠」と書き、nproc と loadavg を添える。
- 実測と推定を分ける。「達成」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。
- 報告に書く: 採り方、採った時間、命令数の合計、モジュール別の割合(直接 wasm の関数の割合)、既存の表(#{{030}} の 99.65%)との違い。

## 制約

- 製品に新しい環境変数・#ifdef・URL パラメータ・ビルド変数を足さない。計測の切り替えを、製品に作らない。
- 依頼者の個人のプロジェクトを、リポジトリに入れない。
- Python を製品に使わない。
- ベンダー名と Cloudflare の識別子を書かない。
- sleep・timeout・nohup・末尾の `&` は使わない。

## 他のタスクとの関係

- blocked_by: #{{003}}(音声のツール)と #{{004}}(入力のプロジェクトの選定)。
- #{{032}} の対象を決める。
