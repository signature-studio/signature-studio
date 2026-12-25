# docs/DECISIONS.md — エージェント自律設計の運用 ADR

このドキュメントは、Signature Studio の運用・ハーネス・アーキテクチャにおいて、エージェントが自律的に決定した技術設計（ADR: Architecture Decision Record）をまとめたものです。

## 依頼者指示（`instructions.tsv`）との境界

- **依頼者の不変指示**: `pm-work/ledger/instructions.tsv`（`L-001`〜`L-141`）に記録されています。エージェントは依頼者の指示を独断で改変・上書きしてはなりません。
- **エージェント自律設計（本書）**: `L-025`・`L-130`・`L-131` の自律運用原則に基づき、テストと保護パス境界（人間マージ必須）を通じてエージェントが設計・実装した具体的な閾値、セキュリティ境界、統合方式を記録します。**依頼者による個別承認は未取得**であり、依頼者の不変指示と混同しないよう本書へ分離して管理します。
- ワークフローや `oc-bridge` の現行アーキテクチャは `docs/HARNESS_V3.md`、製品ロードマップと実測分母は `pm-work/plan.md` を参照します。ADR-001〜ADR-007 に残る `tools/harness-v2/` 等の旧パスは決定当時の記録であり、現行の対応先は `tools/harness/` です（ADR-011）。

---

## ADR-001: `L-129` 本番ブラウザエラーの信頼境界と 5 段階機械検証ゲート

- **状態**: 実装済み（Phase 1: PR `#1992`、Phase 2: `#2057`；KV 依存部分は ADR-017 により完全ステートレス化へ置換済み）
- **背景**: 依頼者指示 `L-129` により、本番ブラウザエラーを Workers Service Binding 経由で `oc-bridge` へ転送し、重複統合のうえ自動起票・3 択トリアージ（`not_planned` / `will_fix_at_other_issues` / `ready_for_fix`）を行う仕組みが求められた。
- **決定（エージェント自律設計）**:
  - `oc-bridge` 側は非 HTTPS の内部 RPC `ClientErrorBridge.reportClientError` のみを公開し、`app/wrangler.jsonc` の `previews.services` は未定義のまま維持する。
  - `L-111` の信頼境界を変更せず、`oc-bridge[bot]` はすべての処理で未信頼作成者のまま維持する（`isTrustedIssueAuthor` / `isTrustedIssueUser` 非含有）。
  - `ready_for_fix` から `oc-worker[bot]` 作成 `Task` への昇格は、ペイロード上限（24 KB）・PII/パス/ファイル名サニタイズ・`<untrusted_browser_error_report>` 隔離に加え、5 つの機械検証ゲートで保護する: (1) リポジトリ実在パス検証、(2) 作業者禁止パス拒否（保護パスは人間への引き継ぎ）、(3) 線形 O(n) かつ `$` 全面禁止の固定プレフィックス `accept` 検証、(4) `L-104` / `guard/scan.sh`、(5) `L-037` / `L-118` 粒度・サイズ検証。
  - KV バースト上限（10 分あたり目安 10 件、KV 障害時 fail-closed）および POST 直後の GitHub Search 双方向重複調整は結果整合性下のベストエフォートとして運用する。
- **残余リスク**: 同時到達時の GitHub Search 双方ミスによる孤立重複は自動回収されない。昇格済み `Task` 本文も未信頼入力として扱い、隔離作業者 VM・`diff-review --strict`・独立 `oc-pm` レビュー・Merge Queue で多層防御する。

## ADR-002: `L-130` 孤立作業者の 180 分超過自動復旧（Layer 4b / 4c / 4d）

- **状態**: Harness V3（ADR-011）および完全ステートレス `oc-bridge`（ADR-017）へ置換済み（旧実装: Layer 4b PR `#2078`・Layer 4c/4d 拡張）
- **背景**: 依頼者指示 `L-130` により、Layers 1〜3 の恒久耐障害性（`#1906`・`#2031`・`#2034`・`#2049`・`#2058`）の上で、1 回限りの手動復旧ではない狭い恒久的な自動復旧例外を設ける方針が示された。
- **決定（エージェント自律設計）**:
  - `oc-bridge` の `scheduled()`（`*/2 * * * *`）内で `agent_kill_switch === "off"` 時のみ動作し、`L-111` を維持して `actions: read` 権限を一切追加しない。
  - タイムアウト閾値を **180 分（3 時間）厳密超過** とする（`agent-v2.yml` の直列ジョブ上限合計 `10+135+10+10+10 = 175 分` を厳密に超過する数学的根拠に基づく）。
  - Harness V3（ADR-008・ADR-011・`docs/HARNESS_V3.md` §6）では、旧コメント履歴走査に基づく 2 パス復旧（Layer 4b/4c/4d）を廃止し、**1 tick 最大 40 サブリクエスト（`MAX_SCHEDULED_SUBREQUESTS = 40`、`ghRest` リトライおよび全 DO ack/fail/KV 呼び出しを計測する 10 予備枠を含む。`spec/bridge/cron.test.mjs` で検証）** の枠内で、SQLite Durable Object `BridgeStateDO` の (1) キルスイッチ再開ドレイン（`Ready` 起動＋保留中 `InReview` 自動マージ再確認）／定常 `Ready` 起動スイープ（経過 > 5 分）、(2) `Running` リース超過（`> 180m`、1 tick 上限 `maxDeadRecoveriesPerTick = 8`）による `cron.lease_expired` 復旧、(3) 単一 SQLite トランザクション内の永続 Outbox（60 秒 in-flight リース付き）＋ `alarm()` 再送、を実行する。これにより起動トリガー欠損（旧 Layer 4d）を構造的に防止し、コメント履歴の走査を不要にしている。
  - `InReview`・`Backlog`・`Done`・`Halted`（`needs-owner`）・180 分以内の稼働中タスクには触れない。
- **残余リスク**: 180 分超の極端な Actions キュー待ちでも、`dispatch.yml` の `dispatch-worker-<N>` 非キャンセル直列化と `idempotency_key` により重複実行を抑止する。

## ADR-003: `C-03` Trusted-Operator HEAD E2E 検証フロー

- **状態**: 実装済み（PR `#2105`）
- **背景（設計根拠）**: `C-03` により全 E2E 実行を detached `origin/main` へ固定する構成では、`main` 上の E2E が破損した際に修正 PR 自身が `origin/main` の失敗中テストで落ち続けるブートストラップデッドロックが生じ得るため、運用者 PR に限った安全な解除手段を設計した。
- **決定（エージェント自律設計）**:
  - `pull_request` および `merge_group` において、`run-perf-gate` および全 `agent/issue-*`・`dependabot/*`・フォーク・`tools/e2e/` 非変更実行は引き続き detached `origin/main` `$tm` へ 100% 固定する。
  - 検証済み `TRUSTED_OPERATOR_LOGINS` 非 Bot `User` PR のみが `tools/e2e/` を変更し、スコープ内の非運用者 PR が `tools/e2e/` に一切触れていない場合に限り、`run-e2e` で PR HEAD の `tools/e2e/` を実行する（`use_head=true`）。
  - `use_head=true` 時も `tools/e2e/judge.jq` は無条件に `origin/main:tools/e2e/judge.jq` へ fail-closed 固定する。
  - `auto-merge-gate.mjs` で 7 ファイルの `REVIEW_GATE_FILES` および全非作業者 `tools/e2e/` PR を `auto-merge` ラベル有無にかかわらず無条件の人間マージ必須とする。
- **残余リスク**: `judge.jq` は出力 JSONL のみを採点し必須シナリオ集合を検証しないため、`use_head=true` 時は HEAD の `tools/e2e/` が自己評価と `merge_group` 累積採点を行う。`oc-pm` LLM レビューは助言的チェックであり、機械的防御は `REVIEW_GATE_FILES` と非作業者 `tools/e2e/` の無条件人間マージ必須に依存する。

## ADR-004: `L-132` Bitwarden Secrets Manager `OPENCODE_CONFIG_CONTENT` 境界設計

- **状態**: 実装済み（PR `#2152`）
- **背景**: 依頼者指示 `L-132` により、`plugins` は Bitwarden Secrets Manager（`BWS_ACCESS_TOKEN`）で依頼者が管理し、コンテキスト・`agents`・`model`・`policies` はリポジトリ側で管理する責務分離を導入した。また依頼者からの明示追記により、`.github/actions/setup-opencode/action.yml` に限定した無改変 JSONC 全体 `::add-mask::$mask_val` の狭い `L-031` 例外が認可された。
- **決定（エージェント自律設計）**:
  - 独立 Composite Action を増やさず既存の `.github/actions/setup-opencode/action.yml` へ SHA-256 固定 `bws` CLI 取得（最大 10 回指数バックオフ＋ジッター、`EXIT` 時バイナリ削除）を統合し、対象シークレット UUID を同 `action.yml` のみに一元化する（ドキュメントへの重複記載を廃止）。
  - 全 3 OpenCode ワークフローで非 `opencode` `run:` ステップを `exec env -u OPENCODE_CONFIG_CONTENT` で隔離し、`opencode` ステップの `EXIT` trap で `GITHUB_ENV` を消去する。
  - `tools/harness-v2/opencode-v2.jsonc` と `llm-review.mjs` は `OPENCODE_CONFIG_CONTENT` を解析せず、ローカル/ファイルシステム系 `plugin.use`（`/*`・`file://*`・`./*`・`../*`）および `shell:bws*`・`.opencode/*` 編集を拒否し、`.opencode/**` と `spec/setup-opencode-bws.test.mjs` を保護パス化する。
