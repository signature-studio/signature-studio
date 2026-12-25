import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WF_DIR = path.join(REPO, '.github', 'workflows');
const ACT_DIR = path.join(REPO, '.github', 'actions');

/**
 * Minimal real YAML parser covering the full subset used by GitHub Actions workflows, composite
 * actions, Dependabot configs, and actions.lock (block mappings/sequences, quoted scalars,
 * literal/folded block scalars, inline flow sequences/maps, comments, and line metadata).
 */
export function parseYaml(text) {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');

  function stripComment(s) {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === "'" && !inDouble) {
        if (inSingle && s[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = !inSingle;
        }
      } else if (ch === '"' && !inSingle) {
        if (inDouble && ch === '"' && s[i - 1] === '\\') continue;
        inDouble = !inDouble;
      } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(s[i - 1]))) {
        return s.slice(0, i).trimEnd();
      }
    }
    return s.trimEnd();
  }

  function parseScalar(raw) {
    const s = stripComment(raw).trim();
    if (s === '' || s === 'null' || s === '~') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s === '{}') return {};
    if (s === '[]') return [];
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
      return s.slice(1, -1).replace(/''/g, "'");
    }
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return [];
      return splitFlow(inner).map((item) => parseScalar(item));
    }
    if (s.startsWith('{') && s.endsWith('}')) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return {};
      const out = {};
      for (const pair of splitFlow(inner)) {
        const idx = findColon(pair);
        if (idx === -1) throw new Error(`Invalid flow map entry: ${pair}`);
        const k = String(parseScalar(pair.slice(0, idx)));
        out[k] = parseScalar(pair.slice(idx + 1));
      }
      return out;
    }
    if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s)) return Number(s);
    return s;
  }

  function splitFlow(str) {
    const parts = [];
    let cur = '';
    let inS = false;
    let inD = false;
    let depth = 0;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      if (ch === "'" && !inD) inS = !inS;
      else if (ch === '"' && !inS && str[i - 1] !== '\\') inD = !inD;
      else if (!inS && !inD) {
        if (ch === '[' || ch === '{') depth += 1;
        else if (ch === ']' || ch === '}') depth -= 1;
        else if (ch === ',' && depth === 0) {
          parts.push(cur);
          cur = '';
          continue;
        }
      }
      cur += ch;
    }
    if (cur.trim() !== '') parts.push(cur);
    return parts;
  }

  function findColon(s) {
    let inS = false;
    let inD = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === "'" && !inD) inS = !inS;
      else if (ch === '"' && !inS && s[i - 1] !== '\\') inD = !inD;
      else if (ch === ':' && !inS && !inD && (i + 1 === s.length || /\s/.test(s[i + 1]))) {
        return i;
      }
    }
    return -1;
  }

  function nextNonEmpty(from) {
    for (let i = from; i < rawLines.length; i += 1) {
      const trimmed = rawLines[i].trim();
      if (trimmed !== '' && !trimmed.startsWith('#')) return i;
    }
    return rawLines.length;
  }

  function indentOf(i) {
    const m = /^ */.exec(rawLines[i]);
    return m ? m[0].length : 0;
  }

  function parseBlockScalar(startLine, parentIndent, indicator) {
    const folded = indicator.startsWith('>');
    const chompStrip = indicator.includes('-');
    const lines = [];
    let blockIndent = null;
    let i = startLine;
    while (i < rawLines.length) {
      const line = rawLines[i];
      if (line.trim() === '') {
        lines.push('');
        i += 1;
        continue;
      }
      const ind = indentOf(i);
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      lines.push(line.slice(Math.min(blockIndent, ind)));
      i += 1;
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const joined = folded ? lines.join(' ').trim() : lines.join('\n') + (chompStrip ? '' : '\n');
    return { value: joined, next: i };
  }

  function parseNode(start, minIndent) {
    const idx = nextNonEmpty(start);
    if (idx >= rawLines.length) return { value: null, next: rawLines.length };
    const ind = indentOf(idx);
    if (ind < minIndent) return { value: null, next: idx };
    const trimmed = rawLines[idx].slice(ind);
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      return parseSequence(idx, ind);
    }
    return parseMapping(idx, ind);
  }

  function parseSequence(start, seqIndent) {
    const arr = [];
    let i = start;
    while (i < rawLines.length) {
      i = nextNonEmpty(i);
      if (i >= rawLines.length) break;
      const ind = indentOf(i);
      if (ind < seqIndent) break;
      if (ind > seqIndent) throw new Error(`Unexpected sequence indentation at line ${i + 1}`);
      const rest = rawLines[i].slice(ind);
      if (rest !== '-' && !rest.startsWith('- ')) break;
      const afterDash = rest.slice(1).trimStart();
      if (afterDash === '' || afterDash.startsWith('#')) {
        const child = parseNode(i + 1, seqIndent + 1);
        arr.push(child.value);
        i = child.next;
        continue;
      }
      const colonIdx = findColon(afterDash);
      if (colonIdx !== -1) {
        const itemIndent = ind + 2;
        const obj = {};
        const key = String(parseScalar(afterDash.slice(0, colonIdx)));
        const valRaw = afterDash.slice(colonIdx + 1).trim();
        const valNoComment = stripComment(valRaw).trim();
        if (/^[|>][-+0-9]*$/.test(valNoComment)) {
          const b = parseBlockScalar(i + 1, itemIndent, valNoComment);
          obj[key] = b.value;
          i = b.next;
        } else if (valNoComment === '') {
          const nextIdx = nextNonEmpty(i + 1);
          if (nextIdx < rawLines.length && indentOf(nextIdx) > itemIndent) {
            const child = parseNode(nextIdx, itemIndent + 1);
            obj[key] = child.value;
            i = child.next;
          } else {
            obj[key] = null;
            i += 1;
          }
        } else {
          obj[key] = parseScalar(valRaw);
          i += 1;
        }
        const more = parseMapping(i, itemIndent, obj);
        arr.push(more.value);
        i = more.next;
      } else {
        arr.push(parseScalar(afterDash));
        i += 1;
      }
    }
    return { value: arr, next: i };
  }

  function parseMapping(start, mapIndent, target = {}) {
    let i = start;
    while (i < rawLines.length) {
      i = nextNonEmpty(i);
      if (i >= rawLines.length) break;
      const ind = indentOf(i);
      if (ind < mapIndent) break;
      if (ind > mapIndent) throw new Error(`Unexpected mapping indentation at line ${i + 1}`);
      const content = rawLines[i].slice(ind);
      if (content === '-' || content.startsWith('- ')) break;
      const colonIdx = findColon(content);
      if (colonIdx === -1) throw new Error(`Expected key: value at line ${i + 1}: ${content}`);
      const key = String(parseScalar(content.slice(0, colonIdx)));
      const valRaw = content.slice(colonIdx + 1).trim();
      const valNoComment = stripComment(valRaw).trim();
      if (/^[|>][-+0-9]*$/.test(valNoComment)) {
        const b = parseBlockScalar(i + 1, mapIndent, valNoComment);
        target[key] = b.value;
        i = b.next;
      } else if (valNoComment === '') {
        const nextIdx = nextNonEmpty(i + 1);
        if (nextIdx < rawLines.length && indentOf(nextIdx) > mapIndent) {
          const child = parseNode(nextIdx, mapIndent + 1);
          target[key] = child.value;
          i = child.next;
        } else if (
          nextIdx < rawLines.length &&
          indentOf(nextIdx) === mapIndent &&
          (rawLines[nextIdx].slice(mapIndent) === '-' || rawLines[nextIdx].slice(mapIndent).startsWith('- '))
        ) {
          const child = parseSequence(nextIdx, mapIndent);
          target[key] = child.value;
          i = child.next;
        } else {
          target[key] = null;
          i += 1;
        }
      } else {
        target[key] = parseScalar(valRaw);
        i += 1;
      }
    }
    return { value: target, next: i };
  }

  const parsed = parseNode(0, 0);
  return parsed.value ?? {};
}

function collectWorkflowFiles() {
  return fs
    .readdirSync(WF_DIR)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .sort();
}

function collectActionFiles() {
  return fs
    .readdirSync(ACT_DIR)
    .map((d) => path.join(ACT_DIR, d, 'action.yml'))
    .filter((p) => fs.existsSync(p))
    .sort();
}

function iterSteps(doc) {
  const steps = [];
  if (doc?.jobs && typeof doc.jobs === 'object') {
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      if (job?.uses) steps.push({ scope: `job:${jobId}`, uses: job.uses, jobLevel: true });
      for (const step of job?.steps ?? []) {
        steps.push({ scope: `job:${jobId}`, ...step, jobLevel: false });
      }
    }
  }
  for (const step of doc?.runs?.steps ?? []) {
    steps.push({ scope: 'composite', ...step, jobLevel: false });
  }
  return steps;
}

