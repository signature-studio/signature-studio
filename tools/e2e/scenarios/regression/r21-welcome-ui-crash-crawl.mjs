// R21 (Project Crucible Exploratory Crash Crawler) welcome-ui-crash-crawl:
// Systematically exercises high-risk Welcome cards (including Launch Loop Starter), multi-plugin demos
// (Asher Postman - Future House.flp loading >5 xmod plugins), all 10 Settings tabs, and core toolbars/menus.
// Asserts 0 engine aborts (state === 'engine-idle', exit === null) and 0 browser console/page errors.
import fs from 'node:fs';
import path from 'node:path';
import { clearProblems, closeWelcome, dismissProblems, noThanks, openProjectFile, sleep, waitProjectOpen, waitStable, WELCOME } from '../../lib/flow.mjs';
import { evaluateCrashCrawl } from '../../lib/perceptual.mjs';
import { closeRemix, openMenuLabel, openSettings, result, table, tops, under } from './common.mjs';

const SCENARIO = {
  name: 'welcome-ui-crash-crawl',
  report: 'R21',
  expect: 'Welcome Launch Loop Starter + Future House multi-plugin demo + all 10 Settings tabs + core windows/menus: 0 engine aborts and 0 console/page errors',
  expectFail: null,
};

const FUTURE_HOUSE = path.join('Data', 'Demo projects', 'Demo songs', 'Asher Postman - Future House.flp');
// Welcome screen card positions (verified in #230: Loop Starter is at fy ~0.19; Chord Progression ~0.32; Remix a song ~0.44)
const LOOP_STARTER_CARD = { fx: 0.24, fy: 0.19 };
const MENU_FRACTIONS = [
  { name: 'FILE', fx: 0.04 },
  { name: 'ADD', fx: 0.25 },
  { name: 'TOOLS', fx: 0.82 },
  { name: 'HELP', fx: 0.94 },
];

async function recordStep(guest, steps, name, fn) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = String(e?.message ?? e).slice(0, 240);
  }
  const s = (await guest.state().catch(() => null)) ?? { state: 'unreadable', exit: null, error: 'state unreadable' };
  const entry = {
    name,
    state: s.state,
    exitCode: s.exit?.code ?? null,
    error: err ?? s.error ?? s.exit?.message ?? null,
  };
  steps.push(entry);
  return entry.state === 'engine-idle' && entry.exitCode === null && !entry.error;
}

