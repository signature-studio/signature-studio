#!/usr/bin/env node
// tools/plugin-run/vital-reopen-shop-probe.mjs (Issue #3329, after Issues #3326 and #3283): whether the trial window (TInAppShopForm) stops File > Save as after a saved project is opened again. A diagnosis, not a check.
// It copies the run and the records of tools/plugin-run/vital-reopen-save-probe.mjs (Issue #3326), and changes its steps: save A (File > Save as) is written as there, and the trial window that shows after it is recorded and closed with Escape (the closes are timed).
// After the reopen's load is complete (waitReopened, as there), the trial window and the main form's title are recorded before File > Save as. The title names the reopened file when it contains the save A name.
// When the trial window is there, Escape closes it, 2 s pass, and the same record is taken again. File > Save as (save B) is pressed only when the title still names the reopened file; when the title has become anonymous, it is not pressed and that record is kept.
// The categories: (A) the trial window was closed, the title still names the file, and the Save window opened after the press; (B) the same, but no Save window opened; (C) the title was anonymous before the press.
// Each press is recorded as in the save probe: the snapshots (the file dialog requests, the windows, TInAppShopForm) before the press, after the Save window wait and after the step, the Save window wait (up to SAVE_DIALOG_MS),
// the wait until the file is listed (up to SAVE_MS), the page and engine lines after the press (the vital.vst3 lines are left out), and whether the guest's own Save window (TNewProjForm "Save as") is listed.
// The window API trace is on from each press to the end of its step, so the file lines are printed (as the e2e menus do). Each wait is timed in ms from the start of this script.
// The exit code is 0 when the record was taken: the save B record, or the title record when (C). The reopen's load must complete for either; otherwise save B is not tried.
// Imported, not changed here: run.mjs, menuPath (tools/e2e/lib/common.mjs), and the page log and saved file helpers (tools/e2e/lib/file.mjs). Copied: the helpers of vital-reopen-save-probe.mjs, vital-reopen-stall.mjs and vital-state-null.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cdp, freePort, launchChrome, shutdown, sleep } from '../boot-check/cdp.mjs';
import { stageAssets } from '../boot-check/stage-assets.mjs';
import { isProblemsWindow, openProjectInDialog, resolveNames, sceneProjectFor, wasmReadRe, waitForProjectLoad } from './run.mjs';
import { menuPath } from '../e2e/lib/common.mjs';
import { capturePageLogBaseline, diffSavedFiles, savedFiles, SHOP, slicePageLogSince } from '../e2e/lib/file.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const appDir = path.join(repo, 'app');
const BUNDLE = 'ss-Oz';
const bundleDir = path.join(repo, 'lift', 'out-app', 'bundle', 'raw', BUNDLE);
const brDir = path.join(repo, 'lift', 'out-app', 'bundle', 'br', BUNDLE);
const roots = ['host-extra', 'host'].map((d) => path.join(repo, 'lift', 'out-app', d, 'resources'));
const PLUGIN = 'Vital';
const origin = Date.now();
const now = () => Date.now() - origin;
const WAIT_LIMIT_MS = 180000;
const POLL_MS = 1000;
const LOG_POLL_MS = 200;
const CDP_TIMEOUT_MS = 20000;
const QUIET_MS = 4000;
const WASM_WAIT_MS = 60000;
const PROJECT_LOAD_MS = 90000;
const REOPEN_SETTLE_MS = 2000;
const SAVE_DIALOG_MS = 15000;
const SAVE_MS = 40000;
const LINE_MAX = 300;
const LIST_MAX = 80;
const SCENE_ROOM_W = 1836;
const SCENE_ROOM_H = 1056;
const SCENE_VIEW_START = { width: 2176, height: 1092 };
const SCENE_NO_THANKS = { dx: 512, dy: 307 };
const SCENE_LIST = { dx: 235, dy: 180 };
const SCENE_DEFAULT_ROW = { dx: 235, dy: 117 };
const WELCOME = 'TWelcomeWizard';
const MAIN_FORM = 'TFruityLoopsMainForm';
const TOTALS_RE = /fle: warn: vital\.vst3 totals: calls (\d+)/;
const VITAL_RE = /vital\.vst3/;
const FILE_LINE_RE = /vfs-|dialog|save|\.flp|opfs/i;
const VFS_OPEN_RE = /vfs-open: "([^"]*)" access=/;
const VFS_READ_RE = /vfs-read: "([^"]*)" at (\d+) (\d+) bytes/;

// the isolation flags of tools/plugin-run/run.mjs (the same as tools/boot-check/boot-bundle.mjs)
const ISOLATION = [
  '--password-store=basic',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--no-proxy-server', '--disable-ipv6', '--disable-quic',
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--disable-domain-reliability',
  '--no-pings', '--metrics-recording-only', '--disable-client-side-phishing-detection', '--disable-breakpad', '--disable-extensions', '--safebrowsing-disable-auto-update', '--disable-search-engine-choice-screen', '--no-service-autorun',
  '--disable-features=OptimizationHints,MediaRouter,Translate,CertificateTransparencyComponentUpdater,NetworkTimeServiceQuerying,AutofillServerCommunication,OptimizationGuideModelDownloading,SafeBrowsingEnhancedProtection,PrivacySandboxSettings4,Variations,SafeBrowsing,SafeBrowsingHashPrefixRealTimeLookups,HashPrefixRealTimeLookups,SafeBrowsingOnUIThread,SafeBrowsingNewGmsApiForBrowseUrlDatabaseCheck',
  '--variations-server-url=http://127.0.0.1:9/', '--disable-field-trial-config',
  '--force-color-profile=srgb', '--disable-lcd-text',
];

