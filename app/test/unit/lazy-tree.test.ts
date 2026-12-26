import { afterAll, describe, expect, it } from 'vitest';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChunkCache, ChunkedSource } from '../../src/engine/chunked-source.ts';
import {
  ChunkIoError,
  SabChunkClient,
  ERR_BUSY,
  ERR_LENGTH,
  ERR_STORE,
  LOCK,
  makeChunkIoShared,
  type ChunkIoShared,
} from '../../src/engine/chunk-io.ts';
import {
  ChunkStoreError,
  FetchChunkStore,
  OpfsChunkStore,
  sha256Hex,
  type ChunkDirectory,
  type ChunkStore,
} from '../../src/engine/chunk-store.ts';
import { HostFiles, installHostFiles } from '../../src/engine/hostfiles.ts';
import { mountLazyTree, vfsSeedRoot } from '../../src/engine/lazy-tree.ts';
import { XmodLoader } from '../../src/engine/xmod.ts';
import { parseIndex, VfsIndexError, type VfsIndex } from '../../src/engine/vfs-index.ts';
import {
  BASE_FT,
  MOUNT,
  generate,
  pattern,
  standardTree,
  writeTree,
  type GenEntry,
  type GenStream,
} from './helpers/lazy-tree-gen.ts';
import { SyncDirClient } from './helpers/sync-dir-client.ts';

// The expected bytes are the original files of the generator (pattern(n, seed)), not anything the code under test produced.

function expectedFiles(entries: GenEntry[]): Map<string, Uint8Array> {
  const m = new Map<string, Uint8Array>();
  for (const e of entries) if (e.kind === 'file') m.set(e.path, e.data);
  return m;
}

function readAll(src: ChunkedSource, off: number, size: number, piece = 777): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  while (at < size) {
    const n = src.readInto(out.subarray(at, Math.min(size, at + piece)), off + at);
    if (n === 0) throw new Error(`short read at ${off + at}`);
    at += n;
  }
  return out;
}

describe('FLVFSIX1: the index reader', () => {
  const t = standardTree();
  const g = generate(t.entries, t.streams);

  it('stream table only, by default; full entries on request (names, times, attributes, offsets)', () => {
    const lite = parseIndex(g.index);
    expect(lite.entries).toEqual([]);
    expect(lite.mount).toBe(MOUNT);
    expect(lite.baseFt).toBe(BASE_FT);
    expect(lite.streams.map((s) => [s.name, s.coding, s.chunkSize, s.logical])).toEqual([
      ['small-bin', 0, 1024, 3015],
      ['large-pcm', 1, 4096, 18192],
    ]);
    expect(lite.streams[0]?.chunks.length).toBe(3);
    expect(lite.streams[1]?.chunks.length).toBe(5);
    const full = parseIndex(g.index, { entries: true });
    expect(full.nDirs).toBe(3);
    expect(full.nFiles).toBe(6);
    expect(full.entries.map((e) => e.path)).toEqual(t.entries.map((e) => e.path));
    const jp = full.entries.find((e) => e.path.endsWith('日本語.txt'));
    expect(jp).toMatchObject({ kind: 'file', stream: 0, size: 5, offset: 10, attrs: 0x21 });
    expect(jp?.mtimeFt).toBe(BASE_FT - 50n * 10000000n);
    const big = full.entries.find((e) => e.path === 'Data/big.dat');
    expect(big).toMatchObject({ stream: 1, size: 10000, offset: 0 });
    expect(full.entries.find((e) => e.path === 'Data/exact.dat')).toMatchObject({ offset: 10000, size: 8192 });
    expect(full.entries.find((e) => e.path === 'Data/Patches/zero.bin')).toMatchObject({ size: 0, offset: 10 });
  });

  it('a per-file SHA-256 (flags bit 0) is skipped over', () => {
    const f = generate(t.entries, t.streams, MOUNT, 1);
    expect(parseIndex(f.index, { entries: true }).entries.length).toBe(9);
  });

  it('every proper prefix is refused by name, and no single-byte change throws anything but VfsIndexError', () => {
    for (let k = 0; k < g.index.length; k++)
      expect(() => parseIndex(g.index.subarray(0, k), { entries: true })).toThrow(VfsIndexError);
    for (let k = 0; k < g.index.length; k++) {
      for (const x of [0xff, 0x80]) {
        const c = Uint8Array.from(g.index);
        c[k] = (c[k] as number) ^ x;
        try {
          parseIndex(c, { entries: true });
        } catch (e) {
          expect(e).toBeInstanceOf(VfsIndexError);
        }
      }
    }
  });

  it('limits: 17 streams, a chunk over 8 MiB, a name outside [A-Za-z0-9._-], a wrong chunk count, files that do not add up', () => {
    const many = generate(t.entries, [
      ...t.streams,
      ...Array.from({ length: 15 }, (_, i) => ({ name: `x${i}`, coding: 0 as const, chunkSize: 1024 })),
    ]);
    expect(() => parseIndex(many.index)).toThrow(/17 streams/);
    const huge = generate(t.entries, [{ ...t.streams[0]!, chunkSize: 9 * 1024 * 1024 }, t.streams[1]!]);
    expect(() => parseIndex(huge.index)).toThrow(/chunk size/);
    const slash = generate(t.entries, [{ ...t.streams[0]!, name: 'a/b' }, t.streams[1]!]);
    expect(() => parseIndex(slash.index)).toThrow(/name/);
    const dots = generate(t.entries, [{ ...t.streams[0]!, name: '..' }, t.streams[1]!]);
    expect(() => parseIndex(dots.index)).toThrow(/name/);
    const bad = Uint8Array.from(g.index);
    bad.set([9], 8); // version 9
    expect(() => parseIndex(bad)).toThrow(/version 9/);
  });
});

