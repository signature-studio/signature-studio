# AGENTS.md

このプロジェクト（Signature Studio）では、Windows 向け DAW エンジンを x86-64 から WebAssembly へ変換（lift）し、ブラウザ上で動かします。

## 目標
- P1: 10 秒以内に起動する。
- P2: UI が 120 fps で動く。
- P3: Song Mode で音が途切れない。
- 目標どうしがぶつかるときは、P3、P2、P1、サイズの順に優先します。
- 完成までに必ず達成する課題は、`pm-work/plan.md`（指示一覧 L-033）。

## 役割とハーネス V2 構成
- 作業者（`OPENCODE_MODEL` が既定・通常処理と初回再試行をすべて担当）: GitHub Actions（`.github/workflows/agent-v2.yml`）の隔離された `worker` ジョブ（`actions: read` 付き）で、Issue ごとに専用ブランチ `agent/issue-<N>` を作って作業します。非トリガーコメントは `agent-v2-noop-<run_id>` へ隔離し、正当な `oc-bridge` 起動の退避を防止します。`select-and-route`（`tools/harness-v2/run-select-and-route.sh`）が失敗・キャンセルされた場合も `report`（`tools/harness-v2/report-worker-attempt.sh`）が重複チェック付きで `attempt:failed stage=infra` を確実に投稿します。`merge-conflict` 起動で `origin/agent/issue-<N>` が 0 衝突でクリーンにマージできた初回は `clean_merge=true` で LLM を省略し `judge` → `open-pr` を実行して新 SHA を push します。CI 失敗再試行時は `prepare-worker-branch.sh` が失敗チェックラン診断および失敗 Actions ジョブ最大 3 件（`Merge Gate` 除外）のサニタイズ済みログ抜粋を `.handoff.md` へ注入します。`detectLayer()` は `## Non-Goals`・`## Invariants`・`## 対象外` セクションを除外してレイヤーを判定します。push 権限は隔離された `open-pr` ジョブだけが持ち、`main` へ直接 push しません。
- 状態管理（GitHub Project #3 + `pm-work/project-bridge/`）: チケットとエージェントの状態はすべて GitHub Project `#3` の `Status`（`Backlog`・`Ready`・`In progress`・`In review`・`Done`）で管理します（`ready`・`pm-hold`・`running`・`failed` ラベルや `/retry` コメントは廃止）。`oc-bridge` は読み取り専用の Cloudflare Workers KV バインディング `KILL_SWITCH_KV`（`agent_kill_switch` = `"on"` | `"off"`、Worker 側からの書き込みゼロ）と公開 `GET /kill-switch` を持ち、有効時は受動的なステータス更新（`In progress`・`In review`・`Done`・未マージ PR クローズ時の `Backlog` 戻し）のみを行って全エージェント起動・差し戻し・スイープ・Dependabot 起動を停止します。無効時は、L-039・L-111 に従い新規・再オープン `Task`（`issues` の `opened`・`typed`・`reopened`）とブロック解除を自動起動し、さらに `scheduled()`（`*/2 * * * *`、L-115 の例外として Workers 側で `KILL_SWITCH_KV` を監視し OFF 時に未着手・未ブロック `Backlog`/`Ready` を起動）および通常ライフサイクル Webhook（`push` による `main` 更新・`issues:closed`・`pull_request:closed`）から `sweepUnblocked()` を実行して、ページネーション済み GraphQL スナップショット・同時実行上限 `MAX_CONCURRENT_WORKERS=6`（未マージ `agent/issue-*` PR と `In progress` チケットの読み取り専用カウントを含むバックプレッシャ）のもとで未着手・未ブロック `Backlog`/`Ready` のみ起動します（停止中の `In progress`・`In review`・`circuit-breaker` チケットの定期タイマー再起動は L-115 により禁止。結果なしで孤立した `In progress` チケットは運用者が手動で `In review` / `Backlog` へ戻すか差し戻しコメントを投稿して復旧します）。さらに `attempt:failed` 時の自動再試行（`<!-- project-bridge:run:retry -->`）、`llm-review-sendback` の `In progress` レース吸収（`attempt:pr-opened` 側での未処理レビュー回収を含む二相ハンドシェイク）、Merge Queue 退去（`pull_request:dequeued`、手動 `MANUAL` 除外）およびスタック子 PR 更新競合（`<!-- harness-v2:restack-conflict pr=#P -->`）時の `<!-- project-bridge:run:merge-conflict -->` 復旧、未マージ `pull_request:closed` の `Backlog` 復帰、`check_suite:completed` 失敗時（`github-actions`・`github-advanced-security`、4 種類の失敗結論、`agent/issue-*`・`refs/pull/*` 対応）の SHA 単位上限 1 回・サイクル上限 2 回の `<!-- project-bridge:run:ci-failure sha=<head_sha> -->` 復旧（CI 失敗再試行の上限到達時は `In review` + `<!-- harness-v2:circuit-breaker -->` で停止（Wave 4B で撤廃予定）。`oc-pm` レビュー未投稿の `pr-review` クラッシュ時は PR に `<!-- project-bridge:pr-review:rerun <sha> -->` を SHA 単位 1 回投稿し、`pr-review.yml` 側の再実行失敗サーキットブレーカー停止は `L-117` により廃止済み）、CodeQL 後着完了時の自動マージ再確認（PR に `<!-- project-bridge:auto-merge:recheck <sha> -->` を SHA 単位 1 回投稿）、および `pm-decomposed` 前提 Issue クローズ時のイベント駆動 `<!-- project-bridge:run:unblocked-retry -->` 再起動を行います（`create-issues.mjs` は依存・Project Status 設定後に Issue Type を確定し二重起動を防止）。実行開始時（最新ライフサイクル確認付き）に `In progress`、エージェント終了時に自動で `In review` へ移動します。差し戻しは `Status` を `In progress` に戻すか、`In review`（または非実行中の孤立 `In progress`）の Issue にコメントを投稿します。
- 再試行とエスカレーション（L-113・L-117）: 失敗・差し戻し時は `.handoff.md` を生成し、初回・人間差し戻し・マージコンフリクト再試行・一次失敗/レビュー差し戻し後・`OPENCODE_MODEL_SLOW` 後の継続試行はすべて `OPENCODE_MODEL` で実行します。`OPENCODE_MODEL` 継続不能が確定した場合（作業/判定/diff-review 失敗 4 回・異なる head SHA の `oc-pm` `CHANGES_REQUESTED` 5 回・実質失敗合計 6 回。インフラ/`open-pr`/マージコンフリクト再試行は除外）のみ `OPENCODE_MODEL_SLOW` を 1 回限り起動します（`title`/`summary` は常に `OPENCODE_MODEL`）。前提完了による `unblocked-retry` は一次失敗カウンタのみリセットし、`OPENCODE_MODEL_SLOW` 消費済み状態は保持します。`L-117` により作業者・ワークフロー側の再試行上限停止は全廃し、`OPENCODE_MODEL_SLOW` 後も `OPENCODE_MODEL` で無停止継続しつつ実質失敗時に 1 回だけ非停止の `<!-- harness-v2:decompose-request -->` を投稿して `pm-triage.yml` を起動します。`pr-review.yml` と `pm-triage.yml` は常に `OPENCODE_MODEL` のみを使用します。
- 自動レビュー・自動マージ・CI ゲート: PR・Merge Queue（`app-ci.yml`・`engine-build.yml` のみ `merge_group` トリガーを許可。`merge_group` ではシークレット付きジョブ開始前に信頼済み `merge_group.base_sha` 上の `tools/harness-v2/verify-merge-group.mjs` でフォーク PR・未信頼作成者・非運用者の `.github/` 変更を fail-closed 拒否し、`R2_ARTIFACT_*` を渡さない）ごとに `.github/workflows/app-ci.yml`（Tier-0 高速チェック + `pull_request` 上の `tools/harness-v2/diff-review.mjs --strict` + 完全一致ハッシュのキャッシュ済み WASM 再利用 Tier-1 E2E / Perf Gate + 常時レポートの `Merge Gate (app-ci)`）、`.github/workflows/engine-build.yml`（`scope` 判定によるエンジン関連変更時の Zero-emsdk ビルド / `merge_group`・`main` push 時の完全一致キャッシュ再利用 + Tier-1 E2E / Perf Gate + 常時レポートの `Merge Gate (engine-build)` + 本番デプロイ + `main` push 時のスタック PR 子 PR 自動更新 `restack-children`）、および `.github/workflows/pr-review.yml`（読み取り専用 OpenCode による LLM コードレビューと Approve / Request changes）が走ります。全必須ゲート（Tier-0・該当 Tier-1 E2E・Perf Gate・CodeQL・LLM レビュー承認。PR プレビューデプロイ `Deploy PR Worker Preview*` は非ブロッキング）通過後に `main` チェックアウト上の `tools/harness-v2/run-auto-merge.sh`（短時間反映待ちループ最大 150 秒・`gh pr merge` 最大 4 回リトライ・無害レース吸収付き）が自動マージ（Merge Queue 有効時は `gh pr merge --auto` で投入）します。Issue/PR クローズ時または非停止 `<!-- harness-v2:decompose-request -->` 発生時（`issue_comment:created`、`oc-worker` 投稿のみ、`pm-triage-noop-<run_id>` 隔離、`pm-apply-singleton` 直列化）に `.github/workflows/pm-triage.yml`（1 回自動修正リトライ付き）が `collect-open`・全モード実在パス検証・オープン数/24h 上限なし（1 回上限 `MAX_ISSUES_PER_RUN=20`、重複排除・L-037・accept・ホットファイルガード維持）のもとで `pm-work/plan.md`・実コードと照合して起票・前提分解（Issue 単位 1 回/1 件上限、非 `In progress` 時は `#N blocked_by #P` + `Backlog`、`In progress` 時は `#N blocked_by #P` のみ付与しステータス維持・`In review` 終了後も `#P` クローズ時に `oc-bridge` がレビュー待ちのオープン PR を除き `Ready` 昇格＋`unblocked-retry` 再起動、`<!-- harness-v2:pm-decomposed prereq=#P -->` 投稿、他実行可能 0 件時は `mode="replenish"` で独立タスク 1 件可、無ければ `noop`）を行います（未ブロックは `Ready`、ブロックありは `Backlog`）。`workflow_dispatch`・`schedule`・`workflow_run`・`workflow_call` は置きません。

