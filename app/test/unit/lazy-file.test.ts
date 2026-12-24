import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AssetStore, STORE_PATH, entryName, lazyEntryName } from '../../src/bundle/assetstore.ts';
import { hashLazyCacheBlob, LAZY_CACHE_BLOCK, LazyCacheEncoder } from '../../src/bundle/lazy-cache-format.ts';
import {
  downloadLazy,
  downloadOneLazy,
  type LazyDelivery,
  lazyFailOf,
  type LazyResult,
} from '../../src/bundle/lazy.ts';
import { type AssetCache, LoadError, type StoredFile } from '../../src/bundle/loader.ts';
import type { AssetRef, LazyRef } from '../../src/bundle/manifest.ts';
import { hashStoredBlob } from '../../src/bundle/sha256.ts';
import { HostFiles, installHostFiles } from '../../src/engine/hostfiles.ts';
import { lazyStoredOpener } from '../../src/engine/lazy-byte-store.ts';
import {
  LAZY_ASKS,
  LAZY_FAILED,
  LAZY_READY,
  LAZY_SCRATCH_BYTES,
  LAZY_WAITING,
  LazyByteClient,
  LazyFileError,
  LazyFileFeed,
  LazyFileSource,
  lazyStateOf,
  makeLazyShared,
  type LazyFileMeta,
  type LazyShared,
} from '../../src/engine/lazy-file.ts';
import { FakeDir, fakeEnv } from '../helpers/fake-opfs.ts';
import { startLazyServer } from './helpers/lazy-server.ts';

// Issue #1314: a file the page downloads after the engine has started. The expected bytes are the test's own random bytes, not anything the code under test made.

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const meta = (name: string, path: string, size: number, slot: number): LazyFileMeta => ({ name, path, size, slot });
const sharedBytes = (s: LazyShared): number => s.states.byteLength + s.ctl.byteLength + s.scratch.byteLength;

let workers: Worker[] = [];
afterEach(async () => {
  for (const w of workers) await w.terminate();
  workers = [];
});
async function serve(
  shared: LazyShared,
  files: (Uint8Array | null)[],
  delayMs = -1,
  slowMs: Record<number, number> = {},
): Promise<void> {
  workers.push(await startLazyServer(shared, files, delayMs, slowMs));
}
/** the engine's read of one lazy file on a thread of its own; `onNeed` is the page's side, which runs here while the read waits */
function readLazyInWorker(shared: LazyShared, m: LazyFileMeta, onNeed: (path: string) => void): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./helpers/lazy-reader-node-worker.ts', import.meta.url), {
      workerData: { shared, meta: m },
    });
    workers.push(w);
    w.on('message', (x: { type: string; path?: string; message?: string; bytes?: ArrayBuffer }) => {
      if (x.type === 'need') onNeed(x.path ?? '');
      else if (x.type === 'read') resolve(new Uint8Array(x.bytes ?? new ArrayBuffer(0)));
      else reject(new Error(x.message));
    });
    w.on('error', reject);
  });
}

describe('lazy files: the shared block does not grow with the data', () => {
  it('400 lazy files of a few hundred MiB in all take well under 1 MiB of shared memory at start-up', () => {
    const count = 400;
    const shared = makeLazyShared(count);
    const metas = Array.from({ length: count }, (_, i) => meta(`f${i}`, `data/f${i}.bin`, 1024 * 1024, i));
    expect(metas.reduce((a, m) => a + m.size, 0)).toBe(400 * 1024 * 1024);
    expect(sharedBytes(shared)).toBeLessThan(1024 * 1024);
    expect(shared.states.byteLength).toBe(count * 4);
    expect(shared.scratch.byteLength).toBe(LAZY_SCRATCH_BYTES);
  });
});

