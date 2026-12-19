// visual/theme-switch-stop-probe: a diagnosis, not a judgement (Issue #2495): ok is always true. The Settings window's Theme page: the 13 themes are chosen in turn
// (their tiles are pressed in the page's order, the page stays open) for up to 3 rounds (39 switches). The run ends at the first stop of the engine, at an exception of
// the probe, or when the engine's state cannot be read. A Theme page or tile that is not found is noted and the next switch goes on (as in R10).
// Before and after each switch: the engine's state, its stand-in and its error, and whether the picture changed. The stop is recorded once, with the theme and the serial
// number of the switch that preceded it. Its exception, SIGABRT line, stop line and exit are written as the engine's own text; a fact that cannot be read is written as
// '確認できない'. Nothing here repairs the engine: a stop still counts as engineStops in run.mjs, so the harness's own rule fails the acceptance when it happens.
// The probe runs on the shared page: when the engine is alive afterwards, the Theme is set back to the default (ensure tracks the default, so it is the tracked state again).
import { defineScenario } from '../../lib/scenario.mjs';
import { picture, windowTable } from '../../lib/common.mjs';
import { absoluteRect, subtree } from '../../lib/dump.mjs';
import { regionHash } from '../../lib/picture.mjs';
import { sleep } from '../../lib/flow.mjs';
import { stopOf } from '../../lib/stop.mjs';
import { DEFAULT_THEME, ensure, openSettingsPage, pickTheme, themeOrderNames, tileOfTheme, tilePoint } from '../../lib/visual.mjs';

const ROUNDS = 3;
const THEMES = themeOrderNames();
const SETTINGS = 'TMIDIForm', SHEET = 'TVectorSheet', GRID = 'TQuickStringGrid', SCROLLER = 'TQuickScrollBoxScroller';
const UNKNOWN = '確認できない';
const NO_TILE = 'tile not in view of the Theme grid';
const START = { serial: 0, round: 0, theme: null, tile: null };
const STOP_LINE = /^(?:\[err\] ?)?(?:sigengine: )?== stop:/;
const errorText = (e) => String(e?.stack ?? e);
const lastLine = (lines, re) => lines.findLast((l) => re.test(l)) ?? null;
const noneOr = (v) => v ?? 'none';

// Guest.state() limits the error and exit text; this probe needs the original strings.
const ENGINE = `(() => {
  const a = window.__app;
  if (!a) return null;
  return {
    state: a.state, standIn: document.body.innerText.includes('STAND-IN'),
    error: a.error ? String(a.error.what ?? a.error.message ?? a.error) : null,
    exit: a.exit ? { reason: a.exit.reason, code: a.exit.code, message: a.exit.message ?? '' } : null,
  };
})()`;

async function engineNow(guest) {
  const readErrors = [];
  for (let i = 0; i < 2; i++) {
    try {
      const s = await guest.ev(ENGINE);
      if (s?.state != null) return { ...s, readErrors };
      readErrors.push('window.__app state is not available');
    } catch (e) {
      readErrors.push(errorText(e));
    }
  }
  return { state: null, standIn: null, error: null, exit: null, readErrors };
}

const stopped = (e) => e.state === 'error' || e.state === 'exited';
const cannotContinue = (e) => stopped(e) || e.state === null;

/** the whole picture's hash now: `error` is the reason it cannot be read (the hash is null then) */
async function pictureNow(guest) {
  try {
    const pic = await picture(guest);
    return { hash: regionHash(pic, { x: 0, y: 0, w: pic.w, h: pic.h }), error: null };
  } catch (e) {
    return { hash: null, error: errorText(e) };
  }
}

/** the Theme page's grid and scroll bar, found now under the Settings window (the window table is read again: the page may be built again); `missing` names what is not found */
async function themeGridNow(guest) {
  const t = await windowTable(guest);
  const top = t.top.find((w) => w.cls === SETTINGS) ?? null;
  if (!top) return { missing: 'no Settings window', grid: null, scroller: null };
  const sheet = t.children.find((c) => c.cls === SHEET && c.parent === top.lid && c.vis && c.text === 'Theme') ?? null;
  if (!sheet) return { missing: 'no Theme page in the Settings window', grid: null, scroller: null };
  const kids = subtree(t, sheet.lid);
  const grid = kids.find((c) => c.cls === GRID), scroller = kids.find((c) => c.cls === SCROLLER);
  const gridRect = grid && absoluteRect(t, grid.lid), scrollerRect = scroller && absoluteRect(t, scroller.lid);
  if (!gridRect || !scrollerRect) return { missing: 'no grid or scroll bar on the Theme page', grid: null, scroller: null };
  return { missing: null, grid: gridRect, scroller: scrollerRect };
}

