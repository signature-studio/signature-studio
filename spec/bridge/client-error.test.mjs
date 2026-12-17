import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS } from '../../pm-work/project-bridge/src/config.ts';
import { clearTokenCache } from '../../pm-work/project-bridge/src/github.ts';
import { createMemoryKv, installCloudflareShim } from './_helpers.mjs';

installCloudflareShim();
const {
  ClientErrorBridge,
  computeClientErrorFingerprint,
  handleClientErrorReport,
  parseClientErrorVerdict,
  sanitizeClientErrorPayload,
  syncClosedClientErrorToKv,
  updateClientErrorStatsBlock,
} = await import('../../pm-work/project-bridge/src/client-error.ts');

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const basePayload = (overrides = {}) => ({
  v: 1,
  kind: 'engine-trap',
  message: 'unreachable executed at 0x1234abcd',
  where: 'wasm',
  stage: 'boot',
  stack: ['at run (https://app.example.com/assets/main-Ab12Cd34.js:12:34)'],
  engineStop: {
    lastEngine: 'ss_load',
    stopLine: 'stop at 0xdeadbeef',
    abortKind: 'trap',
    memoryBytes: 1024,
  },
  plugin: 'Sytrus',
  bundle: { version: '2026.12.17-1', sha: 'abcdef1234567' },
  browser: { name: 'Chrome', version: '131', os: 'Linux', arch: 'x64', mobile: false },
  capabilities: { webgl2: true, sharedArrayBuffer: true },
  pagePath: '/studio/session/123456789',
  pageMs: 4200,
  ...overrides,
});

const withMockFetch = async (handler, fn) => {
  const prev = globalThis.fetch;
  globalThis.fetch = handler;
  clearTokenCache();
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
    clearTokenCache();
  }
};

