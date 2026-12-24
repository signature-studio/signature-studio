# topbar/wheel-tquickedittoolbar（4k-dpr2）の届き先の追跡（Issue #3160、Attempt 4）

## 結論

- 中心点の wheel（TQuickEditToolBar #1 = lid 53、矩形 `0,0 3839x82`、操作点 `1919.5,41`）は、ウィンドウ `0x7f9900d8`（lid 54、TQuickEditToolbarPanel、`1722,0 344x82`）まで届く。その後、ゲストは wheel に応じた処理をせず、`DefWindowProcW` で親（lid 53 → 52 → 14）へ渡し、戻り値 0 で終わる。
- 製品側（ランタイム）の欠陥は確認できなかった。届き先・量・座標（`wp=0xff880000` = −120、`lp=0x280780` = (1920, 40)）は正しく、`WindowFromPoint` の答えも正しい。製品コードは変更していない。
- 同じ DPR 2 で効果が出る部品（`wheel-tquickedittoolbarpanel-3`）は、同じ経路で画素が変わる。よって経路そのものは機能しており、中心点のウィンドウ（lid 54）に wheel を扱う処理が無い、と判断する。
- Issue #3160 の要件 1（中心点で値・画素が変わる）と要件 3（`expectFail` を外す）は、製品の修正では満たせない。`expectFail: 'new'` は残した。
- 要件 1 を満たすには、対象を中心点から wheel に反応する区域へ変えるか、TQuickEditToolBar #1 に wheel の仕様があるかを確かめる必要がある。どちらも Issue 範囲の外（仕様判断）なので、PM の判断を求める。

## 今回の確認（現在の HEAD、製品コードは変更なし）

実行環境: `lift/out-app/bundle` が無かったため、`lift/target/release/ss-build engine`（PATH に `$RUNNER_TEMP/wasm-tc/bin`、38.7 s）と `ss-build bundle`（4 分 18 秒）を実行し、`npm run build --prefix app` を行った。

受け入れコマンドの出力（JSON 行を除く、改変なし）:

```text
17:51:08 seeded 626 objects, 623078729 bytes, into the local bucket
17:51:10 delivery a: wrangler dev --local on http://127.0.0.1:34153, the page on http://127.0.0.1:34871 (Access in front)
17:51:10 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
17:51:10 4k-dpr2 (DPR 2): the page started
17:51:47 4k-dpr2 (DPR 2): project open (state engine-idle)
17:52:46 topbar/wheel-tquickedittoolbar (4k-dpr2, DPR 2): ok false, engine engine-idle, errors 0/0/0, stuck 0, 59671 ms
17:52:47 rows 1, accepted true
```

シナリオの注記（`notes`）:

- `tquickedittoolbar wheel by areas: no effect in the still areas; areas 120 of 64x41: still 117, moving 3, under a new window 0; still and changed and returned 0, still and changed not returned 0, moving and changed 0; rect 0,0 3839x82 at 1920,41 dpr 2; opened none`
- `hit: wheel delta=-120 first=0x7f9900d8 final=0x7f9900d8 ht=1 captured=0 ptr=1920,40`（順 3 ノッチ・逆 3 ノッチとも同じ）

判定: `ok false`。静止している 117 区域のどれも、wheel で変わっていない。`accepted true` は `expectFail` の印による受理であり、効果の確認ではない。

## wheel の経路（一時的な探針の出力。探針は削除済み）

ウィンドウに届いた 1 ノッチ（`-120`、`ptr=1920,40`）以降の、ゲストのウィンドウ API とウィンドウプロシージャのトレース（抜粋、改変なし）:

