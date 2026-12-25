#!/usr/bin/env node
// tools/plugin-run/vital-state-null.mjs (Issue #3273, the diagnosis behind Issue #3145): where the null values of the Vital state come from. A diagnosis, not a check.
// The engine (a real browser, the ss-Oz bundle, vite preview) opens the default project (Welcome > Default). Then the scene (d) project of plugin-run (run.mjs sceneProjectFor, Vital as a
// channel rack generator with its Fruity Wrapper preset from the bundle's seedPack; the Plugin picker is not used) is opened over it (run.mjs openProjectInDialog, waitForProjectLoad).
// Right after the project has loaded, File > Save as (File > #5, e2e menuPath) writes save A, and the Save window must show before the next step. The play is PLAY_MS (Space starts, Space stops),
// then save B. Both .flp files are read back from OPFS (window.__app.readSaved), and the event 213 Vital JSON (the Fruity Wrapper state) of each is analysed: per save the finite and null
// counts of the settings and the first NULL_HEAD null keys; the difference between save A and save B; the engine log lines about Vital, the NaN/exception/warning lines, and the audio state.
// verdict: (a) save A has null and save B has none; (b) save A has none and save B has null; (c) both have null; otherwise neither save has null.
// ok is true only when both saves were read back and their Vital state was analysed. The null counts do not decide it. A trial window (TInAppShopForm) is recorded when it shows,
// then closed with Escape as tools/e2e/lib/file.mjs writeAndWait does (the saved file was not listed while it stayed open).
// Not changed here: the engine, the product code, run.mjs and flp.mjs (imported only).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cdp, freePort, launchChrome, shutdown, sleep } from '../boot-check/cdp.mjs';
import { stageAssets } from '../boot-check/stage-assets.mjs';
import { EV_PLUGIN_PARAMS, parseFlp } from './flp.mjs';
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
const PLAY_MS = 3000;
const WAIT_LIMIT_MS = 180000;
const POLL_MS = 1000;
const CDP_TIMEOUT_MS = 20000;
const QUIET_MS = 4000;
const WASM_WAIT_MS = 60000;
const PROJECT_LOAD_MS = 90000;
const SAVE_DIALOG_MS = 15000;
const SAVE_MS = 40000;
const NULL_HEAD = 10;
const LINE_HEAD = 10;
const LINE_MAX = 300;
const WELCOME = 'TWelcomeWizard';
const SHOP = 'TInAppShopForm';
const VITAL_LINE = /vital/i;
const FAULT_LINE = /\bNaN\b|\bnan\b|exception|warning|\bwarn/i;
const DIAG_LINE = /vital\.vst3 (math|classify) /;
const TOTALS_LINE = /fle: warn: vital\.vst3 totals: /;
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
const AUDIO = `(() => { const a = window.__app?.audio; if (!a) return null; const d = a.detail(); return { quantaWhilePlaying: d.quantaWhilePlaying, nonSilentQuanta: d.nonSilentQuanta, ctxState: d.ctxState, status: d.status }; })()`;
const SCENE_ROOM = `(() => { const s = document.getElementById('stage').getBoundingClientRect(); return { sw: s.width, sh: s.height, iw: window.innerWidth, ih: window.innerHeight }; })()`;
const SCENE_GEOMETRY = `(() => { const r = document.getElementById('desktop').getBoundingClientRect(); const g = window.__app.screen.guest; return { x: r.x, y: r.y, w: r.width, h: r.height, gw: g.width, gh: g.height }; })()`;
const SCENE_WINDOWS = `(async () => (await window.__app.deskDumpBase64(false)).windows)()`;
const SAVED_LIST = "window.__app && window.__app.saved ? window.__app.saved.map((f) => ({ name: f.name, size: f.size, opfsPath: f.opfsPath ?? null })) : []";
const SAVE_DIALOG_OPEN = "Boolean(window.__app?.fileDlg?.open || document.getElementById('fx-filename'))";
const FX_OK_POINT = "(() => { const e = document.getElementById('fx-ok'); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()";
const FOCUS_DESKTOP = "document.getElementById('desktop')?.focus({ preventScroll: true }); true";
const ENGINE_LOG = 'window.__app.engineLog()';
// the functions below take their values as arguments (Runtime.callFunctionOn), so no value is written into the text of an expression
const SET_SAVE_NAME_FN = 'function (name) { const i = document.getElementById("fx-filename"); if (!i) return false; i.value = name; i.dispatchEvent(new Event("input")); return true; }';
const READ_SAVED_B64_FN = 'async function (opfsPath) { const u = new Uint8Array(await window.__app.readSaved(opfsPath)); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }';

