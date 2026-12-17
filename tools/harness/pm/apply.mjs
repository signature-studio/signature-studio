// tools/harness/pm/apply.mjs
// Idempotent GitHub GraphQL/REST applier for validated Harness V3 PM plans.
// Fail-closed Project #3 Status + Size + Task issueType validation before first mutation,
// strict canonical camelCase keys, same-plan blockedByLocal resolution, atomic split creation
// with rollback compensation + post-close coupled unblocks, and Size/Status sync on every created Task.
import { execFileSync } from 'node:child_process';
import {
  CLIENT_ERROR_HANDOFF_MARKER,
  CLIENT_ERROR_LINKED_MARKER_PREFIX,
  CLIENT_ERROR_VERDICT_MARKER_PREFIX,
  buildPromotedClientErrorTaskBody,
  redriveClientErrorReports,
} from './client-error.mjs';
import { PROJECT_NUMBER, PROJECT_ORG, ghGql } from './collect.mjs';
import { VALID_SIZES } from './validate.mjs';

export const PM_MARKER = '<!-- harness-v3:pm-triage -->';
export const PM_DECOMPOSED_MARKER_PREFIX = '<!-- harness-v3:pm-decomposed';
export const PM_SPLIT_MARKER_PREFIX = '<!-- harness-v3:pm-split';
export const PM_CREATE_ABORTED_MARKER = '<!-- harness-v3:pm-create-aborted -->';
const COMPENSATE_CLOSE_MAX_ATTEMPTS = 3;

function defaultGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

const Q_REPO_AND_PROJECT = `
query($owner: String!, $name: String!, $org: String!, $projNum: Int!) {
  repository(owner: $owner, name: $name) {
    id
    issueTypes(first: 20) { nodes { id name } }
  }
  organization(login: $org) {
    projectV2(number: $projNum) {
      id
      statusField: field(name: "Status") {
        ... on ProjectV2SingleSelectField {
          id
          options { id name }
        }
      }
      sizeField: field(name: "Size") {
        ... on ProjectV2SingleSelectField {
          id
          options { id name }
        }
      }
    }
  }
}`;

const M_CREATE_ISSUE = `
mutation($repoId: ID!, $title: String!, $body: String!, $typeId: ID!) {
  createIssue(input: { repositoryId: $repoId, title: $title, body: $body, issueTypeId: $typeId }) {
    issue { id number url }
  }
}`;

const M_ADD_PROJECT_ITEM = `
mutation($projectId: ID!, $contentId: ID!) {
  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
    item { id }
  }
}`;

const M_SET_PROJECT_FIELD = `
mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: ID!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }
  ) {
    projectV2Item { id }
  }
}`;

const Q_ISSUE_NODE = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { id state }
  }
}`;

const M_ADD_BLOCKED_BY = `
mutation($issueId: ID!, $blockingIssueId: ID!) {
  addBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) {
    issue { id }
  }
}`;

const M_REMOVE_BLOCKED_BY = `
mutation($issueId: ID!, $blockingIssueId: ID!) {
  removeBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) {
    issue { id }
  }
}`;

export function compensateCreatedIssue(repo, { number, body = '', itemId = null }, reason, { execGh, meta }) {
  const issueNum = Number(number);
  if (!Number.isInteger(issueNum) || issueNum <= 0) return { compensated: false, error: 'invalid issue number' };
  const markedBody = body.includes(PM_CREATE_ABORTED_MARKER) ? body : `${body}\n\n${PM_CREATE_ABORTED_MARKER}`;
  let closed = false;
  let lastErr = 'unknown close error';
  for (let attempt = 1; attempt <= COMPENSATE_CLOSE_MAX_ATTEMPTS; attempt += 1) {
    try {
      execGh([
        'api',
        '-X',
        'PATCH',
        `repos/${repo}/issues/${issueNum}`,
        '-f',
        'state=closed',
        '-f',
        'state_reason=not_planned',
        '-f',
        `body=${markedBody}`,
      ]);
      closed = true;
      break;
    } catch (err) {
      lastErr = String(err?.message ?? err);
    }
  }
  if (!closed) return { compensated: false, error: lastErr };
  try {
    execGh([
      'api',
      '-X',
      'POST',
      `repos/${repo}/issues/${issueNum}/comments`,
      '-f',
      `body=${PM_CREATE_ABORTED_MARKER}\nTask setup aborted (${reason}); closing half-created issue #${issueNum}.`,
    ]);
  } catch {
    /* best-effort audit comment */
  }
  const doneOpt = meta?.statusOptions?.get('Done');
  if (doneOpt && itemId && meta?.projectId && meta?.statusFieldId) {
    try {
      ghGql(
        M_SET_PROJECT_FIELD,
        { projectId: meta.projectId, itemId, fieldId: meta.statusFieldId, optionId: doneOpt },
        { execGh },
      );
    } catch {
      /* best-effort Project #3 Done sync */
    }
  }
  return { compensated: true, error: null };
}

