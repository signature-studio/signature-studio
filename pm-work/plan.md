# 計画: 完成までに必ず達成する 6 つの課題(指示一覧 L-033)

監査・受付が作る。survey の結果が読めたら、課題と受け入れの条件を直す。

## ① 目的と完成の条件

- 目的: 依頼者の指示 L-033 の 6 つ(C-1〜C-6)を、プロダクトの完成までに全て達成する。今すぐ着手する必要はない(依頼者の指示)。
- 完成の条件: C-1〜C-6 の全てが「受理」されること。受理は、実測の出力つきで、下の受け入れの条件(案)を満たすこと。
- 判定の語は「受理」「差し戻し」「未確認」のいずれか。作業者の報告に「達成」「直った」とは書かない。
- 目標(AGENTS.md): P1 起動 10 秒以内、P2 UI 120 fps、P3 Song Mode で音が途切れない。ぶつかるときは P3、P2、P1、サイズの順。
- 共通の制約: 製品に新しい環境変数・#ifdef・URL パラメータ・ビルド変数を足さない。オプトインを作らない(指示一覧 L-002)。Python は調査と検証だけ(L-008)。製品の実測は Actions の作業ジョブで行う(L-009)。
- 受け入れの条件は、この版では「案」。survey の結果で直す。

## ② 課題(C-1〜C-6)

依頼者の言葉の要点、関係する目標、コードから分かる現状(パスと行番号つき。推定は推定と書く)、実測、前提、受け入れの条件(案)の順に書く。

| 課題 | 依頼者の言葉の要点 | 関係する目標 | 実測 | 現在の実装・追跡状況（2026-12-08 監査・L-121 自律修復方針反映済み） |
|---|---|---|---|---|
| C-1 | HiDPI に対応しておらず、画面がぼやける | P2 | survey-c1-hidpi | **基本実装済み（`#1347`・`#1593` クローズ、Tier-1 `r01` DPR 1/2 稼働中。再実装起票不要／最終受理の DPR 1.5・P3 確認は `#1609` 完了後）** |
| C-2 | 画面の描画が音声処理を圧迫する。Worker 分離は完了していないのか | P3(最優先)、P2 | survey-c2-worker-split | **Worker 分離は実装済み（`ss-engine`/`ss-render`/`AudioWorklet`）／P3・P2 性能目標は `#1609`・`#1610`（Open）で進行中（重複起票不要）** |
| C-3 | 言語パック・テーマ・プロジェクトテンプレートなど、FL Studio 自体が必要とする物が揃っていない | P1、機能 | survey-c3-fl-resources | **配信基盤・テーマ・テンプレート・デモ曲は実装済み（`#1395` クローズ、`r10`/`r03` 稼働中、run `47363950773` で `r11` のドイツ語切替後リロードもエンジン停止なし確認済み。残件は `r11` の英語固定 `/^Language/` 照合修正・Browser コンソールエラー確認と差分 0 確認）** |
| C-4 | 内蔵のエフェクトとインストゥルメントが 1 つも無い(目標は約 141。L-034) | P1、P3 | survey-c4-builtin-plugins | **基盤・1 プラグイン 1 wasm 完了（`lift/plugins/` 34 ディレクトリ〔エフェクト本体 29 件・インストゥルメント本体 1 件・補助 4 件〕＋`modules.tsv` の `fruity_delay2_x64.dll` 1 件＝着地済みエフェクト本体 計 30 件）／レガシー複数プラグインバッチ（`#1604`・`#1605`・`#1642`〜`#1651`・`#1659`・`#1660`・`#1683`・`#1684`）は 70 分上限で失敗するため `pm-triage` の `splits` で 1 プラグイン = 1 `M` タスクへ自律分割する（C-5 `#1598` 分割と `#1723`/`#1725`/`#1726`/`#1727` の `unblocks` を最優先）。新規起票も必ず 1 プラグイン = 1 `M` タスク（バッチ起票禁止）** |
| C-5 | Serum 2・OTT など、多数の外部プラグインが無い | P3 | survey-c5-external-plugins | **【最優先製品課題】調査・単体ホスト検証完了（`#1336`〜`#1338`・`#1569`・`#1572`・`#1576` クローズ）／旧 `#1598` は `#1599`（FLEX）待ちでコメント 0 件のまま停滞した XL モノリスのため、`pm-triage` が `splits` で `#1599` 非依存の Stage 1（`Fruity Wrapper_x64.dll` 基盤 `L` 即時 `Ready`）→ Stage 2（Serum 2・Vital・OTT・R2 SHA-256 照合取得パイプライン・Fresh Air・GClip・Kilohearts 個別 `M` 群、`blocked_by_local: [0]`）へ最優先で自律分割・置換する** |
| C-6 | Tempo・Song Position・Pattern Selector などトップバーのコンテキストメニューが機能しない | P2 | survey-c6-topbar-menus | **実装済み（`#1346`・`#1311` クローズ、Tier-1 `r16-topbar-menu-value` 稼働中。新規実装起票不要）** |

### C-1 HiDPI(画面がぼやける)

- 現状(コードから):
  - デスクトップの canvas の描画バッファは、guest 画面の画素数である(app/src/ui/desktop.ts:24〜25)。CSS の大きさは、guest 画面の大きさに拡大率を掛けた値である(同 47〜50 行)。
  - guest 画面は、ビューポート(stage)の CSS px の大きさに合わせる(app/src/main.ts:260〜276)。コメントは「guest 1 pixel = CSS 1 pixel。ブラウザが canvas を devicePixelRatio で拡大する」(app/src/ui/screen-fit.ts:3〜4。drawScale は 57〜60 行)。
  - devicePixelRatio は表示と記録にだけ使い、描画の大きさには掛けていない(app/src/main.ts:265・275・349。app/shared/perf.ts:331 は記録のみ)。
  - 推定: 拡大率 2 の画面では、canvas がブラウザで 2 倍に引き伸ばされ、ぼやける。
- 実測が要ること: 拡大率 2 の headless Chrome で、canvas の幅 ÷(CSS の幅 × 拡大率)を測る(survey-c1-hidpi)。
- 前提: 画素数を増やすと、描画の所要が増える(推定)。C-2 の後に行う。
- 受け入れの条件(案): 拡大率 2 と 1.5 で、canvas の幅と高さが CSS の大きさ × 拡大率(±1 画素)に一致する。C-2 の受理の後に、P3 の underrun が 0 であることを確かめる。
- **現在の実装状況（2026-12-04 `main` `118ab0f4` 監査済み — 基本実装の再起票不要）**:
  - `app/src/ui/screen-fit.ts`（`chooseGuestScreen`）・`app/src/ui/desktop.ts` で CSS サイズ × `devicePixelRatio` の物理ピクセル描画および `1 / devicePixelRatio` 等倍表示を実装済み（`#1347` クローズ）。`#1593`（PR `#1600`）で 2D `ImageData` フォールバックも廃止し WebGL2 ゼロコピー描画（`app/src/engine/desk-gl.ts`）へ一本化済み（L-107）。カーソル HiDPI も L-087 確認済み（`smoke/cursor-size.mjs` は `expectFail: null`）。
  - Tier-1 回帰 E2E `tools/e2e/scenarios/regression/r01-hidpi-edge-and-text.mjs`（`expectFail: null`）が DPR 1・2 で常時検証中。最終受理の残り条件である DPR 1.5 の実測確認および C-2 受理後の P3 underrun=0 確認は、`#1609`（P3）完了後の最終検証フェーズで追跡する（HiDPI 基本実装の重複起票は不要）。

### C-2 描画が音声を圧迫しない(Worker 分離の完了)

- 現状(コードから。答え: 分離は途中である):
  - ページ(メインスレッド)、エンジンの Worker(ss-engine)、音声の出力(AudioWorklet)は分かれている(app/src/engine/client.ts:75、app/src/audio/page-audio.ts:159)。
  - しかし、エンジン(wasm)、デスクトップの合成と提示(app/src/engine/worker.ts:381 の deskTick)、音声の書き込み(lift/runtime/ss_audio_transport.c:54)、音声の実時間の待ち(同 108 行)は、同じ ss-engine の Worker のイベントループで動く。
  - ゲストの複数のスレッドも、1 つのホストのスレッドで協調して動く(lift/runtime/ss_thread.h:1〜6)。
