# 上段の Frame Rate・CPU Load の値経路（#3402、#3343 の前提）

判定語: **確認**（計測ログの行、またはリポジトリのコードを直接読んで確かめた）、**推定**（確認済みの値からの推論。実験で確かめていない）、**未確認**（根拠が無い、または観測していない）。コードのコメントの記述は「コメントの記述」と書き、その内容が正しいかは **未確認** とする。

## 判定

| 項目 | 判定 | 内容 |
|---|---|---|
| 作業 1-a 呼出し回数（FpsMeasurePaintBoxPaint） | **未達** | 計測していない。後続 Issue へ分割する（下の「未達」） |
| 作業 1-b 表示の値の経路 | **確認** | 表示（caption）はページが送った計測値に従う（送信 72 → 72、送信 38 → 38） |
| 作業 1-c 計数（番地 `0x16ba6ec`）の変化 | **確認** | 送信前に 0 → 61 → 60 と変わった。送信後も単発の 60・59 の読みが出た |
| 作業 1-d 計数の書き手 | **未確認** | 送信前の変化は、ページ以外の書込みで起きた（確認）。書き手の関数は未確認 |
| 作業 1-e 計数と実描画頻度の対応 | **未確認** | 送信前の実測値を同時刻に記録していない |
| 作業 2-a caption の式（最新サンプルの整数百分率） | **確認** | 715 報告の全部で `round(sample × 100 / H)` と整合（H の範囲は下の確認事項） |
| 作業 2-b caption の書き手（タップか本体か） | **未確認** | `ss_hle_cpu_load_caption` の呼出しは確認。本体 `f_6a2180` の寄与は未確認 |

## 訂正（前回の文書からの撤回）

1. **計測時の HEAD `a8aa69b0` は本リポジトリに存在しない**（`git cat-file` で不在）。計測時の HEAD は **未確認**。推定: 計測ツール 3 点を追加した commit `849f63cb` の親 `658a1291`（`git log -- tools/plugin-run/topbar-values.mjs` が `849f63cb` だけを示す。計測時の記録は無い）。
2. **fps シナリオの `shown` は popup の行から読んだ値ではない**。`tools/e2e/scenarios/topbar/frame-rate-shows-value.mjs:73-88` の `tick` が、`window.__app.guestFrameRate`（`app/src/main.ts:1356` でラベルの caption を受けて設定）を 3 秒間の時間加重平均にした値。popup からは「View FPS」の行の座標だけを読む（`miscRows`、11〜24 行）。
3. **関数名表 `lift/out-app/hyb/wasm-func-names.tsv`（116121 行）は本チェックアウトに無い**（`lift/out-app/hyb/` は `cache/` だけ）。前回の「`dcee30`・`FpsMeasurePaintBoxPaint` は 0 件」は再現できないので撤回する。代わりに `lift/out-app/hyb/cache/fle-*.n.tsv`（62302 行。`cache/` は git 管理外のビルド生成物）を読んだ。この表は名前の列を持たず、アドレスと命令数だけを載せる。`0xdcee30`（21 命令、status「nofit: special wrapper (SEH/hook/HLE/setjmp)」）、`0x6a2180`、`0x7f31e0`、`0x11fb5c0` の行がある。`FpsMeasurePaintBoxPaint` という名前はどの表にも無いので、名前と関数の対応は **未確認**（`guest-frame-rate.ts:1` のコメントの記述のみ）。
4. 前回の「ゲストの計数は仮想時計の 60 Hz に対応する」は **未確認**。仮想時計の周波数を計測していない（`lift/runtime/ss_sys.h:12-17` は時計の定義を書くが、周波数の値は本作業で確かめていない）。

## 実行条件と来歴

- **run URL と run ID は未確認**。本作業の worker ジョブは `RUNNER_ENVIRONMENT=github-hosted` だが、`GITHUB_RUN_ID` などの `GITHUB_*` 変数はこのジョブの環境に無い（`printenv` で確認）。保存ログを作ったジョブも同じ環境と推定するが、確認はしていない。
- 第三者による検証: 保存ログを含む commit `849f63cb` を、head_sha がその commit の Actions 実行と照合する（例: `gh run list --branch agent/issue-3402 --json databaseId,headSha,createdAt`）。PM が Actions の実行履歴から run ID を補うこと。
- **本ジョブでは再計測していない**。`lift/out-app/bundle` が無く、準備（`ss-build engine`、`bundle`、`place-plugin-dlls`）が要るため。保存ログは前の実行の出力を改変せずに保存したもの。
- 計測ツールは製品を変えない。`tools/plugin-run/topbar-values.mjs` は `addInitScript` で Worker の `postMessage` と `message` を読むだけで、環境変数・URL パラメータ・ビルド変数は足していない（L-002）。
- 集計: `node tools/plugin-run/topbar-tabulate.mjs < evidence/topbar-3402/reports.log` は終了コード 0 で 111 行を出す（本文の表と同じ行数）。

