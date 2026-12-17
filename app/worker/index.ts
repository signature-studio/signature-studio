// Cloudflare Worker of the private Signature Studio web app.
//   /assets/*   large assets (engine wasm, packs, manifests) from the R2 bucket bound as ASSETS_BUCKET: single byte Range, ETag / If-None-Match, stored Content-Encoding.
//   everything else   the built app (HTML / JS / CSS) from the Static Assets binding ASSETS (run_worker_first, so this code sees every request).
// Every response carries COOP / COEP / CORP and X-Robots-Tag. Cloudflare Access is configured at the edge; checkAccess() is the second layer (see access.ts).
import { checkAccess } from './access.ts';
import { validAssetKey } from '../shared/asset-key.ts';
import {
  CSP,
  ISOLATION_HEADERS,
  PRIVACY_HEADERS,
  acceptsCoding,
  cacheControlFor,
  isGenericBinaryType,
  mimeFor,
} from '../shared/headers.ts';
import { ifNoneMatchHit, ifRangeAllows, parseRange } from '../shared/range.ts';
import {
  PERF_MAX_BODY,
  PERF_PATH,
  PERF_STORED_HEADER,
  PERF_SUMMARY_PATH,
  checkPerfRequest,
  parsePerfBody,
} from '../shared/perf.ts';
import {
  CLIENT_ERROR_FORWARDED_HEADER,
  CLIENT_ERROR_MAX_BODY,
  CLIENT_ERROR_PATH,
  checkClientErrorRequest,
  parseClientErrorBody,
  type ClientErrorBridgeBinding,
} from '../shared/client-error.ts';
import { storeBeacon } from './perf-store.ts';
import { perfSummary } from './perf-summary.ts';
import {
  MAX_MANIFEST_BYTES,
  brokenManifestBody,
  inflatedTooBigDetail,
  isDefaultManifestKey,
  judgeManifestBytes,
  notDeployedBody,
  uninspectableCodingDetail,
} from '../shared/manifest-guard.ts';
import {
  NET_RELAY_PATH,
  WV2_BRIDGE_PATH,
  WV2_PREFIX,
  handleNetRelay,
  handleWv2BridgeScript,
  handleWv2Preflight,
  handleWv2Proxy,
  maybeRedirectEscapedWv2Iframe,
} from '../shared/net-proxy.ts';

export interface Env {
  ASSETS: Fetcher;
  ASSETS_BUCKET: R2Bucket;
  /** decision 0224: where the measurement beacons are kept (signature-studio-cache, prefix perf/). Optional: without it a beacon is still checked and answered 204, but X-Perf-Stored says "no". */
  PERF_BUCKET?: R2Bucket;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** tests only: where the Access signing keys come from instead of https://<team>/cdn-cgi/access/certs */
  ACCESS_CERTS_URL?: string;
  /** L-129: the bridge's error report entry point, over a Service Binding (wrangler.jsonc, top level only: a preview has none, and answers 204) */
  PROJECT_BRIDGE?: ClientErrorBridgeBinding;
}

const ASSET_PREFIX = '/assets/';
const NO_BUCKET = 'the ASSETS_BUCKET (R2) binding is missing: /assets/ cannot be served\n';
const NO_ASSETS = 'the ASSETS (Static Assets) binding is missing: the app cannot be served\n';

function baseHeaders(): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(ISOLATION_HEADERS)) h.set(k, v);
  for (const [k, v] of Object.entries(PRIVACY_HEADERS)) h.set(k, v);
  return h;
}

function text(status: number, body: string, extra: Record<string, string> = {}): Response {
  const h = baseHeaders();
  h.set('Content-Type', 'text/plain; charset=utf-8');
  h.set('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(body, { status, headers: h });
}

// R2 or the static assets binding threw: a 503 that asks for a retry, with the isolation and privacy headers (text() sets them). The error is logged, not sent.
function unavailable(what: string, e: unknown): Response {
  console.error(`${what} failed: ${String((e as Error)?.message ?? e)}`);
  return text(503, `${what} が失敗しました。少し待ってから再試行してください。\n`, { 'Retry-After': '1' });
}

// Inflates a gzip or deflate body without holding more than MAX_MANIFEST_BYTES of output: the stream is cancelled at the first chunk that goes over.
async function inflateBounded(
  bytes: Uint8Array,
  coding: 'gzip' | 'deflate',
): Promise<{ kind: 'ok'; bytes: Uint8Array } | { kind: 'too-big' } | { kind: 'error'; message: string }> {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(coding)).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_MANIFEST_BYTES) {
        await reader.cancel();
        return { kind: 'too-big' };
      }
      parts.push(value);
    }
  } catch (e) {
    return { kind: 'error', message: String((e as Error)?.message ?? e) };
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return { kind: 'ok', bytes: out };
}

