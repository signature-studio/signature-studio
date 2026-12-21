#!/usr/bin/env node
// tools/harness/worker/mq-guard.mjs [GH_REPO] [ISSUE]
// Queries live GitHub GraphQL for an open same-repo PR on agent/issue-<ISSUE> that is currently
// enrolled in GitHub Merge Queue (mergeQueueEntry != null). Always exits 0 (L-138) and prints a
// compact single-line JSON object to stdout, failing open to {"queued":false} on API/parse errors.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_FULL_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ISSUE_NUM_RE = /^[1-9][0-9]*$/;
const SHA_40_RE = /^[0-9a-f]{40}$/i;
const MQ_STATE_RE = /^[A-Z_]{1,32}$/;

export const MQ_LOOKUP_QUERY = `
query($owner: String!, $name: String!, $headRefName: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 10, states: [OPEN], headRefName: $headRefName) {
      nodes {
        number
        headRefOid
        isCrossRepository
        headRepository {
          nameWithOwner
        }
        mergeQueueEntry {
          position
          state
        }
      }
    }
  }
}
`.trim();

export function parseQueuedPrResponse(payload, repoFull) {
  const nodes = payload?.data?.repository?.pullRequests?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { queued: false };
  }
  const expectedRepo = String(repoFull ?? '').toLowerCase();
  const queued = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.isCrossRepository === true) continue;
    const headRepo = typeof node.headRepository?.nameWithOwner === 'string' ? node.headRepository.nameWithOwner : '';
    if (headRepo && expectedRepo && headRepo.toLowerCase() !== expectedRepo) continue;
    if (!Number.isInteger(node.number) || node.number <= 0) continue;
    if (typeof node.headRefOid !== 'string' || !SHA_40_RE.test(node.headRefOid)) continue;
    const mq = node.mergeQueueEntry;
    if (!mq || typeof mq !== 'object') continue;
    const position = Number.isInteger(mq.position) && mq.position > 0 ? mq.position : null;
    const rawState = typeof mq.state === 'string' ? mq.state.trim() : '';
    const mqState = MQ_STATE_RE.test(rawState) ? rawState : 'UNKNOWN';
    queued.push({
      queued: true,
      pr: node.number,
      headSha: node.headRefOid.toLowerCase(),
      mqState,
      position,
    });
  }
  if (queued.length === 0) {
    return { queued: false };
  }
  queued.sort((a, b) => {
    const pa = a.position ?? Number.MAX_SAFE_INTEGER;
    const pb = b.position ?? Number.MAX_SAFE_INTEGER;
    return pa !== pb ? pa - pb : a.pr - b.pr;
  });
  return queued[0];
}

export function lookupQueuedPr(repoFull, issueNumber, { exec = execFileSync } = {}) {
  const repo = String(repoFull ?? '').trim();
  const issue = String(issueNumber ?? '').trim();
  if (!REPO_FULL_RE.test(repo) || !ISSUE_NUM_RE.test(issue)) {
    return { queued: false };
  }
  const [owner, name] = repo.split('/');
  const headRefName = `agent/issue-${issue}`;
  let raw = '';
  try {
    raw = exec(
      'gh',
      [
        'api',
        'graphql',
        '-f',
        `query=${MQ_LOOKUP_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-f',
        `headRefName=${headRefName}`,
      ],
      { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (err) {
    const detail = String(err?.stderr ?? err?.message ?? '').trim();
    if (detail) {
      process.stderr.write(`mq-guard: live GraphQL lookup failed for #${issue}: ${detail.slice(0, 240)}\n`);
    }
    return { queued: false };
  }
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { queued: false };
  }
  try {
    return parseQueuedPrResponse(JSON.parse(trimmed), repo);
  } catch {
    return { queued: false };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoFull = process.argv[2] ?? process.env.GH_REPO ?? '';
  const issueNumber = process.argv[3] ?? process.env.ISSUE ?? '';
  const result = lookupQueuedPr(repoFull, issueNumber);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
