import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyKeyDelivery,
  DBLCLICK_DOWN2_CAP_MS,
  DBLCLICK_PHASE_CAP_MS,
  DBLCLICK_VALID_MS,
  dblclickPhaseWaitMs,
  decideDblclickAction,
  decideTypingAction,
  evaluateDblclickRecords,
} from '../lib/mixer.mjs';

const btnRec = (kind, tInject, dropped = null) => ({
  desc: `button L ${kind} at screen (2200, 961)`,
  tInject,
  tIdle: tInject === null ? null : tInject + 20,
  dropped,
});

test('dblclickPhaseWaitMs bounds d1 and u1 settle waits strictly inside DOUBLE_CLICK_MS', () => {
  // Both pre-down2 phases stay strictly below Worker INLINE_GIVEUP_MS (150 ms)
  // and their sum never exceeds DBLCLICK_DOWN2_CAP_MS (180 ms << 500 ms).
  assert.ok(DBLCLICK_PHASE_CAP_MS < 150);
  assert.ok(DBLCLICK_DOWN2_CAP_MS < DBLCLICK_VALID_MS);
  assert.equal(dblclickPhaseWaitMs(0, 0), DBLCLICK_PHASE_CAP_MS);
  assert.equal(dblclickPhaseWaitMs(0, 120), DBLCLICK_DOWN2_CAP_MS - 120);
  assert.equal(dblclickPhaseWaitMs(1, 35), DBLCLICK_PHASE_CAP_MS);
  assert.equal(dblclickPhaseWaitMs(1, 105), DBLCLICK_DOWN2_CAP_MS - 105);
  assert.equal(dblclickPhaseWaitMs(1, DBLCLICK_DOWN2_CAP_MS + 40), 0);
  // d2 -> u2 is bounded so u2 dispatches promptly; u2 gets full post-click settle window.
  assert.equal(dblclickPhaseWaitMs(2, 200), DBLCLICK_PHASE_CAP_MS);
  assert.equal(dblclickPhaseWaitMs(3, 250), 5000);
});

test('evaluateDblclickRecords accepts valid ordered double-clicks inside 450 ms', () => {
  // Replay PR #2043 Att 2 healthy timing (inj d:0, u:40, d:76, u:835).
  const fast = evaluateDblclickRecords([
    btnRec('down', 1000),
    btnRec('up', 1040),
    btnRec('down', 1076),
    btnRec('up', 1835),
  ]);
  assert.equal(fast.ordered, true);
  assert.equal(fast.injDt, 76);
  assert.equal(fast.valid, true);
  assert.equal(fast.stalled, false);
  assert.equal(fast.pendingCount, 0);
  assert.equal(fast.reason, 'ok');
  assert.equal(fast.text, 'd:0ms,u:40ms,d:76ms,u:835ms');

  // Replay PR #2041 timing (injDt = 376 ms <= 450 ms): valid, must never trigger retry.
  const border = evaluateDblclickRecords([
    btnRec('down', 2000),
    btnRec('up', 2191),
    btnRec('down', 2376),
    btnRec('up', 2549),
  ]);
  assert.equal(border.valid, true);
  assert.equal(border.stalled, false);
  assert.equal(border.injDt, 376);
});

