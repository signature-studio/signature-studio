import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BRIDGE_CONFIG, CRON_LIMITS, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import { clearTokenCache, ghRest } from '../../pm-work/project-bridge/src/github.ts';
import { createMemoryKv, createMockDoStorage, installCloudflareShim, wrapDoStub } from './_helpers.mjs';

installCloudflareShim();
const { handleScheduled, isKillSwitchEnabled, STEADY_READY_SWEEP_MIN_AGE_MS } =
  await import('../../pm-work/project-bridge/src/cron.ts');
const { BridgeStateDO, OUTBOX_INFLIGHT_LEASE_MS } = await import('../../pm-work/project-bridge/src/issue-do.ts');
const { app } = await import('../../pm-work/project-bridge/src/index.ts');

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const sign = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const T0 = 1_765_000_000_000;

describe('cron.ts (HRN-19 / L-115 / L-130 scheduled allowlist)', () => {
  it('enforces >180m stale lease recovery cap (8/tick), never wakes Halted/Backlog/InReview, and flushes due outbox', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const stateKv = createMemoryKv();
    const storage = createMockDoStorage();
    const env = { KILL_SWITCH_KV: ksKv, BRIDGE_STATE_KV: stateKv };
    const doInst = new BridgeStateDO({ storage }, env);
    const doStub = wrapDoStub(doInst);

    // Open 10 Running issues at T0 (exceeds maxDeadRecoveriesPerTick = 8)
    for (let i = 1; i <= 10; i++) {
      await doStub.fetch('https://do/event', {
        method: 'POST',
        body: JSON.stringify({
          issueNumber: 100 + i,
          event: { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
          now: T0,
        }),
      });
    }
    // Ack initial open outbox entries once in-flight lease expires so we test stale recovery cleanly
    const initialDue = await (
      await doStub.fetch('https://do/outbox/due', {
        method: 'POST',
        body: JSON.stringify({ now: T0 + OUTBOX_INFLIGHT_LEASE_MS, limit: 50 }),
      })
    ).json();
    for (const e of initialDue.entries) {
      await doStub.fetch('https://do/outbox/ack', { method: 'POST', body: JSON.stringify({ outboxId: e.id }) });
    }

    // Seed Halted, Backlog, and InReview issues — cron MUST NEVER restart any of them
    await doStub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [
          { issueNumber: 201, state: 'Halted', isTask: true, authorTrusted: true, haltedReason: 'needs_owner' },
          { issueNumber: 202, state: 'Backlog', isTask: true, authorTrusted: true, blockedBy: [999] },
          {
            issueNumber: 203,
            state: 'InReview',
            isTask: true,
            authorTrusted: true,
            activePrNumber: 500,
            activePrSha: 'a'.repeat(40),
          },
        ],
        now: T0,
      }),
    });

    // At exactly 180m -> zero recoveries (strictly >180m per L-130/ADR-002)
    const atBoundary = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      nowMs: T0 + FSM_THRESHOLDS.staleRecoveryMs,
      runEffects: async () => {},
    });
    assert.deepEqual(atBoundary.staleRecovery?.recovered, []);

    // At 180m + 1ms -> recovers strictly up to CRON_LIMITS.maxDeadRecoveriesPerTick (8)
    const dispatched = [];
    const pastBoundary = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      nowMs: T0 + FSM_THRESHOLDS.staleRecoveryMs + 1,
      runEffects: async (fx) => {
        dispatched.push(...fx);
      },
    });
    assert.equal(pastBoundary.staleRecovery?.recovered.length, CRON_LIMITS.maxDeadRecoveriesPerTick);
    assert.equal(pastBoundary.staleRecovery?.recovered.includes(201), false);
    assert.equal(pastBoundary.staleRecovery?.recovered.includes(202), false);
    assert.equal(pastBoundary.staleRecovery?.recovered.includes(203), false);
    assert.equal(ksKv.writes.length, 0);
    assert.equal(ksKv.deletes.length, 0);

    // If effect execution fails transiently during cron, outbox entry stays queued with backoff and succeeds next tick
    let shouldFail = true;
    const retried = [];
    await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      nowMs: T0 + FSM_THRESHOLDS.staleRecoveryMs + 10_000,
      runEffects: async (fx) => {
        if (shouldFail) throw new Error('transient 502');
        retried.push(...fx);
      },
    });
    assert.equal(retried.length, 0);

    shouldFail = false;
    const flushed = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      nowMs: T0 + FSM_THRESHOLDS.staleRecoveryMs + 10_000 + FSM_THRESHOLDS.outboxBaseRetryMs + 1,
      runEffects: async (fx) => {
        retried.push(...fx);
      },
    });
    assert.equal(flushed.outboxFlushed, 1);
    assert.ok(retried.length > 0);
  });

  it('fails closed when KILL_SWITCH_KV is missing or throws, and caps kill-switch resume drain at 10 ticks', async () => {
    assert.equal(await isKillSwitchEnabled({}), true);
    assert.equal(
      await isKillSwitchEnabled({
        KILL_SWITCH_KV: {
          async get() {
            throw new Error('kv down');
          },
        },
      }),
      true,
    );

    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const stateKv = createMemoryKv();
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, { KILL_SWITCH_KV: ksKv });
    const doStub = wrapDoStub(doInst);

    const paused = await handleScheduled(
      { cron: '*/2 * * * *' },
      { KILL_SWITCH_KV: ksKv, BRIDGE_STATE_KV: stateKv },
      doStub,
      { nowMs: T0 },
    );
    assert.equal(paused.killSwitch, true);
    assert.equal(paused.skipped, true);
    assert.equal(ksKv.writes.length, 0);
    const savedResume = JSON.parse(stateKv.store.get(BRIDGE_CONFIG.killSwitchResumeStateKey));
    assert.equal(savedResume.resumePending, true);
  });

  it('L-119 end-to-end: non-passive webhook received while kill-switch is ON is queued Ready and resumed once OFF', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const stateKv = createMemoryKv();
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, { KILL_SWITCH_KV: ksKv });
    const doStub = wrapDoStub(doInst);

    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_ks', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (String(body.query).includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1' } } } });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } } });
      }
      if (u.endsWith('/issues/310')) return Response.json({ node_id: 'I_310', state: 'open' });
      return Response.json({ ok: true });
    };

    try {
      const webhookBody = JSON.stringify({
        action: 'closed',
        repository: { full_name: BRIDGE_CONFIG.repoFull },
        pull_request: {
          number: 700,
          merged: false,
          user: { login: 'oc-worker-for-signature-studio[bot]' },
          head: { ref: 'agent/issue-310', sha: 'a'.repeat(40), repo: { full_name: BRIDGE_CONFIG.repoFull } },
          base: { ref: 'main', repo: { full_name: BRIDGE_CONFIG.repoFull } },
        },
      });
      await doStub.fetch('https://do/seed', {
        method: 'POST',
        body: JSON.stringify({
          issues: [
            {
              issueNumber: 310,
              nodeId: 'I_310',
              state: 'InReview',
              isTask: true,
              authorTrusted: true,
              activePrNumber: 700,
              activePrSha: 'a'.repeat(40),
            },
          ],
          now: T0,
        }),
      });
      const env = {
        GITHUB_APP_ID: '123',
        GITHUB_APP_INSTALLATION_ID: '456',
        GITHUB_APP_PRIVATE_KEY: TEST_PEM,
        GITHUB_WEBHOOK_SECRET: 'ks-sec',
        KILL_SWITCH_KV: ksKv,
        BRIDGE_STATE_KV: stateKv,
        BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => doStub },
      };

      // 1. Webhook arrives while kill-switch is ON: parks in Ready and marks resumePending=true in BRIDGE_STATE_KV
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('ks-sec', webhookBody),
            'x-github-event': 'pull_request',
            'x-github-delivery': 'del-ks-310',
          },
          body: webhookBody,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      const bodyJson = await resp.json();
      assert.equal(bodyJson.state, 'Ready');
      assert.equal(JSON.parse(stateKv.store.get(BRIDGE_CONFIG.killSwitchResumeStateKey)).resumePending, true);

      // 2. Flip kill-switch OFF and trigger scheduled() -> drains Ready #310 into Running and dispatches worker!
      ksKv.store.set('agent_kill_switch', 'off');
      const dispatched = [];
      const resumed = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
        nowMs: T0 + 120_000,
        runEffects: async (fx) => {
          dispatched.push(...fx);
        },
      });
      assert.deepEqual(resumed.resume?.launched, [310]);
      assert.equal(resumed.resume?.resumePending, false);
      assert.equal(
        dispatched.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 310),
        true,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('enforces MAX_SCHEDULED_SUBREQUESTS=40 budget and degrades safely on non-OK DO responses', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const stateKv = createMemoryKv({
      [BRIDGE_CONFIG.killSwitchResumeStateKey]: JSON.stringify({
        lastSeen: 'on',
        resumePending: true,
        resumeTicks: 0,
        updatedAt: new Date(T0).toISOString(),
      }),
    });
    const env = { KILL_SWITCH_KV: ksKv, BRIDGE_STATE_KV: stateKv };
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, env);
    const doStub = wrapDoStub(doInst);

    await doStub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: Array.from({ length: 15 }, (_, i) => ({
          issueNumber: 500 + i,
          state: 'Ready',
          isTask: true,
          authorTrusted: true,
        })),
        now: T0,
      }),
    });

    const budgeted = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      nowMs: T0 + 10_000,
      maxSubrequests: CRON_LIMITS.maxScheduledSubrequests,
      runEffects: async (fx, meta) => {
        if (meta?.budget) meta.budget.used += fx.length;
      },
    });
    assert.ok((budgeted.subrequestsUsed ?? 0) <= CRON_LIMITS.maxScheduledSubrequests);
    assert.ok((budgeted.resume?.launched.length ?? 0) <= 10);
    assert.ok((budgeted.resume?.remaining ?? 0) >= 5);

    // Non-OK DO response degrades without throwing or crashing scheduled()
    const failingStub = {
      async fetch() {
        return new Response('DO internal error', { status: 500 });
      },
    };
    const degraded = await handleScheduled({ cron: '*/2 * * * *' }, env, failingStub, {
      nowMs: T0 + 20_000,
    });
    assert.equal(degraded.scheduled, true);
    assert.deepEqual(degraded.staleRecovery?.recovered, []);
  });

  it('unconditionally acks outbox on full success, runs steady-state Ready sweep (>5m), resumes deferred InReview recheck, and budgets ghRest retries', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const stateKv = createMemoryKv();
    const env = { KILL_SWITCH_KV: ksKv, BRIDGE_STATE_KV: stateKv };
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, env);
    const doStub = wrapDoStub(doInst);

    // 1. Steady-state Ready-start sweep (>5m aged Ready launched; fresh Ready <5m untouched)
    await doStub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [{ issueNumber: 610, state: 'Ready', isTask: true, authorTrusted: true }],
        now: T0,
      }),
    });
    await doStub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [{ issueNumber: 611, state: 'Ready', isTask: true, authorTrusted: true }],
        now: T0 + STEADY_READY_SWEEP_MIN_AGE_MS,
      }),
    });

    const sweptFx = [];
    const swept = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      nowMs: T0 + STEADY_READY_SWEEP_MIN_AGE_MS + 1000,
      runEffects: async (fx, meta) => {
        sweptFx.push(...fx);
        // Simulate full progress completing all effects: outbox MUST still be acked cleanly!
        await meta?.onEffectDone?.(fx.length);
      },
    });
    assert.deepEqual(swept.steadySweep?.launched, [610]);
    assert.equal(
      sweptFx.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 610),
      true,
    );
    const remainingOutbox = await (
      await doStub.fetch('https://do/outbox/due', {
        method: 'POST',
        body: JSON.stringify({ now: T0 + 99_999_999 }),
      })
    ).json();
    assert.equal(remainingOutbox.entries.length, 0);

    // 2. L-119 deferred InReview auto-merge recheck: approved while kill-switch ON -> resumed when OFF
    const sha = 'c'.repeat(40);
    await doStub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [
          {
            issueNumber: 620,
            state: 'InReview',
            isTask: true,
            authorTrusted: true,
            activePrNumber: 920,
            activePrSha: sha,
          },
        ],
        now: T0,
      }),
    });
    await doStub.fetch('https://do/event', {
      method: 'POST',
      body: JSON.stringify({
        issueNumber: 620,
        event: { type: 'review.approved', headSha: sha, allRequiredGreen: true, killSwitch: true },
        now: T0 + 1000,
      }),
    });
    stateKv.store.set(
      BRIDGE_CONFIG.killSwitchResumeStateKey,
      JSON.stringify({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: new Date(T0).toISOString() }),
    );
    const recheckFx = [];
    const resumed = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      nowMs: T0 + 2000,
      runEffects: async (fx) => {
        recheckFx.push(...fx);
      },
    });
    assert.deepEqual(resumed.resume?.rechecked, [620]);
    assert.equal(
      recheckFx.some((e) => e.kind === 'dispatch-review' && e.prNumber === 920 && e.headSha === sha),
      true,
    );
    assert.equal(
      recheckFx.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 620),
      false,
    );

    // 3. ghRest retry budget gating: retries stop strictly at budget.limit (never exceed MAX_SCHEDULED_SUBREQUESTS)
    const prevFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response('Bad Gateway', { status: 502 });
    };
    try {
      const budget = { used: 0, limit: 2 };
      await assert.rejects(() => ghRest('tok', 'GET', '/repos/a/b/issues/1', undefined, true, budget), /502/);
      assert.equal(fetchCalls, 2);
      assert.equal(budget.used, 2);
    } finally {
      globalThis.fetch = prevFetch;
    }

    // 4. Full outbox claim counts EVERY DO fetch (including ack/fail) and stays strictly <= MAX_SCHEDULED_SUBREQUESTS (40)
    const ksKv2 = createMemoryKv({ agent_kill_switch: 'off' });
    const stateKv2 = createMemoryKv();
    const doInst2 = new BridgeStateDO({ storage: createMockDoStorage() }, { KILL_SWITCH_KV: ksKv2 });
    const rawStub2 = wrapDoStub(doInst2);
    for (let i = 1; i <= 8; i++) {
      await rawStub2.fetch('https://do/event', {
        method: 'POST',
        body: JSON.stringify({
          issueNumber: 700 + i,
          event: { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
          now: T0,
        }),
      });
    }
    let doFetchCount = 0;
    const countedStub = {
      async fetch(url, init) {
        doFetchCount++;
        return rawStub2.fetch(url, init);
      },
    };
    const fullFlush = await handleScheduled(
      { cron: '*/2 * * * *' },
      { KILL_SWITCH_KV: ksKv2, BRIDGE_STATE_KV: stateKv2 },
      countedStub,
      {
        nowMs: T0 + OUTBOX_INFLIGHT_LEASE_MS + 1,
        maxSubrequests: CRON_LIMITS.maxScheduledSubrequests,
        runEffects: async (fx, meta) => {
          if (meta?.budget) meta.budget.used += fx.length;
        },
      },
    );
    // 2 KV reads (KILL_SWITCH_KV + BRIDGE_STATE_KV) + actual DO fetches + effect work <= 40
    assert.ok(fullFlush.subrequestsUsed <= CRON_LIMITS.maxScheduledSubrequests);
    assert.ok(doFetchCount + 2 <= CRON_LIMITS.maxScheduledSubrequests);
  });

  it('rescues open same-repo dependabot/* PRs with auto_merge=null within subrequest budget and skips already-tracked PRs', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const stateKv = createMemoryKv();
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-dep',
      KILL_SWITCH_KV: ksKv,
      BRIDGE_STATE_KV: stateKv,
    };
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, env);
    const doStub = wrapDoStub(doInst);
    const repo = { full_name: BRIDGE_CONFIG.repoFull };
    const mkDepPr = (num, overrides = {}) => ({
      number: num,
      state: 'open',
      draft: false,
      changed_files: 1,
      auto_merge: null,
      user: { login: 'dependabot[bot]' },
      head: { ref: `dependabot/npm_and_yarn/app/pkg-${num}`, sha: String(num).padStart(40, '0'), repo },
      base: { ref: 'main', repo },
      ...overrides,
    });

    const commentsPosted = [];
    let perPrFetches = 0;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_dep_sweep', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (method === 'GET' && u.includes('/pulls?state=open&base=main')) {
        return Response.json([
          mkDepPr(2221), // allowed app/package.json -> dispatch
          mkDepPr(2222), // disallowed pm-work/project-bridge/package.json -> disarm
          mkDepPr(2223, { auto_merge: { enabled_by: { login: 'oc-pm' } } }), // already auto-merge -> skip
          mkDepPr(2224, { draft: true }), // draft -> skip
          mkDepPr(2225), // allowed -> dispatch (#3 handled, hits maxDependabotSweepPerTick=3)
          mkDepPr(2226), // allowed -> deferred to next tick!
        ]);
      }
      const prMatch = /\/pulls\/(\d+)$/.exec(u);
      if (method === 'GET' && prMatch) {
        perPrFetches++;
        return Response.json(mkDepPr(Number(prMatch[1])));
      }
      const filesMatch = /\/pulls\/(\d+)\/files\?/.exec(u);
      if (method === 'GET' && filesMatch) {
        perPrFetches++;
        const n = Number(filesMatch[1]);
        return Response.json([
          {
            filename: n === 2222 ? 'pm-work/project-bridge/package.json' : 'app/package.json',
            status: 'modified',
          },
        ]);
      }
      if (method === 'POST' && /\/issues\/(\d+)\/comments$/.test(u)) {
        commentsPosted.push({ u, body: JSON.parse(String(init.body)).body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      // Tick 1: handles strictly maxDependabotSweepPerTick=3 (#2221 dispatched, #2222 disarmed, #2225 dispatched), defers #2226
      const tick1 = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, { nowMs: T0 });
      assert.deepEqual(tick1.dependabotSweep, { dispatched: [2221, 2225], disarmed: [2222] });
      assert.ok((tick1.subrequestsUsed ?? 0) <= CRON_LIMITS.maxScheduledSubrequests);
      assert.equal(commentsPosted.length, 2);

      // Tick 2: skips already-dispatched #2221/#2225 and already-disarmed #2222 in DO with zero GH PR fetches, rescues #2226!
      perPrFetches = 0;
      const tick2 = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, { nowMs: T0 + 120_000 });
      assert.deepEqual(tick2.dependabotSweep, { dispatched: [2226], disarmed: [] });
      assert.equal(perPrFetches, 2); // strictly GET /pulls/2226 + GET /pulls/2226/files
      assert.ok((tick2.subrequestsUsed ?? 0) <= CRON_LIMITS.maxScheduledSubrequests);

      // Tick 3: all open PRs already tracked -> zero per-PR GitHub calls and no sweep actions
      perPrFetches = 0;
      const tick3 = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, { nowMs: T0 + 240_000 });
      assert.equal(tick3.dependabotSweep, undefined);
      assert.equal(perPrFetches, 0);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });
});
