# 右クリックの連鎖の段ごとの実測（Issue #2992、#2886 の探針・#2862 の前提）

計測: `tools/e2e/scenarios/topbar/rclick-chain-probe.mjs`（4k-dpr1 と 4k-dpr2。既定のプロジェクトが開いた後の共有ページ、実マウスの右クリックだけ）。診断のみで、製品コード（`lift/`・`app/src/`）・既存シナリオ・`expectFail`・判定条件は変えていない。

記録の取得: 受け入れコマンド `node tools/e2e/run.mjs --only topbar/rclick-chain-probe` の成功した 1 回の実行（終了コード 0、rows 2、accepted true。両行とも ok true、engineState engine-idle、errors 0/0/0、stuck 0。4k-dpr1 は 49424 ms、4k-dpr2 は 49573 ms）。出力は末尾にそのまま貼った。

最初の試行は不合格（rows 2、accepted false、終了コード 1）だった。`app/dist`（`app/` の `npm run build` の成果物。`.gitignore` の対象）が無く、`wrangler dev --local` が `assets.directory` を読めずに起動しなかったため、探針に入る前に止まった。`npm --prefix app run build` で `app/dist` を作ってから同じコマンドを再実行し、その成功した実行の出力を貼った。

基準: origin/main（`24fee1ad`）。探針ファイルは main で `9064304b`（#2886）から変わっていない。作業ブランチの差分は `displays` の宣言（`['4k-dpr2']` から `['4k-dpr1', '4k-dpr2']`）と先頭コメントの 1 行だけで、`PARTS`・探針の処理・判定条件は変えていない。

PR #2985 の取り込み: origin/main に PR #2985 の変更は無く、取り込みや重複の作業は無い。PR #2985 の状態そのものは確認できなかった（gh が未認証）。

## 段の定義

| 段 | 探針の記録 |
|---|---|
| 1 | 入力: `input: WM_CONTEXTMENU`（右クリックを受けたウィンドウと子ウィンドウ） |
| 2 | WM_RBUTTONUP の受信（in）と戻り（out） |
| 3 | WM_CONTEXTMENU の受信（in）と戻り（out）。親ウィンドウへの転送を含む |
| 4 | メニュー API: TrackPopupMenu・CreatePopupMenu |
| 5 | ウィンドウの作成: CreateWindow（1200 ms 後の新しい TQuickPopupMenuWindow の数を併記） |
| 6 | 表示・描画・メッセージループ: 記録に無い（確認できない） |

## 部品の矩形と右クリックの位置

| 部品 | DPR | lid | 矩形（x,y w×h） | 中心点（右クリックの位置） |
|---|---|---|---|---|
| tquickedittoolbarpanel（#1） | 1 | 52 | 861,0 172×41 | 947,20.5 |
| tquickedittoolbarpanel（#1） | 2 | 54 | 1722,0 344×82 | 1894,41 |
| tnewmenu | 1 | 79 | 4,4 293×33 | 150.5,20.5 |
| tnewmenu | 2 | 79 | 8,8 586×66 | 301,41 |
| tquickedittoolbarpanel-4 | 1 | 72 | 900,41 35×41 | 917.5,61.5 |
| tquickedittoolbarpanel-4 | 2 | 72 | 1800,82 70×82 | 1835,123 |
| tquickedittoolbarpanel-10 | 1 | 78 | 1,0 300×41 | 151,20.5 |
| tquickedittoolbarpanel-10 | 2 | 78 | 2,0 600×82 | 302,41 |

## 表: tquickedittoolbarpanel-4 と tquickedittoolbarpanel-10

| 部品 | DPR | ok | engineState | input WM_CONTEXTMENU | WM_RBUTTONUP in/out | WM_CONTEXTMENU in/out | TrackPopupMenu | CreatePopupMenu | CreateWindow | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel-4 | 1 | true | engine-idle | 1 | 1 / 1 | 1 / 1 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel-4 | 2 | true | engine-idle | 1 | 1 / 1 | 1 / 1 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel-10 | 1 | true | engine-idle | 8 | 2 / 2 | 15 / 15 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel-10 | 2 | true | engine-idle | 8 | 2 / 2 | 15 / 15 | 0 | 0 | 0 | 0 |

注: ok と engineState は表示（行）の値で、同じ行の 4 部品に共通する。

参考: 同じ実行の他の 2 部品

| 部品 | DPR | input WM_CONTEXTMENU | WM_RBUTTONUP in/out | WM_CONTEXTMENU in/out | TrackPopupMenu | CreatePopupMenu | CreateWindow | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel（#1） | 1 | 1 | 1 / 0 | 1 / 0 | 0 | 0 | 2 | 1 |
| tquickedittoolbarpanel（#1） | 2 | 1 | 1 / 0 | 1 / 0 | 0 | 0 | 2 | 1 |
| tnewmenu | 1 | 8 | 2 / 2 | 15 / 15 | 0 | 0 | 0 | 0 |
| tnewmenu | 2 | 8 | 2 / 2 | 15 / 15 | 0 | 0 | 0 | 0 |

## 結論: どの段で連鎖が止まるか

要約（現在の結論）: #4 は段 3 で止まる（分岐 (c)）。#10 は段 3 で、親へ転送した後に lid 50 で止まる（分岐 (a)。(b) ではない）。#1 だけが段 5 まで進む。分岐の 1 行の結論は「11. 結論（1 行）」、本 HEAD の実行は「14」を正とする。

以下は #2992 の箇条を #3086 の実測に合わせて書き直したもの。旧版の誤りは「訂正（#3086）」として残した。

- tquickedittoolbarpanel-4（#4、DPR 1・2 とも）: 段 1 から 3 まで通る。段 4・5 は 0。止まるのは段 3（lid 72 の WM_CONTEXTMENU）。
  - 確認済み: #4 の WM_CONTEXTMENU には `wndproc: def` の行が無い（分岐 (c)）。`in DefWindowProcW` の次が `out DefWindowProcW ... ret=0x1` で、その間に別の wndproc 行は無い。親への転送（`input: WM_CONTEXTMENU` の 2 件目）も無い。
  - 確認できない: `ret=0x1` を返した分岐（guest 側の分岐は trace に出ない）。
  - 【訂正（#3086）: #2992 の「段 3 の既定処理の中で止まる」は誤り。既定処理には入っていない（def 行が無い）。】
- tquickedittoolbarpanel-10（#10、DPR 1・2 とも）: 右クリックの入力先は子の tnewmenu（lid 79）。連鎖は 79 → 78 → 51 → 50（DPR 2 は 79 → 78 → 53 → 52）。段 4・5 は 0。
  - 確認済み: #10 自身（lid 78）の WM_CONTEXTMENU には def 行が 2 件あり、どちらも直後が親への転送。親は trace の handle と window table の lid が一致する（分岐 (a)。(b) は成立しない）。
  - 確認済み: 連鎖の末端は lid 50（DPR 2 は 52）。その WM_CONTEXTMENU は 4 回とも `in` と `out` が隣接し、def 行が無く、`out` の `ret` は 0。親の lid 14 へは転送されない。止まるのは段 3。
  - 【訂正（#3086）: #2992 の「段 3 の既定処理の中で止まる」は誤り。止まるのは lid 50 の戻り（ret 0）で、既定処理の中ではない。】
- tnewmenu（参考、DPR 1・2 とも）: 右クリックの増分は #10 と件数が同じ。自身（lid 79）の WM_CONTEXTMENU は def 1 件で、78 へ転送する。連鎖の末端も同じ lid 50（DPR 2 は 52）で、段 3 で止まる。段 4・5 は 0。
- tquickedittoolbarpanel（#1、参考、DPR 1・2 とも）: 段 5 まで進む。CreateWindow は 2 件、1200 ms 後に新しい TQuickPopupMenuWindow が 1 件。段 4（TrackPopupMenu・CreatePopupMenu）は 0。WM_CONTEXTMENU の out と def 行、転送は増分に無い。段 5 の後で止まる（段 6 は確認できない）。

## 確認できない段

- 段 6（表示・描画・メッセージループ）: この探針はウィンドウの作成と、メニュー API の呼び出しまでを記録する。新しい TQuickPopupMenuWindow が表示されたか、描かれたかは記録に無い（確認できない）。
- tquickedittoolbarpanel（#1）の WM_RBUTTONUP と WM_CONTEXTMENU の戻り（out）: 本 HEAD の増分（DPR 1 は 505 行、DPR 2 は 507 行）にも戻りの行が無い。ネストした呼び出しが戻らなかったのか、記録の取り方の限界なのかは区別できない（確認できない）。
- ret=0x1（#4）と ret=0（#10 の lid 50）の値を返した分岐（guest 側の分岐は trace に出ない）。
- wndproc 行の上限: #3086 で上限（60 行・180 文字）を外し、増分の wndproc 行を全件 results に残す。本 HEAD の全件は 14.4 にある。

## 受け入れコマンドの出力（改変なし）