describe('ChunkedSource and the chunk cache', () => {
  const t = standardTree();
  const g = generate(t.entries, t.streams);
  const dir = mkdtempSync(join(tmpdir(), 'lazy-tree-'));
  writeTree(dir, g);
  const idx = parseIndex(g.index, { entries: true });
  const files = expectedFiles(t.entries);

  it('reads every file back, in odd pieces, across chunk boundaries (identity and brotli streams)', () => {
    const client = new SyncDirClient(dir, idx.streams);
    const cache = new ChunkCache(1 << 20);
    const srcs = idx.streams.map((s, i) => new ChunkedSource(s, i, client, cache));
    for (const e of idx.entries) {
      if (e.kind !== 'file') continue;
      const got = readAll(srcs[e.stream as number] as ChunkedSource, e.offset as number, e.size as number, 333);
      expect(Buffer.compare(Buffer.from(got), Buffer.from(files.get(e.path) as Uint8Array)), e.path).toBe(0);
    }
  });

  it('reads at the end and past it answer 0; a read that ends in the next chunk is one piece of two chunks', () => {
    const client = new SyncDirClient(dir, idx.streams);
    const src = new ChunkedSource(idx.streams[1] as (typeof idx.streams)[number], 1, client, new ChunkCache(1 << 20));
    expect(src.size).toBe(18192);
    expect(src.readInto(new Uint8Array(10), 18192)).toBe(0);
    expect(src.readInto(new Uint8Array(10), 99999)).toBe(0);
    const buf = new Uint8Array(100);
    expect(src.readInto(buf, 4090)).toBe(100); // 6 bytes of chunk 0, 94 of chunk 1
    const all = generate(t.entries, t.streams).streams[1] as Uint8Array;
    expect(Buffer.compare(Buffer.from(buf), Buffer.from(all.subarray(4090, 4190)))).toBe(0);
    expect(client.fetches).toBe(2);
    expect(src.readInto(buf, 4100)).toBe(100); // chunk 1 again: from the cache
    expect(client.fetches).toBe(2);
    expect(src.readInto(new Uint8Array(5000), 18000)).toBe(192); // the short last chunk
  });

  it('the cache keeps within its budget (the chunk just read always stays) and counts hits, misses, evictions', () => {
    const client = new SyncDirClient(dir, idx.streams);
    const cache = new ChunkCache(5000); // room for one 4096-byte chunk of the brotli stream
    const src = new ChunkedSource(idx.streams[1] as (typeof idx.streams)[number], 1, client, cache);
    for (const at of [0, 4096, 8192, 0]) src.readInto(new Uint8Array(1), at);
    expect(cache.stats.misses).toBe(4);
    expect(cache.stats.hits).toBe(0);
    expect(cache.stats.evictions).toBe(3);
    expect(cache.stats.heldBytes).toBeLessThanOrEqual(5000);
    src.readInto(new Uint8Array(1), 5);
    expect(cache.stats.hits).toBe(1);
  });
});

