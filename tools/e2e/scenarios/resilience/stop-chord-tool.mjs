// resilience/stop-chord-tool: the demo song is opened, the Piano roll is opened with F7, its TOOLS menu's chord progression tool is opened and "Start creating" is pressed (the ordinary
// way; no test hook stops the engine).
// Expected: the engine does not stop during the 30 s after the press (its state is not exited or error). When it does not stop, its state is engine-idle 3 s later
// (the wait of r14-chord-progression-start). A stop is written to the notes with its reason (stopOf). Not checked: the recovery after a stop (a reload brings the engine back
// to idle). Once #2718 is fixed no ordinary operation stops the engine, so that check cannot be made here. Marked '#2718' (expectFail) until the fix: ok === true fails closed as a stale mark.
import fs from 'node:fs';
import path from 'node:path';
import { defineScenario } from '../../lib/scenario.mjs';
import { startIfStopped } from '../../lib/resilience.mjs';
import { dismissProblems, openProjectFile, sleep, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { openMenu, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { allWindows, DEMO_PROJECT, press, stateName, waitUntil } from '../../lib/resilience.mjs';
import { stopOf } from '../../lib/stop.mjs';

const PIANO_ROLL = 'TEventEditForm';
const CHORD_TOOL = 'TPRChordToolForm';
const POPUP = 'TQuickPopupMenuWindow';
const TOOLS_DOWNS = 5;
const START_CREATING = { fx: 0.5, fy: 0.847 };
const STOP_WINDOW_MS = 30000;
const IDLE_WAIT_MS = 3000;

export default defineScenario({
  id: 'resilience/stop-chord-tool',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: '#2718',
  async run({ guest, page, cdp, repo, log }) {
    await startIfStopped(guest, page, log);
    const notes = [];
    const reached = {};
    const demo = path.join(repo, 'lift', 'out-app', 'host', 'resources', DEMO_PROJECT);
    if (!fs.existsSync(demo)) return { ok: false, engineState: await stateName(guest), notes: [`no demo song at ${demo}`] };
    const first = await waitStable(guest, 180000);
    const empty = first.title ?? null;
    await openProjectFile(guest, cdp, demo, () => {});
    reached.demoOpen = (await waitProjectOpen(guest, empty, 120000, { dismissProblemsOnWait: true })).opened;
    await dismissProblems(guest);
    await guest.focusDesktop();
    await press(guest, 'F7');
    reached.pianoRoll = await waitUntil(async () => allWindows(await windowTable(guest)).some((w) => w.cls === PIANO_ROLL && (w.name ?? '').startsWith('Piano roll')), 10000, 300);
    if (reached.pianoRoll) {
      await openMenu(guest, 'Tools');
      reached.toolsMenu = await waitUntil(async () => (await windowTable(guest)).top.some((w) => w.cls === POPUP), 3000, 200);
      for (let i = 0; i < TOOLS_DOWNS; i++) { await press(guest, 'ArrowDown'); await sleep(250); }
      await press(guest, 'Enter');
      reached.chordTool = await waitUntil(async () => allWindows(await windowTable(guest)).some((w) => w.cls === CHORD_TOOL), 8000, 300);
    }
    if (reached.chordTool) {
      const t = await windowTable(guest);
      const w = allWindows(t).find((x) => x.cls === CHORD_TOOL);
      const rect = absoluteRect(t, w.lid);
      await guest.click(rect.x + START_CREATING.fx * rect.w, rect.y + START_CREATING.fy * rect.h);
      reached.startCreating = true;
    }
    const stopped = await waitUntil(async () => { const s = await stateName(guest); return s === 'error' || s === 'exited'; }, STOP_WINDOW_MS, 300);
    let st = null, engineStop = null, idle = false;
    if (stopped) {
      st = await guest.state().catch(() => null);
      const lines = await guest.ev('window.__app.engineLog()').catch(() => []);
      engineStop = stopOf(lines, st?.exit ?? null);
    } else {
      await sleep(IDLE_WAIT_MS);
      idle = (await stateName(guest)) === 'engine-idle';
    }
    const reason = engineStop ? `${engineStop.exit?.reason ?? st?.state} ${engineStop.exit?.code ?? ''}: ${String(engineStop.message ?? '').slice(0, 160)}` : 'no stop';
    notes.push(`reached ${JSON.stringify(reached)}; stopped ${stopped}: ${reason}; engine-idle ${idle}`);
    return {
      ok: reached.startCreating === true && !stopped && idle, engineState: await stateName(guest), notes,
      results: { reached, stopped, exit: st?.exit ?? null, engineStop, idle },
    };
  },
});
