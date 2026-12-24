// Online networking relay (POST /_net) and same-origin WebView2 reverse proxy (/_wv2/<host>/<path>) shared by
// the Cloudflare Worker (app/worker/index.ts) and the local Vite dev/preview server (app/vite.config.ts).
// Every route runs behind Cloudflare Access in production and enforces a strict HTTPS host allowlist + SSRF block
// + validated manual redirect loop so it can NEVER act as an open proxy.
// Every /_wv2/ response carries COEP: require-corp + CORP: same-origin so the top-level app keeps SharedArrayBuffer.

import { ISOLATION_HEADERS, PRIVACY_HEADERS } from './headers.ts';

export const NET_RELAY_PATH = '/_net';
export const WV2_PREFIX = '/_wv2/';
export const WV2_BRIDGE_PATH = '/_wv2-bridge.js';
export const WV2_HOST_COOKIE = '__wv2_host';

export const NET_MAX_REQ_BYTES = 16 * 1024 * 1024; // 16 MiB upload cap
export const NET_MAX_RESP_BYTES = 64 * 1024 * 1024; // 64 MiB download cap (FL Cloud audio packs)
export const WV2_MAX_REWRITE_BYTES = 16 * 1024 * 1024; // 16 MiB: the largest HTML or CSS body the WebView2 proxy rewrites (DLV-11)
const MAX_REDIRECTS = 5;

/** Strict host suffix allowlist derived from FLEngine_x64.dll network & WebView2 endpoints. */
export const ALLOWED_HOST_SUFFIXES: readonly string[] = [
  'image-line.com',
  'flstudio.com',
  'flcloud.com',
  'producercloud.com',
  'producercloud.b-cdn.net',
  'producercloud-secure.b-cdn.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
];

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const STRIP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'content-length',
  'accept-encoding',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
]);

const STRIP_WV2_RESP_HEADERS = new Set([
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'clear-site-data',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'strict-transport-security',
  'set-cookie',
]);

const WV2_FRAME_CSP =
  "default-src 'self' data: blob:; " +
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline' blob:; " +
  "img-src 'self' data: blob:; " +
  "media-src 'self' data: blob:; " +
  "font-src 'self' data: blob:; " +
  "connect-src 'self' wss:; " +
  "object-src 'none'; " +
  "base-uri 'self'; " +
  "form-action 'self'; " +
  "frame-ancestors 'self'";

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function isAsciiHostChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 46 // .
  );
}

/** Returns true iff `rawHost` is a clean DNS hostname matching ALLOWED_HOST_SUFFIXES (blocks IPs, localhost, credentials, ports). */
export function isAllowedUpstreamHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (host.length === 0 || host.length > 253) return false;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
  if (host.includes(':') || host.includes('[') || host.includes(']')) return false;
  for (let i = 0; i < host.length; i++) {
    if (!isAsciiHostChar(host.charCodeAt(i))) return false;
  }
  // Reject IPv4 / numeric-only final label
  const lastDot = host.lastIndexOf('.');
  if (lastDot < 0) return false;
  const tld = host.slice(lastDot + 1);
  if (/^\d+$/.test(tld)) return false;
  for (const suffix of ALLOWED_HOST_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

/** Validates an upstream URL for /_net or /_wv2/; returns normalized URL or null if blocked. */
export function validateUpstreamUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username !== '' || u.password !== '') return null;
  if (u.port !== '' && u.port !== '443') return null;
  if (!isAllowedUpstreamHost(u.hostname)) return null;
  return u;
}

/** Converts an allowlisted https:// URL into our same-origin reverse proxy path `/_wv2/<host>/<path>?<query><hash>`. */
export function toWv2ProxyUrl(raw: string): string | null {
  const u = validateUpstreamUrl(raw);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname.startsWith('/') ? u.pathname : `/${u.pathname}`;
  return `${WV2_PREFIX}${host}${path}${u.search}${u.hash}`;
}

/** Parses `/_wv2/<host>/<path>` + `search` back into a validated upstream URL (`https://<host>/<path><search>`). */
export function parseWv2ProxyPath(pathname: string, search: string): { url: URL; host: string } | null {
  if (!pathname.startsWith(WV2_PREFIX)) return null;
  const rest = pathname.slice(WV2_PREFIX.length);
  const slash = rest.indexOf('/');
  const host = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase();
  if (!isAllowedUpstreamHost(host)) return null;
  const upstreamPath = slash < 0 ? '/' : rest.slice(slash);
  const url = validateUpstreamUrl(`https://${host}${upstreamPath}${search}`);
  if (!url) return null;
  return { url, host };
}

function baseRelayHeaders(): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(ISOLATION_HEADERS)) h.set(k, v);
  for (const [k, v] of Object.entries(PRIVACY_HEADERS)) h.set(k, v);
  h.set('Cache-Control', 'no-store');
  return h;
}

function relayError(status: number, message: string, extra: Record<string, string> = {}): Response {
  const h = baseRelayHeaders();
  h.set('Content-Type', 'text/plain; charset=utf-8');
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(message, { status, headers: h });
}

/** Envelope-level upstream failure for POST /_net (HTTP 200 + X-Net-Status: 0 so browser/E2E treat upstream network blips as WinINet errors, not page-level 5xx). */
function relayUpstreamFailure(errorCode: -1 | -2, reason: string): Response {
  const h = baseRelayHeaders();
  h.set('Content-Type', 'application/octet-stream');
  h.set('X-Net-Status', '0');
  h.set('X-Net-Error-Code', String(errorCode));
  h.set('X-Net-Error', sanitizeHeaderValue(reason).slice(0, 256));
  h.set('X-Net-Headers', encodeBase64Utf8('[]'));
  return new Response(new Uint8Array(0), { status: 200, headers: h });
}

function sameOriginCheck(request: Request): Response | null {
  const sfs = request.headers.get('Sec-Fetch-Site');
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return relayError(403, 'cross-site relay request blocked');
  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      const reqUrl = new URL(request.url);
      const origUrl = new URL(origin);
      if (origUrl.host !== reqUrl.host) return relayError(403, 'cross-origin relay request blocked');
    } catch {
      return relayError(403, 'invalid origin');
    }
  }
  return null;
}

/** True iff `origin` parses as a URL with the same host (name and port) as the request. The scheme is not compared, so a TLS-terminating proxy is not refused. */
function isSameHostOrigin(origin: string, reqUrl: URL): boolean {
  try {
    return new URL(origin).host === reqUrl.host;
  } catch {
    return false;
  }
}

function sanitizeHeaderValue(v: string): string {
  const limit = Math.min(v.length, 8192);
  let out = '';
  for (let i = 0; i < limit; i++) {
    const c = v.charCodeAt(i);
    out += c === 0 || c === 10 || c === 13 ? ' ' : v[i]!;
  }
  return out;
}

function encodeBase64Utf8(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** Streams a body through `sink` chunk by chunk and cancels it as soon as it passes `cap` bytes (resolves to null), so an oversized body is never fully buffered. Resolves to the byte total otherwise. */
async function readCappedBody(
  body: ReadableStream<Uint8Array> | null,
  cap: number,
  sink: (chunk: Uint8Array) => void,
): Promise<number | null> {
  if (body === null) return 0;
  const reader = body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return size;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    sink(value);
  }
}

/** Replays already-read chunks as a response body, so a large download is never copied into a second contiguous buffer. */
function chunksToStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  const it = chunks[Symbol.iterator]();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = it.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
}

/** Executes a fetch with manual redirect validation so redirects can never leave the allowlist. */
async function fetchValidated(
  initialUrl: URL,
  method: string,
  headers: Headers,
  body: Uint8Array | null,
  fetcher: FetchLike,
): Promise<{ response: Response; finalUrl: URL }> {
  let curUrl = initialUrl;
  let curMethod = method;
  let curBody = body;
  const curHeaders = new Headers(headers);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    curHeaders.set('Origin', curUrl.origin);
    curHeaders.set('Referer', `${curUrl.origin}/`);
    const init: RequestInit = {
      method: curMethod,
      headers: curHeaders,
      redirect: 'manual',
    };
    if (curBody !== null && curMethod !== 'GET' && curMethod !== 'HEAD') {
      init.body = curBody.slice().buffer as ArrayBuffer;
    }
    const res = await fetcher(curUrl.toString(), init);
    if (!isRedirectStatus(res.status)) return { response: res, finalUrl: curUrl };
    const loc = res.headers.get('location');
    if (!loc || hop === MAX_REDIRECTS) return { response: res, finalUrl: curUrl };
    let nextUrl: URL;
    try {
      nextUrl = new URL(loc, curUrl);
    } catch {
      return { response: res, finalUrl: curUrl };
    }
    const validated = validateUpstreamUrl(nextUrl.toString());
    if (!validated) {
      throw new Error(`redirect to disallowed host blocked: ${nextUrl.hostname}`);
    }
    // Strip caller credentials across a cross-origin redirect so they never reach a different origin
    if (validated.origin !== curUrl.origin) {
      curHeaders.delete('authorization');
      curHeaders.delete('cookie');
      curHeaders.delete('proxy-authorization');
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === 'POST')) {
      curMethod = 'GET';
      curBody = null;
      curHeaders.delete('content-type');
    }
    curUrl = validated;
  }
  throw new Error('too many redirects');
}

interface NetRelayPayload {
  method?: unknown;
  url?: unknown;
  headers?: unknown;
  bodyBase64?: unknown;
}

