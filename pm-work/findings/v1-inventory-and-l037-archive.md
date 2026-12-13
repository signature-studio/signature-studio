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
- 2026-11-21 当時の旧 V1 着手順（`queue/tasks/` の `survey-*` → 機能タスク 5 件 `feat-*` → `inventory-0` の進行順）は `pm-work/plan.md` §④ 更新の記録（`2026-11-21` 各項目）へ要約保全済みであり、旧 `queue/tasks/`・`driver/fill.sh` 運用自体は廃止済み。
- **現行 Harness V2 運用（2026-12-08 同期、`L-037`・`L-118`・`L-121`、`docs/HARNESS_V2.md` 参照）**: 旧 V1 の `queue/tasks/`・`driver/fill.sh`・`agent.yml`・`deploy.yml` は廃止され、GitHub Issue（種別 `Task`）・GitHub Project `#3`（`Backlog`/`Ready`/`In progress`/`In review`/`Done`）・`.github/workflows/{agent-v2,app-ci,engine-build,pr-review,pm-triage}.yml` へ移行済み。`pm-triage` は `L-037`・`L-118` に従い `Size` を `S`・`M`・`L`・`XL` で運用し（`S` = 焦点を絞った不具合修正、`M` = C-4 単一プラグイン追加・C-5 個別外部プラグイン統合・領域単位 E2E 網羅、`L`/`XL` = `Fruity Wrapper_x64.dll` ホスト基盤や M3 音声基盤など不可分な大規模課題のみ。C-4 は必ず 1 プラグイン = 1 `M` タスク、`XS` 禁止）、`validateL037Granularity` で (1) `.tsv` の `not covered` 理由文書き換えのみ、(2) 未網羅 5 件未満の E2E 細切れ切り出し、(3) 調査・確認のみの題名を機械拒否する。さらに `L-121` により `L-117` の自動ホットファイルブロック（`inferHotFileBlockers`）を全経路で廃止・上書きし（Non-Goals 除外済み `inferHotFiles` は読み取り専用ヒントに限定、`blocked_by` / `blocked_by_local` は真の技術的前提および `splits` 親からの継承ブロッカーのみに使用、ファイル競合は Merge Queue・`restack-open-prs.mjs`・`agent-v2.yml` `clean_merge` で解決）、`action: "apply" | "noop"` による新規起票（`issues` 最大 20 件）・不要ブロッカー解除（`unblocks` 最大 15 件）・過大モノリス自律分割（`splits` 最大 5 件、`blocked_by_local` DAG 付き）を運用する。
