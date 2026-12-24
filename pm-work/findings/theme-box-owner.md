# ボックスの所有者の計測（Issue #3099、#2338 の Dark・Ash タイルを覆うボックス）

計測: `tools/e2e/scenarios/visual/theme-box-owner-probe.mjs`（4k-dpr1、Settings の Theme ページ、`ownPage`）。計測時の HEAD は `495d94edfcdc`（`lift/runtime/ss_webview2.c` の painted 行と hwnd 行を `wemit` に変えた commit）。作業ツリーは clean。

GitHub Actions run URL: 取得できなかった。この作業環境には `GITHUB_RUN_ID` などの GitHub Actions 環境変数が無く、run URL を特定できない。下の受け入れ出力は、この作業環境で既存の `lift/target/release/ss-build` により `engine` → `bundle` → `npm --prefix app run build` の順に作ったバンドルに対する実行。前回の run `51647210546` は HEAD `8b99d8373604` の計測であり、この結果とは別物。

受け入れ: `node tools/e2e/run.mjs --only visual/theme-box-owner-probe` は終了して `rows 1, accepted true`（19:53:33 に開始、19:55:22 に完了、`ms` は 107439）。probe の `ok` は常に真のため、この通過はボックスの有無の根拠にならない。

## 結論

- ボックスの所有者: 未確定。この計測では、箱の範囲（x 1646 から 2194、y 763 から 1442）にデスク色 `#05070a` の画素が押下前も押下後も 0 で、箱の中央 (1920, 1100) もデスク色ではなかった（押下前 `#484c4f`、押下後 `#1c2125`）。帰属先の面が観測されなかったため、controller も窓も確定できない。唯一の painted 記録（controller id 1、矩形 x 0 から 363、y 145 から 2153）は箱と重ならず、中央を覆う controller もログになかった。
- Ash の点（tile 6、(1717, 1069)）: 箱の中（座標が箱の内側）。画素は `#454545` でデスク色ではなく、最上位は Settings ウィンドウ（lid 22 `TMIDIForm`、drawn 2 of 2）。

## 補足

- この計測では箱のデスク色を観測できなかったため、#2338 の箱はこの計測（4k-dpr1、この HEAD）では確認できなかった。
- 画素の読みは、最上位の窓の上に見えた色である。押下前は Settings ウィンドウ（lid 22、x 1586 から 2253、y 630 から 1529）が箱の全体を覆い、押下後は main の窓（lid 14）が全面を覆っていた。そのため、どちらの読みも箱の下の面を直接は見ていない。
- WebView2 デバッグログの上限（`WebView2 debug log cap`）は今回の計測では到達しなかった（`cap not seen`）。上限を超えた後に painted 行と hwnd 行が残ることは実測していない。今回の出力では、painted 行（id 1）と hwnd の値 `0x7f9901b0` の両方が取れている。
- この run では `controller covering` の行は出ていない（中央を覆う controller が無いため、`controllers covering the box centre: none in the log` のみ）。

## probe の注記（raw）

受け入れ出力の `notes` のうち、`box origin`・`painted line`・`hwnd`・`WebView2 debug log cap`・`controllers covering`・`after Dark press` を含む行を、出力順に掲載する。

```text
no press: engine log: 4437 lines, this reading from line 4187; WebView2 debug log cap not seen (the cap applies to the other debug lines; the painted, put_Bounds, Close and put_ParentWindow hwnd lines are written outside it, the CreateCoreWebView2Controller line is not)
no press: painted line 3822: [err] webview2: put_Bounds (ICoreWebView2Controller) id=1 painted 731276 pixels with the desk colour (no window painted them); bounds RECT (left, top, right, bottom) 0,0,364,2009, client origin 0,145, desk rect (x 0, y 145, w 364, h 2009), hwnd 0x7f9901b0
no press: controllers covering the box centre: none in the log
no press: box origin: 未確定（箱の中央がデスク色ではない）
after Dark press: settings window: none (closed after the press)
after Dark press: Dark tile (tile 8) pressed by pickTheme; its point is not read after the press (the Settings window is closed)
after Dark press: theme (the tile of Dark pressed); theme files named in the engine log from line 4447: Dark; before line 4447: __current, DEDZII Light, DEDZII, PPRIIME Dark, PPRIIME Light, Veela, Ash, Dark orange, Dark, Light cherry, Light pear, Light tangerine, Sytrus, Ultra green (not necessarily the active theme)
after Dark press: box (guest px x 1686 to 2154, y 803 to 1402): desk-colour pixels in x 1646 to 2194, y 763 to 1442: 0, bounding box none
after Dark press: box centre (1920, 1100): #1c2125 (rgb 28, 33, 37), desk colour no
after Dark press: box inside top-left (1700, 820): #22272b (rgb 34, 39, 43), desk colour no, topmost window lid 14 TFruityLoopsMainForm, drawn 1 of 1
after Dark press: box inside bottom-right (2140, 1385): #101519 (rgb 16, 21, 25), desk colour no, topmost window lid 14 TFruityLoopsMainForm, drawn 1 of 1
after Dark press: box outside left (1670, 1100): #22272b (rgb 34, 39, 43), desk colour no, topmost window lid 14 TFruityLoopsMainForm, drawn 1 of 1
after Dark press: box outside right (2170, 1100): #000307 (rgb 0, 3, 7), desk colour no, topmost window lid 14 TFruityLoopsMainForm, drawn 1 of 1
after Dark press: box outside above (1920, 790): #1c2125 (rgb 28, 33, 37), desk colour no, topmost window lid 14 TFruityLoopsMainForm, drawn 1 of 1
after Dark press: box outside below (1920, 1415): #1c2125 (rgb 28, 33, 37), desk colour no, topmost window lid 14 TFruityLoopsMainForm, drawn 1 of 1
after Dark press: window over the box: lid 14 TFruityLoopsMainForm "FL Studio 2026" rect (x 0, y 0, w 3840, h 2160), drawn 1 of 1 (1 = bottom), covers the centre: yes
after Dark press: engine log: 4504 lines, this reading from line 4447; WebView2 debug log cap not seen (the cap applies to the other debug lines; the painted, put_Bounds, Close and put_ParentWindow hwnd lines are written outside it, the CreateCoreWebView2Controller line is not)
after Dark press: controllers closed in the log (dropped from the bounds): none
after Dark press: painted line 3822: [err] webview2: put_Bounds (ICoreWebView2Controller) id=1 painted 731276 pixels with the desk colour (no window painted them); bounds RECT (left, top, right, bottom) 0,0,364,2009, client origin 0,145, desk rect (x 0, y 145, w 364, h 2009), hwnd 0x7f9901b0
after Dark press: fle: webview2 area line 4491 (this reading): [err] fle: webview2 area: 731276 pixels given the desk colour after a write to lid 14 (Issue #1483)
after Dark press: controllers covering the box centre: none in the log
after Dark press: box origin: 未確定（箱の中央がデスク色ではない）
after Dark press: settings window closed: true
```

Dark と Ash の点（同じ書式、`no press`。Ash の点は今回の probe で加えた注記）:

```text
no press: Dark tile (tile 8) point (2123, 1069): #33363b (rgb 51, 54, 59), desk colour no, inside the box: yes, topmost window lid 22 TMIDIForm, drawn 2 of 2
no press: Ash tile (tile 6) point (1717, 1069): #454545 (rgb 69, 69, 69), desk colour no, inside the box: yes, topmost window lid 22 TMIDIForm, drawn 2 of 2
```
