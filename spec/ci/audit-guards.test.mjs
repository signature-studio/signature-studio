// spec/ci/audit-guards.test.mjs
// Behavioral & structural CI tests for:
// 1) Live E2E expectFail closed-issue auditing in ci.yml (E2E-04: COMPLETED and NOT_PLANNED blocked across scenarios/** & features/*.tsv).
// 2) Win32 import denominator measurement & validation via `ss-wasmgen audit-imports` in ci.yml & run-engine-gates.sh (IMP-01).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const AUDIT_IMPORTS_SH = path.join(REPO, 'tools', 'harness', 'run-engine-audit-imports.sh');

function extractYamlBlock(text, headerRe, stopIndent) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => headerRe.test(l));
  if (start === -1) return '';
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== '' && !line.trim().startsWith('#')) {
      const indent = line.length - line.trimStart().length;
      if (indent <= stopIndent) break;
    }
    out.push(line);
  }
  return out.join('\n');
}

function extractRunScript(jobYaml) {
  const lines = jobYaml.replace(/\r\n/g, '\n').split('\n');
  const idx = lines.findIndex((l) => /^\s+run:\s*\|\s*$/.test(l));
  assert.notEqual(idx, -1, 'expected multiline run: | block in job YAML');
  const runIndent = lines[idx].length - lines[idx].trimStart().length;
  const body = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== '' && line.length - line.trimStart().length <= runIndent) break;
    body.push(line.slice(runIndent + 2));
  }
  return body.join('\n');
}

function makeFixtureRepo(tmp) {
  const hostDir = path.join(tmp, 'lift', 'out-app', 'host');
  const pluginsDir = path.join(tmp, 'lift', 'out-app', 'plugins');
  const seedsDir = path.join(tmp, 'lift', 'harness', 'seeds');
  fs.mkdirSync(path.join(hostDir, 'binaries', 'win64'), { recursive: true });
  fs.mkdirSync(path.join(hostDir, 'lift', 'out-ext'), { recursive: true });
  fs.mkdirSync(path.join(hostDir, 'lift', 'out-plugins'), { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(seedsDir, { recursive: true });

  fs.writeFileSync(path.join(hostDir, 'binaries', 'win64', 'FLEngine_x64.dll'), 'MZ-flengine');
  fs.writeFileSync(path.join(hostDir, 'lift', 'out-ext', 'dsp_ippv2_x64.dll'), 'MZ-dsp');
  fs.writeFileSync(path.join(hostDir, 'lift', 'out-plugins', 'effects.fruity-balance.dll'), 'MZ-balance');
  fs.writeFileSync(path.join(seedsDir, 'ship6-imports.txt'), 'kernel32!GetTickCount\tss_imp_GetTickCount\n');
  fs.writeFileSync(
    path.join(pluginsDir, 'modules.tsv'),
    [
      'dsp_ippv2_x64.dll\tlift/out-ext/dsp_ippv2_x64.dll\t0x2000000\t--extra-imports lift/harness/seeds/ship6-imports.txt\t',
      'effects.fruity-balance.dll\tlift/out-plugins/effects.fruity-balance.dll\t0x6800000\t--pdata\tplugins/fruity/effects/fruity balance/fruity balance_x64.dll',
      'dsp_dup.dll\tlift/out-ext/dsp_ippv2_x64.dll\t0x2000000\t--pdata\t',
    ].join('\n') + '\n',
  );

  const mockBin = path.join(tmp, 'mock-ss-wasmgen.sh');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$@" > "${path.join(tmp, 'argv.log')}"
out=""
max=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    audit-imports) shift ;;
    --extra-imports) shift 2 ;;
    --max-unresolved) max="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -n "${'${MOCK_FAIL:-}'}" ]; then
  echo "error: audit-imports: simulated failure" >&2
  exit 1
fi
if [ -n "$max" ] && [ "$max" -lt 2 ]; then
  echo "error: audit-imports: 2 unresolved imports exceed --max-unresolved $max" >&2
  exit 1
