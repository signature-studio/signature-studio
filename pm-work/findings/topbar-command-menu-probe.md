# トップバーの上段 drop-down の押下計測（Issue #3182、#3163 の前提）

計測: `tools/e2e/scenarios/topbar/command-menu-probe.mjs`（4k-dpr1、既定のプロジェクトが開いた後の共有ページ、実マウスと実キーのみ、部品名は付けない）。
計測時の HEAD: `3e50394f`。シナリオはこの HEAD に追加し、`app/dist` は `npm --prefix app run build` で作った。
受け入れ: `node tools/e2e/run.mjs --area topbar --only topbar/command-menu-probe`（ok true、accepted true、エラー 0、ページの例外 0・コンソールエラー 0・失敗要求 0、停止 0、185241 ms）。

## 手順

1. 上段（y 0〜41）の部品を `_view-button.mjs` の `rowBlocks` で列挙した。背景は `#596267`、部品は 24 件。幅が 80 px を超える最初の部品は #2（x 4〜296、幅 293）で、中心は 150,20。
2. 中心を左クリックした。開いた drop-down（TQuickPopupMenuWindow、矩形 142,36 237x619）は `newWindows` で確かめ、矩形はウィンドウ表から読んだ（座標は決め打ちしない）。
3. drop-down の高さを 12 等分し、各帯の中央の点（x 260）を 1 点ずつ左クリックした。各点の前に drop-down を開き直した。
4. 押下後 1.2 秒待ち、ウィンドウ表と画面を読み、`closeNew` で開いたウィンドウと drop-down を閉じた。エンジンの停止は無かった（打ち切りなし）。

## 結果表

「変化」は drop-down の矩形内の変わった画素数 / 画面全体の変わった画素数。drop-down の矩形は 237x619 = 146703 画素。「残った」は押下後も drop-down が表に残っていること。

| 点 | 中心 (x,y) | 新しく開いたウィンドウ（先頭のウィンドウの class「題名」 矩形） | drop-down | 変化（drop-down 内 / 画面全体） | エンジン | 後始末 |
|---|---|---|---|---|---|---|
| 1 | 260,61 | なし | 閉じた | 146703 / 321416 | engine-idle | yes |
| 2 | 260,113 | なし | 閉じた | 146703 / 1782987 | engine-idle | yes |
| 3 | 260,164 | TPlugListForm「PlugList」 0,0 3840x2160（1 件） | 閉じた | 146703 / 8294397 | engine-idle | yes |
| 4 | 260,216 | TTouchKeybForm「Touch keyboard」 0,1971 802x189（ほか子 5 件） | 閉じた | 146703 / 1207033 | engine-idle | yes |
| 5 | 260,268 | TTestForm「Tests」 3273,1873 562x282（ほか子 6 件） | 閉じた | 146703 / 307774 | engine-idle | yes |
| 6 | 260,319 | TWelcomeWizard「Welcome to FL Studio - in ?trial mode?」 1483,794 874x573（ほか 12 件） | 閉じた | 146703 / 650234 | engine-idle | yes |
| 7 | 260,371 | なし | 閉じた | 146703 / 148175 | engine-idle | yes |
| 8 | 260,422 | TQuickPopupMenuWindow「」 377,410 155x179（子なし） | 残った | 4427 / 31908 | engine-idle | yes |
| 9 | 260,474 | TVectorPanel「」 6,1935 352x30（ほか 2 件） | 閉じた | 146314 / 703714 | engine-idle | yes |
| 10 | 260,526 | なし | 閉じた | 146239 / 435945 | engine-idle | yes |
| 11 | 260,577 | TVectorPanel「」 6,1829 352x106（1 件） | 閉じた | 146329 / 339953 | engine-idle | yes |
| 12 | 260,629 | TNotificationForm「」 3428,82 412x1889（ほか 6 件） | 閉じた | 146278 / 1088079 | engine-idle | yes |

「後始末 yes」は、`closeNew` の後に新しいウィンドウが 1 つも残らなかったこと。全 12 点で yes。

