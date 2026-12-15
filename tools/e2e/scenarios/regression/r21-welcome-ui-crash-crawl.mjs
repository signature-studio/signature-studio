// R21 (Project Crucible Exploratory Crash Crawler) welcome-ui-crash-crawl:
// Systematically exercises high-risk Welcome cards (including Launch Loop Starter), multi-plugin demos
// (Asher Postman - Future House.flp loading >5 xmod plugins), all 10 Settings tabs, and core toolbars/menus.
// Asserts 0 engine aborts (state === 'engine-idle', exit === null) and 0 browser console/page errors.
import fs from 'node:fs';
import path from 'node:path';
import { clearProblems, closeWelcome, dismissProblems, MISSING_PLUGINS, noThanks, openProjectFile, sleep, waitProjectOpen, waitStable, WELCOME } from '../../lib/flow.mjs';
import { evaluateCrashCrawl, formatCrashCrawlFailureLines } from '../../lib/perceptual.mjs';
import { closeRemix, engineLines, MAIN, openMenuLabel, openSettings, POPUP, result, table, tops, under } from './common.mjs';

const SCENARIO = {
  name: 'welcome-ui-crash-crawl',
  report: 'R21',
  expect: 'Welcome Launch Loop Starter + Future House multi-plugin demo + all 10 Settings tabs + core windows/menus: 0 engine aborts and 0 console/page errors',
  expectFail: null,
};

const FUTURE_HOUSE = path.join('Data', 'Demo projects', 'Demo songs', 'Asher Postman - Future House.flp');
// Welcome screen card positions (verified in #230: Loop Starter is at fy ~0.19; Chord Progression ~0.32; Remix a song ~0.44)
const LOOP_STARTER_CARD = { fx: 0.24, fy: 0.19 };
const BLOCKING_MODALS = new Set([MISSING_PLUGINS, 'TMsgForm', 'TDemucsForm', 'TInAppShopForm', POPUP]);
const MENU_FRACTIONS = [
  { name: 'FILE', fx: 0.04 },
  { name: 'ADD', fx: 0.25 },
  { name: 'TOOLS', fx: 0.82 },
  { name: 'HELP', fx: 0.94 },
];

async function altKey(guest, code, key, vk) {
  await guest.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'AltLeft', key: 'Alt', windowsVirtualKeyCode: 0x12, nativeVirtualKeyCode: 0x12, modifiers: 1 });
  await sleep(40);
  await guest.key(code, key, vk, 1);
  await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'AltLeft', key: 'Alt', windowsVirtualKeyCode: 0x12, nativeVirtualKeyCode: 0x12, modifiers: 0 });
  await sleep(40);
}

export const SETTINGS_OPEN_ATTEMPTS = 3;
export const CONSECUTIVE_NULL_STATE_LIMIT = 3;
const PAGE_DEAD_RE = /Target crashed|Page crashed|Session closed|has been closed/i;

/** Picks a safe uncovered bottom-edge focus point on TFruityLoopsMainForm (returning null if all candidates are occluded by visible child controls or other top-level windows) to restore Win32 foreground activation without hitting menus, floating windows, or transport controls. */
export function pickMainFocusPoint(rows = []) {
  const main = tops(rows).find((w) => w.cls === MAIN && w.w > 24 && w.h > 24);
  if (!main) return null;
  const occluders = [
    ...under(rows, main.lid),
    ...tops(rows).filter((w) => w.lid !== main.lid),
  ].filter((w) => w.vis && w.w > 0 && w.h > 0);
  const candidates = [
    { x: main.ax + main.w - 12, y: main.ay + main.h - 12 },
    { x: main.ax + Math.round(main.w * 0.5), y: main.ay + main.h - 8 },
    { x: main.ax + 12, y: main.ay + main.h - 12 },
  ];
  const uncovered = candidates.find(
    (p) => !occluders.some((w) => p.x >= w.ax && p.x <= w.ax + w.w && p.y >= w.ay && p.y <= w.ay + w.h),
  );
  return uncovered ?? null;
}