describe('client-error.ts (L-129 ClientErrorBridge RPC)', () => {
  it('sanitizes PII/secrets/paths/fences and rejects invalid payloads', () => {
    const bad = sanitizeClientErrorPayload({ v: 2, kind: 'engine-trap', message: 'x' });
    assert.equal(bad.ok, false);
    const badKind = sanitizeClientErrorPayload({ v: 1, kind: 'unknown-kind', message: 'x' });
    assert.equal(badKind.ok, false);

    const res = sanitizeClientErrorPayload(
      basePayload({
        message:
          'Bearer secret_token_12345 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.sig_abc alice@example.com @pycabbage C:\\Users\\alice\\MyBeat.flp /home/alice/secret.wav 192.168.1.42 <!-- x --> ```js',
        pagePath: '/home/alice/private',
      }),
    );
    assert.equal(res.ok, true);
    assert.equal(res.payload.message.includes('secret_token'), false);
    assert.equal(res.payload.message.includes('eyJhbGci'), false);
    assert.equal(res.payload.message.includes('alice@example.com'), false);
    assert.equal(res.payload.message.includes('@pycabbage'), false);
    assert.equal(res.payload.message.includes('C:\\Users\\alice'), false);
    assert.equal(res.payload.message.includes('/home/alice'), false);
    assert.equal(res.payload.message.includes('192.168.1.42'), false);
    assert.equal(res.payload.message.includes('<!--'), false);
    assert.equal(res.payload.message.includes('```'), false);
    assert.equal(res.payload.pagePath, null);
  });

  it('computes deterministic 24-hex fingerprint invariant across hashes, addresses, and line numbers', async () => {
    const p1 = sanitizeClientErrorPayload(basePayload()).payload;
    const p2 = sanitizeClientErrorPayload(
      basePayload({
        message: 'unreachable executed at 0x9999ffff',
        stack: ['at run (https://other.example.org/assets/main-Zz99Yy88.js:999:12)'],
        engineStop: {
          lastEngine: 'ss_load',
          stopLine: 'stop at 0x11112222',
          abortKind: 'trap',
          memoryBytes: 2048,
        },
      }),
    ).payload;
    const fp1 = await computeClientErrorFingerprint(p1);
    const fp2 = await computeClientErrorFingerprint(p2);
    assert.match(fp1, /^[0-9a-f]{24}$/);
    assert.equal(fp1, fp2);
  });

  it('dedups in KV, updates stats after 30m, enforces burst cap & kill-switch via ClientErrorBridge RPC', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const stateKv = createMemoryKv();
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh',
      KILL_SWITCH_KV: ksKv,
      BRIDGE_STATE_KV: stateKv,
    };

    const requests = [];
    let nextIssue = 700;
    const bodies = new Map();

    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        requests.push({ method, u });
        if (u.includes('/access_tokens')) {
          return Response.json({
            token: 'ghs_test',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          });
        }
        if (u.includes('/search/issues')) return Response.json({ total_count: 0, items: [] });
        if (method === 'POST' && u.endsWith('/issues')) {
          const parsed = JSON.parse(String(init.body));
          const num = nextIssue++;
          bodies.set(num, parsed.body);
          return Response.json({ number: num });
        }
        if (method === 'GET' && /\/issues\/\d+$/.test(u)) {
          const num = Number(u.split('/').pop());
          return Response.json({ number: num, state: 'open', body: bodies.get(num) ?? '' });
        }
        if (method === 'PATCH' && /\/issues\/\d+$/.test(u)) {
          const num = Number(u.split('/').pop());
          bodies.set(num, JSON.parse(String(init.body)).body);
          return Response.json({ number: num });
        }
        if (u.endsWith('/comments?per_page=100')) {
          return Response.json([
            {
              user: { login: BOT_LOGINS.worker, type: 'Bot' },
              body: '<!-- harness-v2:client-error:verdict=not-planned category=env -->',
            },
          ]);
        }
        return Response.json({});
      },
      async () => {
        const T0 = 1_765_000_000_000;
        // 1. RPC entrypoint creates issue #700 and dispatches pm (mode=client-error)
        const rpc = new ClientErrorBridge({}, env);
        const r1 = await rpc.reportClientError(basePayload());
        assert.equal(r1.ok, true);
        assert.equal(r1.action, 'created');
        assert.equal(r1.issueNumber, 700);
        assert.equal(
          requests.some((req) => req.method === 'POST' && req.u.endsWith('/issues/700/comments')),
          true,
        );

        // 2. Immediate duplicate -> deduped-kv without GitHub PATCH
        const beforeCount = requests.length;
        const r2 = await handleClientErrorReport(basePayload(), env, { nowMs: Date.now() + 1000 });
        assert.equal(r2.ok, true);
        assert.equal(r2.action, 'deduped-kv');
        assert.equal(r2.count, 2);
        assert.equal(requests.length, beforeCount);

        // 3. After 31m -> PATCHes GitHub issue stats block
        const r3 = await handleClientErrorReport(basePayload(), env, {
          nowMs: Date.now() + 31 * 60_000,
        });
        assert.equal(r3.ok, true);
        assert.equal(r3.action, 'updated-stats');
        assert.equal(bodies.get(700)?.includes('| Occurrences | 3 |'), true);

        // 4. Close issue with not_planned verdict -> suppressed on next hit
        const synced = await syncClosedClientErrorToKv('ghs_test', env, r1.fingerprint, 700, 'not_planned', T0);
        assert.equal(synced, true);
        const sup = await handleClientErrorReport(basePayload(), env, { nowMs: T0 + 1000 });
        assert.equal(sup.ok, true);
        assert.equal(sup.action, 'suppressed-not-planned');

        // 5. Burst rate cap (10 max per 10m window)
        const bucketKey = `client_error_window_v1:${Math.floor(T0 / (10 * 60_000))}`;
        stateKv.store.set(bucketKey, '10');
        const capped = await handleClientErrorReport(basePayload({ message: 'brand new crash alpha' }), env, {
          nowMs: T0,
        });
        assert.equal(capped.ok, false);
        assert.equal(capped.action, 'rate-limited');
        assert.equal(capped.retryable, true);

        // 6. Kill-switch enabled blocks reporting
        ksKv.store.set('agent_kill_switch', 'on');
        const blocked = await handleClientErrorReport(basePayload({ message: 'brand new crash beta' }), env, {
          nowMs: T0,
        });
        assert.equal(blocked.ok, false);
        assert.equal(blocked.action, 'kill-switch');
      },
    );
  });

  it('updates stats block and parses trusted verdicts only', () => {
    const updated = updateClientErrorStatsBlock('hello', {
      fingerprint: 'a'.repeat(24),
      count: 5,
      firstSeen: '2026-12-17T00:00:00Z',
      lastSeen: '2026-12-17T01:00:00Z',
      latestBuild: 'v2',
      seenBuilds: ['v1'],
    });
    assert.equal(updated.includes('| Occurrences | 5 |'), true);
    assert.equal(updated.includes('`v1, v2`'), true);

    const parsed = parseClientErrorVerdict([
      {
        user: { login: 'untrusted', type: 'User' },
        body: '<!-- harness-v2:client-error:verdict=not-planned -->',
      },
      {
        user: { login: BOT_LOGINS.worker, type: 'Bot' },
        body: '<!-- harness-v2:client-error:verdict=will-fix-at-other target=#888 -->',
      },
    ]);
    assert.deepEqual(parsed, { verdict: 'will_fix_at_other_issues', targetIssue: 888 });
  });
});
