// Issue #3254: repeat #3224's Mixer insertion and record, rather than require, a plugin window.
import { defineScenario } from '../../lib/scenario.mjs';
import { openLids, POPUP, waitTable, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { ensureMixer, typeText, windowsOf } from '../../lib/input.mjs';
import { INSERT1, MIXER, SLOT1, slowDoubleClick } from '../../lib/plugins.mjs';

const OBSERVE_MS = 30000;
const POLL_MS = 300;
const CONTEXT_LINES = 20;
const FLE = /^(?:\[err\] )?fle: /;
const STOP = /^(?:\[err\] )?(?:fle: (?:CreateWindowExW:|plugin fault isolated \()|(?:sigengine: )?runtime message: )/;
const KHS = /khs\s*filter/i;

async function openInsertOnePicker(guest) {
  await guest.focusDesktop();
  await guest.escape();
  await sleep(500);
  const mixer = await ensureMixer(guest);
  if (!mixer?.rect) throw new Error('Mixer did not open');
  const { x, y, w, h } = mixer.rect;
  // #3224's Insert 1 click measured at 3436 x 500. The strip scales with
  // height; using the clipped width at DPR 2 hits Master instead (lib/windows.mjs).
  await slowDoubleClick(guest, x + Math.round(INSERT1.fx * 3436 * h / 500), y + Math.round(INSERT1.fy * h));
  const selected = await waitTable(guest, async (t) => t.children.find((c) =>
    c.vis && c.cls === MIXER && c.text === 'Mixer - Insert 1'), 5000);
  if (!selected) throw new Error('Mixer did not select Insert 1');

  const base = await openLids(guest);
  await guest.click(x + Math.round(SLOT1.fx * w), y + Math.round(SLOT1.fy * h));
  const popup = await waitTable(guest, async (t) => t.top.findLast((row) => row.cls === POPUP && !base.has(row.lid)), 5000);
  if (!popup) throw new Error('Slot 1 picker did not open');
  return { popup, mixerTitle: selected.text };
}

function engineCapture(guest, results) {
  let cursor;
  let preceding = [];
  return {
    async start() {
      const mark = await guest.ev(`(() => {
        const app = window.__app;
        return { cursor: app.engineCount(), preceding: app.engineLog().slice(-${CONTEXT_LINES}) };
      })()`);
      cursor = mark.cursor;
      preceding = mark.preceding;
      results.engine = { fle: [], stops: [], lost: 0 };
    },
    async read() {
      if (cursor === undefined) return;
      const { lines, lost } = await guest.ev(`window.__app.engineLogSince(${cursor})`);
      const engine = results.engine;
      engine.lost += lost;
      cursor += lines.length + lost;
      if (lost) preceding = [];
      for (const line of lines) {
        if (FLE.test(line)) engine.fle.push(line);
        if (STOP.test(line)) engine.stops.push({ line, preceding: preceding.slice() });
        preceding.push(line);
        if (preceding.length > CONTEXT_LINES) preceding.shift();
      }
    },
  };
}

// Keep read failures separate from whether the insertion steps completed.
async function observe(read, results, source) {
  try {
    await read();
  } catch (e) {
    const message = String(e?.message ?? e);
    results.readErrors[source] ??= message;
  }
}

export default defineScenario({
  id: 'plugins/khs-filter-stop-probe',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
  ownPage: true,
  async run({ guest }) {
    const notes = [];
    const results = { engine: null, windows: [], chooserClosed: null, windowSamples: 0, readErrors: {} };
    const engine = engineCapture(guest, results);
    try {
      const { popup, mixerTitle } = await openInsertOnePicker(guest);
      results.mixerTitle = mixerTitle;
      const base = await openLids(guest);
      await guest.click(popup.x + 58, popup.y + 10); // More plugins...
      const chooser = await waitTable(guest, async (t) => t.top.find((w) =>
        w.cls === 'TPluginListForm' && w.title === 'Select effect plugin' && !base.has(w.lid)) ?? null, 15000);
      if (!chooser) throw new Error('Select effect plugin chooser did not open');
      await guest.click(chooser.x + 231, chooser.y + chooser.h - 29); // Search
      await sleep(400);
      await typeText(guest, 'khs');
      await sleep(1500);
      // #3224's first-row centre at each DPR, in guest pixels relative to the chooser.
      const dpr = await guest.guestPerCss();
      results.click = { x: chooser.x + 80, y: chooser.y + (dpr >= 2 ? 117 : 65), dpr };
      await observe(() => engine.start(), results, 'engine');
      await slowDoubleClick(guest, results.click.x, results.click.y);

      const start = performance.now();
      const seen = new Set();
      for (;;) {
        await observe(() => engine.read(), results, 'engine');
        await observe(async () => {
          const windows = windowsOf(await windowTable(guest));
          results.windowSamples++;
          results.chooserClosed = !windows.some((w) => w.lid === chooser.lid && w.vis);
          for (const w of windows) {
            if (!w.vis || (w.cls !== 'TPluginForm' && !KHS.test(w.label ?? ''))) continue;
            const key = JSON.stringify([w.lid, w.label]);
            if (seen.has(key)) continue;
            seen.add(key);
            results.windows.push({ ...w, elapsedMs: Math.round(performance.now() - start), stopsRead: results.engine?.stops.length ?? null });
          }
        }, results, 'windows');
        const remaining = OBSERVE_MS - (performance.now() - start);
        if (remaining <= 0) break;
        await sleep(Math.min(POLL_MS, remaining));
      }
      await observe(() => engine.read(), results, 'engine');
      return { ok: true, notes, results };
    } catch (e) {
      await observe(() => engine.read(), results, 'engine');
      notes.push(String(e?.message ?? e));
      return { ok: false, notes, results };
    }
  },
});
