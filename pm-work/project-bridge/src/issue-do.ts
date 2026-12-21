import { DurableObject } from "cloudflare:workers";
import {
  escalateClientErrorNeedsOwner,
  executeClientErrorRedrive,
  syncClosedClientErrorToKv,
} from "./client-error.ts";
import { CRON_LIMITS, FSM_THRESHOLDS } from "./config.ts";
import { isKillSwitchEnabled } from "./cron.ts";
import {
  executeEffects,
  mintInstallationToken,
  notifyUnblockRetryDelayed,
  resolveLiveDependentsForClosedIssue,
} from "./github.ts";
import { createInitialIssueRecord, transition } from "./state-machine.ts";
import type {
  DependabotState,
  Env,
  HaltedReason,
  IssueRecord,
  IssueState,
  LiveBlockedDependent,
  ModelTier,
  PrRecord,
  TransitionEffect,
  TransitionEvent,
} from "./types.ts";

export interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

export interface ApplyEventResult {
  duplicate: boolean;
  record: IssueRecord;
  effects: TransitionEffect[];
  unblockedIssues: number[];
  outboxId: string | null;
  unblockRetryAt?: number | null;
}

export interface OutboxEntry {
  id: string;
  effects: TransitionEffect[];
  completedCount: number;
  attempts: number;
  nextAttemptAt: number;
  leaseUntil: number;
  createdAt: number;
}

export interface ClosedClientErrorRetryEntry {
  fingerprint: string;
  issueNumber: number;
  stateReason: string | null;
  closedAt: string | null;
  attempts: number;
  nextAttemptAt: number;
}

export interface ClientErrorRedriveRetryEntry {
  issueNumber: number;
  rearm: boolean;
  phase: "redrive" | "escalate";
  attempts: number;
  nextAttemptAt: number;
}

export interface UnblockRetryEntry {
  closedIssue: number;
  attempts: number;
  nextAttemptAt: number;
  notified: boolean;
}

const parseUnblockRetry = (raw: unknown): UnblockRetryEntry | null => {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<UnblockRetryEntry>;
    if (
      typeof parsed.closedIssue === "number" &&
      Number.isInteger(parsed.closedIssue) &&
      parsed.closedIssue > 0 &&
      typeof parsed.nextAttemptAt === "number" &&
      Number.isFinite(parsed.nextAttemptAt)
    ) {
      return {
        closedIssue: parsed.closedIssue,
        attempts: typeof parsed.attempts === "number" && parsed.attempts >= 0 ? parsed.attempts : 0,
        nextAttemptAt: parsed.nextAttemptAt,
        notified: Boolean(parsed.notified),
      };
    }
  } catch {
    return null;
  }
  return null;
};

const parseClientErrorRedriveRetry = (raw: unknown): ClientErrorRedriveRetryEntry | null => {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ClientErrorRedriveRetryEntry>;
    if (
      typeof parsed.issueNumber === "number" &&
      Number.isInteger(parsed.issueNumber) &&
      parsed.issueNumber > 0 &&
      typeof parsed.nextAttemptAt === "number" &&
      Number.isFinite(parsed.nextAttemptAt)
    ) {
      return {
        issueNumber: parsed.issueNumber,
        rearm: Boolean(parsed.rearm),
        phase: parsed.phase === "escalate" ? "escalate" : "redrive",
        attempts: typeof parsed.attempts === "number" && parsed.attempts >= 0 ? parsed.attempts : 0,
        nextAttemptAt: parsed.nextAttemptAt,
      };
    }
  } catch {
    return null;
  }
  return null;
};

const parseClosedClientErrorRetry = (raw: unknown): ClosedClientErrorRetryEntry | null => {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ClosedClientErrorRetryEntry>;
    if (
      typeof parsed.fingerprint === "string" &&
      parsed.fingerprint.length > 0 &&
      typeof parsed.issueNumber === "number" &&
      Number.isInteger(parsed.issueNumber) &&
      parsed.issueNumber > 0 &&
      typeof parsed.nextAttemptAt === "number" &&
      Number.isFinite(parsed.nextAttemptAt)
    ) {
      return {
        fingerprint: parsed.fingerprint,
        issueNumber: parsed.issueNumber,
        stateReason: typeof parsed.stateReason === "string" ? parsed.stateReason : null,
        closedAt: typeof parsed.closedAt === "string" ? parsed.closedAt : null,
        attempts: typeof parsed.attempts === "number" && parsed.attempts >= 0 ? parsed.attempts : 0,
        nextAttemptAt: parsed.nextAttemptAt,
      };
    }
  } catch {
    return null;
  }
  return null;
};

export const OUTBOX_INFLIGHT_LEASE_MS = 60_000;

export class SeedValidationError extends Error {}

const VALID_ISSUE_STATES = new Set<IssueState>([
  "Backlog",
  "Ready",
  "Running",
  "InReview",
  "Done",
  "Halted",
]);

const VALID_HALTED_REASONS = new Set<HaltedReason>([
  null,
  "identical_failure",
  "substantive_cap",
  "cr_pingpong",
  "needs_owner",
  "spec_invalid",
  "infra_loop",
]);

export const githubEffectsOnly = (effects: readonly TransitionEffect[]): TransitionEffect[] =>
  effects.filter(
    (e) =>
      e.kind !== "schedule-retry-alarm" &&
      e.kind !== "unblock-dependents" &&
      e.kind !== "defer-review-recheck",
  );

export const hasGitHubEffects = (effects: readonly TransitionEffect[]): boolean =>
  githubEffectsOnly(effects).length > 0;

