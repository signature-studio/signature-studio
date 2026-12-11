# 外部プラグイン 5 件のインストーラ展開と PE 解析（2026-12、Issue #1805）

判定: 新規 11 PE のうち 7 件は、列 8（AVX 系の種類数）と列 9（lift の見込み）を計測値で記入しました。Sylenth1 本体 2 件（VST3・VST2）は、保護（圧縮）されたイメージのため計測値を採らず、列 8・9 を `-` としました（§5・§7 規則 3）。Sylenth1 ローダー 2 件は、列 8 を計測値（0）、列 9 を `-` としました（§7）。Sylenth1 本体の実コードを計測するには保護の解除が要り、これは PM が別 Issue として扱う範囲です（§9 の 1）。

## 1. 結果の要約

- 照合: 5 件のインストーラは、大きさと SHA-256 が `ci/artifacts.lock` と一致しました。`*.meta.txt` は 7 件（既存の Fresh Air・GClip を含む）すべて `lock-verified: true` です（§3）。
- 展開: 5 件すべてを展開しました。インストーラと PE は実行していません（展開と静的解析のみ）。
- 計測: 11 PE のうち 7 件で、列 8（objdump による AVX 系 mnemonic の種類数）と列 9（census に基づく lift の見込み）を計測しました。Sylenth1 ローダー 2 件は列 8 だけを計測し、列 9 は `-` です。Sylenth1 本体 2 件は列 8・9 とも `-` です（§5・§7）。
- 登録: 既存の 102 行は変えていません。新規 11 行を末尾に追記しました（§4）。
- 分類: 確定は 3 件（MAIM VST3・Valhalla Room VST3・SublabXL VST3）、高は 1 件（SublabXL VST2）、中は 4 件（Valhalla Room VST2・Massive XL VST3・Sylenth1 本体 VST3・VST2）です（§6）。
- Sylenth1 の zip には AAX 版も含まれます。Issue の対象は VST3・VST2 のため、AAX は計測していません。
- Massive XL のインストーラに VST2 は含まれません（§2.1）。

この版の変更点（2 回目の差し戻し対応）: Valhalla Room の PE 6 件目（`tmp/SKIN.CJSTYLES`、32 ビット）を §2.2 の表に加え、件数の内訳を書きました。Massive XL の補助 DLL 4 件について、展開後のパス・種別・除外の根拠を §2.1 に書きました。Valhalla Room のインストーラの版を Inno Setup 5.5.7 (u) に訂正しました（§9 の 3）。`7z` が開けない Valhalla Room は innoextract 1.9 で展開し直し、TSV の VST3・VST2 の SHA-256 と一致することを確かめました（§2）。AVX 系の件数など保護イメージの参考値は、§5 から削除しました。

## 2. 方法と再現手順

作業場所は git 追跡外の `.tmp-ext-1805/`（`.gitignore` の `.tmp-*`）でした。作業後に削除し、現在は残っていません。

展開（インストーラは実行しない）:
- Valhalla Room・SublabXL: `innoextract -e -s -d DIR INSTALLER`（innoextract 1.9）。Valhalla Room は Inno Setup 5.5.7 (u) で、7-Zip 26.00 は `7z l` で開けませんでした（「Cannot open the file as archive」）。SublabXL は Inno Setup 6.1.0 (u) です。
- MAIM: 上流 master から自前ビルドした innoextract 1.10-dev（Inno Setup 6.4.0.1 の入力は 1.9 では読めない。§2.3）
- Sylenth1: `unzip -o "Sylenth1 v3.075.zip" -d DIR`（本体 2 件と `Sylenth1PT.xml` だけを使う）
- Massive XL: `7z x -y -oDIR "Massive XL 2.0.1 Setup PC.exe" "data/OFFLINE/A21B94E7/8BE99FC5/Massive XL.vst3" "data/OFFLINE/4F336C26/7D862079/onnxruntime.dll"`（必要な 2 件だけ）

計測（PE ごと）:
- 大きさ・SHA-256: `stat -c %s`・`sha256sum`
- SizeOfImage・セクション・import DLL・エクスポート: `lift/target/release/ss-pe pe-info` と `pe-exports`。同名の DLL は初出の 1 回だけ数えます。
- AVX 系の件数（列 8）: `objdump -d -M intel FILE` の出力から、mnemonic の先頭が `v` のものの種類数を数えます（`awk -F'\t' 'NF>=3 {split($3,a," "); print a[1]}'` のあと `grep '^v' | sort -u | wc -l`）。
- census（列 9 の根拠）: `ss-pe rebase FILE 0x10000000 OUT` のあと `ss-wasmgen OUT /dev/null --pdata --census` を実行し、`functions_ok` と `entries`（または `functions_total`）を使います。`.reloc` が無い PE（ローダー）は、作業用の複製で PE32+ の ImageBase だけを 0x10000000 に書き換えてから census にかけました（再配置はしていない）。
- Sylenth1 本体 2 件だけは、`--pdata` 付きでは `.pdata` の生データが無いため終了コード 101 で止まります。そこで `--pdata` を外して census を実行しました（§5。この値は TSV に採りません）。`entries` は既定の入口集合です。他の PE の母集団（`--pdata` 付き）とは同じではないため、比率を直接比べてはいけません。