describe('FetchChunkStore', () => {
  const body = pattern(2048, 9);
  const sha = createHash('sha256').update(body).digest('hex');
  const resp = (b: Uint8Array, status = 200): Response =>
    new Response(status === 200 ? (b as Uint8Array<ArrayBuffer>) : null, { status });

  it('gets <chunkPrefix><sha>.chk, checks length and hash, retries after a failure with the HTTP cache bypassed', async () => {
    const seen: Array<[string, RequestInit | undefined]> = [];
    let n = 0;
    const store = new FetchChunkStore('https://example.test/assets/x/vfs/', {
      fetchFn: (async (u: string | URL | Request, init?: RequestInit) => {
        seen.push([typeof u === 'string' ? u : u instanceof URL ? u.href : u.url, init]);
        n++;
        return n === 1 ? resp(body, 500) : resp(body);
      }) as typeof fetch,
    });
    const got = await store.get(sha, 0, 2048);
    expect(Buffer.compare(Buffer.from(got), Buffer.from(body))).toBe(0);
    expect(seen[0]?.[0]).toBe(`https://example.test/assets/x/vfs/${sha}.chk`);
    expect(seen[1]?.[1]).toEqual({ cache: 'reload' });
    expect(store.retries).toBe(1);
    expect(store.fetched).toBe(1);
  });

  it('refuses bytes that do not hash to their name, a wrong length, and a name that is not a SHA-256', async () => {
    const wrong = pattern(2048, 10);
    const s1 = new FetchChunkStore('https://e.test/', {
      attempts: 2,
      fetchFn: (async () => resp(wrong)) as typeof fetch,
    });
    await expect(s1.get(sha, 0, 2048)).rejects.toThrow(ChunkStoreError);
    const s2 = new FetchChunkStore('https://e.test/', {
      attempts: 1,
      fetchFn: (async () => resp(body)) as typeof fetch,
    });
    await expect(s2.get(sha, 0, 2047)).rejects.toThrow(/the index says 2047/);
    await expect(s2.get('../etc/passwd', 0, 1)).rejects.toThrow(/not a SHA-256/);
    expect(await sha256Hex(body)).toBe(sha);
  });

  it('a network error is retried and then reported with the count of tries', async () => {
    const s = new FetchChunkStore('https://e.test/', {
      attempts: 3,
      fetchFn: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    await expect(s.get(sha, 0, 2048)).rejects.toThrow(/offline.*after 3 tries/);
    expect(s.retries).toBe(2);
  });
});

describe('FetchChunkStore: a try has a deadline', () => {
  const body = pattern(2048, 9);
  const sha = createHash('sha256').update(body).digest('hex');

  it('a try that gets no answer in time is a failed try, and the tries are used up', async () => {
    const store = new FetchChunkStore('https://e.test/', {
      attempts: 2,
      timeoutMs: 40,
      fetchFn: (() => new Promise(() => {})) as typeof fetch,
    });
    const t0 = performance.now();
    await expect(store.get(sha, 0, 2048)).rejects.toThrow(/no answer in 40 ms.*after 2 tries/);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(store.retries).toBe(1);
  });

  it('a signal that ends the wait stops the tries at once: nothing is asked again, and the get rejects as abandoned', async () => {
    let asked = 0;
    const store = new FetchChunkStore('https://e.test/', {
      attempts: 3,
      timeoutMs: 10000,
      fetchFn: ((_u: string, init?: RequestInit) => {
        asked++;
        return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      }) as typeof fetch,
    });
    const ac = new AbortController();
    const got = store.get(sha, 0, 2048, ac.signal);
    setTimeout(() => ac.abort(), 20);
    await expect(got).rejects.toThrow(/abandoned/);
    expect(asked).toBe(1);
    expect(store.retries).toBe(0);
  });
});

class MemChunkDirectory implements ChunkDirectory {
  readonly files = new Map<string, Uint8Array>();
  failWrites = false;
  async read(name: string): Promise<Uint8Array | null> {
    const b = this.files.get(name);
    return b ? new Uint8Array(b) : null;
  }
  async write(name: string, bytes: Uint8Array): Promise<void> {
    if (this.failWrites) throw new Error('the storage quota is full');
    this.files.set(name, new Uint8Array(bytes));
  }
  async remove(name: string): Promise<void> {
    this.files.delete(name);
  }
}

describe('OpfsChunkStore: a fetched chunk is kept and checked on every use', () => {
  const body = pattern(2048, 9);
  const sha = createHash('sha256').update(body).digest('hex');
  const name = `${sha}.chk`;

  function countingInner(): { inner: ChunkStore; asked: () => number } {
    let n = 0;
    return {
      inner: {
        async get(_sha, _coding, length) {
          n++;
          if (length !== body.length) throw new Error('wrong length asked');
          return new Uint8Array(body);
        },
      },
      asked: () => n,
    };
  }

  it('a chunk is fetched once and answered from the directory after that', async () => {
    const dir = new MemChunkDirectory();
    const { inner, asked } = countingInner();
    const store = new OpfsChunkStore(inner, dir);
    expect(Buffer.compare(Buffer.from(await store.get(sha, 0, 2048)), Buffer.from(body))).toBe(0);
    expect(asked()).toBe(1);
    expect(Buffer.compare(Buffer.from(dir.files.get(name) as Uint8Array), Buffer.from(body))).toBe(0);
    expect(Buffer.compare(Buffer.from(await store.get(sha, 0, 2048)), Buffer.from(body))).toBe(0);
    expect(asked()).toBe(1);
    expect(store.stats).toEqual({ kept: 1, fetched: 1, discarded: 0, unkept: 0 });
  });

  it('a kept copy with one byte changed, or of another length, is removed and the chunk is fetched again', async () => {
    const dir = new MemChunkDirectory();
    const { inner, asked } = countingInner();
    const store = new OpfsChunkStore(inner, dir);
    await store.get(sha, 0, 2048);
    const flipped = new Uint8Array(body);
    flipped[7] = (flipped[7] as number) ^ 1;
    dir.files.set(name, flipped);
    expect(Buffer.compare(Buffer.from(await store.get(sha, 0, 2048)), Buffer.from(body))).toBe(0);
    expect(asked()).toBe(2);
    expect(store.stats.discarded).toBe(1);
    expect(Buffer.compare(Buffer.from(dir.files.get(name) as Uint8Array), Buffer.from(body))).toBe(0);
    dir.files.set(name, body.subarray(0, 100));
    expect(Buffer.compare(Buffer.from(await store.get(sha, 0, 2048)), Buffer.from(body))).toBe(0);
    expect(asked()).toBe(3);
    expect(store.stats.discarded).toBe(2);
  });

  it('a copy that cannot be kept (the quota is full) is served all the same and counted', async () => {
    const dir = new MemChunkDirectory();
    dir.failWrites = true;
    const { inner, asked } = countingInner();
    const store = new OpfsChunkStore(inner, dir);
    expect(Buffer.compare(Buffer.from(await store.get(sha, 0, 2048)), Buffer.from(body))).toBe(0);
    expect(store.stats.unkept).toBe(1);
    expect(dir.files.size).toBe(0);
    await store.get(sha, 0, 2048);
    expect(asked()).toBe(2);
  });

  it('a chunk the inner store refuses is refused, and nothing is kept', async () => {
    const dir = new MemChunkDirectory();
    const store = new OpfsChunkStore(
      {
        async get() {
          throw new ChunkStoreError('HTTP 404');
        },
      },
      dir,
    );
    await expect(store.get(sha, 0, 2048)).rejects.toThrow(/HTTP 404/);
    expect(dir.files.size).toBe(0);
  });
});

function spawnIoWorker(
  shared: ChunkIoShared,
  streams: VfsIndex['streams'],
  dir: string,
  opts: { failSha?: string[]; hangSha?: string[]; delayMs?: number; wrongLength?: boolean } = {},
): Promise<{ w: Worker; done: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./helpers/chunk-io-node-worker.ts', import.meta.url), {
      workerData: { shared, streams, dir, ...opts },
    });
    let done!: (n: number) => void;
    const donep = new Promise<number>((r) => {
      done = r;
    });
    w.on('message', (m: { type: string; served?: number; message?: string }) => {
      if (m.type === 'ready') resolve({ w, done: donep });
      else if (m.type === 'done') done(m.served as number);
      else if (m.type === 'error') reject(new Error(m.message));
    });
    w.on('error', reject);
  });
}

