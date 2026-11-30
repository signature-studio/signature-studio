---
draft: "277"
title: "パフォーマンス最適化の PR #1555 を、main にマージする: 描画の全ウィンドウの再描画・表示 Hz の 300・既定の設定の変更を除き、タイマーフレームの直しを加える"
type: "Task"
milestone: "M2 HiDPI と P2 の測定(P2)"
parent: "005"
blocked_by: []
labels: ["hidpi", "verify"]
size: "XL"
priority: "High"
project: "signature-studio/3"
---

## 目的

パフォーマンス最適化の PR #1555(head `dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc`。基準 `332cbd66ab0639a1157489b5e003896adc62d320`。61 ファイル)を main に取り込み、PR のマージを完了する。取り込みは、PR の head を main の履歴に入れる**真の merge commit**で行う(squash・rebase にしない)。PR の変更のうち、P2 を悪化させる部分、製品の既定の設定を変える部分、表示 Hz の上限を変える部分は除く。除いた上で、タイマーフレームの不具合を直す。

取り込みの結果は、このジョブの最終ステップの判定が通ったときだけ main に push される。この Issue は **PR #1555 に書き込まない**(PR の branch への push・コメント・ラベル・マージ・クローズをしない)。

## 背景

測定の結論(main の製品と PR の版を、同じ方法で交互に測った。所見は `pm-work/findings/` の `pr-1555-measure.md`・`pr-1555-p2-app-split.md`・`pr-1555-p2-runtime-split.md`・`pr-1555-review.md`):

- **P2**(1000 Hz の入力の下の最低の fps `minWindowFps`): 基準の中央値 11.26、PR の中央値 6.62(約 0.59 倍)。提示の回数 `presentedPerSec` は約 18 から約 7 回/秒へ。入力から提示までの 95 パーセンタイル `inputToPresentMsP95` は約 141 ms から約 270 ms へ。
- **原因の特定**: `app/src/engine/desk-gl.ts` の、更新のたびに全ウィンドウを描き直す変更(部分描画の廃止)の 1 ファイルだけ。このファイルを基準の版に戻すと、`minWindowFps` の中央値は 20.0、`presentedPerSec` は約 25、`inputToPresentMsP95` は約 107 ms になった。app の変更を全部戻した版では、最低 fps は 21.0 だった。
- **原因でないと確かめた物**: 表示 Hz の上限(`app/src/engine/hz.ts`、120 → 300)、入力の群、描画の要求の群、カーソルの群、`lift/runtime` の協調スレッド・起床・タイマーの C の変更、`desk-gl.ts` の `preserveDrawingBuffer` の 1 行。
- **P3**(音声の途切れ `underrunDelta`・`last60sUnderruns`): PR でも基準でも 0。悪化は無い。
- **起動**(`elapsedMs`): 基準 約 13.4 秒、PR 約 11.4 秒(速くなる)。
- **タイマーフレームの不具合**(`app/src/engine/worker.ts` の `DEADLINE_SLOTS = 16` のフレーム): 取り消しの `Atomics.notify` が、同じフレームの生きた待ちを `'ok'` で起こすと、PR の版はそれを発火しない。テストで再現した(`pr-1555-measure.md` の 4 節に、テストの全文と diff がある)。
- **smoke の `file-open-demo`**: PR の版の 4k-dpr1・4k-dpr2 でも、基準の版の 4k-dpr1 でも、同じ種類の停止(間接呼び出しの先が既知の関数の入口でない)で落ちた(`pr-1555-measure.md` の 3 節)。推定: 既存の欠陥で、PR だけの原因ではない。確認できない。

除く物:

