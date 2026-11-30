# startup-lazy-defer: lazy の取得を最初の idle の後に回す版(V1)と、今の HEAD(V0)の起動の比較

- 種別: 測定と変種の比較。**製品は変えていない**(V1 は作業ツリーから戻した。判定は 5 節)。
- 入力: `pm-work/findings/startup-breakdown-head.md`(2.2 節・3.4 節・5 節の 3 番)。Issue #1567。
- 数字は、すべて runner の値(並列数 4)。V0 と V1 は同じ build(HEAD の engine・bundle)を使い、同じツールで、この順に(V0 を先に、V1 を後に)測った。他の所見の値とは比べていない。

## 1. 測り方

- build(HEAD。1 回): `npm run build --prefix app`・`cargo build --release --locked --manifest-path lift/Cargo.toml`・`node tools/place-plugin-dlls.mjs`(`{"placed":0,"present":191,"missing":0,"mismatch":0}`)は、通った。
  - `lift/target/release/fe-build engine` は、1 回目が 90 分の上限(シェルツールの `timeout` 5400000)で止まった。止まったのは `hybrid` 段の途中(DLL の 31 件まで書けていて、最後の 2 件が未了)。`hybrid` 段の中身は `fe-wasmgen` が 1 回で全部行う(`lift/out-app/plugins/hybrid.cmd` の行を引数にする)ので、段を部分的には再開できない。そこで、同じ引数で `fe-wasmgen` を直接 1 回通し(47 分。終わりは `reverb_x64.dll` の行と `hybrid: 176671333 bytes, 8 direct modules, 33 separate modules` の行)、続けて段の残りの 2 つ(`gen/wasm-func-names.tsv` の複写、`web/engine-glue.js` の作成。後者は `lift/harness/web/glue.sed` を `sed -E` で当てた)を手で行った。`hybrid-n0`・`link`・`wasm-opt` ステップは、1 回目の run で完了していた。
  - `lift/target/release/fe-build bundle` は、exit 0(05:34 → 06:07 UTC。約 33 分)。
  - 上の手作業ステップの分だけ、受け入れの式(`fe-build engine` を丸ごと行う)とは手順が違う。判定は受け入れの式を全部実行するので、そちらで確かめられる。
- V0: `app/dist`(HEAD)を `.tmp-dist-v0` に複写した。`node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"` を 1 回(3 起動)。
- V1: `app/src/main.ts` の変更(3 か所。3 節・5 節)の後に `npm run build --prefix app`。同じツールで 1 回(3 起動)。
- 起動の 3 回は、すべて `engine-idle` に達した(`error` は null)。V1 の 3 回で、idle が、読みの待ち(120 秒)を待たずに来た(3 節)。
- 負荷: V0 と V1 の間に、plugin-run を含む別の処理は無かった。stderr の loadavg は測定の記録として残っている(所見の数字とは別)。

## 2. V0 と V1 の表

navToIdleMs と phases は、measure.mjs の stdout の値(3 起動)。lazy_start・lazy_done は stderr の marks(navigate からの ms)。

| 版 | navToIdleMs 中央値 | 範囲 | phases.idle 中央値(wasm_instantiated → idle) | instantiate 中央値(engine_start → wasm_instantiated) | lazy_start(中央値) | lazy_done(中央値) |
|---|---|---|---|---|---|---|
| V0 | 18,393.7 | 17,761.7〜19,821.6 | 10,646.7 | 4,148.2 | 3,475.0 | 12,627.9(12,052〜12,836) |
| V1 | 15,240.6 | 15,167.1〜15,409.1 | 9,111.2 | 2,928.2 | 15,243.3(最初の idle の直後) | 未計測(読みの時点で、取得の完了は無い) |

- 3 回ずつの値(navToIdleMs): V0 は 19,821.6・18,393.7・17,761.7、V1 は 15,240.6・15,167.1・15,409.1。
- 判定の基準(V1 の navToIdleMs の中央値が V0 より 3 % 以上速い): **V1 15,240.6 / V0 18,393.7 = −17.1 %**。基準を満たす。
- 注意: V0 の navToIdleMs は、前の所見(`startup-breakdown-head.md`。14,406 ms)より大きい。今回の runner の状態が違う(測り直しの値と比べられない)。V0 と V1 は、同じ時間帯に続けて測ったが、交互には測っていない(V0 が先)。時間の流れの影響は、この測り方では取り除けていない。
- 差の中身(推定): instantiate が 4,148 → 2,928 ms(−1,220 ms)と、idle が 10,647 → 9,111 ms(−1,536 ms)で縮んだ。V0 では、lazy の取得(681 MB。SHA-256 と OPFS への書き込みを含む)が engine の起動と並んで続くので、CPU・I/O の取り合いが起きていると見られる。これは推定で、取り合いを直接には測っていない。