/** Handles `POST /_net` requests from the guest WinINet bridge. */
export async function handleNetRelay(request: Request, fetcher: FetchLike = fetch): Promise<Response> {
  if (request.method !== 'POST') return relayError(405, 'method not allowed', { Allow: 'POST' });
  const csrf = sameOriginCheck(request);
  if (csrf) return csrf;

  let rawText = '';
  const decoder = new TextDecoder();
  const rawSize = await readCappedBody(request.body, NET_MAX_REQ_BYTES, (chunk) => {
    rawText += decoder.decode(chunk, { stream: true });
  });
  if (rawSize === null) return relayError(413, 'request body too large');
  rawText += decoder.decode();

  let payload: NetRelayPayload;
  try {
    payload = JSON.parse(rawText) as NetRelayPayload;
  } catch {
    return relayError(400, 'invalid JSON payload');
  }
  if (!payload || typeof payload !== 'object') return relayError(400, 'invalid payload');

  const method = typeof payload.method === 'string' ? payload.method.trim().toUpperCase() : 'GET';
  if (!ALLOWED_METHODS.has(method)) return relayError(400, 'disallowed HTTP method');

  const rawUrl = typeof payload.url === 'string' ? payload.url : '';
  const target = validateUpstreamUrl(rawUrl);
  if (!target) return relayError(403, 'upstream URL is not in the allowed host list');

  const upHeaders = new Headers();
  if (payload.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers)) {
    for (const [k, v] of Object.entries(payload.headers as Record<string, unknown>)) {
      if (typeof v !== 'string') continue;
      const lower = k.trim().toLowerCase();
      if (!lower || STRIP_REQ_HEADERS.has(lower) || lower.startsWith('cf-') || lower.startsWith('x-forwarded-'))
        continue;
      if (!/^[a-z0-9-]+$/.test(lower)) continue;
      upHeaders.set(lower, sanitizeHeaderValue(v));
    }
  }
  if (!upHeaders.has('user-agent')) {
    upHeaders.set('user-agent', 'SignatureStudio/1.0 (Win64; x64)');
  }

  let bodyBytes: Uint8Array | null = null;
  if (typeof payload.bodyBase64 === 'string' && payload.bodyBase64.length > 0) {
    try {
      bodyBytes = decodeBase64Bytes(payload.bodyBase64);
    } catch {
      return relayError(400, 'invalid base64 body');
    }
    if (bodyBytes.byteLength > NET_MAX_REQ_BYTES) return relayError(413, 'decoded body too large');
  }

  let upstream: Response;
  let finalUrl: URL;
  try {
    ({ response: upstream, finalUrl } = await fetchValidated(target, method, upHeaders, bodyBytes, fetcher));
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    const code: -1 | -2 = msg.includes('disallowed host') ? -2 : -1;
    return relayUpstreamFailure(code, msg);
  }

  const declaredLength = upstream.headers.get('content-length');
  if (
    method !== 'HEAD' &&
    declaredLength !== null &&
    /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > NET_MAX_RESP_BYTES
  ) {
    await upstream.body?.cancel().catch(() => undefined);
    return relayUpstreamFailure(-1, 'upstream response exceeds size cap');
  }
  const respChunks: Uint8Array[] = [];
  let respLength = 0;
  if (method !== 'HEAD') {
    let total: number | null;
    try {
      total = await readCappedBody(upstream.body, NET_MAX_RESP_BYTES, (chunk) => {
        respChunks.push(chunk);
      });
    } catch (e) {
      return relayUpstreamFailure(-1, String((e as Error)?.message ?? e));
    }
    if (total === null) return relayUpstreamFailure(-1, 'upstream response exceeds size cap');
    respLength = total;
  }

  const hdrPairs: [string, string][] = [];
  upstream.headers.forEach((val, key) => {
    const lk = key.toLowerCase();
    if (lk === 'content-encoding' || lk === 'transfer-encoding') return;
    hdrPairs.push([key, val]);
  });
  hdrPairs.push(['content-length', String(respLength)]);

  const outHeaders = baseRelayHeaders();
  outHeaders.set('Content-Type', 'application/octet-stream');
  outHeaders.set('Content-Length', String(respLength));
  outHeaders.set('X-Net-Status', String(upstream.status));
  outHeaders.set('X-Net-Status-Text', sanitizeHeaderValue(upstream.statusText || 'OK').slice(0, 64));
  outHeaders.set('X-Net-Final-Url', finalUrl.toString());
  outHeaders.set('X-Net-Headers', encodeBase64Utf8(JSON.stringify(hdrPairs)));
  return new Response(chunksToStream(respChunks), { status: 200, headers: outHeaders });
}

function rewriteSetCookie(rawCookie: string, host: string, isHttps: boolean): string {
  const parts = rawCookie.split(';').map((p) => p.trim());
  if (parts.length === 0) return '';
  const out: string[] = [parts[0]!];
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    const lower = part.toLowerCase();
    if (lower.startsWith('domain=') || lower.startsWith('path=') || lower.startsWith('samesite=')) continue;
    if (lower === 'secure' && !isHttps) continue;
    out.push(part);
  }
  out.push(`Path=${WV2_PREFIX}${host}/`);
  out.push('SameSite=Lax');
  if (isHttps) out.push('Secure');
  return out.join('; ');
}