const log = (s) => process.stdout.write(`${s}\n`);
const clip = (s) => String(s ?? '').slice(0, LINE_MAX);

/** the windows of a window list: the lid at (x, y) and the class of each line (the page's format: lid N at (x, y) WxH ... class "..." title "...") */
function parseWindows(text) {
  return text.split('\n').map((l) => /^lid (\d+) at \((-?\d+), (-?\d+)\) (\d+)x(\d+)(.*)$/.exec(l)).filter(Boolean).map((m) => {
    const names = /class "([^"]*)"/.exec(m[6]);
    const title = /title "([^"]*)"/.exec(m[6]);
    return { lid: Number(m[1]), x: Number(m[2]), y: Number(m[3]), w: Number(m[4]), h: Number(m[5]), cls: names ? names[1] : '', title: title ? title[1] : '' };
  });
}

/** the Vital state of one event 213 (the Fruity Wrapper state, Issue #3145's layout): its JSON text, or null when the data is not a Fruity Wrapper holding Vital; a throw when the layout is broken */
function vitalJsonOf(wrapper) {
  if (wrapper.length < 4 || wrapper.readUInt32LE(0) !== 12) return null;
  let vital = false;
  let state = null;
  for (let at = 4; at < wrapper.length;) {
    if (wrapper.length - at < 12) throw new Error('truncated Fruity Wrapper chunk header');
    const id = wrapper.readUInt32LE(at);
    const length = wrapper.readUInt32LE(at + 4);
    const start = at + 12;
    if (wrapper.readUInt32LE(at + 8) !== 0 || length > wrapper.length - start) throw new Error('Fruity Wrapper chunk extends beyond its event');
    const chunk = wrapper.subarray(start, start + length);
    if (id === 54) vital = chunk.equals(Buffer.from('Vital'));
    if (id === 53) state = chunk;
    at = start + length;
  }
  if (!vital) return null;
  const VSTW = 92;
  const BANK = VSTW + 16;
  const DATA = BANK + 160;
  if (
    !state ||
    state.length < DATA ||
    state.readUInt32LE(80) !== 3 ||
    state.toString('latin1', VSTW, VSTW + 4) !== 'VstW' ||
    state.readUInt32BE(VSTW + 4) !== 8 ||
    state.toString('latin1', BANK, BANK + 4) !== 'CcnK' ||
    state.toString('latin1', BANK + 8, BANK + 12) !== 'FBCh' ||
    state.toString('latin1', BANK + 16, BANK + 20) !== 'Vita'
  ) {
    throw new Error('Vital has no VST state bank');
  }
  const jsonEnd = state.indexOf(0, DATA);
  if (jsonEnd < DATA) throw new Error('Vital state has no terminated JSON payload');
  return state.toString('utf8', DATA, jsonEnd);
}

/** the Vital states of a project: one entry per event 213 that holds a Vital bank ({ index, json } or { index, error }); an unreadable project is one entry with error */
function vitalStatesOf(flp) {
  const out = [];
  let events;
  try {
    events = parseFlp(flp).events;
  } catch (err) {
    return [{ error: `not read as FLP: ${String(err?.message ?? err)}` }];
  }
  events.forEach((e, index) => {
    if (e.id !== EV_PLUGIN_PARAMS) return;
    try {
      const json = vitalJsonOf(e.data);
      if (json !== null) out.push({ index, json });
    } catch (err) {
      out.push({ index, error: String(err?.message ?? err) });
    }
  });
  return out;
}

/** the first Vital state of a project that parses as JSON with a settings object: { index, state, notes } (state null when there is none); notes say why an event 213 was not used */
function firstVitalOf(flp) {
  const notes = [];
  for (const v of vitalStatesOf(flp)) {
    const at = v.index ?? '-';
    if (v.error) {
      notes.push(`event 213 (index ${at}): ${v.error}`);
      continue;
    }
    let state = null;
    try {
      state = JSON.parse(v.json);
    } catch (e) {
      notes.push(`event 213 (index ${at}): the JSON does not parse: ${clip(e.message)}`);
      continue;
    }
    if (state && typeof state === 'object' && state.settings && typeof state.settings === 'object' && !Array.isArray(state.settings)) {
      return { index: v.index, state, notes };
    }
    notes.push(`event 213 (index ${at}): no settings object`);
  }
  if (notes.length === 0) notes.push('no event 213 Vital state');
  return { index: null, state: null, notes };
}

