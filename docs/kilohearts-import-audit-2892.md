# Kilohearts（HeartCore.core_64・kHs Filter.vst3_64）の IMP-01 import 監査と lift 実測（#2892）

## 結論

Issue #2892 の完了条件 1・2・4 は、このブランチのコードと単体テストで満たす。条件 3（rebase 後の単体 lift）は、両 PE が終了コード 0 で Wasm を出力することを下の手順で再現できた。ただし、その測定は run ID も CI artifact も持たないため、承認者が再確認するまで未検証の測定として扱う。

- 項目 1（抽出と import 監査）: 両 PE の SHA-256 が Issue と一致し、`audit-imports --max-unresolved 0` が HeartCore.core_64（404 件）と kHs Filter.vst3_64（103 件）の両方で通る。
- 項目 2（応答の実装）: 対応する引数では応答するか、既存の W 版へ委譲する。応答しない引数は、下の「名前付き停止の一覧」に挙げた 30 件だけで、名前を出して停止する。
- 項目 3（rebase 後の単体 lift）: `ss-pe rebase`（`0x50000000`）後の両 PE を、`ss-wasmgen` が終了コード 0 で Wasm に変換する。
- 項目 4（単体テスト）: `c_runtime_fixes.rs` の `heartcore_*` 5 件、`ss-wasmgen` と `ss-build` のテストスイート、`guard/scan.sh` が通る。

範囲外（本 Issue では扱わない）: 変換率の向上（HeartCore.core_64 は 12.95%）、元の ImageBase（`0x180000000`）の 4 GiB 上限の解消、統合 E2E。

`Closes #2892` は、項目 3 の測定記録を承認者が認めた場合に妥当である。

## 名前付き停止の根拠

名前付き停止の根拠は次の 3 つである。依頼者の指示 ID（`pm-work/ledger/instructions.tsv`）は、本書では引用しない。

1. Issue #2892 本文の列挙（無条件 4 件と、条件付きの一覧）。
2. Issue #2892 の追加追記が認めた、防御的な NULL・不正引数・非 ASCII の停止。
3. エージェントの判断 `decision 0078`・`decision 0092`。`lift/runtime/` のコメントがこの番号を引用している。判断の本文はこのリポジトリに無く、`docs/DECISIONS.md`（ADR-001〜015）とは別の番号体系で、ADR には収録されていない。そのため本書は、各コードのコメントに書かれた内容だけを根拠にする。

## Issue の項目ごとの状態

| 項目 | 状態 | 備考 |
|---|---|---|
| 1. 抽出と import 監査 | 満たす | 両 PE の SHA-256 が Issue と一致。HeartCore.core_64 は 404 件、kHs Filter.vst3_64 は 103 件、いずれも未解決 0 件 |
| 2. 応答の実装 | 満たす | 応答または既存 W 版への委譲。応答しない引数は名前付き停止（30 件）で、一覧と固定テストは下記 |
| 3. rebase 後の単体 lift | 満たす（測定は未検証） | 両方とも終了コード 0 で Wasm を出力。run ID・artifact がないため「lift 実測」の注記を参照 |
| 4. 単体テスト | 満たす | `heartcore_*` 5 件、`ss-wasmgen`・`ss-build` のテストスイート、`guard/scan.sh` |

## Issue の項目 2 の API ごとの状態

