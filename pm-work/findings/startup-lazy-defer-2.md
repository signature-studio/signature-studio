# startup-lazy-defer-2: lazy の取得を最初の idle の後に回す版(V1)と、今の HEAD(V0)の交互の測定

- 種別: 測定と変種の比較。**製品は変えていない**(V1 は作業ツリーから戻した。判定は 5 節)。
- 入力: `pm-work/findings/startup-lazy-defer.md`(Issue #1567。V0 を先に 3 起動ずつ測っただけで、使い始めを測っていなかった)。Issue #1570。
- 数字は、すべて runner の値(並列数 4)。V0 と V1 は同じ engine・同じ bundle を使い、交互に測った。他の所見の値とは比べていない(同じ bundle の中で比べる)。
- V1 の変更(`app/src/main.ts` だけ。戻した後の差分は 0): `boot()` の `startLazy(...)` の呼び出しを、`engine_start` の直後から、engine の最初の idle(`clock.firstIdleAt` を決める所)の後に移した。引数(`lazyRefs`・`lazyShared`・`store`・`recorder`・`keep`)は、`startLazyAtFirstIdle`(モジュールの変数。`boot()` が閉包を入れ、最初の idle で呼んで空に戻す)で保持した。

## 0. 要点

- 起動(navigate → 最初の idle)の中央値は、V0 15,505.4 ms、V1 13,051.3 ms(−15.8 %)。速さの判定(V1 ≤ V0 × 0.92)は通った。
- 使い始めは遅れた。既定の曲の後のデモの曲を開くまで(N)の中央値は、V0 14,241.5 ms、V1 23,604 ms(1.66 倍)。判定の基準(1.20 倍以下)を超えた。
- よって **V1 は入れない**。製品は変えない。

## 1. 測り方

- build(HEAD。1 回。作り直していない):
  - `npm run build --prefix app`(HEAD。型検査と vite の build。dist を `.tmp-dist-v0` に複写した)・`cargo build --release --locked --manifest-path lift/Cargo.toml`(target が在り、0.01 秒で済んだ)・`rm -rf lift/out-app/b2d-src lift/out-app/gen`・`node tools/place-plugin-dlls.mjs`(`{"placed":0,"present":191,"missing":0,"mismatch":0}`)。
  - `lift/target/release/fe-build engine`: exit 0。09:53:18 → 10:55:13 UTC(約 62 分。`hybrid` 段は 1,193.6 s)。今回は 90 分の上限に達しなかった(前の所見の止まりは起きなかった)。
  - `lift/target/release/fe-build bundle`: exit 0。10:55:18 → 11:26:43 UTC(約 31 分)。
  - bundle は app の dist に依らない(`lift/` の crate は `app/dist` を読まない)。V0・V1 とも、この 1 回の bundle を使った。
- V0: HEAD の dist を `.tmp-dist-v0` に複写。
- V1: `app/src/main.ts` を上の変更にして `npm run build --prefix app` の dist を `.tmp-dist-v1` に複写。V1 の dist は、最初の idle の後に取るので、起動の間の診断(3 節)の版も別に作った(`.tmp-dist-v1-diag`。診断の差分は、測定の前に消した。測った dist は診断を含まない)。
- 起動の測定: `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"`(1 回の実行で 3 起動)。`app/dist` を `rm -rf app/dist && cp -r .tmp-dist-<版> app/dist` で差し替えてから実行した。
- 順序: **V0・V1・V0・V1・V0・V1**(計 6 回。版ごとに 9 起動)。各回は 1 分ほど。
- 使い始めの測定: `node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2`。V0・V1・V0・V1 の順に計 4 回(版ごとに 2 回。1 回で DPR 1 と DPR 2 の 2 行)。
- 負荷: 各回の stderr に loadavg が出ている(測定の記録。値は 2〜3.5 程度)。版の間に、別の処理は回していない。

## 2. V0 と V1 の表

navToIdleMs・phases は、measure.mjs の stdout の値(9 起動)。lazy_wait は stderr の marks(9 起動の合計)。

| 版 | navToIdleMs 中央値 | navToIdleMs 範囲 | phases.idle 中央値(wasm_instantiated → idle) | phases.instantiate 中央値(engine_start → wasm_instantiated) | lazy_wait 件数(9 起動) |
|---|---|---|---|---|---|
| V0 | 15,505.4 | 15,378.2〜15,578.8 | 7,891.6 | 4,238.5 | 0 |
| V1 | 13,051.3 | 12,802.5〜13,334.1 | 6,585.1 | 3,026.1 | 0 |

- 9 起動の navToIdleMs(時間順。V0 の 3 回・V1 の 3 回・V0・V1…の順): V0 は 15,505.4・15,550.7・15,378.2、15,570.0・15,537.1・15,491.5、15,440.3・15,421.0・15,578.8。V1 は 12,912.8・12,985.6・13,051.3、13,184.3・12,878.4・12,802.5、13,188.6・13,334.1・13,078.5。
- 比: V1 / V0 = 13,051.3 / 15,505.4 = **0.842**(−15.8 %)。判定の基準(0.92 以下)を通る。
- 差の中身: instantiate(−1,212 ms)と idle(−1,307 ms)の両方が縮んだ。V0 では lazy の取得(engine の起動と並ぶ)が CPU・I/O を取り合うと見られる(推定。直接は測っていない。前の所見 3 節と同じ推定)。
- 注意: V0 の navToIdleMs は、前の所見(`startup-lazy-defer.md` の 18,393.7 ms)より小さい。runner の状態が違う。この表は、同じ時間帯に交互に測った値だけで比べる。

## 3. 起動の間にバイトが要る読みの一覧

- 方法: `app/src/engine/lazy-file.ts` の `LazyFileSource.readInto`(lazy のバイトを読む唯一の経路。開く・stat は読まない)の呼びを、最初の idle の前は記録した(path・at・長さ)。最初の idle(`onEngineIdle` の初回)で、記録の件数と先頭 400 件を `start_reads` の印(page の `details`)に出した。V1 の版に診断を入れた dist(`.tmp-dist-v1-diag`)で、起動 3 回を測った(`measure.mjs` の stderr に `startReads` を出す一時の複写で読んだ)。
- 結果: **3 起動とも、最初の idle の前の lazy の読みは 0 件**(`startReads` の `count` が 0、`reads` は空)。一覧は空。
- 判定: 一覧が空なので、起動の間にバイトが要る lazy は無い。全 375 件を最初の idle の後に回してよい、という意味で、遅らせる対象を絞る必要は無かった。
- 注意: 陽性の対照(読みがあるときに記録されること)は確かめていない。診断は、印の経路(`start_reads` が page に届く)だけ確かめた(件数 0 の印が 3 起動とも届いた)。
- 診断は、測った後に消した(`git checkout -- app/src/engine/lazy-file.ts app/src/engine/worker.ts`)。commit には入っていない。

## 4. 使い始め(最初の idle の後)

file-open-demo の値(`scenarios[].ms`・notes の `demo open true after N ms`)。DPR 1 と DPR 2 の 2 行ずつ。

| 版 | 回 | 行 | file-open-demo ms | N(既定の曲が開いてから、デモの曲が開くまで) | 最初の engine-idle(e2e の計時) |
|---|---|---|---|---|---|
| V0 | 1 | 4k-dpr1 | 53,278 | 13,545 | 26,865 |
| V0 | 1 | 4k-dpr2 | 58,401 | 14,924 | 30,752 |
| V0 | 2 | 4k-dpr1 | 50,598 | 13,772 | 24,208 |
| V0 | 2 | 4k-dpr2 | 58,259 | 14,725 | 30,867 |
| V1 | 1 | 4k-dpr1 | 57,875 | 23,121 | 19,678 |
| V1 | 1 | 4k-dpr2 | 62,815 | 25,408 | 22,174 |
| V1 | 2 | 4k-dpr1 | 56,564 | 22,252 | 19,363 |
| V1 | 2 | 4k-dpr2 | 60,914 | 23,635 | 22,373 |

- 版ごとの平均(2 回・2 行の 4 値): V0 は ms 55,134.0、N 14,241.5。V1 は ms 59,542.0、N 23,604.0。
- 比: (i) ms の比 V1 / V0 = **1.080**(基準 1.20 以下。通る)。(ii) N の比 V1 / V0 = **1.657**(基準 1.20 以下。**通らない**)。
- 全 8 行: `ok: true`・`error: null`・`engineStops: 0`・`pageErrors`・`consoleErrors`・`failedRequests`・`stuckToasts` が 0・`dprOk: true`。V1 の e2e は、file-open-demo が ok でない、という条件には当たらない(遅いだけで、開けている)。
- 読み: V1 では、engine の最初の idle は e2e の計時で 5〜9 秒早い(19.4〜22.4 秒。V0 は 24.2〜30.9 秒)。しかし、その後の既定の曲のデモを開くまでが、約 9.4 秒(中央値の差で +9.4 秒)長い。起動は速くなり、最初に使うまでは遅くなった。
- 原因(推定。確かめていない): デモの曲が使う lazy の file は、manifest の lazy の順で後ろに在る(manifest の lazy の番号: デモの `.flp` が 41 番・累積 139 MB 目。デモの曲の音の素材 `01 DEDZII - NIGHT TERROR - FLEX Croak.ogg` ほか 3 件が 140〜143 番・累積 186〜187 MB 目)。V1 では、これらの取得が最初の idle の後に始まり、読みがバイトを待つ(lazy_wait)と見られる。V0 では、取得が engine の起動と並んで先に進むので、idle の後には届いている。e2e では lazy_wait の印を読めないので、待ちは確かめていない(6 節)。
- 参考(bundle の manifest): lazy の 375 件の `size` の合計は 577,207,471 B。前の所見の「約 681 MB・681,470,248 B」とは合わない。この所見では、manifest の値(577 MB)を使った。差の原因は確かめていない。

## 5. 判定

**入れない(製品は変えない)。** 理由:

- 速さ(4 節の基準とは別の判定。2 節): V1 / V0 = 0.842。基準(0.92 以下)を通る。
- 使い始め(4 節): (i) ms は 1.080 で通る。(ii) N は 1.657 で、基準(1.20 以下)を通らない。
- 判定の条件は両方が通ること。(ii) が通らないので、V1 は残さない(作業ツリーの `app/src/main.ts` は HEAD に戻した。`git checkout -- app/src/main.ts`)。戻した後、`npm run build --prefix app` で dist を HEAD の版にした(`.tmp-dist-v0` と同じ)。

## 6. 確認できなかった物(理由つき)

- **音が出るまで**: この測定では確認できない(e2e の file-open-demo は、開いた曲の状態・エンジンの停止・エラーを見る。音の出力は見ていない)。
- **(ii) の原因**: 既定の曲の後の待ちが lazy の取得の待ちかどうかは、確かめていない。e2e の状態は、Worker の timeline(`lazy_wait` の印)を返さない(`tools/e2e/lib/guest.mjs` の STATE)。確かめるには、e2e の状態に `lazy_wait` と `lazy_done` の印を足す計測の変更が要る。この Issue では、tools を変えない。
- **デモの曲が読む file の一覧**: 上の 41 番と 140〜143 番は、manifest と既定の曲の名前から推定した。読まれた順と時刻は、計測していない。
- **plugin を開く使い始め**: V0 と V1 の交互の計測はしていない(判定は (ii) で決まったので、省いた)。受け入れの plugin-run(V0 = HEAD の dist)は通った(下)。
- **V1 の instantiate・idle の短縮の原因**: lazy の取得と CPU・I/O の取り合い(推定)。直接は測っていない。
- **陽性の対照(3 節)**: 診断が読みを確かに記録することは、確かめていない(件数 0 の印が届いたことだけ確かめた)。
- **V1 の別の取得の順**(デモの曲の file を先に取る、など)は試していない。
- **受け入れの残り(HEAD の dist。V1 ではない)**: `boot-bundle.mjs` は engine-idle・standIn false・elapsedMs 15,710(≤ 20,000)。`tools/smoke/welcome-flow.mjs` は A〜D の 4 行が通り、B と D の welcomeClosed は true。`npm test --prefix app` は通った。`tools/plugin-run/run.mjs`(Fruity Balance・Fruity Filter、scene c)は 2 行とも instantiated・processed が true、error と engineStop が null。`guard/scan.sh` は 0 件。e2e の file-open-demo(HEAD の dist。上の V0 の 4 回)は、全行 ok、error null、engineStops 0。

recommend: 製品は変えない(V1 は入れない)。V1 は起動を約 16 % 速くする(navToIdleMs 中央値 15,505 → 13,051 ms)が、既定の曲のデモを開くまでの待ちが約 9.4 秒(1.66 倍)増える。次は、e2e の状態に lazy_wait の印を読む項目を足して待ちの原因を確かめ、その後、デモの曲が読む lazy の file を先に取る順にした版を、同じ交互の測り方で比べる。
