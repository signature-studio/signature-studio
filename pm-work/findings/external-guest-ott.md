# #1569 OTT を FL のゲストから見つけて読み込めるか(走査の測定と、止まった所)

結論: FL の走査(Plugin Manager の「Find installed plugins」)は、OTT の VST3 の置き場を確かめる所までは進むが、走査の結果が出る前に、ウィンドウのメッセージの停止(`DispatchMessageW`・SIGABRT・exit 134)で止まる。LoadLibraryW は観測されず、OTT は FL の Plugin database にも Channel Rack にも届かない。VST3 の置き場を VFS に 1 行足すと、確かめる所は通るが、停止の位置は変わらなかったので、その変更は戻した(製品には入れていない)。

## 1. 測り方

- runner の値。nproc=4。E2E の実行時の loadavg は `1.47 2.06 2.00`(11:14:57)。
- 作業の開始は 09:13 UTC(`date -u`)。`.prior-work.md` は無い。外部のインストーラは `lift/out-app/external/` に 3 件あった(OTT・Serum 2・Vital)。
- 受け入れの式ステップ(前景で実行):
  - `npm run build --prefix app`、`cargo build --release --locked --manifest-path lift/Cargo.toml`、`place-plugin-dlls`、`fe-build engine`、`fe-build bundle`: 通った。`fe-build engine` は約 50 分(09:17〜10:05 の作業ディレクトリの更新時刻から)。
  - `fe-build bundle` の build.sh 3 件は通った。OTT 10:05:41〜10:07:33(約 2 分)、Serum 2 10:07:33〜10:16:42(約 9 分)、Vital 10:16:48〜10:28:39(約 12 分)。
  - その後の pack(Brotli 品質 11)は、90 分の上限(10:44)まで終わらなかった。品質 11 の圧縮が遅いのが原因で、品質 5 の同じ pack は 20 秒で終わった。計測用の bundle は、既存の CLI 引数 `--brotli-quality 5` で作った(製品の既定・フラグ・環境変数は変えていない)。
  - 品質 5 の bundle で: `boot-bundle.mjs` は `engine-idle`・`standIn` false・`error` null・`elapsedMs` 13,694(10:46)/ 12,608(11:06)/ 13,594(11:10)。`welcome-flow.mjs` の流れ A〜D は全て `engine-idle`・`trapped` false・`hostErrors` 0・`opened` true、B と D は `welcomeClosed` true。`npm test --prefix app`: 通った(exit 0)。`bash guard/scan.sh`: 0 件(exit 0)。
  - 完全な受け入れの式は、ローカルでは 1 回も最後まで通していない(品質 11 の pack が時間切れ)。判定(CI)は既定の品質 11 で行われる。
- E2E: `tools/e2e` の依存を `npm ci`・`npx playwright install chromium` で入れた。新しいシナリオ `tools/e2e/scenarios/plugins/find-installed.mjs` を 1 件足した。実行は次の通り:
  `node tools/e2e/run.mjs --only plugins/find-installed --displays 4k-dpr1 --engine-logs <DIR> --shots <DIR>`
  シナリオは Options の 6 番目(`plugin-manager-opens` と同じ項目)から Plugin Manager を開き、ウィンドウの左上から (156, 49) の位置(写真から測った、キャプションが子ウィンドウではない)の「Find installed plugins」をクリックし、8 秒待つ。
- 観測の結果(最終の計測。変更なしの bundle。`ms` 78,796): `ok` false、エンジンは `exited`(exit 134)。ログは 816 行。

## 2. FL の走査の観測

FL が見たパスと要求。ログは `missing-path`・`enum-dir`・`image-read` などの行(engine の標準エラーの `[err]` の行)。

