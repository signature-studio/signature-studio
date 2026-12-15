// R22 (Issue #1674) riff-notes-added: the riff machine (Piano roll > TOOLS > Riff machine) puts its riff's notes into the Piano roll's grid.
// Expectation: Accept on the riff window adds the notes, so the grid's picture changes by at least RIFF_MIN_CHANGED pixels; Cancel (the window's close box) changes
// it by none. The thin vertical lines that move in the grid (the playback and the velocity lane's bars) and the grid's cursor column (notesChanged) are left out of the count.
// The engine is engine-idle 3 s after.
import { decodePngRgba } from '../../lib/perceptual.mjs';
import { regionHash } from '../../lib/picture.mjs';
import { blankShare, changedIn, geometry, lidsOf, MAIN, MENU_BAR, openMenuLabel, PIANO_ROLL, picture, POPUP, rect, result, sleep, startDefault, table, tops, under, waitRow } from './common.mjs';
import { dismissPopups, formatRiffFailureDetail } from './r15-riff-machine-open.mjs';

const SCENARIO = {
  name: 'riff-notes-added',
  report: 'R22',
  expect: 'Piano roll > TOOLS > Riff machine: Accept adds the riff notes (the Piano roll grid changes by at least 5000 px, the thin lines and the cursor column left out), Cancel changes none; the engine is engine-idle 3 s after',
  expectFail: null,
  covers: ['windows/piano/riff'],
};
const TOOLS_LABEL = { fx: 0.819, fy: 0.45 };
const RIFF_DOWNS = 4;
const MENU_OPEN_ATTEMPTS = 3;
// the riff window's places, as fractions of its rectangle (the window table): Accept (lower right) and the close box (Cancel). Pressed on HEAD at 4k-dpr1 and 4k-dpr2:
// Accept closes the window with the notes, Cancel closes it with none.
const RIFF_PLACE = { accept: { fx: 0.958, fy: 0.953 }, cancel: { fx: 0.955, fy: 0.03 } };
// the grid of the Piano roll as insets of its window's rectangle (the keys, the ruler and the scroll bars left out): measured on HEAD at DPR 1 (the window 974 x 779 guest px).
// The layout scales with the window, so the insets are fractions of it (the same at DPR 2)
const GRID = { left: 0.023, top: 0.092, right: 0.023, bottom: 0.051 };
// a changed part that is at most LINE_W px wide and at least LINE_H px high is a thin line (the playback line, the velocity lane's bars), not notes.
// A column where at least CURSOR_SHARE of the rectangle's rows changed is a cursor column of the grid (the Piano roll's column left behind when the riff machine closes:
// 47,158 px at DPR 2 in CI on #1676, at a place that differs from run to run), not notes either; it is left out before the parts are counted.
const LINE_W = 24, LINE_H = 60;
const CURSOR_SHARE = 0.8;
// the changed pixels of the grid that count as notes added. Measured on HEAD (one run each; the lines left out): 4k-dpr1: Accept 41,241 px, Cancel 0 px
// (the lines alone changed 11,169 px); 4k-dpr2: Accept 82,493 px, Cancel 0 px (the lines 25,534 px). On the PR branch with the cursor column left out (#1674, one run each):
// 4k-dpr1: Accept 50,865 px, Cancel 0 px; 4k-dpr2: Accept 101,774 px, Cancel 0 px
const RIFF_MIN_CHANGED = 5000;
// Riff window draw/initialization convergence before pressing Cancel or Accept:
// wait until the window's rectangle matches across RIFF_STILL_READS consecutive table reads (300 ms apart), an engine idle turn completes
// after Enter, and RIFF_STILL_READS consecutive matching CSS-resolution clipped pixel hashes (`scale: 'css'` via Playwright's primary session, non-black) confirm
// OnShow, preset combo population, and painting have settled without a 6-9 s full-4K dump, then re-verify the window is still live before clicking.
const RIFF_STILL_READS = 2;
const RIFF_DRAW_MS = 20000;
const BLANK_LIMIT = 0.5;
const CAPTION_DY = 8;
const KEY_SETTLE_MS = 1500;
const CLICK_SETTLE_MS = 1500;
const MAX_PRESS_ATTEMPTS = 2;
const RIFF_OPEN_MS = 20000;
const STUCK_POPUP_MS = 6000;
const MENU_LOOP_BUDGET_MS = 45000;

const gridOf = (r) => ({ x: r.x + GRID.left * r.w, y: r.y + GRID.top * r.h, w: r.w * (1 - GRID.left - GRID.right), h: r.h * (1 - GRID.top - GRID.bottom) });
const insideRect = (q, p) => p.x >= q.x && p.x < q.x + q.w && p.y >= q.y && p.y < q.y + q.h;
const overlaps = (w, g) => w.ax < g.x + g.w && w.ax + w.w > g.x && w.ay < g.y + g.h && w.ay + w.h > g.y;
const keyOf = (r) => `${r.x},${r.y},${r.w},${r.h}`;
const visiblePopupsOf = (rows) => tops(rows).filter((w) => w.cls === POPUP && w.vis);
const findRiffRow = (rows, base = []) => rows.find((w) => !w.child && w.vis && /riff/i.test(w.text) && !base.includes(w.lid)) ?? null;

/**
 * A neutral guest point outside every avoided rectangle (the Piano roll grid, the TOOLS label, open popups):
 * picks the first free corner so openMenuLabel always performs a real pointer move onto TOOLS.
 */
export function neutralPark(gw, gh, avoid = []) {
  const corners = [{ x: gw - 2, y: gh - 2 }, { x: 1, y: gh - 2 }, { x: gw - 2, y: 1 }, { x: 1, y: 1 }];
  return corners.find((p) => !avoid.some((q) => insideRect(q, p))) ?? corners[0];
}

/** True when the last `need` consecutive rectangle comparisons all matched. */
export function settledRun(same, need = RIFF_STILL_READS) {
  return same.length >= need && same.slice(-need).every(Boolean);
}

