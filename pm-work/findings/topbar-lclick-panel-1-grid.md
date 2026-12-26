# TQuickEditToolbarPanel #1 の左クリック格子走査（診断、Issue #3319）

対象: `topbar/lclick-panel-1-probe`（`tools/e2e/scenarios/topbar/lclick-panel-1-probe.mjs`）の DPR 2 の行。部品は `tquickedittoolbarpanel`（TQuickEditToolbarPanel の表示中の 1 番目、lid 54、矩形 1722,0 344x82 guest px、中心 1894,41）。本書は診断だけで、判定と修正はしない（効果の判定は #3243 の範囲）。

基点と版: シナリオの版は `d3e5d854`（格子走査の予算ゲート、`ok` の状態読み取りの前倒し、`openLids` の `try` 内への移動）。その前の版（`6c40fe43`、基点 `76bc8e19`）の実行は、比較のため後段に残す。受け入れの実行は 2026-12-25 14:21:18〜14:49:21 UTC。

## 変更

- シナリオに、DPR 2 の行だけの格子走査を足した（`gridOffsets`・`gridPoints`・`gridPoint`・`scanGrid`）。中心の 1 点の左クリックの処理は変えていない。
- 格子: 部品の矩形の内側、端から 5 guest px、10 px 刻み。x は 1727, 1737, … 2057（34 列）、y は 5, 15, … 75（8 行）。計 272 点。10 px 以下の矩形は点が無い（例外にならない）。
- 1 点ごとの手順: 押下前の画素（部品の矩形）→ `guest.click`（押下と解放）→ 1200 ms 待ち → 増分（部品自身の `WM_LBUTTONDOWN` の in 行の有無を「届いた」として数える）→ 画素（押下前との差。自走の画素は除く）→ 新規の窓（上位の窓）。新規の窓は点ごとに閉じる。
- 予算: 走査は `budget.canStart(GRID_NEED_MS)`（`GRID_NEED_MS` は 2700000 ms、45 分）が真のときだけ走る。偽のときは 1 点も押さず、`skipped: true` の注記と行を残す。予算なし（受け入れ）は常に全点を走査する。quarantine の topbar 行は `--budget 35m`（`.github/workflows/quarantine.yml` の 79 行）のため、この行では走査されない。
- `ok`: 中心 1 点の判定の後、走査の前にエンジン状態を読む（`ok` は `found && engine-idle`）。走査の結果は `ok` に入れていない。
- `ok`・`expectFail`・`displays`・`covers` は変えていない。共通部品（`tools/e2e/lib/`）と実行器は変えていない。既存の公開関数（`guest.click`・`picture`・`openLids`・`newWindows`・`closeNew`）を使った。

## 準備

- `npm --prefix app run build`: 終了 0（`app/dist/` を作った。生成物で、コミットしない）。
- `lift/out-app/bundle/raw/ss-Oz` は既存のものをそのまま使った。`lift/target/release/ss-build` はこの環境に無く、`cargo build --release` も行っていない。`lift/crates/` は変更していない。
- 受け入れの実行器は、e2e の配信として `wrangler dev --local` を起動する（ローカルの R2 に bundle を入れ、資格情報は渡していない）。これは受け入れコマンドが従来から行う動作。

## 受け入れの出力（改変なし）

`node tools/e2e/run.mjs --only topbar/lclick-panel-1-probe` の標準エラー（経過）。終了の行は `rows 2, accepted true`。標準出力は表示ごとに 1 行の JSON で、4k-dpr2 の行は 272 点の `detail` を持つため長く、ここには貼らない（同じ実行の標準出力そのもの）。

