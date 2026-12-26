# L-105 p1 メモリ 3 指標の基準値（Issue #1819）

対象は `tools/perf-gate/baseline.json` の `p1.rssMb`・`p1.engineMemoryBytes`・`p1.osWorkerCount`。このファイルは固定値の出典と再固定の手順だけを置く。

## 現在の状態（固定済み・ディスク永続フェーズ別プロファイル構成）

- `p1.rssMb` と `p1.engineMemoryBytes` は、`PR #3377`（`7948ac3d`・各コールドブート／フェーズ別の空ディスク永続プロファイル構成）マージ後の `main` マージキュー `Tier-1 Perf Gate (L-105)` 実測 5 回の中央値から下方向のみに再固定した（`#3135` Step 2）。
- 実測の出典は、マージ済みコミットに対するジョブ `Tier-1 Perf Gate (L-105)` の成果物 `perf-gate.json`（`measured.p1` と `diagnostics.rssBreakdown`）。
  - run `51887267862`（`875df1cc`・`PR #3412`）: `rssMb` 2393.57 MiB（`Pss` 1969.93・`Private_Dirty` 1726.94・`rootPid` `Private_Dirty` 25.00 MiB）・`engineMemoryBytes` 1649410048 B・`osWorkerCount` 4
  - run `51890400257`（`db1f745a`・`PR #3413`）: `rssMb` 2433.09 MiB（`Pss` 2000.36・`Private_Dirty` 1756.95・`rootPid` `Private_Dirty` 26.56 MiB）・`engineMemoryBytes` 1649410048 B・`osWorkerCount` 4
  - run `51892542321`（`152297d3`・`PR #3410`）: `rssMb` 2369.80 MiB（`Pss` 1930.21・`Private_Dirty` 1688.16・`rootPid` `Private_Dirty` 25.91 MiB）・`engineMemoryBytes` 1615855616 B・`osWorkerCount` 4
  - run `51893563578`（`4867a2d4`・`PR #3415`）: `rssMb` 2390.96 MiB（`Pss` 1950.55・`Private_Dirty` 1706.87・`rootPid` `Private_Dirty` 26.66 MiB）・`engineMemoryBytes` 1649410048 B・`osWorkerCount` 4
  - run `51897520505`（`6d967237`・`PR #3411`）: `rssMb` 2469.85 MiB（`Pss` 2030.40・`Private_Dirty` 1787.23・`rootPid` `Private_Dirty` 26.02 MiB）・`engineMemoryBytes` 1615855616 B・`osWorkerCount` 4
  - 5 回とも P1・P2・P3 の全 46 指標が合格した。フェーズ別ピークは `p1-boot` 1867.77–1996.20 MiB、`p2-ui` 2369.80–2469.85 MiB、`p3-audio` 2206.60–2246.87 MiB に収まり、旧シークレット構成で `715.89 MiB` まで膨張していた `rootPid` `Private_Dirty` は `25.00–26.66 MiB` に低下した。
- 固定値は次のとおり（いずれも旧暫定上限からの下方向引き締めのみ）。
  - `rssMb`: 5 回の中央値 2393.57 MiB × `maxRatio` 1.15 = 上限 2752.61 MiB（観測最大 2469.85 MiB に対して +282.76 MiB / +11.45% の余裕。旧暫定 baseline 2695.24 MiB / 上限 3099.53 MiB から下方向へ引き締め）。
  - `engineMemoryBytes`: 5 回の中央値 1649410048 B（1573.00 MiB）× `maxRatio` 1.05 = 上限 1731880550.4 B（1651.65 MiB、観測最大 1649410048 B に対して +82470502.4 B / +78.65 MiB の余裕。Issue #1818 の `SS_VMEM_ARENA` 動的確保・小刻み拡張を反映し、旧暫定 baseline 2057830400 B / 上限 2160721920 B から下方向へ引き締め）。
  - `osWorkerCount`: 要件どおり上限 4。変えない。
