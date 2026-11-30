---
draft: "289"
title: "Plugin Manager の走査(Find installed plugins)が `DispatchMessageW` で止まる: 別のスレッドのウィンドウの message を扱わないように、ウィンドウの所有スレッドと message の取り出しを、Windows の仕様に直す"
type: "Task"
milestone: "M6 外部プラグイン"
parent: "024"
blocked_by: []
labels: ["plugin-external"]
size: "L"
priority: "High"
project: "signature-studio/3"
---

## 目的

#1569 の測定で、FL の Plugin Manager の走査(「Find installed plugins」)が、`DispatchMessageW` の停止(exit 134)で止まり、Plugin database の一覧(依頼者が見る一覧。Serum 2・Vital・OTT の名前を含む)が作られないことが分かった。この Issue の目的は、走査が止まる原因を特定し、Windows の仕様どおりに直して、走査の結果が Plugin Manager の一覧に出るところまで進めること。

## 背景

- 走査の経路: 「Find installed plugins」を押すと、`ShellExecuteW` が `PluginManager.exe -deepscan` を、エンジンの中の **1 つのスレッドとして** 起動する(`lift/runtime/fle_wall_ia2.c` の `fle_imp_ShellExecuteW` → `lift/runtime/fle_realmod.c` の `fle_realmod_shell_program` → `fle_thread_spawn`)。
- 停止: クリックの 0.2 秒後に、次の行で止まる(exit 134。一覧は「0 plugins」のまま)。
  - `fle: DispatchMessageW: the message is for a window that another thread owns: the page gives no behaviour`
- 停止の場所は `lift/runtime/fle_win.c` の `dispatch_message`(判定は `tab[i].owner != fle_thread_current()`)。`pm-work/findings/runtime-stop-sites-classified.tsv` では、この停止は「(b) 判断保留・残した」と分類されていた。この Issue では、停止の判定を外すのではなく、この message が届く経路を直す。
- LoadLibraryW(OTT の PE)と GetPluginFactory へは、この停止より前に進まないので、観測されていない(確認できない)。
- Windows の仕様(Microsoft Learn の GetMessage・PeekMessage・PostMessage・SendMessage・SetTimer・DispatchMessage の定義)を、直す際の基準にする。要点: ウィンドウは、それを作ったスレッド(所有スレッド)のもの。`GetMessage`・`PeekMessage` が返すのは、呼び出したスレッドが所有するウィンドウの message と、スレッド自身の message だけ。`PostMessage` は、ウィンドウの所有スレッドのキューに入る。別のスレッドのウィンドウへの `SendMessage` は、所有スレッドで処理され、送り手は待つ。`SetTimer` の hWnd は、呼び出すスレッドが所有するウィンドウでなければならない。
- 原因は未特定。候補(この Issue で確かめる):
  - (i) ウィンドウの所有スレッドの記録の誤り: `lift/runtime/fle_win.c` の `fle_imp_CreateWindowExW` が `tab[idx].owner` に入れる値。
  - (ii) message の取り出しの誤り: `lift/runtime/fle_thread.c` の `match`・`fle_thread_queue_find` は、hWnd が 0 のとき、キューの中の任意のウィンドウの message に一致する。キューへの入れ方は `fle_thread_post` の呼び出し元(`fle_win.c` の `PostMessageW`・`PostThreadMessageW`、`fle_input.c` の入力)。`fle_input.c` の `ev_thread` と `mouse_target` は、ウィンドウの所有スレッドで宛先を決める。`translate_one` が作る message の hwnd が、同じ所有スレッドのウィンドウかは、この Issue で確かめる。`fle_win.c` の `fle_win_synth_message`(WM_PAINT・WM_TIMER の選び方)も候補。
- 既存のウィンドウのテスト: `lift/crates/fe-lift/tests/window.rs`(C の stub を入れた `fle_dispatch_table` の形。`tests/callback.rs` と同じ形)。

## 読む物

