import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHECK_LLM_REVIEW,
  CHECK_TIER0,
  evaluateAutoMerge,
  touchesProtectedHarness,
} from '../tools/harness/auto-merge-gate.mjs';
import {
  REVIEW_BOT_LOGIN,
  WORKER_BOT_LOGIN,
  isLockedGatingPath,
  isLockedGatingTarget,
} from '../tools/harness/constants.mjs';
import { isLockedGatingFile, reviewDiff } from '../tools/harness/diff-review.mjs';
import { buildReadOnlyOpenCodeConfig } from '../tools/harness/llm-review.mjs';
import { evaluateMergeGroupTrust } from '../tools/harness/verify-merge-group.mjs';
import { buildWorkerOpenCodeConfig } from '../tools/harness/worker-handoff.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const actionPath = path.join(repo, '.github', 'actions', 'setup-opencode', 'action.yml');
const fetchConfigScriptPath = path.join(repo, '.github', 'actions', 'setup-opencode', 'fetch-config.sh');
const PINNED_BWS_SHA256 = 'ba8233c3a4aee5d43e3c73bbd04d99e9bc5aba13bbbfd06d89b073abe732b860';
const VALID_SECRET_ID = '8f1c2d19-08ae-4856-9362-b521018033ba';

function escapeGitHubData(value) {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function extractStep3Scripts() {
  const actionRaw = fs.readFileSync(actionPath, 'utf8');
  const step3Match =
    /name: Fetch OpenCode config from Bitwarden Secrets Manager[^\n]*\n[\s\S]*?run: \|\n((?:        [^\n]*\n?)+)/.exec(
      actionRaw,
    );
  assert.ok(step3Match, 'setup-opencode/action.yml must contain step 3 run block');
  const actionStep = step3Match[1].replace(/^        /gm, '');
  assert.match(actionStep, /fetch-config\.sh/, 'setup-opencode/action.yml step 3 must invoke fetch-config.sh');
  assert.match(actionStep, /echo "::add-mask::\$mask_val"/, 'setup-opencode/action.yml must mask $mask_val');
  const helper = fs.readFileSync(fetchConfigScriptPath, 'utf8');
  assert.match(helper, /export PATH=\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin/);
  assert.match(helper, new RegExp(`bws_sha256='${PINNED_BWS_SHA256}'`));
  assert.doesNotMatch(helper, /--access-token/);
  assert.doesNotMatch(helper, /\bnode\b/);
  assert.doesNotMatch(helper, /add-mask/, 'fetch-config.sh must not contain add-mask (L-031)');
  return { actionStep, helper };
}

function parseGitHubEnvHeredoc(raw) {
  const entries = {};
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const heredoc = /^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$/.exec(line);
    if (heredoc) {
      const [, key, delim] = heredoc;
      const body = [];
      let closed = false;
      for (i += 1; i < lines.length; i++) {
        if (lines[i] === delim) {
          closed = true;
          break;
        }
        body.push(lines[i]);
      }
      assert.equal(closed, true, `unterminated heredoc for ${key}`);
      entries[key] = body.join('\n');
      continue;
    }
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `unexpected GITHUB_ENV line: ${line}`);
    entries[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return entries;
}

function runStep3Harness(opts = {}) {
  const tmp = fs.mkdtempSync(path.join(repo, '.tmp-setup-opencode-bws-'));
  try {
    const runnerTemp = path.join(tmp, 'runner-temp');
    const realHome = path.join(tmp, 'real-home');
    fs.mkdirSync(runnerTemp, { recursive: true });
    fs.mkdirSync(realHome, { recursive: true });

    const githubEnv = path.join(tmp, 'github.env');
    fs.writeFileSync(githubEnv, '', 'utf8');

    const curlLog = path.join(tmp, 'curl.log');
    const unzipLog = path.join(tmp, 'unzip.log');
    const sleepLog = path.join(tmp, 'sleep.log');
    const bwsLog = path.join(tmp, 'bws.log');
    const attemptFile = path.join(tmp, 'attempt.txt');
    const fakeZip = path.join(tmp, 'fake-bws.zip');
    const fakeBws = path.join(tmp, 'fake-bws.sh');
    const stepScriptPath = path.join(tmp, 'step3.sh');
    const payloadFile = path.join(tmp, 'payload.json');

    const zipBytes = Buffer.from(opts.zipBytes ?? 'dummy-bws-release-archive-bytes');
    fs.writeFileSync(fakeZip, zipBytes);
    const zipSha256 = createHash('sha256').update(zipBytes).digest('hex');

    if (opts.payloadJson !== undefined) {
      fs.writeFileSync(payloadFile, opts.payloadJson, 'utf8');
    }

    const actionDir = path.join(tmp, 'action');
    fs.mkdirSync(actionDir, { recursive: true });
    let { actionStep, helper } = extractStep3Scripts();
    if (!opts.keepRealSha256) {
      assert.ok(helper.includes(`bws_sha256='${PINNED_BWS_SHA256}'`));
      helper = helper.replace(`bws_sha256='${PINNED_BWS_SHA256}'`, `bws_sha256='${zipSha256}'`);
    }
    fs.writeFileSync(path.join(actionDir, 'fetch-config.sh'), helper, { mode: 0o700 });
    fs.writeFileSync(stepScriptPath, `#!/usr/bin/env bash\nset -euo pipefail\n${actionStep}\n`, { mode: 0o700 });

    fs.writeFileSync(
      fakeBws,
      `#!/usr/bin/env bash
set -euo pipefail
n=0
[ -f "$TEST_ATTEMPT_FILE" ] && n=$(cat "$TEST_ATTEMPT_FILE")
n=$((n + 1))
printf '%s' "$n" > "$TEST_ATTEMPT_FILE"
printf 'attempt=%s argv=%s home=%s has_bws=%s has_api=%s has_oidc_tok=%s has_oidc_url=%s\\n' \\
  "$n" "$*" "$HOME" \\
  "$([ -n "\${BWS_ACCESS_TOKEN:-}" ] && echo 1 || echo 0)" \\
  "$([ -n "\${OPENCODE_API_KEY:-}" ] && echo 1 || echo 0)" \\
  "$([ -n "\${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] && echo 1 || echo 0)" \\
  "$([ -n "\${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] && echo 1 || echo 0)" >> "$TEST_BWS_LOG"
mkdir -p "$HOME/.config/bws/state"
printf 'cached-session' > "$HOME/.config/bws/state/mock-state"
case "\${TEST_BWS_MODE:-succeed}" in
  succeed)
    cat "$TEST_PAYLOAD_FILE"
    exit 0
    ;;
  retry-then-succeed)
    if [ "$n" -eq 1 ]; then
      printf '\\033[31mHTTP 429 Too Many Requests Bearer secret-err-tok-111 %s\\033[0m\\n' "\${BWS_ACCESS_TOKEN:-}" >&2
      printf 'SENSITIVE_STDOUT_SHOULD_NEVER_LOG'
      exit 1
    elif [ "$n" -eq 2 ]; then
      printf '{broken-json'
      exit 0
    elif [ "$n" -eq 3 ]; then
      printf '{"id":"%s","value":""}' "${VALID_SECRET_ID}"
      exit 0
    fi
    cat "$TEST_PAYLOAD_FILE"
    exit 0
    ;;
  always-fail)
    printf 'HTTP 429 rate limited Bearer leaked-bearer-999 %s\\n' "\${BWS_ACCESS_TOKEN:-}" >&2
    printf 'SHOULD_NOT_APPEAR_IN_LOGS'
    exit 1
    ;;
  empty-value)
    printf '{"id":"%s","value":""}' "${VALID_SECRET_ID}"
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
`,
      { mode: 0o700 },
    );

    const launcher = `
set -euo pipefail
curl() {
  printf '%s\\n' "$*" >> "$TEST_CURL_LOG"
  local out=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi
  done
  cp "$TEST_FAKE_ZIP" "$out"
}
unzip() {
  printf '%s\\n' "$*" >> "$TEST_UNZIP_LOG"
  local dest=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-d" ]; then dest="$2"; shift 2; else shift; fi
  done
  cp "$TEST_FAKE_BWS" "$dest/bws"
}
sleep() {
  printf '%s\\n' "$*" >> "$TEST_SLEEP_LOG"
}
export -f curl unzip sleep
exec bash "$TEST_STEP_SCRIPT"
`;

    const env = {
      PATH: process.env.PATH,
      HOME: realHome,
      RUNNER_TEMP: runnerTemp,
      GITHUB_ACTION_PATH: actionDir,
      GITHUB_ENV: opts.omitGithubEnv ? '' : githubEnv,
      BWS_ACCESS_TOKEN: opts.bwsAccessToken !== undefined ? opts.bwsAccessToken : 'dummy-bws-token-abc-123456',
      BWS_SECRET_ID: opts.bwsSecretId !== undefined ? opts.bwsSecretId : VALID_SECRET_ID,
      OPENCODE_API_KEY: 'dummy-oidc-api-key-should-be-scrubbed',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'dummy-oidc-request-token-should-be-scrubbed',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.invalid/token',
      TEST_CURL_LOG: curlLog,
      TEST_UNZIP_LOG: unzipLog,
      TEST_SLEEP_LOG: sleepLog,
      TEST_BWS_LOG: bwsLog,
      TEST_ATTEMPT_FILE: attemptFile,
      TEST_FAKE_ZIP: fakeZip,
      TEST_FAKE_BWS: fakeBws,
      TEST_STEP_SCRIPT: stepScriptPath,
      TEST_PAYLOAD_FILE: payloadFile,
      TEST_BWS_MODE: opts.bwsMode ?? 'succeed',
    };

    let status = 0;
    let stdout = '';
    let stderr = '';
    try {
      stdout = execFileSync('bash', ['-c', launcher], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      status = err.status ?? 1;
      stdout = String(err.stdout ?? '');
      stderr = String(err.stderr ?? '');
    }

    const readOpt = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
    return {
      status,
      stdout,
      stderr,
      githubEnvRaw: readOpt(githubEnv),
      curlCalls: readOpt(curlLog).trim().split('\n').filter(Boolean),
      unzipCalls: readOpt(unzipLog).trim().split('\n').filter(Boolean),
      sleepCalls: readOpt(sleepLog).trim().split('\n').filter(Boolean),
      bwsCalls: readOpt(bwsLog).trim().split('\n').filter(Boolean),
      leftoverRunnerEntries: fs.readdirSync(runnerTemp),
      realHomeHasBwsState: fs.existsSync(path.join(realHome, '.config', 'bws')),
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('setup-opencode Step 3: SHA-256 mismatch fails closed before unzip and cleans up temp dir', () => {
  const res = runStep3Harness({ keepRealSha256: true, zipBytes: 'tampered-bws-zip-payload' });
  assert.notEqual(res.status, 0);
  assert.equal(res.curlCalls.length, 1);
  assert.equal(res.unzipCalls.length, 0, 'unzip must NEVER run after SHA-256 mismatch');
  assert.equal(res.bwsCalls.length, 0, 'bws must NEVER run after SHA-256 mismatch');
  assert.equal(res.githubEnvRaw, '', 'GITHUB_ENV must remain empty on SHA-256 mismatch');
  assert.deepEqual(res.leftoverRunnerEntries, [], 'temp bws dir must be deleted on exit');
});

test('setup-opencode Step 3: invalid UUID, missing BWS_ACCESS_TOKEN, and missing GITHUB_ENV fail closed immediately', () => {
  for (const [label, opts] of [
    ['invalid UUID', { bwsSecretId: 'not-a-valid-uuid' }],
    ['UUID with shell injection', { bwsSecretId: `${VALID_SECRET_ID};echo pwn` }],
    ['missing BWS_ACCESS_TOKEN', { bwsAccessToken: '' }],
    ['missing GITHUB_ENV', { omitGithubEnv: true }],
  ]) {
    const res = runStep3Harness(opts);
    assert.notEqual(res.status, 0, `${label} must exit non-zero`);
    assert.equal(res.curlCalls.length, 0, `${label} must fail before downloading bws`);
    assert.equal(res.bwsCalls.length, 0, `${label} must never invoke bws`);
    assert.equal(res.githubEnvRaw, '', `${label} must not write GITHUB_ENV`);
  }
});

test('setup-opencode Step 3: exports multiline JSONC verbatim byte-for-byte with ONE single escaped ::add-mask:: (zero decomposition), scrubs OIDC/API key, and cleans up', () => {
  const multilineJsonc = [
    '{',
    '  "$schema": "https://opencode.ai/config.json",',
    '  // OTel plugin config managed in Bitwarden Secrets Manager (100% verbatim, %20 test)',
    '  "plugins": [',
    '    {',
    '      "package": "@devtheops/opencode-plugin-otel",',
    '      "options": {',
    '        "enabled": true,',
    '        "endpoint": "https://otel.dummy-endpoint.example:4317/v1/traces",',
    '        "otlpHeaders": {',
    '          "Authorization": "Bearer sk-dummy-otel-token-987654321%2Bxyz",',
    '        },',
    '        "protocol": "grpc",',
    '        "metricPrefix": "claude_code.",',
    '        "resourceAttributes": "service.name=dummy-secret-service,tenant.id=dummy-tenant-secret-42",',
    '      },',
    '    },',
    '  ],',
    '}',
  ].join('\r\n');

  const res = runStep3Harness({
    bwsMode: 'succeed',
    payloadJson: JSON.stringify({ id: VALID_SECRET_ID, key: 'OPENCODE_CONFIG_CONTENT', value: multilineJsonc }),
  });

  assert.equal(res.status, 0, `expected exit 0, stderr=${res.stderr}`);
  assert.equal(res.curlCalls.length, 1);
  assert.equal(res.unzipCalls.length, 1);
  assert.equal(res.bwsCalls.length, 1);
  assert.equal(res.sleepCalls.length, 1, 'initial desynchronization jitter must run before attempt 1');
  assert.match(res.sleepCalls[0], /^[0-3]\.[0-9]$/);

  // Verify env isolation & argv hygiene for bws invocation
  const call = res.bwsCalls[0];
  assert.match(call, new RegExp(`argv=secret get ${VALID_SECRET_ID} --output json `));
  assert.doesNotMatch(call, /dummy-bws-token-abc-123456|--access-token/);
  assert.match(call, /has_bws=1/);
  assert.match(call, /has_api=0/, 'OPENCODE_API_KEY must be scrubbed before running bws');
  assert.match(call, /has_oidc_tok=0/, 'ACTIONS_ID_TOKEN_REQUEST_TOKEN must be scrubbed');
  assert.match(call, /has_oidc_url=0/, 'ACTIONS_ID_TOKEN_REQUEST_URL must be scrubbed');
  assert.equal(res.realHomeHasBwsState, false, 'bws state must be isolated in temp bws_dir, not real HOME');
  assert.deepEqual(res.leftoverRunnerEntries, [], 'temp bws dir (binary + state) must be deleted on exit');

  // Verify exact byte-for-byte heredoc export to GITHUB_ENV without parsing or modifying content
  assert.match(res.githubEnvRaw, /^OPENCODE_CONFIG_CONTENT<<OPENCODE_CFG_[0-9a-f]{32}\n/);
  assert.doesNotMatch(res.githubEnvRaw, /BWS_ACCESS_TOKEN|dummy-bws-token-abc-123456/);
  const envMap = parseGitHubEnvHeredoc(res.githubEnvRaw);
  assert.equal(envMap.OPENCODE_CONFIG_CONTENT, multilineJsonc);

  // Verify EXACTLY ONE ::add-mask:: command masking the entire JSONC with escapeData (% -> %25, \r -> %0D, \n -> %0A)
  const maskLines = res.stdout.split('\n').filter(Boolean);
  assert.equal(maskLines.length, 1, `expected exactly 1 ::add-mask:: line, got ${maskLines.length}`);
  assert.equal(maskLines[0], `::add-mask::${escapeGitHubData(multilineJsonc)}`);
});

test('setup-opencode Step 3: passes arbitrary untouched JSONC content through without parsing or rejecting keys', () => {
  const opaqueJsonc =
    '{\n  // untouched owner-managed config with arbitrary keys & trailing comma\n  "customKey": 123,\n  "plugins": ["any-plugin"],\n}';
  const res = runStep3Harness({
    bwsMode: 'succeed',
    payloadJson: JSON.stringify({ id: VALID_SECRET_ID, value: opaqueJsonc }),
  });
  assert.equal(res.status, 0, `expected opaque content pass-through, stderr=${res.stderr}`);
  assert.equal(parseGitHubEnvHeredoc(res.githubEnvRaw).OPENCODE_CONFIG_CONTENT, opaqueJsonc);
  const maskLines = res.stdout.split('\n').filter(Boolean);
  assert.deepEqual(maskLines, [`::add-mask::${escapeGitHubData(opaqueJsonc)}`]);
});

test('setup-opencode Step 3: transient rate-limit and empty/malformed responses retry with backoff+jitter and succeed', () => {
  const cfg =
    '{"plugins":[{"package":"@devtheops/opencode-plugin-otel","options":{"endpoint":"https://otel.retry.example:4317"}}]}';
  const res = runStep3Harness({
    bwsMode: 'retry-then-succeed',
    payloadJson: JSON.stringify({ id: VALID_SECRET_ID, value: cfg }),
  });

  assert.equal(res.status, 0, `expected retry success, stderr=${res.stderr}`);
  assert.equal(res.bwsCalls.length, 4, 'should fail 3 times and succeed on attempt 4');
  assert.equal(res.sleepCalls.length, 4, 'initial jitter + 3 retry backoffs');
  const retrySleeps = res.sleepCalls.slice(1).map(Number);
  assert.ok(retrySleeps[0] >= 2 && retrySleeps[0] <= 7, `attempt 1 delay out of range: ${retrySleeps[0]}`);
  assert.ok(retrySleeps[1] >= 4 && retrySleeps[1] <= 9, `attempt 2 delay out of range: ${retrySleeps[1]}`);
  assert.ok(retrySleeps[2] >= 8 && retrySleeps[2] <= 13, `attempt 3 delay out of range: ${retrySleeps[2]}`);
  assert.doesNotMatch(res.stderr, /dummy-bws-token-abc-123456/, 'BWS_ACCESS_TOKEN must be redacted from retry logs');
  assert.doesNotMatch(res.stderr, /secret-err-tok-111/, 'Bearer token must be redacted from retry logs');
  assert.doesNotMatch(res.stderr, /SENSITIVE_STDOUT_SHOULD_NEVER_LOG/, 'bws stdout must never be logged');
  const envMap = parseGitHubEnvHeredoc(res.githubEnvRaw);
  assert.equal(envMap.OPENCODE_CONFIG_CONTENT, cfg);
});

test('setup-opencode Step 3: exhausting all 10 attempts and empty .value fail closed without writing GITHUB_ENV', () => {
  const res = runStep3Harness({ bwsMode: 'always-fail' });
  assert.notEqual(res.status, 0);
  assert.equal(res.bwsCalls.length, 10, 'must attempt exactly 10 times');
  assert.equal(res.sleepCalls.length, 10, 'initial jitter + 9 backoff sleeps');
  const expectedBases = [2, 4, 8, 15, 25, 35, 45, 60, 60];
  res.sleepCalls.slice(1).forEach((s, idx) => {
    const n = Number(s);
    assert.ok(
      n >= expectedBases[idx] && n <= expectedBases[idx] + 5,
      `retry ${idx + 1} sleep ${n} outside [${expectedBases[idx]}, ${expectedBases[idx] + 5}]`,
    );
  });
  assert.equal(res.githubEnvRaw, '', 'GITHUB_ENV must remain empty after 10 failures');
  assert.doesNotMatch(res.stderr, /dummy-bws-token-abc-123456|leaked-bearer-999|SHOULD_NOT_APPEAR_IN_LOGS/);
  assert.deepEqual(res.leftoverRunnerEntries, [], 'temp bws dir must be deleted even on failure');

  const emptyRes = runStep3Harness({ bwsMode: 'empty-value' });
  assert.notEqual(emptyRes.status, 0);
  assert.equal(emptyRes.bwsCalls.length, 10);
  assert.equal(emptyRes.githubEnvRaw, '');
  assert.deepEqual(emptyRes.leftoverRunnerEntries, []);
});

// Mirrors OpenCode v2.3.0 packages/core/src/util/wildcard.ts + managed-policy.ts decision()
function openCodeWildcardMatch(input, pattern) {
  const normalized = input.replaceAll('\\', '/');
  let escaped = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (escaped.endsWith(' .*')) escaped = `${escaped.slice(0, -3)}( .*)?`;
  return new RegExp(`^${escaped}$`, 's').test(normalized);
}

function evalPluginUseDecision(policies, target) {
  const matched = policies.findLast((p) => p.action === 'plugin.use' && openCodeWildcardMatch(target, p.resource));
  return matched?.effect ?? 'allow';
}

test('L-132 llm-review buildReadOnlyOpenCodeConfig narrows plugin.use deny to local/filesystem plugins while letting owner BSM npm plugins load untouched, keeping all tool/permission denies and never reading OPENCODE_CONFIG_CONTENT', () => {
  const model = 'console-openrouter/openai/gpt-5.4-mini';
  for (const role of ['reviewer', 'pm']) {
    const cfg = buildReadOnlyOpenCodeConfig(role, model);
    assert.equal(cfg.plugins, undefined, 'repo config must not define plugins');
    assert.equal(
      cfg.policies.some((p) => p.action === 'plugin.use' && p.resource === '*'),
      false,
      'read-only config must not use blanket plugin.use * deny (blocks owner-managed BSM npm plugins)',
    );
    assert.deepEqual(cfg.policies, [
      { action: 'tool.use', resource: 'shell:*', effect: 'deny' },
      { action: 'tool.use', resource: 'bash*', effect: 'deny' },
      { action: 'tool.use', resource: 'webfetch*', effect: 'deny' },
      { action: 'websearch.use', resource: '*', effect: 'deny' },
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      { action: 'skill.use', resource: '*', effect: 'deny' },
      { action: 'plugin.use', resource: '/*', effect: 'deny' },
      { action: 'plugin.use', resource: 'file://*', effect: 'deny' },
      { action: 'plugin.use', resource: './*', effect: 'deny' },
      { action: 'plugin.use', resource: '../*', effect: 'deny' },
    ]);
    for (const localTarget of [
      '/home/runner/work/signature-studio/signature-studio/.opencode/plugins/evil.js',
      '/tmp/evil-plugin',
      'file:///tmp/evil.js',
      './evil-plugin',
      '../evil-plugin',
    ]) {
      assert.equal(
        evalPluginUseDecision(cfg.policies, localTarget),
        'deny',
        `${role} policies must mechanically deny local/filesystem plugin target ${localTarget}`,
      );
    }
    for (const npmTarget of ['@devtheops/opencode-plugin-otel', 'future-owner-plugin']) {
      assert.equal(
        evalPluginUseDecision(cfg.policies, npmTarget),
        'allow',
        `${role} policies must allow owner-managed BSM npm plugin target ${npmTarget}`,
      );
    }
    const perms = cfg.agents[role].permissions;
    for (const action of [
      'edit',
      'bash',
      'webfetch',
      'websearch',
      'question',
      'task',
      'external_directory',
      'todowrite',
      'skill',
    ]) {
      assert.ok(
        perms.some((p) => p.action === action && p.resource === '*' && p.effect === 'deny'),
        `${role} must deny ${action}`,
      );
    }
  }

  // Verify worker config generator also blocks local filesystem plugins and .opencode/* edits across agent permissions
  const workerCfg = buildWorkerOpenCodeConfig('primary', { primary: model, slow: model });
  assert.equal(evalPluginUseDecision(workerCfg.policies, '/repo/.opencode/plugins/evil.js'), 'deny');
  assert.equal(evalPluginUseDecision(workerCfg.policies, '@devtheops/opencode-plugin-otel'), 'allow');
  assert.ok(
    workerCfg.agents.worker.permissions.some(
      (p) => p.action === 'edit' && p.resource === '.opencode/*' && p.effect === 'deny',
    ),
    'worker permissions must deny edit .opencode/*',
  );

  // CLI write-readonly-config ignores OPENCODE_CONFIG_CONTENT completely (even unparseable content) and writes zero secrets to disk
  const tmp = fs.mkdtempSync(path.join(repo, '.tmp-readonly-cfg-'));
  try {
    const outPath = path.join(tmp, '.opencode', 'opencode.jsonc');
    execFileSync(
      process.execPath,
      [path.join(repo, 'tools', 'harness', 'llm-review.mjs'), 'write-readonly-config', 'reviewer', model, outPath],
      { env: { ...process.env, OPENCODE_CONFIG_CONTENT: '{unparsed-secret-bearer-token-999' }, encoding: 'utf8' },
    );
    const writtenRaw = fs.readFileSync(outPath, 'utf8');
    assert.doesNotMatch(writtenRaw, /unparsed-secret-bearer-token-999/);
    assert.deepEqual(JSON.parse(writtenRaw), buildReadOnlyOpenCodeConfig('reviewer', model));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('L-132 .opencode/** defense-in-depth: worker-forbidden in constants/diff-review/verify-merge-group and unconditionally held for human merge in auto-merge-gate', () => {
  const pluginFile = '.opencode/plugins/evil.js';

  // 1. constants.mjs + diff-review.mjs
  assert.equal(isLockedGatingPath(pluginFile), true);
  assert.equal(isLockedGatingTarget('.opencode'), true);
  assert.equal(isLockedGatingTarget(pluginFile), true);
  assert.equal(isLockedGatingFile(pluginFile), true);

  const workerDiff = reviewDiff({
    entries: [{ status: 'A', kind: 'A', file: pluginFile }],
    patchText: `diff --git a/${pluginFile} b/${pluginFile}\nnew file mode 100644\n--- /dev/null\n+++ b/${pluginFile}\n@@ -0,0 +1 @@\n+export default {};\n`,
    headRef: 'agent/issue-999',
  });
  assert.equal(workerDiff.pass, false, 'diff-review must block worker PR adding .opencode/plugins/evil.js');
  assert.ok(
    workerDiff.violations.some((f) => f.file === pluginFile),
    `expected violation for ${pluginFile}, got ${JSON.stringify(workerDiff.violations)}`,
  );

  // 2. auto-merge-gate.mjs: unconditionally held even with auto-merge label or rename
  assert.equal(touchesProtectedHarness([pluginFile]), true);
  assert.equal(touchesProtectedHarness([{ filename: 'docs/x.md', previous_filename: pluginFile }]), true);

  const headSha = '1234567890abcdef1234567890abcdef12345678';
  const okRun = (name, id) => ({ id, name, status: 'completed', conclusion: 'success', head_sha: headSha });
  const approvedReview = [{ user: { login: REVIEW_BOT_LOGIN, type: 'Bot' }, state: 'APPROVED', commit_id: headSha }];
  for (const pr of [
    {
      number: 999,
      draft: false,
      state: 'open',
      user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
      head: { ref: 'agent/issue-999', sha: headSha, repo: { full_name: 'signature-studio/signature-studio' } },
      base: { ref: 'main', repo: { full_name: 'signature-studio/signature-studio' } },
      labels: [{ name: 'auto-merge' }],
    },
    {
      number: 1000,
      draft: false,
      state: 'open',
      user: { login: 'pycabbage', type: 'User' },
      head: { ref: 'harness/opencode-test', sha: headSha, repo: { full_name: 'signature-studio/signature-studio' } },
      base: { ref: 'main', repo: { full_name: 'signature-studio/signature-studio' } },
      labels: [{ name: 'auto-merge' }],
    },
  ]) {
    const decision = evaluateAutoMerge({
      pr,
      files: [{ filename: pluginFile, status: 'added' }],
      reviews: approvedReview,
      checkRuns: [okRun(CHECK_TIER0, 1), okRun(CHECK_LLM_REVIEW, 2), okRun('CodeQL', 3)],
    });
    assert.equal(
      decision.action,
      'skip',
      `PR #${pr.number} touching ${pluginFile} must skip auto-merge even with auto-merge label`,
    );
    assert.match(decision.reason, /human merge/);
  }

  // 3. verify-merge-group.mjs: rejects worker PR touching .opencode/** on merge_group
  const mg = evaluateMergeGroupTrust({
    repo: 'signature-studio/signature-studio',
    baseRef: 'refs/heads/main',
    prs: [
      {
        number: 999,
        changed_files: 1,
        isCrossRepository: false,
        user: { login: WORKER_BOT_LOGIN },
        head: { ref: 'agent/issue-999', sha: headSha, repo: { full_name: 'signature-studio/signature-studio' } },
        base: { ref: 'main', repo: { full_name: 'signature-studio/signature-studio' } },
      },
    ],
    filesByPr: new Map([[999, [{ filename: pluginFile, status: 'added' }]]]),
  });
  assert.equal(mg.ok, false, 'verify-merge-group must reject worker PR touching .opencode/**');
  assert.match(mg.reason, /\.opencode\/plugins\/evil\.js/);

  // 4. spec/setup-opencode-bws.test.mjs itself is locked as a protected harness spec (human-merge required, worker-forbidden)
  const bwsSpecFile = 'spec/setup-opencode-bws.test.mjs';
  assert.equal(isLockedGatingPath(bwsSpecFile), true);
  assert.equal(isLockedGatingTarget(bwsSpecFile), true);
  assert.equal(isLockedGatingFile(bwsSpecFile), true);
  assert.equal(touchesProtectedHarness([bwsSpecFile]), true);
  const workerSpecDelete = reviewDiff({
    entries: [{ status: 'D', kind: 'D', file: bwsSpecFile }],
    patchText: `diff --git a/${bwsSpecFile} b/${bwsSpecFile}\ndeleted file mode 100644\n--- a/${bwsSpecFile}\n+++ /dev/null\n@@ -1 +0,0 @@\n-// deleted\n`,
    headRef: 'agent/issue-999',
  });
  assert.equal(
    workerSpecDelete.pass,
    false,
    'diff-review must block worker PR deleting spec/setup-opencode-bws.test.mjs',
  );
  const nonWorkerSpecEdit = evaluateAutoMerge({
    pr: {
      number: 1001,
      draft: false,
      state: 'open',
      user: { login: 'pycabbage', type: 'User' },
      head: { ref: 'harness/edit-bws-spec', sha: headSha, repo: { full_name: 'signature-studio/signature-studio' } },
      base: { ref: 'main', repo: { full_name: 'signature-studio/signature-studio' } },
      labels: [],
    },
    files: [{ filename: bwsSpecFile, status: 'modified' }],
    reviews: approvedReview,
    checkRuns: [okRun(CHECK_TIER0, 1), okRun(CHECK_LLM_REVIEW, 2), okRun('CodeQL', 3)],
  });
  assert.equal(
    nonWorkerSpecEdit.action,
    'skip',
    'PR modifying spec/setup-opencode-bws.test.mjs must skip auto-merge without auto-merge label',
  );

  // 5. .gitignore comment reconciliation & zero tracked .opencode files
  const gitignore = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8');
  assert.doesNotMatch(gitignore, /\.opencode\/plugins\/` holds the harness|plugins under \.opencode\/ stay tracked/);
  assert.match(gitignore, /Bitwarden Secrets Manager \(L-132\)/);
  const trackedOpencode = execFileSync('git', ['ls-files', '.opencode'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(trackedOpencode, '', 'zero files may be tracked under .opencode/');
});
