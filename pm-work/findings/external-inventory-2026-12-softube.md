# 外部プラグイン調査: softube 7 件（2026-12、Issue #1878）

7 件のインストーラを実行せずに展開し、`inputs/external-plugins.tsv` に x86-64 の **VST3(ローダー) 3 行・VST2 3 行・SSX 共有コア 9 行**（計 15 行）を登録した。共有コア 9 行のうち Input Output 3 は 3 インストーラに同一の PE があるため、それぞれの収録元を記録した。対象外の 32-bit PE・AAX・スキャナは §3 に分けて記載する。

本版（差し戻し対応）の変更:
1. 保護の痕跡がある 15 行の列 8（AVX）と列 9（lift）を `-` にした（§7 規則 3）。census と AVX の値は参考値として §2 に残し、TSV には採らない。
2. 区分（Effect・Generator・ユーティリティ）は名称からの推定とし、クラス文字列で確かめた結果を §6 に書いた。
3. SSX 行の提供元の接頭辞を `<提供元>` に伏せた（TSV 列 4）。インストーラのファイル名（列 2）は受け入れ式が照合するため、そのまま残した。
4. `tools/external-inputs/nsis.mjs` の項目の大きさを `app/scripts/lib/nsis.mjs` の `entrySize` から求めるように改め、先頭ヘッダのフラグ 0x70 の扱いを注記した。
5. `spec/external-extract.test.mjs` の照合を伏せ方に合わせた。`spec/external-inputs.test.mjs` の未使用 import を削除した。

recommend: 1 プラグイン = 1 `M` タスク（L-118）とする。列 8・9 は `-` のため、順序は行の構成（VST2・VST3(ローダー) の有無）と依存の仮定だけに基づく。Amplifiers（VST3 ローダー・VST2・SSX）を最初に統合し、次に Flow Mixing Suite と Saturation Knob（同じ構成）。VST3 ローダーが無い Volume and Pan Utility・LoadIR・Amp Room Cab Loader（SSX のみ）は、SSX を正規のホスト経路で読み込む前提を確立してから個別に統合する。Input Output 3 は 3 インストーラに同一の PE があるため一度だけ扱う。Plug-in Scanner は対象外。

## 1. 入力の照合と収録カタログ

7 件ともブロック圧縮の Unicode NSIS。`ci/external-extra.tsv` の完全キーで `ci/artifacts.lock` に照合し、実ファイルのサイズ・SHA-256 および各 `*.meta.txt` の `lock-verified: true` を確認した。先頭ヘッダのフラグはすべて 0x70 だった。

| インストーラ | サイズ (B) | SHA-256 | x86-64 の収録内容 |
|---|---:|---|---|
| Softube AmpRoomCabLoader Installer (64-bit) 2.6.48 902b28b5.exe | 36,310,312 | `1f990b221cbe3e0519d8ebc3b01c67d925a4efee96e0f64cf3329da4d558b6b5` | Amp Room Cab Loader の SSX |
| Softube Amplifiers Installer (64-bit) 2.6.48 902b28b5.exe | 65,830,616 | `c93783c23fab93bafc92e7958b43f6f905ea4f5ee07b2f7c940b8ca00a8798bf` | Amplifiers の SSX・VST2・VST3（ローダー）・AAX、Input Output 3 の SSX |
| Softube Flow Mixing Suite Installer (64-bit) 2.6.48 902b28b5.exe | 72,737,176 | `41d54eab9b400b01d4929441df7fa400ccca280cae1e80c49d51d499471d3006` | Flow Mixing Suite の SSX・VST2・VST3（ローダー）・AAX、Input Output 3 の SSX |
| Softube LoadIR Installer (64-bit) 2.6.48 902b28b5.exe | 36,676,360 | `7af820748de29fadfc84fda2c6f57a07db752db1e4727c55a068e73b524a9d81` | LoadIR の SSX |
| Softube Saturation Knob Installer (64-bit) 2.6.48 902b28b5.exe | 73,933,312 | `901198e879522d5e0cfdbe0ed167041c10cb70349e5848ec3372dc75bba0f282` | Saturation Knob の SSX・VST2・VST3（ローダー）・AAX、Input Output 3 の SSX |
| Softube Softube Plug-in Scanner Installer (64-bit) 2.6.48 902b28b5.exe | 19,271,520 | `d44f99aedf92af716c264b3bcb0f22343a5f85f38f4ae76acaab3e0c1d08ac7e` | スキャナ EXE のみ。VST・共有 DLL なし |
| Softube Volume Pan Utility Installer (64-bit) 2.6.48 902b28b5.exe | 34,601,248 | `b24a5fa0e7d925a5508c39f00d326ae3be46f082172a9ba2de5c698e08605545` | Volume and Pan Utility の SSX |