- **残余リスク**: 読み込まれた npm プラグインは `opencode` プロセス内で `OPENCODE_API_KEY` と同一空間で動作し、BSM 指定の npm パッケージにはリポジトリ側ハッシュ固定が及ばない。安全境界はローカルプラグイン拒否、依頼者管理の BSM 内容整合性、および npm レジストリ/公開者信頼境界を含む。

## ADR-005: `L-133b` / `L-133c` Trusted-Operator Data-Only `setup-external-extra`

- **状態**: 実装済み（`L-133b`: PR `#2194`、`L-133c`: PR `#2200`、Valhalla 3 件追加: PR `#2155`）
- **背景**: Wave 35a `C-01` により `setup-external-extra` が全 PR で `origin/main` 固定となっていたため、`L-133` の新規外部インストーラロック行をマージ前に GitHub Actions 上で検証するデータ専用フローが必要になった。
- **決定（エージェント自律設計）**:
  - 信頼済み運用者 PR 向けのデータ専用読込みは `pull_request` 限定とし（`push: main` では引き続き `HEAD` を読み込み、`merge_group` はスキップ）、detached `origin/main` `$tm` 上の `tools/harness-v2/external-extra-mode.mjs` が検証済み `TRUSTED_OPERATOR_LOGINS` 非 Bot `User` PR（`agent/issue-*`・`dependabot/*`・フォーク除外）および通常ファイル（非シンボリックリンク・`100644`）を検証した場合に限り、PR HEAD の `ci/external-extra.tsv` と `ci/artifacts.lock` を読み込む。
  - 実行する抽出スクリプトは常に detached `origin/main` の `$tm/tools/harness-v2/extract-external-extra.sh` に固定し、サイズ・ETag・SHA-256 不一致時は観測値を stderr へ出力して `EXIT` trap で作業ディレクトリを削除し fail-closed 終了する（`L-133c`）。
  - 関連 5 ファイル（`setup-external-extra/action.yml`・`extract-external-extra.sh`・`external-extra-mode.mjs`・`ci/external-extra.tsv`・`ci/artifacts.lock`）を `REVIEW_GATE_FILES` へ追加し無条件の人間マージ必須とする。
- **残余リスク**: `pull_request` ではワークフロー/アクション YAML 自体は PR マージコミットから読み込まれる（非運用者 `.github/` 編集は Rule 6・`verify-merge-group.mjs`・`REVIEW_GATE_FILES` で阻止）。また非運用者・`agent/issue-*` PR はマージ前検証の対象外となる。

## ADR-006: モデルエスカレーション・再分解・再試行制御の実装閾値

- **状態**: Harness V3（ADR-011）および完全ステートレス `oc-bridge`（ADR-017）へ置換済み（`L-113`・`L-117`・`L-119`・`L-126`・`L-134` 実装パラメータ）
- **決定（エージェント自律設計）**:
  - `OPENCODE_MODEL_SLOW` 単発起動および自動停止閾値は ADR-011 により Harness V3 の値（同一失敗 4 回、実質失敗 12 回、異なる head SHA の `oc-pm` `CHANGES_REQUESTED` 10 回、単発 `OPENCODE_MODEL_SLOW` 後に `Halted` へ遷移、`stage=infra` は実質失敗へ計上せず同一署名連続 8 回のみ `infra_loop` で停止、pre-agent `task-accept.mjs` 拒否の `stage=spec` はリトライ 0 回で即時 `spec_invalid` 停止）へ置き換えた（`docs/HARNESS_V3.md` §3）。
  - 前提分解（`pm` `mode=decompose`）: Issue 単位最大 `maxDecomposeRequests = 3` / `maxPmDecomposed = 3`（1 回 1 件、`MAX_ISSUES_PER_DECOMPOSE = 1`、`L-126`）、実質失敗 3 回ごと（`decomposeCadence = 3`）。
  - `oc-bridge` 制御上限: 1 tick 最大 40 サブリクエスト（`MAX_SCHEDULED_SUBREQUESTS = 40`、`ghRest` リトライおよび全 DO ack/fail/KV 呼び出しを含む 10 予備枠、`spec/bridge/cron.test.mjs` で検証）、1 スイープ最大起動 `maxLaunchesPerSweep = 20`、キルスイッチ再開最大 tick `maxResumeTicks = 10`、`auto-merge` 再確認クールダウン 120 秒、Merge Queue 同一 SHA 退去再確認上限 `maxMqRecheckPerSha = 1`（初回かつチェック緑・承認済み・非 dirty なら `review-recheck` `auto-merge` を 1 回のみ再送し、2 回目以降または競合時は `merge-conflict` 復旧へ昇格）。
  - Merge Queue の双方向退去・マージ後解放（Dependabot ↔ agent PR）は `BridgeStateDO` の SQLite テーブル（`issues` / `dependabot_prs`）とクールダウン制御で実装し、Path B の統一マーカー `<!-- harness-v3:dispatch {json} -->`（`target=review-recheck` / `target=dependabot-ci`、`reason=dequeued-release`）で起動する。旧 `<!-- project-bridge:* source=dequeued -->` マーカーと `dependabot-pr.mjs` の旧コメント解析は `L-103` に従い撤去した。
- **注記**: 依頼者指示 `L-134` に基づくスマートデッドロックサーキットブレーカーと `decompose` 上限 `3` 回の確定パラメータは本 ADR および ADR-011・ADR-017・`docs/HARNESS_V3.md` §3 に一元管理する（`L-140` ステートレス化で追加した `pmActiveWindowMs = 45m`・`autoMergeRetryAfterMs = 5m`・`maxAutoMergeRechecksPerSha = 4`・`reviewEnsureGraceMs = 3m`・`maxReviewEnsurePerSha = 2`・`maxDependabotCiDispatchesPerSha = 2` は ADR-017 を参照、`maxMqRecheckPerSha = 1` の 2 回目退去→`merge-conflict` 昇格規則は変更なし）。

## ADR-007: 外部プラグイン統合方式の確定 — 案 B（ゲスト内 Fruity Wrapper 一本化、`PEX-01`）

- **状態**: 決定済み（2026-12-17、`pm-work/plan.md` C-5 と同期）
- **背景**: 外部 VST3/VST2 統合において、案 A（別 Worker 単体ホスト: `app/src/plugins/`・`lift/harness/web/mt1/plugin-worker/`・`lift/harness/vst3a/`）と案 B（ゲスト内 `Fruity Wrapper` 経由の `LoadLibrary` + 共有ランタイム）が未決のまま並立し、双方が FL ミキサー/チャンネルへ未接続（到達 0 / 25 製品）の状態が続いていた。案 A は 1 インスタンスあたり初期線形メモリ 640 MiB 消費（`lift/harness/web/mt1/plugin-worker/build.sh:18,235` の `INITMEM=$((0x28000000))`）、UI ウィンドウ未接続（`IPlugView` 不在）、状態保存不可（読取専用 `IBStream`）、共有コア/複数モジュール不可、VST2 非対応という構造的制約を持つ。
- **決定（エージェント自律設計）**:
  - 外部プラグイン統合は **案 B（ゲスト内 `Fruity Wrapper` 経由の `LoadLibrary` + エンジン共有ランタイム）** に一本化する。
  - 実行時に未接続となっている案 A の単体 Worker ホスト実装（`app/src/plugins/`・`lift/harness/web/mt1/plugin-worker/`・`lift/harness/vst3a/`、および `lift/crates/ss-build/src/main.rs` が遅延バンドルへ含めている `plugins/{ott,serum2,vital}.wasm` の配信）は、関連テスト・計測スクリプト（`app/test/unit/plugins-ott.test.ts`・`app/test/unit/plugins-protocol.test.ts`・`tools/plugin-run/measure.mjs`・`lift/harness/web/mt1/plugin-worker/build.sh`）と同一コミットで削除する独立した `L-103` / Rule 9 整理タスクとして廃止する。
  - 残り 24 製品へ展開する前に、(1) `external-extra` の製品ビルド接続（`PEX-20`）、(2) Fruity Wrapper 未応答 33 import 解消と E2E 4 本合格（`PEX-04`/`PEX-18`）、(3) 代表 1 製品を FL の中で UI 表示・音声出力・`.flp` 状態保存・P3 音切れ 0・各 DPR 描画確認・E2E 合格まで一貫して通すこと、を前提ゲートとして完了させる。

## ADR-008: Harness V3 の起動経路 — Path B 単一コメントルーター（Path A は将来切替）

- **状態**: 採用（Harness V3 カットオーバー PR で実装；`/internal/report` 廃止およびステートレス化は ADR-017 により置換済み）
- **背景**: 旧トポロジーでは 5 本のワークフローがすべて `issue_comment: created` で起動していた。そのため 1,000 run 中 877 run が `skipped` になり、ボットの合図コメントは 1 日約 7,000 件に達していた（`GHS-16`）。`workflow_dispatch` で直接起動する案（Path A）には `oc-bridge` への `actions: write` 付与が必要だが、`L-111`・`L-120` の最小権限を変えない方針を優先した。
- **決定（エージェント自律設計）**:
  - `issue_comment` を受けるのは `.github/workflows/dispatch.yml` 1 本だけとする。ジョブ単位で作成者 `oc-bridge-for-signature-studio[bot]` と 1 行目のマーカー `<!-- harness-v3:dispatch {json} -->` を検証し、`workflow_call` で `worker.yml`・`pm.yml`・`ci.yml`（Dependabot）・`review.yml`（再確認）へ振り分ける。JSON 契約と検証規則は `docs/HARNESS_V3.md` §5 を一次定義とする。
  - 作業結果の報告は `oc-worker-for-signature-studio[bot]` が Issue へ投稿する `<!-- harness-v3:report {json} -->` コメントだけで行う。Actions からは `POST /internal/report` を呼ばない（新しいリポジトリシークレットが必要になるため）。
  - `oc-bridge` の `DISPATCH_MODE` は現行 `comment-router`（Path B）のみを実装し、未実装の `workflow-dispatch` が指定された場合は fail-closed で拒否する。将来 `actions: write` が付与されて Path A へ移行する場合は、`worker.yml`・`pm.yml`・`review.yml`・`ci.yml` の `workflow_dispatch` トリガー追加、`guard/deploy-lint.sh`、`spec/ci/workflows.test.mjs`、`oc-bridge` のディスパッチ実装を同一コミットで改定する。
