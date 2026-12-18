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
  findExistingClientErrorVerdict,
  redriveClientErrorReports,
  validateRationaleText,
} from './client-error.mjs';
import {
  PROJECT_NUMBER,
  PROJECT_ORG,
  extractDecomposedPrereqs,
  ghGql,
  isTrustedIssueAuthor,
  normalizeGraphqlIssueAuthor,
} from './collect.mjs';
import { VALID_SIZES, canSplitInProgressTarget } from './validate.mjs';

export const PM_MARKER = '<!-- harness-v3:pm-triage -->';
export const PM_DECOMPOSED_MARKER_PREFIX = '<!-- harness-v3:pm-decomposed';
export const PM_SPLIT_MARKER_PREFIX = '<!-- harness-v3:pm-split';
export const PM_CREATE_ABORTED_MARKER = '<!-- harness-v3:pm-create-aborted -->';
const COMPENSATE_CLOSE_MAX_ATTEMPTS = 3;
const ALLOWED_SPLIT_STATUSES = new Set(['Backlog', 'Ready']);
const BLOCKER_NOT_FOUND_RE = /\b404\b|not found|not blocked by|could not resolve/i;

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
mutation($repoId: ID!, $title: String!, $body: String!) {
  createIssue(input: { repositoryId: $repoId, title: $title, body: $body }) {
    issue { id number url }
  }
}`;

const M_SET_ISSUE_TYPE = `
mutation($issueId: ID!, $typeId: ID!) {
  updateIssueIssueType(input: { issueId: $issueId, issueTypeId: $typeId }) {
    issue { id }
  }
}`;

const M_ADD_PROJECT_ITEM = `
mutation($projectId: ID!, $contentId: ID!) {
  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
    item { id }
  }
}`;

const M_SET_PROJECT_FIELD = `
mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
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

const Q_LIVE_ISSUE_STATE = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      id
      number
      state
      body
      author { __typename login }
      issueType { name }
      projectItems(first: 10) {
        nodes {
          id
          project { number }
          fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
        }
      }
      blockedBy(first: 100) { pageInfo { hasNextPage } nodes { id number state } }
      blocking(first: 100) { pageInfo { hasNextPage } nodes { id number state } }
    }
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
  const created = ghGql(M_CREATE_ISSUE, { repoId: meta.repoId, title, body: fullBody }, deps)?.createIssue?.issue;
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
    // L-111: Set issueType=Task strictly LAST after blocked_by and Project #3 Size/Status succeed,
    // so oc-bridge never catches issues.opened/typed on an unconfigured or aborted Issue.
    const typedId = ghGql(M_SET_ISSUE_TYPE, { issueId: created.id, typeId: meta.taskTypeId }, deps)
      ?.updateIssueIssueType?.issue?.id;
    if (!typedId) {
      throw new Error(`apply: failed to set Task issueType on issue #${created.number}`);
    }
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
    const comp = compensateCreatedIssue(repo, { number: created.number, body: fullBody, itemId }, reason, {
      execGh: deps.execGh,
      meta,
    });
    if (!comp.compensated) {
      const msg = `${err?.message ?? err} (compensation failed for half-created issue #${created.number}: compensated: false, error: ${comp.error})`;
      process.stderr.write(`pm-apply: ${msg}\n`);
      const wrapped = new Error(msg);
      wrapped.compensation = { issueNumber: Number(created.number), compensated: false, error: comp.error };
      throw wrapped;
    }
    throw err;
  }
}