/** Click coordinates (guest px) for Accept or Cancel (close box) inside the riff window's settled rectangle. */
export function pressPoint(r, accept) {
  const place = accept ? RIFF_PLACE.accept : RIFF_PLACE.cancel;
  return { x: r.x + place.fx * r.w, y: r.y + place.fy * r.h };
}

/** DPR-scaled CSS screenshot clip (`{ x, y, width, height }`) for a guest rectangle `r` inside `#desktop` geometry `g`. */
export function clipRectCss(g, r) {
  const k = g.w > 0 ? g.gw / g.w : 1;
  const x = Math.max(g.x, Math.floor(g.x + r.x / k));
  const y = Math.max(g.y, Math.floor(g.y + r.y / k));
  const maxW = Math.max(1, Math.floor(g.x + g.w - x));
  const maxH = Math.max(1, Math.floor(g.y + g.h - y));
  const width = Math.max(1, Math.min(maxW, Math.ceil(r.w / k)));
  const height = Math.max(1, Math.min(maxH, Math.ceil(r.h / k)));
  return { x, y, width, height };
}

/**
 * Visible windows overlapping the Piano roll grid that can occlude it:
 * - Any non-chrome top-level window (when Piano roll is a child of MAIN, every visible top-level window stacks above it;
 *   when Piano roll is itself top-level, only top-level windows appearing earlier in z-order `rows` stack above it);
 * - Plus, when `baseLids` is provided, any newly opened visible sibling child window not in `baseLids`
 *   (e.g. a Sytrus `TPluginForm` opened by Riff machine; `ss_win_child_lines` lists children in creation order, so pre-existing siblings are excluded).
 */
export function coveringRows(rows, pr, grid, riffLid = null, baseLids = null) {
  const own = new Set([pr.lid, ...under(rows, pr.lid).map((w) => w.lid)]);
  const baseSet = baseLids ? (baseLids instanceof Set ? baseLids : new Set(baseLids)) : null;
  const prIdx = pr.child ? -1 : rows.findIndex((w) => w.lid === pr.lid);
  return rows.filter((w, idx) => {
    if (!w.vis || own.has(w.lid) || w.lid === riffLid) return false;
    if (w.cls === MAIN || w.cls === MENU_BAR || w.cls === POPUP) return false;
    if (!overlaps(w, grid)) return false;
    if (!w.child) return prIdx < 0 || idx < prIdx;
    return baseSet !== null && pr.child && w.parent === pr.parent && !baseSet.has(w.lid);
  });
}

/**
 * Every visible window in `rows` that could intercept a click on Piano roll's caption bar:
 * excludes only Piano roll itself, its descendants, its ancestor chain (parent containers such as MAIN),
 * while keeping caption-only occluders, popups, menu bars, and a still-open Riff machine window.
 */
export function captionBlockerRows(rows, pr) {
  const own = new Set([pr.lid, ...under(rows, pr.lid).map((w) => w.lid)]);
  const byLid = new Map(rows.map((w) => [w.lid, w]));
  const ancestors = new Set();
  for (let p = pr.parent, guard = 0; p !== null && byLid.has(p) && guard++ < 64; p = byLid.get(p).parent) {
    ancestors.add(p);
  }
  return rows.filter((w) => w.vis && !own.has(w.lid) && !ancestors.has(w.lid) && w.cls !== MAIN);
}

/**
 * Finds an uncovered point on the Piano roll's caption bar (guest px) to raise it without landing a stray click on any other visible window.
 * Prefers the visible TNewCaption child when present; returns null if every candidate point is occluded.
 */
export function safeCaptionPoint(pr, blockers = [], capChild = null, k = 1) {
  const bar = capChild && capChild.w > 10 && capChild.h > 4
    ? { x: capChild.ax, y: capChild.ay, w: capChild.w, h: capChild.h }
    : { x: pr.ax, y: pr.ay, w: pr.w, h: Math.max(4, Math.round(CAPTION_DY * 2 * k)) };
  const y = Math.min(pr.ay + Math.max(1, pr.h - 2), Math.round(bar.y + bar.h / 2));
  const coverRects = blockers.map((w) => rect(w));
  for (const fx of [0.5, 0.35, 0.65, 0.25, 0.75]) {
    const pt = { x: Math.round(bar.x + bar.w * fx), y };
    if (!coverRects.some((c) => insideRect(c, pt))) return pt;
  }
  return null;
}

/** Moves the pointer to `away` with a 1 px post-leave nudge so FL Studio clears stale hover-hint text. */
async function parkAt(guest, away) {
  await guest.move(await guest.pointAt(Math.max(0, away.x - 1), away.y));
  await guest.move(await guest.pointAt(away.x, away.y));
}

async function readIdleN(guest) {
  try {
    const n = await guest.ev('(() => { const a = window.__app?.idles; return a && a.length ? a[a.length - 1].n : null; })()');
    return typeof n === 'number' ? n : null;
  } catch {
    return null;
  }
}

async function readLastInputSeq(guest) {
  try {
    const s = await guest.ev('(() => { const r = window.__app?.latency?.records; return r ? (r.length ? r[r.length - 1].seq : 0) : null; })()');
    return typeof s === 'number' ? s : null;
  } catch {
    return null;
  }
}

/** Polls in-page until every input record after `mark` (at least `minCount`) finishes (tIdle or dropped), avoiding Worker ring FIFO inversion. */
export async function waitRecordsDone(guest, mark, minCount = 1, ms = KEY_SETTLE_MS) {
  if (mark === null || typeof guest.ev !== 'function') return true;
  try {
    const ok = await guest.ev(
      `new Promise((resolve) => {
        const t0 = performance.now();
        const check = () => {
          const rs = (window.__app?.latency?.records ?? []).filter((r) => r.seq > ${Number(mark)});
          if (rs.length >= ${Number(minCount)} && rs.every((r) => r.tIdle !== null || r.dropped !== null)) return resolve(true);
          if (performance.now() - t0 >= ${Number(ms)}) return resolve(false);
          setTimeout(check, 5);
        };
        check();
      })`,
      ms + 2000,
    );
    return ok === true;
  } catch {
    return true;
  }
}