```text
hit: wheel delta=-120 first=0x7f9900d8 final=0x7f9900d8 ht=1 captured=0 ptr=1920,40
wndproc: in DispatchMessageW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" style=0x56000000 ex=0x10000 parent=0x7f9900d4 WM_MOUSEWHEEL wp=0xff880000 lp=0x280780
window-api: WindowFromPoint 1920,40 -> 0x7f9900d8
window-api: GetPropW 0x7f9900d8 "atom=0xc001" -> 0x4ab74a80
wndproc: def DefWindowProcW 0x7f9900d8 lid=54 cls="TQuickEditToolbarPanel" ... WM_MOUSEWHEEL wp=0xff880000 lp=0x280780
wndproc: in DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" ... WM_MOUSEWHEEL wp=0xff880000 lp=0x280780
window-api: WindowFromPoint 1920,40 -> 0x7f9900d8
window-api: GetPropW 0x7f9900d8 "atom=0xc001" -> 0x4ab74a80
wndproc: in CallWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" ... WM_MOUSEWHEEL
wndproc: def DefWindowProcW 0x7f9900d4 lid=53 cls="TQuickEditToolBar" ... WM_MOUSEWHEEL
wndproc: in DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" ... WM_MOUSEWHEEL
window-api: WindowFromPoint 1920,40 -> 0x7f9900d8
window-api: GetPropW 0x7f9900d8 "atom=0xc001" -> 0x4ab74a80
wndproc: in CallWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" ... WM_MOUSEWHEEL
wndproc: def DefWindowProcW 0x7f9900d0 lid=52 cls="TQuickControlBar" ... WM_MOUSEWHEEL
wndproc: in DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" style=0x94030000 ex=0x50000 parent=0 WM_MOUSEWHEEL
window-api: WindowFromPoint 1920,40 -> 0x7f9900d8
window-api: GetPropW 0x7f9900d8 "atom=0xc001" -> 0x4ab74a80
wndproc: in CallWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" ... WM_MOUSEWHEEL
wndproc: def DefWindowProcW 0x7f990038 lid=14 cls="TFruityLoopsMainForm" ... WM_MOUSEWHEEL
wndproc: out CallWindowProcW 0x7f990038 lid=14 ... WM_MOUSEWHEEL ret=0
wndproc: out DefWindowProcW 0x7f990038 lid=14 ... WM_MOUSEWHEEL ret=0
wndproc: out CallWindowProcW 0x7f9900d0 lid=52 ... WM_MOUSEWHEEL ret=0
wndproc: out DefWindowProcW 0x7f9900d0 lid=52 ... WM_MOUSEWHEEL ret=0
wndproc: out CallWindowProcW 0x7f9900d4 lid=53 ... WM_MOUSEWHEEL ret=0
wndproc: out DefWindowProcW 0x7f9900d4 lid=53 ... WM_MOUSEWHEEL ret=0
wndproc: out DispatchMessageW 0x7f9900d8 lid=54 ... WM_MOUSEWHEEL ret=0
```

読み取り:

- ウィンドウ API は `WindowFromPoint` と `GetPropW` だけで、再描画（`InvalidateRect` など）や文字列・値の変更は呼ばれていない。wheel による状態変化は起きていない。
- 届き先のウィンドウ（`0x7f9900d8`）は lid 54 と一致した（前回の記録では推定だった対応が、この行で確かめられた）。
- `DefWindowProcW` は、Win32 の仕様どおり WM_MOUSEWHEEL を親へ渡す（`lift/runtime/ss_input.c` の `SS_WM_MOUSEWHEEL` の既定処理、`lift/runtime/ss_win.c` の `DefWindowProc` 経路）。

## 陽性対照（同じ経路で効果が出る部品）

`topbar/wheel-tquickedittoolbarpanel-3`（4k-dpr2、受け入れコマンドを `--only` で指定して実行）:

- `ok true`、`accepted true`。notes: `tquickedittoolbarpanel-3 wheel: effect (picture changed; opened none; menu none; rect 1064,82 184x82 at 1156,123 colours 160; under the point CANVAS)`
- hit: `hit: wheel delta=-120 first=0x7f99011c final=0x7f99011c ht=1 captured=0 ptr=1156,122`（3 ノッチ）

同じ wheel の経路（届き先のウィンドウの配送、量、座標）で、画素が変わる部品がある。違いは届き先のウィンドウの処理（ゲストの wheel 処理の有無）であり、ランタイムの経路ではない。

## 判断の根拠と限界

確認できたこと:

- 届き先・量・座標はランタイムで正しい。`WindowFromPoint` の答えも一致する。
- 中心点のウィンドウから親 3 段まで、ゲストは wheel を処理せず既定処理で親へ渡す。どの段も再描画や状態変化のウィンドウ API を呼ばない。
- 陽性対照では、同じ経路で画素が変わる。

確認できていないこと:

- VCL（ゲスト内の GUI フレームワーク）が、制御への `CM_MOUSEWHEEL` の配送をウィンドウ API なしで行うかどうか。トレースは Windows のウィンドウ API だけを記録するため、ゲスト内部の処理は見えない。「wheel を扱う処理が無い」は、ウィンドウ API が何も呼ばれないことからの推定である。
- lid 54 がゲストの仕様上 wheel に反応すべき制御かどうか。FL の実機での挙動は、この環境では確認できない。
- DPR 1 での同じ探針は、今回は未実施。前回の記録では DPR 1 の中心点も効果 0（lid 82）だった。

## 次の一手（PM 判断）

1. 要件 1 の対象を見直す。中心点（lid 54）は wheel に反応しない区域とみなし、wheel に反応する区域（例: 陽性対照の TQuickEditToolbarPanel #3 の位置、TQuickEditToolBar #2 の行）を対象にするか決める。
2. 中心点（lid 54）が wheel に反応すべきかを、FL の仕様・実機の挙動で確かめる。反応すべきなら、ゲストの処理が呼ばれない理由（制御の有効状態、ハンドラの登録）を別 Issue で調べる。反応しないなら、`expectFail` の印は残す。

## Attempt 6（Issue #3160）: 上段の子ウィンドウと、同じ行の部品

- 製品の変更は `lift/runtime/ss_win.c` の `WM_MOUSEWHEEL` の名称（ウィンドウ API のトレース表示だけ）。wheel の配送と処理は `origin/main` と同じで、判定も変えない。
- 中心点 `(1920,40)` は、TQuickEditToolBar #1（lid 53）の子ウィンドウ TQuickEditToolbarPanel（lid 54、`1722,0 344x82`）に含まれる。上段は子ウィンドウの並びで埋まっている（`tools/e2e/diag/topbar-wheel-dpr2.tsv` のウィンドウの記録: lid 78 `2,0 600x82`、lid 77 `994,0 272x82`、lid 81 `1530,0 192x80`、lid 54 `1722,0 344x82`、lid 75 `2066,0 312x82`）。
- 届き先は子ウィンドウで、Win32 の規則どおり（wheel はカーソル下のウィンドウへ届き、既定処理で親へ渡る）。今回の受け入れ実行でも、順方向 3 ノッチ・逆方向 3 ノッチとも `first=0x7f9900d8 final=0x7f9900d8 ht=1 ptr=1920,40` だった（ウィンドウ 0x7f9900d8 = lid 54 は、前回までの記録と同じ対応と見なす）。
- 同じ DPR 2 の記録で、上段の子ウィンドウ lid 54、77、78、81 はいずれも効果が無い（verdict `no effect`、picture `unchanged`）。上段の lid 75（`tquickedittoolbarpanel-7`、`2066,0 312x82`）は verdict `effect` だが、picture の注記は `changed (moves by itself)` で、自走との区別は未確認（自走と矛盾する記録のため、効果とは見なさない）。下段の `tquickedittoolbarpanel-3`（lid 71、`1064,82 184x82`）は picture が変わり、効果が出ている。
- 判断: ランタイムの配送（`hit_walk`、`WindowFromPoint`、`DefWindowProc` による親への転送）に欠陥は確認できなかった。上段の子ウィンドウが wheel を値の変化に結びつけないことは、ゲスト（VCL）の内部の処理であり、ウィンドウ API のトレースには現れない。ゲストの処理の確認と、中心点を対象とする要件の見直しは、本 Issue の範囲外（PM 判断）。
- 要件 1 と要件 3 は満たしていない。`expectFail: 'new'` は残した。
- 受け入れコマンドの結果（4k-dpr2、DPR 2、終了コード 0）: `ok false`、`accepted true`（印による受理）。注記は `no effect in the still areas`（静止 116、自走 4、静止かつ変化 0、覆われた区域 0）。hit は 6 行（順 3・逆 3）とも `first=0x7f9900d8 final=0x7f9900d8 ht=1 captured=0 ptr=1920,40`。
- PM への提案: (a) 要件 1 の対象を、中心点（子ウィンドウ lid 54 の上）から、子ウィンドウに覆われていない区域、または効果の出る下段の部品へ変えるかを決める（覆われていない区域の有無は、この記録からは分からない）。(b) 上段の子ウィンドウが FL 実機で wheel に反応するかを確かめる。反応するなら、ゲストの処理を別 Issue で調べる。