上表のパス、バイト数、全 import DLL、SHA-256 は TSV の各行に記載。`<提供元>` は実パスの提供元の 1 セグメントを伏せたもの。相対パスからは実行時に決まる NSIS のインストール先のプレフィックスのみを省いた。

## 2. PE の静的計測

登録対象はすべて PE32+ / x86-64 (`0x8664`)。`ss-pe pe-info` でヘッダ、`ss-pe pe-exports` で export 表、`pe.mjs` で通常 import 表を読んだ。AVX 欄は `objdump -d -M intel` に出た `v` で始まる mnemonic の異なり数。元の PE では `ss-wasmgen --pdata --census` が `code above 4 GiB` で止まるため、一時コピーのみを `ss-pe rebase … 0x10000000 …` で再配置して計測した。

下表の AVX と census は**参考値**であり、TSV の列 8・9 には採らない（§7 規則 3。保護の痕跡あり）。区分は §6 のとおり名称からの推定で未確定。

| プラグイン | 区分（名称からの推定） | ファイル形式 | サイズ (B) | SizeOfImage (B) | AVX（参考） | census（参考・ok / entries） | lift（TSV 列 9） | import |
|---|---|---|---:|---:|---:|---:|---|---|
| Amp Room Cab Loader | Effect（キャビネット処理） | SSX | 45,080,992 | 177,844,224 | 42 | 23,619 / 37,347 | `-` | B |
| Amplifiers（AmpAndCab） | Effect | SSX | 44,748,712 | 177,520,640 | 38 | 23,617 / 37,381 | `-` | B |
| Amplifiers（AmpAndCabShell） | Effect | VST2、VST3（ローダー） | 各 11,573,672 | 79,282,176 | 35 | 各 11,704 / 17,582 | `-` | A |
| Flow Mixing Suite | Effect | SSX | 55,059,880 | 190,091,264 | 38 | 24,645 / 39,441 | `-` | B |
| Flow Mixing Suite | Effect | VST2、VST3（ローダー） | 各 11,573,672 | 79,282,176 | 33 | 各 11,703 / 17,583 | `-` | A |
| Input Output 3 | ユーティリティ | SSX（3 件とも同一） | 33,884,024 | 114,884,608 | 32 | 15,066 / 24,366 | `-` | A |
| LoadIR | Effect（IR 処理） | SSX | 43,333,536 | 176,291,840 | 43 | 23,233 / 36,427 | `-` | B |
| Saturation Knob | Effect | SSX | 64,000,936 | 207,302,656 | 47 | 25,551 / 40,121 | `-` | C |
| Saturation Knob | Effect | VST2、VST3（ローダー） | 各 11,574,704 | 79,282,176 | 31 | 各 11,690 / 17,584 | `-` | A |
| Volume and Pan Utility | ユーティリティ | SSX | 42,849,704 | 175,726,592 | 37 | 23,141 / 36,268 | `-` | B |

