// The detections of one scenario, all counted over the whole run of the scenario:
//   pageErrors / consoleErrors: the page's uncaught errors and console.error messages (the page's own console; the engine's Worker logs into the engine log).
//   failedRequests: requests that failed (requestfailed) and responses of 4xx or 5xx.
//   stuckToasts: a live region (role=status, role=alert, aria-live) that is visible with text for more than 10 s without a change (#taskbar is exempt while a window is minimized).
//   engineStops: the engine reported exited or error. engineStuckRunning: the engine stayed in `running` for more than 90 s.
//   permissionChanges: a clipboard permission whose state changed during an action that must not change it (the scenario says which).
import { BOOT_SCHED_LINE_MAX_CHARS, BOOT_SCHED_LOG_LINES, createBootSchedBuffer } from './plan.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_DETAILS = 40;

/**
 * Returns true if a Playwright `requestfailed` event should count toward `failedRequests`.
 * Intentional `page.reload()` / navigation aborts background lazy `/assets/`, `/_wv2/` prefetches, and `/__perf` beacons with `net::ERR_ABORTED`,
 * and during an active `page.reload()` (`duringReload: true`) also aborts in-flight `/_net` requests with `net::ERR_ABORTED`.
 * Outside an intentional reload, `/_net` aborts still count; HTTP 4xx/5xx responses and non-abort network/CSP errors always fail.
 */
export function shouldCountRequestFailed({ url = '', errorText = '', duringReload = false } = {}) {
  if (errorText === 'net::ERR_ABORTED') {
    if (/(\/(assets|_wv2)\/|\/__perf(\?|$))/.test(String(url))) return false;
    if (duringReload && /\/_net(\/|\?|$)/.test(String(url))) return false;
  }
  return true;
}

const WV2_PREFIX = '/_wv2/';
const TRANSIENT_UPSTREAM_STATUSES = new Set([502, 503, 504]);
const MAX_UPSTREAM_CREDITS = 256;
const WV2_HOST_SEGMENT_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const WV2_TRANSIENT_HTTP_CONSOLE_RE =
  /^Failed to load resource:[^0-9\r\n]*\bstatus of (502|503|504)(?: \([^)\r\n]*\))?$/;
const WV2_TRANSIENT_TIMEOUT_CONSOLE_RE =
  /^(?:error fetching [A-Za-z0-9_./:-]+ )?TimeoutError: signal timed out$/;
const WV2_TRANSIENT_HTML_JSON_CONSOLE_RE =
  /^error fetching [A-Za-z0-9_./:-]+ SyntaxError: Unexpected token '<', (?:\.\.\.)?"\s*<[\s\S]{0,32}"(?:\.\.\.)? is not valid JSON(?:\r?\n[ \t]+at (?!.*\bSyntaxError\b)(?:[^\r\n;()]+\([^)\r\n]+\)|(?:async )?[^\s\r\n;()]+:\d+:\d+))*$/;
const NON_SYNTAX_JS_RUNTIME_OR_CSP_CONSOLE_RE =
  /\b(?:TypeError|ReferenceError|RangeError|EvalError|URIError)\b|Content Security Policy/i;
const JS_RUNTIME_OR_CSP_CONSOLE_RE =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError)\b|Content Security Policy/i;

function isWv2ProxyUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return false;
  try {
    const parsed = raw.startsWith('/') && !raw.startsWith('//')
      ? new URL(raw, 'http://localhost')
      : new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.pathname.startsWith(WV2_PREFIX)) return false;
    const rest = parsed.pathname.slice(WV2_PREFIX.length);
    const slash = rest.indexOf('/');
    const host = slash < 0 ? rest : rest.slice(0, slash);
    return WV2_HOST_SEGMENT_RE.test(host) && !host.includes('..');
  } catch {
    return false;
  }
}