describe('Harness V3 GitHub Actions topology & supply-chain invariants (parsed YAML)', () => {
  const wfFiles = collectWorkflowFiles();
  const actionFiles = collectActionFiles();
  const lockText = fs.readFileSync(path.join(WF_DIR, 'actions.lock'), 'utf8');
  const lockDoc = parseYaml(lockText);

  it('contains the exact 6 V3 workflows and zero retired V2 workflows', () => {
    assert.deepEqual(wfFiles, ['ci.yml', 'dispatch.yml', 'pm.yml', 'quarantine.yml', 'review.yml', 'worker.yml']);
    for (const retired of ['app-ci.yml', 'engine-build.yml', 'agent-v2.yml', 'pr-review.yml', 'pm-triage.yml']) {
      assert.equal(fs.existsSync(path.join(WF_DIR, retired)), false, `retired workflow still present: ${retired}`);
    }
    assert.equal(fs.existsSync(path.join(REPO, 'tools', 'harness-v2')), false, 'tools/harness-v2 must be deleted');
  });

  it('enforces Path B trigger topology (sole issue_comment = dispatch.yml; zero HRN-03 issue triggers)', () => {
    const expectedTriggers = {
      'ci.yml': ['merge_group', 'pull_request', 'push', 'workflow_call'],
      'dispatch.yml': ['issue_comment'],
      'pm.yml': ['workflow_call'],
      'quarantine.yml': ['pull_request', 'workflow_dispatch'],
      'review.yml': ['pull_request', 'workflow_call'],
      'worker.yml': ['workflow_call'],
    };

    for (const file of wfFiles) {
      const raw = fs.readFileSync(path.join(WF_DIR, file), 'utf8');
      const doc = parseYaml(raw);
      assert.equal(typeof doc.on, 'object', `${file}: on must be a block mapping`);
      const events = Object.keys(doc.on).sort();
      assert.deepEqual(events, expectedTriggers[file], `${file}: unexpected on: triggers`);
      for (const forbidden of ['workflow_run', 'schedule', 'pull_request_target']) {
        assert.equal(Object.hasOwn(doc.on, forbidden), false, `${file}: forbidden trigger ${forbidden}`);
      }
      // L-101 block-style YAML check
      assert.equal(/^(?:on|jobs):\s*[[{]/m.test(raw), false, `${file}: flow-style on:/jobs: forbidden (L-101)`);
    }

    const dispatchDoc = parseYaml(fs.readFileSync(path.join(WF_DIR, 'dispatch.yml'), 'utf8'));
    assert.match(
      String(dispatchDoc.jobs?.parse?.if ?? ''),
      /oc-bridge-for-signature-studio\[bot\]/,
      'dispatch.yml parse job must gate on oc-bridge bot login',
    );
    assert.match(
      String(dispatchDoc.jobs?.parse?.if ?? ''),
      /<!-- harness-v3:dispatch /,
      'dispatch.yml parse job must gate on harness-v3:dispatch marker',
    );
    assert.deepEqual(Object.keys(dispatchDoc.permissions ?? {}), [], 'dispatch.yml top-level permissions must be {}');
  });

  it('ci.yml emits exact ruleset #28476868 required check names and hardened deploy-prod', async () => {
    const ci = parseYaml(fs.readFileSync(path.join(WF_DIR, 'ci.yml'), 'utf8'));
    const jobNames = Object.values(ci.jobs).map((j) => j.name);
    assert.ok(jobNames.includes('Merge Gate (app-ci)'), 'ci.yml must emit exact job name "Merge Gate (app-ci)"');
    assert.ok(
      jobNames.includes('Merge Gate (engine-build)'),
      'ci.yml must emit exact job name "Merge Gate (engine-build)"',
    );
    assert.deepEqual(ci.jobs['deploy-prod'].permissions, { contents: 'read', actions: 'read' });
    const deployIf = String(ci.jobs['deploy-prod'].if ?? '');
    assert.match(deployIf, /needs\.tier0\.result == 'success'/);
    assert.match(deployIf, /needs\.plan\.outputs\.skip_tier1 == 'true'/);
    assert.match(deployIf, /needs\.e2e\.result == 'success' && needs\.perf-gate\.result == 'success'/);
    const { TIER1_E2E_CHECKS } = await import('../../tools/harness/auto-merge-gate.mjs');
    const e2eShards = ci.jobs.e2e?.strategy?.matrix?.include ?? [];
    assert.equal(e2eShards.length, 10, 'ci.yml e2e matrix must run 10 balanced parallel shards');
    assert.deepEqual(
      e2eShards.map((s) => `Tier-1 E2E (${s.name})`),
      [...TIER1_E2E_CHECKS],
      'ci.yml e2e matrix shard names must match TIER1_E2E_CHECKS verbatim',
    );
    const shardGroups = new Map();
    for (const s of e2eShards) {
      const m = /^--scenarios (\S+) --displays (\S+) --shard ([1-9])\/([2-9])$/.exec(String(s.args ?? ''));
      assert.ok(m, `e2e shard ${s.name} must pass exact --scenarios/--displays/--shard i/n args`);
      const [, set, display, idxStr, totalStr] = m;
      const key = `${set}:${display}`;
      const list = shardGroups.get(key) ?? [];
      list.push({ name: s.name, i: Number(idxStr), n: Number(totalStr) });
      shardGroups.set(key, list);
    }
    for (const [key, shards] of shardGroups) {
      const n = shards[0].n;
      assert.equal(shards.length, n, `${key} shard count must equal divisor ${n}`);
      assert.deepEqual(
        shards.map((s) => `${s.i}/${s.n}`),
        Array.from({ length: n }, (_, k) => `${k + 1}/${n}`),
        `${key} must partition 1/${n}..${n}/${n} without gaps or duplicates`,
      );
    }
    // OPFS .crswap co-sharding invariant: delivery/lazy-all-in-engine must share a smoke-dpr1 shard with
    // delivery/stored-copy-current so background startLazy() completes before stored-copy-current scans OPFS.
    const { loadLegacySet } = await import('../../tools/e2e/run.mjs');
    const { parseShard, planScenarios, rowsFor } = await import('../../tools/e2e/lib/plan.mjs');
    const smokeAll = await loadLegacySet('smoke');
    const dpr1Shards = shardGroups.get('smoke:4k-dpr1') ?? [];
    const shardOfScenario = new Map();
    for (const s of dpr1Shards) {
      const picked = planScenarios(smokeAll, { shard: parseShard(`${s.i}/${s.n}`) });
      const ids = rowsFor('4k-dpr1', picked).flatMap((r) => r.items.map((it) => it.sc.id));
      for (const id of ids) shardOfScenario.set(id, s.name);
    }
    assert.ok(
      shardOfScenario.has('delivery/lazy-all-in-engine'),
      'smoke:4k-dpr1 must include delivery/lazy-all-in-engine',
    );
    assert.ok(
      shardOfScenario.has('delivery/stored-copy-current'),
      'smoke:4k-dpr1 must include delivery/stored-copy-current',
    );
    assert.equal(
      shardOfScenario.get('delivery/lazy-all-in-engine'),
      shardOfScenario.get('delivery/stored-copy-current'),
      'delivery/lazy-all-in-engine and delivery/stored-copy-current must land in the same smoke-dpr1 shard',
    );
    const deployRuns = (ci.jobs['deploy-prod'].steps ?? []).map((s) => s.run ?? '');
    assert.ok(
      deployRuns.some((r) => r.includes('tools/harness/post-deploy-check.sh')),
      'deploy-prod must run tools/harness/post-deploy-check.sh (LIVE-01)',
    );
    const deployAction = parseYaml(fs.readFileSync(path.join(ACT_DIR, 'deploy-worker', 'action.yml'), 'utf8'));
    const actionRuns = (deployAction.runs?.steps ?? []).map((s) => s.run ?? '');
    assert.ok(actionRuns.some((r) => r.includes('tools/harness/verify-deploy-head.sh')));
    assert.ok(actionRuns.some((r) => r.includes('ss-build upload --no-prune')));
  });

  it('locks 100% of external uses: to immutable 40-char SHAs + owner/repo IDs in actions.lock and unifies download-artifact v8.0.2 (DLV-06)', () => {
    assert.equal(lockDoc.version, 'v0.0.3', 'actions.lock must use v0.0.3 schema');
    const lockedDeps = lockDoc.dependencies ?? {};
    const depKeys = Object.keys(lockedDeps);
    assert.ok(depKeys.length >= 6, 'actions.lock must list pinned dependencies');
    for (const [depKey, meta] of Object.entries(lockedDeps)) {
      assert.match(String(meta?.commit ?? ''), /^sha1-[0-9a-f]{40}$/, `actions.lock ${depKey}: missing 40-char sha1`);
      assert.ok(Number.isInteger(meta?.owner_id) && meta.owner_id > 0, `actions.lock ${depKey}: missing owner_id`);
      assert.ok(Number.isInteger(meta?.repo_id) && meta.repo_id > 0, `actions.lock ${depKey}: missing repo_id`);
      assert.doesNotMatch(
        String(meta?.ref ?? ''),
        /^(main|master|HEAD)$/,
        `actions.lock ${depKey}: branch ref forbidden`,
      );
    }

    const lockedWorkflows = lockDoc.workflows ?? {};
    assert.deepEqual(
      Object.keys(lockedWorkflows).sort(),
      wfFiles.map((f) => `.github/workflows/${f}`).sort(),
      'actions.lock workflows map must match the exact 6 V3 workflows',
    );

    const normalizeDep = (ref) => ref.replace(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/[^@]+(@.+)$/, '$1$2');
    const actionDeps = new Map();
    for (const fullPath of actionFiles) {
      const rel = path.relative(REPO, fullPath);
      const doc = parseYaml(fs.readFileSync(fullPath, 'utf8'));
      const deps = new Set();
      for (const step of iterSteps(doc)) {
        if (!step.uses) continue;
        const ref = String(step.uses).trim();
        assert.doesNotMatch(
          ref,
          /@[0-9a-f]{40}$/,
          `${rel}: bare SHA conflicts with actions.lock (causes startup_failure)`,
        );
        const base = normalizeDep(ref);
        assert.ok(
          Object.hasOwn(lockedDeps, base),
          `${rel} (${step.scope}): external action ${ref} not locked in actions.lock`,
        );
        if (base.startsWith('actions/download-artifact@')) {
          assert.equal(base, 'actions/download-artifact@v8.0.2', `${rel}: download-artifact must be unified on v8.0.2`);
        }
        deps.add(base);
      }
      actionDeps.set(path.basename(path.dirname(fullPath)), deps);
    }

    for (const file of wfFiles) {
      const fullPath = path.join(WF_DIR, file);
      const rel = path.relative(REPO, fullPath);
      const doc = parseYaml(fs.readFileSync(fullPath, 'utf8'));
      const expected = new Set();
      for (const step of iterSteps(doc)) {
        if (!step.uses) continue;
        const ref = String(step.uses).trim();
        if (ref.startsWith('$/')) {
          assert.match(ref, /^\$\/\.github\/actions\/[A-Za-z0-9_.-]+$/, `${rel}: invalid local action ${ref}`);
          const actName = ref.slice('$/'.length + '.github/actions/'.length);
          assert.ok(actionDeps.has(actName), `${rel}: local action missing on disk: ${ref}`);
          for (const d of actionDeps.get(actName)) expected.add(d);
          continue;
        }
        if (ref.startsWith('./.github/workflows/')) {
          assert.equal(file, 'dispatch.yml', `${rel}: reusable workflow call only allowed in dispatch.yml`);
          assert.ok(fs.existsSync(path.join(REPO, ref.slice(2))), `${rel}: target workflow missing: ${ref}`);
          continue;
        }
        assert.doesNotMatch(
          ref,
          /@[0-9a-f]{40}$/,
          `${rel}: bare SHA conflicts with actions.lock (causes startup_failure)`,
        );
        const base = normalizeDep(ref);
        assert.ok(
          Object.hasOwn(lockedDeps, base),
          `${rel} (${step.scope}): external action ${ref} not locked in actions.lock`,
        );
        if (base.startsWith('actions/download-artifact@')) {
          assert.equal(base, 'actions/download-artifact@v8.0.2', `${rel}: download-artifact must be unified on v8.0.2`);
        }
        expected.add(base);
      }
      assert.deepEqual(
        [...(lockedWorkflows[rel] ?? [])].sort(),
        [...expected].sort(),
        `actions.lock workflow entry for ${rel} must match exact direct + transitive external uses`,
      );
    }
  });

  it('enforces least privilege (zero github.token write, job-scoped OIDC only) and short script-backed run: steps (HRN-14/15/25)', () => {
    const allowedOidc = {
      'worker.yml': new Set(['worker']),
      'review.yml': new Set(['llm-review']),
      'pm.yml': new Set(['pm-plan']),
      'dispatch.yml': new Set(['worker', 'pm', 'review-recheck']),
    };

    const allFiles = [...wfFiles.map((f) => path.join(WF_DIR, f)), ...actionFiles];
    for (const fullPath of allFiles) {
      const rel = path.relative(REPO, fullPath);
      const bn = path.basename(fullPath);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const doc = parseYaml(raw);

      assert.equal(raw.includes('tools/harness-v2/'), false, `${rel}: stale tools/harness-v2/ reference`);
      assert.doesNotMatch(
        raw,
        /\b(?:vst-ext|HIT_VST)\b|mt1\/plugin-worker|lift\/harness\/vst3a/,
        `${rel}: stale retired Option-A plugin-worker/vst-ext reference (PR #2269)`,
      );
      assert.equal(
        /hashFiles\([^)]*'lift\/\*\*'\s*,\s*'ci\/\*\*'/.test(raw),
        false,
        `${rel}: duplicated engine-bundle hashFiles(...) must use tools/harness/bundle-cache-key.sh (HRN-14)`,
      );

      // Permissions check
      if (doc.permissions && typeof doc.permissions === 'object') {
        for (const [scope, level] of Object.entries(doc.permissions)) {
          assert.notEqual(level, 'write', `${rel}: top-level ${scope}: write forbidden`);
        }
      }
      for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
        for (const [scope, level] of Object.entries(job?.permissions ?? {})) {
          if (scope === 'id-token' && level === 'write') {
            assert.ok(allowedOidc[bn]?.has(jobId), `${rel}: id-token: write not allowed on job ${jobId}`);
          } else {
            assert.notEqual(level, 'write', `${rel}: job ${jobId} ${scope}: write forbidden (L-109)`);
          }
        }
      }

      // Inline run: structural limits
      for (const step of iterSteps(doc)) {
        if (typeof step.run !== 'string') continue;
        const lines = step.run.replace(/\n$/, '').split('\n');
        assert.ok(lines.length <= 15, `${rel} (${step.scope}): run: exceeds 15 lines (${lines.length})`);
        for (const l of lines) {
          assert.ok(l.length <= 220, `${rel} (${step.scope}): run: line exceeds 220 chars (${l.length})`);
          assert.equal(
            l.includes('${{'),
            false,
            `${rel} (${step.scope}): direct \${{ }} inside run: forbidden (HRN-25)`,
          );
        }
        if (/\|\s*tee\b/.test(step.run)) {
          assert.match(
            step.run,
            /\bset\s+(?:-[A-Za-z]*o\s+pipefail|-o\s+pipefail)\b/,
            `${rel} (${step.scope}): piped tee in run: must enable set -o pipefail to propagate failures`,
          );
        }
      }
    }
  });

  it('dependabot.yml includes /pm-work/project-bridge npm and guard/deploy-lint.sh exits 0', () => {
    const dep = parseYaml(fs.readFileSync(path.join(REPO, '.github', 'dependabot.yml'), 'utf8'));
    const dirs = (dep.updates ?? []).map((u) => `${u['package-ecosystem']}:${u.directory}`);
    assert.ok(dirs.includes('github-actions:/'));
    assert.ok(dirs.includes('cargo:/lift'));
    assert.ok(dirs.includes('npm:/app'));
    assert.ok(dirs.includes('npm:/pm-work/project-bridge'));

    const res = spawnSync('bash', [path.join(REPO, 'guard', 'deploy-lint.sh')], {
      cwd: REPO,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
  });

  it('composite actions declare using: composite with zero nested $/ calls and shallow fetches use forced + refspecs', () => {
    for (const fullPath of actionFiles) {
      const rel = path.relative(REPO, fullPath);
      const doc = parseYaml(fs.readFileSync(fullPath, 'utf8'));
      assert.equal(doc?.runs?.using, 'composite', `${rel}: must declare runs.using: composite`);
      for (const step of doc?.runs?.steps ?? []) {
        if (step.uses) {
          assert.equal(String(step.uses).startsWith('$/'), false, `${rel}: nested $/ composite call forbidden`);
        }
      }
    }
    const fetchFiles = [
      ...wfFiles.map((f) => path.join(WF_DIR, f)),
      ...actionFiles,
      ...fs
        .readdirSync(path.join(REPO, 'tools', 'harness'))
        .filter((f) => f.endsWith('.sh'))
        .map((f) => path.join(REPO, 'tools', 'harness', f)),
    ];
    for (const fullPath of fetchFiles) {
      const rel = path.relative(REPO, fullPath);
      const raw = fs.readFileSync(fullPath, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.includes('git') || !line.includes('fetch') || !line.includes('--depth=1')) continue;
        if (line.trim().startsWith('#')) continue;
        if (line.includes('refs/heads/main:refs/remotes/origin/main')) {
          assert.ok(
            line.includes('+refs/heads/main:refs/remotes/origin/main'),
            `${rel}: shallow --depth=1 main fetch must use forced + refspec`,
          );
        }
      }
    }
  });
});

describe('Harness V3 workflow helper scripts (dispatch, review-resolve, ci-plan, merge-gate, quarantine-matrix)', () => {
  it('dispatch.mjs validates all 4 Path B targets and fails closed on untrusted/malformed comments', async () => {
    const { fetchIssueCommentsForDedup, hasPriorDuplicateDispatchKey, parseDispatch } =
      await import('../../tools/harness/dispatch.mjs');
    const sha = 'a'.repeat(40);
    const bot = { login: 'oc-bridge-for-signature-studio[bot]', type: 'Bot' };
    const mk = (payload, { num = 42, isPr = false, user = bot, extra = '\nHuman summary' } = {}) => ({
      action: 'created',
      issue: isPr ? { number: num, pull_request: { url: 'https://x' } } : { number: num },
      comment: { user, body: `<!-- harness-v3:dispatch ${JSON.stringify(payload)} -->${extra}` },
    });

    const w = parseDispatch(
      mk({
        target: 'worker',
        issue: 42,
        attempt: 2,
        model_tier: 'slow',
        reason: 'retry-after-fail',
        idempotency_key: 'worker:42:2',
      }),
    );
    assert.equal(w.ok, true);
    assert.equal(w.outputs.target, 'worker');
    assert.equal(w.outputs.model_tier, 'slow');

    const p = parseDispatch(mk({ target: 'pm', issue: 42, mode: 'decompose', idempotency_key: 'pm:42:1' }));
    assert.equal(p.ok, true);
    assert.equal(p.outputs.mode, 'decompose');

    const d = parseDispatch(
      mk({ target: 'dependabot-ci', pr: 99, head_sha: sha, idempotency_key: 'dep:99:1' }, { num: 99, isPr: true }),
    );
    assert.equal(d.ok, true);
    assert.equal(d.outputs.head_sha, sha);

    const r = parseDispatch(
      mk(
        {
          target: 'review-recheck',
          pr: 99,
          head_sha: sha,
          mode: 'auto-merge',
          idempotency_key: 'rev:99:1',
        },
        { num: 99, isPr: true },
      ),
    );
    assert.equal(r.ok, true);
    assert.equal(r.outputs.mode, 'auto-merge');

    // Negative fail-closed cases
    assert.equal(
      parseDispatch(
        mk(
          { target: 'worker', issue: 42, attempt: 1, model_tier: 'primary', idempotency_key: 'k' },
          { user: { login: 'pycabbage', type: 'User' } },
        ),
      ).ok,
      false,
    );
    assert.equal(
      parseDispatch(
        mk({ target: 'worker', issue: 99, attempt: 1, model_tier: 'primary', idempotency_key: 'k' }, { num: 42 }),
      ).ok,
      false,
    );
    assert.equal(
      parseDispatch(
        mk({ target: 'dependabot-ci', pr: 42, head_sha: sha, idempotency_key: 'k' }, { num: 42, isPr: false }),
      ).ok,
      false,
    );
    assert.equal(
      parseDispatch(
        mk({
          target: 'worker',
          issue: 42,
          attempt: 1,
          model_tier: 'primary',
          idempotency_key: 'k',
          extraKey: 1,
        }),
      ).ok,
      false,
    );
    assert.equal(parseDispatch(mk({ target: 'pm', issue: 42, mode: 'evil', idempotency_key: 'k' })).ok, false);

    // Concurrent webhook + cron idempotency dedup: earlier oc-bridge comment with same idempotency_key -> duplicate!
    const priorComments = [
      {
        id: 100,
        user: { login: 'outsider', type: 'User' },
        body: '<!-- harness-v3:dispatch {"target":"worker","issue":42,"attempt":1,"model_tier":"primary","idempotency_key":"worker:42:1"} -->',
      },
      {
        id: 101,
        user: bot,
        body: '<!-- harness-v3:dispatch {"target":"worker","issue":42,"attempt":1,"model_tier":"primary","idempotency_key":"worker:42:1"} -->',
      },
      {
        id: 102,
        user: bot,
        body: '<!-- harness-v3:dispatch {"target":"worker","issue":42,"attempt":1,"model_tier":"primary","idempotency_key":"worker:42:1"} -->',
      },
    ];
    assert.equal(
      hasPriorDuplicateDispatchKey(priorComments, 101, 'worker:42:1'),
      false,
      'untrusted earlier comment ignored',
    );
    assert.equal(
      hasPriorDuplicateDispatchKey(priorComments, 102, 'worker:42:1'),
      true,
      'earlier oc-bridge comment skips duplicate',
    );
    assert.equal(hasPriorDuplicateDispatchKey(priorComments, 102, 'worker:42:2'), false, 'distinct key allowed');

    // Pagination > 1,000 comments: fetchIssueCommentsForDedup must follow Link rel="next" past page 10
    // so a duplicate dispatch marker on page 11 (#1049 of 1,050 comments) is detected cleanly!
    const totalPages = 11;
    const fetchedPages = [];
    const mockFetch = async (url) => {
      const m = /[?&]page=(\d+)/.exec(String(url));
      const page = m ? Number.parseInt(m[1], 10) : 1;
      fetchedPages.push(page);
      const count = page < totalPages ? 100 : 50;
      const startId = (page - 1) * 100 + 1;
      const items = Array.from({ length: count }, (_, idx) => {
        const id = startId + idx;
        if (id === 1049 || id === 1050) {
          return {
            id,
            user: bot,
            body: '<!-- harness-v3:dispatch {"target":"worker","issue":42,"attempt":1,"model_tier":"primary","idempotency_key":"worker:42:1"} -->',
          };
        }
        return { id, user: { login: 'pycabbage', type: 'User' }, body: `note #${id}` };
      });
      const headers = new Headers();
      if (page < totalPages) {
        headers.set(
          'link',
          `<https://api.github.com/repos/signature-studio/signature-studio/issues/42/comments?per_page=100&page=${page + 1}>; rel="next", <https://api.github.com/repos/signature-studio/signature-studio/issues/42/comments?per_page=100&page=${totalPages}>; rel="last"`,
        );
      } else {
        headers.set(
          'link',
          `<https://api.github.com/repos/signature-studio/signature-studio/issues/42/comments?per_page=100&page=${page - 1}>; rel="prev"`,
        );
      }
      return new Response(JSON.stringify(items), { status: 200, headers });
    };
    const pagedComments = await fetchIssueCommentsForDedup('signature-studio/signature-studio', 42, 'tok', mockFetch);
    assert.equal(fetchedPages.length, 11, 'must follow Link rel="next" past page 10');
    assert.equal(pagedComments.length, 1050);
    assert.equal(
      hasPriorDuplicateDispatchKey(pagedComments, 1050, 'worker:42:1'),
      true,
      'duplicate dispatch comment on page 11 (>1,000 comments) must be detected',
    );
    assert.equal(
      hasPriorDuplicateDispatchKey(pagedComments, 1049, 'worker:42:1'),
      false,
      'first occurrence on page 11 must still be allowed',
    );

    // Timeout / stall fail-open: fetchIssueCommentsForDedup passes an AbortSignal and returns null
    // when a stalled fetch is aborted so legitimate dispatches are never killed by job timeout!
    let sawSignal = false;
    let aborted = false;
    const hangingFetch = (_url, init) => {
      sawSignal = Boolean(init?.signal);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(init.signal.reason ?? new Error('aborted'));
        });
      });
    };
    const stalledResult = await fetchIssueCommentsForDedup(
      'signature-studio/signature-studio',
      42,
      'tok',
      hangingFetch,
      { perRequestTimeoutMs: 25, totalTimeoutMs: 200 },
    );
    assert.equal(sawSignal, true, 'fetchIssueCommentsForDedup must pass AbortSignal to fetch');
    assert.equal(aborted, true, 'stalled fetch must be aborted by per-request timeout');
    assert.equal(stalledResult, null, 'aborted dedup lookup must fail open (return null)');
  });

  it('resolve-review-pr.mjs validates open same-repo non-dependabot PRs and maps modes cleanly', async () => {
    const { validateReviewPr } = await import('../../tools/harness/resolve-review-pr.mjs');
    const sha = 'b'.repeat(40);
    const pr = {
      number: 77,
      state: 'open',
      draft: false,
      user: { login: 'oc-worker-for-signature-studio[bot]' },
      head: { sha, repo: { full_name: 'signature-studio/signature-studio' } },
      base: { ref: 'main', repo: { full_name: 'signature-studio/signature-studio' } },
    };
    const r1 = validateReviewPr({
      pr,
      repo: 'signature-studio/signature-studio',
      expectedSha: sha,
      mode: 'review',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.mode, 'run');

    const r2 = validateReviewPr({
      pr,
      repo: 'signature-studio/signature-studio',
      expectedSha: sha,
      mode: 'auto-merge',
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.mode, 'recheck');

    assert.equal(
      validateReviewPr({
        pr: { ...pr, draft: true },
        repo: 'signature-studio/signature-studio',
        expectedSha: sha,
        mode: 'review',
      }).ok,
      false,
    );
    assert.equal(
      validateReviewPr({
        pr: { ...pr, user: { login: 'dependabot[bot]' } },
        repo: 'signature-studio/signature-studio',
        expectedSha: sha,
        mode: 'review',
      }).ok,
      false,
    );
    // Dependabot: gate-only auto-merge re-check allowed (no dependabot-ci E2E re-run), LLM review never.
    assert.equal(
      validateReviewPr({
        pr: { ...pr, user: { login: 'dependabot[bot]' } },
        repo: 'signature-studio/signature-studio',
        expectedSha: sha,
        mode: 'auto-merge',
      }).mode,
      'recheck',
    );
    assert.equal(
      validateReviewPr({
        pr,
        repo: 'signature-studio/signature-studio',
        expectedSha: 'c'.repeat(40),
        mode: 'review',
      }).ok,
      false,
    );
  });

  it('merge-gate.sh and ci-plan.sh enforce exact gate & Tier-1 mode transitions', async () => {
    const mg = path.join(REPO, 'tools', 'harness', 'merge-gate.sh');
    assert.equal(spawnSync('bash', [mg, 'app-ci', 'true', 'success', 'success', 'success']).status, 0);
    assert.equal(spawnSync('bash', [mg, 'app-ci', 'true', 'success', 'skipped', 'success']).status, 1);
    assert.equal(spawnSync('bash', [mg, 'app-ci', 'false', 'success', 'skipped', 'skipped']).status, 0);
    assert.equal(spawnSync('bash', [mg, 'app-ci', 'false', 'failure', 'skipped', 'skipped']).status, 1);

    const plan = path.join(REPO, 'tools', 'harness', 'ci-plan.sh');
    const sha = 'd'.repeat(40);
    const appMode = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'pull_request',
        DEPENDABOT_PR: 'false',
        T0_RESULT: 'success',
        T0_ENGINE: 'false',
        T0_APP: 'true',
        T0_SHA: sha,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(appMode.status, 0, appMode.stderr);
    assert.match(appMode.stdout, /^mode=app$/m);
    assert.match(appMode.stdout, new RegExp(`^app_dist=app-dist-${sha}$`, 'm'));
    assert.match(appMode.stdout, /^skip_tier1=false$/m);

    // push: main fast-path skips redundant Tier-1 E2E/Perf ONLY when PUSH_MG_VERIFIED=true, Tier-0 passed,
    // and (app mode OR engine bundle cache hit); unverified/direct pushes or cache misses MUST run full Tier-1.
    const pushApp = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'push',
        PUSH_MG_VERIFIED: 'true',
        T0_RESULT: 'success',
        T0_ENGINE: 'false',
        T0_APP: 'true',
        T0_SHA: sha,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(pushApp.status, 0, pushApp.stderr);
    assert.match(pushApp.stdout, /^mode=app$/m);
    assert.match(pushApp.stdout, /^skip_tier1=true$/m);

    const pushAppUnverified = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'push',
        PUSH_MG_VERIFIED: 'false',
        T0_RESULT: 'success',
        T0_ENGINE: 'false',
        T0_APP: 'true',
        T0_SHA: sha,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(pushAppUnverified.status, 0, pushAppUnverified.stderr);
    assert.match(pushAppUnverified.stdout, /^mode=app$/m);
    assert.match(pushAppUnverified.stdout, /^skip_tier1=false$/m);

    const pushEngineHit = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'push',
        PUSH_MG_VERIFIED: 'true',
        T0_RESULT: 'success',
        BUILD_RESULT: 'success',
        BUILD_BUNDLE_HIT: 'true',
        ENGINE_KEY: `engine-bundle-${sha}`,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(pushEngineHit.status, 0, pushEngineHit.stderr);
    assert.match(pushEngineHit.stdout, /^mode=engine$/m);
    assert.match(pushEngineHit.stdout, /^skip_tier1=true$/m);

    // Unverified push (e.g. direct push reusing a rejected merge_group's cached bundle) MUST run full Tier-1
    const pushEngineUnverified = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'push',
        PUSH_MG_VERIFIED: 'false',
        T0_RESULT: 'success',
        BUILD_RESULT: 'success',
        BUILD_BUNDLE_HIT: 'true',
        ENGINE_KEY: `engine-bundle-${sha}`,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(pushEngineUnverified.status, 0, pushEngineUnverified.stderr);
    assert.match(pushEngineUnverified.stdout, /^mode=engine$/m);
    assert.match(pushEngineUnverified.stdout, /^skip_tier1=false$/m);

    // Fallback: push: main engine cache MISS (or failed Tier-0) MUST run full Tier-1 E2E/Perf (skip_tier1=false)
    const pushEngineMiss = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'push',
        PUSH_MG_VERIFIED: 'true',
        T0_RESULT: 'success',
        BUILD_RESULT: 'success',
        BUILD_BUNDLE_HIT: 'false',
        ENGINE_KEY: `engine-bundle-${sha}`,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(pushEngineMiss.status, 0, pushEngineMiss.stderr);
    assert.match(pushEngineMiss.stdout, /^mode=engine$/m);
    assert.match(pushEngineMiss.stdout, /^skip_tier1=false$/m);

    // merge_group NEVER sets skip_tier1=true even on exact bundle hit
    const mgEngineHit = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'merge_group',
        PUSH_MG_VERIFIED: 'true',
        T0_RESULT: 'success',
        BUILD_RESULT: 'success',
        BUILD_BUNDLE_HIT: 'true',
        ENGINE_KEY: `engine-bundle-${sha}`,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(mgEngineHit.status, 0, mgEngineHit.stderr);
    assert.match(mgEngineHit.stdout, /^mode=engine$/m);
    assert.match(mgEngineHit.stdout, /^skip_tier1=false$/m);

    const depPr = spawnSync('bash', [plan], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: 'pull_request',
        DEPENDABOT_PR: 'true',
        T0_RESULT: 'success',
        T0_ENGINE: 'false',
        T0_APP: 'true',
        T0_SHA: sha,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
      },
    });
    assert.equal(depPr.status, 0);
    assert.match(depPr.stdout, /^mode=none$/m);
    assert.match(depPr.stdout, /^skip_tier1=false$/m);

    // verify-engine-bundle.sh rejects unknown CLI flags fail-closed (exit 2), and run-engine-gates.sh passes
    // --static-only ONLY on push + BUNDLE_HIT=true + PUSH_MG_VERIFIED=true
    const badFlag = spawnSync('bash', [path.join(REPO, 'tools', 'harness', 'verify-engine-bundle.sh'), '--bogus'], {
      encoding: 'utf8',
    });
    assert.equal(badFlag.status, 2);
    const gatesSrc = fs.readFileSync(path.join(REPO, 'tools', 'harness', 'run-engine-gates.sh'), 'utf8');
    assert.match(
      gatesSrc,
      /if \[ "\$\{BUNDLE_HIT:-\}" = "true" \] && \[ "\$\{GITHUB_EVENT_NAME:-\}" = "push" \] && \[ "\$\{PUSH_MG_VERIFIED:-\}" = "true" \]; then\n  bash "\$script_dir\/verify-engine-bundle\.sh" --static-only\nelse\n  bash "\$script_dir\/verify-engine-bundle\.sh"\nfi/,
    );

    // verify-push-merge-group.sh behavioral tests: verified merge_group passes; direct push, failed E2E, missing engine build, truncated jobs, and API error fail closed to verified=false
    const vpmg = path.join(REPO, 'tools', 'harness', 'verify-push-merge-group.sh');
    const tmpMg = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-vpmg-'));
    try {
      const binDir = path.join(tmpMg, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const respFile = path.join(tmpMg, 'resp.json');
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const map = JSON.parse(fs.readFileSync(${JSON.stringify(respFile)}, 'utf8'));
const ep = args.find((a, i) => i > 0 && !a.startsWith('-')) || '';
const hit = map[ep];
if (!hit || hit.err) { process.exit(1); }
process.stdout.write(JSON.stringify(hit.body) + '\\n');
`,
        { mode: 0o755 },
      );
      const runVpmg = (responses, eng = 'true') => {
        fs.writeFileSync(respFile, JSON.stringify(responses));
        const ghOut = path.join(tmpMg, 'gh-out');
        fs.writeFileSync(ghOut, '');
        const res = spawnSync('bash', [vpmg], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            GH_REPO: 'org/repo',
            GITHUB_SHA: sha,
            GITHUB_REF: 'refs/heads/main',
            ENGINE_CHANGED: eng,
            GITHUB_OUTPUT: ghOut,
            VERIFY_PUSH_MG_RETRY_DELAYS: '0 0 0',
          },
        });
        assert.equal(res.status, 0, res.stderr);
        return fs.readFileSync(ghOut, 'utf8').trim();
      };
      const { TIER1_E2E_CHECKS } = await import('../../tools/harness/auto-merge-gate.mjs');
      const baseJobs = [
        {
          name: 'Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)',
          status: 'completed',
          conclusion: 'success',
        },
        {
          name: 'Build Engine & Bundle (Zero-emsdk Cached)',
          status: 'completed',
          conclusion: 'success',
        },
        ...TIER1_E2E_CHECKS.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
        { name: 'Tier-1 Perf Gate (L-105)', status: 'completed', conclusion: 'success' },
        { name: 'Merge Gate (app-ci)', status: 'completed', conclusion: 'success' },
        { name: 'Merge Gate (engine-build)', status: 'completed', conclusion: 'success' },
      ];
      const runsEp = `repos/org/repo/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${sha}&per_page=20`;
      const jobsEp = 'repos/org/repo/actions/runs/9001/jobs?per_page=100';

      assert.equal(
        runVpmg({
          [runsEp]: {
            body: {
              workflow_runs: [
                {
                  id: 9001,
                  event: 'merge_group',
                  head_sha: sha,
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            },
          },
          [jobsEp]: { body: { total_count: baseJobs.length, jobs: baseJobs } },
        }),
        'verified=true',
      );
      // Missing any 1 of the 10 required Tier-1 E2E shards -> verified=false (fail-closed)
      const missingOneShardJobs = baseJobs.filter((j) => j.name !== TIER1_E2E_CHECKS.at(-1));
      assert.equal(
        runVpmg({
          [runsEp]: {
            body: {
              workflow_runs: [
                {
                  id: 9001,
                  event: 'merge_group',
                  head_sha: sha,
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            },
          },
          [jobsEp]: {
            body: { total_count: missingOneShardJobs.length, jobs: missingOneShardJobs },
          },
        }),
        'verified=false',
      );
      // Direct push (no merge_group run for SHA) -> verified=false
      assert.equal(runVpmg({ [runsEp]: { body: { workflow_runs: [] } } }), 'verified=false');
      // Rejected merge_group run -> verified=false
      assert.equal(
        runVpmg({
          [runsEp]: {
            body: {
              workflow_runs: [
                {
                  id: 9001,
                  event: 'merge_group',
                  head_sha: sha,
                  status: 'completed',
                  conclusion: 'failure',
                },
              ],
            },
          },
        }),
        'verified=false',
      );
      // Missing Build Engine when ENGINE_CHANGED=true -> verified=false (passes when ENGINE_CHANGED=false)
      const noEngJobs = baseJobs.filter((j) => j.name !== 'Build Engine & Bundle (Zero-emsdk Cached)');
      assert.equal(
        runVpmg(
          {
            [runsEp]: {
              body: {
                workflow_runs: [
                  {
                    id: 9001,
                    event: 'merge_group',
                    head_sha: sha,
                    status: 'completed',
                    conclusion: 'success',
                  },
                ],
              },
            },
            [jobsEp]: { body: { total_count: noEngJobs.length, jobs: noEngJobs } },
          },
          'true',
        ),
        'verified=false',
      );
      assert.equal(
        runVpmg(
          {
            [runsEp]: {
              body: {
                workflow_runs: [
                  {
                    id: 9001,
                    event: 'merge_group',
                    head_sha: sha,
                    status: 'completed',
                    conclusion: 'success',
                  },
                ],
              },
            },
            [jobsEp]: { body: { total_count: noEngJobs.length, jobs: noEngJobs } },
          },
          'false',
        ),
        'verified=true',
      );
      // Truncated jobs page -> verified=false
      assert.equal(
        runVpmg({
          [runsEp]: {
            body: {
              workflow_runs: [
                {
                  id: 9001,
                  event: 'merge_group',
                  head_sha: sha,
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            },
          },
          [jobsEp]: { body: { total_count: 150, jobs: baseJobs } },
        }),
        'verified=false',
      );
      // API failure -> verified=false
      assert.equal(runVpmg({ [runsEp]: { err: true } }), 'verified=false');
      // Newer all-skipped merge_group:destroyed (reason=merged) run ahead of passing checks_requested run -> still verified=true
      assert.equal(
        runVpmg({
          [runsEp]: {
            body: {
              workflow_runs: [
                {
                  id: 9002,
                  event: 'merge_group',
                  head_sha: sha,
                  status: 'completed',
                  conclusion: 'success',
                },
                {
                  id: 9001,
                  event: 'merge_group',
                  head_sha: sha,
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            },
          },
          'repos/org/repo/actions/runs/9002/jobs?per_page=100': {
            body: {
              total_count: 2,
              jobs: [
                { name: 'Detect Scope', status: 'completed', conclusion: 'skipped' },
                { name: 'Merge Gate (app-ci)', status: 'completed', conclusion: 'skipped' },
              ],
            },
          },
          [jobsEp]: { body: { total_count: baseJobs.length, jobs: baseJobs } },
        }),
        'verified=true',
      );
    } finally {
      fs.rmSync(tmpMg, { recursive: true, force: true });
    }
  });

  it('quarantine-matrix.mjs shards heavy areas and validates display axes (E2E-03/11)', async () => {
    const { buildQuarantineMatrix, DEFAULT_DISPLAYS } = await import('../../tools/harness/quarantine-matrix.mjs');
    const full = buildQuarantineMatrix();
    assert.equal(full.include.length, 22);
    assert.equal(full.include.filter((x) => x.area === 'menus').length, 4);
    assert.equal(full.include.filter((x) => x.area === 'plugins').length, 3);
    assert.equal(full.include[0].displays, DEFAULT_DISPLAYS);

    const sub = buildQuarantineMatrix({ areas: 'menus,audio', displays: '4k-dpr1,dpr:1.25' });
    assert.equal(sub.include.length, 5);
    assert.throws(() => buildQuarantineMatrix({ areas: 'unknown-area' }));
    assert.throws(() => buildQuarantineMatrix({ displays: '4k-dpr1;rm -rf /' }));
  });

  it('forbids explicit non-zero exits and non-zero shell returns in agent execution workflows and orchestration scripts', () => {
    const agentWorkflows = [
      '.github/workflows/dispatch.yml',
      '.github/workflows/worker.yml',
      '.github/workflows/pm.yml',
      '.github/workflows/review.yml',
    ];
    // Internal validator / resolver / auth helper CLIs explicitly exempted in instructions.tsv
    const exemptHelpers = new Set([
      'tools/harness/auto-merge-gate.mjs',
      'tools/harness/bundle-cache-key.sh',
      'tools/harness/diff-review.mjs',
      'tools/harness/doc-lint.mjs',
      'tools/harness/extract-external-extra.sh',
      'tools/harness/llm-review.mjs',
      'tools/harness/mint-app-token.mjs',
      'tools/harness/pm/index.mjs',
      'tools/harness/resolve-base-branch.mjs',
      'tools/harness/run-auto-merge.sh',
      'tools/harness/task-accept.mjs',
      'tools/harness/worker-handoff.mjs',
      'tools/harness/worker/route.mjs',
    ]);
    const agentFiles = new Set([
      ...agentWorkflows,
      'tools/harness/dispatch.mjs',
      'tools/harness/resolve-review-pr.mjs',
      'tools/harness/mint-app-token.sh',
      'tools/harness/worker/prep.sh',
      'tools/harness/prepare-worker-branch.sh',
      'tools/harness/worker/prepare-branch.sh',
      'tools/harness/run-worker.sh',
      'tools/harness/worker/run-judge.sh',
      'tools/harness/run-worker-judge.sh',
      'tools/harness/worker/export-patch.sh',
      'tools/harness/worker/redact-output.sh',
      'tools/harness/worker/validate-pr-meta.sh',
      'tools/harness/format-pr-body.sh',
      'tools/harness/worker/open-pr.sh',
      'tools/harness/worker/run-diff-review.sh',
      'tools/harness/worker/run-doc-lint.sh',
      'tools/harness/worker/post-diff-review.sh',
      'tools/harness/worker/report.sh',
      'tools/harness/report-worker-attempt.sh',
      'tools/harness/pm-plan.sh',
      'tools/harness/pm-run-planner.sh',
      'tools/harness/pm-validate.sh',
      'tools/harness/run-pm-apply.sh',
      'tools/harness/pm-report.sh',
      'tools/harness/prepare-llm-review.sh',
      'tools/harness/run-llm-review.sh',
      'tools/harness/submit-review.sh',
    ]);

    // Dynamically discover EVERY tools/harness script invoked by the 4 agent workflows AND
    // transitively sourced/invoked shell helpers (e.g. `. "$script_dir/mint-app-token.sh"`).
    const refRe = /tools\/harness\/[A-Za-z0-9_./-]+\.(?:sh|mjs)/g;
    const relShellRe = /\$(?:script_dir|harness_dir)\/([A-Za-z0-9_./-]+\.sh)/g;
    for (const wf of agentWorkflows) {
      const content = fs.readFileSync(path.join(REPO, wf), 'utf8');
      for (const m of content.matchAll(refRe)) {
        const target = m[0];
        if (!exemptHelpers.has(target)) {
          agentFiles.add(target);
        }
      }
    }
    const queue = [...agentFiles];
    while (queue.length > 0) {
      const cur = queue.pop();
      if (!cur.endsWith('.sh')) continue;
      const content = fs.readFileSync(path.join(REPO, cur), 'utf8');
      const curDir = path.dirname(cur);
      for (const m of content.matchAll(relShellRe)) {
        const base = m[0].startsWith('$harness_dir/') ? 'tools/harness' : curDir;
        const resolved = path.posix.normalize(path.posix.join(base, m[1]));
        if (
          resolved.startsWith('tools/harness/') &&
          !exemptHelpers.has(resolved) &&
          !agentFiles.has(resolved) &&
          fs.existsSync(path.join(REPO, resolved))
        ) {
          agentFiles.add(resolved);
          queue.push(resolved);
        }
      }
    }

    // Matches explicit non-zero exit (including quoted/variable operands like `exit "$rc"`) and Node process.exit/exitCode.
    const explicitExitRe =
      /(?:\bexit\s+(?!0(?:\s|$|[;&|})]))(?:"[^"]+"|'[^']+'|[^\s;#`]+)|process\.exit\s*\(\s*(?!0\s*\))[^)]+\)|process\.exitCode\s*=\s*(?!0\b)[^;\n]+)/;
    // Matches explicit non-zero `return` in bash/YAML files (e.g. `return 1`, `return "$rc"`).
    const explicitShellReturnRe = /\breturn\s+(?!0(?:\s|$|[;&|})]))(?:"[^"]+"|'[^']+'|[^\s;#`]+)/;

    // Self-test regexes so guard cannot silently go blind on quoted/variable forms.
    for (const sample of [
      'exit 1',
      'exit 2',
      'exit "$rc"',
      "exit '$rc'",
      'exit $rc',
      'process.exit(1)',
      'process.exitCode = 1',
    ]) {
      assert.equal(explicitExitRe.test(sample), true, `explicitExitRe failed to match: ${sample}`);
    }
    for (const okSample of ['exit 0', 'exit 0;', 'exit 0 }']) {
      assert.equal(explicitExitRe.test(okSample), false, `explicitExitRe false-positive on: ${okSample}`);
    }
    for (const badRet of ['return 1', 'return "$rc"', 'return $rc']) {
      assert.equal(explicitShellReturnRe.test(badRet), true, `explicitShellReturnRe failed to match: ${badRet}`);
    }
    assert.equal(explicitShellReturnRe.test('return 0'), false);

    // Exact allowlist for non-shell prose / embedded awk `exit` lines (never broad substring skips).
    const allowedNonShellLines = new Set([
      'tools/harness/worker/prep.sh|if awk \'{ gsub(/\\r/, ""); if ($0 ~ /^```accept[ \\t]*$/) f = 1 } END { exit !f }\' "$RUNNER_TEMP/task.md"; then',
      'tools/harness/prepare-worker-branch.sh|- If local verification confirms there is no code defect and the rejection was purely transient or cache-warming related, leave a clean working tree and exit \\`0\\` so the harness runs full \\`judge\\` and pushes a fresh commit SHA without dummy edits.',
      'tools/harness/run-worker.sh|if (found) { printf "%s", sec; exit }',
    ]);

    const violations = [];
    for (const rel of [...agentFiles].sort()) {
      const isShellOrYaml = rel.endsWith('.sh') || rel.endsWith('.yml');
      const lines = fs.readFileSync(path.join(REPO, rel), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
        if (allowedNonShellLines.has(`${rel}|${trimmed}`)) continue;
        if (explicitExitRe.test(line)) {
          violations.push(`${rel}:${i + 1}: ${trimmed}`);
        } else if (isShellOrYaml && explicitShellReturnRe.test(line)) {
          violations.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }
    assert.deepEqual(violations, [], `explicit non-zero exits forbidden in agent harness:\n${violations.join('\n')}`);

    // Verify sourced mint-app-token.sh propagates node failure naturally (without explicit `return "$rc"`)
    // under both direct `set -e` AND `&&`/`||` contexts, without exporting GH_CONFIG_DIR.
    const tmpMint = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-mint-sh-'));
    try {
      const mintPath = path.join(REPO, 'tools', 'harness', 'mint-app-token.sh');
      const directFail = spawnSync(
        'bash',
        ['-euo', 'pipefail', '-c', '. "$1" --no-git-identity; echo REACHED_AFTER', '--', mintPath],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            RUNNER_TEMP: tmpMint,
            APP_CLIENT_ID: '123',
            APP_INSTALLATION_ID: '456',
            APP_PRIVATE_KEY: 'invalid-pem',
            GH_CONFIG_DIR: '',
          },
        },
      );
      assert.notEqual(directFail.status, 0, 'direct sourced mint-app-token.sh must abort non-zero on bad PEM');
      assert.doesNotMatch(directFail.stdout, /REACHED_AFTER/);

      const condFail = spawnSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          'mint_once() { . "$1" --no-git-identity; }; if mint_once "$1"; then echo SUCCEEDED; else echo "FAILED_CLEANLY gh=${GH_CONFIG_DIR:-unset}"; fi',
          '--',
          mintPath,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            RUNNER_TEMP: tmpMint,
            APP_CLIENT_ID: '123',
            APP_INSTALLATION_ID: '456',
            APP_PRIVATE_KEY: 'invalid-pem',
            GH_CONFIG_DIR: '',
          },
        },
      );
      assert.equal(condFail.status, 0, condFail.stderr);
      assert.match(condFail.stdout, /FAILED_CLEANLY gh=unset/);
    } finally {
      fs.rmSync(tmpMint, { recursive: true, force: true });
    }
  });

  it('pm-validate.sh exits 0 with valid=false on validation failure and pm-report.sh emits pm.failed even when job conclusions are success', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-pm-exit0-'));
    try {
      const pmOut = path.join(tmp, 'pm-out');
      const ghOut = path.join(tmp, 'gh-out.txt');
      fs.mkdirSync(pmOut, { recursive: true });
      fs.writeFileSync(path.join(pmOut, 'raw-plan.txt'), 'not json at all\n');
      fs.writeFileSync(
        path.join(pmOut, 'snapshot.json'),
        JSON.stringify({ mode: 'client-error', clientErrorMode: true }),
      );
      fs.writeFileSync(ghOut, '');

      const valRes = spawnSync('bash', [path.join(REPO, 'tools', 'harness', 'pm-validate.sh')], {
        cwd: REPO,
        encoding: 'utf8',
        env: {
          ...process.env,
          ALLOW: 'true',
          MODE: 'client-error',
          NO_UNTRIAGED: 'false',
          PLANNER_OUTCOME: 'success',
          RUNNER_TEMP: tmp,
          GITHUB_OUTPUT: ghOut,
        },
      });
      assert.equal(valRes.status, 0, valRes.stderr);
      const outText = fs.readFileSync(ghOut, 'utf8');
      assert.match(outText, /^valid=false$/m);
      assert.match(outText, /^has_actions=false$/m);
      assert.match(outText, /^client_error_redrive=true$/m);
      assert.equal(fs.existsSync(path.join(pmOut, 'redrive-reason.txt')), true);

      // pm-report.sh for decompose mode MUST report pm.failed when PM_PLAN_VALID=false even with PM_PLAN_RESULT=success
      const binDir = path.join(tmp, 'bin');
      const postedBody = path.join(tmp, 'pm-report-body.txt');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
for a; do case "$a" in body=*) printf '%s' "\${a#body=}" > ${JSON.stringify(postedBody)} ;; esac; done
exit 0
`,
        { mode: 0o755 },
      );
      const repRes = spawnSync('bash', [path.join(REPO, 'tools', 'harness', 'pm-report.sh')], {
        cwd: REPO,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '99',
          MODE: 'decompose',
          IDEMPOTENCY_KEY: 'pm:decompose:99:1',
          GITHUB_RUN_ID: '12345',
          PM_PLAN_RESULT: 'success',
          PM_PLAN_VALID: 'false',
          PM_APPLY_RESULT: 'skipped',
          RUNNER_TEMP: tmp,
          SKIP_MINT_APP_TOKEN: '1',
          GH_CONFIG_DIR: tmp,
        },
      });
      assert.equal(repRes.status, 0, repRes.stderr);
      const body = fs.readFileSync(postedBody, 'utf8');
      assert.match(body, /"event":"pm\.failed"/);
      assert.match(body, /valid=false/);

      // pm-validate.sh in replenish mode (no pm-report / redrive consumer) MUST propagate natural non-zero failure
      const repValRes = spawnSync('bash', [path.join(REPO, 'tools', 'harness', 'pm-validate.sh')], {
        cwd: REPO,
        encoding: 'utf8',
        env: {
          ...process.env,
          ALLOW: 'true',
          MODE: 'replenish',
          NO_UNTRIAGED: 'false',
          PLANNER_OUTCOME: 'success',
          RUNNER_TEMP: tmp,
          GITHUB_OUTPUT: ghOut,
        },
      });
      assert.notEqual(repValRes.status, 0, 'invalid replenish plan must not end silently green');

      // run-pm-apply.sh in replenish mode: failed fallback rearm inside || MUST emit ::warning:: AND validate failure MUST fail non-zero naturally
      const pmIn = path.join(tmp, 'pm-in');
      fs.mkdirSync(pmIn, { recursive: true });
      fs.writeFileSync(path.join(pmIn, 'raw-plan.txt'), 'not json at all\n');
      fs.writeFileSync(path.join(pmIn, 'snapshot.json'), JSON.stringify({ mode: 'replenish' }));
      const failBin = path.join(tmp, 'fail-bin');
      fs.mkdirSync(failBin, { recursive: true });
      fs.writeFileSync(path.join(failBin, 'gh'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
      const applyRes = spawnSync('bash', [path.join(REPO, 'tools', 'harness', 'run-pm-apply.sh')], {
        cwd: REPO,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${failBin}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          MODE: 'replenish',
          CLIENT_ERROR_MODE: 'false',
          CLIENT_ERROR_REDRIVE: 'false',
          PM_PLAN_RESULT: 'success',
          PM_IN: pmIn,
          RUNNER_TEMP: tmp,
          SKIP_MINT_APP_TOKEN: '1',
          GH_CONFIG_DIR: tmp,
          PM_REDRIVE_DELAYS: '0 0',
        },
      });
      assert.notEqual(applyRes.status, 0, 'invalid replenish plan in run-pm-apply.sh must fail non-zero naturally');
      assert.match(
        applyRes.stderr,
        /::warning::run-pm-apply: fallback rearm failed/,
        'run_redrive inside || must propagate 3rd-attempt failure so ::warning:: prints',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ci.yml handles merge_group:destroyed via zero-secret concurrency cancellation while skipping every job cleanly', () => {
    const ciRaw = fs.readFileSync(path.join(WF_DIR, 'ci.yml'), 'utf8');
    const ci = parseYaml(ciRaw);

    assert.deepEqual(
      ci.on?.merge_group?.types,
      ['checks_requested', 'destroyed'],
      'ci.yml must listen to merge_group checks_requested and destroyed',
    );
    assert.deepEqual(ci.on?.merge_group?.branches, ['main'], 'ci.yml merge_group must target main');

    const unwrapExpr = (raw) => {
      const s = String(raw ?? '').trim();
      const m = /^\$\{\{([\s\S]+)\}\}$/.exec(s);
      return m ? m[1].trim() : s;
    };
    const evalGhExpr = (expr, ctx) => {
      const format = (tpl, ...args) => String(tpl).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
      const startsWith = (s, prefix) => String(s ?? '').startsWith(String(prefix ?? ''));
      const contains = (haystack, needle) =>
        Array.isArray(haystack)
          ? haystack.includes(needle)
          : String(haystack ?? '')
              .toLowerCase()
              .includes(String(needle ?? '').toLowerCase());
      const always = () => true;
      const cancelled = () => false;
      const success = () => ctx.upstreamSuccess;
      // Translate GitHub Actions wildcard property filter `labels.*.name` and hyphenated `needs.<job-id>`
      const jsExpr = expr
        .replace(/([A-Za-z0-9_.]+)\.\*\.([A-Za-z0-9_]+)/g, '($1 || []).map((_x) => _x.$2)')
        .replace(/\bneeds\.([A-Za-z0-9_-]+)/g, "needs['$1']");
      const fn = new Function(
        'github',
        'inputs',
        'needs',
        'format',
        'startsWith',
        'contains',
        'always',
        'cancelled',
        'success',
        `return (${jsExpr});`,
      );
      return fn(
        ctx.github,
        ctx.inputs ?? {},
        ctx.needs ?? {},
        format,
        startsWith,
        contains,
        always,
        cancelled,
        success,
      );
    };

    const evalConcurrencyGroup = (ctx) =>
      String(ci.concurrency?.group ?? '').replace(/\$\{\{([\s\S]+?)\}\}/g, (_, e) => String(evalGhExpr(e.trim(), ctx)));
    const evalCancelInProgress = (ctx) => Boolean(evalGhExpr(unwrapExpr(ci.concurrency?.['cancel-in-progress']), ctx));

    const sha1 = 'a'.repeat(40);
    const sha2 = 'b'.repeat(40);
    const mgReqCtx = {
      github: {
        event_name: 'merge_group',
        ref: 'refs/heads/gh-readonly-queue/main/pr-1-abc',
        sha: sha1,
        event: { action: 'checks_requested', merge_group: { head_sha: sha1 } },
      },
    };
    const mgInvalidatedCtx = {
      github: {
        event_name: 'merge_group',
        ref: 'refs/heads/main',
        sha: sha1,
        event: { action: 'destroyed', reason: 'invalidated', merge_group: { head_sha: sha1 } },
      },
    };
    const mgDequeuedCtx = {
      github: {
        event_name: 'merge_group',
        ref: 'refs/heads/gh-readonly-queue/main/pr-1-abc',
        sha: sha1,
        event: { action: 'destroyed', reason: 'dequeued', merge_group: { head_sha: sha1 } },
      },
    };
    const mgMergedCtx = {
      github: {
        event_name: 'merge_group',
        ref: 'refs/heads/gh-readonly-queue/main/pr-1-abc',
        sha: sha1,
        event: { action: 'destroyed', reason: 'merged', merge_group: { head_sha: sha1 } },
      },
    };
    const mgOtherCtx = {
      github: {
        event_name: 'merge_group',
        ref: 'refs/heads/gh-readonly-queue/main/pr-2-def',
        sha: sha2,
        event: { action: 'checks_requested', merge_group: { head_sha: sha2 } },
      },
    };
    const pushMainCtx = {
      github: { event_name: 'push', ref: 'refs/heads/main', sha: sha1, event: {} },
    };
    const prCtx = {
      github: { event_name: 'pull_request', ref: 'refs/pull/42/merge', sha: sha1, event: {} },
    };
    const depCtx = {
      github: { event_name: 'issue_comment', ref: 'refs/heads/main', sha: sha1, event: {} },
      inputs: { pr: 99 },
    };

    // Exact concurrency grouping: checks_requested and destroyed share one group per head_sha,
    // strictly isolated from push: main (even when squash-merge sha matches) and from other merge groups.
    assert.equal(evalConcurrencyGroup(mgReqCtx), `ci-merge-group-${sha1}`);
    assert.equal(evalConcurrencyGroup(mgInvalidatedCtx), `ci-merge-group-${sha1}`);
    assert.equal(evalConcurrencyGroup(mgDequeuedCtx), `ci-merge-group-${sha1}`);
    assert.equal(evalConcurrencyGroup(mgMergedCtx), `ci-merge-group-${sha1}`);
    assert.equal(evalConcurrencyGroup(mgOtherCtx), `ci-merge-group-${sha2}`);
    assert.equal(evalConcurrencyGroup(pushMainCtx), 'ci-refs/heads/main');
    assert.equal(evalConcurrencyGroup(prCtx), 'ci-refs/pull/42/merge');
    assert.equal(evalConcurrencyGroup(depCtx), 'ci-dependabot-99');

    // cancel-in-progress is true ONLY for non-merged destroyed merge_group, pull_request, and dependabot issue_comment.
    assert.equal(evalCancelInProgress(mgReqCtx), false, 'checks_requested must not cancel in-progress');
    assert.equal(evalCancelInProgress(mgInvalidatedCtx), true, 'destroyed(invalidated) must cancel zombie run');
    assert.equal(evalCancelInProgress(mgDequeuedCtx), true, 'destroyed(dequeued) must cancel zombie run');
    assert.equal(evalCancelInProgress(mgMergedCtx), false, 'destroyed(merged) must never cancel');
    assert.equal(evalCancelInProgress(pushMainCtx), false, 'push:main must never cancel in-progress');
    assert.equal(evalCancelInProgress(prCtx), true);
    assert.equal(evalCancelInProgress(depCtx), true);

    // Topological simulation across ALL jobs in ci.yml: every single job MUST skip on merge_group:destroyed
    // (for invalidated, dequeued, and merged) and core jobs MUST remain runnable on checks_requested.
    const simulateWorkflow = (baseCtx) => {
      const results = {};
      const remaining = new Map(Object.entries(ci.jobs ?? {}));
      while (remaining.size > 0) {
        let progressed = false;
        for (const [jobId, job] of remaining) {
          const deps = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
          if (!deps.every((d) => Object.hasOwn(results, d))) continue;
          const needsObj = {};
          const emptyOutputs = new Proxy({}, { get: () => '' });
          for (const d of deps) needsObj[d] = { result: results[d], outputs: emptyOutputs };
          const upstreamSuccess = deps.every((d) => results[d] === 'success');
          const rawIf = job.if == null ? 'success()' : unwrapExpr(job.if);
          const hasStatusFn = /\b(?:always|failure|cancelled|success)\s*\(/.test(rawIf);
          const effectiveExpr = hasStatusFn ? rawIf : `success() && (${rawIf})`;
          const ran = Boolean(
            evalGhExpr(effectiveExpr, {
              ...baseCtx,
              github: {
                ...baseCtx.github,
                actor: 'oc-worker-for-signature-studio[bot]',
                head_ref: 'agent/issue-1',
                event: {
                  ...baseCtx.github.event,
                  pull_request: {
                    draft: false,
                    user: { login: 'oc-worker-for-signature-studio[bot]' },
                    head: { repo: { full_name: 'signature-studio/signature-studio' } },
                    labels: [],
                  },
                },
                repository: 'signature-studio/signature-studio',
              },
              needs: needsObj,
              upstreamSuccess,
            }),
          );
          results[jobId] = ran ? 'success' : 'skipped';
          remaining.delete(jobId);
          progressed = true;
        }
        assert.ok(progressed, 'ci.yml job dependency graph must be acyclic');
      }
      return results;
    };

    for (const [label, ctx] of [
      ['invalidated', mgInvalidatedCtx],
      ['dequeued', mgDequeuedCtx],
      ['merged', mgMergedCtx],
    ]) {
      const results = simulateWorkflow(ctx);
      const ranJobs = Object.entries(results)
        .filter(([, r]) => r !== 'skipped')
        .map(([id]) => id);
      assert.deepEqual(ranJobs, [], `ci.yml must skip 100% of jobs on merge_group:destroyed (${label})`);
    }

    const reqResults = simulateWorkflow(mgReqCtx);
    for (const mustRun of [
      'scope',
      'audit-expect-fail-scan',
      'audit-expect-fail',
      'tier0',
      'plan',
      'merge-gate-app',
      'merge-gate-engine',
    ]) {
      assert.equal(reqResults[mustRun], 'success', `ci.yml must still run ${mustRun} on merge_group:checks_requested`);
    }
    // Zero App PEM secrets reachable on merge_group (checks_requested or destroyed)
    for (const [jobId, job] of Object.entries(ci.jobs ?? {})) {
      const jobText = JSON.stringify(job);
      if (jobText.includes('GH_APP_PEM') || jobText.includes('GH_REVIEW_APP_PEM')) {
        assert.equal(
          reqResults[jobId],
          'skipped',
          `secret-bearing job ${jobId} must never be reachable on merge_group`,
        );
      }
    }
  });
});