const SNAPSHOT = `(() => { const a = window.__app ?? null; return { state: a ? a.state : null, error: a && a.error ? a.error : null, exit: a && a.exit ? { reason: a.exit.reason, code: a.exit.code } : null, imageReads: a ? a.imageReads : [] }; })()`;
const SCENE_ROOM = `(() => { const s = document.getElementById('stage').getBoundingClientRect(); return { sw: s.width, sh: s.height, iw: window.innerWidth, ih: window.innerHeight }; })()`;
const SCENE_GEOMETRY = `(() => { const r = document.getElementById('desktop').getBoundingClientRect(); const g = window.__app.screen.guest; return { x: r.x, y: r.y, w: r.width, h: r.height, gw: g.width, gh: g.height }; })()`;
const SCENE_WINDOWS = `(async () => (await window.__app.deskDumpBase64(false)).windows)()`;
const SAVE_WINDOW_OPEN = "Boolean(window.__app?.fileDlg?.open || (() => { const e = document.getElementById('fx-filename'); return Boolean(e && e.getClientRects().length > 0); })())";
const FX_OK_POINT = "(() => { const e = document.getElementById('fx-ok'); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()";
const FOCUS_DESKTOP = "document.getElementById('desktop')?.focus({ preventScroll: true }); true";
const TITLE = 'document.title';
const FILEDLG_STATE = "(() => { const fd = window.__app?.fileDlg; const req = Array.isArray(fd?.requests) ? fd.requests : []; const last = req.length ? req[req.length - 1] : null; const hist = Array.isArray(fd?.history) ? fd.history : []; const lh = hist.length ? hist[hist.length - 1] : null; return { count: req.length, open: Boolean(fd?.open), last: last ? { id: last.id, save: last.save, activationActive: last.activationActive, msSinceInput: last.msSinceInput } : null, history: lh ? { id: lh.id, kind: lh.kind, outcome: lh.outcome, files: lh.files, bytes: lh.bytes } : null, historyCount: hist.length }; })()";
// the functions below take their values as arguments (Runtime.callFunctionOn), so no value is written into the text of an expression
const SET_SAVE_NAME_FN = 'function (name) { const i = document.getElementById("fx-filename"); if (!i) return false; i.value = name; i.dispatchEvent(new Event("input")); return true; }';
const READ_SAVED_B64_FN = 'async function (opfsPath) { const u = new Uint8Array(await window.__app.readSaved(opfsPath)); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }';

const log = (s) => process.stdout.write(`${s}\n`);
const clip = (s, n = LINE_MAX) => String(s ?? '').slice(0, n);

/** the windows of a window list: the lid at (x, y) and the class of each line (the page's format: lid N at (x, y) WxH ... class "..." title "...") */
function parseWindows(text) {
  return text.split('\n').map((l) => /^lid (\d+) at \((-?\d+), (-?\d+)\) (\d+)x(\d+)(.*)$/.exec(l)).filter(Boolean).map((m) => {
    const names = /class "([^"]*)"/.exec(m[6]);
    const title = /title "([^"]*)"/.exec(m[6]);
    return { lid: Number(m[1]), x: Number(m[2]), y: Number(m[3]), w: Number(m[4]), h: Number(m[5]), cls: names ? names[1] : '', title: title ? title[1] : '' };
  });
}

/** one engine line that the probe reads: the vital.vst3 totals line ({ kind, n }), a file open or read (the window API trace: { kind, path, at, got }); null for any other line */
function parseLine(text) {
  let m = TOTALS_RE.exec(text);
  if (m) return { kind: 'totals', n: Number(m[1]) };
  m = VFS_OPEN_RE.exec(text);
  if (m) return { kind: 'open', path: m[1] };
  m = VFS_READ_RE.exec(text);
  if (m) return { kind: 'read', path: m[1], at: Number(m[2]), got: Number(m[3]) };
  return null;
}

/** the text of the file dialog state from the page: the request count, the last request (save, activationActive, msSinceInput), open, the last answer (history) */
const fdText = (fd) => {
  if (!fd || fd.error) return `fileDlg unreadable (${fd?.error ?? 'none'})`;
  const last = fd.last ? `last request #${fd.last.id}: save ${fd.last.save}, activationActive ${fd.last.activationActive}, msSinceInput ${fd.last.msSinceInput}` : 'no request';
  const h = fd.history ? `last result #${fd.history.id} ${fd.history.kind} ${fd.history.outcome} (files ${fd.history.files}, bytes ${fd.history.bytes})` : 'no result';
  return `requests ${fd.count}; open ${fd.open}; ${last}; ${h}; results ${fd.historyCount}`;
};
const winText = (ws) => (ws.length ? ws.map((w) => `${w.cls} "${clip(w.title, 80)}"`).join('; ') : 'none');
const snapText = (s) => `${fdText(s.fd)}; windows [${winText(s.windows)}]; TInAppShopForm ${s.shop}`;

/** the record of one save is taken when its before, middle and after snapshots and its press are there and it has no error */
const taken = (row) => Boolean(row && !row.error && row.before && row.press && row.mid && row.after);