- **残余リスク**: 人間のコメントでも `dispatch.yml` は起動して `skipped` になる（1,000 run あたり約 100〜150）。また、マーカーを偽装したコメントは作成者フィルタだけで拒否している。

## ADR-009: 本番 R2 アセットの世代保持（D3）

- **状態**: 一部実装（`--no-prune` アップロードを Harness V3 カットオーバー PR で導入。世代単位の削除処理は製品側の後続タスク）
- **背景**: 本番デプロイのたびに旧 R2 アセットが即座に削除され、開いているタブで遅延チャンクが 404 になっていた。ロールバックにも約 45 分の再ビルドが必要だった（`DLV-02`）。`L-103` は旧コードと旧アセットの同時削除を求めているが、その目的は互換レイヤーを残さないことにある。直前に配信していた世代を一定時間残すことは互換シムに当たらない。
- **決定（エージェント自律設計）**:
  - 本番 `signature-studio-assets` には、直近 3 世代の本番マニフェストが参照するアセット、または公開から 72 時間以内のアセットを残し、それより古い世代だけを削除する。
  - デプロイ順序は「アセットを `--no-prune` でアップロード → Worker をデプロイ → マニフェストを切替 → 保持範囲外の世代を削除」とする。`ss-build` に世代保持の削除処理が入るまでは削除を行わない。
  - 旧世代はロールバックと開いているタブのためだけに残す。製品コードに旧フォーマットの読込や旧 API への分岐を追加することは引き続き禁止する（`L-103`・`L-108`）。
- **残余リスク**: 削除処理が入るまでは R2 使用量が単調に増える。

## ADR-010: 回復可能な実行時エラーの FL ネイティブダイアログ通知（D4）

- **状態**: 採用（実装は製品側の後続タスク）
- **背景**: ホスト・OPFS・ストレージへの書き込み失敗は、黙って失敗するか、`ss_stop` で DAW 全体を止めるかの二択になっていた（`WEB-07/10/11`、`COM-03`）。`L-106` は `app/` 内に独自の UI・バナー・モーダルを作ることを禁じている。
- **決定（エージェント自律設計）**:
  - 回復可能な実行時エラー・OPFS エラー・ストレージエラーは、ゲスト内の FL Studio 自身の `MessageBoxW` ダイアログで通知する。Web 側の独自モーダル・バナー・トーストは作らない（`L-106` を守る）。
  - 回復できないエラーに限り従来どおり停止する。本番ブラウザエラーの自動起票（`L-129`）とは併用する。
- **残余リスク**: `MessageBoxW` の再入やモーダルループがオーディオスレッドを妨げないことを、E2E と `perf-gate` で確かめる必要がある（`L-105`）。

## ADR-011: Harness V3 トポロジーとモジュール化された仕様テスト

- **状態**: 採用（Harness V3 カットオーバー PR とブリッジ PR で実装；`BridgeStateDO`・影 KV・`/internal/seed` 部分は ADR-017 により完全ステートレス化へ置換済み）
- **背景**: 依頼者は `L-136` で、監査対応はリポジトリ全体の再構築であり GitHub Actions 全体の再設計を伴い得ると明言した。これに基づき、11,441 行の単一ファイル `oc-bridge`、5 本のワークフローによる `issue_comment` の連鎖、43,093 行の文字列・行数ロック型の仕様テストを、パッチの積み重ねではなく置き換える。
- **決定（エージェント自律設計）**:
  - ワークフローは `ci.yml`・`worker.yml`・`review.yml`・`pm.yml`・`quarantine.yml`・`dispatch.yml` の 6 本とする。`workflow_call` は再利用ワークフローに限り、`workflow_dispatch` は `quarantine.yml` に限る。`L-039` のトリガー条項（`agent.yml` 前提）は `L-136` によって置き換えられたものとして扱い、台帳 5 列目に `superseded:L-136;adr:ADR-011` と記録する。
  - 必須チェック名 `Merge Gate (app-ci)`・`Merge Gate (engine-build)` は `ci.yml` から出し、ruleset は変更しない。外部 `uses:` はすべて 40 桁 SHA で固定する。ジョブ単位の `permissions:`、インライン `run:` 15 行以下、処理本体を `tools/harness/` に置くことは、`guard/deploy-lint.sh` と `spec/ci/workflows.test.mjs` が構造的に検査する。旧来の YAML 行数上限は廃止する。
  - `oc-bridge` は SQLite Durable Object `BridgeStateDO` と純粋な状態機械へ置き換える。停止閾値は同一失敗 4 回、実質失敗 12 回、CHANGES_REQUESTED 10 回とし、`OPENCODE_MODEL_SLOW` への切替は 1 回に限る（`L-113`・`L-134`）。これにより ADR-006 の閾値は置き換えられる。KV キーは `L-103` に従い V3 専用名前空間（`v3:client_error_fp:`・`v3:client_error_window:`・`v3:kill_switch_resume`）へ分離し、旧 V2 キーの読込経路を一切置かず、切替後に旧 KV キーを明示削除する。`pm-work/project-bridge/wrangler.jsonc` の廃止（`cf` CLI `cloudflare.config.ts` 移行、`L-103`）に限り `guard/flags.sh` に単一ファイル除外を置く（`spec/ci/guard.test.mjs` で保護維持を検証）。DO SQLite には外部からの直接書込経路がないため、空 DO の初回初期化・障害復旧用の恒久的な運用者ルート `POST /internal/seed`（`BRIDGE_INTERNAL_SECRET` HMAC 必須・insert-only・`authorTrusted` 既定 `false`・`InReview` は `activePrNumber`/`activePrSha` 必須・`Running` はリース自動設定）を備える。
  - ハーネス用スクリプトは `tools/harness-v2/` から `tools/harness/` へ移し、保護パスの一次定義は `tools/harness/constants.mjs` に一本化する。`L-025` に従い CODEOWNERS は置かない。
  - 仕様テストは `spec/ci/`・`spec/harness/`・`spec/bridge/` の振る舞いテストへ置き換える。台帳 5 列目は構造化された値（`guard:`・`test:`・`ruleset:`・`workflow:`・`manual`・`superseded:`・`adr:`）とし、`spec/ci/ledger.test.mjs` が参照先の実在を検査する（`HRN-18`）。
  - ドキュメントは `AGENTS.md`（作業者契約、10,240 バイト未満）、`pm-work/ledger/instructions.tsv`、本書、`docs/HARNESS_V3.md`（15,000 バイト未満）の 4 つに分ける。`docs/HARNESS_V2.md` と `pm-work/AGENTS.md` は削除する。
- **残余リスク**: カットオーバー PR とブリッジ PR の間は、旧ブリッジが新しいワークフローの契約を話さない。この間はキルスイッチを `on` にした 15 分以内の切替手順（`docs/HARNESS_V3.md` §7）で吸収する。

## ADR-012: 同一ホスト `/_wv2/` の Cloudflare Access 維持と別オリジン `DLV-01` 隔離の段階分離

