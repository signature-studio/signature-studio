# AGENTS.md

Signature Studio は、Windows 向け DAW エンジンを x86-64 から WebAssembly へ変換（lift）し、ブラウザ上で動かすプロジェクトです。
このファイルは作業者エージェント向けの簡潔な手引きです。ハーネス詳細・エージェント自律設計（ADR）・製品ロードマップは各専門ドキュメントを参照します。

## 目標と優先順

- P1: 10 秒以内に起動する。
- P2: UI が 120 fps で動作する。
- P3: Song Mode で音が途切れない。
- 目標どうしが競合するときは **P3 > P2 > P1 > サイズ** の順に優先する。
- 完成までの製品ロードマップと実測分母は `pm-work/plan.md`（`L-033`）を参照する。

## 作業者の実行手順（`agent-v2.yml`）

タスクは GitHub Issue です。題名がタスク名で、本文に前提と要件が書かれます。受け入れコマンドは本文の ` ```accept ` ブロックに 1 行で記載されます。作業者に渡される入力は `AGENTS.md`、Issue 本文、および再試行時の `.handoff.md` のみです。

1. Issue 本文と `.handoff.md`（存在する場合）を読み、現在の `HEAD` 実コードを確認する。
2. 変更を実装し、`accept` コマンドをフォアグラウンドで実行して出力をそのまま報告へ貼る。
3. 変更を `commit` する（`push` は行わない。`guard/judge.sh` と `diff-review.mjs` 通過後に後続 `open-pr` ジョブが `agent/issue-<N>` へ `push` する）。
4. `accept` が通らない場合も変更を `commit` し、出力と理由を報告へ貼って終了する。

作業中の厳守事項:

- 未 commit の変更を残したまま終了しない（`guard/judge.sh` が失敗する）。
- バックグラウンドコマンドの完了待ちでターンを終えない。
- 長時間コマンドはフォアグラウンドで直接実行し、シェルツールの `timeout` 引数に十分な値（最大 5400000 ms = 90 分）を渡す。コマンド先頭に `timeout` や `sleep` を書かない。
- エンジン作業で `lift/crates/` を変更しないときは事前ビルド済み `lift/target/release/ss-build` を直接使い、不要な `cargo build --release` を避ける（`hyb-cache-v3`・`br-cache-v2` のキャッシュ効率を保つ）。
- `pm-work/findings/` や `pm-work/issue-drafts/` は過去の調査アーカイブであり、現在の `HEAD` 実コードを確認せずに引用しない。

## 検証コマンドと保護パス

### 主な検証コマンド

- ポリシー・静的検査: `bash guard/scan.sh`、`bash guard/flags.sh origin/main HEAD`、`bash guard/deploy-lint.sh`
- ハーネス・差分検査: `node tools/harness-v2/diff-review.mjs --base origin/main --head HEAD --strict`、`node tools/harness-v2/doc-lint.mjs`
- 単体・ワークフローテスト: `bash spec/guard.test.sh`、`bash spec/workflow.test.sh --workflow-only`、`node --test spec/harness-v2.test.mjs`
- Rust 変更時: `cargo fmt --manifest-path lift/Cargo.toml --all -- --check`、`cargo test --locked --manifest-path lift/Cargo.toml -p ss-build`
- 製品スモーク・プラグイン検査: `tools/boot-check/boot-bundle.mjs`、`tools/smoke/welcome-flow.mjs`、`tools/plugin-run/run.mjs`

### 保護パスとゼロバイパス

- 作業者ブランチ（`agent/issue-*`）による保護パス編集は機械的に拒否され、すべて人間マージ必須とする（完全な一次定義は `tools/harness-v2/constants.mjs` の `LOCKED_GATING_PREFIXES`・`LOCKED_GATING_EXACT_FILES`・`LOCKED_HARNESS_SPEC_RE`）。
  - ハーネス・CI・設定: `.github/workflows/`、`.github/actions/`、`guard/`、`tools/harness-v2/`、`.opencode/`、および `LOCKED_HARNESS_SPEC_RE` 該当テスト（`spec/guard.*`・`spec/workflow.*`・`spec/harness-v2.*`・`spec/setup-opencode-bws.*`・`spec/plugin-run.*`・`spec/project-bridge.*` 等）。
  - E2E・スモーク・計測ゲート: `tools/perf-gate/`、`tools/boot-check/`、`tools/smoke/`、`tools/e2e/{run.mjs,judge*.jq,coverage.mjs,lib/,test/,scenarios/smoke/,scenarios/delivery/,scenarios/page/,scenarios/plugins/_generate.mjs}`、既存 `tools/e2e/scenarios/regression/`、`tools/plugin-run/{run,flp}.mjs`、`tools/p3-audio-probe/waveform.mjs`、`tools/select-targets.mjs`、`tools/place-plugin-dlls.mjs`、`tools/ab/gates.mjs`。
- テストの弱体化、`expectFail` の無断追加・緩和、ゲート迂回は一切禁止する。
- ワークフローとハーネスは必ずテストを通してから改善する（`L-025`）。

## 製品の不変ルール（依頼者指示の要点）

依頼者の不変指示は `pm-work/ledger/instructions.tsv`（`L-001`〜`L-135`）に記録されており、エージェント自律設計（`docs/DECISIONS.md`）とは明確に区別する。

- `L-002`（オプション禁止）: 製品に新しい環境変数、`#ifdef`、URL パラメータ、ビルド変数を追加しない。オプトインを作らずデフォルトで有効にする。
- `L-005`・`L-006`・`L-031`・`L-032`（機密・識別子保護）: ベンダー名および外部エッジ事業者の識別子（32 桁 16 進数、`*.workers.dev`、`*.r2.cloudflarestorage.com` 等）をファイルへ書かない。ワークフローおよび Composite Action での `add-mask` は全面禁止とし、`.github/actions/setup-opencode/action.yml` の単一許可行（`$oidc`・`$token`・`$mask_val`）のみ例外とする。
- `L-008`・`L-124`（Python 制限と OSS WASM ビルド）: Python は調査と検証にだけ使い、製品・本番・CI・ビルド補助スクリプトには使わない。FL 内蔵 CPython 3.12（`#1802`）等のオープンソースライブラリについては、PE の lift に加えてソースコードからの独自 WASM ビルド（`lift/harness/b2d1/` Blend2D 先例）を選択できる。
- `L-009`（Actions 完結）: 製品作業・実測・外部インストーラ抽出およびロック検証はすべて GitHub Actions で行う。`gh workflow run` の手動実行、`schedule`・`workflow_dispatch`・`workflow_run`・`workflow_call`・`pull_request_target` の配置を禁止する。
- `L-110`（Dependabot 自動マージ）: `app/package*.json` および `lift/**/Cargo.{toml,lock}` の Dependabot PR は `main` 定義の必須ゲートおよび `oc-pm` レビュー通過後に自動マージする（`.github/`・`guard/`・`tools/harness-v2/` 等の保護領域は人間マージ必須）。
- `L-091`（実測確認）: リポジトリ・PR・run・Issue の状態に依存する質問には、必ず実状態を確認してから答える。
- `L-103`・`L-108`（互換シム全面禁止）: 旧形式フォールバック、旧 API・エクスポートのエイリアス、一時的な互換シム、過去データ保持をいかなるコミット単位でも作らない（`diff-review.mjs` Rule 9 が全コミットを検査する）。仕様変更時は呼び出し元・スキーマ・テストを単一コミットで一括置換し、古いコードとアセットを削除する。
- `L-104`（命名正規化）: プロダクト名は Signature Studio とし、製品コードおよびインフラへ旧称表記を増やさない。
- `L-105`（性能ゲート）: GitHub Actions で常に `perf-gate` を実行し、P1・P2・P3 および `ss-interp` フォールバック予算の悪化を阻止する。
- `L-106`（独自 UI 禁止）: 依頼者が明示した例外（OPFS ダイアログ）を除き、`app/` 配下に独自の UI・バナー・モーダル・カード・オフライン代替画面を作らない。`app/index.html` に `hidden` 属性や HTML コメントを残さない。
- `L-107`（ゼロコストレンダリング）: SharedArrayBuffer・OffscreenCanvas・WebGL2 `texSubImage2D` 直読で完結させ、`app/src/` へのピクセルコピー API（`getImageData`・`putImageData`・`createImageData` 等）の新規追加を禁止する。
- `L-109`・`L-111`（最小権限 GitHub App）: `github.token` による書き込み系 GitHub 操作を禁止し、`tools/harness-v2/mint-app-token.mjs` 経由の GitHub App トークン（作成者 `oc-worker` とレビュー担当 `oc-pm` を分離）のみ使う。`oc-bridge` へ `Administration` 権限を付与しない。
- `L-112`・`L-132`（OIDC と BSM 設定分離）: Actions の OpenCode 認証は OIDC 交換とし（旧静的認証シークレットは `main` マージ後の実 OIDC 動作確認後に削除する）、依頼者管理 `plugins` は `BWS_ACCESS_TOKEN` 経由で `.github/actions/setup-opencode/action.yml` から無改変で `OPENCODE_CONFIG_CONTENT` へ渡す（対象シークレット UUID は同 `action.yml` のみに一元管理）。**ローカルマシンで `bws` と `wrangler` を絶対に実行しない**。
- `L-113`（モデル変数 2 変数固定）: モデル指定は `OPENCODE_MODEL` と `OPENCODE_MODEL_SLOW` の 2 変数のみとし、他変数・旧モデル名を置かない。
- `L-117`（人工上限・再試行停止の廃止）: 作業者・ワークフロー・PM に人工的な同時実行上限や再試行回数上限による停止を追加しない（`oc-bridge` のスマートデッドロックサーキットブレーカーのみ `L-134` で狭く改定予定）。
- `L-127`（FL 全データ同梱）: FL Studio のデータを未同梱 0 バイトとし、`FLVFSIX1` チャンク遅延 VFS と OPFS オンデマンドキャッシュ、および `RESIDUALS.tsv` 精査・CI 網羅性検証で全量配信する。
- `L-129`（ブラウザエラー自動トリアージと遅いハードディスク原則）: 本番ブラウザエラーは Workers Service Binding 経由で自動起票・3 択トリアージする（Phase 1 PR `#1992`・Phase 2 `#2057` 実装済み）。FL 起動後の読込み中リソースに独自ローディング UI を設けず、ネイティブ FL から見て「遅いハードディスク」として振る舞わせる。
- `L-134`（2026-12-17 監査対処・時限運用方針、運用セッション要約、`L-134a` PR `#2217` 記録）: 対話的な信頼済み運用者（`TRUSTED_OPERATOR_LOGINS`）セッション限定（`agent-v2` 作業者・自動 `pm-triage`・未信頼本文は対象外；Phase 1 PR `#2213`〜`#2216` マージ完了または `2026-12-24` JST で自動失効）で、`L-116` 一時緩和（キルスイッチ `off` のまま不整合チケット整理）および `L-122` 範囲内の極短時間切替停止を認可する。恒久方針として (1) `oc-bridge`（`pm-work/project-bridge/src/index.ts`）のスマートデッドロックサーキットブレーカーに限り `L-117` 無停止条項を部分改定（`HRN-02`/`GHS-01`/`GHS-02`）、(2) 本番 `deploy:` ジョブ単位 `permissions:`（`contents: read`・`actions: read` 明記）に限り `app-ci.yml` `185` 行・`engine-build.yml` `365` 行上限を認可（`GHS-06`）、(3) `pm-triage.yml` `issues:closed` 絞り込み（`HRN-03`、`oc-bridge[bot]` 未信頼維持）および `decompose-request` 1 サイクル上限 `3` 回（`GHS-12`）、ならびに Phase 1 保護強化（`HRN-01` 等）を後続 PR（`#2214`〜`#2216`）で実装する（詳細仕様は `docs/HARNESS_V2.md` §2）。
- `L-135`（一時的なローカル監査ドキュメント用 `local-docs/`、運用セッション要約、PR `#2212` 実装済み・`L-134a` 記録）: Git 無視設定されたトップレベル `local-docs/`（`local-docs/README.md` のみ追跡）を依頼者配置の一時ローカル資料専用とし、製品コード・CI・ビルド・テストは配下の非追跡ファイルに依存しない。
- Git・作業環境・用語規律:
  - commit 名義を変更しない。commit・タグ・PR へ AI 署名行を付けない。
  - 不要なブランチを作らない。他プロジェクト・portal・依頼者資格情報に触れない。
  - リポジトリ外へファイルや設定を作らない。一時ファイルはリポジトリ内の `.tmp-*` に置き、完了後に削除する。
  - 日本語ドキュメントとコメントでは現代の標準的な IT 用語を使い、独自造語を使わない。

