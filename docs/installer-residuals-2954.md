# #2943 / #2954: 残余の分類と展開表の確定（実測）

## 結論

- 正（single source）は次の 2 つのコマンドの出力である。この文書の数値はその出力を写したもので、手で書き換えない。
  - `node tools/installer-files.mjs --from-dir lift/out-app/host-extra/resources inputs/installer-files.tsv`
  - `node tools/installer-files.mjs --classify-residuals lift/out-app/host-extra/resources inputs/installer-residuals.tsv`
- 展開表 `inputs/installer-files.tsv`: 27,401 件（guest・bytes・sha256・kind・imports）。両コマンドの出力は、コミット済みの表と 1 バイト違わず一致する（`cmp` で確認）。
- 残余 `inputs/installer-residuals.tsv`: 173 件。installer-only 151・in-tree 2・installer-or-os-only 5・user-data-fl-payload 15・placed-fl-payload 0・unplaced-fl-payload 0（151 + 2 + 5 + 15 + 0 + 0 = 173）。
- 照合: 展開 27,401 件（EXTRACTS.tsv の written）+ 残余 173 件 = 全 OP_EXTRACTFILE 27,574 件（OPCODES.tsv の opcode 20）。`--classify-residuals` が fail-closed で確かめ、この作業環境で終了コード 0 で通った。
- 未解決の NSIS トークン: 展開表の guest は 0 件（`assertSafeGuest` の判定）。

## 「配置済み 16 件」について

旧版の文書には「配置済み 16 件」という記述があったが、これは配置（展開）の件数ではない。実測で配置された（placed-fl-payload の）件数は 0 件である。

旧版の記録で未配置（unplaced）だった 16 件は、現在は次の 2 つの分類に入る。この 2 つの合計が 16 件である。

- user-data-fl-payload 15 件: 下表の 412・416〜436 の偶数（11 件）・440・444・448。登録変数 `$0` の下の FL の共有 User Data（DirectWave・FPC・Harmor・Loops）で、展開しない。
- installer-only 1 件: 59493（`$TEMP\FLMobileAd.bmp`）。インストーラ専用。

この分類は、受け入れ条件（unplaced-fl-payload 0 件、user-data-fl-payload 15 件、59493 は installer-only）と一致する。

| entry | 宛先（表の target 列） | 件数・バイト数 | 復元ツリーの reason・stop | class |
| --- | --- | --- | --- | --- |
| 412 | `$0\DirectWave\Orchestral\Strings\Mellotron_02.dwp` | 1 件・19142 | user-data-outside-section・（空） | user-data-fl-payload |
| 416〜436（偶数） | `$0\DirectWave\Orchestral\Strings\Mellotron_02\SYM_STR_*.wav` | 11 件・285764〜345764 | user-data-outside-section・（空） | user-data-fl-payload |
| 440・444・448 | `$0\FPC\placeholder.txt`・`$0\Harmor\placeholder.txt`・`$0\Loops\placeholder.txt` | 3 件・0 | user-data-outside-section・（空） | user-data-fl-payload |
| 59493 | `$TEMP\FLMobileAd.bmp`（復元ツリーの target は `$0 -> $TEMP\FLMobileAd.bmp`） | 1 件・185778 | outside-section・temp-or-pluginsdir | installer-only |

## 停止理由の語について

- 旧版の文書の表にあった停止理由の語のうち、現在のリポジトリ（`app/`・`tools/`・`guard/`・`spec/` と文書）に無い語は引用しない（検索で 0 件）。旧版の表の「停止理由」列も採らない。
- 現在の `app/scripts/lib/nsis-script.mjs` と `tools/installer-files.mjs` が出す停止理由は、`underscore-outdir`・`underscore-outdir-value`・`temp-or-pluginsdir`・`outside-instdir`・`unsafe-segment`・`user-data`・`unsafe-guest`・`masked-name`・`jump-target:<t>`・`outdir-assigned`・`no-setoutpath`・`no-assignment` などである。
- 上の表の reason・stop 列は、この作業環境の復元ツリーの `RESIDUALS.tsv` の実測である。その RESIDUALS.tsv を作った walker が現在の HEAD と同じ版かは、この環境では確かめられない。CI の `extract-resources` の結果と照合すること。

## 旧版からの変化

| class | 旧版（#2954 の文書の記録） | 現在 |
| --- | --- | --- |
| installer-only | 148 | 151 |
| in-tree | 4 | 2 |
| installer-or-os-only | 5 | 5 |
| user-data-fl-payload | — | 15 |
| unplaced-fl-payload | 16 | 0 |

