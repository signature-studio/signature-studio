# トップバーの右クリック #4・#10 の経路の整理（Issue #2963、製品コードは未変更）

基準: `agent/issue-2963` の HEAD `3f0c614b`（以前の記録にあった `45fd1daa` はこのリポジトリに存在しない）。製品コードと `tools/e2e/scenarios/topbar/rclick-tquickedittoolbarpanel-{4,10}.mjs` の `expectFail: 'new'` は変えていない。

## 結論

- Issue #2963 の受け入れ（`expectFail: 'new'` の除去と、DPR 1・DPR 2 の両方で部品の位置に TQuickPopupMenuWindow が出る製品修正）は未達。
- 原因は特定できていない。製品側の修正は入れていない。
- `expectFail` を外すと、製品修正のない失敗が既知欠陥の印なしで gate を落とすため、外していない。
- 受け入れコマンド `node tools/e2e/run.mjs --only topbar/rclick-tquickedittoolbarpanel-4,topbar/rclick-tquickedittoolbarpanel-10` は実行していない。E2E の配信は `tools/e2e/lib/delivery.mjs` が `wrangler dev --local` で起こすため、`L-112`・`L-132` によりこの作業環境では走らせられない。`lift/target/release/ss-build` も無い。CI の結果も読めなかった。受け入れは未確認。
- 以前のコミット `3f0c614b` の件名「通す (Closes #2963)」は成立していない。このコミットを含む PR が `main` に入ると、未解決の Issue が閉じられる。新しい PR を `Closes` で閉じてはならない。

## 保護パスの制約（判定を直せない理由）

- `tools/e2e/lib/`・`tools/e2e/run.mjs`・`tools/e2e/judge.jq` は `tools/harness/constants.mjs` の `LOCKED_GATING_PREFIXES`・`LOCKED_GATING_EXACT_FILES` に入る。作業者ブランチからの編集は拒否される。
- `tools/e2e/scenarios/topbar/` は保護対象外。ただし `expectFail` を外すのは、製品修正で受け入れが通ったあとだけにする。
- 判定 `partOperation`（`tools/e2e/lib/topbar.mjs`）の rclick の `ok` は `fresh.pops.length > 0` で、メニューが部品の位置にあるかを見ない（`menu` は行に出るだけ）。Issue の「部品の位置に出ること」を判定に入れるのは、保護パスの変更として人間のマージが必要になる。

## コードで確認したこと（HEAD `45fd1daa`）

1. 判定（`tools/e2e/lib/topbar.mjs` の `partOperation`、`rclick` 分岐）: 部品の中心を右クリックし、1200 ms 後に新しい TQuickPopupMenuWindow があるかで `ok` を決める（`ok = fresh.pops.length > 0`）。点が部品の位置にあるかは判定に使わない。
2. 既知欠陥の扱い（`tools/e2e/lib/plan.mjs` の `scenarioPasses`）: 印（`expectFail`）が付いたシナリオは `ok !== true` のときだけ通る。`ok === true` は unexpected-pass で失敗する。
3. 右クリックの配送（`lift/runtime/ss_input.c`）:
   - `SS_WM_RBUTTONUP`（1383 行付近）: 既定処理として、ヒットしたウィンドウ自身へ `WM_CONTEXTMENU` を送る（`contextmenu_send`）。
   - `SS_WM_CONTEXTMENU`（1402 行付近）: 親があれば親へ送る。トップレベルは何もしない。
   - `contextmenu_send`（1289 行付近）と `hit_walk`・`translate_mouse`（690〜800 行付近）: 配送先の決定（WM_NCHITTEST の HTTRANSPARENT を含む）。
   - この配送は、印の無い部品（`rclick-tquickedittoolbarpanel-2`・`-5` など）でも使われている。配送の共通部分が原因かどうかは未確認。
4. ポップアップの生成（`lift/runtime/ss_win.c` 1756 行付近）: TQuickPopupMenuWindow の名前を見て、detached のメニュー根を決めるだけ。ウィンドウを作るのは取り込んだ DAW 本体（ゲスト）の VCL コードで、runtime にはその経路の記述が無い。ポップアップを出すかどうか（PopupMenu の有無や項目数）はゲスト側が決める。
5. 幾何（`tools/e2e/features/generated/topbar.tsv` の表。DPR 1 相当で、DPR 2 の表は未確認。親からの相対座標）:
   - #4: lid 74（親 lid 71）、相対位置 900,0 35x41。子は無い。中心は部品の内側にあり、TNewMenu に覆われてはいない。
   - #10: lid 80（親 lid 51）、相対位置 1,0 300x41。中心は親の (150, 20) 付近。子の TNewMenu lid 81（親 lid 80 からの相対 3,4、293x33、範囲は x 3〜296、y 4〜37）がこの点を覆う。したがって #10 の右クリックは TNewMenu に届く。
   - TNewMenu 自身の右クリック（`topbar/rclick-tnewmenu`、同じく `expectFail: 'new'`）も未解決であり、#10 はその経路と重なる。TNewMenu の分割は Issue #2862 で別の分割先とされている。

## 切り分けの方針（PM の分解案）

1. CI で `topbar/rclick-chain-probe`（4k-dpr1 と 4k-dpr2、この PR で両 DPR に広げた）を実行し、部品ごとに次を取る: `WM_CONTEXTMENU` の入りと出、`TrackPopupMenu`・`CreatePopupMenu`、`CreateWindow`、新しい TQuickPopupMenuWindow の数。
2. #4 の切り分け:
   - `WM_CONTEXTMENU` が #4 のウィンドウに届かない場合は、配送（`lift/runtime/ss_input.c`）が候補。
   - 届くのに TQuickPopupMenuWindow の `CreateWindow` が無い場合は、ゲスト側の条件（PopupMenu の有無・項目数）が候補。runtime では直せない可能性がある。
3. #10 は TNewMenu の右クリック（`topbar/rclick-tnewmenu`）と同じ経路として、TNewMenu の分割と合わせて扱う。点を子の外へずらすことは、要件「部品の位置に出る」との整合を PM が判断する。
4. 原因が確定し、修正が CI で通るまで `expectFail: 'new'` は外さない。

## 追記（試行 7、基準 HEAD `06132e22`）

製品コードと `expectFail: 'new'` は変えていない。受け入れは未確認。`lift/target/release/ss-build` がこの環境に無く、E2E の配信は `wrangler dev --local` を使うためローカルでは実行できない（L-112・L-132）。根拠は試行 6 の CI ログ（run 51174618142）だけ。

CI ログから読み取れること:

1. DPR 1 でも #4・#10 は失敗している（4k-dpr1、4k-random の DPR 1.85・1.04 で `ok false`、errors 0、engine-idle）。失敗は DPR 2 に限らない。Issue の「DPR 2 の経路」という前提だけでは足りない。
2. DPR 2 の窓の表は DPR 1 と違う。#4 の確認では、表の TQuickEditToolbarPanel は lid 54（hidden、172x41）の 1 件だけで、面積のある #4 が見つからなかった。`tools/e2e/features/generated/topbar.tsv`（lid 52・72〜84）とは配置が違う。配置の違いなのか、#10 の右クリックの後に変わったのかは、このログからは切り分けられない。
3. DPR 2 の描画は詰まっている（`presentFps` 2.57、`achievedFps` 48.98、両シナリオとも `engine running`）。右クリック後の窓の状態が安定していない可能性があるが、未検証の仮説。
4. 判定 `partOperation`（`tools/e2e/lib/topbar.mjs`）の rclick の `ok` は `fresh.pops.length > 0` だけで、メニューが部品の位置にあるかは見ない。Issue の「部品の位置に出ること」は判定に入っていない。`tools/e2e/lib/` は `LOCKED_GATING_PREFIXES` の保護対象のため、この変更には人間のマージが要る。

PR の注意: commit `06132e22` の件名と PR 本文の `Closes #2963` は、マージ時に未達のまま Issue #2963 を閉じる。マージ前に外すこと。この作業では履歴の書き換えと push は行わない。

次の一手（PM の分解案）:

1. DPR 2 の窓の表が DPR 1 と違う理由を切り分ける。CI で、DPR 2 単独、#10 を先に右クリックした場合、の順に表を取って比べる（表の取得は `deskDumpBase64`、`app/src/engine/worker.ts` の `deskDump`）。
2. 1 の結果が出るまで、#4・#10 の製品修正は書かない。
3. 判定に位置条件を入れる変更（`tools/e2e/lib/topbar.mjs`）は人間の承認を経る。