`ss-pe` と `ss-wasmgen` は `lift/target/release/` の既存バイナリです（再ビルドしていません）。

### 2.1 Massive XL インストーラ内の PE 一覧

`7z l -slt "Massive XL 2.0.1 Setup PC.exe"` の一覧です（展開も実行もしていません）。エントリは 1,187 件です。

| インストーラ内のパス | 大きさ（B） | 扱い |
|---|---|---|
| `data/OFFLINE/A21B94E7/8BE99FC5/Massive XL.vst3` | 92,751,856 | VST3。計測済み（§4） |
| `data/OFFLINE/28F285E7/A7665547/Massive XL.aaxplugin` | 92,755,888 | AAX。対象外（VST3・VST2 のみ） |
| `data/OFFLINE/4F336C26/7D862079/onnxruntime.dll` | 13,675,504 | 共有コア。計測済み（§4） |
| `Massive XL Setup PC.exe` | 4,590,155 | 入れ子のインストーラ。計測しない |
| `data/OFFLINE/NIInstallAction.dll/NIInstallAction.dll`（展開後のパス） | 4,036,608 | PE32（x86）。インストーラの処理用 DLL。import に `MSVCP90.dll`・`MSVCR90.dll`。対象外（計測しない） |
| `data/mMSI.dll/mMSIExec.dll` | 433,152 | PE32（x86）。MSI 処理用の DLL。import に `msi.dll`。対象外（計測しない） |
| `data/mIDEFunc.dll/mEXEFunc.dll`（同じ内容が `data/OFFLINE/` と `data/Massive XL Uninstall/` にもある） | 101,888 | PE32（x86）。アンインストール補助。SHA-256 は 3 箇所とも `a3d8bc6a…`。対象外（計測しない） |
| `data/File Dialog IDE-PlugIn.dll/File Dialog EXE-PlugIn.dll` | 20,592 | PE32（x86）。import に `CRTDLL.dll`・`COMDLG32.dll`。対象外（計測しない） |

- VST2 は一覧に 0 件です（`vst2` を含むエントリは無し）。
- `A/B` の形の行は、7z の表示です。`7z x` で `-ir!` の指定により 6 ファイルを展開しました。展開後は、`A` という名前のディレクトリの下に `B` というファイルがあります。
- 補助 DLL（6 ファイル。4 種類）を除外した根拠: (a) いずれも PE32 の x86（32 ビット）で、TSV の対象である 64-bit の VST3・VST2・共有コアではありません。(b) 名前は Massive XL VST3 の import DLL（TSV 列 7、64 件）に現れません。VST3 は `MSVCP140` 系を import し、補助 DLL は VS 2008 の `MSVCP90`・`MSVCR90`、または古い C ランタイムの `CRTDLL.dll` を使います。`dbghelp.dll` は VST3 と `NIInstallAction.dll` の両方が import しますが、一般的なデバッグ用 DLL で、関係の根拠にはしません。
- 入れ子の `Massive XL Setup PC.exe` の中身は展開していません。

### 2.2 MAIM・Valhalla Room・SublabXL のインストーラ内の PE 一覧

3 件のインストーラを展開し、全ファイルのうち先頭 2 バイトが `MZ` のものを PE として列挙しました（種別は `file -b` で確認）。Valhalla Room は 217 件、SublabXL は 351 件を展開しました。MAIM の 4 件は innoextract 1.10-dev で展開しました（§2.3）。

| インストーラ | インストーラ内のパス | 大きさ（B） | 種別 | 扱い |
|---|---|---|---|---|
| MAIM | `commoncf64/VST3/Maim.vst3/Contents/x86_64-win/Maim.vst3` | 8,948,224 | PE32+（x86-64）VST3 | TSV に登録（Effect。§6） |
| Valhalla Room | `code$GetDir$VST3x64/ValhallaRoom.vst3` | 4,051,456 | PE32+（x86-64）VST3 | TSV に登録（Effect。§6） |
| Valhalla Room | `code$GetDir$VST2x64/ValhallaRoom_x64.dll` | 3,869,696 | PE32+（x86-64）VST2 | TSV に登録（Effect。§6） |
| Valhalla Room | `code$GetDir$AAXx64/ValhallaRoom.aaxplugin/Contents/x64/ValhallaRoom.aaxplugin` | 3,530,752 | PE32+（x86-64）AAX | 対象外（VST3・VST2 のみ） |
| Valhalla Room | `tmp/ISSKINU.DLL`・`tmp/R2RINNO.DLL` | 365,568・4,096 | PE32（x86）。インストーラの補助 DLL | 対象外 |
| Valhalla Room | `tmp/SKIN.CJSTYLES` | 832,512 | PE32（x86）の DLL。コード（SizeOfCode 0）も import 表も無い資源専用の DLL で、インストーラの `tmp/` にある | 対象外（32 ビットで、プラグインでも共有コアでもない） |
| SublabXL | `code$GetVST3_64Dir/SubLabXL.vst3` | 68,775,936 | PE32+（x86-64）VST3 | TSV に登録（Generator。§6） |
| SublabXL | `code$GetVST2_64Dir/SubLabXL.dll` | 68,637,184 | PE32+（x86-64）VST2 | TSV に登録（Generator。§6） |
| SublabXL | `code$GetAAXDir/SubLabXL.aaxplugin/Contents/x64/SubLabXL.aaxplugin` | 68,749,576 | PE32+（x86-64）AAX | 対象外（VST3・VST2 のみ） |
| SublabXL | `app/SubLabXL.exe` | 68,703,744 | PE32+（x86-64）GUI の単体アプリ | 対象外（プラグインではない） |