function isDisallowedExternalUrl(val: string): boolean {
  const v = val.trim();
  if (!v) return false;
  if (v.startsWith('//')) return validateUpstreamUrl(`https:${v}`) === null;
  if (/^https?:\/\//i.test(v)) return validateUpstreamUrl(v) === null;
  return false;
}

function extractTagAttr(tag: string, targetAttr: string): string | null {
  const n = tag.length;
  let i = 1;
  while (i < n && isTagCh(tag[i]!)) i++;
  while (i < n) {
    while (i < n && isWsCh(tag[i]!)) i++;
    if (i >= n || tag[i] === '>' || (tag[i] === '/' && tag[i + 1] === '>')) break;
    const ns = i;
    while (i < n && !isWsCh(tag[i]!) && tag[i] !== '=' && tag[i] !== '>' && tag[i] !== '/') i++;
    const name = tag.slice(ns, i).toLowerCase();
    while (i < n && isWsCh(tag[i]!)) i++;
    if (i >= n || tag[i] !== '=') continue;
    i++;
    while (i < n && isWsCh(tag[i]!)) i++;
    let val = '';
    if (i < n && (tag[i] === '"' || tag[i] === "'")) {
      const q = tag[i]!;
      const vs = ++i;
      while (i < n && tag[i] !== q) i++;
      val = tag.slice(vs, i);
      if (i < n && tag[i] === q) i++;
    } else {
      const vs = i;
      while (i < n && !isWsCh(tag[i]!) && tag[i] !== '>') i++;
      val = tag.slice(vs, i);
    }
    if (name === targetAttr) return val;
  }
  return null;
}

function rewriteHtmlAttrUrl(val: string, host: string): string {
  const v = val.trim();
  const vl = v.toLowerCase();
  if (
    vl === '' ||
    vl.startsWith('#') ||
    vl.startsWith('data:') ||
    vl.startsWith('blob:') ||
    vl.startsWith('javascript:') ||
    vl.startsWith('vbscript:')
  )
    return val;
  if (v.startsWith(WV2_PREFIX)) return val;
  if (v.startsWith('//')) {
    const proxied = toWv2ProxyUrl(`https:${v}`);
    return proxied ?? val;
  }
  if (v.startsWith('/')) {
    return `${WV2_PREFIX}${host}${v}`;
  }
  if (/^https?:\/\//i.test(v)) {
    const proxied = toWv2ProxyUrl(v);
    return proxied ?? val;
  }
  return val;
}

function isWsCh(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
}
function isTagCh(c: string): boolean {
  const n = c.charCodeAt(0);
  return (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || (n >= 48 && n <= 57) || c === '-' || c === ':' || c === '_';
}

function rewriteSrcset(val: string, host: string): string {
  const n = val.length;
  const out: string[] = [];
  let i = 0;
  while (i < n) {
    while (i < n && (isWsCh(val[i]!) || val[i] === ',')) i++;
    if (i >= n) break;
    const uStart = i;
    while (i < n && !isWsCh(val[i]!)) i++;
    let rawUrl = val.slice(uStart, i);
    let desc = '';
    if (rawUrl.endsWith(',')) {
      while (rawUrl.endsWith(',')) rawUrl = rawUrl.slice(0, -1);
    } else {
      const dStart = i;
      let parens = 0;
      while (i < n) {
        const ch = val[i]!;
        if (ch === '(') parens++;
        else if (ch === ')' && parens > 0) parens--;
        else if (ch === ',' && parens === 0) break;
        i++;
      }
      desc = val.slice(dStart, i).trimEnd();
      if (i < n && val[i] === ',') i++;
    }
    if (!rawUrl || isDisallowedExternalUrl(rawUrl)) continue;
    out.push(`${rewriteHtmlAttrUrl(rawUrl, host)}${desc}`);
  }
  return out.join(', ');
}

function rewriteInlineCssAttr(val: string, host: string): string {
  const low = val.toLowerCase();
  return low.includes('url(') || low.includes('image-set(') ? rewriteWv2Css(val, host) : val;
}

/** Rewrites the target URL inside an HTTP `Refresh` header or `<meta http-equiv="refresh" content>` into `/_wv2/<host>/...`. Returns null if the target URL is disallowed or invalid. */
export function rewriteRefreshValue(raw: string, baseUrl: URL): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let sep = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === ';' || ch === ',') {
      sep = i;
      break;
    }
  }
  const delayPart = (sep < 0 ? trimmed : trimmed.slice(0, sep)).trim();
  if (!/^\d+(?:\.\d*)?$/.test(delayPart)) return null;
  if (sep < 0) {
    const selfProxied = toWv2ProxyUrl(baseUrl.toString());
    return selfProxied ? `${delayPart}; url=${selfProxied}` : null;
  }
  let rest = trimmed.slice(sep + 1).trim();
  if (!rest) {
    const selfProxied = toWv2ProxyUrl(baseUrl.toString());
    return selfProxied ? `${delayPart}; url=${selfProxied}` : null;
  }
  if (rest.slice(0, 3).toLowerCase() === 'url') {
    let p = 3;
    while (p < rest.length && isWsCh(rest[p]!)) p++;
    if (p < rest.length && rest[p] === '=') {
      p++;
      while (p < rest.length && isWsCh(rest[p]!)) p++;
      rest = rest.slice(p);
    }
  }
  let quote = '';
  if (rest.startsWith('"') || rest.startsWith("'")) {
    quote = rest[0]!;
    rest = rest.slice(1);
    const endQ = rest.indexOf(quote);
    if (endQ >= 0) rest = rest.slice(0, endQ);
  }
  const targetRaw = rest.trim();
  if (!targetRaw) return null;
  if (targetRaw.startsWith(WV2_PREFIX)) {
    const qOrHash = targetRaw.search(/[?#]/);
    const pathname = qOrHash < 0 ? targetRaw : targetRaw.slice(0, qOrHash);
    if (!parseWv2ProxyPath(pathname, '')) return null;
    return `${delayPart}; url=${quote}${targetRaw}${quote}`;
  }
  let resolved: URL;
  try {
    resolved = new URL(targetRaw, baseUrl);
  } catch {
    return null;
  }
  const proxied = toWv2ProxyUrl(resolved.toString());
  if (!proxied) return null;
  return `${delayPart}; url=${quote}${proxied}${quote}`;
}

const URL_ATTRS = new Set(['href', 'src', 'action', 'poster']);

function rewriteTagAttrs(tag: string, host: string, baseUrl: URL): string {
  const n = tag.length;
  let i = 1;
  while (i < n && isTagCh(tag[i]!)) i++;
  const tagName = tag.slice(1, i).toLowerCase();
  const dropExternalSubres = tagName !== 'a' && tagName !== 'form';
  const isMetaRefresh =
    tagName === 'meta' && (extractTagAttr(tag, 'http-equiv') ?? '').trim().toLowerCase() === 'refresh';
  let out = tag.slice(0, i);
  while (i < n) {
    const wsStart = i;
    while (i < n && isWsCh(tag[i]!)) i++;
    if (i >= n || tag[i] === '>' || (tag[i] === '/' && tag[i + 1] === '>')) {
      out += tag.slice(wsStart);
      break;
    }
    const nameStart = i;
    while (i < n && !isWsCh(tag[i]!) && tag[i] !== '=' && tag[i] !== '>' && tag[i] !== '/') i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    let j = i;
    while (j < n && isWsCh(tag[j]!)) j++;
    if (j >= n || tag[j] !== '=') {
      out += tag.slice(wsStart, i);
      continue;
    }
    j++;
    while (j < n && isWsCh(tag[j]!)) j++;
    const eqPrefix = tag.slice(wsStart, j);
    if (j < n && (tag[j] === '"' || tag[j] === "'")) {
      const q = tag[j]!;
      const vStart = j + 1;
      let vEnd = vStart;
      while (vEnd < n && tag[vEnd] !== q) vEnd++;
      const rawVal = tag.slice(vStart, vEnd);
      const nextIdx = vEnd < n ? vEnd + 1 : vEnd;
      if (dropExternalSubres && (name === 'src' || name === 'poster') && isDisallowedExternalUrl(rawVal)) {
        i = nextIdx;
        continue;
      }
      if (isMetaRefresh && name === 'content') {
        const nextRefresh = rewriteRefreshValue(rawVal, baseUrl);
        if (nextRefresh === null) {
          i = nextIdx;
          continue;
        }
        out += `${eqPrefix}${q}${nextRefresh}${vEnd < n ? q : ''}`;
        i = nextIdx;
        continue;
      }
      const nextVal = URL_ATTRS.has(name)
        ? rewriteHtmlAttrUrl(rawVal, host)
        : name === 'srcset' || name === 'imagesrcset'
          ? rewriteSrcset(rawVal, host)
          : name === 'style'
            ? rewriteInlineCssAttr(rawVal, host)
            : rawVal;
      out += `${eqPrefix}${q}${nextVal}${vEnd < n ? q : ''}`;
      i = nextIdx;
    } else {
      const vStart = j;
      while (j < n && !isWsCh(tag[j]!) && tag[j] !== '>') j++;
      const rawVal = tag.slice(vStart, j);
      if (dropExternalSubres && (name === 'src' || name === 'poster') && isDisallowedExternalUrl(rawVal)) {
        i = j;
        continue;
      }
      if (isMetaRefresh && name === 'content') {
        const nextRefresh = rewriteRefreshValue(rawVal, baseUrl);
        if (nextRefresh === null) {
          i = j;
          continue;
        }
        out += `${eqPrefix}${nextRefresh}`;
        i = j;
        continue;
      }
      const nextVal = URL_ATTRS.has(name)
        ? rewriteHtmlAttrUrl(rawVal, host)
        : name === 'srcset' || name === 'imagesrcset'
          ? rewriteSrcset(rawVal, host)
          : name === 'style'
            ? rewriteInlineCssAttr(rawVal, host)
            : rawVal;
      out += `${eqPrefix}${nextVal}`;
      i = j;
    }
  }
  return out;
}

/** Finds an allowlisted Next.js `assetPrefix` (e.g. `"assetPrefix":"https://cdn.assets.cloud.image-line.com"`) and returns its proxied `/_wv2/<host>` prefix, or ''. */
function detectNextAssetPrefix(html: string): string {
  const key = '"assetPrefix":"';
  const idx = html.indexOf(key);
  if (idx >= 0) {
    const start = idx + key.length;
    const end = html.indexOf('"', start);
    if (end > start && end - start < 512) {
      const raw = html.slice(start, end);
      const proxied = toWv2ProxyUrl(raw);
      if (proxied) return proxied.replace(/\/+$/, '');
    }
  }
  const nextStatic = '/_next/static/';
  let from = 0;
  for (let tries = 0; tries < 64 && from < html.length; tries++) {
    const nsIdx = html.indexOf(nextStatic, from);
    if (nsIdx < 0) break;
    if (nsIdx > 8) {
      const quoteIdx = Math.max(html.lastIndexOf('"', nsIdx), html.lastIndexOf("'", nsIdx));
      if (quoteIdx >= 0 && nsIdx - quoteIdx < 256) {
        const rawOrigin = html.slice(quoteIdx + 1, nsIdx);
        const proxied = toWv2ProxyUrl(`${rawOrigin}/`);
        if (proxied) return proxied.replace(/\/+$/, '');
      }
    }
    from = nsIdx + nextStatic.length;
  }
  return '';
}

/** Rewrites `"assetPrefix":"https://<allowed-host>"` inside a `<script id="__NEXT_DATA__">` JSON payload without touching arbitrary scripts. */
function rewriteNextDataScript(body: string): string {
  const key = '"assetPrefix":"';
  const idx = body.indexOf(key);
  if (idx < 0) return body;
  const start = idx + key.length;
  const end = body.indexOf('"', start);
  if (end <= start || end - start >= 512) return body;
  const raw = body.slice(start, end);
  const proxied = toWv2ProxyUrl(raw);
  if (!proxied) return body;
  return `${body.slice(0, start)}${proxied.replace(/\/+$/, '')}${body.slice(end)}`;
}

/** Finds the closing `</script>` or `</style>` tag position in HTML RAWTEXT/script-data mode (never confused by quotes in JS/CSS). */
function findRawCloseTag(
  lower: string,
  from: number,
  tagName: 'script' | 'style',
): { start: number; end: number } | null {
  const needle = `</${tagName}`;
  let pos = from;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx < 0) return null;
    const after = idx + needle.length;
    if (after < lower.length) {
      const ch = lower[after]!;
      if (ch === '>' || isWsCh(ch) || ch === '/') {
        const gt = lower.indexOf('>', after);
        return { start: idx, end: gt < 0 ? lower.length : gt + 1 };
      }
    }
    pos = after;
  }
  return null;
}

// The upstream's passive helper creates an about:blank child and loads a script from the
// app origin's root, outside the proxy. Do not run the helper in a relayed document.
const WV2_PASSIVE_HELPER_PATH = '/cdn-cgi/challenge-platform/scripts/jsd/main.js';

/** Linear O(n) HTML rewriter: rewrites root-relative / allowlisted URLs to `/_wv2/<host>/...` and injects the WebView2 bridge script at the top of `<head>`. */
export function rewriteWv2Html(html: string, host: string, baseUrl?: URL): string {
  const safeHost = host.toLowerCase();
  const resolvedBase = baseUrl ?? new URL(`https://${safeHost}/`);
  const assetPrefix = detectNextAssetPrefix(html);
  const prefixAttr = assetPrefix ? ` data-wv2-asset-prefix="${assetPrefix}"` : '';
  const bridgeTag = `<script src="${WV2_BRIDGE_PATH}" data-wv2-host="${safeHost}"${prefixAttr}></script>`;
  const lower = html.toLowerCase();
  const n = html.length;
  let out = '';
  let i = 0;
  let injected = false;

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const endC = html.indexOf('-->', lt + 4);
      const stop = endC < 0 ? n : endC + 3;
      out += html.slice(lt, stop);
      i = stop;
      continue;
    }
    let end = lt + 1;
    let quote = '';
    while (end < n) {
      const ch = html[end]!;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        end++;
        break;
      }
      end++;
    }
    const tag = html.slice(lt, end);
    let p = 1;
    const isClose = tag[p] === '/';
    if (isClose) p++;
    while (p < tag.length && isWsCh(tag[p]!)) p++;
    const ns = p;
    while (p < tag.length && isTagCh(tag[p]!)) p++;
    const tagName = tag.slice(ns, p).toLowerCase();

    if (!isClose && (tagName === 'script' || tagName === 'style') && !tag.endsWith('/>')) {
      const close = findRawCloseTag(lower, end, tagName);
      if (tagName === 'script') {
        const scriptSrc = extractTagAttr(tag, 'src');
        if (scriptSrc !== null && isDisallowedExternalUrl(scriptSrc)) {
          i = close ? close.end : n;
          continue;
        }
        if (scriptSrc === null && close) {
          const body = html.slice(end, close.start);
          if (body.includes('__CF$cv$params') && body.includes(WV2_PASSIVE_HELPER_PATH)) {
            i = close.end;
            continue;
          }
        }
      }
      out += rewriteTagAttrs(tag, safeHost, resolvedBase);
      if (!close) {
        const rest = html.slice(end);
        out +=
          tagName === 'style'
            ? rewriteWv2Css(rest, safeHost)
            : tag.includes('id="__NEXT_DATA__"') || tag.includes("id='__NEXT_DATA__'")
              ? rewriteNextDataScript(rest)
              : rest;
        i = n;
        break;
      }
      const rawBody = html.slice(end, close.start);
      if (tagName === 'style') {
        out += rewriteWv2Css(rawBody, safeHost);
      } else if (tag.includes('id="__NEXT_DATA__"') || tag.includes("id='__NEXT_DATA__'")) {
        out += rewriteNextDataScript(rawBody);
      } else {
        out += rawBody;
      }
      out += html.slice(close.start, close.end);
      i = close.end;
      continue;
    }
    if (!isClose && tagName === 'link') {
      const linkHref = extractTagAttr(tag, 'href');
      if (linkHref !== null && isDisallowedExternalUrl(linkHref)) {
        i = end;
        continue;
      }
    }
    if (!isClose && tagName === 'script' && tag.endsWith('/>')) {
      const scriptSrc = extractTagAttr(tag, 'src');
      if (scriptSrc !== null && isDisallowedExternalUrl(scriptSrc)) {
        i = end;
        continue;
      }
    }
    if (!isClose && tagName === 'meta') {
      const httpEquiv = extractTagAttr(tag, 'http-equiv');
      if (httpEquiv !== null && httpEquiv.trim().toLowerCase() === 'refresh') {
        const content = extractTagAttr(tag, 'content');
        if (content !== null && rewriteRefreshValue(content, resolvedBase) === null) {
          i = end;
          continue;
        }
      }
    }
    if (!isClose && tagName.length > 0) {
      out += rewriteTagAttrs(tag, safeHost, resolvedBase);
      if (tagName === 'head' && !injected) {
        out += bridgeTag;
        injected = true;
      }
    } else {
      out += tag;
    }
    i = end;
  }
  return injected ? out : `${bridgeTag}${out}`;
}