function validateProjectMeta(repo, meta) {
  if (!meta?.repoId) {
    throw new Error(`apply: repository ${repo} ID unavailable`);
  }
  if (!meta.taskTypeId) {
    throw new Error(`apply: repository ${repo} missing required "Task" issueType (fail-closed)`);
  }
  if (!meta.projectId) {
    throw new Error(`apply: Project ${PROJECT_ORG}/${PROJECT_NUMBER} not accessible (fail-closed)`);
  }
  if (!meta.statusFieldId || !meta.statusOptions?.get('Ready') || !meta.statusOptions?.get('Backlog')) {
    throw new Error(
      `apply: Project ${PROJECT_ORG}/${PROJECT_NUMBER} Status field missing required Ready/Backlog options (fail-closed)`,
    );
  }
  const missingSizes = VALID_SIZES.filter((s) => !meta.sizeOptions?.get(s));
  if (!meta.sizeFieldId || missingSizes.length > 0) {
    throw new Error(
      `apply: Project ${PROJECT_ORG}/${PROJECT_NUMBER} Size field missing required options (${missingSizes.join(', ') || 'field absent'}) (fail-closed)`,
    );
  }
}

function resolveLocalBlockerIds(blockedByLocal, priorCreated, label) {
  const ids = [];
  for (const rawIdx of blockedByLocal ?? []) {
    const idx = Number(rawIdx);
    const target = Number.isInteger(idx) && idx >= 0 && idx < priorCreated.length ? priorCreated[idx] : null;
    if (!target?.id) {
      throw new Error(`apply: unresolved blockedByLocal index ${JSON.stringify(rawIdx)} for ${label}`);
    }
    if (!ids.includes(target.id)) ids.push(target.id);
  }
  return ids;
}