describe('SabChunkClient + serveChunkIo in a real worker thread (Atomics.wait on both sides)', () => {
  const t = standardTree();
  const g = generate(t.entries, t.streams);
  const dir = mkdtempSync(join(tmpdir(), 'lazy-tree-io-'));
  writeTree(dir, g);
  const idx = parseIndex(g.index, { entries: true });
  const files = expectedFiles(t.entries);

  it('serves every chunk of both streams, in an order that revisits chunks, and the client copy is the decoded bytes', async () => {
    const shared = makeChunkIoShared(4096);
    const { w, done } = await spawnIoWorker(shared, idx.streams, dir);
    const client = new SabChunkClient(shared);
    for (const [si, s] of idx.streams.entries()) {
      const order = [...s.chunks.keys()];
      for (const c of [...order, ...order.slice().reverse()]) {
        const b = client.fetchChunk(si, c);
        const want = (g.streams[si] as Uint8Array).subarray(
          c * s.chunkSize,
          Math.min(s.logical, (c + 1) * s.chunkSize),
        );
        expect(Buffer.compare(Buffer.from(b), Buffer.from(want)), `stream ${si} chunk ${c}`).toBe(0);
      }
    }
    expect(client.fetches).toBe(2 * (3 + 5));
    client.close();
    expect(await done).toBe(2 * (3 + 5));
    await w.terminate();
  });

  it('a ChunkedSource over the SAB client reads files whole and in pieces (the engine thread blocks while the other thread fetches)', async () => {
    const shared = makeChunkIoShared(4096);
    const { w, done } = await spawnIoWorker(shared, idx.streams, dir, { delayMs: 2 });
    const client = new SabChunkClient(shared);
    const cache = new ChunkCache(8192);
    const srcs = idx.streams.map((s, i) => new ChunkedSource(s, i, client, cache));
    for (const e of idx.entries) {
      if (e.kind !== 'file') continue;
      const got = readAll(srcs[e.stream as number] as ChunkedSource, e.offset as number, e.size as number, 1500);
      expect(Buffer.compare(Buffer.from(got), Buffer.from(files.get(e.path) as Uint8Array)), e.path).toBe(0);
    }
    client.close();
    await done;
    await w.terminate();
  });

  it('a chunk the store refuses is an ERR_STORE error, the channel is usable afterwards, and an unknown chunk number is refused', async () => {
    const shared = makeChunkIoShared(4096);
    const refused = (idx.streams[0] as (typeof idx.streams)[number]).chunks[1] as string;
    const { w, done } = await spawnIoWorker(shared, idx.streams, dir, { failSha: [refused] });
    const client = new SabChunkClient(shared);
    expect(() => client.fetchChunk(0, 1)).toThrow(ChunkIoError);
    try {
      client.fetchChunk(0, 1);
    } catch (e) {
      expect((e as ChunkIoError).code).toBe(ERR_STORE);
    }
    expect(client.fetchChunk(0, 0).length).toBe(1024);
    expect(() => client.fetchChunk(0, 99)).toThrow(ChunkIoError);
    expect(() => client.fetchChunk(7, 0)).toThrow(ChunkIoError);
    client.close();
    await done;
    await w.terminate();
  });

  it('no I/O Worker: the engine thread gives up after the timeout instead of waiting for ever, and the next request is asked again (the channel is not closed)', () => {
    const shared = makeChunkIoShared(4096);
    const client = new SabChunkClient(shared, { timeoutMs: 150 });
    const t0 = performance.now();
    expect(() => client.fetchChunk(0, 0)).toThrow(/no reply/);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(140);
    expect(() => client.fetchChunk(0, 0)).toThrow(/no reply/);
    expect(Atomics.load(new Int32Array(shared.ctrl), LOCK)).toBe(0);
  });

  it('beforeWait runs once before each request blocks, while the channel is still free for it', () => {
    const shared = makeChunkIoShared(4096);
    const lockAtCall: number[] = [];
    const client = new SabChunkClient(shared, {
      timeoutMs: 50,
      beforeWait: () => lockAtCall.push(Atomics.load(new Int32Array(shared.ctrl), LOCK)),
    });
    expect(() => client.fetchChunk(0, 0)).toThrow(/no reply/);
    expect(() => client.fetchChunk(0, 1)).toThrow(/no reply/);
    expect(lockAtCall).toEqual([0, 0]);
  });

  it('a reply that comes after its request gave up is not taken for the next request', async () => {
    const shared = makeChunkIoShared(4096);
    const { w, done } = await spawnIoWorker(shared, idx.streams, dir, { delayMs: 300 });
    const impatient = new SabChunkClient(shared, { timeoutMs: 80 });
    expect(() => impatient.fetchChunk(0, 0)).toThrow(/no reply/);
    const patient = new SabChunkClient(shared, { timeoutMs: 10000 });
    const got = patient.fetchChunk(1, 1);
    expect(await sha256Hex(got)).toBe(idx.streams[1]?.chunks[1]);
    patient.close();
    await done;
    await w.terminate();
  });

  it('a fetch that never answers is given up by its engine thread, the I/O Worker stops that fetch, and the next chunk is answered within its own deadline', async () => {
    const shared = makeChunkIoShared(4096);
    const hung = idx.streams[0]?.chunks[0] as string;
    const { w, done } = await spawnIoWorker(shared, idx.streams, dir, { hangSha: [hung] });
    const client = new SabChunkClient(shared, { timeoutMs: 200 });
    expect(() => client.fetchChunk(0, 0)).toThrow(/no reply/);
    const got = client.fetchChunk(1, 1);
    expect(await sha256Hex(got)).toBe(idx.streams[1]?.chunks[1]);
    client.close();
    await done;
    await w.terminate();
  });

  it('several engine threads share the channel: their requests are taken one at a time, and each thread gets the bytes it asked for', async () => {
    const shared = makeChunkIoShared(4096);
    const { w, done } = await spawnIoWorker(shared, idx.streams, dir);
    const rounds = 4;
    const clients = [0, 1].map(
      () =>
        new Worker(new URL('./helpers/chunk-client-node-worker.ts', import.meta.url), {
          workerData: { shared, streams: idx.streams, rounds },
        }),
    );
    const results = await Promise.all(
      clients.map(
        (c) =>
          new Promise<{ n: number; bad: number }>((resolve, reject) => {
            c.on('message', (m: { n: number; bad: number }) => resolve(m));
            c.on('error', reject);
          }),
      ),
    );
    const total = idx.streams.reduce((a, s) => a + s.chunks.length, 0);
    expect(results).toEqual([
      { n: rounds * total, bad: 0 },
      { n: rounds * total, bad: 0 },
    ]);
    const closer = new SabChunkClient(shared);
    closer.close();
    expect(await done).toBe(2 * rounds * total);
    await Promise.all(clients.map((c) => c.terminate()));
    await w.terminate();
  });

  it('a channel held by another engine thread past the timeout is an ERR_BUSY error for this request only', () => {
    const shared = makeChunkIoShared(4096);
    Atomics.store(new Int32Array(shared.ctrl), LOCK, 1);
    const client = new SabChunkClient(shared, { timeoutMs: 60 });
    try {
      client.fetchChunk(0, 0);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ChunkIoError);
      expect((e as ChunkIoError).code).toBe(ERR_BUSY);
    }
    Atomics.store(new Int32Array(shared.ctrl), LOCK, 0);
  });

  it('a store that gives a chunk of the wrong length is an ERR_LENGTH error (not a short read)', async () => {
    const shared = makeChunkIoShared(4096);
    const { w, done } = await spawnIoWorker(shared, idx.streams, dir, { wrongLength: true });
    const client = new SabChunkClient(shared);
    try {
      client.fetchChunk(0, 0);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ChunkIoError);
      expect((e as ChunkIoError).code).toBe(ERR_LENGTH);
    }
    client.close();
    await done;
    await w.terminate();
  });
});

