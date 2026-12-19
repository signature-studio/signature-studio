// windows/event-maximize-trace (Issue #2586): the diagnosis of windows/event-maximize, one "□" click of the Piano roll with the window-API trace on (diagnosis only: no product code is changed here).
// The engine log is read from its length before the call: the increment is the lines that the call added, and its window-API lines are written to the notes as logged. The increment also holds
// the steps before the click (the channel, the Piano roll's display, the button's picture), so the click's own lines are not told apart here. The rectangles: the Piano roll before and after
// the click, its parent, and the main form (the desk) before and after the call. ok needs two things only: the Piano roll's rectangle read before the click, and a window-API line in the increment.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { MAIN_FORM, windowTable } from '../../lib/common.mjs';
import { eventMaximize } from '../../lib/windows.mjs';

const TRACE_BODY_LINES = 40;
const ENGINE_LOG_LIMIT = 50000;
// the engine's stderr lines are logged with the "[err] " prefix (app/src/main.ts addEngineLog)
const WINDOW_API_LINE = /^(?:\[err\] )?window-api: /;
const SHOW_WINDOW_LINE = /window-api: ShowWindow /;
const size = (r, none) => (r ? `${r.x},${r.y} ${r.w}x${r.h}` : none);
const desk = (t) => {
  const m = t?.top.find((w) => w.cls === MAIN_FORM) ?? null;
  return m ? { x: m.x, y: m.y, w: m.w, h: m.h } : null;
};

const logLength = (guest) => guest.ev('window.__app.engineLog().length');
const logFrom = (guest, n) => guest.ev(`window.__app.engineLog().slice(${Number(n)})`);

export default defineScenario({
  id: 'windows/event-maximize-trace',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest }) {
    let pre = null, from = null, r = null, thrown = null;
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      pre = await windowTable(guest);
      from = await logLength(guest);
      r = await eventMaximize(guest);
    } catch (e) {
      thrown = String(e?.message ?? e).slice(0, 300);
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
    const to = await logLength(guest);
    const increment = from === null ? [] : await logFrom(guest, from);
    const windowLines = increment.filter((l) => WINDOW_API_LINE.test(l));
    const shownLines = windowLines.slice(0, TRACE_BODY_LINES);
    const f = r?.results ?? {};
    const before = f.before ?? null;
    const parent = f.parent ?? null;
    const post = await windowTable(guest).catch(() => null);
    const parentCls = [...(post?.top ?? []), ...(post?.children ?? [])].find((w) => w.lid === parent)?.cls ?? '?';
    const parentAt = (t) => (t && parent !== null ? absoluteRect(t, parent) : null);

    const notes = [];
    if (thrown !== null) notes.push(`eventMaximize threw: ${thrown}`);
    notes.push(`Piano roll: before the click ${size(before, 'not read')}; after the click ${size(f.after, 'gone')}; closed ${f.closed ?? 'not read'}`);
    notes.push(`parent (lid ${parent ?? '?'}, class ${parentCls}): before the call ${size(parentAt(pre), 'not read')}; after the call ${size(parentAt(post), 'not read')}`);
    notes.push(`main form (${MAIN_FORM}, desk): before the click ${size(f.desk ?? null, 'not read')}; after the call ${size(desk(post), 'not read')}`);
    notes.push(`engine log: ${from ?? 'not read'} lines before the call, ${to} after; the increment has ${increment.length} line(s), window-api: ${windowLines.length} of them (ShowWindow: ${increment.filter((l) => SHOW_WINDOW_LINE.test(l)).length})`);
    if (to >= ENGINE_LOG_LIMIT) notes.push(`the engine log is at its limit (${ENGINE_LOG_LIMIT} lines): its oldest lines are cut, so the increment may be short`);
    notes.push(`window-api lines (first ${shownLines.length} of ${windowLines.length}, as logged):`);
    notes.push(...shownLines);

    const ok = before !== null && windowLines.length >= 1;
    notes.push(`ok ${ok}: the Piano roll's rectangle read before the click (${before !== null}); window-api lines in the increment (${windowLines.length}); filled (${f.filled ?? 'not read'}) is information, not judged`);
    return {
      ok,
      engineState: (await guest.state())?.state ?? null,
      notes,
      results: { before, after: f.after ?? null, desk: f.desk ?? null, parent, windowApiLines: windowLines.length, thrown },
    };
  },
});
