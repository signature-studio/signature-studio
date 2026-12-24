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
  GhHttpError,
  ghRest,
  isMissingIssueError,
  isTransientGitHubError,
  mintInstallationToken,
  type RestIssueComment,
  type SubrequestBudget,
} from "./github.ts";
import {
  CLIENT_ERROR_KINDS,
  type ClientErrorBridgeResult,
  type ClientErrorBrowser,
  type ClientErrorBundle,
  type ClientErrorCapabilities,
  type ClientErrorEngineStop,
  type ClientErrorKind,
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

const WINDOW_MS = 10 * 60_000;
const MAX_NEW_PER_WINDOW = 10;
const NOT_PLANNED_SUPPRESS_MS = 14 * 24 * 60 * 60_000;
const NEW_BUILD_REFILE_HITS = 3;
const MAX_SEEN_VERSIONS = 10;
const MAX_RAW_BYTES = 24_576;
const BOT_SLUG = BOT_LOGINS.bridge.replace(/\[bot\]$/, "");
const RATE_LIMIT_RE =
  /rate limit|secondary rate limit|abuse detection|retry-after|too many requests/i;

const isRetryableClientErrorError = (err: unknown): boolean => {
  if (isTransientGitHubError(err)) return true;
  if (err instanceof GhHttpError) {
    if (err.status === 429) return true;
    if (err.status === 403 && RATE_LIMIT_RE.test(err.message)) return true;
  }
  return false;
};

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
    newBuildHits?: { version: string; count: number } | null;
  },
): string => {
  const seen = appendSeenBuild(stats.seenBuilds ?? [], stats.latestBuild);
  const rows = [
    BRIDGE_CONFIG.clientErrorStatsStart,
    "| Field | Value |",
    "|---|---|",
    `| Fingerprint | \`${stats.fingerprint}\` |`,
    `| Occurrences | ${stats.count} |`,
    `| First seen | \`${stats.firstSeen}\` |`,
    `| Last seen | \`${stats.lastSeen}\` |`,
    `| Latest build | \`${stats.latestBuild ?? "unknown"}\` |`,
    `| Seen builds | \`${seen.length ? seen.join(", ") : "unknown"}\` |`,
  ];
  if (stats.newBuildHits && stats.newBuildHits.version && stats.newBuildHits.count > 0) {
    rows.push(`| New-build hits | \`${stats.newBuildHits.version}=${stats.newBuildHits.count}\` |`);
  }
  rows.push(BRIDGE_CONFIG.clientErrorStatsEnd);
  const block = rows.join("\n");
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
  newBuildHits: { version: string; count: number } | null;
} => {
  // Scope stats regex strictly to the bridge stats marker block (neutralizeFences strips `<!--`/`-->`
  // from user payload text before creation, so the stats block above `## Sanitized Error Payload` is unique
  // and aligned with updateClientErrorStatsBlock's indexOf).
  const startIdx = body.indexOf(BRIDGE_CONFIG.clientErrorStatsStart);
  const endIdx = startIdx >= 0 ? body.indexOf(BRIDGE_CONFIG.clientErrorStatsEnd, startIdx) : -1;
  if (startIdx < 0 || endIdx <= startIdx) {
    return {
      count: 1,
      firstSeen: fallbackIso,
      lastSeen: fallbackIso,
      lastBuildVersion: null,
      seenBuildVersions: [],
      newBuildHits: null,
    };
  }
  const region = body.slice(startIdx + BRIDGE_CONFIG.clientErrorStatsStart.length, endIdx);
  const occMatch = /\|\s*Occurrences\s*\|\s*(\d+)\s*\|/i.exec(region);
  const firstMatch = /\|\s*First seen\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const lastMatch = /\|\s*Last seen\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const latestMatch = /\|\s*Latest build\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const seenMatch = /\|\s*Seen builds\s*\|\s*`([^`]+)`\s*\|/i.exec(region);
  const newBuildMatch = /\|\s*New-build hits\s*\|\s*`([^`]+)=(\d+)`\s*\|/i.exec(region);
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
  const nbVersion = newBuildMatch?.[1]?.trim() || "";
  const nbCount = newBuildMatch?.[2] ? Number.parseInt(newBuildMatch[2], 10) : 0;
  return {
    count: Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 1,
    firstSeen: firstMatch?.[1]?.trim() || fallbackIso,
    lastSeen: lastMatch?.[1]?.trim() || fallbackIso,
    lastBuildVersion: lastBuild,
    seenBuildVersions: seenList,
    newBuildHits:
      nbVersion && Number.isFinite(nbCount) && nbCount > 0
        ? { version: nbVersion, count: nbCount }
        : null,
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

/** Stateless 10-minute burst cap using GitHub Issues search (ZERO KV). */
const checkStatelessBurstCap = async (token: string, nowMs: number): Promise<boolean> => {
  const sinceIso = new Date(nowMs - WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
  const q = `repo:${BRIDGE_CONFIG.repoFull} is:issue author:app/${BOT_SLUG} created:>=${sinceIso}`;
  const resp = await ghRest<{ total_count?: number }>(
    token,
    "GET",
    `/search/issues?q=${encodeURIComponent(q)}&per_page=1`,
  );
  return (resp.total_count ?? 0) < MAX_NEW_PER_WINDOW;
};

const upsertMergedTargetOccurrenceNote = async (
  token: string,
  targetIssue: number,
  fromIssue: number,
  fingerprint: string,
  count: number,
  nowIso: string,
  latestBuild: string | null,
): Promise<number> => {
  const marker = `${BRIDGE_CONFIG.clientErrorMergedPrefix}fingerprint=${fingerprint} from=#${fromIssue} -->`;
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
    const prevCountMatch = /count=(\d+)/.exec(existing.body ?? "");
    const nextCount = prevCountMatch?.[1] ? Math.max(Number(prevCountMatch[1]) + 1, count) : count;
    const noteBody = `${marker}\nBrowser error \`${fingerprint}\` (from #${fromIssue}) recurred: count=${nextCount}, lastSeen=\`${nowIso}\`, latestBuild=\`${latestBuild ?? "unknown"}\`.`;
    await ghRest(
      token,
      "PATCH",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/comments/${existing.id}`,
      { body: noteBody },
    );
    return nextCount;
  }
  const noteBody = `${marker}\nBrowser error \`${fingerprint}\` (from #${fromIssue}) recurred: count=${count}, lastSeen=\`${nowIso}\`, latestBuild=\`${latestBuild ?? "unknown"}\`.`;
  await ghRest(
    token,
    "POST",
    `/repos/${BRIDGE_CONFIG.repoFull}/issues/${targetIssue}/comments`,
    { body: noteBody },
    false,
  );
  return count;
};

/**
 * Pure stateless L-129 client-error ingestion (ZERO KV, ZERO DO).
 * Deduplicates directly against live GitHub Issues via `<!-- project-bridge:client-error fingerprint=... -->`.
 */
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
    const token = await mintInstallationToken(env, nowMs);
    const found = await searchBridgeClientErrorIssues(token, fp);

    // Candidate discovery uses Search, then ALWAYS fetches the live REST issue body/state
    // before routing or PATCHing Occurrences so Search eventual consistency never reverts counts.
    const fetchLiveRestIssue = async (issueNum: number): Promise<RestIssue | null> => {
      try {
        return await ghRest<RestIssue>(
          token,
          "GET",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNum}`,
        );
      } catch (err) {
        if (isMissingIssueError(err)) return null;
        throw err;
      }
    };

    const createIssue = async (
      priorIssue?: number,
      priorTargetIssue?: number | null,
    ): Promise<ClientErrorBridgeResult> => {
      if (!(await checkStatelessBurstCap(token, nowMs))) {
        return {
          ok: false,
          action: "rate-limited",
          retryable: true,
          fingerprint: fp,
          reason: "burst-cap",
        };
      }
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

      // ADR-001: Post-create bidirectional GitHub Search duplicate discovery (best-effort search).
      let lowerWinner: RestIssue | null = null;
      const higherLiveCandidates: RestIssue[] = [];
      try {
        const searchHits = (await searchBridgeClientErrorIssues(token, fp!)).filter(
          (i) => i.state === "open" && typeof i.number === "number" && i.number !== created.number,
        );
        const lowerCandidates = searchHits
          .filter((i) => (i.number ?? 0) < created.number)
          .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
        for (const cand of lowerCandidates) {
          if (typeof cand.number !== "number") continue;
          const liveCand = await fetchLiveRestIssue(cand.number);
          if (liveCand && liveCand.state === "open") {
            lowerWinner = liveCand;
            break;
          }
        }
        if (!lowerWinner) {
          const higherCandidates = searchHits
            .filter((i) => (i.number ?? 0) > created.number)
            .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
          for (const cand of higherCandidates) {
            if (typeof cand.number !== "number") continue;
            const liveCand = await fetchLiveRestIssue(cand.number);
            if (liveCand && liveCand.state === "open") {
              higherLiveCandidates.push(liveCand);
            }
          }
        }
      } catch {
        /* best-effort duplicate discovery per ADR-001 */
      }

      // OUTSIDE best-effort try/catch: if a lower-numbered winner was found, durably PATCH winner
      // stats FIRST (propagating errors as retryable: true so counts are never silently dropped
      // and we never fall through to PM dispatch on a duplicate!), then close created duplicate.
      if (lowerWinner && typeof lowerWinner.number === "number") {
        const winnerStats = parseStatsFromIssueBody(
          lowerWinner.body ?? "",
          lowerWinner.created_at ?? nowIso,
        );
        const nextWinnerCount = Math.max(winnerStats.count, 1) + 1;
        await ghRest(
          token,
          "PATCH",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${lowerWinner.number}`,
          {
            body: updateClientErrorStatsBlock(lowerWinner.body ?? "", {
              fingerprint: fp!,
              count: nextWinnerCount,
              firstSeen: winnerStats.firstSeen,
              lastSeen: nowIso,
              latestBuild: ver ?? winnerStats.lastBuildVersion,
              seenBuilds: appendSeenBuild(winnerStats.seenBuildVersions, ver),
              newBuildHits: winnerStats.newBuildHits,
            }),
          },
        );
        let closedDuplicate: number | undefined;
        try {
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
            { state: "closed", state_reason: "not_planned" },
          );
          closedDuplicate = created.number;
        } catch {
          /* winner count is already persisted; duplicate close is best-effort */
        }
        return {
          ok: true,
          action: "deduped-race",
          fingerprint: fp,
          issueNumber: lowerWinner.number,
          count: nextWinnerCount,
          ...(closedDuplicate !== undefined ? { closedDuplicate } : {}),
        };
      }

      // Higher-numbered open duplicates: PATCH surviving created.number FIRST (outside best-effort
      // so transient PATCH errors return retryable: true BEFORE any duplicate is closed, preventing
      // permanent occurrence loss on retry), then best-effort close the duplicates!
      let mergedHigherCount = 0;
      let mergedFirstSeen = nowIso;
      let mergedSeenBuilds: string[] = [];
      for (const liveCand of higherLiveCandidates) {
        const dupStats = parseStatsFromIssueBody(
          liveCand.body ?? "",
          liveCand.created_at ?? nowIso,
        );
        mergedHigherCount += Math.max(dupStats.count, 1);
        const candFirstMs = Date.parse(dupStats.firstSeen);
        const curFirstMs = Date.parse(mergedFirstSeen);
        if (
          Number.isFinite(candFirstMs) &&
          (!Number.isFinite(curFirstMs) || candFirstMs < curFirstMs)
        ) {
          mergedFirstSeen = dupStats.firstSeen;
        }
        for (const build of dupStats.seenBuildVersions) {
          mergedSeenBuilds = appendSeenBuild(mergedSeenBuilds, build);
        }
      }
      mergedSeenBuilds = appendSeenBuild(mergedSeenBuilds, ver);
      if (higherLiveCandidates.length > 0) {
        await ghRest(token, "PATCH", `/repos/${BRIDGE_CONFIG.repoFull}/issues/${created.number}`, {
          body: updateClientErrorStatsBlock(
            buildIssueBody(payload, fp!, nowIso, priorIssue, priorTargetIssue),
            {
              fingerprint: fp!,
              count: 1 + mergedHigherCount,
              firstSeen: mergedFirstSeen,
              lastSeen: nowIso,
              latestBuild: ver,
              seenBuilds: mergedSeenBuilds,
            },
          ),
        });
      }
      const closedHigherDuplicates: number[] = [];
      for (const liveCand of higherLiveCandidates) {
        if (typeof liveCand.number !== "number") continue;
        try {
          await ghRest(
            token,
            "POST",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${liveCand.number}/comments`,
            { body: formatBridgeDuplicateComment(created.number) },
            false,
          );
          await ghRest(
            token,
            "PATCH",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${liveCand.number}`,
            {
              state: "closed",
              state_reason: "not_planned",
            },
          );
          closedHigherDuplicates.push(liveCand.number);
        } catch {
          /* surviving count is already persisted; duplicate close is best-effort */
        }
      }

      await dispatchWorkflow(token, resolveDispatchMode(env.DISPATCH_MODE), {
        target: "pm",
        issue: created.number,
        mode: "client-error",
        idempotency_key: `pm:client-error:${created.number}`,
      });
      return {
        ok: true,
        action: priorIssue ? "refiled-regression" : "created",
        fingerprint: fp,
        issueNumber: created.number,
        count: 1 + mergedHigherCount,
        ...(closedHigherDuplicates.length > 0 ? { closedDuplicates: closedHigherDuplicates } : {}),
        ...(priorIssue ? { priorIssue } : {}),
        ...(priorTargetIssue ? { priorTargetIssue } : {}),
      };
    };

    const handleLiveOpenIssue = async (liveOpen: RestIssue): Promise<ClientErrorBridgeResult> => {
      const issueNum = liveOpen.number!;
      const openComments = await fetchAllIssueComments(token, issueNum);
      const hasPmDispatchOrVerdict =
        parseClientErrorVerdict(openComments.items).verdict !== null ||
        openComments.items.some(
          (c) =>
            c.user?.login === BOT_LOGINS.bridge &&
            typeof c.body === "string" &&
            c.body.startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix) &&
            c.body.includes('"mode":"client-error"'),
        );
      if (!openComments.truncated && !hasPmDispatchOrVerdict) {
        await dispatchWorkflow(token, resolveDispatchMode(env.DISPATCH_MODE), {
          target: "pm",
          issue: issueNum,
          mode: "client-error",
          idempotency_key: `pm:client-error:${issueNum}`,
        });
      }
      const stats = parseStatsFromIssueBody(liveOpen.body ?? "", liveOpen.created_at ?? nowIso);
      const nextCount = stats.count + 1;
      const nextBuilds = appendSeenBuild(stats.seenBuildVersions, ver);
      const latestBuild = ver ?? stats.lastBuildVersion;
      await ghRest(token, "PATCH", `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNum}`, {
        body: updateClientErrorStatsBlock(liveOpen.body ?? "", {
          fingerprint: fp!,
          count: nextCount,
          firstSeen: stats.firstSeen,
          lastSeen: nowIso,
          latestBuild,
          seenBuilds: nextBuilds,
          newBuildHits: stats.newBuildHits,
        }),
      });
      return {
        ok: true,
        action: "updated-stats",
        fingerprint: fp,
        issueNumber: issueNum,
        count: nextCount,
      };
    };

    // Re-fetch Search open candidates live via REST before updating Occurrences or routing.
    const liveClosedFromOpenSearch: RestIssue[] = [];
    const openSearchHits = found
      .filter((i) => i.state === "open" && typeof i.number === "number")
      .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    for (const cand of openSearchHits) {
      const live = await fetchLiveRestIssue(cand.number!);
      if (!live || typeof live.number !== "number") continue;
      if (live.state === "open") {
        return await handleLiveOpenIssue(live);
      }
      liveClosedFromOpenSearch.push(live);
    }

    // Check latest closed non-duplicate issue for this fingerprint (verified live via REST!).
    const closedCandidateMap = new Map<number, RestIssue>();
    for (const c of found) {
      if (c.state !== "open" && typeof c.number === "number") closedCandidateMap.set(c.number, c);
    }
    for (const c of liveClosedFromOpenSearch) {
      if (typeof c.number === "number") closedCandidateMap.set(c.number, c);
    }
    const closedCandidates = [...closedCandidateMap.values()].sort(
      (a, b) => (b.number ?? 0) - (a.number ?? 0),
    );
    let matchedClosed: RestIssue | undefined;
    let verdict: ClientErrorVerdictKind = null;
    let targetIssue: number | null = null;
    let stateReason: "completed" | "not_planned" | null = null;
    for (const candidate of closedCandidates) {
      if (typeof candidate.number !== "number") continue;
      const liveCandidate = liveClosedFromOpenSearch.some((x) => x.number === candidate.number)
        ? candidate
        : await fetchLiveRestIssue(candidate.number);
      if (!liveCandidate || typeof liveCandidate.number !== "number") continue;
      if (liveCandidate.state === "open") {
        return await handleLiveOpenIssue(liveCandidate);
      }
      const commentsResp = await fetchAllIssueComments(token, liveCandidate.number);
      const parsed = parseClientErrorVerdict(commentsResp.items);
      if (parsed.verdict === null && findBridgeDuplicateTarget(commentsResp.items) !== null) {
        continue;
      }
      matchedClosed = liveCandidate;
      stateReason = parseStateReason(liveCandidate.state_reason);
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

    if (!matchedClosed || typeof matchedClosed.number !== "number") {
      return await createIssue();
    }

    const stats = parseStatsFromIssueBody(
      matchedClosed.body ?? "",
      matchedClosed.created_at ?? nowIso,
    );
    const nextCount = stats.count + 1;
    const isNewBuild = Boolean(
      ver && stats.seenBuildVersions.length > 0 && !stats.seenBuildVersions.includes(ver),
    );

    if ((verdict === "will_fix_at_other_issues" || verdict === "ready_for_fix") && targetIssue) {
      let liveTarget: RestIssue | null = null;
      try {
        liveTarget = await ghRest<RestIssue>(
          token,
          "GET",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${targetIssue}`,
        );
      } catch (err) {
        if (!isMissingIssueError(err)) throw err;
      }
      if (!liveTarget) {
        return await createIssue(matchedClosed.number, targetIssue);
      }
      if (liveTarget.state === "open" && !liveTarget.pull_request) {
        const persistedCount = await upsertMergedTargetOccurrenceNote(
          token,
          targetIssue,
          matchedClosed.number,
          fp,
          nextCount,
          nowIso,
          ver ?? stats.lastBuildVersion,
        );
        return {
          ok: true,
          action: "merged-target-updated",
          fingerprint: fp,
          issueNumber: matchedClosed.number,
          targetIssue,
          count: persistedCount,
        };
      }
      if (isNewBuild) {
        return await createIssue(matchedClosed.number, targetIssue);
      }
      await ghRest(
        token,
        "PATCH",
        `/repos/${BRIDGE_CONFIG.repoFull}/issues/${matchedClosed.number}`,
        {
          body: updateClientErrorStatsBlock(matchedClosed.body ?? "", {
            fingerprint: fp,
            count: nextCount,
            firstSeen: stats.firstSeen,
            lastSeen: nowIso,
            latestBuild: stats.lastBuildVersion,
            seenBuilds: stats.seenBuildVersions,
            newBuildHits: stats.newBuildHits,
          }),
        },
      );
      return {
        ok: true,
        action: "suppressed-stale-build",
        fingerprint: fp,
        issueNumber: matchedClosed.number,
        count: nextCount,
      };
    }

    if (verdict === "not_planned" || stateReason === "not_planned") {
      const closedAtMs = parseClosedAtMs(matchedClosed.closed_at, nowMs);
      const suppressionExpired = nowMs >= closedAtMs + NOT_PLANNED_SUPPRESS_MS;
      if (isNewBuild && ver) {
        const nextNewBuildHits =
          stats.newBuildHits?.version === ver ? stats.newBuildHits.count + 1 : 1;
        if (suppressionExpired || nextNewBuildHits >= NEW_BUILD_REFILE_HITS) {
          return await createIssue(matchedClosed.number);
        }
        // Persist new-build hit counter & incremented count in the closed issue stats block (ZERO KV, ADR-017).
        await ghRest(
          token,
          "PATCH",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${matchedClosed.number}`,
          {
            body: updateClientErrorStatsBlock(matchedClosed.body ?? "", {
              fingerprint: fp,
              count: nextCount,
              firstSeen: stats.firstSeen,
              lastSeen: nowIso,
              latestBuild: stats.lastBuildVersion,
              seenBuilds: stats.seenBuildVersions,
              newBuildHits: { version: ver, count: nextNewBuildHits },
            }),
          },
        );
        return {
          ok: true,
          action: "suppressed-not-planned",
          fingerprint: fp,
          issueNumber: matchedClosed.number,
          count: nextCount,
        };
      }
      // Same-build suppression still durably persists Occurrences +1 in the closed issue stats block (ZERO KV).
      await ghRest(
        token,
        "PATCH",
        `/repos/${BRIDGE_CONFIG.repoFull}/issues/${matchedClosed.number}`,
        {
          body: updateClientErrorStatsBlock(matchedClosed.body ?? "", {
            fingerprint: fp,
            count: nextCount,
            firstSeen: stats.firstSeen,
            lastSeen: nowIso,
            latestBuild: stats.lastBuildVersion,
            seenBuilds: stats.seenBuildVersions,
            newBuildHits: stats.newBuildHits,
          }),
        },
      );
      return {
        ok: true,
        action: "suppressed-not-planned",
        fingerprint: fp,
        issueNumber: matchedClosed.number,
        count: nextCount,
      };
    }

    if (isNewBuild) return await createIssue(matchedClosed.number);
    await ghRest(
      token,
      "PATCH",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${matchedClosed.number}`,
      {
        body: updateClientErrorStatsBlock(matchedClosed.body ?? "", {
          fingerprint: fp,
          count: nextCount,
          firstSeen: stats.firstSeen,
          lastSeen: nowIso,
          latestBuild: stats.lastBuildVersion,
          seenBuilds: stats.seenBuildVersions,
          newBuildHits: stats.newBuildHits,
        }),
      },
    );
    return {
      ok: true,
      action: "suppressed-stale-build",
      fingerprint: fp,
      issueNumber: matchedClosed.number,
      count: nextCount,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "error",
      ...(isRetryableClientErrorError(err) ? { retryable: true } : {}),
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
 */
export const escalateClientErrorNeedsOwner = async (
  token: string,
  issueNumber: number,
  reason: string,
  existing?: { hasNeedsOwnerLabel?: boolean; alreadyNoted?: boolean },
  budget?: SubrequestBudget,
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
        undefined,
        true,
        budget,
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
  if (!hasNeedsOwnerLabel) {
    await ghRest(
      token,
      "POST",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}/labels`,
      { labels: [BRIDGE_CONFIG.needsOwnerLabel] },
      false,
      budget,
    );
  }
  if (alreadyNoted === undefined) {
    const comments = await fetchAllIssueComments(token, issueNumber, 10, budget);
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
      { body: `${BRIDGE_CONFIG.clientErrorRedriveExhaustedMarker}\n${reason}` },
      false,
      budget,
    );
  }
  return true;
};

