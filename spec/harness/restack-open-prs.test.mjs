// spec/harness/restack-open-prs.test.mjs
// Behavioral tests for tools/harness/restack-open-prs.mjs:
// Verifies multi-page open PR pagination, fail-closed truncation handling, and stacked child PR filtering.
import assert from 'node:assert/strict';
import test from 'node:test';
import { WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import { fetchOpenPrsPaginated, findStackedChildPrs, runRestack } from '../../tools/harness/restack-open-prs.mjs';

const REPO = 'signature-studio/signature-studio';
const BEFORE_SHA = '1'.repeat(40);
const AFTER_SHA = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);
const WORKER_SHORT = WORKER_BOT_LOGIN.replace(/\[bot\]$/i, '');

function makeGqlPr(number, headRefName, baseRefName, overrides = {}) {
  return {
    number,
    isDraft: false,
    headRefName,
    baseRefName,
    headRefOid: HEAD_SHA,
    author: { __typename: 'Bot', login: WORKER_SHORT },
    ...overrides,
  };
}

test('restack-open-prs: paginates across multiple GraphQL pages and retargets child PRs on page 2', () => {
  const calls = [];
  const execGit = () => `${AFTER_SHA}\x1fMerge pull request #100 from signature-studio/agent/issue-10\n`;
  const execGh = (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === `repos/${REPO}/commits/${AFTER_SHA}/pulls`) {
      return JSON.stringify([]);
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      const cursorArg = args.find((a) => a.startsWith('cursor='));
      if (!cursorArg) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: true, endCursor: 'CUR_1' },
                nodes: [makeGqlPr(101, 'agent/issue-11', 'main')],
              },
            },
          },
        });
      }
      return JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                makeGqlPr(202, 'agent/issue-20', 'agent/issue-10'),
                makeGqlPr(203, 'agent/issue-21', 'agent/issue-10', { isDraft: true }),
                makeGqlPr(204, 'agent/issue-22', 'agent/issue-10', {
                  author: { __typename: 'User', login: 'outsider' },
                }),
              ],
            },
          },
        },
      });
    }
    return '{}';
  };

  const res = runRestack({ repo: REPO, beforeSha: BEFORE_SHA, afterSha: AFTER_SHA, execGh, execGit });
  assert.deepEqual(res.retargeted, [{ pr: 202, status: 'retargeted-and-updated' }]);
  assert.ok(calls.some((a) => a.includes('PATCH') && a.includes(`repos/${REPO}/pulls/202`)));
  assert.ok(calls.some((a) => a.includes('PUT') && a.includes(`repos/${REPO}/pulls/202/update-branch`)));
  assert.equal(
    calls.some((a) => a.includes(`repos/${REPO}/pulls/203`) || a.includes(`repos/${REPO}/pulls/204`)),
    false,
  );
});

test('restack-open-prs: fails closed and skips retargeting when pagination cap or missing cursor truncates open PRs', () => {
  const execGit = () => `${AFTER_SHA}\x1fMerge pull request #100 from signature-studio/agent/issue-10\n`;

  // 1. Pagination cap hit (hasNextPage=true on maxPages)
  const capCalls = [];
  const capRes = runRestack({
    repo: REPO,
    beforeSha: BEFORE_SHA,
    afterSha: AFTER_SHA,
    maxPages: 2,
    execGit,
    execGh: (args) => {
      capCalls.push(args);
      if (args[1] === `repos/${REPO}/commits/${AFTER_SHA}/pulls`) return '[]';
      if (args[1] === 'graphql') {
        const hasCursor = args.some((a) => a.startsWith('cursor='));
        return JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: true, endCursor: hasCursor ? 'CUR_2' : 'CUR_1' },
                nodes: [makeGqlPr(hasCursor ? 202 : 201, 'agent/issue-20', 'agent/issue-10')],
              },
            },
          },
        });
      }
      throw new Error(`unexpected mutation on truncated pagination: ${args.join(' ')}`);
    },
  });
  assert.equal(capRes.skipped, 'open-prs-truncated');
  assert.deepEqual(capRes.retargeted, []);
  assert.match(capRes.reason, /pagination-cap-reached/);
  assert.equal(
    capCalls.some((a) => a.includes('PATCH') || a.includes('PUT')),
    false,
  );

  // 2. Missing endCursor when hasNextPage=true
  const missingCursor = fetchOpenPrsPaginated(REPO, {
    execGh: () =>
      JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: true, endCursor: null },
              nodes: [makeGqlPr(301, 'agent/issue-30', 'agent/issue-10')],
            },
          },
        },
      }),
  });
  assert.equal(missingCursor.truncated, true);
  assert.match(missingCursor.truncationReason, /missing-end-cursor/);
});

test('restack-open-prs: findStackedChildPrs fails closed on empty mergedBranches and supports REST & GraphQL shapes', () => {
  assert.deepEqual(findStackedChildPrs([makeGqlPr(1, 'agent/issue-2', 'agent/issue-1')], new Set()), []);
  const restPr = {
    number: 55,
    draft: false,
    user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
    head: { ref: 'agent/issue-55', sha: HEAD_SHA },
    base: { ref: 'agent/issue-54' },
  };
  const found = findStackedChildPrs([restPr], new Set(['agent/issue-54']));
  assert.deepEqual(found, [{ number: 55, headRef: 'agent/issue-55', baseRef: 'agent/issue-54', headSha: HEAD_SHA }]);
});