- **A**（全 32 DLL、順不同）: `version.dll`, `crypt32.dll`, `rpcrt4.dll`, `wintrust.dll`, `kernel32.dll`, `user32.dll`, `comdlg32.dll`, `advapi32.dll`, `shell32.dll`, `ole32.dll`, `oleaut32.dll`, `psapi.dll`, `d3d11.dll`, `api-ms-win-core-winrt-string-l1-1-0.dll`, `api-ms-win-core-winrt-l1-1-0.dll`, `shlwapi.dll`, `ws2_32.dll`, `msvcp140.dll`, `vcruntime140.dll`, `vcruntime140_1.dll`, `api-ms-win-crt-stdio-l1-1-0.dll`, `api-ms-win-crt-runtime-l1-1-0.dll`, `api-ms-win-crt-heap-l1-1-0.dll`, `api-ms-win-crt-environment-l1-1-0.dll`, `api-ms-win-crt-filesystem-l1-1-0.dll`, `api-ms-win-crt-time-l1-1-0.dll`, `api-ms-win-crt-utility-l1-1-0.dll`, `api-ms-win-crt-math-l1-1-0.dll`, `api-ms-win-crt-string-l1-1-0.dll`, `api-ms-win-crt-convert-l1-1-0.dll`, `api-ms-win-crt-locale-l1-1-0.dll`, `setupapi.dll`。
- **B**: A に `opengl32.dll`, `gdi32.dll`, `dwmapi.dll` を追加。**C**: B に `wtsapi32.dll` を追加。

### 形式・コア・保護の根拠

- VST2 の `.dll` と VST3 バンドルの `Contents/x86_64-win/*.vst3` は、それぞれ同名のプラグインに属するが SHA-256 は異なる。両方とも `VSTPluginMain`、`GetPluginFactory`、`bundleEntry`、`ACFRegisterPlugin` を export する。export の有無だけで配布形式は決まらないため、NSIS の実パスと合わせて分類した。VST3 行は TSV 列 3 で「VST3(ローダー)」と書いた。
- 大型の `.ssx/Contents/x86_64-win/*.ssx` はプラグイン別のコア。Input Output 3 以外は `GetPluginFactory`・`VSTPluginMain`・`ACFRegisterPlugin`・`initWGPlugin` を export するが、`.vst3` や VST2 用 `.dll` として配布されてはいない。Input Output 3 の SSX は `VSTPluginMain` を持ち、`GetPluginFactory` はない。AAX 用のファイルも同様に export 名ではなく収録パスで判定した。
- 保護の痕跡: 対象 15 行のファイル（重複を除く 13 ファイル）すべてに `pace_wrapping_` の文字列があった（`grep -a -c`）。PACE 系の保護と見なす。保護が及ぶ範囲と実動作・認証方式は未検証のため、census と AVX は参考値とし、列 8・9 は `-`（§7 規則 3）。
- 同梱の `PluginInfo.spi` の中身は未取得（§6、§9 の 2）。通常 import 表に `.ssx` や別の提供元 DLL はない。実行時のバンドル検索・ロードとホスト側の依存関係は静的 import からは確定できない。

## 3. 除外した PE

- 全 7 件に同一の PE32 / x86 (`0x14c`) `InstallOptions.dll` (15,872 B、import: `kernel32.dll`, `user32.dll`, `gdi32.dll`, `shell32.dll`, `comdlg32.dll`, `ole32.dll`)、`System.dll` (12,288 B、import: `kernel32.dll`, `user32.dll`, `ole32.dll`)、`vcredist_x64.exe` (15,060,496 B、import: `advapi32.dll`, `user32.dll`, `oleaut32.dll`, `gdi32.dll`, `shell32.dll`, `ole32.dll`, `kernel32.dll`, `rpcrt4.dll`)。最後のファイルは名前に `x64` を含むが、同梱 EXE 自体は x86 の再頒布用セットアップであり、入れ子のランタイム素材は対象外。
- Amplifiers・Flow Mixing Suite・Saturation Knob はそれぞれ `<製品>.aaxplugin/Contents/x64/<製品>.aaxplugin` に PE32+ / x86-64 の AAX を収録。import は A、サイズ・SizeOfImage・AVX・census は各製品の VST2/VST3 と同じ測定値だが別 SHA-256。さらに `<AAX 提供元>/Audio/Plug-Ins/` 以下の同バンドル相対パスに、VST2 と同じレコードを参照する別の抽出命令がある。いずれも AAX の宛先なので登録対象外。
- `<提供元>/<提供元> Plug-in Scanner/<提供元> Plug-in Scanner (x64).exe` は PE32+ / x86-64、13,666,200 B、SizeOfImage 121,294,848 B、AVX 97。`initWGPlugin` 等はあるが VST の入口を持たない単体 EXE で、別の x86-64 DLL を同梱しない。import は A から `msvcp140.dll`・`vcruntime140*.dll`・`api-ms-win-crt-*.dll` を除いた集合（18 DLL）。元の census は `code above 4 GiB`、再配置は `IMAGE_FILE_RELOCS_STRIPPED` で拒否されたため lift の見込みは `-`。

