import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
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
  executeClientErrorRedrive,
  handleClientErrorReport,
  parseClientErrorVerdict,
  parseStatsFromIssueBody,
  sanitizeClientErrorPayload,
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

describe('client-error.ts (L-129 pure stateless ClientErrorBridge RPC, ZERO shadow KV)', () => {
  it('sanitizes PII/secrets/paths/fences and computes deterministic 24-hex fingerprint', async () => {
    assert.equal(sanitizeClientErrorPayload({ v: 2, kind: 'engine-trap', message: 'x' }).ok, false);
    assert.equal(sanitizeClientErrorPayload({ v: 1, kind: 'unknown', message: 'x' }).ok, false);

    const res = sanitizeClientErrorPayload(
      basePayload({
        message:
          'Bearer secret_token_12345 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.sig_abc alice@example.com @pycabbage //cdn.example.invalid/private/token C:\\Users\\alice\\MyBeat.flp /home/alice/secret.wav 192.168.1.42 <!-- x --> ```js',
        pagePath: '/home/alice/private',
      }),
    );
    assert.equal(res.ok, true);
    for (const forbidden of [
      'secret_token',
      'eyJhbGci',
      'alice@example.com',
      '@pycabbage',
      'cdn.example.invalid',
      'C:\\Users\\alice',
      '/home/alice',
      'MyBeat.flp',
      'secret.wav',
      '192.168.1.42',
      '<!--',
      '```',
    ]) {
      assert.equal(res.payload.message.includes(forbidden), false, `expected ${forbidden} to be redacted`);
    }
    assert.equal(res.payload.pagePath, null);

    const p1 = sanitizeClientErrorPayload(basePayload()).payload;
    const p2 = sanitizeClientErrorPayload(
      basePayload({
        message: 'unreachable executed at 0x9999ffff',
        stack: ['at run (https://other.example.org/assets/main-Zz99Yy88.js:999:12)'],
        engineStop: {
          lastEngine: 'ss_load',
          stopLine: 'stop at 0xcafebabe',
          abortKind: 'trap',
          memoryBytes: 8_388_608,
        },
      }),
    ).payload;
    const fp1 = await computeClientErrorFingerprint(p1);
    const fp2 = await computeClientErrorFingerprint(p2);
    assert.match(fp1, /^[0-9a-f]{24}$/);
    assert.equal(fp1, fp2);
  });

  it('dedups purely via GitHub Issues search (ZERO BRIDGE_STATE_KV), persists lossless Occurrences across every branch, enforces burst cap & kill-switch', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh',
      KILL_SWITCH_KV: ksKv,
    };

    const issues = new Map();
    const comments = new Map();
    let nextIssue = 700;
    let burstTotalCount = 0;

    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          if (u.includes('created%3A%3E%3D')) {
            return Response.json({ total_count: burstTotalCount, items: [] });
          }
          const items = [...issues.values()].filter((i) => {
            const qMatch = decodeURIComponent(u).match(/fingerprint=([0-9a-f]{24})/);
            return qMatch ? i.body.includes(`fingerprint=${qMatch[1]}`) : false;
          });
          return Response.json({ total_count: items.length, items });
        }
        if (method === 'POST' && u.endsWith('/issues')) {
          const parsed = JSON.parse(String(init.body));
          const num = nextIssue++;
          const created = {
            number: num,
            state: 'open',
            state_reason: null,
            body: parsed.body,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            closed_at: null,
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          };
          issues.set(num, created);
          comments.set(num, []);
          return Response.json({ number: num });
        }
        if (method === 'GET' && /\/issues\/\d+$/.test(u)) {
          const num = Number(u.split('/').pop());
          return Response.json(issues.get(num) ?? { number: num, state: 'open', body: '' });
        }
        if (method === 'PATCH' && /\/issues\/\d+$/.test(u)) {
          const num = Number(u.split('/').pop());
          const existing = issues.get(num);
          const patch = JSON.parse(String(init.body));
          issues.set(num, { ...existing, ...patch });
          return Response.json(issues.get(num));
        }
        if (method === 'POST' && /\/issues\/\d+\/comments$/.test(u)) {
          const num = Number(u.split('/').at(-2));
          const body = JSON.parse(String(init.body)).body;
          const list = comments.get(num) ?? [];
          list.push({
            id: list.length + 1,
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
            body,
            created_at: new Date().toISOString(),
          });
          comments.set(num, list);
          return Response.json({ id: list.length });
        }
        if (method === 'GET' && /\/issues\/\d+\/comments/.test(u)) {
          const num = Number(u.split('/').at(-2));
          return Response.json(comments.get(num) ?? []);
        }
        return Response.json({});
      },
      async () => {
        const T0 = Date.now();
        // 1. RPC entrypoint creates issue #700 with canonical V3 triage marker + dispatches PM
        const rpc = new ClientErrorBridge({}, env);
        const r1 = await rpc.reportClientError(basePayload());
        assert.equal(r1.ok, true);
        assert.equal(r1.action, 'created');
        assert.equal(r1.issueNumber, 700);
        const body700 = issues.get(700).body;
        assert.equal(hasClientErrorTriageMarker(body700), true);
        assert.equal(
          body700.includes('harness-v2:'),
          false,
          'L-103: created body must contain zero legacy harness-v2 markers',
        );
        const parsed700 = parseClientErrorIssueBody(body700);
        assert.equal(parsed700.fingerprint, r1.fingerprint);
        assert.equal(parsed700.bodyKind, 'engine-trap', 'default engine-trap body must parse bodyKind=engine-trap');
        assert.equal(parsed700.kind, 'engine-trap', 'default engine-trap body must parse kind=engine-trap');
        assert.equal((comments.get(700) ?? []).length, 1);

        // 2. Immediate duplicate -> durably increments Occurrences to 2 in GitHub (ZERO lost counts, ZERO KV!)
        const r2 = await handleClientErrorReport(basePayload(), env, { nowMs: T0 + 10_000 });
        assert.equal(r2.ok, true);
        assert.equal(r2.action, 'updated-stats');
        assert.equal(r2.issueNumber, 700);
        assert.equal(r2.count, 2);
        assert.equal(issues.get(700).body.includes('| Occurrences | 2 |'), true);

        // 3. Subsequent hit -> durably increments Occurrences to 3
        const r3 = await handleClientErrorReport(basePayload(), env, { nowMs: T0 + 31 * 60_000 });
        assert.equal(r3.ok, true);
        assert.equal(r3.action, 'updated-stats');
        assert.equal(r3.count, 3);
        assert.equal(issues.get(700).body.includes('| Occurrences | 3 |'), true);

        // 4. Close issue as not_planned:
        //    - same-build suppressed-not-planned STILL persists Occurrences 3 -> 4;
        //    - new-build hits 1 & 2 inside 14d stay suppressed-not-planned while persisting Occurrences 4 -> 5 -> 6 + New-build hits;
        //    - new-build hit 3 (NEW_BUILD_REFILE_HITS=3) refiles immediately inside 14d window!
        //    - after 14d expiry on another new build -> refiles immediately on hit 1!
        issues.get(700).state = 'closed';
        issues.get(700).state_reason = 'not_planned';
        issues.get(700).closed_at = new Date(T0).toISOString();
        comments.get(700).push({
          id: 99,
          user: { login: BOT_LOGINS.worker, type: 'Bot' },
          body: '<!-- harness-v3:client-error:verdict=not_planned --> closing',
        });
        const supSame = await handleClientErrorReport(basePayload(), env, { nowMs: T0 + 60_000 });
        assert.equal(supSame.ok, true);
        assert.equal(supSame.action, 'suppressed-not-planned');
        assert.equal(supSame.count, 4);
        assert.equal(issues.get(700).body.includes('| Occurrences | 4 |'), true);

        const newBuild1Payload = basePayload({ bundle: { version: '2026.12.20-1', sha: '2222222' } });
        const nbHit1 = await handleClientErrorReport(newBuild1Payload, env, { nowMs: T0 + 2 * 60_000 });
        assert.equal(nbHit1.ok, true);
        assert.equal(nbHit1.action, 'suppressed-not-planned');
        assert.equal(nbHit1.count, 5);
        assert.equal(issues.get(700).body.includes('| Occurrences | 5 |'), true);
        assert.equal(issues.get(700).body.includes('| New-build hits | `2026.12.20-1=1` |'), true);

        const nbHit2 = await handleClientErrorReport(newBuild1Payload, env, { nowMs: T0 + 3 * 60_000 });
        assert.equal(nbHit2.ok, true);
        assert.equal(nbHit2.action, 'suppressed-not-planned');
        assert.equal(nbHit2.count, 6);
        assert.equal(issues.get(700).body.includes('| Occurrences | 6 |'), true);
        assert.equal(issues.get(700).body.includes('| New-build hits | `2026.12.20-1=2` |'), true);

        const nbHit3 = await handleClientErrorReport(newBuild1Payload, env, { nowMs: T0 + 4 * 60_000 });
        assert.equal(nbHit3.ok, true);
        assert.equal(nbHit3.action, 'refiled-regression');
        assert.equal(nbHit3.priorIssue, 700);

        // Close the refiled #701 as not_planned too, then test past-14-day expiry (15d) refile on hit 1
        issues.get(nbHit3.issueNumber).state = 'closed';
        issues.get(nbHit3.issueNumber).state_reason = 'not_planned';
        issues.get(nbHit3.issueNumber).closed_at = new Date(T0).toISOString();
        comments.get(nbHit3.issueNumber).push({
          id: 100,
          user: { login: BOT_LOGINS.worker, type: 'Bot' },
          body: '<!-- harness-v3:client-error:verdict=not_planned --> closing',
        });
        const refiledExpired = await handleClientErrorReport(
          basePayload({ bundle: { version: '2026.12.31-1', sha: '1111111' } }),
          env,
          { nowMs: T0 + 15 * 24 * 60 * 60_000 },
        );
        assert.equal(refiledExpired.ok, true);
        assert.equal(refiledExpired.action, 'refiled-regression');
        assert.equal(refiledExpired.priorIssue, nbHit3.issueNumber);

        // 4b. Reopened-issue suppression regression guard: reopen #700 (state='open', state_reason=null)
        //     while its historical `harness-v3:client-error:verdict=not_planned` comment is still present
        //     (and close the newer refiled issue so #700 is the live open issue). A reopened issue MUST NOT
        //     be suppressed as `suppressed-not-planned` and MUST still increment Occurrences (6 -> 7)!
        issues.get(refiledExpired.issueNumber).state = 'closed';
        issues.get(700).state = 'open';
        issues.get(700).state_reason = null;
        issues.get(700).closed_at = null;
        assert.equal(
          (comments.get(700) ?? []).some((c) => c.body.includes('harness-v3:client-error:verdict=not_planned')),
          true,
          'precondition: historical not_planned verdict comment remains on reopened #700',
        );
        const reopenedHit = await handleClientErrorReport(basePayload(), env, {
          nowMs: T0 + 16 * 24 * 60 * 60_000,
        });
        assert.equal(reopenedHit.ok, true);
        assert.notEqual(
          reopenedHit.action,
          'suppressed-not-planned',
          'reopened open issue with stale not_planned verdict comment must NEVER be suppressed',
        );
        assert.equal(reopenedHit.action, 'updated-stats');
        assert.equal(reopenedHit.issueNumber, 700);
        assert.equal(reopenedHit.count, 7);
        assert.equal(issues.get(700).body.includes('| Occurrences | 7 |'), true);

        // 5. Stateless burst cap (>=10 recent issues in 10m window -> rate-limited, retryable: true)
        burstTotalCount = 10;
        const capped = await handleClientErrorReport(basePayload({ message: 'brand new crash' }), env, { nowMs: T0 });
        assert.equal(capped.ok, false);
        assert.equal(capped.action, 'rate-limited');
        assert.equal(capped.retryable, true);

        // 6. Kill-switch fail-closed, zero writes to KILL_SWITCH_KV (isolated from burst rate-limit)
        burstTotalCount = 0;
        ksKv.store.set('agent_kill_switch', 'on');
        const blocked = await handleClientErrorReport(basePayload({ message: 'another crash' }), env, { nowMs: T0 });
        assert.equal(blocked.ok, false);
        assert.equal(blocked.action, 'kill-switch');
        assert.equal(ksKv.writes.length, 0);
      },
    );

    // 7. GitHub Search 5xx fail-closed: returns ok:false, retryable:true with zero issue create/PATCH!
    ksKv.store.set('agent_kill_switch', 'off');
    let searchFailWrites = 0;
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const m = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          return new Response('search unavailable', { status: 503 });
        }
        if (m === 'POST' || m === 'PATCH') searchFailWrites++;
        return Response.json({});
      },
      async () => {
        const res = await handleClientErrorReport(basePayload({ message: 'search outage crash' }), env);
        assert.equal(res.ok, false);
        assert.equal(res.retryable, true);
        assert.equal(searchFailWrites, 0, 'Search 5xx must fail closed with zero issue creates or PATCHes');
      },
    );

    // 8. GitHub Search 429 and rate-limit 403 MUST return retryable:true (ADR-017), while
    //    non-rate-limit permission 403 MUST NOT be marked retryable!
    for (const tc of [
      { status: 429, body: JSON.stringify({ message: 'Too Many Requests' }), expectRetryable: true },
      {
        status: 403,
        body: JSON.stringify({ message: 'API rate limit exceeded for installation' }),
        expectRetryable: true,
      },
      {
        status: 403,
        body: JSON.stringify({ message: 'You have exceeded a secondary rate limit' }),
        expectRetryable: true,
      },
      {
        status: 403,
        body: JSON.stringify({ message: 'Resource not accessible by integration' }),
        expectRetryable: false,
      },
    ]) {
      let rlWrites = 0;
      await withMockFetch(
        async (url, init) => {
          const u = String(url);
          const m = init?.method ?? 'GET';
          if (u.includes('/access_tokens')) {
            return Response.json({ token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString() });
          }
          if (u.includes('/search/issues')) {
            return new Response(tc.body, { status: tc.status });
          }
          if (m === 'POST' || m === 'PATCH') rlWrites++;
          return Response.json({});
        },
        async () => {
          const res = await handleClientErrorReport(basePayload({ message: `search ${tc.status}` }), env);
          assert.equal(res.ok, false);
          assert.equal(Boolean(res.retryable), tc.expectRetryable, `status=${tc.status} body=${tc.body}`);
          assert.equal(rlWrites, 0);
        },
      );
    }
  });

  it('enforces stateless client-error redrive cap, 60s cooldown, and needs-owner escalation from GitHub comments', async () => {
    const T0 = 1_765_000_000_000;
    const postedLabels = [];
    const postedComments = [];
    let existingComments = [];

    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && u.endsWith('/issues/801')) {
          return Response.json({
            number: 801,
            state: 'open',
            user: { login: BOT_LOGINS.bridge },
            body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nErr`,
            labels: [],
          });
        }
        if (method === 'GET' && u.includes('/issues/801/comments')) {
          return Response.json(existingComments);
        }
        if (method === 'POST' && u.endsWith('/issues/801/labels')) {
          postedLabels.push(...JSON.parse(String(init.body)).labels);
          return Response.json([]);
        }
        if (method === 'POST' && u.endsWith('/issues/801/comments')) {
          postedComments.push(JSON.parse(String(init.body)).body);
          return Response.json({ id: 1 });
        }
        return Response.json({});
      },
      async () => {
        // 1st redrive dispatches
        const r1 = await executeClientErrorRedrive('tok', {}, 801, false, T0);
        assert.equal(r1.action, 'dispatched');
        assert.equal(r1.redriveAttempt, 1);

        // Untrusted User-authored fake dispatch marker MUST NOT trigger cooldown or count toward cap
        existingComments = [
          {
            user: { login: 'random-outsider', type: 'User' },
            body: `${BRIDGE_CONFIG.dispatchMarkerPrefix}{"target":"pm","issue":801,"mode":"client-error","idempotency_key":"pm:client-error:801:redrive:1"} -->`,
            created_at: new Date(T0 - 5_000).toISOString(),
          },
        ];
        const untrustedIgnored = await executeClientErrorRedrive('tok', {}, 801, false, T0);
        assert.equal(untrustedIgnored.action, 'dispatched');
        assert.equal(untrustedIgnored.redriveAttempt, 1);

        // Cooldown within 60s ignores duplicate drain from trusted bridge Bot
        existingComments = [
          {
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
            body: `${BRIDGE_CONFIG.dispatchMarkerPrefix}{"target":"pm","issue":801,"mode":"client-error","idempotency_key":"pm:client-error:801:redrive:1"} -->`,
            created_at: new Date(T0 - 10_000).toISOString(),
          },
        ];
        const cool = await executeClientErrorRedrive('tok', {}, 801, false, T0);
        assert.equal(cool.action, 'ignored');
        assert.equal(cool.ignored, 'cooldown');

        // At cap (2 prior redrives) -> escalates needs-owner label + exhausted comment
        existingComments = Array.from({ length: FSM_THRESHOLDS.maxClientErrorRedrives }, (_, i) => ({
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: `${BRIDGE_CONFIG.dispatchMarkerPrefix}{"target":"pm","issue":801,"mode":"client-error","idempotency_key":"pm:client-error:801:redrive:${i + 1}"} -->`,
          created_at: new Date(T0 - 120_000 * (i + 1)).toISOString(),
        }));
        const exh = await executeClientErrorRedrive('tok', {}, 801, false, T0);
        assert.equal(exh.action, 'exhausted');
        assert.equal(postedLabels.includes(BRIDGE_CONFIG.needsOwnerLabel), true);
        assert.equal(
          postedComments.some((c) => c.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker)),
          true,
        );
      },
    );
  });

  it('scopes stats parsing strictly to markers and parses canonical V3 verdicts', () => {
    const updated = updateClientErrorStatsBlock('hello', {
      fingerprint: 'a'.repeat(24),
      count: 5,
      firstSeen: '2026-12-17T00:00:00Z',
      lastSeen: '2026-12-17T01:00:00Z',
      latestBuild: 'v2',
      seenBuilds: ['v1'],
      newBuildHits: { version: '2026.12.24-rc=1', count: 2 },
    });
    const parsed = parseStatsFromIssueBody(
      `- Message: | Occurrences | 999 | | Latest build | \`spoof-build\` | | Seen builds | \`spoof-seen\` |\n${updated}`,
      '2026-12-17T00:00:00Z',
    );
    assert.equal(parsed.count, 5);
    assert.equal(parsed.lastBuildVersion, 'v2');
    assert.deepEqual(parsed.seenBuildVersions, ['v1', 'v2']);
    assert.deepEqual(parsed.newBuildHits, { version: '2026.12.24-rc=1', count: 2 });

    // Spoofed table rows outside stats markers MUST NOT set count, lastBuildVersion, or seenBuildVersions
    const spoofedOnly = parseStatsFromIssueBody(
      '- Message: | Occurrences | 999 | | Latest build | `spoof-build` | | Seen builds | `spoof-seen` |',
      '2026-12-17T00:00:00Z',
    );
    assert.equal(spoofedOnly.count, 1);
    assert.equal(spoofedOnly.lastBuildVersion, null);
    assert.deepEqual(spoofedOnly.seenBuildVersions, []);

    const verdict = parseClientErrorVerdict([
      {
        user: { login: BOT_LOGINS.worker, type: 'Bot' },
        body: '<!-- harness-v3:client-error:verdict=ready_for_fix promoted=#912 -->',
      },
    ]);
    assert.deepEqual(verdict, { verdict: 'ready_for_fix', targetIssue: 912 });

    // L-103: Legacy v2 verdict markers MUST be ignored cleanly (zero legacy fallback).
    const legacyV2 = parseClientErrorVerdict([
      {
        user: { login: BOT_LOGINS.worker, type: 'Bot' },
        body: '<!-- harness-v2:client-error:verdict=not_planned -->',
      },
    ]);
    assert.deepEqual(legacyV2, { verdict: null, targetIssue: null });

    // Trust-boundary negative: spoofed verdict=not_planned from an untrusted User MUST be ignored;
    // only the trusted worker Bot verdict is adopted (and multi-issue linked selects first target #888)!
    const spoofed = parseClientErrorVerdict([
      {
        user: { login: BOT_LOGINS.worker, type: 'Bot' },
        body: '<!-- harness-v3:client-error:verdict=will_fix_at_other_issues -->\n<!-- harness-v3:client-error:linked issues=#888, #889 -->',
      },
      {
        user: { login: 'random-untrusted-user', type: 'User' },
        body: '<!-- harness-v3:client-error:verdict=not_planned --> fake close',
      },
    ]);
    assert.deepEqual(spoofed, { verdict: 'will_fix_at_other_issues', targetIssue: 888 });
  });

  it('round-trips bridge-generated page-error and engine-trap bodies through PM validateNotPlannedClientError (L-129)', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh',
      KILL_SWITCH_KV: ksKv,
    };
    const createdBodies = new Map();
    let nextIssue = 900;

    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          return Response.json({ total_count: 0, items: [] });
        }
        if (method === 'POST' && u.endsWith('/issues')) {
          const parsed = JSON.parse(String(init.body));
          const num = nextIssue++;
          createdBodies.set(num, parsed);
          return Response.json({ number: num });
        }
        if (method === 'POST' && /\/issues\/\d+\/comments$/.test(u)) {
          return Response.json({ id: 1 });
        }
        return Response.json({});
      },
      async () => {
        // 1. Opaque cross-origin "Script error." page-error passes PM invalid_probe validation.
        const pageRes = await handleClientErrorReport(
          {
            v: 1,
            kind: 'page-error',
            message: 'Script error.',
            stack: [],
            bundle: { version: '2026.12.23-1', sha: 'abcdef1' },
          },
          env,
        );
        assert.equal(pageRes.ok, true);
        assert.equal(pageRes.action, 'created');
        const pageCreated = createdBodies.get(pageRes.issueNumber);
        const parsedPage = parseClientErrorIssueBody(pageCreated.body);
        assert.equal(parsedPage.bodyKind, 'page-error');
        assert.equal(parsedPage.kind, 'page-error');
        assert.equal(parsedPage.message, 'Script error.');
        const probeValid = validateNotPlannedClientError({
          verdictObj: {
            category: 'invalid_probe',
            rationale: 'Opaque cross-origin Script error with zero stack frames and no engine diagnostics.',
          },
          target: { title: pageCreated.title, body: pageCreated.body },
        });
        assert.equal(probeValid.ok, true, probeValid.error);

        // 2. Engine trap body MUST fail closed against not_planned even with invalid_probe category.
        const trapRes = await handleClientErrorReport(basePayload(), env);
        assert.equal(trapRes.ok, true);
        assert.equal(trapRes.action, 'created');
        const trapCreated = createdBodies.get(trapRes.issueNumber);
        const parsedTrap = parseClientErrorIssueBody(trapCreated.body);
        assert.equal(parsedTrap.bodyKind, 'engine-trap');
        assert.equal(parsedTrap.kind, 'engine-trap');
        const trapRejected = validateNotPlannedClientError({
          verdictObj: {
            category: 'invalid_probe',
            rationale: 'Attempted dismissal of engine trap report with concrete engine diagnostics.',
          },
          target: { title: trapCreated.title, body: trapCreated.body },
        });
        assert.equal(trapRejected.ok, false);
      },
    );
  });

  it('reconciles ADR-001 post-create duplicate races, persists merged-target occurrence notes, and paginates >100 comments for verdicts', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh',
      KILL_SWITCH_KV: ksKv,
    };
    const T0 = Date.now();
    const p = sanitizeClientErrorPayload(basePayload({ message: 'race-crash-unique' })).payload;
    const fp = await computeClientErrorFingerprint(p);
    const marker = `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`;

    // (a) Post-create duplicate race: initial search empty, post-create search reveals older open #701 -> closes new #705 as duplicate
    let searchCalls = 0;
    const patchedIssues = [];
    const postedComments = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_race', expires_at: new Date(T0 + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          if (u.includes('created%3A%3E%3D')) return Response.json({ total_count: 0, items: [] });
          searchCalls++;
          if (searchCalls === 1) return Response.json({ total_count: 0, items: [] });
          return Response.json({
            total_count: 2,
            items: [
              {
                number: 701,
                state: 'open',
                body: `${marker}\nolder`,
                created_at: new Date(T0 - 5000).toISOString(),
                user: { login: BOT_LOGINS.bridge, type: 'Bot' },
              },
              {
                number: 705,
                state: 'open',
                body: `${marker}\nnewer`,
                created_at: new Date(T0).toISOString(),
                user: { login: BOT_LOGINS.bridge, type: 'Bot' },
              },
            ],
          });
        }
        if (method === 'POST' && u.endsWith('/issues')) {
          return Response.json({ number: 705 });
        }
        if (method === 'GET' && u.endsWith('/issues/701')) {
          return Response.json({
            number: 701,
            state: 'open',
            body: `${marker}\n${updateClientErrorStatsBlock('older', {
              fingerprint: fp,
              count: 2,
              firstSeen: new Date(T0 - 5000).toISOString(),
              lastSeen: new Date(T0 - 5000).toISOString(),
              latestBuild: '2026.12.16-1',
              seenBuilds: ['2026.12.16-1'],
            })}`,
            created_at: new Date(T0 - 5000).toISOString(),
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          });
        }
        if (method === 'PATCH' && (u.endsWith('/issues/705') || u.endsWith('/issues/701'))) {
          patchedIssues.push({ u, body: JSON.parse(String(init.body)) });
          return Response.json({ number: u.endsWith('/issues/705') ? 705 : 701 });
        }
        if (method === 'POST' && u.includes('/comments')) {
          postedComments.push({ u, body: JSON.parse(String(init.body)).body });
          return Response.json({ id: 1 });
        }
        return Response.json({});
      },
      async () => {
        const res = await handleClientErrorReport(basePayload({ message: 'race-crash-unique' }), env, { nowMs: T0 });
        assert.equal(res.ok, true);
        assert.equal(res.action, 'deduped-race');
        assert.equal(res.issueNumber, 701);
        assert.equal(res.count, 3);
        assert.equal(res.closedDuplicate, 705);
        assert.equal(
          postedComments.some(
            (c) =>
              c.u.endsWith('/issues/705/comments') &&
              c.body.includes(`${BRIDGE_CONFIG.clientErrorDuplicatePrefix}target=#701 -->`),
          ),
          true,
        );
        assert.equal(
          patchedIssues.some(
            (x) => x.u.endsWith('/issues/705') && x.body.state === 'closed' && x.body.state_reason === 'not_planned',
          ),
          true,
        );
        const winnerPatch = patchedIssues.find((x) => x.u.endsWith('/issues/701'));
        assert.ok(winnerPatch, 'deduped-race MUST PATCH winner #701 stats block with incremented Occurrences');
        assert.equal(winnerPatch.body.body.includes('| Occurrences | 3 |'), true);
        assert.equal(winnerPatch.body.body.includes('2026.12.16-1'), true);
        assert.equal(winnerPatch.body.body.includes('2026.12.17-1'), true);
      },
    );

    // (a2) deduped-race winner PATCH failure (503) MUST NOT be swallowed as action:'created' or dispatch PM on duplicate!
    let raceFailSearch = 0;
    const raceFailComments = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_rf', expires_at: new Date(T0 + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          if (u.includes('created%3A%3E%3D')) return Response.json({ total_count: 0, items: [] });
          raceFailSearch++;
          if (raceFailSearch === 1) return Response.json({ total_count: 0, items: [] });
          return Response.json({
            total_count: 2,
            items: [
              { number: 701, state: 'open', body: `${marker}\nolder`, user: { login: BOT_LOGINS.bridge, type: 'Bot' } },
              { number: 706, state: 'open', body: `${marker}\nnewer`, user: { login: BOT_LOGINS.bridge, type: 'Bot' } },
            ],
          });
        }
        if (method === 'POST' && u.endsWith('/issues')) return Response.json({ number: 706 });
        if (method === 'GET' && u.endsWith('/issues/701')) {
          return Response.json({
            number: 701,
            state: 'open',
            body: `${marker}\nolder`,
            created_at: new Date(T0 - 5000).toISOString(),
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          });
        }
        if (method === 'PATCH' && u.endsWith('/issues/701')) {
          return new Response('upstream unavailable', { status: 503 });
        }
        if (method === 'POST' && u.includes('/comments')) {
          raceFailComments.push(u);
          return Response.json({ id: 1 });
        }
        return Response.json({});
      },
      async () => {
        const failRace = await handleClientErrorReport(basePayload({ message: 'race-crash-unique' }), env, {
          nowMs: T0,
        });
        assert.equal(failRace.ok, false, 'winner PATCH failure must propagate error, never return ok:true');
        assert.equal(failRace.action, 'error');
        assert.equal(failRace.retryable, true);
        assert.equal(
          raceFailComments.some((u) => u.endsWith('/issues/706/comments')),
          false,
          'must NEVER fall through to PM dispatch on duplicate #706 when winner PATCH fails',
        );
      },
    );

    // (a3) Live REST GET prevents stale Search eventual consistency from reverting Occurrences!
    const staleSearchPatches = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_stale', expires_at: new Date(T0 + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          // Search returns STALE Occurrences = 1!
          return Response.json({
            total_count: 1,
            items: [
              {
                number: 790,
                state: 'open',
                body: `${marker}\n${updateClientErrorStatsBlock('', {
                  fingerprint: fp,
                  count: 1,
                  firstSeen: new Date(T0 - 60_000).toISOString(),
                  lastSeen: new Date(T0 - 60_000).toISOString(),
                  latestBuild: '2026.12.17-1',
                  seenBuilds: ['2026.12.17-1'],
                })}`,
                created_at: new Date(T0 - 60_000).toISOString(),
                user: { login: BOT_LOGINS.bridge, type: 'Bot' },
              },
            ],
          });
        }
        if (method === 'GET' && u.endsWith('/issues/790')) {
          // Live REST GET has the fresh Occurrences = 2 and New-build hits metadata!
          return Response.json({
            number: 790,
            state: 'open',
            body: `${marker}\n${updateClientErrorStatsBlock('', {
              fingerprint: fp,
              count: 2,
              firstSeen: new Date(T0 - 60_000).toISOString(),
              lastSeen: new Date(T0 - 5_000).toISOString(),
              latestBuild: '2026.12.17-1',
              seenBuilds: ['2026.12.17-1'],
              newBuildHits: { version: '2026.12.17-1', count: 2 },
            })}`,
            created_at: new Date(T0 - 60_000).toISOString(),
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          });
        }
        if (method === 'GET' && u.includes('/issues/790/comments')) {
          return Response.json([
            {
              id: 1,
              user: { login: BOT_LOGINS.bridge, type: 'Bot' },
              body: `${BRIDGE_CONFIG.dispatchMarkerPrefix}{"target":"pm","issue":790,"mode":"client-error","idempotency_key":"pm:client-error:790"} -->`,
            },
          ]);
        }
        if (method === 'PATCH' && u.endsWith('/issues/790')) {
          staleSearchPatches.push(JSON.parse(String(init.body)).body);
          return Response.json({ number: 790 });
        }
        return Response.json({});
      },
      async () => {
        const res = await handleClientErrorReport(basePayload({ message: 'race-crash-unique' }), env, { nowMs: T0 });
        assert.equal(res.ok, true);
        assert.equal(res.action, 'updated-stats');
        assert.equal(res.count, 3, 'live REST GET count=2 must increment to 3, never revert from stale Search count=1');
        assert.equal(staleSearchPatches.length, 1);
        assert.equal(staleSearchPatches[0].includes('| Occurrences | 3 |'), true);
        assert.equal(
          staleSearchPatches[0].includes('| New-build hits | `2026.12.17-1=2` |'),
          true,
          'live open issue PATCH must preserve existing New-build hits metadata',
        );
      },
    );

    // (a4) Higher-duplicate merge: PATCH surviving #701 BEFORE closing higher #709!
    // If PATCH #701 fails (503), #709 MUST stay open (never closed with lost Occurrences);
    // once PATCH succeeds, #701 persists merged Occurrences (1 + 3 = 4) and #709 is closed!
    let failSurvivorPatch = true;
    const higherOps = [];
    const liveHigher709 = {
      number: 709,
      state: 'open',
      body: `${marker}\n${updateClientErrorStatsBlock('dup', {
        fingerprint: fp,
        count: 3,
        firstSeen: new Date(T0 - 5000).toISOString(),
        lastSeen: new Date(T0 - 2000).toISOString(),
        latestBuild: '2026.12.17-1',
        seenBuilds: ['2026.12.17-1'],
      })}`,
      created_at: new Date(T0 - 5000).toISOString(),
      user: { login: BOT_LOGINS.bridge, type: 'Bot' },
    };
    const runHigherDupScenario = async () => {
      let sCalls = 0;
      return withMockFetch(
        async (url, init) => {
          const u = String(url);
          const method = init?.method ?? 'GET';
          if (u.includes('/access_tokens')) {
            return Response.json({ token: 'ghs_hi', expires_at: new Date(T0 + 3600_000).toISOString() });
          }
          if (u.includes('/search/issues')) {
            if (u.includes('created%3A%3E%3D')) return Response.json({ total_count: 0, items: [] });
            sCalls++;
            if (sCalls === 1) return Response.json({ total_count: 0, items: [] });
            return Response.json({
              total_count: 2,
              items: [
                {
                  number: 701,
                  state: 'open',
                  body: `${marker}\nsurvivor`,
                  user: { login: BOT_LOGINS.bridge, type: 'Bot' },
                },
                liveHigher709,
              ],
            });
          }
          if (method === 'POST' && u.endsWith('/issues')) return Response.json({ number: 701 });
          if (method === 'GET' && u.endsWith('/issues/709')) return Response.json(liveHigher709);
          if (method === 'PATCH' && u.endsWith('/issues/701')) {
            const parsed = JSON.parse(String(init.body));
            higherOps.push({ op: 'patch-survivor', body: parsed.body });
            if (failSurvivorPatch) return new Response('transient 503', { status: 503 });
            return Response.json({ number: 701 });
          }
          if (method === 'PATCH' && u.endsWith('/issues/709')) {
            higherOps.push({ op: 'close-higher-709', body: JSON.parse(String(init.body)) });
            return Response.json({ number: 709, state: 'closed' });
          }
          if (method === 'POST' && u.includes('/comments')) {
            higherOps.push({ op: 'comment', u });
            return Response.json({ id: 1 });
          }
          return Response.json({});
        },
        () => handleClientErrorReport(basePayload({ message: 'race-crash-unique' }), env, { nowMs: T0 }),
      );
    };
    const hiFail = await runHigherDupScenario();
    assert.equal(hiFail.ok, false);
    assert.equal(hiFail.retryable, true);
    assert.equal(
      higherOps.some((x) => x.op === 'close-higher-709'),
      false,
      'higher duplicate #709 MUST NOT be closed when survivor PATCH fails',
    );
    higherOps.length = 0;
    failSurvivorPatch = false;
    const hiOk = await runHigherDupScenario();
    assert.equal(hiOk.ok, true);
    assert.equal(hiOk.issueNumber, 701);
    assert.equal(hiOk.count, 4, 'surviving #701 must persist 1 + 3 = 4 merged Occurrences');
    assert.deepEqual(hiOk.closedDuplicates, [709]);
    assert.equal(higherOps[0].op, 'patch-survivor', 'survivor PATCH must precede closing higher duplicate');
    assert.equal(higherOps[0].body.includes('| Occurrences | 4 |'), true);
    assert.equal(
      higherOps.some((x) => x.op === 'close-higher-709'),
      true,
    );

    // (b) & (c) Closed issue with >100 comments (verdict will_fix_at_other_issues on page 2 targeting open #850)
    // -> updates live stats on each repeat without shadow KV throttling (ADR-017 lossless Occurrences).
    const target850Comments = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_merge', expires_at: new Date(T0 + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          return Response.json({
            total_count: 1,
            items: [
              {
                number: 710,
                state: 'closed',
                state_reason: 'completed',
                body: `${marker}\n${updateClientErrorStatsBlock('', {
                  fingerprint: fp,
                  count: 2,
                  firstSeen: new Date(T0 - 7200_000).toISOString(),
                  lastSeen: new Date(T0 - 7200_000).toISOString(),
                  latestBuild: '2026.12.17-1',
                  seenBuilds: ['2026.12.17-1'],
                })}`,
                created_at: new Date(T0 - 7200_000).toISOString(),
                closed_at: new Date(T0 - 3600_000).toISOString(),
                user: { login: BOT_LOGINS.bridge, type: 'Bot' },
              },
            ],
          });
        }
        if (method === 'GET' && u.endsWith('/issues/710')) {
          return Response.json({
            number: 710,
            state: 'closed',
            state_reason: 'completed',
            body: `${marker}\n${updateClientErrorStatsBlock('', {
              fingerprint: fp,
              count: 2,
              firstSeen: new Date(T0 - 7200_000).toISOString(),
              lastSeen: new Date(T0 - 7200_000).toISOString(),
              latestBuild: '2026.12.17-1',
              seenBuilds: ['2026.12.17-1'],
            })}`,
            created_at: new Date(T0 - 7200_000).toISOString(),
            closed_at: new Date(T0 - 3600_000).toISOString(),
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          });
        }
        if (method === 'GET' && u.includes('/issues/710/comments?per_page=100&page=1')) {
          return Response.json(
            Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              user: { login: 'someone', type: 'User' },
              body: `noise-${i}`,
            })),
          );
        }
        if (method === 'GET' && u.includes('/issues/710/comments?per_page=100&page=2')) {
          return Response.json([
            {
              id: 101,
              user: { login: BOT_LOGINS.worker, type: 'Bot' },
              body: '<!-- harness-v3:client-error:verdict=will_fix_at_other_issues -->\n<!-- harness-v3:client-error:linked issues=#850 -->',
            },
          ]);
        }
        if (method === 'GET' && u.endsWith('/issues/850')) {
          return Response.json({ number: 850, state: 'open', body: 'Target fix task' });
        }
        if (method === 'GET' && u.includes('/issues/850/comments')) {
          return Response.json(target850Comments);
        }
        if (method === 'POST' && u.endsWith('/issues/850/comments')) {
          const b = JSON.parse(String(init.body)).body;
          target850Comments.push({
            id: 500,
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
            body: b,
            created_at: new Date(T0).toISOString(),
          });
          return Response.json({ id: 500 });
        }
        if (method === 'PATCH' && u.endsWith('/issues/comments/500')) {
          const b = JSON.parse(String(init.body)).body;
          target850Comments[0] = { ...target850Comments[0], body: b };
          return Response.json({ id: 500 });
        }
        return Response.json({});
      },
      async () => {
        const m1 = await handleClientErrorReport(basePayload({ message: 'race-crash-unique' }), env, { nowMs: T0 });
        assert.equal(m1.ok, true);
        assert.equal(m1.action, 'merged-target-updated');
        assert.equal(m1.targetIssue, 850);
        assert.equal(m1.count, 3);
        assert.equal(
          target850Comments[0].body.includes(`${BRIDGE_CONFIG.clientErrorMergedPrefix}fingerprint=${fp} from=#710 -->`),
          true,
        );

        // Repeat merged-target hit durably PATCHes comment count 3 -> 4 (zero lost occurrences, ZERO KV!)
        const m2 = await handleClientErrorReport(basePayload({ message: 'race-crash-unique' }), env, {
          nowMs: T0 + 10 * 60_000,
        });
        assert.equal(m2.ok, true);
        assert.equal(m2.action, 'merged-target-updated');
        assert.equal(m2.targetIssue, 850);
        assert.equal(m2.count, 4);
        assert.equal(target850Comments[0].body.includes('count=4'), true);
      },
    );

    // (d) Transient 502 on PM dispatch comment POST returns ok:false + retryable:true; next hit redrives PM dispatch!
    let pmPostAttempts = 0;
    const retryIssues = new Map();
    const retryComments = new Map();
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_502', expires_at: new Date(T0 + 3600_000).toISOString() });
        }
        if (u.includes('/search/issues')) {
          if (u.includes('created%3A%3E%3D')) return Response.json({ total_count: 0, items: [] });
          return Response.json({ total_count: retryIssues.size, items: [...retryIssues.values()] });
        }
        if (method === 'POST' && u.endsWith('/issues')) {
          const parsed = JSON.parse(String(init.body));
          retryIssues.set(780, {
            number: 780,
            state: 'open',
            body: parsed.body,
            created_at: new Date(T0).toISOString(),
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          });
          retryComments.set(780, []);
          return Response.json({ number: 780 });
        }
        if (method === 'GET' && u.endsWith('/issues/780')) {
          return Response.json(retryIssues.get(780));
        }
        if (method === 'GET' && u.includes('/issues/780/comments')) {
          return Response.json(retryComments.get(780) ?? []);
        }
        if (method === 'POST' && u.endsWith('/issues/780/comments')) {
          pmPostAttempts++;
          if (pmPostAttempts === 1) {
            return new Response('bad gateway', { status: 502 });
          }
          const body = JSON.parse(String(init.body)).body;
          retryComments.get(780).push({
            id: pmPostAttempts,
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
            body,
            created_at: new Date(T0 + 10_000).toISOString(),
          });
          return Response.json({ id: pmPostAttempts });
        }
        return Response.json({});
      },
      async () => {
        const failRes = await handleClientErrorReport(basePayload({ message: 'pm-502-retry-case' }), env, {
          nowMs: T0,
        });
        assert.equal(failRes.ok, false);
        assert.equal(failRes.action, 'error');
        assert.equal(failRes.retryable, true);
        assert.equal(pmPostAttempts, 1);

        // Next report finds open #780 with 0 PM dispatch comments, redrives PM dispatch, AND increments Occurrences!
        const okRes = await handleClientErrorReport(basePayload({ message: 'pm-502-retry-case' }), env, {
          nowMs: T0 + 10_000,
        });
        assert.equal(okRes.ok, true);
        assert.equal(okRes.action, 'updated-stats');
        assert.equal(okRes.issueNumber, 780);
        assert.equal(okRes.count, 2);
        assert.equal(pmPostAttempts, 2);
        assert.equal((retryComments.get(780) ?? []).length, 1);
      },
    );
  });
});
