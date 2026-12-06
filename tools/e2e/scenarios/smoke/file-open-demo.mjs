// (c) file-open-demo: Welcome closed with Escape (the default project opens), then File > Open (its shortcut Ctrl+O, the engine's Open) and the installer's
// demo song "DEDZII - NIGHT TERROR" (Data/Demo projects/Demo songs of the bundle's installer resources) given to the open box. The engine does not stop and the project opens.
// Issue #1421 (fixed): before the fix the engine stopped with exit code 134 about 5 s after the open (the stop reason is in the scenario's JSON, engineStop).
// The mark is off now: the scenario must pass.
import path from 'node:path';
import { clearProblems, closeWelcome, dismissProblems, FILE_DLG_DIAG_EXPR, noThanks, openProjectFile, sleep, waitProjectOpen, waitStable, WELCOME } from '../../lib/flow.mjs';

export const DEMO = path.join('Data', 'Demo projects', 'Demo songs', 'DEDZII - NIGHT TERROR.flp');
export const DEMO_OPEN_DIAG_EXPR =
  "(() => { const s = document.getElementById('fx-status'); const fd = window.__app?.fileDlg; const hist = Array.isArray(fd?.history) ? fd.history.slice(-5) : null; return { fxOpen: Boolean(document.getElementById('fx-input-files')), status: (s?.textContent ?? '').trim().slice(0, 120), statusError: s?.dataset?.error === '1', fileDlgOpen: Boolean(fd?.open), requests: fd?.requests?.length ?? null, history: hist }; })()";

export function formatDemoOpenFailureNote({ startTitle = null, end = null, dialog = null, fileDlgDiag = null, windows = [] } = {}) {
  const winSummary = Array.isArray(windows) && windows.length
    ? windows.slice(0, 12).map((w) => `${w.cls || '?'}(${JSON.stringify(w.title ?? '')})`).join(', ')
    : 'none';
  const errPart = end?.error ? `, error=${JSON.stringify(String(end.error).slice(0, 200))}` : '';
  const logPart = Array.isArray(fileDlgDiag?.lines) && fileDlgDiag.lines.length ? `, logLines=${JSON.stringify(fileDlgDiag.lines)}` : '';
  return `demo did not open (startTitle=${JSON.stringify(startTitle)}, endTitle=${JSON.stringify(end?.title ?? null)}, state=${end?.state ?? null}${errPart}, dialog=${JSON.stringify(dialog)}, windows=[${winSummary}]${logPart})`;
}

export default {
  name: 'file-open-demo',
  expectFail: null,
  async run({ guest, cdp, repo, log }) {
    const notes = [];
    const first = await waitStable(guest, 180000);
    notes.push(`first state ${first.state} after ${first.waitedMs} ms`);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes };
    if (await guest.findWindow((w) => w.cls === WELCOME)) {
      await noThanks(guest);
      await closeWelcome(guest);
    }
    const def = await waitProjectOpen(guest, first.title, 120000);
    notes.push(`default project ${def.opened ? 'open' : 'not open'}: title "${def.title}", state ${def.state}`);
    if (!def.opened) return { ok: false, engineState: def.state, notes };
    const dismissedInit = (await dismissProblems(guest)) ? 1 : 0;
    const settledProblems = await clearProblems(guest, { settleMs: 1500, limitMs: 6000 });
    if (dismissedInit + settledProblems > 0) {
      notes.push(`the "Problems loading the project" box of the default project was closed (${dismissedInit + settledProblems} time(s))`);
    }
    const demoPath = path.join(repo, 'lift', 'out-app', 'host', 'resources', DEMO);
    await openProjectFile(guest, cdp, demoPath, (m) => { notes.push(m); log(m); });
    const t0 = Date.now();
    let last = null;
    let problemsDuringOpen = false;
    while (Date.now() - t0 < 240000) {
      last = await guest.state().catch(() => null);
      if (last && (last.state === 'error' || last.state === 'exited')) break;
      if (last && last.state === 'engine-idle' && last.title !== def.title && Date.now() - t0 > 3000) break;
      if (await dismissProblems(guest)) problemsDuringOpen = true;
      await sleep(500);
    }
    await sleep(1500);
    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable', title: null };
    const opened = end.state === 'engine-idle' && end.title !== def.title;
    notes.push(`demo open ${opened} after ${Date.now() - t0} ms: title "${end.title}", state ${end.state}${problemsDuringOpen ? ', a Problems box came' : ''}`);
    if (!opened) {
      const dialog = await guest.ev(DEMO_OPEN_DIAG_EXPR).catch((e) => ({ evalError: String(e?.message ?? e).slice(0, 120) }));
      const fileDlgDiag = await guest.ev(FILE_DLG_DIAG_EXPR).catch(() => null);
      const windows = await guest.windows().catch(() => []);
      const diagNote = formatDemoOpenFailureNote({ startTitle: def.title, end, dialog, fileDlgDiag, windows });
      notes.push(diagNote);
      log(diagNote);
    }
    return { ok: opened, engineState: end.state, notes };
  },
};