- PE の数: MAIM は全 4 件中 1 件、Valhalla Room は全 217 件中 6 件、SublabXL は全 351 件中 4 件です。Valhalla Room の 6 件は、64-bit の VST3・VST2・AAX（3 件）と、32 ビットの DLL・資源（3 件。`ISSKINU.DLL`・`R2RINNO.DLL`・`SKIN.CJSTYLES`）です。残りは PE ではない素材や設定ファイルです。
- 共有コア（プラグインが読み込む DLL）の候補は、この 3 件にはありません。

### 2.3 innoextract の版と再現条件

| 版 | 入手元と手順 | 使った対象 | 取得物の sha256 |
|---|---|---|---|
| 1.9 | Ubuntu のパッケージ `innoextract_1.9-3_amd64v3.deb` を `apt-get download` で取得し、`dpkg-deb -x` で作業用ディレクトリへ展開した（システムへのインストールはしていない）。依存の Boost 1.90.0（filesystem・iostreams・program_options）も同じ方法で展開し、`LD_LIBRARY_PATH` で参照した | Valhalla Room・SublabXL | deb: `5a3cca2a275ede7a11de4349f06f94b517b5a975073f705d315ebaff5a37e45a`（2 回目の展開で再取得し、同じ値を確認）。`innoextract --version` は `1.9` |
| 1.10-dev | 上流 master（コミット `6e9e34ed0876014fdb46e684103ef8c3605e382e`、2025-02-06、`VERSION` は `1.10-dev`）を `git clone --depth 1` で取得し、g++ 15.2.0 で自前ビルドした | MAIM（Inno Setup 6.4.0.1） | ビルド物: `3902d1ad322a6e62de3db34e05f8eb54777bfe82014d798e13d71261709dd1b3` |

1.10-dev の自前ビルドの条件（ビルド物のハッシュは固定していないため、同じハッシュにはならない可能性があります）:
- cmake は使わず、テンプレート `configure.hpp.in` と `release.cpp.in` の値を Linux・glibc 向けに手で入れて g++ でコンパイルした。
- 設定値を 0 にした項目: `DYNAMIC_UTIMENSAT`・`BSWAP_16`・`BSWAP_32`・`BSWAP_64`・`DECRYPTION`・`ICONV`・`WIN32_CONV`・`STD_CODECVT_UTF8_UTF16`。それ以外は 1。
- 除外したファイル: `util/windows.cpp`（Windows 専用）、`crypto/arc4.cpp`・`crypto/xchacha20.cpp`（復号専用）。暗号化されたインストーラは展開できません。今回の 3 件は暗号化されていませんでした。
- ライブラリ: liblzma 5.8.3、Boost 1.90.0、zlib。

非目標との関係（解釈）: Issue の非目標「ネットワークからの再取得を行わない」は、`ci/artifacts.lock` で照合した配布インストーラの再取得を指すと解釈しました。上の展開ツール（innoextract 1.9 の deb、1.10-dev の上流ソース、Boost）の取得は、インストーラを実行も再取得もしない道具の取得として、この禁止の対象外としました。1.10-dev のソース取得物とビルド物の SHA-256 は固定していません（上流の commit ハッシュで特定するのみ）。MAIM の値は、この自前ビルドによる 1 回の展開の結果です。この解釈は PM の確認事項です（§9 の 7）。TSV の値は、`ci/artifacts.lock` と一致するインストーラと、そこから展開した PE の計測値に基づきます。

## 3. インストーラの照合（`ci/artifacts.lock`・`*.meta.txt`）

