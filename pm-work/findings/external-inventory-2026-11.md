# 外部プラグインの一覧と lift の見込み(2026-11。#1572)

判定: 測定の完了。入力 3 件(Fresh Air・GClip・Kilohearts 系の zip)は、R2 のカスタムメタデータの SHA-256 と一致した(`sha256-match: true`)。製品は変えていない。ci/artifacts.lock に 3 行を足した(commit 67cdd9ba)。値は runner の値で、この機械とは別枠。

## 1. 測り方

- 開始: 2026-11-29 10:50:05 UTC(`date -u`)。nproc = 4。開始時の loadavg は 1.18 1.04 0.45。
- 入力: `lift/out-app/external-inspect/` の `*.txt` 3 件と、展開の 1 ステップ目(extract ステップが作った物)。3 件とも `key`・`size-r2`・`sha256-computed`・`sha256-metadata` が揃い、`sha256-match: true`。
- ツール: 7-Zip 26.00(ZIP の一覧と展開)。objdump(PE のヘッダ。`objdump -p`・`objdump -f`)。`lift/target/release/fe-lift`(`cargo build --release --locked --manifest-path lift/Cargo.toml` は前景で通った。更新は無し)。Python と OCR は使っていない。
- 入れ子の形式の判定: 先頭のバイト(`od -A x -t x1z -N 64`)と文字列を見た。Kilohearts Installer.exe は "NullsoftInst" が 0 件、"Inno Setup" が 0 件で、NSIS でも Inno Setup でもない(独自の PE)。`tools/fl-installer-extract.mjs`(NSIS 用)は使わなかった。`innoextract` は無い。Inno の入れ子は見つからなかったので、ツールの不足で止まった物は無い。
- 展開: payload.dat(ZIP)は 7-Zip で一覧し、`windows.zip` の項目だけを取り出した。取り出し先は `lift/out-app/external-inspect/extracted/Kilohearts Offline Installer/`(git の対象外)。
- lift: `fe-lift lift <PE> /dev/null --pdata`。生成 C は残さず、ログだけを `lift/out-app/external-inspect/lift/` に残した。数え方は c5-ott-1337 の 3 節と同じ。"mnemonic outside minimal set" の行(mnemonic 1 種類につき 1 行)を「種類」、その件数の和を「件数」とする。AVX 系は mnemonic が V で始まる物を指す。
- 同じバイト列: Kilohearts の 47 本は、VST2 と VST3 が SHA-256 で同じ(47 組とも)。Fresh Air も VST2 と VST3 が同じ。そのため lift は 1 回だけ行った。
- 集計表: `lift/out-app/external-inspect/survey-all.tsv`(git の対象外)。

## 2. 3 つの zip の表

| zip | 大きさ(R2) | SHA-256(計算値 = メタデータ) | sha256-match | 中身(1 ステップ目) |
|---|---|---|---|---|
| Fresh Air.Win.zip | 33,932,552 B | 5a370f02bc84512b896fb38ee38146f1cca0d30319c35ac18430ddda08fb34c8 | true | 30 件(展開して計 50,932,784 B)。プラグイン 3 件: VST3 250,368 B・VST2 の DLL 250,368 B(VST3 と同じバイト)・AAX 266,960 B。共有コア 1 件 36,285,952 B。ガイド PDF 1 件・工場プリセット 8 件・アイコン・アンインストーラ(`unins000.exe` 1,209,553 B。Inno 系の表示があるが、プラグインではない) |
| GClipWin64.zip | 404,479 B | bf74364d90427c1e4c1cb9071ab975bb0d6a8460e5cf4d96a7da3da8c9f10d8a | true | 1 件: `GClip.dll` 843,776 B(VST2 の単独の DLL) |
| Kilohearts Offline Installer.zip | 3,833,108,300 B | 27c08e545836d7491aea63b7bac418540a4e2e39212d8c8c1cd162e229e8569f | true | 2 件(計 3,833,107,984 B)。`Kilohearts Installer.exe` 15,595,736 B(PE。インストーラの本体。プラグインではない)。`payload.dat` 3,817,512,248 B(ZIP) |

Kilohearts の入れ子の中身:

- `payload.dat`(ZIP)の項目は 179 件(フォルダ 89・ファイル 90)。フォルダは、名前が `*.zip` の入れ子の zip で、各々の中に 1 件の項目がある。
- `windows.zip`(ZIP。展開すると 112,362,085 B)は、プラグイン本体を含む唯一の入れ子で、143 件: プラグイン 47 本 × 3 形式(VST3・VST2・AAX)、共有コア `HeartCore.core_64` 76,642,304 B、製品の索引 `product_index.json` 17,357 B。
- 残りの 88 件の入れ子の zip(工場の素材・プリセット・音のバンク)は、名前から見て音とプリセットの類で、中身は開いていない(プラグインかどうかは未確認)。
- `index.json`(51,038 B)は、リリースの一覧(素材の依存)。

## 3. プラグインの一覧

Kilohearts 系(47 本): Carve EQ・Disperser・Faturator・Multipass・Phase Plant・Slice EQ・Snap Heap・kHs 3-Band EQ・kHs Bitcrush・kHs Channel Mixer・kHs Chorus・kHs Clipper・kHs Comb Filter・kHs Compactor・kHs Compressor・kHs Convolver・kHs Delay・kHs Distortion・kHs Dual Delay・kHs Dynamics・kHs Ensemble・kHs Filter Table・kHs Filter・kHs Flanger・kHs Formant Filter・kHs Frequency Shifter・kHs Gain・kHs Gate・kHs Group・kHs Haas・kHs Host Proxy・kHs Ladder Filter・kHs Limiter・kHs Nonlinear Filter・kHs Phase Distortion・kHs Phaser・kHs Pitch Shifter・kHs Resonator・kHs Reverb・kHs Reverser・kHs Ring Mod・kHs Shaper Table・kHs Shaper・kHs Stereo・kHs Tape Stop・kHs Trance Gate・kHs Transient Shaper

Fresh Air 系: Fresh Air(1 本)。GClip: GClip(1 本)。

PE の形(objdump と fe-lift の数字。SizeOfImage はイメージの大きさ):

| 名前 | 形式 | 大きさ | SizeOfImage | import の DLL | GUI | export の要点 |
|---|---|---|---|---|---|---|
| Kilohearts 47 本 | VST3(VST2 と同じ PE) | 247,296 B(47 本とも) | 270,336 B | KERNEL32・USER32・SHELL32・ole32 | 有(USER32) | GetPluginFactory・InitDll・ExitDll・VSTPluginMain・KiloheartsSnapinMain・KHSAudioUnitFactory・ACF* 系(計 14) |
| Kilohearts 47 本 | AAX | 247,296〜265,832 B(2 本は 247,296 B) | 270,336 B | 同じ | 有 | 同じ |
| HeartCore(Kilohearts 系の共有コア) | 共有コア(ラッパーの LoadLibraryW で開く) | 76,642,304 B | 103,137,280 B | 17 件: ADVAPI32・COMDLG32・GDI32・KERNEL32・ole32・SHELL32・USER32・VERSION・WINMM・RPCRT4・CRYPT32・WS2_32・OLEAUT32・PSAPI・SETUPAPI・WINTRUST・bcrypt | 有 | 144 件(ACFRegisterPlugin_<id>・GetPluginFactory_<id>・VSTPluginMain_<id> など、プラグインの id ごと) |
| Fresh Air | VST3(VST2 と同じ PE) | 250,368 B | 274,432 B | KERNEL32・USER32・SHELL32・ole32 | 有 | 15 件(ラッパーの系。`main` を含む) |
| Fresh Air | AAX | 266,960 B | 274,432 B | 同じ | 有 | 同じ |
| 共有コア(Fresh Air 系) | 共有コア | 36,285,952 B | 36,802,560 B | KERNEL32・USER32・GDI32・COMDLG32・ADVAPI32・SHELL32・ole32 | 有 | 120 件 |
| GClip | VST2(単独の DLL) | 843,776 B | 868,352 B | KERNEL32・USER32・GDI32・COMDLG32・SHELL32・OPENGL32 | 有(GDI32・OPENGL32) | VSTPluginMain・main |

