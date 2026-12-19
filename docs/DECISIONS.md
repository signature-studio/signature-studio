# docs/DECISIONS.md — エージェント自律設計の運用 ADR

このドキュメントは、Signature Studio の運用・ハーネス・アーキテクチャにおいて、エージェントが自律的に決定した技術設計（ADR: Architecture Decision Record）をまとめたものです。

## 依頼者指示（`instructions.tsv`）との境界

- **依頼者の不変指示**: `pm-work/ledger/instructions.tsv`（`L-001`〜`L-136`）に記録されています。エージェントは依頼者の指示を独断で改変・上書きしてはなりません。
- **エージェント自律設計（本書）**: `L-025`・`L-130`・`L-131` の自律運用原則に基づき、テストと保護パス境界（人間マージ必須）を通じてエージェントが設計・実装した具体的な閾値、セキュリティ境界、統合方式を記録します。**依頼者による個別承認は未取得**であり、依頼者の不変指示と混同しないよう本書へ分離して管理します。
- ワークフローや `oc-bridge` の現行アーキテクチャは `docs/HARNESS_V3.md`、製品ロードマップと実測分母は `pm-work/plan.md` を参照します。ADR-001〜ADR-007 に残る `tools/harness-v2/` 等の旧パスは決定当時の記録であり、現行の対応先は `tools/harness/` です（ADR-011）。

---

## ADR-001: `L-129` 本番ブラウザエラーの信頼境界と 5 段階機械検証ゲート

- **状態**: 実装済み（Phase 1: PR `#1992`、Phase 2: `#2057`）
- **背景**: 依頼者指示 `L-129` により、本番ブラウザエラーを Workers Service Binding 経由で `oc-bridge` へ転送し、重複統合のうえ自動起票・3 択トリアージ（`not_planned` / `will_fix_at_other_issues` / `ready_for_fix`）を行う仕組みが求められた。
- **決定（エージェント自律設計）**:
  - `oc-bridge` 側は非 HTTPS の内部 RPC `ClientErrorBridge.reportClientError` のみを公開し、`app/wrangler.jsonc` の `previews.services` は未定義のまま維持する。
  - `L-111` の信頼境界を変更せず、`oc-bridge[bot]` はすべての処理で未信頼作成者のまま維持する（`isTrustedIssueAuthor` / `isTrustedIssueUser` 非含有）。
  - `ready_for_fix` から `oc-worker[bot]` 作成 `Task` への昇格は、ペイロード上限（24 KB）・PII/パス/ファイル名サニタイズ・`<untrusted_browser_error_report>` 隔離に加え、5 つの機械検証ゲートで保護する: (1) リポジトリ実在パス検証、(2) 作業者禁止パス拒否（保護パスは人間への引き継ぎ）、(3) 線形 O(n) かつ `$` 全面禁止の固定プレフィックス `accept` 検証、(4) `L-104` / `guard/scan.sh`、(5) `L-037` / `L-118` 粒度・サイズ検証。
  - KV バースト上限（10 分あたり目安 10 件、KV 障害時 fail-closed）および POST 直後の GitHub Search 双方向重複調整は結果整合性下のベストエフォートとして運用する。
- **残余リスク**: 同時到達時の GitHub Search 双方ミスによる孤立重複は自動回収されない。昇格済み `Task` 本文も未信頼入力として扱い、隔離作業者 VM・`diff-review --strict`・独立 `oc-pm` レビュー・Merge Queue で多層防御する。

## ADR-002: `L-130` 孤立作業者の 180 分超過自動復旧（Layer 4b / 4c / 4d）

- **状態**: Harness V3（ADR-011）へ置換済み（旧実装: Layer 4b PR `#2078`・Layer 4c/4d 拡張）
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