/**
 * Dispatches one key press with per-phase input-record settle gating so keyUp never overtakes rawKeyDown
 * and sequential ArrowDown/Enter presses stay strictly ordered under 4K playback load.
 */
export async function sendKeySettled(guest, code, key, vk, settleMs = KEY_SETTLE_MS) {
  const canGate = typeof guest.send === 'function' && (await readLastInputSeq(guest)) !== null;
  if (!canGate) {
    await guest.key(code, key, vk);
    return { gated: false, downOk: true, upOk: true };
  }
  const mDown = await readLastInputSeq(guest);
  await guest.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 0 });
  const downOk = await waitRecordsDone(guest, mDown, 1, settleMs);
  await sleep(20);
  const mUp = await readLastInputSeq(guest);
  await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 0 });
  const upOk = await waitRecordsDone(guest, mUp, 1, settleMs);
  await sleep(20);
  return { gated: true, downOk, upOk };
}

/** Polls in-page until records after `mark` (optionally matching `descPrefix`, at least `minCount`) finish (tIdle or dropped), returning structured counts. */
export async function waitRecordsState(guest, mark, minCount = 1, ms = CLICK_SETTLE_MS, descPrefix = null) {
  if (mark === null || typeof guest.ev !== 'function') {
    return { ok: true, count: minCount, pending: 0, dropped: 0, skipped: true };
  }
  const prefixExpr = descPrefix === null ? 'null' : JSON.stringify(String(descPrefix));
  try {
    const res = await guest.ev(
      `new Promise((resolve) => {
        const t0 = performance.now();
        const prefix = ${prefixExpr};
        const snap = () => {
          const rs = (window.__app?.latency?.records ?? [])
            .filter((r) => r.seq > ${Number(mark)} && (prefix === null || r.desc.startsWith(prefix)));
          const pending = rs.filter((r) => r.tIdle === null && r.dropped === null).length;
          const dropped = rs.filter((r) => r.dropped !== null).length;
          return { ok: rs.length >= ${Number(minCount)} && pending === 0, count: rs.length, pending, dropped };
        };
        const check = () => {
          const s = snap();
          if (s.ok || performance.now() - t0 >= ${Number(ms)}) return resolve(s);
          setTimeout(check, 5);
        };
        check();
      })`,
      ms + 2000,
    );
    if (res && typeof res === 'object') return res;
    return { ok: res === true, count: minCount, pending: 0, dropped: 0 };
  } catch {
    return { ok: false, count: 0, pending: 0, dropped: 0, err: true };
  }
}

/**
 * Classifies latency records emitted by one left click (`button L down` + `button L up`).
 * Marks `valid: true, stalled: false` only when both events were injected and reached idle in order with zero drops/pending and a settled pointer move.
 */
export function evaluateClickRecords(records, { moveOk = true, movePending = 0, moveDropped = 0 } = {}) {
  if (!Array.isArray(records)) {
    return { text: 'err', ordered: false, valid: false, stalled: true, pendingCount: 0, droppedCount: 0, reason: 'error' };
  }
  const pendingCount = records.filter((r) => (r.tInject === null || r.tIdle === null) && r.dropped === null).length;
  const droppedCount = records.filter((r) => r.dropped !== null).length;
  const base = records.find((r) => typeof r.tInject === 'number')?.tInject;
  const fmtRec = (r) => {
    const tag = r.desc.includes(' down ') ? 'd' : r.desc.includes(' up ') ? 'u' : '?';
    if (r.dropped !== null) return `${tag}:drop`;
    if (r.tInject === null) return `${tag}:pend`;
    const rel = `${Math.round(r.tInject - base)}ms`;
    return r.tIdle === null ? `${tag}:${rel}(busy)` : `${tag}:${rel}`;
  };
  const text = records.length === 0 ? 'none' : base === undefined ? `pend(${records.length})` : records.map(fmtRec).join(',');
  if (records.length !== 2) {
    const reason = droppedCount > 0 ? 'dropped' : pendingCount > 0 ? 'pending' : records.length === 0 ? 'no-records' : 'incomplete';
    return { text, ordered: false, valid: false, stalled: reason !== 'no-records', pendingCount, droppedCount, reason };
  }
  if (droppedCount > 0) {
    return { text, ordered: false, valid: false, stalled: true, pendingCount, droppedCount, reason: 'dropped' };
  }
  if (pendingCount > 0) {
    return { text, ordered: false, valid: false, stalled: true, pendingCount, droppedCount, reason: 'pending' };
  }
  const ordered = records[0].desc.includes(' down ')
    && records[1].desc.includes(' up ')
    && typeof records[0].tInject === 'number'
    && typeof records[1].tInject === 'number'
    && records[0].tInject <= records[1].tInject;
  if (!ordered) {
    return { text, ordered: false, valid: false, stalled: true, pendingCount: 0, droppedCount: 0, reason: 'reordered' };
  }
  if (moveDropped > 0) {
    return { text, ordered: true, valid: false, stalled: true, pendingCount: 0, droppedCount: 0, reason: 'move-dropped' };
  }
  if (!moveOk || movePending > 0) {
    return { text, ordered: true, valid: false, stalled: true, pendingCount: 0, droppedCount: 0, reason: 'move-pending' };
  }
  return { text, ordered: true, valid: true, stalled: false, pendingCount: 0, droppedCount: 0, reason: 'ok' };
}

/**
 * Zero-masking retry decision for pressing Riff machine's Cancel or Accept button:
 * never retries after a genuinely valid ordered click on an unmoved window so product regressions fail closed;
 * retries up to `maxAttempts` only when input delivery stalled or the window moved mid-click.
 */
export function decidePressAction({ gone, click, rectChanged = false, attempt = 0, maxAttempts = MAX_PRESS_ATTEMPTS }) {
  if (gone) return 'done';
  if (attempt + 1 >= maxAttempts) return 'fail';
  if (click?.stalled || rectChanged) return 'retry';
  return 'fail';
}

