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
- #1818 のアリーナ（`lift/runtime/ss_sys.c`、`SS_VMEM_ARENA`）は、起動時に 512 MiB を一括確保しない（Issue #1818 要件 1）。
  - 予約ごとに heap の 1 ブロックを取る（`aligned_alloc`、`SS_ALLOC_GRANULARITY` = 64 KiB 境界。大きさは予約サイズを 64 KiB に切り上げた値）。予約は他の予約とブロックを共有しない。
  - 生きているブロックは表（`ss_spans`）で管理する。表の操作は `ss_span_lock` で守る。
  - 解放（`VirtualFree(..., MEM_RELEASE)` と `ss_sys_host_release`）は、そのブロックを `free()` で返し、表から外す。生きていない番地の解放は何もしない。
- 固定アドレス（`lpAddress` が 0 以外）は 487（`ERROR_INVALID_ADDRESS`）で拒否する（決定 2）。`MEM_TOP_DOWN` は heap が場所を選ぶ（決定 3）。
- テストは `lift/crates/ss-build/tests/c_runtime_fixes.rs` の `arena_reservations_are_heap_blocks_freed_on_release` が、`aligned_alloc` と `free` を決定的な stand-in heap（first fit、2048 granule = 128 MiB）へ差し替えて、次を検証する。
  - 何も確保されない初期状態で、ブロック・予約・領域が無いこと。
  - 最初の予約が 64 KiB のブロック 1 つだけを heap に要求すること（512 MiB の一括要求が無いこと）。
  - 固定アドレスが予約の内外を問わず 487 で拒否され、何も取られないこと。
  - 解放で各ブロックが `free()` で返り、heap の使用量が生きているブロックの合計と一致すること（`arena_consistent`）。
  - コミット時のゼロ初期化、decommit 後の再コミットのゼロ化、40 MiB の予約の解放。
  - 解放した番地が固定アドレスとして 487 で拒否されること。
- PM が #1818 に記録する決定事項（作業者は決定できない。Issue への記録は PM が行う）:
  1. 要件 1 の「解放時に `free()` で返却する」は、予約ごとのブロックを解放時に `free()` で返す（Issue 文言どおり）。チャンク単位の返却（旧案 (B)）は PR レビュー（`oc-pm-for-signature-studio[bot]`、2026-12-12、CHANGES REQUESTED）の指摘により撤回した。
     - 帰結: 返したブロックへ guest が古いポインタで書くと、ヒープの別の割り当て（ランタイム自身の表を含む）を壊し得る。native では解放後の書き込みは SIGSEGV で止まる。main の 512 MiB 一括アリーナは解放しないため、この破損は起きなかった。
  2. 固定番地（`lpAddress` が 0 以外）は、arena では受けず 487 で拒否する。main の 512 MiB アリーナは、その連続した範囲の空きを受け、解放後の同じ番地の再予約も成功した。予約ごとのブロックでは番地を指定できないため、この契約は要件 1 と両立しない。
     - 根拠（HEAD で確認）: ゲストの番地はリニアメモリの番地そのものである（`lift/runtime/ss_runtime.h` の `ss_addr` は範囲検査のあと `(uintptr_t)a` を返す恒等写像）。固定番地 X を受けるには、X のリニアメモリをランタイムが所有していなければならない。
     - 選択肢: (A) 512 MiB の連続アリーナを保持する（要件 1 から外れる。固定番地は main と同じ）。(B) 本 PR（予約ごとのブロック、固定番地は 487）。(C) 線形メモリの番地を選べる VA 管理を前提 Issue として切り出し、その完了まで本 PR をマージしない。
  3. `MEM_TOP_DOWN` は heap が場所を選ぶ。native（ホストが選ぶ）と同じく強制しないが、main のアリーナの最上位とは同じでない。
