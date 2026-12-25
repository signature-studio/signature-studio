# TQuickEditToolbarPanel #1 の左クリックの連鎖（診断、Issue #3252）

対象: `topbar/lclick-panel-1-probe`（`tools/e2e/scenarios/topbar/lclick-panel-1-probe.mjs`）。パネル #1 は `tquickedittoolbarpanel`（TQuickEditToolbarPanel の表示中の 1 番目。#3243 の対象）。

実行した HEAD は `06d0da3e`（シナリオは `befd643f` で入り、この版でも変えていない）。実行は 2026-12-25 07:45:30〜07:47:06 UTC。本書は診断だけで、判定はしない（効果の判定は #3243 の範囲）。

本書は、前の版（HEAD `1f14e104` での実行の記録）を置き換える。前の版の数値は現在の HEAD の実行ではないため引用しない。

## 準備

- `npm --prefix app run build`: 終了 0。`app/dist/` を作った（生成物。コミットしない）。
- `lift/target/release/ss-build engine`: 終了 0（engine total took 32.1 s）。
- `lift/target/release/ss-build bundle`: 終了 0。upload は行っていない（`nothing was uploaded`）。`lift/out-app/bundle/{raw,br}/ss-Oz` を作った（生成物。コミットしない）。判定（judge）の受け入れは `lift/out-app/bundle/raw/ss-Oz` を要求するため、上の 2 段で作った。
- `cargo build --release` は行っていない。既存の `lift/target/release/ss-build` を使った。`lift/crates/` は変更していない。

## 受け入れの出力（改変なし）

`node tools/e2e/run.mjs --only topbar/lclick-panel-1-probe` の標準エラー（経過）:

```text
07:45:30 seeded 654 objects, 697774713 bytes, into the local bucket
07:45:31 delivery a: wrangler dev --local on http://127.0.0.1:35149, the page on http://127.0.0.1:33507 (Access in front)
07:45:31 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
07:45:32 4k-dpr1 (DPR 1): the page started
07:45:59 4k-dpr1 (DPR 1): project open (state engine-idle)
07:46:19   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52): interval 29 lines (UP out in the increment; 1 lines after it); lines received 80
07:46:19   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2, SetWindowPos 2
07:46:19   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) wndproc: WM_LBUTTONDOWN in lid=52 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=52 1, WM_LBUTTONDOWN out lid=52 1, WM_LBUTTONUP in lid=52 1, WM_CAPTURECHANGED in lid=52 2, WM_CAPTURECHANGED out lid=52 2, msg=0x46 in lid=52 4, msg=0x46 out lid=52 4, WM_LBUTTONUP def lid=52 1, WM_LBUTTONUP out lid=52 1
07:46:19   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 1, lid 52) other: hit 1
07:46:19 topbar/lclick-panel-1-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 19902 ms
07:46:19 4k-dpr2 (DPR 2): the page started
07:46:45 4k-dpr2 (DPR 2): project open (state engine-idle)
07:47:05   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54): interval 29 lines (UP out in the increment; 2 lines after it); lines received 80
07:47:05   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2, SetWindowPos 2
07:47:05   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) wndproc: WM_LBUTTONDOWN in lid=54 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=54 1, WM_LBUTTONDOWN out lid=54 1, WM_LBUTTONUP in lid=54 1, WM_CAPTURECHANGED in lid=54 2, WM_CAPTURECHANGED out lid=54 2, msg=0x46 in lid=54 4, msg=0x46 out lid=54 4, WM_LBUTTONUP def lid=54 1, WM_LBUTTONUP out lid=54 1
07:47:05   topbar/lclick-panel-1-probe: tquickedittoolbarpanel (DPR 2, lid 54) other: hit 1
07:47:05 topbar/lclick-panel-1-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 19807 ms
07:47:06 rows 2, accepted true
```

同じ実行の標準出力（表示の行ごとに 1 行の JSON）:

```text
{"display":{"width":3840,"height":2160,"dpr":1,"refreshHzTarget":120,"achievedFps":47.3,"cssWidth":3840,"cssHeight":2160,"rafFrames":2154,"rafSeconds":45.54,"presentFps":2.01},"name":"4k-dpr1","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/lclick-panel-1-probe","name":"topbar/lclick-panel-1-probe","area":"topbar","covers":[],"repeat":1,"displays":["4k-dpr1","4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":19902,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":8767,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":40,"presentFps":2.01,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["tquickedittoolbarpanel (TQuickEditToolbarPanel #1) (DPR 1, lid 52): rect 861,0 172x41, centre 947,20; holders 4: lid 14 TFruityLoopsMainForm, lid 50 TQuickControlBar (child), lid 51 TQuickEditToolBar (child), lid 52 TQuickEditToolbarPanel (child); frontmost lid 52 TQuickEditToolbarPanel (child); the part is frontmost true; input: no left-button input line in lift/runtime (not counted); WM_LBUTTONDOWN in 1 out 1 (own lid 52: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); interval 29 lines (UP out in the increment; 1 lines after it); part changed 0 (moves by itself 0, not by itself 0); whole picture changed 825; lines received 80"],"details":[],"display":"4k-dpr1","results":[{"part":"tquickedittoolbarpanel","found":true,"lid":52,"cls":"TQuickEditToolbarPanel","n":1,"rect":{"x":861,"y":0,"w":172,"h":41},"centre":{"x":947,"y":20},"dpr":1,"holders":[{"lid":14,"cls":"TFruityLoopsMainForm","top":true},{"lid":50,"cls":"TQuickControlBar","top":false},{"lid":51,"cls":"TQuickEditToolBar","top":false},{"lid":52,"cls":"TQuickEditToolbarPanel","top":false}],"frontmost":{"lid":52,"cls":"TQuickEditToolbarPanel","top":false},"partFrontmost":true,"pixels":{"selfMoving":0,"changedRect":0,"changedRectNotSelfMoving":0,"changedWhole":825},"counts":{"span":{"lines":29,"closed":true,"after":1},"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0,"windowApi":[["ReleaseCapture",2],["SetCapture",1],["GetPropW",2],["SetWindowPos",2]],"wndproc":[["WM_LBUTTONDOWN in lid=52",1],["msg=0xb004 in lid=17",1],["msg=0xb004 def lid=17",1],["msg=0xb004 out lid=17",1],["WM_LBUTTONDOWN def lid=52",1],["WM_LBUTTONDOWN out lid=52",1],["WM_LBUTTONUP in lid=52",1],["WM_CAPTURECHANGED in lid=52",2],["WM_CAPTURECHANGED out lid=52",2],["msg=0x46 in lid=52",4],["msg=0x46 out lid=52",4],["WM_LBUTTONUP def lid=52",1],["WM_LBUTTONUP out lid=52",1]],"other":[["hit",1]]},"opened":[],"closed":0,"log":{"from":4184,"to":4264,"received":80,"lost":0,"lines":80},"wndproc":["wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x140056","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x140056","wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x140056 ret=0","wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x140056","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x140056","wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x140056 ret=0"],"createWindow":[]}],"stuckIds":[]}],"error":null,"expectFail":[]}
{"display":{"width":3840,"height":2160,"dpr":2,"refreshHzTarget":120,"achievedFps":49.99,"cssWidth":1920,"cssHeight":1080,"rafFrames":2232,"rafSeconds":44.65,"presentFps":2.47},"name":"4k-dpr2","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/lclick-panel-1-probe","name":"topbar/lclick-panel-1-probe","area":"topbar","covers":[],"repeat":1,"displays":["4k-dpr1","4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":19807,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":8761,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":49,"presentFps":2.47,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["tquickedittoolbarpanel (TQuickEditToolbarPanel #1) (DPR 2, lid 54): rect 1722,0 344x82, centre 1894,41; holders 4: lid 14 TFruityLoopsMainForm, lid 52 TQuickControlBar (child), lid 53 TQuickEditToolBar (child), lid 54 TQuickEditToolbarPanel (child); frontmost lid 54 TQuickEditToolbarPanel (child); the part is frontmost true; input: no left-button input line in lift/runtime (not counted); WM_LBUTTONDOWN in 1 out 1 (own lid 54: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); interval 29 lines (UP out in the increment; 2 lines after it); part changed 0 (moves by itself 0, not by itself 0); whole picture changed 2197; lines received 80"],"details":[],"display":"4k-dpr2","results":[{"part":"tquickedittoolbarpanel","found":true,"lid":54,"cls":"TQuickEditToolbarPanel","n":1,"rect":{"x":1722,"y":0,"w":344,"h":82},"centre":{"x":1894,"y":41},"dpr":2,"holders":[{"lid":14,"cls":"TFruityLoopsMainForm","top":true},{"lid":52,"cls":"TQuickControlBar","top":false},{"lid":53,"cls":"TQuickEditToolBar","top":false},{"lid":54,"cls":"TQuickEditToolbarPanel","top":false}],"frontmost":{"lid":54,"cls":"TQuickEditToolbarPanel","top":false},"partFrontmost":true,"pixels":{"selfMoving":0,"changedRect":0,"changedRectNotSelfMoving":0,"changedWhole":2197},"counts":{"span":{"lines":29,"closed":true,"after":2},"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0,"windowApi":[["ReleaseCapture",2],["SetCapture",1],["GetPropW",2],["SetWindowPos",2]],"wndproc":[["WM_LBUTTONDOWN in lid=54",1],["msg=0xb004 in lid=17",1],["msg=0xb004 def lid=17",1],["msg=0xb004 out lid=17",1],["WM_LBUTTONDOWN def lid=54",1],["WM_LBUTTONDOWN out lid=54",1],["WM_LBUTTONUP in lid=54",1],["WM_CAPTURECHANGED in lid=54",2],["WM_CAPTURECHANGED out lid=54",2],["msg=0x46 in lid=54",4],["msg=0x46 out lid=54",4],["WM_LBUTTONUP def lid=54",1],["WM_LBUTTONUP out lid=54",1]],"other":[["hit",1]]},"opened":[],"closed":0,"log":{"from":4189,"to":4269,"received":80,"lost":0,"lines":80},"wndproc":["wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x2900ac","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x2900ac","wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x2900ac ret=0","wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x2900ac","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x2900ac","wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x2900ac ret=0"],"createWindow":[]}],"stuckIds":[]}],"error":null,"expectFail":[]}
```

