// The page's side of the error report (L-129, Phase 2): a failure of the page is turned into one flat version 1 report and sent to POST /api/client-error (the Worker forwards it to the bridge).
// Every report goes through the one sanitizer (shared/client-error.ts), on the page and again in the Worker. No option, no URL parameter, no build switch: it is always on (L-002).
// Storm protection: the same failure (same kind, message and top frame, numbers normalised) is sent once per page; at most CLIENT_ERROR_SESSION_MAX reports per page; at least CLIENT_ERROR_THROTTLE_MS between two,
// except the first engine trap and the first unexpected engine stop of the page: each of those always gets through (neither the limit nor the throttle applies to it). A report that fails (network, status, an exception of its own) is silent: it never throws and never reports itself.
import {
  CLIENT_ERROR_LIMITS,
  CLIENT_ERROR_MAX_BODY,
  CLIENT_ERROR_PATH,
  sanitizeClientErrorFrames,
  sanitizeClientErrorPayload,
  sanitizeClientErrorText,
  type ClientErrorBrowser,
  type ClientErrorBundle,
  type ClientErrorCapabilities,
  type ClientErrorEngineStop,
  type ClientErrorKind,
  type ClientErrorPayload,
} from '../../shared/client-error.ts';

export const CLIENT_ERROR_SESSION_MAX = 10;
export const CLIENT_ERROR_THROTTLE_MS = 2_000;
/** where an engine that stopped by itself is reported (main.ts sets it; priorityOf gives that report its own place) */
export const WHERE_ENGINE_STOP_UNEXPECTED = 'engine-stop-unexpected';

/** what the page knows when it reports (read at the moment of the report) */
export interface ClientErrorFacts {
  bundle: ClientErrorBundle | null;
  browser: ClientErrorBrowser | null;
  capabilities: ClientErrorCapabilities | null;
  pagePath: string;
  pageMs: number;
}

export interface ClientErrorInput {
  kind: ClientErrorKind;
  message: string;
  where?: string | null;
  stage?: string | null;
  /** the stack text of the error, as the page has it (multi-line; only its frames are kept) */
  stack?: string | null;
  /** used when the stack has no frame: "file:line:col" of an uncaught error */
  location?: string | null;
  engineStop?: ClientErrorEngineStop | null;
  plugin?: string | null;
}

/** the frames of a stack text: the lines that name a place (V8 "at ..." lines and the Gecko / WebKit "name@url:line:col" lines) */
export function stackFrames(stack: string | null | undefined, location?: string | null): string[] {
  const frames = (stack ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && (/^at\s/.test(l) || /:\d+(?::\d+)?\)?$/.test(l)));
  if (frames.length === 0 && location) return [location];
  return frames;
}

/** the key of "the same failure": the kind, the message and the top frame, with numbers, addresses, identifiers and times made into one word */
export function stormKey(kind: ClientErrorKind, message: string, topFrame: string): string {
  const norm = (s: string): string =>
    s
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '#')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '#')
      .replace(/\b0x[0-9a-f]+\b/gi, '#')
      .replace(/\b[0-9a-f]{8,}\b/gi, '#')
      .replace(/:\d+(?::\d+)?/g, ':#')
      .replace(/\d+/g, '#');
  return `${kind}|${norm(message)}|${norm(topFrame)}`;
}

export interface ClientErrorDeps {
  facts(): ClientErrorFacts;
  post(body: string): Promise<void>;
  now(): number;
}

// The report is one POST, so it is sent as a JSON text: the stack goes first when the body would be too large for the limit (the limit counts bytes, not characters)
const byteLength = (s: string): number => new TextEncoder().encode(s).byteLength;
function bodyOf(payload: ClientErrorPayload): string | null {
  const text = JSON.stringify(payload);
  if (byteLength(text) <= CLIENT_ERROR_MAX_BODY) return text;
  const slim = JSON.stringify({ ...payload, stack: [] });
  return byteLength(slim) <= CLIENT_ERROR_MAX_BODY ? slim : null;
}

/** the page's own asks for the engine to end: its stop (app.stop), its exit request (app.exitRequest), and the page being left (pagehide) */
export interface PageEndAsks {
  endRequested: boolean;
  exitRequested: boolean;
  pageLeft: boolean;
}

