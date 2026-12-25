# Maximus_x64.dll の分岐（Issue #3114、#3085 の前提）

状態: 未完了（PR は `Refs #3114`。`Closes` にしない）。GetLastError の分岐の原因を静的に特定し、`lift/runtime/ss_vfs.c` を修正して C ハーネスの回帰テストを入れた。実 DLL の実行による実測は行っていない。ExitProcess(0) 停止が消えるかは未確認。

対象 DLL: `lift/out-app/host-extra/resources/Plugins/Fruity/Effects/Maximus/Maximus_x64.dll`（sha256 `4524c1bd81b153b312ed10d44ce4eba9646e585d690860744268fcf04e5edfdb`、ImageBase `0x400000`）

## 0. 確認の区分

- 静的確認: この作業で `objdump -d --no-show-raw-insn` により DLL を逆アセンブルして確認した。
- ログ引用: 過去試行の Actions ログに記録された値。本作業では再実行していない。
- C ハーネス: `lift/runtime/ss_vfs.c` と `lift/crates/ss-build/tests/c_runtime_fixes.rs` の結果。DLL の実行結果ではない。
- 推定: 静的確認から導いたが、直接は見ていない内容。
- 未確認: 実 DLL の実行、Windows 本体の挙動。

## 1. GetLastError の分岐（静的確認）

再現コマンド（リポジトリのルートで実行）:

```
objdump -d --no-show-raw-insn lift/out-app/host-extra/resources/Plugins/Fruity/Effects/Maximus/Maximus_x64.dll --start-address=0x5bb0c0 --stop-address=0x5bb140
```

```
5bb0dc:  xor    %ecx,%ecx             ; hModule = NULL
5bb0de:  lea    0x4e(%rbp),%rdx       ; lpFilename
5bb0e2:  mov    $0x208,%r8d           ; nSize
5bb0e8:  call   0x421cc0              ; GetModuleFileNameW（thunk）
5bb0ed:  call   0x421c70              ; GetLastError（thunk）
5bb0f2:  test   %eax,%eax
5bb0f4:  jne    0x5bb126              ; 非 0 は失敗側
5bb0f6:  ...                          ; 成功側: 0x413a80 → 0x439930（用途は未確認）→ 0x8cbdf0 へ格納 → 0x4125c0
```

- 分岐を決めるのは GetLastError の戻り値だけである。GetModuleFileNameW の戻り値は使われない。
- `0x5bb0c0` の先頭で `0x8cbdf0` が非 0 なら、GetModuleFileNameW を呼ばずに `0x4125c0` へ進む。
- 失敗側 `0x5bb126` は、まだ NULL の `0x8cbdf0` を `0x4125c0` に渡す。`0x4125c0` は rdx が NULL のとき `0x412610` へ分岐し、格納先へ NULL（空の文字列）を代入する（静的確認。Delphi 系の文字列代入に見える）。よって失敗側では、モジュールのディレクトリが空のまま残る。
- ログ引用: 失敗側へ進んだ実行で、GetLastError の直前 5 件（古い順）は `0x43904a`（値 2）、`0x5bb0f2`（値 2）、`0x43904a`（値 2）×3 だった。`0x5bb0f2` は GetLastError が 2（ERROR_FILE_NOT_FOUND）を返した分岐点である。
- 静的確認: `0x43904a` は `0x438fa0` の存在確認（GetFileAttributesW。ファイルが無いと 2 を返す）の戻り番地である。

## 2. 原因の仮説と根拠

仮説（推定）: 存在確認の GetFileAttributesW が残した ERROR_FILE_NOT_FOUND（2）を、runtime の GetModuleFileNameW が消さない。そのため `0x5bb0f4` が失敗側へ進み、モジュールのディレクトリ（`0x8cbdf0`）が空のままになる。後続の存在確認は空のディレクトリを基準にして外れ、以後の停止経路へつながる。

根拠:

- 分岐は GetLastError の値だけで決まる（静的確認）。
- ログ引用で、GetModuleFileNameW の直後の GetLastError が 2 だった。
- `lift/runtime/ss_vfs.c` の GetModuleFileNameW と GetModuleFileNameA は、パスを全部コピーできた場合に最終エラーを変えていなかった（修正前の実コードで確認）。
- DLL は成功側を通る前提で書かれている（推定）。Windows でこの分岐が常に失敗側に入るなら、プラグインは動かないはずである。これは Windows 本体の挙動を直接確認したものではない。

