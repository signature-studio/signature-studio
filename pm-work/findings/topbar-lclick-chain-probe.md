# トップバーの左クリックの連鎖（Issue #3149、#3111 の項目 7・8・12）

計測: `tools/e2e/scenarios/topbar/lclick-chain-probe.mjs`（4k-dpr1 と 4k-dpr2。既定のプロジェクトが開いた後の共有ページ、実マウスの左クリックだけ）。診断のみで、判定は入れていない。製品コード（`app/`・`lift/`）・既存シナリオ・`expectFail`・共通の基盤（`tools/e2e/lib/`・`tools/e2e/run.mjs`）は変えていない。
受け入れ: `node tools/e2e/run.mjs --only topbar/lclick-chain-probe`（終了の行 `rows 2, accepted true`、両行の `ok true`、エンジン `engine-idle`、エラー 0/0/0、stuck 0）。
基準の HEAD: `b5289ccd`（作業ブランチ `agent/issue-3149`）。右クリック側の記録は `pm-work/findings/rclick-quickedittoolbar-chain.md`（#2886）、画素の記録は `pm-work/findings/topbar-edit-toolbar-7-8-12-probe.md`（#3111）。

## 手順

- 部品: 項目 7・8・12 は `tquickedittoolbarpanel-7`・`-8`・`-12`（TQuickEditToolbarPanel の表示中の子の n 番目、`lib/topbar.mjs` の `findPart`）。`topbar/rclick-chain-probe` と同じ探索。
- 基準: 押下の直前にウィンドウの表を読み直し（`openLids`、新しいウィンドウの基準）、その後に trace を on にして押下する。
- 押下: 部品の矩形の中心に、実マウスの左ボタン（`guest.click`、CDP Input の mousePressed・mouseReleased）。押下から 1200 ms 待ち、エンジンログの増分を読み、新しいウィンドウを閉じる。
- 数える行（書式は着手前に `app/` と `lift/runtime/` を grep して確かめた）:
  - 入力（左ボタン）: **記録なし**。`lift/runtime/ss_input.c` が書く入力行は `input: WM_RBUTTONDOWN|WM_RBUTTONUP`（`note_rbutton`、1192〜1195 行）と `input: WM_CONTEXTMENU`、`input: WM_DISPLAYCHANGE` だけで、左ボタンの入力行は無い。`note_rbutton` の呼び出し（1277 行）も右ボタンの条件だけ。`app/src` にも入力行は無い。推測で数えず、この段は数えていない。
  - wndproc の in と out: `lift/runtime/ss_win.c` の `ss_win_trace_wndproc`（437 行）を `call_wndproc_body`（496・503 行）が呼ぶ。`WM_LBUTTONDOWN`（0x0201）と `WM_LBUTTONUP`（0x0202）は名前表（412・413 行）にあり、trace 中は in と out が出る。out の行は `ret=` を持つ。
  - 新しいウィンドウの段: `window-api: CreateWindowExW`（`ss_win.c` 1866 行）の行を `window-api: CreateWindow` の接頭辞で数え、押下後の表で新しく出たウィンドウを数えた。
- 判定はしない。`ok` は 3 部品が見つかり、エンジンが `engine-idle` のときだけ true。

## 結果

### 4k-dpr1（DPR 1）と 4k-dpr2（DPR 2）の表

入力 → wndproc の in → wndproc の out → 新しいウィンドウ の順。「部品」は部品自身の lid の行、「全体」は同じ段の全 wndproc 行（左ボタンの行だけ）。out の `ret` は括弧内。

