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
import { createMockDoStorage, installCloudflareShim, wrapDoStub } from './_helpers.mjs';

installCloudflareShim();
const { BridgeStateDO } = await import('../../pm-work/project-bridge/src/issue-do.ts');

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

describe('dependabot.ts (L-110/L-120 allowlist & lifecycle)', () => {
  it('accepts strictly same-repo open non-draft dependabot/* -> main PRs', () => {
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
  });

  it('enforces strict file allowlist (app/package*.json & lift/**/Cargo.{toml,lock} only)', () => {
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
  });

  it('dispatches CI once per SHA, enforces recheck cooldown, and keeps disarmed state sticky', () => {
    const allowedFiles = [{ filename: 'app/package.json', status: 'modified' }];

    const d1 = decideDependabotAction('run', validPr(), allowedFiles, null, T0, SHA1);
    assert.equal(d1.dispatch, 'ci');
    assert.equal(d1.next.state, 'Running');
    assert.equal(d1.next.dispatchedSha, SHA1);

    // Same SHA -> idempotent no-op
    const d1Dup = decideDependabotAction('run', validPr(), allowedFiles, d1.next, T0 + 5000, SHA1);
    assert.equal(d1Dup.dispatch, null);
    assert.equal(d1Dup.reason, 'already-dispatched');

    // Recheck allowed, then blocked by 120s cooldown, then allowed again
    const r1 = decideDependabotAction('recheck', validPr(), allowedFiles, d1.next, T0 + 10_000, SHA1);
    assert.equal(r1.dispatch, 'recheck');
    const r2 = decideDependabotAction('recheck', validPr(), allowedFiles, r1.next, T0 + 20_000, SHA1);
    assert.equal(r2.dispatch, null);
    assert.equal(r2.reason, 'recheck-cooldown');
    const r3 = decideDependabotAction(
      'dequeued',
      validPr(),
      allowedFiles,
      r1.next,
      T0 + 10_000 + FSM_THRESHOLDS.autoMergeRecheckCooldownMs + 1,
      SHA1,
    );
    assert.equal(r3.dispatch, 'recheck');

    // Disarm keeps same SHA disarmed, but a new commit (SHA2) with allowed files is re-evaluated cleanly
    const disarmed = decideDependabotAction('disarm', validPr(), allowedFiles, r3.next, T0 + 200_000, SHA1);
    assert.equal(disarmed.next.state, 'Disarmed');
    const sameShaAfterDisarm = decideDependabotAction(
      'run',
      validPr(),
      allowedFiles,
      disarmed.next,
      T0 + 210_000,
      SHA1,
    );
    assert.equal(sameShaAfterDisarm.dispatch, null);
    assert.equal(sameShaAfterDisarm.reason, 'already-disarmed');

    const newShaAfterDisarm = decideDependabotAction(
      'run',
      validPr({
        head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
      }),
      allowedFiles,
      disarmed.next,
      T0 + 300_000,
      SHA2,
    );
    assert.equal(newShaAfterDisarm.dispatch, 'ci');
    assert.equal(newShaAfterDisarm.next.state, 'Running');
    assert.equal(newShaAfterDisarm.next.dispatchedSha, SHA2);

    // Stale SHA race returns benign no-op (skipPersist=true) and does NOT disarm!
    const staleSha = decideDependabotAction(
      'run',
      validPr({
        head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
      }),
      allowedFiles,
      d1.next,
      T0 + 310_000,
      SHA1,
    );
    assert.equal(staleSha.dispatch, null);
    assert.equal(staleSha.reason, 'stale-sha');
    assert.equal(staleSha.skipPersist, true);
    assert.equal(staleSha.next.state, 'Running');

    // Disallowed file auto-disarms
    const badFile = decideDependabotAction(
      'run',
      validPr(),
      [{ filename: 'guard/scan.sh', status: 'modified' }],
      null,
      T0,
      SHA1,
    );
    assert.equal(badFile.dispatch, null);
    assert.equal(badFile.next.state, 'Disarmed');
    assert.equal(badFile.reason, 'disallowed-files');

    // Truncated or changed_files mismatch fails closed
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'modified' }], { truncated: true }),
      false,
    );
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'modified' }], { expectedCount: 2 }),
      false,
    );
  });

  it('paginates >100 PR files fail-closed, dispatches dependabot-ci on recheck, and releases deferred MQ peers', async () => {
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, {});
    const doStub = wrapDoStub(doInst);

    const postedComments = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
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
        // Page 2 has disallowed workflow file -> MUST fail closed and disarm!
        return Response.json([{ filename: '.github/workflows/ci.yml', status: 'modified' }]);
      }
      if (method === 'GET' && u.endsWith('/pulls/43')) {
        return Response.json(validPr({ number: 43, changed_files: 1 }));
      }
      if (method === 'GET' && u.includes('/pulls/43/files?per_page=100&page=1')) {
        return Response.json([{ filename: 'app/package-lock.json', status: 'modified' }]);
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
        postedComments.push({ u, body: JSON.parse(String(init.body)).body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };
    try {
      // 1. Disallowed file on page 2 (>100 files) is caught and disarms PR #42
      const d42 = await processDependabotWebhook('tok', {}, 'run', 42, SHA1, doStub, T0);
      assert.equal(d42.reason, 'disallowed-files');
      assert.equal(d42.next.state, 'Disarmed');
      assert.equal(postedComments.length, 0);

      // 2. Valid PR #43 dequeue with no CI yet on SHA1 dispatches target=dependabot-ci once (accepted by dispatch.mjs)
      const d43 = await processDependabotWebhook('tok', {}, 'dequeued', 43, SHA1, doStub, T0);
      assert.equal(d43.dispatch, 'ci');
      assert.equal(d43.reason, 'dequeued-dispatch-ci');
      assert.equal(d43.next.dispatchedSha, SHA1);
      assert.equal(postedComments.length, 1);
      const parsedDep = parseDispatch({
        action: 'created',
        issue: { number: 43, pull_request: {} },
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: postedComments[0].body },
      });
      assert.equal(parsedDep.ok, true, parsedDep.reason);
      assert.equal(parsedDep.outputs.target, 'dependabot-ci');
      assert.equal(parsedDep.outputs.reason, 'dependabot-run');

      // 3. Bidirectional MQ dequeue release: Dependabot -> InReview agent PR #500
      await doStub.fetch('https://do/seed', {
        method: 'POST',
        body: JSON.stringify({
          issues: [
            {
              issueNumber: 88,
              state: 'InReview',
              isTask: true,
              authorTrusted: true,
              activePrNumber: 500,
              activePrSha: SHA1,
            },
          ],
          now: T0,
        }),
      });
      const releasedAgents = await releaseDeferredAgentPrsAfterDependabot('tok', {}, doStub, T0 + 1000);
      assert.deepEqual(releasedAgents, [500]);
      const agentComment = postedComments.at(-1);
      const parsedAgent = parseDispatch({
        action: 'created',
        issue: { number: 500, pull_request: {} },
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: agentComment.body },
      });
      assert.equal(parsedAgent.ok, true, parsedAgent.reason);
      assert.equal(parsedAgent.outputs.target, 'review-recheck');
      assert.equal(parsedAgent.outputs.mode, 'auto-merge');

      // 4. Bidirectional MQ dequeue release: Agent -> active Dependabot PR #43
      //    dependabot-ci already ran on SHA1 -> only the cheap gate re-check (review-recheck mode=auto-merge)
      const releasedDep = await releaseDeferredDependabotAfterAgent('tok', {}, doStub, T0 + 2000);
      assert.deepEqual(releasedDep, [43]);
      const parsedRel = parseDispatch({
        action: 'created',
        issue: { number: 43, pull_request: {} },
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: postedComments.at(-1).body },
      });
      assert.equal(parsedRel.ok, true, parsedRel.reason);
      assert.equal(parsedRel.outputs.target, 'review-recheck');
      assert.equal(parsedRel.outputs.mode, 'auto-merge');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('never re-dispatches dependabot-ci on an already-dispatched SHA (#1378 infinite E2E loop)', async () => {
    const { validateReviewPr } = await import('../../tools/harness/resolve-review-pr.mjs');
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, {});
    const doStub = wrapDoStub(doInst);
    const posted = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && u.endsWith('/pulls/45')) return Response.json(validPr({ number: 45, changed_files: 1 }));
      if (method === 'GET' && u.includes('/pulls/45/files')) {
        return Response.json([{ filename: 'app/package-lock.json', status: 'modified' }]);
      }
      if (method === 'POST' && u.includes('/comments')) {
        posted.push(JSON.parse(String(init.body)).body);
        return Response.json({ id: posted.length });
      }
      return Response.json({});
    };
    const parse = (body) =>
      parseDispatch({
        action: 'created',
        issue: { number: 45, pull_request: {} },
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body },
      });
    const cd = FSM_THRESHOLDS.autoMergeRecheckCooldownMs + 1;
    try {
      // Legacy active record without dispatchedSha: release runs dependabot-ci ONCE and persists the SHA.
      await doStub.fetch('https://do/dependabot', {
        method: 'POST',
        body: JSON.stringify({
          prNumber: 45,
          headSha: SHA1,
          state: 'Pending',
          dispatchedSha: null,
          lastRecheckAt: null,
          updatedAt: T0,
        }),
      });
      assert.deepEqual(await releaseDeferredDependabotAfterAgent('tok', {}, doStub, T0), [45]);
      assert.equal(parse(posted.at(-1)).outputs.target, 'dependabot-ci');
      const stored = (await (await doStub.fetch('https://do/dependabot/45')).json()).pr;
      assert.equal(stored.dispatchedSha, SHA1);

      // Every later product merge on the same SHA: gate-only re-check, never another 4x E2E dependabot-ci run.
      for (let i = 1; i <= 3; i++) {
        assert.deepEqual(await releaseDeferredDependabotAfterAgent('tok', {}, doStub, T0 + i * cd), [45]);
        const p = parse(posted.at(-1));
        assert.equal(p.ok, true, p.reason);
        assert.equal(p.outputs.target, 'review-recheck');
        assert.equal(p.outputs.mode, 'auto-merge');
      }
      // Bounded: a second release inside the cooldown window posts nothing.
      const before = posted.length;
      assert.deepEqual(await releaseDeferredDependabotAfterAgent('tok', {}, doStub, T0 + 3 * cd + 1), []);
      assert.equal(posted.length, before);

      // check_suite recheck / MQ dequeue on the same SHA also only re-checks the gate.
      const rc = await processDependabotWebhook('tok', {}, 'dequeued', 45, SHA1, doStub, T0 + 10 * cd);
      assert.equal(rc.dispatch, 'recheck');
      assert.equal(parse(posted.at(-1)).outputs.target, 'review-recheck');
      assert.equal(posted.filter((b) => parse(b).outputs.target === 'dependabot-ci').length, 1);

      // Bounded retry (recovers cancelled/flaky runs): after dependabotCiRetryCooldownMs exactly ONE same-SHA
      // dependabot-ci re-run, then back to gate-only re-checks for the next window.
      const t6h = T0 + FSM_THRESHOLDS.dependabotCiRetryCooldownMs + 1;
      assert.deepEqual(await releaseDeferredDependabotAfterAgent('tok', {}, doStub, t6h), [45]);
      const retry = parse(posted.at(-1));
      assert.equal(retry.outputs.target, 'dependabot-ci');
      assert.equal(retry.outputs.reason, 'dequeued-release-ci-retry');
      assert.deepEqual(await releaseDeferredDependabotAfterAgent('tok', {}, doStub, t6h + cd), [45]);
      assert.equal(parse(posted.at(-1)).outputs.target, 'review-recheck');
      assert.equal(posted.filter((b) => parse(b).outputs.target === 'dependabot-ci').length, 2);

      // review.yml accepts Dependabot ONLY for the gate-only auto-merge re-check, never an LLM review.
      const pr = validPr({ number: 45 });
      const repo = BRIDGE_CONFIG.repoFull;
      assert.equal(validateReviewPr({ pr, repo, expectedSha: SHA1, mode: 'auto-merge' }).mode, 'recheck');
      assert.equal(validateReviewPr({ pr, repo, expectedSha: SHA1, mode: 'review' }).ok, false);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('does not persist dispatchedSha when dispatchWorkflow fails transiently so retry dispatches CI', async () => {
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, {});
    const doStub = wrapDoStub(doInst);

    let failCommentOnce = true;
    let commentPosts = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && u.endsWith('/pulls/44')) {
        return Response.json(validPr({ number: 44, changed_files: 1 }));
      }
      if (method === 'GET' && u.includes('/pulls/44/files')) {
        return Response.json([{ filename: 'app/package.json', status: 'modified' }]);
      }
      if (method === 'POST' && u.includes('/comments')) {
        commentPosts++;
        if (failCommentOnce) {
          failCommentOnce = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        return Response.json({ id: 77 });
      }
      return Response.json({});
    };
    try {
      await assert.rejects(() => processDependabotWebhook('tok', {}, 'run', 44, SHA1, doStub, T0), /502/);
      const storedAfterFail = await (await doStub.fetch('https://do/dependabot/44')).json();
      assert.equal(storedAfterFail.pr, null);

      const retried = await processDependabotWebhook('tok', {}, 'run', 44, SHA1, doStub, T0 + 5000);
      assert.equal(retried.dispatch, 'ci');
      assert.equal(retried.next.dispatchedSha, SHA1);
      assert.equal(commentPosts, 2);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('verify-failure mode skips disarm on superseded-by-newer-run or truncated check-runs, disarms only on verified fatal', async () => {
    const doInst = new BridgeStateDO({ storage: createMockDoStorage() }, {});
    const doStub = wrapDoStub(doInst);
    await doStub.fetch('https://do/dependabot', {
      method: 'POST',
      body: JSON.stringify({
        prNumber: 45,
        headSha: SHA1,
        state: 'Running',
        dispatchedSha: SHA1,
        lastRecheckAt: null,
        updatedAt: T0,
      }),
    });

    const prevFetch = globalThis.fetch;
    try {
      // 0. Late failure on old SHA1 when live PR has already moved to SHA2 -> superseded-head-sha (does NOT disarm!)
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/45')) {
          return Response.json(
            validPr({
              number: 45,
              head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
            }),
          );
        }
        return Response.json({ total_count: 0, check_runs: [] });
      };
      const staleVerify = await processDependabotWebhook('tok', {}, 'verify-failure', 45, SHA1, doStub, T0 + 500);
      assert.equal(staleVerify.reason, 'superseded-head-sha');
      assert.equal(staleVerify.skipPersist, true);
      assert.equal((await (await doStub.fetch('https://do/dependabot/45')).json()).pr.state, 'Running');

      const staleFatalDisarm = await processDependabotWebhook('tok', {}, 'disarm', 45, SHA1, doStub, T0 + 600, {
        fromCheckSuite: true,
      });
      assert.equal(staleFatalDisarm.reason, 'superseded-head-sha');
      assert.equal(staleFatalDisarm.skipPersist, true);
      assert.equal((await (await doStub.fetch('https://do/dependabot/45')).json()).pr.state, 'Running');

      // 1. Newer green check run supersedes cancelled suite -> skipPersist, stays Running
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/pulls/45')) return Response.json(validPr({ number: 45 }));
        return Response.json({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'cancelled',
              started_at: '2026-12-18T00:00:00Z',
            },
            {
              id: 2,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-18T00:01:00Z',
            },
          ],
        });
      };
      const superseded = await processDependabotWebhook('tok', {}, 'verify-failure', 45, SHA1, doStub, T0 + 1000);
      assert.equal(superseded.reason, 'superseded-by-newer-run');
      assert.equal(superseded.skipPersist, true);
      assert.equal((await (await doStub.fetch('https://do/dependabot/45')).json()).pr.state, 'Running');

      // 2. Truncated check-runs lookup fails safe (does NOT disarm)
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/pulls/45')) return Response.json(validPr({ number: 45 }));
        return Response.json({ total_count: 500, check_runs: [] });
      };
      const truncated = await processDependabotWebhook('tok', {}, 'verify-failure', 45, SHA1, doStub, T0 + 2000);
      assert.equal(truncated.reason, 'unverified-check-runs');
      assert.equal(truncated.skipPersist, true);
      assert.equal((await (await doStub.fetch('https://do/dependabot/45')).json()).pr.state, 'Running');

      // 2b. Unexpanded matrix placeholder cancellation is ignored; unstarted non-matrix cancellation IS fatal and disarms
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/pulls/45')) return Response.json(validPr({ number: 45 }));
        return Response.json({
          total_count: 2,
          check_runs: [
            {
              id: 3,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-18T00:01:00Z',
            },
            {
              id: 4,
              name: 'Tier-1 E2E (${{ matrix.shard }})',
              status: 'completed',
              conclusion: 'cancelled',
              started_at: null,
            },
          ],
        });
      };
      const placeholderOnly = await processDependabotWebhook('tok', {}, 'verify-failure', 45, SHA1, doStub, T0 + 2500);
      assert.equal(placeholderOnly.reason, 'superseded-by-newer-run');
      assert.equal((await (await doStub.fetch('https://do/dependabot/45')).json()).pr.state, 'Running');

      // 3. Verified fatal conclusion (including unstarted non-matrix cancelled check) disarms cleanly
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/pulls/45')) return Response.json(validPr({ number: 45 }));
        return Response.json({
          total_count: 2,
          check_runs: [
            {
              id: 5,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-18T00:02:00Z',
            },
            {
              id: 6,
              name: 'Tier-1 Perf Gate',
              status: 'completed',
              conclusion: 'cancelled',
              started_at: null,
            },
          ],
        });
      };
      const fatal = await processDependabotWebhook('tok', {}, 'verify-failure', 45, SHA1, doStub, T0 + 3000);
      assert.equal(fatal.reason, 'disarmed');
      assert.equal((await (await doStub.fetch('https://do/dependabot/45')).json()).pr.state, 'Disarmed');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