/** Focuses #desktop and TFruityLoopsMainForm before pressing F10 to open Settings (TMIDIForm), retrying up to `attempts` times on slow-VM focus slips without masking engine aborts. */
export async function openSettingsWithFocus(
  guest,
  {
    notes = null,
    attempts = SETTINGS_OPEN_ATTEMPTS,
    settleMs = 400,
    dismissModals = dismissBlockingModals,
    openFn = openSettings,
    tableFn = table,
    sleepFn = sleep,
  } = {},
) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const curState = await guest.state().catch(() => null);
    if (curState && (curState.state === 'error' || curState.state === 'exited')) return null;
    await dismissModals(guest, { notes });
    await guest.focusDesktop();
    if (attempt > 1) {
      await guest.escape();
      if (settleMs > 0) await sleepFn(settleMs);
    }
    const rows = await tableFn(guest).catch(() => []);
    const focusPt = pickMainFocusPoint(rows);
    if (focusPt) {
      await guest.click(focusPt.x, focusPt.y);
      if (settleMs > 0) await sleepFn(settleMs);
      await guest.focusDesktop();
    }
    const st = await openFn(guest);
    if (st) return st;
    if (attempt < attempts && notes) {
      notes.push(`openSettings attempt ${attempt}/${attempts} did not open TMIDIForm; retrying`);
    }
  }
  return null;
}