| 表示 | 部品（lid） | 矩形・中心（guest px） | 入力 | wndproc の in（DOWN / UP） | wndproc の out（DOWN / UP、ret） | 新しいウィンドウ |
|---|---|---|---|---|---|---|
| 4k-dpr1 | #7（75） | 1033,0 156x41・1111,20.5 | 記録なし | 届いた（DOWN 部品 1 / 全体 1、UP 部品 1 / 全体 1） | 届いた（DOWN 部品 1 / 全体 1、ret=0。UP 部品 1 / 全体 1、ret=0） | 届かず（CreateWindow 0、新しいウィンドウ 0） |
| 4k-dpr1 | #8（76） | 301,0 196x41・399,20.5 | 記録なし | 届いた（DOWN 部品 1 / 全体 1、UP 部品 1 / 全体 1） | 届いた（DOWN 部品 1 / 全体 1、ret=0。UP 部品 1 / 全体 1、ret=0） | 届かず（CreateWindow 0、新しいウィンドウ 0） |
| 4k-dpr1 | #12（81） | 765,0 96x40・813,20 | 記録なし | 届いた（DOWN 部品 1 / 全体 1、UP 部品 1 / 全体 1） | 届いた（DOWN 部品 1 / 全体 1、ret=0。UP 部品 1 / 全体 1、ret=0） | 届かず（CreateWindow 0、新しいウィンドウ 0） |
| 4k-dpr2 | #7（75） | 2066,0 312x82・2222,41 | 記録なし | 届いた（DOWN 部品 1 / 全体 1、UP 部品 1 / 全体 1） | 届いた（DOWN 部品 1 / 全体 1、ret=0。UP 部品 1 / 全体 1、ret=0） | 届かず（CreateWindow 0、新しいウィンドウ 0） |
| 4k-dpr2 | #8（76） | 602,0 392x82・798,41 | 記録なし | 届いた（DOWN 部品 1 / 全体 1、UP 部品 1 / 全体 1） | 届いた（DOWN 部品 1 / 全体 1、ret=0。UP 部品 1 / 全体 1、ret=0） | 届かず（CreateWindow 0、新しいウィンドウ 0） |
| 4k-dpr2 | #12（81） | 1530,0 192x80・1626,40 | 記録なし | 届いた（DOWN 部品 1 / 全体 1、UP 部品 1 / 全体 1） | 届いた（DOWN 部品 1 / 全体 1、ret=0。UP 部品 1 / 全体 1、ret=0） | 届かず（CreateWindow 0、新しいウィンドウ 0） |

押下点（wndproc の lp から読んだ部品の client 座標、x,y）は、4k-dpr1 の #7 が 78,21、#8 が 98,21、#12 が 48,20、4k-dpr2 の #7 が 156,41、#8 が 196,41、#12 が 96,40。どれも部品の矩形の中心と一致した（y の 21 は中心 20.5 の丸め。この表の矩形は押下前に読んだ表による）。

### 届いた最後の段

6 段（2 表示 × 3 部品）すべて、届いた最後の段は wndproc の out（部品の lid、DOWN と UP の両方、ret=0）。新しいウィンドウの段は届かず。

## 読み取り（判定はしない）

- 左ボタンの DOWN と UP は、部品自身の wndproc（lid 75・76・81）に in と out が 1 回ずつ届いた。全体の左ボタン行の数は部品の行の数と同じで、ほかのウィンドウの wndproc には左ボタンの行が出ていない。
- 6 段のどれでも、押下の後 1200 ms に新しいウィンドウは現れず、CreateWindow の行も 0 だった。左クリックは、部品の wndproc まで届いた後で、ウィンドウを作る段までは届いていない。
- 「届いた」は、部品の wndproc の行が出たことだけを言う。部品がその入力で何をしたか（点灯・状態の切り替えなど）は、この探針は見ていない。#3111 の画素の記録では部品 8 のボックス内に押下後の変化（810 px）があったが、その変化とこの記録の対応は付けていない。
- 入力の段は「記録なし」。wndproc の in が部品の lid に出ているため、入力が部品の手前まで届いたと読めるが、これは推測であり、記録の段としては数えていない。

## 制約