## エージェント自律設計（個別承認未取得・`docs/DECISIONS.md` へ分離）

以下のハーネス運用設計は依頼者指示（`pm-work/ledger/instructions.tsv`）ではなく、`L-025`・`L-130`・`L-131` に基づくエージェント自律設計（個別承認未取得）です。詳細は `docs/DECISIONS.md` と `docs/HARNESS_V2.md` §2 を参照します。

- **`L-129` 信頼境界・5 段階機械検証ゲート・ベストエフォート重複排除**（ADR-001、PR `#1992`・`#2057`）。
- **`L-130` 孤立作業者の 180 分超過自動復旧**（ADR-002、Layer 4b `#2078`・Layer 4c・Layer 4d）。
- **`C-03` Trusted-Operator HEAD E2E 検証フロー**（ADR-003、PR `#2105`）。
- **`L-132` BSM `OPENCODE_CONFIG_CONTENT` 境界設計**（ADR-004、PR `#2152`；単一全体 `::add-mask::$mask_val` と無改変透過は依頼者明示追記に基づく）。
- **`L-133b`/`L-133c` Trusted-Operator Data-Only `setup-external-extra`**（ADR-005、PR `#2194`・`#2200`）。

## 一次ソースドキュメント一覧（重複記述の禁止）

詳細仕様は下記の各ドキュメントへ一元管理し、本書へ重複転記しない。

