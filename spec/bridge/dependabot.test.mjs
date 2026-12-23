import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import { parseDispatch } from '../../tools/harness/dispatch.mjs';
import {
  decideDependabotAction,
  isDependabotAllowedFiles,
  isSameRepoDependabotPr,
  processDependabotWebhook,
  releaseDeferredAgentPrsAfterDependabot,
  releaseDeferredDependabotAfterAgent,
} from '../../pm-work/project-bridge/src/dependabot.ts';

const T0 = 1_765_000_000_000;
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);

const validPr = (overrides = {}) => ({
  number: 42,
  state: 'open',
  draft: false,
  user: { login: BOT_LOGINS.dependabot },
  head: {
    ref: 'dependabot/npm_and_yarn/app/hono-4.13.24',
    sha: SHA1,
    repo: { full_name: BRIDGE_CONFIG.repoFull },
  },
  base: { ref: 'main', repo: { full_name: BRIDGE_CONFIG.repoFull } },
  ...overrides,
});

const bridgeComment = (payload, createdAtMs) => ({
  authorLogin: BOT_LOGINS.bridge,
  body: `<!-- harness-v3:dispatch ${JSON.stringify(payload)} -->\nBridge V3 dispatch`,
  createdAtMs,
});

describe('dependabot.ts (L-110/L-120/L-140 pure stateless allowlist & lifecycle)', () => {
  it('accepts strictly same-repo open non-draft dependabot/* -> main PRs and allowed files', () => {
    assert.equal(isSameRepoDependabotPr(validPr(), SHA1), true);
    assert.equal(isSameRepoDependabotPr(validPr({ draft: true }), SHA1), false);
    assert.equal(isSameRepoDependabotPr(validPr({ user: { login: 'evil[bot]' } }), SHA1), false);
    assert.equal(
      isSameRepoDependabotPr(
        validPr({ head: { ref: 'dependabot/x', sha: SHA1, repo: { full_name: 'attacker/fork' } } }),
        SHA1,
      ),
      false,
    );

    assert.equal(
      isDependabotAllowedFiles([
        { filename: 'app/package.json', status: 'modified' },
        { filename: 'app/package-lock.json', status: 'modified' },
        { filename: 'lift/Cargo.toml', status: 'modified' },
        { filename: 'lift/crates/ss-pe/Cargo.toml', status: 'modified' },
        { filename: 'lift/Cargo.lock', status: 'modified' },
      ]),
      true,
    );
    assert.equal(isDependabotAllowedFiles([]), false);
    assert.equal(isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'removed' }]), false);
    assert.equal(isDependabotAllowedFiles([{ filename: '.github/workflows/ci.yml', status: 'modified' }]), false);
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'pm-work/project-bridge/package.json', status: 'modified' }]),
      false,
    );
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'modified' }], { truncated: true }),
      false,
    );
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'modified' }], { expectedCount: 2 }),
      false,
    );
  });

  it('decides CI once per SHA via PR comments, enforces 120s recheck + 6h CI retry cooldowns, and disarms on fatal live check', () => {
    const allowedFiles = [{ filename: 'app/package.json', status: 'modified' }];

    // First run -> dispatch CI
    const d1 = decideDependabotAction('run', validPr(), allowedFiles, [], [], T0, { expectedSha: SHA1 });
    assert.equal(d1.dispatch, 'ci');
    assert.equal(d1.reason, 'dispatch-ci');

    // Already dispatched comment for SHA1 -> no-op
    const ciComment = bridgeComment(
      { target: 'dependabot-ci', pr: 42, head_sha: SHA1, idempotency_key: `dependabot:ci:42:${SHA1}` },
      T0,
    );
    const dDup = decideDependabotAction('run', validPr(), allowedFiles, [ciComment], [], T0 + 5_000, {
      expectedSha: SHA1,
    });
    assert.equal(dDup.dispatch, null);
    assert.equal(dDup.reason, 'already-dispatched');

    // Recheck within 6h -> cheap gate-only recheck; within 120s -> cooldown; after 6h -> CI retry
    const r1 = decideDependabotAction('recheck', validPr(), allowedFiles, [ciComment], [], T0 + 10_000, {
      expectedSha: SHA1,
    });
    assert.equal(r1.dispatch, 'recheck');
    const recheckComment = bridgeComment(
      {
        target: 'review-recheck',
        pr: 42,
        head_sha: SHA1,
        mode: 'auto-merge',
        idempotency_key: `dependabot:recheck:42:${SHA1}`,
      },
      T0 + 10_000,
    );
    const rCool = decideDependabotAction(
      'recheck',
      validPr(),
      allowedFiles,
      [ciComment, recheckComment],
      [],
      T0 + 20_000,
      {
        expectedSha: SHA1,
      },
    );
    assert.equal(rCool.dispatch, null);
    assert.equal(rCool.reason, 'recheck-cooldown');

    const rRetry = decideDependabotAction(
      'dequeued',
      validPr(),
      allowedFiles,
      [ciComment, recheckComment],
      [],
      T0 + FSM_THRESHOLDS.dependabotCiRetryCooldownMs + 1,
      { expectedSha: SHA1 },
    );
    assert.equal(rRetry.dispatch, 'ci');

    // Fatal check-run on live SHA1 -> disarmed on SHA1, fresh SHA2 evaluates cleanly
    const fatalRun = [
      { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'failure' },
    ];
    const disarmed = decideDependabotAction('recheck', validPr(), allowedFiles, [ciComment], fatalRun, T0 + 200_000, {
      expectedSha: SHA1,
    });
    assert.equal(disarmed.dispatch, null);
    assert.equal(disarmed.reason, 'fatal-check-disarmed');

    const freshSha = decideDependabotAction(
      'run',
      validPr({ head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } } }),
      allowedFiles,
      [ciComment],
      [],
      T0 + 300_000,
      { expectedSha: SHA2 },
    );
    assert.equal(freshSha.dispatch, 'ci');

    // Stale SHA -> benign no-op
    const stale = decideDependabotAction(
      'run',
      validPr({ head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } } }),
      allowedFiles,
      [],
      [],
      T0,
      { expectedSha: SHA1 },
    );
    assert.equal(stale.dispatch, null);
    assert.equal(stale.reason, 'stale-sha');
  });

  it('paginates >100 PR files fail-closed, dispatches valid markers, and statelessly releases deferred MQ peers', async () => {
    const postedComments = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && u.includes('/pulls?state=open&base=main')) {
        return Response.json([
          {
            number: 500,
            state: 'open',
            draft: false,
            auto_merge: null,
            user: { login: BOT_LOGINS.worker },
            head: { ref: 'agent/issue-101', sha: SHA1, repo: { full_name: BRIDGE_CONFIG.repoFull } },
            base: { ref: 'main', repo: { full_name: BRIDGE_CONFIG.repoFull } },
          },
          validPr({ number: 43, changed_files: 1, auto_merge: null }),
        ]);
      }
      if (method === 'GET' && u.endsWith('/pulls/42')) {
        return Response.json(validPr({ number: 42, changed_files: 101 }));
      }
      if (method === 'GET' && u.includes('/pulls/42/files?per_page=100&page=1')) {
        return Response.json(
          Array.from({ length: 100 }, (_, i) => ({
            filename: `lift/crates/c${i}/Cargo.toml`,
            status: 'modified',
          })),
        );
      }
      if (method === 'GET' && u.includes('/pulls/42/files?per_page=100&page=2')) {
        return Response.json([{ filename: '.github/workflows/ci.yml', status: 'modified' }]);
      }
      if (method === 'GET' && u.endsWith('/pulls/43')) {
        return Response.json(validPr({ number: 43, changed_files: 1 }));
      }
      if (method === 'GET' && u.includes('/pulls/43/files?per_page=100&page=1')) {
        return Response.json([{ filename: 'app/package-lock.json', status: 'modified' }]);
      }
      if (method === 'GET' && u.includes('/comments?per_page=100')) {
        return Response.json([]);
      }
      if (method === 'GET' && u.includes(`/commits/${SHA1}/check-runs`)) {
        return Response.json({
          total_count: 1,
          check_runs: [
            { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
          ],
        });
      }
      if (method === 'GET' && u.includes('/pulls/500/reviews')) {
        return Response.json([
          { id: 10, user: { login: BOT_LOGINS.review, type: 'Bot' }, state: 'APPROVED', commit_id: SHA1 },
        ]);
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: JSON.parse(String(init.body)).body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      // Disallowed file on page 2 -> blocked with zero comments
      const d42 = await processDependabotWebhook('tok', {}, 'run', 42, SHA1, T0);
      assert.equal(d42.reason, 'disallowed-files');
      assert.equal(postedComments.length, 0);

      // Valid PR #43 -> dispatches dependabot-ci accepted by dispatch.mjs
      const d43 = await processDependabotWebhook('tok', {}, 'run', 43, SHA1, T0);
      assert.equal(d43.dispatch, 'ci');
      const parsed = parseDispatch({
        action: 'created',
        issue: { number: 43, pull_request: {} },
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: postedComments[0].body },
      });
      assert.equal(parsed.ok, true);
      assert.equal(parsed.outputs.target, 'dependabot-ci');

      // Stateless MQ peer releases (both directions)
      const relAgents = await releaseDeferredAgentPrsAfterDependabot('tok', {}, T0);
      assert.deepEqual(relAgents, [500]);
      const relDep = await releaseDeferredDependabotAfterAgent('tok', {}, T0);
      assert.deepEqual(relDep, [43]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