/** the facts of a parsed Vital state's settings: the count of each kind of value (finite number, null, other, and the other kinds by type) and the first NULL_HEAD null keys */
function factsOf(state) {
  const entries = Object.entries(state.settings);
  const isFiniteEntry = ([, v]) => typeof v === 'number' && Number.isFinite(v);
  const isNullEntry = ([, v]) => v === null;
  const nulls = entries.filter(isNullEntry).map(([k]) => k);
  const finiteCount = entries.filter(isFiniteEntry).length;
  const otherKinds = {};
  for (const [, v] of entries.filter((e) => !isFiniteEntry(e) && !isNullEntry(e))) {
    const kind = Array.isArray(v) ? 'array' : typeof v;
    otherKinds[kind] = (otherKinds[kind] ?? 0) + 1;
  }
  return {
    topKeys: Object.keys(state),
    settingsCount: entries.length,
    finiteCount,
    nullCount: nulls.length,
    otherCount: entries.length - finiteCount - nulls.length,
    otherKinds,
    nullHead: nulls.slice(0, NULL_HEAD),
  };
}

/** the difference between the settings of save A and save B: the keys only in one, the keys whose values differ as JSON text (and the first NULL_HEAD of them) */
function diffOf(a, b) {
  const onlyA = Object.keys(a).filter((k) => !Object.hasOwn(b, k));
  const onlyB = Object.keys(b).filter((k) => !Object.hasOwn(a, k));
  const changed = Object.keys(a).filter((k) => Object.hasOwn(b, k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  return {
    changed: changed.length,
    changedHead: changed.slice(0, NULL_HEAD),
    toNull: changed.filter((k) => b[k] === null).length,
    fromNull: changed.filter((k) => a[k] === null).length,
    onlyA: onlyA.length,
    onlyB: onlyB.length,
  };
}

/** the verdict of the null values (Issue #3273): (a) save A has null and save B has none, (b) save A has none and save B has null, (c) both have null; otherwise neither has null */
function verdictOf(a, b) {
  const nullA = a.nullCount > 0;
  const nullB = b.nullCount > 0;
  if (nullA && nullB) return '(c) both saves have null';
  if (nullA) return '(a) save A has null and save B has none (a save before the initialisation is suspected)';
  if (nullB) return '(b) save A has none and save B has null (a non-finite value during the play is suspected)';
  return 'neither save has null (none of (a) to (c))';
}

/** the lines of the engine log that are about Vital, and the lines with NaN, an exception or a warning (the count and the first LINE_HEAD). The diagnosis lines (Issue #3294, "vital.vst3 math"; Issue #3369, "vital.vst3 classify") are shown first when one of them is not among the first LINE_HEAD. The last totals line (the counts up to that point, not clipped) is kept as well */
function logFacts(lines) {
  const vital = lines.filter((l) => VITAL_LINE.test(l));
  const faults = lines.filter((l) => FAULT_LINE.test(l));
  const diag = faults.filter((l) => DIAG_LINE.test(l));
  const head = faults.slice(0, LINE_HEAD);
  const shown = diag.every((l) => head.includes(l)) ? head : [...diag, ...faults.filter((l) => !DIAG_LINE.test(l))].slice(0, LINE_HEAD);
  const totals = lines.filter((l) => TOTALS_LINE.test(l)).at(-1) ?? null;
  return { total: lines.length, vital: vital.length, faults: faults.length, faultHead: shown.map(clip), totals };
}

/** the default project (Welcome > No thanks, then the Default row by a double click), its title changed and the Welcome closed; the Problems box is answered with Enter */
async function openDefault({ ev, click, wheel, keyPress, windows }, notes) {
  const wizard = async () => (await windows()).find((w) => w.cls === WELCOME) ?? null;
  const titleBefore = await ev('document.title');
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
      notes.push('the Welcome: No thanks, then the Default row (2 clicks)');
    } else notes.push('the Welcome closed after No thanks');
  } else notes.push('no Welcome window (the project is open)');
  const t0 = Date.now();
  while (Date.now() - t0 < 120000 && (await wizard())) await sleep(1000);
  notes.push(`the Welcome gone after ${Date.now() - t0} ms; title ${JSON.stringify(await ev('document.title'))} (before ${JSON.stringify(titleBefore)})`);
  // the project is loaded when the engine is idle and no Problems box shows for QUIET_MS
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
  notes.push(`the project loaded: engine ${(await ev(SNAPSHOT).catch(() => null))?.state ?? null}, quiet ${QUIET_MS} ms after ${Date.now() - quietStart} ms`);
  await ev(FOCUS_DESKTOP);
}

