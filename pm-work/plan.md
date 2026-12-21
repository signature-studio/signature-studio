# 計画: Signature Studio 製品ロードマップと完全移植分母（`L-033`）

この文書は、`pm-triage` および作業者エージェントが参照する現行ロードマップの一次ソースです。すべての件数は 2026-12-17 時点のリポジトリ現物（`lift/plugins/`・`inputs/*.tsv`・`ci/*.tsv`・`ci/artifacts.lock`）から直接計測した実測値です。

## 1. 目的・完成の条件（`L-033`・`L-139`）・共通制約

- **目的**: 依頼者指示 `L-033` の 6 課題（C-1〜C-6）、完成定義 `L-139`、および完全移植に必要な Type-B 基盤トラック（下記 §3）を、プロダクトの完成までに達成する。
- **完成の条件（Definition of Done — `L-033`・`L-127`・`L-139`）**: 以下すべてを実測出力つきで「受理」した状態を完成とする（判定語は「受理」「差し戻し」「未確認」のみとし、作業者報告に「達成」「直った」と書かない）。
  1. **全ての操作を行える（`L-139` — 再帰的 UI 操作木 100% 網羅）**: 浅い 1 階層チェックではなく、ユーザー操作パターンの**再帰的ツリー全体を 100% 満たすこと**（例: `File` → `Export` ホバー → 全書き出しターゲット → ダイアログ → 実出力、`+` 右クリック → オーバーレイ → 全アクション、および全メニュー・サブメニュー・ツールバー・コンテキストメニュー・ダイアログ分岐を再帰的に到達・実行・検証すること。基盤追跡: `F6` `#2519`）。
  2. **UI フレームレート `>= 120 fps`（P2）**: 実描画プレゼンテーションが 120 fps 目標を満たし、スレッド上限やフレームペーシング制約で頭打ちにならないこと（基盤追跡: `F4` `#2517`）。
  3. **`serina1.flp` の忠実な読み込みと再生（P3 音切れ 0）**: 欠損音声・欠損プラグイン 0 で `serina1.flp` を忠実に開き再生でき、ネイティブ FL Studio リファレンス比較基準を満たすこと（基盤追跡: `F7` `#2520`）。
  4. **FL Studio 全データ未同梱 0 バイト（`L-127` / C-3）**: `inputs/installer-files.tsv` 全実ファイルと配信バンドルの差分が 0 ファイル・0 バイトであること。
  5. **対象プラグインの完全網羅（`L-034` / C-4・C-5）**: OpenGL VFX 系を除く内蔵プラグイン全件および対象外部プラグイン全件が UI 表示・音声処理・状態保存・E2E まで通ること（C-1〜C-6 全項目の受理）。
- **製品目標（`AGENTS.md`）**: P1 起動 10 秒以内、P2 UI `>= 120 fps`、P3 Song Mode で音切れ 0。競合時の優先順は **P3 > P2 > P1 > サイズ**。
- **共通制約**: 新規の環境変数・`#ifdef`・URL パラメータ・ビルド変数・オプトインの追加禁止（`L-002`）。製品・CI・ビルド補助での Python 禁止（`L-008`、ただし `#1802` 等の OSS ライブラリはソースからの独自 WASM ビルドを選択可、`L-124`）。製品実測と外部インストーラ抽出/ロックはすべて GitHub Actions 完結（`L-009`）。独自 UI の追加禁止（`L-106`、OPFS ダイアログのみ例外）。不要な後方互換シム禁止（`L-103`・`L-108`）。
- **監査 ID の表記について**: 本文中の `PIN-*`（内蔵プラグイン）・`PEX-*`（外部プラグイン）・`DLV-*`（配信・セキュリティ）・`WEB-*`（ブラウザ側ホスト）・`AUD-*`（音声・MIDI）・`IMP-*`（Win32 import 網羅）・`E2E-*`（E2E 検証）・`LIVE-*`（本番観測）は、2026-12-17 実施の構造監査で整理した分類ラベルであり、各項目の後ろにリポジトリ上の実在パスと根拠を併記する。

## 2. リポジトリ実測分母（2026-12-17 時点）

| 領域 | 一次入力ファイル | 総分母（実測） | 現行到達状況（実測） | 検証の実態 |
|---|---|---|---|---|
| FL 同梱データ | `inputs/installer-files.tsv` | **27,401 実ファイル**（総 27,404 行 = コメント 1 + ヘッダ 1 + データ 27,402 行〔うち旧ウォーカー由来 `$0` 行 1 + 実ファイル 27,401〕。プラグイン付属データ 6,232 ファイル・190.8 MiB、プリセット `Data\Patches\Plugin presets\` 8,992 ファイル・156.6 MiB を含む） | 固定 seed 表 `lift/harness/seeds/vfs-seed-idle1.tsv` 679 行、`lift/plugins/*/data.tsv` 4 件（181 行）。Wave 33 Stage 1 の Section 0 展開と `RESIDUALS.tsv` 出力まで整備済み | `app/src/engine/lazy-tree.ts` の `FLVFSIX1` 未接続、CI 網羅性検証未導入（`DLV-03`・`PIN-08`） |
| 内蔵プラグイン | `inputs/plugin-classes.tsv`（182 DLL 行） | **141 フォルダ**（Effects 90・Generators 51）／**142 本体 DLL**（Effects 91・Generators 51。Vocodex 内に第 2 本体 `Sytrus_x64.dll` を含む） | `lift/plugins/` **87 ディレクトリ**（内蔵 Effects 専用 60 + 内蔵 Generators 専用 20 + Effects/Generators 両用 `patcher` 1 ＝ 81 ディレクトリで **82 内蔵フォルダ**、＋共通/補助専用 6 ディレクトリ〔`control-creator`・`ilsvg`・`lameenc`・`plugin-manager`・`reverb`・`sg`〕）＋固定 `lift/harness/b2d2/modules.tsv` の `fruity_delay2_x64.dll` 1 フォルダ ＝ **計 83 フォルダ**（全 DLL 定義済み **80 件**〔Effects 59・Generators 21〕＋補助 `engine_x64.dll` 欠損の部分定義 **3 件**〔OpenGL 補助欠損の Fruity Delay 3・Tuner・Vintage Chorus〕）＋**未着手 58 件**（Effects 28・Generators 30 ＝ 非 GPU/CLR 49 件 + 未着手 OpenGL 6 件〔VFX `ZGameEditor Visualizer` 1・Generators 5〕+ 未着手 D3D11/CLR 3 件〔Effects 1・Generators 2〕。OpenGL 依存全体は未着手 6 件＋部分定義 `Fruity Delay 3` 補助 1 件 ＝ **計 7 フォルダ**） | E2E 合格 **0 / 141 件**（`tools/e2e/scenarios/plugins/builtin-*.mjs` 142 件〔141 フォルダ＋Vocodex 内第 2 本体 `builtin-effects-vocodex-synthesizer-sytrus-x64.mjs`〕は `expectFail: '#2521'`〔`INSTALLED_ROW` 追跡；ADR-013 Phase 2 で旧 `#1953` から移行・ライブ CI ゲート監視〕）、CI の `plugin-run` 回帰検証 0 件（`PIN-05`〜`PIN-07`） |
| 外部プラグイン | `ci/external-installers.txt`（3 件）＋`ci/external-extra.tsv`（5 グループ 23 件）＋`ci/artifacts.lock`（27 行 = FL 1 + 外部 26）＋`inputs/external-plugins.tsv`（134 データ行 / 135 行） | **26 製品**（`external-installers` 3・`small` 10・`massive-xl` 1・`kilohearts` 1・`bundles` 4・`softube` 7） | **FL 統合 0 / 26 件**・UI 表示 **0 / 26 件**。実行時未接続の単体ホスト試作（廃止対象の案 A）のみ 3 件。`lift/plugins/*/plugin.tsv` の外部 `VST3\` 行は 0 件 | E2E 合格 **0 / 7 本**（`external-{ott,serum-2,vital}`・`position-*`・`preset-serum-2-load` 7 本は `expectFail: '#2242'`〔Stage 1 Gate 3 案 B 垂直スライス；ADR-013 Phase 2 で旧 `#2039` から移行〕、Fruity Wrapper Effects/Generators 4 本は `expectFail: '#2521'`〔ADR-013 Phase 2 で旧 `#1953` から移行〕、`PEX-04`） |