describe('HostFiles: lazy streams are persistent host files read with pread', () => {
  const ENOENT = 44,
    EIO = 29;
  const t = standardTree();
  const g = generate(t.entries, t.streams);
  const dir = mkdtempSync(join(tmpdir(), 'lazy-tree-hf-'));
  writeTree(dir, g);
  const idx = parseIndex(g.index, { entries: true });

  function rig() {
    const mem = new WebAssembly.Memory({ initial: 4 });
    const files = new HostFiles(() => mem);
    const orig: Record<string, unknown> = {
      fd_write: () => 0,
      fd_read: () => 52,
      fd_pread: () => 52,
      fd_seek: () => 70,
      fd_close: () => 52,
      __syscall_fstat64: () => 0,
    };
    const imports = { env: orig, wasi_snapshot_preview1: orig } as unknown as WebAssembly.Imports;
    installHostFiles(imports, files);
    const sc = orig as Record<string, (...a: unknown[]) => number>;
    const u8 = new Uint8Array(mem.buffer),
      dv = new DataView(mem.buffer);
    const str = (at: number, s: string) => {
      u8.set(new TextEncoder().encode(`${s}\0`), at);
      return at;
    };
    const iov = (at: number, list: Array<[number, number]>) => {
      list.forEach(([p, l], i) => {
        dv.setUint32(at + 8 * i, p, true);
        dv.setUint32(at + 8 * i + 4, l, true);
      });
      return at;
    };
    return { mem, files, sc, u8, dv, str, iov };
  }

  it("openat + fd_pread across a chunk boundary; the tree adds its streams only (the index is the seed pack's file), and the streams stay after release()", () => {
    const r = rig();
    const client = new SyncDirClient(dir, idx.streams);
    const m = mountLazyTree(r.files, '/data/seed', g.index, client);
    expect(m.paths).toEqual(['/data/seed/vfs/small-bin', '/data/seed/vfs/large-pcm']);
    expect(r.files.has('/data/seed/vfs/index.bin')).toBe(false);
    const fd = r.sc.__syscall_openat!(-100, r.str(100, '/data/seed/vfs/large-pcm'), 0, 0) as number;
    expect(fd).toBeGreaterThanOrEqual(3);
    expect(r.sc.fd_pread!(fd, r.iov(200, [[1000, 100]]), 1, 4090n, 600)).toBe(0);
    expect(r.dv.getUint32(600, true)).toBe(100);
    expect(
      Buffer.compare(
        Buffer.from(r.u8.subarray(1000, 1100)),
        Buffer.from((g.streams[1] as Uint8Array).subarray(4090, 4190)),
      ),
    ).toBe(0);
    expect(r.sc.__syscall_stat64!(r.str(100, '/data/seed/vfs/large-pcm'), 800)).toBe(0);
    expect(r.dv.getBigInt64(824, true)).toBe(18192n);
    r.files.release();
    // after the first idle: the stream is still there and readable from a descriptor opened before and by a new open
    expect(r.sc.fd_pread!(fd, r.iov(200, [[1200, 8]]), 1, 0n, 600)).toBe(0);
    expect(
      Buffer.compare(Buffer.from(r.u8.subarray(1200, 1208)), Buffer.from((g.streams[1] as Uint8Array).subarray(0, 8))),
    ).toBe(0);
    const fd2 = r.sc.__syscall_openat!(-100, r.str(100, '/data/seed/vfs/small-bin'), 0, 0) as number;
    expect(fd2).toBeGreaterThanOrEqual(3);
    expect(r.sc.__syscall_stat64!(r.str(100, '/data/seed/vfs'), 800)).toBe(0); // the directory is still there
    expect(r.sc.__syscall_stat64!(r.str(100, '/data/seed/nothing'), 800)).toBe(-ENOENT);
  });

  it('a chunk that cannot be fetched is EIO for the call (nothing is read), counted, and the message is kept', () => {
    const r = rig();
    const failing = {
      fetchChunk: (): Uint8Array => {
        throw new ChunkIoError(ERR_STORE, 'refused for the test');
      },
    };
    mountLazyTree(r.files, '/data/seed', g.index, failing);
    const fd = r.sc.__syscall_openat!(-100, r.str(100, '/data/seed/vfs/small-bin'), 0, 0) as number;
    expect(r.sc.fd_pread!(fd, r.iov(200, [[1000, 16]]), 1, 0n, 600)).toBe(EIO);
    expect(r.dv.getUint32(600, true)).toBe(0);
    expect(r.files.stats.readErrors).toBe(1);
    expect(r.files.lastReadError).toMatch(/refused for the test/);
    expect(r.sc.fd_read!(fd, r.iov(200, [[1000, 16]]), 1, 600)).toBe(EIO);
    expect(r.files.stats.readErrors).toBe(2);
  });

  it('close() (the end of the session) forgets the persistent streams too', () => {
    const r = rig();
    mountLazyTree(r.files, '/data/seed', g.index, new SyncDirClient(dir, idx.streams));
    r.files.close();
    expect(r.files.has('/data/seed/vfs/small-bin')).toBe(false);
    expect(r.sc.__syscall_stat64!(r.str(100, '/data/seed/vfs/small-bin'), 800)).toBe(-ENOENT);
  });
});