- **状態**: 採用（エージェント自律設計・依頼者個別承認は未取得。Stage 1 の実装は製品側タスク `#2234` で後続・`main` 未反映、Stage 2 は `pm-work/plan.md` に記録した独立の運用者インフラマイルストーン）
- **背景**: 同一ホスト `/_wv2/` iframe へ `allow-same-origin` なしの `sandbox` 属性を付与して不透明オリジン（`Origin: null`）化した場合、現行 `main` の実装機構上（および `#2234` / `PR #2258` の前回実験記録でも確認されたとおり）、以下の 4 点の物理的不整合が生じる: (1) `app/worker/index.ts`（367〜372 行）の `checkAccess()` が `/_wv2/`・`/_wv2-bridge.js` より前で fail-closed 実行されるため、Cookie を送れない不透明オリジン iframe からのブリッジ・サブリソース・プリフライト `OPTIONS` が 403 拒否され、Cloudflare Access 配下で実画面が白紙になる、(2) `allow-same-origin` のないサンドボックス文書では Chromium が `navigator.serviceWorker` 参照時に `SecurityError` を送出するため、上流の Next.js フロントエンドがクライアント例外を起こす、(3) 不透明オリジン化により `Sec-Fetch-Site: same-origin`・`Referer`・`__wv2_host` Cookie が失われて `maybeRedirectEscapedWv2Iframe()`（`app/shared/net-proxy.ts` 1931 行）が機能せず、相対遷移がメイン側静的 404（`frame-ancestors 'none'`）へ落ちる、(4) `rewriteSetCookie`（`SameSite=Lax`）と永続 `localStorage`/`sessionStorage` が不透明オリジンでは機能せず上流サインインが退行する。
- **決定（エージェント自律設計）**:
  - **Stage 1（同一ホスト `/_wv2/` 防御強化、後続タスク `#2234` `S1a` の実装要件）**:
    - `app/worker/index.ts` の `checkAccess()` は `/_wv2/` および `/_wv2-bridge.js` を含む全ルートで fail-closed のまま維持し、無認証バイパスは作らない。
    - 同一ホスト `/_wv2/` プロキシ iframe（`app/src/ui/webview2-surface.ts` 557 行付近）には `sandbox` 属性を付けない（`main` の現行状態を維持し、`CF_Authorization` サブリソース Cookie・`navigator.serviceWorker`・`maybeRedirectEscapedWv2Iframe()`・上流 `SameSite=Lax` セッション／ストレージ互換を保持する。非プロキシのローカル `srcdoc` 経路は既存の script 除去済み厳格 CSP を維持する）。
    - `#2234`（`S1a`）で実装する同一ホスト防御強化を以下の 4 点へ明確化する（いずれも現時点の `main` 未反映、後続実装対象）: (1) **`DLV-11`**: `handleWv2Proxy()` の HTML/CSS 書換え経路における無制限 `upstream.text()` を `readCappedBody()` ベースの上限（`WV2_MAX_REWRITE_BYTES` = 16 MiB）へ置換し、超過時は 413/502 で安全に拒否する、(2) **`WEB-09`**: `handleWv2Proxy()` へ同一オリジン／Fetch Metadata CSRF 検証（`Sec-Fetch-Site`・`Origin` 検査）を導入してクロスサイト要求を 403 拒否しつつ正当な同一オリジン iframe／サブリソース取得を通す、(3) **応答ヘッダ・`WV2_FRAME_CSP` 強化およびトップレベル `/_wv2/` 遮断**: `handleWv2Proxy()` の現行応答ヘッダ（`Cross-Origin-Embedder-Policy: require-corp`・`Cross-Origin-Resource-Policy: same-origin`、`app/shared/net-proxy.ts` 1897〜1898 行）および `WV2_FRAME_CSP`（65〜74 行: `frame-ancestors 'self'`・`object-src 'none'` 等）を維持したうえで、`WV2_FRAME_CSP` へ `form-action 'self'`・`base-uri 'self'` を追加し、`Sec-Fetch-Dest: document` 等のトップレベル文書遷移による `/_wv2/` HTML 直接表示を 403 拒否する、(4) **親ページ `pageerror` 隔離と右クリック抑止の維持**: `app/src/ui/webview2-surface.ts` の `install()`（596〜629 行）ではプロキシ面に対する `suppressContextMenu(doc)`（600 行）を維持しつつ、`frame.contentDocument` 参照および `suppressContextMenu(doc)` を例外安全（`try/catch`）に保護することで、オフライン／404／エラーページ読込時にアクセス不能な不透明エラー文書へ触れて親アプリページの未処理 `pageerror` を起こさないようにする。また `handleFrameMessage()` における `ev.source === inst.frame.contentWindow` および `ev.origin === window.location.origin` の厳密検証を維持する。
  - **Stage 2（完全な別オリジン `DLV-01` 隔離、独立した運用者インフラマイルストーン）**:
    - 第三者ページをアプリオリジン（OPFS・`/_net`・`/api/client-error`・アプリ Cookie）からオリジン境界で完全分離する真の `DLV-01` 隔離は、専用別オリジン（例: `wv2.<domain>` の別 Cloudflare Worker ルート＋専用 Cloudflare Access ポリシー＋明示的 `postMessage` オリジン許可リスト）によって実現する（完了条件: 専用サブドメイン配信・Access 認証付きライブ面疎通・アプリオリジンへの到達遮断）。これは DNS・Cloudflare ルート・Access ポリシー設定および `app/wrangler.jsonc` を伴うため、製品エージェントタスク `#2234` の非目標とし、`pm-work/plan.md` 上で運用者担当の独立マイルストーンとして追跡する。
- **残余リスク**: Stage 2（`wv2.<domain>`）完了までは、許可リスト（`ALLOWED_HOST_SUFFIXES`）配下の第三者ページが同一ホスト `/_wv2/` iframe 内でアプリオリジンを共有する。現時点の `main` では厳格なホスト許可リスト・SSRF 遮断・既存の `WV2_FRAME_CSP`・Cloudflare Access 認証（`checkAccess()` fail-closed）が防御層として機能しており、Stage 1（`#2234`）の完了後に `Sec-Fetch-Site` CSRF 検証・トップレベル文書拒否・`form-action 'self'`/`base-uri 'self'`・HTML/CSS 16 MiB 上限が多層防御として追加される。

## ADR-013: クローズ済み `expectFail`（`#1953`・`#2039`）のオープン追跡 Issue（`#2521`・`#2242`）への再紐付けと VM 分離ライブ CI ゲート（`E2E-04`）

- **状態**: 実装済み（`L-025`・`L-130`・`L-131` に基づくエージェント自律設計・依頼者個別承認未取得。Phase 1: PR `#2523` は `main` へマージ済み〔`main` 上の `ADR-013`・`ADR-014`「実装済み（PR `#2523`）」・`pm-work/ledger/instructions.tsv` `L-139`・`tools/harness/run-engine-audit-imports.sh` として反映済み〕。Phase 2: PR `#2688` で 293 件のマーク付け替え、`file.tsv` `#1409` 整理、`CLOSED_NUMBERS` 更新、および 2 層ライブ CI ゲートを有効化）
- **背景**: 2026-12-17 に旧モノリス `#1953`（内蔵プラグイン挿入 `INSTALLED_ROW` 未測定）と `#2039`（外部プラグイン E2E）が `NOT_PLANNED` でクローズされた直後に `PR #2214` が 44 本の旧バッチ Issue を廃止したため、生成シナリオ 286 件が `INSERT_MARK = '#1953'` へ、外部プラグイン関連 7 件が `EXTERNAL_MARK = '#2039'` へフォールバックし、計 293/294 件の `expectFail` がクローズ済み `NOT_PLANNED` Issue を指したまま静的配列をすり抜けていた。また `tools/e2e/features/file.tsv` にもクローズ済み `#1409` 注記が残存していた。
- **決定（エージェント自律設計）**:
  1. **2 段階適用による追跡マッピングの記録と付け替え（Phase 1 → Phase 2）**: `expectFail` の緩和・新規追加は一切行わない。Phase 1（PR `#2523`、`main` マージ済み）で下記マッピング表と `tools/e2e/lib/audit-expect-fail.mjs` の TSV 走査・`NOT_PLANNED`/`UNKNOWN` 判定を `main` へ着地させ（PR `#2523` マージ前のベース記述にはマージ前状態としての「Phase 1 記録中（未確認・人間レビュー確認待ち）」が残っていた）、Phase 2（PR `#2688`、`.github/workflows/ci.yml`・`docs/DECISIONS.md`・`pm-work/plan.md`・`HRN-01` `tools/e2e/test/closed-marks.test.mjs` の保護パス変更を伴う）でクローズ済み Issue 参照を付け替え、ライブ CI ゲート（`Audit E2E expectFail`）で全参照 Issue の `OPEN` 状態を機械検証する（`pm-work/created-issues.tsv` は `#1579` で凍結済みのため、本表とライブ CI ゲートを一次記録とする）:
     | 対象マーク | 旧クローズ Issue | 新追跡 Issue（Phase 1 PR `#2523` で `main` 記録済み・ライブ CI 監視） | 観測状態 | オーナー | GitHub 題名・担当範囲 |
     |---|---|---|---|---|---|
     | `INSERT_MARK`（286 件） | `#1953`（`NOT_PLANNED`） | `#2521` | `OPEN` | `@pycabbage` | `E2E: measure INSTALLED_ROW in tools/e2e/lib/plugins.mjs and enable built-in plugin insertion (S-04 / E2E-04)` — `INSTALLED_ROW` 実測と `insertFromDatabase` 有効化 |
     | `EXTERNAL_MARK`（7 件） | `#2039`（`NOT_PLANNED`） | `#2242` | `OPEN` | `@pycabbage` | `初の外部 VST3 垂直スライス（OTT）を Fruity Wrapper 経由で FL Studio 内へ読み込み、UI 表示と非無音音声処理を通す（PEX-01・PEX-04）` — ADR-007 案 B 外部 VST3 垂直スライスおよび外部 VST3 実 `.nfo`/`.fst` Plugin database 生成経路（`external-{ott,serum-2,vital}`・`position-{ott,serum-2,vital}`・`preset-serum-2-load`；`#2242` 完了後に Serum 2 / Vital 個別追跡へ分割またはマーク解除する手順を `tools/e2e/README.md` に明記） |
     - Phase 2 で `tools/e2e/features/file.tsv` の旧 `#1409` 注記を整理し、`CLOSED_NUMBERS`（`tools/e2e/scenarios/plugins/_generate.mjs`）へ `1409`・`1953`・`2039` を追加済み。
  2. **2 層防御（Layer 1: VM 分離・ゼロ PR コード 2 ジョブライブ GitHub ゲート＋Layer 2: 実行時・静的パリティ検証、`.github/workflows/ci.yml`・`tools/e2e/test/closed-marks.test.mjs`）**:
     - **Layer 1（VM 分離ライブ GitHub ゲート）**: `audit-expect-fail-scan`（`permissions: { contents: read }`、トークンなし・PR の JS/sh を一切実行せず `LC_ALL=C` + `grep -a` + `awk` + `jq` で `_generate.mjs` を除く `tools/e2e/scenarios/**/*.mjs`（`_*.mjs` ヘルパー含む）と `tools/e2e/features/**/*.tsv` を純粋データとして走査し、シンボリックリンク・`scenarios/` 配下の非 `.mjs` ファイル・`grep` 終了コード `>= 2`・非リテラル `expectFail`・引用符付きキー / ドット代入・行末継続バックスラッシュ（`\`）・算出キー（1 段ネスト `[ks[0]]:` 含む）・`\u`/`\x` エスケープ（`\uFEFF` BOM 除く）・`defineScenario(非オブジェクトリテラル)` およびトップレベル `defineScenario({ ...spread })` を fail-closed 拒否して JSON アーティファクト出力）と、別 VM の `audit-expect-fail`（`permissions: { issues: read }`・PR チェックアウトなし・アーティファクトをデータとしてのみ読み `gh api graphql` で全参照 Issue の `state == "OPEN"` を検証）の 2 ジョブへ分離する。通常 PR・`push`・`merge_group` で `COMPLETED`・`NOT_PLANNED`・`UNKNOWN` を問わず非 `OPEN` の `expectFail` を fail-closed 拒否する（`dispatch.yml` の `issue_comment` 経由 `dependabot-ci` は `dependabot.ts` が `app/package*.json`・`lift/**/Cargo.{toml,lock}` のみに限定し `tools/e2e/` を変更しないため `if: github.event_name != 'issue_comment'` でスキップする）。
     - **Layer 2（実行時・静的パリティ検証、`HRN-01` 保護パス `tools/e2e/test/closed-marks.test.mjs` — 任意の動的 JS キー生成に対する主防御）**: トークンを持たない `tier0` で `tools/e2e/run.mjs` の実ローダ（`loadArea`・`loadLegacySet`）を用いて全シナリオを実際に読み込み、各シナリオおよびマーク配列が非 `Proxy`・凍結済み（`Object.isFrozen`）・own data プロパティ（getter/setter なし）・厳密に `null`/正規形プリミティブ文字列（`'new'` または `/^#[1-9][0-9]*$/`）/凍結非空プリミティブ文字列配列（`toString()` 偽装オブジェクト・空白付き/先頭 0 文字列不可）であることを検証したうえで、実行時 `sc.expectFail` / `sc.expectStop` の全 `#<N>` マークが `CLOSED_SET` に含まれず、かつ Layer 1 と同一の静的純粋データ走査結果へ 100% 一致することを検査する（残余前提: 任意の変数添字書き込み・`Object.fromEntries`・別モジュール展開等の動的 JS 経路は Layer 1 の静的パターン検査だけでは網羅できず Layer 2 が主防御を担い、保護パス `closed-marks.test.mjs` および `.github/workflows/ci.yml` の保全は `HRN-01` と人間マージ境界に依拠する）。