/** the main form's title in a snapshot (null when the main form is not listed) */
const mainTitleOf = (s) => {
  const m = (s?.windows ?? []).find((w) => w.cls === MAIN_FORM);
  return m ? m.title : null;
};
/** the title names the file (its name is contained in the main form's title, case-insensitive) */
const namesFile = (s, name) => (mainTitleOf(s) ?? '').toLowerCase().includes(name.toLowerCase());
/** the guest's own Save window (TNewProjForm "Save as") is listed in a snapshot */
const hasOwnSaveWindow = (s) => (s?.windows ?? []).some((w) => w.cls === 'TNewProjForm' && w.title === 'Save as');

/** the category of the probe (the issue's (A) to (C)), from the reopen's records and save B: (A) the trial window was closed and the title still names the file and the Save window opened, (B) the same but no Save window opened, (C) the title was anonymous before the press */
function judge(reopen, b) {
  const last = reopen.records[reopen.records.length - 1];
  const closes = reopen.closes.length ? `the trial window was closed with Escape at ${reopen.closes.map((t) => `${t} ms`).join(', ')}` : 'no trial window was closed after the reopen';
  if (!reopen.named) return `(C) the title was anonymous before the press (title at ${last.snap.t} ms: ${JSON.stringify(mainTitleOf(last.snap))}); ${closes}; File > Save as was not pressed`;
  if (!b || b.error) return `not recorded: ${b?.error ?? 'no save B record'}`;
  const reqs = `requests ${b.before.fd.count ?? 0} -> ${b.after.fd.count ?? 0}`;
  const again = b.before.shop ? '; the trial window was shown again before the press' : '';
  if (!reopen.closes.length) return `outside (A) to (B): no trial window was closed after the reopen, and the title named the file; the Save window ${b.windowWait.opened ? 'opened' : 'did not open'} (${reqs})${again}`;
  if (b.windowWait.opened) return `(A) ${closes}, and the title still named the file; the Save window opened (${reqs})${again}`;
  return `(B) ${closes}, and the title still named the file; no Save window opened (${reqs}; fileDlg.open ${b.after.fd.open})${again}`;
}

/** one save on the report: the snapshots before the press, after the Save window wait and after the step; the waits; the trial window closes; the page and engine lines after the press */
function printSave(row, title) {
  log(`--- ${title} (save name ${row.name}) ---`);
  log(`before the press (${row.before?.t ?? 'none'} ms): ${row.before ? snapText(row.before) : 'not recorded'}`);
  log(`press at ${row.press?.at ?? 'none'} ms: ${row.press?.what ?? 'no press (the press failed)'}; window API trace on: ${row.traced}`);
  log(`trial window closed with Escape at: ${row.closes.length ? row.closes.map((t) => `${t} ms`).join(', ') : 'none'}`);
  if (row.windowWait) {
    const w = row.windowWait;
    log(`Save window wait: ${w.start} -> ${w.end} ms (${w.end - w.start} ms, max ${SAVE_DIALOG_MS} ms): ${w.opened ? 'the Save window is open' : 'no Save window'}`);
  }
  if (row.mid) log(`after the Save window wait (${row.mid.t} ms): ${snapText(row.mid)}`);
  if (row.okAt !== null) log(`name set (${row.named}) and Save pressed (#fx-ok) at ${row.okAt} ms`);
  if (row.listWait) {
    const l = row.listWait;
    const res = row.listed ? `listed ${row.listed.name}, size ${row.listed.size}, opfsPath ${row.listed.opfsPath}` : 'not listed';
    log(`saved list wait: ${l.start} -> ${l.end} ms (${l.end - l.start} ms, max ${SAVE_MS} ms): ${res}`);
  }
  if (row.after) log(`after the step (${row.after.t} ms): ${snapText(row.after)}`);
  if (row.after) log(`TNewProjForm "Save as" after the step: ${hasOwnSaveWindow(row.after) ? 'listed' : 'not listed'}`);
  log(`page log lines after the press: ${row.pageCount}`);
  for (const l of row.pageLines.slice(0, LIST_MAX)) log(`  ${l}`);
  if (row.pageCount > LIST_MAX) log(`  ... ${row.pageCount - LIST_MAX} more`);
  log(`engine lines after the press (not vital.vst3; files, dialogs and saves): ${row.engineCount}`);
  for (const l of row.engineLines.slice(0, LIST_MAX)) log(`  read at ${l.t} ms, pos ${l.pos}: ${l.text}`);
  if (row.engineCount > LIST_MAX) log(`  ... ${row.engineCount - LIST_MAX} more`);
  if (row.error) log(`error: ${row.error}`);
}