実行環境（Attempt 6）: 開始時に `lift/out-app/bundle` がなかった。`ss-build engine`（`PATH` に `$RUNNER_TEMP/wasm-tc/bin`、39.6 s）、`ss-build bundle`（9.3 s）、`npm --prefix app run build` を行ってから、受け入れコマンドを変更せずに実行した。

---

## Attempt 9（Issue #3160）: 現在の HEAD での再確認と、未解決の範囲

- 対象: `b30f0cc2`（`77b6228e` を含む）。`lift/crates/` は変更していない。`lift/out-app/bundle` が無かったため、`ss-build engine`（rc 0、37.7 s）、`ss-build bundle`（rc 0）、`npm run build --prefix app`（rc 0）を手元で行った。
- 受け入れコマンドの出力（JSON 行を除く、改変なし）:

```text
19:55:19 seeded 626 objects, 623077657 bytes, into the local bucket
19:55:20 delivery a: wrangler dev --local on http://127.0.0.1:37035, the page on http://127.0.0.1:39051 (Access in front)
19:55:20 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
19:55:22 4k-dpr2 (DPR 2): the page started
19:55:58 4k-dpr2 (DPR 2): project open (state engine-idle)
19:56:56 topbar/wheel-tquickedittoolbar (4k-dpr2, DPR 2): ok false, engine engine-idle, errors 0/0/0, stuck 0, 57852 ms
19:56:56 rows 1, accepted true
```

- 判定: `ok false`。`accepted true` は `expectFail: 'new'` の印による受理で、効果の確認ではない。終了コードは 0 だが、要件 1 は満たしていない。
- 注記（抜粋）: `no effect in the still areas; areas 120 of 64x41: still 117, moving 3, under a new window 0; still and changed and returned 0, still and changed not returned 0, moving and changed 0`。wheel は順・逆とも `first=final=0x7f9900d8 ht=1`（delta −120 と 120 を各 3 ノッチ）。

### 製品側の確認（コードの読み取り）

- 配送: `lift/runtime/ss_input.c` の `translate_wheel`（881 行付近）は、`wParam` に delta、`lParam` に画面座標（`lparam_xy(e->x, e->y)`）を入れる。WM_MOUSEWHEEL の仕様（画面座標）と一致する。届き先・量・座標はトレースで確認済み。
- 既定処理: `lift/runtime/ss_input.c` の `SS_WM_MOUSEWHEEL`（1354 行付近）は親へ転送する。仕様どおり。
- 座標変換と探索: `lift/runtime/ss_win.c` の `ss_imp_ClientToScreen` / `ss_imp_ScreenToClient`（3484〜3525 行）と `hit_test`（7238 行付近）を読んだ。子ウィンドウの原点、可視・有効の判定、領域・透過の判定に、wheel だけに効く欠陥は見当たらなかった。
- 結論: ランタイムの経路に、効果を消す欠陥は確認できなかった。中心点（lid 54、`TQuickEditToolbarPanel`）の `CM_MOUSEWHEEL` をゲスト（VCL）がどう扱うかは、ウィンドウ API のトレースには現れない。

根拠（Attempt 4 の探針のトレース）: lid 54 の WndProc は `WindowFromPoint` と `GetPropW` を呼んでから `DefWindowProcW` へ進み、lid 53 の WndProc も同じ呼び出しの後に `CallWindowProcW` と `DefWindowProcW` へ進む。どの段も再描画や値の変更の API を呼ばず、ゲストは wheel を値の変化に結びつけていない。

### 未解決（要件 1・3 は未達）

- 中心点の部品が wheel を値の変化に結びつけない理由は、ゲストの処理の中にある。この作業の範囲では、ゲストの処理を読む手段が無く、確かめられていない。
- 次の一手（未確認の推測）: (a) 中心点の部品が FL 実機で wheel に反応するかを確かめる。反応しないなら、要件 1 の対象を反応する部品へ変える（陽性対照: `topbar/wheel-tquickedittoolbarpanel-3`、lid 71、`1064,82`）。(b) 反応するなら、ゲストの `CM_MOUSEWHEEL` の経路を別 Issue で調べる。
- 本 Issue は完了していない。`expectFail: 'new'` は残す。`Closes #3160` の根拠は無い。

### 製品コードの差分の訂正

