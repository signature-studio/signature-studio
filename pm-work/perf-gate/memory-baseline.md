# L-105 p1 メモリ 3 指標の基準値（Issue #1819）

対象は `tools/perf-gate/baseline.json` の `p1.rssMb`・`p1.engineMemoryBytes`・`p1.osWorkerCount`。このファイルは固定値の出典と再固定の手順だけを置く。

## 現在の状態（暫定固定）

- `p1.rssMb` と `p1.engineMemoryBytes` の上限は、前提 #1818 を含まない PR head の CI 実測 2 回から暫定的に固定した。#1818 は `origin/main`（確認時 `074bc158`）に入っていない。#1818 の変更は `origin/agent/issue-1818`（先頭 `7df96a9d`）にのみある。
- 実測の出典は、失敗ジョブ `Tier-1 Perf Gate (L-105, Cached WASM)` の成果物 `perf-gate.json` の `measured.p1`。
  - run `48774465332`（PR head `89a570f4`）: `rssMb` 2762.15 MiB・`engineMemoryBytes` 2057830400 B・`osWorkerCount` 4
  - run `48777629373`（PR head `d95ad9d1`）: `rssMb` 2628.32 MiB・`engineMemoryBytes` 2057830400 B・`osWorkerCount` 4
  - 2 回とも、失敗の原因は `rssMb`・`engineMemoryBytes` の上限未設定（no ceiling）だけだった。他の P1・P2・P3 の指標はすべて合格した。
- 固定値は次のとおり。
  - `rssMb`: 中央値 2695.24 MiB × `maxRatio` 1.15 = 上限 3099.53 MiB。
  - `engineMemoryBytes`: 2 回で一致した 2057830400 B × `maxRatio` 1.05 = 上限 2160721920 B。
  - `osWorkerCount`: 要件どおり上限 4。変えない。
- 2 回の実測で `rssMb` は約 5% ばらついた。上限は、そのばらつきの 2 倍以上の余裕を取った値である。
- 上限は #1818 を含まない値から決めた。#1818 は linker の初期メモリを 1.5 GiB から 1.25 GiB へ下げるため、実測値は下がる見込みである（未確認）。そのため、#1818 がマージされても上限を超えにくい。ただし上限は緩いので、#1818 の後で再固定して締め直す（下の手順）。
- 作業者環境では perf-gate を実行できない（Playwright と Chromium が無く、`gh` が未認証で run の成果物を読めない）。上の値は CI 実測からの転記である。
- 以前の記録にあった rssMb 2743〜2837 MiB のうち、出典を確認できたのは run `48774465332` の 2762.15 MiB だけである。他の値は採用しない。
- `origin/main` には 3 指標の計測コードも設定も無い（`tools/perf-gate/run.mjs`・`baseline.json`・`eval.mjs` で `rssMb`・`engineMemoryBytes`・`osWorkerCount` の一致はゼロ）。この PR のマージで初めて main の perf-gate に入る。
- `rssMb` と `engineMemoryBytes` は上限（`baseline` と `maxRatio`）を置いている。上限が無い指標は `tools/perf-gate/eval.mjs` の `hasCeiling` により必ず失敗する（fail-closed）。

## 再固定の手順（#1818 マージ後）

1. #1818 を main へマージし、この PR のブランチ（`agent/issue-1819`）を新しい main へ取り込む（rebase または merge）。取り込み後の PR head で perf-gate（`app-ci.yml` の `perf-gate` ジョブ）を 3 回実行し、run ID と head SHA を控える。
2. 各 run の成果物（`.github/actions/run-perf-gate` が出す `perf-gate.json`。アップロードは `if: always()` のため、ゲートが赤くても残る）の `measured.p1` から `rssMb`・`engineMemoryBytes` を読む。
3. 3 回の中央値を `baseline` とし、`rssMb` は `maxRatio`（現在 1.15）、`engineMemoryBytes` は `maxRatio`（現在 1.05）で上限を置く。`maxRatio` は実測のばらつきから決める。`osWorkerCount` の上限 4 は変えない。
4. `spec/perf-gate.test.mjs` の shipped baseline 系テスト（`the shipped baseline pins a ceiling ...` と `the shipped baseline fails rssMb and engineMemoryBytes overruns`）の数値を、新しい上限に合わせて置き換える。健全値は合格し、上限を超える値は失敗することを確かめる。合成フィクスチャは使わない。
5. この文書の「現在の状態」を、固定に使った run ID と SHA で差し替える。`baseline.json` の `provenance.memory.status` を「固定済み」へ更新する。

## 単位と定義

- `rssMb`: ルートと全子孫プロセスの `VmRSS`（KiB）を 1024 で割った MiB の合計のピーク。1 MiB = 1,048,576 B。共有ページはプロセスごとに計上するため、実際の常駐量より大きく出る。Issue #1819 は単位を `MB` と書くが、本実装はこの定義の MiB のまま（`baseline.json` の `unit` は `MiB`）。逸脱はこの文書で記録する。
- `engineMemoryBytes`: ブート時の `window.__app.engineMemoryBytes`（バイト）の中央値。
- `osWorkerCount`: 対象ブラウザコンテキストの専用 OS pthread ワーカー（URL または title が `pthread-worker` / `fl-pthread-`、type が `worker`）の数のピーク。専用ワーカー数は `emscripten_num_logical_cores`（既定は `navigator.hardwareConcurrency`）に従うため、vCPU が 4 を超える runner では上限を超え得る。その扱いは未確認。

## 未計測の影響

- `tools/perf-gate/run.mjs` の `startMemorySampler` は 500 ms ごとに `/proc` の全走査（`descendants()`）と `Target.getTargets` を行う。ゲートと同じイベントループで走るため、P2 のフレーム時間・遅延や P3 の計数に影響し得る。サンプラーあり・なしの比較実行は未実施。
- 500 ms より短いメモリのピークや、専用ワーカーの瞬間的な増減は取り逃す。ゲートが測るのは継続的な常駐メモリとワーカー数である。
- 根プロセスが見つからない場合、`rssMb` は欠損として失敗し、ログに理由を出す。
