// Trace the Theme grid in installer order without judging whether a theme applied.
import { windowTable } from '../../lib/common.mjs';
import { absoluteRect, subtree } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { openSettingsPage, themeOrderNames, tilePoint } from '../../lib/visual.mjs';
import { pictureHash } from '../regression/common.mjs';

const THEMES = themeOrderNames();
const THEME_COUNT = 13;
const LOG_MARK = '(() => { const lines = window.__app.engineLog(); return { length: lines.length, tail: lines.slice(-20) }; })()';
const stopped = (status) => status?.state === 'error' || status?.state === 'exited';
const errorText = (error) => String(error?.message ?? error).slice(0, 300);

async function findTile(guest, tile) {
  const t = await windowTable(guest);
  const top = t.top.find((w) => w.cls === 'TMIDIForm');
  const sheet = top && t.children.find((w) => w.parent === top.lid && w.vis && w.cls === 'TVectorSheet' && w.text === 'Theme');
  const kids = sheet ? subtree(t, sheet.lid) : [];
  const grid = kids.find((w) => w.cls === 'TQuickStringGrid');
  const scroller = kids.find((w) => w.cls === 'TQuickScrollBoxScroller');
  return grid && scroller ? tilePoint(guest, absoluteRect(t, grid.lid), absoluteRect(t, scroller.lid), tile) : null;
}

// Length alone loses new lines once the app's bounded log starts dropping old ones.
async function readLog(guest, mark) {
  return guest.ev(`(() => {
    const lines = window.__app.engineLog();
    const mark = ${JSON.stringify(mark)};
    let from = mark?.length ?? 0;
    if (mark?.tail.length) {
      for (; from >= mark.tail.length; from--) {
        if (mark.tail.every((line, i) => lines[from - mark.tail.length + i] === line)) break;
      }
      if (from < mark.tail.length) from = null;
    }
    return {
      summary: {
        count: from === null || !mark ? null : lines.length - from,
        latest: lines.slice(Math.max(from ?? 0, lines.length - 5)).map((line) => line.slice(0, 300)),
      },
      tail: lines.slice(-20),
    };
  })()`);
}

async function traceTile(guest, tile, name) {
  const row = { tile, name, found: null, state: null, hashChanged: null, newLog: null };
  let mark = null, before = null, status = null;
  try {
    const point = await findTile(guest, tile);
    row.found = point !== null;
    if (point) {
      await sleep(1000);
      before = await pictureHash(guest).catch(() => null);
    }
    status = await guest.state();
    if (point && status && !stopped(status)) {
      mark = await guest.ev(LOG_MARK);
      await guest.click(point.x, point.y);
      // Use R10's observation window, but capture the log without waiting out that window on exit.
      const deadline = Date.now() + 3000;
      do {
        status = await guest.state();
        if (!status || stopped(status) || Date.now() >= deadline) break;
        await sleep(250);
      } while (true);
    }
  } catch (error) {
    row.observationError = errorText(error);
    status = await guest.state().catch(() => null);
  }
  row.state = status?.state ?? null;
  if (mark || stopped(status) || !status) {
    const trace = await readLog(guest, mark).catch(() => null);
    if (mark) row.newLog = trace?.summary ?? null;
    if (stopped(status) || !status) {
      row.stop = { exit: status?.exit ?? null, error: status?.error ?? null, logTail: trace?.tail ?? null };
      if (!trace && mark) row.stop.lastReadableLogTail = mark.tail;
    }
  }
  if (mark && before !== null && status) {
    const after = await pictureHash(guest).catch(() => null);
    if (after !== null) row.hashChanged = before !== after;
  }
  return row;
}

export default defineScenario({
  id: 'visual/diag-theme-switch-trace',
  covers: [],
  displays: ['4k-dpr1'],
  ownPage: true,
  async run({ guest, log }) {
    await openSettingsPage(guest, 'Theme');
    const notes = [];
    let stoppedAt = null, engineState = null;
    for (const [i, name] of THEMES.entries()) {
      const tile = i + 1;
      // Preserve the original failure; do not restart the engine or claim that later tiles were pressed.
      const row = stoppedAt === null ? await traceTile(guest, tile, name) : { tile, name, notAttemptedAfterTile: stoppedAt };
      if (stoppedAt === null) {
        engineState = row.state;
        if (row.stop) stoppedAt = tile;
      }
      notes.push(JSON.stringify(row));
      log(notes.at(-1));
    }
    return { ok: notes.length === THEME_COUNT, engineState, notes };
  },
});