| API | 状態 | 備考 |
|---|---|---|
| `GetDialogBaseUnits` | 実装 | 基本単位は 8 × 16 の固定値。ページは値を定めないため、本ランタイムの取り決め |
| `MapDialogRect` | 実装（`lpRect` が NULL のとき停止） | `hDlg` は検査しない（全ウィンドウで基本単位が同じ） |
| `RegGetValueW` | 一部実装（`dwFlags` が 0 か `RRF_RT_ANY` 以外は停止） | `RegOpenKeyExW`・`RegQueryValueExW`・`RegCloseKey` へ委譲する。型の検査（`RRF_RT_*`）は未実装 |
| `OpenEventA` | 実装（名前を変換して `OpenEventW` へ。NULL と 0x80 以上の単位を含む名前は停止） | `OpenEventW`（`ss_event.c`）は名前を `mutex_names` から直接探す。`ev_make_named` は名前を作るため使わない |
| `CreateEventA` | 実装（名前を変換して `CreateEventW` へ。0x80 以上の単位を含む名前は停止） | 名前付きイベントの扱いは `CreateEventW` の名前表で決まる |
| `CreateSemaphoreA` | 名前付きは停止（未実装） | `CreateSemaphoreW` は `lpName` を読まないため、委譲すると名前のないセマフォになる |
| `CreateFileMappingA` | 名前付きは停止（未実装） | `CreateFileMappingW` が名前付きで停止する（`ss_vmap.c`） |
| `CryptGenRandom`・`BCryptGenRandom` | 長さ 0 で応答し、長さ 0 以外は停止（decision 0078） | エントロピー源がないため、暗号用途に使えない値は返さない |
| `GetCurrencyFormatW` | 一部実装（ロケール 0x0409・0x0400・0x0800 を en-US の書式（`$1,234.50`）で整形する。正の数・小数 2 桁以内。整数部の先頭の 0 は捨てる） | 符号・`lpFormat`・フラグ・ほかのロケール・ほかの文字は停止 |
| `CopyFileExW` | 一部実装（`COPY_FILE_FAIL_IF_EXISTS` は `CopyFileW` の bFailIfExists。0x8・0x1000 は効果がないので無視） | 進行通知・取消・RESTARTABLE（0x2）・OPEN_SOURCE_FOR_WRITE（0x4）・COPY_SYMLINK（0x800）は停止 |
| `MoveFileExW` | 一部実装（`MOVEFILE_WRITE_THROUGH`（0x8）は無視。0 は `MoveFileW`） | REPLACE_EXISTING（0x1）・COPY_ALLOWED（0x2）・DELAY_UNTIL_REBOOT（0x4）・HARDLINK（0x10）・FAIL_IF_NOT_TRACKABLE（0x20）は停止 |
| `CryptAcquireContextW` | 一部実装（両方 NULL のとき `CryptAcquireContextA` へ委譲） | 名前付きコンテナ・プロバイダは停止 |
| `CreateDirectoryExW` | 一部実装（テンプレート NULL のとき `CreateDirectoryW` へ委譲） | テンプレートがあるときは属性を写さず停止 |
| `FoldStringW` | 一部実装（`MAP_LOWERCASE`・`MAP_UPPERCASE` は `LCMapStringW` へ委譲） | ほかの MAP_ フラグは停止 |
| `GetEnvironmentVariableA` | 実装（名前と値を変換して `GetEnvironmentVariableW` へ） | 名前と値の 0x80 以上の単位・空の名前・NULL の `lpBuffer` は停止 |
| `SHCreateStdEnumFmtEtc`・`DialogBoxIndirectParamW`・`LoadStringA` | 名前付き停止（無条件） | `#2893` の統合 E2E で実呼び出しが観測されてから実装する |

### 失敗を返す API の方針（停止ではない）

次の API は、この実行環境にその対象（タイマー・証明書ストア・チェーン・活性化コンテキスト・最終パス）が存在しないことを、失敗の戻り値で答える。名前付き停止ではない。

- `CreateWaitableTimerA`: NULL と `ERROR_NOT_SUPPORTED`。タイマーを作らない。
- `SetWaitableTimer`: FALSE と `ERROR_INVALID_HANDLE`。作られるタイマーがないため、どのハンドルも無効。
- `CertOpenStore`・`CertAddCertificateContextToStore`・`CertCreateCertificateChainEngine`・`CertEnumCertificatesInStore`・`CertGetCertificateChain`: 失敗（`ERROR_NOT_SUPPORTED`）。証明書ストアとチェーンを作らない。
- `CreateActCtxW`: `INVALID_HANDLE_VALUE` と `ERROR_NOT_SUPPORTED`。活性化コンテキストを作らない。
- `GetFinalPathNameByHandleW`: 0 と `ERROR_INVALID_FUNCTION`（1）。

各 API の `GetLastError` の値（`ERROR_NOT_SUPPORTED`・`ERROR_INVALID_HANDLE`・`ERROR_INVALID_FUNCTION`）は、ページが定める値ではなく、本ランタイムの取り決めである。

### 決定的なオフライン応答からの逸脱（明記）

- `GetDialogBaseUnits` の 8 × 16 は、ページが定めない値の固定である。HeartCore が本当にこの値へ依存するかは確かめていない。依存して寸法が狂う場合は、この取り決めが原因として最初に疑う箇所である。
- `SetupDiGetClassDevsW` は、空のデバイス情報セットを返す（ハンドル `0x7FFAE0000001`。ゲストの番地ではない）。この実行環境にはデバイスの列挙元がないため、列挙の結果は 0 件とする。`SetupDiEnumDeviceInfo` と `SetupDiEnumDeviceInterfaces` は `ERROR_NO_MORE_ITEMS` を返す。HeartCore がこの列挙結果に依存するかは確かめていない。
- `CreateWaitableTimerA` は、タイマーを作らないことによる失敗である。
- `SleepConditionVariableCS` は、待機と時間切れを協調スケジューラ（`ss_thread_wait_cv`、`lift/runtime/ss_thread.c`）で模擬する。この模擬は、待つスレッドを起こす `WakeConditionVariable`・`WakeAllConditionVariable` と組で動く。変数が NULL のとき、またはスケジューラがリンクされていないときだけ停止する（`SleepConditionVariableSRW` は decision 0092 のとおり停止したままである）。`CryptGenRandom`・`BCryptGenRandom` はエントロピー源がないため、長さ 0 以外では停止する（decision 0078）。

