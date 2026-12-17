# HeartCore.core_64（Kilohearts 共有コア）

## 状態
- 完了（段 A）: 共有コアの取り出し・照合・lift・V8 インスタンス化（`ss-build external`。作り直したバイナリで実行したときに限る）。
- 未完了（段 B）: LoadLibrary の名前解決、realmod 登録、エンジンへのバンドル、仮想ボリュームへの配置、名前付き import の応答。段 A だけでは Issue #1753 の作業 1〜3 を満たさない。
- 段 A の再確認（2026-12-17、HEAD `c972f864`、`origin/main` `cde8a0c1` の上で、`ss-pe`・`ss-wasmgen`・`ss-build` を `cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-pe -p ss-wasmgen -p ss-build` で作り直したあと）: `lift/target/release/ss-build external` は終了コード 0 で、`shared-core:` 行（76642304 B・SHA-256 `d55ce8b4…441e`・ImageBase `0x180000000`・SizeOfImage `0x625c000`）と `wasm-compile:` 行（167 個の stub import でインスタンス化）を出した（実行 40 秒）。取り出した核の SHA-256 は `inputs/external-plugins.tsv` の HeartCore 行と一致した。キャッシュから復元された古い `ss-build` は `shared-core` の文字列を含まず（`grep -a` 0 件）、作り直しなしの 0 終了は検査の証拠にならない。段 B の未了は変わらない。過去の再確認（2026-12-16 以前を含む）も同じ結果だった。同日の HEAD `9a888866`（`origin/main` `81db78b2` の後の PR ブランチ）でも、`ss-pe`・`ss-wasmgen`・`ss-build` を作り直したあと `lift/target/release/ss-build external` が終了コード 0 で、`shared-core:` 行と `wasm-compile:` 行（167 個の stub import）を出した（33 秒）。同日の HEAD `8a59150d`（基準 `81db78b2`）でも、`ss-pe`・`ss-wasmgen`・`ss-build` を作り直したあと `ss-build external` が終了コード 0 で、`shared-core:` 行（76642304 B・SHA-256 `d55ce8b4…441e`）と `wasm-compile:` 行（167 個の stub import）を出した。同じ HEAD で `cargo fmt --check`（`lift` と `ss-interp`）、`cargo test --locked -p ss-build -p ss-wasmgen`、`node --test lift/harness/vst/shared-core.test.mjs` も通った。段 B の未了は変わらない。
- 段の分け方: 段 B は別 Issue へ分けるのが妥当である。どちらの段に #1753 を縮めるかは PM が決める。
- 段 A の PR を単独でマージすると Issue #1753 が閉じられる。PR 本文の `Closes #N`（`tools/harness-v2/format-pr-body.sh` 10 行目）と件名の `(Closes #N)`（`.github/workflows/agent-v2.yml` 268 行）は製品の差分からは外せない。部分 Issue 向けの抑止はハーネス側の変更（未実装 5）。

Kilohearts 系の VST3 は、共有コア `HeartCore.core_64`（76642304 B）を LoadLibrary で開く。この文書は、共有コアを取り出して lift する部分（完了）と、まだ無い部分（未実装）を分けて示す。

