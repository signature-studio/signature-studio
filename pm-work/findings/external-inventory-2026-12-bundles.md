# 外部プラグインのバンドル 4 件の展開と PE 静的解析（Issue #1877）

4 件のキャッシュ済みインストーラから x86-64 の VST3 **68 エントリ**、VST2 **96 エントリ**を `inputs/external-plugins.tsv` に追記した。既存の 128 データ行（見出しを除く）は変更していない。別名・別形式の同一 PE、および同名でバイト列の異なるビルドは、配布エントリごとに残した。今回の登録対象に共有コア DLL はなかった。

**未照合: u-he の 26 行（VST3 8 件・VST2 18 件）。** このインストーラは暗号化されており、展開にはパスワードが要る。リポジトリにパスワードは無く、コミット済みのツールではサイズ・SHA-256 を照合できない。リポジトリ内に展開の再現手順や記録も無いため、この 26 行はこの検証では再計算できない。FabFilter 68 行・Kickstart 2 行・A.O.M. 68 行の計 138 行は、実インストーラに対して TSV のサイズ・SHA-256 と一致することを `spec/external-extract.test.mjs` で確かめた。受け入れ条件は u-he の行の存在を要求するため、行は残している。人間の判断が要る点は §5 を参照。

## 1. ロック照合と非実行展開

作業は GitHub Actions 上で実施。各インストーラの実サイズと SHA-256 を再計算し、`ci/artifacts.lock` および対応する `*.meta.txt` と比較した。メタ情報の `lock-verified: true` をすべて確認した。インストーラ・同梱 PE は実行せず、再取得もしていない。

| インストーラ | メタ情報 | サイズ (B) | SHA-256 | Inno Setup |
|---|---|---:|---|---|
| `FabFilter Total Bundle_1797102848.exe` | `fabfilter.meta.txt` | 62647737 | `4e65d7e0f25f2dc9e36b8c753a7666159bf7d14a73cb5480956466d91a7ab29b` | 6.4.2-xxhash |
| `Kickstart 2.0.6 Setup.exe` | `kickstart-2.meta.txt` | 6079648 | `610d1a95a7d1924dc8ebf5c1376f3dc626950155c10ded9b4af7b3017280b539` | 6.0.0 |
| `A.O.M. Total Bundle v1.18.10.exe` | `aom.meta.txt` | 195953069 | `2020ddc94fa121b53d4cb5bebc27898334f764e93a54d2926e926af7800b2e01` | 6.4.2-xxhash |
| `u-he All Effects 2019.3 CE.exe` | `u-he.meta.txt` | 113580558 | `f50758f8435fafb8675f166f3d1c573156cb4d94ac9a59c5d357efc3ccc77eb6` | 5.5.7 |

- 復元元は `lift/out-app/external-extra/bundles/`。`innoVersion` で版を識別し、`innoFiles` でオフセットテーブル、メタデータブロック、ファイルのハッシュを照合しながら展開した。拡張子で絞らず、位置レコードを持つ全ファイルを `pe.mjs` の `isPe` で判定した。アンインストーラの生成エントリ（外部ファイルの位置を持たない）は含めない。
- FabFilter と A.O.M. には既存の 6.4.2-xxhash リーダーを使用した。Kickstart 2 は従来のリーダーで `Inno: setup data Inno Setup Setup Data (6.0.0) (u) is not a supported version` となった。6.1.0 と共通の Unicode レイアウト（固定ヘッダー 103 B、位置レコード 74 B、CRC-32 / SHA-1）で読めるようにした。
- u-he は 5.5.7 (u) で、セットアップヘッダーに暗号化指定がある（`innoVersion` は 5.5.7 と判定し、`innoFiles` は `Inno: a password is required` で止まる）。展開にはインストーラのパスワードが要るが、リポジトリにもロック定義にもパスワードは無い。`innoFiles` と `extractInno` はパスワードを引数で受けるが、CLI（`--inno`・`--extra`）はパスワードを受け付けず、暗号化アーカイブを拒否する。したがって u-he のサイズ・SHA-256 は、この変更では再計測していない。
- `extract.mjs --extra bundles` は、パスワードの要る u-he を取り出さず stderr に理由を出す。残りの FabFilter・Kickstart 2・A.O.M. の VST3 60 行（25・1・34）だけを、各行の sha256 の照合後に書き出し、終了コードは 1 を返す。group 経路が u-he で全体失敗しないようにしたのはこの変更による。
- 暗号化された 5.5.7 の分岐（`tools/external-inputs/inno.mjs` の RC4 復号）は、実在の暗号化インストーラでは確かめていない。合成フィクスチャ（`spec/external-extract.test.mjs`）だけで検証している。
- A.O.M. はチェック条件 `AVX2` と `not AVX2` の双方で同じ宛先パスを使う。その宛先に限り、登録サイズと SHA-256 が一意に一致するエントリを選ぶようにした。別のパスへの曖昧な一致や、同一ハッシュでの複数一致は引き続き拒否する。
- 作業用ディレクトリ `.tmp-ext-bundles/` のみに展開した。製品側の読み込み処理、インストーラのロック定義、その他のグループは変更していない。

