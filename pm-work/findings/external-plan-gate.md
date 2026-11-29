# external-plan-gate: fe-build external の段を、build の経路が在る 3 本に限る

## 事実

- main の e2e の `fe-build の試験` が落ちた(run 46259917928、head 05fed8b0、job `build`)。`tests::plans_match_recorded_texts` が、external の計画の 8 step(記録は 5 step)で落ちた。
- 原因: #1572 が `ci/artifacts.lock` に 3 行(Fresh Air・GClip・Kilohearts の zip。後者は 3.8 GB)を足した。`external_keys` が `installers/` の行を全部取るので、`fe-build external` は 3 本の plugin に加えて zip も `aws s3 cp` する。
- `external_present`(`external_names` 経由)も、lock の全行を見ていた。

## 変えたこと(`lift/crates/fe-build/src/main.rs`)

- `EXTERNAL_INSTALLERS`(31 行目): external が取る key を、build の経路が在る 3 本(Serum 2・OTT・Vital)に限る一覧。新しい plugin は、build を `plugin_steps` に足すときに、この一覧にも足す。
- `external_keys`(847 行目): lock の行を、この一覧で絞る(lock の順)。`external_names`・`external_steps`・`external_present` は変えていない。
- 試験 `external_ignores_the_lock_rows_without_a_build_path`(1198 行目)を足した。実物の lock で、external の計画が cp 3 本、名前が 3 件であること。Kilohearts の zip だけが dir に在っても `external_in` が `Ok(false)` を返すこと。
- `tests/plan/external.txt` は変えていない(5 step のまま)。

## 確認できない物

- コンパイルと `cargo test` の合否。この機械では cargo を走らせていない(規則)。型と借用は読みで確かめた。
- 新しい試験が今の実装で先に落ちること。読みでは、lock の 6 行を数えるので names が 6 件、計画が 8 step になる。実行では確かめていない。

## まだ直っていない所(この変更だけでは e2e は通らない)

- `tools/external-inputs/check.mjs` の `externalEntries` も、lock の `installers/` の行を全部数える(冒頭の注釈は「FL 以外の 3 件」と書いてある)。e2e の `fe-build external`(`.github/workflows/e2e.yml` の 49 行目)は、dir に 3 本しか置かないので、check が 3 件を `missing` と判定し、exit 1 になる見込み。`fe-build bundle` の `external_present` も同じ。
- `.github/workflows/agent.yml` の 244 行の awk(作業ジョブの取得)も、lock の 6 行を取る(3.8 GB が残る)。
- `spec/workflow.test.sh` の 525・526 行(外部の 3 件の期待)と、`spec/external-inputs.test.mjs` の 85 行(lock を省いたときの 3 件の期待)は、今の lock で FAIL する。
- 今回触らなかった理由: 指示された対象は main.rs・記録・所見だけ。上の 3 つは、`EXTERNAL_INSTALLERS` と同じ 3 件に揃える必要がある。

## 検査

- `bash guard/scan.sh lift/crates/fe-build/src/main.rs`: 0 件。
- `bash spec/workflow.test.sh`: 613 件 ok、FAIL 3 件(525・526 行と、`spec/external-inputs.test.mjs` の実行)。どれも今の lock の 3 行が原因。この変更は lock・agent.yml・check.mjs を触っていないので、この変更による FAIL ではない。