/**
 * Dispatches one left click with per-phase input-record settle gating (move -> down -> up) so mouseReleased
 * does not overtake mousePressed under 4K-dpr2 Riff preview load.
 * If mousePressed records 0 entries (did not reach #desktop), skips mouseReleased so no orphaned release is sent.
 * If mousePressed recorded an entry that stayed pending past `settleMs`, still sends mouseReleased to reset
 * InputTracker's held-button mask before any retry; evaluateClickRecords then marks the attempt `pending`/`reordered` (`stalled: true`).
 */
export async function clickSettled(guest, gx, gy, { settleMs = CLICK_SETTLE_MS, postMoveMs = 50, holdMs = 50, postUpMs = 100 } = {}) {
  const canGate = typeof guest.send === 'function' && typeof guest.pointAt === 'function' && (await readLastInputSeq(guest)) !== null;
  if (!canGate) {
    await guest.click(gx, gy);
    return { gated: false, ordered: true, valid: true, stalled: false, pendingCount: 0, droppedCount: 0, reason: 'ungated', diag: 'ungated' };
  }
  const c = await guest.pointAt(gx, gy);
  const moveMark = await readLastInputSeq(guest);
  await guest.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: 'none', buttons: 0, pointerType: 'mouse' });
  const moveState = await waitRecordsState(guest, moveMark, 0, settleMs);
  if (postMoveMs > 0) await sleep(postMoveMs);
  const clickMark = await readLastInputSeq(guest);
  const t0 = Date.now();
  await guest.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
  const downState = await waitRecordsState(guest, clickMark, 1, settleMs, 'button ');
  const downMs = Date.now() - t0;
  let upTag = 'skip';
  if (downState.count > 0) {
    if (holdMs > 0) await sleep(holdMs);
    const t1 = Date.now();
    await guest.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
    const upState = await waitRecordsState(guest, clickMark, 2, settleMs, 'button ');
    const upMs = Date.now() - t1;
    upTag = upState.ok ? `${upMs}ms` : `to${upMs}ms`;
    if (postUpMs > 0) await sleep(postUpMs);
  }
  const rawRecords = await guest.ev(
    `(() => (window.__app?.latency?.records ?? [])
      .filter((r) => r.seq > ${Number(clickMark)} && r.desc.startsWith('button '))
      .map((r) => ({ desc: r.desc, tInject: r.tInject, tIdle: r.tIdle, dropped: r.dropped })))()`,
  ).catch(() => null);
  const moveOk = Boolean(moveState.ok && moveState.dropped === 0);
  const meta = evaluateClickRecords(rawRecords, { moveOk, movePending: moveState.pending ?? 0, moveDropped: moveState.dropped ?? 0 });
  const dTag = downState.ok ? `${downMs}ms` : `to${downMs}ms`;
  const mPrefix = moveOk ? '' : `move:${moveState.dropped > 0 ? `drop(${moveState.dropped})` : `to(p${moveState.pending ?? 0})`} `;
  const cssSuffix = meta.reason === 'no-records' ? `, css=(${Math.round(c.x)},${Math.round(c.y)})` : '';
  return { gated: true, startMark: moveMark, ...meta, diag: `${mPrefix}d:${dTag},u:${upTag} (inj ${meta.text}, ${meta.reason}${cssSuffix})` };
}

/**
 * Presses Riff machine's Accept or Cancel (close box) button using settle-gated mouse delivery.
 * Re-reads the live window rectangle before each attempt and retries up to `maxAttempts` only when
 * delivery observably stalled or the window moved mid-click.
 */
export async function pressRiffButton(
  guest,
  riff,
  accept,
  {
    maxAttempts = MAX_PRESS_ATTEMPTS,
    settleMs = CLICK_SETTLE_MS,
    retryWaitMs = 2500,
    finalWaitMs = 10000,
    betweenMs = 300,
    clickOpts = {},
  } = {},
) {
  const attempts = [];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0 && betweenMs > 0) await sleep(betweenMs);
    const preRows = await table(guest);
    const liveBefore = preRows.find((w) => !w.child && w.lid === riff.lid && w.vis);
    if (!liveBefore) return { pressed: attempt > 0, gone: true, attempts };
    const curRect = rect(liveBefore);
    const preKey = keyOf(curRect);
    const at = pressPoint(curRect, accept);
    const click = await clickSettled(guest, at.x, at.y, { settleMs, ...clickOpts });
    const waitMs = click.stalled && attempt + 1 < maxAttempts ? retryWaitMs : finalWaitMs;
    const gone = await waitGone(guest, riff.lid, waitMs);
    let rectChanged = false;
    if (!gone) {
      const postRows = await table(guest);
      const liveAfter = postRows.find((w) => !w.child && w.lid === riff.lid && w.vis);
      if (!liveAfter) {
        attempts.push(`#${attempt + 1}@(${Math.round(at.x)},${Math.round(at.y)})[${preKey}]: ${click.diag}`);
        return { pressed: true, gone: true, attempts };
      }
      rectChanged = keyOf(rect(liveAfter)) !== preKey;
    }
    attempts.push(`#${attempt + 1}@(${Math.round(at.x)},${Math.round(at.y)})[${preKey}]: ${click.diag}${rectChanged ? ' rect-moved' : ''}`);
    const action = decidePressAction({ gone, click, rectChanged, attempt, maxAttempts });
    if (action === 'done') return { pressed: true, gone: true, attempts };
    if (action === 'fail') return { pressed: true, gone: false, attempts };
    // Drain any still-pending input from the stalled press before re-checking live table / retrying so a late flush cannot click the Piano roll grid underneath.
    if (click.startMark !== undefined && (click.pendingCount > 0 || click.reason === 'move-pending')) {
      await waitRecordsState(guest, click.startMark, 0, settleMs);
    }
  }
  return { pressed: attempts.length > 0, gone: false, attempts };
}

/**
 * Escape-only dismissal of open TQuickPopupMenuWindow popups before opening TOOLS (zero stray desktop clicks):
 * runs r15's dismissPopups first; if a popup stays visible under slow 4K frames or key-ring contention,
 * retries up to 3 rounds of settle-gated Escape (each polling up to `settleMs` for the popup to close).
 */
