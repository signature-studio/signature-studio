# 外部プラグイン 3 件（Valhalla 系）のインストーラ展開と PE 解析（2026-12、L-133）

判定: `small` グループの Valhalla Freq Echo・Valhalla Space Modulator・Valhalla Supermassive の 3 インストーラ（`.zip`）から、64-bit の VST3 と VST2 を計 6 件（PE）取り出して計測し、`inputs/external-plugins.tsv` の末尾へ 6 行を追記しました。AAX は対象外（VST3・VST2 のみ）のため含めていません。共有コア（プラグインが別に読む DLL）は 3 件とも無く、32 ビットの PE も含まれていません。

## 1. 結果の要約

- 照合: 3 件の `.zip` は、大きさと SHA-256 が `ci/artifacts.lock`（28〜30 行）と一致しました。`lift/out-app/external-extra/small/valhalla-*.meta.txt` は 3 件とも `lock-verified: true` です（§3）。
- 展開: 各 `.zip` には、単一の Inno Setup 6.0.0 (u) インストーラ（`.exe`）が入っています。`.exe` と PE は実行していません（展開と静的解析のみ）。
- 登録: 既存の 128 データ行は変えていません。新規 6 行（VST3 3 件・VST2 3 件）を末尾に追記しました（§4）。
- 計測: 6 PE の SizeOfImage・import・AVX 系の種類数・census・SHA-256 を計測しました（§4・§5）。
- 分類: VST3 の Freq Echo と Space Modulator は Effect（高）、VST3 の Supermassive は Effect（中）、VST2 は 3 件とも Effect（中。推定）です（§6）。
- lift の見込み: 6 PE すべて「難」です（census の扱えた割合が約 20% で、閾値 30% を下回る。§7）。
- 追加の検証: `tools/external-inputs/` の実インストーラでの読取（Inno 6.0.0 (u)・`.zip` 内単一 `.exe` 展開・`--file`・`--extra small`）は、いずれも通りました。露出したエッジケースは無く、ツールは変更していません（§8）。

## 2. 方法と再現手順

作業場所は git 追跡外の `.tmp-ext-valhalla/`（`.gitignore` の `.tmp-*`）と `.tmp-ext-valhalla-check/` でした。作業後に削除しました。

展開（インストーラは実行しない）:
- `.zip` の中身の一覧: `7z l -slt FILE.zip`（単一の `.exe` のみ）。
- `.zip` から `.exe` を取り出す: `7z x -y -o DIR FILE.zip`。
- Inno の一覧と取り出し: `tools/external-inputs/inno.mjs` の `innoVersion`（`6.0.0`）と `innoFiles`（全件）を使い、PE は `innoFiles` の内容をそのまま書き出した。作業用の一覧スクリプトは `.tmp-ext-valhalla/` に置き、削除しました。
- 取り出し後の照合: 書き出した PE の SHA-256 と大きさを、`inputs/external-plugins.tsv` の行と照合しました（§4 の 6 行すべて一致）。

計測（PE ごと。PE は `.tmp-ext-valhalla/pe/` に作業用コピーを置いた）:
- SizeOfImage・セクション・import DLL・エクスポート: `lift/target/release/ss-pe pe-info` と `pe-exports`（import の順序と大文字小文字は `pe-info` の出力どおり）。
- AVX 系の種類数（列 8）: `objdump -d -M intel FILE | awk -F'\t' 'NF>=3 {split($3,a," "); print a[1]}' | grep '^v' | sort -u | wc -l`。
- census（列 9 の根拠）: 元の ImageBase は `0x180000000` で、そのままでは `ss-wasmgen` が `code above 4 GiB` で止まります。そこで作業用コピーだけを `ss-pe rebase FILE 0x10000000 OUT` で再配置し、`ss-wasmgen OUT /dev/null --pdata --census` を実行しました。`entries`・`functions_ok` を使います（再配置は作業用コピーだけで、TSV の大きさ・SHA-256 は元のインストーラ内の PE の値です）。
- 実行していないこと: インストーラ、PE、プラグインのいずれも実行していません。

### 2.1 `.zip` の中身

