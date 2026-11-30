# PR #1555 の app 側の分割: P2 の最低 fps を下げる変更の特定

Issue #1560 の所見。測定のみ。main には、この所見だけを commit した。PR #1555 は閉じない・触らない・マージしない。原因の直しは、別の Issue で行う。

## 1. 対象

- PRHEAD: dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc（PR #1555 の head。作業の最初に `git fetch` し、この SHA と一致することを確かめた）
- MAINSHA: b0b5c90907d003a11b4170ba02fdc44e1d4673d4（作業開始時の main の HEAD）
- MERGEBASE: 332cbd66ab0639a1157489b5e003896adc62d320（`git merge-base` の結果と一致）
- 測った時刻（UTC、`date -u`）: 開始 2026-11-28 22:42。build は 22:43〜00:32、起動の確認（PR）は 00:32、P2 の A/B は変種ごとに 00:35〜01:59、V4 の起動は 01:32〜01:33、V4 の P3 の A/B は 01:33〜01:49。
- 作業ツリー: `git merge --no-commit --no-ff PRHEAD`。`git diff --cached --name-only` は PR の差分の 61 件と一致した。
- 注意: main は MERGEBASE から 42 commit 先にある。作業ツリーの `app/src` は PR の版と一致し、違うのは `app/src/engine/regstore.ts` だけ（main 側の変更。PR の差分に無い）。A（PR の版）と全変種が、同じ main の部分を持つ。engine と bundle は、この取り込みの木から build した。基点版 332cbd66 の build はしていない。

## 2. 結論

- 最低 fps（`minWindowFps`）の悪化の原因は、**`app/src/engine/desk-gl.ts`（WebGL2 の提示）の描画の経路**。更新のたびに全ウィンドウを描き直す変更（部分描画の廃止）。
  - この 1 ファイルだけを基点版に戻すと、`minWindowFps` の B の中央値は 20.00（A は 6.91）。戻った（V3gl）。
  - 基点版に近い版（V4。app の変更を全部戻した版）に、この変更の 1 行（更新のたびに全ウィンドウを描く）だけを入れると、6.93 に悪化が再現した（G3）。他の群が無くても、この変更だけで悪化する。
- 戻った中で最小の変種は V3gl（`desk-gl.ts` 1 ファイル）。
- 描画の要求の群（`render-worker.ts`・`desk-link.ts`・`desk.ts`・`fruity.ts`）、入力の群、`hz.ts`、カーソル群は、最低 fps の悪化の原因ではない（6 節）。
- タイマーフレーム（worker.ts の `DEADLINE_SLOTS` の変更）は、この Issue では戻さない指示なので、全ての変種で PR のまま。この測定では、その影響は確認できない。

## 3. 方法

### 3.1 build（PR の版。1 回）

- `npm ci --prefix app`・`npm run build --prefix app`・`cargo build --release --locked`・`fe-build endpoint` は、`e2e.yml` の順のとおり。
- `fe-build extract` は省いた。作業ジョブが、抽出物（`lift/out-app/host` と `host-extra`）を既に置いていた（キャッシュステップと同じ内容）。
- `fe-build external` は実行できなかった（作業ジョブには、外部のインストーラを取る資格が無い。`aws` が認証情報を求めた）。`fe-build bundle` は、外部のインストーラが無いときは外部プラグイン（ott・serum2・vital）を外す。全ての版（PR と変種）で同じ bundle を使うので、比較には影響しない。
- `fe-build engine` の 1 回目は、`link` 段で emcc の JS 最適化（emsdk の node）が SIGABRT で止まった。原因は heap の上限（既定の約 4496 MB）。2 回目は、build の子プロセスにだけ `NODE_OPTIONS=--max-old-space-size=12288` を付けた（製品の環境変数ではなく、build のツールの上限。生成物は変わらないはず）。1 回目の途中の生成物が残っていて、2 回目の `gen` 段が止まったので、生成物（`gen`・`dll`・`hyb`・`obj`・`plugins`・`seed`・`web`・`bundle`・`b2d`・`b2d-src`・`exports.rsp`）を消してから、3 回目を通した。`host`・`host-extra`・`external`・blend2d の tarball は残した。
- `fe-build engine` は 48 分（3 回目）、`fe-build bundle` は 27 分。
- PR の dist は `.tmp-pr-dist` に取っておいた。

### 3.2 変種（app だけを変える）

