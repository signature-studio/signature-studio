# Vital.vst3 の PE 実測と IMP-01 残件（#2894）

## PE ヘッダー

GitHub Actions のランナー（`/home/runner/work` 配下）で、復元済みインストーラを実行せずに抽出した。

```sh
node tools/external-inputs/extract.mjs lift/out-app/external lift/out-app/external-vst3
objdump -p lift/out-app/external-vst3/vital/Vital.vst3 | grep '^SizeOfImage'
node tools/plugin-layout/image-sizes.mjs | grep 'Vital.vst3$'
```

```text
{"plugin":"Vital","path":"Vital.vst3","bytes":15571240,"sha256":"a622a2c99b4066cd7945a4ab9bbdd698e7632a30702f6f0a7ccbf26a56b576e1"}
SizeOfImage		0117b000
a622a2c99b4066cd7945a4ab9bbdd698e7632a30702f6f0a7ccbf26a56b576e1	15571240	18329600	Vital.vst3
```

本 Issue の作業では、`origin/main`（`e12995be`）上の作業ツリーで上の手順を実行した（ランナー上の実行記録）。抽出した `Vital.vst3` は 15,571,240 B・SHA-256 `a622a2c9…576e1` の PE32+ で、`objdump` と `image-sizes.mjs` はどちらも SizeOfImage `0x0117b000`（18329600）を示した。

`18329600`（`0x0117b000`）の由来: base（`origin/main`）では `inputs/external-plugins.tsv` の Vital 行の SizeOfImage 列が `-` で、`inputs/plugin-image-sizes.tsv` には Vital の行がなかった。本 PR は、上の手順で抽出した `Vital.vst3` の PE ヘッダーからこの値を新規に実測し、両表へ記録した（`external-plugins.tsv` の `-` を `18329600` に置き換え、`plugin-image-sizes.tsv` の末尾に 1 行追加）。生成器（`tools/plugin-layout/image-sizes.mjs`）は、抽出ファイルのサイズと SHA-256 を照合した上で PE ヘッダーを読み、`inputs/external-plugins.tsv` の値と一致しなければ拒否する。`spec/plugin-rows.test.mjs` は両表の Vital の行が SHA-256・大きさ・SizeOfImage で一致することを検査する。受け入れコマンドは合成 PE でこの拒否経路を検査するだけで、実物の `Vital.vst3` を読むのは上の手順だけである。

`inputs/plugin-image-sizes.tsv` は `>` で作り直していない。この runner の `lift/out-app/host` 木には base の 11 行の DLL（FLEX の `engine_x64.dll`・`engineV2_x64.dll`、`Reverb_x64.dll`、`PluginManager.exe`、`ControlCreator.exe`、`LAMEenc_x64.dll`、`ILSvg_x64.dll`、`SG_x64.dll`、`wavpackdll_x64.dll`、`elastique_x64.dll`、`oggio_x64.dll`）が無く、生成器はそれらを left out するため、作り直すと 11 行が消える。Vital の 1 行だけを末尾に追記した。

実物から得た未解決 import 188 件は、本 Issue では解かず、#2914（93 件）と #2915（95 件）へ引き継ぐ（内訳は後の表）。

## 単体 lift と import 監査は別の検証

```sh
lift/target/release/ss-pe rebase lift/out-app/external-vst3/vital/Vital.vst3 0x50000000 .tmp-vital-rebased.vst3
lift/target/release/ss-wasmgen .tmp-vital-rebased.vst3 .tmp-vital.wasm --pdata --reloc-seeds --report .tmp-vital-report
lift/target/release/ss-wasmgen audit-imports --extra-imports lift/harness/seeds/ship6-imports.txt --max-unresolved 0 --out .tmp-vital-audit lift/out-app/external-vst3/vital/Vital.vst3
```

- 元の ImageBase `0x180000000` では `error: code above 4 GiB`。調査用コピーを `0x50000000` にリベースすると 5,281,259 バイトの Wasm を生成できたが、単体モードでは `--extra-imports` は無視される（`lift/crates/ss-wasmgen/src/main.rs`）。これは全 import が解決・配線されたことを示さない。
- VEX トラップは 6,953 回、アドレスの重複を除くと 6,941 箇所。最初の VA は `0x500313b7`、次は `0x50034640`、最後は `0x509407e1`（リベース後）。この集計は最終 Wasm 本体を出力する際の `LowerStats::trapped_vex` と同じ箇所で VA を記録した調査ビルドによる。製品コードに診断計装は残していない。
- 厳格監査は `audit-imports: 1 PE images, 501 distinct imports, 313 resolved, 188 unresolved`、続いて `error: audit-imports: 188 unresolved imports exceed --max-unresolved 0`。同じ生成器に `origin/main` の `ship6-imports.txt` を渡した再実行は `252 resolved, 249 unresolved` で、生成器の内蔵表は変更していないため、本 PR の seed 行が 61 件を解決したことになる（この `252/249` と `61 件` は PR 作成時の記録で、本 runner では再確認していない）。以前の記録にあった変更前の `307 resolved, 194 unresolved` は、この再実行では再現しなかった。この厳格監査は本 Issue の受け入れ対象ではなく、`--max-unresolved 0` の達成は #2915 の完了条件である。`dbghelp` の静的 import は `MiniDumpWriteDump` のみ、`vcruntime140_1` は `__CxxFrameHandler4` のみで、どちらも既存の応答行に一致した（C++ 例外アンワインドの実装を意味しない）。

