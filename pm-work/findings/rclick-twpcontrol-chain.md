# TWPControl の右クリックの連鎖の段ごとの実測（Issue #3118、#2886 の探針）

状態: **確認できない**。この作業では探針（`topbar/rclick-chain-probe`）を実行していない。下の表の段の値はすべて未取得で、推測では埋めていない（L-036）。

計測: `tools/e2e/scenarios/topbar/rclick-chain-probe.mjs`（4k-dpr1 と 4k-dpr2。診断のみで、製品コード（`lift/`・`app/src/`）・既存シナリオ・`expectFail`・判定条件は変えていない）。
基準: 作業開始時の HEAD `59c04747`。

## 1. 実行していない理由

- 実測は GitHub Actions の E2E で行う（L-009）。作業者のローカル環境では `wrangler` を起動しない（L-112・L-132）。E2E の実行（`tools/e2e/run.mjs`）は配信に `wrangler dev --local` を使う。
- この作業の受け入れコマンド `node --test tools/e2e/test` は単体テストで、探針を実行しない。結果は 363 件すべて成功（末尾の 8 節）。
- E2E の実行結果が得られなかったため、3 部品 × DPR 1・2 の段の件数と止まる段は記録できない。

## 2. 探針の変更

- `PARTS` の末尾に `twpcontrol`・`twpcontrol-2`・`twpcontrol-3` を加えた。既存 4 部品は `PARTS` の先頭のまま、従来どおりの順で走る。新しい 3 部品は後ろで走る。
- 先頭コメントの「four parts」を「seven parts」に直した（ok の説明の 1 行も同じ）。
- 既存 4 部品の処理と判定（`increment`・`tally`・`probe` の中身、`WAIT_MS`、`TRACE`）は変えていない。
- 判定の変化: `ok` は `parts.every((p) => p.found)` のため、7 部品すべてが領域付きで見つかることを要する。3 部品のどれかが見つからなければ、既存 4 部品の行の数値は変わらないが、行の `ok` は false になる。

3 部品の対応（`tools/e2e/lib/topbar.mjs` の `partOf`・`findPart` による）:

| 部品 | 種類 | 指定（`partOf`） | 対象（`findPart`） |
|---|---|---|---|
| twpcontrol | TWPControl | #1 | 表示中（`vis`）の TWPControl のうち lid の小さい 1 番目 |
| twpcontrol-2 | TWPControl | #2 | 同じ並びの 2 番目 |
| twpcontrol-3 | TWPControl | #3 | 同じ並びの 3 番目 |

## 3. 段の定義

| 段 | 探針の記録 |
|---|---|
| 1 | 入力: `input: WM_CONTEXTMENU`（右クリックを受けたウィンドウと子ウィンドウ） |
| 2 | WM_RBUTTONUP の受信（in）と戻り（out） |
| 3 | WM_CONTEXTMENU の受信（in）と戻り（out）。親ウィンドウへの転送を含む |
| 4 | メニュー API: TrackPopupMenu・CreatePopupMenu |
| 5 | ウィンドウの作成: CreateWindow（1200 ms 後の新しい TQuickPopupMenuWindow の数を併記） |
| 6 | 表示・描画・メッセージループ: 記録に無い（確認できない） |

## 4. 部品の矩形と右クリックの位置

確認できない。矩形と中心点は実行時に `windowTable` から決まり、この記録では取得していない。

| 部品 | DPR | lid | 矩形（x,y w×h） | 中心点（右クリックの位置） |
|---|---|---|---|---|
| twpcontrol（#1） | 1 | 確認できない | 確認できない | 確認できない |
| twpcontrol（#1） | 2 | 確認できない | 確認できない | 確認できない |
| twpcontrol-2（#2） | 1 | 確認できない | 確認できない | 確認できない |
| twpcontrol-2（#2） | 2 | 確認できない | 確認できない | 確認できない |
| twpcontrol-3（#3） | 1 | 確認できない | 確認できない | 確認できない |
| twpcontrol-3（#3） | 2 | 確認できない | 確認できない | 確認できない |

## 5. 表: TWPControl の 3 部品（DPR 1・2）

| 部品 | DPR | ok | engineState | 段 1: input WM_CONTEXTMENU | 段 2: WM_RBUTTONUP in/out | 段 3: WM_CONTEXTMENU in/out | 段 4: TrackPopupMenu / CreatePopupMenu | 段 5: CreateWindow / 新しい TQuickPopupMenuWindow | 止まる段 |
|---|---|---|---|---|---|---|---|---|---|
| twpcontrol | 1 | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない |
| twpcontrol | 2 | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない |
| twpcontrol-2 | 1 | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない |
| twpcontrol-2 | 2 | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない |
| twpcontrol-3 | 1 | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない |
| twpcontrol-3 | 2 | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない | 確認できない |

注:
- 段 1 の入力行の target と child は、探針の `results[].contextMenu` に全行残る（60 行の打ち切りの対象外）。`tools/e2e/lib/topbar.mjs` は TWPControl #1 を主要な作業領域として扱う（wheel の対象を Playlist の表へずらしている）。中心点の下にある子ウィンドウが何かは、この child の行で確かめる。
- ok と engineState は行の値で、同じ DPR の 3 部品に共通する。

## 6. 記録の読み方（実測後に使う。結論は書かない）

診断のみのため、止まった段の結論は書かない。実測後は段 1 の件数で次のように区別する。

- 段 1 の件数が 0: 入力が engine のウィンドウへ届いていない可能性がある。経路は app/src/input 側（入力の受け渡し）と WebView2 側。
- 段 1 の件数が 1 以上で、段 2〜5 のどこかで止まる: 止まった段は lift/runtime の wndproc 側（`lift/runtime/ss_input.c` の `contextmenu_send` を含む経路）。
- 段 1 の 0 は、ログに行が無いだけの場合もある。engine log が上限（`ENGINE_LOG_LIMIT` 50000 行）に達すると、増分は末尾 20000 行から読む（probe の `limited`）。0 と読む前に `limited` と `lines received` を確認する。
- 「止まる段」は、段 1〜5 の件数が最後に現れる段とする（既存の `rclick-quickedit-chain.md` と同じ読み方）。

## 7. 確認できない段・項目

- 全段（この記録では実測していない）。
- 段 6（表示・描画・メッセージループ）: 探針の記録に無い（既存の記録と同じ）。
- `results.wndproc` は 60 行で打ち切られる（件数は打ち切り前の全行で数える）。
- engine log が上限に達した実行では、前の部品の行が増分に混ざりうる。実測時は各部品の `limited` の値を記録する。

## 8. 受け入れコマンドの出力（改変なし。末尾の集計）

`node --test tools/e2e/test` の出力は 363 件の ✔ の後に次の集計が続く（全文は改変せず報告に載せた）。

```text
ℹ tests 363
ℹ suites 1
ℹ pass 363
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 43087.774625
```

## 9. 次に必要な作業

- GitHub Actions の E2E で `topbar/rclick-chain-probe` を 4k-dpr1・4k-dpr2 で走らせ、probe の出力をそのまま貼る。起動は依頼者かハーネス側の判断で、作業者のローカルでは行わない（L-009・L-112・L-132）。
- 貼った出力から 5 節の件数と止まる段を埋め、6 節の区別で読む。
- 既存 4 部品の行は、`pm-work/findings/rclick-quickedit-chain.md` の値と同じかを比べる（HEAD が違うため、同じ値になるとは限らない）。
