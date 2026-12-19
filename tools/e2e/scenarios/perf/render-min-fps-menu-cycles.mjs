// perf/render-min-fps-menu-cycles: the File drop-down is opened by a click and closed by Escape 10 times while the page's rAF counter runs; the least one-second window of the rAF counter during the cycles, judged against the least window of the same run with no input (the fall at most 1.5 times) and at least ABS_LIMIT.minPresentFps.
// The window table is read only outside the timed span: a read (deskDumpBase64(false)) composes and copies the whole picture on the page's main thread, which is the stall the cycles would otherwise measure.
// The judged value is the rAF counter, as the feature row (tools/e2e/features/perf.tsv) states; the canvas presents are judged by the other render rows.
import { defineScenario } from '../../lib/scenario.mjs';
import { ABS_LIMIT, Judge, LIMIT, PRODUCT_TARGET, minWindowRate, rafWhile, sleep } from '../../lib/perf.mjs';
import { closeNew, menuBarRect, menuLabelPlace, newWindows, openLids, windowTable } from '../../lib/common.mjs';

const CYCLES = 10;
const IDLE_MS = 8000;
const ITEM = 'render.minFps.menu';

// the rAF counter while `during` runs; both settle before the result, and a failure of either is thrown
async function rafSpan(page, during) {
  let done = false;
  const work = during().finally(() => { done = true; });
  const [sampled, ran] = await Promise.allSettled([rafWhile(page, () => !done), work]);
  if (sampled.status === 'rejected') throw sampled.reason;
  if (ran.status === 'rejected') throw ran.reason;
  return { least: minWindowRate(sampled.value), samples: sampled.value };
}

export default defineScenario({
  id: 'perf/render-min-fps-menu-cycles',
  covers: ['perf/render/min-fps-menu'],
  displays: ['4k-dpr1'],
  async run(ctx) {
    const { guest, page } = ctx;
    const bar = menuBarRect(await windowTable(guest));
    if (!bar) throw new Error('the menu bar (TNewMenu) is not in the window table');
    const file = menuLabelPlace(bar, 'File');

    const idle = await rafSpan(page, () => sleep(IDLE_MS));

    const base = await openLids(guest);
    await guest.click(file.x, file.y);
    await sleep(600);
    const opened = (await newWindows(guest, base)).pops.length;
    await closeNew(guest, base);
    await sleep(200);

    const cycles = async () => {
      for (let i = 0; i < CYCLES; i++) {
        await guest.click(file.x, file.y);
        await sleep(600);
        await guest.focusDesktop();
        await guest.escape();
        await sleep(400);
      }
    };
    const menu = await rafSpan(page, cycles);

    const leftOpen = (await closeNew(guest, base)).length;

    const j = new Judge(new Map([[ITEM, { value: idle.least }]]));
    const ratioOk = idle.least !== null && menu.least !== null && j.ratio(ITEM, menu.least, { kind: 'lower', limit: LIMIT.fps, unit: 'rAF/s (least 1 s window)', samples: [menu.least] });
    const floorOk = j.flag(`${ITEM}.absFloor`, menu.least ?? 0, menu.least !== null && menu.least >= ABS_LIMIT.minPresentFps, 'rAF/s');
    j.target(ITEM, menu.least, { kind: 'lower', limit: PRODUCT_TARGET.interactiveVisualRate, unit: 'rAF/s' });
    const cycleOk = j.flag(`${ITEM}.menuOpened`, opened, opened > 0, 'count') && j.flag(`${ITEM}.leftOpen`, leftOpen, leftOpen === 0, 'count');
    j.notes.push(`10 open/close cycles of File with real clicks and Escape; the window table is read outside the timed span; the first open is checked before it (${opened} new drop-down(s)); left open after: ${leftOpen}`);
    j.notes.push(`rAF/s: same-run idle least ${idle.least?.toFixed(2) ?? 'n/a'} (${IDLE_MS} ms), menu cycles least ${menu.least?.toFixed(2) ?? 'n/a'} (floor >= ${ABS_LIMIT.minPresentFps}), ${menu.samples.length} samples`);
    return { ok: ratioOk && floorOk && cycleOk, engineState: (await guest.state())?.state ?? null, notes: j.notes, results: j.results() };
  },
});
