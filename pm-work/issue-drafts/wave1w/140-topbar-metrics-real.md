---
draft: "140"
title: "上部バーの Memory Usage が、実際の値を出す(段階 1)"
type: Task
milestone: "M3 トップバーのコンテキストメニュー(P2)"
parent: "009"
blocked_by: []
labels: ["topbar", "verify"]
size: L
priority: High
project: signature-studio/3
---

## 目的

依頼者の指示(原文): 「トップバーの Memory Usage と CPU Load はずっと 0MB のまま、Frame Rate は 120 で固定されていますが、どう見ても 30fps すら満たしていません。(CPU Load History グラフはそれっぽい値が出ています)実際の数値を反映するようにしてください。」

この Issue は**段階 1(Memory Usage)**。CPU Load と Frame Rate は段階 2(#{{159}})で行う。段階 2 は、この Issue が閉じた後に起動する(blocked by)。この Issue の判定は、Memory Usage だけで行う。

この Issue の目標(段階 1):
1. Memory Usage が、エンジンが実際に確保しているゲストのメモリの量を、MB で出す。
2. 表示の値が、K32GetProcessMemoryInfo が返した使用量の MB 切り捨てと、±1 MB で一致する。0 ではない。

PM の決定(定義): 数値は、実際の値を出す。値を良く見せるために、数字を作らない。読み込んだイメージ(本体)の物理ページも使用量に数える(Windows のワーキングセットと同じ考え)。`WebAssembly.Memory` の大きさは使用量ではないので、判定の基準にしない。

## 前回の試行で分かったこと(段階 1 の 2 回目。run 45499842130)

- 前回: run 45499842130(22:19 → 02:15 UTC。判定は `failed`。差し戻し)。作業の commit は `fb8f8e87`(main には無い。差分は作業ツリーに載る)。詳細は `pm-work/findings/topbar-metrics-1391.md`。
- K32GetProcessMemoryInfo は実値を返す。この実行で 79 回。MiB の floor の内訳: 167 が 1 回、163 が 2 回、166 が 25 回、164 が 51 回。最後の値は 172,480,092 B(164.49 MiB → 164)。
- 読み取り直後の画面の上部バーは「164 MB」で、最後の K32 の値と一致した(作業者が画面で確かめた)。
- イメージ: `fle_vmap_image_bytes()`(`lift/runtime/fle_vmap.c`)が、登録されたイメージの SizeOfImage の合計を返す。定数は無い。本体のイメージは 0x18c0000 B(25.75 MiB)。K32 の使用量 = VirtualAlloc のページ + 生きている HeapAlloc のブロック + イメージ。
- K32 の呼び出しごとに、engine の log に `memory-usage: K32GetProcessMemoryInfo WorkingSetSize <B>` が 1 行出る(log は 50,000 行まで残る)。測定ツールだけが読み、利用者向けの表示は増えていない。
- `fle_sysinfo.c` の `fle_vmap_image_bytes` は weak 参照にした(テストの link に `fle_vmap.c` が無いため。既存の `fle_win_child_lines` と同じ書き方)。`sysinfo` のテストで増えた 11 件は通るようになった。残りの 12 件は HEAD でも落ちていた環境の不足(mingw・テスト用の C のリンク・ファイル)。ワークスペース全体の再実行は、この直しの後にはしていない。
- 上部バーの文字は子ウィンドウではない。FL 自身が、メインウィンドウの中に直接描く。文字の描画の API(`ExtTextOutW` など)は runtime で止まる(決定 0111)ため、描画の記録は取れない。
- 表示の「N MB」の候補は、古い写しを複数持つ。K32 の値が変わると、同じ場所の文字がその場で書き換わる(例: 163 から 167 へ)。書き換わった候補を「最後に変わった値」として出す方法は、画面と照合した 4 回のうち 2 回が外れた(推定 167、画面 164)。外れた推定は表示の値にしないので、`shownMb` は null のまま。
- 「N MB」は、Welcome ウィンドウが閉じた後(プロジェクトを開いた後)にしか現れない。起動直後の標本は空だった。候補の検索は先頭から 64 件までの制限(`TEXT_HITS`)があり、後ろの表示は拾えなかった。目印を空白付きの「 MB」に絞り、標本は K32 の値が落ち着くまで約 40 秒取る形に直した。
- 起動: bundle の直後の最初の起動が 180 秒 `running` のまま止まった(1 回。2 回目は engine-idle・timelineIdle 10.3 秒)。#{{149}} の間欠の停止と同じ型と見る(未確認)。
- 流れ A〜D: trapped false・hostErrors 0・最大 elapsedMs 10,817・preBootBytes 311,100,730。`npm test --prefix app`: 1401 件通過・10 件 skip。
- 測定(`tools/topbar-metrics/measure.mjs`): error null・`memory.k32Bytes` は整数 79 件・`memory.shownMb` は null。受け入れの式は、ここで落ちた。
- 次の一手(未確認): 上部バーの文字を描く関数が使う文字列のアドレスを engine の側で確かめる。または、FL の表示部品の Caption を、ゲストのオブジェクトから辿る。どちらも、画面と照らしてから使う。

## 前回の試行で分かったこと(3 回目。run 45469639595)

- 前回: run 45469639595(判定は `failed`。差し戻し)。作業の commit は `9f65327e`(fe-decode のテストの表を `.text` に移した)と `5e9c7fdd`(K32・ツール・記録)。main には無い。差分は作業ツリーに載る。
- 表示の値は「92 MB」。K32 が返した使用量は 99,430,852 B(MB に切り捨てると 94)と 96,872,028 B(92)。FL の表示(94・92)は、K32 の値の MB 切り捨てと一致した。K32 は、使用量を 100,292,252 → 99,430,852 → 96,872,028 B と減らしながら返した。
- 判定の比(表示 92 MB ÷ `WebAssembly.Memory` の大きさ)は 0.09。`WebAssembly.Memory` は約 1 GB の予約で、使用量ではない。このため、判定の基準を変える(下の「数値の定義」)。
- イメージ(本体の約 25.8 MB)は数えていない。製品にイメージの大きさを読む値が無く、`fe-vmap` の画像の登録は harness だけが行う(未確認)。イメージを数えると約 118 MB、比は 0.11(推定)。
- trap は最終版の engine で 0 件。`not a known function entry` も 0 件。前回の trap は、書き込み可能な領域の内容を定数としていたための自己呼び出しで、`lift/crates/fe-decode` の変更で直した(その間接呼び出しは実行時の振り分けになった)。
- 間接呼び出し(実物の DLL。`real_dll_resolution_counts`。HEAD と変更後): `call:rip_table` 12 件・`jmp:rip_table` 14 件を、実行時の振り分けに移した。関数の数は +14。
- `cargo test --workspace --no-fail-fast`: HEAD で 270 件が落ちる(環境の不足: mingw が無い、テスト用の C の link の失敗、ファイルが無い)。変更後は 276 件。増えた 6 件は、表の末尾の行の数と順を固定したテストで、K32 の 1 行の分を式に足して直し、その 8 本を再実行して通った。全体の再実行は、直した後にはしていない。
- 流れ A〜D: 4 流れすべて通った(trapped false・hostErrors 0・最大 elapsedMs 7434・preBootBytes 311100079)。`npm test --prefix app`: 1388 件通過。起動確認: engine-idle・error null・elapsedMs 8134。
- ツール(`tools/topbar-metrics/measure.mjs`): 画面の大きさは、engine-idle の後に変える(先に変えると engine が起動しなかった)。Memory は「N MB」(空白 1 つ)の文字だけを、上部バーの領域で読む。設定のウィンドウの候補(50MB など)は空白が無いので除かれる。Worker の忙しい時間(`busyPct`)は、時刻の基準を絶対時刻に揃えて取れるようになった(段階 2 の値)。
- 作業中に Python を 3 回使った(DLL の文字列の検索・trace の挿入・テストの表の編集)。この Issue の制約に反する。製品・ツールには残っていない(一時の trace は取り除いた)。
- 変えたパス(前回): `lift/crates/fe-decode`・`lift/crates/fe-lift`(テストの表)・`lift/runtime/fle_sysinfo.c`・`lift/runtime/fle_sys.c`・`lift/runtime/fle_sys.h`・`lift/crates/fe-lift/src/imports_table.rs`(1 行)・`tools/topbar-metrics/measure.mjs`・`pm-work/findings/topbar-metrics-1391.md`。
- 未確認: イメージの物理ページの大きさを、製品のどの値から取るか。K32 が返す値を、ページから読める形でどう残すか。

## 前回の試行で分かったこと

- 前回: run 45366377208(09:34〜14:38 UTC。判定は `failed`)。**前回の差分は、作業ツリーに未 commit で載っている**。`.prior-work.md` に判定の理由が書いてある。最初に読む。前回の commit(`3175bc18`・`1f93f136`)は main に無い。
- 前回の差分の中身:
  - `lift/runtime/fle_sysinfo.c`: `fle_imp_K32GetProcessMemoryInfo`(GetCurrentProcess の擬似ハンドル以外は止める。使用量は `fle_sys_in_use_bytes()`)。
  - `lift/runtime/fle_sys.c`・`fle_sys.h`: `fle_sys_in_use_bytes()`(コミットした VirtualAlloc のページ + 生きている HeapAlloc のブロックの要求サイズ。読むだけ)。
  - `lift/crates/fe-lift/src/imports_table.rs`: `TABLE` の末尾に、`kernel32.dll` の `K32GetProcessMemoryInfo` の 1 行。
  - `app/src/engine/worker.ts`: `guestText` の上限を、文字コードごとに数える(NEAR_PLACES 24 → 400)。ASCII の候補が上限を使い切り、UTF-16 の上部バーの文字に届かなかった。
  - `tools/topbar-metrics/measure.mjs`(新規)・`pm-work/findings/topbar-metrics-1391.md`(新規。前回の記録)。
- 受け入れの結果: 起動確認(`boot-bundle`)は通った(`engine-idle`・`standIn: false`・11492 ms)。計測(`tools/topbar-metrics/measure.mjs`)ステップで、エンジンが trap した: `RangeError: Maximum call stack size exceeded (other)`(engine worker、running)。`welcome-flow` と `npm test` は実行されていない。

呼び出しの記録(直す前。前回の一時のトレース。既定プロジェクトを開いて再生するまで。製品には残していない):

| 値 | FL が呼んだ API と戻り値 | 画面の表示 |
|---|---|---|
| Memory Usage | `GetProcAddress(kernel32.dll, "K32GetProcessMemoryInfo")` が 21 回。戻り値 0(無い) | 上段右「0 MB」 |
| CPU Load | `GetSystemTimes`・`GetProcessTimes`・`GetThreadTimes` は、名前で引かれていない | 下段右「0」(単位なし) |
| Frame Rate | `DwmFlush` が仮想の 60 Hz で約 60 回/秒(1,800 回で仮想クロック 30.07 秒)。`GetTickCount`・`QueryPerformanceCounter` は数万回 | 「120」は画面に見えなかった(未確認) |

- ページ側(DPR 1。同じ実行): 無操作は rAF 59.98/秒・提示 0.6/秒。再生中(Space とメトロノーム。音あり)は rAF 59.97/秒・提示 10.87/秒。**エンジンが実際に提示した回数は、再生中でも約 11/秒**。
- 上部バーの位置(1836×1056 のビューポート。CSS px): 上段左「0」・上段右「0 MB」・下段右「0」は、おおむね (953〜1087, 40〜68) に在る。
- K32 の行を足した版: 既定プロジェクトを開いた直後にエンジンが trap する(3 回とも同じ)。行を足さない版は trap しない。**診断版では `fle_imp_K32GetProcessMemoryInfo` の先頭に一度も入らなかった**。つまり、K32 の処理の中ではなく、「GetProcAddress が 0 でなく擬似 VA を返した後」の FL の経路で起きている(未確認)。
- 前回のツールの注意: `measure.mjs` の `panelMb` は「MB」の文字の候補の最頻値。候補には設定のウィンドウの一覧(0MB・1GB・1.5GB)も入るので、上部バーの領域で絞る必要がある(未確認)。`cpu.idlePct`・`cpu.playingPct` は null のまま(未実装)。
- 静的な読み(作業環境の `binaries/win64/FLEngine_x64.dll`。git の管理外。ImageBase 0x400000):
  - SetTimer の 500 ms の処理は VA 0x866f90。直接呼ぶのは 0x86bbf0(`[0x15f7190]` が 0 でない時)か、0x86a870 と 0x411fc0。
  - GetTickCount の IAT は 0x1971550。その橋渡し(0x407240・0x423750)を直接呼ぶ関数は、0x86xxxx の範囲に無い。仮想呼び出し(`call *0x288(%rax)` など)の先は未追跡。
  - `DwmFlush` の文字列は UTF-16 で 1 件(ASCII は無い)。遅延 import の表(DWMAPI)には無い。名前で引いている。
  - `K32GetProcessMemoryInfo` の文字列は、`binaries/` の DLL のどれにも無い(ASCII・UTF-16 とも)。`GetProcessMemoryInfo` と `PSAPI` は UTF-16 で各 1 件。FL は名前を組み立てている可能性がある(未確認)。
- 関係する仕組み:
  - `fle_dispatch`(`lift/runtime/fle_dispatch.h`)は、擬似 VA の関数を `fn()` で直接呼ぶ。K32 の行が効けば、FL の呼び出しは `fle_imp_K32GetProcessMemoryInfo` に入るはず。入らなかった理由は未確認。
  - #{{114}}(`pm-work/findings/dpi240-stop-1354.md`): バイト表の飛び(`jmp rax` を `fle_dispatch(R[0]); return;` にした形)が、入れ子の呼び出しの再帰サイクルになり、JS のスタックを超えた。直し方は表のコメント(`DSP_IPPV2_2000000`)と、シードファイルの 7 件の削除。同じ記録の §9 の末尾に、未確認の候補が 1 つ残る(`lift/harness/seeds/dsp-ippv2-2000000-seeds-idle1.txt` の `0x27afb9a`〜`0x27afc99` の 8 件)。
  - 前回の trap も、同じ型(再帰サイクルの入れ子)かもしれない(未確認。次の「やること」の 2〜3 で確かめる)。

## 2 回目の試行で分かったこと

- 2 回目: run 45421839235(15:08〜19:09 UTC)。判定(judge)は、外部プラグインのインストーラの検査で落ちた(`fe-build bundle` ステップ。この作業のラベルに `plugin-external` は無く、インストーラが無い)。この検査は main の commit `4d73666a` で直した(インストーラが 1 つも無ければ、外部プラグインを bundle から省く)。作業者の自己判定は「差し戻し」(計測の値が無効)。
- 作業は commit されたが push されていない(判定で落ちたため)。差分は保存されている(`work.diff`・`report.md`・`pm-work/findings/topbar-metrics-1391.md`)。次の試行は、これを取り込んで続ける。
- trap の原因(特定し、直した。`lift/crates/fe-decode`。環境変数・オプトインは作らない):
  - 1 回目の trap: K32 の行で `GetProcAddress("K32GetProcessMemoryInfo")` が非 0 の擬似 VA を返すと、遅延読み込みの wrapper(x86 0x426570)が `call [0x13a9768]` で `.data` のフレームを呼ぶ。このフレームの初期値(PE の中)は wrapper 自身。リフトは書き込み可能な領域の初期値を定数とみなし、`call 12660`(自分自身への直接呼び出し)にした。その再帰が、GetProcAddress の 1,700 回の後に JS のフレームを尽かせた。
  - 直した点: 書き込み可能な領域の内容は定数としない(`dataflow::read8`。`indirect.rs` の `read_u64` も同じ読み)。その間接呼び出しは実行時の振り分け(`fle_dispatch`)で解決する。関数の探索は従来の読みで行う(`with_writable_reads`)。jmp の先が書き込み可能な領域から見つかった時は、関数の入口として登録する。
  - 2 回目の trap(`fle: indirect call to 0x407310 is not a known function entry`): 0x407310 は遅延読み込み import(`kernel32.dll GetLogicalProcessorInformation`)の stub。上の jmp の探索で、入口として登録される。
  - 採らなかった案: 遅延 import の表(Delay Import Directory)を名前付きの import として読む(`fe-pe`)。名前付きが 57 件になるが、TABLE に無い名前の 28 件の thunk を fe-wasmgen が出せず、`hybrid-n0` で engine のビルドが止まった。取り消した。`fe-pe` は main の版のまま。
  - 新しい型の trap: 静的に解決された間接呼び出し(書き込み可能な領域の初期値)の自己呼び出し。#{{114}} の 3 分類(バイト表の再帰サイクル・切り替え・擬似 VA の再帰)のどれでもない。
- 実測(runner の値。nproc 4、loadavg 1.3〜2.5。この機械とは別枠):
  - engine は 5 回作り直した(1 回約 27 分)。`balance`: listed 12282・emitted ok 12282。
  - `boot-bundle.mjs`: engine-idle・standIn false・error null・elapsedMs 9160。
  - `welcome-flow.mjs`(流れ A〜D): trapped false・hostErrors 0・最大 elapsedMs 8774。
  - `npm test --prefix app`: 通った。
  - `measure.mjs`: error null で完了したが、値は無効。`panelMb` 500 は、設定のウィンドウの候補(50・250・500 MB)の最頻値で、上部バーの値ではない。`cpu.idlePct`・`cpu.playingPct`・`cpu.busyPct` は null。Frame Rate の表示値(`shown`)は未読み取り。エンジンの提示は、無操作 0.999/s、再生中 11.74/s(DPR 1 で 11.49、DPR 2.81 で 11.865)。
  - 計測の bundle は、外部プラグインの 1 行を外して手で作った(診断用。受け入れの bundle ではない)。
- 間接呼び出しの内訳: 直した後の実物で、`call:unresolved` が 6,490 件。変更の前との差は、まだ取れていない(下の「やること」の 2)。
- 書き込み可能な領域の読みを変えたので、内蔵・外部のプラグインの lift にも効く。その影響は、まだ確かめていない(下の「やること」の 4)。

## 背景

依頼者の画面では、上部バーの Memory Usage と CPU Load が 0MB のまま。Frame Rate は 120 で固定。CPU Load History のグラフには、それらしい値が出ている。数値の出どころを、次の事実から確かめる。

- 事実 1(時計が仮想): `lift/runtime/fle_sys.h` の 9〜20 行: 時計は 100 ns の目盛りの仮想の時計。時間が進むのは、Sleep、時計の読み(1 回の読みで 10 ticks)、DwmFlush の 3 つだけ。実時間には、そのままでは連動しない。
- 事実 2(画面の周期が仮想): `lift/runtime/fle_thread.h` の FLE_DWM_HZ の既定は 60(環境変数で変えられる)。`lift/runtime/fle_thread.c` の `fle_imp_DwmFlush` は、仮想の時計を次のフレームの境界まで進める(スレッドが 1 つの時)。決定 0166 のコメント(`fle_thread.h` の 72 行付近): 「the guest's UI cycle follows DwmFlush, measured 2.00x the cycles and the draws at 120」。このコメントの読み: FL の UI の周期は DwmFlush に従い、描画は仮想の 60 Hz の 2 倍(120)の回数で行われる(作業者が、呼び出しの記録で確かめる)。
- 事実 3(仮想の時計と実時間の差): `app/src/engine/worker.ts` の `lagCut`(S-clk-maxlag)は、仮想の時計が実時間より遅れすぎた時、その遅れを残す(仮想の時間は飛ばさない)と記録する。実際の処理が遅くても、仮想の時間の上では描画の数を保つ。
- 事実 4(EnumDisplaySettingsW): `lift/runtime/fle_monitor.c` の EnumDisplaySettingsW は、dmDisplayFrequency に `fle_display_settings_hz()` を入れる(既定 60)。
- 事実 5(Memory): `lift/runtime/fle_sysinfo.h` の 29〜35 行: GlobalMemoryStatus は定数を返す(総物理 4 GB・空き物理 2 GB・ページファイル 8 GB・空き 6 GB・負荷 50%)。実際のメモリの量は反映していない。
- 事実 6(CPU の数): `lift/runtime/fle_sys.c` の GetSystemInfo のコメント: プロセッサは 1 個(マスク 1。決定)。
- 事実 7(API の有無): `GetProcessMemoryInfo`・`K32GetProcessMemoryInfo`・`GetSystemTimes`・`GetProcessTimes`・`GetThreadTimes` は、`lift/runtime`・`lift/crates`・`app/src` に実装が無い(git grep で 0 件)。`lift/crates/fe-lift/src/imports_table.rs` の冒頭のコメント: 表に無い import は unsupported の経路に入る(`lift/crates/fe-lift/src/lib.rs` の `fle_unsupported`)。FL が GetProcAddress で名前を引く経路なら、`lift/runtime/fle_modules.c` の GetProcAddress のコメントどおり、名前が無い時は NULL と ERROR_PROC_NOT_FOUND(127)が返り、FL は 0 として表示しうる。**どの経路を FL が使っているかは未確認**。呼び出しの記録で確かめる。
- 事実 8(エンジンの忙しい時間): `app/src/engine/worker.ts` の driver の `idle(n, now, next, busyMs, at)` は、1 回の idle の busyMs を受け取る。上部バーには届いていない(推定。確かめる)。
- 事実 9(提示の数): engine の提示の回数(presents)は、`app/src/perf/beacon.ts` の DeskCounters と、終了の記録(`app/src/main.ts` の exit)に在る。
- 事実 10(ページの表示): `app/src/perf/display.ts` の表示の計測は、既定では rAF を連続で回さない(burst。決定 0202)。
- 事実 11(文字の読み): 上部バーの値の文字は、ゲストのメモリの中の文字列として読める(`app/src/engine/worker.ts` の `guestText`。#{{117}} と #{{132}} の方式。`pm-work/findings/hidpi-fl-scaling.md` の 207 行付近。OCR は使わない)。

## 読む物

- `lift/runtime/fle_sys.h`・`lift/runtime/fle_sys.c`(時計・GetSystemInfo)・`lift/runtime/fle_thread.h`(FLE_DWM_HZ と決定 0166 のコメント)・`lift/runtime/fle_thread.c`(`fle_display_settings_hz`・`fle_thread_next_frame_tick`・`fle_imp_DwmFlush`)
- `lift/runtime/fle_monitor.c`(EnumDisplaySettingsW)・`lift/runtime/fle_sysinfo.c`・`lift/runtime/fle_sysinfo.h`(GlobalMemoryStatus・定数)
- `lift/runtime/fle_modules.c`(GetProcAddress のコメント)・`lift/crates/fe-lift/src/imports_table.rs`(冒頭のコメント)・`lift/crates/fe-lift/src/lib.rs`(`fle_unsupported`)
- `app/src/engine/worker.ts`(`lagCut`・driver の `idle`・`guestText`・`startFruity` の trap の送り方)・`app/src/engine/client.ts`・`app/src/engine/protocol.ts`・`app/src/main.ts`(`EngineClient`・exit)
- `app/src/perf/beacon.ts`・`app/src/perf/display.ts`・`app/src/perf/display-host.ts`
- `tools/p2-frames/measure.mjs`(提示の数と、ページの実測の方式)・`tools/smoke/welcome-flow.mjs`(起動と測り方)・`tools/p3-audio-probe/measure.mjs`(Playlist の再生の始め方)
- `pm-work/findings/p2-frames-1350.md`(提示の数の測り方)・`pm-work/findings/hidpi-fl-scaling.md`(ゲストのメモリの走査)
- `pm-work/findings/real-user-beacons-2026-11-24.md`(実機の記録)
- 追加: `pm-work/findings/topbar-metrics-1391.md`(前回の記録。作業ツリーに在る)・`pm-work/findings/dpi240-stop-1354.md`(再帰サイクルの型。§2・§5・§7・§9)・`lift/crates/fe-decode/src/jumptab.rs`(`DSP_IPPV2_2000000`)・`lift/crates/fe-lift/src/main.rs`(`gen-all` のコメントの連結)・`lift/runtime/fle_dispatch.h`(`fle_dispatch`)

## 数値の定義(PM の決定)

- **Memory Usage**(こステップ階階の判定): エンジンが実際に確保しているゲストのメモリの量(MB)。K32GetProcessMemoryInfo が返す使用量と同じ定義で数える: コミットした VirtualAlloc のページ・生きている HeapAlloc のブロックの要求サイズ・読み込んだイメージ(`fle_vmap_image_bytes`)。
- **表示の値の証拠**(判定は 2 つの証拠の組み合わせ。OCR は使わない):
  - (i) ゲストのメモリの「N MB」の候補(UTF-16 と ANSI の両方)の集合の中に、K32 が最後に返した値の MiB の floor と ±1 で一致する候補が在る。その中に floor と同じ値が在れば、その値が `shownMb` に入る。無ければ、±1 の候補がちょうど 1 つの時だけ、その値が入る。かつ、K32 の最初の呼び出しの後にできた領域に、「0 MB」の候補が 1 つも無い(直す前は FL が「0 MB」を描いた)。
  - (ii) 上部バーの小さい矩形(描画の差分の記録から取る。座標を定数にしない)の画素のハッシュが、K32 の floor が変わった時刻の 2 標本以内に変わり、floor が変わらない区間では変わらない(対応)。矩形が取れない時は、上部バーの帯全体のハッシュで代える。その時は (ii) を JSON に出すだけで、判定には入れない。
  - 画素の文字は読まない。変化の時刻の対応だけを見る。
- 参考(判定に入れない): `memory.guess`(前回の「最後に変わった候補」の推定)・ページ側の実測(`memory.pageMeasure`)と、その比(`memory.ratio`)。
- CPU Load・Frame Rate: 段階 2(#{{159}})で定義する。こステップ階階では扱わない。

## やること(段階 1)

0. 作業ツリーに前回の差分(`fb8f8e87` の内容)が在るかを、`git status` と `git log` で確かめる。在れば、その上で続ける。`pm-work/findings/topbar-metrics-1391.md` を読む。
1. **イメージと K32(済)**: `fle_vmap_image_bytes` と、K32 の使用量(イメージを含む)・log の `memory-usage:` の行は、前回の差分のまま残す。
2. **候補の集合**: 上部バーの文字は子ウィンドウにない。子ウィンドウの一覧は使わず、ゲストのメモリから「N MB」の候補を、UTF-16 と ANSI の両方で読む。読み取りの標本は、Welcome ウィンドウが閉じた後から、1 秒ごと・40 秒。読み取りの時点の候補を、整数の集合(重複なし)`memory.candidates` に出す。候補の検索の上限(`TEXT_HITS` の 64 件)で後ろの表示を落とさないこと。
3. **0 MB**: 「0 MB」の候補のうち、K32 の最初の呼び出しの後にできた領域に在る物の数を `memory.zeroMbNew` に出す。0 が正しい。
4. **表示の値**: `candidates` のうち、K32 の最後の値(MiB の floor)と ±1 で一致する候補を取る。その中に floor と同じ値が在れば、その値を `memory.shownMb` に入れる(表示は K32 の値を切り捨てた値で出るため)。無ければ、±1 の候補がちょうど 1 つの時だけ、その値を入れる。どちらにも当たらない時は null(判定は落ちる。推定で埋めない)。
5. **生きた文字列で絞る(任意)**: 候補の文字列の前の 8 バイト(参照数と長さ)で、長さ = 文字数、参照数が 1 以上の物だけに絞る。この絞りは、画面(読み取りの直後のスクリーンショット)と照合して外れない場合だけ採る。外れる絞りは使わない。
6. **画素の変化(ii)**: 上部バーの小さい矩形を、描画の差分の記録(`#{{111}}` の画素の記録)から取る。取れない時は、上部バーの帯全体を使い、`memory.hash.method` を "band" にする(矩形は "rect")。標本は 1 秒ごと・40 個の `memory.hash.series`(画素列のハッシュ)。
7. **K32 の floor**: 同じ 40 個の標本で、K32 の最後の値の MiB の floor を `memory.hash.floors` に出す。
8. **判定の式**: 受け入れの式(下)で判定する。(ii) は、floor の変化が 1 回以上ある実行でだけ成り立つ。floor が 1 回も変わらない実行は、対応を確かめていないので不合格。
9. **参考の値**: `memory.guess`(前回の推定)・`memory.pageMeasure`・`memory.ratio`。判定には入れない。
10. **回帰の確認**: 前回の差分の範囲(fe-decode・K32・イメージ・テストの表・weak 参照)が、他の lift・起動・流れ A〜D に影響しないことを確かめる。`cargo test --workspace --no-fail-fast` の失敗の一覧を、HEAD と比べ、増えていないことを報告に書く。
11. **受け入れ**: 下の「受け入れ」のコマンドを、そのまま通す。通らなければ、出力を報告に貼り、作業ツリーを commit する。

## 受け入れ

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false?0:1)' "$RUNNER_TEMP/boot.json" && node tools/topbar-metrics/measure.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/metrics.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const m=r.memory;process.exit(r.error===null&&(()=>{const h=m.hash,hs=h.series,hf=h.floors,fl=Math.floor(m.k32Bytes[m.k32Bytes.length-1]/1048576),near=[...new Set(m.candidates.filter((q)=>Math.abs(q-fl)<=1))],ex=near.includes(fl),fc=[],hc=[];for(let i=1;i<hs.length;i++){if(hf[i]!==hf[i-1])fc.push(i);if(hs[i]!==hs[i-1])hc.push(i);}return m.k32Bytes.length>=1&&m.k32Bytes.every((v)=>Number.isInteger(v))&&near.length>=1&&(ex?m.shownMb===fl:(near.length===1&&m.shownMb===near[0]))&&m.zeroMbNew===0&&hs.length>=40&&hs.length===hf.length&&(h.method==="band"||(h.method==="rect"&&fc.length>=1&&hc.length>=fc.length&&hc.every((x)=>fc.some((j)=>j>=x-2&&j<=x))));})()?0:1)' "$RUNNER_TEMP/metrics.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true;const pb=Math.max(...L.map((r)=>r.preBootBytes));const el=Math.max(...L.map((r)=>r.elapsedMs));process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true&&el<=12500&&pb<=314385095?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app
```

判定の基準(`tools/topbar-metrics/measure.mjs` の JSON の項目。受け入れの式の `m` は `memory`):
- `error`: null。
- `memory.k32Bytes`: この実行で K32 が返した使用量(B。整数。呼び出し順。1 件以上)。判定では最後の値を使う。
- `memory.candidates`: 読み取り時点の「N MB」の候補(MB の整数。重複なし)。
- `memory.shownMb`: 表示の Memory Usage の値。K32 の最後の値の floor と同じ候補が在ればその値。無ければ、±1 の候補がちょうど 1 つの時のその値。どちらにも当たらない時は null(判定は落ちる。推定で埋めない)。
- `memory.zeroMbNew`: K32 の最初の呼び出しの後にできた領域に在る「0 MB」の候補の数。0 が正しい。
- `memory.hash`: `method`("rect" か "band")・`series`(上部バーの画素のハッシュ。1 秒ごと・40 個)・`floors`(K32 の最後の値の MiB の floor。同じ標本で 40 個)。
- 判定 (i): 最後の K32 の値の MiB の floor と ±1 で一致する候補が `candidates` に在り、`shownMb` が上の規則で決まった値と一致し、`zeroMbNew` が 0。
- 判定 (ii): `method` が "band" の時は (ii) を判定に入れない(JSON に出すだけ)。"rect" の時は、floor の変化が 1 回以上あり、画素の変化の回数が floor の変化の回数以上で、画素の各変化が、floor の変化の 0〜2 標本前(同じ標本を含む)にある。floor の変化が無い区間で画素は変わらない。
- 参考(判定に入れない): `memory.guess`・`memory.pageMeasure`・`memory.ratio`。
- 起動(`boot.json`)・流れ A〜D・`npm test` は、回帰の確認として従来どおり通す。

## 報告の規則

- 1 行目は「実エンジン: <何を実行し、どの出力を観測したか>」で始める。
- 測定の値には「runner の値。この機械とは別枠」と書き、nproc と loadavg を添える。
- 「達成」と書かず、「受理」「差し戻し」「未確認」のいずれかにする。出力の行を付ける。
- 報告に書く: 直す前の値の出どころの表(FL が呼んだ API と戻り値)、直した後の定義と経路、仮想の時計を変えたか(変えたなら起動と音声への影響)、3 つの値の直す前と後、低い値が出た時は、その理由(描画の費用・#{{111}} との関係)。
- trap が出た時は、「やること」の 1 の版ごとの結果と、2 の再帰サイクル(周期・回数・構成の関数)を報告に書く。

## 制約

- 製品に、利用者向けの新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数を足さない。オプトインを作らない。
- ゲストのメモリには書かない(読むだけ)。
- Python は使わない(製品にも、調査にも)。前回の試行では 3 回使い、制約に反した。OCR は使わない。
- 数字を作らない。表示の値を、K32 の返した値と無関係に書き換えない。
- ベンダー名と Cloudflare の識別子を、ファイルに書かない。
- sleep・timeout コマンド・nohup・末尾の `&` は使わない。一時ファイルは `.tmp-*` に置き、終わったら消す。
- 製品の作業は Actions で行う。この機械で製品のビルドや測定をしない。

## 作業の進め方

- 開始の時刻を、最初に `date -u` で記録する。4 時間 30 分を過ぎたら、受け入れが通らなくても、作業ツリーを commit し、報告を書いて終える。
- 作業ツリーの `.prior-work.md` を最初に読む。前回の差分は未 commit で載っている。その残りを行い、受け入れを通して commit する。
- engine の作り直しは約 35 分。版 2 と版 3 で各 1 回、直した後に 1〜2 回。呼び出しの記録は、1 回のビルドにまとめて取る。
- ビルドは、フォアグラウンドで、シェルツールの `timeout` 引数に 5400000 を渡して待つ。背景で起動して待たない。
- 作業の最後に、受け入れが通らなくても、作業ツリーを commit する。

## 他のタスクとの関係

- 段階 2(#{{159}}: CPU Load と Frame Rate)は、この Issue の後に行う(blocked by)。
- #{{139}}(マウスカーソルステージ 1)とは並行(依存は無い)。同じ engine から page への通知の経路を使うので、「他の Issue との重なり」の規則で解く。
- #{{111}}(P2 の描画の費用。Frame Rate が低いと出た時の原因の側。この Issue では扱わない)。
- #{{138}}・#{{144}} とは、直列の順(138 → 139 → 144・140)。
- 起動の間欠の停止(#{{149}})で、流れ A〜D・起動確認が落ちたら、報告に書いて、commit して終える。再試行で続く。この Issue の依存には足さない。

## 他の Issue との重なり

#{{139}}(マウスカーソル ステージ 1)と #{{138}}(クリップボード)が、同じ時期に、`app/src/engine/protocol.ts` と `app/src/engine/worker.ts` に、engine から page への通知のメッセージ型を足す。**足す変更どうしなので、`main` への push で衝突したら、両方の型・handler を残して解く**(片方を消さない)。解いた後、`npm test --prefix app` と受け入れを通す。