/** the report on stdout: the phases, save A, the reopen (its records of the trial window and the title), save B (when pressed), the judgement, the engine log summary */
function printReport(report) {
  const recorded = report.b ? taken(report.b) : report.reopen?.named === false;
  log(`vital-reopen-shop-probe (Issue #3329): ${recorded ? 'the records were taken' : 'not recorded'}`);
  if (report.error) log(`exception: ${report.error}`);
  for (const [k, v] of Object.entries(report.phases)) log(`phase ${k}: ${JSON.stringify(v)}`);
  if (report.saveA) printSave(report.saveA, 'save A (the file to open again; the steps of vital-reopen-stall.mjs)');
  const r = report.reopen;
  if (r) {
    log(`--- reopen of ${r.name} (times in ms from the start of this script) ---`);
    log(`trial window (TInAppShopForm) after save A, before the reopen: ${r.shopBefore ? 'closed with Escape' : 'none'}`);
    if (r.openError) log(`open error: ${r.openError}`);
    for (const st of r.steps) log(`  step at ${st.at} ms: ${st.text}`);
    const ld = r.load;
    if (ld) log(`reopen load wait: ${ld.start} -> ${ld.end} ms (${ld.end - ld.start} ms): ${ld.status}; the engine opened the file ${ld.opened}; bytes read ${ld.bytesRead} of ${ld.size}; main form title ${JSON.stringify(ld.title)}`);
    for (const rec of r.records) log(`record ${rec.label} (${rec.snap.t} ms): ${snapText(rec.snap)}; the title names the file: ${namesFile(rec.snap, r.name)}`);
    log(`trial window closes after the reopen (Escape): ${r.closes.length ? r.closes.map((t) => `${t} ms`).join(', ') : 'none'}`);
    log(`the title names the reopened file before File > Save as: ${r.named === null ? 'not checked' : r.named ? 'yes' : 'no'}`);
  }
  if (report.skipped) log(`(B) was not tried: ${report.skipped}`);
  if (report.b) printSave(report.b, '(B) File > Save as (File > #5), after the trial window is closed');
  if (report.judgement) log(`classification: ${report.judgement}`);
  if (report.log) {
    const l = report.log;
    log(`engine log: lines ${l.lines}; lost ${l.lost}; reads ${l.reads}; readable ${l.readable}${l.readError ? ` (read error: ${l.readError})` : ''}`);
    log(`the last vital.vst3 totals line read: ${l.totals ? `at ${l.totals.t} ms, calls ${l.totals.n}` : 'none'}`);
  }
}

