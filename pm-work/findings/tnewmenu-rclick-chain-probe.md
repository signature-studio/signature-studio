# TNewMenu の右クリックの連鎖の段ごとの実測（Issue #2986、#2886 の診断）

計測: `tools/e2e/scenarios/topbar/rclick-chain-probe.mjs`（displays は 4k-dpr2 だけ。DPR 1 の記録は対象外）。
受け入れコマンド: `node tools/e2e/run.mjs --only topbar/rclick-chain-probe --displays 4k-dpr2`。
基準の HEAD: `bebec6ad`（作業ブランチ `agent/issue-2986`）。製品コード（`app/`・`lift/`・`tools/`・`guard/`・`spec/`）は `f19624b7` と同じで、差分は本ファイルだけ。

## 結論

- 受け入れは通った（`ok true`、`engine-idle`、`accepted true`）。この実行で probe の数値が取れた。
- TNewMenu（lid 79）の右クリックでは、押下と右ボタン解放を TNewMenu が受け取り、WM_CONTEXTMENU は TNewMenu と親の鎖で処理されて戻った（in 15・out 15）。TrackPopupMenu・CreatePopupMenu・CreateWindow は 0 件で、新しい TQuickPopupMenuWindow は出なかった。
- 記録から言える止まった段は「TNewMenu の WM_CONTEXTMENU の処理が戻った後、TrackPopupMenu より前」である。どの処理がポップアップを開かないと決めたかは、この記録からは確認できない。
- 同じ実行の対照（tquickedittoolbarpanel #1）は、同じ WM_CONTEXTMENU の段の後で TQuickPopupMenuWindow を 1 件作る。tquickedittoolbarpanel-10 の中心は TNewMenu の上にあり、件数は tnewmenu と同じ。tquickedittoolbarpanel-4 はポップアップを作らないが、経路は tnewmenu と違う（自身で ret 0x1 を返す）。
- Issue #2964 試行 2 の `under the centre CANVAS` の入力先は、この記録では TNewMenu（input の child `0x7f99013c`）である。CANVAS は DOM 要素の名前で、同じものかはこの記録では確認できない（5 節）。

## 1. 実行

| 項目 | 値 |
|---|---|
| 受け入れコマンド | `node tools/e2e/run.mjs --only topbar/rclick-chain-probe --displays 4k-dpr2`（フォアグラウンドで 1 回） |
| 事前処理 | `npm --prefix app run build` を 1 回（`app/dist` が無かったため。judge の自動ビルドと同じ。6 節） |
| 基準の HEAD | `bebec6ad` |
| ok | true |
| engineState | engine-idle（errors 0/0/0、stuck 0） |
| 所要時間 | シナリオ 35451 ms。実行全体は、ログの時刻で 16:38:35 から 16:39:48 まで（bundle の投入を含む） |
| 終了 | `rows 1, accepted true`。終了コードは 0 と読める（`tools/e2e/run.mjs` は accepted が真のとき 0 を返す。ツールは非ゼロの終了を表示する。終了コードの値そのものは取っていない） |

標準エラーと標準出力の JSON 以外（改変なし）:

```
16:38:35 seeded 611 objects, 516176408 bytes, into the local bucket
16:38:36 delivery a: wrangler dev --local on http://127.0.0.1:32771, the page on http://127.0.0.1:44143 (Access in front)
16:38:36 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
16:38:40 4k-dpr2 (DPR 2): the page started
16:39:12 4k-dpr2 (DPR 2): project open (state engine-idle)
16:39:48 topbar/rclick-chain-probe (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 35451 ms
16:39:48 rows 1, accepted true
```

標準出力の 1 行の JSON（全文）は長いため載せない。以下は、その JSON の `notes` の 4 件をそのまま写したもの:

```
tquickedittoolbarpanel (TQuickEditToolbarPanel #1): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 0; WM_CONTEXTMENU in 1 out 0; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 2; new TQuickPopupMenuWindow 1; lines received 574
tnewmenu (TNewMenu #1): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 96
tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4): input WM_CONTEXTMENU 1; WM_RBUTTONUP in 1 out 1; WM_CONTEXTMENU in 1 out 1; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 74
tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10): input WM_CONTEXTMENU 8; WM_RBUTTONUP in 2 out 2; WM_CONTEXTMENU in 15 out 15; TrackPopupMenu 0; CreatePopupMenu 0; CreateWindow 0; new TQuickPopupMenuWindow 0; lines received 98
```

## 2. tnewmenu の行