ワークフローとハーネス（駆動、判定ツール、テスト、設定）はテストを通してから改善します。

## 作業者の手順
タスクは GitHub の Issue です。題名がタスク名で、本文にタスクの全ての情報を書きます。受け入れコマンドは、本文の ` ```accept ` コードブロックに 1 つだけ 1 行で書きます。
作業者に渡されるのは、この `AGENTS.md` と Issue 本文（再試行時は `.handoff.md`）だけです。本文に無い情報を前提にしません。
1. タスク（および `.handoff.md` があればその内容）を読みます。
2. 変更を実装し、受け入れコマンドを実行して出力をそのまま報告に貼ります。
3. 変更を commit します（push はしません。`guard/judge.sh` と `diff-review.mjs` が通った差分だけを後続ジョブが PR ブランチへ push します）。
4. 受け入れコマンドが通らないときは、変更を commit したうえで出力を報告に貼って終えます。

- ターンを終えるのは、受け入れが通って commit した時か、続けられない理由を報告に書く時だけです。バックグラウンドコマンドの完了待ちでターンを終えません。
- 未 commit の変更を残したまま終了しません（`guard/judge.sh` は未 commit 変更があると失敗します）。
- 長く掛かるコマンドはフォアグラウンドで直接実行し、シェルツールの `timeout` 引数に十分な値（最大 5400000 ms = 90 分）を渡します。コマンド先頭に `timeout` や `sleep` を書きません。

## 守ること（依頼者の指示。指示一覧 `pm-work/ledger/instructions.tsv` にある）
- 不要な後方互換性（旧バージョン形式の読込フォールバック、旧 API・エクスポートのエイリアス維持、過去バージョンの R2 / OPFS データ保持、マイグレーションコード、後続コミットで削除する前提の一時的な互換シム）を**いかなるコミット単位でも**一切作らない（L-103・L-108）。仕様を変えたら呼び出し元・スキーマ・テストをすべて単一コミット内で新しい形に一括置換し、古いコードとアセットを同時に削除する（`tools/harness-v2/diff-review.mjs` Rule 9 が PR 内の全コミットを個別に検査する）。
- プロダクト名は Signature Studio とし、プロダクトコード・インフラ構成へ新しい旧称表記を増やさない（L-104）。
- GitHub Actions では常にパフォーマンス測定を含む回帰ゲート（`perf-gate`）を実行し、P1・P2・P3・`ss-interp` フォールバック予算の悪化を自動阻止する（L-105）。
- 依頼者が明示した例外（OPFS ダイアログ）を除き、`app/` 配下に独自の UI・バナー・モーダル・カードを作成しない。`app/index.html` に `hidden` 要素や HTML コメントを残さず、また「オフラインモード」の代替画面やフォールバックを作らず、オンラインで動作させる実装を行う（L-106）。
- ゼロコストレンダリングを厳守し、SharedArrayBuffer・OffscreenCanvas・WASM 線形メモリ直読（WebGL2 `texSubImage2D`）で完結させ、1 ピクセルも JS↔WASM 境界やメイン↔Worker 境界へコピーしない（L-107）。`getImageData`・`putImageData`・`createImageData` 等のピクセルコピー API は `app/src/` への新規追加を禁止する。
- 製品に新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を追加しない（オプションは作らず、デフォルトで全部有効にする）。
- Python は調査と検証にだけ使い、製品と本番の処理には使わない。
- ベンダー名と Cloudflare の識別子をファイルに書かない。
- commit の名義を変えない（環境の git 設定のまま）。commit・タグ・PR に AI 署名行を付けない。
- 必要の無いブランチを作らない。
- 他のプロジェクトのセッション、portal ツール、依頼者の設定と資格情報に触れない。
- リポジトリの外にファイル・ユニット・設定を作らない。一時ファイルはリポジトリ内の `.tmp-*` に置き、終わったら消す。
- 製品の作業は Actions で行う。`gh workflow run` を手動実行しない。`schedule` と `workflow_dispatch` は置かない。
- 日本語のドキュメント・コメントには現代の標準的な IT 用語を使い、独自造語を使わない。
- 答えがリポジトリ・PR・run・Issue の状態に依る質問には、必ず状態を確かめてから答える（L-091）。
- `github-actions[bot]`（`github.token` / `GITHUB_TOKEN`）による PR の作成・レビュー・修正・コメント・コミット・push・マージを禁止し、書き込み系の GitHub 操作はすべて GitHub App トークン（`tools/harness-v2/mint-app-token.sh`）で処理する（L-109）。PR レビュー投稿には PR 作成者（`oc-worker-for-signature-studio[bot]`）とは別のレビュー用 App（`oc-pm-for-signature-studio[bot]`）のトークンを使う。
- 今後、Dependabot PR（`dependabot[bot]` かつ同一リポジトリの `dependabot/*` ブランチ）はエージェントが自動でマージする（L-110）。対象は `app/package*.json`・`lift/**/Cargo.{toml,lock}` の依存関係更新とし（`.github/`・`guard/`・`tools/harness-v2/` 等の保護領域は作業者 PR と同様に人間マージ）、`pull_request_target`・`workflow_run` 等の禁止イベントや `github-actions[bot]` による書き込みを使わず、`pm-work/project-bridge/` と GitHub App 経由で `main` 定義の Tier-0・該当 Tier-1 E2E/Perf Gate・CodeQL・`oc-pm-for-signature-studio[bot]` LLM レビューの全ゲート通過を検証したうえで自動マージする。
- `oc-bridge-for-signature-studio` には `Administration` 権限を読み取り専用であっても一切付与せず、既存の最小権限（`issues: write`・`organization_projects: write`・`metadata: read`・`pull_requests: read`・`checks: read`）のみで運用する（L-111）。非公開の Organization メンバーシップでは GitHub App Webhook や API 応答の `author_association` が `OWNER` / `MEMBER` ではなく `CONTRIBUTOR` として配送されるため、`pm-work/project-bridge/src/index.ts` では `/collaborators/{login}/permission` 等の実行時書き込み権限照会 API も `author_association` 判定も使わず、Rule 3（`issue-comment-sendback`）は `sender.type !== "Bot"`・`comment.user.type !== "Bot"` と `sender.login`・`comment.user.login` の双方が `BRIDGE_CONFIG.trustedOperatorLogins`（明示的な許可リスト）に含まれること、Rule 10（`issue-opened-autostart`）は `issues` イベント（`opened`・`typed`・`reopened`）に対して `issue.type.name === "Task"`・`sender.type !== "Bot"`・`issue.user.type !== "Bot"` と `sender.login`・`issue.user.login` の双方が `BRIDGE_CONFIG.trustedOperatorLogins` に含まれることを fail-closed で検証したうえで GraphQL `Bot` `__typename` マーカー確認により重複抑止する。同様に `tools/harness-v2/`（`constants.mjs` の `TRUSTED_OPERATOR_LOGINS`・`model-router.mjs`・`auto-merge-gate.mjs`）でも、非 Bot の人間レビュー・コメントについて `TRUSTED_OPERATOR_LOGINS` または `TRUSTED_REVIEW_ASSOC` で信頼判定する。
- GitHub Actions の OpenCode 認証は静的認証 JSON シークレットではなく OpenCode Console OIDC（`vars.OPENCODE_OIDC_CLIENT_ID` によるトークン交換で `OPENCODE_API_KEY` を取得）を使用する（L-112）。`L-109`・`L-031` を維持したまま、`.github/workflows/{agent-v2,pr-review,pm-triage}.yml` の OpenCode 実行ジョブ（`worker`・`llm-review`・`pm-plan`）に限りジョブ単位の `id-token: write`（他ステップは `exec env -u` で OIDC 環境変数を隔離）を、`.github/actions/setup-opencode/action.yml` に限りランタイムの `$oidc`・`$token` に対する `::add-mask::` 行のみを限定許可する。旧シークレットは `main` マージ後の実 OIDC 動作確認後に削除する。
- OpenCode のモデル指定は `OPENCODE_MODEL` と `OPENCODE_MODEL_SLOW` の 2 つのみに厳格制限し、他のモデル変数・シークレットおよび参照コード・ドキュメント・テストを後方互換シムなし（L-103・L-108）で全廃する（L-113）。すべての作業・レビュー・PM 起票は `OPENCODE_MODEL` を優先使用し、`OPENCODE_MODEL_SLOW` は `agent-v2.yml` で `OPENCODE_MODEL` 継続不能が確定した場合（作業/判定/diff-review 失敗 4 回・異なる head SHA の `oc-pm` 差し戻し 5 回・実質失敗 6 回。インフラ/`open-pr`/マージコンフリクト除外）のみ単発（1 回上限）で起動し、以降は `OPENCODE_MODEL` で無停止継続する（L-117）。
- 停止中チケットやサーキットブレーカーの定期再起動は禁止し、定期実行は `oc-bridge` の `KILL_SWITCH_KV` 監視と未着手・未ブロック `Backlog`/`Ready` 起動のみに限定する（`In progress` は同時実行上限の読み取り専用カウントのみ、L-115）。非停止 `<!-- harness-v2:decompose-request -->` 時の前提分解は `pm-triage.yml` が実在パス検証・Issue 単位 1 回/1 件上限（オープン数/24h 上限なし、L-117）で行い、前提クローズ時の `unblock-ready` のみで `<!-- project-bridge:run:unblocked-retry -->` を発火する。
- ハーネス・ワークフロー・`oc-bridge` の変更やデバッグに着手する前は必ずローカル `cf` CLI で `KILL_SWITCH_KV` の `agent_kill_switch` を `"on"` に切り替え（`wrangler` 実行および Cloudflare ID・ホスト名・ベンダー名の Git 記載は厳禁）、全修正 PR のマージ・デプロイ・検証完了後にのみ `"off"` へ戻す（L-116、詳細は `pm-work/AGENTS.md`）。すべてのイベントチェーン遷移からデッドエンドを排除しつつ `L-115` を厳守し、改善と監視を継続的に往復する。ハーネス保守・監視担当はプロダクトの Issue・GitHub Project `#3` ステータス・作業者 PR へ一切介入せず、ハーネスと運用ドキュメントの改善のみに専念する。`pm-work/plan.md` を現行ロードマップの一次ソースとし、`pm-work/issue-drafts/`・`pm-work/findings/` は現行 `HEAD` 未検証のまま引用しない。
- GitHub Actions 60 並列ランナーを活用し「チケットはマージまで停止しない」原則を徹底するため、`pm-triage.mjs` のオープン数/24h 上限、`oc-bridge` の同時実行上限、および全再試行上限サーキットブレーカー停止を後方互換シムなし（L-103・L-108）で全廃する（L-117。Wave 4 反映中: `pm-triage` 上限と作業者・ワークフロー停止は適用済み、`oc-bridge` 側上限・停止は Wave 4B で適用）。`MAX_ISSUES_PER_RUN=20`・重複排除・実在パス・L-037・accept・ホットファイルガード・`OPENCODE_MODEL_SLOW` 単発（L-113）・`L-115` は維持する。