| ドキュメント | 役割と対象範囲 |
|---|---|
| `pm-work/ledger/instructions.tsv` | **依頼者の不変指示台帳**（`L-001`〜`L-135`）。変更禁止の根拠一覧。 |
| `docs/DECISIONS.md` | **エージェント自律設計 ADR**（依頼者個別承認未取得の運用設計: `L-129` 信頼境界、`L-130` 180 分自動復旧、`C-03` Trusted-Operator HEAD E2E、`L-132` BSM 境界、`L-133b` データ専用 `setup-external-extra`、再試行・エスカレーション閾値、`PEX-01` 案 B 確定）。 |
| `docs/HARNESS_V2.md` | **ハーネス・CI・`oc-bridge` 運用アーキテクチャ**（ワークフロー設計、Project `#3` 状態遷移、`L-110`/`L-120`/`L-128` Dependabot 自動マージ、`L-115`/`L-117`/`L-118`/`L-119`［`BRIDGE_STATE_KV`・`reconcileKillSwitchResume`］/`L-121`/`L-126` 自律運用とキャッシュ `hyb-cache-v3`・`br-cache-v2`、`L-123`/`L-125`/`L-133`/`L-133b` 外部入力配管、`L-134`/`L-135` 監査対処と `local-docs/` 方針）。 |
| `pm-work/plan.md` | **製品ロードマップと最新実測分母**（C-1〜C-6 の受理条件、`L-035` 配信の方針、完全移植分類 A/B/C、機械生成可能な C-4 定義一括化と個別不具合修正の単一 `M` 粒度、`pm-triage` 起票ガードレール）。 |
| `pm-work/AGENTS.md` | **PM・ハーネス保守担当の運用規律**（`L-116` プロダクト不干渉境界、`L-122` キルスイッチ非常用ブレーキ専用規律、継続的な監視・改善ループ）。 |

