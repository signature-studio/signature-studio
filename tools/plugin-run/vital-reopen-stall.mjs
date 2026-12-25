#!/usr/bin/env node
// tools/plugin-run/vital-reopen-stall.mjs (Issue #3301, after Issues #3283 and #3273): where the Vital.vst3 calls start to grow when a saved project is opened again. A diagnosis, not a check.
// The engine (a real browser, the ss-Oz bundle, vite preview) opens the default project (Welcome > Default), then the plugin-run scene (d) project with Vital as its channel rack generator
// is opened over it (run.mjs sceneProjectFor, openProjectInDialog, waitForProjectLoad), as tools/plugin-run/vital-state-null.mjs does (Issue #3273). Then File > Save as writes save A
// (its name is unique to the run); a trial window (TInAppShopForm) that shows after the save is recorded and closed with Escape, as in #3273. Then the saved file is opened again:
// Ctrl+O, the file chosen, Open, and the load waited for. Each stage of the reopen is timed in ms from the start of this script: the Ctrl+O press, the file choice (up to the Open press),
// the Open press (the press at #fx-ok), and the load wait (up to the load completion or the time-out). The load is complete (waitReopened) when, from the Open press on, the engine's
// file lines (the window API trace, which the script turns on at the press and off after the wait, as the e2e menus do) show that it opened the saved file and read all of it, the main form
// names it, and the engine is idle with no new file line for REOPEN_SETTLE_MS. The title alone does not tell: the saved file's name is already in the title before the Open press.
// This is not the end of the plugin's start-up: the file lines say when the file was read, not when the plug-in finished its work.
// The engine log is read every LOG_POLL_MS, and each new line is stamped with the time it was read (its print was no later than that). The vital.vst3 lines are the call lines
// (call N, the kind, the address, printed for the first 32 calls and at each power of two), the totals lines (printed with the idle reports and before the stop lines), the guard faults and
// the GetProcAddress lines. From them: the count per second from the Ctrl+O press (the last observed value, a lower bound between observations), the first observed count above the count
// at the Ctrl+O press (the rise lies between the read before it and that read; its start is not timed), and the calls by what from the change of the totals lines' by-what counts
// (a kind keeps its slot once it has one, so the change is exact; the call lines are too sparse for this), over the RECENT_MS before the read before the rise and between the two reads.
// The helpers of vital-state-null.mjs are copied (it exports none). Not changed here: the engine, the product code, run.mjs, flp.mjs (imported only), vital-state-null.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cdp, freePort, launchChrome, shutdown, sleep } from '../boot-check/cdp.mjs';
import { stageAssets } from '../boot-check/stage-assets.mjs';
import { isProblemsWindow, openProjectInDialog, resolveNames, sceneProjectFor, wasmReadRe, waitForProjectLoad } from './run.mjs';
import { menuPath } from '../e2e/lib/common.mjs';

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
const RECENT_MS = 5000;
const SECOND_MS = 1000;
const TAIL_MS = 3000;
const TOP_KINDS = 3;
const LINE_MAX = 300;
const WELCOME = 'TWelcomeWizard';
const SHOP = 'TInAppShopForm';
const MAIN_FORM = 'TFruityLoopsMainForm';
const CALL_RE = /fle: warn: vital\.vst3 call (\d+) "([^"]*)" at (0x[0-9a-f]+)/;
const TOTALS_RE = /fle: warn: vital\.vst3 totals: calls (\d+) \(by what:(.*?)\), guard faults (\d+)/;
const GUARD_RE = /fle: warn: vital\.vst3 guard fault \d+/;
const PROC_RE = /fle: warn: vital\.vst3 GetProcAddress \d+/;
const VFS_OPEN_RE = /vfs-open: "([^"]*)" access=/;
const VFS_READ_RE = /vfs-read: "([^"]*)" at (\d+) (\d+) bytes/;
const SCENE_ROOM_W = 1836;
const SCENE_ROOM_H = 1056;
const SCENE_VIEW_START = { width: 2176, height: 1092 };
const SCENE_NO_THANKS = { dx: 512, dy: 307 };
const SCENE_LIST = { dx: 235, dy: 180 };
const SCENE_DEFAULT_ROW = { dx: 235, dy: 117 };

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
const SAVED_LIST = "window.__app && window.__app.saved ? window.__app.saved.map((f) => ({ name: f.name, size: f.size, opfsPath: f.opfsPath ?? null })) : []";
const SAVE_DIALOG_OPEN = "Boolean(window.__app?.fileDlg?.open || document.getElementById('fx-filename'))";
const FX_OK_POINT = "(() => { const e = document.getElementById('fx-ok'); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()";
const FOCUS_DESKTOP = "document.getElementById('desktop')?.focus({ preventScroll: true }); true";
const TITLE = 'document.title';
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

