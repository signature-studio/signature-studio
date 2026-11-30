# startup-program-cause: ゲストの起動の `(program)` の原因(V8 と Chrome の flag の実験)

- 種別: 測定。製品(app/・lift/・ci/)は変えていない。変えたのは `tools/startup-breakdown/measure.mjs` の CLI の引数(`--chrome-arg`)だけ(commit a29b923e)。
- 前の所見: `pm-work/findings/startup-breakdown-head.md`(4.2 節の idle のウィンドウの内訳。6 節の未確認の原因)。Issue #1566。
- 判定の材料: 測定 5 条件 × 3 起動(計 15 起動)、プロファイル 5 回(条件ごとに 1 起動)。全ての起動で `engine-idle` に達し、`standIn` は false、`error` は null。
- 数字は、すべて runner の値(並列数 4)。

## 0. 要点

- `(program)` は、flag を変えても消えない。ただし**中身は変わる**。wasm の遅延コンパイル(`--no-wasm-lazy-compilation`)を止めると、`(program)` は 4.55 秒から 1.14 秒に減る。コンパイルは起動の前のステップ(`compileWasm`)に移り、起動の全体は **+2,032 ms** 遅くなる(実測)。
- 原因の判定は **(i)**(wasm の遅延コンパイル)。ただし、遅延コンパイルは「払わなくてよい分」ではなく「払う時を後ろに回している分」で、全部を先に払うと全体が遅くなる。
- Liftoff と TurboFan ステップの選び方(X2・X3・X4)は、ウィンドウを大きく変える。ただしウィンドウの中の `(program)` は、どの条件でも残る(X2 で 3.44 秒、X4 で 7.85 秒、X3 で 41.87 秒)。段の選び方は、遅延コンパイルの大きさを変えるだけで、製品からは変えられない。
- 測った中で、製品の側に効く見込みがあるのは、再訪で compile の結果を残す形だけ(推定の上限 2,937 ms。再訪のみ)。初回の起動は、この実験の条件では、どの flag でも縮まなかった。他の候補(compilation hints・分割)は未測定。

## 1. 測り方

1. 引数の追加: `tools/startup-breakdown/measure.mjs` の CLI に `--chrome-arg=<引数>`(複数可)を足した。`launchChrome` の `extraArgs` は `[...ISOLATION, ...CHROME_ARGS]`。引数が無ければ、今までと同じ(`ISOLATION` は変えていない)。stderr の各行に `chromeArgs` を出す。commit a29b923e。
2. build(HEAD の作業ツリー。製品は変えていない):
   - `npm run build --prefix app`(03:12 UTC、成功)。
   - `cargo build --release --locked --manifest-path lift/Cargo.toml`(成功)。
   - `node tools/place-plugin-dlls.mjs` → `{"placed":0,"present":191,"missing":0,"mismatch":0}`。
   - `lift/target/release/fe-build engine`: **1 回目は 90 分の上限で止まった**(03:12:40 → 04:42:45 UTC、SIGTERM)。止まったのは最終ステップ `hybrid`(3 手順の 1 つ目の `fe-wasmgen hybrid`。effects の 29 個の別 module のうち 28 個の出力が済んでいた)。それ以前のステップは全て済んでいた(`lists` 214 s、`gen` 123 s、`compile` 701 s、`hybrid-n0` 802 s、`link` 518 s、`wasm-opt` 487 s の記録)。fe-build に途中から再開する仕組みは無い。
   - そこで、`hybrid` ステップの手順だけを、同じコマンドで手で再実行した(`fe-wasmgen hybrid` に `lift/out-app/plugins/hybrid.cmd` の行を渡す)。1 回目(04:44 UTC)は、シェルの PATH に emsdk の `upstream/bin` が無く、`wasm-opt` が見つからず失敗した。emcc と同じ emsdk の `upstream/bin` の `wasm-opt`(版 133。もう一方の emsdk と同版)を PATH の先頭に足して、2 回目は成功(04:47:55 → 05:34:18 UTC、終了 0)。出力は `hyb/wasm-func-names.tsv`、engine wasm 176,671,333 B(前の所見と同じ大きさ)。
   - 段の後の 2 手順も、同じ内容で行った: `hyb/wasm-func-names.tsv` を `gen/` へコピー、`web/flengine6.js` の glue(`sed -E -f lift/harness/web/glue.sed`。fe-build の glue の単体テストで、Rust の実装が sed と同じと確かめられている)。`web/engine-glue.js` は 2,743,515 B(前の所見の raw と同じ)。
   - `lift/target/release/fe-build bundle`: 終了 0(05:34:33 → 06:07:50 UTC)。`lift/out-app/bundle/raw/fl-Oz`(manifest.json)と `br/fl-Oz` が在る。
   - 作業の判断: 1 回の build で済ませる予定だったが、engine ステップの時間が 90 分を超えたため、この 1 ステップだけ手で再実行した。出力は同じツール・同じ引数で作ったもの。
