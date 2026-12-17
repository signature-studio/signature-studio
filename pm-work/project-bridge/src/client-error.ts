import { WorkerEntrypoint } from "cloudflare:workers";
import { BOT_LOGINS, BRIDGE_CONFIG, isTrustedOperator, resolveDispatchMode } from "./config.ts";
import { isKillSwitchEnabled } from "./cron.ts";
import {
  dispatchWorkflow,
  ghRest,
  isMissingIssueError,
  isTransientGitHubError,
  mintInstallationToken,
} from "./github.ts";
import {
  CLIENT_ERROR_KINDS,
  type ClientErrorBridgeResult,
  type ClientErrorBrowser,
  type ClientErrorBundle,
  type ClientErrorCapabilities,
  type ClientErrorEngineStop,
  type ClientErrorKind,
  type ClientErrorKvState,
  type ClientErrorPayload,
  type ClientErrorVerdictKind,
  type Env,
} from "./types.ts";

const KIND_SET = new Set<string>(CLIENT_ERROR_KINDS);
const CAP_KEYS = [
  "crossOriginIsolated",
  "secureContext",
  "sharedArrayBuffer",
  "webgl2",
  "offscreenWebgl2",
  "opfs",
  "jspi",
  "wasmStreaming",
  "wasmExceptions",
  "worker",
  "offscreenCanvas",
] as const;

const KV_TTL_SEC = 2_592_000;
const WINDOW_MS = 10 * 60_000;
const WINDOW_TTL_SEC = 900;
const MAX_NEW_PER_WINDOW = 10;
const OPEN_STATS_SYNC_MS = 30 * 60_000;
const MERGED_SYNC_MS = 60 * 60_000;
const NOT_PLANNED_SUPPRESS_MS = 14 * 24 * 60 * 60_000;
const NEW_BUILD_REFILE_HITS = 3;
const MAX_SEEN_VERSIONS = 10;
const MAX_RAW_BYTES = 24_576;
const BOT_SLUG = BOT_LOGINS.bridge.replace(/\[bot\]$/, "");

const FP_RE = /<!--\s*project-bridge:client-error\s+fingerprint=([0-9a-f]{24})\s*-->/i;
const VERDICT_NOT_PLANNED_RE =
  /^\s*<!--\s*harness-v2:client-error:verdict=not-planned(?:\s+category=[a-z_]+)?\s*-->/i;
const VERDICT_WILL_FIX_RE =
  /^\s*<!--\s*harness-v2:client-error:verdict=will-fix-at-other\s+target=#([1-9]\d*)\s*-->/i;
