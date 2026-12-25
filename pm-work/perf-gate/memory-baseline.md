# L-105 p1 メモリ 3 指標の基準値（Issue #1819）

対象は `tools/perf-gate/baseline.json` の `p1.rssMb`・`p1.engineMemoryBytes`・`p1.osWorkerCount`。このファイルは固定値の出典と再固定の手順だけを置く。

## 現在の状態（暫定固定・ディスク永続フェーズ別プロファイル構成へ移行済み／上限再固定前）

- `p1.rssMb` と `p1.engineMemoryBytes` の数値上限は、旧シークレット（OTR）コンテキスト構成（`chromium.launch()` + `browser.newContext()`）での CI 実測 2 回から暫定固定した値を一切緩和せず維持している。
- 実測の出典は、ジョブ `Tier-1 Perf Gate (L-105, Cached WASM)` の成果物 `perf-gate.json` の `measured.p1`。
  - run `48774465332`（PR head `89a570f4`）: `rssMb` 2762.15 MiB・`engineMemoryBytes` 2057830400 B・`osWorkerCount` 4
  - run `48777629373`（PR head `d95ad9d1`）: `rssMb` 2628.32 MiB・`engineMemoryBytes` 2057830400 B・`osWorkerCount` 4
  - 2 回とも、当時の失敗原因は `rssMb`・`engineMemoryBytes` の上限未設定（no ceiling）だけだった。他の P1・P2・P3 の指標はすべて合格した。
- 固定値は次のとおり（旧構成から一切緩和していない）。
  - `rssMb`: 中央値 2695.24 MiB × `maxRatio` 1.15 = 上限 3099.53 MiB。
  - `engineMemoryBytes`: 2 回で一致した 2057830400 B × `maxRatio` 1.05 = 上限 2160721920 B。
  - `osWorkerCount`: 要件どおり上限 4。変えない。
- 計測基盤の変更経緯と設計根拠（`Refs #3135`）
  - 旧シークレット（OTR）構成では Chromium が OPFS をルートプロセスの RAM（`ObfuscatedFileUtilMemoryDelegate`）に保持するため、`L-035` バックグラウンド取得の OPFS 書き込みでルートプロセスが大幅に膨張した（実測 `run 51769322859` / `job 160047614299` で `rootPid=2613` が `VmRSS=819.95 MiB`・`Private_Dirty=715.89 MiB`・`Anonymous=715.87 MiB`、フェーズ別ピークが `p1-boot=2334.78 -> p2-ui=3104.31 -> p3-audio=2872.09 MiB`）。
  - `PR #3298`（`76bc8e19`）は単一 `launchPersistentContext` を再利用してフェーズ間に CDP `Storage.clearDataForOrigin` を呼ぶ方式を試行した。`P1 boot 1/3` ではディスク永続 OPFS により `rootPid Private_Dirty` が `678–785 MiB` から `30.96–32.40 MiB`（`-650〜-750 MiB`、`p1-boot` ピーク `VmRSS=2011–2295 MiB`・`Pss=1533–1715 MiB`）へ低下することが実証されたが、`P1 boot 2/3` で Chromium のキャッシュ済み OPFS ハンドル状態が破壊され `InvalidStateError`（`persistent storage check`）で再現性よく失敗したため、`PR #3317` でリバートした。
  - これを踏まえ、`tools/perf-gate/run.mjs` は `tools/e2e/lib/browser.mjs` の `launchBrowser` / `newPage`（`chromium.launchPersistentContext(createProfileDir())`）経由で、**各コールドブート（`P1 boot 1..3`）および各フェーズ（`P2 UI`・`P3 Audio`）ごとに新しい空のディスク永続プロファイルを起動し、終了・例外・クラッシュ時に必ず削除する構成**を採用する（`Storage.clearDataForOrigin` によるプロファイル再利用は行わない）。
  - `PR #3339`（`5a330d1b`）で `.github/actions/run-perf-gate/resolve-perf-gate-mode.sh`・`run-gate.sh` に C-03 trusted-operator HEAD 実行モードが入ったため、`tools/perf-gate/` の変更は PR CI 上でマージ前に HEAD の `run.mjs` を実機実行できる（評価は `origin/main` の `eval.mjs` と `baseline.json` で独立再検証）。
