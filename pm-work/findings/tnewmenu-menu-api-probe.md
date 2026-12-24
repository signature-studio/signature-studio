# TNewMenu の右クリックの連鎖と menu-api の取得系の実測（Issue #3119、#2986 の続き）

計測: `tools/e2e/scenarios/topbar/rclick-chain-probe.mjs`（displays は既定の 4k-dpr1 と 4k-dpr2 の両方）。
受け入れコマンド: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`。
基準の HEAD: `a8ed3b44`（作業ブランチ `agent/issue-3119`）。変更は `tools/e2e/scenarios/topbar/rclick-chain-probe.mjs` だけ。製品コード（`lift/`・`app/src/`）と既存シナリオ、`expectFail`、判定条件は変えていない。前回の記録は `pm-work/findings/tnewmenu-rclick-chain-probe.md`（#2986、基準 `bebec6ad`）。

## 結論

- 受け入れは通った（`rows 2, accepted true`）。4k-dpr1 と 4k-dpr2 とも `ok true`、`engine-idle`、errors 0/0/0、stuck 0。
- 取得系（`GetMenuItemCount`・`GetSubMenu`・`GetMenuState`・`GetMenuItemInfoW`・`GetMenuItemID`・`GetMenuStringW`）は、両 DPR の 4 部品すべてで 0 件。`TrackPopupMenu`・`CreatePopupMenu` も 0 件。よって、TrackPopupMenu の前に取得系が呼ばれたという事実は無く、その戻り値も読めない（読む対象が無い）。
- TNewMenu（lid 79）の WM_CONTEXTMENU は、両 DPR とも in 15・out 15。15 件の out の ret は全て 0。前回の記録で「残り 7 件の ret は確認できない」とした部分は、wndproc 行を 60 行で打ち切らずに取ったため解消した（72 行すべて。最長でも 168 字で、180 字の上限には届いていない）。
- TrackPopupMenu より前の呼び出しで記録に見えるのは wndproc の行だけ。WM_RBUTTONUP と WM_CONTEXTMENU の out の戻りは全て 0。分岐の候補は、TNewMenu（lid 79）の WM_CONTEXTMENU の 2 回目の入りから出りまでの区間（§3 の 20 行目から 39 行目）である。その入りと出りの行は、DPR2 では次のとおり（DPR1 は lp=0x150097 で、他の部分は同じ）。
  - 20 行目（入り）: `wndproc: in CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d`
  - 39 行目（出り）: `wndproc: out CallWindowProcW 0x7f99013c lid=79 cls="TNewMenu" style=0x56000000 ex=0 parent=0x7f990138 WM_CONTEXTMENU wp=0x7f99013c lp=0x29012d ret=0`

  この区間には menu-api の行が 1 件も無い（`results.menuApi` は両 DPR とも空）。区間の中で 0 を返させた条件は、トレースの外にあり、この記録からは確認できない。
- 製品の修正は、この Issue では行わない。

## 1. 実行

| 項目 | 値 |
|---|---|
| 受け入れコマンド | `node tools/e2e/run.mjs --only topbar/rclick-chain-probe`（フォアグラウンドで 1 回） |
| 事前処理 | この VM に `lift/out-app/bundle` と `app/dist` が無かったため、`lift/target/release/ss-build engine`（engine total 26.1 s）→ `lift/target/release/ss-build bundle`（`lift/out-app/bundle/{raw,br}/ss-Oz` を作成）→ `npm --prefix app run build`（`app/dist/index.html` を作成）。既存の `lift/target/release/ss-build` を使用。`lift/crates/` は変更していない |
| ok | true（両 DPR） |
| engineState | engine-idle（両 DPR、errors 0/0/0、stuck 0） |
| 所要時間 | 4k-dpr1 32064 ms、4k-dpr2 32111 ms |
| 終了 | `rows 2, accepted true` |

受け入れ出力の標準エラーの行（改変なし。JSON の 1 行は長いため載せず、§2 に `notes` を載せる）:

```
07:58:34 seeded 617 objects, 596759617 bytes, into the local bucket
07:58:36 delivery a: wrangler dev --local on http://127.0.0.1:43053, the page on http://127.0.0.1:40867 (Access in front)
07:58:36 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
07:58:36 4k-dpr1 (DPR 1): the page started
07:59:04 4k-dpr1 (DPR 1): project open (state engine-idle)
07:59:36 topbar/rclick-chain-probe (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 32064 ms
07:59:36 4k-dpr2 (DPR 2): the page started
08:00:03 4k-dpr2 (DPR 2): project open (state engine-idle)
08:00:35 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 32111 ms
08:00:36 rows 2, accepted true
```

## 2. 部品ごとの件数（`notes` から転記）

| 部品 | 4k-dpr1 | 4k-dpr2 |
|---|---|---|
| tquickedittoolbarpanel（#1、対照） | input 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 out 0; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 570 | input 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 out 0; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 574 |
| tnewmenu（#1） | input 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 97 | input 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 96 |
| tquickedittoolbarpanel-4（#4） | input 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 out 1; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 74 | input 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 out 1; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 73 |
| tquickedittoolbarpanel-10（#10） | input 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 99 | input 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; menu-api getters 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 98 |

`results.menuApi` は 4 部品・両 DPR とも空配列（`[]`）。

部品の矩形と中心（`results.rect`・`results.centre`）:

| 部品 | 4k-dpr1（lid・矩形・中心） | 4k-dpr2（lid・矩形・中心） |
|---|---|---|
| tquickedittoolbarpanel（#1） | lid 52、x 861 y 0 w 172 h 41、中心 (947, 20.5) | lid 54、x 1722 y 0 w 344 h 82、中心 (1894, 41) |
| tnewmenu（#1） | lid 79、x 4 y 4 w 293 h 33、中心 (150.5, 20.5) | lid 79、x 8 y 8 w 586 h 66、中心 (301, 41) |
| tquickedittoolbarpanel-4（#4） | lid 72、x 900 y 41 w 35 h 41、中心 (917.5, 61.5) | lid 72、x 1800 y 82 w 70 h 82、中心 (1835, 123) |
| tquickedittoolbarpanel-10（#10） | lid 78、x 1 y 0 w 300 h 41、中心 (151, 20.5) | lid 78、x 2 y 0 w 600 h 82、中心 (302, 41) |

## 3. tnewmenu の WM_RBUTTONUP と WM_CONTEXTMENU の全 42 行（`results.wndproc` の順）

`results.wndproc` の tnewmenu は 72 行（全件）。このうち WM_RBUTTONUP と WM_CONTEXTMENU は 42 行で、下表はその 42 行を順に並べたもの（番号は、その 42 行の中の順）。両 DPR で phase・api・msg・ret の並びは一致した。lid は DPR1 では TQuickEditToolBar が 51、TQuickControlBar が 50（DPR2 では 53 と 52）。下表は DPR2 の lid で記す。

| 番号 | phase | api | lid（部品） | msg | ret |
|---|---|---|---|---|---|
| 1 | in | DispatchMessageW | 79（TNewMenu） | WM_RBUTTONUP | （out は 42 行目） |
| 2 | in | CallWindowProcW | 79（TNewMenu） | WM_RBUTTONUP | （out は 41 行目） |
| 3 | def | DefWindowProcW | 79 | WM_RBUTTONUP | — |
| 4 | in | DefWindowProcW | 79 | WM_CONTEXTMENU | （out は 40 行目） |
| 5 | in | CallWindowProcW | 53（TQuickEditToolBar） | WM_CONTEXTMENU | （out は 9 行目） |
| 6 | def | DefWindowProcW | 53 | WM_CONTEXTMENU | — |
| 7 | in | DefWindowProcW | 52（TQuickControlBar） | WM_CONTEXTMENU | （out は 8 行目） |
| 8 | out | DefWindowProcW | 52 | WM_CONTEXTMENU | 0 |
| 9 | out | CallWindowProcW | 53 | WM_CONTEXTMENU | 0 |
| 10 | in | CallWindowProcW | 78（TQuickEditToolbarPanel #10） | WM_CONTEXTMENU | （out は 19 行目） |
| 11 | def | DefWindowProcW | 78 | WM_CONTEXTMENU | — |
| 12 | in | DefWindowProcW | 53 | WM_CONTEXTMENU | （out は 18 行目） |
| 13 | in | CallWindowProcW | 53 | WM_CONTEXTMENU | （out は 17 行目） |
| 14 | def | DefWindowProcW | 53 | WM_CONTEXTMENU | — |
| 15 | in | DefWindowProcW | 52 | WM_CONTEXTMENU | （out は 16 行目） |
| 16 | out | DefWindowProcW | 52 | WM_CONTEXTMENU | 0 |
| 17 | out | CallWindowProcW | 53 | WM_CONTEXTMENU | 0 |
| 18 | out | DefWindowProcW | 53 | WM_CONTEXTMENU | 0 |
| 19 | out | CallWindowProcW | 78 | WM_CONTEXTMENU | 0 |
| 20 | in | CallWindowProcW | 79（TNewMenu、2 回目の入り） | WM_CONTEXTMENU | （out は 39 行目） |
| 21 | def | DefWindowProcW | 79 | WM_CONTEXTMENU | — |
| 22 | in | DefWindowProcW | 78 | WM_CONTEXTMENU | （out は 38 行目） |
| 23 | in | CallWindowProcW | 53 | WM_CONTEXTMENU | （out は 27 行目） |
| 24 | def | DefWindowProcW | 53 | WM_CONTEXTMENU | — |
| 25 | in | DefWindowProcW | 52 | WM_CONTEXTMENU | （out は 26 行目） |
| 26 | out | DefWindowProcW | 52 | WM_CONTEXTMENU | 0 |
| 27 | out | CallWindowProcW | 53 | WM_CONTEXTMENU | 0 |
| 28 | in | CallWindowProcW | 78 | WM_CONTEXTMENU | （out は 37 行目） |
| 29 | def | DefWindowProcW | 78 | WM_CONTEXTMENU | — |
| 30 | in | DefWindowProcW | 53 | WM_CONTEXTMENU | （out は 36 行目） |
| 31 | in | CallWindowProcW | 53 | WM_CONTEXTMENU | （out は 35 行目） |
| 32 | def | DefWindowProcW | 53 | WM_CONTEXTMENU | — |
| 33 | in | DefWindowProcW | 52 | WM_CONTEXTMENU | （out は 34 行目） |
| 34 | out | DefWindowProcW | 52 | WM_CONTEXTMENU | 0 |
| 35 | out | CallWindowProcW | 53 | WM_CONTEXTMENU | 0 |
| 36 | out | DefWindowProcW | 53 | WM_CONTEXTMENU | 0 |
| 37 | out | CallWindowProcW | 78 | WM_CONTEXTMENU | 0 |
| 38 | out | DefWindowProcW | 78 | WM_CONTEXTMENU | 0 |
| 39 | out | CallWindowProcW | 79（TNewMenu、2 回目の出り） | WM_CONTEXTMENU | 0 |
| 40 | out | DefWindowProcW | 79（TNewMenu、1 回目の出り） | WM_CONTEXTMENU | 0 |
| 41 | out | CallWindowProcW | 79 | WM_RBUTTONUP | 0 |
| 42 | out | DispatchMessageW | 79 | WM_RBUTTONUP | 0 |

注: 「（out は N 行目）」は、対応する out の行番号。対応は入れ子の順で取った。

- WM_CONTEXTMENU の in は 15 件、out は 15 件。out の ret は 15 件すべて 0。
- 同じ増分（`results.menuApi`）に menu-api の行は 0 件。

## 4. 対照（同じ実行）

- tquickedittoolbarpanel（#1）は、TNewMenu と同じ WM_CONTEXTMENU の段の後で、`TStepSeqForm` へ msg 0xB004 が届き、続けて `CreateWindowExW` が TTimerWindow と TQuickPopupMenuWindow を作った（両 DPR で新しい TQuickPopupMenuWindow 1 件。この連鎖の lid の 17・178・179 は 4k-dpr2 の記録の番号）。ただし `TrackPopupMenu` は 0 件で、取得系も 0 件。TQuickPopupMenuWindow の作成は、`TrackPopupMenu` を通らない経路である。
- tquickedittoolbarpanel-4（#4）と -10（#10）は、TNewMenu と同じく取得系も TrackPopupMenu も 0 件。-10 の中心は TNewMenu の上にあり（child は TNewMenu の hwnd）、件数は TNewMenu と一致する。

## 5. 取得系の行の読み方と限界

- `lift/runtime/ss_crash1_menu.c` の取得系の行（`menu-api: GetMenuItemCount <h>`・`GetSubMenu <h> pos=N` など）は、引数だけを出す。戻り値（ret）は出さない。戻り値を見るには、`lift/runtime/`（製品コード）の変更が要る。この Issue では製品コードを変えない。
- 今回の TRACE は、`ss_crash1_menu.c` の menu-api 行のうち、TrackPopupMenu・CreatePopupMenu と取得系の 6 つの関数だけを対象にする。他の menu-api（RemoveMenu・InsertMenuW など）は TRACE に含めていない。
- TRACE の正規表現は、取得系の行（`[err] ` の有無を含む）に当たることを、行の書式で確かめた。
- 取得系の件数 0 は、右クリックの後の 1200 ms の待機（シナリオの `WAIT_MS`）の間に出た行で数えた値。それより後に出るものは数えていない。

## 6. 受け入れの経路（前回の失敗と今回の対処）

- 前回の試行（attempt #1・#2）の judge の失敗は、`no bundle at .../lift/out-app/bundle/raw/ss-Oz (ss-build bundle)` だった。この VM にも `lift/out-app/bundle` が無かった。judge（`tools/harness/run-worker-judge.sh`）は `app/dist` を自動ビルドするが、engine の bundle は作らない。`worker.yml` は bundle をキャッシュから復元するだけで、復元が miss すると受け入れは同じ理由で失敗する。
- attempt #3 でも、この VM に `lift/out-app/bundle` と `app/dist` が無かった。`ss-build engine`（engine total 26.1 s）と `ss-build bundle` で bundle を作り、`npm --prefix app run build` で `app/dist` を作ってから、受け入れを 1 回実行した。§1 の出力は、その実行のものである。既存の `lift/target/release/ss-build` を使い、`cargo build --release` はしていない。
- 受け入れは `wrangler dev --local` を起動する。L-112・L-132（ローカルで `bws` と `wrangler` を実行しない）との関係は、前回の記録と同じく、この PR では解決しない。依頼者かハーネス側の判断として残す。`bws` は実行していない。

## 7. 読み取りの注意

- 数値は、受け入れ出力の JSON の `results`・`notes` と、標準エラーの行から転記した。推定で埋めていない。
- 4k-dpr1 と 4k-dpr2 は、wndproc の並びが一致した。lid の番号は DPR で違う（部品は同じ）。
- tquickedittoolbarpanel（#1）・-4・-10 の wndproc 行は、既存どおり 60 行で打ち切る（-4 は 52 行で、打ち切りに当たらなかった）。
- 180 字で切っている。tnewmenu の 42 行のうち、ret が見えない out 行は無かった。

## 8. 未了の項目

- TNewMenu の WM_CONTEXTMENU の 2 回目の区間（§3 の 20 行目から 39 行目まで）で、0 を返させた条件。その区間の中で menu-api 以外に何を呼んだか、どの値で分岐したかは、トレースの外にあり、この記録からは確認できない。
- 取得系の戻り値を読むには、`lift/runtime/ss_crash1_menu.c` で ret を出す変更が要る。製品コードの変更なので、別の Issue として上げる。
- 受け入れの bundle の供給（judge が bundle を持たない問題）と、`wrangler dev --local` の扱い（L-112・L-132）は、インフラ側の判断として残す。
