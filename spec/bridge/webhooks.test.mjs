import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  CRON_LIMITS,
  resolveDispatchMode,
} from '../../pm-work/project-bridge/src/config.ts';
import { parseDispatch } from '../../tools/harness/dispatch.mjs';
import { dispatchWorkflow, formatDispatchComment } from '../../pm-work/project-bridge/src/github.ts';
import { createMemoryKv, createMockDoStorage, installCloudflareShim, wrapDoStub } from './_helpers.mjs';

installCloudflareShim();
const { normalizeWebhook, parseStructuredReport, verifyHmacSha256 } =
  await import('../../pm-work/project-bridge/src/webhooks.ts');
const { handleScheduled, isKillSwitchEnabled } = await import('../../pm-work/project-bridge/src/cron.ts');
const { BridgeStateDO } = await import('../../pm-work/project-bridge/src/issue-do.ts');
const { app } = await import('../../pm-work/project-bridge/src/index.ts');

const sign = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const SHA40 = 'a'.repeat(40);
const REPO = { full_name: BRIDGE_CONFIG.repoFull };

describe('webhooks.ts, cron.ts, routing & architectural invariants', () => {
  it('verifies HMAC-SHA256 signatures strictly and rejects tampering', async () => {
    const secret = 'top-secret-webhook-key';
    const body = JSON.stringify({ ok: true });
    const sig = sign(secret, body);
    assert.equal(await verifyHmacSha256(secret, body, sig), true);
    assert.equal(await verifyHmacSha256(secret, `${body} `, sig), false);
    assert.equal(await verifyHmacSha256('wrong', body, sig), false);
    assert.equal(await verifyHmacSha256(secret, body, 'sha1=deadbeef'), false);
    assert.equal(await verifyHmacSha256(undefined, body, sig), false);
  });

  it('normalizes GitHub webhooks and enforces trusted-operator & Path B #1264 report contracts', () => {
    // Issue opened with blockers
    const opened = normalizeWebhook(
      'issues',
      {
        action: 'opened',
        repository: REPO,
        issue: {
          number: 77,
          node_id: 'I_77',
          type: { name: 'Task' },
          user: { login: 'pycabbage' },
          body: 'Blocked by #12, #34\nDo work.',
        },
      },
      false,
      'del-77',
    );
    assert.equal(opened.kind, 'issue-event');
    assert.equal(opened.event.type, 'issue.opened');
    assert.equal(opened.event.authorTrusted, true);
    assert.deepEqual(opened.event.blockedBy, [12, 34]);

    // Trusted operator @oc-bridge reset vs untrusted user
    const resetOk = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: 'pycabbage' },
        issue: { number: 77, state: 'open' },
        comment: { body: '@oc-bridge reset' },
      },
      false,
    );
    assert.equal(resetOk.kind, 'issue-event');
    assert.equal(resetOk.event.type, 'operator.reset');

    const untrusted = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: 'random-outsider' },
        issue: { number: 77, state: 'open' },
        comment: { body: '@oc-bridge reset' },
      },
      false,
    );
    assert.equal(untrusted.kind, 'ignore');

    // Path B #1264 structured report comment from oc-worker[bot]
    const workerFail = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker },
        issue: { number: 77, state: 'open' },
        comment: {
          body: `<!-- harness-v3:report {"event":"worker.failed","issue":77,"attempt":2,"idempotency_key":"worker:77:2","run_id":999,"stage":"judge","signature":"0123456789abcdef"} -->\nHuman log`,
        },
      },
      false,
    );
    assert.equal(workerFail.kind, 'issue-event');
    assert.equal(workerFail.event.type, 'worker.failed');
    assert.equal(workerFail.event.stage, 'judge');
    assert.equal(workerFail.event.summary, '0123456789abcdef');

    // Spoofed cross-issue report rejected
    const spoofed = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker },
        issue: { number: 77, state: 'open' },
        comment: {
          body: `<!-- harness-v3:report {"event":"worker.failed","issue":88,"stage":"agent","signature":"0123456789abcdef"} -->`,
        },
      },
      false,
    );
    assert.equal(spoofed.kind, 'ignore');

    // Spoofed nested TransitionEvent passthrough with self-asserted trust/killSwitch is strictly REJECTED
    assert.equal(
      parseStructuredReport(
        {
          issueNumber: 77,
          event: { type: 'operator.reset', senderTrusted: true },
        },
        77,
        true,
      ),
      null,
    );
    assert.equal(
      parseStructuredReport(
        {
          issue: 77,
          event: { type: 'review.approved', headSha: SHA40, allRequiredGreen: true },
        },
        77,
        true,
      ),
      null,
    );
    // Server-read killSwitch ALWAYS overrides report payload
    const reportWithKs = parseStructuredReport(
      {
        event: 'worker.failed',
        issue: 77,
        stage: 'agent',
        signature: '0123456789abcdef',
        killSwitch: false,
      },
      77,
      true,
    );
    assert.equal(reportWithKs?.event.type, 'worker.failed');
    assert.equal(reportWithKs?.event.killSwitch, true);

    // pull_request_review approved returns review-approved-agent (never hardcodes allRequiredGreen: true)
    const approved = normalizeWebhook(
      'pull_request_review',
      {
        action: 'submitted',
        repository: REPO,
        review: {
          user: { login: BOT_LOGINS.review },
          state: 'APPROVED',
          commit_id: SHA40,
        },
        pull_request: { number: 901, head: { ref: 'agent/issue-77', sha: SHA40 } },
      },
      false,
    );
    assert.equal(approved.kind, 'review-approved-agent');
    assert.equal(approved.prNumber, 901);

    // oc-pm review changes_requested
    const cr = normalizeWebhook(
      'pull_request_review',
      {
        action: 'submitted',
        repository: REPO,
        review: {
          user: { login: BOT_LOGINS.review },
          state: 'CHANGES_REQUESTED',
          commit_id: SHA40,
        },
        pull_request: { head: { ref: 'agent/issue-77', sha: SHA40 } },
      },
      false,
    );
    assert.equal(cr.kind, 'issue-event');
    assert.equal(cr.event.type, 'review.changes_requested');

    // Stacked agent PR (base = agent/issue-76) emits lifecycle events; Dependabot non-main base is ignored
    const stackedPr = normalizeWebhook(
      'pull_request',
      {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 902,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'agent/issue-76', repo: REPO },
        },
      },
      false,
    );
    assert.equal(stackedPr.kind, 'issue-event');
    assert.equal(stackedPr.event.type, 'worker.pr_opened');
    assert.equal(stackedPr.event.prNumber, 902);

    const depNonMain = normalizeWebhook(
      'pull_request',
      {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 903,
          draft: false,
          user: { login: BOT_LOGINS.dependabot },
          head: { ref: 'dependabot/npm/hono', sha: SHA40, repo: REPO },
          base: { ref: 'agent/issue-76', repo: REPO },
        },
      },
      false,
    );
    assert.equal(depNonMain.kind, 'ignore');

    // restack-conflict marker from oc-worker[bot] triggers merge-conflict recovery
    const restackConflict = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 77, state: 'open' },
        comment: { body: '<!-- harness-v3:restack-conflict pr=#902 --> Stacked child PR hit conflict.' },
      },
      false,
    );
    assert.equal(restackConflict.kind, 'issue-event');
    assert.equal(restackConflict.event.type, 'pr.conflict');

    // Dependabot check_suite conclusions: failure -> disarm, success -> recheck, skipped -> ignore
    for (const badConclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled', 'stale']) {
      const depFail = normalizeWebhook(
        'check_suite',
        {
          action: 'completed',
          repository: REPO,
          check_suite: {
            head_sha: SHA40,
            head_branch: 'dependabot/npm/hono',
            conclusion: badConclusion,
            pull_requests: [{ number: 45, head: { ref: 'dependabot/npm/hono' } }],
          },
        },
        false,
      );
      assert.equal(depFail.kind, 'dependabot');
      assert.equal(depFail.mode, 'disarm');
    }
    const depPass = normalizeWebhook(
      'check_suite',
      {
        action: 'completed',
        repository: REPO,
        check_suite: {
          head_sha: SHA40,
          head_branch: 'dependabot/npm/hono',
          conclusion: 'success',
          pull_requests: [{ number: 45, head: { ref: 'dependabot/npm/hono' } }],
        },
      },
      false,
    );
    assert.equal(depPass.kind, 'dependabot');
    assert.equal(depPass.mode, 'recheck');

    // issues reopened autostart obeys same trust gates
    const reopened = normalizeWebhook(
      'issues',
      {
        action: 'reopened',
        repository: REPO,
        issue: {
          number: 78,
          node_id: 'I_78',
          type: { name: 'Task' },
          user: { login: 'pycabbage' },
          body: 'Reopened task',
        },
      },
      false,
    );
    assert.equal(reopened.kind, 'issue-event');
    assert.equal(reopened.event.type, 'issue.reopened');
    assert.equal(reopened.event.authorTrusted, true);
  });

  it('emits exact Path B #1264 dispatch comment contract verified by tools/harness/dispatch.mjs', () => {
    const cases = [
      {
        payload: {
          target: 'worker',
          issue: 123,
          attempt: 3,
          model_tier: 'slow',
          reason: 'worker-judge-slow',
          idempotency_key: 'worker:123:3',
        },
        issue: { number: 123 },
      },
      {
        payload: {
          target: 'pm',
          issue: 124,
          mode: 'client-error',
          idempotency_key: 'pm:client-error:124',
        },
        issue: { number: 124 },
      },
      {
        payload: {
          target: 'dependabot-ci',
          pr: 45,
          head_sha: SHA40,
          idempotency_key: `dependabot:ci:45:${SHA40}`,
        },
        issue: { number: 45, pull_request: {} },
      },
      {
        payload: {
          target: 'review-recheck',
          pr: 46,
          head_sha: SHA40,
          mode: 'auto-merge',
          idempotency_key: `review:recheck:46:${SHA40}`,
        },
        issue: { number: 46, pull_request: {} },
      },
    ];
    for (const c of cases) {
      const comment = formatDispatchComment(c.payload);
      const parsed = parseDispatch({
        action: 'created',
        issue: c.issue,
        comment: {
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: comment,
        },
      });
      assert.equal(parsed.ok, true, `dispatch.mjs rejected ${c.payload.target}: ${parsed.reason}`);
      assert.equal(parsed.outputs.target, c.payload.target);
      assert.equal(parsed.outputs.idempotency_key, c.payload.idempotency_key);
    }
  });

  it('enforces L-111 (zero /collaborators/) and strictly read-only KILL_SWITCH_KV', async () => {
    const srcDir = join(process.cwd(), 'pm-work/project-bridge/src');
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'));
    assert.equal(files.length, 11);
    for (const f of files) {
      const text = readFileSync(join(srcDir, f), 'utf8');
      assert.equal(/\/collaborators\//i.test(text), false, `L-111 violation in ${f}`);
      assert.equal(/KILL_SWITCH_KV\s*\??\.\s*(?:put|delete)\s*\(/i.test(text), false, `KILL_SWITCH_KV write in ${f}`);
    }

    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const stateKv = createMemoryKv();
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, {});
    const doStub = wrapDoStub(doInst);
    const env = { KILL_SWITCH_KV: ksKv, BRIDGE_STATE_KV: stateKv };

    // Kill switch ON -> cron skips & marks resumePending in BRIDGE_STATE_KV (never writes KILL_SWITCH_KV!)
    assert.equal(await isKillSwitchEnabled(env), true);
    const skipped = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub);
    assert.equal(skipped.killSwitch, true);
    assert.equal(skipped.skipped, true);
    assert.equal(ksKv.writes.length, 0);
    assert.equal(ksKv.deletes.length, 0);

    // Kill switch OFF -> bounded resume drain (max 10 ticks) + stale recovery
    ksKv.store.set('agent_kill_switch', 'off');
    assert.equal(await isKillSwitchEnabled(env), false);
    const dispatched = [];
    const resumed = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      runEffects: async (fx) => {
        dispatched.push(...fx);
      },
    });
    assert.equal(resumed.killSwitch, false);
    assert.equal(resumed.resume?.resumePending, false);
    assert.equal(resumed.resume?.resumeTicks, 1);
    assert.equal(ksKv.writes.length, 0);
    assert.equal(CRON_LIMITS.maxResumeTicks, 10);

    // Bounded resume cap: 10th tick clears resumePending even when ready queue still has remaining items
    await doStub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: Array.from({ length: 25 }, (_, i) => ({
          issueNumber: 1000 + i,
          state: 'Ready',
          isTask: true,
          authorTrusted: true,
        })),
      }),
    });
    stateKv.store.set(
      BRIDGE_CONFIG.killSwitchResumeStateKey,
      JSON.stringify({
        lastSeen: 'off',
        resumePending: true,
        resumeTicks: 9,
        updatedAt: new Date().toISOString(),
      }),
    );
    const capped = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub, {
      runEffects: async () => {},
    });
    assert.equal(capped.resume?.resumeTicks, 10);
    assert.equal(capped.resume?.maxResumeTicksReached, true);
    assert.equal(capped.resume?.resumePending, false);
    assert.equal(capped.resume?.remaining, 5);
  });

  it('dispatches strictly via Path B comment-router and rejects unconfigured workflow-dispatch fail-closed', async () => {
    const calls = [];
    const prev = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method,
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(null, { status: 204 });
    };
    try {
      const payload = {
        target: 'worker',
        issue: 99,
        attempt: 1,
        model_tier: 'primary',
        reason: 'opened',
        idempotency_key: 'worker:99:1',
      };
      await dispatchWorkflow('tok', resolveDispatchMode(undefined), payload);
      assert.throws(() => resolveDispatchMode('workflow-dispatch'), /Unsupported DISPATCH_MODE/);
      await assert.rejects(() => dispatchWorkflow('tok', 'workflow-dispatch', payload), /Unsupported DISPATCH_MODE/);
    } finally {
      globalThis.fetch = prev;
    }
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/issues\/99\/comments$/);
    assert.match(calls[0].body.body, /^<!-- harness-v3:dispatch \{.*\} -->\n/);
  });

  it('enforces DLV-21 strict HTTP routes (404 everywhere else, fail-closed internal auth)', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_WEBHOOK_SECRET: 'wh-sec',
      KILL_SWITCH_KV: ksKv,
    };

    const health = await app.fetch(new Request('https://bridge/health'), env);
    assert.equal(health.status, 200);
    const hJson = await health.json();
    assert.equal(hJson.ok, true);
    assert.equal(hJson.version, 'v3');
    assert.equal(hJson.do, 'BridgeStateDO');

    const ks = await app.fetch(new Request('https://bridge/kill-switch'), env);
    assert.equal(ks.status, 200);
    assert.deepEqual(await ks.json(), { enabled: false });

    const notFound = await app.fetch(new Request('https://bridge/admin/debug'), env);
    assert.equal(notFound.status, 404);

    // /internal/report fails closed when secret unset or signature bad
    const unconf = await app.fetch(new Request('https://bridge/internal/report', { method: 'POST', body: '{}' }), env);
    assert.equal(unconf.status, 503);

    const badSig = await app.fetch(
      new Request('https://bridge/internal/report', {
        method: 'POST',
        headers: { 'x-bridge-signature-256': 'sha256=' + '0'.repeat(64) },
        body: '{}',
      }),
      { ...env, BRIDGE_INTERNAL_SECRET: 'int-sec' },
    );
    assert.equal(badSig.status, 401);

    // /internal/report accepts report-worker-attempt.sh flat outcome.json when HMAC-signed
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, {});
    const stub = wrapDoStub(doInst);
    await stub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [{ issueNumber: 88, state: 'Running', isTask: true, authorTrusted: true }],
      }),
    });
    const spoofedBody = JSON.stringify({
      issueNumber: 88,
      event: { type: 'operator.reset', senderTrusted: true, killSwitch: false },
    });
    const spoofedResp = await app.fetch(
      new Request('https://bridge/internal/report', {
        method: 'POST',
        headers: { 'x-bridge-signature-256': sign('int-sec', spoofedBody) },
        body: spoofedBody,
      }),
      {
        ...env,
        BRIDGE_INTERNAL_SECRET: 'int-sec',
        BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
      },
    );
    assert.equal(spoofedResp.status, 400);

    const reportBody = JSON.stringify({
      event: 'worker.failed',
      issue: 88,
      attempt: 1,
      idempotency_key: 'worker:88:1',
      run_id: 555,
      stage: 'infra',
      signature: '0123456789abcdef',
    });
    const goodReport = await app.fetch(
      new Request('https://bridge/internal/report', {
        method: 'POST',
        headers: { 'x-bridge-signature-256': sign('int-sec', reportBody) },
        body: reportBody,
      }),
      {
        ...env,
        BRIDGE_INTERNAL_SECRET: 'int-sec',
        BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
      },
    );
    assert.equal(goodReport.status, 200);
    const repJson = await goodReport.json();
    assert.equal(repJson.ok, true);
    assert.equal(repJson.state, 'Ready');
  });
});
