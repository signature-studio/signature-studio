# #2954: 復元ツリーの残余分類が止まる理由（実測）

## 結論

- `inputs/installer-residuals.tsv` は作らない。残余の分類は未配置 16 件で止まり、`--classify-residuals` は終了コード 1 で表を書かない（fail-closed）。
- `OS_ONLY_SHA256` へ 5 件（entry 24・26・28・30・58）を注入した。origin/main では空の `new Map()` だった。
- 未配置 16 件は Windows 専用の証拠が無く、宛先も導けない。sha256 や宛先は推測で埋めていない。OS 用の注入だけでは表は作れない。
- #2954 は完了していない。表が生成されるまで #2954 と #2943 を完了扱いにしない。
- 前の版の「opcode 10 が分類表に無い」という原因の記述は誤りだった。HEAD の `app/scripts/lib/nsis.mjs` は番号 10（`EW_SETFILEATTRIBUTES`）を分類している。この版では削除した。

## 実測（復元ツリー `lift/out-app/host-extra/resources`）

`lift/out*/` は `.gitignore` の対象で git 管理外。以下は作業者の作業ツリーでの実測。

実行: `node tools/installer-files.mjs --classify-residuals lift/out-app/host-extra/resources .tmp-residuals/out.tsv`

終了コード 1。`.tmp-residuals/out.tsv` は作られていない。

RESIDUALS.tsv（173 行）の分類（`classifyResiduals`）:

| class | 件数 |
| --- | --- |
| installer-only | 148 |
| in-tree | 4 |
| installer-or-os-only | 5 |
| placed-fl-payload | 0 |
| unplaced-fl-payload | 16 |

### 未配置の 16 件

全件 location は outside-section、reason は outside-section。stop は RESIDUALS.tsv の値。

| entry | target | バイト数 | stop | 判断 |
| --- | --- | --- | --- | --- |
| 412 | Mellotron_02.dwp | 19142 | outdir-token | FL の機能データ（プリセット）。OS 用ではない |
| 416 | SYM_STR_C_2.wav | 329380 | outdir-token | FL の機能データ（サンプル） |
| 418 | SYM_STR_C_3.wav | 336980 | outdir-token | 同上 |
| 420 | SYM_STR_C_4.wav | 321764 | outdir-token | 同上 |
| 422 | SYM_STR_C_5.wav | 317764 | outdir-token | 同上 |
| 424 | SYM_STR_C_6.wav | 325764 | outdir-token | 同上 |
| 426 | SYM_STR_C_7.wav | 325364 | outdir-token | 同上 |
| 428 | SYM_STR_F_2.wav | 330980 | outdir-token | 同上 |
| 430 | SYM_STR_F_3.wav | 297764 | jump-target:430 | 同上 |
| 432 | SYM_STR_F_4.wav | 345764 | jump-target:430 | 同上 |
| 434 | SYM_STR_F_5.wav | 285764 | jump-target:430 | 同上 |
| 436 | SYM_STR_F_6.wav | 319172 | jump-target:430 | 同上 |
| 440 | placeholder.txt | 0 | outdir-token | 0 バイト。Windows 専用と判断する根拠は無い |
| 444 | placeholder.txt | 0 | outdir-token | 同上 |
| 448 | placeholder.txt | 0 | outdir-token | 同上 |
| 59493 | `$0`（登録変数） | 185778 | jump-target:59493 | 宛先未解決。推測で補わない |

### 停止理由の意味（`app/scripts/lib/nsis-script.mjs`）

- `outdir-token`（11 件）: 抽出の直前の SetOutPath の先が `$OUTDIR` を含む。walker は `$OUTDIR` の値を追わないので、宛先を導けない（`outdirAt`）。
- `jump-target:430`（4 件）: SetOutPath から抽出までの間に、飛び先 430 がある（`setOutPathOf`）。
- `jump-target:59493`（1 件）: 登録変数 `$0` の代入（59492）と抽出（59493）の間に飛び先があり、代入の値が全経路で成り立つとは言えない（`assignmentOf`）。

これらの語は HEAD の walker と同じ。ただし、この復元ツリーの RESIDUALS.tsv を作った walker が HEAD と同じかは未確認。

### OS 用の 5 件（注入）

| entry | 名前 | バイト数 | stop | 判断 |
| --- | --- | --- | --- | --- |
| 24 | ILWASAPI2ASIO.dll | 396800 | jump-target:23 | ASIO ドライバ DLL（Windows 専用） |
| 26 | ILWASAPI2ASIO_x64.dll | 531456 | jump-target:23 | ASIO ドライバ DLL（Windows 専用、64 ビット） |
| 28 | registerAsioDriver.bat | 124 | jump-target:23 | ASIO の登録用 .bat（Windows 専用） |
| 30 | unregisterAsioDriver.bat | 134 | jump-target:23 | ASIO の解除用 .bat（Windows 専用） |
| 58 | uninstall.exe | 949976 | jump-target:58 | Windows 用のアンインストーラ。展開ツリーの同名の uninstall.exe（4128008 バイト）とは別の物 |

- 5 件とも sha256 は RESIDUALS.tsv の該当 entry と一致する。
- MANIFEST.tsv に同じ sha256 の行は 0 件。同梱する物は落ちていない。
- 5 件の宛先は FL の機能に要る物ではない（プラグイン・データ・言語・テーマ・テンプレートではない）。

注入の効きどころ（レビュー指摘への対応）:

- `OS_ONLY_SHA256` を読むのは、セクション外の宛先（`placedGuestOf`・`inspectPlacedOutside`）と残余の分類（`collectResidualExtracts`・`classifyResiduals`）だけ。セクション内の展開（`inspectInstallTree`）は読まない。
- 5 件はこの木では全件 outside-section の残余なので、展開されない。
- HEAD で再抽出したときに、5 件のいずれかの sha256 が展開表（`inputs/installer-files.tsv`）か MANIFEST.tsv に現れれば、同梱されてしまう。再抽出後に、この 5 件の sha256 が表と MANIFEST に無いことを確かめること。

## 作らなかったもの

- `inputs/installer-residuals.tsv`: 未配置 16 件があるため生成されない（fail-closed。表は手で編集しない）。
- 手順 8 の「コミット済みの表の検査」: 表が無いので追加していない。表を作る後続の作業で、その検査を追加する。

## 前提と未確認

1. 復元ツリーの RESIDUALS.tsv を作った walker の commit は未確認。HEAD の walker で再抽出した結果と一致するかは未確認。この文書の結論はこの木の実測で、HEAD の再抽出で確かめるまで最終結論ではない。
2. 配置済み 13 件という期待値は、この木では確かめられない（placed-fl-payload は 0 件）。
3. PR のコミット件名には `tools/harness/worker/open-pr.sh` が「(Closes #2954)」を付ける。作業者の commit 文言では止められないので、マージすると #2954 が閉じ得る。マージする人が件名から閉じるキーワードを外すか、マージ後に Issue を開き直すこと。

## 次の手順

1. outdir-token（11 件）は、`$OUTDIR` の値を walker で追う変更が要る。jump-target（5 件）は、飛び先の扱いを変えるかどうかの判断が要る。どちらも walker の変更なので、別の Issue にする。
2. HEAD で CI が再抽出した後、同じコマンドで未配置 0 件・配置済みの件数を確かめる。そのうえで `inputs/installer-residuals.tsv` を `tools/installer-files.mjs --classify-residuals` で生成し、表の検査（未配置 0 件・配置済み件数・target に未解決の NSIS トークン 0 件）を spec に加える。
3. 表ができるまで #2954 と #2943 は完了扱いにしない。