## 3. 完全移植に向けた分類と着手方針（Category A / B / C）

`pm-triage` は以下の 3 分類を厳格に区別して起票・分割する。Category A は起票しない。Category B は前提となる基盤・アーキテクチャ変更を着地させてから個別機能へ展開する。Category C は現行方式のまま順序立てた Actions タスクとして直接着手できる。

### Category A: ブラウザで原理的に不可（明示的な対象外 / Non-Goals）

ブラウザの権限・セキュリティモデル上実現できないため、対象外として明示する。`pm-triage` はこれらを対象とするタスクを起票しない。

- OS レベルの ASIO などの専用オーディオドライバ直接利用。
- ReWire による他デスクトップ DAW との連携。
- 他プロセスとの共有メモリ（Shared Memory IPC）。
- 任意のローカルポートでの待ち受け（サーバソケット）。
- 利用者の明示操作を伴わない OS ファイルシステムへの無確認アクセス。
- OS 子プロセスによるクラッシュ隔離（`lift/runtime/ss_proc.c` で `CreateProcessW` 非対応）。

### Category B: 個別タスク展開の前に方式変更・基盤設計が必須の領域

現行方式の延長（1 件ずつの対症タスク量産）では収束しない構造課題であり、基盤タスクを先行着地させる。

1. **外部プラグイン統合方式の確定（`PEX-01` — 案 B へ一本化、`docs/DECISIONS.md` ADR-007）**
   - 外部 VST3 / VST2 統合は **案 B（ゲスト内 `Fruity Wrapper` の `LoadLibrary` + エンジン共有ランタイム）** に確定・一本化する。
   - 実行時未接続のまま残る **案 A（別 Worker 単体ホスト: `app/src/plugins/`・`lift/harness/web/mt1/plugin-worker/`・`lift/harness/vst3a/`、および `lift/crates/ss-build/src/main.rs` が遅延バンドルへ含めている `plugins/{ott,serum2,vital}.wasm` 配信）** は、依存テスト・計測スクリプト（`app/test/unit/plugins-ott.test.ts`・`app/test/unit/plugins-protocol.test.ts`・`tools/plugin-run/measure.mjs`・`lift/harness/web/mt1/plugin-worker/build.sh`）を含めて単一コミットで削除する独立した `L-103` 整理 Issue（明示 `accept` 付き）として廃止する。案 A への機能追加タスクは起票しない。
   - **段階的構成**: 残り 25 外部製品を Stage 2 として並列展開する前に、まず **Stage 1（段階的基盤: Gate 1 → Gate 2 → Gate 3）** を完了させる。
     1. **Stage 1 / Gate 1（`PEX-20` 製品ビルド配管接続）**: `.github/actions/setup-external-extra/action.yml` がキャッシュ保存後に `rm -rf lift/out-app/external-extra` で展開ディレクトリを削除するため `engine-build.yml` の製品ビルドに届かない欠陥を解消し、必要グループを製品ビルドへ接続する。
     2. **Stage 1 / Gate 2（`PEX-04`・`PEX-18` Fruity Wrapper 統合と E2E 4 本）**: `#2241`（`PR #2529` / `c54864fa1`: `lift/runtime/ss_vfs.c:2514` の `GetFileVersionInfoW` 二重解放修正と `lift/crates/ss-build/tests/c_runtime_fixes.rs` 回帰テスト追加により Fruity Wrapper `plugin-run` 起動経路の障害を解消・クローズ）はマージ済み。残る `*-fruity-wrapper-*` E2E 4 本は内蔵プラグイン挿入 `INSTALLED_ROW` 追跡（`expectFail: '#2521'`、ADR-013 Phase 2 で旧 `#1953` から移行）の解消後にマーク解除して合格させる。
     3. **Stage 1 / Gate 3（代表 1 製品の一貫動作確認、`#2242` / `ADR-013`）**: Stage 2（残り 25 製品の並列個別統合）へ展開する前に、代表 1 製品（OTT、`#2242`）を FL の中で C-5 完了条件 5 項目すべて（Plugin Database 表示・ネイティブ UI 表示・再生での非無音出力・`.flp` 状態保存・P3 underrun = 0・各 DPR 描画確認・E2E 合格）まで通し、D2D/D3D・AVX・共有コア・マルチスレッド同期の壁を実測する。外部プラグイン E2E 7 件（OTT・Serum 2・Vital）の `expectFail` は `ADR-013` Phase 2 で旧 `#2039` から `#2242` へ移行済み（`#2242` 完了時に Serum 2 / Vital へ個別分割または解除）。
2. **GPU / Direct3D 11 / .NET CLR 依存内蔵プラグインの基盤先行順（`L-034` 対象維持、`PIN-10`・`PIN-12`）**
   - **`L-034` の対象範囲を 100% 維持する**: 依頼者指示 `L-034` は「OpenGL を使う VFX 系は後回しにしてよい。それ以外の内蔵プラグインは、全て lift の対象」と定めている。したがって後回し許可は OpenGL VFX 系（`ZGameEditor Visualizer` とその補助 DLL）に限定し、OpenGL 依存のインストゥルメント・エフェクトおよび Direct3D 11 / .NET CLR 依存 3 件はいずれも `L-034` の lift 対象（受け入れ条件 (a)）から除外しない。
   - **前提基盤タスク先行の着手順序（対象除外ではない；OpenGL 依存全体 7 フォルダ ＋ D3D11/CLR 3 フォルダ ＝ 計 10 フォルダ）**:
     - `L-034` 後回し可の OpenGL VFX 系（1 フォルダ、未着手）: `ZGameEditor Visualizer` のみ。`inputs/vfx-deferred.tsv` は現行 `HEAD` で 11 行を含むが、**`L-034` の後回し対象はそのうち VFX 4 行**（`ZGameEditor Visualizer_x64.dll`・`SpoutLibrary.dll`・`ZgeNano_x64.dll`・`ZgeSkelet_x64.dll`）**のみ**であり、残り 7 行は非 VFX の `L-034` lift 対象である（`pm-triage` は同ファイル全体を後回し一覧として扱わない）。
     - WebGL2-OpenGL 変換層基盤を前提（`blocked_by`）とする非 VFX の `L-034` 対象（6 フォルダ、現行 `lift/runtime/ss_opengl.c` は `glClear` 止まり）: 未着手 Generators 5 フォルダ（`FLEX`・`Kepler`・`Kepler Exo`・`Transistor Bass`・`Fruity Slicer 2`；`inputs/vfx-deferred.tsv` の非 VFX 6 行）および部分定義 Effects 1 フォルダ（`Fruity Delay 3` の補助 `engine_x64.dll`；同非 VFX 1 行）。
     - Direct3D 11 / .NET CLR 基盤を前提（`blocked_by`）とする `L-034` 対象（3 フォルダ、すべて未着手；`inputs/plugin-classes.tsv` の `d3d11.dll`/`mscoree.dll` import 行）: `FL Studio Mobile Rack FX`（Effects 1）・`FL Studio Mobile`・`FL Studio Mobile Rack`（Generators 2）。基盤未着地のまま単独プラグインタスクを先行起票しない。
