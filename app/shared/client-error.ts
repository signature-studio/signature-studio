// The client error report (L-129, Phase 2): what the page sends to POST /api/client-error, and what the Worker forwards over its Service Binding to the bridge's RPC entry point (ClientErrorBridge.reportClientError).
// The page sends a flat version 1 payload (ClientErrorPayload). The Worker checks the request (checkClientErrorRequest, parseClientErrorBody) and sanitizes it AGAIN (sanitizeClientErrorPayload) before it is forwarded;
// the vite dev server checks the request the same way. Nothing here talks to another host, and no Access token, cookie, IP address or raw user agent is ever part of the payload.
// Pure code: it runs in the page, in the Worker and in the dev server, so it uses neither the DOM nor Node.js.

export const CLIENT_ERROR_PATH = '/api/client-error';
/** the largest body the report may have (bytes); the page's keepalive POST and the Worker's read both stop at this */
export const CLIENT_ERROR_MAX_BODY = 16 * 1024;
/** the response header that tells the page what became of the report: "yes" (the bridge took it), "no" (no bridge is bound: a preview), "error" (the bridge failed) */
export const CLIENT_ERROR_FORWARDED_HEADER = 'X-Client-Error-Forwarded';

/** the ten kinds of a failure: the same ten as the failure beacon's FailureKind (failure-beacon.ts) and the bridge's CLIENT_ERROR_KINDS. Do not add, rename or remove one. */
export const CLIENT_ERROR_KINDS = [
  'feature-missing',
  'no-shared-memory',
  'load-failed',
  'boot-exception',
  'engine-error',
  'engine-trap',
  'page-error',
  'unhandled-rejection',
  'no-first-idle',
  'left-before-first-idle',
] as const;
export type ClientErrorKind = (typeof CLIENT_ERROR_KINDS)[number];

export interface ClientErrorEngineStop {
  lastEngine: string | null;
  stopLine: string;
  abortKind: string | null;
  memoryBytes: number | null;
}
export interface ClientErrorBundle {
  version: string | null;
  sha: string | null;
}
export interface ClientErrorBrowser {
  name: string | null;
  version: string | null;
  os: string | null;
  arch: string | null;
  mobile: boolean | null;
}
export interface ClientErrorCapabilities {
  crossOriginIsolated: boolean | null;
  secureContext: boolean | null;
  sharedArrayBuffer: boolean | null;
  webgl2: boolean | null;
  offscreenWebgl2: boolean | null;
  opfs: boolean | null;
  jspi: boolean | null;
  wasmStreaming: boolean | null;
  wasmExceptions: boolean | null;
  worker: boolean | null;
  offscreenCanvas: boolean | null;
}

/** the report as the bridge takes it (version 1, flat) */
export interface ClientErrorPayload {
  v: 1;
  kind: ClientErrorKind;
  message: string;
  where: string | null;
  stage: string | null;
  stack: string[];
  engineStop: ClientErrorEngineStop | null;
  plugin: string | null;
  bundle: ClientErrorBundle | null;
  browser: ClientErrorBrowser | null;
  capabilities: ClientErrorCapabilities | null;
  pagePath: string | null;
  pageMs: number | null;
}

/** what the Worker needs of the bridge's answer (the bridge answers more; only `ok` decides the response) */
export interface ClientErrorBridgeResult {
  ok: boolean;
  action?: string;
}

/** the Service Binding's entry point, as the Worker sees it (structural: the bridge's own types are not imported) */
export interface ClientErrorBridgeBinding {
  reportClientError(payload: ClientErrorPayload): Promise<ClientErrorBridgeResult>;
}

export const CLIENT_ERROR_LIMITS = {
  message: 500,
  where: 160,
  stage: 40,
  frames: 12,
  frame: 220,
  lastEngine: 260,
  stopLine: 260,
  abortKind: 80,
  plugin: 120,
  bundleVersion: 64,
  browserName: 48,
  browserVersion: 32,
  browserOs: 48,
  browserArch: 32,
  pagePath: 160,
  pageMs: 86_400_000,
} as const;

const RAW_CAP = 4_000;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// A code point is a character for the limits (a surrogate pair is one character, as the bridge counts it)
function capChars(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join('');
}

