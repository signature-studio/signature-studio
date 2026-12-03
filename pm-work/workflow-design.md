# Issues 駆動の作業フロー(設計)

状態: 案。この文書は `.github/workflows/agent.yml`・`tools/select-targets.mjs`・`tools/task-accept.mjs` の設計の正本。
PM が決めた事項は「10」にまとめた。

## 1. 前提

- キュー・閾値・生成器は無い。作業の単位は GitHub の Issue 1 件。
- タスクの全情報は Issue の本文に書く。受け入れコマンドは、本文の ` ```accept ` のコードブロック(1 つだけ。中身は 1 行のコマンド)。
- マイルストーンは GitHub Milestones。親子は sub-issue。依存は「ブロックされる側」の Issue に `blocked by`(blocked-by)として付け、ブロックする側は `blocking` として見える。
- 起動の判定は、Issue の状態・ラベル・依存関係を GitHub から読んで行う(ファイルのキューは使わない)。

## 2. トリガー

| on | types | 対象にする Issue |
| --- | --- | --- |
| `issues` | `opened`・`edited`・`reopened`・`labeled`・`unlabeled` | そのイベントの Issue 1 件 |
| `issues` | `typed`・`untyped` | そのイベントの Issue 1 件。Type が付いた・外れたときに、起動の可否を「5」で再評価する |
| `issues` | `closed` | 閉じた Issue が `blocking` している Issue の全て(ブロッカーの解除を、ブロックされる側の起動に変える)。通った Issue は push の commit(`Closes #N`)で閉じるため、この事象は App の操作として起きる想定(未確認。「9」) |
| `issue_comment` | `created` | そのイベントの Issue 1 件。作者が Bot のもの、PR のコメントは対象外。本文が `/retry` で始まるなら再試行 |

置かないもの:

- `workflow_dispatch`: 依頼者の指示「検知する event があれば workflow_dispatch は許容しない」に従う。ブロッカーの解除は `issues: closed` で検知できるので、代わりに使う event が無い。
- `schedule`・`push`: 使わない。
- `pull_request`: PR を使う処理が無いので置かない(「10」の 2)。
- `blocked_by_added`・`blocked_by_removed`: Actions の `on:` には無い。下の「9」を見る。

## 3. run の流れ

```
select ──(対象が空なら終わり)──> start ──> extract ──> work(Issue ごとに並列) ──> report
```

| job | needs | if | 権限 | 使う token | 役目 |
| --- | --- | --- | --- | --- | --- |
| select | なし | なし | `contents: read`・`issues: read` | GITHUB_TOKEN(読むだけ) | イベントから候補を集め、「5」の条件で対象を決める(`tools/select-targets.mjs select`) |
| start | select | 対象が空でない | `contents: read`・`issues: write` | GITHUB_TOKEN(App の秘密鍵は渡さない。例外: Project の In Progress ステップだけ App の秘密鍵。「17」) | 対象を同じ条件でもう一度確かめ、`running` を付ける。`/retry` なら `failed` を外す(`claim`)。起動した Issue の Project の Status を In Progress に移す(「17」) |
| extract | start | 起動された対象が空でない | 既定 | GITHUB_TOKEN なし(R2 のキーのみ) | 抽出物を R2 のキャッシュから用意する(現行ステップをそのまま) |
| work | start・extract | 起動された対象が空でない | `contents: read`・`issues: read` | GITHUB_TOKEN は、本文の取得と判定ツールの再取得ステップだけ。push ステップだけ App の token(「8」)。作業者ステップには無い | Issue ごとに: 本文と題名を取る → 受け入れコマンドを取り出す → 作業者を動かす → 判定 → 通れば push(空の commit で `Closes #N` を付ける) |
| report | start・work | 常に(`always()`)。ただし start が成功し、起動された対象が空でない | `contents: read`・`actions: read`・`issues: write` | GITHUB_TOKEN(読みも書きも。App の秘密鍵は渡さない。例外: Project の In Review ステップと、再試行の起動ステップ。「17」「16」) | Issue ごとに結果をコメントし、状態を変える。Project の Status を In Review に移す(「17」) |

