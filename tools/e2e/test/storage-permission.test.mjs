// Regression tests for persistent-storage CDP permission grants in E2E helpers.
// Chromium CDP BrowserHandler::Disable() runs ResetPermissions() on detach, so a
// temporary browser CDP session that detaches before navigation wipes persistent-storage
// and stalls every scenario at the pre-boot storage gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { grantPersistentStorage } from '../lib/storage-permission.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'lib');

test('grantPersistentStorage: reuses direct browserCdp session and never detaches it', async () => {
  const calls = [];
  let detached = 0;
  const cdp = {
    async send(method, params) {
      calls.push({ method, params });
    },
    async detach() {
      detached++;
    },
  };
  await grantPersistentStorage(cdp, 'ctx-1', 'http://127.0.0.1:4173');
  assert.equal(detached, 0);
  assert.deepEqual(calls, [
    {
      method: 'Browser.setPermission',
      params: {
        permission: { name: 'persistent-storage' },
        setting: 'granted',
        origin: 'http://127.0.0.1:4173',
        browserContextId: 'ctx-1',
      },
    },
  ]);
});

test('grantPersistentStorage: caches one persistent browser CDP session per browser without detaching', async () => {
  const calls = [];
  let created = 0;
  let detached = 0;
  const listeners = new Map();
  const browser = {
    once(ev, fn) {
      listeners.set(ev, fn);
    },
    async newBrowserCDPSession() {
      created++;
      return {
        async send(method, params) {
          calls.push({ method, params });
        },
        async detach() {
          detached++;
        },
      };
    },
  };

  await grantPersistentStorage(browser, 'ctx-a', 'http://127.0.0.1:4173');
  await grantPersistentStorage(browser, 'ctx-b', 'http://127.0.0.1:4174');
  assert.equal(created, 1);
  assert.equal(detached, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.browserContextId, 'ctx-a');
  assert.equal(calls[1].params.browserContextId, 'ctx-b');

  // Disconnecting clears the cached session so a subsequent browser reconnect would not reuse a dead handle.
  listeners.get('disconnected')?.();
  await grantPersistentStorage(browser, 'ctx-c', 'http://127.0.0.1:4175');
  assert.equal(created, 2);
  assert.equal(detached, 0);
});

test('grantPersistentStorage: evicts failed session promise so retries succeed', async () => {
  let attempt = 0;
  const browser = {
    async newBrowserCDPSession() {
      attempt++;
      if (attempt === 1) throw new Error('transient CDP error');
      return {
        async send() {},
        async detach() {
          throw new Error('must not detach');
        },
      };
    },
  };
  await assert.rejects(() => grantPersistentStorage(browser, 'ctx-1', 'http://127.0.0.1:4173'), /transient CDP error/);
  await grantPersistentStorage(browser, 'ctx-1', 'http://127.0.0.1:4173');
  assert.equal(attempt, 2);
});

test('E2E browser/delivery/perf helpers never detach a browser CDP session after setting persistent-storage', () => {
  for (const name of ['storage-permission.mjs', 'browser.mjs', 'delivery-tests.mjs', 'perf.mjs']) {
    const src = fs.readFileSync(path.join(libDir, name), 'utf8');
    assert.equal(
      /browserCdp\.detach\s*\(/.test(src),
      false,
      `${name} must not call browserCdp.detach() (resets Chromium Browser.setPermission overrides)`,
    );
  }
});
