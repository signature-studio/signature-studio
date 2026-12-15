import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachDetectors,
  shouldCountConsoleError,
  shouldCountFailedResponse,
} from '../lib/detect.mjs';

const WV2_CHUNK_URL =
  'http://127.0.0.1:37561/_wv2/cdn.assets.cloud.image-line.com/_next/static/chunks/2idfnptj_xmxc.js';
const WV2_ENCODER_URL =
  'http://127.0.0.1:37561/_wv2/cdn.encoder.cloud.image-line.com/v1/catalog?page=2';

// Matches handleWv2Proxy() upstream passthrough headers (app/shared/net-proxy.ts:55,1863-1889):
// COEP + CORP always set; COOP always stripped via STRIP_WV2_RESP_HEADERS.
const UPSTREAM_PASSTHROUGH_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
});

// Matches proxy-owned relayError(502, ...) headers (app/shared/net-proxy.ts:146-159,1828):
// baseRelayHeaders() sets ISOLATION_HEADERS including Cross-Origin-Opener-Policy: same-origin.
const PROXY_RELAY_ERROR_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'content-type': 'text/plain; charset=utf-8',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
});

// Matches local delivery.mjs:87 / vite.config.ts:98-100 fallback 502 headers (no COEP/CORP).
const LOCAL_PROXY_FALLBACK_HEADERS = Object.freeze({
  'content-type': 'text/plain; charset=utf-8',
});

function makeMockPage() {
  const listeners = new Map();
  const page = {
    on(ev, fn) {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
    },
    off(ev, fn) {
      listeners.set(ev, (listeners.get(ev) ?? []).filter((f) => f !== fn));
    },
  };
  const emit = (ev, payload) => {
    for (const fn of [...(listeners.get(ev) ?? [])]) fn(payload);
  };
  return { page, emit };
}