- `lift/runtime/ss_win.c` の `trace_msg_name` に `case 0x020Au: return "WM_MOUSEWHEEL";` を加えた。これはトレースの表示名だけで、wheel の配送と判定は変えない。上の Attempt 4 の「製品コードは変更していない」は、その時点の記録である。

---

## 以前の記録（origin/main の版を原文のまま残す。#3073・#3106 の監査記録）

# topbar/wheel-tquickedittoolbar（4k-dpr2）の診断（Issue #3073）

- 実行コマンド: `node tools/e2e/run.mjs --area topbar --only topbar/wheel-tquickedittoolbar --displays 4k-dpr2`（受け入れコマンドそのまま、改変なし）
- 終了コード: 0（`accepted true`）。ただしシナリオ自体は `ok false` で、`expectFail: 'new'` の印により受理されている。
- 対象 HEAD: `2f5af757`（実行前の HEAD。診断のみで製品コード・ゲート・既存シナリオ・expectFail は変更していない）

## 実行出力（改変なし）

```text
19:46:01 seeded 611 objects, 516174687 bytes, into the local bucket
19:46:02 delivery a: wrangler dev --local on http://127.0.0.1:42779, the page on http://127.0.0.1:36207 (Access in front)
19:46:02 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
19:46:03 4k-dpr2 (DPR 2): the page started
19:46:32 4k-dpr2 (DPR 2): project open (state engine-idle)
19:46:53 topbar/wheel-tquickedittoolbar (4k-dpr2, DPR 2): ok false, engine engine-idle, errors 0/0/0, stuck 0, 20863 ms
{"display":{"width":3840,"height":2160,"dpr":2,"refreshHzTarget":120,"achievedFps":50.3,"cssWidth":1920,"cssHeight":1080,"rafFrames":2411,"rafSeconds":47.94,"presentFps":2.45},"name":"4k-dpr2","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/wheel-tquickedittoolbar","name":"topbar/wheel-tquickedittoolbar","area":"topbar","covers":["topbar/wheel/tquickedittoolbar","topbar/part/tquickedittoolbar"],"repeat":1,"displays":["4k-dpr1","4k-random","4k-dpr2"],"expectFail":"new","expectStop":null,"expect":null,"ok":false,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":20863,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":10279,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":51,"presentFps":2.45,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["tquickedittoolbar wheel: no verifiable effect (moves by itself) (picture changed, moves by itself; opened none; menu none; rect 0,0 3839x82 at 1920,41 colours 236; under the point CANVAS)","hit: wheel delta=-120 first=0x7f9900d8 final=0x7f9900d8 ht=1 captured=0 ptr=1920,40","hit: wheel delta=-120 first=0x7f9900d8 final=0x7f9900d8 ht=1 captured=0 ptr=1920,40","hit: wheel delta=-120 first=0x7f9900d8 final=0x7f9900d8 ht=1 captured=0 ptr=1920,40"],"details":[],"display":"4k-dpr2","results":[{"part":"tquickedittoolbar","op":"wheel","cls":"TQuickEditToolBar","n":1,"lid":53,"rect":{"x":0,"y":0,"w":3839,"h":82},"point":{"x":1919.5,"y":41},"before":"d7469e22efdeccc886725ccfa050d1e6c8e26529aeb2181f61b8e50b990686ec","control":"5882bec2fd7ddca6425e759e29fb35f1c9bb5b7d5377bec34673e07ef8666c9b","after":"0ced432ea7ea01af4fdefaa312b7d97d50f485ac9bbda6d60b50ad926cb0fc13","animating":true,"changed":true,"attributedChange":false,"opened":[],"menu":null,"colours":236,"under":"CANVAS"}],"stuckIds":[]}],"error":null,"expectFail":[{"name":"topbar/wheel-tquickedittoolbar","issue":"new"}]}
19:46:53 rows 1, accepted true
```

## 判定

**自分で動くため判定できない。** 届かない・届いたが変化なし、のどちらとも決められない。

根拠: 中心点の wheel は窓に届いている（`first` と `final` が同じ HWND で、`final` は 0 ではない）。部品の矩形は入力の前から画面が動いている（`animating: true`）。このため `attributedChange` は立たず、判定は「自分で動くため判定できない」になる。

## 1. 中心点に当たった窓と hit: wheel（届き先）