async function main() {
  const report = { ok: false, phases: {}, saves: [], diff: null, verdict: null, error: null };
  if (!fs.existsSync(bundleDir)) throw new Error(`no ${bundleDir}: run ss-build bundle first`);
  const top = fs.mkdtempSync(path.join(repo, '.tmp-vital-state-null-'));
  const assets = path.join(top, 'assets');
  let server = null;
  let chrome = null;
  let cdp = null;
  let targetId = null;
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
      return /Problems loading/i.test(String((await ev('document.title').catch(() => '')) ?? ''));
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

    await S('Page.enable');
    await S('Emulation.setDeviceMetricsOverride', { width: SCENE_VIEW_START.width, height: SCENE_VIEW_START.height, deviceScaleFactor: 1, mobile: false });
    const nav = await S('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    if (nav.errorText) throw new Error(`navigate: ${nav.errorText}`);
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

    const openNotes = [];
    await openDefault({ ev, click, wheel, keyPress, windows }, openNotes);
    report.phases.open = openNotes;

    // the insertion: plugin-run's scene (d) project with Vital as its channel rack generator (the Fruity Wrapper preset of the bundle's seedPack), opened over the default project
    const target = resolveNames([PLUGIN])[0];
    const made = sceneProjectFor(target.name, roots, top, { kind: 'generator', isExternal: true, bundleDir, brDir });
    if (!made) throw new Error(`no project under the host resources has a channel rack generator to replace with ${PLUGIN}`);
    const insertNotes = [
      `project ${path.relative(repo, made.template)} with its first channel rack generator replaced by ${PLUGIN} (preset ${made.presetSource.replace(`${repo}${path.sep}`, '')}); isolated pattern #${made.notes.pattern} (${made.notes.noteCount} notes -> channel ${made.notes.channelId})`,
    ];
    const titleBefore = await ev('document.title');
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
    const load = await waitForProjectLoad(
      {
        projectPath: made.project,
        titleBefore,
        readSnapshot: () => ev(SNAPSHOT),
        readWindows: windows,
        readTitle: () => ev('document.title'),
        dismissProblems,
        steps: insertNotes,
      },
      { timeoutMs: PROJECT_LOAD_MS },
    );
    report.phases.insert = { notes: insertNotes, wasmReads, load: load.status, title: load.title, waitedMs: load.waitedMs };

    const audioAt = async () => (await ev(AUDIO)) ?? null;
    // the trial window (TInAppShopForm) is recorded when it shows, then closed with Escape as tools/e2e/lib/file.mjs writeAndWait does:
    // in the run that made this file the saved file was not listed while the window stayed open
    const closeShop = async () => {
      if (!(await windows()).some((w) => w.cls === SHOP)) return false;
      await ev(FOCUS_DESKTOP);
      await keyPress('Escape', 'Escape', 0x1b);
      await sleep(500);
      return true;
    };
    const finish = async (row) => {
      row.audio = await audioAt();
      row.log = logFacts((await ev(ENGINE_LOG)) ?? []);
      if (row.bytes) row.vital = firstVitalOf(row.bytes);
      return row;
    };
    // File > Save as (File > #5) through e2e menuPath; the Save window must show before the name is set and Save is pressed
    const saveAs = async (label) => {
      const before = new Set((await ev(SAVED_LIST)).map((f) => f.opfsPath ?? f.name));
      const row = { label, menu: null, dialog: false, name: null, size: null, opfsPath: null, bytes: null, shop: false, error: null, audio: null, log: null, vital: null };
      try {
        row.menu = await menuPath(guest, ['File', '#5']);
      } catch (e) {
        row.error = `File > #5: ${String(e?.message ?? e).slice(0, 300)}`;
        return finish(row);
      }
      const d0 = Date.now();
      while (Date.now() - d0 < SAVE_DIALOG_MS && !(await ev(SAVE_DIALOG_OPEN))) await sleep(300);
      row.dialog = Boolean(await ev(SAVE_DIALOG_OPEN));
      if (!row.dialog) {
        row.error = `no Save window ${SAVE_DIALOG_MS} ms after File > #5`;
        return finish(row);
      }
      row.name = `vital-save-${label}-${Date.now() % 1000000}.flp`;
      await callWith(SET_SAVE_NAME_FN, row.name);
      const okPt = await ev(FX_OK_POINT);
      if (!okPt) {
        row.error = 'the Save button (#fx-ok) is not on the page';
        return finish(row);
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
        return finish(row);
      }
      row.size = written.size;
      row.opfsPath = written.opfsPath;
      row.bytes = Buffer.from(await callWith(READ_SAVED_B64_FN, written.opfsPath, true), 'base64');
      return finish(row);
    };

    report.saves.push(await saveAs('a'));
    if (report.saves[0].bytes) {
      const before = await audioAt();
      await ev(FOCUS_DESKTOP);
      await keyPress('Space', ' ', 32);
      await sleep(PLAY_MS);
      await keyPress('Space', ' ', 32);
      await sleep(1500);
      const after = await audioAt();
      report.phases.play = { before, after, quantaWhilePlaying: before && after ? after.quantaWhilePlaying - before.quantaWhilePlaying : null, nonSilentQuanta: before && after ? after.nonSilentQuanta - before.nonSilentQuanta : null, state: (await ev(SNAPSHOT).catch(() => null))?.state ?? null };
    } else {
      report.phases.play = 'skipped (no save A)';
    }
    report.saves.push(await saveAs('b'));
    report.phases.end = { state: (await ev(SNAPSHOT).catch(() => null))?.state ?? null };
    const finalLines = (await ev(ENGINE_LOG)) ?? [];
    report.engineLog = logFacts(finalLines);
    const [a, b] = report.saves.map((s) => s.vital?.state ?? null);
    report.ok = Boolean(a && b);
    if (a && b) {
      report.verdict = verdictOf(factsOf(a), factsOf(b));
      report.diff = diffOf(a.settings, b.settings);
    } else {
      report.verdict = 'not decided: a save was not read back and analysed';
    }
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 1200);
  } finally {
    if (cdp && targetId !== null) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    if (cdp) await shutdown(chrome, cdp).catch(() => {});
    else if (chrome) chrome.proc.kill('SIGKILL');
    if (server) await server.close().catch(() => {});
    fs.rmSync(top, { recursive: true, force: true });
  }
  printReport(report);
  process.exitCode = report.ok ? 0 : 1;
}

