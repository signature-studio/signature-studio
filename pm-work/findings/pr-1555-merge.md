# PR #1555 の取り込みの測定と検査の所見（Issue #1564）

## 1. 対象

- PR の head: `dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc`（`git cat-file -t` は commit。`git fetch origin pull/1555/head` で取得）
- 基準（PR の base）: `332cbd66ab0639a1157489b5e003896adc62d320`
- 取り込み前の main: `1cb8947807f24317d564a58e20c8c2d124eeeabf`
- ステージ 1（merge commit）: `4390a7bf`（親は 2 つ。真の merge）
- ステージ 2（タイマーフレームの直し）: `8b54088b`
- ステージ 3（この所見）: この所見を含む commit（ステージ 3 の commit の SHA は報告に書く）
- 測った時刻（UTC）: build 約 03:15〜04:30（開始の時刻は出力が省略されて確定できない）、起動 04:31、流れ A〜D 04:32〜04:33、`npm test` 04:33、P2 04:34〜04:41、P3 04:41〜04:57、smoke 04:57〜05:13、規則の検査 05:13、`fe-lift` 05:14〜05:16、`fe-build` 05:16。作業の開始は 03:09:56。

## 2. ステージ 1: 取り込みと除外

- `git merge --no-commit --no-ff dd00c1fd…` は、衝突なしで自動マージできた（衝突 0 件）。
- 除外（main の版に戻した 6 件）。`git diff --cached --quiet` で main の版と同じことを確かめた。
  - `app/src/engine/desk-gl.ts`・`app/test/unit/desk-gl.test.ts`（P2 の悪化の原因）
  - `app/src/engine/hz.ts`・`app/test/unit/hz.test.ts`（表示 Hz の上限は 120 のまま）
  - `lift/harness/seeds/reg-seed-app.tsv`・`lift/crates/fe-lift/tests/wall_fr3.rs`（製品の既定の設定 3 行と、その試験）
- `lift/harness/two/main_two.c`: **関数の定義を外し、宣言と呼び出しは残した**。外したのは `fle_host_on_idle`（固定のアドレス `0x86b500` の照合、`0x15f7190` の読み、`app + 0x164` への 100 の書き込み）だけ。`void fle_thread_set_priorities(int on) __attribute__((weak));` の宣言と、`main` の `if (fle_thread_set_priorities) fle_thread_set_priorities(1);` は残した。理由: `lift/runtime/fle_thread.c` は `fle_host_on_idle` を weak で宣言し、`if (fle_host_on_idle) fle_host_on_idle();` の形で呼ぶので、定義が無ければ呼ばれないだけで、build は壊れない。
- 衝突の解き方について。指示は「main 側で変わっている」と書いていたが、実際には基準から main への差分（`git diff 332cbd66 1cb89478`）に `lift/runtime/`・`app/src/engine/worker.ts`・`lift/crates/fe-build/src/main.rs`・`lift/crates/fe-build/tests/plan/engine.txt` は含まれない。main 側の変更は `app/src/engine/fruity.ts`（`StartupImportCounts` の追加）と、ほかの app・tools・pm-work の資料だった。重なるのは `fruity.ts` だけで、PR の `fle_desk_scene_dirty` の行と main の `StartupImportCounts` の行は、両方残った（重複は無い）。`tsc` で確かめた。
- merge の差分（追加行）に、`guard/flags.sh` と同じ正規表現を当てて、merge commit の前に 0 件を確かめた。

## 3. ステージ 2: タイマーフレーム（`deadlineWait`）

**赤**（PR の版を `app/src/engine/deadline-wait.ts` に移し、テストを書いて走らせた。`npx vitest run test/unit/deadline-wait.test.ts`）:

```
 ❯ test/unit/deadline-wait.test.ts (2 tests | 1 failed) 2008ms
   ❯ deadlineWait (2)
     × a cancelled wait does not stop a live wait of the same slot 1004ms

 FAIL  test/unit/deadline-wait.test.ts > deadlineWait > a cancelled wait does not stop a live wait of the same slot
AssertionError: expected -1 to be greater than or equal to 0
 ❯ test/unit/deadline-wait.test.ts:28:21

 Test Files  1 failed (1)
      Tests  1 failed | 1 passed (2)
```

