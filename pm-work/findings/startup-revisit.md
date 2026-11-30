# startup-revisit: 再訪の起動時間(同じ profile で続けて 3 起動)

- 種別: 測定。製品(app/・lift/・ci/)は変えていない。変えたのは `tools/startup-breakdown/measure.mjs` の CLI の `--reuse-profile` と、stdout の `reuseProfile`・`wasmTransfer`(commit 52df0dc8)だけ。
- 前の所見: `pm-work/findings/startup-program-cause.md`(#1566。再訪の見込み 2,937 ms は、初回の差の式からの推定だった)、`pm-work/findings/startup-breakdown-head.md`(#1329)。
- 判定の材料: 公式の測定 3 組 × 3 起動(計 9 起動)。probe 3 組 × 3 起動(OPFS を消す版)、probe 3 組 × 3 起動(消さない版)、トレースの probe 2 組 × 3 起動。全ての起動で `engine-idle` に達し、`standIn` は false、`error` は null。
- 数字は runner の値(並列数 4。Chrome 158.0.8127.36)。1 分の負荷は、公式の組が 1.7〜3.3、probe が 2.4〜4.3。

## 0. 要点

- 同じ profile の 2 回目・3 回目の起動は、navigate から最初の idle まで中央値 **9,421 ms・9,208 ms**(1 回目は 12,111 ms)。縮みは **2,690 ms・2,903 ms**。前の所見の推定上限 2,937 ms と、大きさは近い。
- ただし、縮んだ理由は「compile の結果の再利用」ではない。アプリが既に持つ OPFS の保存コピー(決定 0220。`app/src/bundle/assetstore.ts`)が、engine wasm・seed pack・DLL pack・glue を通信せずに返している。2 回目以降、ページは engine wasm の取得を発行せず、`compileStreaming` も呼ばない(`loader.ts` の `acquire` は `store.get` で先に見る)。
- HTTP キャッシュの経路(OPFS だけを消した probe)では、wasm は `transferSize` 0 で届く。それでも compile の尾(responseEnd から compile_done まで)は 339〜349 ms から縮まない(2 回目 351、3 回目 360 ms)。V8 のトレースにも、コードキャッシュの書き込み(`cachedModule`)も読み出し(`moduleCacheHit`)も、全体のコンパイル完了(`compiledModule`)も無い。遅延コンパイルの件数は、3 起動とも約 14,655 件で同じ。
- よって、前の所見の「再訪で compile の結果を残す」は、この測定では効かないと読める。再訪の短縮は、既存の OPFS の保存コピーで既に得られている。残る差は、初回の idle が再訪より約 1,170 ms 長いこと。その原因は分けられていない(6 節)。
- 配信の header は、engine wasm・packs・glue が `immutable`、manifest が `no-cache` + ETag。manifest の再検証は 304 になる(`transferSize` 300 B)。header を変えても、この測定の範囲では効果は見込めない(5 節)。
- P1 の読み(navigate → 最初の idle。#1330 で印を決める): 再訪の中央値 9.2〜9.4 s は 10 s の内。初回の中央値 12.1 s は 10 s を超える。

## 1. 測り方

1. build(1 回。HEAD af64d09a の作業ツリー。製品は変えていない):
   - `npm run build --prefix app`(09:53 UTC)、`cargo build --release --locked --manifest-path lift/Cargo.toml`(target が在り、0.00 s)、`node tools/place-plugin-dlls.mjs` → `{"placed":0,"present":191,"missing":0,"mismatch":0}`。
   - `lift/target/release/fe-build engine`: 09:53:08 → 10:45:08 UTC(52 分)、終了 0。前回のように 90 分で止まらず、手で段を再実行する必要は無かった。
   - `lift/target/release/fe-build bundle`: 10:45:14 → 11:10:49 UTC(26 分)、終了 0。ログに「nothing was uploaded」(R2 へは送っていない)。
   - 出力: engine wasm の raw は 201,233,791 B、br は 19,159,262 B(前の所見の 176,671,333 B とは違う。build の HEAD が違う。大きさの差の原因は確かめていない)。
2. 測定ツールの変更(commit 52df0dc8):
   - `--reuse-profile`: 1 回の実行の 3 起動が `profile-shared` を使う。引数が無いときは、今までどおり起動ごとに `profile-<n>` と新しいコンテキストを使う。
   - ページは `Target.createBrowserContext` で作ったコンテキストではなく、profile の既定のコンテキストで開く。新しいコンテキストは、profile のディスクの HTTP キャッシュと OPFS を使わない(この測定の前提)。2 回目・3 回目で OPFS の保存コピーが使われたことが、既定のコンテキストで保存が残っている証拠になる。
   - stdout に `reuseProfile`(真偽)と `wasmTransfer`(engine wasm の resource timing の `transferSize` と `encodedBodySize`。その URL に通信が無いときは null)を足した。
3. 公式の測定: `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" --reuse-profile` を 3 回(3 組)。組ごとに新しい profile(1 組の中の 3 起動が同じ profile)。
4. 追加の probe(commit しない。終わりに消した。リポジトリ直下の一時ファイル):
   - `.tmp-probe-httpcache.mjs`: measure.mjs の複製。(a) 2 回目以降の起動の前に、ページの CDP セッションで `Storage.clearDataForOrigin`(storageTypes は `file_systems`)を呼び、OPFS の保存コピーだけを消す。HTTP キャッシュは消さない。(b) `--no-clear` を付けると消さない版(公式と同じ経路の繰り返し)。(c) stderr に、manifest の resource timing、全資産の `assetsReport` の origin・store・transfer を足した。
   - `.tmp-probe-trace.mjs`: 上の probe に `Tracing.start`(categories: `v8.wasm`・`disabled-by-default-v8.wasm`・`devtools.timeline`)を付けて、wasm の事件を集めた。
   - `Storage.clearDataForOrigin` は、ブラウザの session では「Internal error」で失敗した。ページの session(`sessionId`)で呼ぶと成功し、消えたことは、2 回目の wasm が `http-cache`(OPFS の hit ではない)で届くことで確かめた。
5. 集計: 組ごとの値を中央値と範囲(最小〜最大)で書く。段の差は、2 回目・3 回目の中央値から 1 回目の中央値を引いた値。

## 2. 1 回目・2 回目・3 回目(公式の測定。3 組。ms)

各セルは 3 組の中央値 [範囲]。`—` は、そステップが起きなかった(通信も compile も無い)。

| 行 | navToIdleMs | fetchWasm | compileWasm | instantiate | idle |
|---|---|---|---|---|---|
| 1 回目 | 12,111 [11,937–12,378] | 1,768 [1,607–1,776] | 339 [337–340] | 3,354 [3,323–3,356] | 6,146 [6,015–6,378] |
| 2 回目 | 9,421 [9,304–9,452] | — | — | 2,956 [2,861–2,993] | 4,971 [4,911–5,000] |
| 3 回目 | 9,208 [9,126–9,288] | — | — | 2,827 [2,797–2,855] | 4,986 [4,882–4,987] |

- 段の定義は `measure.mjs` のとおり(`fetchWasm` = engine wasm の responseEnd − startTime、`compileWasm` = compile_done − responseEnd、`instantiate` = wasm_instantiated − engine_start、`idle` = idle − wasm_instantiated)。
- 参考(同じ組の絶対時刻): `download_done` は 1 回目 2,221 ms(範囲 2,187–2,242)、2 回目 1,129 ms(1,116–1,215)、3 回目 1,114 ms(1,107–1,117)。`fetchPacks`(seed と DLL の取得)は 1 回目 1,491 ms、2 回目以降は取得なし。

### 各起動の `wasmTransfer`

- 1 回目(3 組とも同じ): `transferSize` 19,159,562 B、`encodedBodySize` 19,159,262 B。通信で取得した(stderr の `wasmSplit` の origin は `network`)。
- 2 回目・3 回目(3 組とも): `null`。ページは engine wasm の通信を発行していない。stderr の `wasmSplit` の origin は `storage-cache`(OPFS の保存コピー。store は `hit`)。

### 再訪で縮む量(中央値の差。2 回目・3 回目)

| 段 | 2 回目 | 3 回目 | 読み |
|---|---|---|---|
| navToIdleMs | −2,690 ms | −2,903 ms | 実測 |
| fetchWasm | −1,768 ms | −1,768 ms | 通信が無くなる(OPFS) |
| compileWasm(尾) | −339 ms | −339 ms | 通信が無いので、尾も無くなる(compile は OPFS の bytes から、別の経路で行われる。下) |
| instantiate | −399 ms | −527 ms | 実測 |
| idle | −1,176 ms | −1,160 ms | 実測。原因は分けていない(6 節) |
| download_done(絶対時刻) | −1,092 ms | −1,107 ms | 実測 |

- 同じ設定を繰り返した probe(消さない版。3 組): navToIdleMs 12,320 → 9,567 ms(2 回目 −2,753 ms)、12,320 → 9,674 ms(3 回目 −2,646 ms)。公式の値と一致する。
- OPFS の経路の wasm の内訳(stderr の `wasmSplit.ms`。中央値): 1 回目(通信): read 1,675、hash 209、compile 2,116(開始から)、store(背景の書き込み)2,333。2 回目(OPFS): read 407、hash 315、compile 1,028(開始から)。compile は read の後の約 0.6 s(推定: compile − read − headers。hash は compile と並行)。
- 2 回目・3 回目の compile の尾の値は、この経路では定義できない(通信が無い)。同じ式の値を取るのは、HTTP キャッシュの経路(4 節の probe)だけ。

### 補足の測定(probe。3 組の中央値)

| 経路 | 段 | 1 回目 | 2 回目 | 3 回目 |
|---|---|---|---|---|
| OPFS を消す probe(HTTP キャッシュの経路) | navToIdleMs | 12,277 | 11,594 | 11,547 |
| 同 | fetchWasm | 1,823 | 1,387 | 1,466 |
| 同 | compileWasm(尾) | 349 | 351 | 360 |
| 同 | idle | 6,024 | 5,759 | 5,707 |
| 同 | `wasmTransfer.transferSize` | 19,159,562 | 0 | 0 |
| 同 | 資産の origin | network(1 回目) | — | http-cache |

- 資産の origin は、1 組の 2 回目で、wasm・DLL・seed・glue の 4 つとも `http-cache`(`transferSize` 0。store は `stored`)を確かめた。
- HTTP キャッシュの経路の wasm の 2 回目・3 回目は `transferSize` 0。キャッシュの本体は br のまま(`encodedBodySize` 19,159,262 B)。
- manifest(`no-cache`)の 2 回目・3 回目は、`transferSize` 300 B、`encodedBodySize` 149,549 B。通信は 304 の再検証(本体は送られず、キャッシュの本体を使う)。1 回目は 149,849 B(本体を送った)。

## 3. 配信の条件(URL ごと)

本番の値は `app/worker/index.ts`・`lift/crates/fe-build/src/main.rs` と、e2e の期待値(`tools/e2e/lib/served.mjs`)から読んだ。測定の preview の値は、起動した `vite preview` に対して GET して確かめた(`Accept-Encoding: gzip, deflate, br, zstd`)。

| 資産 | URL(manifest の値) | 測定の preview の Cache-Control | 本番の Cache-Control(読み) | ETag(preview) | 2 回目の取得 |
|---|---|---|---|---|---|
| engine wasm | `/assets/fl-Oz/engine.3aa8e4c7fbe6.wasm` | `public, max-age=31536000, immutable` | R2 に保存された値 `max-age=31536000, immutable`(fe-build の upload。main.rs:768)+ Worker が `, no-transform` を足す(index.ts:86) | `"12458de-1a226ed9f5e-br"` | OPFS があれば通信なし。無ければ HTTP キャッシュ(`transferSize` 0) |
| seed pack | `/assets/fl-Oz/seed.3ed5a34a54f8.flpack` | `public, max-age=31536000, immutable` | 同上 | `"1cc9a02-1a226ef1a70-br"` | 同上 |
| DLL pack | `/assets/fl-Oz/dll.2f494419c1ad.flpack` | `public, max-age=31536000, immutable` | 同上 | `"f36d0e-1a226f1875d-br"` | 同上 |
| engine glue | `/assets/fl-Oz/engine-glue.a3bede2ce8c0.js` | `public, max-age=31536000, immutable` | 同上 | `"27976-1a226eda9dd-br"` | 同上 |
| 遅延ファイル(例) | `/assets/fl-Oz/fruity_delay2_x64.7800000.213c8b11fd3d.dll` | `public, max-age=31536000, immutable` | 同上 | `"ea92e-1a226f1a1d3-br"` | (取得経路は読んでいない。6 節) |
| manifest | `/assets/manifest.json` | `no-cache` | R2 に保存された値 `no-cache`(fe-build の raw の upload。main.rs:769, 778)+ Worker が `, no-transform` を足す(e2e の期待値 `no-cache, no-transform`) | `"2482d-1a2270e243f"` | 304(`If-None-Match` を付けると 304 を確認) |

- URL は内容の hash を持つ。engine wasm の URL の 12 桁(`3aa8e4c7fbe6`)は、manifest の sha256 の先頭 12 桁と一致した。遅延ファイルも同じ形。
- 測定の preview と本番の差: 本番は `, no-transform` を足し、保存された値には `public` が無い。どちらも `max-age=31536000, immutable` で、ブラウザの扱いは同じ(`immutable` の資産は、再読み込みでも再検証しない)。ETag は本番では R2 の etag。この runner では本番の応答を取っていない(6 節)。
- `Vary: Accept-Encoding`・`Content-Encoding: br` は、preview と本番で同じ値。

## 4. compileStreaming の結果が再利用される条件(読みと実測)

### 4.1 出典(読み)

V8 の公式記事 "Code caching for WebAssembly developers"(2019 年 6 月 17 日、https://v8.dev/blog/wasm-code-caching)が、コードキャッシュの仕組みを述べる。記事の主張:

- (a) コードキャッシュは `compileStreaming`・`instantiateStreaming` だけに効く。
- (b) キャッシュキーは資源の URL。URL が変われば別の項目になり、作り直す。
- (c) 書き込みは「TurboFan がモジュール全体のコンパイルを終えた後」に行われ、資源が 128 kB 以上のときだけ。
- (d) コンパイル後のコードは wasm の 5〜7 倍になり、キャッシュには約 150 MB までの上限がある(キャッシュ全体の半分)。
- (e) 304 はコードを有効に保つ。200 は作り直しにする。
- (f) トレースの事件: `streamFromResponseCallback`・`compiledModule`(TurboFan の完了)・`cachedModule`(書き込み)・`moduleCacheHit`(読み出し)・`moduleCacheInvalid`。

注意: 2019 年の記事。この所見では、Chrome 158 の実装は読んでいない(6 節)。

### 4.2 条件ごとの判定

| 条件 | 出典 | この測定での状態 | 判定 |
|---|---|---|---|
| 同じ URL | 記事 (b) | 2 回目の HTTP 経路で、同じ URL が `transferSize` 0 で届いた | 満たす |
| 同じ profile | 測定の前提 | 公式の 2 回目・3 回目と、probe の 2 回目・3 回目は、同じ profile の中で起きた | 満たす |
| streaming API | 記事 (a) | HTTP 経路の 2 回目・3 回目は `compileStreaming`(トレースに `StartStreamingCompilation`・`OnBytesReceived`・`FinishStreaming`)。OPFS の経路は `WebAssembly.compile(bytes)`(`loader.ts` の `fromStore`) | HTTP 経路は満たす。公式の経路(OPFS)は使わない |
| Content-Type が application/wasm | 記事(streaming に必要) | preview の応答は `application/wasm` | 満たす(preview)。本番の値は確認できない |
| 128 kB 以上 | 記事 (c) | 201,233,791 B | 満たす |
| TurboFan がモジュール全体を終える | 記事 (c)・(f) `compiledModule` | トレースに `compiledModule` は無い(1 組 3 起動。TopTierCompilation は 1 起動あたり 841〜888 件で、計測のウィンドウの中で続いている) | **満たさない**(計測のウィンドウの中で) |
| 書き込みの大きさが上限の内 | 記事 (d) | 記事の 5〜7 倍を当てると、コンパイル後の大きさは約 1.0〜1.4 GB(推定。記事の 2019 年の比と上限) | **満たさない見込み**(推定) |
| 304 で再検証(コードを残す) | 記事 (e) | 2 回目の engine wasm は再検証せず(`immutable`)。manifest は 304 | 該当しない |

### 4.3 トレースの事件(probe。1 組 = 3 起動)

| 起動 | 経路 | 遅延コンパイルの件数(`wasm.CompileLazy`) | `cachedModule` | `moduleCacheHit` | `compiledModule` | `streamFromResponseCallback` 相当(`StartStreamingCompilation`) |
|---|---|---|---|---|---|---|
| 1 回目 | 通信 | 14,655 | 無し | 無し | 無し | 有り |
| 2 回目 | HTTP キャッシュ(OPFS を消した) | 14,656 | 無し | 無し | 無し | 有り |
| 3 回目 | HTTP キャッシュ(OPFS を消した) | 14,654 | 無し | 無し | 無し | 有り |

- 遅延コンパイルの件数は 3 起動とも同じ。コードの読み出しが効いていれば、2 回目・3 回目は件数が減るはず。減っていない。
- compileStreaming の尾(responseEnd から compile_done まで)は、通信の経路で 337〜340 ms(公式の 1 回目)、351 ms(probe の通信)、HTTP キャッシュの経路で 346〜448 ms(中央値 351〜360 ms)。縮まない。
- 件数は 1 組(3 起動)の値。事件の名前は、2019 年の記事の `v8.wasm.*` を探した。この Chrome の trace では、同じ分類(`v8.wasm`)の事件が `wasm.*` の名前で出る(`wasm.CompileLazy` など)。記事の名前の `compiledModule`・`cachedModule`・`moduleCacheHit` は、`wasm.` の名前でも見つからなかった。

### 4.4 結論

- 測った 2 条件(通信の経路、HTTP キャッシュの経路)のどちらでも、compile の結果の再利用は確認できなかった(尾が縮まず、遅延コンパイルは毎回同じ件数、コードキャッシュの事件は無い)。
- 再訪の短縮(2,650〜2,900 ms)は、OPFS の保存コピー(bytes の保存)による。HTTP キャッシュだけの経路では、navToIdleMs の短縮は 683〜730 ms(probe。wasm の取得の 350〜440 ms と、compile 完了の早まり)で、OPFS の経路よりずっと小さい。

## 5. 製品の側の直し(見込み。直さない)

効きの大きい順。実測と推定は行頭で分けた。推定は、どの測った値から計算したかを添えた。

1. **推定 0〜1,176 ms: 初回の idle を、再訪の水準に近づける**。初回の idle は中央値 6,146 ms、再訪は 4,971 ms。差 1,176 ms が上限(計算: 1 回目の idle − 2 回目の idle の中央値)。候補は、初回だけに起きる作業(OPFS への書き込み: wasm の store 2,333 ms(背景)、packs と lazy の書き込み、lazy の通信)を、最初の idle の後に回すこと。**確かめていない**: 差が、書き込みと通信の競合によるのか、lazy の読みの経路(OPFS か通信か)によるのかは分けていない(6 節)。probe(OPFS を消す版)では、書き込みを両方の起動が行うのに、idle の差は 266〜317 ms だった。
2. **推定 0〜600 ms: 再訪の wasm の compile(bytes からの compile。約 0.6 s)**。コードキャッシュで消す道は、4 節のとおり、この engine では条件を満たさない見込み。残るのは、`WebAssembly.Module` を別の場所に保存して戻す案だけ。この案は確かめていない(確認できない)。
3. **推定 0 ms: `compileStreaming` の使い方**。再訪(OPFS)では使われない。HTTP キャッシュの経路でも、compile の尾は縮まない(4.3)。
4. **推定 0 ms: 配信の header**。engine wasm・packs・glue は既に `immutable`、manifest は既に `no-cache` と ETag で、304 が働いている(3 節)。preview と本番の差(`public`・`no-transform`)は、キャッシュの扱いを変えない。
5. **推定 0 ms: engine の wasm の URL を内容の hash にすること**。既に hash(URL の 12 桁は sha256 の先頭)。
6. **推定 0 ms: 再訪の SHA-256 の検査**(hash 約 300 ms)。compile(約 0.6 s)と並行で、経路の長さを決めていない。

前の所見の見込み(再訪の compile の結果を残す。上限 2,937 ms)は、短縮の大きさとしては実測(2,650〜2,900 ms)と合う。しかし、その短縮は compile の結果の再利用ではなく、既存の OPFS の保存コピーによる。したがって、「compile の結果を残す」を次の Issue の目的にすると、効きは見込めない。

## 6. 確認できなかった物(理由つき)

- **Chrome 158 の wasm コードキャッシュの実装**: 読んでいない。根拠は 2019 年の V8 の記事と、トレースの事件の有無だけ。記事の上限(150 MB)の数字は、今の Chrome には当てはまらないかもしれない。
- **TurboFan の完了までの時間**: 測っていない。計測は最初の idle(約 12 秒)で閉じるので、TurboFan が全体を終えるまで動かしていない。長く動かせば、書き込みが起きる可能性は残る。
- **本番の応答そのもの**: このランナーでは Worker を動かしていない。本番の値は、コードと e2e の期待値から読んだ。R2 の etag と、本番の `Content-Type` は確認できない。
- **lazy 375 件の取得経路**(OPFS か通信か): 資産の報告の `items` に入っていない(読み出しに含めていない)。lazy の完了時刻(`lazy_done`)だけで見ると、OPFS の起動は中央値 3,481〜3,624 ms、通信の起動は 8,582〜9,316 ms。取得経路の印は確かめていない。
- **再訪の idle の短縮(約 1.2 s)の原因**: 分けていない。候補は、lazy の読みの経路、初回の書き込み、負荷、のどれか。OPFS を消す probe では idle の差が小さかった(266〜317 ms)ので、wasm の compile の差だけではないと読めるが、確かめてはいない。
- **組の数**: 公式 3 組、probe 3 組 ×2(消す・消さない)、トレース 1 組(計 3 起動)。組の中の範囲は小さいが、組の数は少ない。
- **負荷**: 1 分の負荷は 1.7〜4.3。段の値に負荷がどれだけ効いたかは分けていない。
- **初回の wasm の大きさ**: 前の所見の 176,671,333 B とは違う(201,233,791 B)。build の HEAD が違うため。大きさの違いの影響は比べていない。
- **OPFS の消し方の副作用**: `Storage.clearDataForOrigin` の `file_systems` が、OPFS の全ての資産を消すことは、2 回目の wasm と packs が `http-cache` の origin で届いたことで確かめた。消した後の HTTP キャッシュの内容は、同じ profile の中で残ることを、transferSize 0 で確かめた。

recommend: 再訪の短縮(2,650〜2,900 ms)は、compile の結果の再利用ではなく、既存の OPFS の保存コピーによる。compile の結果の再利用は、2 つの条件で効かなかった(尾が縮まず、遅延コンパイルは毎回同じ件数で、コードキャッシュの事件は無い)。次の Issue は、初回の idle が再訪より約 1.2 s 長い原因を、OPFS の書き込みと lazy の通信を止めた版で分けて測る。
