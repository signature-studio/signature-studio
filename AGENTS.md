# AGENTS.md

Signature Studio は、Windows 向け DAW エンジンを x86-64 から WebAssembly へ変換（lift）し、ブラウザ上で動かすプロジェクトです。
このファイルは作業者エージェント（`worker.yml`）とレビュー担当（`review.yml`）が信頼済み `main` から読み込む作業契約です。ハーネスの内部設計は `docs/HARNESS_V3.md` を参照し、本書へ転記しません。

## 目標と優先順

- P1: 10 秒以内に起動する。P2: UI が 120 fps で動作する。P3: Song Mode で音が途切れない。
- 目標が競合するときは **P3 > P2 > P1 > サイズ** の順に優先する。
- 製品ロードマップと実測分母は `pm-work/plan.md`（`L-033`）を参照する。

## 作業手順

タスクは GitHub Issue です。題名がタスク名で、本文に前提と要件があり、受け入れコマンドは本文の ` ```accept ` ブロックに 1 行で書かれます。作業者への入力は `AGENTS.md`、Issue 本文、再試行時の `.handoff.md` だけです。

1. Issue 本文と `.handoff.md`（ある場合）を読み、現在の `HEAD` の実コードを確認する。
2. 変更を実装し、`accept` コマンドをフォアグラウンドで実行して、出力をそのまま報告に貼る。
3. 変更を `commit` する。`push` はしない（`guard/judge.sh` と `tools/harness/diff-review.mjs` の通過後に、`open-pr` ジョブが `agent/issue-<N>` へ `push` する）。
4. `accept` が通らない場合も変更を `commit` し、出力と理由を報告に貼って終了する。

厳守事項:

- 未 commit の変更を残したまま終了しない（`guard/judge.sh` が失敗する）。
- バックグラウンドコマンドの完了待ちでターンを終えない。長時間コマンドはフォアグラウンドで実行し、シェルツールの `timeout` 引数に十分な値（最大 5400000 ms）を渡す。コマンドの先頭に `timeout` や `sleep` を書かない。
- `lift/crates/` を変更しないエンジン作業では、ビルド済みの `lift/target/release/ss-build` をそのまま使い、不要な `cargo build --release` をしない（キャッシュ効率を保つ）。
- 過去の調査資料は、現在の `HEAD` の実コードで確かめずに引用しない。

## 検証コマンド

- ポリシー・静的検査: `bash guard/scan.sh`、`bash guard/flags.sh origin/main HEAD`、`bash guard/deploy-lint.sh`
- 差分検査: `node tools/harness/diff-review.mjs --base origin/main --head HEAD --strict`
- ハーネス・CI テスト: `node --test spec/ci/*.test.mjs spec/harness/*.test.mjs`
- Rust: `cargo fmt --manifest-path lift/Cargo.toml --all -- --check`、`cargo test --locked --manifest-path lift/Cargo.toml -p ss-build`
- 製品: `npm test --prefix app`、`tools/boot-check/boot-bundle.mjs`、`tools/smoke/welcome-flow.mjs`、`tools/plugin-run/run.mjs`

## 保護パス

- 保護パスの一次定義は `tools/harness/constants.mjs`（`LOCKED_GATING_PREFIXES`・`LOCKED_GATING_EXACT_FILES`・`LOCKED_HARNESS_SPEC_RE`）だけとする。作業者ブランチ（`agent/issue-*`）からの編集は機械的に拒否され、人間のマージが必要になる。
- 主な対象: `AGENTS.md`、`docs/DECISIONS.md`、`docs/HARNESS_V3.md`、`pm-work/ledger/instructions.tsv`、`pm-work/project-bridge/`、`.github/workflows/`、`.github/actions/`、`.opencode/`、`guard/`、`tools/harness/`、`tools/task-accept.mjs`、`lefthook.yml`、`tools/perf-gate/`、`tools/boot-check/`、`tools/smoke/`、`tools/e2e/` のゲート・シナリオ基盤、`spec/{ci,harness,bridge}/`。
- テストの弱体化、`expectFail` の無断追加・緩和、ゲートの迂回は禁止する。ハーネスの改善はテストを通して行う（`L-025`）。

## 製品の不変ルール

依頼者の指示は `pm-work/ledger/instructions.tsv`（`L-001`〜`L-141`）が一次ソースです。エージェントの設計判断（`docs/DECISIONS.md`）とは区別します。

- `L-103`・`L-108`（互換シム禁止）: 旧形式のフォールバック、旧 API・エクスポートの別名、一時的な互換シム、過去データの保持を、どのコミット単位でも作らない。仕様を変えるときは呼び出し元・スキーマ・テストを 1 コミットで置き換え、古いコードとアセットを削除する（`diff-review.mjs` Rule 9 が全コミットを検査する）。
- `L-104`（命名）: プロダクト名は Signature Studio とし、旧称の表記を増やさない（`guard/scan.sh` の `flname` 規則）。
- `L-105`（性能ゲート）: `perf-gate` で P1・P2・P3 と `ss-interp` フォールバック予算の悪化を止める。
- `L-106`（独自 UI 禁止）: 依頼者が認めた例外（OPFS ダイアログ）を除き、`app/` に独自の UI・バナー・モーダル・カード・オフライン代替画面を作らない。`app/index.html` に `hidden` 属性や HTML コメントを残さない。回復可能なエラーは FL 自身の `MessageBoxW` で通知する（ADR-010）。
- `L-107`（ゼロコピー描画）: SharedArrayBuffer・OffscreenCanvas・WebGL2 `texSubImage2D` の直読で完結させ、`app/src/` にピクセルをコピーする API（`getImageData`・`putImageData`・`createImageData` 等）を新たに使わない。
- `L-002`（オプション禁止）: 製品に新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。既定で有効にする。
- `L-005`・`L-006`・`L-031`・`L-032`（機密）: ベンダー名、外部エッジ事業者の識別子（32 桁の 16 進数、`*.workers.dev` 等）、シークレットの UUID をファイルに書かない。`add-mask` は `.github/actions/setup-opencode/action.yml` の許可行だけに限る。
- `L-008`・`L-124`: Python は調査と検証にだけ使う。OSS は lift の代わりにソースから WASM をビルドしてもよい。
- `L-009`: 製品作業・実測・インストーラ抽出は GitHub Actions で行う。
- `L-109`・`L-111`: 書き込み系の GitHub 操作は `tools/harness/mint-app-token.mjs` の App トークンだけで行い、`github.token` は使わない。
- `L-112`・`L-132`: **ローカルで `bws` と `wrangler` を実行しない**。
- `L-113`: モデル指定は `OPENCODE_MODEL` と `OPENCODE_MODEL_SLOW` の 2 変数だけとする。
- `L-127`・`L-129`: FL のデータは未同梱 0 バイトで配信する。読み込み中の資源に独自のローディング UI を作らず、FL からは「遅いハードディスク」に見えるようにする。
- `L-141`（個別パッチ禁止）: シンプルなロジックでバイナリを lift し、汎用 API を網羅する。個別の関数・DLL・プラグインに対するパッチ（HLE・RVA フック、関数スキップ、ハードコード DLL 分岐・ダミー DLL、手動ジャンプテーブル・シード・プルーニングリスト、Delphi クラス名分岐等）を新たに追加せず、既存分を全廃する（`diff-review.mjs` Rule 15 `no-per-target-patch` が専用パッチファイル・`.tsv`/`.args`・製品コード対象範囲 `lift/runtime/*.{c,h,inc}`・`lift/crates/**/*.rs`・`app/{src,worker,shared}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}` 内のパッチフラグ／RVA／非システム DLL・`.vst3`／列挙済み対象名の新規追加を機械遮断し、既存の削除を通す。裸の 16 進定数・対象外パス・列挙外の裸の名称は `review.yml` で補完する；ADR-018）。

## commit と受け入れの規則

- commit の名義を変えない。commit・タグ・PR に AI の署名行を付けない。
- 不要なブランチを作らない。他のプロジェクトや依頼者の資格情報に触れない。
- リポジトリの外にファイルを作らない。一時ファイルはリポジトリ内の `.tmp-*` に置き、終わったら消す。
- 受け入れコマンドの出力は改変せずに報告する。通らない `accept` を通ったと報告しない（`L-036`）。
- `accept` コマンドは 2 段階で検証する（`tools/harness/task-accept.mjs`・`run-worker-judge.sh`）: 起票・準備時は 3 セグメント機能 ID（例 `windows/browser/search`）や未存在の `--area`/`--scenarios`・ロック済みスクリプト（`tools/e2e/run.mjs`・`tools/place-plugin-dlls.mjs`・`guard/*.sh`）を即拒否し、作業者コミット後のジャッジ時（`--require-existing --repo-root "$PWD"`）に明示された全シナリオ・テスト・スクリプトの実在を必須とする（テスト内容の実質はレビューで検査する）。スイート全体には `npm --prefix app test`・`cargo test -p <crate>`・`node --test spec/{ci,harness,bridge}`・`node --test tools/e2e/test` を使える。
- 日本語のドキュメントとコメントでは、標準的な IT 用語を使う。

## 参照先

| ドキュメント | 役割 |
|---|---|
| `pm-work/ledger/instructions.tsv` | 依頼者の不変指示（5 列目は機械検証される施行先） |
| `docs/DECISIONS.md` | エージェントの設計判断（ADR） |
| `docs/HARNESS_V3.md` | ハーネス、ワークフロー、`oc-bridge`、運用手順 |
| `pm-work/plan.md` | 製品ロードマップと実測分母 |