- **状態**: Harness V3（ADR-011）へ一部置換済み（`L-113`・`L-117`・`L-119`・`L-126`・`L-134` 実装パラメータ）
- **決定（エージェント自律設計）**:
  - `OPENCODE_MODEL_SLOW` 単発起動および自動停止閾値は ADR-011 により Harness V3 の値（同一失敗 4 回、実質失敗 12 回、異なる head SHA の `oc-pm` `CHANGES_REQUESTED` 10 回、単発 `OPENCODE_MODEL_SLOW` 後に `Halted` へ遷移、`stage=infra` は除外）へ置き換えた（`docs/HARNESS_V3.md` §3）。
  - 前提分解（`pm` `mode=decompose`）: Issue 単位最大 `maxDecomposeRequests = 3` / `maxPmDecomposed = 3`（1 回 1 件、`MAX_ISSUES_PER_DECOMPOSE = 1`、`L-126`）、実質失敗 3 回ごと（`decomposeCadence = 3`）。
  - `oc-bridge` 制御上限: 1 tick 最大 40 サブリクエスト（`MAX_SCHEDULED_SUBREQUESTS = 40`、`ghRest` リトライおよび全 DO ack/fail/KV 呼び出しを含む 10 予備枠、`spec/bridge/cron.test.mjs` で検証）、1 スイープ最大起動 `maxLaunchesPerSweep = 20`、キルスイッチ再開最大 tick `maxResumeTicks = 10`、`auto-merge` 再確認クールダウン 120 秒、Merge Queue 同一 SHA 退去再確認上限 `maxMqRecheckPerSha = 1`（初回かつチェック緑・承認済み・非 dirty なら `review-recheck` `auto-merge` を 1 回のみ再送し、2 回目以降または競合時は `merge-conflict` 復旧へ昇格）。
  - Merge Queue の双方向退去・マージ後解放（Dependabot ↔ agent PR）は `BridgeStateDO` の SQLite テーブル（`issues` / `dependabot_prs`）とクールダウン制御で実装し、Path B の統一マーカー `<!-- harness-v3:dispatch {json} -->`（`target=review-recheck` / `target=dependabot-ci`、`reason=dequeued-release`）で起動する。旧 `<!-- project-bridge:* source=dequeued -->` マーカーと `dependabot-pr.mjs` の旧コメント解析は `L-103` に従い撤去した。
- **注記**: 依頼者指示 `L-134` に基づくスマートデッドロックサーキットブレーカーと `decompose` 上限 `3` 回の確定パラメータは本 ADR および ADR-011・`docs/HARNESS_V3.md` §3 に一元管理する。

## ADR-007: 外部プラグイン統合方式の確定 — 案 B（ゲスト内 Fruity Wrapper 一本化、`PEX-01`）

- **状態**: 決定済み（2026-12-17、`pm-work/plan.md` C-5 と同期）
- **背景**: 外部 VST3/VST2 統合において、案 A（別 Worker 単体ホスト: `app/src/plugins/`・`lift/harness/web/mt1/plugin-worker/`・`lift/harness/vst3a/`）と案 B（ゲスト内 `Fruity Wrapper` 経由の `LoadLibrary` + 共有ランタイム）が未決のまま並立し、双方が FL ミキサー/チャンネルへ未接続（到達 0 / 25 製品）の状態が続いていた。案 A は 1 インスタンスあたり初期線形メモリ 640 MiB 消費（`lift/harness/web/mt1/plugin-worker/build.sh:18,235` の `INITMEM=$((0x28000000))`）、UI ウィンドウ未接続（`IPlugView` 不在）、状態保存不可（読取専用 `IBStream`）、共有コア/複数モジュール不可、VST2 非対応という構造的制約を持つ。
- **決定（エージェント自律設計）**:
  - 外部プラグイン統合は **案 B（ゲスト内 `Fruity Wrapper` 経由の `LoadLibrary` + エンジン共有ランタイム）** に一本化する。
  - 実行時に未接続となっている案 A の単体 Worker ホスト実装（`app/src/plugins/`・`lift/harness/web/mt1/plugin-worker/`・`lift/harness/vst3a/`、および `lift/crates/ss-build/src/main.rs` が遅延バンドルへ含めている `plugins/{ott,serum2,vital}.wasm` の配信）は、関連テスト・計測スクリプト（`app/test/unit/plugins-ott.test.ts`・`app/test/unit/plugins-protocol.test.ts`・`tools/plugin-run/measure.mjs`・`lift/harness/web/mt1/plugin-worker/build.sh`）と同一コミットで削除する独立した `L-103` / Rule 9 整理タスクとして廃止する。
  - 残り 24 製品へ展開する前に、(1) `external-extra` の製品ビルド接続（`PEX-20`）、(2) Fruity Wrapper 未応答 33 import 解消と E2E 4 本合格（`PEX-04`/`PEX-18`）、(3) 代表 1 製品を FL の中で UI 表示・音声出力・`.flp` 状態保存・P3 音切れ 0・各 DPR 描画確認・E2E 合格まで一貫して通すこと、を前提ゲートとして完了させる。