function fetchLiveIssueState(owner, name, issueNum, gqlDeps) {
  const node = ghGql(Q_LIVE_ISSUE_STATE, { owner, name, number: Number(issueNum) }, gqlDeps)?.repository?.issue;
  if (!node?.id) return null;
  const normalizedAuthor = normalizeGraphqlIssueAuthor(node.author);
  const projItem = (node.projectItems?.nodes ?? []).find((item) => Number(item?.project?.number) === PROJECT_NUMBER);
  const projectStatus =
    typeof projItem?.fieldValueByName?.name === 'string' && projItem.fieldValueByName.name.trim()
      ? projItem.fieldValueByName.name.trim()
      : null;
  const blockedNodes = Array.isArray(node.blockedBy?.nodes) ? node.blockedBy.nodes : [];
  const blockingNodes = Array.isArray(node.blocking?.nodes) ? node.blocking.nodes : [];
  const openBlockers = blockedNodes
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const openBlocking = blockingNodes
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  return {
    id: node.id,
    number: Number(node.number ?? issueNum),
    state: String(node.state ?? '').toUpperCase(),
    body: String(node.body ?? ''),
    trustedAuthor: isTrustedIssueAuthor(normalizedAuthor),
    issueType: String(node.issueType?.name ?? '').trim(),
    projectItemId: projItem?.id ?? null,
    projectStatus,
    blockedNodes,
    openBlockers,
    openBlocking,
    blockedTruncated: Boolean(node.blockedBy?.pageInfo?.hasNextPage),
    blockingTruncated: Boolean(node.blocking?.pageInfo?.hasNextPage),
  };
}

function fetchAllIssueComments(repo, issueNum, execGh) {
  const raw = execGh([
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/issues/${Number(issueNum)}/comments?per_page=100`,
  ]);
  const parsed = JSON.parse(raw || '[]');
  return Array.isArray(parsed) ? parsed.flat() : [];
}

function fetchOpenWorkerPrsForIssue(repo, owner, issueNum, execGh) {
  const targetBranch = `agent/issue-${Number(issueNum)}`;
  const raw = execGh([
    'api',
    `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${targetBranch}`)}&per_page=10`,
  ]);
  const parsed = JSON.parse(raw || '[]');
  return (Array.isArray(parsed) ? parsed : []).filter((p) => String(p?.head?.ref ?? '') === targetBranch);
}

function applyUnblockEdge(repo, owner, name, u, meta, gqlDeps) {
  const issueNum = Number(u.issue);
  const removeNum = Number(u.removeBlocker);
  const live = fetchLiveIssueState(owner, name, issueNum, gqlDeps);
  if (!live || live.state !== 'OPEN') {
    return { applied: false, skipped: true, reason: `live issue #${issueNum} is closed or missing` };
  }
  if (!live.trustedAuthor) {
    return { applied: false, skipped: true, reason: `live issue #${issueNum} author is not trusted` };
  }
  if (live.issueType !== 'Task') {
    return { applied: false, skipped: true, reason: `live issue #${issueNum} type is not Task (${live.issueType})` };
  }
  const liveComments = fetchAllIssueComments(repo, issueNum, gqlDeps.execGh);
  const protectedPrereqs = new Set(extractDecomposedPrereqs(liveComments));
  if (protectedPrereqs.has(removeNum)) {
    return {
      applied: false,
      skipped: true,
      reason: `live issue #${issueNum} protects pm-decomposed prerequisite #${removeNum}`,
    };
  }
  const liveMatch = live.blockedNodes.find((b) => Number(b?.number) === removeNum && b?.id);
  let blockerId = liveMatch?.id ?? null;
  if (!blockerId) {
    if (!live.blockedTruncated) {
      return {
        applied: false,
        skipped: true,
        alreadyGone: true,
        reason: `blocker #${removeNum} is already removed from #${issueNum}`,
      };
    }
    blockerId = ghGql(Q_ISSUE_NODE, { owner, name, number: removeNum }, gqlDeps)?.repository?.issue?.id ?? null;
    if (!blockerId) {
      return {
        applied: false,
        skipped: true,
        alreadyGone: true,
        reason: `blocker #${removeNum} not found`,
      };
    }
  }
  try {
    ghGql(M_REMOVE_BLOCKED_BY, { issueId: live.id, blockingIssueId: blockerId }, gqlDeps);
  } catch (err) {
    const msg = String(err?.stderr ?? err?.message ?? err);
    if (BLOCKER_NOT_FOUND_RE.test(msg)) {
      return {
        applied: false,
        skipped: true,
        alreadyGone: true,
        reason: `blocker #${removeNum} already removed from #${issueNum}`,
      };
    }
    throw err;
  }
  const remainingOpen = live.openBlockers.filter((n) => n !== removeNum);
  let promotedToReady = false;
  if (remainingOpen.length === 0 && !live.blockedTruncated && live.projectStatus === 'Backlog') {
    const itemId =
      live.projectItemId ??
      ghGql(M_ADD_PROJECT_ITEM, { projectId: meta.projectId, contentId: live.id }, gqlDeps)?.addProjectV2ItemById?.item
        ?.id ??
      null;
    const readyOpt = meta.statusOptions.get('Ready');
    if (itemId && readyOpt) {
      ghGql(
        M_SET_PROJECT_FIELD,
        { projectId: meta.projectId, itemId, fieldId: meta.statusFieldId, optionId: readyOpt },
        gqlDeps,
      );
      promotedToReady = true;
    }
  }
  return { applied: true, skipped: false, alreadyGone: false, promotedToReady };
}