/** one engine line about Vital.vst3: a call ({ kind, n, what, addr }), the totals ({ kind, n, byWhat, other, faults }), a guard fault or a GetProcAddress; one line about a user file (the window API trace: { kind: 'open' | 'read', path, at, got }); null for any other line */
function parseLine(text) {
  let m = CALL_RE.exec(text);
  if (m) return { kind: 'call', n: Number(m[1]), what: m[2], addr: m[3] };
  m = TOTALS_RE.exec(text);
  if (m) {
    const byWhat = {};
    for (const k of m[2].matchAll(/"([^"]*)" (\d+)/g)) byWhat[k[1]] = Number(k[2]);
    const other = /, other (\d+)/.exec(m[2]);
    return { kind: 'totals', n: Number(m[1]), byWhat, other: other ? Number(other[1]) : 0, faults: Number(m[3]) };
  }
  if (GUARD_RE.test(text)) return { kind: 'guard' };
  if (PROC_RE.test(text)) return { kind: 'proc' };
  m = VFS_OPEN_RE.exec(text);
  if (m) return { kind: 'open', path: m[1] };
  m = VFS_READ_RE.exec(text);
  if (m) return { kind: 'read', path: m[1], at: Number(m[2]), got: Number(m[3]) };
  return null;
}

/** the last observed count at or before time t (null when no count is observed by then) */
function valueAt(obs, t) {
  let v = null;
  for (const o of obs) {
    if (o.t > t) break;
    v = o.n;
  }
  return v;
}

/** the count at each second from t0 (the Ctrl+O press) to endAt: the last observed count (a lower bound), the change of the observed values from the second before, and the number of the lines observed in that second */
function perSecond(obs, t0, endAt) {
  const rows = [];
  let prev = null;
  for (let k = 0; t0 + k * SECOND_MS <= endAt; k++) {
    const t = t0 + k * SECOND_MS;
    const v = valueAt(obs, t);
    const lines = k === 0 ? 0 : obs.filter((o) => o.t > t - SECOND_MS && o.t <= t).length;
    rows.push({ k, t, v, d: v !== null && prev !== null ? v - prev : null, lines });
    prev = v;
  }
  return rows;
}

/** the first observed count above the count at t0 (n0, 0 when none is observed by then): that observation (its read time: the count was above n0 at or before it), the observation before it, and its index */
function firstAboveOf(obs, t0) {
  const n0 = valueAt(obs, t0) ?? 0;
  const i = obs.findIndex((o) => o.t >= t0 && o.n > n0);
  return { n0, above: i < 0 ? null : obs[i], prev: i > 0 ? obs[i - 1] : null };
}

/** the totals line read at or before time t (null when none is read by then) */
function totalsAt(rows, t) {
  let v = null;
  for (const r of rows) {
    if (r.kind !== 'totals') continue;
    if (r.t > t) break;
    v = r;
  }
  return v;
}

/** the calls by what between the reads at a and b, from the totals lines read at or before each (null when no totals line is read by a, or none is read between a and b, so the change is not known): the change of the calls, the change of each kind's count (top TOP_KINDS), the change of the count of the kinds past the named slots (other), and the rest of the change of the calls that the kinds do not account for (unattributed: the totals line's calls and its by-what counts can differ) */
function kindsBetween(rows, a, b) {
  const ra = totalsAt(rows, a);
  const rb = totalsAt(rows, b);
  if (!ra || !rb || ra === rb) return null;
  const diff = [];
  for (const [k, n] of Object.entries(rb.byWhat)) {
    const d = n - (ra.byWhat[k] ?? 0);
    if (d > 0) diff.push([k, d]);
  }
  const calls = rb.n - ra.n;
  const other = rb.other - ra.other;
  const named = diff.reduce((s, [, d]) => s + d, 0);
  const top = diff.sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, TOP_KINDS);
  return { from: ra.t, to: rb.t, calls, other, unattributed: calls - named - other, top };
}