describe("vfsSeedRoot: the tree lies under the engine's SS_VFS_SEED_ROOT, not under the file root", () => {
  it('is the variable of the engine environment, an absolute directory', () => {
    expect(vfsSeedRoot({ SS_VFS_SEED_ROOT: '/data/seed', SS_CALL_FRUITY: '1' })).toBe('/data/seed');
  });

  it('is refused when it is unset or relative (the streams could not be found where the seed list opens them)', () => {
    expect(() => vfsSeedRoot({})).toThrow(/SS_VFS_SEED_ROOT/);
    expect(() => vfsSeedRoot({ SS_VFS_SEED_ROOT: 'seed' })).toThrow(/SS_VFS_SEED_ROOT/);
  });
});

describe('the lazy tree on the OS workers: the sync descriptor is posted to them as it is', () => {
  it('a loader with a tree gives a descriptor that structuredClone (postMessage) accepts: the engine thread client, which holds a function, is not sent', () => {
    const shared = makeChunkIoShared(16);
    const client = new SabChunkClient(shared, { beforeWait: () => {} });
    const tree = { root: '/data/seed', index: new Uint8Array(0), shared, client };
    const loader = new XmodLoader(
      '/data',
      [],
      () => null,
      () => null,
      undefined,
      [],
      undefined,
      tree,
    );
    const desc = loader.getSyncDescriptor();
    const copy = structuredClone(desc);
    expect(Object.keys(copy.vfs ?? {}).sort()).toEqual(['index', 'root', 'shared']);
    expect(copy.vfs?.root).toBe('/data/seed');
    expect(copy.vfs?.shared.ctrl).toBeInstanceOf(SharedArrayBuffer);
    expect(copy.vfs?.shared.data).toBeInstanceOf(SharedArrayBuffer);
  });
});

