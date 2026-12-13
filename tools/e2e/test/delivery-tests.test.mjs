// The delivery scenarios' helpers and checks (lib/delivery-tests.mjs, lib/delivery.mjs) on a bundle of this test, not the product's: a manifest with no engine glue,
// three start-up assets and a lazy file, stored as brotli in a temporary directory of the repository. The Worker runs in this process with the test's Access key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { BR_CACHE, RAW_CACHE, bundleObjects, inProcessDelivery } from '../lib/delivery.mjs';
import { bootRefs, contentTypeOf, sha256Hex, storedBodyProblems, storedHeadProblems, useBundle } from '../lib/delivery-tests.mjs';
import { mimeFor } from '../../../app/shared/headers.ts';
import conditionalEtag304 from '../scenarios/delivery/conditional-etag-304.mjs';
import methodPost405 from '../scenarios/delivery/method-post-405.mjs';
import contentEncodingBr from '../scenarios/delivery/content-encoding-br.mjs';
import brDecodesToRaw from '../scenarios/delivery/br-decodes-to-raw.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const BUNDLE = 'ss-Oz';

/** the reference of a stored object: its URL, the decoded size and SHA-256, and the size of the brotli file */
const refOf = (url, body) => ({ url, size: body.length, sha256: sha256Hex(body), compression: 'br', encodedSize: zlib.brotliCompressSync(body).length });

/** a bundle in `dir`: the stored brotli files (the engine wasm, the seed pack, the DLL pack, one lazy file), and the manifest, with no glue */
function makeFixture(dir) {
  const rawDir = path.join(dir, 'raw');
  const brDir = path.join(dir, 'br');
  fs.mkdirSync(rawDir);
  fs.mkdirSync(brDir);
  const text = (s) => Buffer.from(`${s}\n`.repeat(800));
  const parts = [
    { file: 'engine.0a1b2c3d4e5f.wasm', body: text('engine wasm') },
    { file: 'seed.1a2b3c4d5e6f.sspack', body: text('seed pack') },
    { file: 'dll.2b3c4d5e6f7a.sspack', body: text('DLL pack') },
    { file: 'fx.3c4d5e6f7a8b.dll', body: text('lazy file') },
  ];
  for (const p of parts) fs.writeFileSync(path.join(brDir, p.file), zlib.brotliCompressSync(p.body));
  const [wasm, seed, dll, lazy] = parts.map((p) => refOf(`/assets/${BUNDLE}/${p.file}`, p.body));
  const manifest = {
    schema: 1,
    bundle: { name: BUNDLE, version: 'test' },
    engine: { kind: 'signature-studio-v1', wasm, args: ['/data/engine.dll'], env: {}, options: { root: '/data', hostFilesAbi: 'crucible-wasm-v1' } },
    seedPack: { ...seed, format: 'ssseedp1' },
    dllPack: { ...dll, format: 'sspack1' },
    lazy: [{ name: 'fx.dll', path: 'fx.dll', ...lazy }],
  };
  fs.writeFileSync(path.join(rawDir, 'manifest.json'), JSON.stringify(manifest));
  return { manifest, objects: bundleObjects(rawDir, brDir, BUNDLE), files: parts.map((p) => p.file) };
}