```text
14:21:18 seeded 654 objects, 697775491 bytes, into the local bucket
14:21:19 delivery a: wrangler dev --local on http://127.0.0.1:39521, the page on http://127.0.0.1:45319 (Access in front)
14:21:19 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
14:21:20 4k-dpr1 (DPR 1): the page started
14:21:47 4k-dpr1 (DPR 1): project open (state engine-idle)
14:22:08   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52): interval 29 lines (UP out in the increment; 1 lines after it); lines received 79
14:22:08   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2, SetWindowPos 2
14:22:08   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) wndproc: WM_LBUTTONDOWN in lid=52 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=52 1, WM_LBUTTONDOWN out lid=52 1, WM_LBUTTONUP in lid=52 1, WM_CAPTURECHANGED in lid=52 2, WM_CAPTURECHANGED out lid=52 2, msg=0x46 in lid=52 4, msg=0x46 out lid=52 4, WM_LBUTTONUP def lid=52 1, WM_LBUTTONUP out lid=52 1
14:22:08   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) other: hit 1
14:22:08 topbar/lclick-panel-1-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 20713 ms
14:22:08 4k-dpr2 (DPR 2): the page started
14:22:36 4k-dpr2 (DPR 2): project open (state engine-idle)
14:22:56   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54): interval 29 lines (UP out in the increment; 2 lines after it); lines received 80
14:22:56   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2, SetWindowPos 2
14:22:56   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) wndproc: WM_LBUTTONDOWN in lid=54 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=54 1, WM_LBUTTONDOWN out lid=54 1, WM_LBUTTONUP in lid=54 1, WM_CAPTURECHANGED in lid=54 2, WM_CAPTURECHANGED out lid=54 2, msg=0x46 in lid=54 4, msg=0x46 out lid=54 4, WM_LBUTTONUP def lid=54 1, WM_LBUTTONUP out lid=54 1
14:22:56   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) other: hit 1
14:22:57   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 272 points, every 10 px from 5 px inside the edges of 1722,0 344x82
14:26:16   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 34/272 points, received 34, 200096 ms
14:29:34   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 68/272 points, received 68, 397747 ms
14:32:51   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 102/272 points, received 102, 594810 ms
14:36:08   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 136/272 points, received 136, 792076 ms
14:39:25   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 170/272 points, received 170, 988945 ms
14:42:41   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 204/272 points, received 204, 1185503 ms
14:46:02   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 238/272 points, received 238, 1386166 ms
14:49:19   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 272/272 points, received 272, 1582863 ms
14:49:20 topbar/lclick-panel-1-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 1604160 ms
14:49:21 rows 2, accepted true
```

### 補足の確認（受け入れではない）

予算で走査を止める分岐を確かめるため、DPR 2 の行だけを `--budget 3m` で 1 回走らせた（`node tools/e2e/run.mjs --only topbar/lclick-panel-1-probe --displays 4k-dpr2 --budget 3m`）。中心の 1 点は従来どおり動き、格子は走らなかった。該当の行（標準エラー、そのまま）:

```text
14:50:46   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid (rect 1722,0 344x82): not run (the row's budget has 130547 ms left, the grid needs 2700000 ms); points 272, none pressed
14:50:46 topbar/lclick-panel-1-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 20745 ms
14:50:47 rows 1, accepted true
```

## 結果（DPR 2、部品 lid 54、矩形 1722,0 344x82）

| 項目 | 値 |
|---|---|
| 走査した点 | 272（34 列 × 8 行） |
| 届いた点（部品自身の `WM_LBUTTONDOWN` の in 行あり） | 272 / 272 |
| 絵柄が変わった点（自走の画素を除く） | 0 |
| 新規の窓が出た点 | 0 |
| 絵柄かウィンドウが変わった点（座標の一覧） | 無し（`detail` の `changed` は空） |
| 増分の受信行数（点ごと） | 69〜79 行。欠落 0（全点） |
| 走査の所要時間 | 1583.8 s（約 26.4 分、`scanGrid` の計測）。1 点あたり平均約 5.8 s。14:22:57 の開始から 14:49:19 の終了 |
| シナリオ全体の所要時間 | 1604.2 s（約 26.7 分） |
| 提示の頻度（DPR 2 の表示、`presentFps`） | 1.23 |

応答した点は無かった。届いた点は 272 で全点。絵柄とウィンドウの変化は、どの点でも出ていない。

同じ格子の前の実行（版 `6c40fe43`、2026-12-25 12:47:55〜13:27:59 UTC）も、272 点、届いた 272、絵柄の変化 0、新規の窓 0 だった。所要時間は 2404.2 s（ログの 2404154 ms。前の版の本書は 2405.7 s と書いていたが、ログに合わせて直した）、1 点あたり約 8.8 s。前後の実行で所要時間が約 1.5 倍違うのは、実行環境の差と思われる（判定には使わない）。`GRID_NEED_MS`（2700 s）は、この 2 回の計測（1584 s と 2404 s）の長い方に余裕を見た値。

## 読み方（判定はしない）