function getHeaderValue(headers, lowerName) {
  if (!headers || typeof headers !== 'object') return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(lowerName) ?? '').trim().toLowerCase();
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerName) return String(v ?? '').trim().toLowerCase();
  }
  return '';
}

/**
 * Distinguishes genuine third-party upstream responses relayed by `handleWv2Proxy()` from
 * proxy-owned `relayError()` responses and local server/Access proxy 502 fallbacks:
 *   - `handleWv2Proxy()` upstream passthrough (`app/shared/net-proxy.ts`) ALWAYS sets
 *     `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy: same-origin`,
 *     while stripping `Cross-Origin-Opener-Policy` (`STRIP_WV2_RESP_HEADERS`).
 *   - Proxy-owned `relayError()` (`baseRelayHeaders()` -> `ISOLATION_HEADERS`) ALWAYS sets
 *     `Cross-Origin-Opener-Policy: same-origin` (and fails closed).
 *   - Local dev/Access proxy 502 fallbacks (`vite.config.ts`, `delivery.mjs`) omit COEP/CORP
 *     (and fail closed).
 */
function isUpstreamWv2PassthroughHeaders(headers) {
  if (!headers || typeof headers !== 'object') return false;
  if (getHeaderValue(headers, 'cross-origin-opener-policy')) return false;
  if (getHeaderValue(headers, 'x-wv2-proxy-error')) return false;
  return (
    getHeaderValue(headers, 'cross-origin-embedder-policy') === 'require-corp' &&
    getHeaderValue(headers, 'cross-origin-resource-policy') === 'same-origin'
  );
}

/**
 * Returns true if an HTTP response should count toward `failedRequests`.
 * Fails closed for all `status >= 400` responses EXCEPT verified third-party upstream
 * gateway errors (HTTP 502/503/504) relayed through `/_wv2/<host>/...` (proven via
 * upstream passthrough headers: COEP `require-corp`, CORP `same-origin`, no COOP).
 * Proxy-owned `relayError(502)` responses, local proxy 502 fallbacks, headerless responses,
 * non-`/_wv2/` 4xx/5xx responses, and `/_wv2/` 4xx/500/other-5xx responses ALWAYS fail closed.
 */
export function shouldCountFailedResponse({ url = '', status = 0, headers = null } = {}) {
  const code = Number(status);
  if (!Number.isFinite(code) || code < 400) return false;
  if (
    TRANSIENT_UPSTREAM_STATUSES.has(code) &&
    isWv2ProxyUrl(url) &&
    isUpstreamWv2PassthroughHeaders(headers)
  ) {
    return false;
  }
  return true;
}

/**
 * Returns true if a page `console.error` event should count toward `consoleErrors`.
 * Excludes ONLY:
 *   - Anchored third-party `/_wv2/<host>/...` chunk `TimeoutError: signal timed out` logs
 *     (`TimeoutError: signal timed out` or `error fetching <token> TimeoutError: signal timed out`)
 *   - Chromium `Failed to load resource: ... status of (502|503|504)` messages strictly on
 *     `/_wv2/<host>/...` when correlated with a verified upstream passthrough response
 *     (`verifiedUpstreamTransient: true`, never proxy-owned `relayError(502)`)
 *   - Anchored third-party `/_wv2/<host>/...` chunk HTML-body `JSON.parse` failures
 *     (`error fetching <token> SyntaxError: Unexpected token '<', "<..."... is not valid JSON`
 *     with optional V8 stack frames) when correlated 1-for-1 with an immediately preceding verified
 *     upstream `/_wv2/` 502/503/504 non-JSON passthrough response (`verifiedUpstreamGateway: true`)
 * All non-`/_wv2/` URLs, empty URLs, `/_wv2-bridge.js`, query/fragment spoofs, unverified 502/503/504
 * console errors, `/_wv2/` 4xx/500, CSP violations, and uncorrelated JS runtime exceptions ALWAYS fail closed.
 */
