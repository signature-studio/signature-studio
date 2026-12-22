# FLEX の Channel rack 経路の段ごとの診断（Issue #2987、#2977 の続き）

計測: `tools/e2e/scenarios/plugins/flex-channel-rack-probe.mjs`（4k-dpr1、既定のプロジェクトが開いた後、実マウスと実キーのみ）。
受け入れ: `node tools/e2e/run.mjs --only plugins/flex-channel-rack-probe --displays 4k-dpr1 && bash guard/scan.sh`。
計測時の HEAD: `bb220bbc`（作業ブランチの直前の commit）。計測したシナリオは、この commit に続く作業ツリーの版（この commit で入る版）。
製品コード・共通ヘルパー・ゲート・既存シナリオ・Mixer の経路は変更していない（診断のみ）。

## 受け入れの実行記録

1. 1 回目: `delivery` の起動で失敗した。`wrangler dev` が `app/dist`（`assets.directory`）を見つけられず終了した。シナリオは走っていない。
2. `npm --prefix app run build` を実行した（CI と judge が受け入れの前に行う手順と同じ。`app/dist` は `.gitignore` 対象）。
3. 2 回目（受け入れコマンドそのまま）: `ok true`、`errors 0/0/0`、`page errors 0`、`engine-idle`、126 秒。続く `bash guard/scan.sh` は `scan: 0 finding(s) in 2 file(s).`、終了コードは 0。

受け入れ経路は `wrangler dev --local` を起動する。AGENTS.md は「ローカルで `bws` と `wrangler` を実行しない」と定める。この作業では受け入れコマンドに従って runner 上で実行し、`bws` は実行していない。この二つの関係は依頼者が決める事項として残す（「未了の項目」を参照）。

## 結果（受け入れ 2 回目の出力から転記）

| 項目 | (A) 求めたタイルの二度押し | (B) 絞り込み後の Enter |
|---|---|---|
| 止まった段 | 挿入（一覧は押下で閉じた。Channel rack は 30 秒後まで増えず、後片付けの後も増えなかった） | 挿入（一覧は閉じた。Channel rack は 30 秒後まで増えず、3 秒後と 30 秒後に TMsgForm「Warning」が出ていた。後片付けの後に 276 へ増えた） |
| 検索欄の描画幅（F・L・E・X の字ごと） | 44, 57, 71, 85 | 44, 57, 71, 85 |
| タイルの点（pulse・undimmed・選んだ点） | pulse なし。undimmed の点 2390,1452（範囲 2334..2446 × 1445..1459、183 px）。選んだ点 2390,1452 | pulse なし。undimmed の点 2390,1452（範囲 2334..2446 × 1445..1459、188 px）。Enter の経路のため押さず、参考値 |
| Channel rack の高さ：押す前 / 3 秒後 / 30 秒後 | 246 / 246 / 246 | 246 / 246 / 246 |
| 高さは増えたか（3 秒後・30 秒後） | いいえ / いいえ | いいえ / いいえ |
| 3 秒後の新しいウィンドウ（class・title・位置・大きさ、子ウィンドウを含む） | 上位 0 件。子ウィンドウ 4 件（TVectorPanel 6,2124 352x30、TQuickEdit 63,2127 248x23、TDataBrowserTree 13,145 351x1873、TVectorPanel 6,2018 352x106。親はいずれも lid 68） | 上位 1 件（TMsgForm「Warning」1669,967 501x226）。子ウィンドウ 5 件（TVectorPanel 1674,995 491x135、TQuickMemo 1760,1007 393x111、TVectorPanel 1673,1130 493x59、TQuickFocusBtn 2094,1150 64x31、TNewCaption「Warning」1671,969 497x26） |
| 30 秒後の新しいウィンドウ | 3 秒後と同じ | 3 秒後と同じ |
| FLEX の名または TPluginForm のウィンドウ | なし | なし |
| 一覧（TPlugListForm）が閉じたか：3 秒後 / 30 秒後 | 閉じた / 閉じた | 閉じた / 閉じた |
| エンジンのログ（FLEX・TPluginForm・opengl32・wgl・window-api）：行数・取りこぼし | 701 行・取りこぼし 0 | 106 行・取りこぼし 0 |
| エンジンのログの末尾（100 行） | 一覧のウィンドウの ShowWindow・DestroyWindow（window-api）。末尾 100 行に FLEX 系の行は無い | FLEX のプリセット（FLEX.fst）の読み、FLEX の DLL のパスに対する GetFileAttributesW が 2（ファイルなし）、FLEX のモジュール内の stop、続いて Warning のウィンドウの作成。最後は window-api の DestroyWindow |
| engine の状態 / audio の nonSilentQuanta の増分 | engine-idle / 0 | engine-idle / 0 |
| Ctrl+Z で戻した後の Channel rack の高さ | 送らない（後片付けの時点で増えていなかった） | 276 → Ctrl+Z → 246（戻った true） |
| 閉じた後に残った新しいウィンドウ | 0 件 | 0 件 |

