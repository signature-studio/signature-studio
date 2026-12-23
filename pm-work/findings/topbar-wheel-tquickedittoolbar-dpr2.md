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
