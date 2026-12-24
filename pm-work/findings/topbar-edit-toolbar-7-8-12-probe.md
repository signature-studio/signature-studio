# トップバーの TQuickEditToolbarPanel 7・8・12 の押下診断（Issue #3111、#2968 の項目 7・8・12）

計測: `tools/e2e/scenarios/topbar/click-tquickedittoolbarpanel-probe.mjs`（4k-dpr2、既定のプロジェクトが開いた後、実マウスのみ、判定なし）。
受け入れ: `node tools/e2e/run.mjs --only topbar/click-tquickedittoolbarpanel-probe --displays 4k-dpr2`（`ok true`、`accepted true`、エラー 0/0/0、ページの例外 0・コンソールエラー 0・失敗要求 0、エンジン停止 0、56209 ms）。
実行の HEAD: `e51f3ab7`（探針の commit）。受け入れは、この変更を commit する前の作業ツリーで実行し、その後に同じ内容を commit した（実行の後に探針は変えていない）。実行の前に `npm --prefix app run build` で `app/dist` を作った（探針の記録ではない）。
この記録は、この 1 回の実行による。前の 2 回（`b526f930`・`0e588202`）の表は、押下前のウィンドウの基準が古い版だったため、この文書からは外した（「読み取り」の節の後の「基準の変更」を参照）。

## 手順

- 部品: 項目 7・8・12 は `tquickedittoolbarpanel-7`・`-8`・`-12`（TQuickEditToolbarPanel の表示中の子の n 番目、`lib/topbar.mjs` の `findPart`）。クリックの点は部品の矩形の中心（`partTargetPoint`）。
- 画素の標本: `#desktop` のボックスの `page.screenshot`（デバイス px、PNG）。ゲストの画面は 3840x2160 で、スクリーンショットの大きさと一致することを確かめた（違えば記録を取らずにエラーにする）。
- ウィンドウの表: `window.__app.deskDumpBase64(true)` の `windows` だけを、ページの中で文字列として受け取る（base64 の画素は Node へ転送しない）。`true`（peek）を使う理由は「読み取り」の節の「ウィンドウの表の読み方」に書く。
- (a) 押下なし: 中立点へ動かして 1 秒待ち、標本を依頼 1・1000・2000・3000 ms で 4 回取った。連続する標本の間でボックス（部品の矩形）の変化画素を数え、4 標本のどれかで変わったボックスの画素（自走の画素）を求めた。
- 押下前の基準: (a) の後、画素の標本を 1 枚取り（ボックスの基準）、続けてウィンドウの表を読んで（新しいウィンドウの基準）、その直後に押下する。
- (b) 中心を左クリックし、依頼 0.5・1.5・3 秒で画素の標本を取る。ウィンドウの表も同じ時刻に依頼するが、表の読み取りは 1 件ずつ直列に行う（ページは一度に 1 件の dump しか返せない）。ボックスの変化は押下前の基準の画素と比べた。「自走を引いた後」は、自走の画素を除いたボックスの変化。画面全体の変化も押下前の基準の画素と比べた。ウィンドウは、押下前の基準の表に無く、押下後の表に新しく出たもの。
- (c) 新しいウィンドウが残っていれば Escape を 2 回まで送る。今回はウィンドウが開かず、Escape は 0 回だった。
- `ok` は 3 部品すべての記録が取れ（エラー 0）、エンジンが止まらなかったときだけ true。判定はしていない。

## 結果

### 部品ごとの要約（押下前の自走、押下後、自走を引いた後、ウィンドウの有無）

値は「0.5 秒・1.5 秒・3 秒」の順。自走は押下なしの 1 秒ごとの変化（3 区間）と、4 標本のどれかで変わったボックスの画素数。

| 部品 | 押下前の自走（1 秒ごとの変化, px ／ 4 標本の自走の画素, px） | 押下後のボックスの変化（px） | 自走を引いた後のボックスの変化（px） | ウィンドウ（新しく開いたもの） |
|---|---|---|---|---|
| tquickedittoolbarpanel-7（lid 75） | 57・58・59 ／ 63 | 64・66・71 | 8・10・14 | なし・なし・なし |
| tquickedittoolbarpanel-8（lid 76） | 0・0・0 ／ 0 | 810・810・810 | 810・810・810 | なし・なし・なし |
| tquickedittoolbarpanel-12（lid 81） | 0・0・0 ／ 0 | 0・0・0 | 0・0・0 | なし・なし・なし |

