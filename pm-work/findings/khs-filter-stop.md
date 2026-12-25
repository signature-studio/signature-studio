# kHs Filter の挿入時停止（#3254）

## 実測結果

GitHub Actions 上で `node tools/e2e/run.mjs --only plugins/khs-filter-stop-probe` を実行した。DPR 1・2 ともに `Mixer - Insert 1` を確認し、Slot 1 の `More plugins...` から選択一覧を開いた。`khs` を入力して先頭行を実マウスでゆっくり二度押しし、その後 30 秒間観測した。両方で一覧は閉じ、受け入れコマンドは終了コード 0（`rows 2, accepted true`）だった。

**停止した API:** `CreateWindowExW`。両方の表示条件で、以下の停止行と、それに続く隔離行を観測した（`[err]` はページが付けるストリーム識別子）。

```text
[err] fle: CreateWindowExW: hInstance is not the lifted DLL (0x400000): not answered (decision 0071)
[err] fle: plugin fault isolated (an indirect call into a plugin): the stop above, from CreateWindowExW, ends the call of the plugin only; the call returns 0 and the run goes on
```

理由の全文が一致するのは `lift/runtime/ss_win.c` の `ss_imp_CreateWindowExW` にある `!ss_class_hinst_known(hinst)` の分岐。`lift/runtime/ss_class.c` の `ss_class_hinst_known` はリフトした DLL と認識済み実モジュールのハンドルを受け付ける。この呼び出しはその判定で止まっており、後続の `ss_class_lookup` には到達していない。クラス名の未登録による停止ではない。

| 引数 | 実測値 |
| --- | --- |
| `lpClassName` | 確認できない。停止行と直前のログに引数の値やクラス名は出ていない。 |
| `hInstance` | 実際に渡された値は確認できない。停止行の `0x400000` はメッセージに固定で書かれた DLL ハンドルで、観測した引数値ではない。 |

**停止後のウィンドウ:** 両方で、隔離行の受信後に `kHs Filter? (Insert 1)?` と表示された `TPluginForm` を観測した。どちらも停止行を読む前から `Fruity Wrapper? (Insert 1)?` として見えていた同じウィンドウ ID で、新たなエディターウィンドウの作成や内部の描画・操作可否までは確認できない。時刻は slow double-click 完了後の観測開始から、各タイトルを最初に読み取った時点までの経過時間で、実際のタイトル変更時刻ではない。

| 表示 | ウィンドウ ID | Wrapper 名を初めて観測 | kHs Filter 名を初めて観測 |
| --- | ---: | ---: | ---: |
| DPR 1 | 193 | 3,662 ms | 15,204 ms |
| DPR 2 | 197 | 3,313 ms | 16,175 ms |

シナリオ結果 JSON の `scenarios[].results.engine.fle` に二度押しの直前から観測終了までに受信した `fle:` 行の全文を保存した。`engine.stops[].preceding` に停止行と隔離行それぞれの直前 20 行（`fle:` 以外も含む）を保存した。両方ともページの保持上限による欠落数 `engine.lost` は 0 だった。

## 受け入れ環境

過去の judge が止まった直接の理由は、`tools/e2e/run.mjs` がシナリオ起動前に要求する `lift/out-app/bundle/raw/ss-Oz` がなかったこと。このランナーでも開始時にはなかった。`.github/workflows/worker.yml` の非 engine 経路は `lift/out-app/bundle` のキャッシュ復元が不成立でも続行できる。`tools/harness/run-worker-judge.sh` は必要に応じて `app/dist` を作るが、バンドルを生成しない。過去のキャッシュが復元されなかった理由までは確認できない。

今回はビルド済みの `lift/target/release/ss-build` で `engine`、`bundle` を順に実行し、`npm --prefix app run build` も実行してから、受け入れコマンドを変更せずに検証した。製品コード・既存シナリオ・ゲートは変更していない。