- 入力の段は記録されない（`lift/runtime` に左ボタンの入力行が無い）。入力行を足すには製品コード（`lift/runtime/ss_input.c`）を変える必要があるため、この作業の範囲外。
- 1 回の押下を 1 回の実行で記録した（部品ごと、表示ごと）。再現の回数と、押下の順序の影響は確かめていない。
- 増分は、エンジンログが上限（50000 行）に達しない範囲で読んだ（`limited` は両表示とも false）。
- 実行の前に、作業者の環境で `npm --prefix app run build`（`app/dist`）、`lift/target/release/ss-build engine`、`lift/target/release/ss-build bundle` を実行して、E2E の配信元を作った。これは前提の準備であり、記録ではない。生成物（`app/dist`・`lift/out-app/`）は `.gitignore` の対象で、コミットしていない。
- out の `ret=0` の意味（部品が処理したかどうか）は、この探針では解釈していない。

## 実行の出力（改変なし）

端末に出た順のまま（標準エラーと標準出力の区別はない）。

```text
12:29:13 seeded 620 objects, 611037689 bytes, into the local bucket
12:29:14 delivery a: wrangler dev --local on http://127.0.0.1:41715, the page on http://127.0.0.1:36949 (Access in front)
12:29:14 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
12:29:15 4k-dpr1 (DPR 1): the page started
12:29:56 4k-dpr1 (DPR 1): project open (state engine-idle)
12:30:25 topbar/lclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 28938 ms
{"display":{"width":3840,"height":2160,"dpr":1,"refreshHzTarget":120,"achievedFps":32.2,"cssWidth":3840,"cssHeight":2160,"rafFrames":2223,"rafSeconds":69.03,"presentFps":2.25},"name":"4k-dpr1","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/lclick-chain-probe","name":"topbar/lclick-chain-probe","area":"topbar","covers":[],"repeat":1,"displays":["4k-dpr1","4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":28938,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":13780,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":65,"presentFps":2.25,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["tquickedittoolbarpanel-7 (TQuickEditToolbarPanel #7): input: no left-button line in lift/runtime; WM_LBUTTONDOWN in 1 out 1 (own lid 75: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); lines received 70","tquickedittoolbarpanel-8 (TQuickEditToolbarPanel #8): input: no left-button line in lift/runtime; WM_LBUTTONDOWN in 1 out 1 (own lid 76: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); lines received 83","tquickedittoolbarpanel-12 (TQuickEditToolbarPanel #12): input: no left-button line in lift/runtime; WM_LBUTTONDOWN in 1 out 1 (own lid 81: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); lines received 75"],"details":[],"display":"4k-dpr1","results":[{"part":"tquickedittoolbarpanel-7","found":true,"lid":75,"cls":"TQuickEditToolbarPanel","n":7,"rect":{"x":1033,"y":0,"w":156,"h":41},"centre":{"x":1111,"y":20.5},"dpr":1,"counts":{"input":null,"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0},"opened":[],"leftOpen":0,"log":{"from":4219,"to":4289,"received":70,"limited":false,"lines":4},"wndproc":["wndproc: in DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x15004e","wndproc: out DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x15004e ret=0","wndproc: in DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x15004e","wndproc: out DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x15004e ret=0"],"createWindow":[]},{"part":"tquickedittoolbarpanel-8","found":true,"lid":76,"cls":"TQuickEditToolbarPanel","n":8,"rect":{"x":301,"y":0,"w":196,"h":41},"centre":{"x":399,"y":20.5},"dpr":1,"counts":{"input":null,"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0},"opened":[],"leftOpen":0,"log":{"from":4294,"to":4377,"received":83,"limited":false,"lines":4},"wndproc":["wndproc: in DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x150062","wndproc: out DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x150062 ret=0","wndproc: in DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x150062","wndproc: out DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x150062 ret=0"],"createWindow":[]},{"part":"tquickedittoolbarpanel-12","found":true,"lid":81,"cls":"TQuickEditToolbarPanel","n":12,"rect":{"x":765,"y":0,"w":96,"h":40},"centre":{"x":813,"y":20},"dpr":1,"counts":{"input":null,"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0},"opened":[],"leftOpen":0,"log":{"from":4382,"to":4457,"received":75,"limited":false,"lines":4},"wndproc":["wndproc: in DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x140030","wndproc: out DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONDOWN wp=0x1 lp=0x140030 ret=0","wndproc: in DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x140030","wndproc: out DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900cc WM_LBUTTONUP wp=0 lp=0x140030 ret=0"],"createWindow":[]}],"stuckIds":[]}],"error":null,"expectFail":[]}
12:30:25 4k-dpr2 (DPR 2): the page started
12:31:03 4k-dpr2 (DPR 2): project open (state engine-idle)
12:31:33 topbar/lclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 29723 ms
{"display":{"width":3840,"height":2160,"dpr":2,"refreshHzTarget":120,"achievedFps":36.64,"cssWidth":1920,"cssHeight":1080,"rafFrames":2426,"rafSeconds":66.22,"presentFps":2.32},"name":"4k-dpr2","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/lclick-chain-probe","name":"topbar/lclick-chain-probe","area":"topbar","covers":[],"repeat":1,"displays":["4k-dpr1","4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":29723,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":12810,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":69,"presentFps":2.32,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["tquickedittoolbarpanel-7 (TQuickEditToolbarPanel #7): input: no left-button line in lift/runtime; WM_LBUTTONDOWN in 1 out 1 (own lid 75: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); lines received 70","tquickedittoolbarpanel-8 (TQuickEditToolbarPanel #8): input: no left-button line in lift/runtime; WM_LBUTTONDOWN in 1 out 1 (own lid 76: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); lines received 83","tquickedittoolbarpanel-12 (TQuickEditToolbarPanel #12): input: no left-button line in lift/runtime; WM_LBUTTONDOWN in 1 out 1 (own lid 81: in 1 out 1); WM_LBUTTONUP in 1 out 1 (own lid: in 1 out 1); CreateWindow 0; new windows 0 (none); lines received 75"],"details":[],"display":"4k-dpr2","results":[{"part":"tquickedittoolbarpanel-7","found":true,"lid":75,"cls":"TQuickEditToolbarPanel","n":7,"rect":{"x":2066,"y":0,"w":312,"h":82},"centre":{"x":2222,"y":41},"dpr":2,"counts":{"input":null,"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0},"opened":[],"leftOpen":0,"log":{"from":4232,"to":4302,"received":70,"limited":false,"lines":4},"wndproc":["wndproc: in DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x29009c","wndproc: out DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x29009c ret=0","wndproc: in DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x29009c","wndproc: out DispatchMessageW 0x7f99012c lid=75 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x29009c ret=0"],"createWindow":[]},{"part":"tquickedittoolbarpanel-8","found":true,"lid":76,"cls":"TQuickEditToolbarPanel","n":8,"rect":{"x":602,"y":0,"w":392,"h":82},"centre":{"x":798,"y":41},"dpr":2,"counts":{"input":null,"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0},"opened":[],"leftOpen":0,"log":{"from":4307,"to":4390,"received":83,"limited":false,"lines":4},"wndproc":["wndproc: in DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x2900c4","wndproc: out DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x2900c4 ret=0","wndproc: in DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x2900c4","wndproc: out DispatchMessageW 0x7f990130 lid=76 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x2900c4 ret=0"],"createWindow":[]},{"part":"tquickedittoolbarpanel-12","found":true,"lid":81,"cls":"TQuickEditToolbarPanel","n":12,"rect":{"x":1530,"y":0,"w":192,"h":80},"centre":{"x":1626,"y":40},"dpr":2,"counts":{"input":null,"down":{"in":1,"out":1,"partIn":1,"partOut":1},"up":{"in":1,"out":1,"partIn":1,"partOut":1},"createWindow":0},"opened":[],"leftOpen":0,"log":{"from":4395,"to":4470,"received":75,"limited":false,"lines":4},"wndproc":["wndproc: in DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x280060","wndproc: out DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONDOWN wp=0x1 lp=0x280060 ret=0","wndproc: in DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x280060","wndproc: out DispatchMessageW 0x7f990144 lid=81 cls=\"TQuickEditToolbarPanel\" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_LBUTTONUP wp=0 lp=0x280060 ret=0"],"createWindow":[]}],"stuckIds":[]}],"error":null,"expectFail":[]}
12:31:33 rows 2, accepted true
```