## ADR-008: Harness V3 の起動経路 — Path B 単一コメントルーター（Path A は将来切替）

- **状態**: 採用（Harness V3 カットオーバー PR で実装）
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

- **状態**: 採用（Harness V3 カットオーバー PR とブリッジ PR で実装）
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

- **状態**: 承認済み（2026-12-19 フォローアップ監査におけるオーナー指示 `L-137`〔リベース後 `L-139`〕に基づく）
- **背景**: 2026-12-17 に旧モノリス `#1953`（内蔵プラグイン挿入 `INSTALLED_ROW` 未測定）と `#2039`（外部プラグイン E2E）が `NOT_PLANNED` でクローズされた直後に `PR #2214` が 44 本の旧バッチ Issue を廃止したため、生成シナリオ 286 件が `INSERT_MARK = '#1953'` へ、外部プラグイン関連 7 件が `EXTERNAL_MARK = '#2039'` へフォールバックし、計 293/294 件の `expectFail` がクローズ済み `NOT_PLANNED` Issue を指したまま静的配列をすり抜けていた。また `tools/e2e/features/file.tsv` にもクローズ済み `#1409` 注記が残存していた。
- **決定**:
  1. **`expectFail` 緩和・新規追加なしの正規オープン追跡への付け替え**: 既存の失敗シナリオ（`INSTALLED_ROW = null` による内蔵プラグイン挿入未実装 286 件、および外部 VST3 の Plugin database `.nfo`/`.fst` 動的生成＋案 B 垂直スライス未着地による外部プラグイン 7 件）の判定基準を一切緩めず、クローズ済み Issue 参照のみを正規のオープン追跡 Issue へ再紐付けする:
     - `INSERT_MARK`: クローズ済み `#1953` → オープン運用追跡 **`#2521`**（`tools/e2e/lib/plugins.mjs` の `INSTALLED_ROW` 実測および `insertFromDatabase` 有効化、286 件）。
     - `EXTERNAL_MARK`: クローズ済み `#2039` → オープン Stage 1 垂直スライス **`#2242`**（ADR-007 案 B・Fruity Wrapper 経由外部 VST3 垂直スライスおよび `plugins.rs` での外部 VST3 実 `.nfo`/`.fst` Plugin database エントリ生成経路のオーナー、7 件: `external-{ott,serum-2,vital}`・`position-{ott,serum-2,vital}`・`preset-serum-2-load`；`#2242` 完了後に Serum 2 / Vital 個別追跡へ分割またはマーク解除する運用手順を `tools/e2e/README.md` に明記）。
     - **`pm-work/created-issues.tsv` との関係**: `pm-work/created-issues.tsv` は `#1579`（行 292）で凍結された旧バッチ起票履歴であり、以降の運用・V3 追跡 Issue（`#2074`・`#2242`・`#2521` 等）は GitHub Issues 上を一次ソースとし、実行時の `OPEN` 状態は下記 CI ライブゲートが機械検証する。
     - `tools/e2e/features/file.tsv` の旧 `#1409` 注記を削除し、`CLOSED_NUMBERS`（`tools/e2e/scenarios/plugins/_generate.mjs`）へ `1409`・`1953`・`2039` を追加する。
  2. **VM 分離・ゼロ PR コード実行による 2 ジョブライブ GitHub ゲート（`.github/workflows/ci.yml`）**: `audit-expect-fail-scan`（`permissions: { contents: read }`、トークンなし・PR の JS/sh を一切実行せず `find`/`awk`/`grep`/`jq` で `tools/e2e/scenarios/**` と `tools/e2e/features/*.tsv` を純粋データとして走査しシンボリックリンクも拒否して JSON アーティファクト出力）と、別 VM の `audit-expect-fail`（`permissions: { issues: read }`・PR チェックアウトなし・アーティファクトをデータとしてのみ読み `gh api graphql` で全参照 Issue の `state == "OPEN"` を検証）の 2 ジョブへ分離し、PR 改ざん・`GITHUB_ENV`/`GITHUB_PATH` 経路を含むトークン隔離を保証した上で、`COMPLETED`・`NOT_PLANNED`・`UNKNOWN` を問わず非 `OPEN` の `expectFail` を全 PR で fail-closed 拒否する。
- **帰結**: 今後 `#2521`・`#2242`・`#2074` をクローズする際は、先に該当 `expectFail` を解除または後続オープン Issue へ付け替える必要がある（`tools/e2e/README.md` に手順を記録）。
