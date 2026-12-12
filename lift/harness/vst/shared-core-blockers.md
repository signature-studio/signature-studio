# HeartCore.core_64（Kilohearts 共有コア）の残る課題

Issue #1753 の作業 1（shim の LoadLibrary から共有コアを開けるようにする）は、この PR だけでは完了しない。この PR が果たすのは、共有コアを取り出し、lift して V8 でコンパイルと実体化まで通すところまでである。この PR をマージしても Issue #1753 の作業 1 は済まない。

## 現状（本ブランチの HEAD で確認）
- 受け入れ `lift/target/release/ss-build external` は終了コード 0 で通る。先に `cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-build -p ss-wasmgen -p ss-pe` を実行すること（本ブランチは `lift/crates/` を変えているため、既存の `ss-build` は使わない）。
- 確認の記録（4053244a の HEAD）: 上のビルドは 19.7 秒、受け入れは 35 秒で終了コード 0。`cargo test --locked -p ss-build` は全件通過（57・24・4・1 件）。`cargo fmt --check`（`lift` と `lift/crates/ss-interp`）と `spec/external-shared-core.test.mjs` も通過。`ss-pe pe-info` は import DLL 17・名前付き import 379・序数 import 25 を示す。
- 再確認（2b579571 の HEAD）: 上のビルドは 15.3 秒、受け入れは 38.6 秒で終了コード 0。`wasm-compile` は 167 件のスタブ import で通る。上の「lift の網羅率」の数値はこの実行の出力と一致する。
- 取り出し: `HeartCore.core_64` は 76642304 B、SHA-256 `d55ce8b4c0ad7ebedf1a4a1f74443a91d255596be887a514e54269ec8751441e`（`inputs/external-plugins.tsv` の HeartCore 行と一致）。
- `ss-pe pe-info`: import DLL 17 個、名前付き import 379 件、序数 import 25 件。
- lift: entries 111011、`functions_ok` 9369（約 8.4 %）。`import_call_sites` 0、distinct import 166。
- `tools/external-inputs/wasm-compile.mjs` が V8 でコンパイルとインスタンス化まで通す（167 個のスタブ import）。

## 済んでいること
- `ss-build external` が Kilohearts の zip から共有コアを取り出し、大きさと SHA-256 を `inputs/external-plugins.tsv` の HeartCore 行と照合する（`shared_core_imports_ok` は import DLL 一覧も照合する）。
- 取り出した共有コアを lift し、V8 でコンパイルとインスタンス化まで通す。

## 残る課題（現 HEAD の行番号）
1. 名前解決（LoadLibrary）: `lift/runtime/ss_load.c` の `load_by_name`（472 行〜）は、`ss_realmod_find`（496 行）、モジュール表（502〜509 行）、`ss_load_absent`（510〜515 行）、`api_set_load`（516 行）、`on_roster`（517 行）、`search_volume`（532 行）で名前を解決する。共有コアはどれにも登録されていない。
2. realmod 登録: `lift/crates/ss-build/src/plugins.rs:462` は realmod の key が `.dll` で終わることを要求し、`:488` はファイルを `.dll` か `.exe` に限る。`HeartCore.core_64` は登録できない。`:443` の `valid_key` も大文字の `H` を拒否するが、名前は `normalize` で小文字化されるため、この規則の主因は 462 行と 488 行である。
3. バンドル: `lift/crates/ss-build/src/main.rs:1908` の `EXTRA_GROUPS` は `["massive-xl", "small"]` で、`kilohearts` を含まない。`check_shared_core_lift` が作る `HeartCore.core_64.wasm` は、どのローダからも読まれない。`EXTRA_GROUPS` を読む箇所は 1931 行（`extract` の group 列挙）と 2236 行（テスト）。前回のレビューが挙げた 1688・1711・1905 行は現 HEAD の内容と一致しない。
4. ホスト境界の import: 名前付き import 379 件のうち 292 件は `lift/harness/vst/win32-resp.txt` か `lift/harness/seeds/ship6-imports.txt` に在る（照合は前回の手順による。本ブランチはこの両表を変えていない）。残り 87 件は両方に無く、`tools/external-inputs/wasm-compile.mjs:15` は全件を 0 を返すスタブに置き換える。これは link の検査であり、import の動作は確かめていない。
5. 序数 import 25 件（`.tmp-*` の一時スクリプトで PE の import ディレクトリを直接読んで確認。受け入れの経路には入れていない）。内訳は WS2_32.dll 23 件、OLEAUT32.dll 1 件、SHELL32.dll 1 件。序数と API 名は Wine の spec（dlls/ws2_32・oleaut32・shell32）による対応で、実機の Windows では照合していない。
   - WS2_32.dll: #1 accept, #2 bind, #3 closesocket, #4 connect, #5 getpeername, #6 getsockname, #7 getsockopt, #8 htonl, #9 htons, #10 ioctlsocket, #13 listen, #14 ntohl, #15 ntohs, #16 recv, #18 select, #19 send, #21 setsockopt, #23 socket, #111 WSAGetLastError, #112 WSASetLastError, #115 WSAStartup, #116 WSACleanup, #151 __WSAFDIsSet。応答表（`win32-resp.txt`）には WS2_32.dll の行が 1 件も無い。名前付き import の WS2_32.dll 6 件（上の表）と合わせて、Winsock は 29 件すべて未応答である。
   - OLEAUT32.dll #9 は `VariantClear`。`win32-resp.txt` の 179 行に名前での応答があるため、`ordinals-vst.txt` に同じ応答関数の行を足せば答えられる。ただし `ordinals-vst.txt` は plugin-worker のビルド（`lift/harness/web/mt1/plugin-worker/build.sh`）にも渡るため、他のプラグインの序数の挙動が変わる。その検証を伴うので、本ブランチでは行を足さない。
   - SHELL32.dll #74 は `SHCreateStdEnumFmtEtc`。応答表に無い。
   - `ordinals-vst.txt` には今 `d2d1.dll 1` の 1 行しか無く、この共有コアの序数 25 件は 1 件も答えられていない（`vst3a_unanswered` で番号のまま停止する）。

