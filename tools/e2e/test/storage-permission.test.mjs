// Regression tests for persistent-storage CDP permission grants in E2E helpers.
// Chromium CDP BrowserHandler::Disable() runs ResetPermissions() on detach, so detaching
// the CDP session before navigation wipes persistent-storage and stalls every scenario at
// the pre-boot storage gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { grantPersistentStorage } from '../lib/storage-permission.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'lib');

test('grantPersistentStorage: reuses live CDP session and never detaches it', async () => {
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

test('grantPersistentStorage: fails closed when CDP session is missing or lacks send()', async () => {
  await assert.rejects(() => grantPersistentStorage(null, 'ctx-1', 'http://127.0.0.1:4173'), /live CDP session/);
  await assert.rejects(() => grantPersistentStorage({}, 'ctx-1', 'http://127.0.0.1:4173'), /live CDP session/);
});

test('E2E browser/delivery/perf helpers never detach a CDP session after setting persistent-storage', () => {
  for (const name of ['storage-permission.mjs', 'browser.mjs', 'delivery-tests.mjs', 'perf.mjs']) {
    const src = fs.readFileSync(path.join(libDir, name), 'utf8');
    assert.equal(
      /(?:browserCdp|cdp)\.detach\s*\(/.test(src),
      false,
      `${name} must not detach the persistent CDP session (resets Chromium Browser.setPermission overrides)`,
    );
  }
});