| 名前 | 取り出し元 | 大きさ（B） | SHA-256 | `ci/artifacts.lock` と一致 | `lock-verified` | 展開手段 |
|---|---|---|---|---|---|---|
| MAIM | `Maim-1.1.1-Windows.exe` | 5,599,030 | d3498b897bfdf967c645b6e14ef981007eef27d57803b00545d049c6e78ab392 | 一致 | true | innoextract 1.10-dev |
| Valhalla Room | `Setup Valhalla Room v2.0.5.exe` | 13,327,528 | 86381ec59b26edb9478fdc1918762f43025f2726deedfcdfcf4aa60d175a7760 | 一致 | true | innoextract 1.9 |
| Sylenth1 | `Sylenth1 v3.075.zip` | 27,064,670 | de21dba040e7f1a633d2be555144676dfe7309c8e2a0854c2bb50d8618af2075 | 一致 | true | unzip |
| SublabXL | `SublabXL-Installer-v1.0.0.exe` | 178,692,876 | e04350867b84ae94ab8255cad325b3a909c490b49c3bb95672a877c5c6406372 | 一致 | true | innoextract 1.9 |
| Massive XL | `Massive XL 2.0.1 Setup PC.exe` | 1,898,139,072 | e0e8e03e5363ed1c5be6ad43abe9620a9487a1b2623b6f7bd229cd6d8aed4269 | 一致 | true | 7z（必要な 2 件だけ） |

- `*.meta.txt` の `lock-verified`: 新規 5 件（`maim.meta.txt`・`valhalla-room.meta.txt`・`sylenth1.meta.txt`・`sublabxl.meta.txt`・`massive-xl.meta.txt`）に加え、既存の `fresh-air.meta.txt`・`gclip.meta.txt` も `lock-verified: true` です（`grep -H lock-verified` で確認）。

## 4. 登録した PE と計測値（`inputs/external-plugins.tsv` の新規 11 行）

| PE | 形式 | 分類（確度） | 大きさ（B） | SizeOfImage（B） | AVX 系 | census（扱えた / 全） | lift の見込み（列 9） |
|---|---|---|---|---|---|---|---|
| MAIM | VST3 | Effect（確定。§6） | 8,948,224 | 9,285,632 | 137 | 1,677 / 10,749（15.6%） | 難 |
| Valhalla Room | VST3 | Effect（確定。§6） | 4,051,456 | 4,075,520 | 82 | 1,922 / 9,605（20.0%） | 難 |
| Valhalla Room | VST2 | Effect（中。§6） | 3,869,696 | 3,895,296 | 79 | 1,780 / 9,068（19.6%） | 難 |
| SublabXL | VST3 | Generator（確定。§6） | 68,775,936 | 68,833,280 | 5 | 5,785 / 17,430（33.2%） | 中 |
| SublabXL | VST2 | Generator（高。§6） | 68,637,184 | 68,694,016 | 3 | 5,446 / 16,995（32.0%） | 中 |
| Massive XL | VST3 | Generator（中。§6） | 92,751,856 | 104,914,944 | 301 | 44,244 / 144,358（30.6%） | 中 |
| onnxruntime（Massive XL 同梱の共有コア） | 共有コア DLL | 分類の対象外 | 13,675,504 | 14,069,760 | 167 | 3,954 / 21,122（18.7%） | 難 |
| Sylenth1 本体 | VST3 | Generator（中。§6） | 9,724,008 | 18,550,784 | `-`（保護。§5） | `-`（保護。§5） | `-`（保護。§5・§7） |
| Sylenth1 本体 | VST2 | Generator（中。§6） | 9,706,088 | 18,419,712 | `-`（保護。§5） | `-`（保護。§5） | `-`（保護。§5・§7） |
| Sylenth1 ローダー | VST3 | 分類なし（ローダー。§5） | 6,656 | 24,576 | 0 | 8 / 8 | `-`（§7） |
| Sylenth1 ローダー | VST2 | 分類なし（ローダー。§5） | 6,656 | 24,576 | 0 | 6 / 6 | `-`（§7） |

- import DLL（列 7）は TSV に書いています。Sylenth1 本体 2 件の import DLL は、どちらも 14 件です（同名の DLL は初出の 1 回だけ数えました）。
- AVX 系の `0`（ローダー）は、逆アセンブルした命令のうち `v` で始まるものが 0 件だった、という計測値です。
- census の列は、`ss-wasmgen --census` で扱えた件数 / 全件数（割合）です。
- 列 9 の易・中・難は §7 の規則による暫定値です。閾値は PM が未確定です（§9 の 4）。Sylenth1 本体とローダーの列 9 は `-` です（§7）。
- Massive XL VST3 の AVX 系 301 種類は、次の手順で計測しました（非実行。VST3 の 1 件だけを `7z x` で作業用に展開し、大きさ 92,751,856 B と SHA-256 が TSV と一致することを確かめてから計測し、計測後に削除）。

```
objdump -d -M intel "<展開した Massive XL.vst3>" | awk -F'\t' 'NF>=3 {split($3,a," "); print a[1]}' > mnem.txt
grep '^v' mnem.txt | sort -u | wc -l    # 出力: 301
```

命令行は 14,218,472 行、mnemonic の種類は全体で 844 です。onnxruntime の AVX 系 167 件も同じ方法で計測しました。

## 5. Sylenth1 本体（TSV では列 8・9 を `-` とした）

