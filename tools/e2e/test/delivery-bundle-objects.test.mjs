// tools/e2e/test/delivery-bundle-objects.test.mjs
// Verifies recursive bundleObjects() collection (flat bundles, nested br/<bundle>/vfs/*, nested raw/<bundle>/vfs/*,
// POSIX key sorting, deduplication, symlink-cycle safety, and Worker serving parity) and putBucketObjects() concurrency.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { BR_CACHE, RAW_CACHE, bundleObjects, inProcessDelivery, putBucketObjects } from '../lib/delivery.mjs';
import { useBundle, workerFetch } from '../lib/delivery-tests.mjs';
import { mimeFor } from '../../../app/shared/headers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const BUNDLE = 'ss-Oz';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(repo, '.tmp-delivery-bundle-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const res = fn(dir);
    if (res && typeof res.then === 'function') return res.finally(cleanup);
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('bundleObjects: flat bundle with only raw manifest preserves exact keys, order, and metadata', () =>
  withTempDir((tmp) => {
    const rawDir = path.join(tmp, 'raw', BUNDLE);
    const brDir = path.join(tmp, 'br', BUNDLE);
    writeFile(path.join(brDir, 'seed.111111111111.sspack'), 'seed-br');
    writeFile(path.join(brDir, 'engine.222222222222.wasm'), 'wasm-br');
    writeFile(path.join(brDir, 'dll.333333333333.sspack'), 'dll-br');
    writeFile(path.join(rawDir, 'manifest.json'), '{"schema":1}');

    const objects = bundleObjects(rawDir, brDir, BUNDLE);
    assert.deepEqual(
      objects.map((o) => o.key),
      [
        `${BUNDLE}/dll.333333333333.sspack`,
        `${BUNDLE}/engine.222222222222.wasm`,
        `${BUNDLE}/seed.111111111111.sspack`,
        `${BUNDLE}/manifest.json`,
        'manifest.json',
      ],
    );
    const byKey = new Map(objects.map((o) => [o.key, o]));
    assert.deepEqual(byKey.get(`${BUNDLE}/engine.222222222222.wasm`).httpMetadata, {
      contentType: 'application/wasm',
      contentEncoding: 'br',
      cacheControl: BR_CACHE,
    });
    assert.deepEqual(byKey.get(`${BUNDLE}/seed.111111111111.sspack`).httpMetadata, {
      contentType: 'application/octet-stream',
      contentEncoding: 'br',
      cacheControl: BR_CACHE,
    });
    for (const k of [`${BUNDLE}/manifest.json`, 'manifest.json']) {
      assert.equal(byKey.get(k).file, path.join(rawDir, 'manifest.json'));
      assert.deepEqual(byKey.get(k).httpMetadata, {
        contentType: 'application/json',
        cacheControl: RAW_CACHE,
      });
      assert.equal('contentEncoding' in byKey.get(k).httpMetadata, false);
    }
  }));