## 名前付き停止の一覧

対象は、HeartCore.core_64・kHs Filter.vst3_64 の import のために `lift/runtime/` に置いた停止の 30 件である。内訳は、`lift/runtime/ss_wall_heartcore.c` の `named_stop` と `ansi_to_wide` の 25 件、`lift/runtime/ss_wall_net.c` の 4 件（`freeaddrinfo` の `ss_stop`、`ss_fatal_stop(__func__)` の `inet_pton`・`inet_ntop`・`__WSAFDIsSet`）、`lift/runtime/ss_user_nowin.c` の `SetRectEmpty` の 1 件である。このうち `freeaddrinfo` の停止は Issue #2915 で先に入ったもので、本 Issue はその行のコメントを整理しただけである。残りの 29 件は本 Issue で追加した。`heartcore_named_stops_are_the_documented_set` が、この 30 件の名前を完全一致で固定する。停止を増減するときは、このテストと本書を同時に直すこと。

本 Issue より前からの既存の停止（例: `SleepConditionVariableSRW`（decision 0092、`lift/runtime/ss_sys.c`）、`GetModuleHandleExW`（decision 0078、`lift/runtime/ss_modules.c`））は、HeartCore の import にあっても、この一覧の対象外である。ほかのランタイムの既存の停止も同様に対象外である。

### 無条件（3 件）

| API | 根拠 |
|---|---|
| `SHCreateStdEnumFmtEtc` | Issue 本文 |
| `DialogBoxIndirectParamW` | Issue 本文 |
| `LoadStringA` | Issue 本文 |

### 条件付き（27 件）