describe('LazyFileSource: a host file whose bytes are read from its stored copy', () => {
  it('a read of bytes that are stored returns them, in pieces, and 0 at the end', async () => {
    const data = randomBytes(1000);
    const shared = makeLazyShared(1);
    await serve(shared, [new Uint8Array(data)]);
    new LazyFileFeed(shared, 0).ready();
    const src = new LazyFileSource(
      meta('fruity balance', 'fruity_balance_x64.dll', data.length, 0),
      new LazyByteClient(shared),
    );
    expect(src.size).toBe(1000);
    const out = new Uint8Array(1000);
    expect(src.readInto(out.subarray(0, 300), 0)).toBe(300);
    expect(src.readInto(out.subarray(300), 300)).toBe(700);
    expect(Buffer.from(out).equals(data)).toBe(true);
    expect(src.readInto(new Uint8Array(10), 1000)).toBe(0);
  });

  it('a read longer than the scratch buffer is made of several requests and returns all of it', async () => {
    const data = randomBytes(LAZY_SCRATCH_BYTES * 2 + 777);
    const shared = makeLazyShared(1);
    await serve(shared, [new Uint8Array(data)]);
    new LazyFileFeed(shared, 0).ready();
    const src = new LazyFileSource(meta('big', 'big.bin', data.length, 0), new LazyByteClient(shared));
    const out = new Uint8Array(data.length);
    expect(src.readInto(out, 0)).toBe(data.length);
    expect(Buffer.from(out).equals(data)).toBe(true);
    expect(src.readInto(new Uint8Array(64), data.length - 10)).toBe(10);
  });

  it('a read that comes before the bytes waits for them (the download runs on another thread)', async () => {
    const data = randomBytes(4096);
    const shared = makeLazyShared(1);
    await serve(shared, [new Uint8Array(data)], 60);
    const waits: [string, number][] = [];
    const src = new LazyFileSource(meta('x', 'x.dll', data.length, 0), new LazyByteClient(shared), {
      onWait: (p, ms) => waits.push([p, ms]),
    });
    const out = new Uint8Array(data.length);
    expect(src.readInto(out, 0)).toBe(data.length); // blocks here until the download has finished
    expect(Buffer.from(out).equals(data)).toBe(true);
    expect(waits.length).toBe(1);
    expect(waits[0]?.[0]).toBe('x.dll');
    expect(waits[0]?.[1]).toBeGreaterThanOrEqual(30);
  });

  it('fires onNeed once before blocking on an unready slot, and never fires on an already-ready slot', async () => {
    const data = randomBytes(512);
    const shared = makeLazyShared(2);
    await serve(shared, [new Uint8Array(data), new Uint8Array(16)], 15);
    const needed: string[] = [];
    const src = new LazyFileSource(
      meta('de', 'resources/System/Languages/de.moe', data.length, 0),
      new LazyByteClient(shared),
      {
        onNeed: (p) => needed.push(p),
      },
    );
    const out = new Uint8Array(data.length);
    expect(src.readInto(out, 0)).toBe(data.length);
    expect(needed).toEqual(['resources/System/Languages/de.moe']);
    expect(Buffer.from(out).equals(data)).toBe(true);
    // a second read on the now-ready slot must not fire onNeed again
    expect(src.readInto(out.subarray(0, 64), 0)).toBe(64);
    expect(needed.length).toBe(1);

    const readyNeeded: string[] = [];
    new LazyFileFeed(shared, 1).ready();
    expect(
      new LazyFileSource(meta('ready', 'ready.bin', 16, 1), new LazyByteClient(shared), {
        onNeed: (p) => readyNeeded.push(p),
      }).readInto(new Uint8Array(16), 0),
    ).toBe(16);
    expect(readyNeeded).toEqual([]);
  });

  it('a download that failed makes the read throw by name (hostfiles answers it with EIO)', async () => {
    const shared = makeLazyShared(1);
    await serve(shared, [null], 20);
    const src = new LazyFileSource(meta('x', 'x.dll', 100, 0), new LazyByteClient(shared));
    expect(() => src.readInto(new Uint8Array(100), 0)).toThrow(LazyFileError);
    expect(() => src.readInto(new Uint8Array(100), 0)).toThrow(/x\.dll: the download failed/);
  });

  it('a read gives up after timeoutMs when nothing arrives', () => {
    const shared = makeLazyShared(1);
    const src = new LazyFileSource(meta('x', 'x.dll', 100, 0), new LazyByteClient(shared), { timeoutMs: 40 });
    const t0 = performance.now();
    expect(() => src.readInto(new Uint8Array(100), 0)).toThrow(/did not arrive within 40 ms/);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(35);
  });

  it('an answer that comes after its read gave up is not handed to the next read', async () => {
    const slow = randomBytes(1000);
    const fast = randomBytes(1000);
    const shared = makeLazyShared(2);
    await serve(shared, [new Uint8Array(slow), new Uint8Array(fast)], -1, { 0: 300 });
    new LazyFileFeed(shared, 0).ready();
    new LazyFileFeed(shared, 1).ready();
    const late = new LazyFileSource(meta('slow', 'slow.bin', 1000, 0), new LazyByteClient(shared), { timeoutMs: 50 });
    expect(() => late.readInto(new Uint8Array(1000), 0)).toThrow(/did not answer within 50 ms/);
    const next = new LazyFileSource(meta('fast', 'fast.bin', 1000, 1), new LazyByteClient(shared));
    const out = new Uint8Array(1000);
    expect(next.readInto(out, 0)).toBe(1000); // the server still holds the first request for ~300 ms: this read must get its own bytes
    expect(Buffer.from(out).equals(fast)).toBe(true);
  });

  it('an empty file is ready at once and reads nothing', () => {
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).ready();
    expect(
      new LazyFileSource(meta('empty', 'empty.bin', 0, 0), new LazyByteClient(shared)).readInto(new Uint8Array(4), 0),
    ).toBe(0);
  });

  it('the shared block keeps the last read: its slot, and the time it waited (a read that gives up keeps its wait too)', () => {
    const shared = makeLazyShared(2);
    expect(new LazyByteClient(shared).lastRead()).toBeNull();
    new LazyFileFeed(shared, 1).ready();
    new LazyFileSource(meta('ready', 'ready.moe', 0, 1), new LazyByteClient(shared)).readInto(new Uint8Array(4), 0);
    expect(new LazyByteClient(shared).lastRead()).toEqual({ slot: 1, waitMs: 0 });
    const src = new LazyFileSource(meta('x', 'x.dll', 100, 0), new LazyByteClient(shared), { timeoutMs: 40 });
    expect(() => src.readInto(new Uint8Array(100), 0)).toThrow(/did not arrive within 40 ms/);
    const last = new LazyByteClient(shared).lastRead();
    expect(last?.slot).toBe(0);
    expect(last?.waitMs).toBeGreaterThanOrEqual(35);
  });

  it('a READY file whose byte channel does not answer: the last read keeps the time it waited for the copy', () => {
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).ready();
    const src = new LazyFileSource(meta('x', 'x.dll', 100, 0), new LazyByteClient(shared), { timeoutMs: 40 });
    expect(() => src.readInto(new Uint8Array(100), 0)).toThrow(/did not answer within 40 ms/);
    expect(new LazyByteClient(shared).lastRead()?.slot).toBe(0);
    expect(new LazyByteClient(shared).lastRead()?.waitMs).toBeGreaterThanOrEqual(35);
  });

  it('a read on another thread (a pthread of the engine) is the last read the engine Worker sees in the shared block', async () => {
    const first = randomBytes(64);
    const late = randomBytes(256);
    const shared = makeLazyShared(2);
    await serve(shared, [new Uint8Array(first), new Uint8Array(late)]);
    new LazyFileFeed(shared, 0).ready();
    const engineSide = new LazyByteClient(shared);
    new LazyFileSource(meta('first', 'first.bin', first.length, 0), engineSide).readInto(new Uint8Array(64), 0);
    expect(engineSide.lastRead()).toEqual({ slot: 0, waitMs: 0 });
    // the page's download of slot 1 arrives 60 ms after the other thread asks for it
    const got = await readLazyInWorker(shared, meta('late.bin', 'late.bin', late.length, 1), () => {
      setTimeout(() => new LazyFileFeed(shared, 1).ready(), 60);
    });
    expect(Buffer.from(got).equals(late)).toBe(true);
    const last = engineSide.lastRead();
    expect(last?.slot).toBe(1);
    expect(last?.waitMs).toBeGreaterThanOrEqual(50);
  });

  it('the wait of a last read is kept in whole milliseconds', () => {
    const shared = makeLazyShared(1);
    const client = new LazyByteClient(shared);
    client.noteRead(0, 119999.6);
    expect(client.lastRead()).toEqual({ slot: 0, waitMs: 120000 });
    client.noteRead(0, 0);
    expect(client.lastRead()).toEqual({ slot: 0, waitMs: 0 });
  });

  it('as a host file: open and read work from the start, and the file stays after the release at the first idle', async () => {
    const data = randomBytes(64);
    const shared = makeLazyShared(1);
    await serve(shared, [new Uint8Array(data)]);
    new LazyFileFeed(shared, 0).ready();
    const mem = new WebAssembly.Memory({ initial: 1 });
    const files = new HostFiles(() => mem);
    const src = new LazyFileSource(meta('late', 'late.dll', data.length, 0), new LazyByteClient(shared));
    files.addPersistent('/data/late.dll', src);
    const orig: Record<string, unknown> = {
      fd_write: () => 0,
      fd_read: () => 52,
      fd_pread: () => 52,
      fd_seek: () => 70,
      fd_close: () => 52,
      __syscall_fstat64: () => 0,
    };
    installHostFiles({ env: orig, wasi_snapshot_preview1: orig } as unknown as WebAssembly.Imports, files);
    const sc = orig as Record<string, (...a: unknown[]) => number>;
    const u8 = new Uint8Array(mem.buffer),
      dv = new DataView(mem.buffer);
    u8.set(new TextEncoder().encode('/data/late.dll\0'), 100);
    const fd = sc.__syscall_openat!(-100, 100, 0, 0)!; // an open does not wait for the bytes (the size is known)
    expect(fd).toBeGreaterThanOrEqual(3);
    dv.setUint32(200, 300, true);
    dv.setUint32(204, 64, true);
    expect(sc.fd_read!(fd, 200, 1, 600)).toBe(0);
    expect(dv.getUint32(600, true)).toBe(64);
    expect(Buffer.from(u8.subarray(300, 364)).equals(data)).toBe(true);
    files.release();
    expect(files.has('/data/late.dll')).toBe(true);
    expect(sc.__syscall_openat!(-100, 100, 0, 0)).toBeGreaterThanOrEqual(3);
  });
});

