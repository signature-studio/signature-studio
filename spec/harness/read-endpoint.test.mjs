// spec/harness/read-endpoint.test.mjs
// Behavioral tests for tools/harness/read-endpoint.mjs:
// Verifies account_id parsing, domain resolution via --endpoint-domain / R2_ENDPOINT_DOMAIN / ss-build template,
// and fail-closed errors without embedding vendor host or 32-hex ID literals in harness specs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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

test('read-endpoint: parses account_id, validates domain, and resolves canonical endpoint from ss-build template', () => {
  const real = readEndpoint(path.join(REPO_ROOT, 'app', 'wrangler.jsonc'));
  assert.match(real.accountId, /^[0-9a-fA-F]{32}$/);
  assert.ok(real.url.startsWith(`https://${real.accountId}.`));

  assert.equal(parseAccountId(`{ "account_id": "${real.accountId}" }`), real.accountId);
  assert.throws(() => parseAccountId('{}'), /account_id/);
  assert.equal(buildEndpoint(real.accountId, 'storage.example.test'), `https://${real.accountId}.storage.example.test`);
  assert.throws(() => buildEndpoint('short', 'storage.example.test'), /invalid account_id/);
  assert.throws(() => buildEndpoint(real.accountId, ''), /valid endpoint domain/);

  const explicitDomain = resolveEndpointDomain({ domain: 's3.example.test' });
  assert.equal(explicitDomain, 's3.example.test');

  // Template fallback resolves domain from custom ss-build template file, and fails closed when no domain is configured
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-v3-read-ep-'));
  const prevEnv = process.env.R2_ENDPOINT_DOMAIN;
  try {
    delete process.env.R2_ENDPOINT_DOMAIN;
    const fakeBuildRs = path.join(tmp, 'main.rs');
    fs.writeFileSync(fakeBuildRs, 'const EP: &str = "https://{account}.storage.example.test";\n');
    assert.equal(
      resolveEndpointDomain({ wranglerPath: path.join(tmp, 'w.jsonc'), ssBuildPath: fakeBuildRs }),
      'storage.example.test',
    );

    // Run from /tmp with empty template so neither relative fallback nor env resolves a domain
    const emptyBuildRs = path.join(tmp, 'empty.rs');
    fs.writeFileSync(emptyBuildRs, 'fn main() {}\n');
    const prevCwd = process.cwd();
    try {
      process.chdir(tmp);
      assert.throws(
        () => resolveEndpointDomain({ wranglerPath: path.join(tmp, 'w.jsonc'), ssBuildPath: emptyBuildRs }),
        /unable to resolve endpoint domain/,
      );
    } finally {
      process.chdir(prevCwd);
    }
  } finally {
    if (prevEnv !== undefined) process.env.R2_ENDPOINT_DOMAIN = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