// The default manifest (decision 0152, shared/manifest-guard.ts): read, decoded as its stored Content-Encoding says, judged. Returns the object that was judged, so that the bytes served afterwards
// are conditional on its ETag (a manifest swapped in between gives 412, not an unchecked body).
async function judgeDefaultManifest(
  bucket: R2Bucket,
  key: string,
  head: R2Object,
): Promise<{ ok: true; head: R2Object } | { ok: false; response: Response }> {
  const fail = (status: 404 | 409 | 500, body: string) => ({ ok: false as const, response: text(status, body) });
  const broken = (what: string) => fail(500, brokenManifestBody(what));
  if (head.size > MAX_MANIFEST_BYTES) return broken(`${head.size} バイトは大きすぎて検査できません`);
  let obj: R2ObjectBody | R2Object | null;
  try {
    obj = await bucket.get(key, { onlyIf: { etagMatches: head.etag } });
  } catch (e) {
    return { ok: false, response: unavailable('R2 get', e) };
  }
  if (obj === null || !('body' in obj) || obj.body === null) {
    // gone, or its ETag changed while it was read (a deploy replacing it): only the first is "not deployed"
    let now: R2Object | null;
    try {
      now = await bucket.head(key);
    } catch (e) {
      return { ok: false, response: unavailable('R2 head', e) };
    }
    if (now === null) return fail(404, notDeployedBody());
    return {
      ok: false,
      response: text(412, 'the manifest changed while it was being read; retry', { 'Retry-After': '1' }),
    };
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await obj.arrayBuffer());
  } catch (e) {
    return { ok: false, response: unavailable('R2 read', e) };
  }
  const enc = (obj.httpMetadata?.contentEncoding ?? '').trim().toLowerCase();
  if (enc !== '' && enc !== 'identity') {
    // br has no decoder in the Workers runtime: the dev middleware refuses it in the same way (tools/assets-middleware.ts)
    if (enc !== 'gzip' && enc !== 'deflate') return broken(uninspectableCodingDetail(enc));
    const inflated = await inflateBounded(bytes, enc);
    if (inflated.kind === 'error') return broken(`${enc} として展開できません: ${inflated.message}`);
    if (inflated.kind === 'too-big') return broken(inflatedTooBigDetail());
    bytes = inflated.bytes;
  }
  const v = judgeManifestBytes(bytes);
  if (!v.ok) return fail(v.status, v.body);
  return { ok: true, head: obj };
}