- 部品: TQuickEditToolBar #1 = lid 53、矩形 `0,0 3839x82`（guest px）、操作点 `1919.5,41`（出力の `results[0]`）。
- hit 行（3 ノッチ分、三つとも同一）:
  `hit: wheel delta=-120 first=0x7f9900d8 final=0x7f9900d8 ht=1 captured=0 ptr=1920,40`
- 値の意味:
  - `first=0x7f9900d8`: 最初に渡された窓。
  - `final=0x7f9900d8`: 最終的に渡された窓。0 ではないので捨てられていない。
  - `ht=1`: WM_NCHITTEST の答え。Win32 の HTCLIENT は 1（Win32 の定数の一般知識で、ログには意味は書かれていない）。
  - `captured=0`: どの窓も mouse capture を持っていない。
- 中心点 `(1920,40)` を含む窓: 窓一覧では lid 54 TQuickEditToolbarPanel（`1722,0 344x82`）が含まれる。既存の `tools/e2e/diag/topbar-wheel-dpr2.tsv` の TQuickEditToolbarPanel 行（ptr `1894,40`、lid 54）も同じ `0x7f9900d8` を指している。ただし HWND と lid の対応はログに無いため、**lid 54 = 0x7f9900d8 は推定で、未確認**。

## 2. 部品の矩形の中の、自分で動く区域

- 出力の値: `before` = `d7469e22…`、`control`（1 秒無入力後）= `5882bec2…`、`after` = `0ced432e…`。
- `animating: true`（`control !== before`）、`changed: true`、`attributedChange: false`、`colours: 236`。
- 矩形 `0,0 3839x82` は入力なしでも画面が変わる。動く区域の一部がこの矩形に含まれることは確認できる。
- **未確認**: 動く区域の正体と位置。この実行は矩形単位のハッシュしか取っておらず、CPU メーターなどの座標を切り分けていない。`tools/e2e/scenarios/topbar/cpu-load-value.mjs` は CPU Load の値を engine から読むが、画面上の矩形は記録していない。

## 3. 判定の検討

- 届かない: **否**。窓に届いており（`first` = `final` ≠ 0）、`ht=1` で捨てられていない。
- 届いたが変化なし: **判定不能**。`gradePartOperation` は `animating` が真のとき `attributedChange` を立てない仕様のため、wheel による変化を入力と分離できない。
- 自分で動くため判定できない: **該当**。シナリオの verdict も `no verifiable effect (moves by itself)`。

## 原因について（断定しない）

- 未確認: wheel を受けた窓（0x7f9900d8 と推定）が実際にスクロールや描画をしたか。動く区域がどの要素か。
- 確かめるための次の一手（本 Issue の範囲外）: 矩形を区域ごとに分けてハッシュを取る（左端・右端などの固定区域を個別に測る）。HWND と lid の対応をトレースに出す。後者は `lift/runtime/ss_input.c` の `wheel_line` を変えることになるため、製品コードの変更になる。

## 実行前提（この runner で行ったこと）

- 初回から 3 回の失敗（`no bundle at lift/out-app/bundle/raw/ss-Oz`）: この runner では `lift/out-app/bundle` が無かった。worker.yml の bundle 復元（non-engine route ではミスしても失敗しない）が効いていなかったと推定。CI 側の復元ログは **未確認**。
- 本診断では手元で `lift/target/release/ss-build engine`（rc 0、1288.0 s）と `lift/target/release/ss-build bundle`（rc 0）を実行して bundle を作った。生成物は `lift/out-app/`（git 管理外）。製品コードと追跡ファイルは変更していない。
- 続いて `wrangler dev` が `app/dist` 不在で止まったため、`npm --prefix app run build`（rc 0）を手動で行った。judge は同じ build を自動で行う（`tools/harness/run-worker-judge.sh`）が、今回は judge より前に accept を直接実行した。

## 区域ごとの判定（Issue #3106）

