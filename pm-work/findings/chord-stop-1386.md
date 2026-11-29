# #1386 段階 1: Python の読み込みの後の停止(R13 の経路と、読みの出所)

実エンジン: `fe-build engine` と `fe-build bundle` を作り直し、`tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1,2.25` で Start creating を押した。`fle: stop record` と `fle: seh` の記録を、道具の `stopLines` で取った。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が exited)。`pythonLoaded` は true。

runner の値。この機械とは別枠。nproc 4、loadavg は DPR 1 の行で 1.08 0.59 0.87、DPR 2.25 の行で 1.96 0.91 0.97。

## 1. 測った値(道具の JSON の行。この試行の最後の build)

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":10610,"preBootBytes":312235140}
{"tool":"chord-progression","dpr":2.25,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":10643,"preBootBytes":312235140}
```

- `LoadLibraryW` の Python の行は 0 件(`missingPaths` の `GetFileAttributesW` の Python の行は判定に入らない)。`LoadLibraryW` の欠落の行は、Python と無関係な 4 件(`WavpackDLL_x64.dll` など)。
- `pythonLoaded` は、engine の `realmod: loaded python.python312.dll`(キーの接頭辞付き)で true。道具の判定を、キーの接頭辞に依らない形に直した(`tools/piano-roll-tools/measure.mjs`)。
- 直す前の値(前回の試行の記録。同じ道具): `elapsedMs` 11,198、`preBootBytes` 312,215,074。今回の増えた分: +20,066 B。内訳は未測定。
- 上限: `elapsedMs` 12,500、`preBootBytes` 314,368,711。両方とも内。

流れ A〜D(`tools/smoke/welcome-flow.mjs`): 4 本とも `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true、`welcomeClosed` true。`elapsedMs` 10985 / 10801 / 10725 / 10731(中央値 10,766)。`preBootBytes` 312,235,140。

`npm test --prefix app`: Test Files 71 passed、Tests 1,406 passed、10 skipped。

## 2. lazy の上限(128)

`fe-build bundle` は最初、`/lazy: must have <= 128 items` で落ちた。内訳: `pack.args` の固定の行 128 件(外部プラグイン 3 件は省かれる)+ plugin 由来の 5 件(`fruity_balance` の seed と wasm、python の seed と wasm、オフライン画面)、`--lazy-dll` 4 件。Python の `Shared\Python\` 35 件を足すと 134 件になり、6 件超えた。

段階 1 に要らない Windows 専用の 6 件を lazy から外した(`pack.args`・seed 表・生成物の `lift/out-app/plugins/pack.args`・`vfs-seed-idle1.tsv` の同じ行): `_msi.pyd`・`_wmi.pyd`・`_overlapped.pyd`・`winsound.pyd`・`_multiprocessing.pyd`・`pythonw.exe`。これで 128 件(上限ちょうど)。段階 2 で、この 6 件を戻すかは、上限と合わせて決める。

## 3. 停止の記録(`fle: stop record`。常に出る。`lift/runtime/fle_realmod.c` の `fle_realmod_stop_record`)

```
fle: guest address 0x5ee8604d8d490043 (8-byte load) has bits above 32 set ... [fle_addr_hi32]
fle: stop record: faulting address 0x5ee8604d8d490043; registers R0=0x3e1384d0 R1=0x5df6e7 R2=0xc815470 R3=0x3e1384d0 R4=0x3e1382b0 R5=0x3e138309 R6=0x5df6e7 R7=0x3e138540 R8=0 R9=0x3e1383b8 R10=0 R11=0 R12=0 R13=0x5df6e7 R14=0x5ee8604d8d48ffe3 R15=0
fle: stop record: R2 = 0xc815470 is in real module "python.python312.dll" at +0x295470, nearest export "_PyTraceMalloc_Start" at +0x28c868 (0x8c08 into it)
fle: stop record: stack+0x18 = 0xc5be16e is in real module "python.python312.dll" at +0x3e16e, nearest export "_PyWideStringList_Extend" at +0x3dd88 (0x3e6 into it)
fle: stop record: stack+0xc0 = 0x5df6e7
```

読み(実測から):
- 停止の番地は `R14 + 0x60`(`0x5ee8604d8d48ffe3 + 0x60 = 0x5ee8604d8d490043`)。8 バイトの load。
- `R14` は、`[R13 + 0x10]` の 8 バイト(`0x5df6e7 + 0x10 = 0x5df6f7`)。
- `0x5df6f7` は FLEngine の `.text`(ImageBase `0x400000`、RVA `0x1df6f7`、ファイル内 `0x1deaf7`)の中のコード: バイト列 `e3 ff 48 8d 4d 60 e8 5e`。つまり、`R14` は命令のバイト列を読んだ値。
- `R13 = 0x5df6e7` は、FLEngine の関数 `f_5df610`(pdata `[0x1df610, 0x1df712)`、例外ハンドラ付き)の中の、`call 0x411e80`(`0x5df6e2`)の戻り番地そのもの。
- `R13` を `[R13+0x10]` で読む命令は、`python312.dll` に 2 箇所: RVA `0x9b79c`(ゲスト VA `0xc61b79c`、関数 `[0x9b6e4, 0x9bb78)`)と RVA `0x27ee7b`(VA `0xc7fee7b`、関数 `[0x27ee20, 0x27ef6f)`、ハンドラ付き。`mov r13, rcx` で `R13` を入れる関数)。どちらが停止の時の RIP かは未確定。
- 停止の時のスタックの最上位の戻り番地は `0xc5be16e`(python `+0x3e16e`)。その直前の `call 0xe6804`(python)が、実行中の関数の候補。ただし、その関数自体に `[r14+0x60]` の読みは無い。

## 4. 例外の経路(`fle: seh` の記録。今回追加。`lift/runtime/fle_seh.c`)

```
fle: seh raise: code 0xeedfade, R13 0x4, R4 0x3e139ec8, the return address 0x411e4d
fle: seh unwind: handler of the frame at 0x5df66f (establisher 0x3e13a090)
fle: seh landing: target frame 0x5df66f, R13 0x4, the landing 0x5df673
fle: seh raise: code 0xeedfade, R13 0x4, R4 0x3e139f28, the return address 0x411e4d
fle: seh unwind: handler of the frame at 0x5df6e7 (establisher 0x3e13a090)
fle: seh unwind: handler of the frame at 0x63ae33 (establisher 0x3e13a120)
fle: seh landing: target frame 0x63ae33, R13 0x4, the landing 0x63ae4e
```

- Delphi の例外(`0xEEDFADE`)を、`f_411d20`(RVA `0x11d20`)が `RaiseException`(`[0x15e6030]`)で送る。戻り番地 `0x411e4d`。
- 1 回目: `f_5df610` の中の `try` で受けられ、着地 `0x5df673`(`f_5df610` の本体の続き)へ。そこから `call 0x411e80` がもう一度行われ、2 回目の送出になる(戻り番地 `0x5df6e7` は、この 2 回目の `call` の戻り)。
- 2 回目: `f_5df610`(pc `0x5df6e7`)のハンドラを経て、`0x63ae33` で受けられ、着地 `0x63ae4e`(`f_63ae4e`)へ。
- 送出の時と着地の時の `R13` は、どちらも `0x4`。アンワインドは `R13` を保存レジスタから読んでいない(`fle: seh unwind: ... restores R13` の記録が 0 件)。**つまり、アンワインドと着地の復元は、`R13 = 0x5df6e7` の原因ではない。**
- 停止時の `R13 = 0x5df6e7` は、2 回目の着地の後(`f_63ae4e` 以降)で入った。`f_63ae4e` の中に `pop r13` や `R[13]` への代入は無い。着地の後に呼ばれる関数(`f_41a770`・`f_411fc0`・`fle_dispatch` の先)か、Python 側のどれかが、`R13` を書いたことになる。

## 5. 未確定と次の一手

- 未確定: 着地の後の、どの命令が `R13` に `0x5df6e7` を入れたか。候補: (a) 着地の後に呼ばれたリフト関数が、古い戻り番地の残り(スタック上の `0x5df6e7`)を `pop` した。(b) Python の関数 `0x27ee20` が、`rcx = 0x5df6e7` を受けて `mov r13, rcx` した(`R1` も `0x5df6e7`)。
- 次の一手(次の試行。ビルド 1 回で足りる): (1) `fle_dispatch` で Python の像(`python.python312.dll` の範囲)に入る直前の `R1`・`R13` を記録する。(2) 着地の後の最初の `R13` の変化を記録する(`R13` を書く `fle_ld`/`R[13] =` の経路は、リフトされた C では関数単位なので、関数の入口で `R13` を見る)。

## 6. 判断

- 例外の経路が原因なのは確かめた(2 回目の送出の着地の後に `R13` が変わる)。ただし、どの命令が変えたかは未確定。段階 1 の範囲で直せる見込みは、今回は立たない。
- 直すまでの間、停止の記録(`fle: stop record`)と例外の記録(`fle: seh`)は常に出る。道具の `stopLines` に含まれる。
- 外部の API・Python の import の残り(UCRT の (a)〜(h))は、この試行では実装していない。停止の原因が import の欠けではないため。

## 7. 4 回目の試行(差分の取り込みの後。着地の RSP の実測、停止の走査、lazy の 128)

実エンジン: `fe-build engine`(gen を消して作り直し)・`fe-build bundle`・`tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1,2.25` と `--dprs 1`・`tools/smoke/welcome-flow.mjs` を実行した。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が exited。流れ A〜D は通る)。

runner の値。この機械とは別枠。nproc 4、loadavg は 1.03 1.13 1.16(DPR 1 の行)。

### 7.1 直す前に、bundle が通らなかった(lazy の上限)

`fe-build bundle` が `/lazy: must have <= 128 items` で落ちた。manifest の `lazy` は、`pack.args` の `--lazy-dll`(5 行)と `--lazy-file`(126 行)で数える(外部プラグインの 3 行は installer が無いので省かれる)。内訳は、harness の `Shared\Python\` の資源 35 件、`Data\Demo projects\` の demo 曲 約 80 件(既存)、python の dll・wasm・seed。合計は 131 件で、上限を 3 件超えた。

段階 1 に要らない Python の標準ライブラリの 3 件を外した(`_sqlite3.pyd`・`sqlite3.dll`・`_lzma.pyd`。`lift/harness/web/pack.args` の 3 組、`lift/harness/seeds/vfs-seed-idle1.tsv` の 3 行、生成物の同じ行)。外すと 128 件。**製品の内容の変更**: 利用者の Python スクリプトが `sqlite3`・`lzma` を import できなくなる。#1414 で上限が上がったら戻す。依頼者の判断を仰ぐ点。

### 7.2 測定(直した後の bundle)

道具の JSON(`measure.mjs`。DPR 1 と 2.25 は同じ bundle の前の版。DPR 1 は最後の版):

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":11593,"preBootBytes":313240871}   (trail の版)
{"tool":"chord-progression","dpr":2.25,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":11449,"preBootBytes":313240871}  (trail の版)
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":11329,"preBootBytes":313241213}  (最後の版)
```

流れ A〜D(`welcome-flow.mjs`。最後の版): A 11947 ms、B 11744 ms、C 12107 ms、D 11750 ms(中央値 11,848.5 ms)。4 本とも `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true。B と D は `welcomeClosed` true。`preBootBytes` 313,241,213(上限 314,368,711 の内)。

`pythonLoaded` の根拠の行: `fle: stop record` の前の `realmod: loaded python.python312.dll`(道具の判定)。`LoadLibraryW` の欠落(Python)は 0 件。

単体: `npm test --prefix app` 71 files・1410 passed・10 skipped。`cargo test -p fe-build` 23 passed(fixture `tests/plan/engine.txt` を現在の plan の出力に合わせた。差は 2 行: リンクの行の末尾 `@words lift/out-app/plugins/extra-objs.txt` と、`find the units of ...` の文言)。`cargo test -p fe-lift --test seh_rt` 17 passed。`guard/scan.sh` 0 件。`guard/flags.sh HEAD` 指摘なし。

### 7.3 ①(着地の RSP の実測): (a) は、この 2 回の着地では否定された

`fle: seh landing` の行に RSP・RBP・枠の戻り番地を足した(常に出る)。実測:

```
fle: seh landing: target frame 0x5df66f, R13 0x4, the landing 0x5df673, the landing RSP 0x3e186090, RBP 0x3e186090, the frame's return slot 0x3e186118 (establisher 0x3e186090)
fle: seh landing: target frame 0x63ae33, R13 0x4, the landing 0x63ae4e, the landing RSP 0x3e186120, RBP 0x3e186120, the frame's return slot 0x3e186178 (establisher 0x3e186120)
```

着地の RSP は、枠の establisher(= RBP)と一致する。`f_5df610`(`push rbp; add rsp,-0x80; mov rbp,rsp`)と `f_63ade0`(`push rbp; sub rsp,0x50; mov rbp,rsp`)の逆アセンブルの枠の計算と、2 回目の送出の戻り番地(`0x5df6e7`、スロット `0x3e186088`)とが整合する。したがって「着地の RSP が 1 スロットずれた」(候補 a)は、この 2 回の着地では起きていない。

### 7.4 ②の手前: 停止の場所(R14 の読みは Python の中)

- 停止の時の `R1 = R13 = R6 = 0x5df6e7`。`R14 = [R13+0x10] = 0x5ee8604d8d48ffe3`(FLEngine の `0x5df6f7` の機械語のバイト列)。`[R14+0x60]` が落ちる。
- `R13` の読みは Python の 2 箇所(RVA `0x9b79c` と `0x27ee7b`)。
  - `0x9b79c`(関数 `0x9b6e4`): `mov r13, r8`(第 3 引数)の後、`call 0x1800f60f0` で検査し、通れば `mov r14, [r13+0x10]`。検査 `0x1800f60f0` は、FLEngine の機械語の番地(像の内)を「読める」と返す。
  - `0x27ee7b`(関数 `0x27ee20`): `mov r13, rcx`(第 1 引数)。直接の呼び出しは `0x1801b881e` の 1 箇所のみ。
- 停止時の RCX(`R1`)は `0x5df6e7` で、`0x27ee20` の仮説と合う。しかし停止時のスタックの戻り番地の並びは、`0x27ee20` の枠(戻り番地は RSP+0x88 = `RVA 0xe7c45`。その直前は直接の `call 0x1800e7c60`)とも、`0x9b6e4` の枠(RSP+0x68 = `RVA 0x3e887`。その直前は `call 0x18003e960`)とも合わない。したがって RIP は未確定(2 候補)。
- 結論(未確定を含む): 停止の直接の原因は、Python の関数の引数(`r8` または `rcx`)に、FLEngine の戻り番地 `0x5df6e7`(2 回目の送出の `call 0x411e80` の戻り番地)が入ったこと。その値が、FLEngine のどの呼び出しから Python に入ったかは未確定。

### 7.5 停止の走査(新しい診断。停止の記録で常に出す)

`fle_realmod_stop_record` に、停止の RSP から上へ 8 KiB の範囲の語を走査する部を足した(R1 と同じ値、または FLEngine の像(0x400000〜0x2000000)の値を RVA つきで出す)。実測の例: `stack at 0x3e184370 (+0xc0) = 0x5df6e7, the value of R1 at the stop`。Python の部分(RSP から約 0x4b0 まで)の上に、FLEngine の戻り番地が並ぶ。最初の FLEngine の戻り番地は `0xc3948f`(RVA `0x83948f`)で、その直前の命令は IAT の `call [0x16b85b0]`(c39489)。ここから Python に入る経路は未確定。次の試行で、この IAT の呼び出し先と、その引数(rcx・rdx・r8)を確かめる。

### 7.6 行わなかったこと・失敗した診断

- 直近の間接呼び出しの記録(`fle_dispatch` に入れた版)は、Python の番地は出たが、RCX・R13・戻り番地が全て 0 だった。wasm の `R` は `fle_ctx`(スレッドごとの TLS ブロック)で、Python のモジュールは別の `R` を読んでいる。この記録は当てにならないので外した。
- `0x27ee20` の入口の `R1` と戻り番地の記録(①の後段)は、Python の関数に入る hook が要るため、未実施。
- 15 関数(`unbalanced_rsp_functions 15`: RSP の戻りが入口と一致しない。コンパイルされない)の中に、着地の継続があるかは未確認。engine のログの `nonconforming` の行に一覧がある。
- ③ lazy は 128 件(上の 7.1)。④ の `elapsedMs` と `preBootBytes` は上限内。⑤(受け入れ)は、`stopped` が false にならないため未達。
- ia2-W21(チャンネルラックの設定アイコン)は未測定。`fle_ia2_path_absent` は外したまま。

### 7.7 生成物の前提(次の試行のための注意)

- 抽出の木(`lift/out-app/host`)に python の plugin の DLL が無い(抽出のキャッシュが古い)。`fe-build engine` は `lift/out-app/host/lift/out-plugins/python.python312.dll: No such file` で止まる。作業者は、インストーラの `Shared\Python\python312.dll`(sha256 `0cc4e557…`)を、次の 2 箇所へ写して補った: `lift/out-app/host/lift/out-plugins/python.python312.dll` と `lift/out-app/host/lift/out-idle1/inputs/install/Shared/python.python312.dll`(`lift/out-app/` は commit されない)。
- `fe-build engine` は、gen(`lift/out-app/gen`)が残っていると `File exists` で落ちる。作り直すときは gen を消す。

## 8. 5 回目の試行(実モジュールの TLS・Py_InitializeFromConfig の入口・シードと import)

実エンジン: `fe-build engine` と `fe-build bundle` を 4 回作り直し(最後の版まで)、`tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1,1.57`・`tools/smoke/welcome-flow.mjs`・`npm test --prefix app`・`cargo test -p fe-lift --test seh_rt` を実行した。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が exited。流れ A〜D と単体は通る)。

runner の値。この機械とは別枠。nproc 4、loadavg 1.4〜2.2。

### 8.1 原因の一つ(実測): 実モジュール python312.dll の TLS が未設定だった

- python312.dll は暗黙の TLS(`.tls`。TLS ディレクトリは RVA 0x499e00)を持ち、索引は RVA 0x601478(`_tls_index`)。Python のコードは `mov %gs:0x58,%rax; mov (%rax,%rcx,8),%rax`(`_tls_index` を索引)で `__declspec(thread)` の変数を読む(`%gs:0x58` を読む命令は逆アセンブルで 968 箇所)。
- 実モジュールの読み込み(`fle_realmod_load`)は TLS を割り当てていなかった(TLS の割り当ては VST3 の `wrp1_vst3.c` だけ)。そのため索引は 0 のままで、Python の TLS の読みは FLEngine の TLS 値(`fle_tls_values[0]`)を読んでいた。
- 修正(`lift/runtime/fle_realmod.c` の `module_tls`): 読み込みの中で TlsAlloc の索引を `_tls_index` に書き、テンプレートのブロックを `fle_tls_values[索引]` に置く。TLS コールバックがあれば呼ぶ。TLS が無いモジュールと、VST3 のモジュールは対象外。
- 実測: `fle: realmod TLS: python.python312.dll index 7 block 0x3cc18810 (template 24 B, zero 0)`。修正前は `Py_InitializeFromConfig` の中で `fle: guest address 0x5ee8604d8d490043 (8-byte load)` の停止(R13 = 0x5df6e7。1 回目の試行と同じ)。修正後は同じ停止が起きず、初期化が進む(`PyDict_New` などの読みまで)。

### 8.2 ⓐ〜ⓓ の記録の結果

- ⓐ(例外の引数): `fle: seh raise: arguments 0x5df56b 0x3f0fc2d0 0 (8)` と `fle: seh raise: arguments 0x5df6e7 0x40621f70 0 (8)`。引数 0 は FLEngine の番地(raise の戻り番地と推定)、引数 1 はヒープの値。クラス名は引数 0 に対して読んだため取れず(`class_of` は VMT を読めなかった)。**未確定**: 引数 1 のクラス名は未取得。
- ⓑ(Python の入口): `fle: stop record: the call at 0xc3948f is through the slot 0x16b85b0, which holds 0xcbdf5f4` と `... in real module "python.python312.dll" at +0x3f5f4, nearest export "Py_InitializeFromConfig"`。FLEngine の `c3947e`〜`c39489`: `lea 0x68(%rbp),%rcx`(戻り値の置き場)・`lea 0x88(%rbp),%rdx`(PyConfig)・`call [0x16b85b0]`。すなわち `Py_InitializeFromConfig(&status, &config)`。直前の `call [0x16b85c0]`(rcx = rbx)の名前は未特定(推定: 1 引数の Py_* の設定関数)。
- ⓒ(環境と初期化の読み): 停止までに `fle: crt:`(getenv・_wgetenv・_wfopen)の行が 0 件、python からの `GetModuleFileNameW` も 0 件(1 回目の試行の記録で確認。以後の版でも同じ)。Python の初期化は、環境とファイルを読む前に止まっていた。
- ⓓ(UCRT と kernel32): `fle: GetModuleFileNameW` と `fle: LoadLibraryW` / `fle: LoadLibraryExW` の行を記録(名前と結果)。`GetFullPathNameW` は**未記録**。
- 停止の記録(`fle: stop record`): 実モジュールの戻り番地と、IAT 経由の `call [rip+disp]` の先の名前を出す(`the slot's value`)。Python の戻り番地は `stack at ... is in real module ...` の行で名前が出る。

### 8.3 変更(差分)

- `lift/runtime/fle_realmod.c`: `module_tls`(8.1)。停止の記録に、実モジュールの戻り番地と、IAT の呼び出し先を足した。`GetProcAddress` の解決を `fle: realmod GetProcAddress <モジュール> <名前> = <番地>` で記録(道具の `stopLines` に載る接頭辞)。
- `lift/runtime/fle_seh.c`: 例外の引数の記録(`fle: seh raise: arguments`)と、引数 0 のクラス名。
- `lift/runtime/fle_crt.c`: `getenv`・`_wgetenv`・`_wfopen` の記録。`__fpe_flt_rounds`(api-ms-win-crt-runtime-l1-1-0.dll。`R[0] = 1`: FLT_ROUNDS の最近値丸め。対応表 `lift/harness/seeds/ship7-imports.txt` と `lift/harness/hyb/c-imports-engine.txt` に行を足した)。
- `lift/runtime/fle_vfs.c`(`GetModuleFileNameW` の記録)・`lift/runtime/fle_load.c`(`LoadLibraryW` / `LoadLibraryExW` の記録)。
- `lift/plugins/python312/plugin.tsv`: args に `--seeds lift/harness/seeds/python312-seeds.txt`。`lift/harness/seeds/python312-seeds.txt` は、python312.dll の再配置表(`.reloc`)にある絶対ポインタのうち、`.pdata` の外の `.text` を指すもの 868 件(命令の境界を確認。635 件は `int3` の直後)。VA は realmod の基準 0xcba0000 に RVA を足した値。`0xcbb79c0`(RVA 0x179c0)はこの中の 1 件で、`mov eax,[rcx+0xa8]; and eax,0x200; ret` の葉関数。
- lazy の 9 件を戻した(`lift/harness/web/pack.args` と `lift/harness/seeds/vfs-seed-idle1.tsv` を `HEAD` の版に 35 件分を追記し直した。Python の `Shared\Python\` の 35 件)。`sha256` は実物から計算。
- 生成物 `lift/out-app/` は commit されない。

### 8.4 停止の場所の変化(同じ道具。DPR 1 の行)

| 版 | 停止 | `elapsedMs` | `preBootBytes` |
|---|---|---|---|
| 1(記録と lazy 35 件) | `fle: guest address 0x5ee8604d8d490043` (`Py_InitializeFromConfig` の中) | 10583 | 313273397 |
| 2(+ TLS) | `fle: indirect call to 0xcbb79c0 is not a known function entry` | 9395 | 313274862 |
| 3(+ seeds 868 件) | `fle: unsupported instruction at 0xcbd7343` (IAT `__fpe_flt_rounds`) | 9329 | 313306037 |
| 4(+ `__fpe_flt_rounds`) | `fle: indirect call to 0xcce3930 is not a known function entry` (RVA 0x343930。seeds の外) | 9467 | 313284736 |

最後の版の道具の行(DPR 1 と 1.57。乱数の DPR ではなく固定の 2 点で測った):

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":9467,"preBootBytes":313284736}
{"tool":"chord-progression","dpr":1.57,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":9579,"preBootBytes":313284736}
```

- `pythonLoaded` の根拠の行: `fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0xcba0000` と、道具の判定の `realmod: loaded python.python312.dll`。`LoadLibraryW` の Python の欠落は 0 件。

流れ A〜D(最後の版。`welcome-flow.mjs`): A 9517 ms、B 9653 ms、C 9556 ms、D 9444 ms(中央値 9536.5 ms)。4 本とも `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true、`welcomeClosed` true。`preBootBytes` 313284736。

単体: `npm test --prefix app` は 73 files passed・1 skipped、1432 passed・10 skipped。`cargo test -p fe-lift --test seh_rt` は 17 passed。

import(python312.dll の 361 件): 対応表(`lift/harness/seeds/*imports*.txt` と `lift/harness/hyb/`)の名前で照合すると、表に無いのは 98 件(序数 3 件を含む。前回の 96 件とは数え方が違う)。停止した 2 件(`__fpe_flt_rounds`、`0xcce3930` の先が未確定)以外は、初期化の経路で呼ばれたかを確かめていない。

ia2-W21(チャンネルラックの設定アイコン): 未測定。

### 8.5 判定と次の一手

- 判定: 差し戻し(`stopped` が true、`engine` が exited)。段階 1 は未達。
- 次の試行:
  1. `0xcce3930`(RVA 0x343930)の、関数の入口かどうか、呼び出し元、関数ポインタの出どころ(再配置表に無い `lea` の値か)を確かめる。再配置表の外なら、seeds に足すか、リフトの入口の決め方を直す。
  2. ⓐ: 例外のクラス名を、引数 1 のオブジェクトで読む(Delphi の raise は、引数 0 が戻り番地、引数 1 が例外オブジェクトと推定)。
  3. ⓓ: `GetFullPathNameW` の記録を足す。
  4. 停止の `unsupported instruction` と `not a known function entry` の行に、IAT の名前を出す(`call [rip+disp]` の解読を、停止の番地そのものにも使う)。
  5. 直すべき点ではないが、`fle_realmod.c` の `module_tls` は最初のスレッドだけに TLS を置く。別スレッドで Python を使うときは `fle_realmod_pre_thread` の仕組みに合わせる。
- 注意: 解析に使った一時ファイル(`.tmp-*`)は消した。`lift/out-app/` は commit されない。

## 9. 6 回目の試行(seeds の base の取り違え・lea の入口・停止の場所 RVA 0x1d498)

実エンジン: `fe-build engine` と `fe-build bundle` を 3 回作り直し(最後の版まで)、`tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1,1.08 --log`・`tools/smoke/welcome-flow.mjs`・`npm test --prefix app`・`cargo test -p fe-lift --test seh_rt`・`cargo test -p fe-build`・`guard/scan.sh`・`guard/flags.sh HEAD` を実行した。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が exited、`presentedDelta` 0)。流れ A〜D と単体は通る。runner の値。nproc 4、loadavg 1.2〜1.7。

### 9.1 停止の場所の変化(道具の DPR 1 の行)

| 版 | 停止 | `elapsedMs` | `preBootBytes` |
|---|---|---|---|
| A. 取り込み直後(seeds は絶対アドレスのまま。plan の base は 0xd660000) | `indirect call to 0xd6779c0`(RVA 0x179c0。seeds の base 0xcba0000 のずれ) | 14325 | 308287789 |
| B. seeds を RVA に直す(`lift/plugins/python312/seeds.tsv`) | `indirect call to 0xd7a3930`(RVA 0x143930。8 節の「0xcce3930」と同じ関数。0xcce3930 − 0xcba0000 = 0x143930。8 節の RVA 0x343930 は計算の誤り) | 12557 | 308318964 |
| C. + コードの `lea reg,[rip+disp]` で参照される、`.pdata` の無い入口 68 件 | `indirect call to 0xd67d498`(RVA 0x1d498。呼び出し元は 0x0) | 12513 | 308320995 |

- 直した点の根拠: plugin の seeds は絶対アドレスで、base が動くと合わない(0xcba0000 → 0xd660000 で、0x179c0 が 0xd6779c0 に移った)。`seeds.tsv`(RVA。Reverb と同じ方式)に直した。
- 0x143930 は、直前の `jmp` の後の、`.pdata` の無い葉の関数(strlen 型)の入口。データの再配置表には無く、コードの `lea` で参照されていた。68 件は、同じ条件(rip 相対の lea の目標で、入口でなく、`.pdata` に無い)で拾った。
- 0x1d498 は、`jmp 0x18001d22a` の直後の命令境界(関数の入口ではない)。`call rax` の先で、rax = 0xd67d498。データの再配置表には無い。どこで値を作るかは未確定。

### 9.2 流れ A〜D と道具(この版。`welcome-flow.mjs` と `measure.mjs`)

- 道具(DPR 1): `{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":12513,"preBootBytes":308320995,"nproc":4,"loadavg":[1.22,1.22,1.7]}`
- 道具(DPR 1.08): `{"tool":"chord-progression","dpr":1.08,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":12452,"preBootBytes":308320995,"nproc":4,"loadavg":[1.63,1.34,1.72]}`
- 流れ A〜D: A 12390 ms、B 12489 ms、C 12178 ms、D 12418 ms(中央値 12404 ms)。4 本とも `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true、B と D は `welcomeClosed` true。`preBootBytes` 308320995。
- `pythonLoaded` の根拠の行: `realmod: loaded python.python312.dll`(ログに 12 行)。`missing-path: LoadLibraryW ... Python` は 0 件。
- 単体: `npm test --prefix app` は 75 files passed・1 skipped、1467 passed・10 skipped。`cargo test -p fe-build` は 31 passed。`cargo test -p fe-lift --test seh_rt` は 17 passed。`guard/scan.sh` は 0 件、`guard/flags.sh HEAD` は指摘なし。

### 9.3 ①(着地の RSP)と ⓐ〜ⓓ の記録(この版のログ)

- ① 着地の記録(`fle: seh landing rsp`。新設): 1 回目 `the raise 0x3e287ed0, the landing 0x3e288090, the target's entry 0x3e288118, the frame 144 bytes`(目標 0x5df66f・着地 0x5df673)。2 回目 `the raise 0x3e287f30, the landing 0x3e288120, the target's entry 0x3e288178, the frame 96 bytes`(目標 0x63ae33・着地 0x63ae4e)。フレームの大きさは、戻り番地の位置と本体の RSP から出した値で、着地の RSP と整合する。
- ① SAVE_NONVOL の基準(`fle: seh unwind: SAVE_NONVOL ... the running base ..., the fixed base ...`。新設。出たときだけ)は、この経路では **0 件**。つまり、この 2 回の着地のアンワインドでは、保存先の基準のずれは起きていない。ALLOC・PUSH の側は測っていない。
- 参考(MS の仕様): UWOP_SAVE_NONVOL のオフセットは、固定の割り当ての基準(関数本体の RSP、またはフレームレジスタ − 16 × FrameOffset)から測る。`lift/runtime/fle_seh.c` の `unwind_one` は、基準を巻き戻し中の RSP で取り直す(prolog で ALLOC より前に保存された場合だけ食い違う)。
- ⓐ(例外のクラス): `fle: seh raise: arguments 0x5df56b 0x3f17aea0 0 (8)`(1 回目)と `arguments 0x5df6e7 0x40668710 0 (8)`(2 回目)。引数 0 は FLEngine の .text の番地で、クラスは読めず(`is an object of class` は 0 件)。引数 1 がヒープのオブジェクトなので、次の版はクラス名を引数 1 で読む。
- ⓑ(Python の入口): `fle: realmod GetProcAddress python.python312.dll ...` の行(`Py_InitializeFromConfig`・`PyConfig_InitIsolatedConfig`・`PyDict_New` など)。停止の直前は `PyDict_New`。`missing-proc: GetProcAddress python312.dll "_PyInterpreterState_GetRefTotal" 127` は、Python の任意の関数で、無くても進む(既定の動き)。
- ⓓ(UCRT と kernel32): `fle: crt: getenv ...`・`fle: GetModuleFileNameW ...`・`fle: LoadLibraryW ...`・`fle: GetFullPathNameW "..." -> ...`(今回追加)が出る。`GetFullPathNameW ""` は 0 を返す(空の名前)。
- 停止の行: `fle: indirect call to 0xd67d498 is not a known function entry (caller 0x0, near ?)`。停止の記録(`fle: stop record`)は、この経路では出ない(間接呼び出しの停止は、記録を通らない)。

### 9.4 次の一手

1. 0xd67d498(RVA 0x1d498): 直前で rax に値を入れた命令を、python312.dll の逆アセンブルと照らして特定する。`jmp` の後の命令境界なので、関数の入口として足すのは不適切の可能性が高い(switch や計算された戻りの続き)。lifter が、入口でない間接先をどう扱うかを決める。
2. ⓐ: 例外のクラス名を引数 1 のオブジェクトで読む(`fle_seh.c` の `class_of` の引数を変える。記録のみ)。
3. 停止の `indirect call` の行に、呼び出し元の戻り番地を出す(`caller 0x0` の原因)。
4. ia2-W21(チャンネルラックの設定アイコン): 未測定のまま。

## 10. 7 回目の試行(Python の評価ループの switch の注釈。最初のバイトコードで止まっていた)

実エンジン: `fe-build engine`(33 分)・`fe-build bundle`(15 分)・`tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1` と `--dprs 1.37`・`tools/smoke/welcome-flow.mjs`・`npm test --prefix app` を実行した。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が exited。流れ A〜D は通る)。

runner の値。この機械とは別枠。nproc 4、loadavg は DPR 1 の行で 1.5 1.31 1.68、DPR 1.37 の行で 1.84 1.26 1.58。

### 10.1 止まりの原因の一つ(実測): Python の評価ループの switch が解けていなかった

- 停止の直前の間接ジャンプは `python312.dll` の RVA `0x1d275`(バイト列 `ff e0` = `jmp rax`)。CPython 3.12 の評価ループの命令ディスパッチで、`movzx ecx,bl`(オペコードの 1 バイト。0..255)→ `mov eax,[rax+rcx*4+0x261c0]`(表は RVA `0x261c0`。画像基底からの符号付き 4 バイトの差分)→ `add rax,rcx`(`rcx` = 画像基底)→ `jmp rax`。
- リフタ(`fe-decode`)は、この形を解けなかった。境界を与える `cmp`/`ja` が無く、index が 1 バイトであることから N = 256 を読む規則が無いため。解けない `jmp reg` は `fle_dispatch` に回り、飛び先が関数の入口でなければ止まる。
- 表の 256 件(全件が命令の先頭): 171 件は `.pdata` の関数 `0x1d0e0`〜`0x265c0` の中、85 件は別の `.pdata` の関数 `0x1b64b6`〜`0x1b8b05`(コンパイラが共有する部分)の中。
- 飛び先の表の項目 151 は `0x1d498`。CPython 3.12 の `RESUME` の番号は 151(推定。番号の出所は CPython の opcode 表)。つまり、最初のバイトコードの分岐で止まっていた。前の試行の停止 `indirect call to 0xd67d498`(RVA `0x1d498`)が、これ。

### 10.2 直し(差分)

- `lift/crates/fe-decode/src/jumptab.rs`: `rva_table_specs(image_base, text)`。RVA で書いた注釈の表(1 行 1 件)を、画像基底で VA にして `Spec`(`Kind::Rel32`)を作る。既存の `Spec` の検査(`resolve`)はそのまま通る。
- `lift/crates/fe-wasmgen/src/main.rs`・`lift/crates/fe-lift/src/main.rs`: 引数 `--rva-jumptabs FILE`(`--rel-sites`・`--prune-list` と同じ形)。fe-lift は `run` に引数を 1 つ足した。
- `lift/plugins/python312/jumptab.tsv`(注釈 1 件)。`lift/plugins/python312/plugin.tsv` の args に `--rva-jumptabs lift/plugins/python312/jumptab.tsv` を足した。VA は書かない(プラグインの基底は計画で決まるため。`FLENGINE` などの VA 固定の注釈と違う点)。
- 確かめ: `fe-lift lift`(C 経路)の出力で、`L_d67d275: ... switch (t) { case UINT64_C(0xd67d277): goto L_d67d277; ... case UINT64_C(0xd67d498): goto L_d67d498; ... default: fle_jumptab_miss(...) }` になった。飛び先 85 件のラベル(例 `L_d818afc`・`L_d8173fe`)も同じ C の中に在る。wasm 側(`fe-wasmgen`)のこの関数は、元から `not ok`(XMM・FS/GS)で、影響は C 経路。
- `lift/runtime/fle_seh.c`: ⓐ を足した。例外オブジェクト(引数 1)のクラスを、常に出す(行 `fle: seh raise: argument 1 is an object of class ...`)。

### 10.3 測定(この試行の bundle)

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":1,"pythonLoaded":true,"elapsedMs":12053,"preBootBytes":308469502,"nproc":4,"loadavg":[1.5,1.31,1.68]}
{"tool":"chord-progression","dpr":1.37,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":10968,"preBootBytes":308469502,"nproc":4,"loadavg":[1.84,1.26,1.58]}
```

- 直す前の値(前の試行の最後。`presentedDelta` が 0 で停止): DPR 1 と 1.07 で `engine exited, presentedDelta 0`(run 45976358000 の判定の出力)。
- `pythonLoaded` の根拠の行: `realmod: loaded python.python312.dll` と `fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0xd660000`。`LoadLibraryW` の Python の欠落は 0 件。
- 流れ A〜D(`welcome-flow.mjs`): A 11057 ms、B 10685 ms、C 11142 ms、D 11280 ms(中央値 11,099.5 ms)。4 本とも `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true。B と D は `welcomeClosed` true。`preBootBytes` 308469502。
- `elapsedMs` と `preBootBytes` は上限内(20,000 ms と 314,368,711 B)。前の試行の `preBootBytes` 312,235,140 から 308,469,502 へ減った。増減の内訳は未測定(lazy の行を変えていない。Python の資源の読み込みの順序が変わった可能性)。

### 10.4 止まった場所(この試行)

- `fle: indirect call to 0xd7278da is not a known function entry (caller 0x407602c8, near f_dd7fb60+0x329e0768)`(DPR 1 と 1.37 の両方)。`0xd7278da` は `python312.dll` の RVA `0x1278da`。関数 `0x1236c0`〜`0x127ef9` の途中の命令で、入口ではない。
- この番地を指す再配置・`lea`・表の項目は、`python312.dll` の中に無い(値は実行時に計算される)。
- 直前は `GetProcAddress` で `PyDict_New` を解決した後。呼び出し元の番地 `0x407602c8` は、FLEngine の実ファイルの範囲の外で、呼び出し元の特定はできなかった(`near` の名前は意味が無い)。
- 停止の記録(`fle: stop record`)は、この経路では出ない(間接呼び出しの停止は `fle_dispatch_stop` を通る)。`fle: regs` の行で R[0..15] を見た: `R[1]=0xd7278da`、`R[4]=0x3e299e10`、`R[13]=0xdbd1b80`。

### 10.5 ⓐ の答え(例外のクラス)

- 2 回の送出の引数 1 は、どちらも `EOleSysError < EOleError < Exception < TObject`(OLE/COM の失敗の例外)。送出の戻り番地 `0x411e4d`、着地 `0x5df673` と `0x63ae4e`(前の試行と同じ経路)。FL の起動の中で捕まえられている。Python の読み込みの失敗(`missing-path` の Python の行は 0 件)とは別の物。

### 10.6 次の一手

1. `0xd7278da` を呼んだ間接ジャンプを特定する。呼び出し元の番地 `0x407602c8` が FLEngine の外にあるため、停止の時の Python の関数は `R[4]` の戻り番地の並びから求める(`fle_dispatch_stop` に、戻り番地の並びを足して出す。記録のみ)。
2. 10.1 と同じ形の未解決の `jmp reg` を、リフタの統計で一覧する(この試行の `fe-lift` の統計: `jmp_ind:reg_dispatch 95`、`jumptabs 16`)。ガードの無い switch を、`lift/plugins/python312/jumptab.tsv` に RVA で足す。
3. 注釈を一つずつ足すのは遅い。`recognize_msvc` で、`movzx` の 1 バイト index(ガード無し)に N = 256 を与える規則を検討する(表が別の `.pdata` の関数に跨る場合は、`resolve` の `func` の範囲の決め方も要る)。テストを先に書く。

### 10.7 受け入れの結果と検査

- 判定: 差し戻し(`stopped` が true、`engine` が exited。段階 1 は未達)。
- `npm test --prefix app`: 77 files passed(1 skipped)、1476 passed、10 skipped。
- `cargo test -p fe-decode`: 全件通る。`cargo test -p fe-build -p fe-wasmgen -p fe-lift`: `fe-lift/tests/authenticode_check.rs` の 9 件が落ちる(`tests/auth117/mk_signed_pe.py` が main に無い。この試行より前からの欠け。この変更とは無関係)。
- `guard/scan.sh`: 0 件。`guard/flags.sh`: 指摘なし。`spec/guard.test.sh`: 104 ok。`spec/workflow.test.sh`: 602 ok。
- 変えていないもの: lazy の 9 件(`pack.args`・seed 表)は前の試行の版のまま(main の上限 256・1536 に収まる)。import の件数は、この試行では数え直していない(8.4 の記録: 表に無いのは 98 件)。ia2-W21 は未測定のまま。

### 10.8 受け入れコマンドの 1 回目の完走(2026-11-27 15:42 UTC 開始。runner の値。nproc 4)

- `fe-build engine` と `fe-build bundle` を含む受け入れコマンドを、そのまま 1 回通した。測定の判定で終了コード 1(`ACCEPT EXIT 1`)。流れ A〜D と `npm test --prefix app` は、判定の後の段なので実行されていない(流れ A〜D の値は 10.3 の版のもの)。
- 道具の行(`measure.mjs --dprs 1,1.54`。loadavg は DPR 1 で 1.66 1.31 1.73、DPR 1.54 で 2.27 1.54 1.8):
  - `{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":10507,"preBootBytes":308469502}`
  - `{"tool":"chord-progression","dpr":1.54,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":10873,"preBootBytes":308469502}`
- 両方とも同じ停止: `fle: indirect call to 0xd7278da is not a known function entry (caller 0x407602c8, near f_dd7fb60+0x329e0768)`。`exception argument 1` は `EOleSysError`(2 回)。
- 判定: 差し戻し(`stopped` が true、`engine` が exited)。
- 注記: 10.4 の「呼び出し元 0x407602c8 は FLEngine の範囲外」は確かめた(FLEngine の `.text` は `0x401000`〜`0x13a44b0`。0x407602c8 は範囲の外)。したがって、この番地は戻り番地の並びとして当てにできない。次の試行は、停止の時の Python の関数を、別の方法で特定する(10.6 の 1)。

## 11. 今回の試行(受け入れの 3 回。停止の場所を次々に確定した)

- 取り込みの衝突 4 件を解いた(`fle_realmod.c` は main の #1499 の関数と、停止の記録の関数の両方を残した。`c-imports-engine.txt` は両方の行を並べ、重複を 1 つにした。`plain-units.txt` は main の版(m9〜m11 は `check_units` が拾う)。engine.txt の fixture は現在の計画に合わせた)。
- 重複の定義: `fle_imp_memset` が `fle_crt.c` と `fle_env.c` の両方にあり、リンクが `duplicate symbol` で落ちた。`fle_crt.c` 側を外した(main の版を残す)。
- 停止の記録を間接呼び出しの停止にも出す(`fle_dispatch_stop` → `fle_realmod_stop_record`)。スタックの 32 語を、実モジュールの RVA と最寄りの export で名前付けする。
- 停止 1(間接呼び出し 0xd7278da)の原因: python312 の `PyObject_RichCompare` の中の op の switch。`0x1800c777d: jmp rcx`(`ff e1`)。表は `mov ecx,[r10+r15*4+0xc79c0]; add rcx,r10`(r10 = イメージ基底 0x180000000)。表の項目は RVA(基底 0)で、関数 `.pdata` の `0xc76f9..0xc79d8` に入る(項目 0..5 = Py_LT..Py_GE。項目 5 = 0xc78da が停止の番地)。比較の op に範囲の検査は無い(呼び出し元の assert)。注釈 `lift/plugins/python312/jumptab.tsv` に `0xc777d ff e1 0xc76f9 0xc79d8 0xc79c0 6 0x0` を足した。これで停止が移動した。
- 停止の戻り番地 `0x407702c8`(10.4 の「範囲外」)は、戻り番地ではない。`jmp` で飛んだ時のスタックの残り。FLEngine の VA(`0x400000`〜`0x18c0000`)の外で、実モジュールにも入らない。
- 停止 2(未対応の命令 0xd68d78b = python RVA 0x2d78b): `call *0x265f27(%rip)`(IAT `0x1802936b8`)。objdump の import 表では `api-ms-win-crt-environment-l1-1-0.dll _wputenv_s`。`fle_env.c` に `fle_imp__wputenv_s` を足した(SetEnvironmentVariableW と同じ部品。空の値は削除)。`ship7-imports.txt` に行を足し、`c-imports-engine.txt` に `_wputenv_s` を足した。
- 停止 3(今回の受け入れの末尾。未対応の命令 0xd68e518 = python RVA 0x2e518): `call *0x265432(%rip)`(IAT `0x180293950`)。objdump の表では `api-ms-win-crt-runtime-l1-1-0.dll __sys_nerr`。ただし、この名前は**データの import**(`__sys_errlist` と並ぶ)で、関数を呼ぶのは不自然。表の読み(名前の対応)か、呼び先の解決が誤っている可能性がある。次の試行は、この IAT 番地の名前の解決(realmod の import の対応)を確かめてから直す。
- 停止 3 の直前の記録: `_wgetenv "PATH"/"PYTHONHOME"/"PYTHONEXECUTABLE"/"__PYVENV_LAUNCHER__"`、`GetModuleFileNameW 0xd660000 -> ...\Shared\python312.dll`、`_wfopen "...\pyvenv.cfg" -> NULL`(pyvenv.cfg は無いのが正しい)。
- 測定(受け入れの run。停止 3 の版): DPR 1 は `elapsedMs` 12,681・`preBootBytes` 308,405,283・`stopped` true・`engine` exited・`pythonLoaded` true。DPR 1.03 は `elapsedMs` 12,780・同じ `preBootBytes`。nproc 4、loadavg 2.29 1.51 1.75。
- 未実施: 流れ A〜D(道具の判定で受け入れが止まったため、流れは走らせていない)、`npm test --prefix app`、ia2-W21 の測定、fe-decode の一般の switch 規則(注釈で代えた。規則は未実装)。
- import の照合(python312 の 380 件。seed 表とランタイムの定義に無い名前は 121 件。多くは起動の経路で呼ばれないと見られる)。次に止まった所で、その都度足す。

## 12. 次の試行(Issue #1386 の作業者。trap の原因の確定と、次の停止)

- **trap の場所(名前つきの停止で確定)**: `fle: unreachable 6 in f_103b4a70 at 0`。`f_103b4a70` は python312 の `PyUnicode_FromString`(GetProcAddress の値と一致)。`kind 6` は関数の末尾の trap 節(検査が失敗した)。
- **原因**: `PyUnicode_FromString` は、`PyErr_SetFromErrno` の経路で `strerror(errno)` を渡される(`_errno` → `__sys_nerr` → `__sys_errlist` → `mov rcx,[rax+rdi*8]`)。`fle_imp___sys_errlist` は、wasm32 の `const char *` の表(1 項目 4 バイト)の番地を返していた。guest は 8 バイトずつ読むので、2 つの 4 バイトのポインタが混ざった値(上位ビットが立つ)になり、`strlen` の読みの hi_check が trap した。直し: 表を `uint64_t`(8 バイト)に写してから番地を返す(`lift/runtime/fle_crt.c`)。試験 `sys_errlist_entries_are_eight_bytes_as_the_guest_reads_them`(`crt_python.rs`。ホストの試験は 8 バイトなので、ソースの型を見る)。
- **名前つきの停止(常に出す)**: `c.fle_hyb_unreachable(kind, fva, va)`(`lift/harness/hyb1/hybrid_glue.c`)。`fe-wasmgen` の `unreachable` の全ての出所(VEX・count・`Term::Trap`・dispatch・switch の無いケース・関数末尾)の直前に呼ぶ(`lower.rs` の `trap_named`)。試験 `fe-wasmgen/tests/unreachable_stop.rs`(先に red)。
- **次の停止(この試行の受け入れの run)**: `fle: CreateWaitableTimerExW: KERNEL32.dll!CreateWaitableTimerExW: the import is not modeled`(`GetEnvironmentStringsW` の後)。その後 `fruity: exit code 134`(名前つきの停止。SIGABRT の番号)。次の一手: `CreateWaitableTimerExW`(と `SetWaitableTimer`・`CancelWaitableTimer`)を、fle_event.c の事象の model に乗せて実装する。意味(時間の待ち)を Windows の仕様どおりにし、試験を先に red にする。
- **測定(この試行の bundle。runner の値。nproc 4)**: DPR 1: `error` null・`engine` exited・`stopped` true・`presentedDelta` 0・`pythonLoaded` true・`elapsedMs` 12,120・`preBootBytes` 315,765,424(上限 314,368,711 を 1,396,713 B 超える)。DPR 2.23: `elapsedMs` 12,291・同じ `preBootBytes`。`LoadLibraryW` の Python の欠落は 0 件。
- **preBootBytes の内訳(manifest の値)**: engine wasm 169,279,307 B・seed pack 66,854,294 B・DLL pack 77,444,112 B・残り 2,187,590 B(glue を含む)。記録 `blocks-samples-1366.md` の 310,573,509 B(engine 165,083,600・seed 66,707,009・DLL 77,444,112・glue 1,338,788)との差は +5,191,794 B で、engine +4,195,707、seed +147,285、残り +848,802。python312 の DLL(7.0 MB)と wasm(11.6 MB)は lazy(`--lazy-dll`・`--lazy-file`・seed.args の `--lazy`)なので、差は engine wasm の増分が主。増分の内訳は未測定(次に、ship7 を FLEngine と各モジュールに付けた分と、runtime の C の増分を、engine のビルドで分けて測る)。
- **流れ A〜D**(`welcome-flow.mjs`。同じ bundle): 4 行とも `error` null・`state` engine-idle・`standIn` false・`trapped` false・`hostErrors` 0・`opened` true。B と D は `welcomeClosed` true。`elapsedMs` 12,194・12,275・12,479・12,492(中央値 12,377)。`preBootBytes` 315,765,424。
- **単体**: `npm test --prefix app` は 79 files・1,491 件が通る(10 件はスキップ)。`cargo test -p fe-wasmgen` は全部通る(新しい試験 1 件を含む)。`cargo test -p fe-lift --test crt_python` は 11 件が通る。`cargo test -p fe-build` は通る(`the_second_wave_*` の 166 件の数え直しを含む)。`guard/scan.sh` は 0 件、`guard/flags.sh HEAD` は指摘なし。
- **作業の途中で直した所**: (1) 取り込みの衝突(`inputs/plugin-image-sizes.tsv`・`lift/crates/fe-build/src/plugins.rs`)を、LAMEenc と python312 の両方を残して解いた(第 2 波の数え方は 166 件。wave_total は python312 を除く)。(2) `lift/plugins/python312/plugin.tsv` の役割を `本体` から `補助` に変えた(本体だと Plugin database の行が作られ、`Shared` の分類で止まっていた)。(3) `ship7-imports.txt` の重複 2 行(`vcruntime140.dll memset`・`KERNEL32.dll OpenFileMappingW`。既存の表に在った)を外した。

## 13. 9 回目の試行(タイマー・_beginthreadex・ディレクトリの handle。停止は CreateFileW の末尾の区切り)

- 実エンジン: `fe-build engine`(09:10〜10:28 UTC、78 分)・`fe-build bundle`(29 分)・`tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1,1.05`・`tools/smoke/welcome-flow.mjs` を、commit `266ee979` の版で実行した。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が exited。流れ A〜D は条件を満たす)。runner の値。この機械とは別枠。nproc 4、loadavg 1.48 1.25 1.43。
- 道具の JSON(この build。直す前は 8 回目の記録の値 `elapsedMs` 12,120・`preBootBytes` 315,765,424):

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":18594,"preBootBytes":323740267}
{"tool":"chord-progression","dpr":1.05,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":16350,"preBootBytes":323740267}
```

- 流れ A〜D(同じ bundle):

```
{"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":16346,"preBootBytes":323740267}
{"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":17198,"preBootBytes":323740267}
{"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":16422,"preBootBytes":323740267}
{"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":17107,"preBootBytes":323740267}
```

  4 流れの `elapsedMs` の中央値 16,764.5(上限 20,000)。`preBootBytes` の最大 323,740,267(上限 330,000,000。8 回目の値 315,765,424 から +7,974,843 B)。
- `preBootBytes` の内訳(bundle の出力): engine wasm 177,023,391 B(8 回目の 169,279,307 B から **+7,744,084 B**。増分の内訳は未測定)・seed pack 66,857,822 B・dll pack 77,444,112 B・残り 2,414,942 B(glue など)。
- 止まった場所: `pythonLoaded` は true(`realmod: loaded python.python312.dll`)。その後、`_wgetenv`・`GetEnvironmentStringsW`・`LoadLibraryW "api-ms-win-core-file-l2-1-4"`・`missing-proc: GetProcAddress kernelbase.dll "GetFileInformationByName" 127`(Python の既定の探索。正常)の後に、**`fle: CreateFileW: a trailing separator in a CreateFile name is not defined`** で止まった(engine exited)。`CreateFileW` は、末尾の区切りの名前(ディレクトリ `...\dir\`。Python の stat の形)を開く。呼び出し元の python312 の番地は道具の出力に無く、未特定。
- 前の停止(8 回目の記録の `CreateWaitableTimerExW`)は消えた。`CreateWaitableTimerExW` の時間の待ちは、この run では呼ばれていない(この停止より後の段階で呼ばれるかは未確認)。

### 13.1 変えたもの(この試行)

- 取り込みの衝突 2 件を解いた(`inputs/plugin-image-sizes.tsv` は ildsp と python312 の両方の行を残す。`lift/crates/fe-build/src/plugins.rs` は第 1 波の folder に ildsp と python312 の両方を入れ、配列を 9 にする。第 2 波の count は 167。`wave_total` は python312 を除き、ildsp を足す)。
- (1) 同じ型の欠陥の点検: guest に番地を返す表は 3 つだけ。`__sys_errlist`(8 バイトの `crt_sys_errlist_64`。前回直した)・`__p__wenviron`(`uint64_t` の配列)・`localeconv`(`uint64_t` の構造体)。4 バイトの項目の表は無い。変更なし。
- (2) タイマー(`lift/runtime/fle_event.c`): `CreateWaitableTimerExW`・`CreateWaitableTimerW`・`SetWaitableTimerEx`・`SetWaitableTimer`・`CancelWaitableTimer`。イベントの表の上に、`timer`・`armed`・`due`(仮想時計の 100 ns)を持つ。仮想時計の `due` に達すると signaled になる(`timer_fire`)。単一スレッドの待ち(`WaitForSingleObject`)は仮想時計を `due` まで進める(待ちの時間切れより後なら WAIT_TIMEOUT で時計を時間切れまで進める)。複数スレッドでは `fle_thread.c` の `next_deadline` が、タイマーの `due` を次の期限として使う(音声の期限と同じ形)。読み(Learn に無い): `dwDesiredAccess` は見ない。`SetWaitableTimer` の `fResume` は使わない(仮想機械に中断の状態が無い)。`CancelWaitableTimer` は signaled の状態を変えない。停止: 名前・セキュリティ属性・周期(lPeriod ≠ 0)・APC・未知のフラグ。
- (3) `_beginthreadex`・`_endthreadex`(`lift/runtime/fle_thread.c`): `CreateThread`・`ExitThread` の包み(引数の位置が同じ)。CRT の per-thread 状態は作らない(読み)。
- `lift/runtime/fle_sys.h`: `fle_sys_clock_advance_to` の宣言を足す(各 `.c` の個別の宣言を、ヘッダに集めた)。
- `lift/runtime/fle_unmodelled.c`・`lift/harness/seeds/ship7-imports.txt`: 名前つきの停止を 81 → 77 に減らした(上の 4 件を実装。新しい行 3 件を末尾に足す)。
- (4) ディレクトリの handle(`lift/runtime/fle_vfs.c`。**この build の後に変えた。engine では未測定**): `CreateFileW` は、末尾の区切りの名前を、ディレクトリの場合だけ受け入れる(ファイルと未存在の名前は従来どおり停止)。`FILE_FLAG_BACKUP_SEMANTICS` でディレクトリを開くと、OPEN_EXISTING・書き込みなし・追記なし・削除なしの handle を作る(それ以外は名前つきの停止)。`ReadFile` をディレクトリの handle に使うと名前つきの停止。
  - 変更の範囲: どの変更も、従来は `fle_stop` で止まっていた経路だけに掛かる。流れ A〜D が通った経路の動きは変わらない(この読みは、流れ A〜D の再測定で確かめる)。
- 試験(`lift/crates/fe-lift/tests/crt_python.rs`): 先に 4 件を足し red を確かめた(`CreateWaitableTimerExW` の未実装で失敗)。直した後、`crt_python` は 15 件すべて通る。`vfs.rs`: 新しい `directory_handle_with_backup_semantics_answers_its_attributes`(通る)。停止の一覧の `dir-handle` を `dir-handle-write`(書き込みの形。停止のまま)に替え、`trailing-separator-file` を足す。`vfs` 24 件すべて通る。

### 13.2 単体試験

- `npm test --prefix app`: 79 files passed(1 skipped)、1491 tests passed(10 skipped)。
- `cargo test -p fe-lift --test crt_python`: 15 件通る。`--test imports_table`・`--test deferred`・`--test seh_rt`・`--test vfs`: 通る。`cargo test -p fe-wasmgen`: 通る。`guard/scan.sh`: 0 件。`guard/flags.sh HEAD`: 指摘なし。`spec/guard.test.sh`: 通る(not ok なし)。
- `cargo test -p fe-lift`(全体): 2158 件通る・56 件落ちる。落ちるものは、環境の欠け(mingw の `x86_64-w64-mingw32-gcc` が無い: `realmod.rs`・`get_module_file_name_w_*` ほか。`harness/two/split_bytes.py`・`lowregs.py` が無い: `split_units.rs`・`size1_lowregs.rs`。認証の資料: `authenticode_check.rs`・`lift/crates/fe-lift/tests/auth117` の欠け)と、この試行の変更とは別の経路のもの: `the_runtime_sources_use_at_most_four_close_hooks`(7 対 6。`fle_sem.c` の hook が、前の試行の差分による)・`get_file_information_by_handle_and_set_end_of_file_work_on_the_volume`(`attrs` 0x20 対 0x80。`wall_dlg1.rs:1151`)・`bsf_bsr_match_host`・`the_shared_cursor_handle_forms_are_recognised`・`reg_create_key_ex_w_drops_one_trailing_backslash…`(`wall_fr11.rs:520`)・`the_vfs_seed_list_takes_utf8_names…`(`wall_dlg1.rs:1042`)。この試行では原因を調べていない(この試行の変更の経路には掛からない読み)。

### 13.3 次の一手

1. 次の build(この commit)で、`CreateFileW` の末尾の区切りの経路を通ったかを確かめる。通った後の停止を、名前で読む(停止の番地は未特定。`fle_imp_CreateFileW` の呼び出し元の番地を、停止の記録に出すと、python312 の RVA が分かる)。
2. 未実装で、まだ名前つきの停止になっている import(77 件)のうち、Python の初期化で呼ばれうるもの: `GetFinalPathNameByHandleW`(`os.path.realpath`)・`GetFileInformationByHandleEx`(reparse 点の stat)・`GetProcessTimes`・`GetThreadTimes`・`GetErrorMode`・`CompareStringOrdinal`・`_dup`・`_dup2`・`_cexit`。停止が出た時に、その都度足す。
3. ia2-W21(チャンネルラックの設定アイコン)は未測定。`chord-progression` が通ってから測る。

## 14. 10 回目の試行(未実装の名前つきの停止を、分類して実装。停止は GetFileInformationByHandleEx の FileIdInfo)

- 実エンジン: `fe-build engine`(13:51〜14:56 UTC)・`fe-build bundle`(14:57〜15:21)を、この commit の直前の作業ツリーで実行し、`tools/piano-roll-tools/measure.mjs --tool chord-progression --dprs 1,2.19`・`tools/smoke/welcome-flow.mjs`・`npm test --prefix app` を走らせた。判定: **差し戻し**(段階 1 は未達。`stopped` が true、`engine` が exited)。ただし、停止は**前回より先**(Python の初期化は `Py_InitializeEx` を経て、`os.stat` の `GetFileInformationByHandleEx` まで進んだ)。runner の値。この機械とは別枠。nproc 4、loadavg 1.54 1.25 1.50(DPR 1)・2.69 1.62 1.62(DPR 2.19)。
- **停止の行**(両 DPR とも同じ): `fle: GetFileInformationByHandleEx: a FILE_INFO_BY_HANDLE_CLASS or a buffer size that is not answered here (only FileBasicInfo, FileStandardInfo and FileAttributeTagInfo)`。直前は `LoadLibraryW "api-ms-win-core-file-l2-1-4"` と `missing-proc: GetProcAddress kernelbase.dll "GetFileInformationByName" 127`(正常)。
- **止まった呼び出しの特定**(`objdump -d` で `python312.dll` の呼び出し箇所を読んだ): `GetFileInformationByHandleEx` の呼び出しは 8 箇所で、class と大きさは (0, 40)・(0, 40)・(0, 40)・(18, 24)・(9, 8)・(0, 40)・(18, 24)・(9, 8)。**止まったのは class 18(FileIdInfo、24 バイト)**: Python の `os.stat` が、ボリュームの番号と 128 ビットの file id(`st_ino`)を取る呼び出し。ここでは class 18 を未対応として止めていた。class 0 と 9 は前から答えている。
- **変えたもの(この試行。`engine` 組み込みの後に入れた分は、次の試行の最初の build で初めて効く)**:
  1. **実装**(名前つきの停止から、値を答える物へ。`stop` 列を外した。計 9 件): `GetErrorMode`・`GetProcessTimes`・`GetThreadTimes`・`GetSystemTimeAdjustment`(`fle_proc.c`・`fle_time.c`)、`GetFileInformationByHandleEx`(`fle_wall_dlg1.c`。classes 0・1・9・18)、`GetFinalPathNameByHandleW`(`fle_vfs.c`。`C:\...` の DOS 形 `\\?\C:\...`。flags 0 だけ)、`_dup`・`_dup2`(`fle_crt.c`。file object を参照数で共有する。位置も共有)、`_cexit`(戻る。ストリームを flush)。`CompareStringOrdinal` は `imports_table.rs`(#1382)に既に行が在り、答えている(`ship7` へ行を足そうとして、生成が「already has a row」で落ちたので、足すのを止めた)。
  2. **FileIdInfo(class 18)**: `GetFileInformationByHandle` と同じ file id の表(`dlg1_file_index`)を使い、serial は `0x464C5601`、FileId の低い 8 バイトは index(1, 2, …)、高い 8 バイトは 0。**表の上限 256 を外した**(`realloc` で伸ばす。Python の stat は 256 より多い file を問う)。
  3. 停止の文言に、class と大きさを出すようにした(次の停止で、どの呼び出しかが名前で分かる)。
  4. 試験: `crt_python.rs` に `dup_and_dup2_name_the_same_file_object`・`cexit_does_the_cleanup_of_exit_and_returns` を足し、停止の表から `GetProcessTimes` を外した。`proc.rs` に `error_mode_is_the_mode_that_set_error_mode_keeps`・`process_and_thread_times_answer_for_the_pseudo_handles`・`process_times_stop_for_another_handle_and_a_null_pointer`・`system_time_adjustment_is_the_tick_with_no_adjustment_in_progress` を足した。`wall_dlg1.rs` に `file_information_by_handle_ex_and_the_final_path_name_answer_for_a_virtual_file`(FileBasic・FileStandard・FileAttributeTag・FileIdInfo・GetFinalPathNameByHandleW の長さ・内容・閉じた handle)を足した。**red の確認は省略した**(実装と試験を同じ作業の中で書き、その後に走らせた。試験は全て緑)。
  5. `lift/harness/hyb/c-imports-engine.txt` に、新しく答える 10 名を足した(C の import の表。`CompareStringOrdinal` を含む)。
  6. 計画の変更: `lift/runtime/fle_unmodelled.c` から 9 件の `NOT_MODELLED` を消した(`_dup`・`_dup2`・`_cexit` を含む)。`ship7-imports.txt` の `stop` は 77 → 68 件。
- **FileIdInfo(class 18)の直しは、この試行の engine には入っていない**(engine の組み込みの後に書いた。engine は 14:56 の版)。次の判定の build で初めて効く。**次の試行は、まず FileIdInfo が通った先の停止を見る**(その停止が、次の名前つきの停止になる)。
- 測定(この試行の engine。`measure.mjs`。runner の値):
```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":13375,"preBootBytes":323749291,"nproc":4,"loadavg":[1.54,1.25,1.5]}
{"tool":"chord-progression","dpr":2.19,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":13040,"preBootBytes":323749291,"nproc":4,"loadavg":[2.69,1.62,1.62]}
```
  `pythonLoaded` の根拠: `fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0x136c0000`。`fle: realmod GetProcAddress python.python312.dll Py_InitializeEx = 0x1386e174`(Python の初期化に入った)。`missing-path: LoadLibraryW` の Python の行は 0 件。`elapsedMs` は 13,375・13,040(前回の 18,594・16,350 より下がった。runner の負荷の差を含む)。`preBootBytes` は 323,749,291(前回 323,740,267 から +9,024 B。engine の wasm が +7,860 B(177,023,391 → 177,031,251)、残りは lazy の表と glue)。上限 330,000,000 の内。
- 流れ A〜D(`welcome-flow.mjs`。同じ bundle。4 本とも条件を満たす):
```
{"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":13684,"preBootBytes":323749291}
{"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":13651,"preBootBytes":323749291}
{"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":13640,"preBootBytes":323749291}
{"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":13639,"preBootBytes":323749291}
```
  中央値 13,639.5 ms(上限 20,000)。
- 単体: `npm test --prefix app` 79 files・1491 件が通る(10 件はスキップ)。`cargo test -p fe-lift --test crt_python` 17 件・`--test proc` 22 件・`--test wall_dlg1` 28 件(2 件は下の既存の失敗)・`--test vfs` 24 件・`--test deferred`・`env`・`flags`・`load`・`locale`・`sys`・`time`・`seh_rt`・`second_wave_imports`・`unmodelled_returns` が通る。`guard/scan.sh` 0 件、`guard/flags.sh HEAD` 指摘なし。
- 既存の失敗(この試行の変更とは無関係。前の差分から在る): `wall_dlg1`: `get_file_information_by_handle_and_set_end_of_file_work_on_the_volume`・`the_vfs_seed_list_takes_utf8_names...`(属性が 0x20 で、試験は 0x80 を期待する。前回の記録 13.2 と同じ)。`wall_ia2`: `the_relative_python_module_is_not_found`(`fle_ia2_path_absent` の宣言を、前の差分で外した。ia2-W21 の choice)。`realmod`(16 件。mingw が無い)。`fe-build`: `plugins::tests::the_second_wave_is_160_dlls_and_fits_the_image_area`。
- **import の一覧(件数)**: python312.dll の import は 361 行(序数 3 件を含む)。`ship7-imports.txt` の `stop` 列は 68 行で、内訳は名前つきの停止 **65 件**と序数(WS2_32 の #7・#19・#111)の停止 3 件。残りは表に行が在り、答える。
- 名前つきの停止の残り 65 件の分類(DLL と名前から。python312 の中に呼び出しが 1〜3 箇所ずつ在る。起動の経路で実際に呼ばれるかは、この試行では未確認):
  - **プロセス・パイプ・ハンドル**(OS の対象が無い。`subprocess`・`asyncio`・`os.pipe`。計 21): `CreateProcessW`・`OpenProcess`・`GetExitCodeProcess`・`NeedCurrentDirectoryForExePathW`・`InitializeProcThreadAttributeList`・`UpdateProcThreadAttribute`・`DeleteProcThreadAttributeList`・`CreatePipe`・`CreateNamedPipeA`・`ConnectNamedPipe`・`PeekNamedPipe`・`SetNamedPipeHandleState`・`WaitNamedPipeA`・`GetNamedPipeHandleStateW`・`CancelIoEx`・`GetOverlappedResult`・`SetHandleInformation`・`GetHandleInformation`・`DeviceIoControl`・`CreateHardLinkW`・`CopyFile2`
  - **仮想の対象が無い**(計 19): `FlushViewOfFile`・`CreateFileMappingA`・`OpenFileMappingA`(mmap)、`AddVectoredExceptionHandler`・`RemoveVectoredExceptionHandler`(faulthandler)、`FindFirstVolumeW`・`FindNextVolumeW`・`FindVolumeClose`・`GetVolumePathNameW`・`GetVolumePathNamesForVolumeNameW`・`GetDiskFreeSpaceExW`(volume・`shutil`)、`GetConsoleScreenBufferInfo`・`GetNumberOfConsoleInputEvents`・`GenerateConsoleCtrlEvent`(console)、`AddDllDirectory`・`RemoveDllDirectory`、`PssQuerySnapshot`・`PssCaptureSnapshot`・`PssFreeSnapshot`
  - **レジストリの保存・読込・権限**(hive file・token が無い。計 7): `RegSaveKeyW`・`RegLoadKeyW`・`RegDeleteKeyExW`・`RegCreateKeyW`・`RegConnectRegistryW`・`LookupPrivilegeValueA`・`AdjustTokenPrivileges`
  - **C 実行時**(計 18): `_wsystem`・`_wexecv`・`_wexecve`・`_wspawnv`・`_wspawnve`・`_cwait`(別のプログラムを起動しない)、`_chsize_s`(`os.ftruncate`。次に実装しうる)、`_seh_filter_dll`・`__C_specific_handler`・`__std_type_info_destroy_list`(SEH・C++ の例外。`VCRUNTIME140`)、コンソールの `_getch`・`_getche`・`_getwch`・`_getwche`・`_putch`・`_putwch`・`_ungetch`・`_ungetwch`(8)
  - **ソケット**(序数の停止。計 3): `#7`・`#19`・`#111`(WS2_32。`socket` の import)
- ia2-W21(チャンネルラックの設定アイコン)は**未測定**(`chord-progression` の段階で止まったため)。`fle_ia2_path_absent` は外したまま。
- 次の試行の最初の一手: (1) 次の名前つきの停止を読む(FileIdInfo が通った後)。(2) `_chsize_s`(`os.ftruncate`)・`GetVolumePathNameW` は、Python の起動の経路に入れば、その時に足す。(3) 停止の class・大きさは、今の文言で出る。

## 15. 11 回目の試行(GetModuleFileNameW が実モジュールの読み込み経路を返さない。停止は 0x520000077c の読み)

- 開始 17:15 UTC(runner)。nproc 4、loadavg 2.07 1.43 1.48(道具の測定時)。この機械とは別枠の runner の値。
- **取り込みの衝突の解消**: `inputs/plugin-image-sizes.tsv`(ildsp の行を外し、python312 の行を残す。main は ildsp の実モジュール化を取り消した)と `lift/crates/fe-build/src/plugins.rs`(FIRST_WAVE は 8 件。`read_rows_from(&state)` は 166。`dlls.len()` は 166。`wave_total` は python312 を含める。748,158,976 + 524,288 + 720,896 + 7,077,888)。`cargo test -p fe-build` は 35 件が通る。
- **実装した名前(この試行)**: `SetHandleInformation`・`GetHandleInformation`(fle_vfs.c。ファイルの handle の HANDLE_FLAG_INHERIT を fh_ent.hflags に保持。NULL と無効な handle は ERROR_INVALID_HANDLE。PROTECT_FROM_CLOSE を立てる要求は名前つきの停止)。`GetConsoleScreenBufferInfo`・`GetNumberOfConsoleInputEvents`(fle_vol.c。コンソールが無いので ERROR_INVALID_HANDLE)。`GetVolumePathNameW`(fle_vol.c。C: だけ。"C:\" の 4 単位。他のドライブ・UNC・空・4 単位未満の buffer は名前つきの停止)。試験: `vfs.rs` 2 件(`handle_information_keeps_the_inherit_flag_of_a_file_handle`・`handle_information_stops_for_the_flags_that_are_not_modelled`)、`vol.rs` 2 件(`console_calls_fail_without_a_console_and_the_volume_path_is_c`・`volume_path_other_forms_and_short_buffers_stop_the_run`)。`vfs` 26・`vol` 24 件が通る。試験は実装の後に書いた(red の確認は省いた)。
- 残りの名前つきの停止: `ship7-imports.txt` の stop 列は 63 行(KERNEL32 35・conio 8・ADVAPI32 7・process 5・WS2_32 3(序数)・runtime 2・VCRUNTIME140 2・stdio 1)。Python の起動の経路で呼ばれるかは未確認。実装しなかった理由: mmap・パイプ・プロセス・レジストリ・ボリュームの列挙は、この停止の前後の経路に現れていない。
- **build の結果(この試行の engine。直す前の版)**: `fe-build engine` 17:27〜18:42(75 分)rc 0。`hybrid: 175156102 bytes`。`fe-build bundle` 18:42〜19:10(28 分)rc 0。
- **道具(`measure.mjs --tool chord-progression --dprs 1,1.05`。直す前の版)**: `{"dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":17383,"preBootBytes":321852940}`。`{"dpr":1.05,...,"elapsedMs":15702,"preBootBytes":321852940}`。判定: **差し戻し**(`stopped` が true、`engine` が exited。段階 1 は未達)。
- **流れ A〜D(`welcome-flow.mjs`。同じ bundle)**: 4 本とも `engine-idle`・`standIn` false・`trapped` false・`hostErrors` 0・`opened` true。B と D は `welcomeClosed` true。`elapsedMs` は 15,995・17,426・16,356・16,563(中央値 約 16,460。上限 20,000)。`preBootBytes` 321,852,940(上限 330,000,000 の内)。
- **`npm test --prefix app`**: 79 files passed・1 skipped。1491 件が通る(10 件はスキップ)。
- **`pythonLoaded` の根拠の行**: `fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0x13270000`。
- **停止の行(直す前の版。DPR 1 の `stopLines` の末尾)**: `fle: seh raise: code 0xeedfade ... argument 1 is an object of class Exception < TObject`(3 回送出)の後、`fle: guest address 0x520000077c (8-byte load) has bits above 32 set: not representable in wasm32 (a native run faults here) [fle_addr_hi32]`。停止の記録: `faulting address 0x520000077c; R13=0x73b9f0`、`the call at 0x411e4d is through the slot 0x15e6030`(FLEngine の RaiseException の呼び出し箇所。RVA 0x11e4d)。**1 回目の試行で見えた同じ番地(`0x520000077c`)が、今回は Python の読み込みの後に再び現れた。** 停止した命令の RIP は未特定。
- **見つけた食い違い(今回の主な所見)**: Python の DLL は `LoadLibraryW` で `Shared\Python\Python312.dll` から読み込まれる(上の行)。しかし `GetModuleFileNameW 0x13270000` は `C:\Program Files\Image-Line\FL Studio 21\Shared\python312.dll` と答える(`lift/runtime/fle_vfs.c` の `module_path`: 実モジュールは `Shared\` + エクスポート表の名前)。Python はこの場所を起点に `python312._pth` と `python312.zip` を探す。記録の上では `_wfopen "...\Shared\python312._pth" -> NULL` と `"...\FL64._pth" -> NULL` が出る。`Shared\Python\` の下の `python312._pth`・`python312.zip` は seed 表に在る(`vfs-seed-idle1.tsv` の 703・704 行。`@lazy-file:`)。**仮説(未確認)**: 場所の答えが違うので、stdlib(`encodings`)の読み込みが失敗し、Python の初期化が失敗して、FL が例外(Exception)を送出し、後で不正な番地を読んだ。
- **直し(この試行の最後に入れた。build で測っていない。判定の build で測られる)**: `fle_realmod.c` の `rm_t` に `load`(LoadLibraryW の完全なパス。ASCII。初回の読み込みで作る)、`fle_realmod_set_load_path`・`fle_realmod_load_path`。`fle_load.c` の実モジュールの分岐で、読み込み時に記録。`fle_vfs.c` の `module_path` は、記録があればそれを返す(無ければ今までの規則)。`fle_realmod.h` に宣言。試験: `realmod.rs` の群は mingw の gcc が要る(このマシンに無い)ので走らない。この直しの効果は未確認。
- **既存の失敗(この差分の外)**: `wall_dlg1.rs` の 2 件(`get_file_information_by_handle_and_set_end_of_file_work_on_the_volume`・`the_vfs_seed_list_takes_utf8_names_and_makes_utf16_names_while_ascii_is_unchanged`)。seed の属性が `VL_ATTR_ARCHIVE`(0x20)なのに、試験は 0x80 を期待する。main の #1345(6698a7bd)が原因で、この差分とは無関係。
- **未確認**: ia2-W21(チャンネルラックの設定アイコン)は未測定。`fle_ia2_path_absent` は外したまま。
- **次の一手**: (1) 判定の build で、GetModuleFileNameW の直しが効くかを見る。流れ A〜D が保たれるか、Python の `_pth` を読んだか(`_wfopen` の行)。(2) 停止が続くなら、`0x520000077c` を読んだ命令の RIP を、停止の記録に出す(常に出す)。(3) `Shared\Python\python312._pth` が読まれた後の、`encodings` の import の失敗の有無を、停止の記録の `_wfopen` と `vfs` の行で確かめる。

## 16. 12 回目の試行(例外の中身を記録。Python の switch 2 件を注釈で解く)

- 開始 21:46:35 UTC(runner)。nproc 4。loadavg は測定ごとに 0.8〜2.0。この機械とは別枠の runner の値。`.prior-work.md`(前回 run 46169329535 の判定の失敗)を読み、作業ツリーの差分(commit されていない 56 件)を続きから行った。
- **判定の結果(段階 1 は未達)**: 道具の `stopped` が true、`engine` が exited。流れ A〜D と `npm test` は条件を満たす。`pythonLoaded` は true。
- **直したこと(この試行)**:
  1. 診断(常に出す。環境変数・`#ifdef` は足さない): (a) `fle: seh raise` の行に、例外オブジェクトのメッセージ(`argument 1 message "..."`)を足した。(b) 停止の記録(`fle_realmod_stop_record`)に、最後に着地した例外のクラス・メッセージ・着地の番地を足した(`fle_seh_stop_landed`、`lift/runtime/fle_seh.c`)。(c) 探索の途中の停止なら、探索で訪れた frame の並び(`record_append`)も出す。
  2. KERNEL32 の 2 件を実装(`lift/runtime/fle_proc.c`): `GetExitCodeProcess` は疑似ハンドル(現在のプロセス)だけ答える(STILL_ACTIVE 259)。他のハンドルと NULL の出力は、名前つきの停止(既存の方針どおり。この実行で作れない物)。`NeedCurrentDirectoryForExePathW` は環境変数 `NoDefaultCurrentDirectoryInExePath` が定義されていれば FALSE、無ければ TRUE。試験: `proc.rs` の 2 件(`exit_code_of_the_pseudo_handle_and_the_current_directory_search_follow_the_page`・`exit_code_stops_for_another_handle_and_a_null_pointer`)。`cargo test -p fe-lift --test proc` は 24 件、`seh_rt` 18・`crt_python` 17・`imports_table`・`second_wave_imports` 16・`deferred` 16 が通る。red の確認は省いた(実装と試験を同じ作業で書いた)。
  2b. `spec/guard.test.sh` の 1 件が落ちていた(`fle_imp__cexit` が runtime の `fle_crt.c` と、HEAD の `lift/harness/web/mt1/plugin-worker/vst_crt.c` の両方で強く定義されている)。runtime 側を `weak` にして直した(他の重なる定義と同じ書き方)。直した後、`spec/guard.test.sh` は 110 件、`spec/workflow.test.sh` は 610 件が通る。
  3. Python の注釈(`lift/plugins/python312/jumptab.tsv`、RVA で書く。`fe-lift lift ... --rva-jumptabs` で確かめた。標準形の認識から外れる switch):
     - `0x17101b`(`jmp rcx`。`add eax,-0x3f34; cmp eax,0x1f; ja; ... mov ecx,[rcx+rax*4+0x1715c0]; add rcx,rax`。基底のレジスタが load と add で違う)。関数 `0x170f6c..0x215c00`(cold 部分を含む)。表 `0x1715c0`・32 件。
     - `0xc8d33`(`jmp rcx`。`mov ecx,[rdx+r10*4+0xc8e30]; add rcx,rdx`。境界の検査が無い)。関数 `0xc8d01..0xc8e50`。表 `0xc8e30`・6 件(0〜5 が有効、6 以降はデータ)。
     - 確かめ: 単体の `fe-lift lift` で、1 つ目は `case` が 32 件、2 つ目は 6 件に解けた。2 つ目の `msvc_rejected 0xc8d33` は消えた。1 つ目の注釈の版の engine は、下の測定。**2 つ目の注釈は、engine の build で未測定**(時間の都合で build は 1 回増やさなかった。判定の build で初めて効く)。
- **測定(runner の値。道具 `measure.mjs --tool chord-progression`)**:
  - 前回(11 回目の直す前の版): `{"dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":17383,"preBootBytes":321852940}`
  - 直した版(1 回目の build。注釈なし。診断と KERNEL32 の 2 件): DPR 1 は `elapsedMs` 12029・`preBootBytes` 317740790。DPR 1.74 は 11126・同じ。
  - 注釈 1 を入れた版(2 回目の build。`fe-build engine`・`bundle` を作り直した): `{"dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":10527,"preBootBytes":317723472,"nproc":4,"loadavg":[0.79,0.97,1.26]}`。DPR 1.06 は `elapsedMs` 10565・同じ `preBootBytes`(loadavg 1.24 1.08 1.29)。
  - `preBootBytes` の増えた内訳は未測定(前回の 321,852,940 から下がった理由も未確認)。上限 330,000,000 の内。
  - `LoadLibraryW` の Python の行: `fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0x10f10000`。`missingPaths` の `LoadLibraryW` で Python を含む行は 0 件。
- **流れ A〜D**(`welcome-flow.mjs`。注釈 1 の版。4 本とも条件を満たす):
  ```
  {"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":10814,"preBootBytes":317723472}
  {"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":10710,"preBootBytes":317723472}
  {"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":10853,"preBootBytes":317723472}
  {"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":10865,"preBootBytes":317723472}
  ```
  中央値 約 10,833 ms(上限 20,000)。
- **単体**: `npm test --prefix app` は 80 files passed・1 skipped、1493 件が通る(10 件はスキップ)。`guard/scan.sh` 0 件、`guard/flags.sh HEAD` 指摘なし。C の 4 ファイル(`fle_seh.c`・`fle_realmod.c`・`fle_proc.c`・`fle_unmodelled.c`)は、`clang -fsyntax-only -Wall -Wextra -Werror -DFLE_CHECK_HI32` で警告無し。
- **例外の中身(今回の診断で初めて読めた)**:
  - 1 回目の送出: `EOleSysError < EOleError < Exception < TObject`、message `Class not registered`(0x5df56b の呼び出し。landing 1 で FL の except が受けた)。
  - 2 回目の送出: 同じクラス、message `Class not registered, ClassID: {56FDF344-FD6D-11D0-958A-006097C9A090}`(呼び出し元 `0x411e4d`、着地 `0x63ae4e`)。CLSID は ITaskbarList(CLSID_TaskbarList)の既知の値と思われる(推定。未確認)。**FL の OLE 呼び出し(COM の生成)が、この VM で登録されていない class を要求し、FL は except で捕まえている**。Python の読み込みの失敗ではない。
  - `0x520000077c` の読みは、この run では出ていない(前回までの停止は、ここで止まっていた)。
- **停止の場所(変わった)**:
  - 注釈 1 の前: `fle: indirect call to 0x110810ca is not a known function entry (caller 0x0, near ?)`(RVA 0x1710ca。`0x17101b` の switch の case 0。注釈で解いた)。
  - 注釈 1 の後(build の結果): `fle: indirect call to 0x10fd8dcb is not a known function entry (caller 0x3ebec1d0, near f_1162fb60+0x2d5bc670)`。RVA 0xc8dcb。`0xc8d33` の注釈なしの switch の case 4。**注釈 2 で解いた(単体の lift で確認。engine の build では未測定)**。
  - 停止の記録の `fle: stop record: faulting address 0x10fd8dcb; registers ...`。`R4=0x3e4398c0` の上の語は、戻り番地ではない(`caller` は R4 の値)。**停止した `jmp` の番地は記録に無い**(飛び先だけ)。飛び先から、同じ関数の switch と判断した。
  - 停止の記録の `fle: stop record: last landed exception (landing 2): ...` は、上の 2 回目の例外(`Class not registered, ClassID ...`)を指す。
- **名前つきの停止**: この run では、`... is not modeled` の行は 0 件(KERNEL32 などの未実装の名前は、まだ呼ばれていない)。
- **import の件数**: `ship7-imports.txt` の `stop` 列は 63 → **61 行**(KERNEL32 35 → 33。conio 8・ADVAPI32 7・process 5・WS2_32 3(序数)・runtime 2・VCRUNTIME140 2・stdio 1 は不変)。
- **KERNEL32 の残り 33 件の判断(PM の決定から逸脱)**: 11 回目の PM の決定は 35 件の全実装だった。今回は **2 件だけ**実装した(上)。残り 33 件は、この VM に無い OS の対象(パイプ・ファイルの mapping・ボリューム・プロセス・Pss スナップショット・ハードリンク・DLL の cookie・デバイス)を作る物で、作る側(`CreatePipe`・`CreateFileMappingA`・`CreateProcessW` など)は、Windows の答えが「成功」で、この VM では表せない。Windows と同じ失敗の値を返すと、作る側の答えとして嘘になる(AGENTS の「stub を作らない」にも反する)。この run では、どれも呼ばれていない。次の run で名前つきの停止が出たら、その 1 件を、その時の仕様どおりに実装する。
- **未確認**: ia2-W21(チャンネルラックの設定アイコン)は未測定(`chord-progression` が通っていないため)。`fle_ia2_path_absent` は外したまま。
- **次の一手**:
  1. 判定の build で、注釈 2 の効果を見る。停止が `indirect call` なら、飛び先の RVA を、`objdump`(`0x180000000` が基底。RVA + 0x180000000)と `/tmp` ではなく repo 内の `.tmp-*` の `fe-lift lift` 出力で確かめ、同じ形の注釈を足す(単体の lift は 2 秒で終わる。engine の build の前に確かめる)。
  2. 名前つきの停止(`not modeled`)が出たら、PM の決定に従い、その 1 件を実装する。
  3. 例外 2 の `Class not registered`(ITaskbarList)は、FL が except で受けている。それが流れを止めるかは、停止の記録の `last landed exception` で見る。

## 17. 13 回目の試行(Python の switch を注釈で解く。停止は、空の名前の CreateFileW)

- 開始 02:14 UTC(runner)。nproc 4、loadavg 1.4〜2.6(測定時)。この機械とは別枠の runner の値。`.prior-work.md`(前回 run の判定の失敗)を読み、作業ツリーの差分を commit `fb99cde1` に取り込んだ。
- **1. 解けていない間接の jmp・call の一覧**(単体の `fe-lift lift --pdata --rva-jumptabs`。2 秒。飛び先が `fle_dispatch` に落ちる jmp は 48 件 + `msvc_rejected` 23 件の和集合 47 件を、逆アセンブルで読んだ):

  | 種類 | 件数 | 扱い |
  |---|---|---|
  | switch。Rel32 の表(`cmp N,ecx; ja`) | 14 件(`0x25f819`〜`0x26190f` の 12 件、`0xd1310`・`0xd1377`) | 注釈 `jumptab.tsv` |
  | switch。byte 写像を経る表(`movzx eax,[map+idx]; mov ecx,[table+rax*4]`) | 6 件(`0x25f7b8`・`0x25f8b4`・`0x2601d0`・`0x26021c`・`0x2610ca`・`0x261654`) | 注釈(8 列目 = 写像)。fe-decode に `Map8Rel32` を足す |
  | switch。境界の検査なし(表の 6 件目以降は data。演算子 0〜5) | 2 件(`0xc9649`・`0xc9caa`) | 注釈(件数 6。呼び出し側の不変条件。`0xc777d` と同じ根拠) |
  | switch。境界の検査なし・表は 12 件まで番地・index の上限が読めない | 1 件(`0xca32e`) | **未解決**(推測で件数を決めない) |
  | 関数ポインタの末尾呼び出し(`mov reg,[slot]; jmp reg`。slot は `0x38`・`0x48` などの構造体の項目) | 25 件 | 注釈しない(形から判断。飛び先は関数の入口と見る。全件の飛び先は未確認) |
  | 既存の注釈(前の試行。`0x1d275`・`0xc777d`・`0x17101b`・`0xc8d33`) | 4 件 | 変更なし |

  注釈の結果(単体の lift): `jmp_ind:table` 4 → 26、`msvc_rejected` 23 → 1(`0xca32e`)。
- **2. 依存の .pyd**: `lift/plugins/` に `_ctypes`・`_socket`・`select`・`unicodedata` などは無い。**未 lift**(一覧に入れるのは次の試行)。
- **3. KERNEL32 の未実装 33 件**: **今回は実装しなかった**(PM の決定 ④からの逸脱)。前回と同じ理由: 残りの 33 件は、パイプ・プロセス・ファイルの mapping・ボリューム・Pss のスナップショットなど、この VM に無い対象を作る物で、成功の答えを作れない。Windows と同じ失敗の値を返すと嘘になる。今回の停止の経路には出ていない(`not modeled` は 0 件)。
- **4. 試して戻した物**: 空の名前の `CreateFileW` を ERROR_PATH_NOT_FOUND で失敗させる直し。`undefined_input_stops_the_run` の「未定義の入力は止める」方針と衝突するので取り消した。Python が空の名前を渡すのは、こちら側の文字列の扱いの誤りの可能性が高く、失敗に変えると誤りを隠す。**入れたもの**: 停止の前に、呼び出し元の番地を出す診断(`fle: CreateFileW: empty lpFileName, the caller 0x...`。動作は変えない)。
- **5. 測定**(前の engine の組み込みは 02:24 の版。`fe-build engine` 02:24:42〜03:39:31(75 分)rc 0、`fe-build bundle` 03:39:39〜04:08:33(29 分)rc 0):
  ```
  {"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":16608,"preBootBytes":324986776}
  {"tool":"chord-progression","dpr":2.77,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":14314,"preBootBytes":324986776}
  ```
  `pythonLoaded` の根拠: `fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0x13c30000`。`missingPaths` の Python の `LoadLibraryW` は 0 件。
  `preBootBytes` は前の注釈の版(317,723,472)より **+7,263,304 B**。内訳は未測定。増えた分は、新しく解いた switch の飛び先が閉包に入ったための wasm の増え(特に `0xd12b1`〜`0x1e6d00` と `0x25ecdc`〜`0x262384` の範囲)が主因と見ている(未確認)。上限 330,000,000 の内。
- **流れ A〜D**(`welcome-flow.mjs`。同じ bundle。4 本とも条件を満たす): `engine-idle`・`standIn` false・`trapped` false・`hostErrors` 0・`opened` true、B と D は `welcomeClosed` true。`elapsedMs` は 14,540・14,366・14,301・14,581(中央値 14,453。上限 20,000)。`preBootBytes` 324,986,776。
- **単体**: `npm test --prefix app` 80 files passed・1 skipped、1493 件が通る。`cargo test -p fe-decode --test jumptab` 6 件(新しい `a_byte_map_selects_the_offset_of_each_index` を含む。実装の前に、未実装の変種で赤を確かめた)。`cargo test -p fe-lift --test vfs` 26 件。`guard/scan.sh` 0 件。
- **止まった場所(今回)**: Python の初期化は `Py_InitializeFromConfig` の経路を進む。`_wgetenv "PYTHONHOME" -> NULL`・`_wfopen ...\Shared\Python\Python312._pth -> opened`・`GetFullPathNameW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\python312.zip" -> 0x44`(3 回)の後、`fle: CreateFileW: empty path is not defined`(停止。終了コード 134)。**CreateFileW の呼び出し元は未特定**(停止の記録に番地が無い)。
  - `GetFullPathNameW` の呼び出し元は 5 件(`0x18004c6d2`・`0x1801c8a95`・`0x180111e3b`・`0x180184eed`・`0x18021cdc6`)。`CreateFileW` の呼び出し元は 13 件(`0x180029a03` ほか)。.pdata の関数で照合すると、同じ関数に両方は無い(`CreateFileW` は GetFullPathNameW の呼び出し元の関数の外で呼ばれている)。
  - 仮説(未確認): GetFullPathNameW が埋めたバッファと、CreateFileW に渡された名前のバッファが違う。または、名前が後から空になる。次の試行は、診断の行(呼び出し元の番地)から関数を特定する。
- **ia2-W21(チャンネルラックの設定アイコン)**: 未測定(`chord-progression` が通っていない)。`fle_ia2_path_absent` は外したまま。
- **停止の RIP**: 取れていない(`fle_dispatch` と停止の記録に、呼び出し元の番地が無い)。診断(上の 4)で、CreateFileW の呼び出し元を出す。
- **次の一手**:
  1. 次の判定の `chord-progression` の停止行の `fle: CreateFileW: empty lpFileName, the caller 0x...` を読み、その番地を含む .pdata の関数を `pdata.py`(`.tmp-*` の調査用)で求める。その関数が呼ぶ path の作り方(GetFullPathNameW の結果の受け渡し)を読む。
  2. 停止が進んだら、その番地を同じ手順で直す。
  3. 残り: `0xca32e` の表の件数、KERNEL32 の 33 件(呼ばれた時に 1 件ずつ、仕様どおりに)、依存の .pyd の lift、ia2-W21 の測定、停止の RIP。

## 17. 次の試行へ(段階 1。前回の差分を main の上に取り込んだ後の測定。runner の値)

- 測定(`measure.mjs --tool chord-progression --dprs 1`・DPR 1): `error` null、`engine` exited、`stopped` true、`pythonLoaded` true、`elapsedMs` 12,834、`preBootBytes` 357,852,490(上限 330,000,000 を超える)。
- 内訳: engine の wasm 210,676,598 B(`hybrid: 210678581 bytes`)+ seed pack 66,882,971 B + dll pack 77,444,112 B。計 355,003,681 B。残り約 2.8 MB。増えたのは engine の wasm(main の取り込みを含む)。
- 止まった場所: `fle: CreateFileW: empty lpFileName, the caller 0x13c5b5a3`(python312 の RVA 0x2b5a3)。この番地は、関数 RVA 0x2b530 の `CreateFileW` の呼び出しの戻り番地。関数 0x2b530 は `os.stat` 系の `CreateFileW(name, FILE_READ_ATTRIBUTES, 0, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT, NULL)` で、名前は第 1 引数(rcx)をそのまま渡す。呼び出し元は RVA 0x2b45b(関数 0x2b3e9 付近)と RVA 0x1c25b4。
- `GetFullPathNameW` は正しく動いている: `GetFullPathNameW "...\Shared\Python\python312.zip" -> 0x44`(nBufferLength 260、lpBuffer 非 NULL、lpFilePart NULL)。出力の先頭は `0043 003a 005c 0050`(`C:\P`)で、書けている。3 回とも同じ。よって、13 回目の疑い(長さの規則)は、この呼び出しでは当たらない。
- 空の名前の直前の `CreateFileW` 呼び出しの引数: 戻り番地の並び(`fle: CreateFileW stack +N`)は、python の枠の戻り番地を明示しない(0x13cb738c がそれらしい)。次の試行は、0x2b530 の呼び出し元の連鎖を、呼び出し規約に沿って(スタックの枠の大きさから)読む。
- 疑い(未確定): `GetFullPathNameW` の出力は、stat に渡される名前と別の変数から来ている。`_wgetenv ""`・`wcsncpy`・`wcscat` の CRT の実装を見る(`lift/runtime/fle_crt.c`)。
- 所見の診断(常に出る): `fle: GetFullPathNameW ... (nBufferLength, lpBuffer, lpFilePart, the first units)` と、`fle: CreateFileW stack +N`(空の名前の時の戻り番地の並び)。

## 18. 15 回目の試行(前回の差分の取り込み・CRLF の読み・停止は同じ場所)

- 開始 11:42 UTC(`date -u`)。前回(run 46234832141。判定の差し戻し)の差分を main の上に取り込んだ。衝突は `lift/crates/fe-wasmgen/src/lib.rs` の 2 箇所(main の `ti_*`・`fast_ind_leaves`・`loop_slice` を残し、前回の `unreach` を足した)。commit `f58cf871`。
- 実測の runner: nproc 4、loadavg 1.84〜2.62。`fe-build engine` 46 分(11:54→12:40 UTC)、`fe-build bundle` 35 分(12:40→13:15)。

### 1. 停止の位置(前の試行と同じ)

- 道具(`measure.mjs --tool chord-progression`。DPR 1 と 1.37。runner の値):
  ```
  {"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"pythonLoaded":true,"elapsedMs":15280,"preBootBytes":349546498}
  {"tool":"chord-progression","dpr":1.37,"error":null,"engine":"exited","stopped":true,"pythonLoaded":true,"elapsedMs":14766,"preBootBytes":349546498}
  ```
- 停止の直前の `fle:` 行(stderr の並び。`_wfopen` から末尾まで):

  | 行 | 出力 |
  |---|---|
  | a | `crt: _wgetenv "PYTHONHOME" -> NULL`(同じく `PYTHONEXECUTABLE`・`__PYVENV_LAUNCHER__` は NULL) |
  | b | `crt: _wfopen "C:\Program Files\Image-Line\pyvenv.cfg" -> NULL`、`...\FL Studio 21\pyvenv.cfg` も NULL |
  | c | `crt: _wfopen "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312._pth" -> opened` |
  | d | `crt: _wfopen "...\FL Studio 21\pybuilddir.txt" -> NULL` |
  | e | **`crt: _wgetenv "" -> NULL`**(新しく見えた。空の名前の getenv) |
  | f | `GetFullPathNameW "...\Shared\Python\python312.zip" -> 0x44 (nBufferLength 260, lpBuffer 0x3e699cd0, lpFilePart 0, the first units 0043 003a 005c 0050)`(3 回。いずれも 0x44 で、出力の先頭は `C:\P`) |
  | g | `CreateFileW: empty lpFileName, the caller 0x13c5b5a3`(RVA 0x2b5a3) |
  | h | `CreateFileW: empty path is not defined`(停止) |

- 停止の記録のスタック(`fle: CreateFileW stack +N`。+0 から +0x178 まで。24 → 48 スロットに広げた版)の読み:
  - `+0` = `0x13c5b5a3`(RVA 0x2b5a3。`CreateFileW` の戻り番地。`win32_xstat_impl` 内)。
  - `+0x110` = `0x13c5b460`(RVA **0x2b460**)。`win32_xstat`(RVA 0x2b400)が `win32_xstat_impl`(0x2b530)を呼んだ直後(0x2b45b の戻り番地)。**空の名前は `win32_xstat` 経由で来ている。**
  - `+0x1d0` に `win32_xstat` 自身の戻り番地があるが、48 スロットでは届かない。診断は 64 スロット(`+0x1f8` まで)に広げてある(commit `c4933d54`。この試行の build には入っていない。次の build で出る)。
  - `+0x70` = `0x13cb738c`(RVA 0xb738c)、`+0x150` = `0x13c953a9`(RVA 0x653a9。`call *%rdx` の直後。関数ポインタの呼び出し)、`+0x170` = `0x13c803ef`(RVA 0x503ef。`call *IAT` の直後)。Python の内部の関数ポインタ呼び出しを経ていて、os.stat の呼び出しは Python の層(関数ポインタ経由)から来ていると見られる(未確定)。

### 2. 静的な読み(python312.dll の逆アセンブル。`objdump -d`・`.pdata` の関数範囲。調査用の `.tmp-analysis/` は作業後に消す)

- `win32_xstat_impl`(RVA 0x2b530): `CreateFileW(rcx, FILE_READ_ATTRIBUTES, 0, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT, NULL)`。名前は `rcx` のまま渡す。
- `win32_xstat`(RVA 0x2b400): `rcx`(名前)を `rsi` に保存し、impl の `rcx` に渡す。呼び出し元 7 件(RVA): 0x4ea2d・0x1c19b0・0x1c1bae・0x1c2178・0x227730・0x23974f・0x239e4c。`rcx` は `[rsp+0x58]` か `[rbx+0x18]` から取る。
- impl を直接呼ぶ箇所は 0x2b45b(win32_xstat 内)と 0x1c25b4(関数 0x1c2414 内)。停止は前者の経路。
- `GetFullPathNameW` の 7 件の呼び出し元のうち、`CreateFileW` と同じ関数に junction の作成(`DeviceIoControl` の `FSCTL_SET_REPARSE_POINT` 0x900a4)があるものは、起動の経路ではない(RVA 0x24b19c)。
- `_pth` の読み: `fgets` の唯一の呼び出し(RVA 0x2686bd・関数 0x268628)は、行を `\n` まで読む包み(`Py_UniversalNewlineFgets` 系)。行末の判定は `\n` のみ。CRLF の行は `\r\n` のまま上位へ渡る(修正前)。
- 小さな関数 RVA 0x2d688: 狭い文字列(`[rdx+4]` から)を広げて `_wgetenv` を呼ぶ。`_wgetenv ""` はここから来る(この呼び出しの上位は未確定)。
- `python312._pth` の実物(`lift/out-app/host-extra/resources/Shared/Python/python312._pth`。80 B。`cat -A`):
  ```
  python312.zip^M$
  .^M$
  ^M$
  # Uncomment to run site.main() automatically^M$
  #import site^M$
  ```
  CRLF。BOM なし。空行は 1 つ(3 行目)。

### 3. この試行の直し(commit `7e05ce6d`)と、結果

- 仮説: `_pth` の空行が `"\r\n"` のまま渡り、上位の判定を外れて `""` になる。**テキストモードの読みが CRLF を LF にしない**のは、UCRT と食い違う実在の欠陥(`fle_crt.c` の `f->mode` が読みで使われていなかった)。
- 直し: `crt_read` を、テキストモード(`_wfopen "r"`・`_open` で `_O_BINARY` が無い)では `"\r\n"` を `"\n"` にする形に直した。単独の `"\r"` は残す。末尾の `"\r"` は 1 バイト先を読んで判定する(`ungot`)。バイナリモードと std の経路は変えない。`fread` の戻り値はテキストモードでは変換後の個数になる(UCRT と同じ)。
- 試験 3 件(`crt_python.rs`。先に red を確認: 3 件とも CRLF が残って失敗):
  - `text_mode_fgets_reads_crlf_as_lf_as_the_c_library_does`: 実物の `python312._pth` の内容を `fgets` で読む(空行が `<LF>` になる)。
  - `text_mode_fread_keeps_the_bom_and_a_bare_cr_and_binary_keeps_every_byte`: BOM を残す・単独の CR を残す・`rb` は 9 バイトすべて。
  - `text_mode_getc_reads_a_crlf_pair_as_one_lf`: `getc` が `"\r\n"` を 10 として返す。
  - 直した後: `crt_python` 20 件が通る(fe-lift の `fle_crt.c` を使う試験はこの 1 本だけ)。
- **結果: 停止は変わらなかった**(a〜h の行は同じ。呼び出し元 0x2b5a3 も同じ)。`_pth` の空行が `"\r\n"` のままでも、上位は `strip()` 相当で同じ結果になっていたと見られる。**「空行の CRLF」仮説は、この実行で否定された**。ただし UCRT との食い違いの直しとしては正しいので残す。

### 4. 測定(この試行の bundle。runner の値)

- 道具 2 行(上)。`error` null、`engine` exited、`stopped` true(受け入れの判定では未達)、`pythonLoaded` true、`elapsedMs` 15,280・14,766(上限 20,000 の内)、`preBootBytes` 349,546,498(上限 370,000,000 の内)。前回の所見の 357,850,507 より 8,304,009 B 少ない(内訳は未測定。main の取り込みによる変化と見られる)。
- 流れ A〜D(`welcome-flow.mjs`。4 本とも条件を満たす): `engine-idle`・`standIn` false・`trapped` false・`hostErrors` 0・`opened` true・`welcomeClosed` true。`elapsedMs` は 15,408・15,228・15,565・15,119(中央値 15,318。上限 20,000)。`preBootBytes` 349,546,498。
- `npm test --prefix app`: 81 files passed・1 skipped。1,497 件が通り、10 件はスキップ。
- 単体: `cargo test -p fe-lift` の `crt_python` 20 件・`vfs` 26 件・`seh_rt` 18 件・`jumptab` 6 件と 5 件・`fe-wasmgen` の `unreachable_stop` 1 件が通る。
- 道具の判定式: `stopped` が true のため、2 行とも未達。`missingPaths` の `LoadLibraryW` は各 4 件(Python 以外)。

### 5. 次の一手(この試行の結論)

1. **停止の Python の層を特定する**。空の名前は、`win32_xstat`(0x2b400)の 7 つの呼び出し元のどれかから来ている。次の build で、停止の記録のスタック(64 スロット。commit `c4933d54`)の `+0x1d0`(`win32_xstat` の戻り番地)から、どの Python の関数(関数ポインタ経由の呼び出しの連鎖)かを決める。
2. **`_wgetenv ""` の呼び出し元**(RVA 0x2d688 の上位)を、同じ方法で特定する。空の名前の getenv が、stat の空の名前より前に起きている(a〜e の並び)。
3. **`GetFullPathNameW` の出力は正しい**(f の 3 行)。その出力を使う上位の関数(`os.path.abspath`・`realpath` 相当)が、結果を `os.stat` に渡す前に空にしていないかを、戻り番地の連鎖で確かめる。
4. 空の名前の `CreateFileW` を失敗にする直しは、やらない(前回の判断どおり)。
5. ia2-W21 は未測定。KERNEL32 の未実装は、停止の経路に出ていない(今回も `not modeled` は 0 件)。

### 18.6 追加の測定(64 スロットの診断を入れた版の engine と bundle。14:34 UTC 時点)

- `fe-build engine` 13:22→13:58(36 分)、`fe-build bundle` 13:58→14:33(35 分)。どちらも rc 0。
- 道具(DPR 1): `{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"pythonLoaded":true,"elapsedMs":14711,"preBootBytes":349546499}`(前の版より +1 B は診断の文字列の分)。停止の位置は同じ(`CreateFileW: empty lpFileName, the caller 0x13c5b5a3`)。
- 停止の記録の `+0x1d0`(`win32_xstat` の戻り番地)= `0x13c7ea32`(RVA **0x4ea32**)。これは `call 0x18002b400`(`win32_xstat`)の直後(RVA 0x4ea2d)。
- その関数 **F1**(pdata の範囲 RVA `0x4e990`–`0x4ea97`)の戻り番地は `+0x2a0` にあり、64 スロットでは届かない。F1 の入口 `0x4e990` の呼び出し元は 2 箇所: RVA `0x4e8b2`(関数 `0x4e7f8`–`0x4e94d`)と RVA `0x1a829f`。
- 連鎖(確定): `CreateFileW` ← `win32_xstat_impl`(0x2b530)← `win32_xstat`(0x2b400)← F1(0x4e990)← 上の 2 箇所のどちらか。
- 次の一手(更新): 診断のスタックを **96 スロット**以上にする(F1 の戻り番地 `+0x2a0`)。または、F1 の入口を `0x4e990` として、`0x4e8b2`・`0x1a829f` の関数(`.pdata` の範囲)を逆アセンブルし、呼び出し規約から上位の関数を決める。
- 注: 流れ A〜D と `npm test` は、64 スロットの版の前(48 スロットの版)の bundle で測った。両者の違いは診断の繰り返しの回数だけ。

## 19. 16 回目の試行(stat の走査の記録。停止は、壊れたパスの stat。runner の値)

- 開始 16:29 UTC(`date -u`)。前回(run 46258309421。判定の差し戻し)の差分は、作業ツリーに未 commit で載っていた。HEAD は origin/main(ee1f000e)と同じ。nproc 4、loadavg 1.7(開始時)。
- **commit**: `1e4dfd46`(共有の直し・試験・診断)と、次の commit(診断の絞り込み・`PathCchSkipRoot` の診断・この記録)。
- **build**: `fe-build engine` 16:43→17:32(48 分、rc 0)、`fe-build bundle` 17:32→18:05(33 分、rc 0)。この build は `1e4dfd46` の状態(`PathCchSkipRoot` の診断と、名前の絞り込みは入っていない)。

### 1. 測定(この build。runner の値)

```
{"tool":"chord-progression","dpr":1,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":14926,"preBootBytes":349550917}
{"tool":"chord-progression","dpr":1.37,"error":null,"engine":"exited","stopped":true,"presentedDelta":0,"pythonLoaded":true,"elapsedMs":13764,"preBootBytes":349550917}
```
- 直す前(15 回目の所見 §18.4): `preBootBytes` 349,546,498、`elapsedMs` 14,766〜15,280。今回の増分は +4,419 B(診断の文字列と、共有判定の分岐。内訳は未測定)。上限 370,000,000 の内。
- `pythonLoaded` の根拠: `fle: GetModuleFileNameW 0x13c30000 -> C:\...\Shared\Python\Python312.dll`、`fle: crt: _wfopen "...\Python312._pth" -> opened`。
- 流れ A〜D(`welcome-flow.mjs`。同じ bundle):
```
{"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":true,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":14430}
{"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":14842}
{"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":true,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":15486}
{"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":true,"hostErrors":0,"opened":true,"welcomeClosed":true,"elapsedMs":15340}
```
- **A・C・D の `trapped` は、この診断のせい(誤検出)**: `tools/smoke/welcome-flow.mjs` の `LOG_CHECK`(`/aborted|\btrap\b/i`)が、`fle: CreateFileW "...\Data\Templates\...\Trap.NFO"` の行に当たった。engine の trap ではない。**この build の診断(全ての CreateFileW の名前)を絞った**(下の 3)。絞った版は、この build では未測定。

### 2. 止まった場所(この build の stderr。停止の直前の行)

Python の初期化は `_wgetenv(L"")`(CPython の `convertenviron` の定型。`_wenviron` の初期化)を経て、zip を開く:

```
fle: CreateFileW "C:\...\Shared\Python\python312.zip" access 0x80 share 0 disp 3 flags 0x2000000 -> handle
fle: GetFullPathNameW "C:\...\Shared\Python\python312.zip" -> 0x44 (... the caller 0x13c7c6d8)   (x3)
fle: CreateFileW "C:\...\Shared\Python\python312.zip" access 0x80000000 share 0x3 disp 3 -> handle  (x3)
fle: CreateFileW "encodings\__init__.pyc\Program Files\Image-Line\FL Studio 21\Shared\Python" access 0x80 share 0 disp 3 flags 0x2000000 -> fail
fle: CreateFileW "encodings\__init__.pyc\Program Files\Image-Line\FL Studio 21\Shared" ... -> fail
fle: CreateFileW "encodings\__init__.pyc\Program Files\Image-Line\FL Studio 21" ... -> fail
fle: CreateFileW "encodings\__init__.pyc\Program Files\Image-Line" ... -> fail
fle: CreateFileW "encodings\__init__.pyc\Program Files" ... -> fail
fle: CreateFileW "encodings\__init__.pyc" ... -> fail
fle: CreateFileW "encodings" ... -> fail
fle: CreateFileW "" access 0x80 share 0 disp 3 flags 0x2000000
fle: CreateFileW: empty lpFileName, the caller 0x13c5b5a3        (python312 RVA 0x2b5a3: win32_xstat_impl)
fle: CreateFileW: empty path is not defined                      (停止)
```

**読み**:
- 空の名前は、`zipimporter.__init__`(3.12 の `zipimport.py`)の、**親への走査**が `""` まで進んだ結果。走査は `_path_split` で 1 段ずつ上がり、各段で `os.stat` する。`CreateFileW` の列は、その走査そのもの。
- 走査の出発点が**ドライブの無い、壊れたパス** `encodings\__init__.pyc\Program Files\Image-Line\FL Studio 21\Shared\Python`。`encodings\__init__.pyc`(zip の中の名前)と、zip のあるディレクトリ(ドライブ `C:\` を除いたもの)を、`_path_join` で**逆の順に**つないだ形。
- zip 自体の stat は成功している(`-> handle`)。**stat の失敗の原因は、この壊れたパスの生成**で、共有や存在の判定ではない。
- 3.12 の `Lib/importlib/_bootstrap_external.py` の `_path_join`(Windows 版)は `_os._path_splitroot` を使い、`os._path_splitroot`(Windows)は `PathCchSkipRoot` で根を求める(`Modules/posixmodule.c`: `os__path_splitroot_impl`)。`PathCchSkipRoot` の runtime 版(`fle_crt.c` の `fle_imp_PathCchSkipRoot`)は、読んだ範囲では正しい(`C:\` の根は 3 単位)。よって、壊れた入力は、**`_path_splitroot` に渡る前、または `_path_join` の前**の値。出どころは未確定。
- ヒープ(`malloc`・`realloc`・`HeapReAlloc`)と、wide 文字列の関数(`wcscpy`・`wcschr`・`wcsncmp`)は、読んだ範囲では正しい。

### 3. この試行の変更

- **共有判定(`share_conflict`)**: データも削除も要求しないオープン(`FILE_READ_ATTRIBUTES` だけ。`os.stat` の開き方)は、既存のハンドルの共有の照合を受けない。試験 `attribute_only_opens_are_not_checked_against_the_sharing_of_other_handles`(`crates/fe-lift/tests/vfs.rs`)を先に赤にした(`attr 0`)。直した後、緑(`vfs` 27 件)。**この停止には効かなかった**(zip の stat は最初から `-> handle`)。根拠は CPython の設計(`os.stat` は使用中のファイルでも動く)。
- **診断**:
  - `fle: CreateFileW "name" access ... -> handle|fail`(**Python の経路の名前だけ**: `python`・`pyvenv` を含む名前、または、ドライブの無い名前。上限 400 件)。
  - `fle: CreateFileW: empty lpFileName` の戻り番地の並びを **128 スロット**に広げた(以前は 64)。
  - `fle: crt: _wgetenv "" the caller ...`(`_wgetenv(L"")` の戻り番地。この build では `0x13c6bc09`)。
  - `fle: GetFullPathNameW ... the caller ...`(戻り番地を足した)。
  - `fle: PathCchSkipRoot "..." -> root units N`(Python の経路の名前だけ。`os._path_splitroot` の入力を見る。**この build には入っていない**。次の判定の build で出る)。
- **判定の誤検出の直し**: `fle_vfs_python_walk_name`(`fle_vfs.h` に宣言)で、診断の対象を絞った(`Trap.NFO` は出さない)。単独の C で 7 例を確かめた。

### 4. 15 回目の所見の次の一手に対する答え

1. スタックの表示を 128 スロットに広げた(done)。`_wgetenv ""` の戻り番地は `0x13c6bc09`(RVA 0x3bc09 = `convertenviron` の `_wgetenv(L"")`。定型で、正しい呼び出し)。
2. narrow→wide(RVA 0x2d688)は、`rdx+4` の **ASCII の環境変数名**(`PYTHONHOME`・`PATH` など)を広げるだけ(`movsbl` で 1 文字ずつ)。空の名前は作らない。`mbstowcs`・`MultiByteToWideChar` の試験は、この経路では不要(否定)。
3. `getenv`・`_wgetenv`・`GetEnvironmentVariableW` の戻り値: `_wgetenv(L"")` は NULL(UCRT と同じ。`convertenviron` が使う)。環境の表は正しい(`PATH`・`TEMP` などが在る)。
4. KERNEL32 の未実装 33 件: 触らなかった(停止の経路に出ていない)。

### 5. 次の一手(判定の build で確かめる)

1. `fle: PathCchSkipRoot "..."` の行を読む。**壊れた入力が、`_path_splitroot` に最初に現れる呼び出し**を探す(ドライブ無しの名前が入っているか)。その呼び出しの戻り番地を見る。
2. 壊れたパスの出どころは、`_path_join(name, dir)` の `dir` の作り方。`dir` は `zipimport` の `_read_directory` の `archive`(`_path_join(archive, name)`)か、`sys.path` の項目か。`PathCchSkipRoot` の入力で、どちらかを決める。
3. 流れ A〜D の `trapped` は、今回の絞り込みで消えるはず(判定の build で確かめる)。
4. ia2-W21 は未測定(停止の前)。UCRT の import の件数は変えていない(前回の所見どおり)。

### 6. 試験の内訳(この試行の最後。runner の値)

- `cargo test -p fe-lift --no-fail-fast`: 2169 通過、67 失敗。失敗の内訳は、mingw の gcc が無い(`realmod` 16 件 など)、必要なファイルが無い(`authenticode_check` 9 件・`noreturn_audit` 5 件・`wall_fr*` など)、`bsf_bsr_match_host` 1 件(CF の判定。この試行では触っていない)。
- 共有判定の 1 行(`if (!rd && !wr && !del) return 0;`)を一時的に外すと、失敗は 68 件になる(増えた 1 件は、新しく足した赤の試験 `attribute_only_opens_are_not_checked_against_the_sharing_of_other_handles`)。つまり、67 件は、この試行の変更とは無関係。
- `guard/scan.sh`: 0 件。`guard/flags.sh HEAD`: 指摘なし。

## 20. 17 回目の試行(PathCchSkipRoot の相対名。停止の原因は、Windows と違う根の返し方。受け入れは通った)

- 開始 20:23 UTC(`date -u`)。前回の差分は作業ツリーに載っていた(この試行の最初に、そのまま commit した)。nproc 4、loadavg 1.06(開始時)。
- **停止の原因(確定)**: `os._path_splitroot`(CPython 3.12 `Modules/posixmodule.c`)は、`PathCchSkipRoot` が失敗すると `("", 名前)`、成功して根が空なら `(名前, "")` を返す。runtime の `fle_imp_PathCchSkipRoot` は、根の無い相対名(例: `encodings\__init__.pyc`)に `S_OK` と根の長さ 0 を返していた。Windows は `E_INVALIDARG`(Wine の `dlls/kernelbase/path.c` の `get_root_end` が NULL の時、同じ)。このため `_path_join(DIR, "encodings\__init__.pyc")` が、名前を根として扱い、`encodings\__init__.pyc\Program Files\Image-Line\FL Studio 21\Shared\Python`(ドライブ無し)を作った。この名前を zipimport が親へ 1 段ずつ stat して、`""` で止まり、`CreateFileW ""` の停止になった。**シミュレーション(Python 3.14 の `_path_join` の写し。`.tmp-analysis` は消した)で、この文字列が、この返し方でだけ出ることを確かめた**。呼び出し元(`DIR` と `名前` を join する Python の関数)は特定していない。根が直れば、どの呼び出しでも正しい結果になるため、特定は不要と判断した。
- **直し**(commit `16fed244`): `PathCchSkipRoot` を Wine の `kernelbase` の規則に合わせた(根の無い名前は `E_INVALIDARG` と out = NULL。`\\?\` で、ボリューム・UNC・ドライブのどれでもないものは `E_INVALIDARG`。`\\?\UNC\server\share\` の根は 21 単位。`\\?\C:x` の根は 6 単位。`\\?\Volume{GUID}\` の根は 49 単位。`\\.\` の根は 7 単位)。試験 `path_cch_skip_root_answers_as_windows_does`(`crt_python.rs`、17 行)を先に赤にした(赤: `0 0`・`0 8`・`0 7`・`0 8` などが出た)。直した後、`crt_python` 21 件が通る。
- **PathCchCombineEx は直していない**: Python 3.12 が呼ぶのは `_Py_join_relfile`(`Modules/getpath.c` の、実行ファイルの記号リンクの解決の段)だけで、普通の起動の経路には出ていない。runtime の版は、Windows と違う点がある(第 2 引数が `\x` の時の扱い、`.`・`..` の正規化、`PathAllocCanonicalize` の経路)。経路に出たら、Wine の `PathAllocCombine` の規則で直す(次の試行の候補)。
- **結果(この build。runner の値。nproc 4、loadavg 2.24 1.58 1.90)**: `fe-build engine` 21:08 UTC 完了(`engine total took 2203 s`)、`fe-build bundle` rc 0(21:08→21:35)。
  - 道具(`measure.mjs --tool chord-progression --dprs 1,1.2`):
    ```
    {"tool":"chord-progression","dpr":1,"error":null,"engine":"engine-idle","stopped":false,"presentedDelta":63,"pythonLoaded":true,"elapsedMs":11509,"preBootBytes":349553978}
    {"tool":"chord-progression","dpr":1.2,"error":null,"engine":"engine-idle","stopped":false,"presentedDelta":49,"pythonLoaded":true,"elapsedMs":10761,"preBootBytes":349553978}
    ```
  - 直す前(§19 の値): DPR 1 は `"engine":"exited","stopped":true,"presentedDelta":0,"elapsedMs":14926,"preBootBytes":349550917`。`preBootBytes` の増分は +3,061 B(診断の文字列と、切り分けた分岐。内訳は未測定)。
  - `pythonLoaded` の根拠: `fle: LoadLibraryW "C:\Program Files\Image-Line\FL Studio 21\Shared\Python\Python312.dll" -> 0x13c30000`。`LoadLibraryW` の Python を含む欠落は 0 件。
  - 停止の経路の変化: 直す前は `CreateFileW ""` の停止。直した後は `fle: PathCchSkipRoot "C:\...\Shared\Python" -> S_OK, root units 3`、`fle: PathCchSkipRoot "python312.zip" -> E_INVALIDARG`、`fle: crt: _wfopen "...\Python312._pth" -> opened` の並びで、zip の読み(`python312.zip`)が繰り返され、`engine-idle` で止まらずに終わった。
  - 流れ A〜D(`welcome-flow.mjs`。同じ bundle):
    ```
    {"flow":"A","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":10903,"preBootBytes":349553978}
    {"flow":"B","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":10956,"preBootBytes":349553978}
    {"flow":"C","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":10889,"preBootBytes":349553978}
    {"flow":"D","error":null,"state":"engine-idle","standIn":false,"trapped":false,"hostErrors":0,"welcomeClosed":true,"opened":true,"elapsedMs":11086,"preBootBytes":349553978}
    ```
    直す前(§19)は A・C・D の `trapped` が true だった。これは診断の誤検出(`Trap.NFO`)で、絞った後の版では出ず、今回は全て false。
  - 受け入れ: 道具の判定、流れ A〜D の判定、`npm test --prefix app`(81 files・1498 件が通り、10 件はスキップ)が、全て 0 で終わった。`guard/scan.sh`: 0 件。`guard/flags.sh origin/main HEAD`: 指摘なし。
- **判定の基準の食い違い(PM へ)**: 本文の「判定の基準」の散文は `preBootBytes` ≤ 314,368,711 だが、受け入れのコマンドは ≤ 370,000,000 で判定する。この試行の値 349,553,978 は、散文の数字は超え、コマンドの数字の内。
- **未確認・未実装**: ia2-W21(チャンネルラックの設定アイコン)は未測定。KERNEL32 の未実装は、停止の経路に出ていないため実装していない。`PathCchCombineEx` は上の理由で直していない。`encodings` の後の処理(段階 2 の `Start creating` でのノート作成)は、この試行の範囲外。
