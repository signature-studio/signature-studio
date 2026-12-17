import { DurableObject } from "cloudflare:workers";
import { CRON_LIMITS, FSM_THRESHOLDS } from "./config.ts";
import { isKillSwitchEnabled } from "./cron.ts";
import { executeEffects, mintInstallationToken } from "./github.ts";
import { createInitialIssueRecord, transition } from "./state-machine.ts";
import type {
  DependabotState,
  Env,
  HaltedReason,
  IssueRecord,
  IssueState,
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
}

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

  constructor(sql: SqlLike) {
    this.#sql = sql;
    for (const ddl of SCHEMA_STATEMENTS) {
      this.#sql.exec(ddl);
    }
  }

  getIssue(issueNumber: number): IssueRecord | null {
    const rows = this.#sql
      .exec("SELECT * FROM issues WHERE issue_number = ?", issueNumber)
      .toArray();
    return rows[0] ? rowToIssue(rows[0]) : null;
  }

  listIssues(state?: IssueState): IssueRecord[] {
    const rows = state
      ? this.#sql
          .exec("SELECT * FROM issues WHERE state = ? ORDER BY issue_number ASC", state)
          .toArray()
      : this.#sql.exec("SELECT * FROM issues ORDER BY issue_number ASC").toArray();
    return rows.map(rowToIssue);
  }

  upsertIssue(rec: IssueRecord): void {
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

  checkAndSetCooldown(key: string, cooldownMs: number, now: number): boolean {
    const raw = this.getMeta(`cooldown:${key}`);
    const last = raw ? Number(raw) : 0;
    if (Number.isFinite(last) && last > 0 && now - last < cooldownMs) return false;
    this.setMeta(`cooldown:${key}`, String(now));
    return true;
  }

  applyEvent(
    issueNumber: number,
    event: TransitionEvent,
    now: number,
    idempotencyKey?: string,
  ): ApplyEventResult {
    const existing = this.getIssue(issueNumber);
    if (idempotencyKey && !this.claimIdempotencyKey(idempotencyKey, now)) {
      return {
        duplicate: true,
        record: existing ?? createInitialIssueRecord(issueNumber, {}, now),
        effects: [],
        unblockedIssues: [],
      };
    }

    const res = transition(existing, issueNumber, event, now);
    this.upsertIssue(res.next);

    const allEffects: TransitionEffect[] = [];
    const unblockedIssues: number[] = [];

    for (const effect of res.effects) {
      if (effect.kind === "schedule-retry-alarm") {
        this.setMeta(`alarm:retry:${effect.issueNumber}`, String(effect.runAt));
        allEffects.push(effect);
        continue;
      }
      if (effect.kind === "unblock-dependents") {
        const killSwitch = "killSwitch" in event ? event.killSwitch : false;
        const dependents = this.#sql
          .exec("SELECT * FROM issues WHERE state != 'Done' AND blocked_by != '[]'")
          .toArray()
          .map(rowToIssue)
          .filter((dep) => dep.blockedBy.includes(effect.closedIssue));
        for (const dep of dependents) {
          const depRes = transition(
            dep,
            dep.issueNumber,
            { type: "blocker.closed", blockerNumber: effect.closedIssue, killSwitch },
            now,
          );
          this.upsertIssue(depRes.next);
          if (dep.blockedBy.length > 0 && depRes.next.blockedBy.length === 0) {
            unblockedIssues.push(dep.issueNumber);
          }
          allEffects.push(...depRes.effects);
        }
        continue;
      }
      allEffects.push(effect);
    }

    return { duplicate: false, record: res.next, effects: allEffects, unblockedIssues };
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
    return rows.map(rowToIssue);
  }

  recoverExpiredLeases(
    now: number,
    limit: number = CRON_LIMITS.maxDeadRecoveriesPerTick,
  ): { recovered: number[]; effects: TransitionEffect[] } {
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
    return { recovered, effects };
  }

  drainReadyIssues(
    now: number,
    limit: number = CRON_LIMITS.maxLaunchesPerSweep,
  ): { launched: number[]; remaining: number; effects: TransitionEffect[] } {
    const readyRows = this.#sql
      .exec(
        `SELECT * FROM issues
         WHERE state = 'Ready' AND is_task = 1 AND author_trusted = 1 AND blocked_by = '[]'
         ORDER BY issue_number ASC`,
      )
      .toArray()
      .map(rowToIssue);
    const batch = readyRows.slice(0, limit);
    const launched: number[] = [];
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
    return { launched, remaining: Math.max(0, readyRows.length - batch.length), effects };
  }

  collectDueRetryAlarms(now: number): number[] {
    const rows = this.#sql.exec("SELECT k, v FROM kv_meta WHERE k LIKE 'alarm:retry:%'").toArray();
    const due: number[] = [];
    for (const row of rows) {
      const k = String(row.k);
      const runAt = Number(row.v);
      if (!Number.isFinite(runAt) || runAt > now) continue;
      const issueNum = Number(k.slice("alarm:retry:".length));
      if (Number.isInteger(issueNum) && issueNum > 0) due.push(issueNum);
      this.deleteMeta(k);
    }
    return due;
  }

  seedIssues(
    inputs: readonly SeedIssueInput[],
    now: number,
    force = false,
  ): { inserted: number; updated: number; skipped: number } {
    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    for (const item of inputs) {
      const existing = this.getIssue(item.issueNumber);
      if (existing && !force) {
        skipped++;
        continue;
      }
      const base = createInitialIssueRecord(
        item.issueNumber,
        {
          isTask: item.isTask ?? true,
          authorTrusted: item.authorTrusted ?? true,
          blockedBy: item.blockedBy ?? [],
          nodeId: item.nodeId ?? null,
        },
        now,
      );
      const record: IssueRecord = {
        ...base,
        state: item.state ?? (base.blockedBy.length > 0 ? "Backlog" : "Ready"),
        activePrNumber: item.activePrNumber ?? null,
        activePrSha: item.activePrSha ?? null,
        haltedReason: item.haltedReason ?? null,
      };
      this.upsertIssue(record);
      if (existing) updated++;
      else inserted++;
    }
    return { inserted, updated, skipped };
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
    this.#store = new BridgeSqlStore(ctx.storage.sql as unknown as SqlLike);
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
        await this.ctx.storage.setAlarm(nextAlarm.runAt);
      }
      return Response.json(result);
    }

    if (request.method === "POST" && url.pathname === "/cron/drain-ready") {
      const body = (await request.json()) as { limit?: number; now?: number };
      return Response.json(this.#store.drainReadyIssues(body.now ?? now, body.limit));
    }

    if (request.method === "POST" && url.pathname === "/cron/recover-stale") {
      const body = (await request.json()) as { limit?: number; now?: number };
      this.#store.pruneIdempotencyKeys(body.now ?? now);
      return Response.json(this.#store.recoverExpiredLeases(body.now ?? now, body.limit));
    }

    if (request.method === "POST" && url.pathname === "/seed") {
      const body = (await request.json()) as {
        issues: SeedIssueInput[];
        force?: boolean;
        now?: number;
      };
      return Response.json(this.#store.seedIssues(body.issues, body.now ?? now, body.force));
    }

    if (request.method === "POST" && url.pathname === "/cooldown") {
      const body = (await request.json()) as { key: string; cooldownMs: number; now?: number };
      const allowed = this.#store.checkAndSetCooldown(body.key, body.cooldownMs, body.now ?? now);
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
    if (await isKillSwitchEnabled(this.env)) return;
    const dueIssues = this.#store.collectDueRetryAlarms(now);
    if (dueIssues.length === 0) return;
    const allEffects: TransitionEffect[] = [];
    for (const issueNumber of dueIssues) {
      const res = this.#store.applyEvent(
        issueNumber,
        { type: "dispatch.launch", killSwitch: false },
        now,
      );
      allEffects.push(...res.effects);
    }
    if (allEffects.length > 0) {
      const token = await mintInstallationToken(this.env, now);
      await executeEffects(token, this.env, allEffects);
    }
  }
}
