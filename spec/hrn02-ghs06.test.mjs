import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare:workers', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare:workers') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    return nextLoad(url, context);
  },
});

const {
  app,
  BRIDGE_CONFIG,
  bridgeRuntime,
  buildCircuitBreakerComment,
  evaluateCircuitBreakerTrip,
  extractFailureSignature,
  inspectIssueComments,
  MAX_CHANGES_REQUESTED,
  MAX_IDENTICAL_FAILURES,
  MAX_SUBSTANTIVE_FAILURES,
  reconcileKillSwitchResume,
  recoverDeadInProgressWorkers,
  sweepUnblocked,
} = await import('../pm-work/project-bridge/src/index.ts');

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'signature-studio/signature-studio';
const B_BOT = 'oc-bridge-for-signature-studio';
const W_BOT = 'oc-worker-for-signature-studio';
const R_BOT = 'oc-pm-for-signature-studio';
const W_USER = { login: BRIDGE_CONFIG.workerBotLogin, type: 'Bot' };
const W_GQL_AUTHOR = { __typename: 'Bot', login: W_BOT };

const { privateKey: testPem } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const gJson = (data) => Response.json({ data });
const gPage = (nodes, hasNextPage = false, endCursor = null) => ({ pageInfo: { hasNextPage, endCursor }, nodes });
const botCmt = (createdAt, login, body) => ({ createdAt, author: { __typename: 'Bot', login }, body });
const userCmt = (createdAt, login, body) => ({ createdAt, author: { __typename: 'User', login }, body });

const mkNode = ({
  number = 1808,
  status = 'In review',
  comments = [],
  blockedBy = [],
  labels = [],
  updatedAt = '2026-12-17T00:00:00Z',
} = {}) => ({
  id: `I_${number}`,
  number,
  state: 'OPEN',
  updatedAt,
  author: { __typename: 'User', login: 'pycabbage' },
  repository: { nameWithOwner: REPO },
  issueType: { name: 'Task' },
  subIssues: { totalCount: 0 },
  blocking: { nodes: [] },
  projectItems: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [
      {
        id: `PVTI_I_${number}`,
        isArchived: false,
        project: { id: BRIDGE_CONFIG.projectId },
        fieldValueByName: { optionId: status ? BRIDGE_CONFIG.statusOptions[status] : null },
      },
    ],
  },
  labels: gPage(labels),
  blockedBy: gPage(blockedBy),
  comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: comments },
});

const signBody = (secret, body) =>
  `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

const mkEnv = (secret = 'hrn02-secret') => ({
  GITHUB_APP_ID: '999999',
  GITHUB_APP_INSTALLATION_ID: '888888',
  GITHUB_APP_PRIVATE_KEY: testPem,
  GITHUB_WEBHOOK_SECRET: secret,
  KILL_SWITCH_KV: { get: async () => 'off' },
});

const sendWebhook = async (event, payload, secret = 'hrn02-secret') => {
  const raw = JSON.stringify(payload);
  const res = await app.request(
    'https://bridge.example/webhook',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': `del-${Math.random().toString(16).slice(2)}`,
        'x-hub-signature-256': signBody(secret, raw),
      },
      body: raw,
    },
    mkEnv(secret),
  );
  return { status: res.status, json: await res.json() };
};

const mkFetch = (calls, handlers = {}) => async (url, init) => {
  const u = String(url);
  const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
  const rest = handlers.rest?.(u, reqBody, init?.method ?? 'GET');
  if (rest !== undefined) return rest;
  if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test' });
  if (u.includes('/pulls?state=open')) return Response.json([]);
  if (u.endsWith('/graphql')) {
    const q = String(reqBody?.query ?? '');
    const gql = handlers.graphql?.(q, reqBody?.variables ?? {});
    if (gql !== undefined) return gql;
    if (q.includes('updateProjectV2ItemFieldValue')) {
      return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: reqBody.variables.item } } });
    }
    if (q.includes('addProjectV2ItemById')) {
      return gJson({ addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } });
    }
  }
  return Response.json({ id: 1 });
};

const postedComments = (calls, issueNumber) =>
  calls
    .filter((c) => c.method === 'POST' && c.url.endsWith(`/issues/${issueNumber}/comments`))
    .map((c) => c.body?.body);

const statusWrites = (calls, issueNumber) =>
  calls
    .filter((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') && c.body?.variables?.item === `PVTI_I_${issueNumber}`)
    .map((c) => c.body.variables.option);

test('HRN-02 / GHS-01: extractFailureSignature normalizes judge/diff diagnostics and ignores boilerplate-only failures', () => {
  assert.equal(MAX_IDENTICAL_FAILURES, 4);
  assert.equal(MAX_SUBSTANTIVE_FAILURES, 15);
  assert.equal(MAX_CHANGES_REQUESTED, 12);

  // Boilerplate-only stage=agent returns empty string so OPENCODE_MODEL_SLOW still runs before substantive cap
  const agentBoilerplate =
    '<!-- harness-v2:attempt:failed tier=primary stage=agent --> Pipeline blocked (worker=failure, open-pr=skipped, diff-review=skipped, tier=primary, stage=agent). Moved to In review; change Status to In progress or comment on this issue to send back. Run: https://github.com/signature-studio/signature-studio/actions/runs/47700784076';
  assert.equal(extractFailureSignature(agentBoilerplate), '');

  // Same judge failure with different timestamps, run URLs, SHAs, hex addresses, and line numbers normalizes identically
  const judgeA = [
    '<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (worker=failure, open-pr=skipped, diff-review=skipped, tier=primary, stage=judge). Moved to In review; change Status to In progress or comment on this issue to send back. Run: https://github.com/signature-studio/signature-studio/actions/runs/111111',
    '',
    '### judge.txt',
    '```text',
    '... (earlier output truncated)',
    'building lift runtime...',
    '2026-12-10T09:21:14Z lift/runtime/ss_imagehlp.c:12:10: error: stdio.h file not found at 0x10ffab12 (abc1234deadbeef, 145.2ms)',
    '```',
  ].join('\n');
  const judgeB = [
    '<!-- harness-v2:attempt:failed tier=slow stage=judge --> Pipeline blocked (worker=failure, open-pr=skipped, diff-review=skipped, tier=slow, stage=judge). Moved to In review; change Status to In progress or comment on this issue to send back. Run: https://github.com/signature-studio/signature-studio/actions/runs/999999',
    '',
    '### judge.txt',
    '```text',
    '2026-12-17T03:16:02Z lift/runtime/ss_imagehlp.c:19:4: error: stdio.h file not found at 0xdeadbeef (fedcba987654321, 912ms)',
    '```',
  ].join('\n');
  const sigA = extractFailureSignature(judgeA);
  const sigB = extractFailureSignature(judgeB);
  assert.ok(sigA.length > 0);
  assert.equal(sigA, sigB);

  // Real #1808 failure signature without explicit error: prefix still extracts cleanly
  const sylenthA =
    '<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/100\n\n### judge.txt\n```text\nno effect plug-in named "Sylenth1"\n```';
  const sylenthB =
    '<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/200\n\n### judge.txt\n```text\nno effect plug-in named "Sylenth1"\n```';
  assert.equal(extractFailureSignature(sylenthA), 'no effect plug-in named "sylenth1"');
  assert.equal(extractFailureSignature(sylenthA), extractFailureSignature(sylenthB));

  // diff-review stage prefers diff-review.md and skips PASS headers
  const diffFail =
    '<!-- harness-v2:attempt:failed tier=primary stage=diff-review --> Pipeline blocked (stage=diff-review). Run: https://github.com/signature-studio/signature-studio/actions/runs/300\n\n### diff-review.md\n```text\nFAIL: no-gating-suppression violation in spec/foo.test.mjs:44\n```';
  assert.match(extractFailureSignature(diffFail), /no-gating-suppression/);

  // Circuit breaker comment must carry the required marker, neutralize mentions/links, and NEVER embed a raw project-bridge:run marker
  const cbText = buildCircuitBreakerComment({
    reason: 'identical-failure',
    count: 4,
    signature: `${sigA} @everyone [link](https://evil.example)`,
  });
  assert.match(cbText, /^<!-- harness-v2:circuit-breaker reason=identical-failure count=4 -->/);
  assert.doesNotMatch(cbText, /<!--\s*project-bridge:run/);
  assert.doesNotMatch(cbText, /@everyone|\[link\]/);
});

