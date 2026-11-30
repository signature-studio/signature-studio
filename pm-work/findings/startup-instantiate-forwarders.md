# startup-instantiate-forwarders: engine の instantiate(xmod の forwarder)の組み立ての縮小

- 種別: 修正と測定(Issue #1565)。製品の変更は `app/src/engine/xmod.ts` と `app/test/unit/xmod.test.ts`(commit `3894cdda`)だけ。build ステップと engine の wasm の生成は変えていない。
- 入力: `pm-work/findings/startup-breakdown-head.md`(3.3 節・4.2 節)。
- 判定の基準: 受け入れの式の `instantiate` の中央値(3 起動)が **1,800 ms 以下**(PM が 1,500 から改めた。目標の 1,500 は、build 時に forwarder を除く形(候補 (d))で、別の Issue が詰める)。**達成**: 中央値 1,245.8 ms。

## 0. 要点

- instantiate(`engine_start` → `wasm_instantiated`)の中央値は **3,446.6 ms(前の所見の 9 起動)→ 1,245.8 ms**(今回の 3 起動: 1,245.8 / 1,268.5 / 1,137.1 ms)。約 64 % 減。判定の閾値 1,800 ms を満たす。
- 同じ差分の前回の測定(3 起動)は 1,646.6 ms(1,670.5 / 1,495.4 / 1,646.6)。両者の差は約 400 ms で、run 間の変動と見られる。原因は確かめていない(6 節)。目標の 1,500 ms は、今回の中央値は満たすが、2 回の測定で一定していない。
- 直したのは、forwarder の JS での組み立て(名前の符号化を 1 回にし、1 つの buffer に書く)と、`env` への 405,737 件の複製(`Object.assign`)。複製の代わりに `env` の prototype を forwarder の exports にした(engine の import の解決は prototype をたどる)。
- 採らなかったのは (d)(build 時の merge・table の共有)。理由は 2 節。次の Issue の第一候補。
- 挙動は、起動の確認・plugin-run・流れ A〜D・`npm test --prefix app`・`guard/scan.sh` で全て通った(5 節)。
- idle(`wasm_instantiated` → 最初の idle)の中央値は 5,788 ms、navToIdleMs は 9,622 ms。前回の測定(idle 11,302 ms・navToIdleMs 16,090 ms)より短い。前回の増加を、この変更の効果と分けられなかった(6 節)。

## 1. 原因を確かめる(計数)

計数: `WebAssembly.Module.imports` と `WebAssembly.Module.exports` で数えた。対象は今回の build の engine(`lift/out-app/bundle/br/fl-Oz/engine.3aa8e4c7fbe6.wasm`。brotli を展開。一時のスクリプトは消した)。

| 項目 | 件数(今回の build) | 前回の所見 |
|---|---|---|
| engine の import の合計 | 405,796(memory 1・function 405,795) | 405,795 |
| うち `env.f_<va>`(function) | 405,737(重複なし) | 405,737 |
| うち env の他の関数 | 49 | 48 |
| うち wasi_snapshot_preview1 | 9 | 9 |

xmod の export は、前回の計数(33 module・export 405,836 件。うち `f_<va>` 405,737 件)を参照する。今回は数え直していない。

確かめたこと(コードと計数):
- `lift/crates/fe-wasmgen/src/hybrid.rs` の `hybrid()`: 分離した module(`--separate`)は merge せず、`<DLL stem>.wasm` として `lift/out-app/xmod` に書く。merge した C 部分が参照する分離 module の関数は `env.f_<va>` の import として残る。`provided`(分離 module の export のうち `f_`)に無い import は、ビルドが失敗する(検査)。よって、engine の `f_` import は、分離 module の export と 1 対 1 に対応する(前回の計数と一致)。
- `lift/crates/fe-build/src/plugins.rs`: `XMOD_DIR` は `lift/out-app/xmod`(33 module)。pack.args は各 DLL の `.wasm` を lazy file として載せる。

推定(確かめていない):
- なぜ C 部分が 405,737 件を参照するか(直接の call か、関数表の要素か)は確かめていない。
- 起動の間に呼ばれる `f_<va>` の数は、JS の計数では数えられない。「確認できない」。

## 2. 候補の採否

| 候補 | 採否 | 理由 |
|---|---|---|
| (a) forwarder の wasm を build 時に作り、取得する | 採らず | JS の組み立て(約 2 s)は消えるが、forwarder の Instance(約 0.5 s)と、405k 件の名前の表(数 MB)の取得と解析が残る。新しい asset が増え、起動の前に取る量が増える。 |
| (b) 名前の符号化を 1 回にし、`Module.imports` をやめる | **一部採用** | 符号化は 1 回(`TextEncoder` を 1 回。1 つの buffer に書く)。`Module.imports` の列挙は残す(約 0.2 s。名前の表を build から取る形は、表の取得と解析の分が増えるので見込みが無い)。 |
| (c) 供給する `f_` を xmod の export に限り、残りは trap で埋める | 採らず | 1 節の計数で、engine の `f_` は全件が xmod の export に当たる(残りは 0 件)。減らせる件数が無い。 |
| (d) engine の import の形を、table の共有・添字の形に変える | **採らず(今回)。次の Issue の第一候補** | hybrid(build ステップ)・fe-build・runtime(`fle_dispatch`)に跨る変更で、engine の build(約 45 分)と bundle(約 27 分)を要する。今回の試行は、判定を通すこと(PM の決定)。設計と実験を入れる時間が無い。 |

今回の変更: (b) の一部と、`Object.assign` の複製をやめた prototype の形(候補の外の費用の削減)。JSPI は変えていない(forwarder は wasm の関数のまま。呼び出しの間に JS のフレームは無い)。遅延の読み込み(`XmodLoader.loadAt`・table の slot)は変えていない。新しい asset は増やしていない(起動の前に取る量は変わらない。`startup-cap-bytes` への影響は無い)。

## 3. 実装

- `app/src/engine/xmod.ts`
  - `forwarders(names)`: 名前の列を `TextEncoder` で 1 回だけ符号化し、各節の大きさを先に計算して、1 つの `Uint8Array` に書く。`i32.const` の符号付き LEB は `slebSize` と `sleb` で扱う。書いた長さが計算した長さと一致することを確かめる。
  - 名前が ASCII でなければ例外(符号化の長さの前提)。
  - `installXmod`: `Object.assign(env, exports)` を `Object.setPrototypeOf(env, exports)` にした。`app/src` の中で `env` を列挙する箇所は無い(`fruity.ts` の `instantiateWasm` は、`installXmod` の後に `WebAssembly.instantiate` と `env.memory` の参照だけを行う)。
- `app/test/unit/xmod.test.ts`: 非 ASCII の名前が例外になるテストを 1 件追加(4 件とも通る)。

## 4. 測る(同じツールで)

`node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz"`(3 起動。判定の式と同じ)。

| 指標(ms) | 1 | 2 | 3 | 中央値 | 前の所見(9 起動の中央値) | 前回の同じ差分(3 起動の中央値) |
|---|---|---|---|---|---|---|
| instantiate | 1,245.8 | 1,268.5 | 1,137.1 | **1,245.8** | 3,446.6 | 1,646.6 |
| fetchWasm | 1,843.7 | 1,786.1 | 1,774.0 | 1,786.1 | 1,788.2 | 2,189.0 |
| compileWasm | 344.3 | 322.7 | 325.6 | 325.6 | 317.3 | 385.5 |
| fetchPacks | 1,429.0 | 1,251.6 | 1,235.1 | 1,251.6 | 1,419.2 | 1,735.3 |
| idle(wasm_instantiated → 最初の idle) | 5,769.8 | 5,788.3 | 5,839.2 | 5,788.3 | 8,286.2 | 11,302.4 |
| navToIdleMs | 9,637.1 | 9,622.3 | 9,517.8 | 9,622.3 | 14,406.2 | 16,090.2 |

- error は 3 起動とも null。
- 1 分の負荷は、測定中に 3.3〜3.9(4 CPU)。前回も 3.4〜3.6 だった。
- `phases` に段の内訳(V8 の Instance と `Module.imports` の時間)は無い。内訳は計っていない(前回は合成の値で推定した)。

## 5. 挙動を確かめる(同じ bundle)

- 起動(`boot-bundle.mjs`): state `engine-idle`、standIn false、error null、elapsedMs 10,297(20,000 以下)。
- `plugin-run`(Fruity Balance・Fruity Filter。`--scene c`): 2 行とも instantiated・processed が true、error・engineStop が null。どちらも候補シーンの 1 つ目が scene error で、2 つ目で成功した(`candidatesTried: 2`。判定は最終行を見る)。
- 流れ A〜D(`welcome-flow.mjs`): 4 行とも state `engine-idle`、standIn false、trapped false、hostErrors 0、opened true。B と D は welcomeClosed が true。
- `npm test --prefix app`: 81 files passed・1 skipped。1,498 tests passed・10 skipped。
- `bash guard/scan.sh`: 0 件。

## 6. 確認できなかった物(理由つき)

- **同じ差分の 2 回の測定の差**: 前回 1,646.6 ms、今回 1,245.8 ms。両方の測定の 3 起動の値は 1,137〜1,670 ms で重なる。1 分の負荷は、前回が 3.4〜3.6、今回が 3.3〜3.9 だった。差の原因は確かめていない。
- **idle の増加**: 前回の所見の idle の増加(+3,016 ms)は、今回は見られない(wasm → idle 5,788 ms、navToIdleMs 9,622 ms)。runner の状態の差が大きい。判定の起動の確認(elapsedMs 20,000 以下)は通ったので、同じ run での A/B(この変更を外した版との差)は取っていない。
- **NODE_OPTIONS の heap を 4096 にした build**: 今回は確かめていない。`agent.yml` と `e2e.yml` は `--max-old-space-size=12288`(実行環境も 12288)。heap を下げる確認は、次の Issue(候補 (d) の build)で行う。
- **`f_<va>` の参照の種類**: 前回と同じく確かめていない。

## 7. build の記録(この runner)

- `npm run build --prefix app`: 通った(typecheck と vite build)。`cargo build --release --locked`: 既に build 済み。`node tools/place-plugin-dlls.mjs`: present 191・missing 0・mismatch 0。
- `lift/target/release/fe-build engine`: 約 45 分(09:07 頃〜09:52)。exit 0。前景で完走した(90 分の上限の内)。hybrid ステージ 934.4 s、lists 151.7 s、blend2d-compile 22.3 s。
- `lift/target/release/fe-build bundle`: 約 27 分(09:52〜10:19)。exit 0。

## 8. 結論と次

- 判定の基準(1,800 ms 以下)を満たす。中央値 1,245.8 ms は、3,446.6 ms から約 64 % 減。
- 目標の 1,500 ms: 今回の中央値は満たすが、前回の同じ差分(1,646.6 ms)と合わせると、安定して満たすとは言えない。余裕を作るのは候補 (d)。
- 次(候補 (d)): forwarder を engine の build に入れる。hybrid ステップで、分離 module の `f_` を、関数表(funcref)の添字で呼ぶ形に変え、engine は 1 つの table を import する。呼び出しは `call_indirect` のままにして、JSPI の前提を崩さない。見込み: 405k の import・forwarder の組み立て・`Module.imports` の列挙が消える(推定)。link の JS の大きさ(前回の見積もり: stub の割合が大きい)も下がる見込み(推定)。
- (d) は engine の build ステップを変えるので、engine 約 45 分・bundle 約 27 分を見込む。`NODE_OPTIONS` の heap を 4096 にしても engine の build が通るかは、(d) の build で一緒に確かめる。

recommend: instantiate の中央値は 1,245.8 ms(判定の基準 1,800 ms 以下を満たす)。目標 1,500 ms を安定して満たすには、候補 (d)(engine の import を、関数表の添字の呼び出しに変える)で、forwarder の組み立てを除く。engine の build ステップの変更なので、engine 約 45 分・bundle 約 27 分を見込むこと。
