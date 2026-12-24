# Vital の Plugin database 列挙の実測（Issue #3178、#3173 の診断）

計測: `tools/e2e/scenarios/plugins/vital-plugin-database-enum.mjs`（4k-dpr1、既定のプロジェクトが開いた後の共有ページ、実マウスと実キーのみ。F8 と Channel rack は操作しない）。
記録の取得: 受け入れコマンドの 1 回の実行の出力（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/e2e/run.mjs --only plugins/vital-plugin-database-enum --displays 4k-dpr1`、20:05:39〜20:06:47）。結果は ok true、engine-idle、エラー 0/0/0（ページの未捕捉例外・コンソールエラー・失敗した要求）、stuck 0、29534 ms。下の notes の全文は、その実行でシナリオが返した値そのもの（出力の JSON から取り出した）。この文書の記録は、この 1 回の実行だけを指す。
基準の HEAD: `055b5774`。本シナリオの変更はその上の作業ツリーで実行した。製品コード（`lift/`・`app/`）と既存のシナリオ・共有ヘルパーは未変更。

## 結論

- (1) Installed\Generators に VST3 が出るか: はい。
- (2) Installed\Generators\VST3 に Vital.nfo と Vital.fst が出るか: 両方とも出る。
- (3) 止まっている段: すべて出ている（列挙の行なし・VST3 なし・Vital の行なしのどれでもない）。

Plugin database を開いた時点で、列挙（enum-dir と enum-dir-entries）は VST3 と Vital まで書かれている。この段は止まっていない。次の試行では、列挙の後の段（Browser の行の描画、F8 の一覧、挿入）を調べる。

## ok の根拠と限界

ok は、Plugin database の項目を押した後に次の両方が成り立ったときだけ true とする。列挙の有無と Vital の有無は ok の条件にしない。

- (a) picker が閉じた（残り 0 件）。
- (b) Browser（TSampleListForm）の矩形全体の画素が、項目を押す前と後で変わった。項目を押す前の画素は picker を開く前に取る。この実行では変わった（notes の「Browser の画素が項目の前後で変わった はい」）。

限界は次のとおり。
- 開く前から Browser が Plugin database を表示していた場合は、画素が変わらず、ok は false になる。その場合は「開けたことを確認できなかった」の注記を出し、列挙の行なし・VST3 なし・Vital の行なしの段は「確認できない」とする。この実行で、開く前の Browser が Plugin database を表示していたかは確かめていない（Browser の表示は「はい」）。
- 画素の変化は、Browser の中身の変化のほか、項目の前後で Browser の上に重なった他のウィンドウでも起きうる。この実行で重なりがあったかは確かめていない。この確認では区別できない。
- 開けたことを直接確かめる手段（Browser の木の文字や選択の読み取り）は、この確認にはない。

## notes の全文（シナリオが返した順）

```text
Plugin database を開く（picker の Plugin database 項目）: 開けた。開く前の engine log の位置 4210、項目を押した後の新しい行 60 行（取りこぼし 0）
Browser 側の確認（列挙には依らない）: 開く前の Browser の表示 はい、項目を押した後の picker の残り 0 件、Browser（TSampleListForm）の表示 はい、Browser の画素が項目の前後で変わった はい
開く前から Browser が表示されていたため、Browser の表示そのものは開けたことの証拠にならない。判定は picker が閉じたことと、Browser の画素が変わったことに頼る
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Effects","Effects.nfo","Generators","Generators.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Effects\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Fruity","Fruity.nfo","VST3","VST3.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Effects\Fruity\*.*: 件数 126、名前 126 件（先頭 60 件まで）: ["Control Surface.fst","Control Surface.nfo","Distructor.fst","Distructor.nfo","EQUO.fst","EQUO.nfo","Frequency Splitter.fst","Frequency Splitter.nfo","Fruity 7 Band EQ.fst","Fruity 7 Band EQ.nfo","Fruity Balance.fst","Fruity Balance.nfo","Fruity Bass Boost.fst","Fruity Bass Boost.nfo","Fruity Blood Overdrive.fst","Fruity Blood Overdrive.nfo","Fruity Center.fst","Fruity Center.nfo","Fruity Chorus.fst","Fruity Chorus.nfo","Fruity Compressor.fst","Fruity Compressor.nfo","Fruity Convolver.fst","Fruity Convolver.nfo","Fruity dB Meter.fst","Fruity dB Meter.nfo","Fruity Delay 2.fst","Fruity Delay 2.nfo","Fruity Delay 3.fst","Fruity Delay 3.nfo","Fruity Delay Bank.fst","Fruity Delay Bank.nfo","Fruity Delay.fst","Fruity Delay.nfo","Fruity Fast Dist.fst","Fruity Fast Dist.nfo","Fruity Fast LP.fst","Fruity Fast LP.nfo","Fruity Filter.fst","Fruity Filter.nfo","Fruity Flanger.fst","Fruity Flanger.nfo","Fruity Flangus.fst","Fruity Flangus.nfo","Fruity Formula Controller.fst","Fruity Formula Controller.nfo","Fruity Free Filter.fst","Fruity Free Filter.nfo","Fruity Limiter.fst","Fruity Limiter.nfo","Fruity Love Philter.fst","Fruity Love Philter.nfo","Fruity LSD.fst","Fruity LSD.nfo","Fruity Multiband Compressor.fst","Fruity Multiband Compressor.nfo","Fruity Mute 2.fst","Fruity Mute 2.nfo","Fruity NoteBook 2.fst","Fruity NoteBook 2.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Effects\VST3\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["kHs Filter.fst","kHs Filter.nfo","OTT.fst","OTT.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Generators\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Fruity","Fruity.nfo","VST3","VST3.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Generators\Fruity\*.*: 件数 56、名前 56 件（先頭 56 件まで）: ["3x Osc.fst","3x Osc.nfo","Audio Clip.fst","Audio Clip.nfo","Automation Clip.fst","Automation Clip.nfo","BeepMap.fst","BeepMap.nfo","Dashboard.fst","Dashboard.nfo","FL Keys.fst","FL Keys.nfo","FL Studio Mobile Rack.fst","FL Studio Mobile Rack.nfo","FL Studio Mobile.fst","FL Studio Mobile.nfo","FLEX.fst","FLEX.nfo","FPC.fst","FPC.nfo","Fruit Kick.fst","Fruit Kick.nfo","Fruity DX10.fst","Fruity DX10.nfo","Fruity Granulizer.fst","Fruity Granulizer.nfo","Fruity Keyboard Controller.fst","Fruity Keyboard Controller.nfo","Fruity Video Player.fst","Fruity Video Player.nfo","Fruity Voltage Controller.fst","Fruity Voltage Controller.nfo","Fruity Wrapper.fst","Fruity Wrapper.nfo","Harmless.fst","Harmless.nfo","Layer.fst","Layer.nfo","Patcher.fst","Patcher.nfo","Plucked!.fst","Plucked!.nfo","ReWired.fst","ReWired.nfo","Sampler.fst","Sampler.nfo","Soundfont Player.fst","Soundfont Player.nfo","Sytrus.fst","Sytrus.nfo","Wasp XT.fst","Wasp XT.nfo","Wasp.fst","Wasp.nfo","Wave Traveller.fst","Wave Traveller.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Generators\VST3\*.*: 件数 2、名前 2 件（先頭 2 件まで）: ["Vital.fst","Vital.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Effects","Effects.nfo","Generators","Generators.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Effects\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Fruity","Fruity.nfo","VST3","VST3.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Effects\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Fruity","Fruity.nfo","VST3","VST3.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Generators\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Fruity","Fruity.nfo","VST3","VST3.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\Generators\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Fruity","Fruity.nfo","VST3","VST3.nfo"]
列挙 C:\Users\user\Documents\Image-Line\FL Studio\Presets\Plugin database\Installed\*.*: 件数 4、名前 4 件（先頭 4 件まで）: ["Effects","Effects.nfo","Generators","Generators.nfo"]
(1) Installed\Generators に VST3 が出るか: はい
(2) Installed\Generators\VST3 に Vital.nfo と Vital.fst が出るか: Vital.nfo はい、Vital.fst はい
(3) 止まっている段: すべて出ている（VST3、Vital.nfo、Vital.fst が列挙に出ている）
ok true: Plugin database を開けたか（picker の項目を押し、picker が閉じ、Browser の画素が項目の前後で変わった）。列挙の有無と Vital の有無は ok の条件にしない
```

## 読み方の注意

- 名前は engine が書いた生の名前（.fst・.nfo を含む）。VST3 と Vital.* の判定は大文字小文字を区別しない完全一致。
- 列挙の書き込みタイミング: `lift/runtime/ss_vfs.h` の 112 行（#2407「Plugin database を開くたびに生きた Installed の木を記録する」）を正とみなす。`tools/e2e/lib/plugins.mjs` の 233 行と 354 行、`tools/e2e/test/plugin-marks.test.mjs` の 137 行、`tools/e2e/scenarios/plugins/plugin-database-browser-opens.mjs` の 1 行の「ページごとに 1 回」は古い記述とみなし、この実装では変えない（共有ヘルパーは対象外）。このシナリオは開く前の位置から読むので、どちらの読みでも、この開く操作が書いた行は取り込まれる。
- この記録は単独実行（`--only`）の 1 回の開く操作で、列挙が 13 行（異なるパス 7 個）書かれた。同じパスの列挙が 1 回の開く操作の中で複数回書かれており、件数と名前は同じだった。どの経路が書いたかは行からは区別できない。2 回目以降の開く操作で列挙が書かれることは、この記録では確認していない。
- missing-path: この実行では 0 件で、notes に行は出ていない。シナリオは、末尾がワイルドカード（* か ?）の要求で path not found（3）を返した行だけを、存在しないフォルダとして数える。ファイルの要求や、存在するフォルダに一致が無かった場合（2）は数えない。
- 取りこぼし: この実行では 0 行。取りこぼしがあるときは、無いとは言えないため段を「確認できない」とする。
- 判定の段は次の順で決める: Installed\Generators の列挙が無い（列挙の行なし）→ 列挙に VST3 が無い（VST3 なし）→ Installed\Generators\VST3 の列挙が無い（列挙の行なし）→ Vital.nfo と Vital.fst の一方または両方が無い（Vital の行なし）→ すべて出ている。名前を読めない列挙（enum-dir-entries が件数と合わない）、取りこぼし、または Plugin database を開いたことを確認できないときは「確認できない」とし、無いとは言わない。