/** an engine that stopped by itself: it ended as 'stopped' and the page asked for no end (the exit request ends the engine as 'stopped' too, after its frame) */
export function isUnexpectedEngineStop(reason: 'finished' | 'stopped' | 'trap', asks: PageEndAsks): boolean {
  return reason === 'stopped' && !asks.endRequested && !asks.exitRequested && !asks.pageLeft;
}

/** the two reports that always get through, once per page: an engine trap, and an engine that stopped by itself */
function priorityOf(input: ClientErrorInput): 'trap' | 'stop' | null {
  if (input.kind === 'engine-trap') return 'trap';
  if (input.where === WHERE_ENGINE_STOP_UNEXPECTED) return 'stop';
  return null;
}

export class ClientErrorReporter {
  private readonly seen = new Set<string>();
  private readonly priorityDone = new Set<'trap' | 'stop'>();
  private readonly deps: ClientErrorDeps;
  private sent = 0;
  private lastSentAt = Number.NEGATIVE_INFINITY;

  constructor(deps: ClientErrorDeps) {
    this.deps = deps;
  }

  /** true: a report was started (it may still fail, silently); false: it was not sent (the same failure already, the session's limit, the throttle, or something failed in the page) */
  report(input: ClientErrorInput): boolean {
    try {
      const message = sanitizeClientErrorText(input.message, CLIENT_ERROR_LIMITS.message);
      if (message === '') return false;
      const topFrame = sanitizeClientErrorFrames(stackFrames(input.stack, input.location))[0] ?? '';
      const key = stormKey(input.kind, message, topFrame);
      if (this.seen.has(key)) return false;
      const priority = priorityOf(input);
      const now = this.deps.now();
      if (priority === null || this.priorityDone.has(priority)) {
        if (this.sent >= CLIENT_ERROR_SESSION_MAX) return false;
        if (now - this.lastSentAt < CLIENT_ERROR_THROTTLE_MS) return false;
      }
      // the page facts are read only for a report that is going out (the capability probe is not cheap)
      const f = this.deps.facts();
      const payload = sanitizeClientErrorPayload({
        v: 1,
        kind: input.kind,
        message: input.message,
        where: input.where ?? null,
        stage: input.stage ?? null,
        stack: stackFrames(input.stack, input.location),
        engineStop: input.engineStop ?? null,
        plugin: input.plugin ?? null,
        bundle: f.bundle,
        browser: f.browser,
        capabilities: f.capabilities,
        pagePath: f.pagePath,
        pageMs: Math.floor(f.pageMs),
      });
      if (payload === null) return false;
      const body = bodyOf(payload);
      if (body === null) return false;
      this.seen.add(key);
      this.sent++;
      this.lastSentAt = now;
      if (priority !== null) this.priorityDone.add(priority);
      this.deps.post(body).catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  }
}

/** POST /api/client-error: same origin, JSON, keepalive (the report goes out while the page is being left). The answer is not read. */
export async function postClientError(body: string): Promise<void> {
  await fetch(CLIENT_ERROR_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    credentials: 'same-origin',
    cache: 'no-store',
    keepalive: true,
  });
}

const describe = (v: unknown): string => {
  if (typeof v === 'string') return v;
  const m = (v as { message?: unknown } | null | undefined)?.message;
  if (typeof m === 'string') return m;
  if (v === undefined || v === null) return '';
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
};

/** the page's own uncaught errors and unhandled rejections (the two triggers of the failure beacon that carry a stack) */
export function installPageErrorReports(
  target: { addEventListener(type: string, fn: (ev: Event) => void): void },
  reporter: ClientErrorReporter,
): void {
  target.addEventListener('error', (ev) => {
    const e = ev as ErrorEvent;
    const message = e.message || describe(e.error) || 'an uncaught error of the page';
    reporter.report({
      kind: 'page-error',
      message,
      stack: typeof e.error?.stack === 'string' ? e.error.stack : null,
      location: e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : null,
    });
  });
  target.addEventListener('unhandledrejection', (ev) => {
    const reason = (ev as PromiseRejectionEvent).reason as { stack?: unknown } | undefined;
    reporter.report({
      kind: 'unhandled-rejection',
      message: describe(reason) || 'an unhandled promise rejection of the page',
      stack: typeof reason?.stack === 'string' ? reason.stack : null,
    });
  });
}
