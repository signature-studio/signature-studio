# external-plan-gate: 外部の 3 件の一覧を 1 か所に置き、3 つの読み込み側が揃って読む

## 事実

- main の e2e の `fe-build の試験` が落ちた(run 46259917928、head 05fed8b0、job `build`)。`tests::plans_match_recorded_texts` が、external の計画の 8 step(記録は 5 step)で落ちた。
- 原因: #1572 が `ci/artifacts.lock` に 3 行(Fresh Air・GClip・Kilohearts の zip。後者は 3.8 GB)を足した。読む側の 3 つ(`fe-build external`、`tools/external-inputs/check.mjs`、agent.yml の取得の awk)が、`installers/` の行を全部取る作りだったので、zip まで取っていた。

## 直したこと

- 一覧: `ci/external-installers.txt`(key を 1 行ずつ。Serum 2・OTT・Vital の 3 件)。これが唯一の列挙。
- `lift/crates/fe-build/src/main.rs`: `EXTERNAL_INSTALLERS` は `include_str!("../../../../ci/external-installers.txt")`。`external_keys` は、lock の行を一覧の key で絞る。試験 `external_ignores_the_lock_rows_without_a_build_path` を足した(実物の lock で、計画が cp 3 本・名前 3 件、zip だけの dir で `external_in` が `Ok(false)`)。記録 `tests/plan/external.txt` は 5 step のまま。
- `tools/external-inputs/check.mjs`: `externalEntries(lockText, listText)` は、一覧の key の行だけを返す。一覧の key が lock に無ければ、stderr に出して終了コード 1(黙って減らさない)。`extract.mjs` も同じ。
- `.github/workflows/agent.yml`: 取得ステップは `while read -r key; do ... done < ci/external-installers.txt`(awk を外した)。3 つのキーの hashFiles に `ci/external-installers.txt` を足した(一覧を変えたら、古いキャッシュを使わない)。
- `spec/external-inputs.test.mjs`: fake lock に一覧に無い zip の行を足し、3 件だけを検査することを確かめる。一覧の key が lock に無いときは終了コード 1。実物の一覧が、テストの 3 件と同じ key であることも確かめる。
- `spec/workflow.test.sh`: 外部の 3 件の期待を、一覧から読む形に直した(件数 3、末尾の改行、名前)。(l) の「既存ステップは変更前と一致する」の比べ方から、外部ステップの `key`(一覧に揃えた)と取得の `run` だけを外した。中身は、上の「一覧を読む」のテストが見る。

## 確認できない物

- コンパイル(`cargo test` / `cargo build`)と、Rust のテストの合否。この機械では cargo を走らせていない(規則)。`include_str!` の相対パスは、`plugins.rs` の既存の `../../../../inputs/...` と同じ深さで、読みで確かめた。
- e2e の実行結果(外部ステップ・bundle ステップが通るか)。読みでは通る見込み。

## 検査(この機械で実行した分)

- `node spec/external-inputs.test.mjs`: 12 ok、0 FAIL。
- `bash spec/workflow.test.sh`: 619 ok、FAIL 0(終了コード 0)。
- `bash guard/scan.sh`(変えた 7 ファイル): 0 件。`bash guard/deploy-lint.sh`: 0 件。

## 追記: `2b72359d`(#1573)が記録を 8 段階に戻し、run 46288489274 で再び落ちた

- main の `fe-build の試験` が、run 46288489274 と 46282526189 で落ちた。落ちたのは `tests::plans_match_recorded_texts` の 1 件だけ(run 46288489274 のログ: 34 passed・1 failed)。panic は `main.rs:1171`(external のアサート。このテストの中で最後)。engine・bundle・bundle-no-external・extract の記録は、同じ run で通っていた。
- 原因: `2b72359d`(#1573 の作業者)が `tests/plan/external.txt` を 8 段階に書き換えた。そのツリーには `49e4d6c4`・`0167ab6f` の直しが無く、実際の計画は 8 段階(lock の zip 3 件を取る)だった。直しの後の計画は 5 段階(`ci/external-installers.txt` の 3 件だけ)。
- 直し: `external.txt` を `2b72359d^` の内容に戻した(5 段階。`cmp` で一致)。5 段階は `external_steps()` の出力(mkdir・cp 3 本・check)と一致する。試験 `external_ignores_the_lock_rows_without_a_build_path` も、cp が 3 本で zip の名前を含まないことを求めている。
- 同じ型の誤りの確認(読みのみ): 記録 `engine.txt`・`bundle.txt`・`bundle-no-external.txt`・`extract.txt`・`upload.txt` に zip の行は無い。`bundle.txt` の pack の版 `b440e13a623a` は、`main.rs` の `SHA` の先頭 12 字と一致する。8 段階を想定する記録は他に無い(リポジトリを `8 step` と zip の名前で検索)。`2b72359d` の他の変更(`plugins.rs`・`loadimage.rs`・`monitor.rs`)は計画の記録ではなく、このテストの外。
- 残った古い記述: `pm-work/findings/image-area-b1.md` の 84〜85 行は「記録を実際の出力(8 段階)に直した」と書いている。今の記録は 5 段階なので、この記述は誤り。この作業の範囲の外なので直していない。
- 確認できない物: `cargo test`(規則で、この機械では走らせない)。テストの合否は、直した後の e2e の run で確かめる。