3. **内蔵プラグインのアドレス空間・一括生成・実動検証（`PIN-02`・`PIN-03`・`PIN-14`・`PIN-05`〜`PIN-07`）**
   - `PIN-02`・`PIN-03`（`lift/crates/ss-build/src/plugins.rs`）: 2 GiB 未満の約 958 MiB 固定ベースアドレス詰め込み（内蔵全量だけで約 802 MiB 消費し、1 件追加ごとに後続すべてのベース移動・再 lift・キャッシュ失効が発生）を解消し、追記固定表または実行時再配置と 4 GiB 解放へ移行する。
   - `PIN-14`（`tools/plugin-layout/wave2-plugins.mjs`・`pm-work/tools/gen-wave-plugins.mjs`・`L-037` スクリプト一括処理方針）: 未着手 58 件のうち非 GPU / 非 CLR の **49 件** について、機械生成可能な `plugin.tsv` 定義自体は入力表（`inputs/plugin-classes.tsv`・`inputs/plugin-hooks.tsv`）から一括生成する基盤タスクへ切り替え、単純定義追加のための 1 プラグイン 1 タスク量産を廃止する。ランタイム不具合修正や個別実動検証が必要なプラグインに限り、`agent-v2.yml` の 70 分上限（run `47654657543` `#1683` の 4 プラグインバッチ超過実測に基づく）に収めるため 1 プラグイン = 1 `M` タスクで起票する（`L-118`）。
   - `PIN-05`・`PIN-06`・`PIN-07`（`tools/plugin-run/run.mjs`・`tools/e2e/scenarios/plugins/`、`ADR-013`）: `plugin-run` の合格条件に非無音出力（ジェネレータ）と UI 検証を加え、内蔵プラグイン挿入 `INSTALLED_ROW` 追跡（`expectFail: '#2521'` 286 件；ADR-013 Phase 2 で旧 `#1953` から移行・ライブ CI ゲート監視）の解消と lift 済み内蔵プラグインの E2E `expectFail` 解除・CI 回帰ゲート化を進める。
4. **OPFS ストリーミングボリューム（`WEB-01`・`WEB-02`）**
   - 利用者ファイルの線形メモリ複製上限（合計 384 MiB・1 ファイル 256 MiB・512 件、`app/src/engine/filedlg.ts`）を撤廃し、OPFS `FileSystemSyncAccessHandle` による直接ストリーミングボリュームへ移行する。
5. **ランタイム障害隔離と PE32+ `.pdata`/SEH 巻き戻し（`PIN-04`・Wave 4 `F2` `#2515`）**
   - 開発診断モードを除き、製品動作でプラグイン読込み失敗・未 lift DLL・未対応ファイル・プラグイン実行時障害に遭遇した際に `ss_stop`（`lift/runtime/ss_load.c`・`lift/harness/two/main_two.c`）で DAW セッション全体を終了させず、`ss-pe` + `ss-wasmgen` の PE32+ `.pdata`/`UNWIND_INFO` 解析とプラグイン呼び出し境界での障害隔離により、Win32 エラーコード（`NULL` / `ERROR_MOD_NOT_FOUND` 等）を返してネイティブの復旧フローへ流す（`#2506` Vintage Chorus 等）。
6. **FL Studio 全データ未同梱 0 バイト是正（`DLV-03`・`PIN-08`・`L-127`）**
   - `ss-build` へ `FLVFSIX1` インデックス生成を組み込み、`app/src/engine/lazy-tree.ts`・`chunk-io-worker.ts` を配線し、CI 網羅性検査（27,401 実ファイル・未同梱 0 バイト）を強制する。これにより付属データ 6,232 ファイル・プリセット 8,992 ファイルを一括解放する。
7. **Wave 4 最優先 Type-B 基盤トラック（`F1`〜`F7` — 従来の「その他の長期アーキテクチャ課題」1 行から一次実行トラックへ昇格）**
   - **`F1` AVX / AVX2 / VEX 命令変換 Phase 1（`#2514`、`lift/crates/ss-decode/`・`lift/crates/ss-wasmgen/src/lower.rs`）**: `lower.rs` の VEX `unreachable!` 壁を撤廃し、YMM レジスタ状態および中核 VEX 128/256-bit 演算・転送・ビット命令の wasm32 変換と単体テストを実装する。
   - **`F2` PE32+ `.pdata`/SEH 巻き戻しとプラグイン障害隔離（`#2515`、`ss-pe`・`ss-wasmgen`・`lift/runtime/`）**: 上記 #5 の実行基盤。プラグイン境界での例外・`ss_stop` 隔離により単一プラグイン障害で DAW 全体が落ちないようにする。
   - **`F3` WebGL2 OpenGL / WGL・D2D/D3D11 変換基盤 Phase 1（`#2516`、`lift/runtime/`・`app/src/`）**: `opengl32.dll` / WGL コンテキスト生成・スワップ・基本描画経路を WebGL2 で実実装し、GPU 描画プラグイン UI（`FLEX`・`Fruity Delay 3`・`Vintage Chorus` 等）を解放する。
   - **`F4` スレッドプール 2 ワーカー上限解除と 120fps ペーシング基盤（`#2517`、`lift/runtime/ss_thread.c`・`app/src/engine/pthread-worker.ts`）**: 固定 2 OS ワーカー上限を拡張し、`>= 120 fps` 完成目標（`L-139`）を阻害する不要なペーシング上限を撤廃する。
   - **`F5` ネイティブ `MessageBoxW` 実表示（`#2518`、`lift/runtime/ss_wall_ia2.c`）**: サイレント既定応答を撤廃し、`L-106`（独自 HTML モーダル禁止）を順守したゲスト内 Win32 モーダルダイアログ実表示へ置換する。
   - **`F6` 再帰的 UI 操作木インベントリ・網羅率ハーネス（`#2519`・`PR #2530` 着地済み、`tools/e2e/op-tree.mjs`・`tools/e2e/operation-tree.tsv`・`app/test/unit/ui-operation-tree.test.ts`）**: 完成定義 `L-139`（「全ての操作を行える」）の分母を機械生成・再帰検証する。
   - **`F7` ネイティブ Windows FL Studio リファレンス比較オラクルと `serina1.flp` パリティ仕様（`#2520`・`PR #2524` 着地済み、`tools/e2e/native-oracle.mjs`・`tools/e2e/golden/native-oracle/manifest.json`・`app/test/unit/native-oracle.test.ts`）**: PCM RMS・スペクトル・サンプル差分および構造状態比較により、`serina1.flp` と主要操作の忠実度を人間目視なしで機械検証する。
   - **後続長期課題**: 利用者持ち込みプラグイン（事前変換制約または実行時方式）、JIT コード、4 GiB 超線形メモリ（memory64）。
   - **外部 GitHub 追跡 Issue 参照表（2026-12-19 観測・未確認候補）**: `pm-work/created-issues.tsv` は `#1579`（行 292）で凍結済みのため、本文書で参照する後続 Issue のうちベースコードで直接確認できる 3 件（`#2241`・`#2519`・`#2520`）以外（`#2233`・`#2242`・`#2514`〜`#2518`・`#2521`）はベースブランチ未記録の参照候補であり、本 PR の人間レビュー確認をもって確定するまで未確認扱いとする。
     | Issue | 状態（2026-12-19 観測） | オーナー | ベース確認 | GitHub 題名・役割 |
     |---|---|---|---|---|
     | `#2233` | `OPEN`（未確認） | `@pycabbage` | 未記録 | `nsis-script.mjs` 拡張・RESIDUALS 173 件分類・`installer-files.tsv` 再生成（C-3 Task 1a、旧 `#2018` 置換） |
     | `#2241` | `CLOSED`（`PR #2529` / `c54864fa1`） | `@pycabbage` | 確認済み（`ss_vfs.c:2514`・`c_runtime_fixes.rs:3494`） | 内蔵 Fruity Wrapper `plugin-run` 疎通を阻んだ `GetFileVersionInfoW` 二重解放修正（PEX-04） |
     | `#2242` | `OPEN`（ライブ CI 監視） | `@pycabbage` | `ADR-013`（PR `#2523` で `main` 記録済み）・`ci.yml` | 初の外部 VST3 垂直スライス（OTT）Fruity Wrapper 統合（Gate 3・ADR-013 `EXTERNAL_MARK`） |
     | `#2514` | `OPEN`（未確認） | `@pycabbage` | 未記録 | `F1` AVX / AVX2 / VEX 命令変換 Phase 1（`ss-wasmgen`） |
     | `#2515` | `OPEN`（未確認） | `@pycabbage` | 未記録 | `F2` PE32+ `.pdata`/SEH アンワインド拡張とプラグイン障害隔離 |
     | `#2516` | `OPEN`（未確認） | `@pycabbage` | 未記録 | `F3` WebGL2 OpenGL / WGL 変換基盤 Phase 1（PIN-10） |
     | `#2517` | `OPEN`（未確認） | `@pycabbage` | 未記録 | `F4` OS ワーカースレッド上限拡張と 120 fps ペーシング解消 |
     | `#2518` | `OPEN`（未確認） | `@pycabbage` | 未記録 | `F5` `MessageBoxW`/`MessageBoxA` ネイティブモーダル実表示（ADR-010・L-106） |
     | `#2519` | `CLOSED`（`PR #2530` / `1d577cb17`） | `@pycabbage` | 確認済み（`tools/e2e/op-tree.mjs`・`operation-tree.tsv`） | `F6` 再帰的 UI 操作木インベントリ・網羅率計測（`L-139`） |
     | `#2520` | `CLOSED`（`PR #2524` / `80e45fb9d`） | `@pycabbage` | 確認済み（`tools/e2e/native-oracle.mjs`） | `F7` ネイティブ Windows FL Studio リファレンス比較オラクル（E2E-05/06） |
     | `#2521` | `OPEN`（ライブ CI 監視） | `@pycabbage` | `ADR-013`（PR `#2523` で `main` 記録済み）・`ci.yml` | `INSTALLED_ROW` 実測と内蔵プラグイン挿入有効化（ADR-013 `INSERT_MARK`） |

