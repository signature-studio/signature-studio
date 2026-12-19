import { WorkerEntrypoint } from "cloudflare:workers";
import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  FSM_THRESHOLDS,
  isTrustedOperator,
  resolveDispatchMode,
} from "./config.ts";
import { isKillSwitchEnabled } from "./cron.ts";
import {
  dispatchWorkflow,
  fetchAllIssueComments,
  ghRest,
  isMissingIssueError,
  isTransientGitHubError,
  mintInstallationToken,
  type RestIssueComment,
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
const CLIENT_ERROR_VERDICT_RE =
  /<!--\s*harness-v3:client-error:verdict=(not_planned|will_fix_at_other_issues|ready_for_fix)\b[^>]*-->/;
const VERDICT_PROMOTED_RE = /\bpromoted=#([1-9]\d*)\b/i;
const VERDICT_TARGET_RE = /\btarget=#([1-9]\d*)\b/i;
const VERDICT_LINKED_ISSUES_RE = /<!--\s*harness-v3:client-error:linked\b[^>]*\bissues=([^>]+)-->/i;
const FIRST_ISSUE_REF_RE = /#([1-9]\d*)/;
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
  s = s.replace(/(^|[^A-Za-z0-9:/\\])\/\/[^\s"'<>)\]]{1,512}/g, "$1<url>");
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
  closed_at?: string | null;
  pull_request?: unknown;
  user?: { login?: string; type?: string } | null;
};

export const parseStatsFromIssueBody = (
  body: string,
  fallbackIso: string,
): {
  count: number;
  firstSeen: string;
  lastSeen: string;
  lastBuildVersion: string | null;
  seenBuildVersions: string[];
} => {
  // Scope regex matching strictly to the stats markers so untrusted message/stack text cannot spoof stats.
  const startIdx = body.indexOf(BRIDGE_CONFIG.clientErrorStatsStart);
  const endIdx = startIdx >= 0 ? body.indexOf(BRIDGE_CONFIG.clientErrorStatsEnd, startIdx) : -1;
  if (startIdx < 0 || endIdx <= startIdx) {
    return {
      count: 1,
      firstSeen: fallbackIso,
      lastSeen: fallbackIso,
      lastBuildVersion: null,
      seenBuildVersions: [],
    };
  }
  const region = body.slice(startIdx + BRIDGE_CONFIG.clientErrorStatsStart.length, endIdx);
  const occMatch = /\|\s*Occurrences\s*\|\s*(\d+)\s*\|/i.exec(region);
  const firstMatch = /\|\s*First seen\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const lastMatch = /\|\s*Last seen\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const latestMatch = /\|\s*Latest build\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const seenMatch = /\|\s*Seen builds\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const parsedCount = occMatch?.[1] ? Number.parseInt(occMatch[1], 10) : 1;
  const lastBuild = latestMatch?.[1] && latestMatch[1] !== "unknown" ? latestMatch[1].trim() : null;
  const seenList =
    seenMatch?.[1] && seenMatch[1] !== "unknown"
      ? seenMatch[1]
          .split(",")
          .map((x) => x.trim())
          .filter((x) => x && x !== "unknown")
          .slice(-MAX_SEEN_VERSIONS)
      : lastBuild
        ? [lastBuild]
        : [];
  return {
    count: Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 1,
    firstSeen: firstMatch?.[1]?.trim() || fallbackIso,
    lastSeen: lastMatch?.[1]?.trim() || fallbackIso,
    lastBuildVersion: lastBuild,
    seenBuildVersions: seenList,
  };
};

const findBridgeDuplicateTarget = (comments: readonly RestIssueComment[]): number | null => {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    if (c?.user?.login !== BOT_LOGINS.bridge) continue;
    const m = DUP_MARKER_RE.exec(c.body ?? "");
    if (m?.[1]) return Number(m[1]);
  }
  return null;
};

const formatBridgeDuplicateComment = (targetIssue: number): string =>
  `${BRIDGE_CONFIG.clientErrorDuplicatePrefix}target=#${targetIssue} -->\nDuplicate of #${targetIssue} (race reconciled).`;

const parseStateReason = (raw: unknown): "completed" | "not_planned" | null =>
  raw === "completed" || raw === "not_planned" ? raw : null;

const parseClosedAtMs = (closedAt: string | null | undefined, fallbackMs: number): number => {
  if (typeof closedAt === "string") {
    const parsed = Date.parse(closedAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs;
};

export const parseClientErrorVerdict = (
  comments: readonly RestIssueComment[],
): { verdict: ClientErrorVerdictKind; targetIssue: number | null } => {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    const login = c?.user?.login;
    const trusted =
      c?.user?.type === "Bot"
        ? login === BOT_LOGINS.worker
        : c?.user?.type === "User" && isTrustedOperator(login);
    if (!c || !trusted) continue;
    const body = c.body ?? "";
    const m = CLIENT_ERROR_VERDICT_RE.exec(body);
    if (!m?.[1]) continue;
    const verdict = m[1] as Exclude<ClientErrorVerdictKind, null>;
    if (verdict === "not_planned") {
      return { verdict: "not_planned", targetIssue: null };
    }
    if (verdict === "ready_for_fix") {
      const ref = VERDICT_PROMOTED_RE.exec(m[0])?.[1] ?? VERDICT_TARGET_RE.exec(m[0])?.[1];
      return { verdict: "ready_for_fix", targetIssue: ref ? Number(ref) : null };
    }
    const linkedRaw = VERDICT_LINKED_ISSUES_RE.exec(body)?.[1] ?? "";
    const linkedRef = FIRST_ISSUE_REF_RE.exec(linkedRaw)?.[1] ?? VERDICT_TARGET_RE.exec(m[0])?.[1];
    return {
      verdict: "will_fix_at_other_issues",
      targetIssue: linkedRef ? Number(linkedRef) : null,
    };
  }
  return { verdict: null, targetIssue: null };
};

const kvKey = (fp: string): string => `${BRIDGE_CONFIG.clientErrorKvPrefix}${fp}`;

type ClientErrorKvReadResult =
  | { ok: true; state: ClientErrorKvState | null }
  | { ok: false; error: string };

const readKv = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  fp: string,
): Promise<ClientErrorKvReadResult> => {
  if (!env.BRIDGE_STATE_KV) return { ok: false, error: "kv-binding-missing" };
  let raw: string | null;
  try {
    raw = await env.BRIDGE_STATE_KV.get(kvKey(fp));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.warn(JSON.stringify({ kind: "client-error-kv-read-failed", fingerprint: fp, error }));
    return { ok: false, error };
  }
  if (!raw) return { ok: true, state: null };
  try {
    const p = JSON.parse(raw) as Partial<ClientErrorKvState>;
    if (
      p.fingerprint !== fp ||
      typeof p.issueNumber !== "number" ||
      p.issueNumber <= 0 ||
      (p.issueState !== "open" && p.issueState !== "closed")
    ) {
      return { ok: true, state: null };
    }
    return {
      ok: true,
      state: {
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
        newBuildHits:
          typeof p.newBuildHits === "number" && p.newBuildHits >= 0 ? p.newBuildHits : 0,
        pmDispatched: typeof p.pmDispatched === "boolean" ? p.pmDispatched : true,
      },
    };
  } catch {
    return { ok: true, state: null };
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
  priorTargetIssue?: number | null,
): string => {
  const lines = [
    `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`,
    BRIDGE_CONFIG.clientErrorTriageMarker,
    "",
    "## Client Error Summary",
    `- Kind: \`${payload.kind}\``,
    `- Category: \`${categoryOf(payload.kind)}\``,
    `- Message: ${payload.message}`,
  ];
  if (payload.plugin) lines.push(`- Plugin: \`${payload.plugin}\``);
  if (payload.bundle)
    lines.push(
      `- Bundle: version=\`${payload.bundle.version ?? "unknown"}\` sha=\`${payload.bundle.sha ?? "unknown"}\``,
    );
  if (priorIssue) {
    const targetSuffix = priorTargetIssue ? ` (prior target #${priorTargetIssue})` : "";
    lines.push(`- Regression of: #${priorIssue}${targetSuffix}`);
  }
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

const searchBridgeClientErrorIssues = async (token: string, fp: string): Promise<RestIssue[]> => {
  const q = `repo:${BRIDGE_CONFIG.repoFull} is:issue author:app/${BOT_SLUG} "fingerprint=${fp}"`;
  const resp = await ghRest<{ items?: RestIssue[] }>(
    token,
    "GET",
    `/search/issues?q=${encodeURIComponent(q)}&sort=created&order=asc&per_page=100`,
  );
  const marker = `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fp} -->`;
  return (resp.items ?? []).filter(
    (i) =>
      !i.pull_request &&
      typeof i.number === "number" &&
      i.user?.login === BOT_LOGINS.bridge &&
      (i.body ?? "").slice(0, 256).includes(marker),
  );
};

const upsertMergedTargetOccurrenceNote = async (
  token: string,
  targetIssue: number,
  fromIssue: number,
  fingerprint: string,
  count: number,
  nowIso: string,
  latestBuild: string | null,
): Promise<void> => {
  const marker = `${BRIDGE_CONFIG.clientErrorMergedPrefix}fingerprint=${fingerprint} from=#${fromIssue} -->`;
  const noteBody = `${marker}\nBrowser error \`${fingerprint}\` (from #${fromIssue}) recurred: count=${count}, lastSeen=\`${nowIso}\`, latestBuild=\`${latestBuild ?? "unknown"}\`.`;
  const commentsResp = await fetchAllIssueComments(token, targetIssue);
  const existing = commentsResp.items.find(
    (c) =>
      c.user?.login === BOT_LOGINS.bridge &&
      (c.user?.type === undefined || c.user.type === "Bot") &&
      typeof c.body === "string" &&
      c.body.includes(marker) &&
      typeof c.id === "number",
  );
  if (existing && typeof existing.id === "number") {
    await ghRest(
      token,
      "PATCH",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/comments/${existing.id}`,
      { body: noteBody },
    );
    return;
  }
  await ghRest(
    token,
    "POST",
    `/repos/${BRIDGE_CONFIG.repoFull}/issues/${targetIssue}/comments`,
    { body: noteBody },
    false,
  );
};

export type SyncClosedClientErrorResult =
  | { ok: true; synced: boolean; skipped?: string }
  | { ok: false; retryable: true; reason: string };

export const syncClosedClientErrorToKv = async (
  token: string,
  env: Pick<Env, "BRIDGE_STATE_KV">,
  fp: string,
  issueNumber: number,
  stateReasonRaw: string | null,
  nowMs = Date.now(),
  closedAtRaw?: string | null,
): Promise<SyncClosedClientErrorResult> => {
  const existingRes = await readKv(env, fp);
  if (!existingRes.ok) {
    return { ok: false, retryable: true, reason: `kv-read-failed:${existingRes.error}` };
  }
  const existing = existingRes.state;
  if (existing && existing.issueNumber !== issueNumber) {
    return { ok: true, synced: false, skipped: "issue-mismatch" };
  }
  let liveIssue: RestIssue | null = null;
  try {
    liveIssue = await ghRest<RestIssue>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}`,
    );
  } catch (err) {
    if (isMissingIssueError(err)) {
      return { ok: true, synced: false, skipped: "issue-missing" };
    }
    if (isTransientGitHubError(err)) {
      return {
        ok: false,
        retryable: true,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
  if (!liveIssue || liveIssue.pull_request || liveIssue.state?.toLowerCase() !== "closed") {
    return { ok: true, synced: false, skipped: "issue-reopened" };
  }
  let commentsResp: { items: RestIssueComment[]; truncated: boolean };
  try {
    commentsResp = await fetchAllIssueComments(token, issueNumber);
  } catch (err) {
    if (isTransientGitHubError(err)) {
      return {
        ok: false,
        retryable: true,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
  if (findBridgeDuplicateTarget(commentsResp.items) !== null) {
    return { ok: true, synced: false, skipped: "duplicate-issue" };
  }
  const nowIso = new Date(nowMs).toISOString();
  const parsed = parseClientErrorVerdict(commentsResp.items);
  const stateReason = parseStateReason(liveIssue.state_reason ?? stateReasonRaw);
  const verdict: ClientErrorVerdictKind =
    parsed.verdict ??
    (commentsResp.truncated
      ? (existing?.verdict ?? null)
      : stateReason === "completed"
        ? "ready_for_fix"
        : stateReason === "not_planned"
          ? "not_planned"
          : null);
  const bodyStats = parseStatsFromIssueBody(liveIssue.body ?? "", liveIssue.created_at ?? nowIso);
  const closedAtMs = parseClosedAtMs(liveIssue.closed_at ?? closedAtRaw, nowMs);
  const wrote = await writeKv(env, {
    fingerprint: fp,
    issueNumber,
    issueState: "closed",
    stateReason,
    count: existing ? Math.max(existing.count, bodyStats.count) : bodyStats.count,
    firstSeen: existing?.firstSeen ?? bodyStats.firstSeen,
    lastSeen: existing?.lastSeen ?? bodyStats.lastSeen,
    lastGitHubSyncAt: nowIso,
    lastBuildVersion: existing?.lastBuildVersion ?? bodyStats.lastBuildVersion,
    seenBuildVersions:
      existing && existing.seenBuildVersions.length > 0
        ? existing.seenBuildVersions
        : bodyStats.seenBuildVersions,
    verdict,
    targetIssue: parsed.targetIssue ?? existing?.targetIssue ?? null,
    suppressedUntil:
      verdict === "not_planned"
        ? new Date(closedAtMs + NOT_PLANNED_SUPPRESS_MS).toISOString()
        : null,
    newBuildVersion: null,
    newBuildHits: 0,
  });
  if (!wrote) {
    return { ok: false, retryable: true, reason: "kv-write-failed" };
  }
  return { ok: true, synced: true };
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

    const kvRead = await readKv(env, fp);
    if (!kvRead.ok) {
      return {
        ok: false,
        action: "kv-unavailable",
        retryable: true,
        fingerprint: fp,
        reason: kvRead.error,
      };
    }
    let state = kvRead.state;
    if (!state) {
      const token = await getToken();
      const found = await searchBridgeClientErrorIssues(token, fp);
      const openHit = found
        .filter((i) => i.state === "open")
        .sort((a, b) => (a.number ?? 0) - (b.number ?? 0))[0];
      let matched: RestIssue | undefined = openHit;
      let verdict: ClientErrorVerdictKind = null;
      let targetIssue: number | null = null;
      let stateReason: "completed" | "not_planned" | null = null;

      if (!matched) {
        const closedCandidates = found
          .filter((i) => i.state !== "open")
          .sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
        for (const candidate of closedCandidates) {
          if (typeof candidate.number !== "number") continue;
          const commentsResp = await fetchAllIssueComments(token, candidate.number);
          const parsed = parseClientErrorVerdict(commentsResp.items);
          if (parsed.verdict === null && findBridgeDuplicateTarget(commentsResp.items) !== null) {
            continue;
          }
          matched = candidate;
          stateReason = parseStateReason(candidate.state_reason);
          verdict =
            parsed.verdict ??
            (commentsResp.truncated
              ? null
              : stateReason === "completed"
                ? "ready_for_fix"
                : stateReason === "not_planned"
                  ? "not_planned"
                  : null);
          targetIssue = parsed.targetIssue;
          break;
        }
      }

      if (matched && typeof matched.number === "number") {
        const isOpen = matched.state === "open";
        let pmDispatched = true;
        if (isOpen) {
          const openComments = await fetchAllIssueComments(token, matched.number);
          const hasPmDispatchOrVerdict =
            parseClientErrorVerdict(openComments.items).verdict !== null ||
            openComments.items.some(
              (c) =>
                c.user?.login === BOT_LOGINS.bridge &&
                typeof c.body === "string" &&
                c.body.startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix) &&
                c.body.includes('"mode":"client-error"'),
            );
          pmDispatched = openComments.truncated || hasPmDispatchOrVerdict;
        }
        const stats = parseStatsFromIssueBody(matched.body ?? "", matched.created_at ?? nowIso);
        const closedAtMs = parseClosedAtMs(matched.closed_at, nowMs);
        const tracksLinkedTarget =
          !isOpen &&
          (verdict === "will_fix_at_other_issues" || verdict === "ready_for_fix") &&
          targetIssue !== null;
        state = {
          fingerprint: fp,
          issueNumber: matched.number,
          issueState: isOpen ? "open" : "closed",
          stateReason,
          count: stats.count,
          firstSeen: stats.firstSeen,
          lastSeen: stats.lastSeen,
          lastGitHubSyncAt: tracksLinkedTarget ? null : (matched.updated_at ?? nowIso),
          lastBuildVersion: stats.lastBuildVersion ?? ver,
          seenBuildVersions:
            stats.seenBuildVersions.length > 0 ? stats.seenBuildVersions : ver ? [ver] : [],
          verdict,
          targetIssue,
          suppressedUntil:
            !isOpen && (verdict === "not_planned" || stateReason === "not_planned")
              ? new Date(closedAtMs + NOT_PLANNED_SUPPRESS_MS).toISOString()
              : null,
          newBuildVersion: null,
          newBuildHits: 0,
          pmDispatched,
        };
      }
    }

    const createIssue = async (
      priorIssue?: number,
      priorTargetIssue?: number | null,
    ): Promise<ClientErrorBridgeResult> => {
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
          body: buildIssueBody(payload, fp!, nowIso, priorIssue, priorTargetIssue),
        },
        false,
      );

      // ADR-001: Post-create bidirectional GitHub Search duplicate race reconciliation (best-effort).
      const closedHigherDuplicates: number[] = [];
      let lowerWinner: RestIssue | null = null;
      try {
        const searchHits = (await searchBridgeClientErrorIssues(token, fp!)).filter(
          (i) => i.state === "open" && typeof i.number === "number" && i.number !== created.number,
        );
        const lowerCandidates = searchHits
          .filter((i) => (i.number ?? 0) < created.number)
          .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
        for (const cand of lowerCandidates) {
          if (typeof cand.number !== "number") continue;
          let liveCand: RestIssue | null = null;
          try {
            liveCand = await ghRest<RestIssue>(
              token,
              "GET",
              `/repos/${BRIDGE_CONFIG.repoFull}/issues/${cand.number}`,
            );
          } catch (err) {
            if (!isMissingIssueError(err)) throw err;
          }
          if (liveCand && liveCand.state === "open") {
            lowerWinner = liveCand;
            break;
          }
        }
        if (lowerWinner && typeof lowerWinner.number === "number") {
          await ghRest(
            token,
            "POST",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${created.number}/comments`,
            { body: formatBridgeDuplicateComment(lowerWinner.number) },
            false,
          );
          await ghRest(
            token,
            "PATCH",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${created.number}`,
            {
              state: "closed",
              state_reason: "not_planned",
            },
          );
          const winnerStats = parseStatsFromIssueBody(
            lowerWinner.body ?? "",
            lowerWinner.created_at ?? nowIso,
          );
          const winnerExistingKvRes = await readKv(env, fp!);
          const winnerExistingKv = winnerExistingKvRes.ok ? winnerExistingKvRes.state : null;
          const preservedPmDispatched =
            winnerExistingKv?.issueNumber === lowerWinner.number
              ? (winnerExistingKv.pmDispatched ?? false)
              : false;
          const nextBuilds = appendSeenBuild(winnerStats.seenBuildVersions, ver);
          return kvRes(
            env,
            {
              fingerprint: fp!,
              issueNumber: lowerWinner.number,
              issueState: "open",
              stateReason: null,
              count: Math.max(winnerStats.count, 1) + 1,
              firstSeen: winnerStats.firstSeen,
              lastSeen: nowIso,
              lastGitHubSyncAt: lowerWinner.updated_at ?? nowIso,
              lastBuildVersion: ver ?? winnerStats.lastBuildVersion,
              seenBuildVersions: nextBuilds,
              verdict: null,
              targetIssue: null,
              suppressedUntil: null,
              newBuildVersion: null,
              newBuildHits: 0,
              pmDispatched: preservedPmDispatched,
            },
            "deduped-race",
            { closedDuplicate: created.number },
          );
        }

        const higherCandidates = searchHits
          .filter((i) => (i.number ?? 0) > created.number)
          .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
        for (const cand of higherCandidates) {
          if (typeof cand.number !== "number") continue;
          let liveCand: RestIssue | null = null;
          try {
            liveCand = await ghRest<RestIssue>(
              token,
              "GET",
              `/repos/${BRIDGE_CONFIG.repoFull}/issues/${cand.number}`,
            );
          } catch (err) {
            if (!isMissingIssueError(err)) throw err;
          }
          if (liveCand && liveCand.state === "open") {
            await ghRest(
              token,
              "POST",
              `/repos/${BRIDGE_CONFIG.repoFull}/issues/${cand.number}/comments`,
              { body: formatBridgeDuplicateComment(created.number) },
              false,
            );
            await ghRest(token, "PATCH", `/repos/${BRIDGE_CONFIG.repoFull}/issues/${cand.number}`, {
              state: "closed",
              state_reason: "not_planned",
            });
            closedHigherDuplicates.push(cand.number);
          }
        }
      } catch {
        /* best-effort duplicate reconciliation per ADR-001 */
      }

      // Persist KV with pmDispatched=false BEFORE dispatching PM so a transient dispatch failure
      // leaves a durable retry marker that the open-issue path automatically redrives.
      const baseCreatedState: ClientErrorKvState = {
        fingerprint: fp!,
        issueNumber: created.number,
        issueState: "open",
        stateReason: null,
        count: 1 + closedHigherDuplicates.length,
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
        pmDispatched: false,
      };
      await writeKv(env, baseCreatedState);

      await dispatchWorkflow(token, resolveDispatchMode(env.DISPATCH_MODE), {
        target: "pm",
        issue: created.number,
        mode: "client-error",
        idempotency_key: `pm:client-error:${created.number}`,
      });
      return kvRes(
        env,
        { ...baseCreatedState, pmDispatched: true },
        priorIssue ? "refiled-regression" : "created",
        {
          ...(closedHigherDuplicates.length > 0
            ? { closedDuplicates: closedHigherDuplicates }
            : {}),
          ...(priorIssue ? { priorIssue } : {}),
          ...(priorTargetIssue ? { priorTargetIssue } : {}),
        },
      );
    };

    if (!state) return await createIssue();

    const nextCount = state.count + 1;
    const isNewBuild = Boolean(
      ver && state.seenBuildVersions.length > 0 && !state.seenBuildVersions.includes(ver),
    );
    const lastSyncMs = state.lastGitHubSyncAt ? Date.parse(state.lastGitHubSyncAt) : Number.NaN;

    if (state.issueState === "open") {
      if (state.pmDispatched === false) {
        const token = await getToken();
        await dispatchWorkflow(token, resolveDispatchMode(env.DISPATCH_MODE), {
          target: "pm",
          issue: state.issueNumber,
          mode: "client-error",
          idempotency_key: `pm:client-error:${state.issueNumber}`,
        });
        state = { ...state, pmDispatched: true };
      }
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
      const liveReason = parseStateReason(live.state_reason);
      const commentsResp = await fetchAllIssueComments(token, state.issueNumber);
      const parsed = parseClientErrorVerdict(commentsResp.items);
      const resolvedVerdict: ClientErrorVerdictKind =
        parsed.verdict ??
        (commentsResp.truncated
          ? null
          : liveReason === "completed"
            ? "ready_for_fix"
            : liveReason === "not_planned"
              ? "not_planned"
              : null);
      const closedAtMs = parseClosedAtMs(live.closed_at, nowMs);
      state = {
        ...state,
        issueState: "closed",
        stateReason: liveReason,
        verdict: resolvedVerdict,
        targetIssue: parsed.targetIssue ?? state.targetIssue,
        lastGitHubSyncAt:
          (resolvedVerdict === "will_fix_at_other_issues" || resolvedVerdict === "ready_for_fix") &&
          (parsed.targetIssue ?? state.targetIssue) !== null
            ? null
            : state.lastGitHubSyncAt,
        suppressedUntil:
          resolvedVerdict === "not_planned" || liveReason === "not_planned"
            ? new Date(closedAtMs + NOT_PLANNED_SUPPRESS_MS).toISOString()
            : null,
      };
    }

    if (
      (state.verdict === "will_fix_at_other_issues" || state.verdict === "ready_for_fix") &&
      state.targetIssue
    ) {
      const targetNum = state.targetIssue;
      const closedLastSyncMs = state.lastGitHubSyncAt
        ? Date.parse(state.lastGitHubSyncAt)
        : Number.NaN;
      if (
        !isNewBuild &&
        !Number.isNaN(closedLastSyncMs) &&
        nowMs - closedLastSyncMs < MERGED_SYNC_MS
      ) {
        return kvRes(
          env,
          { ...state, count: nextCount, lastSeen: nowIso },
          "merged-target-throttled",
          { targetIssue: targetNum },
        );
      }
      const token = await getToken();
      let targetIssue: RestIssue | null = null;
      try {
        targetIssue = await ghRest<RestIssue>(
          token,
          "GET",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${targetNum}`,
        );
      } catch (err) {
        if (!isMissingIssueError(err)) throw err;
      }
      if (!targetIssue) {
        return await createIssue(state.issueNumber, targetNum);
      }
      if (targetIssue.state === "open" && !targetIssue.pull_request) {
        const shouldSyncNote =
          Number.isNaN(closedLastSyncMs) || nowMs - closedLastSyncMs >= MERGED_SYNC_MS;
        const nextLatestBuild = ver ?? state.lastBuildVersion;
        const nextSeenVersions = appendSeenBuild(state.seenBuildVersions, ver);
        if (shouldSyncNote) {
          await upsertMergedTargetOccurrenceNote(
            token,
            targetNum,
            state.issueNumber,
            fp,
            nextCount,
            nowIso,
            nextLatestBuild,
          );
        }
        return kvRes(
          env,
          {
            ...state,
            count: nextCount,
            lastSeen: nowIso,
            lastGitHubSyncAt: shouldSyncNote ? nowIso : state.lastGitHubSyncAt,
            lastBuildVersion: nextLatestBuild,
            seenBuildVersions: nextSeenVersions,
          },
          shouldSyncNote ? "merged-target-updated" : "merged-target-throttled",
          { targetIssue: targetNum },
        );
      }
      if (isNewBuild) {
        return await createIssue(state.issueNumber, targetNum);
      }
      return kvRes(env, { ...state, count: nextCount, lastSeen: nowIso }, "suppressed-stale-build");
    }

    if (state.verdict === "not_planned" || state.stateReason === "not_planned") {
      const untilMs = state.suppressedUntil ? Date.parse(state.suppressedUntil) : Number.NaN;
      const suppressionExpired = !Number.isNaN(untilMs) && nowMs >= untilMs;
      const hits = isNewBuild
        ? state.newBuildVersion === ver
          ? state.newBuildHits + 1
          : 1
        : state.newBuildHits;
      if (isNewBuild && (suppressionExpired || hits >= NEW_BUILD_REFILE_HITS)) {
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

export type ClientErrorRedriveOutcome =
  | { action: "ignored"; ignored: string }
  | { action: "exhausted"; redriveCount: number }
  | { action: "dispatched"; redriveAttempt: number; idempotencyKey: string };

/**
 * Escalate an open oc-bridge client-error issue to `needs-owner` + exhausted marker comment.
 * Always applies the `needs-owner` label BEFORE posting the comment, gating each step
 * independently so partial failures never strand an issue unlabeled or double-comment.
 */
export const escalateClientErrorNeedsOwner = async (
  token: string,
  issueNumber: number,
  reason: string,
  existing?: { hasNeedsOwnerLabel?: boolean; alreadyNoted?: boolean },
): Promise<boolean> => {
  let hasNeedsOwnerLabel = existing?.hasNeedsOwnerLabel;
  let alreadyNoted = existing?.alreadyNoted;
  if (hasNeedsOwnerLabel === undefined) {
    let liveIssue: {
      state?: string;
      body?: string | null;
      user?: { login?: string } | null;
      labels?: Array<{ name?: string }> | null;
      pull_request?: unknown;
    } | null = null;
    try {
      liveIssue = await ghRest(
        token,
        "GET",
        `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}`,
      );
    } catch (err) {
      if (isMissingIssueError(err)) return false;
      throw err;
    }
    if (
      !liveIssue ||
      liveIssue.pull_request ||
      liveIssue.state?.toLowerCase() !== "open" ||
      liveIssue.user?.login !== BOT_LOGINS.bridge ||
      !String(liveIssue.body ?? "").includes(BRIDGE_CONFIG.clientErrorTriageMarker)
    ) {
      return false;
    }
    hasNeedsOwnerLabel =
      Array.isArray(liveIssue.labels) &&
      liveIssue.labels.some((l) => l?.name === BRIDGE_CONFIG.needsOwnerLabel);
  }
  // Apply needs-owner label first before fetching comments or posting, so comment-read failures never prevent labeling.
  if (!hasNeedsOwnerLabel) {
    await ghRest(
      token,
      "POST",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}/labels`,
      { labels: [BRIDGE_CONFIG.needsOwnerLabel] },
      false,
    );
  }
  if (alreadyNoted === undefined) {
    const comments = await fetchAllIssueComments(token, issueNumber);
    alreadyNoted = comments.items.some(
      (item) =>
        item.user?.login === BOT_LOGINS.bridge &&
        typeof item.body === "string" &&
        item.body.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker),
    );
  }
  if (!alreadyNoted) {
    await ghRest(
      token,
      "POST",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}/comments`,
      {
        body: `${BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker}\n${reason}`,
      },
      false,
    );
  }
  return true;
};

/**
 * Bounded, idempotent V3 redrive handler for oc-worker[bot] `client-error-drain` comments.
 * Used both inline from router.ts and durably from BridgeStateDO.alarm() on transient retry / kill-switch resume.
 */
export const executeClientErrorRedrive = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  issueNumber: number,
  rearm: boolean,
  acquireCooldown?: () => Promise<boolean>,
): Promise<ClientErrorRedriveOutcome> => {
  let liveIssue: {
    state?: string;
    body?: string | null;
    user?: { login?: string } | null;
    labels?: Array<{ name?: string }> | null;
    pull_request?: unknown;
  } | null = null;
  try {
    liveIssue = await ghRest(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}`,
    );
  } catch (err) {
    if (!isMissingIssueError(err)) throw err;
  }
  if (
    !liveIssue ||
    liveIssue.pull_request ||
    liveIssue.state?.toLowerCase() !== "open" ||
    liveIssue.user?.login !== BOT_LOGINS.bridge ||
    !String(liveIssue.body ?? "").includes(BRIDGE_CONFIG.clientErrorTriageMarker)
  ) {
    return { action: "ignored", ignored: "not-open-client-error" };
  }
  const hasNeedsOwnerLabel =
    Array.isArray(liveIssue.labels) &&
    liveIssue.labels.some((l) => l?.name === BRIDGE_CONFIG.needsOwnerLabel);
  const comments = await fetchAllIssueComments(token, issueNumber);
  const alreadyNoted = comments.items.some(
    (item) =>
      item.user?.login === BOT_LOGINS.bridge &&
      typeof item.body === "string" &&
      item.body.includes(BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker),
  );
  if (comments.truncated) {
    await escalateClientErrorNeedsOwner(
      token,
      issueNumber,
      `Client-error triage comments exceeded pagination cap for #${issueNumber}; manual operator review required.`,
      { hasNeedsOwnerLabel, alreadyNoted },
    );
    return { action: "exhausted", redriveCount: FSM_THRESHOLDS.maxClientErrorRedrives };
  }
  const redriveKeyPrefix = `"idempotency_key":"pm:client-error:${issueNumber}:redrive:`;
  const redriveCount = comments.items.filter(
    (item) =>
      item.user?.login === BOT_LOGINS.bridge &&
      typeof item.body === "string" &&
      item.body.startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix) &&
      item.body.includes(redriveKeyPrefix),
  ).length;
  if (redriveCount >= FSM_THRESHOLDS.maxClientErrorRedrives) {
    await escalateClientErrorNeedsOwner(
      token,
      issueNumber,
      `Client-error triage redrive cap reached (${redriveCount}/${FSM_THRESHOLDS.maxClientErrorRedrives}) for #${issueNumber}; manual operator review required.`,
      { hasNeedsOwnerLabel, alreadyNoted },
    );
    return { action: "exhausted", redriveCount };
  }
  if (acquireCooldown) {
    const allowed = await acquireCooldown();
    if (!allowed) {
      return { action: "ignored", ignored: "cooldown" };
    }
  }
  const nextAttempt = redriveCount + 1;
  const idempotencyKey = `pm:client-error:${issueNumber}:redrive:${nextAttempt}`;
  await dispatchWorkflow(token, resolveDispatchMode(env.DISPATCH_MODE), {
    target: "pm",
    issue: issueNumber,
    mode: "client-error",
    reason: rearm ? "client-error-rearm" : "client-error-redrive",
    idempotency_key: idempotencyKey,
  });
  return { action: "dispatched", redriveAttempt: nextAttempt, idempotencyKey };
};

export class ClientErrorBridge extends WorkerEntrypoint<Env> {
  async reportClientError(payload: unknown): Promise<ClientErrorBridgeResult> {
    return handleClientErrorReport(payload, this.env);
  }
}