- unplaced 16 件 → user-data 15 件と installer-only 1 件（59493）。この変化は上の分類で説明がつく。
- 現在の in-tree は 2 件（entry 58923 `FL Studio VSTi (Multi).dll`・58925 `FL Studio VSTi.dll`）。
- entry 59704・59725（`FLEngine_x64.dll -> $TEMP\FLEngine_x64.dll`）は sha256 が展開ツリーの `FLEngine_x64.dll`（`b2c64da4…`）と一致するが、宛先が `$TEMP` なので、TEMP・PLUGINSDIR を先に判定する規則で installer-only に入る。
- 表の合計から見ると、旧版でこの 2 件が in-tree だったことになる。ただし旧版は entry 別の一覧を残していないので、確かめられない。

## OS 用の 5 件（installer-or-os-only）

| entry | 名前（表の target） | バイト数 | 判断 |
| --- | --- | --- | --- |
| 24 | `ILWASAPI2ASIO.dll` | 396800 | ASIO ドライバ DLL（Windows 専用） |
| 26 | `ILWASAPI2ASIO_x64.dll` | 531456 | ASIO ドライバ DLL（Windows 専用、64 ビット） |
| 28 | `registerAsioDriver.bat` | 124 | ASIO の登録用 .bat（Windows 専用） |
| 30 | `unregisterAsioDriver.bat` | 134 | ASIO の解除用 .bat（Windows 専用） |
| 58 | `$v38\uninstall.exe`（復元ツリーの target は `uninstall.exe -> $v38\uninstall.exe`） | 949976 | Windows 用のアンインストーラ。展開ツリーの同名の uninstall.exe（4128008 バイト）とは別の物 |

- 5 件の sha256 は `tools/installer-files.mjs` の `OS_ONLY_SHA256`（262〜273 行）に固定してある。この集合は導入時のコミット `964989bc`（#2954。コミットのハッシュであり、sha256 ではない）で入った。この集合を読むのは、セクション外の宛先（`placedGuestOf`・`inspectPlacedOutside`）と残余の分類（`collectResidualExtracts`・`classifyResiduals`）の既定値だけで、セクション内の展開は読まない。
- 5 件の sha256 は、展開表 `inputs/installer-files.tsv` にも `lift/out-app/host-extra/resources/MANIFEST.tsv` にも 0 件である（確認済み）。同梱する物は落ちていない。
- 5 件の宛先は FL の機能に要る物ではない（プラグイン・データ・言語・テーマ・テンプレートではない）。

## 展開表の確定（inputs/installer-files.tsv）

- 見出しは `guest`・`bytes`・`sha256`・`kind`・`imports`。全 27,401 行で、bytes は 10 進数、sha256 は 64 桁の小文字 16 進数、kind は拡張子と一致する。
- dll・exe の行は imports を持つ。例外は `Shared\Python\python3.dll` の 1 件だけで、PE として読んでも import の名前が取れない（`peImports` が空）。
- 未解決の NSIS トークンを含む guest（`$0` など）は `assertSafeGuest` が拒否するため、表を書く前に落ちる。この版の表に、そのような行は無い。
- 残余の target 列（診断用の実測値。`$0\...`・`$TEMP\...`・`$v38\...`）は残余表に残す。展開表の guest には入れない。

## 前提と未確認

1. 実物のインストーラ（`flstudio_win64_26.1.7.5653.exe`）はこの作業環境に無い。再抽出はせず、復元ツリーの `MANIFEST.tsv`・`RESIDUALS.tsv`・`EXTRACTS.tsv`・`OPCODES.tsv` を入力にした。復元ツリーが HEAD の walker で作られたかは、ローカルでは確かめられない。CI の `extract-resources` の結果と照合すること。
2. 配置済みの件数は実測で 0 件である。旧版の「配置済み」の数字は、この版の根拠にしない。
3. PR の件名は Issue の題名である（`tools/harness/worker/open-pr.sh` の 59 行目で題名を作り、123 行目の `gh pr create --title` に渡す）。作業者の commit 件名に付く `(Closes #N)` は PR の件名ではない（80 行目）。この作業環境では `gh` が未認証のため、Issue の題名を確かめられない。マージ前に、Issue の題名と本文の件数が上の実測（未配置 0 件・user-data-fl-payload 15 件・installer-only 1 件（59493））と合っているかを確かめること。
4. `tools/e2e/features/generated/resources.tsv` は、この表から `tools/e2e/lib/inventory.mjs` の `resourceRows` と `toTsv` で作り直した（入力は `inputs/installer-files.tsv` だけ。`origin/main` の表から作ると既存のスナップショットとバイト単位で一致することを確かめた）。変わるのは言語 7 行の大きさ（`B` の前）だけである。

## 再生成と確認の手順

1. 復元ツリーを更新したら、上の 2 つのコマンドを同じ復元ツリーに対して実行し、コミット済みの表と `cmp` で一致することを確かめる。表を手で編集しない。
2. `spec/installer-files.test.mjs` の 10 節は、コミット済みの表を読んで次を確かめる: 未配置 0 件・user-data 15 件・59493 は $TEMP 宛ての installer-only・OS 用 5 件・未解決トークン 0 件・dll・exe の imports（例外は python3.dll の 1 件）・分類のドリフト 0 件・27,401 + 173 = 27,574 件。
