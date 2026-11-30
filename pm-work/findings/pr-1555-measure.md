# PR #1555 の計測（P3 の A/B・P2 の最低 fps・タイマーの試験・smoke）

Issue #1557 の所見。測定のみ。main には何も入れていない（この所見だけを commit する）。PR #1555 は閉じない・触らない・マージしない。

## 1. 対象

- PRHEAD: dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc（PR #1555 の head。61 ファイル）
- MAINSHA: c25a2c3ec880d07a781783b4fdaf42fc2e21b26e（取り込みの前の main の HEAD）
- MERGEBASE: 332cbd66ab0639a1157489b5e003896adc62d320（base。製品のツリーはこれと同じ）
- 作業ツリー: `git merge --no-commit --no-ff` の結果。衝突は無し。`git diff --cached --name-only` が PR の 61 件と一致した。
- 測った時刻（UTC）: 開始 18:32。base の build 18:35–19:59、PR の build 20:01–21:01、起動 21:01、P3 の A/B 21:03–21:18、P2 の A/B 21:18–21:25、smoke 21:25–21:55、base の smoke（4k-dpr1）21:56–22:04、試験 21:55–22:08。所見の書き始めは 22:10。
- 表示 Hz の上限（`app/src/engine/hz.ts`、120 → 300）は取り除かず、PR のまま測った。

## 2. 関門の表

| 関門 | 結果 |
| --- | --- |
| P3 の A/B: 各 PR の run の error・playing・inputRateOk、nonSilentDelta > 0、pcmRepeat8192 | 合（3 run すべて） |
| P3 の A/B: underrunDelta の PR の中央値 ≤ base の最大 + 4 | 合（0 ≤ 0 + 4） |
| P3 の A/B: last60sUnderruns の PR の中央値 ≤ base の最大 + 4 | 合（0 ≤ 0 + 4） |
| P3 の A/B 全体（`pass`） | 合（true） |
| P2: minFps の PR の中央値 ≥ base の中央値（悪化していない） | **否**（PR 6.62 < base 11.26） |
| P2 のツールの関門: minWindowFps の PR の中央値 ≥ base × 0.90 | **否**（6.62 < 10.13） |
| P2 のツールの関門: inputToPresentMsP95 の PR の中央値 ≤ base × 1.20 | **否**（269.5 > 169.2） |
| P2: error null・inputRateOk（全 run） | 合 |
| タイマーの試験（PR の版で赤、直しで緑） | 合（赤を確認。直しは commit していない。4 節） |
| smoke 4k-dpr1（judge.jq） | **否**（file-open-demo がエンジン停止。base でも同じ件が落ちる。3 節） |
| smoke 4k-dpr2（judge.jq） | **否**（同じ件。base は時間切れで未実施） |
| smoke 4k-random（judge.jq、2 行） | **否**（両行とも同じ件。base は時間切れで未実施） |
| `fe-build` の試験（`cargo test -p fe-build`） | 合（PR 34 件すべて通る。base も 34 件通る） |
| `fe-lift` の試験（指定の 15 件） | **否**（int_ext 2 件・wall_fr3 2 件が落ちる。base でも同じ 4 件が落ちる。6 節） |
| `npm test`（app の全件） | 合（79 ファイル・1501 件 pass、10 件 skip。終了 0） |
| 起動（boot-bundle の warm 中央値） | 合（11,389 ms。受け入れの上限 20,000 ms 以下）。P1 の目標 10 秒には届かない |

## 3. 数値

### underrunDelta・last60sUnderruns（P3 の A/B。window は 60 秒）

| | run 1 | run 2 | run 3 | 中央値 | 最大 |
| --- | --- | --- | --- | --- | --- |
| base の underrunDelta | 0 | 0 | 0 | 0 | 0 |
| PR の underrunDelta | 0 | 0 | 0 | 0 | 0 |
| base の last60sUnderruns | 0 | 0 | 0 | 0 | 0 |
| PR の last60sUnderruns | 0 | 0 | 0 | 0 | 0 |

nonSilentDelta は全 run で 1150（base と PR の同じ）。pcmRepeat8192 は全 run で 0。

### minFps（P2 の A/B。1000 Hz 以上の入力。30 秒）