### 時刻（押下からの ms）と画面全体の変化

「依頼」は画素の標本を依頼した時刻。「画素の返り」は画素の標本が返った時刻（撮影時刻ではない。「時刻について」の節を参照）。「表」はウィンドウの表の依頼 → 返り。

| 部品 | 依頼 | 画素の返り | 表（依頼 → 返り） | ボックスの変化（px） | 自走を引いた後（px） | 画面全体の変化（px） | ウィンドウ |
|---|---|---|---|---|---|---|---|
| 7 | 501 | 1726 | 501 → 1711 | 64 | 8 | 2834 | なし |
| 7 | 1499 | 2901 | 1711 → 2889 | 66 | 10 | 2836 | なし |
| 7 | 3000 | 4219 | 3000 → 4195 | 71 | 14 | 2841 | なし |
| 8 | 500 | 1733 | 501 → 1718 | 810 | 810 | 890 | なし |
| 8 | 1500 | 2929 | 1718 → 2918 | 810 | 810 | 892 | なし |
| 8 | 3000 | 4287 | 3001 → 4279 | 810 | 810 | 894 | なし |
| 12 | 501 | 1688 | 501 → 1675 | 0 | 0 | 2061 | なし |
| 12 | 1501 | 3010 | 1675 → 2987 | 0 | 0 | 2245 | なし |
| 12 | 3000 | 4306 | 3004 → 4297 | 0 | 0 | 2272 | なし |

3 部品とも、押下後にウィンドウは開かず（表の新しいウィンドウなし）、Escape は 0 回、終了時点の新しいウィンドウは 0、エンジンは `engine-idle` のまま。

### 部品の位置（ウィンドウの表）

| 部品 | 矩形（guest px） | 中心（guest px） | 中心に当たるウィンドウ | 中心の最前面 |
|---|---|---|---|---|
| 7（lid 75） | 2066,0 312x82 | 2222,41 | lid 14 TFruityLoopsMainForm、lid 52 TQuickControlBar（子）、lid 53 TQuickEditToolBar（子）、lid 75（部品自身） | lid 75（部品自身） |
| 8（lid 76） | 602,0 392x82 | 798,41 | lid 14、lid 52、lid 53、lid 76（部品自身） | lid 76（部品自身） |
| 12（lid 81） | 1530,0 192x80 | 1626,40 | lid 14、lid 52、lid 53、lid 81（部品自身） | lid 81（部品自身） |

## 読み取り（判定はしない）

- 部品 7: 押下なしでも 1 秒ごとに 57〜59 px 変わり、4 標本では 63 px が変わった。押下後のボックスの変化は 64〜71 px で、自走を引くと 8〜14 px になる。残りは時間とともに増えている（8 → 10 → 14 px）。押下の効果か、4 標本のウィンドウの外で続いた自走かは、この記録では分けられない。
- 部品 8: 押下なしでは 0 px。押下後の 3 標本すべてでボックスの変化は 810 px で、自走を引いても 810 px のままだった。押下に伴う変化として残るが、点灯や状態の切り替えかどうかは確認していない。ウィンドウは開かなかった。画面全体の変化（890〜894 px）からボックスの変化（810 px）を引くと、ボックスの外は約 80 px（この差は画面全体とボックスの値からの推定）。
- 部品 12: ボックス内は押下前も押下後も 0 px。画面全体では押下後に 2061 → 2245 → 2272 px と増えたが、画面全体の自走は測っていないため、これを押下の効果とは言えない。

## 時刻について

