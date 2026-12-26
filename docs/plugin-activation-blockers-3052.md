# #3052: 内蔵 DLL の一括有効化に必要な前提

PR #3429 の作業ブランチ（`4b11bacd`）では、モジュール数の上限引き上げ（完了条件 2）と指定の受け入れテスト（条件 4）は確認済み。アドレス空間の拡張（条件 1）と新規 DLL の一括有効化（条件 3）は未達。キャンセルされた CI のログはビルド失敗の根拠にしない。

## 1. 対象を確定し、WebAssembly メモリ予算を承認する

- `lift/crates/ss-build/src/plugins.rs` の `GLOBAL_BASE` は #3376 で `0x4850_0000` になった。同ファイルの `the_built_in_dlls_outside_the_table_fit_the_image_area` は、従来値 `0x4800_0000` からの拡張を 80 MiB 以内に制限する。指定値 `0x7000_0000` は従来値から 640 MiB 増で、このコンパイル時アサーションに反する。現行の上限は変更しない。
- `inputs/plugin-bases.tsv` の最終行の `base_hex + aligned_size` は `0x39BC_0000`。この末尾から `assign_bases` が追記に使える範囲は、現行値で 233.25 MiB、指定値でも 868.25 MiB。Issue 記載の内蔵 478.8 MiB と外部・コア 635.5 MiB の全量が追加なら、合計 1,114.3 MiB は指定値でも収まらない。登録済みの行や同一イメージを共有する別名を差し引いた後の必要量を、64 KiB 境界に切り上げて再集計する。
- 予算変更が必要なら別タスクで承認する。`lift/harness/web/link.rsp` の `--global-base` / `--initial-memory`、`app/src/engine/wasm-runtime.ts` の `DEFAULT_INITIAL_PAGES`、対応する検証を揃え、起動・描画・音声の性能ゲートを通す。指定値の場合、初期メモリは現在の 20,560 ページから 30,720 ページになる。

## 2. 個別フックなしでリフト・ロードできるようにする

- `lift/crates/ss-build/src/plugins.rs` の `builtin_rows` は、`inputs/plugin-classes.tsv` のフック要否が `要` または `既存` の DLL を含むフォルダ全体を除外する。Maximus、Gross Beat、Edison、Fruity Parametric EQ 2、Harmor、Slicex の本体は `要`。Kepler の本体は `既存` で、同じフォルダの補助 DLL が `不要` でも自動発見されない。ベース表の追記やインポート監査の合格では、この判定は変わらない。
- `origin/main` の `lift/crates/ss-build/tests/builtin_keys.txt` の 5 キーは、PR が `inputs/plugin-bases.tsv` へ追記した 5 キーと一致する。ベース表の既存 117 行は変更されていないが、追記は既に自動発見されていたイメージのベース固定であり、新規有効化は 0 件。
- 前提タスクでは、除外されている PE32+ の本体と補助 DLL を、`L-141` / ADR-018 に従ってモジュール名や RVA に依存しない処理でリフト・ロードできることを示す。`既存` / `要` を `不要` に付け替えたり、個別フックを追加したりしない。
- その上で GitHub Actions の抽出済み PE を対象に `ss-wasmgen audit-imports --max-unresolved 0` を実行し、監査に入力した候補と実際の `modules.tsv` / `realmods.list` を照合する。`lift/crates/ss-wasmgen/src/audit_imports.rs` は指定された PE のインポート解決だけを検査する。`tools/harness/run-engine-audit-imports.sh` は既に生成された `modules.tsv` を対象にするため、通常の CI 監査だけでは自動発見から除外された DLL を検証できない。候補の監査とは別に、生成物への収録と起動・ロードを確認する。

## 検証とマージ判断

`cargo test --locked --manifest-path lift/Cargo.toml -p ss-build && node --test spec/plugin-rows.test.mjs spec/plugin-hooks.test.mjs` は終了コード 0。`RM_MAX`（`lift/runtime/ss_realmod.c`）、`SHARED_MODULE_REALMODS`（`lift/runtime/ss_cursor.c`）、`MAIN_REAL_MAX`（`lift/harness/two/main_two.c`）はいずれも 1024。指定コマンドは現行設定の整合性を検証するもので、条件 1・3 の達成を示すものではない。

この PR で #3052 を閉じない。`tools/harness/format-pr-body.sh` が PR 本文に、`tools/harness/worker/open-pr.sh` が生成コミットに終了キーワードを付けるため、手動でスコープを切り分けてマージする場合は、ハーネスの処理後に PR 本文とマージコミットの参照を `Refs #3052` にする。
