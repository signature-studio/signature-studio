import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assetsMiddleware } from '../../tools/assets-middleware.ts';
import { assetSuite, rawGet, rawGetPath } from '../helpers/asset-suite.ts';
import { FIXTURE, MANIFEST_REAL, PRE_BR, PRE_GZ } from '../helpers/fixtures.ts';

let dir: string;
let server: http.Server;
let base = '';
let noDirServer: http.Server;
let noDirBase = '';

const listen = (s: http.Server): Promise<string> =>
  new Promise((res) =>
    s.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${(s.address() as { port: number }).port}`)),
  );

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app0-assets-'));
  fs.mkdirSync(path.join(dir, 'v1-0123456789ab'));
  fs.writeFileSync(path.join(dir, 'blob.bin'), FIXTURE.blob);
  fs.writeFileSync(path.join(dir, 'engine.wasm'), FIXTURE.wasm);
  fs.writeFileSync(path.join(dir, 'pre.wasm'), FIXTURE.pre);
  fs.writeFileSync(path.join(dir, 'pre.wasm.br'), PRE_BR);
  fs.writeFileSync(path.join(dir, 'pre.wasm.gz'), PRE_GZ);
  fs.writeFileSync(path.join(dir, 'v1-0123456789ab', 'pinned.bin'), 'x');
  fs.writeFileSync(path.join(dir, 'manifest.json'), MANIFEST_REAL); // the default manifest is for the real engine only (decision 0152)
  const mw = assetsMiddleware(dir);
  server = http.createServer((req, res) =>
    mw(req, res, () => {
      res.writeHead(404);
      res.end('next');
    }),
  );
  base = await listen(server);
  const mw2 = assetsMiddleware('');
  noDirServer = http.createServer((req, res) =>
    mw2(req, res, () => {
      res.writeHead(404);
      res.end('next');
    }),
  );
  noDirBase = await listen(noDirServer);
});
afterAll(() => {
  server.close();
  noDirServer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

assetSuite('dev/preview middleware (files)', () => base, { brVariantIsSibling: true });

describe('assets middleware: what is specific to it', () => {
  it('passes everything outside /assets/ on to the next handler', async () => {
    const r = await rawGet(`${base}/index.html`);
    expect(r.body.toString()).toBe('next');
  });
  it('without SS_ASSETS_DIR it says so instead of failing silently', async () => {
    const r = await rawGet(`${noDirBase}/assets/x`);
    expect(r.status).toBe(404);
    expect(r.body.toString()).toContain('SS_ASSETS_DIR');
  });
  it('a symlink-free traversal attempt with a NUL byte is refused', async () => {
    expect((await rawGet(`${base}/assets/blob.bin%00.png`)).status).toBeGreaterThanOrEqual(400);
  });
  it.each([
    '/assets//blob.bin',
    '/assets///blob.bin',
    '/assets/blob.bin/',
    '/assets/x%2F..%2Fblob.bin',
    '/assets/%2e%2e%2fblob.bin',
    '/assets/dir%5cblob.bin',
    '/assets/blob.bin%1f',
    '/assets/blob.bin%7f',
  ])('the key %s is 400 "bad path" (the same rule as the Worker), not served', async (p) => {
    const r = await rawGetPath(base, p);
    expect(r.status, p).toBe(400);
    expect(r.body.toString(), p).toBe('bad path');
    expect(String(r.headers['cross-origin-embedder-policy']), p).toBe('require-corp');
  });
  // the URL parser resolves dot segments before the key is read, in the Worker and here alike: the same object as /assets/blob.bin
  it.each([
    '/assets/./blob.bin',
    '/assets/%2e/blob.bin',
    '/assets/v1-0123456789ab/../blob.bin',
    '/assets/../assets/blob.bin',
  ])('%s is the object /assets/blob.bin (the same rule as the Worker)', async (p) => {
    const r = await rawGetPath(base, p);
    expect(r.status, p).toBe(200);
    expect(r.body.equals(FIXTURE.blob), p).toBe(true);
  });
  it('a dot segment that leaves /assets/ is not an asset: the next handler answers, as it does for the Worker', async () => {
    const r = await rawGetPath(base, '/assets/%2e%2e/blob.bin');
    expect(r.status).toBe(404);
    expect(r.body.toString()).toBe('next');
  });
  it('Accept-Encoding is read as the Worker reads it: `*` accepts br, a coding with q=0 is refused, and only an encoded representation carries Vary', async () => {
    const star = await rawGetPath(base, '/assets/pre.wasm', { 'accept-encoding': '*' });
    expect(star.headers['content-encoding']).toBe('br');
    expect(star.body.equals(PRE_BR)).toBe(true);
    expect(star.headers.vary).toBe('Accept-Encoding');
    const noBr = await rawGetPath(base, '/assets/pre.wasm', { 'accept-encoding': 'br;q=0, *;q=0.5' });
    expect(noBr.headers['content-encoding']).toBe('gzip');
    expect(noBr.body.equals(PRE_GZ)).toBe(true);
    const plain = await rawGetPath(base, '/assets/pre.wasm', { 'accept-encoding': 'identity' });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toBe('Accept-Encoding');
    expect(
      (await rawGetPath(base, '/assets/blob.bin', { 'accept-encoding': 'br, gzip' })).headers.vary,
    ).toBeUndefined();
  });
  it('a valid key with a percent-encoded character is still served', async () => {
    const r = await rawGetPath(base, '/assets/v1-0123456789ab/pinned%2Ebin');
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('x');
  });
});
