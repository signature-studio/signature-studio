// Perf check (R4-1, the local side): runs the E13 bundle once in headless Chrome (a new profile), like boot.mjs, and waits until the page's own measurement beacon
// (first idle) is answered by this machine's `vite preview` (POST /__perf), which appends it to the JSONL file given as the argument. Prints one JSON object on stdout. Exit 1 when the run failed ("error" set).
// Usage: node tools/boot-check/perf-check.mjs <JSONL file> > perf-check.json   (no other arguments; needs app/node_modules and app/dist). The page is opened at "/" with no parameters.
// The JSON has no beacon content: the beacon itself is in the JSONL file (the caller reads it). The session token and the screen are not printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cdp, freePort, launchChrome, shutdown, sleep } from './cdp.mjs';
import { bootError } from './boot.mjs';

const BUNDLE = 'ss-engine-ci-0363b050';
const PERF_PATH = '/__perf';
const PERF_STORED_HEADER = 'x-perf-stored';
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const appDir = path.join(repo, 'app');
const bundleDir = path.join(repo, 'artifacts', 'bundles', BUNDLE);
const WAIT_LIMIT_MS = 180000;
const BEACON_WAIT_MS = 60000;
const POLL_MS = 1000;
const CDP_TIMEOUT_MS = 20000;

// the isolation flags of archive/e2e-old/e2e/browser.mjs, without the net-log and the crash folder (as in boot.mjs)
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

const POLL = `(() => { const a = window.__app; if (!a) return null; return { state: a.state }; })()`;
const BEACON = `(() => { const a = window.__app; if (!a || !a.perf) return null; const h = a.perf.history; const last = h.length ? h[h.length - 1] : null; return {
  sent: a.perf.sent, accepted: a.perf.accepted, stored: a.perf.stored, disabled: a.perf.disabled,
  last: last ? { reason: last.reason, status: last.result.status, stored: last.result.stored, note: last.result.note } : null,
}; })()`;
const FINAL = `(() => { const a = window.__app ?? null; return {
  state: a ? a.state : null,
  engineKind: a ? a.engineKind : null,
  timelineIdle: a && typeof a.timeline.idle === 'number' ? a.timeline.idle : null,
  documentTitle: document.title,
  standIn: document.body.innerText.includes('STAND-IN'),
}; })()`;

export function perfCheckError(out, stopped, { waitLimitMs = WAIT_LIMIT_MS, beaconWaitMs = BEACON_WAIT_MS } = {}) {
  const base = bootError(out, stopped, waitLimitMs);
  if (base) return base;
  if (out.beacon === null || out.beacon.last === null || typeof out.beacon.last.status !== 'number') {
    return `no beacon answered within ${beaconWaitMs} ms after the first idle`;
  }
  if (out.beacon.last.status < 200 || out.beacon.last.status >= 300) {
    return `beacon HTTP status ${out.beacon.last.status}`;
  }
  return null;
}

