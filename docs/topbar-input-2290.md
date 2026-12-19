# #2290: トップバー中央と出力モニターの入力調査

## HEAD での再現

Attempt 19 の開始時点 (`5b1a2961`) で指定の受け入れコマンドを実行した。DPR 1、1.79、2.8、2 の全行で、`tquickedittoolbarpanel` の左クリックとホイールは `ok: false`、`animating: false`、`changed: false`、`opened: []` だった。`tquickedittoolbar` 本体の 2 件は全行で `ok: true` だったが、いずれも `animating: true` だった。ランナーの `accepted true` は、パネル 2 件を `expectFail: 'new'` で許容した結果であり、4 件の合格を意味しない。

## 入力経路と操作対象の切り分け

[`tools/e2e/lib/topbar.mjs`](../tools/e2e/lib/topbar.mjs) の `partOperation` は、対象ウィンドウの矩形中央に入力を送る。`Guest.pointAt` がゲスト座標を CSS 座標に変換し、[`app/src/input/pointer.ts`](../app/src/input/pointer.ts) の `at` が `clientToScreen` でゲスト座標に戻す。同じ E2E 配信でブラウザーから中央に入力を送り、入力記録・ゲストのヒットテスト・右クリックメニューを確認した。

| DPR | パネル #1 のゲスト矩形 | 中央の左ボタンが届いた宛先 | 中央のホイール入力記録 | 同じ位置の右クリックメニュー原点 |
| --- | --- | --- | --- | --- |
| 1 | `(861, 0) 172×41` | `(947, 21)` → `TQuickEditToolbarPanel` lid 52、`HTCLIENT`、`WM_LBUTTONDOWN` のクライアント座標 `(86, 21)` | `wheel -120 at screen (947, 21)` | `(947, 21)` |
| 2 | `(1722, 0) 344×82` | `(1894, 41)` → `TQuickEditToolbarPanel` lid 54、`HTCLIENT`、`WM_LBUTTONDOWN` のクライアント座標 `(172, 41)` | `wheel -120 at screen (1894, 40)` | `(1894, 41)` |

両 DPR で、押下と解放が同じパネルのウィンドウプロシージャに届いた。ホイール記録は両方とも `processed: true`、`dropped: false`。DPR 2 ではブラウザーの `WheelEvent.clientY` が CSS px の整数 `20` だったためゲスト座標に 1 px の差があるが、いずれもパネル内である。[`lift/runtime/ss_input.c`](../lift/runtime/ss_input.c) の `translate_wheel` はボタン入力と同じ `hit_walk` で宛先を解決し、スクリーン座標を `lParam` に入れる。今回の既存トレースでは `WM_MOUSEWHEEL` のウィンドウプロシージャ呼び出し自体までは確認していない。

パネル #1 の中央を右クリックすると、どちらの DPR でも同じ `Mode` メニューが開き、`Oscilloscope`、`Spectrogram`、`Stereo`、`Long` が表示された。これはネイティブの出力モニターパネルであり、製品マニュアルの「Output Panel」はこれらを右クリック操作として記載している。中央の単独左クリックやホイールで表示が変わるという仕様は確認できなかった。

ツールバー本体 (`TQuickEditToolBar`) の中央も、同じ操作対象にはならない。DPR 1 の `(1920, 21)` は `Splitter_1` の lid 82、DPR 2 の `(1920, 41)` は出力モニターの lid 54 に当たった。矩形中央はツールバー幅で決まり、子パネルの幅は DPI に応じて変わる。さらに、[`partOperation`](../tools/e2e/lib/topbar.mjs) の画素差分判定は、入力前の対照測定で `animating: true` でも `after !== control` なら合格するため、本体 2 件の結果を入力の効果とは見なせない。

## 次に確認が必要なこと

同版のネイティブ環境で出力モニター中央の左クリック・ホイールに固有の効果があるかを確定する。効果があればその前提状態と観測方法を明示してゲストの処理と比較する。効果がなければ、PM が期待する操作と対象コントロールを再定義する必要がある。本体 2 件も、DPR 間で同じ意味のコントロールを対象にし、入力による効果と自動更新を区別する必要がある。DPR 固有の誤配信は確認できなかったため、製品の座標処理、既存の `expectFail`、`covers`、判定条件は変更していない。
