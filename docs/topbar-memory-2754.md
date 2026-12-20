# #2754: トップバーの Memory Usage の 0 MB（原因は未特定）

## 結論

- 0 MB の原因は特定できていない。この変更は 0 MB の修正ではない。
- 変更は `K32GetProcessMemoryInfo` の応答の欠陥を 1 つ直すだけで、この Issue は閉じない（`Refs #2754`）。
- 作業者 VM では、`origin/main` 相当の製品コードで E2E シナリオ [`topbar/memory-usage-value`](../tools/e2e/scenarios/topbar/memory-usage-value.mjs) が 3 条件とも通り、数字欄は `K32GetProcessMemoryInfo` の `WorkingSetSize` と一致した（下の表）。これは CI の結果ではない。
- この Issue を閉じるには、この HEAD の fresh VM の CI で `topbar/value/memory`（[features/topbar.tsv](../tools/e2e/features/topbar.tsv) の 61 行目）を実行し、結果を確かめる必要がある。通れば既解決として扱う。通らなければ、下の「未確認」の 1〜3 を、ゲストの実行で確かめる。
- 受け入れコマンド（`npm --prefix app test && cargo test --locked --manifest-path lift/Cargo.toml -p ss-build`）は表示値を検査しない。通っても、0 MB の解決の証拠にはならない。

## 描画と計測の経路

既存のトップバーの数字欄はゲストが描画する。ゲストの `GetProcessMemoryInfo` ラッパーは、エミュレートしている Windows 10 では `GetProcAddress` で `kernel32.dll` の `K32GetProcessMemoryInfo` を解決する。現行の[インポート表](../lift/crates/ss-wasmgen/src/imports_table.rs)にこのエントリがあり（Issue #1391 で追加。それ以前は NULL と 127 が測られていた）、[ランタイム](../lift/runtime/ss_sysinfo.c)は `WorkingSetSize` にバイト数を返す。内訳は [VirtualAlloc のコミット済みページと生存中の HeapAlloc ブロック](../lift/runtime/ss_sys.c)、および[登録済みイメージのサイズ](../lift/runtime/ss_vmap.c)。ブラウザプロセス全体のメモリ量ではない。

## 作業者 VM での計測（CI の結果ではない）

ワーカーのビルド済み `ss-build` を使ってエンジンとバンドル `26a8c57d028d` を生成した。Vite preview と新規 Chromium プロファイルを使い、ゲストで既定プロジェクトを開いてから、既存の `topbar/memory-usage-value` を変更せずに実行した。

| ビューポート (CSS px) | DPR | トップバーの表示（スクリーンショットでも確認） | `WorkingSetSize` | シナリオの 2 回の観測間で増えた API 呼び出し |
| --- | ---: | ---: | ---: | ---: |
| 3840 × 2160 | 1 | 193 MB | 202,949,986 B | 4 |
| 1920 × 1080 | 2 | 193 MB | 203,089,442 B | 3 |
| 1280 × 720 | 1 | 175 MB | 184,149,194 B | 3 |

3 条件ともシナリオは `ok: true`。エンジンログには同一セッション内で異なる計測値も出ている（3840 × 2160: `202229090` → `204457314` → `202949986` B）。

既定のヘッドレスビューポート（780 × 493、DPR 1）では、シナリオは `ok: false`、API 呼び出しは 0 回だった。この条件では数字欄に `0 MB` が出ているのではなく、ゲストのトップバーにメモリ計器自体がなかった。

## この変更の内容と位置づけ

`ss_imp_K32GetProcessMemoryInfo`（[ss_sysinfo.c](../lift/runtime/ss_sysinfo.c)）は、`cb` が 80 以上（`PROCESS_MEMORY_COUNTERS_EX`）でも 72 バイトだけを書いていた。このため、80 バイトの構造体を渡した呼び出し側では、オフセット 72 の `PrivateUsage` が初期値のままになる。変更後は、`PrivateUsage` をコミット量（`PagefileUsage` と同じ値）で書き、80 バイトを返す。

[c_runtime_fixes.rs](../lift/crates/ss-build/tests/c_runtime_fixes.rs) の `k32_get_process_memory_info_counts_the_committed_bytes` は、`cb` 80 のとき `PrivateUsage` が `PagefileUsage` と等しく、`cb` 72 のとき 72 バイト目以降を書かないことを検査する。変更前の実装では、`cb` 80 の検査が失敗する。

ただし、数字欄の値は `WorkingSetSize`（オフセット 16）に従うと、E2E の判定（[lib/topbar.mjs](../tools/e2e/lib/topbar.mjs)）と上の計測が示している。`PrivateUsage` を読んでいる箇所は確認していない。したがって、この変更が 0 MB の原因だとは主張しない。

## 未確認

1. CI の fresh VM で `topbar/value/memory` が通るか。作業者からは CI を実行できず、結果を得ていない。
2. ゲストが `K32GetProcessMemoryInfo` をどの `cb` で呼ぶか（72 か 80 か）。`cb` が 72 未満なら、`ss_imp_K32GetProcessMemoryInfo` は `ERROR_BAD_LENGTH` で失敗し `R[0] = 0` を返す。
3. ゲストが「MB」の数字にどのフィールドを使うか。`PrivateUsage` を読んでいて、かつ `cb` 80 で呼んでいたなら、修正前は 0 のままだった可能性がある。ただし作業者 VM の計測では、数字欄は `WorkingSetSize` に従っていた。
4. 計器の値の更新が、計器の作成時だけか、定期的か。作業者 VM の 3 秒間では 3〜4 回呼ばれていた。

## 対象外

- CPU Load（別タスク）
- Frame Rate（#2380 の範囲）