function classifyIgnoredWv2ConsoleError({
  text = '',
  url = '',
  verifiedUpstreamTransient = false,
  verifiedUpstreamGateway = false,
} = {}) {
  if (!isWv2ProxyUrl(url)) return null;
  const msg = String(text ?? '').trim();
  if (verifiedUpstreamGateway && isTransientHtmlJsonConsoleMessage(msg)) return 'html-json';
  if (JS_RUNTIME_OR_CSP_CONSOLE_RE.test(msg)) return null;
  if (WV2_TRANSIENT_TIMEOUT_CONSOLE_RE.test(msg)) return 'timeout';
  if (verifiedUpstreamTransient && WV2_TRANSIENT_HTTP_CONSOLE_RE.test(msg)) return 'http';
  return null;
}

export function shouldCountConsoleError({
  text = '',
  url = '',
  verifiedUpstreamTransient = false,
  verifiedUpstreamGateway = false,
} = {}) {
  return (
    classifyIgnoredWv2ConsoleError({
      text,
      url,
      verifiedUpstreamTransient,
      verifiedUpstreamGateway,
    }) === null
  );
}

function matchTransientHttpConsoleStatus(text) {
  const m = WV2_TRANSIENT_HTTP_CONSOLE_RE.exec(String(text ?? '').trim());
  return m ? Number(m[1]) : null;
}

function isTransientHtmlJsonConsoleMessage(text) {
  const msg = String(text ?? '').trim();
  return !NON_SYNTAX_JS_RUNTIME_OR_CSP_CONSOLE_RE.test(msg) && WV2_TRANSIENT_HTML_JSON_CONSOLE_RE.test(msg);
}