| | run 1 | run 2 | run 3 | 中央値 |
| --- | --- | --- | --- | --- |
| base の minWindowFps | 11.00 | 12.01 | 11.26 | **11.26** |
| PR の minWindowFps | 6.13 | 6.62 | 6.62 | **6.62** |
| base の presentedPerSec | 18.25 | 18.26 | 17.16 | |
| PR の presentedPerSec | 7.28 | 7.16 | 7.21 | |
| base の inputToPresentMsP50 | 4.10 | 4.05 | 4.30 | |
| PR の inputToPresentMsP50 | 194.01 | 198.30 | 196.81 | |
| base の inputToPresentMsP95 | 150.02 | 140.97 | 70.17 | **140.97** |
| PR の inputToPresentMsP95 | 266.13 | 271.66 | 269.51 | **269.51** |
| base の inputDropped | 75 | 73 | 85 | 75 |
| PR の inputDropped | 0 | 0 | 0 | 0 |

base と PR は交互に測った（base、PR、base、PR……）。どの run も error は null で inputRateOk は true。PR の悪化は 3 回すべてで同じ向きで、測定の順のずれでは説明できない。inputDropped が PR で 0 になる理由は確認していない（ツールの定義では、後の移動に統合された入力も数える）。

### bootMs（起動の elapsedMs。warm 3 回の中央値）

- base: 13,351 ms（warm の 3 回: 14,282・13,307・13,351。cold 13,435）。state engine-idle、standIn false、error null。
- PR: 11,389 ms（warm の 3 回: 11,451・11,389・11,384。cold 11,493）。state engine-idle、standIn false、error null。
- 参考の数値。P1（10 秒以内）には、PR も届いていない（11.4 秒）。

### smoke（`tools/e2e/run.mjs --scenarios smoke`、判定は `tools/e2e/judge.jq`）

| 行 | 結果 | 落ちた件数と ID |
| --- | --- | --- |
| PR の 4k-dpr1 | 不合格（accepted false） | 1 件: `file-open-demo`（ok false・engineStops 1。エンジンが SIGABRT） |
| PR の 4k-dpr2 | 不合格 | 1 件: `file-open-demo`（同じ） |
| PR の 4k-random（2 行） | 不合格 | 各行 1 件: `file-open-demo`（同じ。両行とも SIGABRT） |
| base（332cbd66）の 4k-dpr1 | 不合格 | 1 件: `file-open-demo`（同じ件。SIGABRT） |

停止の中身: PR は「不正なアドレスへの間接呼び出し（0x48002e3e48002e3e）」、base は「0x3c002a3a44002a3a」。どちらも、間接呼び出しの先に既知の関数の入口でない値が入ったもの。同じ種類の失敗で、PR だけに固有のものではない。base の 4k-dpr2・4k-random は時間切れで未実施。

## 4. タイマーフレーム（`deadlineWait` / `cancelDeadlineWait`）

テストの内容: 同じフレーム（16 フレームの循環で、1 件目と 17 件目が同じフレーム）に 2 つの待ちを置く。間に 15 件を作る。1 件目を取り消し、17 件目（期限 50 ms）が期限の近くで発火することを確かめる。対照のテストは、1 件目を取り消さない場合（発火すること）。テストのファイルは `app/test/unit/deadline-wait.test.ts`（全文を下に貼る）。PR の関数は、挙動を変えずに `app/src/engine/deadline-wait.ts` へ移してから試験した（`worker.ts` は import に変えただけ。差分は下）。

**(i) PR の版の赤**（`npx vitest run test/unit/deadline-wait.test.ts`）:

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

（期限の 50 ms を過ぎても 17 件目は発火しない（`firedAt` が -1 のまま）。取り消した 1 件目の `Atomics.notify` が、同じフレームの生きた 17 件目を `'ok'` で起こし、PR の版は `'ok'` では発火しないので、その待ちは二度と発火されない。対照のテストは緑のままで、テストの書き方の誤りではないことを示す。）

**(ii) 直し**（`app/src/engine/deadline-wait.ts` の `deadlineWait` だけ。`'ok'` で起きたとき、期限を過ぎていれば発火し、過ぎていなければ残りの時間で待ち直す）:

**(iii) 緑**: `Test Files 1 passed (1)`・`Tests 2 passed (2)`。`tsc --noEmit -p app/tsconfig.json` も終了 0。

直しの `git diff`（直し前は PR の版を移したものをそのまま使った。commit はしていない）:

```diff
--- a/app/src/engine/deadline-wait.ts
+++ b/app/src/engine/deadline-wait.ts
@@ -9,10 +9,18 @@
   const slot = nextDeadlineSlot++ & (DEADLINE_SLOTS - 1);
   const h: DeadlineWait = { live: true, slot };
   const fire = (): void => { if (h.live) { h.live = false; fn(); } };
-  const expected = Atomics.load(deadlineWords, slot);
-  const w = (Atomics as unknown as { waitAsync(ia: Int32Array, i: number, v: number, t: number): WaitAsyncResult }).waitAsync(deadlineWords, slot, expected, Math.max(0, ms));
-  if (w.async) void w.value.then((v) => { if (v === 'timed-out') fire(); });
-  else if (w.value === 'timed-out') void Promise.resolve().then(fire);
+  const due = performance.now() + Math.max(0, ms);
+  const arm = (left: number): void => {
+    const expected = Atomics.load(deadlineWords, slot);
+    const w = (Atomics as unknown as { waitAsync(ia: Int32Array, i: number, v: number, t: number): WaitAsyncResult }).waitAsync(deadlineWords, slot, expected, Math.max(0, left));
+    if (w.async) void w.value.then((v) => {
+      const now = performance.now();
+      if (v === 'timed-out' || now >= due) fire();
+      else if (h.live) arm(due - now);
+    });
+    else if (w.value === 'timed-out') void Promise.resolve().then(fire);
+  };
+  arm(ms);
   return h;
 }
 export function cancelDeadlineWait(h: DeadlineWait): void {
```

`worker.ts` の変更（移動だけ。挙動は変えていない。commit はしていない）:

```diff
diff --git a/app/src/engine/worker.ts b/app/src/engine/worker.ts
index 64330f7e..6e8d2114 100644
--- a/app/src/engine/worker.ts
+++ b/app/src/engine/worker.ts
@@ -6,6 +6,7 @@ import { hostPackFromBytes } from './hostfiles.ts';
 import { webView2Message } from './webview2-log.ts';
 import { LazyFileSource } from './lazy-file.ts';
 import { IdleDriver, newDriverStats } from './idle-driver.ts';
+import { cancelDeadlineWait, deadlineWait, type DeadlineWait } from './deadline-wait.ts';
 import { IdleTrace } from './idle-trace.ts';
 import { ReportThrottle } from './report-throttle.ts';
 import { TaskbarReport } from './taskbar-report.ts';
@@ -153,29 +154,6 @@ async function init(m: Extract<ToWorker, { cmd: 'init' }>): Promise<void> {
 // ---- input (decision 0141): the page's raw events reach the IdleDriver; the engine takes them at its idle ----
 let lagCutTicks = 0;
 let lastLagLog = -1e9;
-// the driver's wait for a deadline is Atomics.waitAsync with a timeout on a word that only a cancel notifies (Issue #1397): a setTimeout whose nesting is deeper than five waits at least 4 ms, and the deadlines of
-// the idle chain are nested that way. A cancelled wait resolves at once (the notify) and does nothing when it does.
-interface DeadlineWait { live: boolean; slot: number }
-type WaitAsyncResult = { async: false; value: 'not-equal' | 'timed-out' } | { async: true; value: Promise<'ok' | 'timed-out'> };
-const DEADLINE_SLOTS = 16;
-const deadlineWords = new Int32Array(new SharedArrayBuffer(DEADLINE_SLOTS * 4));
-let nextDeadlineSlot = 0;
-function deadlineWait(fn: () => void, ms: number): DeadlineWait {
-  const slot = nextDeadlineSlot++ & (DEADLINE_SLOTS - 1);
-  const h: DeadlineWait = { live: true, slot };
-  const fire = (): void => { if (h.live) { h.live = false; fn(); } };
-  const expected = Atomics.load(deadlineWords, slot);
-  const w = (Atomics as unknown as { waitAsync(ia: Int32Array, i: number, v: number, t: number): WaitAsyncResult }).waitAsync(deadlineWords, slot, expected, Math.max(0, ms));
-  if (w.async) void w.value.then((v) => { if (v === 'timed-out') fire(); });
-  else if (w.value === 'timed-out') void Promise.resolve().then(fire);
-  return h;
-}
-function cancelDeadlineWait(h: DeadlineWait): void {
-  if (!h.live) return;
-  h.live = false;
-  Atomics.add(deadlineWords, h.slot, 1);
-  Atomics.notify(deadlineWords, h.slot);
-}
 
 /** Issue #1402: the page's last rate of requestAnimationFrame (cmd 'hz'), kept until the driver exists to take it */
 let hzWanted: number | null = null;
```

テストのファイル（新規。commit はしていない）:

```ts
import { describe, expect, it } from 'vitest';
import { cancelDeadlineWait, deadlineWait, type DeadlineWait } from '../../src/engine/deadline-wait.ts';

// the 1st wait and the 17th share a slot (16 slots, taken in order): 15 waits made between them, none cancelled before the 17th fires
async function firedAfter(cancelFirst: boolean): Promise<number> {
  const first = deadlineWait(() => {}, 10000);
  const others: DeadlineWait[] = [];
  for (let i = 0; i < 15; i++) others.push(deadlineWait(() => {}, 10000));
  let firedAt = -1;
  const t0 = performance.now();
  const live = deadlineWait(() => { firedAt = performance.now() - t0; }, 50);
  expect(live.slot).toBe(first.slot);
  if (cancelFirst) cancelDeadlineWait(first);
  await new Promise((r) => setTimeout(r, 1000));
  for (const h of [first, ...others, live]) cancelDeadlineWait(h);
  return firedAt;
}

describe('deadlineWait', () => {
  it('control: a live wait of a shared slot fires at its deadline when nothing of the slot is cancelled', async () => {
    const firedAt = await firedAfter(false);
    expect(firedAt).toBeGreaterThanOrEqual(0);
    expect(firedAt).toBeLessThan(500);
  });

  it('a cancelled wait does not stop a live wait of the same slot', async () => {
    const firedAt = await firedAfter(true);
    expect(firedAt).toBeGreaterThanOrEqual(0);
    expect(firedAt).toBeLessThan(500);
  });
});
```

意味: 取り消しの不具合は、テストで再現した（赤）。実際の製品への影響（この不具合が P2 の悪化の原因か）は、この測定では分けて確かめていない（確認できない）。

## 5. 表示 Hz の上限（120 → 300）の扱い

- PR の `hz.ts` の変更は取り除かず、PR のまま測った。
- P3 は悪化しなかった（PR の underrunDelta・last60sUnderruns は base と同じ 0。音は途切れず、nonSilentDelta も同じ）。依頼の規則（測定で P3 が悪化しなければ、上限を上げる条件を満たしたと見なす）に従えば、**条件は満たしたと判定する**。
- ただし、P2 は大きく悪化している。上限の変更が P2 の悪化の一部かどうかは、分けて測っていない（確認できない）。

## 6. 確認できなかった物（理由つき）

- smoke の base の 4k-dpr2・4k-random: 時間切れで未実施。
- `fe-lift` のテストの全件: 指定の 15 件（`--test` の一覧）だけを走らせた。それ以外は未実施。
- `fe-lift` の失敗 4 件（PR と base で同じ）: `int_ext` の `movsx_matches_host`・`idiv_imul_matches_host`（比較の 6 番目のレジスタの値が、実行ごとに変わるアドレスに見える。原因は確かめていない）。`wall_fr3` の `a_caller_fle_reg_seed_does_not_seed_a_run_that_did_not_ask_for_it`（テストが読む `archive/harness-attic/a4-multi.sh` が、リポジトリに無い）と `a4_multi_refuses_reg_seed_without_the_fruity_build_or_with_a_bad_file`（終了コード 127 が返った。原因は確かめていない）。
- 指示にあった `fe-build` の「main で既に落ちている 2 件」: PR でも base でも再現しなかった（34 件すべて通る）。
- P2 の悪化の原因（どの変更か）: 確かめていない。
- P2 の inputDropped が PR で 0 になる理由: 確かめていない。
- smoke の `file-open-demo` の停止の原因: 確かめていない（base でも起きる）。
- 音（`fruity_delay2` の Wasm 化と、elastique の seed）の耳での確認: 行っていない。ツールの数値だけ。
- x87・`lower.rs`・`lib.rs`・`hybrid.rs` の正しさ: テストの範囲でしか確かめていない。
- 起動の P1（10 秒以内）: PR は 11.4 秒で、届いていない。

## 7. 判定

- P3（音声の途切れ）: 悪化なし。関門を満たす。
- P2（1000 Hz の入力の下の最低 fps）: **悪化**。最低 fps は base の約 0.59 倍（11.26 → 6.62）、入力から提示までの P95 は約 1.9 倍（141 → 270 ms）、提示の回数は約 18 → 約 7 回/秒。ツールの関門 2 つとも不合格。
- smoke: PR の 3 行とも不合格。ただし base（332cbd66）でも同じ件が同じ種類の停止で落ちるので、PR だけの原因ではない。
- タイマーフレーム: 取り消しで生きた待ちが発火しない不具合を、テストで再現した（直しはテストの緑まで確かめたが、commit していない）。

recommend: マージしない（理由: P2 の最低 fps が base の約 0.59 倍で、ツールの関門（0.90 倍）を下回る。入力から提示までの P95 が約 1.9 倍で、関門（1.20 倍）を超える。提示の回数が約 18 から約 7 回/秒に落ちる。smoke は PR の 3 行とも落ちるが、同じ件は base でも落ちる。タイマーフレームの不具合はテストで再現した。P2 の悪化の原因を特定し、直してから測り直す必要がある）