test('shouldCountFailedResponse excludes ONLY verified /_wv2/ upstream passthrough 502/503/504 and fails closed on proxy-owned or local 502s', () => {
  // Verified third-party upstream passthrough 502/503/504 under /_wv2/<host>/... are excluded
  for (const status of [502, 503, 504]) {
    assert.equal(
      shouldCountFailedResponse({ url: WV2_CHUNK_URL, status, headers: UPSTREAM_PASSTHROUGH_HEADERS }),
      false,
    );
    assert.equal(
      shouldCountFailedResponse({ url: WV2_ENCODER_URL, status, headers: new Headers(UPSTREAM_PASSTHROUGH_HEADERS) }),
      false,
    );
    assert.equal(
      shouldCountFailedResponse({
        url: '/_wv2/cdn.example.com/bundle.js',
        status,
        headers: {
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      }),
      false,
    );
  }

  // Proxy-owned relayError(502) (carries COOP: same-origin), explicit proxy-error header, local proxy
  // fallback (missing COEP/CORP), and missing/empty headers MUST ALL fail closed!
  for (const status of [502, 503, 504]) {
    assert.equal(
      shouldCountFailedResponse({ url: WV2_ENCODER_URL, status, headers: PROXY_RELAY_ERROR_HEADERS }),
      true,
      `proxy-owned relayError(${status}) must remain fatal`,
    );
    assert.equal(
      shouldCountFailedResponse({
        url: WV2_ENCODER_URL,
        status,
        headers: { ...UPSTREAM_PASSTHROUGH_HEADERS, 'x-wv2-proxy-error': '1' },
      }),
      true,
      `explicit x-wv2-proxy-error (${status}) must remain fatal`,
    );
    assert.equal(
      shouldCountFailedResponse({ url: WV2_ENCODER_URL, status, headers: LOCAL_PROXY_FALLBACK_HEADERS }),
      true,
      `local dev/Access proxy fallback ${status} must remain fatal`,
    );
    assert.equal(
      shouldCountFailedResponse({ url: WV2_ENCODER_URL, status }),
      true,
      `headerless ${status} without upstream provenance must fail closed`,
    );
    assert.equal(
      shouldCountFailedResponse({ url: WV2_ENCODER_URL, status, headers: {} }),
      true,
      `empty-header ${status} without upstream provenance must fail closed`,
    );
  }

  // Non-error statuses never count
  for (const status of [200, 204, 304]) {
    assert.equal(shouldCountFailedResponse({ url: WV2_CHUNK_URL, status }), false);
    assert.equal(shouldCountFailedResponse({ url: 'http://127.0.0.1:37561/', status }), false);
  }

  // /_wv2/ 4xx, 500, and other 5xx MUST still fail closed even with upstream passthrough headers
  for (const status of [400, 401, 403, 404, 429, 500, 501, 505]) {
    assert.equal(
      shouldCountFailedResponse({ url: WV2_CHUNK_URL, status, headers: UPSTREAM_PASSTHROUGH_HEADERS }),
      true,
    );
  }

  // Non-/_wv2/ paths, spoofs, traversal, and malformed URLs MUST fail closed even with passthrough headers
  const nonWv2Urls = [
    'http://127.0.0.1:37561/assets/ss-Oz/app.wasm',
    'http://127.0.0.1:37561/static/index.js',
    'http://127.0.0.1:37561/_wv2-bridge.js',
    'http://127.0.0.1:37561/_net',
    'http://127.0.0.1:37561/__perf',
    'http://127.0.0.1:37561/',
    '',
    '-',
    'http://127.0.0.1:37561/assets/app.wasm?next=/_wv2/cdn.example.com/x.js',
    'http://127.0.0.1:37561/static/index.js#/_wv2/cdn.example.com/x.js',
    'http://127.0.0.1:37561/prefix/_wv2/cdn.example.com/x.js',
    'http://127.0.0.1:37561/_wv2/../assets/app.wasm',
    'http://127.0.0.1:37561/_wv2/%2e%2e/assets/app.wasm',
    'http://127.0.0.1:37561/_wv2',
    'http://127.0.0.1:37561/_wv2/',
    'http://127.0.0.1:37561/_wv2//cdn.example.com/x.js',
    'blob:http://127.0.0.1:37561/_wv2/cdn.example.com/x.js',
    'data:text/plain,/_wv2/cdn.example.com/x.js',
    '//evil.example/_wv2/cdn.example.com/x.js',
  ];
  for (const url of nonWv2Urls) {
    for (const status of [502, 503, 504]) {
      assert.equal(
        shouldCountFailedResponse({ url, status, headers: UPSTREAM_PASSTHROUGH_HEADERS }),
        true,
        `expected ${status} on ${JSON.stringify(url)} to count as fatal`,
      );
    }
  }
});

test('shouldCountConsoleError excludes ONLY anchored /_wv2/ TimeoutError: signal timed out and verified upstream 502/503/504 resource errors', () => {
  // Exact live PR #2101 failing console.error (smoke-dpr1 job 151945312720 & regression-dpr1 job 151945312735)
  assert.equal(
    shouldCountConsoleError({
      text: 'error fetching 002 TimeoutError: signal timed out',
      url: WV2_CHUNK_URL,
    }),
    false,
  );
  assert.equal(
    shouldCountConsoleError({
      text: 'TimeoutError: signal timed out',
      url: WV2_ENCODER_URL,
    }),
    false,
  );

  // Chromium resource-load 502/503/504 console errors are excluded ONLY when correlated with verified upstream passthrough
  for (const text of [
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
    'Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
    'Failed to load resource: the server responded with a status of 504 (Gateway Timeout)',
    'Failed to load resource: the server responded with a status of 502 ()',
    'Failed to load resource: the server responded with a status of 503',
  ]) {
    assert.equal(
      shouldCountConsoleError({ text, url: WV2_ENCODER_URL, verifiedUpstreamTransient: true }),
      false,
    );
    assert.equal(
      shouldCountConsoleError({ text, url: WV2_ENCODER_URL, verifiedUpstreamTransient: false }),
      true,
      `unverified resource error ${JSON.stringify(text)} must fail closed`,
    );
    assert.equal(
      shouldCountConsoleError({ text, url: WV2_ENCODER_URL }),
      true,
      `default (unverified) resource error ${JSON.stringify(text)} must fail closed`,
    );
  }

  // Non-/_wv2/ URLs MUST fail closed even with TimeoutError: signal timed out or verifiedUpstreamTransient: true
  const nonWv2Urls = [
    'http://127.0.0.1:37561/static/index.js',
    'http://127.0.0.1:37561/assets/ss-Oz/app.wasm',
    'http://127.0.0.1:37561/_wv2-bridge.js',
    'http://127.0.0.1:37561/_net',
    'http://127.0.0.1:37561/__perf',
    'http://127.0.0.1:37561/',
    '',
    'http://127.0.0.1:37561/static/index.js?ref=/_wv2/cdn.example.com/chunk.js',
    'http://127.0.0.1:37561/_wv2/../static/index.js',
  ];
  for (const url of nonWv2Urls) {
    assert.equal(
      shouldCountConsoleError({
        text: 'error fetching 002 TimeoutError: signal timed out',
        url,
      }),
      true,
      `expected TimeoutError on ${JSON.stringify(url)} to fail closed`,
    );
    assert.equal(
      shouldCountConsoleError({
        text: 'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
        url,
        verifiedUpstreamTransient: true,
      }),
      true,
      `expected 502 console.error on ${JSON.stringify(url)} to fail closed`,
    );
  }

  // /_wv2/ non-transient or unanchored errors MUST fail closed
  const fatalWv2Messages = [
    'Failed to load resource: the server responded with a status of 400 (Bad Request)',
    'Failed to load resource: the server responded with a status of 403 (Forbidden)',
    'Failed to load resource: the server responded with a status of 404 (Not Found)',
    'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
    'Failed to load resource: net::ERR_FAILED',
    'Refused to connect to https://example.invalid/ because it violates the following Content Security Policy directive',
    'TypeError: Cannot read properties of undefined (reading "tracks")',
    'ReferenceError: foo is not defined',
    'SyntaxError: Unexpected token <',
    'TypeError: wrapper around TimeoutError: signal timed out',
    'unexpected app crash while handling TimeoutError: signal timed out',
    'error fetching 002 TimeoutError: signal timed out; extra failure',
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway); TypeError: boom',
    'TimeoutError: custom timeout message',
    'AbortError: signal is aborted without reason',
    'unexpected fatal bundle error',
  ];
  for (const text of fatalWv2Messages) {
    assert.equal(
      shouldCountConsoleError({ text, url: WV2_CHUNK_URL, verifiedUpstreamTransient: true }),
      true,
      `expected ${JSON.stringify(text)} on /_wv2/ to fail closed`,
    );
  }
});

