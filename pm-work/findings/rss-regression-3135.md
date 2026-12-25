# #3135: Chromium ホスト RSS 増加の調査メモ

## 現在の状態

- Issue #3135 は未解決である。この PR は Issue を解決しない。閉じるキーワードは使わず、`Refs #3135` として扱う（後述「人間が判断すること」4）。
- この PR の変更は次の 2 点である。
  - `app/src/bundle/loader.ts` の `fetchAssetToStore`: 転送・復号・書込・検証のいずれかが失敗したとき、受信ボディを `cancel` し、リーダーのロックを `finally` で解放する。単体テスト「cancels an oversized transfer and frees its partial write and writer lock」（`app/test/unit/lazy-file.test.ts`）で固定する。これは資源の解放であり、常駐メモリの削減を主張しない（未計測）。
  - `app/src/bundle/loader.ts` の `fromNetwork`: 店舗への書込み用 `flush` が `buf` を閉包で捕まえていたため、アセット全体のバッファが、バックグラウンドの commit（OPFS への書込み）が終わるまで参照され続けていた（V8 は同じスコープの閉包で関数コンテキストを共有する）。`flush` は `source` を引数で受けるように変え、閉包が `buf` を保持しないようにした。wasm の読込みでは、返した module の後に `buf` を保持しない。書込み内容は変えない（既存の `assetstore.test.ts` の `loadWasm` 系テストで固定）。常駐メモリの削減量は未計測である。
  - テスト「cancels an oversized transfer ...」の書込み回数の確認は `onProgress` の中ではなく、読込み後に配列で確認する（`onProgress` が呼ばれないと確認が消えるため）。
- `rssMb` と P3 は計測していない（L-009: 実測は GitHub Actions）。受け入れコマンドは `rssMb` を測らないため、その成功は Issue の解決を意味しない。
- 作業開始時点の HEAD は `4b941944`（`agent/issue-3135`）。以下の行番号はこの HEAD で確認した。

## 要件 1 を実装できない理由

Issue の制約（禁止事項）と L-035 が、要件 1 の 3 つの案をいずれも塞いでいる。

| 案 | 塞ぐ規定 |
|---|---|
| 有界化（件数・バイト数の上限で打ち切る） | Issue の制約「件数/バイト数上限で打ち切る」は禁止 |
| 起動後の取得を遅らせる（ペーシング） | Issue の制約「起動時順次ダウンロードを遅らせる・人為的な遅延/ペーシング」は禁止。`app/src/bundle/lazy-start.ts` の既存契約（初回アイドル後は制限しない。Issue #2501）とも衝突する |
| オンデマンド化（アクセス時に取得） | L-035 の「アクセスを起点に始めず、FL の起動処理が始まった時点から順次行う」に反する。E2E `tools/e2e/scenarios/delivery/lazy-all-in-engine.mjs`（240 秒以内に全件 ok）も満たさない |

L-035（`pm-work/ledger/instructions.tsv` 36 行）の原文は次のとおり。

> バックグラウンドダウンロードは、プラグインやアセットへのアクセスを起点に始めず、FL の起動処理が始まった時点から順次行う。実現が難しいと判断した場合は、方針を変更してよい

方針を変えるかどうかは依頼者が判断する。作業者は、その判断を単独で行わない。

## 現行コードの確認（HEAD `4b941944`）

Issue の Target #1（WGL の起動時確保）について:

- WGL のブリッジ `GlBridge` は遅延生成である。`app/src/engine/desk-gl.ts` 760 行 `syncGl` は `pluginGl` がなく `recovery.gen` が 0 のとき何もしない。774 行 `runGl` の `this.pluginGl ??= new GlBridge(...)` は GL のバッチを受けたときだけ通る。
- `app/src/engine/render-worker.ts` 258・262 行の `replayPluginGl` は、`syncGl` と `replayGl` を呼ぶが、どちらも GL のフレームがなければ何も生成しない。
- 机の WebGL2 プレゼンタ（`GlDeskPresenter`、`render-worker.ts` 455〜460 行 `makeDeskPresenter`）は起動時に作られるが、`a76aad8e`（#2526 の直前）にも同じ経路があった。#2526 が起動時に新しく足したのは、`lift/runtime/ss_opengl.c` の静的な `ss_gl_queue`（数十バイト）と、GL バッチごとの `malloc`（382 行）である。後者は GL を使うときだけ確保される。
- 機能判定と情報取得の WebGL 文脈（`features.ts`、`desk-gl.ts` の `webgl2Probe`、`perf/browser-info.ts`、`perf/failure-beacon.ts`）は、判定後に `WEBGL_lose_context` で解放している。

Issue の Target #2（小チャンクの OPFS 書込）について:

- 通常の lazy 取得（`fetchAssetToStore`）は、ネットワークのチャンクを 1 つずつ `await writer.write()` で書く。書き終わるまで次の読込みを待つので、チャンクが溜まらない。ファイル全体の配列は持たない。
- オンデマンドの in-memory 経路（`app/src/main.ts` の `memoryDelivery`）は、バッファを `Transferable` として転送している（`[whole.buffer]`）。コピーはしていない。部分ビューのときだけ `slice()` する。

Issue の指標について:

- Issue の指標（親プロセスの PrivDirty）と perf-gate の `rssMb`（Chromium プロセスツリー合計の VmRSS ピーク）は別の指標である。
- `perf-gate` は `browser.newContext()`（`tools/perf-gate/run.mjs` 94 行）を使う。この文脈の OPFS がメモリ内に置かれるかどうかは、この作業では確認していない（未確認）。
- Issue が挙げる PR #2526 の `+95〜100 MiB` と PR #2961 の `+70〜100 MiB` は、作業者は再現していない。

## 人間が判断すること

1. L-035 の方針。起動後の取得を有界化・遅延・オンデマンド化するには、L-035 と Issue の制約（打ち切り・遅延・ペーシングの禁止）を改訂する必要がある。
2. E2E `delivery/lazy-all-in-engine` の扱い。方針を変えると、このシナリオの期待（240 秒以内に全件 ok）も変わる。`tools/e2e/` は保護パスである。
3. 計測条件。保存コピーがメモリ内に置かれて `rssMb` に入るかは、perf-gate の `newContext` の条件に依る。この確認と計測条件の見直しは `tools/perf-gate/`（保護パス、L-105・TST-12）の変更になるため、人間が別タスクで行う。
4. 閉じるキーワード。`tools/harness/format-pr-body.sh` 10 行が PR 本文に `Closes #N` を、`tools/harness/worker/open-pr.sh` 80 行が commit 件名に `(Closes #$ISSUE)` を出す。どちらも保護パスで、作業者は変更できない。この PR の merge で #3135 が閉じないよう、人間が `Refs #3135` に変えるか、Issue を開いたままにする。
