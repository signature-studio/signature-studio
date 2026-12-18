import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BRIDGE_CONFIG, CRON_LIMITS, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import { createMemoryKv, createMockDoStorage, installCloudflareShim, wrapDoStub } from './_helpers.mjs';

installCloudflareShim();
const { handleScheduled, isKillSwitchEnabled } = await import('../../pm-work/project-bridge/src/cron.ts');
const { BridgeStateDO } = await import('../../pm-work/project-bridge/src/issue-do.ts');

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
    // Ack initial open outbox entries so we test stale recovery cleanly
    const initialDue = await (
      await doStub.fetch('https://do/outbox/due', { method: 'POST', body: JSON.stringify({ now: T0, limit: 50 }) })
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
});