function closeClientErrorIssueWithRetry(
  repo,
  issueNum,
  stateReason,
  execGh,
  { maxAttempts = COMPENSATE_CLOSE_MAX_ATTEMPTS, retryDelayMs = 0 } = {},
) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      execGh([
        'api',
        '-X',
        'PATCH',
        `repos/${repo}/issues/${Number(issueNum)}`,
        '-f',
        'state=closed',
        '-f',
        `state_reason=${stateReason}`,
      ]);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && retryDelayMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * retryDelayMs);
      }
    }
  }
  throw lastErr;
}

export function applyPlan(repo, plan, deps = {}) {
  const execGh = deps.execGh ?? defaultGh;
  const gqlDeps = { execGh };
  if (!plan || plan.action !== 'apply') {
    return {
      applied: false,
      createdIssues: [],
      unblocks: [],
      skippedUnblocks: [],
      splits: [],
      skippedSplits: [],
      clientErrors: [],
    };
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
      const targetNum = Number(plan.decomposeTargetNumber);
      try {
        const liveTarget = fetchLiveIssueState(owner, name, targetNum, gqlDeps);
        if (!liveTarget?.id || liveTarget.state !== 'OPEN' || !liveTarget.trustedAuthor) {
          throw new Error(`decompose target #${targetNum} is no longer an open trusted issue`);
        }
        let movedToBacklog = false;
        ghGql(M_ADD_BLOCKED_BY, { issueId: liveTarget.id, blockingIssueId: created.id }, gqlDeps);
        if (liveTarget.projectStatus !== 'In progress') {
          const backlogOptionId = meta.statusOptions.get('Backlog');
          if (!backlogOptionId) {
            throw new Error(`apply: Project ${PROJECT_ORG}/${PROJECT_NUMBER} missing Status option Backlog`);
          }
          const targetItemId =
            liveTarget.projectItemId ??
            ghGql(M_ADD_PROJECT_ITEM, { projectId: meta.projectId, contentId: liveTarget.id }, gqlDeps)
              ?.addProjectV2ItemById?.item?.id ??
            null;
          if (targetItemId) {
            ghGql(
              M_SET_PROJECT_FIELD,
              {
                projectId: meta.projectId,
                itemId: targetItemId,
                fieldId: meta.statusFieldId,
                optionId: backlogOptionId,
              },
              gqlDeps,
            );
            movedToBacklog = true;
          }
        }
        const marker = `${PM_DECOMPOSED_MARKER_PREFIX} prereq=#${created.number} -->`;
        const statusNote = movedToBacklog ? `; moved to Backlog until #${created.number} closes` : '';
        execGh([
          'api',
          '-X',
          'POST',
          `repos/${repo}/issues/${targetNum}/comments`,
          '-f',
          `body=${marker} Filed prerequisite task #${created.number}: ${spec.title}${statusNote}`,
        ]);
      } catch (err) {
        const reason = `decompose link/backlog update for target #${targetNum} failed: ${String(err?.message ?? err).slice(0, 160)}`;
        const comp = compensateCreatedIssue(repo, created, reason, { execGh, meta });
        if (!comp.compensated) {
          const msg = `${err?.message ?? err} (compensation failed for prerequisite #${created.number}: compensated: false, error: ${comp.error})`;
          process.stderr.write(`pm-apply: ${msg}\n`);
          const wrapped = new Error(msg);
          wrapped.compensation = { issueNumber: Number(created.number), compensated: false, error: comp.error };
          throw wrapped;
        }
        throw err;
      }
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
  const skippedUnblocks = [];
  for (const u of standaloneUnblocks) {
    const res = applyUnblockEdge(repo, owner, name, u, meta, gqlDeps);
    if (res.applied) appliedUnblocks.push({ ...u, promotedToReady: res.promotedToReady });
    else skippedUnblocks.push({ ...u, alreadyGone: Boolean(res.alreadyGone), reason: res.reason });
  }

  const appliedSplits = [];
  const skippedSplits = [];
  for (const s of plan.splits ?? []) {
    const targetNum = Number(s.targetIssue);
    const coupledUnblocks = coupledUnblocksByTarget.get(targetNum) ?? [];
    const coupledDepNums = new Set(coupledUnblocks.map((u) => Number(u.issue)));

    // Pre-create live re-verification: state, trusted Task, Project #3 Status, open worker PRs,
    // full comment history for protected pm-decomposed prerequisites, and uncovered live dependents.
    const livePre = fetchLiveIssueState(owner, name, targetNum, gqlDeps);
    const preOpenPrs = fetchOpenWorkerPrsForIssue(repo, owner, targetNum, execGh);
    const preComments =
      livePre?.projectStatus === 'In progress' ? fetchAllIssueComments(repo, targetNum, execGh) : null;
    const preStatusAllowed =
      livePre?.projectStatus == null ||
      ALLOWED_SPLIT_STATUSES.has(livePre.projectStatus) ||
      (livePre.projectStatus === 'In progress' && canSplitInProgressTarget(livePre, preComments, preOpenPrs).ok);
    if (
      !livePre ||
      livePre.state !== 'OPEN' ||
      !livePre.trustedAuthor ||
      livePre.issueType !== 'Task' ||
      !preStatusAllowed ||
      preOpenPrs.length > 0 ||
      livePre.blockedTruncated ||
      livePre.blockingTruncated
    ) {
      const reason =
        preOpenPrs.length > 0
          ? `live split target #${targetNum} has open worker PR(s) (${preOpenPrs.map((p) => `#${p.number}`).join(', ')})`
          : !preStatusAllowed
            ? `live split target #${targetNum} Project #3 Status is "${livePre?.projectStatus}" (only Backlog/Ready allowed)`
            : livePre?.blockedTruncated || livePre?.blockingTruncated
              ? `live split target #${targetNum} dependency list is truncated`
              : `live split target #${targetNum} is no longer an eligible open trusted Task`;
      skippedSplits.push({ targetIssue: targetNum, reason });
      for (const u of coupledUnblocks) skippedUnblocks.push({ ...u, reason: `split #${targetNum} skipped: ${reason}` });
      continue;
    }
    const preUncoveredDeps = livePre.openBlocking.filter((dep) => !coupledDepNums.has(dep));
    if (preUncoveredDeps.length > 0) {
      const reason = `live split target #${targetNum} blocks uncovered open dependent(s) (${preUncoveredDeps.map((n) => `#${n}`).join(', ')})`;
      skippedSplits.push({ targetIssue: targetNum, reason });
      for (const u of coupledUnblocks) skippedUnblocks.push({ ...u, reason: `split #${targetNum} skipped: ${reason}` });
      continue;
    }
    const liveCommentsPre = fetchAllIssueComments(repo, targetNum, execGh);
    const liveProtectedPre = new Set(extractDecomposedPrereqs(liveCommentsPre));
    const dropSet = new Set((s.dropTargetBlockers ?? []).map(Number).filter(Number.isInteger));
    const forbiddenDrops = [...dropSet].filter((n) => liveProtectedPre.has(n)).sort((a, b) => a - b);
    if (forbiddenDrops.length > 0) {
      const reason = `live split target #${targetNum} cannot drop protected pm-decomposed prerequisite(s) (${forbiddenDrops.map((n) => `#${n}`).join(', ')})`;
      skippedSplits.push({ targetIssue: targetNum, reason });
      for (const u of coupledUnblocks) skippedUnblocks.push({ ...u, reason: `split #${targetNum} skipped: ${reason}` });
      continue;
    }
    const liveInheritedBlockers = livePre.openBlockers
      .filter((n) => n !== targetNum && !splitTargetNums.has(n) && (liveProtectedPre.has(n) || !dropSet.has(n)))
      .sort((a, b) => a - b);

    const repNums = [];
    const splitCreated = [];
    const compensateSplitCreated = (compReason) => {
      const uncompensated = [];
      for (const created of splitCreated) {
        const comp = compensateCreatedIssue(repo, created, compReason, { execGh, meta });
        if (!comp.compensated) {
          uncompensated.push({ issueNumber: Number(created.number), compensated: false, error: comp.error });
        }
      }
      return uncompensated;
    };

    try {
      for (let r = 0; r < (s.replacements ?? []).length; r += 1) {
        const rep = s.replacements[r];
        const localBlockerIds = resolveLocalBlockerIds(
          rep.blockedByLocal,
          splitCreated,
          `split #${targetNum} replacement[${r}]`,
        );
        const mergedBlockedBy = [...new Set([...(rep.blockedBy ?? []), ...liveInheritedBlockers])].sort(
          (a, b) => a - b,
        );
        const created = createTaskIssue(repo, meta, { ...rep, blockedBy: mergedBlockedBy, localBlockerIds }, gqlDeps);
        splitCreated.push(created);
        repNums.push(created.number);
      }
    } catch (err) {
      const reason = `split #${targetNum} aborted: ${String(err?.message ?? err).slice(0, 160)}`;
      const uncompensated = compensateSplitCreated(reason);
      if (uncompensated.length > 0) {
        const detail = uncompensated.map((u) => `#${u.issueNumber} (compensated: false: ${u.error})`).join(', ');
        process.stderr.write(`pm-apply: split #${targetNum} compensation incomplete: ${detail}\n`);
        const wrapped = new Error(`${err?.message ?? err} (uncompensated replacements: ${detail})`);
        wrapped.uncompensated = uncompensated;
        throw wrapped;
      }
      throw err;
    }

    // Late pre-close live re-verification: abort & compensate replacements if target gained an open PR,
    // moved outside Backlog/Ready, closed, gained uncovered dependents, OR if the re-verification lookup fails.
    let liveLate;
    let lateOpenPrs;
    try {
      liveLate = fetchLiveIssueState(owner, name, targetNum, gqlDeps);
      lateOpenPrs = fetchOpenWorkerPrsForIssue(repo, owner, targetNum, execGh);
    } catch (err) {
      const reason = `split #${targetNum} late re-verification failed: ${String(err?.message ?? err).slice(0, 160)}`;
      const uncompensated = compensateSplitCreated(reason);
      if (uncompensated.length > 0) {
        const detail = uncompensated.map((u) => `#${u.issueNumber} (compensated: false: ${u.error})`).join(', ');
        process.stderr.write(`pm-apply: late re-verification compensation incomplete: ${detail}\n`);
        const wrapped = new Error(`${err?.message ?? err} (uncompensated replacements: ${detail})`);
        wrapped.uncompensated = uncompensated;
        throw wrapped;
      }
      throw err;
    }
    const lateComments =
      liveLate?.projectStatus === 'In progress' ? fetchAllIssueComments(repo, targetNum, execGh) : null;
    const lateStatusAllowed =
      liveLate?.projectStatus == null ||
      ALLOWED_SPLIT_STATUSES.has(liveLate.projectStatus) ||
      (liveLate.projectStatus === 'In progress' && canSplitInProgressTarget(liveLate, lateComments, lateOpenPrs).ok);
    const lateUncoveredDeps = (liveLate?.openBlocking ?? []).filter((dep) => !coupledDepNums.has(dep));
    if (
      !liveLate ||
      liveLate.state !== 'OPEN' ||
      !lateStatusAllowed ||
      lateOpenPrs.length > 0 ||
      liveLate.blockingTruncated ||
      lateUncoveredDeps.length > 0
    ) {
      const abortReason =
        lateOpenPrs.length > 0
          ? `live split target #${targetNum} gained open PR(s) (${lateOpenPrs.map((p) => `#${p.number}`).join(', ')}) before close`
          : !lateStatusAllowed
            ? `live split target #${targetNum} Project #3 Status changed to "${liveLate?.projectStatus}" before close`
            : lateUncoveredDeps.length > 0
              ? `live split target #${targetNum} gained uncovered open dependent(s) (${lateUncoveredDeps.map((n) => `#${n}`).join(', ')}) before close`
              : `live split target #${targetNum} closed before split completion`;
      const uncompensated = compensateSplitCreated(abortReason);
      if (uncompensated.length > 0) {
        const detail = uncompensated.map((u) => `#${u.issueNumber} (compensated: false: ${u.error})`).join(', ');
        process.stderr.write(`pm-apply: late split abort compensation incomplete: ${detail}\n`);
        const wrapped = new Error(`${abortReason} (uncompensated replacements: ${detail})`);
        wrapped.uncompensated = uncompensated;
        throw wrapped;
      }
      skippedSplits.push({ targetIssue: targetNum, reason: abortReason });
      for (const u of coupledUnblocks) {
        skippedUnblocks.push({ ...u, reason: `split #${targetNum} aborted: ${abortReason}` });
      }
      continue;
    }

    let closeCommitted = false;
    try {
      const marker = `${PM_SPLIT_MARKER_PREFIX} replacements=${repNums.map((n) => `#${n}`).join(',')} -->`;
      execGh([
        'api',
        '-X',
        'POST',
        `repos/${repo}/issues/${targetNum}/comments`,
        '-f',
        `body=${marker} Split into ${repNums.map((n) => `#${n}`).join(', ')}: ${s.reason}`,
      ]);
      execGh([
        'api',
        '-X',
        'PATCH',
        `repos/${repo}/issues/${targetNum}`,
        '-f',
        'state=closed',
        '-f',
        'state_reason=not_planned',
      ]);
      closeCommitted = true;
    } catch (err) {
      // Re-verify target state before compensating so a post-commit transport error never closes
      // replacement Tasks after the target already closed server-side (preserving scope fail-closed).
      let postCloseState = 'UNKNOWN';
      try {
        const postCloseLive = fetchLiveIssueState(owner, name, targetNum, gqlDeps);
        if (postCloseLive?.state === 'CLOSED' || postCloseLive?.state === 'OPEN') {
          postCloseState = postCloseLive.state;
        }
      } catch {
        postCloseState = 'UNKNOWN';
      }
      if (postCloseState === 'CLOSED') {
        closeCommitted = true;
      } else if (postCloseState === 'OPEN') {
        const reason = `split #${targetNum} close failed: ${String(err?.message ?? err).slice(0, 160)}`;
        const uncompensated = compensateSplitCreated(reason);
        if (uncompensated.length > 0) {
          const detail = uncompensated.map((u) => `#${u.issueNumber} (compensated: false: ${u.error})`).join(', ');
          process.stderr.write(`pm-apply: split #${targetNum} close compensation incomplete: ${detail}\n`);
          const wrapped = new Error(`${err?.message ?? err} (uncompensated replacements: ${detail})`);
          wrapped.uncompensated = uncompensated;
          throw wrapped;
        }
        throw err;
      } else {
        const wrapped = new Error(
          `split #${targetNum} close threw and live target state could not be verified (leaving replacements ${repNums.map((n) => `#${n}`).join(', ')} open fail-closed): ${err?.message ?? err}`,
        );
        throw wrapped;
      }
    }
    if (!closeCommitted) continue;

    for (let r = 0; r < splitCreated.length; r += 1) {
      createdIssues.push({ ...splitCreated[r], title: s.replacements[r].title });
    }
    for (const u of coupledUnblocks) {
      const res = applyUnblockEdge(repo, owner, name, u, meta, gqlDeps);
      if (res.applied) appliedUnblocks.push({ ...u, promotedToReady: res.promotedToReady });
      else skippedUnblocks.push({ ...u, alreadyGone: Boolean(res.alreadyGone), reason: res.reason });
    }
    appliedSplits.push({ targetIssue: targetNum, replacements: repNums });
  }

  const clientErrors = [];
  const ceRetryDelayMs = Number.isFinite(Number(deps.clientErrorCloseRetryDelayMs))
    ? Number(deps.clientErrorCloseRetryDelayMs)
    : deps.execGh
      ? 0
      : 1000;
  for (const v of plan.clientErrorVerdicts ?? []) {
    // Defense-in-depth rationale check before writing into worker-authored comments.
    const rCheck = validateRationaleText(v.rationale, `live client-error verdict #${v.issueNumber}`);
    if (!rCheck.ok) throw new Error(rCheck.error);
    // Crash-recovery resume: if a prior worker verdict comment is already recorded on this still-open
    // report (meaning all prior side effects succeeded before PATCH close failed), finish closing
    // idempotently without posting a duplicate verdict comment or creating a duplicate promoted task.
    const liveComments = fetchAllIssueComments(repo, v.issueNumber, execGh);
    const existingVerdict = findExistingClientErrorVerdict(liveComments);
    if (existingVerdict) {
      const resumeStateReason = existingVerdict.verdict === 'not_planned' ? 'not_planned' : 'completed';
      closeClientErrorIssueWithRetry(repo, v.issueNumber, resumeStateReason, execGh, {
        retryDelayMs: ceRetryDelayMs,
      });
      clientErrors.push({
        issueNumber: v.issueNumber,
        verdict: existingVerdict.verdict,
        ...(existingVerdict.promotedIssue ? { promotedIssue: existingVerdict.promotedIssue } : {}),
        resumed: true,
      });
      continue;
    }
    if (v.verdict === 'not_planned') {
      const body = `${CLIENT_ERROR_VERDICT_MARKER_PREFIX}not_planned category=${v.category} --> Closing as not_planned (${v.category}): ${rCheck.rationale}`;
      execGh(['api', '-X', 'POST', `repos/${repo}/issues/${v.issueNumber}/comments`, '-f', `body=${body}`]);
      closeClientErrorIssueWithRetry(repo, v.issueNumber, 'not_planned', execGh, { retryDelayMs: ceRetryDelayMs });
      clientErrors.push({ issueNumber: v.issueNumber, verdict: v.verdict });
    } else if (v.verdict === 'will_fix_at_other_issues') {
      const links = v.linkedIssues.map((n) => `#${n}`).join(', ');
      const body = `${CLIENT_ERROR_VERDICT_MARKER_PREFIX}will_fix_at_other_issues --> ${CLIENT_ERROR_LINKED_MARKER_PREFIX} issues=${links} --> Tracked by ${links}: ${rCheck.rationale}`;
      execGh(['api', '-X', 'POST', `repos/${repo}/issues/${v.issueNumber}/comments`, '-f', `body=${body}`]);
      closeClientErrorIssueWithRetry(repo, v.issueNumber, 'completed', execGh, { retryDelayMs: ceRetryDelayMs });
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
      const body = `${CLIENT_ERROR_VERDICT_MARKER_PREFIX}ready_for_fix promoted=#${created.number} --> Promoted to Task #${created.number}: ${rCheck.rationale}`;
      try {
        execGh(['api', '-X', 'POST', `repos/${repo}/issues/${v.issueNumber}/comments`, '-f', `body=${body}`]);
      } catch (err) {
        const compReason = `client-error #${v.issueNumber} verdict comment POST failed after promoting #${created.number}: ${String(err?.message ?? err).slice(0, 140)}`;
        const comp = compensateCreatedIssue(repo, created, compReason, { execGh, meta });
        if (!comp.compensated) {
          const wrapped = new Error(
            `${err?.message ?? err} (compensation failed for promoted #${created.number}: compensated: false, error: ${comp.error})`,
          );
          wrapped.compensation = { issueNumber: Number(created.number), compensated: false, error: comp.error };
          throw wrapped;
        }
        throw err;
      }
      closeClientErrorIssueWithRetry(repo, v.issueNumber, 'completed', execGh, { retryDelayMs: ceRetryDelayMs });
      createdIssues.push({ ...created, title: v.taskTitle });
      clientErrors.push({ issueNumber: v.issueNumber, verdict: v.verdict, promotedIssue: created.number });
    }
  }

  for (const h of plan.clientErrorHandoffs ?? []) {
    const hCheck = validateRationaleText(h.rationale, `live client-error handoff #${h.issueNumber}`);
    if (!hCheck.ok) throw new Error(hCheck.error);
    const body = `${CLIENT_ERROR_HANDOFF_MARKER} Requires owner/harness investigation: ${hCheck.rationale}`;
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
    skippedUnblocks,
    splits: appliedSplits,
    skippedSplits,
    clientErrors,
    continuation,
  };
}