async function serveAsset(request: Request, env: Env, pathname: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return text(405, 'method not allowed', { Allow: 'GET, HEAD' });
  let key: string;
  try {
    key = decodeURIComponent(pathname.slice(ASSET_PREFIX.length));
  } catch {
    return text(400, 'bad path');
  }
  if (!validAssetKey(key)) return text(400, 'bad path');
  if (!env.ASSETS_BUCKET) return text(500, NO_BUCKET);
  const bucket = env.ASSETS_BUCKET;
  let head: R2Object | null;
  try {
    head = await bucket.head(key);
  } catch (e) {
    return unavailable('R2 head', e);
  }
  const guarded = isDefaultManifestKey(key);
  if (!head) return text(404, guarded ? notDeployedBody() : `not found: ${pathname}`);
  if (guarded) {
    const j = await judgeDefaultManifest(bucket, key, head);
    if (!j.ok) return j.response;
    head = j.head;
  }

  const h = baseHeaders();
  const storedType = head.httpMetadata?.contentType;
  h.set('Content-Type', storedType && !isGenericBinaryType(storedType) ? storedType : mimeFor(key));
  // the stored bytes are served as they are, so only an encoded object depends on Accept-Encoding (and only it gets Vary). brotli has no decoder in the Workers runtime: a client that does not accept the coding gets 406
  const enc = (head.httpMetadata?.contentEncoding ?? '').trim().toLowerCase();
  const encoded = enc !== '' && enc !== 'identity';
  if (encoded) {
    if (!acceptsCoding(request.headers.get('Accept-Encoding'), enc))
      return text(406, `this object is stored ${enc}-encoded and the request does not accept ${enc}\n`, {
        Vary: 'Accept-Encoding',
      });
    h.set('Content-Encoding', enc);
    h.set('Vary', 'Accept-Encoding');
  }
  h.set('ETag', head.httpEtag);
  h.set('Accept-Ranges', 'bytes');
  h.set('Cache-Control', `${head.httpMetadata?.cacheControl ?? cacheControlFor(pathname)}, no-transform`);

  if (ifNoneMatchHit(request.headers.get('If-None-Match'), head.httpEtag))
    return new Response(null, { status: 304, headers: h });

  const size = head.size;
  const range = ifRangeAllows(request.headers.get('If-Range'), head.httpEtag)
    ? parseRange(request.headers.get('Range'), size)
    : ({ kind: 'none' } as const);
  if (range.kind === 'unsatisfiable') {
    h.set('Content-Range', `bytes */${size}`);
    h.set('Content-Length', '0');
    return new Response(null, { status: 416, headers: h });
  }

  let status = 200,
    start = 0,
    end = size - 1;
  if (range.kind === 'partial') {
    status = 206;
    start = range.start;
    end = range.end;
    h.set('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  h.set('Content-Length', String(size === 0 ? 0 : end - start + 1));
  // encodeBody: 'manual' - the R2 body is the STORED bytes, already encoded as Content-Encoding says. With the default ('automatic') the runtime would encode it a second time.
  if (request.method === 'HEAD' || size === 0) return new Response(null, { status, headers: h, encodeBody: 'manual' });

  let obj: R2ObjectBody | R2Object | null;
  try {
    obj = await bucket.get(key, {
      onlyIf: { etagMatches: head.etag },
      ...(range.kind === 'partial' ? { range: { offset: start, length: end - start + 1 } } : {}),
    });
  } catch (e) {
    return unavailable('R2 get', e);
  }
  if (obj === null) return text(404, `not found: ${pathname}`);
  if (!('body' in obj) || obj.body === null)
    return text(412, 'the object changed while it was being read; retry', { 'Retry-After': '1' });
  return new Response(obj.body, { status, headers: h, encodeBody: 'manual' });
}

// POST /__perf (decision 0152): the page's measurement beacon is checked like the dev server checks it. Decision 0224: a beacon that passes is kept (storeBeacon) and X-Perf-Stored says "yes" or "no"; a failed write is logged
// and answered 204 with "no": the page does not depend on the beacon.
async function handlePerf(request: Request, env: Env): Promise<Response> {
  const noStore = { 'Cache-Control': 'no-store', [PERF_STORED_HEADER]: 'no' };
  const c = checkPerfRequest({
    method: request.method,
    contentType: request.headers.get('Content-Type') ?? undefined,
    contentLength: request.headers.get('Content-Length') ?? undefined,
    origin: request.headers.get('Origin') ?? undefined,
    host: new URL(request.url).host,
    secFetchSite: request.headers.get('Sec-Fetch-Site') ?? undefined,
  });
  if (!c.ok) return text(c.status, c.body, { ...noStore, ...(c.allow ? { Allow: c.allow } : {}) });
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > PERF_MAX_BODY) {
      await reader.cancel();
      return text(413, `the beacon is at most ${PERF_MAX_BODY} bytes\n`, noStore);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const ch of chunks) {
    all.set(ch, at);
    at += ch.length;
  }
  const body = parsePerfBody(all);
  if (!body.ok) return text(body.status, body.body, noStore);
  const stored = await storeBeacon(env.PERF_BUCKET, body.value);
  const h = baseHeaders();
  for (const [k, v] of Object.entries({ ...noStore, [PERF_STORED_HEADER]: stored ? 'yes' : 'no' })) h.set(k, v);
  return new Response(null, { status: 204, headers: h });
}

// POST /api/client-error (L-129): a browser error report. Checked and sanitized here, then forwarded over the Service Binding PROJECT_BRIDGE (no public HTTPS endpoint; no Access token, cookie, address or raw user agent in the payload).
// The page does not depend on the answer: a report the bridge did not take is logged and still answered 202 (X-Client-Error-Forwarded: error), so that the page does not retry it in a loop.
async function readReportBody(request: Request): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CLIENT_ERROR_MAX_BODY) {
      await reader.cancel();
      return { ok: false };
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const ch of chunks) {
    all.set(ch, at);
    at += ch.byteLength;
  }
  return { ok: true, bytes: all };
}

