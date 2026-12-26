# #2020: 全インストールツリー配信後の初回起動

## 起動ゲートを止めている処理

`f4b15172` のエンジンとバンドルを再ビルドし、Actions ランナー上の Chrome で測定した。`tools/harness/verify-engine-bundle.sh` は 651 個の Brotli アセットと 2,702 件のチェックサムを検証した後、起動時間の中央値 **38,250 ms** で失敗した（上限 15,000 ms、測定値 38,233 / 38,250 / 38,301 ms）。エンジンの状態は `engine-idle`、`error` は `null` だった。

同じバンドルとブラウザーで、`tools/boot-check/boot-bundle.mjs` の `bootBundle` と `measureBoot` を使って次の順に測定した。

| 条件 | 起動時間 |
| --- | ---: |
| 新規プロファイル | 38,648 ms |
| 同じプロファイルで再起動 | 10,295 ms |
| 同じプロファイルで、`Documents` 配下の `Downloads/FL Studio Mobile Factory Data` だけを削除して再起動 | 36,780 ms |

3 回とも Welcome 画面で `engine-idle` に到達した。3 回目は計測専用プロファイルでのみ実施し、バンドル、OPFS のアセットキャッシュ、その他のユーザーデータは変更していない。コピー先の有無だけで約 26.5 秒の差が再現した。

## 実行経路

- 配信で `Plugins/Fruity/Generators/FL Studio Mobile/Installed` がゲストに見えるようになった。コピー先のない最初の起動では、ゲストがこのファクトリーデータをユーザープロファイル内に展開する。最後にゲスト自身が `.copied.ini` を書く。
- 計測用のタイマーを入れた別の起動では、このコピー先に **1,413 件のステージ作成と 1,413 件の公開**があった。最初の作成から最後の公開までは約 28 秒。ステージ作成の累計は 3.6 秒、公開の累計は 8.1 秒で、これらにはハンドルの取得や後片付けなど、計測区間外の処理は含まれない。メインのエンジン Worker で測ったチャンク取得は 41 回、待ち時間の累計は 493 ms だった。
- `lift/harness/vfs_lazy.h` の `vl_load` はゲストのエントリーポイントの呼び出し前にインデックスを登録する。計測では `main_start` が約 2.1 秒、最初の描画が約 3.3 秒だった。時間がかかるコピーはその後であり、インデックスの登録自体が 15 秒を超えたわけではない。
- `lift/runtime/ss_vfs.c` の `host_create_node` はユーザープロファイルのファイル作成をホストへ委譲する。`app/src/engine/wasm-runtime.ts` の `ss_js_opfs_io` が書き込み時にステージを用意し、コミット時に閉じる。`app/src/engine/opfs-stream.ts` の `opfsStreamStore` と `OpfsUserFiles.close` がファイルごとにステージを作成し、公開し、後片付けする。計測用タイマーは製品コードに残していない。

## 検証結果と前提タスク

Issue の受け入れコマンドは終了コード 0。全 27,401 ファイルの照合で未同梱 0 ファイル・0 バイト、網羅性テスト 22 件が成功した。ロック済み `welcome-flow` の A〜D はすべて `trapped: false`、`opened: true`、`welcomeClosed: true`、`startStalls: 0` だった。全フローで最後のウィンドウ名は `Problems loading the project` だったため、プロジェクトの正常な読み込みまで確認できたわけではない。QuickFontCache の読み込み失敗は再現せず、エンジンログに同 DLL の登録があった。

残る起動の前提は、新規プロファイルでゲストが行う大量のファイル作成を高速化すること。配信を欠落させたり、`.copied.ini` を先に作成してゲストの処理を省いたりせず、OPFS のファイル作成・公開経路で対応する必要がある。前提タスクでは、既存ファイルの置換、書き込み失敗時の復旧、File → Open / Save の挙動を維持し、新規プロファイルで変更なしの起動ゲートを再実行する。

## HEAD での再計測（`115413bd`、#3340 取り込み後）

上の 38,250 ms の計測元 `f4b15172` は、現在のリポジトリ履歴に存在しない。以下は現 HEAD で `ss-build engine`、`ss-build bundle`（完全性照合は未同梱 0 ファイル・0 バイト）を実行し、`tools/boot-check/boot-bundle.mjs` で計測した結果である。boot-bundle は起動ごとに新しいプロファイルを使うため、4 回すべてでファクトリーデータのコピーが走っている。

