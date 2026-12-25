# #3135: Chromium 親プロセスの OPFS 常駐メモリ

## 現在の状態

- 検証した基準: `origin/main` `54399efd`。作業ブランチは `788615bd` 以降を取り込んでいる。以下の経路・行番号は、この作業時点の実コードで確認した。
- Issue #3135 は未完了。要件 1（起動後の eager prefetch の有界化・オンデマンド化）は実装していない。理由は「要件 1 が閉じられない理由」に記す。要件 3 の「prefetch・キャッシュ有界化の単体テスト」も、対象の挙動が無いため追加していない。
- この変更に含むのは、転送・検証・保存のいずれかが失敗したとき、応答ストリームをキャンセルし、リーダーのロックを解放することだけ（`app/src/bundle/loader.ts` `fetchAssetToStore` の catch と finally、単体テスト `app/test/unit/lazy-file.test.ts` の「cancels an oversized transfer and frees its partial write and writer lock」）。失敗時の未使用バッファを解放する変更で、正常終了した保存コピーの常駐量は変わらない。RSS 削減には寄与しない。
- 受け入れコマンド `npm --prefix app test && npm --prefix app run build && bash guard/scan.sh` の結果は作業報告の出力を参照する。受け入れが通ることは、要件 1 が満たされたことを意味しない。
- `rssMb` の上限を満たすかは確認していない（perf-gate は CI でのみ実測する。L-009）。`tools/perf-gate/baseline.json` と `tools/perf-gate/` は変更していない。

## 要件 1 が閉じられない理由（HEAD の実コードと指示台帳で確認）

要件 1 は「起動後の lazy 取得をオンデマンド化する、または厳格に有界化する」ことを求める。HEAD では次の三点と衝突する。

1. 依頼者の指示 L-035（`pm-work/ledger/instructions.tsv`、施行先 manual）: バックグラウンドダウンロードは、FL の起動処理が始まった時点から順次行い、プラグインやアセットへのアクセスを起点に始めない。方針を変えてよいのは「実現が難しいと判断した」場合だけで、その判断には根拠が要る。本作業者は、実現が難しいことを示す計測を持っていない。
2. E2E `tools/e2e/scenarios/delivery/lazy-all-in-engine.mjs`（24 行）: 240 秒以内に、結果の件数が `bundle().lazy.length` に達し、全件 ok であることを要求する。取得を読込まで保留する（オンデマンド化）場合も、累積上限で打ち切る場合も、このシナリオは満たさない。シナリオの条件を変えることは AGENTS.md の「テストの弱体化」禁止に当たる。
3. 保存コピーの残留（コードからの推論。計測では確かめていない）: 取得して commit した保存コピーは `app/src/bundle/assetstore.ts` `commit` の後も OPFS に残る。削除は `clean` が未使用の版を消すときだけ行う。取得を遅らせても、計測時点で全件が保存されていれば常駐量は変わらない。

現行の取得経路（HEAD）:

- `app/src/main.ts` 1865〜1878 行: `markFirstIdle` の Promise を作り、`startEngineWithLazy` に渡す。`downloadLazy` は保存後に `finishAssets` を呼ぶ。
- `app/src/bundle/lazy-start.ts` 59〜67 行: 初回アイドルまでは量を制限し、初回アイドル後は待ちが即時に解決するため、制限は無い。
- `app/src/bundle/lazy.ts` `downloadLazy` 96〜118 行: 残りの全 lazy 項目を順次取得する。上限は無い。

## 現行経路（HEAD で確認）

- `app/src/engine/lazy.ts` は存在しない（Issue 本文の記載と異なる）。経路は次のとおり。
  - `app/src/bundle/lazy.ts`: `downloadLazy`（順次取得）と `downloadOneLazy`（1 ファイルの取得、再試行、失敗の記録）
  - `app/src/bundle/lazy-start.ts`: 取得の開始順と間隔。初回アイドルまでは量を制限し、初回アイドル後は制限しない
  - `app/src/bundle/loader.ts` `fetchAssetToStore`: 転送、SHA-256 とサイズの検証、OPFS への書込
  - `app/src/bundle/assetstore.ts` `begin` / `commit`: `createWritable()` での書込と、サイズ確認後のコミット
