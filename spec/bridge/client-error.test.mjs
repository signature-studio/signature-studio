import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG } from '../../pm-work/project-bridge/src/config.ts';
import { clearTokenCache } from '../../pm-work/project-bridge/src/github.ts';
import {
  hasClientErrorTriageMarker,
  parseClientErrorIssueBody,
  validateNotPlannedClientError,
} from '../../tools/harness/pm/client-error.mjs';
import { createMemoryKv, installCloudflareShim } from './_helpers.mjs';

installCloudflareShim();
const {
  ClientErrorBridge,
  computeClientErrorFingerprint,
  handleClientErrorReport,
  parseClientErrorVerdict,
  parseStatsFromIssueBody,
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
          'Bearer secret_token_12345 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.sig_abc alice@example.com @pycabbage //cdn.example.invalid/private/token C:\\Users\\alice\\MyBeat.flp /home/alice/secret.wav 192.168.1.42 <!-- x --> ```js',
        pagePath: '/home/alice/private',
      }),
    );
    assert.equal(res.ok, true);
    assert.equal(res.payload.message.includes('secret_token'), false);
    assert.equal(res.payload.message.includes('eyJhbGci'), false);
    assert.equal(res.payload.message.includes('alice@example.com'), false);
    assert.equal(res.payload.message.includes('@pycabbage'), false);
    assert.equal(res.payload.message.includes('cdn.example.invalid'), false);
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
    const closedSet = new Set();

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
          return Response.json({
            number: num,
            state: closedSet.has(num) ? 'closed' : 'open',
            state_reason: closedSet.has(num) ? 'not_planned' : null,
            body: bodies.get(num) ?? '',
          });
        }
        if (method === 'PATCH' && /\/issues\/\d+$/.test(u)) {
          const num = Number(u.split('/').pop());
          bodies.set(num, JSON.parse(String(init.body)).body);
          return Response.json({ number: num });
        }
        if (u.includes('/comments?per_page=100&page=1')) {
          return Response.json([
            {
              user: { login: BOT_LOGINS.worker, type: 'Bot' },
              body: '<!-- harness-v3:client-error:verdict=not_planned category=invalid_probe --> Closing',
            },
          ]);
        }
        return Response.json({});
      },
      async () => {
        const T0 = 1_765_000_000_000;
        // 1. RPC entrypoint creates issue #700 with canonical V3 triage marker (verified by PM parser!)
        const rpc = new ClientErrorBridge({}, env);
        const r1 = await rpc.reportClientError(basePayload());
        assert.equal(r1.ok, true);
        assert.equal(r1.action, 'created');
        assert.equal(r1.issueNumber, 700);
        const createdBody = bodies.get(700) ?? '';
        assert.equal(hasClientErrorTriageMarker(createdBody), true);
        assert.equal(createdBody.includes('harness-v2:'), false);
        const parsedBody = parseClientErrorIssueBody(createdBody);
        assert.equal(parsedBody.fingerprint, r1.fingerprint);
        assert.equal(parsedBody.bodyKind, 'engine-trap');
        assert.equal(parsedBody.kind, 'engine-trap');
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

        // 4. Close issue with not_planned verdict -> suppressed on next hit (live open issue is skipped as reopened!)
        const reopenedSkip = await syncClosedClientErrorToKv('ghs_test', env, r1.fingerprint, 700, 'not_planned', T0);
        assert.deepEqual(reopenedSkip, { ok: true, synced: false, skipped: 'issue-reopened' });
        closedSet.add(700);
        const synced = await syncClosedClientErrorToKv('ghs_test', env, r1.fingerprint, 700, 'not_planned', T0);
        assert.deepEqual(synced, { ok: true, synced: true });
        const sup = await handleClientErrorReport(basePayload(), env, { nowMs: T0 + 1000 });
        assert.equal(sup.ok, true);
        assert.equal(sup.action, 'suppressed-not-planned');

        // 5. Burst rate cap (10 max per 10m window)
        const bucketKey = `${BRIDGE_CONFIG.clientErrorWindowPrefix}${Math.floor(T0 / (10 * 60_000))}`;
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

  it('updates stats block and parses canonical V3 verdicts only (rejects legacy v2)', () => {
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

    // parseStatsFromIssueBody scopes strictly to stats markers so untrusted message text cannot spoof stats/builds
    const spoofedBody = [
      '- Message: | Occurrences | 999 | | Latest build | `spoofed-build` | | Seen builds | `spoofed-build` |',
      '',
      updated,
    ].join('\n');
    const parsedStats = parseStatsFromIssueBody(spoofedBody, '2026-12-17T00:00:00Z');
    assert.equal(parsedStats.count, 5);
    assert.equal(parsedStats.lastBuildVersion, 'v2');
    assert.deepEqual(parsedStats.seenBuildVersions, ['v1', 'v2']);
    assert.equal(
      parseStatsFromIssueBody('- Message: | Occurrences | 999 | | Latest build | `spoofed` |', '2026-12-17T00:00:00Z')
        .lastBuildVersion,
      null,
    );

    // Legacy v2 verdict markers are strictly ignored (L-103/L-108)
    assert.deepEqual(
      parseClientErrorVerdict([
        {
          user: { login: BOT_LOGINS.worker, type: 'Bot' },
          body: '<!-- harness-v2:client-error:verdict=will-fix-at-other target=#888 -->',
        },
      ]),
      { verdict: null, targetIssue: null },
    );

    // Canonical V3 will_fix_at_other_issues with linked issues comment (tools/harness/pm/apply.mjs)
    const parsedLinked = parseClientErrorVerdict([
      {
        user: { login: 'untrusted', type: 'User' },
        body: '<!-- harness-v3:client-error:verdict=not_planned category=invalid_probe -->',
      },
      {
        user: { login: BOT_LOGINS.worker, type: 'Bot' },
        body: '<!-- harness-v3:client-error:verdict=will_fix_at_other_issues --> <!-- harness-v3:client-error:linked issues=#888, #889 --> Tracked',
      },
    ]);
    assert.deepEqual(parsedLinked, { verdict: 'will_fix_at_other_issues', targetIssue: 888 });

    // Canonical V3 ready_for_fix with promoted=#N
    const parsedPromoted = parseClientErrorVerdict([
      {
        user: { login: BOT_LOGINS.worker, type: 'Bot' },
        body: '<!-- harness-v3:client-error:verdict=ready_for_fix promoted=#912 --> Promoted',
      },
    ]);
    assert.deepEqual(parsedPromoted, { verdict: 'ready_for_fix', targetIssue: 912 });
  });

  it('reconciles post-create duplicate races (ADR-001), writes merged-target notes, paginates >100 comments, and fails closed on not_planned', async () => {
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

    const T0 = 1_765_000_000_000;
    const payload = basePayload({ message: 'race-test unique crash' });
    const sanitized = sanitizeClientErrorPayload(payload).payload;
    const fp = await computeClientErrorFingerprint(sanitized);

    // 1. Post-create duplicate race: newly created #802 discovers lower open #801 -> closes #802 with duplicate marker
    // and preserves pmDispatched=false so the winner's pending PM dispatch is never wiped!
    const closedIssues = [];
    const dupComments = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_race', expires_at: new Date(T0 + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          // 1st search (before create) misses; 2nd search (post-create) returns #801 and #802
          const items =
            dupComments.length === 0 && closedIssues.length === 0 && stateKv.writes.length === 1
              ? [
                  {
                    number: 801,
                    state: 'open',
                    user: { login: BOT_LOGINS.bridge, type: 'Bot' },
                    body: updateClientErrorStatsBlock(`${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`, {
                      fingerprint: fp,
                      count: 2,
                      firstSeen: new Date(T0 - 5000).toISOString(),
                      lastSeen: new Date(T0 - 5000).toISOString(),
                      latestBuild: '2026.12.17-1',
                      seenBuilds: ['2026.12.17-1'],
                    }),
                    created_at: new Date(T0 - 5000).toISOString(),
                    updated_at: new Date(T0 - 5000).toISOString(),
                  },
                ]
              : [];
          return Response.json({ items });
        }
        if (method === 'POST' && u.endsWith('/issues')) return Response.json({ number: 802 });
        if (method === 'GET' && u.endsWith('/issues/801')) {
          return Response.json({
            number: 801,
            state: 'open',
            body: updateClientErrorStatsBlock(`${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`, {
              fingerprint: fp,
              count: 2,
              firstSeen: new Date(T0 - 5000).toISOString(),
              lastSeen: new Date(T0 - 5000).toISOString(),
              latestBuild: '2026.12.17-1',
              seenBuilds: ['2026.12.17-1'],
            }),
            created_at: new Date(T0 - 5000).toISOString(),
            updated_at: new Date(T0 - 5000).toISOString(),
          });
        }
        if (method === 'POST' && u.endsWith('/issues/802/comments')) {
          dupComments.push(JSON.parse(String(init.body)).body);
          return Response.json({ id: 99 });
        }
        if (method === 'PATCH' && u.endsWith('/issues/802')) {
          closedIssues.push(JSON.parse(String(init.body)));
          return Response.json({ number: 802 });
        }
        return Response.json({});
      },
      async () => {
        const res = await handleClientErrorReport(payload, env, { nowMs: T0 });
        assert.equal(res.ok, true);
        assert.equal(res.action, 'deduped-race');
        assert.equal(res.issueNumber, 801);
        assert.equal(res.closedDuplicate, 802);
        assert.equal(closedIssues.length, 1);
        assert.equal(closedIssues[0].state, 'closed');
        assert.equal(closedIssues[0].state_reason, 'not_planned');
        assert.match(dupComments[0], /project-bridge:client-error-duplicate target=#801/);
        const savedAfterRace = JSON.parse(stateKv.store.get(`${BRIDGE_CONFIG.clientErrorKvPrefix}${fp}`));
        assert.equal(savedAfterRace.pmDispatched, false);
      },
    );

    // 2. Paginated comments (>100): verdict on page 2 is still parsed by syncClosedClientErrorToKv (with live GET + stats fallback)
    await withMockFetch(
      async (url) => {
        const u = String(url);
        if (u.endsWith('/issues/801')) {
          return Response.json({
            number: 801,
            state: 'closed',
            state_reason: 'completed',
            body: updateClientErrorStatsBlock(`${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`, {
              fingerprint: fp,
              count: 7,
              firstSeen: new Date(T0 - 60_000).toISOString(),
              lastSeen: new Date(T0).toISOString(),
              latestBuild: '2026.12.17-1',
              seenBuilds: ['2026.12.17-1'],
            }),
          });
        }
        if (u.includes('/issues/801/comments?per_page=100&page=1')) {
          return Response.json(
            Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              user: { login: 'someone', type: 'User' },
              body: `comment ${i}`,
            })),
          );
        }
        if (u.includes('/issues/801/comments?per_page=100&page=2')) {
          return Response.json([
            {
              id: 101,
              user: { login: BOT_LOGINS.worker, type: 'Bot' },
              body: '<!-- harness-v3:client-error:verdict=will_fix_at_other_issues --> <!-- harness-v3:client-error:linked issues=#950 --> Linked',
            },
          ]);
        }
        return Response.json([]);
      },
      async () => {
        const res = await syncClosedClientErrorToKv('tok', env, fp, 801, 'completed', T0 + 10_000);
        assert.deepEqual(res, { ok: true, synced: true });
        const saved = JSON.parse(stateKv.store.get(`${BRIDGE_CONFIG.clientErrorKvPrefix}${fp}`));
        assert.equal(saved.verdict, 'will_fix_at_other_issues');
        assert.equal(saved.targetIssue, 950);

        // Transient KV read failure MUST fail safe (distinct from clean null miss) without calling GitHub or overwriting KV
        let ghCallsOnKvReadErr = 0;
        let kvPutsOnKvReadErr = 0;
        const throwingGetEnv = {
          ...env,
          BRIDGE_STATE_KV: {
            async get() {
              throw new Error('kv read outage');
            },
            async put() {
              kvPutsOnKvReadErr++;
            },
          },
        };
        await withMockFetch(
          async () => {
            ghCallsOnKvReadErr++;
            return Response.json({});
          },
          async () => {
            const syncReadFail = await syncClosedClientErrorToKv(
              'tok',
              throwingGetEnv,
              fp,
              801,
              'completed',
              T0 + 11_500,
            );
            assert.equal(syncReadFail.ok, false);
            assert.equal(syncReadFail.retryable, true);
            assert.match(syncReadFail.reason, /kv-read-failed/);
            const reportReadFail = await handleClientErrorReport(payload, throwingGetEnv, { nowMs: T0 + 11_600 });
            assert.equal(reportReadFail.ok, false);
            assert.equal(reportReadFail.action, 'kv-unavailable');
            assert.equal(reportReadFail.retryable, true);
          },
        );
        assert.equal(ghCallsOnKvReadErr, 0);
        assert.equal(kvPutsOnKvReadErr, 0);

        // Transient KV write failure surfaces retryable error so webhook returns 503
        const kvFail = await syncClosedClientErrorToKv(
          'tok',
          {
            BRIDGE_STATE_KV: {
              async get() {
                return null;
              },
              async put() {
                throw new Error('kv down');
              },
            },
          },
          fp,
          801,
          'completed',
          T0 + 11_000,
        );
        assert.equal(kvFail.ok, false);
        assert.equal(kvFail.retryable, true);
      },
    );

    // 3. Merged-target occurrence note is posted on open target #950 after throttle expires
    const mergedPosts = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_merge', expires_at: new Date(T0 + 7200_000).toISOString() });
        }
        if (method === 'GET' && u.endsWith('/issues/950')) {
          return Response.json({ number: 950, state: 'open' });
        }
        if (method === 'GET' && u.includes('/issues/950/comments')) {
          return Response.json([]);
        }
        if (method === 'POST' && u.endsWith('/issues/950/comments')) {
          mergedPosts.push(JSON.parse(String(init.body)).body);
          return Response.json({ id: 500 });
        }
        return Response.json({});
      },
      async () => {
        const merged = await handleClientErrorReport(payload, env, { nowMs: T0 + 2 * 60 * 60_000 });
        assert.equal(merged.ok, true);
        assert.equal(merged.action, 'merged-target-updated');
        assert.equal(merged.targetIssue, 950);
        assert.equal(mergedPosts.length, 1);
        assert.match(mergedPosts[0], new RegExp(`project-bridge:client-error-merged fingerprint=${fp} from=#801`));
      },
    );

    // 4. not_planned fail-closed suppression when suppressedUntil is missing (must NOT immediately refile on 1st new build)
    stateKv.store.set(
      `${BRIDGE_CONFIG.clientErrorKvPrefix}${fp}`,
      JSON.stringify({
        fingerprint: fp,
        issueNumber: 801,
        issueState: 'closed',
        stateReason: 'not_planned',
        count: 5,
        firstSeen: new Date(T0).toISOString(),
        lastSeen: new Date(T0).toISOString(),
        lastGitHubSyncAt: new Date(T0).toISOString(),
        lastBuildVersion: '2026.12.17-1',
        seenBuildVersions: ['2026.12.17-1'],
        verdict: 'not_planned',
        targetIssue: null,
        suppressedUntil: null,
        newBuildVersion: null,
        newBuildHits: 0,
      }),
    );
    const newBuildRes = await handleClientErrorReport(
      basePayload({ message: 'race-test unique crash', bundle: { version: '2026.12.18-9', sha: 'fedcba9876543' } }),
      env,
      { nowMs: T0 + 3 * 60 * 60_000 },
    );
    assert.equal(newBuildRes.ok, true);
    assert.equal(newBuildRes.action, 'suppressed-not-planned');

    // 5. Round-trip bridge-created page-error issue body through PM validateNotPlannedClientError (no kind mismatch!)
    let probeBody = '';
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_probe', expires_at: new Date(T0 + 7200_000).toISOString() });
        }
        if (u.includes('/search/issues')) return Response.json({ items: [] });
        if (method === 'POST' && u.endsWith('/issues')) {
          probeBody = JSON.parse(String(init.body)).body;
          return Response.json({ number: 990 });
        }
        return Response.json({ id: 1 });
      },
      async () => {
        const createdProbe = await handleClientErrorReport(
          {
            v: 1,
            kind: 'page-error',
            message: 'Script error.',
            stack: [],
            bundle: { version: '2026.12.18-1', sha: '1234567' },
          },
          env,
          { nowMs: T0 + 4 * 60 * 60_000 },
        );
        assert.equal(createdProbe.ok, true);
        assert.equal(createdProbe.action, 'created');
        const parsedProbe = parseClientErrorIssueBody(probeBody);
        assert.equal(parsedProbe.bodyKind, 'page-error');
        assert.equal(parsedProbe.kind, 'page-error');
        const npCheck = validateNotPlannedClientError({
          verdictObj: {
            category: 'invalid_probe',
            rationale: 'Opaque cross-origin Script error with zero stack frames or engine signals.',
          },
          target: { title: '[client-error] page-error: Script error.', body: probeBody },
        });
        assert.equal(npCheck.ok, true, npCheck.error);
      },
    );

    // 6. Retry-safe PM dispatch: transient dispatch failure persists pmDispatched=false and retries on next hit
    let failPmOnce = true;
    let pmPosts = 0;
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_pmretry', expires_at: new Date(T0 + 9999_000).toISOString() });
        }
        if (u.includes('/search/issues')) return Response.json({ items: [] });
        if (method === 'POST' && u.endsWith('/issues')) return Response.json({ number: 991 });
        if (method === 'POST' && u.endsWith('/issues/991/comments')) {
          pmPosts++;
          if (failPmOnce) {
            failPmOnce = false;
            return new Response('Bad Gateway', { status: 502 });
          }
          return Response.json({ id: 9910 });
        }
        return Response.json({});
      },
      async () => {
        const pRetry = basePayload({ message: 'pm-dispatch-transient-retry crash' });
        const firstFail = await handleClientErrorReport(pRetry, env, { nowMs: T0 + 5 * 60 * 60_000 });
        assert.equal(firstFail.ok, false);
        assert.equal(firstFail.retryable, true);
        assert.equal(pmPosts, 1);

        // Next hit within 30m stats window STILL redrives PM dispatch because pmDispatched=false in KV!
        const secondOk = await handleClientErrorReport(pRetry, env, { nowMs: T0 + 5 * 60 * 60_000 + 5000 });
        assert.equal(secondOk.ok, true);
        assert.equal(secondOk.issueNumber, 991);
        assert.equal(pmPosts, 2);
      },
    );
  });
});