- **帰結・残余リスク**: Phase 2 のライブゲートは実行時に `OPEN` 状態のみを検証するため、番号・担当範囲の妥当性は保護パス（`docs/DECISIONS.md`・`.github/workflows/ci.yml`）の人間マージ確認で担保する。Phase 2 有効化後、`#2521`・`#2242`・`#2074` をクローズする際は、先に該当 `expectFail` を解除または後続オープン Issue へ付け替える必要がある（特に `#2242` 完了時は `tools/e2e/README.md` の手順に従い Serum 2 / Vital 5 本を個別オープン Issue へ付け替えるかマーク解除してからクローズする）。また `ci.yml` の `audit-expect-fail` および `dispatch.yml` の `dependabot-ci` へ読み取り専用の `issues: read` を付与しており（`pull_request` は PR のマージコミットからワークフロー YAML を読むため）、ジョブ単位の最小権限・PR チェックアウト分離と `.github/workflows/` 保護パス境界で管理する。

## ADR-014: Win32 Import 分母の CI 計測（`IMP-01`）および `task-accept.mjs` / `run-worker-judge.sh` 2 段階検証

- **状態**: 実装済み（PR `#2523`、`L-025`・`L-130`・`L-131` に基づくエージェント自律設計・依頼者個別承認未取得）
- **背景**: 2026-12-19 フォローアップ監査で、(1) `ss-wasmgen audit-imports` が `ci.yml` から一切呼ばれず Win32 import 分母が計測されていないこと、(2) 存在しない 3 セグメント機能 ID（例 `windows/browser/search`）や非対応フラグを指定した `accept` コマンドが作業者の 0 コミット連続失敗（`#2433` 等）を引き起こしていること、が判明した。
- **決定（エージェント自律設計）**:
  1. **`IMP-01` Win32 Import 分母 CI 配線**: `tools/harness/run-engine-audit-imports.sh` を追加し、`.github/workflows/ci.yml` の `build-engine` ジョブ内（`tools/harness/run-engine-gates.sh`、非キャッシュ時実行・キャッシュ復元時は必須存在チェック）で `FLEngine_x64.dll` と全リフト済みモジュール PE に対する `ss-wasmgen audit-imports` を実行する。`#summary all` 行を検証して `$GITHUB_STEP_SUMMARY` へ出力し、`win32-imports-audit-<v>` アーティファクトを `if-no-files-found: error` でアップロードする（検証: `spec/ci/audit-guards.test.mjs`）。
  2. **`accept` コマンドの 2 段階検証**:
     - **Stage 1（既定 — PM 検証・作業準備）**: `tools/harness/task-accept.mjs` で 3 セグメント機能 ID・未存在の `--area`/`--scenarios`・`--area`/`--only` 不一致・`tools/e2e/run.mjs` 非対応フラグ（`--scenario`/`--plugin`/`--dpr`/`--timeout`/`--url`/`--headed`/`--headless` 等）・未存在のロック済みレガシーシナリオ名およびロックスクリプト（`tools/e2e/run.mjs`・`tools/place-plugin-dlls.mjs`・`guard/*.sh`）・空の `node --test` ディレクトリ・連鎖 `cd` を即拒否しつつ、タスク内で新規作成される 2 セグメントシナリオ・テストファイル・スクリプトは許可する。
     - **Stage 2（作業者コミット後のジャッジ）**: `tools/harness/run-worker-judge.sh`（`L-138` の `fail_judge` 終了コード 0 を維持）から `task-accept.mjs --require-existing --repo-root "$PWD"` を呼び出し、明示された全シナリオファイル（および宣言 ID）・`node [--test] <file>`・`bash spec/<file>.sh`・`npm test -- <file>`・`npx vitest|playwright <file>` が作業ツリーに実在することを強制する（検証: `spec/harness/task-accept.test.mjs`）。なお Stage 2 は作業者コミット後の物理的なファイル・ID 実在のみを機械検証するものであり、作業者が同一コミット内で形だけのスタブシナリオを足す等のテスト内容の実質検査は `AGENTS.md` の方針どおり `review.yml` の独立レビューに委ねる。
  3. **Type-B 基盤オープン中のプラグイン定義横展開バッチ上限（`pm-work/plan.md` §6 へ反映）**: Wave 4 Type-B 基盤（`#2514`〜`#2518`）または C-5 案 B 縦貫ゲート（`#2242`）がオープンな間、横並びの内蔵/外部プラグイン定義バッチ（`plugin.tsv` 追加タスク）の同時オープン増産を停止し、基盤タスク・縦貫ブロック解除を優先する（依頼者指示ではなく `L-025`・`L-130`・`L-131` に基づくエージェント自律設計として本 ADR へ分離管理する）。
- **帰結**: 依頼者指示台帳（`pm-work/ledger/instructions.tsv` の `L-139`）には完成定義のみを記録し、上記ガード・CI 設計判断は本書（`ADR-013`・`ADR-014`）へ分離して管理する。

## ADR-015: `F4 #2517` の 120+ fps ペーシングと `#1848` ラッチ契約の分離、および OS ワーカー上限拡張（`F4b`）の段階分離

- **状態**: 採用（`L-025`・`L-130`・`L-131` に基づくエージェント自律設計。`L-139` の完成定義［`UI >= 120 fps` 等］および `pm-work/plan.md`［10・72 行］の Wave 4 基盤 `F4 #2517` 方針に沿って 2 段階へ分離する。Part 1［120+ fps ペーシング・`reap_os_threads` 競合修正］は `#2517` / PR `#2522` で完結させ、Part 2［`SS_OS_POOL_WORKERS > 2` 拡張］は実 RSS 計測を伴うフォローアップ `F4b` へ分離する）
- **背景**: Wave 4 基盤 `F4 #2517`（PR `#2522`、`pm-work/plan.md` 10・72 行）は、`lift/runtime/ss_thread.c`（243 行）の固定値 `SS_OS_POOL_WORKERS = 2` の拡張と、`P2 >= 120 fps` 目標（`L-139`）を阻害する 60 Hz 固定・描画ペーシング経路の改善を同一タスクで扱っていた。しかし現行のゲートおよび不変条件と次の 2 点で衝突していた。
  1. `tools/perf-gate/baseline.json`（77 行）の `p1.osWorkerCount.absMax: 4`（旧 Issue `#1819`、`spec/perf-gate.test.mjs` 159〜168 行・`pm-work/perf-gate/memory-baseline.md` 15・27 行）と `lift/runtime/ss_sys.c`（41・43〜49 行、`At most 4` — 常駐 OS ワーカーごとに WebAssembly インスタンスを 1 つ消費する制約）が存在する。`L-105` / `TST-12`（`tools/harness/diff-review.mjs` の `checkBaselineRatchet`）は、製品実装と実 RSS 計測を伴わない段階での `baseline.json` 上限緩和を禁じており、`SS_OS_POOL_WORKERS > 2` を先行緩和することはできない。
  2. Issue `#1848` はゲストの `TSharedAnimTimer` が初回 `DwmGetCompositionTimingInfo` の `rateRefresh` から `1000 / rate` ms をキャッシュする挙動を保護するため、ラッチ後に `dwm_latched_hz` を固定している（`lift/runtime/ss_thread.c` 1819〜1824・1860 行、`lift/runtime/ss_thread.h` 84〜86 行）。さらにロック済み Tier-1 回帰 E2E `tools/e2e/scenarios/regression/r24-dwm-anim-pacing.mjs`（`R24`）が、ラッチ後の `setHz(>=240)` でも `DwmFlush` 実測比が `0.8..1.25` に留まることを常時検査している。