### Category C: 現行方式で実装可能・直接 Actions タスク化できる未着手領域

従来の C-1〜C-6 から欠落していた DAW 必須機能・信頼境界・検証強化であり、優先度順に Actions タスクとして直接起票・実装する。

1. **信頼境界 P0（最優先）**
   - `DLV-01`・`DLV-11`・`WEB-09`（`app/worker/index.ts`・`app/shared/net-proxy.ts`・`app/src/ui/`、ADR-012 の 2 段階分離）: 同一ホスト `/_wv2/` iframe への `allow-same-origin` なし `sandbox` 付与は Cloudflare Access `checkAccess()`・`navigator.serviceWorker`・`maybeRedirectEscapedWv2Iframe()`・上流セッションと物理的に両立しないため、Stage 1（`#2234`）で同一ホスト防御強化（`checkAccess()` fail-closed 維持、16 MiB HTML/CSS 書換え上限、`Sec-Fetch-Site`/CSRF 検証、`WV2_FRAME_CSP` 強化＋トップレベル文書遮断、親ページ `pageerror` 隔離）を先行実装し、第三者ページをアプリ OPFS・`/api/client-error` からオリジン分離する真の別オリジン隔離（`wv2.<domain>` 専用ルート＋Access ポリシー）は Stage 2 運用者インフラマイルストーンとして分離する。
   - `WEB-18`（`app/src/main.ts`）: 本番配信からテスト専用の `window.__app` 公開と常設画素読出し口を除去する。
2. **Win32 Import 分母 CI（`IMP-01` — `ci.yml` 配線済み）**
   - `lift/crates/ss-wasmgen/src/gen_tables.rs`・`lift/runtime/ss_runtime.h` の未登録 import サイレントスキップを解消するため、`ci.yml`（`build-engine` → `tools/harness/run-engine-gates.sh` → `tools/harness/run-engine-audit-imports.sh`）で `FLEngine_x64.dll` と全モジュール PE に対する `ss-wasmgen audit-imports` を常時実行し、Win32 import 分母 TSV（`win32-imports-audit-<v>`）の計測・出力と未解決件数の段階的削減を進める。
3. **コア DAW 機能（ブラウザ API あり・未配線）**
   - `AUD-01`・`WEB-14`（`lift/runtime/ss_winmm.h`・`app/src/`）: Web MIDI 入出力の配線（現状 MIDI デバイス数 0 固定）。
   - `AUD-02`（`app/src/audio/page-audio.ts`）: マイク録音入力の配線（入力有効化関数を UI / エンジン側へ接続）。
   - `AUD-03`・`AUD-04`・`AUD-25`（`lift/runtime/ss_audio_transport.c`・`app/src/audio/`）: サンプルレート・チャンネル数・オーディオデバイス選択（44.1 kHz・2ch・単一デバイス固定の解消）。
   - `WEB-05`（`app/src/main.ts`）: 未保存プロジェクトの誤離脱を防ぐ `beforeunload` 保護。
   - `WEB-06`（`app/src/main.ts`）: Web Locks API による 2 タブ目同時起動の排他・調停。
   - `WEB-07`（`app/src/engine/filedlg.ts`・`app/src/files/`）: OPFS 書込み失敗のゲストおよび利用者への正当な伝播（黙殺の解消）。
   - `WEB-10`（`app/src/input/`）: 起動直後の入力ロックアウト不具合の修正。
   - `WEB-12`・`WEB-13`（`app/src/input/`・`lift/runtime/ss_input.c`）: `KeyboardEvent.key` による非 US キーボード配列対応、全ウィンドウへの IME 入力対応、Pointer Lock、OS からのドラッグ＆ドロップ、クリップボード画像対応。
   - `AUD-22`（`gh issue list --state open` 2026-12-17 11:18 UTC 実測確認済み: `#2172` FLAC・`#2173` OGG・`#2174` MP3・`#2195` M4A）: WAV 以外のオーディオ書き出しの実動検証と欠陥修正。
4. **ネイティブ出力に基づく検証基準の整備**
   - `E2E-05`・`E2E-06`（`tools/e2e/`）: ネイティブ FL Studio 出力に基づく視覚・音声リファレンス基準の導入（自己出力ハッシュ比較からの脱却）。
   - `AUD-05`（`tools/perf-gate/`・`app/src/audio/`）: デフォルト処理で構造的に 0 になる音切れ（underrun）カウンタの是正。
   - `LIVE-01`: 本番デプロイ後のライブスモーク検証の導入。

## 4. 既定課題（C-1〜C-6）の最新状況と受け入れ条件

| 課題 | 依頼者の言葉の要点 | 関係目標 | 判定 | 最新状況と残条件（2026-12-17 実測） |
|---|---|---|---|---|
| C-1 | HiDPI に対応しておらず、画面がぼやける | P2 | 未確認 | **基本実装済み**: DPR 1/2 物理ピクセル描画と WebGL2 ゼロコピー `desk-gl.ts` 実装済み（`#1347`・`#1593` クローズ、Tier-1 `r01` 稼働中）。最終受理には DPR 1.5 の ±1 画素実測および C-2 受理後の P3 underrun = 0 実測が残る（基本実装の新規起票不要）。 |
| C-2 | 画面の描画が音声処理を圧迫する。Worker 分離は完了していないのか | P3（最優先）・P2 | 未確認 | **分離実装済み**: `ss-engine`・`ss-render`・`chunk-io-worker`・`AudioWorklet` 分離済み。最終受理には (a) CDP Target/Worker URL 実測、(b) P3 所定プロジェクト Song Mode n=3 での underrun = 0 実測（`AUD-05` カウンタ是正含む）が残る。 |
| C-3 | 言語パック・テーマ・テンプレートおよび FL Studio 全データ同梱（未同梱 0 バイト、`L-127`） | P1・機能 | 未確認 | **DAG 進行中**: テーマ（`r10`）・デモ曲（`r03`）・言語基盤（`#1395`）稼働中。27,401 実ファイル全量配信へ向け Wave 33 Stage 1 完了、下記 4 タスク DAG（`#2233`→`#2020`→`#2021`→`#2022`；旧 `#2018` を `#2233` へ更新）で推進中。 |
| C-4 | 内蔵エフェクト・インストゥルメント（実測 141 フォルダ / 142 本体 DLL、`L-034`） | P1・P3 | 未確認 | 全 DLL 定義済み 80・部分定義 3・未着手 58（E2E 合格 0 / 141）。GPU/CLR 10 件は `L-034` 対象を維持しつつ専用基盤タスクを先行（`PIN-10`/`PIN-12`）。`PIN-02`/`PIN-03`・`PIN-14` 一括定義生成・`PIN-05`〜`PIN-07` 実動検証を優先。 |
| C-5 | Serum 2・OTT・Vital ほか外部プラグイン（実測 26 製品、`L-123`・`L-125`・`L-133`・`L-137`） | P3・機能 | 未確認 | **案 B 確定（`PEX-01`）**: 統合 0 / 26 件・E2E 0 / 7 本。Stage 1（段階的基盤: Gate 1 `PEX-20` → Gate 2 Fruity Wrapper E2E 4 本 → Gate 3 代表 1 製品一貫動作確認）完了後に Stage 2（残り 25 製品の並列個別統合）へ展開する。 |
| C-6 | Tempo・Song Position・Pattern Selector のトップバーコンテキストメニュー | P2 | 未確認 | **実装済み**: `WM_CONTEXTMENU` → `TQuickPopupMenuWindow` 実装済み（`#1346`・`#1311` クローズ、Tier-1 `r16-topbar-menu-value` 稼働中）。新規実装起票不要（最終受理は実測出力の記録による）。 |