## GitHub 登録設定とディレクトリ構成

- Secrets: `R2_CACHE_ASSETS_ACCESS_KEY_ID`、`R2_CACHE_ASSETS_SECRET_ACCESS_KEY`、`R2_ARTIFACT_ACCESS_KEY_ID`、`R2_ARTIFACT_SECRET_ACCESS_KEY`、`CLOUDFLARE_API_TOKEN`、`GH_APP_CLIENT_ID`、`GH_APP_PEM`、`GH_REVIEW_APP_CLIENT_ID`、`GH_REVIEW_APP_PEM`、`BWS_ACCESS_TOKEN`（`L-132`）
- Variables: `OPENCODE_MODEL`、`OPENCODE_MODEL_SLOW`、`OPENCODE_OIDC_CLIENT_ID`、`CLOUDFLARE_ACCOUNT_ID`、`GH_APP_INSTALLATION_ID`、`GH_REVIEW_APP_INSTALLATION_ID`
- `app/`・`lift/`・`ci/`・`inputs/`: 製品コード・変換器・ランタイム・インストーラ入力表
- `tools/`: 製品検査ツールとハーネス V2 ツール（`tools/harness-v2/`、`tools/e2e/`、`tools/perf-gate/`、`tools/plugin-run/`）
- `guard/`・`spec/`: ガードスクリプト（`judge.sh`・`scan.sh`・`flags.sh`・`deploy-lint.sh`）とテスト群
- `docs/`: ハーネス運用アーキテクチャ（`HARNESS_V2.md`）およびエージェント自律設計 ADR（`DECISIONS.md`）
- `local-docs/`: 依頼者配置の一時ローカル資料置き場（`local-docs/README.md` のみ Git 追跡、コード・CI 非依存、`L-135`）
- `pm-work/`: PM 運用規律（`AGENTS.md`）、現行計画（`plan.md`）、状態管理ブリッジ（`project-bridge/`）、指示台帳（`ledger/instructions.tsv`）
- `.github/workflows/`: `agent-v2.yml`、`app-ci.yml`、`engine-build.yml`、`pr-review.yml`、`pm-triage.yml`、`quarantine.yml`
- `.github/actions/`: `deploy-worker`、`restore-engine-worker`、`restore-external-extra`、`run-e2e`、`run-perf-gate`、`save-engine-caches`、`setup-dependabot-engine`、`setup-engine-assets`、`setup-engine-toolchain`、`setup-external-extra`、`setup-opencode`、`setup-r2`、`setup-worker-e2e`、`verify-dependabot-engine`
