#!/usr/bin/env node
// tools/harness/pm/index.mjs
// Modular Harness V3 PM engine CLI & public API entrypoint (replaces 7,415-line pm-triage.mjs monolith).
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPlan } from './apply.mjs';
import { redriveClientErrorReports } from './client-error.mjs';
import {
  checkBudget,
  collectClientErrorTargets,
  collectClosedIssues,
  collectDecomposeTarget,
  collectOpenIssues,
  collectOpenPrsPaginated,
} from './collect.mjs';
import {
  buildClientErrorPrompt,
  buildDecomposePrompt,
  buildPmPrompt,
  buildRetryPrompt,
  wrapUntrustedData,
} from './prompt.mjs';
import { validatePmPlan } from './validate.mjs';

export * from './apply.mjs';
export * from './client-error.mjs';
export * from './collect.mjs';
export * from './prompt.mjs';
export * from './validate.mjs';

function readOpt(filePath) {
  return filePath && existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'collect-open') {
    const [repo] = rest;
    if (!repo) return 2;
    process.stdout.write(`${JSON.stringify(collectOpenIssues(repo))}\n`);
    return 0;
  }
  if (cmd === 'collect-closed') {
    const [repo] = rest;
    if (!repo) return 2;
    process.stdout.write(`${JSON.stringify(collectClosedIssues(repo))}\n`);
    return 0;
  }
  if (cmd === 'collect-open-prs') {
    const [repo] = rest;
    if (!repo) return 2;
    // Emit { pullRequests, truncated } so JSON serialization preserves pagination truncation for fail-closed split validation.
    process.stdout.write(`${JSON.stringify(collectOpenPrsPaginated(repo))}\n`);
    return 0;
  }
  if (cmd === 'collect-decompose') {
    const [repo, issueNum] = rest;
    if (!repo || !issueNum) return 2;
    process.stdout.write(`${JSON.stringify(collectDecomposeTarget(repo, issueNum))}\n`);
    return 0;
  }
  if (cmd === 'collect-client-errors') {
    const [repo, triggerIssue = null] = rest;
    if (!repo) return 2;
    process.stdout.write(`${JSON.stringify(collectClientErrorTargets(repo, triggerIssue))}\n`);
    return 0;
  }
  if (cmd === 'precheck') {
    const snapshot = JSON.parse(readFileSync(rest[0], 'utf8'));
    const budget = checkBudget({
      mode:
        snapshot.mode ??
        (snapshot.clientErrorMode ? 'client-error' : snapshot.decomposeTarget ? 'decompose' : 'replenish'),
      openIssues: snapshot.openIssues ?? [],
      decomposeTarget: snapshot.decomposeTarget ?? null,
      clientErrorTargets: snapshot.clientErrorTargets ?? null,
    });
    process.stdout.write(`${JSON.stringify(budget)}\n`);
    return 0;
  }
  if (cmd === 'build-prompt') {
    const [agentsFile, planFile, instructionsFile, snapshotFile] = rest;
    const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const instructionsTail = readOpt(instructionsFile).split('\n').slice(-120).join('\n');
    process.stdout.write(
      buildPmPrompt({
        agentsMd: readOpt(agentsFile),
        planMd: readOpt(planFile),
        instructionsTail,
        snapshot,
      }),
    );
    return 0;
  }
  if (cmd === 'build-retry-prompt') {
    const [promptFile, rawPlanFile, errFile] = rest;
    if (!promptFile || !rawPlanFile || !errFile) return 2;
    process.stdout.write(
      buildRetryPrompt({
        originalPrompt: readOpt(promptFile),
        priorOutput: readOpt(rawPlanFile),
        validationError: readOpt(errFile),
      }),
    );
    return 0;
  }
  if (cmd === 'validate') {
    const [rawFile, snapshotFile] = rest;
    const rawText = readFileSync(rawFile, 'utf8');
    const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const validated = validatePmPlan(rawText, {
      mode: snapshot.mode ?? 'replenish',
      openIssues: snapshot.openIssues ?? [],
      closedIssues: snapshot.closedIssues ?? [],
      openPrs: snapshot.openPrs ?? [],
      openPrsTruncated: Boolean(snapshot.openPrsTruncated || snapshot.openPrs?.truncated),
      decomposeTarget: snapshot.decomposeTarget ?? null,
      clientErrorMode: Boolean(snapshot.clientErrorMode),
      clientErrorTargets: snapshot.clientErrorTargets ?? null,
      maxNewIssues: Number.isInteger(snapshot.maxNewIssues) ? snapshot.maxNewIssues : null,
    });
    if (!validated.ok) {
      process.stderr.write(`pm: validation failed (${validated.error})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(validated, null, 2)}\n`);
    return 0;
  }
  if (cmd === 'apply') {
    const [planFile] = rest;
    const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
    if (!repo || !planFile) return 2;
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    const result = applyPlan(repo, plan);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result?.continuation?.error) {
      process.stderr.write(`pm: post-apply client-error rearm failed (${result.continuation.error})\n`);
      return 1;
    }
    return 0;
  }
  if (cmd === 'redrive-client-errors') {
    const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
    if (!repo) return 2;
    const flags = new Set(rest.filter((a) => a.startsWith('--')));
    const reasonFile = rest.find((a) => !a.startsWith('--')) ?? '';
    const result = redriveClientErrorReports(repo, {
      rearm: flags.has('--rearm'),
      reason: reasonFile && reasonFile !== '/dev/null' ? readOpt(reasonFile) : '',
      triggerIssueNum: process.env.TRIGGER_ISSUE_NUM || '',
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  process.stderr.write(
    'usage: tools/harness/pm/index.mjs collect-open|collect-closed|collect-open-prs|collect-decompose|collect-client-errors|precheck|build-prompt|build-retry-prompt|validate|apply|redrive-client-errors ...\n',
  );
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`pm: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}

export { buildClientErrorPrompt, buildDecomposePrompt, buildPmPrompt, buildRetryPrompt, wrapUntrustedData };
