// The Worker's answers when its storage or its static assets fail, or are not bound (D-05), and the default-manifest answers that need a fake bucket (D-08: an ETag race, an inflated size over the limit).
// Access is passed here (its checks are tested behind wrangler in test/worker/worker.test.ts); the bucket and the static assets are fakes that fail on purpose.
import zlib from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { FIXTURE, MANIFEST_REAL, MANIFEST_UNKNOWN_KIND, PRE_BR } from '../helpers/fixtures.ts';

vi.mock('../../worker/access.ts', () => ({ checkAccess: async () => ({ ok: true }) }));

// worker/index.ts is loaded by a path in a variable: tsconfig.test.json has no Workers types, and the Worker is type-checked by worker/tsconfig.json.
const WORKER = '../../worker/index.ts';
const worker = (
  (await import(/* @vite-ignore */ WORKER)) as {
    default: { fetch: (request: Request, env: object) => Promise<Response> };
  }
).default;

type Env = object;

const isolated = (r: Response): void => {
  expect(r.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  expect(r.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
  expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  expect(r.headers.get('x-robots-tag')).toContain('noindex');
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('cache-control')).toBe('no-store');
};

const meta = (key: string, size: number, extra: Record<string, unknown> = {}) => ({
  key,
  size,
  etag: 'e1',
  httpEtag: '"e1"',
  httpMetadata: {},
  ...extra,
});
const withBody = (m: ReturnType<typeof meta>, bytes: Buffer) => ({
  ...m,
  body: new Blob([new Uint8Array(bytes)]).stream(),
  arrayBuffer: async () => new Uint8Array(bytes).buffer,
});

const env = (bucket?: unknown, assets?: unknown): Env =>
  ({
    ...(bucket === undefined ? {} : { ASSETS_BUCKET: bucket }),
    ...(assets === undefined ? {} : { ASSETS: assets }),
  }) as unknown as Env;

const get = (path: string, e: Env, headers: Record<string, string> = {}): Promise<Response> =>
  worker.fetch(new Request(`https://worker.test${path}`, { headers }), e);

const brokenFetcher = { fetch: async () => Promise.reject(new Error('static assets are down')) };
const brokenBucket = {
  head: async () => Promise.reject(new Error('R2 is down')),
  get: async () => Promise.reject(new Error('R2 is down')),
};

describe('Worker: storage that fails answers 503 + Retry-After, with the isolation headers', () => {
  it('R2 head throws: 503, Retry-After 1, no body of the cause', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await get('/assets/blob.bin', env(brokenBucket, brokenFetcher));
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('1');
    isolated(r);
    expect(await r.text()).not.toContain('R2 is down');
  });
  it('R2 get throws after a head that worked: 503 with the same headers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bucket = {
      head: async () => meta('blob.bin', FIXTURE.blob.length),
      get: async () => Promise.reject(new Error('read failed')),
    };
    const r = await get('/assets/blob.bin', env(bucket, brokenFetcher));
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('1');
    isolated(r);
  });
  it('the default manifest: a failing read is a 503 too, not an unhandled 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bucket = {
      head: async () => meta('manifest.json', MANIFEST_REAL.length),
      get: async () => Promise.reject(new Error('read failed')),
    };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher));
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('1');
    isolated(r);
  });
  it('the static assets binding throws: 503 with the headers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await get('/index.html', env(brokenBucket, brokenFetcher));
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('1');
    isolated(r);
  });
});

describe('Worker: a binding that is missing is a 500 that says so, with the headers', () => {
  it('ASSETS_BUCKET not bound: /assets/ is 500 and never reaches R2', async () => {
    const r = await get('/assets/blob.bin', env(undefined, brokenFetcher));
    expect(r.status).toBe(500);
    expect(await r.text()).toContain('ASSETS_BUCKET');
    isolated(r);
  });
  it('ASSETS not bound: the app is 500 and says so', async () => {
    const r = await get('/index.html', env(brokenBucket, undefined));
    expect(r.status).toBe(500);
    expect(await r.text()).toContain('ASSETS');
    isolated(r);
  });
});