| `.zip` | 大きさ（B） | SHA-256 | 中の単一 `.exe` | `.exe` の大きさ（B） | Inno 版（`inno.mjs`） |
|---|---|---|---|---|---|
| ValhallaFreqEchoWin_V1_2_0.zip | 2,958,965 | c84a455e7efd88c7919bcd9e72ba2542d0099e8b905a4f4a34b0d9fb2537215b | ValhallaFreqEchoWin_V1_2_0.exe | 3,469,504 | 6.0.0 |
| ValhallaSpaceModulatorWin_1_1_6v3.zip | 2,994,548 | d4f48ef188f9f9c8128b0ecda38b7cf6df3cc01028f50d65507ca78d1d5b6ae7 | ValhallaSpaceModulatorWin_1_1_6v3.exe | 3,504,880 | 6.0.0 |
| ValhallaSupermassiveWin_V6_0_1.zip | 3,159,342 | 60e39b3628c7f6e0fe5f0e5e5a34e96badcfa5a314b2e0621f5712c31d32c1a6 | ValhallaSupermassiveWin_V6_0_1.exe | 3,673,048 | 6.0.0 |

- 3 件とも、`.zip` の中の項目は単一の `.exe` だけです（ネストした `.zip` は無し）。圧縮方式は Deflate です。
- `ci/artifacts.lock` の行（28〜30 行）と、大きさ・SHA-256 は一致しました（`sha256sum` で確認）。
- `lock-verified`: `lift/out-app/external-extra/small/valhalla-freq-echo.meta.txt`・`valhalla-space-modulator.meta.txt`・`valhalla-supermassive.meta.txt` の 3 件とも `lock-verified: true` です。

### 2.2 インストーラ内の全項目

| インストーラ | 全項目 | PE（PE32+・x86-64） | PE 以外 | 内訳 |
|---|---|---|---|---|
| Freq Echo | 3 | 3（VST2 DLL・AAX・VST3） | 0 | - |
| Space Modulator | 87 | 3（VST2 DLL・AAX・VST3） | 84 | `.vpreset`（プリセット） |
| Supermassive | 227 | 3（VST2 DLL・AAX・VST3） | 224 | `.vpreset`（プリセット） |

- 32 ビットの PE は 0 件です（全 PE が machine `0x8664`・PE32+）。
- 共有コア: 0 件です。3 インストーラの PE の import DLL は、すべて Windows の標準 DLL（KERNEL32・USER32・GDI32・COMDLG32・SHELL32・ole32・OLEAUT32・WININET・WS2_32・SHLWAPI・WINMM・IMM32）です。独自の DLL を読み込まないので、別の共有コアは要りません。
- 非 PE の内容は、すべてプリセット（`.vpreset`）です。実行可能な素材やライブラリはありません。

## 3. インストーラの照合（`ci/artifacts.lock`・`*.meta.txt`）

| 名前 | 取り出し元 | 大きさ（B） | `ci/artifacts.lock` と一致 | `lock-verified` | 展開手段 |
|---|---|---|---|---|---|
| Valhalla Freq Echo | ValhallaFreqEchoWin_V1_2_0.zip | 2,958,965 | 一致 | true | 7z（`.exe`）→ `inno.mjs` |
| Valhalla Space Modulator | ValhallaSpaceModulatorWin_1_1_6v3.zip | 2,994,548 | 一致 | true | 7z（`.exe`）→ `inno.mjs` |
| Valhalla Supermassive | ValhallaSupermassiveWin_V6_0_1.zip | 3,159,342 | 一致 | true | 7z（`.exe`）→ `inno.mjs` |

## 4. 登録した PE と計測値（`inputs/external-plugins.tsv` の新規 6 行）

列 2 には `.zip` のファイル名を書きました（`tools/external-inputs/extract.mjs` の `vst3Rows` と `inventoryRows` が、この名前で行を引くためです）。列 4 は Inno の宛先を `innoName` で書き直した名前（`{code:GetVST3Dir}\X.vst3` は `code$GetVST3Dir/X.vst3`）です。

| PE | 形式 | 大きさ（B） | SizeOfImage（B） | AVX 系の種類数（列 8） | census（扱えた / 全） | 割合 | lift の見込み（列 9） |
|---|---|---|---|---|---|---|---|
| Valhalla Freq Echo | VST3 | 3,678,208 | 3,702,784 | 80 | 1,858 / 9,216 | 20.2% | 難 |
| Valhalla Freq Echo | VST2 | 3,506,688 | 3,530,752 | 80 | 1,719 / 8,695 | 19.8% | 難 |
| Valhalla Space Modulator | VST3 | 3,734,528 | 3,760,128 | 79 | 1,861 / 9,227 | 20.2% | 難 |
| Valhalla Space Modulator | VST2 | 3,563,008 | 3,588,096 | 81 | 1,722 / 8,706 | 19.8% | 難 |
| Valhalla Supermassive | VST3 | 4,206,080 | 4,235,264 | 82 | 2,053 / 10,079 | 20.4% | 難 |
| Valhalla Supermassive | VST2 | 4,007,424 | 4,038,656 | 80 | 1,885 / 9,506 | 19.8% | 難 |