| 測定 | 起動時間 |
| --- | ---: |
| 中央値（3 回のウォーム起動: 22,459 / 23,611 / 24,873 ms） | 23,611 ms |
| コールド起動 | 24,489 ms |

起動ゲートの上限 15,000 ms は依然として超えている。P1 の目標 10 秒には届いていない。#3340 により 38 秒から 24 秒程度まで短縮されたが、ゲートは通らない。

1 回の計測のタイムライン（ミリ秒）は次のとおり。`main_start` 2,292、`first_pixel` 3,776、最初の `lazy_wait` の記録 11,133、`idle` 22,109。`first_pixel` から `idle` までの約 18 秒が、ゲストによるファクトリーデータの展開と lazy 読込の待ちに当たる。エンジンログは先頭 3,072 行と末尾 1,024 行しか保持されず、`missing-path` が約 47,000 行を占めるため、展開区間の内訳はログからは読み取れていない。

残る原因の候補は、`app/src/engine/opfs-stream.ts` の `OpfsUserFiles.create` → `close` → `opfsStreamStore` の `stage` と `publish` の経路である。新規ファイル 1 件ごとに、存在確認、一時ファイル（stage）の作成、書き込み、flush、`move`（rename）の複数の非同期 OPFS 往復が発生する。次の作業では、この経路の往復数を減らす変更を入れ、boot-bundle で 15 秒未満を確認すること。その際、書き込み失敗時の復旧、既存ファイルの置換、File → Open / Save の挙動は変えないこと。

## 検証記録（`9df5c5c2`: `origin/main` `1114aef6` を取り込んだ HEAD）

受け入れコマンドの各段を、この HEAD でフォアグラウンド実行した。すべて終了コード 0 だった。

- `npm --prefix app run build`、`npm --prefix app test`（118 ファイル・2,631 件成功）
- `node --test spec/plugin-run.test.mjs`
- `cargo test --locked --manifest-path lift/Cargo.toml -p ss-build`（全テスト成功）
- `cargo build --release --locked --bin ss-build`、`ss-build engine`、`ss-build bundle`（27,401 ファイル・2,146,436,398 バイト、未同梱 0 ファイル・0 バイト）
- `node --test spec/verify-fl-completeness.test.mjs`（22 件成功）、`bash guard/scan.sh`

起動時間は `L-009` に従い GitHub Actions でのみ計測する。この HEAD の起動時間は未計測で、上の「HEAD での再計測」の値（中央値 23,611 ms）が最新の計測値である。起動ゲート（15,000 ms 以下）と welcome-flow ゲートは、この HEAD では依然として未確認である。

## 現 HEAD（`bd5e304b`、`origin/main` `dcef1dc5` 取り込み後）の計測

`ss-build engine` と `ss-build bundle` を完了させ（未同梱 0 ファイル・0 バイト、27,401 ファイル、2,146,436,398 バイト、failures なし）、この HEAD で計測した。

| 測定 | 起動時間 |
| --- | ---: |
| 中央値（3 回のウォーム起動: 17,745 / 18,141 / 17,400 ms） | 17,745 ms |
| コールド起動 | 17,895 ms |

起動ゲートの上限 15,000 ms は依然として超えている（約 2.7 秒超過）。前回計測（23,611 ms）より短いが、ゲートは通らない。`verify-engine-bundle.sh` の起動ゲートはこの HEAD では失敗する。

welcome-flow（A〜D）は 4 フローとも `trapped: false`、`state: engine-idle`、`opened: true`、`welcomeClosed: true`、`startStalls: 0` で通過した。QuickFontCache の読み込み失敗はこの HEAD では再現しなかった。ただし 4 フローとも最後のウィンドウ名は `Problems loading the project` だった。プロジェクトの正常な読み込みはまだ確認していない。

残る課題は起動ゲート（15 秒以下）だけである。上の「起動を止めている処理」で述べたとおり、初回起動でゲストが行うファクトリーデータのコピー（OPFS の stage → publish の往復）が支配的である。この変更ではその経路を変えていない。配信を欠落させたり `.copied.ini` を先に作ったりする回避は、依頼の要件に反するため行わない。