### 両表に無い import（87 件、DLL 別）
| DLL | 件数 | 例 |
|---|---|---|
| kernel32.dll | 34 | TryAcquireSRWLockExclusive, PeekNamedPipe, GetTimeFormatW, ActivateActCtx |
| crypt32.dll | 11 | CertGetCertificateChain, CertCreateCertificateChainEngine, CryptDecodeObjectEx |
| advapi32.dll | 13 | GetNamedSecurityInfoW, SetEntriesInAclW, RegGetValueW, RegQueryValueExA |
| user32.dll | 9 | TrackMouseEvent, GetWindowLongW, GetDlgItem, DialogBoxIndirectParamW |
| setupapi.dll | 7 | SetupDiEnumDeviceInterfaces, SetupDiGetDeviceInterfaceDetailA |
| ws2_32.dll | 6 | WSAIoctl, getaddrinfo, freeaddrinfo, inet_pton |
| comdlg32.dll | 2 | GetOpenFileNameW, GetSaveFileNameW |
| psapi.dll | 2 | EnumProcessModules, GetModuleInformation |
| ole32.dll | 1 | CoCreateGuid |
| shell32.dll | 1 | SHBrowseForFolderW |
| bcrypt.dll | 1 | BCryptGenRandom |

### lift の網羅率（拒否理由別、関数の数）
- 「呼び出す関数が未対応」57055、「XMM レジスタが関数の入口で生きている」35257、「アトミックな read-modify-write が C 経路に残る」8819、「FS/GS セグメント」268、「XMM レジスタが呼び出しをまたいで生きている」102、その他。
- 共有コアを実際に動かすには、ロード経路の配線に加えて lifter の対応範囲の拡張が要る。

### 空振りの受け入れ（課題 F）
- `ss-build external` は、古いバイナリでは共有コアを検査せずに終了コード 0 で返る経路がある（`external_in` が真の場合に `shared_core()` へ届かない）。CI では `.github/workflows/agent-v2.yml` の `Restore read-only engine caches & wasm-tc` が main の内容のキーで `rust-ss-build-v3-*` を復元するため、ブランチが `lift/crates/**` を変えていても復元済みの古い `ss-build` が残りうる。作業者は受け入れの前に必ず再ビルドすること。
- 再現（13e052d6 の HEAD、この試行）: 作業環境の事前ビルド `lift/target/release/ss-build`（2026-12-11 のビルド）は共有コアの検査を示す文字列（`is not taken`・`HeartCore.core_64.wasm`）を 0 件しか持たず、導入前のバイナリだった。`cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-build -p ss-wasmgen -p ss-pe`（23.2 秒）の後で `lift/target/release/ss-build external` は 23.4 秒で終了コード 0、`wasm-compile` は 167 件のスタブ import で通る。
- 解消案（PM が分割して起票）: ブランチ準備の後に、ブランチが `lift/Cargo.toml`・`lift/Cargo.lock`・`lift/crates/**`・`ci/external-installers.txt` を `$MAIN_SHA` から変えていれば、`cargo build --release --locked --manifest-path lift/Cargo.toml` を実行し、既存の `touch -d` による mtime の正規化を適用する。または、`rust-cache` の復元をブランチ準備の後へ移す。いずれも `spec/workflow.test.sh` の構造検査を通すこと。

