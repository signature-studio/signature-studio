import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  DEPENDABOT_ALLOWED_FILE_RE,
  FSM_THRESHOLDS,
  resolveDispatchMode,
} from "./config.ts";
import { dispatchWorkflow, ghRest } from "./github.ts";
import type { Env, PrRecord } from "./types.ts";

export interface DependabotPullSummary {
  number?: number;
  state?: string;
  draft?: boolean;
  user?: { login?: string } | null;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } | null;
  base?: { ref?: string; repo?: { full_name?: string } | null } | null;
}

export interface PullFileEntry {
  filename?: string;
  previous_filename?: string;
  status?: string;
}

export type DependabotMode = "run" | "recheck" | "dequeued" | "disarm";

export interface DependabotDecision {
  next: PrRecord;
  dispatch: "ci" | "recheck" | null;
  reason: string;
}

export const isSameRepoDependabotPr = (
  pr: DependabotPullSummary,
  expectedSha?: string,
): pr is DependabotPullSummary & { number: number; head: { ref: string; sha: string } } =>
  typeof pr.number === "number" &&
  pr.state === "open" &&
  pr.draft === false &&
  pr.user?.login === BOT_LOGINS.dependabot &&
  typeof pr.head?.ref === "string" &&
  pr.head.ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
  typeof pr.head.sha === "string" &&
  pr.head.sha.length > 0 &&
  (!expectedSha || pr.head.sha === expectedSha) &&
  pr.base?.ref === "main" &&
  pr.head.repo?.full_name === BRIDGE_CONFIG.repoFull &&
  pr.base.repo?.full_name === BRIDGE_CONFIG.repoFull;

export const isDependabotAllowedFiles = (files: readonly PullFileEntry[]): boolean => {
  if (files.length === 0 || files.length >= 3000) return false;
  return files.every((f) => {
    if (typeof f.status === "string" && f.status.toLowerCase() === "removed") return false;
    if (typeof f.filename !== "string" || !DEPENDABOT_ALLOWED_FILE_RE.test(f.filename)) {
      return false;
    }
    if (
      typeof f.previous_filename === "string" &&
      f.previous_filename.length > 0 &&
      !DEPENDABOT_ALLOWED_FILE_RE.test(f.previous_filename)
    ) {
      return false;
    }
    return true;
  });
};

export const decideDependabotAction = (
  mode: DependabotMode,
  pr: DependabotPullSummary,
  files: readonly PullFileEntry[],
  existing: PrRecord | null,
  now: number,
  expectedSha?: string,
): DependabotDecision => {
  const prNumber = pr.number ?? existing?.prNumber ?? 0;
  const headSha = pr.head?.sha ?? expectedSha ?? existing?.headSha ?? "";
  const base: PrRecord = existing ?? {
    prNumber,
    headSha,
    state: "Pending",
    dispatchedSha: null,
    lastRecheckAt: null,
    updatedAt: now,
  };

  if (mode === "disarm") {
    return {
      next: { ...base, headSha, state: "Disarmed", updatedAt: now },
      dispatch: null,
      reason: "disarmed",
    };
  }

  if (!isSameRepoDependabotPr(pr, expectedSha)) {
    return {
      next: { ...base, headSha, state: "Disarmed", updatedAt: now },
      dispatch: null,
      reason: "invalid-dependabot-pr",
    };
  }

  if (!isDependabotAllowedFiles(files)) {
    return {
      next: { ...base, headSha, state: "Disarmed", updatedAt: now },
      dispatch: null,
      reason: "disallowed-files",
    };
  }

  if (existing?.state === "Disarmed") {
    return { next: { ...base, updatedAt: now }, dispatch: null, reason: "already-disarmed" };
  }

  if (mode === "run") {
    if (base.dispatchedSha === headSha) {
      return { next: base, dispatch: null, reason: "already-dispatched" };
    }
    return {
      next: { ...base, headSha, state: "Running", dispatchedSha: headSha, updatedAt: now },
      dispatch: "ci",
      reason: "dispatch-ci",
    };
  }

  // mode === "recheck" | "dequeued"
  if (
    base.lastRecheckAt !== null &&
    now - base.lastRecheckAt < FSM_THRESHOLDS.autoMergeRecheckCooldownMs
  ) {
    return { next: base, dispatch: null, reason: "recheck-cooldown" };
  }
  return {
    next: { ...base, headSha, lastRecheckAt: now, updatedAt: now },
    dispatch: "recheck",
    reason: mode === "dequeued" ? "dequeued-recheck" : "recheck",
  };
};

export const processDependabotWebhook = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  mode: DependabotMode,
  prNumber: number,
  headSha: string,
  doStub: DurableObjectStub,
  now = Date.now(),
): Promise<DependabotDecision> => {
  const existingRes = await doStub.fetch(`https://do/dependabot/${prNumber}`);
  const { pr: existing } = (await existingRes.json()) as { pr: PrRecord | null };

  let pull: DependabotPullSummary = { number: prNumber, head: { sha: headSha } };
  let files: PullFileEntry[] = [];
  if (mode !== "disarm") {
    pull = await ghRest<DependabotPullSummary>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}`,
    );
    files = await ghRest<PullFileEntry[]>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}/files?per_page=100`,
    );
  }

  const decision = decideDependabotAction(mode, pull, files, existing, now, headSha);
  await doStub.fetch("https://do/dependabot", {
    method: "POST",
    body: JSON.stringify(decision.next),
  });

  const dispatchMode = resolveDispatchMode(env.DISPATCH_MODE);
  if (decision.dispatch === "ci") {
    await dispatchWorkflow(token, dispatchMode, {
      target: "dependabot-ci",
      pr: prNumber,
      head_sha: headSha,
      idempotency_key: `dependabot:ci:${prNumber}:${headSha}`,
    });
  } else if (decision.dispatch === "recheck") {
    await dispatchWorkflow(token, dispatchMode, {
      target: "review-recheck",
      pr: prNumber,
      head_sha: headSha,
      mode: "auto-merge",
      idempotency_key: `dependabot:recheck:${prNumber}:${headSha}:${now}`,
    });
  }

  return decision;
};
