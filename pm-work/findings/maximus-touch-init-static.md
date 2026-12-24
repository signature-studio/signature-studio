# Maximus_x64.dll の touch 初期化の静的解析（Issue #3114、#3085 の前提）

状態: **根本原因は確定していない**。この作業では実行時の観測（分岐の戻り値・GetLastError）を取っていない。下の事実はすべて、同梱 DLL の逆アセンブルで確かめた静的な事実である。

対象: `lift/out-app/host-extra/resources/Plugins/Fruity/Effects/Maximus/Maximus_x64.dll`（SHA-256 `4524c1bd81b153b312ed10d44ce4eba9646e585d690860744268fcf04e5edfdb`。`ci/extract-dlls.tsv` と一致）。
ImageBase は `0x400000`。VA は RVA + `0x400000` で、AddressOfEntryPoint の RVA `0x4525f0` は VA `0x8525f0`。

## 1. 確認済みの事実

1. **VA 0x411930 は戻り値 0 の保存点（setjmp 型）**。`lea 0x38(%rcx),%rcx; jmp 0x411850` で、0x411850 はレジスタを退避して `eax = 0` で戻る。対になる 0x4118c0 は退避先から復元し、`edx` の値で戻る（longjmp 型）。したがって「0x411930 が 0 を返す」は初回の通常の復帰であり、それ自体は異常ではない。
2. **DllMain（VA 0x8525f0）の流れ**: 0x411930 を呼んで保存し、戻り値 `eax` が 0 なら 0x41c740（DLL_PROCESS_ATTACH の本体）を呼ぶ。0 でなければ保存された結果（`eax <= 1`）を返す。本体の後は 0x411a80 へ進む。0x411a80 は `0x867008` が非 0 のとき 0x4117b0 と 0x4119a0 を実行する。
3. **停止経路（推定）**: 0x411940 は `0x867000` を見て 1 か 2 を `edx` に入れ、0x4118c0 で保存先へ戻る。0x4119a0 は標準出力へ 37 バイトを書いてから、後続の終了処理へ進む。ExitProcess(0) へ至る正確な条件は未確認。
4. **タッチ初期化は VA 0x723920**（呼び出し元は VA 0x724914 のみ）。UTF-16 で格納された名前 `user32`・`GetTouchInputInfo`・`CloseTouchInputHandle`・`RegisterTouchWindow`・`UnregisterTouchWindow`・`IsTouchWindow` を、VA 0x421cf0 で解決する。0x421cf0 は UTF-16 から ANSI へ変換（0x412bc0）してから GetProcAddress（0x421ce0）を呼ぶ。
   - 解決結果は `0x8cf090`（GetTouchInputInfo）・`0x8cf098`（CloseTouchInputHandle）・`0x8cf0a8`（UnregisterTouchWindow）・`0x8cf0b0`（IsTouchWindow）に入る。
   - 4 つのうち 1 つでも 0 なら、`0x8cf0a0`（RegisterTouchWindow）を 0 にする。
   - `ss_rt_proc_lookup` の 4 名の FALSE スタブは、この分岐が見る名前と一致する。
5. **前回の誤り**: 前回の試行は「DLL に `IsTouchWindow` の文字列が無い」と判断した。これは ASCII だけを検索した誤りで、名前は UTF-16 で格納されている。

## 2. 未確定の点

- 4 名のどれかが NULL のとき（スタブ追加前の HEAD）に、VA 0x723890 以降のどこで VA 0x411930 の分岐を経て FinalizeUnits → System._Halt0 → ExitProcess(0) へ進むか。0x723890 の戻り値の扱いと、0x8cf0a0 の参照先を未確認。
- 「IsTouchWindow の追加だけでは FinalizeUnits が残る」という報告と、この分岐の関係。
- 実行時の値（GetProcAddress の戻り値、GetLastError、0x411930 の呼び出し時の状態）の採取は未実施。

