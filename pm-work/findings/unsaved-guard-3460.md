# 未保存の確認（WEB-05、Issue #3460）の未達項目

## 試行 12: Open の競合は修正済み、New と Recent は未解決

- `app/src/engine/wasm-runtime.ts` は新しいダイアログを開くと以前の読込待ちを破棄し、応答を正常に渡せた場合にだけダイアログ ID とファイル ID を記録する。取消、入力検証エラー、OPFS の失敗で古い読込待ちが残らない。`app/src/engine/start-state.ts` の `PendingProjectLoad` は、対応するダイアログ ID の通知だけで未保存状態を解除する。単体テストは、拒否された応答に古いファイルの読取りが適用されないことと、古い通知で `beforeunload` が解除されないことを検証する。Open の信号は引き続き最初の成功した読取りであり、ゲストによる解析の成功を示すものではない。
- **New**: `app/src/main.ts` の `sendRaw` はコマンドの意味や結果にかかわらず、キー・ボタンの押下を編集として計上する。`tools/e2e/lib/common.mjs` の `resetProject` は、同一のゲスト内ダイアログに対する確定と取消をテスト側から操作する。製品側にその結果の通知はない。`app/src/engine/os-state.ts` が公開するのはアクティブなウィンドウのタイトルであり、ダイアログの表示・消滅や同じタイトルのままの再作成から完了を判定できない。
- **Recent**: `lift/runtime/ss_vfs.c` の `ss_imp_ReadFile` と `ss_vfs_crt_read` の `read_trace` はファイルの読取りを記録するだけで、プロジェクトの置換完了を通知しない。OPFS 経由の読取りであっても、`app/src/engine/wasm-runtime.ts` の信号には成功した Open 応答の情報が必要。単なる読取りで解除すると、読込に失敗した場合にも変更が失われ得る。
- **前提タスク**: New と Recent に共通する「ゲストが現在のプロジェクトを正常に置換した」信号を、個別パッチなしで取得できるか GitHub Actions で確認する。連続した New・同じファイルの再読込、取消、読込失敗を区別できることが必要。`npm --prefix app test` が通っても #3460 は未達のため、現行の `Closes #3460` が付いたままマージしない。

## 過去の試行の記録

記録の対象: branch `agent/issue-3460`。受け入れ `npm --prefix app test` は Test Files 121 passed（121）、Tests 2677 passed（2677）。`npm --prefix app run typecheck` と `oxlint --type-aware --deny-warnings` も通る。この文書はコードの読みに基づく。実機（ブラウザ）での挙動は未計測（実行は GitHub Actions のみ、L-009）。

## 結論

- Issue #3460 の要件は満たしていない。受け入れコマンドが通ることは、要件の充足を意味しない。
- 実装済み: 未保存のあいだだけ beforeunload を登録する（`app/src/engine/start-state.ts` の `leaveGuard`、`app/src/main.ts` の `syncLeaveGuard`）。保存（`projectWritten`）で解除する。Open ダイアログの応答で開いた .flp は、エンジンが最初に読み取った時点で解除する（`projectLoadStarted` と `projectLoadConfirmed`。登録だけでは解除しない）。
- 未達は 2 つ。どちらも、読込直後・新規作成直後に離脱確認が出る。方向は偽陽性（データ保護の側に倒れる）だが、Issue の「確認を出さない」要件に反する。
  1. File > Recent からの読込
  2. File > New
- 解消には、エンジン側の信号と設計判断が要る。TypeScript の変更だけでは解消できない（下記）。
- Closes の扱い: `tools/harness/format-pr-body.sh:10` が PR 本文へ `Closes #N` を入れ、`tools/harness/worker/open-pr.sh:80` がコミット件名へ `(Closes #N)` を付ける。この PR をマージすると、未達のまま #3460 が閉じる。作業者はこの設定を変えられない。マージの可否と Issue の分割は人間が決める。

## 今回の変更（前回レビューの指摘への対応）

