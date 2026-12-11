# Valhalla Room（Issue #1807）の現行 HEAD での検証記録

対象: `agent/issue-1807` の HEAD（コミット `8a61e72b`）。作業 2 の Plugin database・Mixer FX への挿入は、この Issue では完了していません。以下は、その前に確かめた事実と、切り出すべき前提です。

## 1. 確かめた事実（現行 HEAD で実行）

- 入力: `lift/out-app/external-extra/small/Setup Valhalla Room v2.0.5.exe`（13,327,528 B）。`ci/artifacts.lock` の SHA-256 と一致。`tools/external-inputs/extract.mjs --inno` が検査して VST3 を取り出す。
- 形式: VST3（`code$GetDir$VST3x64/ValhallaRoom.vst3`、4,051,456 B、`inputs/external-plugins.tsv` の 105 行）。VST2 行（106 行）は使っていない。
- ワーカーの構築: `bash lift/harness/web/mt1/plugin-worker/build.sh valhalla-room lift/out-app/external-extra/small lift/out-app/plugins/valhalla-room` が成功（約 1 分 40 秒。出力は `vst-ext.wasm` 20,227,912 B）。
- 受け入れ: `lift/target/release/ss-build tables && node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/ss-Oz" "Valhalla Room"` が終了コード 0。出力行は次のとおり。
  `{"plugin":"Valhalla Room","runner":"worker","instantiated":true,"blockFrames":4096,"processed":true,"error":null,"engineStop":null,...}`
- 実測（Worker の標準エラー）: `GetPluginFactory` の後、クラスは 2 件（Audio Module Class・Component Controller Class）。IAudioProcessor まで設定して 1 ブロック（4,096 フレーム）処理。`RESULT ... nonzero=8192 maxabs=0.549433 rms=0.321708 nonfinite=0`。
- `lift/out-app/plugins/valhalla-room` を消した状態から `run.mjs` を実行すると、`measureWorker` が `build.sh` を呼んで作り直し、約 1 分 12 秒で同じ結果になる（現行 `8a61e72b`）。
- `bash guard/scan.sh`: 0 指摘。`spec/plugin-run.test.mjs`: 126 件すべて ok。

## 2. 未達（Issue の作業 2 と、作業 1 のゲスト配置）

- Plugin database: Valhalla Room の項目は無い。`lift/crates/ss-build/src/plugins.rs` の `plugin_db_rows` は内蔵の行だけを作り、外部 VST3 の行を作る経路が無い。
- Mixer FX への挿入と再生: 未実装。Valhalla は `lift/plugins/` の行にならず、ゲストの場面（`scene (c)` / `scene (d)`）から要求されない。
- 既存の OTT・Serum 2・Vital も同じ状態: `tools/e2e/scenarios/plugins/external-ott.mjs` は `expectFail: '#1324'` のまま。`pm-work/plan.md` C-5 の完了条件 1（Plugin database）と 2（Channel Rack から出すウィンドウ）が未達。
- 別 Worker の実行は、ゲストの COM 呼び出しを経由しない。単独ブロックの検証にとどまる。

## 3. 判定ツールの変更（この HEAD で行ったこと）

- `tools/plugin-run/run.mjs`: 場面の判定 `passes(r)` は、`sceneKind` が `c` または `d` の行だけを通す（緩めていない）。Worker の行は別の `passesWorker(r)` で判定する（`runner === 'worker'`、`instantiated`、`processed`、`error === null`、`engineStop === null`）。
- `measureWorker` は、出力（`vst-ext.wasm`）が無ければ `build.sh` で作る（`build.key` が現行なら即完了）。`WORKER_PLUGINS` に `installDir`（OTT は `external`、Valhalla Room は `external-extra/small`）を持たせた。
- `spec/plugin-run.test.mjs`: `passes` が Worker の行を通さないこと、`passesWorker` の各条件を確かめる。

## 4. 切り出すべき前提（PM 向け）

1. 外部 VST3 をゲストの Plugin database と Mixer FX へ載せる経路（`#1324` の残り。OTT・Serum 2・Vital・Valhalla Room に共通）。
2. `ss-build` の bundle 手順に `valhalla-room` を入れる。現状は `plugin_steps()` が `ott`・`serum2`・`vital` だけを作る。ただし受け入れは `run.mjs` が必要時に作るので、単独の受け入れは成立する。
3. `app/src/plugins/ott-host.ts` の環境フック（`ss_js_http_start` が -1 を返す、`ss_js_wv2_op`・`ss_js_asio_wait`・`ss_js_publish_planar` が no-op）は、外部プラグインの全てに効く。範囲の確認が要る（レビュー指摘。未確認）。
4. `lift/harness/vst3a/vst3a_imp.c` の `ss_imp_GetThreadTimes` を `lift/harness/vst/imports-vst.txt` に登録する（レビュー指摘。動作には影響しない。弱いスタブで結合される）。
5. 既存の Tier-1 E2E（`welcome-ui-crash-crawl`・DPR 1 と 2）の失敗は、この HEAD では再現確認していない。