/** the run: the default project, the insertion, save A, the trial window, the reopen (its load awaited), then the trial window and the title, then save B when the title names the file, the report */
async function main() {
  const report = { phases: {}, saveA: null, reopen: null, skipped: null, b: null, judgement: null, log: null, error: null };
  if (!fs.existsSync(bundleDir)) throw new Error(`no ${bundleDir}: run ss-build bundle first`);
  const runTag = Date.now().toString(36);
  const top = fs.mkdtempSync(path.join(repo, '.tmp-vital-reopen-shop-probe-'));
  const assets = path.join(top, 'assets');
  const trace = { cursor: 0, total: 0, lost: 0, reads: 0, readable: false, readError: null, files: [], lines: [], totals: null };
  let server = null;
  let chrome = null;
  let cdp = null;
  let targetId = null;
  let polling = false;
  let pollerDone = Promise.resolve();
  let pullChain = Promise.resolve();
  try {
    stageAssets({ rawDir: bundleDir, brDir, assets, bundle: BUNDLE });
    process.env.SS_ASSETS_DIR = assets;
    const vite = await import(pathToFileURL(createRequire(path.join(appDir, 'package.json')).resolve('vite')).href);
    const port = await freePort();
    server = await vite.preview({ root: appDir, logLevel: 'silent', preview: { host: '127.0.0.1', port, strictPort: true } });
    chrome = await launchChrome({ profile: path.join(top, 'profile'), extraArgs: ISOLATION });
    cdp = new Cdp(chrome.version.webSocketDebuggerUrl);
    await cdp.opened;
    await cdp.send('Browser.setPermission', { permission: { name: 'persistent-storage' }, setting: 'granted', origin: `http://127.0.0.1:${port}` });
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' }));
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const S = (method, params) => {
      let t;
      return Promise.race([cdp.send(method, params, sessionId), new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout ${CDP_TIMEOUT_MS} ms: ${method}`)), CDP_TIMEOUT_MS); })]).finally(() => clearTimeout(t));
    };
    const ev = async (expression) => {
      const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.text}`);
      return r.result.value;
    };
    const callWith = async (functionDeclaration, value, awaitPromise = false) => {
      const docObj = await S('Runtime.evaluate', { expression: 'document', returnByValue: false });
      const objectId = docObj?.result?.objectId;
      if (!objectId) throw new Error('no document object for callFunctionOn');
      try {
        const r = await S('Runtime.callFunctionOn', { objectId, functionDeclaration, arguments: [{ value }], awaitPromise, returnByValue: true });
        if (r.exceptionDetails) throw new Error(`callFunctionOn: ${r.exceptionDetails.text}`);
        return r.result.value;
      } finally {
        await S('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    };
    const pointAt = async (gx, gy) => {
      const g = await ev(SCENE_GEOMETRY);
      return { x: g.x + (gx + 0.5) * (g.w / g.gw), y: g.y + (gy + 0.5) * (g.h / g.gh) };
    };
    const click = async (gx, gy, clicks = 1) => {
      const c = await pointAt(gx, gy);
      await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: 'none', buttons: 0, pointerType: 'mouse' });
      await sleep(60);
      for (let k = 1; k <= clicks; k++) {
        await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', buttons: 1, clickCount: k, pointerType: 'mouse' });
        await sleep(80);
        await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: k, pointerType: 'mouse' });
        await sleep(150);
      }
    };
    const clickPage = async (pt) => {
      await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0, pointerType: 'mouse' });
      await sleep(60);
      await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
      await sleep(60);
      await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
      await sleep(150);
    };
    const wheel = async (gx, gy, notches, deltaY) => {
      const c = await pointAt(gx, gy);
      for (let i = 0; i < notches; i++) {
        await S('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY, pointerType: 'mouse' });
        await sleep(300);
      }
    };
    const keyDown = (code, k, vk, modifiers) => S('Input.dispatchKeyEvent', { type: 'rawKeyDown', code, key: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    const keyUp = (code, k, vk, modifiers) => S('Input.dispatchKeyEvent', { type: 'keyUp', code, key: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    const keyPress = async (code, k, vk, modifiers = 0) => {
      await keyDown(code, k, vk, modifiers);
      await sleep(40);
      await keyUp(code, k, vk, modifiers);
      await sleep(60);
    };
    // a Ctrl chord as run.mjs sends it: Control goes down first, then the key with the Ctrl modifier (Ctrl+O, Ctrl+S)
    const ctrlKey = async (code, k, vk) => {
      await keyDown('ControlLeft', 'Control', 0xa2, 2);
      await sleep(40);
      await keyDown(code, k, vk, 2);
      await sleep(40);
      await keyUp(code, k, vk, 2);
      await sleep(40);
      await keyUp('ControlLeft', 'Control', 0xa2, 0);
    };
    const ctrlO = async () => {
      await ev(FOCUS_DESKTOP);
      await sleep(100);
      await ctrlKey('KeyO', 'o', 79);
    };
    const windows = async () => parseWindows(await ev(SCENE_WINDOWS));
    const hasProblems = async () => {
      if ((await windows().catch(() => [])).some(isProblemsWindow)) return true;
      return /Problems loading/i.test(String((await ev(TITLE).catch(() => '')) ?? ''));
    };
    // the "Problems loading the project" box is modal: Enter closes it (its default button), with Escape when it stays
    const dismissProblems = async () => {
      let n = 0;
      for (let i = 0; i < 4 && (await hasProblems()); i++) {
        await ev(FOCUS_DESKTOP);
        if (i < 2) await keyPress('Enter', 'Enter', 0x0d);
        else await keyPress('Escape', 'Escape', 0x1b);
        await sleep(1000);
        n++;
      }
      return n;
    };
    // the e2e menuPath reads the page through these four members (a person's clicks and keys, the window table)
    const guest = { ev, click, key: keyPress, windows, dumpRetries: 0 };

    // the engine log: read from the page's cursor, the file lines and the last vital.vst3 totals line kept, each with the time it was read
    const pull = async () => {
      const r = await ev(`(() => { const a = window.__app; const got = a.engineLogSince(${trace.cursor}); return { total: a.engineCount(), lost: got.lost, lines: got.lines }; })()`);
      if (!r || typeof r.total !== 'number' || !Array.isArray(r.lines)) throw new Error('the engine log is not read');
      const at = now();
      trace.reads++;
      trace.lost += r.lost;
      // the line r.lines[i] is printed at position base + i (engineLogSince: the lines from `from`, or from the first the page keeps after `lost` of them)
      const base = trace.cursor + r.lost;
      for (let i = 0; i < r.lines.length; i++) {
        const text = r.lines[i];
        const pos = base + i;
        const row = parseLine(text);
        if (row?.kind === 'open' || row?.kind === 'read') trace.files.push({ ...row, pos, t: at });
        else if (row?.kind === 'totals') trace.totals = { n: row.n, t: at };
        if (!VITAL_RE.test(text) && FILE_LINE_RE.test(text)) trace.lines.push({ pos, t: at, text: clip(text) });
      }
      trace.cursor = r.total;
      trace.total = r.total;
      trace.readable = true;
    };
    // the poller and the reads at a step's end share one queue, so no line is read twice
    const pullNow = () => {
      const p = pullChain.then(pull);
      pullChain = p.catch(() => {});
      return p;
    };
    const startPolling = () => {
      polling = true;
      pollerDone = (async () => {
        while (polling) {
          await pullNow().catch((e) => {
            trace.readable = false;
            trace.readError = clip(e?.message ?? e);
          });
          if (polling) await sleep(LOG_POLL_MS);
        }
      })();
    };
    const stopPolling = async () => {
      polling = false;
      await pollerDone;
    };

    const snapshot = async () => {
      const fd = await ev(FILEDLG_STATE).catch((e) => ({ error: clip(e?.message ?? e, 120) }));
      const ws = await windows().catch(() => []);
      return { t: now(), fd, windows: ws.map((w) => ({ cls: w.cls, title: w.title })), shop: ws.some((w) => w.cls === SHOP) };
    };
    // the trial window (TInAppShopForm) is closed with Escape when it is there, as tools/e2e/lib/file.mjs closeShop does (as in #3273); each close is timed
    const shopCloses = [];
    const closeShop = async () => {
      if (!(await windows()).some((w) => w.cls === SHOP)) return false;
      await ev(FOCUS_DESKTOP);
      await keyPress('Escape', 'Escape', 0x1b);
      shopCloses.push(now());
      await sleep(500);
      return true;
    };

    // one save: the snapshot before the press, the press, the Save window wait (up to SAVE_DIALOG_MS), the name and the Save button when the window is open, the wait until the file is listed
    // (up to SAVE_MS), then the snapshot after the step, and the page and engine lines after the press. The record is kept also when the step fails (its error says where).
    const pressSave = async (key, title, press, { traced }) => {
      const name = `vital-reopen-${key}-${runTag}.flp`;
      const row = { name, traced, error: null, before: null, press: null, windowWait: null, mid: null, named: false, okAt: null, listWait: null, listed: null, after: null, pageLines: [], pageCount: 0, engineLines: [], engineCount: 0, closes: [] };
      const c0 = shopCloses.length;
      let basePage = null;
      let baseSaved = [];
      let pressPos = null;
      try {
        basePage = await capturePageLogBaseline(guest);
        baseSaved = await savedFiles(guest);
        row.before = await snapshot();
        pressPos = await ev('window.__app.engineCount()');
        if (traced) await ev('window.__app.windowApiTrace(true)');
        row.press = { at: now(), what: null };
        row.press.what = await press();
        const w0 = Date.now();
        row.windowWait = { start: now(), end: null, opened: false };
        while (Date.now() - w0 < SAVE_DIALOG_MS && !(await ev(SAVE_WINDOW_OPEN))) await sleep(300);
        row.windowWait.opened = Boolean(await ev(SAVE_WINDOW_OPEN));
        row.windowWait.end = now();
        row.mid = await snapshot();
        if (row.windowWait.opened) {
          row.named = Boolean(await callWith(SET_SAVE_NAME_FN, name));
          if (!row.named) throw new Error('the Save window has no name field (#fx-filename)');
          const okPt = await ev(FX_OK_POINT);
          if (!okPt) throw new Error('the Save button (#fx-ok) is not on the page');
          await clickPage(okPt);
          row.okAt = now();
        }
        const l0 = Date.now();
        row.listWait = { start: now(), end: null };
        while (Date.now() - l0 < SAVE_MS) {
          await closeShop();
          row.listed = diffSavedFiles(baseSaved, await savedFiles(guest)).find((f) => f.size > 0 && (!row.named || f.name === name)) ?? null;
          if (row.listed) break;
          await sleep(500);
        }
        row.listWait.end = now();
        await sleep(800);
        await closeShop();
      } catch (e) {
        row.error = clip(e?.message ?? e, 600);
      }
      row.after = await snapshot().catch((e) => ({ t: now(), fd: { error: clip(e?.message ?? e, 120) }, windows: [], shop: false }));
      await pullNow().catch(() => {});
      const lines = trace.lines.filter((l) => pressPos !== null && l.pos >= pressPos);
      row.engineCount = lines.length;
      row.engineLines = lines.map((l) => ({ t: l.t, pos: l.pos, text: l.text }));
      const pageAll = basePage ? slicePageLogSince(await ev('window.__app.pageLog()').catch(() => []), basePage) : [];
      row.pageCount = pageAll.length;
      row.pageLines = pageAll.map((l) => clip(l));
      if (traced) await ev('window.__app.windowApiTrace(false)').catch(() => {});
      row.closes = shopCloses.slice(c0);
      log(`${title}: step ${row.error ? `failed (${row.error})` : 'done'} at ${now()} ms`);
      return row;
    };

    // the reopen's load. waitForProjectLoad is not used: the saved file has the name that the title already shows (save A set it), so its title check is true before the Open press.
    // Done when, from the Open press (position openPos) on, the engine has opened the file and read all `size` bytes of it, the main form names it, and the engine is idle for REOPEN_SETTLE_MS
    const waitReopened = async (name, openPos, size) => {
      const want = name.toLowerCase();
      const mine = (f) => openPos !== null && f.pos >= openPos && f.path.toLowerCase().includes(want);
      const t0 = Date.now();
      const start = now();
      let quietSince = null;
      let status = 'timeout';
      let seen = { opened: false, lines: 0, bytes: 0, title: '' };
      for (;;) {
        const snap = await ev(SNAPSHOT).catch(() => null);
        if (snap && (snap.state === 'error' || snap.state === 'exited')) {
          status = 'stopped';
          break;
        }
        if (await hasProblems()) {
          quietSince = null;
          await dismissProblems();
        } else {
          const main = (await windows().catch(() => [])).find((w) => w.cls === MAIN_FORM) ?? null;
          const files = trace.files.filter(mine);
          const bytes = files.reduce((m, f) => (f.kind === 'read' ? Math.max(m, f.at + f.got) : m), 0);
          const newLines = files.length !== seen.lines;
          seen = { opened: files.length > 0, lines: files.length, bytes, title: main ? main.title : '' };
          const ready = seen.opened && bytes >= size && main !== null && main.title.toLowerCase().includes(want) && snap?.state === 'engine-idle';
          if (!ready || newLines) quietSince = null;
          else if (quietSince === null) quietSince = Date.now();
          if (quietSince !== null && Date.now() - quietSince >= REOPEN_SETTLE_MS) {
            status = 'ready';
            break;
          }
        }
        if (Date.now() - t0 >= PROJECT_LOAD_MS) break;
        await sleep(500);
      }
      return { status, waitedMs: Date.now() - t0, start, end: now(), title: seen.title, opened: seen.opened, bytesRead: seen.bytes, size };
    };

    await S('Page.enable');
    await S('Emulation.setDeviceMetricsOverride', { width: SCENE_VIEW_START.width, height: SCENE_VIEW_START.height, deviceScaleFactor: 1, mobile: false });
    const nav = await S('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    if (nav.errorText) throw new Error(`navigate: ${nav.errorText}`);
    startPolling();
    const navAt = Date.now();
    let snap = null;
    for (;;) {
      snap = await ev(SNAPSHOT).catch(() => null);
      if (snap && (snap.state === 'engine-idle' || snap.state === 'error' || snap.state === 'exited')) break;
      if (Date.now() - navAt >= WAIT_LIMIT_MS) break;
      await sleep(POLL_MS);
    }
    report.phases.start = `state ${snap?.state ?? null} after ${Date.now() - navAt} ms`;
    for (let i = 0; i < 4; i++) {
      const r = await ev(SCENE_ROOM);
      if (Math.abs(r.sw - SCENE_ROOM_W) <= 0.5 && Math.abs(r.sh - SCENE_ROOM_H) <= 0.5) break;
      await S('Emulation.setDeviceMetricsOverride', { width: Math.round(r.iw + (SCENE_ROOM_W - r.sw)), height: Math.round(r.ih + (SCENE_ROOM_H - r.sh)), deviceScaleFactor: 1, mobile: false });
      await sleep(1500);
    }
    await sleep(1500);

    // the default project: the Welcome (No thanks, then the Default row by a double click); the project is loaded when the engine is idle and quiet for QUIET_MS
    const openNotes = [];
    {
      const wizard = async () => (await windows()).find((w) => w.cls === WELCOME) ?? null;
      const titleBefore = await ev(TITLE);
      const w0 = await wizard();
      if (w0) {
        await click(w0.x + SCENE_NO_THANKS.dx, w0.y + SCENE_NO_THANKS.dy);
        await sleep(2500);
        const w1 = await wizard();
        if (w1) {
          await wheel(w1.x + SCENE_LIST.dx, w1.y + SCENE_LIST.dy, 12, -120);
          await wheel(w1.x + SCENE_LIST.dx, w1.y + SCENE_LIST.dy, 3, 120);
          await sleep(400);
          await click(w1.x + SCENE_DEFAULT_ROW.dx, w1.y + SCENE_DEFAULT_ROW.dy, 2);
          openNotes.push('the Welcome: No thanks, then the Default row (2 clicks)');
        } else openNotes.push('the Welcome closed after No thanks');
      } else openNotes.push('no Welcome window (the project is open)');
      const t0 = Date.now();
      while (Date.now() - t0 < 120000 && (await wizard())) await sleep(1000);
      openNotes.push(`the Welcome gone after ${Date.now() - t0} ms; title ${JSON.stringify(await ev(TITLE))} (before ${JSON.stringify(titleBefore)})`);
      const quietStart = Date.now();
      let quietSince = null;
      while (Date.now() - quietStart < 90000) {
        const problems = (await windows()).some((w) => w.cls === 'TMissingPluginsForm' || /Problems loading/i.test(w.title));
        if (problems) {
          await ev(FOCUS_DESKTOP);
          await keyPress('Enter', 'Enter', 0x0d);
          quietSince = null;
          await sleep(1000);
          continue;
        }
        const st = (await ev(SNAPSHOT).catch(() => null))?.state ?? null;
        if (st === 'engine-idle') {
          if (quietSince === null) quietSince = Date.now();
          if (Date.now() - quietSince >= QUIET_MS) break;
        } else quietSince = null;
        await sleep(500);
      }
      openNotes.push(`the project loaded: engine ${(await ev(SNAPSHOT).catch(() => null))?.state ?? null}, quiet ${QUIET_MS} ms after ${Date.now() - quietStart} ms`);
      await ev(FOCUS_DESKTOP);
    }
    report.phases.open = openNotes;

    // the insertion: the scene (d) project with Vital as its channel rack generator, opened over the default project (as vital-reopen-stall.mjs)
    const target = resolveNames([PLUGIN])[0];
    const made = sceneProjectFor(target.name, roots, top, { kind: 'generator', isExternal: true, bundleDir, brDir });
    if (!made) throw new Error(`no project under the host resources has a channel rack generator to replace with ${PLUGIN}`);
    const insertNotes = [
      `project ${path.relative(repo, made.template)} with its first channel rack generator replaced by ${PLUGIN} (preset ${made.presetSource.replace(`${repo}${path.sep}`, '')}); isolated pattern #${made.notes.pattern} (${made.notes.noteCount} notes -> channel ${made.notes.channelId})`,
    ];
    const titleBeforeInsert = await ev(TITLE);
    await openProjectInDialog({ S, ev, projectPath: made.project, ctrlO, dismissProblems, steps: insertNotes });
    const wasmRe = wasmReadRe(target.stem);
    const w1 = Date.now();
    let loaded = null;
    while (Date.now() - w1 < WASM_WAIT_MS) {
      await dismissProblems();
      loaded = await ev(SNAPSHOT).catch(() => null);
      if (loaded && loaded.imageReads.some((r) => wasmRe.test(r.name))) break;
      if (loaded && (loaded.state === 'error' || loaded.state === 'exited')) break;
      await sleep(1000);
    }
    const wasmReads = (loaded?.imageReads ?? []).filter((r) => wasmRe.test(r.name)).map((r) => `${r.name} requested=${r.requested === true}`);
    const insertLoad = await waitForProjectLoad(
      {
        projectPath: made.project,
        titleBefore: titleBeforeInsert,
        readSnapshot: () => ev(SNAPSHOT),
        readWindows: windows,
        readTitle: () => ev(TITLE),
        dismissProblems,
        steps: insertNotes,
      },
      { timeoutMs: PROJECT_LOAD_MS },
    );
    report.phases.insert = { notes: insertNotes, wasmReads, load: insertLoad.status, title: insertLoad.title, waitedMs: insertLoad.waitedMs };

    // save A: the file that is opened again (the same steps as vital-reopen-stall.mjs; the trial window is recorded and closed)
    report.saveA = await pressSave('a', 'save A', () => menuPath(guest, ['File', '#5']), { traced: false });
    let bytes = null;
    if (taken(report.saveA) && report.saveA.listed) {
      bytes = Buffer.from(await callWith(READ_SAVED_B64_FN, report.saveA.listed.opfsPath, true), 'base64');
    }
    if (!bytes) {
      report.skipped = 'save A was not written (no file to open again)';
    } else {
      // the reopen: Ctrl+O, the file choice and Open are plugin-run's openProjectInDialog, timed through its S (the Open press at #fx-ok) and its steps
      const shopBeforeReopen = await closeShop();
      const localCopy = path.join(top, report.saveA.name);
      fs.writeFileSync(localCopy, bytes);
      const ctrlOs = [];
      const ctrlOTimed = async () => {
        const start = now();
        await ctrlO();
        ctrlOs.push({ start, end: now() });
      };
      const reopenLog = [];
      const steps = new Proxy([], {
        set(target, key, value) {
          target[key] = value;
          if (key !== 'length') reopenLog.push({ at: now(), text: String(value) });
          return true;
        },
      });
      const dialog = { active: false, okAt: null, openPos: null };
      const tapS = async (method, params) => {
        if (dialog.active && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && dialog.okAt === null) {
          const okPt = await ev(FX_OK_POINT).catch(() => null);
          if (okPt && Math.abs(okPt.x - params.x) < 2 && Math.abs(okPt.y - params.y) < 2) {
            // the engine's lines from openPos on are printed after the Open press; the window API trace (the file lines) is on from here to the end of the load wait
            dialog.openPos = await ev('window.__app.engineCount()');
            await ev('window.__app.windowApiTrace(true)');
            dialog.okAt = now();
          }
        }
        return S(method, params);
      };
      const reopen = { name: report.saveA.name, shopBefore: shopBeforeReopen, openError: null, load: null, records: [], closes: [], named: null, steps: reopenLog, ctrlO: null, okAt: null };
      report.reopen = reopen;
      dialog.active = true;
      try {
        await openProjectInDialog({ S: tapS, ev, projectPath: localCopy, ctrlO: ctrlOTimed, dismissProblems, steps });
      } catch (e) {
        reopen.openError = clip(e?.message ?? e, 600);
      }
      dialog.active = false;
      if (!reopen.openError) reopen.load = await waitReopened(report.saveA.name, dialog.openPos, report.saveA.listed.size);
      await ev('window.__app.windowApiTrace(false)').catch(() => {});
      reopen.ctrlO = ctrlOs[0] ?? null;
      reopen.okAt = dialog.okAt;

      if (reopen.load?.status === 'ready') {
        // the trial window and the title, recorded after the load and before File > Save as; a trial window that is there is closed with Escape, 2 s pass, and the record is taken again
        const c0 = shopCloses.length;
        const first = { label: 'after the load wait', snap: await snapshot() };
        reopen.records.push(first);
        if (first.snap.shop) {
          await closeShop();
          await sleep(2000);
          reopen.records.push({ label: 'after the Escape and 2 s', snap: await snapshot() });
        }
        reopen.closes = shopCloses.slice(c0);
        const pre = reopen.records[reopen.records.length - 1].snap;
        reopen.named = namesFile(pre, report.saveA.name);
        if (reopen.named) {
          // save B: File > Save as (File > #5), pressed only while the title names the reopened file
          report.b = await pressSave('b', 'save B', () => menuPath(guest, ['File', '#5']), { traced: true });
          report.judgement = judge(reopen, report.b);
        } else {
          report.skipped = 'the title no longer names the reopened file before the press; File > Save as was not pressed';
          report.judgement = judge(reopen, null);
        }
      } else {
        report.skipped = `the reopen's load did not complete (${reopen.load ? reopen.load.status : `open error ${reopen.openError ?? 'none'}`})`;
      }
    }
    await stopPolling();
    await pullNow().catch((e) => {
      trace.readable = false;
      trace.readError = clip(e?.message ?? e);
    });
    report.log = { readable: trace.readable, readError: trace.readError, lines: trace.total, lost: trace.lost, reads: trace.reads, totals: trace.totals };
  } catch (e) {
    report.error = clip(e?.message ?? e, 1200);
  } finally {
    polling = false;
    await pollerDone.catch(() => {});
    if (cdp && targetId !== null) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    if (cdp) await shutdown(chrome, cdp).catch(() => {});
    else if (chrome) chrome.proc.kill('SIGKILL');
    if (server) await server.close().catch(() => {});
    fs.rmSync(top, { recursive: true, force: true });
  }
  printReport(report);
  process.exitCode = (report.b ? taken(report.b) : report.reopen?.named === false) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