- `pm-work/findings/external-guest-ott.md`(全部。特に 2 節・3 節と、付録の `fle:` の行)
- `lift/runtime/fle_win.c`: `dispatch_message`、`fle_imp_CreateWindowExW`(owner の代入)、`fle_imp_GetMessageW`・`fle_imp_PeekMessageW`・`filter_ok`、`fle_imp_PostMessageW`・`fle_imp_PostThreadMessageW`、`fle_imp_SendMessageW`、`fle_win_synth_message`、`fle_imp_SetTimer`
- `lift/runtime/fle_thread.c`: `fle_thread_queue`・`match`・`fle_thread_queue_find`・`fle_thread_post`・`fle_thread_send`・`fle_thread_dequeue_sent`
- `lift/runtime/fle_input.c`: `ev_thread`・`mouse_target`・`translate_one`・`fle_input_synth`
- `lift/runtime/fle_realmod.c`(`fle_realmod_shell_program`)、`lift/runtime/fle_wall_ia2.c`(`fle_imp_ShellExecuteW`)
- `lift/crates/fe-lift/tests/window.rs`、`lift/crates/fe-lift/tests/callback.rs`(テストの形)
- `tools/e2e/scenarios/plugins/find-installed.mjs`(走査のシナリオ。`expectFail`・`expectStop` に `#1569` の印)
- `tools/e2e/run.mjs`(冒頭のコメント。出力の行の形: `scenarios`・`engineStop`・`results`)、`tools/e2e/lib/plan.mjs`(`scenarioResult`)
- `pm-work/findings/startup-lazy-defer.md`(1 節: `fe-build engine` が 90 分を超えたときの扱い)

## やること

0. 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。

a. **原因を特定し、報告の先頭に書く**: 次を読んで確かめる。
   - ウィンドウの所有スレッド `owner` は、`CreateWindowExW` の時に、どのスレッドの値が入るか。
   - PluginManager のスレッドの `GetMessage` が返した message の hwnd と、そのウィンドウの所有スレッド。
   - 停止の直前の message の経路: どのキューに、どの hwnd の message が入ったか(`fle_thread_post` の呼び出し元の一覧で確かめる)。
   原因を、(i) ウィンドウの所有スレッドの記録の誤り、(ii) message の取り出しの誤り、のどちらかに特定する。両方なら両方を書く。実測と推定は行頭で分ける。

b. **Windows の仕様どおりに直す**:
   - PluginManager のスレッドの message は、そのスレッドが取る。FL の主スレッドの message は、主スレッドが取る。
   - 別のスレッドのウィンドウへの `SendMessage` は、所有スレッドで処理され、送り手は待つ。未実装なら実装する。
   - `dispatch_message` の `fle_stop` を外すだけの直しはしない。別のスレッドのウィンドウの message が届く経路を直す。

c. **テスト(先に red)**: `lift/crates/fe-lift/tests/window.rs` に、次のテストを足す。直す前に、落ちることを確かめる。
   - 2 つのスレッドが、それぞれウィンドウを作り、それぞれの `GetMessage` が、自分のウィンドウの message だけを返す。
   - 他のスレッドのウィンドウへの `PostMessage` は、そのウィンドウの所有スレッドの `GetMessage` が受ける。
   - `DispatchMessage` が、取った message のウィンドウの手続き(wndproc)を呼ぶ。
   期待値は、Windows の仕様から書く。C の実装から読み戻さない。