## 4. 再現手順と回帰テスト

```sh
node tools/external-inputs/extract.mjs --extra softube .tmp-ext-softube/verified
```

（実測: 7 件の展開は 40 秒、15 行すべて一致。）`7z l` はこの変種を PE としてしか列挙しない。`tools/external-inputs/nsis.mjs` は 28 バイトの NSIS 先頭ヘッダに続く展開データ長を読み、3 バイトの圧縮長で区切られた LZMA ブロックを展開する。宣言展開長と各 2 MiB ブロック（末尾のみ残りのサイズ）、終端のゼロ長マーカー、および末尾 8 バイト分の領域を検査する（末尾 8 バイトの用途は未確定）。項目の大きさは `app/scripts/lib/nsis.mjs` の `entrySize` で求め、先頭ヘッダのフラグ 0x70 のときだけこの経路で読む（ほかのフラグは 7-Zip の経路へ回し、行が見つからなければ照合で拒否する）。

展開したヘッダの先頭 8 バイトはスクリプトのレコード長で、直後に命令表・UTF-16LE 文字列表が続く。`EW_CREATEDIR` の出力先と `EW_EXTRACTFILE` の名前・オフセットを静的に関連付け、8 バイトの長さで区切られたファイルレコードをそのまま返す。インストールスクリプトの実行や条件分岐の評価、PE のパターン検索は行わない。既存の `--extra` 経路内で、ロック照合の後にこの変種だけ VST2・共有コアも対象とし、各 TSV 行のパス、サイズ、SHA-256 が一意に一致してから書き込む。TSV のパスの `<提供元>` は、インストーラ側の `Softube` と 1 セグメントずつ照合する。

`spec/external-extract.test.mjs` に、ブロック境界をまたぐ PE、出力先の変数プレフィックス、重複参照、パス・サイズ・SHA-256 の不一致、途中で切れたブロックを検証する合成テストを追加した。実キャッシュがある場合は全 7 件のロック・メタ情報および実パスと TSV の照合も行う（実行時間は 85 秒。同じインストーラの展開がスペック内の照合と CLI 経路で 2 回走るため）。解析はすべてキャッシュを読み取って行い、実行ファイルや中間出力はコミットしない。

## 5. 他グループとの関係

この所見の対象は softube の 7 件だけ。他グループ（small・massive-xl・kilohearts・bundles）の行と所見は変更していない。

## 6. 区分（Effect・Generator・ユーティリティ）の根拠と未確定事項

区分は**名称からの推定で未確定**。根拠として確かめたこと:

- `PluginInfo.spi` は PE ではないため、`tools/external-inputs/nsis.mjs` は取り出さない（PE 記録だけを返す）。この文書の時点では中身を読んでいない。
- クラス文字列（`Audio Module Class`・`Fx|`・`Instrument|`・`Utility`・`Generator`・`Effect`）を、対象 13 ファイルの ASCII と UTF-16LE で数えた。`Instrument|` は全ファイルで 0 件。`Fx|` は 7 件の SSX に 1〜2 件ずつあるが、VST2・VST3 の DLL には無い。`Generator`・`Effect`・`Utility` は SSX どうしで出現数が近い。区分を決める根拠にはならない。
- したがって §2 の区分は、製品名（Amp Room Cab Loader、LoadIR、Input Output 3 など）からの推定にとどまる。

