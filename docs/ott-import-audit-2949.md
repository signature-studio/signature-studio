# OTT.vst3 の PE 実測と IMP-01 監査（#2949）

## PE ヘッダー

GitHub Actions のランナー（`/home/runner/work` 配下）で、インストーラを実行せずに抽出した。

```sh
lift/target/release/ss-build extract
node tools/plugin-layout/image-sizes.mjs | grep 'OTT.vst3$'
```

```text
{"plugin":"OTT","path":"OTT.vst3","bytes":3244032,"sha256":"8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a"}
8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a	3244032	3284992	OTT.vst3
```

抽出した `OTT.vst3` は 3,244,032 B・SHA-256 `8965c7114506…f6fd5a`。`image-sizes.mjs` は PE ヘッダーの SizeOfImage を `3284992`（`0x00322000`）と計測し、`inputs/external-plugins.tsv` の値と一致した（生成器はこれが一致しなければ拒否する）。`inputs/plugin-image-sizes.tsv` の末尾に 1 行を追記し、`inputs/plugin-bases.tsv` には `effects.ott.ott.dll` の基底 `0x29560000`（大きさ `3342336`）を追加した。

## 依存 DLL の IMP-01 監査

```sh
lift/target/release/ss-wasmgen audit-imports --extra-imports lift/harness/seeds/ship6-imports.txt --max-unresolved 0 --out .tmp-ott-audit/ott-audit.tsv lift/out-app/external-vst3/ott/OTT.vst3
```

```text
audit-imports: 1 PE images, 380 distinct imports, 273 resolved, 107 unresolved
error: audit-imports: 107 unresolved imports exceed --max-unresolved 0
```

`IMP-01` は 0 件ではない。未応答は 107 件で、`--max-unresolved 0` の条件を満たさない。この 107 件は本 Issue では実装せず、下の表のとおり #2991 と #2242 へ引き継ぐ。

| DLL | 総数 | 未応答 |
|---|---:|---:|
| gdi32.dll | 29 | 2 |
| gdiplus.dll | 96 | 96 |
| imm32.dll | 5 | 0 |
| kernel32.dll | 135 | 5 |
| ole32.dll | 9 | 1 |
| shell32.dll | 5 | 1 |
| user32.dll | 99 | 2 |
| winmm.dll | 2 | 0 |
| 合計 | 380 | 107 |

`ole32!CoCreateGuid` は解決済み（`ole32.dll CoCreateGuid static-name yes jmp_imp:CoCreateGuid`）。実装は #2914 / PR #2919 で入った `lift/runtime/ss_wall_vital.c:361-388`（`ss_imp_CoCreateGuid`）と、`lift/crates/ss-wasmgen/src/imports_table.rs:3676-3681` の表の 6 行だけで、本 PR では追加していない。

非 GDI+ の未応答は 11 件:

- gdi32.dll: `AddFontResourceExW`、`RemoveFontResourceExW`
- kernel32.dll: `FindResourceA`、`FreeLibraryAndExitThread`、`InitializeConditionVariable`、`InitializeSRWLock`、`SleepConditionVariableCS`
- ole32.dll: `GetHGlobalFromStream`
- shell32.dll: 序数 `#74`
- user32.dll: `GetWindowTextLengthW`、`SetMenuInfo`

`gdiplus.dll` の 96 件は、`GdiplusStartup` と `GdipCreate*`・`GdipDraw*`・`GdipFill*` などの描画 API で、すべて未応答である。

## 残件の引継ぎ先

| 引継ぎ先 | 対象 | 件数 |
|---|---|---:|
| #2991 | 非 GDI+ の未応答 import（gdi32 2・kernel32 5・ole32 1・shell32 1・user32 2） | 11 |
| #2242 | `gdiplus.dll` の描画 API（上記 96 件） | 96 |
| #2242 | OTT の GUI と音声の実動作。`tools/e2e/scenarios/plugins/external-ott.mjs` の `expectFail: '#2242'` は本 PR で解除も変更もしない | E2E |

## 判断

- 完了の根拠: 本 Issue の成果物は、OTT の PE 実測登録（`inputs/external-plugins.tsv`・`inputs/plugin-image-sizes.tsv`・`inputs/plugin-bases.tsv`・`lift/plugins/ott/plugin.tsv`）、外部 VST3 Plugin Database の生成（`lift/crates/ss-build/src/plugins.rs`）、本書の一次監査表と引継ぎ先である。IMP-01 の 0 件は本 Issue の完了条件に含まれず、Non-Goals のとおり 107 件の実装は本 Issue の対象外である。`docs/vital-import-audit-2894.md`（#2894 → #2915）と同じ形で引き継ぐ。
- 重複実装しない: `ole32!CoCreateGuid` は `ss_wall_vital.c` と `imports_table.rs` に既にあるため、`ss_ole.c` や別の箇所に追加しない。
- `lift/harness/seeds/ship6-imports.txt` を変更しない: 行を足して解決したと見せると、未応答の import が偽の解決になる。このファイルは行の位置で擬似 VA が決まるため（ファイル先頭の注記）、行の追加は既存の VA も動かす。
- `lift/crates/ss-build/tests/plan/engine.txt` を変更しない: その `plugins` 段は `lift/plugins/*/plugin.tsv` を読むため、OTT の行を追加するだけで段の定義を変えずに載る。
- 利用者から見える扱い: OTT は lift 対象になり、Plugin Database（`Installed\Effects\VST3\OTT.{nfo,fst}`）に登録される。未応答の 107 件が残る間もこの登録は維持する（成果物 1 の登録の要件）。未応答 import を実際に呼ぶ経路の実行時挙動は、本 PR の受け入れ（`engine`・`bundle`・静的監査）では示されない。その検証は #2242 の E2E で行い、`expectFail: '#2242'` がその間の既知の未達を記録する。