| API | 停止する条件 | 根拠 |
|---|---|---|
| `CertFindExtension` | `cExtensions` が 0 でないとき（拡張配列を検索しない） | Issue 本文 |
| `CertFreeCertificateChain` | チェーン引数が NULL でないとき（チェーンは作られない） | Issue 本文 |
| `CertFreeCertificateChainEngine` | エンジン引数が NULL でないとき（エンジンは作られない） | Issue 本文 |
| `CopyFileExW` | 進行通知か取消フラグが 0 でないとき。または `dwCopyFlags` に 0x1・0x1008 以外のビットがあるとき | Issue 本文（未対応フラグ・進捗コールバック） |
| `CreateDirectoryExW` | テンプレートが NULL でないとき | Issue 本文（テンプレート属性） |
| `CreateEventA` | 名前に 0x80 以上の単位があるとき | Issue 本文（名前付きオブジェクト形式）・追加追記（非 ASCII） |
| `CreateFileMappingA` | 名前（6 番目の引数）が NULL でないとき | Issue 本文（名前付きオブジェクト形式） |
| `CreateSemaphoreA` | 名前が NULL でないとき | Issue 本文（名前付きオブジェクト形式） |
| `CryptAcquireContextW` | `szContainer` か `szProvider` が NULL でないとき | Issue 本文（名前付きコンテナ・プロバイダ） |
| `BCryptGenRandom` | `hAlgorithm` が NULL でないとき、`dwFlags` が 2（`BCRYPT_USE_SYSTEM_PREFERRED_RNG`）でないとき、`cbBuffer` が 0 でないとき | Issue 本文（長さ 0 以外。エントロピー源がない、decision 0078）・追加追記（未対応 handle・flags） |
| `CryptGenRandom` | `dwLen` が 0 でないとき（エントロピー源がない、decision 0078） | Issue 本文 |
| `EnumSystemLocalesA` | コールバックが NULL のとき。または `dwFlags` が 0 か、`LCID_INSTALLED`・`LCID_SUPPORTED` 以外のビットを含むとき | 追加追記（NULL callback・未対応 flags） |
| `FoldStringW` | `dwMapFlags` が `MAP_LOWERCASE`・`MAP_UPPERCASE` 以外のとき | Issue 本文（非大文字小文字フラグ） |
| `GetCurrencyFormatW` | ロケールが 0x0409（en-US）・0x0400・0x0800 以外のとき。`dwFlags` か `lpFormat` が 0 でないとき。`lpValue` が NULL のとき。数字と 1 つの小数点以外（符号を含む）があるとき。小数が 2 桁を超えるとき。整数部が 24 桁を超えるとき。数字がないとき。`cchCurrency` が負のとき。`lpCurrencyStr` が NULL で `cchCurrency` が 0 でないとき | Issue 本文（非 en-US・カスタム書式）・追加追記（防御的 NULL・不正引数）。符号・小数 3 桁以上・整数部 25 桁以上（24 桁の配列の上限）・数字がないことは、Issue も追加追記も定めない（エージェントの判断） |
| `GetEnvironmentVariableA` | 名前が NULL・空のとき。名前に 0x80 以上の単位があるとき。名前が `SS_ENV_A_UNITS`（32,768 単位）以上のとき（実装上の上限）。値に 0x80 以上の単位があるとき。`lpBuffer` が NULL で `nSize` に値の入る余裕があるとき | 追加追記（空名・0x80 以上・NULL buffer）・実装上の上限（エージェントの判断） |
| `InitializeConditionVariable` | 引数が NULL のとき | Issue 本文 |
| `MapDialogRect` | `lpRect` が NULL のとき | 追加追記（NULL rect） |
| `MoveFileExW` | `dwFlags` に 0x8 以外のビットがあるとき | Issue 本文（未対応フラグ） |
| `OpenEventA` | 名前が NULL のとき。名前に 0x80 以上の単位があるとき | 追加追記（NULL 名・非 ASCII） |
| `RegGetValueW` | `dwFlags` が 0 でも `RRF_RT_ANY`（0xFFFF）でもないとき | Issue 本文（未対応フラグ・型） |
| `SetRectEmpty` | `lprc` が NULL のとき（`lift/runtime/ss_user_nowin.c`） | 追加追記（NULL rect） |
| `SleepConditionVariableCS` | 条件変数が NULL のとき、またはスケジューラがリンクされていないとき（ページが記述しない・協調スケジューラがない） | Issue #3045（待機・時間切れの模擬、`ss_thread_wait_cv`） |
| `WaitNamedPipeA` | 名前が NULL のとき（ページが記述しない） | Issue 本文（NULL 名） |
| `__WSAFDIsSet` | `fd_set` が NULL のとき、または `fd_count` が `FD_SETSIZE`（64）を超えるとき | Issue 本文（fd_count）・追加追記（NULL 引数） |
| `inet_ntop` | `AF_INET6`（23）のとき。または文字列・バッファ（R[2]・R[8]）が NULL のとき | Issue 本文（`AF_INET6`・NULL） |
| `inet_pton` | `AF_INET6`（23）のとき。または文字列・バッファ（R[2]・R[8]）が NULL のとき | Issue 本文（`AF_INET6`・NULL） |
| `freeaddrinfo` | 引数が NULL でないとき（`getaddrinfo` はリストを返さないため、解放するリストがない） | 追加追記（不正引数）。Issue #2915 で先に入った行 |

### 全体にかかる規則

- ANSI の名前や文字列に 0x80 以上の単位があるときは、`ansi_to_wide` を使う全 API で停止する（追加追記の非 ASCII）。コードページが定まらないため。
- 変換用の領域を確保できないときも、`ansi_to_wide` を使う全 API で停止する（実行環境の条件）。

### 停止の実行を確かめている範囲

`heartcore_walls_stop_by_name_for_the_arguments_they_do_not_model` は、30 件のうち 17 件（`__WSAFDIsSet`・`CreateEventA`・`CreateSemaphoreA`・`CreateFileMappingA`・`OpenEventA`・`RegGetValueW`・`GetCurrencyFormatW`・`CopyFileExW`・`MoveFileExW`・`CryptAcquireContextW`・`CryptGenRandom`・`BCryptGenRandom`・`CreateDirectoryExW`・`FoldStringW`・`GetEnvironmentVariableA`・`EnumSystemLocalesA`・`SleepConditionVariableCS`）について、引数を与えて実際に停止し、stderr に `fle: <API>` が出ることを確かめる。`__WSAFDIsSet` は NULL の集合と `fd_count` の超過の 2 モードを確かめる。残り 13 件（`CertFindExtension`・`CertFreeCertificateChain`・`CertFreeCertificateChainEngine`・`DialogBoxIndirectParamW`・`InitializeConditionVariable`・`LoadStringA`・`MapDialogRect`・`SHCreateStdEnumFmtEtc`・`SetRectEmpty`・`WaitNamedPipeA`・`freeaddrinfo`・`inet_ntop`・`inet_pton`）は、名前の固定だけで、停止の実行は確かめていない。

## 検証