/** page events: attached when the page is made, read at the end */
export function attachDetectors(page, { onIgnoredUpstream } = {}) {
  const d = {
    pageErrors: 0,
    consoleErrors: 0,
    failedRequests: 0,
    details: [],
    ignoredUpstreamErrors: 0,
    ignoredUpstreamDetails: [],
  };
  const activeNet = new Set();
  const reloadExpectedAborts = new Set();
  const verifiedUpstreamCredits = new Map();
  let verifiedUpstreamGatewayCredits = 0;
  let awaitingCommit = 0;
  const isNetRequest = (r) => /\/_net(\/|\?|$)/.test(String(r?.url?.() ?? ''));
  page.on('request', (r) => {
    if (!isNetRequest(r)) return;
    activeNet.add(r);
    if (awaitingCommit > 0) reloadExpectedAborts.add(r);
  });
  page.on('requestfinished', (r) => {
    activeNet.delete(r);
    reloadExpectedAborts.delete(r);
  });
  const origReload = typeof page.reload === 'function' ? page.reload.bind(page) : null;
  // Track exact /_net requests in flight before main-frame navigation commit so only
  // Chromium's unavoidable previous-document navigation teardown aborts during page.reload()
  // are ignored (even if CDP delivers requestfailed after reload() settles). Never widen this
  // exemption: new-document /_net aborts during load, non-reload aborts, and non-abort errors must still fail.
  if (origReload) {
    page.reload = async (...args) => {
      for (const r of activeNet) reloadExpectedAborts.add(r);
      awaitingCommit += 1;
      let committed = false;
      const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
      const onNav = (frame) => {
        if (committed || (mainFrame && frame && frame !== mainFrame)) return;
        committed = true;
        awaitingCommit -= 1;
        verifiedUpstreamGatewayCredits = 0;
      };
      page.on('framenavigated', onNav);
      try {
        return await origReload(...args);
      } finally {
        if (typeof page.off === 'function') page.off('framenavigated', onNav);
        else if (typeof page.removeListener === 'function') page.removeListener('framenavigated', onNav);
        if (!committed) awaitingCommit -= 1;
      }
    };
  }
  const note = (s) => { if (d.details.length < MAX_DETAILS) d.details.push(s.slice(0, 300)); };
  const emitIgnored =
    typeof onIgnoredUpstream === 'function'
      ? onIgnoredUpstream
      : (line) => { process.stderr.write(`${line}\n`); };
  const noteIgnoredUpstream = (s) => {
    d.ignoredUpstreamErrors++;
    const clipped = s.slice(0, 300);
    if (d.ignoredUpstreamDetails.length < MAX_DETAILS) {
      d.ignoredUpstreamDetails.push(clipped);
      emitIgnored(`[detect] ignored transient /_wv2/ upstream error (#${d.ignoredUpstreamErrors}): ${clipped}`);
    } else if (d.ignoredUpstreamErrors === MAX_DETAILS + 1) {
      emitIgnored(`[detect] additional transient /_wv2/ upstream errors omitted from stderr after ${MAX_DETAILS} entries`);
    }
  };
  page.on('pageerror', (e) => {
    verifiedUpstreamGatewayCredits = 0;
    d.pageErrors++;
    note(`pageerror: ${String(e?.message ?? e)}`);
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = String(m.text?.() ?? '');
    const url = String(m.location?.()?.url ?? '');
    const entry = `console.error: ${text} (at ${url || '-'})`;
    const httpStatus = matchTransientHttpConsoleStatus(text);
    const creditKey = httpStatus !== null ? `${httpStatus}:${url}` : null;
    const verifiedUpstreamTransient = creditKey !== null && (verifiedUpstreamCredits.get(creditKey) ?? 0) > 0;
    const ignoredKind = classifyIgnoredWv2ConsoleError({
      text,
      url,
      verifiedUpstreamTransient,
      verifiedUpstreamGateway: verifiedUpstreamGatewayCredits > 0,
    });
    if (ignoredKind === 'http' && creditKey !== null) {
      const left = (verifiedUpstreamCredits.get(creditKey) ?? 1) - 1;
      if (left <= 0) verifiedUpstreamCredits.delete(creditKey);
      else verifiedUpstreamCredits.set(creditKey, left);
      noteIgnoredUpstream(entry);
      return;
    }
    if (ignoredKind === 'html-json') {
      verifiedUpstreamGatewayCredits = Math.max(0, verifiedUpstreamGatewayCredits - 1);
      noteIgnoredUpstream(entry);
      return;
    }
    verifiedUpstreamGatewayCredits = 0;
    if (ignoredKind === 'timeout') {
      noteIgnoredUpstream(entry);
      return;
    }
    d.consoleErrors++;
    note(entry);
  });
  page.on('requestfailed', (r) => {
    activeNet.delete(r);
    const duringReload = reloadExpectedAborts.delete(r);
    const errorText = r.failure()?.errorText ?? '';
    if (!shouldCountRequestFailed({ url: r.url(), errorText, duringReload })) return;
    d.failedRequests++;
    note(`requestfailed: ${r.method()} ${r.url()} ${errorText}`);
  });
  page.on('response', (r) => {
    const status = r.status();
    const url = String(r.url?.() ?? '');
    if (!(status >= 400)) {
      if (isWv2ProxyUrl(url)) verifiedUpstreamGatewayCredits = 0;
      return;
    }
    const headers = typeof r.headers === 'function' ? r.headers() : r.headers;
    const entry = `HTTP ${status}: ${url}`;
    const creditKey = `${status}:${url}`;
    if (!shouldCountFailedResponse({ url, status, headers })) {
      if (verifiedUpstreamCredits.size >= MAX_UPSTREAM_CREDITS && !verifiedUpstreamCredits.has(creditKey)) {
        const oldestKey = verifiedUpstreamCredits.keys().next().value;
        if (oldestKey !== undefined) verifiedUpstreamCredits.delete(oldestKey);
      }
      verifiedUpstreamCredits.set(creditKey, (verifiedUpstreamCredits.get(creditKey) ?? 0) + 1);
      if (/\bjson\b/i.test(getHeaderValue(headers, 'content-type'))) {
        verifiedUpstreamGatewayCredits = 0;
      } else if (verifiedUpstreamGatewayCredits < MAX_UPSTREAM_CREDITS) {
        verifiedUpstreamGatewayCredits += 1;
      }
      noteIgnoredUpstream(entry);
      return;
    }
    verifiedUpstreamCredits.delete(creditKey);
    if (isWv2ProxyUrl(url)) verifiedUpstreamGatewayCredits = 0;
    d.failedRequests++;
    note(entry);
  });
  return d;
}

