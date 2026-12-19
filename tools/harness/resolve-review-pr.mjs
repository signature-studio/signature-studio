#!/usr/bin/env node
// tools/harness/resolve-review-pr.mjs --pr N --head-sha SHA --mode review|auto-merge
// Fail-closed validator for review.yml runs dispatched by dispatch.yml (target=review-recheck).
// Dependabot PRs are accepted only for mode=auto-merge (gate re-check without re-running dependabot-ci).
// Writes ok/mode/pr_number/head_sha/base_ref to $GITHUB_OUTPUT (mode: review -> run, auto-merge -> recheck).
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPENDABOT_LOGIN } from './constants.mjs';

const MODES = Object.freeze({ review: 'run', 'auto-merge': 'recheck' });

export function validateReviewPr({ pr = {}, repo = '', expectedSha = '', mode = '' } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!Object.hasOwn(MODES, mode)) return fail(`invalid mode: ${String(mode)}`);
  if (String(pr?.state ?? '').toLowerCase() !== 'open') return fail('PR is not open');
  if (pr?.draft) return fail('PR is draft');
  // Dependabot: never LLM-reviewed (CI runs via target=dependabot-ci); only the cheap auto-merge re-check is allowed.
  if (String(pr?.user?.login ?? '') === DEPENDABOT_LOGIN && mode !== 'auto-merge') {
    return fail('Dependabot PRs use target=dependabot-ci (review-recheck only supports mode=auto-merge)');
  }
  const headRepo = String(pr?.head?.repo?.full_name ?? '');
  const baseRepo = String(pr?.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo || baseRepo !== repo) return fail('fork or repository mismatch');
  const headSha = String(pr?.head?.sha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(headSha) || headSha !== String(expectedSha).toLowerCase()) {
    return fail('stale or mismatched head SHA');
  }
  const baseRef = String(pr?.base?.ref ?? '');
  if (baseRef !== 'main' && !/^agent\/issue-[1-9][0-9]*$/.test(baseRef))
    return fail(`unsupported base ref: ${baseRef}`);
  return { ok: true, mode: MODES[mode], prNumber: Number(pr.number), headSha, baseRef };
}

function writeRejected() {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'ok=false\n', 'utf8');
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i]] = argv[i + 1];
  const prNumber = Number(args['--pr']);
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || !repo) {
    process.stderr.write(
      'usage: resolve-review-pr.mjs --pr N --head-sha SHA --mode review|auto-merge (GH_REPO required)\n',
    );
    writeRejected();
    return;
  }
  const pr = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/pulls/${prNumber}`], { encoding: 'utf8' }));
  const result = validateReviewPr({ pr, repo, expectedSha: args['--head-sha'] ?? '', mode: args['--mode'] ?? '' });
  if (!result.ok) {
    process.stderr.write(`resolve-review-pr: rejected (${result.reason})\n`);
    writeRejected();
    return;
  }
  const out = `ok=true\nmode=${result.mode}\npr_number=${result.prNumber}\nhead_sha=${result.headSha}\nbase_ref=${result.baseRef}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, out, 'utf8');
  process.stdout.write(out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
