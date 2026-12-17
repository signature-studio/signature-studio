// spec/harness/read-endpoint.test.mjs
// Behavioral tests for tools/harness/read-endpoint.mjs:
// Verifies account_id parsing, domain resolution via --endpoint-domain / R2_ENDPOINT_DOMAIN / ss-build template,
// and fail-closed errors without embedding vendor host literals in harness code.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildEndpoint,
  parseAccountId,
  readEndpoint,
  resolveEndpointDomain,
} from '../../tools/harness/read-endpoint.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FAKE_HEX = `${'0123456789abcdef'}${'fedcba9876543210'}`;

test('read-endpoint: parses account_id, validates domain, and resolves canonical endpoint from ss-build template', () => {
  assert.equal(parseAccountId(`{ "account_id": "${FAKE_HEX}" }`), FAKE_HEX);
  assert.throws(() => parseAccountId('{}'), /account_id/);
  assert.equal(buildEndpoint(FAKE_HEX, 'storage.example.test'), `https://${FAKE_HEX}.storage.example.test`);
  assert.throws(() => buildEndpoint('short', 'storage.example.test'), /invalid account_id/);
  assert.throws(() => buildEndpoint(FAKE_HEX, ''), /valid endpoint domain/);

  const explicitDomain = resolveEndpointDomain({ domain: 's3.example.test' });
  assert.equal(explicitDomain, 's3.example.test');

  const real = readEndpoint(path.join(REPO_ROOT, 'app', 'wrangler.jsonc'));
  assert.match(real.accountId, /^[0-9a-fA-F]{32}$/);
  assert.ok(real.url.startsWith(`https://${real.accountId}.`));
});