## GitHub に登録済みの値
- Secrets: `R2_CACHE_ASSETS_ACCESS_KEY_ID`・`R2_CACHE_ASSETS_SECRET_ACCESS_KEY`、`R2_ARTIFACT_ACCESS_KEY_ID`・`R2_ARTIFACT_SECRET_ACCESS_KEY`、`CLOUDFLARE_API_TOKEN`、`GH_APP_CLIENT_ID`・`GH_APP_PEM`、`GH_REVIEW_APP_CLIENT_ID`・`GH_REVIEW_APP_PEM`
- Variables: `OPENCODE_MODEL`・`OPENCODE_MODEL_SLOW`、`OPENCODE_OIDC_CLIENT_ID`、`CLOUDFLARE_ACCOUNT_ID`、`GH_APP_INSTALLATION_ID`、`GH_REVIEW_APP_INSTALLATION_ID`

## 置き場所
- `app/` `lift/` `ci/`: 製品
- `tools/`: 製品の検査ツールとハーネス V2 ツール（`tools/harness-v2/`・`select-targets.mjs`・`task-accept.mjs`・`tools/e2e/`）
- `guard/`: 判定ツール（`judge.sh`・`scan.sh`・`flags.sh`・`deploy-lint.sh`）
- `spec/`: テスト（`spec/guard.test.sh`・`spec/workflow.test.sh`・`spec/harness-v2.test.mjs`・`spec/ab-*.test.mjs`）
- `.github/workflows/`: `agent-v2.yml`（作業フロー）、`app-ci.yml`（アプリ・ハーネス CI とプレビュー/本番デプロイ）、`engine-build.yml`（エンジンビルド・E2E・プレビュー/本番デプロイ）、`pr-review.yml`（LLM コードレビューと自動マージ）、`pm-triage.yml`（イベント駆動の PM 起票）、`quarantine.yml`（`run-quarantine` ラベル起動の非ゲート計測）
- `.github/actions/`: `setup-r2`・`setup-opencode`・`run-e2e`・`run-perf-gate`・`deploy-worker`（Composite Actions）
- `pm-work/`: PM 資料。運用規律（`pm-work/AGENTS.md`）、現行計画（`pm-work/plan.md`）、状態管理ブリッジ（`pm-work/project-bridge/`）、依頼者の指示一覧（`pm-work/ledger/instructions.tsv`）