3. 実験: 各条件を `node tools/startup-breakdown/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" --chrome-arg=…` で 1 回(3 起動)。値は `navToIdleMs`・`phases.idle`(`wasm_instantiated → idle`)の中央値と範囲。`compileWasm` と `instantiate` は参考(下の表の列)。
4. プロファイル(条件ごとに 1 起動): 一時のツール(リポジトリ直下の `.tmp-profile.mjs`。commit しない。終わりに消した)で、`Target.setAutoAttach` で engine の Worker(`/static/worker-*.js`)を捕まえ、`Profiler.setSamplingInterval(500 µs)` と `Profiler.start` を Worker に付けた。`wasm_instantiated`(ページの印)から `idle` の印までのウィンドウを、サンプルの時刻(Worker の `Date.now()` で較正)で切った。wasm の関数名は `lift/out-app/hyb/wasm-func-names.tsv` で引いた。
5. flag の確認: `--js-flags=--help` の V8 の一覧(Chrome 158.0.8127.36 の headless)で、`--wasm-lazy-compilation`(既定 on)、`--liftoff`(既定 on)、`--liftoff-only`(既定 off)、`--wasm-dynamic-tiering` を確かめた。`--wasm-lazy-validation` は一覧に無い。chrome://version は使わず、測定の値の変化で効きを確かめた(下の表の「効いたか」)。
6. 負荷: 各起動の 1 分の負荷は 1.8〜4.6(stderr の `loadavg`)。前の所見の 2.0〜3.5 より高い区間がある。

## 2. 実験の結果

中央値の [範囲] は 3 起動。単位は ms。`idle` は `wasm_instantiated → idle`(ゲストの起動)。

| 行 | 引数(`--chrome-arg=`) | navToIdleMs 中央値 [範囲] | idle 中央値 [範囲] | compileWasm 中央値 | instantiate 中央値 | 効いたか |
|---|---|---|---|---|---|---|
| X0 | (なし。基準) | 19,179 [17,889–19,445] | 10,793 [10,511–10,865] | 354 | 4,237 | 基準 |
| X1 | `--js-flags=--no-wasm-lazy-compilation` | 21,211 [21,158–21,794] | 7,856 [7,776–7,969] | 4,965 [4,729–5,101] | 5,994 | 効いた(compileWasm が約 14 倍。idle は −2,937 ms。全体は +2,032 ms) |
| X2 | `--js-flags=--liftoff-only` | 23,081 [22,621–23,189] | 15,509 [15,262–15,549] | 400 | 4,121 | 効いた(idle +4,716 ms。TurboFan の code が使われなくなる) |
| X3 | `--js-flags=--no-liftoff` | 52,885 [52,800–53,008] | 45,500 [45,310–45,797] | 389 | 4,189 | 効いた(idle +34,707 ms。Liftoff を切ると、第一呼び出しで TurboFan の compile が走る(推定)) |
| X4 | `--js-flags=--no-wasm-dynamic-tiering` | 23,399 [23,300–23,753] | 15,976 [15,883–16,193] | 405 | 4,177 | 効いた(idle +5,183 ms。動的な段上げを止めると X2 に近い) |