- 実測が要ること: スレッドの配置(CDP の Target の数と Worker の URL)と、描画の所要(window.__app.deskStats の composeMs・putMs)(survey-c2-worker-split)。P3 の underrun は、所定のプロジェクトが runner に無いので、未確認になる。
- 前提: P3 の所定のプロジェクトは依頼者の個人のファイルで、runner に無い。入力が無いと作業者は報告して止まる。
- 受け入れの条件(案): (a) 描画の合成と提示が、音声の書き込みと別の Worker で動く(実測: Target の数と、Worker の URL)。(b) P3 の実測(所定のプロジェクト、Song Mode、n=3)で underrun が 0。
- **現在の実装状況（2026-12-04 `main` `118ab0f4` 監査済み — Worker 分離実装済み、性能目標は `#1609`/`#1610` で進行中、重複起票不要）**:
  - Worker 分離実装済み（`app/src/engine/client.ts`）: エンジン Worker（`app/src/engine/worker.ts`、`ss-engine`）＋ゲストスレッド用 `pthread-worker.ts`、描画専用 Worker（`app/src/engine/render-worker.ts`、`ss-render`、OffscreenCanvas + WebGL2 `desk-gl.ts` ゼロコピー提示）、遅延 I/O Worker（`chunk-io-worker.ts`）、音声出力 `AudioWorklet`（`app/src/audio/page-audio.ts`）に分離済み。
  - Tier-1 回帰 E2E `r17-mouse-1000hz-no-dropout.mjs`・`r18-startup-no-dropout-10s.mjs`（双方 `expectFail: null`）および `tools/perf-gate/run.mjs`（`p3.underrunQuanta == 0`）稼働中。P3 実音・1000 Hz マウス条件の underrun 0 は Open Issue `#1609`、P2 120 fps は Open Issue `#1610` で対応中。

### C-3 FL 自体が必要とする物(言語パック・テーマ・プロジェクトテンプレート)

- 現状(コードから):
  - seed の表(lift/harness/seeds/vfs-seed-idle1.tsv、247 行)には、言語パックが en.svg の 1 件(239 行)、テーマが Artwork\Skins\Default の 3 件(24〜26 行)、テンプレートは Data\Templates\ のディレクトリだけ(18 行。ファイルは 0 件)、既定のプロジェクトが Data\System\Empty.flp の 1 件(161 行)、デモが NewStuff.flp の 1 件(30 行)。
  - 抽出は app/scripts/extract-installer.mjs。作業ジョブが持つ抽出ツリーは、DLL の表と seed の行の物だけ(extract ステップ)。
- 未確認: インストーラの全件の一覧。runner に無い(R2 のキーは extract ジョブにだけある)。必要な全件の数。
- 実測が要ること: seed の行と抽出ツリーの突き合わせ、起動時に見つからないパスの記録(survey-c3-fl-resources)。
- 前提: 共通の前提の inventory(インストーラの一覧)。作る経路と実現可能性は、下の「共通の前提」の節。
- 配信の方針の分類: 起動前に取る物(配信の方針 L-035)。今の bundle では seed pack に入る(app/scripts/pack-seed.mjs の 1〜7 行: 「the guest runs の前にハーネスが読むホストファイル」を 1 つにまとめる。seed pack は 20780949 B。run 44673024703 の判定の出力)。言語・テーマ・テンプレートが、そのうち何バイトかは、survey-c3 で測る(推定: seed の行の中に在る)。
- 受け入れの条件(案): 全件の一覧と抽出ツリーの差が 0。起動時の「見つからない」が 0。言語・テーマ・テンプレートの件数が一覧と一致する。起動前の取得に含まれ、P1 の 10 秒を超えない。
- **現在の実装状況（2026-12-04 `main` `118ab0f4` 監査済み — 基本リソース配信は実装済み、重複起票不要）**:
  - インストーラ全件一覧 `inputs/installer-files.tsv`（27,403 行）確定済み。`ci/resources-prefixes.txt` により `System\Languages\`・`Artwork\`・`Data\Templates\`・`Data\Demo projects\`・`Data\System\`・`Data\Projects\` 等を抽出し VFS へ配信済み。`lift/plugins/ilsvg/`（`ILSvg_x64.dll`）も lift 済み（`#1395` クローズ）。
  - Tier-1 回帰 E2E `r10-theme-switch-all-13.mjs`（全 13 テーマ、`expectFail` 指定なし・常時ゲート有効）・`r03-open-demo-project.mjs`（`expectFail: null`）・`smoke/file-open-demo.mjs`（`expectFail: null`）が稼働中。`r11-language-switch-all-7.mjs` は `#1395` クローズ後の run `47363950773`（`regression-dpr1`）で `de` リロードがエンジン停止なく通過済みであり、残件はドイツ語切替後に英語見出し `/^Language/`（`r11-language-switch-all-7.mjs:80`）を探す E2E 実装の多言語対応、Browser コンソールエラー 0 件確認、旧 `#1395` 印の精査（`tools/e2e/scenarios/regression/common.mjs:19`）、および最終受理時のインベントリ差分 0 確認。

### C-4 内蔵のエフェクトとインストゥルメント(目標 約 141)

- 依頼者の言葉: 「100 以上の内蔵エフェクトやインストゥルメントは 1 つも存在しない」(L-033)。是正(L-034): 内蔵のエフェクトは `Plugins\Fruity\Effects` に約 90 件、インストゥルメントは `Plugins\Fruity\Generators` に約 51 件ある。依頼者の手元の版の数で、lift 対象の版とは ±2 ほど違いうる。
- 目標: 約 141(効果 約 90 + インストゥルメント 約 51)。OpenGL を使う VFX 系は後回しにしてよい。それ以外の内蔵プラグインは、全て lift の対象。
- 進み具合(目標ではない): lift の対象になっている内蔵は 3 件(Fruity Balance・Fruity Filter・Fruity Delay 2。lift/harness/b2d2/modules.tsv の 8〜10 行)。進み具合は「3 / 約 141」。分母は inventory で確かめる(下の共通の前提)。
- 現状(コードから):
  - lift の対象の表は 10 行(lift/harness/b2d2/modules.tsv)。残りはエンジンのライブラリ(dsp・Blend2D・QuickFontCache・FreeType・ILTools・oggio・elastique)。hyb の対象は 8 行(lift/harness/hyb/hyb-args.tsv)で、Fruity を含まない。
  - インストゥルメントの DLL は 0 件(ci/extract-dlls.tsv に無い。seed の Plugins\Fruity\Generators は GM CCs.txt の 1 件だけ。seed の 4 行)。
  - 直接 wasm にした関数は 4327 件(lift/harness/hyb/lowered-all.txt。2026-11-21 の push の時点)。