fi
cat > "$out" <<'TSV'
dll	symbol	kind	resolved	handler
kernel32.dll	GetTickCount	static-name	yes	ss_imp_GetTickCount
user32.dll	CreateWindowExW	static-name	yes	ss_imp_CreateWindowExW
opengl32.dll	glClear	delay-name	no	-
advapi32.dll	#42	static-ordinal	no	-
#summary	kind	total	resolved	unresolved
#summary	static-name	2	2	0
#summary	static-ordinal	1	0	1
#summary	delay-name	1	0	1
#summary	delay-ordinal	0	0	0
#summary	all	4	2	2
TSV
`,
    { mode: 0o755 },
  );
  return { mockBin };
}

describe('CI wiring for E2E-04 live expectFail audit and IMP-01 ss-wasmgen audit-imports', () => {
  it('ci.yml isolates live audit-expect-fail with job-scoped issues: read, matches dispatch.yml dependabot-ci caller grants, and uploads win32-imports-audit artifact', () => {
    const ciRaw = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8');
    const dispatchRaw = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'dispatch.yml'), 'utf8');

    // Top-level ci.yml must NOT grant issues: read (zero privilege expansion on PR-code jobs).
    const topPerms = extractYamlBlock(ciRaw, /^permissions:\s*$/, 0);
    assert.ok(topPerms, 'ci.yml must declare top-level permissions');
    assert.equal(/\bissues\s*:/.test(topPerms), false, 'ci.yml top-level permissions must not expand to issues');

    // Dedicated VM-isolated 2-job boundary: zero-token pure-data scan job (zero PR code executed) uploads scan JSON; separate checkout-free job verifies OPEN states via GraphQL.
    const scanJob = extractYamlBlock(ciRaw, /^  audit-expect-fail-scan:\s*$/, 2);
    assert.ok(scanJob, 'ci.yml must define zero-token audit-expect-fail-scan job');
    assert.match(scanJob, /if:\s*github\.event_name != 'issue_comment'/);
    assert.match(scanJob, /contents:\s*read/);
    assert.equal(/\bissues\s*:/.test(scanJob), false, 'audit-expect-fail-scan must not request issues permission');
    assert.equal(/\bGH_TOKEN\b/.test(scanJob), false, 'audit-expect-fail-scan must never receive GH_TOKEN');
    assert.equal(
      /\bnode\b|setup-node/.test(scanJob),
      false,
      'audit-expect-fail-scan must execute zero PR JS/node code',
    );
    assert.equal(/:\s*write\b/.test(scanJob), false, 'audit-expect-fail-scan must be strictly read-only');
    assert.match(scanJob, /-type l/, 'audit-expect-fail-scan must reject symlinks in scenarios/features');
    assert.match(scanJob, /if-no-files-found:\s*error/, 'audit-expect-fail-scan upload must fail closed');

    const auditJob = extractYamlBlock(ciRaw, /^  audit-expect-fail:\s*$/, 2);
    assert.ok(auditJob, 'ci.yml must define separate token-bearing audit-expect-fail job');
    assert.match(auditJob, /- audit-expect-fail-scan/, 'audit-expect-fail must depend on audit-expect-fail-scan');
    assert.match(auditJob, /if:\s*github\.event_name != 'issue_comment'/);
    assert.match(auditJob, /issues:\s*read/);
    assert.equal(
      /actions\/checkout/.test(auditJob),
      false,
      'audit-expect-fail must not check out PR code into token-bearing VM',
    );
    assert.equal(/:\s*write\b/.test(auditJob), false, 'audit-expect-fail job must be strictly read-only');
    assert.match(
      auditJob,
      /actions\/download-artifact@v8\.0\.2/,
      'audit-expect-fail must consume scan JSON via artifact',
    );
    assert.match(
      auditJob,
      /gh api graphql/,
      'audit-expect-fail job must verify scanned marks against live GitHub GraphQL without executing PR code',
    );
    assert.match(
      auditJob,
      /\.state\s*!=\s*"OPEN"/,
      'audit-expect-fail job must reject any non-OPEN state (COMPLETED/NOT_PLANNED/UNKNOWN)',
    );

    // tier0 must gate on audit-expect-fail for non-issue_comment events.
    const tier0Job = extractYamlBlock(ciRaw, /^  tier0:\s*$/, 2);
    assert.match(tier0Job, /- audit-expect-fail/, 'tier0 must depend on audit-expect-fail');
    assert.match(tier0Job, /needs\.audit-expect-fail\.result == 'success'/);

    // dispatch.yml dependabot-ci workflow_call caller must grant read-only issues: read to match ci.yml job scope.
    const depCallJob = extractYamlBlock(dispatchRaw, /^  dependabot-ci:\s*$/, 2);
    assert.match(depCallJob, /issues:\s*read/, 'dispatch.yml dependabot-ci must grant issues: read for workflow_call');
    assert.equal(/:\s*write\b/.test(depCallJob), false, 'dispatch.yml dependabot-ci must remain strictly read-only');

    // build-engine uploads win32-imports-audit.tsv fail-closed and run-engine-gates.sh invokes run-engine-audit-imports.sh.
    const buildEngineJob = extractYamlBlock(ciRaw, /^  build-engine:\s*$/, 2);
    assert.match(
      buildEngineJob,
      /path:\s*lift\/out-app\/bundle\/win32-imports-audit\.tsv/,
      'build-engine must upload lift/out-app/bundle/win32-imports-audit.tsv',
    );
    assert.match(
      buildEngineJob,
      /if-no-files-found:\s*error/,
      'build-engine win32-imports-audit upload must fail closed when TSV is missing',
    );

    const engineGates = fs.readFileSync(path.join(REPO, 'tools', 'harness', 'run-engine-gates.sh'), 'utf8');
    assert.ok(
      engineGates.includes('run-engine-audit-imports.sh'),
      'run-engine-gates.sh must execute run-engine-audit-imports.sh',
    );
    assert.ok(
      engineGates.includes('lift/out-app/bundle/win32-imports-audit.tsv'),
      'run-engine-gates.sh must enforce non-empty win32-imports-audit.tsv',
    );

    const cacheKeyScript = fs.readFileSync(path.join(REPO, 'tools', 'harness', 'bundle-cache-key.sh'), 'utf8');
    assert.ok(
      cacheKeyScript.includes('tools/harness/run-engine-*.sh'),
      'bundle-cache-key.sh must hash run-engine-audit-imports.sh into the bundle key',
    );
  });

  it('ci.yml audit-expect-fail-scan & audit-expect-fail scripts scan pure data, reject symlinks, and enforce OPEN/CLOSED/UNKNOWN/retry/chunking with mock gh', () => {
    const ciRaw = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8');
    const scanScript = extractRunScript(extractYamlBlock(ciRaw, /^  audit-expect-fail-scan:\s*$/, 2));
    const verifyScript = extractRunScript(extractYamlBlock(ciRaw, /^  audit-expect-fail:\s*$/, 2));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-audit-ci-beh-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const runnerTmp = path.join(tmp, 'runner-temp');
      const scanArtDir = path.join(runnerTmp, 'expect-fail-scan');
      const mockBin = path.join(tmp, 'mock-bin');
      fs.mkdirSync(path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'tools', 'e2e', 'features'), { recursive: true });
      fs.mkdirSync(scanArtDir, { recursive: true });
      fs.mkdirSync(mockBin, { recursive: true });

      // 1. Pure-data scan extracts multiline scenario marks, expectStop, TSV column + inline marks, and ignores prose-only refs.
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', 'a.mjs'),
        "export default { expectFail:\n  ['#2521', 'new'], expectStop: '#2242' };\n",
      );
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'features', 'sample.tsv'),
        'id\texpectFail\tnote\nfoo/bar\t#2074\tnot in this build (#1409) and prose (#1386)\n',
      );
      const scanRes = spawnSync('bash', ['-c', scanScript], {
        cwd: repoDir,
        env: { ...process.env, RUNNER_TEMP: runnerTmp },
        encoding: 'utf8',
      });
      assert.equal(scanRes.status, 0, scanRes.stderr);
      const scanned = JSON.parse(fs.readFileSync(path.join(runnerTmp, 'expect-fail-scan.json'), 'utf8'));
      assert.equal(scanned.totalFiles, 1);
      assert.equal(scanned.totalFeatureFiles, 1);
      assert.deepEqual(
        scanned.issueMarks.map((x) => x.mark),
        ['#1409', '#2074', '#2242', '#2521'],
      );

      // 2. Symlinks under scenarios/ or features/ fail closed.
      fs.symlinkSync(
        path.join(repoDir, 'tools', 'e2e', 'features', 'sample.tsv'),
        path.join(repoDir, 'tools', 'e2e', 'features', 'link.tsv'),
      );
      const symRes = spawnSync('bash', ['-c', scanScript], {
        cwd: repoDir,
        env: { ...process.env, RUNNER_TEMP: runnerTmp },
        encoding: 'utf8',
      });
      assert.notEqual(symRes.status, 0, 'symlink inside features/ must fail closed');
      fs.unlinkSync(path.join(repoDir, 'tools', 'e2e', 'features', 'link.tsv'));

      // 3. Mock gh tests OPEN pass + transient retry + >50 chunking, plus CLOSED:COMPLETED, CLOSED:NOT_PLANNED, UNKNOWN, and #0 rejection.
      const mockGh = path.join(mockBin, 'gh');
      const callLog = path.join(tmp, 'gh-calls.txt');
      fs.writeFileSync(
        mockGh,
        `#!/usr/bin/env bash
