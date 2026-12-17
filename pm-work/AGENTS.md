# pm-work/AGENTS.md — PM・ハーネス運用規律

このファイルは、Signature Studio のハーネス、GitHub Actions ワークフロー、`oc-bridge`（`pm-work/project-bridge/`）、および PM 計画資料を保守・監視するエージェント向けの運用規律です。
ルートの `AGENTS.md`、依頼者の不変指示台帳（`pm-work/ledger/instructions.tsv`、`L-001`〜`L-135`）、技術仕様（`docs/HARNESS_V2.md`）、およびエージェント自律設計（`docs/DECISIONS.md`）と併せて適用します。

## 1. キルスイッチ運用規律（非常用ブレーキ専用、`L-122`）

- `KILL_SWITCH_KV` の `agent_kill_switch = "on"` は**最終手段の非常用ブレーキ**として扱い、本番の重大な緊急事態（暴走ループ、大量のデータ破損・クォータ浪費、または起動停止が不可避な極短時間の本番切替）にのみ使用する（`L-122` で `L-116` を改定）。
- **通常のハーネス PR 開発**、ローカルテスト、CI 待ち、Merge Queue 待ち、調査・デバッグ作業のために `agent_kill_switch` を `"on"` にしてはならない。ハーネス整備中も GitHub Actions 上のプロダクト作業者を継続稼働させる。
- 重大な本番緊急事態で停止する場合に限り、ローカルの `cf` CLI で切り替える（例: `cf kv keys put agent_kill_switch --body on`）→ `GET /kill-switch` が `{"enabled":true}` を返すことを確認する。
- **`wrangler` CLI および `bws` CLI のローカル実行は厳禁**とする（`L-032`・`L-132`）。また外部エッジ事業者の識別子（32 桁 16 進数・ホスト名）やベンダー名、重複した BSM シークレット UUID を Git 管理ドキュメントへ記載しない（`L-005`・`L-006`）。
- 緊急対処の完了後は直ちに `cf kv keys put agent_kill_switch --body off` で解除し、`GET /kill-switch` == `{"enabled":false}` および自律再開を確認する。
- **`L-134` 監査対処の時限措置（`L-122` との整合・自動失効付き）**: 対話的な信頼済み運用者（`TRUSTED_OPERATOR_LOGINS`）セッションに限り（`agent-v2` 作業者・自動 `pm-triage`・未信頼本文には一切非適用；Phase 1 PR `#2213`〜`#2216` マージ完了または `2026-12-24` JST の早い方で自動失効）、`L-122` の禁止事項（通常のハーネス PR 開発・テスト・CI/MQ 待ち・チケット一括クローズでの `on` 禁止）を全面維持したうえで、(a) キルスイッチ `off` のまま行う方針不整合チケットの `not_planned` クローズおよび必要 PR マージ（`L-116` 一時緩和）、ならびに (b) これとは切り離した `L-122` 範囲内の単回・極短時間（目安 15 分以内）の本番切替停止（完了後ただちに `off` 復帰と `GET /kill-switch` 確認）を認可する。

## 2. 厳格な非介入境界（プロダクトチケット不干渉、`L-116`）

- ハーネス保守・監視担当エージェントは、プロダクト開発チケットおよび作業者 PR へ一切介入しない（ただし、§1 に記載した `L-134` の対話的な信頼済み運用者セッション限定・自動失効付き時限例外による `not_planned` クローズおよび必要 PR マージを除く）。
  - プロダクト Issue の作成・クローズ・本文編集・コメント投稿を行わない。
  - GitHub Project `#3` のステータス・サイズ・依存関係を手動で変更しない。
  - 作業者 PR（`agent/issue-*`）の編集・再実行コメント・手動マージ・手動リベースを行わない。
- 業務範囲はハーネス、ワークフロー、Composite Action、`pm-work/project-bridge/`、E2E・計測ツール、ガード、テスト、および運用ドキュメント（`AGENTS.md`・`pm-work/AGENTS.md`・`pm-work/README.md`・`pm-work/plan.md`・`docs/HARNESS_V2.md`・`docs/DECISIONS.md`）の品質向上と監視に限定する。

## 3. イベントチェーン無デッドエンド原則と境界（`L-115`・`L-119`・`L-120`・`L-128`・`L-130`）