## 標本化の規則（idle 報告は間引かれる）

- idle 報告は `ReportThrottle`（`app/src/engine/report-throttle.ts`）で間引かれる。idle 番号 n=1 と、前回の**報告**から 40 ms 以上経った idle だけを報告する（`app/src/engine/worker.ts:791-792`）。よって n の欠番は「報告されなかった idle」で、その間の計数と caption は分からない。
- 表の「報告数」は、同じ（count, mode, label, caption）が連続した報告の数。「n（から）〜 n（まで）」はその範囲の最初と最後の報告番号。
- ラベル行（`frame-rate-label`）は caption か有効状態が変わったときだけ送られ、間引かれない（`worker.ts:825-836`、`pollFrameRateLabel`）。ラベルの読取りは idle ごとに行われ（`worker.ts:866`、報告より前）、報告の caption はその時点の値。
- 送信行（send）は `frame-rate` の postMessage で、観測器が記録する（page 側）。

## 作業 1: Frame Rate

### 確認事項（行番号は `evidence/topbar-3402/reports.log` の行）

1. **確認（表示は送信値に従う）**: 送信 72（44938.0 ms）の後、ラベル行の caption は 72（1265 行、44969.3 ms）。送信 38（64865.2 ms）の後、caption は 38（1712 行、64899.7 ms）。fps シナリオの `shown` は 72 と 38（`raf` は 72.02 と 38.34、10% 以内。`fps-scenario` 行）。
2. **確認（送信前にページは書かない）**: ページは `measuredFps` が `null` の間は計数を書かない（`worker.ts:486` の条件 `fpsLabel && measuredFps !== null`。初期値は 816 行）。最初の送信は 44938.0 ms。
3. **確認（送信前に計数が変わる）**: 有効化直後（報告 n=2613〜2760）の計数は 0。n=2766 で 61、n=2922 で 60 に変わった（1192・1215・1240 行）。ページは書いていないので、この変化はページ以外の書込みによる。
4. **推定（書き手はゲストの実行）**: 3 の書き手は、ゲストの実行。`app/src` と `lift/runtime`、`lift/crates` を `16ba6ec` で検索すると、この番地を書くコードは `putGuestFrameRate`（`guest-frame-rate.ts:28`）だけだった。ただし、計算した番地への書込みは検索では見えないので、書き手の関数は **未確認**。
5. **確認（送信後の単発の読み）**: 送信値 72 の区間で、計数は 72 のまま、単発で 60（n=3226、3375）、59（n=3836）、60（n=4146）が出た。この 4 報告の caption は 72。送信値 38 の区間では単発の 60 が 3 回（n=6348、6651、6804）出て、caption は 38。
6. **推定（単発の読みの機構）**: ワーカーのコメント（`worker.ts:485`「the guest's paint callback can replace the counter during its turn」）は、ゲストの描画コールバックが計数を書き換えると述べる。単発の読みは、ページの書込み（ターンの前）の後にゲストが書き換えた値、と整合する。ただし書換えの回数は計測していない（作業 1-a が未達）。
7. **確認（計数と caption の読取り時刻のずれ）**: n=2766 では計数が 61 だが caption は `"0"`。caption 61 のラベル行は 42937.5 ms で、その後の報告は n=2774 から。2767〜2773 は報告されていない。計数は 2760 と 2766 の間に変わり、caption は 2766 と 2774 の間に変わった（この 2 つの区間は両方とも報告の間引きの中）。矛盾は無い。
8. **確認（単発の読みで caption は変わらない）**: 確認事項 5 の単発の 60 や 59 の前後で、ラベル行は出ていない（caption は 72 のまま）。caption はラベル行の時点でしか変わらない。計数は報告ごとに読まれるが、caption はゲストのツールバー更新でだけ変わる、と読める（推定。ツールバー更新の周期は未計測）。
9. **確認（有効化直後は 0 から）**: 有効化（41918.2 ms）の直後の計数は 0。再有効化（61840.8 ms）でも 0 から始まった。
10. **未確認**: 計数の値が描画頻度を表すこと。`0x16ba6ec` が `FpsMeasurePaintBoxPaint` の計数であること（`guest-frame-rate.ts:1-3` のコメントの記述）。仮想時計の周波数。59 の読みの原因（単発）。

