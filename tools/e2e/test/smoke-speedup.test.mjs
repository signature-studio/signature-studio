// Focused checks for S-05 smoke-dpr1 zero-weakening speedup helpers (orderRowItems, optionsProbeOrder, Guest.inputCount,
// watchBeacon/beaconOf, pageFetchBatch, storedBodyProblemsAsync, closeNew initial snapshot, pictureProbe/crispNow).
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { registerHooks } from 'node:module';
import { EventEmitter } from 'node:events';
import { Guest } from '../lib/guest.mjs';
import { closeNew } from '../lib/common.mjs';
import { crispNow, pictureHash } from '../lib/page.mjs';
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

test('orderRowItems defers lazy-all checks before page reloads and fresh-navigation probes while preserving repeats', async () => {
  const { orderRowItems } = await import('../run.mjs');
  const mk = (id, extra = {}) => ({ sc: { id, kind: 'scenario', atStartup: false, ...extra }, repeat: extra.repeat ?? 1 });
  const ord = orderRowItems([
    mk('page/startup-sequence'),
    mk('delivery/lazy-all-sha256'),
    mk('delivery/access-valid-token'),
    mk('opfs-file-open', { kind: 'legacy' }),
    mk('page/persist-reload-starts-again'),
    mk('delivery/lazy-all-in-engine', { repeat: 1 }),
    mk('delivery/lazy-all-in-engine', { repeat: 2 }),
    mk('page/canvas-fills-viewport'),
    mk('page/startup-fps-timeline'),
    mk('page/reload-picture-after'),
    mk('windows/start', { atStartup: true }),
  ]);
  assert.deepEqual(
    ord.map((x) => `${x.sc.id}#${x.repeat}`),
    [
      'windows/start#1',
      'opfs-file-open#1',
      'delivery/access-valid-token#1',
      'page/canvas-fills-viewport#1',
      'delivery/lazy-all-in-engine#1',
      'delivery/lazy-all-in-engine#2',
      'delivery/lazy-all-sha256#1',
      'page/persist-reload-starts-again#1',
      'page/reload-picture-after#1',
      'page/startup-sequence#1',
      'page/startup-fps-timeline#1',
    ],
  );
});

test('optionsProbeOrder tries Manage plugins (#6) first and covers 1..30 exactly once', () => {
  const order = optionsProbeOrder(30, 6);
  assert.equal(order[0], 6);
  assert.equal(order.length, 30);
  assert.deepEqual([...order].sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i + 1));
});

test('Guest.inputCount increments only for Input.* CDP events', async () => {
  const cdp = { async send() { return {}; } };
  const g = new Guest({}, cdp, 'http://127.0.0.1:1');
  assert.equal(g.inputCount, 0);
  await g.send('Page.captureScreenshot', {});
  assert.equal(g.inputCount, 0);
  await g.send('Input.dispatchMouseEvent', { type: 'mouseMoved' });
  await g.send('Input.dispatchKeyEvent', { type: 'rawKeyDown' });
  assert.equal(g.inputCount, 2);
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

test('closeNew reuses initial window snapshot and avoids redundant trailing windows() poll', async () => {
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
  const left = await closeNew(guest, new Set([1]), { initial: { pops: [{ lid: 2, cls: 'TQuickPopupMenuWindow' }], others: [] } });
  assert.deepEqual(left, []);
  assert.equal(winCalls, 1, 'should poll windows() once after Escape and stop immediately when 0 new windows remain');
});

test('pictureHash and crispNow use in-browser pictureProbe without 44 MB deskDumpBase64 transfer', async () => {
  const calls = [];
  const guest = {
    dumpRetries: 0,
    async ev(expr) {
      calls.push(expr);
      assert.ok(!expr.includes('deskDumpBase64'), 'must not call deskDumpBase64');
      assert.ok(expr.includes('readbackDesk') && expr.includes('deskDumpHash'));
      return { width: 3840, height: 2160, sha256: 'deadbeef' };
    },
  };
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
  assert.equal(await pictureHash(guest), 'deadbeef');
  const crisp = await crispNow(guest, page);
  assert.equal(crisp.ok, true);
  assert.deepEqual(crisp.c.picture, [3840, 2160]);
  assert.equal(calls.length, 2);
});
