# DPR を実行中に変えると engine が止まる(page/dpr-change-keeps-drawing、Issue #1541)

実測と推定を分けて書く。推定は「推定」と書く。

## 4 回目の試行(2026-11-28 UTC 17:15〜20:22、作業者の runner)

### 実測 1: 再現(診断の bundle。ビルド 79 分 26 秒)

- ビルド: `npm run build --prefix app` → `cargo build` → `fe-build engine` → `fe-build bundle`(`fle_thread_log_locks` を含む版)。
- 行 `dpr:1.8` の `page/dpr-change-keeps-drawing`、独立した page 8 回(`run.mjs --only ... --displays dpr:1.8 --report-only`、1 回ずつ別の呼び出し):
  - engine の停止 A(同じ mutex の取り直し): **5 回**(run 1・2・3・4・7)。
  - engine の停止 B(shadow stack の canary、exit 134): **2 回**(run 6・8)。
  - ok: **1 回**(run 5)。
  - renderer のクラッシュ: **0 回**(前回の試行の 1 回は、この 8 回では再現しなかった)。
- 対照(前回の試行、同じ bundle の系統): 行 `4k-dpr1` と `4k-random` は ok(前回)。

### 実測 2: 停止 A の行(run 1。全行の要旨は同型。run 2 は同じ行が 4 回続く)

```
input: WM_DISPLAYCHANGE 3840x2160 dpi 173 to 29 top-level windows
fle: display-change: thread 0 holds 0 libc mutex(es); guest stack at rsp: 86a11e 0 0 0 111b510 ...
fle: act1-net #6 InternetOpenUrlW ... -> NULL, last error 12007
fle: act1-net #7 InternetOpenUrlW ... -> NULL, last error 12007
fle: pthread_mutex_lock: thread 20 holds 1 libc mutex(es); guest stack at rsp: 5264e9 412460a244ec4fb6 c66000a3051 0 40796a60 40796a60 12aeeed 6000000 23e40c200 0 0 0 40b0fea0 40b0fe98 0 0 0 1f4800000000 400000000000 0 3d3a0240 0 0 0
fle: pthread_mutex_lock: the mutex 0x3c20fb2c was taken at rsp 40b0fe08; the words from there: 5264e9 412460a244ec4fb6 c66000a3051 0 40796a60 40796a60 12aeeed 6000000 23e40c200 0 0 0 40b0fea0 40b0fe98 0 0
fle: pthread_mutex_lock: the mutex is held by this guest thread (taken through the wrapper): the libc's mutexes are not recursive, so a release was skipped (rsp 0x40b0fe08, the return address at it 0x5264e9)
fle: scheduler: the shadow stack pointer of thread 20 (0x3ca0c220) is outside its region [0x607ff3e0, 0x60fff3e0] (at a switch away from the thread)
```

- 取得時と再取得時の **rsp が同じ(0x40b0fe08)**、**スタックの語も同じ**(取得時に書かれた語が、再取得まで変わっていない)。リターンアドレス 0x12aeeed(`f_12aeec0+45`)と、`f_5264e0`(取得の thunk)の形は、前回の試行と同じ。
- 保持者は **thread 20**(thread 0 は 0 個)。
- 報告中の再入: 停止の後、同じ行が続く(`report()` の再入。exit code 5 の型)。

### 実測 3: 停止 B(run 6・8)

- `fle: scheduler: the canary at the low end of the shadow stack of thread 20 was overwritten … deeper than 8388608 bytes`、exit code 134。thread 20 の C の深さが 8 MB を超えた。
- 同じ run の報告に、`fruity: frames that the guest's own longjmp discarded are never popped`(`lift/harness/fruity.c` の注記)。

### 実測 4: 診断の 2 つ目(messages の処理中の保持)

- `fle_win_process_sent` の入口で、呼び出した thread が libc mutex を保持していれば、その事実を出す診断(8 run とも **出ず**)。**メッセージの処理(wndproc の再入)が、mutex を保持したまま走ったことは無い**。前回の試行の PM の推定(WM_DISPLAYCHANGE の送信の再入が原因)は、この点で外れる。