### 未達: 呼出し回数（作業 1-a）

- FpsMeasurePaintBoxPaint の呼出し回数は計測していない。既存の idle 報告は計数の値を読むだけで、呼出し回数を数える項目が無い。呼出し回数を得るには、製品コードを変えるか、wasm を計測用に変形する必要がある。
- 本 Issue は「製品コードを変えない・既存の報告を読むだけ」と定めている。そのため、この項目は後続 Issue へ分割する（PM 判断）。

## 作業 2: CPU Load

### 確認事項

1. **確認（式）**: caption は `round(sample × 100 / H)` の整数百分率で、715 報告の全部で整合する（集計 2）。H の範囲は 15.82〜19.25（集計 2 の `feasible=true`）。H の実値（`0x193fbb8`）は読んでいない（**未確認**）。
2. **確認（caption の出現）**: 0%: 314、1%: 340、2%: 47、5%: 14 報告（集計 2）。最初の報告（14829.8 ms）で caption は既に 0%。sample が 0 の区間（n=1281〜1691）でも 0%。
3. **確認（更新は履歴の書込み時）**: caption が変わった 5 件は、すべて next（履歴の書込み位置）が変わった報告。next が変わって caption が変わらなかった報告は 28 件。caption だけが変わった報告は 0 件（集計 2）。
4. **確認（経路のコード）**: `lift/runtime/ss_hle.c:411` の `ss_hle_cpu_load_caption` は、履歴の最新サンプルから百分率を求め（434 行）、ゲージの ValueText 設定関数 `0x7f31e0` を呼ぶ（456 行）。コメント（404〜410 行）は、タップが `f_11fb5c0` の直後に走ると書く（**未確認**）。
5. **未確認（書き手）**: caption を書くのは、タップ（`ss_hle_cpu_load_caption`）か、本体 `f_6a2180` の native 更新か。両方とも next の変化と同時に走るため、この観測では区別できない。コメントの「native 更新は Position が変わったときだけ」は **未確認**。Position の値も未読。

## 集計 1（fps の表）

`node tools/plugin-run/topbar-tabulate.mjs < evidence/topbar-3402/reports.log` の出力のうち、fps の表の全行を貼ったもの（改変なし）。cpu の表（集計 2、34 区間）はこの文書に貼らず、同じコマンドで再現する。