- Issue 作成 → 作業者実行（`agent-v2.yml`）→ PR 作成 → CI / CodeQL / LLM レビュー → Merge Queue → `main` マージ → 後続起票・ブロック解除・スタック PR 更新の全遷移をイベント駆動で連鎖させ、サイレント停止（デッドエンド）を防ぐ。
- GitHub 書き込み系トークン発行は `tools/harness-v2/mint-app-token.mjs` 経由の GitHub App トークンに統一する（`L-109`・`L-111`）。
- `L-115` を遵守し、停止中チケットや `In progress`・`In review`・`pm-decomposed` 状態を定期タイマーで再起動する仕組みは導入しない。定期実行は `oc-bridge` の `scheduled()`（`*/2 * * * *`）による `KILL_SWITCH_KV` 監視と未着手・未ブロック `Backlog`/`Ready` 起動（`sweepUnblocked()`）に限定する。
- `L-117` を遵守し、作業者・ワークフロー・PM 全体で人工的な同時実行上限や再試行回数上限による停止を行わない（技術的安全上限 `maxLaunchesPerSweep = 20` および 120 秒クールダウンのみ維持）。ただし `L-134`（`L-134a` PR `#2217` 記録）により、`oc-bridge`（`pm-work/project-bridge/src/index.ts`）に限った `HRN-02`/`GHS-01`/`GHS-02` スマートデッドロックサーキットブレーカー（後続 PR `#2216` で実装予定；通常の一時的再試行・トリップ前の `L-113` 単発 `OPENCODE_MODEL_SLOW` 昇格・`L-115` 定期再起動禁止を維持し、停止 Issue を `Backlog` で全自動起動から除外）および `GHS-12` の 1 サイクル `decompose-request` 上限 `3` 回（後続 PR `#2215` で実装予定）が部分改定として認可されている。
- `L-119`・`L-120` により、`BRIDGE_STATE_KV` で検知した `"on" -> "off"` 遷移エッジに限り有限ワンショット復旧（`reconcileKillSwitchResume()`、定常ポーリングなし）を許可する。
- `L-130`（依頼者方針）と `docs/DECISIONS.md` ADR-002 に基づき、恒久耐障害性の上で 180 分超過の孤立 `In progress` / 未開始 `Ready` リーフ `Task` を自動復旧する狭い恒久例外を運用する（`actions: read` 非付与を維持、1 回限りの手動暫定対処は禁止）。
- Dependabot 自動マージ（`L-110`・`L-120`・`L-128`）は `app/package*.json` と `lift/**/Cargo.{toml,lock}` を対象に完全自律マージを維持し、`.github/` 等の保護領域は人間マージ境界を保つ。
- 障害復旧・個別修正の詳細仕様および変更履歴（Wave 12 の `EV_NEW_PLUGIN` 212/213 処理、Wave 18〜20 の `EngineStop` 標準エラー整形、Wave 28a の Merge Queue 同一 SHA 退去再確認 `MAX_MQ_RECHECK_PER_SHA`、Wave 30 のアクティブ集合限定キャッシュプルーニング、`save-engine-caches`、`setup-worker-e2e` 等）は `docs/HARNESS_V2.md` §3 を参照し、本書へ重複記述しない。

## 4. PM ドキュメント衛生とバックログ運用（`L-118`・`L-121`・`L-126`）

- `pm-work/plan.md` が現行ロードマップと実測分母の一次ソースである（`L-033`）。
- `pm-work/issue-drafts/`・`pm-work/findings/`・`pm-work/old-tasks/`・`pm-work/inputs/` は過去の歴史的アーカイブであり、現在の `HEAD` 実コードを確認せずに内容や廃止済み旧識別子（`L-104`）を引用・転記しない。
- 新規作成・更新するすべてのドキュメントとコードで `guard/scan.sh` 指摘ゼロ、`L-104` 旧称ゼロ、現代の標準的な IT 用語を維持する。
- チケット粒度・サイズ（`L-037`・`L-118`）は `S`/`M`/`L`/`XL` を実態どおりに使い、`XS` 雑務・`.tsv` 理由文書き換えのみ・調査確認のみの起票を禁止する。
- `L-121`・`L-126` の自律バックログ修復では自動ホットファイルブロックを廃止した `action: "apply" | "noop"` スキーマ、GraphQL ウィンドウ集計（`recentFailedWindowCount` 等、REST ページングゼロ）、多段前提分解（`MAX_DECOMPOSE_PER_ISSUE=3`）、および停滞 `In progress` モノリス分割を運用する。
- `pm-work/plan.md` の完全移植分類（Category A / B / C）に従い、ブラウザ原理上不可の項目、GPU/CLR 基盤未着地の内蔵プラグイン、および `PEX-01` 案 B ゲート未通過段階での外部プラグイン大量個別起票を防止する。

## 5. 主要方針へのポインタとエージェント自律設計の分離