## 3. 次の作業

1. 0x723890 と 0x8cf0a0 の参照先を逆アセンブルし、4 名が NULL のとき、どの呼び出しが 0 を返すかを確定する。
2. 実行時の観測は GitHub Actions で行う（L-009）。Win32 呼び出し点（GetFileAttributesW・GetProcAddress・ExitProcess 経路の lift/runtime 側）に一時的な出力を入れ、観測後に削除する。

## 4. ExitProcess(0) への経路の静的確定（Attempt #11）

VA は RVA + `0x400000`。以下は同じ DLL の逆アセンブルで確かめた事実で、実行時の値は未観測である。

1. **DllMain（VA 0x8525f0）**: `0x411930`（setjmp 型）を jmpbuf `[rbp+0x48]` に対して呼ぶ。戻り値 0 なら本体 `0x41c740` を呼び、正常復帰では `0x411a80`（終了処理）を呼ぶ（VA 0x85264f）。戻り値が 1 以上なら終了処理を飛ばして返す（VA 0x852654）。
2. **本体 `0x41c740`**: 引数 `reason`（r9d）が 1 のとき `0x41bfc0` を呼ぶ。その後は reason の値によらず `0x411330`（Delphi の `_Start` 相当）を呼び、第 7 引数 `mode` へ `reason` を渡す（VA 0x41c7d4 の `[rsp+0x30]`）。
3. **`_Start`（`0x411330`）**: `mode` 0/1 では文脈 `0x8c3c80`、`mode` 2 では `0x8c3da8` を `r13` に取る（VA 0x411346・0x411356）。`[文脈+0x0]` へ jmpbuf（rcx）を書く（VA 0x411393）。`[文脈+0x30]` の byte へ `mode+1` を書く（VA 0x4113eb）。DLL_PROCESS_ATTACH（reason 1）では `[0x8c3cb0]` が 2 になる。直線コードで VA 0x411330〜0x411393 に早期 return は無い。
4. **終了処理 `0x411a80`**: `[0x8c3c80]` と `[0x8c3cb0]`（EXE 側の文脈）と `[0x8c3db0]`（mode 2 側の文脈 +0x8）を見る。`0x8c3cb0` が非 0 なら VA 0x411ba8 で `0x411940` へ飛び、jmpbuf（`0x8c3c80`）へ longjmp して DllMain の setjmp に戻る。
5. **ExitProcess へ至る唯一の経路**: VA 0x411bbd で `[0x8c3c80] == 0` のとき、VA 0x411bdd で `ExitProcess([0x867000])`（VA 0x406f70 は IAT へのジャンプ）を呼ぶ。return address は VA 0x411be2 = RVA `0x11be2` で、実測ログ（`returnAddress` RVA 0x11be2）と一致する。`0x411c10`（`_Halt0` 相当）は終了コードを `[0x867000]` に書いてから `0x411a80` を呼ぶ。
6. **帰結**: ExitProcess(0) の観測は、`_Start` の jmpbuf 書き込み（VA 0x411393）が行われなかったか、その後 `[0x8c3c80]` が 0 に戻されたことを意味する。`_Start` 内の直線コードからは後者の書き込みは見当たらない。残る候補は、`_Start` より前の `0x41bfc0`（reason 1 の前処理、中で `0x419680` を呼ぶ）内で Halt（`0x411c10` 経由）が起きることである。**未確認**。
7. **次の実測（GitHub Actions で 1 回）**: `0x411c10` の入口で ExitCode と `ret` 先、`0x41bfc0` の戻り、`0x411330` の入口（`mode`）を一時的に記録する。`0x41bfc0` が Halt を起こす呼び出しを特定した後で、`lift/runtime/` の該当 Win32 の戻り値（または API 欠落）を直す。`ss_modules.c` の 4 名スタブ（`eb906b41`）の効果は、この観測で確かめるまで未確定。