// Control characters (C0, DEL, C1) become spaces: a line break in a message would break the one-line report.
function withoutControls(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    out += c < 32 || (c >= 127 && c <= 159) ? ' ' : ch;
  }
  return out;
}

// Spaces, dots, colons, bars, equals signs, quotes and angle brackets are legal in a name, so a user path runs on to the end of the line.
// It ends at a line break, and at a stack location suffix (":line" or ":line:column" before ")" or the end).
// A path that opens right after an apostrophe or a double quote is wrapped, and only its closing quote ends it. An apostrophe closes it right after
// a file extension or at the end of the line ("read '/home/O'Brien/x.wav' failed"). A double quote closes it right after a file extension, or as the
// last double quote of the line when no other double quote is inside the path ("open "/home/alice/x" failed"). Any other quote is part of the name,
// so no word after it stays out, whatever the extension is ('Cannot load '/home/John/Rock 'n' Roll.rpp', open "/Users/John/My "Best" Song.rpp" now).
// RAW_CAP bounds the whole scan, not individual path components.
const PATH_STOP = String.raw`(?!:\d+(?::\d+)?(?:\)|$))`;
const PATH_ROOT = String.raw`(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/](?!(?:Windows|Program Files(?: \(x86\))?|ProgramData)(?=[\\/"':]|$))|\\\\[^\s\\/]+[\\/]|(?<![A-Za-z0-9_])[\\/](?:home|users|root|tmp|var|etc|private|mnt|media|opt|usr|srv|run|volumes|library|applications)(?=[\\/]|\s|$|[)"'])|(?<![A-Za-z0-9_])~[\\/]|%[A-Za-z_][A-Za-z0-9_]*%(?=[\\/]))`;
// The user file extensions: DAW projects, audio and MIDI files, plugin presets and documents. Only used for file names, not to find path boundaries.
const FILE_EXT = String.raw`(?:flp|rpp|ptx|ptf|sesx|bwproject|cwp|dawproject|npr|ardour|wav|wave|mp3|mid|midi|aif|aiff|ogg|flac|m4a|wma|wv|zip|rar|7z|sf2|sfz|fst|fsc|nfp|fpc|fxp|fxb|nki|vstpreset|vst3|als|cpr|logicx|aup3|mp4|txt|pdf|rtf|docx?)`;
// A quote that closes a path it wraps: right after a file extension, and not followed by a letter or digit
const closingExtQuote = (q: string): string => String.raw`(?<=\.${FILE_EXT})${q}(?![A-Za-z0-9])`;
const PATH_RUN_PLAIN = String.raw`(?:${PATH_STOP}[^\r\n])*`;
// An apostrophe-wrapped path: the apostrophes inside a name ('n' in Rock 'n' Roll) do not end it
const PATH_RUN_SQ = String.raw`(?:${PATH_STOP}(?:[^'\r\n]|(?!${closingExtQuote("'")}|'$)'))*`;
// A double-quoted path: the first alternative is a path with no double quote inside it, the second one a path with some (only a closing extension ends it)
const PATH_RUN_DQ = String.raw`(?:(?:${PATH_STOP}[^"\r\n])*(?="(?![A-Za-z0-9])(?![^\r\n]*"))|(?:${PATH_STOP}(?:[^"\r\n]|(?!${closingExtQuote('"')})"))*)`;
const PRIVATE_PATH_RE = new RegExp(
  String.raw`(?:(?<=')${PATH_ROOT}${PATH_RUN_SQ}|(?<=")${PATH_ROOT}${PATH_RUN_DQ}|(?<!['"])${PATH_ROOT}${PATH_RUN_PLAIN})`,
  'gi',
);
const FILE_EXT_RE = new RegExp(String.raw`\.${FILE_EXT}\b`, 'gi');
const ALNUM_RE = /[A-Za-z0-9]/;
// the same for an e-mail address: the local part starts after a character that cannot be in one
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const EXT_SCHEME_RE =
  /^(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension)$/i;
