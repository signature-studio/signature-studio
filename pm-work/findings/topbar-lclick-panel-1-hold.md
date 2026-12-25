# TQuickEditToolbarPanel #1 の押下・保持・解放の計測（診断、Issue #3289）

対象: `topbar/click-tquickedittoolbarpanel`（`tools/e2e/scenarios/topbar/click-tquickedittoolbarpanel.mjs`）。部品は `tquickedittoolbarpanel`（TQuickEditToolbarPanel の表示中の 1 番目、lid 54）。保持の計測は DPR 2（`4k-dpr2`）の行だけで行う。本書は診断だけで、効果の実装はしていない。

基点と版: 実行の基点は `origin/main`（`df4d0df7`）。シナリオの初版は PR のコミット `8733248d`。本書の計測は、その初版をレビュー指摘に沿って直したシナリオで行った（この修正は本書と同じコミットに入る）。

## 変更（シナリオと本書）

- 表示: `displays` は元の 3 表示（`4k-dpr1`・`4k-random`・`4k-dpr2`）に戻した。保持の計測は `window.devicePixelRatio === 2` の行だけで行う。他の行は従来の左クリック判定だけを実行する。
- 判定: シナリオの `ok` は従来の左クリック判定（`partOperation` の `click`）だけ。保持の計測は `ok` に入れていない。`expectFail: 'new'` は外していない。
- 押下: 左ボタンを部品の中心で押し、解放まで約 1 秒保つ。押下後、まず表を読み（押下から 0〜881 ms）、次に押下中の画素を 1000 ms に要求し、その後に解放する。
- 画素: 部品の矩形（guest 画素 1722,0 の 344x82）だけを `guest.page.screenshot` の `clip` で取る。clip の位置は #desktop の箱（CSS px）に guest 画素を換算して求める。DPR 2 では 1 device px が 1 guest 画素になる。寸法が部品の矩形と違えば読みは失敗する（今回は失敗していない）。
- 時点: 押下中・離した直後・離して 1200 ms 後の 3 点。各点で画素と表を 1 回ずつ読み、要求と返却の時刻（押下または解放からの ms）を記録する。窓は「押下前に開いていた lid」を除いた新規の窓を数える。
- 例外: 保持の途中で例外が出ても、`finally` で解放と閉じ処理（`closeNew`）を行う。
- 関数: 既存の公開関数だけを使った（`guest.move`・`guest.send`・`guest.pointAt`・`guest.desk`・`guest.page.screenshot`・`newWindows`・`openLids`・`closeNew`・`windowTable`・`partOf`・`findPart`・`partTargetPoint`・`partOperation`・`absoluteRect`・`decodePngRgba`）。`tools/e2e/lib/` は変更していない。足りない関数は無かったので、停止はしていない。

## 準備

- `npm --prefix app run build`: 終了 0（`app/dist/` を作った。生成物で、コミットしない）。`app/dist` が無いと配信が起動前に失敗するため、受け入れの前に実行した（最初の受け入れの実行は、この不足で失敗した）。
- `lift/crates/` は変更していないので、engine の再ビルドはしていない。`lift/target/release/ss-build` は使っていない。

## 受け入れの出力（改変なし）

`node tools/e2e/run.mjs --only topbar/click-tquickedittoolbarpanel` の標準エラー（経過）。終了コード 0:

```text
10:44:53 seeded 654 objects, 697775794 bytes, into the local bucket
10:44:54 delivery a: wrangler dev --local on http://127.0.0.1:43253, the page on http://127.0.0.1:33439 (Access in front)
10:44:54 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
10:44:55 4k-dpr1 (DPR 1): the page started
10:45:24 4k-dpr1 (DPR 1): project open (state engine-idle)
10:45:45 topbar/click-tquickedittoolbarpanel (4k-dpr1, DPR 1): ok false, engine engine-idle, errors 0/0/0, stuck 0, 21298 ms
10:45:46 4k-random (DPR 1.95): the page started
10:46:14 4k-random (DPR 1.95): project open (state engine-idle)
10:46:35 topbar/click-tquickedittoolbarpanel (4k-random, DPR 1.95): ok false, engine engine-idle, errors 0/0/0, stuck 0, 20858 ms
10:46:36 4k-random (DPR 1.04): the page started
10:47:04 4k-random (DPR 1.04): project open (state engine-idle)
10:47:25 topbar/click-tquickedittoolbarpanel (4k-random, DPR 1.04): ok false, engine engine-idle, errors 0/0/0, stuck 0, 21425 ms
10:47:26 4k-dpr2 (DPR 2): the page started
10:47:55 4k-dpr2 (DPR 2): project open (state engine-idle)
10:48:24 topbar/click-tquickedittoolbarpanel (4k-dpr2, DPR 2): ok false, engine engine-idle, errors 0/0/0, stuck 0, 28756 ms
10:48:24 rows 4, accepted true
```

同じ実行の標準出力の JSON のシナリオの `notes`（表示ごと）:

