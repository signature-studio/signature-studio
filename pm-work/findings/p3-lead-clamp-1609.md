# Song Mode の途切れ（#1609）: 測定の事実と未解決の点

状態: 製品コードは未変更。途切れは HEAD で再現していない。原因は未確定。
`Closes #1609` が PR 本文に付くのは `tools/harness-v2/format-pr-body.sh` の固定文言によるもので、この PR の範囲外（PM・ハーネス側の判断が要る。Issue を閉じないためには修正前にマージしない）。

## 1. 結論（HEAD 時点）

- 受け入れの述語（`--play 1 --hz 1000 --mouse 20 --sound`、3 回）は、HEAD の製品コードで毎回通る（途切れ 0、`last60sUnderruns` 0）。述語だけでは修正の効果を区別できない。
- Issue の基準（窓の途切れ中央値 11、起動後 10 秒の直近 60 秒で 8〜17 件、依頼者実機 343 件/60 秒）は、このランナーで再現していない（試行 177・178・180・184・185 の測定の合計）。
- 原因は計測で確かめていない。Issue の制約（原因を計測で確かめてから直す）に従い、製品コードは変えない。

## 2. 試行 185（HEAD の製品、`ss-build engine` と `ss-build bundle` を新規ビルド。製品コードは未変更）

| 条件 | error | playing | nonSilentDelta | 途切れ（起動後 10 秒の直近 60 秒 / 窓の `last60sUnderruns` / 窓の `underrunDelta`） | inputRateOk | `fillMinFrames`（起動からの最小） |
| --- | --- | --- | --- | --- | --- | --- |
| 受け入れ 1 回目（`--dpr 1.75`） | null | true | 1,122 | 0 / 0 / 0 | true | 1,792 |
| 受け入れ 2 回目 | null | true | 1,140 | 0 / 0 / 0 | true | 210 |
| 受け入れ 3 回目 | null | true | 1,136 | 0 / 0 / 0 | true | 2,304 |
| 実機の条件 `--play 0 --mouse 0`（音なし） | null | true | 0 | 0 / 0 / 0 | null | 2,405 |
| 再現を試す `--dpr 2.5 --play 1 --hz 1000 --mouse 20 --sound`（画面 5440x2730 device px） | null | true | 1,084 | - / 0 / 0 | true | 1,863 |

- 依頼者実機の条件（再生もマウス操作も無い、起動 10 秒後の 60 秒）: `--play 0 --mouse 0` の測定で、起動 10 秒後の直近 60 秒の途切れは 0、起動 130 秒時点の直近 60 秒も 0。ただし `nonSilentDelta` が 0 で音は鳴っていないため、P3 の証拠にはならない。
- 受け入れ 2 回目の `fillMinFrames` 210 は、途切れ判定の 128 フレーム（1 量子）に近い値。ただし `fillMinFrames` は起動からの累計の最小で、窓の値ではない。窓の中か起動直後かは、この測定では分けられていない。

## 3. コードで確かめた事実（読解、HEAD）

- 途切れの判定: `app/src/audio/ss-out.worklet.js` は、`have = min(fill, n)`（119 行）を求め、`have < n`（165 行）の量子を途切れとして数える（`n` は 1 量子の 128 フレーム）。
- 先読みのクランプ: `lift/runtime/ss_dsound.c` `effective_lead_frames()`（531〜550 行）。外部コンシューマで再生中、非 primary・ループ・512 フレーム超のバッファの最小長 `min_sf` に対し、`lead ≤ min_sf - 256`（547 行）へ縮める。既定の先読みは 300 ms。
- 起床の時刻: `ss_audio_next_tick()`（628 行、671 行）は外部コンシューマで `due = w - effective_lead/2`。起床から途切れまでの余裕は `lead/2 - 128` フレーム（`min_sf = 2048` なら `lead = 1792`、余裕は約 16 ms）。
- クランプを外せない理由: `mix_chunk` は外部コンシューマのループバッファで、`buffered_until`（ゲストが書いた範囲）より先を無音にする（328 行付近）。無音は ring に「書かれたフレーム」として入るため、ワークレットの途切れとして数えられない。クランプを外して数え方を避けることは、Issue が禁じる改変に当たる。
- UI ターンの可否: `lift/runtime/ss_thread.c` `audio_headroom_ms()`（979 行）は `ss_audio_slack_ms()` が 22 ms 未満で不許可。`ss_audio_slack_ms()`（`ss_dsound.c` 1340 行）は、ループバッファの `sf < 1024` で 0 を返す。

## 4. 原因の仮説（未確認。計測で分けるまで現状として扱わない）

- H-a: マウス入力に伴う UI ターンや描画が、補充の呼び出し間隔を余裕より長くする。
- H-b: エンジンのスレッドが、ファイル読み込みの完了待ちで補充できない区間がある。
- H-c: クランプで余裕が縮み、わずかな遅れで途切れる。

いずれも、この runner の窓の中では遅れが観測されていない（`waitsWindow` 0、窓の中で `fminLow` が空）。H-c は §3 の算術の上にあるが、`min_sf` の実値を測っていないため未確認。

## 5. 次の分解（PM の前提分解の候補）

1. 途切れを再現する条件を作る。試行 185 の `--dpr 2.5` では再現しなかった。依頼者の測定条件（機種・ブラウザ・負荷）を確かめ、Issue の基準（中央値 11）と同じ条件を得る。
2. 再現した窓について、補充の遅れ（起床から `audio_sync` までの時間、`audio_sync` の呼ばれない最長の区間、使われた `min_sf` と実効 lead）を窓の差分で取る計測を、製品の挙動を変えずに追加する。環境変数・URL パラメータは足さない。
3. 原因が確かめられた後に製品を直し、同じ版の測定器で変更前後を 3 回ずつ比べる。P1・P2・P3 は perf-gate で確かめる。

## 6. 測定器について

- `tools/p3-audio-probe/measure-live.mjs` の診断項目（`paceWindow`・`threadRuns`・`fminLow`・`engineSkippedDelta`・`fillFramesAt70`/`At130` など）は報告のみで、判定に使わない。
- 窓の値は差分で取る。`paceMaxCumulative`・`maxWaitDriftCumulativeMs`・`fillMinFrames` は起動からの累計で、窓の値ではない。
- `inputRateOk` は `window.__pm.coal`（ページが受けた pointermove の件数の合計）で判定する。CDP の送信件数（`inputSentPerSec`、約 80〜140 件/秒）とは別の数。