**直しの内容**（`deadlineWait` の本体だけ。`export` と `cancelDeadlineWait` は PR の版のまま）: `'ok'` で起きたとき、期限（`due`）を過ぎていれば発火し、過ぎていなければ残りの時間で待ち直す（`arm(due - now)`）。取り消し済み（`h.live` が false）の待ちは、待ち直さずに止まる。分岐のフラグ・環境変数・テストのための分岐は入れていない。

直しの diff（PR の版からの差分。`pm-work/findings/pr-1555-measure.md` の 4 節の diff と同じ）:

```diff
-  const expected = Atomics.load(deadlineWords, slot);
-  const w = (...).waitAsync(deadlineWords, slot, expected, Math.max(0, ms));
-  if (w.async) void w.value.then((v) => { if (v === 'timed-out') fire(); });
-  else if (w.value === 'timed-out') void Promise.resolve().then(fire);
+  const due = performance.now() + Math.max(0, ms);
+  const arm = (left: number): void => {
+    const expected = Atomics.load(deadlineWords, slot);
+    const w = (...).waitAsync(deadlineWords, slot, expected, Math.max(0, left));
+    if (w.async) void w.value.then((v) => {
+      const now = performance.now();
+      if (v === 'timed-out' || now >= due) fire();
+      else if (h.live) arm(due - now);
+    });
+    else if (w.value === 'timed-out') void Promise.resolve().then(fire);
+  };
+  arm(ms);
```

**緑**（直した後）:

```
 Test Files  1 passed (1)
      Tests  2 passed (2)
```

`app` の `npm run typecheck`（4 本の `tsc`）と、リポジトリ直下からの `app/node_modules/.bin/tsc --noEmit -p app/tsconfig.json` は、どちらも終了 0。

## 4. P2（1000 Hz の入力の下の最低の fps）

`tools/ab/run.mjs p2` で、基準と変更後の両側に**同じ bundle と同じ app**を渡した（受け入れの式と同じ呼び方）。両側は同じ版なので、両側の差は測定の雑音であり、判定は下の絶対値の閾値で行う。

| run | 側 | error | inputRateOk | minWindowFps | presentedPerSec | inputToPresentMsP95 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | base | null | true | 16.01 | 19.99 | 127.14 |
| 1 | changed | null | true | 17.01 | 21.28 | 116.43 |
| 2 | base | null | true | 16.99 | 20.49 | 119.09 |
| 2 | changed | null | true | 17.00 | 20.95 | 123.86 |
| 3 | base | null | true | 18.00 | 21.39 | 113.43 |
| 3 | changed | null | true | 17.99 | 21.28 | 119.40 |

- changed の中央値: `minWindowFps` 17.01（閾値 ≥ 10: 満たす）、`presentedPerSec` 21.28（閾値 ≥ 15: 満たす）、`inputToPresentMsP95` 119.4 ms（閾値 ≤ 170: 満たす）。
- `inputDropped` は全 run で 0。`ab` の関門（同版の相対）は、`minWindowFps` 16.99 → 17.01、`inputToPresentMsP95` 119.085 → 119.4 で、両方通った。

## 5. P3（音声の途切れ）

changed の 3 run（base の 3 run も同じ値）:

| run | error | playing | inputRateOk | underrunDelta | last60sUnderruns | nonSilentDelta | pcmRepeat8192 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | null | true | true | 0 | 0 | 1150 | 0 |
| 2 | null | true | true | 0 | 0 | 1150 | 0 |
| 3 | null | true | true | 0 | 0 | 1150 | 0 |

音は途切れなかった（`underrunDelta` 0、`last60sUnderruns` 0）。`pcmCaptureValid` は true、`pcmNonFiniteSamples` は 0。