- 未確認: 約 141 は依頼者の申告で、実測ではない。インストーラの一覧(inventory)で確かめるまで、全件の数は未確認。
- 実測が要ること: 表の行数と、抽出ツリーにある DLL の数(survey-c4-builtin-plugins)。1 件を足す手数の履歴(同 task の手順 7)。全件数は inventory が要る。
- 前提: 共通の前提の inventory(約 141 の一覧はそこから作る)。UI から選べるかは、C-6 のメニューが出るまで確かめられない。内蔵を増やすと、lift と lower ステップの時間が増える(推定)。
- 方式(配信の方針 L-035 に従う): 1 プラグイン 1 wasm で試行し、起動後にバックグラウンドで取る。inventory から、1 DLL につき 1 タスクを作る。lower と同じく、型を queue/kinds/ に足し、生成器の入力に一覧を置く。Fruity の効果は共通の hook 点(lift/harness/hooks/fruity-delphi-effect-hook-points.txt)を使うので、共通の部分を直すと他にも効く可能性がある(推定。survey で確かめる)。
- 論点(解決は survey と inventory の後): 約 141 件を 1 つのエンジンの wasm に入れると、大きさと起動(P1 の 10 秒)に効く。エンジン本体の wasm の大きさは、runner の実測で 165848536 バイト(`engine wasm  165848536 B`。165,848,536 バイト、圧縮 br で 17,510,392 バイト)。出典: run 44673024703(worker lower-0xe40550)の判定の出力(成果物 judge.txt)の `engine wasm` の行。同じ行は Issue #81 のコメントにも在る。同じ行は、run 44672756722(lower-0x6f0530。Issue #45)、44672998002(lower-0x7205c0。Issue #74)、44672617908(lower-0xddf630。Issue #24)でも得られ、範囲は 165,820,907〜165,848,536 バイト。依頼者の見立てでは、lower で直接 wasm にする関数が増えるたびに数十 KB 変わる。この見立ては、関数の数と照合していない(推定)。.gitignore(4 行と 30 行)の 143 MB は、それより前の版の数字とみられる(推定)。配信の方針(L-035)では、プラグインは起動後に取るので、起動前の wasm には入れない。1 プラグイン 1 wasm の分け方(今の engine wasm に、どのモジュールの lift 済みの関数が何件入っているか)は、survey-c4 の読みで決める。優先は P3、P2、P1、サイズの順。
- 後回しの VFX 系(案): DLL の PE の import に OpenGL の DLL(opengl32 など)を含む物。一覧と理由を計画に書き、着手の条件は survey の結果で決める。
- 受け入れの条件(案): (a) 目標の全件(後回しの VFX 系を除く)について、inventory の各 DLL に、ci/extract-dlls.tsv の行(SHA-256 つき)と、lift 対象の表の行と、hook 点が在る。(b) 全件が lift・compile・link を通る。(c) 全件が起動確認で通る(state が engine-idle、standIn が false、error が null)。(d) 各種類で 1 件以上が UI から選べる(C-6 の後)。(e) 後回しの VFX 系は、名前の一覧と理由(OpenGL)が計画に在る。(f) 各プラグインの wasm が、起動後のバックグラウンド取得で届き、起動(P1)を遅らせない。
- 最初の 1 件(配信の方針の試行): 3 件の Fruity(Balance・Filter・Delay 2)のうち、Fruity Balance を案として始める。大きさは未確認。survey-c4 が測って、3 件のうち最も小さい物に替えてよい。lift/harness/hyb/lists/ には Fruity の lowered の一覧が無いので、最初の 1 件は、直接 wasm 化の一覧を作るところから始まる(推定)。
- **現在の実装状況（2026-12-08 監査済み — 基盤完了、レガシー複数プラグインバッチは `pm-triage` の `splits` で 1 プラグイン = 1 `M` タスクへ自律分割対象）**:
  - 確定インベントリ `inputs/plugin-classes.tsv`（182 行）: 内蔵エフェクト本体 91 件（うち OpenGL VFX 1 件、非 VFX 90 件）、内蔵インストゥルメント本体 51 件。後回し VFX 一覧は `inputs/vfx-deferred.tsv`（11 行）に記録済み。
  - 基盤完了: `lift/crates/ss-build/src/plugins.rs` による `lift/plugins/<name>/plugin.tsv` テーブル・Plugin database `.nfo` 自動生成（`#1484`・`#1535` クローズ、`smoke/plugin-database-*`・`smoke/plugin-manager-opens` は `expectFail: null`）、1 プラグイン 1 wasm 分離（`xmod/*.wasm`、`app/src/engine/xmod.ts`）＋起動後遅延取得（`manifest.lazy`、`#1570`・`#1574`・`#1577` クローズ）、イメージ領域拡張（`GLOBAL_BASE = 0x4800_0000`、`RM_MAX = 512`、`#1573` クローズ）、`ci/plugin-builtin-prefixes.txt`＋`tools/place-plugin-dlls.mjs`＋`plugin-builtin-*` R2 キャッシュ整備済み。
  - `main` 着地済み: `lift/plugins/` 34 ディレクトリ（エフェクト本体 29 件〔`fruity-delay-3` は `#1694` で着地済み〕・インストゥルメント本体 1 件〔`sytrus`〕・補助・共通 4 件〔`ilsvg`・`lameenc`・`plugin-manager`・`reverb`〕）＋`lift/harness/b2d2/modules.tsv` の `fruity_delay2_x64.dll` 1 件（着地済みエフェクト本体は計 30 件）。
  - **2026-12-08 レガシーバッチ自律分割方針（L-121）**: `#1599`（`FLEX_x64.dll`）は単独シンセ統合として継続するが他プラグインや C-5（`#1598`）の前提にしない。既存の複数プラグインバッチ（`#1604` 16 件・`#1605` 16 件・`#1642`〜`#1651` 4〜6 件・`#1659` 4 件・`#1660` 2 件・`#1683` 4 件/コメント 77 件・`#1684` 4 件/コメント 77 件）は `agent-v2.yml` の 70 分上限を構造的に超過するため、`pm-triage` が `splits` で 1 プラグイン = 1 `M` タスクへ自律分割して旧バッチを `not_planned` クローズする（実行順は **(1) C-5 `#1598` 分割**、**(2) 停滞前提バグ修正 `#1723`・`#1725`・`#1726`・`#1727` の `unblocks`** を最優先とし、その後 C-4 レガシーバッチを順次分割）。
  - **未着手・即時並列起票可能な非重複プラグイン棚卸し一覧（`inputs/plugin-classes.tsv` と `inputs/vfx-deferred.tsv` に基づく実査済み。以下の `B1`〜`B6`・`G1`〜`G5` は棚卸し上の分類見出しでありバッチタスク単位ではない。C-4 内蔵プラグインの起票および既存バッチ分割は `agent-v2.yml` の 70 分 `agent` ステップ枠内完走（run `47654657543` `#1683`・run `47654656998` `#1684` で 4 プラグインバッチが 70 分超過した実測に基づく）と 60 並列ランナー活用（L-117・L-118・L-121）のため、必ず 1 プラグイン = 1 `M` タスクとして独立起票・分割する。各タスクは `lift/plugins/<slug>/plugin.tsv` のみ追加しファイル競合は Merge Queue で処理する。参照先: `lift/plugins/sytrus/plugin.tsv`・`inputs/plugin-classes.tsv`・`inputs/plugin-hooks.tsv`・`tools/place-plugin-dlls.mjs`・`tools/plugin-run/run.mjs`・`tools/boot-check/boot-bundle.mjs`・`tools/smoke/welcome-flow.mjs`）**:
    - **C-4 内蔵エフェクト全 91 件の完全内訳（`inputs/plugin-classes.tsv` `Effects` 本体 91 行＝着地済み 30 件＋OpenGL VFX 後回し 1 件 `zgameeditor-visualizer`＋`Vocodex` 内蔵キャリア 1 件〔`Plugins\Fruity\Effects\Vocodex\Synthesizer\Sytrus_x64.dll`、`vocodex` タスク内で扱う〕＋下記未着地 59 件〔B1〜B6 31 件＋個別追跡 12 件＋旧 `#1605` 第 1 段 16 件〕。`#1605`・`#1642`〜`#1651`・`#1659`・`#1660`・`#1683`・`#1684` の旧バッチ内訳も含め、すべて 1 件ずつ独立 `M` タスクで分割・起票）**:
      - **エフェクト棚卸し区分 B1（5 件・各 1 件を独立 `M` タスクで起票）**: `fruity-db-meter`・`gross-beat`・`hardcore`・`hyper-chorus`・`low-lifter`
      - **エフェクト棚卸し区分 B2（5 件・各 1 件を独立 `M` タスクで起票）**: `luxeverb`・`maximus`・`multiband-delay`・`newtime`・`newtone`
      - **エフェクト棚卸し区分 B3（6 件・各 1 件を独立 `M` タスクで起票）**: `pitch-shifter`・`pitcher`・`razer-chroma`・`soundgoodizer`・`spreader`・`transient-processor`
      - **エフェクト棚卸し区分 B4（5 件・各 1 件を独立 `M` タスクで起票）**: `edison`・`transmitter`・`transporter`・`tuner`・`vintage-chorus`
      - **エフェクト棚卸し区分 B5（5 件・各 1 件を独立 `M` タスクで起票）**: `vintage-phaser`・`vocodex`・`wave-candy`・`vfx-color-mapper`・`vfx-envelope`
      - **エフェクト棚卸し区分 B6（5 件・各 1 件を独立 `M` タスクで起票）**: `vfx-key-mapper`・`vfx-keyboard-splitter`・`vfx-level-scaler`・`vfx-script`・`vfx-sequencer`
      - **エフェクト個別追跡（12 件、`fruity-delay-3` は `#1694` で着地済み）**: `patcher`（1 件、Effects/Generators 共通・単独タスク）、`fruity-wrapper`（1 件、C-5 Stage 1 の最優先独立 `L` タスクで Effects/Generators 双方の `Fruity Wrapper_x64.dll` として実装）、旧除外 10 件（`control-surface`・`distructor` は旧 2 プラグインバッチ `#1660` の分割対象。残り 8 件 `frequency-splitter`・`fruity-bass-boost`・`fruity-big-clock`・`fruity-html-notebook`・`fruity-lsd`・`fruity-notebook`・`fruity-parametric-eq-2`・`fruity-peak-controller` は旧 `#1546` が未着地のまま `NOT_PLANNED` クローズ済みのため、現行 `HEAD` 実コードを読み取り専用で確認のうえ原因修正＋追加タスクを 1 プラグイン = 1 `M` タスクで起票・分割する）。
      - **旧 `#1605` 第 1 段分割対象（16 件・各 1 件を独立 `M` タスクで分割・起票）**: `effector`・`emphasis`・`emphasizer`・`fl-studio-mobile-rack-fx`・`frequency-shifter`・`fruity-scratcher`・`fruity-send`・`fruity-soft-clipper`・`fruity-spectroman`・`fruity-squeeze`・`fruity-stereo-enhancer`・`fruity-stereo-shaper`・`fruity-vocoder`・`fruity-waveshaper`・`fruity-x-y-controller`・`fruity-x-y-z-controller`
    - **C-4 内蔵インストゥルメント全 51 件の内訳（`inputs/plugin-classes.tsv` `Generators` 本体 51 行＝着地済み `sytrus` 1 件＋`#1599` `flex` 1 件＋C-5 Stage 1 `fruity-wrapper` 1 件＋未着地 48 件〔G1〜G5 27 件＋個別追跡 5 件＋旧 `#1604` 第 1 段 16 件〕。すべて 1 件ずつ独立 `M` タスクで分割・起票）**:
      - **インストゥルメント棚卸し区分 G1（5 件・各 1 件を独立 `M` タスクで起票）**: `fruity-granulizer`・`fruity-keyboard-controller`・`fruity-slicer`・`fruity-video-player`・`fruity-voltage-controller`
      - **インストゥルメント棚卸し区分 G2（6 件・各 1 件を独立 `M` タスクで起票）**: `gms`・`harmless`・`harmor`・`midi-out`・`minisynth`・`morphine`
      - **インストゥルメント棚卸し区分 G3（5 件・各 1 件を独立 `M` タスクで起票）**: `ogun`・`plucked`・`poizone`・`sakura`・`sawer`
      - **インストゥルメント棚卸し区分 G4（6 件・各 1 件を独立 `M` タスクで起票）**: `autogun`・`fl-studio-mobile`・`fl-studio-mobile-rack`・`rewired`・`simsynth`・`slicex`
      - **インストゥルメント棚卸し区分 G5（5 件・各 1 件を独立 `M` タスクで起票）**: `soundfont-player`・`toxic-biohazard`・`wasp`・`wasp-xt`・`wave-traveller`
      - **インストゥルメント個別追跡（5 件）**: OpenGL 補助 DLL 4 件（`fruity-slicer-2`・`kepler`・`kepler-exo`・`transistor-bass`、`inputs/vfx-deferred.tsv` に記録済み）、`patcher`（1 件、エフェクト側と重複させず単独タスクで追跡）。
      - **旧 `#1604` 第 1 段分割対象（16 件・各 1 件を独立 `M` タスクで分割・起票）**: `3x-osc`・`bassdrum`・`beepmap`・`boobass`・`dashboard`・`directwave`・`drumaxx`・`drumpad`・`fl-keys`・`fl-slayer`・`fpc`・`fruit-kick`・`fruity-dance`・`fruity-drumsynth-live`・`fruity-dx10`・`fruity-envelope-controller`
  - **独立 E2E 網羅トラック（L-082・L-118。優先順位は C-1〜C-6 の製品実装より後ろ。`topbar.tsv`・`audio.tsv` は未網羅 0 件のため除外。残り未網羅 45 件のうち単独起票対象外の `page.tsv` 1 件を除く 44 件を領域単位へ集約し、1〜4 行の細切れ起票および `.tsv` の `not covered` 理由文書き換えのみの起票を禁止。共有ホットファイル変更ゼロ、`tools/e2e/test/coverage.test.mjs` 検証）**:
    - **E2E-1（Playlist 全 10 項目網羅、`tools/e2e/features/windows.tsv`）**: `windows/playlist/{tool-select,tool-draw,tool-erase,clip-move,clip-delete,track,zoom,snap,marker,range}`（10 件）を `tools/e2e/scenarios/windows/` へ追加。
    - **E2E-2（Piano roll 全 11 項目網羅、`tools/e2e/features/windows.tsv`）**: `windows/piano/{tool-pencil,tool-select,note-add,note-move,note-delete,chord,riff,snap,zoom,undo,redo}`（11 件）を `tools/e2e/scenarios/windows/` へ追加。
    - **E2E-3（Channel Rack・Step Sequencer・Mixer・Browser・Window 操作 全 16 項目網羅、`tools/e2e/features/windows.tsv`）**: `windows/rack/{remove,solo,graph-editor}`（3 件）・`windows/step/open`（1 件）・`windows/mixer/{insert-open,insert-close,route,fx-slot,meter}`（5 件）・`windows/browser/{tab-3,tab-6,tab-7,search,preview}`（5 件）・`windows/op/{minimize,maximize}`（2 件）を領域単位（最小 5 件以上）で `tools/e2e/scenarios/windows/` へ追加。
    - **E2E-4（File + Settings 未網羅 全 7 項目一括網羅、`tools/e2e/features/file.tsv` + `tools/e2e/features/settings.tsv`）**: `file/info/project-info`・`file/import/{audio,project}`（3 件）と `settings/value/{autosave-interval,backup-enabled,audio-buffer,ui-scale-window-size}`（4 件）を 1 タスク（計 7 件）にまとめて `tools/e2e/scenarios/{file,settings}/` へ追加（`file.tsv` 単独 3 件や `settings.tsv` 単独 4 件では起票しない。なお `tools/e2e/features/page.tsv` の `page/webgl/context-loss-restore` 1 件はランナーの GPU プロセス制限に依存するため単独起票しない）。