/** which stage of the reopen time t falls in: Ctrl+O (the press), the file choice (to the Open press), Open (the press), the load wait (to the load completion or the time-out) */
function stageAt(t, st) {
  if (!st) return 'not recorded';
  if (t < st.ctrlO.start) return 'before the Ctrl+O press';
  if (t < st.ctrlO.end) return 'Ctrl+O';
  const openAt = st.open.start ?? st.open.end;
  if (t < openAt) return 'file choice';
  if (t < st.open.end) return 'Open';
  if (t < st.wait.end) return 'load wait';
  return 'after the load wait';
}

const kinds = (top) => (top.length ? top.map(([w, n]) => `"${w}" ${n}`).join(', ') : 'none');
const spanText = (k) => (k ? `${k.calls} calls (totals read at ${k.from} -> ${k.to} ms); top ${TOP_KINDS} by what: ${kinds(k.top)}; not named (other) ${k.other}; not attributed to a kind ${k.unattributed}` : 'unknown (no two totals lines read in the interval)');
/** one line for the report: the call with its number, kind and address, or the totals with its count */
const lineText = (o) => (o.kind === 'call' ? `call ${o.n} "${o.what}" at ${o.addr}` : `totals ${o.n}`);

/** which phase of the run time t falls in: the insertion, save A, or the reopen stage (stageAt) */
function phaseOf(t, marks, st) {
  if (t < marks.insertStart) return 'before insert';
  if (t < marks.insertEnd) return 'insert';
  if (t < marks.saveStart) return 'after insert';
  if (t < marks.saveEnd) return 'save A';
  if (!st || t < st.ctrlO.start) return 'after save A';
  return `reopen ${stageAt(t, st)}`;
}

/** the analysis of the run: the count at each mark (the insertion, save A, the reopen), every observed line with its phase, the first observed line, the last call and totals lines, and, when the reopen ran, the baseline, the first observed count above it and its stage, the calls by what before the rise and across it (from the totals lines), the calls by what in the 5 s before the Ctrl+O press, and the count per second */
function analyse(rows, st, marks) {
  const obs = rows.filter((r) => r.kind === 'call' || r.kind === 'totals').map((r) => ({ t: r.t, n: r.n, kind: r.kind, what: r.what ?? null, addr: r.addr ?? null }));
  const points = [['insert start', marks.insertStart], ['insert end', marks.insertEnd], ['save A start', marks.saveStart], ['save A end', marks.saveEnd]];
  if (st) points.push(['reopen Ctrl+O', st.ctrlO.start], ['reopen load end', st.wait.end]);
  const base = {
    obs: obs.length,
    first: obs[0] ?? null,
    marks: points.map(([label, t]) => ({ label, t, v: t === null ? null : valueAt(obs, t) })),
    observed: obs.map((o) => ({ ...o, phase: phaseOf(o.t, marks, st) })),
    lastCall: [...rows].reverse().find((r) => r.kind === 'call') ?? null,
    lastTotals: [...rows].reverse().find((r) => r.kind === 'totals') ?? null,
  };
  if (!st) return { ...base, n0: null, above: null, prev: null, aboveStage: null, pressed: null, before: null, across: null, table: [] };
  const t0 = st.ctrlO.start;
  const { n0, above, prev } = firstAboveOf(obs, t0);
  return {
    ...base,
    n0,
    above,
    prev,
    aboveStage: above ? stageAt(above.t, st) : null,
    pressed: kindsBetween(rows, t0 - RECENT_MS, t0),
    before: above && prev ? kindsBetween(rows, prev.t - RECENT_MS, prev.t) : null,
    across: above && prev ? kindsBetween(rows, prev.t, above.t) : null,
    table: perSecond(obs, t0, st.wait.end + TAIL_MS),
  };
}