- `heartcore_named_stops_are_the_documented_set`: 上の 30 件を完全一致で固定する。`ss_wall_heartcore.c` の名前 25 件、`ss_wall_net.c` の 4 件（`ss_stop` の `freeaddrinfo`、`ss_fatal_stop(__func__)` の関数名 `inet_pton`・`inet_ntop`・`__WSAFDIsSet`）、`ss_user_nowin.c` の `SetRectEmpty` 1 件。`ss_fatal_stop(__func__)` が 6 件であることも確かめる（`__WSAFDIsSet` は NULL の集合と `fd_count` 超過の 2 件）。
- `heartcore_walls_stop_by_name_for_the_arguments_they_do_not_model`: 上の 17 件の停止を確かめる（前節）。
- `heartcore_walls_answer_as_their_pages_say`: 委譲先の戻り値と引数を記録用スタブで確かめる（`CreateEventA` の名前の変換、`OpenEventA`、`GetEnvironmentVariableA` の三通り、`FoldStringW` の引数、`RegGetValueW` の呼び出し列、`GetCurrencyFormatW` の整形、`CopyFileExW` の `FAIL_IF_EXISTS`、`MoveFileExW` の `WRITE_THROUGH`、長さ 0 の乱数）。委譲先の W 版と A 版の実際の挙動は、それぞれの既存のテストが確かめている。
- `heartcore_sys_and_user_answers_match_their_pages`: `SleepEx`・`TryAcquireSRWLockExclusive`・`SetRectEmpty`（正常系）。
- `heartcore_rows_name_defined_walls_and_wine_ordinals`: `ship6-imports.txt` の Issue #2892 の行が、定義された関数と Wine の序数の名前に対応すること。

## import 監査

測定は作業者のジョブで行った（`RUNNER_ENVIRONMENT=github-hosted`、`RUNNER_OS=Linux`）。run ID は作業者の環境に現れず、取得できなかった。CI artifact も保存していない。このため、この記録は run ID と artifact を持たない未検証の測定である。数値は下の再現コマンドで同じ値が出るかどうかで確かめる。

復元済みの ZIP（`lift/out-app/external-extra/kilohearts/Kilohearts Offline Installer.zip`、SHA-256 `27c08e54…`、`kilohearts.meta.txt` の `lock-verified: true`）から抽出し、このブランチの `ship6-imports.txt` と `lift/target/release/` のビルド済みバイナリで監査した。`lift/crates/ss-wasmgen`・`lift/crates/ss-pe` のソースは `main` と同一で、ビルド済みバイナリを使った。

```sh
node tools/external-inputs/extract.mjs --extra kilohearts lift/out-app/external-vst3
lift/target/release/ss-wasmgen audit-imports --extra-imports lift/harness/seeds/ship6-imports.txt --max-unresolved 0 \
  "lift/out-app/external-vst3/heartcore-kilohearts-/HeartCore.core_64"
lift/target/release/ss-wasmgen audit-imports --extra-imports lift/harness/seeds/ship6-imports.txt --max-unresolved 0 \
  "lift/out-app/external-vst3/khs-filter/kHs Filter.vst3_64"
```

```text
audit-imports: 1 PE images, 404 distinct imports, 404 resolved, 0 unresolved   （終了コード 0）
audit-imports: 1 PE images, 103 distinct imports, 103 resolved, 0 unresolved   （終了コード 0）
```

「resolved」は `ship6-imports.txt` に行があることを意味する（`lift/crates/ss-wasmgen/src/audit.rs` の `tally`）。名前付き停止の行も resolved に数える。この 0 件は「実装済み」を意味しない。上の表と上の停止一覧を合わせて読むこと。

## lift 実測

### 抽出と SHA-256

```sh
node tools/external-inputs/extract.mjs --extra kilohearts lift/out-app/external-vst3
```

- HeartCore.core_64: 76,642,304 バイト、SHA-256 `d55ce8b4c0ad7ebedf1a4a1f74443a91d255596be887a514e54269ec8751441e`。
- kHs Filter.vst3_64: 247,296 バイト、SHA-256 `1ff4a9365194e8555b6371b875292be96fa9ebadf9fea119e24e5dec3e526996`。

どちらも Issue の値と一致した。抽出は `lift/out-app/external-extra/kilohearts/` の復元済み ZIP から行い、31.5 秒で終了コード 0 だった（出力は `lift/out-app/external-vst3/heartcore-kilohearts-/HeartCore.core_64` と `lift/out-app/external-vst3/khs-filter/kHs Filter.vst3_64`）。

### 元の PE は lift できない（終了コード 1）

元の ImageBase `0x180000000` では、両 PE とも次の error で終了コード 1 になる（この測定で両方を再確認）。

```text
error: code above 4 GiB
```