依頼者指示（`pm-work/ledger/instructions.tsv`）と区別し、`L-129`・`L-130`・`C-03`・`L-132`・`L-133b` のエージェント自律設計（個別承認未取得）は `docs/DECISIONS.md`（ADR-001〜ADR-007）および `docs/HARNESS_V2.md` §2 に分離管理する。

- **外部プラグイン入力と OSS 独自 WASM ビルド（`L-123`・`L-124`・`L-125`・`L-133`・`L-133b`）**: `ci/external-extra.tsv` 5 グループ 22 件・`ci/artifacts.lock` 26 行の抽出・検証・lift はすべて GitHub Actions で完結する（`L-009`）。Trusted-Operator Data-Only `setup-external-extra`（`L-133b`）の仕様と残余リスクは `docs/DECISIONS.md` ADR-005 および `docs/HARNESS_V2.md` §2 を参照する。OSS ライブラリ（`#1802` CPython 3.12 等）は独自 WASM ビルドを選択できる（`L-124`）。
- **FL Studio 全データ未同梱 0 バイト是正（`L-127`）**: Wave 33 Stage 1 で `ci/resources-prefixes.txt` を撤去し `RESIDUALS.tsv` 残余列挙基盤を整備済み。`FLVFSIX1` チャンク遅延 VFS・OPFS キャッシュ・CI 網羅性検証の 4 タスク DAG は `pm-work/plan.md` C-3 を参照する。
- **本番ブラウザエラー自動起票・3 択トリアージと遅いハードディスク原則（`L-129`）**: Phase 1（PR `#1992`: `ClientErrorBridge` Service Binding RPC・`pm-triage` 3 択トリアージ）および Phase 2（`#2057`: `app/` 捕捉と転送）ともに実装済み。5 段階の機械検証ゲートとベストエフォート境界は `docs/DECISIONS.md` ADR-001 を参照する。
- **自律運用原則と `C-03` Trusted-Operator HEAD E2E（`L-025`・`L-131`）**: 依頼者が定めた `L-*` 境界を厳守しつつ、エージェント側ハーネス規則の改善は個別承認待ちで停滞させずテストと保護パス境界で自律推進する。`C-03` の詳細と残余リスクは `docs/DECISIONS.md` ADR-003 を参照する。
- **Bitwarden Secrets Manager による `OPENCODE_CONFIG_CONTENT` 注入（`L-132`）**: `plugins` は依頼者が BSM で管理し、コンテキスト・`agents`・`model`・`policies` はリポジトリ管理とする責務分離を守る。対象 UUID・全体 `::add-mask::$mask_val` 例外・無改変透過の実装は `.github/actions/setup-opencode/action.yml` に一元化し、境界設計と残余リスクは `docs/DECISIONS.md` ADR-004 および `docs/HARNESS_V2.md` §2 を参照する。
- **2026-12-17 監査対処方針（`L-134`、運用セッション要約、`L-134a` PR `#2217` 記録）**: `HRN-02`/`GHS-01`/`GHS-02` スマートデッドロックサーキットブレーカー（`PR #2216`）、本番 `deploy:` ジョブ単位 `permissions:`（`contents: read` + `actions: read`）に厳格限定した `app-ci.yml <= 185` / `engine-build.yml <= 365` 行上限（`GHS-06`、`PR #2216`）、`pm-triage.yml` `issues:closed` 絞り込み（`HRN-03`、`oc-bridge[bot]` 未信頼境界維持、`PR #2215`）、`GHS-12` `decomposeRequestCount < 3`（`PR #2215`）、および Phase 1 保護強化（`HRN-01`/`TST-02`/`E2E-04`）を後続 PR（`#2214`〜`#2216`）で実装する。詳細仕様は `docs/HARNESS_V2.md` §2 を参照する。
- **一時ローカル資料用 `local-docs/`（`L-135`、運用セッション要約、PR `#2212` 実装済み・`L-134a` 記録）**: トップレベル `local-docs/`（`local-docs/README.md` のみ追跡、`/local-docs/*` は `.gitignore` で無視）を依頼者配置の一時ローカル監査レポート等専用とする。製品コード・CI・ビルド・テストは非追跡ファイルに依存させない。

## 6. 継続的な改善 ↔ 監視ループ

- 1 回の修正マージで終了とせず、GitHub Actions 実行履歴（`agent-v2`・`app-ci`・`engine-build`・`pr-review`・`pm-triage`・CodeQL）、Merge Queue、および `oc-bridge` テレメトリを継続監視する。
- 失敗・フレーク・停滞・ハーネス欠陥を観測した場合は、プロダクトチケットへ介入せず、また非常用緊急事態でない限りキルスイッチを `"on"` にせず（`L-122`）、テスト付きのハーネス修正 PR で恒久対策を行う。