## 追記（Issue #3187）: 左ボタンの押下区間の内訳

#3149 の記録では、押下後の trace が途中で切れていた（window-api の行と、UP の wndproc の中の他のメッセージの行を捨てていた）。この追記では、探針の抽出を広げ、押下の区間の行を名前ごとに数えた。判定は入れていない。`ok` の条件（3 部品の発見と `engine-idle`）、既存シナリオ、`expectFail`、`covers`、製品コード（`app/`・`lift/`）は変えていない。作業の基点の HEAD は `82e55606`。

### 数え方の変更

- 増分: `window.__app.engineLogSince(押下前の受信行数)` で押下後の行を読む（従来は TRACE の正規表現で行を絞っていた）。`lost` は、ログの上限で page が保持しなくなった行数（この実行ではどちらの表示も 0）。
- 区間: 部品自身の `WM_LBUTTONDOWN` の in 行から、部品自身の `WM_LBUTTONUP` の out 行まで（両端を含む）。UP の out が増分に無ければ増分の末尾まで（この実行では 6 回とも UP の out が増分にあった）。
- 区間の行を次の 3 つに分けて数える。window-api は行頭の `window-api: <名前>` の名前ごと。wndproc は `メッセージ名 phase lid=<lid>` ごと（名前の無いメッセージは `msg=0x...`）。その他は行頭の語ごと。
- 区間の後の行は、行数（`after`）だけを数える。
- 出力: 名前ごとの数を、1 行 400 文字以内の行に分けて `log` へ出す（作業者ログは 1 行 2000 文字で切られる）。