const TOAST_WATCH = `(() => {
  const EXEMPT = ['taskbar'];
  const LIMIT = 10000;
  const since = new Map();
  const stuck = new Set();
  const ids = [];
  const info = [];
  const visible = (el) => {
    if (el.hidden) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  window.__e2eToast = { stuck: 0, ids: [], info: [], visible: 0, ids_visible: [] };
  setInterval(() => {
    const now = performance.now();
    const alive = new Set();
    let shown = 0;
    const shownIds = [];
    for (const el of document.querySelectorAll('[role="status"],[role="alert"],[aria-live]')) {
      if (EXEMPT.includes(el.id)) continue;
      const text = el.textContent.trim();
      if (!text || !visible(el)) continue;
      shown++;
      shownIds.push(el.id || el.getAttribute('role'));
      alive.add(el);
      const s = since.get(el);
      if (!s || s.text !== text) since.set(el, { text, t0: now });
      else if (now - s.t0 > LIMIT && !stuck.has(el)) {
        stuck.add(el);
        ids.push(el.id || el.getAttribute('role') || el.tagName);
        info.push({ id: el.id || null, role: el.getAttribute('role'), tag: el.tagName, dataError: el.dataset.error ?? null, text: text.slice(0, 160), textFirstSeenAtMs: Math.round(s.t0), markedAtMs: Math.round(now) });
      }
    }
    for (const el of [...since.keys()]) if (!alive.has(el)) since.delete(el);
    window.__e2eToast.stuck = stuck.size;
    window.__e2eToast.ids = ids.slice(0, 20);
    window.__e2eToast.info = info.slice(0, 20);
    window.__e2eToast.visible = shown;
    window.__e2eToast.ids_visible = shownIds.slice(0, 20);
  }, 250);
  return true;
})()`;

/** the live-region watch of the page (installed once the document exists) */
export async function installToastWatch(page) {
  await page.waitForFunction(() => !!document.body, null, { timeout: 30000 });
  await page.evaluate(TOAST_WATCH);
}

export const toastState = (page) => page.evaluate(() => (window.__e2eToast ? { ...window.__e2eToast } : { stuck: 0, ids: [], info: [], visible: 0, ids_visible: [] }));

const CLIP_COUNT = `(() => { const c = navigator.clipboard; window.__e2eClip = { read: 0, readText: 0 }; for (const k of ['read', 'readText']) { const f = c[k].bind(c); c[k] = (...a) => { window.__e2eClip[k]++; return f(...a); }; } return true; })()`;
export async function countClipboardReads(page) { await page.evaluate(CLIP_COUNT); }
export const clipboardReads = (page) => page.evaluate(() => (window.__e2eClip ? { ...window.__e2eClip } : { read: 0, readText: 0 }));

export const permissionStates = (page) => page.evaluate(() => Promise.all(['clipboard-read', 'clipboard-write'].map((n) => navigator.permissions.query({ name: n }).then((p) => p.state, () => 'unknown'))).then(([read, write]) => ({ read, write })));

/**
 * Records the page-scoped audio `engineLateWriteLost` baseline once the engine reaches `engine-idle`
 * (allowing 1500 ms after first idle for the trailing 1 Hz aud2-worker telemetry report from cold boot to flush,
 * matching page-audio.ts `underrunQuantaSinceFirstIdle`). Resets automatically on `page.reload()`.
 */