## 3. 修正と回帰テスト

- `lift/runtime/ss_vfs.c`: `ss_imp_GetModuleFileNameW` と `ss_imp_GetModuleFileNameA` の「パスを全部コピーできた」分岐で `ss_set_last_error(0)` を呼ぶ。nSize 0 と切り詰め（ERROR_INSUFFICIENT_BUFFER）は従来どおり。
- 0 を返すという契約は Wine の `dlls/kernelbase/loader.c` を根拠とする仮定である。Windows では確認していない。
- 回帰テスト: `vfs_module_file_name_clears_the_stale_last_error_of_a_failed_file_check`（`lift/crates/ss-build/tests/c_runtime_fixes.rs`）。存在しないパスの GetFileAttributesW が 2 を残したあと、W と A がどちらも成功して 0 を返すことを確認する。
- 確認（本作業で実施）:
  - 修正の 2 行を外すと、テストは `g_last_err == 0u` で失敗する（W の検査で止まる）。
  - 修正を入れると通る。
  - `c_runtime_fixes` の全件（197 件）も通る。

## 4. 修正前の観測（分岐の条件）

- 修正前に一時 fprintf で観測したものではない（本作業では実 DLL を実行していない）。分岐の条件は 1 節の静的確認と、2 節のログ引用による。
- 停止行（ログ引用、一時 fprintf の出力）: `pc=852645 ... err=0 last=0`。`0x852645` は `0x41c740`（本体）の戻り番地である（静的確認）。`err` と `last` の意味は一時 fprintf の定義に依るため、この文書では解釈しない。
- 本作業では fprintf を一時的にも入れていない。差分に観測用のコードは残っていない。

## 5. 停止経路（静的確認）

- `0x8525f0` は DLL のエントリ（PE の AddressOfEntryPoint）。引数は rcx・edx・r8 で、DllMain の形と一致する。
- `0x8525f0` は `0x411930` を呼ぶ。`0x411930` は `0x411850` の thunk で、保存の処理を行い `xor %eax,%eax; ret` で 0 を返す（静的確認）。後で `0x4118c0`（復元）が値を戻すと、再入で `0x852654` へ進み、格納値を返す。
- 初回の戻り値 0 は保存処理の通常の戻りである。前版の「初回の 0 は必ず停止側へ進む」という記述は、静的確認で裏付けられないため取り消す。
- `eax == 0` の経路は、`0x852640` で本体 `0x41c740` を呼ぶ。`0x41c740` が通常に戻ると `0x852645` → `0x85264f` → `0x411a80`（終了処理）へ進む（静的確認）。
- `0x41c740` が通常に戻る条件（本体内の分岐）は未特定である。失敗側で空になったディレクトリが、どの分岐で通常の戻りに至るかも未確認である。
- `IsTouchWindow` の文字列は DLL 内に無い（静的確認）。過去ログの GetProcAddress が停止の原因だという根拠は無いため、この修正の対象にしない。

## 6. 残課題（#3114 を閉じる条件）

- 未実施: 一時 fprintf による実 DLL の実測。実行には #3085 の配線と変換済み wasm が要る。Actions の Build Engine と Tier-1 E2E で行う必要がある。
- 未確認: 修正後に `0x5bb0f2` の GetLastError が 0 を返し、`0x8cbdf0` が設定されるか。
- 未確認: 修正後に `0x852645` の停止が消えるか。消えない場合は、次に存在確認の結果（`0x438fa0` の戻り値と、GetFileAttributesW に渡ったパス）と `0x41c740` の戻り条件を調べる。
- 未確認: Windows で成功した GetModuleFileNameW の後の GetLastError が 0 か（2 節の仮定）。
- 次の一回で取る観測: `ss_imp_ExitProcess` の停止行には、既に直前 4 件の GetLastError の戻り値と戻り番地が出る（`lift/runtime/ss_imports.c`、Issue #3192）。これで停止直前の存在確認の結果が読める。
- PR とコミットの `Closes #3114`: `tools/harness/worker/open-pr.sh`（コミット件名）と `tools/harness/format-pr-body.sh`（PR 本文）が自動で付ける。作業者からは変更できない保護パスである。根本原因が確定するまでは、マージ前に人間が `Refs #3114` へ直す必要がある。
- 対象外（変更していない）: `plugin.tsv`・`inputs/plugin-bases.tsv`・検証スクリプト。