## 2. 同梱 PE カタログと除外理由

| バンドル | 展開ファイル数 | VST3 x86-64 | VST2 x86-64 | 共有コア | 除外 PE |
|---|---:|---:|---:|---:|---:|
| fabfilter | 6764 | 25 | 43 | 0 | 48 |
| kickstart-2 | 5 | 1 | 1 | 0 | 1 |
| aom | 214 | 34 | 34 | 0 | 69 |
| u-he | 7148 | 8 | 18 | 0 | 35 |

登録対象の全宛先・サイズ・ハッシュは [`inputs/external-plugins.tsv`](../../inputs/external-plugins.tsv) の追記分。次の一覧はそれ以外の PE を列挙する（プラグイン名の集合を使ったパスの省略表記）。全 4 件の外側のセットアップローダーは PE32 / x86 であり、この同梱一覧には含めていない。

### FabFilter Total Bundle_1797102848.exe

- 登録: §3 の表に 25 製品の VST3 と全 43 個の VST2 ファイル名を記載。Mono・SC の別名も配布単位で登録。
- 除外 AAX（PE32+ / x86-64、25 件）: `cf/Avid/Audio/Plug-Ins/<提供元>/<名>.aaxplugin/Contents/x64/<名>.aaxplugin` の <名> は `FabFilter Micro`、`FabFilter One`、`FabFilter Pro-C 3`、`FabFilter Pro-DS`、`FabFilter Pro-G`、`FabFilter Pro-L 2`、`FabFilter Pro-MB`、`FabFilter Pro-Q 4`、`FabFilter Pro-R 2`、`FabFilter Saturn 2`、`FabFilter Simplon`、`FabFilter Timeless 3`、`FabFilter Twin 3`、`FabFilter Volcano 3`、`FabFilter Pro-C 2`、`FabFilter Pro-C`、`FabFilter Pro-L`、`FabFilter Pro-Q 2`、`FabFilter Pro-Q 3`、`FabFilter Pro-Q`、`FabFilter Pro-R`、`FabFilter Saturn`、`FabFilter Timeless 2`、`FabFilter Twin 2`、`FabFilter Volcano 2`。AAX は対象形式外。
- 除外 CLAP（PE32+ / x86-64、23 件）: `cf/CLAP/<名>.clap` の <名> は `FabFilter Micro`、`FabFilter One`、`FabFilter Pro-C 3`、`FabFilter Pro-DS`、`FabFilter Pro-G`、`FabFilter Pro-L 2`、`FabFilter Pro-MB`、`FabFilter Pro-Q 4`、`FabFilter Pro-R 2`、`FabFilter Saturn 2`、`FabFilter Simplon`、`FabFilter Timeless 3`、`FabFilter Twin 3`、`FabFilter Volcano 3`、`FabFilter Pro-C 2`、`FabFilter Pro-L`、`FabFilter Pro-Q 2`、`FabFilter Pro-Q 3`、`FabFilter Pro-R`、`FabFilter Saturn`、`FabFilter Timeless 2`、`FabFilter Twin 2`、`FabFilter Volcano 2`。CLAP は対象形式外。