- 画素の標本は、依頼時刻（0.5・1.5・3 秒）どおりに依頼した（JSON の依頼時刻は指定から 1 ms 以内のずれ）。ただし返りは依頼から 1.2〜1.5 秒後（1688〜4306 ms）で、撮影がいつかは記録していない。したがって「0.5 秒後の画素」は、依頼から返りまでの間の画素であり、時刻は 0.5 秒から 1.7 秒ごろまでに広がる。
- ウィンドウの表は 1 件の読み取りに 1.2〜1.3 秒かかり、直列に行う。そのため 1.5 秒の表は、1 件目が返った後に依頼され、1675〜1718 ms に依頼された（1500 ms の指定から 175〜218 ms 遅れ）。3 秒の表は 3000〜3004 ms に依頼された。
- 押下前の基準の画素と基準の表の時刻は記録していない。順序は「押下前の画素 → 基準のウィンドウの表 → 押下」で、ウィンドウの表は押下の直前に取った。
- 画面全体の比較に使った「画素の一致」の注記（`picture:`）では、スクリーンショットと `deskDumpBase64(true)` の画素を続けて取り、全画面の 1360055 px（全体 8294400 px の約 16%）が違った。スクリーンショットの返りを待ってから画素を読むため、両者は同時ではない（撮影時刻は未記録）。画素の差の原因（描画の遅れ、ボックスの描画方法、色の扱いなど）は確かめていない。

## ウィンドウの表の読み方（`deskDumpBase64(true)` を使う理由）

- 既存の `windowTable`（`tools/e2e/lib/common.mjs`）は `deskDumpBase64(false)` を使う。`false` は、エンジンが描画面を組み直し（`api.resync()`・`api.compose()`、`app/src/engine/worker.ts` の `deskDump`）、描画中は待って（`ask again` の再試行）から答える。
- この探針は `true`（peek）で読む。peek は組み直しをせず、描画中の待ちも起きないので、ウィンドウの表の読み取りが記録する画面を変えず、読み取りが待たされない。ウィンドウの表は `api.describe()`（`ss_desk_describe`、最後の合成で描かれたウィンドウ）の文字列で、合成は `deskTick` が行う。
- 読み取り 1 件の 1.2〜1.3 秒は、画素（3840x2160 の RGBA、約 33 MB）を一緒に返す転送によるものと推定するが、内訳は未計測。`false` にした場合の遅れは計っていないため、peek が読み取りを速くしたとは言えない。

## 基準の変更（前の版との違い）

- 前の版（`c1303c89`）は、押下前のウィンドウの基準を探索時の表（静止の 4 標本より前）から作っていた。自走の間に出たウィンドウが押下の結果として数えられうるため、この commit（`e51f3ab7`）で、押下の直前にウィンドウの表を読み直して基準にした。
- 同じ理由で、押下前の画素の基準も、最後の自走の標本から、押下の直前に取ったスクリーンショットへ変えた（表の読み直しに約 1.2〜1.3 秒かかるため、最後の自走の標本のままだと押下までの時間が延びるため）。
- 前の 2 回の実行（`b526f930`・`0e588202`）では、押下後に新しいウィンドウは記録されなかった（表の「なし」）。そのためウィンドウの記録は今回と同じだが、画素の基準が違うため、その表は外した。

## 未了・制約

- 撮影時刻: 画素の標本とウィンドウの表は、依頼と返りの時刻だけを記録した。撮影時刻は分からない。
- 画面全体の自走は測っていない（押下前の計測はボックスだけ）。画面全体の数値には、押下と無関係に変わった部分が含まれる。
- 自走を引いた値は、押下なしの 4 標本のどれかで変わったボックスの画素を除いたもの。4 標本の間に一度も変わらなかった自走の画素は除けない。
- 押した部品は元に戻していない。部品 8 の 810 px の変化は残っている（点灯か状態の切り替えかは未確認）。
- 画素の一致（スクリーンショットと peek の画素で 16% 違う）の原因は未確認。
- 判定はしていない。効果の有無と修正は、この記録の後で決める。

## 実行の出力（改変なし）

端末に出た順のまま（標準エラーと標準出力の区別はない）。