```text
23:04:26 seeded 608 objects, 511274765 bytes, into the local bucket
23:04:28 delivery a: wrangler dev --local on http://127.0.0.1:36159, the page on http://127.0.0.1:36517 (Access in front)
23:04:28 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
23:04:29 4k-dpr1 (DPR 1): the page started
23:05:15 4k-dpr1 (DPR 1): project open (state engine-idle)
23:06:04 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 49424 ms
{"display":{"width":3840,"height":2160,"dpr":1,"refreshHzTarget":120,"achievedFps":28.03,"cssWidth":3840,"cssHeight":2160,"rafFrames":2639,"rafSeconds":94.16,"presentFps":1.96},"name":"4k-dpr1","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/rclick-chain-probe","name":"topbar/rclick-chain-probe","area":"topbar","covers":[],"repeat":1,"displays":["4k-dpr1","4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":49424,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":15526,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":97,"presentFps":1.96,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["tquickedittoolbarpanel (TQuickEditToolbarPanel #1): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 out 0; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 574","tnewmenu (TNewMenu #1): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 96","tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 out 1; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 74","tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 99"],"details":[],"display":"4k-dpr1","results":[{"part":"tquickedittoolbarpanel","found":true,"lid":52,"cls":"TQuickEditToolbarPanel","n":1,"rect":{"x":861,"y":0,"w":172,"h":41},"centre":{"x":947,"y":20.5},"dpr":1,"counts":{"input":1,"rbuttonupIn":1,"rbuttonupOut":0,"contextmenuIn":1,"contextmenuOut":0,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":2},"popups":1,"others":[],"leftOpen":0,"log":{"from":4253,"to":4827,"received":574,"limited":false,"lines":510},"contextMenu":["input: WM_CONTEXTMENU 0x7f9900d0 947,21 child=0x7f9900d0"],"wndproc":["wndproc: in input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3","wndproc: out input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1","wndproc: in input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001","wndproc: out input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056","wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056 ret=0","wndproc: in input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3","wndproc: out input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1","wndproc: in input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a854300","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a854300","wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a854300 ret=0","wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a853ef0 ret=0","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0 ret=0","wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0","wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: in input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001","wndproc: out input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056","wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056 ret=0","wndproc: in input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3","wndproc: out input 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f9900d0 lp=0x1503b3","wndproc: in CallWindowProcW 0x7f990044 lid=17 cls=\"TStepSeqForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac23640","wndproc: def DefWindowProcW 0x7f990044 lid=17 cls=\"TStepSeqForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac23640","wndproc: out CallWindowProcW 0x7f990044 lid=17 cls=\"TStepSeqForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac23640 ret=0","wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a853c50","wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a853c50 ret=0x1","wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a853ca0","wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a853ca0 ret=0","wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a853c50","wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a853c50 ret=0","wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0","wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0","wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0 ret=0x1","wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0 ret=0x1","wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a853820","wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a853820 ret=0"]},{"part":"tnewmenu","found":true,"lid":79,"cls":"TNewMenu","n":1,"rect":{"x":4,"y":4,"w":293,"h":33},"centre":{"x":150.5,"y":20.5},"dpr":1,"counts":{"input":8,"rbuttonupIn":2,"rbuttonupOut":2,"contextmenuIn":15,"contextmenuOut":15,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":0},"popups":0,"others":[],"leftOpen":0,"log":{"from":5645,"to":5741,"received":96,"limited":false,"lines":80},"contextMenu":["input: WM_CONTEXTMENU 0x7f99013c 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f990138 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c"],"wndproc":["wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSELEAVE wp=0 lp=0","wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSELEAVE wp=0 lp=0","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSELEAVE wp=0 lp=0","wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093","wndproc: in DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097"]},{"part":"tquickedittoolbarpanel-4","found":true,"lid":72,"cls":"TQuickEditToolbarPanel","n":4,"rect":{"x":900,"y":41,"w":35,"h":41},"centre":{"x":917.5,"y":61.5},"dpr":1,"counts":{"input":1,"rbuttonupIn":1,"rbuttonupOut":1,"contextmenuIn":1,"contextmenuOut":1,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":0},"popups":0,"others":[],"leftOpen":0,"log":{"from":5747,"to":5821,"received":74,"limited":false,"lines":53},"contextMenu":["input: WM_CONTEXTMENU 0x7f990120 918,62 child=0x7f990120"],"wndproc":["wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012 ret=0","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a854300","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a854300","wndproc: out CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a854300 ret=0","wndproc: in CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: def DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: out CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a853ef0 ret=0","wndproc: in CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0 ret=0","wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0","wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012 ret=0","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012","wndproc: in DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396","wndproc: out DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396 ret=0x1","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012 ret=0"]},{"part":"tquickedittoolbarpanel-10","found":true,"lid":78,"cls":"TQuickEditToolbarPanel","n":10,"rect":{"x":1,"y":0,"w":300,"h":41},"centre":{"x":151,"y":20.5},"dpr":1,"counts":{"input":8,"rbuttonupIn":2,"rbuttonupOut":2,"contextmenuIn":15,"contextmenuOut":15,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":0},"popups":0,"others":[],"leftOpen":0,"log":{"from":5827,"to":5926,"received":99,"limited":false,"lines":80},"contextMenu":["input: WM_CONTEXTMENU 0x7f99013c 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f990138 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c"],"wndproc":["wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0","wndproc: in CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0","wndproc: out CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093","wndproc: in DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097","wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097"]}],"stuckIds":[]}],"error":null,"expectFail":[]}
23:06:05 4k-dpr2 (DPR 2): the page started
23:06:51 4k-dpr2 (DPR 2): project open (state engine-idle)
23:07:41 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 49573 ms
{"display":{"width":3840,"height":2160,"dpr":2,"refreshHzTarget":120,"achievedFps":32.33,"cssWidth":1920,"cssHeight":1080,"rafFrames":3073,"rafSeconds":95.06,"presentFps":2},"name":"4k-dpr2","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/rclick-chain-probe","name":"topbar/rclick-chain-probe","area":"topbar","covers":[],"repeat":1,"displays":["4k-dpr1","4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":49573,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":17526,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":99,"presentFps":2,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["tquickedittoolbarpanel (TQuickEditToolbarPanel #1): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 out 0; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 570","tnewmenu (TNewMenu #1): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 96","tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 out 1; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 74","tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 99"],"details":[],"display":"4k-dpr2","results":[{"part":"tquickedittoolbarpanel","found":true,"lid":54,"cls":"TQuickEditToolbarPanel","n":1,"rect":{"x":1722,"y":0,"w":344,"h":82},"centre":{"x":1894,"y":41},"dpr":2,"counts":{"input":1,"rbuttonupIn":1,"rbuttonupOut":0,"contextmenuIn":1,"contextmenuOut":0,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":2},"popups":1,"others":[],"leftOpen":0,"log":{"from":4260,"to":4830,"received":570,"limited":false,"lines":506},"contextMenu":["input: WM_CONTEXTMENU 0x7f9900d8 1894,41 child=0x7f9900d8"],"wndproc":["wndproc: in input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766","wndproc: out input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1","wndproc: in input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001","wndproc: out input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac","wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac ret=0","wndproc: in input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766","wndproc: out input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1","wndproc: in input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a854300","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a854300","wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a854300 ret=0","wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a853ef0 ret=0","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0 ret=0","wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0","wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: in input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001","wndproc: out input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac","wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac ret=0","wndproc: in input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766","wndproc: out input 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac","wndproc: in DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f9900d8 lp=0x290766","wndproc: in CallWindowProcW 0x7f990044 lid=17 cls=\"TStepSeqForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac23640","wndproc: def DefWindowProcW 0x7f990044 lid=17 cls=\"TStepSeqForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac23640","wndproc: out CallWindowProcW 0x7f990044 lid=17 cls=\"TStepSeqForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac23640 ret=0","wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a853c50","wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a853c50 ret=0x1","wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a853ca0","wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a853ca0 ret=0","wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a853c50","wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls=\"TTimerWindow\" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a853c50 ret=0","wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0","wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0","wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0 ret=0x1","wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8537d0 ret=0x1","wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a853820","wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls=\"TQuickPopupMenuWindow\" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a853820 ret=0"]},{"part":"tnewmenu","found":true,"lid":79,"cls":"TNewMenu","n":1,"rect":{"x":8,"y":8,"w":586,"h":66},"centre":{"x":301,"y":41},"dpr":2,"counts":{"input":8,"rbuttonupIn":2,"rbuttonupOut":2,"contextmenuIn":15,"contextmenuOut":15,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":0},"popups":0,"others":[],"leftOpen":0,"log":{"from":5676,"to":5772,"received":96,"limited":false,"lines":80},"contextMenu":["input: WM_CONTEXTMENU 0x7f99013c 301,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 301,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d4 301,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 301,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f990138 301,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 301,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d4 301,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 301,41 child=0x7f99013c"],"wndproc":["wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012d","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012d ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSELEAVE wp=0 lp=0","wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSELEAVE wp=0 lp=0","wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSELEAVE wp=0 lp=0","wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210125","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210125","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210125","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210125 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210125 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012d","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012d ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210125","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210125","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210125","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210125 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210125 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012d","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012d ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210125","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210125","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210125","wndproc: in DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: out CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d","wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d"]},{"part":"tquickedittoolbarpanel-4","found":true,"lid":72,"cls":"TQuickEditToolbarPanel","n":4,"rect":{"x":1800,"y":82,"w":70,"h":82},"centre":{"x":1835,"y":123},"dpr":2,"counts":{"input":1,"rbuttonupIn":1,"rbuttonupOut":1,"contextmenuIn":1,"contextmenuOut":1,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":0},"popups":0,"others":[],"leftOpen":0,"log":{"from":5778,"to":5852,"received":74,"limited":false,"lines":53},"contextMenu":["input: WM_CONTEXTMENU 0x7f990120 1835,123 child=0x7f990120"],"wndproc":["wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023 ret=0","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a854300","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a854300","wndproc: out CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a854300 ret=0","wndproc: in CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: def DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a853ef0","wndproc: out CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a853ef0 ret=0","wndproc: in CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0","wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a853ae0 ret=0","wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: in DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out DefWindowProcW 0x7f990038 lid=14 cls=\"TFruityLoopsMainForm\" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0","wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out DefWindowProcW 0x7f990114 lid=69 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023 ret=0","wndproc: in input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b","wndproc: out input 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023","wndproc: in DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b","wndproc: out DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b ret=0x1","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023 ret=0"]},{"part":"tquickedittoolbarpanel-10","found":true,"lid":78,"cls":"TQuickEditToolbarPanel","n":10,"rect":{"x":2,"y":0,"w":600,"h":82},"centre":{"x":302,"y":41},"dpr":2,"counts":{"input":8,"rbuttonupIn":2,"rbuttonupOut":2,"contextmenuIn":15,"contextmenuOut":15,"trackPopupMenu":0,"createPopupMenu":0,"createWindow":0},"popups":0,"others":[],"leftOpen":0,"log":{"from":5858,"to":5957,"received":99,"limited":false,"lines":80},"contextMenu":["input: WM_CONTEXTMENU 0x7f99013c 302,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f990138 302,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c","input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c"],"wndproc":["wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0","wndproc: in CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0","wndproc: def DefWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0","wndproc: out CallWindowProcW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: out DispatchMessageW 0x7f990120 lid=72 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8544fc ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126","wndproc: out CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0","wndproc: out DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0","wndproc: in input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e","wndproc: out input 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1","wndproc: in DispatchMessageW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126","wndproc: in DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: out CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: in CallWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: def DefWindowProcW 0x7f99013c lid=79 cls=\"TNewMenu\" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls=\"TQuickControlBar\" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0","wndproc: in CallWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: def DefWindowProcW 0x7f990138 lid=78 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e","wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls=\"TQuickEditToolBar\" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e"]}],"stuckIds":[]}],"error":null,"expectFail":[]}
23:07:41 rows 2, accepted true
exit=0
```

## 追記（Issue #3086）: #4 と #10 の WM_CONTEXTMENU は既定処理に入るか、親が無いとみなされるか

この節は Issue #3086 の追記である。上の「## 結論: どの段で連鎖が止まるか」（#2992 の記録）の #4 と #10 の箇条は、この節の実測で訂正した（各箇条に訂正を付けた）。止まる分岐の結論は「11. 結論（1 行）」を正とする。行番号は HEAD の `lift/runtime/` で確かめ、「8. コード」に書いた（`lift/` は origin/main と同一）。

### 1. 実行（事実）