### Kickstart 2.0.6 Setup.exe

- 登録: Kickstart 2 の VST3 と VST2。内容は別の PE。
- 除外 AAX（PE32+ / x86-64、1 件）: `code$GetAAXDir_64/<名>.aaxplugin/Contents/x64/<名>.aaxplugin` の <名> は `Kickstart 2`。AAX は対象形式外。

### A.O.M. Total Bundle v1.18.10.exe

- 登録: §3 の表にある 17 製品。各製品に VST3 / VST2 の両方があり、各形式に AVX2 と非 AVX2 の 2 ビルドがある。AAX・CLAP もそれぞれ同じ 17 製品・2 ビルド。
- 除外 AAX（PE32+ / x86-64、34 件）: `cf/Avid/Audio/Plug-Ins/<提供元>/<名>.aaxplugin/Contents/x64/<名>.aaxplugin` の <名> は §3 の表の全 17 製品（各 2 ビルド）。AAX は対象形式外。
- 除外 CLAP（PE32+ / x86-64、34 件）: `cf/CLAP/<提供元>/<名>.clap` の <名> は §3 の表の全 17 製品（各 2 ビルド）。CLAP は対象形式外。
- 除外補助 PE: `tmp/cputest.dll`（PE32 / x86、70144 B、import: `kernel32.dll`）。セットアップの CPU 検査用 DLL であり、プラグインの import 先ではない。

### u-he All Effects 2019.3 CE.exe（未照合）

- 注記: 下の一覧と §3 の u-he 表は前回作業の記録で、この変更では再計測していない。パスワードが無いため、登録行は実インストーラで照合できていない。
- 登録: §3 の表に 8 VST3 と 18 VST2 のファイル名を記載。Uhbik と Filterscape は複数のプラグインを 1 PE に含む。VST2 ではファイル名で個別プラグインが配布される。
- 除外 AAX（PE32+ / x86-64、8 件）: `cf/Avid/Audio/Plug-Ins/<提供元>/<名>.aaxplugin/Contents/x64/<名>.aaxplugin` の <名> は `Uhbik`、`ColourCopy`、`Filterscape`、`MFM2`、`Presswerk`、`Satin`、`Protoverb`、`Twangstrom`。AAX は対象形式外。
- 除外 32-bit VST3（PE32 / x86、8 件）: `cf32/VST3/<提供元>/` 配下の `Uhbik.vst3`、`ColourCopy.vst3`、`Filterscape.vst3`、`MFM2.vst3`、`Presswerk.vst3`、`Satin.vst3`、`Protoverb.vst3`、`Twangstrom.vst3`。
- 除外 32-bit VST2（PE32 / x86、18 件）: `code$GetDir$0/<提供元>/` 配下の `Uhbik-F.dll`、`Uhbik-A.dll`、`Uhbik-D.dll`、`Uhbik-G.dll`、`Uhbik-P.dll`、`Uhbik-Q.dll`、`Uhbik-S.dll`、`Uhbik-T.dll`、`Runciter.dll`、`ColourCopy.dll`、`Filterscape.dll`、`FilterscapeVA.dll`、`FilterscapeQ6.dll`、`MFM2.dll`、`Presswerk.dll`、`Satin.dll`、`Protoverb.dll`、`Twangstrom.dll`。
- 除外補助 PE: `tmp/SetACL.exe`（PE32 / x86、454056 B、import: `secur32.dll`、`version.dll`、`activeds.dll`、`kernel32.dll`、`user32.dll`、`advapi32.dll`、`ole32.dll`、`oleaut32.dll`、`netapi32.dll`、`mpr.dll`）。セットアップのアクセス権設定用 EXE であり、プラグインの import 先ではない。

## 3. 分類と測定結果