d. **E2E**: `tools/e2e/scenarios/plugins/find-installed.mjs` を、次の形にする。
   - 走査が完了し、Plugin Manager の一覧に、内蔵のプラグインの名前が 1 件以上出ることを確かめる。ok は、その時だけ true にする(条件を弱めない)。
   - 戻り値の `results` に次を入れる: `listed`(一覧に出た内蔵のプラグインの名前の数。整数)、`fleLines`(クリック後の `fle:` の行の数)、`dbFiles`(クリック後に FL が作った Plugin database のファイルの名前。`fle: CreateFileW` の行から、`Installed\` の下の `.nfo`・`.fst` を、20 件まで)。
   - 走査が完了したら、`expectFail` と `expectStop` の印(`#1569`)を外す。
   - 走査が別の所で止まったら、その停止の行を報告に貼り、`expectStop` を `'new'` に付け替える。`expectFail` は `#1569` のまま残す。次の停止は、PM が次の Issue にする(この Issue の範囲は、`DispatchMessageW` の停止を直すこと)。
   - 実行: `(cd tools/e2e && npm ci && npx playwright install chromium)` の後、`node tools/e2e/run.mjs --only plugins/find-installed --displays 4k-dpr1`。

e. **所見 `pm-work/findings/plugin-manager-scan.md`**: 次の節を、この順に書く。
   1. 測り方(build・起動・シナリオの名前と実行の引数。`date -u`・nproc・loadavg)
   2. 原因(a の結果。実測と推定を分ける)
   3. 直し(b の変更の要約と、それが仕様のどれに当たるか)
   4. 走査の観測: 走査の後の `fle:` の行の表(行・要求・結果)と、`listed`・`fleLines`・`dbFiles` の値
   5. 次の停止(あれば、その行を貼る。無ければ「無い」と書く)
   6. 確認できなかった物(理由つき)

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const cap=Number(fs.readFileSync("pm-work/findings/wave2-round2.md","utf8").match(/^startup-cap-bytes: (\d+)$/m)[1]);const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true&&r.preBootBytes<=cap;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && cargo test --release --locked --manifest-path lift/Cargo.toml -p fe-lift --test window && (cd tools/e2e && npm ci && npx playwright install chromium) && node tools/e2e/run.mjs --only plugins/find-installed --displays 4k-dpr1 > "$RUNNER_TEMP/scan.jsonl" && node -e 'const fs=require("fs");const t=fs.readFileSync(process.argv[1],"utf8");const L=t.trim().split("\n").map((l)=>JSON.parse(l));const S=L.flatMap((r)=>r.scenarios??[]);const F=S.find((s)=>s.id==="plugins/find-installed");const done=!!F&&F.ok===true&&F.expectFail===null&&F.expectStop===null&&F.engineStop===null&&Number(F.results?.listed)>=1;process.exit(L.length===1&&L[0].error===null&&!!F&&F.skipped!==true&&F.error===null&&!/another thread owns/.test(t)&&(done||F.engineStop!==null)?0:1)' "$RUNNER_TEMP/scan.jsonl" && test -f pm-work/findings/plugin-manager-scan.md && npm test --prefix app && cargo test --locked --manifest-path lift/Cargo.toml -p fe-build -- --skip the_second_wave_is_160_dlls --skip the_second_wave_with_its_data && bash guard/scan.sh
```

判定の基準:
- 起動確認(`boot.json`)が engine-idle・`standIn` が false・`error` が null・`elapsedMs` が 20,000 以下。
- 流れ A〜D の 4 行が、`error` が null・engine-idle・`standIn` が false・`trapped` が false・`hostErrors` が 0・`opened` が true・`preBootBytes` が `pm-work/findings/wave2-round2.md` の `startup-cap-bytes` 以下。B と D は `welcomeClosed` が true。
- `fe-lift` の `window` のテスト(c の 3 件を含む)が通る。
- `plugins/find-installed` の行が 1 件あり、結果に `another thread owns`(`DispatchMessageW` の停止の行)が無い。走査が完了した時は、`ok` が true・`expectFail` と `expectStop` が null・`engineStop` が null・`results.listed` が 1 以上。別の所で止まった時は、`engineStop` が入る(その停止は `DispatchMessageW` ではない)。
- `pm-work/findings/plugin-manager-scan.md` が在る。
- `npm test --prefix app` と `fe-build` のテストが通る。`bash guard/scan.sh` の指摘が 0 件。
- 報告に、`fle:` の行の表と、`listed`・`fleLines`・`dbFiles` の値を書く。

## 作業の進め方

- 作業を始めてから **3 時間を過ぎたら**、受け入れが通らなくても、作業ツリーを commit して、所見と報告を書いて終える。判定は受け入れの式を全部実行し、build を含む(約 2 時間 30 分かかる)。3 時間 30 分を超えると、ジョブの上限で取り消される。
- ビルドと E2E は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- `fe-build engine` が 90 分を超えそうなら、`hybrid` ステップを手で再実行してよい(`pm-work/findings/startup-lazy-defer.md` の 1 節)。受け入れの式は、`fe-build engine` を丸ごと行う。
- 段ごとに commit する(a の試験・b の直し・d の E2E・e の所見)。`git add` は 1 件ずつパスを指定する。未 commit の変更を残さない。
- sleep・`&`・先頭の `timeout` は使わない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。オプションを作らず、既定で直す。
- Python と OCR を使わない。
- ベンダー名と Cloudflare の識別子を、ファイルにも報告にも書かない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author`・`GIT_*` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。リポジトリの外に作らない。
- 停止の判定を外すだけの直し、テストの期待値を弱める直し、印を消すだけの直しはしない。
- `app/` を変えると、main の `deploy.yml` が動く(報告に書く)。

## 他のタスクとの関係

- #1324(外部プラグイン)の子。#1569(OTT を FL のゲストから読めるかの測定)の結果を受ける。
- この Issue の後の順序(PM が決める): OTT の VST3 の置き場の VFS 行と PE の配信 → 実モジュールの行 → Plugin database の名前 → Channel Rack で作る。