1. `app/src/engine/desk-gl.ts`・`app/test/unit/desk-gl.test.ts`: P2 の悪化の原因。PR が書き換えたテストの期待も、main の版に戻る。
2. `app/src/engine/hz.ts`・`app/test/unit/hz.test.ts`: 表示 Hz の上限は 120 のまま残す。上限を上げる判断は別の Issue。
3. `lift/harness/seeds/reg-seed-app.tsv`・`lift/crates/fe-lift/tests/wall_fr3.rs`: 製品の既定の設定 3 行(`MIDIForm` の `AnimRefreshRateCombo`・`PollBox`・`PBTrackingModeBox`)と、その試験。性能の理由だけで製品の既定を変えない。
4. `lift/harness/two/main_two.c` の `fle_host_on_idle` の関数の定義: 固定のアドレス(`0x86b500` の 7 バイトの照合、`0x15f7190` の読み、`app + 0x164` への 100 の書き込み)で guest のメモリを直接書く。PR の本文に目的の説明が無い。

## 読む物

- `pm-work/findings/pr-1555-measure.md`(測定の結果。4 節のタイマーフレームのテストの全文と diff)。
- `pm-work/findings/pr-1555-review.md`(PR の差分の群の分け。1.2 節と 2 節)、`pr-1555-p2-app-split.md`・`pr-1555-p2-runtime-split.md`(原因の所見)。
- `tools/ab/run.mjs`・`tools/ab/gates.mjs`(冒頭のコメント。出力の JSON は `runs.changed`・`medians`・`gates`・`pass`)。`tools/p2-frames/measure.mjs`・`tools/p3-audio-probe/measure-live.mjs`(1 回の出力の項目)。
- `.github/workflows/e2e.yml`(build の順と、smoke の判定の呼び方)・`tools/e2e/judge.jq`。
- `app/src/engine/worker.ts`(タイマーフレーム)・`lift/runtime/fle_thread.c`(`fle_host_on_idle` の弱い宣言と呼び出し)・`lift/harness/two/main_two.c`。

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- PR の head は、SHA `dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc` で扱う。`git fetch origin pull/1555/head` の後、`FETCH_HEAD` は使わない(他の操作で上書きされる)。`git cat-file -t dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc` が `commit` を返さなければ、作業を止め、報告に書いて終える。
- 取り込みの前の main の SHA を控える(`git rev-parse HEAD`。所見に書く)。

### 1. ステージ 1: PR の取り込み(merge commit。作業の最初ステップ)

- `git merge --no-commit --no-ff dd00c1fd42dc3fbe54c31e246ac4af5982fb04dc` で merge の途中で止める。除外と衝突の解決が済んでから、1 回だけ commit する。
- 衝突の解き方: **main 側の変更を残し、PR の変更を足す**。特に `lift/runtime/fle_thread.c`・`lift/runtime/fle_sys.c`・`lift/runtime/fle_win.c`・`lift/runtime/fle_input.c`・`app/src/engine/worker.ts`・`lift/crates/fe-build/src/main.rs`・`lift/crates/fe-build/tests/plan/engine.txt` は、main 側で変わっている。同じ内容の変更が main に既に在る箇所は、一つにする。
- タイマーフレームの箇所(`app/src/engine/worker.ts` の `DEADLINE_SLOTS` などの衝突)は、PR の版を採る(ステージ 2 で直す)。
- **除外**(merge の途中で、main の版に戻す):
  - `git checkout HEAD -- app/src/engine/desk-gl.ts app/test/unit/desk-gl.test.ts app/src/engine/hz.ts app/test/unit/hz.test.ts lift/harness/seeds/reg-seed-app.tsv lift/crates/fe-lift/tests/wall_fr3.rs`(上の 1・2・3 の 6 件)。
  - `lift/harness/two/main_two.c`: `fle_host_on_idle` の関数の定義(PR の 58〜72 行付近)だけを外す。PR の `void fle_thread_set_priorities(int on) __attribute__((weak));` の宣言と、`main` の中の `if (fle_thread_set_priorities) fle_thread_set_priorities(1);` の呼び出しは残す。関数を外すと build が通らない、または `lift/runtime/fle_thread.c` の変更が動かない場合は、関数を残し、固定アドレスの 3 つの操作(照合・読み・書き込み)だけを外す。どちらにしたかと理由を所見に書く。