export default {
  ...SCENARIO,
  async run({ guest, page, cdp, repo, log }) {
    const notes = [];
    const steps = [];
    let consoleErrors = 0;
    let pageErrors = 0;
    const onConsole = (m) => { if (m.type() === 'error') consoleErrors++; };
    const onPageError = () => { pageErrors++; };
    if (page) {
      page.on('console', onConsole);
      page.on('pageerror', onPageError);
    }

    try {
      const first = await waitStable(guest, 180000);
      if (first.state !== 'engine-idle') {
        return result(false, first.state, [`initial boot failed: ${first.state}`]);
      }

      // 1. Welcome -> Launch Loop Starter (catches Delphi SEH across fle_call_guest host callback)
      const welcome = await guest.findWindow((w) => w.cls === WELCOME);
      if (welcome) {
        await noThanks(guest);
        const alive = await recordStep(guest, steps, 'welcome-launch-loop-starter', async () => {
          const wNow = (await guest.findWindow((w) => w.cls === WELCOME)) ?? welcome;
          await guest.click(wNow.x + LOOP_STARTER_CARD.fx * wNow.w, wNow.y + LOOP_STARTER_CARD.fy * wNow.h);
          await sleep(2500);
          // Dismiss any polite dialog (e.g. Python missing dialog or nested modal) and return to clean state
          await guest.key('Enter', 'Enter', 13);
          await sleep(500);
          await guest.escape();
          await sleep(400);
          await guest.escape();
          await sleep(400);
          await closeRemix(guest).catch(() => {});
        });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log);
        if (await guest.findWindow((w) => w.cls === WELCOME)) {
          await closeWelcome(guest);
        }
      }

      const opened = await waitProjectOpen(guest, first.title, 120000);
      if (!opened.opened) {
        steps.push({ name: 'open-default-project', state: opened.state, exitCode: null, error: 'default project did not open' });
        return finalize(steps, consoleErrors, pageErrors, notes, guest, log);
      }
      await dismissProblems(guest);
      await clearProblems(guest, { settleMs: 1000, limitMs: 10000 });
      await closeRemix(guest);

      // 2. Open Future House multi-plugin demo (catches real-module import-table cap crashes on >5 xmod DLLs)
      const futureHousePath = path.join(repo, 'lift', 'out-app', 'host', 'resources', FUTURE_HOUSE);
      if (fs.existsSync(futureHousePath)) {
        const alive = await recordStep(guest, steps, 'demo-future-house', async () => {
          const beforeTitle = (await guest.state())?.title ?? '';
          await openProjectFile(guest, cdp, futureHousePath, log);
          await waitProjectOpen(guest, beforeTitle, 120000);
          await dismissProblems(guest);
          await clearProblems(guest, { settleMs: 1000, limitMs: 10000 });
          await sleep(1500);
        });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log);
      }

      // 3. Crawl all 10 Settings tabs (F10)
      const aliveSettings = await recordStep(guest, steps, 'settings-all-10-tabs', async () => {
        const st = await openSettings(guest);
        if (!st) throw new Error('Settings (TMIDIForm) did not open');
        for (let s = 0; s < 10; s++) {
          const t = await table(guest);
          const cur = tops(t).find((w) => w.lid === st.lid);
          const bar = cur ? under(t, cur.lid).find((w) => w.cls === 'TQuickSheetSelector') : null;
          if (!bar) break;
          await guest.click(bar.ax + ((s + 0.5) * bar.w) / 10, bar.ay + bar.h / 2);
          await sleep(300);
        }
        await guest.escape();
        await sleep(300);
      });
      if (!aliveSettings) return finalize(steps, consoleErrors, pageErrors, notes, guest, log);

      // 4. Core windows & shortcuts crawl (Playlist, Channel Rack, Piano Roll, Plugin Picker, Mixer, Riff Machine)
      const shortcuts = [
        ['window-playlist-F5', () => guest.key('F5', 'F5', 0x74)],
        ['window-rack-F6', () => guest.key('F6', 'F6', 0x75)],
        ['window-pianoroll-F7', () => guest.key('F7', 'F7', 0x76)],
        ['window-plugin-picker-F8', async () => { await guest.key('F8', 'F8', 0x77); await sleep(500); await guest.escape(); }],
        ['window-mixer-F9', () => guest.key('F9', 'F9', 0x78)],
      ];
      for (const [label, act] of shortcuts) {
        const alive = await recordStep(guest, steps, label, async () => {
          await guest.focusDesktop();
          await act();
          await sleep(400);
        });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log);
      }

      // 5. Core top menus sweep
      for (const m of MENU_FRACTIONS) {
        const alive = await recordStep(guest, steps, `menu-${m.name}`, async () => {
          await openMenuLabel(guest, m.fx, 0.45);
          await sleep(250);
          await guest.escape();
          await sleep(250);
        });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log);
      }

      return finalize(steps, consoleErrors, pageErrors, notes, guest, log);
    } finally {
      if (page) {
        page.off('console', onConsole);
        page.off('pageerror', onPageError);
      }
    }
  },
};

async function finalize(steps, consoleErrors, pageErrors, notes, guest, log) {
  const verdict = evaluateCrashCrawl({ steps, consoleErrors, pageErrors });
  const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
  notes.push(`Crash crawl: ok=${verdict.ok} steps=${verdict.totalSteps} failed=${verdict.failedCount} consoleErrors=${consoleErrors} pageErrors=${pageErrors}`);
  log(notes.at(-1));
  return result(verdict.ok && end.state === 'engine-idle', end.state, notes, verdict);
}
