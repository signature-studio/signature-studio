// Decision 0314 (PROVISIONAL): where the chunks of the lazy install tree come from. A chunk is an immutable object `vfs/<SHA-256 of its decoded bytes>.chk`; a brotli stream's objects are stored encoded and served with
// Content-Encoding: br, so fetch() hands the page the DECODED bytes, whose SHA-256 is the name (docs/decisions/0314-lazy-install-tree.md 'Format'). Every chunk is checked against its name before anyone sees it.
// A chunk that was fetched once is kept in the OPFS (OpfsChunkStore, under ss/cache/vfs), so a reload does not fetch it again. A kept chunk is checked again (its length and its SHA-256) before it is used, and one that
// does not match is removed and fetched again.

export interface ChunkStore {
  /** the decoded bytes of the chunk named `sha` (lower-case hex of the SHA-256 of those bytes); `coding` 0 identity, 1 brotli; `length` is what the index says they must be.
   * `signal` ends the work for a chunk that nobody waits for any more (its engine thread gave up): the store stops and rejects. */
  get(sha: string, coding: 0 | 1, length: number, signal?: AbortSignal): Promise<Uint8Array>;
}

export class ChunkStoreError extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'ChunkStoreError';
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  let s = '';
  for (const x of d) s += x.toString(16).padStart(2, '0');
  return s;
}

/** where the kept chunks live under the origin's OPFS root (a sibling of the assets' stored copies, assetstore.ts STORE_PATH) */
export const VFS_STORE_PATH: readonly string[] = ['ss', 'cache', 'vfs'];

export interface FetchChunkStoreOptions {
  /** how many times a chunk is asked for when the network fails or the bytes do not hash to their name (the later tries bypass the HTTP cache) */
  attempts?: number;
  /** how long one try may take, the answer and its body together; a try that is past it is a failed try (the network can stop without an error) */
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_ATTEMPTS = 3,
  DEFAULT_TRY_MS = 30000;
/** the longest a chunk can take to get from a FetchChunkStore (every try, timed out): the engine thread waits this long at most (chunk-io.ts), with a margin for the kept copy's read and write */
export const CHUNK_WAIT_MS = DEFAULT_ATTEMPTS * DEFAULT_TRY_MS + 5000;

/** the chunks as objects of a URL prefix: `${chunkPrefix}${sha}.chk` (the manifest's chunkPrefix, an absolute URL that ends with a slash) */
export class FetchChunkStore implements ChunkStore {
  private readonly chunkPrefix: string;
  private readonly attempts: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  fetched = 0;
  bytes = 0;
  retries = 0;

  constructor(chunkPrefix: string, opts: FetchChunkStoreOptions = {}) {
    this.chunkPrefix = chunkPrefix.endsWith('/') ? chunkPrefix : `${chunkPrefix}/`;
    this.attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TRY_MS;
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
  }

  async get(sha: string, _coding: 0 | 1, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new ChunkStoreError(`${sha} is not a SHA-256`);
    let last = 'no try';
    for (let k = 0; k < this.attempts; k++) {
      if (signal?.aborted) break;
      if (k > 0) this.retries++;
      try {
        const b = await this.deadline(
          this.fetchOnce(sha, length, k, signal),
          `no answer in ${this.timeoutMs} ms`,
          signal,
        );
        this.fetched++;
        this.bytes += b.length;
        return b;
      } catch (e) {
        last = String((e as Error)?.message ?? e);
      }
    }
    if (signal?.aborted) throw new ChunkStoreError(`chunk ${sha}: abandoned (nobody waits for it)`);
    throw new ChunkStoreError(`chunk ${sha}: ${last} (after ${this.attempts} tries)`);
  }

  /** one try: the bytes, checked; a bad answer throws (the caller tries again) */
  private async fetchOnce(sha: string, length: number, k: number, signal?: AbortSignal): Promise<Uint8Array> {
    const init: RequestInit = k === 0 ? {} : { cache: 'reload' };
    if (signal) init.signal = signal;
    const r = await this.fetchFn(`${this.chunkPrefix}${sha}.chk`, init);
    if (!r.ok) throw new ChunkStoreError(`HTTP ${r.status}`);
    const b = new Uint8Array(await r.arrayBuffer());
    if (b.length !== length) throw new ChunkStoreError(`${b.length} bytes, the index says ${length}`);
    if ((await sha256Hex(b)) !== sha) throw new ChunkStoreError('the bytes do not hash to the name of the object');
    return b;
  }

