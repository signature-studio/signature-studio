// The Worker's /_wv2/ route (app/worker/index.ts) with the real checkAccess(): Access comes first and stays fail-closed, and behind a valid token the
// Sec-Fetch-Site and document judgements of handleWv2Proxy refuse before anything is fetched upstream (ADR-012 Stage 1). The Access signing keys are
// served by a stubbed fetch, so the test needs no network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearJwksCache } from '../../worker/access.ts';
import { claimsFor, makeKey, signJwt, type TestKey } from '../helpers/jwt.ts';

const WORKER = '../../worker/index.ts';
const worker = (
  (await import(/* @vite-ignore */ WORKER)) as {
    default: { fetch: (request: Request, env: object) => Promise<Response> };
  }
).default;

const TEAM = 'test-team.example.com';
const AUD = 'aud-tag-0123456789abcdef';
const CERTS = 'https://access-keys.example.invalid/cdn-cgi/access/certs';
const PAGE = 'https://app.example.invalid/_wv2/sounds.cloud.image-line.com/fl-studio';
const ENV = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_CERTS_URL: CERTS };

let key: TestKey;
let token: string;
let upstream: string[];

beforeEach(async () => {
  clearJwksCache();
  key = await makeKey('kid-wv2-route');
  token = await signJwt(key, claimsFor(TEAM, AUD, Math.floor(Date.now() / 1000)));
  upstream = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === CERTS)
        return new Response(JSON.stringify({ keys: [key.jwk] }), { headers: { 'Content-Type': 'application/json' } });
      upstream.push(url);
      return new Response('<!doctype html><html><head></head><body>ok</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const send = (env: object, headers: Record<string, string>, method = 'GET') =>
  worker.fetch(new Request(PAGE, { method, body: method === 'GET' ? undefined : 'x', headers }), env);
const signed = () => ({ 'Cf-Access-Jwt-Assertion': token });

describe('Worker /_wv2/ route: Access first, then the same-origin judgements (ADR-012 Stage 1)', () => {
  it('stays fail-closed: without the Access configuration the route answers 403 and nothing is fetched', async () => {
    const r = await send({}, { ...signed(), 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain('ACCESS_TEAM_DOMAIN');
    expect(upstream).toEqual([]);
  });

  it('without a token the route answers 403 even for a same-origin frame', async () => {
    const r = await send(ENV, { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' });
    expect(r.status).toBe(403);
    expect(upstream).toEqual([]);
  });

  it('with a valid token, a same-origin frame request passes through to the upstream', async () => {
    const headers = {
      ...signed(),
      'Sec-Fetch-Dest': 'iframe',
      'Sec-Fetch-Site': 'same-origin',
      Origin: 'https://app.example.invalid',
    };
    const r = await send(ENV, headers);
    expect(r.status).toBe(200);
    expect(upstream).toEqual(['https://sounds.cloud.image-line.com/fl-studio']);
  });

  it.each([
    ['GET', { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'cross-site' }],
    ['POST', { 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'cross-site' }],
    ['PUT', { 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'cross-site' }],
    ['DELETE', { 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'cross-site' }],
  ])('with a valid token, refuses a cross-site %s with 403 and fetches nothing upstream', async (method, extra) => {
    const r = await send(ENV, { ...signed(), ...extra }, method);
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('cross-site WebView2 proxy request blocked');
    expect(upstream).toEqual([]);
  });

  it('with a valid token, refuses a same-origin top-level document with 403', async () => {
    const r = await send(ENV, { ...signed(), 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'same-origin' });
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('top-level WebView2 proxy document blocked');
    expect(upstream).toEqual([]);
  });
});
