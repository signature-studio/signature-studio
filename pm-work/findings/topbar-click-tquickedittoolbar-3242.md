# 編集ツールバー本体の左クリック（Issue #3242）

## 結論

- 受け入れコマンド `node tools/e2e/run.mjs --only topbar/click-tquickedittoolbar` を、この HEAD の作業者ジョブ（GitHub Actions の runner）で実行し、`accepted true` を得た。4 行（4k-dpr1、4k-random の 1.66、4k-random の 1.57、4k-dpr2）すべてで `ok true`、押下の到達先が部品（`reached true`）、効果あり（`changed true`、`attributedChange true`、`opened none`）。
- 4k-dpr2 の行: 押下点 1397,40、判定区域 1266,0 264x82。押下前後で区域の画素が変わり、押下前後の対照（control）には変化がなかった。到達先は lid 53 TQuickEditToolBar（部品自身）。
- `expectFail: 'new'` は外した。

## 旧版の判定区域について確かめたこと

旧版（`origin/main`）の判定区域は、部品の左端から、部品配下の表示中の子のうち最も左にあるものの左端までだった。この区域は子の位置だけで決まるため、実行ごとに幅が変わる。

- 記録 1（`pm-work/findings/topbar-lclick-toolbar-body-grid.md`、DPR 2、部品 lid 53）: 最も左の表示中の子（TQuickEditToolbarPanel lid 78）が x=2 から始まり、判定区域は 0,0 2x82（幅 2 px）だった。区域内で押した 2 点（(0,0)、(0,77)）は、押下前後の 9×9 に変化がなかった。
- 記録 2（`docs/topbar-click-probe-2792.md`、別の HEAD、DPR 2）: 同じ部品の子のウィンドウは x 602 以上に並んでいた。子の位置は実行ごとに変わる。

旧版が DPR 2 で不合格になった CI の記録は、この作業では確認していない。確かめたのは、旧版の区域が記録 1 の実行で幅 2 px の左端の帯だったことだけである。

## 覆われていない点を押したときの記録

`pm-work/findings/topbar-lclick-toolbar-body-grid.md`（DPR 2）:

- 覆われていない点 40 点を押し、40 / 40 で部品（lid 53）に届いた（最終の window が部品、`WM_LBUTTONDOWN` が部品に届いた）。
- 押下前 1 秒間の自発変化は 0 / 40。押下前後の 9×9 の変化は 32 / 40。
- 9×9 は隣のウィンドウの画素も含むため、変化の持ち主が部品だとは断定できない。

## 変更の内容（`origin/main` との差分）

1. 判定区域: 旧版の「部品の左端から最も左の子まで」を、中段の行で他の表示中のウィンドウに覆われない最長の連続区間を選び、上下に広げた矩形（`exposedArea`）に変えた。押下点はその中心。区域は子の位置に依存しない。
2. 到達の確認: 押下の最終 hwnd（トレースの `final=`）が部品の lid と一致することを必須にした（`reached`）。上の記録で覆われていない点は 40 / 40 で部品に届いたため、この条件で不合格になる根拠はない。子のウィンドウが押下を取った場合に、その効果を部品の効果と数えないために入れた。
3. 押下の経路: 旧版は `guest.click(c.x, c.y)`（移動、押下、解放）。新版は同じ点へ移動し、1.2 秒待って hover を落ち着かせてから、押下前（before）と対照（control）を取り、`guest.press(p, 'left', 1)` で押下する。事象列（移動、押下、解放）は同じで、違いは対照が移動後の hover を含むことだけである。hover による変化を押下の効果と区別するための変更。
4. 判定の条件は `gradePartOperation` のまま変えていない。`clearPoint` は外部から import されていなかった（`grep` で確認）。

## 今回の受け入れで確かめていないこと

- 旧版（`origin/main`、`expectFail: 'new'`）を、この HEAD と同じ実行で走らせていない。新旧の比較は記録していない。
- 区域の画素変化の持ち主（部品か、部品の下にある親のウィンドウ）は区別していない。判定は区域の画素だけを見る（`gradePartOperation` の仕様）。
- rclick・wheel の同部品シナリオは、この作業では実行していない。差分は本シナリオのファイルだけで、どのシナリオもこのファイルを import していない。

## 受け入れ出力（改変なし）

標準エラー（進行行）:

```text
07:14:08 seeded 669 objects, 759541054 bytes, into the local bucket
07:14:09 delivery a: wrangler dev --local on http://127.0.0.1:43267, the page on http://127.0.0.1:36657 (Access in front)
07:14:09 served headers {"match":true,"accessGate":true,"wireContentEncoding":"br"}
07:14:10 4k-dpr1 (DPR 1): the page started
07:14:46 4k-dpr1 (DPR 1): project open (state engine-idle)
07:15:14 topbar/click-tquickedittoolbar (4k-dpr1, DPR 1): ok true, engine engine-idle, errors 0/0/0, stuck 0, 28132 ms
07:15:14 4k-random (DPR 1.66): the page started
07:15:50 4k-random (DPR 1.66): project open (state engine-idle)
07:16:18 topbar/click-tquickedittoolbar (4k-random, DPR 1.66): ok true, engine engine-idle, errors 0/0/0, stuck 0, 27846 ms
07:16:18 4k-random (DPR 1.57): the page started
07:16:54 4k-random (DPR 1.57): project open (state engine-idle)
07:17:21 topbar/click-tquickedittoolbar (4k-random, DPR 1.57): ok true, engine engine-idle, errors 0/0/0, stuck 0, 27609 ms
07:17:22 4k-dpr2 (DPR 2): the page started
07:17:58 4k-dpr2 (DPR 2): project open (state engine-idle)
07:18:26 topbar/click-tquickedittoolbar (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 28116 ms
07:18:26 rows 4, accepted true
```

標準出力（JSON）の各行の `notes` の先頭（そのまま）:

```text
tquickedittoolbar click at 698,20 (centre of the exposed toolbar body; dpr 1; area 633,0 132x41): effect (holders lid 14 TFruityLoopsMainForm, lid 50 TQuickControlBar (child), lid 51 TQuickEditToolBar (child); window the press reached lid 51 TQuickEditToolBar (the part); picture changed; opened none; part rect 0,0 3839x41, area colours 314; under the point CANVAS)
tquickedittoolbar click at 1222,35 (centre of the exposed toolbar body; dpr 1.659999966621399; area 1107,0 231x71): effect (holders lid 14 TFruityLoopsMainForm, lid 52 TQuickControlBar (child), lid 53 TQuickEditToolBar (child); window the press reached lid 53 TQuickEditToolBar (the part); picture changed; opened none; part rect 0,0 3839x72, area colours 396; under the point CANVAS)
tquickedittoolbar click at 1046,30 (centre of the exposed toolbar body; dpr 1.5700000524520874; area 949,0 196x61): effect (holders lid 14 TFruityLoopsMainForm, lid 52 TQuickControlBar (child), lid 53 TQuickEditToolBar (child); window the press reached lid 53 TQuickEditToolBar (the part); picture changed; opened none; part rect 0,0 3839x62, area colours 509; under the point CANVAS)
tquickedittoolbar click at 1397,40 (centre of the exposed toolbar body; dpr 2; area 1266,0 264x82): effect (holders lid 14 TFruityLoopsMainForm, lid 52 TQuickControlBar (child), lid 53 TQuickEditToolBar (child); window the press reached lid 53 TQuickEditToolBar (the part); picture changed; opened none; part rect 0,0 3839x82, area colours 385; under the point CANVAS)
```
