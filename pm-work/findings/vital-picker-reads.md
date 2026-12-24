# Vital の F8 一覧の読みの実測（Issue #3198、#3173 の診断）

計測: `tools/e2e/scenarios/plugins/vital-picker-reads.mjs`（4k-dpr1、既定のプロジェクトが開いた後の共有ページ）。F8 を実キーで押し、15000 ms まで一覧（TPlugListForm）を待つ。一覧の中は操作しない。Channel rack の (a) と (c) の段は含まない。
記録の取得: 受け入れコマンドの 1 回の実行の出力（`npm --prefix app run build && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/e2e/run.mjs --only plugins/vital-picker-reads --displays 4k-dpr1`、22:41:54 に `rows 1, accepted true`、終了コード 0）。結果は ok true、engine-idle、エラー 0/0/0（ページの未捕捉例外・コンソールエラー・失敗した要求）、stuck 0、30607 ms。下の notes の全文は、その実行でシナリオが返した値そのもの（出力の JSON から取り出した）。この文書の記録は、この 1 回の実行だけを指す。
同じ作業ツリーで先に 3 回実行した。最初の 2 回は Fruity と VST3 を `Installed\<カテゴリ>\` の下だけで数えたため、Fruity が 0 件になり、判定が「一覧が Plugin database を読んでいない」になった。3 回目は Fruity をパスの名前で数えるように直したが、対照がまだ `Installed` の下を見ていたため 0 件のままだった。その後、読みの行き先（Effects と Generators のカテゴリの木）に合わせて対照も直し、最後の実行を行った。この文書は最後の実行だけを記録する。
基準の HEAD: `b80168cb`。本シナリオは未 commit の作業ツリーで実行した。製品コード（`lift/`・`app/`）、`tools/e2e/lib/`、`tools/e2e/run.mjs` は変更していない。

## 結論

- (1) 一覧（TPlugListForm）は出た。最初に見えたのは F8 の後 3118 ms で、矩形は 3840x2160 at 0,0（画面全体）。描かれた文字は 0 件。
- (2) Plugin database 配下の読みは 1572 件（開く 152、読む 1420）。すべて `Plugin database\Effects\<カテゴリ>` と `Plugin database\Generators\<カテゴリ>` の 19 フォルダの中にある。`Installed` 配下の読みは 0 件、VST3 の読みは 0 件。Fruity の読みは 721 件（Effects 616、Generators 105）。
- (3) Vital を含む読みは 0 件（Plugin database の外も 0 件）。描かれた文字に Vital を含むものは 0 件。
- (4) 対照（Generators の Fruity のタイル）の読みは、.nfo が 10 件、.png が 95 件。
- 段の判定: 「一覧は Vital を候補にしていない（データの経路）」。Fruity の読みは 0 件ではないので「一覧が Plugin database を読んでいない」には当たらない。Vital の読みが 0 件なので、この段に当たる。「読んだ後の描画」の段は、Vital の読みが無いため判定に届かない。

## 読み方（この実行から言えること、言えないこと）

- 言えること: この 15.9 秒の間、一覧は `Installed\<カテゴリ>\` を読んでいない。#3178 が列挙で見た `Installed\Generators\VST3\Vital.nfo` と `Vital.fst` は、この 15.9 秒の読みに 1 件も出ていない。
- 一覧が読んだのは、カテゴリの木の 19 フォルダ（1572 件）で、そこには Fruity のファイル（.nfo と .png）がある。Vital のファイルは 1 件も読まれていない。したがって、この 15.9 秒の間、一覧は Vital の項目のデータを読んでいない。
- 言えないこと: 15.9 秒の外で一覧が `Installed` を読むかどうか。このシナリオは `enum-dir` と `enum-dir-entries` の列挙行を数えていない（vfs-open と vfs-read の行だけを数えた）。描画の 0 件は window-API trace の結果で、別の方法では確かめていない。

## ok の根拠と限界

ok は、実行が例外なく最後まで回ったときだけ true とする（#3178 と同じ）。一覧・Vital の読み・Vital の文字の有無は ok の条件にしない。この実行は (1) の段で例外なし、ページの未捕捉例外 0 件、engine-idle。取りこぼし（lost）は 0 行なので、この 15.9 秒の読みと描画は揃っている。

## notes の全文（シナリオが返した順）

```text
(1) F8 を押した後 15882 ms: 一覧（TPlugListForm）あり（TPlugListForm 3840x2160 at 0,0、初めて見えた時点 3118 ms）、描かれた文字 0 件（重複を除くと 0 種、一覧の矩形の中 0 件）
(1) 描かれた文字（重複を除く、0 件まで）: []
(1) 閉じた後: 残った新しい窓 0 件、Channel rack の表示 true
(2) Plugin database 配下の読み（vfs-open と vfs-read、F8 の後 15882 ms まで、取りこぼし 0 行）: 1572 件（開く 152 件、読む 1420 件）
(2) Effects: Fruity 616 件（開く 64、読む 552）、VST3 0 件（開く 0、読む 0）、Installed（Installed\Effects 配下の全件、Fruity と VST3 を含む）0 件
(2) Generators: Fruity 105 件（開く 10、読む 95）、VST3 0 件（開く 0、読む 0）、Installed（Installed\Generators 配下の全件、Fruity と VST3 を含む）0 件
(2) Plugin database 配下の読みを直下のフォルダ別に数える（件数の多い順、19 種、先頭 19 件）: ["Plugin database\\Generators\\Misc 151 件","Plugin database\\Effects\\Distortion 141 件","Plugin database\\Effects\\Patcher 138 件","Plugin database\\Effects\\Visual 128 件","Plugin database\\Effects\\Misc 126 件","Plugin database\\Effects\\Delay reverb 122 件","Plugin database\\Effects\\Flanger 114 件","Plugin database\\Generators\\Synth classic 111 件","Plugin database\\Effects\\Filter 103 件","Plugin database\\Effects\\Gain 95 件","Plugin database\\Generators\\Sampler 63 件","Plugin database\\Effects\\Controller 57 件","Plugin database\\Effects\\Dynamics 57 件","Plugin database\\Generators\\Drum 42 件","Plugin database\\Generators\\Synth special 38 件","Plugin database\\Generators\\Visual 29 件","Plugin database\\Generators\\Controller 19 件","Plugin database\\Generators\\MIDI 19 件","Plugin database\\Generators\\Patcher 19 件"]
(2) Plugin database 配下の読みのファイル名（重複を除く、150 種、先頭 60 件）: ["Fruity Keyboard Controller.nfo","Fruity Keyboard Controller.png","FPC.nfo","FPC.png","Fruit Kick.nfo","Fruit Kick.png","Dashboard.nfo","Dashboard.png","FL Keys.nfo","FL Keys.png","FL Studio Mobile Rack.nfo","FL Studio Mobile Rack.png","FL Studio Mobile.nfo","FL Studio Mobile.png","Fruity Voltage Controller.nfo","Fruity Voltage Controller.png","Layer.nfo","Layer.png","ReWired.nfo","ReWired.png","SoundFont Player.nfo","SoundFont Player.png","Patcher.nfo","Patcher.png","Fruity Granulizer.nfo","Fruity Granulizer.png","Sampler.nfo","Sampler.png","Wave Traveller.nfo","Wave Traveller.png","3x Osc.nfo","3x Osc.png","FLEX.nfo","FLEX.png","Fruity DX10.nfo","Fruity DX10.png","Harmless.nfo","Harmless.png","Sytrus.nfo","Sytrus.png","BeepMap.nfo","BeepMap.png","Plucked!.nfo","Plucked!.png","Fruity Video Player.nfo","Fruity Video Player.png","Control Surface.nfo","Control Surface.png","Fruity Formula Controller.nfo","Fruity Formula Controller.png","Fruity X-Y Controller.nfo","Fruity X-Y Controller.png","Fruity Convolver.nfo","Fruity Convolver.png","Fruity Delay 2.nfo","Fruity Delay 2.png","Fruity Delay 3.nfo","Fruity Delay 3.png","Fruity Delay Bank.nfo","Fruity Delay Bank.png"]
(3) Vital を含む読み（Plugin database 配下）: 0 件（先頭 0 件）: []
(3) Plugin database の外の Vital を含む読み: 0 件
(3) 描かれた文字に Vital を含むもの（F8 の後 15882 ms まで）: 0 件（一覧の矩形の中 0 件）
(4) 対照（Generators の Fruity のタイル、.nfo と .png）の読み: .nfo 10 件、.png 95 件
判定: 一覧は Vital を候補にしていない（データの経路）（Fruity の読みは 721 件あり、Vital を含む読みが 0 件）
audio.detail(): {"status":"running","nodeReady":true,"ctxState":"running","sampleRate":44100,"baseLatencyMs":10,"outputLatencyMs":32,"autoplayPolicy":null,"gestures":18,"resumeAttempts":0,"lastResume":null,"softSinkFrames":0,"capFrames":32768,"error":null,"engineGapFrames":0,"engineSkippedFrames":0,"engineGapFramesLast60s":0,"engineLateWrites":0,"engineLateWriteApplied":0,"engineLateWriteLost":0,"asioQuanta":4268
engine の状態: engine-idle
ページの未捕捉例外: 0 件
ok true: 実行が例外なく最後まで回ったか。一覧・Vital の読み・Vital の文字の有無は ok の条件にしない
```

## 読み方の注意

- 件数は engine log の `vfs-open:` と `vfs-read:` の行の数で、同じファイルの読みも数える。
- 「Fruity」と「VST3」は、パスのフォルダ名またはファイル名が、その語で始まるもの。カテゴリは、パスの中の `Effects` と `Generators` の区切り。「Installed」は `Installed\<カテゴリ>\` 配下の全件（Fruity と VST3 を含む）。
- 取りこぼし（lost）は 0 行。0 でないときは、無いと言える段を「確認できない」とする。
- 段の順: Fruity の読みが 0 件 → 「一覧が Plugin database を読んでいない」。Vital を含む読みが 0 件 → 「一覧は Vital を候補にしていない（データの経路）」。Vital の読みはあるが Vital の文字が描かれない → 「読んだ後の描画（文字以外、または描かれない）」。
- 数えないもの: `enum-dir` と `enum-dir-entries` の列挙行、`missing-path` の行。
- 一覧の矩形（3840x2160 at 0,0）は画面全体。「一覧の矩形の中」は、一覧の左上からの点で数えたもの。