### C-1・C-2・C-6 の受け入れ条件（`L-033` 原則保全）

- **C-1 受け入れ条件**: 拡大率 2 と 1.5 の双方で canvas の幅と高さが CSS の大きさ × 拡大率（±1 画素）に一致し、C-2 受理後に P3 の underrun が 0 であることを実測出力で確認する。
- **C-2 受け入れ条件と前提**: (a) 描画の合成と提示が音声の書込みと別 Worker で動くこと（CDP Target 数と Worker URL で実測）、(b) P3（所定プロジェクト、Song Mode、n=3）で underrun が 0 であること（`AUD-05` カウンタ是正後に実測）。**前提**: P3 の所定プロジェクトは依頼者の個人ファイルであり Actions ランナー上に存在しないため、該当入力が無い条件では作業者はその旨を報告して停止する（ランナー上の常時回帰はデモ曲と `perf-gate` で実施する）。
- **C-6 受け入れ条件**: Tempo・Song Position・Pattern Selector の右クリックでメニューが画面に表示され（前後の画面差 != 0）、項目を選ぶと値が変化すること（`r16-topbar-menu-value` の実測出力で確認）。

### C-3 詳細: `L-127` 全データ同梱 4 タスク DAG（実測 27,401 実ファイル）

- **受け入れ条件**: Task 1 更新後の `inputs/installer-files.tsv` 全実ファイルと配信バンドルの差分が **0 ファイル・0 バイト** であり、`RESIDUALS.tsv` 全行および非 `OP_EXTRACTFILE` 命令の生成物が「ハッシュ一致で同梱済み」または「明示レビュー済みのインストーラ専用項目」として全件解消されていること。起動時欠落 0 で、言語・テーマ・テンプレート・全データ資産が揃い、P1（10 秒）・起動メモリ・`perf-gate`（`L-105`）を悪化させない。
- Wave 33（Stage 1）で廃止済みの `ci/resources-prefixes.txt` を撤去し、`tools/installer-extract.mjs --all` と `RESIDUALS.tsv` 出力基盤を整備済み。`#1802`（FL 内蔵 CPython 3.12）等の OSS ライブラリはソースからの独自 WASM ビルドも選択できる（`L-124`）。後続は GitHub Actions 上の 4 タスク DAG で完結させる（`L-009`）。
  1. **Task 1（`#2233`、`S`/`M`・前提、旧 `#2018` を置換）**: `lift/out-app/host-extra/resources/RESIDUALS.tsv` と生 opcode ヒストグラムを精査し、`app/scripts/lib/nsis-script.mjs` と展開ツールを拡張して `inputs/installer-files.tsv`（旧 `$0` 行を含む）を全件ハッシュ更新する。
  2. **Task 2（`#2020`、`L`・Task 1 依存）**: `FLVFSIX1` 全インストールツリービルダー（不変チャンク＋`vfs/index.bin`）を `ss-build` へ統合し、`manifest.vfsTree` と `tools/verify-fl-completeness.mjs`（27,401 実ファイル未同梱 0 バイト＋`RESIDUALS.tsv` 全行帰属照合）を実装・通過させる（マージ後に `verify-engine-bundle.sh` へ接続）。
  3. **Task 3（`#2021`、`L`・Task 2 依存）**: `app/src/engine/lazy-tree.ts`・`chunk-io-worker.ts` へ遅延 VFS ツリー＋OPFS チャンクキャッシュを配線し（独自ローディング UI なしの `L-106`・`L-129` 遅いハードディスク原則準拠）、E2E と `perf-gate` 通過を確認する。
  4. **Task 4（`#2022`、`M`・Task 3 依存、`L-103` 整理）**: `FLVFSIX1` で代替済みとなった `lift/plugins/*/data.tsv`・非起動 `@lazy-file:`・重複キャッシュを削除する。

### C-4 詳細: 内蔵プラグイン 141 フォルダ / 142 本体 DLL の実測内訳と受け入れ条件

- **受け入れ条件（`L-033`・`L-034`・`L-035` + `PIN-05`〜`PIN-07`）**:
  - (a) 目標の全件（`L-034` で後回し可とされた OpenGL VFX 系の `ZGameEditor Visualizer` とその補助 DLL を除く全件。OpenGL 依存インストゥルメント 5 件・`Fruity Delay 3` 補助 `engine_x64.dll`・D3D11/CLR 依存 3 件はすべて本条件の対象に含み、専用 GPU/CLR 基盤タスク着地後に `blocked_by` 順で lift する）について、抽出・lift・hook 点の定義が揃うこと。
  - (b) 全件が lift・compile・link を通ること。
  - (c) 全件が起動確認（`state === 'engine-idle'`・`standIn === false`・`error === null`）を通ること。
  - (d) 各種類で 1 件以上が UI から選択可能であること。
  - (e) `L-034` で後回し可の OpenGL VFX 系 1 フォルダ（`ZGameEditor Visualizer`、`inputs/vfx-deferred.tsv` 11 行のうち VFX 4 行のみ）と、専用基盤タスク先行が必要な非 VFX の OpenGL 6 フォルダ（未着手 Generators 5 フォルダ＋部分定義 `Fruity Delay 3` 補助 1 フォルダ；同 TSV の残り 7 行）および D3D11/CLR 3 フォルダ（未着手）の前提条件が本計画に記載されていること。
  - (f) 各プラグインの wasm が起動後のバックグラウンド取得で届き、起動（P1: 10 秒）を遅らせないこと。
  - 加えて `PIN-05`〜`PIN-07` に従い、ジェネレータ非無音出力・UI 生成・E2E `expectFail` 解除・CI 回帰検証を実動作の合否基準とする。
