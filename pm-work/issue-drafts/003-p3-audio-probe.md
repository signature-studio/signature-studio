---
draft: "003"
title: "P3 の音声の実測のツールを作る(AudioContext を開始し、underrun を数える)"
type: Task
milestone: "M1 描画と音声の分離(P3)"
parent: "001"
blocked_by: []
labels: ["audio", "verify"]
size: M
priority: Urgent
project: signature-studio/3
---

## 目的

P3(Song Mode で音が途切れない)の判定のためのツールを作る。ツールは、製品の既定の動作を変えずに、AudioContext を開始して、再生の quantum と underrun を数える。#{{002}}(分離の前後の比較)と#{{004}}(所定のプロジェクトの実測)が、このツールを使う。

## 背景

- 旧の測定(pm-work/findings/survey-c2-worker-split.md の手順 6)では、AudioContext が `suspended` のまま(status `needs-gesture`)で、AudioWorklet が再生の quantum を 1 つも数えていなかった(`quantaWhilePlaying` 0)。このため、旧の `underrunQuanta` 0 は測定ではなかった。
- 音声の状態は `window.__app.audio.detail()` で読める。項目は `app/src/audio/page-audio.ts` の 42〜43 行(音声の状態の型)と、249 行(取得)。
- AudioContext を、ユーザーの操作と同じ経路で開始させる方法は未確認。推定: CDP の `Input.dispatchMouseEvent` で、ページのボタン押下と同じ入力を送る。
- 起動時の「使用状況の送信への同意」のダイアログは、ツールの中で「No thanks」で閉じる。製品の既定の動作は変えない。
- P3 の入力のプロジェクトは#{{004}} で扱う。この Issue は、既定のプロジェクト(起動直後の状態)で、ツールが音声の状態を読めることを確かめる。

## 読む物

- `app/src/audio/page-audio.ts`(42〜43 行: 音声の状態の型。249 行: 取得)、`app/src/audio/soft-sink.ts`(1〜6 行のコメント: AudioWorklet が動かない間の読み位置)
- `lift/runtime/fle_audio_transport.c`(54 行: 音声の書き込み `fle_js_publish`。108 行付近: 音声の待ち `fle_js_wait`)
- `tools/boot-check/boot-bundle.mjs`、`tools/boot-check/cdp.mjs`(起動と CDP の手順)
- `tools/verify-kit/tools/r635-run.sh`(既存の P3 の 1 回の列。出力の形の参考)
- `pm-work/findings/survey-c2-worker-split.md`(手順 6 の判定)

## やること

1. ツール `tools/p3-audio-probe/measure.mjs` を作る。引数は次のとおり。
   - bundle の絶対パス(必須)。
   - プロジェクトのファイル(任意。#{{004}} で使う。指定があれば、そのプロジェクトを開いてから Song Mode で再生する手順をツールの中に作る)。
   - `--load none|ui`(既定は none)。`ui` は、測定の間、UI の更新を続ける操作を一定間隔で行う(ウィンドウの中の点へのマウス移動を、CDP の Input イベントで 50 ms ごとに送る)。#{{002}} が使う。
2. stdout には JSON の 1 行だけを出す。ログは stderr に出す。
3. ツールは、engine-idle の後に、ページの操作と同じ入力(CDP の Input イベント)で AudioContext を開始させる。開始の方法と、開始できたかの確認を、報告に書く。
4. 開始の後、約 10 秒再生する(再生の開始はツールが行う)。その間の音声の状態を読む。JSON の項目: `state`・`standIn`・`error`・`ctxState`・`status`・`quantaWhilePlaying`・`underrunQuanta`・`engineGapFrames`・`playingSeconds`・`load`・`presentsDelta`(測定の間の `deskStats.presents` の増分)。
5. 変更の前後の音声の状態を、報告に貼る。ツールが AudioContext を開始できない場合は、「未確認」と書いて理由を書く。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false?0:1)' "$RUNNER_TEMP/boot.json" && node tools/p3-audio-probe/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/p3-probe.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim());const ok=r.error===null&&r.ctxState==="running"&&r.quantaWhilePlaying>0&&typeof r.underrunQuanta==="number"&&typeof r.engineGapFrames==="number";process.exit(ok?0:1)' "$RUNNER_TEMP/p3-probe.json"
```

判定の基準: ツールの出力の生の値を、上の node -e が読む。AudioContext が `running` になり、再生の quantum が 1 以上数えられ、`underrunQuanta` と `engineGapFrames` が数値で出ている。

## 報告の規則

- 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。
- 測定の値には「runner の値。この機械とは別枠」と書き、nproc と loadavg を添える。
- 耳の確認は行わない。「音が途切れない」とは書かない。
- 実測と推定を分ける。「達成」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。
- 出力が取れない物は「確認できない」と書く。

## 制約

- 製品に新しい環境変数・#ifdef・URL パラメータ・ビルド変数を足さない。ツールの引数は製品の設定ではない。
- 製品の既定の動作を、測定のためだけに変えない。測定の操作はツールの中だけで行う。
- 依頼者の個人のプロジェクトを、リポジトリに入れない。
- Python を製品に使わない。ツールは JavaScript で書く。
- ベンダー名と Cloudflare の識別子を書かない。
- sleep・timeout・nohup・末尾の `&` は使わない。待ちは JS のタイマーで行う。一時ファイルは `.tmp-*` に置く。

## 他のタスクとの関係

- #{{002}}(分離の前後の比較)と #{{004}}(所定のプロジェクトの実測)と #{{031}}(P3 の再生中の命令数)が、このツールを使う。
