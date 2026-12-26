# トップバー drop-down の Undo 押下先を矢印キーで列挙する計測（topbar/command-undo-key-probe、Issue #3479）

状態: **診断として完了（受け入れ ok true）。ただし列挙は項目 1 で打ち切り。** 項目 1 は押せたが、足した音は戻らず（0.0%）、格子が全面的に変わったため、右クリックで格子を戻せず、項目 2 以降は押していない。Undo の押下先は、この計測では特定できていない。

## シナリオ

- `tools/e2e/scenarios/topbar/command-undo-key-probe.mjs`、id `topbar/command-undo-key-probe`、4k-dpr1、`covers` なし、`expectFail` なし、`needsMs` 1500000（診断のみ）。
- 上段で幅 80 px を超える最初の部品（block #2、中心 150,20）を左クリックし、開いた drop-down の矩形をウィンドウ表から読む。座標は決め打ちしない。
- 対照（windows/piano-note-undo と同じ手順）: 鉛筆で音を 1 つ足し、Ctrl+Z を押し、格子を読む。
- 項目の列挙（k = 1 から 30 まで）: 各回で、格子を足す前の画素へ戻し（右クリック 1 回）、音を 1 つ足し、drop-down を開き直し、↓ を k 回押す。k 番目の ↓ が強調を動かさなければ Enter を押さず、drop-down を閉じる。動けば Enter を押し、1.2 秒後に読む（drop-down が閉じたか、新しいウィンドウ、OPFS 保存ダイアログ（#fx-cancel-dialog で閉じる）、格子の変化のうち足す前の画素へ戻った割合、エンジン状態）。

## 実行

- 受け入れ: `node tools/e2e/run.mjs --only topbar/command-undo-key-probe`。実行前に `npm --prefix app run build` で `app/dist` を作った。
- 結果: `ok true`、`engine-idle`、`errors 0/0/0`、`stuck 0`、所要 180344 ms（約 3 分）。出力の末尾は `rows 1, accepted true`。

## 受け入れの出力（notes、改変なし）

```text
picture 3840x2160; upper row y 0-41, background #596267; blocks 24
block #2 (x 4-296, width 293): centre 150,20
drop-down lid 176 at 142,36 237x619 (closed yes): the k-th item is run by ArrowDown k times and Enter, for k = 1 to 30 at most
control (as windows/piano-note-undo): the note added 912 px in the grid; Ctrl+Z changed 912 px of it, and 0 px still differ from the picture before any note: Ctrl+Z takes the note back
| 項目 | ↓ で動いたか | Enter | drop-down 閉じた | 新しいウィンドウ | OPFS 保存ダイアログ | 格子（足した後からの変化 / うち足す前へ戻った / 足す前との差） | エンジン状態 |
|---|---|---|---|---|---|---|---|
| 1 | はい（4427 px） | 押下 | はい | なし | いいえ | 1164323 px / 戻った 0 px（0.0%）/ 足す前との差 1164323 px | engine-idle |
| 2 | - | 未押下: the grid is not back to the picture before any note after one right-click (1164323 px differ), so the round is not run | - | - | - | - | engine-idle |
the probe ends: round 2: the grid is not back to the picture before any note after one right-click (1164323 px differ), so the round is not run
drop-down opened in 1 of 2 round(s); Enter pressed in 1; the change taken back (95% of the changed grid px, at least 40 px) in round(s): none; OPFS Save dialog opened in 0 round(s)
the grid after the last round: not restored (1164323 px differ)
ok: the drop-down opened in 1 round(s) and the control is recorded
```

## 所見

- 対照: Ctrl+Z は効いた（912 px 足し、912 px 戻し、差 0 px）。よって、以降の結果は Undo の判定に使える。
- 項目 1（k = 1）: ↓ を 1 回押すと、強調の変化は 4427 px（drop-down の中）。Enter の後、drop-down は閉じ、新しいウィンドウと OPFS 保存ダイアログは出なかった。
- 項目 1 の後、格子は 1164323 px 変わった。足した音の画素は 0.0% しか戻らず、右クリック 1 回では足す前の画素へ戻らなかった。足す前との差も同じ 1164323 px で、格子の全体が変わったとみられる。画面の内容は読んでいないので、何が変わったかは確かめていない。
- 項目 1 は、足した音を戻していないので、Undo の押下先ではないと見られる。
- 格子が戻らないため、仕様どおり round 2 で打ち切った。項目 2 から 30 までは押していない。

## シナリオ内の判断

- k 番目の ↓ が強調を動かさない回は、Enter を押さない。Enter を押すと、前の項目（列挙の末尾）が再び走るため。動かない回が 2 回続くと列挙を終える（仕様の終了条件）。今回の実行では発生しなかった。
- 格子を戻すのは右クリック 1 回（仕様どおり）。戻らなければ、その回で打ち切り、理由を記録する。
- 列挙は `MAX_K` 30 回まで。受け入れと judge では `--budget` が無いため、行の残り時間による打ち切りは働かない。

## 未了の項目

- 項目 1 がなぜ格子全体を変えたかは未確認（格子の画面内容は読んでいない）。
- 項目 1 の後に格子を足す前へ戻す手段がないため、この手順では項目 2 以降を押せない。列挙を続けるには、項目ごとに状態を戻す手順（例: プロジェクトの開き直し）が要る。これは次の作業で決める。
- 受け入れの実行は `tools/e2e/lib/delivery.mjs` が `wrangler dev --local` を子プロセスとして起動する（出力の `delivery a: wrangler dev --local`）。AGENTS.md の L-112・L-132（ローカルで wrangler を実行しない）との関係は、既存の未決事項（`topbar-command-undo-probe.md` の「未了の項目」）と同じである。