TSV では、Sylenth1 本体 2 件の列 8（AVX 系の件数）と列 9（lift の見込み）を `-` にしました（§7 規則 3）。以下の計測値は、保護イメージから得た参考値で、TSV には採りません。
- 列 8: 保護された `.upx2` の圧縮データを逆アセンブルした値で、本体が使う AVX 命令の数ではありません。機械語としての意味を持ちません。
- 列 9: census の比率は、保護が残るイメージの値です。保護を解いた後のコードの難しさを表しません。
- census が `--pdata` なしで完走したことは、規則 3 の例外理由になりません。

Sylenth1 本体の VST3・VST2 は、コードが保護されたイメージです（`.text`・`.rdata`・`.data`・`.pdata` の生データが 0 B）。PE は実行していません。PE ヘッダと生データを直接読んだ値と、保護イメージを逆アセンブル・census にかけた値です。

| 項目 | VST3 | VST2 |
|---|---|---|
| 大きさ（B） | 9,724,008 | 9,706,088 |
| SizeOfImage（B） | 18,550,784（0x11b1000） | 18,419,712（0x1191000） |
| SHA-256 | 43df78fb10151572977fe944e8985667d2a911bb1ea3b47f908d02ecb8cda5fc | d57829ed71e89d0123c46aee38b86b5583ddc7d76ec744d976c50f18cf9dc8ca |
| import DLL（列 7・14 件） | KERNEL32・USER32・GDI32・COMDLG32・ADVAPI32・SHELL32・ole32・OLEAUT32・WS2_32・SHLWAPI・WINMM・IMM32・WINTRUST・CRYPT32 | 同左 |
| エントリ RVA | 0xb489c0（`.upx2` の生データ位置 0x2dcdc0） | 0x8df50b（生データ位置 0x3e90b） |
| 参考: census（`--pdata` 付き） | 終了コード 101（`.pdata` の RVA に生データが無い） | 終了コード 101（同左） |
| 参考: census（`--pdata` なし） | entries 7,885・functions_ok 820（10.4%） | entries 7,681・functions_ok 823（10.7%） |

セクションの読み:
- `.text`・`.rdata`・`.data`・`.pdata`・`_RDATA`・`.upx0` の生データ（RawSize）は 0 B です。元のコードは PE ファイルの中に無く、実行時に展開されると見えます。
- `.upx1`: 生データ 0x1000 B のうち 98.6% がゼロです。IAT（VST3 は RVA 0x86c000、VST2 は RVA 0x851000）を含みますが、IAT の値は未充填です。
- `.upx2`: 生データは VST3 が 0x941600 B、VST2 が 0x93d000 B で、Shannon エントロピーは 7.89 bit/byte です（圧縮データまたは暗号化データと見なせる値）。
- `.reloc`: 生データ 0x200 B あります。
- エクスポート: VST3 は `ExitDll`・`InitDll`・`GetPluginFactory`、VST2 は `VSTPluginMain` です。どれも `.text` の内側にあり、参照先の機械語はファイル上に無いため読めません。
- 標準の UPX 形式の識別文字列（`UPX!`）は 2 件とも 0 件です（`grep -a -c`）。作業用コピーに `upx -l`（UPX 4.2.4、読み取りのみ）を実行したところ、どちらも `NotPackedException: not packed by UPX` でした。標準の展開器では扱えない形式です。

参考値の読み方:
- AVX 系の件数と逆アセンブル命令数は記録しません。対象は保護イメージの `.upx2` の圧縮データ（またはそれに類するバイト列）で、機械語としての意味を持たず、本体のコードが使う AVX 命令の数ではないからです（列 8 は `-`）。
- `--pdata` 付きの `ss-wasmgen` は、`.pdata` に生データが無いため終了コード 101 で止まります（VST3: `pdata: RVA 0x38af8c has no backing bytes in the file`、VST2: `pdata: RVA 0x36d520 ...`）。
- `--pdata` を外すと完走し、既定の入口集合（`entries`）を読みます。VST3 は 7,885 件のうち 820 件、VST2 は 7,681 件のうち 823 件を扱えました。この比率は、保護イメージの生データを読んだ結果です。他の PE の census（`--pdata` 付き）とは母集団が違うため、直接比べられません。

保護の解除は行っていません（§8）。`.upx2` のデータは圧縮または暗号化された状態のまま扱い、コード部の中身は読んでいません。

ローダー（zip の `Sylenth1.vst3`・6,656 B）は本体の代理 DLL で、読み込んだ本体へ実行時にバイト列を書き込む構造です。このため、本体のファイル単独では実行時のコードを得られません。本体の `.rsrc`（0x566 B）は manifest だけで、VERSIONINFO（製品説明・ファイル種別）はありません。

AAX 本体（`Sylenth1.aaxplugin`）も、同じ方式で保護されているように見えます。AAX は今回の対象外のため、解析していません。

## 6. 分類（Effect か Generator か）