/**
 * Pure stateless bounded redrive handler for oc-worker[bot] `client-error-drain` comments (ZERO DO).
 * Enforces cap and 60s cooldown directly from GitHub issue comments.
 */
export const executeClientErrorRedrive = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  issueNumber: number,
  rearm: boolean,
  nowMs = Date.now(),
  budget?: SubrequestBudget,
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
      undefined,
      true,
      budget,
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
  const comments = await fetchAllIssueComments(token, issueNumber, 10, budget);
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
      budget,
    );
    return { action: "exhausted", redriveCount: FSM_THRESHOLDS.maxClientErrorRedrives };
  }
  const redriveKeyPrefix = `"idempotency_key":"pm:client-error:${issueNumber}:redrive:`;
  const priorRedrives = comments.items.filter(
    (item) =>
      item.user?.login === BOT_LOGINS.bridge &&
      typeof item.body === "string" &&
      item.body.startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix) &&
      item.body.includes(redriveKeyPrefix),
  );
  if (priorRedrives.length >= FSM_THRESHOLDS.maxClientErrorRedrives) {
    await escalateClientErrorNeedsOwner(
      token,
      issueNumber,
      `Client-error triage redrive cap reached (${priorRedrives.length}/${FSM_THRESHOLDS.maxClientErrorRedrives}) for #${issueNumber}; manual operator review required.`,
      { hasNeedsOwnerLabel, alreadyNoted },
      budget,
    );
    return { action: "exhausted", redriveCount: priorRedrives.length };
  }
  const latestRedriveMs = priorRedrives.reduce((max, c) => {
    const ms = c.created_at ? Date.parse(c.created_at) : 0;
    return Number.isNaN(ms) ? max : Math.max(max, ms);
  }, 0);
  if (
    latestRedriveMs > 0 &&
    nowMs - latestRedriveMs < FSM_THRESHOLDS.clientErrorRedriveCooldownMs
  ) {
    return { action: "ignored", ignored: "cooldown" };
  }
  const nextAttempt = priorRedrives.length + 1;
  const idempotencyKey = `pm:client-error:${issueNumber}:redrive:${nextAttempt}`;
  await dispatchWorkflow(
    token,
    resolveDispatchMode(env.DISPATCH_MODE),
    {
      target: "pm",
      issue: issueNumber,
      mode: "client-error",
      reason: rearm ? "client-error-rearm" : "client-error-redrive",
      idempotency_key: idempotencyKey,
    },
    budget,
  );
  return { action: "dispatched", redriveAttempt: nextAttempt, idempotencyKey };
};

export class ClientErrorBridge extends WorkerEntrypoint<Env> {
  async reportClientError(payload: unknown): Promise<ClientErrorBridgeResult> {
    return handleClientErrorReport(payload, this.env);
  }
}