const URL_RE = /\b([a-z][a-z0-9+.-]{0,24}):\/\/([^\s"'<>()]+)/gi;

// A URL in a stack frame: scheme, host and query go; the line and column stay; for http(s) the last three path segments remain (a web app's own files are the same on every host).
// An extension URL keeps its scheme and file name only: the extension id is not for the report. Any other scheme (file:, for one) keeps no path at all.
function frameUrl(scheme: string, rest: string): string {
  const loc = /:\d+(?::\d+)?$/.exec(rest)?.[0] ?? '';
  const withoutLoc = loc === '' ? rest : rest.slice(0, -loc.length);
  const slash = withoutLoc.indexOf('/');
  const path = (slash < 0 ? '' : withoutLoc.slice(slash)).split(/[?#]/)[0] ?? '';
  const segments = path.split('/').filter((x) => x !== '');
  if (EXT_SCHEME_RE.test(scheme)) return `${scheme}://<ext>/${segments.at(-1) ?? ''}${loc}`;
  if (!/^https?$/i.test(scheme)) return `<url>${loc}`;
  const last = segments.slice(-3).join('/');
  return `${segments.length > 3 ? '/...' : ''}/${last}${loc}`;
}

// The opening quote of a quoted name, whose closing quote follows its extension at `dot`'s end: the earliest quote of the same kind from `cut` on,
// because a name may hold quotes of its own ("My "Best" Song.flp"); for an apostrophe only one that is not inside a word. Up to the line break.
function quoteOpenOf(s: string, dot: number, cut: number, quote: '"' | "'"): number {
  let open = -1;
  for (let i = dot - 1; i >= cut; i--) {
    const ch = s.charAt(i);
    if (ch === '\r' || ch === '\n') break;
    if (ch === quote && (quote === '"' || !ALNUM_RE.test(s.charAt(i - 1)))) open = i;
  }
  return open;
}

// The start of an unquoted name: after the nearest slash, backslash or line break before its extension (never before `cut`).
// A double quote, an apostrophe, a bar, an equals sign or an angle bracket inside the name does not start a new one.
function unquotedNameStart(s: string, dot: number, cut: number): number {
  let i = dot;
  while (i > cut && !'\\/\r\n'.includes(s.charAt(i - 1))) i--;
  return i;
}

// Every user file name, from its start to its extension. A name whose quote closes right after the extension keeps its quotes ('Song.flp'),
// an apostrophe inside it does not end it (O'Brien Song.flp, Rock 'n' Roll Mix.flp). Prose before an unquoted name goes too (over-redaction, never a leak).
function redactUserFileNames(s: string): string {
  let out = '';
  let cut = 0;
  for (const m of s.matchAll(FILE_EXT_RE)) {
    const dot = m.index;
    const end = dot + m[0].length;
    const closing = s.charAt(end);
    const quote = closing === '"' || (closing === "'" && !ALNUM_RE.test(s.charAt(end + 1))) ? closing : '';
    const open = quote === '' ? -1 : quoteOpenOf(s, dot, cut, quote);
    const start = open === -1 ? unquotedNameStart(s, dot, cut) : open + 1;
    out += `${s.slice(cut, start)}<file>`;
    cut = end;
  }
  return out + s.slice(cut);
}

// The one cleaning. A URL becomes `<url>` in free text; in a stack frame it becomes its path form (frameUrl), once: the output of frameUrl is not cleaned as a URL again.
function cleanText(raw: unknown, max: number, frame: boolean): string {
  if (typeof raw !== 'string') return '';
  let s = withoutControls(raw.slice(0, RAW_CAP));
  s = s.replace(/<!--|--!?>|```/g, ' ');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <token>');
  s = s.replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '<jwt>');
  s = frame
    ? s.replace(URL_RE, (_m, scheme: string, rest: string) => frameUrl(scheme, rest))
    : s.replace(URL_RE, '<url>');
  s = s.replace(PRIVATE_PATH_RE, '<path>');
  s = s.replace(EMAIL_RE, '<email>');
  s = s.replace(/(?<![A-Za-z0-9._%+-])@([A-Za-z0-9][A-Za-z0-9-]{0,38})/g, 'at $1');
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>');
  s = s.replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, '<ip>');
  s = redactUserFileNames(s);
  return capChars(s.replace(/\s+/g, ' ').trim(), max);
}

/** free text: the one cleaning of every field (URLs, query strings and hashes, tokens, e-mail addresses, @mentions, user and home paths, file names of the user, IP addresses, HTML comments and Markdown fences) */
export function sanitizeClientErrorText(raw: unknown, max: number): string {
  return cleanText(raw, max, false);
}

/** one stack frame: a URL becomes its last three path segments (or, for an extension, its scheme and file name), then the same cleaning; '' when nothing is left */
export function sanitizeClientErrorFrame(raw: unknown): string {
  return cleanText(raw, CLIENT_ERROR_LIMITS.frame, true);
}

/** the frames of a report: the first twelve, each one cleaned, the empty ones dropped */
export function sanitizeClientErrorFrames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, CLIENT_ERROR_LIMITS.frames)
    .map((f) => sanitizeClientErrorFrame(f))
    .filter((f) => f !== '');
}

/** the page path: no query, no hash, an absolute path, and not under an operating system's own root (a user's files live there) */
export function sanitizeClientErrorPagePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const p = (raw.split(/[?#]/)[0] ?? '').slice(0, RAW_CAP);
  if (!p.startsWith('/') || p.startsWith('//')) return null;
  if (
    /^\/(?:home|users|root|tmp|var|etc|private|mnt|media|opt|usr|srv|run|volumes|library|applications)(?=\/|$)/i.test(p)
  )
    return null;
  return sanitizeClientErrorText(p, CLIENT_ERROR_LIMITS.pagePath) || null;
}

const textOrNull = (raw: unknown, max: number): string | null => sanitizeClientErrorText(raw, max) || null;
const boolOrNull = (raw: unknown): boolean | null => (typeof raw === 'boolean' ? raw : null);

function engineStopOf(raw: unknown): ClientErrorEngineStop | null {
  if (!isRecord(raw)) return null;
  const lastEngine = textOrNull(raw.lastEngine, CLIENT_ERROR_LIMITS.lastEngine);
  const stopLine = sanitizeClientErrorText(raw.stopLine, CLIENT_ERROR_LIMITS.stopLine);
  const abortKind = textOrNull(raw.abortKind, CLIENT_ERROR_LIMITS.abortKind);
  if (lastEngine === null && stopLine === '' && abortKind === null) return null;
  const mem = raw.memoryBytes;
  const memoryBytes = typeof mem === 'number' && Number.isSafeInteger(mem) && mem >= 0 ? mem : null;
  return { lastEngine, stopLine, abortKind, memoryBytes };
}

function bundleOf(raw: unknown): ClientErrorBundle | null {
  if (!isRecord(raw)) return null;
  const version = textOrNull(raw.version, CLIENT_ERROR_LIMITS.bundleVersion);
  const sha = typeof raw.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(raw.sha) ? raw.sha.toLowerCase() : null;
  if (version === null && sha === null) return null;
  return { version, sha };
}

function browserOf(raw: unknown): ClientErrorBrowser | null {
  if (!isRecord(raw)) return null;
  const out: ClientErrorBrowser = {
    name: textOrNull(raw.name, CLIENT_ERROR_LIMITS.browserName),
    version: textOrNull(raw.version, CLIENT_ERROR_LIMITS.browserVersion),
    os: textOrNull(raw.os, CLIENT_ERROR_LIMITS.browserOs),
    arch: textOrNull(raw.arch, CLIENT_ERROR_LIMITS.browserArch),
    mobile: boolOrNull(raw.mobile),
  };
  return out.name === null && out.version === null && out.os === null && out.arch === null && out.mobile === null
    ? null
    : out;
}

const CAPABILITY_KEYS = [
  'crossOriginIsolated',
  'secureContext',
  'sharedArrayBuffer',
  'webgl2',
  'offscreenWebgl2',
  'opfs',
  'jspi',
  'wasmStreaming',
  'wasmExceptions',
  'worker',
  'offscreenCanvas',
] as const;

function capabilitiesOf(raw: unknown): ClientErrorCapabilities | null {
  if (!isRecord(raw)) return null;
  const out = {} as Record<(typeof CAPABILITY_KEYS)[number], boolean | null>;
  for (const k of CAPABILITY_KEYS) out[k] = boolOrNull(raw[k]);
  return CAPABILITY_KEYS.some((k) => out[k] !== null) ? (out as ClientErrorCapabilities) : null;
}

/**
 * The one sanitizer of the report: the Worker runs it on the parsed body (so a page that is not ours cannot send a URL or a user's name through), and the page runs it on its own report.
 * null when the report is not a version 1 report of a known kind with a message that is not empty after cleaning.
 */
export function sanitizeClientErrorPayload(raw: unknown): ClientErrorPayload | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  if (typeof raw.kind !== 'string' || !(CLIENT_ERROR_KINDS as readonly string[]).includes(raw.kind)) return null;
  const message = sanitizeClientErrorText(raw.message, CLIENT_ERROR_LIMITS.message);
  if (message === '') return null;
  const pageMs = raw.pageMs;
  return {
    v: 1,
    kind: raw.kind as ClientErrorKind,
    message,
    where: textOrNull(raw.where, CLIENT_ERROR_LIMITS.where),
    stage: textOrNull(raw.stage, CLIENT_ERROR_LIMITS.stage),
    stack: sanitizeClientErrorFrames(raw.stack),
    engineStop: engineStopOf(raw.engineStop),
    plugin: textOrNull(raw.plugin, CLIENT_ERROR_LIMITS.plugin),
    bundle: bundleOf(raw.bundle),
    browser: browserOf(raw.browser),
    capabilities: capabilitiesOf(raw.capabilities),
    pagePath: sanitizeClientErrorPagePath(raw.pagePath),
    pageMs:
      typeof pageMs === 'number' && Number.isInteger(pageMs) && pageMs >= 0 && pageMs <= CLIENT_ERROR_LIMITS.pageMs
        ? pageMs
        : null,
  };
}

export interface ClientErrorRequestFacts {
  method: string;
  contentType?: string | undefined;
  contentLength?: string | undefined;
  origin?: string | undefined;
  host?: string | undefined;
  secFetchSite?: string | undefined;
}
export type ClientErrorCheck =
  | { ok: true }
  | { ok: false; status: 403 | 405 | 413 | 415; body: string; allow?: string };

/** the checks that need only the headers: method, same origin, JSON, announced size (the same rules as the beacon's, shared/perf.ts) */
export function checkClientErrorRequest(f: ClientErrorRequestFacts): ClientErrorCheck {
  if (f.method !== 'POST')
    return { ok: false, status: 405, body: 'method not allowed: POST the error report\n', allow: 'POST' };
  if (f.secFetchSite !== undefined && f.secFetchSite !== 'same-origin' && f.secFetchSite !== 'none')
    return {
      ok: false,
      status: 403,
      body: 'the error report is accepted from the same origin only (Sec-Fetch-Site)\n',
    };
  if (f.origin !== undefined && f.secFetchSite === undefined) {
    let host = '';
    try {
      host = new URL(f.origin).host;
    } catch {
      /* Origin: null and the like */
    }
    if (host === '' || host !== f.host)
      return { ok: false, status: 403, body: 'the error report is accepted from the same origin only (Origin)\n' };
  }
  const type = (f.contentType ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json')
    return { ok: false, status: 415, body: 'unsupported media type: the error report is application/json\n' };
  if (f.contentLength !== undefined) {
    const n = Number(f.contentLength);
    if (!Number.isFinite(n) || n < 0) return { ok: false, status: 413, body: 'bad Content-Length\n' };
    if (n > CLIENT_ERROR_MAX_BODY)
      return { ok: false, status: 413, body: `the error report is at most ${CLIENT_ERROR_MAX_BODY} bytes\n` };
  }
  return { ok: true };
}

export type ClientErrorParse = { ok: true; value: ClientErrorPayload } | { ok: false; status: 400 | 413; body: string };

/** the body: at most 16 KB, UTF-8, one JSON object with v 1, a known kind and a message; everything else is cleaned (and a field that does not fit becomes null) */
export function parseClientErrorBody(bytes: Uint8Array): ClientErrorParse {
  if (bytes.length > CLIENT_ERROR_MAX_BODY)
    return { ok: false, status: 413, body: `the error report is at most ${CLIENT_ERROR_MAX_BODY} bytes\n` };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return { ok: false, status: 400, body: 'the error report is not valid UTF-8 JSON\n' };
  }
  if (!isRecord(json)) return { ok: false, status: 400, body: 'the error report is one JSON object\n' };
  const value = sanitizeClientErrorPayload(json);
  if (value === null)
    return {
      ok: false,
      status: 400,
      body: 'the error report needs v 1, a known kind and a message that is not empty after cleaning\n',
    };
  return { ok: true, value };
}
