// Permanent L-140 / L-020 mechanism guard:
// pm-work/project-bridge MUST have ZERO Durable Objects and ZERO Cloudflare bindings except KILL_SWITCH_KV.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Stub bare "cf/config" imports so this guard executes in clean checkouts without pm-work/project-bridge/node_modules.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cf/config') {
      return { url: 'cf-shim://cf-config', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cf-shim://cf-config') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const defineConfig = (cfg) => cfg;
          export const bindings = new Proxy({}, {
            get(_target, prop) {
              return (opts = {}) => ({ type: String(prop), ...opts });
            },
          });
          export const exports = new Proxy({}, {
            get(_target, prop) {
              return (opts = {}) => ({
                type: prop === 'durableObject' ? 'durable-object' : String(prop),
                ...opts,
              });
            },
          });
          export const triggers = {
            scheduled: (opts = {}) => ({ type: 'scheduled', ...opts }),
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const BRIDGE_DIR = path.join(REPO, 'pm-work', 'project-bridge');
const BRIDGE_SRC_DIR = path.join(BRIDGE_DIR, 'src');
const CONFIG_PATH = path.join(BRIDGE_DIR, 'cloudflare.config.ts');

const FORBIDDEN_PATTERNS = [
  { name: 'BRIDGE_STATE_DO', re: /\bBRIDGE_STATE_DO\b/ },
  { name: 'BRIDGE_STATE_KV', re: /\bBRIDGE_STATE_KV\b/ },
  { name: 'BridgeStateDO', re: /\bBridgeStateDO\b/ },
  { name: 'DurableObject', re: /\bDurableObject(?:Namespace|Stub|State|Storage)?\b/ },
  { name: 'durableObject config helper', re: /\bdurableObject\b/ },
  { name: 'durable-object type', re: /['"]durable-object['"]/ },
  { name: 'BRIDGE_INTERNAL_SECRET', re: /\bBRIDGE_INTERNAL_SECRET\b/ },
  { name: 'shadow KV client_error_fp prefix', re: /\bclient_error_fp\b/ },
  { name: 'shadow KV client_error_window prefix', re: /\bclient_error_window\b/ },
  { name: '/internal/seed route', re: /\/internal\/seed\b/ },
  { name: '/internal/report route', re: /\/internal\/report\b/ },
  { name: '/internal/do route', re: /\/internal\/do\b/ },
];

const walkFiles = (dir) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
};

describe('L-140 permanent binding & zero-DO guard (pm-work/project-bridge)', () => {
  it('cloudflare.config.ts declares strictly KILL_SWITCH_KV in env and zero Durable Objects in exports/env', async () => {
    const mod = await import(pathToFileURL(CONFIG_PATH).href);
    const cfg = mod.default;
    assert.ok(cfg && typeof cfg === 'object' && cfg.worker, 'cloudflare.config.ts must default-export worker config');

    const envKeys = Object.keys(cfg.worker.env ?? {});
    assert.deepEqual(
      envKeys,
      ['KILL_SWITCH_KV'],
      `L-140 violation: project-bridge env MUST contain strictly ["KILL_SWITCH_KV"], got ${JSON.stringify(envKeys)}`,
    );
    assert.equal(cfg.worker.env.KILL_SWITCH_KV?.type, 'kv');

    const exportEntries = Object.entries(cfg.worker.exports ?? {});
    for (const [name, exp] of exportEntries) {
      assert.notEqual(
        exp?.type,
        'durable-object',
        `L-140 violation: Durable Object export "${name}" is strictly forbidden`,
      );
    }
    assert.deepEqual(
      Object.keys(cfg.worker.exports ?? {}),
      ['ClientErrorBridge'],
      'only the L-129 ClientErrorBridge WorkerEntrypoint RPC may remain in exports',
    );
    assert.equal(cfg.worker.exports.ClientErrorBridge?.type, 'worker');
  });

  it('pm-work/project-bridge/src and cloudflare.config.ts contain zero DO, shadow KV, or /internal/seed references', () => {
    assert.equal(fs.existsSync(path.join(BRIDGE_SRC_DIR, 'issue-do.ts')), false, 'issue-do.ts must stay deleted');
    assert.equal(
      fs.existsSync(path.join(BRIDGE_SRC_DIR, 'state-machine.ts')),
      false,
      'state-machine.ts must stay deleted',
    );
    assert.equal(fs.existsSync(path.join(HERE, 'issue-do.test.mjs')), false, 'issue-do.test.mjs must stay deleted');

    const files = [CONFIG_PATH, ...walkFiles(BRIDGE_SRC_DIR)];
    assert.ok(files.length > 1, 'expected bridge source files');
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO, file);
      for (const { name, re } of FORBIDDEN_PATTERNS) {
        assert.equal(re.test(text), false, `L-140 violation: forbidden ${name} found in ${rel}`);
      }
    }
  });
});