function reportAnswer(status: 202 | 204, forwarded: 'yes' | 'no' | 'error'): Response {
  const h = baseHeaders();
  h.set('Cache-Control', 'no-store');
  h.set(CLIENT_ERROR_FORWARDED_HEADER, forwarded);
  return new Response(null, { status, headers: h });
}

async function handleClientError(request: Request, env: Env): Promise<Response> {
  const noStore = { 'Cache-Control': 'no-store', [CLIENT_ERROR_FORWARDED_HEADER]: 'no' };
  const c = checkClientErrorRequest({
    method: request.method,
    contentType: request.headers.get('Content-Type') ?? undefined,
    contentLength: request.headers.get('Content-Length') ?? undefined,
    origin: request.headers.get('Origin') ?? undefined,
    host: new URL(request.url).host,
    secFetchSite: request.headers.get('Sec-Fetch-Site') ?? undefined,
  });
  if (!c.ok) return text(c.status, c.body, { ...noStore, ...(c.allow ? { Allow: c.allow } : {}) });
  const read = await readReportBody(request);
  if (!read.ok) return text(413, `the error report is at most ${CLIENT_ERROR_MAX_BODY} bytes\n`, noStore);
  const parsed = parseClientErrorBody(read.bytes);
  if (!parsed.ok) return text(parsed.status, parsed.body, noStore);
  if (!env.PROJECT_BRIDGE) return reportAnswer(204, 'no');
  try {
    const result = await env.PROJECT_BRIDGE.reportClientError(parsed.value);
    if (result?.ok === true) return reportAnswer(202, 'yes');
    console.error(`client error report not taken by the bridge: ${result?.action ?? 'no action'}`);
  } catch (e) {
    console.error(`client error report: the bridge call failed: ${String((e as Error)?.message ?? e)}`);
  }
  return reportAnswer(202, 'error');
}

// GET /__perf/summary (decision 0224): the stored beacons, summarised as text (worker/perf-summary.ts). Behind the same Access check as every route.
async function handlePerfSummary(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return text(405, 'method not allowed', { Allow: 'GET, HEAD' });
  if (request.method === 'HEAD') return text(200, '');
  const a = await perfSummary(env, url.searchParams);
  return text(a.status, a.body, a.json ? { 'Content-Type': 'application/json; charset=utf-8' } : {});
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // a preflight carries no credentials, so it is answered before the Access check (Issue A-01); the request it precedes is still checked
    if (request.method === 'OPTIONS' && new URL(request.url).pathname.startsWith(WV2_PREFIX))
      return handleWv2Preflight(request);
    const access = await checkAccess(request, env);
    if (!access.ok) return text(access.status, access.reason);
    const url = new URL(request.url);
    if (url.pathname === NET_RELAY_PATH) return handleNetRelay(request);
    if (url.pathname === WV2_BRIDGE_PATH) return handleWv2BridgeScript();
    if (url.pathname.startsWith(WV2_PREFIX)) return handleWv2Proxy(request);
    if (url.pathname === PERF_PATH) return handlePerf(request, env);
    if (url.pathname === PERF_SUMMARY_PATH) return handlePerfSummary(request, env, url);
    if (url.pathname === CLIENT_ERROR_PATH) return handleClientError(request, env);
    if (url.pathname.startsWith(ASSET_PREFIX)) return serveAsset(request, env, url.pathname);
    const wv2Redirect = maybeRedirectEscapedWv2Iframe(request, url);
    if (wv2Redirect) return wv2Redirect;
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return text(405, 'method not allowed', { Allow: 'GET, HEAD' });
    if (!env.ASSETS) return text(500, NO_ASSETS);
    let res: Response;
    try {
      res = await env.ASSETS.fetch(request);
    } catch (e) {
      return unavailable('the static assets binding', e);
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(ISOLATION_HEADERS)) out.headers.set(k, v);
    for (const [k, v] of Object.entries(PRIVACY_HEADERS)) out.headers.set(k, v);
    out.headers.set('Content-Security-Policy', CSP);
    return out;
  },
} satisfies ExportedHandler<Env>;