export async function clearStuckPopups(guest, { forceEscape = false, settleMs = 2000, base = [], pollMs = 150, extraEscapes = 3 } = {}) {
  const clear = await dismissPopups(guest, { forceEscape });
  if (clear.cleared) return { cleared: true, method: 'dismissPopups', detail: '', keyNotes: [] };
  const initialDetail = formatRiffFailureDetail(await table(guest), base);
  const keyNotes = [];
  const waitCleared = async () => {
    const t0 = Date.now();
    for (;;) {
      const rows = await table(guest);
      if (visiblePopupsOf(rows).length === 0) return { cleared: true, rows };
      if (Date.now() - t0 >= settleMs) return { cleared: false, rows };
      await sleep(pollMs);
    }
  };
  for (let i = 1; i <= extraEscapes; i++) {
    await guest.focusDesktop();
    const k = await sendKeySettled(guest, 'Escape', 'Escape', 27);
    if (!k.gated) keyNotes.push(`esc#${i}:ungated`);
    else if (!k.downOk || !k.upOk) keyNotes.push(`esc#${i}:d=${k.downOk}/u=${k.upOk}`);
    const res = await waitCleared();
    if (res.cleared) return { cleared: true, method: 'settled-escape', detail: initialDetail, keyNotes };
  }
  const finalDetail = formatRiffFailureDetail(await table(guest), base);
  const noteSuffix = keyNotes.length ? `; keys=${keyNotes.join(',')}` : '';
  return { cleared: false, method: 'settled-escape', detail: `${initialDetail}; after settled-escape: ${finalDetail}${noteSuffix}`, keyNotes };
}

/**
 * Fast non-black + pixel-hash sample of a guest rectangle via Playwright's primary-session `page.screenshot({ clip, scale: 'css' })`,
 * falling back directly to `deskDumpBase64(true)` when unavailable.
 * Never calls `Page.captureScreenshot` with `clip` on `guest.cdp` (secondary CDP session): Chromium resets Playwright's primary
 * `deviceScaleFactor: 2` override to `1` on secondary-session clipped captures, triggering `WM_DISPLAYCHANGE 1920x1080` mid-scenario on 4k-dpr2.
 */
async function clippedSample(guest, r) {
  if (typeof guest.page?.screenshot === 'function') {
    try {
      const g = await geometry(guest);
      const clip = clipRectCss(g, r);
      const buf = await guest.page.screenshot({ type: 'png', clip, scale: 'css' });
      const { width, height, rgba } = decodePngRgba(buf);
      const pic = { w: width, h: height, bytes: rgba, stride: width * 4 };
      const full = { x: 0, y: 0, w: width, h: height };
      return { black: blankShare(pic, full), hash: regionHash(pic, full), via: 'clip' };
    } catch {
      // fall back to full compositor dump below
    }
  }
  const pic = await picture(guest);
  return { black: blankShare(pic, r), hash: regionHash(pic, r), via: 'dump', windows: pic.windows };
}

/** the settled picture: the rectangle's pixels are the same in two reads 300 ms apart, or the limit passes (`still` is false then; the picture is read either way) */
async function settledPicture(guest, r, ms = 4000) {
  const t0 = Date.now();
  let pic = await picture(guest);
  for (;;) {
    await sleep(300);
    const next = await picture(guest);
    if (changedIn(pic, next, r).n === 0) return { pic: next, still: true };
    if (Date.now() - t0 >= ms) return { pic: next, still: false };
    pic = next;
  }
}

