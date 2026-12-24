# Signature Studio

Windows 向け DAW エンジンを x86-64 から WebAssembly へ変換（lift）し、ブラウザ上で動かすプロジェクトです。目標・作業手順・遵守事項は `AGENTS.md`、ハーネスの設計と運用は `docs/HARNESS_V3.md` にあります。

## ディレクトリ構成

| パス | 内容 |
|---|---|
| `app/` | フロントエンド（Vite + TypeScript）、WASM エンジンローダー・Web Worker 実行環境・OPFS ファイル管理、配信用ハンドラ（`app/worker/`） |
| `lift/` | x86-64 から WebAssembly へ変換する Rust ワークスペース（`crates/ss-pe`・`ss-decode`・`ss-wasmgen`・`ss-build`・`ss-rt-rust`）、独立クレート `crates/ss-interp`、C/WASM ランタイム（`runtime/`）、ハーネス（`harness/`）、内蔵プラグイン定義（`plugins/`） |
| `ci/` | ツールチェーンバージョン定義（`versions.env`）、成果物ロック（`artifacts.lock`）、DLL 抽出・プラグイン定義（`extract-dlls.tsv`・`plugin-builtin-prefixes.txt`・`external-extra.tsv`・`external-installers.txt`） |
| `inputs/` | プラグイン分類表、インストーラファイル一覧、プロファイル基準などの入力データ |
| `tools/` | E2E スイート（`tools/e2e/`）、パフォーマンスゲート（`tools/perf-gate/`）、A/B 比較（`tools/ab/`）、プラグイン実行検証（`tools/plugin-run/`）、起動検査（`tools/boot-check/`）などの検証ツール |
| `tools/harness/` | Harness V3 の作業者実行・差分検査・LLM レビュー・自動マージ・PM（`pm/`）・デプロイ検証用スクリプト群と保護パス定義（`constants.mjs`） |
| `guard/` | 静的検査・ルール判定ツール（`scan.sh`・`flags.sh`・`deploy-lint.sh`・`judge.sh`） |
| `spec/` | ガード・ワークフロー・ハーネス・状態管理ブリッジ・検証ツールのテストスイート（`spec/ci/`・`spec/harness/`・`spec/bridge/` 等） |
| `pm-work/` | ロードマップ正本（`plan.md`）、`pm-work/` の構成説明（`README.md`）、依頼者の指示一覧（`ledger/instructions.tsv`）、GitHub Project `#3` 状態管理ブリッジ（`project-bridge/`） |
| `docs/` | ハーネス設計（`HARNESS_V3.md`）とエージェントの設計判断 ADR（`DECISIONS.md`） |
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
node tools/harness/diff-review.mjs --base origin/main --head HEAD --strict
node --test spec/ci/*.test.mjs spec/harness/*.test.mjs
node --test tools/e2e/test/*.test.mjs spec/ab-*.test.mjs spec/perf-gate.test.mjs
```

## Harness V3 の構成

タスクは GitHub Issues（Type: `Task`）で、状態は GitHub のライブ状態（Issue・`blockedBy`・PR・チェック・レビュー・コメント）を唯一の真実源とし、完全ステートレスな `oc-bridge`（`pm-work/project-bridge/`、`KILL_SWITCH_KV` 読取専用のみ・Durable Object ゼロ、`L-140` / `ADR-017`）が GitHub Project `#3` の `Status` へ反映します。`oc-bridge` は `dispatch.yml` だけが受け取る構造化コメントで作業者・PM・再確認を起動します。モデルの指定は `OPENCODE_MODEL` と `OPENCODE_MODEL_SLOW` の 2 変数だけです。書き込み系の GitHub 操作は、すべて `tools/harness/` で発行する GitHub App トークンで行います。

| ワークフロー | 役割 |
|---|---|
| `.github/workflows/ci.yml` | PR・Merge Queue・`main` push の統合 CI（`Merge Gate (app-ci)`・`Merge Gate (engine-build)`）、プレビュー・本番デプロイ |
| `.github/workflows/worker.yml` | 隔離された作業者の実装・判定と PR 作成 |
| `.github/workflows/review.yml` | 信頼済み `main` 上での `oc-pm` LLM レビューと自動マージ |
| `.github/workflows/pm.yml` | タスク補充・前提分解・ブラウザエラーのトリアージ |
| `.github/workflows/quarantine.yml` | 分割実行される隔離 E2E と網羅率の集計 |
| `.github/workflows/dispatch.yml` | `oc-bridge` のコメントを検証して上記へ振り分ける唯一の `issue_comment` ルーター |

トリガー、コメント契約、状態遷移、デプロイ・ロールバック手順は `docs/HARNESS_V3.md` を一次ソースとします。

## 関連ドキュメント

- `AGENTS.md`: プロジェクト目標（P1/P2/P3）、作業者の契約、製品の不変ルール
- `docs/HARNESS_V3.md`: Harness V3 のアーキテクチャと運用手順
- `docs/DECISIONS.md`: エージェントの設計判断（ADR）
- `pm-work/ledger/instructions.tsv`: 依頼者の指示台帳
- `pm-work/plan.md`: 完成までに達成する課題のロードマップ正本