async function withFixture(fn) {
  const dir = fs.mkdtempSync(path.join(repo, '.tmp-delivery-tests-'));
  try {
    return await fn(makeFixture(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('bootRefs: the start-up assets are the engine wasm, the seed pack and the DLL pack, and a manifest with no glue gives exactly these', () => {
  const boot = bootRefs({
    engine: { wasm: refOf('/assets/ss-Oz/a.wasm', Buffer.from('a')) },
    seedPack: refOf('/assets/ss-Oz/b.sspack', Buffer.from('b')),
    dllPack: refOf('/assets/ss-Oz/c.sspack', Buffer.from('c')),
  });
  assert.deepEqual(boot.map((b) => b.kind), ['wasm', 'seed', 'dll']);
  assert.ok(boot.every((b) => typeof b.ref?.url === 'string' && typeof b.ref?.sha256 === 'string'));
});

test('bundleObjects: each stored object is served with its Content-Type (mimeFor of the file name), Content-Encoding br and the immutable rule; the manifests are JSON, not cached', () => withFixture(({ objects, files }) => {
  const meta = new Map(objects.map((o) => [o.key, o.httpMetadata]));
  assert.equal(objects.length, files.length + 2);
  for (const f of files) assert.deepEqual(meta.get(`${BUNDLE}/${f}`), { contentType: mimeFor(f), contentEncoding: 'br', cacheControl: BR_CACHE });
  assert.equal(meta.get(`${BUNDLE}/engine.0a1b2c3d4e5f.wasm`).contentType, 'application/wasm');
  assert.equal(meta.get(`${BUNDLE}/seed.1a2b3c4d5e6f.sspack`).contentType, 'application/octet-stream');
  for (const k of [`${BUNDLE}/manifest.json`, 'manifest.json']) assert.deepEqual(meta.get(k), { contentType: 'application/json', cacheControl: RAW_CACHE });
}));

test('storedHeadProblems: a matching HEAD has no problem; a Content-Type, a Content-Encoding, a Content-Length, a file size or a status that differs is named', () => {
  const body = Buffer.from('signature studio\n'.repeat(300));
  const ref = refOf(`/assets/${BUNDLE}/engine.0a1b2c3d4e5f.wasm`, body);
  const good = { 'content-type': 'application/wasm', 'content-encoding': 'br', 'content-length': String(ref.encodedSize) };
  const check = (headers, onDisk = ref.encodedSize, status = 200) => storedHeadProblems(ref, { status, headers: { ...good, ...headers } }, onDisk);
  assert.deepEqual(check({}), []);
  assert.equal(contentTypeOf(ref), 'application/wasm');
  assert.match(check({ 'content-type': 'application/octet-stream' }).join(), /Content-Type application\/octet-stream \(want application\/wasm\)/);
  assert.match(check({ 'content-encoding': undefined }).join(), /Content-Encoding undefined/);
  assert.match(check({ 'content-length': '1' }).join(), /Content-Length 1 \(encodedSize/);
  assert.match(check({}, ref.encodedSize + 1).join(), /file \d+ B \(encodedSize/);
  assert.match(check({}, ref.encodedSize, 404).join(), /status 404/);
});

test('storedBodyProblems: the body decodes to the manifest\'s SHA-256 and size; a body that is not the file, a wrong SHA-256 or size, and a stream that is not brotli are each named', () => {
  const body = Buffer.from('signature studio\n'.repeat(300));
  const url = `/assets/${BUNDLE}/engine.0a1b2c3d4e5f.wasm`;
  const ref = refOf(url, body);
  const br = zlib.brotliCompressSync(body);
  const get = (buf, headers = {}) => ({ status: 200, headers: { 'content-type': contentTypeOf(ref), 'content-encoding': 'br', 'content-length': String(buf.length), ...headers }, buf });
  assert.deepEqual(storedBodyProblems(ref, get(br), br), []);
  assert.match(storedBodyProblems(ref, get(br, { 'content-type': 'text/plain' }), br).join(), /Content-Type text\/plain/);
  assert.ok(storedBodyProblems(ref, get(zlib.brotliCompressSync(Buffer.from('other'))), br).includes('the body is not the stored file'));
  assert.match(storedBodyProblems({ ...ref, sha256: '0'.repeat(64) }, get(br), br).join(), /decoded sha256/);
  assert.match(storedBodyProblems({ ...ref, size: ref.size + 1 }, get(br), br).join(), /decoded \d+ B \(manifest/);
  assert.match(storedBodyProblems(ref, get(body), body).join(), /not brotli/);
  assert.deepEqual(storedBodyProblems(ref, { status: 404, headers: {}, buf: Buffer.alloc(0) }, br), ['status 404']);
});

test('the delivery scenarios run on a bundle with no glue: a matching bundle passes, and a wrong Content-Type, a missing Content-Encoding or a wrong SHA-256 is named', () => withFixture(async ({ manifest, objects, files }) => {
  const delivery = await inProcessDelivery();
  try {
    useBundle(manifest, objects);
    assert.equal((await conditionalEtag304.run({})).ok, true);
    assert.equal((await methodPost405.run({})).ok, true);
    const head = await contentEncodingBr.run({});
    const get = await brDecodesToRaw.run({});
    assert.equal(head.ok, true, JSON.stringify(head.results));
    assert.equal(get.ok, true, JSON.stringify(get.results));

    const withObject = (file, patch) => objects.map((o) => (o.key === `${BUNDLE}/${file}` ? { ...o, httpMetadata: { ...o.httpMetadata, ...patch } } : o));
    useBundle(manifest, withObject(files[0], { contentType: 'text/plain; charset=utf-8' }));
    const wrongType = await contentEncodingBr.run({});
    assert.equal(wrongType.ok, false);
    assert.equal(wrongType.results.badCount, 1);
    assert.match(JSON.stringify(wrongType.results.bad), /Content-Type text\/plain/);
    assert.match(JSON.stringify((await brDecodesToRaw.run({})).results.bad), /Content-Type text\/plain/);

    useBundle(manifest, withObject(files[3], { contentEncoding: undefined }));
    const noEncoding = await contentEncodingBr.run({});
    assert.equal(noEncoding.ok, false);
    assert.match(JSON.stringify(noEncoding.results.bad), /Content-Encoding undefined/);

    const wrongSha = structuredClone(manifest);
    wrongSha.lazy[0].sha256 = '0'.repeat(64);
    useBundle(wrongSha, objects);
    const shaRun = await brDecodesToRaw.run({});
    assert.equal(shaRun.ok, false);
    assert.equal(shaRun.results.badCount, 1);
    assert.match(JSON.stringify(shaRun.results.bad), /decoded sha256/);
    assert.equal((await contentEncodingBr.run({})).ok, true);
  } finally {
    await delivery.close();
  }
}));

test('no delivery scenario or helper reads the retired engine glue (the manifest has none)', () => {
  const dir = path.join(repo, 'tools', 'e2e', 'scenarios', 'delivery');
  const files = [...fs.readdirSync(dir).map((f) => path.join(dir, f)), path.join(here, '..', 'lib', 'delivery-tests.mjs'), path.join(here, '..', 'lib', 'delivery.mjs')];
  const hits = files.filter((f) => /kind\s*===\s*'glue'|options\.glue|'engine glue'/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(repo, f));
  assert.deepEqual(hits, []);
});