- 登録行はすべて PE32+（Optional Header `0x20b`、Machine `0x8664`）。`ss-pe pe-info` でアーキテクチャ、`SizeOfImage` とセクションを確認し、`ss-pe pe-exports` で VST3 の `GetPluginFactory`、VST2 の `VSTPluginMain` を確認した。FabFilter の形式間で SHA-256 が同じ場合は、形式を判別できるエクスポートを同じ PE が持つ。形式別に別の共有コアが必要という意味ではない。
- 分類は配布製品の機能と同梱名に基づく。たとえば A.O.M. Kujaku の VST3 には `Fx|Reverb`、Track Symbiosis には `Fx|Dynamics`、u-he Uhbik には `Fx|u-he` があり、Filterscape の VST3 には `Fx|u-he` と `Instrument|u-he` の両方がある。FabFilter One・Twin 2・Twin 3 はシンセ。FilterscapeVA もシンセで、Filterscape と FilterscapeQ6 はエフェクト。設定を切り替えて動作を確かめたわけではない。
- AVX 欄は `objdump -d -M intel` の mnemonic のうち `v` から始まるものの種類数（実行頻度ではない）。`ss-wasmgen FILE /dev/null --pdata --census` の `functions_ok / functions_total` を記載した。元の ImageBase が 4 GiB を超える PE は、`ss-pe rebase FILE 0x10000000 OUT` で作業用コピーだけを再配置して census を実施した。TSV の SHA-256 は展開時の元ファイル。
- 同一ハッシュの配布エントリは census と AVX をまとめた。**103 種類の PE** すべてで `--pdata` 付きの census が完走した。見込みは既存の所見と同じ目安で、100 kB 未満かつ AVX 0 種を易、census 30% 以上を中、それ以外を難とした。製品で動作することを保証する値ではない。

### fabfilter