### 試み 1(棄却): 長い跳び(longjmp)で捨てられた frame の mutex を解放する

- 仮説: 停止 A の mutex は、guest の SEH(`fle_seh.c` の `RtlUnwindEx`)か setjmp の landing(`fle_dispatch.h` の `fle_landing_try`)の longjmp で、解放されずに捨てられた frame が取ったもの。
- 作った直し: 取得の順番(seq)を記録し、landing・SEH の登録より後に取られ、まだ保持している mutex を、longjmp の時に解放する。ビルド 80 分(19:00〜20:15 UTC)。
- 結果: **棄却**。同じ 8 run の代わりに 5 run で、停止 A が 3 回(run 1・2・4)、renderer のクラッシュが 1 回(run 3)、ok が 1 回(run 5)。停止 A の mutex は、取得(acquisition 2180592)の後に longjmp が無いまま、同じ frame から再取得されていた。**longjmp は、取得と再取得の間に起きていない**。直しは製品から外した(差分に含めない)。

### 推定(確認していない)

- 停止 A は、**同じ frame の中で、取得した後に戻らず同じ呼び出し位置へ戻る**形(ループ)と読める。`f_12aeec0+40` の呼び出しから `f_5264e0` を経て wrapper に入り、取得の後、同じ guest の rsp で再び `f_12aeec0+40` に来ている。間に guest の関数の呼び出しが無い(スタックの語が変わっていない)。推定の型: guest の関数に、mutex を取った後で解放しない戻り経路(ループの継続)がある。mutex は libc のもの(`pthread_mutex_lock` の import で呼ばれる。guest の DLL か、その thunk)。
- 停止 B は、同じ thread のループ(または再帰)で C の深さが増えた結果と読める(未確認)。
- renderer のクラッシュ(前回の 1 回)は、8 run では再現せず、原因は確認できない。

## 確認できない

- `f_12aeec0` の本体(`lift/out-app/gen/src` に、その VA の命令の行が見つからなかった)。呼び出し元の名前。mutex `0x3c20fb2c` が何の lock か(guest の DLL のどれか)。
- 停止 A のループの条件(取得の後に、なぜ解放の分岐へ行かないか)。
- 停止 B の再帰の元。

## 次の一手

1. `f_12aeec0` の本体を読む: `lift/out-app/gen/src` に無い。`fe-lift` の出力(`lift/out-app/gen/` の他の場所)か、x86 の逆アセンブルで、0x12aeec0 から 0x12aeef0 を見る。ループの条件と、解放の分岐を確かめる。
2. その後、原因の場所で直す(製品)。既定の `pthread_mutex_lock` の wrapper は、「同じ guest thread が保持する」時に停止を残す(止まりを隠さない)。直しは、ループの解放の分岐の扱い、または mutex の種類(再帰として初期化されたか)の扱い。
3. 受け入れ(3 行の run、8 回の繰り返しで停止 0)。

## 起票

下書き 255(`pm-work/issue-drafts/wave1br/255-dpr-change-engine-stops.md`)を #1541 として作った(Task・High・M・M2 HiDPI と P2 の測定(P2)・親 #1305・labels hidpi・verify・blocked_by なし)。

## 読んだ物(行つき)

- `tools/e2e/scenarios/page/dpr-change-keeps-drawing.mjs`: 宣言(`dpr:1.8` を足した)と `dprMoveCase(ctx, 1.75)`。
- `tools/e2e/lib/page.mjs`: `setRatio`(107〜111)・`waitSettled`(126〜140)・`dprMoveCase`(288〜302)。
- `lift/runtime/fle_thread.c`: `mutex_put`・`__wrap_pthread_mutex_lock`(停止の行)・`__wrap_pthread_mutex_unlock`。
- `lift/runtime/fle_dispatch.h`: `fle_landing_try`(setjmp の landing の longjmp。試み 1 で読んだ)。
- `lift/runtime/fle_seh.c`: `fle_seh_unwind_ex`(`RtlUnwindEx` の longjmp。試み 1 で読んだ)。
- `lift/harness/fruity.c`: `report()` の再入、shadow call stack の注記(515 行付近)。
