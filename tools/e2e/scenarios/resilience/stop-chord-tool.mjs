// resilience/stop-chord-tool: the demo song is opened, the Piano roll is opened with F7, its TOOLS menu's chord progression tool is opened and "Start creating" is pressed (the ordinary
// way; no test hook). Issue #1635: the defect #1386 (the start stops the engine there) is closed and is not a mark. Expected: 3 s after Start creating the engine is engine-idle
// (no stop), and a reload brings it back to engine-idle. Every step must be reached: a step that is not reached fails the scenario (there is no expected stop to fall back on).
import fs from 'node:fs';
import path from 'node:path';
import { defineScenario } from '../../lib/scenario.mjs';
import { startIfStopped } from '../../lib/resilience.mjs';
import { dismissProblems, openProjectFile, sleep, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { openMenu, persist, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { allWindows, DEMO_PROJECT, press, stateName, waitUntil } from '../../lib/resilience.mjs';
import { installToastWatch } from '../../lib/detect.mjs';
import { stopOf } from '../../lib/stop.mjs';

const PIANO_ROLL = 'TEventEditForm';
const CHORD_TOOL = 'TPRChordToolForm';
const POPUP = 'TQuickPopupMenuWindow';
const TOOLS_DOWNS = 5;
const START_CREATING = { fx: 0.5, fy: 0.847 };

export default defineScenario({
  id: 'resilience/stop-chord-tool',
  covers: ['resilience/chord/start-no-stop', 'resilience/chord/reload-idle'],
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
    await sleep(3000);
    const afterStart = await stateName(guest);
    // a stop here is a failure (#1386 is closed): its reason (engineStop) is kept in results so that a run shows which stop it was
    const st = afterStart === 'engine-idle' ? null : await guest.state().catch(() => null);
    const engineStop = st ? stopOf(await guest.ev('window.__app.engineLog()').catch(() => []), st.exit ?? null) : null;
    const r = await persist(page, guest);
    await installToastWatch(page);
    const reason = engineStop ? `${engineStop.exit?.reason ?? afterStart} ${engineStop.exit?.code ?? ''}: ${String(engineStop.message ?? '').slice(0, 160)}` : 'no stop';
    notes.push(`reached ${JSON.stringify(reached)}; 3 s after Start creating the engine is ${afterStart}; after the reload ${r.state ?? 'unreadable'}; ${reason}`);
    const ok = Object.values(reached).every(Boolean) && afterStart === 'engine-idle' && r.state === 'engine-idle';
    return { ok, engineState: await stateName(guest), notes, results: { reached, afterStart, engineStop, reloaded: r.state ?? null } };
  },
});