| VST3 ファイル | VST2 ファイル | 分類 | census / AVX / import | 見込み |
|---|---|---|---|---|
| `FabFilter Micro.vst3` | `FabFilter Micro (Mono).dll`、`FabFilter Micro.dll` | Effect | 843/3912 · 79 · I1 | 難 |
| `FabFilter One.vst3` | `FabFilter One.dll` | Generator | 848/3865 · 80 · I1 | 難 |
| `FabFilter Pro-C 3.vst3` | `FabFilter Pro-C 3 (Mono).dll`、`FabFilter Pro-C 3.dll` | Effect | 1119/6171 · 83 · I1 | 難 |
| `FabFilter Pro-DS.vst3` | `FabFilter Pro-DS (Mono).dll`、`FabFilter Pro-DS.dll` | Effect | 982/4980 · 82 · I1 | 難 |
| `FabFilter Pro-G.vst3` | `FabFilter Pro-G (Mono).dll`、`FabFilter Pro-G.dll` | Effect | 1033/5474 · 82 · I1 | 難 |
| `FabFilter Pro-L 2.vst3` | `FabFilter Pro-L 2.dll` | Effect | 962/5031 · 81 · I1 | 難 |
| `FabFilter Pro-MB.vst3` | `FabFilter Pro-MB (Mono).dll`、`FabFilter Pro-MB.dll` | Effect | 960/4689 · 81 · I1 | 難 |
| `FabFilter Pro-Q 4.vst3` | `FabFilter Pro-Q 4.dll` | Effect | 1173/6438 · 83 · I1 | 難 |
| `FabFilter Pro-R 2.vst3` | `FabFilter Pro-R 2.dll` | Effect | 1056/5836 · 82 · I1 | 難 |
| `FabFilter Saturn 2.vst3` | `FabFilter Saturn 2.dll` | Effect | 1096/6103 · 84 · I1 | 難 |
| `FabFilter Simplon.vst3` | `FabFilter Simplon.dll` | Effect | 855/3997 · 79 · I1 | 難 |
| `FabFilter Timeless 3.vst3` | `FabFilter Timeless 3.dll` | Effect | 1151/6518 · 81 · I1 | 難 |
| `FabFilter Twin 3.vst3` | `FabFilter Twin 3.dll` | Generator | 1207/7234 · 82 · I1 | 難 |
| `FabFilter Volcano 3.vst3` | `FabFilter Volcano 3.dll` | Effect | 1081/6016 · 80 · I1 | 難 |
| `FabFilter Pro-C.vst3` | `FabFilter Pro-C (Mono SC).dll`、`FabFilter Pro-C (Mono).dll`、`FabFilter Pro-C (SC).dll`、`FabFilter Pro-C.dll` | Effect | 897/4388 · 0 · I2 | 難 |
| `FabFilter Pro-C 2.vst3` | `FabFilter Pro-C 2 (Mono).dll`、`FabFilter Pro-C 2.dll` | Effect | 950/4830 · 83 · I1 | 難 |
| `FabFilter Pro-L.vst3` | `FabFilter Pro-L (Mono).dll`、`FabFilter Pro-L.dll` | Effect | 941/4781 · 81 · I1 | 難 |
| `FabFilter Pro-Q.vst3` | `FabFilter Pro-Q (Mono).dll`、`FabFilter Pro-Q.dll` | Effect | 922/4585 · 0 · I2 | 難 |
| `FabFilter Pro-Q 2.vst3` | `FabFilter Pro-Q 2 (Mono).dll`、`FabFilter Pro-Q 2.dll` | Effect | 968/4733 · 83 · I1 | 難 |
| `FabFilter Pro-Q 3.vst3` | `FabFilter Pro-Q 3.dll` | Effect | 1026/5099 · 81 · I1 | 難 |
| `FabFilter Pro-R.vst3` | `FabFilter Pro-R (Mono).dll`、`FabFilter Pro-R.dll` | Effect | 937/4641 · 83 · I1 | 難 |
| `FabFilter Saturn.vst3` | `FabFilter Saturn (Mono).dll`、`FabFilter Saturn.dll` | Effect | 983/5243 · 81 · I1 | 難 |
| `FabFilter Timeless 2.vst3` | `FabFilter Timeless 2 (SC).dll`、`FabFilter Timeless 2.dll` | Effect | 940/4963 · 82 · I1 | 難 |
| `FabFilter Twin 2.vst3` | `FabFilter Twin 2.dll` | Generator | 962/5186 · 80 · I1 | 難 |
| `FabFilter Volcano 2.vst3` | `FabFilter Volcano 2 (Mono SC).dll`、`FabFilter Volcano 2 (Mono).dll`、`FabFilter Volcano 2 (SC).dll`、`FabFilter Volcano 2.dll` | Effect | 933/4963 · 82 · I1 | 難 |

### kickstart-2

| VST3 ファイル | VST2 ファイル | 分類 | census / AVX / import | 見込み |
|---|---|---|---|---|
| — | `Kickstart 2.dll` | Effect | 1797/12003 · 84 · I3 | 難 |
| `Kickstart 2.vst3` | — | Effect | 1902/12280 · 84 · I3 | 難 |

### aom

全製品 Effect、全 68 PE とも見込みは中。数値は `functions_ok/total · AVX 種類数 · import プロファイル`。