- 探針: `tools/e2e/scenarios/topbar/rclick-chain-probe.mjs` は、この作業ブランチで `origin/main` から集計と記録（`results` の `chain` と wndproc 行の全件）だけを変えた（`git diff origin/main` で確認できる）。`PARTS`、判定（`ok`）、既存シナリオ、`expectFail`、`lift/`、`app/src/` は変えていない。
- 受け入れ: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe` を 1 回、フォアグラウンドで実行した。終了コード 0、rows 2、accepted true。両行とも ok true、engineState engine-idle、errors 0/0/0、stuck 0。4k-dpr1 は 44468 ms、4k-dpr2 は 43673 ms。この下の数値と行は、この実行の標準出力（JSON 2 行）と標準エラー出力から機械的に転記した。
- 前提の bundle: この VM に `lift/out-app/bundle/raw/ss-Oz` が無かった。accept の `no bundle`（run.mjs:832）と同じ原因。`lift/target/release/ss-build engine` と `ss-build bundle` を、PATH に `$RUNNER_TEMP/wasm-tc/bin` を入れて実行し（どちらも終了コード 0）、`npm --prefix app run build` で `app/dist` を作った（終了コード 0）。`lift/crates/` は変えず、`cargo build --release` は ss-build の外では実行していない（`ss-build engine` の段の中で ss-interp と ss-rt-rust が cargo によりコンパイルされたのは、ss-build の処理による）。bundle と `app/dist` は `.gitignore` の対象で、コミットには入らない。

### 2. 受け入れの出力（改変なし）

標準エラー出力:

```text
00:51:13 seeded 611 objects, 515588004 bytes, into the local bucket
00:51:14 delivery a: wrangler dev --local on http://127.0.0.1:37723, the page on http://127.0.0.1:43715 (Access in front)
00:51:14 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
00:51:15 4k-dpr1 (DPR 1): the page started
00:51:56 4k-dpr1 (DPR 1): project open (state engine-idle)
00:52:40 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 44468 ms
00:52:41 4k-dpr2 (DPR 2): the page started
00:53:21 4k-dpr2 (DPR 2): project open (state engine-idle)
00:54:05 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 43673 ms
00:54:05 rows 2, accepted true
```

標準出力の JSON 行（1 行約 110 KB）の `notes` は、§1 の手順で、この節の実行の標準出力から転記した。この実行の基準は `24fee1ad`（#3118 より前）で、探針の `PARTS` は 4 部品だったため、`notes` は 4 件である（TWPControl の 3 件は含まれない。欠けたのではなく、版が違う）。上の JSON 行はログの 2000 文字で切れているため、この転記が notes の確認の根拠になる。4k-dpr1 は 1 行目、4k-dpr2 は 2 行目。7 部品の現在の版の全件は §16.2 にある。

4k-dpr1（DPR 1）の `notes`:

```text
tquickedittoolbarpanel (TQuickEditToolbarPanel #1): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 def 0 out 0; own lid 52: def 0 (an input line right after: 0), out 0, parent by trace 0x7f9900cc (lid 51), by table lid 51; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 574
tnewmenu (TNewMenu #1): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 79: def 1 (an input line right after: 1), out 2, parent by trace 0x7f990138 (lid 78), by table lid 78; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 97
tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 def 0 out 1; own lid 72: def 0 (an input line right after: 0), out 1, parent by trace 0x7f990114 (lid 69), by table lid 69; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 74
tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 78: def 2 (an input line right after: 2), out 3, parent by trace 0x7f9900cc (lid 51), by table lid 51; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 99
```

4k-dpr2（DPR 2）の `notes`:

```text
tquickedittoolbarpanel (TQuickEditToolbarPanel #1): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 def 0 out 0; own lid 54: def 0 (an input line right after: 0), out 0, parent by trace 0x7f9900d4 (lid 53), by table lid 53; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 571
tnewmenu (TNewMenu #1): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 79: def 1 (an input line right after: 1), out 2, parent by trace 0x7f990138 (lid 78), by table lid 78; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 97
tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 def 0 out 1; own lid 72: def 0 (an input line right after: 0), out 1, parent by trace 0x7f990114 (lid 69), by table lid 69; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 73
tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 78: def 2 (an input line right after: 2), out 3, parent by trace 0x7f9900d4 (lid 53), by table lid 53; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 99
```

JSON 行の他のフィールド（`servedChecks` など配信の確認、`scenarios` のその他の項目）は省いた。部品ごとの `results` は、この節の版（4 部品）について §3 から §6 に残した。現在の版（7 部品）の全件は §16 にある。

### 3. 部品ごとの件数（事実）

増分は、右クリックの前後の trace 行。WM_RBUTTONUP と WM_CONTEXTMENU の in / def / out は、増分の全 window の件数。

| 部品 | DPR | 受信した行（増分） | input | WM_RBUTTONUP in/out | WM_CONTEXTMENU in/def/out | TrackPopupMenu | CreatePopupMenu | CreateWindow | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel（#1） | 1 | 574 | 1 | 1 / 0 | 1 / 0 / 0 | 0 | 0 | 2 | 1 |
| tnewmenu | 1 | 97 | 8 | 2 / 2 | 15 / 7 / 15 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel-4（#4） | 1 | 74 | 1 | 1 / 1 | 1 / 0 / 1 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel-10（#10） | 1 | 99 | 8 | 2 / 2 | 15 / 7 / 15 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel（#1） | 2 | 571 | 1 | 1 / 0 | 1 / 0 / 0 | 0 | 0 | 2 | 1 |
| tnewmenu | 2 | 97 | 8 | 2 / 2 | 15 / 7 / 15 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel-4（#4） | 2 | 73 | 1 | 1 / 1 | 1 / 0 / 1 | 0 | 0 | 0 | 0 |
| tquickedittoolbarpanel-10（#10） | 2 | 99 | 8 | 2 / 2 | 15 / 7 / 15 | 0 | 0 | 0 | 0 |

### 4. (a)・(b)・(c) の確認（部品自身の lid の行だけ）

| 部品 | DPR | 自身の lid | (a) `wndproc: def` の件数 | (b) def の直後の転送（`input: WM_CONTEXTMENU` の 2 件目以降） | 親（trace の handle → lid ／ window table の lid） | (c) out の ret と、直前の wndproc 行 |
|---|---|---|---|---|---|---|
| tquickedittoolbarpanel-4（#4） | 1 | 72 | 0 | 該当なし（def が無い） | 0x7f990114 → lid 69 ／ 69（一致） | out ret=0x1。直前の行と out の行は下に全文 |
| tquickedittoolbarpanel-4（#4） | 2 | 72 | 0 | 該当なし（def が無い） | 0x7f990114 → lid 69 ／ 69（一致） | out ret=0x1。直前の行と out の行は下に全文 |
| tquickedittoolbarpanel-10（#10） | 1 | 78 | 2 | 2 件とも有り（転送先 lid 51） | 0x7f9900cc → lid 51 ／ 51（一致） | 該当なし（def がある）。out 3 件、ret は全て 0 |
| tquickedittoolbarpanel-10（#10） | 2 | 78 | 2 | 2 件とも有り（転送先 lid 53） | 0x7f9900d4 → lid 53 ／ 53（一致） | 該当なし（def がある）。out 3 件、ret は全て 0 |

#4 の (c) の行（直前の wndproc 行、続いて out の行。DPR 1）:

```text
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396 ret=0x1
```

#4 の (c) の行（DPR 2）:

```text
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b ret=0x1
```

### 5. 連鎖（window ごと。増分は部品の右クリック 1 回分）

tquickedittoolbarpanel-4（#4）、DPR 1:

| lid（クラス） | in | def | out（ret） | 親（trace の handle → lid） |
|---|---|---|---|---|
| 72 TQuickEditToolbarPanel | 1 | 0 | 1（0x1） | 0x7f990114 → lid 69 |

tquickedittoolbarpanel-4（#4）、DPR 2:

| lid（クラス） | in | def | out（ret） | 親（trace の handle → lid） |
|---|---|---|---|---|
| 72 TQuickEditToolbarPanel | 1 | 0 | 1（0x1） | 0x7f990114 → lid 69 |

tquickedittoolbarpanel-10（#10）、DPR 1（右クリックの入力先は子の tnewmenu・lid 79）:

| lid（クラス） | in | def | out（ret） | 親（trace の handle → lid） |
|---|---|---|---|---|
| 79 TNewMenu | 2 | 1 | 2（0, 0） | 0x7f990138 → lid 78 |
| 51 TQuickEditToolBar | 6 | 4 | 6（0, 0, 0, 0, 0, 0） | 0x7f9900c8 → lid 50 |
| 50 TQuickControlBar | 4 | 0 | 4（0, 0, 0, 0） | 0x7f990038 → lid 14 |
| 78 TQuickEditToolbarPanel | 3 | 2 | 3（0, 0, 0） | 0x7f9900cc → lid 51 |

tquickedittoolbarpanel-10（#10）、DPR 2:

| lid（クラス） | in | def | out（ret） | 親（trace の handle → lid） |
|---|---|---|---|---|
| 79 TNewMenu | 2 | 1 | 2（0, 0） | 0x7f990138 → lid 78 |
| 53 TQuickEditToolBar | 6 | 4 | 6（0, 0, 0, 0, 0, 0） | 0x7f9900d0 → lid 52 |
| 52 TQuickControlBar | 4 | 0 | 4（0, 0, 0, 0） | 0x7f990038 → lid 14 |
| 78 TQuickEditToolbarPanel | 3 | 2 | 3（0, 0, 0） | 0x7f9900d4 → lid 53 |

tquickedittoolbarpanel（#1、比較）、DPR 1:

| lid（クラス） | in | def | out（ret） | 親（trace の handle → lid） |
|---|---|---|---|---|
| 52 TQuickEditToolbarPanel | 1 | 0 | 0 | 0x7f9900cc → lid 51 |

tquickedittoolbarpanel（#1、比較）、DPR 2:

| lid（クラス） | in | def | out（ret） | 親（trace の handle → lid） |
|---|---|---|---|---|
| 54 TQuickEditToolbarPanel | 1 | 0 | 0 | 0x7f9900d4 → lid 53 |

### 6. 全件の行（改変なし。wndproc 行は切り詰めず、順序どおり）

この節の行は、節 2 と節 10 の各実行の JSON の `wndproc` から転記した。03:46 の実行との照合の結果は節 10 の末尾に書いた。

#### 6.1 tquickedittoolbarpanel-4（#4）

tquickedittoolbarpanel-4（#4）、DPR 1、自身の lid 72。増分の wndproc 行は 52 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f990120 918,62 child=0x7f990120
```

wndproc 行（この増分、改変なし。順序どおり）:

```text
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a860300
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a860300
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a860300 ret=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85fef0 ret=0
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0 ret=0
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396 ret=0x1
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012 ret=0
```

tquickedittoolbarpanel-4（#4）、DPR 2、自身の lid 72。増分の wndproc 行は 52 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f990120 1835,123 child=0x7f990120
```

wndproc 行（この増分、改変なし。順序どおり）:

```text
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a860300
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a860300
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a860300 ret=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a85fef0 ret=0
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b ret=0x1
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023 ret=0
```

#### 6.2 tquickedittoolbarpanel-10（#10）

tquickedittoolbarpanel-10（#10）、DPR 1、自身の lid 78。増分の wndproc 行は 72 件（全件、切り詰めなし）。input 行は 8 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f99013c 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f990138 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
```

wndproc 行（この増分、改変なし。順序どおり）:

```text
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8604fc
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8604fc
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8604fc ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: in DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093 ret=0
```

tquickedittoolbarpanel-10（#10）、DPR 2、自身の lid 78。増分の wndproc 行は 72 件（全件、切り詰めなし）。input 行は 8 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f99013c 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f990138 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
```

wndproc 行（この増分、改変なし。順序どおり）:

```text
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8604fc
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8604fc
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8604fc ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: in DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126 ret=0
```

#### 6.3 tquickedittoolbarpanel（#1、比較）

tquickedittoolbarpanel（#1）、DPR 1、自身の lid 52。増分の wndproc 行は 507 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f9900d0 947,21 child=0x7f9900d0
```

wndproc 行（この増分、改変なし。順序どおり）:

```text
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056
wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056 ret=0
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a860300
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a860300
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a860300 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85fef0 ret=0
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0 ret=0
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056
wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056 ret=0
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f9900d0 lp=0x1503b3
wndproc: in CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: def DefWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: out CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640 ret=0
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a85fc50
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a85fc50 ret=0x1
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a85fca0
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a85fca0 ret=0
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a85fc50
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a85fc50 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0 ret=0x1
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0 ret=0x1
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a85f820
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a85f820 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0 ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba0a70 lp=0x1
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba0a70 lp=0x1 ret=0
wndproc: in SendMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: out SendMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00 ret=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: def DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85f470
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85f470 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85fbd0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85fbd0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3 ret=0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062 ret=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340 ret=0
wndproc: in DispatchMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0
wndproc: in BeginPaint 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa9261c lp=0
wndproc: out BeginPaint 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa9261c lp=0 ret=0x1
wndproc: out DispatchMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab90f10 lp=0
wndproc: out DispatchMessageW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab90f10 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
```

tquickedittoolbarpanel（#1）、DPR 2、自身の lid 54。増分の wndproc 行は 505 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f9900d8 1894,41 child=0x7f9900d8
```

wndproc 行（この増分、改変なし。順序どおり）:

```text
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac
wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac ret=0
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a860300
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a860300
wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a860300 ret=0
wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a85fef0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a85fef0 ret=0
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85fae0 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac
wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac ret=0
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac
wndproc: in DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f9900d8 lp=0x290766
wndproc: in CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: def DefWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: out CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640 ret=0
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a85fc50
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a85fc50 ret=0x1
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a85fca0
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a85fca0 ret=0
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a85fc50
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a85fc50 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0 ret=0x1
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a85f7d0 ret=0x1
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a85f820
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a85f820 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0 ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a85f7d0 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba1a9c lp=0x1
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba1a9c lp=0x1 ret=0
wndproc: in SendMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: out SendMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a85fc00 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fc00 ret=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: def DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f480 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85f470
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85f470 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f480 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85fbe0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85fbd0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a85fbd0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766 ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766 ret=0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd ret=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85fbe0 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a85f340 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a85f340 ret=0
wndproc: in DispatchMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0
wndproc: in BeginPaint 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa926d0 lp=0
wndproc: out BeginPaint 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa926d0 lp=0 ret=0x1
wndproc: out DispatchMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0x1
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0x1 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab91240 lp=0
wndproc: out DispatchMessageW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab91240 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b80d960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
```

### 7. 読み（事実と推測）

確認済み（trace と code。DPR 1 と DPR 2 で同じ形。lid は DPR 1 の値を先に、DPR 2 の値を括弧で示す）:

1. #4（lid 72）: 右クリックの WM_RBUTTONUP の既定処理（`wndproc: def DefWindowProcW ... WM_RBUTTONUP`。ss_input.c:1398 の経路）が、WM_CONTEXTMENU を #4 自身へ送る（`input: WM_CONTEXTMENU` の 1 件目。target は #4）。その wndproc は `in DefWindowProcW` で入り、`wndproc: def` の行を出さずに `out DefWindowProcW ... ret=0x1` で戻る。増分に親（lid 69）への転送（`input:` の 2 件目）は無い。
    - 確認済み: #4 の WM_CONTEXTMENU（`in DefWindowProcW`）に、`wndproc: def` の行は無い。
    - コードの読み（8 節）: def 行は `ss_input_defproc` が `ss_win_input_view` を通ったときだけ出る（ss_input.c:1299-1300）。#4 のハンドルは同じ増分の RBUTTONUP で def 行が出ているので、生存している（ss_win.c:8410）。よって、この WM_CONTEXTMENU で engine の既定処理（ss_win.c:2244-2248 の経路）は呼ばれなかった。
   - (a) の def 行は 0 件。(b) は対象外。(c) に当たる。
2. #10（lid 78）: 右クリックの入力先は子の TNewMenu（lid 79）。WM_CONTEXTMENU の input は 8 件で、1 件目が右クリック、残り 7 件が既定処理からの転送。転送の経路は 79 → 78 → 51 → 50（DPR 2 は 79 → 78 → 53 → 52）。
   - 既定処理（def 行）の件数は、lid 79 が 1 件（転送先 78）、lid 78 が 2 件（それぞれ転送先 51、DPR 2 は 53）、lid 51 が 4 件（それぞれ転送先 50、DPR 2 は 52）。合計 7 件で、input の残り 7 件と一致する。
   - 部品自身（lid 78）の def は 2 件とも、直後の input が親への転送。親の handle は 0 ではなく、window table の parent lid と一致する（4 節）。よって (a) が出て、(b)（親が無いとみなされた）は成立しない。
   - 転送の末端は lid 50（DPR 2 は 52。TQuickControlBar）。その 4 回の WM_CONTEXTMENU はすべて `in DefWindowProcW`（転送を受けた）で入り、間に def 行も他の wndproc 行も無く、`out ... ret=0` で戻る。親の lid 14（TFruityLoopsMainForm）へは転送されない。
3. #1（比較）: 右クリックの WM_RBUTTONUP は in 1 件で、out は増分に無い。WM_CONTEXTMENU は in 1 件で、その out も def 行も転送も増分に無い。TrackPopupMenu は 0 件。CreateWindow は 2 件、新しい TQuickPopupMenuWindow は 1 件。Issue の前提「#1 は転送と TQuickPopupMenuWindow 作成が起きる部品」のうち、この実行で確認できたのは作成だけで、転送は確認できなかった。
4. 節 10 の accept の実行でも、件数と分岐は上の 1〜3 と一致した。

Issue の前提の修正: 「段 3 の WM_CONTEXTMENU の既定処理の中で止まる」は、#4 では def 行が無いので既定処理に入った記録が無い（入ったかどうかは確認できない）。#10 では def 行が出て既定処理に入るが、止まるのは親 lid 50（DPR 2 は 52）の WM_CONTEXTMENU の戻り（ret=0）であり、既定処理の中ではない。

推測（trace と code からは確かめていない。事実とは分けて扱う）:

- #4 では、窓口（lid 72）の WM_CONTEXTMENU が engine の既定処理（DefWindowProcW）を呼ばずに ret=0x1 で戻った（1 の確認済み）。窓口の中の分岐は trace に出ないので、何をして 0x1 を返したかは確認できない。
- lid 50（DPR 2 は 52）も同様に、既定処理を呼ばずに ret=0 で戻ったと読める（その WM_CONTEXTMENU は in と out の間に他の呼び出しの行が無い）。
- ret=0x1 と ret=0 は、呼ばれた窓口の戻り値である（8 節の ss_win.c:501・503）。既定処理が走っていれば WM_CONTEXTMENU の結果は 0 になる（ss_input.c:1407。ss_win.c:2248 で R[0] に入る）。#4 の ret=0x1 は def 行が無いので、既定処理の結果ではない。ret=0 の分岐の意味は推測しない。
- #1 の WM_CONTEXTMENU の out が無いことと、TQuickPopupMenuWindow の作成が、その in の後に続くこと（6.3 の行の順序）から、作成は #1 の WM_CONTEXTMENU の処理の中で起きたと考えられる。ただし入れ子の関係は行の順序からの推測で、戻らなかった理由は分からない。

### 7.1 `in`・`out` のラベル（`in DefWindowProcW` と、def 行の無い `out DefWindowProcW` の読み方）

- ラベルは `call_wndproc_body` の `api`（ss_win.c:496・503）。window procedure を呼ぶ送信を起こした API の名前であり、その window が既定処理（def 行）を実行したかどうかは示さない。
- #4 の `in DefWindowProcW ... WM_CONTEXTMENU`（lid 72）は、直前の RBUTTONUP の既定処理（ss_input.c:1398）による送信。def 行は無い（確認済み）。def 行は 8 節の ss_input.c:1300 でしか出ないので、この WM_CONTEXTMENU で #4 の既定処理は走らなかった（7 節の 1、8 節）。対応する `out DefWindowProcW ... ret=0x1` は、この送信の戻り（確認済み）。
- #10 の `in DefWindowProcW` のうち、lid 78・51・50（DPR 2 は 53・52 も）は、直前の既定処理（ss_input.c:1406）による転送の入口。lid 79 の 1 回目は RBUTTONUP の既定処理（ss_input.c:1398）による送信の入口で、転送ではない。このラベルは転送先の入口に付くもので、転送先が既定処理をしたことは示さない。転送先が def を出したかどうかは、その window の `wndproc: def` 行の有無で見る。lid 50（DPR 2 は 52）は def 行が無い。
- 同じ window の `in` と `out` は入れ子になり、def 行はその hwnd の in と out の間に出る。lid 79 の 1 回目の `in DefWindowProcW`（RBUTTONUP の既定処理による送信）には def 行が無く、def 行は 2 回目の `in CallWindowProcW` の中に出る（この文書の 6.2 の DPR 1 の dump で、430 行が in、431 行が def）。
- `out ... ret=0` は、その呼び出しの戻り値（guest の R[0]）。def 行の有無とは独立。

### 8. コード（HEAD。`lift/` は origin/main と同一。`git diff origin/main HEAD -- lift/` は空。行番号は 4b4fc61b で確かめ直した）

- `lift/runtime/ss_input.c:1299-1300`: `ss_input_defproc` は `ss_win_input_view` が偽なら 0 を返し、真のときだけ `wndproc: def` を出す。`ss_win_trace_wndproc("def", ...)` の呼び出しは ss_input.c:1300 の 1 箇所だけ（grep で確認）。
- `lift/runtime/ss_win.c:8410`: `ss_win_input_view` は、ハンドルが生存していなければ（`live_index` が負なら）0 を返す。
- `lift/runtime/ss_input.c:1289-1292`: `contextmenu_send` は `input: WM_CONTEXTMENU` を出してから（1291 行）送る（1292 行）。送信は受け取った `api` をそのまま使う。
- `lift/runtime/ss_input.c:1398`: WM_RBUTTONUP・WM_NCRBUTTONUP の既定処理は、hwnd 自身へ WM_CONTEXTMENU を送る（`contextmenu_send(api, hwnd, hwnd, ...)`）。
- `lift/runtime/ss_input.c:1402-1408`: WM_CONTEXTMENU の既定処理は、`v.parent` があるときだけ親へ送り（1406 行）、結果 0 で戻る（1407–1408 行）。
- `lift/runtime/ss_win.c:496` と `503`: `in` と `out` は、名前のあるメッセージの window procedure 呼び出しの前後に、その呼び出しの `api` を付けて出す（`call_wndproc_body`）。
- `lift/runtime/ss_win.c:2244-2248`: DefWindowProc の既定処理は、`ss_input_defproc` を先に呼ぶ。`ss_win.c` に WM_CONTEXTMENU（0x007B）の専用の分岐は無い（名前表の 405 行のみ）。
- `lift/runtime/ss_win.c:2857`（`send_to`。2872 行で `call_wndproc` を呼ぶ）と `:8469`（`ss_win_input_send`）: 受け取った `api` を `call_wndproc` にそのまま渡す。CallWindowProcW の `api` は `ss_win.c:7440` で `"CallWindowProcW"` の文字列として作られ、`ss_win.c:7446` で `call_wndproc` に渡される。

### 9. 確認できない

- ret=0x1（#4）と ret=0（#10 の各 window）の値が、窓口のどの分岐から来たか（guest 側のコードは trace に出ない）。
- #4 と lid 50（DPR 2 は 52）で、既定処理を呼ばずに戻った理由。guest 側の分岐は trace に出ない。
- #10 で、lid 79 の 1 回目の `in DefWindowProcW`（RBUTTONUP の既定処理による送信）の直後に、def 行も入力行も無く lid 51 の `in CallWindowProcW` が出る理由。この呼び出しを行った分岐は trace に出ない（転送ではないと読める根拠は、この間に `input: WM_CONTEXTMENU` の行が無いこと）。
- #1 の WM_RBUTTONUP と WM_CONTEXTMENU の out が 1200 ms 内に出ない理由。TQuickPopupMenuWindow の作成が、その WM_CONTEXTMENU の処理の中で起きたかどうか（推測のみ）。
- #1 で転送が起きない理由（Issue の前提との差）。
- 段 4（TrackPopupMenu・CreatePopupMenu）が呼ばれない理由。
- 段 6（新しい TQuickPopupMenuWindow の表示・描画・メッセージループ）。この探針は見ていない。
- 増分の行数が実行ごとに違う理由（#1 は 570〜574、#10 は 96〜99 行）。

### 10. 記録の範囲と実行

- 実行は 7 回（00:51 は節 2、01:25 は再実行、02:03 はこの節の受け入れ、03:00 は作業者の最終の受け入れ、03:46 の受け入れ、04:31 の受け入れ（下の出力）、04:40 の再実行（下の記録））。DPR 1 と DPR 2 の分岐（#4 は def 0・out ret 0x1、#10 は def 2・いずれも転送あり・out 3（ret 0）、親は trace と table で一致）は 7 回とも同じ。
- 1 回の右クリックを部品ごとに 1 回ずつ見た。再現の回数は 5 回で、節 10 の値はいずれも 1 回の増分から取った。
- wndproc 行は結果の全件（切り詰めなし）。節 6 の転記は JSON の `wndproc` から機械的に行った。
- 前提の bundle: この VM に `lift/out-app/bundle/raw/ss-Oz` が無かったため、`run.mjs` は `no bundle` で止まる（run.mjs:832）。`lift/target/release/ss-build engine` と `ss-build bundle`（PATH に `$RUNNER_TEMP/wasm-tc/bin`）、`npm --prefix app run build`（typecheck と vite build）で作った。bundle と `app/dist` は `.gitignore` の対象で、コミットには入らない。`lift/crates/` は変えていない。【訂正（#3086）: 「`cargo build --release` は実行していない」は誤り。`ss-build engine` は `ss-interp` を cargo の release ビルド（`lift/crates/ss-build/src/main.rs` の `build_interp`）で作るため、この run でも走った（14.1・14.5）。】
- 受け入れ（この実行）: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、フォアグラウンド、終了コード 0。標準エラー出力（改変なし）:

```text
02:03:29 seeded 617 objects, 596754202 bytes, into the local bucket
02:03:30 delivery a: wrangler dev --local on http://127.0.0.1:36797, the page on http://127.0.0.1:34709 (Access in front)
02:03:30 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
02:03:31 4k-dpr1 (DPR 1): the page started
02:04:02 4k-dpr1 (DPR 1): project open (state engine-idle)
02:04:36 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 34703 ms
02:04:37 4k-dpr2 (DPR 2): the page started
02:05:06 4k-dpr2 (DPR 2): project open (state engine-idle)
02:05:41 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 34286 ms
02:05:41 rows 2, accepted true
```

- 作業者の最終の受け入れ（03:00）: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、フォアグラウンド、終了コード 0。標準エラー出力と終了の行（改変なし。標準出力の JSON 2 行は省いた）:

```text
03:00:35 seeded 617 objects, 596757725 bytes, into the local bucket
03:00:36 delivery a: wrangler dev --local on http://127.0.0.1:32943, the page on http://127.0.0.1:41925 (Access in front)
03:00:36 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
03:00:37 4k-dpr1 (DPR 1): the page started
03:01:24 4k-dpr1 (DPR 1): project open (state engine-idle)
03:02:13 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 49015 ms
03:02:14 4k-dpr2 (DPR 2): the page started
03:03:00 4k-dpr2 (DPR 2): project open (state engine-idle)
03:03:50 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 50316 ms
03:03:51 rows 2, accepted true
exit=0
```

- 03:00 の JSON（`notes` と `chain`）を機械的に読み直し、下の表（02:03）と同じ値であることを確認した。#4: def 0、out ret 0x1（DPR 1 と DPR 2）。#10: def 2（転送先 lid 51、DPR 2 は 53）、いずれも直後が転送の入力行、out 3（ret 0）、親は trace と table で一致。lid 50（DPR 2 は 52）の WM_CONTEXTMENU 4 回はすべて in と out が隣接し ret 0。lid 14 の WM_CONTEXTMENU は 0 件。

- 02:03 の実行の chain（標準出力の JSON の `chain`。値は DPR 1 / DPR 2 の順）:

| 部品 | in | def（転送先） | out（ret） | 親（trace → lid ／ table） | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|
| #4（lid 72 ／ 72） | 1 ／ 1 | 0 ／ 0 | 1（0x1） ／ 1（0x1） | 0x7f990114 → 69 ／ 69（一致） ／ 同左 | 0 ／ 0 |
| #10（lid 78 ／ 78） | 3 ／ 3 | 2（51） ／ 2（53） | 3（0, 0, 0） ／ 同左 | 0x7f9900cc → 51 ／ 51（一致） ／ 0x7f9900d4 → 53 ／ 53（一致） | 0 ／ 0 |
| #1（lid 52 ／ 54） | 1 ／ 1 | 0 ／ 0 | 0 ／ 0（out 無し） | 51 ／ 53（一致） | 1 ／ 1 |
| tnewmenu（lid 79 ／ 79） | 2 ／ 2 | 1（78） ／ 1（78） | 2（0, 0） ／ 同左 | 78（一致） ／ 78（一致） | 0 ／ 0 |

- 記録の範囲の外: 段 6（表示・描画・メッセージループ）と、guest 側のコードの分岐は、この探針の trace からは見えない。

- 03:46 の実行（本ターン。`node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、フォアグラウンド、終了コード 0。標準エラー出力。標準出力の JSON 2 行は省いた）:

```text
03:46:37 seeded 617 objects, 596757725 bytes, into the local bucket
03:46:38 delivery a: wrangler dev --local on http://127.0.0.1:39483, the page on http://127.0.0.1:44353 (Access in front)
03:46:38 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
03:46:39 4k-dpr1 (DPR 1): the page started
03:47:15 4k-dpr1 (DPR 1): project open (state engine-idle)
03:47:57 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 41498 ms
03:47:57 4k-dpr2 (DPR 2): the page started
03:48:34 4k-dpr2 (DPR 2): project open (state engine-idle)
03:49:15 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 41294 ms
03:49:16 rows 2, accepted true
```

- 03:46 の JSON の `chain`（DPR 1 / DPR 2 の順）: #4 は def 0 ／ 0、out ret 0x1 ／ 0x1、親 0x7f990114 → 69 ／ 69（一致）。#10 は def 2（転送先 51 ／ 53）、out 3（ret 0, 0, 0）、親 0x7f9900cc → 51 ／ 0x7f9900d4 → 53（いずれも table と一致）。#1 は in 1、新しい TQuickPopupMenuWindow 1、out 無し。tnewmenu は def 1（転送先 78）。02:03 と 03:00 の表と一致した。
- 03:46 の JSON の `wndproc` と、節 6 の各ブロックを行ごとに比べた。#4 は 52 行、#10 は 72 行で、両 DPR の件数が一致した。違う行（#4 は 9 行、#10 は 3 行。表示した例の差は lp だけ）はすべて `msg=0xb04b`・`msg=0xb041` の行で、WM_CONTEXTMENU と WM_RBUTTONUP の行は違わなかった。#1 の DPR 1 は件数が違う（節 6.3 は 507 行、03:46 は 511 行）。違う行は msg= を持つ行だけだった。

- 04:31 の受け入れ（今回。`node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、フォアグラウンド、終了コード 0、rows 2、accepted true。標準エラー出力。標準出力の JSON 2 行は省いた。`lift/out-app/bundle` は `ss-build engine`・`ss-build bundle` で作り直し、`app/dist` は `npm --prefix app run build` で作った）:

```text
04:31:41 seeded 617 objects, 596757725 bytes, into the local bucket
04:31:43 delivery a: wrangler dev --local on http://127.0.0.1:35999, the page on http://127.0.0.1:39783 (Access in front)
04:31:43 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
04:31:44 4k-dpr1 (DPR 1): the page started
04:32:30 4k-dpr1 (DPR 1): project open (state engine-idle)
04:33:20 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 49866 ms
04:33:21 4k-dpr2 (DPR 2): the page started
04:34:07 4k-dpr2 (DPR 2): project open (state engine-idle)
04:34:56 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 48925 ms
04:34:57 rows 2, accepted true
```

- 04:31 の JSON の `chain`（DPR 1 / DPR 2 の順）: #4 は def 0 ／ 0、out ret 0x1 ／ 0x1、親 0x7f990114 → 69 ／ 69（一致）。#10 は def 2（転送先 51 ／ 53）、out 3（ret 0, 0, 0）、親 0x7f9900cc → 51 ／ 0x7f9900d4 → 53（いずれも table と一致）。#1 は in 1、out 無し、新しい TQuickPopupMenuWindow 1。tnewmenu は def 1（転送先 78）。02:03・03:00・03:46 の表と一致した。
- 04:31 の #4 の wndproc 行（DPR 1、52 行全件）を節 6.1 の同じ DPR の 52 行と比べた。違うのは `msg=0x` を持つ 18 行の lp だけで、WM_RBUTTONUP と WM_CONTEXTMENU の行は一致した。WM_RBUTTONUP の `wndproc: def` の後に、WM_CONTEXTMENU の `in DefWindowProcW` と `out DefWindowProcW ... ret=0x1` が続き、その間に def 行は無い。
- 04:40 の再実行（最終状態。下の 2 点の後）: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、終了コード 0、rows 2、accepted true、両行 ok true、engineState engine-idle、errors 0/0/0、stuck 0。chain は 04:31 と同じ（#4 は out 0x1、親 lid 69 ／ 69。#10 は def 2・out 0, 0, 0、親 lid 51 ／ 53）。
- bundle-cache-key の注意（事実）: `tools/harness/bundle-cache-key.sh` は `lift/` 以下の全ファイルを数え、除外は `lift/target` と `lift/out-app` だけである（`find` の `-path` は完全一致で、`lift/crates/ss-interp/target` には当たらない）。`ss-build engine` が `lift/crates/ss-interp/target/` に書いた 13 件（04:30 の mtime。元からあった 19 件は 2026-12-07 の mtime）でキーが `933949e5…` から `458f7077…` に変わることを確かめ、作業者の出力の 13 件だけを消してキーを元に戻した。判定の非エンジン経路のガードはキーが変わると bundle を消すため、この除外の漏れは PM の確認が要る（harness の変更は保護パスのため、この Issue では行わない）。

### 11. 結論（1 行）

結論: #4 は分岐 (c)（lid 72 の WM_CONTEXTMENU に def 行が無く、窓口が DefWindowProcW を呼ばずに ret=0x1 で戻り、親 lid 69 への転送も無い。止まる段は段 3）。#10 は分岐 (a)（def 行が出て親 lid 51（DPR 2 は 53）へ転送。親は trace と table で一致するため (b) の「親が無い」には当たらない）で、連鎖は lid 50（DPR 2 は 52。TQuickControlBar）の WM_CONTEXTMENU が def 行なしに ret=0 で戻る所で止まる。

## 12. Attempt 12: judge の bundle 欠落と bundle キー（05:51 の受け入れ）

この節は Attempt 12 の追記である。作業者の judge は `lift/out-app/bundle/raw/ss-Oz` が無く、`no bundle`（run.mjs:832）で止まっていた（Attempt 1〜3 と同じ）。ここには、この VM で受け入れが通ることの確認と、bundle が無くなる原因の実測を書く。分岐の結論は「11. 結論（1 行）」のままで、変えない。

### 12.1 受け入れ（事実）

- 前提（すべてフォアグラウンド、終了コード 0）: `npm --prefix app run build`（`app/dist` を作った）、`PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH" lift/target/release/ss-build engine`（42.4 s）、`ss-build bundle`。`lift/crates/` は変えていない。【訂正（#3086）: 「`cargo build --release` は実行していない」は誤り。`ss-build engine` は `ss-interp` を cargo の release ビルド（`lift/crates/ss-build/src/main.rs` の `build_interp`）で作るため、この run でも走った（14.1・14.5）。】
- 受け入れ: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、終了コード 0。標準エラー出力（改変なし。標準出力の JSON 2 行は省いた）:

```text
05:51:53 seeded 617 objects, 596757725 bytes, into the local bucket
05:51:55 delivery a: wrangler dev --local on http://127.0.0.1:44559, the page on http://127.0.0.1:45989 (Access in front)
05:51:55 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
05:51:57 4k-dpr1 (DPR 1): the page started
05:52:39 4k-dpr1 (DPR 1): project open (state engine-idle)
05:53:24 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 44934 ms
05:53:24 4k-dpr2 (DPR 2): the page started
05:54:07 4k-dpr2 (DPR 2): project open (state engine-idle)
05:54:52 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 45163 ms
05:54:53 rows 2, accepted true
exit=0
```

- 両行とも ok true、engineState engine-idle、errors 0/0/0、stuck 0、pageErrors 0、consoleErrors 0。
- 標準出力の `results` の chain は、02:03 から 04:40 までと同じ分岐だった。#4 は def 0・out ret 0x1、親 lid 69 が trace と table で一致。#10 は def 2（転送先 lid 51、DPR 2 は 53）・out 3（ret 0）、親が trace と table で一致。#1 は in 1・out 無し・新しい TQuickPopupMenuWindow 1。tnewmenu は def 1（転送先 lid 78）。

### 12.2 bundle キーの実測（事実）

`tools/harness/bundle-cache-key.sh --root` で算出した値（先頭 8 桁）:

| 対象 | キー | 備考 |
|---|---|---|
| clean checkout の HEAD（`git archive HEAD` を展開） | `6d342b16…` | origin/main の clean checkout も同じ値 |
| この VM、job 開始時（`ss-build` の前。worker.yml の bundle-key ステップと同じ式） | `3f2d1a17…` | judge の `RESTORED_BUNDLE_KEY` に当たる |
| この VM、`ss-build engine` の後（現在） | `933949e5…` | |

- 確認済み: この VM と clean checkout の差は `lift/crates/ss-interp/target/`（gitignore 対象の cargo 出力）だけである。この目録を除外すると、この VM の値は `6d342b16…` に戻る。`lift/target/` と `lift/out-app/` は script が元から除外している。
- 確認済み: この目録のうち 19 件は mtime が 2026-12-07 で、job 開始前から VM にあった。さらに 6 件（`fingerprint/dep-lib-ss_interp`・`fingerprint/invoked.timestamp`・`out/ss_interp-b7238ebad925b96f.d`・`fingerprint/lib-ss_interp`・`fingerprint/lib-ss_interp.json`・`libss_interp.d`）は birth time が 05:46:40 で、キーの算出（05:48 以前）より前にあった。
- 確認済み: `ss-build engine`（05:50）は、上の 6 件の内容を書き換え、7 件（`.cargo-artifact-lock`・`.cargo-build-lock`・`.cargo-lock`・`.rustc_info.json`・`fingerprint/output-lib-ss_interp`・`out/libss_interp-b7238ebad925b96f.a`・`libss_interp.a`）を新しく作った。新しい 7 件を外すと `5500510b…` になり、`3f2d1a17…` には戻らない。書き換えた 6 件の元の内容は残っていないため、この VM のキーを job 開始時の値に戻すことはできない。
- 確認済み: worker.yml では、キーの算出と bundle の restore は job `worker` の中のステップで、judge（run-worker-judge.sh の guard。83〜135 行）も同じ job の後続ステップであり、同じワークスペースを使う。

### 12.3 判定（確認済みと推測を分ける）

確認済み:
- job 開始時のキー（`3f2d1a17…`）は、Tier-1 E2E が `fail-on-cache-miss` で restore するキー（clean checkout の `6d342b16…`）と一致しない。worker の restore はこのキーで行われるため、正規の bundle を取れない。取れなければ `lift/out-app/bundle` は無く、accept は `no bundle` で止まる。
- `ss-build engine` の後は、この VM のキーも開始時と一致しない。run-worker-judge.sh の guard は、非 engine の経路でキーが違うと `lift/out-app/bundle` を消して fail-closed する（127〜135 行）。このため、この VM では judge は通らない。これは本作業の副作用で、12.2 のとおり開始時の状態には戻せない。

推測（確認できない）:
- 同じイメージから作られた worker の VM は、いずれも同じ 19 件の `lift/crates/ss-interp/target/` を持つ。Attempt 1〜3 の `no bundle` は、この restore の欠落で説明できると読める。ただし CI のログ（restore の結果）は `gh` が使えず確認できなかった。
- Tier-1 E2E が正規キーの bundle を restore できたことは、PR #3097 の失敗ログで確認できた（`fail-on-cache-miss` の restore が成功していなければ、E2E はシナリオに入らない）。ただし、この節の VM の内容とは直接は結び付かない。

### 12.4 修正の所在（作業者では行わない）

- 修正先は `tools/harness/bundle-cache-key.sh` の除外規則である。これは保護パス（`tools/harness/`）なので、作業者ブランチからは変更できない。`lift/crates/ss-interp/target/` を除外すると、この VM の値は clean checkout の `6d342b16…` と一致する（確認済み）。`target/` を一律に除外する案は、他の `target/` を確認していないため、未確認。
- この VM の `lift/crates/ss-interp/target/`、`lift/out-app/bundle/`、`app/dist/` は gitignore 対象で、コミットには入らない。

### 12.5 結論（judge 側、1 行）

結論（judge）: 受け入れは通る（05:51、rows 2、accepted true）が、judge の bundle は restore のキー不一致で得られず、`ss-build` の実行後はキーの guard で bundle が消える。修正は保護パスの `tools/harness/bundle-cache-key.sh` に限られるため、PM（人間）へ分解する。

## 13. Attempt 14: 現在の HEAD（`912076e0`）での受け入れと、分岐の再確認（07:33・07:36）

### 13.1 受け入れ（事実）

- 前提（すべてフォアグラウンド、終了コード 0）: `npm --prefix app run build`（`app/dist/index.html` を作った）、`PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH" lift/target/release/ss-build engine`（engine total 26.2 s）、`PATH=... lift/target/release/ss-build bundle`（`lift/out-app/bundle/raw/ss-Oz/manifest.json` を作った）。`lift/crates/` は変えていない。【訂正（#3086）: 「`cargo build --release` は実行していない」は誤り。`ss-build engine` は `ss-interp` を cargo の release ビルド（`lift/crates/ss-build/src/main.rs` の `build_interp`）で作るため、この run でも走った（14.1・14.5）。】
- 受け入れ: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、終了コード 0。2 回実行し、どちらも rows 2、accepted true、両行 ok true、engineState engine-idle、errors 0/0/0、stuck 0。07:36 の実行の標準エラー出力（改変なし。標準出力の JSON は下の表の元データで、ファイルには残さなかった）:

```text
07:36:21 seeded 617 objects, 596759617 bytes, into the local bucket
07:36:22 delivery a: wrangler dev --local on http://127.0.0.1:41799, the page on http://127.0.0.1:38545 (Access in front)
07:36:22 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
07:36:22 4k-dpr1 (DPR 1): the page started
07:36:50 4k-dpr1 (DPR 1): project open (state engine-idle)
07:37:23 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 33054 ms
07:37:23 4k-dpr2 (DPR 2): the page started
07:37:51 4k-dpr2 (DPR 2): project open (state engine-idle)
07:38:25 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 33663 ms
07:38:26 rows 2, accepted true
```

- 07:33 の実行（1 回目）も同じ結果（rows 2、accepted true、両行 ok true）だった。

### 13.2 部品ごとの chain（事実。07:36 の JSON を機械的に読んだ値）

| 部品 | DPR | 自身の lid | wndproc 行数 | own の in | def（直後が転送） | out の ret | 親（trace の handle → lid ／ window table） | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel（#1） | 1 | 52 | 505 | 1 | 0（0） | 無し | 0x7f9900cc → 51 ／ 51（一致） | 1 |
| tquickedittoolbarpanel（#1） | 2 | 54 | 505 | 1 | 0（0） | 無し | 0x7f9900d4 → 53 ／ 53（一致） | 1 |
| tnewmenu | 1 | 79 | 72 | 2 | 1（1） | 0, 0 | 0x7f990138 → 78 ／ 78（一致） | 0 |
| tnewmenu | 2 | 79 | 72 | 2 | 1（1） | 0, 0 | 0x7f990138 → 78 ／ 78（一致） | 0 |
| tquickedittoolbarpanel-4（#4） | 1 | 72 | 52 | 1 | 0（0） | 0x1 | 0x7f990114 → 69 ／ 69（一致） | 0 |
| tquickedittoolbarpanel-4（#4） | 2 | 72 | 52 | 1 | 0（0） | 0x1 | 0x7f990114 → 69 ／ 69（一致） | 0 |
| tquickedittoolbarpanel-10（#10） | 1 | 78 | 72 | 3 | 2（2） | 0, 0, 0 | 0x7f9900cc → 51 ／ 51（一致） | 0 |
| tquickedittoolbarpanel-10（#10） | 2 | 78 | 72 | 3 | 2（2） | 0, 0, 0 | 0x7f9900d4 → 53 ／ 53（一致） | 0 |

- 確認済み（#4、DPR 1 と DPR 2 とも）: 自身の WM_CONTEXTMENU の行は 2 行だけで、`in DefWindowProcW ... WM_CONTEXTMENU` の次が `out DefWindowProcW ... ret=0x1`。その間に `wndproc: def` の行は無い。よって分岐は (c)。
- 確認済み（#10、DPR 1 と DPR 2 とも）: 自身の def の 2 件はそれぞれ直後が `input: WM_CONTEXTMENU` の転送（親の lid は table と一致）。親の handle は 0 ではない。よって分岐は (a)。(b) は成立しない。
- 確認済み（#1）: 自身の WM_CONTEXTMENU の out と def は無く、新しい TQuickPopupMenuWindow が 1 件できた（7 節の 3 と同じ）。
- 行数（#1 の 505 行）は、この節の他の記録（507・511・574 行）と違う。増分の行数は実行ごとに変わる（11 節と 9 節に記録済み）。

### 13.3 bundle キーと judge（事実と推測）

- 確認済み: この実行の `ss-build engine` で `lift/crates/ss-interp/target/`（gitignore 対象）が変わり、`tools/harness/bundle-cache-key.sh --root "$PWD"` の値は `ab10fcb9…` になった（12.2 の clean checkout の値 `6d342b16…` と一致しない）。
- 確認済み: judge の guard（`run-worker-judge.sh`）は、ジョブの開始時に計算した `RESTORED_BUNDLE_KEY` と現在のキーを比べ、違えば `lift/out-app/bundle` を消して fail-closed する。この VM のローカルの受け入れは通ったが、judge の判定は開始時のキーで決まるため、ローカルの成功は judge の成功を示さない。
- 確認できない: judge のジョブ開始時のキーと、CI の restore の結果（`gh` が使えないため、CI のログは見ていない）。

### 13.4 結論（Attempt 14、1 行）

結論（Attempt 14）: 現在の HEAD（`912076e0`）で受け入れは通り（07:36、rows 2、accepted true）、分岐は 11 節のとおり（#4 は (c)、#10 は (a) で親へ転送し (b) ではない）。judge の bundle 欠落は 12.5 のとおりで、保護パスの修正が必要なため、PM（人間）へ分解する。

## 14. Attempt 17: 本 HEAD（`4b4fc61b`）の受け入れと実測

この節は本 HEAD の記録である。節 6 の全件の行は、別の run（02:03〜04:40）の転記で、ハンドルの値が本 run と違う（例: lid 69 の parent は節 6.1 で `0x7f9900d0`、本 run では `0x7f9900c8`）。本 run の全件の行は 14.4 に置いた。

### 14.1 受け入れ（事実）

- bundle が無い状態での受け入れ（作業の最初。終了コード 1）:

```text
Error: no bundle at /home/runner/work/signature-studio/signature-studio/lift/out-app/bundle/raw/ss-Oz (ss-build bundle)
    at main (file:///home/runner/work/signature-studio/signature-studio/tools/e2e/run.mjs:832:40)
    at async file:///home/runner/work/signature-studio/signature-studio/tools/e2e/run.mjs:879:22
```

- 前提の作成（この VM。gitignore 対象で、コミットには入らない）: `PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH" lift/target/release/ss-build engine`（engine total 27.4 s、終了コード 0）、同じ PATH で `ss-build bundle`（終了コード 0。`lift/out-app/bundle/raw/ss-Oz/manifest.json` を作った）、`npm --prefix app run build`（`app/dist/index.html` を作った）。`ss-build engine` は `ss-interp` を cargo の release ビルドで作る（14.5）。
- 受け入れ（この bundle を使った実行。`node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、フォアグラウンド、終了コード 0）。標準エラー出力（改変なし）:

```text
09:36:53 seeded 617 objects, 596759617 bytes, into the local bucket
09:36:54 delivery a: wrangler dev --local on http://127.0.0.1:40053, the page on http://127.0.0.1:45709 (Access in front)
09:36:54 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
09:36:55 4k-dpr1 (DPR 1): the page started
09:37:26 4k-dpr1 (DPR 1): project open (state engine-idle)
09:38:19 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 53375 ms
09:38:20 4k-dpr2 (DPR 2): the page started
09:38:48 4k-dpr2 (DPR 2): project open (state engine-idle)
09:39:40 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 52036 ms
09:39:41 rows 2, accepted true
```

- 標準出力の JSON（2 行）は、両行とも `ok true`、`engineState engine-idle`、`errors 0/0/0`、`stuck 0`。
- この受け入れは、この VM で作った bundle による結果である。ジャッジの受け入れ（正規のキーの bundle の restore が前提）の結果ではない（14.5）。

### 14.2 部品ごとの chain（事実。標準出力の JSON の `chain` を機械的に読んだ値）

| 部品 | DPR | 自身の lid | wndproc 行数 | input WM_CONTEXTMENU | 自身の in | 自身の def（直後が転送の親 lid） | 自身の out（ret） | 親（trace の handle → lid ／ window table） | CreateWindow | TrackPopupMenu ／ CreatePopupMenu | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel（#1、比較） | 1 | 52 | 505 | 1 | 1 | 0 | 無し | 0x7f9900cc → 51 ／ 51（一致） | 2 | 0 ／ 0 | 1 |
| tquickedittoolbarpanel（#1、比較） | 2 | 54 | 507 | 1 | 1 | 0 | 無し | 0x7f9900d4 → 53 ／ 53（一致） | 2 | 0 ／ 0 | 1 |
| tnewmenu（参考） | 1 | 79 | 72 | 8 | 2 | 1（転送 78） | 0, 0 | 0x7f990138 → 78 ／ 78（一致） | 0 | 0 ／ 0 | 0 |
| tnewmenu（参考） | 2 | 79 | 72 | 8 | 2 | 1（転送 78） | 0, 0 | 0x7f990138 → 78 ／ 78（一致） | 0 | 0 ／ 0 | 0 |
| tquickedittoolbarpanel-4（#4） | 1 | 72 | 52 | 1 | 1 | 0 | 0x1 | 0x7f990114 → 69 ／ 69（一致） | 0 | 0 ／ 0 | 0 |
| tquickedittoolbarpanel-4（#4） | 2 | 72 | 52 | 1 | 1 | 0 | 0x1 | 0x7f990114 → 69 ／ 69（一致） | 0 | 0 ／ 0 | 0 |
| tquickedittoolbarpanel-10（#10） | 1 | 78 | 72 | 8 | 3 | 2（転送 51、転送 51） | 0, 0, 0 | 0x7f9900cc → 51 ／ 51（一致） | 0 | 0 ／ 0 | 0 |
| tquickedittoolbarpanel-10（#10） | 2 | 78 | 72 | 8 | 3 | 2（転送 53、転送 53） | 0, 0, 0 | 0x7f9900d4 → 53 ／ 53（一致） | 0 | 0 ／ 0 | 0 |

- #1 の WM_RBUTTONUP は、両 DPR とも in 1・out 0。
- tnewmenu の増分は #10 の増分と件数が同じ（wndproc 72 行、input 8、WM_CONTEXTMENU の in 15・out 15）。両部品の右クリックの入力先は子 tnewmenu（lid 79）で、input 行の座標も同じ（DPR 1 は `151,21`、DPR 2 は tnewmenu が `301,41`、#10 が `302,41`）。
- TWPControl の 3 部品（`twpcontrol`・`twpcontrol-2`・`twpcontrol-3`）も同じ探針で記録されているが、この節の対象外。twpcontrol-2 は両 DPR で増分の input 行が 0 件だった（理由は確認できない）。

### 14.3 (a)・(b)・(c) の確認（本 run。部品自身の lid の行だけ）

- #4（lid 72、DPR 1・2 とも）: (a) `wndproc: def` は 0 件。(b) は対象外。(c) に当たる。WM_CONTEXTMENU の行は 2 行（`in` と `out`）だけで、`out` の `ret` は `0x1`。`out` の直前の wndproc 行は、同じ WM_CONTEXTMENU の `in` の行（全文は 14.4）。増分の `input: WM_CONTEXTMENU` は 1 件（右クリック）だけで、親（lid 69）への転送は無い。
- #10（lid 78、DPR 1・2 とも）: (a) `wndproc: def` が 2 件。どちらも直後の行が親への転送（`input: WM_CONTEXTMENU`）で、親は DPR 1 が lid 51（handle `0x7f9900cc`）、DPR 2 が lid 53（handle `0x7f9900d4`）。trace の親の handle と window table の親 lid が一致する。よって (b)（親が無いとみなされた）は成立しない。
- #10 の連鎖（同じ増分の WM_CONTEXTMENU の全行の順）: 79 → 78 → 51 → 50（DPR 2 は 79 → 78 → 53 → 52）。lid 50（DPR 2 は 52）の WM_CONTEXTMENU は 4 回とも `in` と `out` が隣接し、その間に `def` 行が無く、`out` の `ret` は 0。親の lid 14 の WM_CONTEXTMENU は増分に無い（転送されない）。
- 段 4（TrackPopupMenu・CreatePopupMenu）は、#4・#10・tnewmenu・#1 とも 0 件。

### 14.4 全件の wndproc 行（本 run。切り詰めなし。順序どおり）

<details>
<summary>tquickedittoolbarpanel-4（#4）、DPR 1、自身の lid 72。wndproc 行 52 件（全件）、input 行 1 件</summary>

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f990120 918,62 child=0x7f990120
```

wndproc 行（順序どおり、切り詰めなし）:

```text
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a863300
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a863300
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a863300 ret=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a862ef0
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a862ef0
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a862ef0 ret=0
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0 ret=0
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396 ret=0x1
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012 ret=0
```

</details>

<details>
<summary>tquickedittoolbarpanel-4（#4）、DPR 2、自身の lid 72。wndproc 行 52 件（全件）、input 行 1 件</summary>

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f990120 1835,123 child=0x7f990120
```

wndproc 行（順序どおり、切り詰めなし）:

```text
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a863300
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a863300
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a863300 ret=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a862ef0
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a862ef0
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a862ef0 ret=0
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b ret=0x1
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023 ret=0
```

</details>

<details>
<summary>tquickedittoolbarpanel-10（#10）、DPR 1、自身の lid 78。wndproc 行 72 件（全件）、input 行 8 件</summary>

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f99013c 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f990138 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
```

wndproc 行（順序どおり、切り詰めなし）:

```text
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8634fc
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8634fc
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8634fc ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: in DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093 ret=0
```

</details>

<details>
<summary>tquickedittoolbarpanel-10（#10）、DPR 2、自身の lid 78。wndproc 行 72 件（全件）、input 行 8 件</summary>

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f99013c 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f990138 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
```

wndproc 行（順序どおり、切り詰めなし）:

```text
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8634fc
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8634fc
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8634fc ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: in DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126 ret=0
```

</details>

<details>
<summary>tquickedittoolbarpanel（#1、比較）、DPR 1、自身の lid 52。wndproc 行 505 件（全件）、input 行 1 件</summary>

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f9900d0 947,21 child=0x7f9900d0
```

wndproc 行（順序どおり、切り詰めなし）:

```text
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056
wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056 ret=0
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a85ee50
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a85ee50
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a85ee50 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85ea40
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85ea40
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a85ea40 ret=0
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85e630
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85e630
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a85e630 ret=0
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056
wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056 ret=0
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f9900d0 lp=0x1503b3
wndproc: in CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: def DefWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: out CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640 ret=0
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a862c50
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a862c50 ret=0x1
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a862ca0
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a862ca0 ret=0
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a862c50
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a862c50 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0 ret=0x1
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0 ret=0x1
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a862820
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a862820 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0 ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba0a70 lp=0x1
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba0a70 lp=0x1 ret=0
wndproc: in SendMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: out SendMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00 ret=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: def DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862470
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862470 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862bd0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862bd0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3 ret=0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062 ret=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340 ret=0
wndproc: in DispatchMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0
wndproc: in BeginPaint 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa91ff4 lp=0
wndproc: out BeginPaint 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa91ff4 lp=0 ret=0x1
wndproc: out DispatchMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0x1
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0x1 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab8fd00 lp=0
wndproc: out DispatchMessageW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab8fd00 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
```

</details>

<details>
<summary>tquickedittoolbarpanel（#1、比較）、DPR 2、自身の lid 54。wndproc 行 507 件（全件）、input 行 1 件</summary>

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f9900d8 1894,41 child=0x7f9900d8
```

wndproc 行（順序どおり、切り詰めなし）:

```text
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac
wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac ret=0
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a863300
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a863300
wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a863300 ret=0
wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a862ef0
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a862ef0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a862ef0 ret=0
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a862ae0 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac
wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac ret=0
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac
wndproc: in DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f9900d8 lp=0x290766
wndproc: in CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: def DefWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: out CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640 ret=0
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a862c50
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a862c50 ret=0x1
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a862ca0
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a862ca0 ret=0
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a862c50
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a862c50 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0 ret=0x1
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8627d0 ret=0x1
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a862820
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a862820 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0 ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8627d0 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba1a9c lp=0x1
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba1a9c lp=0x1 ret=0
wndproc: in SendMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: out SendMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a862c00 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862c00 ret=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: def DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862480 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862470
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862470 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862480 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862be0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862bd0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a862bd0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766 ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766 ret=0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd ret=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862be0 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a862340 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a862340 ret=0
wndproc: in DispatchMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0
wndproc: in BeginPaint 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa91f38 lp=0
wndproc: out BeginPaint 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa91f38 lp=0 ret=0x1
wndproc: out DispatchMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab91240 lp=0
wndproc: out DispatchMessageW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab91240 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
```

</details>


### 14.5 bundle キーと受け入れ（事実と推測）

- 確認済み: 作業ツリーのキーは、bundle を作る前は `engine-bundle-05b0777b216c0cac8eb33dfea88baa8389f3a477ce69716807942d5b542d7b6f`。clean checkout（`git archive HEAD` で、キーの入力と同じパスを展開したもの）は `engine-bundle-c40002eb72a6e525e6ab5f82f376197b5e5d87c1325d803e3113b03a103149a1`。
- 確認済み: 差は `lift/crates/ss-interp/target/` の 28 件だけ。`git status --short` は空（追跡ファイルは HEAD と同じ）。`git status --ignored` で、キーの入力のディレクトリ（`lift`・`ci`・`inputs` など）に出る ignored のエントリは `lift/crates/ss-interp/target/` だけ。bundle を作る前の 28 件のうち 19 件は mtime が 2026-12-07、9 件は 2026-12-24（最新は 05:48）で、この VM の以前の build の残りと読める（作成元は確認できない）。
- 確認済み: `tools/harness/bundle-cache-key.sh` は `lift/` 以下の全ファイルを数え、除外は `lift/target` と `lift/out-app` だけ（`find` の `-path` は完全一致）。そのため `lift/crates/ss-interp/target/` が入る。
- 推測: worker.yml は job 開始時のキー（`05b0…`）で bundle を restore する。この VM の受け入れが `no bundle` で止まったのは、このキーの bundle が得られなかったためと読める。restore の結果は gh が未認証で確認できない。
- 確認済み: 本 run でローカルの `ss-build engine` を実行したため、キーは `engine-bundle-ab10fcb9cd890d54fa79a3d82b6404914a8b7782c3d9b3a5c4fae752a1953728` に変わった。judge の guard（`tools/harness/run-worker-judge.sh` の 133〜135 行）は、開始時のキーと違うと `lift/out-app/bundle` を消して fail-closed する。よって、この VM の judge は、ローカルの受け入れが通っても通らない（13.3 と同じ構造）。
- 修正の所在（作業者では行わない。AGENTS.md の保護パス）: (1) `tools/harness/bundle-cache-key.sh` の除外規則に `lift/crates/*/target`（gitignore 対象の cargo 出力）を加える（`target/` を一律に除外する案は未確認）。(2) ワークスペースの `lift/crates/ss-interp/target/` を消す。消した後のキーは clean checkout の値になると見込むが、未確認。この VM の状態を変える操作なので、PM が決める。

### 14.6 結論（Attempt 17、1 行）

結論（Attempt 17）: 本 HEAD（`4b4fc61b`）では、ローカルの bundle による受け入れは通り（rows 2、accepted true、両 DPR の ok true）、分岐は 11 節のとおり（#4 は (c)：def 行なしに `ret=0x1` で戻り、親への転送も無い。#10 は (a)：def 2 件が親 lid 51（DPR 2 は 53）へ転送し、連鎖は lid 50 で止まる。(b) ではない）。ジャッジの受け入れは、正規のキーの bundle が得られないため `no bundle` で止まる（14.5）。修正は保護パス（`tools/harness/bundle-cache-key.sh`）か、PM が判断するワークスペースの ignored 出力の削除で、PM へ分解する。

## 15. Attempt 18: 現在の HEAD（`18209c8f`）での受け入れと分岐、judge の bundle キー（10:25〜10:40）

探針（`tools/e2e/scenarios/topbar/rclick-chain-probe.mjs`）は変更していない（HEAD の内容は `3a88ca6e` と同じ）。この節は、今の HEAD で受け入れを実行した結果と、その標準出力から読んだ値だけを置く。

### 15.1 受け入れ（事実）

- 前提（すべてフォアグラウンド、終了コード 0）: `npm --prefix app run build`（`app/dist/index.html` を作った）、`PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH" lift/target/release/ss-build engine`（engine total 34.7 s。内部で `lift/crates/ss-build/src/main.rs` の build_interp が `ss-interp` を cargo でビルドする）、`lift/target/release/ss-build bundle`（`lift/out-app/bundle/raw/ss-Oz/manifest.json` を作った）。`lift/crates/` は変えていない。
- 受け入れ: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、終了コード 0。標準エラー出力（改変なし。標準出力の JSON は一時ファイルで読んで、後で消した）:

```text
10:30:15 seeded 620 objects, 610329412 bytes, into the local bucket
10:30:17 delivery a: wrangler dev --local on http://127.0.0.1:36257, the page on http://127.0.0.1:43023 (Access in front)
10:30:17 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
10:30:18 4k-dpr1 (DPR 1): the page started
10:30:56 4k-dpr1 (DPR 1): project open (state engine-idle)
10:32:01 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 65080 ms
10:32:02 4k-dpr2 (DPR 2): the page started
10:32:40 4k-dpr2 (DPR 2): project open (state engine-idle)
10:33:45 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 64368 ms
10:33:45 rows 2, accepted true
```

- 両行とも ok true、engineState engine-idle、errors 0/0/0、stuck 0。

### 15.2 部品ごとの chain（事実。標準出力の JSON の `chain` を機械的に読んだ値）

| 部品 | DPR | 自身の lid | wndproc 行数 | 自身の WM_CONTEXTMENU の in | def（直後の行） | out（ret） | 親（trace の handle → lid ／ window table） | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel（#1） | 1 | 52 | 505 | 1 | 0 | 無し | 0x7f9900cc → 51 ／ 51（一致） | 1 |
| tquickedittoolbarpanel（#1） | 2 | 54 | 503 | 1 | 0 | 無し | 0x7f9900d4 → 53 ／ 53（一致） | 1 |
| tquickedittoolbarpanel-4（#4） | 1 | 72 | 52 | 1 | 0 | 1 件（ret=0x1） | 0x7f990114 → 69 ／ 69（一致） | 0 |
| tquickedittoolbarpanel-4（#4） | 2 | 72 | 52 | 1 | 0 | 1 件（ret=0x1） | 0x7f990114 → 69 ／ 69（一致） | 0 |
| tquickedittoolbarpanel-10（#10） | 1 | 78 | 72 | 3 | 2（2 件とも直後が親への転送） | 3 件（ret=0, 0, 0） | 0x7f9900cc → 51 ／ 51（一致） | 0 |
| tquickedittoolbarpanel-10（#10） | 2 | 78 | 72 | 3 | 2（2 件とも直後が親への転送） | 3 件（ret=0, 0, 0） | 0x7f9900d4 → 53 ／ 53（一致） | 0 |

- 参考（同じ run の他の部品。この節の結論には使わない）: tnewmenu（lid 79）は両 DPR とも def 1 件で、直後が親 lid 78 への転送。twpcontrol（lid 16）は両 DPR とも def 2 件で、直後が親 lid 14 への転送。twpcontrol-2（lid 49 ／ DPR 2 は 51）は、増分に `input: WM_CONTEXTMENU` が 1 件も無い。twpcontrol-3（lid 90）は DPR 1 で自身の WM_CONTEXTMENU が無く（in 0）、DPR 2 で in 2・def 1 件（直後が lid 42 への転送）。

### 15.3 (a)・(b)・(c) の確認（この run。部品自身の lid の行だけ。切り詰めなし）

#4（lid 72）は DPR 1 と DPR 2 とも (c) に当たる。自身の WM_CONTEXTMENU は in と out の 2 行だけで、その間に `wndproc: def` の行は無い。増分の `input: WM_CONTEXTMENU` は自身の 1 件だけで、親への転送は無い。

DPR 1（out の直前の wndproc 行を含む）:

```text
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396 ret=0x1
```

DPR 2:

```text
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b ret=0x1
```

#10（lid 78）は DPR 1 と DPR 2 とも (a) に当たる。自身の `wndproc: def` が 2 件あり、どちらも直後の行は親への転送（`input: WM_CONTEXTMENU`）。親の handle は 0 ではなく、trace の handle を lid に読むと親 lid 51（DPR 2 は 53）で、window table の親 lid と一致する。よって (b)（転送が無く親が無いとみなされた）には当たらない。

DPR 1:

```text
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
```

DPR 2:

```text
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
```

#1（lid 52、DPR 2 は lid 54）は、両 DPR とも自身の WM_CONTEXTMENU が in の 1 行だけで、def も out も直後の転送も無い。増分の `input: WM_CONTEXTMENU` も自身の 1 件だけで、新しい TQuickPopupMenuWindow が 1 件できた。Issue 本文は #1 を「転送と TQuickPopupMenuWindow 作成が起きる部品」とするが、この run では転送は確認できず、作成だけ確認した。

### 15.4 bundle キーと judge（事実と推測）

確認済み:
- この作業の開始時（最初のコマンドの前）、`lift/out-app/bundle` は無かった（`ls lift/out-app` に bundle が無い）。judge と同じ `no bundle`（run.mjs の bundle 判定）になる状態である。
- 開始時の `lift/crates/ss-interp/target/` は 28 件で、ディレクトリの mtime は 10:24（この作業より前）。
- `bash tools/harness/bundle-cache-key.sh --root "$PWD"` の値（先頭 8 桁）は、`ss-build` の実行前が `d70b4571…`、`ss-build engine` と `bundle` の後が `01568af5…`。差は `lift/crates/ss-interp/target/` の件数（28 → 32）。
- `lift/crates/ss-build/src/main.rs` の build_interp（779〜793 行）は、`--target-dir` を渡さずに `cargo build` を実行する。出力先の `lift/crates/ss-interp/target/` は、キーの入力（`tools/harness/bundle-cache-key.sh` は `lift/` の全ファイルを数え、除外は `lift/target` と `lift/out-app` だけ）に入る。
- `run-worker-judge.sh` の非 engine 経路の guard（`RESTORED_BUNDLE_KEY` と現在のキーを比べ、違えば `rm -rf lift/out-app/bundle` して fail-closed する）は、この VM でローカルに bundle を作るとキーが変わるため、ローカルの受け入れが通っても judge は通らない。

推測（確認できない）:
- judge の `RESTORED_BUNDLE_KEY`（ジョブ開始時のキー）が `d70b4571…` と一致するかは、CI のログを見ていないため確認できない（gh 未認証）。一致すると読むなら、上の guard の結果は「キーの不一致」になる。
- worker の restore が miss する理由（main の正規の bundle がこの VM のキーで保存されていない、または `ss-interp/target` の内容の差）は確認できない。

### 15.5 修正の所在（作業者では行わない）

- 保護パス（`tools/harness/`・`.github/workflows/`）の修正が要る: (1) `tools/harness/bundle-cache-key.sh` が gitignore 対象の cargo 出力（`lift/crates/*/target/`）を入力に数える点。(2) `.github/workflows/worker.yml` の "Restore prebuilt canonical engine bundle" が、この VM では bundle を得られなかったと読める点（restore の結果は確認できない。15.4 の推測）。
- この作業で行った副作用（gitignore 対象のみ）: `app/dist/`、`lift/out-app/bundle/`、`lift/out-app/hyb/` の更新、`lift/crates/ss-interp/target/` の 4 件増。ビルド済みの出力を消す操作は、キーを開始時の値へ戻せないため行っていない（14.5 と同じ）。

### 15.6 確認できない

- app-ci と engine-build の Merge Gate の失敗（CI のログは取れていない）。差分側は、この HEAD で `bash guard/scan.sh`（0 件）と `node tools/harness/diff-review.mjs --base origin/main --head HEAD --strict`（PASS）が通ることを確認した。CI の失敗との関係は確認できない。
- Tier-1 E2E の失敗（抜粋に出た cursor-pencil-mode・recent-persists・topbar-menu-value は probe ではない。probe が Tier-1 の shard に入るかは確認していない）。

### 15.7 結論（Attempt 18、1 行）

結論（Attempt 18）: 現在の HEAD（`18209c8f`）では受け入れは通り（rows 2、accepted true、両 DPR の ok true）、分岐は #4 が (c)（def 行なしに `ret=0x1` で戻り、親への転送も無い）、#10 が (a)（def 2 件とも親 lid 51（DPR 2 は 53）へ転送し、(b) ではない）。judge は開始時の bundle 欠落と、ローカルで bundle を作ると変わるキーの guard により通らず、保護パスの修正が要るため PM へ分解する。

## 16. Attempt 19: 現在の HEAD（`fa022331`）での受け入れと分岐（11:07〜11:11）

### 16.1 前提と受け入れ（事実）

- 探針の版: origin/main（`3eb5191c`、#3118 で追加）の `PARTS` は 7 件（`tquickedittoolbarpanel`・`tnewmenu`・`tquickedittoolbarpanel-4`・`tquickedittoolbarpanel-10`・`twpcontrol`・`twpcontrol-2`・`twpcontrol-3`）。この HEAD の `PARTS` も同じ 7 件で、`git diff origin/main` に `PARTS`・`expectFail`・`ok` の差分は無い。TWPControl 3 部品は削除していない。
- 版の違い: §1 と §2 の実行は基準 `24fee1ad`（#3118 より前）の探針で、`PARTS` は 4 件だった（`git show 24fee1ad:tools/e2e/scenarios/topbar/rclick-chain-probe.mjs` の 14 行）。そのため §2 の `notes` は 4 件で、TWPControl の 3 件は含まれない（欠けたのではなく、版が違う）。この節（§16）が現在の版（7 部品）の全件の記録である。
- 前提（すべてフォアグラウンド、終了コード 0）: `npm --prefix app run build`（typecheck と vite build。`app/dist` を作った）、`PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH" lift/target/release/ss-build engine`（engine total 44.9 s）、`lift/target/release/ss-build bundle`（`lift/out-app/bundle/raw/ss-Oz/manifest.json` を作った）。`lift/crates/` は変えていない。`cargo build --release` は実行していない。
- 受け入れ: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`、終了コード 0、`rows 2, accepted true`。両行とも `ok true`、engineState `engine-idle`、errors 0/0/0、stuck 0。標準エラー出力（改変なし）:

```text
11:07:41 seeded 620 objects, 610330665 bytes, into the local bucket
11:07:42 delivery a: wrangler dev --local on http://127.0.0.1:43873, the page on http://127.0.0.1:41823 (Access in front)
11:07:42 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
11:07:44 4k-dpr1 (DPR 1): the page started
11:08:23 4k-dpr1 (DPR 1): project open (state engine-idle)
11:09:28 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 64791 ms
11:09:28 4k-dpr2 (DPR 2): the page started
11:10:05 4k-dpr2 (DPR 2): project open (state engine-idle)
11:11:09 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 64197 ms
11:11:10 rows 2, accepted true
```

標準出力の JSON 2 行（1 行約 140 KB。下の 16.2〜16.5 はその `notes`・`results` だけを使った。`servedChecks` などは省いた）。

### 16.2 notes（7 件、両 DPR。JSON の `notes` 配列の全件。改変なし）

4k-dpr1（DPR 1）の `notes`（7 件）:

```text
tquickedittoolbarpanel (TQuickEditToolbarPanel #1): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 def 0 out 0; own lid 52: def 0 (an input line right after: 0), out 0, parent by trace 0x7f9900cc (lid 51), by table lid 51; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 572
tnewmenu (TNewMenu #1): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 79: def 1 (an input line right after: 1), out 2, parent by trace 0x7f990138 (lid 78), by table lid 78; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 97
tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 def 0 out 1; own lid 72: def 0 (an input line right after: 0), out 1, parent by trace 0x7f990114 (lid 69), by table lid 69; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 73
tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 78: def 2 (an input line right after: 2), out 3, parent by trace 0x7f9900cc (lid 51), by table lid 51; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 99
twpcontrol (TWPControl #1): input WM_CONTEXTMENU 4; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 11 def 7 out 11; own lid 16: def 2 (an input line right after: 2), out 3, parent by trace 0x7f990038 (lid 14), by table lid 14; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 128
twpcontrol-2 (TWPControl #2): input WM_CONTEXTMENU 0; WM_RBUTTONUP in 0 out 0; WM_CONTEXTMENU in 0 def 0 out 0; own lid 49: def 0 (an input line right after: 0), out 0, parent by trace null (lid null), by table lid 14; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 4
twpcontrol-3 (TWPControl #3): input WM_CONTEXTMENU 4; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 11 def 7 out 11; own lid 90: def 0 (an input line right after: 0), out 0, parent by trace null (lid null), by table lid 53; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 84
```

4k-dpr2（DPR 2）の `notes`（7 件）:

```text
tquickedittoolbarpanel (TQuickEditToolbarPanel #1): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 def 0 out 0; own lid 54: def 0 (an input line right after: 0), out 0, parent by trace 0x7f9900d4 (lid 53), by table lid 53; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 571
tnewmenu (TNewMenu #1): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 79: def 1 (an input line right after: 1), out 2, parent by trace 0x7f990138 (lid 78), by table lid 78; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 97
tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 def 0 out 1; own lid 72: def 0 (an input line right after: 0), out 1, parent by trace 0x7f990114 (lid 69), by table lid 69; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 74
tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 def 7 out 15; own lid 78: def 2 (an input line right after: 2), out 3, parent by trace 0x7f9900d4 (lid 53), by table lid 53; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 99
twpcontrol (TWPControl #1): input WM_CONTEXTMENU 4; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 11 def 7 out 11; own lid 16: def 2 (an input line right after: 2), out 3, parent by trace 0x7f990038 (lid 14), by table lid 14; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 125
twpcontrol-2 (TWPControl #2): input WM_CONTEXTMENU 0; WM_RBUTTONUP in 0 out 0; WM_CONTEXTMENU in 0 def 0 out 0; own lid 51: def 0 (an input line right after: 0), out 0, parent by trace null (lid null), by table lid 14; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 4
twpcontrol-3 (TWPControl #3): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 23 def 15 out 23; own lid 90: def 1 (an input line right after: 1), out 2, parent by trace 0x7f9900a8 (lid 42), by table lid 42; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 180
```

### 16.3 部品ごとの chain（事実。JSON の `results` の `chain` を機械的に読んだ値）

| 部品 | DPR | 自身の lid | wndproc 行数 | 自身の WM_CONTEXTMENU（in） | def（直後が親への転送） | out（ret） | 親（trace の handle → lid ／ window table の lid） | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel（TQuickEditToolbarPanel #1） | 1 | 52 | 505 | 1 | 0（0 件） | 無し | 0x7f9900cc → lid 51 ／ table lid 51（一致） | 1 |
| tnewmenu（TNewMenu #1） | 1 | 79 | 72 | 2 | 1（1 件） | 2 件（ret=0, 0） | 0x7f990138 → lid 78 ／ table lid 78（一致） | 0 |
| tquickedittoolbarpanel-4（TQuickEditToolbarPanel #4） | 1 | 72 | 52 | 1 | 0（0 件） | 1 件（ret=0x1） | 0x7f990114 → lid 69 ／ table lid 69（一致） | 0 |
| tquickedittoolbarpanel-10（TQuickEditToolbarPanel #10） | 1 | 78 | 72 | 3 | 2（2 件） | 3 件（ret=0, 0, 0） | 0x7f9900cc → lid 51 ／ table lid 51（一致） | 0 |
| twpcontrol（TWPControl #1） | 1 | 16 | 86 | 3 | 2（2 件） | 3 件（ret=0, 0, 0） | 0x7f990038 → lid 14 ／ table lid 14（一致） | 0 |
| twpcontrol-2（TWPControl #2） | 1 | 49 | 0 | 0 | 0（0 件） | 無し | 自身の行なし ／ table lid 14 | 0 |
| twpcontrol-3（TWPControl #3） | 1 | 90 | 62 | 0 | 0（0 件） | 無し | 自身の行なし ／ table lid 53 | 0 |
| tquickedittoolbarpanel（TQuickEditToolbarPanel #1） | 2 | 54 | 505 | 1 | 0（0 件） | 無し | 0x7f9900d4 → lid 53 ／ table lid 53（一致） | 1 |
| tnewmenu（TNewMenu #1） | 2 | 79 | 72 | 2 | 1（1 件） | 2 件（ret=0, 0） | 0x7f990138 → lid 78 ／ table lid 78（一致） | 0 |
| tquickedittoolbarpanel-4（TQuickEditToolbarPanel #4） | 2 | 72 | 52 | 1 | 0（0 件） | 1 件（ret=0x1） | 0x7f990114 → lid 69 ／ table lid 69（一致） | 0 |
| tquickedittoolbarpanel-10（TQuickEditToolbarPanel #10） | 2 | 78 | 72 | 3 | 2（2 件） | 3 件（ret=0, 0, 0） | 0x7f9900d4 → lid 53 ／ table lid 53（一致） | 0 |
| twpcontrol（TWPControl #1） | 2 | 16 | 86 | 3 | 2（2 件） | 3 件（ret=0, 0, 0） | 0x7f990038 → lid 14 ／ table lid 14（一致） | 0 |
| twpcontrol-2（TWPControl #2） | 2 | 51 | 0 | 0 | 0（0 件） | 無し | 自身の行なし ／ table lid 14 | 0 |
| twpcontrol-3（TWPControl #3） | 2 | 90 | 133 | 2 | 1（1 件） | 2 件（ret=0, 0） | 0x7f9900a8 → lid 42 ／ table lid 42（一致） | 0 |

表の「def（件）」は、その部品自身の `wndproc: def` 行の件数（括弧は直後の行が `input: WM_CONTEXTMENU` だった件数）。

### 16.4 (a)・(b)・(c) の確認（事実）

- #4（`tquickedittoolbarpanel-4`、lid 72）は DPR 1・2 とも (c)。自身の `wndproc: def` は 0 件で、`out` は 1 件（ret=0x1）。増分の `input: WM_CONTEXTMENU` は自身の 1 件だけで、親への転送は無い。親の handle（`0x7f990114`）は lid 69 で、window table の親 lid 69 と一致する。
- #10（`tquickedittoolbarpanel-10`、lid 78）は DPR 1・2 とも (a)。自身の `wndproc: def` は 2 件で、どちらも直後の行が親への転送（`input: WM_CONTEXTMENU`）。親は DPR 1 が `0x7f9900cc` → lid 51、DPR 2 が `0x7f9900d4` → lid 53 で、window table の親 lid と一致する。したがって (b)（転送が無く親が無いとみなされた）には当たらない。`out` は 3 件（ret=0, 0, 0）。
- #1（`tquickedittoolbarpanel`、比較。lid 52、DPR 2 は lid 54）は DPR 1・2 とも、自身の `WM_CONTEXTMENU` が in の 1 件だけで、def・out・直後の転送は無い。新しい TQuickPopupMenuWindow は 1 件できた。Issue 本文の「転送と TQuickPopupMenuWindow 作成が起きる部品」のうち、この run で確認できたのは作成だけである。
- 推測（確認できない）: #4 の `ret=0x1`・#10 の `ret=0` は guest 側の分岐の結果で、trace には出ないため、既定処理に入らずに戻った理由は確認できない。

### 16.5 全件の行（改変なし。wndproc 行は切り詰めず、JSON の順序どおり）

この節の行は、16.2 と同じ実行の JSON の `results`（`contextMenu`・`wndproc`）から機械的に転記した。#4 と #10 は上限を外した全件、#1 は比較用に同じ形式で残した。

#### 16.5.1 tquickedittoolbarpanel-4（TQuickEditToolbarPanel #4）、DPR 1、自身の lid 72

増分の wndproc 行は 52 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f990120 918,62 child=0x7f990120
```

wndproc 行（この増分、改変なし、順序どおり）:

```text
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x150012 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a865300
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a865300
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a865300 ret=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a864ef0 ret=0
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0 ret=0
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x150012 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x3e0396 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x3e0396 ret=0x1
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x150012 ret=0
```

#### 16.5.2 tquickedittoolbarpanel-4（TQuickEditToolbarPanel #4）、DPR 2、自身の lid 72

増分の wndproc 行は 52 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f990120 1835,123 child=0x7f990120
```

wndproc 行（この増分、改変なし、順序どおり）:

```text
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEMOVE wp=0 lp=0x290023 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a865300
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a865300
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 msg=0xb04b wp=0 lp=0x4a865300 ret=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a864ef0 ret=0
wndproc: in CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f990114 lid=69 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_SETCURSOR wp=0x7f990120 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONDOWN wp=0x2 lp=0x290023 ret=0
wndproc: in input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b
wndproc: out input 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_NCHITTEST wp=0 lp=0x7b072b ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023
wndproc: in DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b
wndproc: out DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_CONTEXTMENU wp=0x7f990120 lp=0x7b072b ret=0x1
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_RBUTTONUP wp=0 lp=0x290023 ret=0
```

#### 16.5.3 tquickedittoolbarpanel-10（TQuickEditToolbarPanel #10）、DPR 1、自身の lid 78

増分の wndproc 行は 72 件（全件、切り詰めなし）。input 行は 8 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f99013c 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f990138 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900cc 151,21 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900c8 151,21 child=0x7f99013c
```

wndproc 行（この増分、改変なし、順序どおり）:

```text
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8654fc
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8654fc
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8654fc ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x110093 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x110093 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x150097 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093
wndproc: in DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x150097 ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x110093 ret=0
```

#### 16.5.4 tquickedittoolbarpanel-10（TQuickEditToolbarPanel #10）、DPR 2、自身の lid 78

増分の wndproc 行は 72 件（全件、切り詰めなし）。input 行は 8 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f99013c 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f990138 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d4 302,41 child=0x7f99013c
input: WM_CONTEXTMENU 0x7f9900d0 302,41 child=0x7f99013c
```

wndproc 行（この増分、改変なし、順序どおり）:

```text
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: in CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: def DefWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0
wndproc: out CallWindowProcW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: out DispatchMessageW 0x7f990120 lid=72 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f990114 WM_MOUSELEAVE wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8654fc
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8654fc
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 msg=0xb041 wp=0 lp=0x4a8654fc ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEMOVE wp=0 lp=0x210126 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x3
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_SETCURSOR wp=0x7f99013c lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONDOWN wp=0x2 lp=0x210126 ret=0
wndproc: in input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e
wndproc: out input 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_NCHITTEST wp=0 lp=0x29012e ret=0x1
wndproc: in DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126
wndproc: in DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: in CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f990138 lid=78 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out DefWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012e ret=0
wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126 ret=0
wndproc: out DispatchMessageW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_RBUTTONUP wp=0 lp=0x210126 ret=0
```

#### 16.5.5 tquickedittoolbarpanel（TQuickEditToolbarPanel #1）、DPR 1、自身の lid 52

増分の wndproc 行は 505 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f9900d0 947,21 child=0x7f9900d0
```

wndproc 行（この増分、改変なし、順序どおり）:

```text
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056
wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEMOVE wp=0 lp=0x150056 ret=0
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a865300
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a865300
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc msg=0xb04b wp=0 lp=0x4a865300 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 msg=0xb04b wp=0 lp=0x4a864ef0 ret=0
wndproc: in CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0 ret=0
wndproc: in CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900c8 lid=50 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900cc lid=51 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900c8 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_SETCURSOR wp=0x7f9900d0 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056
wndproc: out DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONDOWN wp=0x2 lp=0x150056 ret=0
wndproc: in input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3
wndproc: out input 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_NCHITTEST wp=0 lp=0x1503b3 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_RBUTTONUP wp=0 lp=0x150056
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_CONTEXTMENU wp=0x7f9900d0 lp=0x1503b3
wndproc: in CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: def DefWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: out CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640 ret=0
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a864c50
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a864c50 ret=0x1
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a864ca0
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a864ca0 ret=0
wndproc: in CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a864c50
wndproc: out CreateWindowExW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a864c50 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0 ret=0x1
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0 ret=0x1
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a864820
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a864820 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0 ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0 ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: in CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out CreateWindowExW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba0a70 lp=0x1
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba0a70 lp=0x1 ret=0
wndproc: in SendMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: out SendMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00 ret=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: def DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864470
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864470 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864bd0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864bd0 ret=0
wndproc: in SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x1503b3 ret=0
wndproc: in DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062 ret=0
wndproc: out DefWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x700062 ret=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0 ret=0
wndproc: out SetWindowPos 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340 ret=0
wndproc: in ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340
wndproc: in CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340
wndproc: out CallWindowProcW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340 ret=0
wndproc: out ShowWindow 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340 ret=0
wndproc: in DispatchMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0
wndproc: in BeginPaint 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa92434 lp=0
wndproc: out BeginPaint 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa92434 lp=0 ret=0x1
wndproc: out DispatchMessageW 0x7f9902c0 lid=176 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab90e00 lp=0
wndproc: out DispatchMessageW 0x7f9902bc lid=175 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab90e00 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd8d0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
```

#### 16.5.6 tquickedittoolbarpanel（TQuickEditToolbarPanel #1）、DPR 2、自身の lid 54

増分の wndproc 行は 505 件（全件、切り詰めなし）。input 行は 1 件。

input 行（この増分、改変なし）:

```text
input: WM_CONTEXTMENU 0x7f9900d8 1894,41 child=0x7f9900d8
```

wndproc 行（この増分、改変なし、順序どおり）:

```text
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2000001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac
wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEMOVE wp=0 lp=0x2900ac ret=0
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a865300
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a865300
wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 msg=0xb04b wp=0 lp=0x4a865300 ret=0
wndproc: in CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a864ef0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 msg=0xb04b wp=0 lp=0x4a864ef0 ret=0
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 msg=0xb04b wp=0 lp=0x4a864ae0 ret=0
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001
wndproc: out DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" style=0x56000000 ex=0x10000 parent=0x7f990038 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" style=0x56000000 ex=0x10000 parent=0x7f9900d0 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out CallWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEACTIVATE wp=0x7f990038 lp=0x2040001 ret=0x1
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_SETCURSOR wp=0x7f9900d8 lp=0x2040001 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac
wndproc: out DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONDOWN wp=0x2 lp=0x2900ac ret=0
wndproc: in input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766
wndproc: out input 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_NCHITTEST wp=0 lp=0x290766 ret=0x1
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_RBUTTONUP wp=0 lp=0x2900ac
wndproc: in DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_CONTEXTMENU wp=0x7f9900d8 lp=0x290766
wndproc: in CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: def DefWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640
wndproc: out CallWindowProcW 0x7f990044 lid=17 cls="TStepSeqForm" style=0x54000000 ex=0x10000 parent=0x7f990040 msg=0xb004 wp=0 lp=0x4ac33640 ret=0
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a864c50
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x81 wp=0 lp=0x4a864c50 ret=0x1
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a864ca0
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x83 wp=0 lp=0x4a864ca0 ret=0
wndproc: in CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a864c50
wndproc: out CreateWindowExW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x1 wp=0 lp=0x4a864c50 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0 ret=0x1
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x81 wp=0 lp=0x4a8647d0 ret=0x1
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a864820
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x83 wp=0 lp=0x4a864820 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0 ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x1 wp=0 lp=0x4a8647d0 ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: in CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out CreateWindowExW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x86000000 ex=0x10000 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba1a9c lp=0x1
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x30 wp=0x7fba1a9c lp=0x1 ret=0
wndproc: in SendMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: out SendMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x85 wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10000 parent=0 msg=0x46 wp=0 lp=0x4a864c00 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864c00 ret=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: def DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0xb03b wp=0 lp=0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864480 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864470
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864470 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0xdc00e6 ret=0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0x14a00ba ret=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864480 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864be0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864bd0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x83 wp=0 lp=0x4a864bd0 ret=0
wndproc: in SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766 ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x3 wp=0 lp=0x290766 ret=0
wndproc: in DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd ret=0
wndproc: out DefWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x5 wp=0 lp=0xe000bd ret=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0 ret=0
wndproc: out SetWindowPos 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x84000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864be0 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x18 wp=0x1 lp=0 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x46 wp=0 lp=0x4a864340 ret=0
wndproc: in ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340
wndproc: in CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340
wndproc: out CallWindowProcW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340 ret=0
wndproc: out ShowWindow 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x47 wp=0 lp=0x4a864340 ret=0
wndproc: in DispatchMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0
wndproc: in BeginPaint 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa92440 lp=0
wndproc: out BeginPaint 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0x14 wp=0x7fa92440 lp=0 ret=0x1
wndproc: out DispatchMessageW 0x7f9902cc lid=179 cls="TQuickPopupMenuWindow" style=0x94000000 ex=0x10008 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0x1
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0x1 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab91240 lp=0
wndproc: out DispatchMessageW 0x7f9902c8 lid=178 cls="TTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4ab91240 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0
wndproc: out DispatchMessageW 0x7f990018 lid=6 cls="TSharedAnimTimerWindow" style=0 ex=0 parent=0 msg=0x8ffc wp=0x4b7fd960 lp=0 ret=0
wndproc: in DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0
wndproc: out DispatchMessageW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 msg=0xf wp=0 lp=0 ret=0
```

### 16.6 確認できない

- 段 6（表示・描画・メッセージループ）は、この探針の記録に無い。
- ret=0x1（#4）と ret=0（#10）を返した分岐は、guest 側でトレースに出ないため確認できない。
- #1 の WM_RBUTTONUP と WM_CONTEXTMENU の戻り（out）は、この増分に出ていない（16.5 の `#1` の wndproc 行に無い）。ネストした呼び出しが戻らなかったのか、記録の限界なのかは区別できない。
- judge の bundle キー: この節の前提（`ss-build engine`）で `lift/crates/ss-interp/target/` が更新され、bundle キーの入力が変わった（14.5・15.4 と同じ構造）。judge の結果は CI のログを取っていないため確認できない。
- PR #3097 の Tier-1 E2E（regression-dpr2-2of3）の失敗は、抜粋に出た recent-persists と topbar-menu-value で、いずれも本探針ではない。本探針が regression の shard に入るかは確認していない。

### 16.7 結論（Attempt 19、1 行）

結論（Attempt 19）: 現在の HEAD（`fa022331`）では受け入れは通り（rows 2、accepted true、両 DPR の ok true、7 部品すべて found）、分岐は #4 が (c)（def 行なしに `ret=0x1` で戻り、親への転送も無い）、#10 が (a)（def 2 件とも親 lid 51（DPR 2 は 53）へ転送し、(b) ではない）。