/** the changed pixels of a rectangle that are not thin lines: the parts (8-connected) at most LINE_W wide and at least LINE_H high are left out */
function notesChanged(a, b, r) {
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(a.w, Math.ceil(r.x + r.w)), y1 = Math.min(a.h, Math.ceil(r.y + r.h));
  const w = Math.max(0, x1 - x0), h = Math.max(0, y1 - y0);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y0 + y) * a.stride + 4 * (x0 + x), j = (y0 + y) * b.stride + 4 * (x0 + x);
    if (a.bytes[i] !== b.bytes[j] || a.bytes[i + 1] !== b.bytes[j + 1] || a.bytes[i + 2] !== b.bytes[j + 2]) mask[y * w + x] = 1;
  }
  const colChanged = new Uint32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) colChanged[x] += mask[y * w + x];
  for (let x = 0; x < w; x++) if (colChanged[x] >= CURSOR_SHARE * h) for (let y = 0; y < h; y++) mask[y * w + x] = 0;
  const seen = new Uint8Array(w * h);
  let notes = 0;
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || seen[s]) continue;
    const stack = [s];
    seen[s] = 1;
    let minX = w, minY = h, maxX = -1, maxY = -1, n = 0;
    while (stack.length > 0) {
      const i = stack.pop();
      const x = i % w, y = (i - x) / w;
      n++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (mask[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    const cw = maxX - minX + 1, ch = maxY - minY + 1;
    if (!(cw <= LINE_W && ch >= LINE_H)) notes += n;
  }
  return notes;
}

/** true when the window is gone from the window table within `ms` (read every 200 ms) */
async function waitGone(guest, lid, ms) {
  for (const t0 = Date.now(); ;) {
    if (!(await table(guest)).some((w) => w.lid === lid && w.vis)) return true;
    if (Date.now() - t0 >= ms) return false;
    await sleep(200);
  }
}

/**
 * Waits until the Riff machine window has settled and drawn before clicking Cancel or Accept:
 * 1) its rectangle is non-zero and identical across RIFF_STILL_READS consecutive table reads (300 ms apart);
 * 2) the engine completed at least one idle turn after `idleMark` and is not stopped;
 * 3) RIFF_STILL_READS consecutive matching CSS-resolution clipped captures (`scale: 'css'` on Playwright's primary session) are non-black (blankShare < BLANK_LIMIT) with identical pixel hashes
 *    (confirming OnShow, preset combo population, and initial paint have converged without triggering Chromium's secondary-CDP DPR reset);
 * 4) a post-capture window check confirms `riff.lid` is still visible at the same rectangle before clicking.
 */
export async function riffDrawn(guest, riff, { ms = RIFF_DRAW_MS, pollMs = 300, idleMark = null } = {}) {
  const t0 = Date.now();
  const sameRect = [];
  const sameHash = [];
  let r = rect(riff), prevKey = keyOf(r), prevHash = null, reads = 0, idleN = null, lastBlack = null, captures = 0;
  for (;;) {
    const rows = await table(guest);
    const w = rows.find((x) => !x.child && x.lid === riff.lid);
    reads++;
    if (!w || !w.vis) return { drawn: false, rect: null, openLid: null, reads, waitedMs: Date.now() - t0, why: 'the riff window is not visible' };
    r = rect(w);
    const key = keyOf(r);
    const rectMatch = r.w > 0 && r.h > 0 && key === prevKey;
    sameRect.push(rectMatch);
    if (!rectMatch) {
      sameHash.length = 0;
      prevHash = null;
    }
    prevKey = key;
    const st = (await guest.state())?.state ?? null;
    if (st === 'error' || st === 'exited') {
      return { drawn: false, rect: r, openLid: riff.lid, reads, waitedMs: Date.now() - t0, why: `engine ${st}` };
    }
    idleN = await readIdleN(guest);
    const idleAdvanced = idleMark === null || idleN === null || idleN > idleMark;
    if (settledRun(sameRect) && st === 'engine-idle' && idleAdvanced) {
      const sample = await clippedSample(guest, r);
      captures++;
      lastBlack = sample.black;
      const confirmRows = sample.windows ?? (await table(guest));
      const live = confirmRows.find((x) => !x.child && x.lid === riff.lid && x.vis);
      if (!live) {
        return { drawn: false, rect: null, openLid: null, reads, waitedMs: Date.now() - t0, why: 'the riff window closed during draw check' };
      }
      const liveRect = rect(live);
      if (keyOf(liveRect) !== key) {
        prevKey = keyOf(liveRect);
        sameRect.push(false);
        sameHash.length = 0;
        prevHash = null;
      } else if (sample.black >= BLANK_LIMIT) {
        sameHash.push(false);
        prevHash = null;
      } else {
        if (prevHash !== null) sameHash.push(sample.hash === prevHash);
        prevHash = sample.hash;
        if (settledRun(sameHash)) {
          const idleNote = idleMark !== null && idleN === null ? ', idle-hook-unavailable' : '';
          return { drawn: true, rect: liveRect, openLid: riff.lid, reads, waitedMs: Date.now() - t0, why: `settled (${sample.via}, ${captures} captures${idleNote})` };
        }
      }
    }
    if (Date.now() - t0 >= ms) {
      const detail = lastBlack !== null && lastBlack >= BLANK_LIMIT
        ? `mostly black (black share ${lastBlack.toFixed(2)})`
        : captures > 0
          ? `picture did not settle in ${ms} ms (${captures} captures, rectangle ${key})`
          : `not settled in ${ms} ms (idle ${idleN}, rectangle ${key}, ${reads} table reads)`;
      return { drawn: false, rect: r, openLid: riff.lid, reads, waitedMs: Date.now() - t0, why: detail };
    }
    if (pollMs > 0) await sleep(pollMs);
  }
}

/**
 * Ensures the Piano roll is unobstructed before reading the post-close grid picture:
 * only clicks a caption point verified free of EVERY other visible window (including caption-only occluders and a still-open riff window),
 * never clicks unconditionally, and re-reads the window table with `baseLids` afterwards to verify post-raise state.
 */
export async function frontPianoRoll(guest, ctx, riffLid, baseLids = null, { settleMs = 300 } = {}) {
  const rows = await table(guest);
  const pr = rows.find((w) => w.lid === ctx.prLid);
  if (!pr || !pr.vis) return { visible: false, raised: false, clicked: false, covering: [], afterCovering: [] };
  const covering = coveringRows(rows, pr, ctx.area, riffLid, baseLids);
  const labelOf = (w) => `${w.cls}(${JSON.stringify(w.text)})`;
  if (covering.length === 0) return { visible: true, raised: false, clicked: false, covering: [], afterCovering: [] };
  const capChild = rows.find((w) => w.child && w.vis && w.parent === pr.lid && w.cls === 'TNewCaption' && w.w > 10 && w.h > 4) ?? null;
  let k = ctx.k ?? 1;
  if (ctx.k === undefined) {
    const g = await geometry(guest).catch(() => null);
    if (g && g.w > 0) k = g.gw / g.w;
  }
  const blockers = captionBlockerRows(rows, pr);
  const pt = safeCaptionPoint(pr, blockers, capChild, k);
  if (!pt) {
    return { visible: true, raised: false, clicked: false, covering: covering.map(labelOf), afterCovering: covering.map(labelOf) };
  }
  await clickSettled(guest, pt.x, pt.y);
  if (settleMs > 0) await sleep(settleMs);
  const afterRows = await table(guest);
  const afterPr = afterRows.find((w) => w.lid === ctx.prLid);
  const afterCovering = afterPr && afterPr.vis ? coveringRows(afterRows, afterPr, ctx.area, riffLid, baseLids) : covering;
  return {
    visible: Boolean(afterPr?.vis),
    raised: Boolean(afterPr?.vis) && afterCovering.length === 0,
    clicked: true,
    covering: covering.map(labelOf),
    afterCovering: afterCovering.map(labelOf),
  };
}

/**
 * Waits for a new visible top-level Riff machine window up to `ms`, bailing out early after `stuckMs`
 * of consecutive IDLE time (`idleSince`) ONLY when the TOOLS drop-down (`popLid`) is still visibly open
 * and the engine is not busy executing Enter (`!engine-running` and 0 pending input records after `enterMark`),
 * preventing premature bailout while FL Studio synchronously loads Sytrus + Riff machine presets on slow CI runners.
 */
export async function waitRiffWindow(guest, base, popLid, ms = RIFF_OPEN_MS, stuckMs = STUCK_POPUP_MS, { enterMark = null, pollMs = 300 } = {}) {
  const t0 = Date.now();
  let idleSince = null;
  for (;;) {
    const t = await table(guest);
    const hit = findRiffRow(t, base);
    if (hit) return { row: hit, t, stuckPopup: false };
    const now = Date.now();
    if (now - t0 >= ms) return { row: null, t, stuckPopup: false };
    if (t.some((w) => !w.child && w.lid === popLid && w.cls === POPUP && w.vis)) {
      const st = typeof guest.state === 'function' ? ((await guest.state().catch(() => null))?.state ?? null) : null;
      const busyState = st === 'engine-running';
      const recState = enterMark !== null ? await waitRecordsState(guest, enterMark, 0, 0) : null;
      const busyInput = Boolean(recState && recState.pending > 0);
      if (busyState || busyInput) {
        idleSince = null;
      } else {
        if (idleSince === null) idleSince = now;
        if (now - idleSince >= stuckMs) return { row: null, t, stuckPopup: true };
      }
    } else {
      idleSince = null;
    }
    if (pollMs > 0) await sleep(pollMs);
  }
}

const idle = (diag, still) => ({ opened: false, pressed: false, gone: false, still, changed: 0, label: null, drawn: null, press: [], front: null, openLid: null, diag });

/**
 * One run of the riff machine from TOOLS: accept true presses the riff window's Accept place, false its close box (Cancel).
 * The pointer rests on a neutral corner of the guest (off the grid and off the TOOLS label) between snapshots and menu opens.
 * `before` reuses the unobstructed grid picture left by Cancel so Accept avoids back-to-back 4K full-desk dumps.
 */
async function riffOnce(guest, ctx, accept, before = null) {
  const { area } = ctx;
  const bar = (await table(guest)).find((w) => w.cls === MENU_BAR && w.child && w.ay < 60);
  if (!bar) return idle('the menu bar is not in the window table', false);
  const label = { x: bar.ax + TOOLS_LABEL.fx * bar.w, y: bar.ay + TOOLS_LABEL.fy * bar.h };
  const g = await geometry(guest);
  ctx.k = g.w > 0 ? g.gw / g.w : 1;
  const away = neutralPark(g.gw, g.gh, [area, { x: label.x - 20, y: label.y - 10, w: 40, h: 20 }]);
  await parkAt(guest, away);
  const pre = before ?? (await settledPicture(guest, area));
  const baseRows = await table(guest);
  const base = lidsOf(baseRows);
  const baseSet = new Set(base);
  const diag = [];
  let riff = null;
  let enterIdleMark = null;
  const menuT0 = Date.now();
  for (let attempt = 1; attempt <= MENU_OPEN_ATTEMPTS && riff === null; attempt++) {
    if (attempt > 1) {
      const late = findRiffRow(await table(guest), base);
      if (late) {
        riff = late;
        diag.push(`attempt ${attempt}: Riff machine opened late`);
        break;
      }
      if (Date.now() - menuT0 >= MENU_LOOP_BUDGET_MS) {
        diag.push(`attempt ${attempt}: skipped (menu retry budget ${MENU_LOOP_BUDGET_MS} ms exhausted)`);
        break;
      }
    }
    const clear = await clearStuckPopups(guest, { forceEscape: attempt > 1, base });
    if (!clear.cleared) {
      diag.push(`attempt ${attempt}: popups not dismissed (${clear.detail})`);
      break;
    }
    if (clear.method !== 'dismissPopups') {
      const kSuffix = clear.keyNotes.length ? `; keys=${clear.keyNotes.join(',')}` : '';
      diag.push(`attempt ${attempt}: popup cleared via ${clear.method} (${clear.detail}${kSuffix})`);
    }
    // If retry Escape closed Piano roll (TEventEditForm), reopen it with F7 before opening TOOLS.
    const prNow = (await table(guest)).find((w) => w.lid === ctx.prLid);
    if (!prNow || !prNow.vis) {
      await guest.focusDesktop();
      await sendKeySettled(guest, 'F7', 'F7', 118);
      const prRe = await waitRow(guest, (w) => w.cls === PIANO_ROLL && w.vis && /^Piano roll/.test(w.text), 10000);
      if (prRe.row) ctx.prLid = prRe.row.lid;
    }
    await parkAt(guest, away);
    await guest.focusDesktop();
    const openMark = await readLastInputSeq(guest);
    const pop = await openMenuLabel(guest, TOOLS_LABEL.fx, TOOLS_LABEL.fy);
    if (!pop) {
      diag.push(`attempt ${attempt}: TOOLS drop-down did not open (${formatRiffFailureDetail(await table(guest), base)})`);
      continue;
    }
    await sleep(300);
    const settled = (await table(guest)).find((w) => !w.child && w.lid === pop.lid && w.cls === POPUP && w.vis);
    if (!settled) {
      diag.push(`attempt ${attempt}: TOOLS drop-down dismissed before ArrowDown (${formatRiffFailureDetail(await table(guest), base)})`);
      continue;
    }
    const openDrained = await waitRecordsDone(guest, openMark, 0, KEY_SETTLE_MS);
    const keyAnomalies = [];
    if (!openDrained) keyAnomalies.push('openMenu:timeout');
    await guest.focusDesktop();
    for (let i = 0; i < RIFF_DOWNS; i++) {
      const kd = await sendKeySettled(guest, 'ArrowDown', 'ArrowDown', 40);
      if (!kd.gated) keyAnomalies.push(`down#${i + 1}:ungated`);
      else if (!kd.downOk || !kd.upOk) keyAnomalies.push(`down#${i + 1}:d=${kd.downOk}/u=${kd.upOk}`);
      await sleep(250);
    }
    enterIdleMark = await readIdleN(guest);
    const enterMark = await readLastInputSeq(guest);
    const ke = await sendKeySettled(guest, 'Enter', 'Enter', 13);
    if (!ke.gated) keyAnomalies.push('enter:ungated');
    else if (!ke.downOk || !ke.upOk) keyAnomalies.push(`enter:d=${ke.downOk}/u=${ke.upOk}`);
    const hit = await waitRiffWindow(guest, base, pop.lid, RIFF_OPEN_MS, STUCK_POPUP_MS, { enterMark });
    if (hit.row) {
      riff = hit.row;
      if (keyAnomalies.length) diag.push(`attempt ${attempt}: key settle notes [${keyAnomalies.join(',')}]`);
    } else {
      const kSuffix = keyAnomalies.length ? `; keys=[${keyAnomalies.join(',')}]` : '';
      diag.push(`attempt ${attempt}: ${hit.stuckPopup ? 'TOOLS drop-down kept keys' : 'no Riff machine window'} (${formatRiffFailureDetail(hit.t, base)}${kSuffix})`);
    }
  }
  if (riff === null) {
    const lateAfter = findRiffRow(await table(guest), base);
    if (lateAfter) {
      riff = lateAfter;
      diag.push('Riff machine opened late after menu loop');
    }
  }
  if (riff === null) return idle(diag.join('; '), pre.still);
  const drawn = await riffDrawn(guest, riff, { idleMark: enterIdleMark });
  if (!drawn.drawn) {
    diag.push(`no press: the riff window is not drawn (${drawn.why}${drawn.openLid ? `; openLid=${drawn.openLid}` : ''})`);
    let cleaned = true;
    if (drawn.openLid) {
      await guest.focusDesktop();
      await sendKeySettled(guest, 'Escape', 'Escape', 27);
      cleaned = await waitGone(guest, drawn.openLid, 2000);
    }
    return { ...idle(diag.join('; '), pre.still), opened: true, label: riff.text, drawn, front: null, openLid: cleaned ? null : drawn.openLid };
  }
  const press = await pressRiffButton(guest, riff, accept);
  const { pressed, gone } = press;
  await sleep(3000);
  await parkAt(guest, away);
  const front = await frontPianoRoll(guest, ctx, gone ? riff.lid : null, baseSet);
  await parkAt(guest, away);
  const after = await settledPicture(guest, area);
  return { opened: true, pressed, gone, still: pre.still, changed: notesChanged(pre.pic, after.pic, area), label: riff.text, drawn, press: press.attempts, front, after, openLid: gone ? null : riff.lid, diag: diag.join('; ') };
}

const detailOf = (press, r) => [
  `riff machine (${press}) detail: drawn ${r.drawn ? `${r.drawn.drawn} after ${r.drawn.waitedMs} ms in ${r.drawn.reads} reads (${r.drawn.why})` : 'n/a'}`,
  `click ${r.press?.length ? r.press.join(' | ') : 'n/a'}`,
  `Piano roll visible ${r.front?.visible ?? 'n/a'}, raised ${r.front?.raised ?? 'n/a'}, covered by ${r.front?.covering.join(', ') || 'none'}`,
  `menu ${r.diag || 'opened at the first attempt'}`,
].join('; ');

/**
 * Runs the Accept phase after Cancel unless Cancel left the Riff machine modal still visibly open (`cancel.openLid !== null`):
 * - When `cancel.openLid === null` (Cancel closed normally, or failed to draw with no modal left open), runs `runAccept(reuseBefore)`.
 * - When `cancel.openLid !== null`, cleans up via `focusDesktop` + settle-gated `Escape` (matching the draw-failure cleanup path)
 *   and skips Accept instead of running blind over a stale modal (`cancel.gone` remains false so `ok` fails closed).
 */
export async function runAcceptAfterCancel(guest, cancel, runAccept, { cleanupMs = 2000 } = {}) {
  let openLid = cancel.openLid ?? null;
  let leaked = false;
  if (openLid === null && !cancel.gone && typeof guest.ev === 'function') {
    const late = findRiffRow(await table(guest).catch(() => []));
    if (late) {
      openLid = late.lid;
      leaked = true;
    }
  }
  if (openLid !== null) {
    await guest.focusDesktop();
    await sendKeySettled(guest, 'Escape', 'Escape', 27);
    const cleanupClosed = await waitGone(guest, openLid, cleanupMs);
    if (leaked && cleanupClosed) return runAccept(null);
    const why = leaked ? 'leaked late Riff machine' : 'Cancel left Riff machine open';
    return { ...idle(`skipped: ${why} (lid=${openLid}, cleanupEsc=${cleanupClosed})`, false), label: 'skipped' };
  }
  const reuseBefore = cancel.front?.visible && cancel.front.afterCovering.length === 0 ? (cancel.after ?? null) : null;
  return runAccept(reuseBefore);
}

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    await guest.key('F7', 'F7', 118);
    const pr = await waitRow(guest, (w) => w.cls === PIANO_ROLL && /^Piano roll/.test(w.text), 15000);
    if (!pr.row) return result(false, (await guest.state())?.state ?? null, [...start.notes, 'no Piano roll window after F7']);
    const ctx = { area: gridOf(rect(pr.row)), prLid: pr.row.lid };
    const notes = [...start.notes];
    const cancel = await riffOnce(guest, ctx, false);
    const accept = await runAcceptAfterCancel(guest, cancel, (reuseBefore) => riffOnce(guest, ctx, true, reuseBefore));
    const state = (await guest.state())?.state ?? null;
    const ok = cancel.opened && cancel.pressed && cancel.gone && cancel.changed < RIFF_MIN_CHANGED
      && accept.opened && accept.pressed && accept.gone && accept.changed >= RIFF_MIN_CHANGED && state === 'engine-idle';
    notes.push(`riff machine control (Cancel, close box): "${cancel.label}" opened ${cancel.opened}, closed ${cancel.gone}, grid changed ${cancel.changed} px (must be under ${RIFF_MIN_CHANGED}; the picture still before ${cancel.still})`);
    notes.push(detailOf('Cancel', cancel));
    const acceptLine = `riff machine (Accept): "${accept.label}" opened ${accept.opened}, closed ${accept.gone}, grid changed ${accept.changed} px (need ${RIFF_MIN_CHANGED}; the picture still before ${accept.still}); engine ${state}`;
    notes.push(acceptLine);
    notes.push(detailOf('Accept', accept));
    log(acceptLine);
    return result(ok, state, notes, { cancel: { changed: cancel.changed }, accept: { changed: accept.changed } });
  },
};