X4 の注記: 遅延の検証の flag `--wasm-lazy-validation` は、この Chrome の V8 の flag の一覧に無く、受け付けない(行は作らず、代わりに動的な段上げの flag を使った)。遅延コンパイルの関連で、この版にある flag は `--wasm-lazy-compilation`(既定 on。X1 で止めた)と `--wasm-dynamic-tiering`(X4)。

## 3. `(program)` の割合の変化

プロファイルのウィンドウは、`wasm_instantiated → idle`(1 起動ずつ。プロファイル付きの実行)。割合はウィンドウに対する値。

| 行 | ウィンドウ (s) | (program) s (%) | wasm の関数 s (%) | JS s (%) | GC s (%) | その他 s (%) | サンプル数 |
|---|---|---|---|---|---|---|---|
| X0 | 10.64 | 4.55 (42.8) | 5.83 (54.8) | 0.12 (1.1) | 0.06 (0.6) | 0.08 (0.7) | 16,300 |
| X1 | 8.45 | 1.14 (13.5) | 6.99 (82.7) | 0.13 (1.5) | 0.12 (1.4) | 0.08 (0.9) | 12,246 |
| X2 | 15.44 | 3.44 (22.3) | 11.67 (75.5) | 0.12 (0.7) | 0.12 (0.8) | 0.10 (0.6) | 26,041 |
| X3 | 46.70 | 41.87 (89.7) | 4.51 (9.7) | 0.14 (0.3) | 0.08 (0.2) | 0.09 (0.2) | 79,563 |
| X4 | 16.20 | 7.85 (48.5) | 7.89 (48.7) | 0.15 (0.9) | 0.15 (0.9) | 0.16 (1.0) | 22,996 |

読み:
- X0 の `(program)` 42.8% は、前の所見(43.6%)と同じ。
- X1 で `(program)` が 4.55 秒から 1.14 秒に減り、ウィンドウも 10.64 秒から 8.45 秒に縮む。ウィンドウの大きさは、非プロファイルの idle(X0 10,793 → X1 7,856 ms)と同じ向き。
- X2 と X4 では、`(program)` は減らず(3.44 秒、7.85 秒)、ウィンドウが伸びる。X3 では、`(program)` がウィンドウの 9 割になる。
- プロファイル付きのウィンドウ(X0 10.64 s)は、非プロファイルの idle の中央値(10.79 s)と同じ程度。前の所見の 1 割の伸びは、この 1 起動では見えなかった。1 起動の比較なので、この差は確かでない。

## 4. 原因の判定

原因の判定: (i) wasm の遅延コンパイル

根拠:
- X1 で `(program)` が 4.55 秒から 1.14 秒に減り、ウィンドウと idle が縮む(実測)。`(program)` を生んでいるのは、第一呼び出しで走る wasm の遅延コンパイルだと読める(推定。コンパイルの中身は、トレースで確かめていない)。
- ただし、同じコンパイルを先に全部払う(X1)と、compileWasm が 354 → 4,965 ms に増え、起動の全体は 19,179 → 21,211 ms に遅くなる(実測)。遅延コンパイルは、使う関数の分だけを払うので、全部払うより安い。
- (ii)(最適化・Liftoff ステップ)も、ウィンドウを大きく変える(X2 +4.7 秒、X3 +34.7 秒、X4 +5.2 秒)。段の選び方は、遅延コンパイルの大きさを変えるだけで、(program) はどの条件でも残る。段は製品から変えられない(flag を製品に足さない)。
- (iii)(JSPI の別のスタックで、プロファイラがフレームを辿れない)は、否定される。flag で `(program)` が 4.55 → 1.14 秒(X1)と動くので、`(program)` が見えないだけの時間ではない。

