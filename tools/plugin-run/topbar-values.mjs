#!/usr/bin/env node
// Issue #3402: run from the repository root on Actions after ss-build engine/bundle and the app build.
// Uses Vite preview only as a temporary server; neither Wrangler nor a product profiling option is needed.
// Prints the raw timeline only (no aggregation); tools/plugin-run/topbar-tabulate.mjs tabulates it. See pm-work/findings/topbar-frame-rate-cpu-load-paths.md for the preparation steps.
// Each scenario runs in a page of its own, as the e2e runner does for ownPage scenarios (frame-rate-shows-value).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { stageAssets } from '../boot-check/stage-assets.mjs';
import { launchBrowser, newPage } from '../e2e/lib/browser.mjs';
import { Guest } from '../e2e/lib/guest.mjs';
import { GDPR, windowTable } from '../e2e/lib/common.mjs';
import { childrenOfClass } from '../e2e/lib/dump.mjs';
import { MISSING_PLUGINS, WELCOME, closeWelcome, dismissProblems, noThanks, waitProjectOpen, waitStable } from '../e2e/lib/flow.mjs';
import cpu from '../e2e/scenarios/topbar/cpu-load-value.mjs';
import fps from '../e2e/scenarios/topbar/frame-rate-shows-value.mjs';

const appDir = path.resolve('app');
const bundle = path.resolve('lift/out-app/bundle');
const vite = await import(pathToFileURL(createRequire(path.join(appDir, 'package.json')).resolve('vite')).href);
const log = (event, data) => console.log(`topbar-3402 ${event} ${JSON.stringify(data)}`);
const PROBLEMS_TITLE = /Problems loading/;

// The steps of startProject (tools/e2e/lib/common.mjs), except that the windows are read before the Problems box is dismissed:
// startProject closes that box before it returns, so a check after it cannot see the error state.
async function openDefaultProject(guest) {
  const first = await waitStable(guest, 180000);
  if (first.state !== 'engine-idle') return { project: { opened: false, state: first.state, title: first.title, waitedMs: first.waitedMs }, before: await guest.windows() };
  const t = await windowTable(guest);
  if (childrenOfClass(t, [GDPR]).some((c) => c.vis)) await noThanks(guest);
  if (t.top.some((w) => w.cls === WELCOME)) await closeWelcome(guest);
  const end = await waitProjectOpen(guest, first.title, 120000);
  const before = await guest.windows();
  await dismissProblems(guest);
  return { project: { opened: end.opened, state: end.state, title: end.title, waitedMs: end.waitedMs }, before };
}

// Records the worker's idle reports, label replies and frame-rate sends. It only reads the messages; each one is passed on unchanged.
const observer = () => {
  const Base = window.Worker;
  const events = (window.__topbar3402 = []);
  window.Worker = class extends Base {
    constructor(...args) {
      super(...args);
      const post = this.postMessage.bind(this);
      this.postMessage = (message, ...rest) => {
        if (message?.cmd === 'frame-rate') events.push({ send: message.fps, at: performance.now() });
        return post(message, ...rest);
      };
      this.addEventListener('message', ({ data }) => {
        if (data?.t === 'idle' && data.view) events.push({ n: data.n, at: performance.now(), ...data.view });
        if (data?.t === 'frame-rate-label') events.push({ enabled: data.enabled, caption: data.caption, at: performance.now() });
      });
    }
  };
};

const browser = await launchBrowser();
let root;
let server;
try {
  root = fs.mkdtempSync(path.resolve('.tmp-3402-assets-'));
  const assets = path.join(root, 'assets');
  stageAssets({ rawDir: `${bundle}/raw/ss-Oz`, brDir: `${bundle}/br/ss-Oz`, assets, bundle: 'ss-Oz' });
  process.env.SS_ASSETS_DIR = assets;
  server = await vite.preview({ root: appDir, logLevel: 'silent', preview: { host: '127.0.0.1', port: 0, strictPort: true } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;

  // A fresh page (browser context) for one scenario: open the product, start the default project, then run the body.
  const withPage = async (name, body) => {
    const pg = await newPage(browser, { origin });
    try {
      await pg.page.addInitScript(observer);
      await pg.page.goto(origin, { waitUntil: 'load', timeout: 120_000 });
      const guest = new Guest(pg.page, pg.cdp, origin);
      const { project, before } = await openDefaultProject(guest);
      // `clean` needs both: no Problems box before it is dismissed, and a title that is not the Problems title.
      const problems = before.filter((w) => w.cls === MISSING_PLUGINS || PROBLEMS_TITLE.test(w.title)).map(({ cls, title }) => ({ cls, title }));
      Object.assign(project, { clean: problems.length === 0 && !PROBLEMS_TITLE.test(project.title ?? '') });
      log('project', { run: name, ...project, problems });
      log('windows', { run: name, when: 'before-dismiss', top: before.map(({ cls, title }) => ({ cls, title })) });
      const after = await guest.windows();
      log('windows', { run: name, when: 'after-dismiss', top: after.map(({ cls, title }) => ({ cls, title })) });
      return await body(guest, pg.page, project);
    } finally {
      for (const event of await pg.page.evaluate(() => window.__topbar3402 ?? []).catch(() => [])) log('report', { run: name, ...event });
      const lines = await pg.page.evaluate(() => window.__app?.engineLog() ?? []).catch(() => []);
      log('engine-log-probe', { run: name, lines: lines.length, matching: lines.filter((line) => /dcee30|6a2180|11fb7b5|FpsMeasurePaintBoxPaint|cpu_load_caption/i.test(line)).slice(0, 20) });
      await pg.context.close();
    }
  };

  const cpuRun = await withPage('cpu', async (guest, page, project) => {
    log('cpu-start', await page.evaluate(() => performance.now()));
    const result = await cpu.run({ guest });
    log('cpu-end', await page.evaluate(() => performance.now()));
    log('cpu-scenario', { ok: result.ok, state: result.engineState, notes: result.notes });
    return { project, ok: result.ok };
  });
  const fpsRun = await withPage('fps', async (guest, page, project) => {
    const result = await fps.run({ guest, page });
    log('fps-scenario', { ok: result.ok, state: result.engineState, notes: result.notes });
    return { project, ok: result.ok };
  });
  if (!cpuRun.project.opened || !cpuRun.project.clean || !cpuRun.ok || !fpsRun.project.opened || !fpsRun.project.clean || !fpsRun.ok) process.exitCode = 1;
} finally {
  await browser.close();
  await server?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
}
