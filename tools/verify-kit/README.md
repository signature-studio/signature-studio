# tools/verify-kit: 実ブラウザ手動検証ツール群

実エンジンバンドルをローカルの Chrome / Firefox で検証する手動ツール群です（CI ゲートは `tools/boot-check/`・`tools/e2e/`・`tools/perf-gate/` が担当します）。過去の単発実験スナップショット（`serve-once-*.mjs` や未使用の実験用シナリオ・補助スクリプト）は git 履歴へ退避し、テストおよびライブスクリプトから参照されるファイルのみを残しています。

## 残置ファイル

- 環境・サーブ・実行スクリプト:
  - `env.sh` — 環境変数（`DISPLAY=:77`, `FF_PROFILE_ROOT`, `GECKODRIVER`, `NEWPORT`/`PREVPORT` 等）
  - `start-xvfb.sh` — Firefox WebGL 用の仮想ディスプレイ（`DISPLAY=:77`）起動
  - `serve.sh` — `vite preview` で指定バンドルをローカル配信
  - `serve-once.mjs` — `sdriveg2-lat.mjs` 単発実行ラッパー（CDP ヘルパーは `tools/boot-check/cdp.mjs` を直接参照）
  - `verify-bundle.sh` — バンドル検証用バッチランナー（`set -euo pipefail`。Node ベースの `scenes` / `export` / `play` / `p3` / `lat` / `long` 等を駆動。旧 Python 補助スクリプトを参照していた `fetch` / `preflight` / `idle` / `report` モードは Python 廃止に伴い未対応）
- 共通ライブラリ (`lib/`):
  - `lib/browser.mjs` — Chrome（`tools/boot-check/cdp.mjs` 経由）/ Firefox ブラウザ制御
  - `lib/netlog.mjs` — Chrome netlog 集計
  - `lib/png.mjs` — PNG デコード・RGBA 変換
- 検証ツール (`tools/`):
  - `tools/entry-check.mjs` — コールド起動・初回 idle 確認
  - `tools/warm-check.mjs` — ウォームリロード起動確認
  - `tools/sdrive-a1.mjs` — シーン・Mixer・入力シナリオランナー
  - `tools/sdriveg2-export.mjs` — WAV エクスポート検証ランナー
  - `tools/sdriveg2-lat.mjs` / `sdriveg2-lat-A.mjs` / `sdriveg2-lat-tp.mjs` — 再生・入力レイテンシ検証ランナー
  - `tools/mkbr.mjs` — ローカル配信用 `.br` 生成
  - `tools/wait-quiet.mjs` — 負荷・I/O・swap 静止待機ヘルパー
  - `tools/gd-wrap.sh` — geckodriver `--profile-root` ラッパー
  - `tools/scn-*.json` — `verify-bundle.sh` / `serve-once.mjs` が参照するシナリオ定義（13 件）

## 注意
- `kit/ffprof`（Firefox プロファイル置き場）を使用します。`gd-wrap.sh` が `--profile-root` を渡して OPFS の破損を防ぎます。
- 仕様・終了コード不変条件は `spec/verify-kit.test.mjs` および `spec/boot-verify-tools.test.mjs` で検証されます。