- 3 指標の計測コードと評価設定（`tools/perf-gate/run.mjs` の `startMemorySampler`、`tools/perf-gate/eval.mjs` の `REQUIRED_P1_MEMORY`、`tools/perf-gate/baseline.json` の各エントリ）は `main` に存在する。
- `rssMb` と `engineMemoryBytes` は上限（`baseline` と `maxRatio`）を置いている。上限が無い指標は `tools/perf-gate/eval.mjs` の `hasCeiling` により必ず失敗する（fail-closed）。

## 再固定の手順（Step 2: ディスク永続・フェーズ別プロファイル構成のマージ後 `main` 実測）

1. 本変更を `main` へマージした後、`main` 上の `Tier-1 Perf Gate (L-105)`（`.github/actions/run-perf-gate`）を 3 回実行し、各 run ID・commit SHA・`smaps_rollup` 内訳を確認する（`Refs #3135`）。
2. 各 run の成果物 `perf-gate.json` の `measured.p1`（および必要に応じ P1/P2/P3 の実測値）から `rssMb`・`engineMemoryBytes`・`osWorkerCount` を読む。
3. 実測 3 回の中央値を新しい `baseline` とし、`rssMb` は `maxRatio`（現在 1.15）、`engineMemoryBytes` は `maxRatio`（現在 1.05）で上限を再導出する。既存上限を緩和してはならない（下方向への引き締めのみ）。`osWorkerCount` の上限 4 は変えない。
4. `spec/perf-gate.test.mjs` の shipped baseline 系テスト（`the shipped baseline pins a ceiling ...` と `the shipped baseline fails rssMb and engineMemoryBytes overruns`）の数値を、新しい上限に合わせて置き換える。健全値は合格し、上限を超える値は失敗することを確かめる。合成フィクスチャは使わない。
5. この文書の「現在の状態」を、固定に使った 3 回の run ID と SHA で差し替える。`baseline.json` の `provenance.memory.status` と `p1.rssMb.method` を「固定済み」へ更新する。

## 障害時のロールバック方針

- 万一マージ後の `main` 側 `Tier-1 Perf Gate (L-105)` で計測基盤エラーが発生した場合は、trusted-operator ブランチ（`agent/issue-*` 以外）から `tools/perf-gate/run.mjs` の修正またはリバート PR を開けば、`PR #3339` の C-03 HEAD モードにより PR CI / Merge Queue 上で修正後の `run.mjs` がそのまま実機検証されて安全に復旧できる。

## 単位と定義

- `rssMb`: 各コールドブート／フェーズで起動する空ディスク永続プロファイル（`--user-data-dir=<profileDir>`）の Chromium ルートと全子孫プロセスの `VmRSS`（KiB）を 1024 で割った MiB 合計の全フェーズ最大値。1 MiB = 1,048,576 B。共有ページはプロセスごとに計上するため、実際の常駐量より大きく出る。Issue #1819 は単位を `MB` と書くが、本実装はこの定義の MiB のまま（`baseline.json` の `unit` は `MiB`）。逸脱はこの文書で記録する。
- `engineMemoryBytes`: ブート時の `window.__app.engineMemoryBytes`（バイト）の中央値。
- `osWorkerCount`: 各フェーズの永続ブラウザコンテキスト（`Target.getTargetInfo` で取得した `browserContextId`）における専用 OS pthread ワーカー（URL または title が `pthread-worker` / `fl-pthread-`、type が `worker`）の数の全フェーズ最大値。専用ワーカー数は `emscripten_num_logical_cores`（既定は `navigator.hardwareConcurrency`）に従うため、vCPU が 4 を超える runner では上限を超え得る。その扱いは未確認。

## 未計測の影響

- `tools/perf-gate/run.mjs` の `startMemorySampler` は 500 ms ごとに `/proc` の全走査（`listProcessTree()`）と `Target.getTargets` を行う。ゲートと同じイベントループで走るため、P2 のフレーム時間・遅延や P3 の計数に影響し得る。サンプラーあり・なしの比較実行は未実施。
- 500 ms より短いメモリのピークや、専用ワーカーの瞬間的な増減は取り逃す。ゲートが測るのは継続的な常駐メモリとワーカー数である。
- 必須フェーズ（`p1-boot`・`p2-ui`・`p3-audio`）または各起動コンテキストのいずれかで根プロセスが見つからない場合は `rssMb` を、`Target.getTargets` 取得に一度も成功しない場合は `osWorkerCount` を欠損（`null`）として失敗させ、ログに理由を出す。