- 全 272 点で、部品の wndproc まで左ボタンの `WM_LBUTTONDOWN` が届いた（in 行がある）。
- 絵柄: どの点でも、部品の矩形で押下前と比べて変わった画素は 0（自走を除いた数も 0）。
- ウィンドウ: どの点でも新規の窓は出なかった（上位の窓のみ。子ウィンドウの出現は数えていない）。
- 注意: 絵柄は `picture`（エンジンの画素、`deskDumpBase64(true)`）で読んだ。中心の 1 点の保持の計測（`topbar/click-tquickedittoolbarpanel`）が使った合成後の画面（`guest.page.screenshot`）とは別の経路。DOM 要素の変化は見えない。
- 注意: 提示の頻度が低い（`presentFps` 1.23）。1200 ms 後の 1 枚だけで読むので、描いて戻した絵柄や、1200 ms より後に描かれる絵柄は見えない可能性がある。
- 注意: 押下前の画素は各点で取り直すが、ポインタはその時点で前の点の位置にある。移動による hover の変化があれば変化として数えるが、この実行では変化は出ていない。
- 注意: 自走の画素は、走査の前に 1000 ms 間隔で取った待機画面 2 枚の差（部品の矩形）で除いた。

## レビュー指摘への対応

- 行の予算（ブロッキング）: `scanGrid` に `budget` を渡し、`budget.canStart(GRID_NEED_MS)` が偽なら走査しない（`skipped: true` の注記）。予算なしの受け入れは全点を走査する。3 分の予算での確認は上の補足のとおり。
- `openLids` の `try` 外、`points[0].y` の参照（非ブロッキング）: `openLids` を `try` の中へ移し、列数は `gridOffsets(rect.w).length` で数える。10 px 以下の矩形は点が 0 個になり、例外にならない。ただし 10 px 以下の矩形は実行していない（`gridOffsets` の読みによる）。
- `ok` の読み取りの位置（非ブロッキング）: エンジン状態を中心 1 点の判定の後、走査の前に読む。`ok` は中心クリックだけで決まる。
- 所要時間の数字（非ブロッキング）: 2405.7 s を、ログに合わせて 2404.2 s とした（前の版の記録として）。

## 制約の確認

- 変えたもの: `tools/e2e/scenarios/topbar/lclick-panel-1-probe.mjs`（格子走査、予算ゲート、状態読み取りの位置、ヘッダ）、本書。
- 変えていないもの: `ok` の式（`found && engine-idle`）、`expectFail`、`displays`、`covers`、`tools/e2e/lib/`、実行器、`app/`、`lift/`。
- 生成物（`app/dist`、`lift/out-app/`）と一時ファイル（`.tmp-*`）はコミットしていない。

## HEAD での再実行（受け入れ、2026-12-25 15:46:42〜16:29:23 UTC）

前提: `npm --prefix app run build` を先に実行（終了 0、`app/dist/` を作った。生成物でコミットしない）。`lift/crates/` と `ss-build` は使っていない（`lift/target/release/ss-build` は無い。bundle は `lift/out-app/bundle/raw/ss-Oz` を使った）。

受け入れの出力（標準エラー、改変なし）。標準出力は同じ実行の 1 行の JSON（表示ごとに 1 行）で、4k-dpr2 の行は 272 点の `detail` を持つため、ここには貼らない。

```text
15:46:42 seeded 654 objects, 697775491 bytes, into the local bucket
15:46:43 delivery a: wrangler dev --local on http://127.0.0.1:43493, the page on http://127.0.0.1:45515 (Access in front)
15:46:44 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
15:46:44 4k-dpr1 (DPR 1): the page started
15:47:31 4k-dpr1 (DPR 1): project open (state engine-idle)
15:48:04   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52): interval 29 lines (UP out in the increment; 1 lines after it); lines received 80
15:48:04   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2, SetWindowPos 2
15:48:04   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) wndproc: WM_LBUTTONDOWN in lid=52 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=52 1, WM_LBUTTONDOWN out lid=52 1, WM_LBUTTONUP in lid=52 1, WM_CAPTURECHANGED in lid=52 2, WM_CAPTURECHANGED out lid=52 2, msg=0x46 in lid=52 4, msg=0x46 out lid=52 4, WM_LBUTTONUP def lid=52 1, WM_LBUTTONUP out lid=52 1
15:48:04   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) other: hit 1
15:48:04 topbar/lclick-panel-1-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 32936 ms
15:48:04 4k-dpr2 (DPR 2): the page started
15:48:51 4k-dpr2 (DPR 2): project open (state engine-idle)
15:49:23   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54): interval 29 lines (UP out in the increment; 2 lines after it); lines received 80
15:49:23   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2, SetWindowPos 2
15:49:23   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) wndproc: WM_LBUTTONDOWN in lid=54 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=54 1, WM_LBUTTONDOWN out lid=54 1, WM_LBUTTONUP in lid=54 1, WM_CAPTURECHANGED in lid=54 2, WM_CAPTURECHANGED out lid=54 2, msg=0x46 in lid=54 4, msg=0x46 out lid=54 4, WM_LBUTTONUP def lid=54 1, WM_LBUTTONUP out lid=54 1
15:49:23   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) other: hit 1
15:49:25   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 272 points, every 10 px from 5 px inside the edges of 1722,0 344x82
15:54:28   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 34/272 points, received 34, 304911 ms
15:59:31   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 68/272 points, received 68, 608301 ms
16:04:30   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 102/272 points, received 102, 906983 ms
16:09:28   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 136/272 points, received 136, 1204978 ms
16:14:26   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 170/272 points, received 170, 1503510 ms
16:19:25   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 204/272 points, received 204, 1801838 ms
16:24:23   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 238/272 points, received 238, 2099950 ms
16:29:21   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) grid: 272/272 points, received 272, 2397965 ms
16:29:23 topbar/lclick-panel-1-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 2432049 ms
16:29:23 rows 2, accepted true
```

