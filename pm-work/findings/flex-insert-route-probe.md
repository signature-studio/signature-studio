# FLEX の挿入経路の段ごとの実測（Issue #2977、#2890 の診断）

計測: `tools/e2e/scenarios/plugins/flex-insert-route-probe.mjs`（4k-dpr1、既定のプロジェクトが開いた後の共有ページ、実マウスと実キーのみ）。
記録の取得: 受け入れコマンド `node tools/e2e/run.mjs --only plugins/flex-insert-route-probe --displays 4k-dpr1` の最終実行（ok true、engine-idle、例外 0、ページの未捕捉例外 0、44467 ms）。
基準の HEAD: `981004f4`。実装は変えていない（製品コード・共通ライブラリ・ゲート・既存シナリオは未変更）。

## 結論（経路ごと、止まった段）

- 経路 (a) Channel rack の「+」: 段 3（項目名の読み取り）で止まる。「+」の押下で 1 件のドロップダウンは開くが、押した後に描かれた文字が 0 件のため、項目名と FLEX に当たる項目の有無は確認できない。
- 経路 (b) F8 の Plugin Picker: 段 2（FLEX のタイルの特定）で止まる。プラグイン一覧（TPlugListForm）は開くが、F8 から 15384 ms の間に FLEX の文字が描かれず、タイルを押せない。二度押し後 30000 ms のウィンドウ一覧は取れていない（押していないため）。

## (a) Channel rack の「+」

| 段 | 結果 |
|---|---|
| 1. 押す位置 | Channel rack（TStepSeqForm）矩形 372,82 499x246 の中の (517.0, 317.0) guest px を押した |
| 2. 開くウィンドウ | ドロップダウン 1 件（TQuickPopupMenuWindow、176x805 at 494,324）。それ以外の新しいウィンドウは 0 件 |
| 3. 項目名 | 描画トレース（TextOutW・ExtTextOutW・DrawTextW）に文字が 0 件。項目名は読めない（確認できない） |
| 4. FLEX の項目 | 確認できない（項目名が読めないため） |
| 5. 閉じた後 | 残った新しいウィンドウ 0 件、Channel rack は表示のまま |

## (b) F8 の Plugin Picker

| 段 | 結果 |
|---|---|
| 1. 一覧が開く | F8 の後、新しい TPlugListForm（ウィンドウ名 "PlugList"）が 3840x2160 at 0,0 で現れた |
| 2. FLEX のタイル | F8 から 15384 ms まで、描画トレースに文字が 0 件。FLEX のタイルは特定できず、押していない |
| 3. 二度押し | 実施していない（段 2 で止まったため） |
| 4. 30000 ms 後のウィンドウ一覧 | 実施していない。押さない場合の今のウィンドウ一覧は、上位 2 件（MainForm、新しい PlugList）、表示中の子ウィンドウ 51 件。FLEX の名のウィンドウと TPluginForm の新しいウィンドウは無し |
| 5. 閉じた後 | 残った新しいウィンドウ 0 件、Channel rack は表示のまま |

## エンジンと音声（同じ実行）

- engine-idle（開始時と終了時）。ページの未捕捉例外 0 件。
- engine のログ: 挿入・プラグイン読込に関係する行 2069 件（取りこぼし 0）。末尾 200 行は results.engineLog.tail に記録（実行の JSON）。末尾は、Plugin database の Effects 配下の `.png` と `.nfo` の読み込み（vfs-open・vfs-read・vfs-attr）と、TPluginForm（lid 54）のフォーカス処理の行。
- audio.detail(): status running、ctxState running、deviceState playing、quantaWhilePlaying 23377、nonSilentQuanta 0、peak 0、rms 0、underrunQuanta 0、engineLateWrites 0、engineLateWriteLost 0。

## 読み取りの注意

- 項目名とタイル名は、描画トレースの文字（UTF-16 の単位）だけから読んだ。OCR は使っていない。
- (a)(b) とも描画トレースに文字が 1 つも出なかった。これは「項目名が描かれていない」のか「この描画 API の経路に乗らない」のかを、この計測では分けられない。末尾 200 行には Plugin database の `.png` と `.nfo` の読み込みが並ぶが、どの段で読まれたかはログの時刻では分けていない。タイルが画像として描かれている可能性は未確認。
- 最初の実行（ok 判定の文言を直す前）でも、(a) は 0 件、(b) は 0 件、TPlugListForm の開く結果は同じだった（F8 から 16034 ms）。

## 未了の項目

- INSTALLED_ROW の実測（#2521）は行っていない（重複を避けるため、本件の対象外）。
- 項目名とタイル名の読み取り方法（画像か文字か、描画先が何か）は未確認。次に決めるべきは、タイルの描画を文字として取るか、画面の画素で場所を取るか。