- 実行コマンド: 受け入れコマンドそのまま（`node tools/e2e/run.mjs --area topbar --only topbar/wheel-tquickedittoolbar --displays 4k-dpr2`）。
- 判定の方法: 矩形 `0,0 3839x82` を 64x41 の区域に分け（120 区域、右端の 63 px と下端は切り詰め）、各区域を 8 点でハッシュする。入力なしの 3 点（開始、1.2 秒後、2.2 秒後）と、wheel の前後の 5 点（wheel の前、1 秒後、2 秒後、wheel の 1.2 秒後、2.2 秒後）。入力なしで一度でも変わった区域は「自分で動く」として判定しない。wheel の後に変化し、その 2 点が一致した区域だけを効果とみなす。
- 実行の前提: この runner では `lift/out-app/bundle` が無かった（judge 失敗の原因）。`lift/target/release/ss-build engine`（rc 0）と `ss-build bundle`（rc 0）で手元に作った。
- 結果: `ok false`。`expectFail: 'new'` の印により `accepted true`。効果は区域単位で確認できなかったため、印は残した。

### 測定値（1 回の実行、先頭 8 桁のハッシュ）

- 静止区域 117、自分で動く区域 3、wheel の後に変化し、かつ安定した区域 0。
- 自分で動く区域（入力なしの時間帯でも変化する）:

| 区域 | 入力なし（開始 / 1.2 秒 / 2.2 秒） | wheel の前（前 / 1 秒 / 2 秒） | wheel の後（1.2 秒 / 2.2 秒） |
|---|---|---|---|
| 2048,0 | 93279646 / e92cdd73 / e92cdd73 | 93279646 / 93279646 / 93279646 | efa91006 / a1539a2f |
| 2176,41 | 2782b2a8 / 15864796 / 125e7fed | 6a1fb5ea / dbcc9a3f / a3551197 | fcca1610 / 08ae2c9e |
| 2240,41 | beb0f107 / 7c3be936 / 4ee56ed0 | 55aa0116 / 17548d70 / f8fb0f50 | eeb30839 / 1c6a5cc0 |

- 一時的に変わった区域: 2176,0 は wheel の後の 1.2 秒だけ変わり（`439ff297`）、2.2 秒後には元に戻った（`b4b3204e`）。安定しないので効果とはみなさない。
- 届いた入力: `hit: wheel delta=-120 first=0x7f9900d8 final=0x7f9900d8 ht=1` が 3 ノッチ分。`first` と `final` が同じウィンドウで 0 ではない。

### 残る未確認

- 自分で動く 3 区域の中身（どの要素の描画か）は特定していない。
- wheel の効果がどの区域に出るかは、この実行では確認できなかった。効果があるなら、2 点の安定した変化として出るはず。
- 入力なしの時間帯は wheel の後の時間帯と同じ長さだが、それより後に始まる動き（例: 周期が 2 秒より長い動き）は判定できない。
- `tools/e2e/test` はロックされたパスのため、`gradeAreas` の単体テストは人手の変更が必要。

### 無入力対照区間を追加した再測定（#3106、Attempt 8）

前回は `settled` の後に wheel を送らない対照区間がなかった。今回は `settled` を起点に、3 ノッチ分の待機（300 ms × 3）、1.2 秒後とさらに 1 秒後の採取を、入力せずに行った。続けて wheel 直前を改めて採取し、同じ間隔で wheel 後を測った。無入力の採取点で一度でも変化した区域は除外し、wheel 直前と異なるハッシュが wheel 後の 2 点で一致する場合だけ効果とした。無入力で観測されなかった時刻の自走まで否定するものではない。

`4k-dpr2` では 120 区域中 116 区域が静止、4 区域が無入力で変化、効果を確認できた区域は 0。3 ノッチとも `first=0x7f9900d8 final=0x7f9900d8 ht=1` で到達しており、入力処理は変更しなかった。シナリオは `ok false` のため `expectFail: 'new'` を残した。受け入れコマンドは終了コード 0（`accepted true`）。全区域のハッシュは実行出力の `scenarios[].results[].areas` に出る。

| 区域 (x,y) | 無入力対照（開始 / 1 回目 / 2 回目） | wheel（直前 / 1 回目 / 2 回目） |
|---|---|---|
| 2048,0 | a1539a2f / 63cb33eb / a1539a2f | efa91006 / efa91006 / 63cb33eb |
| 2176,0 | b4b3204e / b4b3204e / b4b3204e | 439ff297 / 439ff297 / b4b3204e |
| 2176,41 | c6d07c8f / b437c556 / d660c92f | 8990d45e / 67f84a4b / 3fec3729 |
| 2240,41 | 72ad8218 / 9ecba39f / 6acbdf4c | 763201cb / 3828b7f6 / 91512d9c |