// A tree generated here, with the cases of a real install tree that the tests above do not have: a 6 MiB file in 4 MiB chunks (a read crosses the chunk boundary),
// Japanese and accented names, a zero-byte file and an empty folder. Every file reads back byte for byte.
describe('a generated tree: 6 MiB in two chunks, Japanese and accented names, a zero-byte file', () => {
  const WAV = 6 * 1024 * 1024;
  const entries: GenEntry[] = [
    { kind: 'dir', path: 'Data', dsec: 5, attrs: 0 },
    { kind: 'dir', path: 'Data/Empty folder', dsec: 6, attrs: 0 },
    { kind: 'dir', path: 'Data/Samples', dsec: 7, attrs: 0 },
    { kind: 'file', path: 'Data/Samples/Noël.wav', data: pattern(1000, 7), dsec: 100, attrs: 0x20, stream: 0 },
    { kind: 'file', path: 'Data/Samples/zero.bin', data: new Uint8Array(0), dsec: 101, attrs: 0x20, stream: 0 },
    { kind: 'file', path: 'Data/Samples/日本語.wav', data: pattern(WAV, 8), dsec: -50, attrs: 0x21, stream: 1 },
  ];
  const streams: GenStream[] = [
    { name: 'small-bin', coding: 0, chunkSize: 1024 },
    { name: 'wav-pcm', coding: 0, chunkSize: 4 * 1024 * 1024 },
  ];
  const g = generate(entries, streams);
  const dir = mkdtempSync(join(tmpdir(), 'lazy-tree-gen-'));
  writeTree(dir, g);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const idx = parseIndex(g.index, { entries: true });

  it('the index: the mount, 3 directories, 3 files, the wav stream in two chunks', () => {
    expect(idx.mount).toBe(MOUNT);
    expect(idx.nDirs).toBe(3);
    expect(idx.nFiles).toBe(3);
    expect(idx.streams[1]?.chunks.length).toBe(2);
    expect(idx.entries.filter((e) => e.kind === 'dir').map((e) => e.path)).toContain('Data/Empty folder');
    expect(idx.entries.some((e) => e.path === 'Data/Samples/日本語.wav')).toBe(true);
    expect(idx.entries.some((e) => e.path === 'Data/Samples/Noël.wav')).toBe(true);
  });

  it('every file reads back byte for byte, in 70000-byte pieces that cross the chunk boundary', () => {
    const client = new SyncDirClient(dir, idx.streams);
    const cache = new ChunkCache(16 << 20);
    const srcs = idx.streams.map((s, i) => new ChunkedSource(s, i, client, cache));
    const want = expectedFiles(entries);
    let compared = 0;
    for (const e of idx.entries) {
      if (e.kind !== 'file') continue;
      const data = want.get(e.path)!;
      expect(e.size, e.path).toBe(data.length);
      const got = readAll(srcs[e.stream as number] as ChunkedSource, e.offset as number, e.size as number, 70000);
      expect(Buffer.compare(Buffer.from(got), Buffer.from(data)), e.path).toBe(0);
      compared++;
    }
    expect(compared).toBe(3);
    expect(client.fetches).toBeGreaterThanOrEqual(3);
  });
});