/** Linear O(n) CSS `url(...)` and `image-set(...)` rewriter for proxied stylesheets (zero regex backtracking). */
export function rewriteWv2Css(css: string, host: string): string {
  const step1 = rewriteCssUrlCalls(css, host);
  return step1.toLowerCase().includes('image-set(') ? rewriteCssImageSetCalls(step1, host) : step1;
}

function rewriteCssUrlCalls(css: string, host: string): string {
  const lower = css.toLowerCase();
  const n = css.length;
  let out = '';
  let i = 0;
  while (i < n) {
    const idx = lower.indexOf('url(', i);
    if (idx < 0) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, idx + 4);
    let p = idx + 4;
    while (p < n && isWsCh(css[p]!)) p++;
    let q = '';
    if (p < n && (css[p] === '"' || css[p] === "'")) {
      q = css[p]!;
      p++;
    }
    const vStart = p;
    while (p < n && (q ? css[p] !== q : css[p] !== ')')) p++;
    const raw = css.slice(vStart, p).trim();
    const next = isDisallowedExternalUrl(raw) ? 'data:,' : rewriteHtmlAttrUrl(raw, host);
    out += `${q}${next}${q && p < n ? q : ''}`;
    if (q && p < n) p++;
    while (p < n && css[p] !== ')') p++;
    if (p < n) {
      out += ')';
      p++;
    }
    i = p;
  }
  return out;
}

function rewriteCssImageSetCalls(css: string, host: string): string {
  const lower = css.toLowerCase();
  const n = css.length;
  let out = '';
  let i = 0;
  while (i < n) {
    const idx = lower.indexOf('image-set(', i);
    if (idx < 0) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, idx + 10);
    let p = idx + 10;
    let depth = 1;
    while (p < n && depth > 0) {
      const ch = css[p]!;
      if (ch === '(') {
        depth++;
        out += ch;
        p++;
      } else if (ch === ')') {
        depth--;
        out += ch;
        p++;
      } else if ((ch === '"' || ch === "'") && depth === 1) {
        const q = ch;
        const vStart = ++p;
        while (p < n && css[p] !== q) p++;
        const raw = css.slice(vStart, p).trim();
        const isUrlLike = raw.startsWith('/') || /^https?:\/\//i.test(raw);
        const next = isUrlLike ? (isDisallowedExternalUrl(raw) ? 'data:,' : rewriteHtmlAttrUrl(raw, host)) : raw;
        out += `${q}${next}${p < n ? q : ''}`;
        if (p < n) p++;
      } else {
        out += ch;
        p++;
      }
    }
    i = p;
  }
  return out;
}

function stripAccessCookies(cookieHeader: string): string {
  const kept: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const name = (eq < 0 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    if (name === 'cf_authorization' || name === 'cf_appsession' || name.startsWith('cf_') || name === WV2_HOST_COOKIE)
      continue;
    kept.push(trimmed);
  }
  return kept.join('; ');
}

function readCookieValue(cookieHeader: string, cookieName: string): string | null {
  const target = cookieName.toLowerCase();
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim().toLowerCase() === target) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return null;
}

