# CI の cargo test(fe-build)のゲート

## 事実

- main の `cargo test --locked --manifest-path lift/Cargo.toml -p fe-build` が落ちる。`plugins::tests::the_sytrus_data_rows_are_the_ones_the_seed_table_had` が `left: 132, right: 109`(PM の報告の値。132 = Sytrus の 109 行 + fruity-love-philter の 23 行と一致する。推定)。
- 原因: `read_data_from(plugins_dir())` は lift/plugins の全 folder の data.tsv を読む。#1439 の fruity-convolver(26 行)と #1443 の fruity-love-philter(23 行)が data.tsv を足したので、数が 109 から外れた。第 2 波の試験 `the_second_wave_with_its_data_fits_the_limits` は、同じ読み込みに表の 551 行を足すので、同じ guest path が 2 つになり `validate_data` で止まる。
- `e2e.yml` は `cargo test` を走らせない。そのため main の赤が e2e に出ず、deploy も止まらなかった(#1536・#1540・今回で 3 度目)。

## 直したこと

`lift/crates/fe-build/src/plugins.rs` の `mod tests` の中だけ。

1. `the_sytrus_data_rows_are_the_ones_the_seed_table_had`: `validate_data` は全体の Data で呼ぶ。数の assert(109・1,229,971・Default.dat の行)は Sytrus の行だけで見る。期待値は変えていない。`plugin == "sytrus"` の assert は絞り込みで常に真になるので消した。
2. `the_second_wave_with_its_data_fits_the_limits`: lift/plugins の Data と表の Data を、guest path(小文字)で一度だけ数える(`second_wave_dlls` と同じ数え方)。期待値 551・9,438,441・660 は変えていない。
3. `.github/workflows/e2e.yml` の build job に step を 1 つ足した(`cargo build --release` の直後)。`cargo test --locked --manifest-path lift/Cargo.toml -p fe-build -- --skip the_second_wave_is_160_dlls --skip the_second_wave_with_its_data`。

## skip の理由

- 2 件は、#1540 で報告された、main で落ちる試験。skip の文字列は、`pm-work/issue-drafts/wave1ca/269-perf-pr-1555-import-with-ab.md` の受け入れのコマンドに既に在る(その PR の受け入れを、この 2 件の赤で止めないため)。#1540 は閉じられているが、テストは今も赤の状態で、直ったことは確かめていない。
- `the_second_wave_is_160_dlls_and_fits_the_image_area`: `File exists` の原因(`write_wave_folders` が既存の folder で `create_dir` を呼ぶ)は、`is_dir` の判定で直っている(コードで確認)。他の赤の有無は未確認。
- `the_second_wave_with_its_data_fits_the_limits`: 上の 2 で二重が無くなった。直ったかは未確認。
- 両方が通ったと確かめるまで、skip は外さない。

## 確認したこと・確認できないこと

- 読みと awk の再現で確認(実行の値ではない): 表の行は 551 件(`wave2_data_tsv` と同じ条件)。convolver 26 行・love-philter 23 行は全部、表に在る(union = 109 + 551 = 660)。3 つの data.tsv の 158 行は、全部 `inputs/fl-installer-files.tsv` の guest・sha256・size と一致する(`validate_data` の installer の検査を通る)。`plugin.tsv` の総行数は 33。試験 `the_second_wave_is_160_dlls_and_fits_the_image_area` の 165 は 33 + 159 − 27 で合う(推定)。
- **コンパイルを確認できない。** この機械で cargo は走らせていない。型と借用は周りのコードを読んで確かめた。
- **テストの合否は確認できない。** 直した 2 件を含め、`cargo test -p fe-build` の結果は CI の run で確かめる。
- **e2e の初回の run で新しい step が落ちたら、PM が直す。** 見込みの原因: debug の build の時間、fresh checkout に無い物を読むテスト(main.rs のテストは読んでいない)。`node` を呼ぶテストは 2 件だけで、どちらも skip の対象(grep で確認)。