```text
## fps run: frame rate (idle reports: 1079)

count が直前の送信値と一致した報告: 476、一致しない報告: 76、送信前: 527
mode 0 の報告: 622、その中で直前の報告から count が変わった数: 0
mode 1 で直前の報告から count が変わった数: 21

| 種別 | n（から） | n（まで） | at (ms) | 直前の送信値 | count | mode | label | caption | 報告数 |
|---|---|---|---|---|---|---|---|---|---|
| idle | 1 | 2606 | 13553.5 | null | 0 | 0 | null | null | 457 |
| label | | | 41918.2 | null | | | enabled=true | 0 | |
| idle | 2613 | 2760 | 41918.4 | null | 0 | 1 | 0x4bfcf260 | 0 | 23 |
| idle | 2766 | 2766 | 42894.2 | null | 61 | 1 | 0x4bfcf260 | 0 | 1 |
| label | | | 42937.5 | null | | | enabled=true | 61 | |
| idle | 2774 | 2915 | 42938.0 | null | 61 | 1 | 0x4bfcf260 | 61 | 22 |
| label | | | 43913.0 | null | | | enabled=true | 60 | |
| idle | 2922 | 3076 | 43920.7 | null | 60 | 1 | 0x4bfcf260 | 60 | 24 |
| send | | | 44938.0 | 72 | | | | | |
| label | | | 44969.3 | 72 | | | enabled=true | 72 | |
| idle | 3082 | 3220 | 44980.3 | 72 | 72 | 1 | 0x4bfcf260 | 72 | 21 |
| idle | 3226 | 3226 | 45915.6 | 72 | 60 | 1 | 0x4bfcf260 | 72 | 1 |
| idle | 3231 | 3369 | 45957.7 | 72 | 72 | 1 | 0x4bfcf260 | 72 | 22 |
| idle | 3375 | 3375 | 46930.0 | 72 | 60 | 1 | 0x4bfcf260 | 72 | 1 |
| idle | 3383 | 3829 | 46969.6 | 72 | 72 | 1 | 0x4bfcf260 | 72 | 66 |
| idle | 3836 | 3836 | 51215.1 | 72 | 59 | 1 | 0x4bfcf260 | 72 | 1 |
| idle | 3843 | 4138 | 51215.7 | 72 | 72 | 1 | 0x4bfcf260 | 72 | 44 |
| idle | 4146 | 4146 | 52027.4 | 72 | 60 | 1 | 0x4bfcf260 | 72 | 1 |
| idle | 4150 | 4474 | 52093.7 | 72 | 72 | 1 | 0x4bfcf260 | 72 | 49 |
| label | | | 54351.0 | 72 | | | enabled=false | null | |
| idle | 4479 | 5582 | 54351.1 | 72 | 72 | 0 | null | null | 165 |
| label | | | 61840.8 | 72 | | | enabled=true | 0 | |
| label | | | 61840.8 | 72 | | | enabled=true | 2 | |
| idle | 5589 | 5730 | 61840.9 | 72 | 2 | 1 | 0x4bfcf260 | 2 | 22 |
| label | | | 62808.5 | 72 | | | enabled=true | 61 | |
| idle | 5737 | 5884 | 62808.5 | 72 | 61 | 1 | 0x4bfcf260 | 61 | 23 |
| label | | | 63809.3 | 72 | | | enabled=true | 60 | |
| idle | 5890 | 6050 | 63847.6 | 72 | 60 | 1 | 0x4bfcf260 | 60 | 24 |
| send | | | 64865.2 | 38 | | | | | |
| label | | | 64899.7 | 38 | | | enabled=true | 38 | |
| idle | 6056 | 6341 | 64917.1 | 38 | 38 | 1 | 0x4bfcf260 | 38 | 43 |
| idle | 6348 | 6348 | 66847.7 | 38 | 60 | 1 | 0x4bfcf260 | 38 | 1 |
| idle | 6355 | 6646 | 66896.3 | 38 | 38 | 1 | 0x4bfcf260 | 38 | 43 |
| idle | 6651 | 6651 | 68873.6 | 38 | 60 | 1 | 0x4bfcf260 | 38 | 1 |
| idle | 6658 | 6798 | 68908.4 | 38 | 38 | 1 | 0x4bfcf260 | 38 | 21 |
| idle | 6804 | 6804 | 69892.2 | 38 | 60 | 1 | 0x4bfcf260 | 38 | 1 |
| idle | 6811 | 6817 | 69939.4 | 38 | 38 | 1 | 0x4bfcf260 | 38 | 2 |
```

（`cpu run` の表と「next が変わったのに caption が変わらなかった報告」の一覧は、`topbar-tabulate.mjs` の出力そのものを `evidence/topbar-3402/reports.log` の集計で再現できる。ここには貼らない。）

## 後続案（1 案）

- **Frame Rate（表示の値の経路）**: ページの計測（`app/src/main.ts:1317` の `client.setFrameRate(fps)`） → worker の `measuredFps`（`worker.ts:164-165`） → 再開前の `putGuestFrameRate`（`worker.ts:486-488`、`guest-frame-rate.ts:27-29`） → 番地 `0x16ba6ec` → ゲストのツールバーのラベル → caption（`main.ts:1356`）。
  - 値: ページが計測した fps（整数）。関数: 既存の `putGuestFrameRate` をそのまま使う。
  - 確認: この経路で表示の値が決まる（確認事項 1）。
  - 推定（#3343 第 1 項への含意）: この書込みを削除すると、表示はゲストの計数（送信前は 60〜61、送信後も単発の 60 を含む）になると見込まれる。L-060（実際の数値を反映する）に反する。削除の実験は行っていないので、これは推定。