## 5. 製品の側の直し(見込み。直さない)

効きの大きい順。実測と推定を行頭で分けた。

1. 推定: **再訪で、wasm の compile の結果を残す**(HTTP キャッシュ・Cache API・OPFS のどれか)。見込み **最大 2,937 ms(再訪の起動のみ)**。計算: X0 と X1 の idle の差(10,793 − 7,856 = 2,937 ms)は、遅延コンパイルがウィンドウの中で払っている分の実測の上限。初回の起動は変わらない。残すための仕組みが Chrome の内部で効くかは未確認(下の 6)。
2. 推定: **`WebAssembly.compile` を engine の取得と並べる**(今の `compileStreaming` は取得と重なっている)。見込み **0 ms(効かない見込み)**。根拠: 取得の後の compile は既に 354 ms(X0 の compileWasm 中央値)で、重なりは済んでいる。全部を取得の後で払う形(X1)は、+2,032 ms(実測)。取得の時間(fetchWasm 中央値 2,239 ms)の中に収まる分は、既に重なっている。
3. 推定: **遅延に読む分割、または wasm の compilation hints**(V8 の `--wasm-compilation-hints` は experimental)。見込み **未測定**。上限は 2,937 ms(上の 1 と同じ式)。compilation hints は製品が持つ物ではなく、製品の build に足すことになる。この実験では測っていない。
4. 実測のみ(直しの候補ではない): tier の設定を変えると、ウィンドウは伸びる(X2 +4,716 ms、X4 +5,183 ms)。段を減らす直しは、効かない。

前の所見の見込み(idle の (program) 約 3,600 ms、上限)は、過大だった可能性が高い。(program) の 4 秒の大半は、払わない物ではなく、払う時を変えるだけで(X1 の compileWasm の増加 4,611 ms)、この実験で実測できた上限は約 2.9 秒(X0 と X1 の idle の差)。

## 6. 確認できなかった物(理由つき)

- **(program) の中身(遅延コンパイルの関数の数と、その時間)**: 遅延コンパイルを 1 つずつ数えていない。`--trace-wasm-lazy-compilation` での計数は、この実験では行わなかった(時間の制約)。そのため、(i) は flag の効果(X1)からの推定。
- **(iii) の JSPI のフレーム**: プロファイルの samples には `(program)` の根しか無く、フレームの中身は見えない。否定の根拠は flag の効果だけ。
- **再訪の値**: 再訪(同じ profile を使った 2 回目の起動)は測っていない。上の 5 の 1 の見込みは、初回の差の式からの推定。
- **compile 結果を残す仕組みの効き**: Chrome が wasm の compile の結果を再訪で使うかは未確認。
- **chrome://version の flag の出力**: 確かめていない(headless の起動で、測定の値の変化で効きを確かめた)。
- **前の所見との差**: X0 の idle は 10,793 ms(前の所見の HEAD の計測は 8,286 ms)。約 30% 高い。原因は確かめていない。負荷(1 分の負荷 1.8〜4.6 と、前の 2.0〜3.5)と、計測の時点の違いが候補。Chrome の版は同じ 158.0.8127.36。
- **プロファイルの回数**: 条件ごとに 1 起動。割合は 1 回の値。
- **X4 の遅延検証の flag**: この Chrome に無い(2 節の注記)。
- **build の一部の再実行**: `hybrid` ステップを手で再実行した(1 節の 2)。出力の大きさ(engine wasm 176,671,333 B、glue 2,743,515 B)は前の所見と同じで、同じツール・同じ引数で作った。段の全体を 1 回の `fe-build engine` で作り直していない。

recommend: 初回の起動の `(program)` は、wasm の遅延コンパイルで、払う時を変えても全体は縮まない(X1 で +2,032 ms)。製品の直しの候補は、再訪で compile の結果を残すこと(見込み上限 2,937 ms、再訪のみ)。次の Issue は、再訪の起動を測り、compile の結果を残す仕組みが Chrome で効くかを確かめる。
