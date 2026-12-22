# #2847: VEX Phase 2a の対象範囲

## 対象

Phase 2a のスコープは依頼者が承認済み（Issue #2847 本文）。`lower::vex_insn` が変換するのは次の 2 形式だけである。判定は `flags::is_vex_phase1` が行い、ニーモニックだけでなくオペランドの種類で絞る。

| 形式（`trapped_vex_site` の表記） | 命令 | 判定する範囲 |
|---|---|---|
| `VEX vmovntps 256` | `vmovntps m256, ymm` | ディスティネーションがメモリ、ソースが YMM レジスタ |
| `VEX vpslld 128` | `vpslld xmm, xmm, imm8` | ディスティネーションが XMM レジスタ、カウントが imm8 |

Phase 1 で変換される形式は変えない。

目標は、`VEX vmovntps 256` の未変換サイトを `FLEngine_x64.dll`・`quickfontcache`・`ILTools`・`fruity_delay2` でそれぞれ 0 件にすること。`VEX vpslld 128` は Mobile Rack 報告の先頭形式である。どちらも達成の確認は CI の `trapped_vex_site` 比較で行う（下の「件数の確認」）。

## 選定と除外の基準

1. #2842・#2913 の `trapped_vex_site` 報告に現れた形式だけを対象にする。`trapped_vex_site` 行は `ss-wasmgen` の出力（`lift/crates/ss-wasmgen/src/main.rs`）で、VA と形式を 1 行ずつ出す。
2. 既存の SSE の変換と同じ意味で表現できる形式だけを対象にする。`vmovntps` は SSE の `movntps` と同じ通常ストアで変換し、`vpslld` は SSE の `pslld`（imm8 の形式）と同じ 32 ビットレーン演算で変換する。カウントが 32 以上のときは 0 にする。
3. 対象は「ニーモニック・オペランドの種類・幅」の組で決める。同じニーモニックでも報告に現れていない形式と幅は対象にしない。

次は対象外で、`unreachable`（TRAP_VEX）のまま残す。後続タスクへ分離する。

- 報告の残余。Mobile Rack 報告の残余（#2847 本文の非目標に挙げる約 100 形式）。`vpslld` の VEX.256 形式、カウントがレジスタまたはメモリの `vpslld`、`m128, xmm` の `vmovntps` を含む。
- 外部 VST3 プラグインで実行時に新たに実測される未変換 VEX 形式（#2847 本文の非目標に挙げる後続タスク）。
- EVEX と XOP の全形式。

## 判定と変換

- `flags::is_vex_phase1` と `lower::vex_insn` は同じ 2 形式を扱い、1 コミットで同期している。
- `vmovntps` は既存の `vmovaps` と同じく通常の Wasm ストアである。`lift/runtime/ss_vex.h` の `ss_vcheck` が定める 32 バイト境界違反の #GP は再現しない（SSE の `movntps` と同じ扱い）。

## 検証

`lift/crates/ss-wasmgen/tests/vex_forms.rs` は node で実行し、参照実装と比べる差分テストである。node が無い環境では SKIP する。

- `vex_forms_match_the_reference`: `vpslld xmm0,xmm1,3`（上位半分を 0 にする）、`vpslld xmm0,xmm1,31`、`vpslld xmm0,xmm1,40`（結果は 0）。
- `vmovntps_stores_the_register`: `vmovntps [rdx],ymm0` が 32 バイトを書き、残りのバイトは 0 のままである。
- `phase2_mnemonics_outside_the_report_still_trap`: 対象外の 4 形式（`vmovntps m128, xmm`、`vpslld ymm, ymm, imm8`、カウントがレジスタの `vpslld`、カウントがメモリの `vpslld`）は、関数が変換されたうえで trap サイトとして記録され（`trapped_vex` の VA）、実行すると trap する。
- `evex_and_xop_still_trap`: EVEX（`vmovaps zmm0,zmm1`）と XOP（`vprotb`）は trap する。
- `vex_outside_phase1_still_traps`: Phase 1 の外（VFMADD231PS）は trap する。

`lift/crates/ss-wasmgen/tests/trapped_vex_sites.rs` は、未変換の VEX サイトが VA と形式で記録される書式（#2913）を確かめる。Phase 2a の 2 形式は記録されず（`a_phase2a_form_is_lowered_and_recorded_nowhere`）、対象外の `vpslld ymm` は `VEX vpslld 256` として記録される（`a_vpslld_outside_phase2a_is_recorded_by_va_and_form`）。

## 件数の確認

本書には件数と VA を記載しない。前後の比較は CI で行う（ローカルでは lift を実行していない、L-009）。同じ入力 DLL に対し、適用前後の `ss-wasmgen` が出す `trapped_vex_site` 行を比較し、上の 2 形式の行が消え、ほかの行が変わらないことを確認する。