test('evaluateDblclickRecords detects CI slow (>450 ms), trapped pending, reordered, dropped, and incomplete pairs', () => {
  // Replay main 49192994088 Att 1 (injDt = 503 ms) and PR #1964 Att 2 (injDt = 595 ms).
  const slow503 = evaluateDblclickRecords([
    btnRec('down', 1000),
    btnRec('up', 1177),
    btnRec('down', 1503),
    btnRec('up', 1712),
  ]);
  assert.equal(slow503.ordered, true);
  assert.equal(slow503.injDt, 503);
  assert.equal(slow503.valid, false);
  assert.equal(slow503.stalled, true);
  assert.equal(slow503.pendingCount, 0);
  assert.equal(slow503.reason, 'slow');

  // Replay PR #1964 job 151883377021 Att 1 (d2 trapped pending while u2 injected at 5488 ms).
  const pendD2 = evaluateDblclickRecords([
    btnRec('down', 1000),
    btnRec('up', 1222),
    btnRec('down', null),
    btnRec('up', 6488),
  ]);
  assert.equal(pendD2.ordered, false);
  assert.equal(pendD2.valid, false);
  assert.equal(pendD2.stalled, true);
  assert.equal(pendD2.pendingCount, 1);
  assert.equal(pendD2.reason, 'pending');
  assert.equal(pendD2.text, 'd:0ms,u:222ms,d:pend,u:5488ms');

  // Replay PR #1964 Att 3 (d1 and u1 trapped pending while d2/u2 went inline).
  const pendFirstClick = evaluateDblclickRecords([
    btnRec('down', null),
    btnRec('up', null),
    btnRec('down', 5000),
    btnRec('up', 5213),
  ]);
  assert.equal(pendFirstClick.stalled, true);
  assert.equal(pendFirstClick.pendingCount, 2);
  assert.equal(pendFirstClick.reason, 'pending');
  assert.equal(pendFirstClick.text, 'd:pend,u:pend,d:0ms,u:213ms');

  // Reordered pre-#2041 injection timestamps (u1 overtook d1).
  const reordered = evaluateDblclickRecords([
    btnRec('down', 1100),
    btnRec('up', 1050),
    btnRec('down', 1200),
    btnRec('up', 1250),
  ]);
  assert.equal(reordered.ordered, false);
  assert.equal(reordered.stalled, true);
  assert.equal(reordered.pendingCount, 0);
  assert.equal(reordered.reason, 'reordered');

  // Dropped event or incomplete/error capture.
  const dropped = evaluateDblclickRecords([
    btnRec('down', 1000),
    btnRec('up', 1040),
    btnRec('down', null, 'queue full'),
    btnRec('up', 1090),
  ]);
  assert.equal(dropped.stalled, true);
  assert.equal(dropped.droppedCount, 1);
  assert.equal(dropped.reason, 'dropped');

  assert.equal(evaluateDblclickRecords([]).reason, 'incomplete');
  assert.equal(evaluateDblclickRecords(null).reason, 'error');
});

test('classifyKeyDelivery separates clean delivery, desktop focus loss (with skipped keyUp), and Worker queue trapping', () => {
  const ok = classifyKeyDelivery(
    { ok: true, count: 1, pending: 0, dropped: 0 },
    { ok: true, count: 1, pending: 0, dropped: 0 },
  );
  assert.deepEqual(ok, { ok: true, focusLost: false, trapped: false, diag: 'd:ok/u:ok' });

  // Focus drifted off #desktop before keydown: 0 records emitted and keyUp skipped.
  const lost = classifyKeyDelivery(
    { ok: false, count: 0, pending: 0, dropped: 0 },
    { ok: false, count: 0, pending: 0, dropped: 0, skipped: true },
  );
  assert.deepEqual(lost, { ok: false, focusLost: true, trapped: false, diag: 'd:to(0)/u:skip' });

  // Replay main 49309405848 (key "l" d:to/u:ok, pending 1).
  const trappedDown = classifyKeyDelivery(
    { ok: false, count: 1, pending: 1, dropped: 0 },
    { ok: true, count: 1, pending: 0, dropped: 0 },
  );
  assert.deepEqual(trappedDown, { ok: false, focusLost: false, trapped: true, diag: 'd:to(p1)/u:ok' });

  // Replay PR #2081 49337275864 (key "l" d:to/u:to, pending 2).
  const trappedBoth = classifyKeyDelivery(
    { ok: false, count: 1, pending: 1, dropped: 0 },
    { ok: false, count: 1, pending: 1, dropped: 0 },
  );
  assert.deepEqual(trappedBoth, { ok: false, focusLost: false, trapped: true, diag: 'd:to(p1)/u:to(p1)' });
});