/** one switch: the tile of the theme is pressed (the theme is applied at the press) and the engine and the picture are read before and after it */
async function chooseTheme(guest, row) {
  try {
    const g = await themeGridNow(guest);
    const pt = g.missing ? null : await tilePoint(guest, g.grid, g.scroller, row.tile);
    row.absence = g.missing ?? (pt ? null : NO_TILE);
    if (pt) await sleep(1000);
    row.before = await engineNow(guest);
    if (!pt || cannotContinue(row.before)) return;
    const before = await pictureNow(guest);
    row.attempted = true;
    await guest.click(pt.x, pt.y);
    row.clicked = true;
    await sleep(3000);
    row.after = await engineNow(guest);
    if (cannotContinue(row.after)) return;
    const after = await pictureNow(guest);
    row.changed = before.hash !== null && after.hash !== null ? before.hash !== after.hash : null;
    const failed = [before.error && `before: ${before.error}`, after.error && `after: ${after.error}`].filter(Boolean);
    row.pictureError = failed.length ? failed.join('; ') : null;
  } catch (e) {
    row.exception = errorText(e);
  } finally {
    row.after ??= row.before && cannotContinue(row.before) ? row.before : await engineNow(guest);
  }
}

/** the probe changed the shared page's Theme: the default is set again (the tracked Theme is the default, set by ensure before the first switch) */
async function restoreDefault(guest) {
  try {
    await pickTheme(guest, DEFAULT_THEME);
    return `restore: theme ${DEFAULT_THEME} set again on the shared page (the scenarios after this one start from it)`;
  } catch (e) {
    return `restore: theme ${DEFAULT_THEME} not set again (${errorText(e)}); the shared page's theme is not known after this probe`;
  }
}

const fmt = (e) => e === null ? UNKNOWN : `${e.state ?? 'unreadable'}/stand-in ${e.standIn ?? UNKNOWN}/error ${e.state === null ? UNKNOWN : noneOr(e.error)}${e.readErrors.length ? ` (read: ${e.readErrors.join('; ')})` : ''}`;

function describe(row) {
  const head = `#${row.serial} round ${row.round} "${row.theme}" (tile ${row.tile})`;
  const action = row.exception ? `exception ${row.exception}; ` : row.absence ? `${row.absence}; ` : !row.attempted ? 'not attempted; ' : '';
  const pic = row.changed === null ? `${UNKNOWN}${row.pictureError ? ` (${row.pictureError})` : ''}` : row.changed ? 'changed' : 'same';
  return `${head}: ${action}before ${fmt(row.before)}; after ${fmt(row.after)}; picture ${pic}`;
}

/** Collect the same raw evidence on every exit path. Recheck after fetching the log in case exit arrived late. */
async function stopFacts(guest, last, observed, stage, exception) {
  const lines = await guest.ev('window.__app ? window.__app.engineLog() : []').catch(() => null) ?? [];
  const latest = await engineNow(guest);
  const st = stopped(latest) || !stopped(observed) && latest.state !== null ? latest : observed;
  const exit = latest.exit ?? observed.exit;
  const report = stopOf(lines, exit);
  const stopLine = lastLine(lines, STOP_LINE);
  return {
    ...last, stage, exception, state: st.state, standIn: st.standIn, error: st.error,
    readErrors: [...new Set([...observed.readErrors, ...latest.readErrors])],
    runtimeMessage: lastLine(lines, /runtime message: /),
    sigabrt: /SIGABRT/.test(stopLine ?? '') ? stopLine : null,
    abortKind: lastLine(lines, /abort kind: /),
    stopLine,
    exit,
    message: report.message,
    evidence: report.evidence,
  };
}

