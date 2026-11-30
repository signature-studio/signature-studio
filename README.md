# signature-studio

FL Studio(Windows 版)のエンジンを x86-64 から C / wasm へ変換し、ブラウザで動かすプロジェクトです。目標と役割は `AGENTS.md` にあります。

| 場所 | 内容 |
|---|---|
| `app/` `lift/` `tools/` `patches/` `ci/` | 製品（前世代の main からそのまま引き継いだもの） |
| `guard/` | 判定ツール。作業ジョブの最終ステップで `guard/judge.sh` を呼び出します |
| `spec/` | テスト（`bash spec/guard.test.sh`、`bash spec/driver.test.sh`） |
| `ci/tasks/` | タスク（前世代の 6 件がある） |
| `driver/` | 駆動（閾値補充・生成器・タスク本文・キューの状態） |
| `queue/` | 閾値、生成器の入力と型、手動で作成したタスク |
| `ledger/` | 依頼者の指示一覧 |
| `opencode.jsonc` | エージェントの設定（作業者は Haiku 5.5、監査・受付は Sonnet 5.5） |

駆動は `.github/workflows/agent.yml` の fill です（`driver/fill.sh`）。キューは Issues です。