### 結果（この実行の出力から）

区間の wndproc の内訳（表 A）は、キーを最初に出た順に並べた。同じ行のキーの数は、区間の中で出た行の数。

| 表示 | 部品（lid） | 区間の行数 | 区間の後の行数 | window-api（名前 数） | wndproc（項目） | その他 | 受信行数 |
|---|---|---|---|---|---|---|---|
| 4k-dpr1 | #7（75） | 19 | 1 | ReleaseCapture 2、SetCapture 1、GetPropW 2 | 11 項目（表 A-1） | hit 1 | 70 |
| 4k-dpr1 | #8（76） | 22 | 6 | ReleaseCapture 2、SetCapture 1、GetCursorPos 1、GetPropW 2 | 13 項目（表 A-2） | hit 1 | 83 |
| 4k-dpr1 | #12（81） | 19 | 1 | ReleaseCapture 2、SetCapture 1、GetPropW 2 | 11 項目（表 A-1 の lid を 81 に読む） | hit 1 | 75 |
| 4k-dpr2 | #7（75） | 19 | 1 | ReleaseCapture 2、SetCapture 1、GetPropW 2 | 11 項目（表 A-1） | hit 1 | 69 |
| 4k-dpr2 | #8（76） | 22 | 6 | ReleaseCapture 2、SetCapture 1、GetCursorPos 1、GetPropW 2 | 13 項目（表 A-2） | hit 1 | 83 |
| 4k-dpr2 | #12（81） | 19 | 1 | ReleaseCapture 2、SetCapture 1、GetPropW 2 | 11 項目（表 A-1 の lid を 81 に読む） | hit 1 | 75 |

表 A-1（#7 は lid 75、#12 は lid 81。両表示で同じ）:

- `WM_LBUTTONDOWN in` 1、`msg=0xb004 in lid=17` 1、`msg=0xb004 def lid=17` 1、`msg=0xb004 out lid=17` 1、`WM_LBUTTONDOWN def` 1、`WM_LBUTTONDOWN out` 1、`WM_LBUTTONUP in` 1、`WM_CAPTURECHANGED in` 2、`WM_CAPTURECHANGED out` 2、`WM_LBUTTONUP def` 1、`WM_LBUTTONUP out` 1（いずれも部品の lid）

