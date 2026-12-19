// resilience/new-ctrl-o-probe: a probe, not a judge (PM triage of resilience/demo-open-replace-50). The page is started; Ctrl+O (File > Open) is sent and the file box (#fx-input-files)
// is waited for up to 8 s; Escape closes it. Then File > New (Ctrl+N), and Ctrl+O again. Each stage records what the page shows (notes: one JSON line per stage).
// The three candidates are NOT judged here: (a) a trial WebView2 face left after Ctrl+N takes the keyboard; (b) Ctrl+O does not reach the engine's File > Open (a window or a modal in front);
// (c) a file dialog request left pending in the engine makes the new request CANCEL (app/src/engine/wasm-runtime.ts ss_filedlg_host_pick). The verdict is for the next fix Task.
// ok is true when every stage runs to its end; a read that does not answer is null (not an error).
import { defineScenario } from '../../lib/scenario.mjs';
import { resetProject } from '../../lib/common.mjs';
import { sleep, WINDOW } from '../../lib/flow.mjs';
import { startIfStopped, stateName } from '../../lib/resilience.mjs';

const BOX_WAIT_MS = 8000;

const PAGE_PROBE = `(() => {
  const a = window.__app;
  const fd = a ? a.fileDlg : null;
  const hist = fd && Array.isArray(fd.history) ? fd.history : null;
  const act = document.activeElement;
  const faces = Array.from(document.querySelectorAll('[data-ss-webview2]'));
  const lines = a && typeof a.pageLog === 'function' ? a.pageLog() : null;
  return {
    requests: fd && Array.isArray(fd.requests) ? fd.requests.length : null,
    open: fd && typeof fd.open === 'boolean' ? fd.open : null,
    lastHistory: hist && hist.length ? hist[hist.length - 1] : null,
    fxInputFiles: Boolean(document.getElementById('fx-input-files')),
    activeElement: act ? { tag: act.tagName, id: act.id || null } : null,
    webview2: { count: faces.length, styleDisplay: faces.map((f) => f.style.display || null) },
    pageLog: Array.isArray(lines) ? lines.filter((l) => /filedlg|dialog|Open|cancel/i.test(String(l))).slice(-8).map((l) => String(l).slice(0, 120)) : null,
  };
})()`;

const requestCount = (guest) => guest.ev('window.__app?.fileDlg?.requests?.length ?? null').catch(() => null);

/** what the page shows now; each item is null when it does not answer */
async function snapshot(guest, requestsBefore) {
  const page = await guest.ev(PAGE_PROBE).catch(() => null);
  const windows = await guest.windows().then((ws) => ws.map((w) => w.cls), () => null);
  const requestsAfter = page?.requests ?? null;
  return {
    requestsDelta: typeof requestsAfter === 'number' && typeof requestsBefore === 'number' ? requestsAfter - requestsBefore : null,
    open: page?.open ?? null,
    lastHistory: page?.lastHistory ?? null,
    fxInputFiles: page?.fxInputFiles ?? null,
    activeElement: page?.activeElement ?? null,
    webview2: page?.webview2 ?? null,
    windows,
    pageLog: page?.pageLog ?? null,
  };
}

/** a stage without Ctrl+O: its action, then what the page shows */
async function plainStage(name, guest, act) {
  const requestsBefore = await requestCount(guest);
  const rec = { stage: name, appeared: null, waitedMs: null, error: null };
  try {
    await act();
  } catch (e) {
    rec.error = String(e?.message ?? e).slice(0, 300);
  }
  return Object.assign(rec, await snapshot(guest, requestsBefore));
}

/** a stage with Ctrl+O: the file box is waited for up to 8 s; what the page shows is recorded while it is up, then Escape closes it */
async function openStage(name, guest) {
  const requestsBefore = await requestCount(guest);
  const rec = { stage: name, appeared: false, waitedMs: null, error: null };
  try {
    await guest.focusDesktop();
    await guest.ctrl('KeyO', 'o', 79);
    const t0 = Date.now();
    while (!rec.appeared && Date.now() - t0 < BOX_WAIT_MS) {
      rec.appeared = Boolean(await guest.ev(WINDOW).catch(() => null));
      if (!rec.appeared) await sleep(250);
    }
    rec.waitedMs = Date.now() - t0;
  } catch (e) {
    rec.error = String(e?.message ?? e).slice(0, 300);
  }
  Object.assign(rec, await snapshot(guest, requestsBefore));
  if (rec.appeared) {
    await guest.escape().catch(() => {});
    await sleep(800);
  }
  return rec;
}

export default defineScenario({
  id: 'resilience/new-ctrl-o-probe',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest, page, log }) {
    const stages = [];
    stages.push(await plainStage('start', guest, () => startIfStopped(guest, page, log)));
    stages.push(await openStage('ctrl-o-1', guest));
    stages.push(await plainStage('new', guest, () => resetProject(guest)));
    stages.push(await openStage('ctrl-o-2', guest));
    for (const s of stages) log(`stage ${s.stage}: box ${s.appeared}, waited ${s.waitedMs} ms, requests +${s.requestsDelta}, error ${s.error}`);
    return {
      ok: stages.every((s) => s.error === null),
      engineState: await stateName(guest),
      notes: stages.map((s) => JSON.stringify(s)),
      results: { stages },
    };
  },
});
