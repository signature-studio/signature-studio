#!/usr/bin/env node
// tools/select-targets.mjs select | claim TARGETS : 作業フロー(.github/workflows/agent-v2.yml)が起動する Issue を決める。
// チケット・エージェントの状態は全て GitHub Project #3 と pm-work/project-bridge で管理する(ready/pm-hold/running/failed ラベルや /retry は廃止)。
// 起動トリガーは Bridge App (oc-bridge-for-signature-studio[bot]) が投稿した <!-- project-bridge:run --> / <!-- project-bridge:run:sendback --> / <!-- project-bridge:run:llm-sendback --> コメントのみ。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_BOT_LOGIN } from './harness-v2/constants.mjs';

export const BRIDGE_RUN_MARKER = '<!-- project-bridge:run -->';
export const BRIDGE_SENDBACK_MARKER = '<!-- project-bridge:run:sendback -->';
export const BRIDGE_LLM_SENDBACK_MARKER = '<!-- project-bridge:run:llm-sendback -->';

const maxBuffer = 256 * 1024 * 1024;
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'inherit'] });
const api = (path, jq) => JSON.parse(gh('api', path, ...(jq ? ['--jq', jq] : [])));
const names = (issue) => new Set((issue.labels ?? []).map((l) => l.name));
const log = (message) => process.stderr.write(`select: ${message}\n`);

export function parseTriggerComment(comment) {
  if (!comment || comment.user?.type !== 'Bot' || comment.user?.login !== BRIDGE_BOT_LOGIN) {
    return { ok: false, sendback: false };
  }
  const body = String(comment.body ?? '').trim();
  if (body === BRIDGE_RUN_MARKER) return { ok: true, sendback: false };
  if (body === BRIDGE_SENDBACK_MARKER || body === BRIDGE_LLM_SENDBACK_MARKER) {
    return { ok: true, sendback: true };
  }
  return { ok: false, sendback: false };
}

export function reason(issue, { openBlockers, subIssues }) {
  if (issue.pull_request) return 'PR である';
  if (issue.state !== 'open') return '閉じている';
  if (issue.type?.name !== 'Task') return `Issue の Type が Task でない(${issue.type?.name ?? '無し'})`;
  if (subIssues > 0) return 'sub-issue を持つ(親)';
  if (openBlockers > 0) return `blocked by の open が ${openBlockers} 件ある`;
  return '';
}

function state(repo, n) {
  const issue = api(`repos/${repo}/issues/${n}`, '{number, state, pull_request, type, labels: [.labels[]? | {name}]}');
  if (issue.pull_request) return { issue, openBlockers: 0, subIssues: 0 };
  const blocked = api(`repos/${repo}/issues/${n}/dependencies/blocked_by?per_page=100`, '[.[] | {number, state}]');
  const subs = api(`repos/${repo}/issues/${n}/sub_issues?per_page=100`, '[.[] | {number}]');
  return { issue, openBlockers: blocked.filter((b) => b.state === 'open').length, subIssues: subs.length };
}

export function candidates(eventName, event) {
  if (eventName !== 'issue_comment' || event?.issue?.pull_request) {
    return { numbers: [], sendback: false };
  }
  const trigger = parseTriggerComment(event.comment);
  if (!trigger.ok) {
    log(`対象外のコメントのため起動しない(sender=${event.sender?.login ?? '(不明)'})`);
    return { numbers: [], sendback: false };
  }
  return { numbers: [event.issue.number], sendback: trigger.sendback };
}

function select(repo) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const { numbers, sendback } = candidates(process.env.GITHUB_EVENT_NAME, event);
  const targets = [];
  const labels = new Set();
  const issueLabels = {};
  for (const n of [...new Set(numbers)].sort((a, b) => a - b)) {
    const s = state(repo, n);
    const why = reason(s.issue, s);
    if (why) log(`#${n} は起動しない: ${why}`);
    else {
      targets.push(n);
      const mine = [...names(s.issue)].sort();
      mine.forEach((l) => labels.add(l));
      issueLabels[n] = mine.join(',');
    }
  }
  return { targets, sendback, labels: [...labels].sort().join(','), issue_labels: issueLabels };
}

function claim(repo, targets) {
  const claimed = [];
  for (const n of targets) {
    const s = state(repo, n);
    const why = reason(s.issue, s);
    if (why) {
      log(`#${n} は起動しない: ${why}`);
      continue;
    }
    claimed.push(n);
    log(`#${n} を起動する`);
  }
  return { claimed };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  const [mode, targets = '[]'] = process.argv.slice(2);
  if (mode === 'select') process.stdout.write(`${JSON.stringify(select(repo))}\n`);
  else if (mode === 'claim') process.stdout.write(`${JSON.stringify(claim(repo, JSON.parse(targets)))}\n`);
  else {
    process.stderr.write('usage: select-targets.mjs select | claim TARGETS\n');
    process.exit(2);
  }
}