export interface SeedIssueInput {
  issueNumber: number;
  nodeId?: string | null;
  state?: IssueState;
  isTask?: boolean;
  authorTrusted?: boolean;
  blockedBy?: number[];
  activePrNumber?: number | null;
  activePrSha?: string | null;
  haltedReason?: HaltedReason;
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS issues (
    issue_number INTEGER PRIMARY KEY,
    node_id TEXT,
    state TEXT NOT NULL,
    is_task INTEGER NOT NULL DEFAULT 1,
    author_trusted INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    substantive_failures INTEGER NOT NULL DEFAULT 0,
    last_failure_signature TEXT,
    consecutive_identical_failures INTEGER NOT NULL DEFAULT 0,
    changes_requested_shas TEXT NOT NULL DEFAULT '[]',
    decompose_request_count INTEGER NOT NULL DEFAULT 0,
    pm_decomposed_count INTEGER NOT NULL DEFAULT 0,
    model_tier TEXT NOT NULL DEFAULT 'primary',
    active_pr_number INTEGER,
    active_pr_sha TEXT,
    active_run_id INTEGER,
    lease_expires_at INTEGER,
    blocked_by TEXT NOT NULL DEFAULT '[]',
    halted_reason TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS dependabot_prs (
    pr_number INTEGER PRIMARY KEY,
    head_sha TEXT NOT NULL,
    state TEXT NOT NULL,
    dispatched_sha TEXT,
    last_recheck_at INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS kv_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  )`,
] as const;

const parseJsonArray = <T>(raw: unknown): T[] => {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
};

const parseInfraStreak = (raw: string | null): { sig: string; count: number } | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { sig?: unknown; count?: unknown };
    if (
      typeof parsed.sig === "string" &&
      parsed.sig.length > 0 &&
      typeof parsed.count === "number" &&
      Number.isInteger(parsed.count) &&
      parsed.count > 0
    ) {
      return { sig: parsed.sig, count: parsed.count };
    }
  } catch {
    return null;
  }
  return null;
};

const rowToIssue = (row: Record<string, unknown>): IssueRecord => ({
  issueNumber: Number(row.issue_number),
  nodeId: typeof row.node_id === "string" ? row.node_id : null,
  state: String(row.state) as IssueState,
  isTask: Number(row.is_task) === 1,
  authorTrusted: Number(row.author_trusted) === 1,
  attemptCount: Number(row.attempt_count ?? 0),
  substantiveFailures: Number(row.substantive_failures ?? 0),
  lastFailureSignature:
    typeof row.last_failure_signature === "string" ? row.last_failure_signature : null,
  consecutiveIdenticalFailures: Number(row.consecutive_identical_failures ?? 0),
  lastInfraSignature: null,
  consecutiveInfraFailures: 0,
  changesRequestedShas: parseJsonArray<string>(row.changes_requested_shas),
  decomposeRequestCount: Number(row.decompose_request_count ?? 0),
  pmDecomposedCount: Number(row.pm_decomposed_count ?? 0),
  modelTier: typeof row.model_tier === "string" ? (row.model_tier as ModelTier) : "primary",
  activePrNumber: typeof row.active_pr_number === "number" ? row.active_pr_number : null,
  activePrSha: typeof row.active_pr_sha === "string" ? row.active_pr_sha : null,
  activeRunId: typeof row.active_run_id === "number" ? row.active_run_id : null,
  leaseExpiresAt: typeof row.lease_expires_at === "number" ? row.lease_expires_at : null,
  blockedBy: parseJsonArray<number>(row.blocked_by),
  haltedReason: typeof row.halted_reason === "string" ? (row.halted_reason as HaltedReason) : null,
  updatedAt: Number(row.updated_at ?? 0),
});

const rowToPr = (row: Record<string, unknown>): PrRecord => ({
  prNumber: Number(row.pr_number),
  headSha: String(row.head_sha),
  state: String(row.state) as DependabotState,
  dispatchedSha: typeof row.dispatched_sha === "string" ? row.dispatched_sha : null,
  lastRecheckAt: typeof row.last_recheck_at === "number" ? row.last_recheck_at : null,
  updatedAt: Number(row.updated_at ?? 0),
});

export class BridgeSqlStore {
  readonly #sql: SqlLike;
  readonly #runInTransaction?: <T>(fn: () => T) => T;
  #txDepth = 0;
  #outboxSeq = 0;

  constructor(sql: SqlLike, runInTransaction?: <T>(fn: () => T) => T) {
    this.#sql = sql;
    this.#runInTransaction = runInTransaction;
    for (const ddl of SCHEMA_STATEMENTS) {
      this.#sql.exec(ddl);
    }
  }

  #attachInfraStreak(rec: IssueRecord): IssueRecord {
    const streak = parseInfraStreak(this.getMeta(`infra_streak:${rec.issueNumber}`));
    return streak
      ? { ...rec, lastInfraSignature: streak.sig, consecutiveInfraFailures: streak.count }
      : rec;
  }

  #attachInfraStreaks(recs: IssueRecord[]): IssueRecord[] {
    if (recs.length === 0) return recs;
    const rows = this.#sql.exec("SELECT k, v FROM kv_meta WHERE k LIKE 'infra_streak:%'").toArray();
    if (rows.length === 0) return recs;
    const byIssue = new Map<number, { sig: string; count: number }>();
    for (const row of rows) {
      if (typeof row.k !== "string" || typeof row.v !== "string") continue;
      const issueNum = Number(row.k.slice("infra_streak:".length));
      const streak = parseInfraStreak(row.v);
      if (Number.isInteger(issueNum) && issueNum > 0 && streak) {
        byIssue.set(issueNum, streak);
      }
    }
    if (byIssue.size === 0) return recs;
    return recs.map((rec) => {
      const streak = byIssue.get(rec.issueNumber);
      return streak
        ? { ...rec, lastInfraSignature: streak.sig, consecutiveInfraFailures: streak.count }
        : rec;
    });
  }

  #inTransaction<T>(fn: () => T): T {
    if (this.#txDepth > 0) return fn();
    if (this.#runInTransaction) {
      this.#txDepth++;
      try {
        return this.#runInTransaction(fn);
      } finally {
        this.#txDepth--;
      }
    }
    this.#txDepth++;
    this.#sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#sql.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.#sql.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure when already rolled back */
      }
      throw err;
    } finally {
      this.#txDepth--;
    }
  }

  #persistRetryAlarms(effects: readonly TransitionEffect[]): void {
    for (const effect of effects) {
      if (effect.kind === "schedule-retry-alarm") {
        this.setMeta(`alarm:retry:${effect.issueNumber}`, String(effect.runAt));
      }
    }
  }

  #enqueueOutbox(
    effects: readonly TransitionEffect[],
    now: number,
    initialLeaseMs = OUTBOX_INFLIGHT_LEASE_MS,
  ): string | null {
    const gh = githubEffectsOnly(effects);
    if (gh.length === 0) return null;
    this.#outboxSeq++;
    const id = `${now}:${String(this.#outboxSeq).padStart(6, "0")}`;
    const entry: OutboxEntry = {
      id,
      effects: gh,
      completedCount: 0,
      attempts: 0,
      nextAttemptAt: now,
      leaseUntil: initialLeaseMs > 0 ? now + initialLeaseMs : 0,
      createdAt: now,
    };
    this.setMeta(`outbox:${id}`, JSON.stringify(entry));
    return id;
  }

  ackOutbox(id: string): void {
    this.deleteMeta(`outbox:${id}`);
  }

  advanceOutboxProgress(id: string, completedCount: number, now = Date.now()): boolean {
    return this.#inTransaction(() => {
      const raw = this.getMeta(`outbox:${id}`);
      if (!raw) return false;
      let entry: OutboxEntry;
      try {
        entry = JSON.parse(raw) as OutboxEntry;
      } catch {
        this.deleteMeta(`outbox:${id}`);
        return false;
      }
      const nextDone = Math.max(entry.completedCount ?? 0, completedCount);
      if (nextDone >= entry.effects.length) {
        this.deleteMeta(`outbox:${id}`);
        return true;
      }
      this.setMeta(
        `outbox:${id}`,
        JSON.stringify({
          ...entry,
          completedCount: nextDone,
          leaseUntil: now + OUTBOX_INFLIGHT_LEASE_MS,
        }),
      );
      return false;
    });
  }