- PR レビュー（`oc-pm-for-signature-studio[bot]`、2026-12-12、CHANGES REQUESTED）の扱い。
  - 指摘 (c)（要件 1 の `free()` 返却）: チャンク方式を撤回し、予約ごとのブロックを解放時に `free()` で返す形へ改めた（決定 1）。
  - 指摘 (a)（固定番地の退行）: 予約ごとのブロックでは番地を指定できないため、固定番地は 487 で拒否する形になった。main との差（決定 2）は PM の判断を待つ。作業者は main の契約を復元できない。
  - テストは、予約ごとのブロックの契約（解放の `free()` 返却、heap 使用量の一致、固定番地の 487 拒否）を検証する形へ置き換えた。
- 初期メモリ: `--initial-memory` は 1,280 MiB（`GLOBAL_BASE` + 128 MiB、`link.rsp` と `DEFAULT_INITIAL_PAGES` = 20480 が一致）。静的データ・8 MiB のスタック・起動ヒープが収まることの計測値は、作業者環境では取れていない（perf-gate を実行できないため）。確認は起動ゲート（perf-gate の engine boot と boot-check）で行う。
- 差し戻し（PR レビュー `oc-pm-for-signature-studio[bot]`、CHANGES REQUESTED）への作業者の確認（HEAD `f628f3a6` 基準。判断は作業者が決めていない）:
  - 固定番地（`lpAddress` が 0 以外）の呼び出し元: ランタイム内で `ss_sys_host_reserve` を呼ぶのは `lift/runtime/ss_vmap.c` の 2 箇所（822 行・929 行）だけで、どちらも `want` は 0 である。ゲストが `VirtualAlloc` に固定番地を渡すかは、リポジトリ内の文書・テストからは確認できない（実行トレースが無い）。決定 2 の実影響は、この点に依る。
  - 決定 2 は PM の記録待ちのままである。main の契約を戻す（選択肢 A）は要件 1 と両立しない。Issue を先に改訂して本 PR を合わせる（選択肢 B の追認、または C）かを PM が決める。
  - `arena_reservations_are_heap_blocks_freed_on_release` は HEAD で通る（`cargo test --locked -p ss-build --test c_runtime_fixes`）。`cargo fmt --check`・`guard/scan.sh`（0 件）も通る。`rc_helpers`（`ss-wasmgen`）は 2 件とも通る（約 3 秒）。
  - 記録していなかった変更（PM が Issue に記録する）: `lift/runtime/ss_thread.c` の `ss_thread_terminate_prog`。OS ワーカー（`is_os`）のスタックは `va_free` しない。根拠: `reusable_slot()`（377 行）は `os_done_futex` が 3 になるまで OS ワーカーを再利用しない。`ss_thread_os_entry_cur()`（2102 行）は本体終了時にスタックを `va_free` する。本体が終わらないワーカーはスタックを保持する（漏れだが、解放後の使用ではない）。Issue 本文のファイル一覧には無い。
  - 未計測の増分: `ss_host_claim` は予約サイズを `SS_ALLOC_GRANULARITY`（64 KiB）へ切り上げてブロックを取る（`blk = ss_up(size, SS_ALLOC_GRANULARITY)`）。4 KiB の予約でも 64 KiB のブロックになり、main の詰めたアリーナより多く消費し得る。上の `rssMb`・`engineMemoryBytes` の上限は、この変更の前に測った値である。再固定（手順 1）でこの差を測る。