- 作業ツリーの `app/src` は一度も変えず、`app/` の複写 `.tmp-app-<変種>/`（`node_modules` は共有の symlink）を作り、その `src` を変えた。戻すファイルは `git show MERGEBASE:<path>` で置き、`worker.ts` の戻すハンクは、`git diff -U0` の出力から選んだ patch を `patch -R -p2` で複写に逆向きに当てた。
- 複写の dist は `npx vite build`（typecheck は省いた）。全ての変種で、`diff -rq app/dist` が差を出した。
- V2・V3 の複写では、`tsc --noEmit -p tsconfig.webworker.json` で、未定義の名前が無いことを確かめた（出たのは未使用の宣言の警告と、基点版に無い描画のフレームの参照だけ。3.4 節）。
- V4 の複写は、戻すハンクの patch を手で作って当てた（worker.ts はタイマーフレームの 6 ハンクだけを残した）。複写の `worker.ts` と基点版の差は、タイマーフレームの行だけだった（確認済み）。

### 3.3 測り方

- P2: `node tools/ab/run.mjs p2 <PR の bundle> <A の app> <PR の bundle> <変種の app> 3`。**run.mjs の出力では、`base` が A（PR の版）、`changed` が B（変種）**。以下の表は A と B で書く。
- 「戻った」の判定は、B の `minWindowFps` の中央値が 10 以上（指示どおり）。run.mjs の関門（`pass`）は、この判定には使っていない。
- P3: `node tools/ab/run.mjs p3 ...`（V4 で 1 回。n=3）。
- 起動: V4 の dist を `app/dist` に入れて `boot-bundle.mjs` を回し、その後 PR の dist に戻した（`diff -rq` で戻したことを確認）。

### 3.4 変種の定義と worker.ts のハンク

`worker.ts` の PR のハンクは 38 あり、`git diff -U0` の出現順に番号を付けた。

| 群 | 変種で戻したハンク | 備考 |
| --- | --- | --- |
| タイマーフレーム（`DEADLINE_SLOTS`・`deadlineWords`・`nextDeadlineSlot`・`deadlineWait`・`cancelDeadlineWait`） | 3〜8 は**全ての変種で戻さない**（PR のまま） | この Issue では戻さない（指示） |
| V2（入力） | 9・10・11・12・13・15・16・17・18・19・20・21・22・23・24・25・26・27・28・29・31・33 | 16 は、`readSettled`（入力）と `serviceRenderWant`（描画）と `clearMoveTimer`（入力）が同じハンク。15 と一緒に戻した。26（`onEngineIdle` の `serviceRenderWant` の呼び出し）は、16 の定義を戻すので一緒に戻した |
| V3（描画の要求） | 2・26・30・34、と 32 の `gate.clearWant();` の 1 行 | 32 の残り（`const now`・`lastWantAt = now`）は残した。31・33 の入力側の `now` と `lastWantAt` を参照するため。`clearWant` は基点版の `DeskGate` に無い（PR で足されたフレーム）ので、この 1 行だけは呼ぶと落ちる |
| V5（カーソル・フレーム） | 1・35・36・37・38（V4 と G3 でだけ戻した） | 単独の測定はしていない（6 節） |
| 残し（どの変種でも戻さない） | 14（`lastWantAt`・`deferredAnswerSeqs` の宣言）・16 のうち `serviceRenderWant` の定義（V3 の変種では残す） | 残す行が参照しているため |

- V4 = 1・2・9〜38 を戻す（3〜8 は残す）。32 ハンクを戻した。
- V2 と V3 は完全には分けられなかった。両方が `inlineSettledCount`・`lastWantAt`・`gate.want`・`now` を共有する（上の表の注記）。V2 は共有の宣言を残し、V3 は `clearWant` の 1 行だけを外した。残りの PR の行はそのまま。
- `desk-gl.ts` の細分（G1・G2・G3）と、G3 の「V4 ＋ 1 行」は、spec の外の追加の測定（原因の絞り込みと、他の群が必要かの確認）。

## 4. 変種の表（A は PR、B は変種。中央値）

