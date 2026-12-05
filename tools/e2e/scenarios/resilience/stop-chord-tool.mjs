// Start creating in the demo song must leave the engine idle without a stop during the 30 s observation.
// A stop is reported as a regression, not recovered in this scenario; this does not cover the stop/recovery features.
import fs from 'node:fs';
import path from 'node:path';
import { defineScenario } from '../../lib/scenario.mjs';
import { startIfStopped } from '../../lib/resilience.mjs';
import { clearProblems, openProjectFile, sleep, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { openMenu, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { allWindows, DEMO_PROJECT, press, stateName, waitUntil } from '../../lib/resilience.mjs';
import { stopOf } from '../../lib/stop.mjs';

const PIANO_ROLL = 'TEventEditForm';
const CHORD_TOOL = 'TPRChordToolForm';
const POPUP = 'TQuickPopupMenuWindow';
const TOOLS_DOWNS = 5;
const START_CREATING = { fx: 0.5, fy: 0.847 };

export default defineScenario({
  id: 'resilience/stop-chord-tool',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest, page, cdp, repo, log }) {
    await startIfStopped(guest, page, log);
    const notes = [];
    const reached = {};
    const demo = path.join(repo, 'lift', 'out-app', 'host', 'resources', DEMO_PROJECT);
    if (!fs.existsSync(demo)) return { ok: false, engineState: await stateName(guest), notes: [`no demo song at ${demo}`] };
    const first = await waitStable(guest, 180000);
    const empty = first.title ?? null;
    await openProjectFile(guest, cdp, demo, () => {});
    reached.demoOpen = (await waitProjectOpen(guest, empty, 120000)).opened;
    if (!reached.demoOpen) return { ok: false, engineState: await stateName(guest), notes: ['the demo song did not open'], results: { reached } };
    await clearProblems(guest, { settleMs: 2000 });
    if (await guest.findWindow((w) => w.cls === 'TInfoForm' && w.title === 'Song info')) {
      await guest.focusDesktop();
      await guest.escape();
      await guest.waitFor(async () => !(await guest.findWindow((w) => w.cls === 'TInfoForm')), 5000, 'Song info closes');
    }
    const pianoRollShown = async () => allWindows(await windowTable(guest)).some((w) => w.cls === PIANO_ROLL && w.vis !== false && (w.name ?? '').startsWith('Piano roll'));
    if (!(await pianoRollShown())) {
      await guest.focusDesktop();
      await press(guest, 'F7');
    }
    reached.pianoRoll = await waitUntil(pianoRollShown, 10000, 300);
    if (!reached.pianoRoll) notes.push(`top-level windows: ${(await windowTable(guest)).top.map((w) => `${w.cls} ${JSON.stringify(w.title)}`).join('; ')}`);
    if (reached.pianoRoll) {
      await openMenu(guest, 'Tools');
      reached.toolsMenu = await waitUntil(async () => (await windowTable(guest)).top.some((w) => w.cls === POPUP), 3000, 200);
      if (reached.toolsMenu) {
        for (let i = 0; i < TOOLS_DOWNS; i++) { await press(guest, 'ArrowDown'); await sleep(250); }
        await press(guest, 'Enter');
        reached.chordTool = await waitUntil(async () => allWindows(await windowTable(guest)).some((w) => w.cls === CHORD_TOOL), 8000, 300);
      }
    }
    if (reached.chordTool) {
      const t = await windowTable(guest);
      const w = allWindows(t).find((x) => x.cls === CHORD_TOOL);
      const rect = absoluteRect(t, w.lid);
      await guest.click(rect.x + START_CREATING.fx * rect.w, rect.y + START_CREATING.fy * rect.h);
      reached.startCreating = true;
    }
    const stopped = reached.startCreating === true && await waitUntil(async () => {
      const s = await stateName(guest);
      return s === 'error' || s === 'exited';
    }, 30000, 300);
    const st = await guest.state().catch(() => null);
    let engineStop = null;
    if (stopped || st?.state === 'error' || st?.state === 'exited') {
      const lines = await guest.ev('window.__app.engineLog()').catch(() => []);
      engineStop = stopOf(lines, st?.exit ?? null);
    }
    notes.push(`reached ${JSON.stringify(reached)}; stopped ${stopped}, engine ${st?.state ?? 'unreadable'}`);
    return {
      ok: reached.startCreating === true && !stopped && st?.state === 'engine-idle', engineState: st?.state ?? null, notes,
      results: { reached, stopped, exit: st?.exit ?? null, engineStop },
    };
  },
});