- 再検証（HEAD `f19a6837`、作業者環境で受け入れコマンドの全段を実行）: `cargo fmt --check`、`cargo test --locked -p ss-build -p ss-wasmgen`（全テストバイナリと doc-tests 通過）、`npm run fmt:check`・`lint`・`build`・`test`（88 ファイル通過・1 スキップ、1605 件通過・10 件スキップ）、`guard/scan.sh`（0 件）はすべて通過する。
- 残る CHANGES REQUESTED の 2 点（固定番地の拒否、MEM_TOP_DOWN の不履行）はテストやコードの不具合ではなく、Issue #1818 の要件どうしの衝突である。作業者は解消できない。根拠（HEAD の行番号）:
  - `lift/runtime/ss_sys.c` 974 行: `ss_host_claim` は `want` が 0 以外なら 0 を返す。
  - 同 1062〜1068 行: arena 版の `ss_map_reserve` は `top` を捨てる。
  - 同 1281〜1289 行: 固定番地の予約は `ss_map_reserve(base, ..., 0)` が失敗し、487 で返る。
  - `lift/runtime/ss_vmap.c` 822・929 行: `ss_sys_host_reserve(0, ...)` の 2 箇所だけで、どちらも `want` は 0 である。
  - `lift/crates/ss-build/tests/c_runtime_fixes.rs` の `arena_reservations_are_heap_blocks_freed_on_release`（4567 行）は、この 487 の挙動を検証している。
  - 要件 1（512 MiB 一括確保の廃止と解放時の `free()`）と、固定番地・MEM_TOP_DOWN の契約は、線形メモリの番地を選べる VA 管理（決定 2 の選択肢 C）なしには同時に満たせない。heap のブロックは番地を指定できない。
  - よって、PM が Issue #1818 を改訂して決定 2・3 の選択肢 B を追認するか、選択肢 C を前提 Issue として切り出すまで、この PR は CHANGES REQUESTED のままになる。
- 再検証（HEAD `7d285a24`、作業者環境で受け入れコマンドの全段を実行、すべて通過）: `cargo fmt --check`、`cargo test --locked -p ss-build`（終了コード 0）、`cargo test --locked -p ss-wasmgen`（`hybrid` の 11 件を含み通過）、`npm run fmt:check`・`lint`・`build`、`npm test`（88 ファイル通過・1 スキップ、1605 件通過・10 件スキップ）、`guard/scan.sh`（0 件）。CI の失敗は `LLM Code Review` の CHANGES REQUESTED（上の 2 点）だけで、テストとビルドの不具合ではない。
- 固定番地の呼び出し元の確認（HEAD `7d285a24`）: `lift/runtime/` に、`VirtualAlloc` へ非 NULL の `lpAddress` を渡す C コードは見つからなかった（`ss_thread.c` 1926 行は `ss_imp_VirtualAlloc()` を呼ぶだけ）。ゲストの PE が固定番地を渡すかは、lift 後のコードの実行で `VirtualAlloc` の引数を実測するまで未確認である。決定 2 を選ぶ前にこの実測を前提タスクとして切り出すと、判断材料になる。
- 再検証（HEAD `a8034610`、作業者環境）: 受け入れコマンドの全段が通過した。`cargo fmt --check`、`cargo test --locked -p ss-build`（全テスト通過）、`cargo test --locked -p ss-wasmgen`（全テスト通過）、`npm run fmt:check`・`lint`・`build`、`npm test`（88 ファイル通過・1 スキップ、1605 件通過・10 件スキップ）、`bash guard/scan.sh`（0 件）。残る 2 点（固定番地の 487 拒否、`MEM_TOP_DOWN` の不履行）は、テストやビルドの不具合ではなく Issue #1818 の要件どうしの衝突である。作業者はコードだけでは解消できない。
  - 固定番地を受けられない理由（HEAD で確認）:
    - ゲストの番地は線形メモリの番地そのものである（`lift/runtime/ss_runtime.h` の `ss_addr`、79〜85 行は恒等写像）。
    - 線形メモリの `[0x10000, GLOBAL_BASE)` は PE イメージの配置域である（`lift/crates/ss-build/src/plugins.rs` の `GLOBAL_BASE` は 32 行、イメージの番地割当 `assign_bases` は 2127・2191 行）。イメージは `lift/runtime/ss_vmap.h` の 33 行のとおり VirtualAlloc の領域表の外にある。
    - データ・スタック・ヒープは `GLOBAL_BASE` より上にある（`plugins.rs` 2000〜2001 行の計測コメント）。
    - 予約ごとのブロック（`lift/runtime/ss_sys.c` の `ss_host_claim`、974 行の `want` 拒否と 988 行の `aligned_alloc`）は heap が番地を選ぶ。よって指定番地も `MEM_TOP_DOWN` の上位配置も実現できない。
    - 指定番地にブロックを置くには、その番地の線形メモリをランタイムが所有し、イメージ配置と heap の両方と衝突しないことを保証する必要がある。これは決定 2 の選択肢 (C) であり、予約ごとのブロックの変更では届かない。
  - PM に求める決定（作業者は決めない）:
    - (B) Issue #1818 を改訂し、固定番地は 487、`MEM_TOP_DOWN` は heap 任せと明記する。改訂後に `ss_host_claim`・`ss_map_reserve`・`ss_sys.h`/`ss_sys.c` の注釈・`arena_reservations_are_heap_blocks_freed_on_release` を一括で合わせる。
    - (C) 線形メモリの番地を選べる VA 管理を前提 Issue として切り出し、その完了まで本 PR を保留する。