  private deadline<T>(p: Promise<T>, what: string, signal?: AbortSignal): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ChunkStoreError(what)), this.timeoutMs);
      onAbort = () => reject(new ChunkStoreError('abandoned'));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([p, late]).finally(() => {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    });
  }
}

/** one directory of kept chunks: a file per chunk, named `<sha>.chk`, holding the decoded bytes. A read of a name that is not there is null. */
export interface ChunkDirectory {
  read(name: string): Promise<Uint8Array | null>;
  write(name: string, bytes: Uint8Array): Promise<void>;
  remove(name: string): Promise<void>;
}

const NOT_FOUND = 'NotFoundError';

/** the kept chunks in the OPFS (created on first use): a write is atomic (a file appears when it is closed, so a torn write is never read) */
export async function opfsChunkDirectory(path: readonly string[] = VFS_STORE_PATH): Promise<ChunkDirectory> {
  const nav = globalThis.navigator as unknown as { storage?: { getDirectory?: () => Promise<unknown> } } | undefined;
  if (!nav?.storage?.getDirectory) throw new Error('OPFS persistent storage is required to keep the chunks');
  type Dir = {
    getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<Dir>;
    getFileHandle(
      name: string,
      o?: { create?: boolean },
    ): Promise<{
      getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
      createWritable(): Promise<{ write(b: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void> }>;
    }>;
    removeEntry(name: string): Promise<void>;
  };
  let dir = (await nav.storage.getDirectory()) as Dir;
  for (const part of path) dir = await dir.getDirectoryHandle(part, { create: true });
  const d = dir;
  return {
    async read(name) {
      try {
        const f = await (await d.getFileHandle(name)).getFile();
        return new Uint8Array(await f.arrayBuffer());
      } catch (e) {
        if ((e as Error)?.name === NOT_FOUND) return null;
        throw e;
      }
    },
    async write(name, bytes) {
      const w = await (await d.getFileHandle(name, { create: true })).createWritable();
      await w.write(bytes as Uint8Array<ArrayBuffer>);
      await w.close();
    },
    async remove(name) {
      try {
        await d.removeEntry(name);
      } catch (e) {
        if ((e as Error)?.name !== NOT_FOUND) throw e;
      }
    },
  };
}

export interface OpfsChunkStoreStats {
  /** chunks answered from the kept copies */
  kept: number;
  /** chunks that were asked of the inner store */
  fetched: number;
  /** kept copies that did not match their name or their length, removed */
  discarded: number;
  /** chunks that could not be kept (the storage is full or refused): served all the same */
  unkept: number;
}

/**
 * A ChunkStore that keeps what the inner store gives it in a ChunkDirectory. A kept chunk is used only when its length and its SHA-256 are the index's and the name's; a kept chunk that is not is removed
 * and the chunk is fetched again. Nothing here fails a read that the inner store can answer: a copy that cannot be kept is only counted.
 * No size bound yet: a kept chunk is never evicted, so the directory grows with every chunk ever read (names are content hashes, so a new build adds its own). A budget with least-recently-used eviction
 * is needed before a large tree is shipped; until then the kept copies are a cache whose growth is visible in the OPFS (ss/cache/vfs).
 */
export class OpfsChunkStore implements ChunkStore {
  readonly stats: OpfsChunkStoreStats = { kept: 0, fetched: 0, discarded: 0, unkept: 0 };
  private readonly inner: ChunkStore;
  private readonly dir: ChunkDirectory;

  constructor(inner: ChunkStore, dir: ChunkDirectory) {
    this.inner = inner;
    this.dir = dir;
  }

  async get(sha: string, coding: 0 | 1, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const name = `${sha}.chk`;
    const held = await this.dir.read(name).catch(() => null);
    if (held) {
      if (held.length === length && (await sha256Hex(held)) === sha) {
        this.stats.kept++;
        return held;
      }
      this.stats.discarded++;
      await this.dir.remove(name).catch(() => undefined);
    }
    const b = await this.inner.get(sha, coding, length, signal);
    this.stats.fetched++;
    await this.dir.write(name, b).catch(() => {
      this.stats.unkept++;
    });
    return b;
  }
}
