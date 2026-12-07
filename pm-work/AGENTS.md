# pm-work/AGENTS.md — PM・ハーネス運用規律（L-116）

このファイルは、Signature Studio のハーネス・GitHub Actions ワークフロー・`oc-bridge`（`pm-work/project-bridge/`）・PM 計画資料を保守・監視・改善する全エージェントが従う運用憲法です（ルートの `AGENTS.md` および `pm-work/ledger/instructions.tsv` `L-115`・`L-116` と併せて適用します）。

## 1. キルスイッチ運用規律（必須・L-116）
- ハーネス、GitHub Actions ワークフロー、Composite Action、または `pm-work/project-bridge/`（`oc-bridge`）の変更・デバッグ・設定確認に着手する**前に**、必ずローカルの `cf` CLI で `KILL_SWITCH_KV` の `agent_kill_switch` を `"on"` に切り替える（例: `cf kv keys put agent_kill_switch --body on`）。
- 切り替え後、`GET /kill-switch` が `{"enabled":true}` を返すことを確認してから変更作業に入る。
- `wrangler` CLI の実行は厳禁とし、Cloudflare のアカウント ID・KV Namespace ID（32 桁 16 進数）・ホスト名・ベンダー名を Git 管理ファイルへ一切記載しない（`L-005`・`L-006`・`L-032`）。
- 関連するすべての修正 PR が Merge Queue 経由で `main` にマージされ、Cloudflare Workers Builds のデプロイおよび本番動作確認が完了するまで `agent_kill_switch` を `"on"` のまま維持する。
- 全検証が完了した後にのみ `cf kv keys put agent_kill_switch --body off` で解除し、`GET /kill-switch` == `{"enabled":false}` および未着手・未ブロックタスクの自律起動を確認する。

## 2. 厳格な非介入境界（プロダクトチケット不干渉・L-116）
- ハーネス保守・監視担当エージェントは、**プロダクト開発チケットおよび作業者 PR に一切介入しない**。
  - プロダクト Issue の作成・クローズ・本文編集・コメント投稿を行わない。
  - GitHub Project `#3` のステータス・サイズ・依存関係を手動で変更しない。
  - 作業者 PR（`agent/issue-*`）の編集・再実行コメント・手動マージ・手動リベースを行わない。
- 業務範囲は **100% ハーネス、ワークフロー、Composite Action、`pm-work/project-bridge/`、E2E・計測ツール、ガード、テスト、および運用ドキュメント**（`pm-work/AGENTS.md`・`pm-work/README.md`・`AGENTS.md`・`docs/HARNESS_V2.md`・`pm-work/ledger/instructions.tsv`）の品質向上と監視のみに厳格限定する。

## 3. イベントチェーン無デッドエンド原則と L-115 の遵守
- Issue 作成 → 作業者実行（`agent-v2.yml`）→ PR 作成 → CI / CodeQL / LLM レビュー（`app-ci.yml`・`engine-build.yml`・`pr-review.yml`）→ Merge Queue → `main` マージ → 後続タスク起票・ブロック解除・スタック PR 更新（`pm-triage.yml`・`oc-bridge`・`restack-children`）の全遷移をイベント駆動で確実に連鎖させ、途切れや無言停止（デッドエンド）をゼロにする。
- `L-115` を厳守し、停止中チケット・`In progress`・`In review`・`pm-decomposed` 状態を定期タイマーで再起動する仕組みは導入しない。定期実行は `oc-bridge` Workers 側の `scheduled()`（`*/2 * * * *`）による `KILL_SWITCH_KV` 監視および未着手・未ブロック `Backlog`/`Ready` タスクの起動のみに限定する（人工的な同時実行上限は `L-117` により廃止し、単一スイープあたりの起動数のみ技術的安全上限 `maxLaunchesPerSweep=20` で制限。`In progress` は読み取り専用観測のみで再起動しない）。
- 障害復旧（`select-and-route` 失敗時のフォールバック報告、自動マージの短時間反映待ち・再試行・CodeQL 後着時の紐付き Issue 経由 `auto-merge:recheck`、`pr-review` クラッシュ時の紐付き Issue 経由 `pr-review:rerun`（120 秒クールダウン）、スタック子 PR 更新競合時の `restack-conflict`、`pm-triage` の検証失敗時 1 回リトライおよび枯渇時 `replenish`、Merge Queue 退去時の `clean_merge` 短絡、`ci-failure` チェック診断＋失敗 Actions ジョブ最大 3 件のログ抜粋注入、非停止 `decompose-request` による前提タスク分解と `Backlog`/`In review` 競合保護、`OPENCODE_MODEL_SLOW` 単発実行後の `OPENCODE_MODEL` 無停止継続、および `perf-gate` 起動タイムアウト診断）はすべてイベント駆動で実装し、作業者・ワークフロー・`oc-bridge` 全体で再試行回数上限によるサーキットブレーカー停止を行わない（`L-116`・`L-117`）。