| 製品（VST3 `.vst3` / VST2 `.dll` のベース名） | VST3 非 AVX2 | VST2 非 AVX2 | VST3 AVX2 | VST2 AVX2 |
|---|---|---|---|---|
| `Cyclic_Panner` | 2351/3426 · 45 · I4 | 2245/3282 · 45 · I4 | 1564/3426 · 117 · I4 | 1433/3284 · 116 · I4 |
| `DeSibilizer` | 2441/3638 · 31 · I4 | 2332/3491 · 28 · I4 | 1622/3641 · 128 · I4 | 1489/3496 · 128 · I4 |
| `DeSibilizer_LL` | 2433/3621 · 30 · I4 | 2324/3474 · 28 · I4 | 1615/3624 · 128 · I4 | 1482/3479 · 129 · I4 |
| `Invisible_Limiter` | 2307/3288 · 45 · I4 | 2200/3142 · 43 · I4 | 1579/3287 · 119 · I4 | 1447/3143 · 119 · I4 |
| `Invisible_Limiter_G2` | 2722/4003 · 46 · I4 | 2607/3848 · 45 · I4 | 1784/4001 · 116 · I4 | 1647/3848 · 116 · I4 |
| `Invisible_Limiter_G3` | 2610/3823 · 48 · I4 | 2501/3675 · 44 · I4 | 1719/3828 · 116 · I4 | 1589/3682 · 114 · I4 |
| `Invisible_Limiter_LL` | 2307/3288 · 45 · I4 | 2200/3142 · 43 · I4 | 1579/3287 · 120 · I4 | 1447/3143 · 119 · I4 |
| `Kujaku` | 2554/3984 · 32 · I4 | 2441/3834 · 29 · I4 | 1694/3970 · 135 · I4 | 1562/3822 · 133 · I4 |
| `Nu_Compressor` | 3344/5382 · 48 · I4 | 3227/5223 · 47 · I4 | 2231/5390 · 122 · I4 | 2098/5240 · 122 · I4 |
| `Sakura_Dither` | 2406/3480 · 32 · I4 | 2304/3340 · 30 · I4 | 1622/3480 · 113 · I4 | 1490/3342 · 112 · I4 |
| `Stereo_Imager_D` | 2213/3142 · 29 · I4 | 2105/2996 · 27 · I4 | 1508/3144 · 120 · I4 | 1375/3001 · 120 · I4 |
| `Tau_Compressor_Plus` | 2366/3433 · 29 · I4 | 2263/3291 · 28 · I4 | 1574/3432 · 113 · I4 | 1442/3292 · 112 · I4 |
| `Track_Symbiosis` | 2339/3525 · 30 · I4 | 2236/3384 · 29 · I4 | 1598/3509 · 128 · I4 | 1465/3370 · 129 · I4 |
| `tranQuilizr` | 2666/3968 · 47 · I4 | 2555/3818 · 44 · I4 | 1752/3967 · 131 · I4 | 1620/3819 · 132 · I4 |
| `tranQuilizr_G2` | 2562/3980 · 47 · I4 | 2457/3835 · 45 · I4 | 1684/3980 · 133 · I4 | 1551/3837 · 131 · I4 |
| `Triple_Fader` | 2371/3440 · 44 · I4 | 2271/3300 · 44 · I4 | 1598/3441 · 113 · I4 | 1465/3303 · 115 · I4 |
| `Wave_Shredder` | 2343/3402 · 29 · I4 | 2236/3257 · 28 · I4 | 1558/3402 · 111 · I4 | 1426/3259 · 110 · I4 |

### u-he（未照合。以下は前回作業の記録で、この変更では再現していない）

| VST3 ファイル | VST2 ファイル | 分類 | census / AVX / import | 見込み |
|---|---|---|---|---|
| `Uhbik(x64).vst3` | `Uhbik-F.dll`、`Uhbik-A.dll`、`Uhbik-D.dll`、`Uhbik-G.dll`、`Uhbik-P.dll`、`Uhbik-Q.dll`、`Uhbik-S.dll`、`Uhbik-T.dll`、`Runciter.dll` | Effect | 2195/7621 · 3 · I5 | 難 |
| `ColourCopy(x64).vst3` | `ColourCopy.dll` | Effect | 4040/15133 · 79 · I6 | 難 |
| `Filterscape(x64).vst3` | `Filterscape.dll`、`FilterscapeVA.dll`、`FilterscapeQ6.dll` | Effect / Generator（FilterscapeVA と VST3） | 2176/7559 · 1 · I5 | 難 |
| `MFM2(x64).vst3` | `MFM2.dll` | Effect | 2172/7456 · 0 · I5 | 難 |
| `Presswerk(x64).vst3` | `Presswerk.dll` | Effect | 4023/15256 · 78 · I6 | 難 |
| `Satin(x64).vst3` | `Satin.dll` | Effect | 3937/14741 · 78 · I6 | 難 |
| `Protoverb(x64).vst3` | `Protoverb.dll` | Effect | 2519/9473 · 0 · I6 | 難 |
| `Twangstrom(x64).vst3` | `Twangstrom.dll` | Effect | 4055/15331 · 78 · I6 | 難 |

