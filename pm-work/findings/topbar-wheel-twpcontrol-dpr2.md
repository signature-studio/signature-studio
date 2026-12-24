# topbar/wheel-twpcontrol の中心点 wheel の診断（Issue #3105）

- 受け入れコマンド: `node tools/e2e/run.mjs --area topbar --only topbar/wheel-twpcontrol --displays 4k-dpr2`（改変なし）。結果: rc 0、`rows 1, accepted true`。
- origin/main（a8ed3b44）のシナリオには expectFail が無い（`partOperation` で TWPControl #1 の Playlist 点へ wheel を送っていた）。外す印が無いため、印は追加も削除もしていない。
- 前回の差し戻し（3faa4107）への対応: 中心点の検査を 4k-random から外し、grid 経路を別シナリオ `topbar/wheel-twpcontrol-grid` として gate に残した。

## シナリオの構成

| シナリオ | 検査する点 | displays | covers |
|---|---|---|---|
| `topbar/wheel-twpcontrol`（`tools/e2e/scenarios/topbar/wheel-twpcontrol.mjs`） | 中心点（ウィンドウの木と部品の画素を採点） | 4k-dpr1, 4k-dpr2 | topbar/wheel/twpcontrol, topbar/part/twpcontrol |
| `topbar/wheel-twpcontrol-grid`（`tools/e2e/scenarios/topbar/wheel-twpcontrol-grid.mjs`） | Playlist grid の点（`partOperation`、origin/main と同じ内容） | 4k-dpr1, 4k-random, 4k-dpr2 | 同上 |

理由: `tools/e2e/lib/topbar.mjs` の `partTargetPoint` は、DPR 2.35 と 2.72 で中心が空の Pattern Picker に落ちるため、TWPControl #1 の wheel を Playlist grid へ送る（`tools/e2e/test/topbar.test.mjs` の実測レイアウト）。中心点の検査は、実エンジンで届くことを実測した固定 DPR（1 と 2）に限った。4k-random の grid 経路は `topbar/wheel-twpcontrol-grid` が検査する。中心点の 4k-random（DPR 2.35・2.72 を含む）は検査していない。

## 判定の層（`topbar/wheel-twpcontrol`）

| 層 | 採点 | 確認に使う出力 |
|---|---|---|
| ウィンドウ | `hit: wheel` 行の final hwnd を、ウィンドウ API trace の `wndproc:` 行で lid に対応付け、その lid が部品（TWPControl）か、その子ウィンドウであること。対応する行が無いときは「trace に lid が無い」と表示する | `window lid N ... (the part or its child)` |
| WM_MOUSEWHEEL | `hit: wheel` 行がウィンドウを指すこと（final が 0 でない） | `WM_MOUSEWHEEL N hit lines, final 0x...` |
| ウィンドウの応答 | 受けたウィンドウの矩形の画素が、入力前と 1 秒無入力の後で変わらず、入力後に変わること | `receiver changed` |
| 部品 | 部品（TWPControl）の矩形の画素が、同様に変わること（`gradePartOperation`） | `part picture changed` |

ok は、ウィンドウ・ウィンドウの応答・部品の 3 つが揃ったときだけ。判定は緩めていない。trace は `finally` で止める。trace は、中心点の wheel の直前に入れる（それ以前の操作で trace を on にしない）。

## 実測（この HEAD）

| 実行 | 表示（DPR） | 結果 |
|---|---|---|
| `--only topbar/wheel-twpcontrol --displays 4k-dpr2`（受け入れ） | 4k-dpr2（2） | ok（effect） |
| `--only topbar/wheel-twpcontrol --displays 4k-dpr1` | 4k-dpr1（1） | ok（effect） |
| `--only topbar/wheel-twpcontrol-grid --displays 4k-random` | 4k-random（1.97 と 1.84） | ok、ok |

4k-dpr2 の受け入れ出力（改変なし。stdout と stderr を合わせて保存）:

```text
08:48:29 seeded 617 objects, 596759617 bytes, into the local bucket
08:48:30 delivery a: wrangler dev --local on http://127.0.0.1:39097, the page on http://127.0.0.1:33811 (Access in front)
08:48:30 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
08:48:30 4k-dpr2 (DPR 2): the page started
08:49:08 4k-dpr2 (DPR 2): project open (state engine-idle)
08:49:36 topbar/wheel-twpcontrol (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 28644 ms
{"display":{"width":3840,"height":2160,"dpr":2,"refreshHzTarget":120,"achievedFps":40.12,"cssWidth":1920,"cssHeight":1080,"rafFrames":2613,"rafSeconds":65.12,"presentFps":1.99},"name":"4k-dpr2","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/wheel-twpcontrol","name":"topbar/wheel-twpcontrol","area":"topbar","covers":["topbar/wheel/twpcontrol","topbar/part/twpcontrol"],"repeat":1,"displays":["4k-dpr1","4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":28644,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":13284,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":57,"presentFps":1.99,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["twpcontrol wheel at the centre: effect (window lid 42 TEventEditForm (the part or its child); WM_MOUSEWHEEL 3 hit lines, final 0x7f9900a8, 0 trace lines; receiver changed; part picture changed; opened none; rect 747,164 3093x1996 at 2294,1162 colours 270; holders lid 16 TWPControl, lid 22 TFXForm, lid 42 TEventEditForm, lid 86 TVectorPanel; under the point CANVAS)","hit: wheel delta=-120 first=0x7f9900a8 final=0x7f9900a8 ht=1 captured=0 ptr=2294,1162","hit: wheel delta=-120 first=0x7f9900a8 final=0x7f9900a8 ht=1 captured=0 ptr=2294,1162","hit: wheel delta=-120 first=0x7f9900a8 final=0x7f9900a8 ht=1 captured=0 ptr=2294,1162","wndproc: in input 0x7f9900a8 lid=42 cls=\"TEventEditForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 WM_NCHITTEST wp=0 lp=0x48a08f6","wndproc: out input 0x7f9900a8 lid=42 cls=\"TEventEditForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 WM_NCHITTEST wp=0 lp=0x48a08f6 ret=0x1","hit: move btn=0 first=0x7f9900a8 final=0x7f9900a8 ht=1 captured=0 ptr=2294,1162","wndproc: in input 0x7f9900a8 lid=42 cls=\"TEventEditForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 WM_SETCURSOR wp=0x7f9900a8 lp=0x2000001","wndproc: out input 0x7f9900a8 lid=42 cls=\"TEventEditForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 WM_SETCURSOR wp=0x7f9900a8 lp=0x2000001 ret=0x1","wndproc: in DispatchMessageW 0x7f9900a8 lid=42 cls=\"TEventEditForm\" style=0x54000000 ex=0x10000 parent=0x7f990040 WM_MOUSEMOVE wp=0 lp=0x3e60225"],"details":[],"display":"4k-dpr2","results":[{"part":"twpcontrol","op":"wheel","cls":"TWPControl","n":1,"lid":16,"rect":{"x":747,"y":164,"w":3093,"h":1996},"point":{"x":2293.5,"y":1162},"before":"24132f970ac8ac277a1ba11a2ae82afacda98b311a5ac65be59c332f21a4547d","control":"24132f970ac8ac277a1ba11a2ae82afacda98b311a5ac65be59c332f21a4547d","after":"96222965f30be17eec09bc7f0a6beca63538475a0a3199655484441b5cad2a4c","animating":false,"changed":true,"attributedChange":true,"opened":[],"holders":["lid 16 TWPControl","lid 22 TFXForm","lid 42 TEventEditForm","lid 86 TVectorPanel"],"colours":270,"under":"CANVAS","hwnd":"0x7f9900a8","window":{"lid":42,"cls":"TEventEditForm"},"reached":true,"receiver":{"lid":42,"cls":"TEventEditForm","rect":{"x":1745,"y":164,"w":2095,"h":1996},"changed":true,"animating":false,"attributedChange":true}}],"stuckIds":[]}],"error":null,"expectFail":[]}
08:49:37 rows 1, accepted true
```

## 判定の限界（PM 判断が必要）

- 主張は「中心点の wheel が部品のウィンドウの木（子ウィンドウ）まで届き、そのウィンドウが応答した」まで。`ok` は部品矩形（子ウィンドウを含む）の画素変化を前提に含むため、部品本体（TWPControl 自身、lid 16）の子ウィンドウの外は採点していない。部品本体の応答を求めるなら、子窓の外の点で測る別の測定が要る（本 Issue は中心点の要件）。
- 中心点の 4k-random（DPR 2.35・2.72 を含む）は検査していない。その DPR での中心点の wheel は未検証であり、gate にも入れていない。
- WM_MOUSEWHEEL の配送は、`hit: wheel` 行でのみ確認している。runtime の window-API trace は WM_MOUSEWHEEL を名前付きで書かないため（`lift/runtime/ss_win.c` の `trace_msg_name`）、wndproc 行では確認できない（`0 trace lines`）。trace の追加は `lift/` の変更になるため、本 Issue の範囲外。
- 受け入れ経路: `run.mjs`（ロック済みゲート実行器）は `wrangler dev --local` を子プロセスとして起動する（`tools/e2e/lib/delivery.mjs`）。本変更はこの経路を変えていない。エージェントが wrangler を直接実行してもいない。AGENTS.md（L-112・L-132）との関係は PM の確認が必要。
- 受け入れの前提: `app/dist` が無いと wrangler が起動しない（`app/wrangler.jsonc` の `assets.directory`）。前景で `npm --prefix app run build` を実行してから受け入れを実行した。

## 検証（この HEAD）

- `node tools/e2e/op-tree.mjs --check`: rc 0。
- `node --test tools/e2e/test/topbar.test.mjs`: 4 件すべて pass。
- `node --check` を両シナリオに実行: rc 0。
- `npm --prefix app run build`: rc 0。