describe('Worker: the default manifest when its ETag changes or it is gone while it is read', () => {
  it('still there with another ETag (a deploy swapped it): 412 with Retry-After, not a 404 that says "not deployed"', async () => {
    const head = vi
      .fn()
      .mockResolvedValueOnce(meta('manifest.json', MANIFEST_REAL.length))
      .mockResolvedValueOnce(meta('manifest.json', MANIFEST_REAL.length, { etag: 'e2', httpEtag: '"e2"' }));
    const bucket = {
      head,
      get: async () => meta('manifest.json', MANIFEST_REAL.length, { etag: 'e2', httpEtag: '"e2"' }),
    };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher));
    expect(r.status).toBe(412);
    expect(r.headers.get('retry-after')).toBe('1');
    isolated(r);
  });
  it('really gone: 404 that says the real engine bundle is not in place', async () => {
    const bucket = {
      head: vi.fn().mockResolvedValueOnce(meta('manifest.json', MANIFEST_REAL.length)).mockResolvedValueOnce(null),
      get: async () => null,
    };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher));
    expect(r.status).toBe(404);
    expect(await r.text()).toContain('実エンジンのバンドルが未配置です');
    isolated(r);
  });
  it('a stand-in manifest is still refused (409) and its bytes are not served', async () => {
    const bucket = {
      head: async () => meta('manifest.json', MANIFEST_UNKNOWN_KIND.length),
      get: async () =>
        withBody(meta('manifest.json', MANIFEST_UNKNOWN_KIND.length), Buffer.from(MANIFEST_UNKNOWN_KIND)),
    };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher));
    expect(r.status).toBe(409);
    expect(await r.text()).not.toContain('"schema"');
  });
});

describe('Worker: a manifest is bounded while it is inflated', () => {
  it('an inflated size over 2 MiB is refused with 500 at the first chunk over the limit (the stored size is small)', async () => {
    const plain = Buffer.concat([
      Buffer.from('{"engine":{"kind":"signature-studio-v1"},"pad":"'),
      Buffer.alloc(3 * 1024 * 1024, 0x61),
      Buffer.from('"}'),
    ]);
    const gz = zlib.gzipSync(plain);
    const bucket = {
      head: async () => meta('manifest.json', gz.length, { httpMetadata: { contentEncoding: 'gzip' } }),
      get: async () => withBody(meta('manifest.json', gz.length, { httpMetadata: { contentEncoding: 'gzip' } }), gz),
    };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher), { 'accept-encoding': 'gzip' });
    expect(r.status).toBe(500);
    expect(await r.text()).toContain('大きすぎて検査できません');
    isolated(r);
  });
  it('a gzip body that does not inflate is 500 that says so', async () => {
    const bad = Buffer.from('this is not gzip');
    const bucket = {
      head: async () => meta('manifest.json', bad.length, { httpMetadata: { contentEncoding: 'gzip' } }),
      get: async () => withBody(meta('manifest.json', bad.length, { httpMetadata: { contentEncoding: 'gzip' } }), bad),
    };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher));
    expect(r.status).toBe(500);
    expect(await r.text()).toContain('gzip として展開できません');
  });
  it('a brotli-stored manifest cannot be inflated here: 500 that says so, for every client (the dev middleware refuses it the same way)', async () => {
    const br = zlib.brotliCompressSync(Buffer.from(MANIFEST_REAL));
    const m = meta('manifest.json', br.length, { httpMetadata: { contentEncoding: 'br' } });
    const bucket = { head: async () => m, get: async () => withBody(m, br) };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher), { 'accept-encoding': 'br' });
    expect(r.status).toBe(500);
    expect(await r.text()).toContain('Content-Encoding br の manifest は検査できません');
    isolated(r);
  });
  it('a gzip manifest of the real engine inflates within the limit and is served as stored', async () => {
    const gz = zlib.gzipSync(Buffer.from(MANIFEST_REAL));
    const m = meta('manifest.json', gz.length, { httpMetadata: { contentEncoding: 'gzip' } });
    const bucket = { head: async () => m, get: async () => withBody(m, gz) };
    const r = await get('/assets/manifest.json', env(bucket, brokenFetcher), { 'accept-encoding': 'gzip' });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await r.arrayBuffer()).equals(gz)).toBe(true);
  });
});