| 変種 | 戻した範囲 | A の minWindowFps | B の minWindowFps | 戻ったか（B ≥ 10） | B の presentedPerSec | B の inputToPresentMsP50 | B の inputToPresentMsP95（A の中央値） | bootMs | underrunDelta |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| V4 | app/src の全部（タイマーフレームは残す） | 6.72 | **20.99** | はい | 24.15 | 37.6 ms | 73.0 ms（252.8） | PR 11294 ms・V4 11244 ms | A 0・B 0（P3） |
| V1 | `hz.ts` | 6.97 | 6.84 | いいえ | 7.70 | 185.1 ms | 254.3 ms（254.5） | 未測定 | 未測定 |
| V2 | `client.ts`・`idle-driver.ts`・worker.ts の入力のハンク | 6.99 | 7.07 | いいえ | 8.15 | 120.8 ms | 133.7 ms（248.1） | 未測定 | 未測定 |
| V3 | 描画の要求の群 ＋ `desk-gl.ts`（V3rw ＋ V3gl に同じ） | 6.94 | 18.01 | はい | 22.92 | 39.0 ms | 109.3 ms（251.5） | 未測定 | 未測定 |
| **V3gl** | `desk-gl.ts` だけ | 6.91 | **20.00** | はい（**戻った中で最小**） | 24.98 | 36.2 ms | 107.0 ms（254.3） | 未測定 | 未測定 |
| V3rw | 描画の要求の群だけ（`render-worker.ts`・`desk-link.ts`・`desk.ts`・`fruity.ts` と worker.ts の描画のハンク） | 6.04 | 6.99 | いいえ | 7.84 | 182.7 ms | 250.0 ms（250.6） | 未測定 | 未測定 |
| V5 | `main.ts`・`ui/desktop.ts`・`protocol.ts`・カーソルのハンク | 未測定（理由: V3 と V3gl が単独で戻ったため、規則により V5 は測らない） | | | | | | | |
| G1（追加） | PR の版のまま、`desk-gl.ts` の `preserveDrawingBuffer` の 1 行だけを `true` に戻す | 6.93 | 6.97 | いいえ | 7.93 | 180.2 ms | 246.4 ms（253.9） | 未測定 | 未測定 |
| G2（追加） | PR の版のまま、`desk-gl.ts` を基点版にし、その更新の描画を全ウィンドウにする（`whole = true` の 1 行） | 6.81 | 6.82 | いいえ（悪化が再現） | 7.48 | 189.0 ms | 259.1 ms（250.7） | 未測定 | 未測定 |
| G3（追加） | V4（app の変更を全部戻した版）に、`desk-gl.ts` の更新の描画を全ウィンドウにする 1 行を入れる | 7.00 | 6.93 | いいえ（悪化が再現） | 7.61 | 130.1 ms | 143.6 ms（248.3） | 未測定 | 未測定 |

A の中央値は、変種ごとに別の run の組で出ている（交互に測った。6.0〜7.0 の範囲）。PR の値は、#1557 の所見の PR の値（minWindowFps 中央値 6.62、presentedPerSec 約 7.2）と同じ水準。

## 5. 数値

### 5.1 P2 の各 run（A = PR、B = 変種。`minWindowFps` / `presentedPerSec` / `inputToPresentMsP50` / `inputToPresentMsP95` / `inputDropped`）

- **V4**（n=3）
  - A: 6.72 / 7.51 / 186.7 / 257.1 / 0、6.04 / 7.76 / 184.3 / 251.5 / 0、6.86 / 7.74 / 184.3 / 252.8 / 0。中央値 minWindowFps 6.72、presentedPerSec 7.74、P50 184.3、P95 252.8、inputDropped 0。
  - B: 17.80 / 23.05 / 38.9 / 73.7 / 175、20.99 / 25.09 / 36.1 / 73.0 / 3864、21.01 / 24.15 / 37.6 / 71.0 / 95。中央値 minWindowFps 20.99、presentedPerSec 24.15、P50 37.6、P95 73.0、inputDropped 175。