/** Static same-origin bootstrap script served at `/_wv2-bridge.js` inside every proxied WebView2 iframe. */
export const WV2_BRIDGE_SCRIPT = `(function () {
  var cs = document.currentScript;
  var host = (cs && cs.getAttribute('data-wv2-host')) || '';
  var assetPrefix = (cs && cs.getAttribute('data-wv2-asset-prefix')) || '';
  var prefix = '/_wv2/';
  var allowed = ${JSON.stringify(ALLOWED_HOST_SUFFIXES)};

  if (assetPrefix) {
    var cleanPrefix = assetPrefix.replace(/\\/+$/, '');
    globalThis.TURBOPACK_CHUNK_BASE_PATH = cleanPrefix + '/_next/';
    window.__webpack_public_path__ = cleanPrefix + '/_next/';
  }

  var inHistoryState = 0;
  if (window.History && window.History.prototype) {
    ['pushState', 'replaceState'].forEach(function (fnName) {
      var origFn = window.History.prototype[fnName];
      if (typeof origFn === 'function') {
        window.History.prototype[fnName] = function () {
          inHistoryState++;
          try {
            return origFn.apply(this, arguments);
          } finally {
            inHistoryState--;
          }
        };
      }
    });
  }

  var hostPrefix = host ? prefix + host : '';
  if (hostPrefix && window.location.pathname.startsWith(hostPrefix)) {
    var upstreamPath = window.location.pathname.slice(hostPrefix.length) || '/';
    inHistoryState++;
    try {
      window.history.replaceState(window.history.state, '', upstreamPath + window.location.search + window.location.hash);
    } catch (_) {
    } finally {
      inHistoryState--;
    }
  }

  var pageUnloading = false;
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', function () { pageUnloading = true; });
    window.addEventListener('pageshow', function () { pageUnloading = false; });
  }

  function isAllowedHost(h) {
    h = String(h || '').toLowerCase();
    for (var i = 0; i < allowed.length; i++) {
      var s = allowed[i];
      if (h === s || h.endsWith('.' + s)) return true;
    }
    return false;
  }

  if (host && window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener('navigate', function (ev) {
      if (inHistoryState > 0 || !ev || !ev.cancelable || ev.hashChange || ev.downloadRequest || ev.formData) return;
      var dest = ev.destination && ev.destination.url;
      if (typeof dest !== 'string' || !dest) return;
      try {
        var u = new URL(dest);
        var isHttp = u.protocol === 'https:' || u.protocol === 'http:';
        if (!isHttp) return;
        var target = null;
        if (u.origin === window.location.origin) {
          if (u.pathname.startsWith(prefix) || u.pathname === '/_wv2-bridge.js') return;
          target = prefix + host + u.pathname + u.search + u.hash;
        } else if (isAllowedHost(u.hostname)) {
          target = prefix + u.hostname.toLowerCase() + u.pathname + u.search + u.hash;
        }
        if (!target) return;
        ev.preventDefault();
        if (ev.navigationType === 'replace' || ev.navigationType === 'reload') {
          window.location.replace(target);
        } else {
          window.location.assign(target);
        }
      } catch (_) {}
    });
  }

  function isDisallowedExternal(raw) {
    if (typeof raw !== 'string') return false;
    var s = raw.trim();
    if (!s) return false;
    if (s.startsWith('//')) s = 'https:' + s;
    if (!/^https?:\\/\\//i.test(s)) return false;
    try {
      var u = new URL(s);
      if (u.origin === window.location.origin) return false;
      return !isAllowedHost(u.hostname);
    } catch (_) {
      return true;
    }
  }

  function rewriteUrl(raw) {
    if (typeof raw !== 'string') return raw;
    var s = raw.trim();
    var sl = s.toLowerCase();
    if (!s || s[0] === '#' || s.startsWith(prefix) || s === '/_wv2-bridge.js' || sl.startsWith('data:') || sl.startsWith('blob:') || sl.startsWith('javascript:') || sl.startsWith('vbscript:') || sl.startsWith('mailto:') || sl.startsWith('tel:')) return raw;
    if (s.startsWith('//')) s = 'https:' + s;
    if (s[0] === '/' && host) return prefix + host + s;
    if (/^https?:\\/\\//i.test(s)) {
      try {
        var u = new URL(s);
        if (u.origin === window.location.origin) {
          if (u.pathname.startsWith(prefix) || u.pathname === '/_wv2-bridge.js') return raw;
          if (host) return prefix + host + u.pathname + u.search + u.hash;
        }
        if (isAllowedHost(u.hostname)) return prefix + u.hostname.toLowerCase() + u.pathname + u.search + u.hash;
      } catch (_) {}
      return raw;
    }
    if (host && !/^[a-z][a-z0-9+.-]*:/i.test(s)) {
      try {
        var curPath = window.location.pathname || '/';
        if (hostPrefix && curPath.startsWith(hostPrefix)) curPath = curPath.slice(hostPrefix.length) || '/';
        var rel = new URL(s, 'https://' + host + curPath);
        return prefix + host + rel.pathname + rel.search + rel.hash;
      } catch (_) {}
    }
    return raw;
  }

  function isWs(c) {
    return c === ' ' || c === '\\t' || c === '\\n' || c === '\\r' || c === '\\f';
  }

  function rewriteSrcsetVal(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return raw;
    var n = raw.length, out = [], i = 0;
    while (i < n) {
      while (i < n && (isWs(raw[i]) || raw[i] === ',')) i++;
      if (i >= n) break;
      var uStart = i;
      while (i < n && !isWs(raw[i])) i++;
      var urlPart = raw.slice(uStart, i);
      var desc = '';
      if (urlPart.endsWith(',')) {
        while (urlPart.endsWith(',')) urlPart = urlPart.slice(0, -1);
      } else {
        var dStart = i, parens = 0;
        while (i < n) {
          var ch = raw[i];
          if (ch === '(') parens++;
          else if (ch === ')' && parens > 0) parens--;
          else if (ch === ',' && parens === 0) break;
          i++;
        }
        desc = raw.slice(dStart, i).trimEnd();
        if (i < n && raw[i] === ',') i++;
      }
      if (!urlPart || isDisallowedExternal(urlPart)) continue;
      out.push(rewriteUrl(urlPart) + desc);
    }
    return out.join(', ');
  }

  function hasCssUrl(raw) {
    if (typeof raw !== 'string' || raw.length < 4) return false;
    var low = raw.toLowerCase();
    return low.indexOf('url(') >= 0 || low.indexOf('image-set(') >= 0;
  }

  function rewriteCssUrlCalls(raw) {
    var low = raw.toLowerCase();
    if (low.indexOf('url(') < 0) return raw;
    var out = '', i = 0, n = raw.length;
    while (i < n) {
      var idx = low.indexOf('url(', i);
      if (idx < 0) { out += raw.slice(i); break; }
      out += raw.slice(i, idx + 4);
      var p = idx + 4;
      while (p < n && isWs(raw[p])) p++;
      var q = (p < n && (raw[p] === '"' || raw[p] === "'")) ? raw[p++] : '';
      var vs = p;
      while (p < n && (q ? raw[p] !== q : raw[p] !== ')')) p++;
      var rawU = raw.slice(vs, p).trim();
      var nextU = isDisallowedExternal(rawU) ? 'data:,' : rewriteUrl(rawU);
      out += q + nextU + (q && p < n ? q : '');
      if (q && p < n) p++;
      while (p < n && raw[p] !== ')') p++;
      if (p < n) { out += ')'; p++; }
      i = p;
    }
    return out;
  }

  function rewriteCssImageSetCalls(raw) {
    var low = raw.toLowerCase();
    if (low.indexOf('image-set(') < 0) return raw;
    var out = '', i = 0, n = raw.length;
    while (i < n) {
      var idx = low.indexOf('image-set(', i);
      if (idx < 0) { out += raw.slice(i); break; }
      out += raw.slice(i, idx + 10);
      var p = idx + 10, depth = 1;
      while (p < n && depth > 0) {
        var ch = raw[p];
        if (ch === '(') { depth++; out += ch; p++; }
        else if (ch === ')') { depth--; out += ch; p++; }
        else if ((ch === '"' || ch === "'") && depth === 1) {
          var q = ch, vs = ++p;
          while (p < n && raw[p] !== q) p++;
          var rawU = raw.slice(vs, p).trim();
          var isUrlLike = rawU.startsWith('/') || /^https?:\\/\\//i.test(rawU);
          var nextU = isUrlLike ? (isDisallowedExternal(rawU) ? 'data:,' : rewriteUrl(rawU)) : rawU;
          out += q + nextU + (p < n ? q : '');
          if (p < n) p++;
        } else { out += ch; p++; }
      }
      i = p;
    }
    return out;
  }

  function rewriteCssUrls(raw) {
    if (typeof raw !== 'string' || !hasCssUrl(raw)) return raw;
    return rewriteCssImageSetCalls(rewriteCssUrlCalls(raw));
  }

  function patchProp(proto, prop, fn, blockExternal) {
    if (!proto) return;
    try {
      var desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (desc && typeof desc.set === 'function') {
        Object.defineProperty(proto, prop, {
          configurable: true,
          enumerable: desc.enumerable,
          get: desc.get,
          set: function (v) {
            var sv = String(v);
            if (blockExternal && isDisallowedExternal(sv)) return;
            desc.set.call(this, fn(sv));
          }
        });
      }
    } catch (_) {}
  }

  patchProp(window.HTMLScriptElement && window.HTMLScriptElement.prototype, 'src', rewriteUrl, true);
  patchProp(window.HTMLLinkElement && window.HTMLLinkElement.prototype, 'href', rewriteUrl, true);
  patchProp(window.HTMLLinkElement && window.HTMLLinkElement.prototype, 'imageSrcset', rewriteSrcsetVal, false);
  patchProp(window.HTMLImageElement && window.HTMLImageElement.prototype, 'src', rewriteUrl, true);
  patchProp(window.HTMLImageElement && window.HTMLImageElement.prototype, 'srcset', rewriteSrcsetVal, false);
  patchProp(window.HTMLMediaElement && window.HTMLMediaElement.prototype, 'src', rewriteUrl, true);
  patchProp(window.HTMLSourceElement && window.HTMLSourceElement.prototype, 'src', rewriteUrl, true);
  patchProp(window.HTMLSourceElement && window.HTMLSourceElement.prototype, 'srcset', rewriteSrcsetVal, false);
  patchProp(window.HTMLIFrameElement && window.HTMLIFrameElement.prototype, 'src', rewriteUrl, true);
  patchProp(window.HTMLFormElement && window.HTMLFormElement.prototype, 'action', rewriteUrl, false);

  function upperTag(el) {
    return el && el.tagName ? String(el.tagName).toUpperCase() : '';
  }

  function rewriteAttrValue(el, attrName, value) {
    var ln = String(attrName || '').toLowerCase();
    var col = ln.indexOf(':');
    if (col >= 0) ln = ln.slice(col + 1);
    var v = String(value);
    if (ln === 'src' || ln === 'poster' || ln === 'action' || (ln === 'href' && upperTag(el) !== 'A')) {
      if (isDisallowedExternal(v)) return null;
      return rewriteUrl(v);
    }
    if (ln === 'srcset' || ln === 'imagesrcset') return rewriteSrcsetVal(v);
    if (ln === 'style' && hasCssUrl(v)) return rewriteCssUrls(v);
    return v;
  }

  var origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    var next = rewriteAttrValue(this, name, value);
    if (next === null) return;
    return origSetAttr.call(this, name, next);
  };

  var origSetAttrNS = Element.prototype.setAttributeNS;
  if (typeof origSetAttrNS === 'function') {
    Element.prototype.setAttributeNS = function (ns, name, value) {
      var next = rewriteAttrValue(this, name, value);
      if (next === null) return;
      return origSetAttrNS.call(this, ns, name, next);
    };
  }

  var origCssSetProp = window.CSSStyleDeclaration && CSSStyleDeclaration.prototype && CSSStyleDeclaration.prototype.setProperty;
  if (typeof origCssSetProp === 'function') {
    CSSStyleDeclaration.prototype.setProperty = function (prop, val, prio) {
      if (typeof val === 'string' && hasCssUrl(val)) val = rewriteCssUrls(val);
      return origCssSetProp.call(this, prop, val, prio);
    };
  }
  if (window.CSSStyleDeclaration && CSSStyleDeclaration.prototype) {
    patchProp(CSSStyleDeclaration.prototype, 'cssText', rewriteCssUrls, false);
    patchProp(CSSStyleDeclaration.prototype, 'backgroundImage', rewriteCssUrls, false);
    patchProp(CSSStyleDeclaration.prototype, 'background', rewriteCssUrls, false);
  }
  if (window.CSSStyleProperties && window.CSSStyleProperties.prototype) {
    patchProp(window.CSSStyleProperties.prototype, 'backgroundImage', rewriteCssUrls, false);
    patchProp(window.CSSStyleProperties.prototype, 'background', rewriteCssUrls, false);
  }

  // Chromium exposes camelCase CSS properties (e.g. el.style.backgroundImage) as own named-interceptor
  // properties on each CSSStyleDeclaration instance rather than on CSSStyleDeclaration.prototype.
  // Wrap .style via a WeakMap-cached Proxy so every React/DOM style assignment is rewritten before fetch.
  var styleProxyMap = typeof WeakMap === 'function' ? new WeakMap() : null;
  function wrapStyleObj(raw) {
    if (!raw || typeof raw !== 'object' || !styleProxyMap || typeof Proxy !== 'function') return raw;
    var cached = styleProxyMap.get(raw);
    if (cached) return cached;
    var p = new Proxy(raw, {
      get: function (target, prop) {
        var val = target[prop];
        if (typeof val === 'function') {
          if (prop === 'setProperty') {
            return function (k, v, prio) {
              if (typeof v === 'string' && hasCssUrl(v)) v = rewriteCssUrls(v);
              return origCssSetProp ? origCssSetProp.call(target, k, v, prio) : target.setProperty(k, v, prio);
            };
          }
          return val.bind(target);
        }
        return val;
      },
      set: function (target, prop, value) {
        if (typeof value === 'string' && hasCssUrl(value)) value = rewriteCssUrls(value);
        target[prop] = value;
        return true;
      }
    });
    styleProxyMap.set(raw, p);
    return p;
  }

  function patchStyleAccessor(proto) {
    if (!proto) return;
    try {
      var desc = Object.getOwnPropertyDescriptor(proto, 'style');
      if (desc && typeof desc.get === 'function') {
        Object.defineProperty(proto, 'style', {
          configurable: true,
          enumerable: desc.enumerable,
          get: function () { return wrapStyleObj(desc.get.call(this)); },
          set: typeof desc.set === 'function'
            ? function (v) { desc.set.call(this, typeof v === 'string' && hasCssUrl(v) ? rewriteCssUrls(v) : v); }
            : undefined
        });
      }
    } catch (_) {}
  }

  patchStyleAccessor(window.HTMLElement && window.HTMLElement.prototype);
  patchStyleAccessor(window.SVGElement && window.SVGElement.prototype);
  patchStyleAccessor(window.MathMLElement && window.MathMLElement.prototype);
  patchStyleAccessor(window.CSSStyleRule && window.CSSStyleRule.prototype);
  patchStyleAccessor(window.CSSFontFaceRule && window.CSSFontFaceRule.prototype);
  patchStyleAccessor(window.CSSKeyframeRule && window.CSSKeyframeRule.prototype);

  if (window.CSSStyleSheet && CSSStyleSheet.prototype) {
    var origInsertRule = CSSStyleSheet.prototype.insertRule;
    if (typeof origInsertRule === 'function') {
      CSSStyleSheet.prototype.insertRule = function (rule, idx) {
        if (typeof rule === 'string' && hasCssUrl(rule)) rule = rewriteCssUrls(rule);
        return arguments.length > 1 ? origInsertRule.call(this, rule, idx) : origInsertRule.call(this, rule);
      };
    }
    var origReplace = CSSStyleSheet.prototype.replace;
    if (typeof origReplace === 'function') {
      CSSStyleSheet.prototype.replace = function (text) {
        if (typeof text === 'string' && hasCssUrl(text)) text = rewriteCssUrls(text);
        return origReplace.call(this, text);
      };
    }
    var origReplaceSync = CSSStyleSheet.prototype.replaceSync;
    if (typeof origReplaceSync === 'function') {
      CSSStyleSheet.prototype.replaceSync = function (text) {
        if (typeof text === 'string' && hasCssUrl(text)) text = rewriteCssUrls(text);
        return origReplaceSync.call(this, text);
      };
    }
  }

  var textContentDesc = window.Node && Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
  var origTextContentSet = textContentDesc && typeof textContentDesc.set === 'function' ? textContentDesc.set : null;
  if (origTextContentSet) {
    try {
      Object.defineProperty(Node.prototype, 'textContent', {
        configurable: true,
        enumerable: textContentDesc.enumerable,
        get: textContentDesc.get,
        set: function (v) {
          if (upperTag(this) === 'STYLE' && typeof v === 'string' && hasCssUrl(v)) v = rewriteCssUrls(v);
          origTextContentSet.call(this, v);
        }
      });
    } catch (_) {}
  }

  var RAW_HTML_TAGS = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, TITLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  var innerHtmlDesc = window.Element && Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  var origInnerHtmlGet = innerHtmlDesc && typeof innerHtmlDesc.get === 'function' ? innerHtmlDesc.get : null;
  var origInnerHtmlSet = innerHtmlDesc && typeof innerHtmlDesc.set === 'function' ? innerHtmlDesc.set : null;

  function mayContainDynamicUrl(html) {
    var low = html.toLowerCase();
    return low.indexOf('url(') >= 0 || low.indexOf('image-set(') >= 0 || low.indexOf('http://') >= 0 || low.indexOf('https://') >= 0 || low.indexOf('src=') >= 0 || low.indexOf('href=') >= 0 || low.indexOf('srcset=') >= 0 || low.indexOf('imagesrcset=') >= 0 || low.indexOf('poster=') >= 0;
  }

  function sanitizeHtmlFragment(html) {
    if (!origInnerHtmlSet || !origInnerHtmlGet || typeof html !== 'string' || html.indexOf('<') < 0 || !mayContainDynamicUrl(html)) return html;
    try {
      var tpl = document.createElement('template');
      origInnerHtmlSet.call(tpl, html);
      var nodes = tpl.content.querySelectorAll('script,link,style,[src],[href],[srcset],[imagesrcset],[poster],[style]');
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        var tag = el.tagName;
        if (tag === 'STYLE') {
          var txt = el.textContent || '';
          if (hasCssUrl(txt) && origTextContentSet) origTextContentSet.call(el, rewriteCssUrls(txt));
          continue;
        }
        if (tag === 'SCRIPT') {
          var sSrc = el.getAttribute('src');
          if (sSrc !== null) {
            if (isDisallowedExternal(sSrc)) { el.remove(); continue; }
            origSetAttr.call(el, 'src', rewriteUrl(sSrc));
          }
          continue;
        }
        if (tag === 'LINK') {
          var lHref = el.getAttribute('href');
          if (lHref !== null) {
            if (isDisallowedExternal(lHref)) { el.remove(); continue; }
            origSetAttr.call(el, 'href', rewriteUrl(lHref));
          }
          var lIs = el.getAttribute('imagesrcset');
          if (lIs !== null) origSetAttr.call(el, 'imagesrcset', rewriteSrcsetVal(lIs));
          continue;
        }
        var urlAttrs = ['src', 'poster', 'action'];
        for (var j = 0; j < urlAttrs.length; j++) {
          var aName = urlAttrs[j];
          var aVal = el.getAttribute(aName);
          if (aVal !== null) {
            if (tag !== 'FORM' && isDisallowedExternal(aVal)) el.removeAttribute(aName);
            else origSetAttr.call(el, aName, rewriteUrl(aVal));
          }
        }
        if (tag !== 'A') {
          var hVal = el.getAttribute('href');
          if (hVal !== null) {
            if (isDisallowedExternal(hVal)) el.removeAttribute('href');
            else origSetAttr.call(el, 'href', rewriteUrl(hVal));
          }
        }
        var ssVal = el.getAttribute('srcset');
        if (ssVal !== null) origSetAttr.call(el, 'srcset', rewriteSrcsetVal(ssVal));
        var isVal = el.getAttribute('imagesrcset');
        if (isVal !== null) origSetAttr.call(el, 'imagesrcset', rewriteSrcsetVal(isVal));
        var stVal = el.getAttribute('style');
        if (stVal !== null && hasCssUrl(stVal)) origSetAttr.call(el, 'style', rewriteCssUrls(stVal));
      }
      return origInnerHtmlGet.call(tpl);
    } catch (_) {
      return html;
    }
  }

  if (origInnerHtmlSet && origInnerHtmlGet) {
    try {
      Object.defineProperty(Element.prototype, 'innerHTML', {
        configurable: true,
        enumerable: innerHtmlDesc.enumerable,
        get: origInnerHtmlGet,
        set: function (v) {
          if (typeof v === 'string') {
            var ut = upperTag(this);
            if (ut === 'STYLE') {
              if (hasCssUrl(v)) v = rewriteCssUrls(v);
            } else if (this instanceof HTMLElement && !RAW_HTML_TAGS[ut]) {
              v = sanitizeHtmlFragment(v);
            }
          }
          origInnerHtmlSet.call(this, v);
        }
      });
    } catch (_) {}
  }

  var origInsertAdjHtml = Element.prototype.insertAdjacentHTML;
  if (typeof origInsertAdjHtml === 'function') {
    Element.prototype.insertAdjacentHTML = function (pos, html) {
      if (typeof html === 'string' && this instanceof HTMLElement) html = sanitizeHtmlFragment(html);
      return origInsertAdjHtml.call(this, pos, html);
    };
  }

  function suppressUnloadTypeError(p) {
    return p && typeof p.catch === 'function'
      ? p.catch(function (err) {
          if (pageUnloading && err && err.name === 'TypeError') return new Promise(function () {});
          throw err;
        })
      : p;
  }

  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    var patchedFetch = function fetch(input, init) {
      var raw = typeof input === 'string' ? input : input instanceof URL ? input.href : (input && typeof input === 'object' && typeof input.url === 'string' ? input.url : '');
      if (isDisallowedExternal(raw)) return Promise.resolve(new Response(null, { status: 204 }));
      var next = rewriteUrl(raw);
      var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (hostPrefix && method !== 'GET' && method !== 'HEAD' && (next.startsWith(prefix) || next.startsWith(window.location.origin + prefix))) {
        // History exposes the upstream path without /_wv2/<host>/. Preserve the initiating face for API writes without forwarding its path or query.
        init = Object.assign({}, init, { referrer: window.location.origin + hostPrefix + '/' });
      }
      if (typeof input === 'string' || input instanceof URL) input = next;
      else if (raw && next !== raw) input = new Request(new URL(next, window.location.origin), input);
      return suppressUnloadTypeError(origFetch.call(window, input, init));
    };
    try {
      Object.defineProperty(patchedFetch, 'toString', {
        value: function () { return 'function fetch() { [native code] }'; },
        configurable: true,
      });
    } catch (_) {}
    window.fetch = patchedFetch;
  }

  if (window.Response && window.Response.prototype) {
    ['json', 'text', 'arrayBuffer', 'blob', 'bytes', 'formData'].forEach(function (m) {
      var origBodyFn = window.Response.prototype[m];
      if (typeof origBodyFn === 'function') {
        window.Response.prototype[m] = function () {
          return suppressUnloadTypeError(origBodyFn.apply(this, arguments));
        };
      }
    });
  }
  if (window.ReadableStreamDefaultReader && window.ReadableStreamDefaultReader.prototype) {
    var origReaderRead = window.ReadableStreamDefaultReader.prototype.read;
    if (typeof origReaderRead === 'function') {
      window.ReadableStreamDefaultReader.prototype.read = function () {
        return suppressUnloadTypeError(origReaderRead.apply(this, arguments));
      };
    }
  }

  function patchSandboxIframe(node) {
    if (!node || node.tagName !== 'IFRAME') return;
    try {
      var cw = node.contentWindow;
      if (cw && cw !== window && typeof window.fetch === 'function') {
        cw.fetch = window.fetch;
      }
    } catch (_) {}
  }

  function rewriteStyleTextChild(parent, child) {
    if (upperTag(parent) === 'STYLE' && child && child.nodeType === 3 && typeof child.nodeValue === 'string' && hasCssUrl(child.nodeValue)) {
      child.nodeValue = rewriteCssUrls(child.nodeValue);
    }
  }

  if (window.Node && Node.prototype) {
    var origAppendChild = Node.prototype.appendChild;
    if (typeof origAppendChild === 'function') {
      Node.prototype.appendChild = function (child) {
        rewriteStyleTextChild(this, child);
        var res = origAppendChild.call(this, child);
        patchSandboxIframe(child);
        return res;
      };
    }
    var origInsertBefore = Node.prototype.insertBefore;
    if (typeof origInsertBefore === 'function') {
      Node.prototype.insertBefore = function (child, ref) {
        rewriteStyleTextChild(this, child);
        var res = origInsertBefore.call(this, child, ref);
        patchSandboxIframe(child);
        return res;
      };
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    var origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      var raw = url instanceof URL ? url.href : String(url || '');
      if (isDisallowedExternal(raw)) return true;
      return origBeacon(rewriteUrl(raw), data);
    };
  }

  var origOpen = XMLHttpRequest.prototype.open;
  var origSetReqHdr = XMLHttpRequest.prototype.setRequestHeader;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    var raw = url instanceof URL ? url.href : (typeof url === 'string' ? url : '');
    if (isDisallowedExternal(raw)) {
      this.__wv2Blocked = true;
      return;
    }
    this.__wv2Blocked = false;
    var args = Array.prototype.slice.call(arguments);
    if (raw) args[1] = rewriteUrl(raw);
    return origOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.setRequestHeader = function () {
    if (this.__wv2Blocked) return;
    return origSetReqHdr.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this.__wv2Blocked) {
      var xhr = this;
      try {
        Object.defineProperty(xhr, 'readyState', { value: 4, configurable: true });
        Object.defineProperty(xhr, 'status', { value: 204, configurable: true });
        Object.defineProperty(xhr, 'statusText', { value: 'No Content', configurable: true });
        Object.defineProperty(xhr, 'responseText', { value: '', configurable: true });
        Object.defineProperty(xhr, 'response', { value: '', configurable: true });
      } catch (_) {}
      setTimeout(function () {
        try { if (typeof xhr.onreadystatechange === 'function') xhr.onreadystatechange(new Event('readystatechange')); } catch (_) {}
        try { if (typeof xhr.onload === 'function') xhr.onload(new ProgressEvent('load')); } catch (_) {}
        try { if (typeof xhr.onloadend === 'function') xhr.onloadend(new ProgressEvent('loadend')); } catch (_) {}
      }, 0);
      return;
    }
    return origSend.apply(this, arguments);
  };

  function unwrapProxyUrl(u) {
    try {
      var parsed = new URL(u, window.location.href);
      if (parsed.origin === window.location.origin && parsed.pathname.startsWith(prefix)) {
        var rest = parsed.pathname.slice(prefix.length);
        var sl = rest.indexOf('/');
        var h = sl < 0 ? rest : rest.slice(0, sl);
        var p = sl < 0 ? '/' : rest.slice(sl);
        if (isAllowedHost(h)) return 'https://' + h + p + parsed.search + parsed.hash;
      } else if (parsed.origin === window.location.origin && host && !parsed.pathname.startsWith(prefix)) {
        return 'https://' + host + parsed.pathname + parsed.search + parsed.hash;
      }
    } catch (_) {}
    return u;
  }

  var origWinOpen = window.open;
  window.open = function (url) {
    if (typeof url === 'string') {
      var realUrl = unwrapProxyUrl(url);
      if (/^https?:\\/\\//i.test(realUrl)) {
        try {
          window.parent.postMessage({ __wv2: 'new-window', url: realUrl }, window.location.origin);
          return null;
        } catch (_) {}
      }
    }
    return origWinOpen ? origWinOpen.apply(this, arguments) : null;
  };

  document.addEventListener('click', function (ev) {
    var el = ev.target;
    while (el && el.tagName !== 'A') el = el.parentElement;
    if (!el || !el.href) return;
    var rawHref = el.getAttribute('href') || '';
    if (el.target === '_blank' || (/^https?:\\/\\//i.test(rawHref) && !rawHref.startsWith(window.location.origin))) {
      ev.preventDefault();
      try {
        window.parent.postMessage({ __wv2: 'new-window', url: unwrapProxyUrl(el.href) }, window.location.origin);
      } catch (_) {}
    }
  }, true);

  document.addEventListener('click', function (ev) {
    if (ev.defaultPrevented) return;
    var el = ev.target;
    while (el && el.tagName !== 'A') el = el.parentElement;
    if (!el || !el.href || el.target === '_blank') return;
    var rawHref = el.getAttribute('href') || '';
    if (!rawHref || rawHref[0] === '#' || rawHref.startsWith(prefix)) return;
    var rewritten = rewriteUrl(rawHref);
    if (rewritten !== rawHref && rewritten.startsWith(prefix)) {
      ev.preventDefault();
      window.location.assign(rewritten);
    }
  }, false);

  document.addEventListener('submit', function (ev) {
    var form = ev.target;
    if (!form || upperTag(form) !== 'FORM' || !host) return;
    var rawAction = form.getAttribute('action');
    var effective = rawAction ? rawAction : (window.location.pathname + window.location.search);
    if (!effective || effective.startsWith(prefix)) return;
    var rewritten = rewriteUrl(effective);
    if (rewritten && rewritten.startsWith(prefix) && rewritten !== rawAction) {
      origSetAttr.call(form, 'action', rewritten);
    }
  }, true);

  var msgListeners = [];
  function unwrapHostValue(v) {
    if (typeof v !== 'string' || v.indexOf('/_wv2/') < 0) return v;
    return v.replace(/(?:https?:\\/\\/[^\\/,'"]+)?\\/_wv2\\/([a-z0-9.-]+)\\//gi, 'https://$1/');
  }
  function makeHostObj(hostName) {
    return new Proxy({}, {
      get: function (_t, prop) {
        if (prop === 'then' || prop === 'catch' || prop === 'finally' || prop === 'toJSON' || typeof prop === 'symbol') return undefined;
        return function () {
          var args = Array.prototype.slice.call(arguments).map(unwrapHostValue);
          try {
            window.parent.postMessage({ __wv2: 'message', payload: JSON.stringify({ hostObject: hostName, method: String(prop), args: args }) }, window.location.origin);
          } catch (_) {}
          return Promise.resolve(null);
        };
      },
      set: function (_t, prop, value) {
        if (typeof prop === 'symbol') return true;
        try {
          window.parent.postMessage({ __wv2: 'host-set', host: hostName, prop: String(prop), value: unwrapHostValue(value) }, window.location.origin);
        } catch (_) {}
        return true;
      }
    });
  }
  var hostProxy = new Proxy({}, {
    get: function (_t, name) {
      if (name === 'then' || name === 'catch' || name === 'finally' || name === 'toJSON' || typeof name === 'symbol') return undefined;
      if (name === 'sync') return hostProxy;
      if (name === 'options') return {};
      return makeHostObj(String(name));
    }
  });

  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: function (msg) {
      var payload = typeof msg === 'string' ? msg : JSON.stringify(msg);
      window.parent.postMessage({ __wv2: 'message', payload: payload }, window.location.origin);
    },
    addEventListener: function (type, fn) {
      if (type === 'message' && typeof fn === 'function') msgListeners.push(fn);
    },
    removeEventListener: function (type, fn) {
      if (type !== 'message') return;
      msgListeners = msgListeners.filter(function (f) { return f !== fn; });
    },
    hostObjects: hostProxy,
  };

  window.addEventListener('message', function (ev) {
    if (ev.origin !== window.location.origin || !ev.data || typeof ev.data !== 'object') return;
    var d = ev.data;
    if (d.__wv2 === 'post') {
      var parsed = d.payload;
      try { parsed = JSON.parse(d.payload); } catch (_) {}
      for (var i = 0; i < msgListeners.length; i++) {
        try { msgListeners[i]({ data: parsed }); } catch (_) {}
      }
    } else if (d.__wv2 === 'exec') {
      var resJson = 'null';
      try {
        var val = (0, eval)(String(d.script || ''));
        resJson = val === undefined ? 'null' : JSON.stringify(val);
      } catch (err) {
        resJson = JSON.stringify({ error: String(err && err.message ? err.message : err) });
      }
      window.parent.postMessage({ __wv2: 'exec-result', seq: d.seq | 0, payload: resJson }, window.location.origin);
    }
  });
})();
`;

