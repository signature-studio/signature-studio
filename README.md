# Signature Studio

Windows 向け DAW エンジンを x86-64 から WebAssembly へ変換（lift）し、ブラウザ上で動かすプロジェクトです。目標・作業手順・遵守事項は `AGENTS.md`、Harness V2 の詳細な設計とガバナンスは `docs/HARNESS_V2.md` にあります。

## ディレクトリ構成

| パス | 内容 |
|---|---|
| `app/` | フロントエンド（Vite + TypeScript）、WASM エンジンローダー・Web Worker 実行環境・OPFS ファイル管理、配信用ハンドラ（`app/worker/`） |
| `lift/` | x86-64 から WebAssembly へ変換する Rust ワークスペース（`crates/ss-pe`・`ss-decode`・`ss-wasmgen`・`ss-build`・`ss-rt-rust`）、独立クレート `crates/ss-interp`、C/WASM ランタイム（`runtime/`）、ハーネス（`harness/`）、内蔵プラグイン定義（`plugins/`） |
| `ci/` | ツールチェーンバージョン定義（`versions.env`）、成果物ロック（`artifacts.lock`）、DLL 抽出・プラグイン定義（`extract-dlls.tsv`・`plugin-builtin-prefixes.txt`・`external-extra.tsv`・`external-installers.txt`） |
| `inputs/` | プラグイン分類表、インストーラファイル一覧、プロファイル基準などの入力データ |
| `tools/` | E2E スイート（`tools/e2e/`）、パフォーマンスゲート（`tools/perf-gate/`）、A/B 比較（`tools/ab/`）、プラグイン実行検証（`tools/plugin-run/`）、起動検査（`tools/boot-check/`）などの検証ツール |
| `tools/harness-v2/` | Harness V2 の駆動・モデルルーティング・差分検査・LLM レビュー・自動マージ・PM トリアージ用スクリプト群と設定テンプレート（`opencode-v2.jsonc`） |
| `guard/` | 静的検査・ルール判定ツール（`scan.sh`・`flags.sh`・`deploy-lint.sh`・`judge.sh`） |
| `spec/` | ガード・ワークフロー・ハーネス・状態管理ブリッジ・検証ツールのテストスイート（`guard.test.sh`・`workflow.test.sh`・`harness-v2.test.mjs`・`project-bridge.test.mjs` 等） |
| `pm-work/` | ロードマップ正本（`plan.md`）、PM・ハーネス運用規律（`AGENTS.md`・`README.md`）、依頼者の指示一覧（`ledger/instructions.tsv`）、GitHub Project `#3` 状態管理ブリッジ（`project-bridge/`） |
| `docs/` | アーキテクチャ・ガバナンス設計ドキュメント（`docs/HARNESS_V2.md`） |
| `.github/` | GitHub Actions ワークフロー（`.github/workflows/`）、アクション固定ロック（`.github/workflows/actions.lock`）、Composite Actions（`.github/actions/`） |

## ビルドとテスト

### フロントエンド（`app/`）

```bash
npm ci --prefix app
npm run fmt:check --prefix app
npm run lint --prefix app
npm run build --prefix app
npm test --prefix app
npm run test:worker --prefix app
```

### エンジン・リフター（`lift/`）

```bash
cargo fmt --manifest-path lift/Cargo.toml --all -- --check
cargo fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check
cargo clippy --locked --manifest-path lift/Cargo.toml --workspace --all-targets -- -D warnings
cargo clippy --locked --manifest-path lift/crates/ss-interp/Cargo.toml --all-targets -- -D warnings
cargo build --release --locked --manifest-path lift/Cargo.toml
cargo test --locked --manifest-path lift/Cargo.toml -p ss-build
cargo test --locked --manifest-path lift/Cargo.toml -p ss-rt-rust
cargo test --locked --manifest-path lift/crates/ss-interp/Cargo.toml
```

### 状態管理ブリッジ（`pm-work/project-bridge/`）

```bash
npm ci --prefix pm-work/project-bridge
npm run check --prefix pm-work/project-bridge
```

### ガード・ハーネス検証（`guard/`・`spec/`・`tools/`）