- **全 DLL 定義済み（80 フォルダ）**: Effects 59・Generators 21（`lift/plugins/` 87 ディレクトリ中、内蔵 81 ディレクトリ〔Effects 60 + Generators 20 + 両用 `patcher` 1 ＝ 82 フォルダ〕＋固定 `fruity_delay2_x64.dll` 1 ＝ 83 フォルダから下記部分定義 3 件を除いた実数。残り 6 ディレクトリは共通/補助専用の `control-creator`・`ilsvg`・`lameenc`・`plugin-manager`・`reverb`・`sg`）。
- **補助 DLL 欠損の部分定義（3 フォルダ — 未完了扱い、`PIN-01`）**: `Fruity Delay 3`（補助 `engine_x64.dll` は WebGL2-OpenGL 基盤待ち）、`Tuner`（補助 `engine_x64.dll` 欠損）、`Vintage Chorus`（補助 `engine_x64.dll` 欠損）。
- **未着手 58 フォルダの棚卸し内訳（`L-117` の `B1`〜`B6`・`G1`〜`G5` 棚卸し区分を維持；各区分は棚卸し見出しであり複数プラグインバッチ単位ではない）**:
  - **専用 GPU / CLR 基盤タスク先行・`L-034` 対象維持（GPU/CLR 全体 10 フォルダ ＝ 未着手 9 フォルダ〔OpenGL 6 + D3D11/CLR 3〕＋部分定義 `Fruity Delay 3` 補助 1 フォルダ、`PIN-10`・`PIN-12`）**: `L-034` 後回し可の OpenGL VFX 1 フォルダ（未着手: `ZGameEditor Visualizer`、4 行）、WebGL2-OpenGL 基盤先行の非 VFX OpenGL 6 フォルダ（未着手 Generators 5: `FLEX`・`Fruity Slicer 2`・`Kepler`・`Kepler Exo`・`Transistor Bass` ＋部分定義 Effects 1: `Fruity Delay 3` 補助 `engine_x64.dll`）、D3D11 / .NET CLR 基盤先行 3 フォルダ（未着手: `FL Studio Mobile Rack FX`・`FL Studio Mobile`・`FL Studio Mobile Rack`）。
  - **非 GPU / 非 CLR 未着手（49 フォルダ — `PIN-14` 一括定義生成対象）**:
    - Effects 残り 26 件（`B1`〜`B6`＋個別追跡＋旧 `#1605` 区分）:
      - `B1`（残り 1 件）: `gross-beat`（他 4 件は定義済み）。
      - `B2`（残り 4 件）: `maximus`・`multiband-delay`・`newtime`・`newtone`（`luxeverb` は定義済み）。
      - `B3`（残り 5 件）: `pitch-shifter`・`pitcher`・`soundgoodizer`・`spreader`・`transient-processor`（`razer-chroma` は定義済み）。
      - `B4`（残り 1 件）: `edison`（2026-12-17 11:18 UTC 実測オープン Issue `#1994`；`tuner`・`vintage-chorus` は上記部分定義、他 2 件は定義済み）。
      - `B5`（残り 1 件）: `vintage-phaser`（他 4 件は定義済み）。
      - `B6`（残り 2 件）: `vfx-script`・`vfx-sequencer`（他 3 件は定義済み）。
      - エフェクト個別追跡（残り 6 件）: `control-surface`・`fruity-big-clock`・`fruity-html-notebook`・`fruity-notebook`・`fruity-parametric-eq-2`・`fruity-peak-controller`（他 6 件は定義済み）。
      - 旧 `#1605` 区分（残り 6 件）: `effector`・`emphasis`・`emphasizer`・`frequency-shifter`・`fruity-scratcher`・`fruity-x-y-z-controller`（他 10 件は定義済み）。
    - Generators 残り 23 件（`G1`〜`G5`＋旧 `#1604` 区分）:
      - `G1`（残り 1 件）: `fruity-slicer`（他 4 件は定義済み）。
      - `G2`（残り 5 件）: `gms`・`harmor`・`midi-out`・`minisynth`・`morphine`（`harmless` は定義済み）。
      - `G3`（残り 4 件）: `ogun`・`poizone`・`sakura`・`sawer`（`plucked` は定義済み）。
      - `G4`（残り 3 件）: `autogun`・`simsynth`・`slicex`（`fl-studio-mobile`・`fl-studio-mobile-rack` は上記 D3D11/CLR 基盤先行、`rewired` は定義済み）。
      - `G5`（残り 1 件）: `toxic-biohazard`（他 4 件は定義済み）。
      - 旧 `#1604` 区分（残り 9 件）: `bassdrum`・`boobass`・`directwave`（`#1465` 追跡）・`drumaxx`・`drumpad`・`fl-slayer`・`fruity-dance`・`fruity-drumsynth-live`・`fruity-envelope-controller`（他 7 件は定義済み）。
- **サイズ・分割規律と `L-121` 旧バッチ状況（`L-118`・`L-121`・`PIN-14`）**: `L-121` で名指しされた歴史的な旧モノリス・複数プラグインバッチ（`#1598` XL・`#1604`・`#1605`・`#1642`〜`#1651`・`#1659`・`#1660`・`#1683`・`#1684`）は 2026-12-17 11:18 UTC の `gh issue list --state open` 実測で全件クローズ済みを確認済み（今後同種の過大な複数プラグインバッチが生じた場合は `pm-triage.mjs` PRIORITY 2 に従い `splits` で分割する）。単純な `plugin.tsv` 定義追加は一括生成基盤（`PIN-14`）でまとめて処理し、個別のランタイム不具合修正・実動検証タスクのみ 70 分上限（run `47654657543` `#1683` での 4 プラグインバッチ超過実測に基づく）に収めるため 1 プラグイン = 1 `M` タスクで起票する。
- **独立 E2E 網羅トラック（`L-082`・`L-117`・`L-118`、C-1〜C-6・Category C 信頼境界の次点。2026-12-17 `HEAD` の `tools/e2e/features/*.tsv` と `tools/e2e/scenarios/**/*.mjs` の `covers` / `expectFail` 実測で再集計済み。1〜4 行の細切れ起票と `.tsv` 理由文書き換えのみを禁止し、実際の合格判定は CI の `tools/e2e/coverage.mjs` 出力で行う）**:
  - **E2E-1（Playlist 10 項目、`tools/e2e/features/windows.tsv` — 全 10 件シナリオ定義済み・新規追加不要）**: `windows/playlist/{tool-select,tool-draw,tool-erase,clip-move,clip-delete,track,zoom,snap,marker,range}` の全 10 件は `tools/e2e/scenarios/windows/playlist-*.mjs` に `expectFail` なしの `covers` 宣言が存在するため、重複するシナリオ追加タスクは起票しない。
  - **E2E-2（Piano roll 11 項目、`tools/e2e/features/windows.tsv` — 10 件定義済み・残り 1 件は `expectFail` 修正対象）**: `windows/piano/{tool-pencil,tool-select,note-add,note-move,note-delete,chord,riff,snap,zoom,undo}`（10 件；`riff` は `regression/r22-riff-notes-added.mjs`）は `expectFail` なしの `covers` 宣言が存在し新規追加不要。残る `windows/piano/redo`（1 件、TSV `not covered`）のみ `windows/piano-note-redo.mjs` が `expectFail: 'new'` のため、新規シナリオ追加ではなく製品不具合修正＋`expectFail` 解除として扱う。
  - **E2E-3（Channel Rack・Step Sequencer・Mixer・Browser・Window 操作、`tools/e2e/features/windows.tsv` — 12 件定義済み・残り 4 件）**: `windows/rack/{remove,solo,graph-editor}`・`windows/step/open`・`windows/mixer/{insert-open,insert-close,fx-slot,meter}`・`windows/browser/{tab-3,tab-6,tab-7}`・`windows/op/minimize`（12 件）は `expectFail` なしの `covers` 宣言が存在し新規追加不要。残る未網羅・`expectFail` は 4 件（シナリオ未作成 3 件 `windows/mixer/route`・`windows/browser/search`・`windows/browser/preview`〔後 2 件は Browser リスト描画基盤前提〕＋既存 `expectFail: 'new'` 修正対象 1 件 `windows/op/maximize`〔`windows/event-maximize.mjs`、`ss_imp_ShowWindow` 修正〕）。上記 E2E-2 の `windows/piano/redo` と合わせた `windows.tsv` 残り 5 件は重複シナリオ追加を避け、未作成項目追加と製品修正を区別して扱う。
  - **E2E-4（File + Settings 未網羅・`expectFail` 残り 7 項目、`tools/e2e/features/{file,settings}.tsv`）**: シナリオ未作成 **6 件**（`file/info/project-info`・`file/import/{audio,project}` 3 件 ＋ `settings/value/{autosave-interval,backup-enabled,audio-buffer}` 3 件）を 1 タスク（計 6 件、最小 5 件以上）へまとめて `tools/e2e/scenarios/{file,settings}/` へ追加する（`file.tsv` 単独 3 件や `settings.tsv` 単独 3 件では起票しない）。残る `settings/value/ui-scale-window-size`（1 件）は `settings/ui-scale-window-size-after-restart.mjs` が `expectFail: 'new'` で既存のため、新規追加ではなく不具合修正＋`expectFail` 解除として扱う。
  - **その他のコア `tools/e2e/features/*.tsv` 実測集計（全 1,231 行）**: 静的 `covers` 宣言ベースで `expectFail` なし 526 件・`expectFail` のみ 666 件・シナリオ未作成 39 件（上記 `windows` 3・`file` 3・`settings` 3 に加え `topbar.tsv` 28 件〔未識別コントロール 26 件＋`topbar/rclick/tquickedittoolbarpanel-11`・`topbar/wheel/tquickedittoolbarpanel-8`〕、`input.tsv` 1 件〔`input/cursor/palm`〕、`page.tsv` 1 件〔`page/webgl/context-loss-restore`、ランナー GPU プロセス制限依存のため単独起票しない〕；TSV 本文に `not covered` 記載がある行は `windows/piano/redo`・`windows/op/maximize` を含む 11 行）。