```text
07:37:55 seeded 617 objects, 596759617 bytes, into the local bucket
07:37:56 delivery a: wrangler dev --local on http://127.0.0.1:39399, the page on http://127.0.0.1:42609 (Access in front)
07:37:56 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
07:38:00 4k-dpr2 (DPR 2): the page started
07:38:32 4k-dpr2 (DPR 2): project open (state engine-idle)
07:39:28 topbar/click-tquickedittoolbarpanel-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 56209 ms
{"display":{"width":3840,"height":2160,"dpr":2,"refreshHzTarget":120,"achievedFps":65.72,"cssWidth":1920,"cssHeight":1080,"rafFrames":5601,"rafSeconds":85.23,"presentFps":1.55},"name":"4k-dpr2","delivery":"a","servedHeadersMatch":true,"accessGate":true,"wireContentEncoding":"br","servedChecks":[{"reading":"wire","path":"/","status":200,"diffs":[]},{"reading":"wire","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"wire","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"worker","path":"/assets/manifest.json","status":200,"diffs":[]},{"reading":"worker","path":"/assets/ss-Oz/01%20DEDZII%20-%20NIGHT%20TERROR%20-%20FLEX%20Croak.a567f43183d7.ogg","status":200,"diffs":[]},{"reading":"wire-no-token","path":"/","status":403,"diffs":[]},{"reading":"wire-no-token","path":"/assets/manifest.json","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/","status":403,"diffs":[]},{"reading":"worker-no-token","path":"/assets/manifest.json","status":403,"diffs":[]}],"scenarios":[{"id":"topbar/click-tquickedittoolbarpanel-probe","name":"topbar/click-tquickedittoolbarpanel-probe","area":"topbar","covers":[],"repeat":1,"displays":["4k-dpr2"],"expectFail":null,"expectStop":null,"expect":null,"ok":true,"pageErrors":0,"consoleErrors":0,"stuckToasts":0,"failedRequests":0,"dprOk":true,"ms":56209,"engineState":"engine-idle","engineStops":0,"engineStuckRunning":false,"engineRunningMaxMs":11530,"engineStop":null,"dumpRetries":0,"beginFrames":0,"beginFrameErrors":0,"canvasPresentedFrames":87,"presentFps":1.55,"startStalls":0,"engineLateWriteLost":0,"error":null,"notes":["picture: the screenshot 3840x2160 px and the picture 3840x2160 px, taken back to back: 1360055 px of the whole picture differ","tquickedittoolbarpanel-7 (DPR 2, lid 75 TQuickEditToolbarPanel): rect 2066,0 312x82, centre 2222,41; holders 4: lid 14 TFruityLoopsMainForm \"FL Studio 2026\", lid 52 TQuickControlBar \"\" (child), lid 53 TQuickEditToolBar \"\" (child), lid 75 TQuickEditToolbarPanel \"\" (child); frontmost lid 75 TQuickEditToolbarPanel \"\" (child); the part is frontmost true","tquickedittoolbarpanel-7: no input, samples requested at 1, 1000, 2000, 3000 ms; box changed pixels between consecutive samples: 1-1000 ms 57, 1000-2000 ms 58, 2000-3000 ms 59; pixels of the box that changed among the four samples (self-motion): 63","tquickedittoolbarpanel-7: left click, sample requested at 501 ms (screenshot returned at 1726 ms; window table asked at 501 ms, returned at 1711 ms): box 64 px, after self-motion 8 px, whole picture 2834 px; opened none","tquickedittoolbarpanel-7: left click, sample requested at 1499 ms (screenshot returned at 2901 ms; window table asked at 1711 ms, returned at 2889 ms): box 66 px, after self-motion 10 px, whole picture 2836 px; opened none","tquickedittoolbarpanel-7: left click, sample requested at 3000 ms (screenshot returned at 4219 ms; window table asked at 3000 ms, returned at 4195 ms): box 71 px, after self-motion 14 px, whole picture 2841 px; opened none","tquickedittoolbarpanel-7: Escape 0 time(s); windows new at the end none; engine engine-idle","tquickedittoolbarpanel-8 (DPR 2, lid 76 TQuickEditToolbarPanel): rect 602,0 392x82, centre 798,41; holders 4: lid 14 TFruityLoopsMainForm \"FL Studio 2026\", lid 52 TQuickControlBar \"\" (child), lid 53 TQuickEditToolBar \"\" (child), lid 76 TQuickEditToolbarPanel \"\" (child); frontmost lid 76 TQuickEditToolbarPanel \"\" (child); the part is frontmost true","tquickedittoolbarpanel-8: no input, samples requested at 1, 999, 2002, 3000 ms; box changed pixels between consecutive samples: 1-999 ms 0, 999-2002 ms 0, 2002-3000 ms 0; pixels of the box that changed among the four samples (self-motion): 0","tquickedittoolbarpanel-8: left click, sample requested at 500 ms (screenshot returned at 1733 ms; window table asked at 501 ms, returned at 1718 ms): box 810 px, after self-motion 810 px, whole picture 890 px; opened none","tquickedittoolbarpanel-8: left click, sample requested at 1500 ms (screenshot returned at 2929 ms; window table asked at 1718 ms, returned at 2918 ms): box 810 px, after self-motion 810 px, whole picture 892 px; opened none","tquickedittoolbarpanel-8: left click, sample requested at 3000 ms (screenshot returned at 4287 ms; window table asked at 3001 ms, returned at 4279 ms): box 810 px, after self-motion 810 px, whole picture 894 px; opened none","tquickedittoolbarpanel-8: Escape 0 time(s); windows new at the end none; engine engine-idle","tquickedittoolbarpanel-12 (DPR 2, lid 81 TQuickEditToolbarPanel): rect 1530,0 192x80, centre 1626,40; holders 4: lid 14 TFruityLoopsMainForm \"FL Studio 2026\", lid 52 TQuickControlBar \"\" (child), lid 53 TQuickEditToolBar \"\" (child), lid 81 TQuickEditToolbarPanel \"\" (child); frontmost lid 81 TQuickEditToolbarPanel \"\" (child); the part is frontmost true","tquickedittoolbarpanel-12: no input, samples requested at 1, 999, 2001, 3001 ms; box changed pixels between consecutive samples: 1-999 ms 0, 999-2001 ms 0, 2001-3001 ms 0; pixels of the box that changed among the four samples (self-motion): 0","tquickedittoolbarpanel-12: left click, sample requested at 501 ms (screenshot returned at 1688 ms; window table asked at 501 ms, returned at 1675 ms): box 0 px, after self-motion 0 px, whole picture 2061 px; opened none","tquickedittoolbarpanel-12: left click, sample requested at 1501 ms (screenshot returned at 3010 ms; window table asked at 1675 ms, returned at 2987 ms): box 0 px, after self-motion 0 px, whole picture 2245 px; opened none","tquickedittoolbarpanel-12: left click, sample requested at 3000 ms (screenshot returned at 4306 ms; window table asked at 3004 ms, returned at 4297 ms): box 0 px, after self-motion 0 px, whole picture 2272 px; opened none","tquickedittoolbarpanel-12: Escape 0 time(s); windows new at the end none; engine engine-idle"],"details":[],"display":"4k-dpr2","results":[{"part":"tquickedittoolbarpanel-7","dpr":2,"lid":75,"cls":"TQuickEditToolbarPanel","rect":{"x":2066,"y":0,"w":312,"h":82},"centre":{"x":2222,"y":41},"holders":[{"lid":14,"cls":"TFruityLoopsMainForm","title":"FL Studio 2026","top":true},{"lid":52,"cls":"TQuickControlBar","title":"","top":false},{"lid":53,"cls":"TQuickEditToolBar","title":"","top":false},{"lid":75,"cls":"TQuickEditToolbarPanel","title":"","top":false}],"frontmost":{"lid":75,"cls":"TQuickEditToolbarPanel","title":"","top":false},"partFrontmost":true,"selfMotion":{"samples":[{"requestedMs":1,"returnedMs":424},{"requestedMs":1000,"returnedMs":1507},{"requestedMs":2000,"returnedMs":2445},{"requestedMs":3000,"returnedMs":3442}],"between":[57,58,59],"movingPixels":63},"press":[{"requestedMs":501,"shotReturnedMs":1726,"tableAskedMs":501,"tableReturnedMs":1711,"box":64,"afterSelf":8,"screen":2834,"opened":[]},{"requestedMs":1499,"shotReturnedMs":2901,"tableAskedMs":1711,"tableReturnedMs":2889,"box":66,"afterSelf":10,"screen":2836,"opened":[]},{"requestedMs":3000,"shotReturnedMs":4219,"tableAskedMs":3000,"tableReturnedMs":4195,"box":71,"afterSelf":14,"screen":2841,"opened":[]}],"escapes":0,"openAtEnd":[],"engineState":"engine-idle","recorded":true},{"part":"tquickedittoolbarpanel-8","dpr":2,"lid":76,"cls":"TQuickEditToolbarPanel","rect":{"x":602,"y":0,"w":392,"h":82},"centre":{"x":798,"y":41},"holders":[{"lid":14,"cls":"TFruityLoopsMainForm","title":"FL Studio 2026","top":true},{"lid":52,"cls":"TQuickControlBar","title":"","top":false},{"lid":53,"cls":"TQuickEditToolBar","title":"","top":false},{"lid":76,"cls":"TQuickEditToolbarPanel","title":"","top":false}],"frontmost":{"lid":76,"cls":"TQuickEditToolbarPanel","title":"","top":false},"partFrontmost":true,"selfMotion":{"samples":[{"requestedMs":1,"returnedMs":429},{"requestedMs":999,"returnedMs":1407},{"requestedMs":2002,"returnedMs":2448},{"requestedMs":3000,"returnedMs":3411}],"between":[0,0,0],"movingPixels":0},"press":[{"requestedMs":500,"shotReturnedMs":1733,"tableAskedMs":501,"tableReturnedMs":1718,"box":810,"afterSelf":810,"screen":890,"opened":[]},{"requestedMs":1500,"shotReturnedMs":2929,"tableAskedMs":1718,"tableReturnedMs":2918,"box":810,"afterSelf":810,"screen":892,"opened":[]},{"requestedMs":3000,"shotReturnedMs":4287,"tableAskedMs":3001,"tableReturnedMs":4279,"box":810,"afterSelf":810,"screen":894,"opened":[]}],"escapes":0,"openAtEnd":[],"engineState":"engine-idle","recorded":true},{"part":"tquickedittoolbarpanel-12","dpr":2,"lid":81,"cls":"TQuickEditToolbarPanel","rect":{"x":1530,"y":0,"w":192,"h":80},"centre":{"x":1626,"y":40},"holders":[{"lid":14,"cls":"TFruityLoopsMainForm","title":"FL Studio 2026","top":true},{"lid":52,"cls":"TQuickControlBar","title":"","top":false},{"lid":53,"cls":"TQuickEditToolBar","title":"","top":false},{"lid":81,"cls":"TQuickEditToolbarPanel","title":"","top":false}],"frontmost":{"lid":81,"cls":"TQuickEditToolbarPanel","title":"","top":false},"partFrontmost":true,"selfMotion":{"samples":[{"requestedMs":1,"returnedMs":473},{"requestedMs":999,"returnedMs":1407},{"requestedMs":2001,"returnedMs":2432},{"requestedMs":3001,"returnedMs":3450}],"between":[0,0,0],"movingPixels":0},"press":[{"requestedMs":501,"shotReturnedMs":1688,"tableAskedMs":501,"tableReturnedMs":1675,"box":0,"afterSelf":0,"screen":2061,"opened":[]},{"requestedMs":1501,"shotReturnedMs":3010,"tableAskedMs":1675,"tableReturnedMs":2987,"box":0,"afterSelf":0,"screen":2245,"opened":[]},{"requestedMs":3000,"shotReturnedMs":4306,"tableAskedMs":3004,"tableReturnedMs":4297,"box":0,"afterSelf":0,"screen":2272,"opened":[]}],"escapes":0,"openAtEnd":[],"engineState":"engine-idle","recorded":true}],"stuckIds":[]}],"error":null,"expectFail":[]}
07:39:28 rows 1, accepted true
```