set -euo pipefail
echo "call" >> "${callLog}"
calls=$(wc -l < "${callLog}")
if [ "\${MOCK_FAIL_ONCE:-0}" = "1" ] && [ "$calls" -eq 1 ]; then
  echo "HTTP 502 Bad Gateway" >&2
  exit 1
fi
q=""
for arg in "$@"; do
  case "$arg" in query=*) q="\${arg#query=}" ;; esac
done
nums=$(printf '%s' "$q" | grep -oE 'i[0-9]+:' | tr -d 'i:')
obj="{"
sep=""
for n in $nums; do
  if [ "$n" = "\${MOCK_CLOSED_COMPLETED:-}" ]; then
    val='{"state":"CLOSED","stateReason":"COMPLETED"}'
  elif [ "$n" = "\${MOCK_CLOSED_NP:-}" ]; then
    val='{"state":"CLOSED","stateReason":"NOT_PLANNED"}'
  elif [ "$n" = "\${MOCK_UNKNOWN:-}" ]; then
    val='null'
  else
    val='{"state":"OPEN","stateReason":null}'
  fi
  obj+="\${sep}\\"i\${n}\\":\${val}"
  sep=","
done
obj+="}"
printf '{"data":{"repository":%s}}\\n' "$obj"
`,
      );
      fs.chmodSync(mockGh, 0o755);

      const runVerify = (scanObj, extraEnv = {}) => {
        fs.writeFileSync(callLog, '');
        fs.writeFileSync(path.join(scanArtDir, 'expect-fail-scan.json'), JSON.stringify(scanObj));
        return spawnSync('bash', ['-c', verifyScript], {
          cwd: tmp,
          env: {
            ...process.env,
            PATH: `${mockBin}:${process.env.PATH}`,
            RUNNER_TEMP: runnerTmp,
            GH_REPO: 'signature-studio/signature-studio',
            GH_TOKEN: 'dummy-test-token',
            ...extraEnv,
          },
          encoding: 'utf8',
        });
      };

      // 3a. 55 OPEN issues -> 2 GraphQL chunks + transient retry on attempt 1 -> passes with 3 total calls.
      const manyMarks = Array.from({ length: 55 }, (_, i) => ({ mark: `#${2500 + i}` }));
      const okChunked = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: manyMarks },
        { MOCK_FAIL_ONCE: '1' },
      );
      assert.equal(okChunked.status, 0, okChunked.stderr);
      assert.match(okChunked.stdout, /verified 55 unique issue mark/);
      assert.equal(fs.readFileSync(callLog, 'utf8').trim().split('\n').length, 3);

      // 3b. CLOSED:NOT_PLANNED fails closed.
      const npRes = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#1953' }, { mark: '#2521' }] },
        { MOCK_CLOSED_NP: '1953' },
      );
      assert.equal(npRes.status, 1);
      assert.match(npRes.stderr, /#1953\tCLOSED:NOT_PLANNED/);

      // 3c. CLOSED:COMPLETED fails closed.
      const compRes = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#1395' }] },
        { MOCK_CLOSED_COMPLETED: '1395' },
      );
      assert.equal(compRes.status, 1);
      assert.match(compRes.stderr, /#1395\tCLOSED:COMPLETED/);

      // 3d. UNKNOWN (null) fails closed.
      const unkRes = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#999999' }] },
        { MOCK_UNKNOWN: '999999' },
      );
      assert.equal(unkRes.status, 1);
      assert.match(unkRes.stderr, /#999999\tUNKNOWN/);

      // 3e. Malformed #0 mark fails closed at jq schema check before any GraphQL call.
      const zeroRes = runVerify({ totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#0' }] });
      assert.notEqual(zeroRes.status, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('run-engine-audit-imports.sh deduplicates PEs, runs ss-wasmgen audit-imports, writes step summary, and enforces --max-unresolved', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-audit-imports-'));
    try {
      const { mockBin } = makeFixtureRepo(tmp);
      const outTsv = path.join(tmp, 'out', 'win32-imports-audit.tsv');
      const summaryFile = path.join(tmp, 'step-summary.md');

      const ok = spawnSync('bash', [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
      });
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /3 PE images, 4 distinct Win32 imports, 2 resolved \(50\.0%\), 2 unresolved/);
      assert.ok(fs.existsSync(outTsv));

      const argvLines = fs.readFileSync(path.join(tmp, 'argv.log'), 'utf8').trim().split('\n');
      assert.equal(argvLines[0], 'audit-imports');
      const peArgs = argvLines.filter((l) => l.endsWith('.dll'));
      assert.equal(peArgs.length, 3, 'duplicate module PE paths must be deduplicated');
      assert.ok(peArgs[0].endsWith('FLEngine_x64.dll'));

      const summaryMd = fs.readFileSync(summaryFile, 'utf8');
      assert.match(summaryMd, /Win32 Import Denominator/);
      assert.match(summaryMd, /\| `all` \| 4 \| 2 \| 2 \|/);

      // --max-unresolved threshold enforcement
      const maxOk = spawnSync(
        'bash',
        [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv, '--max-unresolved', '2'],
        { encoding: 'utf8' },
      );
      assert.equal(maxOk.status, 0, maxOk.stderr);

      const maxFail = spawnSync(
        'bash',
        [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv, '--max-unresolved', '1'],
        { encoding: 'utf8' },
      );
      assert.notEqual(maxFail.status, 0);
      assert.match(maxFail.stderr, /exceed --max-unresolved 1/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('run-engine-audit-imports.sh fails closed on missing PE, path traversal in modules.tsv, or ss-wasmgen failure', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-audit-imports-fail-'));
    try {
      const { mockBin } = makeFixtureRepo(tmp);
      const outTsv = path.join(tmp, 'out.tsv');

      // 1. ss-wasmgen non-zero exit
      const failRun = spawnSync('bash', [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv], {
        encoding: 'utf8',
        env: { ...process.env, MOCK_FAIL: '1' },
      });
      assert.notEqual(failRun.status, 0);

      // 2. Path traversal in modules.tsv
      const modPath = path.join(tmp, 'lift', 'out-app', 'plugins', 'modules.tsv');
      fs.writeFileSync(modPath, 'evil.dll\t../../etc/passwd\t0x2000000\t--pdata\t\n');
      const travRun = spawnSync('bash', [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv], {
        encoding: 'utf8',
      });
      assert.notEqual(travRun.status, 0);
      assert.match(travRun.stderr, /unsafe PE path/);

      // 3. Missing module PE file
      fs.writeFileSync(modPath, 'missing.dll\tlift/out-plugins/missing.dll\t0x2000000\t--pdata\t\n');
      const missRun = spawnSync('bash', [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv], {
        encoding: 'utf8',
      });
      assert.notEqual(missRun.status, 0);
      assert.match(missRun.stderr, /missing module PE/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