const VERDICT_READY_RE =
  /^\s*<!--\s*harness-v2:client-error:verdict=ready-for-fix(?:\s+target=#([1-9]\d*))?\s*-->/i;
const DUP_MARKER_RE =
  /^\s*<!--\s*project-bridge:client-error-duplicate\s+target=#([1-9]\d*)\s*-->/i;
const EXT_LIST =
  "flp|zip|rar|7z|wav|wave|mp3|ogg|flac|aif|aiff|mid|midi|fsc|fst|nfp|fpc|wv|m4a|fxp|vst3|als|logicx|cpr|aup3";
const USER_FILENAME_RE = new RegExp(
  `(?<![A-Za-z0-9_<>])[^\\s/\\\\"'<>|*?]+\\.(?:${EXT_LIST})\\b`,
  "gi",
);
const USER_FILE_TAIL_RE = new RegExp(`\\.(?:${EXT_LIST})$`, "i");
const KEEP_WIN_ROOT =
  /^[A-Za-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:[\\/]|$)/i;
const WIN_PATH_RE =
  /(?:(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|\\\\[^\s\\/:]{1,64}\\)[^\s"'<>|*?;\r\n]{1,220}/g;
const POSIX_PRIVATE_RE =
  /(?<![A-Za-z0-9_./])\/(?:home|users|root|tmp|var|etc|private|mnt|media|opt|usr|srv|run|volumes|library|applications)(?:\/[^\s"'<>|*?;\r\n]{0,200})?/gi;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const optBool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

const neutralizeFences = (s: string): string =>
  s
    .replaceAll("<!--", "< !--")
    .replaceAll("--!>", "-- !>")
    .replaceAll("-->", "-- >")
    .replaceAll("```", "` ` `")
    .replaceAll("~~~", "~ ~ ~");

const stripControls = (s: string): string => {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out +=
      c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 ? " " : (s[i] ?? "");
  }
  return out;
};

const sanitizeText = (raw: string, maxLen: number, isFrame = false): string => {
  let s = neutralizeFences(stripControls(raw.slice(0, isFrame ? 512 : 1024)));
  s = s.replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,512}/gi, "Bearer <token>");
  s = s.replace(
    /\beyJ[A-Za-z0-9_-]{5,256}\.[A-Za-z0-9_-]{5,512}\.[A-Za-z0-9_-]{0,256}\b/g,
    "<jwt>",
  );
  if (isFrame) {
    s = s.replace(
      /\b(chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension):\/\/[^\s"'<>)]{1,512}/gi,
      (full, scheme: string) => {
        const loc = /:\d+(?::\d+)?$/.exec(full)?.[0] ?? "";
        const clean = (loc ? full.slice(0, -loc.length) : full).split(/[?#]/)[0] ?? "";
        const tail = (clean.split("/").pop() ?? "script.js")
          .replace(/[^A-Za-z0-9._-]/g, "")
          .slice(0, 80);
        return `${scheme.toLowerCase()}://<ext>/${tail || "script.js"}${loc}`;
      },
    );
    s = s.replace(/\bhttps?:\/\/[^\s"'<>)]{1,512}/gi, (full) => {
      const loc = /:\d+(?::\d+)?$/.exec(full)?.[0] ?? "";
      const clean = (loc ? full.slice(0, -loc.length) : full).split(/[?#]/)[0] ?? "";
      const afterHost = clean.slice(clean.indexOf("://") + 3);
      const slash = afterHost.indexOf("/");
      const segs = (slash >= 0 ? afterHost.slice(slash) : "/")
        .split("/")
        .filter(Boolean)
        .slice(-3)
        .map((x) => x.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64))
        .filter(Boolean);
      return `${segs.length ? `/${segs.join("/")}` : "/"}${loc}`;
    });
  }
  s = s.replace(/\b[a-z][a-z0-9+.-]{0,24}:\/\/[^\s"'<>]{1,512}/gi, "<url>");
  s = s.replace(
    /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,6}/g,
    "<email>",
  );
  if (!isFrame) s = s.replace(/(?<![A-Za-z0-9._%+-])@([A-Za-z0-9][A-Za-z0-9-]{0,38})/g, "at $1");
  s = s.replace(WIN_PATH_RE, (p) => (KEEP_WIN_ROOT.test(p) ? p : "<path>"));
  s = s.replace(POSIX_PRIVATE_RE, "<path>");
  s = s.replace(USER_FILENAME_RE, "<file>");
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>");
  s = s.replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, "<ip>");
  s = neutralizeFences(s).replace(/\s+/g, " ").trim();
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s;
};

const optCode = (v: unknown, max: number): string | null =>
  typeof v === "string"
    ? sanitizeText(v, max).replaceAll("`", "'").replaceAll("|", "/").trim() || null
    : null;

const sanitizePagePath = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const p = stripControls(v.slice(0, 512)).trim().split(/[?#]/)[0] ?? "";
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\")) return null;
  if (/^\/(?:home|users|tmp|var|etc|private|proc|dev|sys|root|mnt|media|opt|usr)(?:\/|$)/i.test(p))
    return null;
  const segs = p
    .split("/")
    .filter(Boolean)
    .slice(0, 4)
    .map((s) => s.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40))
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ||
      /^[0-9a-f]{16,}$/i.test(s) ||
      /^\d{6,}$/.test(s)
        ? ":id"
        : USER_FILE_TAIL_RE.test(s)
          ? "<file>"
          : s,
    );
  return (segs.length ? `/${segs.join("/")}` : "/").slice(0, 160);
};

export const sanitizeClientErrorPayload = (
  raw: unknown,
): { ok: true; payload: ClientErrorPayload } | { ok: false; error: string } => {
  if (!isRecord(raw)) return { ok: false, error: "payload must be an object" };
  let bytes = 0;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(raw)).byteLength;
  } catch {
    return { ok: false, error: "payload is not serializable" };
  }
  if (bytes > MAX_RAW_BYTES) return { ok: false, error: "payload exceeds maximum size" };
  if (raw.v !== 1) return { ok: false, error: "payload.v must be 1" };
  if (typeof raw.kind !== "string" || !KIND_SET.has(raw.kind))
    return { ok: false, error: "payload.kind is not allowed" };
  if (typeof raw.message !== "string")
    return { ok: false, error: "payload.message must be a string" };
  const message = sanitizeText(raw.message, 500);
  if (!message) return { ok: false, error: "payload.message must be non-empty" };

  const stack = Array.isArray(raw.stack)
    ? raw.stack
        .slice(0, 12)
        .filter((x): x is string => typeof x === "string")
        .map((x) => sanitizeText(x, 220, true))
        .filter(Boolean)
    : [];

  let engineStop: ClientErrorEngineStop | null = null;
  if (isRecord(raw.engineStop)) {
    const stopLine = optCode(raw.engineStop.stopLine, 260);
    const lastEngine = optCode(raw.engineStop.lastEngine, 260);
    const abortKind = optCode(raw.engineStop.abortKind, 80);
    const m = raw.engineStop.memoryBytes;
    if (stopLine || lastEngine || abortKind) {
      engineStop = {
        lastEngine,
        stopLine: stopLine ?? "",
        abortKind,
        memoryBytes: typeof m === "number" && Number.isFinite(m) && m >= 0 ? Math.floor(m) : null,
      };
    }
  }

  let bundle: ClientErrorBundle | null = null;
  if (isRecord(raw.bundle)) {
    const version = optCode(raw.bundle.version, 64);
    const shaRaw = typeof raw.bundle.sha === "string" ? raw.bundle.sha.trim() : "";
    const sha = /^[0-9a-f]{7,40}$/i.test(shaRaw) ? shaRaw.toLowerCase() : null;
    if (version !== null || sha !== null) bundle = { version, sha };
  }

  let browser: ClientErrorBrowser | null = null;
  if (isRecord(raw.browser)) {
    const b: ClientErrorBrowser = {
      name: optCode(raw.browser.name, 48),
      version: optCode(raw.browser.version, 32),
      os: optCode(raw.browser.os, 48),
      arch: optCode(raw.browser.arch, 32),
      mobile: optBool(raw.browser.mobile),
    };
    if (Object.values(b).some((x) => x !== null)) browser = b;
  }

  let capabilities: ClientErrorCapabilities | null = null;
  if (isRecord(raw.capabilities)) {
    const c = {} as Record<(typeof CAP_KEYS)[number], boolean | null>;
    for (const k of CAP_KEYS) c[k] = optBool(raw.capabilities[k]);
    if (CAP_KEYS.some((k) => c[k] !== null)) capabilities = c as ClientErrorCapabilities;
  }

  const pageMs =
    typeof raw.pageMs === "number" &&
    Number.isFinite(raw.pageMs) &&
    raw.pageMs >= 0 &&
    raw.pageMs <= 86_400_000
      ? Math.floor(raw.pageMs)
      : null;

  return {
    ok: true,
    payload: {
      v: 1,
      kind: raw.kind as ClientErrorKind,
      message,
      where: optCode(raw.where, 160),
      stage: optCode(raw.stage, 40),
      stack,
      engineStop,
      plugin: optCode(raw.plugin, 120),
      bundle,
      browser,
      capabilities,
      pagePath: sanitizePagePath(raw.pagePath),
      pageMs,
    },
  };
};

const categoryOf = (kind: ClientErrorKind): string =>
  kind === "engine-trap" || kind === "engine-error"
    ? "engine"
    : kind === "load-failed"
      ? "asset"
      : kind === "boot-exception" || kind === "no-first-idle" || kind === "left-before-first-idle"
        ? "boot"
        : kind === "feature-missing" || kind === "no-shared-memory"
          ? "capability"
          : "page";

const normFpText = (text: string, stripLoc = false): string => {
  let out = text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "0x<hex>")
    .replace(/[?#][^\s)\]]+/g, "")
    .replace(
      /([A-Za-z0-9_]+)-(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{6,16}\.(js|mjs|ts|css|wasm)\b/g,
      "$1.$2",
    )
    .replace(/([A-Za-z0-9_]+)\.[0-9a-f]{6,16}\.(js|mjs|ts|css|wasm)\b/g, "$1.$2");
  if (stripLoc) out = out.replace(/:(?:\d+)(?::\d+)?\b/g, "");
  return out
    .replace(/\b\d{4,}\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
};

export const computeClientErrorFingerprint = async (
  payload: ClientErrorPayload,
): Promise<string> => {
  const canonical = {
    v: 1,
    kind: payload.kind,
    category: categoryOf(payload.kind),
    normalizedMessage: normFpText(payload.message),
    topFrames: payload.stack
      .slice(0, 3)
      .map((f) =>
        normFpText(
          f
            .replace(
              /\b(chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension):\/\/<ext>\//gi,
              "$1:",
            )
            .replace(/(?:\/[A-Za-z0-9._-]+)+\/([A-Za-z0-9._-]+)/g, "$1"),
          true,
        ),
      ),
    engineStopKey: payload.engineStop
      ? normFpText(
          `${payload.engineStop.abortKind ?? ""}|${payload.engineStop.stopLine}|${payload.engineStop.lastEngine ?? ""}`,
        )
      : null,
    plugin: payload.plugin ? normFpText(payload.plugin) : null,
  };
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(canonical)),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
};

export const extractClientErrorFingerprint = (body: string): string | null =>
  FP_RE.exec(body.slice(0, 256))?.[1]?.toLowerCase() ?? null;

const appendSeenBuild = (existing: readonly string[], v: string | null): string[] => {
  const list = existing.filter((x) => x && x !== "unknown" && x !== v);
  if (v && v !== "unknown") list.push(v);
  return list.slice(-MAX_SEEN_VERSIONS);
};

export const updateClientErrorStatsBlock = (
  body: string,
  stats: {
    fingerprint: string;
    count: number;
    firstSeen: string;
    lastSeen: string;
    latestBuild: string | null;
    seenBuilds?: readonly string[];
  },
): string => {
  const seen = appendSeenBuild(stats.seenBuilds ?? [], stats.latestBuild);
  const block = [
    BRIDGE_CONFIG.clientErrorStatsStart,
    "| Field | Value |",
    "|---|---|",
    `| Fingerprint | \`${stats.fingerprint}\` |`,
    `| Occurrences | ${stats.count} |`,
    `| First seen | \`${stats.firstSeen}\` |`,
    `| Last seen | \`${stats.lastSeen}\` |`,
    `| Latest build | \`${stats.latestBuild ?? "unknown"}\` |`,
    `| Seen builds | \`${seen.length ? seen.join(", ") : "unknown"}\` |`,
    BRIDGE_CONFIG.clientErrorStatsEnd,
  ].join("\n");
  const s = body.indexOf(BRIDGE_CONFIG.clientErrorStatsStart);
  const e = body.indexOf(BRIDGE_CONFIG.clientErrorStatsEnd);
  if (s >= 0 && e > s)
    return `${body.slice(0, s)}${block}${body.slice(e + BRIDGE_CONFIG.clientErrorStatsEnd.length)}`;
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}` : block;
};

type RestIssue = {
  number?: number;
  state?: string;
  state_reason?: string | null;
  body?: string | null;
  created_at?: string;
  updated_at?: string;
  pull_request?: unknown;
  user?: { login?: string; type?: string } | null;
};

type RestComment = { body?: string | null; user?: { login?: string; type?: string } | null };

export const parseClientErrorVerdict = (
  comments: readonly RestComment[],
): { verdict: ClientErrorVerdictKind; targetIssue: number | null } => {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    const login = c?.user?.login;
    const trusted =
      c?.user?.type === "Bot"
        ? login === BOT_LOGINS.worker
        : c?.user?.type === "User" && isTrustedOperator(login);
    if (!c || !trusted) continue;
    const b = c.body ?? "";
    const wf = VERDICT_WILL_FIX_RE.exec(b);
    if (wf?.[1]) return { verdict: "will_fix_at_other_issues", targetIssue: Number(wf[1]) };
    if (VERDICT_NOT_PLANNED_RE.test(b)) return { verdict: "not_planned", targetIssue: null };
    const r = VERDICT_READY_RE.exec(b);
    if (r) return { verdict: "ready_for_fix", targetIssue: r[1] ? Number(r[1]) : null };
  }
  return { verdict: null, targetIssue: null };
};

const kvKey = (fp: string): string => `${BRIDGE_CONFIG.clientErrorKvPrefix}${fp}`;

const readKv = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  fp: string,
): Promise<ClientErrorKvState | null> => {
  if (!env.BRIDGE_STATE_KV) return null;
  try {
    const raw = await env.BRIDGE_STATE_KV.get(kvKey(fp));
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<ClientErrorKvState>;
    if (
      p.fingerprint !== fp ||
      typeof p.issueNumber !== "number" ||
      p.issueNumber <= 0 ||
      (p.issueState !== "open" && p.issueState !== "closed")
    ) {
      return null;
    }
    return {
      fingerprint: fp,
      issueNumber: p.issueNumber,
      issueState: p.issueState,
      stateReason:
        p.stateReason === "completed" || p.stateReason === "not_planned" ? p.stateReason : null,
      count: typeof p.count === "number" && p.count > 0 ? p.count : 1,
      firstSeen: typeof p.firstSeen === "string" ? p.firstSeen : new Date().toISOString(),
      lastSeen: typeof p.lastSeen === "string" ? p.lastSeen : new Date().toISOString(),
      lastGitHubSyncAt: typeof p.lastGitHubSyncAt === "string" ? p.lastGitHubSyncAt : null,
      lastBuildVersion: typeof p.lastBuildVersion === "string" ? p.lastBuildVersion : null,
      seenBuildVersions: Array.isArray(p.seenBuildVersions)
        ? p.seenBuildVersions.filter((x): x is string => typeof x === "string")
        : [],
      verdict:
        p.verdict === "not_planned" ||
        p.verdict === "will_fix_at_other_issues" ||
        p.verdict === "ready_for_fix"
          ? p.verdict
          : null,
      targetIssue: typeof p.targetIssue === "number" && p.targetIssue > 0 ? p.targetIssue : null,
      suppressedUntil: typeof p.suppressedUntil === "string" ? p.suppressedUntil : null,
      newBuildVersion: typeof p.newBuildVersion === "string" ? p.newBuildVersion : null,
      newBuildHits: typeof p.newBuildHits === "number" && p.newBuildHits >= 0 ? p.newBuildHits : 0,
    };
  } catch {
    return null;
  }
};

const writeKv = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  state: ClientErrorKvState,
): Promise<boolean> => {
  if (!env.BRIDGE_STATE_KV) return false;
  try {
    await env.BRIDGE_STATE_KV.put(kvKey(state.fingerprint), JSON.stringify(state), {
      expirationTtl: KV_TTL_SEC,
    });
    return true;
  } catch {
    return false;
  }
};

const checkBurstCap = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  nowMs: number,
): Promise<"ok" | "burst-cap" | "kv-unavailable"> => {
  if (!env.BRIDGE_STATE_KV) return "kv-unavailable";
  const key = `${BRIDGE_CONFIG.clientErrorWindowPrefix}${Math.floor(nowMs / WINDOW_MS)}`;
  try {
    const cur = Number.parseInt((await env.BRIDGE_STATE_KV.get(key)) ?? "0", 10);
    const safe = Number.isFinite(cur) && cur >= 0 ? cur : 0;
    if (safe >= MAX_NEW_PER_WINDOW) return "burst-cap";
    await env.BRIDGE_STATE_KV.put(key, String(safe + 1), { expirationTtl: WINDOW_TTL_SEC });
    return "ok";
  } catch {
    return "kv-unavailable";
  }
};

const buildIssueBody = (
  payload: ClientErrorPayload,
  fp: string,
  nowIso: string,
  priorIssue?: number,
): string => {
  const lines = [
    `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`,
    BRIDGE_CONFIG.clientErrorTriageMarker,
    "",
    "## Client Error Summary",
    `- Kind: \`${payload.kind}\` (category: \`${categoryOf(payload.kind)}\`)`,
    `- Message: ${payload.message}`,
  ];
  if (payload.plugin) lines.push(`- Plugin: \`${payload.plugin}\``);
  if (payload.bundle)
    lines.push(
      `- Bundle: version=\`${payload.bundle.version ?? "unknown"}\` sha=\`${payload.bundle.sha ?? "unknown"}\``,
    );
  if (priorIssue) lines.push(`- Regression of: #${priorIssue}`);
  if (payload.stack.length > 0)
    lines.push("", "### Stack Trace", "```text", ...payload.stack, "```");
  const withStats = updateClientErrorStatsBlock(lines.join("\n"), {
    fingerprint: fp,
    count: 1,
    firstSeen: nowIso,
    lastSeen: nowIso,
    latestBuild: payload.bundle?.version ?? null,
    seenBuilds: payload.bundle?.version ? [payload.bundle.version] : [],
  });
  const jsonSafe = neutralizeFences(JSON.stringify(payload, null, 2))
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return `${withStats}\n\n## Sanitized Error Payload\n\`\`\`json\n${jsonSafe}\n\`\`\``;
};

export const syncClosedClientErrorToKv = async (
  token: string,
  env: Pick<Env, "BRIDGE_STATE_KV">,
  fp: string,
  issueNumber: number,
  stateReasonRaw: string | null,
  nowMs = Date.now(),
): Promise<boolean> => {
  const existing = await readKv(env, fp);
  if (existing && existing.issueNumber !== issueNumber) return false;
  const comments = await ghRest<RestComment[]>(
    token,
    "GET",
    `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}/comments?per_page=100`,
  );
  if (comments.some((c) => c.user?.login === BOT_LOGINS.bridge && DUP_MARKER_RE.test(c.body ?? "")))
    return false;
  const parsed = parseClientErrorVerdict(comments);
  const stateReason =
    stateReasonRaw === "completed" || stateReasonRaw === "not_planned" ? stateReasonRaw : null;
  const verdict: ClientErrorVerdictKind =
    parsed.verdict ??
    (stateReason === "completed"
      ? "ready_for_fix"
      : stateReason === "not_planned"
        ? "not_planned"
        : null);
  const nowIso = new Date(nowMs).toISOString();
  return writeKv(env, {
    fingerprint: fp,
    issueNumber,
    issueState: "closed",
    stateReason,
    count: existing?.count ?? 1,
    firstSeen: existing?.firstSeen ?? nowIso,
    lastSeen: existing?.lastSeen ?? nowIso,
    lastGitHubSyncAt: nowIso,
    lastBuildVersion: existing?.lastBuildVersion ?? null,
    seenBuildVersions: existing?.seenBuildVersions ?? [],
    verdict,
    targetIssue: parsed.targetIssue ?? existing?.targetIssue ?? null,
    suppressedUntil:
      verdict === "not_planned" ? new Date(nowMs + NOT_PLANNED_SUPPRESS_MS).toISOString() : null,
    newBuildVersion: null,
    newBuildHits: 0,
  });
};

const kvRes = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  state: ClientErrorKvState,
  action: ClientErrorBridgeResult["action"],
  extra: Partial<ClientErrorBridgeResult> = {},
): Promise<ClientErrorBridgeResult> => {
  if (!(await writeKv(env, state))) {
    return {
      ok: false,
      action: "kv-sync-failed",
      retryable: true,
      fingerprint: state.fingerprint,
      issueNumber: state.issueNumber,
    };
  }
  return {
    ok: true,
    action,
    fingerprint: state.fingerprint,
    issueNumber: state.issueNumber,
    count: state.count,
    ...extra,
  };
};

export const handleClientErrorReport = async (
  rawPayload: unknown,
  env: Env,
  options?: { nowMs?: number },
): Promise<ClientErrorBridgeResult> => {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let fp: string | undefined;
  try {
    const validated = sanitizeClientErrorPayload(rawPayload);
    if (!validated.ok) return { ok: false, action: "invalid-payload", error: validated.error };
    const payload = validated.payload;
    fp = await computeClientErrorFingerprint(payload);
    if (await isKillSwitchEnabled(env)) {
      return {
        ok: false,
        action: "kill-switch",
        retryable: true,
        fingerprint: fp,
        reason: "kill-switch-enabled",
      };
    }
    const ver = payload.bundle?.version ?? null;
    const getToken = async (): Promise<string> => mintInstallationToken(env, nowMs);

    let state = await readKv(env, fp);
    if (!state) {
      const token = await getToken();
      const q = `repo:${BRIDGE_CONFIG.repoFull} is:issue author:app/${BOT_SLUG} "fingerprint=${fp}"`;
      const resp = await ghRest<{ items?: RestIssue[] }>(
        token,
        "GET",
        `/search/issues?q=${encodeURIComponent(q)}&sort=created&order=asc&per_page=100`,
      );
      const marker = `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`;
      const found = (resp.items ?? []).filter(
        (i) =>
          !i.pull_request &&
          typeof i.number === "number" &&
          i.user?.login === BOT_LOGINS.bridge &&
          (i.body ?? "").slice(0, 256).includes(marker),
      );
      const hit = found.find((i) => i.state === "open") ?? found[found.length - 1];
      if (hit && typeof hit.number === "number") {
        state = {
          fingerprint: fp,
          issueNumber: hit.number,
          issueState: hit.state === "open" ? "open" : "closed",
          stateReason:
            hit.state_reason === "completed" || hit.state_reason === "not_planned"
              ? hit.state_reason
              : null,
          count: 1,
          firstSeen: hit.created_at ?? nowIso,
          lastSeen: nowIso,
          lastGitHubSyncAt: hit.updated_at ?? nowIso,
          lastBuildVersion: ver,
          seenBuildVersions: ver ? [ver] : [],
          verdict: null,
          targetIssue: null,
          suppressedUntil: null,
          newBuildVersion: null,
          newBuildHits: 0,
        };
      }
    }

    const createIssue = async (priorIssue?: number): Promise<ClientErrorBridgeResult> => {
      const cap = await checkBurstCap(env, nowMs);
      if (cap !== "ok") {
        return {
          ok: false,
          action: cap === "kv-unavailable" ? "kv-unavailable" : "rate-limited",
          retryable: true,
          fingerprint: fp,
          reason: cap,
        };
      }
      const token = await getToken();
      const rawTitle = `[client-error] ${payload.kind}${payload.plugin ? ` (${payload.plugin})` : ""}: ${payload.message}`;
      const created = await ghRest<{ number: number }>(
        token,
        "POST",
        `/repos/${BRIDGE_CONFIG.repoFull}/issues`,
        {
          title: rawTitle.length > 140 ? `${rawTitle.slice(0, 139)}…` : rawTitle,
          body: buildIssueBody(payload, fp!, nowIso, priorIssue),
        },
        false,
      );
      await dispatchWorkflow(token, resolveDispatchMode(env.DISPATCH_MODE), {
        target: "pm",
        issue: created.number,
        mode: "client-error",
        idempotency_key: `pm:client-error:${created.number}`,
      });
      return kvRes(
        env,
        {
          fingerprint: fp!,
          issueNumber: created.number,
          issueState: "open",
          stateReason: null,
          count: 1,
          firstSeen: nowIso,
          lastSeen: nowIso,
          lastGitHubSyncAt: nowIso,
          lastBuildVersion: ver,
          seenBuildVersions: ver ? [ver] : [],
          verdict: null,
          targetIssue: null,
          suppressedUntil: null,
          newBuildVersion: null,
          newBuildHits: 0,
        },
        priorIssue ? "refiled-regression" : "created",
        priorIssue ? { priorIssue } : {},
      );
    };

    if (!state) return await createIssue();

    const nextCount = state.count + 1;
    const isNewBuild = Boolean(
      ver && state.seenBuildVersions.length > 0 && !state.seenBuildVersions.includes(ver),
    );
    const lastSyncMs = state.lastGitHubSyncAt ? Date.parse(state.lastGitHubSyncAt) : Number.NaN;

    if (state.issueState === "open") {
      if (!isNewBuild && !Number.isNaN(lastSyncMs) && nowMs - lastSyncMs < OPEN_STATS_SYNC_MS) {
        return kvRes(env, { ...state, count: nextCount, lastSeen: nowIso }, "deduped-kv");
      }
      const token = await getToken();
      let live: RestIssue | null = null;
      try {
        live = await ghRest<RestIssue>(
          token,
          "GET",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${state.issueNumber}`,
        );
      } catch (err) {
        if (!isMissingIssueError(err)) throw err;
      }
      if (!live) return await createIssue();
      if (live.state === "open") {
        const nextBuilds = appendSeenBuild(state.seenBuildVersions, ver);
        const latestBuild = ver ?? state.lastBuildVersion;
        await ghRest(
          token,
          "PATCH",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${state.issueNumber}`,
          {
            body: updateClientErrorStatsBlock(live.body ?? "", {
              fingerprint: fp,
              count: nextCount,
              firstSeen: state.firstSeen,
              lastSeen: nowIso,
              latestBuild,
              seenBuilds: nextBuilds,
            }),
          },
        );
        return kvRes(
          env,
          {
            ...state,
            count: nextCount,
            lastSeen: nowIso,
            lastGitHubSyncAt: nowIso,
            lastBuildVersion: latestBuild,
            seenBuildVersions: nextBuilds,
          },
          "updated-stats",
        );
      }
      state = { ...state, issueState: "closed" };
    }

    if (
      (state.verdict === "will_fix_at_other_issues" || state.verdict === "ready_for_fix") &&
      state.targetIssue
    ) {
      const due = isNewBuild || Number.isNaN(lastSyncMs) || nowMs - lastSyncMs >= MERGED_SYNC_MS;
      return kvRes(
        env,
        {
          ...state,
          count: nextCount,
          lastSeen: nowIso,
          lastGitHubSyncAt: due ? nowIso : state.lastGitHubSyncAt,
        },
        due ? "merged-target-updated" : "merged-target-throttled",
        { targetIssue: state.targetIssue },
      );
    }

    if (state.verdict === "not_planned" || state.stateReason === "not_planned") {
      const untilMs = state.suppressedUntil ? Date.parse(state.suppressedUntil) : Number.NaN;
      const hits = isNewBuild
        ? state.newBuildVersion === ver
          ? state.newBuildHits + 1
          : 1
        : state.newBuildHits;
      if (
        isNewBuild &&
        (Number.isNaN(untilMs) || nowMs >= untilMs || hits >= NEW_BUILD_REFILE_HITS)
      ) {
        return await createIssue(state.issueNumber);
      }
      return kvRes(
        env,
        {
          ...state,
          count: nextCount,
          lastSeen: nowIso,
          newBuildVersion: isNewBuild ? ver : state.newBuildVersion,
          newBuildHits: hits,
        },
        "suppressed-not-planned",
      );
    }

    if (isNewBuild) return await createIssue(state.issueNumber);
    return kvRes(env, { ...state, count: nextCount, lastSeen: nowIso }, "suppressed-stale-build");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "error",
      ...(isTransientGitHubError(err) ? { retryable: true } : {}),
      ...(fp ? { fingerprint: fp } : {}),
      reason,
    };
  }
};

export class ClientErrorBridge extends WorkerEntrypoint<Env> {
  async reportClientError(payload: unknown): Promise<ClientErrorBridgeResult> {
    return handleClientErrorReport(payload, this.env);
  }
}