ラッパー(VST3 の shim)の中の文字列に、共有コアの名前と `LoadLibraryW`・`LoadLibraryExW` がある。ラッパーは共有コアを実行時に開き、音の処理は共有コアが持つ(Kilohearts・Fresh Air の両方)。

`inputs/external-plugins.tsv` の「AVX 系の mnemonic の数」の列は、AVX 系(V で始まる)の mnemonic の種類の数(上の「種類」の数え方)。件数は、この所見の 4 節に書いた。

## 4. lift の見込み

| 対象 | 見込み | 根拠 |
|---|---|---|
| Kilohearts 47 本(VST3・VST2) | 難 | ラッパーの部分は易。47 本のラッパーは同じ形で、関数 940・生成命令 41,880。扱えない 410 件(32 種類。最小集合の外 29 種類・384 件、AVX 系 26 種類・204 件)。音は共有コアが出す(次の行)。コアを 1 回 lift すれば、47 本の差は ID と名前だけ。2 本のラッパー(Carve EQ と Disperser)を比べると、バイトの違いは 353 B(位置は 0x19c〜0x3ba9a。名前の部分と推定。未確認) |
| Kilohearts 47 本(AAX) | 難 | 同じラッパーとコア。FL は AAX を読まない [推定]。優先度は低い |
| HeartCore(共有コア) | 難 | 関数 111,023・生成命令 4,974,534。扱えない 71,301 件(1.43%、267 種類。最小集合の外 261 種類・70,192 件、AVX 系 228 種類・22,656 件)。SizeOfImage 103.1 MB。C の大きさ 457 MB(Vital は 174 MB)。wasm は Vital の比(C 1 B あたり 0.665 B)から、約 300 MB と見込む [推定] |
| Fresh Air 1 本(VST3・VST2・AAX) | 難 | ラッパーは中。関数 834。扱えない 587 件(54 種類。最小集合の外 51 種類・559 件、AVX 系 47 種類・416 件)。音は共有コアが出す(次の行) |
| 共有コア(Fresh Air 系) | 難 | 関数 24,408・生成命令 3,501,937。扱えない 18,672 件(0.53%、229 種類。最小集合の外 224 種類・18,331 件、AVX 系 204 種類・14,594 件)。C の大きさ 310 MB。SizeOfImage 36.8 MB で、イメージの残り(21.9 MB)を単独で超える |
| GClip | 中 | コアを使わない単独の DLL。SizeOfImage 0.87 MB・関数 1,664。扱えない 1,213 件(90 種類。最小集合の外 87 種類・1,151 件、AVX 系 74 種類・1,007 件)。最小集合の外の種類の数は、OTT の 87 行(c5-ott-1337 の 3 節)と同じ。OTT は harness と stub の作業を要した(#1337・#1338)。GUI は OpenGL を使う(描画の扱いは未確認) |

参考(既存の所見の値): Vital(#1338 の 3 回目)は、関数 33,567・生成命令 2,090,660・扱えない 204,695 件(9.8%、232 種類)。扱えない命令の割合は、Kilohearts のコアと Fresh Air のコアの方が低い。難しさを決めるのは、命令の割合よりも、大きさ(SizeOfImage と C の大きさ)と、共有コアの数。

## 5. GLOBAL_BASE のイメージ領域

pm-work/findings/plugin-architecture-limits.md の 2.2 節(残り 21,889,024 B)に、この取り出しの値を当てた。

| 項目 | 値 |
|---|---|
| 取り出せた PE の SizeOfImage の和(重複を除く。VST3 と VST2 は 1 回、AAX を含む) | 166,768,640 B(166.8 MB。159.0 MiB) |
| うち FL が読む VST2・VST3 と共有コア(AAX を除く) | 153,788,416 B(153.8 MB) |
| イメージ領域の残り(2.2 節) | 21,889,024 B(21.9 MB。20.9 MiB) |
| 倍率 | 全体は 7.6 倍。VST 系だけでも 7.0 倍 |
| 単独で入らない物 | HeartCore 103,137,280 B(4.7 倍)・共有コア(Fresh Air 系)36,802,560 B(1.7 倍) |
| 単独で入る物 | GClip 868,352 B(残りの 4.0%) |
| 行数(2.1 節: DLL 1 本で 1 行) | VST 系の DLL は 51 本(Kilohearts のラッパー 47・Fresh Air のラッパー 1・共有コア 2・GClip 1)。残りの行は 19 なので、32 行が超える |

結論: **領域の拡大が先に要る。** 大きさ(7 倍)と行数(51 対 19)の両方が足りない。2.10 の B2 はアドレスの部分だけを答えるので、大きさの問題は解決しない。

## 6. 確認できなかった物・残る問題

確認できなかった物:

1. 入れ子の 88 件の zip(工場の素材・プリセット・バンク。3.7 GB 余り)は開いていない。プラグイン本体は `windows.zip` の中だけで確かめた。他に PE が無いことは未確認。
2. Kilohearts Installer.exe の仕組み(payload.dat をどう読むか)は解析していない。payload.dat の中身の対応は、`windows.zip` の 143 件が 47 本と一致することから推定。
3. AAX を FL のゲストで使えるかは確認していない [推定: FL は VST2・VST3 を読む]。
4. lift は静的(関数の数と、扱えない命令の数)。実行(1 ブロックの処理)と音の正しさは未測定。
5. wasm の大きさは、Vital の比からの推定(HeartCore 約 300 MB・共有コア 約 206 MB)。
6. Fresh Air の共有コアの名前は、この所見と tsv では `<コア名>` と書いた(ベンダー名の扱い)。実名は `*.txt` の zip-entries の一覧にある。提供元のフォルダ名も同様に `<提供元>` と書いた。
7. ETag は、この所見には書いていない(ci/artifacts.lock の 4 列目にだけある)。

本番の経路への影響(報告に書く。作業者が直す物ではない):

- **`ci/artifacts.lock` を変えたので、`deploy.yml` が動く**(AGENTS の規則)。
- `fe-build external`(e2e.yml)と、外部ステップ(agent.yml)は、lock の全件を R2 から取る。新しい 3 件で、約 3.9 GB 増える。キャッシュキー(`hashFiles('ci/artifacts.lock', …)`)も変わる。
- `tools/external-inputs/extract.mjs` は、非 NSIS・非 Inno の zip を `fs.readFileSync` で全部読む。Kilohearts の zip(3,833,108,300 B)は 2 GiB を越えるので、`ERR_FS_FILE_TOO_LARGE` で止まる恐れがある。実物の確かめ: `payload.dat`(3,817,512,248 B)を `fs.readFileSync` に渡すと、同じ `ERR_FS_FILE_TOO_LARGE` が出た。この経路は、OTT と Vital の build.sh(`plugin_steps` ステップ)から呼ばれるので、これらの wasm の build が落ちる恐れがある(未確認: 実際の run)。
- `spec/workflow.test.sh` の 524〜526 行は、外部の 3 件(件数と名前の列)を期待しているので、この変更で合わなくなる。
- `inputs/external-plugins.tsv` の書式が変わった(この節の注)。

注: `inputs/external-plugins.tsv` は、この Issue の時点で既に在った(#1338 の Vital の行。5 列: plugin・path・bytes・sha256・imports、`tools/external-inputs/extract.mjs --tsv` の出力)。この Issue の 9 列の表と書式が違ったので、既存の 3 行(Serum 2・OTT・Vital)の値(名前・パス・大きさ・import・sha256)は残し、同じ表の 9 列の並びに直した。10 列目に sha256 を足した(既存の値を失わないため)。既存の 3 行の SizeOfImage・AVX 系・lift は、この Issue では測っていないので `-` にした。`extract.mjs --tsv` を再度動かすと、5 列の表で上書きされる。

## 7. 次の Issue の案

recommend: GClip(単独の DLL・SizeOfImage 0.87 MB・lift は中)を、#1337 の型(harness の stub と 1 ブロックの測定)で先に通し、共有コア(HeartCore 103 MB・Fresh Air 系 36.8 MB)の lift は、イメージ領域と行数の上限を広げる設計(2.10 の B1・B5 相当)の後に回す。