| PE | 根拠 | 分類 | 確度 |
|---|---|---|---|
| MAIM VST3 | 同梱の `moduleinfo.json` の `Audio Module Class` の `Sub Categories` が `["Fx"]` | Effect | 確定 |
| Valhalla Room VST3 | クラス登録コードで、サブカテゴリ `Fx\|Reverb` を書き込む（VA 0x180111e1f で参照）。§6.2 | Effect | 確定 |
| Valhalla Room VST2 | AEffect の flags に `effFlagsIsSynth`（0x100）を立てる書き込みが無い。マジック値の書き込みは 1 箇所（VA 0x18000392a）。§6.1 | Effect | 中 |
| SublabXL VST3 | クラス登録コードで、サブカテゴリ `Instrument\|Synth` を書き込む（VA 0x180288725 で参照）。§6.2 | Generator | 確定 |
| SublabXL VST2 | flags に `or eax,0x120`（`effFlagsIsSynth` 0x100 と `effFlagsProgramChunks` 0x20）を書き込む（VA 0x18002d9c9）。§6.1 | Generator | 高 |
| Massive XL VST3 | クラス情報を組み立てる関数（VA 0x18000e2c0）の第 7 引数（[rsp+0x30]）が `Instrument\|Synth`（VA 0x18000c7f1 で参照）。§6.2 | Generator | 中（引数の対応は値からの推定を含む） |
| Sylenth1 本体 VST3 | zip 内の `Sylenth1PT.xml`（PE の外の平文）のパラメータ構成が、シンセサイザーの配置（§6.3） | Generator | 中（PE 側の根拠は保護のため読めない） |
| Sylenth1 本体 VST2 | 同上。同じ製品・同じ版の VST2 として扱う（§6.3） | Generator | 中 |
| Sylenth1 ローダー VST3・VST2 | 分類の文字列は無い（ローダー） | 分類なし | - |
| onnxruntime | 共有コア DLL | 分類の対象外 | - |

### 6.1 VST2 の分類（AEffect の flags 解析）

VST2 の AEffect は先頭に `'VstP'`（0x56737450）のマジック値を持ちます。そのマジック値を書く箇所を `objdump -d -M intel` の出力から探し、同じ関数で AEffect の flags（先頭から 0x38 バイト目）へ書かれる値を読みました。フラグの値は VST2 SDK の定義によります: `effFlagsHasEditor` = 1 << 0、`effFlagsCanReplacing` = 1 << 4、`effFlagsProgramChunks` = 1 << 5、`effFlagsIsSynth` = 1 << 8（0x100）、`effFlagsNoSoundInStop` = 1 << 9（0x200）、`effFlagsCanDoubleReplacing` = 1 << 12（0x1000）。

- SublabXL VST2: マジック値の書き込みは 1 箇所（0x18002d8f7）です。flags は 0x90 にあり、0x18002d9c9 で `or eax,0x120` を行ってから書きます。`or eax,0x120` は条件分岐の外にあります。→ Generator（Synth）。
- Valhalla Room VST2: マジック値の書き込みは 1 箇所（0x18000392a）です。flags は 0x88 にあり、条件付きで `or ecx,0x20` と `or DWORD PTR [rsi+0x88],0x200` を行い、`bts ecx,0xc`（0x1000）を行います。マジック値を書く関数の中では、`effFlagsIsSynth`（0x100）を立てる書き込みはありません。→ Effect。
- 限界: 逆アセンブルの読みです。マジック値の書き込みは両方とも 1 箇所だけですが、マジック値を書く関数の外で flags を変える経路は追えていません。そのため Valhalla Room VST2 の確度は「中」とします。SublabXL VST2 は、`or eax,0x120` が条件分岐の外にある点を根拠に「高」とします。

### 6.2 VST3 の分類（クラス登録コードの解析）

VST3 の処理部（processor）のクラス情報は、カテゴリ文字列 `Audio Module Class` と、サブカテゴリ文字列（`Fx|…` または `Instrument|…`）を持ちます。この 2 つを書き込むコードを、RIP 相対の `lea`（文字列の参照）から探しました。クラス情報の配置は VST3 SDK の `PClassInfo2` と同じで、カテゴリ（32 B）の +0x20 に名前（64 B）、+0x60 に classFlags（4 B）、+0x64 にサブカテゴリ（128 B）があります。

- Valhalla Room VST3: VA 0x180111e1f で `Fx|Reverb` を参照し、同じ関数の中でカテゴリ・名前（`ValhallaRoom`）・classFlags・サブカテゴリの順に複写します。→ Effect。
- SublabXL VST3: VA 0x180288725 で `Instrument|Synth` を参照し、Valhalla Room と同じ配置で複写します（名前 `SubLabXL`、classFlags 2）。→ Generator。
- Massive XL VST3: `Massive XL` は文字列を複写せず、クラス情報を組み立てる関数（VA 0x18000e2c0）へ引数として渡します。第 4 引数が `Audio Module Class`、第 5 引数が名前 `Massive XL`、第 6 引数が classFlags（0）、第 7 引数がサブカテゴリ `Instrument|Synth`（VA 0x18000c7f1）、第 9 引数が version `2.0.1 (R0)`、第 10 引数が sdkVersion `VST 3.7.14` です。第 8 引数は空の文字列です。→ Generator（中）。引数の意味は値からの推定です。name・version・sdkVersion が文字列の値と一致するため、配置の誤りは小さいと判断しました。ただし引数の対応を直接確かめてはいないので、確度は「高」ではなく「中」とします。
- 限界: Sylenth1 本体の VST3 にはクラス登録コードを読めません（§5）。

