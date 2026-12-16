// Deterministic offline unit tests for disk-backed persistent Chromium contexts (OTR OPFS quota fix),
// throwaway profile directory lifecycle/cleanup, LazyFileError diagnostics, and perf-gate profile-scoped memory sampling.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { browserArgs, createProfileDir, launchBrowser, newPage } from '../lib/browser.mjs';
import { ownPage } from '../lib/delivery-tests.mjs';
import { startupOnce } from '../lib/perf.mjs';
import { formatLazyFailureDiagnostics, hasLazyFileError } from '../run.mjs';
import { matchesProfileRoot, startMemorySampler } from '../../perf-gate/run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');

/** Builds a deterministic mock Playwright chromium object that records launchPersistentContext calls. */
function makeMockChromium({
  initialPages = 1,
  failLaunch = null,
  failNewCdp = null,
  failGrant = null,
  failClose = null,
  pageEval = null,
  url = 'http://127.0.0.1:4173/',
} = {}) {
  const launches = [];
  const cdpCalls = [];
  let ctxSeq = 0;

  const chromium = {
    async launchPersistentContext(profileDir, options) {
      launches.push({ profileDir, options });
      if (failLaunch) throw failLaunch;
      const id = `ctx-${++ctxSeq}`;
      const emitter = new EventEmitter();
      let newPageCalls = 0;
      let closeCalls = 0;
      let cdpDetached = 0;

      const makePage = () => {
        const pe = new EventEmitter();
        pe.url = () => url;
        pe.context = () => context;
        pe.goto = async () => {};
        pe.evaluate = async (expr) => (pageEval ? pageEval(expr, context) : null);
        return pe;
      };

      const pages = Array.from({ length: initialPages }, () => makePage());
      const context = Object.assign(emitter, {
        pages: () => pages,
        async newPage() {
          newPageCalls++;
          const p = makePage();
          pages.push(p);
          return p;
        },
        // Match Playwright's documented BrowserContext.browser() === null for launchPersistentContext().
        browser: () => null,
        async newCDPSession() {
          if (failNewCdp) throw failNewCdp;
          return {
            async send(method, params) {
              cdpCalls.push({ id, method, params });
              if (method === 'Target.getTargetInfo') return { targetInfo: { browserContextId: id } };
              if (failGrant && method === 'Browser.setPermission') throw failGrant;
              return {};
            },
            async detach() {
              cdpDetached++;
            },
          };
        },
        async close() {
          closeCalls++;
          emitter.emit('close');
          if (failClose) throw failClose;
        },
        _stats: () => ({ id, newPageCalls, closeCalls, cdpDetached }),
      });
      // Simulate Chromium writing an OPFS file inside the profile directory.
      fs.mkdirSync(path.join(profileDir, 'Default', 'File System'), { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'Default', 'File System', 'probe.bin'), 'opfs-data');
      return context;
    },
    launch() {
      throw new Error('OTR chromium.launch() must never be called');
    },
  };
  return { chromium, launches, cdpCalls };
}