終了の行は `rows 2, accepted true`。両表示の `ok` は true、`engine-idle`、エラー 0/0/0、stuck 0。終了コードは 0。

## 結果（表示ごと）

| 項目 | 4k-dpr1（DPR 1） | 4k-dpr2（DPR 2） |
|---|---|---|
| パネル #1（lid、矩形、中心） | lid 52、861,0 172x41、中心 947,20（面積あり） | lid 54、1722,0 344x82、中心 1894,41（面積あり） |
| 中心を覆うウィンドウ（上位、次に子ウィンドウ。表の並び） | 上位: lid 14 TFruityLoopsMainForm。子: lid 50 TQuickControlBar、lid 51 TQuickEditToolBar、lid 52 TQuickEditToolbarPanel | 上位: lid 14 TFruityLoopsMainForm。子: lid 52 TQuickControlBar、lid 53 TQuickEditToolBar、lid 54 TQuickEditToolbarPanel |
| 最前面（規則上）がパネル #1 自身か | はい（lid 52、子ウィンドウ） | はい（lid 54、子ウィンドウ） |
| 押下前の自走（部品の矩形、1000 ms 間隔の 2 枚の差） | 0 画素 | 0 画素 |
| 区間（パネル自身の WM_LBUTTONDOWN in 〜 パネル自身の WM_LBUTTONUP out） | 29 行（UP out は増分の中、後に 1 行） | 29 行（UP out は増分の中、後に 2 行） |
| 区間の内訳: ウィンドウ API | ReleaseCapture 2、SetCapture 1、GetPropW 2、SetWindowPos 2（計 7 行） | 同左（計 7 行） |
| 区間の内訳: wndproc | 計 21 行。WM_LBUTTONDOWN（パネル自身の in・def・out 各 1）、WM_LBUTTONUP（同 各 1）、WM_CAPTURECHANGED（in 2・out 2）、msg=0x46（in 4・out 4）、パネル以外の lid 17 の msg=0xb004（in・def・out 各 1） | 同左（パネルは lid 54） |
| 区間の内訳: その他 | hit 1 | hit 1 |
| WM_LBUTTONDOWN（全ウィンドウの in / out、パネル自身の in / out） | 1 / 1、1 / 1 | 1 / 1、1 / 1 |
| WM_LBUTTONUP（全ウィンドウの in / out、パネル自身の in / out） | 1 / 1、1 / 1 | 1 / 1、1 / 1 |
| CreateWindow の行数（増分全体） | 0 | 0 |
| 押下後に新しく出たウィンドウ | なし | なし |
| 押下の 1200 ms 後、部品の矩形で変わった画素（自走を除いた数） | 0 画素（0） | 0 画素（0） |
| 押下の 1200 ms 後、画面全体で変わった画素 | 825 画素 | 2197 画素 |
| 増分の受信行数（欠落） | 80（0） | 80（0） |
| 左ボタンの入力行 | 無い（lift/runtime に無いので数えない） | 同左 |
| 結果（ok、engine、エラー） | true、engine-idle、0/0/0、stuck 0 | true、engine-idle、0/0/0、stuck 0 |
| 提示の頻度（presentFps）・fps（achievedFps） | 2.01、47.3 | 2.47、49.99 |

