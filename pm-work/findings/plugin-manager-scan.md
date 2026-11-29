# #1576 Plugin Manager の走査: DispatchMessageW の停止の原因と直し(走査の後の観測)

結論: 停止の原因は、(ii) message の取り出しの誤り。入力(マウス)の訳した message を一つの列に入れ、列の行き先のスレッドを一つだけ持っていた(`lift/runtime/fle_input.c` の `outq.thread`)。一回の移動で、離れた窓(別のスレッドの窓)の WM_MOUSELEAVE と、入った窓(走査のスレッドの窓)の WM_MOUSEMOVE が同じ列に入ると、列の行き先は後から入った方の値になり、もう一方のスレッドが別スレッドの窓の message を取って `DispatchMessageW` で止まった。直した後は、同じ停止(`another thread owns`)は起きず、走査は次の停止まで進んだ(4 節)。走査は完了していない。一覧は作られず、`listed` は 0 のまま。

## 1. 測り方

- 開始: `date -u` 17:22:50(UTC)。runner: nproc 4、loadavg(17:25:38)0.79 0.85 0.42。
- 前の作業の取り込み: 前回の run の作業は `lift/crates/fe-lift/tests/window.rs` で衝突した。両側(#1550 の IsDialogMessage の試験と、#1576 のスレッドの試験)を残して解消し、コミットを段ごとに分けた: `42847b89`(試験)、`e55f9191`(直し)、`12324b8b`(E2E)、`646318f4`(fe-build の記録。3 節)。前回の所見にあった hash(`a0e52611`・`81eaaa1a`・`208bdedd`)は、この履歴に無い。
- 試験(先に red、その後 green): `cargo test --release --locked --manifest-path lift/Cargo.toml -p fe-lift --test window`。
  - red: 直す前の `fle_input.c`(`0a48b10e`)で、`a_move_across_two_threads_gives_the_leave_to_the_thread_of_the_old_window_and_the_move_to_the_other_thread` が `fle: DispatchMessageW: the message is for a window that another thread owns: the page gives no behaviour` で落ちた(1.26 s)。
  - green: 直した後、`window` は 41 件すべて通る(14.61 s)。
- build(受け入れの式の順):
  - `npm run build --prefix app` と `cargo build --release --locked --manifest-path lift/Cargo.toml`: exit 0。`rm -rf lift/out-app/b2d-src lift/out-app/gen`、`node tools/place-plugin-dlls.mjs`: `{"placed":0,"present":191,"missing":0,"mismatch":0}`。
  - `lift/target/release/fe-build engine`: exit 0。17:25:47 → 17:59:26(2019.3 s)。
  - `lift/target/release/fe-build bundle`: exit 0。17:59:31 → 18:54:01(約 55 分)。
- 起動の確認(`tools/boot-check/boot-bundle.mjs`): `state` engine-idle・`standIn` false・`error` null・`elapsedMs` 10,365。
- 流れ A〜D(`tools/smoke/welcome-flow.mjs`): 4 行とも `error` null・engine-idle・`standIn` false・`trapped` false・`hostErrors` 0・`opened` true。`elapsedMs` 9,895・9,903・10,002・9,772。`preBootBytes` 348,362,973(上限 370,000,000)。B と D は `welcomeClosed` true。
- E2E: `(cd tools/e2e && npm ci && npx playwright install chromium)` の後、`node tools/e2e/run.mjs --only plugins/find-installed --displays 4k-dpr1`(18:57:07 → 18:59:00)。row の `accepted` true。シナリオの `ms` 69,321。`--engine-logs` を付けた再実行(19:00 台)でも同じ停止。その engine log は 814 行、クリックの後は 245 行目以降(シナリオの `after` は 570 行)。
- 他の確認: `npm test --prefix app` exit 0。`cargo test -p fe-build`(`--skip the_second_wave_is_160_dlls --skip the_second_wave_with_its_data`): 35 件通る(3 節の記録の直しの後)。`bash guard/scan.sh`: 0 件。
- 入力に関わる他の試験(`fle_input.c` を使う試験の 23 本)は、結果を 6 節に書く。

## 2. 原因

(a) 観測(実測)

- 窓の所有スレッドの記録は正しい: `lift/runtime/fle_win.c` の `CreateWindowExW`(1586 行)が `tab[idx].owner = fle_thread_current()` を入れる。試験で、窓 A の所有は 0、窓 B の所有は 1(直した後の試験の出力 `A wndproc … thread 0`・`B wndproc … thread 1`)。
- 直す前の試験(red)で、停止の文言が出た: `fle: DispatchMessageW: the message is for a window that another thread owns: the page gives no behaviour`。手順: 主スレッドが A の上にいて TME_LEAVE を掛け、B(別スレッドの窓)へ動かす。一回の移動で、A への WM_MOUSELEAVE(所有 0)と B への WM_MOUSEMOVE(所有 1)が出る。スレッド 1 が `GetMessageW` で、所有 0 の窓の WM_MOUSELEAVE を取り、`DispatchMessageW` で止まった。
- 仕組み(直す前の `fle_input.c`): `out_push(thread, …)` は `outq.thread = thread` と一つだけ書く。列の中の message は、どれも行き先を持たず、`fle_input_synth(t)` は `outq.thread != t` なら 0 を返す。`translate_mouse` は一回の移動で二つの `out_push` を行う(離れた窓 `cursor_win` の WM_MOUSELEAVE と、入った窓の WM_MOUSEMOVE)。二つ目の行き先が列全体の行き先になるので、主スレッドは自分の WM_MOUSELEAVE を受け取れず、スレッド 1 は所有 0 の message を取った。
- 窓の所有を取り違えた観測は無い(i は観測されなかった)。

(b) 推定(未確認): #1569 の E2E の停止(`DispatchMessageW`)も、同じ経路だと見ている(クリックの移動で、離れた窓と走査の窓の message が同じ列に入った)。この作業では、直す前の E2E は再実行していない。直した後の E2E では、その停止は起きなかった(4 節)。

(c) (i)(窓の所有スレッドの記録の誤り)は、観測されなかった。原因は (ii)。

## 3. 直し

- `lift/runtime/fle_input.c`(`e55f9191`):
  - 列 `outq` の各 message に、行き先のスレッド(`th[]`)を持たせる。`out_push` は、その message の行き先(窓の所有スレッド。`v.owner`・`ov.owner` など)を入れる。`outq.thread` は廃止。`outq_drop(k)` で、行き先と一緒に列から一件を抜く。
  - `fle_input_has_event(t)`: 行き先が `t` の message が列に一つでもあれば 1(待っているスレッドを起こす)。
  - `fle_input_synth(t, …)`: まず列から、行き先が `t` の message だけを取る(フィルタ・生存の検査・hook は従来どおり)。`t` の message が列に無いときだけ、次の入力の事象を訳す。その事象の行き先が `t` でなければ 0 を返す(入力の順は従来どおり)。
  - 一スレッドの場合は、列の行き先が全て同じなので、直す前と同じ結果になる。
- 仕様との対応(Microsoft Learn):
  - GetMessage・PeekMessage が返すのは、呼んだスレッドの窓の message と、スレッド自身の message だけ → `fle_input_synth(t)` は、行き先 `t` の message だけを取る。
  - TrackMouseEvent の WM_MOUSELEAVE は、離れた窓(その窓の所有スレッド)へ → `out_push(ov.owner, …)`。
  - PostMessage は窓の所有スレッドのキューに入り、DispatchMessage は所有スレッドの文脈で窓の手続きを呼ぶ → 試験 `a_post_message_to_a_window_of_another_thread_…`(直す前から通っていた。PostMessage の行き先は元々正しかった。仕様の固定として残す)。
  - 別のスレッドの窓への SendMessage は、所有スレッドで処理され、送り手は待つ → 既にあった(`fle_win.c` の 1060〜1078 行: 所有スレッドへ `fle_thread_send` し、`fle_thread_wait_sent` で待つ。決定 0122)。変えていない。
- `dispatch_message` の停止(判定 `tab[i].owner != fle_thread_current()`)は外していない。経路を直した。
- 試験(`42847b89`): `lift/crates/fe-lift/tests/window.rs` の節 4 に二つ。
  - `a_move_across_two_threads_gives_the_leave_to_the_thread_of_the_old_window_and_the_move_to_the_other_thread`: 直す前は落ち、直した後は通る(red → green)。二つのスレッドが、それぞれ自分の窓の message だけを取り、所有スレッドの文脈で手続きが呼ばれることを、期待行(`t1 got 200 on B`・`A wndproc 200 thread 0`)で確かめる。
  - `a_post_message_to_a_window_of_another_thread_is_taken_by_its_owner_and_dispatched_in_its_context`: 直す前から通っていた。
  - 期待値は Learn のページから書いた。C の実装から読み戻していない。
- E2E(`12324b8b`): `tools/e2e/scenarios/plugins/find-installed.mjs`。`ok` は `results.listed >= 1` かつ engine-idle のときだけ true。`expectFail` は `#1569` のまま。`expectStop` は `new`(停止が `DispatchMessageW` から別の所へ移ったため)。戻り値の `results`: `listed`・`fleLines`・`dbFiles`。
- fe-build の記録(`646318f4`): `lift/crates/fe-build/tests/plan/external.txt` の記録は 8 段(3 件の zip を含む)のままだった。`0167ab6f`(ci/external-installers.txt。Serum 2・OTT・Vital の 3 件)で計画は 5 段になっていたので、記録を 5 段に合わせた。`0167ab6f` の時点で、この試験は既に落ちていた(この作業の前から)。受け入れの fe-build の試験を通すための直し。計画の中身は変えていない。

## 4. 走査の観測(直した後の run。クリックは 245 行目以降)

`listed` 0・`fleLines` 2・`dbFiles` []。`ok` false。`expectFail` #1569・`expectStop` new。`engineStop`: exit 134(stopped)。シナリオの `ms` 69,321。row の `accepted` true。

クリックの後の `fle:` の行(engine log の行番号):

| 行 | 要求 | 結果 |
|---|---|---|
| 813 | 停止の時の R[] の記録(`fle: regs R[0]=0x0 R[1]=0xeedfade … R[4]=0x4e11f468 …`) | 記録(状態の表示) |
| 814 | 間接呼び出し 0x13b22f40(caller 0x135410bd, near f_13540f90+0x12d) | `not a known function entry` → 停止(exit 134) |

クリックの後の `fle:` の行は 2 件(`fleLines` 2)。他の行: 245〜247 行目は `wf1-surface: event=stop`(画面の 3 つの窓の表面の記録)、248 行目は `fruity: == stop: SIGABRT (runtime abort, see runtime message)`。

参考(クリックの前): 19 行目 `fle: ShellExecuteW starts the program "…\System\Tools\Plugin Manager\PluginManager.exe" as a thread of this engine (… -deepscan …)`。走査のスレッドが起動している。

値: `results.listed` 0(ゲストのメモリに、内蔵の 3 つの名前 `Fruity Balance`・`Fruity Filter`・`Sytrus` のどれも見つからない。停止の後に読んだ値)。`results.fleLines` 2。`results.dbFiles` []。

`dbFiles` が空の理由: `fle: CreateFileW` の行は runtime に無く、この run の log にも 0 件。ファイルを開く trace は `vfs-open:` の行で、window-API trace が on のときだけ出る(E2E は既定で off。この log にも 0 件)。したがって [] は「作られなかった」の観測ではない。走査は一覧の Plugin database を作る前に止まった。

## 5. 次の停止

あり(`DispatchMessageW` ではない)。行 814:

```
[err] fle: indirect call to 0x13b22f40 is not a known function entry (caller 0x135410bd, near f_13540f90+0x12d)
```

停止は走査のスレッド(`threads: 24 (running index 23)`。走査の窓 `TApplication` を持つ。主スレッドは待っている)。呼び先 0x13b22f40 は PluginManager のモジュール(0x13530000 から)の外で、既知の関数の入口ではない。何が呼び先の値を入れたかは、この作業では調べていない(次の Issue の対象)。直す前の run と同じ停止の場所だった(19:00 の run と 18:57 の run の両方)。

## 6. 確認できなかった物(理由つき)

- `LoadLibraryW`(OTT の PE)と `GetPluginFactory`: 停止の前に進まないため、観測されていない。
- 一覧の内蔵の名前: 走査が完了しないため、一覧は作られていない。`listed` は 0 で、描かれた一覧の数ではなく、ゲストのメモリの名前の数(`guestText`)。
- `dbFiles`: 4 節のとおり(trace の行が無い。`vfs-open:` は trace が on のときだけ)。trace を on にする E2E の変更は、この Issue では入れていない。
- 直す前の E2E: 再実行していない(#1569 の観測を参照)。直す前の試験の red は、`window` の試験で確かめた。
- 入力に関わる試験(`fle_input.c` を使う試験 23 本): `alpha10_syscmd`・`alpha10b_setplace`・`alpha1_glass`・`alpha2_changed`・`alpha3_updregion`・`alpha5_erase_dc`・`alpha7_showwin`・`alpha8_hidden_move`・`api2`・`desk1_compose`・`desk_resize`・`gdi_bulk`・`gpu7_ring_poll`・`kbd`・`spi`・`txt1_createsize`・`wall_ia1w`・`wall_tbl1`・`wall_fr8`・`win2_act`・`window` は通る。次の 3 本は落ちるが、直す前の `0a48b10e` の `fle_input.c` でも同じ結果(この作業より前からの失敗):
  - `wall_fr14` の `alt_f4_is_wm_syskeydown_with_the_context_bit_and_the_default_processing_closes_the_window`(SYSKEYUP の 2 件が出ない。左右の値は両方で同じ)。
  - `sweep1` の 2 件(`fle_input.c` が `fle_win_input_note` を参照し、`sweep1` のリンクの一覧に `fle_win.c` が無いため、リンクが失敗する。両方で同じ)。
  - `wall_fr19` の 2 件(`fle_appfile.c` に `fprintf(` がある検査と、import の表の行の順。両方で同じ)。
- 製品の変更: `lift/`(`fle_input.c`。試験と fe-build の記録)。`lift/` を変えたので、main への push は `deploy.yml` を動かす(報告に書く)。`app/` は変えていない。