```bash
bash guard/scan.sh
bash guard/flags.sh origin/main HEAD
bash guard/deploy-lint.sh
node tools/harness-v2/diff-review.mjs --base origin/main --head HEAD --strict
bash spec/guard.test.sh
bash spec/workflow.test.sh
node --test tools/e2e/test/*.test.mjs spec/ab-*.test.mjs spec/harness-v2.test.mjs spec/perf-gate.test.mjs spec/project-bridge.test.mjs
```

## Harness V2 ワークフロー構成

タスクは GitHub Issues（Type: `Task`）、状態は GitHub Project `#3` の `Status`（`Backlog` → `Ready` → `In progress` → `In review` → `Done`）で管理します。`pm-work/project-bridge/`（`oc-bridge-for-signature-studio[bot]`）が Webhook 等に応じて状態を更新し、実行可能なタスクに対して作業者ワークフローを起動します。

モデルの指定は `OPENCODE_MODEL` と `OPENCODE_MODEL_SLOW` の 2 変数に限定しています（設定テンプレートは `tools/harness-v2/opencode-v2.jsonc`）。通常処理・再試行・レビュー・PM トリアージには `OPENCODE_MODEL` を使用し、`OPENCODE_MODEL_SLOW` は `agent-v2.yml` で継続不能が確定した場合のみの単発フォールバックとして使用します。

ワークフローのトリガーはブランチ・PR・Merge Queue・Issue 系のイベントに限定しており、`schedule`・`workflow_dispatch`・`workflow_run`・`workflow_call`・`pull_request_target` は使用しません。書き込み系の GitHub 操作はすべて `tools/harness-v2/mint-app-token.sh` で発行する GitHub App トークンを経由します。

| ワークフロー | 起動契機 | 役割 |
|---|---|---|
| `.github/workflows/agent-v2.yml` | `issue_comment`（`oc-bridge` の `<!-- project-bridge:run` コメント） | モデルルーティング（`select-and-route`）、隔離された `worker` での実装と `guard/judge.sh` 検証、`open-pr` による `agent/issue-<N>` ブランチへの push と PR 作成、`diff-review`、結果報告（`report`） |
| `.github/workflows/app-ci.yml` | `push`・`pull_request`・`merge_group`・`issue_comment`（Dependabot 起動） | Tier-0 高速ゲート（`tools/harness-v2/run-tier0.sh`）、キャッシュ済みエンジンバンドルを再利用する Tier-1 E2E と Perf Gate、`main` 反映時の本番デプロイ |
| `.github/workflows/engine-build.yml` | `push`・`pull_request`・`merge_group`・`issue_comment`（Dependabot 起動） | エンジン関連変更時のツールチェーン復元・`ss-build` ビルド・バンドル検証・Tier-1 E2E と Perf Gate、`main` 反映時の本番デプロイ、スタック PR の自動更新（`restack-children`） |
| `.github/workflows/pr-review.yml` | `pull_request`・`issue_comment`（Dependabot 起動・再確認・再レビュー） | 信頼済み `main` 上での読み取り専用 LLM コードレビュー、`oc-pm-for-signature-studio[bot]` による Approve / Request changes、全必須ゲート通過後の自動マージ（`tools/harness-v2/run-auto-merge.sh`） |
| `.github/workflows/pm-triage.yml` | `issues`（クローズ時）・`pull_request`（未紐付け PR マージ時）・`issue_comment`（`decompose-request`） | `pm-work/plan.md` と現行コードベースを照合したタスク起票、不要ブロッカー解除、過大タスクの分割、前提タスク分解 |
| `.github/workflows/quarantine.yml` | `pull_request`（`run-quarantine` ラベル付与時） | 領域別の隔離 E2E シナリオを実行する非ブロッキング検証スイート |

## 関連ドキュメント

- `AGENTS.md` — プロジェクト目標（P1/P2/P3）、作業者の手順、依頼者の遵守事項
- `docs/HARNESS_V2.md` — Harness V2 のワークフロー設計、セキュリティ制御、ガバナンス規則
- `pm-work/AGENTS.md`・`pm-work/README.md` — PM・ハーネス運用規律と `pm-work/` 内の構成
- `pm-work/plan.md` — 完成までに達成する課題のロードマップ正本