/** the run: the default project, the insertion, save A, the trial window, the reopen (timed by stage), the engine log (read through the run), the analysis and the report */
async function main() {
  const report = { ok: false, phases: {}, save: null, reopen: null, stages: null, analysis: null, log: null, error: null };
  if (!fs.existsSync(bundleDir)) throw new Error(`no ${bundleDir}: run ss-build bundle first`);
  const runTag = Date.now().toString(36);
  const top = fs.mkdtempSync(path.join(repo, '.tmp-vital-reopen-stall-'));
  const assets = path.join(top, 'assets');
  const trace = { cursor: 0, total: 0, lost: 0, reads: 0, readable: false, readError: null, rows: [], files: [], guards: 0, procs: 0 };
  const marks = { insertStart: null, insertEnd: null, saveStart: null, saveEnd: null };
  let server = null;
  let chrome = null;
  let cdp = null;
  let targetId = null;
  let polling = false;
  let pollerDone = Promise.resolve();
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
    // Ctrl+O as run.mjs sends it: Control goes down first, then O with the Ctrl modifier
    const ctrlO = async () => {
      await ev(FOCUS_DESKTOP);
      await sleep(100);
      await keyDown('ControlLeft', 'Control', 0xa2, 2);
      await sleep(40);
      await keyDown('KeyO', 'o', 79, 2);
      await sleep(40);
      await keyUp('KeyO', 'o', 79, 2);
      await sleep(40);
      await keyUp('ControlLeft', 'Control', 0xa2, 0);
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

    // the engine log: read from the page's cursor every LOG_POLL_MS, each new line stamped with the time it was read
    const pull = async () => {
      const r = await ev(`(() => { const a = window.__app; const got = a.engineLogSince(${trace.cursor}); return { total: a.engineCount(), lost: got.lost, lines: got.lines }; })()`);
      if (!r || typeof r.total !== 'number' || !Array.isArray(r.lines)) throw new Error('the engine log is not read');
      const at = now();
      trace.reads++;
      trace.lost += r.lost;
      // the line r.lines[i] is printed at position base + i (engineLogSince: the lines from `from`, or from the first the page keeps after `lost` of them)
      const base = trace.cursor + r.lost;
      for (let i = 0; i < r.lines.length; i++) {
        const row = parseLine(r.lines[i]);
        if (!row) continue;
        if (row.kind === 'guard') trace.guards++;
        else if (row.kind === 'proc') trace.procs++;
        else if (row.kind === 'open' || row.kind === 'read') trace.files.push({ ...row, pos: base + i, t: at });
        else {
          row.t = at;
          trace.rows.push(row);
        }
      }
      trace.cursor = r.total;
      trace.total = r.total;
      trace.readable = true;
    };
    const startPolling = () => {
      polling = true;
      pollerDone = (async () => {
        while (polling) {
          await pull().catch((e) => {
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

    // the insertion: the scene (d) project with Vital as its channel rack generator, opened over the default project (as vital-state-null.mjs)
    const target = resolveNames([PLUGIN])[0];
    const made = sceneProjectFor(target.name, roots, top, { kind: 'generator', isExternal: true, bundleDir, brDir });
    if (!made) throw new Error(`no project under the host resources has a channel rack generator to replace with ${PLUGIN}`);
    const insertNotes = [
      `project ${path.relative(repo, made.template)} with its first channel rack generator replaced by ${PLUGIN} (preset ${made.presetSource.replace(`${repo}${path.sep}`, '')}); isolated pattern #${made.notes.pattern} (${made.notes.noteCount} notes -> channel ${made.notes.channelId})`,
    ];
    const titleBeforeInsert = await ev(TITLE);
    marks.insertStart = now();
    await openProjectInDialog({ S, ev, projectPath: made.project, ctrlO, dismissProblems, steps: insertNotes });
    const wasmRe = wasmReadRe(target.stem);
    const w0 = Date.now();
    let loaded = null;
    while (Date.now() - w0 < WASM_WAIT_MS) {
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
    marks.insertEnd = now();

    // the trial window (TInAppShopForm) is recorded when it shows, then closed with Escape as tools/e2e/lib/file.mjs writeAndWait does (as in #3273)
    const closeShop = async () => {
      if (!(await windows()).some((w) => w.cls === SHOP)) return false;
      await ev(FOCUS_DESKTOP);
      await keyPress('Escape', 'Escape', 0x1b);
      await sleep(500);
      return true;
    };
    // File > Save as (File > #5) through e2e menuPath; the Save window must show before the name is set and Save is pressed
    const saveAs = async (label) => {
      const before = new Set((await ev(SAVED_LIST)).map((f) => f.opfsPath ?? f.name));
      const row = { label, name: `vital-reopen-${label}-${runTag}.flp`, menu: null, dialog: false, size: null, opfsPath: null, bytes: null, shop: false, error: null };
      try {
        row.menu = await menuPath(guest, ['File', '#5']);
      } catch (e) {
        row.error = `File > #5: ${clip(e?.message ?? e, 300)}`;
        return row;
      }
      const d0 = Date.now();
      while (Date.now() - d0 < SAVE_DIALOG_MS && !(await ev(SAVE_DIALOG_OPEN))) await sleep(300);
      row.dialog = Boolean(await ev(SAVE_DIALOG_OPEN));
      if (!row.dialog) {
        row.error = `no Save window ${SAVE_DIALOG_MS} ms after File > #5`;
        return row;
      }
      await callWith(SET_SAVE_NAME_FN, row.name);
      const okPt = await ev(FX_OK_POINT);
      if (!okPt) {
        row.error = 'the Save button (#fx-ok) is not on the page';
        return row;
      }
      await clickPage(okPt);
      const s0 = Date.now();
      let written = null;
      while (Date.now() - s0 < SAVE_MS) {
        if (await closeShop()) row.shop = true;
        written = (await ev(SAVED_LIST)).find((f) => f.name === row.name && !before.has(f.opfsPath ?? f.name) && f.size > 0) ?? null;
        if (written) break;
        await sleep(500);
      }
      await sleep(800);
      if (await closeShop()) row.shop = true;
      if (!written) {
        row.error = `the engine did not list ${row.name} within ${SAVE_MS} ms`;
        return row;
      }
      row.size = written.size;
      row.opfsPath = written.opfsPath;
      row.bytes = Buffer.from(await callWith(READ_SAVED_B64_FN, written.opfsPath, true), 'base64');
      return row;
    };

    // the reopen's load. waitForProjectLoad is not used: the saved file has the name that the title already shows (save A set it), so its title check is true before the Open press.
    // Done when, from the Open press (position openPos) on, the engine has opened the file and read all `size` bytes of it, the main form names it, and the engine is idle for REOPEN_SETTLE_MS
    const waitReopened = async (name, openPos, size) => {
      const want = name.toLowerCase();
      const mine = (f) => openPos !== null && f.pos >= openPos && f.path.toLowerCase().includes(want);
      const t0 = Date.now();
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
      return { status, waitedMs: Date.now() - t0, title: seen.title, opened: seen.opened, bytesRead: seen.bytes, size };
    };

    marks.saveStart = now();
    report.save = await saveAs('a');
    marks.saveEnd = now();
    if (report.save.bytes) {
      // the reopen: Ctrl+O, the file choice and Open are plugin-run's openProjectInDialog, timed through its S (the Open press at #fx-ok) and its steps
      const shopBeforeReopen = await closeShop();
      const localCopy = path.join(top, report.save.name);
      fs.writeFileSync(localCopy, report.save.bytes);
      const ctrlOs = [];
      const ctrlOTimed = async () => {
        const start = now();
        await ctrlO();
        ctrlOs.push({ start, end: now() });
      };
      const stepsAt = [];
      const steps = new Proxy([], {
        set(target, key, value) {
          target[key] = value;
          if (key !== 'length') stepsAt.push({ at: now(), text: String(value) });
          return true;
        },
      });
      const dialog = { active: false, fileAt: null, okAt: null, openPos: null };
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
        const r = await S(method, params);
        if (dialog.active && method === 'DOM.setFileInputFiles' && dialog.fileAt === null) dialog.fileAt = now();
        return r;
      };
      const reopen = { name: report.save.name, shopBefore: shopBeforeReopen, openError: null, load: null, shopAfter: false, steps: stepsAt };
      report.reopen = reopen;
      dialog.active = true;
      try {
        await openProjectInDialog({ S: tapS, ev, projectPath: localCopy, ctrlO: ctrlOTimed, dismissProblems, steps });
      } catch (e) {
        reopen.openError = clip(e?.message ?? e, 600);
      }
      const dialogEnd = now();
      dialog.active = false;
      reopen.openPos = dialog.openPos;
      if (!reopen.openError) reopen.load = await waitReopened(report.save.name, dialog.openPos, report.save.size);
      await ev('window.__app.windowApiTrace(false)').catch(() => {});
      const loadEnd = now();
      reopen.shopAfter = (await windows().catch(() => [])).some((w) => w.cls === SHOP);
      const first = ctrlOs[0] ?? null;
      report.stages = first
        ? {
            ctrlO: { start: first.start, end: first.end, presses: ctrlOs.length },
            choice: { start: first.end, end: dialog.okAt ?? dialogEnd, fileAt: dialog.fileAt },
            open: { start: dialog.okAt, end: dialogEnd },
            wait: { start: dialogEnd, end: loadEnd, status: reopen.load?.status ?? null, waitedMs: reopen.load?.waitedMs ?? null, title: reopen.load?.title ?? '' },
          }
        : null;
    } else {
      report.reopen = { skipped: 'no save A' };
    }
    await stopPolling();
    await pull().catch((e) => {
      trace.readable = false;
      trace.readError = clip(e?.message ?? e);
    });
    report.log = { readable: trace.readable, readError: trace.readError, lines: trace.total, lost: trace.lost, reads: trace.reads, guardFaults: trace.guards, getProcAddress: trace.procs };
    if (report.reopen && !report.reopen.skipped) {
      const openPos = report.reopen.openPos;
      report.reopen.files = trace.files.filter((f) => openPos !== null && f.pos >= openPos).map((f) => ({ kind: f.kind, path: clip(f.path, 160), pos: f.pos, t: f.t, at: f.at ?? null, got: f.got ?? null }));
    }
    report.analysis = analyse(trace.rows, report.stages, marks);
    const recorded = Boolean(report.stages && report.reopen?.load && !report.reopen.openError);
    report.ok = trace.readable && recorded;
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
  process.exitCode = report.ok ? 0 : 1;
}

/** the report on stdout: the phases, the save A, the reopen stages with their times in ms from the start of this script, the reopen result, the count per second, the first read above the baseline, and the calls by what around the rise */
function printReport(report) {
  log(`vital-reopen-stall (Issue #3301): ${report.ok ? 'the reopen stages and the vital.vst3 counts were recorded' : 'not recorded'}`);
  if (report.error) log(`exception: ${report.error}`);
  for (const [k, v] of Object.entries(report.phases)) log(`phase ${k}: ${JSON.stringify(v)}`);
  const s = report.save;
  if (s) {
    log(`--- save A (${s.name}) ---`);
    log(`menu ${s.menu ?? 'none'}; Save window ${s.dialog}; size ${s.size ?? 'none'}; opfsPath ${s.opfsPath ?? 'none'}; trial window (TInAppShopForm) ${s.shop}; error ${s.error ?? 'none'}`);
  }
  const r = report.reopen;
  if (r?.skipped) log(`reopen skipped: ${r.skipped}`);
  if (r && !r.skipped) {
    log(`--- reopen of ${r.name} (times in ms from the start of this script) ---`);
    log(`trial window (TInAppShopForm) before the reopen ${r.shopBefore}, after the load wait ${r.shopAfter}`);
    if (r.openError) log(`open error: ${r.openError}`);
    for (const st of r.steps) log(`  step at ${st.at} ms: ${st.text}`);
  }
  const st = report.stages;
  if (st) {
    log(`stage Ctrl+O: ${st.ctrlO.start} -> ${st.ctrlO.end} ms (${st.ctrlO.end - st.ctrlO.start} ms); presses ${st.ctrlO.presses}`);
    log(`stage file choice: ${st.choice.start} -> ${st.choice.end} ms (${st.choice.end - st.choice.start} ms); file given to the file manager at ${st.choice.fileAt ?? 'none (the row was listed)'} ms`);
    log(`stage Open: ${st.open.start ?? 'not seen'} -> ${st.open.end} ms${st.open.start === null ? '' : ` (${st.open.end - st.open.start} ms)`}; Open press at ${st.open.start ?? 'not seen'} ms`);
    log(`stage load wait: ${st.wait.start} -> ${st.wait.end} ms (${st.wait.end - st.wait.start} ms): ${st.wait.status ?? 'not waited'}; title ${JSON.stringify(st.wait.title)}`);
    const ld = r.load;
    const facts = ld ? `the engine opened the file after the Open press: ${ld.opened}; bytes read ${ld.bytesRead} of ${ld.size}; main form title ${JSON.stringify(ld.title)}` : 'no load wait';
    log(`reopen result: ${st.wait.status === 'ready' ? 'the load completed' : st.wait.status === 'timeout' ? `the load wait timed out after ${st.wait.waitedMs} ms` : String(st.wait.status)}; ${facts}`);
    if (r.files) {
      const count = (k) => r.files.filter((f) => f.kind === k).length;
      log(`engine file lines after the Open press (window API trace on from the press to the end of the wait): open ${count('open')}, read ${count('read')}`);
      for (const f of r.files.slice(0, 12)) log(`  pos ${f.pos} at ${f.t} ms ${f.kind} ${JSON.stringify(f.path)}${f.kind === 'read' ? ` at ${f.at} ${f.got} bytes` : ''}`);
      if (r.files.length > 12) log(`  ... ${r.files.length - 12} more`);
    }
  }
  const a = report.analysis;
  if (a) {
    log(`engine log: lines ${report.log.lines}; lost ${report.log.lost}; reads ${report.log.reads}; vital.vst3 guard faults ${report.log.guardFaults}; GetProcAddress ${report.log.getProcAddress}`);
    log(`vital.vst3 call and totals lines observed: ${a.obs}; the last call line: ${a.lastCall ? `${lineText(a.lastCall)} (read at ${a.lastCall.t} ms)` : 'none'}`);
    log(`the last totals line: ${a.lastTotals ? `at ${a.lastTotals.t} ms, calls ${a.lastTotals.n}, by what ${JSON.stringify(a.lastTotals.byWhat)}, other ${a.lastTotals.other}` : 'none'}`);
    log(`the count at each mark (the last observed count at that time: a lower bound):`);
    for (const m of a.marks) log(`  ${m.label} at ${m.t} ms: ${m.v === null ? 'none observed' : `>= ${m.v}`}`);
    log(`every observed line of the run (time, phase, line):`);
    for (const o of a.observed) log(`  ${o.t} ms  ${o.phase}  ${lineText(o)}`);
    if (a.table.length > 0) {
      log(`calls per second from the Ctrl+O press (the last observed count at each second: a lower bound; the change is between observed values, not the calls of that second):`);
      for (const row of a.table) {
        const v = row.v === null ? 'none observed' : `>= ${row.v}`;
        log(`  +${row.k} s (${row.t} ms): calls ${v}; change ${row.d ?? '-'}; lines in the second ${row.lines}`);
      }
    }
    if (st && a.first) log(`rise before the Ctrl+O press: the first observed count is ${lineText(a.first)}, read at ${a.first.t} ms; calls by what in the ${RECENT_MS / 1000} s before the press: ${spanText(a.pressed)}`);
    if (a.above) {
      const prevText = a.prev ? `the read before it at ${a.prev.t} ms (${a.prev.n})` : 'no earlier read';
      log(`first read above ${a.n0} (the count at the Ctrl+O press): ${lineText(a.above)}, read at ${a.above.t} ms; ${prevText}; stage ${a.aboveStage}`);
      if (a.prev) {
        log(`the rise above ${a.n0} lies between the read at ${a.prev.t} ms and the read at ${a.above.t} ms; its start is not timed`);
        log(`kinds before the rise (the ${RECENT_MS / 1000} s before the read at ${a.prev.t} ms): ${spanText(a.before)}`);
        log(`kinds of the rise (between the reads at ${a.prev.t} ms and ${a.above.t} ms): ${spanText(a.across)}`);
      } else log('the rise has no earlier read: its start and the kinds before it are unknown');
    } else if (a.table.length > 0) {
      log(`first read above ${a.n0} after the Ctrl+O press: none (no count above it is read)`);
    }
  }
  if (report.log && !report.log.readable) log(`engine log read error: ${report.log.readError ?? 'none'}`);
  if (report.log && report.log.readable === false && !report.error) log('the engine log was not read at the end');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