- 除外の 6 件は、`git diff --cached -- <path>` が空(main の版と同じ)であることを確かめる。
- `git add` は変えたファイルを 1 件ずつ指定する。commit のメッセージは日本語で、PR を取り込んだこと・除いた物を書く(例: 「PR #1555 を取り込む: desk-gl.ts の全ウィンドウの再描画・表示 Hz の上限・既定の設定・固定アドレスの書き込みを除く」)。AI の行は付けない。`[skip ci]` を書かない。

### 2. ステージ 2: タイマーフレームの直し(テストを先に赤にする)

- (a) `app/src/engine/deadline-wait.ts` を新設し、下の「2.1 PR の版」を置く。`app/src/engine/worker.ts` のタイマーフレーム(PR の版の `DEADLINE_SLOTS`・`deadlineWords`・`nextDeadlineSlot`・`WaitAsyncResult`・`DeadlineWait`・`deadlineWait`・`cancelDeadlineWait`。160〜178 行付近)を外し、`import { cancelDeadlineWait, deadlineWait, type DeadlineWait } from './deadline-wait.ts';` に変える(使う名前だけを import する)。
- (b) `app/test/unit/deadline-wait.test.ts` を、下の「2.2 試験」の内容で作る。
- (c) `cd app && npx vitest run test/unit/deadline-wait.test.ts` を走らせ、**赤になることを確かめる**(1 件失敗。`expected -1 to be greater than or equal to 0`)。出力を所見に貼る。赤にならなければ、直さずに、結果と理由を所見に書いて報告する。
- (d) `deadlineWait` の本体を、下の「2.3 直した版」の内容に置き換える(`export` を付けた `deadlineWait`・`cancelDeadlineWait` の宣言は、2.1 の物のまま)。`cd app && npx vitest run test/unit/deadline-wait.test.ts` が**緑**(2 件とも pass)になることを確かめる。`cd .. && npx tsc --noEmit -p app/tsconfig.json` も終了 0 にする(リポジトリの直下から)。
- (e) ステージ 2 の commit: `app/src/engine/deadline-wait.ts`・`app/test/unit/deadline-wait.test.ts`・`app/src/engine/worker.ts` の 3 件を `git add` し、日本語で「タイマーフレームの取り消しが、生きた待ちを発火しない不具合を直す」と書いて commit する。

**2.1 PR の版(`app/src/engine/deadline-wait.ts` の最初の内容)**

```ts
// the driver's wait for a deadline is Atomics.waitAsync with a timeout on a word that only a cancel notifies (Issue #1397): a setTimeout whose nesting is deeper than five waits at least 4 ms, and the deadlines of
// the idle chain are nested that way. A cancelled wait resolves at once (the notify) and does nothing when it does.
export interface DeadlineWait { live: boolean; slot: number }
type WaitAsyncResult = { async: false; value: 'not-equal' | 'timed-out' } | { async: true; value: Promise<'ok' | 'timed-out'> };
const DEADLINE_SLOTS = 16;
const deadlineWords = new Int32Array(new SharedArrayBuffer(DEADLINE_SLOTS * 4));
let nextDeadlineSlot = 0;
export function deadlineWait(fn: () => void, ms: number): DeadlineWait {
  const slot = nextDeadlineSlot++ & (DEADLINE_SLOTS - 1);
  const h: DeadlineWait = { live: true, slot };
  const fire = (): void => { if (h.live) { h.live = false; fn(); } };
  const expected = Atomics.load(deadlineWords, slot);
  const w = (Atomics as unknown as { waitAsync(ia: Int32Array, i: number, v: number, t: number): WaitAsyncResult }).waitAsync(deadlineWords, slot, expected, Math.max(0, ms));
  if (w.async) void w.value.then((v) => { if (v === 'timed-out') fire(); });
  else if (w.value === 'timed-out') void Promise.resolve().then(fire);
  return h;
}
export function cancelDeadlineWait(h: DeadlineWait): void {
  if (!h.live) return;
  h.live = false;
  Atomics.add(deadlineWords, h.slot, 1);
  Atomics.notify(deadlineWords, h.slot);
}
```

**2.2 テスト(`app/test/unit/deadline-wait.test.ts`)**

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

**2.3 直した版(`deadlineWait` の本体の置き換え)**

`deadlineWait` は次の形にする。`'ok'`(取り消しの notify で起きた)のときは、期限を過ぎていれば発火し、過ぎていなければ残りの時間で待ち直す。製品に、分岐のフラグ・環境変数・テスト用の分岐を足さない。

```ts
export function deadlineWait(fn: () => void, ms: number): DeadlineWait {
  const slot = nextDeadlineSlot++ & (DEADLINE_SLOTS - 1);
  const h: DeadlineWait = { live: true, slot };
  const fire = (): void => { if (h.live) { h.live = false; fn(); } };
  const due = performance.now() + Math.max(0, ms);
  const arm = (left: number): void => {
    const expected = Atomics.load(deadlineWords, slot);
    const w = (Atomics as unknown as { waitAsync(ia: Int32Array, i: number, v: number, t: number): WaitAsyncResult }).waitAsync(deadlineWords, slot, expected, Math.max(0, left));
    if (w.async) void w.value.then((v) => {
      const now = performance.now();
      if (v === 'timed-out' || now >= due) fire();
      else if (h.live) arm(due - now);
    });
    else if (w.value === 'timed-out') void Promise.resolve().then(fire);
  };
  arm(ms);
  return h;
}
```

### 3. ステージ 3: 検査・測定・所見

- `bash guard/scan.sh` と `bash guard/flags.sh origin/main HEAD` が 0 件であることを確かめる。
- 測定用に、1 回だけ build する(判定の受け入れの式にも同じ build が入る): `npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && lift/target/release/fe-build endpoint`。
- 測定は、受け入れの式の中の P2・P3・起動・smoke と同じ呼び方で行い、出力を所見に書く。
- 所見 `pm-work/findings/pr-1555-merge.md` を書く。次の項目を含める(表は数値を書く): (1) 対象: PR の SHA、取り込み前の main の SHA、基準の SHA、測った時刻(`date -u`)。(2) 段の commit の SHA と、除外の 6 件と main_two.c の扱い(関数を外したか、残したか。理由)。衝突の解き方の要点。(3) タイマーフレーム: 赤の出力、直しの diff。(4) P2: 各 run の `minWindowFps`・`presentedPerSec`・`inputToPresentMsP95`、中央値、閾値への判定。(5) P3: 各 run の `underrunDelta`・`last60sUnderruns`・`nonSilentDelta`・`pcmRepeat8192`・`playing`・`error`。(6) 起動: `boot.json` の `elapsedMs`・`state`・`standIn`。(7) smoke: 行ごと(4k-dpr1・4k-dpr2)の判定と、落ちた件数と ID。`file-open-demo` の `ok`。(8) テスト: `npm test --prefix app` の件数、`fe-lift` の指定の試験、`fe-build` のテストの件数。(9) 確認できなかった物(理由つき)。(10) 判定の結果は、この所見では書かない(判定は push の後で行われる)。
- ステージ 3 の commit: `pm-work/findings/pr-1555-merge.md` だけを `git add` し、日本語で「PR #1555 の取り込みの測定と検査の所見」と書いて commit する。

## 受け入れ

受け入れは 1 行のコマンド。build の後、起動・流れ A〜D・`npm test`・smoke・P2 と P3 の測定・試験・規則の検査を、この順に行う。

```accept
npm run build --prefix app && cargo build --release --locked --manifest-path lift/Cargo.toml && rm -rf lift/out-app/b2d-src lift/out-app/gen && node tools/place-plugin-dlls.mjs && lift/target/release/fe-build engine && lift/target/release/fe-build bundle && node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/boot.json" && node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.error==null&&r.state==="engine-idle"&&r.standIn===false&&r.elapsedMs<=20000?0:1)' "$RUNNER_TEMP/boot.json" && node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/fl-Oz" > "$RUNNER_TEMP/flow.jsonl" && node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l));const F=(f)=>L.find((r)=>r.flow===f);const ok=(r)=>!!r&&r.error===null&&r.state==="engine-idle"&&r.standIn===false&&r.trapped===false&&r.hostErrors===0&&r.opened===true;process.exit(L.length===4&&["A","B","C","D"].every((f)=>ok(F(f)))&&F("B").welcomeClosed===true&&F("D").welcomeClosed===true?0:1)' "$RUNNER_TEMP/flow.jsonl" && npm test --prefix app && lift/target/release/fe-build endpoint && mkdir -p lift/out-app/host/resources/Data && cp -a "lift/out-app/host-extra/resources/Data/Demo projects" lift/out-app/host/resources/Data/ && (cd tools/e2e && npm ci && npx playwright install chromium) && node tools/e2e/run.mjs --scenarios smoke --displays 4k-dpr1,4k-dpr2 > "$RUNNER_TEMP/e2e.jsonl" && jq -e -s -f tools/e2e/judge.jq "$RUNNER_TEMP/e2e.jsonl" && jq -e -s 'all(.[]; any(.scenarios[]; .name == "file-open-demo" and .ok == true))' "$RUNNER_TEMP/e2e.jsonl" && (node tools/ab/run.mjs p2 "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" 3 > "$RUNNER_TEMP/ab-p2.json" || test -s "$RUNNER_TEMP/ab-p2.json") && node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const md=(k)=>{const v=o.runs.changed.map((r)=>r[k]);if(!v.every(Number.isFinite))return NaN;v.sort((a,b)=>a-b);const m=v.length>>1;return v.length%2?v[m]:(v[m-1]+v[m])/2};process.exit(o.runs.changed.length===3&&o.runs.changed.every((r)=>r.error===null&&r.inputRateOk===true)&&md("minWindowFps")>=10&&md("presentedPerSec")>=15&&md("inputToPresentMsP95")<=170?0:1)' "$RUNNER_TEMP/ab-p2.json" && (node tools/ab/run.mjs p3 "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" "$PWD/lift/out-app/bundle/raw/fl-Oz" "$PWD/app" 3 > "$RUNNER_TEMP/ab-p3.json" || test -s "$RUNNER_TEMP/ab-p3.json") && node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(o.runs.changed.length===3&&o.runs.changed.every((r)=>r.error===null&&r.playing===true&&r.inputRateOk===true&&r.underrunDelta===0&&r.last60sUnderruns===0&&r.nonSilentDelta>0&&r.pcmRepeat8192===0)?0:1)' "$RUNNER_TEMP/ab-p3.json" && cargo test --release --locked --manifest-path lift/Cargo.toml -p fe-lift --test gdi --test gdi_bulk --test screen1 --test raster --test flags --test mxcsr_flags --test size1_deadflags --test alpha2_changed --test alpha3_updregion --test alpha7_showwin --test alpha8_hidden_move --test desk_scene --test desk1_compose && cargo test --locked --manifest-path lift/Cargo.toml -p fe-build -- --skip the_second_wave_is_160_dlls --skip the_second_wave_with_its_data && test -f pm-work/findings/pr-1555-merge.md && bash guard/scan.sh && bash guard/flags.sh origin/main HEAD
```

- 判定の基準(受け入れの式が全部検査する):
  - 起動(`boot.json`): `error` が null、`state` が engine-idle、`standIn` が false、`elapsedMs` が 20,000 以下。
  - 流れ A〜D(`flow.jsonl`): 4 行、各行が `error` null・engine-idle・`standIn` false・`trapped` false・`hostErrors` 0・`opened` true。B と D は `welcomeClosed` が true。
  - `npm test --prefix app` が通る。
  - smoke(`e2e.jsonl`): 2 行(4k-dpr1・4k-dpr2)が `tools/e2e/judge.jq` で通り、各行に `file-open-demo` があって `ok` が true。
  - P2(`ab-p2.json` の changed の 3 run): 全 run で `error` が null・`inputRateOk` が true。中央値が `minWindowFps` ≥ 10、`presentedPerSec` ≥ 15、`inputToPresentMsP95` ≤ 170。
  - P3(`ab-p3.json` の changed の 3 run): 全 run で `error` が null、`playing` が true、`inputRateOk` が true、`underrunDelta` = 0、`last60sUnderruns` = 0、`nonSilentDelta` > 0、`pcmRepeat8192` = 0。
  - `cargo test`(`fe-lift` の 13 の試験、`fe-build` の試験)が通る。`pm-work/findings/pr-1555-merge.md` が在る。`guard/scan.sh` と `guard/flags.sh origin/main HEAD` が 0 件。
- 読み方: `run.mjs` は、基準と変更後の両側に、**同じ bundle と同じ app** を渡す。相対の関門(`pass`)は、この Issue では見ない(両側が同じ版なので、関門の判定は雑音で決まる)。そのため `|| test -s` で、関門で終了コードが 1 でも出力が在れば続ける。判定は上の絶対値の閾値。
- 注意(smoke): 基準の版でも `file-open-demo` が落ちた(上の背景)。この件で受け入れが落ちたら、その旨と ID を所見に書き、報告する。直すのは別の Issue。

## 作業の進め方

- 作業の最初に `date -u` を記録する。**3 時間を過ぎたら**、受け入れが通っていなくても、作業ツリーを commit し、所見を書き、報告を書いて終える(判定の受け入れは約 2 時間 15 分かかる。ジョブの上限は 5 時間 50 分で、作業の時間が長いと、判定が時間切れになる)。
- 長いコマンド(build・測定・smoke・試験)は、フォアグラウンドで直接実行し、シェルツールの `timeout` 引数に 5400000 以下を渡す。背景で起動して、終わりを待たない。
- `git add` は、変えたファイルを 1 件ずつ指定する(`git add -A`・`git add .` を使わない)。commit は段ごと(ステージ 1・ステージ 2・ステージ 3)。ステージ 1 の merge commit は、作業の最初に作る。
- 受け入れが通らなくても、作業の最後に作業ツリーを commit する(未 commit の変更が残ると、判定は「commit していない変更がある」で落ちる)。
- 判定が push したかは、この作業では確かめない。報告に、判定の push の有無を PM が見るために、段の commit の SHA を書く。
- 報告(8 行以内): (a) 段の commit の SHA。(b) 除外の 6 件と、main_two.c の扱い。(c) タイマーの赤と緑の出力(1 行ずつ)。(d) P2・P3 の中央値と閾値への判定。(e) smoke の行ごとの結果。(f) 受け入れの結果(通った・落ちた。落ちた場合は落ちた段)。(g) 確認できなかった物(「確認できない」と書く)。実測と推定を分けて書く。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。タイマーのテストのための分岐も入れない。
- Python と OCR を使わない。
- `sleep`・`nohup`・末尾の `&`・先頭の `timeout` を使わない。待つときは、条件で待つ。
- `git stash` を使わない。ブランチを作らない。commit の名義は、環境の設定のまま。commit・所見に AI の行を付けない。`[skip ci]` を書かない。
- `gh workflow run` を打たない。PR #1555 に書き込まない(PR の branch へ push しない・コメント・ラベル・マージ・クローズをしない)。
- 一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。
- 内部の管理用の ID・URL・ベンダーの名前・クラウドの識別子・キーを、ファイル・commit・所見に書かない。
- 判定の push で main が更新されると、`app/`・`lift/`・`ci/` の変更が main の `deploy.yml` を動かす。報告に、その旨を書く。

## 他のタスクとの関係

- `blocked_by` は無い(作成と同時に起動する)。
- #{{269}} も同じ PR を扱う(取り込みステップ階的な方針)。#{{269}} の受け入れが先に通って main に入っていれば、その変更と衝突しうる。衝突したら、`git pull --no-rebase --no-edit` で main を取り込み、両方の変更を残して直し、受け入れを通す。
- 根拠の所見: #{{270}}(測定)・#{{273}}(app の側の原因)・#{{274}}(runtime の側)。