## 取り出しと lift（`ss-build external`）
- zip は `lift/out-app/external-extra/kilohearts/Kilohearts Offline Installer.zip`（`ci/external-extra.tsv` の group `kilohearts`）。
- `lift/harness/vst/shared-core.mjs` が zip → `payload.dat` → `windows.zip/1ccb1df8c8f10745` → `HeartCore.core_64` の 2 段を 7z で展開して取り出す。大きさと SHA-256 を `inputs/external-plugins.tsv` の HeartCore 行と照合し、一致しなければ何も書かない。import DLL の一覧も同じ行と照合する。
- 既に照合に合う核があれば取り出し直さない。
- `ss-pe rebase` で ImageBase を `0x180000000` から `0x40000000` へ移す（ss-wasmgen は 4 GiB を超える code を扱えない）。続けて `ss-wasmgen --pdata` で 1 モジュールに lift し、`lift/harness/vst/wasm-compile.mjs` が V8 でコンパイルし、スタブの import でインスタンス化まで通す。
- 間接呼び出し表が V8 の上限（10,000,000 要素）を超えるため、`lift/crates/ss-wasmgen/src/lib.rs` の `indirect_table_shift` が添字を縮める（共有コアのテキスト範囲は 20,576,428 B で、shift 2）。型付き間接呼び出し（`hybrid_dispatch`・`typed_cfg`）のあるモジュールは縮めず、shift 0 のまま。
- shift 0 のモジュール（これまで V8 が受理したすべてのモジュール）の出力は変わらない設計である。`text_shift == 0` のとき `unal_slot` も `slot_of_offset_body` も追加しない。shift 0 の出力不変は、`lift/out-app/host-extra` の Fruity 系 4 件（Effector・Fruity Center・Fruity Filter・Gross Beat）でのみバイト単位に確かめた。全モジュールの一致は確かめていない。製品全体の P1・P2・P3 への影響は perf-gate に依る。
- 結果は `lift/out-app/external-extra/kilohearts/HeartCore.core_64.wasm` に置く。バンドルには入れない（未実装 1）。

## 受け入れ（`ss-build external`）の検査範囲
- Issue 本文が `Kilohearts`・`HeartCore` を含む作業では、kilohearts グループが復元され、検査が走る。出力に `shared-core:` 行と `wasm-compile:` 行が出る。
- zip も kilohearts グループも無い実行は、何も検査せず成功する（`shared_core_without_zip`）。エンジンビルドの `ss-build external`（`tools/harness-v2/run-engine-assets.sh` の `ext_hit` が偽のとき 265 行）も同じ経路を通るが、そこには zip が無い。`.github/workflows/engine-build.yml` の `setup-external-extra`（173 行）は、`merge_group` 以外で kilohearts グループを復元または取り出したあと、最後の `rm -rf lift/out-app/external-extra` で消す。`merge_group` では復元と取り出しの手順自体が飛ぶため、フォルダは作られない（2026-12-16 の読解。ランナーでの観測はしていない）。エンジン側の呼び出しを分けるのはハーネス側の変更（未実装 5）。
- 受け入れの証拠に使えるのは `shared-core:` と `wasm-compile:` の 2 行だけである。終了コードだけでは、核が lift されたことを示せない。
- 2026-12-16 HEAD `ecef496f`、作り直し後の実測: `shared-core:` 行は 76642304 B・SHA-256 `d55ce8b4c0ad7ebedf1a4a1f74443a91d255596be887a514e54269ec8751441e`（ImageBase `0x180000000`、SizeOfImage `0x625c000`）を報告し、`wasm-compile:` 行は 167 個の stub import でのコンパイルとインスタンス化の成功を報告した（終了コード 0）。同じ HEAD で `cargo fmt --check`（`lift` と `ss-interp`）、`cargo test -p ss-build -p ss-wasmgen`、`node --test lift/harness/vst/shared-core.test.mjs` も通った。

## ビルド前提
- `lift/crates/` を変えたら、次で `ss-pe`・`ss-wasmgen`・`ss-build` を作り直してから `lift/target/release/ss-build external` を実行する。
  - `cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-pe -p ss-wasmgen -p ss-build`
- `-p ss-build` だけでは `ss-pe`・`ss-wasmgen` は作られない。共有コアの検査は `rebase` と `ss-wasmgen` を呼ぶため、無いと `require_tool` が案内して失敗する。
- 作り直していない古い `ss-build` は `HeartCore` の検査を含まないため、共有コアの検査は行われないまま終了コード 0 で終わる。古いバイナリの 0 終了は、共有コアの検査の証拠にならない。
- 2026-12-16 の実測（HEAD `ecef496f`）: 作業開始時の `lift/target/release/ss-build` は `shared-core` の文字列を含まず、`ss-build external` は `shared-core:` 行も `wasm-compile:` 行も出さずに終了コード 0 で終わった。作り直した後（`cargo build` 10 秒）は両行が出た。
- 原因: `.github/workflows/agent-v2.yml` の `restore-engine-worker`（104 行）は `origin/main` の作業ツリーで `cargo build` する（`.github/actions/restore-engine-worker/action.yml` 119 行）。その後、同じ workflow の 119 行が `tools/harness-v2/prepare-worker-branch.sh` を呼んで PR ブランチを取り込むが、この helper は `cargo` も `lift/target` も呼ばないため、再ビルドは起きない。PR ブランチの `lift/crates/` が `origin/main` と違うと、作業者が見る `ss-*` は古いままになる。
- 作業者の手順: `git diff --name-only origin/main -- lift/crates` が空でないときは、上のビルドを必ず行ってから受け入れを実行する。`prebuilt を直接使う` 指示は、この差分が空のときに限る。