### ウィンドウの一覧（新しく開いたウィンドウの全件、表の「ほか」の内訳）

- 点 4: TTouchKeybForm「Touch keyboard」 0,1971 802x189。子: TNewCaption「Touch keyboard」 4,1975 794x23、TVectorPanel「」 6,1998 790x156 が 3 件、TQuickScrollBoxScroller「」 6,1998 790x15。
- 点 5: TTestForm「Tests」 3273,1873 562x282。子: TNewCaption「Tests」 3277,1877 554x26、TVectorPanel「Tests」 3280,1903 190x238、TQuickStringGrid「」 3290,1962 170x169、TQuickScrollBoxScroller「」 3443,1962 17x169、TVectorPanel「Log」 3478,1903 350x238、TQuickStringGrid「」 3488,1927 330x204。
- 点 6: TWelcomeWizard「Welcome to FL Studio - in ?trial mode?」 1483,794 874x573。子: TNewCaption（同題）、TWPControl「」 1490,823 860x537、TChooseTemplateModule「Start a new project」 1500,833 458x269、TQuickStringGrid、TQuickScrollBoxScroller、TDemoSongsModule「Load a demo project」 1500,1112 458x201、TQuickStringGrid、TQuickScrollBoxScroller、TAskGopherModule「」 1500,1323 458x27、TSelectEditionModule「Select an edition to trial」 1967,833 372x107、TNewsFeedModule「Online」 1967,965 372x348、TUnlockBuyModule「」 1967,1323 372x27。
- 点 8: 子メニューの TQuickPopupMenuWindow（上の表の 1 件）。押下後も drop-down は残った。
- 点 9: 表の先頭は TVectorPanel「」 6,1935 352x30。ほかは TQuickEdit「」 63,1938 248x23、TDataBrowserTree「」 13,145 351x1790。
- 点 12: 子: TNewCaption「」 3432,86 404x23、TQuickScroller「」 3434,145 13x1820、TDataBrowserTree「」 3434,145 392x1820、TVectorPanel「」 3434,109 400x36、TVectorPanel「」 3434,109 400x33、TQuickScroller「」 3821,145 13x1820。

## 読み取り

- drop-down は 12 点すべてで開き直せた。エンジンは全点で `engine-idle`、停止は無し（`engineStops` 0）。
- drop-down が閉じたのは 11 点（点 8 だけ残った）。
- 新しいウィンドウが開いたのは 8 点（3・4・5・6・8・9・11・12）。点 8 は子メニュー（TQuickPopupMenuWindow）で、drop-down は残った。
- ウィンドウが開かなかったのは 4 点（1・2・7・10）。drop-down の変化は矩形の全画素か、その近く（146239 〜 146703）で、drop-down が閉じたこと以外は、この記録からは読めない。
- ウィンドウの題名（PlugList、Touch keyboard、Tests、Welcome to FL Studio、Start a new project など）に、4 語（Undo・Save as・Render・Edit audio）のどれも現れなかった。ただし、保存やレンダリングが表のウィンドウを開かない場合は、この記録には現れない（画素の変化だけ）。
- 4 語の対応は、この記録だけからは決められない。#3163 が、この表の効果（ウィンドウの class・題名、画素の変化）から判定する。仮説「4 語は、ブロック 2 の drop-down の項目」は、この計測では確かめていない。

## 未了の項目

- 4 語と点の対応は未決定（#3163 が判定する）。
- 12 点は各帯の中央 1 点ずつである。帯は約 52 px の高さなので、1 つの帯に複数の項目が入っているかもしれない。その項目は押していない。
- 点 8 の子メニューの中身は押していない。
- 点 1・2・7・10 は、ウィンドウも drop-down 以外の変化も読めなかった。効果の有無（状態の変化）は未確認。
- 各点で一度ずつ押し、押した項目の状態を元に戻していない。プロジェクトの状態が変わった可能性がある。
- 点 6 の TWelcomeWizard と、点 3 の全画面の TPlugListForm は、`closeNew` で閉じた（後始末 yes）。