表 A-2（#8、lid 76。両表示で同じ）:

- 表 A-1 の 11 項目（lid を 76 に読む）に加え、`msg=0xb03f in lid=5` 1、`msg=0xb03f out lid=5` 1（lid 5 は部品の lid ではない）。計 13 項目。

### 読み取り（判定はしない）

- 両表示で、各部品の window-api と wndproc の内訳は一致した。区間の行数は 6 回とも同じ（19・22・19）。受信行数は #7 だけ表示ごとに違った（70 と 69）。
- 区間の中に、部品自身の `WM_LBUTTONDOWN` と `WM_LBUTTONUP` の in と out がそれぞれ 1 回ずつあった（表 A の部品の lid の行）。UP の out は増分にあり、区間は閉じていた。
- 区間の中の window-api は、`SetCapture` が 1、`ReleaseCapture` が 2。部品の wndproc には `WM_CAPTURECHANGED` が in と out で各 2 回届いた。どの呼び出しがどの行を出したかは、この数からは言わない。
- 名前の無いメッセージ（`msg=0xb004` は 3 部品すべての区間に lid 17 で、`msg=0xb03f` は #8 だけ lid 5 で出た）。名前表に無いため、この探針は意味を付けていない。
- 区間の後の行は 1・6・1 行で、その名前は数えていない。新しいウィンドウは 0、`CreateWindow` の行は 0（#3149 の記録と同じ）。
- その他の行は、各部品の区間に `hit` が 1 行あるだけ。左ボタンの入力行は、この探針でも記録されない（`lift/runtime` に無い）。

### 制約

- 押下は部品ごと・表示ごとに 1 回だけ（#3149 と同じ）。再現の回数と押下の順序の影響は確かめていない。
- 区間の中の行の順序は、キーの最初の出現順だけを示す。`WM_CAPTURECHANGED` が ReleaseCapture のどちらの呼び出しの後に出たかは、この数からは分からない。
- 区間の後の行の名前、`lid 17` と `lid 5` の window の正体は、この探針では見ていない。

### 実行

実行の前に、作業者の環境で `npm --prefix app run build`（`app/dist`）を行った（`lift/out-app/bundle` は既存のものを使った。`lift/crates/` は変えていない）。実行は `node tools/e2e/run.mjs --only topbar/lclick-chain-probe`。

#### 実行の出力（改変なし、JSON 行 2 本を除く）

JSON 行（表示ごとの結果、各 9 KB 前後）は省略した。その中の `results` の数は上の表と一致する。

