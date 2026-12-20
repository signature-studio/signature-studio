import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  CRON_LIMITS,
  FSM_THRESHOLDS,
  resolveDispatchMode,
} from '../../pm-work/project-bridge/src/config.ts';
import { parseDispatch } from '../../tools/harness/dispatch.mjs';
import { clearTokenCache, dispatchWorkflow, formatDispatchComment } from '../../pm-work/project-bridge/src/github.ts';
import { createMemoryKv, createMockDoStorage, installCloudflareShim, wrapDoStub } from './_helpers.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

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
    // Legacy raw.summary alias is rejected; strict V3 schema requires signature
    assert.equal(
      parseStructuredReport(
        {
          event: 'worker.failed',
          issue: 77,
          stage: 'agent',
          summary: 'legacy-summary-only',
        },
        77,
        false,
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

    // Dependabot check_suite conclusions: fatal -> disarm, cancelled/stale -> verify-failure, success -> recheck
    for (const fatalConclusion of ['failure', 'timed_out', 'action_required', 'startup_failure']) {
      const depFail = normalizeWebhook(
        'check_suite',
        {
          action: 'completed',
          repository: REPO,
          check_suite: {
            head_sha: SHA40,
            head_branch: 'dependabot/npm/hono',
            conclusion: fatalConclusion,
            pull_requests: [{ number: 45, head: { ref: 'dependabot/npm/hono' } }],
          },
        },
        false,
      );
      assert.equal(depFail.kind, 'dependabot');
      assert.equal(depFail.mode, 'disarm');
    }
    for (const verifyConclusion of ['cancelled', 'stale']) {
      const depVerify = normalizeWebhook(
        'check_suite',
        {
          action: 'completed',
          repository: REPO,
          check_suite: {
            head_sha: SHA40,
            head_branch: 'dependabot/npm/hono',
            conclusion: verifyConclusion,
            pull_requests: [{ number: 45, head: { ref: 'dependabot/npm/hono' } }],
          },
        },
        false,
      );
      assert.equal(depVerify.kind, 'dependabot');
      assert.equal(depVerify.mode, 'verify-failure');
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

    // issues typed on a closed issue is ignored (base open-issue guard)
    const closedTyped = normalizeWebhook(
      'issues',
      {
        action: 'typed',
        repository: REPO,
        issue: {
          number: 79,
          state: 'closed',
          node_id: 'I_79',
          type: { name: 'Task' },
          user: { login: 'pycabbage' },
          body: 'Closed task',
        },
      },
      false,
    );
    assert.equal(closedTyped.kind, 'ignore');
    assert.equal(closedTyped.reason, 'issue-not-open');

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

  it('enforces L-111 (zero /collaborators/ fetches) and strictly read-only KILL_SWITCH_KV behaviorally', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const stateKv = createMemoryKv();
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, { KILL_SWITCH_KV: ksKv });
    const doStub = wrapDoStub(doInst);
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-l111',
      KILL_SWITCH_KV: ksKv,
      BRIDGE_STATE_KV: stateKv,
      BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => doStub },
    };

    const seenUrls = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_l111', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(JSON.parse(String(init?.body ?? '{}')).query ?? '');
        if (q.includes('blockedBy'))
          return Response.json({
            data: { repository: { issue: { blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
          });
        if (q.includes('addProjectV2ItemById'))
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1' } } } });
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } } });
      }
      return Response.json({ id: 1 });
    };

    try {
      // Kill switch ON -> cron skips & marks resumePending in BRIDGE_STATE_KV (never writes KILL_SWITCH_KV!)
      assert.equal(await isKillSwitchEnabled(env), true);
      const skipped = await handleScheduled({ cron: '*/2 * * * *' }, env, doStub);
      assert.equal(skipped.killSwitch, true);
      assert.equal(skipped.skipped, true);
      assert.equal(ksKv.writes.length, 0);
      assert.equal(ksKv.deletes.length, 0);

      // Kill switch OFF -> open trusted Task via webhook + run cron resume -> zero /collaborators/ fetches!
      ksKv.store.set('agent_kill_switch', 'off');
      assert.equal(await isKillSwitchEnabled(env), false);
      const openBody = JSON.stringify({
        action: 'opened',
        repository: REPO,
        issue: { number: 401, node_id: 'I_401', type: { name: 'Task' }, user: { login: 'pycabbage' }, body: 'Task' },
      });
      const openResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-l111', openBody),
            'x-github-event': 'issues',
            'x-github-delivery': 'del-l111-401',
          },
          body: openBody,
        }),
        env,
      );
      assert.equal(openResp.status, 200);
      assert.equal(seenUrls.length > 0, true);
      assert.equal(
        seenUrls.some((u) => /\/collaborators\//i.test(u)),
        false,
        `L-111 violation: unexpected /collaborators/ URL in ${JSON.stringify(seenUrls)}`,
      );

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
        maxSubrequests: 80,
        runEffects: async () => {},
      });
      assert.equal(capped.resume?.resumeTicks, 10);
      assert.equal(capped.resume?.maxResumeTicksReached, true);
      assert.equal(capped.resume?.resumePending, false);
      assert.equal(capped.resume?.remaining, 5);
      assert.equal(
        seenUrls.some((u) => /\/collaborators\//i.test(u)),
        false,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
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

    const badSeedBody = JSON.stringify({ issues: [{ issueNumber: 0, state: 'Ready' }] });
    const badSeedResp = await app.fetch(
      new Request('https://bridge/internal/seed', {
        method: 'POST',
        headers: { 'x-bridge-signature-256': sign('int-sec', badSeedBody) },
        body: badSeedBody,
      }),
      {
        ...env,
        BRIDGE_INTERNAL_SECRET: 'int-sec',
        BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
      },
    );
    assert.equal(badSeedResp.status, 400);

    const existingIssueSeedBody = JSON.stringify({
      issues: [{ issueNumber: 88, state: 'Done', authorTrusted: false }],
    });
    const existingSeedResp = await app.fetch(
      new Request('https://bridge/internal/seed', {
        method: 'POST',
        headers: { 'x-bridge-signature-256': sign('int-sec', existingIssueSeedBody) },
        body: existingIssueSeedBody,
      }),
      {
        ...env,
        BRIDGE_INTERNAL_SECRET: 'int-sec',
        BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
      },
    );
    assert.equal(existingSeedResp.status, 200);
    assert.equal((await existingSeedResp.json()).skipped, 1);

    // /internal/seed rejects InReview without activePrNumber + activePrSha
    const badInReviewSeed = JSON.stringify({ issues: [{ issueNumber: 89, state: 'InReview' }] });
    const badInReviewResp = await app.fetch(
      new Request('https://bridge/internal/seed', {
        method: 'POST',
        headers: { 'x-bridge-signature-256': sign('int-sec', badInReviewSeed) },
        body: badInReviewSeed,
      }),
      {
        ...env,
        BRIDGE_INTERNAL_SECRET: 'int-sec',
        BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
      },
    );
    assert.equal(badInReviewResp.status, 400);
  });

  it('L-126 closes orphan agent PR (passing killSwitch), isolates review-approved vs dequeued cooldowns, and durably retries failed closed client-error KV sync', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const doStorage = createMockDoStorage();
    const doInst = new BridgeStateDO({ storage: doStorage }, { KILL_SWITCH_KV: ksKv });
    const stub = wrapDoStub(doInst);
    // Seed dependent #78 blocked by #77 so L-126 orphan-PR close proves killSwitch=false unblocks & launches #78
    await stub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [{ issueNumber: 78, state: 'Backlog', isTask: true, authorTrusted: true, blockedBy: [77] }],
      }),
    });
    const failingKv = {
      async get() {
        return null;
      },
      async put() {
        throw new Error('kv write failed');
      },
    };
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-orphan',
      KILL_SWITCH_KV: ksKv,
      BRIDGE_STATE_KV: failingKv,
      BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
    };

    const closedPrs = [];
    const prComments = [];
    const fetchedUrls = [];
    let checksPending = true;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      fetchedUrls.push(u);
      const method = init?.method ?? 'GET';
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_l126', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (method === 'GET' && u.endsWith('/issues/77')) {
        return Response.json({ number: 77, state: 'closed', state_reason: 'completed', node_id: 'I_77' });
      }
      if (method === 'GET' && u.endsWith('/issues/952')) {
        return Response.json({ number: 952, state: 'closed', state_reason: 'not_planned', body: '' });
      }
      if (method === 'GET' && u.includes('/comments')) return Response.json([]);
      if (method === 'POST' && u.endsWith('/issues/950/comments')) {
        prComments.push(JSON.parse(String(init.body)).body);
        return Response.json({ id: 1 });
      }
      if (method === 'PATCH' && u.endsWith('/pulls/950')) {
        closedPrs.push(JSON.parse(String(init.body)));
        return Response.json({ number: 950, state: 'closed' });
      }
      if (u.includes('/graphql')) {
        const q = String(JSON.parse(String(init?.body ?? '{}')).query ?? '');
        if (q.includes('blocking(')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'I_78',
                        number: 78,
                        state: 'OPEN',
                        author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                        issueType: { name: 'Task' },
                        labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                        blockedBy: { pageInfo: { hasNextPage: false }, nodes: [{ number: 77, state: 'CLOSED' }] },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_77' } } } });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_77' } } } });
      }
      if (method === 'GET' && u.includes('/check-runs')) {
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: checksPending ? 'in_progress' : 'completed',
              conclusion: checksPending ? null : 'success',
            },
          ],
        });
      }
      if (method === 'GET' && u.includes('/reviews')) {
        return Response.json([{ id: 10, user: { login: BOT_LOGINS.review }, state: 'APPROVED', commit_id: SHA40 }]);
      }
      return Response.json({ id: 1 });
    };

    try {
      const orphanBody = JSON.stringify({
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 950,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const orphanResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-orphan', orphanBody),
            'x-github-event': 'pull_request',
            'x-github-delivery': 'del-orphan-950',
          },
          body: orphanBody,
        }),
        env,
      );
      assert.equal(orphanResp.status, 200);
      assert.equal((await orphanResp.json()).orphanPrClosed, 950);
      assert.equal(closedPrs.length, 1);
      assert.equal(closedPrs[0].state, 'closed');
      assert.match(prComments[0], /harness-v3:orphan-pr-closed issue=#77/);
      // Dependent #78 was unblocked and launched (Running) because live killSwitch=false was forwarded
      const dep78 = (await (await stub.fetch('https://do/issue/78')).json()).issue;
      assert.equal(dep78.state, 'Running');
      assert.deepEqual(dep78.blockedBy, []);

      await stub.fetch('https://do/seed', {
        method: 'POST',
        body: JSON.stringify({
          issues: [
            {
              issueNumber: 80,
              state: 'InReview',
              isTask: true,
              authorTrusted: true,
              activePrNumber: 951,
              activePrSha: SHA40,
            },
          ],
        }),
      });
      const revBody = JSON.stringify({
        action: 'submitted',
        repository: REPO,
        review: { user: { login: BOT_LOGINS.review }, state: 'APPROVED', commit_id: SHA40 },
        pull_request: { number: 951, head: { ref: 'agent/issue-80', sha: SHA40 } },
      });
      const pendingRev = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-orphan', revBody),
            'x-github-event': 'pull_request_review',
            'x-github-delivery': 'del-rev-1',
          },
          body: revBody,
        }),
        env,
      );
      assert.match((await pendingRev.json()).ignored, /checks-pending/);

      checksPending = false;
      const greenRev = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-orphan', revBody),
            'x-github-event': 'pull_request_review',
            'x-github-delivery': 'del-rev-2',
          },
          body: revBody,
        }),
        env,
      );
      const greenJson = await greenRev.json();
      assert.equal(greenJson.ok, true);
      assert.equal(greenJson.effects, 1);

      // Immediately following agent-pr-dequeued MUST NOT be swallowed by review-approved cooldown!
      const deqBody = JSON.stringify({
        action: 'dequeued',
        reason: 'MERGE_CONFLICT',
        repository: REPO,
        pull_request: {
          number: 951,
          mergeable: true,
          mergeable_state: 'clean',
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-80', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const deqResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-orphan', deqBody),
            'x-github-event': 'pull_request',
            'x-github-delivery': 'del-deq-1',
          },
          body: deqBody,
        }),
        env,
      );
      const deqJson = await deqResp.json();
      assert.equal(deqJson.ok, true);
      assert.equal(deqJson.effects, 1);

      // Redelivering the exact same pull_request dequeued delivery ID is strictly idempotent (never escalates to merge-conflict)
      const deqDupResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-orphan', deqBody),
            'x-github-event': 'pull_request',
            'x-github-delivery': 'del-deq-1',
          },
          body: deqBody,
        }),
        env,
      );
      const deqDupJson = await deqDupResp.json();
      assert.equal(deqDupJson.ok, true);
      assert.equal(deqDupJson.state, 'InReview');
      assert.equal(deqDupJson.effects, 0);

      // Transient KV failure during closed client-error sync enqueues durable DO alarm retry (since GitHub never retries 503)
      const alarmsBeforeCe = doStorage.alarms.length;
      const ceCloseBody = JSON.stringify({
        action: 'closed',
        repository: REPO,
        issue: {
          number: 952,
          state_reason: 'not_planned',
          user: { login: BOT_LOGINS.bridge },
          body: `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${'f'.repeat(24)} -->\nBody`,
        },
      });
      const ceCloseResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-orphan', ceCloseBody),
            'x-github-event': 'issues',
            'x-github-delivery': 'del-ce-retry',
          },
          body: ceCloseBody,
        }),
        env,
      );
      assert.equal(ceCloseResp.status, 200);
      assert.equal((await ceCloseResp.json()).clientErrorSyncDeferred, true);
      assert.ok(doStorage.alarms.length > alarmsBeforeCe);

      // Behavioral L-111 check across all executed flows: zero /collaborators/ fetches
      assert.equal(
        fetchedUrls.some((u) => /\/collaborators\//i.test(u)),
        false,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('increments mq-recheck before executeWithOutbox and checks live issue state on pr.closed_unmerged', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, { KILL_SWITCH_KV: ksKv });
    const stub = wrapDoStub(doInst);
    await stub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [
          {
            issueNumber: 81,
            state: 'InReview',
            isTask: true,
            authorTrusted: true,
            activePrNumber: 961,
            activePrSha: SHA40,
          },
          {
            issueNumber: 82,
            state: 'InReview',
            isTask: true,
            authorTrusted: true,
            activePrNumber: 962,
            activePrSha: SHA40,
          },
          {
            issueNumber: 83,
            state: 'InReview',
            isTask: true,
            authorTrusted: true,
            activePrNumber: 963,
            activePrSha: SHA40,
          },
        ],
      }),
    });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-nits',
      KILL_SWITCH_KV: ksKv,
      BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
    };

    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_nits', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (method === 'GET' && u.includes('/check-runs')) {
        return Response.json({
          total_count: 1,
          check_runs: [
            { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
          ],
        });
      }
      if (method === 'GET' && u.includes('/reviews')) {
        return Response.json([{ id: 10, user: { login: BOT_LOGINS.review }, state: 'APPROVED', commit_id: SHA40 }]);
      }
      if (method === 'POST' && u.endsWith('/issues/961/comments')) {
        return new Response('Bad Gateway', { status: 502 });
      }
      if (method === 'GET' && u.endsWith('/issues/82')) {
        return Response.json({ number: 82, state: 'closed' });
      }
      if (method === 'GET' && u.endsWith('/issues/83')) {
        return Response.json({ number: 83, state: 'open', node_id: 'I_83' });
      }
      if (u.includes('/graphql')) {
        const q = String(JSON.parse(String(init?.body ?? '{}')).query ?? '');
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_83' } } } });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_83' } } } });
      }
      return Response.json({ id: 1 });
    };

    try {
      // 1. Dequeue whose executeWithOutbox fails (502) MUST STILL have incremented mq-recheck counter before executeWithOutbox
      const deqBody = JSON.stringify({
        action: 'dequeued',
        reason: 'MERGE_CONFLICT',
        repository: REPO,
        pull_request: {
          number: 961,
          mergeable: true,
          mergeable_state: 'clean',
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-81', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const failedDeq = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-nits', deqBody),
            'x-github-event': 'pull_request',
            'x-github-delivery': 'del-deq-502',
          },
          body: deqBody,
        }),
        env,
      );
      assert.equal(failedDeq.status, 500);
      const countAfter502 = await (
        await stub.fetch('https://do/mq-recheck/get', {
          method: 'POST',
          body: JSON.stringify({ prNumber: 961, headSha: SHA40 }),
        })
      ).json();
      assert.equal(countAfter502.count, 1);

      // 2. pr.closed_unmerged checks live GET /issues/<N>: closed issue #82 is NEVER relaunched; open issue #83 IS relaunched
      const closedIssuePr = JSON.stringify({
        action: 'closed',
        repository: REPO,
        pull_request: {
          number: 962,
          merged: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-82', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const res82 = await (
        await app.fetch(
          new Request('https://bridge/webhook', {
            method: 'POST',
            headers: {
              'x-hub-signature-256': sign('wh-nits', closedIssuePr),
              'x-github-event': 'pull_request',
              'x-github-delivery': 'del-close-82',
            },
            body: closedIssuePr,
          }),
          env,
        )
      ).json();
      assert.equal(res82.ok, true);
      assert.equal(res82.state, 'Backlog');
      assert.equal(res82.effects, 0);
      assert.equal((await (await stub.fetch('https://do/issue/82')).json()).issue.activePrNumber, null);

      const openIssuePr = JSON.stringify({
        action: 'closed',
        repository: REPO,
        pull_request: {
          number: 963,
          merged: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-83', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const res83 = await (
        await app.fetch(
          new Request('https://bridge/webhook', {
            method: 'POST',
            headers: {
              'x-hub-signature-256': sign('wh-nits', openIssuePr),
              'x-github-event': 'pull_request',
              'x-github-delivery': 'del-close-83',
            },
            body: openIssuePr,
          }),
          env,
        )
      ).json();
      assert.equal(res83.ok, true);
      assert.equal(res83.state, 'Running');
      assert.equal(res83.effects, 2);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('Bug A & Bug B E2E: run_id-scoped report dedup prevents post-reset pm.done collision and stale worker.pr_opened never strands worker.failed', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, { KILL_SWITCH_KV: ksKv });
    const stub = wrapDoStub(doInst);
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-fsm-bugs',
      KILL_SWITCH_KV: ksKv,
      BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
    };

    const dispatchComments = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_fsm', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(JSON.parse(String(init?.body ?? '{}')).query ?? '');
        if (q.includes('blockedBy')) {
          return Response.json({
            data: { repository: { issue: { blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
          });
        }
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1' } } } });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } } });
      }
      if ((init?.method ?? 'GET') === 'POST' && u.includes('/comments')) {
        dispatchComments.push({ url: u, body: JSON.parse(String(init?.body ?? '{}')).body });
      }
      return Response.json({ id: 1 });
    };

    const send = async (event, payload, delivery) => {
      const body = JSON.stringify(payload);
      const res = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-fsm-bugs', body),
            'x-github-event': event,
            'x-github-delivery': delivery,
          },
          body,
        }),
        env,
      );
      assert.equal(res.status, 200);
      return res.json();
    };

    try {
      // 1. Unit check: parseStructuredReport scopes report dedup keys by run_id and forwards attempt
      const pmRun1 = parseStructuredReport(
        { event: 'pm.done', issue: 2233, idempotency_key: 'pm:decompose:2233:1', run_id: 50296864303, prereqs: [] },
        2233,
        false,
      );
      const pmRun2 = parseStructuredReport(
        { event: 'pm.done', issue: 2233, idempotency_key: 'pm:decompose:2233:1', run_id: 50423760178, prereqs: [] },
        2233,
        false,
      );
      assert.notEqual(pmRun1?.idempotencyKey, pmRun2?.idempotencyKey);
      assert.equal(pmRun1?.idempotencyKey, 'report:pm:decompose:2233:1:run-50296864303:pm-done');
      assert.equal(pmRun2?.idempotencyKey, 'report:pm:decompose:2233:1:run-50423760178:pm-done');

      // 2. Bug A E2E: two distinct pm.done runs (even with legacy same key) are NOT deduped, while exact redelivery IS deduped
      await send(
        'issues',
        {
          action: 'opened',
          repository: REPO,
          issue: {
            number: 2233,
            state: 'open',
            node_id: 'I_2233',
            type: { name: 'Task' },
            user: { login: 'pycabbage' },
            body: '',
          },
        },
        'del-2233-open',
      );
      const pm1Payload = {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 2233, state: 'open' },
        comment: {
          body: '<!-- harness-v3:report {"event":"pm.done","issue":2233,"idempotency_key":"pm:decompose:2233:1","run_id":50296864303,"prereqs":[]} -->\nPM done 1',
        },
      };
      const pm1Res = await send('issue_comment', pm1Payload, 'del-2233-pm1');
      assert.equal(pm1Res.duplicate, false);
      assert.equal(pm1Res.state, 'Running');
      const pm1Dup = await send('issue_comment', pm1Payload, 'del-2233-pm1-redelivery');
      assert.equal(pm1Dup.duplicate, true);
      assert.equal(pm1Dup.effects, 0);

      const pm2Res = await send(
        'issue_comment',
        {
          action: 'created',
          repository: REPO,
          sender: { login: BOT_LOGINS.worker, type: 'Bot' },
          issue: { number: 2233, state: 'open' },
          comment: {
            body: '<!-- harness-v3:report {"event":"pm.done","issue":2233,"idempotency_key":"pm:decompose:2233:1","run_id":50423760178,"prereqs":[2397]} -->\nPM done 2',
          },
        },
        'del-2233-pm2',
      );
      assert.equal(pm2Res.duplicate, false);
      assert.equal(pm2Res.state, 'Backlog');

      // 3. Bug B E2E: exact #2387 sequence (PR opened -> CR launches attempt 2 -> late attempt 1 worker.pr_opened ignored -> attempt 2 worker.failed launches attempt 3)
      await send(
        'issues',
        {
          action: 'opened',
          repository: REPO,
          issue: {
            number: 2387,
            state: 'open',
            node_id: 'I_2387',
            type: { name: 'Task' },
            user: { login: 'pycabbage' },
            body: '',
          },
        },
        'del-2387-open',
      );
      const prOpened = await send(
        'pull_request',
        {
          action: 'opened',
          repository: REPO,
          pull_request: {
            number: 2403,
            draft: false,
            user: { login: BOT_LOGINS.worker },
            head: { ref: 'agent/issue-2387', sha: SHA40, repo: REPO },
            base: { ref: 'main', repo: REPO },
          },
        },
        'del-2387-pr',
      );
      assert.equal(prOpened.state, 'InReview');

      const crSent = await send(
        'pull_request_review',
        {
          action: 'submitted',
          repository: REPO,
          review: { user: { login: BOT_LOGINS.review }, state: 'CHANGES_REQUESTED', commit_id: SHA40 },
          pull_request: { number: 2403, head: { ref: 'agent/issue-2387', sha: SHA40 } },
        },
        'del-2387-cr',
      );
      assert.equal(crSent.state, 'Running');
      const issueAfterCr = (await (await stub.fetch('https://do/issue/2387')).json()).issue;
      assert.equal(issueAfterCr.attemptCount, 2);

      // Late report from attempt 1 arrives AFTER attempt 2 started -> MUST stay Running!
      const latePrReport = await send(
        'issue_comment',
        {
          action: 'created',
          repository: REPO,
          sender: { login: BOT_LOGINS.worker, type: 'Bot' },
          issue: { number: 2387, state: 'open' },
          comment: {
            body: '<!-- harness-v3:report {"event":"worker.pr_opened","issue":2387,"attempt":1,"idempotency_key":"worker:2387:1","run_id":50424695514,"pr":2403} -->\nLate report',
          },
        },
        'del-2387-late-pr-report',
      );
      assert.equal(latePrReport.state, 'Running');
      assert.equal(latePrReport.effects, 0);

      // Attempt 2 fails at judge -> launches attempt 3 (NEVER stranded!)
      const attempt2Fail = await send(
        'issue_comment',
        {
          action: 'created',
          repository: REPO,
          sender: { login: BOT_LOGINS.worker, type: 'Bot' },
          issue: { number: 2387, state: 'open' },
          comment: {
            body: '<!-- harness-v3:report {"event":"worker.failed","issue":2387,"attempt":2,"idempotency_key":"worker:2387:2","run_id":50428098404,"stage":"judge","signature":"27cbfc59796f87fc"} -->\nJudge failed',
          },
        },
        'del-2387-a2-fail',
      );
      assert.equal(attempt2Fail.state, 'Running');
      assert.equal(attempt2Fail.effects, 2);
      const issueAfterFail = (await (await stub.fetch('https://do/issue/2387')).json()).issue;
      assert.equal(issueAfterFail.attemptCount, 3);

      // Defense-in-depth E2E: attempt 3 pushes new SHA -> InReview, then diff-review worker.failed (attempt 3) still transitions!
      const sha3 = 'b'.repeat(40);
      const prSync = await send(
        'pull_request',
        {
          action: 'synchronize',
          repository: REPO,
          pull_request: {
            number: 2403,
            draft: false,
            user: { login: BOT_LOGINS.worker },
            head: { ref: 'agent/issue-2387', sha: sha3, repo: REPO },
            base: { ref: 'main', repo: REPO },
          },
        },
        'del-2387-sync-a3',
      );
      assert.equal(prSync.state, 'InReview');
      const diffReviewFail = await send(
        'issue_comment',
        {
          action: 'created',
          repository: REPO,
          sender: { login: BOT_LOGINS.worker, type: 'Bot' },
          issue: { number: 2387, state: 'open' },
          comment: {
            body: '<!-- harness-v3:report {"event":"worker.failed","issue":2387,"attempt":3,"idempotency_key":"worker:2387:3","run_id":50429000000,"stage":"diff-review","signature":"1111222233334444"} -->\nDiff review failed',
          },
        },
        'del-2387-a3-diff-fail',
      );
      assert.equal(diffReviewFail.state, 'Running');
      assert.equal(
        dispatchComments.some((c) => c.url.endsWith('/issues/2387/comments') && c.body.includes('"attempt":4')),
        true,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('handles oc-worker client-error-drain redrive with bounded cap, cooldown, and exhausted escalation', async () => {
    // Normalization checks: trusted worker bot only
    const normDrain = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 2506, state: 'open' },
        comment: {
          body: '<!-- harness-v3:client-error-drain --> Scheduling redrive (pm-plan validation/scan failed).',
        },
      },
      false,
    );
    assert.deepEqual(normDrain, {
      kind: 'client-error-redrive',
      issueNumber: 2506,
      rearm: false,
      killSwitch: false,
    });
    const normRearm = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 2506, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain rearm --> Re-arming triage.' },
      },
      false,
    );
    assert.deepEqual(normRearm, {
      kind: 'client-error-redrive',
      issueNumber: 2506,
      rearm: true,
      killSwitch: false,
    });
    const normUntrusted = normalizeWebhook(
      'issue_comment',
      {
        action: 'created',
        repository: REPO,
        sender: { login: 'random-user', type: 'User' },
        issue: { number: 2506, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain --> spoof' },
      },
      false,
    );
    assert.deepEqual(normUntrusted, { kind: 'ignore', reason: 'untrusted-commenter' });

    // Full router behavior: kill-switch durable defer -> alarm replay -> cooldown -> redrive #2 ->
    // transient dispatch 502 durable DO retry -> exhausted label failure retry + idempotent escalation
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const stateKv = createMemoryKv();
    const storage = createMockDoStorage();
    const doEnv = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      KILL_SWITCH_KV: ksKv,
    };
    const doInst = new BridgeStateDO({ storage }, doEnv);
    const doStub = wrapDoStub(doInst);
    const env = {
      ...doEnv,
      GITHUB_WEBHOOK_SECRET: 'wh-ce-redrive',
      BRIDGE_STATE_KV: stateKv,
      BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => doStub },
    };

    const liveComments = [
      {
        user: { login: BOT_LOGINS.bridge },
        body: formatDispatchComment({
          target: 'pm',
          issue: 2506,
          mode: 'client-error',
          idempotency_key: 'pm:client-error:2506',
        }),
      },
    ];
    const addedLabels = [];
    let liveIssueState = 'open';
    let failNextCommentPost = false;
    let failNextLabelPost = false;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_ce', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (method === 'GET' && u.endsWith('/issues/2506')) {
        return Response.json({
          number: 2506,
          state: liveIssueState,
          user: { login: BOT_LOGINS.bridge },
          labels: addedLabels.map((name) => ({ name })),
          body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nClient error details`,
        });
      }
      if (method === 'GET' && u.includes('/issues/2506/comments')) {
        return Response.json(liveComments);
      }
      if (method === 'POST' && u.endsWith('/issues/2506/comments')) {
        if (failNextCommentPost) {
          failNextCommentPost = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        liveComments.push({ user: { login: BOT_LOGINS.bridge }, body: parsed.body });
        return Response.json({ id: liveComments.length });
      }
      if (method === 'POST' && u.endsWith('/issues/2506/labels')) {
        if (failNextLabelPost) {
          failNextLabelPost = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        addedLabels.push(...(parsed.labels ?? []));
        return Response.json(addedLabels.map((name) => ({ name })));
      }
      return Response.json({});
    };

    const sendDrain = async (delivery, body = '<!-- harness-v3:client-error-drain --> redrive') => {
      const raw = JSON.stringify({
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 2506, state: 'open' },
        comment: { body },
      });
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-ce-redrive', raw),
            'x-github-event': 'issue_comment',
            'x-github-delivery': delivery,
          },
          body: raw,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      return resp.json();
    };

    try {
      // Kill switch ON -> durably deferred in DO (not dropped!); alarm stays paused while ON, replays once OFF
      ksKv.store.set('agent_kill_switch', 'on');
      const ksDeferred = await sendDrain('del-ce-ks');
      assert.equal(ksDeferred.deferred, 'kill-switch');
      assert.equal(liveComments.length, 1);
      storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'ce_redrive_retry:2506'");
      await doInst.alarm();
      assert.equal(liveComments.length, 1, 'alarm must not dispatch while kill switch is ON');

      // Kill switch OFF -> alarm replays deferred redrive #1 (valid for dispatch.mjs!)
      ksKv.store.set('agent_kill_switch', 'off');
      await doInst.alarm();
      assert.equal(liveComments.length, 2);
      const d1 = parseDispatch({
        action: 'created',
        issue: { number: 2506 },
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: liveComments[1].body },
      });
      assert.equal(d1.ok, true, d1.reason);
      assert.equal(d1.outputs.idempotency_key, 'pm:client-error:2506:redrive:1');

      // Transient 502 during inline redrive #2 -> durably deferred to DO retry (never lost!), replayed by alarm()
      failNextCommentPost = true;
      const r2Transient = await sendDrain('del-ce-2-502', '<!-- harness-v3:client-error-drain rearm --> rearm');
      assert.equal(r2Transient.deferred, 'retry');
      assert.equal(liveComments.length, 2);

      // Immediate duplicate webhook within 60s atomic cooldown -> suppressed
      const rCool = await sendDrain('del-ce-cool');
      assert.equal(rCool.ignored, 'cooldown');
      assert.equal(liveComments.length, 2);

      // Alarm replays redrive #2 cleanly even though inline cooldown was set
      storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'ce_redrive_retry:2506'");
      await doInst.alarm();
      assert.equal(liveComments.length, 3);
      assert.match(liveComments[2].body, /"idempotency_key":"pm:client-error:2506:redrive:2"/);

      // Exhausted cap (2/2): transient 502 on labels POST defers to DO retry; alarm applies BOTH label and comment cleanly
      storage.sql.exec("DELETE FROM kv_meta WHERE k = 'cooldown:client-error-redrive:2506'");
      failNextLabelPost = true;
      const r3FailLabel = await sendDrain('del-ce-3-label502');
      assert.equal(r3FailLabel.deferred, 'retry');
      assert.deepEqual(addedLabels, []);
      assert.equal(liveComments.length, 3, 'comment must not be posted before label succeeds');

      storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'ce_redrive_retry:2506'");
      await doInst.alarm();
      assert.deepEqual(addedLabels, [BRIDGE_CONFIG.needsOwnerLabel]);
      assert.equal(liveComments.length, 4);
      assert.match(liveComments[3].body, /harness-v3:client-error:redrive-exhausted/);

      // Repeated trigger after exhaustion is idempotent (no duplicate comment/label)
      const r4 = await sendDrain('del-ce-4');
      assert.equal(r4.action, 'exhausted');
      assert.equal(liveComments.length, 4);
      assert.deepEqual(addedLabels, [BRIDGE_CONFIG.needsOwnerLabel]);

      // Closed issue -> ignored
      liveIssueState = 'closed';
      const rClosed = await sendDrain('del-ce-closed');
      assert.equal(rClosed.ignored, 'not-open-client-error');

      // Dead-letter escalation durability: 5 consecutive redrive failures transition row to phase="escalate";
      // even if escalation POST fails >= 5 consecutive times (sustained outage), row stays durable with capped
      // backoff and is deleted ONLY once escalation succeeds on a later alarm!
      const labels2507 = [];
      const comments2507 = [];
      let failEscalationRemaining = 6;
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && u.endsWith('/issues/2507')) {
          return Response.json({
            number: 2507,
            state: 'open',
            user: { login: BOT_LOGINS.bridge },
            labels: labels2507.map((name) => ({ name })),
            body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nClient error 2507`,
          });
        }
        if (method === 'GET' && u.includes('/issues/2507/comments')) {
          return Response.json(comments2507);
        }
        if (method === 'POST' && u.endsWith('/issues/2507/labels')) {
          if (failEscalationRemaining > 0) {
            failEscalationRemaining--;
            return new Response('Service Unavailable', { status: 503 });
          }
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          labels2507.push(...(parsed.labels ?? []));
          return Response.json(labels2507.map((name) => ({ name })));
        }
        if (method === 'POST' && u.endsWith('/issues/2507/comments')) {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          if (String(parsed.body ?? '').startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix)) {
            return new Response('Service Unavailable', { status: 503 });
          }
          comments2507.push({ user: { login: BOT_LOGINS.bridge }, body: parsed.body });
          return Response.json({ id: comments2507.length });
        }
        return baseFetch(url, init);
      };
      // Enqueue retry for #2507 directly in DO, then drive alarm() through all 5 (outboxMaxAttempts) redrive failures
      const enqResp = await doStub.fetch('https://do/client-error/redrive-retry', {
        method: 'POST',
        body: JSON.stringify({ issueNumber: 2507, rearm: false, delayMs: 0, now: 1 }),
      });
      assert.equal(enqResp.status, 200);
      for (let attempt = 1; attempt <= FSM_THRESHOLDS.outboxMaxAttempts; attempt++) {
        storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'ce_redrive_retry:2507'");
        await doInst.alarm();
        if (attempt < FSM_THRESHOLDS.outboxMaxAttempts) {
          assert.deepEqual(labels2507, [], `must not escalate before attempt ${attempt}`);
          assert.equal(comments2507.length, 0);
        }
      }
      // Attempt 5 triggered inline escalation failure #1; drive 5 MORE consecutive escalation failures (6 total >= outboxMaxAttempts)
      for (let escAttempt = 2; escAttempt <= 6; escAttempt++) {
        const midRow = storage.sql.exec("SELECT v FROM kv_meta WHERE k = 'ce_redrive_retry:2507'").toArray();
        assert.equal(midRow.length, 1, `escalate row must stay durable before escalation failure #${escAttempt}`);
        assert.equal(JSON.parse(midRow[0].v).phase, 'escalate');
        storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'ce_redrive_retry:2507'");
        await doInst.alarm();
      }
      assert.deepEqual(labels2507, [], 'failed escalation POSTs must not have added label yet');
      assert.equal(comments2507.length, 0, 'failed escalation POSTs must not post comment before label');
      const afterSix = storage.sql.exec("SELECT v FROM kv_meta WHERE k = 'ce_redrive_retry:2507'").toArray();
      assert.equal(afterSix.length, 1, 'escalate row must NEVER be dead-lettered/deleted after >=5 failures');
      assert.equal(JSON.parse(afterSix[0].v).phase, 'escalate');
      assert.equal(JSON.parse(afterSix[0].v).attempts, 6);

      // 7th escalation attempt succeeds -> applies needs-owner + exhausted comment and deletes row
      storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'ce_redrive_retry:2507'");
      await doInst.alarm();
      assert.deepEqual(labels2507, [BRIDGE_CONFIG.needsOwnerLabel], 'escalation retry MUST add needs-owner label');
      assert.equal(comments2507.length, 1, 'escalation retry MUST post exhausted comment');
      assert.match(comments2507[0].body, /harness-v3:client-error:redrive-exhausted/);
      assert.match(comments2507[0].body, /5\/5/);
      const remainingRetryRows = storage.sql.exec("SELECT k FROM kv_meta WHERE k = 'ce_redrive_retry:2507'").toArray();
      assert.equal(remainingRetryRows.length, 0, 'row must be deleted once escalation succeeds');
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('Bug 1 (#1453) & Bug 2 (#1443) E2E: issues.closed reconciles live blocking dependents (auto-reset former-Halted without needs-owner, keep needs-owner Halted) and codeql-blocked bounces worker once per SHA', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const storage = createMockDoStorage();
    const doEnv = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      KILL_SWITCH_KV: ksKv,
    };
    const doInst = new BridgeStateDO({ storage }, doEnv);
    const stub = wrapDoStub(doInst);
    const env = {
      ...doEnv,
      GITHUB_WEBHOOK_SECRET: 'wh-unblock-codeql',
      BRIDGE_STATE_DO: { idFromName: () => 'singleton', get: () => stub },
    };

    // Seed #2520 (Foundation), #2338 (Halted without needs-owner, stale blockedBy=[]), #2377 (Halted WITH needs-owner),
    // and #2174 (InReview on PR #2559 for Bug 2).
    await stub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [
          { issueNumber: 2520, nodeId: 'I_2520', state: 'Running', isTask: true, authorTrusted: true },
          {
            issueNumber: 2338,
            nodeId: 'I_2338',
            state: 'Halted',
            isTask: true,
            authorTrusted: true,
            blockedBy: [],
            haltedReason: 'identical_failure',
          },
          {
            issueNumber: 2377,
            nodeId: 'I_2377',
            state: 'Halted',
            isTask: true,
            authorTrusted: true,
            blockedBy: [2520],
            haltedReason: 'identical_failure',
          },
          {
            issueNumber: 2174,
            nodeId: 'I_2174',
            state: 'InReview',
            isTask: true,
            authorTrusted: true,
            activePrNumber: 2559,
            activePrSha: SHA40,
          },
        ],
      }),
    });
    storage.sql.exec(
      "UPDATE issues SET attempt_count = 10, substantive_failures = 8, consecutive_identical_failures = 4, model_tier = 'slow_used' WHERE issue_number = 2338",
    );

    const postedComments = [];
    let codeQlHasAnnotations = false;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_unblock_cql', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(JSON.parse(String(init?.body ?? '{}')).query ?? '');
        if (q.includes('blocking(')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'I_2338',
                        number: 2338,
                        state: 'OPEN',
                        author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                        issueType: { name: 'Task' },
                        labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                        blockedBy: {
                          pageInfo: { hasNextPage: false },
                          nodes: [{ number: 2520, state: 'CLOSED' }],
                        },
                      },
                      {
                        id: 'I_2377',
                        number: 2377,
                        state: 'OPEN',
                        author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                        issueType: { name: 'Task' },
                        labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: 'needs-owner' }] },
                        blockedBy: {
                          pageInfo: { hasNextPage: false },
                          nodes: [{ number: 2520, state: 'CLOSED' }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1' } } } });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } } });
      }
      if (u.includes('/commits/') && u.includes('/check-runs')) {
        const runs = [
          { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
          ...(codeQlHasAnnotations
            ? [
                {
                  id: 2,
                  name: 'CodeQL',
                  app: { slug: 'github-advanced-security' },
                  status: 'completed',
                  conclusion: 'success',
                  output: { annotations_count: 1, title: '1 new alert' },
                },
              ]
            : []),
        ];
        return Response.json({ total_count: runs.length, check_runs: runs });
      }
      if (u.includes('/pulls/2559/reviews')) {
        return Response.json([{ id: 10, user: { login: BOT_LOGINS.review }, state: 'APPROVED', commit_id: SHA40 }]);
      }
      if ((init?.method ?? 'GET') === 'POST' && u.includes('/comments')) {
        postedComments.push({ url: u, body: JSON.parse(String(init?.body ?? '{}')).body });
      }
      return Response.json({ id: 1 });
    };

    const send = async (event, payload, delivery) => {
      const body = JSON.stringify(payload);
      const res = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-unblock-codeql', body),
            'x-github-event': event,
            'x-github-delivery': delivery,
          },
          body,
        }),
        env,
      );
      assert.equal(res.status, 200);
      return res.json();
    };

    try {
      // 1. Bug 1: F7 #2520 closes -> #2338 auto-resets & dispatches primary attempt 11; #2377 stays Halted!
      const close2520 = await send(
        'issues',
        {
          action: 'closed',
          repository: REPO,
          issue: {
            number: 2520,
            state: 'closed',
            state_reason: 'completed',
            node_id: 'I_2520',
            user: { login: 'pycabbage' },
            body: '',
          },
        },
        'del-2520-close',
      );
      assert.equal(close2520.state, 'Done');
      const rec2338 = (await (await stub.fetch('https://do/issue/2338')).json()).issue;
      assert.equal(rec2338.state, 'Running');
      assert.equal(rec2338.attemptCount, 11);
      assert.equal(rec2338.modelTier, 'slow_used');
      assert.equal(rec2338.haltedReason, null);
      assert.deepEqual(rec2338.blockedBy, []);
      assert.equal(
        postedComments.some(
          (c) =>
            c.url.endsWith('/issues/2338/comments') &&
            c.body.includes('"target":"worker"') &&
            c.body.includes('"attempt":11') &&
            c.body.includes('"model_tier":"primary"') &&
            c.body.includes('"reason":"unblocked-retry"'),
        ),
        true,
      );
      const rec2377 = (await (await stub.fetch('https://do/issue/2377')).json()).issue;
      assert.equal(rec2377.state, 'Halted');
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2377/comments')),
        false,
      );

      // 2. Bug 2 Timing 3: initial check_suite before CodeQL finishes claims check_suite.succeeded;
      //    later CodeQL check_suite with annotations_count > 0 STILL triggers review-recheck via distinct key!
      const suite1 = await send(
        'check_suite',
        {
          action: 'completed',
          repository: REPO,
          check_suite: {
            head_sha: SHA40,
            conclusion: 'success',
            head_branch: 'agent/issue-2174',
            pull_requests: [{ number: 2559, head: { ref: 'agent/issue-2174' } }],
          },
        },
        'del-2559-cs1',
      );
      assert.equal(suite1.effects, 1);
      codeQlHasAnnotations = true;
      const suite2 = await send(
        'check_suite',
        {
          action: 'completed',
          repository: REPO,
          check_suite: {
            head_sha: SHA40,
            conclusion: 'success',
            head_branch: 'agent/issue-2174',
            pull_requests: [{ number: 2559, head: { ref: 'agent/issue-2174' } }],
          },
        },
        'del-2559-cs2-codeql',
      );
      assert.equal(suite2.effects, 1);
      assert.equal(
        postedComments.filter((c) => c.url.endsWith('/issues/2559/comments') && c.body.includes('"review-recheck"'))
          .length,
        2,
      );

      // 3. Bug 2 bounce: oc-worker[bot] posts <!-- harness-v3:codeql-blocked --> -> transitions #2174 InReview -> Running
      //    and dispatches worker (deduped strictly once per pr+sha; untrusted commenters ignored).
      const untrustedBounce = normalizeWebhook(
        'issue_comment',
        {
          action: 'created',
          repository: REPO,
          sender: { login: 'outsider', type: 'User' },
          issue: { number: 2174, state: 'open' },
          comment: { body: `<!-- harness-v3:codeql-blocked pr=#2559 sha=${SHA40} -->\nspoof` },
        },
        false,
      );
      assert.equal(untrustedBounce.kind, 'ignore');

      const bouncePayload = {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 2174, state: 'open' },
        comment: {
          body: `<!-- harness-v3:codeql-blocked pr=#2559 sha=${SHA40} -->\nPR #2559 is BLOCKED by CodeQL alert #280.`,
        },
      };
      const bounce1 = await send('issue_comment', bouncePayload, 'del-2174-cql-1');
      assert.equal(bounce1.duplicate, false);
      assert.equal(bounce1.state, 'Running');
      const rec2174 = (await (await stub.fetch('https://do/issue/2174')).json()).issue;
      assert.equal(rec2174.state, 'Running');
      assert.equal(rec2174.substantiveFailures, 1);
      assert.equal(
        postedComments.some(
          (c) =>
            c.url.endsWith('/issues/2174/comments') &&
            c.body.includes('"target":"worker"') &&
            c.body.includes('"reason":"ci-failure"'),
        ),
        true,
      );

      // Duplicate codeql-blocked comment on same PR+SHA is strictly idempotent
      const bounce2 = await send('issue_comment', bouncePayload, 'del-2174-cql-2');
      assert.equal(bounce2.duplicate, true);
      assert.equal(bounce2.effects, 0);

      // 4. Bug 1 fail-closed on GraphQL failure + durable DO alarm recovery & exhaustion escalation,
      //    plus body-text-only dependents (both Halted and Backlog + needs-owner):
      await stub.fetch('https://do/seed', {
        method: 'POST',
        body: JSON.stringify({
          issues: [
            { issueNumber: 2521, nodeId: 'I_2521', state: 'Running', isTask: true, authorTrusted: true },
            { issueNumber: 2522, nodeId: 'I_2522', state: 'Running', isTask: true, authorTrusted: true },
            { issueNumber: 2523, nodeId: 'I_2523', state: 'Running', isTask: true, authorTrusted: true },
            {
              issueNumber: 2399,
              nodeId: 'I_2399',
              state: 'Halted',
              isTask: true,
              authorTrusted: true,
              blockedBy: [2521],
              haltedReason: 'identical_failure',
            },
            {
              issueNumber: 2398,
              nodeId: 'I_2398',
              state: 'Backlog',
              isTask: true,
              authorTrusted: true,
              blockedBy: [2521],
            },
            {
              issueNumber: 2397,
              nodeId: 'I_2397',
              state: 'Backlog',
              isTask: true,
              authorTrusted: true,
              blockedBy: [2522],
            },
            {
              issueNumber: 2396,
              nodeId: 'I_2396',
              state: 'Backlog',
              isTask: true,
              authorTrusted: true,
              blockedBy: [2522],
            },
            {
              issueNumber: 2394,
              nodeId: 'I_2394',
              state: 'Backlog',
              isTask: true,
              authorTrusted: true,
              blockedBy: [2523],
            },
          ],
        }),
      });
      let fail2521Graphql = true;
      let fail2523Graphql = true;
      const addedLabelsByIssue = new Map();
      const prevHandler = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (method === 'POST' && /\/issues\/(\d+)\/labels$/.test(u)) {
          const num = Number(u.match(/\/issues\/(\d+)\/labels$/)[1]);
          const body = JSON.parse(String(init?.body ?? '{}'));
          const list = addedLabelsByIssue.get(num) ?? [];
          list.push(...(body.labels ?? []));
          addedLabelsByIssue.set(num, list);
          return Response.json([]);
        }
        if (method === 'GET' && /\/issues\/2523\/comments/.test(u)) {
          return Response.json(postedComments.filter((c) => c.url.endsWith('/issues/2523/comments')));
        }
        if (u.includes('/graphql')) {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          const q = String(parsed.query ?? '');
          if (q.includes('blocking(') && parsed.variables?.num === 2521) {
            if (fail2521Graphql) {
              return Response.json({ errors: [{ message: 'transient graphql outage' }] });
            }
            return Response.json({
              data: {
                repository: {
                  issue: {
                    blocking: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: 'I_2399',
                          number: 2399,
                          state: 'OPEN',
                          body: '',
                          author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                          blockedBy: {
                            pageInfo: { hasNextPage: false },
                            nodes: [{ number: 2521, state: 'CLOSED' }],
                          },
                        },
                        {
                          id: 'I_2395',
                          number: 2395,
                          state: 'OPEN',
                          body: '',
                          author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                          blockedBy: {
                            pageInfo: { hasNextPage: false },
                            nodes: [{ number: 2521, state: 'CLOSED' }],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            });
          }
          if (q.includes('blocking(') && parsed.variables?.num === 2523) {
            if (fail2523Graphql) {
              return Response.json({ errors: [{ message: 'persistent graphql outage' }] });
            }
            return Response.json({
              data: {
                repository: { issue: { blocking: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
              },
            });
          }
          if (q.includes('blocking(') && parsed.variables?.num === 2522) {
            return Response.json({
              data: {
                repository: { issue: { blocking: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
              },
            });
          }
          if (q.includes('blockedBy(')) {
            return Response.json({
              data: {
                repository: { issue: { blockedBy: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
              },
            });
          }
        }
        if (method === 'GET' && u.endsWith('/issues/2394')) {
          return Response.json({
            number: 2394,
            node_id: 'I_2394',
            state: 'open',
            type: { name: 'Task' },
            user: { login: BOT_LOGINS.worker },
            labels: [],
          });
        }
        if (method === 'GET' && u.endsWith('/issues/2398')) {
          return Response.json({
            number: 2398,
            node_id: 'I_2398',
            state: 'open',
            type: { name: 'Task' },
            user: { login: BOT_LOGINS.worker },
            labels: [],
          });
        }
        if (method === 'GET' && u.endsWith('/issues/2397')) {
          return Response.json({
            number: 2397,
            node_id: 'I_2397',
            state: 'open',
            type: { name: 'Task' },
            user: { login: BOT_LOGINS.worker },
            labels: [{ name: 'needs-owner' }],
          });
        }
        if (method === 'GET' && u.endsWith('/issues/2396')) {
          return Response.json({
            number: 2396,
            node_id: 'I_2396',
            state: 'open',
            type: { name: 'Task' },
            user: { login: BOT_LOGINS.worker },
            labels: [],
          });
        }
        return prevHandler(url, init);
      };
      // (a) GraphQL outage on #2521: BOTH Halted #2399 and SQL-only Backlog #2398 stay held with blockedBy=[2521],
      //     and durable DO unblock_retry:2521 is scheduled; once GitHub recovers, DO alarm() unblocks & dispatches
      //     #2399 (Halted->Running), #2398 (SQL-only Backlog->Running), and #2395 (unseeded native->Running)!
      const close2521 = await send(
        'issues',
        {
          action: 'closed',
          repository: REPO,
          issue: {
            number: 2521,
            state: 'closed',
            state_reason: 'completed',
            node_id: 'I_2521',
            user: { login: 'pycabbage' },
            body: '',
          },
        },
        'del-2521-close-gql-err',
      );
      assert.equal(close2521.state, 'Done');
      assert.equal((await (await stub.fetch('https://do/issue/2399')).json()).issue.state, 'Halted');
      assert.deepEqual((await (await stub.fetch('https://do/issue/2399')).json()).issue.blockedBy, [2521]);
      assert.equal((await (await stub.fetch('https://do/issue/2398')).json()).issue.state, 'Backlog');
      assert.deepEqual((await (await stub.fetch('https://do/issue/2398')).json()).issue.blockedBy, [2521]);
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2399/comments') || c.url.endsWith('/issues/2398/comments')),
        false,
      );
      assert.equal(
        storage.sql.exec("SELECT k FROM kv_meta WHERE k = 'unblock_retry:2521'").toArray().length,
        1,
        'transient GraphQL outage must persist durable unblock_retry row in DO',
      );

      // Recovery on DO alarm() after GitHub recovers
      fail2521Graphql = false;
      storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'unblock_retry:2521'");
      await doInst.alarm();
      assert.equal((await (await stub.fetch('https://do/issue/2399')).json()).issue.state, 'Running');
      assert.equal((await (await stub.fetch('https://do/issue/2398')).json()).issue.state, 'Running');
      assert.equal((await (await stub.fetch('https://do/issue/2395')).json()).issue.state, 'Running');
      assert.equal(
        postedComments.some(
          (c) => c.url.endsWith('/issues/2399/comments') && c.body.includes('"reason":"unblocked-retry"'),
        ),
        true,
      );
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2398/comments') && c.body.includes('"reason":"unblocked"')),
        true,
      );
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2395/comments') && c.body.includes('"reason":"unblocked"')),
        true,
      );
      assert.equal(
        storage.sql.exec("SELECT k FROM kv_meta WHERE k = 'unblock_retry:2521'").toArray().length,
        0,
        'recovered unblock_retry row must be acked',
      );

      // (b) Prolonged GraphQL outage on #2523 keeps retrying with capped backoff (L-117/L-119/L-126:
      //     NO needs-owner halt, NO clearing blockedBy, posts at most one diagnostic comment on #2523),
      //     and self-heals automatically once GitHub recovers!
      const close2523 = await send(
        'issues',
        {
          action: 'closed',
          repository: REPO,
          issue: {
            number: 2523,
            state: 'closed',
            state_reason: 'completed',
            node_id: 'I_2523',
            user: { login: 'pycabbage' },
            body: '',
          },
        },
        'del-2523-close-gql-perm-err',
      );
      assert.equal(close2523.state, 'Done');
      for (let i = 0; i < 6; i++) {
        storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'unblock_retry:2523'");
        await doInst.alarm();
      }
      const duringOutage2394 = (await (await stub.fetch('https://do/issue/2394')).json()).issue;
      assert.equal(duringOutage2394.state, 'Backlog');
      assert.deepEqual(duringOutage2394.blockedBy, [2523]);
      assert.equal(addedLabelsByIssue.get(2394), undefined, 'L-117/L-126: must never apply needs-owner on retry cap');
      const delayedNotes = postedComments.filter(
        (c) =>
          c.url.endsWith('/issues/2523/comments') &&
          c.body.includes('<!-- harness-v3:unblock-retry-delayed blocker=#2523 -->') &&
          c.body.includes('#2394'),
      );
      assert.equal(delayedNotes.length, 1, 'posts at most one deduplicated diagnostic comment during prolonged outage');
      assert.equal(
        storage.sql.exec("SELECT k FROM kv_meta WHERE k = 'unblock_retry:2523'").toArray().length,
        1,
        'unblock_retry row must remain durable until GitHub recovers',
      );
      // Once GitHub recovers, the next DO alarm tick self-heals #2394 automatically with zero operator action!
      fail2523Graphql = false;
      storage.sql.exec("UPDATE kv_meta SET v = json_set(v, '$.nextAttemptAt', 1) WHERE k = 'unblock_retry:2523'");
      await doInst.alarm();
      const healed2394 = (await (await stub.fetch('https://do/issue/2394')).json()).issue;
      assert.equal(healed2394.state, 'Running');
      assert.deepEqual(healed2394.blockedBy, []);
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2394/comments') && c.body.includes('"reason":"unblocked"')),
        true,
      );
      assert.equal(
        storage.sql.exec("SELECT k FROM kv_meta WHERE k = 'unblock_retry:2523'").toArray().length,
        0,
        'self-healed unblock_retry row must be acked',
      );
      // (c) Body-text-only blockers on #2522: Backlog #2397 WITH needs-owner stays held; Backlog #2396 WITHOUT needs-owner launches!
      const close2522 = await send(
        'issues',
        {
          action: 'closed',
          repository: REPO,
          issue: {
            number: 2522,
            state: 'closed',
            state_reason: 'completed',
            node_id: 'I_2522',
            user: { login: 'pycabbage' },
            body: '',
          },
        },
        'del-2522-close-body-only',
      );
      assert.equal(close2522.state, 'Done');
      assert.equal((await (await stub.fetch('https://do/issue/2397')).json()).issue.state, 'Backlog');
      assert.equal((await (await stub.fetch('https://do/issue/2396')).json()).issue.state, 'Running');
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2397/comments')),
        false,
      );
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2396/comments') && c.body.includes('"reason":"unblocked"')),
        true,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('Layer B E2E: pull_request.enqueued, live MQ guards (blocker.closed / open-pr / dispatch-worker), stage=spec, and 8x infra_loop halt', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const storage = createMockDoStorage();
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-layer-b',
      KILL_SWITCH_KV: ksKv,
    };
    const doInst = new BridgeStateDO({ storage }, env);
    const stub = wrapDoStub(doInst);
    env.BRIDGE_STATE_DO = { idFromName: () => 'singleton', get: () => stub };

    const sha2297 = 'e'.repeat(40);
    await stub.fetch('https://do/seed', {
      method: 'POST',
      body: JSON.stringify({
        issues: [
          { issueNumber: 2250, nodeId: 'I_2250', state: 'Running', isTask: true, authorTrusted: true },
          {
            issueNumber: 2252,
            nodeId: 'I_2252',
            state: 'Backlog',
            isTask: true,
            authorTrusted: true,
            blockedBy: [2250],
          },
          { issueNumber: 2253, nodeId: 'I_2253', state: 'Running', isTask: true, authorTrusted: true },
          { issueNumber: 2254, nodeId: 'I_2254', state: 'Running', isTask: true, authorTrusted: true },
          { issueNumber: 2662, nodeId: 'I_2662', state: 'Running', isTask: true, authorTrusted: true },
          { issueNumber: 2663, nodeId: 'I_2663', state: 'Ready', isTask: true, authorTrusted: true },
        ],
      }),
    });

    const queuedByBranch = new Map([
      ['agent/issue-2252', { number: 2297, headRefOid: sha2297, position: 7, state: 'UNMERGEABLE' }],
      ['agent/issue-2253', { number: 2298, headRefOid: sha2297, position: 3, state: 'QUEUED' }],
      ['agent/issue-2255', { number: 2299, headRefOid: sha2297, position: 2, state: 'QUEUED' }],
    ]);
    const postedComments = [];
    const addedLabels = new Map();
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_layer_b', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        const q = String(parsed.query ?? '');
        if (q.includes('mergeQueueEntry')) {
          const hit = queuedByBranch.get(parsed.variables?.headRefName);
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  nodes: hit
                    ? [
                        {
                          number: hit.number,
                          headRefOid: hit.headRefOid,
                          isCrossRepository: false,
                          author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                          headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                          mergeQueueEntry: { position: hit.position, state: hit.state },
                        },
                      ]
                    : [],
                },
              },
            },
          });
        }
        if (q.includes('blocking(')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'I_2252',
                        number: 2252,
                        state: 'OPEN',
                        body: '',
                        author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                        issueType: { name: 'Task' },
                        labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                        blockedBy: {
                          pageInfo: { hasNextPage: false },
                          nodes: [{ number: 2250, state: 'CLOSED' }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('blockedBy(')) {
          return Response.json({
            data: { repository: { issue: { blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
          });
        }
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1' } } } });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } } });
      }
      if (method === 'POST' && /\/issues\/(\d+)\/comments$/.test(u)) {
        postedComments.push({ url: u, body: JSON.parse(String(init?.body ?? '{}')).body });
        return Response.json({ id: postedComments.length });
      }
      if (method === 'POST' && /\/issues\/(\d+)\/labels$/.test(u)) {
        const num = Number(u.match(/\/issues\/(\d+)\/labels$/)[1]);
        const list = addedLabels.get(num) ?? [];
        list.push(...(JSON.parse(String(init?.body ?? '{}')).labels ?? []));
        addedLabels.set(num, list);
        return Response.json([]);
      }
      return Response.json({ ok: true });
    };

    const send = async (event, payload, delivery) => {
      const body = JSON.stringify(payload);
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-layer-b', body),
            'x-github-event': event,
            'x-github-delivery': delivery,
          },
          body,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      return resp.json();
    };

    try {
      // 1. pull_request.enqueued moves Running #2254 -> InReview
      const enq = await send(
        'pull_request',
        {
          action: 'enqueued',
          repository: REPO,
          pull_request: {
            number: 2300,
            user: { login: BOT_LOGINS.worker },
            head: { ref: 'agent/issue-2254', sha: sha2297, repo: REPO },
            base: { ref: 'main', repo: REPO },
          },
        },
        'del-enq-2254',
      );
      assert.equal(enq.state, 'InReview');
      const rec2254 = (await (await stub.fetch('https://do/issue/2254')).json()).issue;
      assert.equal(rec2254.activePrNumber, 2300);

      // 2. issues.closed on #2250 finds live queued PR #2297 for dependent #2252 -> parks #2252 InReview (zero worker launch!)
      await send(
        'issues',
        {
          action: 'closed',
          repository: REPO,
          issue: {
            number: 2250,
            state: 'closed',
            state_reason: 'completed',
            node_id: 'I_2250',
            user: { login: 'pycabbage' },
            body: '',
          },
        },
        'del-close-2250',
      );
      const rec2252 = (await (await stub.fetch('https://do/issue/2252')).json()).issue;
      assert.equal(rec2252.state, 'InReview');
      assert.equal(rec2252.activePrNumber, 2297);
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2252/comments')),
        false,
      );

      // 3. worker.failed(open-pr) for #2253 when PR #2298 is queued -> parks InReview with zero retry/decompose!
      const openPrRes = await send(
        'issue_comment',
        {
          action: 'created',
          repository: REPO,
          sender: { login: BOT_LOGINS.worker, type: 'Bot' },
          issue: { number: 2253, state: 'open' },
          comment: {
            body: `<!-- harness-v3:report ${JSON.stringify({
              event: 'worker.failed',
              issue: 2253,
              attempt: 1,
              idempotency_key: 'worker:2253:1',
              run_id: 9001,
              stage: 'open-pr',
              signature: 'aaaaaaaaaaaaaaaa',
            })} -->`,
          },
        },
        'del-openpr-2253',
      );
      assert.equal(openPrRes.state, 'InReview');
      const rec2253 = (await (await stub.fetch('https://do/issue/2253')).json()).issue;
      assert.equal(rec2253.activePrNumber, 2298);
      assert.equal(rec2253.substantiveFailures, 0);
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2253/comments')),
        false,
      );

      // 4. dispatch-worker live MQ guard on fresh issue.opened #2255 (whose PR #2299 is already queued) skips launch & reconciles InReview!
      await send(
        'issues',
        {
          action: 'opened',
          repository: REPO,
          issue: {
            number: 2255,
            node_id: 'I_2255',
            state: 'open',
            type: { name: 'Task' },
            user: { login: 'pycabbage' },
            body: 'Task',
          },
        },
        'del-open-2255',
      );
      const rec2255 = (await (await stub.fetch('https://do/issue/2255')).json()).issue;
      assert.equal(rec2255.state, 'InReview');
      assert.equal(rec2255.activePrNumber, 2299);
      assert.equal(
        postedComments.some((c) => c.url.endsWith('/issues/2255/comments')),
        false,
      );

      // 5. worker.failed(stage=spec) on #2662 halts immediately with spec_invalid + needs-owner (zero retries)
      const specRes = await send(
        'issue_comment',
        {
          action: 'created',
          repository: REPO,
          sender: { login: BOT_LOGINS.worker, type: 'Bot' },
          issue: { number: 2662, state: 'open' },
          comment: {
            body: `<!-- harness-v3:report ${JSON.stringify({
              event: 'worker.failed',
              issue: 2662,
              attempt: 1,
              idempotency_key: 'worker:2662:1',
              run_id: 9002,
              stage: 'spec',
              signature: 'bbbbbbbbbbbbbbbb',
            })} -->`,
          },
        },
        'del-spec-2662',
      );
      assert.equal(specRes.state, 'Halted');
      const rec2662 = (await (await stub.fetch('https://do/issue/2662')).json()).issue;
      assert.equal(rec2662.haltedReason, 'spec_invalid');
      assert.deepEqual(addedLabels.get(2662), ['needs-owner']);

      // 6. 8 consecutive identical worker.failed(stage=infra) reports halt #2663 with infra_loop + needs-owner
      for (let i = 1; i <= FSM_THRESHOLDS.maxIdenticalInfraFailures; i++) {
        await stub.fetch('https://do/event', {
          method: 'POST',
          body: JSON.stringify({ issueNumber: 2663, event: { type: 'dispatch.launch', killSwitch: false } }),
        });
        const infraRes = await send(
          'issue_comment',
          {
            action: 'created',
            repository: REPO,
            sender: { login: BOT_LOGINS.worker, type: 'Bot' },
            issue: { number: 2663, state: 'open' },
            comment: {
              body: `<!-- harness-v3:report ${JSON.stringify({
                event: 'worker.failed',
                issue: 2663,
                attempt: i,
                idempotency_key: `worker:2663:${i}`,
                run_id: 9100 + i,
                stage: 'infra',
                signature: 'cccccccccccccccc',
              })} -->`,
            },
          },
          `del-infra-2663-${i}`,
        );
        if (i < FSM_THRESHOLDS.maxIdenticalInfraFailures) {
          assert.equal(infraRes.state, 'Ready');
        } else {
          assert.equal(infraRes.state, 'Halted');
        }
      }
      const rec2663 = (await (await stub.fetch('https://do/issue/2663')).json()).issue;
      assert.equal(rec2663.haltedReason, 'infra_loop');
      assert.equal(rec2663.consecutiveInfraFailures, FSM_THRESHOLDS.maxIdenticalInfraFailures);
      assert.deepEqual(addedLabels.get(2663), ['needs-owner']);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });
});