| FL が見たパス | 要求 | 結果 | 停止の名前 |
|---|---|---|---|
| `C:\Program Files\VST3\` | 存在の確認(GetFileAttributesW) | 無い(2)。2 回 | — |
| `C:\Program Files\Common Files\VST3\` | 存在の確認 | 無い(3)。2 回。OTT の置き場 | — (ここが無いので、この先の列挙は行われない) |
| `C:\Program Files\Common Files\VST2`・`C:\Program Files\VstPlugins`・VST2 の他の 2 件 | 存在の確認 | 無い | — |
| `C:\Program Files\CLAP\`・`C:\Program Files\Common Files\CLAP\` | 存在の確認 | 無い | — |
| 検索パス(PM の「Plugin search paths」) | 表示 | 3 行: FL の Fruity の Effects と Generators、VST(`C:\Program Files\Ima…dio 21\Plugins\VST\`。写真では途中で切れている)。VST3 の行は無い | — |
| `…\Plugin database\Installed\*.*`・`Effects\*.*`・`Generators\*.*` | 列挙(enum-dir) | 件数 4・56・2 で応答 | — |
| `PluginManager.exe`(ウィンドウの本体) | 読み込み(image-read) | 読めた(dll・wasm) | — |
| ShellExecuteW で PluginManager.exe を起動 | 起動(`-deepscan`) | スレッドとして起動 | — |
| 走査の結果(Find installed plugins の後) | ウィンドウのメッセージ(DispatchMessageW) | 別スレッドが持つウィンドウへのメッセージで停止 | **停止: SIGABRT(exit 134)**。クリック(button L Up, guest (150, 45))の 0.2 秒後 |
| `LoadLibraryW` で OTT の PE | 読み込み | 観測されず(停止が先) | 確認できない |
| `GetPluginFactory` | 取得 | 観測されず | 確認できない |

停止の時のウィンドウの写真(最終): 上端に「The engine stopped: first non-background pixel … exit code 134 · == stop: SIGABRT」。「Last input sent: button L Up at screen (150, 45) (pointerup), 0.2 s before the stop」。一覧は「0 plugins」のまま。

## 3. 止まる所と欠けている物

止まる所(観測のある物は fle: の行を貼る。付録も参照):

- (a) FL が OTT の VST3 を見つけるか: **見つけていない(観測)**。OTT の置き場 `C:\Program Files\Common Files\VST3\` が無いので、列挙に入らない。停止の行: `[err] missing-path: GetFileAttributesW 3 "C:\Program Files\Common Files\VST3\"`(2 回)。
- (b) `LoadLibraryW` が OTT の PE に届くか: **届かない(観測されず、停止が先)**。静的な根拠: `lift/harness/b2d2/modules.tsv` の行は 8、OTT は 0。`lift/harness/seeds/vfs-seed-idle1.tsv` の OTT の行は 0。`fle_realmod_find_path` は表に無い名前に -1 を返す(`lift/runtime/fle_realmod.c` 79〜103 行)。bundle に入るのは OTT の wasm だけで、PE の配信は無い。
- (c) `GetPluginFactory` まで進むか: **確認できない**(停止が先)。
- (d) cpuid・xgetbv・VEX 系: 実行時には**未到達**(確認できない)。静的: `lift/runtime/fle_cpuid.c` は leaf 1 の ECX を 0 とし、SSE3・AVX・OSXSAVE を返さない。xgetbv は名前つきの停止(`lift/crates/fe-lift/src/cpuid.rs` 22 行、`fle_xgetbv_stop`)。素の lift で OTT の mnemonic 外が 87 行(`pm-work/findings/c5-ott-1337.md` の 3)。

止まった所の位置: 走査の結果を出す前の、ウィンドウのメッセージ。`lift/runtime/fle_win.c` 2407 行の `fle_stop("the message is for a window that another thread owns: the page gives no behaviour")`。この停止点は `pm-work/findings/runtime-stop-sites-classified.tsv` の 1138 行で「(b) 判断保留・残した」と分類済み。止め方を変えるのは設計の選択なので、この Issue では直していない(次の Issue で決める)。

欠けている物(優先順):

1. 走査スレッドのウィンドウメッセージ: 別スレッドが持つウィンドウへの `DispatchMessageW` は、いまは停止にする(`fle_win.c` 2407。分類は「判断保留・残した」)。走査が完了しない直接の原因。止め方を変えると、次の停止(`LoadLibraryW` の先)が見えるはずだが、これは設計の選択と、エンジンの作り直し(数十分)を伴うので、この Issue では直していない。
2. OTT の VST3 の置き場と PE の VFS 行: `C:\Program Files\Common Files\VST3\OTT.vst3\Contents\x86_64-win\OTT.vst3` の行(lazy の PE)。
3. OTT の実モジュールの表(`modules.tsv` と realmod の path 表)の行(案 B で要る)。
4. Plugin database の名前(`lift/plugins/ott/plugin.tsv` の 本体 行。`plugin_db_rows` は内蔵の 15 件だけ)。
5. (案 A だけ)ブラウザの WorkerHandle と COM の代理。

## 4. 案 A と案 B の比較

- GUI が FL のウィンドウに出せるか: 案 A は、プラグインのウィンドウが別の Worker の中にあり、FL のウィンドウへ出すには GDI とウィンドウの代理が要る(未実装)。案 B は、プラグインの CreateWindowExW が guest の中で走るので、FL の GDI のウィンドウに出せる見込み(推定。LoadLibraryW より後は未観測)。
- P3(Song Mode で音が途切れない): 案 A は音声を別 Worker で処理する(推定: 分けられる)。案 B は engine のスレッドで処理する(内蔵のプラグインと同じ。推定: 負荷を測るまで不明)。
- サイズ(起動前に増えたバイト数): 案 A の wasm(OTT 26.6 MB・Serum 2 145 MB・Vital 112 MB)と、今回の PE(3.24 MB)は、すべて `--lazy-file`(起動後に取る)。起動前の増加は 0 B(推定。pack.args の内容から)。boot の `engine-idle` の時間は 12.6〜13.7 秒で、変わらなかった(実測。ノイズの範囲)。
- 今回の実測からの判断: 走査そのものが guest の中で走るので、この先の停止(LoadLibraryW・GetPluginFactory)は案 B の経路にだけある。案 A では FL の走査を通らない。