## 4. 継続的な改善 ↔ 監視ループ
- 1 回の修正マージで完了とせず、本番の監視とハーネス改善を継続的に往復する。
- 監視対象: GitHub Actions 実行履歴（`agent-v2`・`app-ci`・`engine-build`・`pr-review`・`pm-triage`・CodeQL）、Merge Queue、および `oc-bridge` の挙動とテレメトリ。
- 失敗・フレーク・停滞・PM/作業者ハーネス欠陥を観測した場合は、プロダクトチケットへ手動介入せず、ただちにキルスイッチを `"on"` にして原因を特定し、テスト付きのハーネス修正 PR を投入して再発を恒久防止する（例: `tools/plugin-run/flp.mjs` の `EV_NEW_PLUGIN` 212 保持・`EV_PLUGIN_PARAMS` 213 除去、`plugin-run`/`welcome-flow` の使い捨て `--user-data-dir` 既定コンテキストによるディスク OPFS 利用、`tools/e2e/lib/flow.mjs` と `file-open-demo.mjs` の `fileDlg.history` `answered` 検証および診断強化、`prepare-worker-branch.sh` の `--allow-escape-sequences` ログ取得・`allow_unchanged_pr_diff` 経由の CI 再実行復旧・マージ後 `place-plugin-dlls.mjs --root "$PWD"` 配置、`tools/plugin-run/run.mjs`・`tools/smoke/welcome-flow.mjs`・`tools/boot-check/boot-bundle.mjs` の厳格な合格条件ベース終了コード判定、`guard/judge.sh` によるプラグイン／シード／レイアウト変更時の `ss-build` 単体テスト自動実行、`r13` の段階的カーソル退避（`parkPointer`）によるトップバーホバーヒント安定化と `r15` の Escape 専用ポップアップ閉鎖確認（`dismissPopups`）＋再フォーカスによる `4k-dpr2` 回帰 E2E 安定化、`model-router.mjs` の `extractFailureLogExcerpt` による Actions セットアップメタデータ除外と末尾エラー保全、`guard/judge.sh` の `lift/**/*.rs` に対する `accept` 前 `cargo fmt --check`、および `tools/e2e/lib/flow.mjs` の `openProjectFile` ペイロード検証（`kind`/`files`/`bytes`）と共通デモオープン診断・`dismissProblemsOnWait` 統一、`model-router.mjs` の `extractJudgeDiagnostics` / `formatAttemptFailureExcerpt` による `judge.txt` 失敗行保全・冗長 `diff-review.md` `PASS` 省略と `DECOMPOSE_RETRIGGER_INTERVAL = 3` による未分解 Issue の再分解要求、`rust-ss-build-v3` / `hyb-cache-v2` への更新と `run-engine-pre.sh` / `restore-engine-worker` の秒精度 `mtime` 正規化およびキャッシュ完全一致時の `cargo build --release` スキップによる 44/44 `hyb-cache` ヒット復旧、ならびに `tools/plugin-run/run.mjs` の `EngineStop` オブジェクト準拠 `formatEngineStopStderr` / `selectFailEngineLogLines` / `reportAttemptOutput` / `selectTargetAttempt` による未インスタンス化候補（別プラグイン起因の `engineStop` を含む）失敗ダンプ・停止出力遅延確定と `model-router.mjs` の複合停止キー重複除去・無害な `act1-net`/`filedlg`/起動・ウィンドウテレメトリ除外・`act1-net` エラー重複除去・2 段階優先度による停止アドレス診断保全、`r21` の `openSettingsWithFocus` による `TFruityLoopsMainForm` 事前フォーカス＋3 回再試行）。

## 5. PM ドキュメント衛生
- `pm-work/plan.md` が現行ロードマップの唯一の正本である（`L-033`）。
- `pm-work/issue-drafts/`・`pm-work/findings/`・`pm-work/old-tasks/`・`pm-work/inputs/` は過去の調査・作業ログ（歴史的アーカイブ）であり、現在の `HEAD` の実コードと照合せずに内容や廃止済み旧識別子（`L-104` 違反の旧称等）を引用・転記してはならない。
- 新規作成・更新するすべてのドキュメントおよびコードで、`guard/scan.sh` 指摘ゼロ・`L-104` 旧称ゼロ・現代の標準的な IT 用語（独自造語禁止）を維持する。
- `pm-triage` の起票粒度・サイズ基準は `L-037`・`L-118` を遵守する: `Size` は `S`（クラッシュ修正等の焦点を絞った不具合修正）・`M`（C-4 内蔵プラグインの 1 プラグイン単独追加や領域単位の E2E 網羅。C-4 内蔵プラグインは `agent-v2.yml` の 70 分 `agent` ステップ枠内完走と 60 並列ランナー活用のため必ず 1 プラグイン = 1 `M` タスクで起票。根拠実測は `pm-work/plan.md` 2026-12-07 記録を参照）・`L`/`XL`（不可分な複数サブシステム・大規模設計課題のみ）の 4 段階を実態どおりに使用し、`XS` の 2 秒雑務（未網羅 1〜4 行の E2E 細切れ切り出し、`.tsv` の `not covered` 理由文書き換えのみ）および調査・確認のみのチケット（「〇〇を確認する」「〇〇の症状と原因を突き止める」等。コード読解・存在確認・原因調査は PM エージェント自身が読み取り専用で実施し、具体的な実装・修正タスクのみを起票する）を禁止する。