- 列 7（import DLL）は TSV に書いています。VST3 は 11 件（Supermassive は 12 件。OLEAUT32 を含む）、VST2 は 11 件（Supermassive は 12 件）の DLL を、`pe-info` の順序どおりに並べました。すべて Windows の標準 DLL です。
- 列 10（sha256）: 6 件とも 64 桁の小文字 16 進です。
- VST2 のエクスポートは `VSTPluginMain` の 1 件、VST3 のエクスポートは `GetPluginFactory`・`InitDll`・`ExitDll` の 3 件です。
- AAX（対象外）: Freq Echo 3,180,080 B（`{commoncf64}\Avid\...`）、Space Modulator 3,235,888 B（同）、Supermassive 3,653,480 B（`{autocf64}\Avid\...`）。AAX は Issue の対象外（VST3・VST2 のみ）のため、計測も TSV への登録もしていません。
- 「census の扱えた件数」は `ss-wasmgen --census` の `functions_ok` / `entries`（作業用の再配置コピーで計測）です。

## 5. 補足（census と ImageBase）

- 6 PE とも ImageBase は `0x180000000`（4 GiB より上）です。元のままでは `ss-wasmgen` が `error: code above 4 GiB` で止まります。作業用コピーで `ss-pe rebase FILE 0x10000000` を行うと census が完走しました。この手順は既存所見（`external-inventory-2026-12.md` §2）と同じです。
- Supermassive の 2 PE（VST3・VST2）は、`.gehcont`・`.fptable` のセクションを持ちます（制御フロー保護の名残）。ただし census は完走し、扱えた割合（20%）は他の 2 件と同じでした。

## 6. 分類（Effect か Generator か）

| PE | 根拠 | 分類 | 確度 |
|---|---|---|---|
| Freq Echo VST3 | VST3 の文字列表に `Fx\|Delay` があり、その文字列を参照する `lea` が 2 箇所（VA 0x1801060cf・0x1801062af）。どちらも、エクスポートの `GetPluginFactory`（0x180105e10）と `ExitDll`（0x180106530）の間にある。`Instrument\|` の文字列を参照する箇所は無い | Effect | 高 |
| Space Modulator VST3 | `Fx\|Modulation` を参照する `lea` が 2 箇所（VA 0x180107b3f・0x180107d1f）。どちらも `GetPluginFactory`（0x180107890）と `ExitDll`（0x180107fa0）の間にある。`Instrument\|` を参照する箇所は無い | Effect | 高 |
| Supermassive VST3 | 登録域付近で、サブカテゴリの文字列を参照する `lea` を特定できなかった（時間内）。プリセットの構成（ECHOES・Reverbs・LATE 系）から Effect と推定 | Effect | 中 |
| 3 件の VST2（AEffect） | AEffect の flags（`effFlagsIsSynth` 0x100 の有無）は未解析。同じ製品の VST3 の分類、プリセット構成（すべて効果系）から Effect と推定 | Effect | 中（推定） |

- 文字列の件数は分類の決め手になりません。VST3 の文字列表には、3 件とも `Fx\|…`・`Instrument\|…` の全カテゴリが入っています（SDK の表そのもの）。そのため、参照（`lea`）の有無で判断しました。
- 限界: Supermassive VST3 と 3 件の VST2 は、逆アセンブルの読みを十分に終えていません。個別の統合タスクで PE 側の確認をしてください（§9）。

## 7. lift の見込み（規則）

既存所見（`external-inventory-2026-12.md` §7）の規則をそのまま使いました。PM が閾値を確定していない点も同じです。

1. 易: SizeOfImage が 0.1 MB 未満で、かつ AVX 系が 0 件。
2. 中・難: census の扱えた割合が 30% 以上なら中、30% 未満なら難。

適用結果: 6 PE とも規則 1 を満たさず（SizeOfImage は 3.5 MB 以上、AVX 系は 79〜82 件）、規則 2 で割合が 19.8〜20.4% のため「難」です。

## 8. `tools/external-inputs/` の実測確認

実インストーラ（3 件の `.zip`）で、次のことを確かめました（いずれもインストーラは実行していません）。

