// R15 (#1408) riff-machine-open. Report (L-066, #1387, #1400): the Riff machine (TOOLS > Riff machine, from the Piano roll's TOOLS menu) opens a window when it
// is started. Expectation: a new top-level window whose caption contains "riff" (the Piano roll's riff machine: "Piano roll - riff machine") appears within 15 s, and the engine is engine-idle 3 s after it.
import { newTops, openMenuLabel, PIANO_ROLL, POPUP, sleep, startDefault, table, tops, waitRow, result } from './common.mjs';

const SCENARIO = {
  name: 'riff-machine-open',
  report: 'R15',
  expect: 'Piano roll > TOOLS > Riff machine: a new top-level window whose caption contains "riff" appears; the engine is engine-idle 3 s after',
  // the window opens and the engine stays idle: the stop on an indirect call (#1429) is closed and no longer seen, so no mark (#1387 is closed on main too)
  expectFail: null,
};
const TOOLS_LABEL = { fx: 0.819, fy: 0.45 };
const RIFF_DOWNS = 4;
const MENU_OPEN_ATTEMPTS = 3;

export function formatRiffFailureDetail(rows = [], before = []) {
  const added = newTops(rows, before).map((w) => `${w.cls}(${JSON.stringify(w.text)}, vis=${w.vis})`);
  const visibleTops = tops(rows)
    .filter((w) => w.vis)
    .slice(0, 8)
    .map((w) => `${w.cls}(${JSON.stringify(w.text)})`);
  const popups = tops(rows)
    .filter((w) => w.cls === POPUP)
    .map((w) => `lid=${w.lid}@(${w.ax},${w.ay}) ${w.w}x${w.h} vis=${w.vis}`);
  return `newTops=[${added.join(', ') || 'none'}]; visibleTops=[${visibleTops.join(', ') || 'none'}]; popups=[${popups.join(', ') || 'none'}]`;
}

const visiblePopupsOf = (rows) => tops(rows).filter((w) => w.cls === POPUP && w.vis);

/**
 * Escape-only popup/modal dismissal (zero stray desktop clicks that could mutate project windows):
 * sends up to `maxEscapes` rounds of focusDesktop() + Escape + settle until 0 visible TQuickPopupMenuWindow rows remain.
 * When `forceEscape` is true (retry attempts), sends at least one Escape even if no popup is listed so unexpected non-popup modals also clear.
 */
export async function dismissPopups(guest, { maxEscapes = 3, settleMs = 300, forceEscape = false } = {}) {
  let rows = await table(guest);
  let remaining = visiblePopupsOf(rows);
  if (remaining.length === 0 && !forceEscape) return { cleared: true, escapes: 0, remaining };
  let escapes = 0;
  for (let i = 1; i <= maxEscapes; i++) {
    await guest.focusDesktop();
    await guest.escape();
    escapes = i;
    if (settleMs > 0) await sleep(settleMs);
    rows = await table(guest);
    remaining = visiblePopupsOf(rows);
    if (remaining.length === 0) return { cleared: true, escapes, remaining };
  }
  return { cleared: remaining.length === 0, escapes, remaining };
}

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    await guest.key('F7', 'F7', 118);
    const pr = await waitRow(guest, (w) => w.cls === PIANO_ROLL && /^Piano roll/.test(w.text), 15000);
    if (!pr.row) return result(false, (await guest.state())?.state ?? null, [...start.notes, 'no Piano roll window after F7']);
    const before = (await table(guest)).map((w) => w.lid);
    const notes = [...start.notes];
    let riff = { row: null, t: [] };
    for (let attempt = 1; attempt <= MENU_OPEN_ATTEMPTS; attempt++) {
      const clear = await dismissPopups(guest, { forceEscape: attempt > 1 });
      if (!clear.cleared) {
        const cur = await table(guest);
        notes.push(`TOOLS pre-open popup dismiss failed on attempt ${attempt} (escapes=${clear.escapes}; ${formatRiffFailureDetail(cur, before)})`);
        return result(false, (await guest.state())?.state ?? null, notes);
      }
      await guest.focusDesktop();
      const pop = await openMenuLabel(guest, TOOLS_LABEL.fx, TOOLS_LABEL.fy);
      if (!pop) {
        const cur = await table(guest);
        notes.push(`TOOLS drop-down did not open on attempt ${attempt} (${formatRiffFailureDetail(cur, before)})`);
        if (attempt < MENU_OPEN_ATTEMPTS && (await guest.state())?.state === 'engine-idle') continue;
        return result(false, (await guest.state())?.state ?? null, notes);
      }
      // Wait briefly for the popup menu to settle and confirm it is still visible before navigating with ArrowDown
      await sleep(300);
      const settled = (await table(guest)).find((w) => !w.child && w.lid === pop.lid && w.cls === POPUP && w.vis);
      if (!settled) {
        const cur = await table(guest);
        notes.push(`TOOLS drop-down dismissed before ArrowDown on attempt ${attempt} (${formatRiffFailureDetail(cur, before)})`);
        if (attempt < MENU_OPEN_ATTEMPTS && (await guest.state())?.state === 'engine-idle') continue;
        return result(false, (await guest.state())?.state ?? null, notes);
      }
      await guest.focusDesktop();
      for (let i = 0; i < RIFF_DOWNS; i++) { await guest.key('ArrowDown', 'ArrowDown', 40); await sleep(250); }
      await guest.key('Enter', 'Enter', 13);
      riff = await waitRow(guest, (w) => !w.child && w.vis && /riff/i.test(w.text) && !before.includes(w.lid), 15000);
      if (riff.row) break;
      if (attempt < MENU_OPEN_ATTEMPTS && (await guest.state())?.state === 'engine-idle') {
        notes.push(`TOOLS attempt ${attempt} did not open Riff machine (${formatRiffFailureDetail(riff.t, before)}); retrying`);
      }
    }
    await sleep(3000);
    const st = (await guest.state())?.state ?? null;
    const opened = riff.row !== null;
    notes.push(
      opened
        ? `Riff machine window: "${riff.row.text}" at guest (${riff.row.ax}, ${riff.row.ay}) ${riff.row.w}x${riff.row.h}; engine ${st}`
        : `Riff machine window: none (${formatRiffFailureDetail(riff.t, before)}); engine ${st}`,
    );
    log(notes.at(-1));
    return result(opened && st === 'engine-idle', st, notes, { opened });
  },
};