test('bundleObjects: recursively collects nested br and raw/identity VFS files with production metadata and POSIX key sorting', () =>
  withTempDir((tmp) => {
    const rawDir = path.join(tmp, 'raw', BUNDLE);
    const brDir = path.join(tmp, 'br', BUNDLE);
    const shaBr = 'a'.repeat(64);
    const shaRawDirect = 'b'.repeat(64);
    const shaRawNested = 'c'.repeat(64);

    // Nested br files (including vfs/index.bin and vfs/<sha>.chk plus prefix-order edge case a-file vs a/z)
    writeFile(path.join(brDir, 'engine.111111111111.wasm'), 'wasm-br');
    writeFile(path.join(brDir, 'a', 'z.bin'), 'nested-a-z');
    writeFile(path.join(brDir, 'a-file.wasm'), 'flat-a-file');
    writeFile(path.join(brDir, 'vfs', 'index.bin'), 'br-vfs-index');
    writeFile(path.join(brDir, 'vfs', `${shaBr}.chk`), 'br-vfs-chunk');

    // Nested raw/identity files (vfs/<sha>.chk, vfs/chunks/<sha>.chk, build-stats.json, nested text, manifest.json)
    writeFile(path.join(rawDir, 'manifest.json'), '{"schema":1}');
    writeFile(path.join(rawDir, 'build-stats.json'), '{"ok":true}');
    writeFile(path.join(rawDir, 'vfs', `${shaRawDirect}.chk`), 'raw-vfs-chunk');
    writeFile(path.join(rawDir, 'vfs', 'chunks', `${shaRawNested}.chk`), 'raw-nested-chunk');
    writeFile(path.join(rawDir, 'raw-only', 'notes.txt'), 'raw-notes');

    // Symlink cycles must be skipped without looping
    fs.symlinkSync(rawDir, path.join(rawDir, 'vfs', 'cycle-raw'));
    fs.symlinkSync(brDir, path.join(brDir, 'vfs', 'cycle-br'));

    const objects = bundleObjects(rawDir, brDir, BUNDLE);
    const keys = objects.map((o) => o.key);

    // Every key uses POSIX separators and has no duplicates
    assert.ok(keys.every((k) => !k.includes('\\')));
    assert.equal(new Set(keys).size, keys.length);

    // Asset keys are strictly POSIX-sorted before the two trailing manifests ('-' < '/')
    const assetKeys = keys.slice(0, -2);
    const sortedAssetKeys = [...assetKeys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(assetKeys, sortedAssetKeys);
    assert.deepEqual(keys.slice(-2), [`${BUNDLE}/manifest.json`, 'manifest.json']);
    assert.ok(assetKeys.indexOf(`${BUNDLE}/a-file.wasm`) < assetKeys.indexOf(`${BUNDLE}/a/z.bin`));

    const byKey = new Map(objects.map((o) => [o.key, o]));

    // br nested files: Content-Encoding br + immutable cache + mimeFor
    for (const rel of ['a/z.bin', 'a-file.wasm', 'engine.111111111111.wasm', 'vfs/index.bin', `vfs/${shaBr}.chk`]) {
      const obj = byKey.get(`${BUNDLE}/${rel}`);
      assert.ok(obj, `missing br object ${rel}`);
      assert.equal(obj.file, path.join(brDir, ...rel.split('/')));
      assert.deepEqual(obj.httpMetadata, {
        contentType: mimeFor(rel),
        contentEncoding: 'br',
        cacheControl: BR_CACHE,
      });
    }

    // raw/identity VFS chunks: identity (no contentEncoding) + RAW_CACHE matching ss-build upload's raw sync
    for (const rel of [`vfs/${shaRawDirect}.chk`, `vfs/chunks/${shaRawNested}.chk`]) {
      const obj = byKey.get(`${BUNDLE}/${rel}`);
      assert.ok(obj, `missing raw chunk object ${rel}`);
      assert.equal(obj.file, path.join(rawDir, ...rel.split('/')));
      assert.deepEqual(obj.httpMetadata, {
        contentType: 'application/octet-stream',
        cacheControl: RAW_CACHE,
      });
      assert.equal('contentEncoding' in obj.httpMetadata, false);
    }

    // raw/identity non-chunk files: identity (no contentEncoding) + no-cache
    assert.deepEqual(byKey.get(`${BUNDLE}/build-stats.json`).httpMetadata, {
      contentType: 'application/json',
      cacheControl: RAW_CACHE,
    });
    assert.equal('contentEncoding' in byKey.get(`${BUNDLE}/build-stats.json`).httpMetadata, false);
    assert.deepEqual(byKey.get(`${BUNDLE}/raw-only/notes.txt`).httpMetadata, {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: RAW_CACHE,
    });
    assert.equal('contentEncoding' in byKey.get(`${BUNDLE}/raw-only/notes.txt`).httpMetadata, false);
  }));

test('bundleObjects: deduplicates overlapping br/raw paths (br wins for assets, raw wins for manifest.json)', () =>
  withTempDir((tmp) => {
    const rawDir = path.join(tmp, 'raw', BUNDLE);
    const brDir = path.join(tmp, 'br', BUNDLE);
    const shaDup = 'd'.repeat(64);

    writeFile(path.join(brDir, 'vfs', 'index.bin'), 'br-index');
    writeFile(path.join(rawDir, 'vfs', 'index.bin'), 'raw-index');
    writeFile(path.join(brDir, 'vfs', `${shaDup}.chk`), 'br-dup-chunk');
    writeFile(path.join(rawDir, 'vfs', `${shaDup}.chk`), 'raw-dup-chunk');
    writeFile(path.join(brDir, 'manifest.json'), 'should-not-win');
    writeFile(path.join(rawDir, 'manifest.json'), '{"schema":1,"raw":true}');

    const objects = bundleObjects(rawDir, brDir, BUNDLE);
    const keys = objects.map((o) => o.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.deepEqual(keys, [
      `${BUNDLE}/vfs/${shaDup}.chk`,
      `${BUNDLE}/vfs/index.bin`,
      `${BUNDLE}/manifest.json`,
      'manifest.json',
    ]);

    const byKey = new Map(objects.map((o) => [o.key, o]));
    assert.equal(byKey.get(`${BUNDLE}/vfs/index.bin`).file, path.join(brDir, 'vfs', 'index.bin'));
    assert.equal(byKey.get(`${BUNDLE}/vfs/index.bin`).httpMetadata.contentEncoding, 'br');
    assert.equal(byKey.get(`${BUNDLE}/vfs/${shaDup}.chk`).file, path.join(brDir, 'vfs', `${shaDup}.chk`));
    assert.equal(byKey.get(`${BUNDLE}/vfs/${shaDup}.chk`).httpMetadata.contentEncoding, 'br');
    for (const mk of [`${BUNDLE}/manifest.json`, 'manifest.json']) {
      assert.equal(byKey.get(mk).file, path.join(rawDir, 'manifest.json'));
      assert.deepEqual(byKey.get(mk).httpMetadata, { contentType: 'application/json', cacheControl: RAW_CACHE });
    }
  }));

test('bundleObjects: nested raw vfs/index.bin, raw vfs/*.chk, and br vfs/*.chk serve through the Worker with exact headers and bytes', () =>
  withTempDir(async (tmp) => {
    const rawDir = path.join(tmp, 'raw', BUNDLE);
    const brDir = path.join(tmp, 'br', BUNDLE);
    const shaBr = 'e'.repeat(64);
    const shaRaw = 'f'.repeat(64);
    const indexBytes = Buffer.from('FLVFSIX1-index-payload');
    const rawChunkBytes = Buffer.from('raw-ogg-chunk-bytes');
    const brLogical = Buffer.from('compressible-preset-stream\n'.repeat(128));
    const brChunkBytes = zlib.brotliCompressSync(brLogical);

    writeFile(path.join(rawDir, 'manifest.json'), JSON.stringify({ schema: 1, bundle: { name: BUNDLE, version: 'test' } }));
    writeFile(path.join(rawDir, 'vfs', 'index.bin'), indexBytes);
    writeFile(path.join(rawDir, 'vfs', `${shaRaw}.chk`), rawChunkBytes);
    writeFile(path.join(brDir, 'vfs', `${shaBr}.chk`), brChunkBytes);

    const objects = bundleObjects(rawDir, brDir, BUNDLE);
    const delivery = await inProcessDelivery();
    try {
      useBundle({ engine: { wasm: {} }, seedPack: {}, dllPack: {}, lazy: [] }, objects);

      // 1. raw vfs/index.bin -> identity, no-cache, application/octet-stream
      const idxRes = await workerFetch(`/assets/${BUNDLE}/vfs/index.bin`);
      assert.equal(idxRes.status, 200);
      assert.equal(idxRes.headers.get('content-type'), 'application/octet-stream');
      assert.equal(idxRes.headers.get('content-encoding'), null);
      assert.equal(idxRes.headers.get('cache-control'), `${RAW_CACHE}, no-transform`);
      assert.deepEqual(Buffer.from(await idxRes.arrayBuffer()), indexBytes);

      // 2. raw vfs/<sha>.chk -> identity, RAW_CACHE, application/octet-stream
      const rawRes = await workerFetch(`/assets/${BUNDLE}/vfs/${shaRaw}.chk`);
      assert.equal(rawRes.status, 200);
      assert.equal(rawRes.headers.get('content-type'), 'application/octet-stream');
      assert.equal(rawRes.headers.get('content-encoding'), null);
      assert.equal(rawRes.headers.get('cache-control'), `${RAW_CACHE}, no-transform`);
      assert.deepEqual(Buffer.from(await rawRes.arrayBuffer()), rawChunkBytes);

      // 3. br vfs/<sha>.chk -> Content-Encoding br, Vary Accept-Encoding, immutable cache, exact stored bytes
      const brRes = await workerFetch(`/assets/${BUNDLE}/vfs/${shaBr}.chk`, {
        headers: { 'Accept-Encoding': 'gzip, br' },
      });
      assert.equal(brRes.status, 200);
      assert.equal(brRes.headers.get('content-type'), 'application/octet-stream');
      assert.equal(brRes.headers.get('content-encoding'), 'br');
      assert.equal(brRes.headers.get('vary'), 'Accept-Encoding');
      assert.equal(brRes.headers.get('cache-control'), `${BR_CACHE}, no-transform`);
      assert.deepEqual(Buffer.from(await brRes.arrayBuffer()), brChunkBytes);
    } finally {
      await delivery.close();
    }
  }));

test('putBucketObjects: writes objects with bounded concurrency, computes total bytes, and settles in-flight puts on error', () =>
  withTempDir(async (tmp) => {
    const objects = [];
    let expectedBytes = 0;
    for (let i = 0; i < 20; i++) {
      const f = path.join(tmp, `obj-${i}.chk`);
      const body = Buffer.from(`chunk-${i}-payload`.repeat(i + 1));
      fs.writeFileSync(f, body);
      expectedBytes += body.length;
      objects.push({
        key: `${BUNDLE}/vfs/${String(i).padStart(64, '0')}.chk`,
        file: f,
        httpMetadata: { contentType: 'application/octet-stream', cacheControl: BR_CACHE },
      });
    }

    // 1. Bounded concurrency writes every object and returns exact byte count
    const stored = new Map();
    let inFlight = 0;
    let peak = 0;
    const bucket = {
      async put(key, body, opts) {
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        await new Promise((r) => setTimeout(r, 5));
        stored.set(key, { body: Buffer.from(body), httpMetadata: opts.httpMetadata });
        inFlight--;
      },
    };
    const written = await putBucketObjects(bucket, objects, 4);
    assert.equal(written, expectedBytes);
    assert.equal(stored.size, objects.length);
    assert.ok(peak > 1 && peak <= 4, `expected peak concurrency in 2..4, got ${peak}`);
    for (const o of objects) {
      const entry = stored.get(o.key);
      assert.ok(entry);
      assert.deepEqual(entry.body, fs.readFileSync(o.file));
      assert.deepEqual(entry.httpMetadata, o.httpMetadata);
    }

    // 2. Empty object list returns 0
    assert.equal(await putBucketObjects(bucket, []), 0);

    // 3. Invalid bucket throws expected error
    await assert.rejects(() => putBucketObjects(null, objects), /the Worker has no ASSETS_BUCKET binding/);

    // 4. Error stops scheduling further puts and waits for in-flight puts to finish before rejecting
    let active = 0;
    let started = 0;
    const failingBucket = {
      async put(key) {
        const idx = started++;
        active++;
        try {
          await new Promise((r) => setTimeout(r, idx === 1 ? 5 : 20));
          if (idx === 1) throw new Error(`put failed for ${key}`);
        } finally {
          active--;
        }
      },
    };
    await assert.rejects(() => putBucketObjects(failingBucket, objects, 4), /put failed for/);
    assert.equal(active, 0, 'in-flight puts must settle before putBucketObjects rejects');
    assert.ok(started <= 5, `expected scheduler to stop early on error, started ${started} of ${objects.length}`);
  }));