  markOutboxAttemptFailed(
    id: string,
    now: number,
    completedCount?: number,
    deferWithoutPenalty = false,
  ): { deadLettered: boolean; nextAttemptAt: number | null } {
    return this.#inTransaction(() => {
      const raw = this.getMeta(`outbox:${id}`);
      if (!raw) return { deadLettered: false, nextAttemptAt: null };
      let entry: OutboxEntry;
      try {
        entry = JSON.parse(raw) as OutboxEntry;
      } catch {
        this.deleteMeta(`outbox:${id}`);
        return { deadLettered: true, nextAttemptAt: null };
      }
      const nextDone = Math.max(entry.completedCount ?? 0, completedCount ?? 0);
      if (nextDone >= entry.effects.length) {
        this.deleteMeta(`outbox:${id}`);
        return { deadLettered: false, nextAttemptAt: null };
      }
      if (deferWithoutPenalty) {
        const nextAttemptAt = now + FSM_THRESHOLDS.outboxBaseRetryMs;
        this.setMeta(
          `outbox:${id}`,
          JSON.stringify({ ...entry, completedCount: nextDone, nextAttemptAt, leaseUntil: 0 }),
        );
        return { deadLettered: false, nextAttemptAt };
      }
      const nextAttempts = (entry.attempts ?? 0) + 1;
      if (nextAttempts >= FSM_THRESHOLDS.outboxMaxAttempts) {
        this.deleteMeta(`outbox:${id}`);
        return { deadLettered: true, nextAttemptAt: null };
      }
      const delayMs = FSM_THRESHOLDS.outboxBaseRetryMs * 2 ** (nextAttempts - 1);
      const nextAttemptAt = now + delayMs;
      this.setMeta(
        `outbox:${id}`,
        JSON.stringify({
          ...entry,
          completedCount: nextDone,
          attempts: nextAttempts,
          nextAttemptAt,
          leaseUntil: 0,
        }),
      );
      return { deadLettered: false, nextAttemptAt };
    });
  }

  listOutbox(): OutboxEntry[] {
    const rows = this.#sql
      .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'outbox:%' ORDER BY k ASC")
      .toArray();
    const out: OutboxEntry[] = [];
    for (const row of rows) {
      if (typeof row.v !== "string") continue;
      try {
        const parsed = JSON.parse(row.v) as Partial<OutboxEntry>;
        if (parsed && typeof parsed.id === "string" && Array.isArray(parsed.effects)) {
          out.push({
            id: parsed.id,
            effects: parsed.effects,
            completedCount:
              typeof parsed.completedCount === "number" && parsed.completedCount >= 0
                ? parsed.completedCount
                : 0,
            attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
            nextAttemptAt: typeof parsed.nextAttemptAt === "number" ? parsed.nextAttemptAt : 0,
            leaseUntil: typeof parsed.leaseUntil === "number" ? parsed.leaseUntil : 0,
            createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
          });
        }
      } catch {
        /* ignore corrupt outbox row */
      }
    }
    return out;
  }

  listDueOutbox(now: number, limit = 10): OutboxEntry[] {
    return this.listOutbox()
      .filter((e) => Math.max(e.nextAttemptAt, e.leaseUntil) <= now)
      .slice(0, limit);
  }

  claimDueOutbox(now: number, limit = 10): OutboxEntry[] {
    return this.#inTransaction(() => {
      const due = this.listDueOutbox(now, limit);
      const leaseUntil = now + OUTBOX_INFLIGHT_LEASE_MS;
      const claimed: OutboxEntry[] = [];
      for (const entry of due) {
        const leased: OutboxEntry = { ...entry, leaseUntil };
        this.setMeta(`outbox:${entry.id}`, JSON.stringify(leased));
        claimed.push(leased);
      }
      return claimed;
    });
  }

  getNextAlarmTime(): number | null {
    let earliest: number | null = null;
    for (const entry of this.listOutbox()) {
      const wakeAt = Math.max(entry.nextAttemptAt, entry.leaseUntil);
      if (Number.isFinite(wakeAt)) {
        earliest = earliest === null ? wakeAt : Math.min(earliest, wakeAt);
      }
    }
    const retryRows = this.#sql
      .exec("SELECT v FROM kv_meta WHERE k LIKE 'alarm:retry:%'")
      .toArray();
    for (const row of retryRows) {
      const ts = Number(row.v);
      if (Number.isFinite(ts)) {
        earliest = earliest === null ? ts : Math.min(earliest, ts);
      }
    }
    const ceRows = this.#sql
      .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'ce_close_retry:%'")
      .toArray();
    for (const row of ceRows) {
      const parsed = parseClosedClientErrorRetry(row.v);
      if (!parsed) {
        this.deleteMeta(String(row.k));
        continue;
      }
      earliest =
        earliest === null ? parsed.nextAttemptAt : Math.min(earliest, parsed.nextAttemptAt);
    }
    const redriveRows = this.#sql
      .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'ce_redrive_retry:%'")
      .toArray();
    for (const row of redriveRows) {
      const parsed = parseClientErrorRedriveRetry(row.v);
      if (!parsed) {
        this.deleteMeta(String(row.k));
        continue;
      }
      earliest =
        earliest === null ? parsed.nextAttemptAt : Math.min(earliest, parsed.nextAttemptAt);
    }
    const unblockRows = this.#sql
      .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'unblock_retry:%'")
      .toArray();
    for (const row of unblockRows) {
      const parsed = parseUnblockRetry(row.v);
      if (!parsed) {
        this.deleteMeta(String(row.k));
        continue;
      }
      earliest =
        earliest === null ? parsed.nextAttemptAt : Math.min(earliest, parsed.nextAttemptAt);
    }
    return earliest;
  }

  enqueueClosedClientErrorRetry(
    input: {
      fingerprint: string;
      issueNumber: number;
      stateReason: string | null;
      closedAt: string | null;
    },
    now: number,
  ): number {
    if (
      typeof input.fingerprint !== "string" ||
      input.fingerprint.length === 0 ||
      !Number.isInteger(input.issueNumber) ||
      input.issueNumber <= 0
    ) {
      throw new SeedValidationError("Invalid closed client-error retry payload");
    }
    const nextAttemptAt = now + FSM_THRESHOLDS.outboxBaseRetryMs;
    const entry: ClosedClientErrorRetryEntry = {
      fingerprint: input.fingerprint,
      issueNumber: input.issueNumber,
      stateReason: typeof input.stateReason === "string" ? input.stateReason : null,
      closedAt: typeof input.closedAt === "string" ? input.closedAt : null,
      attempts: 0,
      nextAttemptAt,
    };
    this.setMeta(`ce_close_retry:${input.issueNumber}`, JSON.stringify(entry));
    return nextAttemptAt;
  }

  listDueClosedClientErrorRetries(now: number, limit = 10): ClosedClientErrorRetryEntry[] {
    const rows = this.#sql
      .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'ce_close_retry:%' ORDER BY k ASC")
      .toArray();
    const out: ClosedClientErrorRetryEntry[] = [];
    for (const row of rows) {
      const parsed = parseClosedClientErrorRetry(row.v);
      if (!parsed) {
        this.deleteMeta(String(row.k));
        continue;
      }
      if (parsed.nextAttemptAt <= now) {
        out.push(parsed);
      }
    }
    return out.slice(0, limit);
  }

  ackClosedClientErrorRetry(issueNumber: number): void {
    this.deleteMeta(`ce_close_retry:${issueNumber}`);
  }

  failClosedClientErrorRetry(
    issueNumber: number,
    now: number,
  ): { deadLettered: boolean; nextAttemptAt: number | null } {
    return this.#inTransaction(() => {
      const key = `ce_close_retry:${issueNumber}`;
      const raw = this.getMeta(key);
      if (!raw) return { deadLettered: false, nextAttemptAt: null };
      let entry: ClosedClientErrorRetryEntry;
      try {
        entry = JSON.parse(raw) as ClosedClientErrorRetryEntry;
      } catch {
        this.deleteMeta(key);
        return { deadLettered: true, nextAttemptAt: null };
      }
      const nextAttempts = (entry.attempts ?? 0) + 1;
      if (nextAttempts >= FSM_THRESHOLDS.outboxMaxAttempts) {
        this.deleteMeta(key);
        return { deadLettered: true, nextAttemptAt: null };
      }
      const delayMs = FSM_THRESHOLDS.outboxBaseRetryMs * 2 ** (nextAttempts - 1);
      const nextAttemptAt = now + delayMs;
      this.setMeta(key, JSON.stringify({ ...entry, attempts: nextAttempts, nextAttemptAt }));
      return { deadLettered: false, nextAttemptAt };
    });
  }

  enqueueClientErrorRedriveRetry(
    input: { issueNumber: number; rearm?: boolean; delayMs?: number },
    now: number,
  ): number {
    if (!Number.isInteger(input.issueNumber) || input.issueNumber <= 0) {
      throw new SeedValidationError("Invalid client-error redrive retry payload");
    }
    const delayMs =
      typeof input.delayMs === "number" && Number.isFinite(input.delayMs) && input.delayMs >= 0
        ? input.delayMs
        : FSM_THRESHOLDS.outboxBaseRetryMs;
    const nextAttemptAt = now + delayMs;
    const entry: ClientErrorRedriveRetryEntry = {
      issueNumber: input.issueNumber,
      rearm: Boolean(input.rearm),
      phase: "redrive",
      attempts: 0,
      nextAttemptAt,
    };
    this.setMeta(`ce_redrive_retry:${input.issueNumber}`, JSON.stringify(entry));
    return nextAttemptAt;
  }

  listDueClientErrorRedriveRetries(now: number, limit = 10): ClientErrorRedriveRetryEntry[] {
    const rows = this.#sql
      .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'ce_redrive_retry:%' ORDER BY k ASC")
      .toArray();
    const out: ClientErrorRedriveRetryEntry[] = [];
    for (const row of rows) {
      const parsed = parseClientErrorRedriveRetry(row.v);
      if (!parsed) {
        this.deleteMeta(String(row.k));
        continue;
      }
      if (parsed.nextAttemptAt <= now) out.push(parsed);
    }
    return out.slice(0, limit);
  }

  ackClientErrorRedriveRetry(issueNumber: number, expectedNextAttemptAt?: number): void {
    const key = `ce_redrive_retry:${issueNumber}`;
    if (expectedNextAttemptAt !== undefined) {
      const cur = parseClientErrorRedriveRetry(this.getMeta(key));
      if (!cur || cur.nextAttemptAt !== expectedNextAttemptAt) return;
    }
    this.deleteMeta(key);
  }

  failClientErrorRedriveRetry(
    issueNumber: number,
    now: number,
    expectedNextAttemptAt?: number,
  ): { escalated: boolean; deadLettered: boolean; nextAttemptAt: number | null } {
    return this.#inTransaction(() => {
      const key = `ce_redrive_retry:${issueNumber}`;
      const raw = this.getMeta(key);
      if (!raw) return { escalated: false, deadLettered: false, nextAttemptAt: null };
      const entry = parseClientErrorRedriveRetry(raw);
      if (!entry) {
        this.deleteMeta(key);
        return { escalated: false, deadLettered: true, nextAttemptAt: null };
      }
      if (expectedNextAttemptAt !== undefined && entry.nextAttemptAt !== expectedNextAttemptAt) {
        return { escalated: false, deadLettered: false, nextAttemptAt: entry.nextAttemptAt };
      }
      const nextAttempts = entry.attempts + 1;
      if (entry.phase === "escalate") {
        // Never dead-letter/drop an escalate-phase row on transient GitHub outages: cap exponential backoff
        // at 15 minutes and delete ONLY once escalateClientErrorNeedsOwner() completes via ackClientErrorRedriveRetry().
        const delayMs = Math.min(
          FSM_THRESHOLDS.outboxBaseRetryMs * 2 ** Math.min(nextAttempts - 1, 6),
          15 * 60_000,
        );
        const nextAttemptAt = now + delayMs;
        this.setMeta(key, JSON.stringify({ ...entry, attempts: nextAttempts, nextAttemptAt }));
        return { escalated: false, deadLettered: false, nextAttemptAt };
      }
      if (nextAttempts >= FSM_THRESHOLDS.outboxMaxAttempts) {
        // Transition durably into terminal escalation phase instead of deleting the row,
        // so transient GitHub failures during escalation are retried across subsequent alarms.
        this.setMeta(
          key,
          JSON.stringify({
            ...entry,
            phase: "escalate",
            attempts: 0,
            nextAttemptAt: now,
          } satisfies ClientErrorRedriveRetryEntry),
        );
        return { escalated: true, deadLettered: false, nextAttemptAt: now };
      }
      const delayMs = FSM_THRESHOLDS.outboxBaseRetryMs * 2 ** (nextAttempts - 1);
      const nextAttemptAt = now + delayMs;
      this.setMeta(key, JSON.stringify({ ...entry, attempts: nextAttempts, nextAttemptAt }));
      return { escalated: false, deadLettered: false, nextAttemptAt };
    });
  }

  enqueueUnblockRetry(closedIssue: number, now: number): number {
    if (!Number.isInteger(closedIssue) || closedIssue <= 0) {
      throw new SeedValidationError("Invalid unblock retry payload");
    }
    const nextAttemptAt = now + FSM_THRESHOLDS.outboxBaseRetryMs;
    const entry: UnblockRetryEntry = {
      closedIssue,
      attempts: 0,
      nextAttemptAt,
      notified: false,
    };
    this.setMeta(`unblock_retry:${closedIssue}`, JSON.stringify(entry));
    return nextAttemptAt;
  }

  listDueUnblockRetries(now: number, limit = 10): UnblockRetryEntry[] {
    const rows = this.#sql
      .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'unblock_retry:%' ORDER BY k ASC")
      .toArray();
    const out: UnblockRetryEntry[] = [];
    for (const row of rows) {
      const parsed = parseUnblockRetry(row.v);
      if (!parsed) {
        this.deleteMeta(String(row.k));
        continue;
      }
      if (parsed.nextAttemptAt <= now) out.push(parsed);
    }
    return out.slice(0, limit);
  }

  ackUnblockRetry(closedIssue: number, expectedNextAttemptAt?: number): void {
    const key = `unblock_retry:${closedIssue}`;
    if (expectedNextAttemptAt !== undefined) {
      const cur = parseUnblockRetry(this.getMeta(key));
      if (!cur || cur.nextAttemptAt !== expectedNextAttemptAt) return;
    }
    this.deleteMeta(key);
  }

  markUnblockRetryNotified(closedIssue: number, expectedNextAttemptAt?: number): void {
    const key = `unblock_retry:${closedIssue}`;
    const cur = parseUnblockRetry(this.getMeta(key));
    if (!cur) return;
    if (expectedNextAttemptAt !== undefined && cur.nextAttemptAt !== expectedNextAttemptAt) return;
    if (!cur.notified) {
      this.setMeta(key, JSON.stringify({ ...cur, notified: true } satisfies UnblockRetryEntry));
    }
  }

  failUnblockRetry(
    closedIssue: number,
    now: number,
    expectedNextAttemptAt?: number,
  ): { notifyDiagnostic: boolean; nextAttemptAt: number | null } {
    return this.#inTransaction(() => {
      const key = `unblock_retry:${closedIssue}`;
      const raw = this.getMeta(key);
      if (!raw) return { notifyDiagnostic: false, nextAttemptAt: null };
      const entry = parseUnblockRetry(raw);
      if (!entry) {
        this.deleteMeta(key);
        return { notifyDiagnostic: false, nextAttemptAt: null };
      }
      if (expectedNextAttemptAt !== undefined && entry.nextAttemptAt !== expectedNextAttemptAt) {
        return { notifyDiagnostic: false, nextAttemptAt: entry.nextAttemptAt };
      }
      // L-117 / L-119 / L-126: never halt dependents or drop unblock retries on a retry-count cap.
      // Keep retrying with capped 15m exponential backoff until GitHub recovers, posting at most one diagnostic comment.
      const nextAttempts = entry.attempts + 1;
      const delayMs = Math.min(
        FSM_THRESHOLDS.outboxBaseRetryMs * 2 ** Math.min(nextAttempts - 1, 6),
        15 * 60_000,
      );
      const nextAttemptAt = now + delayMs;
      this.setMeta(
        key,
        JSON.stringify({
          ...entry,
          attempts: nextAttempts,
          nextAttemptAt,
        } satisfies UnblockRetryEntry),
      );
      return {
        notifyDiagnostic: !entry.notified && nextAttempts >= FSM_THRESHOLDS.outboxMaxAttempts,
        nextAttemptAt,
      };
    });
  }

  getMqRecheckCount(prNumber: number, headSha: string): number {
    const raw = this.getMeta(`mq_recheck:${prNumber}:${headSha.toLowerCase()}`);
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  incrementMqRecheckCount(prNumber: number, headSha: string): number {
    return this.#inTransaction(() => {
      const next = this.getMqRecheckCount(prNumber, headSha) + 1;
      this.setMeta(`mq_recheck:${prNumber}:${headSha.toLowerCase()}`, String(next));
      return next;
    });
  }

  listActiveDependabotPrs(limit = 5): PrRecord[] {
    const rows = this.#sql
      .exec(
        "SELECT * FROM dependabot_prs WHERE state NOT IN ('Disarmed', 'Merged') ORDER BY updated_at ASC LIMIT ?",
        limit,
      )
      .toArray();
    return rows.map(rowToPr);
  }

  listInReviewIssues(limit = 5): IssueRecord[] {
    const rows = this.#sql
      .exec(
        `SELECT * FROM issues
         WHERE state = 'InReview' AND active_pr_number IS NOT NULL AND active_pr_sha IS NOT NULL
         ORDER BY updated_at ASC LIMIT ?`,
        limit,
      )
      .toArray();
    return this.#attachInfraStreaks(rows.map(rowToIssue));
  }

  getIssue(issueNumber: number): IssueRecord | null {
    const rows = this.#sql
      .exec("SELECT * FROM issues WHERE issue_number = ?", issueNumber)
      .toArray();
    return rows[0] ? this.#attachInfraStreak(rowToIssue(rows[0])) : null;
  }

  listDependents(blockerNumber: number): number[] {
    return this.#sql
      .exec("SELECT * FROM issues WHERE state != 'Done' AND blocked_by != '[]'")
      .toArray()
      .map(rowToIssue)
      .filter((dep) => dep.blockedBy.includes(blockerNumber))
      .map((dep) => dep.issueNumber)
      .sort((a, b) => a - b);
  }

  listIssues(state?: IssueState): IssueRecord[] {
    const rows = state
      ? this.#sql
          .exec("SELECT * FROM issues WHERE state = ? ORDER BY issue_number ASC", state)
          .toArray()
      : this.#sql.exec("SELECT * FROM issues ORDER BY issue_number ASC").toArray();
    return this.#attachInfraStreaks(rows.map(rowToIssue));
  }

  upsertIssue(rec: IssueRecord): void {
    this.#inTransaction(() => {
      this.#sql.exec(
        `INSERT INTO issues (
          issue_number, node_id, state, is_task, author_trusted,
          attempt_count, substantive_failures, last_failure_signature,
          consecutive_identical_failures, changes_requested_shas,
          decompose_request_count, pm_decomposed_count, model_tier,
          active_pr_number, active_pr_sha, active_run_id,
          lease_expires_at, blocked_by, halted_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(issue_number) DO UPDATE SET
          node_id = excluded.node_id,
          state = excluded.state,
          is_task = excluded.is_task,
          author_trusted = excluded.author_trusted,
          attempt_count = excluded.attempt_count,
          substantive_failures = excluded.substantive_failures,
          last_failure_signature = excluded.last_failure_signature,
          consecutive_identical_failures = excluded.consecutive_identical_failures,
          changes_requested_shas = excluded.changes_requested_shas,
          decompose_request_count = excluded.decompose_request_count,
          pm_decomposed_count = excluded.pm_decomposed_count,
          model_tier = excluded.model_tier,
          active_pr_number = excluded.active_pr_number,
          active_pr_sha = excluded.active_pr_sha,
          active_run_id = excluded.active_run_id,
          lease_expires_at = excluded.lease_expires_at,
          blocked_by = excluded.blocked_by,
          halted_reason = excluded.halted_reason,
          updated_at = excluded.updated_at`,
        rec.issueNumber,
        rec.nodeId,
        rec.state,
        rec.isTask ? 1 : 0,
        rec.authorTrusted ? 1 : 0,
        rec.attemptCount,
        rec.substantiveFailures,
        rec.lastFailureSignature,
        rec.consecutiveIdenticalFailures,
        JSON.stringify(rec.changesRequestedShas),
        rec.decomposeRequestCount,
        rec.pmDecomposedCount,
        rec.modelTier,
        rec.activePrNumber,
        rec.activePrSha,
        rec.activeRunId,
        rec.leaseExpiresAt,
        JSON.stringify(rec.blockedBy),
        rec.haltedReason,
        rec.updatedAt,
      );
      if (rec.lastInfraSignature && rec.consecutiveInfraFailures > 0) {
        this.setMeta(
          `infra_streak:${rec.issueNumber}`,
          JSON.stringify({ sig: rec.lastInfraSignature, count: rec.consecutiveInfraFailures }),
        );
      } else {
        this.deleteMeta(`infra_streak:${rec.issueNumber}`);
      }
    });
  }

  hasIdempotencyKey(key: string): boolean {
    return (
      this.#sql.exec("SELECT key FROM idempotency_keys WHERE key = ?", key).toArray().length > 0
    );
  }

  claimIdempotencyKey(key: string, now: number): boolean {
    if (this.hasIdempotencyKey(key)) return false;
    this.#sql.exec("INSERT INTO idempotency_keys (key, created_at) VALUES (?, ?)", key, now);
    return true;
  }

  pruneIdempotencyKeys(now: number): void {
    const cutoff = now - FSM_THRESHOLDS.idempotencyRetentionMs;
    this.#sql.exec("DELETE FROM idempotency_keys WHERE created_at < ?", cutoff);
  }

  getMeta(key: string): string | null {
    const rows = this.#sql.exec("SELECT v FROM kv_meta WHERE k = ?", key).toArray();
    return rows[0] && typeof rows[0].v === "string" ? rows[0].v : null;
  }

  setMeta(key: string, value: string): void {
    this.#sql.exec(
      "INSERT INTO kv_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      key,
      value,
    );
  }

  deleteMeta(key: string): void {
    this.#sql.exec("DELETE FROM kv_meta WHERE k = ?", key);
  }

  isCooldownAllowed(key: string, cooldownMs: number, now: number): boolean {
    const raw = this.getMeta(`cooldown:${key}`);
    const last = raw ? Number(raw) : 0;
    return !(Number.isFinite(last) && last > 0 && now - last < cooldownMs);
  }

  recordCooldown(key: string, now: number): void {
    this.setMeta(`cooldown:${key}`, String(now));
  }

  checkAndSetCooldown(key: string, cooldownMs: number, now: number): boolean {
    if (!this.isCooldownAllowed(key, cooldownMs, now)) return false;
    this.recordCooldown(key, now);
    return true;
  }

  #applyUnblockDependents(
    closedIssue: number,
    liveDeps: readonly LiveBlockedDependent[],
    killSwitch: boolean,
    now: number,
  ): { effects: TransitionEffect[]; unblockedIssues: number[] } {
    const effects: TransitionEffect[] = [];
    const unblockedIssues: number[] = [];
    const liveByIssue = new Map<number, LiveBlockedDependent>();
    for (const live of liveDeps) {
      if (live.issueNumber !== closedIssue) {
        liveByIssue.set(live.issueNumber, live);
      }
    }
    const sqlDependents = this.#attachInfraStreaks(
      this.#sql
        .exec("SELECT * FROM issues WHERE state != 'Done' AND blocked_by != '[]'")
        .toArray()
        .map(rowToIssue)
        .filter((dep) => dep.blockedBy.includes(closedIssue)),
    );
    const processed = new Set<number>();
    const resolveLiveClosed = (
      depBlocked: readonly number[],
      live: LiveBlockedDependent,
    ): number[] => {
      const closed = new Set<number>([closedIssue, ...(live.closedBlockedBy ?? [])]);
      for (const candidate of [...depBlocked, ...live.openBlockedBy]) {
        if (!closed.has(candidate) && this.getIssue(candidate)?.state === "Done") {
          closed.add(candidate);
        }
      }
      return [...closed];
    };
    for (const dep of sqlDependents) {
      processed.add(dep.issueNumber);
      const live = liveByIssue.get(dep.issueNumber);
      // Fail closed and preserve blockedBy intact when live verification is missing or failed,
      // so the durable unblock_retry alarm can re-discover and recover SQL-only dependents.
      if (!live || !live.isOpen || live.failClosed) continue;
      const depRes = transition(
        dep,
        dep.issueNumber,
        {
          type: "blocker.closed",
          blockerNumber: closedIssue,
          killSwitch,
          liveOpenBlockedBy: live.openBlockedBy,
          liveClosedBlockedBy: resolveLiveClosed(dep.blockedBy, live),
          fromNativeBlocking: live.fromNativeBlocking,
          hasNeedsOwnerLabel: live.hasNeedsOwnerLabel,
          isTask: live.isTask,
          authorTrusted: live.authorTrusted,
          nodeId: live.nodeId,
          queuedPr: live.queuedPr ?? null,
        },
        now,
      );
      this.upsertIssue(depRes.next);
      if (dep.blockedBy.length > 0 && depRes.next.blockedBy.length === 0) {
        unblockedIssues.push(dep.issueNumber);
      }
      effects.push(...depRes.effects);
    }
    for (const live of liveByIssue.values()) {
      if (
        processed.has(live.issueNumber) ||
        !live.isOpen ||
        live.failClosed ||
        !live.fromNativeBlocking
      ) {
        continue;
      }
      const existingDep = this.getIssue(live.issueNumber);
      if (existingDep?.state === "Done") continue;
      const depRes = transition(
        existingDep,
        live.issueNumber,
        {
          type: "blocker.closed",
          blockerNumber: closedIssue,
          liveOpenBlockedBy: live.openBlockedBy,
          liveClosedBlockedBy: resolveLiveClosed(existingDep?.blockedBy ?? [], live),
          fromNativeBlocking: true,
          hasNeedsOwnerLabel: live.hasNeedsOwnerLabel,
          isTask: live.isTask,
          authorTrusted: live.authorTrusted,
          nodeId: live.nodeId,
          queuedPr: live.queuedPr ?? null,
          killSwitch,
        },
        now,
      );
      if (
        existingDep !== null ||
        depRes.effects.length > 0 ||
        (live.isTask && live.authorTrusted && depRes.next.blockedBy.length > 0)
      ) {
        this.upsertIssue(depRes.next);
      }
      if (
        depRes.next.blockedBy.length === 0 &&
        (depRes.effects.length > 0 || (existingDep !== null && existingDep.blockedBy.length > 0))
      ) {
        unblockedIssues.push(live.issueNumber);
      }
      effects.push(...depRes.effects);
    }
    return { effects, unblockedIssues };
  }

  retryUnblockDependents(
    closedIssue: number,
    liveDeps: readonly LiveBlockedDependent[],
    killSwitch: boolean,
    now: number,
    initialLeaseMs = 0,
  ): {
    skipped: boolean;
    effects: TransitionEffect[];
    unblockedIssues: number[];
    outboxId: string | null;
  } {
    return this.#inTransaction(() => {
      if (this.getIssue(closedIssue)?.state !== "Done") {
        return { skipped: true, effects: [], unblockedIssues: [], outboxId: null };
      }
      const { effects, unblockedIssues } = this.#applyUnblockDependents(
        closedIssue,
        liveDeps,
        killSwitch,
        now,
      );
      this.#persistRetryAlarms(effects);
      const outboxId = this.#enqueueOutbox(effects, now, initialLeaseMs);
      return { skipped: false, effects, unblockedIssues, outboxId };
    });
  }

  applyEvent(
    issueNumber: number,
    event: TransitionEvent,
    now: number,
    idempotencyKey?: string,
    initialLeaseMs = OUTBOX_INFLIGHT_LEASE_MS,
  ): ApplyEventResult {
    return this.#inTransaction(() => {
      const existing = this.getIssue(issueNumber);
      if (idempotencyKey && !this.claimIdempotencyKey(idempotencyKey, now)) {
        return {
          duplicate: true,
          record: existing ?? createInitialIssueRecord(issueNumber, {}, now),
          effects: [],
          unblockedIssues: [],
          outboxId: null,
          unblockRetryAt: null,
        };
      }

      const res = transition(existing, issueNumber, event, now);
      this.upsertIssue(res.next);

      const allEffects: TransitionEffect[] = [];
      const unblockedIssues: number[] = [];
      let unblockRetryAt: number | null = null;

      for (const effect of res.effects) {
        if (effect.kind === "schedule-retry-alarm") {
          this.setMeta(`alarm:retry:${effect.issueNumber}`, String(effect.runAt));
          allEffects.push(effect);
          continue;
        }
        if (effect.kind === "defer-review-recheck") {
          this.setMeta(
            `pending_recheck:${effect.issueNumber}`,
            JSON.stringify({
              issueNumber: effect.issueNumber,
              prNumber: effect.prNumber,
              headSha: effect.headSha,
              createdAt: now,
              notBefore: effect.notBefore ?? now,
            }),
          );
          allEffects.push(effect);
          continue;
        }
        if (effect.kind === "unblock-dependents") {
          const killSwitch = "killSwitch" in event ? event.killSwitch : false;
          const liveDeps =
            event.type === "issue.closed" && Array.isArray(event.liveDependents)
              ? event.liveDependents
              : [];
          const sweep = this.#applyUnblockDependents(effect.closedIssue, liveDeps, killSwitch, now);
          unblockedIssues.push(...sweep.unblockedIssues);
          allEffects.push(...sweep.effects);
          const needsRetry =
            event.type === "issue.closed" &&
            (event.unblockRetryNeeded === true ||
              !Array.isArray(event.liveDependents) ||
              liveDeps.some((d) => d.failClosed === true));
          if (needsRetry) {
            unblockRetryAt = this.enqueueUnblockRetry(effect.closedIssue, now);
          }
          continue;
        }
        allEffects.push(effect);
      }

      const outboxId = this.#enqueueOutbox(allEffects, now, initialLeaseMs);
      return {
        duplicate: false,
        record: res.next,
        effects: allEffects,
        unblockedIssues,
        outboxId,
        unblockRetryAt,
      };
    });
  }

  findExpiredLeases(
    now: number,
    limit: number = CRON_LIMITS.maxDeadRecoveriesPerTick,
  ): IssueRecord[] {
    const staleGraceMs = FSM_THRESHOLDS.staleRecoveryMs - FSM_THRESHOLDS.leaseMs;
    const cutoff = now - staleGraceMs;
    const rows = this.#sql
      .exec(
        `SELECT * FROM issues
         WHERE state = 'Running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
         ORDER BY lease_expires_at ASC LIMIT ?`,
        cutoff,
        limit,
      )
      .toArray();
    return this.#attachInfraStreaks(rows.map(rowToIssue));
  }

  recoverExpiredLeases(
    now: number,
    limit: number = CRON_LIMITS.maxDeadRecoveriesPerTick,
  ): { recovered: number[]; effects: TransitionEffect[]; outboxId: string | null } {
    return this.#inTransaction(() => {
      const expired = this.findExpiredLeases(now, limit);
      const recovered: number[] = [];
      const effects: TransitionEffect[] = [];
      for (const issue of expired) {
        const res = transition(
          issue,
          issue.issueNumber,
          { type: "cron.lease_expired", killSwitch: false },
          now,
        );
        if (res.effects.length > 0 || res.next.state !== issue.state) {
          this.upsertIssue(res.next);
          recovered.push(issue.issueNumber);
          effects.push(...res.effects);
        }
      }
      this.#persistRetryAlarms(effects);
      const outboxId = this.#enqueueOutbox(effects, now);
      return { recovered, effects, outboxId };
    });
  }

  drainReadyIssues(
    now: number,
    limit: number = CRON_LIMITS.maxLaunchesPerSweep,
    minAgeMs = 0,
  ): {
    launched: number[];
    rechecked: number[];
    remaining: number;
    effects: TransitionEffect[];
    outboxId: string | null;
  } {
    return this.#inTransaction(() => {
      const ageCutoff = minAgeMs > 0 ? now - minAgeMs : Number.POSITIVE_INFINITY;
      const readyRows = this.#attachInfraStreaks(
        this.#sql
          .exec(
            `SELECT * FROM issues
             WHERE state = 'Ready' AND is_task = 1 AND author_trusted = 1 AND blocked_by = '[]'
             ORDER BY issue_number ASC`,
          )
          .toArray()
          .map(rowToIssue)
          .filter((row) => row.updatedAt <= ageCutoff),
      );
      const batch = readyRows.slice(0, limit);
      const launched: number[] = [];
      const rechecked: number[] = [];
      const effects: TransitionEffect[] = [];
      for (const issue of batch) {
        const res = transition(
          issue,
          issue.issueNumber,
          { type: "dispatch.launch", killSwitch: false },
          now,
        );
        this.upsertIssue(res.next);
        launched.push(issue.issueNumber);
        effects.push(...res.effects);
      }

      // L-119: also drain deferred InReview auto-merge rechecks parked during kill-switch window.
      const pendingRows = this.#sql
        .exec("SELECT k, v FROM kv_meta WHERE k LIKE 'pending_recheck:%' ORDER BY k ASC")
        .toArray();
      let remainingRechecks = 0;
      let capacity = Math.max(0, limit - launched.length);
      for (const row of pendingRows) {
        const key = String(row.k);
        if (typeof row.v !== "string") {
          this.deleteMeta(key);
          continue;
        }
        let parsed: {
          issueNumber?: number;
          prNumber?: number;
          headSha?: string;
          createdAt?: number;
          notBefore?: number;
        };
        try {
          parsed = JSON.parse(row.v) as typeof parsed;
        } catch {
          this.deleteMeta(key);
          continue;
        }
        const issueNum = parsed.issueNumber;
        const prNum = parsed.prNumber;
        const sha = parsed.headSha;
        const createdAt = typeof parsed.createdAt === "number" ? parsed.createdAt : 0;
        const notBefore = typeof parsed.notBefore === "number" ? parsed.notBefore : createdAt;
        const issue = typeof issueNum === "number" ? this.getIssue(issueNum) : null;
        if (
          !issue ||
          issue.state !== "InReview" ||
          !prNum ||
          !sha ||
          issue.activePrNumber !== prNum ||
          issue.activePrSha !== sha
        ) {
          this.deleteMeta(key);
          continue;
        }
        if (notBefore > now) continue;
        const cooldownDue = notBefore > createdAt && notBefore <= now;
        if (minAgeMs > 0 && !cooldownDue && createdAt > ageCutoff) continue;
        if (capacity <= 0) {
          remainingRechecks++;
          continue;
        }
        this.deleteMeta(key);
        capacity--;
        rechecked.push(issue.issueNumber);
        effects.push({
          kind: "dispatch-review",
          prNumber: prNum,
          headSha: sha,
          mode: "auto-merge-recheck",
          idempotencyKey: `review:recheck:resume:${prNum}:${sha}:${now}`,
        });
      }

      this.#persistRetryAlarms(effects);
      const outboxId = this.#enqueueOutbox(effects, now);
      return {
        launched,
        rechecked,
        remaining: Math.max(0, readyRows.length - batch.length) + remainingRechecks,
        effects,
        outboxId,
      };
    });
  }

  listDueRetryAlarms(now: number): number[] {
    const rows = this.#sql.exec("SELECT k, v FROM kv_meta WHERE k LIKE 'alarm:retry:%'").toArray();
    const due: number[] = [];
    for (const row of rows) {
      const k = String(row.k);
      const runAt = Number(row.v);
      if (!Number.isFinite(runAt) || runAt > now) continue;
      const issueNum = Number(k.slice("alarm:retry:".length));
      if (Number.isInteger(issueNum) && issueNum > 0) due.push(issueNum);
    }
    return due.sort((a, b) => a - b);
  }

  consumeAndLaunchDueRetry(issueNumber: number, now: number): ApplyEventResult {
    return this.#inTransaction(() => {
      this.deleteMeta(`alarm:retry:${issueNumber}`);
      this.deleteMeta(`alarm:retry_fail:${issueNumber}`);
      // Enqueue with 0 initial lease so alarm()'s immediate claimDueOutbox(now) executes it directly.
      return this.applyEvent(
        issueNumber,
        { type: "dispatch.launch", killSwitch: false },
        now,
        undefined,
        0,
      );
    });
  }

  recordRetryAlarmFailure(
    issueNumber: number,
    now: number,
  ): { deadLettered: boolean; nextAttemptAt: number | null } {
    return this.#inTransaction(() => {
      const failKey = `alarm:retry_fail:${issueNumber}`;
      const alarmKey = `alarm:retry:${issueNumber}`;
      const prev = Number.parseInt(this.getMeta(failKey) ?? "0", 10);
      const nextAttempts = (Number.isFinite(prev) && prev > 0 ? prev : 0) + 1;
      if (nextAttempts >= FSM_THRESHOLDS.outboxMaxAttempts) {
        this.deleteMeta(alarmKey);
        this.deleteMeta(failKey);
        return { deadLettered: true, nextAttemptAt: null };
      }
      const nextAttemptAt = now + FSM_THRESHOLDS.outboxBaseRetryMs * 2 ** (nextAttempts - 1);
      this.setMeta(failKey, String(nextAttempts));
      this.setMeta(alarmKey, String(nextAttemptAt));
      return { deadLettered: false, nextAttemptAt };
    });
  }

  seedIssues(
    inputs: readonly SeedIssueInput[],
    now: number,
  ): { inserted: number; skipped: number } {
    return this.#inTransaction(() => {
      let inserted = 0;
      let skipped = 0;
      for (const item of inputs) {
        if (!Number.isInteger(item.issueNumber) || item.issueNumber <= 0) {
          throw new SeedValidationError(`Invalid issueNumber: ${String(item.issueNumber)}`);
        }
        if (item.state !== undefined && !VALID_ISSUE_STATES.has(item.state)) {
          throw new SeedValidationError(`Invalid state for #${item.issueNumber}`);
        }
        if (item.haltedReason !== undefined && !VALID_HALTED_REASONS.has(item.haltedReason)) {
          throw new SeedValidationError(`Invalid haltedReason for #${item.issueNumber}`);
        }
        const blockedBy = item.blockedBy ?? [];
        if (!Array.isArray(blockedBy) || blockedBy.some((n) => !Number.isInteger(n) || n <= 0)) {
          throw new SeedValidationError(`Invalid blockedBy list for #${item.issueNumber}`);
        }
        if (
          item.activePrNumber !== undefined &&
          item.activePrNumber !== null &&
          (!Number.isInteger(item.activePrNumber) || item.activePrNumber <= 0)
        ) {
          throw new SeedValidationError(`Invalid activePrNumber for #${item.issueNumber}`);
        }
        const targetState: IssueState = item.state ?? (blockedBy.length > 0 ? "Backlog" : "Ready");
        if (targetState === "InReview") {
          if (
            !Number.isInteger(item.activePrNumber) ||
            (item.activePrNumber ?? 0) <= 0 ||
            typeof item.activePrSha !== "string" ||
            item.activePrSha.trim().length === 0
          ) {
            throw new SeedValidationError(
              `InReview seed for #${item.issueNumber} requires positive activePrNumber and activePrSha`,
            );
          }
        }
        const existing = this.getIssue(item.issueNumber);
        if (existing) {
          skipped++;
          continue;
        }
        const base = createInitialIssueRecord(
          item.issueNumber,
          {
            isTask: item.isTask ?? true,
            // L-111 fail-closed default: caller must explicitly certify authorTrusted=true.
            authorTrusted: item.authorTrusted ?? false,
            blockedBy,
            nodeId: item.nodeId ?? null,
          },
          now,
        );
        const record: IssueRecord = {
          ...base,
          state: targetState,
          leaseExpiresAt: targetState === "Running" ? now + FSM_THRESHOLDS.leaseMs : null,
          activePrNumber: item.activePrNumber ?? null,
          activePrSha: item.activePrSha ?? null,
          haltedReason: item.haltedReason ?? null,
        };
        this.upsertIssue(record);
        inserted++;
      }
      return { inserted, skipped };
    });
  }

  getDependabotPr(prNumber: number): PrRecord | null {
    const rows = this.#sql
      .exec("SELECT * FROM dependabot_prs WHERE pr_number = ?", prNumber)
      .toArray();
    return rows[0] ? rowToPr(rows[0]) : null;
  }

  upsertDependabotPr(rec: PrRecord): void {
    this.#sql.exec(
      `INSERT INTO dependabot_prs (
        pr_number, head_sha, state, dispatched_sha, last_recheck_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(pr_number) DO UPDATE SET
        head_sha = excluded.head_sha,
        state = excluded.state,
        dispatched_sha = excluded.dispatched_sha,
        last_recheck_at = excluded.last_recheck_at,
        updated_at = excluded.updated_at`,
      rec.prNumber,
      rec.headSha,
      rec.state,
      rec.dispatchedSha,
      rec.lastRecheckAt,
      rec.updatedAt,
    );
  }
}