### C-5 詳細: 外部プラグイン 26 製品（案 B 確定・`PEX-01`）と完了条件

- **完了条件（5 項目すべて実測・E2E・画像で確認、`L-033`）**:
  1. Plugin database の `Installed\Effects` または `Installed\Generators` に製品名が出る。
  2. Channel Rack または Mixer から開くと、プラグイン自身のウィンドウが出る（Sampler の代替 UI でない）。
  3. 1 ブロック単発ではなく、再生で音が出る（非無音区間を実測）。
  4. P3 の underrun が 0 である（所定プロジェクト、Song Mode、n=3、C-2 受理後に実測）。
  5. 各 DPR（1・2 等）でプラグインウィンドウの描画が荒れない（画像で確認）。
- **前提**: 外部インストーラは R2 からキャッシュ経由で作業ジョブへ届く（`lift/out-app/external` および `lift/out-app/external-extra/<group>/`）。完了条件 4（P3 の所定プロジェクト確認）は C-2 受理後に実施する（所定プロジェクトは依頼者の個人ファイルでランナー上に無いため、ランナー上の確認はデモ曲・`perf-gate` による）。
- 26 製品すべてが `ci/artifacts.lock`（27 行 = FL 本体 1 + 外部 26）へロック登録済みで、`inputs/external-plugins.tsv` は 134 データ行（135 行）を記録している。
  - `ci/external-installers.txt`（3 製品）: **Serum 2**・**OTT**・**Vital**。
  - `ci/external-extra.tsv` 5 グループ（23 製品、`L-123`・`L-125`・`L-133`・`L-137`）:
    - `small`（10 件）: **Fresh Air**・**GClip**（VST2 単独）・**MAIM**・**Valhalla Room**・**Sylenth1**・**SublabXL**（`L-123`）・**Valhalla Freq Echo**・**Valhalla Space Modulator**・**Valhalla Supermassive**（`L-133`）・**Chroma**（`L-137`、VST3 バンドル直収 zip）。
    - `massive-xl`（1 件）: **Massive XL**（`L-123`）。
    - `kilohearts`（1 件）: **Kilohearts Offline Installer**（共有コア `HeartCore` + 個別 47）。
    - `bundles`（4 件、`L-125`）: **FabFilter Total Bundle**・**Kickstart 2**・**A.O.M. Total Bundle**・**u-he All Effects**。
    - `softube`（7 件、`L-125`）: **Softube** 6 製品（AmpRoomCabLoader・Amplifiers・Flow Mixing Suite・LoadIR・Saturation Knob・Volume Pan Utility）＋ Softube Plug-in Scanner。

#### 段階的実行順序（Stage 1 基盤 → Stage 2 並列個別統合、`pm-triage.mjs` PRIORITY 2 と整合）

1. **Stage 1 / Gate 1（`PEX-20` + 案 A 廃止 Issue）**: `external-extra` の製品ビルド接続（`engine-build.yml` で必要グループを復元）と、実行時未接続の案 A（`app/src/plugins/`・`mt1/plugin-worker/`・`vst3a/`・関連テスト・`plugins/{ott,serum2,vital}.wasm` 配信）を単一コミットで削除する独立 `L-103` Issue、および未実体の 3 製品合成 Plugin Database 行（`plugins.rs`、`PEX-03`）の整理。
2. **Stage 1 / Gate 2（`PEX-04`・`PEX-18`）**: `#2241`（`PR #2529` / `c54864fa1`: `lift/runtime/ss_vfs.c:2514` `GetFileVersionInfoW` 二重解放修正による Fruity Wrapper `plugin-run` 起動経路障害の解消）はマージ済み。残る Fruity Wrapper E2E 4 本（`*-fruity-wrapper-*`、`expectFail: '#2521'`、ADR-013 Phase 2 で旧 `#1953` から移行）は内蔵プラグイン挿入 `INSTALLED_ROW` 解消後にマークを外して合格させる。
3. **Stage 1 / Gate 3（代表 1 製品の一貫動作確認、`#2242`）**: OTT（`#2242`）を案 B（ゲスト内 `Fruity Wrapper`）で上記完了条件 5 項目（Plugin Database 表示・ネイティブ UI 表示・再生出力・`.flp` 状態保存・P3 underrun = 0・各 DPR 画像確認・E2E 合格）まで通す。
4. **Stage 2 / Gate 4（残り 25 製品の並列個別統合）**: Stage 1（Gate 1〜3）完了後に、D2D/D3D・AVX・共有コアの実測結果に基づいて残り 25 製品を 1 製品 = 1 `M` タスクまたは共有コア単位で並列展開する。

## 5. 配信の方針（`L-035`）

依頼者指示 `L-035` の配信方針を維持する。実現が難しいと判断した場合は方針変更を本節および「§7 更新の記録」へ明記する。

- **起動前に取得する物（P1 の 10 秒予算に含む）**: FLEngine・言語パック・テーマ・プロジェクトテンプレート等の最小集合。FL Studio 起動に必要な wasm が揃った段階で起動する。
- **起動後にバックグラウンドで取得する物**: 内蔵・外部プラグインおよびアセット。FL の起動処理開始時点から順次バックグラウンド取得し、初回アクセスを起点とした遅延を最小化する。
- **1 プラグイン 1 wasm 試行**: 1 ページの Worker 数上限に当たる可能性があっても事前に制限せず試行し、上限に当たった時点で方針を見直す（現行内蔵プラグインは `xmod/*.wasm` の遅延取得へ移行済み、全データは `L-127` の `FLVFSIX1` チャンク遅延 VFS へ移行中）。
- **未決論点（実装・実測で確定する 7 点）**:
  1. 起動後のバックグラウンド取得順序（利用頻度順・一覧順等）。
  2. 取得完了前にプラグインやデータへアクセスされた際の振る舞い（`L-129` に従い独自ローディング UI を出さず、FL から見て「遅いハードディスク」として同期待機する）。
  3. 各 wasm・チャンクの SHA-256 とサイズ検証（`app/src/bundle/loader.ts`）および OPFS キャッシュ管理。
  4. 起動前取得の転送・メモリ予算（P1 の 10 秒実測に収める）。
  5. 取得・wasm コンパイル・インスタンス化の音声 Worker からの分離（C-2 準拠）。
  6. `ss-build` の 1 プラグイン 1 wasm 生成とベースアドレス制約解消（`PIN-02`・`PIN-03`）。
  7. 1 プラグイン 1 wasm におけるブラウザ資源上限の実測と必要時の見直し。

## 6. `pm-triage` 起票ガードレールと優先順位（`L-037`・`L-118`・`L-121`・`L-126`・`L-139`）

- **最優先トラック**:
  1. **Wave 4 Type-B 基盤トラック（`F1`〜`F7`: `#2514` AVX/VEX・`#2515` `.pdata`/SEH 障害隔離・`#2516` WebGL2 OpenGL・`#2517` スレッドプール>2/120fps・`#2518` `MessageBoxW`；`F6` `#2519`・`F7` `#2520` 着地済み）** および Category C 信頼境界 P0（ADR-012 Stage 1 `/_wv2/` 同一ホスト防御強化 `DLV-11`/`WEB-09`、真の別オリジン `DLV-01` は Stage 2 運用者インフラマイルストーン）
  2. C-3 `L-127` 全データ同梱 4 タスク DAG（`#2233`→`#2020`→`#2021`→`#2022`）
  3. C-5 案 B 段階的基盤（Stage 1: Gate 2 `#2241` / `c54864fa1` マージ済み → Gate 3 `#2242` 代表 1 製品 OTT の一貫動作確認）完了後に Stage 2（残り 25 製品の並列個別統合）へ展開
  4. C-4 構造基盤（`PIN-02`/`PIN-03` アドレス空間脱却、`PIN-14` 一括定義生成、`PIN-04` 障害隔離、`PIN-05`〜`PIN-07` 実動検証と E2E 復帰）
  5. Category C コア DAW 機能（`IMP-01` 未解決 import 削減・MIDI・録音・デバイス選択・`beforeunload`・Web Locks・OPFS エラー通知・入力/IME・書き出し・ネイティブ基準検証）および `WEB-01`/`WEB-02` OPFS ストリーミング