- **V1**: A 6.97・6.99・6.97（中央値 6.97）、B 6.84・6.99・6.05（中央値 6.84）。B の presentedPerSec 中央値 7.70、P95 254.3。
- **V2**: A 6.99・6.99・7.71（中央値 6.99）、B 7.07・6.99・7.88（中央値 7.07）。B の presentedPerSec 中央値 8.15、P50 120.8、P95 133.7、inputDropped 5908（294・5908・6936 の中央値）。
- **V3**: A 6.94・6.98・6.73（中央値 6.94）、B 20.98・16.99・18.01（中央値 18.01）。B の presentedPerSec 中央値 22.92、P50 39.0、P95 109.3。
- **V3gl**: A 6.93・6.91・6.19（中央値 6.91）、B 16.98・20.00・20.01（中央値 20.00）。B の presentedPerSec 中央値 24.98、P50 36.2、P95 107.0。
- **V3rw**: A 7.00・6.04・6.00（中央値 6.04）、B 7.05・6.99・6.83（中央値 6.99）。B の presentedPerSec 中央値 7.84、P95 250.0。
- **G1**: A 6.99・6.80・6.93（中央値 6.93）、B 7.71・6.97・6.97（中央値 6.97）。B の presentedPerSec 中央値 7.93、P95 246.4。
- **G2**: A 6.96・6.29・6.81（中央値 6.81）、B 6.84・6.82・6.34（中央値 6.82）。B の presentedPerSec 中央値 7.48、P95 259.1。
- **G3**: A 7.01・6.94・7.00（中央値 7.00）、B 6.00・6.93・6.99（中央値 6.93）。B の presentedPerSec 中央値 7.61、P50 130.1、P95 143.6、inputDropped 2763（2763・343・8184 の中央値）。

すべての run で `error` は null、`inputRateOk` は true。

### 5.2 P3（音声の途切れ。V4 で 1 回。n=3。`--hz 1000 --mouse 20 --sound`）

| | run 1 | run 2 | run 3 | 中央値 | A の最大 |
| --- | --- | --- | --- | --- | --- |
| A（PR）の underrunDelta | 0 | 0 | 0 | 0 | 0 |
| B（V4）の underrunDelta | 0 | 0 | 0 | 0 | — |
| A（PR）の last60sUnderruns | 0 | 0 | 0 | 0 | 0 |
| B（V4）の last60sUnderruns | 0 | 0 | 0 | 0 | — |

- nonSilentDelta は全 run で 1150（A と B）。pcmRepeat8192 は全 run で 0。全 run で `error` null、`playing` true、`inputRateOk` true。
- 関門: 全体の `pass` は true。

### 5.3 起動（`boot-bundle.mjs`。warm 3 回の中央値）

- PR（A）: `elapsedMs` 11294 ms（warm 12183・11242・11294、cold 11253）。`state` engine-idle、`error` null、`standIn` false。
- V4（B）: `elapsedMs` 11244 ms（warm 11244・11227・11246、cold 11217）。`state` engine-idle、`error` null、`standIn` false。
- P1（10 秒以内）には届いていない（どちらも約 11.2 秒）。

## 6. 各変更の判定

根拠の読み方。「戻すと直る」は、その変更を単独で戻した変種（V1・V2・V3rw・V3gl・G1）の結果。「悪化が再現する」は、その変更を戻した版（V4・G3）に、残りの変更だけを入れた版の結果。

- **`desk-gl.ts`（WebGL2 の提示）の全ウィンドウの再描画（部分描画の廃止）**: **この変更が原因**。
  - 戻すと直る: V3gl（この 1 ファイルだけを戻す）で 20.00。
  - この変更だけで悪化する: G3（app の変更を全部戻した V4 に、この 1 行だけを入れる）で 6.93。G2（PR の版のまま、`desk-gl.ts` を基点版にし、全ウィンドウの描画の 1 行を入れた版）でも 6.82。
  - 機構（推定。数値からの読み。プロファイルはしていない）: 提示のたびに全ウィンドウを描くので、1 回の提示の描画量が増え、提示の回数が約 24 から約 7.5 回/秒に落ちる（`presentedPerSec`）。
  - この変更の中の他の部分（ブレンドの切り替え・不透明なウィンドウの消去の省略・行の幅の記録・配置の変化の判定の削除）は、分けて測っていない。**確認できない**。
- **`preserveDrawingBuffer: false`（`desk-gl.ts`）**: **原因でない**。根拠: G1（PR の版のまま、この 1 行だけを戻す）で 6.97。
- **描画の要求の群（`render-worker.ts`・`desk-link.ts`・`desk.ts`・`fruity.ts`、worker.ts の描画のハンク）**: **原因でない**（最低 fps について）。根拠: V3rw（これだけ戻す）で 6.99 のまま。G3 はこの群を戻した版で、悪化が再現した。
  - P95 は、V3rw で 250.0（A の 250.6 と同じ）。この群は P95 に効いていない。