- 読込側は `app/src/engine/lazy-file.ts` `readInto` が未準備のファイルを待つ（`timeoutMs` で打ち切る）。`app/src/engine/lazy-file.ts` 先頭のコメントは、未準備のファイルの読込は状態語を待つと定めている（読込が取得を起動するとは書いていない）。`app/src/engine/lazy-byte-store.ts` は READY の保存コピーを OPFS の `createSyncAccessHandle` で開く。
- 計測の条件: `tools/perf-gate/run.mjs` 94 行付近は `browser.newContext()` を使う。E2E（`tools/e2e/lib/browser.mjs` 141 行付近）は `launchPersistentContext()` でディスク上のプロファイルを使う。
- `tools/perf-gate/baseline.json` の `p1.rssMb`: baseline 2695.24、maxRatio 1.15、上限 3099.53 MiB。計測法は「ルートと全子孫プロセスの VmRSS の合計のピーク」で、共有ページはプロセスごとに二重計上される。Issue が根拠にしている PrivDirty（`rootPid`）とは指標が違う。

## 作業者の観測（再現不可。結論の根拠にしない）

- Issue 記載: 親 browser プロセスの `PrivDirty` 708.70 MiB。プリフェッチを止めた場合の `rssMb` は約 2610 MiB と見込まれる。Issue 記載の bisect（PR #2526 で +95〜100 MiB、PR #2961 で +70〜100 MiB）も、この作業者の環境からは再現していない。
- CI の一部の run は Build Engine と Tier-1 Perf Gate がキャンセルされており、修正後の `rssMb` は得られていない。
- 作業者の単体計測（試行 30、headless Chromium 159.0.8154.6）。エンジンは起動せず、50 ファイル・計 503.5 MiB を 128 KiB ずつ OPFS に書き込み、各 `close()` の後に親プロセスの `smaps_rollup` の `Private_Dirty` を比較した。

| 保存先 | 書込前 (MiB) | 全件コミット後 (MiB) | 全件削除後 (MiB) |
|---|---:|---:|---:|
| `chromium.launch` + `newContext`（メモリ内 OPFS） | 13.14 | 520.77 | 16.93 |
| `launchPersistentContext`（一時ディスクプロファイル） | 13.02 | 30.58 | 30.76 |

- この計測では、メモリ内 OPFS でコミット済みのバイトが親プロセスに残り、削除で戻った。ディスクプロファイルでは増加は約 17.6 MiB にとどまった。差の原因はこの計測からは確定しない。perf-gate 本体での確認は行っていない。
- 事前確保（`truncate`）による書込ピークの差は 0.6 MiB 未満で、採用しない。

## 検討して採らなかった案

- 同期読込経路への `.ssz` のブロック圧縮と同期解凍（`inflateSync` 等）: 音声再生時の cold-miss レイテンシを増やすため、Issue の厳禁事項。
- 累積 64 MiB の取得上限: 全件取得の条件（L-035、上記 E2E）を満たせない。以前の試行で一時的に入れた変更で、現在の差分には含まれない。
- 起動後の取得のオンデマンド化: 読込が取得を起動する経路になり、L-035 の「アクセスを起点に始めない」に反する。また E2E `lazy-all-in-engine` の期待（全件 ok）を満たさない。P3 への影響も未測定。
- perf-gate の計測条件の変更（`newContext` から `launchPersistentContext` への置換など）: `tools/perf-gate/` は保護パス（L-105・TST-12）。baseline も変更しない。計測条件の見直しは、人間が確認する別タスクで行う。

## 人間が判断すること

1. L-035 の方針: 起動後の取得をオンデマンド化する、または有界化するには、依頼者の指示（L-035）の変更が必要。「実現が難しい」かの判断もこの中に含まれる。その前提として、P3（Song Mode の音途切れ）への影響を CI で実測する。
2. E2E `delivery/lazy-all-in-engine` の扱い: 方針を変えると、このシナリオの期待（240 秒以内に全件 ok）も変わる。シナリオの変更は人間が承認する。
3. 計測指標: Issue の根拠は PrivDirty だが、perf-gate の `rssMb` は VmRSS の合計（共有の二重計上を含む）。PrivDirty での効果と `rssMb` での効果は別に確認する必要がある。
4. Issue #3135 の扱い: `tools/harness/format-pr-body.sh` 10 行が PR 本文に `Closes #N` を出し、`tools/harness/worker/open-pr.sh` 80 行が commit 件名に `(Closes #$ISSUE)` を付ける。どちらも保護パスで、作業者は変更できない。この PR を merge すると #3135 は自動で閉じられる。要件 1 が未実装のまま閉じないようにするには、人間が merge 前に PR 本文を `Refs #3135` に変える。

## 試行 38（HEAD `847b36db`、2026-12-25）の確認