- **横展開バッチ上限（Type-B 基盤オープン中の規律、`docs/DECISIONS.md` ADR-014 エージェント自律設計）**:
  - **Wave 4 Type-B 基盤（`#2514`〜`#2518`）または案 B 縦貫ゲート（`#2242`）がオープンな間、横並びの内蔵/外部プラグイン定義バッチ（`plugin.tsv` 追加タスク）の新規起票を厳しく上限管理する（同時オープン横展開バッチの新規増産を停止し、基盤タスク・縦貫ブロック解除を最優先する；設計根拠は `ADR-014`）**。
- **モノリス分割の整合（`pm-triage.mjs` PRIORITY 2）**: `pm-triage.mjs` PRIORITY 2 の C-4 複数プラグインバッチ分割規律は、未クローズの複数プラグインモノリスが存在する場合に引き続き適用する（歴史的旧バッチ `#1604`・`#1605` 等は 2026-12-17 11:18 UTC 実測で全件クローズ済み）。
- **起票禁止（空回り・スパム防止）**:
  - Category A（非目標）を対象とするタスク。
  - **「診断のみ」「調査のみ」「実測・記録のみ」「probe-only」のタスク起票を全面禁止する（`L-118` および 2026-12-19 フォローアップ監査ガードレール）**: 原因特定・経路確認・ログ採取は PM 自身が読み取り専用で実施するか、具体的な製品修正＋既存テスト/E2E 合格を含む単一の修正タスクへ統合して起票する。
  - **無効なシナリオ ID・3 セグメント機能 ID・未作成のままの検証ターゲットを指定する `accept` コマンド（`task-accept.mjs` が 2 段階で fail-closed 拒否）**: 起票・準備時点で `windows/browser/search` のような 3 セグメント機能 ID や未存在の `--area`/`--scenarios`/ロック済みスクリプトを即拒否し、作業者コミット後のジャッジ（`run-worker-judge.sh --require-existing --repo-root "$PWD"`）で明示された全シナリオ・テストファイルの実在を強制する。`tools/e2e/run.mjs --only` には必ず 2 セグメント `<area>/<name>` または既存レガシーセット名のみを指定する。
  - 専用 WebGL2-OpenGL / D3D11 / CLR 基盤タスク（`#2516` 等）を前提（`blocked_by`）にせず、非 VFX の OpenGL 6 フォルダまたは D3D11+CLR 3 フォルダを単独で先行起票すること（`L-034` の対象自体は維持し、基盤先行の順序のみ徹底する）。
  - C-5 Stage 1（Gate 3: `#2242`）未完了段階での Stage 2（残り 25 外部製品）の 1 件ずつの先行量産起票、および案 A 単体ホストへの機能追加。
  - `XS` 雑務、`.tsv` 理由文書き換えのみ（`L-118`）。
  - 自動ホットファイルブロックは廃止済み（`L-121`）。`blocked_by` は真の技術的前提のみに使用し、停滞 `In progress` モノリス分割は `L-126` に従う。

## 7. 更新の記録

- 2026-11-21〜2026-12-08 の詳細履歴および旧 V1 `inventory-0` / `L-037` 原文は git 履歴に保全済み（作業ツリーからアーカイブ削除済み）。
- 2026-12-07: C-4 複数プラグインバッチ（`#1683` run `47654657543`・`#1684` run `47654656998`）の 70 分超過実測を受け、単一プラグイン `M` 粒度を導入。
- 2026-12-08〜12-13: `L-121`（自律バックログ修復・自動ホットファイルブロック廃止）、`L-122`（キルスイッチ非常用ブレーキ専用）、`L-123`/`L-125`（外部プラグイン追加と 5 グループキャッシュ分離）、`L-124`（OSS 独自 WASM ビルド）、`L-126`（多段前提分解と停滞モノリス分割）、`L-127`（Wave 33 FL 全データ未同梱 0 バイト基盤・`FLVFSIX1` 4 タスク DAG）を反映。
- 2026-12-16: `L-133`（Valhalla 3 製品を `small` グループへ追加、`ci/external-extra.tsv` 22 件・`ci/artifacts.lock` 26 行・`inputs/external-plugins.tsv` 134 データ行）を反映。
- 2026-12-17: 2026-12-17 構造監査に基づき全面刷新。`L-033` 受理条件・`L-034` 対象範囲（後回し可は OpenGL VFX 系 `ZGameEditor Visualizer` 1 フォルダ / `inputs/vfx-deferred.tsv` 11 行中の 4 行のみ）・`L-035` 配信の方針・`L-117` の `B1`〜`B6`/`G1`〜`G5` 区分と `E2E-1`〜`E2E-4` 4 トラック構造を保全しつつ、`E2E-1`〜`E2E-4` の旧未網羅 44 件を 2026-12-17 `HEAD` の `covers` / `expectFail` 実測へ再集計（既定義済み 32 件を重複起票対象から除外し、残り未作成 9 件＋既存 `expectFail: 'new'` 修正対象 3 件＋他コア TSV 30 件を明記）、旧矛盾件数（34 ディレクトリ / 30 件 / 3 件 / 未確認 / 103 行 / `#1324`）をリポジトリ実測分母（`installer-files.tsv` 27,401 実ファイル / 27,402 データ行、`lift/plugins/` 87 ディレクトリ + 固定 `fruity_delay2_x64.dll` 1 ＝ 83 内蔵フォルダ〔全 DLL 定義済み 80・部分定義 3〕+ 未着手 58 ＝ 141 フォルダ、外部 25 製品）へ統一し、Category A / B / C、`PEX-01` 案 B 一本化（旧計画の未決論点からの移行および案 A 削除計画は `L-131` に基づくエージェント自律設計・個別承認未取得として `docs/DECISIONS.md` ADR-007 へ記録；Stage 1 段階的基盤 → Stage 2 並列個別統合）、GPU/CLR 対象群（OpenGL 全体 7 フォルダ〔VFX 1 + 非 VFX 6〕＋ D3D11/CLR 3 フォルダ ＝ 計 10 フォルダ）の基盤先行順（`PIN-10`・`PIN-12`）、`PIN-14` 一括定義生成、および欠落していた Category C 領域を追加。
- 2026-12-19: `L-137`（Chroma 1.2.0 `installers/Chroma.vst3.zip` を `small` グループへ追加、`ci/external-extra.tsv` 23 件・`ci/artifacts.lock` 27 行・外部 26 製品）を反映。
- 2026-12-19: `L-139` 完成定義（「全ての操作を行える」＝再帰的 UI 操作木 100% 網羅＋`>= 120 fps`＋`serina1.flp` 忠実再生＋`L-127` 未同梱 0 バイト＋対象プラグイン完全網羅）を §1 へ明文化し、エージェント自律設計判断を `docs/DECISIONS.md`（`ADR-013`・`ADR-014`）へ分離。Wave 4 Type-B 基盤 7 トラック（`F1`〜`F7`、`F6` `#2519`・`F7` `#2520` 着地済み）と外部追跡 Issue 参照表（未確認候補の明示）を §3 へ追加し、§6 に診断専用タスク禁止・基盤オープン中の横展開上限・`ADR-014` の `task-accept.mjs` 2 段階検証および `IMP-01` `ss-wasmgen audit-imports` CI 配線・`ADR-013` Phase 1 追跡候補記録を反映（`PR #2523` マージ済み）。
- 2026-12-20: `ADR-013` Phase 2 完了 — クローズ済み `NOT_PLANNED` `expectFail` 293 件をオープン追跡 Issue へ付け替え（`#1953` 286 件 → `#2521`、`#2039` 7 件 → `#2242`、`file.tsv` `#1409` 整理、`CLOSED_NUMBERS` 拡張）し、`ci.yml` に VM 分離 2 ジョブのライブ GitHub `expectFail` ゲート（`audit-expect-fail-scan` + `audit-expect-fail`）を有効化。