パネル自身の wndproc 行（増分から、表示の順。DPR 1 と DPR 2 は lid だけが違う）:

- `wndproc: in DispatchMessageW ... WM_LBUTTONDOWN wp=0x1`、`def DefWindowProcW ... WM_LBUTTONDOWN`、`out DispatchMessageW ... WM_LBUTTONDOWN ret=0`
- `wndproc: in DispatchMessageW ... WM_LBUTTONUP wp=0`、`def DefWindowProcW ... WM_LBUTTONUP`、`out DispatchMessageW ... WM_LBUTTONUP ret=0`

## 読み方（判定はしない）

- 部品の wndproc まで届いたか: 届いている。区間内に、パネル自身の WM_LBUTTONDOWN と WM_LBUTTONUP の in 行・def 行・out 行がある（DPR 1: lid 52、DPR 2: lid 54）。out 行の ret は 0。
- 中心を覆うウィンドウ: 表の並び（上位のウィンドウ、次に見えている子ウィンドウ）で、上位は lid 14 TFruityLoopsMainForm、子は 3 つ。規則上の最前面は部品自身（子ウィンドウの最後）。表の並びは `lift/runtime/ss_win.c` の `ss_win_child_lines` の「table order」（同関数の注釈）で、z 順とは確かめていない。
- ウィンドウが出たか: 出ていない（CreateWindow 0、新しいウィンドウ 0）。
- 絵柄が変わったか: 部品の矩形では、押下の後 1200 ms で 0 画素（DPR 1・2 とも。自走の除外も 0）。画面全体では 825 画素（DPR 1）と 2197 画素（DPR 2）が変わった。画面全体の数は部品の外の変化を含み、自走の除外はかけていない。
- 左ボタンの入力は数えていない。`lift/runtime/ss_input.c` の `note_rbutton` が出すのは右ボタンの `input:` 行だけで（1303 行の条件）、左ボタンの入力行は増分に無い。
- 注意: 提示の頻度が低い（presentFps 2.01 と 2.47）。1200 ms 後の画素が描画の途中の状態を写している可能性は消せない。

## 制約の確認

- この版で変えたのは本書だけ。シナリオは `befd643f` から変えていない。既存のシナリオ、`expectFail`、E2E の共通部品と実行器、`app/`・`lift/` は変えていない。
- 生成物（`app/dist`・`lift/out-app/`）と一時ファイル（`.tmp-*`）はコミットしていない。
- 数値は、上の受け入れの出力から取った。前の版の数値は引用していない。