## shim 側の読み込み規約（逆アセンブルで確認）
対象は `Carve EQ.vst3_64`（`windows.zip/1ccb1df8c8f10745` の中、247296 B、ImageBase `0x180000000`）である。他の `.vst3_64`（`kHs ...` など）は読んでいない。
- 共有コアを開く関数は VA `0x1800010e0` から始まる。`LoadLibraryW` は import 表の IAT 位置 `0x180028000` で呼ばれる（呼び出し位置 `0x180001895`）。
- 候補のパスは、ディレクトリ部分（後述）に `/HeartCore` を続けて、次のどちらかを付けたものである。
  - `.core_64`（UTF-16 リテラル、VA `0x180028466`）
  - `_d.core_64`（UTF-16 リテラル、VA `0x18002847c`）
  関数は両方の候補を組み立て、`0x18000ff10` の判定で一方を選ぶ（呼び出しは VA `0x180001708` と `0x180001740` の 2 箇所）。`0x18000ff10` は `jmp 0x18000f784` だけの入口で、判定の中身（`0x18000f784`）と選択の条件は未解読である。旧記述「`0x18000ff10` が `GetSystemTimeAsFileTime` を呼ぶ」は誤りだった。IAT `0x180028058` を呼ぶのは別の関数 `0x18000ff18` で、その IAT 名は未確認である。
- 基底の名前は定数 `HeartCore` である（ASCII、VA `0x180029378`）。`0x1800010e0` は VA `0x180029388` のポインタ（値 `0x180029378`、この slot を読むのは `0x180001111` の 1 箇所だけ）を読み、バイト列を UTF-16 へ広げる（`0x180001270` の loop）。
- 組み立ての読み取り（2026-12-17、`Carve EQ.vst3_64` の逆アセンブル。SHA-256 `3df9eefe…` は TSV の行と一致。読解のみで、実行による確認はしていない）: 区切りの `/` は UTF-16 リテラル VA `0x180028478` である。`0x180003c10` が `[rbp-0x50]` に作る文字列（ディレクトリ部分。中身は未確定）に `/` を `0x1800035b0` で連結し、続けて広げた `HeartCore`（9 文字）を連結する（`0x180001331` 以降）。接尾辞は `.core_64`（`0x180028466`、8 文字）と `_d.core_64`（`0x18002847c`）のどちらかで、選ぶ条件は判定 `0x18000ff10` の結果に依る（判定の中身は未解読）。
- ディレクトリ部分の出どころ（解読済み、2026-12-17、`Carve EQ.vst3_64` の `objdump -d` による読解。実行による確認はしていない）: `0x180003c10`（呼び出し位置 `0x1800012d3`）が `FOLDERID_ProgramData`（GUID `{62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}`、VA `0x180033050`）を引数に、thunk `0x1800262e6`（`jmp` 先は IAT `0x180028328`）を経由して `SHELL32.dll!SHGetKnownFolderPath` を呼ぶ。結果は `ole32.dll!CoTaskMemFree`（IAT `0x180028348`）で解放する。続けて VA `0x180029337` の ASCII `Kilohearts` を UTF-16 へ広げて連結し、`/`（VA `0x180028478`、連結は `0x180003dd8`〜`0x180003e1b`）を付ける。区切り文字の細部（`ProgramData` と `Kilohearts` の間）は未確認である。`0x1800010e0` は ASCII の `HeartCore` を変換ループ（`0x180001270`）で UTF-16 に広げ、`0x180003c10` の結果へ `/`（`0x1800012d8`）と続けて連結する。`GetModuleFileNameW`（`0x180012828`）はこの候補の組み立てに使われない。ランタイムは `ProgramData` を `C:\ProgramData` へ写像済みである（`lift/runtime/ss_env.c` 170 行・718〜720 行、決定 0126）。`SHGetKnownFolderPath` の import も `lift/harness/vst/imports-vst.txt` 16 行にある。したがって候補パスは `C:\ProgramData` の下の `Kilohearts/HeartCore.core_64`（または `Kilohearts/HeartCore_d.core_64`）である。
- 候補の選択（一部解読）: `0x1800010e0` は `0x180001708` と `0x180001740` で `0x18000ff10`（`jmp 0x18000f784`）を呼び、各候補を存在確認する。`0x18000f784` はファイルを `FILE_READ_ATTRIBUTES`（`rdx = 0x80`）・`OPEN_EXISTING`（`0x3`）・`FILE_FLAG_BACKUP_SEMANTICS`（`0x2000000`）で開く呼び出し（IAT `0x180028168`、名前は未確認。`CreateFileW` と推定）で、戻り値に応じて識別情報を `[rbp-0x30]` へ書く。2 候補が両方ある場合の選択（`0x180001740` 以降の比較）は未解読である。
- 読み込みの後、`GetProcAddress(h, "VSTPluginMain")`（VA `0x180028492`）を呼び、関数を引数 0 で呼んで戻り値が `0x6b4873` と等しいことを確かめる（VA `0x1800018c0` 付近）。等しくなければ読み込みを取り消す。
- 含意: 段 B の名前解決では、仮想ボリューム上のディレクトリと候補 2 つ（`HeartCore.core_64`・`HeartCore_d.core_64`）の両方を realmod の名前表と配置に入れる必要がある。どちらが選ばれるかは、2 候補が両方あるときの比較（`0x180001740` 以降）を解読するまで決められない。

