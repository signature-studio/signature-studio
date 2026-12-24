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
  it('accepts strictly same-repo open non-draft dependabot/* -> main PRs and rejects non-dependabot, traversal, and disallowed renames', () => {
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
      isSameRepoDependabotPr(
        validPr({
          head: { ref: 'feature/not-dep', sha: SHA1, repo: { full_name: BRIDGE_CONFIG.repoFull } },
        }),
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
    assert.equal(isDependabotAllowedFiles([{ filename: 'lift/../app/package.json', status: 'modified' }]), false);
    assert.equal(
      isDependabotAllowedFiles([
        { filename: 'app/package.json', previous_filename: '.github/evil.yml', status: 'renamed' },
      ]),
      false,
    );
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'modified' }], {
        truncated: true,
      }),
      false,
    );
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'modified' }], {
        expectedCount: 2,
      }),
      false,
    );
  });

  it('decides CI once per SHA (#1378 gate-only recheck within 6h), enforces 120s recheck cooldown, and disarms on fatal live check', () => {
    const allowedFiles = [{ filename: 'app/package.json', status: 'modified' }];

    const d1 = decideDependabotAction('run', validPr(), allowedFiles, [], [], T0, {
      expectedSha: SHA1,
    });
    assert.equal(d1.dispatch, 'ci');
    assert.equal(d1.reason, 'dispatch-ci');

    // Dequeued with NO prior dependabot-ci comment -> dispatches full dependabot-ci!
    const dDeqNoCi = decideDependabotAction('dequeued', validPr(), allowedFiles, [], [], T0, {
      expectedSha: SHA1,
    });
    assert.equal(dDeqNoCi.dispatch, 'ci');
    assert.equal(dDeqNoCi.reason, 'dequeued-dispatch-ci');

    const ciComment = bridgeComment(
      {
        target: 'dependabot-ci',
        pr: 42,
        head_sha: SHA1,
        idempotency_key: `dependabot:ci:42:${SHA1}`,
      },
      T0,
    );
    const dDup = decideDependabotAction('run', validPr(), allowedFiles, [ciComment], [], T0 + 5_000, {
      expectedSha: SHA1,
    });
    assert.equal(dDup.dispatch, null);
    assert.equal(dDup.reason, 'already-dispatched');

    // #1378 regression: same-SHA recheck & dequeue within 6h dispatch cheap gate-only recheck (never heavy dependabot-ci)
    const r1 = decideDependabotAction('recheck', validPr(), allowedFiles, [ciComment], [], T0 + 10_000, {
      expectedSha: SHA1,
    });
    assert.equal(r1.dispatch, 'recheck');
    // Truncated check-run list fails closed on recheck and dequeued (never dispatches blindly)
    for (const truncMode of ['recheck', 'dequeued']) {
      const rTrunc = decideDependabotAction(truncMode, validPr(), allowedFiles, [ciComment], [], T0 + 10_000, {
        expectedSha: SHA1,
        checksTruncated: true,
      });
      assert.equal(rTrunc.dispatch, null);
      assert.equal(rTrunc.reason, 'checks-truncated-fail-closed');
    }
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
      { expectedSha: SHA1 },
    );
    assert.equal(rCool.dispatch, null);
    assert.equal(rCool.reason, 'recheck-cooldown');

    const deqGate = decideDependabotAction(
      'dequeued',
      validPr(),
      allowedFiles,
      [ciComment, recheckComment],
      [],
      T0 + 10_000 + FSM_THRESHOLDS.autoMergeRecheckCooldownMs + 1,
      { expectedSha: SHA1 },
    );
    assert.equal(deqGate.dispatch, 'recheck');

    // After 6h cooldown -> single bounded CI retry allowed; subsequent dequeue one cooldown later MUST be gate-only recheck (NO 3rd dependabot-ci!)
    const t6h1 = T0 + FSM_THRESHOLDS.dependabotCiRetryCooldownMs + 1;
    const rRetry = decideDependabotAction('dequeued', validPr(), allowedFiles, [ciComment, recheckComment], [], t6h1, {
      expectedSha: SHA1,
    });
    assert.equal(rRetry.dispatch, 'ci');
    const ciRetryComment = bridgeComment(
      {
        target: 'dependabot-ci',
        pr: 42,
        head_sha: SHA1,
        reason: 'dependabot-retry',
        idempotency_key: `dependabot:ci:42:${SHA1}:retry1`,
      },
      t6h1,
    );
    const rPostRetry = decideDependabotAction(
      'dequeued',
      validPr(),
      allowedFiles,
      [ciComment, recheckComment, ciRetryComment],
      [],
      t6h1 + FSM_THRESHOLDS.autoMergeRecheckCooldownMs + 1,
      { expectedSha: SHA1 },
    );
    assert.equal(rPostRetry.dispatch, 'recheck', '#1378: bounded retry must never dispatch a 3rd dependabot-ci');
    const rPostRetryEvenAfterAnother6h = decideDependabotAction(
      'dequeued',
      validPr(),
      allowedFiles,
      [ciComment, recheckComment, ciRetryComment],
      [],
      t6h1 + FSM_THRESHOLDS.dependabotCiRetryCooldownMs + 1,
      { expectedSha: SHA1 },
    );
    assert.equal(
      rPostRetryEvenAfterAnother6h.dispatch,
      'recheck',
      '#1378: once 2 dependabot-ci dispatches exist for SHA, even +6h must stay gate-only recheck',
    );

    // Fatal check-run on live SHA1 -> disarmed on SHA1, fresh SHA2 evaluates cleanly
    const fatalRun = [
      {
        id: 1,
        name: BRIDGE_CONFIG.requiredTier0CheckName,
        status: 'completed',
        conclusion: 'failure',
      },
    ];
    const disarmed = decideDependabotAction('recheck', validPr(), allowedFiles, [ciComment], fatalRun, T0 + 200_000, {
      expectedSha: SHA1,
    });
    assert.equal(disarmed.dispatch, null);
    assert.equal(disarmed.reason, 'fatal-check-disarmed');

    const freshSha = decideDependabotAction(
      'run',
      validPr({
        head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
      }),
      allowedFiles,
      [ciComment],
      [],
      T0 + 300_000,
      { expectedSha: SHA2 },
    );
    assert.equal(freshSha.dispatch, 'ci');

    const stale = decideDependabotAction(
      'run',
      validPr({
        head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
      }),
      allowedFiles,
      [],
      [],
      T0,
      { expectedSha: SHA1 },
    );
    assert.equal(stale.dispatch, null);
    assert.equal(stale.reason, 'stale-sha');
  });

  it('verify-failure fail-safes: never disarms on superseded head SHA, superseded newer green run, pending checks, or truncated check-runs', async () => {
    const prevFetch = globalThis.fetch;
    try {
      // 1. Late fatal check_suite on SHA1 while PR moved to SHA2 -> superseded-head-sha
      globalThis.fetch = async () =>
        Response.json(
          validPr({
            head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
          }),
        );
      const supHead = await processDependabotWebhook('tok', {}, 'disarm', 42, SHA1, T0, {
        fromCheckSuite: true,
      });
      assert.equal(supHead.reason, 'superseded-head-sha');

      // 2. Cancelled check superseded by newer green run of same check name -> superseded-by-newer-run
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/42')) return Response.json(validPr());
        return Response.json({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'cancelled',
            },
            {
              id: 2,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        });
      };
      const supRun = await processDependabotWebhook('tok', {}, 'verify-failure', 42, SHA1, T0, {
        fromCheckSuite: true,
      });
      assert.equal(supRun.reason, 'superseded-by-newer-run');

      // 3. Checks still in_progress -> checks-pending
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/42')) return Response.json(validPr());
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'in_progress',
              conclusion: null,
            },
          ],
        });
      };
      const pending = await processDependabotWebhook('tok', {}, 'verify-failure', 42, SHA1, T0, {
        fromCheckSuite: true,
      });
      assert.equal(pending.reason, 'checks-pending');

      // 4. Truncated check-runs -> unverified-check-runs (fail-safe)
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/42')) return Response.json(validPr());
        return Response.json({
          total_count: 500,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'cancelled',
            },
          ],
        });
      };
      const trunc = await processDependabotWebhook('tok', {}, 'verify-failure', 42, SHA1, T0, {
        fromCheckSuite: true,
      });
      assert.equal(trunc.reason, 'unverified-check-runs');

      // 5. Positive verify-failure 2b: unexpanded ${{ matrix.* }} cancelled check is NOT fatal,
      // whereas an unstarted non-matrix cancelled check IS fatal and disarms!
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/42')) return Response.json(validPr());
        return Response.json({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 2,
              name: 'Tier-1 E2E (${{ matrix.shard }})',
              status: 'completed',
              conclusion: 'cancelled',
            },
          ],
        });
      };
      const matrixIgn = await processDependabotWebhook('tok', {}, 'verify-failure', 42, SHA1, T0, {
        fromCheckSuite: true,
      });
      assert.equal(matrixIgn.reason, 'superseded-by-newer-run');

      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/42')) return Response.json(validPr());
        return Response.json({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 2,
              name: 'Tier-1 Perf Gate',
              status: 'completed',
              conclusion: 'cancelled',
              started_at: null,
            },
          ],
        });
      };
      const nonMatrixDisarm = await processDependabotWebhook('tok', {}, 'verify-failure', 42, SHA1, T0, {
        fromCheckSuite: true,
      });
      assert.equal(nonMatrixDisarm.reason, 'disarmed');

      // 6. Positive verify-failure 3: verified fatal failure check on live SHA -> disarmed
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/42')) return Response.json(validPr());
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        });
      };
      const fatalDisarm = await processDependabotWebhook('tok', {}, 'verify-failure', 42, SHA1, T0, {
        fromCheckSuite: true,
      });
      assert.equal(fatalDisarm.reason, 'disarmed');

      // 7. Fail-closed on truncated PR comments (prevents infinite dependabot-ci re-dispatch)
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/42')) return Response.json(validPr({ changed_files: 1 }));
        if (u.includes('/comments')) {
          return Response.json(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `c${i}` })));
        }
        return Response.json([]);
      };
      const truncComments = await processDependabotWebhook('tok', {}, 'run', 42, SHA1, T0, {
        prefetchedComments: [],
        prefetchedCommentsTruncated: true,
      });
      assert.equal(truncComments.dispatch, null);
      assert.equal(truncComments.reason, 'comments-truncated');

      // 8. Truncated prefetchedChecks MUST refetch via REST /check-runs (mirroring comments path) so
      //    cron/recheck Dependabot PRs with >50 check runs are not permanently stuck checks-truncated-fail-closed!
      let restChecksFetched = 0;
      const recheckPosts = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/pulls/42')) return Response.json(validPr({ changed_files: 1 }));
        if (u.includes('/pulls/42/files')) {
          return Response.json([{ filename: 'app/package-lock.json', status: 'modified' }]);
        }
        if (u.includes(`/commits/${SHA1}/check-runs`)) {
          restChecksFetched++;
          return Response.json({
            total_count: 1,
            check_runs: [
              { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
            ],
          });
        }
        if (method === 'POST' && u.endsWith('/issues/42/comments')) {
          recheckPosts.push(JSON.parse(String(init.body)).body);
          return Response.json({ id: 99 });
        }
        return Response.json([]);
      };
      const ciPrior = bridgeComment(
        { target: 'dependabot-ci', pr: 42, head_sha: SHA1, idempotency_key: `dependabot:ci:42:${SHA1}` },
        T0 - 300_000,
      );
      const refetchedRecheck = await processDependabotWebhook('tok', {}, 'recheck', 42, SHA1, T0, {
        prefetchedComments: [ciPrior],
        prefetchedCommentsTruncated: false,
        prefetchedChecks: { runs: [], truncated: true },
      });
      assert.equal(restChecksFetched, 1, 'truncated prefetchedChecks must trigger REST /check-runs refetch');
      assert.equal(refetchedRecheck.dispatch, 'recheck');
      assert.equal(recheckPosts.length, 1);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('paginates >100 PR files fail-closed, verifies single-PR fetch on MQ release, and respects #1378 same-SHA gate-only recheck', async () => {
    const postedComments = [];
    const singlePrGets = [];
    let commentsFor43 = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && u.includes('/pulls?state=open&base=main')) {
        // Page 1 returns 100 non-eligible PRs (human PRs / already auto_merge) to verify pagination
        // past the first 100 open PRs so waiting agent PR #500 and Dependabot PR #43 on page 2 are released!
        if (u.includes('&page=1')) {
          return Response.json(
            Array.from({ length: 100 }, (_, idx) => ({
              number: 9000 + idx,
              state: 'open',
              draft: false,
              auto_merge: { enabled_by: { login: BOT_LOGINS.review } },
              user: { login: 'pycabbage' },
              head: { ref: `feat/p-${idx}`, sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
              base: { ref: 'main', repo: { full_name: BRIDGE_CONFIG.repoFull } },
            })),
          );
        }
        // Page 2 holds the waiting approved agent PR #500 and Dependabot PR #43 (list omits changed_files)
        return Response.json([
          {
            number: 500,
            state: 'open',
            draft: false,
            auto_merge: null,
            user: { login: BOT_LOGINS.worker },
            head: {
              ref: 'agent/issue-101',
              sha: SHA1,
              repo: { full_name: BRIDGE_CONFIG.repoFull },
            },
            base: { ref: 'main', repo: { full_name: BRIDGE_CONFIG.repoFull } },
          },
          validPr({ number: 43, auto_merge: null }),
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
        singlePrGets.push(43);
        return Response.json(validPr({ number: 43, changed_files: 1 }));
      }
      if (method === 'GET' && u.includes('/pulls/43/files?per_page=100&page=1')) {
        return Response.json([{ filename: 'app/package-lock.json', status: 'modified' }]);
      }
      if (method === 'GET' && u.includes('/issues/43/comments')) {
        return Response.json(commentsFor43);
      }
      if (method === 'GET' && u.includes('/comments?per_page=100')) {
        return Response.json([]);
      }
      if (method === 'GET' && u.includes(`/commits/${SHA1}/check-runs`)) {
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
      if (method === 'GET' && u.includes('/pulls/500/reviews')) {
        return Response.json([
          {
            id: 10,
            user: { login: BOT_LOGINS.review, type: 'Bot' },
            state: 'APPROVED',
            commit_id: SHA1,
          },
        ]);
      }
      if (method === 'POST' && u.includes('/comments')) {
        const body = JSON.parse(String(init.body)).body;
        postedComments.push({ u, body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      const d42 = await processDependabotWebhook('tok', {}, 'run', 42, SHA1, T0);
      assert.equal(d42.reason, 'disallowed-files');
      assert.equal(postedComments.length, 0);

      // Valid PR #43 first run -> dependabot-ci
      const d43 = await processDependabotWebhook('tok', {}, 'run', 43, SHA1, T0);
      assert.equal(d43.dispatch, 'ci');
      const parsed = parseDispatch({
        action: 'created',
        issue: { number: 43, pull_request: {} },
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: postedComments[0].body },
      });
      assert.equal(parsed.ok, true);
      assert.equal(parsed.outputs.target, 'dependabot-ci');

      // #1378: Subsequent MQ release on SAME SHA1 dispatches cheap review-recheck (auto-merge), NOT dependabot-ci,
      // and fetches single PR #43 for changed_files integrity!
      commentsFor43 = [
        {
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: postedComments[0].body,
          created_at: new Date(T0).toISOString(),
        },
      ];
      singlePrGets.length = 0;
      const relDep = await releaseDeferredDependabotAfterAgent('tok', {}, T0 + 180_000);
      assert.deepEqual(relDep, [43]);
      assert.deepEqual(singlePrGets, [43]);
      const parsedDepRelease = parseDispatch({
        action: 'created',
        issue: { number: 43, pull_request: {} },
        comment: {
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: postedComments.at(-1).body,
        },
      });
      assert.equal(parsedDepRelease.ok, true, 'releaseDeferredDependabotAfterAgent comment must pass parseDispatch');
      assert.equal(parsedDepRelease.outputs.target, 'review-recheck');
      assert.equal(parsedDepRelease.outputs.mode, 'auto-merge');

      // Second releaseDeferredDependabotAfterAgent inside 120s cooldown posts 0 comments!
      commentsFor43.push({
        user: { login: BOT_LOGINS.bridge, type: 'Bot' },
        body: postedComments.at(-1).body,
        created_at: new Date(T0 + 180_000).toISOString(),
      });
      const beforeCooldownCount = postedComments.length;
      const relDepCool = await releaseDeferredDependabotAfterAgent('tok', {}, T0 + 200_000);
      assert.deepEqual(relDepCool, []);
      assert.equal(postedComments.length, beforeCooldownCount);

      const relAgents = await releaseDeferredAgentPrsAfterDependabot('tok', {}, T0 + 180_000);
      assert.deepEqual(relAgents, [500]);
      const parsedAgentRelease = parseDispatch({
        action: 'created',
        issue: { number: 500, pull_request: {} },
        comment: {
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: postedComments.at(-1).body,
        },
      });
      assert.equal(
        parsedAgentRelease.ok,
        true,
        'releaseDeferredAgentPrsAfterDependabot comment must pass parseDispatch',
      );
      assert.equal(parsedAgentRelease.outputs.target, 'review-recheck');
      assert.equal(parsedAgentRelease.outputs.mode, 'auto-merge');
      assert.ok(parsedAgentRelease.outputs.idempotency_key.length > 0);
    } finally {
      globalThis.fetch = prevFetch;
    }

    // Transient 502 on dependabot-ci dispatch comment rejects; next run dispatches once (total 2 comment POSTs)
    let commentPosts = 0;
    const savedComments = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && u.endsWith('/pulls/44')) return Response.json(validPr({ number: 44, changed_files: 1 }));
      if (method === 'GET' && u.includes('/pulls/44/files')) {
        return Response.json([{ filename: 'app/package.json', status: 'modified' }]);
      }
      if (method === 'GET' && u.includes('/issues/44/comments')) return Response.json(savedComments);
      if (method === 'GET' && u.includes('/check-runs')) return Response.json({ total_count: 0, check_runs: [] });
      if (method === 'POST' && u.endsWith('/issues/44/comments')) {
        commentPosts++;
        if (commentPosts === 1) return new Response('bad gateway', { status: 502 });
        savedComments.push({
          user: { login: BOT_LOGINS.bridge, type: 'Bot' },
          body: JSON.parse(String(init.body)).body,
          created_at: new Date(T0 + 5_000).toISOString(),
        });
        return Response.json({ id: commentPosts });
      }
      return Response.json({});
    };
    try {
      await assert.rejects(() => processDependabotWebhook('tok', {}, 'run', 44, SHA1, T0), /502/);
      const retried = await processDependabotWebhook('tok', {}, 'run', 44, SHA1, T0 + 5_000);
      assert.equal(retried.dispatch, 'ci');
      assert.equal(commentPosts, 2);
      const dupAfterSuccess = await processDependabotWebhook('tok', {}, 'run', 44, SHA1, T0 + 10_000);
      assert.equal(dupAfterSuccess.dispatch, null);
      assert.equal(dupAfterSuccess.reason, 'already-dispatched');
      assert.equal(commentPosts, 2);

      // List failure in release helpers stays best-effort (logs & returns [], never drops primary dequeue event!)
      globalThis.fetch = async () => new Response('github list outage', { status: 500 });
      assert.deepEqual(await releaseDeferredAgentPrsAfterDependabot('tok', {}, T0), []);
      assert.deepEqual(await releaseDeferredDependabotAfterAgent('tok', {}, T0), []);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