- **CPU Load**: 値の経路は、CPU Load History（配列 `0x193fbb0`、書込み位置 `0x193fb78`）→ 最新サンプル → 整数百分率 → ゲージの ValueText（`0x7f31e0`、`ss_hle.c:456`）。確認: 表示は履歴の値と整合する（作業 2-1）。既存のタップ `ss_hle_cpu_load_caption` は特定の関数（`f_11fb5c0`）に対する個別のパッチで、L-141 の対象になりうる。ただし削除は本作業の範囲外（PM 判断）。書き手（タップか本体か）を区別するには、タップを外した一時比較が要る。これは別 Issue とする。

## #3402 の残り・PM への依頼（作業者では直せない）

1. **Closes の付与**: コミット題の `(Closes #3402)` は `tools/harness/worker/open-pr.sh:80` が、PR 本文の先頭の `Closes #3402` は `tools/harness/format-pr-body.sh:10` が付与する。どちらも保護パスで、作業者は変えられない。作業 1-a が未達なので、このまま merge すると #3402 が未完了のまま閉じる。`Refs #3402` に直すか、#3402 を分割・再定義してから merge すること。
2. **来歴**: run URL と run ID を、上の方法で補うこと（作業者は取得できない）。
3. **作業 1-a（呼出し回数）**: 後続 Issue へ分割すること。
4. **Problems ダイアログ**: 両 run とも、閉じる前に `TMissingPluginsForm`（Problems loading the project）が見えた（`project` 行の `clean:false`）。どのプラグインが欠けたかは **未確認**。通常起動の値の評価には、この原因の切り分けが要る。

## 再現手順

1. `node tools/place-plugin-dlls.mjs`
2. `PATH=/home/runner/work/_temp/wasm-tc/bin:$PATH lift/target/release/ss-build engine`
3. `PATH=/home/runner/work/_temp/wasm-tc/bin:$PATH lift/target/release/ss-build bundle`
4. `npm --prefix app run build`
5. `node tools/plugin-run/topbar-values.mjs > .tmp-3402/values.log`（終了コード 1 になりうる。理由は「実行条件」を参照）
6. `node tools/plugin-run/topbar-tabulate.mjs < .tmp-3402/values.log`（集計表を出す。`.tmp-3402/` は作業後に消す）

既存の保存ログからの集計（手順 1〜5 を省ける）: `node tools/plugin-run/topbar-tabulate.mjs < evidence/topbar-3402/reports.log`

## 行参照（この文書を書いた時点の作業ツリー）

- `app/src/main.ts`: 1317（`client.setFrameRate(fps)`）、1356（`app.guestFrameRate = caption`）。`app/src/engine/client.ts`: `setFrameRate`。
- `app/src/engine/worker.ts`: 164–165（`frame-rate` の受信で `measuredFps`）、485–488（再開前の書込み。書込みはこの 1 箇所だけ）、791–792（`reportIdle` と ReportThrottle）、816（`measuredFps` の初期値 `null`）、825–836（`pollFrameRateLabel`）、840（`pollCpuLoadLabel`）、866–867（両方の呼出し）。
- `app/src/engine/report-throttle.ts`: `idle(n, at)`（40 ms 間引き）。
- `app/src/engine/guest-frame-rate.ts`: 1–3（コメントの記述）、5（番地）、18–26（`frameRateLabel`）、27–29（`putGuestFrameRate`）。`app/test/unit/guest-frame-rate.test.ts`: 番地の単体テスト。
- `app/src/engine/guest-cpu-load.ts`: 履歴の番地と `readCpuLoadHistory`（観測の読取り元）。`app/test/unit/guest-cpu-load.test.ts`。
- `lift/runtime/ss_hle.c`: 393–402（caption の型）、404–410（コメントの記述）、411（`ss_hle_cpu_load_caption`）、434（百分率の式）、456（`0x7f31e0` の呼出し）。`lift/runtime/ss_hle.h`: 48（宣言）。`lift/runtime/ss_sys.h`: 12–17（仮想時計の定義）。
- `tools/e2e/scenarios/topbar/frame-rate-shows-value.mjs`: 11–24（`miscRows`）、73–88（`tick` と `shown`）、100（`measure`）。
- `lift/out-app/hyb/cache/fle-*.n.tsv`（ビルド生成物。アドレスと命令数の表）。
- `tools/plugin-run/topbar-values.mjs`（計測）、`tools/plugin-run/topbar-tabulate.mjs`（集計）、`evidence/topbar-3402/reports.log`（保存ログ）。