const SYNC_FIRST_IDLE_AUDIO = `(() => {
  if (window.__e2eFirstIdleFrozen) return;
  const a = window.__app;
  if (!a || !a.audio) return;
  const lost = a.audio.detail()?.engineLateWriteLost;
  if (typeof lost !== 'number') return;
  const now = performance.now();
  if (typeof window.__e2eFirstIdleAt !== 'number') {
    window.__e2eFirstIdleAt = now;
    window.__e2eFirstIdleLateLost = lost;
  } else if (now - window.__e2eFirstIdleAt < 1500) {
    if (lost > (window.__e2eFirstIdleLateLost ?? 0)) window.__e2eFirstIdleLateLost = lost;
  } else {
    window.__e2eFirstIdleFrozen = true;
  }
})()`;

const BOOT_SCHED_SNAPSHOT = `(() => {
  const a = window.__app;
  if (!a || typeof a.engineLog !== 'function') return null;
  const log = a.engineLog();
  if (!Array.isArray(log)) return null;
  const lines = [];
  for (const l of log) {
    if (typeof l === 'string' && l.includes('boot-sched:')) {
      lines.push(l.length > ${BOOT_SCHED_LINE_MAX_CHARS} ? l.slice(0, ${BOOT_SCHED_LINE_MAX_CHARS}) : l);
      if (lines.length > ${BOOT_SCHED_LOG_LINES}) lines.shift();
    }
  }
  return { t: performance.timeOrigin, lines };
})()`;

/** the engine's state, watched every 250 ms: the stops, and the time the state has been `running` (the longest run of it) */
export function watchEngine(guest, { pollMs = 250, now: nowFn = () => Date.now() } = {}) {
  const bootSched = createBootSchedBuffer();
  const w = { stops: 0, stopReason: null, exit: null, runningMs: 0, stuckRunning: false, last: null, error: null, bootSched };
  let runStart = null;
  let stuckSnapDone = false;
  let busy = false;
  const captureBootSched = async () => {
    const snap = await guest.ev(BOOT_SCHED_SNAPSHOT).catch(() => null);
    if (snap && Array.isArray(snap.lines) && snap.lines.length > 0) {
      bootSched.recordSnapshot(snap.t ?? null, snap.lines);
    }
  };
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const s = await guest.state();
      const now = nowFn();
      if (s && s.state === 'running') {
        if (runStart === null) runStart = now;
        const ms = now - runStart;
        if (ms > w.runningMs) w.runningMs = ms;
        // this runner has no GPU and the 4K start is slow (DPR 2.86: 24 s to the first idle); a start that never ends is the boot check's (boot-bundle.mjs, tools/boot-hang)
        if (ms > 90000) {
          w.stuckRunning = true;
          if (!stuckSnapDone) {
            stuckSnapDone = true;
            await captureBootSched();
          }
        }
      } else {
        if (stuckSnapDone) {
          stuckSnapDone = false;
          await captureBootSched();
        }
        runStart = null;
      }
      if (s && s.state === 'engine-idle') {
        await guest.ev(SYNC_FIRST_IDLE_AUDIO).catch(() => {});
      }
      if (s && (s.state === 'exited' || s.state === 'error') && (w.last === null || w.last.state !== s.state)) {
        w.stops++;
        w.stopReason = s.exit ? `${s.exit.reason} code ${s.exit.code}: ${s.exit.message}` : (s.error ?? s.state);
        // kept at the transition: the engine may be started again before its stop report is read
        w.exit = s.exit && s.exit.reason ? { reason: s.exit.reason, code: s.exit.code, message: s.exit.message ?? '' } : null;
      }
      w.last = s;
    } catch (e) {
      w.error = String(e?.message ?? e).slice(0, 200);
    }
    busy = false;
  }, pollMs);
  return {
    w,
    resetBootSched: () => {
      bootSched.clear();
      stuckSnapDone = false;
    },
    stop: async () => { clearInterval(timer); for (let i = 0; i < 40 && busy; i++) await sleep(50); return w; },
  };
}
