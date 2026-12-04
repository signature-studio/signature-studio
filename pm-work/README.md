# pm-work/

PM（計画・運用規律・状態管理ブリッジ・指示台帳）の資料と実装を格納するディレクトリです。

## 現行ファイル・ディレクトリ

| パス | 役割 |
|---|---|
| `AGENTS.md` | PM・ハーネス運用規律（`L-116`: キルスイッチ必須手順、プロダクトチケット不干渉境界、イベントチェーン無デッドエンド原則、継続的改善↔監視ループ、ドキュメント衛生） |
| `plan.md` | 現行ロードマップの正本（完成までに達成する課題一覧、`L-033`）。`pm-triage.yml` が現行 `HEAD` と照合して参照する |
| `project-bridge/` | GitHub Project `#3` 状態管理ブリッジ（Cloudflare Workers、`oc-bridge`） |
| `ledger/instructions.tsv` | 依頼者の指示一覧（`L-001`〜`L-116`） |

## 歴史的アーカイブ（参照専用・HEAD 未検証の転記禁止）

以下のディレクトリ・ファイルは過去の調査・移行時の記録アーカイブです。現在の `HEAD` の実コードと照合せずに仕様・ファイルパス・旧識別子（`L-104` で廃止された旧称等）を引用・コピーしてはなりません。

| パス | 内容 |
|---|---|
| `issue-drafts/` | 過去の Issue 下書きアーカイブ |
| `findings/` | 過去の実測・調査ログ（`survey-c1`〜`c6` 等） |
| `old-tasks/` | 旧タスク本文アーカイブ（`queue-tasks/`・`queue-done/`・`ci-tasks/`） |
| `inputs/` | 過去調査時の静的分類表アーカイブ |
| `milestones.md` | 過去マイルストーン整理メモ |

## 運用ルール
- マイルストーンは GitHub Milestones、タスクは GitHub Issues（Type: `Task`）および GitHub Project `#3` で管理し、各 Issue 本文に受け入れコマンド（単一行の ` ```accept ` ブロック）を含む全情報を記載する。
- ハーネス・ワークフロー・`project-bridge/` の変更・デバッグ時は、必ず `pm-work/AGENTS.md`（`L-116`）に従い、事前にローカル `cf` CLI で `agent_kill_switch` を `"on"` にしてから着手し、プロダクトチケットへの手動介入を一切行わない。