- `node tools/external-inputs/extract.mjs --file <zip> OUT --tsv FILE`: 3 件とも終了コード 0。VST3 の大きさと SHA-256 が、TSV の行と一致しました。
- `node tools/external-inputs/extract.mjs --extra small .tmp-ext-valhalla-check`: 終了コード 0（約 37 秒）。`small` グループの 9 件（Fresh Air・MAIM・Valhalla Room・新規 3 件・Sylenth1 ローダー・Sylenth1・SublabXL）の VST3 がすべて取り出され、ロックと TSV の照合を通りました。
- 内側の Inno 6.0.0 (u) の `.exe` に対する `innoPlugins`（`inventoryRows` の VST3 行と VST2 行の計 6 件）: 6 件とも大きさと SHA-256 が一致しました。`--extra` 経路は VST3 行だけを照合するため、VST2 行はこの確認で別に照合しました。
- 既存の単体テスト: `spec/external-inputs.test.mjs`・`spec/external-extract.test.mjs`・`spec/external-extract-zip-exe.test.mjs` は、いずれも通りました。
- エッジケース: 露出しませんでした。`tools/external-inputs/*` と `spec/external-*.test.mjs` は変更していません。
- 気づいた点（露出していないため修正していない）: `tools/external-inputs/sevenzip.mjs` の `sevenZipList` は、`7z l -slt` の先頭にあるアーカイブ自身の `Path = ` 行も `paths` に含めます。今回の 3 件では、行の末尾の名前とアーカイブ名が一致しないため誤って当たることはありません。将来、アーカイブ名と同じ名前の VST3 行が現れた場合に備えて、後続の整理で除く余地があります。

## 9. TSV の読み方と未解決事項

TSV の読み方:
- 列 2 は `.zip` のファイル名です（この 3 件はインストーラの中身が `.zip` の単一 `.exe` で、`tools/external-inputs/extract.mjs` の `installerBinaries` がその `.exe` を Inno として読みます）。
- 列 4 は Inno の宛先を `innoName` で書き直した名前です（展開先の実際の配置先とは違います）。
- 列 8・9 は計測値です。列 9 は §7 の規則による見込みです。

未解決事項（PM の判断が要るもの）:
1. Supermassive VST3 の登録域を特定し、Effect の確度を上げること（§6）。
2. 3 件の VST2 の AEffect flags の確認（§6）。
3. 閾値（0.1 MB・30%）の確定（既存所見 §9 の 4 と同じ）。
4. 既存の下流（`tools/e2e/lib/inventory.mjs`・`spec/external-extract.test.mjs`）が、TSV の旧見出し（`plugin`・`path`・`bytes`）を前提にしている件（既存所見 §9 の 6 と同じ。本作業では直しません）。

## 10. 達成事項と残る制約

- 達成: 3 件の `.zip` の照合（§3）、新規 6 PE の追記（§4）、既存 128 行の保持、6 PE の計測（列 6〜10）、`tools/external-inputs/` の実インストーラでの確認（§8）。
- 残る制約: Supermassive VST3 の Effect の確度は「中」、VST2 の分類は推定です。AAX は対象外です。

## 11. 後続の個別統合タスク（3 件）に向けた推奨順序

3 件とも Effect と見込まれ（Generator は無し）、統合の順序は PE の大きさと census の母集団（扱える関数数）で決めました。

1. Valhalla Freq Echo（VST3・VST2）: 最小（SizeOfImage 3.70 MB・census 9,216 件）。Effect の確度が最も高く（`Fx|Delay` の参照を確認済み）、最初の統合で lift の手順を確かめるのに向きます。
2. Valhalla Space Modulator（VST3・VST2）: 次に小さく（3.76 MB・9,227 件）、`Fx|Modulation` の参照を確認済みです。
3. Valhalla Supermassive（VST3・VST2）: 最大（4.24 MB・10,079 件）で、`.gehcont`・`.fptable` のセクションと 12 件の import を持ちます。前の 2 件で手順を確かめてから着手してください。

recommend: (1) Valhalla Freq Echo を最初に統合し、VST3 と VST2 を同じ個別タスクで扱ってください（Effect の確度は高。§6）。(2) Valhalla Space Modulator を 2 番目にしてください（§4・§6）。(3) Valhalla Supermassive を最後にし、Effect の確度（§6 の中）と VST2 の flags（§6）を先に確かめてください。(4) §7 の閾値を PM が確定してください（既存所見 §9 の 4 と同じ）。(5) §9 の 4 の下流の不整合は、統合タスクとは別の後続 Issue で直してください。
