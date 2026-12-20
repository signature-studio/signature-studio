// windows/zz-f12-trace (Issue #2659): the diagnosis of windows/zz-f12-plugin (Issue #2307). The top-level window table (guest.windows()) is read in three stages: (a) after the start,
// (b) after F8 opened the plugin list, (c) after focusDesktop and F12 and 1.5 s. The engine log is read from the F12 press on (c) with the window-API trace on: the key lines (vk 0x7B),
// ShowWindow, WM_SYSCOMMAND and DestroyWindow, at most NOTE_LIMIT of them. No product behaviour is changed here (the trace is on for this scenario only).
// ok needs two things only: the three tables read, and the engine log read. Whether F12 closed the list and whether the Channel rack stayed are recorded, not judged.
// The cleanup (the list closed, the Channel rack shown again) runs after the reads, with the trace off, so it adds no line to the notes.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew } from '../../lib/common.mjs';
import { childRect, KEYS, PLUGIN_LIST, RACK, rackBack } from '../../lib/windows.mjs';
import { sleep } from '../../lib/flow.mjs';

const NOTE_LIMIT = 40;
const NOTE_WIDTH = 200;
// the engine's stderr lines are logged with the "[err] " prefix (app/src/main.ts addEngineLog); the key line is written by translate_key (ss_win.c ss_win_input_note)
const F12_LINE = /input-state: key (?:down|up) vk=0x7b\b/;
const SHOW_LINE = /window-api: ShowWindow /;
const SYSCMD_LINE = /window-api: WM_SYSCOMMAND /;
const DESTROY_LINE = /window-api: DestroyWindow /;
const WANTED = [F12_LINE, SHOW_LINE, SYSCMD_LINE, DESTROY_LINE];

const logLength = (guest) => guest.ev('window.__app.engineLog().length');
const logFrom = (guest, n) => guest.ev(`window.__app.engineLog().slice(${Number(n)})`);

/** the top-level windows of the table now (lid, class, title, size), or the reason the table could not be read */
async function stage(guest) {
  try {
    const ws = await guest.windows();
    return { ws: ws.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, w: w.w, h: w.h })), error: null };
  } catch (e) {
    return { ws: null, error: String(e?.message ?? e).slice(0, 200) };
  }
}

const brief = (s) => (s.ws ? s.ws.map((w) => `${w.lid} ${w.cls}${w.title ? ` "${w.title}"` : ''} ${w.w}x${w.h}`).join('; ') || 'none' : `not read (${s.error})`);

export default defineScenario({
  id: 'windows/zz-f12-trace',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest }) {
    const notes = [];
    const tables = {};
    let base = null, section = null, thrown = null;
    let listLeft = null, rackAfterF12 = null;
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      tables.a = await stage(guest);
      base = tables.a.ws ? new Set(tables.a.ws.map((w) => w.lid)) : null;
      await guest.focusDesktop();
      await guest.key(...KEYS.F8);
      await sleep(1500);
      tables.b = await stage(guest);
      await guest.focusDesktop();
      const from = await logLength(guest);
      await guest.key(...KEYS.F12);
      await sleep(1500);
      tables.c = await stage(guest);
      listLeft = tables.c.ws ? tables.c.ws.some((w) => w.cls === PLUGIN_LIST) : null;
      rackAfterF12 = (await childRect(guest, RACK)) !== null;
      const lines = await logFrom(guest, from);
      section = { from, lines: Array.isArray(lines) ? lines : [] };
    } catch (e) {
      thrown = String(e?.message ?? e).slice(0, 300);
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }

    let rackRestored = null;
    try {
      if (base) await closeNew(guest, base);
      rackRestored = await rackBack(guest);
    } catch (e) {
      notes.push(`cleanup threw: ${String(e?.message ?? e).slice(0, 200)}`);
    }

    const lines = section?.lines ?? [];
    const count = (re) => lines.filter((l) => re.test(l)).length;
    const wanted = lines.filter((l) => WANTED.some((re) => re.test(l)));
    if (thrown !== null) notes.push(`the scenario threw: ${thrown}`);
    notes.push(`(a) top-level after the start: ${brief(tables.a ?? { ws: null, error: 'not run' })}`);
    notes.push(`(b) top-level after F8: ${brief(tables.b ?? { ws: null, error: 'not run' })}`);
    notes.push(`(c) top-level after focusDesktop and F12 (1.5 s): ${brief(tables.c ?? { ws: null, error: 'not run' })}`);
    notes.push(`F12: plugin list (${PLUGIN_LIST}) left in the table ${listLeft ?? 'not read'}; Channel rack (${RACK}) shown after F12 ${rackAfterF12 ?? 'not read'}; shown after the cleanup ${rackRestored ?? 'not read'}`);
    notes.push(`(c) engine log: ${lines.length} line(s) from the F12 press to 1.5 s after it; F12 key lines ${count(F12_LINE)}, ShowWindow ${count(SHOW_LINE)}, WM_SYSCOMMAND ${count(SYSCMD_LINE)}, DestroyWindow ${count(DESTROY_LINE)}`);
    notes.push(...wanted.slice(0, NOTE_LIMIT).map((l) => `(c) ${l.slice(0, NOTE_WIDTH)}`));
    if (wanted.length > NOTE_LIMIT) notes.push(`(c) ${wanted.length - NOTE_LIMIT} more line(s) not shown`);

    const read = [tables.a?.ws, tables.b?.ws, tables.c?.ws].map((ws) => ws !== null && ws !== undefined);
    const ok = read.every(Boolean) && section !== null;
    notes.push(`ok ${ok}: the three tables read (${read.join(', ')}) and the engine log read (${section !== null}); the F12 result is information, not judged`);
    return {
      ok,
      engineState: (await guest.state())?.state ?? null,
      notes,
      results: {
        tables: { a: tables.a?.ws ?? null, b: tables.b?.ws ?? null, c: tables.c?.ws ?? null },
        listLeftAfterF12: listLeft,
        rackShownAfterF12: rackAfterF12,
        rackShownAfterCleanup: rackRestored,
        f12KeyLines: count(F12_LINE),
        showWindowLines: count(SHOW_LINE),
        windowSysCommandLines: count(SYSCMD_LINE),
        destroyWindowLines: count(DESTROY_LINE),
        engineLogLines: lines.length,
        thrown,
      },
    };
  },
});
