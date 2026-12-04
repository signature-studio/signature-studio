// smoke/welcome-close-stability (Harness V2):
// Verifies Welcome closes cleanly without crashing/stalling, main form becomes active,
// canvas actually presents frames (>0), and engine stays idle with 0 late-write losses for 3 s post-close.
import { closeWelcome, dismissProblems, noThanks, sleep, waitProjectOpen, waitStable, WELCOME } from '../../lib/flow.mjs';

const MAIN_FORM = 'TFruityLoopsMainForm';
const SETTLE_POST_CLOSE_MS = 3000;

const CHECK_STATS = `(() => {
  const a = window.__app;
  if (!a) return { presents: 0, lateWriteLost: 0 };
  const p = typeof a.canvasPresentedFrames === 'number'
    ? a.canvasPresentedFrames
    : (a.deskStats && typeof a.deskStats.presents === 'number' ? a.deskStats.presents : 0);
  const d = a.audio ? a.audio.detail() : null;
  return { presents: p, lateWriteLost: d?.engineLateWriteLost ?? 0 };
})()`;

export default {
  name: 'welcome-close-stability',
  expectFail: null,
  async run({ guest, log }) {
    const notes = [];
    const first = await waitStable(guest, 180000);
    notes.push(`first idle: ${first.state} in ${first.waitedMs} ms`);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes };
    const hasWelcome = !!(await guest.findWindow((w) => w.cls === WELCOME));
    if (!hasWelcome) return { ok: false, engineState: first.state, notes: [...notes, 'no Welcome window at first idle'] };
    await noThanks(guest);
    await closeWelcome(guest, { retries: 1 });
    const opened = await waitProjectOpen(guest, first.title, 120000);
    if (!opened.opened) return { ok: false, engineState: opened.state, notes: [...notes, 'project did not open after closing Welcome'] };
    await dismissProblems(guest);
    const s0 = await guest.ev(CHECK_STATS);
    await sleep(SETTLE_POST_CLOSE_MS);
    const s1 = await guest.ev(CHECK_STATS);
    const main = await guest.findWindow((w) => w.cls === MAIN_FORM);
    const welcomeGone = !(await guest.findWindow((w) => w.cls === WELCOME));
    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    const presents = s1.presents;
    const lateWriteLost = Math.max(0, s1.lateWriteLost - s0.lateWriteLost);
    const ok = end.state === 'engine-idle' && welcomeGone && !!main && presents > 0 && lateWriteLost === 0;
    notes.push(`welcomeGone=${welcomeGone}, mainForm=${!!main}, presents=${presents}, lateWriteLost=${lateWriteLost}, state=${end.state}`);
    log(notes.at(-1));
    return {
      ok,
      engineState: end.state,
      startStalls: 0,
      notes,
      results: { welcomeGone, mainForm: !!main, presents, lateWriteLost },
    };
  },
};