## 分割すべき前提

1. **ordinal IAT**: `lift/crates/ss-wasmgen/src/gen_tables.rs` の `inspect_pe` は `ImportSymbol::Ordinal(_) => None` としており、`audit-imports` が行を見つけても実行時の IAT は配線されない。#2711 のブランチにはその配線と Vital が共有する 12 個の Winsock ordinal の応答があるが、計測した `origin/main` には未統合。Vital 固有の残り 4 ordinal と名前 import 2 件はその後に照合する（ws2_32 は #2915）。
2. **CRT の共有実装**: 計測対象のブランチにない #2743 の応答行は残件の 36 件に一致し、#2756 はそのうち 9 件と、さらに `__stdio_common_vsprintf_s` に一致した。これは行の比較であって、マージ後の動作確認ではない。他ブランチとのこの照合は本 runner の `origin/main` の実コードからは再確認しておらず、未確認である。重複実装せず、統合後に実 PE で再監査する（CRT は #2915）。
3. **C++ データ import とオブジェクト ABI**: `msvcp140!std::cout` は関数ではない。リベース前の `0x1806c6f63` で Vital は IAT `0x1809424c8` の内容を RCX にロードし、`0x18037f4c0` にオブジェクトとして渡す。`gen_tables.rs` の IAT 行は `(ent.iat_va, fn_name)` の関数配線で、`cout` を `ss_imp_*` の行として登録しても代用できない。ゲストのデータを指す IAT と、そのデータを使う MSVC ストリーム／ロケールの ABI を一緒に検証する必要がある（#2914）。

残件は静的名前 172 件、静的 ordinal 16 件。遅延 import はなかった。全シンボルは上記監査コマンドの `.tmp-vital-audit` に `resolved=no` として出力される。

| DLL（CRT API セットは短縮表記） | 未解決 |
|---|---:|
| advapi32 | 2 |
| CRT convert / environment / heap / locale | 8 / 1 / 8 / 2 |
| CRT runtime / stdio / string / time / utility | 18 / 16 / 8 / 5 / 2 |
| gdi32 / imm32 / kernel32 | 7 / 3 / 14 |
| msvcp140 | 45 |
| ole32 / shell32 / shlwapi / user32 | 2 / 6 / 1 / 9 |
| vcruntime140 | 9 |
| wininet (`InternetCrackUrlW`) / winmm | 1 / 3 |
| ws2_32 | 18 |

残件の引継ぎ先（本 Issue の完了条件は `--max-unresolved 0` ではない）:

| 引継ぎ先 | 内容 | 件数 |
|---|---|---:|
| #2914 | Vital 固有 Win32（advapi32・gdi32・imm32・kernel32・ole32・shell32・shlwapi・user32・wininet・winmm、48 件）と msvcp140（ストリーム・ロケール・`std::cout` データ IAT、45 件） | 93 |
| #2915 | 残存 CRT（`api-ms-win-crt-*`、68 件）、vcruntime140（9 件）、ws2_32（ordinal 16 件を含む、18 件）。#2711・#2756 の着地後に `--max-unresolved 0` を達成する | 95 |

<details>
<summary>未解決シンボル（厳格監査のスナップショット）</summary>