- **決定（エージェント自律設計）**:
  1. **Part 1（`#2517` / PR `#2522`）: 120+ fps ペーシングと `#1848` ラッチ契約の分離および `reap_os_threads` 競合修正（`osWorkerCount <= 4` 維持）**:
     - **ラッチ前（初回 `DwmGetCompositionTimingInfo` 前）**: 既存の起動前 `measureStartHz` に加え、`#2517` の後続実装では起動時の 900 ms 計測期間で未了（`measuredHz === null`）だった場合も起動後のイベント駆動再計測（上限付きリトライ、常時 rAF ポーリングなし）で `120..300 Hz` を実測し、`client.setHz(hz)` / `ss_display_hz_put(hz)` 経由でレンダラーとゲスト `display_hz_put` の双方をラッチ前に昇格させる。
     - **ラッチ後（`dwm_latched_hz != 0`）**: Issue `#1848` および `R24`（`r24-dwm-anim-pacing.mjs`）の不変条件を維持し、ゲスト側の `DwmFlush` ペーシングは `dwm_latched_hz` を保持して `TSharedAnimTimer` の 2〜4 倍速化を防ぐ。そのうえで `#2517` の実装対象として、`app/src/engine/hz.ts` の `hzUpdate` でレンダラー側とゲスト側を分離し、現行 `main` には未実装の `setRenderHz`・`framePeriodMs`（120 Hz で 8.33 ms、16 ms 固定撤廃）および合成と GPU 提示の並列化を `app/src/engine/render-worker.ts`・`app/src/main.ts` へ追加して、ラッチ後も物理表示レート（`>= 120 Hz`、最大 `300 Hz`）へ独立追随させる。
     - `lift/runtime/ss_thread.c` では `SS_OS_POOL_WORKERS = 2`（総常駐 OS ワーカー `<= 4`）および `tools/perf-gate/baseline.json`・`spec/perf-gate.test.mjs` を無改変のまま維持しつつ、`reap_os_threads` の原子的クレーム（`OS_RETURNED` → `OS_REAPING` → `OS_REAPED`）および `promote_asio_thread` 時の即時回収と `lift/crates/ss-build/tests/c_runtime_fixes.rs` の単体テストを `#2517` に含める。新規の環境変数・URL パラメータ・`#ifdef` は追加しない（`L-002`）。
  2. **Part 2（フォローアップ `F4b`）: `SS_OS_POOL_WORKERS > 2` および `ss_sys_nproc() > 4` 拡張の分離と実 RSS 計測前提**:
     - 本 PR では `tools/perf-gate/baseline.json`・`spec/perf-gate.test.mjs`・`pm-work/perf-gate/memory-baseline.md` を一切変更せず、`p1.osWorkerCount.absMax: 4` を維持する（`L-105` / `TST-12` 厳守）。
     - `SS_OS_POOL_WORKERS`（`lift/runtime/ss_thread.c` 243 行）の 2 超への拡張および `ss_sys_nproc()`（`lift/runtime/ss_sys.c` 41・43〜49 行、参照元の `lift/runtime/ss_env.c` `NUMBER_OF_PROCESSORS`・`ss_sys_proc_mask()`・`lift/runtime/ss_sysinfo.c`・`lift/crates/ss-build/tests/c_runtime_fixes.rs` 5366〜5368 / 5410〜5413 行を含む）の拡張は、`#2517` 完了後の独立フォローアップ `F4b` として追跡する。`F4b` では、増設ワーカーごとの WebAssembly インスタンス増加に伴う `p1.rssMb`・`p1.engineMemoryBytes`・`p1.engineIdleMs`・P3 音切れ 0 の実測を伴う形で `osWorkerCount` 上限の見直し要否を判断し、`L-009`（作業は全て Actions で行いローカル subagent で実プロダクト作業をしない）と `HRN-01`・`TST-12` の境界を損なわない変更単位で着地させる。
     - 将来ラッチ後のゲスト側 `DwmFlush` 動的変更が必要になった場合は、`TSharedAnimTimer` が安全に再同期できる実証（`WM_DISPLAYCHANGE` 応答等）と `r24-dwm-anim-pacing.mjs` の改定を同一の承認済み変更として別途扱う。
- **残余リスク**: `F4b` 完了までは Pro Audio プール用 OS ワーカーが 2 本（総常駐 OS ワーカー 4 本）に留まる。起動時の 900 ms 計測と初回の再計測の双方が完了する前にゲストが `DwmGetCompositionTimingInfo` を 60 Hz でラッチした稀なケースでは、描画提示は 120+ Hz で動作する一方、ゲスト内部アニメ周期は 60 Hz に留まる。

## ADR-016: 外部プラグイン `external-extra` のマニフェスト駆動ゲートと `REVIEW_GATE_FILES` 信頼連鎖（`OP-B4`）