- 計測基盤の変更経緯と設計根拠（`#3135`・`PR #3377`・`#1818`）
  - 旧暫定固定（run `48774465332` `89a570f4` `rssMb` 2762.15 MiB・run `48777629373` `d95ad9d1` `rssMb` 2628.32 MiB、いずれも `engineMemoryBytes` 2057830400 B・`osWorkerCount` 4）は、旧シークレット（OTR）コンテキスト構成（`chromium.launch()` + `browser.newContext()`）かつ Issue #1818 反映前の実測に基づいていた。
  - 旧シークレット（OTR）構成では Chromium が OPFS をルートプロセスの RAM（`ObfuscatedFileUtilMemoryDelegate`）に保持するため、`L-035` バックグラウンド取得の OPFS 書き込みでルートプロセスが大幅に膨張した（実測 `run 51769322859` / `job 160047614299` で `rootPid=2613` が `VmRSS=819.95 MiB`・`Private_Dirty=715.89 MiB`・`Anonymous=715.87 MiB`、フェーズ別ピークが `p1-boot=2334.78 -> p2-ui=3104.31 -> p3-audio=2872.09 MiB`）。
  - `PR #3298`（`76bc8e19`）は単一 `launchPersistentContext` を再利用してフェーズ間に CDP `Storage.clearDataForOrigin` を呼ぶ方式を試行した。`P1 boot 1/3` ではディスク永続 OPFS により `rootPid Private_Dirty` が `678–785 MiB` から `30.96–32.40 MiB`（`-650〜-750 MiB`、`p1-boot` ピーク `VmRSS=2011–2295 MiB`・`Pss=1533–1715 MiB`）へ低下することが実証されたが、`P1 boot 2/3` で Chromium のキャッシュ済み OPFS ハンドル状態が破壊され `InvalidStateError`（`persistent storage check`）で再現性よく失敗したため、`PR #3317` でリバートした。
  - これを踏まえ、`PR #3377`（`7948ac3d`）で `tools/perf-gate/run.mjs` は `tools/e2e/lib/browser.mjs` の `launchBrowser` / `newPage`（`chromium.launchPersistentContext(createProfileDir())`）経由で、**各コールドブート（`P1 boot 1..3`）および各フェーズ（`P2 UI`・`P3 Audio`）ごとに新しい空のディスク永続プロファイルを起動し、終了・例外・クラッシュ時に必ず削除する構成**へ移行した（`Storage.clearDataForOrigin` によるプロファイル再利用は行わない）。
  - `PR #3339`（`5a330d1b`）で `.github/actions/run-perf-gate/resolve-perf-gate-mode.sh`・`run-gate.sh` に C-03 trusted-operator HEAD 実行モードが入ったため、`tools/perf-gate/` の変更は PR CI 上でマージ前に HEAD の `run.mjs`・`baseline.json` を実機実行できる（評価は `origin/main` の `eval.mjs` と `baseline.json` でも独立再検証）。
- 3 指標の計測コードと評価設定（`tools/perf-gate/run.mjs` の `startMemorySampler`、`tools/perf-gate/eval.mjs` の `REQUIRED_P1_MEMORY`、`tools/perf-gate/baseline.json` の各エントリ）は `main` に存在する。
- `rssMb` と `engineMemoryBytes` は上限（`baseline` と `maxRatio`）を置いている。上限が無い指標は `tools/perf-gate/eval.mjs` の `hasCeiling` により必ず失敗する（fail-closed）。

## 再固定の手順（今後の下方向引き締め）

1. `main` マージ後の `Tier-1 Perf Gate (L-105)`（`.github/actions/run-perf-gate`）を 3 回以上実行し、各 run ID・commit SHA・`smaps_rollup` 内訳を確認する。
2. 各 run の成果物 `perf-gate.json` の `measured.p1`（および必要に応じ P1/P2/P3 の実測値）から `rssMb`・`engineMemoryBytes`・`osWorkerCount` を読む。
3. 実測の中央値を新しい `baseline` とし、`rssMb` は `maxRatio`（現在 1.15）、`engineMemoryBytes` は `maxRatio`（現在 1.05）で上限を再導出する。既存上限を緩和してはならない（下方向への引き締めのみ）。`osWorkerCount` の上限 4 は変えない。
4. `spec/perf-gate.test.mjs` の shipped baseline 系テスト（`the shipped baseline pins a ceiling ...` と `the shipped baseline fails rssMb and engineMemoryBytes overruns`）および `spec/ci/run-perf-gate-mode.test.mjs` の `healthyMeasured` の数値を、新しい上限に合わせて置き換える。健全値は合格し、上限を超える値は失敗することを確かめる。合成フィクスチャは使わない。
5. この文書の「現在の状態」を、固定に使った run ID と SHA で差し替え、`baseline.json` の `provenance.memory.status` と `p1.rssMb.method` も最新化する。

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