検査は `lift/crates/ss-wasmgen/src/lib.rs` の 1280〜1281 行（`text_hi >> 32 != 0`）である。`.text` の絶対 VA が 4 GiB を超えるため、この検査が先に失敗する。上限を上げるには、32 ビットの Wasm 線形メモリへの番地計算を ImageBase からの相対で扱う変更が要る。これは `ss-wasmgen` の変換全体に及ぶ codegen の作業で、本 PR の範囲外である。`docs/vital-import-audit-2894.md` と同じ手順で、再配置した複製を使って単体の lift を測る。

```sh
mkdir -p .tmp-heartcore-lift
lift/target/release/ss-pe rebase "lift/out-app/external-vst3/heartcore-kilohearts-/HeartCore.core_64" 0x50000000 .tmp-heartcore-lift/heartcore-rebased.core_64
lift/target/release/ss-wasmgen .tmp-heartcore-lift/heartcore-rebased.core_64 .tmp-heartcore-lift/heartcore.wasm --pdata --reloc-seeds --report .tmp-heartcore-lift/report.tsv > .tmp-heartcore-lift/wasmgen-core.log 2>&1
lift/target/release/ss-pe rebase "lift/out-app/external-vst3/khs-filter/kHs Filter.vst3_64" 0x50000000 .tmp-heartcore-lift/filter-rebased.vst3_64
lift/target/release/ss-wasmgen .tmp-heartcore-lift/filter-rebased.vst3_64 .tmp-heartcore-lift/filter.wasm --pdata --reloc-seeds --report .tmp-heartcore-lift/filter-report.tsv > .tmp-heartcore-lift/wasmgen-filter.log 2>&1
```

これは入力の前処理であり、`ss-wasmgen` と `ss-build` の上限を上げた修正ではない。

### HeartCore.core_64（rebase 後）

- `ss-pe rebase`: 終了コード 0、`reloc_blocks` 4,289、`dir64` 380,327、`absolute` 1,919。出力は 76,642,304 バイト、SHA-256 は `70ebe2cdcbf5faf02f739ae3b67b8e09c5581e2da2e81c75b45192cb3ebd482c`。
- `ss-wasmgen`: 終了コード 0、実行時間 13.1 秒（この測定）、`module_bytes` 5,425,629 バイト。出力 Wasm の SHA-256 は `de2b102ee0d42131c3cd8425e75fc44cf21385fff5a720ed75cc2acf163f06d6`。
- `functions_total` 118,374 件のうち変換できたのは `functions_ok` 15,332 件（12.95%。Issue 本文の 12.9% は小数第 2 位以下を切り捨てた値）。
- `insns_total` 5,022,798 件のうち変換できたのは `insns_ok` 460,749 件（9.2%）。
- `import_call_sites` は 0（distinct import は 169 件）。単体モードは `--extra-imports` を無視するため、import の配線はこの数字に含まれない。
- 未変換の関数 103,042 件（118,374 − 15,332）の内訳。`--report` の TSV（118,374 行、`status` 列。理由の後ろの番地を除く）を理由ごとに数えた合計が、標準出力の `reasons` 表（18 行）と全行で一致する（この測定で確かめた）。この実行の `reasons` 表に `other` の行はない。

| 理由 | 関数数 |
|---|---:|
| calls a function that is not supported | 57,861 |
| an XMM register is live into the function | 35,407 |
| atomic read-modify-write stays on the C path (ss_cas, ss_xchg, ss_xadd) | 9,263 |
| FS/GS segment | 268 |
| an XMM register is live across a call | 102 |
| RSP at a return or tail jump is not its entry value | 51 |
| 8/16-bit rotate | 32 |
| mnemonic Shld | 23 |
| undecodable or out-of-text instruction | 11 |
| mnemonic Shrd | 7 |
| mnemonic Tzcnt | 5 |
| mnemonic Fld | 2 |
| mnemonic Pblendvb | 1 |
| mnemonic Rdsspq | 1 |
| flag read from a definition without recipe（Call Opaque flag） | 1 |
| flag merge from a definition without recipe（Call Opaque flag） | 3 |
| flag read from a definition without recipe（Pcmpistri Opaque flag） | 3 |
| absolute address above 4 GiB | 1 |
| **合計** | **103,042** |

「absolute address above 4 GiB」は 1 関数（42 命令）として残る。rebase 後も残る番地の扱いは未調査である。

### kHs Filter.vst3_64（rebase 後）