function createTaskIssue(repo, meta, { title, body, size = 'M', blockedBy = [], localBlockerIds = [] }, deps) {
  validateProjectMeta(repo, meta);
  const resolvedSize = VALID_SIZES.includes(String(size ?? 'M').toUpperCase())
    ? String(size ?? 'M').toUpperCase()
    : 'M';
  const sizeOptionId = meta.sizeOptions.get(resolvedSize);
  if (!sizeOptionId) {
    throw new Error(`apply: Project ${PROJECT_ORG}/${PROJECT_NUMBER} missing Size option ${resolvedSize}`);
  }
  const [owner, name] = repo.split('/');
  const fullBody = body.includes(PM_MARKER) ? body : `${PM_MARKER}\n${body}`;
  const created = ghGql(M_CREATE_ISSUE, { repoId: meta.repoId, title, body: fullBody, typeId: meta.taskTypeId }, deps)
    ?.createIssue?.issue;
  if (!created?.id || !created?.number) {
    throw new Error(`apply: failed to create issue "${title}"`);
  }

  let itemId = null;
  try {
    let liveBlockers = 0;
    const attachedIds = new Set();
    for (const blockerId of localBlockerIds) {
      if (!blockerId || attachedIds.has(blockerId)) continue;
      ghGql(M_ADD_BLOCKED_BY, { issueId: created.id, blockingIssueId: blockerId }, deps);
      attachedIds.add(blockerId);
      liveBlockers += 1;
    }
    for (const bNum of blockedBy) {
      const bNode = ghGql(Q_ISSUE_NODE, { owner, name, number: Number(bNum) }, deps)?.repository?.issue;
      if (bNode?.id && String(bNode.state).toUpperCase() === 'OPEN' && !attachedIds.has(bNode.id)) {
        ghGql(M_ADD_BLOCKED_BY, { issueId: created.id, blockingIssueId: bNode.id }, deps);
        attachedIds.add(bNode.id);
        liveBlockers += 1;
      }
    }

    itemId =
      ghGql(M_ADD_PROJECT_ITEM, { projectId: meta.projectId, contentId: created.id }, deps)?.addProjectV2ItemById?.item
        ?.id ?? null;
    if (!itemId) {
      throw new Error(`apply: failed to add issue #${created.number} to Project ${PROJECT_ORG}/${PROJECT_NUMBER}`);
    }
    ghGql(
      M_SET_PROJECT_FIELD,
      { projectId: meta.projectId, itemId, fieldId: meta.sizeFieldId, optionId: sizeOptionId },
      deps,
    );
    const statusName = liveBlockers > 0 ? 'Backlog' : 'Ready';
    const statusOptionId = meta.statusOptions.get(statusName);
    if (!statusOptionId) {
      throw new Error(`apply: Project ${PROJECT_ORG}/${PROJECT_NUMBER} missing Status option ${statusName}`);
    }
    ghGql(
      M_SET_PROJECT_FIELD,
      { projectId: meta.projectId, itemId, fieldId: meta.statusFieldId, optionId: statusOptionId },
      deps,
    );
    return {
      number: Number(created.number),
      id: created.id,
      url: created.url,
      body: fullBody,
      size: resolvedSize,
      itemId,
      liveBlockers,
    };
  } catch (err) {
    const reason = String(err?.message ?? err).slice(0, 200);
    compensateCreatedIssue(repo, { number: created.number, body: fullBody, itemId }, reason, {
      execGh: deps.execGh,
      meta,
    });
    throw err;
  }
}

function applyUnblockEdge(owner, name, u, gqlDeps) {
  const issueNode = ghGql(Q_ISSUE_NODE, { owner, name, number: Number(u.issue) }, gqlDeps)?.repository?.issue;
  const blockerNode = ghGql(Q_ISSUE_NODE, { owner, name, number: Number(u.removeBlocker) }, gqlDeps)?.repository?.issue;
  if (issueNode?.id && blockerNode?.id) {
    ghGql(M_REMOVE_BLOCKED_BY, { issueId: issueNode.id, blockingIssueId: blockerNode.id }, gqlDeps);
    return true;
  }
  return false;
}