## レビュー指摘（oc-pm、2026-12-12）への対応状況
- 指摘 1（`ss_load.c` が未変更で、名前解決に共有コアが無い）: 未対応。残る課題 1 と分割案 E の対象。このブランチは `lift/runtime/` を変えていない。前提は分割案 A・B（import 応答）と分割案 G（lifter の対応範囲）で、どちらも本 Issue の一回の試行では閉じない。
- 指摘 2（`plugins.rs` の `.dll` 規則）: 未対応。残る課題 2 と分割案 C の対象。`plugins.rs:462` と `:488` は全プラグインの realmod 登録規則なので、共有コアだけの例外をこのブランチで足さない。
- 指摘 3（取り出した core を読む経路が無い）: 未対応。残る課題 3 と分割案 D の対象。`EXTRA_GROUPS` に `kilohearts` を足すとバンドルに約 20 MB の WASM が加わるため、P1 への影響を測ってから行う。
- 指摘 4（受け入れが空振りで通る経路）: 一部は現行の仕組みで閉じている。`tools/harness-v2/model-router.mjs:1021` は本文に `Kilohearts`・`HeartCore`・`khs` 系などの語があると `kilohearts` グループを復元する。この Issue の本文はその語を含むため、作業者の実行では zip が復元され、`ss-build external` が共有コアを取り出し、照合し、lift し、V8 で実体化まで行う（d82b7798 の HEAD で再確認: ビルド 19.1 秒、受け入れ 34.8 秒、終了コード 0、`wasm-compile` は 167 件のスタブ import）。残る空振りは、グループ未復元時に `shared_core_without_zip` が何もせず成功する経路だけである。エンジンビルドも `tools/harness-v2/run-engine-assets.sh:121`（外部プラグインのキャッシュ未ヒット時）でこの経路を通るため、`external` 自体は失敗にできない。厳格版 `ss-build shared-core` を受け入れに使うには Issue の受け入れ行を変える必要があり、PM が判断する。

## この PR の扱い
- PR 本文の `Closes #1753` は `tools/harness-v2/format-pr-body.sh:10` が無条件に出力する。マージすると作業 1 が未完のまま Issue #1753 が閉じる。PM は、この PR をマージする前に Issue #1753 を縮小するか、下の分割案で前提を切り出すこと。`tools/harness-v2/` は製品 PR から変えられない（`diff-review.mjs` Rule 6）。
- `ss-build shared-core`（`main.rs` の `shared_core_strict`）は、zip が無いと何もせず成功する `external` の空振りを防ぐ厳格版である。受け入れ（`external`）からも CI からも呼ばれていない。受け入れに組み込むには Issue の accept 行を変える必要があり、PM が判断する。
- 受け入れ `external` は、Kilohearts の group が復元されていない場合は共有コアを取り出さずに成功する（`shared_core_without_zip`）。`tools/harness-v2/model-router.mjs` の `detectExternalGroups` は、題名と Non-Goals を除く本文に kilohearts 系の語（`kilohearts`・`heartcore`・`khs`・個別プラグイン名など）が無いと group を選ばないため、そのときの受け入れは共有コアを検査せずに通る。

## 分割案（PM 向け）
- A: 上の 87 件について、Win32 応答（`win32-resp.txt` の行と C 側の実装）を用意する。
- B: 序数 import 25 件に応答行を与える（上の 5）。WS2_32.dll の 23 件は Winsock の実装（`vst3a_imp.c` の応答関数）が要るため、A と同じく実装を伴う。OLEAUT32.dll #9 と SHELL32.dll #74 は応答関数の名前を決めれば足りる。ordinals-vst.txt の行を増やすと plugin-worker のビルドも変わるので、他プラグインへの影響を測ってから行う。
- C: realmod 登録を決める。`plugins.rs` の `.dll` 規則（462 行）と拡張子規則（488 行）を共有コアにどう当てるかを設計し、`ss_load.c` の名前解決経路（472 行〜）に載せる。
- D: `EXTRA_GROUPS`（1908 行）と bundle に組み込み、起動時間（P1）への影響を測る。
- E: 上の A〜D が揃ってから、shim の LoadLibrary が共有コアを返すことを確認する。個別の Kilohearts プラグインは、その後に 1 件ずつ起票する。
- F: 空振りの受け入れ（上の「空振りの受け入れ」）。ブランチ準備の後に `lift/crates/**` の変更を再ビルドする。
- G: lifter の網羅率を上げる（`functions_ok` 9369 / 111011。上の拒否理由別）。A〜E の前提として、共有コアの実行可能性を左右する。