- `ss-pe rebase`: 終了コード 0、`reloc_blocks` 12、`dir64` 1,128、`absolute` 8。出力は 247,296 バイト、SHA-256 は `d6ffce1b9ff39487b397c70196a85c2f1669cf7f8404e9db9db9737340eb6360`。
- `ss-wasmgen`: 終了コード 0、実行時間 0.11 秒（この測定）、`module_bytes` 78,781 バイト。出力 Wasm の SHA-256 は `589708c8cf836033d62baf8df8b0c39311906a161a9e47883205f23354e70960`。
- `functions_total` 971 件のうち変換できたのは `functions_ok` 271 件。`insns_total` 41,994 件のうち `insns_ok` 6,429 件（15.3%）。
- `import_call_sites` は 0（distinct import は 48 件）。
- 未変換の関数 700 件の内訳: calls a function that is not supported 629、atomic read-modify-write 42、FS/GS segment 20、an XMM register is live into the function 7、RSP at a return or tail jump 1、flag read（Pcmpistri Opaque flag）1。合計 700。
- `trapped_vex_sites` は 127。

## 未変換 VEX / EVEX 命令

`trapped_vex_site` の行は、HeartCore の rebase 後 lift で 1,015 件、kHs Filter で 127 件。`ss-wasmgen` の標準出力から、接頭辞（VEX / EVEX）・mnemonic・幅を数えた。HeartCore は 38 組（接頭辞を含む）、kHs Filter は 8 組である。

HeartCore.core_64（件数 32 以上の組。残りの組はいずれも 26 件以下）:

| 組 | 件数 |
|---|---:|
| EVEX `vmovaps` 512 | 214 |
| VEX `vmovaps` 256 | 204 |
| EVEX `vfmadd132ps` 512 | 96 |
| VEX `vfmadd132ps` 256 | 96 |
| VEX `vmovdqu` 256 | 54 |
| EVEX `vmulps` 512 | 50 |
| VEX `vmulps` 256 | 48 |
| EVEX `vmovups` 512 | 36 |
| VEX `vxorps` 128 | 36 |
| VEX `vmovdqa` 256 | 32 |
| VEX `vmovntdq` 256 | 32 |

kHs Filter.vst3_64 の内訳（127 件、8 組）: VEX `vmovdqu` 256 が 54 件、VEX `vmovdqa` 256 が 32 件、VEX `vmovntdq` 256 が 32 件、ほかは `vpcmpeqw` 256・`vpmovmskb` 256・`vpxor` 128・`vzeroupper`・`vinsertf128` 256 で、いずれも 2 件以下。

kHs Filter の上位 3 組（VEX `vmovdqu` 256・`vmovdqa` 256・`vmovntdq` 256）は、HeartCore の同じ組と件数が一致する。RVA（VA から `0x50000000` を引いた値。両 PE とも再配置後の ImageBase は `0x50000000`）で照合した結果を次の表に示す。照合の手順は下の「VEX 照合の再現」にある。「区間」は、両 PE で間隔が一致する先頭の連続したサイトの、先頭サイトから最後のサイトの 16 バイト先までとする。

| 組 | HeartCore（件数・RVA の範囲） | kHs Filter（件数・RVA の範囲） | 間隔が両 PE で一致する先頭の連続区間 | 区間の命令バイトのうち両 PE で違うバイト数 |
|---|---|---|---|---|
| VEX `vmovdqu` 256 | 54・`0xfb4be7`〜`0x138437e` | 54・`0xe6e7`〜`0x26d5e` | 36 件（区間 1,527 バイト） | 14 |
| VEX `vmovdqa` 256 | 32・`0xfb4c43`〜`0x138483b` | 32・`0xe743`〜`0x2721b` | 16 件（区間 1,163 バイト） | 11 |
| VEX `vmovntdq` 256 | 32・`0xfb4d73`〜`0x13848fb` | 32・`0xe873`〜`0x272db` | 16 件（区間 1,163 バイト） | 11 |

- 両 PE の RVA は 1 件も重ならない（1,015 件と 127 件の全体で共有 0 件）。同じ組でも、HeartCore と kHs Filter はそれぞれ別の番地にある。
- 間隔が一致する先頭の連続区間では、区間内の命令バイトが違うのは 11〜14 バイトだけである。違いの中身（どの命令のどの位置か）は復号していない。ジャンプテーブル参照の変位によるという推定は未検証である。
- 両 PE の同じ組に、ほぼ同一の 256 ビットの命令列が入っていることは、この照合で示された。PE にはシンボルがないため、どのライブラリ由来かは特定していない。

### VEX 照合の再現

`ss-wasmgen` の標準出力と標準エラーを `wasmgen-core.log`・`wasmgen-filter.log` に保存したあと、次の内容を `.tmp-heartcore-lift/vex-identity.mjs` として保存し、実行する。

```sh
node .tmp-heartcore-lift/vex-identity.mjs \
  .tmp-heartcore-lift/wasmgen-core.log .tmp-heartcore-lift/heartcore-rebased.core_64 \
  .tmp-heartcore-lift/wasmgen-filter.log .tmp-heartcore-lift/filter-rebased.vst3_64
```

