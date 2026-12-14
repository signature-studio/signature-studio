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

test('shouldCountFailedResponse excludes ONLY /_wv2/ HTTP 502/503/504 and fails closed otherwise', () => {
  // Transient upstream 502/503/504 under /_wv2/<host>/... are excluded
  for (const status of [502, 503, 504]) {
    assert.equal(shouldCountFailedResponse({ url: WV2_CHUNK_URL, status }), false);
    assert.equal(shouldCountFailedResponse({ url: WV2_ENCODER_URL, status }), false);
    assert.equal(
      shouldCountFailedResponse({ url: '/_wv2/cdn.example.com/bundle.js', status }),
      false,
    );
  }

  // Non-error statuses never count
  for (const status of [200, 204, 304]) {
    assert.equal(shouldCountFailedResponse({ url: WV2_CHUNK_URL, status }), false);
    assert.equal(shouldCountFailedResponse({ url: 'http://127.0.0.1:37561/', status }), false);
  }

  // /_wv2/ 4xx, 500, and other 5xx MUST still fail closed
  for (const status of [400, 401, 403, 404, 429, 500, 501, 505]) {
    assert.equal(shouldCountFailedResponse({ url: WV2_CHUNK_URL, status }), true);
  }

  // Non-/_wv2/ paths, spoofs, traversal, and malformed URLs MUST still fail closed even for 502/503/504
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
        shouldCountFailedResponse({ url, status }),
        true,
        `expected ${status} on ${JSON.stringify(url)} to count as fatal`,
      );
    }
  }
});

test('shouldCountConsoleError excludes ONLY /_wv2/ transient 502/503/504 and TimeoutError: signal timed out', () => {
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

  // Chromium resource-load 502/503/504 console errors scoped to /_wv2/
  for (const text of [
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
    'Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
    'Failed to load resource: the server responded with a status of 504 (Gateway Timeout)',
    'Failed to load resource: the server responded with a status of 502 ()',
    'Failed to load resource: the server responded with a status of 503',
  ]) {
    assert.equal(shouldCountConsoleError({ text, url: WV2_ENCODER_URL }), false);
  }

  // Non-/_wv2/ URLs MUST fail closed even with TimeoutError: signal timed out or 502 resource text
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
      }),
      true,
      `expected 502 console.error on ${JSON.stringify(url)} to fail closed`,
    );
  }

  // /_wv2/ non-transient errors (4xx/500, CSP, JS runtime exceptions, generic errors) MUST fail closed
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
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway); TypeError: boom',
    'TimeoutError: custom timeout message',
    'AbortError: signal is aborted without reason',
    'unexpected fatal bundle error',
  ];
  for (const text of fatalWv2Messages) {
    assert.equal(
      shouldCountConsoleError({ text, url: WV2_CHUNK_URL }),
      true,
      `expected ${JSON.stringify(text)} on /_wv2/ to fail closed`,
    );
  }
});

test('attachDetectors isolates ignored /_wv2/ upstream errors into bounded non-fatal telemetry without crowding fatal details or masking pageerror', () => {
  const { page, emit } = makeMockPage();
  const det = attachDetectors(page);

  const emitConsole = (type, text, url) =>
    emit('console', { type: () => type, text: () => text, location: () => ({ url }) });
  const emitResponse = (status, url) => emit('response', { status: () => status, url: () => url });

  // Normal traffic and non-error console messages touch neither fatal nor ignored telemetry
  emitResponse(200, WV2_CHUNK_URL);
  emitResponse(304, 'http://127.0.0.1:37561/static/index.js');
  emitConsole('warning', 'error fetching 002 TimeoutError: signal timed out', WV2_CHUNK_URL);
  assert.equal(det.consoleErrors, 0);
  assert.equal(det.failedRequests, 0);
  assert.equal(det.ignoredUpstreamErrors, 0);
  assert.equal(det.ignoredUpstreamDetails.length, 0);

  // Flood 50 transient /_wv2/ console timeouts + 5 transient /_wv2/ HTTP 502/503/504 responses
  for (let i = 0; i < 50; i++) {
    emitConsole('error', `error fetching ${String(i).padStart(3, '0')} TimeoutError: signal timed out`, WV2_CHUNK_URL);
  }
  emitConsole(
    'error',
    'Failed to load resource: the server responded with a status of 502 (Bad Gateway)',
    WV2_ENCODER_URL,
  );
  emitResponse(502, WV2_ENCODER_URL);
  emitResponse(503, WV2_ENCODER_URL);
  emitResponse(504, WV2_ENCODER_URL);

  assert.equal(det.pageErrors, 0);
  assert.equal(det.consoleErrors, 0);
  assert.equal(det.failedRequests, 0);
  assert.equal(det.details.length, 0, 'ignored /_wv2/ upstream errors must not consume fatal details slots');
  assert.equal(det.ignoredUpstreamErrors, 54);
  assert.equal(det.ignoredUpstreamDetails.length, 40, 'ignoredUpstreamDetails must be capped at MAX_DETAILS (40)');
  assert.match(det.ignoredUpstreamDetails[0], /console\.error: error fetching 000 TimeoutError: signal timed out/);

  // Real fatal errors after the transient flood MUST still count and land in det.details
  emitConsole('error', 'error fetching 002 TimeoutError: signal timed out', 'http://127.0.0.1:37561/static/index.js');
  emitConsole('error', 'TypeError: broken chunk', WV2_CHUNK_URL);
  emitResponse(502, 'http://127.0.0.1:37561/assets/ss-Oz/app.wasm');
  emitResponse(500, WV2_ENCODER_URL);
  emitResponse(404, WV2_ENCODER_URL);
  // pageerror is NEVER ignored even when its text matches TimeoutError: signal timed out
  emit('pageerror', new Error('TimeoutError: signal timed out'));

  assert.equal(det.pageErrors, 1);
  assert.equal(det.consoleErrors, 2);
  assert.equal(det.failedRequests, 3);
  assert.equal(det.ignoredUpstreamErrors, 54);
  assert.equal(det.details.length, 6);
  assert.match(det.details[0], /console\.error: error fetching 002 TimeoutError: signal timed out \(at http:\/\/127\.0\.0\.1:37561\/static\/index\.js\)/);
  assert.match(det.details[1], /console\.error: TypeError: broken chunk/);
  assert.match(det.details[2], /HTTP 502: http:\/\/127\.0\.0\.1:37561\/assets\/ss-Oz\/app\.wasm/);
  assert.match(det.details[3], /HTTP 500:/);
  assert.match(det.details[4], /HTTP 404:/);
  assert.match(det.details[5], /pageerror: TimeoutError: signal timed out/);
});