文字列の件数は、分類の決め手になりません。Valhalla Room（リバーブ）の VST3 にも `Instrument\|` の文字列が 7 件あります。

### 6.3 Sylenth1 本体の分類（PE の外の根拠）

PE 側のクラス登録（VST3）と flags（VST2）は、保護のため読めません。分類の根拠は、PE の外にある `Sylenth1PT.xml` だけです。

- `Sylenth1PT.xml`（AAX バンドル `Contents/Resources/` の平文 XML、74,366 B）は、パラメータの配置（PageTable）を定めるファイルです。ID は 246 種類で、内訳は `Osc`（48）・`Arp`（56）・`Filter`（16）が中心です。例: `Osc A1 Waveform`・`Osc A1 Voices`・`Osc A1 Note`・`AmpEnv A Attack`・`Filter A Cutoff`。
- 入力バスやサイドチェーンに当たる項目は無く、`Input` を含むのは `Filter A Input`・`Filter B Input`（フィルタ内部の配線）だけです。音を入力から受けて加工する配置（Effect）ではなく、音源の配置（Generator）として読めます。
- この XML は同じ製品・同じ版（`Sylenth1 v3.075`）の AAX 形式のものです。同じ製品の VST2 も同じパラメータ構成と見なし、Generator と判定します。
- 確度は「中」です。根拠はパラメータ名からの推定で、PE 側のクラス登録（VST3）と flags（VST2）は保護のため読めていません。PE 側の確認は保護の解除後に行えます（§8）。
- 限界: 製品名の一般的な位置付けは根拠に使っていません。

## 7. lift の見込み（規則）

この所見の提案規則です（PM が確定します）:
1. 易: SizeOfImage が 0.1 MB 未満で、かつ AVX 系が 0 件（計測済みの場合）。
2. 中・難: census の扱えた件数の割合が 30% 以上なら中、30% 未満なら難。
3. 測定できない PE（保護など）は規則を当てず、`-` とする。census が完走しても、保護イメージの値は測定できない値とみなす。

適用結果: MAIM・Valhalla Room 2 件・onnxruntime は難。SublabXL 2 件と Massive XL は中。Massive XL（30.6%）と SublabXL VST2（32.0%）は閾値に近い値です。

- ローダー 2 件は、規則 1 を当てると「易」になります。ただし機能は実行時に本体へ依存するため、単独の見込みとは言えません。列 9 は `-` とします。
- Sylenth1 本体 2 件は、規則 3 を当てて列 8・9 とも `-` とします。保護イメージの census 比率（10.4%・10.7%）は、規則 2 では「難」となりますが、保護が残る母集団の値のため採りません（§5）。

## 8. 保護の解除を行わなかった理由

- Sylenth1 本体の実コードの値（AVX 系の件数・census・分類の PE 側の根拠）を得る道は、保護を解くことだけです（§5・§9 の 1）。作業者はこれを行っていません。
  - Issue #1805 の範囲は、配布されたインストーラの非実行による展開と静的解析です（Non-Goals: インストーラの実行・再取得を行わない）。保護を解く作業は、この範囲に含まれていません。
  - 保護の解除は、商用製品の技術的保護を回避する行為に当たり得ます。利用許諾と権利の確認が要るため、作業者が決めることではありません。
  - 標準の UPX 4.2.4 では解凍できません（§5）。識別文字列を消した独自の包み方を解くことは、保護の解除そのものに当たります。
- ローダーは本体へ実行時にパッチを当てるため、ファイル単独の展開だけでは実行時のコードを再現できません。

## 9. TSV の読み方と未解決事項

TSV の読み方:
- 列 4（PE の相対パス）: Valhalla Room・SublabXL・MAIM の列 4 は、innoextract が展開した名前です。Inno Setup の定数（`$GetDir$…`・`$GetVST3_64Dir` など）が未解決のままなので、実際の配置先とは違います。Sylenth1 ローダーと本体の列 4 は zip 内のパスです。提供元と VST2 の共通フォルダの名は、`<提供元>` と `<VST2 共通フォルダ>` に伏せています。
- 列 8・9: Sylenth1 本体 2 件は両方とも `-`、Sylenth1 ローダー 2 件は列 9 が `-` です（§5・§7）。その他の新規行は計測値です。
- 列 10（sha256）: すべて 64 桁の小文字 16 進です。