## 3. 起動の間に読まれた lazy の一覧

- 一覧は作っていない(時間が足りず、読みの記録を入れた版を作れなかった)。
- 代わりに、V1 の 3 起動で確かめた事実: V1 では、lazy の取得が最初の idle の後に始まるので、idle の前には lazy のバイトが 1 つも届いていない。その状態で idle が 15 秒前後に来て、`lazy_wait`(読みの待ち。読みが届かないと、Worker のスレッドで最大 120 秒待つ)の印は 0 件だった。
- 読みが lazy のバイトを必要としていたら、120 秒の待ちが起きて、idle はその後になる。3 起動とも待ちは無かったので、**起動の間に、バイトが要る読みは無かった**(3 起動の範囲で)。開く・stat だけの呼びは、待たない(lazy-file.ts の設計)ので、この確かめでは分からない。
- 読まれた file の名前の一覧は、確かめていない(3 節の 1 行目の理由)。

## 4. 使い始めの確認(最初の idle の後)

- `node tools/plugin-run/run.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" "Fruity Balance" "Fruity Filter" --scene c` を V1 の dist で 1 回(約 10 分)。両方とも `instantiated: true`・`processed: true`・`error: null`。elapsedMs は 16,103(Fruity Balance)と 16,068(Fruity Filter)。Fruity Filter の `nonSilentQuanta` は 0(outputRms 0)。このシーン(Edlan & Ella Noël - Song For You.flp)では、音の出力が無い。理由は未確認。
- V0 では同じ plugin-run を測っていない(時間が足りない)。**遅れていないことは、確かめられていない。**
- `node tools/e2e/run.mjs --scenarios smoke --only file-open-demo --displays 4k-dpr1,4k-dpr2` は、V1 でも V0 でも**実行していない**(時間が足りない)。
- 理屈の上の懸念: V1 では、lazy の取得が idle の後に始まる。idle の後に、まだ届いていない file を読むと、その取得が終わるまで待つ。V0 の取得の時間(lazy_start → lazy_done の中央値)は、約 9.2 秒(3,475 → 12,628 ms)。後ろの方の file を最初に開くと、この待ちが数秒から十数秒になりうる。この待ちは、測っていない。

## 5. 判定

**入れない(製品は変えない)。** 理由:

- 速さの基準は満たした(V1 は V0 より 17.1 % 速い。3 % 以上)。
- しかし、もう一つの条件「最初の idle の後の使い始め(プラグインを開く・既定の曲を開く)が遅れない」を確かめられていない。e2e の `file-open-demo` は両 DPR で実行していない。plugin-run は V1 だけで、比べる V0 が無い。そして、idle の後の読みが、取得の終わりを待つ懸念(4 節)は、測っていない。
- 基準の両方が確かめられるまで、製品には入れない(指示どおり、判定が通らなければ V1 を残さない)。

作業ツリーの `app/src/main.ts` は HEAD に戻した(`git checkout -- app/src/main.ts`)。`npm run build --prefix app` で dist を HEAD の版に作り直した。

## 6. 確認できなかった物

- 使い始めの遅れ(4 節)。e2e の `file-open-demo`(DPR 1・2)、V0 の plugin-run、V1 で idle の後の読みの待ち(取得の終わりを待つ時間)。
- 起動の間に読まれた lazy の file の名前の一覧(3 節)。読みの記録を入れた計測版が要る(製品の lazy-file.ts を、計測のためだけに変える形になる)。
- V0 と V1 の交互の測り方(今回は V0 を先に測った。時間の流れの影響を、取り除いていない)。
- instantiate と idle の短縮の原因(取り合いの推定。直接は測っていない)。
- fe-build engine の 1 回目が 90 分で止まったこと(原因は時間の上限。`hybrid` 段の中身を手で通した。3 節の手順のとおり)。受け入れの式は、`fe-build engine` を丸ごと行う。
- 受け入れの式のうち、この作業で実行していない物: `npm test --prefix app`・`tools/boot-check/boot-bundle.mjs`・`tools/smoke/welcome-flow.mjs`・`tools/e2e/run.mjs`(file-open-demo)。判定は、それを行う。

recommend: 製品は変えない(V1 は入れない)。V1 は起動を約 17 % 速くするが、最初の idle の後の使い始めを確かめていない。次は、e2e の file-open-demo(DPR 1・2)と、V0 と V1 の plugin-run を交互に測り、idle の後に最初に読まれる lazy の待ちを測る。
