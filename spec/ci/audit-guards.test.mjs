// spec/ci/audit-guards.test.mjs
// Behavioral & structural CI tests for:
// 1) Live E2E expectFail closed-issue auditing in ci.yml (E2E-04: COMPLETED and NOT_PLANNED blocked across scenarios/** & features/**/*.tsv).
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

function extractRunScripts(jobYaml) {
  const lines = jobYaml.replace(/\r\n/g, '\n').split('\n');
  const scripts = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (!/^\s+run:\s*\|\s*$/.test(lines[idx])) continue;
    const runIndent = lines[idx].length - lines[idx].trimStart().length;
    const body = [];
    for (let i = idx + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() !== '' && line.length - line.trimStart().length <= runIndent) {
        idx = i - 1;
        break;
      }
      body.push(line.slice(runIndent + 2));
      if (i === lines.length - 1) idx = i;
    }
    scripts.push(body.join('\n'));
  }
  assert.ok(scripts.length > 0, 'expected at least one multiline run: | block in job YAML');
  return scripts;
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
    assert.equal(
      /2>\/dev\/null|\|\|\s*true\b/.test(scanJob),
      false,
      'audit-expect-fail-scan must not swallow grep errors fail-open',
    );
    assert.equal(/:\s*write\b/.test(scanJob), false, 'audit-expect-fail-scan must be strictly read-only');
    assert.match(scanJob, /LC_ALL=C/, 'audit-expect-fail-scan must run grep under LC_ALL=C');
    assert.match(
      scanJob,
      /grep -ahPzo/,
      'audit-expect-fail-scan must pass -a to grep so non-UTF-8 bytes never drop marks',
    );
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
      'audit-expect-fail job must verify scanned marks against live GitHub GraphQL',
    );
    assert.match(auditJob, /\.state\s*!=\s*"OPEN"/, 'audit-expect-fail job must reject any non-OPEN state');

    const tier0Job = extractYamlBlock(ciRaw, /^  tier0:\s*$/, 2);
    assert.match(tier0Job, /- audit-expect-fail/, 'tier0 must depend on audit-expect-fail');
    assert.match(tier0Job, /needs\.audit-expect-fail\.result == 'success'/);

    const depCallJob = extractYamlBlock(dispatchRaw, /^  dependabot-ci:\s*$/, 2);
    assert.match(depCallJob, /issues:\s*read/, 'dispatch.yml dependabot-ci must grant issues: read for workflow_call');
    assert.equal(/:\s*write\b/.test(depCallJob), false, 'dispatch.yml dependabot-ci must remain strictly read-only');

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

  it('ci.yml audit-expect-fail-scan & audit-expect-fail scripts capture multi-mark TSV & backtick spellings, reject non-literal/computed syntax & symlinks, and enforce OPEN/CLOSED/UNKNOWN/retry/chunking with mock gh', () => {
    const ciRaw = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8');
    const scanScripts = extractRunScripts(extractYamlBlock(ciRaw, /^  audit-expect-fail-scan:\s*$/, 2));
    assert.equal(scanScripts.length, 2, 'audit-expect-fail-scan must have syntax validation + pure-data scan steps');
    const runScan = (cwd, env) => {
      for (const script of scanScripts) {
        const res = spawnSync('bash', ['-c', script], { cwd, env, encoding: 'utf8' });
        if (res.status !== 0) return res;
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const [verifyScript] = extractRunScripts(extractYamlBlock(ciRaw, /^  audit-expect-fail:\s*$/, 2));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-audit-ci-beh-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const runnerTmp = path.join(tmp, 'runner-temp');
      const scanArtDir = path.join(runnerTmp, 'expect-fail-scan');
      const mockBin = path.join(tmp, 'mock-bin');
      fs.mkdirSync(path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'tools', 'e2e', 'features', 'generated'), { recursive: true });
      fs.mkdirSync(scanArtDir, { recursive: true });
      fs.mkdirSync(mockBin, { recursive: true });

      // 1. Pure-data scan captures multiline arrays, backtick scenario/TSV literals, non-_generate.mjs _*.mjs helpers (while skipping _generate.mjs), non-UTF-8/NUL bytes, bare multi-mark TSV cells (#2521 #1953 / #2074, #1409), and ignores prose-only refs.
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', '_generate.mjs'),
        "export const IGNORED_GENERATOR_SAMPLE = { expectFail: '#1315' };\n",
      );
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', '_helper.mjs'),
        "export const HELPER_DEFAULTS = { expectFail: '#2600' };\n",
      );
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', 'a.mjs'),
        "export default { expectFail:\n  ['#2521', 'new'], expectStop: '#2242' };\n",
      );
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', 'backtick.mjs'),
        'export default { expectFail: `#2039` };\n',
      );
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', 'non-utf8.mjs'),
        Buffer.concat([
          Buffer.from([0xff, 0xfe, 0x00, 0x80]),
          Buffer.from(" // non-UTF-8 bytes must not hide mark\nexport default { expectFail: '#2074' };\n"),
        ]),
      );
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'features', 'sample.tsv'),
        [
          'id\texpectFail\tnote',
          'foo/bar\t#2521 #1953\tnot in this build (#1409) and prose (#1386)',
          'foo/baz\t#2074, #1527\tinline `#1529`',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(repoDir, 'tools', 'e2e', 'features', 'generated', 'sub.tsv'),
        'id\tnote\nfoo/sub\texpectFail: #1569 #1635\n',
      );
      const scanEnv = { ...process.env, RUNNER_TEMP: runnerTmp };
      const scanRes = runScan(repoDir, scanEnv);
      assert.equal(scanRes.status, 0, scanRes.stderr);
      const scanned = JSON.parse(fs.readFileSync(path.join(runnerTmp, 'expect-fail-scan.json'), 'utf8'));
      assert.equal(scanned.totalFiles, 4);
      assert.equal(scanned.totalFeatureFiles, 2);
      assert.deepEqual(
        scanned.issueMarks.map((x) => x.mark),
        ['#1409', '#1527', '#1529', '#1569', '#1635', '#1953', '#2039', '#2074', '#2242', '#2521', '#2600'],
      );

      // 1b. Non-literal / indirection / concat / template-expression / quoted key / dot-or-subscript assignment / URL-same-line / ANY computed object key fail closed!
      const badSpellings = [
        'const M = "#1953";\nexport default { expectFail: M };\n',
        "export default { expectFail: '#' + '1953' };\n",
        'const n = 1953;\nexport default { expectFail: `#${n}` };\n',
        "export default { expectFail: ['#2521', SOME_VAR] };\n",
        "export default { 'expectFail': '#1953' };\n",
        'export default { "expectStop": "#1953" };\n',
        'export default { `expectFail`: "#1953" };\n',
        "const s = { id: 'a' };\ns.expectFail = '#1953';\nexport default s;\n",
        "const s = { id: 'a' };\ns['expectFail'] = '#1953';\nexport default s;\n",
        "export default { id: 'https://example.invalid/x', expectFail: SOME };\n",
        "const K = 'expectFail';\nexport default { id: 'https://example.invalid/x', [K]: '#1953' };\n",
        "export default { ['expectFail']: '#1953' };\n",
        "const K = 'expectFail';\nexport default { [K]: '#1953' };\n",
        "export default { id: 'x', ['expect' + 'Fail']: '#1953' };\n",
        "const K = 'expectFail';\nexport default {\n  id: 'x',\n  [K]: '#1953',\n};\n",
        "export default { expectFail: '#2521', expectStop: SOME_STOP };\n",
        "export default defineScenario({ expect\\u0046ail: '#1953' });\n",
        "export default defineScenario({ 'expect\\u0046ail': '#1953' });\n",
        "export default defineScenario({ '\\u0065xpectFail': '#1953' });\n",
        "export default defineScenario({ 'expect\\x46ail': '#1953' });\n",
        "export default defineScenario({ expect\\u{46}ail: '#1953' });\n",
        "const K = 'expect' + 'Fail';\nconst o = { id: 'a/b' };\no[K] = '#1953';\nexport default defineScenario(o);\n",
        "const K = 'expect' + 'Fail';\nconst o = { id: 'a/b' };\no[K] = '#1953';\nexport default defineScenario({ ...o });\n",
        "const extra = Object.fromEntries([['expect' + 'Fail', '#1953']]);\nexport default defineScenario({ id: 'a/b', ...extra });\n",
        "const ks = ['expect' + 'Fail'];\nexport default defineScenario({ id: 'a/b', [ks[0]]: '#1953' });\n",
        "const ks = ['expect' + 'Fail'];\nexport default defineScenario({\n  id: 'a/b',\n  [ks[0]]: '#1953',\n});\n",
        "export default defineScenario({ ...Object.fromEntries([['expect' + 'Fail', '#1953']]) });\n",
        'export default defineScenario({ ...Object.assign({}, { a: 1 }) });\n',
        "export default defineScenario({ 'expect\\\nFail': '#1953' });\n",
      ];
      const badFile = path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', 'bad-spelling.mjs');
      for (const content of badSpellings) {
        fs.writeFileSync(badFile, content);
        const badRes = runScan(repoDir, scanEnv);
        assert.notEqual(
          badRes.status,
          0,
          `expected non-literal/computed/obfuscated expectFail to fail closed: ${content}`,
        );
        assert.ok(
          badRes.stderr.includes('bad-spelling.mjs'),
          `expected failure stderr to name bad-spelling.mjs, got: ${badRes.stderr}`,
        );
      }
      fs.unlinkSync(badFile);

      // 1b2. Any non-.mjs regular file under tools/e2e/scenarios/ fails closed.
      const nonMjs = path.join(repoDir, 'tools', 'e2e', 'scenarios', 'plugins', 'hidden.js');
      fs.writeFileSync(nonMjs, "export const BASE = { expectFail: '#1953' };\n");
      const nonMjsRes = runScan(repoDir, scanEnv);
      assert.notEqual(nonMjsRes.status, 0, 'non-.mjs file under tools/e2e/scenarios/ must fail closed');
      fs.unlinkSync(nonMjs);

      // 1c. grep error (exit >= 2) must fail closed instead of emitting empty issueMarks.
      const errBin = path.join(tmp, 'err-grep-bin');
      fs.mkdirSync(errBin, { recursive: true });
      fs.writeFileSync(
        path.join(errBin, 'grep'),
        '#!/usr/bin/env bash\necho "grep: simulated I/O error" >&2\nexit 2\n',
      );
      fs.chmodSync(path.join(errBin, 'grep'), 0o755);
      const grepErrRes = runScan(repoDir, { ...scanEnv, PATH: `${errBin}:${process.env.PATH}` });
      assert.notEqual(grepErrRes.status, 0, 'grep exit 2 must fail closed, never emit empty issueMarks');

      // 2. Symlinks under scenarios/ or features/ fail closed.
      fs.symlinkSync(
        path.join(repoDir, 'tools', 'e2e', 'features', 'sample.tsv'),
        path.join(repoDir, 'tools', 'e2e', 'features', 'link.tsv'),
      );
      const symRes = runScan(repoDir, scanEnv);
      assert.notEqual(symRes.status, 0, 'symlink inside features/ must fail closed');
      fs.unlinkSync(path.join(repoDir, 'tools', 'e2e', 'features', 'link.tsv'));

      // 3. Mock gh tests OPEN pass + transient retry + 50-issue GraphQL chunking + CLOSED(NOT_PLANNED/COMPLETED)/UNKNOWN/#0 rejections.
      const callLog = path.join(tmp, 'gh-calls.log');
      const mockGh = path.join(mockBin, 'gh');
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
if [ "\${MOCK_GQL_ERROR:-0}" = "1" ]; then
  printf '{"data":{"repository":{"i999999":null}},"errors":[{"type":"NOT_FOUND","message":"Could not resolve to an Issue with the number of 999999."}]}\\n' >&2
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

      const manyMarks = Array.from({ length: 55 }, (_, i) => ({ mark: `#${2500 + i}` }));
      const okChunked = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: manyMarks },
        { MOCK_FAIL_ONCE: '1' },
      );
      assert.equal(okChunked.status, 0, okChunked.stderr);
      assert.match(okChunked.stdout, /verified 55 unique issue mark/);
      assert.equal(fs.readFileSync(callLog, 'utf8').trim().split('\n').length, 3);

      const npRes = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#1953' }, { mark: '#2521' }] },
        { MOCK_CLOSED_NP: '1953' },
      );
      assert.equal(npRes.status, 1);
      assert.match(npRes.stderr, /#1953\tCLOSED:NOT_PLANNED/);

      const compRes = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#1395' }] },
        { MOCK_CLOSED_COMPLETED: '1395' },
      );
      assert.equal(compRes.status, 1);
      assert.match(compRes.stderr, /#1395\tCLOSED:COMPLETED/);

      const unkRes = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#999999' }] },
        { MOCK_UNKNOWN: '999999' },
      );
      assert.equal(unkRes.status, 1);
      assert.match(unkRes.stderr, /#999999\tUNKNOWN/);

      // Live gh api graphql returns non-zero with GraphQL NOT_FOUND errors on nonexistent issues -> fails closed after retries.
      const gqlErrRes = runVerify(
        { totalFiles: 10, totalFeatureFiles: 2, issueMarks: [{ mark: '#999999' }] },
        { MOCK_GQL_ERROR: '1' },
      );
      assert.equal(gqlErrRes.status, 1);
      assert.equal(fs.readFileSync(callLog, 'utf8').trim().split('\n').length, 3);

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

      const failRun = spawnSync('bash', [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv], {
        encoding: 'utf8',
        env: { ...process.env, MOCK_FAIL: '1' },
      });
      assert.notEqual(failRun.status, 0);

      const modPath = path.join(tmp, 'lift', 'out-app', 'plugins', 'modules.tsv');
      fs.writeFileSync(modPath, 'evil.dll\t../../etc/passwd\t0x2000000\t--pdata\t\n');
      const travRun = spawnSync('bash', [AUDIT_IMPORTS_SH, '--root', tmp, '--bin', mockBin, '--out', outTsv], {
        encoding: 'utf8',
      });
      assert.notEqual(travRun.status, 0);
      assert.match(travRun.stderr, /unsafe PE path/);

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