未解決事項（PM の判断が要るもの）:
1. Sylenth1 本体の実コードの計測: 保護（圧縮）が解けないため、列 8・9 は `-` です。保護の解除（保護スタブの解析または展開器の作成）は、利用許諾と権利の確認の後に、別 Issue で扱うかを PM が決めてください。その Issue の受け入れの案は、展開後の PE で `.text` の生データが 0 B でないこと、AVX 系件数と census（`--pdata` 付き）が出ること、Effect／Generator がクラス情報から確定できることです。
2. PR の完了判定: `tools/harness-v2/format-pr-body.sh` は無条件に `Closes #N` を付けます（10 行目）。`agent-v2.yml` の open-pr ジョブも件名に `(Closes #N)` を付けます。Sylenth1 本体の列 8・9 は `-` のため、この PR のマージで #1805 が閉じても、受け入れ条件（行の形式・件数・SHA-256）は満たされます。本体の計測は、保護の解除を含む別 Issue で扱ってください。`tools/harness-v2/` は保護領域なので、このブランチでは変えられません。
3. Inno Setup の読み手: `tools/external-inputs/inno.mjs` は 6.7.0 専用です。今回の 3 件（MAIM 6.4.0.1・Valhalla Room 5.5.7 (u)・SublabXL 6.1.0）は、innoextract 1.9（Valhalla Room・SublabXL）と自前ビルドの 1.10-dev（MAIM）で展開しました（§2.3）。`tools/external-inputs/inno.mjs` で読めるのは 6.7.0 だけで、`7z` は Valhalla Room を開けません。CI には展開の手順がまだ無いため、版を固定するか読み手を拡張するかを PM が決めます。
4. 閾値（0.1 MB・30%）と列 9 の値の確定（§7）。
5. 受け入れ式の強化: 現在の受け入れ式は、行の存在と列の形式（非空・SHA-256 の形）しか見ません。既存 102 行の保持も、非プラグイン行を含めた行数で判定しています。このため、既存行が欠けても、追加した非プラグイン行で補われると通ります。既存行の保持は `git diff` で確認しました（このブランチは既存 102 行を変えていません）。TSV の内容（列 7〜9 の計測の有無や分類の確度）を検査する形へ強化するかは PM が決めます。
6. 下流ツール（本 PR 以前からの不整合。本 PR では直さない）: `tools/e2e/lib/inventory.mjs` の 52〜53 行は、TSV の見出しが `plugin`・`path`・`bytes` である前提で `r.plugin`・`r.path`・`r.bytes` を読みます。現行の見出しは「名前」「PE の相対パス」「大きさ」なので、この 3 つはすべて `undefined` になります。`spec/external-extract.test.mjs` の 88 行も旧見出し（`plugin|path|bytes|sha256|imports`）を前提にしています。下流を直すかどうか、共有コア（onnxruntime など）の行を下流に載せるかは、PM が決めます。直すのは後続の Issue で、本 PR では変更しません。
7. 非目標の解釈: 「ネットワークからの再取得を行わない」は、配布インストーラの再取得を指すと解釈しました（§2.3）。展開ツール（innoextract 1.9 の deb・1.10-dev の上流ソース・Boost）の取得は、この禁止の対象外としています。1.10-dev のビルド物は SHA-256 を固定していません。この解釈を PM が認めるか、ツールも固定するかを決めてください。

## 10. 達成事項と残る制約

Issue #1805 の作業 2〜4 は、計測できた PE で実施し、TSV と所見に記入しました。

- 達成: 5 件のインストーラの照合（§3）、11 PE の追記（§4）、既存 102 行の保持、MAIM・Valhalla Room・SublabXL・Massive XL の列 8・9 と分類（§6）、Sylenth1 ローダーの列 8、Sylenth1 本体 2 件の分類（PE 外の根拠。§6.3）。
- 残る制約: Sylenth1 本体 2 件の列 8・9 は `-` です。保護（圧縮）が残るため、実コードの AVX 系件数と lift の見込みは測れていません（§5・§7）。Sylenth1 ローダー 2 件の列 9 も `-` です（§7）。保護の解除を別 Issue にするかを PM が決めてください（§9 の 1）。

## 11. recommend

recommend: (1) Sylenth1 本体 2 件の列 8・9 は `-` のまま採用してください（保護が残るため測れない値は `-` とする §7 規則 3）。本体の実コードの計測は、保護の解除を権利の確認の後に別 Issue で扱ってください（§9 の 1）。(2) §9 の 2 に従い、この PR のマージで #1805 の自動クローズを受け入れてください。(3) §7 の閾値（0.1 MB・30%）を決めてください。(4) §9 の 5 で、受け入れ式を TSV の内容を検査する形に改めてください。(5) Massive XL の VST2 は、このインストーラには含まれないものとして扱ってください（§2.1）。(6) §9 の 6 の下流の不整合は、後続の Issue で直してください。(7) §9 の 7 の非目標の解釈を確認してください。