## 6. 起動（`boot.json`）

- `error` null、`state` engine-idle、`standIn` false、`elapsedMs` **12326**（受け入れの閾値 ≤ 20,000: 満たす。P1 の目標の 10 秒には届かない）。

## 7. smoke（`tools/e2e/run.mjs --scenarios smoke --displays 4k-dpr1,4k-dpr2`）

| 行 | 判定（`judge.jq`） | 落ちた件数 | `file-open-demo` |
| --- | --- | --- | --- |
| 4k-dpr1 | 通った（accepted） | 0 件 | ok true（engineStops 0） |
| 4k-dpr2 | 通った（accepted） | 0 件 | ok true（engineStops 0） |

- 両行とも 12 のシナリオが `ok`。`file-open-demo` は両行で ok。前回の PR の版（SIGABRT で落ちた）と、基準の 4k-dpr1（同じく落ちた）とは結果が違った。**違いの原因は確かめていない**（除外の 4 件とステージ 2 の影響を分けて測っていない）。

## 8. 流れ A〜D（`tools/smoke/welcome-flow.mjs`）と試験

- 流れ A〜D（4 行）: 全行 `error` null、`state` engine-idle、`standIn` false、`trapped` false、`hostErrors` 0、`opened` true。B と D の `welcomeClosed` は true（A と C も true）。
- 各流れの終わりの題名は、どれも "Problems loading the project" だった。判定の項目ではないので通した。基準の版での題名は測っていない（確認できない）。
- `npm test --prefix app`: 81 files passed、1 skipped（82 中）。1497 tests passed、10 skipped（1507 中）。
- `cargo test --release -p fe-lift`（受け入れの式の 13 の `--test`）: 13 の試験バイナリ、全て通った（179 件: `gdi` 102、`gdi_bulk` 39、`mxcsr_flags` 12、`raster` 10、`screen1` 7、`flags` 5、`desk1_compose` 2、`size1_deadflags` 2、`alpha2_changed`・`alpha3_updregion`・`alpha7_showwin`・`alpha8_hidden_move`・`desk_scene` 各 1）。
- `cargo test -p fe-build`（受け入れの式の `--skip` の 2 件を除く）: `src/main.rs` の 32 件が通った。`--skip` の 2 件（`the_second_wave_is_160_dlls`・`the_second_wave_with_its_data`）は、受け入れの式に従い走らせていない。
- `guard/scan.sh`: 0 件（57 files を検査）。`guard/flags.sh origin/main HEAD`: 0 件。

## 9. 確認できなかった物（理由つき）

- 基準（332cbd66）と、変更後の P2 の比較: この測定の run は両側に同じ版を渡したので、基準の版そのものの値は、この run では測っていない（前の所見 `pr-1555-measure.md` の値を参照するのみ）。
- タイマーフレームの直しが、P2 の悪化（の一部）を解消したかどうか: 分けて測っていない。P2 の絶対値は閾値を満たしたが、直しの効果は確かめていない。
- smoke の `file-open-demo` が前回落ちた原因: 確かめていない。今回の版で通った理由も確かめていない。
- P1（起動 10 秒）: 12.3 秒で届かない。
- 表示 Hz の上限（120）を上げるかどうか: 除外したので測っていない（別の Issue）。
- 音（`fruity_delay2` の Wasm 化と elastique の seed）の耳での確認: 行っていない。ツールの数値だけ。
- 流れの終わりの題名 "Problems loading the project": 基準の版での題名は測っていない。
- `fe-lift` のテストの全件（受け入れの式の 13 以外）と、`fe-build` の `--skip` の 2 件（`the_second_wave_is_160_dlls`・`the_second_wave_with_its_data`）: 走らせていない（受け入れの式の範囲だけ）。前の所見の `fe-lift` の失敗 4 件（`int_ext`・`wall_fr3` の 2 件など）は、今回の 13 の中には無い（確認していない）。
- 判定の結果（push の有無）は、この所見では書かない（判定は push ステップで行われる）。