```text
advapi32.dll: RegEnumKeyW RegOpenKeyW
api-ms-win-crt-convert-l1-1-0.dll: _atoi64 _strtod_l atoi mbstowcs strtod strtoll strtoull wcstombs
api-ms-win-crt-environment-l1-1-0.dll: getenv
api-ms-win-crt-heap-l1-1-0.dll: _aligned_free _aligned_malloc _aligned_realloc _callnewh calloc free malloc realloc
api-ms-win-crt-locale-l1-1-0.dll: _create_locale localeconv
api-ms-win-crt-runtime-l1-1-0.dll: _beginthreadex _cexit _configure_narrow_argv _crt_atexit _endthreadex _errno _execute_onexit_table _fpreset _initialize_narrow_environment _initialize_onexit_table _initterm _initterm_e _invoke_watson _register_onexit_function _seh_filter_dll abort exit terminate
api-ms-win-crt-stdio-l1-1-0.dll: __acrt_iob_func __stdio_common_vfprintf __stdio_common_vsprintf __stdio_common_vsprintf_s __stdio_common_vsscanf __stdio_common_vswprintf __stdio_common_vswscanf _fseeki64 _ftelli64 fclose fflush fopen fread fseek ftell fwrite
api-ms-win-crt-string-l1-1-0.dll: iswalnum iswalpha iswdigit iswlower iswspace iswupper towlower towupper
api-ms-win-crt-time-l1-1-0.dll: _ftime64_s _gmtime64_s _localtime64_s _mktime64 wcsftime
api-ms-win-crt-utility-l1-1-0.dll: qsort rand
gdi32.dll: DescribePixelFormat GetGlyphIndicesW GetGlyphOutlineW GetKerningPairsW GetOutlineTextMetricsW RemoveFontMemResourceEx SetMapperFlags
imm32.dll: ImmGetCompositionStringW ImmNotifyIME ImmSetCandidateWindow
kernel32.dll: CancelIo ConnectNamedPipe CreatePipe DeviceIoControl DisconnectNamedPipe GetOverlappedResult GetPriorityClass K32EnumProcessModules K32GetModuleBaseNameA PeekNamedPipe ReplaceFileW SetHandleInformation SetThreadAffinityMask TerminateThread
ole32.dll: CoCreateGuid PropVariantClear
shell32.dll: CommandLineToArgvW ExtractAssociatedIconW SHBrowseForFolderW SHCreateShellItem SHGetSpecialFolderPathW SHParseDisplayName
shlwapi.dll: PathStripToRootW
user32.dll: CreateWindowExA EndDialog EnumDisplaySettingsA GetWindowInfo GetWindowLongW RegisterClassExW SendMessageTimeoutW SetWindowLongW TrackMouseEvent
vcruntime140.dll: __C_specific_handler __RTDynamicCast __current_exception __current_exception_context __intrinsic_setjmp __std_exception_copy __std_exception_destroy __std_type_info_destroy_list longjmp
wininet.dll: InternetCrackUrlW
winmm.dll: midiInMessage midiOutMessage timeKillEvent
ws2_32.dll: freeaddrinfo getaddrinfo #1 #2 #3 #7 #8 #9 #10 #11 #12 #16 #18 #19 #20 #21 #115 #151

msvcp140.dll:
  ??0?$basic_ios@DU?$char_traits@D@std@@@std@@IEAA@XZ
  ??0?$basic_iostream@DU?$char_traits@D@std@@@std@@QEAA@PEAV?$basic_streambuf@DU?$char_traits@D@std@@@1@@Z
  ??0?$basic_istream@DU?$char_traits@D@std@@@std@@QEAA@PEAV?$basic_streambuf@DU?$char_traits@D@std@@@1@_N@Z
  ??0?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAA@PEAV?$basic_streambuf@DU?$char_traits@D@std@@@1@_N@Z
  ??0?$basic_streambuf@DU?$char_traits@D@std@@@std@@IEAA@XZ
  ??1?$basic_ios@DU?$char_traits@D@std@@@std@@UEAA@XZ
  ??1?$basic_iostream@DU?$char_traits@D@std@@@std@@UEAA@XZ
  ??1?$basic_istream@DU?$char_traits@D@std@@@std@@UEAA@XZ
  ??1?$basic_streambuf@DU?$char_traits@D@std@@@std@@UEAA@XZ
  ??6?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV01@H@Z
  ??6?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV01@N@Z
  ??6?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV01@P6AAEAV01@AEAV01@@Z@Z
  ??6?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV01@P6AAEAVios_base@1@AEAV21@@Z@Z
  ??_D?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAXXZ
  ?_Ipfx@?$basic_istream@DU?$char_traits@D@std@@@std@@QEAA_N_N@Z
  ?_Lock@?$basic_streambuf@DU?$char_traits@D@std@@@std@@UEAAXXZ
  ?_Osfx@?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAXXZ
  ?_Syserror_map@std@@YAPEBDH@Z
  ?_Unlock@?$basic_streambuf@DU?$char_traits@D@std@@@std@@UEAAXXZ
  ?classic@locale@std@@SAAEBV12@XZ
  ?cout@std@@3V?$basic_ostream@DU?$char_traits@D@std@@@1@A
  ?flush@?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV12@XZ
  ?good@ios_base@std@@QEBA_NXZ
  ?imbue@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAXAEBVlocale@2@@Z
  ?overflow@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAHH@Z
  ?pbackfail@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAHH@Z
  ?put@?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV12@D@Z
  ?sbumpc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHXZ
  ?seekoff@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA?AV?$fpos@U_Mbstatet@@@2@_JHH@Z
  ?seekpos@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA?AV?$fpos@U_Mbstatet@@@2@V32@H@Z
  ?setbuf@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAPEAV12@PEAD_J@Z
  ?setprecision@std@@YA?AU?$_Smanip@_J@1@_J@Z
  ?setstate@?$basic_ios@DU?$char_traits@D@std@@@std@@QEAAXH_N@Z
  ?setw@std@@YA?AU?$_Smanip@_J@1@_J@Z
  ?sgetc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHXZ
  ?showmanyc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA_JXZ
  ?snextc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHXZ
  ?sputc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHD@Z
  ?sputn@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAA_JPEBD_J@Z
  ?sync@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAHXZ
  ?uflow@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAHXZ
  ?underflow@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAHXZ
  ?widen@?$basic_ios@DU?$char_traits@D@std@@@std@@QEBADD@Z
  ?xsgetn@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA_JPEAD_J@Z
  ?xsputn@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA_JPEBD_J@Z
```

</details>
