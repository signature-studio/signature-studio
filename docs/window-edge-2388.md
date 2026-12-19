# #2388: 4K・DPR 1 の窓フレーム測定で確認した前提条件

指定の E2E は両シナリオとも `ok: false`。ランナーの `accepted true` は既知失敗印によるもので、要件を満たしたという意味ではない。以下は既定テーマで、ウィンドウ一覧とデスクトップの同じ座標を読み取った結果。輝度は表示用に整数へ丸めた。

## Playlist のコンテキストメニュー

`TQuickPopupMenuWindow` の矩形は `(878,147) 103×96`。各辺の中央を外側から内側へ 12 px 読み取った。

| 辺 | 外側 6 px | 内側 6 px | 対比 | フレーム | ソフトバンド |
| --- | --- | --- | ---: | ---: | ---: |
| 左 | 70, 70, 70, 70, 70, 36 | 28, 28, 193, 193, 193, 193 | 123 | 3 | 0 |
| 右 | 58, 58, 58, 58, 58, 58 | 28, 28, 193, 193, 193, 193 | 135 | 2 | 0 |
| 上 | 70, 70, 70, 70, 70, 70 | 28, 28, 193, 193, 193, 193 | 123 | 2 | 0 |
| 下 | 58, 58, 58, 58, 58, 58 | 28, 28, 193, 193, 193, 193 | 135 | 2 | 0 |

左辺中央の外側 6 px は、メニューを開く前に同じ座標で `74, 74, 74, 74, 74, 36` だった。3 px 目として数えられた `(877,195)` の輝度 36 は開く前から存在し、メニューの矩形にも含まれない。メニューの内側では、四辺ともフレームに相当する輝度 28 の画素は 2 px。`tools/e2e/lib/visual.mjs` の `sideReading` は内外の代表輝度と異なる画素を外側からも数えるため、背景の 1 px をメニューのフレームと区別できない。製品でメニューフレームを 1 px に削ったり、背景を書き換えたりしても、この誤計測は直らない。

**前提タスク:** 開く前の画像と比較して背景の線とメニューの描画を区別できる測定、または背景が平坦なことを確認できるテスト条件を定義する。対比 20 以上、フレーム幅とソフトバンド各 2 px 以下の基準は維持する。

## F8 のプラグイン一覧

対象シナリオは Alt+F8 で `TPlugListForm` を開く。実行時のウィンドウ一覧で `(0,0) 3840×2160` を再確認した。画像も `3840×2160` なので、`tools/e2e/lib/visual.mjs` の `sideProfile` が要求する外側 6 px は全辺で画像外にあり、`measuredSides: 0` になる。これは生成表だけの問題ではない。

参考として画像の最外周から内向きに 12 px を読んだ。これはフレームの判定ではなく、外周の画像に何があるかの記録である。

| 辺 | 最外周から内側への輝度 |
| --- | --- |
| 左 | 31, 30, 31, 31, 31, 30, 31, 31, 31, 30, 31, 31 |
| 右 | 34, 36, 35, 36, 36, 36, 32, 35, 35, 35, 34, 35 |
| 上 | 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 11 |
| 下 | 31, 33, 33, 33, 33, 34, 32, 33, 34, 33, 34, 34 |

`lift/runtime/ss_desk.c` がこのウィンドウを `glass(0,0,0,0)` と報告し、`app/src/engine/desk-gl.ts` は矩形とウィンドウ領域の内側でゲストのサーフェスを合成する。ウィンドウと画像の矩形を変えない限り、製品が画像の最外周に線を描いたとしても、現行 E2E では外側を測定できない。

**前提タスク:** 全画面の一覧でフレームの内外に当たる描画面を定義する。全画面を維持して内側にフレームを設ける仕様なら、そのフレームと背景の位置を決める。ウィンドウ自体を画面内に収める仕様なら、見た目と入力座標の変更を製品要件として明示する。採点のしきい値はどちらでも変更しない。

## 製品側のフレーム（`app/src/engine/worker.ts`・`desk-gl.ts`）

- 窓クラス `TMIDIForm`（F10・F11 の設定窓）と `TPlugListForm`（F8）の窓に、2 デバイス px の不透明なフレーム（輝度 10）を描く（`worker.ts` の `FRAMED_LINE`）。フレームは `desk-gl.ts` の `u_frame` フラグとして、窓の描画モードの上に重ねる。
- DWM のガラス扱いの窓（`glass(0,0,0,0)`、`TPlugListForm`）は mode 3 のまま（ブレンド有効）で、フレームだけを不透明にする。内側の透過（premultiplied alpha）は失わない。
- Playlist の drop-down（`TQuickPopupMenuWindow`）は、この変更ではフレームを描かない。理由: この窓クラスは Channel rack・Mixer・上部バーの右クリックメニューと同じで、`ss_desk_describe` の 1 行（`lift/runtime/ss_desk.c` の `lid … class … title`）は、どの窓を開いた右クリックかを持たない。クラスでは Playlist の分だけを選べず、窓クラス全体に広げると Channel rack と Mixer の対象も変わるため、範囲を広げない。
- 前提タスク: drop-down の持ち主（開いた窓のクラス、または同等の識別子）を `ss_desk_describe` の出力に加える（`lift/runtime/ss_desk.c`、エンジン側）。その後、Playlist の drop-down だけを `FRAMED_LINE` の対象にする。

### 実測の状態

- この PR では、E2E（`accept`）を実行していない。`tools/e2e/lib/delivery.mjs` は `wrangler dev --local` を起動し、`wrangler` のローカル実行は禁止（L-112・L-132）のため。判定は CI の実行で行う。
- `visual/window-right-click-playlist-edge` の値は、前の実行（この文書の上の表）の値で、フレームを描かない現在の Playlist の状態と同じ。この PR で Playlist の画素は変わらない。判定は不合格のまま（印 `new` を残す）。
- `visual/window-tpluglistform-2-edge` は全画面のため、外側がなく判定できない（前の節と同じ）。印 `new` を残す。
- golden（`tools/e2e/golden/visual/window.tsv`）: `tpluglistform@dpr1` と `tpluglistform-2@dpr1` の画素は F8 の窓を含むため、この変更で値が変わる。前の実行では、この 2 つの golden は `HEAD` の時点で 7.03 % の変化があり、既に不合格とされていた。golden は値を変える理由を報告に書いたうえで、CI の実行結果（JSONL）から `visual.mjs record` で更新する（`tools/e2e/README.md`）。この PR では実行していないため、`window.tsv` は変えていない。merge の前に再記録が要る。
- `visual/window-right-click-playlist-golden`・`visual/window-right-click-channel-rack-golden`・`visual/window-right-click-mixer-golden` は、drop-down にフレームを描かないため、この変更で値は変わらない。
- `visual/window-right-click-channel-rack-edge` と `visual/window-right-click-mixer-edge` は、フレームの対象外のため、この変更の影響を受けない。