nonSilentQuanta の増分は、再生を始めていないため 0 である。これは音の途切れ（P3）の判定ではない。

## 段の判定（一文）

- (A): 画素で求めた点を二度押しすると一覧は閉じたが、30 秒の計測と後片付けの時点まで Channel rack に行は増えず、挿入の段で止まった。
- (B): Enter で一覧は閉じたが、30 秒の計測の間は Channel rack が増えず、Warning のウィンドウが出ていた。ログでは FLEX の DLL のファイルが無く、FLEX のモジュールで stop が記録された。挿入の段で止まり、行は後片付けの中で 276 へ増えた。

## 段の意味（シナリオが出力する「止まった段」）

止まった段は、経路が最後に到達した段を `stage` に書く。押下の後は次の順で判定する。

- 押下: 押した後 30 秒まで一覧が閉じず、Channel rack の高さも増えない。
- 挿入: 一覧は閉じたが、Channel rack の高さが 3 秒後にも 30 秒後にも増えない。この段の判定では、新しいウィンドウが出ていても挿入の段になる（ウィンドウの内容は「新しいウィンドウ」の行で読む）。
- 窓の表示: 高さが増えた後、3 秒後か 30 秒後に新しいウィンドウが出る。FLEX の名または TPluginForm のウィンドウか、別の新しいウィンドウだけか、0 件かを書く。

押下より前で止まった場合は、`stage` に「一覧」「入力」「タイルの特定」のどれかを、その段の理由と一緒に書く。

## 読み取りの方法

- 字は、ウィンドウの文字（描画トレース）からは読まない。検索欄の描画幅と、タイルの点は、画面の画素から取る（`pickerSearchWidth`・`pickerPulseTarget`・`pickerUndimmedTarget`）。
- FLEX は大文字で、Shift を押して 1 字ずつ入力する。字ごとに、検索欄の描画幅が前より広くなるまで待つ。
- 経路 A は、画素で求めたタイルを二度押し（`slowDoubleClick`）する。タイルが特定できなければ押さない。
- 経路 B は、四字を入力し終えた後に Enter を押す。これは経路 B の定義で、タイルを特定できたかどうかは押す理由にしない。
- 新しいウィンドウは、押下の直前のウィンドウの一覧（top-level と子ウィンドウの lid）と比べて数える。F8 の一覧が自分で出す子ウィンドウは、押下の前に基準線に入るため数えない。
- 2 つの経路は、それぞれ別の F8 の開閉で測る。経路 B は経路 A の後に行い、経路 A で増えた行は Ctrl+Z で戻してから測る。

## 判定

- `ok` は、例外が無く、両経路が押下と 3 秒後・30 秒後の計測まで走ったとき（`completed`）だけ `true`。
- Channel rack が出ない経路、F8 で一覧が出ない経路、タイルが特定できず押さなかった経路（経路 A）は `completed` にならず、`ok` は `false` になる。止まった段は `results` の `stage` で読む。
- `ok` が `true` でも、挿入や FLEX のウィンドウが起きたことは意味しない。FLEX のウィンドウの有無は条件にしない。

## 背景（Issue 本文の記述）

#2981 は 3 回とも judge 段で `ok false` になった、と Issue 本文にある。挿入の後に Channel rack の高さが 246 から 276 へ増え、後片付けで 246 に戻り、新しいウィンドウは 0 件だった、という記録もある。今回の計測の経路 B では、後片付けの中で Channel rack が 276 へ増え、Ctrl+Z で 246 に戻った。一方で、新しいウィンドウは 0 件ではなく Warning のウィンドウが出ていた。Issue 本文の記録と今回の計測の対応は、この診断では確かめていない。

## 未了の項目

- 挿入が起きない原因の確定。経路 B のログは、FLEX の DLL のファイルが無いことを示すが、この診断では DLL の配置を確かめていない。
- 経路 B の 276 への増加の時点と原因。増えたのは Warning を Escape で閉じた後の後片付けの中だが、Escape が増加の原因かは確認できない。
- 経路 A で挿入が起きたか。末尾 100 行に FLEX 系の行は無いが、残りの 601 行の内訳は結果に無い。
- 経路 A と B の Warning の本文。表に文字が出ないため、読めていない。
- タイルの点が FLEX のタイル本体か。pulse は観測されず、undimmed の範囲は 113 × 15 px と小さい。タイルの範囲は確かめていない。
- 押下の後に新しく現れた子ウィンドウ 4 件（経路 A）と 5 件（経路 B）の用途。
- nonSilentQuanta は再生していないため音の判定ではない。P3 の判定には別の計測が要る。
- 受け入れ経路の `wrangler dev --local` と、AGENTS.md の「ローカルで bws と wrangler を実行しない」（L-112・L-132）の関係の決定。
- INSTALLED_ROW（#2521）の経路は、この診断の対象外。
- Mixer のエフェクト挿入の経路は、この診断の対象外（変更していない）。