- 受け入れコマンドを HEAD で実行した。`npm --prefix app test` は 117 ファイル・2574 件すべて成功。`npm --prefix app run build`（型検査と vite build）は成功。`bash guard/scan.sh` は 0 件。受け入れが通ることは、要件 1 が満たされたことを意味しない。
- 正常系の保存経路は、128 KiB 単位のストリーム書込（`app/src/bundle/loader.ts` `fetchAssetToStore` の `reader.read()` と `writer.write()`）で、ファイル全体を保持しない。転送バッファを縮めても、常駐量はこの経路では減らない。
- 常駐量の実体は保存コピー（OPFS）である。perf-gate の `rssMb` は起動から `stop()` までの最大値を取る（`tools/perf-gate/run.mjs` 414 行付近）。取得を遅らせる案の効果は、計測区間内に残る保存バイトの量で決まり、P3 への影響とともに未測定。
- 手元の履歴に PR #2526（merge commit `8205734e`）と PR #2961（merge commit `4f69e3b6`）が存在することを確認した。Issue 記載の RSS 増分（+95〜100 MiB、+70〜100 MiB）は、本作業者が計測していない（再現実行はしていない）。
- 要件 1 は、L-035 の方針判断（上記「要件 1 が閉じられない理由」）が決まるまで実装しない。判断前に取得の遅延や間引きを入れると、L-035 の「順次行う」と E2E `lazy-all-in-engine` の期待を、作業者が単独で変えることになる。
- レビュー指摘のうち `tools/harness/format-pr-body.sh` と `tools/harness/worker/open-pr.sh` の `Closes #N` は保護パスで、作業者は変更できない。merge 前に、人間が PR 本文と commit 件名の閉じるキーワードを `Refs #3135` に変える。

## 試行 39（HEAD `06c6b546`、2026-12-25）のレビュー指摘への対応

- 指摘 1（要件 1 が未実装）: 実装しない。理由は次のとおり。
  - 初回アイドル後の取得に上限を入れると、`app/test/unit/lazy-start.test.ts` の 2 件が固定している契約（初回アイドル後は制限しない。Issue #2501）が変わる。対象は「the first idle releases a paced file at once, before its share of the window」と「paces the files within the window, and the rest wait for the first idle, not for the end of the window」。どちらも、アイドル後に残りの取得が即時に始まることを前提にしている。テストを書き換えると、テストの弱体化に当たる。
  - L-035 は「FL の起動処理が始まった時点から順次行う」を定める。上限の導入はこの方針の変更にあたる。方針の変更は「実現が難しい」と判断した場合に限られるが、本作業者はそれを示す計測を持たない。
  - L-035（取得の時期と速さ）と L-105（`rssMb` の上限）は、この件で衝突する。どちらを優先するかは依頼者が決める。
  - 指摘のとおり、全件が 240 秒以内に完了する速度制限なら E2E `delivery/lazy-all-in-engine` は満たせる。ただし、必要な速度と効果は、lazy 全件の合計サイズと計測区間の長さで決まる。本作業者はどちらも持たない（L-009: 実測は GitHub Actions で行う）。
- 指摘 2（prefetch・有界化の単体テスト）: 対象の挙動が無いため、追加しない。この PR で追加したテストは、転送失敗時の取消しとロック解放（`app/test/unit/lazy-file.test.ts`）だけである。
- 指摘 3（`Closes #3135`）: 保護パスのため、作業者は変更できない。`tools/harness/format-pr-body.sh` 10 行目と `tools/harness/worker/open-pr.sh` 80 行目が閉じるキーワードを出す。merge 前に、人間が PR 本文と merge 件名を `Refs #3135` に変える。Issue #3135 の要件 1 が残っているため、閉じると未完了の作業が閉じられてしまう。

### 人間の判断に必要な提案（未実装）

- 候補: 初回アイドル後の取得を、残りの lazy 合計 T を H ミリ秒で配る線形スケジュールで開始する（H は E2E の 240 秒に収まる値）。取得の開始は `app/src/bundle/lazy-start.ts` の `waitForTurn` で制御し、`app/src/bundle/lazy.ts` の順次ループは変えない。取得は起動時点から順次行うため、L-035 の「アクセスを起点に始めない」は保たれる。
- 候補の代償: 上記 2 件のテストの契約を変える。効果は未計測で、CI の `Tier-1 Perf Gate` の `rssMb` と P3（音途切れ）で確認する必要がある。
- 依頼者に決めてもらう点: (a) L-035 の「順次」を、速度を抑えた順次まで許すか。(b) E2E の 240 秒の条件を維持するか。(c) 上の 2 件のテストの契約を変えてよいか。

## 残件（PM の分解案）

1. [人間] L-035 の方針判断と、E2E `lazy-all-in-engine` の扱い（上記「人間が判断すること」1・2）。
2. [作業者、判断後] 決まった方針に沿ってオンデマンド化または有界化を実装し、決定論的単体テストを `app/test/unit/` に追加する。
3. [CI] `rssMb` と P3 の実測。`tools/perf-gate/` と `tools/e2e/` は保護パスのため、変更が必要なら人間が行う。
4. [人間] 閉じるキーワード（`Closes` を `Refs` に変える）。