## 作業 1 の残件（段 B）
LoadLibrary が共有コアを実モジュールとして開くには、次の 3 つが揃う必要がある。3 つとも未実装である（HEAD `ecef496f` で 2026-12-16 に再確認。行番号は `f600598d` 時点と一致）。
- 名前の表: `lift/runtime/ss_realmod.c` 97 行の `ss_realmod_path_table` は weak の既定値（空）のまま。実際の表は `lift/crates/ss-wasmgen/src/gen_tables.rs` 468 行の `realmod` が生成し、path 表は 479 行以降で出す。
- 仮想ボリュームのファイル: `lift/runtime/ss_load.c` 341 行の `load_with_path` は、名前が表に一致しても 371 行の `volume_file` が偽なら `not_found` で止まり、真のときだけ `ss_realmod_load` へ進む。
- 実モジュールの登録: `lift/crates/ss-build/src/main.rs` 1984 行の `EXTRA_GROUPS` は `["massive-xl", "small"]` で `kilohearts` を含まない。`lift/crates/ss-build/src/plugins.rs` 448 行（`valid_key`）と 457 行（`validate`）は小文字の key と `.dll` 終端を要求し、`HeartCore.core_64` はそのままでは通らない。635 行（`assign_bases`）は行を足すと後続の base を動かす。
- 名前表の生成経路（読解、2026-12-17、HEAD `f4eca89f`。実行での確認はしていない）: `plugins.rs` の `Dll`（`key` は `.dll` 終端が必要）→ 740 行 `module_row`（`modules.tsv` の 1 行。末尾列が path suffix）→ `gen-tables` の `lift/crates/ss-wasmgen/src/gen_tables.rs` 468 行 `realmod`（path 表は 479 行以降）→ `ss_realmod_path_table`（`lift/runtime/ss_realmod.c` 97 行の weak 表を置き換える）。`HeartCore.core_64` は `.dll` で終わらないので、この経路に載せるには key 規則（`validate`）の扱いを決める必要がある。
- 配置の経路（読解）: `ss_load.c` 341 行の `load_with_path` は、名前表に一致しても 371 行の `volume_file` が偽なら `not_found` で止まる。仮想ボリュームへの配置は `lift/harness/vfs_seed.h` 58 行の `@lazy-file:` 行（#1345）が既存の手段である。ただし `inputs/external-plugins.tsv` の HeartCore 行は `extracted/…/windows/` の PE パスを持つだけである。候補の配置先は上の解読により `C:\ProgramData\Kilohearts\` の下（`HeartCore.core_64`・`HeartCore_d.core_64`）と決まる。`lift/harness/vst/vfs-seed-vst.tsv` が持つのは `C:\ProgramData\` のディレクトリ行（5 行目）だけで、ファイルの行は無い。