describe('downloadLazy: the page side (verified, written to the stored copy, read back on demand)', () => {
  const body = randomBytes(300_000);
  const other = randomBytes(5000);
  const routes: Record<string, Buffer> = { '/a/one.dll': Buffer.from(body), '/a/two.bin': Buffer.from(other) };
  let server: http.Server;
  let base = '';

  const ref = (name: string, url: string, b: Buffer, over: Partial<LazyRef> = {}): LazyRef => ({
    name,
    path: name,
    url,
    size: b.length,
    sha256: sha(b),
    compression: 'identity',
    ...over,
  });
  const newStore = (packed = false): { store: AssetStore; root: FakeDir } => {
    const root = new FakeDir();
    const plain = AssetStore.open({ root: async () => root });
    return { store: packed ? plain.lazyCache() : plain, root };
  };
  const openWritables = (d: FakeDir): number => {
    let n = 0;
    for (const f of d.files.values()) n += f.writers;
    for (const s of d.dirs.values()) n += openWritables(s);
    return n;
  };
  const storedBytes = async (store: AssetStore, r: LazyRef): Promise<Uint8Array> => {
    const f = await store.get(r);
    if (!f) throw new Error(`${r.name} is not stored`);
    return new Uint8Array(await f.arrayBuffer());
  };
  /** the SHA-256 of a stored copy's decoded contents (a packed copy is read block by block) */
  const hashFor =
    (packed: boolean) =>
    async (file: StoredFile, r: AssetRef): Promise<string | null> =>
      packed ? hashLazyCacheBlob(new Blob([await file.arrayBuffer()]), r.size) : hashStoredBlob(file);

  it('starts a local server', async () => {
    server = http.createServer((req, res) => {
      const b = routes[req.url ?? ''];
      if (!b) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': b.length });
      res.end(b);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  it('verifies each file, writes it to the stored copy, sets its state, and reports in the manifest order', async () => {
    const r1 = ref('one.dll', '/a/one.dll', body),
      r2 = ref('two.bin', '/a/two.bin', other);
    const shared = makeLazyShared(2);
    const { store } = newStore();
    const results = await downloadLazy(
      [
        { ref: r1, feed: new LazyFileFeed(shared, 0) },
        { ref: r2, feed: new LazyFileFeed(shared, 1) },
      ],
      { baseUrl: base, store, hashStored: hashStoredBlob },
    );
    expect(results).toEqual([
      { name: 'one.dll', ok: true, message: null },
      { name: 'two.bin', ok: true, message: null },
    ]);
    expect(Buffer.from(await storedBytes(store, r1)).equals(body)).toBe(true);
    await serve(shared, [await storedBytes(store, r1), await storedBytes(store, r2)]);
    const got = new Uint8Array(body.length);
    expect(
      new LazyFileSource(meta('one.dll', 'one.dll', r1.size, 0), new LazyByteClient(shared)).readInto(got, 0),
    ).toBe(body.length);
    expect(Buffer.from(got).equals(body)).toBe(true);
  });

  it('a file downloaded into the packed store (the production write path) is read back by the byte server', async () => {
    const r1 = ref('one.dll', '/a/one.dll', body);
    const shared = makeLazyShared(1);
    const root = new FakeDir();
    const store = AssetStore.open({ root: async () => root }).lazyCache();
    const results = await downloadLazy([{ ref: r1, feed: new LazyFileFeed(shared, 0) }], {
      baseUrl: base,
      store,
      hashStored: hashStoredBlob,
    });
    expect(results).toEqual([{ name: 'one.dll', ok: true, message: null }]);
    const assets = async (): Promise<FakeDir> => {
      let d = root;
      for (const name of STORE_PATH) d = await d.getDirectoryHandle(name);
      return d;
    };
    const open = lazyStoredOpener(assets, [{ entry: lazyEntryName(r1), size: r1.size }], new Int32Array(shared.states));
    const f = await open(0);
    const out = new Uint8Array(body.length);
    expect(f?.read(out, 0)).toBe(body.length);
    expect(Buffer.from(out).equals(body)).toBe(true);
  });

  it('a file whose SHA-256 does not match fails: its state says so, nothing is stored, the others still come', async () => {
    const bad = ref('one.dll', '/a/one.dll', body, { sha256: 'f'.repeat(64) });
    const good = ref('two.bin', '/a/two.bin', other);
    const shared = makeLazyShared(2);
    const { store } = newStore();
    const seen: string[] = [];
    const results = await downloadLazy(
      [
        { ref: bad, feed: new LazyFileFeed(shared, 0) },
        { ref: good, feed: new LazyFileFeed(shared, 1) },
      ],
      { baseUrl: base, store, hashStored: hashStoredBlob },
      (r) => seen.push(r.name),
    );
    expect(results[0]).toMatchObject({ name: 'one.dll', ok: false });
    expect(results[0]?.message).toContain('SHA-256 mismatch');
    expect(results[1]).toMatchObject({ name: 'two.bin', ok: true });
    expect(seen).toEqual(['one.dll', 'two.bin']);
    expect(await store.get(bad)).toBeNull();
    expect(() =>
      new LazyFileSource(meta('one.dll', 'one.dll', bad.size, 0), new LazyByteClient(shared)).readInto(
        new Uint8Array(4),
        0,
      ),
    ).toThrow(/the download failed/);
  });

  it('a file that is not on the server fails with the HTTP status, and no write to the store is left open', async () => {
    const missing = ref('missing.bin', '/a/missing.bin', other);
    const shared = makeLazyShared(1);
    const { store, root } = newStore();
    const [r] = await downloadLazy([{ ref: missing, feed: new LazyFileFeed(shared, 0) }], {
      baseUrl: base,
      store,
      hashStored: hashStoredBlob,
    });
    expect(r).toMatchObject({ ok: false });
    expect(r?.message).toContain('HTTP 404');
    expect(openWritables(root)).toBe(0);
    expect(await store.get(missing)).toBeNull();
  });

  it('a stored copy that is already there is used without a download', async () => {
    const r2 = ref('two.bin', '/a/two.bin', other);
    const shared = makeLazyShared(1);
    const { store } = newStore();
    await downloadLazy([{ ref: r2, feed: new LazyFileFeed(shared, 0) }], {
      baseUrl: base,
      store,
      hashStored: hashStoredBlob,
    });
    let hits = 0;
    const srv = http.createServer((_req, res) => {
      hits++;
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const again = makeLazyShared(1);
      const [res] = await downloadLazy([{ ref: r2, feed: new LazyFileFeed(again, 0) }], {
        baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
        store,
        hashStored: hashStoredBlob,
      });
      expect(res).toEqual({ name: 'two.bin', ok: true, message: null });
      expect(hits).toBe(0);
    } finally {
      srv.close();
    }
  });

  it.each([false, true])(
    'discards a same-size corrupt stored copy and refetches before publishing READY (packed: %s)',
    async (packed) => {
      const r = ref('one.dll', '/a/one.dll', body);
      const shared = makeLazyShared(1);
      const states = new Int32Array(shared.states);
      const { store, root } = newStore(packed);
      const writer = (await store.begin(r))!;
      const corrupt = Buffer.from(body);
      corrupt[corrupt.length - 1]! ^= 1;
      await writer.write(corrupt);
      await writer.commit();
      const path = [...STORE_PATH, packed ? lazyEntryName(r) : entryName(r)].join('/');
      const oldFile = root.at(path);
      let hits = 0;
      const [res] = await downloadLazy([{ ref: r, feed: new LazyFileFeed(shared, 0) }], {
        baseUrl: base,
        store,
        hashStored: hashFor(packed),
        fetchImpl: async (url) => {
          hits++;
          expect(Atomics.load(states, 0)).toBe(LAZY_WAITING);
          expect(root.at(path)).not.toBe(oldFile);
          return fetch(url);
        },
      });
      expect(hits).toBe(1);
      expect(res).toMatchObject({ ok: true });
      expect(Atomics.load(states, 0)).toBe(LAZY_READY);
      expect(await hashFor(packed)((await store.get(r))!, r)).toBe(r.sha256);
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('rechecks the copy after waiting for another writer (packed: %s, corrupt: %s)', async (packed, corrupt) => {
    const r = ref('two.bin', '/a/two.bin', other);
    const shared = makeLazyShared(1);
    const { store } = newStore(packed);
    let first = true;
    let hits = 0;
    const [res] = await downloadLazy([{ ref: r, feed: new LazyFileFeed(shared, 0) }], {
      baseUrl: base,
      hashStored: hashFor(packed),
      store: {
        get: (ref) => store.get(ref),
        locate: (ref) => store.locate(ref),
        discard: (ref) => store.discard(ref),
        begin: async (ref) => {
          const writer = await store.begin(ref);
          if (!first) return writer;
          first = false;
          const bytes = Buffer.from(other);
          if (corrupt) bytes[0]! ^= 1;
          await writer!.write(bytes);
          await writer!.commit();
          return null; // the other writer committed just after we failed to acquire the lock
        },
      },
      fetchImpl: async (url) => {
        hits++;
        return fetch(url);
      },
    });
    expect(hits).toBe(corrupt ? 1 : 0);
    expect(res).toMatchObject({ ok: true });
    expect(Atomics.load(new Int32Array(shared.states), 0)).toBe(LAZY_READY);
    expect(await hashFor(packed)((await store.get(r))!, r)).toBe(r.sha256);
  });

  it('deduplicates on-demand downloadOneLazy fetches when downloadLazy runs afterward', async () => {
    let hitsOne = 0,
      hitsTwo = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/a/one.dll') {
        hitsOne++;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
        res.end(body);
        return;
      }
      if (req.url === '/a/two.bin') {
        hitsTwo++;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': other.length });
        res.end(other);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const srvBase = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const r1 = ref('one.dll', '/a/one.dll', body),
        r2 = ref('two.bin', '/a/two.bin', other);
      const shared = makeLazyShared(2);
      const { store } = newStore();
      const items = [
        { ref: r1, feed: new LazyFileFeed(shared, 0) },
        { ref: r2, feed: new LazyFileFeed(shared, 1) },
      ];
      const inFlight = new Map<string, Promise<LazyResult>>();
      const opts = { baseUrl: srvBase, store, hashStored: hashStoredBlob };
      const onDemand = downloadOneLazy(items[1]!, opts);
      inFlight.set(r2.path, onDemand);
      expect(await onDemand).toEqual({ name: 'two.bin', ok: true, message: null });
      const results = await downloadLazy(items, opts, undefined, inFlight);
      expect(results).toEqual([
        { name: 'one.dll', ok: true, message: null },
        { name: 'two.bin', ok: true, message: null },
      ]);
      expect(hitsOne).toBe(1);
      expect(hitsTwo).toBe(1);
    } finally {
      srv.close();
    }
  });

  it('keeps on-demand downloads unpaced and joins them after a background wait', async () => {
    const asset = ref('one.dll', '/a/one.dll', body);
    const { store } = newStore();
    const item = { ref: asset, feed: new LazyFileFeed(makeLazyShared(1), 0) };
    let hits = 0;
    const opts = {
      store,
      hashStored: hashStoredBlob,
      fetchImpl: async () => {
        hits++;
        return new Response(new Uint8Array(body));
      },
    };
    const inFlight = new Map<string, Promise<LazyResult>>();
    let admit!: () => void;
    const turn = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const background = downloadLazy([item], opts, undefined, inFlight, () => turn);
    expect(hits).toBe(0);
    expect(inFlight.has(asset.path)).toBe(false);

    const demand = downloadOneLazy(item, opts);
    inFlight.set(asset.path, demand);
    const result = await demand;
    expect(result.ok).toBe(true);
    expect(hits).toBe(1);
    admit();
    expect((await background)[0]).toBe(result);
    expect(hits).toBe(1);
  });

  it('closes the server', () => {
    server.close();
  });
});

describe('lazyStoredOpener: the byte server reads a stored copy through a sync access handle (Issue #1815)', () => {
  const putFile = async (dir: FakeDir, name: string, b: Uint8Array): Promise<void> => {
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    const encoder = new LazyCacheEncoder(b.length, w.write);
    await encoder.write(b);
    await encoder.finish();
    await w.close();
  };

  it('a READY copy is opened once and kept; it is read by range (a read longer than the scratch in pieces); a slot that is not READY is not opened', async () => {
    const data = randomBytes(LAZY_SCRATCH_BYTES + 500);
    const dir = new FakeDir();
    await putFile(dir, 'one.bin', data);
    const shared = makeLazyShared(2);
    const open = lazyStoredOpener(
      () => Promise.resolve(dir),
      [
        { entry: 'one.bin', size: data.length },
        { entry: 'two.bin', size: 4 },
      ],
      new Int32Array(shared.states),
    );
    expect(await open(0)).toBeNull();
    expect(dir.files.get('one.bin')?.syncOpens ?? 0).toBe(0);
    new LazyFileFeed(shared, 0).ready();
    const f = await open(0);
    expect(f?.size).toBe(data.length);
    const out = new Uint8Array(data.length);
    expect(f?.read(out, 0)).toBe(data.length);
    expect(Buffer.from(out).equals(data)).toBe(true);
    const range = new Uint8Array(201);
    expect(f?.read(range, LAZY_CACHE_BLOCK - 100)).toBe(range.length);
    expect(Buffer.from(range).equals(data.subarray(LAZY_CACHE_BLOCK - 100, LAZY_CACHE_BLOCK + 101))).toBe(true);
    expect(f?.read(new Uint8Array(10), data.length)).toBe(0);
    await open(0);
    expect(dir.files.get('one.bin')?.syncOpens).toBe(1);
    expect(await open(1)).toBeNull();
  });

  it('a block is read from the stored copy once for every read that falls in it (the engine reads in pieces smaller than a block)', async () => {
    const data = Buffer.alloc(LAZY_CACHE_BLOCK * 2 + 10, 'signature studio ');
    const dir = new FakeDir();
    await putFile(dir, 'pattern.bin', data);
    const shared = makeLazyShared(1);
    const open = lazyStoredOpener(
      () => Promise.resolve(dir),
      [{ entry: 'pattern.bin', size: data.length }],
      new Int32Array(shared.states),
    );
    new LazyFileFeed(shared, 0).ready();
    const f = await open(0);
    const file = dir.files.get('pattern.bin')!;
    const afterOpen = file.syncReads;
    const piece = new Uint8Array(4096);
    for (let at = 0; at < LAZY_CACHE_BLOCK; at += piece.length) {
      expect(f?.read(piece, at)).toBe(piece.length);
      expect(Buffer.from(piece).equals(data.subarray(at, at + piece.length))).toBe(true);
    }
    expect(file.syncReads - afterOpen).toBe(1);
    expect(f?.read(piece, LAZY_CACHE_BLOCK)).toBe(piece.length);
    expect(file.syncReads - afterOpen).toBe(2);
    expect(Buffer.from(piece).equals(data.subarray(LAZY_CACHE_BLOCK, LAZY_CACHE_BLOCK + piece.length))).toBe(true);
  });

  it('reads three adjacent misses in one sync OPFS call without reading outside the request', async () => {
    const data = Buffer.alloc(4 * LAZY_CACHE_BLOCK, 'signature studio ');
    data.fill('middle block ', LAZY_CACHE_BLOCK, 2 * LAZY_CACHE_BLOCK);
    const dir = new FakeDir();
    await putFile(dir, 'ranges.bin', data);
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).ready();
    const open = lazyStoredOpener(
      () => Promise.resolve(dir),
      [{ entry: 'ranges.bin', size: data.length }],
      new Int32Array(shared.states),
    );
    const f = (await open(0))!;
    const file = dir.files.get('ranges.bin')!;
    const afterOpen = file.syncReads;
    const dst = new Uint8Array(LAZY_SCRATCH_BYTES);
    expect(f.read(dst, 1)).toBe(dst.length);
    expect(Buffer.from(dst).equals(data.subarray(1, 1 + dst.length))).toBe(true);
    expect(f.read(dst, 1)).toBe(dst.length);
    expect(file.syncReads - afterOpen).toBe(1);
    expect(f.read(dst.subarray(0, 1), 3 * LAZY_CACHE_BLOCK)).toBe(1);
    expect(file.syncReads - afterOpen).toBe(2);
  });

  it('two lazy files read in turn each keep their block: each block is read from the stored copy once, not once per read', async () => {
    const a = randomBytes(LAZY_CACHE_BLOCK + 100);
    const b = Buffer.alloc(LAZY_CACHE_BLOCK + 100, 'signature studio ');
    const dir = new FakeDir();
    await putFile(dir, 'a.bin', a);
    await putFile(dir, 'b.bin', b);
    const shared = makeLazyShared(2);
    new LazyFileFeed(shared, 0).ready();
    new LazyFileFeed(shared, 1).ready();
    const open = lazyStoredOpener(
      () => Promise.resolve(dir),
      [
        { entry: 'a.bin', size: a.length },
        { entry: 'b.bin', size: b.length },
      ],
      new Int32Array(shared.states),
    );
    const fa = await open(0);
    const fb = await open(1);
    const readsA = dir.files.get('a.bin')!.syncReads;
    const readsB = dir.files.get('b.bin')!.syncReads;
    const piece = new Uint8Array(4096);
    for (let at = 0; at < LAZY_CACHE_BLOCK; at += piece.length) {
      expect(fa?.read(piece, at)).toBe(piece.length);
      expect(Buffer.from(piece).equals(a.subarray(at, at + piece.length))).toBe(true);
      expect(fb?.read(piece, at)).toBe(piece.length);
      expect(Buffer.from(piece).equals(b.subarray(at, at + piece.length))).toBe(true);
    }
    expect(dir.files.get('a.bin')!.syncReads - readsA).toBe(1);
    expect(dir.files.get('b.bin')!.syncReads - readsB).toBe(1);
  });

  it('a block that is no longer among the last few read is read again, and returns the same bytes (the kept blocks are bounded)', async () => {
    const data = randomBytes(8 * LAZY_CACHE_BLOCK);
    const dir = new FakeDir();
    await putFile(dir, 'long.bin', data);
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).ready();
    const open = lazyStoredOpener(
      () => Promise.resolve(dir),
      [{ entry: 'long.bin', size: data.length }],
      new Int32Array(shared.states),
    );
    const f = await open(0);
    const file = dir.files.get('long.bin')!;
    const one = new Uint8Array(16);
    const at = (block: number): number => block * LAZY_CACHE_BLOCK + 5;
    const readAt = (block: number): void => {
      expect(f?.read(one, at(block))).toBe(one.length);
      expect(Buffer.from(one).equals(data.subarray(at(block), at(block) + one.length))).toBe(true);
    };
    const afterOpen = file.syncReads;
    for (let block = 0; block < 8; block++) readAt(block);
    expect(file.syncReads - afterOpen).toBe(8);
    readAt(7);
    expect(file.syncReads - afterOpen).toBe(8);
    readAt(0);
    expect(file.syncReads - afterOpen).toBe(9);
  });

  it('rejects an invalid entry and closes its handle so it can be replaced', async () => {
    const dir = new FakeDir();
    await putFile(dir, 'short.bin', randomBytes(10));
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).ready();
    const open = lazyStoredOpener(
      () => Promise.resolve(dir),
      [{ entry: 'short.bin', size: 20 }],
      new Int32Array(shared.states),
    );
    // Changing the decoded size may leave an otherwise valid-looking table. Break its end offset instead.
    const bad = dir.files.get('short.bin')!;
    bad.data[bad.data.length - 1] = 255;
    await expect(open(0)).rejects.toThrow(/invalid lazy cache index/);
    expect(bad.syncOpen).toBe(0);
    await putFile(dir, 'short.bin', new Uint8Array(20));
    expect((await open(0))?.size).toBe(20);
  });

  it('two lazy files with the same bytes (one stored copy) are both read, through one handle', async () => {
    const data = randomBytes(300);
    const dir = new FakeDir();
    await putFile(dir, 'same.bin', data);
    const shared = makeLazyShared(2);
    new LazyFileFeed(shared, 0).ready();
    new LazyFileFeed(shared, 1).ready();
    const open = lazyStoredOpener(
      () => Promise.resolve(dir),
      [
        { entry: 'same.bin', size: data.length },
        { entry: 'same.bin', size: data.length },
      ],
      new Int32Array(shared.states),
    );
    for (const slot of [0, 1]) {
      const f = await open(slot);
      const out = new Uint8Array(data.length);
      expect(f?.read(out, 0)).toBe(data.length);
      expect(Buffer.from(out).equals(data)).toBe(true);
    }
    expect(dir.files.get('same.bin')?.syncOpens).toBe(1);
  });

  it('the store directory may not exist when the server starts: a read before it is made fails, and the next read finds it', async () => {
    const data = randomBytes(64);
    const root = new FakeDir();
    const assets = async (): Promise<FakeDir> => {
      let d = root;
      for (const s of STORE_PATH) d = await d.getDirectoryHandle(s);
      return d;
    };
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).ready();
    const open = lazyStoredOpener(assets, [{ entry: 'one.bin', size: data.length }], new Int32Array(shared.states));
    await expect(open(0)).rejects.toMatchObject({ name: 'NotFoundError' });
    let d = root;
    for (const s of STORE_PATH) d = await d.getDirectoryHandle(s, { create: true });
    await putFile(d, 'one.bin', data);
    const f = await open(0);
    const out = new Uint8Array(data.length);
    expect(f?.read(out, 0)).toBe(data.length);
    expect(Buffer.from(out).equals(data)).toBe(true);
  });
});

describe('a full storage quota (Issue #2160): the background stops, an on-demand read is answered from memory, a failure says why', () => {
  const body = randomBytes(200_000);
  const other = randomBytes(5000);
  let flakyHits = 0;
  let downHits = 0;
  let server: http.Server;
  let base = '';
  const quotaError = (): Error => Object.assign(new Error('the quota is full'), { name: 'QuotaExceededError' });
  const ref = (name: string, url: string, b: Buffer, over: Partial<LazyRef> = {}): LazyRef => ({
    name,
    path: name,
    url,
    size: b.length,
    sha256: sha(b),
    compression: 'identity',
    ...over,
  });
  // a store whose begin refuses the files whose SHA-256 `full` answers true for (the storage quota is full for them)
  const storeFull = (full: (sha256: string) => boolean): AssetCache => {
    const inner = AssetStore.open(fakeEnv(new FakeDir()));
    return {
      get: (r) => inner.get(r),
      locate: (r) => inner.locate(r),
      discard: (r) => inner.discard(r),
      begin: (r) => (full(r.sha256) ? Promise.reject(quotaError()) : inner.begin(r)),
    };
  };
  const stateOf = (shared: LazyShared, slot: number): number => Atomics.load(new Int32Array(shared.states), slot);

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/q/one.dll') {
        res.writeHead(200, { 'Content-Length': body.length });
        res.end(body);
        return;
      }
      if (req.url === '/q/flaky.bin') {
        flakyHits++;
        if (flakyHits === 1) {
          // late enough that a read started meanwhile finds the download in flight
          setTimeout(() => {
            res.writeHead(503);
            res.end();
          }, 1000);
          return;
        }
        res.writeHead(200, { 'Content-Length': other.length });
        res.end(other);
        return;
      }
      if (req.url === '/q/down.bin') {
        // breaks on the first attempt of a background download and on its two retries (LAZY_RETRIES), then comes
        downHits++;
        if (downHits <= 3) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Length': other.length });
        res.end(other);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => {
    server.close();
  });

  it('a background download stops at the first quota error: the rest are not fetched, both stay WAITING, and the failed one is not kept in the in-flight map', async () => {
    const r1 = ref('one.dll', '/q/one.dll', body);
    const r2 = ref('two.bin', '/q/two.bin', other);
    const shared = makeLazyShared(2);
    const inFlight = new Map<string, Promise<LazyResult>>();
    let hits = 0;
    const seen: LazyResult[] = [];
    const results = await downloadLazy(
      [
        { ref: r1, feed: new LazyFileFeed(shared, 0) },
        { ref: r2, feed: new LazyFileFeed(shared, 1) },
      ],
      {
        baseUrl: base,
        store: storeFull((h) => h === sha(body)),
        hashStored: hashStoredBlob,
        fetchImpl: async (url) => {
          hits++;
          return fetch(url);
        },
      },
      (r) => seen.push(r),
      inFlight,
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: 'one.dll', ok: false, quota: true });
    expect(results[0]?.message).toContain('QuotaExceededError');
    expect(seen).toEqual(results);
    expect(hits).toBe(0);
    expect(stateOf(shared, 0)).toBe(LAZY_WAITING);
    expect(stateOf(shared, 1)).toBe(LAZY_WAITING);
    expect(inFlight.size).toBe(0);
  });

  it('an on-demand read after that: the verified bytes go to the byte server first, and the file is READY only after its answer', async () => {
    const r1 = ref('one.dll', '/q/one.dll', body);
    const shared = makeLazyShared(1);
    let delivered = null as Uint8Array | null;
    const delivery: LazyDelivery = {
      memory: async (path, bytes) => {
        expect(path).toBe('one.dll');
        expect(stateOf(shared, 0)).toBe(LAZY_WAITING);
        delivered = bytes.slice();
      },
    };
    const res = await downloadOneLazy(
      { ref: r1, feed: new LazyFileFeed(shared, 0) },
      { baseUrl: base, store: storeFull(() => true), hashStored: hashStoredBlob },
      undefined,
      delivery,
    );
    expect(res).toEqual({ name: 'one.dll', ok: true, message: null });
    expect(stateOf(shared, 0)).toBe(LAZY_READY);
    expect(delivered && Buffer.from(delivered).equals(body)).toBe(true);
    // the byte server answers the engine's read from the bytes it holds (a server over the same bytes, as in the byte server's tests)
    await serve(shared, [delivered]);
    const got = new Uint8Array(body.length);
    expect(
      new LazyFileSource(meta('one.dll', 'one.dll', body.length, 0), new LazyByteClient(shared)).readInto(got, 0),
    ).toBe(body.length);
    expect(Buffer.from(got).equals(body)).toBe(true);
  });

  it('an on-demand transfer that breaks (HTTP 503) is retried, and the file comes', async () => {
    flakyHits = 0;
    const r = ref('flaky.bin', '/q/flaky.bin', other);
    const shared = makeLazyShared(1);
    const delivery: LazyDelivery = { memory: async () => {} };
    const res = await downloadOneLazy(
      { ref: r, feed: new LazyFileFeed(shared, 0) },
      { baseUrl: base, store: storeFull(() => false), hashStored: hashStoredBlob },
      undefined,
      delivery,
    );
    expect(res).toEqual({ name: 'flaky.bin', ok: true, message: null });
    expect(flakyHits).toBe(2);
    expect(stateOf(shared, 0)).toBe(LAZY_READY);
  });

  it('a failed download is not kept in the in-flight map, and the engine says why it failed (the HTTP status, the verification)', async () => {
    const missing = ref('missing.bin', '/q/missing.bin', other);
    const bad = ref('bad.bin', '/q/one.dll', body, { sha256: 'f'.repeat(64) });
    const shared = makeLazyShared(2);
    const inFlight = new Map<string, Promise<LazyResult>>();
    const results = await downloadLazy(
      [
        { ref: missing, feed: new LazyFileFeed(shared, 0) },
        { ref: bad, feed: new LazyFileFeed(shared, 1) },
      ],
      { baseUrl: base, store: storeFull(() => false), hashStored: hashStoredBlob },
      undefined,
      inFlight,
    );
    expect(results.map((r) => r.ok)).toEqual([false, false]);
    expect(inFlight.size).toBe(0);
    const src0 = new LazyFileSource(meta('missing.bin', 'missing.bin', other.length, 0), new LazyByteClient(shared));
    expect(() => src0.readInto(new Uint8Array(4), 0)).toThrow(/missing\.bin: the download failed \(HTTP 404\)/);
    const src1 = new LazyFileSource(meta('bad.bin', 'bad.bin', body.length, 1), new LazyByteClient(shared));
    expect(() => src1.readInto(new Uint8Array(4), 0)).toThrow(
      /bad\.bin: the download failed \(the bytes do not match the manifest/,
    );
  });

  it('a feed that fails with a quota, or with a status, names it in the engine error', () => {
    const shared = makeLazyShared(2);
    new LazyFileFeed(shared, 0).fail({ code: 'quota' });
    new LazyFileFeed(shared, 1).fail({ code: 'http', status: 503 });
    const q = new LazyFileSource(meta('q', 'q.bin', 4, 0), new LazyByteClient(shared));
    expect(() => q.readInto(new Uint8Array(4), 0)).toThrow(
      /q\.bin: the download failed \(the browser storage quota is full\)/,
    );
    const h = new LazyFileSource(meta('h', 'h.bin', 4, 1), new LazyByteClient(shared));
    expect(() => h.readInto(new Uint8Array(4), 0)).toThrow(/h\.bin: the download failed \(HTTP 503\)/);
  });

  it('a stored copy that another page is still writing is named so, not as a broken transfer', () => {
    const f = lazyFailOf(new LoadError('fetch', `${base}/q/x`, 'another page did not finish writing this file'));
    expect(f).toEqual({ code: 'busy' });
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).fail(f);
    const src = new LazyFileSource(meta('b', 'b.bin', 4, 0), new LazyByteClient(shared));
    expect(() => src.readInto(new Uint8Array(4), 0)).toThrow(
      /b\.bin: the download failed \(another page is still writing the stored copy\)/,
    );
  });

  it("a background download that keeps breaking (HTTP 503) fails, and the engine's read asks for it again and gets the file (Issue #2160)", async () => {
    downHits = 0;
    const r = ref('down.bin', '/q/down.bin', other);
    const shared = makeLazyShared(1);
    await serve(shared, [other]);
    const feed = new LazyFileFeed(shared, 0);
    const opts = { baseUrl: base, store: AssetStore.open(fakeEnv(new FakeDir())), hashStored: hashStoredBlob };
    const background = await downloadLazy([{ ref: r, feed }], opts, undefined, new Map());
    expect(background[0]).toMatchObject({ name: 'down.bin', ok: false });
    expect(background[0]?.message).toContain('HTTP 503');
    expect(downHits).toBe(3);
    expect(lazyStateOf(stateOf(shared, 0))).toBe(LAZY_FAILED);
    const asked: string[] = [];
    const pending: Promise<LazyResult>[] = [];
    const got = await readLazyInWorker(shared, meta('down.bin', 'down.bin', other.length, 0), (path) => {
      asked.push(path);
      pending.push(downloadOneLazy({ ref: r, feed }, opts, undefined, { memory: async () => {} }));
    });
    expect(asked).toEqual(['down.bin']);
    expect(await Promise.all(pending)).toEqual([{ name: 'down.bin', ok: true, message: null }]);
    expect(Buffer.from(got).equals(other)).toBe(true);
    expect(downHits).toBe(4);
    expect(stateOf(shared, 0)).toBe(LAZY_READY);
  });

  it("a transfer that breaks while the engine's read waits on an in-flight background download is retried, and the read still gets the file (Issue #2160)", async () => {
    flakyHits = 0;
    const r = ref('flaky.bin', '/q/flaky.bin', other);
    const shared = makeLazyShared(1);
    await serve(shared, [other]);
    const feed = new LazyFileFeed(shared, 0);
    const opts = { baseUrl: base, store: AssetStore.open(fakeEnv(new FakeDir())), hashStored: hashStoredBlob };
    const inFlight = new Map<string, Promise<LazyResult>>();
    // the download that starts at the engine's start (main.ts wireLazyDownloads): no on-demand delivery
    const background = downloadLazy([{ ref: r, feed }], opts, undefined, inFlight);
    const joined: Promise<LazyResult>[] = [];
    const got = await readLazyInWorker(shared, meta('flaky.bin', 'flaky.bin', other.length, 0), (path) => {
      // the page's lazyFetchOne joins the download that is in flight
      const p = inFlight.get(path);
      if (p) joined.push(p);
    });
    expect(joined).toHaveLength(1);
    expect(Buffer.from(got).equals(other)).toBe(true);
    expect(await Promise.all(joined)).toEqual([{ name: 'flaky.bin', ok: true, message: null }]);
    expect(await background).toEqual([{ name: 'flaky.bin', ok: true, message: null }]);
    expect(flakyHits).toBe(2);
    expect(stateOf(shared, 0)).toBe(LAZY_READY);
  });

  it('a read asks for a failed file a bounded number of times, then it fails by name without asking again', () => {
    const shared = makeLazyShared(1);
    new LazyFileFeed(shared, 0).fail({ code: 'http', status: 404 });
    const asked: string[] = [];
    const src = new LazyFileSource(meta('n', 'n.bin', 4, 0), new LazyByteClient(shared), {
      onNeed: (p) => {
        asked.push(p);
        new LazyFileFeed(shared, 0).fail({ code: 'http', status: 404 });
      },
    });
    for (let i = 0; i < LAZY_ASKS + 1; i++) {
      expect(() => src.readInto(new Uint8Array(4), 0)).toThrow(/n\.bin: the download failed \(HTTP 404\)/);
    }
    expect(asked).toHaveLength(LAZY_ASKS);
  });

  it('an on-demand download whose stored copy the quota refuses, and whose memory re-fetch breaks (HTTP 503), is retried and the file comes', async () => {
    flakyHits = 0;
    const r = ref('flaky.bin', '/q/flaky.bin', other);
    const shared = makeLazyShared(1);
    const kept: Uint8Array[] = [];
    const delivery: LazyDelivery = {
      memory: async (_path, bytes) => {
        kept.push(bytes.slice());
      },
    };
    const res = await downloadOneLazy(
      { ref: r, feed: new LazyFileFeed(shared, 0) },
      { baseUrl: base, store: storeFull(() => true), hashStored: hashStoredBlob },
      undefined,
      delivery,
    );
    expect(res).toEqual({ name: 'flaky.bin', ok: true, message: null });
    expect(flakyHits).toBe(2);
    expect(kept.length).toBe(1);
    expect(Buffer.from(kept[0] ?? new Uint8Array()).equals(other)).toBe(true);
    expect(stateOf(shared, 0)).toBe(LAZY_READY);
  });
});
