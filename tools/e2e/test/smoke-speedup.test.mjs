// Focused checks for S-05 smoke-dpr1 zero-weakening speedup helpers (orderRowItems, optionsProbeOrder, Guest.inputCount,
// watchBeacon/beaconOf, pageFetchBatch, storedBodyProblemsAsync, closeNew, waitProjectOpen, pictureProbe/crispNow).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { registerHooks } from 'node:module';
import { EventEmitter } from 'node:events';
import { Guest } from '../lib/guest.mjs';
import { closeNew } from '../lib/common.mjs';
import { MISSING_PLUGINS, waitProjectOpen } from '../lib/flow.mjs';
import { crispNow, pictureHash, pictureProbe } from '../lib/page.mjs';
import { startProxy } from '../lib/proxy.mjs';
import { beaconOf, pageFetchBatch, PERF_PATH, sha256Hex, storedBodyProblems, storedBodyProblemsAsync, watchBeacon } from '../lib/delivery-tests.mjs';
import { optionsProbeOrder } from '../scenarios/smoke/plugin-manager-opens.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'playwright') {
      try {
        return nextResolve(specifier, context);
      } catch {
        return { shortCircuit: true, url: 'data:text/javascript,export const chromium = {};' };
      }
    }
    return nextResolve(specifier, context);
  },
});

test('orderRowItems runs page/beacon-* early and defers lazy-all + stored-copy-current before page reloads and fresh-nav probes', async () => {
  const { orderRowItems } = await import('../run.mjs');
  const mk = (id, extra = {}) => ({ sc: { id, kind: 'scenario', atStartup: false, ...extra }, repeat: extra.repeat ?? 1 });
  const ord = orderRowItems([
    mk('page/startup-sequence'),
    mk('delivery/lazy-all-sha256'),
    mk('delivery/stored-copy-current'),
    mk('delivery/access-valid-token'),
    mk('delivery/network-offline-after-start'),
    mk('opfs-file-open', { kind: 'legacy' }),
    mk('page/persist-reload-starts-again'),
    mk('delivery/lazy-all-in-engine', { repeat: 1 }),
    mk('delivery/lazy-all-in-engine', { repeat: 2 }),
    mk('page/beacon-periodic'),
    mk('page/canvas-fills-viewport'),
    mk('page/beacon-accepted'),
    mk('page/startup-fps-timeline'),
    mk('page/reload-picture-after'),
    mk('windows/start', { atStartup: true }),
  ]);
  assert.deepEqual(
    ord.map((x) => `${x.sc.id}#${x.repeat}`),
    [
      'windows/start#1',
      'opfs-file-open#1',
      'page/beacon-periodic#1',
      'page/beacon-accepted#1',
      'delivery/access-valid-token#1',
      'delivery/network-offline-after-start#1',
      'page/canvas-fills-viewport#1',
      'delivery/lazy-all-in-engine#1',
      'delivery/lazy-all-in-engine#2',
      'delivery/stored-copy-current#1',
      'delivery/lazy-all-sha256#1',
      'page/persist-reload-starts-again#1',
      'page/reload-picture-after#1',
      'page/startup-sequence#1',
      'page/startup-fps-timeline#1',
    ],
  );
});

test('optionsProbeOrder tries Manage plugins slots (#6, #30) first and covers 1..30 exactly once', () => {
  const order = optionsProbeOrder(30);
  assert.deepEqual(order.slice(0, 2), [6, 30]);
  assert.equal(order.length, 30);
  assert.deepEqual([...order].sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i + 1));
});