test('attachDetectors keeps proxy-owned relayError(502) fatal, correlates verified upstream 502/503/504, emits bounded CI trace, and never masks pageerror', () => {
  const { page, emit } = makeMockPage();
  const emitted = [];
  const det = attachDetectors(page, { onIgnoredUpstream: (line) => emitted.push(line) });

  const emitConsole = (type, text, url) =>
    emit('console', { type: () => type, text: () => text, location: () => ({ url }) });
  const emitResponse = (status, url, headers = UPSTREAM_PASSTHROUGH_HEADERS) =>
    emit('response', { status: () => status, url: () => url, headers: () => headers });

  // Normal traffic and non-error console messages touch neither fatal nor ignored telemetry
  emitResponse(200, WV2_CHUNK_URL);
  emitResponse(304, 'http://127.0.0.1:37561/static/index.js');
  emitConsole('warning', 'error fetching 002 TimeoutError: signal timed out', WV2_CHUNK_URL);
  assert.equal(det.consoleErrors, 0);
  assert.equal(det.failedRequests, 0);
  assert.equal(det.ignoredUpstreamErrors, 0);
  assert.equal(det.ignoredUpstreamDetails.length, 0);
  assert.equal(emitted.length, 0);

  // 1. Proxy-owned relayError(502) MUST fail closed on BOTH response AND console.error
  emitResponse(502, WV2_ENCODER_URL, PROXY_RELAY_ERROR_HEADERS);
  emitConsole(
    'error',
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
    WV2_ENCODER_URL,
  );
  assert.equal(det.failedRequests, 1, 'proxy-owned relayError(502) response must count');
  assert.equal(det.consoleErrors, 1, 'proxy-owned relayError(502) console.error must count');
  assert.equal(det.ignoredUpstreamErrors, 0);

  // 2. Local delivery/vite 502 fallback (missing COEP/CORP) MUST also fail closed on BOTH
  emitResponse(502, WV2_ENCODER_URL, LOCAL_PROXY_FALLBACK_HEADERS);
  emitConsole(
    'error',
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
    WV2_ENCODER_URL,
  );
  assert.equal(det.failedRequests, 2);
  assert.equal(det.consoleErrors, 2);
  assert.equal(det.ignoredUpstreamErrors, 0);

  // 3. Verified third-party upstream 502/503/504 passthrough + correlated console.error are excluded & logged
  emitResponse(502, WV2_ENCODER_URL, UPSTREAM_PASSTHROUGH_HEADERS);
  emitConsole(
    'error',
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
    WV2_ENCODER_URL,
  );
  emitResponse(503, WV2_ENCODER_URL, UPSTREAM_PASSTHROUGH_HEADERS);
  emitResponse(504, WV2_ENCODER_URL, UPSTREAM_PASSTHROUGH_HEADERS);
  assert.equal(det.failedRequests, 2);
  assert.equal(det.consoleErrors, 2);
  assert.equal(det.ignoredUpstreamErrors, 4);

  // 4. Subsequent proxy-owned relayError(502) on the SAME URL MUST fail closed (no stale credit leak!)
  emitResponse(502, WV2_ENCODER_URL, PROXY_RELAY_ERROR_HEADERS);
  emitConsole(
    'error',
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
    WV2_ENCODER_URL,
  );
  assert.equal(det.failedRequests, 3);
  assert.equal(det.consoleErrors, 3);
  assert.equal(det.ignoredUpstreamErrors, 4);

  // 5. Flood 50 transient /_wv2/ console timeouts: bounded telemetry + stderr trace without crowding fatal details
  for (let i = 0; i < 50; i++) {
    emitConsole('error', `error fetching ${String(i).padStart(3, '0')} TimeoutError: signal timed out`, WV2_CHUNK_URL);
  }
  assert.equal(det.consoleErrors, 3);
  assert.equal(det.ignoredUpstreamErrors, 54);
  assert.equal(det.ignoredUpstreamDetails.length, 40, 'ignoredUpstreamDetails must be capped at MAX_DETAILS (40)');
  assert.equal(emitted.length, 41, 'stderr trace emits 40 bounded lines + 1 overflow notice');
  assert.match(emitted[0], /^\[detect\] ignored transient \/_wv2\/ upstream error \(#1\): HTTP 502:/);
  assert.match(emitted[40], /omitted from stderr after 40 entries/);

  // 6. Real fatal errors after the transient flood MUST still count and land in det.details
  emitConsole('error', 'error fetching 002 TimeoutError: signal timed out', 'http://127.0.0.1:37561/static/index.js');
  emitConsole('error', 'TypeError: broken chunk', WV2_CHUNK_URL);
  emitResponse(502, 'http://127.0.0.1:37561/assets/ss-Oz/app.wasm', UPSTREAM_PASSTHROUGH_HEADERS);
  emitResponse(500, WV2_ENCODER_URL, UPSTREAM_PASSTHROUGH_HEADERS);
  emitResponse(404, WV2_ENCODER_URL, UPSTREAM_PASSTHROUGH_HEADERS);
  // pageerror is NEVER ignored even when its text matches TimeoutError: signal timed out
  emit('pageerror', new Error('TimeoutError: signal timed out'));

  assert.equal(det.pageErrors, 1);
  assert.equal(det.consoleErrors, 5);
  assert.equal(det.failedRequests, 6);
  assert.equal(det.details.length, 12);
  assert.match(det.details[det.details.length - 1], /pageerror: TimeoutError: signal timed out/);

  // 7. Default sink (when onIgnoredUpstream is omitted) writes directly to process.stderr so CI logs record exclusions
  const defaultMock = makeMockPage();
  const stderrLines = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk));
    return typeof rest[rest.length - 1] === 'function' ? (rest[rest.length - 1](), true) : true;
  };
  try {
    attachDetectors(defaultMock.page);
    defaultMock.emit('console', {
      type: () => 'error',
      text: () => 'error fetching 002 TimeoutError: signal timed out',
      location: () => ({ url: WV2_CHUNK_URL }),
    });
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(stderrLines.length, 1);
  assert.match(stderrLines[0], /^\[detect\] ignored transient \/_wv2\/ upstream error \(#1\): console\.error: error fetching 002 TimeoutError: signal timed out/);
});