- **状態**: 実装済み（`L-025`・`L-130`・`L-131` に基づくエージェント自律設計・依頼者個別承認未取得。PR `#3055`、`#3053` `B4-2` の前提基盤）
- **背景**: PR `#3026` は `#2893`（`khs-filter`）向けに `spec/ci/external-extra-retention.test.mjs` へ単一フォルダ固定の `ALLOWED_LIVE_EXTERNAL_EXTRA`（`khs-filter` 2 バイナリのみ許可）を暫定配置していた。しかし Type-B 基盤 `B4`（`#3053`）で複数の外部 VST3 製品（フラット `VST3\<Name>.vst3` および標準 Steinberg バンドル `VST3\<Name>.vst3\Contents\x86_64-win\<File>.vst3`）と共有コアを汎用オンボードするにあたり、`HRN-01` 保護パス `spec/ci/` への製品ごとの手動追記を撤廃しつつ、未承認バイナリや未承認外部プラグインフォルダの自動マージを fail-closed で防ぐ信頼境界が必要となった。
- **決定（エージェント自律設計）**:
  1. **人間マージ必須の 2 層信頼境界（`REVIEW_GATE_FILES` + `touchesExternalPluginManifest`）**: `tools/harness/auto-merge-gate.mjs` の `REVIEW_GATE_FILES` に `inputs/external-plugins.tsv`・`ci/external-installers.txt`・`.github/actions/setup-external-extra/manifest-groups.sh`・`.github/actions/restore-external-extra/{action.yml,verify-restored.sh}` を追加する（既存の `ci/external-extra.tsv`・`ci/artifacts.lock`・`tools/harness/extract-external-extra.sh`・`tools/harness/external-extra-mode.mjs`・`.github/actions/setup-external-extra/action.yml` と合わせ、すべての外部インストーラおよび抽出対象 PE の `(sha256, size, imports)` 定義変更を人間マージ必須とする）。さらに `touchesExternalPluginManifest()` を `touchesReviewGateFiles()` に組み込み、`lift/plugins/**/plugin.tsv` へ FL 内蔵パス（`Plugins\`・`Shared\`・`System\`）以外の外部バイナリ行を追加・変更する PR、リネームする PR、および diff パッチ欠落/省略時は fail-closed で人間マージ必須とする（FL 内蔵プラグインの `plugin.tsv` 変更は自動マージを維持）。
  2. **マニフェスト駆動のライブ不変条件（`spec/ci/external-extra-retention.test.mjs`）**: 暫定の `ALLOWED_LIVE_EXTERNAL_EXTRA` 単一プラグイン固定表を廃止し、`lift/plugins/*/plugin.tsv` の全外部バイナリ行を `inputs/external-plugins.tsv`・`ci/external-extra.tsv`・`ci/external-installers.txt`・`ci/artifacts.lock` と突合する。未登録 SHA-256、バイトサイズ不一致、未宣言グループ/インストーラ、`inputs/external-plugins.tsv` 該当ハッシュの内蔵ゲストパス偽装、シンボリックリンク、`needed-groups.sh` 出力フラグ不一致はすべて fail-closed で拒否する。これにより作業者 PR は `spec/ci/` を改変せずに外部 VST3 の実装と検証を進められ、最終マージ時は `touchesExternalPluginManifest()` により人間マージ境界が確実に維持される。
  3. **グループ解決の動的化と Composite Action・ルーティングの制約**: `tools/harness/extract-external-extra.sh`・`.github/actions/setup-external-extra/{manifest-groups.sh,needed-groups.sh,extra-keys.sh,warm-missing.sh,retain-or-clean.sh}`・`.github/actions/restore-external-extra/verify-restored.sh` から 5 グループ名の直書きを撤廃し、`ci/external-extra.tsv` 第 2 列から同一スキーマ検証（5 列・slug 一意・`installers/` 接頭辞・ベース名全体一意・正整数サイズ・`-`/`_` 衝突禁止）で動的に取得する。`retain-or-clean.sh` は `EXTRA_GROUPS` が空かつ明示的 CLI マニフェスト引数も無い場合は fail-closed で停止し、PR ワークスペース側の `ci/external-extra.tsv` へ黙ってフォールバックしない。なお新規グループ自体を追加する際は、GitHub Actions Composite Action の静的 `uses: runs-on/cache/{restore,save}@v5.0.7` ステップ（`spec/ci/external-extra-retention.test.mjs` で 1 対 1 一致を強制）と `tools/harness/worker/route.mjs` の Issue ルーティングマッチャーを合わせて追加する。
  4. **VST3 ゲストパス契約の整合と 5 セグメントバンドルの段階導入**: `lift/crates/ss-build/src/plugins.rs`（`validate()`・`basename()` ベースの `.fst` 命名）および `app/scripts/lib/plugin-rows.mjs`（`validate()`）の現行製品契約は 2 セグメント `VST3\<Name>.vst3` のみを受理するため、本 PR（`#3055` `OP-B4`）では `tools/plugin-run/run.mjs` へ `externalVst3Stem()` を抽出して現行 2 セグメント契約と厳密整合を保つ。標準 Steinberg 5 セグメントバンドル（`VST3\<Bundle>.vst3\Contents\x86_64-win\<File>.vst3`）対応は、先に製品側タスク `#3053`（`B4-2`）で `plugins.rs` と `plugin-rows.mjs` の検証・命名契約を確定・着地させた後、保護パス `tools/plugin-run/run.mjs` の後続 PR で同一命名規則へ合わせて有効化する。
- **残余リスク**: `#3053`（`B4-2`）完了と後続 `tools/plugin-run/run.mjs` 追従までは 2 セグメントのフラット `VST3\<Name>.vst3` 形式のみが受理される。また `lift/plugins/**/plugin.tsv` に外部バイナリ行を追加する作業者 PR は CI・`oc-pm` レビューまで自律実行でき、`auto-merge-gate.mjs` により人間マージ待ちへ保留される。実行バイナリ整合性は `ci/artifacts.lock` + `inputs/external-plugins.tsv`（`REVIEW_GATE_FILES`）・`tools/external-inputs/extract.mjs` の SHA-256 / import 検証・`merge_group` の `R2_ARTIFACT` 完全隔離・`oc-pm` 独立レビューで担保する。

## ADR-017: `L-140` 完全ステートレス `oc-bridge`（全 Durable Object・影 KV 撤去、読取専用 `KILL_SWITCH_KV` のみ）

- **状態**: 採用・実装済み（`L-140` 依頼者指示に基づき ADR-001・ADR-002・ADR-006・ADR-008・ADR-011 の DO／影 KV／Outbox／`/internal/seed`／`/internal/report` 記述を置換）
- **背景**: 依頼者指示 `L-140` により、SQLite Durable Object `BridgeStateDO` および `KILL_SWITCH_KV` 以外の全 Cloudflare バインディング（`BRIDGE_STATE_DO`・`BRIDGE_STATE_KV` 等）を全面禁止し、GitHub のライブ状態のみを唯一の真実源（Single Source of Truth）とする方針が確定した。
- **決定（エージェント自律設計）**:
  1. **バインディング境界と恒久ガード（`L-020`・`L-140`）**: `pm-work/project-bridge/cloudflare.config.ts` の `env` は読取専用 `KILL_SWITCH_KV` のみ（`exports` は `L-129` Service Binding RPC 用の `ClientErrorBridge` のみ、Durable Object 0 件）とし、`spec/bridge/bindings-guard.test.mjs` で機械強制する。廃止した `src/issue-do.ts`・`src/state-machine.ts`・`spec/bridge/issue-do.test.mjs` は `L-103`／`L-108` に従いシムを残さず削除し、`guard/flags.sh` に既存 `wrangler.jsonc` と同形式の正確な 3 ファイル除外を追加する（`spec/ci/guard.test.mjs` で保護維持を検証）。`/internal/seed`・`/internal/report`・`/internal/do/*` および `tools/harness/worker-handoff.mjs` の `sign-payload` HMAC 署名経路を廃止する。
  2. **ライブ GitHub 真実源の整合化（Webhook + `*/2` Cron、最大 40 サブリクエスト）**:
     - `fetchBoardSnapshot` はオープン Issue・オープン PR に加え、`ProjectV2.items(first: 50, after: $cursor, query: "is:closed -status:Done")` をカーソルページング（最大 3 ページ＝150 件、各リストを番号で重複排除）して recency window なしに未同期のクローズ済みカードを取得し、さらに 0 サブリクエスト追加のページ 0 `recentClosedIssues` エイリアスで既に `Done` かつ `pm replenish` 未実行の完了 `Task` も回収する。ページネーション打ち切り（`openIssuesTruncated`・`openPrsTruncated`・`closedIssuesTruncated`）および `blockedBy` の null/読取不能ノードは fail-closed で伝播する（`openIssuesTruncated` 時は孤立 PR 閉鎖を停止、オープン PR 走査は不変の `CREATED_AT DESC` 順で行い `openPrsTruncated` 時のみ `openPrUnknown` を立てて `fetchLiveIssueSnapshot` で個別再確認）。本文の `Blocked by #N` 参照で一覧外の番号は 1 tick 1 回の `fetchOpenIssueNumbersBatch` で一括確認し、`issue(number: N)` のエイリアス別 `NOT_FOUND` のみ非オープン扱いとする（リポジトリ解決失敗やキー欠落は fail-closed で例外化）。
     - クローズ済み完了 `Task` は `reconcileClosedIssueWithDependents`（`router.ts` `issue.closed`・`cron.ts` Step 1 共通）により依存先 unblock（GraphQL `blocking` ＋ GitHub Search `per_page=100` による本文のみの `Blocked by #N` / `Depends on #N` 依存先）と `dispatch-pm(replenish)` → `set-project-status("Done")` を整合化する。Webhook `issue.closed` 経路では依存先 unblock を先行し失敗時に `Done` を保留して次 tick の cron Step 1 に委ねる一方、cron Step 1 では先に `closedResult`（`replenish` → `Done`）を実行した上で、tick 回転オフセットと `shouldSkipDependent`（`In progress`/`In review`/`needs-owner`/別オープン blocker 残存を 0 コスト除外）付きで残余予算内の依存先を best-effort unblock する（依存先の予算超過・`SubrequestBudgetError`・恒久失敗があっても `Done`/`replenish` は 1 tick で確定し、残りの依存先は優先度バケット別の tick 回転オフセット＋失敗上限（2 件/バケット）付きの Step 3 全件ライブ走査が独立収束するため、恒久失敗候補が同一・下位優先度の健全な候補を飢餓させることもない）。Step 2（孤立 PR 閉鎖）は `close-orphan-pr` 単体（回転オフセット付き、`policy.ts` の CLOSED 分岐と同じく Draft 孤立 PR も対象）のみを実行し `Done`/`replenish` を一切書かないため、`closedIssuesTruncated` 時でも Step 1 より先に `Done` を上書きしない。オープンな Draft `agent/issue-*` PR は重複作業者を起動せずそのまま保持し、キルスイッチ ON 中の孤立 PR 閉鎖はコメント投稿を抑止して `PATCH closed` のみ行う。`@oc-bridge reset` / `project.moved_to_ready` は `policy.ts` および `docs/HARNESS_V3.md` §2 の「オープン PR なし（`no PR`）」かつ非 stale（`<= 180m`）進行中ラン不在ガード（非 Halted 時は純 no-op；進行中の `@oc-bridge reset` コメントは `parseIssueTimeline` でも無視し並行作業者起動を防止）を維持し、キルスイッチ ON 中に完了 `Task` が既に `Done` で閉じられた未 replenish カードは一時的に `In review` へ退避させて `is:closed -status:Done` 走査による解除後 replenish → `Done` を保証する。`mapGqlPrNode` は GraphQL `CheckRun.annotations.totalCount` から `hasCodeQlAnnotations` を全経路で導出する。オープン PR 付きの `operator.sendback` / `worker.failed` / `pr.dequeued`（要修正）がキルスイッチ ON 中に届いた場合は Project Status=`Ready` に加え冪等なブリッジマーカーコメント `<!-- harness-v3:deferred-pr-fix {"reason":"..."} -->` を永続化する（cron はこの明示マーカーのみを参照し素の `Ready` 移動では絶対に作業者を起動しない；また `handleScheduled` 自体はキルスイッチ ON で即時 return して照合を行わず、`policy.ts` 単体でも `killSwitch=true` 呼び出し時は `Ready` を維持する）。並行 Webhook/Cron による同一 `worker:N:attempt` 二重起動は、(a) `executeEffects` の投稿前 GraphQL `comments(last: 100)` による最新 100 件 `hasExistingDispatchKey` 照会、および (b) `dispatch.yml` / `tools/harness/dispatch.mjs` の `hasPriorDuplicateDispatchKey`（より小さい `comment.id` で同一 `idempotency_key` が既発火なら `target=none` スキップ）の二層で防止する。`pull_request` `dequeued` の Webhook 再送は `X-GitHub-Delivery` ID をディスパッチ `idempotency_key` の `:d-<id>` 接尾辞へ埋め込み、同一配信 ID の再送を 0 効果（`duplicate-delivery`）で抑止する。
     - `L-134` の Issue 単位 `cr_pingpong` 上限（10 異なる SHA）は、オープン PR のレビューに加えて `fetchLiveIssueSnapshot` のクローズ済み同一 Issue PR レビュー（`closedPrs`）および Issue 上の Bridge `review-sendback:<sha>` コメントを合算して PR 差し替えを跨いで維持する。180 分超過（厳密 `> 180m`）の未報告 ghost run 復旧も `parseIssueTimeline` で `substantiveFailures++` として積算し、連続復旧で `substantive_cap`（12→slow→13 停止）に到達させる。
     - `L-119` キルスイッチ ON 時の PR 自動マージ再確認保留は、DO の `defer-review-recheck` キュー＋`notBefore` を廃止し、`KILL_SWITCH_KV !== "off"` 中は一切のディスパッチ・KV 書き込みを行わず（`operator.sendback`・`worker.failed`・要修正 `pr.dequeued` は `Ready` 永続化、他 PR 修正は `In review` 維持）、解除後の `*/2` cron がライブ状態から直接再評価・ディスパッチする方式へ置き換える（キルスイッチ中の clean MQ 退去は `pr.updatedAtMs > lastAutoMergeAt` かつ `dequeuedRecheckCount < maxMqRecheckPerSha` により解除直後の初回 tick で即時 `dequeued-recheck` を発火）。ADR-006 の `FSM_THRESHOLDS` へステートレス運用用の明示パラメータを追加する：`pmActiveWindowMs = 45m`（PM decompose 進行窓）、`autoMergeRetryAfterMs = 5m`（cron 自動マージ再試行間隔）、`maxAutoMergeRechecksPerSha = 4`（通常 cron 再試行上限；MQ 退去直後の即時 `dequeued-recheck` 上限 `maxMqRecheckPerSha = 1` とは別枠で `pr.updatedAtMs > lastAutoMergeAt` 解除時に 1 回発火、2 回目以降の退去は ADR-006 どおり `merge-conflict` 復旧へ昇格）、`reviewEnsureGraceMs = 3m`・`maxReviewEnsurePerSha = 2`（欠落レビュー補完の猶予と上限）、`maxDependabotCiDispatchesPerSha = 2`（`#1378` 6 時間再実行の無限ループ防止上限）。120 秒クールダウンは PR コメントのタイムスタンプから算出し、1 tick の stale 復旧上限は ADR-002 の `maxDeadRecoveriesPerTick = 8` を維持、DO 撤去に伴い `SCHEDULED_RESERVE_SUBREQUESTS = 4` に更新、また依頼者指示「Ready に入ったチケットは run を発火」に従い DO 期の `STEADY_READY_SWEEP_MIN_AGE_MS` 5 分待機を廃止する（Step 4 の `dependabotDisarmed` は非対象／失敗 PR のスキップ件数で 1 tick 最大 10 件検査を回転）。
  3. **`L-129` 完全ステートレス `client-error`（影 KV ゼロ）**:
     - 重複統合は GitHub Issues 検索（`<!-- project-bridge:client-error fingerprint=... -->`）で候補発見した上で必ず REST `GET /issues/{n}` のライブ本文・状態を再取得して判定し、投稿後双方向レース調整（ADR-001）では `deduped-race` 勝者・高番号重複マージのいずれも生存 Issue の統計 PATCH を best-effort 外・重複閉鎖前に実行する（高番号重複は各重複の実 `Occurrences` を合算）。
     - 出現件数（`Occurrences`）は影 KV を一切使わず、ライブ REST `GET` で取得した本文をもとにオープン Issue・`deduped-race` 勝者 Issue・統合先ターゲットコメント・`not_planned`／`stale-build` クローズ済み Issue の全処理パスで都度 GitHub の stats ブロック／統合メモへ +1 永続化する（同時到達時の非原子的 read-modify-write 競合を除く）。
     - `not_planned` クローズ済み Issue に対する新ビルド再発は、`NEW_BUILD_REFILE_HITS = 3` を Issue 本文の stats ブロック内 `New-build hits` 行に永続化し、14 日以内でも新ビルド 3 回目で即時再起票する（14 日経過後は新ビルド 1 回目で再起票）。10 分 10 件のバースト上限は GitHub Search（結果整合性・約 30 req/min 制限下のベストエフォート）で実施する。`client-error-drain` の 60 秒クールダウン・上限 2 回および `needs-owner` 昇格は Issue コメントから直接評価し、旧 DO の 5 回デッドレター表は廃止する（GitHub 上の未処理 drain コメントが正本のため、5xx 一時障害時は HTTP `503` `retryable: true` を返しつつ 5 回超の連続障害でも破棄されず cron Step 5 のライブ走査で成功まで自動再試行される）。
  4. **デプロイ移行・ロールバック前提**: 本番 Cloudflare に既存 `BridgeStateDO` 名前空間がプロビジョニング済みのため、DO 削除カットオーバー時に `cf deploy` が直接削除を拒否した場合は Cloudflare API／ダッシュボードまたは `cf` CLI の公式削除手順で名前空間を破棄してからコミット済みの DO ゼロ `cloudflare.config.ts` をデプロイする（一時シムはリポジトリへ一切コミットしない `L-103` 遵守；カットオーバーに不可避な極短時間のみ `L-122` に基づくキルスイッチ一時停止を許容）。`BridgeStateDO` 破棄後は旧 DO 依存バージョンへのロールバックは不可（ステートレス版同士のロールバックまたはフォワードフィックス前提；正本は GitHub にあるため運用上の支障なし）。