- 再検証（HEAD `b8e5565c`、作業者環境、2026-12-12）: `cargo build --release --locked --manifest-path lift/Cargo.toml`（16 秒）、`ss-build engine`（14 分 46 秒、終了コード 0）、`ss-build bundle`（9 分 15 秒、終了コード 0）、`npm run build --prefix app`、`node tools/boot-check/boot-bundle.mjs`（終了コード 0）が通過した。boot-check は `error` null・`standIn` false・`state` engine-idle、`elapsedMs` 中央値 12221 ms（サンプル 12523・11120・12221 ms）、cold 11186 ms で、`verify-engine-bundle.sh` の `jq -e` 条件（`elapsedMs <= 15000`）を満たす。
  - CI の `Build Engine & Bundle`（run `48988006477`）の失敗箇所は、ログ抜粋の `true` と `false`（`jq -e` の出力）から、`verify-engine-bundle.sh` の boot-check 判定と推定される。どの条件で `false` になったかは、`gh` が未認証のためログで確定できない。候補は、ランナーの遅さで `elapsedMs` が 15000 ms を超えたこと（ローカル中央値 12221 ms は上限の約 81%）か、CI 固有の起動失敗である。
  - 起動自体は作業者環境で再現しない。固定番地と `MEM_TOP_DOWN` の CHANGES REQUESTED（上の決定 2・3）は、この確認によって変わらない。
- 作業者環境では perf-gate を実行していない（`gh` が未認証で run の成果物を読めない。上の値は CI 実測からの転記である）。
- 以前の記録にあった rssMb 2743〜2837 MiB のうち、出典を確認できたのは run `48774465332` の 2762.15 MiB だけである。他の値は採用しない。
- `origin/main` には 3 指標の計測（`tools/perf-gate/run.mjs`・`eval.mjs`）と上限（`tools/perf-gate/baseline.json`）が既に入っている。この PR（#1818）は perf-gate の計測コードも設定も変えない。上限の再固定は #1818 のマージ後に行う（下の手順）。
- `rssMb` と `engineMemoryBytes` は上限（`baseline` と `maxRatio`）を置いている。上限が無い指標は `tools/perf-gate/eval.mjs` の `hasCeiling` により必ず失敗する（fail-closed）。
- 検証根拠（HEAD で確認）:
  - ゲストの番地はリニアメモリの番地そのものである。`lift/runtime/ss_runtime.h` の `ss_addr`（79 行目以降）は範囲検査のあと `(uintptr_t)a` を返す恒等写像で、ゲストのロードとストアはこの番地へ直接行く。よって固定番地 X を受けるには、X のリニアメモリをランタイムが所有していなければならない。これが、固定番地を 487 で拒否する理由である（決定 2）。

## 再固定の手順（#1818 マージ後）

1. #1818 を main へマージし、Issue #1819 の PR のブランチ（`agent/issue-1819`）を新しい main へ取り込む（rebase または merge）。取り込み後の PR head で perf-gate（`app-ci.yml` の `perf-gate` ジョブ）を 3 回実行し、run ID と head SHA を控える。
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
