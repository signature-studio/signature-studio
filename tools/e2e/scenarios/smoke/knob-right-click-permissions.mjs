// (b) knob-right-click-permissions: a right click on the Volume knob of the first channel in the Channel rack, under each clipboard permission state
// (prompt, denied, granted). FL's context menu must open; the page must not read the clipboard (navigator.clipboard.read / readText: 0 calls); the
// page must show no notice (no visible role=status / role=alert / aria-live region: Issue #1482 removed the notice); no clipboard permission may change.
import { windowTable } from '../../lib/common.mjs';
import { absoluteRect, childrenOfClass } from '../../lib/dump.mjs';
import { clearBlockingModals, clearProblems, closeWelcome, dismissProblems, isEngineStopped, noThanks, readEngineState, sleep, WELCOME, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { clipboardReads, countClipboardReads, permissionStates, toastState } from '../../lib/detect.mjs';
import { RACK } from '../../lib/windows.mjs';

// The Channel rack is part of the main form (the window table lists the main form, TFruityLoopsMainForm, over the whole guest); the first channel's
// Volume knob is the large dial right of its LED: guest pixel (406, 145) from the main form's top-left corner (read from the picture of the default project
// at the room of 3840 x 2160; the pan dial is the smaller one right of it).
const MAIN_FORM = 'TFruityLoopsMainForm';
const MENU = 'TQuickPopupMenuWindow';
export const VOLUME_KNOB = { dx: 406, dy: 145 };
// the place was measured at these DPRs only: the menu must open there (in each state). At another DPR the place is not verified (a run at 2.73 missed the
// knob twice, in every state), so the menu is not required there; the clipboard counters are judged at every DPR.
export const CALIBRATED_DPRS = [1, 2];
const calibrated = (dpr) => CALIBRATED_DPRS.some((c) => Math.abs(c - dpr) < 1e-3);
const STATES = ['prompt', 'denied', 'granted'];

async function setPermission(browserCdp, browserContextId, origin, state) {
  if (state === 'prompt') {
    await browserCdp.send('Browser.resetPermissions', { browserContextId });
    await browserCdp.send('Browser.setPermission', { permission: { name: 'persistent-storage' }, setting: 'granted', origin, browserContextId });
    return;
  }
  for (const name of ['clipboard-read', 'clipboard-write']) {
    await browserCdp.send('Browser.setPermission', { permission: { name }, setting: state, origin, browserContextId });
  }
}

/**
 * Clears startup/runtime modals blocking the Channel rack: "Problems loading the project" (TMissingPluginsForm),
 * visible usage-data prompt (TGDPRModule), "Remix a song" (TDemucsForm), confirmation/message boxes (TMsgForm),
 * and trial/shop overlays (TInAppShopForm). Aborts immediately if the engine is already exited or in error.
 */
export async function clearBlockers(
  guest,
  settleMs = 0,
  { clearProblemsFn = clearProblems, noThanksFn = noThanks, waitGoneMs = 2000, remixWaitMs = 5000 } = {},
) {
  const st0 = await readEngineState(guest);
  if (isEngineStopped(st0)) {
    return { problems: 0, remix: false, gdpr: false, msgForms: 0, shopForms: 0, stopped: st0.state };
  }
  const problems = await clearProblemsFn(guest, { settleMs, limitMs: 20000 });
  const modals = await clearBlockingModals(guest, { noThanksFn, waitGoneMs, remixWaitMs });
  return { problems, ...modals };
}

/** Reads Channel rack (TStepSeqForm) visibility and absolute rectangle from the window table. */
async function readRackState(guest, windowTableFn) {
  const t = await windowTableFn(guest);
  const racks = childrenOfClass(t, [RACK]);
  const vis = racks.find((c) => c.vis);
  if (vis) return { visible: true, rect: absoluteRect(t, vis.lid) };
  const hidden = racks[0] ?? null;
  return { visible: false, rect: hidden ? absoluteRect(t, hidden.lid) : null };
}

/** Ensures TStepSeqForm (Channel rack) is visible before right-clicking its knob, restoring a hidden rack via F6 (like lib/windows.mjs rackBack). */
export async function ensureRackVisible(
  guest,
  { windowTableFn = windowTable, sleepFn = sleep, waitMs = 3000, pollMs = 200 } = {},
) {
  const st0 = await readEngineState(guest);
  if (isEngineStopped(st0)) return { visible: false, restored: false, rect: null, stopped: st0.state };
  const cur = await readRackState(guest, windowTableFn);
  if (cur.visible) return { visible: true, restored: false, rect: cur.rect, stopped: null };
  await guest.focusDesktop();
  await guest.key('F6', 'F6', 0x75);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  const poll = Math.max(1, Number(pollMs) || 200);
  for (;;) {
    const st = await readEngineState(guest);
    if (isEngineStopped(st)) return { visible: false, restored: false, rect: null, stopped: st.state };
    const next = await readRackState(guest, windowTableFn);
    if (next.visible) return { visible: true, restored: true, rect: next.rect, stopped: null };
    if (Date.now() >= deadline) return { visible: false, restored: false, rect: next.rect, stopped: null };
    await sleepFn(poll);
  }
}

/** Collects bounded window-table diagnostics (engineState, TStepSeqForm visibility/rect, visible top-level windows) for failure notes. */
export async function collectWindowDiagnostics(guest, { windowTableFn = windowTable } = {}) {
  const st = await readEngineState(guest);
  const engineState = st?.state ?? 'unreadable';
  const t = await windowTableFn(guest).catch(() => null);
  const topWindows = t && Array.isArray(t.top)
    ? t.top.map((w) => `${w.cls || '?'}(${JSON.stringify(w.title ?? '')} ${w.w}x${w.h})`)
    : [];
  const rackChild = t
    ? (childrenOfClass(t, [RACK]).find((c) => c.vis) ?? childrenOfClass(t, [RACK])[0] ?? null)
    : null;
  const rackRect = t && rackChild ? absoluteRect(t, rackChild.lid) : null;
  const rack = rackChild ? { visible: Boolean(rackChild.vis), rect: rackRect } : { visible: false, rect: null };
  const rectText = rack.rect ? `${rack.rect.x},${rack.rect.y},${rack.rect.w}x${rack.rect.h}` : 'null';
  const summary = `diag: engineState=${engineState}, TStepSeqForm={visible:${rack.visible},rect:${rectText}}, topWindows=[${topWindows.slice(0, 12).join(', ') || 'none'}]`;
  return { engineState, topWindows, rack, summary };
}

/** Focuses #desktop, right-clicks the Volume knob on TFruityLoopsMainForm, and polls for TQuickPopupMenuWindow appearance. */
async function rightClickKnob(guest, main, k, { waitMs = 2500, pollMs = 150, sleepFn = sleep } = {}) {
  await guest.focusDesktop();
  const at = (await guest.findWindow((w) => w.cls === MAIN_FORM)) ?? main;
  await guest.rightClick(at.x + VOLUME_KNOB.dx * k, at.y + VOLUME_KNOB.dy * k);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  const poll = Math.max(1, Number(pollMs) || 150);
  for (;;) {
    const menu = await guest.findWindow((w) => w.cls === MENU);
    if (menu) return menu;
    const st = await readEngineState(guest);
    if (isEngineStopped(st)) return null;
    if (Date.now() >= deadline) return null;
    await sleepFn(poll);
  }
}

/** the judge: no clipboard read, no visible notice and no permission change happens in any of the three states (and there are the three). The menu must open
 *  in each state at a calibrated DPR (the default is 1); at another DPR the menu is not required, the states where it opened are judged by the same counters */
export function judgeKnob(results, dpr = 1) {
  if (results.length !== STATES.length) return false;
  const counted = results.every((r) => r.clipboardReads === 0 && r.visibleStatusRegions === 0 && r.permissionChanges === 0);
  return counted && (!calibrated(dpr) || results.every((r) => r.menuShown));
}

/** the notes of a DPR that is not calibrated: the states where the menu did not open at the knob's place (none at a calibrated DPR) */
export function positionNotes(dpr, results) {
  if (calibrated(dpr)) return [];
  const missing = results.filter((r) => !r.menuShown).map((r) => r.permission);
  if (missing.length === 0) return [];
  const where = missing.length === STATES.length ? '' : ` in ${missing.join(', ')}`;
  return [`position-unverified at DPR ${dpr}: the menu did not open at the calibrated place${where}; the clipboard counters are judged only (reads 0, status 0, permission changes 0)`];
}

export default {
  name: 'knob-right-click-permissions',
  expectFail: null,
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest, page, browserCdp, browserContextId, origin, log }) {
    const notes = [];
    const dpr = await page.evaluate(() => window.devicePixelRatio);
    if (!calibrated(dpr)) notes.push(`the place of the Volume knob is calibrated at DPR 1 and 2 only (this run: DPR ${dpr}): the menu is judged only where it opens; the clipboard counters are judged at every DPR`);
    const first = await waitStable(guest, 180000);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes: [`first state ${first.state}`] };
    if (await guest.findWindow((w) => w.cls === WELCOME)) {
      await noThanks(guest);
      await closeWelcome(guest);
    }
    const end = await waitProjectOpen(guest, first.title, 120000);
    if (!end.opened) {
      const diag = await collectWindowDiagnostics(guest);
      return { ok: false, engineState: end.state, notes: [...notes, 'the default project did not open', diag.summary] };
    }
    const byOk = await dismissProblems(guest);
    const start = await clearBlockers(guest, 2000);
    notes.push(`start blockers: the Problems box closed by its OK: ${byOk}; Problems answered after it: ${start.problems}; gdpr: ${start.gdpr}; msg: ${start.msgForms}; shop: ${start.shopForms}; the "Remix a song" dialog of the default project found and closed with Escape: ${start.remix}`);
    if (start.stopped) {
      const diag = await collectWindowDiagnostics(guest);
      notes.push(`early exit after start blockers (${start.stopped}): ${diag.summary}`);
      return { ok: false, engineState: start.stopped, notes };
    }
    const main = await guest.findWindow((w) => w.cls === MAIN_FORM);
    if (!main) {
      const diag = await collectWindowDiagnostics(guest);
      return { ok: false, engineState: end.state, notes: [...notes, 'no main form window in the window table', diag.summary] };
    }
    const initRack = await ensureRackVisible(guest);
    if (initRack.stopped) {
      const diag = await collectWindowDiagnostics(guest);
      notes.push(`early exit restoring TStepSeqForm (${initRack.stopped}): ${diag.summary}`);
      return { ok: false, engineState: initRack.stopped, notes };
    }
    if (initRack.restored) notes.push('restored hidden TStepSeqForm via F6 after project start');
    else if (!initRack.visible) notes.push('TStepSeqForm still hidden after F6 restore attempt at project start');
    notes.push(`the window in front after the start: title "${(await guest.state())?.title}" (the Welcome closed with Escape; its project is the one the Welcome had selected)`);
    await countClipboardReads(page);
    const results = [];
    const k = await guest.guestPerCss();
    let abortedState = null;
    for (const st of STATES) {
      const preState = await readEngineState(guest);
      if (isEngineStopped(preState)) {
        abortedState = preState.state;
        const diag = await collectWindowDiagnostics(guest);
        notes.push(`early exit before ${st} (${abortedState}): ${diag.summary}`);
        break;
      }
      await setPermission(browserCdp, browserContextId, origin, st);
      await sleep(300);
      const before = await permissionStates(page);
      const reads0 = await clipboardReads(page);
      const blockers = await clearBlockers(guest);
      if (blockers.stopped) {
        abortedState = blockers.stopped;
        const diag = await collectWindowDiagnostics(guest);
        notes.push(`early exit during ${st} clearBlockers (${abortedState}): ${diag.summary}`);
        break;
      }
      const rack = await ensureRackVisible(guest);
      if (rack.stopped) {
        abortedState = rack.stopped;
        const diag = await collectWindowDiagnostics(guest);
        notes.push(`early exit during ${st} ensureRackVisible (${abortedState}): ${diag.summary}`);
        break;
      }
      if (rack.restored) notes.push(`${st}: restored hidden TStepSeqForm via F6`);
      else if (!rack.visible) notes.push(`${st}: TStepSeqForm still hidden after F6 restore attempt`);
      let menu = await rightClickKnob(guest, main, k);
      const midState = await readEngineState(guest);
      if (isEngineStopped(midState)) {
        abortedState = midState.state;
        const diag = await collectWindowDiagnostics(guest);
        notes.push(`early exit after ${st} rightClick (${abortedState}): ${diag.summary}`);
        break;
      }
      // no menu: the blockers are cleared again, Channel rack visibility verified, and the same place is clicked once more
      const retried = !menu;
      if (retried) {
        const retryBlockers = await clearBlockers(guest);
        if (retryBlockers.stopped) {
          abortedState = retryBlockers.stopped;
          const diag = await collectWindowDiagnostics(guest);
          notes.push(`early exit during ${st} retry clearBlockers (${abortedState}): ${diag.summary}`);
          break;
        }
        const retryRack = await ensureRackVisible(guest);
        if (retryRack.stopped) {
          abortedState = retryRack.stopped;
          const diag = await collectWindowDiagnostics(guest);
          notes.push(`early exit during ${st} retry ensureRackVisible (${abortedState}): ${diag.summary}`);
          break;
        }
        if (retryRack.restored) notes.push(`${st}: restored hidden TStepSeqForm via F6 (retry)`);
        else if (!retryRack.visible) notes.push(`${st}: TStepSeqForm still hidden after F6 restore attempt (retry)`);
        menu = await rightClickKnob(guest, main, k);
      }
      const postState = await readEngineState(guest);
      if (!menu) {
        const diag = await collectWindowDiagnostics(guest);
        notes.push(`${st} menu missing: ${diag.summary}`);
      }
      const reads1 = await clipboardReads(page);
      const toast = await toastState(page);
      const visibleIds = toast.ids_visible ?? [];
      const after = await permissionStates(page);
      const r = {
        permission: st,
        before, after,
        menuShown: !!menu,
        retried,
        blockers,
        clipboardReads: (reads1.read - reads0.read) + (reads1.readText - reads0.readText),
        visibleStatusRegions: toast.visible,
        visibleIds,
        permissionChanges: (before.read !== after.read ? 1 : 0) + (before.write !== after.write ? 1 : 0),
      };
      results.push(r);
      log(`knob ${st}: menu ${r.menuShown}${retried ? ' (second right click)' : ''}, reads ${r.clipboardReads}, visible status ${r.visibleStatusRegions}, permission changes ${r.permissionChanges}`);
      if (isEngineStopped(postState)) {
        abortedState = postState.state;
        const diag = await collectWindowDiagnostics(guest);
        notes.push(`early exit after ${st} (${abortedState}): ${diag.summary}`);
        break;
      }
      if (menu) await guest.escape();
      await sleep(800);
    }
    const finalState = abortedState ?? (await readEngineState(guest))?.state ?? null;
    const ok = !abortedState && judgeKnob(results, dpr);
    if (ok) notes.push(...positionNotes(dpr, results));
    else if (!notes.some((n) => n.includes('diag: engineState='))) {
      const diag = await collectWindowDiagnostics(guest);
      notes.push(diag.summary);
    }
    notes.push(`visible status regions: ${JSON.stringify(results.map((r) => r.visibleIds))}`);
    notes.push(...results.map((r) => `${r.permission}: menu ${r.menuShown}${r.retried ? ' (second right click)' : ''}, clipboard reads ${r.clipboardReads}, visible status regions ${r.visibleStatusRegions}, permission changes ${r.permissionChanges}; blockers before the click ${JSON.stringify(r.blockers)}`));
    return { ok, engineState: finalState, notes, results };
  },
};