この再実行の結果（DPR 2、部品 lid 54、矩形 1722,0 344x82）:

| 項目 | 値 |
|---|---|
| 走査した点 | 272（34 列 × 8 行）、`scanned 272`、`threw null` |
| 届いた点（部品自身の `WM_LBUTTONDOWN` の in 行あり） | 272 / 272 |
| 絵柄が変わった点（自走の画素を除く） | 0 |
| 新規の窓が出た点 | 0 |
| 絵柄かウィンドウが変わった点（座標の一覧） | 無し（`detail` の `changed` は空） |
| 増分の受信行数（点ごと） | 69〜79 行。欠落 0（全点） |
| 走査の所要時間 | 2399.6 s（`scanGrid` の計測、15:49:25 の開始から 16:29:21 の終了）。1 点あたり平均約 8.8 s |
| シナリオ全体の所要時間 | 2432.0 s（約 40.5 分） |
| 提示の頻度（DPR 2 の表示、`presentFps`） | 1.15 |

応答した点は無かった。届いた点は 272 で全点（この再実行でも前の 2 回と同じ結果）。

所要時間は 3 回の実測で 1583.8 s（前の版の 1 回目）、2404.2 s（版 `6c40fe43`）、2399.6 s（HEAD）。`GRID_NEED_MS`（2700 s）は最も長い実測に余裕を見た値のまま変えていない。

## CI の失敗（PR #3327、`4cf8eecd`）についての確認

失敗したチェック: Tier-1 E2E の `smoke-dpr2-2of2`・`regression-dpr2-2of3`、Tier-1 Perf Gate（L-105）、およびそれを集約する Merge Gate の `app-ci`・`engine-build`。Tier-0 は失敗していない。

- この probe は Tier-1 の smoke・regression の集合に入らない。`tools/e2e/run.mjs` の `loadLegacySet` は `scenarios/smoke/index.mjs`・`scenarios/regression/index.mjs` の列挙だけを読む。regression の `index.mjs` が読むのは `r07-topbar-numbers.mjs`・`r16-topbar-menu-value.mjs` などで、`scenarios/topbar/lclick-panel-1-probe.mjs` を参照する索引は無い。昇格済みの Tier-1 領域は `PROMOTED_GATING_AREAS`（`delivery`・`page`）だけで、`topbar` は含まれない。`ci.yml` の e2e は `--scenarios smoke|regression` だけを実行する。
- よって、失敗ログの症状（smoke-dpr2-2of2 の `page/startup-sequence`、regression-dpr2-2of3 の `topbar-menu-value` の fps 52.8 と 65121 ms、`recent-persists` の `engineStuckRunning=true`、perf gate の `boot run 2 did not reach engine-idle` と `InvalidStateError`）は、この差分（`tools/e2e/scenarios/topbar/lclick-panel-1-probe.mjs` と本書）の処理を通っていない。
- 残る確認: 失敗したシャードと Perf Gate をローカルでは再実行していない（所要時間の制約）。したがって「一時的な揺れだった」とは断定しない。差分がそれらに効かないことを、索引と実行器の読みで確かめただけである。CI の再実行で判定する。