/** Dismisses modal dialogs (Problems loading, Confirm/Save changes, Remix, Trial, stray popups) that block project load or F10. */
async function dismissBlockingModals(guest, { discardSave = false, notes = null } = {}) {
  let dismissed = 0;
  let escapedConfirm = false;
  for (let round = 0; round < 6; round++) {
    const s = await guest.state().catch(() => null);
    if (s && (s.state === 'error' || s.state === 'exited')) break;
    const t = await table(guest).catch(() => []);
    const top = tops(t);
    const missing = top.find((w) => w.cls === MISSING_PLUGINS || /Problems loading/i.test(w.text));
    if (missing) {
      dismissed++;
      if (!(await dismissProblems(guest).catch(() => false))) {
        await clearProblems(guest, { settleMs: 400, limitMs: 5000 }).catch(() => {});
      }
      continue;
    }
    const remix = top.find((w) => w.cls === 'TDemucsForm');
    if (remix) {
      dismissed++;
      await closeRemix(guest).catch(() => {});
      continue;
    }
    const msg = top.find((w) => w.cls === 'TMsgForm');
    if (msg) {
      dismissed++;
      const label = `${msg.cls}[${msg.text}]`;
      const isGone = async () => !tops(await table(guest).catch(() => [])).some((w) => w.lid === msg.lid);
      if (discardSave && /Confirm/i.test(msg.text)) {
        const noBtn = under(t, msg.lid).find((c) => c.vis && /^&?no$|don'?t save/i.test(c.text.trim()));
        if (noBtn) {
          await guest.click(noBtn.ax + noBtn.w / 2, noBtn.ay + noBtn.h / 2);
          await sleep(500);
        }
        if (!(await isGone())) {
          await guest.focusDesktop();
          await guest.key('KeyN', 'n', 0x4e);
          await sleep(600);
        }
        if (!(await isGone())) {
          await guest.focusDesktop();
          await altKey(guest, 'KeyN', 'n', 0x4e);
          await sleep(600);
        }
        if (!(await isGone())) {
          await guest.focusDesktop();
          await guest.escape();
          await sleep(500);
          escapedConfirm = true;
        }
      } else {
        await guest.focusDesktop();
        await guest.escape();
        await sleep(400);
        if (!(await isGone())) {
          await guest.key('Enter', 'Enter', 13);
          await sleep(400);
        }
      }
      if (notes) notes.push(`dismissed modal ${label}${escapedConfirm ? ' (escaped)' : ''}`);
      continue;
    }
    const popupOrShop = top.find((w) => w.cls === 'TInAppShopForm' || w.cls === POPUP);
    if (popupOrShop) {
      dismissed++;
      await guest.focusDesktop();
      await guest.escape();
      await sleep(400);
      continue;
    }
    break;
  }
  return { dismissed, escapedConfirm };
}

/**
 * Polls until Future House finishes loading (preserving the exact engine-idle + !hasModal +
 * title/log/escapedConfirm completion contract), while exiting immediately if the page crashes,
 * closes, throws a dead-page error, reports engine error/exited, or yields consecutive null states.
 */
export async function waitDemoLoadStep(
  guest,
  {
    beforeMain = '',
    logStart = 0,
    page = null,
    isCrashed = () => false,
    notes = null,
    timeoutMs = 120000,
    pollMs = 500,
    minElapsedMs = 3000,
    escapedConfirmMinMs = 6000,
    maxNullStates = CONSECUTIVE_NULL_STATE_LIMIT,
    dismissModals = dismissBlockingModals,
    tableFn = table,
    engineLinesFn = engineLines,
    sleepFn = sleep,
  } = {},
) {
  const t0 = Date.now();
  const nullLimit = Math.max(1, Number(maxNullStates) || CONSECUTIVE_NULL_STATE_LIMIT);
  let sawEscapedConfirm = false;
  let nullStates = 0;
  let lastTransientErr = null;
  let crashedDuringWait = false;
  const onCrash = () => { crashedDuringWait = true; };
  if (page) {
    page.on('crash', onCrash);
  }
  const checkDead = () => crashedDuringWait || isCrashed() || Boolean(page?.isClosed?.());
  try {
    while (Date.now() - t0 < timeoutMs) {
      if (checkDead()) {
        const reason = `renderer crashed during demo-future-house after ${Date.now() - t0} ms`;
        if (notes) notes.push(reason);
        return { status: 'crashed', reason };
      }
      let st = null;
      let stateErr = null;
      try {
        st = await guest.state();
      } catch (e) {
        stateErr = String(e?.message ?? e);
      }
      if (checkDead() || (stateErr && PAGE_DEAD_RE.test(stateErr))) {
        const detail = stateErr ? ` (${stateErr.slice(0, 160)})` : '';
        const reason = `renderer crashed during demo-future-house after ${Date.now() - t0} ms${detail}`;
        if (notes) notes.push(reason);
        return { status: 'crashed', reason };
      }
      if (stateErr) {
        lastTransientErr = stateErr;
        await sleepFn(pollMs);
        continue;
      }
      if (!st) {
        nullStates++;
        if (nullStates >= nullLimit) {
          const reason = `guest.state() unreadable (${nullStates} consecutive null reads after ${Date.now() - t0} ms)`;
          if (notes) notes.push(reason);
          return { status: 'unreadable', reason };
        }
        await sleepFn(pollMs);
        continue;
      }
      nullStates = 0;
      lastTransientErr = null;
      if (st.state === 'error' || st.state === 'exited') {
        return { status: 'stopped', state: st.state };
      }
      const mod = await dismissModals(guest, { discardSave: true, notes });
      if (checkDead()) {
        const reason = `renderer crashed during demo-future-house modal dismissal after ${Date.now() - t0} ms`;
        if (notes) notes.push(reason);
        return { status: 'crashed', reason };
      }
      if (mod?.escapedConfirm) sawEscapedConfirm = true;
      const top = tops(await tableFn(guest).catch(() => []));
      const mainTitle = top.find((w) => w.cls === MAIN)?.text ?? st.title ?? '';
      const hasModal = top.some((w) => BLOCKING_MODALS.has(w.cls) || /Problems loading/i.test(w.text));
      const lines = (await engineLinesFn(guest).catch(() => [])).slice(logStart);
      const logHit = lines.some((l) => l.includes('Future House'));
      const loaded = mainTitle !== beforeMain || logHit;
      const elapsed = Date.now() - t0;
      if (st.state === 'engine-idle' && !hasModal && elapsed > minElapsedMs && (loaded || (sawEscapedConfirm && elapsed > escapedConfirmMinMs))) {
        return { status: 'loaded', sawEscapedConfirm };
      }
      await sleepFn(pollMs);
    }
    if (lastTransientErr && notes) {
      notes.push(`demo-future-house timed out after transient guest.state() error: ${lastTransientErr.slice(0, 160)}`);
    }
    return { status: 'timeout', sawEscapedConfirm };
  } finally {
    if (page) {
      page.off('crash', onCrash);
    }
  }
}

async function recordStep(guest, steps, name, fn, { isCrashed = () => false } = {}) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = String(e?.message ?? e).slice(0, 240);
  }
  if (isCrashed() || (err && PAGE_DEAD_RE.test(err))) {
    const crashErr = err && /renderer crashed/i.test(err)
      ? err
      : (err ? `renderer crashed (${err})`.slice(0, 240) : 'renderer crashed');
    steps.push({ name, state: 'unreadable', exitCode: null, error: crashErr });
    return false;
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
    let pageCrashed = false;
    const onConsole = (m) => { if (m.type() === 'error') consoleErrors++; };
    const onPageError = () => { pageErrors++; };
    const onCrash = () => {
      pageCrashed = true;
      notes.push(`renderer crashed (page crash event at ${new Date().toISOString()})`);
    };
    const isCrashed = () => pageCrashed || Boolean(page?.isClosed?.());
    if (page) {
      page.on('console', onConsole);
      page.on('pageerror', onPageError);
      page.on('crash', onCrash);
    }

    try {
      const first = await waitStable(guest, 180000);
      if (first.state !== 'engine-idle') {
        return result(false, first.state, [...notes, `initial boot failed: ${first.state}`]);
      }

      // 1. Welcome -> Launch Loop Starter (catches Delphi SEH across ss_call_guest host callback)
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
        }, { isCrashed });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed: isCrashed() });
        if (await guest.findWindow((w) => w.cls === WELCOME)) {
          await closeWelcome(guest);
        }
      }

      const opened = await waitProjectOpen(guest, first.title, 120000);
      if (!opened.opened) {
        steps.push({ name: 'open-default-project', state: opened.state, exitCode: null, error: isCrashed() ? 'renderer crashed' : 'default project did not open' });
        return finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed: isCrashed() });
      }
      await dismissBlockingModals(guest, { notes });
      await clearProblems(guest, { settleMs: 1000, limitMs: 10000 });
      await dismissBlockingModals(guest, { notes });

      // 2. Open Future House multi-plugin demo (catches real-module import-table cap crashes on >5 xmod DLLs)
      const futureHousePath = path.join(repo, 'lift', 'out-app', 'host', 'resources', FUTURE_HOUSE);
      if (fs.existsSync(futureHousePath)) {
        const alive = await recordStep(guest, steps, 'demo-future-house', async () => {
          const beforeMain = tops(await table(guest)).find((w) => w.cls === MAIN)?.text ?? (await guest.state())?.title ?? '';
          const logStart = (await engineLines(guest).catch(() => [])).length;
          await openProjectFile(guest, cdp, futureHousePath, log);
          const waitRes = await waitDemoLoadStep(guest, { beforeMain, logStart, page, isCrashed, notes });
          if (waitRes.status === 'crashed' || waitRes.status === 'unreadable') {
            throw new Error(waitRes.reason);
          }
          if (waitRes.status === 'stopped') return;
          await clearProblems(guest, { settleMs: 1000, limitMs: 10000 });
          await dismissBlockingModals(guest, { discardSave: true, notes });
          await sleep(1000);
        }, { isCrashed });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed: isCrashed() });
      }

      // 3. Crawl all 10 Settings tabs (F10)
      const aliveSettings = await recordStep(guest, steps, 'settings-all-10-tabs', async () => {
        const st = await openSettingsWithFocus(guest, { notes });
        if (!st) {
          const openWins = tops(await table(guest).catch(() => [])).map((w) => `${w.cls}[${w.text}]`).join(', ');
          throw new Error(`Settings (TMIDIForm) did not open (top windows: ${openWins || 'none'})`);
        }
        for (let s = 0; s < 10; s++) {
          const t = await table(guest);
          const cur = tops(t).find((w) => w.lid === st.lid);
          const bar = cur ? under(t, cur.lid).find((w) => w.cls === 'TQuickSheetSelector') : null;
          if (!bar) break;
          await guest.click(bar.ax + ((s + 0.5) * bar.w) / 10, bar.ay + bar.h / 2);
          await sleep(300);
        }
        await guest.focusDesktop();
        await guest.escape();
        await sleep(300);
      }, { isCrashed });
      if (!aliveSettings) return finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed: isCrashed() });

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
        }, { isCrashed });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed: isCrashed() });
      }

      // 5. Core top menus sweep
      for (const m of MENU_FRACTIONS) {
        const alive = await recordStep(guest, steps, `menu-${m.name}`, async () => {
          await openMenuLabel(guest, m.fx, 0.45);
          await sleep(250);
          await guest.escape();
          await sleep(250);
        }, { isCrashed });
        if (!alive) return finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed: isCrashed() });
      }

      return finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed: isCrashed() });
    } finally {
      if (page) {
        page.off('console', onConsole);
        page.off('pageerror', onPageError);
        page.off('crash', onCrash);
      }
    }
  },
};

async function finalize(steps, consoleErrors, pageErrors, notes, guest, log, { crashed = false } = {}) {
  const dead = crashed || steps.some((s) => s?.error && PAGE_DEAD_RE.test(String(s.error)));
  const verdict = evaluateCrashCrawl({ steps, consoleErrors, pageErrors });
  const end = dead ? { state: 'unreadable' } : ((await guest.state().catch(() => null)) ?? { state: 'unreadable' });
  notes.push(`Crash crawl: ok=${verdict.ok} steps=${verdict.totalSteps} failed=${verdict.failedCount} consoleErrors=${consoleErrors} pageErrors=${pageErrors}`);
  log(notes.at(-1));
  for (const line of formatCrashCrawlFailureLines(verdict, end.state)) {
    notes.push(line);
  }
  return result(!dead && verdict.ok && end.state === 'engine-idle', end.state, notes, verdict);
}