export function handleWv2BridgeScript(): Response {
  const h = baseRelayHeaders();
  h.set('Content-Type', 'text/javascript; charset=utf-8');
  h.set('Cache-Control', 'no-cache');
  return new Response(WV2_BRIDGE_SCRIPT, { status: 200, headers: h });
}

/** Pre-attempt delays: a GET/HEAD gets 2 retries after 150 ms and 400 ms; every other method gets one attempt. */
const WV2_ATTEMPT_DELAYS_MS = [0, 150, 400];
const WV2_RETRY_STATUS = new Set([502, 503, 504]);
/**
 * Bounds each attempt until its response headers arrive; the body stream is not bounded, so long downloads complete.
 * A setTimeout-driven AbortController is used instead of AbortSignal.timeout() so fake timers can drive the deadline in tests.
 */
const WV2_ATTEMPT_TIMEOUT_MS = 12000;

/** The body of an upstream HTML or CSS document as text, or null when it is over WV2_MAX_REWRITE_BYTES (DLV-11). */
async function readRewritableText(upstream: Response): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  const total = await readCappedBody(upstream.body, WV2_MAX_REWRITE_BYTES, (chunk) => {
    chunks.push(chunk);
  });
  if (total === null) return null;
  const decoder = new TextDecoder();
  let text = '';
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/** Bot-detection helper paths (upstream path) that a WebView2 page requests. The upstream answers them with 404, so they are closed with 204 and never sent upstream. */
const WV2_CLOSED_UPSTREAM_PREFIXES: readonly string[] = ['/cdn-cgi/challenge-platform/', '/cdn-cgi/beacon/'];