## 検査されていない点
- `slot_of_offset_body`（間接呼び出しの添字を返す生成関数）の実行時の対応（aligned・unaligned・範囲外の `unreachable`）は、テスト `slot_of_offset_body_maps_aligned_and_unaligned_offsets_and_traps_elsewhere` が、この関数が使う命令の部分集合だけを解釈する `run_offset_body` で確かめる。V8 上の実行は確かめていない。`wasm-compile.mjs` が確かめるのは型とインスタンス化だけである。
- 共有コアは型付き経路を持たないモジュールとして shift 2 の表を使う（`ss-build external` は `hybrid_dispatch` を渡さない）。`ss-build external` の出力では `indirect_violations` 1334 件（揮発性レジスタを跨ぐ値を持つ関数）を計数するだけで除外していない。
- lift の関数カバレッジは低い（`functions_ok` 9369 / 111011）。未対応の関数（`calls a function that is not supported` など）は実行時に止まりうる（未実装 4）。
- 共有コアを製品に載せた場合の P2・P3 への影響は未計測。`slot_of_offset_body` は未整列関数ごとに比較を並べるため、shift > 0 のモジュールの間接呼び出しのコストは計測が要る。製品からは現在使われていない。
- shift > 0 と `lift/crates/ss-wasmgen/src/xmod.wat` の関係: `xmod.wat` の `$plugins` への `call_indirect` は添字に `va` ではなくページ写像の slot（`(slot) - 1`）を使うため、`va - text_lo` を縮める `indirect_table_shift` の影響を受けない。shift は各モジュールの内部の表だけに効く。C 側（`lift/runtime/`）が shift > 0 の添字を仮定しないことは、ソースの読解で確かめた。C からゲスト関数を呼ぶ経路は `lift/runtime/ss_callback.c` の `ss_call_guest_args` → `ss_dispatch(va)` で、VA 順の `ss_dispatch_table` を引き、`va - text_lo` から添字を作らない。未確認: V8 上の実行で確かめてはいない。製品は `ss-build` の `EXTRA_GROUPS` に `kilohearts` を含めないため、このモジュールを読まない。バンドルに入れる前（未実装 1）に、この読解の結論を実行で確かめる。

## 未実装（依存の順）
依存の順は 1 → 2 → 3 → 4 → 5 とする。Issue #1753 の作業 1（shim が HeartCore.core_64 を LoadLibrary で開く経路）は 1〜3 が要るため完了していない。

1. バンドル: `lift/crates/ss-build/src/main.rs` の `EXTRA_GROUPS` は `["massive-xl", "small"]` で、`kilohearts` を含まない。共有コアを製品へ入れる前に P1 への影響を計測する。
2. 名前解決と realmod 登録（1 の後）: `lift/runtime/ss_realmod.c` の `ss_realmod_path_table` の weak 既定値は空。表は `lift/crates/ss-wasmgen/src/gen_tables.rs` が生成する。`lift/crates/ss-build/src/plugins.rs` の key 規則は `HeartCore.core_64` をそのままでは通さない。仮想ボリュームに候補の名前（上の「shim 側の読み込み規約」）で置く配信方式を決める必要がある。`lift/harness/seeds/` と `lift/harness/vst/vfs-seed-vst.tsv` に `HeartCore`・`Kilohearts` の行は無い。既存の配信経路は `@lazy-file:` 行（`lift/harness/vfs_seed.h` 58 行の `VS_LAZYFILE_PREFIX`、#1345）。`plugins.rs` の `assign_bases`（635 行）は行を足すと後続の base と lift 結果を動かす。
3. 名前付き import の応答: `lift/harness/vst/win32-resp.txt`・`lift/harness/seeds/ship6-imports.txt`・`lift/harness/seeds/wrp1-imports.txt` のいずれにも（DLL 名, API 名）が無い名前付き import が 87 件、序数 import が 25 件残る。内訳は下の「名前付き import の未応答」を参照。応答表には、まだ何も足していない（足すと lift の出力が変わり、読み込みの実行確認が要る）。
4. 検査の補強: V8 上での実行で、`slot_of_offset_body` の対応と lift した関数の実行を確かめる。
5. ハーネス側の変更（製品 PR からは変えられない）: `shared-core.test.mjs` と `ss-wasmgen` の単体テストを CI のゲートへ入れる（現在どのゲートにも入っていない）。`external` を zip 欠落で失敗させずに済むよう、エンジン側の呼び出しを分ける。部分 Issue 向けに PR 本文と件名の `Closes #N` を抑止する。作業者の取り込み後（`prepare-worker-branch.sh` の後）に `ss-*` を作り直す（上の「原因」を参照）。