function stopNotes(f) {
  const exit = f.exit ? `exit ${f.exit.reason} code ${f.exit.code}: ${f.exit.message}` : UNKNOWN;
  const lastSwitch = f.serial === 0 ? 'no switch yet' : `last switch #${f.serial} (round ${f.round}, theme ${JSON.stringify(f.theme)}, tile ${f.tile})`;
  return [
    `probe ended during ${f.stage}; ${lastSwitch}; engine ${fmt(f)}`,
    `engine stop: ${f.confirmed ? 'observed' : UNKNOWN}`,
    `stop exception (probe): ${f.exception ?? UNKNOWN}`,
    `stop exception (page error): ${f.error ?? UNKNOWN}`,
    `stop exception (runtime message): ${f.runtimeMessage ?? UNKNOWN}`,
    `stop SIGABRT: ${f.sigabrt ?? UNKNOWN}`,
    `stop kind (abort kind): ${f.abortKind ?? UNKNOWN}`,
    `stop line: ${f.stopLine ?? UNKNOWN}`,
    `stop kind (exit): ${exit}`,
    `stop message (lib/stop.mjs): ${f.message ?? UNKNOWN}`,
  ];
}

async function run(ctx) {
  const { guest, log } = ctx;
  const notes = [], switches = [];
  let outcome = null, last = START, end = null;
  let stage = 'before setup';
  // the one record of the run: a confirmed stop, or the interruption that ended the probe before a stop was seen
  async function recordEnd(observed, { exception = null, where = stage } = {}) {
    const facts = await stopFacts(guest, last, observed, where, exception);
    facts.confirmed = stopped(facts) || Boolean(facts.exit || facts.stopLine || facts.abortKind);
    outcome = facts;
    log(`${where}: last switch #${last.serial} (${last.theme ?? 'no theme'}); engine stop ${facts.confirmed ? 'observed' : UNKNOWN}`);
  }
  const ended = () => outcome !== null;
  try {
    const initial = await engineNow(guest);
    if (cannotContinue(initial)) await recordEnd(initial);
    if (!ended()) {
      stage = 'setup';
      const did = await ensure(ctx);
      notes.push(`start: set ${did.join('; ') || 'nothing (the start state as it is)'}`);
      stage = 'opening the Theme page';
      await openSettingsPage(guest, 'Theme');
      const start = await engineNow(guest);
      notes.push(`start (Theme page open): engine ${fmt(start)}`);
      if (cannotContinue(start)) await recordEnd(start);
    }
    for (let round = 1; round <= ROUNDS && !ended(); round++) {
      for (const theme of THEMES) {
        const serial = switches.length + 1, tile = tileOfTheme(theme);
        stage = `switch #${serial} (${theme})`;
        const row = { serial, round, theme, tile, absence: null, attempted: false, clicked: false, before: null, after: null, changed: null, pictureError: null, exception: null };
        await chooseTheme(guest, row);
        if (row.attempted) last = { serial, round, theme, tile };
        switches.push(row);
        notes.push(describe(row));
        log(notes.at(-1));
        if (cannotContinue(row.after) || row.exception) {
          await recordEnd(row.after, { exception: row.exception });
          break;
        }
      }
    }
  } catch (e) {
    await recordEnd(await engineNow(guest), { exception: errorText(e) });
  } finally {
    end = await engineNow(guest);
    if (outcome === null && (stopped(end) || end.state === null)) {
      await recordEnd(end, { where: 'final state read' });
    } else if (outcome !== null && !outcome.confirmed && stopped(end)) {
      await recordEnd(end, { exception: outcome.exception, where: outcome.stage });
    }
    if (switches.some((s) => s.clicked) && !outcome?.confirmed && !cannotContinue(end)) notes.push(await restoreDefault(guest));
  }
  if (outcome !== null) notes.push(...stopNotes(outcome));
  else notes.push(`no stop observed in ${switches.length} switches (${ROUNDS} rounds of ${THEMES.length} themes)`);
  const clicked = switches.filter((s) => s.clicked).length;
  const noTile = switches.filter((s) => s.absence === NO_TILE).length;
  const noPage = switches.filter((s) => s.absence && s.absence !== NO_TILE).length;
  notes.push(`switches: ${clicked} pressed, ${noTile} tile(s) not in view, ${noPage} with no Theme page or grid, ${switches.filter((s) => s.changed === true).length} changed the picture`);
  return {
    ok: true,
    engineState: end.state ?? outcome?.state ?? null,
    notes,
    results: {
      rounds: ROUNDS, themes: THEMES, switches: clicked, changed: switches.filter((s) => s.changed === true).length,
      stop: outcome?.confirmed ? outcome : null, interruption: outcome && !outcome.confirmed ? outcome : null, switchRows: switches,
    },
  };
}

export default defineScenario({
  id: 'visual/theme-switch-stop-probe',
  covers: [],
  displays: ['4k-dpr1'],
  run,
});