const timed = (p, ms, what) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout ${ms} ms: ${what}`)), ms); })]).finally(() => clearTimeout(t));
};

async function main() {
  const logArg = process.argv[2];
  if (!logArg) throw new Error('usage: node tools/boot-check/perf-check.mjs <JSONL file>');
  const logPath = path.resolve(logArg);
  const t0 = Date.now();
  const out = { startedAt: new Date(t0).toISOString(), state: null, engineKind: null, timelineIdle: null, standIn: null, beacon: null, storedHeader: null, documentTitle: null, elapsedMs: null, loadavg: null, chromeVersion: null, error: null };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-check-'));
  const assets = path.join(root, 'assets');
  const profile = path.join(root, 'profile');
  let server = null, chrome = null, cdp = null, navAt = null;
  try {
    fs.mkdirSync(assets);
    fs.symlinkSync(bundleDir, path.join(assets, BUNDLE));
    fs.copyFileSync(path.join(bundleDir, 'manifest.json'), path.join(assets, 'manifest.json'));
    process.env.SS_ASSETS_DIR = assets;
    process.env.SS_PERF_LOG = logPath;

    const vite = await import(pathToFileURL(createRequire(path.join(appDir, 'package.json')).resolve('vite')).href);
    const port = await freePort();
    server = await vite.preview({ root: appDir, logLevel: 'silent', preview: { host: '127.0.0.1', port, strictPort: true } });

    chrome = await launchChrome({ profile, extraArgs: ISOLATION });
    out.chromeVersion = chrome.version.Browser;
    cdp = new Cdp(chrome.version.webSocketDebuggerUrl);
    await cdp.opened;
    const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
    await cdp.send('Browser.setPermission', { permission: { name: 'persistent-storage' }, setting: 'granted', origin: `http://127.0.0.1:${port}`, browserContextId });
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const S = (method, params) => timed(cdp.send(method, params, sessionId), CDP_TIMEOUT_MS, method);
    const ev = async (expression) => {
      const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.text}`);
      return r.result.value;
    };
    // the response header of the beacon's POST, as the server sent it (CDP: the request's id is taken from requestWillBeSent, the headers from ...ExtraInfo or responseReceived)
    const perfRequests = new Set();
    const storedHeaders = [];
    cdp.on((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Network.requestWillBeSent' && m.params.request.url.endsWith(PERF_PATH)) perfRequests.add(m.params.requestId);
      if (m.method === 'Network.responseReceivedExtraInfo' && perfRequests.has(m.params.requestId)) {
        const h = Object.entries(m.params.headers ?? {}).find(([k]) => k.toLowerCase() === PERF_STORED_HEADER);
        if (h) storedHeaders.push(String(h[1]));
      }
      if (m.method === 'Network.responseReceived' && m.params.response.url.endsWith(PERF_PATH)) {
        const h = Object.entries(m.params.response.headers ?? {}).find(([k]) => k.toLowerCase() === PERF_STORED_HEADER);
        if (h) storedHeaders.push(String(h[1]));
      }
    });
    await S('Page.enable');
    await S('Network.enable');

    navAt = Date.now();
    const nav = await S('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    if (nav.errorText) throw new Error(`navigate: ${nav.errorText}`);
    let stopped = false, idleAt = null;
    for (;;) {
      const p = await ev(POLL).catch(() => null);
      if (p && (p.state === 'engine-idle' || p.state === 'error' || p.state === 'exited')) {
        stopped = true;
        if (p.state === 'engine-idle') idleAt = Date.now();
        break;
      }
      if (Date.now() - navAt >= WAIT_LIMIT_MS) break;
      await sleep(POLL_MS);
    }
    if (idleAt !== null) {
      // the first-idle beacon is sent by the page at the first idle; it is answered when its entry in perf.history has a status
      for (;;) {
        const b = await ev(BEACON).catch(() => null);
        out.beacon = b;
        if (b && b.last && b.last.status !== null) break;
        if (Date.now() - idleAt >= BEACON_WAIT_MS) break;
        await sleep(POLL_MS);
      }
    }
    Object.assign(out, await ev(FINAL));
    out.storedHeader = storedHeaders.length ? storedHeaders[storedHeaders.length - 1] : null;
    out.error = perfCheckError(out, stopped);
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 500);
  } finally {
    if (navAt !== null) out.elapsedMs = Date.now() - navAt;
    out.loadavg = os.loadavg();
    if (cdp) await shutdown(chrome, cdp).catch(() => {});
    else if (chrome) chrome.proc.kill('SIGKILL');
    if (server) await server.close().catch(() => {});
    try { fs.unlinkSync(path.join(assets, BUNDLE)); } catch { /* not made */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exitCode = out.error ? 1 : 0;
}

const self = process.argv[1] ? fs.realpathSync(process.argv[1]) : null;
if (self === fs.realpathSync(fileURLToPath(import.meta.url))) await main();
