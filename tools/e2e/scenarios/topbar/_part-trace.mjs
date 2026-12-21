// A top bar part operation with the engine's pointer trace (Issue #2780): the window-API trace is on from before the operation until after it, and the engine's `hit:` lines
// of the operation are added to the end of its notes. A wheel keeps its `hit: wheel` lines; a drag keeps its `hit: move`, `hit: down` and `hit: up` lines (the drag back that
// partOperation makes is inside the span). The verdict is partOperation's; the lines are for the CI notes.
import { traceOn } from '../../lib/input.mjs';
import { partOperation } from '../../lib/topbar.mjs';

const KEEP = { wheel: ['hit: wheel '], drag: ['hit: move ', 'hit: down ', 'hit: up '] };

export async function tracedPartOperation(guest, slug, op) {
  if (!KEEP[op]) throw new Error(`tracedPartOperation: op ${op} (${Object.keys(KEEP).join(', ')})`);
  const from = await guest.ev('window.__app.engineCount()');
  await traceOn(guest);
  const r = await partOperation(guest, slug, op);
  await guest.ev('window.__app.windowApiTrace(false)');
  const { lines } = await guest.ev(`window.__app.engineLogSince(${Number(from)})`);
  const hits = lines.map((l) => String(l).replace(/^\[err\] /, '')).filter((l) => KEEP[op].some((p) => l.startsWith(p)));
  return { ...r, notes: [...r.notes, ...hits] };
}