/** the report on stdout: the phases, each save (the Save window, the trial window, the audio, the log, the Vital settings' counts and first null keys), the A-B difference, and the verdict */
function printReport(report) {
  log(`vital-save-null-origin (Issue #3273): ${report.ok ? 'both saves read back and analysed' : 'not both saves analysed'}`);
  if (report.error) log(`exception: ${report.error}`);
  for (const [k, v] of Object.entries(report.phases)) log(`phase ${k}: ${JSON.stringify(v)}`);
  for (const s of report.saves) {
    log(`--- save ${s.label.toUpperCase()} (${s.name ?? 'no name'}) ---`);
    log(`menu ${s.menu ?? 'none'}; Save window ${s.dialog}; size ${s.size ?? 'none'}; opfsPath ${s.opfsPath ?? 'none'}; trial window (TInAppShopForm) ${s.shop}; error ${s.error ?? 'none'}`);
    log(`audio at this save: ${JSON.stringify(s.audio)}`);
    log(`engine lines about Vital (cumulative): ${s.log?.vital ?? 'none'}; log lines ${s.log?.total ?? 'none'}, with NaN/exception/warning ${s.log?.faults ?? 'none'}`);
    log(`  totals (last line before this save): ${s.log?.totals ?? 'none'}`);
    for (const l of s.log?.faultHead ?? []) log(`  fault: ${l}`);
    for (const n of s.vital?.notes ?? []) log(`  ${n}`);
    if (s.vital?.state) {
      const f = factsOf(s.vital.state);
      log(`event 213 (index ${s.vital.index}) Vital state: top-level keys ${JSON.stringify(f.topKeys)}`);
      log(`  settings ${f.settingsCount}: finite ${f.finiteCount}, null ${f.nullCount}, other ${f.otherCount} ${JSON.stringify(f.otherKinds)}`);
      log(`  null keys (first ${NULL_HEAD} of ${f.nullCount}): ${JSON.stringify(f.nullHead)}`);
    }
  }
  if (report.diff) {
    const d = report.diff;
    log(`difference A -> B: changed ${d.changed} (A not null -> B null ${d.toNull}; A null -> B not null ${d.fromNull}); only in A ${d.onlyA}; only in B ${d.onlyB}; first changed ${JSON.stringify(d.changedHead)}`);
  }
  log(`verdict: ${report.verdict}`);
  if (report.engineLog) {
    log(`engine log at the end: lines ${report.engineLog.total}, about Vital ${report.engineLog.vital}, with NaN/exception/warning ${report.engineLog.faults}`);
    log(`totals (last line at the end): ${report.engineLog.totals ?? 'none'}`);
    for (const l of report.engineLog.faultHead) log(`  fault: ${l}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
