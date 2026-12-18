# pm-work/

PM（計画・運用規律・状態管理ブリッジ・指示台帳）の資料と実装を格納するディレクトリです。

## 現行ファイル・ディレクトリ

| パス | 役割 |
|---|---|
| `AGENTS.md` | PM・ハーネス運用規律（`L-116`・`L-121`・`L-122`・`L-128`・`L-129`: キルスイッチ非常用ブレーキ専用規律、プロダクトチケット不干渉境界、イベントチェーン無デッドエンド原則、自律バックログ修復方針、ブラウザエラー自動トリアージと遅いハードディスク原則、継続的改善↔監視ループ、ドキュメント衛生） |
| `plan.md` | 現行ロードマップの正本（完成までに達成する課題一覧、`L-033`）。`pm-triage.yml` が現行 `HEAD` と照合して参照する |
| `project-bridge/` | GitHub Project `#3` 状態管理ブリッジおよびブラウザエラー専用 Service Binding RPC `ClientErrorBridge`（Cloudflare Workers、`oc-bridge`、`L-129`） |
| `ledger/instructions.tsv` | 依頼者の指示一覧（`L-001`〜`L-129`） |

## 歴史的アーカイブ（参照専用・HEAD 未検証の転記禁止）

以下のディレクトリ・ファイルは過去の調査・移行時の記録アーカイブです。現在の `HEAD` の実コードと照合せずに仕様・ファイルパス・旧識別子（`L-104` で廃止された旧称等）を引用・コピーしてはなりません。

- `pm-work/findings/`・`pm-work/issue-drafts/`・`pm-work/old-tasks/` は現行の作業ツリーから削除済みです（過去の履歴は本削除コミット以前の git 履歴に永続保存されています。`gen-wave-plugins.mjs` が使用するテンプレートは `pm-work/tools/wave2-template.md` へ移動済み）。

| パス | 内容 |
|---|---|
| `inputs/` | 過去調査時の静的分類表アーカイブ |
| `milestones.md` | 過去マイルストーン整理メモ |
| `tools/` | 一括起票（`create-issues.mjs`）・Wave 2 プラグイン下書き生成スクリプト（`gen-wave-plugins.mjs`）とテンプレート（`wave2-template.md`） |

## 運用ルール
- マイルストーンは GitHub Milestones、タスクは GitHub Issues（Type: `Task`）および GitHub Project `#3` で管理し、各 Issue 本文に受け入れコマンド（単一行の ` ```accept ` ブロック）を含む全情報を記載する。
- ハーネス・ワークフロー・`project-bridge/` の変更・デバッグ時は、`docs/HARNESS_V3.md`（`L-116`・`L-122`）に従い、プロダクトチケットへの手動介入を一切行わない。`KILL_SWITCH_KV` の `agent_kill_switch = "on"` は本番の重大な緊急事態（暴走ループ・大量破損/クォータ浪費・起動停止が不可避な極短時間の本番切替）専用の最終手段として丁重に扱い、通常のハーネス PR 開発・ローカルテスト・CI/Merge Queue 待ちの間は決して `"on"` にしない。