- **残余リスク**: Webhook と `*/2` cron の間に DO 単位の排他ロックは存在しないが、`executeEffects` の投稿前 `hasExistingDispatchKey` 照会と `dispatch.yml` の `hasPriorDuplicateDispatchKey`（`concurrency` 直列化下）により同一 `idempotency_key` の重複実行を抑止する。同一 fingerprint のブラウザエラー同時到達では GitHub body PATCH の非原子的更新により一部増分が上書きされ得るほか、`lowerWinner` の勝者 PATCH 失敗時や `higher` 経路の重複 close 失敗時は高番号重複が open のまま残存する可能性がある（最小番号の生存 Issue 自体は正常に継続処理される）。GitHub Search API の二次レート制限（約 30 req/min；`fetchBlockingDependentNumbers` の本文 `Blocked by` 検索と同一枠を共有するためエラー突発時は本文依存先 unblock が遅延し得る）および共有 Installation REST API クォータ（`client-error` 重複時のライブ GET/PATCH で消費）を超える突発時は `retryable: true` で一時拒否される。`parseIssueTimeline` は並行 Webhook/Cron で同一 `worker` `idempotency_key` が二重投稿されても重複スキップして ghost 失敗計上を防ぐ。

## ADR-018: `L-141` 個別の関数・DLL・プラグインに対するパッチの全面禁止と差分ガード（`no-per-target-patch`）

- **状態**: 採用・実装済み（`L-141` 依頼者指示に基づき `tools/harness/diff-review.mjs` Rule 15 および `spec/harness/diff-review.test.mjs` で新規追加を機械遮断）
- **背景**: 依頼者指示 `L-141` により、「シンプルなロジックでバイナリを lift し、汎用 API を網羅する。個別の関数・DLL・プラグインに対するパッチ（HLE/RVA フック、関数スキップ、ハードコード DLL 分岐・ダミー DLL、手動ジャンプテーブル・シード・プルーニングリスト、Delphi クラス名分岐等）の新規追加を禁止し、既存分は全廃する」という方針が確定した。既存の個別パッチは段階的な撤去（Wave 1〜3）で全廃する一方、撤去作業と並行して新たな個別パッチが再混入する事態を仕組み（`L-020`）で防ぐ必要がある。
- **決定（エージェント自律設計）**:
  1. **新規追加のみを遮断する非対称ガード（`tools/harness/diff-review.mjs` Rule 15 `no-per-target-patch`）**: 既存パッチの削除 PR（Wave 1〜3）を一切妨げないよう、ファイル削除（`D`）と行削除（`-`）はすべて許可し、PR 差分の追加行（`+`）および新規ファイル追加（`A`）だけを検査する。例外フラグや迂回ディレクティブは設けない（`L-002`）。
  2. **専用パッチファイルへの追記禁止**: `lift/harness/hooks/*`・`lift/runtime/ss_hle.{c,h}`・`lift/harness/b2d1/*`・`lift/data/prune-*.tsv`・`lift/harness/seeds/*-seeds*.txt`・`lift/plugins/*/seeds.tsv`・`lift/plugins/*/rva-tables.txt`・`lift/plugins/*/data.tsv`・`inputs/plugin-hooks.tsv`・`inputs/builtin-excluded.tsv`・`inputs/plugin-options.tsv` に対する新規作成および `+` 行追加を無条件に拒否する。
  3. **プラグイン定義・引数ファイルでの個別フラグ・RVA・省略指定の禁止**: `lift/plugins/*/plugin.tsv`・`lift/harness/**/*.args`・`hyb-args.tsv` の非コメント行における `--seh-handler`・`--hook-points`・`--site-overrides`・`--swap-entries`・`--hle-entries`・`--prune-list`・`--rva-tables`・`--seeds`・`rva:0x...`・`omit=0x...`（および `plugin.tsv` の `hook=existing`・非 `-` の `omit` 列）の純増を、同一ファイル内 `-` 行との厳密なトークン単位マルチセット差分で拒否する（`hook=none`・`args=--pdata`・`omit=-` のクリーンなプラグイン定義追加や、既存フラグの一部を先に削除して残りを後続 PR へ残す段階撤去は通過させる）。
  4. **製品コードでのプラグイン/DLL 名・Delphi クラス名ハードコード禁止**: `lift/runtime/*.{c,h}`・`lift/crates/**/*.rs`（`tests/`・`tests.rs`・`*_test.rs`・`#[cfg(test)]` ブロックを除く）・`app/src/**/*.{ts,tsx,js}`（`*.test.*`・`*.spec.*`・`__tests__/` を除く）のコメント除去済み追加コードにおいて、個別プラグイン・DLL 名（`vital.vst3`・`serum`・`ilvideo`・`iltools`・`quickfontcache`・`blend2d`・`flengine`・`elastique`・`dsp_ippv2`・`fruity`・`maximus`・`khs`・`python312`）および Delphi フォーム・スレッドクラス名（`TMIDIForm`・`TFruityLoopsMainForm`・`TPlugListForm`・`TQuickPopupMenuWindow`・`TMixerThread_ASIO`・`TSTBThread`）の純増を拒否する。`app/test/`・`lift/crates/*/tests/`・`lift/runtime/test/`・`tools/e2e/scenarios/plugins/`・宣言的インストーラ一覧（`ci/external-extra.tsv`・`ci/artifacts.lock`・`inputs/external-plugins.tsv`）・純コメント・既存の汎用コード（`app/src/engine/worker.ts` の既存変数 `fruity` や `lift/crates/ss-build/` の汎用 `Plugins\Fruity\` ディレクトリ定数等）は対象外とし、誤検知ゼロを単体テスト（`spec/harness/diff-review.test.mjs`）で担保する。
- **残余リスク**: 既存の個別パッチ自体は Wave 1〜3 の撤去タスクが完了するまでリポジトリ内に残存する。また本規則は既知の対象名・フック構文・パッチファイルを静的検査するものであり、未知の新規プラグイン名や間接的な挙動回避については独立レビュー（`review.yml`）と汎用設計の運用を併用する。