export function applyPlan(repo, plan, deps = {}) {
  const execGh = deps.execGh ?? defaultGh;
  const gqlDeps = { execGh };
  if (!plan || plan.action !== 'apply') {
    return { applied: false, createdIssues: [], unblocks: [], splits: [], clientErrors: [] };
  }

  const [owner, name] = String(repo).split('/');
  const metaData = ghGql(Q_REPO_AND_PROJECT, { owner, name, org: PROJECT_ORG, projNum: PROJECT_NUMBER }, gqlDeps);
  const repoNode = metaData?.repository;
  const projNode = metaData?.organization?.projectV2;
  const taskType = (repoNode?.issueTypes?.nodes ?? []).find((t) => t?.name === 'Task');
  const statusOptions = new Map((projNode?.statusField?.options ?? []).map((o) => [String(o.name), String(o.id)]));
  const sizeOptions = new Map((projNode?.sizeField?.options ?? []).map((o) => [String(o.name), String(o.id)]));
  const meta = {
    repoId: repoNode?.id ?? null,
    taskTypeId: taskType?.id ?? null,
    projectId: projNode?.id ?? null,
    statusFieldId: projNode?.statusField?.id ?? null,
    statusOptions,
    sizeFieldId: projNode?.sizeField?.id ?? null,
    sizeOptions,
  };
  // Fail closed BEFORE the first mutation when repository Task type or Project #3 Status/Size metadata is unavailable.
  validateProjectMeta(repo, meta);

  const createdIssues = [];
  const topLevelCreated = [];
  for (let i = 0; i < (plan.issues ?? []).length; i += 1) {
    const spec = plan.issues[i];
    const localBlockerIds = resolveLocalBlockerIds(spec.blockedByLocal, topLevelCreated, `issue[${i}]`);
    const created = createTaskIssue(repo, meta, { ...spec, localBlockerIds }, gqlDeps);
    topLevelCreated.push(created);
    createdIssues.push({ ...created, title: spec.title });
    if (plan.mode === 'decompose' && plan.decomposeTargetNumber) {
      const targetNode = ghGql(Q_ISSUE_NODE, { owner, name, number: Number(plan.decomposeTargetNumber) }, gqlDeps)
        ?.repository?.issue;
      if (targetNode?.id) {
        ghGql(M_ADD_BLOCKED_BY, { issueId: targetNode.id, blockingIssueId: created.id }, gqlDeps);
      }
      const marker = `${PM_DECOMPOSED_MARKER_PREFIX} prereq=#${created.number} -->`;
      execGh([
        'api',
        '-X',
        'POST',
        `repos/${repo}/issues/${plan.decomposeTargetNumber}/comments`,
        '-f',
        `body=${marker} Filed prerequisite task #${created.number}: ${spec.title}`,
      ]);
    }
  }

  // Partition unblocks: standalone unblocks run immediately; unblocks detaching a split target are deferred until
  // AFTER all replacements are created and the split target is closed atomically.
  const splitTargetNums = new Set((plan.splits ?? []).map((s) => Number(s.targetIssue)).filter(Number.isInteger));
  const standaloneUnblocks = [];
  const coupledUnblocksByTarget = new Map();
  for (const u of plan.unblocks ?? []) {
    const remNum = Number(u.removeBlocker);
    if (splitTargetNums.has(remNum)) {
      if (!coupledUnblocksByTarget.has(remNum)) coupledUnblocksByTarget.set(remNum, []);
      coupledUnblocksByTarget.get(remNum).push(u);
    } else {
      standaloneUnblocks.push(u);
    }
  }

  const appliedUnblocks = [];
  for (const u of standaloneUnblocks) {
    if (applyUnblockEdge(owner, name, u, gqlDeps)) appliedUnblocks.push(u);
  }

  const appliedSplits = [];
  for (const s of plan.splits ?? []) {
    const inheritedBlockers = Array.isArray(s.inheritedBlockers) ? s.inheritedBlockers : [];
    const repNums = [];
    const splitCreated = [];
    try {
      for (let r = 0; r < (s.replacements ?? []).length; r += 1) {
        const rep = s.replacements[r];
        const localBlockerIds = resolveLocalBlockerIds(
          rep.blockedByLocal,
          splitCreated,
          `split #${s.targetIssue} replacement[${r}]`,
        );
        const mergedBlockedBy = [...new Set([...(rep.blockedBy ?? []), ...inheritedBlockers])].sort((a, b) => a - b);
        const created = createTaskIssue(repo, meta, { ...rep, blockedBy: mergedBlockedBy, localBlockerIds }, gqlDeps);
        splitCreated.push(created);
        repNums.push(created.number);
      }
      const marker = `${PM_SPLIT_MARKER_PREFIX} replacements=${repNums.map((n) => `#${n}`).join(',')} -->`;
      execGh([
        'api',
        '-X',
        'POST',
        `repos/${repo}/issues/${s.targetIssue}/comments`,
        '-f',
        `body=${marker} Split into ${repNums.map((n) => `#${n}`).join(', ')}: ${s.reason}`,
      ]);
      execGh([
        'api',
        '-X',
        'PATCH',
        `repos/${repo}/issues/${s.targetIssue}`,
        '-f',
        'state=closed',
        '-f',
        'state_reason=not_planned',
      ]);
    } catch (err) {
      const reason = `split #${s.targetIssue} aborted: ${String(err?.message ?? err).slice(0, 160)}`;
      for (const created of splitCreated) {
        compensateCreatedIssue(repo, created, reason, { execGh, meta });
      }
      throw err;
    }

    for (let r = 0; r < splitCreated.length; r += 1) {
      createdIssues.push({ ...splitCreated[r], title: s.replacements[r].title });
    }
    for (const u of coupledUnblocksByTarget.get(Number(s.targetIssue)) ?? []) {
      if (applyUnblockEdge(owner, name, u, gqlDeps)) appliedUnblocks.push(u);
    }
    appliedSplits.push({ targetIssue: s.targetIssue, replacements: repNums });
  }

  const clientErrors = [];
  for (const v of plan.clientErrorVerdicts ?? []) {
    if (v.verdict === 'not_planned') {
      const body = `${CLIENT_ERROR_VERDICT_MARKER_PREFIX}not_planned category=${v.category} --> Closing as not_planned (${v.category}): ${v.rationale}`;
      execGh(['api', '-X', 'POST', `repos/${repo}/issues/${v.issueNumber}/comments`, '-f', `body=${body}`]);
      execGh([
        'api',
        '-X',
        'PATCH',
        `repos/${repo}/issues/${v.issueNumber}`,
        '-f',
        'state=closed',
        '-f',
        'state_reason=not_planned',
      ]);
      clientErrors.push({ issueNumber: v.issueNumber, verdict: v.verdict });
    } else if (v.verdict === 'will_fix_at_other_issues') {
      const links = v.linkedIssues.map((n) => `#${n}`).join(', ');
      const body = `${CLIENT_ERROR_VERDICT_MARKER_PREFIX}will_fix_at_other_issues --> ${CLIENT_ERROR_LINKED_MARKER_PREFIX} issues=${links} --> Tracked by ${links}: ${v.rationale}`;
      execGh(['api', '-X', 'POST', `repos/${repo}/issues/${v.issueNumber}/comments`, '-f', `body=${body}`]);
      execGh([
        'api',
        '-X',
        'PATCH',
        `repos/${repo}/issues/${v.issueNumber}`,
        '-f',
        'state=closed',
        '-f',
        'state_reason=completed',
      ]);
      clientErrors.push({ issueNumber: v.issueNumber, verdict: v.verdict, linkedIssues: v.linkedIssues });
    } else if (v.verdict === 'ready_for_fix') {
      const promotedBody = buildPromotedClientErrorTaskBody({
        sourceIssue: v.issueNumber,
        fingerprint: v.fingerprint,
        taskBody: v.taskBody,
      });
      const created = createTaskIssue(
        repo,
        meta,
        { title: v.taskTitle, body: promotedBody, size: v.size ?? 'M' },
        gqlDeps,
      );
      const body = `${CLIENT_ERROR_VERDICT_MARKER_PREFIX}ready_for_fix promoted=#${created.number} --> Promoted to Task #${created.number}: ${v.rationale}`;
      execGh(['api', '-X', 'POST', `repos/${repo}/issues/${v.issueNumber}/comments`, '-f', `body=${body}`]);
      execGh([
        'api',
        '-X',
        'PATCH',
        `repos/${repo}/issues/${v.issueNumber}`,
        '-f',
        'state=closed',
        '-f',
        'state_reason=completed',
      ]);
      createdIssues.push({ ...created, title: v.taskTitle });
      clientErrors.push({ issueNumber: v.issueNumber, verdict: v.verdict, promotedIssue: created.number });
    }
  }

  for (const h of plan.clientErrorHandoffs ?? []) {
    const body = `${CLIENT_ERROR_HANDOFF_MARKER} Requires owner/harness investigation: ${h.rationale}`;
    execGh(['api', '-X', 'POST', `repos/${repo}/issues/${h.issueNumber}/comments`, '-f', `body=${body}`]);
    clientErrors.push({ issueNumber: h.issueNumber, handoff: true });
  }

  let continuation = null;
  if (plan.mode === 'client-error') {
    try {
      continuation = redriveClientErrorReports(repo, { rearm: true, execGh });
    } catch (err) {
      continuation = { error: String(err?.message ?? err) };
    }
  }

  return {
    applied: true,
    createdIssues,
    unblocks: appliedUnblocks,
    splits: appliedSplits,
    clientErrors,
    continuation,
  };
}