/** The WebView2 page's backoffice API path (upstream path, GET or HEAD). The page's login check reads it with fetch().json(), and its JSONP loader runs it as a <script>; the upstream answers 404 to both, so it is answered here and never sent upstream. */
const WV2_BACKOFFICE_STUB_PATH = '/api_proxy.php';
/** The fixed "not signed in" answer. The page's login check reads only `signedin` (and `owned` after a signed-in answer). */
const WV2_BACKOFFICE_STUB_JSON = '{"signedin":false}';
/** Names that match the identifier pattern but cannot name a function call. */
const JS_RESERVED_WORDS: ReadonlySet<string> = new Set(
  'await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield'.split(
    ' ',
  ),
);

function isJsIdentifier(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !JS_RESERVED_WORDS.has(name);
}

/**
 * A <script> load (Sec-Fetch-Dest: script) gets the answer as a call to the callback named by the query, or an empty script when that name is not a JavaScript identifier.
 * Any other request (fetch) gets the JSON, so fetch().json() reads it. The query never reaches the body except as a validated callback name.
 */
function wv2BackofficeStubResponse(request: Request, method: string, upstreamUrl: URL): Response {
  const h = baseRelayHeaders();
  const dest = (request.headers.get('Sec-Fetch-Dest') ?? '').trim().toLowerCase();
  let body = WV2_BACKOFFICE_STUB_JSON;
  if (dest === 'script') {
    const callback = upstreamUrl.searchParams.get('callback') ?? '';
    // Leave version metadata unavailable. The page's JSONP timeout uses its own
    // installer metadata; feeding it the login object instead throws in JSON.parse.
    const versionInfo = upstreamUrl.searchParams.get('call') === 'get_version_info';
    body = !versionInfo && isJsIdentifier(callback) ? `${callback}(${WV2_BACKOFFICE_STUB_JSON});` : '';
    h.set('Content-Type', 'text/javascript; charset=utf-8');
  } else {
    h.set('Content-Type', 'application/json; charset=utf-8');
  }
  return new Response(method === 'HEAD' ? null : body, { status: 200, headers: h });
}