## 5. 変えた物と、その効果

- 追加(コミット): `tools/e2e/scenarios/plugins/find-installed.mjs`(新規 1 件)。効果: 走査の操作を再現し、停止の位置を `fle:` の行で観測できる。今回の結果は `ok` false(停止)。この停止を既知の不具合として `expectFail` と `expectStop` に `#1569` と書いた。そのため、単独の実行の行は `accepted true`(exit 0)。非ゲートの全シナリオ実行(`e2e-full.yml`)でも、この行だけは失敗にならない。
- 試して戻した: 固定の VFS 表に OTT の VST3 の行 1 件(`@lazy-file:plugins/ott.vst3`、sha256 `41a3e2eb…`、3,244,032 B)と、pack.args に PE の `--lazy-file` 1 組。
  - 実測の効果: `GetFileAttributesW … Common Files\VST3\` の missing の行が消えた(存在の確認が通った)。PM の検索パスの表の 3 行目が、`VST  …\Plugins\VST\` から `VST3  C:\Program Files\Common Files\VST3\` に変わった(写真で確認。変わった理由は確認できない)。停止の位置は変わらず(同じ `DispatchMessageW`、exit 134、「0 plugins」のまま)。
  - 戻した理由: 停止が進まない。さらに、fe-build の seed 段が `@lazy-file:` の行のホスト側ファイル(`lift/out-app/host/plugins/ott.vst3`)を読むので、インストーラが無い時には seed の作成が失敗する。固定の表に入れるなら、インストーラが在る時だけ生成する仕組みが要る(次の Issue)。
  - 一度試した時の失敗: ホスト側ファイルを置かずに行を足すと、`pack-seed.mjs` が `open lift/out-app/host/plugins/ott.vst3` で止まった(ENOENT)。
- 起動への効果: 上の試行の bundle での boot は `engine-idle`・12,608 ms(戻した後は 13,594 ms)。推定の増加は 0 B(lazy)。

## 6. 次の Issue の案

recommend: B

次に要る物(順):
1. 走査の停止を直す(`DispatchMessageW` が別スレッドのウィンドウを扱えること)。前提。
2. OTT の VST3 の置き場の VFS 行と PE の lazy 配信(インストーラが在る時だけ生成する)。
3. OTT の実モジュールの行と、realmod の path 表の行。`LoadLibraryW` → `GetPluginFactory` を通す。
4. Plugin database の名前(`lift/plugins/ott/plugin.tsv` の 本体 行。走査で列挙されてから)。
5. Channel Rack で作る(Plugin database から OTT を挿す。Serum 2・Vital も同じ経路)。
6. プラグイン自身のウィンドウ(guest の GDI で描く。案 B の利点)。

## 7. 確認できなかった物(理由つき)

- LoadLibraryW・GetPluginFactory・cpuid・xgetbv・VEX の実行時の挙動: 走査が停止する前に到達しない。
- 走査の結果(一覧に OTT が出るか): 結果の描画の前に停止する。
- 品質 11 の bundle での E2E: 時間切れで作れなかった。計測は品質 5 の bundle で行った(圧縮の品質だけが違い、中身は同じ)。
- 完全な受け入れの式の一括の実行(ローカル): 品質 11 の pack が 90 分で止まったため、一括では通っていない。段ごとの結果は 1 節に書いた。
- 案 A の GUI・音声の負荷・サイズの実測: 未実装のため測っていない(推定のみ)。

## 付録: fle: の行(走査の時。`[err] ` の接頭辞は engine の標準エラーの行)

```
[err] fle: ShellExecuteW starts the program "C:\Program Files\Image-Line\FL Studio 21\System\Tools\Plugin Manager\PluginManager.exe" as a thread of this engine (verb "open"; parameters " -flpath "C:\Program Files\Image-Line\FL Studio 21\" -flcaption "FL Studio 2026" -deepscan" are its command lin   (300 字で切った)
[err] fle: warn: RegOpenKeyExW: empty component in "Software\Image-Line\Shared\Plugin list window\" (caller 0x1367e2cc)
[err] fle: DispatchMessageW: the message is for a window that another thread owns: the page gives no behaviour
```

停止の報告(同じ run): `fruity: == stop: SIGABRT (runtime abort, see runtime message)`、`fruity: exit code 134`、`first non-background pixel on a drawing surface (decision 0126): written by BitBlt into the surface of top-level window lid 13`。