## 7. lift の見込み（規則）

この所見の提案規則です（PM が確定します）:
1. 易: SizeOfImage が 0.1 MB 未満で、かつ AVX 系が 0 件（計測済みの場合）。
2. 中・難: census の扱えた件数の割合が 30% 以上なら中、30% 未満なら難。
3. 測定できない PE（保護など）は規則を当てず、`-` とする。census が完走しても、保護イメージの値は測定できない値とみなす。

適用結果: softube の 15 行はすべて規則 3 により列 8・9 を `-` とした（保護の痕跡 `pace_wrapping_`）。census の参考値（ok 比率は 62〜67%）は規則 2 では「中」に当たるが、保護が及ぶ範囲が未確定なため採らない。

## 8. 保護の解除を行わなかった理由

- 保護の解除は行っていない。census・AVX の値を実コードの値とみなすには、保護の範囲を確かめる必要がある。その作業は利用許諾と権利の確認が要るため、作業者が決めることではない。
- 配布インストーラの実行、再取得は行っていない。展開は NSIS の読み取りだけで行った。

## 9. TSV の読み方と未解決事項

TSV の読み方:
- 列 2（取り出し元）: インストーラのファイル名そのまま。受け入れ式が照合するため、`Softube` を含む。
- 列 3（形式）: `VST3(ローダー)` は VST3 の入口を持つ DLL（バンドルの `Contents/x86_64-win/*.vst3`）で、同じ製品の VST2 と同じサイズのもの。`共有コア(SSX)` は `.ssx` のコア。
- 列 4（PE の相対パス）: SSX 行の提供元の接頭辞は `<提供元>` に伏せた（例: `<提供元> Input Output 3.ssx/Contents/x86_64-win/<提供元> Input Output 3.ssx`）。VST2 行は `<提供元>/…`。
- 列 8・9: 15 行すべて `-`（§7 規則 3）。
- 列 10（sha256）: すべて 64 桁の小文字 16 進。

未解決事項（PM の判断が要るもの）:
1. 保護の範囲: `pace_wrapping_` の痕跡の範囲と、実コードの計測の可否は未確定。保護の範囲を確かめる作業を別 Issue にするかは、利用許諾と権利の確認の後に PM が決める。
2. 区分の根拠: `PluginInfo.spi` を取り出すには、NSIS の読み取りで PE 以外の記録も返す必要がある。取り出しを広げるか、区分を未確定のままにするかを PM が決める。
3. 下流の見出し不整合（この PR では直さない）: `tools/e2e/lib/inventory.mjs` の `tsvRows` は TSV の見出し名でキーを作る（`inventory.mjs` 29〜38 行）。`pluginRows` の 52〜53 行は `r.plugin`・`r.path`・`r.bytes` を読むが、現在の見出し（名前・取り出し元・形式・PE の相対パス・大きさ・SizeOfImage・import DLL・AVX mnemonic・lift・sha256）では、これらは `undefined` になる。下流を直すのは後続の Issue。
4. 下流の行の種別: `pluginRows` は TSV の全行を外部プラグインとして列挙するため、共有コア（SSX）と VST3(ローダー) の行を含めて `tools/e2e/features/generated/plugins.tsv` を再生成すると、ユーザーが開くプラグインではない項目が増える。再生成の前に、種別での除外を決める。CI は現在この生成物を使っていない。
5. 展開の所要時間: 7 件の展開は 40 秒。`spec/external-extract.test.mjs` の実行は 85 秒（同じインストーラを 2 回展開するため）。SSX は 176〜207 MB の展開データ全体を LZMA で展開する。必要なブロックだけを展開する最適化は、所要時間の要件が出た時点で扱う。
6. 閾値（0.1 MB・30%）と列 9 の確定（§7）。保護の範囲が分かるまで、列 9 は `-` のまま。