test('Guest.inputCount counts both Guest.send and direct cdp.send Input.* calls via one shared counter', async () => {
  const cdp = { async send() { return {}; } };
  const g1 = new Guest({}, cdp, 'http://127.0.0.1:1');
  const g2 = new Guest({}, cdp, 'http://127.0.0.1:1');
  assert.equal(g1.inputCount, 0);
  await g1.send('Page.captureScreenshot', {});
  await cdp.send('Runtime.evaluate', {});
  assert.equal(g1.inputCount, 0);
  await g1.send('Input.dispatchMouseEvent', { type: 'mouseMoved' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown' });
  assert.equal(g1.inputCount, 2);
  assert.equal(g2.inputCount, 2);
});

test('watchBeacon captures first-idle POST /__perf immediately and detaches listeners for beaconOf', async () => {
  const page = new EventEmitter();
  watchBeacon(page);
  assert.equal(page.listenerCount('request'), 1);
  assert.equal(page.listenerCount('response'), 1);

  const req = {
    url: () => `http://127.0.0.1:8787${PERF_PATH}`,
    method: () => 'POST',
    postData: () => '{"v":1,"reason":"first-idle"}',
    headers: () => ({ 'content-type': 'application/json' }),
  };
  const res = {
    url: () => `http://127.0.0.1:8787${PERF_PATH}`,
    request: () => req,
    status: () => 204,
    headers: () => ({ 'x-perf-stored': 'yes' }),
  };
  page.emit('request', req);
  page.emit('response', res);
  assert.equal(page.listenerCount('request'), 0, 'listeners must detach once captured');
  assert.equal(page.listenerCount('response'), 0, 'listeners must detach once captured');

  const t0 = Date.now();
  const got = await beaconOf(page, 5000);
  assert.ok(Date.now() - t0 < 200, 'beaconOf must resolve immediately from watchBeacon cache');
  assert.equal(got.text, '{"v":1,"reason":"first-idle"}');
  assert.equal(got.status, 204);
  assert.equal(got.stored, 'yes');

  // Timeout miss must NOT poison captures cache with { text: null, status: null }
  const p2 = new EventEmitter();
  const miss = await beaconOf(p2, 20);
  assert.equal(miss.text, null);
  assert.equal(miss.status, null);
  watchBeacon(p2);
  p2.emit('request', req);
  p2.emit('response', res);
  const hitAfterMiss = await beaconOf(p2, 100);
  assert.equal(hitAfterMiss.status, 204);
});

test('startProxy retries once on transient pre-header upstream socket reset and passes real HTTP statuses unchanged', async () => {
  let reqCount = 0;
  let real502Calls = 0;
  const upstream = http.createServer((req, res) => {
    if (req.url === '/__perf') {
      reqCount++;
      if (reqCount === 1) {
        req.socket.destroy();
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(204, { 'x-perf-stored': 'yes', 'x-body-len': String(Buffer.concat(chunks).length) });
        res.end();
      });
      return;
    }
    if (req.url === '/real-502') {
      real502Calls++;
      res.writeHead(502);
      res.end('upstream-502');
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = await startProxy({ origin, token: 'test-token' });
  const sendViaProxy = (method, urlPath, body = '') =>
    new Promise((resolve, reject) => {
      const buf = Buffer.from(body);
      const headers = buf.length > 0 ? { 'content-type': 'application/json', 'content-length': String(buf.length) } : {};
      const r = http.request({ host: '127.0.0.1', port: proxy.port, method, path: `${origin}${urlPath}`, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      });
      r.on('error', reject);
      if (buf.length > 0) r.write(buf);
      r.end();
    });
  try {
    const r1 = await sendViaProxy('POST', '/__perf', '{"v":1}');
    assert.equal(r1.status, 204);
    assert.equal(r1.headers['x-body-len'], '7');
    assert.equal(reqCount, 2, 'must retry buffered POST once after pre-header socket reset');

    const r2 = await sendViaProxy('GET', '/real-502');
    assert.equal(r2.status, 502);
    assert.equal(real502Calls, 1, 'real upstream HTTP 502 must NOT be retried');
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(() => r()));
  }
});

test('pageFetchBatch executes batched fetches in order with bounded concurrency', async () => {
  const urls = ['/a', '/b', '/c', '/d', '/e'];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts) => new Response('', { status: 200, headers: { 'x-url': u, 'x-method': opts.method } });
  try {
    const page = { evaluate: (fn, arg) => fn(arg) };
    const out = await pageFetchBatch(page, urls, 'HEAD', 3);
    assert.equal(out.length, urls.length);
    assert.deepEqual(out.map((r) => r.headers['x-url']), urls);
    assert.ok(out.every((r) => r.status === 200 && r.headers['x-method'] === 'HEAD'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('storedBodyProblemsAsync matches storedBodyProblems on valid and broken brotli objects', async () => {
  const body = Buffer.from('signature studio async brotli check\n'.repeat(200));
  const br = zlib.brotliCompressSync(body);
  const ref = { url: '/assets/ss-Oz/engine.0a1b2c3d4e5f.wasm', size: body.length, sha256: sha256Hex(body), encodedSize: br.length };
  const okRes = { status: 200, headers: { 'content-type': 'application/wasm', 'content-encoding': 'br', 'content-length': String(br.length) }, buf: br };
  assert.deepEqual(await storedBodyProblemsAsync(ref, okRes, br), storedBodyProblems(ref, okRes, br));
  const badShaRef = { ...ref, sha256: '0'.repeat(64) };
  assert.deepEqual(await storedBodyProblemsAsync(badShaRef, okRes, br), storedBodyProblems(badShaRef, okRes, br));
  const nonBr = { ...okRes, buf: body, headers: { ...okRes.headers, 'content-length': String(body.length) } };
  assert.deepEqual(await storedBodyProblemsAsync(ref, nonBr, body), storedBodyProblems(ref, nonBr, body));
});

test('closeNew re-reads before first Escape and avoids redundant trailing windows() poll', async () => {
  let winCalls = 0;
  let open = true;
  const guest = {
    async focusDesktop() {},
    async escape() { open = false; },
    async windows() {
      winCalls++;
      return open
        ? [{ lid: 1, cls: 'TFruityLoopsMainForm' }, { lid: 2, cls: 'TQuickPopupMenuWindow' }]
        : [{ lid: 1, cls: 'TFruityLoopsMainForm' }];
    },
  };
  const left = await closeNew(guest, new Set([1]));
  assert.deepEqual(left, []);
  assert.equal(winCalls, 2, 'should read once before Escape and once after Escape with no redundant trailing poll');
});

test('waitProjectOpen polls state() before settleMs and reads guest.windows() once at settle check', async () => {
  let winCalls = 0;
  let stateCalls = 0;
  const guest = {
    async state() {
      stateCalls++;
      return { state: 'engine-idle', title: 'FL Studio 2026' };
    },
    async windows() {
      winCalls++;
      return [{ lid: 2, cls: MISSING_PLUGINS, title: 'Problems loading the project' }];
    },
    async findWindow(pred) {
      return (await this.windows()).find(pred) ?? null;
    },
  };
  const opened = await waitProjectOpen(guest, 'Welcome', 2000, { settleMs: 25, quietMs: 200, pollMs: 5 });
  assert.equal(opened.opened, true);
  assert.ok(stateCalls >= 2, 'must poll state() both at entry and during the settle window');
  assert.equal(winCalls, 2, 'one entry Welcome check + one combined windows() check at settleMs');
});

test('pictureProbe uses readbackDesk(), preserves peek=true on non-WebGL fallback, and fails closed on WebGL readback errors', async () => {
  const evalInWindow = (appApi) => ({
    dumpRetries: 0,
    async ev(expr) {
      return new Function('window', 'atob', 'Uint8Array', 'crypto', `return (${expr});`)(
        { __app: appApi }, atob, Uint8Array, globalThis.crypto,
      );
    },
  });

  // 1. WebGL happy path: readbackDesk() directly (no deskDumpBase64 or deskDumpHash)
  let dumpBase64Calls = 0;
  let dumpHashCalls = 0;
  const glGuest = evalInWindow({
    async readbackDesk() { return { width: 3840, height: 2160, sha256: 'deadbeef' }; },
    async deskDumpBase64() { dumpBase64Calls++; throw new Error('must not call deskDumpBase64 on WebGL'); },
    async deskDumpHash() { dumpHashCalls++; throw new Error('must not call recomposing deskDumpHash'); },
  });
  const page = {
    async evaluate() {
      return {
        dpr: 1, inner: [3840, 2160],
        canvas: { w: 3840, h: 2160, left: 0, top: 0, cssW: 3840, cssH: 2160 },
        stage: { w: 3840, h: 2160, left: 0, top: 0 },
        guest: { w: 3840, h: 2160 },
        screen: { dpr: 1, scale: 1, room: { w: 3840, h: 2160 } },
        state: 'engine-idle', mode: 'gl', presents: 10,
      };
    },
  };
  assert.equal(await pictureHash(glGuest), 'deadbeef');
  const crisp = await crispNow(glGuest, page);
  assert.equal(crisp.ok, true);
  assert.deepEqual(crisp.c.picture, [3840, 2160]);
  assert.equal(dumpBase64Calls, 0);
  assert.equal(dumpHashCalls, 0);

  // 2. Non-WebGL fallback: only when readbackDesk says "not shown with WebGL", hashes deskDumpBase64(true) peek in-page (never deskDumpHash)
  const rawPixels = Buffer.from([10, 20, 30, 255, 40, 50, 60, 255]);
  let peekArg = null;
  const nonGlGuest = evalInWindow({
    async readbackDesk() { throw new Error('the desktop is not shown with WebGL'); },
    async deskDumpBase64(peek) {
      peekArg = peek;
      return { width: 2, height: 1, base64: rawPixels.toString('base64') };
    },
    async deskDumpHash() { throw new Error('must never call recomposing deskDumpHash'); },
  });
  const fallback = await pictureProbe(nonGlGuest);
  assert.equal(peekArg, true, 'non-WebGL fallback must strictly keep peek=true');
  assert.deepEqual(fallback, { width: 2, height: 1, sha256: sha256Hex(rawPixels) });

  // 3. Fail-closed: any other WebGL readback error (e.g. presenter stalled / no scene drawn) propagates instead of falling back
  const brokenGlGuest = evalInWindow({
    async readbackDesk() { throw new Error('no scene has been drawn yet'); },
    async deskDumpBase64() { throw new Error('must not mask WebGL readback failure'); },
    async deskDumpHash() { throw new Error('must not mask WebGL readback failure'); },
  });
  await assert.rejects(() => pictureProbe(brokenGlGuest), /no scene has been drawn yet/);
});
