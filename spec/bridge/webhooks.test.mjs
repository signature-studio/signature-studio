import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  CRON_LIMITS,
  isTrustedTaskAuthor,
  parseBlockedByFromBody,
  resolveDispatchMode,
} from '../../pm-work/project-bridge/src/config.ts';
import { parseDispatch } from '../../tools/harness/dispatch.mjs';
import { clearTokenCache, dispatchWorkflow, formatDispatchComment } from '../../pm-work/project-bridge/src/github.ts';
import { reconcileIssue } from '../../pm-work/project-bridge/src/policy.ts';
import { createMemoryKv, installCloudflareShim } from './_helpers.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

installCloudflareShim();
const { normalizeWebhook, parseStructuredReport, verifyHmacSha256 } =
  await import('../../pm-work/project-bridge/src/webhooks.ts');
const { handleScheduled } = await import('../../pm-work/project-bridge/src/cron.ts');
const { app } = await import('../../pm-work/project-bridge/src/index.ts');

const sign = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const SHA40 = 'a'.repeat(40);
const REPO = { full_name: BRIDGE_CONFIG.repoFull };

describe('webhooks.ts & stateless router.ts (ZERO DO, KILL_SWITCH_KV only)', () => {
  it('verifies HMAC-SHA256 strictly (rejects wrong secret, tampering, sha1, missing), rejects invalid DISPATCH_MODE, and returns 404 on retired /internal/*', async () => {
    const secret = 'top-secret-webhook-key';
    const body = JSON.stringify({ ok: true });
    const sig = sign(secret, body);
    assert.equal(await verifyHmacSha256(secret, body, sig), true);
    assert.equal(await verifyHmacSha256(secret, `${body} `, sig), false);
    assert.equal(await verifyHmacSha256('wrong-secret', body, sig), false);
    assert.equal(await verifyHmacSha256(secret, body, 'sha1=deadbeef'), false);
    assert.equal(await verifyHmacSha256(undefined, body, sig), false);

    assert.equal(resolveDispatchMode(undefined), 'comment-router');
    assert.throws(() => resolveDispatchMode('workflow-dispatch'), /Unsupported DISPATCH_MODE/);

    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: secret,
      KILL_SWITCH_KV: ksKv,
    };

    const health = await app.fetch(new Request('https://bridge/health'), env);
    assert.equal(health.status, 200);
    const hJson = await health.json();
    assert.equal(hJson.ok, true);
    assert.equal(hJson.stateless, true);
    assert.equal('do' in hJson, false);

    const ks = await app.fetch(new Request('https://bridge/kill-switch'), env);
    assert.equal(ks.status, 200);
    assert.deepEqual(await ks.json(), { enabled: false });

    for (const p of ['/internal/seed', '/internal/report', '/internal/do/issues']) {
      const r = await app.fetch(new Request(`https://bridge${p}`, { method: 'POST', body: '{}' }), env);
      assert.equal(r.status, 404, `expected 404 for retired route ${p}`);
      assert.deepEqual(await r.json(), { ok: false, error: 'not found' });
    }
    // DLV-21 strict route guard: unknown arbitrary routes must also return 404
    const unknownRoute = await app.fetch(new Request('https://bridge/admin/debug', { method: 'GET' }), env);
    assert.equal(unknownRoute.status, 404, 'expected 404 for unknown route GET /admin/debug');
    assert.deepEqual(await unknownRoute.json(), { ok: false, error: 'not found' });
  });

  it('enforces report anti-forgery (cross-issue mismatch, nested TransitionEvent, legacy summary-only), Dependabot check_suite routing, and dispatch.mjs round-trip', () => {
    // (a) Cross-issue mismatch rejected
    assert.equal(
      parseStructuredReport({ event: 'worker.failed', issue: 999, stage: 'agent', signature: 'abcd1234abcd1234' }, 77),
      null,
    );
    // (b) Nested raw TransitionEvent pass-through rejected
    assert.equal(
      parseStructuredReport({ issue: 77, event: { type: 'operator.reset', senderTrusted: true } }, 77),
      null,
    );
    // (c) Legacy summary-only format (missing signature) rejected
    assert.equal(
      parseStructuredReport({ event: 'worker.failed', issue: 77, stage: 'agent', summary: 'old format' }, 77),
      null,
    );
    // Valid canonical report accepted (and never exposes caller-supplied killSwitch/trust fields)
    const rep = parseStructuredReport(
      {
        event: 'worker.failed',
        issue: 77,
        attempt: 1,
        stage: 'spec',
        signature: 'abcd1234abcd1234',
        idempotency_key: 'worker:77:1',
        run_id: 99,
        killSwitch: false,
      },
      77,
    );
    assert.equal(rep.event.type, 'worker.failed');
    assert.equal(rep.event.stage, 'spec');
    assert.equal('killSwitch' in rep.event, false);

    // Full table-driven Dependabot check_suite classification
    const mkSuite = (conclusion) =>
      normalizeWebhook('check_suite', {
        action: 'completed',
        repository: REPO,
        check_suite: {
          head_sha: SHA40,
          conclusion,
          head_branch: 'dependabot/npm_and_yarn/app/hono-4.13.25',
          pull_requests: [{ number: 88, head: { ref: 'dependabot/npm_and_yarn/app/hono-4.13.25' } }],
        },
      });
    for (const fatal of ['failure', 'timed_out', 'action_required', 'startup_failure']) {
      assert.equal(mkSuite(fatal).mode, 'disarm', `expected fatal disarm for ${fatal}`);
    }
    for (const verify of ['cancelled', 'stale']) {
      assert.equal(mkSuite(verify).mode, 'verify-failure', `expected verify-failure for ${verify}`);
    }
    for (const ok of ['success', 'neutral']) {
      assert.equal(mkSuite(ok).mode, 'recheck', `expected recheck for ${ok}`);
    }
    // Agent PR check_suite always enables inspectRestChecks so CodeQL annotations are inspected via REST
    const agentSuite = normalizeWebhook('check_suite', {
      action: 'completed',
      repository: REPO,
      check_suite: {
        head_sha: SHA40,
        conclusion: 'success',
        head_branch: 'agent/issue-77',
        pull_requests: [{ number: 91, head: { ref: 'agent/issue-77' } }],
      },
    });
    assert.equal(agentSuite.trigger, 'check_suite');
    assert.equal(agentSuite.inspectRestChecks, true);

    // Trust-boundary negatives: untrusted drain/codeql/restack, closed typed, non-main Dependabot, stacked agent PRs, oc-pm review gate
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'outsider', type: 'User' },
        issue: { number: 808, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain -->' },
      }).kind,
      'ignore',
    );
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'outsider', type: 'User' },
        issue: { number: 77, state: 'open' },
        comment: { body: `<!-- harness-v3:codeql-blocked pr=#99 sha=${SHA40} -->` },
      }).kind,
      'ignore',
    );
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'outsider', type: 'User' },
        issue: { number: 77, state: 'open' },
        comment: { body: '<!-- harness-v3:restack-conflict pr=#99 -->' },
      }).kind,
      'ignore',
    );
    assert.equal(
      normalizeWebhook('issues', {
        action: 'typed',
        repository: REPO,
        issue: { number: 77, state: 'closed' },
      }).reason,
      'issue-not-open',
    );
    const reopenedTrusted = normalizeWebhook('issues', {
      action: 'reopened',
      repository: REPO,
      issue: { number: 77, state: 'open', user: { login: 'pycabbage' } },
    });
    assert.equal(reopenedTrusted.trigger, 'issue.reopened');
    assert.equal(reopenedTrusted.authorTrusted, true, 'trusted author on issues.reopened must set authorTrusted=true');

    const reopenedUntrusted = normalizeWebhook('issues', {
      action: 'reopened',
      repository: REPO,
      issue: { number: 77, state: 'open', user: { login: 'random-outsider' } },
    });
    assert.equal(reopenedUntrusted.trigger, 'issue.reopened');
    assert.equal(
      reopenedUntrusted.authorTrusted,
      false,
      'untrusted author on issues.reopened must set authorTrusted=false',
    );
    assert.equal(
      reconcileIssue(
        {
          issueNumber: 77,
          nodeId: 'I_77',
          state: 'OPEN',
          stateReason: null,
          isTask: true,
          authorTrusted: false,
          hasNeedsOwnerLabel: false,
          openBlockedBy: [],
          projectItemId: 'PVTI_77',
          projectStatus: 'Done',
          comments: [],
          openPr: null,
        },
        { trigger: 'issue.reopened', killSwitch: false, nowMs: 1_765_000_000_000 },
      ).effects.length,
      0,
      'untrusted issues.reopened must never launch worker',
    );
    assert.equal(
      normalizeWebhook('pull_request', {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 90,
          draft: false,
          user: { login: BOT_LOGINS.dependabot },
          head: { ref: 'dependabot/npm_and_yarn/app/hono-4.13.25', sha: SHA40, repo: REPO },
          base: { ref: 'develop', repo: REPO },
        },
      }).reason,
      'dependabot-non-main-base',
    );
    // Stacked agent PR targeting agent/issue-50 is accepted; non-agent base is rejected
    assert.equal(
      normalizeWebhook('pull_request', {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 91,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'agent/issue-50', repo: REPO },
        },
      }).trigger,
      'pr.opened',
    );
    assert.equal(
      normalizeWebhook('pull_request', {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 92,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'feature/random', repo: REPO },
        },
      }).reason,
      'non-agent-pr',
    );
    // pull_request_review CHANGES_REQUESTED oc-pm gate
    assert.equal(
      normalizeWebhook('pull_request_review', {
        action: 'submitted',
        repository: REPO,
        review: {
          id: 5,
          user: { login: BOT_LOGINS.review },
          state: 'changes_requested',
          commit_id: SHA40,
        },
        pull_request: { number: 91, head: { ref: 'agent/issue-77', sha: SHA40 } },
      }).trigger,
      'review.changes_requested',
    );
    assert.equal(
      normalizeWebhook('pull_request_review', {
        action: 'submitted',
        repository: REPO,
        review: {
          id: 6,
          user: { login: 'random-user' },
          state: 'changes_requested',
          commit_id: SHA40,
        },
        pull_request: { number: 91, head: { ref: 'agent/issue-77', sha: SHA40 } },
      }).kind,
      'ignore',
    );

    // Trusted operator reset vs untrusted user
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'pycabbage' },
        issue: { number: 77, state: 'open' },
        comment: { body: '@oc-bridge reset' },
      }).trigger,
      'operator.reset',
    );
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'random-outsider' },
        issue: { number: 77, state: 'open' },
        comment: { body: '@oc-bridge reset' },
      }).kind,
      'ignore',
    );

    // Positive normalizations: body Blocked by parsing & author trust, trusted restack-conflict,
    // trusted client-error-drain (with & without rearm), review approved, PR enqueued/dequeued
    assert.deepEqual(parseBlockedByFromBody('Task\nBlocked by #12, #34'), [12, 34]);
    assert.equal(isTrustedTaskAuthor('pycabbage'), true);
    assert.equal(isTrustedTaskAuthor(BOT_LOGINS.worker), true);
    assert.equal(isTrustedTaskAuthor(BOT_LOGINS.bridge), false);
    assert.equal(isTrustedTaskAuthor('random-outsider'), false);

    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 77, state: 'open' },
        comment: { body: '<!-- harness-v3:restack-conflict pr=#99 -->' },
      }).trigger,
      'pr.conflict',
    );
    assert.deepEqual(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 808, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain -->' },
      }),
      { kind: 'client-error-redrive', issueNumber: 808, rearm: false },
    );
    assert.deepEqual(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 808, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain rearm -->' },
      }),
      { kind: 'client-error-redrive', issueNumber: 808, rearm: true },
    );
    const revApp = normalizeWebhook('pull_request_review', {
      action: 'submitted',
      repository: REPO,
      review: { id: 7, user: { login: BOT_LOGINS.review }, state: 'approved', commit_id: SHA40 },
      pull_request: { number: 91, head: { ref: 'agent/issue-77', sha: SHA40 } },
    });
    assert.equal(revApp.trigger, 'review.approved');
    assert.equal(revApp.inspectRestChecks, true);

    assert.equal(
      normalizeWebhook('pull_request', {
        action: 'enqueued',
        repository: REPO,
        pull_request: {
          number: 91,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      }).trigger,
      'pr.enqueued',
    );
    const prDeq = normalizeWebhook(
      'pull_request',
      {
        action: 'dequeued',
        reason: 'MERGE_CONFLICT',
        repository: REPO,
        pull_request: {
          number: 91,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      },
      undefined,
      'deliv-uuid-001',
    );
    assert.equal(prDeq.trigger, 'pr.dequeued');
    assert.equal(prDeq.dequeueReason, 'MERGE_CONFLICT');
    assert.equal(prDeq.deliveryId, 'deliv-uuid-001');
    assert.equal(prDeq.releaseDependabot, true);

    // run_id-scoped pm.done dedup key exact format (strict check)
    const pmDone1 = parseStructuredReport(
      {
        event: 'pm.done',
        issue: 77,
        prereqs: [],
        idempotency_key: 'pm:decompose:77:3:1',
        run_id: 501,
      },
      77,
    );
    const pmDone2 = parseStructuredReport(
      {
        event: 'pm.done',
        issue: 77,
        prereqs: [],
        idempotency_key: 'pm:decompose:77:3:1',
        run_id: 502,
      },
      77,
    );
    assert.equal(pmDone1.idempotencyKey, 'report:pm:decompose:77:3:1:run-501:pm-done');
    assert.equal(pmDone2.idempotencyKey, 'report:pm:decompose:77:3:1:run-502:pm-done');

    const T0 = 1_765_000_000_000;
    const mkWorkerDisp = (attempt, ts) => ({
      authorLogin: BOT_LOGINS.bridge,
      body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 77, attempt, model_tier: 'primary', idempotency_key: `worker:77:${attempt}` })} -->`,
      createdAtMs: ts,
    });
    const mkWorkerRep = (payload, ts) => ({
      authorLogin: BOT_LOGINS.worker,
      body: `<!-- harness-v3:report ${JSON.stringify(payload)} -->`,
      createdAtMs: ts,
    });
    // Late attempt-1 worker.pr_opened ignored during attempt 2 (strict empty effects assertion); attempt-2 worker.failed launches attempt 3
    const attempt2Active = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          mkWorkerDisp(1, T0 - 200 * 60_000),
          mkWorkerDisp(2, T0 - 5 * 60_000),
          mkWorkerRep(
            {
              event: 'worker.pr_opened',
              issue: 77,
              attempt: 1,
              pr: 91,
              idempotency_key: 'worker:77:1',
            },
            T0 - 10_000,
          ),
        ],
        openPr: null,
      },
      { trigger: 'worker.pr_opened', killSwitch: false, nowMs: T0 },
    );
    assert.equal(attempt2Active.reason, 'active-run-in-flight');
    assert.deepEqual(attempt2Active.effects, []);
    const attempt2Failed = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          mkWorkerDisp(1, T0 - 200 * 60_000),
          mkWorkerDisp(2, T0 - 5 * 60_000),
          mkWorkerRep(
            {
              event: 'worker.pr_opened',
              issue: 77,
              attempt: 1,
              pr: 91,
              idempotency_key: 'worker:77:1',
            },
            T0 - 20_000,
          ),
          mkWorkerRep(
            {
              event: 'worker.failed',
              issue: 77,
              attempt: 2,
              stage: 'judge',
              signature: 'aaaa1111bbbb2222',
              idempotency_key: 'worker:77:2',
            },
            T0 - 10_000,
          ),
        ],
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      attempt2Failed.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 3),
      true,
    );

    // 8 identical infra failures halt with infra_loop; per-SHA codeql-blocked dispatches once per SHA
    const infra8 = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: Array.from({ length: 8 }, (_, i) => [
          mkWorkerDisp(i + 1, T0 - (20 - i) * 60_000),
          mkWorkerRep(
            {
              event: 'worker.failed',
              issue: 77,
              attempt: i + 1,
              stage: 'infra',
              signature: 'ffff0000eeee1111',
              idempotency_key: `worker:77:${i + 1}`,
            },
            T0 - (20 - i) * 60_000 + 5_000,
          ),
        ]).flat(),
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(infra8.haltedReason, 'infra_loop');
    assert.equal(infra8.desiredStatus, 'Backlog');
    assert.equal(
      infra8.effects.some((e) => e.kind === 'add-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
      true,
      '8 consecutive identical stage=infra failures must add needs-owner label',
    );

    const codeqlPr = {
      prNumber: 91,
      headRef: 'agent/issue-77',
      headSha: SHA40,
      baseRef: 'main',
      isDraft: false,
      mergeable: 'MERGEABLE',
      autoMergeEnabled: false,
      inMergeQueue: false,
      updatedAtMs: T0 - 60_000,
      reviews: [],
      checkRuns: [],
      comments: [],
    };
    const cqFirst = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:codeql-blocked pr=#91 sha=${SHA40} -->`,
            createdAtMs: T0 - 5_000,
          },
        ],
        openPr: codeqlPr,
      },
      { trigger: 'codeql.blocked', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      cqFirst.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === `codeql-blocked:${SHA40.slice(0, 12)}`),
      true,
    );
    const cqDup = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:codeql-blocked pr=#91 sha=${SHA40} -->`,
            createdAtMs: T0 - 20_000,
          },
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 77, attempt: 1, model_tier: 'primary', reason: `codeql-blocked:${SHA40.slice(0, 12)}`, idempotency_key: 'worker:77:1' })} -->`,
            createdAtMs: T0 - 15_000,
          },
          mkWorkerRep(
            {
              event: 'worker.pr_opened',
              issue: 77,
              attempt: 1,
              pr: 91,
              head_sha: SHA40,
              idempotency_key: 'worker:77:1',
            },
            T0 - 10_000,
          ),
        ],
        openPr: codeqlPr,
      },
      { trigger: 'codeql.blocked', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      cqDup.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
      'per-SHA codeql-blocked must not re-dispatch on the same SHA',
    );
    // Stale-SHA or wrong-PR codeql.blocked MUST be ignored (never bounce a newer head!)
    const staleSha = 'b'.repeat(40);
    for (const [label, opts, commentBody] of [
      [
        'stale SHA in webhook options',
        { trigger: 'codeql.blocked', prNumber: 91, headSha: staleSha, killSwitch: false, nowMs: T0 },
        `<!-- harness-v3:codeql-blocked pr=#91 sha=${staleSha} -->`,
      ],
      [
        'wrong PR number in webhook options',
        { trigger: 'codeql.blocked', prNumber: 999, headSha: SHA40, killSwitch: false, nowMs: T0 },
        `<!-- harness-v3:codeql-blocked pr=#999 sha=${SHA40} -->`,
      ],
      [
        'stale SHA in comment timeline without options',
        { trigger: 'codeql.blocked', killSwitch: false, nowMs: T0 },
        `<!-- harness-v3:codeql-blocked pr=#91 sha=${staleSha} -->`,
      ],
    ]) {
      const cqStale = reconcileIssue(
        {
          issueNumber: 77,
          nodeId: 'I_77',
          state: 'OPEN',
          stateReason: null,
          isTask: true,
          authorTrusted: true,
          hasNeedsOwnerLabel: false,
          openBlockedBy: [],
          projectItemId: 'PVTI_77',
          projectStatus: 'In review',
          comments: [{ authorLogin: BOT_LOGINS.worker, body: commentBody, createdAtMs: T0 - 5_000 }],
          openPr: codeqlPr,
        },
        opts,
      );
      assert.equal(
        cqStale.effects.some((e) => e.kind === 'dispatch-worker'),
        false,
        `codeql.blocked with ${label} must NOT dispatch a fix worker onto the live head`,
      );
    }

    // stage=spec immediate halt (0 retries + needs-owner label)
    const specHalt = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          mkWorkerDisp(1, T0 - 20_000),
          mkWorkerRep(
            {
              event: 'worker.failed',
              issue: 77,
              attempt: 1,
              stage: 'spec',
              signature: 'bad-accept',
              idempotency_key: 'worker:77:1',
            },
            T0 - 10_000,
          ),
        ],
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(specHalt.haltedReason, 'spec_invalid');
    assert.equal(
      specHalt.effects.some((e) => e.kind === 'add-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
      true,
    );
    assert.equal(
      specHalt.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // Clean MQ dequeue is NOT swallowed by an earlier review.approved auto-merge cooldown;
    // AND 2nd dequeue on the SAME SHA (maxMqRecheckPerSha=1) escalates to merge-conflict worker!
    const deqNotSwallowed = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: {
          ...codeqlPr,
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA40,
              submittedAtMs: T0 - 30_000,
            },
          ],
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
          comments: [
            {
              authorLogin: BOT_LOGINS.bridge,
              body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 91, head_sha: SHA40, mode: 'auto-merge', idempotency_key: `review:recheck:91:${SHA40}` })} -->`,
              createdAtMs: T0 - 15_000,
            },
          ],
        },
      },
      { trigger: 'pr.dequeued', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      deqNotSwallowed.effects.some(
        (e) =>
          e.kind === 'dispatch-review' &&
          e.reason === 'dequeued-recheck' &&
          e.idempotencyKey === `review:recheck:deq:91:${SHA40}:1`,
      ),
      true,
    );

    // Stateless X-GitHub-Delivery redelivery idempotency on pull_request dequeued:
    // Delivery 1 embeds :d-<deliveryId> in idempotencyKey (parseable by dispatch.mjs!),
    // exact redelivery of Delivery 1 returns duplicate-delivery (effects: [], NEVER escalates to merge-conflict!),
    // and a DISTINCT Delivery 2 escalates to merge-conflict!
    const deqDelivery1 = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: {
          ...codeqlPr,
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA40,
              submittedAtMs: T0 - 30_000,
            },
          ],
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
          comments: [],
        },
      },
      { trigger: 'pr.dequeued', deliveryId: 'deliv-deq-1', killSwitch: false, nowMs: T0 },
    );
    const deq1Fx = deqDelivery1.effects.find((e) => e.kind === 'dispatch-review');
    assert.ok(deq1Fx);
    assert.equal(deq1Fx.idempotencyKey, `review:recheck:deq:91:${SHA40}:1:d-deliv-deq-1`);
    const deq1Comment = formatDispatchComment({
      target: 'review-recheck',
      pr: 91,
      head_sha: SHA40,
      mode: 'auto-merge',
      reason: 'dequeued-recheck',
      idempotency_key: deq1Fx.idempotencyKey,
    });
    const parsedDeq1 = parseDispatch({
      action: 'created',
      issue: { number: 91, pull_request: {} },
      comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: deq1Comment },
    });
    assert.equal(parsedDeq1.ok, true, 'deliveryId-suffixed idempotency_key must pass dispatch.mjs validation');
    assert.equal(parsedDeq1.outputs.idempotency_key, deq1Fx.idempotencyKey);

    const prAfterDeq1 = {
      ...codeqlPr,
      reviews: [
        {
          authorLogin: BOT_LOGINS.review,
          state: 'APPROVED',
          commitOid: SHA40,
          submittedAtMs: T0 - 300_000,
        },
      ],
      checkRuns: [
        {
          id: 1,
          name: BRIDGE_CONFIG.requiredTier0CheckName,
          status: 'completed',
          conclusion: 'success',
        },
      ],
      comments: [{ authorLogin: BOT_LOGINS.bridge, body: deq1Comment, createdAtMs: T0 - 180_000 }],
    };
    const deqRedelivery = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: prAfterDeq1,
      },
      { trigger: 'pr.dequeued', deliveryId: 'deliv-deq-1', killSwitch: false, nowMs: T0 },
    );
    assert.equal(deqRedelivery.reason, 'duplicate-delivery');
    assert.deepEqual(
      deqRedelivery.effects,
      [],
      'same X-GitHub-Delivery redelivery must NEVER escalate to merge-conflict',
    );

    const deq2Escalated = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: prAfterDeq1,
      },
      { trigger: 'pr.dequeued', deliveryId: 'deliv-deq-2', killSwitch: false, nowMs: T0 },
    );
    assert.equal(deq2Escalated.desiredStatus, 'In progress');
    assert.equal(
      deq2Escalated.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'merge-conflict'),
      true,
    );

    // Restored base regressions (a)-(e):
    // (a) pr.closed_unmerged: closed issue MUST NOT relaunch (stays Done), open issue relaunches worker!
    const closedIssuePrClosed = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'CLOSED',
        stateReason: 'not_planned',
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: null,
      },
      { trigger: 'pr.closed_unmerged', killSwitch: false, nowMs: T0 },
    );
    assert.equal(closedIssuePrClosed.desiredStatus, 'Done');
    assert.equal(
      closedIssuePrClosed.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );
    const openIssuePrClosed = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: null,
      },
      { trigger: 'pr.closed_unmerged', killSwitch: false, nowMs: T0 },
    );
    assert.equal(openIssuePrClosed.desiredStatus, 'In progress');
    assert.equal(
      openIssuePrClosed.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'pr-closed-unmerged'),
      true,
    );

    // (b) pm.done with prereqs (live openBlockedBy: [500]) transitions to Backlog with 0 worker dispatches!
    const pmDoneWithPrereqs = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [500],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'pm', issue: 77, mode: 'decompose', idempotency_key: 'pm:decompose:77:3:1' })} -->`,
            createdAtMs: T0 - 60_000,
          },
          mkWorkerRep(
            {
              event: 'pm.done',
              issue: 77,
              prereqs: [500],
              idempotency_key: 'pm:decompose:77:3:1',
              run_id: 503,
            },
            T0 - 10_000,
          ),
        ],
        openPr: null,
      },
      { trigger: 'pm.done', killSwitch: false, nowMs: T0 },
    );
    assert.equal(pmDoneWithPrereqs.desiredStatus, 'Backlog');
    assert.deepEqual(
      pmDoneWithPrereqs.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:Backlog'],
    );

    // (c) review.approved with pending required check stays In review with 0 auto-merge dispatch (checks-pending)!
    const approvedChecksPending = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: {
          ...codeqlPr,
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA40,
              submittedAtMs: T0 - 10_000,
            },
          ],
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'in_progress',
              conclusion: null,
            },
          ],
        },
      },
      { trigger: 'review.approved', killSwitch: false, nowMs: T0 },
    );
    assert.equal(approvedChecksPending.desiredStatus, 'In review');
    assert.deepEqual(approvedChecksPending.effects, []);

    // (d) synchronize-era worker.failed(stage='diff-review') on attempt 3 transitions & dispatches attempt 4!
    const diffReviewFailAttempt3 = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          mkWorkerDisp(3, T0 - 30_000),
          mkWorkerRep(
            {
              event: 'worker.failed',
              issue: 77,
              attempt: 3,
              stage: 'diff-review',
              signature: 'diff-review-strict-fail',
              idempotency_key: 'worker:77:3',
            },
            T0 - 10_000,
          ),
        ],
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      diffReviewFailAttempt3.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 4),
      true,
      'worker.failed(stage=diff-review) on attempt 3 must dispatch attempt 4',
    );

    // Idempotent redelivery: replaying pm.done while next worker attempt is already active produces 0 effects!
    const pmDoneReplay = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'pm', issue: 77, mode: 'decompose', idempotency_key: 'pm:decompose:77:3:1' })} -->`,
            createdAtMs: T0 - 60_000,
          },
          mkWorkerRep(
            {
              event: 'pm.done',
              issue: 77,
              prereqs: [],
              idempotency_key: 'pm:decompose:77:3:1',
              run_id: 501,
            },
            T0 - 40_000,
          ),
          mkWorkerDisp(4, T0 - 30_000),
        ],
        openPr: null,
      },
      { trigger: 'pm.done', killSwitch: false, nowMs: T0 },
    );
    assert.equal(pmDoneReplay.reason, 'active-run-in-flight');
    assert.deepEqual(pmDoneReplay.effects, []);

    // CodeQL follow-up annotations after initial auto-merge dispatch re-fires review-recheck with distinct codeql key!
    const codeQlFollowup = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [],
        openPr: {
          ...codeqlPr,
          hasCodeQlAnnotations: true,
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA40,
              submittedAtMs: T0 - 300_000,
            },
          ],
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
          comments: [
            {
              authorLogin: BOT_LOGINS.bridge,
              body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 91, head_sha: SHA40, mode: 'auto-merge', idempotency_key: `review:recheck:91:${SHA40}` })} -->`,
              createdAtMs: T0 - 180_000,
            },
          ],
        },
      },
      { trigger: 'check_suite', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      codeQlFollowup.effects.some(
        (e) =>
          e.kind === 'dispatch-review' &&
          e.reason === 'codeql-annotations' &&
          e.idempotencyKey === `review:recheck:codeql:91:${SHA40}`,
      ),
      true,
    );

    // Blocker closed auto-resumes former Halted issue WITHOUT needs-owner (next attempt, preserving slowUsed),
    // while holding Halted issue WITH needs-owner in Backlog with 0 dispatches!
    const formerHaltedComments = [
      ...Array.from({ length: 10 }, (_, i) => [
        mkWorkerDisp(i + 1, T0 - (30 - i) * 60_000),
        mkWorkerRep(
          {
            event: 'worker.failed',
            issue: 77,
            attempt: i + 1,
            stage: 'judge',
            signature: `sig-${i}`,
            idempotency_key: `worker:77:${i + 1}`,
          },
          T0 - (30 - i) * 60_000 + 5_000,
        ),
      ]).flat(),
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 77, attempt: 10, model_tier: 'slow', idempotency_key: 'worker:77:10' })} -->`,
        createdAtMs: T0 - 15 * 60_000,
      },
      mkWorkerRep(
        {
          event: 'worker.failed',
          issue: 77,
          attempt: 10,
          stage: 'judge',
          signature: 'sig-slow-final',
          idempotency_key: 'worker:77:10',
        },
        T0 - 11 * 60_000,
      ),
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: 'substantive_cap', attempt: 10 })} -->\nHalted`,
        createdAtMs: T0 - 10 * 60_000,
      },
    ];
    const unblockFormerHalted = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'Backlog',
        comments: formerHaltedComments,
        openPr: null,
      },
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(unblockFormerHalted.desiredStatus, 'In progress');
    assert.equal(
      unblockFormerHalted.effects.some(
        (e) =>
          e.kind === 'dispatch-worker' && e.attempt === 11 && e.modelTier === 'primary' && e.reason === 'unblocked',
      ),
      true,
      '#1453: unblockFormerHalted must dispatch attempt 11 on primary tier',
    );
    // #1453 / L-113 slow_used carryover: 4 consecutive identical failures post-unblock MUST halt
    // immediately with identical_failure and NEVER re-escalate to slow!
    const postUnblock4Fail = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          ...formerHaltedComments,
          ...[11, 12, 13, 14].flatMap((a) => [
            {
              authorLogin: BOT_LOGINS.bridge,
              body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 77, attempt: a, model_tier: 'primary', reason: a === 11 ? 'unblocked' : 'retry', idempotency_key: `worker:77:${a}` })} -->`,
              createdAtMs: T0 + (a - 11) * 60_000,
            },
            mkWorkerRep(
              {
                event: 'worker.failed',
                issue: 77,
                attempt: a,
                stage: 'judge',
                signature: 'post-unblock-repeat',
                idempotency_key: `worker:77:${a}`,
              },
              T0 + (a - 11) * 60_000 + 5_000,
            ),
          ]),
        ],
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 + 300_000 },
    );
    assert.equal(postUnblock4Fail.haltedReason, 'identical_failure');
    assert.equal(
      postUnblock4Fail.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      false,
      'L-113: must NEVER re-escalate to slow after slow_used',
    );
    const unblockNeedsOwner = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: true,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'Backlog',
        comments: formerHaltedComments,
        openPr: null,
      },
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(unblockNeedsOwner.desiredStatus, 'Backlog');
    assert.deepEqual(unblockNeedsOwner.effects, []);

    // Full dispatch.mjs contract round-trip across ALL 4 bridge dispatch targets (strict idempotency_key assertion!)
    const roundTrips = [
      {
        payload: {
          target: 'worker',
          issue: 77,
          attempt: 1,
          model_tier: 'primary',
          reason: 'opened',
          idempotency_key: 'worker:77:1',
        },
        issueObj: { number: 77 },
      },
      {
        payload: {
          target: 'pm',
          issue: 808,
          mode: 'client-error',
          idempotency_key: 'pm:client-error:808',
        },
        issueObj: { number: 808 },
      },
      {
        payload: {
          target: 'dependabot-ci',
          pr: 88,
          head_sha: SHA40,
          reason: 'dependabot-run',
          idempotency_key: `dependabot:ci:88:${SHA40}`,
        },
        issueObj: { number: 88, pull_request: {} },
      },
      {
        payload: {
          target: 'review-recheck',
          pr: 91,
          head_sha: SHA40,
          mode: 'auto-merge',
          reason: 'approved',
          idempotency_key: `review:recheck:91:${SHA40}`,
        },
        issueObj: { number: 91, pull_request: {} },
      },
    ];
    for (const rt of roundTrips) {
      const commentBody = formatDispatchComment(rt.payload);
      const parsed = parseDispatch({
        action: 'created',
        issue: rt.issueObj,
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: commentBody },
      });
      assert.equal(parsed.ok, true, `dispatch round-trip failed for ${rt.payload.target}`);
      assert.equal(parsed.outputs.target, rt.payload.target);
      assert.equal(parsed.outputs.idempotency_key, rt.payload.idempotency_key);
    }
  });

  it('verifies dispatchWorkflow wire format (comment-router POST /issues/<n>/comments) and fails closed on workflow-dispatch', async () => {
    const wirePosts = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      wirePosts.push({
        url: String(url),
        method: init?.method,
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return Response.json({ id: 1 });
    };
    try {
      await dispatchWorkflow('tok', 'comment-router', {
        target: 'worker',
        issue: 77,
        attempt: 1,
        model_tier: 'primary',
        reason: 'opened',
        idempotency_key: 'worker:77:1',
      });
      assert.equal(wirePosts.length, 1);
      assert.equal(wirePosts[0].method, 'POST');
      assert.equal(wirePosts[0].url.endsWith(`/repos/${BRIDGE_CONFIG.repoFull}/issues/77/comments`), true);
      assert.equal(wirePosts[0].body.body.startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix), true);
      await assert.rejects(
        () =>
          dispatchWorkflow('tok', 'workflow-dispatch', {
            target: 'worker',
            issue: 77,
            attempt: 1,
            model_tier: 'primary',
            reason: 'opened',
            idempotency_key: 'worker:77:1',
          }),
        /Unsupported DISPATCH_MODE/,
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('verifies L-119 kill-switch resume (deferred drain replay, 0 KV writes), transient dependent-lookup cron recovery, and stateless client-error-drain safety (ADR-017 2-attempt cap / label-failure 503)', async () => {
    // ADR-017 replaces DO's 5-attempt dead-letter table & resumePending flags with stateless GitHub
    // comment inspection: maxClientErrorRedrives = 2 + 60s cooldown + needs-owner + cron Step 1/5 recovery.
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-safe',
      KILL_SWITCH_KV: ksKv,
    };
    const T0 = Date.now();
    let failDepLookup = true;
    let failCommentPost502 = false;
    let failLabelAdd = false;
    const drainComments = [];
    const postedWorkerComments = [];
    const outageLabelsAdded = new Map();
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({
          token: 'ghs_safe',
          expires_at: new Date(T0 + 3600_000).toISOString(),
        });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('issueOrPullRequest')) {
          const num = body?.variables?.num;
          return Response.json({
            data: {
              repository: {
                issueOrPullRequest: {
                  comments: {
                    pageInfo: { hasPreviousPage: false, startCursor: null },
                    nodes: postedWorkerComments
                      .filter((c) => c.u.endsWith(`/issues/${num}/comments`))
                      .map((c) => ({ body: c.body })),
                  },
                },
              },
            },
          });
        }
        if (q.includes('blocking(first: 50')) {
          if (failDepLookup) return Response.json({ errors: [{ message: 'transient GraphQL outage' }] });
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 920,
                        state: 'OPEN',
                        issueType: { name: 'Task' },
                        author: { __typename: 'User', login: 'pycabbage' },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          const isClosed = num === 910;
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  state: isClosed ? 'CLOSED' : 'OPEN',
                  stateReason: isClosed ? 'COMPLETED' : null,
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: {
                    nodes: [
                      {
                        id: `PVTI_${num}`,
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { name: isClosed ? 'In review' : 'Backlog' },
                      },
                    ],
                  },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: { nodes: [] },
              },
            },
          });
        }
        return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
      }
      if (method === 'GET' && u.includes('/search/issues')) return Response.json({ total_count: 0, items: [] });
      if (method === 'GET' && u.endsWith('/issues/811')) {
        return Response.json({
          number: 811,
          state: 'open',
          user: { login: BOT_LOGINS.bridge },
          body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nErr`,
          labels: [],
        });
      }
      if (method === 'GET' && u.includes('/issues/811/comments')) return Response.json(drainComments);
      if (method === 'GET' && u.includes('/issues/910/comments')) {
        return Response.json(
          postedWorkerComments
            .filter((c) => c.u.endsWith('/issues/910/comments'))
            .map((c, idx) => ({ id: idx + 1, body: c.body })),
        );
      }
      if (method === 'POST' && /\/issues\/(\d+)\/labels$/.test(u) && !u.endsWith('/issues/811/labels')) {
        const num = Number(/\/issues\/(\d+)\/labels$/.exec(u)[1]);
        outageLabelsAdded.set(num, [...(outageLabelsAdded.get(num) ?? []), ...(body?.labels ?? [])]);
        return Response.json([]);
      }
      if (method === 'POST' && u.endsWith('/issues/811/labels')) {
        if (failLabelAdd) return new Response('label api outage', { status: 500 });
        return Response.json([{ name: BRIDGE_CONFIG.needsOwnerLabel }]);
      }
      if (method === 'POST' && u.endsWith('/issues/811/comments')) {
        if (failCommentPost502) return new Response('bad gateway', { status: 502 });
        drainComments.push({
          id: drainComments.length + 1,
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: body.body,
          created_at: new Date(T0 + 120_000).toISOString(),
        });
        return Response.json({ id: drainComments.length });
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedWorkerComments.push({ u, body: body.body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      // 1. L-119: client-error-drain while kill-switch ON defers to cron; flipping OFF replays it ONCE with 0 KV writes!
      const drainPayload = JSON.stringify({
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 811, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain -->' },
      });
      const deferRes = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-safe', drainPayload),
            'x-github-event': 'issue_comment',
          },
          body: drainPayload,
        }),
        env,
      );
      assert.equal((await deferRes.json()).deferred, 'cron-on-resume');
      assert.equal(drainComments.length, 0);

      // 2. Dependent lookup fails on issue.closed -> defers Done (dependentUnblockDeferred: true);
      //    comment POST 502 on client-error-drain returns 503 retryable with 0 persisted comments!
      ksKv.store.set('agent_kill_switch', 'off');
      failCommentPost502 = true;
      const comment502Resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-safe', drainPayload),
            'x-github-event': 'issue_comment',
          },
          body: drainPayload,
        }),
        env,
      );
      assert.equal(comment502Resp.status, 503);
      assert.equal((await comment502Resp.json()).retryable, true);
      assert.equal(drainComments.length, 0, 'failed 502 comment POST must not persist partial comments');
      failCommentPost502 = false;

      const closePayload = JSON.stringify({
        action: 'closed',
        repository: REPO,
        issue: { number: 910, state: 'closed', state_reason: 'completed' },
      });
      const failCloseRes = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-safe', closePayload),
            'x-github-event': 'issues',
          },
          body: closePayload,
        }),
        env,
      );
      assert.equal((await failCloseRes.json()).dependentUnblockDeferred, true);
      // Repeat outage webhook to verify stateless marker-scan deduplication (at most 1 delayed note!)
      const failCloseRes2 = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-safe', closePayload), 'x-github-event': 'issues' },
          body: closePayload,
        }),
        env,
      );
      assert.equal((await failCloseRes2.json()).dependentUnblockDeferred, true);
      assert.equal(
        outageLabelsAdded.size,
        0,
        'L-117/L-126: needs-owner MUST NEVER be applied during a dependent-lookup GraphQL outage',
      );
      const delayedNotes910 = postedWorkerComments.filter(
        (c) =>
          c.u.endsWith('/issues/910/comments') &&
          c.body.includes('<!-- harness-v3:unblock-retry-delayed blocker=#910 -->'),
      );
      assert.equal(
        delayedNotes910.length,
        1,
        'prolonged dependent-lookup outage must post strictly ONE deduplicated unblock-retry-delayed diagnostic',
      );
      assert.equal(
        postedWorkerComments.some((c) => c.body.includes('"target":"worker"')),
        false,
        'dependent-lookup outage must not dispatch workers before lookup succeeds',
      );

      // 3. Subsequent cron tick recovers BOTH: replays deferred/502-retried drain #811 ONCE (0 duplicates!)
      //    AND unblocks #920 -> In progress + worker!
      failDepLookup = false;
      const tick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 120_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [{ issueNumber: 910, nodeId: 'I_910', projectItemId: 'PVTI_910' }],
            orphanAgentPrs: [],
            openIssues: [
              {
                issueNumber: 811,
                nodeId: 'I_811',
                state: 'OPEN',
                stateReason: null,
                isTask: false,
                authorTrusted: false,
                hasNeedsOwnerLabel: false,
                openBlockedBy: [],
                projectItemId: null,
                projectStatus: null,
                isClientErrorTriage: true,
                comments: [
                  {
                    authorLogin: BOT_LOGINS.worker,
                    body: '<!-- harness-v3:client-error-drain -->',
                    createdAtMs: T0,
                  },
                ],
                commentsTruncated: false,
                openPr: null,
              },
            ],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(tick.reconciled.clientErrorRedrives, [811]);
      assert.deepEqual(tick.reconciled.workersDispatched, [920]);
      assert.deepEqual(tick.reconciled.doneSynced, [910]);
      assert.equal(drainComments.length, 1);
      assert.equal(ksKv.writes.length, 0);

      // 3b. Immediate repeat within 60s cooldown is suppressed with zero duplicate dispatches!
      drainComments[0].created_at = new Date().toISOString();
      const coolResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-safe', drainPayload),
            'x-github-event': 'issue_comment',
          },
          body: drainPayload,
        }),
        env,
      );
      assert.equal(coolResp.status, 200);
      assert.equal((await coolResp.json()).ignored, 'cooldown');
      assert.equal(drainComments.length, 1);

      // 4. Exhaustion cap (2 redrives) + >5 consecutive escalation label POST failures (6x 500/502):
      //    returns 503 retryable every time, NEVER posts exhausted comment before label succeeds,
      //    and completes cleanly once GitHub recovers!
      drainComments.push({
        id: 2,
        user: { login: BOT_LOGINS.bridge, type: 'Bot' },
        body: `${BRIDGE_CONFIG.dispatchMarkerPrefix}{"target":"pm","issue":811,"mode":"client-error","idempotency_key":"pm:client-error:811:redrive:2"} -->`,
        created_at: new Date(T0 - 120_000).toISOString(),
      });
      drainComments[0].created_at = new Date(T0 - 240_000).toISOString();
      failLabelAdd = true;
      for (let attempt = 1; attempt <= 6; attempt++) {
        const labelFailResp = await app.fetch(
          new Request('https://bridge/webhook', {
            method: 'POST',
            headers: {
              'x-hub-signature-256': sign('wh-safe', drainPayload),
              'x-github-event': 'issue_comment',
            },
            body: drainPayload,
          }),
          env,
        );
        assert.equal(labelFailResp.status, 503, `escalation failure ${attempt}/6 must return 503 retryable`);
        assert.equal((await labelFailResp.json()).retryable, true);
        assert.equal(
          drainComments.some((c) => c.body.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker)),
          false,
          'label failure MUST NEVER post exhausted marker comment ahead of label',
        );
      }

      failLabelAdd = false;
      const exhResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-safe', drainPayload),
            'x-github-event': 'issue_comment',
          },
          body: drainPayload,
        }),
        env,
      );
      assert.equal(exhResp.status, 200);
      assert.equal((await exhResp.json()).action, 'exhausted');
      assert.equal(
        drainComments.filter((c) => c.body.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker)).length,
        1,
      );
      assert.equal(ksKv.writes.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('executes end-to-end issue.closed (+ dependent unblock + live MQ guard), orphan PR close, client-error-drain redrive, L-111 zero /collaborators/, and server-side kill-switch override', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-sec',
      KILL_SWITCH_KV: ksKv,
    };

    const fetchedUrls = [];
    const postedComments = [];
    const statusUpdates = [];
    const closedPrs = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      fetchedUrls.push(u);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (u.includes('/access_tokens')) {
        return Response.json({
          token: 'ghs_wh',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('issueOrPullRequest')) {
          const num = body?.variables?.num;
          return Response.json({
            data: {
              repository: {
                issueOrPullRequest: {
                  comments: {
                    pageInfo: { hasPreviousPage: false, startCursor: null },
                    nodes: postedComments
                      .filter((c) => c.u.endsWith(`/issues/${num}/comments`))
                      .map((c) => ({ body: c.body })),
                  },
                },
              },
            },
          });
        }
        if (q.includes('blocking(first: 50')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 202,
                        state: 'OPEN',
                        issueType: { name: 'Task' },
                        author: { __typename: 'User', login: 'pycabbage' },
                      },
                      {
                        number: 205,
                        state: 'OPEN',
                        issueType: { name: 'Task' },
                        author: { __typename: 'User', login: 'pycabbage' },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          statusUpdates.push({ item: body.variables.item, option: body.variables.option });
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('mergeQueueEntry') && !q.includes('issue(number:')) {
          // Live MQ guard: dependent #205 already has a queued PR -> MUST NOT dispatch worker, snaps to In review!
          if (body?.variables?.headRefName === 'agent/issue-205') {
            return Response.json({
              data: {
                repository: {
                  pullRequests: {
                    nodes: [
                      {
                        number: 905,
                        headRefOid: SHA40,
                        isCrossRepository: false,
                        author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                        headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                        mergeQueueEntry: { position: 1, state: 'QUEUED' },
                      },
                    ],
                  },
                },
              },
            });
          }
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
        }
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          const isClosed = num === 201 || num === 204;
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  state: isClosed ? 'CLOSED' : 'OPEN',
                  stateReason: isClosed ? 'COMPLETED' : null,
                  body: 'Task body',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: {
                    pageInfo: { hasNextPage: false },
                    nodes: num === 2397 ? [{ name: BRIDGE_CONFIG.needsOwnerLabel }] : [],
                  },
                  blockedBy: {
                    pageInfo: { hasNextPage: false },
                    nodes: num === 202 ? [{ number: 201, state: 'CLOSED' }] : [],
                  },
                  projectItems: {
                    nodes: [
                      {
                        id: `PVTI_${num}`,
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { name: isClosed ? 'In review' : 'Backlog' },
                      },
                    ],
                  },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: {
                  nodes:
                    num === 204
                      ? [
                          {
                            number: 904,
                            isDraft: false,
                            headRefName: 'agent/issue-204',
                            headRefOid: SHA40,
                            baseRefName: 'main',
                            mergeable: 'MERGEABLE',
                            updatedAt: new Date().toISOString(),
                            changedFiles: 1,
                            isCrossRepository: false,
                            headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                            author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                            autoMergeRequest: null,
                            mergeQueueEntry: null,
                            reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                            comments: { totalCount: 0, nodes: [] },
                            commits: { nodes: [] },
                          },
                        ]
                      : [],
                },
              },
            },
          });
        }
        return Response.json({ data: {} });
      }
      if (method === 'GET' && u.includes('/search/issues')) {
        // Discover body-only "Blocked by #201" dependents: #209 (no needs-owner -> launches) and
        // #2397 (has needs-owner -> MUST stay Backlog with 0 dispatches!).
        return Response.json({
          total_count: 2,
          items: [
            {
              number: 209,
              state: 'open',
              body: 'Body-only task\nBlocked by #201',
              user: { login: 'pycabbage' },
            },
            {
              number: 2397,
              state: 'open',
              body: 'Body-only halted\nBlocked by #201',
              user: { login: 'pycabbage' },
            },
          ],
        });
      }
      if (method === 'GET' && u.endsWith('/issues/204')) {
        return Response.json({ number: 204, state: 'closed' });
      }
      if (method === 'GET' && u.endsWith('/issues/808')) {
        return Response.json({
          number: 808,
          state: 'open',
          user: { login: BOT_LOGINS.bridge },
          body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nErr`,
          labels: [],
        });
      }
      if (method === 'GET' && u.includes('/comments')) {
        return Response.json([]);
      }
      if (method === 'PATCH' && /\/pulls\/\d+$/.test(u)) {
        closedPrs.push(Number(u.split('/').pop()));
        return Response.json({ state: 'closed' });
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: body.body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      // 1. issue.closed -> Done + pm replenish + immediate unblock of dependent #202
      const closedBody = JSON.stringify({
        action: 'closed',
        repository: REPO,
        issue: { number: 201, state: 'closed', state_reason: 'completed' },
      });
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-sec', closedBody),
            'x-github-event': 'issues',
          },
          body: closedBody,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      assert.deepEqual((await resp.json()).unblocked, [202, 205, 209]);
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_202' && s.option === BRIDGE_CONFIG.statusOptions['In progress']),
        true,
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/202/comments') && c.body.includes('"target":"worker"')),
        true,
        'unblocked dependent #202 must relaunch worker under killSwitch=false',
      );
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_209' && s.option === BRIDGE_CONFIG.statusOptions['In progress']),
        true,
        'body-only Blocked by #201 dependent #209 must move to In progress on issue.closed',
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/209/comments') && c.body.includes('"target":"worker"')),
        true,
        'body-only Blocked by #201 dependent #209 must dispatch worker on issue.closed',
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/2397/comments')),
        false,
        'body-only Blocked by #201 dependent #2397 WITH needs-owner must NEVER be launched',
      );
      // Live MQ guard: dependent #205 had a live queued PR -> intercepted to In review with zero worker dispatch!
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_205' && s.option === BRIDGE_CONFIG.statusOptions['In review']),
        true,
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/205/comments')),
        false,
      );

      // 2. Orphan PR opened on already-closed issue #204 -> closes PR #904 with marker comment
      const orphanBody = JSON.stringify({
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 904,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-204', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const orpResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-sec', orphanBody),
            'x-github-event': 'pull_request',
          },
          body: orphanBody,
        }),
        env,
      );
      assert.equal(orpResp.status, 200);
      assert.deepEqual(closedPrs, [904]);
      assert.equal(
        postedComments.some(
          (c) => c.u.endsWith('/issues/904/comments') && /harness-v3:orphan-pr-closed issue=#204/.test(c.body),
        ),
        true,
        'closing orphan PR #904 must post the harness-v3:orphan-pr-closed marker comment',
      );

      // 3. client-error-drain redrive dispatches when kill-switch off, defers when kill-switch on
      const drainBody = JSON.stringify({
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 808, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain -->' },
      });
      const drResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-sec', drainBody),
            'x-github-event': 'issue_comment',
          },
          body: drainBody,
        }),
        env,
      );
      assert.equal(drResp.status, 200);
      assert.equal((await drResp.json()).action, 'dispatched');

      // 4. Server-side kill-switch overrides any webhook payload (zero dispatches)
      ksKv.store.set('agent_kill_switch', 'on');
      const drPaused = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-sec', drainBody),
            'x-github-event': 'issue_comment',
          },
          body: drainBody,
        }),
        env,
      );
      assert.equal((await drPaused.json()).deferred, 'cron-on-resume');

      const openBody = JSON.stringify({
        action: 'opened',
        repository: REPO,
        issue: { number: 203, state: 'open', killSwitch: false },
      });
      const openResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-sec', openBody), 'x-github-event': 'issues' },
          body: openBody,
        }),
        env,
      );
      assert.equal((await openResp.json()).status, 'Ready');
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/203/comments')),
        false,
      );
      assert.equal(ksKv.writes.length, 0);
      assert.equal(ksKv.deletes.length, 0);
      assert.equal(
        fetchedUrls.some((u) => u.includes('/collaborators/')),
        false,
        'L-111: zero /collaborators/ fetches allowed (verified fail-closed post-run)',
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('handles pull_request_review approved + check_suite green -> dispatches auto-merge recheck', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-sec',
      KILL_SWITCH_KV: ksKv,
    };

    const posted = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('/access_tokens')) {
        return Response.json({
          token: 'ghs_rev',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (u.includes('/graphql')) {
        return Response.json({
          data: {
            repository: {
              issue: {
                id: 'I_300',
                number: 300,
                state: 'OPEN',
                stateReason: null,
                body: 'Task',
                author: { __typename: 'User', login: 'pycabbage' },
                issueType: { name: 'Task' },
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                projectItems: {
                  nodes: [
                    {
                      id: 'PVTI_300',
                      project: { id: BRIDGE_CONFIG.projectId },
                      fieldValueByName: { name: 'In review' },
                    },
                  ],
                },
                comments: { totalCount: 0, nodes: [] },
              },
              pullRequests: {
                nodes: [
                  {
                    number: 700,
                    isDraft: false,
                    headRefName: 'agent/issue-300',
                    headRefOid: SHA40,
                    baseRefName: 'main',
                    mergeable: 'MERGEABLE',
                    updatedAt: new Date().toISOString(),
                    changedFiles: 2,
                    isCrossRepository: false,
                    headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                    author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                    autoMergeRequest: null,
                    mergeQueueEntry: null,
                    reviews: {
                      pageInfo: { hasPreviousPage: false },
                      nodes: [
                        {
                          author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                          state: 'APPROVED',
                          commit: { oid: SHA40 },
                          submittedAt: new Date().toISOString(),
                        },
                      ],
                    },
                    comments: { totalCount: 0, nodes: [] },
                    commits: { nodes: [] },
                  },
                ],
              },
            },
          },
        });
      }
      if (method === 'GET' && u.includes(`/commits/${SHA40}/check-runs`)) {
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        });
      }
      if (method === 'POST' && u.includes('/comments')) {
        posted.push({ u, body: JSON.parse(String(init.body)).body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      const reviewBody = JSON.stringify({
        action: 'submitted',
        repository: REPO,
        review: { id: 1, user: { login: BOT_LOGINS.review }, state: 'approved', commit_id: SHA40 },
        pull_request: { number: 700, head: { ref: 'agent/issue-300', sha: SHA40 } },
      });
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-sec', reviewBody),
            'x-github-event': 'pull_request_review',
          },
          body: reviewBody,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      assert.equal(
        posted.some((p) => p.u.endsWith('/issues/700/comments') && p.body.includes('"mode":"auto-merge"')),
        true,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('enforces full stateless client-error-drain redrive sequence via /webhook + cron: kill-switch defer/resume, 502 retry without duplicates, :1/:2 + 60s cooldown, >5 consecutive escalation 502 durability (+needs-owner & marker), idempotent re-trigger, and closed-issue ignore', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-ce',
      KILL_SWITCH_KV: ksKv,
    };
    const T0 = Date.now();
    const issue809 = {
      number: 809,
      state: 'open',
      user: { login: BOT_LOGINS.bridge },
      body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nErr`,
      labels: [],
    };
    const comments809 = [];
    const labelsAdded = [];
    let failCommentPost502 = false;
    let failLabelPost502 = false;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({
          token: 'ghs_ce',
          expires_at: new Date(T0 + 3600_000).toISOString(),
        });
      }
      if (method === 'GET' && u.endsWith('/issues/809')) return Response.json(issue809);
      if (method === 'GET' && u.includes('/issues/809/comments')) return Response.json(comments809);
      if (method === 'POST' && u.endsWith('/issues/809/labels')) {
        if (failLabelPost502) return new Response('bad gateway', { status: 502 });
        labelsAdded.push(...body.labels);
        for (const l of body.labels) issue809.labels.push({ name: l });
        return Response.json(issue809.labels);
      }
      if (method === 'POST' && u.endsWith('/issues/809/comments')) {
        if (failCommentPost502) return new Response('bad gateway', { status: 502 });
        comments809.push({
          id: comments809.length + 1,
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: body.body,
          created_at: new Date().toISOString(),
        });
        return Response.json({ id: comments809.length });
      }
      return Response.json({});
    };

    const postDrainRaw = async (issueState = 'open') => {
      const payload = JSON.stringify({
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 809, state: issueState },
        comment: { body: '<!-- harness-v3:client-error-drain -->' },
      });
      const r = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-ce', payload),
            'x-github-event': 'issue_comment',
          },
          body: payload,
        }),
        env,
      );
      return { status: r.status, json: await r.json() };
    };
    const postDrain = async (issueState = 'open') => (await postDrainRaw(issueState)).json;
    const runCronDrainTick = (nowMs, drainCreatedAtMs) =>
      handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs,
        fetchSnapshot: async (_t, b) => {
          b.used += 1;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: [
              {
                issueNumber: 809,
                nodeId: 'I_809',
                state: 'OPEN',
                stateReason: null,
                isTask: false,
                authorTrusted: false,
                hasNeedsOwnerLabel: issue809.labels.some((l) => l.name === BRIDGE_CONFIG.needsOwnerLabel),
                openBlockedBy: [],
                projectItemId: null,
                projectStatus: null,
                isClientErrorTriage: true,
                comments: [
                  {
                    authorLogin: BOT_LOGINS.worker,
                    body: '<!-- harness-v3:client-error-drain -->',
                    createdAtMs: drainCreatedAtMs,
                  },
                  ...comments809.map((c) => ({
                    authorLogin: c.user.login,
                    body: c.body,
                    createdAtMs: Date.parse(c.created_at),
                  })),
                ],
                commentsTruncated: false,
                openPr: null,
              },
            ],
            dependabotPrs: [],
          };
        },
      });

    try {
      // (a) Kill-switch ON: drain webhook defers to cron ('cron-on-resume') with 0 dispatches & 0 KV writes;
      //     flip kill-switch OFF -> next cron tick replays pending drain comment ONCE as redrive :1!
      const ksDeferred = await postDrainRaw();
      assert.equal(ksDeferred.status, 200);
      assert.equal(ksDeferred.json.deferred, 'cron-on-resume');
      assert.equal(comments809.length, 0);
      assert.equal(ksKv.writes.length, 0);

      // (b) Flip kill-switch OFF + inject transient 502 on redrive POST -> returns 503 retryable with
      //     0 comments/labels persisted; subsequent cron Step 5 tick retries and dispatches redrive :1
      //     EXACTLY ONCE with zero duplicate comments/labels!
      ksKv.store.set('agent_kill_switch', 'off');
      failCommentPost502 = true;
      const transient502 = await postDrainRaw();
      assert.equal(transient502.status, 503);
      assert.equal(transient502.json.retryable, true);
      assert.equal(comments809.length, 0);
      assert.equal(labelsAdded.length, 0);

      failCommentPost502 = false;
      const resumedTick = await runCronDrainTick(T0 + 60_000, T0);
      assert.deepEqual(resumedTick.reconciled.clientErrorRedrives, [809]);
      assert.equal(comments809.length, 1);
      assert.equal(comments809[0].body.includes('"idempotency_key":"pm:client-error:809:redrive:1"'), true);

      // 2. Immediate repeat within 60s cooldown ignored
      const cool = await postDrain();
      assert.equal(cool.action, 'ignored');
      assert.equal(cool.ignored, 'cooldown');

      // 3. Age redrive :1 past 60s -> redrive :2 dispatched
      comments809[0].created_at = new Date(Date.now() - 120_000).toISOString();
      const d2 = await postDrain();
      assert.equal(d2.action, 'dispatched');
      assert.equal(d2.redriveAttempt, 2);
      assert.equal(d2.idempotencyKey, 'pm:client-error:809:redrive:2');

      // (c) Escalation durability across >5 consecutive 502 failures (stateless replacement of DO
      //     dead-letter persistence): 6 consecutive label POST 502 failures return 503 retryable and
      //     NEVER drop the pending drain comment; on attempt 7 when GitHub recovers, adds needs-owner
      //     + posts exhausted marker ONCE, and subsequent re-triggers post 0 duplicates!
      comments809[1].created_at = new Date(Date.now() - 120_000).toISOString();
      failLabelPost502 = true;
      for (let attempt = 1; attempt <= 6; attempt++) {
        const failEsc = await postDrainRaw();
        assert.equal(failEsc.status, 503, `escalation 502 attempt ${attempt}/6 must return 503 retryable`);
        assert.equal(failEsc.json.retryable, true);
      }
      assert.equal(labelsAdded.length, 0, 'failed 502 escalations must not persist partial labels');
      assert.equal(
        comments809.filter((c) => c.body.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker)).length,
        0,
        'failed 502 escalations must not post exhausted marker before label succeeds',
      );

      failLabelPost502 = false;
      const exhTick = await runCronDrainTick(Date.now() + 10_000, Date.now());
      assert.deepEqual(exhTick.reconciled.clientErrorRedrives, [809]);
      assert.deepEqual(labelsAdded, [BRIDGE_CONFIG.needsOwnerLabel]);
      assert.equal(
        comments809.filter((c) => c.body.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker)).length,
        1,
      );

      // 5. Idempotent re-trigger after exhaustion posts 0 duplicate labels/comments
      const exh2 = await postDrain();
      assert.equal(exh2.action, 'exhausted');
      assert.deepEqual(labelsAdded, [BRIDGE_CONFIG.needsOwnerLabel]);
      assert.equal(
        comments809.filter((c) => c.body.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker)).length,
        1,
      );

      // 6. Closed issue drain comment ignored
      const closedIgn = await postDrain('closed');
      assert.equal(closedIgn.kind, 'ignore');
      assert.equal(ksKv.writes.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('enforces end-to-end /webhook X-GitHub-Delivery redelivery idempotency for pull_request dequeued and bounded L-119 resume across cron ticks (ADR-017)', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-deq',
      KILL_SWITCH_KV: ksKv,
    };
    const prComments = [];
    const issueComments = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({
          token: 'ghs_deq',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_310' } } },
          });
        }
        if (q.includes('mergeQueueEntry') && !q.includes('issue(number:')) {
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
        }
        return Response.json({
          data: {
            repository: {
              issue: {
                id: 'I_310',
                number: 310,
                state: 'OPEN',
                stateReason: null,
                body: 'Task',
                author: { __typename: 'User', login: 'pycabbage' },
                issueType: { name: 'Task' },
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                projectItems: {
                  nodes: [
                    {
                      id: 'PVTI_310',
                      project: { id: BRIDGE_CONFIG.projectId },
                      fieldValueByName: { name: 'In review' },
                    },
                  ],
                },
                comments: { totalCount: issueComments.length, nodes: [] },
              },
              pullRequests: {
                nodes: [
                  {
                    number: 710,
                    isDraft: false,
                    headRefName: 'agent/issue-310',
                    headRefOid: SHA40,
                    baseRefName: 'main',
                    mergeable: 'MERGEABLE',
                    updatedAt: new Date().toISOString(),
                    changedFiles: 1,
                    isCrossRepository: false,
                    headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                    author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                    autoMergeRequest: null,
                    mergeQueueEntry: null,
                    reviews: {
                      pageInfo: { hasPreviousPage: false },
                      nodes: [
                        {
                          author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                          state: 'APPROVED',
                          commit: { oid: SHA40 },
                          submittedAt: new Date(Date.now() - 300_000).toISOString(),
                        },
                      ],
                    },
                    comments: {
                      totalCount: prComments.length,
                      nodes: prComments.map((c) => ({
                        author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                        body: c.body,
                        createdAt: c.createdAt,
                      })),
                    },
                    commits: { nodes: [] },
                  },
                ],
              },
            },
          },
        });
      }
      if (method === 'GET' && u.includes(`/commits/${SHA40}/check-runs`)) {
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        });
      }
      if (method === 'GET' && u.includes('/pulls?state=open&base=main')) {
        return Response.json([]);
      }
      if (method === 'POST' && u.endsWith('/issues/710/comments')) {
        prComments.push({
          body: body.body,
          createdAt: new Date(Date.now() - 180_000).toISOString(),
        });
        return Response.json({ id: prComments.length });
      }
      if (method === 'POST' && u.endsWith('/issues/310/comments')) {
        issueComments.push({ body: body.body });
        return Response.json({ id: issueComments.length });
      }
      return Response.json({});
    };

    const sendDequeued = async (deliveryId) => {
      const payload = JSON.stringify({
        action: 'dequeued',
        reason: 'CHECKS_FAILED',
        repository: REPO,
        pull_request: {
          number: 710,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-310', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const r = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-deq', payload),
            'x-github-event': 'pull_request',
            'x-github-delivery': deliveryId,
          },
          body: payload,
        }),
        env,
      );
      return r.json();
    };

    try {
      // 1. First delivery dispatches review-recheck with :d-gh-deliv-100
      const r1 = await sendDequeued('gh-deliv-100');
      assert.equal(r1.reason, 'dispatch-auto-merge-dequeued');
      assert.equal(prComments.length, 1);
      assert.equal(issueComments.length, 0);

      // 2. Redelivery of SAME X-GitHub-Delivery header is a strict no-op (effects: 0, NO merge-conflict escalation!)
      const r1Dup = await sendDequeued('gh-deliv-100');
      assert.equal(r1Dup.reason, 'duplicate-delivery');
      assert.equal(r1Dup.effects, 0);
      assert.equal(prComments.length, 1);
      assert.equal(issueComments.length, 0);

      // 3. Distinct 2nd X-GitHub-Delivery on SAME SHA escalates to merge-conflict worker!
      const r2 = await sendDequeued('gh-deliv-200');
      assert.equal(r2.status, 'In progress');
      assert.equal(issueComments.length, 1);
      assert.equal(issueComments[0].body.includes('"reason":"merge-conflict"'), true);

      // 4. L-119 kill-switch deferral + bounded stateless resume across multiple cron ticks
      // (replaces DO resumePending/maxResumeTicks):
      // First enable kill-switch ON -> verify BOTH cron skips AND approved green PR #710 out of MQ
      // emit 0 dispatches, 0 GitHub API calls, & 0 KV writes while ON;
      // then switch kill-switch OFF -> tick 1 launches strictly <= maxActionsPerTick (12) AND
      // dispatches review-recheck (auto-merge) for approved green PR #710, and tick 2 finishes
      // draining all 15 tasks cleanly with 0 KV writes!
      const dispatchedSet = new Set();
      let pr710Dispatched = false;
      const pendingIssues = Array.from({ length: 15 }, (_, idx) => ({
        issueNumber: 600 + idx,
        nodeId: `I_${600 + idx}`,
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: `PVTI_${600 + idx}`,
        projectStatus: 'Ready',
        comments: [],
        commentsTruncated: false,
        openPr: null,
      }));
      const approvedPr710Issue = {
        issueNumber: 310,
        nodeId: 'I_310',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_310',
        projectStatus: 'In review',
        comments: [],
        commentsTruncated: false,
        openPr: {
          prNumber: 710,
          headRef: 'agent/issue-310',
          headSha: SHA40,
          baseRef: 'main',
          isDraft: false,
          mergeable: 'MERGEABLE',
          autoMergeEnabled: false,
          inMergeQueue: false,
          updatedAtMs: Date.now() - 30_000,
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA40,
              submittedAtMs: Date.now() - 300_000,
            },
          ],
          reviewsTruncated: false,
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
          checkRunsTruncated: false,
          comments: [],
          commentsTruncated: false,
          hasCodeQlAnnotations: false,
        },
      };
      let apiCallsWhileIgnored = 0;
      const prev2 = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        apiCallsWhileIgnored++;
        const u = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.includes('/access_tokens')) {
          return Response.json({
            token: 'ghs_res',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          });
        }
        if (u.includes('/graphql')) {
          if (String(body?.query ?? '').includes('updateProjectV2ItemFieldValue')) {
            return Response.json({
              data: {
                updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } },
              },
            });
          }
          if (String(body?.query ?? '').includes('comments(last: 100)')) {
            return Response.json({ data: { repository: { issue: { comments: { nodes: [] } } } } });
          }
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
        }
        return Response.json({ id: 1 });
      };
      try {
        const mkRemainingSnapshot = async (_t, b) => {
          b.used += 1;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: [
              ...(pr710Dispatched ? [] : [approvedPr710Issue]),
              ...pendingIssues.filter((i) => !dispatchedSet.has(i.issueNumber)),
            ],
            dependabotPrs: [],
          };
        };

        // Kill-switch ON: cron skips completely with 0 dispatches, 0 GitHub API calls, and 0 KV writes!
        ksKv.store.set('agent_kill_switch', 'on');
        const pausedTick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: Date.now(),
          fetchSnapshot: mkRemainingSnapshot,
        });
        assert.equal(pausedTick.killSwitch, true);
        assert.equal(pausedTick.skipped, true);
        assert.equal(dispatchedSet.size, 0);
        assert.equal(apiCallsWhileIgnored, 0);
        assert.equal(ksKv.writes.length, 0);

        // Flip kill-switch OFF -> tick 1 resumes approved green PR #710 (auto-merge recheck) AND stays
        // bounded on Ready tasks; tick 2 finishes draining all 15 Ready tasks!
        ksKv.store.set('agent_kill_switch', 'off');
        const tick1 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: Date.now() + 120_000,
          fetchSnapshot: mkRemainingSnapshot,
        });
        assert.deepEqual(
          tick1.reconciled.reviewsDispatched,
          [710],
          'L-119 resume must dispatch review-recheck (auto-merge) for approved green PR #710 out of MQ',
        );
        pr710Dispatched = true;
        assert.ok(tick1.reconciled.workersDispatched.length > 0);
        assert.ok(tick1.reconciled.workersDispatched.length <= CRON_LIMITS.maxActionsPerTick);
        assert.ok(tick1.reconciled.workersDispatched.length < 15, 'tick 1 must stay bounded below total backlog');
        for (const n of tick1.reconciled.workersDispatched) dispatchedSet.add(n);

        const tick2 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: Date.now() + 240_000,
          fetchSnapshot: mkRemainingSnapshot,
        });
        for (const n of tick2.reconciled.workersDispatched) dispatchedSet.add(n);
        assert.equal(dispatchedSet.size, 15, 'bounded multi-tick stateless resume drains all deferred Ready issues');
        assert.equal(ksKv.writes.length, 0);

        // 5. Trust-boundary negatives via signed /webhook: untrusted outsider posting ANY marker
        // (codeql-blocked, restack-conflict, client-error-drain, @oc-bridge reset) MUST return
        // kind: 'ignore' with strictly ZERO GitHub API calls / side effects!
        apiCallsWhileIgnored = 0;
        for (const spoofBody of [
          `<!-- harness-v3:codeql-blocked pr=#710 sha=${SHA40} -->`,
          '<!-- harness-v3:restack-conflict pr=#710 -->',
          '<!-- harness-v3:client-error-drain -->',
          '@oc-bridge reset',
        ]) {
          const spoofPayload = JSON.stringify({
            action: 'created',
            repository: REPO,
            sender: { login: 'outsider', type: 'User' },
            issue: { number: 310, state: 'open' },
            comment: { body: spoofBody },
          });
          const resp = await app.fetch(
            new Request('https://bridge/webhook', {
              method: 'POST',
              headers: {
                'x-hub-signature-256': sign('wh-deq', spoofPayload),
                'x-github-event': 'issue_comment',
              },
              body: spoofPayload,
            }),
            env,
          );
          assert.equal(resp.status, 200);
          assert.deepEqual(await resp.json(), { ok: true, kind: 'ignore' });
        }
        assert.equal(apiCallsWhileIgnored, 0, 'untrusted marker webhooks must trigger zero GitHub API side effects');
      } finally {
        globalThis.fetch = prev2;
      }
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('Bug 1 (#1453) & Bug 2 (#1443) stateless E2E: slow_used + CR cutoff reset after unblock and GraphQL dependent-lookup outage -> next-tick cron recovery', async () => {
    const T0 = 1_765_000_000_000;
    const shaN = (n) => String(n).padStart(40, 'b');

    // (a) #2338 former-Halted task (10 prior CR SHAs + slow tier already spent) unblocks on blocker.closed:
    //     dispatches attempt 11 on primary, clears prior CR cutoff so 1st CR does NOT immediately halt cr_pingpong,
    //     and still carries slowUsed=true so 4 consecutive identical failures halt identical_failure without slow!
    const priorCrReviews = Array.from({ length: 10 }, (_, idx) => ({
      authorLogin: BOT_LOGINS.review,
      state: 'CHANGES_REQUESTED',
      commitOid: shaN(idx + 1),
      submittedAtMs: T0 - (60 - idx) * 60_000,
    }));
    const priorHalted2338 = [
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2338, attempt: 10, model_tier: 'slow', idempotency_key: 'worker:2338:10' })} -->`,
        createdAtMs: T0 - 45 * 60_000,
      },
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: 'cr_pingpong', attempt: 10 })} -->\nHalted`,
        createdAtMs: T0 - 40 * 60_000,
      },
    ];
    const unblocked2338 = reconcileIssue(
      {
        issueNumber: 2338,
        nodeId: 'I_2338',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2338',
        projectStatus: 'Backlog',
        comments: priorHalted2338,
        historicalPrReviews: priorCrReviews,
        openPr: null,
      },
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 - 30 * 60_000 },
    );
    assert.equal(unblocked2338.desiredStatus, 'In progress');
    assert.equal(
      unblocked2338.effects.some(
        (e) =>
          e.kind === 'dispatch-worker' && e.attempt === 11 && e.modelTier === 'primary' && e.reason === 'unblocked',
      ),
      true,
    );

    const crAfterUnblock2338 = reconcileIssue(
      {
        issueNumber: 2338,
        nodeId: 'I_2338',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2338',
        projectStatus: 'In review',
        historicalPrReviews: priorCrReviews,
        comments: [
          ...priorHalted2338,
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2338, attempt: 11, model_tier: 'primary', reason: 'unblocked', idempotency_key: 'worker:2338:11' })} -->`,
            createdAtMs: T0 - 30 * 60_000,
          },
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:report ${JSON.stringify({ event: 'worker.pr_opened', issue: 2338, attempt: 11, pr: 2339, head_sha: shaN(20), idempotency_key: 'worker:2338:11' })} -->`,
            createdAtMs: T0 - 20 * 60_000,
          },
        ],
        openPr: {
          prNumber: 2339,
          headRef: 'agent/issue-2338',
          headSha: shaN(20),
          baseRef: 'main',
          isDraft: false,
          mergeable: 'MERGEABLE',
          autoMergeEnabled: false,
          inMergeQueue: false,
          updatedAtMs: T0 - 10_000,
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'CHANGES_REQUESTED',
              commitOid: shaN(20),
              submittedAtMs: T0 - 5_000,
            },
          ],
          checkRuns: [],
          comments: [],
        },
      },
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assert.equal(crAfterUnblock2338.haltedReason, undefined, '#1453: unblock must not immediately halt on 1st new CR');
    assert.equal(
      crAfterUnblock2338.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary'),
      true,
    );
    // L-113 / #1453 slow_used persistence check: after unblock, slowUsed MUST remain true and
    // 4 consecutive identical failures MUST halt identical_failure with ZERO OPENCODE_MODEL_SLOW dispatch!
    const postUnblock2338Comments = [
      ...priorHalted2338,
      ...[11, 12, 13, 14].flatMap((a) => [
        {
          authorLogin: BOT_LOGINS.bridge,
          body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2338, attempt: a, model_tier: 'primary', reason: a === 11 ? 'unblocked' : 'retry', idempotency_key: `worker:2338:${a}` })} -->`,
          createdAtMs: T0 + (a - 11) * 60_000,
        },
        {
          authorLogin: BOT_LOGINS.worker,
          body: `<!-- harness-v3:report ${JSON.stringify({ event: 'worker.failed', issue: 2338, attempt: a, stage: 'judge', signature: 'aaaa2338bbbb2338', idempotency_key: `worker:2338:${a}` })} -->`,
          createdAtMs: T0 + (a - 11) * 60_000 + 5_000,
        },
      ]),
    ];
    const postUnblock2338Halt = reconcileIssue(
      {
        issueNumber: 2338,
        nodeId: 'I_2338',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2338',
        projectStatus: 'In progress',
        comments: postUnblock2338Comments,
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 + 300_000 },
    );
    assert.equal(postUnblock2338Halt.haltedReason, 'identical_failure');
    assert.equal(
      postUnblock2338Halt.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      false,
      '#1453 / L-113: slowUsed carryover after unblock must NEVER re-escalate to OPENCODE_MODEL_SLOW',
    );
    assert.equal(
      postUnblock2338Halt.effects.some((e) => e.kind === 'add-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
      true,
    );

    // (a4) Layer B Merge Queue guards (openPr.inMergeQueue === true):
    //      (1) pull_request.enqueued moves Running (In progress) -> In review with 0 dispatches;
    //      (2) blocker.closed on a dependent whose PR is queued parks In review with 0 worker/comment;
    //      (3) worker.failed(stage='open-pr') while PR is queued yields In review with 0 retry & 0 substantive increment;
    //      (4) cron / pr.conflict / check_suite NEVER dispatch worker while PR is in Merge Queue!
    const queuedPr2401 = {
      prNumber: 2401,
      headRef: 'agent/issue-2401',
      headSha: shaN(22),
      baseRef: 'main',
      isDraft: false,
      mergeable: 'CONFLICTING',
      autoMergeEnabled: true,
      inMergeQueue: true,
      updatedAtMs: T0 - 10_000,
      reviews: [],
      checkRuns: [
        {
          id: 1,
          name: BRIDGE_CONFIG.requiredTier0CheckName,
          status: 'completed',
          conclusion: 'failure',
        },
      ],
      comments: [],
    };
    const mqBaseSnap = {
      issueNumber: 2401,
      nodeId: 'I_2401',
      state: 'OPEN',
      stateReason: null,
      isTask: true,
      authorTrusted: true,
      hasNeedsOwnerLabel: false,
      openBlockedBy: [],
      projectItemId: 'PVTI_2401',
      projectStatus: 'In progress',
      comments: [],
      openPr: queuedPr2401,
    };
    const mqEnqueued = reconcileIssue(mqBaseSnap, {
      trigger: 'pr.enqueued',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(mqEnqueued.desiredStatus, 'In review');
    assert.equal(
      mqEnqueued.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'post-comment'),
      false,
    );
    const mqBlockerClosed = reconcileIssue(
      { ...mqBaseSnap, projectStatus: 'Backlog' },
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(mqBlockerClosed.desiredStatus, 'In review');
    assert.equal(
      mqBlockerClosed.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'post-comment'),
      false,
    );
    const mqOpenPrFailed = reconcileIssue(
      {
        ...mqBaseSnap,
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2401, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:2401:1' })} -->`,
            createdAtMs: T0 - 60_000,
          },
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:report ${JSON.stringify({ event: 'worker.failed', issue: 2401, attempt: 1, stage: 'open-pr', signature: 'gh006-mq', idempotency_key: 'worker:2401:1' })} -->`,
            createdAtMs: T0 - 5_000,
          },
        ],
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(mqOpenPrFailed.desiredStatus, 'In review');
    assert.equal(mqOpenPrFailed.reason, 'pr-in-merge-queue');
    assert.equal(
      mqOpenPrFailed.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-pm'),
      false,
    );
    for (const trig of ['cron', 'pr.conflict', 'check_suite']) {
      const mqProtected = reconcileIssue(mqBaseSnap, {
        trigger: trig,
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(mqProtected.desiredStatus, 'In review');
      assert.equal(
        mqProtected.effects.some((e) => e.kind === 'dispatch-worker'),
        false,
        `Layer B MQ guard: ${trig} must NEVER dispatch worker while PR is in Merge Queue`,
      );
    }

    // (a2) Bug 2 (#1443) CodeQL bounce E2E on PR #2339:
    //      (1) Trusted worker codeql-blocked marker moves In review -> In progress + dispatches codeql-blocked:<sha12>;
    //      (2) Duplicate codeql-blocked on same PR+SHA is a strict no-op (0 worker dispatch);
    //      (3) check_suite with hasCodeQlAnnotations: true after initial auto-merge dispatches review-recheck
    //          under distinct review:recheck:codeql:2339:<sha> key!
    const codeqlSha = shaN(21);
    const codeqlMarkerComment = {
      authorLogin: BOT_LOGINS.worker,
      body: `<!-- harness-v3:codeql-blocked pr=#2339 sha=${codeqlSha} -->`,
      createdAtMs: T0 - 5_000,
    };
    const codeqlPr2339 = {
      prNumber: 2339,
      headRef: 'agent/issue-2338',
      headSha: codeqlSha,
      baseRef: 'main',
      isDraft: false,
      mergeable: 'MERGEABLE',
      autoMergeEnabled: false,
      inMergeQueue: false,
      updatedAtMs: T0 - 10_000,
      reviews: [
        {
          authorLogin: BOT_LOGINS.review,
          state: 'APPROVED',
          commitOid: codeqlSha,
          submittedAtMs: T0 - 30_000,
        },
      ],
      checkRuns: [
        {
          id: 1,
          name: BRIDGE_CONFIG.requiredTier0CheckName,
          status: 'completed',
          conclusion: 'success',
        },
      ],
      comments: [],
      hasCodeQlAnnotations: false,
    };
    const codeqlBounce1 = reconcileIssue(
      {
        issueNumber: 2338,
        nodeId: 'I_2338',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2338',
        projectStatus: 'In review',
        comments: [codeqlMarkerComment],
        openPr: codeqlPr2339,
      },
      { trigger: 'codeql.blocked', killSwitch: false, nowMs: T0 },
    );
    assert.equal(codeqlBounce1.desiredStatus, 'In progress');
    assert.equal(
      codeqlBounce1.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.reason === `codeql-blocked:${codeqlSha.slice(0, 12)}`,
      ),
      true,
      '#1443: trusted codeql-blocked must bounce PR #2339 to In progress with codeql-blocked:<sha12> worker',
    );
    const codeqlBounceDup = reconcileIssue(
      {
        issueNumber: 2338,
        nodeId: 'I_2338',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2338',
        projectStatus: 'In review',
        comments: [
          codeqlMarkerComment,
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2338, attempt: 1, model_tier: 'primary', reason: `codeql-blocked:${codeqlSha.slice(0, 12)}`, idempotency_key: 'worker:2338:1' })} -->`,
            createdAtMs: T0 - 4_000,
          },
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:report ${JSON.stringify({ event: 'worker.pr_opened', issue: 2338, attempt: 1, pr: 2339, head_sha: codeqlSha, idempotency_key: 'worker:2338:1' })} -->`,
            createdAtMs: T0 - 3_000,
          },
        ],
        openPr: {
          ...codeqlPr2339,
          autoMergeEnabled: true,
        },
      },
      { trigger: 'codeql.blocked', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      codeqlBounceDup.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
      '#1443: duplicate codeql-blocked on same PR+SHA must not re-dispatch worker',
    );
    const codeqlAnnotRecheck = reconcileIssue(
      {
        issueNumber: 2338,
        nodeId: 'I_2338',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2338',
        projectStatus: 'In review',
        comments: [],
        openPr: {
          ...codeqlPr2339,
          hasCodeQlAnnotations: true,
          comments: [
            {
              authorLogin: BOT_LOGINS.bridge,
              body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 2339, head_sha: codeqlSha, mode: 'auto-merge', idempotency_key: `review:recheck:2339:${codeqlSha}` })} -->`,
              createdAtMs: T0 - 180_000,
            },
          ],
        },
      },
      { trigger: 'check_suite', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      codeqlAnnotRecheck.effects.some(
        (e) =>
          e.kind === 'dispatch-review' &&
          e.reason === 'codeql-annotations' &&
          e.idempotencyKey === `review:recheck:codeql:2339:${codeqlSha}`,
      ),
      true,
      '#1443: check_suite with CodeQL annotations after initial auto-merge must dispatch distinct codeql recheck key',
    );

    // (a3) Restored Bug 1/2 & Layer B guarded invariants (needs-owner never overwritten/launched,
    //      and 8 consecutive identical worker.failed(stage='infra') reports halt with infra_loop + needs-owner):
    const halted2377 = reconcileIssue(
      {
        issueNumber: 2377,
        nodeId: 'I_2377',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: true,
        openBlockedBy: [],
        projectItemId: 'PVTI_2377',
        projectStatus: 'Backlog',
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: 'substantive_cap', attempt: 12 })} -->\nHalted`,
            createdAtMs: T0 - 60_000,
          },
        ],
        openPr: null,
      },
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(halted2377.desiredStatus, 'Backlog');
    assert.deepEqual(halted2377.effects, [], 'Halted #2377 with needs-owner must stay Halted when blocker closes');

    const backlogBodyUnblocked2396 = reconcileIssue(
      {
        issueNumber: 2396,
        nodeId: 'I_2396',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2396',
        projectStatus: 'Backlog',
        comments: [],
        openPr: null,
      },
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(backlogBodyUnblocked2396.desiredStatus, 'In progress');
    const launch2396 = backlogBodyUnblocked2396.effects.find((e) => e.kind === 'dispatch-worker');
    assert.ok(launch2396, 'Backlog #2396 without needs-owner must launch worker when body-text blocker closes');
    assert.equal(launch2396.reason, 'unblocked');

    const backlogNeedsOwner2397 = reconcileIssue(
      {
        issueNumber: 2397,
        nodeId: 'I_2397',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: true,
        openBlockedBy: [],
        projectItemId: 'PVTI_2397',
        projectStatus: 'Backlog',
        comments: [],
        openPr: null,
      },
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(backlogNeedsOwner2397.desiredStatus, 'Backlog');
    assert.deepEqual(
      backlogNeedsOwner2397.effects,
      [],
      'Backlog #2397 with needs-owner must never be auto-launched when body-text blocker closes',
    );

    // Positive client-error-drain rearm normalization & cron redrive verification (L-129)
    assert.deepEqual(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 808, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain rearm -->' },
      }),
      { kind: 'client-error-redrive', issueNumber: 808, rearm: true },
    );

    // 7-failure non-halt boundary (failures 1..7 stay Ready with 0 needs-owner; only the 8th halts infra_loop!)
    const infra7Comments = Array.from({ length: 7 }, (_, idx) => [
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2399, attempt: idx + 1, model_tier: 'primary', idempotency_key: `worker:2399:${idx + 1}` })} -->`,
        createdAtMs: T0 - (7 - idx) * 60_000 + 25_000,
      },
      {
        authorLogin: BOT_LOGINS.worker,
        body: `<!-- harness-v3:report ${JSON.stringify({ event: 'worker.failed', issue: 2399, attempt: idx + 1, stage: 'infra', signature: 'aaaa1111bbbb2222', idempotency_key: `worker:2399:${idx + 1}` })} -->`,
        createdAtMs: T0 - (7 - idx) * 60_000 + 40_000,
      },
    ]).flat();
    const infra7Res = reconcileIssue(
      {
        issueNumber: 2399,
        nodeId: 'I_2399',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2399',
        projectStatus: 'In progress',
        comments: infra7Comments,
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(infra7Res.haltedReason, undefined, '7 consecutive identical stage=infra failures MUST NOT halt');
    assert.equal(infra7Res.desiredStatus, 'Ready');
    assert.equal(infra7Res.reason, 'infra-backoff');
    assert.equal(
      infra7Res.effects.some((e) => e.kind === 'add-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
      false,
      '7 consecutive identical stage=infra failures MUST NOT add needs-owner',
    );

    const infra8Comments = [
      ...infra7Comments,
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2399, attempt: 8, model_tier: 'primary', idempotency_key: 'worker:2399:8' })} -->`,
        createdAtMs: T0 - 15_000,
      },
      {
        authorLogin: BOT_LOGINS.worker,
        body: `<!-- harness-v3:report ${JSON.stringify({ event: 'worker.failed', issue: 2399, attempt: 8, stage: 'infra', signature: 'aaaa1111bbbb2222', idempotency_key: 'worker:2399:8' })} -->`,
        createdAtMs: T0 - 5_000,
      },
    ];
    const infraLoopRes = reconcileIssue(
      {
        issueNumber: 2399,
        nodeId: 'I_2399',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2399',
        projectStatus: 'In progress',
        comments: infra8Comments,
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(infraLoopRes.haltedReason, 'infra_loop');
    assert.equal(infraLoopRes.desiredStatus, 'Backlog');
    assert.equal(
      infraLoopRes.effects.some((e) => e.kind === 'add-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
      true,
      '8 consecutive identical stage=infra failures must halt with infra_loop + needs-owner',
    );

    // (b) Dependent reconcile GraphQL outage on blocker #2521 -> defers Done, NEVER applies needs-owner
    //     (L-117/L-126) and posts strictly ONE deduplicated unblock-retry-delayed diagnostic, then next cron tick recovers #2523!
    //     Also exercises unstubbed handleScheduled -> fetchBoardSnapshot -> mapGqlPrNode (GraphQL
    //     CheckRun.annotations.totalCount = 2) dispatching codeql-annotations recheck strictly ONCE!
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-2521',
      KILL_SWITCH_KV: ksKv,
    };
    let depGqlDown = true;
    const addedLabelsByIssue = new Map();
    const outageComments = [];
    const cronCodeqlComments = [
      {
        author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
        body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 2339, head_sha: codeqlSha, mode: 'auto-merge', idempotency_key: `review:recheck:2339:${codeqlSha}` })} -->`,
        createdAt: new Date(T0 - 180_000).toISOString(),
      },
    ];
    const cronCodeqlPosts = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({
          token: 'ghs_2521',
          expires_at: new Date(T0 + 3600_000).toISOString(),
        });
      }
      if (method === 'POST' && /\/issues\/(\d+)\/labels$/.test(u)) {
        const num = Number(/\/issues\/(\d+)\/labels$/.exec(u)[1]);
        addedLabelsByIssue.set(num, [...(addedLabelsByIssue.get(num) ?? []), ...(body?.labels ?? [])]);
        return Response.json([]);
      }
      if (method === 'POST' && u.endsWith('/issues/2339/comments')) {
        cronCodeqlPosts.push(body.body);
        cronCodeqlComments.push({
          author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
          body: body.body,
          createdAt: new Date(T0).toISOString(),
        });
        return Response.json({ id: cronCodeqlComments.length });
      }
      if (method === 'POST' && u.includes('/comments') && depGqlDown) {
        outageComments.push({ u, body: body?.body });
        return Response.json({ id: outageComments.length });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('issueOrPullRequest')) {
          const num = body?.variables?.num;
          return Response.json({
            data: {
              repository: {
                issueOrPullRequest: {
                  comments: {
                    pageInfo: { hasPreviousPage: false, startCursor: null },
                    nodes: outageComments
                      .filter((c) => c.u.endsWith(`/issues/${num}/comments`))
                      .map((c) => ({ body: c.body })),
                  },
                },
              },
            },
          });
        }
        if (q.includes('issues(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'I_2338',
                      number: 2338,
                      state: 'OPEN',
                      body: 'Task',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                      projectItems: {
                        nodes: [
                          {
                            id: 'PVTI_2338',
                            project: { id: BRIDGE_CONFIG.projectId },
                            fieldValueByName: { name: 'In review' },
                          },
                        ],
                      },
                      comments: { totalCount: 0, nodes: [] },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('pullRequests(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      number: 2339,
                      isDraft: false,
                      headRefName: 'agent/issue-2338',
                      headRefOid: codeqlSha,
                      baseRefName: 'main',
                      mergeable: 'MERGEABLE',
                      updatedAt: new Date(T0 - 200_000).toISOString(),
                      changedFiles: 1,
                      isCrossRepository: false,
                      headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                      author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                      autoMergeRequest: null,
                      mergeQueueEntry: null,
                      reviews: {
                        pageInfo: { hasPreviousPage: false },
                        nodes: [
                          {
                            author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                            state: 'APPROVED',
                            commit: { oid: codeqlSha },
                            submittedAt: new Date(T0 - 300_000).toISOString(),
                          },
                        ],
                      },
                      comments: {
                        totalCount: cronCodeqlComments.length,
                        nodes: cronCodeqlComments,
                      },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              statusCheckRollup: {
                                contexts: {
                                  pageInfo: { hasNextPage: false },
                                  nodes: [
                                    {
                                      databaseId: 1,
                                      name: BRIDGE_CONFIG.requiredTier0CheckName,
                                      status: 'COMPLETED',
                                      conclusion: 'SUCCESS',
                                      checkSuite: { app: { slug: 'github-actions' } },
                                      annotations: { totalCount: 0 },
                                    },
                                    {
                                      databaseId: 2,
                                      name: 'CodeQL',
                                      status: 'COMPLETED',
                                      conclusion: 'SUCCESS',
                                      checkSuite: { app: { slug: 'github-code-scanning' } },
                                      annotations: { totalCount: 2 },
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('is:closed -status:Done')) {
          return Response.json({
            data: {
              node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
            },
          });
        }
        if (q.includes('blocking(first: 50')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 2523,
                        state: 'OPEN',
                        issueType: { name: 'Task' },
                        author: { __typename: 'User', login: 'pycabbage' },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          if (num === 2523 && depGqlDown) {
            return Response.json({ errors: [{ message: 'transient dependent GraphQL error' }] });
          }
          const isClosed = num === 2521;
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  state: isClosed ? 'CLOSED' : 'OPEN',
                  stateReason: isClosed ? 'COMPLETED' : null,
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: {
                    nodes: [
                      {
                        id: `PVTI_${num}`,
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { name: isClosed ? 'In review' : 'Backlog' },
                      },
                    ],
                  },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: { nodes: [] },
              },
            },
          });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
      }
      if (u.includes('/search/issues')) return Response.json({ total_count: 0, items: [] });
      if (method === 'GET' && u.includes('/issues/2521/comments')) {
        return Response.json(
          outageComments
            .filter((c) => c.u.endsWith('/issues/2521/comments'))
            .map((c, idx) => ({ id: idx + 1, body: c.body })),
        );
      }
      if (method === 'GET' && u.includes('/comments')) return Response.json([]);
      return Response.json({ id: 1 });
    };
    try {
      const close2521 = JSON.stringify({
        action: 'closed',
        repository: REPO,
        issue: { number: 2521, state: 'closed', state_reason: 'completed' },
      });
      const whOutage = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-2521', close2521),
            'x-github-event': 'issues',
          },
          body: close2521,
        }),
        env,
      );
      assert.equal((await whOutage.json()).dependentUnblockDeferred, true);
      // Repeated outage delivery while GraphQL is still down must deduplicate the diagnostic note (strictly 1!)
      const whOutage2 = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-2521', close2521),
            'x-github-event': 'issues',
          },
          body: close2521,
        }),
        env,
      );
      assert.equal((await whOutage2.json()).dependentUnblockDeferred, true);
      assert.equal(
        addedLabelsByIssue.size,
        0,
        'L-117/L-126: needs-owner MUST NEVER be applied during a dependent-lookup GraphQL outage',
      );
      const delayedNotes = outageComments.filter(
        (c) =>
          c.u.endsWith('/issues/2521/comments') &&
          c.body.includes('<!-- harness-v3:unblock-retry-delayed blocker=#2521 -->'),
      );
      assert.equal(
        delayedNotes.length,
        1,
        'prolonged dependent-lookup GraphQL outage must post strictly ONE deduplicated unblock-retry-delayed note',
      );
      assert.equal(
        outageComments.length,
        1,
        'no other comments or worker dispatches may be posted during a dependent-lookup outage',
      );

      depGqlDown = false;
      const recovered = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 120_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [{ issueNumber: 2521, nodeId: 'I_2521', projectItemId: 'PVTI_2521' }],
            orphanAgentPrs: [],
            openIssues: [],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(recovered.reconciled.workersDispatched, [2523]);
      assert.deepEqual(recovered.reconciled.doneSynced, [2521]);

      // Unstubbed handleScheduled (real fetchBoardSnapshot -> mapGqlPrNode GraphQL CheckRun.annotations.totalCount):
      // dispatches codeql-annotations review-recheck STRICTLY ONCE on Tick 1 and 0 on Tick 2!
      const unstubbedTick1 = await handleScheduled({ cron: '*/2 * * * *' }, env, { nowMs: T0 });
      assert.deepEqual(
        unstubbedTick1.reconciled.reviewsDispatched,
        [2339],
        'unstubbed handleScheduled must map GraphQL annotations.totalCount and dispatch codeql-annotations recheck',
      );
      assert.equal(cronCodeqlPosts.length, 1);
      assert.equal(cronCodeqlPosts[0].includes('"reason":"codeql-annotations"'), true);
      assert.equal(cronCodeqlPosts[0].includes(`"idempotency_key":"review:recheck:codeql:2339:${codeqlSha}"`), true);

      const unstubbedTick2 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 180_000,
      });
      assert.deepEqual(
        unstubbedTick2.reconciled.reviewsDispatched,
        [],
        'subsequent unstubbed cron tick must not re-dispatch codeql-annotations recheck',
      );
      assert.equal(cronCodeqlPosts.length, 1);

      // Cron Step 5 client-error-drain rearm replay dispatches pm(client-error) with reason='client-error-rearm'
      const rearmPosts = [];
      const prevRearmFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const m = init?.method ?? 'GET';
        if (u.includes('/access_tokens')) return Response.json({ token: 't', expires_at: '2099-01-01T00:00:00Z' });
        if (m === 'GET' && u.endsWith('/issues/808')) {
          return Response.json({
            number: 808,
            state: 'open',
            user: { login: BOT_LOGINS.bridge },
            body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nTriage`,
            labels: [],
          });
        }
        if (m === 'GET' && u.includes('/issues/808/comments')) {
          return Response.json([
            {
              id: 1,
              user: { login: BOT_LOGINS.worker, type: 'Bot' },
              body: '<!-- harness-v3:client-error-drain rearm -->',
              created_at: new Date(T0 - 65_000).toISOString(),
            },
          ]);
        }
        if (m === 'POST' && u.endsWith('/issues/808/comments')) {
          rearmPosts.push(JSON.parse(String(init.body)).body);
          return Response.json({ id: 2 });
        }
        return Response.json({});
      };
      try {
        const rearmRes = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: T0,
          fetchSnapshot: async (_t, b) => {
            b.used += 1;
            return {
              openIssuesTruncated: false,
              openPrsTruncated: false,
              closedIssuesTruncated: false,
              closedNeedsDone: [],
              orphanAgentPrs: [],
              dependabotPrs: [],
              openIssues: [
                {
                  issueNumber: 808,
                  nodeId: 'I_808',
                  state: 'OPEN',
                  stateReason: null,
                  isTask: false,
                  authorTrusted: false,
                  hasNeedsOwnerLabel: false,
                  openBlockedBy: [],
                  projectItemId: null,
                  projectStatus: null,
                  isClientErrorTriage: true,
                  comments: [
                    {
                      authorLogin: BOT_LOGINS.worker,
                      body: '<!-- harness-v3:client-error-drain rearm -->',
                      createdAtMs: T0 - 65_000,
                    },
                  ],
                  openPr: null,
                },
              ],
            };
          },
        });
        assert.deepEqual(rearmRes.reconciled.clientErrorRedrives, [808]);
        assert.equal(rearmPosts.length, 1);
        assert.equal(rearmPosts[0].includes('"mode":"client-error"'), true);
        assert.equal(rearmPosts[0].includes('"reason":"client-error-rearm"'), true);
      } finally {
        globalThis.fetch = prevRearmFetch;
      }
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });
});
