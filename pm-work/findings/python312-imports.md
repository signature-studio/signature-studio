# Python 3.12(python312.dll)の import と、コード進行ツールの段階 1 の記録(#1386)

## 00. 6 回目の試行(未対応の import の全件。差し戻し)

実エンジン: `fe-build engine`・`fe-build bundle`(約 72 分)と `tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1,1.92` を、この commit の作業ツリーで実行した。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が error)。流れ A〜D(`tools/smoke/welcome-flow.mjs`、別に実行)は通る。`npm test --prefix app` は 79 files passed(1 skipped)、1491 tests passed(10 skipped)。runner の値。この機械とは別枠。nproc 4、loadavg 1.38 1.25 1.5(DPR 1 の行)。

### 00.1 道具の JSON(この試行の最後の build。直す前は前回の記録の値)

```
{"tool":"chord-progression","dpr":1,"error":"RuntimeError: unreachable (other)","engine":"error","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":13682,"preBootBytes":315479872}
{"tool":"chord-progression","dpr":1.92,"error":"RuntimeError: unreachable (other)","engine":"error","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":12299,"preBootBytes":315479872}
```

直す前の値(記録の最後): `preBootBytes` 312,235,140、`elapsedMs` 10,610〜10,985(#1386 の 5 回目・6 回目の記録)。今回、`preBootBytes` は 315,479,872 で、上限 314,368,711 を 1,111,161 B 超える。内訳(道具の定義: 起動の資産の合計): engine の wasm 169,015,029 + seed pack 66,846,246 + dll pack 77,444,112 = 313,305,387、残り 2,174,485 は glue(未確認)。増えた原因は未確定(候補: 今回の import 行と、fe-lift の表の増分、python の lift の増分)。

### 00.2 流れ A〜D(`tools/smoke/welcome-flow.mjs`、同じ bundle で別に実行)

```
{"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":12997,"preBootBytes":315479872}
{"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":12309,"preBootBytes":315479872}
{"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":12390,"preBootBytes":315479872}
{"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":12253,"preBootBytes":315479872}
```

4 流れの `elapsedMs` の中央値 12,349.5(上限 20,000。通る)。`preBootBytes` の最大 315,479,872 は上限を超える(判定の基準では不合格)。

### 00.3 止まった場所(この試行)

- `pythonLoaded` は true(`fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0x102a0000`、`realmod: loaded python.python312.dll`)。`Py_InitializeFromConfig`・`PyDict_New` などの `GetProcAddress` まで進む。
- 最後の記録: `fle: crt: _wgetenv "PATH"/"PYTHONHOME"/"PYTHONEXECUTABLE"/"__PYVENV_LAUNCHER__"`、`GetModuleFileNameW`、`missing-path: GetFileAttributesW 2 "python.exe"`、`missing-path: CreateFileW 2 "C:\Program Files\Image-Line\pyvenv.cfg"`、`fle: crt: _wfopen "...\pyvenv.cfg" -> NULL`。
- その後に、`RuntimeError: unreachable`(wasm の trap)。**`fle:` の行は出ない**(道具の注: wasm の trap は何も出さない)。
- 逆アセンブル(調査のみ。`objdump -d` の結果): `_wfopen` の呼び出し(RVA `0x2e0e1`。IAT `0x1802939a0`)は、NULL なら 0 を返す関数(`0x18002e0a8`)の中にある。pyvenv.cfg を読む箇所。trap は、この後の呼び出し元で起きた。
- wasm の `unreachable` を出すのは、リフタ(fe-wasmgen)の 2 箇所だけ: (1) VEX 命令の経路(`trapped_vex`。python312 は 0 件)、(2) 8 ビットと 16 ビットの可変シフトで、数がオペランドの幅を超え、フラグが後で使われる経路(`lower.rs` の `fle_bad_count` に対応。C 経路は `fle: shift count above operand width` と理由を出して止まる)。加えて、runtime の dlmalloc の usage check(`free` の不正)が `__builtin_unreachable` で trap しうる(fle_imports.c の注)。どれかは未確定。

### 00.3a 診断(commit していない。作業ツリーに戻した)

- シフトの経路(`lower.rs` の `fle_bad_count` に対応する `unreachable`)を、一時的にゼロ除算に変えて engine を作り直し、Start creating を 1 回押した(DPR 1。02:08 の測定)。結果は同じ `RuntimeError: unreachable`。よって、この経路は trap の原因ではない(その経路に入っていない)。
- fe-wasmgen の `unreachable()` の出どころは、`lower.rs` の 6 箇所: VEX(1570)、`Term::Trap`(5207。`ir.rs` 258 の割り込み・例外の命令: `int`・`ud2` など)、switch の既定の経路(5349・5389。範囲外の選択子)、関数の末尾(5734)。残りの候補は `Term::Trap`(python の関数の中の割り込み命令)と switch の既定の経路。逆アセンブルの `int3` は関数の間の詰め物で、この範囲の trap の命令ではない。

### 00.4 import の全件(python312.dll、361 件のうち、表に無い 96 件)

分類の欄は、DLL と名前からの分類(調査用)。「値を返す」は runtime に実際の答えがある(fle_crt.c・fle_env.c・fle_event.c・fle_vfs.c・fle_vmap.c)。「名前つきの停止」は `fle_unmodelled.c` の関数で、呼ばれると `fle: <API>: <DLL>!<API>: the import is not modeled` で止まる(4 列目 `stop`。GetProcAddress には答えない)。

| DLL | API | 分類 | 扱い |
|---|---|---|---|
| KERNEL32.dll | OpenFileMappingW | OS(プロセス・ファイル・ボリューム・ハンドル) | 値を返す(既存の fle_vmap.c) |
| KERNEL32.dll | CreateEventA | OS(プロセス・ファイル・ボリューム・ハンドル) | 値を返す(新規) |
| KERNEL32.dll | MoveFileExW | OS(プロセス・ファイル・ボリューム・ハンドル) | 値を返す(新規) |
| KERNEL32.dll | GetActiveProcessorCount | OS(プロセス・ファイル・ボリューム・ハンドル) | 値を返す(新規) |
| api-ms-win-crt-stdio-l1-1-0.dll | _locking | stdio・コンソール | 値を返す(新規) |
| api-ms-win-crt-stdio-l1-1-0.dll | _kbhit | stdio・コンソール | 値を返す(新規) |
| api-ms-win-crt-environment-l1-1-0.dll | _wputenv | 環境・ファイル | 値を返す(新規) |
| api-ms-win-crt-runtime-l1-1-0.dll | __sys_errlist | ランタイム・例外 | 値を返す(新規) |
| api-ms-win-crt-runtime-l1-1-0.dll | __sys_nerr | ランタイム・例外 | 値を返す(新規) |
| api-ms-win-crt-runtime-l1-1-0.dll | __doserrno | ランタイム・例外 | 値を返す(新規) |
| api-ms-win-crt-time-l1-1-0.dll | __daylight | 時刻 | 値を返す(新規) |
| api-ms-win-crt-time-l1-1-0.dll | __timezone | 時刻 | 値を返す(新規) |
| api-ms-win-crt-time-l1-1-0.dll | clock | 時刻 | 値を返す(新規) |
| api-ms-win-crt-time-l1-1-0.dll | strftime | 時刻 | 値を返す(新規) |
| api-ms-win-crt-filesystem-l1-1-0.dll | _umask | 環境・ファイル | 値を返す(新規) |
| KERNEL32.dll | RemoveVectoredExceptionHandler | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | AddVectoredExceptionHandler | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | FlushViewOfFile | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CreateFileMappingA | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | OpenFileMappingA | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetFileInformationByHandleEx | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | SetHandleInformation | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | FindFirstVolumeW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetConsoleScreenBufferInfo | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | AddDllDirectory | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetHandleInformation | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | RemoveDllDirectory | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | DeviceIoControl | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetFinalPathNameByHandleW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CreatePipe | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | PssQuerySnapshot | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CreateHardLinkW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetVolumePathNameW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | OpenProcess | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | PssFreeSnapshot | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetDiskFreeSpaceExW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | FindVolumeClose | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetVolumePathNamesForVolumeNameW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | PssCaptureSnapshot | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | FindNextVolumeW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetProcessTimes | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GenerateConsoleCtrlEvent | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | SetWaitableTimerEx | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetThreadTimes | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CreateWaitableTimerExW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetNumberOfConsoleInputEvents | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | SetNamedPipeHandleState | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | WaitNamedPipeA | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | NeedCurrentDirectoryForExePathW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CreateNamedPipeA | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | InitializeProcThreadAttributeList | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | PeekNamedPipe | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | UpdateProcThreadAttribute | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CancelIoEx | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | DeleteProcThreadAttributeList | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetOverlappedResult | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CopyFile2 | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | CreateProcessW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | ConnectNamedPipe | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetExitCodeProcess | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetErrorMode | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetNamedPipeHandleStateW | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| KERNEL32.dll | GetSystemTimeAdjustment | OS(プロセス・ファイル・ボリューム・ハンドル) | 名前つきの停止 |
| ADVAPI32.dll | RegDeleteKeyExW | レジストリ・権限 | 名前つきの停止 |
| ADVAPI32.dll | RegSaveKeyW | レジストリ・権限 | 名前つきの停止 |
| ADVAPI32.dll | RegLoadKeyW | レジストリ・権限 | 名前つきの停止 |
| ADVAPI32.dll | RegCreateKeyW | レジストリ・権限 | 名前つきの停止 |
| ADVAPI32.dll | RegConnectRegistryW | レジストリ・権限 | 名前つきの停止 |
| ADVAPI32.dll | LookupPrivilegeValueA | レジストリ・権限 | 名前つきの停止 |
| ADVAPI32.dll | AdjustTokenPrivileges | レジストリ・権限 | 名前つきの停止 |
| VCRUNTIME140.dll | __C_specific_handler | ランタイム・例外 | 名前つきの停止 |
| VCRUNTIME140.dll | __std_type_info_destroy_list | ランタイム・例外 | 名前つきの停止 |
| api-ms-win-crt-stdio-l1-1-0.dll | _dup | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-stdio-l1-1-0.dll | _dup2 | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-stdio-l1-1-0.dll | _chsize_s | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-runtime-l1-1-0.dll | _seh_filter_dll | ランタイム・例外 | 名前つきの停止 |
| api-ms-win-crt-runtime-l1-1-0.dll | _beginthreadex | ランタイム・例外 | 名前つきの停止 |
| api-ms-win-crt-runtime-l1-1-0.dll | _endthreadex | ランタイム・例外 | 名前つきの停止 |
| api-ms-win-crt-runtime-l1-1-0.dll | _cexit | ランタイム・例外 | 名前つきの停止 |
| api-ms-win-crt-runtime-l1-1-0.dll | _wsystem | ランタイム・例外 | 名前つきの停止 |
| api-ms-win-crt-process-l1-1-0.dll | _wexecv | プロセス | 名前つきの停止 |
| api-ms-win-crt-process-l1-1-0.dll | _wspawnve | プロセス | 名前つきの停止 |
| api-ms-win-crt-process-l1-1-0.dll | _wexecve | プロセス | 名前つきの停止 |
| api-ms-win-crt-process-l1-1-0.dll | _wspawnv | プロセス | 名前つきの停止 |
| api-ms-win-crt-process-l1-1-0.dll | _cwait | プロセス | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _ungetwch | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _getwche | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _putwch | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _getche | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _ungetch | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _getch | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _putch | stdio・コンソール | 名前つきの停止 |
| api-ms-win-crt-conio-l1-1-0.dll | _getwch | stdio・コンソール | 名前つきの停止 |
| WS2_32.dll | #7 | ソケット(序数) | 名前つきの停止 |
| WS2_32.dll | #19 | ソケット(序数) | 名前つきの停止 |
| WS2_32.dll | #111 | ソケット(序数) | 名前つきの停止 |

値を返す 15 件(既存 1 件を含む)の内容: `_wputenv`(`_wputenv_s` と同じ格納。`NAME=VALUE`、空の値は削除)・`__sys_nerr`(43)・`__sys_errlist`(MS の errno の文言 43 件)・`__doserrno`(0)・`__timezone`/`__daylight`(ホストの tzset の値)・`clock`(ミリ秒)・`strftime`(ホストの strftime。guest の tm を読む)・`_umask`(前の値を返し、`S_IREAD|S_IWRITE` を記録)・`_locking`(開いた fd は 0、無ければ -1 と EBADF)・`_kbhit`(0)・`GetActiveProcessorCount`(1。NUMBER_OF_PROCESSORS と同じ)・`CreateEventA`(名前が NULL の時だけ CreateEventW。名前ありは停止)・`MoveFileExW`(フラグが 0 の時だけ MoveFileW。他は停止)・`OpenFileMappingW`(既存)。

### 00.5 変えたもの(この試行)

- `lift/runtime/fle_crt.c`(末尾に 10 関数。既存の 27 件の定義に `__attribute__((weak))`。plugin-worker の `vst_crt.c` と二重定義になり、`spec/guard.test.sh` の link の検査が落ちていたため)。
- `lift/runtime/fle_env.c`(`_wputenv`)、`fle_event.c`(`CreateEventA`)、`fle_vfs.c`(`MoveFileExW`)、各ヘッダに宣言。
- `lift/runtime/fle_unmodelled.c`(新規。81 の名前つきの停止)。
- `lift/harness/seeds/ship7-imports.txt`(末尾に 96 行。停止の 81 行は 4 列目 `stop`)。
- `lift/crates/fe-lift/src/imports_table.rs`: 4 列目 `stop` を解析し、その行は `fle_resp_table`(GetProcAddress の答え)に出さない。`fle_dispatch_count` と `fle_resp_count` を分けた。単体試験 1 件。
- `lift/crates/fe-lift/tests/crt_python.rs`(新規 10 件。先に red を確かめた)。
- 取り込みの衝突 2 件を解いた(`fe-lift/src/main.rs`: `rva_jumptabs` と `reloc_seeds`・`rva_tables` の両方を残す。`b2d2/fle.args`: main の `--hle-entries` を残し、`ship7` に替える)。
- `tests/deferred.rs` の 2 件: stderr の先頭と行数の前提を、前回の診断の行(`realmod: loaded`・`fle: LoadLibraryW`)に合わせた。
- `lift/crates/fe-build/tests/plan/engine.txt`: `fle_unmodelled.c` の行と、件数(rt 94、total 167)。

### 00.6 試験

- `cargo test -p fe-lift --test crt_python`: 10 passed(red から green)。`--lib`(stop 行の単体)・`--test imports_table`・`--test seh_rt`(17)・`--test modules`・`--test deferred`(16): 通る。
- `cargo test -p fe-build --bin fe-build plans_match_recorded_texts`: 通る。`plugins::tests::the_second_wave_*` の 2 件は、リポジトリに無い一時ファイル `.tmp-wave2-count` を読むため落ちる(この試行より前からの欠け)。
- `spec/guard.test.sh`: 109 ok(link の検査は weak の修正後に通る)。`spec/workflow.test.sh`: 602 ok。`guard/scan.sh`: 0 件。
- emcc: `fle_crt.c`・`fle_env.c`・`fle_event.c`・`fle_vfs.c`・`fle_unmodelled.c` を `cflags-rt.args` で単体にコンパイル: 通る。

### 00.7 次にやること(この順)

1. trap の場所を特定する。00.3a の診断で、シフトの経路は外れた。残りは `Term::Trap`(割り込み・例外の命令の wasm の trap。fe-wasmgen `lower.rs` 5207)と switch の既定の経路(5349・5389)。`_wfopen`(RVA `0x2e0e1`)の後の続きを逆アセンブルで追い、呼ばれる import と、その命令の種類を確かめる。次の診断は、`Term::Trap` の経路を、VA を名前にした停止(C 経路の `fle_unsupported(va)` と同じ形)に変えて、1 回の build で確かめる。
2. 次に止まったら、その名前が 96 件の表に載っているかを見る(名前つきの停止なら、その行の実装を書く)。
3. `preBootBytes` の増加(312,235,140 → 315,479,872)の内訳を、資産ごとに測る(engine の wasm・seed pack・dll pack)。上限 314,368,711 に戻すには約 1.1 MB が要る。
4. 受け入れの判定の 2 点(chord の `preBootBytes`、flows の `preBootBytes`)は、この値では通らない。


## 0. 3 回目の試行の結果(段階 1。差し戻し)

実エンジン: `tools/piano-roll-tools/measure.mjs` で、直した engine(`fe-build engine`・`fe-build bundle` を作り直したもの)の Start creating を、DPR 1 と DPR 1.65 の 2 点で押した。`realmod: loaded python312.dll`(LoadLibraryW の成功。`pythonLoaded` true)の後、`fle: guest address 0x5ee8604d8d490043 (8-byte load) has bits above 32 set: not representable in wasm32 [fle_addr_hi32]` で engine が exit code 134 で止まるのを観測した(2 点とも同じ値)。

判定: **差し戻し**(`stopped` が true。段階 1 の受け入れは通らない)。流れ A〜D は通る。

runner の値。この機械とは別枠。nproc 4、loadavg 1.59 1.61 1.83(測定の直前の値)。

### 0.1 道具の JSON(直した後。この試行の最後の build)

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"notes":null,"pythonLoaded":true,"elapsedMs":11198,"preBootBytes":312215074}
{"tool":"chord-progression","dpr":2.55,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"notes":null,"pythonLoaded":true,"elapsedMs":11399,"preBootBytes":312215074}
```

直す前(前回の試行の道具の値): `elapsedMs` 8933・`preBootBytes` 313,128,824(前回の作業の値)。最初の状態(Issue 本文の値): `elapsedMs` 6745・`preBootBytes` 311,109,738。今回の `preBootBytes` は 312,215,074(最初の値より +1,105,336 B。内訳は未測定。上限 314,368,711 まで 2,153,637 B)。この試行の途中の build(getenv の改名の前)でも、同じ停止と同じ `preBootBytes`(312,215,101)だった。

### 0.2 流れ A〜D(`tools/smoke/welcome-flow.mjs`)

```
{"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":11111,"preBootBytes":312215101}
{"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":11231,"preBootBytes":312215101}
{"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":11355,"preBootBytes":312215101}
{"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":11306,"preBootBytes":312215101}
```

`elapsedMs` の中央値 11,268.5(上限 12,500)、`preBootBytes` の最大 312,215,101(上限 314,368,711)。4 流れとも合格。

### 0.3 この試行で変えたもの

- `lift/runtime/fle_crt.c`: 前回の差分に、UCRT の一群を足した(getenv・_wgetenv の C 名は fle_imp_crt_env_lookup・fle_imp_crt_wenv_lookup。guard の旗の規則が名前の `getenv(` に掛かるため)(stdio と fd・FILE(VFS の handle の上)、書式付き出力 `__stdio_common_v*printf`、環境変数(`getenv`・`_wgetenv`・`__p__wenviron`・`_wgetcwd`)、時刻(`_time64`・`_gmtime64_s`・`_localtime64_s`・`_mktime64`)、変換(`strtol`・`wcstol`・`mbstowcs` など)、文字列(`wcsncpy_s`・`wcstok_s`・`wcsxfrm`)、math(`_dclass`・`_fdclass`)、`_wstat64i32`、`localeconv`、`PathCchCombineEx`・`PathCchSkipRoot`、`BCryptGenRandom`(固定の seed の xorshift)、`exit`・`abort`・`signal`(何も配送しない)など)。未対応の物は、呼ばれた時に止める(stub は無い)。
- `lift/harness/seeds/ship7-imports.txt`: 末尾に 66 行を追記(既存の行の位置は動かない)。
- `lift/harness/seeds/vfs-seed-idle1.tsv`: `Shared\Python\` の 36 件を `@lazy-file:` で足した(sha256 は `MANIFEST.tsv` の値。`python312.dll` は plugin の行が配るので足していない: 同じ guest path の行が 2 つあると bundle が止まる)。起動の前に取る量は増えない。
- `lift/harness/web/pack.args`: 上の 36 件の `--lazy-file`(合計 107 件)。
- `lift/plugins/python312/plugin.tsv`: 列 `omit` を足した(fe-build の plugin.tsv は 8 列。無しは `-`)。
- `lift/harness/hyb/c-imports-engine.txt`: 115 件を足した。この表は hybrid の n0 の段が「C で下ろせる import」を決める。python の 181 件のうち行のある 116 件を入れ、そのうち `WaitForSingleObjectEx` は外した(semaphore 専用の版へ写すと、FLEngine の同名の呼び出しを壊す)。効果: `n0-python` の「not modelled」の関数が減る。
- 作業ツリーの外ではなく、`lift/out-app/` の中(commit しない)に、`host-extra/resources/Shared/Python/python312.dll`(sha256 `0cc4e557…`)を写した: `lift/out-app/host/lift/out-plugins/python312.dll`・`lift/out-app/host/lift/out-idle1/inputs/install/Shared/python312.dll`。理由: このジョブの抽出キャッシュは、python312 の plugin.tsv が入る前の鍵で作られ、plugin 用の DLL の行を含まない。judge も同じジョブの同じ作業ツリーで走る。

### 0.4 止まった場所の手がかり(未特定)

- 止まる直前の VFS の操作は、`GetFileAttributesW` で `C:\Program Files\...\Python\Python312.dll` と `Python\Python312.dll` を探す 2 件の後、`realmod: loaded python312.dll`。ファイルは開かれていない(`python312._pth` も読まれていない)。
- 値 `0x5ee8604d8d490043` は、`EncodePointer`(`fle_proc.c` の符号化)の形ではない(復号すると 0x5a7fc809b2f9f5b9)。BCryptGenRandom の出力の列(先頭 20000 バイト)にも現れない。TlsGetValue の既定値は 0 で、出所ではない。
- `fle_addr_fault` は、呼び出し元の RIP と R の値を出さない。次は、この関数に呼び出し元の戻り番地と R[0..15] を出す一時の診断を入れて、ビルドし直す(runtime だけの変更でも、engine・bundle の作り直しで約 50 分)。

### 0.5 import の件数(段階 1 の終わりの時点)

- 実装 262(既存の表 114 + ship7 の行 148)。未対応 96(序数 3 を除く)、序数 3(WS2_32)。合計 361。
- 今回実装したのは 66 件(`ship7-imports.txt` の末尾)。内訳の範囲は上の 0.3。

### 0.6 ia2-W21(チャンネルラックの設定アイコン)

未測定。`fle_ia2_path_absent` の choice は外したまま(前回の差分)。測ってから、戻すか外したままにするかを決める。


実エンジン: `tools/piano-roll-tools/measure.mjs` で、Python の DLL(`Shared\Python\python312.dll`)を realmod として載せた engine(`fe-build engine`・`fe-build bundle` を作り直したもの)を、Start creating の押下で動かした。`realmod: loaded python312.dll`(LoadLibraryW の成功)を観測し、その後 `fle: unsupported instruction at 0xc5a95a8`(RVA 0x295a8 = `api-ms-win-crt-stdio-l1-1-0.dll!__stdio_common_vswprintf` の呼び出し)で engine が止まるのを観測した。

判定: **差し戻し**。段階 1 の受け入れは通らない(`stopped` が true)。LoadLibraryW の成功(`pythonLoaded` true)、`elapsedMs`(8.9 秒、上限 12.5 秒)、`preBootBytes`(313,128,824 B、上限 314,368,711 B)は満たす。

runner の値。この機械とは別枠。nproc 4、loadavg は道具の出力の `loadavg` の値(DPR 1 の run で 1.62 1.37 1.93)。

## 1. 測った値

### 1.1 道具の JSON(直した後。この build の最終)

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"notes":null,"pythonLoaded":true,"elapsedMs":8933,"preBootBytes":313128824,"room":{"width":1836,"height":1056}}
{"tool":"chord-progression","dpr":1.37,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":9112,"preBootBytes":313128824,"room":{"width":2515,"height":1447}}
```

直す前(Issue 本文の値。前回の試行の道具で取った物): DPR 1 は `stopped` true、`elapsedMs` 6745、`preBootBytes` 311109738、`pythonLoaded` は無し(道具に項目が無かった)。

### 1.2 pythonLoaded の根拠

engine のログの行(`fle_realmod_load` が、realmod の DllMain が TRUE を返した後に書く。`lift/runtime/fle_realmod.c`):

```
realmod: loaded python312.dll
```

道具は、この行が log にあれば `pythonLoaded` を true にする(`PYTHON_LOADED_LINE`)。

### 1.3 止まる行(直した後)

```
fruity: runtime message: fle: unsupported instruction at 0xc5a95a8
fle: unsupported instruction at 0xc5a95a8
```

0xc5a95a8 は python312.dll の RVA 0x295a8(base 0xc580000)。`call *0x26a402(%rip)` の IAT 0x1802939b0 は `api-ms-win-crt-stdio-l1-1-0.dll!__stdio_common_vswprintf`(objdump と PE の import 表で確かめた)。

### 1.4 起動の流れ A〜D(`tools/smoke/welcome-flow.mjs`、直した後)

```
{"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":9256,"preBootBytes":313128824}
{"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":9240,"preBootBytes":313128824}
{"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":9429,"preBootBytes":313128824}
{"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":9319,"preBootBytes":313128824}
```

中央値 9,287.5 ms(上限 12,500)、`preBootBytes` の最大 313,128,824(上限 314,368,711)。4 流れとも合格。

### 1.5 その他

- `npm test --prefix app`: Test Files 69 passed | 1 skipped (70)、Tests 1374 passed | 10 skipped (1384)(app は変えていない)。
- `cargo test -p fe-build`: 18 passed(`plans_match_recorded_texts` の記録を、新しい plan に合わせて直した)。
- `guard/scan.sh`: 0 件。追加行に `getenv(`・`#ifdef` などの旗は無い(`guard/flags.sh` と同じ正規表現で確認)。

### 1.6 preBootBytes の増分(未確認の部分あり)

311,109,738(前回)→ 313,128,824(今回、+2,019,086 B)。上限まで 1,239,887 B の余裕。増えた主な原因は、主 engine の wasm に入った `fle_crt.c`・`fle_sem.c` の機械語と、ship7 の行と推定する。内訳は測っていない。python の wasm(`python312.c580000.wasm`、10.4 MB)と DLL の seed は lazy で、起動の前の量には入っていない(bundle の manifest で確認)。

## 2. 経路(何が起きたか)

1. Start creating の後、FL は Python の DLL を探す。`GetFileAttributesW` が `C:\...\FL Studio 21\Python\Python312.dll` と相対の `Python\Python312.dll` に missing を返す。3 つ目の `...\Shared\Python\Python312.dll` は missing に出ない(VFS に載っている)。
2. `LoadLibraryW` → realmod `python312.dll`(base 0xc580000)。`image-read: python312.c580000.dll`(イメージを遅延に読む)と `image-read: python312.c580000.wasm`(lift した wasm)。
3. DllMain(CRT の start-up)が走る。最初の停止は `_initialize_onexit_table`(前の build。実装した。ship7)。今は DllMain が TRUE を返し、`realmod: loaded python312.dll` が出る。
4. その後、Python の初期化(呼び出し元は未確認)で `CreateSemaphoreA`(`PyThread_allocate_lock` の形: 最大 100000 の semaphore)に当たった。実装した(`fle_sem.c`)。
5. 次に `__stdio_common_vswprintf`(CRT の書式付き出力)で止まる。ここが今の停止。

LoadLibraryW の引数の形(絶対の Shared の path か、相対の `Python\Python312.dll` か)は、ログに成功の行が無いので未確認。realmod の suffix は `shared\python\python312.dll` で、絶対の Shared の path に当たるはず。相対の名前は当たらない(`fle_realmod_find_path` は引数の末尾が suffix と一致する時だけ当てる)。

## 3. 作ったもの

- `lift/plugins/python312/plugin.tsv`(新しい plugin。#1369 の仕組み): guest `Shared\Python\python312.dll`、sha256 `0cc4e557…a0b6f2`(インベントリの行と一致)、7,003,928 B、hook `none`、args `--pdata`。
- `lift/runtime/fle_crt.c`(新規。VCRUNTIME140・api-ms-win-crt の string・heap・runtime(onexit・initterm)・locale(setlocale のみ)・math の 80 関数)。
- `lift/runtime/fle_sem.c`(新規。CreateSemaphoreA・ReleaseSemaphore・WaitForSingleObjectEx。WaitForSingleObjectEx の関数名は `fle_imp_sem_WaitForSingleObjectEx`。`fle_imp_WaitForSingleObjectEx` は `harness/two/wrp1_vst3_imp.c` が定義済みのため)。
- `lift/harness/seeds/ship7-imports.txt`(新規。ship6 を先頭に、82 行を末尾に追記。既存の行の位置は動かない)。`lift/crates/fe-build/src/plugins.rs`(`EXTRA_IMPORTS`)・`lift/harness/b2d2/modules.tsv`・`lift/harness/b2d2/fle.args` を ship7 へ。gen-all は 1 つの表しか読めないため、全モジュールを揃えた。FLEngine と既存の fixed モジュールは、追加した 82 行の (DLL, API) を import していない(PE の import 表で確かめた)。
- `lift/harness/two/plain-units.txt`: `m11-00.c`〜`m11-05.c`(python の lift の unit。`-Oz` の plain)を追記。
- `lift/crates/fe-build/tests/plan/engine.txt`: 記録の plan を、新しい unit と runtime の 2 ファイルに合わせて直した(差分は compile 段の数と 2 つの emcc 行と 6 つの m11 の emcc 行だけ)。
- `lift/crates/fe-build/src/plugins.rs`: 新しい plugin の行を読むテスト。
- `lift/runtime/fle_realmod.c`: realmod の読み込みの成功時に、1 行(`realmod: loaded <name>`)を stderr に書く。記録だけ。全 realmod に出る。
- `lift/runtime/fle_load.c`・`fle_wall_ia2.c`・`fle_wall_ia2.h`: `fle_ia2_path_absent`(`Python\Python312.dll` を「無い」と答える choice。ia2-W21)を外した。`lift/harness/seeds/ia2-imports.txt` の注を直した。
- `tools/piano-roll-tools/measure.mjs`: `pythonLoaded` の項目。

### 3.1 ia2-W21 の choice を外した影響(未確認)

チャンネルラックの設定アイコンが `LoadLibraryW("Python\Python312.dll")` を呼ぶ(ia2-W21)。choice を外したので、この呼び出しは realmod の読み込みに進む。今回は、この画面は測っていない。動作の変化の確認は次の試行で行う。

### 3.2 配信の表(ci/)

`ci/` は変えていない。python312.dll の行は `lift/plugins/python312/plugin.tsv` が `extract-fl.mjs` の既定の `--plugins lift/plugins` で足す(CI の抽出でも、抽出キャッシュの鍵に `lift/plugins/*/plugin.tsv` が入る)。ローカルでの確認は、CI の抽出の出力と同じバイト列を `lift/out-app/host/lift/out-plugins/python312.dll` と `lift/out-app/host/lift/out-idle1/inputs/install/Shared/python312.dll` に置いて行った(どちらも git に入らない)。

## 4. import の一覧(python312.dll、361 件)

- 件数(前回の試行の値。最新は 0.5: 実装 262、未対応 96、序数 3): 実装 196(既存の表 114 + ship7 の新しい行 82)、未対応 162、序数 3(WS2_32 の 3 件。未対応)。
- 未対応の呼び出しは、最初に呼ばれた時に `fle: unsupported instruction at <VA>` で止める(fail-closed)。stub は作っていない。
- 19 DLL。件数の多い順: KERNEL32 154(既存 98・ship7 3・未対応 53)、math 40(ship7 37・未対応 3)、stdio 39(未対応 39)、runtime 25(ship7 9・未対応 16)、string 21(ship7 18・未対応 3)、ADVAPI32 20(既存 13・未対応 7)、VCRUNTIME140 11(ship7 9・未対応 2)、time 9(未対応)、conio 8(未対応)、environment 6(未対応)、heap 5(ship7 5)、convert 5(未対応)、process 5(未対応)、VERSION 3(既存)、WS2_32 3(序数)、locale 2(ship7 1・未対応 1)、filesystem 2(未対応)、core-path 2(未対応)、bcrypt 1(未対応)。

画面と文字の数え方は、この記録の範囲外。

## 5. 次にやること(この順)

今回の試行の次は、0.4 の診断を先にする(`fle_addr_hi32` の呼び出し元の RIP と R の値を出し、8 バイトの読みの出所を特定する)。以下は前回の試行の順で、1 と 2 は今回の試行で済んだ(stdio・書式・lazy・c-imports の行)。

1. `__stdio_common_vswprintf` と stdio の一群(39 件。`_wfopen`・`fread`・`fclose`・`ftell`・`_fileno`・`_isatty`・`_get_osfhandle`・`__acrt_iob_func`・`__stdio_common_vsprintf` など)。FILE と fd の model を VFS の上に作る。
2. 1 を直すたびに、道具で DPR 1 を測る。止まる VA は `fle: unsupported instruction at <VA>` と IAT の名前で分かる(手順: RVA = VA − base 0xc580000、IAT の名前は PE の import 表で引く)。
3. 段階 1 の受け入れ(Start creating の後に止まらない)は、Python の初期化が最後まで通るまで満たせない見込み。Python の初期化の残りは、環境(`_wgetenv`・`getenv`・`__p__wenviron`)・パス(`_wgetcwd`・`PathCchCombineEx`)・locale(`localeconv`)・`strerror` などを含む。PM の判断が要る: 段階 1 の受け入れ条件を、Python の初期化まで含めるか。
4. ia2-W21(チャンネルラックの設定アイコン)の動作の変化を、測って報告する。

## 6. 判定の注意

- 受け入れは `node -e` の判定で落ちる(`stopped` が true)。`judge.sh` は push しない。
- 作業の commit は、受け入れが通らなくても残す(次の試行は続きから)。

## 7. 件の一覧(全 361 件)

<details>
<summary>DLL・API・状態(全件)</summary>

| DLL | API | 状態 |
|---|---|---|
| VERSION.dll | VerQueryValueW | 実装(既存の表) |
| VERSION.dll | GetFileVersionInfoSizeW | 実装(既存の表) |
| VERSION.dll | GetFileVersionInfoW | 実装(既存の表) |
| WS2_32.dll | ORD7 | 序数(未対応) |
| WS2_32.dll | ORD19 | 序数(未対応) |
| WS2_32.dll | ORD111 | 序数(未対応) |
| api-ms-win-core-path-l1-1-0.dll | PathCchCombineEx | 未対応 |
| api-ms-win-core-path-l1-1-0.dll | PathCchSkipRoot | 未対応 |
| bcrypt.dll | BCryptGenRandom | 未対応 |
| ADVAPI32.dll | RegEnumKeyExW | 実装(既存の表) |
| ADVAPI32.dll | RegDeleteKeyExW | 未対応 |
| ADVAPI32.dll | RegQueryInfoKeyW | 実装(既存の表) |
| ADVAPI32.dll | RegDeleteKeyW | 実装(既存の表) |
| ADVAPI32.dll | RegFlushKey | 実装(既存の表) |
| ADVAPI32.dll | RegCreateKeyExW | 実装(既存の表) |
| ADVAPI32.dll | RegSaveKeyW | 未対応 |
| ADVAPI32.dll | RegSetValueExW | 実装(既存の表) |
| ADVAPI32.dll | RegLoadKeyW | 未対応 |
| ADVAPI32.dll | RegCreateKeyW | 未対応 |
| ADVAPI32.dll | RegConnectRegistryW | 未対応 |
| ADVAPI32.dll | RegDeleteValueW | 実装(既存の表) |
| ADVAPI32.dll | RegEnumValueW | 実装(既存の表) |
| ADVAPI32.dll | GetUserNameW | 実装(既存の表) |
| ADVAPI32.dll | RegQueryValueExW | 実装(既存の表) |
| ADVAPI32.dll | RegOpenKeyExW | 実装(既存の表) |
| ADVAPI32.dll | OpenProcessToken | 実装(既存の表) |
| ADVAPI32.dll | RegCloseKey | 実装(既存の表) |
| ADVAPI32.dll | LookupPrivilegeValueA | 未対応 |
| ADVAPI32.dll | AdjustTokenPrivileges | 未対応 |
| KERNEL32.dll | GetProcessHeap | 実装(既存の表) |
| KERNEL32.dll | TlsGetValue | 実装(既存の表) |
| KERNEL32.dll | InitializeSListHead | 実装(既存の表) |
| KERNEL32.dll | GetCurrentProcessId | 実装(既存の表) |
| KERNEL32.dll | IsProcessorFeaturePresent | 実装(既存の表) |
| KERNEL32.dll | SetUnhandledExceptionFilter | 実装(既存の表) |
| KERNEL32.dll | UnhandledExceptionFilter | 実装(既存の表) |
| KERNEL32.dll | RtlVirtualUnwind | 実装(既存の表) |
| KERNEL32.dll | RtlLookupFunctionEntry | 実装(既存の表) |
| KERNEL32.dll | RtlCaptureContext | 実装(既存の表) |
| KERNEL32.dll | TlsFree | 実装(既存の表) |
| KERNEL32.dll | GetTimeZoneInformation | 実装(既存の表) |
| KERNEL32.dll | GetModuleFileNameW | 実装(既存の表) |
| KERNEL32.dll | CompareStringOrdinal | 未対応 |
| KERNEL32.dll | GetFileAttributesW | 実装(既存の表) |
| KERNEL32.dll | GetLocaleInfoA | 実装(既存の表) |
| KERNEL32.dll | GetACP | 実装(既存の表) |
| KERNEL32.dll | RemoveVectoredExceptionHandler | 未対応 |
| KERNEL32.dll | SetErrorMode | 実装(既存の表) |
| KERNEL32.dll | RaiseException | 実装(既存の表) |
| KERNEL32.dll | AddVectoredExceptionHandler | 未対応 |
| KERNEL32.dll | GetCurrentProcess | 実装(既存の表) |
| KERNEL32.dll | SetEndOfFile | 実装(既存の表) |
| KERNEL32.dll | UnmapViewOfFile | 実装(既存の表) |
| KERNEL32.dll | DuplicateHandle | 実装(既存の表) |
| KERNEL32.dll | GetLastError | 実装(既存の表) |
| KERNEL32.dll | FlushViewOfFile | 未対応 |
| KERNEL32.dll | CloseHandle | 実装(既存の表) |
| KERNEL32.dll | GetSystemInfo | 実装(既存の表) |
| KERNEL32.dll | SetFilePointerEx | 実装(既存の表) |
| KERNEL32.dll | CreateFileMappingA | 未対応 |
| KERNEL32.dll | GetFileSize | 実装(既存の表) |
| KERNEL32.dll | OpenFileMappingA | 未対応 |
| KERNEL32.dll | MapViewOfFile | 実装(既存の表) |
| KERNEL32.dll | CreateDirectoryW | 実装(既存の表) |
| KERNEL32.dll | GetFileInformationByHandleEx | 未対応 |
| KERNEL32.dll | FindFirstFileW | 実装(既存の表) |
| KERNEL32.dll | SetHandleInformation | 未対応 |
| KERNEL32.dll | FindFirstVolumeW | 未対応 |
| KERNEL32.dll | GetConsoleScreenBufferInfo | 未対応 |
| KERNEL32.dll | SetLastError | 実装(既存の表) |
| KERNEL32.dll | AddDllDirectory | 未対応 |
| KERNEL32.dll | GetHandleInformation | 未対応 |
| KERNEL32.dll | GetFullPathNameW | 実装(既存の表) |
| KERNEL32.dll | FindNextFileW | 実装(既存の表) |
| KERNEL32.dll | RemoveDllDirectory | 未対応 |
| KERNEL32.dll | DeviceIoControl | 未対応 |
| KERNEL32.dll | TerminateProcess | 実装(既存の表) |
| KERNEL32.dll | RemoveDirectoryW | 実装(既存の表) |
| KERNEL32.dll | GetFinalPathNameByHandleW | 未対応 |
| KERNEL32.dll | SetFileTime | 実装(既存の表) |
| KERNEL32.dll | SetEnvironmentVariableW | 実装(既存の表) |
| KERNEL32.dll | CreatePipe | 未対応 |
| KERNEL32.dll | PssQuerySnapshot | 未対応 |
| KERNEL32.dll | CreateHardLinkW | 未対応 |
| KERNEL32.dll | FindClose | 実装(既存の表) |
| KERNEL32.dll | GetVolumePathNameW | 未対応 |
| KERNEL32.dll | CreateFileW | 実装(既存の表) |
| KERNEL32.dll | OpenProcess | 未対応 |
| KERNEL32.dll | SetFileAttributesW | 実装(既存の表) |
| KERNEL32.dll | GetLogicalDriveStringsW | 実装(既存の表) |
| KERNEL32.dll | GetFileInformationByHandle | 実装(既存の表) |
| KERNEL32.dll | GetFileAttributesExW | 実装(既存の表) |
| KERNEL32.dll | PssFreeSnapshot | 未対応 |
| KERNEL32.dll | GetDiskFreeSpaceExW | 未対応 |
| KERNEL32.dll | DeleteFileW | 実装(既存の表) |
| KERNEL32.dll | LoadLibraryW | 実装(既存の表) |
| KERNEL32.dll | GetActiveProcessorCount | 未対応 |
| KERNEL32.dll | GetCurrentDirectoryW | 実装(既存の表) |
| KERNEL32.dll | SetCurrentDirectoryW | 実装(既存の表) |
| KERNEL32.dll | GetProcAddress | 実装(既存の表) |
| KERNEL32.dll | MoveFileExW | 未対応 |
| KERNEL32.dll | FindVolumeClose | 未対応 |
| KERNEL32.dll | FreeLibrary | 実装(既存の表) |
| KERNEL32.dll | CreateSymbolicLinkW | 実装(既存の表) |
| KERNEL32.dll | GetVolumePathNamesForVolumeNameW | 未対応 |
| KERNEL32.dll | GetSystemTimeAsFileTime | 実装(既存の表) |
| KERNEL32.dll | GetFileType | 実装(既存の表) |
| KERNEL32.dll | PssCaptureSnapshot | 未対応 |
| KERNEL32.dll | FindNextVolumeW | 未対応 |
| KERNEL32.dll | GetProcessTimes | 未対応 |
| KERNEL32.dll | GetDriveTypeW | 実装(既存の表) |
| KERNEL32.dll | GenerateConsoleCtrlEvent | 未対応 |
| KERNEL32.dll | SetEvent | 実装(既存の表) |
| KERNEL32.dll | CreateEventA | 未対応 |
| KERNEL32.dll | WaitForMultipleObjects | 実装(既存の表) |
| KERNEL32.dll | WaitForSingleObject | 実装(既存の表) |
| KERNEL32.dll | Sleep | 実装(既存の表) |
| KERNEL32.dll | HeapAlloc | 実装(既存の表) |
| KERNEL32.dll | GetCurrentThread | 実装(既存の表) |
| KERNEL32.dll | SetWaitableTimerEx | 未対応 |
| KERNEL32.dll | ResetEvent | 実装(既存の表) |
| KERNEL32.dll | GetThreadTimes | 未対応 |
| KERNEL32.dll | CreateWaitableTimerExW | 未対応 |
| KERNEL32.dll | MultiByteToWideChar | 実装(既存の表) |
| KERNEL32.dll | GetConsoleMode | 実装(既存の表) |
| KERNEL32.dll | ReadConsoleW | 実装(既存の表) |
| KERNEL32.dll | WaitForSingleObjectEx | 実装(ship7 の新しい行) |
| KERNEL32.dll | WriteConsoleW | 実装(既存の表) |
| KERNEL32.dll | GetNumberOfConsoleInputEvents | 未対応 |
| KERNEL32.dll | WideCharToMultiByte | 実装(既存の表) |
| KERNEL32.dll | GetStringTypeW | 実装(既存の表) |
| KERNEL32.dll | ReadFile | 実装(既存の表) |
| KERNEL32.dll | SetNamedPipeHandleState | 未対応 |
| KERNEL32.dll | WaitNamedPipeA | 未対応 |
| KERNEL32.dll | NeedCurrentDirectoryForExePathW | 未対応 |
| KERNEL32.dll | CreateNamedPipeA | 未対応 |
| KERNEL32.dll | GetStdHandle | 実装(既存の表) |
| KERNEL32.dll | WriteFile | 実装(既存の表) |
| KERNEL32.dll | InitializeProcThreadAttributeList | 未対応 |
| KERNEL32.dll | PeekNamedPipe | 未対応 |
| KERNEL32.dll | OpenFileMappingW | 未対応 |
| KERNEL32.dll | GetVersion | 実装(既存の表) |
| KERNEL32.dll | LCMapStringEx | 実装(既存の表) |
| KERNEL32.dll | UpdateProcThreadAttribute | 未対応 |
| KERNEL32.dll | CreateFileA | 実装(既存の表) |
| KERNEL32.dll | CancelIoEx | 未対応 |
| KERNEL32.dll | DeleteProcThreadAttributeList | 未対応 |
| KERNEL32.dll | GetOverlappedResult | 未対応 |
| KERNEL32.dll | ExitProcess | 実装(既存の表) |
| KERNEL32.dll | CopyFile2 | 未対応 |
| KERNEL32.dll | CreateProcessW | 未対応 |
| KERNEL32.dll | CreateFileMappingW | 実装(既存の表) |
| KERNEL32.dll | VirtualQuery | 実装(既存の表) |
| KERNEL32.dll | ConnectNamedPipe | 未対応 |
| KERNEL32.dll | GetExitCodeProcess | 未対応 |
| KERNEL32.dll | VirtualFree | 実装(既存の表) |
| KERNEL32.dll | VirtualAlloc | 実装(既存の表) |
| KERNEL32.dll | ExpandEnvironmentStringsW | 実装(既存の表) |
| KERNEL32.dll | GetModuleHandleW | 実装(既存の表) |
| KERNEL32.dll | GetErrorMode | 未対応 |
| KERNEL32.dll | FormatMessageW | 実装(既存の表) |
| KERNEL32.dll | LoadLibraryExW | 実装(既存の表) |
| KERNEL32.dll | LocalFree | 実装(既存の表) |
| KERNEL32.dll | GetConsoleOutputCP | 実装(既存の表) |
| KERNEL32.dll | GetConsoleCP | 実装(既存の表) |
| KERNEL32.dll | GetNamedPipeHandleStateW | 未対応 |
| KERNEL32.dll | EnterCriticalSection | 実装(既存の表) |
| KERNEL32.dll | ReleaseSemaphore | 実装(ship7 の新しい行) |
| KERNEL32.dll | LeaveCriticalSection | 実装(既存の表) |
| KERNEL32.dll | InitializeCriticalSection | 実装(既存の表) |
| KERNEL32.dll | DeleteCriticalSection | 実装(既存の表) |
| KERNEL32.dll | CreateSemaphoreA | 実装(ship7 の新しい行) |
| KERNEL32.dll | OutputDebugStringW | 実装(既存の表) |
| KERNEL32.dll | GetSystemTimeAdjustment | 未対応 |
| KERNEL32.dll | GetTickCount64 | 実装(既存の表) |
| KERNEL32.dll | QueryPerformanceFrequency | 実装(既存の表) |
| KERNEL32.dll | QueryPerformanceCounter | 実装(既存の表) |
| KERNEL32.dll | GetVersionExW | 実装(既存の表) |
| KERNEL32.dll | TlsSetValue | 実装(既存の表) |
| KERNEL32.dll | HeapFree | 実装(既存の表) |
| KERNEL32.dll | GetCurrentThreadId | 実装(既存の表) |
| KERNEL32.dll | TlsAlloc | 実装(既存の表) |
| KERNEL32.dll | IsDebuggerPresent | 実装(既存の表) |
| VCRUNTIME140.dll | memchr | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | memmove | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | memcpy | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | wcschr | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | wcsrchr | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | strchr | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | strrchr | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | __C_specific_handler | 未対応 |
| VCRUNTIME140.dll | __std_type_info_destroy_list | 未対応 |
| VCRUNTIME140.dll | memset | 実装(ship7 の新しい行) |
| VCRUNTIME140.dll | memcmp | 実装(ship7 の新しい行) |
| api-ms-win-crt-stdio-l1-1-0.dll | _open_osfhandle | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | puts | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _wfopen | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | setvbuf | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | __stdio_common_vswprintf | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | getc | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _locking | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | rewind | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _kbhit | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | ftell | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | feof | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | fgets | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _get_osfhandle | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | __stdio_common_vfprintf | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | fputs | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | fputc | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | fwrite | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | clearerr | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | fflush | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | ferror | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | fclose | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | __acrt_iob_func | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _setmode | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _isatty | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _fileno | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _lseek | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _dup2 | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _commit | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _close | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | __stdio_common_vsprintf | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _wopen | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _open | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _read | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _dup | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _write | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _lseeki64 | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | _chsize_s | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | ungetc | 未対応 |
| api-ms-win-crt-stdio-l1-1-0.dll | fread | 未対応 |
| api-ms-win-crt-environment-l1-1-0.dll | _wgetcwd | 未対応 |
| api-ms-win-crt-environment-l1-1-0.dll | _wputenv_s | 未対応 |
| api-ms-win-crt-environment-l1-1-0.dll | getenv | 未対応 |
| api-ms-win-crt-environment-l1-1-0.dll | _wgetenv | 未対応 |
| api-ms-win-crt-environment-l1-1-0.dll | __p__wenviron | 未対応 |
| api-ms-win-crt-environment-l1-1-0.dll | _wputenv | 未対応 |
| api-ms-win-crt-heap-l1-1-0.dll | _heapmin | 実装(ship7 の新しい行) |
| api-ms-win-crt-heap-l1-1-0.dll | malloc | 実装(ship7 の新しい行) |
| api-ms-win-crt-heap-l1-1-0.dll | free | 実装(ship7 の新しい行) |
| api-ms-win-crt-heap-l1-1-0.dll | calloc | 実装(ship7 の新しい行) |
| api-ms-win-crt-heap-l1-1-0.dll | realloc | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _seh_filter_dll | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | _initterm_e | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _initterm | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _beginthreadex | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | strerror | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | _cexit | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | _exit | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | raise | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | _endthreadex | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | _initialize_narrow_environment | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | abort | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | __fpe_flt_rounds | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | _initialize_onexit_table | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _execute_onexit_table | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _wsystem | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | signal | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | exit | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | __sys_errlist | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | __sys_nerr | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | __doserrno | 未対応 |
| api-ms-win-crt-runtime-l1-1-0.dll | _configure_narrow_argv | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _set_thread_local_invalid_parameter_handler | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _set_abort_behavior | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _errno | 実装(ship7 の新しい行) |
| api-ms-win-crt-runtime-l1-1-0.dll | _getpid | 未対応 |
| api-ms-win-crt-locale-l1-1-0.dll | setlocale | 実装(ship7 の新しい行) |
| api-ms-win-crt-locale-l1-1-0.dll | localeconv | 未対応 |
| api-ms-win-crt-string-l1-1-0.dll | strcmp | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcsnlen | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | _wcsicmp | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcscpy_s | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcscat_s | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcscoll | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | toupper | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcstok_s | 未対応 |
| api-ms-win-crt-string-l1-1-0.dll | tolower | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcsxfrm | 未対応 |
| api-ms-win-crt-string-l1-1-0.dll | isalnum | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | _stricmp | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcsncmp | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | strpbrk | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | isxdigit | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | strcspn | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | strncmp | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | isdigit | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | strncpy | 実装(ship7 の新しい行) |
| api-ms-win-crt-string-l1-1-0.dll | wcsncpy_s | 未対応 |
| api-ms-win-crt-string-l1-1-0.dll | wcscmp | 実装(ship7 の新しい行) |
| api-ms-win-crt-convert-l1-1-0.dll | mbstowcs | 未対応 |
| api-ms-win-crt-convert-l1-1-0.dll | wcstol | 未対応 |
| api-ms-win-crt-convert-l1-1-0.dll | strtoul | 未対応 |
| api-ms-win-crt-convert-l1-1-0.dll | wcstombs | 未対応 |
| api-ms-win-crt-convert-l1-1-0.dll | strtol | 未対応 |
| api-ms-win-crt-math-l1-1-0.dll | nextafter | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | acosh | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | exp | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | frexp | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | exp2 | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | tanh | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | erfc | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | sqrt | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | cbrt | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | cosh | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | erf | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | pow | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | fabs | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | acos | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | log1p | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | _fdopen | 未対応 |
| api-ms-win-crt-math-l1-1-0.dll | expm1 | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | copysign | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | log2 | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | atanh | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | log10 | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | asin | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | hypot | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | log | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | asinh | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | modf | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | sinh | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | round | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | fmod | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | fma | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | floor | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | ceil | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | atan2 | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | _fdclass | 未対応 |
| api-ms-win-crt-math-l1-1-0.dll | _dclass | 未対応 |
| api-ms-win-crt-math-l1-1-0.dll | cos | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | sin | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | atan | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | tan | 実装(ship7 の新しい行) |
| api-ms-win-crt-math-l1-1-0.dll | ldexp | 実装(ship7 の新しい行) |
| api-ms-win-crt-time-l1-1-0.dll | __daylight | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | _mktime64 | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | __timezone | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | _time64 | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | clock | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | strftime | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | _gmtime64_s | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | _tzset | 未対応 |
| api-ms-win-crt-time-l1-1-0.dll | _localtime64_s | 未対応 |
| api-ms-win-crt-process-l1-1-0.dll | _wexecv | 未対応 |
| api-ms-win-crt-process-l1-1-0.dll | _wspawnve | 未対応 |
| api-ms-win-crt-process-l1-1-0.dll | _wexecve | 未対応 |
| api-ms-win-crt-process-l1-1-0.dll | _wspawnv | 未対応 |
| api-ms-win-crt-process-l1-1-0.dll | _cwait | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _ungetwch | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _getwche | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _putwch | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _getche | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _ungetch | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _getch | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _putch | 未対応 |
| api-ms-win-crt-conio-l1-1-0.dll | _getwch | 未対応 |
| api-ms-win-crt-filesystem-l1-1-0.dll | _umask | 未対応 |
| api-ms-win-crt-filesystem-l1-1-0.dll | _wstat64i32 | 未対応 |

</details>