ハッシュは先頭 8 桁。`2176,0` は対照区間の最終採取から wheel 直前までの無入力中に変化したため除外した。

**実行環境の前提:** 今回も開始時点で `lift/out-app/bundle/raw/ss-Oz` はなかった。`tools/e2e/run.mjs:832` はこのディレクトリがなければシナリオ実行前に停止する。`worker.yml` の非 engine 経路は bundle キャッシュがなくても続行するが、`tools/harness/run-worker-judge.sh` は不足分をビルドしない。今回は GitHub Actions 上で既存の `lift/target/release/ss-build` により `engine` と `bundle` を生成し、`npm --prefix app run build` を実行してから、受け入れコマンドを変更せずに検証した。キャッシュ未復元の理由は未確認。自動復元・再生成の恒久対策は本 Issue の範囲外。

### 戻りの確認を加えた判定（#3106、Attempt 9）

- 変更: `tools/e2e/scenarios/topbar/_wheel-areas.mjs`。wheel の後に逆向きのノッチ（-120 x DPR、3 ノッチ）を送り、区域が次の 3 条件を満たすときだけ効果とする。
  1. 無入力の標本（wheel の前の全標本）で一度も変化していない（静止）。
  2. wheel の後の 2 標本が一致し、wheel の前と異なる（変化が保たれた）。
  3. 逆向きのノッチの後の 2 標本が、wheel の前の画素と一致する（元に戻った）。
- 狙い: Attempt 8 のレビュー指摘。wheel の前の無入力標本の後に一回だけ起きる自走は、無入力の標本では見えず、効果と誤判定される。この変化は逆向きのノッチでは戻らないため、条件 3 で除外される。
- wheel で新しく開いたウィンドウに覆われた区域は判定から外した（`covered`）。
- 残る限界: (a) 周期が標本間隔と噛み合う周期的な自走は除外できない。(b) wheel の効果が逆向きで戻らない（端で止まる・不可逆）場合は効果なしとして扱い、「変化したが戻らない」区域として記録する。(c) 自走する区域は判定の対象外。

測定（受け入れコマンドを変更せずに実行した出力の要約、4k-dpr2、DPR 2）:

- 区域: 120（64x41 の格子、矩形 `0,0 3839x82`）。静止 116、自走 4、新しいウィンドウに覆われた 0。
- 静止かつ変化かつ戻る: 0。静止かつ変化したが戻らない: 0。自走かつ変化: 0。
- 自走の区域（`x 2048-2112 y 0-41`、`x 2176-2240 y 0-41`、`x 2176-2304 y 41-82`）は判定しない。
- verdict: `no effect in the still areas`。`ok false`、`expectFail: 'new'` の印により `accepted true`。
- hit（順方向 3 回、逆方向 3 回とも）: `first=0x7f9900d8 final=0x7f9900d8 ht=1`。届いている。
- 同じコマンドの再実行（HEAD `a2bc8161`）: 静止 116、自走 4、静止かつ変化 0、自走かつ変化 1。自走かつ変化の区域は `2176,0`（無入力の settled・no-wheel の 3 標本と wheel 直前は `b4b3204e`、wheel の後は `855236e0` で保たれ、逆向きのノッチでは戻らなかった）。冒頭の標本（idle・before・control のいずれか）が `b4b3204e` と違ったため自走と判定し、判定しない。verdict は `no verifiable effect (changed only in areas that move by themselves)`。wheel の効果か自走かは、この測定では区別できない（未確認）。

判定: 効果を区域単位で確認できなかった。印は残した。今回の測定では、静止区域に wheel で変わったものがなかった。自走の 4 区域（右端 x 2048-2304）に効果があるかは、この判定では見ていない。区域単位の確認に、その区域の中身の特定が必要かは未確認。

実行環境（Attempt 9）: 開始時に `lift/out-app/bundle` がなかった。`lift/out-app` の既存の出力（`external`・`host`・`hyb` など）を使い、`ss-build engine`（PATH に `wasm-tc` を入れて実行、41.9 s）、`ss-build bundle`（`plugins/seed.args` を engine が作るため engine が先に必要）、`npm --prefix app run build` を実行した。前回記録の `engine` の 1288 s との差の原因は未確認（キャッシュの状態の違いと推定）。judge 側で bundle が生成されない原因は未確認（`tools/harness/run-worker-judge.sh` は不足分をビルドしない）。