test('HRN-02 / GHS-01: identical failure signature preserves L-113 OPENCODE_MODEL_SLOW and trips on consecutive identical failures (with infra ignored & pr-opened breaking streak)', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
  const mkJudgeFail = (runId, diag = 'no effect plug-in named "Sylenth1"', tier = 'primary') =>
    `<!-- harness-v2:attempt:failed tier=${tier} stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/${runId}\n\n### judge.txt\n\`\`\`text\n${diag}\n\`\`\``;
  const infraFail = (runId) =>
    `<!-- harness-v2:attempt:failed tier=primary stage=infra --> Pipeline blocked (stage=infra). Run: https://github.com/signature-studio/signature-studio/actions/runs/${runId}`;

  try {
    // 1. Four consecutive primary-only identical failures -> allows L-113 OPENCODE_MODEL_SLOW single-shot escalation!
    const calls4Primary = [];
    const cmts4Primary = [
      botCmt(minsAgo(120), W_BOT, mkJudgeFail(1)),
      botCmt(minsAgo(119), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(90), W_BOT, mkJudgeFail(2)),
      botCmt(minsAgo(89), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(60), W_BOT, mkJudgeFail(3)),
      botCmt(minsAgo(59), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(5), W_BOT, mkJudgeFail(4)),
    ];
    globalThis.fetch = mkFetch(calls4Primary, {
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 1808, status: 'In review', comments: cmts4Primary }) }) : undefined),
    });
    const res4Primary = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 1808, node_id: 'I_1808', state: 'open' },
      comment: { created_at: minsAgo(5), user: W_USER, body: mkJudgeFail(4) },
    });
    assert.equal(res4Primary.status, 200);
    assert.deepEqual(postedComments(calls4Primary, 1808), [BRIDGE_CONFIG.retryMarker]);

    // 1b. Slow-tier stage=infra or stage=open-pr failure after 4 identical primary failures STILL posts retryMarker (transient retry preserved!)
    for (const [label, stage] of [
      ['slow-infra-after-4-primary', 'infra'],
      ['slow-open-pr-after-4-primary', 'open-pr'],
    ]) {
      const slowTransientBody = `<!-- harness-v2:attempt:failed tier=slow stage=${stage} --> Pipeline blocked (stage=${stage}). Run: https://github.com/signature-studio/signature-studio/actions/runs/401`;
      const callsSlowTransient = [];
      const cmtsSlowTransient = [
        ...cmts4Primary,
        botCmt(minsAgo(4), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(1), W_BOT, slowTransientBody),
      ];
      globalThis.fetch = mkFetch(callsSlowTransient, {
        graphql: (q) =>
          q.includes('node(id: $id)')
            ? gJson({ node: mkNode({ number: 1808, status: 'In review', comments: cmtsSlowTransient }) })
            : undefined,
      });
      const resSlowTransient = await sendWebhook('issue_comment', {
        action: 'created',
        repository: { full_name: REPO },
        sender: W_USER,
        issue: { number: 1808, node_id: 'I_1808', state: 'open' },
        comment: { created_at: minsAgo(1), user: W_USER, body: slowTransientBody },
      });
      assert.equal(resSlowTransient.status, 200, label);
      assert.deepEqual(postedComments(callsSlowTransient, 1808), [BRIDGE_CONFIG.retryMarker], label);
    }

    // 1c. Incoming stage=infra webhook when streak is already at 4 with slowAttemptSeen=true (no marker yet) still retries instead of tripping identical-failure
    const cmts4SlowThenInfra = [
      botCmt(minsAgo(120), W_BOT, mkJudgeFail(1, 'no effect plug-in named "Sylenth1"', 'primary')),
      botCmt(minsAgo(119), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(90), W_BOT, mkJudgeFail(2, 'no effect plug-in named "Sylenth1"', 'primary')),
      botCmt(minsAgo(89), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(60), W_BOT, mkJudgeFail(3, 'no effect plug-in named "Sylenth1"', 'primary')),
      botCmt(minsAgo(59), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(30), W_BOT, mkJudgeFail(4, 'no effect plug-in named "Sylenth1"', 'slow')),
      botCmt(minsAgo(29), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(1), W_BOT, infraFail(402)),
    ];
    const callsInfraAfterSlow = [];
    globalThis.fetch = mkFetch(callsInfraAfterSlow, {
      graphql: (q) =>
        q.includes('node(id: $id)')
          ? gJson({ node: mkNode({ number: 1808, status: 'In review', comments: cmts4SlowThenInfra }) })
          : undefined,
    });
    const resInfraAfterSlow = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 1808, node_id: 'I_1808', state: 'open' },
      comment: { created_at: minsAgo(1), user: W_USER, body: infraFail(402) },
    });
    assert.equal(resInfraAfterSlow.status, 200);
    assert.deepEqual(postedComments(callsInfraAfterSlow, 1808), [BRIDGE_CONFIG.retryMarker]);

    // 2. 4th consecutive identical failure AFTER slow tier ran (with interleaved stage=infra AND GraphQL lag) -> TRIPS at 4!
    const calls4Slow = [];
    const cmts4Lag = [
      botCmt(minsAgo(120), W_BOT, mkJudgeFail(1, 'no effect plug-in named "Sylenth1"', 'primary')),
      botCmt(minsAgo(119), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(90), W_BOT, mkJudgeFail(2, 'no effect plug-in named "Sylenth1"', 'primary')),
      botCmt(minsAgo(89), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(75), W_BOT, infraFail(25)),
      botCmt(minsAgo(74), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(40), W_BOT, mkJudgeFail(3, 'no effect plug-in named "Sylenth1"', 'primary')),
      botCmt(minsAgo(39), B_BOT, BRIDGE_CONFIG.retryMarker),
    ];
    globalThis.fetch = mkFetch(calls4Slow, {
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 1808, status: 'In progress', comments: cmts4Lag }) }) : undefined),
    });
    const res4 = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 1808, node_id: 'I_1808', state: 'open' },
      comment: { created_at: minsAgo(1), user: W_USER, body: mkJudgeFail(4, 'no effect plug-in named "Sylenth1"', 'slow') },
    });
    assert.equal(res4.status, 200);
    const posted4 = postedComments(calls4Slow, 1808);
    assert.equal(posted4.length, 1);
    assert.match(posted4[0], /^<!-- harness-v2:circuit-breaker reason=identical-failure count=4 -->/);
    assert.notEqual(posted4[0], BRIDGE_CONFIG.retryMarker);
    const writes4 = statusWrites(calls4Slow, 1808);
    assert.equal(writes4[writes4.length - 1], BRIDGE_CONFIG.statusOptions.Backlog);

    // 2b. 5th consecutive identical failure (e.g. after 4 primary + 1 slow) -> TRIPS immediately!
    const afterSlow = inspectIssueComments(
      mkNode({
        number: 1808,
        comments: [...cmts4Primary, botCmt(minsAgo(4), B_BOT, BRIDGE_CONFIG.retryMarker), botCmt(minsAgo(1), W_BOT, mkJudgeFail(5, 'no effect plug-in named "Sylenth1"', 'slow'))],
      }),
      nowMs,
    );
    assert.deepEqual(evaluateCircuitBreakerTrip(afterSlow), {
      reason: 'identical-failure',
      count: 5,
      signature: 'no effect plug-in named "sylenth1"',
    });

    // 3. attempt:pr-opened breaks consecutive identical failure streak -> 3 + pr-opened + 1 does NOT trip
    const brokeStreak = inspectIssueComments(
      mkNode({
        number: 1808,
        comments: [
          botCmt(minsAgo(90), W_BOT, mkJudgeFail(1)),
          botCmt(minsAgo(70), W_BOT, mkJudgeFail(2)),
          botCmt(minsAgo(50), W_BOT, mkJudgeFail(3)),
          botCmt(minsAgo(30), W_BOT, '<!-- harness-v2:attempt:pr-opened tier=slow --> PR'),
          botCmt(minsAgo(10), W_BOT, mkJudgeFail(4)),
        ],
      }),
      nowMs,
    );
    assert.equal(brokeStreak.consecutiveFailureCount, 1);
    assert.equal(evaluateCircuitBreakerTrip(brokeStreak), null);

    // 4. Duplicate attempt:failed after breaker comment is already posted -> deduped (0 new comments, skips In review)
    const callsDup = [];
    const cmtsAlreadyTripped = [
      ...cmts4Lag,
      botCmt(minsAgo(5), W_BOT, mkJudgeFail(4, 'no effect plug-in named "Sylenth1"', 'slow')),
      botCmt(minsAgo(4), B_BOT, buildCircuitBreakerComment({ reason: 'identical-failure', count: 4, signature: 'no effect plug-in named "sylenth1"' })),
    ];
    globalThis.fetch = mkFetch(callsDup, {
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 1808, status: 'Backlog', comments: cmtsAlreadyTripped }) }) : undefined),
    });
    const resDup = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 1808, node_id: 'I_1808', state: 'open' },
      comment: { created_at: minsAgo(1), user: W_USER, body: mkJudgeFail(5) },
    });
    assert.equal(resDup.status, 200);
    assert.deepEqual(postedComments(callsDup, 1808), []);
    assert.deepEqual(statusWrites(callsDup, 1808), []);
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('HRN-02 / GHS-01: total substantive failure cap (15) excludes infra, open-pr & merge-conflict failures and halts at 15', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
  const distinctFail = (i) =>
    `<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/${i}\n\n### judge.txt\n\`\`\`text\nerror TS${2000 + i}: distinct failure ${i}\n\`\`\``;

  try {
    // Build 13 distinct substantive failures + 4 infra failures + 4 merge-conflict failures + 14th substantive failure -> still < 15 -> retries cleanly!
    const cmtsExact14 = [];
    for (let i = 1; i <= 13; i++) {
      cmtsExact14.push(botCmt(minsAgo(500 - i * 20), W_BOT, distinctFail(i)));
      cmtsExact14.push(botCmt(minsAgo(499 - i * 20), B_BOT, BRIDGE_CONFIG.retryMarker));
    }
    for (let j = 1; j <= 4; j++) {
      cmtsExact14.push(botCmt(minsAgo(200 - j * 10), W_BOT, `<!-- harness-v2:attempt:failed tier=primary stage=infra --> infra ${j}`));
      cmtsExact14.push(botCmt(minsAgo(199 - j * 10), B_BOT, BRIDGE_CONFIG.retryMarker));
    }
    for (let p = 1; p <= 16; p++) {
      cmtsExact14.push(
        botCmt(
          minsAgo(160 - p * 2),
          W_BOT,
          `<!-- harness-v2:attempt:failed tier=primary stage=open-pr --> Pipeline blocked (stage=open-pr).\n\n### judge.txt\n\`\`\`text\nerror: failed to push ref\n\`\`\``,
        ),
      );
      cmtsExact14.push(botCmt(minsAgo(159 - p * 2), B_BOT, BRIDGE_CONFIG.retryMarker));
    }
    for (let k = 1; k <= 4; k++) {
      cmtsExact14.push(botCmt(minsAgo(120 - k * 10), B_BOT, BRIDGE_CONFIG.mergeConflictMarker));
      cmtsExact14.push(botCmt(minsAgo(119 - k * 10), W_BOT, `${BRIDGE_CONFIG.startedMarker} tier=primary`));
      cmtsExact14.push(botCmt(minsAgo(118 - k * 10), W_BOT, `<!-- harness-v2:attempt:failed tier=primary stage=agent --> merge conflict ${k}`));
    }
    cmtsExact14.push(botCmt(minsAgo(30), B_BOT, BRIDGE_CONFIG.retryMarker));
    cmtsExact14.push(botCmt(minsAgo(20), W_BOT, distinctFail(14)));
    const insp14 = inspectIssueComments(mkNode({ number: 1829, comments: cmtsExact14 }), nowMs);
    assert.equal(insp14.substantiveFailureCount, 14);
    assert.equal(evaluateCircuitBreakerTrip(insp14), null);

    // 14th failure still posts retryMarker
    const calls14 = [];
    globalThis.fetch = mkFetch(calls14, {
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 1829, status: 'In review', comments: cmtsExact14 }) }) : undefined),
    });
    const res14 = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 1829, node_id: 'I_1829', state: 'open' },
      comment: { created_at: minsAgo(20), user: W_USER, body: distinctFail(14) },
    });
    assert.equal(res14.status, 200);
    assert.deepEqual(postedComments(calls14, 1829), [BRIDGE_CONFIG.retryMarker]);

    // 15th substantive failure TRIPS max-failures cap!
    const calls15 = [];
    const cmts15 = [
      ...cmtsExact14,
      botCmt(minsAgo(15), B_BOT, BRIDGE_CONFIG.retryMarker),
      botCmt(minsAgo(2), W_BOT, distinctFail(15)),
    ];
    globalThis.fetch = mkFetch(calls15, {
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 1829, status: 'In progress', comments: cmts15 }) }) : undefined),
    });
    const res15 = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 1829, node_id: 'I_1829', state: 'open' },
      comment: { created_at: minsAgo(2), user: W_USER, body: distinctFail(15) },
    });
    assert.equal(res15.status, 200);
    const posted15 = postedComments(calls15, 1829);
    assert.equal(posted15.length, 1);
    assert.match(posted15[0], /^<!-- harness-v2:circuit-breaker reason=max-failures count=15 -->/);
    assert.equal(statusWrites(calls15, 1829).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('HRN-02 / GHS-02: CHANGES_REQUESTED cap (12) trips on llm-review sendback AND CI failure recovery', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
  const shaForRound = (n) => `${n.toString(16).padStart(2, '0')}${'c'.repeat(38)}`;
  const headSha11 = shaForRound(11);
  const headSha12 = shaForRound(12);
  const mkReview = (n, sha = shaForRound(n)) =>
    `${BRIDGE_CONFIG.llmReviewMarker} Automated LLM Code Review requested changes on PR #1722 (${sha.slice(0, 12)}): round ${n}`;
  const openPrFor = (sha) => ({
    number: 1722,
    state: 'open',
    draft: false,
    user: W_USER,
    head: { ref: 'agent/issue-1599', sha, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
  });

  try {
    // 11 distinct CHANGES_REQUESTED + duplicate rerun on same head SHA -> still 11 (< 12) -> sends back cleanly
    const cmts11 = [];
    for (let i = 1; i <= 11; i++) {
      cmts11.push(botCmt(minsAgo(400 - i * 20), R_BOT, mkReview(i)));
      if (i === 5) cmts11.push(botCmt(minsAgo(399 - i * 20), R_BOT, mkReview(i)));
      if (i < 11) {
        cmts11.push(botCmt(minsAgo(398 - i * 20), B_BOT, BRIDGE_CONFIG.llmSendbackMarker));
        cmts11.push(botCmt(minsAgo(390 - i * 20), W_BOT, '<!-- harness-v2:attempt:pr-opened tier=primary --> PR'));
      }
    }
    const calls11 = [];
    globalThis.fetch = mkFetch(calls11, {
      rest: (u) => (u.endsWith('/pulls/1722') ? Response.json(openPrFor(headSha11)) : undefined),
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 1599, status: 'In review', comments: cmts11 }) }) : undefined),
    });
    const res11 = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: { login: BRIDGE_CONFIG.reviewBotLogin, type: 'Bot' },
      issue: { number: 1599, node_id: 'I_1599', state: 'open' },
      comment: { created_at: minsAgo(180), user: { login: BRIDGE_CONFIG.reviewBotLogin, type: 'Bot' }, body: mkReview(11) },
    });
    assert.equal(res11.status, 200);
    assert.deepEqual(postedComments(calls11, 1599), [BRIDGE_CONFIG.llmSendbackMarker]);

    // 12th distinct CHANGES_REQUESTED -> TRIPS max-changes-requested!
    const cmts12 = [
      ...cmts11,
      botCmt(minsAgo(30), B_BOT, BRIDGE_CONFIG.llmSendbackMarker),
      botCmt(minsAgo(15), W_BOT, '<!-- harness-v2:attempt:pr-opened tier=primary --> PR'),
      botCmt(minsAgo(2), R_BOT, mkReview(12)),
    ];
    const calls12 = [];
    globalThis.fetch = mkFetch(calls12, {
      rest: (u) => (u.endsWith('/pulls/1722') ? Response.json(openPrFor(headSha12)) : undefined),
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 1599, status: 'In review', comments: cmts12 }) }) : undefined),
    });
    const res12 = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: { login: BRIDGE_CONFIG.reviewBotLogin, type: 'Bot' },
      issue: { number: 1599, node_id: 'I_1599', state: 'open' },
      comment: { created_at: minsAgo(2), user: { login: BRIDGE_CONFIG.reviewBotLogin, type: 'Bot' }, body: mkReview(12) },
    });
    assert.equal(res12.status, 200);
    const posted12 = postedComments(calls12, 1599);
    assert.equal(posted12.length, 1);
    assert.match(posted12[0], /^<!-- harness-v2:circuit-breaker reason=max-changes-requested count=12 -->/);
    assert.equal(statusWrites(calls12, 1599).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);

    // check_suite:completed CI failure on issue already at 12 CHANGES_REQUESTED -> TRIPS instead of posting ci-failure!
    const ciSha = 'd'.repeat(40);
    const ciPr = openPrFor(ciSha);
    const callsCi = [];
    globalThis.fetch = mkFetch(callsCi, {
      rest: (u) => {
        if (u.includes(`/commits/${ciSha}/pulls`)) return Response.json([ciPr]);
        if (u.includes('/check-suites/555/check-runs')) {
          return Response.json({ check_runs: [{ id: 1, name: 'Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } }] });
        }
      },
      graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkNode({ number: 1599, status: 'In review', comments: cmts12 }) } }) : undefined),
    });
    const resCi = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: {
        id: 555,
        head_branch: 'agent/issue-1599',
        head_sha: ciSha,
        conclusion: 'failure',
        app: { slug: 'github-actions' },
        pull_requests: [{ number: 1722 }],
      },
    });
    assert.equal(resCi.status, 200);
    const postedCi = postedComments(callsCi, 1599);
    assert.equal(postedCi.length, 1);
    assert.match(postedCi[0], /^<!-- harness-v2:circuit-breaker reason=max-changes-requested count=12 -->/);
    assert.equal(statusWrites(callsCi, 1599).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('HRN-02: sweepUnblocked, reconcileKillSwitchResume, and recoverDeadInProgressWorkers SKIP halted issues; reset boundaries resume cleanly', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
  const cbCmt = (m) =>
    botCmt(minsAgo(m), B_BOT, buildCircuitBreakerComment({ reason: 'max-failures', count: 15 }));

  try {
    // Untrusted users, unknown bots, and incidental worker/review/bridge quotes CANNOT reset circuit breaker
    const spoofReset = inspectIssueComments(
      mkNode({
        number: 2500,
        status: 'Backlog',
        comments: [
          cbCmt(60),
          userCmt(minsAgo(30), 'external-user', `${BRIDGE_CONFIG.resetCircuitBreakerMarker} please run`),
          botCmt(minsAgo(25), 'untrusted-bot', BRIDGE_CONFIG.resetCircuitBreakerMarker),
          botCmt(minsAgo(20), W_BOT, `<!-- harness-v2:attempt:failed tier=primary stage=judge --> diff quotes ${BRIDGE_CONFIG.resetCircuitBreakerMarker}`),
          botCmt(minsAgo(18), W_BOT, BRIDGE_CONFIG.resetCircuitBreakerMarker),
          botCmt(minsAgo(15), R_BOT, `Review mentions ${BRIDGE_CONFIG.resetCircuitBreakerMarker}`),
          botCmt(minsAgo(10), B_BOT, `Note quoting ${BRIDGE_CONFIG.resetCircuitBreakerMarker}`),
        ],
      }),
      nowMs,
    );
    assert.equal(spoofReset.circuitBreakerActive, true);

    // 1. sweepUnblocked skips halted Backlog/Ready issues (including spoof-reset) while launching healthy reset issues
    const haltedBacklog = mkNode({
      number: 2501,
      status: 'Backlog',
      comments: [cbCmt(60), userCmt(minsAgo(30), 'external-user', BRIDGE_CONFIG.resetCircuitBreakerMarker)],
    });
    const resetByUnblocked = mkNode({
      number: 2502,
      status: 'Backlog',
      comments: [cbCmt(200), botCmt(minsAgo(150), B_BOT, BRIDGE_CONFIG.unblockedRetryMarker), botCmt(minsAgo(140), W_BOT, '<!-- harness-v2:attempt:failed tier=primary stage=judge --> fail 1')],
    });
    const resetByMarker = mkNode({
      number: 2503,
      status: 'Backlog',
      comments: [cbCmt(120), botCmt(minsAgo(60), B_BOT, BRIDGE_CONFIG.resetCircuitBreakerMarker)],
    });
    const resetByHuman = mkNode({
      number: 2504,
      status: 'Backlog',
      comments: [cbCmt(120), userCmt(minsAgo(10), 'pycabbage', 'Fixed upstream dependency, please retry')],
    });
    const byId = new Map([haltedBacklog, resetByUnblocked, resetByMarker, resetByHuman].map((n) => [n.id, n]));
    const sweepCalls = [];
    globalThis.fetch = mkFetch(sweepCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([...byId.values()]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
        if (q.includes('updateProjectV2ItemFieldValue')) {
          const id = String(v.item).replace(/^PVTI_/, '');
          const nd = byId.get(id);
          if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
          return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
        }
        if (q.includes('node(id: $id)')) return gJson({ node: byId.get(v.id) ?? null });
      },
    });
    const sweepRes = await sweepUnblocked('ghs_test', { nowMs });
    assert.deepEqual(sweepRes.triggered, [2502, 2503, 2504]);
    assert.deepEqual(postedComments(sweepCalls, 2501), []);

    // 1b. sweepUnblocked materializes unmarked trip-evaluable Ready issue (e.g. attempt:failed during kill-switch ON) into Backlog + marker
    const sweepUnmarkedFails = [];
    for (let i = 1; i <= 15; i++) {
      sweepUnmarkedFails.push(
        botCmt(
          minsAgo(500 - i * 15),
          W_BOT,
          `<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/${i}\n\n### judge.txt\n\`\`\`text\nerror TS${5000 + i}: distinct error ${i}\n\`\`\``,
        ),
      );
    }
    const sweepReadyTripped = mkNode({
      number: 2505,
      status: 'Ready',
      comments: sweepUnmarkedFails,
    });
    const sweepTripCalls = [];
    globalThis.fetch = mkFetch(sweepTripCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([sweepReadyTripped]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => (id === sweepReadyTripped.id ? sweepReadyTripped : null)) });
        if (q.includes('node(id: $id)')) return gJson({ node: v.id === sweepReadyTripped.id ? sweepReadyTripped : null });
      },
    });
    const sweepTripRes = await sweepUnblocked('ghs_test', { nowMs });
    assert.deepEqual(sweepTripRes.triggered, []);
    assert.deepEqual(sweepTripRes.circuitBreakerHalted, [2505]);
    assert.equal(statusWrites(sweepTripCalls, 2505).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
    const sweepTripPosted = postedComments(sweepTripCalls, 2505);
    assert.equal(sweepTripPosted.length, 1);
    assert.match(sweepTripPosted[0], /^<!-- harness-v2:circuit-breaker reason=max-failures count=15 -->/);

    // 2. reconcileKillSwitchResume skips halted Backlog issue #2510, repairs halted In review #2511 to Backlog (deduped), and materializes unmarked trip-evaluable Ready #2512 + In review #2513!
    const haltedBacklogResume = mkNode({
      number: 2510,
      status: 'Backlog',
      comments: [botCmt(minsAgo(90), W_BOT, '<!-- harness-v2:attempt:failed tier=primary stage=judge --> fail'), cbCmt(80)],
    });
    const haltedInReviewResume = mkNode({
      number: 2511,
      status: 'In review',
      comments: [botCmt(minsAgo(90), W_BOT, '<!-- harness-v2:attempt:failed tier=primary stage=judge --> fail'), cbCmt(80)],
    });
    const unmarkedReadyResume = mkNode({
      number: 2512,
      status: 'Ready',
      comments: sweepUnmarkedFails,
    });
    const unmarkedInReviewResume = mkNode({
      number: 2513,
      status: 'In review',
      comments: sweepUnmarkedFails,
    });
    const resumeMap = new Map(
      [haltedBacklogResume, haltedInReviewResume, unmarkedReadyResume, unmarkedInReviewResume].map((n) => [n.id, n]),
    );
    const resumeCalls = [];
    globalThis.fetch = mkFetch(resumeCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([...resumeMap.values()]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => resumeMap.get(id) ?? null) });
      },
    });
    const resumeRes = await reconcileKillSwitchResume('ghs_test', nowMs);
    assert.deepEqual(resumeRes.triggered, []);
    assert.deepEqual(postedComments(resumeCalls, 2510), []);
    assert.deepEqual(statusWrites(resumeCalls, 2510), []);
    assert.deepEqual(postedComments(resumeCalls, 2511), []);
    assert.equal(statusWrites(resumeCalls, 2511).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
    for (const num of [2512, 2513]) {
      assert.equal(statusWrites(resumeCalls, num).at(-1), BRIDGE_CONFIG.statusOptions.Backlog, `issue ${num}`);
      const posted = postedComments(resumeCalls, num);
      assert.equal(posted.length, 1, `issue ${num}`);
      assert.match(posted[0], /^<!-- harness-v2:circuit-breaker reason=max-failures count=15 -->/, `issue ${num}`);
    }

    // 3. recoverDeadInProgressWorkers (stale task recovery) skips halted In progress & Ready issues
    const haltedInProg = mkNode({
      number: 2520,
      status: 'In progress',
      updatedAt: minsAgo(300),
      comments: [botCmt(minsAgo(240), W_BOT, `${BRIDGE_CONFIG.startedMarker} run`), cbCmt(230)],
    });
    const haltedReady = mkNode({
      number: 2521,
      status: 'Ready',
      updatedAt: minsAgo(300),
      comments: [botCmt(minsAgo(240), B_BOT, BRIDGE_CONFIG.runMarker), cbCmt(230)],
    });
    const staleMap = new Map([haltedInProg, haltedReady].map((n) => [n.id, n]));
    const deadCalls = [];
    globalThis.fetch = mkFetch(deadCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([...staleMap.values()]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => staleMap.get(id) ?? null) });
      },
    });
    const deadRes = await recoverDeadInProgressWorkers('ghs_test', nowMs);
    assert.deepEqual(deadRes.recovered, []);
    assert.deepEqual(postedComments(deadCalls, 2520), []);
    assert.deepEqual(postedComments(deadCalls, 2521), []);

    // 3b. Slow-tier start marker after 4 identical primary failures does NOT set slowAttemptSeen -> >180m dead slow worker is STILL recovered by L-130 recoverDeadInProgressWorkers!
    const mkPrimaryIdentical = (runId) =>
      `<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/${runId}\n\n### judge.txt\n\`\`\`text\nno effect plug-in named "Sylenth1"\n\`\`\``;
    const deadSlowWorker = mkNode({
      number: 2522,
      status: 'In progress',
      updatedAt: minsAgo(240),
      comments: [
        botCmt(minsAgo(360), W_BOT, mkPrimaryIdentical(1)),
        botCmt(minsAgo(359), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(330), W_BOT, mkPrimaryIdentical(2)),
        botCmt(minsAgo(329), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(300), W_BOT, mkPrimaryIdentical(3)),
        botCmt(minsAgo(299), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(270), W_BOT, mkPrimaryIdentical(4)),
        botCmt(minsAgo(269), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(240), W_BOT, `${BRIDGE_CONFIG.startedMarker} Worker started (attempt 5, tier slow)`),
      ],
    });
    const deadSlowInspected = inspectIssueComments(deadSlowWorker, nowMs);
    assert.equal(deadSlowInspected.slowAttemptSeen, false);
    assert.equal(evaluateCircuitBreakerTrip(deadSlowInspected), null);
    const deadSlowCalls = [];
    globalThis.fetch = mkFetch(deadSlowCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([deadSlowWorker]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => (id === deadSlowWorker.id ? deadSlowWorker : null)) });
        if (q.includes('node(id: $id)')) return gJson({ node: v.id === deadSlowWorker.id ? deadSlowWorker : null });
      },
    });
    const deadSlowRes = await recoverDeadInProgressWorkers('ghs_test', nowMs);
    assert.deepEqual(deadSlowRes.recovered, [2522]);
    assert.deepEqual(postedComments(deadSlowCalls, 2522), [BRIDGE_CONFIG.deadWorkerRecoveryMarker]);

    // 3c. >180m In progress leaf with 5 identical slow failures and lost webhook (no breaker marker yet) -> materializes circuit-breaker + Backlog instead of silent skip or recovery!
    const mkSlowIdentical = (runId) =>
      `<!-- harness-v2:attempt:failed tier=slow stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/${runId}\n\n### judge.txt\n\`\`\`text\nno effect plug-in named "Sylenth1"\n\`\`\``;
    const lostWebhookTripped = mkNode({
      number: 2523,
      status: 'In progress',
      updatedAt: minsAgo(240),
      comments: [
        botCmt(minsAgo(390), W_BOT, mkPrimaryIdentical(1)),
        botCmt(minsAgo(389), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(360), W_BOT, mkPrimaryIdentical(2)),
        botCmt(minsAgo(359), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(330), W_BOT, mkPrimaryIdentical(3)),
        botCmt(minsAgo(329), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(300), W_BOT, mkPrimaryIdentical(4)),
        botCmt(minsAgo(299), B_BOT, BRIDGE_CONFIG.retryMarker),
        botCmt(minsAgo(240), W_BOT, mkSlowIdentical(5)),
      ],
    });
    const lostWebhookCalls = [];
    globalThis.fetch = mkFetch(lostWebhookCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([lostWebhookTripped]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => (id === lostWebhookTripped.id ? lostWebhookTripped : null)) });
        if (q.includes('node(id: $id)')) return gJson({ node: v.id === lostWebhookTripped.id ? lostWebhookTripped : null });
      },
    });
    const lostWebhookRes = await recoverDeadInProgressWorkers('ghs_test', nowMs);
    assert.deepEqual(lostWebhookRes.recovered, []);
    assert.equal(lostWebhookRes.actions.length, 1);
    assert.equal(lostWebhookRes.actions[0].reason, 'circuit-breaker');
    assert.equal(lostWebhookRes.actions[0].status, 'Backlog');
    const lostWebhookPosted = postedComments(lostWebhookCalls, 2523);
    assert.equal(lostWebhookPosted.length, 1);
    assert.match(lostWebhookPosted[0], /^<!-- harness-v2:circuit-breaker reason=identical-failure count=5 -->/);
    assert.equal(statusWrites(lostWebhookCalls, 2523).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);

    // 3d. >180m Ready leaf with 15 substantive failures and no breaker marker yet -> materializes circuit-breaker + Backlog instead of dead-worker-recovery!
    const staleReadyFails = [];
    for (let i = 1; i <= 15; i++) {
      staleReadyFails.push(
        botCmt(
          minsAgo(600 - i * 15),
          W_BOT,
          `<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/${i}\n\n### judge.txt\n\`\`\`text\nerror TS${4000 + i}: distinct error ${i}\n\`\`\``,
        ),
      );
    }
    staleReadyFails.push(botCmt(minsAgo(240), B_BOT, BRIDGE_CONFIG.runMarker));
    const staleReadyTripped = mkNode({
      number: 2524,
      status: 'Ready',
      updatedAt: minsAgo(240),
      comments: staleReadyFails,
    });
    const staleReadyCalls = [];
    globalThis.fetch = mkFetch(staleReadyCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([staleReadyTripped]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => (id === staleReadyTripped.id ? staleReadyTripped : null)) });
        if (q.includes('node(id: $id)')) return gJson({ node: v.id === staleReadyTripped.id ? staleReadyTripped : null });
      },
    });
    const staleReadyRes = await recoverDeadInProgressWorkers('ghs_test', nowMs);
    assert.deepEqual(staleReadyRes.recovered, []);
    assert.equal(staleReadyRes.actions.length, 1);
    assert.equal(staleReadyRes.actions[0].reason, 'circuit-breaker');
    const staleReadyPosted = postedComments(staleReadyCalls, 2524);
    assert.equal(staleReadyPosted.length, 1);
    assert.match(staleReadyPosted[0], /^<!-- harness-v2:circuit-breaker reason=max-failures count=15 -->/);
    assert.equal(statusWrites(staleReadyCalls, 2524).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);

    // 4. Trusted operator comment on halted Backlog issue immediately sends back & resets breaker (both GraphQL-lag and indexed cases)
    for (const [label, cmts] of [
      ['lag-before-human-comment', [cbCmt(60)]],
      ['indexed-with-human-comment', [cbCmt(60), userCmt(minsAgo(1), 'pycabbage', 'Try again now')]],
    ]) {
      const humanCalls = [];
      globalThis.fetch = mkFetch(humanCalls, {
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 2530, status: 'Backlog', comments: cmts }) }) : undefined),
      });
      const humanRes = await sendWebhook('issue_comment', {
        action: 'created',
        repository: { full_name: REPO },
        sender: { login: 'pycabbage', type: 'User' },
        issue: { number: 2530, node_id: 'I_2530', state: 'open' },
        comment: { created_at: minsAgo(1), user: { login: 'pycabbage', type: 'User' }, body: 'Try again now' },
      });
      assert.equal(humanRes.status, 200, label);
      assert.deepEqual(postedComments(humanCalls, 2530), [BRIDGE_CONFIG.sendbackMarker], label);
      assert.equal(statusWrites(humanCalls, 2530).at(-1), BRIDGE_CONFIG.statusOptions['In progress'], label);
    }

    // 5. Prerequisite close (unblock-ready) on a circuit-broken dependent posts unblockedRetryMarker to reset breaker cleanly
    const unblockCalls = [];
    const haltedDependent = mkNode({
      number: 2540,
      status: 'Backlog',
      blockedBy: [{ state: 'CLOSED' }],
      comments: [cbCmt(60)],
    });
    globalThis.fetch = mkFetch(unblockCalls, {
      rest: (u) => {
        if (u.endsWith('/issues/2541')) return Response.json({ number: 2541, state: 'closed' });
        if (u.includes('/blocking')) return Response.json([{ number: 2540, node_id: 'I_2540', state: 'open' }]);
      },
      graphql: (q, v) => {
        if (q.includes('node(id: $id)')) return gJson({ node: v.id === 'I_2540' ? haltedDependent : null });
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
      },
    });
    const unblockRes = await sendWebhook('issues', {
      action: 'closed',
      repository: { full_name: REPO },
      issue: { number: 2541, node_id: 'I_2541', state: 'closed' },
    });
    assert.equal(unblockRes.status, 200);
    assert.deepEqual(postedComments(unblockCalls, 2540), [BRIDGE_CONFIG.unblockedRetryMarker]);

    // 6. Operator Ready transition on halted issue routes through tripCircuitBreaker (returns Status to Backlog, dedupes marker); unmarked trip on Ready posts marker + moves to Backlog; reopened Backlog halted issue stays Backlog with 0 comments
    const readyCalls = [];
    globalThis.fetch = mkFetch(readyCalls, {
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 2550, status: 'Ready', comments: [cbCmt(60)] }) }) : undefined),
    });
    const readyRes = await sendWebhook('projects_v2_item', {
      action: 'edited',
      repository: { full_name: REPO },
      sender: { login: 'pycabbage', type: 'User' },
      projects_v2_item: { project_node_id: BRIDGE_CONFIG.projectId, content_type: 'Issue', content_node_id: 'I_2550', archived_at: null },
      changes: { field_value: { field_node_id: BRIDGE_CONFIG.statusFieldId, from: { id: BRIDGE_CONFIG.statusOptions.Backlog }, to: { id: BRIDGE_CONFIG.statusOptions.Ready } } },
    });
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.json.results[0].actions[0].circuitBreaker, true);
    assert.equal(readyRes.json.results[0].actions[0].status, 'Backlog');
    assert.equal(readyRes.json.results[0].actions[0].deduped, true);
    assert.equal(statusWrites(readyCalls, 2550).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
    assert.deepEqual(postedComments(readyCalls, 2550), []);

    const reopenCalls = [];
    globalThis.fetch = mkFetch(reopenCalls, {
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNode({ number: 2551, status: 'Backlog', comments: [cbCmt(60)] }) }) : undefined),
    });
    const reopenRes = await sendWebhook('issues', {
      action: 'reopened',
      repository: { full_name: REPO },
      sender: { login: 'pycabbage', type: 'User' },
      issue: { number: 2551, node_id: 'I_2551', state: 'open', type: { name: 'Task' }, user: { login: 'pycabbage', type: 'User' } },
    });
    assert.equal(reopenRes.status, 200);
    assert.equal(reopenRes.json.results[0].actions[0].circuitBreaker, true);
    assert.equal(reopenRes.json.results[0].actions[0].status, 'Backlog');
    assert.equal(reopenRes.json.results[0].actions[0].deduped, true);
    assert.deepEqual(postedComments(reopenCalls, 2551), []);

    // 7. Threshold-exceeding In review issue WITHOUT a breaker marker materializes circuit-breaker + Backlog on restack-conflict, dequeued merge-conflict, and flush merge-conflict (zero silent dead ends)
    const fifteenFailsNoMarker = [];
    for (let i = 1; i <= 15; i++) {
      fifteenFailsNoMarker.push(
        botCmt(
          minsAgo(400 - i * 15),
          W_BOT,
          `<!-- harness-v2:attempt:failed tier=primary stage=judge --> Pipeline blocked (stage=judge). Run: https://github.com/signature-studio/signature-studio/actions/runs/${i}\n\n### judge.txt\n\`\`\`text\nerror TS${3000 + i}: distinct error ${i}\n\`\`\``,
        ),
      );
    }
    const dirtyPr = {
      number: 2553,
      state: 'open',
      merged: false,
      draft: false,
      mergeable: false,
      mergeable_state: 'dirty',
      user: W_USER,
      head: { ref: 'agent/issue-2552', sha: 'e'.repeat(40), repo: { full_name: REPO } },
      base: { ref: 'main', repo: { full_name: REPO } },
    };
    const restackCalls = [];
    globalThis.fetch = mkFetch(restackCalls, {
      rest: (u) => (u.endsWith('/pulls/2553') ? Response.json(dirtyPr) : undefined),
      graphql: (q) =>
        q.includes('node(id: $id)')
          ? gJson({ node: mkNode({ number: 2552, status: 'In review', comments: fifteenFailsNoMarker }) })
          : undefined,
    });
    const restackRes = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 2552, node_id: 'I_2552', state: 'open' },
      comment: { created_at: minsAgo(1), user: W_USER, body: '<!-- harness-v2:restack-conflict pr=#2553 --> conflict' },
    });
    assert.equal(restackRes.status, 200);
    assert.equal(restackRes.json.results[0].actions[0].circuitBreaker, true);
    assert.equal(restackRes.json.results[0].actions[0].status, 'Backlog');
    assert.equal(statusWrites(restackCalls, 2552).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
    const restackPosted = postedComments(restackCalls, 2552);
    assert.equal(restackPosted.length, 1);
    assert.match(restackPosted[0], /^<!-- harness-v2:circuit-breaker reason=max-failures count=15 -->/);

    const dequeuedCalls = [];
    globalThis.fetch = mkFetch(dequeuedCalls, {
      rest: (u) => (u.endsWith('/pulls/2553') ? Response.json(dirtyPr) : undefined),
      graphql: (q) =>
        q.includes('issue(number: $number)')
          ? gJson({ repository: { issue: mkNode({ number: 2552, status: 'In review', comments: fifteenFailsNoMarker }) } })
          : undefined,
    });
    const dequeuedRes = await sendWebhook('pull_request', {
      action: 'dequeued',
      reason: 'MERGE_CONFLICT',
      repository: { full_name: REPO },
      sender: { login: 'github-merge-queue[bot]', type: 'Bot' },
      pull_request: dirtyPr,
    });
    assert.equal(dequeuedRes.status, 200);
    assert.equal(dequeuedRes.json.results[0].actions[0].circuitBreaker, true);
    assert.equal(dequeuedRes.json.results[0].actions[0].status, 'Backlog');
    assert.equal(statusWrites(dequeuedCalls, 2552).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
    const dequeuedPosted = postedComments(dequeuedCalls, 2552);
    assert.equal(dequeuedPosted.length, 1);
    assert.match(dequeuedPosted[0], /^<!-- harness-v2:circuit-breaker reason=max-failures count=15 -->/);

    // 7b. flush-pending-llm-sendback hitting dirty PR on unmarked tripped issue also materializes circuit-breaker + Backlog
    const flushDirtyCalls = [];
    globalThis.fetch = mkFetch(flushDirtyCalls, {
      rest: (u) => {
        if (u.includes('/pulls?state=open')) return Response.json([dirtyPr]);
        if (u.endsWith('/pulls/2553')) return Response.json(dirtyPr);
      },
      graphql: (q) =>
        q.includes('node(id: $id)')
          ? gJson({ node: mkNode({ number: 2552, status: 'In review', comments: fifteenFailsNoMarker }) })
          : undefined,
    });
    const flushDirtyRes = await sendWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: REPO },
      sender: W_USER,
      issue: { number: 2552, node_id: 'I_2552', state: 'open' },
      comment: { created_at: minsAgo(1), user: W_USER, body: '<!-- harness-v2:attempt:pr-opened tier=primary --> PR #2553' },
    });
    assert.equal(flushDirtyRes.status, 200);
    const flushAction = flushDirtyRes.json.results[0].actions.find((a) => a.kind === 'flush-pending-llm-sendback');
    assert.equal(flushAction.circuitBreaker, true);
    assert.equal(flushAction.status, 'Backlog');
    assert.equal(statusWrites(flushDirtyCalls, 2552).at(-1), BRIDGE_CONFIG.statusOptions.Backlog);
    const flushPosted = postedComments(flushDirtyCalls, 2552);
    assert.equal(flushPosted.length, 1);
    assert.match(flushPosted[0], /^<!-- harness-v2:circuit-breaker reason=max-failures count=15 -->/);
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('GHS-06: verify-deploy-head.sh eliminates 21.3h blackout while preserving C-07 rollback safety and fail-closed checks', () => {
  const tmp = fs.mkdtempSync(path.join(repo, '.tmp-ghs06-verify-'));
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);

    fs.writeFileSync(
      path.join(binDir, 'gh'),
      `#!/usr/bin/env bash
if [ "\${FAKE_GH_FAIL:-0}" = "1" ]; then exit 1; fi
case "\${2:-}" in
  */git/ref/heads/main)
    printf '%s\\n' "\${FAKE_LIVE_SHA:-}"
    ;;
  */compare/*)
    if [ "\${FAKE_COMPARE_FAIL:-0}" = "1" ]; then exit 1; fi
    printf '%s\\n' "\${FAKE_COMPARE_JSON:-}"
    ;;
  */actions/workflows/engine-build.yml/runs*)
    if [ "\${FAKE_ENGINE_RUNS_FAIL:-0}" = "1" ]; then exit 1; fi
    def_runs='{"workflow_runs":[]}'
    printf '%s\\n' "\${FAKE_ENGINE_RUNS_JSON:-\$def_runs}"
    ;;
  */actions/workflows/app-ci.yml/runs*)
    if [ "\${FAKE_APP_RUNS_FAIL:-0}" = "1" ]; then exit 1; fi
    def_runs='{"workflow_runs":[]}'
    printf '%s\\n' "\${FAKE_APP_RUNS_JSON:-\$def_runs}"
    ;;
  */actions/runs/101/jobs*)
    if [ "\${FAKE_JOBS_101_FAIL:-0}" = "1" ]; then exit 1; fi
    def_jobs='{"total_count":0,"jobs":[]}'
    printf '%s\\n' "\${FAKE_JOBS_101_JSON:-\$def_jobs}"
    ;;
  */actions/runs/102/jobs*)
    if [ "\${FAKE_JOBS_102_FAIL:-0}" = "1" ]; then exit 1; fi
    def_jobs='{"total_count":0,"jobs":[]}'
    printf '%s\\n' "\${FAKE_JOBS_102_JSON:-\$def_jobs}"
    ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );

    const runVerify = (env) =>
      spawnSync('bash', ['tools/harness-v2/verify-deploy-head.sh'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO,
          GITHUB_SHA: shaA,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
          ...env,
        },
      });

    // 1. Non-prod-runtime files ahead (guard/, spec/, tools/e2e/, tools/harness-v2/, tools/perf-gate/, docs/, pm-work/, .github/, app/test/) -> ALLOW immediately without Actions API calls
    const nonProd = runVerify({
      FAKE_LIVE_SHA: shaB,
      FAKE_ENGINE_RUNS_FAIL: '1',
      FAKE_APP_RUNS_FAIL: '1',
      FAKE_COMPARE_JSON: JSON.stringify({
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [{ sha: shaB }],
        files: [
          { filename: 'docs/HARNESS_V2.md' },
          { filename: 'pm-work/project-bridge/src/index.ts' },
          { filename: 'spec/hrn02-ghs06.test.mjs' },
          { filename: 'guard/scan.sh' },
          { filename: 'tools/e2e/run.mjs' },
          { filename: 'tools/harness-v2/verify-deploy-head.sh' },
          { filename: 'tools/perf-gate/run.mjs' },
          { filename: '.github/workflows/pm-triage.yml' },
          { filename: '.github/actions/run-e2e/action.yml' },
          { filename: 'app/test/unit.test.ts' },
        ],
      }),
    });
    assert.equal(nonProd.status, 0, nonProd.stderr);
    assert.match(nonProd.stdout, /non-prod-runtime/);

    // 2. Prod-runtime ahead, newer commits still building / queued / failed / deploy skipped / only preview -> ALLOW!
    const buildingAhead = runVerify({
      FAKE_LIVE_SHA: shaC,
      FAKE_COMPARE_JSON: JSON.stringify({
        status: 'ahead',
        ahead_by: 2,
        behind_by: 0,
        total_commits: 2,
        commits: [{ sha: shaB }, { sha: shaC }],
        files: [{ filename: 'lift/runtime/ss_audio.c' }, { filename: 'app/src/main.ts' }],
      }),
      FAKE_ENGINE_RUNS_JSON: JSON.stringify({
        workflow_runs: [
          { id: 101, head_sha: shaB, status: 'completed', conclusion: 'failure' },
          { id: 999, head_sha: shaC, status: 'queued', conclusion: null },
          { id: 888, head_sha: shaA, status: 'completed', conclusion: 'success' },
        ],
      }),
      FAKE_APP_RUNS_JSON: JSON.stringify({
        workflow_runs: [{ id: 102, head_sha: shaB, status: 'completed', conclusion: 'success' }],
      }),
      FAKE_JOBS_101_JSON: JSON.stringify({
        total_count: 2,
        jobs: [
          { name: 'Build Engine & Bundle (Zero-emsdk Cached)', status: 'completed', conclusion: 'failure' },
          { name: 'Deploy Production Engine Bundle + Worker', status: 'completed', conclusion: 'skipped' },
        ],
      }),
      FAKE_JOBS_102_JSON: JSON.stringify({
        total_count: 2,
        jobs: [
          { name: 'Deploy PR Worker Preview (static app/dist on main Worker, no R2)', status: 'completed', conclusion: 'success' },
          { name: 'Deploy Production Worker (app-only, skips 600 MB R2 upload)', status: 'completed', conclusion: 'skipped' },
        ],
      }),
    });
    assert.equal(buildingAhead.status, 0, buildingAhead.stderr);
    assert.match(buildingAhead.stdout, /no newer commit has completed a production deploy yet/);

    // 3. Prod-runtime ahead where newer commit ALREADY succeeded engine-build production deploy (even if sibling restack-children failed!) -> REFUSE (C-07)
    const engineDeployed = runVerify({
      FAKE_LIVE_SHA: shaB,
      FAKE_COMPARE_JSON: JSON.stringify({
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [{ sha: shaB }],
        files: [{ filename: 'lift/runtime/ss_audio.c' }],
      }),
      FAKE_ENGINE_RUNS_JSON: JSON.stringify({
        workflow_runs: [{ id: 101, head_sha: shaB, status: 'completed', conclusion: 'failure' }],
      }),
      FAKE_JOBS_101_JSON: JSON.stringify({
        total_count: 2,
        jobs: [
          { name: 'Restack Stacked Child PRs', status: 'completed', conclusion: 'failure' },
          { name: 'Deploy Production Engine Bundle + Worker', status: 'completed', conclusion: 'success' },
        ],
      }),
    });
    assert.notEqual(engineDeployed.status, 0);
    assert.match(engineDeployed.stderr, /superseded by already-deployed commit.*Deploy Production Engine Bundle \+ Worker/);

    // 4. Prod-runtime ahead where newer commit ALREADY succeeded app-ci production deploy -> REFUSE (C-07)
    const appDeployed = runVerify({
      FAKE_LIVE_SHA: shaB,
      FAKE_COMPARE_JSON: JSON.stringify({
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [{ sha: shaB }],
        files: [{ filename: 'app/wrangler.jsonc' }],
      }),
      FAKE_APP_RUNS_JSON: JSON.stringify({
        workflow_runs: [{ id: 102, head_sha: shaB, status: 'completed', conclusion: 'success' }],
      }),
      FAKE_JOBS_102_JSON: JSON.stringify({
        total_count: 1,
        jobs: [{ name: 'Deploy Production Worker (app-only, skips 600 MB R2 upload)', status: 'completed', conclusion: 'success' }],
      }),
    });
    assert.notEqual(appDeployed.status, 0);
    assert.match(appDeployed.stderr, /superseded by already-deployed commit.*Deploy Production Worker/);

    // 4b. Engine/app build & deploy inputs and tsconfig files in PROD_RUNTIME_SCOPE_RE also trigger C-07 refusal when already deployed
    for (const prodFile of [
      '.github/workflows/engine-build.yml',
      '.github/workflows/app-ci.yml',
      '.github/actions/setup-engine-toolchain/action.yml',
      '.github/actions/setup-external-extra/action.yml',
      '.github/actions/deploy-worker/action.yml',
      '.github/actions/setup-r2/action.yml',
      'tools/harness-v2/run-engine-gates.sh',
      'tools/harness-v2/extract-resources.sh',
      'tools/harness-v2/run-tier0.sh',
      'app/tsconfig.app.json',
    ]) {
      const res = runVerify({
        FAKE_LIVE_SHA: shaB,
        FAKE_COMPARE_JSON: JSON.stringify({
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          commits: [{ sha: shaB }],
          files: [{ filename: prodFile }],
        }),
        FAKE_ENGINE_RUNS_JSON: JSON.stringify({
          workflow_runs: [{ id: 101, head_sha: shaB, status: 'completed', conclusion: 'success' }],
        }),
        FAKE_JOBS_101_JSON: JSON.stringify({
          total_count: 1,
          jobs: [{ name: 'Deploy Production Engine Bundle + Worker', status: 'completed', conclusion: 'success' }],
        }),
      });
      assert.notEqual(res.status, 0, prodFile);
      assert.match(res.stderr, /superseded by already-deployed commit/, prodFile);
    }

    // 5. Fail-closed on Actions runs API error, jobs API error, missing commits array, or truncated jobs
    const runsErr = runVerify({
      FAKE_LIVE_SHA: shaB,
      FAKE_COMPARE_JSON: JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, commits: [{ sha: shaB }], files: [{ filename: 'app/src/main.ts' }] }),
      FAKE_ENGINE_RUNS_FAIL: '1',
    });
    assert.notEqual(runsErr.status, 0);
    assert.match(runsErr.stderr, /failed to list main-push runs/);

    const jobsErr = runVerify({
      FAKE_LIVE_SHA: shaB,
      FAKE_COMPARE_JSON: JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, commits: [{ sha: shaB }], files: [{ filename: 'app/src/main.ts' }] }),
      FAKE_APP_RUNS_JSON: JSON.stringify({ workflow_runs: [{ id: 102, head_sha: shaB, status: 'completed', conclusion: 'success' }] }),
      FAKE_JOBS_102_FAIL: '1',
    });
    assert.notEqual(jobsErr.status, 0);
    assert.match(jobsErr.stderr, /failed to inspect jobs/);

    const truncJobs = runVerify({
      FAKE_LIVE_SHA: shaB,
      FAKE_COMPARE_JSON: JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, commits: [{ sha: shaB }], files: [{ filename: 'app/src/main.ts' }] }),
      FAKE_APP_RUNS_JSON: JSON.stringify({ workflow_runs: [{ id: 102, head_sha: shaB, status: 'completed', conclusion: 'success' }] }),
      FAKE_JOBS_102_JSON: JSON.stringify({ total_count: 101, jobs: [{ name: 'Tier-0', status: 'completed', conclusion: 'success' }] }),
    });
    assert.notEqual(truncJobs.status, 0);
    assert.match(truncJobs.stderr, /failed to inspect jobs/);

    const missingCommits = runVerify({
      FAKE_LIVE_SHA: shaB,
      FAKE_COMPARE_JSON: JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, files: [{ filename: 'app/src/main.ts' }] }),
    });
    assert.notEqual(missingCommits.status, 0);
    assert.match(missingCommits.stderr, /commit list missing/);

    // 6. Both app-ci.yml and engine-build.yml scope actions: read strictly to the production deploy job (not top-level or deploy-preview)
    for (const wfPath of ['.github/workflows/app-ci.yml', '.github/workflows/engine-build.yml']) {
      const yml = fs.readFileSync(path.join(repo, wfPath), 'utf8');
      assert.match(yml, /^permissions:\n  contents: read\n  pull-requests: read\njobs:/m, `${wfPath} top-level permissions`);
      assert.match(
        yml,
        /^  deploy:\n    name: Deploy Production [^\n]+\n    permissions:\n      contents: read\n      actions: read\n/m,
        `${wfPath} deploy job permissions`,
      );
      assert.equal((yml.match(/actions: read/g) ?? []).length, 1, `${wfPath} actions: read must appear ONLY in deploy job`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