/**
 * Handles same-origin WebView2 reverse proxy requests (`/_wv2/<host>/<path>?<query>`). A top-level document is refused, and so is a request from another site (WEB-09).
 * Every response carries WV2_FRAME_CSP, refusals included, because the content is read as a frame (ADR-012 Stage 1).
 */
export async function handleWv2Proxy(request: Request, fetcher: FetchLike = fetch): Promise<Response> {
  const res = await proxyWv2Request(request, fetcher);
  res.headers.set('Content-Security-Policy', WV2_FRAME_CSP);
  return res;
}

async function proxyWv2Request(request: Request, fetcher: FetchLike): Promise<Response> {
  const reqUrl = new URL(request.url);
  const parsed = parseWv2ProxyPath(reqUrl.pathname, reqUrl.search);
  if (!parsed) return relayError(403, 'disallowed WebView2 proxy target');
  if ((request.headers.get('Sec-Fetch-Dest') ?? '').trim().toLowerCase() === 'document') {
    return relayError(403, 'top-level WebView2 proxy document blocked');
  }
  const sfs = request.headers.get('Sec-Fetch-Site');
  if (sfs !== null && sfs !== 'same-origin' && sfs !== 'none') {
    return relayError(403, 'cross-site WebView2 proxy request blocked');
  }
  const origin = request.headers.get('Origin');
  if (origin !== null && !isSameHostOrigin(origin, reqUrl)) {
    return relayError(403, 'cross-origin WebView2 proxy request blocked');
  }

  const method = request.method.toUpperCase();
  if (!ALLOWED_METHODS.has(method)) return relayError(405, 'method not allowed');
  if (WV2_CLOSED_UPSTREAM_PREFIXES.some((prefix) => parsed.url.pathname.startsWith(prefix))) {
    return new Response(null, { status: 204, headers: baseRelayHeaders() });
  }
  if (parsed.url.pathname === WV2_BACKOFFICE_STUB_PATH && (method === 'GET' || method === 'HEAD')) {
    return wv2BackofficeStubResponse(request, method, parsed.url);
  }

  // A same-origin proxy fetch reports the app's Origin, not the upstream document's. When the bridge supplies a proxied referrer, translate that source
  // rather than claiming the API's own origin. The referrer is only used after the request origin and destination have passed the checks above.
  let sourceOrigin = parsed.url.origin;
  const referer = request.headers.get('Referer');
  if (origin && referer && method !== 'GET' && method !== 'HEAD') {
    try {
      const ref = new URL(referer);
      if (ref.origin === reqUrl.origin) {
        sourceOrigin = parseWv2ProxyPath(ref.pathname, '')?.url.origin ?? sourceOrigin;
      }
    } catch {
      /* Not a proxied document. */
    }
  }
  const upHeaders = new Headers();
  request.headers.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (STRIP_REQ_HEADERS.has(lk) || lk.startsWith('cf-') || lk.startsWith('x-forwarded-')) return;
    if (lk === 'referer' || lk === 'origin') return;
    if (lk === 'cookie') {
      const filtered = stripAccessCookies(v);
      if (filtered) upHeaders.set('cookie', filtered);
      return;
    }
    upHeaders.set(lk, v);
  });
  upHeaders.set('Origin', sourceOrigin);
  upHeaders.set('Referer', `${sourceOrigin}/`);
  if (!upHeaders.has('user-agent')) {
    upHeaders.set('user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0.0.0');
  }

  let bodyBytes: Uint8Array | null = null;
  if (method !== 'GET' && method !== 'HEAD') {
    bodyBytes = new Uint8Array(await request.arrayBuffer());
    if (bodyBytes.byteLength > NET_MAX_REQ_BYTES) return relayError(413, 'request body too large');
  }

  const attemptDelays = method === 'GET' || method === 'HEAD' ? WV2_ATTEMPT_DELAYS_MS : [0];
  let upstream: Response | null = null;
  let failure: unknown = new Error('request aborted');
  for (const [i, delayMs] of attemptDelays.entries()) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (request.signal.aborted) break;
    const attemptTimeout = new AbortController();
    const timer = setTimeout(() => attemptTimeout.abort(), WV2_ATTEMPT_TIMEOUT_MS);
    try {
      const init: RequestInit = {
        method,
        headers: upHeaders,
        redirect: 'manual',
        signal: AbortSignal.any([request.signal, attemptTimeout.signal]),
      };
      if (bodyBytes !== null) init.body = bodyBytes.slice().buffer as ArrayBuffer;
      const response = await fetcher(parsed.url.toString(), init);
      if (i < attemptDelays.length - 1 && WV2_RETRY_STATUS.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      upstream = response;
    } catch (e) {
      failure = e;
      if (request.signal.aborted) break;
    } finally {
      clearTimeout(timer);
    }
    if (upstream) break;
  }
  if (!upstream) {
    return relayError(502, `upstream WebView2 fetch failed: ${String((failure as Error)?.message ?? failure)}`);
  }

  const outHeaders = new Headers();
  upstream.headers.forEach((val, key) => {
    const lk = key.toLowerCase();
    if (STRIP_WV2_RESP_HEADERS.has(lk)) return;
    if (lk === 'location') {
      try {
        const resolved = new URL(val, parsed.url);
        const proxied = toWv2ProxyUrl(resolved.toString());
        if (proxied) outHeaders.set('Location', proxied);
      } catch {
        /* drop malformed redirect */
      }
      return;
    }
    if (lk === 'refresh') {
      const rewrittenRefresh = rewriteRefreshValue(val, parsed.url);
      if (rewrittenRefresh) outHeaders.set('Refresh', rewrittenRefresh);
      return;
    }
    outHeaders.set(key, val);
  });

  // Preserve Set-Cookie scoped tightly to /_wv2/<host>/
  const getSetCookie = (upstream.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = typeof getSetCookie === 'function' ? getSetCookie.call(upstream.headers) : [];
  const isHttps = reqUrl.protocol === 'https:';
  for (const ck of cookies) {
    const rewritten = rewriteSetCookie(ck, parsed.host, isHttps);
    if (rewritten) outHeaders.append('Set-Cookie', rewritten);
  }

  // Mandatory COEP + CORP headers so parent top-level COOP/COEP + SharedArrayBuffer remain intact.
  outHeaders.set('Cross-Origin-Embedder-Policy', 'require-corp');
  outHeaders.set('Cross-Origin-Resource-Policy', 'same-origin');
  outHeaders.set('X-Robots-Tag', 'noindex, nofollow');
  outHeaders.set('X-Content-Type-Options', 'nosniff');

  if (isRedirectStatus(upstream.status) || method === 'HEAD') {
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }

  const ct = (upstream.headers.get('content-type') ?? '').toLowerCase();
  if (ct.includes('text/html')) {
    const rawHtml = await readRewritableText(upstream);
    if (rawHtml === null) return relayError(502, 'upstream WebView2 document is over the rewrite size cap');
    const rewritten = rewriteWv2Html(rawHtml, parsed.host, parsed.url);
    outHeaders.append(
      'Set-Cookie',
      `${WV2_HOST_COOKIE}=${parsed.host}; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`,
    );
    outHeaders.set('Cache-Control', 'private, no-store');
    return new Response(rewritten, { status: upstream.status, headers: outHeaders });
  }
  if (ct.includes('text/css')) {
    const rawCss = await readRewritableText(upstream);
    if (rawCss === null) return relayError(502, 'upstream WebView2 stylesheet is over the rewrite size cap');
    const rewritten = rewriteWv2Css(rawCss, parsed.host);
    return new Response(rewritten, { status: upstream.status, headers: outHeaders });
  }
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}

/**
 * Server-side safety net for same-origin WebView2 iframes whose client navigation escaped `/_wv2/<host>/`
 * onto Worker root (e.g. non-Navigation-API browsers or cross-document Back/Forward after `history.replaceState`).
 * Only triggers for `Sec-Fetch-Dest: iframe` + `Sec-Fetch-Site: same-origin` with a strictly allowlisted upstream host.
 */
export function maybeRedirectEscapedWv2Iframe(request: Request, url: URL): Response | null {
  if ((request.headers.get('Sec-Fetch-Dest') ?? '').trim().toLowerCase() !== 'iframe') return null;
  if ((request.headers.get('Sec-Fetch-Site') ?? '').trim().toLowerCase() !== 'same-origin') return null;
  if (
    url.pathname.startsWith(WV2_PREFIX) ||
    url.pathname === WV2_BRIDGE_PATH ||
    url.pathname === NET_RELAY_PATH ||
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/static/') ||
    url.pathname === '/__perf' ||
    url.pathname.startsWith('/__perf/')
  ) {
    return null;
  }

  let host: string | null = null;
  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      const refUrl = new URL(referer);
      if (refUrl.origin === url.origin && refUrl.pathname.startsWith(WV2_PREFIX)) {
        host = parseWv2ProxyPath(refUrl.pathname, '')?.host ?? null;
      }
    } catch {
      /* ignore malformed referer */
    }
  }
  if (!host) {
    const rawCookieHost = readCookieValue(request.headers.get('Cookie') ?? '', WV2_HOST_COOKIE);
    if (rawCookieHost && isAllowedUpstreamHost(rawCookieHost)) {
      host = rawCookieHost.trim().toLowerCase();
    }
  }
  if (!host) return null;

  const target = toWv2ProxyUrl(`https://${host}${url.pathname}${url.search}`);
  if (!target) return null;

  const h = new Headers();
  h.set('Location', target);
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  h.set('X-Robots-Tag', 'noindex, nofollow');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Content-Security-Policy', WV2_FRAME_CSP);
  h.set('Cache-Control', 'no-store');
  return new Response(null, { status: 307, headers: h });
}