```text
20:16:29 seeded 626 objects, 623077604 bytes, into the local bucket
20:16:30 delivery a: wrangler dev --local on http://127.0.0.1:45813, the page on http://127.0.0.1:38337 (Access in front)
20:16:30 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
20:16:33 4k-dpr1 (DPR 1): the page started
20:17:02 4k-dpr1 (DPR 1): project open (state engine-idle)
20:17:16   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 1, lid 75): interval 19 lines (UP out in the increment; 1 lines after it); lines received 70
20:17:16   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 1, lid 75) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2
20:17:16   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 1, lid 75) wndproc: WM_LBUTTONDOWN in lid=75 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=75 1, WM_LBUTTONDOWN out lid=75 1, WM_LBUTTONUP in lid=75 1, WM_CAPTURECHANGED in lid=75 2, WM_CAPTURECHANGED out lid=75 2, WM_LBUTTONUP def lid=75 1, WM_LBUTTONUP out lid=75 1
20:17:16   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 1, lid 75) other: hit 1
20:17:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 1, lid 76): interval 22 lines (UP out in the increment; 6 lines after it); lines received 83
20:17:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 1, lid 76) window-api: ReleaseCapture 2, SetCapture 1, GetCursorPos 1, GetPropW 2
20:17:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 1, lid 76) wndproc: WM_LBUTTONDOWN in lid=76 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=76 1, WM_LBUTTONDOWN out lid=76 1, WM_LBUTTONUP in lid=76 1, WM_CAPTURECHANGED in lid=76 2, WM_CAPTURECHANGED out lid=76 2, msg=0xb03f in lid=5 1, msg=0xb03f out lid=5 1, WM_LBUTTONUP def lid=76 1, WM_LBUTTONUP out lid=76 1
20:17:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 1, lid 76) other: hit 1
20:17:27   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 1, lid 81): interval 19 lines (UP out in the increment; 1 lines after it); lines received 75
20:17:27   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 1, lid 81) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2
20:17:27   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 1, lid 81) wndproc: WM_LBUTTONDOWN in lid=81 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=81 1, WM_LBUTTONDOWN out lid=81 1, WM_LBUTTONUP in lid=81 1, WM_CAPTURECHANGED in lid=81 2, WM_CAPTURECHANGED out lid=81 2, WM_LBUTTONUP def lid=81 1, WM_LBUTTONUP out lid=81 1
20:17:27   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 1, lid 81) other: hit 1
20:17:27 topbar/lclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 24279 ms
20:17:27 4k-dpr2 (DPR 2): the page started
20:17:57 4k-dpr2 (DPR 2): project open (state engine-idle)
20:18:10   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 2, lid 75): interval 19 lines (UP out in the increment; 1 lines after it); lines received 69
20:18:10   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 2, lid 75) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2
20:18:10   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 2, lid 75) wndproc: WM_LBUTTONDOWN in lid=75 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=75 1, WM_LBUTTONDOWN out lid=75 1, WM_LBUTTONUP in lid=75 1, WM_CAPTURECHANGED in lid=75 2, WM_CAPTURECHANGED out lid=75 2, WM_LBUTTONUP def lid=75 1, WM_LBUTTONUP out lid=75 1
20:18:10   topbar/lclick-chain-probe: tquickedittoolbarpanel-7 (DPR 2, lid 75) other: hit 1
20:18:15   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 2, lid 76): interval 22 lines (UP out in the increment; 6 lines after it); lines received 83
20:18:15   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 2, lid 76) window-api: ReleaseCapture 2, SetCapture 1, GetCursorPos 1, GetPropW 2
20:18:15   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 2, lid 76) wndproc: WM_LBUTTONDOWN in lid=76 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=76 1, WM_LBUTTONDOWN out lid=76 1, WM_LBUTTONUP in lid=76 1, WM_CAPTURECHANGED in lid=76 2, WM_CAPTURECHANGED out lid=76 2, msg=0xb03f in lid=5 1, msg=0xb03f out lid=5 1, WM_LBUTTONUP def lid=76 1, WM_LBUTTONUP out lid=76 1
20:18:15   topbar/lclick-chain-probe: tquickedittoolbarpanel-8 (DPR 2, lid 76) other: hit 1
20:18:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 2, lid 81): interval 19 lines (UP out in the increment; 1 lines after it); lines received 75
20:18:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 2, lid 81) window-api: ReleaseCapture 2, SetCapture 1, GetPropW 2
20:18:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 2, lid 81) wndproc: WM_LBUTTONDOWN in lid=81 1, msg=0xb004 in lid=17 1, msg=0xb004 def lid=17 1, msg=0xb004 out lid=17 1, WM_LBUTTONDOWN def lid=81 1, WM_LBUTTONDOWN out lid=81 1, WM_LBUTTONUP in lid=81 1, WM_CAPTURECHANGED in lid=81 2, WM_CAPTURECHANGED out lid=81 2, WM_LBUTTONUP def lid=81 1, WM_LBUTTONUP out lid=81 1
20:18:21   topbar/lclick-chain-probe: tquickedittoolbarpanel-12 (DPR 2, lid 81) other: hit 1
20:18:21 topbar/lclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 23880 ms
20:18:21 rows 2, accepted true
```