```js
import fs from 'node:fs';

const [coreLog, coreBin, filterLog, filterBin] = process.argv.slice(2);
const IMAGE_BASE = 0x50000000;
const COMBOS = ['VEX vmovdqu 256', 'VEX vmovdqa 256', 'VEX vmovntdq 256'];
const TAIL = 16;

function sites(log) {
  const out = [];
  for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
    const m = /^trapped_vex_site (0x[0-9a-f]+) (VEX|EVEX) (.*?)\s*$/.exec(line);
    if (m) out.push({ rva: Number(m[1]) - IMAGE_BASE, key: `${m[2]} ${m[3]}` });
  }
  return out;
}

function fileOffset(buf, rva) {
  const pe = buf.readUInt32LE(0x3c);
  const n = buf.readUInt16LE(pe + 6);
  const s0 = pe + 24 + buf.readUInt16LE(pe + 20);
  for (let i = 0; i < n; i++) {
    const o = s0 + 40 * i;
    const va = buf.readUInt32LE(o + 12);
    const size = Math.max(buf.readUInt32LE(o + 8), buf.readUInt32LE(o + 16));
    if (rva >= va && rva < va + size) return buf.readUInt32LE(o + 20) + (rva - va);
  }
  throw new Error(`rva ${rva.toString(16)} is in no section`);
}

const coreAll = sites(coreLog);
const filterAll = sites(filterLog);
const coreSet = new Set(coreAll.map((s) => s.rva));
const shared = filterAll.filter((s) => coreSet.has(s.rva)).length;
console.log(`sites: HeartCore ${coreAll.length}, kHs Filter ${filterAll.length}, RVAs shared between PEs ${shared}`);

const coreBuf = fs.readFileSync(coreBin);
const filterBuf = fs.readFileSync(filterBin);
for (const key of COMBOS) {
  const a = coreAll.filter((s) => s.key === key).map((s) => s.rva).sort((x, y) => x - y);
  const b = filterAll.filter((s) => s.key === key).map((s) => s.rva).sort((x, y) => x - y);
  const fmt = (r) => `${r.length} sites, RVA ${a.length ? '0x' + r[0].toString(16) : '-'}..0x${r.length ? r[r.length - 1].toString(16) : '-'}`;
  let k = 0;
  while (k < Math.min(a.length, b.length)) {
    if (k >= 1 && a[k] - a[k - 1] !== b[k] - b[k - 1]) break;
    k++;
  }
  const spanA = k ? a[k - 1] + TAIL - a[0] : 0;
  const spanB = k ? b[k - 1] + TAIL - b[0] : 0;
  let diff = -1;
  if (k && spanA === spanB) {
    const oa = fileOffset(coreBuf, a[0]);
    const ob = fileOffset(filterBuf, b[0]);
    diff = 0;
    for (let i = 0; i < spanA; i++) if (coreBuf[oa + i] !== filterBuf[ob + i]) diff++;
  }
  console.log(`${key}: HeartCore ${fmt(a)}; kHs Filter ${fmt(b)}; leading run ${k} sites, span ${spanA} bytes (A) / ${spanB} bytes (B), differing bytes ${diff}`);
}
```

## 対象外・後続作業

- 承認済みの名前付き停止の一覧は上の「名前付き停止の一覧」を参照。`SHCreateStdEnumFmtEtc`・`DialogBoxIndirectParamW`・`LoadStringA` は、`#2893` の統合 E2E で実呼び出しが観測されてから実装する。
- 既存の停止（`SleepConditionVariableSRW`・`GetModuleHandleExW` など）の一覧化。本書の対象外。
- `MapDialogRect` の `hDlg` の検査。
- 元の PE（ImageBase `0x180000000`）の lift。`ss-wasmgen` の 4 GiB 検査（`lift/crates/ss-wasmgen/src/lib.rs` の 1280〜1281 行）の解消が要る。これは codegen の番地計算の変更で、`ss-wasmgen` と `ss-build` の両方に及ぶ。PM の分解では独立した作業として切り出すこと。
- 単体 lift の変換率（HeartCore 12.95%）を上げること。主因は `calls a function that is not supported` と XMM 関連の制約で、`ss-wasmgen` 側の作業である。
- `gen-tables` / `hybrid` 経路で `--extra-imports` を配線し、import の解決を lift と同時に検証すること。
- `wasm-ld` によるリンク、`plugin-run`、Fruity Wrapper 経由の E2E。Issue の Non-Goals どおり後続。
- 測定の run ID と CI artifact の保存。作業者の環境から取得できないため、承認者が CI で再測定して記録する。