export class BridgeStateDO extends DurableObject<Env> {
  readonly #store: BridgeSqlStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new BridgeSqlStore(ctx.storage.sql as unknown as SqlLike, (fn) =>
      ctx.storage.transactionSync(fn),
    );
  }

  async #scheduleEarliestAlarm(runAt: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || runAt < existing) {
      await this.ctx.storage.setAlarm(runAt);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

    if (request.method === "POST" && url.pathname === "/event") {
      const body = (await request.json()) as {
        issueNumber: number;
        event: TransitionEvent;
        idempotencyKey?: string;
        now?: number;
      };
      const result = this.#store.applyEvent(
        body.issueNumber,
        body.event,
        body.now ?? now,
        body.idempotencyKey,
      );
      const nextAlarm = result.effects.find((e) => e.kind === "schedule-retry-alarm");
      if (nextAlarm && nextAlarm.kind === "schedule-retry-alarm") {
        await this.#scheduleEarliestAlarm(nextAlarm.runAt);
      }
      if (result.outboxId) {
        // Safety alarm wakes right when the inline in-flight lease expires if executeWithOutbox() crashes.
        await this.#scheduleEarliestAlarm((body.now ?? now) + OUTBOX_INFLIGHT_LEASE_MS);
      }
      if (typeof result.unblockRetryAt === "number") {
        await this.#scheduleEarliestAlarm(result.unblockRetryAt);
      }
      return Response.json(result);
    }

    if (request.method === "POST" && url.pathname === "/outbox/ack") {
      const body = (await request.json()) as { outboxId?: string };
      if (body.outboxId) this.#store.ackOutbox(body.outboxId);
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/outbox/progress") {
      const body = (await request.json()) as {
        outboxId?: string;
        completedCount?: number;
        now?: number;
      };
      if (!body.outboxId || typeof body.completedCount !== "number") {
        return Response.json({ ok: false }, { status: 400 });
      }
      const completed = this.#store.advanceOutboxProgress(
        body.outboxId,
        body.completedCount,
        body.now ?? now,
      );
      return Response.json({ ok: true, completed });
    }

    if (request.method === "POST" && url.pathname === "/outbox/fail") {
      const body = (await request.json()) as {
        outboxId?: string;
        now?: number;
        completedCount?: number;
        deferWithoutPenalty?: boolean;
      };
      if (!body.outboxId) return Response.json({ ok: false, deadLettered: false });
      const res = this.#store.markOutboxAttemptFailed(
        body.outboxId,
        body.now ?? now,
        body.completedCount,
        Boolean(body.deferWithoutPenalty),
      );
      if (res.nextAttemptAt !== null) {
        await this.#scheduleEarliestAlarm(res.nextAttemptAt);
      }
      return Response.json({ ok: true, ...res });
    }

    if (request.method === "POST" && url.pathname === "/outbox/due") {
      const body = (await request.json()) as { now?: number; limit?: number };
      return Response.json({ entries: this.#store.listDueOutbox(body.now ?? now, body.limit) });
    }

    if (request.method === "POST" && url.pathname === "/outbox/claim") {
      const body = (await request.json()) as { now?: number; limit?: number };
      const claimNow = body.now ?? now;
      const entries = this.#store.claimDueOutbox(claimNow, body.limit);
      if (entries.length > 0) {
        await this.#scheduleEarliestAlarm(claimNow + OUTBOX_INFLIGHT_LEASE_MS);
      }
      return Response.json({ entries });
    }

    if (request.method === "POST" && url.pathname === "/client-error/retry") {
      const body = (await request.json()) as {
        fingerprint: string;
        issueNumber: number;
        stateReason: string | null;
        closedAt: string | null;
        now?: number;
      };
      const ts = body.now ?? now;
      try {
        const nextAttemptAt = this.#store.enqueueClosedClientErrorRetry(body, ts);
        await this.#scheduleEarliestAlarm(nextAttemptAt);
        return Response.json({ ok: true, nextAttemptAt });
      } catch (err) {
        if (err instanceof SeedValidationError) {
          return Response.json({ ok: false, error: err.message }, { status: 400 });
        }
        throw err;
      }
    }

    if (request.method === "POST" && url.pathname === "/client-error/redrive-retry") {
      const body = (await request.json()) as {
        issueNumber: number;
        rearm?: boolean;
        delayMs?: number;
        now?: number;
      };
      const ts = body.now ?? now;
      try {
        const nextAttemptAt = this.#store.enqueueClientErrorRedriveRetry(body, ts);
        await this.#scheduleEarliestAlarm(nextAttemptAt);
        return Response.json({ ok: true, nextAttemptAt });
      } catch (err) {
        if (err instanceof SeedValidationError) {
          return Response.json({ ok: false, error: err.message }, { status: 400 });
        }
        throw err;
      }
    }

    if (request.method === "POST" && url.pathname === "/mq-recheck/get") {
      const body = (await request.json()) as { prNumber: number; headSha: string };
      return Response.json({ count: this.#store.getMqRecheckCount(body.prNumber, body.headSha) });
    }

    if (request.method === "POST" && url.pathname === "/mq-recheck/inc") {
      const body = (await request.json()) as { prNumber: number; headSha: string };
      return Response.json({
        count: this.#store.incrementMqRecheckCount(body.prNumber, body.headSha),
      });
    }

    if (request.method === "GET" && url.pathname === "/dependabot/active") {
      return Response.json({ prs: this.#store.listActiveDependabotPrs() });
    }

    if (request.method === "GET" && url.pathname === "/issues/in-review") {
      return Response.json({ issues: this.#store.listInReviewIssues() });
    }

    if (request.method === "POST" && url.pathname === "/cron/drain-ready") {
      const body = (await request.json()) as {
        limit?: number;
        now?: number;
        minAgeMs?: number;
      };
      if (await isKillSwitchEnabled(this.env)) {
        return Response.json({
          launched: [],
          rechecked: [],
          remaining: 0,
          effects: [],
          outboxId: null,
        });
      }
      const drained = this.#store.drainReadyIssues(body.now ?? now, body.limit, body.minAgeMs ?? 0);
      if (drained.outboxId) {
        await this.#scheduleEarliestAlarm((body.now ?? now) + OUTBOX_INFLIGHT_LEASE_MS);
      }
      return Response.json(drained);
    }

    if (request.method === "POST" && url.pathname === "/cron/recover-stale") {
      const body = (await request.json()) as {
        limit?: number;
        now?: number;
      };
      if (await isKillSwitchEnabled(this.env)) {
        return Response.json({ recovered: [], effects: [], outboxId: null });
      }
      this.#store.pruneIdempotencyKeys(body.now ?? now);
      const recovered = this.#store.recoverExpiredLeases(body.now ?? now, body.limit);
      if (recovered.outboxId) {
        await this.#scheduleEarliestAlarm((body.now ?? now) + OUTBOX_INFLIGHT_LEASE_MS);
      }
      return Response.json(recovered);
    }

    if (request.method === "POST" && url.pathname === "/seed") {
      const body = (await request.json()) as {
        issues: SeedIssueInput[];
        now?: number;
      };
      try {
        return Response.json(this.#store.seedIssues(body.issues, body.now ?? now));
      } catch (err) {
        if (err instanceof SeedValidationError) {
          return Response.json({ ok: false, error: err.message }, { status: 400 });
        }
        throw err;
      }
    }

    if (request.method === "POST" && url.pathname === "/cooldown") {
      const body = (await request.json()) as {
        key: string;
        cooldownMs?: number;
        now?: number;
        mode?: "check" | "set" | "check-and-set";
      };
      const ts = body.now ?? now;
      if (body.mode === "check") {
        const allowed = this.#store.isCooldownAllowed(body.key, body.cooldownMs ?? 0, ts);
        return Response.json({ allowed });
      }
      if (body.mode === "set") {
        this.#store.recordCooldown(body.key, ts);
        return Response.json({ allowed: true });
      }
      const allowed = this.#store.checkAndSetCooldown(body.key, body.cooldownMs ?? 0, ts);
      return Response.json({ allowed });
    }

    if (request.method === "GET" && url.pathname.startsWith("/dependabot/")) {
      const prNum = Number(url.pathname.slice("/dependabot/".length));
      return Response.json({ pr: this.#store.getDependabotPr(prNum) });
    }

    if (request.method === "POST" && url.pathname === "/dependabot") {
      const pr = (await request.json()) as PrRecord;
      this.#store.upsertDependabotPr(pr);
      return Response.json({ ok: true, pr });
    }

    if (request.method === "GET" && url.pathname.startsWith("/dependents/")) {
      const blockerNum = Number(url.pathname.slice("/dependents/".length));
      if (!Number.isInteger(blockerNum) || blockerNum <= 0) {
        return Response.json({ issueNumbers: [] });
      }
      return Response.json({ issueNumbers: this.#store.listDependents(blockerNum) });
    }

    if (request.method === "GET" && url.pathname.startsWith("/issue/")) {
      const num = Number(url.pathname.slice("/issue/".length));
      return Response.json({ issue: this.#store.getIssue(num) });
    }

    if (request.method === "GET" && url.pathname === "/stats") {
      const all = this.#store.listIssues();
      const byState: Record<string, number> = {};
      for (const rec of all) byState[rec.state] = (byState[rec.state] ?? 0) + 1;
      return Response.json({ total: all.length, byState });
    }

    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    try {
      let token: string | null = null;
      const dueCeRetries = this.#store.listDueClosedClientErrorRetries(now);
      for (const ce of dueCeRetries) {
        try {
          token ??= await mintInstallationToken(this.env);
          const syncRes = await syncClosedClientErrorToKv(
            token,
            this.env,
            ce.fingerprint,
            ce.issueNumber,
            ce.stateReason,
            now,
            ce.closedAt,
          );
          if (syncRes.ok) {
            this.#store.ackClosedClientErrorRetry(ce.issueNumber);
          } else {
            this.#store.failClosedClientErrorRetry(ce.issueNumber, now);
          }
        } catch (err) {
          console.error(`alarm ce_close_retry #${ce.issueNumber} failed:`, err);
          this.#store.failClosedClientErrorRetry(ce.issueNumber, now);
        }
      }

      if (await isKillSwitchEnabled(this.env)) {
        return;
      }

      const dueRedrives = this.#store.listDueClientErrorRedriveRetries(now);
      for (const rd of dueRedrives) {
        const escalationReason = `Client-error triage redrive retries exhausted (${FSM_THRESHOLDS.outboxMaxAttempts}/${FSM_THRESHOLDS.outboxMaxAttempts}) for #${rd.issueNumber}; manual operator review required.`;
        if (rd.phase === "escalate") {
          try {
            token ??= await mintInstallationToken(this.env);
            await escalateClientErrorNeedsOwner(token, rd.issueNumber, escalationReason);
            this.#store.ackClientErrorRedriveRetry(rd.issueNumber, rd.nextAttemptAt);
          } catch (escErr) {
            console.error(`alarm ce_redrive_retry escalation #${rd.issueNumber} failed:`, escErr);
            this.#store.failClientErrorRedriveRetry(rd.issueNumber, now, rd.nextAttemptAt);
          }
          continue;
        }
        try {
          token ??= await mintInstallationToken(this.env);
          await executeClientErrorRedrive(token, this.env, rd.issueNumber, rd.rearm);
          this.#store.ackClientErrorRedriveRetry(rd.issueNumber, rd.nextAttemptAt);
        } catch (err) {
          console.error(`alarm ce_redrive_retry #${rd.issueNumber} failed:`, err);
          const failRes = this.#store.failClientErrorRedriveRetry(
            rd.issueNumber,
            now,
            rd.nextAttemptAt,
          );
          if (failRes.escalated && failRes.nextAttemptAt !== null) {
            try {
              token ??= await mintInstallationToken(this.env);
              await escalateClientErrorNeedsOwner(token, rd.issueNumber, escalationReason);
              this.#store.ackClientErrorRedriveRetry(rd.issueNumber, failRes.nextAttemptAt);
            } catch (escErr) {
              console.error(`alarm ce_redrive_retry escalation #${rd.issueNumber} failed:`, escErr);
              this.#store.failClientErrorRedriveRetry(rd.issueNumber, now, failRes.nextAttemptAt);
            }
          }
        }
      }

      const dueUnblocks = this.#store.listDueUnblockRetries(now);
      for (const ub of dueUnblocks) {
        if (this.#store.getIssue(ub.closedIssue)?.state !== "Done") {
          this.#store.ackUnblockRetry(ub.closedIssue, ub.nextAttemptAt);
          continue;
        }
        try {
          token ??= await mintInstallationToken(this.env);
          const sqlDeps = this.#store.listDependents(ub.closedIssue);
          const resolved = await resolveLiveDependentsForClosedIssue(
            token,
            ub.closedIssue,
            sqlDeps,
          );
          // killSwitch is guaranteed false here due to the early isKillSwitchEnabled() return above.
          this.#store.retryUnblockDependents(ub.closedIssue, resolved.dependents, false, now, 0);
          if (!resolved.incomplete) {
            this.#store.ackUnblockRetry(ub.closedIssue, ub.nextAttemptAt);
          } else {
            throw new Error(`Incomplete live dependent verification for #${ub.closedIssue}`);
          }
        } catch (err) {
          console.error(`alarm unblock_retry #${ub.closedIssue} failed:`, err);
          const failRes = this.#store.failUnblockRetry(ub.closedIssue, now, ub.nextAttemptAt);
          if (failRes.notifyDiagnostic && failRes.nextAttemptAt !== null) {
            try {
              token ??= await mintInstallationToken(this.env);
              const pending = this.#store.listDependents(ub.closedIssue);
              await notifyUnblockRetryDelayed(token, ub.closedIssue, pending);
              this.#store.markUnblockRetryNotified(ub.closedIssue, failRes.nextAttemptAt);
            } catch (noteErr) {
              console.error(`alarm unblock_retry diagnostic #${ub.closedIssue} failed:`, noteErr);
            }
          }
        }
      }

      const dueIssues = this.#store.listDueRetryAlarms(now);
      for (const issueNumber of dueIssues) {
        try {
          this.#store.consumeAndLaunchDueRetry(issueNumber, now);
        } catch (err) {
          console.error(`alarm retry #${issueNumber} failed:`, err);
          this.#store.recordRetryAlarmFailure(issueNumber, now);
        }
      }

      const dueOutbox = this.#store.claimDueOutbox(now);
      for (const entry of dueOutbox) {
        let completedCount = entry.completedCount;
        try {
          token ??= await mintInstallationToken(this.env);
          await executeEffects(token, this.env, entry.effects, {
            startIndex: completedCount,
            onEffectDone: (done) => {
              completedCount = done;
              this.#store.advanceOutboxProgress(entry.id, done, Date.now());
            },
            onQueuedPrDetected: async (issueNum, queued) => {
              const eqRes = this.#store.applyEvent(
                issueNum,
                { type: "pr.enqueued", prNumber: queued.prNumber, headSha: queued.headSha },
                Date.now(),
              );
              const eqGh = githubEffectsOnly(eqRes.effects);
              if (eqGh.length === 0) return;
              let eqDone = 0;
              try {
                await executeEffects(token!, this.env, eqGh, {
                  onEffectDone: (done) => {
                    eqDone = done;
                    if (eqRes.outboxId) {
                      this.#store.advanceOutboxProgress(eqRes.outboxId, done, Date.now());
                    }
                  },
                });
                if (eqRes.outboxId) this.#store.ackOutbox(eqRes.outboxId);
              } catch (err) {
                console.error(`alarm queued-pr status sync #${issueNum} failed:`, err);
                if (eqRes.outboxId) {
                  this.#store.markOutboxAttemptFailed(eqRes.outboxId, Date.now(), eqDone);
                }
              }
            },
          });
          this.#store.ackOutbox(entry.id);
        } catch {
          this.#store.markOutboxAttemptFailed(entry.id, now, completedCount);
        }
      }
    } finally {
      const nextWake = this.#store.getNextAlarmTime();
      if (nextWake !== null) {
        const paused = await isKillSwitchEnabled(this.env).catch(() => true);
        const targetTs = paused
          ? Date.now() + FSM_THRESHOLDS.infraRetryBackoffMs
          : Math.max(nextWake, Date.now() + 1_000);
        await this.ctx.storage.setAlarm(targetTs);
      }
    }
  }
}
