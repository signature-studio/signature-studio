# Settings > General のスクロールの描画崩れ（L-064・#2382）の再現記録

確認した HEAD: `20a0602c`（`app/` と `lift/` は `origin/main`（`95312e9b`）と同一。変更は E2E シナリオだけ）。

## 実行結果（この HEAD・この機械）

| 実行 | 宣言の表示 | 結果 |
|---|---|---|
| `node tools/e2e/run.mjs --only settings/general-scroll-keeps-picture --displays 4k-dpr1` | 4k-dpr1 | ok true。ページ領域 656x829。scroll で画素が動いた true、戻すと同一 true、黒い区画（256 px 以上）は上・下・戻しの全てで 0 |
| 同 `--displays dpr:1.75`（シナリオの宣言を一時的に変えて実行） | dpr:1.75 | ok true。ページ領域 1150x1451。動いた true、同一 true、黒い区画 0 |
| `settings/diag-general-scroll-trace` を `dpr:1.75` で実行（宣言を一時的に変えて実行） | dpr:1.75 | 上から下へ 6 段・戻し 10 段の全てで、`diff vs top` 0 px（`page zero` 0 px） |

## 判定の読み方

- 4k-dpr1 と dpr:1.75 の両方で、このシナリオ（ブラウザのページのスクリーンショットで判定）は、現在の HEAD では崩れを検出しない。
- diag の値（`diff vs top` 0 px）は、`deskDumpBase64(true)`（`app/src/main.ts:430`）の読み戻しから来る。この読み戻しは `app/src/engine/worker.ts` の `desk-peek` で、描画 Worker の GL キャンバスを読む（`render-worker.ts` の `readPixelsForEngine`）。スクリーンショットとは別経路。
- 1150 x 1451 = 1,668,650 は、dpr:1.75 の General ページの画素数。依頼者の報告「0/1668650」は、この読み戻しの値と一致する。
- 読み戻しは 0 変化、スクリーンショットは変化あり。この食い違いは未解明。読み戻しが古い内容を返すのか、スクリーンショットの取り方の差かは確かめていない。

## 製品側の候補（未検証・修正は入れていない）

- `lift/runtime/ss_win.c`: 決定 0319 の ScrollWindowEx 模型（`ss_win_scroll`、子の `pm_dx`/`pm_dy` の扱い）と、`ss_win_redraw_tree`。
- `app/src/engine/desk-gl.ts`: `applyScrolls`（スクロールのブリットを GPU の中で行う）と `upload`（dirty 矩形の texSubImage2D）。

根拠の無い修正は入れていない。次の調査は、(1) dpr:1.75 で読み戻しが古い内容を返すかの切り分け、(2) 同じ操作でスクリーンショットと読み戻しが食い違う画素の位置の特定、の 2 つ。