- 読込確定の信号を、登録時（`fileDlgOpened`）から、エンジンが Open 応答の .flp を最初に読み取った時点へ移した。
  - `app/src/engine/wasm-runtime.ts`: Open 応答の最初の R 項目（.flp）の fileId を `loadingProjectFileId` に記録する。`ss_js_opfs_io` の読取り（op 0）が成功し、その fileId のときだけ `projectRead()` が `projectLoaded` を 1 回呼ぶ。
  - `app/src/engine/sig-engine.ts`、`app/src/engine/worker.ts`: `projectLoaded` を Worker から `{ t: 'project-loaded' }` として送る。`fileDlgOpened` は Recent 一覧の更新だけになった。
- 前回の blocker 4（登録後・読取り前の失敗で未保存の警告が消える）に対応した。読取りに失敗すれば信号は出ず、未保存の状態は残る。
- 残余リスク: 最初の読取りが成功したあと、FL が後で読込に失敗する場合は観測しない。
- 単体テスト: `app/test/unit/filedlg.test.ts` の「an Open answer loads its project only when the engine reads the file」。登録だけでは `projectLoaded` が出ないこと、読取り成功で 1 回だけ出ることを確かめる。ローカルの `npx vitest run test/unit/filedlg.test.ts --reporter verbose` では、この 2 件と WEB-05 の既存ケースは skip されず実行された（CI の Node 版での実行は未確認）。
- 前回の non-blocking 指摘への対応: 読込待ちの状態を `app/src/engine/start-state.ts` の `PendingProjectLoad`（答えを受けて待つ、読取りで確定する）へ移した。`app/src/main.ts` は `started` と `confirmed` を呼ぶだけになり、その規則を `app/test/unit/start-state.test.ts` の「the Open answer waits until the engine reads its project」で覆う。main.ts の配線は、同テストの原文照合でも確かめる（既存の書式に合わせた）。
- 前回の blocker 2（Recent）と blocker 3（New）は未解決。下記の理由で、この変更では届かない。

## 検証した事実（HEAD）

| 事実 | 場所 |
| --- | --- |
| キー（KDOWN）、マウス（BDOWN）、テキストは、すべて編集として数えられる。File > New と File > Recent の項目クリック（メニューを開く操作を含む）も編集になり、ページはメニュー項目を区別できない | `app/src/main.ts`（`sendRaw`） |
| Open 応答の .flp の読込確定は、エンジンが fileId を読み取ったときだけ送られる | `app/src/engine/wasm-runtime.ts`（`projectRead`、`ss_js_opfs_io` の読取り分岐）、`app/src/engine/worker.ts`（`projectLoaded`） |
| 書込みオープンの監視は、保存と、ダイアログを使わない .flp の書込みオープンの両方で呼ばれる。ページへのメッセージは送らず、登録するだけ | `lift/runtime/ss_vfs.c:997-1005`（呼び出し 1170、1430）、`lift/runtime/ss_filedlg.c:959-962` |
| 書込みの完了は、後のポーリングで変化が見えたときにだけ報告される。書込みのないオープンは何も列挙しない（設計上の前提） | `lift/runtime/ss_filedlg.c:971-984`、`lift/runtime/ss_filedlg.h:101-103`、`app/test/unit/native/saved-targets.c:266`（`test_write_open_without_a_write_lists_nothing`） |
| New に当たる関数・信号はない。`ss_filedlg.h` の宣言（`saved_poll`、`saved_write_open` など）に New はない | `lift/runtime/ss_filedlg.h:44-103` |

## 未達の原因（エンジン側）

1. **File > Recent の読込**: Recent 読込は FL 自身のファイルオープンとして行われ、Open 応答（`ss_js_opfs_io` の登録）を経由しない。そのため、今回の読取り信号は届かない。`lift/runtime/ss_vfs.c:668` の `read_trace` は読取りを trace 行に出すだけで、ページへは何も送らない。書込みアクセスの監視（`ss_vfs.c:1170`）は `wr || app` のオープンだけで呼ばれる。FL が Recent の .flp を書込みアクセスで開くかどうかは、コードでは確かめていない（未検証）。書込みアクセスで開くなら、Ctrl+S の保存と同じ書込みオープンになり区別できない。書込みが完了するまで何も報告しない（`ss_filedlg.h:101-102`）。書込みのないオープンの終了を読込とみなすと、保存に失敗したときに未保存が偽りに解除される（偽陰性。データ保護の方向に危険）。読込と保存を区別する規則を、先に設計する必要がある。FL の実際の開き方は、GitHub Actions の実測（L-009）でしか確かめられない。
2. **File > New**: 信号がない。FL の New 処理に対応する lift 側のフックを特定できていない。lift/runtime を ID_FILE_NEW などの語で検索したが該当はなかった（検索語の網羅性は保証できない）。