- **`hz.ts`（表示 Hz の上限 120 → 300）**: **原因でない**。根拠: V1（これだけ戻す）で 6.84 のまま。G3 は `hz.ts` を戻した版で、悪化が再現した。
- **入力の間引き・入力の答え（`client.ts`・`idle-driver.ts`・worker.ts の入力のハンク）**: **原因でない**（最低 fps について）。根拠: V2（これだけ戻す）で 7.07 のまま。G3 は入力の群を戻した版で、悪化が再現した。
  - ただし、入力から提示の P95 には効いている: V2 を戻すと P95 が 248.1 → 133.7 ms（B の中央値）。最低 fps には関係しない。
  - `inputDropped` は、V2 を戻すと 5908（中央値）に増える。理由は確かめていない。
- **カーソル・`main.ts`・`ui/desktop.ts`・`protocol.ts`（V5）**: **原因でない**（G3 で、これらを戻した版で悪化が再現した）。V5 単独の測定はしていない（規則）。
- **タイマーフレーム（worker.ts の 3〜8）**: **確認できない**。この Issue では戻さない指示で、全ての変種で PR のまま。タイマーの取り消しの不具合（#1557 の所見 4 節）は、この測定の対象外。
- **runtime（C）の変更**: 対象外（#1561 が扱う）。

## 7. 確認できなかった物（理由つき）

- **基点版（332cbd66）の build**: していない（指示）。A（PR の版）と B（変種）は、どちらも main の取り込みの木から作った。V4 と G3 は「PR の app 側の変更を基点版に戻した版」であり、基点版そのものではない（main の `regstore.ts` が残る）。#1557 の基点版の値（minWindowFps 中央値 11.26）とは、直接比べていない。
- **`desk-gl.ts` の残りの変更（ブレンド・消去の省略・行の幅の記録・配置の判定の削除）**: 個別には測っていない。
- **V5 の単独の測定**: 規則により測っていない（V3 と V3gl が単独で戻った）。原因でないことは、G3 からの判定（戻した版で悪化が再現）。
- **V2 と V3 の分離の完全さ**: 両方が `inlineSettledCount`・`lastWantAt`・`gate.want`・`now` を共有する。V3 の変種では `gate.clearWant()` の 1 行だけを外した。V2 の変種では、共有の宣言を残した。型の検査では、未定義の名前は出なかった（未使用の宣言の警告だけ）。
- **`inputDropped`**: V4 の B は 95〜3864（中央値 175）で、A（PR）は 0。V3・V3gl・V3rw・G1 は 0。V2 を戻すと 5908（中央値）、G3 では 2763（中央値）。理由は確かめていない。
- **P3 は V4 でだけ測った**: desk-gl を戻した変種（V3gl）や、直した版の P3 は測っていない。音の耳での確認もしていない。
- **`fe-build engine` の `link` 段の heap 不足**: 既定の heap（約 4496 MB）では、PR の版の `link` 段（emcc の JS 最適化）が落ちた。PR の変更による生成物の増加か、この runner の差かは確かめていない。e2e の build が PR で通るかは、この測定では確かめていない。
- **外部プラグイン（ott・serum2・vital）の無い bundle**: 作業ジョブの資格の制約で、外部のインストーラを取れなかった。A と全ての変種で同じ bundle を使ったので、比較には影響しない。起動の値も、この bundle の値。
- **smoke・e2e・welcome-flow の確認**: この Issue の範囲外。行っていない。
- **`desk-gl.test.ts` の期待の書き換え**: PR が、部分描画の確認（更新の矩形だけを描く）を消している。直す Issue では、このテストの扱いも決める必要がある。

## 8. 直しの方向（この所見の範囲の外。参考）

- `desk-gl.ts` の部分描画（更新の矩形だけを描く。scissor）を戻すのが筋。`preserveDrawingBuffer` は変えなくてよい（G1 で単独の原因でないと確かめた）。
- 直した版は、P2（`run.mjs p2`）と P3（`run.mjs p3`）の A/B で測り直す。

recommend: 原因は desk-gl.ts の全ウィンドウの再描画（部分描画の廃止。V3gl で戻り、G3 で単独に再現）。取り込むなら desk-gl.ts の部分描画を残し、全ウィンドウの再描画を除く（preserveDrawingBuffer の変更は除かなくてよい）。hz.ts・入力の群・描画の要求の群・カーソル群は最低 fps の悪化の原因ではないと確認した（入力の群は入力から提示の P95 を増やす）。タイマーフレームは戻していないので確認できない。直した版は P2 と P3 で測り直す。