- `if:` を書いたジョブは、既定の `success()` の判定が外れるので、`start`・`extract`・`work` の `if` には `success() &&` を付ける(上流が落ちたときに、空の対象で後続が走らないため)。
- work は `strategy.matrix.issue` で Issue の番号ごとに 1 ジョブ。`fail-fast: false` で、1 件の失敗が他を止めない。
- work の `concurrency` は `group: task-<番号>`、`cancel-in-progress: false`。同じ Issue の作業は直列になる。
- 対象が空なら start 以降は skip される。runner を使うのは select(数十秒)だけ。
- 抽出物の接頭辞の一覧は、リポジトリのファイル(`ci/resources-prefixes.txt`・`ci/plugin-builtin-prefixes.txt`。1 行 1 項目。`\` で終わる行は接頭辞、それ以外は完全なパス)に置き、extract の取り出しが読み、extract と work のキーの hashFiles に入れる。一覧を変えるとキーが変わり、接頭辞の足りない古いキャッシュは使われない(fl-exe の 2 つの完全なパスは、キーの文字列 `FL64.exe-FL64-scaled.exe` に入れる)。新しい seed の行を足す Issue は、実物の接頭辞が `ci/resources-prefixes.txt` に在ることを、起票の前に確かめる(無ければ、先に足す。足す前に、作業者は受け入れを通せない)。
  - `ci/resources-prefixes.txt` は、接頭辞(`\` で終わる行)とファイル(`\` で終わらない行。インストール先からの完全なパス。インストーラの一覧の guest と、大文字・小文字を区別せず一致する)の両方を受ける。ツール(`tools/fl-installer-extract.mjs`)が行の形で分け、ファイルの行が一覧に無ければ失敗する。ファイルの行の大きさの合計は 30 MB 以下(一覧の bytes。一覧に大きさが無い物は 0 で数える)。
  - #1386・#1387 で足した 6 件(`ci/resources-prefixes.txt` の 9〜14 行目。どの接頭辞も `\` で終わる folder 単位。ファイル単位の指定は無い)。大きさは、一覧の bytes(dll・exe と Data\ の物だけ在る)の合計。
    - `System\Tools\Chord progression\`: 59 件。大きさは一覧に無い。FL 内蔵のコード進行ツールの Python のスクリプト(#1386)。
    - `Shared\Python\`: 37 件。dll・exe の合計は 14,939,080 B。他の 27 件は大きさが一覧に無い。FL 内蔵の Python の実行環境(`Python\Python312.dll` を読む物。#1386)。接頭辞はこの folder 全体になる。
    - `Data\Patches\Scores\Arpeggiator\Riff machine\`: 40 件・8,093 B(#1387)。
    - `Data\Patches\Scores\Quantization\Riff machine\`: 9 件・3,908 B(#1387)。
    - `Data\Patches\Scores\Chopping\Riff machine step 1\`: 24 件・6,311 B(#1387)。
    - `Data\Patches\Scores\Chopping\Riff machine step 2\`: 19 件・2,807 B(#1387)。
  - #1373 で足した 2 件(`ci/resources-prefixes.txt` の 17〜18 行目。demo の曲の素材で、曲のフォルダ単位)。`Data\Patches\Misc\Used by demo projects\DEDZII - NIGHT TERROR\`: 4 件・877,543 B。`Data\Patches\Misc\Used by demo projects\Mehran Abbasi - With You\`: 5 件・694,532 B。
  - 接頭辞で取った物は、作業ツリーの `lift/out-app/host-extra/resources/` に入り、ラベルによらず全ての作業で、そのコピーを `lift/out-app/host/resources/` に置く(`fe-build bundle` が読むのは host だけ。下の「問題 A」)。エンジンの VFS に載るのは、起動の seed 表(`lift/harness/seeds/vfs-seed-idle1.tsv`)か、pack の lazy 指定に行が在る物だけ。接頭辞を足した Issue は、その行も足す。
  - 問題 A(#1480 の判定の落ち方。決定): 作業の抽出ツリー(`host/`)は、作業の開始時の commit の seed 表で作られる。作業者が main を取り込むと seed 表の `resources/` の行(#1387 の Riff machine の 100 件)が増え、ツリーに無いファイルを `pack-seed.mjs` が読んで ENOENT で落ちた。言語等の取り出し(`extra-resources`)を、ラベル `resources` によらず全ての作業で取り(キーは変えない。fail-on-cache-miss のため extract が必ず保存する)、`host/resources/` に cp -a で置く。seed 表の `resources/` の行は 373 件(`@lazy-file:` を含む。pack-seed は lazy の行も読む)で、接頭辞の一覧が全て覆う(検査済み)。作業の途中でツリーを作り直す案は、インストーラを作業の中で読むため、採らない。
- 抽出の表は、`ci/extract-dlls.tsv` と `lift/plugins/*/plugin.tsv` の行の和で、後者は `app/scripts/extract-fl.mjs` が `app/scripts/lib/plugin-rows.mjs` で読んで足す。抽出キャッシュキー(agent.yml の extract-tree-・deploy.yml の host-)は、その plugin.tsv を入力に含む。
- プラグインの Data(素材)は `lift/plugins/<名前>/data.tsv` で宣言し(#1478)、同じ `plugin-rows.mjs` の `pluginRows()` が seed の行を作る。agent.yml の extract-tree-(保存・復元の 2 つ)のキーは `lift/plugins/*/data.tsv` を入力に含む。spec/workflow.test.sh は、その 2 項目(plugin.tsv・data.tsv)を旧版との比較の前に除く。
- ツリーに無い内蔵のプラグインの DLL と Data(第 2 波の連鎖の対策)。`tools/place-plugin-dlls.mjs` は、作業ツリーの `lift/plugins/*/plugin.tsv`・`data.tsv` の行のうち `lift/out-app/host/` に無い実物を、`plugin-builtin` の取り出しツリー(`lift/out-app/host-extra/plugins/`)から sha256 で照合して複写する。置き先と綴りは `plugin-rows.mjs`(extract-fl と同じ)。在る物は触らない。`guard/judge.sh` が受け入れの前に呼ぶ(失敗しても判定は続き、行は判定の出力に残す)。
- 限界: `host-extra/plugins` の外の DLL(`Shared\` など。`ci/extract-dlls.tsv` が扱う)は置けず、skipped に数える。判定は main を取り込まない(取り込みは push ステップの pull だけ)ので、ツールが置けるのは作業ツリーの行の分だけ。

- 実機のビーコン(ラベル `perf-beacons` の作業だけ)。extract が R2 の `fl-web-cache` の `perf/` から、直近 3 日(UTC の今日と前の 2 日)の `*.json` を、最大 1000 件・合計 100 MB で取り、`$RUNNER_TEMP/perf` に置いて、キー `perf-beacons-${{ github.run_id }}` でキャッシュに保存する。work は同じキーで復元し、`lift/out-app/host-extra/perf/` に置く(commit はしない)。キーを run ごとにするのは、ビーコンが増え続けて内容で決まるキーが使えず、同じ run の extract と work だけが同じキーを読むため。公開の artifact は使わない。リポジトリは公開で、artifact も公開されるため、依頼者の実機のビーコン(個人を特定しうる値を含む)を置けない。R2 のキーは extract だけが持ち、作業者ステップには渡さない。ラベルの無い run では、これらのステップは動かない。

## 4. 作業ステップの中身

1. 本文を取る: `gh api repos/<repo>/issues/<番号>` の結果を `$RUNNER_TEMP/issue.json` に置き、本文を `task.md` に取り出す（PR 題名は `open-pr` が信頼済み GitHub API から直接取得する）。
2. 受け入れコマンドを取り出す: `node tools/task-accept.mjs < task.md > task-accept.md`。` ```accept ` ブロックが 1 つで中身が 1 行のときだけ成功。無ければ、理由を `out/judge.txt` に残して失敗する(report が Issue にコメントする)。
3. 作業者のプロンプト: `AGENTS.md` + `---` + 「## タスク(Issue #番号)」+ 本文。本文以外の情報は渡さない。
4. 作業者を 1 回動かす(opencode の導入・認証・起動は現行ステップのまま)。作業者ステップには token が無い。
5. 判定: `guard/judge.sh`(取り直した main の物)に `task-accept.md` を渡す。
6. 判定に通ったときだけ push する。push ステップは、題名と `(Closes #番号)` を付けた空の commit(`git commit --allow-empty`)を作ってから、pull → push する(衝突時は中断して再試行)。push の token は App のもの(「8」)。push できた SHA を `out/commit.txt` に残す。
7. 成果物 `agent-<番号>`(`out/`: 報告・判定の出力・SHA)を 7 日保存する。
8. 押せなかった作業を保存する(push ステップが 3 回とも落ちたときだけ。判定が落ちたときは、次の「判定が落ちた作業を保存する」が保存する): 基点は、push の前に残した HEAD(`RUNNER_TEMP/work-tip.txt`)と `refs/judge/main` の merge-base。`git diff --binary <基点> <push 前の HEAD>` を `out/work.diff` にし、7 の artifact に入れる。pull で取り込んだ main の変更は含めない(含めると、再試行で他人の変更を再適用し、後から戻された変更を巻き戻す)。差分が空なら作らず、50 MB を超えるなら作らない(警告)。
- 再試行の作業の前に「前回の作業を取り込む」ステップがある: 同じ番号の artifact のうち、期限内で `work.diff` を持つ最新を取り、`git apply --3way --index` で載せる。きれいに載れば commit し、作業ツリーのルートに `.prior-work.md` を書く(「衝突なく」)。衝突すれば、コンフリクトマーカーを残し、`.prior-work.md` に衝突したファイルを書く(commit はしない。作業者が解消して commit する)。`.prior-work.md` は `.gitignore` の対象で、commit しない。作業者は `AGENTS.md` の指示で、これを最初に読む。取り込みは、キャッシュの復元(runs-on/cache/restore)と取った物の配置の後、タスクステップの前に置く(キーの hashFiles は取り込み前の main のファイルで計算され、取り込んだ作業がキーの入力を変えてもキャッシュは外れない)。そのため、取り込んだ作業が `ci/versions.env`・`app/package*.json`・`lift/Cargo.*` を変えていても、この run の版の読み込みとビルドは取り込み前の版で行われ、作業者が必要なら自分で再ビルドする。
- 保存の基点を「push の前の HEAD」にするのは、push ステップの pull が、成功すると HEAD に main の merge を足すため。merge の後の HEAD を基点にすると、差分に main の変更が混ざる。
- 判定が落ちた作業の保存と続きからの取り込み: 判定ステップが落ちて push ステップが飛んだときは、作業者が動いた後(`out/report.md` が在る)に限り、作業ツリーの全差分(commit 済み・未 commit・未追跡。`.gitignore` の物を除く。`git add -A` の後の `git diff --cached --binary <基点>`)を、基点(`refs/judge/main` との merge-base)からの差分として `out/work.diff` に残す(50 MB を超えるなら作らない)。判定の出力は `out/judge.txt` として既に artifact に在るので、別に残さない。次の再試行は、`out/judge.txt` に `judge: 通った` の行が無い作業(判定を通らなかった作業)を、commit せずに作業ツリーに載せ、`.prior-work.md` に判定の理由(末尾 10 行。長い行は 200 字で切る)と、続きから行う旨を書く。作業者は、残りを行い、受け入れを通して commit する。判定を通った作業(push だけ落ちた)は、これまでどおり commit してから始める。作業者は、ターンを終えない(バックグラウンドのコマンドの完了の通知は、ヘッドレスの実行では届かない)。長いコマンドは、フォアグラウンドで行い、シェルツールの `timeout` 引数に十分な値を渡す(`AGENTS.md` の「作業者の手順」の 2 行)。

## 5. 起動してよい条件

Issue N が対象になるのは、次をすべて満たすとき(select の判定。start は同じ判定をもう一度行う):

- 状態が `open`。PR ではない。
- Issue の Type が Task。
- ラベル `pm-hold`・`running`・`needs-owner` が無い。
- sub-issue を持たない(Type が Feature の親は起動しない)。
- `blocked by` の Issue のうち、`open` のものが 0 件。
- ラベル `failed` が無い。ただし、本文が `/retry` で始まる `issue_comment` のときだけ、`failed` は無視される(start が `failed` を外す)。

判定の理由は select の標準エラーに 1 件ずつ出す(「起動しなかった理由」を Actions のログで見られる)。
- 読みの上限: `gh api` の応答が既定の maxBuffer(1 MB)を超えると ENOBUFS で select が落ち、起動しない(#1371 がこれで起動しなかった。閉じた #1370 のブロッカーの一覧は本文を含めて 1,129,714 バイト)。`tools/select-targets.mjs` は maxBuffer を 256 MB にし、読む項目を `--jq` で絞る(本文は取らない)。100 件を超える依存は 2 ページ目を読まない(未対応。今の件数は 44 件)。テストは `spec/workflow.test.sh` の (g2)。

## 6. ラベル(承認後に PM が作る。エージェントは作らない)

| ラベル | 意味 | 付ける人・物 |
| --- | --- | --- |
| `pm-hold` | 依存関係を付けている途中。起動しない | PM |
| `running` | 作業中 | start が付け、report が外す |
| `failed` | 落ちた。再試行は `/retry` か、このラベルを外す | report が付ける |
| `needs-owner` | 依頼者の判断待ち。起動しない(駆動の判定には残す。PM は使わない。「10」の 3) | 人が付ける |

旧ラベル `ready` は使わない。

## 7. 失敗・再試行・取り消し

- 通った: push ステップが作った `Closes #N` の空の commit で、GitHub が Issue を閉じる(未確認。「9」)。report は「通った: <run の URL>」「commit: <SHA の URL>」「受け入れの出力(末尾 8 行)」をコメントする。Issue がまだ open のときは、「close を commit のキーワードで行えなかったので、後続の Issue は起動しない。PM が再評価する」を追記し、GITHUB_TOKEN で閉じる。そのあと `running` を外す(開いたまま外すと、同じ Issue への別の run が、`running` の無い状態を見て再起動し得るため)。
- 落ちた: 「落ちた: <run の URL>」「作業の状態」「失敗したステップ」「判定の出力(末尾 8 行)」をコメントし、`failed` を付けてから `running` を外す(逆順だと、外した直後の別の run が、`failed` の無い状態を見て再起動する)。
- 取り消された(cancelled)・ジョブが動かなかった: 落ちたのと同じく `failed` を付ける。時間切れで取り消された作業は、取り消しの後の保存ステップが `work.diff` に残し、コメントに「時間切れで取り消された」と「作業を保存した」(または「作業を保存できなかった」)を書く(「13」)。
- push ステップで落ちた(判定は通った): 作業は「4」の 8 の `work.diff` として artifact に残る。落ちた旨のコメントに「作業を保存した」を書く。次の再試行は、その差分を作業の前に取り込んでから始める。main との衝突で落ちたときは、「16」の自動の再試行の対象になる(拒否で落ちたときは対象外)。
- 判定ステップで落ちた(判定は通らなかった): 「4」の「判定が落ちた作業の保存と続きからの取り込み」のとおり、作業ツリーの差分を `work.diff` に残し、コメントに「作業を保存した」を書く。次の再試行は、それを commit せず続きから取り込む。
- 再試行: Issue に `/retry` と書く、または `failed` ラベルを外す。`/retry` のときは start が `running` を付けてから `failed` を外す(逆順だと、外した直後の別の run が、`running` の無い状態を見て二重に起動し得る)。

## 8. トークン

- ラベル(`running`・`failed`)とコメントは、start と report が GITHUB_TOKEN(`issues: write`)で行う。GITHUB_TOKEN で行った変更は次の run を起動しない(`workflow_dispatch`・`repository_dispatch` を除く)。そのため、start と report の書き込みで run が連鎖しない。
- 通った Issue は、push ステップが作る空の commit(`Closes #N`)で閉じる。push は App の token で行うので、この close は App の操作になり、`issues: closed` の run をトリガーすると想定する(未確認。「9」)。report は、Issue がまだ open のときだけ GITHUB_TOKEN で閉じる。GITHUB_TOKEN の close は run をトリガーしないため、後続は起動せず、PM が再評価する。
- App の秘密鍵(`GH_APP_CLIENT_ID`・`GH_APP_PEM`、変数 `GH_APP_INSTALLATION_ID`)は、work ジョブの「名義を設定する」ステップと push ステップにだけ渡す。select・extract には渡さない。例外: report の自動の再試行の起動ステップ(「自動の再試行を起動する」)だけは、再試行の Issue があるときに限り、キーを受け取る(running を外す App の操作の 1 回。「16」)。同じく、Project の Status を更新ステップ(start の In Progress・report の In Review。「17」)だけは、キーを受け取る。
- 作業者ステップ(opencode)には、どの token もキーも無い(今と同じ)。
- 本文の取得と、判定ツールの再取得ステップにだけ、GITHUB_TOKEN(`issues: read`・`contents: read`)を渡す。

## 9. 既知の限界

- `blocked_by_added` は Actions の event に無い。依存を後から付けた Issue は、付ける前に起動していれば止まらない。PM は `pm-hold` を付けて作り、依存を付けてから外す(`unlabeled` で検知する)。
- `blocked_by_removed` も無い。依存を手で外しただけでは起動しない。Issue にコメントするか、本文を `edited` にすると、再評価される。
- 保存と取り込みは、衝突の損失を減らすだけで、衝突を無くさない。衝突は作業者が解消する(自動では解消しない)。ジョブが取り消された(cancel・時間切れ)ときは、保存ステップが `(failure() || cancelled())` で動く。猶予(約 5 分)の中で差分が作れなければ保存されない(「13」)。
- 同じ Issue への run が 2 つほぼ同時に来ると、start の再確認の間に両方が通ることがある。残りの時間枠は数秒。work の `concurrency` で作業は直列になるが、0 にはならない。
- start が途中で落ちると、それまでに付いた `running` が残る。PM が外す。report は動かない(start が成功していないため)。
- 作業ジョブのキーの一時ファイル(`$RUNNER_TEMP/botid-config.json`)は、作業ステップから読める(旧設計から同じ)。
- **未確認**: `Closes #N` の空の commit で Issue が閉じるか。pull で merge commit ができたときも閉じるか。閉じなかった場合は、report が GITHUB_TOKEN で閉じ、後続は起動しない(「7」)。
- **未確認**: App の操作で閉じた Issue が `issues: closed` の run をトリガーし、ブロックされていた後続を select が選ぶか。起きなければ、後続の Issue の本文を編集して `edited` を起こし、再評価する(上の `blocked_by_removed` と同じ手順)。
- **未確認**: App の操作で外した `running`(`issues: unlabeled`)が run をトリガーし、select が Issue を選ぶか(「16」の再試行の起動)。起きなければ、再試行は起動せず、Issue に `running` が残る。PM が外す。

## 10. PM の決定

依頼者に判断を求めるのは、依頼者だけが決められる事項だけにする。それ以外は PM が決め、ここに書く。

1. **起動する数**: ブロッカーの無い task を常に 60 件以上起票して、60 の作業を動かし続ける。起票は PM が `issue-drafts/WAVES.md` の波で行う。閾値(`queue/threshold`)と生成器は作らない。60 の同時実行は GitHub の上限に任せる。
2. **`pull_request`**: 置かない。PR を使う処理が無いため。
3. **ラベル**: 運用は `pm-hold`・`running`・`failed` の 3 種類。種別は Issue の Type(Task・Feature)、規模はプロジェクトの Size、優先度は組織の Issue field の Priority で指定する。PM は `needs-owner` を使わない(依頼者の判断待ちで起動を止める Issue は作らない)。表示用のラベルは PM が作る(`issue-drafts/LABELS.md`)。
4. **App の権限**: App の token で書くのは push ステップだけ(キーは名義設定ステップと push ステップにだけ渡す)。start・report は GITHUB_TOKEN(`issues: write`)で行う。ワーカー用の App には Issues の書き込みの権限が無いため、ラベル・コメント・close をこの形にする。
5. **受け入れコマンドの出所**: 本文の `accept` から取る(今の設計のまま)。本文を編集できるのは PM と依頼者だけにする。
6. **依存の手動の変更**: 「9」の既知の限界として扱う。
7. **機械的な作業**: 単独の Issue にしない。(a) 関数の一覧に 1 行ずつ足す作業は、M7 の一括の task の中の手順として、エージェントがスクリプトを書いて行う。(b) プラグイン 1 件につき表に 4 行を足す作業は、M5 のまとめた task の中の手順として、同じく行う。スクリプトだけの専用の経路は作らない。
8. **測り方と定義**: P1 は、ページを開いてから最初の idle まで 10 秒以内。P2 は、120 fps と、入力から画面の p95 が 17 ms 以下。P3 は、Song Mode の再生で underrun が 0。定義の出典の文書 `docs/ops/fidelity-and-performance.md` は、リポジトリに無い。120 fps は、表示の上限を外す起動の引数で測る(作業者が選び、報告に書く)。
9. **起動時の同意ダイアログ**: 測定ツールの中で「No thanks」で閉じる。製品の既定の動作は変えない。
10. **P3 の入力**: インストーラに含まれる demo・テンプレートのプロジェクトで、Song Mode の playlist を持つ物を、作業者が一覧から選び、ツールに記録する。依頼者の個人のファイルは使わない。
11. **外部プラグイン**: Serum 2・OTT・Vital の 3 件を全て対象にする。取得は FL のインストーラと同じ経路(extract ステップ)で、作業ステップはキーを持たない。
12. **「100 以上」の数え方**: DLL のファイル数で数える。
13. **VFX 系(OpenGL)**: 後回しの範囲は、023 の判定(import に opengl32 を含む物)で決める。039 は全群の後に自動で起動する。
14. **抽出ステップのキー**: 変えてよい。全件の抽出し直しは許容する。
15. **インストーラの一覧**: `inputs/fl-installer-files.tsv` に置き、作業ステップが commit する。013 の閾値(Effects の DLL 85 以上、Generators の DLL 45 以上)は、実数が下回る場合に作業者が実数に合わせて直してよい(理由を報告に書く)。
16. **完成の判定**: underrun の数など実測の値だけで判定する。耳の確認は行わない。
17. **エンジンの大きさ**: engine wasm の大きさの目標は無い。単一の wasm ファイルの上限は、ブラウザが読み込める約 1GB。超える場合は分割する。起動前に取る量は、P1 の実測で決める。
18. **M7 の目標**: P3 の再生中の命令数のうち、直接 wasm の割合が 99% 以上。
19. **依存の変更**: 外部プラグインの 3 件(027・028・029)は、音声の経路の修正(040)の後に入れる。
20. **同じファイルを変える Issue は `blocked by` でつなぐ**(PM の起票の規則)。同じ生成物の入力(`lift/harness/web/pack.args`・`lift/harness/web/seed.args`・`lift/crates/fe-build/tests/plan/*.txt` など)を変える Issue が並行すると、push ステップの pull で衝突し、作業が失われる(#1341 は #1319 と衝突して 3 回失敗した)。後から起票する側を、先に入る側の `blocked by` にする。
21. **cfhex の除外**: `guard/scan.sh` の 32 桁の 16 進の検査(cfhex)は、`lift/crates/*/tests/` の下の `*.rs`・`*.txt`・`*.tsv`・`*.hex` の行だけ除く。テストの機械語・画素のデータは 32 桁の 16 進を多く含み、識別子ではないため(`gdi.rs`・`gdi_bulk.rs` で 54 件の誤検出)。テストの外では今まで通り検査し、vendor・cfhost・python・mask・wranglergen は、テストの場所でも効く(`spec/guard.test.sh`)。

## 11. 依頼者の指示との対応

| 指示 | 設計 |
| --- | --- |
| Issues・PR の作成/更新、コメント作成を認める。workflow_dispatch は Issue 番号のみ、検知 event があれば不要 | `issues`・`issue_comment` の types を「2」の通り置く。`workflow_dispatch` は置かない(検知 event `issues: closed` がある) |
| Issue created で起動し、ブロッカーがあれば run は即座に終わる | opened の run は select だけ走り、対象が空なら以降は skip される |
| タスクの全情報を Issue に含める | 本文と ` ```accept ` ブロック。作業者には本文だけ渡す |
| `queue/`・`ci/tasks/`・`driver/` を削除し、マイルストーンは GitHub Milestones、タスクは Issues と sub-issues に | 削除は別の担当。この設計はこれらに依存しない |
| 依存は blocking/blocked-by で示し、ブロッカーの無いタスクは即座に起動 | `blocked by` の open が 0 の Issue を、起動の条件にする。ブロッカーが閉じた `closed` で後続を起動する(未確認。「9」) |
| PM 資料は `pm-work/` | この文書を含め、PM 資料は `pm-work/` に置く |
| Issues・Milestones・ラベル・PR への書き込みは承認まで禁止 | この文書は書き込みを行わない。ラベル・Issue は承認後に PM が作る |

## 12. 本番のデプロイ前のスモーク(e2e.yml の build)

`fe-build bundle` の後、`fe-build upload`・wrangler の前に、2 つの検査ステップを置く。(1) `tools/boot-check/boot-bundle.mjs` で起動を確かめ、状態が `engine-idle`・`standIn` が false・`error` が null のときだけ通す(boot-bundle の `error` が null でも、状態が idle とは限らないので、状態を別に見る)。(2) `tools/smoke/welcome-flow.mjs` で Welcome ウィンドウの 4 つの閉じ方(「No thanks」→ Default、Escape、「No thanks」→ Default の 1 回クリック、「I'm in」→ Default)を、流れごとに別の起動で走らせ、4 件とも `error` が無く、trap せず、idle に戻り、プロジェクトが開き、ウィンドウが閉じたときだけ通す。判定は、e2e.yml の build の中の `jq -e` ステップが行う(ツールの終了コードは流れの成否を表さないため)。どちらかが落ちれば、build は落ち、e2e と deploy は動かず、本番は更新されない(既定の `success()`)。判定の式は `spec/workflow.test.sh` の (m) が、fixture で実際に動かして確かめる。`HostFilesUnsupported` の件数は、正常時の値が未確認のため判定に入れない。時間の上限は、起動ステップ 15 分、フローステップ 30 分。Chrome は runner の画像の `google-chrome` を使う(作業ジョブの boot-check と同じ)。作業ジョブの判定(judge)には、まだ入れていない。判定には取り直した main の engine と bundle を作り直す段が要り、作業ジョブの時間が大きく増えるため、deploy のログで `fe-build engine` の所要時間を見てから決める。

ビルド直後の初回は冷える(OS のファイルのキャッシュ)。`boot-bundle` は、コールド起動を 1 回(`coldMs`)と、ウォーム起動を 3 回行い、`elapsedMs` はウォーム 3 回の中央値、`samples` に 3 回の値を出す(問題 B: runner の揺れ(7〜17 秒)で、変更と無関係な作業が 12,500 ms のゲートで偶然落ちた(#1401・#1415)ため。受け入れの式は変えず、見る値の揺れを減らす)。`welcome-flow` の流れごとの値は変えない。実機の初回の起動は、別の測定(実機のビーコン)で見る。

## 13. 時間切れと待ちの固まり

ジョブの上限(work は 350 分)に達すると、ジョブは取り消され、`failure()` は動かず、`cancelled()` ステップだけが猶予(約 5 分)の中で動く。#1342 の 2 回目の試行(run 45197326869)では、作業者がバックグラウンドのビルドを `tail --pid` で待ち、その待ちが戻らず、ジョブが時間切れで取り消され、作業が全て失われた(作業の保存ステップが動かなかった)。そこで、押せなかった作業と判定が落ちた作業の保存の条件を `(failure() || cancelled())` にし、保存ステップは通信をせず、取り消しで残った `.git/index.lock` を外してから差分を作る。報告ステップは、取り消された作業を `failed` にし、保存の有無をコメントに書く。次の再試行は、判定の出力が無い保存を、判定の前の取り消しとして続きから取り込む。

## 14. 本番の engine のゲート(廃止)

`fe-build upload` は、engine の sha256 が `lift/harness/web/verified.txt` の行に在るときだけ、本番の `manifest.json` を差し替えていた(`upload_gated_steps`)。ゲートの行は人が足す約束だったが、誰も足さなかったため、ゲートは静かに閉じたままだった。手順は落ちず、deploy は success のままだった。その結果、2026-11-22 18:53Z から 11-24 00:40Z まで約 3 日間、全ての engine の変更(HiDPI・音声の補充・メニューなど)が本番に出ず、本番は `b440e13a623a` の版のままだった(#1363 の実機のビーコンで確かめた)。940e08fd は、スモークが通った sha を deploy がゲートの行に足す暫定の形にしたが、ゲートそのものが deploy の迂回なので、ゲートを廃止した(#1378)。

今の形: `fe-build upload` は、常に bundle のファイルを上げ(`upload_sync_steps`)、最後に `manifest.json` を差し替える(`upload_manifest_step`)。順は変えない(ファイル → manifest)。main の deploy は、スモーク(起動の確認と Welcome ウィンドウの流れ)が通った engine を、常に本番に出す。スモークが落ちれば deploy は失敗し、本番は替わらない(既定の `success()`)。upload の後の「本番の manifest を確かめる」は、本番の manifest とこの build の manifest を `cmp` で比べ、違えば deploy を失敗にする。deploy が success でも、engine が替わったかは実機のビーコンの版で確かめる。

抽出ツリーのキー(`host-`)は、インストーラの名前と抽出の引数(`lift/crates/fe-build/src/main.rs`)と、extract-fl が repo から読む `lift/harness/seeds/os-fonts/` の 4 件を含む。含まないと、これらを変えても古いツリーが使われ、変更が本番に出ない(#1378 で足した)。

本番の bundle の入力(作業者の受け入れと同じにする)。`fe-build bundle` が読むのは、seed 表の行の host ファイル(`pack-seed.mjs` が SHA-256 を照合して入れる)と、`pack.args` の lazy 指定、それに `pack_step_for` が見つけた `error-offline.html`(`lift/out-app/host-extra/resources/System/Internet/`)だけである。seed 表の行は、言語・テーマ・テンプレート・demo・Blocks・内蔵プラグインの DLL の多くを含み、deploy は `extract-fl` で host に取り出す。作業者の resources ツリー(`ci/resources-prefixes.txt`)は、deploy の「resources を取り出す」ステップも取り出すので、オフラインのページが本番の bundle に入る(それまでは、deploy ツリーに無いので黙って省かれた)。ツリーの中の余分な物は、seed 表に無いため bundle に入らない(コピー不要の理由)。内蔵プラグインツリー(`host-extra/plugins`)と起動用の実行ファイル(`host-extra/exe`)は、bundle の入力ではなく、ツール(tools/plugin-hooks・tools/feat-c1-hidpi)だけが読む。bundle の中身は、「bundle の中身を確かめる」ステップが、オフラインのページと、言語・テーマ・テンプレートの代表 1 件ずつを manifest で確かめる。

作業者の受け入れの連鎖で作られる物は、deploy の連鎖でも作られる(`spec/workflow.test.sh` が、`pack.args` の参照を検査する。#1337 の OTT の wasm は `fe-build bundle` が作り、その入力は `fe-build external` が取る。deploy.yml は 100 行以内、e2e.yml は 200 行以内(「19」)、シェルスクリプトを run に書かないため、生成ステップは fe-build に置く)。

外部プラグインの wasm(`pack.args` の `lift/out-app/plugins/` の lazy 指定)は、インストーラが `lift/out-app/external` に在る時だけ bundle に入る。作業者の run では、ラベル `plugin-external` の Issue だけがインストーラを置くので、他の Issue の受け入れの bundle は、その lazy 指定を省き、省いた物を標準エラーに 1 行ずつ出す。`fe-build bundle` は、3 件が 1 つも無ければ省き、一部だけ在る・一致しないときは止まる。deploy は「resources を取り出す」ステップで 3 件を必ず取るので、wasm は必ず入り、「bundle の中身を確かめる」ステップが、`pack.args` の外部プラグインの lazy の全てが manifest の lazy に在ることを確かめる(無ければ deploy を失敗にする)。将来、Serum 2・Vital の build が重くなったら、build の結果を R2 のキャッシュに置く(キーは入力のハッシュ)。

deploy で `[skip ci]` を使わない(依頼者の指示。main の push が deploy を迂回しないように)。judge が、作業の commit の題名と本文に、skip ci などのマーカーが在れば落とす。push ステップは、Issue の題名からマーカーを除去してから空の commit を作る。pm-work だけの push は、paths の filter で deploy が起動しないので、マーカーを付ける理由が無い。

待ちが 1 つでジョブの上限の全てを使わないよう、作業者への規則を `AGENTS.md` の「作業者の手順」に置く。ビルド・測定などの長いコマンドは、バックグラウンドで起動して終了を待たず、フォアグラウンドで直接実行する。シェルツールの `timeout` 引数は最大 5400000(90 分)とし、90 分で戻らないコマンドは固まったとみなして状態(ログの末尾と `ps`)を確かめる。作業は開始から 4 時間 30 分を過ぎたら、受け入れが通っていなくても commit して報告を書いて終える(ジョブの上限 5 時間 50 分に対し、報告を書く余裕を残す)。

## 15. 公開のログに出さない値(endpoint とアカウント ID)

このリポジトリのログは公開される。runner は `GITHUB_ENV` に書いた値を後続の全ステップの env 表示に出すため、endpoint とアカウント ID は `GITHUB_ENV` に書かず、runs-on/cache ステップの `env:` には秘密(secrets)の値として渡す。runs-on/cache は endpoint を環境変数でしか受けないので、この移行は秘密の登録の後に行う(登録の前に移すと cache が壊れる。現行の書き方は、登録まで残る)。

## 16. push の衝突の自動の再試行

作業ジョブの「通った変更を main に push する」ステップが、main との衝突(`git pull` の merge の衝突)で 3 回とも落ち、最後の試行が衝突だったときは、同じ Issue を自動で再試行する(手で `/retry` しなくてよい)。push の拒否(`remote rejected`・権限・保護による失敗)は対象外で、従来どおり `failed` を付ける(再試行しても同じ結果になるため)。

- マーカー: push ステップは、衝突のときだけ、GITHUB_OUTPUT に `push_conflict=true` を書き、衝突したファイルのうち `pm-work/` の外の名前を `out/push-conflict.txt` に残す(成果物 `agent-<番号>` に入る)。最後の試行が拒否なら、前の試行が衝突でもマーカーを残さない。
- 判定: 報告の「結果を集める」ステップが、作業ジョブの結論が failure で、Issue が open で、マーク(`out/push-conflict.txt`)が在るとき、Issue のコメントのうちマーカー行 `<!-- auto-retry:push-conflict -->` を含む物の数 k を数える。`tools/auto-retry.mjs decide` が、k が 2 未満なら `retry`、2 以上なら `fail` を出す。
- retry(k が 2 未満): 報告が、マーカー行と「自動で 1 回やり直す(k+1/2)」を含むコメントを書く(GITHUB_TOKEN)。`failed` は付けない。`running` の除去は、報告の最終ステップ(App の token)で行う。
- fail(k が 2 以上): 従来どおり `failed` を付け、「自動の再試行を 2 回行ったが、衝突が続く。人手(PM)が見る」と書く。
- 上限: 1 つの Issue につき自動の再試行は 2 回まで(初回と合わせて最大 3 回の push)。数えるのはマーカー行の入ったコメントだけなので、人の `/retry` は数えを増やさず、上限も変わらない。
- 起動の方式: GITHUB_TOKEN で行ったコメント・ラベルの変更は、次の run をトリガーしない。そこで、再試行の起動ステップは App の token で `running` を外す。外すと `issues: unlabeled` のイベントが起き、select が Issue を選ぶ(`failed` が無く、`running` も無いため)。同じ Issue の run は concurrency(`agent-<番号>`、`cancel-in-progress: false`)で直列になるので、再試行の run は、今の run(報告まで)が終わってから始まる。再試行の run は、前回の作業(`work.diff`)を「前回の作業を取り込む」ステップで載せてから始め、受け入れを通して push する。
- キー: App の秘密鍵を受け取るのは、報告の「自動の再試行を起動する」ステップだけで、再試行の Issue があるときにだけ動く(「8」)。そステップは、botid の設定を作り、`gh` の設定ディレクトリを使って `running` を外し、使い終えたキーの一時ファイルと `hosts.yml` を消す。
- 確認の状態: マーカー数え方と判定と、`running` の除去の呼び出しは `spec/auto-retry.test.mjs` と `spec/workflow.test.sh` の (u) で確かめる。App の操作が run をトリガーすることと、報告ステップが App の名義で `gh` を使えることは、実際の run で確かめるまで未確認(「9」)。

## 17. Project の Status(In Progress・In Review)の更新

- 対象: 組織のプロジェクト `signature-studio/3` の Status(単一選択)。start ステップが、起動した Issue を `In Progress` に移し、report ステップが、結果を書いた後に `In Review` に移す。ツールは `tools/project-status.mjs set <選択肢の名前> <番号>...`。選択肢は名前で引き、大文字・小文字の違いは無視する(実物の選択肢は `In progress`・`In review`)。
- 順序: In Progress は claim の後(エージェントの開始の直前)。In Review は、結果記録ステップ(閉じる処理を含む)の後で、自動の再試行の起動より前。再試行の run は、その後に起動するため、最後の Status は再試行の作業の In Progress になる。
- 閉じた Issue は触らない。閉じた Issue は、Project の組み込みの自動化が Done にする。移すのは、Issue が open のときだけ。
- 権限: 組織のプロジェクトは GITHUB_TOKEN では読み書きできないため、App の token を使う。App に組織のプロジェクトの読み書きの権限が要る(PM が App の設定で足す)。ローカルの gh の資格では、Status の選択肢(`In progress`・`In review` を含む)を読めた。App の権限は、run でしか確かめられないため未確認。
- 失敗: 権限が無い・Project が読めない・選択肢が無い・gh が失敗したときは、理由を標準出力に 1 行ずつ出し、ステップは 0 で終わる(作業は止めない。`continue-on-error` は使わない)。権限が無いときは、Issue に注記を 1 回だけ書く(印 `<!-- project-status:no-access -->` のコメントが在れば書かない)。App の token を取れないときも、理由を出して 0 で終わる。
- キー: App の秘密鍵を受け取るのは、start と report の Project ステップだけ。作業者ステップと作業ジョブには渡さない。
- テスト: `spec/project-status.test.mjs`(合成の応答とモック gh でツールを試し、agent.yml ステップの置き場所・条件・キーを確かめる)。

## 18. 版ごとの関数名の表(実機の trap の関数を引く。#1404)

- e2e.yml の build は `fe-build bundle` の後に、`lift/out-app/gen/wasm-func-names.tsv` を `gzip -9` して、artifact `func-names-<版>`(版は manifest の `bundle.version`。保存は 90 日)に上げる。表が無ければステップは失敗し、e2e の run は失敗する。スモークを通った版の物だけを上げる(deploy の upload・wrangler で落ちた版の artifact は残る)。
- 取り出し: `gh run list -w e2e.yml` で版の run の ID を探し、`mkdir -p <dir>/func-names-<版> && gh run download <ID> -n func-names-<版> -D <dir>/func-names-<版>`。ツールは `node tools/perf-beacons/summary.mjs <記録の dir> --stops --func-names-dir <dir>`(`--func-names <file>` は、フォルダ名 `func-names-<版>` の中の file だけ)。trap の `wasm-function[N]` は、記録の版の表で名前に引かれ、フィンガープリントに ` [fn=名前]` と出る。
- 表が無い版は ` [fn=? 表が無い版]`、表に無い番号は ` [fn=? 表に無い番号]` と出る。この変更より前に deploy された版は artifact が無く、取り出せない(その版の trap は ` [fn=? 表が無い版]` のまま)。
- テスト: `spec/perf-funcnames.test.mjs`(合成の表と記録)と、`spec/workflow.test.sh` の (w)(deploy ステップの並び・名前・保存の日数・ステップの動作)。

## 19. E2E のゲート(e2e.yml と deploy.yml。Issue #1407)

- 構成(2 つのワークフロー。2026-11-26 に分けた)。`.github/workflows/e2e.yml`(`name: e2e`。`push` で起動)は 2 つの job を持つ。`build`: engine と bundle を作り、起動の確認・流れ A〜D・bundle の中身・関数名の表を検査し、`app/dist` と `lift/out-app/bundle` を R2 のキャッシュに保存する(保存は build の最終ステップ)。`e2e`: `needs: build`。`strategy.matrix` の 1 シャードずつ、キャッシュから取り、`node tools/e2e/run.mjs ${{ matrix.args }}` を動かし、`jq -e -s -f tools/e2e/judge.jq` で判定し、artifact `e2e-<matrix.name>-<github.sha>` を上げる(30 日、`if: always()`)。`.github/workflows/deploy.yml` は、`workflow_run`(`workflows: [e2e]`・`types: [completed]`)で起動する 1 つの job `deploy` を持つ。job の `if` は `github.event.workflow_run.conclusion == 'success'` で、e2e の run が成功した後にだけ動く。checkout とキーの `bundle-<sha>` は `workflow_run.head_sha`(e2e の run と同じ commit)を使う。キャッシュから取り、`fe-build upload`・本番の manifest の確認・wrangler を行う。
- 位置の理由。旧版は 1 つの job の中で E2E を直列に動かしていた(スモーク 3 シナリオ × 4 表示で約 10 分)。シナリオを増やすと deploy が延びるため、E2E を並列のシャード(matrix の 1 行ずつ)に分けた。deploy.yml は e2e.yml が成功した後にだけ動く。どれかのシャードが落ちれば e2e の run は失敗し、deploy は動かず、本番は替わらない。
- 2 つに分けた理由(依頼者の指示 L-007 を守る)。3 つの job に分けた版は deploy.yml が 160 行になり、上限を 220 行に緩めていた。E2E の並列を保ったまま、E2E を e2e.yml に移し、deploy.yml は 1 つの job に戻して 100 行以内に収めた。
- シャードを増やす: `e2e.yml` の `e2e` の `strategy.matrix.include` に、`{name: <名前>, args: "--scenarios <集合> --displays <表示>"}` を 1 行足す。`name` は artifact の名前に入るので、一意にする。増やすのは `args` の文字列だけで、job の構成は変えない。将来は、シナリオを分ける `--shard i/n` と、領域(`--area`)の行を、同じ matrix に足す。
- キャッシュ: e2e.yml の build は `bundle-${{ github.sha }}` で保存し(この run だけ。`fail-on-cache-miss: true` で取得ステップがキーの無いまま進むのを防ぐ)、e2e の取得も同じキーを使う。deploy.yml は `bundle-${{ github.event.workflow_run.head_sha }}` で取る(e2e の run と同じ commit)。置く物は `app/dist` と `lift/out-app/bundle`(raw・br・manifest.json)。公開の artifact には置かない(FL の資源は R2 のキャッシュだけに置く。agent.yml と同じ方針)。大きさは見積もり(raw の lazy と engine の合計は 586 MB を実測。seed と br は未計測で、合計は約 1 GB 前後と見込む)。取得ステップの前に `fe-build endpoint` を呼ぶ(runs-on/cache の接続先は GITHUB_ENV から読む。「15」)。
- demo の曲(`Data/Demo projects`・46 件。file-open-demo と resilience が `lift/out-app/host/resources/` から読む)。build は `resources を取り出す` の後に `lift/out-app/host-extra/resources/Data/Demo projects` を `demo-${{ github.sha }}` で保存する。e2e と e2e-full(20)の取得ステップは同じキーを `fail-on-cache-miss: true` で取り、`lift/out-app/host/resources/Data/` に `cp -a` で置く。bundle ツリー(`lift/out-app/host/`)は build では触らない(bundle の入力と、host のキーの保存を変えない)。bundle のキーと path は変えない(deploy が取る)。
- キーの渡し方: R2 のキャッシュキーは、e2e.yml の build ステップと、e2e と deploy のキャッシュの取得ステップだけに渡す。e2e の run・判定・artifact ステップにはキーを渡さない。R2_ARTIFACT のキーは e2e.yml の build だけ。CLOUDFLARE_API_TOKEN は deploy.yml の wrangler ステップだけ。
- 判定(`tools/e2e/judge.jq`): 行数とシナリオ数は決め打ちしない(シャードごとに 1 表示の 1 行か、random の 2 行)。1 行以上あり、全ての行が servedHeadersMatch で error が無く、マーク(`expectFail`)の無いシナリオは ok が trueで、pageErrors・consoleErrors・stuckToasts・failedRequests が 0。マーク(`expectFail`。例 #1406)の付いたシナリオは ok を問わず、通ったら標準エラーに警告を出す(落とさない)。
- 既に在る欠陥は、`expectFail`(Issue の番号つき)にして、ゲートは新しい退行だけを止める。`expectFail` のシナリオの、`pageErrors`・`consoleErrors`・`failedRequests` は 0 を求める(`stuckToasts` は、その Issue が扱う表示の欠陥なので問わない。数は JSON に出る)。
- 停止の理由(`engineStop`: 製品の beacon の `engine.exit` と、エンジンのログの停止の報告)と、ウィンドウ一覧の取得の再試行の数(`dumpRetries`)は、シナリオの JSON に出す。1 本だけ動かすのは `--only <シナリオ名>`(テストのツール。ゲートは使わない)。
- 120 Hz に届かない事実(achievedFps)は JSON に出るが、ゲートは落とさない(runner に GPU が無い)。
- 時間の上限: e2e の job は `timeout-minutes: 120`(ハングを止める)。旧版の既知の限界(ステップに上限が無く、止まれば run を取り消すしかなかった)を、job の構成に改めて解消した。
- 行数の制約(依頼者の決まり L-007 の 100 行): deploy.yml は 100 行以内、e2e.yml は 200 行以内。どちらも 1 行 80 字以内・シェルスクリプトを実行しない・ローカル action と再利用ワークフローと composite action を使わない・Makefile を作らない。`guard/deploy-lint.sh` が、ファイル名で上限を決めて検査する。deploy.yml の `if:` は e2e の成功の 1 つだけを許す。e2e.yml の `if:` は、ブランチ・イベントでステップをスキップしない。指示一覧 L-007 の書き換えは PM が行う。

## 20. 全シナリオの E2E(e2e-full.yml。非ゲート。Issue #1407・#1485)

- 構成。`.github/workflows/e2e-full.yml`(`name: e2e-full`)は、`workflow_run`(`workflows: [e2e]`・`types: [completed]`)で起動する。job `shard` は e2e が成功した時だけ動き、領域とシャードの matrix を、`run.mjs --area <領域> --shard i/n` で回す。job `report` は `always()` で、全シャードの結果から網羅の表を作る。
- 群(concurrency)。`group` は e2e の結論が success の時だけ `e2e-full-main`(新しい成功が古い run を取り消す)、それ以外は run ごと(`e2e-full-${{ github.run_id }}`)。
- 群を分けた理由: e2e が取り消された時も workflow_run は来て、その skip の run が、同じ群で動く正しい run を `cancel-in-progress` で取り消していた(実例 45880900455。約 45 分の run が最後まで走らなかった)。
- 別のワークフローにした理由: e2e.yml に足すと deploy(e2e の成功を待つ)が全シナリオを待つことになる。e2e-full は deploy の前提ではない。落ちても本番は替わらない(非ゲート)。
- matrix の決め方: シャード数は、`.min` の最小件数とシナリオのファイル数の多い方を 30 で割って切り上げる。ただし、シナリオのファイル数で頭打ちにする(空のシャードは `run.mjs` が「no scenario is selected」で落ちるため)。今の matrix は 52 行(上限 80)。領域の Issue がシナリオを足したら n を増やす。増やさないと、1 シャードが予算 35 分を超え、超えた分は skipped になって赤になる。
- 表示は `4k-dpr1,4k-dpr2` の 2 行(random は使わない)。1 job の上限は 60 分。`--budget 35m` の後は新しいシナリオを始めない。
- 結果の読み方: 表は領域ごとに、シナリオ・結果(シナリオ×表示)・ok・マーク付き(既知の欠陥の失敗)・マークなし(ゲートの失敗。ここを直す)・網羅(機能)・通ったシナリオ数と最小(`.min`)を出す。マークなしの失敗は、表の下に id と表示で並ぶ。
- 判定は 2 段階。各シャードは `run.mjs` の受け入れ(マークなしの失敗で赤)。report は `tools/e2e/judge-coverage.jq` で、領域ごとの `.min` を下回ると赤。
- 公開の artifact は、結果の JSON(保持 14 日)と coverage.json だけ。画像は上げない。R2 のキーは、キャッシュの取得ステップだけに渡す。
- 未確認: 各シャードの実時間(cargo build と bundle の取得を含む)は、この runner ではまだ計測していない。