| 項目 | 記録 |
|---|---|
| 押した点（guest px） | (301, 41)。ウィンドウ一覧の矩形の中心（8 + 586 / 2、8 + 66 / 2） |
| ウィンドウ一覧の矩形 | lid 79、x 8、y 8、w 586、h 66（DPR 2） |
| input: WM_CONTEXTMENU の target と child | 8 行。child は 8 行とも `0x7f99013c`（TNewMenu 自身）。target は順に `0x7f99013c`・`0x7f9900d0`・`0x7f9900d4`・`0x7f9900d0`・`0x7f990138`・`0x7f9900d0`・`0x7f9900d4`・`0x7f9900d0`（lid では 79・52・53・52・78・52・53・52） |
| WM_RBUTTONUP の in と out | in 2、out 2。out の ret は確認できない（results.wndproc は 60 行で打ち切られ、この out 行は含まれない） |
| WM_CONTEXTMENU の in と out | in 15、out 15。見えている out 8 件の ret は、すべて 0。残りの 7 件の ret は確認できない |
| TrackPopupMenu・CreatePopupMenu・CreateWindow | 0・0・0 |
| 新しい TQuickPopupMenuWindow | 0（新しいウィンドウは 0 件） |

hwnd と lid の対応（results の wndproc 行から）: `0x7f99013c` = 79 TNewMenu、`0x7f990138` = 78 TQuickEditToolbarPanel（#10）、`0x7f9900d4` = 53 TQuickEditToolBar、`0x7f9900d0` = 52 TQuickControlBar、`0x7f990038` = 14 TFruityLoopsMainForm。TNewMenu の親の鎖は 79 → 78 → 53 → 52 → 14 である。

## 3. 止まった段

| 段 | この記録で言えること |
|---|---|
| 押下 | 届いた。TNewMenu（lid 79）に WM_RBUTTONDOWN（wp 0x2）が DispatchMessageW から入り、その out の ret は 0 |
| 右ボタン解放 | TNewMenu に WM_RBUTTONUP が 2 件（in）届いた。その中で WM_CONTEXTMENU が起きた。WM_RBUTTONUP の out の ret は確認できない |
| TNewMenu の WM_CONTEXTMENU | 届いた（in 15、out 15）。60 行の範囲では、TNewMenu の WM_CONTEXTMENU は 2 回入った（1 回目は DefWindowProcW、2 回目は CallWindowProcW）。親の鎖（78・53・52）へ渡り、見えている out の ret は 0。TNewMenu 自身の out の ret と、lid 14 までの処理は、60 行の外で確認できない |
| TrackPopupMenu | 呼ばれていない（件数 0）。メニュー API のトレースは右クリックの前から on にした。記録の範囲では、この段に進んでいない |
| TQuickPopupMenuWindow | 出なかった（解放の後 1500 ms で数え、新しいウィンドウは 0 件） |

止まった段（記録から言えること）: TNewMenu の WM_CONTEXTMENU の処理が、見えている範囲で 0 を返して戻り、TrackPopupMenu・CreatePopupMenu・CreateWindow の段に進まなかった。どの処理がポップアップを開かないと決めたかは、この記録からは確認できない。

## 4. 比較（同じ実行）

| 部品 | 矩形（x, y, w, h） | 中心（guest px） | 中心の下の子（input の child） | input | RBUTTONUP in / out | WM_CONTEXTMENU in / out | TrackPopupMenu / CreatePopupMenu | CreateWindow | 新しい TQuickPopupMenuWindow |
|---|---|---|---|---|---|---|---|---|---|
| tquickedittoolbarpanel（#1、対照） | 1722, 0, 344, 82 | (1894, 41) | `0x7f9900d8`（lid 54 自身） | 1 | 1 / 0 | 1 / 0 | 0 / 0 | 2 | 1 |
| tquickedittoolbarpanel-4 | 1800, 82, 70, 82 | (1835, 123) | `0x7f990120`（lid 72 自身） | 1 | 1 / 1 | 1 / 1 | 0 / 0 | 0 | 0 |
| tquickedittoolbarpanel-10 | 2, 0, 600, 82 | (302, 41) | `0x7f99013c`（TNewMenu、lid 79） | 8 | 2 / 2 | 15 / 15 | 0 / 0 | 0 | 0 |
| tnewmenu | 8, 8, 586, 66 | (301, 41) | `0x7f99013c`（lid 79 自身） | 8 | 2 / 2 | 15 / 15 | 0 / 0 | 0 | 0 |

tnewmenu と同じ段で止まるか（記録から）:

- tquickedittoolbarpanel-10: 中心は TNewMenu の上にあり（child `0x7f99013c`）、入力の宛先も件数も tnewmenu と同じ。同じ段で止まる。-10 の矩形は TNewMenu を含み、TNewMenu は -10 の子である。
- tquickedittoolbarpanel-4: 新しいポップアップ・TrackPopupMenu・CreatePopupMenu はいずれも 0 で、ここまでは tnewmenu と同じ。ただし経路が違う。WM_CONTEXTMENU を自身の DefWindowProcW で受けて ret 0x1 で返し、親へ渡った記録は無い。tnewmenu は親の鎖へ渡って ret 0 で戻った。よって、同じ段で止まるとは言えない。
- tquickedittoolbarpanel（#1、対照）: 同じ WM_CONTEXTMENU の段の後で、TStepSeqForm（lid 17、Channel rack）へ msg 0xB004 が 1 件届き、続けて CreateWindowExW が TTimerWindow（lid 178）と TQuickPopupMenuWindow（lid 179）を作った。新しい TQuickPopupMenuWindow は 1 件出た。tnewmenu より先の段（ポップアップの作成）まで進んでいる。このとき WM_CONTEXTMENU の out は記録されていない（in 1、out 0）。

## 5. Issue #2964 試行 2 の CANVAS との関係

- 試行 2 の判定出力（4k-dpr2、DPR 2、`rect 8,8 586x66 ... under the centre CANVAS`）の矩形は、今回の tnewmenu の矩形と同じである。同じ点を見ていると読めるが、中心の座標は試行 2 の記録からは直接確かめられない。
- `under` は DOM の要素（`document.elementFromPoint` の結果。`tools/e2e/lib/topbar.mjs` の `elementAt`）で、Win32 のウィンドウではない。
- 今回の input: WM_CONTEXTMENU の child は `0x7f99013c`（TNewMenu 自身、lid 79）である。`lift/runtime/ss_input.c` の `contextmenu_send` の注釈では、child は「ボタンを放した先のウィンドウ」と定義されている。
- よって、TNewMenu の中心で入力を受けたウィンドウは TNewMenu である。CANVAS と TNewMenu が同じものかは、この記録では確認できない（DOM 要素と HWND の対応は記録していない）。試行 2 には input の行が無いため、試行 2 の child は確かめられない。

## 6. 受け入れの経路と前回の記録

- `node tools/e2e/run.mjs` は `app/dist` を作らない。配信の `wrangler dev` は `app/dist` を読む。自動ビルドは `tools/e2e/run.sh`（`app/dist/index.html` が無いとき）と `tools/harness/run-worker-judge.sh`（judge の受け入れの前）にある。
- 前回の記録（`bebec6ad` の本ファイル）は、`app/dist` が無い状態で配信段（`wrangler dev` の終了）で止まったものである。今回は judge と同じ `npm --prefix app run build` を 1 回行ってから受け入れを実行し、配信段を通った（served headers の `match` は true）。
- bundle は既存の `lift/out-app/bundle` を使った（611 件を投入）。`ss-build` は実行していない。
- 受け入れは `wrangler dev --local` を起動する。AGENTS.md の「ローカルで `bws` と `wrangler` を実行しない」（L-112・L-132）との関係は、この PR では解決しない。受け入れを実行する場所（CI のみか、作業者の VM でも可か）は依頼者かハーネス側の判断として Issue へ上げる。本記録は作業者の VM で 1 回実行した結果である。`bws` は実行していない。

## 7. 読み取りの注意

- 数値は、この実行の JSON（counts・rect・centre・notes・results）から転記した。推定で埋めていない。
- `results.wndproc` は先頭 60 行で打ち切られる。tnewmenu の増分の wndproc 行は 72 行（trace 行 80 から input 8 行を除く）で、打ち切りの外の行の ret は確認できない。件数（counts）は打ち切りの前の全行で数えた値である。
- 右ボタンは rightClick の 1000 ms の保持の後に解放される。解放の後は rightClick の 300 ms と probe の 1200 ms の、計 1500 ms の待機の後に数えた。1500 ms より遅く出るものは数えていない。
- 4k-dpr2 だけ。DPR 1 は対象外。

## 8. 未了の項目

- TNewMenu の WM_CONTEXTMENU の中で、どの処理がポップアップを開かないと決めるか。この記録の範囲外である。次に取るなら、TNewMenu の WM_CONTEXTMENU の 2 回目（CallWindowProcW の先）と、その out の ret。打ち切り（60 行）を増やすのは probe の変更になるため、本 Issue（診断のみ）では行わない。
- 受け入れを実行する場所（L-112・L-132 と `wrangler dev --local` の関係）の判断。依頼者かハーネス側。
- 試行 2 の child の確認は、試行 2 の記録からはできない。今回の実行の child は TNewMenu である。