```text
4k-dpr1 (DPR 1) ok=false engine=engine-idle presentFps=2.35
  tquickedittoolbarpanel click: no effect (picture unchanged; opened none; menu none; rect 861,0 172x41 at 947,21 colours 15; under the point CANVAS)
4k-random (DPR 1.95) ok=false engine=engine-idle presentFps=2.25
  tquickedittoolbarpanel click: no effect (picture unchanged; opened none; menu none; rect 1722,0 344x82 at 1894,41 colours 15; under the point CANVAS)
4k-random (DPR 1.04) ok=false engine=engine-idle presentFps=2.38
  tquickedittoolbarpanel click: no effect (picture unchanged; opened none; menu none; rect 861,0 172x41 at 947,21 colours 15; under the point CANVAS)
4k-dpr2 (DPR 2) ok=false engine=engine-idle presentFps=2.16
  tquickedittoolbarpanel click: no effect (picture unchanged; opened none; menu none; rect 1722,0 344x82 at 1894,41 colours 15; under the point CANVAS)
  tquickedittoolbarpanel hold (DPR 2, lid 54 TQuickEditToolbarPanel): rect 1722,0 344x82, press at 1894,41, held 1114 ms; part pixels moving by themselves (1000 ms apart): 0
  tquickedittoolbarpanel hold, held (from the press: picture requested at 1000 ms, returned at 1105 ms; windows requested at 0 ms, returned at 881 ms): part changed 0 px, not moving by themselves 0 px; opened none
  tquickedittoolbarpanel hold, released (from the release: picture requested at 0 ms, returned at 64 ms; windows requested at 64 ms, returned at 958 ms): part changed 0 px, not moving by themselves 0 px; opened none
  tquickedittoolbarpanel hold, after release (from the release: picture requested at 1200 ms, returned at 1346 ms; windows requested at 1346 ms, returned at 2244 ms): part changed 0 px, not moving by themselves 0 px; opened none
  tquickedittoolbarpanel hold: windows still new after the close none
```

## 結果（DPR 2、部品 lid 54、矩形 1722,0 344x82、中心 1894,41）

| 時点 | 画素（要求 → 返却） | 窓（要求 → 返却） | 部品の変化画素 | 自走を除いた変化画素 | 新規ウィンドウ |
|---|---|---|---|---|---|
| 押下中（押下から） | 1000 → 1105 ms | 0 → 881 ms | 0 | 0 | なし |
| 離した直後（解放から） | 0 → 64 ms | 64 → 958 ms | 0 | 0 | なし |
| 離して 1200 ms 後（解放から） | 1200 → 1346 ms | 1346 → 2244 ms | 0 | 0 | なし |

- 押下から解放まで 1114 ms（要件は約 1 秒）。押下中の画素は押下から 1000 ms に要求し、1105 ms に返った。
- 自走（1000 ms 間隔の待機画面 2 枚の差）: 0 px。
- 閉じ処理の後に残った新規ウィンドウ: なし。
- 従来の左クリック判定: 効果なし（画素は前後で同じ、新規ウィンドウなし）。`expectFail` の想定どおり。
- 提示頻度（`presentFps`）: 2.16。

## 読み方（判定はしない）

- 押下中・離した直後・離して 1200 ms 後のいずれでも、部品の矩形で変わった画素は 0、新規ウィンドウも 0。この実行の範囲では、押している間にも、離した後にも、部品の絵柄もウィンドウも変わっていない。
- #3252 の実測は離して 1200 ms 後だけだった。本計測は押下中の時点を加えた。押下中にも絵柄・ウィンドウは出ていない。
- 4k-dpr1 と 4k-random の行は従来どおり左クリック判定だけで、保持の計測は行っていない。

## 制約

- 画素の取得経路: この計測の画素は `guest.page.screenshot`（合成後の画面）から、部品の矩形だけを取る。他の読み（`pixelHashRegion`・`picture`）はエンジンの画素（`deskDumpBase64(true)`）を使う。両者は同じ画素ではない。#desktop に重なる DOM 要素（ヒントや枠など）は差分に入り得る。自走の除外は 1 秒間隔の待機画面 2 枚でしか効かないので、押下中だけ現れる DOM 要素は除けない。0 px は「合成後の画面の部品の矩形に変化がない」ことを示し、「エンジンの画素に変化がない」ことまでは示さない。
- 提示頻度: `presentFps` は約 2.2 で、画面は約 0.5 s より長い間隔でしか提示されない。0.5 s より短く描いて戻した絵柄は見えない可能性がある。
- 押下中の窓: 表は押下の直後（0〜881 ms）に 1 回読み、その後に押下中の画素を読む。881 ms より後に押下中に開いた窓は、解放直後の表（64〜958 ms）で見える。押下中に開いて閉じた窓は見えない。入力は送っていないので、開いたままの窓は見える。
- 窓の数え方: 各点の窓は「押下前に開いていた lid」を除いた新規の窓の累積。表の要求・返却の時刻は notes に出している。
- 押下が部品の wndproc に届いたかは、この計測では確かめていない（ウィンドウの API 追跡を有効にしていない）。左ボタンの入力行は engine のログに出ない（`lift/runtime/ss_input.c` の `note_rbutton` は右ボタンだけ）。届いたかの確認は、`topbar/lclick-panel-1-probe`（`tools/e2e/scenarios/topbar/lclick-panel-1-probe.mjs`）の方法（ウィンドウの API 追跡と wndproc の行）が要る。
- 部品の外の変化（正の対照）は、この実行では数えていない。
- 保持の長さ: 1114 ms。前版の 3616 ms は、全画面のスクリーンショットを PNG 復号していたことと、押下中の表の読みを画素の読みの後に置いていたことが原因だった。部品の矩形だけを取り、表を先に読むように直して、約 1 秒に収まった。