## 分解案（PM への提案）

1. **Recent 読込の確定信号（エンジン側）**: 読込と保存を区別する規則を設計し、ダイアログを使わない .flp の読込を Worker の `project-loaded` へ流す。単体テストで、読込成功、保存（完了前の失敗を含む）、取消を覆う。C の監視は `app/test/unit/native/saved-targets.c` で native に検証できる。
2. **File > New の信号**: 実 FL の New 処理に対応する lift 側のフックを特定する調査を先に行う。特定できない場合は、Issue 側で「新規作成」の範囲を改める。その判断は人間が行う。
3. **実測**: 読込直後・Recent 読込後・New 直後の beforeunload の有無を、GitHub Actions の e2e で確かめる（L-009）。
4. **Closes の扱い**: 上記 1 と 2 が済むまで、この PR で #3460 を閉じない（`format-pr-body.sh` の `Closes` を人間が確認する）。

## 未カバー

- `app/src/main.ts` の読込待ち（`pendingProjectLoad`、`projectLoaded`）は `PendingProjectLoad` へ移し、その規則を単体テストで覆った。main.ts の残りの配線（`sendRaw` の編集計上、`syncLeaveGuard` の呼出し位置）は単体テストの対象外で、原文照合と `start-state.ts` の純粋な関数で間接的に確かめるだけ。実機の挙動は未計測。

## 試行 11（HEAD `eda216e5`）での再確認

- 受け入れ `npm --prefix app test`: Test Files 121 passed（121）、Tests 2677 passed（2677）、skipped なし（Node v26.15.0）。`filedlg.test.ts` の `it.skipIf(!hasJspi())` の 4 件は、この環境では実行された。CI の Node 版での実行は、なお未確認。
- レビューの blocker 2（Recent）と blocker 3（New）は、この HEAD でも未解決。コードの事実は次のとおり。
  - **New**: `lift/runtime` に New に当たる語・関数はない（`untitled`、`file_new`、`FILE_NEW`、`ID_FILE_NEW`、`new_project` を検索して該当なし。検索語の網羅性は保証しない）。
  - **Recent（読取り側）**: `lift/runtime/ss_vfs.c:1232`（`ss_imp_ReadFile`）と `:1500`（`ss_vfs_crt_read`）の `read_trace` は、プロファイル配下のファイルへの読取り全般で出る。`:668` の定義は trace 行だけを出す。読取りを読込の信号にすると、Recent 読込と他の読取りを区別できない。
  - **Recent（書込みオープン側）**: `lift/runtime/ss_vfs.c:1169-1170` は `wr || app` のオープンで `saved_write_open` を呼ぶ。`lift/runtime/ss_filedlg.c:932`（`saved_track`）が .flp を監視し、書込みの完了だけが `ss_filedlg.c:971-984` で報告される。ダイアログを使わない .flp の書込みオープン（Issue #2367、`ss_filedlg.h:101-103`）は、保存の途中と読込を、開いた時点でも閉じた時点（書込みなし）でも区別できない。FL が Recent の .flp をどう開くかは、実測でしか確かめられない。
- よって、TypeScript の変更だけでは New と Recent は解消しない。読込と保存を区別するエンジン側の規則、または New の信号を、先に設計する必要がある。C 側の監視は `app/test/unit/native/saved-targets.c`（`cc` でビルド、`app/test/unit/saved-targets.test.ts`）で覆える。FL の実際の動きは GitHub Actions の e2e でしか確かめられない（L-009）。
- この試行では、未検証の信号を実装しなかった。読取りや書込みのないオープンを読込とみなす規則は、保存に失敗したときに未保存を偽りに解除する（データ保護の方向に危険）。
- 分解の入力: (a) Recent 読込の確定信号の設計と native テスト、(b) New の信号の調査、または Issue 側で「新規作成」の範囲を人間が改訂、(c) e2e での実測（読込直後・Recent 読込後・New 直後の beforeunload）、(d) `Closes #3460` を PR に残すかの人間の判断（`tools/harness/format-pr-body.sh:10`）。