## 4. import DLL と共有コア

`pe.mjs` の通常 import テーブルを計測した。TSV 第 7 列に各 PE の import を原順で記載し、以下では DLL の集合ごとにまとめた。u-he の行は未照合のため、この節の計測からは除く。FabFilter・Kickstart 2・A.O.M. の PE では、同梱 PE のファイル名に一致する DLL import はなく、追加の共通コア PE も見つからなかった。Windows API・ランタイムへの依存は残る。動的ロードやデータファイルへの依存をこの調査だけで否定はできない。

- **I1**: `advapi32.dll`、`comdlg32.dll`、`dwmapi.dll`、`gdi32.dll`、`iphlpapi.dll`、`kernel32.dll`、`ole32.dll`、`opengl32.dll`、`shell32.dll`、`user32.dll`、`version.dll`、`wininet.dll`、`winmm.dll`
- **I2**: `advapi32.dll`、`comdlg32.dll`、`gdi32.dll`、`kernel32.dll`、`ole32.dll`、`opengl32.dll`、`shell32.dll`、`user32.dll`、`version.dll`、`winmm.dll`
- **I3**: `advapi32.dll`、`comdlg32.dll`、`dxgi.dll`、`gdi32.dll`、`imm32.dll`、`kernel32.dll`、`ole32.dll`、`oleaut32.dll`、`opengl32.dll`、`shell32.dll`、`shlwapi.dll`、`user32.dll`、`wininet.dll`、`winmm.dll`
- **I4**: `advapi32.dll`、`api-ms-win-core-winrt-error-l1-1-1.dll`、`api-ms-win-crt-convert-l1-1-0.dll`、`api-ms-win-crt-filesystem-l1-1-0.dll`、`api-ms-win-crt-heap-l1-1-0.dll`、`api-ms-win-crt-locale-l1-1-0.dll`、`api-ms-win-crt-math-l1-1-0.dll`、`api-ms-win-crt-runtime-l1-1-0.dll`、`api-ms-win-crt-stdio-l1-1-0.dll`、`api-ms-win-crt-string-l1-1-0.dll`、`api-ms-win-crt-time-l1-1-0.dll`、`comdlg32.dll`、`d2d1.dll`、`d3d11.dll`、`dbghelp.dll`、`dwrite.dll`、`kernel32.dll`、`msvcp140.dll`、`ntdll.dll`、`ole32.dll`、`oleaut32.dll`、`shell32.dll`、`user32.dll`、`vcruntime140.dll`、`vcruntime140_1.dll`、`ws2_32.dll`
- **I5**: `gdi32.dll`、`kernel32.dll`、`ole32.dll`、`shell32.dll`、`user32.dll`
- **I6**: `gdi32.dll`、`kernel32.dll`、`ole32.dll`、`shell32.dll`、`user32.dll`、`wsock32.dll`

## 5. 後続の統合順序

recommend: A.O.M. の非 AVX2 VST3 から着手（最初は Stereo Imager D、次に Invisible Limiter と Wave Shredder）。続いて FabFilter の小さな VST3（One、Micro）、その後に Kickstart 2 と FabFilter の大型製品を扱う。u-he の 4 件は、照合手順が決まるまで統合対象に含めない。人間の判断が要る（未決）: (a) パスワードを CI の秘匿値として供給し、u-he の 26 行を実インストーラで照合する、または (b) 受け入れ条件から u-he を外し、その 26 行を `inputs/external-plugins.tsv` から削除する。この PR は、どちらが決まるまでも受け入れ条件を満たす状態を保つ。各製品を 1 件の M タスクに分け、同じ PE の別名・CPU 別ビルドは別製品として数えない。依存 DLL、VST3 ホスト、実行時データ、オーディオ/UI は個別統合時に検証する。