## 名前付き import の未応答（作業 3 の入力、2026-12-17 計測、HEAD `9b5231e0`）
`HeartCore.core_64` の import ディレクトリを PE から直接読んだ結果（名前付き 379 件、序数 25 件、17 DLL）。照合は（DLL 名, API 名）の一致で、`win32-resp.txt`・`ship6-imports.txt`・`wrp1-imports.txt` の 3 表を対象にした。名前付き 292 件は一致し、下の 87 件は一致しなかった。序数 25 件（`ws2_32.dll` 23、`shell32.dll` 1、`oleaut32.dll` 1）は名前が無いため照合していない。
```
advapi32.dll: AllocateAndInitializeSid CryptAcquireContextW CryptCreateHash CryptDestroyHash CryptGenRandom CryptGetHashParam CryptHashData CryptReleaseContext GetNamedSecurityInfoW RegGetValueW RegQueryValueExA SetEntriesInAclW SetNamedSecurityInfoW
comdlg32.dll: GetOpenFileNameW GetSaveFileNameW
kernel32.dll: ActivateActCtx AreFileApisANSI CopyFileExW CreateActCtxW CreateDirectoryExW CreateEventA CreateFileMappingA CreateSemaphoreA CreateWaitableTimerA DeactivateActCtx DeviceIoControl EnumSystemLocalesA FoldStringW FormatMessageA FreeLibraryAndExitThread GetCurrencyFormatW GetEnvironmentVariableA GetFinalPathNameByHandleW GetOverlappedResult GetStringTypeExA GetTimeFormatW InitializeConditionVariable MoveFileExW NormalizeString OpenEventA PeekNamedPipe ReleaseActCtx RtlUnwind SetWaitableTimer SleepConditionVariableCS SleepEx TryAcquireSRWLockExclusive WaitForSingleObjectEx WaitNamedPipeA
ole32.dll: CoCreateGuid
shell32.dll: SHBrowseForFolderW
user32.dll: DialogBoxIndirectParamW EndDialog GetDialogBaseUnits GetDlgItem GetWindowLongW LoadStringA MapDialogRect SetRectEmpty TrackMouseEvent
crypt32.dll: CertAddCertificateContextToStore CertCreateCertificateChainEngine CertEnumCertificatesInStore CertFindExtension CertFreeCertificateChain CertFreeCertificateChainEngine CertGetCertificateChain CertOpenStore CryptDecodeObjectEx CryptStringToBinaryW PFXImportCertStore
ws2_32.dll: WSACloseEvent WSAIoctl freeaddrinfo getaddrinfo inet_ntop inet_pton
psapi.dll: EnumProcessModules GetModuleInformation
setupapi.dll: SetupDiDestroyDeviceInfoList SetupDiEnumDeviceInfo SetupDiEnumDeviceInterfaces SetupDiGetClassDevsW SetupDiGetDeviceInstanceIdA SetupDiGetDeviceInterfaceDetailA SetupDiGetDeviceRegistryPropertyW
bcrypt.dll: BCryptGenRandom
```
（この照合は一時的な読み取りで行い、リポジトリには残していない。再現は PE の import ディレクトリを読む同じ手順で行える。）
