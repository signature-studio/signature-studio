# トップバー部品の中心での右クリック（4k-dpr2）の実測記録

- 関連 Issue: #2870（診断シナリオの実測）、#2779（診断シナリオ `topbar/rclick-centre-probe`）、#2861（`twpcontrol` 系）、#2862（`tnewmenu`・`tquickedittoolbarpanel-4`・`tquickedittoolbarpanel-10`）
- シナリオ: `topbar/rclick-centre-probe`（表示名 `4k-dpr2`）
- 状態: 実測済み。E2E の JSON 行の値を、そのまま写した。原因の結論は書かない（修正は別 Issue で行う）。

## 実行の経過

作業者 VM 内で次の順に実行した。いずれもフォアグラウンドで完了した。

1. `lift/target/release/ss-build engine`（`PATH` に `$RUNNER_TEMP/wasm-tc/bin` を通した）: exit 0。`engine total took 1982.9 s`。
2. `lift/target/release/ss-build bundle`: exit 0。`lift/out-app/bundle/raw/ss-Oz` と `lift/out-app/bundle/br/ss-Oz` を作った（upload はしない）。
3. `bash tools/e2e/run.sh --only topbar/rclick-centre-probe --displays 4k-dpr2 > .tmp-rclick-centre.jsonl`: exit 0。`accepted true`（標準エラー出力の最後の行）。`app/dist/index.html` は `run.sh` が `npm --prefix app run build` で作った。

E2E の結果（JSON 行の `display` と `scenarios[0]`）:

- 表示: 3840 x 2160 px、DPR 2、CSS px 1920 x 1080
- `servedHeadersMatch`: true（配信: `a`、`wireContentEncoding`: `br`）
- シナリオ: `ok` true、`engineState` は `engine-idle`、`pageErrors` 0、`consoleErrors` 0、`failedRequests` 0、`stuckToasts` 0、`engineStops` 0、`error` は null、`ms` は 65203

## notes 行（E2E の出力を改変せずに写した）

```text
twpcontrol (TWPControl #1) lid 16 at 747,164 3093x1996, centre 2293.5,1162, dpr 2; holders lid 16 TWPControl, lid 22 TFXForm, lid 42 TEventEditForm, lid 86 TVectorPanel; topmost lid 86 TVectorPanel; right click: pops 0, no menu holds the centre; left open 0
twpcontrol-2 (TWPControl #2) lid 51 at 0,164 731x1996, centre 365.5,1162, dpr 2; holders lid 51 TWPControl, lid 68 TSampleListForm, lid 107 TVectorPanel, lid 108 TEdgeBrowser; topmost lid 108 TEdgeBrowser; right click: pops 0, no menu holds the centre; left open 0
twpcontrol-3 (TWPControl #3) lid 90 at 2079,220 224x82, centre 2191,261, dpr 2; holders lid 16 TWPControl, lid 42 TEventEditForm, lid 90 TWPControl; topmost lid 90 TWPControl; right click: pops 0, no menu holds the centre; left open 0
tnewmenu (TNewMenu #1) lid 79 at 8,8 586x66, centre 301,41, dpr 2; holders lid 52 TQuickControlBar, lid 53 TQuickEditToolBar, lid 78 TQuickEditToolbarPanel, lid 79 TNewMenu; topmost lid 79 TNewMenu; right click: pops 0, no menu holds the centre; left open 0
tquickedittoolbarpanel-4 (TQuickEditToolbarPanel #4) lid 72 at 1800,82 70x82, centre 1835,123, dpr 2; holders lid 52 TQuickControlBar, lid 69 TQuickEditToolBar, lid 72 TQuickEditToolbarPanel; topmost lid 72 TQuickEditToolbarPanel; right click: pops 0, no menu holds the centre; left open 0
tquickedittoolbarpanel-10 (TQuickEditToolbarPanel #10) lid 78 at 2,0 600x82, centre 302,41, dpr 2; holders lid 52 TQuickControlBar, lid 53 TQuickEditToolBar, lid 78 TQuickEditToolbarPanel, lid 79 TNewMenu; topmost lid 79 TNewMenu; right click: pops 0, no menu holds the centre; left open 0
```

## 実測表（6 部品）

| 部品 | Issue | found | 部品の矩形（lid） | 中心の座標 | 中心を覆うウィンドウ（lid / cls） | 最前面のウィンドウ（lid / cls） | dpr | メニューが中心を覆ったか（menuAtPoint） |
|---|---|---|---|---|---|---|---|---|
| `twpcontrol` | #2861 | true | 747,164 3093x1996（lid 16） | 2293.5, 1162 | lid 16 TWPControl / lid 22 TFXForm / lid 42 TEventEditForm / lid 86 TVectorPanel | lid 86 TVectorPanel | 2 | false（pops 0） |
| `twpcontrol-2` | #2861 | true | 0,164 731x1996（lid 51） | 365.5, 1162 | lid 51 TWPControl / lid 68 TSampleListForm / lid 107 TVectorPanel / lid 108 TEdgeBrowser | lid 108 TEdgeBrowser | 2 | false（pops 0） |
| `twpcontrol-3` | #2861 | true | 2079,220 224x82（lid 90） | 2191, 261 | lid 16 TWPControl / lid 42 TEventEditForm / lid 90 TWPControl | lid 90 TWPControl | 2 | false（pops 0） |
| `tnewmenu` | #2862 | true | 8,8 586x66（lid 79） | 301, 41 | lid 52 TQuickControlBar / lid 53 TQuickEditToolBar / lid 78 TQuickEditToolbarPanel / lid 79 TNewMenu | lid 79 TNewMenu | 2 | false（pops 0） |
| `tquickedittoolbarpanel-4` | #2862 | true | 1800,82 70x82（lid 72） | 1835, 123 | lid 52 TQuickControlBar / lid 69 TQuickEditToolBar / lid 72 TQuickEditToolbarPanel | lid 72 TQuickEditToolbarPanel | 2 | false（pops 0） |
| `tquickedittoolbarpanel-10` | #2862 | true | 2,0 600x82（lid 78） | 302, 41 | lid 52 TQuickControlBar / lid 53 TQuickEditToolBar / lid 78 TQuickEditToolbarPanel / lid 79 TNewMenu | lid 79 TNewMenu | 2 | false（pops 0） |

表の読み方:

- found: JSON 行に `found` のキーは出力されない。シナリオの `ok` は「6 部品すべての found が真」を表し、その `ok` が true だったので、6 部品とも true とした。6 部品すべてに矩形の値が出力されている。
- 部品の矩形と中心の座標: JSON の `rect` と `centre`（中心は矩形の x + w / 2、y + h / 2）。
- 中心を覆うウィンドウ: JSON の `holders`。右クリックの前に表示中（`vis`）で、中心を含む子ウィンドウの一覧。部品自身も含まれる。
- 最前面のウィンドウ: JSON の `topmost`。
- dpr: JSON の `dpr`（押下時点の `window.devicePixelRatio`）。
- メニューが中心を覆ったか: JSON の `menuAtPoint`。右クリック後に新しく出たポップアップ（`pops`）が中心を覆ったかどうか。6 部品とも `pops` は 0 で、`menus` と `others` は空だった。`leftOpen` も 6 部品とも 0。

## 次に必要なこと

- この記録は観測の値だけを載せる。中心を覆うウィンドウ・DPI の食い違い・メニュー生成の分岐のどれが原因かは、この記録では判断しない。
- 原因の調査と修正は別 Issue で行う。