test('decideTypingAction fails immediately on focus loss or clean undrawn key, and reopens once only on queue trap', () => {
  // Character drew -> advance.
  assert.equal(decideTypingAction({ drew: true, keyRes: { ok: true, focusLost: false, trapped: false }, session: 0, maxSessions: 2 }), 'next');

  // CRITICAL (decision 0260): focus loss MUST fail immediately without silent refocus or reopen.
  assert.equal(decideTypingAction({ drew: false, keyRes: { ok: false, focusLost: true, trapped: false }, session: 0, maxSessions: 2 }), 'fail');

  // Cleanly delivered key that did not draw -> product failure, never reopen.
  assert.equal(decideTypingAction({ drew: false, keyRes: { ok: true, focusLost: false, trapped: false }, session: 0, maxSessions: 2 }), 'fail');

  // Trapped in Worker driver.queue (main 49309405848 / PR #2081 49337275864) -> reopen once, then fail on final session.
  assert.equal(decideTypingAction({ drew: false, keyRes: { ok: false, focusLost: false, trapped: true }, session: 0, maxSessions: 2 }), 'reopen');
  assert.equal(decideTypingAction({ drew: false, keyRes: { ok: false, focusLost: false, trapped: true }, session: 1, maxSessions: 2 }), 'fail');
});

test('decideDblclickAction preserves zero-masking invariant, bounds total deliveries to 3, and recovers cleanly on host stalls', () => {
  // Picker closed -> done regardless of stall metadata.
  assert.equal(decideDblclickAction({ closed: true, meta: { stalled: true, pendingCount: 1 }, attempt: 0, session: 0, totalDeliveries: 1 }), 'done');

  // CRITICAL: valid ordered <=450 ms double-click that did not close the picker MUST fail immediately (never retry/reopen).
  assert.equal(decideDblclickAction({ closed: false, meta: { stalled: false, valid: true, pendingCount: 0 }, attempt: 0, maxAttempts: 2, session: 0, maxSessions: 2, totalDeliveries: 1, maxTotalDeliveries: 3 }), 'fail');

  // Trapped pending button event (pre-#2041) -> reopen F8 immediately to flush driver.queue on onEngineIdle.
  assert.equal(decideDblclickAction({ closed: false, meta: { stalled: true, pendingCount: 1, reason: 'pending' }, attempt: 0, maxAttempts: 2, session: 0, maxSessions: 2, totalDeliveries: 1, maxTotalDeliveries: 3 }), 'reopen');
  assert.equal(decideDblclickAction({ closed: false, meta: { stalled: true, pendingCount: 1, reason: 'pending' }, attempt: 0, maxAttempts: 2, session: 1, maxSessions: 2, totalDeliveries: 2, maxTotalDeliveries: 3 }), 'fail');

  // Clean slow spike (no trapped event) -> retry in place, then reopen F8, capped at 3 total deliveries.
  assert.equal(decideDblclickAction({ closed: false, meta: { stalled: true, pendingCount: 0, reason: 'slow' }, attempt: 0, maxAttempts: 2, session: 0, maxSessions: 2, totalDeliveries: 1, maxTotalDeliveries: 3 }), 'retry');
  assert.equal(decideDblclickAction({ closed: false, meta: { stalled: true, pendingCount: 0, reason: 'slow' }, attempt: 1, maxAttempts: 2, session: 0, maxSessions: 2, totalDeliveries: 2, maxTotalDeliveries: 3 }), 'reopen');
  assert.equal(decideDblclickAction({ closed: false, meta: { stalled: true, pendingCount: 0, reason: 'slow' }, attempt: 0, maxAttempts: 2, session: 1, maxSessions: 2, totalDeliveries: 3, maxTotalDeliveries: 3 }), 'fail');
});
