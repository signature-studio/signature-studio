import { BRIDGE_CONFIG, CRON_LIMITS } from "./config.ts";
import { executeEffects, mintInstallationToken } from "./github.ts";
import type { OutboxEntry } from "./issue-do.ts";
import type { Env, KillSwitchResumeState, TransitionEffect } from "./types.ts";

/** Strictly read-only check of KILL_SWITCH_KV (zero writes allowed). Fail-closed unless explicitly "off". */
export const isKillSwitchEnabled = async (env: Pick<Env, "KILL_SWITCH_KV">): Promise<boolean> => {
  if (!env.KILL_SWITCH_KV) return true;
  try {
    const raw = await env.KILL_SWITCH_KV.get(BRIDGE_CONFIG.killSwitchKey);
    if (raw === null || raw === undefined) return true;
    return raw.trim().toLowerCase() !== "off";
  } catch {
    return true;
  }
};

export const readKillSwitchResumeState = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
): Promise<KillSwitchResumeState | null> => {
  if (!env.BRIDGE_STATE_KV) return null;
  try {
    const raw = await env.BRIDGE_STATE_KV.get(BRIDGE_CONFIG.killSwitchResumeStateKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<KillSwitchResumeState>;
    if (
      (parsed.lastSeen === "on" || parsed.lastSeen === "off") &&
      typeof parsed.resumePending === "boolean" &&
      typeof parsed.updatedAt === "string"
    ) {
      return {
        lastSeen: parsed.lastSeen,
        resumePending: parsed.resumePending,
        resumeTicks:
          typeof parsed.resumeTicks === "number" && parsed.resumeTicks >= 0
            ? parsed.resumeTicks
            : 0,
        ...(typeof parsed.unprocessedCount === "number"
          ? { unprocessedCount: parsed.unprocessedCount }
          : {}),
        updatedAt: parsed.updatedAt,
      };
    }
  } catch {
    /* ignore corrupt state */
  }
  return null;
};

export const writeKillSwitchResumeState = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  state: KillSwitchResumeState,
): Promise<boolean> => {
  if (!env.BRIDGE_STATE_KV) return false;
  try {
    await env.BRIDGE_STATE_KV.put(BRIDGE_CONFIG.killSwitchResumeStateKey, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
};

export const markKillSwitchResumePending = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  nowMs = Date.now(),
): Promise<boolean> => {
  const cur = await readKillSwitchResumeState(env);
  if (cur?.lastSeen === "on" && cur.resumePending && cur.resumeTicks === 0) return false;
  return writeKillSwitchResumeState(env, {
    lastSeen: "on",
    resumePending: true,
    resumeTicks: 0,
    updatedAt: new Date(nowMs).toISOString(),
  });
};

export interface CronResult {
  scheduled: true;
  cron: string;
  killSwitch: boolean;
  skipped?: boolean;
  resume?: {
    launched: number[];
    remaining: number;
    resumeTicks: number;
    resumePending: boolean;
    maxResumeTicksReached?: boolean;
  };
  staleRecovery?: { recovered: number[] };
  outboxFlushed?: number;
}

/**
 * Positive-allowlist scheduled() handler (HRN-19, L-115).
 * When agent_kill_switch === "off", executes ONLY:
 *   1. Bounded kill-switch resume drain (max 10 ticks) of Ready issues in BridgeStateDO.
 *   2. Recovery of Running leases expired >180m (incrementing substantiveFailures).
 * Never scans GitHub comments and never relaunches Halted or Backlog issues.
 */
export const handleScheduled = async (
  controller: { cron?: string; scheduledTime?: number },
  env: Env,
  doStub: DurableObjectStub | null,
  options?: {
    nowMs?: number;
    runEffects?: (effects: readonly TransitionEffect[]) => Promise<void>;
  },
): Promise<CronResult> => {
  const nowMs = options?.nowMs ?? Date.now();
  const cron = controller.cron ?? "";

  if (await isKillSwitchEnabled(env)) {
    await markKillSwitchResumePending(env, nowMs);
    return { scheduled: true, cron, killSwitch: true, skipped: true };
  }
  if (!doStub) {
    return { scheduled: true, cron, killSwitch: false, skipped: true };
  }

  let cachedToken: string | null = null;
  const dispatchEffects = async (
    effects: readonly TransitionEffect[],
    outboxId?: string | null,
  ): Promise<boolean> => {
    if (effects.length === 0) return true;
    try {
      if (options?.runEffects) {
        await options.runEffects(effects);
      } else {
        cachedToken ??= await mintInstallationToken(env, nowMs);
        await executeEffects(cachedToken, env, effects);
      }
      if (outboxId) {
        await doStub.fetch("https://do/outbox/ack", {
          method: "POST",
          body: JSON.stringify({ outboxId }),
        });
      }
      return true;
    } catch {
      if (outboxId) {
        await doStub.fetch("https://do/outbox/fail", {
          method: "POST",
          body: JSON.stringify({ outboxId, now: nowMs }),
        });
      }
      return false;
    }
  };

  let resume: CronResult["resume"];
  const resumeState = await readKillSwitchResumeState(env);
  if (resumeState?.resumePending) {
    const nextTicks = resumeState.resumeTicks + 1;
    const drainRes = await doStub.fetch("https://do/cron/drain-ready", {
      method: "POST",
      body: JSON.stringify({ limit: CRON_LIMITS.maxLaunchesPerSweep, now: nowMs }),
    });
    const drained = (await drainRes.json()) as {
      launched: number[];
      remaining: number;
      effects: TransitionEffect[];
      outboxId?: string | null;
    };
    await dispatchEffects(drained.effects, drained.outboxId);
    const hitCap = drained.remaining > 0 && nextTicks >= CRON_LIMITS.maxResumeTicks;
    const cleared = drained.remaining === 0 || hitCap;
    await writeKillSwitchResumeState(env, {
      lastSeen: "off",
      resumePending: !cleared,
      resumeTicks: cleared ? 0 : nextTicks,
      ...(hitCap ? { unprocessedCount: drained.remaining } : {}),
      updatedAt: new Date(nowMs).toISOString(),
    });
    resume = {
      launched: drained.launched,
      remaining: drained.remaining,
      resumeTicks: nextTicks,
      resumePending: !cleared,
      ...(hitCap ? { maxResumeTicksReached: true } : {}),
    };
  }

  const recoverRes = await doStub.fetch("https://do/cron/recover-stale", {
    method: "POST",
    body: JSON.stringify({ limit: CRON_LIMITS.maxDeadRecoveriesPerTick, now: nowMs }),
  });
  const recovered = (await recoverRes.json()) as {
    recovered: number[];
    effects: TransitionEffect[];
    outboxId?: string | null;
  };
  await dispatchEffects(recovered.effects, recovered.outboxId);

  let outboxFlushed = 0;
  const dueRes = await doStub.fetch("https://do/outbox/due", {
    method: "POST",
    body: JSON.stringify({ now: nowMs, limit: CRON_LIMITS.maxDeadRecoveriesPerTick }),
  });
  if (dueRes.ok) {
    const dueBody = (await dueRes.json()) as { entries?: OutboxEntry[] };
    for (const entry of dueBody.entries ?? []) {
      const ok = await dispatchEffects(entry.effects, entry.id);
      if (ok) outboxFlushed++;
    }
  }

  return {
    scheduled: true,
    cron,
    killSwitch: false,
    ...(resume ? { resume } : {}),
    staleRecovery: { recovered: recovered.recovered },
    ...(outboxFlushed > 0 ? { outboxFlushed } : {}),
  };
};