test('zero OTR browser.newContext() calls remain across E2E & perf-gate helpers and browser.mjs uses launchPersistentContext', () => {
  const files = [
    'tools/e2e/lib/browser.mjs',
    'tools/e2e/lib/delivery-tests.mjs',
    'tools/e2e/lib/perf.mjs',
    'tools/e2e/run.mjs',
    'tools/e2e/inventory.mjs',
    'tools/perf-gate/run.mjs',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(repo, rel), 'utf8');
    assert.equal(/\.newContext\s*\(/.test(src), false, `${rel} must not call browser.newContext() (OTR RAM-capped OPFS)`);
  }
  const browserSrc = fs.readFileSync(path.join(repo, 'tools/e2e/lib/browser.mjs'), 'utf8');
  assert.match(browserSrc, /\blaunchPersistentContext\s*\(/, 'browser.mjs must launch disk-backed persistent contexts');
  assert.equal(/\bchromium\.launch\s*\(/.test(browserSrc), false, 'browser.mjs must not launch OTR chromium.launch()');
});

test('createProfileDir: always creates in-repo .tmp-e2e-profile-* directory (never outside repo or os.tmpdir())', (t) => {
  const sandbox = fs.mkdtempSync(path.join(repo, '.tmp-browser-test-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const profileDir = createProfileDir(sandbox);
  assert.equal(path.dirname(profileDir), sandbox);
  assert.match(path.basename(profileDir), /^\.tmp-e2e-profile-/);
  assert.equal(fs.existsSync(profileDir), true);
  assert.notEqual(path.dirname(profileDir), os.tmpdir());
});

test('run.mjs runFreshPage never references shared-page handle sh', () => {
  const runSrc = fs.readFileSync(path.join(repo, 'tools/e2e/run.mjs'), 'utf8');
  const start = runSrc.indexOf('async function runFreshPage(');
  const end = runSrc.indexOf('async function openShared(', start);
  assert.ok(start > 0 && end > start, 'runFreshPage body must exist');
  const freshBody = runSrc.slice(start, end);
  assert.equal(/\bsh\./.test(freshBody), false, 'runFreshPage must only reference pg, never undeclared sh');
});

test('newPage: launches persistent context with preserved options, reuses pages()[0], grants persistent-storage, and deletes profileDir on close', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(repo, '.tmp-browser-test-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const mock = makeMockChromium({ initialPages: 1 });
  const browser = await launchBrowser('begin', 41234, { chromium: mock.chromium, repoDir: sandbox });
  const pg = await newPage(browser, {
    cssWidth: 1920,
    cssHeight: 1080,
    dpr: 2,
    origin: 'http://127.0.0.1:4173',
    token: 'jwt-abc',
    acceptDownloads: true,
    permissions: ['clipboard-read'],
    bypassCSP: true,
    extraHTTPHeaders: { 'X-Custom': '1' },
  });

  assert.equal(mock.launches.length, 1);
  const { profileDir, options } = mock.launches[0];
  assert.equal(pg.profileDir, profileDir);
  assert.equal(path.dirname(profileDir), sandbox);
  assert.equal(fs.existsSync(profileDir), true);
  assert.equal(options.headless, true);
  assert.deepEqual(options.viewport, { width: 1920, height: 1080 });
  assert.deepEqual(options.screen, { width: 1920, height: 1080 });
  assert.equal(options.deviceScaleFactor, 2);
  assert.deepEqual(options.extraHTTPHeaders, { 'X-Custom': '1', 'Cf-Access-Jwt-Assertion': 'jwt-abc' });
  assert.equal(options.acceptDownloads, true);
  assert.deepEqual(options.permissions, ['clipboard-read']);
  assert.equal(options.bypassCSP, true);
  assert.deepEqual(options.args, browserArgs('begin', 41234));

  // Reused initial blank tab (no orphaned tab created) and granted persistent-storage via persistent CDP session (context.browser() === null).
  assert.equal(pg.context._stats().newPageCalls, 0);
  assert.equal(pg.context._stats().cdpDetached, 0);
  assert.equal(pg.context.browser(), null);
  assert.equal(pg.browserCdp, pg.cdp);
  assert.equal(pg.browserContextId, 'ctx-1');
  const permCalls = mock.cdpCalls.filter((c) => c.method === 'Browser.setPermission');
  assert.equal(permCalls.length, 1);
  assert.equal(permCalls[0].params.origin, 'http://127.0.0.1:4173');
  assert.equal(permCalls[0].params.browserContextId, 'ctx-1');

  // Closing context unconditionally deletes the throwaway profileDir (and is idempotent).
  await pg.context.close();
  assert.equal(fs.existsSync(profileDir), false);
  await pg.context.close();
  assert.equal(pg.context._stats().closeCalls, 1);

  // When launchPersistentContext opens with 0 initial pages, newPage() creates one cleanly.
  const emptyMock = makeMockChromium({ initialPages: 0 });
  const emptyBrowser = await launchBrowser('raf', undefined, { chromium: emptyMock.chromium, repoDir: sandbox });
  const pg2 = await newPage(emptyBrowser, { cssWidth: 3840, cssHeight: 2160, dpr: 1, origin: 'http://127.0.0.1:4173' });
  assert.equal(pg2.context._stats().newPageCalls, 1);
  assert.equal(emptyMock.launches[0].options.args.some((a) => a.startsWith('--proxy-server=')), false);
  await emptyBrowser.close();
  assert.equal(fs.existsSync(pg2.profileDir), false, 'browser.close() must close open contexts and remove profileDir');
});

test('newPage: unconditionally removes throwaway profileDir on launch error, setup error, and context.close() error', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(repo, '.tmp-browser-test-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  // 1. launchPersistentContext throws -> directory cleaned up
  const m1 = makeMockChromium({ failLaunch: new Error('launch failed') });
  const b1 = await launchBrowser('raf', 41001, { chromium: m1.chromium, repoDir: sandbox });
  await assert.rejects(() => newPage(b1, { cssWidth: 1920, cssHeight: 1080, dpr: 1, origin: 'http://127.0.0.1:4173' }), /launch failed/);
  assert.equal(fs.existsSync(m1.launches[0].profileDir), false);

  // 2. grantPersistentStorage throws after context opened -> context closed AND profileDir removed
  const m2 = makeMockChromium({ failGrant: new Error('permission denied') });
  const b2 = await launchBrowser('raf', 41002, { chromium: m2.chromium, repoDir: sandbox });
  await assert.rejects(() => newPage(b2, { cssWidth: 1920, cssHeight: 1080, dpr: 1, origin: 'http://127.0.0.1:4173' }), /permission denied/);
  assert.equal(fs.existsSync(m2.launches[0].profileDir), false);

  // 3. newCDPSession throws after context opened -> context closed AND profileDir removed
  const mCdp = makeMockChromium({ failNewCdp: new Error('cdp attach failed') });
  const bCdp = await launchBrowser('raf', 41004, { chromium: mCdp.chromium, repoDir: sandbox });
  await assert.rejects(
    () => newPage(bCdp, { cssWidth: 1920, cssHeight: 1080, dpr: 1, origin: 'http://127.0.0.1:4173' }),
    /cdp attach failed/,
  );
  assert.equal(fs.existsSync(mCdp.launches[0].profileDir), false);

  // 4. context.close() itself rejects -> profileDir STILL removed in finally
  const m3 = makeMockChromium({ failClose: new Error('target already closed') });
  const b3 = await launchBrowser('raf', 41003, { chromium: m3.chromium, repoDir: sandbox });
  const pg3 = await newPage(b3, { cssWidth: 1920, cssHeight: 1080, dpr: 1, origin: 'http://127.0.0.1:4173' });
  await assert.rejects(() => pg3.context.close(), /target already closed/);
  assert.equal(fs.existsSync(pg3.profileDir), false);

  // 5. Unexpected crash/disconnect emits 'close' without calling context.close() -> profileDir STILL removed
  const m4 = makeMockChromium({ initialPages: 1 });
  const b4 = await launchBrowser('raf', 41005, { chromium: m4.chromium, repoDir: sandbox });
  const pg4 = await newPage(b4, { cssWidth: 1920, cssHeight: 1080, dpr: 1, origin: 'http://127.0.0.1:4173' });
  assert.equal(fs.existsSync(pg4.profileDir), true);
  pg4.context.emit('close');
  assert.equal(fs.existsSync(pg4.profileDir), false);
  assert.equal(b4.openContexts.size, 0);
  assert.equal(b4.profileDirs.size, 0);

  // 6. Transient rmSync failure on unexpected 'close' keeps profileDir tracked so browser.close() retries and deletes it
  let rmAttempts = 0;
  const m5 = makeMockChromium({ initialPages: 1 });
  const b5 = await launchBrowser('raf', 41006, {
    chromium: m5.chromium,
    repoDir: sandbox,
    rmDir: (dir) => {
      rmAttempts++;
      if (rmAttempts === 1) throw new Error('EBUSY');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  });
  const pg5 = await newPage(b5, { cssWidth: 1920, cssHeight: 1080, dpr: 1, origin: 'http://127.0.0.1:4173' });
  pg5.context.emit('close');
  assert.equal(fs.existsSync(pg5.profileDir), true, 'still present after transient EBUSY');
  assert.equal(b5.profileDirs.has(pg5.profileDir), true, 'still tracked for retry');
  await b5.close();
  assert.equal(fs.existsSync(pg5.profileDir), false, 'browser.close() retried and deleted profileDir');
  assert.equal(b5.profileDirs.size, 0);
});

test('delivery-tests.mjs ownPage & perf.mjs startupOnce: inherit persistent launcher, avoid OTR newContext, and clean up profileDirs', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(repo, '.tmp-browser-test-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const mock = makeMockChromium({
    initialPages: 1,
    url: 'http://127.0.0.1:4173/',
    pageEval: () => ({ state: 'engine-idle', idle: 1200, origin: Date.now() - 1500, error: null }),
  });
  const launcher = await launchBrowser('raf', 45555, { chromium: mock.chromium, repoDir: sandbox });
  const parentPg = await newPage(launcher, { cssWidth: 3840, cssHeight: 2160, dpr: 1, origin: 'http://127.0.0.1:4173', token: 'tok-parent' });

  // delivery-tests.mjs ownPage(page, { viewport }) opens its own persistent context inheriting proxyPort 45555
  const fp = await ownPage(parentPg.page, { viewport: { width: 1920, height: 1080 } });
  assert.equal(mock.launches.length, 2);
  const ownProfile = mock.launches[1].profileDir;
  assert.ok(mock.launches[1].options.args.includes('--proxy-server=http://127.0.0.1:45555'));
  assert.equal(fs.existsSync(ownProfile), true);
  await fp.close();
  assert.equal(fs.existsSync(ownProfile), false);

  // perf.mjs startupOnce(context, ...) works when context.browser() === null and cleans up profileDir in finally
  const res = await startupOnce(parentPg.context, 'http://127.0.0.1:4173', { width: 1920, height: 1080 }, 2);
  assert.equal(res.state, 'engine-idle');
  assert.equal(res.error, null);
  assert.equal(mock.launches.length, 3);
  assert.equal(mock.launches[2].options.deviceScaleFactor, 2);
  assert.ok(mock.launches[2].options.args.includes('--proxy-server=http://127.0.0.1:45555'));
  assert.equal(fs.existsSync(mock.launches[2].profileDir), false);

  await parentPg.context.close();
  assert.equal(fs.existsSync(parentPg.profileDir), false);
});

test('LazyFileError diagnostics: detects LazyFileError and formats capped failed window.__app.lazy & pageLog lines cleanly', () => {
  assert.equal(hasLazyFileError({ engineStopReason: 'trap code -1: LazyFileError: fruity_delay_bank.wasm: the download failed (other)' }), true);
  assert.equal(hasLazyFileError({ engineStop: { report: ['foo', 'LazyFileError: ilsvg_x64.wasm: the download failed'] } }), true);
  assert.equal(hasLazyFileError({ failLog: ['[err] LazyFileError: x.wasm'] }), true);
  assert.equal(hasLazyFileError({ error: 'timeout 20000 ms', engineStopReason: 'SIGABRT', failLog: ['all good'] }), false);

  const lazy = [
    { name: 'ok.dll', ok: true, message: null },
    { name: 'effects.fruity-delay-bank.wasm', ok: false, message: 'QuotaExceededError: storage quota exceeded\nline2' },
    { path: 'effects/eq.wasm', ok: false, error: 'QuotaExceededError: write failed' },
    { name: 'third.wasm', ok: false, reason: 'network reset' },
  ];
  const pageLog = [
    '[info] lazy file ok.dll is here',
    '[error] lazy file effects.fruity-delay-bank.wasm failed: QuotaExceededError: An attempt was made to add something to storage that exceeded the quota.',
    '[error] lazy file eq.wasm failed: QuotaExceededError: write failed',
    '[error] lazy file third.wasm failed: network reset',
  ];

  const lines = formatLazyFailureDiagnostics({ lazy, pageLog }, { maxLazy: 2, maxPageLog: 2 });
  assert.deepEqual(lines, [
    'lazy-failed: 3 failed lazy asset(s) (showing first 2)',
    'lazy-failed: effects.fruity-delay-bank.wasm: QuotaExceededError: storage quota exceeded line2',
    'lazy-failed: effects/eq.wasm: QuotaExceededError: write failed',
    'page-log: 3 matching line(s) (showing last 2)',
    'page-log: [error] lazy file eq.wasm failed: QuotaExceededError: write failed',
    'page-log: [error] lazy file third.wasm failed: network reset',
  ]);
  assert.deepEqual(formatLazyFailureDiagnostics({ lazy: [{ name: 'a.wasm', ok: true, message: null }], pageLog: ['[info] boot ok'] }), []);
});

test('perf-gate memory sampler: matchesProfileRoot scopes strictly to --user-data-dir=<profileDir> and tracks peaks across persistent contexts', async () => {
  const dir = '/tmp/runner/.tmp-e2e-profile-abc123';
  const spaceCmd = `/usr/bin/chrome-headless-shell --headless --user-data-dir=${dir} --remote-debugging-pipe about:blank`;
  const nulCmd = `/usr/bin/chrome-headless-shell\0--headless\0--user-data-dir=${dir}\0--remote-debugging-pipe\0about:blank`;
  const siblingCmd = `/usr/bin/chrome-headless-shell --headless --user-data-dir=${dir}999 --remote-debugging-pipe about:blank`;
  const rendererCmd = `/usr/bin/chrome-headless-shell --type=renderer --user-data-dir=${dir} --remote-debugging-pipe`;
  const otherBrowser = `/usr/bin/chrome-headless-shell --headless --user-data-dir=/other/profile --remote-debugging-pipe`;

  assert.equal(matchesProfileRoot(spaceCmd, dir), true);
  assert.equal(matchesProfileRoot(nulCmd, dir), true);
  assert.equal(matchesProfileRoot(siblingCmd, dir), false, 'prefix sibling profileDir must not match');
  assert.equal(matchesProfileRoot(rendererCmd, dir), false, 'child --type=renderer must not match');
  assert.equal(matchesProfileRoot(otherBrowser, dir), false, 'unrelated host browser profile must not match');
  assert.equal(matchesProfileRoot(spaceCmd, ''), false, 'empty profileDir must fail closed');

  const rssByPid = new Map([[1001, 1450], [1002, 2210]]);
  const pidByDir = new Map([['/p/1', 1001], ['/p/2', 1002]]);
  const makeCdp = (ctxId, workerCount) => ({
    async send(method) {
      assert.equal(method, 'Target.getTargets');
      return {
        targetInfos: Array.from({ length: workerCount }, () => ({
          type: 'worker',
          browserContextId: ctxId,
          url: 'http://127.0.0.1:8787/static/pthread-worker-abc.js',
          title: '',
        })),
      };
    },
  });

  const mem = startMemorySampler({
    findRootPid: (d) => pidByDir.get(d) ?? null,
    readRssMb: (pid) => rssByPid.get(pid) ?? null,
    intervalMs: 10000,
  });
  mem.setContext('ctx-1', makeCdp('ctx-1', 2), '/p/1');
  await new Promise((r) => setTimeout(r, 10));
  mem.clearContext();
  mem.setContext('ctx-2', makeCdp('ctx-2', 4), '/p/2');
  await new Promise((r) => setTimeout(r, 10));
  mem.clearContext();
  const peak = await mem.stop();
  assert.deepEqual(peak, { rssMb: 2210, osWorkerCount: 4 });
});