### C-5 外部プラグイン(Serum 2・OTT・Vital)

- 依頼者の言葉の要点(2026-11-29 の是正): 作成済みの Serum 2・Vital のチャンネルを押すと、Sampler の UI しか出ない。Plugin database にも Serum 2・Vital の名前が無い。ここ数日この 2 つに何をしていたのかを問われた。
- 現状(2026-11-29 に確かめた。実測と記録):
  - 単体の VST3 ホストの wasm(別の Worker)は、Serum 2(#1336)・OTT(#1337)・Vital(#1338)の 1 ブロック(4,096 フレーム)を処理し、非無音の出力を返すところまで実測した(pm-work/findings/serum2-1336.md・c5-ott-1337.md・vital-read-1338.md)。子の Issue は、これで閉じた。
  - その wasm は FL のゲストに届いていない。app/src/plugins/ の外からの import は 0 件(grep)。Channel Rack と Plugin database からは使えない。
  - 未接続の内容(c5-ott-1337.md の 4): OTT が guest の VFS に無い(seed の表に VST3 の行が無い)・実モジュールの表(lift/harness/b2d2/modules.tsv)に無い・PE(.vst3)の配信が無い・ブラウザの WorkerHandle が無い・guest の COM 呼び出しの代理が無い。
  - Plugin database に、外部の項目を作っていない。項目は内蔵の 15 件だけ(lift/crates/ss-build/src/plugins.rs の plugin_db_rows。pm-work/findings/plugin-database-rows.md)。E2E の external-ott・external-serum-2・external-vital は expectFail '#1324' のまま。これを直す Issue は、これまで無かった。
  - Sampler の UI が出る理由: 記録が無い。推定: FL から VST3 が見えず、代替の表示になった(未検証)。
  - 入力は作業ジョブまで届く(旧記述の訂正): 外部のインストーラは、extract ジョブが R2 から取ってキャッシュに置く。作業ジョブは同じキャッシュから lift/out-app/external に置き、照合する。E2E ビルドは ss-build external を実行する。
  - 製品のプラグインの処理は、最後に 2026-11-25 に変わった(#1338 の載せ直し)。
- 設計の論点(未決。次の測定で決める):
  - 案 A: プラグインを別の Worker のホストで動かし、guest の COM 呼び出しを代理する。プラグイン自身のウィンドウを、FL のウィンドウに出しにくい。
  - 案 B: .vst3 を、内蔵のプラグインと同じ形(lift/plugins/<名前>/plugin.tsv・guest のアドレス空間の module・1 プラグイン 1 wasm の lazy)で lift し、FL の VST3 のホストの code が、LoadLibraryW → GetPluginFactory → COM を guest の中で実行する。プラグインのウィンドウは、guest の GDI で描かれる。
  - AVX: cpuid は AVX 無し・OSXSAVE 無しを答える(lift/runtime/ss_cpuid.c)。VEX 系の命令は、リフタが扱わない(vital-read-1338.md に "mnemonic outside minimal set" の行が 228 件)。プラグインが SSE の経路を選ぶかは未確認。
  - 次の測定: FL の走査(Plugin Manager の Find installed plugins)で、止まる所と欠けている物を表にする(#1569。#1324 の子。2026-11-29 に起票)。
- 完了の条件(実測。E2E と画像で確かめる。5 つ全て):
  1. Plugin database の Installed\Effects か Installed\Generators に、Serum 2・OTT・Vital の名前が出る。
  2. Channel Rack で作ったチャンネルを押すと、プラグイン自身のウィンドウが出る(Sampler の UI でない)。
  3. 1 ブロックでなく、再生で音が出る(非無音の区間を測る)。
  4. P3 の underrun が 0(所定のプロジェクト、Song Mode、n=3。C-2 の後に測る)。
  5. 各 DPR(1 と 2 など)で、プラグインのウィンドウの描画が荒れない(画像で確かめる)。
- 配信の方針(L-035): 1 プラグイン 1 wasm で、起動後に取る。PE と wasm は、起動前の取得に入れない。
- 前提: 外部のインストーラは作業ジョブに届く(上の現状)。P3 の確認は、C-2 の後に行う。
- 受け入れの条件: 上の 5 つ。
- 依頼者の追加(2026-11-29): Fresh Air・GClip・Kilohearts 系一式を lift の対象に含める(R2 の 3 つの zip。SHA-256 の正は R2 のカスタムメタデータで、extract ステップが計算値と照らす。ci/r2-inspect.txt と agent.yml の「入力の調査」)。Issue は下書き 285(pm-work/issue-drafts/wave1ck/)。起票は保留: 判定の cfhex が ci/artifacts.lock の ETag を検出するため、guard/scan.sh の扱いの判断を待つ。
- **現在の実装状況と 2026-12-08 監査（L-121 最優先製品課題 — `#1598` の自律分割が必須）**:
  - 現行 `HEAD` の確認済み基盤: 外部入力一覧 `inputs/external-plugins.tsv`（102 エントリ・103 行、`#1572` クローズ）、単体ホスト試作 `app/src/plugins/`（`ott-host.ts`・`plugin-client.ts`・`plugin-worker.ts`・`driver.ts` 等）、`Fruity Wrapper` ランタイム壁実装 `lift/runtime/ss_wall_wrp1.h`・`lift/runtime/ss_wall_wrp1.c`・`lift/harness/seeds/wrp1-imports.txt`、イメージ領域拡張（`#1573` クローズ）、`DispatchMessageW` 修正（`#1576` クローズ）、Plugin Manager 走査調査（`#1569` クローズ）、および E2E テスト定義 `tools/e2e/scenarios/plugins/external-serum-2.mjs`・`tools/e2e/scenarios/plugins/external-vital.mjs`・`tools/e2e/scenarios/plugins/external-ott.mjs`（`expectFail: '#1324'`）。`ci/artifacts.lock` の ETag 扱いも `guard/scan.sh` で解決済み。
  - **旧 `#1598` 停滞の是正と段階分割計画（`#1599` FLEX への依存ゼロ）**: 旧 Issue `#1598` は `#1599`（FLEX）に無関係ブロックされたままコメント 0 件で `Backlog` に停滞し、しかも 4 つの巨大サブシステム（Fruity Wrapper 基盤＋Serum 2＋Vital＋OTT＋Fresh Air/GClip/Kilohearts）を 1 件に詰め込んだ 70 分完走不能な XL モノリスである。`pm-triage` は最優先で `#1598` を `splits`（`drop_target_blockers: [1599]`）により `#1599` 非依存の以下の段階タスクへ自律分割し、置換作成後に旧 `#1598` を `not_planned` クローズする:
    1. **Stage 1（`L`・`blocked_by: []` — 即時 `Ready` 起動）**: `Fruity Wrapper_x64.dll`（`Plugins\Fruity\Generators\Fruity Wrapper\Fruity Wrapper_x64.dll`・`Plugins\Fruity\Effects\Fruity Wrapper\Fruity Wrapper_x64.dll`）の lift・lazy `xmod` 統合（`lift/plugins/fruity-wrapper/plugin.tsv` または Generators/Effects 分離配置、`lift/runtime/ss_wall_wrp1.{h,c}`・`lift/harness/seeds/wrp1-imports.txt` の Win32/COM/VFS VST3 ホスト境界、Plugin database 登録配管）。
    2. **Stage 2（各独立 `M` タスク・`blocked_by_local: [0]` — Stage 1 クローズ直後に全件並列実行、`L-118` 準拠）**:
       - **Serum 2 外部 VST3 統合（`M`）**: Plugin database 登録＋Channel Rack ネイティブ UI 表示（Sampler 代替解消）＋再生出力＋`tools/e2e/scenarios/plugins/external-serum-2.mjs` 通過。
       - **Vital 外部 VST3 統合（`M`）**: Plugin database 登録＋Channel Rack ネイティブ UI 表示（Sampler 代替解消）＋再生出力＋`tools/e2e/scenarios/plugins/external-vital.mjs` 通過。
       - **OTT 外部 VST3 統合（`M`）**: Plugin database 登録＋Mixer FX ネイティブ UI 表示＋音声処理＋`tools/e2e/scenarios/plugins/external-ott.mjs` 通過。
       - **R2 カスタムメタデータ SHA-256 照合取得パイプライン（`M`）**: `Fresh Air.Win.zip`・`GClipWin64.zip`・`Kilohearts Offline Installer.zip` の R2 カスタムメタデータ SHA-256 検証および展開取得整備（`L-094`・`L-095`、`inputs/external-plugins.tsv` 整合）。
       - **Fresh Air 外部 VST3 統合（`M`）**: `Fresh Air.vst3` と共有コアの lift・接続・実動検証。
       - **GClip 外部プラグイン統合（`M`）**: `GClip.dll` の lift・接続・実動検証。
       - **Kilohearts 個別プラグイン統合（各独立 `M` タスク）**: `HeartCore.core_64` 共有コア基盤および `inputs/external-plugins.tsv` の Kilohearts 系個別 VST3 を 1 モノリスにまとめず独立 `M` タスクで段階統合。

### C-6 トップバーのコンテキストメニュー

- 現状(コードから):
  - トップバーの部品(Tempo・Song Position・Pattern Selector)は、ページには無い(app/index.html:23〜27 の #toolbar は 3 つの要素だけ)。FL 本体の部品として、エンジンのウィンドウの中で描かれる。
  - 右クリックは、ページが contextmenu の既定の動作を止め(app/src/input/pointer.ts:68・104)、エンジンのウィンドウへ WM_CONTEXTMENU として届く(lift/runtime/ss_input.c:973〜993)。
  - しかし、TrackPopupMenu は何も表示せず、選ばれないまま閉じる(lift/runtime/ss_crash1_menu.c:600〜615。同 ss_crash1_menu.h:5)。これが、メニューが出ない原因の候補である(推定。実測で確かめる)。
- 実測が要ること: headless Chrome で、右クリック後の画面の差と、ログ(survey-c6-topbar-menus)。
- 前提: メニューの描画は、画面の合成(C-2 の分離)の上に載る。C-4 の UI からの選択が、このメニューに依る。
- 受け入れの条件(案): Tempo・Song Position・Pattern Selector の右クリックで、メニューが画面に出る(前後の画面の差が 0 でない)。項目を選ぶと、値が変わる(Tempo の値など)。
- **現在の実装状況（2026-12-04 `main` `118ab0f4` 監査済み — 実装済み・Tier-1 稼働中、新規実装起票不要）**:
  - 右クリック入力は `app/src/input/pointer.ts` → `lift/runtime/ss_input.c`（`WM_CONTEXTMENU`）経路で FL 本体のカスタムポップアップメニュー（`TQuickPopupMenuWindow`）を開き、項目選択で値が変化する（`#1346`・`#1311` クローズ）。Win32 `TrackPopupMenu` スタブは `lift/runtime/ss_crash1_menu.c` に残るがトップバー 3 部品は `TQuickPopupMenuWindow` を使用するため動作に影響しない。
  - Tier-1 回帰 E2E `tools/e2e/scenarios/regression/r16-topbar-menu-value.mjs`（`expectFail: null`）で Tempo・Song Position・Pattern Selector の 3 部品を継続検証中。

## 配信の方針(L-035)

依頼者の提案(指示一覧 L-035)。実現が難しいと判断した時は、方針を変えてよい(依頼者)。変えたときは、この節と「④ 更新の記録」に書く。

- 起動前に取る物(P1 の 10 秒に入る): FLEngine、言語パック、テーマ、プロジェクトテンプレートなど。FL Studio の起動に必要な wasm が揃った段階で、FL Studio は起動する。
- 起動後にバックグラウンドで取る物: プラグインとアセット。FL の起動処理が始まった時点から、順次取る。プラグインやアセットへのアクセスを起点にしない。
- 1 プラグイン 1 wasm で試行する。1 ページの Worker 数の上限に当たる可能性がある場合も、この限りではない。上限に当たるかを、この計画の中で事前に考えない。
- 現状(コードから。この方針と比べる):
  - 起動時の取得は 4 つで、すべて起動の前にまとめて取る: エンジン wasm・seed pack・DLL pack・glue(app/src/main.ts:714〜717 行)。起動前と起動後の区分は、今は無い。
  - DLL pack は 11 ファイル(FLEngine と 10 モジュール。88675800 B。run 44673024703 の判定の出力の `dll pack` の行)。エンジンへは起動引数(lift/harness/web/pack.args の --args 行)で並べて渡され、Fruity の 3 つを含む。
  - モジュールの PE の扱い: lift/runtime/ss_realmod.h の冒頭は、「ビルドが同じプログラムにリンクし、リベース・lift した第 2 の PE」を real module と呼ぶ。10 モジュールがどちらの扱いか、読みでは分からない(未確認)。
  - lowered の一覧は、モジュール別に lift/harness/hyb/lists/ の 8 件(b2d・dsp・elastique・fle・ft・ilt・oggio・qfc)。Fruity の一覧は無い。
  - 取得の先例: app/src/engine/chunk-io.ts(1〜10 行。decision 0314: 遅延の install tree の chunk を、別の I/O Worker が取り、エンジンは Atomics.wait で待つ)。プラグインごとに Worker を持つ先例: app/src/plugins/plugin-client.ts と app/src/plugins/ott-host.ts(OTT の 1 インスタンス 1 Worker)。
  - 配信: app/worker/index.ts の 2 行目(/assets/* は R2 から、単一の Range・ETag・保存された Content-Encoding で返す)。ページは app/src/bundle/loader.ts の fetchAsset(185 行)と loadPack(219 行)で、manifest の SHA-256 と大きさを検査する(verifyingStream 138 行)。
- 論点(案。依頼者の指示ではない。survey と実装で決める):
  1. 起動後の取得の順序: 何を先に取るか(内蔵の一覧の順、使われやすい物の順など)。
  2. 取得が終わる前にプラグインが使われた時の振る舞い: 待つ、その 1 つを先に取る、など。
  3. 検証と版: 各 wasm の SHA-256 と大きさを、manifest で検査する(今の loader と同じ作り)。ブラウザのキャッシュの扱い。
  4. 起動前の予算: 起動前に取る物の大きさ。今の bundle は、engine wasm 165848536 B(br 17510392 B)、seed pack 20780949 B、DLL pack 88675800 B(同じ判定の出力)。起動前に残す物と、P1 の 10 秒に入るかは、起動の実測(P1)で決める。
  5. 音声への負荷: 取得と wasm のコンパイル・インスタンス化を、音声を作る Worker の外で行う(C-2 の分離と同じ考え)。今は、取得もコンパイルも、ページのメインスレッドで行われている(app/src/main.ts:714〜717 行が loadWasm と loadPack を呼ぶ)。
  6. 1 プラグイン 1 wasm の作り方: ss-build の bundle(lift/crates/ss-build/src/main.rs の pack_step_for)と、wasm の出し方(lift/crates/ss-wasmgen)。survey-c4 で読む。
  7. Worker 数の上限: 1 プラグイン 1 wasm が上限に当たるかは、事前に考えない(依頼者の指示)。試行で当たったら、その時点で方針を見直す。

## 共通の前提: インストーラの一覧(inventory)

- 定義: インストーラ(FL Studio の exe)の中の、インストール先の全ファイルの表。列は、guest のパス、抽出先(lift/out-app/host の中の相対パス)、大きさ(バイト)、SHA-256、(DLL などの実行形式なら)import した DLL の名前。C-3 と C-4 が使う。C-5 の外部プラグインのインストーラにも使えるかは未確認(形式を確かめていない)。
- 経路(案): extract ジョブ(R2 のキーを持つ)で一覧を作り、キャッシュツリー(lift/out-app/host)の中に置く。作業ジョブは、復元されたツリーから読む。commit が要るなら、作業ジョブが queue/inputs/ にコピーして commit する(案。判定ステップで scan される)。
- 実現可能性(読みのみ。2026-11-21。この機械では製品を build・実行していない):
  1. 件数と guest パスは、既に作られている。app/scripts/lib/nsis-script.mjs の installTree(102〜124 行)は、section 0 の EXTRACTFILE のうち、インストール先の下の物を [番号, guest パス, ストリームの位置] で返す($PLUGINSDIR と $TEMP は 118 行で除く)。app/scripts/extract-installer.mjs は 69〜70 行でこの表を Map にしているが、出力はしていない。section 0 の外の EXTRACTFILE は、この表に入らない(差の件数は未確認)。
  2. 大きさと SHA-256 は、復号しないと分からない。各ファイルのストリームは独立で(app/scripts/lib/nsis.mjs の streamFile、116〜121 行: 4 バイトの長さ語、LZMA1 の 5 バイトの props、データ)、展開後の長さはストリームに無い。圧縮されていない物(長さ語の最上位ビットが 0)だけは、長さ = clen。復号の所要は、pure JS の app/scripts/lib/lzma1.mjs の速さに依るので、全件の所要は未確認(推定の材料が無い)。
  3. DLL の import は、読み取りツールが既にある。Rust の ss-pe(lift/crates/ss-pe)の CLI `pe-info FILE` は、import した DLL の名前を出す(lift/crates/ss-pe/src/main.rs の 67〜105 行)。ただし extract ジョブは lift を build しない(agent.yml の extract ジョブは aws と node ステップだけで、cargo は動かさない)。extract ジョブで ss-pe だけを cargo build すれば、lift/ を変えずに済む(ビルドの所要は未確認)。
  4. 作る場所: driver/ に新規の 1 ファイル(案: driver/inventory.mjs)。app/scripts/lib/nsis.mjs と nsis-script.mjs を、読むだけで import する。agent.yml の extract ジョブの「インストーラを取り、抽出する」ステップで、rm -f の前に呼ぶ。出力は $RUNNER_TEMP/host/inventory.tsv(ツリーの中なので、キャッシュに入り、lift/out-app/host に移る)。
  5. キャッシュキー: 既存のツリーには一覧が無いので、一覧を入れるにはキーを変えて抽出し直すしかない。キーは agent.yml の 2 か所(64 行: extract ジョブの cache、154 行: run ジョブの restore。どちらも extract-tree-<hashFiles(...)>)にあり、両方に driver/inventory.mjs を足す。run ジョブの restore は fail-on-cache-miss なので、2 か所のキーがずれると、作業ジョブは全件落ちる。キーを変えた直後は、同時に並ぶ作業ジョブが全部 cache miss で抽出し直す(重複。推定)。
  6. 失敗時: 一覧生成ステップが落ちると、extract ジョブが失敗する。キャッシュが保存されるのが成功した時だけかは未確認(runs-on/cache の仕様)。保存されなければ、全件が毎回 miss になる。
  7. 触れないもの: app/・lift/・ci/・deploy.yml は変えない。deploy.yml の抽出は、lift/target/release/ss-build extract(deploy.yml の 37 行)で、別のキー(host-...。32 行)を使う別経路なので、影響しない。ただし、agent.yml の抽出ステップは lift/crates/ss-build/src/main.rs の extract_steps(531〜548 行)と同じ手順になるので、2 か所の手順がずれないように注意する。
  8. 結論: agent.yml と driver/ の新規 1 ファイルで、app/・lift/・ci/・deploy.yml に触れずに、一覧は作れる。queue/ の中だけでは置けない(queue/ はキューの状態と入力の置き場所で、ツールは置かない)。deploy.yml の paths は app/**・lift/**・ci/**・deploy.yml の 4 つだけ(deploy.yml の 4〜8 行)。
  9. 代案(app/ を変える): app/scripts/extract-installer.mjs に一覧の出力を足すのが一番小さいが、app/** が deploy.yml を動かすので、報告が要る。監査・受付が決める。
- 未確認: 全件の展開の所要と大きさ、section 0 の外の EXTRACTFILE の件数、キャッシュの保存の条件、installTree の件数と extractFiles の件数の差。これらは、一覧生成ステップを入れた後の extract ジョブの計測で測る。
- 実装(2026-11-21。タスク inventory-0。上の 4〜5 の案は、次の形に変えた: extract-tree のキーとツリーは変えず、一覧を別のキャッシュに入れる):
  - .github/workflows/agent.yml の extract ジョブに、`if: startsWith(inputs.task, 'inventory')` の 2 段階を足した。「一覧(inventory)を作る」は、インストーラを取り直し(既存の抽出と同じ s3 cp)、driver/inventory.mjs で表を作る。「一覧(inventory)を R2 のキャッシュに保存する」は runs-on/cache/save で、キーは inventory-<run_id>-<run_attempt>、path は $RUNNER_TEMP/inventory。run ジョブに同じ if ステップを 1 つ足した(runs-on/cache/restore。fail-on-cache-miss: true。同じ path とキー)。R2_ARTIFACT のキーは extract ステップにだけ渡し、run ステップには無い。
  - driver/inventory.mjs(新規): app/scripts/lib/nsis.mjs と nsis-script.mjs を読むだけで使う(app/ は変えない)。installTree の結果から、接頭辞を外した guest パスを作る。表の列は guest・bytes・sha256・kind(dll・exe・other)・imports(dll と exe の PE の import した DLL の名前。小文字、; 区切り)。展開するのは dll・exe と Plugins\・Data\ の下の物だけ(全件の展開の所要は未計測のため)。インストール先の既定値は会社名を含むので、表にもファイルにも書かない。
  - driver/inventory-commit.sh(新規): $RUNNER_TEMP/inventory/ss-installer-files.tsv を、見出しを残して C ロケールで並べ、queue/inputs/ss-installer-files.tsv に置き、1 つの commit にする。
  - queue/tasks/inventory-0.md: mode: script・run: bash driver/inventory-commit.sh・accept: の行(表の行数 100 以上、Effects の dll 20 以上、Generators の dll 10 以上、dll の全行に 64 桁の SHA-256)。
  - 通常のタスク(inventory で始まらない)は、新しいステップが全て skip される。spec/driver.test.sh で、inventory の if が 3 つで、他の if: は変更前の 11 件のままであることを検査する。app/・lift/・ci/・deploy.yml は変えない。
  - 未確認: 実インストーラでの動作(NSIS の読み、表の行数と Effects・Generators の dll の件数、展開の所要)。ダミー PE とモック読み込みで確かめただけ。inventory-0 の run の結果(表の件数)は、その run の後に確かめる。

## タスクの粒度(指示一覧 L-037)

依頼者の指示(L-037): 2 行足すだけのような機械的な作業に、エージェントを使わない。タスクの最低粒度を、厳し目に設定する。

- エージェントのタスク(`mode: agent`。queue/tasks/ の手書き)は、利用者から見える動作 1 つ、または 1 つの設計課題を終える大きさにする。想定の所要は 3 時間以上(ビルドを何度か回す規模)。本文に `規模: 大` の行を書く。
- 2 行・1 ファイル・1 つの関数・1 つの DLL・1 つの表の行を足すような作業は、エージェントに任せない。
- 同じ型の作業を機械的に増やすときは、型(queue/kinds/。`mode: script`)にし、1 タスクで 30 件以上を扱う(バッチ)。lower は、1 タスク 40 関数のバッチ `lowerb-<k>`(`mode: script`)にする。
- 型は `mode: script` だけ。`mode: script` のタスクは、本文の `run: ` の行のコマンドを、作業ジョブがスクリプトとして実行する(エージェントは動かさない)。
- エージェントのタスクは、1 件ごとに `queue/tasks/<名前>.md` を持ち、内容が互いに異なる(指示一覧 L-038。fill が検査する)。
- **現行 Harness V2 運用（2026-12-08 同期、`L-037`・`L-118`・`L-121`、`docs/HARNESS_V2.md` 参照）**: 旧 V1 の `queue/tasks/`・`driver/fill.sh`・`agent.yml`・`deploy.yml` は廃止され、GitHub Issue（種別 `Task`）・GitHub Project `#3`（`Backlog`/`Ready`/`In progress`/`In review`/`Done`）・`.github/workflows/{agent-v2,app-ci,engine-build,pr-review,pm-triage}.yml` へ移行済み。`pm-triage` は `L-037`・`L-118` に従い `Size` を `S`・`M`・`L`・`XL` で運用し（`S` = 焦点を絞った不具合修正、`M` = C-4 単一プラグイン追加・C-5 個別外部プラグイン統合・領域単位 E2E 網羅、`L`/`XL` = `Fruity Wrapper_x64.dll` ホスト基盤や M3 音声基盤など不可分な大規模課題のみ。C-4 は必ず 1 プラグイン = 1 `M` タスク、`XS` 禁止）、`validateL037Granularity` で (1) `.tsv` の `not covered` 理由文書き換えのみ、(2) 未網羅 5 件未満の E2E 細切れ切り出し、(3) 調査・確認のみの題名を機械拒否する。さらに `L-121` により `L-117` の自動ホットファイルブロック（`inferHotFileBlockers`）を全経路で廃止・上書きし（Non-Goals 除外済み `inferHotFiles` は読み取り専用ヒントに限定、`blocked_by` / `blocked_by_local` は真の技術的前提および `splits` 親からの継承ブロッカーのみに使用、ファイル競合は Merge Queue・`restack-open-prs.mjs`・`agent-v2.yml` `clean_merge` で解決）、`action: "apply" | "noop"` による新規起票（`issues` 最大 20 件）・不要ブロッカー解除（`unblocks` 最大 15 件）・過大モノリス自律分割（`splits` 最大 5 件、`blocked_by_local` DAG 付き）を運用する。

## ③ 着手の順と時期

- 優先: P3、P2、P1、サイズ(AGENTS.md の目標の順)。
- 順(2026-11-21 の改訂。survey の 6 件は完了した。機能の課題は、大きなタスクとして並行で起動する):
  - 5 つを並行で起動する(最低粒度の大きなタスク。P3 の feat-c2-render-worker が最優先だが、独立している物は待たせない)。
  - feat-c2-render-worker(C-2。P3)。描画の合成と提示を、音声と engine の Worker から分ける。
  - feat-c1-hidpi(C-1。P2)と feat-c6-popup-menus(C-6。P2)。
  - feat-delivery-lazy-load(L-035。P1 とサイズ)。最初の 1 件は Fruity Balance(survey-c4 の実測で、3 件のうち最小の 3,718,656 B)。
  - feat-c3-resources-seed(C-3。P1)。今の抽出ツリー(seed 表と同じ範囲)の中で、起動前の seed の扱いと、見つからなかったファイルの記録を実装する。
  - C-4 と C-5 の現行 Harness V2 運用（2026-12-08 `L-121` 改訂）: 最優先で C-5 外部 VST3 モノリス（`#1598`）を `#1599`（FLEX）非依存の Stage 1（`Fruity Wrapper_x64.dll` 基盤 `L`、即時 `Ready`）＋ Stage 2（Serum 2・Vital・OTT・R2 SHA-256 照合取得パイプライン・Fresh Air・GClip・Kilohearts 個別 `M` 群、`blocked_by_local: [0]`）へ自律分割し、あわせて不要ブロッカーで停滞した前提バグ修正（`#1723`・`#1725`・`#1726`・`#1727`）を `unblocks` で解放する。C-4 内蔵プラグインは新規起票および既存レガシーバッチ（`#1604`・`#1605`・`#1642`〜`#1651`・`#1659`・`#1660`・`#1683`・`#1684`）の自律分割ともに必ず 1 プラグイン = 1 `M` タスクで独立・並列起票する（複数プラグインバッチにしない）。
- 受け入れの条件: 機能のタスクの受け入れは、各タスク(queue/tasks/feat-*.md)の本文の受け入れが正。②の受け入れの条件(案)は、その後で合わせる。
- 時期の目安: 数字の目安は置かない。survey の受理の後、監査・受付が実装のタスクに分けて、順に足す。
- キューの前提: 非 lower のタスク(survey・計画の課題など)は、lower より先に起動する(driver/fill.sh。指示一覧 L-036)。どちらも番号の昇順。ready は約 100 件に保つ(生成器)。新しいタスクは、実行中のジョブが 1 件終わった時の fill で起動する(推定。最大で約 1 時間。作業ジョブは 60 並列、1 件あたり約 1 時間(推定))。2026-11-21 の時点では、survey 6 件は ready の lower の後ろに並び、1 件も起動していなかった(起動の確認は、push の後の run と Issue の状態で行う)。
- 実装タスクの大きさ(最低粒度。依頼者の指示): 利用者から見える動作 1 つ、または 1 つの設計課題を終える大きさにする。想定の所要は 3 時間以上で、ビルドを何度か回す規模(本文の `規模: 大`)。作業ジョブの timeout は 350 分。受け入れは本文の accept: の 1 行に書き、判定は作業者の実行とは別にもう 1 回、同じ作業ツリーで行う(冪等に書く)。

## ④ 更新の記録

- 2026-11-21: 初版。指示一覧 L-033 を足した。survey 6 件(survey-c1-hidpi、survey-c2-worker-split、survey-c3-fl-resources、survey-c4-builtin-plugins、survey-c5-external-plugins、survey-c6-topbar-menus)を、キューに入れた(Issue は ready)。survey は測定と読みだけで、製品は変えない。出力は queue/findings/<名前>.md。
- 2026-11-21(L-034): 依頼者の是正で、C-4 の目標を約 141(効果 約 90 + インストゥルメント 約 51。OpenGL を使う VFX 系は後回し可)に直した。lift 対象の 3 件は、目標ではなく進み具合。共通の前提(inventory)の節を足し、一覧の実現可能性を読みで調べた(agent.yml と driver/ の新規 1 ファイルで可能。app/・lift/・ci/ は変えない)。survey-c4 の本文を直した。C-3 の前提の 1 行を、inventory の節への参照に変えた。
- 2026-11-21(L-035): 依頼者の提案で、配信の方針を入れた(起動前に取る物と、起動後にバックグラウンドで取る物の区分。1 プラグイン 1 wasm の試行。lazy-load)。C-3・C-4・C-5 を、この方針に直した。方針は、実現が難しいと判断した時に変えてよい(依頼者)。
- 2026-11-21(L-036): survey 6 件は、作成から 1 時間以上たっても 1 件も起動しなかった。原因は、driver/fill.sh が ready を番号の昇順で起動し、番号の小さい lower(約 100 件)の後ろに並んでいたこと。fill を直し、非 lower のタスクを先に、lower を後に、それぞれ番号の昇順で起動するようにした(指示一覧 L-036)。spec/driver.test.sh に、起動の順の検査を 4 件足した。
- 2026-11-21(機能タスク 5 件): survey の 6 件は完了し、実測が入った。依頼者の是正(1800 件のコミットで、HiDPI・右クリック・テンプレートが 1 つも解決していない。タスクの粒度を大きくして開発を加速する)を受けて、機能の課題を大きなタスク 5 件にした: feat-c2-render-worker・feat-c1-hidpi・feat-c6-popup-menus・feat-delivery-lazy-load・feat-c3-resources-seed(queue/tasks/feat-*.md)。Issue は ready で作った(題名は同じ名前)。C-4・C-5 は、inventory と lazy-load の後にバッチにする。feat-c3-resources-seed は、抽出ツリーが seed 表と同じ範囲(238 件 = 227 + 11)なので、件数の増加は受け入れに入れていない(survey-c3 の実測による)。
- 2026-11-21(inventory): インストーラの全ファイルの一覧の経路を入れた(タスク inventory-0。extract ジョブの 2 段階と run ジョブの 1 ステップが inventory の作業だけで動く。driver/inventory.mjs・driver/inventory-commit.sh・queue/tasks/inventory-0.md)。spec/driver.test.sh は 182 件が通る。queue/tasks の検査は、mode: script なら run: の行、mode: agent なら 規模: 大を要求する形に直した。実インストーラでの動作は未確認。
- 2026-11-21(L-038): 依頼者の是正で、エージェントのタスクは 1 件ごとに queue/tasks/<名前>.md を持ち、内容が互いに異なる決まりにした。型(queue/kinds)から機械的に出した本文は、mode: agent でも起動しない(fill が検査し、閉じる)。spec/driver.test.sh は、accept の行と見出しの重複が 0 であることと、型に mode: agent が無いことを検査する。lower-0x の古い型は、型の行が無いので、この検査の対象外(指示一覧 L-037)。
- 2026-12-02(L-104 命名正規化および Issue 起票済み・対応済み項目の整理): `pm-work/plan.md` 内の旧称トークンを Signature Studio 標準命名(`ss-build`・`ss-engine`・`ss_*`・`extract-installer.mjs`)へ正規化した。また、重複起票を防ぐため、既に起票済み・対応済みの項目を明記する:
  - 完了・クローズ済み: `#1575`（起動時 2 fps 調査およびスプラッシュ描画の改善）、`#1395`（多言語起動および `ILSvg_x64.dll` 対応）、`#1386`（コード進行ツール起動）、`#1596`（PR `#1627` / `a1ad3ccfd`: Unlock / `.reg` オフライン認証および OPFS 永続化）。
  - 起票済み（Open / Project #3 管理中、※ `L-117`・`L-121` で失効済みの過去記録）: `#1597`（Detached Window の Document PiP / 独立ポップアップウィンドウ対応、`#1610` 待ち）、`#1598`（外部 VST3 プラグイン統合・Fruity Wrapper / Serum 2 / Vital / OTT 等、`#1599` 待ち）、`#1599`（`FLEX_x64.dll` の lift と組み込みシンセ統合、サーキットブレーカー停止中）、`#1604`（内蔵インストゥルメント第 1 段 16 件の 1 プラグイン 1 wasm 化、`#1599` 待ち）、`#1605`（内蔵エフェクト第 1 段 16 件の 1 プラグイン 1 wasm 化、サーキットブレーカー停止中）、`#1609`（P3 音声途切れ 0、サーキットブレーカー停止中）、`#1610`（P2 120 fps、`#1609` 待ち）。
- 2026-12-03(`main` `261f8e92` 実コード・Project `#3` 監査同期): L-033 の受理定義・C-1〜C-6 の受け入れ条件および過去の計測・調査記録をそのまま保持したうえで、各節に実測・実装状況と現行 Harness V2 運用を追記した。
- 2026-12-04(`main` `118ab0f4` 実コード・GitHub GraphQL / Project `#3` 監査同期): `#1596`（PR `#1627` / `main` コミット `a1ad3ccfd`）のクローズおよびライブ GraphQL スナップショット（`tools/harness-v2/pm-triage.mjs collect-open` 確認）を反映し、Open Issue を 7 件（実行可能 `0` 件、サーキットブレーカー停止 `3` 件: `#1599`・`#1605`・`#1609`、ブロック中 `4` 件: `#1597`・`#1598`・`#1604`・`#1610`）へ更新した。既存の Open Issue とは変更ファイルが重複せず即座に `Ready` 投入可能な未着手マイルストーンは、(1) C-4 内蔵エフェクト第 2 段 16 件（`lift/plugins/<dir>/plugin.tsv` のみ、共有ファイル変更なし）、(2) C-4 内蔵インストゥルメント第 2 段 16 件（`lift/plugins/<dir>/plugin.tsv` のみ、共有ファイル変更なし）、(3) C-3 `r11-language-switch-all-7` 全 7 言語 E2E 修正・旧 `#1395` 印精査（`tools/e2e/scenarios/regression/r11-language-switch-all-7.mjs`・`tools/e2e/scenarios/regression/common.mjs`、run `47363950773` で `de` リロード停止なし確認済み）および `r14-chord-progression-start` 実動確認・旧 `#1386` 印精査（`tools/e2e/scenarios/regression/r14-chord-progression-start.mjs`・`tools/e2e/scenarios/regression/common.mjs`）。C-1 最終受理向け DPR 1.5 実測は `#1609` 完了後に追跡する。
- 2026-12-05(`L-118` サイズ基準適正化・`XS` 細切れ起票および調査確認のみ起票の禁止): `pm-triage.mjs` の `Size` を `S`・`M`・`L`・`XL`（`S` = クラッシュ修正など焦点を絞った不具合修正、`M` = 単一プラグイン追加や領域単位の E2E 網羅、`L`/`XL` = 大規模・複数サブシステム課題、`XS` = 起票禁止）へ整理し、未網羅 0 件となった `topbar.tsv`・`audio.tsv` を E2E トラックから除外したうえで、現行 `HEAD` の残り未網羅 45 件（`windows.tsv` 37 件・`settings.tsv` 4 件・`file.tsv` 3 件・`page.tsv` 1 件）のうち単独起票対象外の `page.tsv` 1 件を除く 44 件を領域単位（最小 5 件以上）の `E2E-1`〜`E2E-4` へ集約した。C-1〜C-6 の製品実装を E2E 網羅より優先し、コード確認や原因調査は PM エージェント自身が読み取り専用で実施して具体的な修正・実装タスクのみを起票する。
- 2026-12-07(C-4 内蔵プラグイン起票単位の 1 プラグイン = 1 `M` タスク統一): `agent-v2.yml`（`agent` ステップ `timeout-minutes: 70`）で 4 プラグインバッチの `#1683`（run `47654657543`）・`#1684`（run `47654656998`）が 70 分上限でタイムアウトした一方、単一プラグインの `#1688`（run `47654658128`）は 38 分で `judge` に到達した実測を踏まえ、`pm-work/plan.md` 全箇所（② C-4 行・B1〜B6/G1〜G5 棚卸し区分・タスクの粒度・③ 着手の順）および `pm-triage.mjs` プロンプトを「C-4 内蔵プラグインは必ず 1 プラグイン = 1 `M` タスクで独立・並列起票し、`L`/`XL` は不可分な複数サブシステム・大規模設計課題のみに限定する」方針へ統一した。
- 2026-12-08(`L-121` 自律バックログ修復・自動ホットファイルブロック廃止・`L-122` キルスイッチ非常用ブレーキ専用規律、Wave 24a PR `#1736` 方針確定・Wave 24b PR `#1732` 実装): `#1598` の `#1599` 待ち停滞、C-4 レガシーバッチ（`#1604`・`#1605`・`#1642`〜`#1651`・`#1659`・`#1660`・`#1683`・`#1684`）の 70 分超過、および `#1598`〜`#1733` での `plugins.rs` 自動ホットファイルブロック実測デッドロックを是正するため、`L-121` により `L-117` の自動 `inferHotFileBlockers` ブロックを全経路廃止・上書きし、`pm-triage` を `action: "apply" | "noop"`（`issues`/`unblocks`/`splits`、信頼済み作成者・`Task` 種別・`pm-decomposed` 保護・任意オープン PR / 非 `Backlog`/`Ready`/未登録 Status 拒否・Phase 0 preflight・相互独立 splits・中断/途中失敗時の部分置換取り消しクローズ・旧モノリスクローズ後の結合 `unblocks` 遅延確定・予約済み `<!-- harness-v2:` マーカー入力拒否・親ブロッカー継承＋`drop_target_blockers`・オープン分割対象自身の置換限定重複除外と閉鎖 `NOT_PLANNED` 抑止維持）へ刷新した。`pm-work/plan.md` から `#1598`・`#1604`・`#1605`・`#1660` 停滞前提記述を撤去し、C-4 エフェクト全 91 件（着地済み 30＋VFX 1＋`Vocodex` 内蔵キャリア 1＋未着地 59〔B1〜B6 31＋個別 12＋旧 `#1605` 16〕）とインストゥルメント全 51 件（着地 1＋`#1599` 1＋C-5 1＋未着地 48〔G1〜G5 27＋個別 5＋旧 `#1604` 16〕）を実コードと 100% 突合し、C-5 Stage 1（`Fruity Wrapper_x64.dll` 基盤 `L`・`#1599` 非依存）→ Stage 2（Serum 2・Vital・OTT・R2 SHA-256 照合取得パイプライン・Fresh Air・GClip・Kilohearts 個別 `M` 群）分割計画を明記。あわせて `L-122` で `L-116` の事前キルスイッチ停止規則を非常用ブレーキ専用（通常ハーネス PR・テスト・CI/Merge Queue 待ちでは絶対に `"on"` にしない）へ改定した。