describe('Worker: Content-Type of a stored generic binary object', () => {
  it('binary/octet-stream (and octet-stream with parameters) is worked out from the name, a real type is kept', async () => {
    const bytes = Buffer.from(FIXTURE.wasm);
    for (const [key, stored, want] of [
      ['engine.wasm', 'binary/octet-stream', 'application/wasm'],
      ['engine.wasm', 'Application/Octet-Stream; charset=binary', 'application/wasm'],
      ['engine.wasm', 'application/octet-stream', 'application/wasm'],
      ['engine.wasm', 'text/plain', 'text/plain'],
    ] as const) {
      const m = meta(key, bytes.length, { httpMetadata: { contentType: stored } });
      const bucket = { head: async () => m, get: async () => withBody(m, bytes) };
      const r = await get(`/assets/${key}`, env(bucket, brokenFetcher));
      expect(r.status, stored).toBe(200);
      expect(r.headers.get('content-type'), stored).toBe(want);
    }
  });
});

// Accept-Encoding is tested with the header handed to the Worker directly: behind `wrangler dev --local` the header does not reach the Worker (the runtime negotiates on its own).
describe('Worker: Accept-Encoding and Vary follow the stored encoding', () => {
  const brObject = () => {
    const m = meta('pre.wasm', PRE_BR.length, {
      httpMetadata: { contentType: 'application/wasm', contentEncoding: 'br' },
    });
    return { head: async () => m, get: async () => withBody(m, PRE_BR) };
  };
  const req = (path: string, ae: string | undefined, e: Env) => {
    const headers: Record<string, string> = ae === undefined ? {} : { 'accept-encoding': ae };
    return worker.fetch(new Request(`https://worker.test${path}`, { headers }), e);
  };

  it.each([
    ['identity', 406],
    ['gzip', 406],
    ['br;q=0, gzip', 406],
    ['br;q=0.0', 406],
    ['gzip, br', 200],
    ['br', 200],
    ['*', 200],
    ['gzip;q=1, *;q=0.5', 200],
  ])('Accept-Encoding %j: %i, and the stored bytes are served as stored', async (ae, status) => {
    const r = await req('/assets/pre.wasm', ae, env(brObject(), brokenFetcher));
    expect(r.status, ae).toBe(status);
    expect(r.headers.get('vary'), ae).toBe('Accept-Encoding');
    if (status === 200) {
      expect(r.headers.get('content-encoding'), ae).toBe('br');
      expect(Buffer.from(await r.arrayBuffer()).equals(PRE_BR), ae).toBe(true);
    } else {
      expect(await r.text(), ae).toContain('stored br-encoded');
    }
  });
  it('no Accept-Encoding field: any coding is acceptable', async () => {
    const r = await req('/assets/pre.wasm', undefined, env(brObject(), brokenFetcher));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-encoding')).toBe('br');
  });
  it('an identity object has no Content-Encoding and no Vary, whatever the client accepts', async () => {
    const m = meta('blob.bin', FIXTURE.blob.length);
    const e = env({ head: async () => m, get: async () => withBody(m, FIXTURE.blob) }, brokenFetcher);
    const r = await req('/assets/blob.bin', 'identity', e);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-encoding')).toBeNull();
    expect(r.headers.get('vary')).toBeNull();
  });
  it('a gzip-stored manifest for a client that does not accept gzip is 406; the stored bytes are not served', async () => {
    const gz = zlib.gzipSync(Buffer.from(MANIFEST_REAL));
    const m = meta('manifest.json', gz.length, { httpMetadata: { contentEncoding: 'gzip' } });
    const e = env({ head: async () => m, get: async () => withBody(m, gz) }, brokenFetcher);
    const r = await req('/assets/manifest.json', 'identity', e);
    expect(r.status).toBe(406);
    expect(Buffer.from(await r.arrayBuffer()).equals(gz)).toBe(false);
  });
});
