// A persistent copy of the big, content-addressed assets (decision 0220): the DECODED bytes of the engine wasm, the two packs and the glue, in the page's origin private file system (OPFS).
// Why: the browser's HTTP cache can serve a stored response but the page still pays for decoding (brotli, ~215 MB) and for hashing it in JS; and the HTTP cache is shared with everything else, evicted
// in LRU order, limited per entry (cache size / 8) and absent in private windows. A file named by the SHA-256 that the manifest names needs none of that: it is found by the hash, read as it is, and
// verified again (WebCrypto) before it is used. A damaged, truncated or tampered file is simply a miss.
//   OPFS  /ss/cache/assets/<sha256 hex>.<wasm|sspack|js>      one file per asset; written through createWritable, which only shows the file once it is closed (after the page verified the bytes)
// Lazy assets are stored as compressed blocks in .ssz entries (lazy-cache-format.ts), so fewer bytes are written to OPFS.
// Web Locks keep a page's files from being removed by another page's clean-up (shared lock 'ss-asset:<sha>' held for the life of the page, clean-up takes the exclusive lock with ifAvailable).
// Persistent storage is required and gated before boot (engine/persist-check.ts). The state is reported (navigator.storage.persisted / estimate) so that it can be seen.

import type { AssetCache, AssetWriter, StoredFile } from './loader.ts';
import type { AssetRef } from './manifest.ts';
import {
  LazyCacheEncoder,
  lazyCacheStoredLimit,
  validLazyCacheSize,
  type LazyBlockEncoder,
} from './lazy-cache-format.ts';

export const STORE_PATH: readonly string[] = ['ss', 'cache', 'assets'];
/** the failure codes of the report: a fixed list, the text of an error never leaves the page */
export type StoreFail = 'unsupported' | 'quota' | 'security' | 'locked' | 'io' | 'other';

export function storeFailCode(e: unknown): StoreFail {
  const n = (e as { name?: string } | null)?.name ?? '';
  const m = String((e as { message?: string } | null)?.message ?? e);
  if (n === 'QuotaExceededError' || /quota|no space|not enough/i.test(m)) return 'quota';
  if (n === 'SecurityError' || n === 'NotAllowedError') return 'security';
  if (n === 'NoModificationAllowedError' || n === 'InvalidStateError') return 'locked';
  if (n === 'NotSupportedError' || n === 'TypeError' || /not (a function|supported)|undefined/i.test(m))
    return 'unsupported';
  if (
    n === 'NotFoundError' ||
    n === 'NotReadableError' ||
    n === 'AbortError' ||
    n === 'EncodingError' ||
    n === 'UnknownError' ||
    n === 'DataError'
  )
    return 'io';
  return 'other';
}

/** the part of FileSystemDirectoryHandle that is used (the tests give a small in-memory one) */
export interface StoreDirectory {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<StoreDirectory>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<StoreFile>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, { kind: 'file' | 'directory' }]>;
}
export interface StoreFile {
  getFile(): Promise<StoredFile>;
  createWritable(options?: {
    keepExistingData?: boolean;
  }): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
}
export interface StoreLocks {
  request<T>(
    name: string,
    options: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
    cb: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export interface StoreEnv {
  root(): Promise<StoreDirectory>;
  locks?: StoreLocks | undefined;
  estimate?: (() => Promise<{ usage?: number; quota?: number }>) | undefined;
  persisted?: (() => Promise<boolean>) | undefined;
}

export function browserEnv(): StoreEnv | null {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  if (!nav?.storage?.getDirectory) return null;
  const st = nav.storage;
  return {
    root: async () => (await st.getDirectory()) as unknown as StoreDirectory,
    locks: (nav as unknown as { locks?: StoreLocks }).locks,
    estimate: st.estimate ? () => st.estimate() : undefined,
    persisted: st.persisted ? () => st.persisted() : undefined,
  };
}

export const entryName = (ref: AssetRef): string => {
  const base = ref.url.split(/[?#]/)[0]?.split('/').pop() ?? '';
  const ext = /\.([a-z0-9]{1,8})$/i.exec(base)?.[1]?.toLowerCase() ?? 'bin';
  return `${ref.sha256}.${ext}`;
};
const ENTRY_RE = /^([0-9a-f]{64})\.[a-z0-9]{1,8}$/;
const lockName = (sha: string): string => `ss-asset:${sha}`;
export const lazyEntryName = (ref: AssetRef): string => `${ref.sha256}.ssz`;

export interface StoreStats {
  usedMiB: number | null;
  quotaMiB: number | null;
  persisted: boolean | null;
}
export interface CleanResult {
  removed: number;
  kept: number;
  busy: number;
  failed: number;
}

export class AssetStore implements AssetCache {
  private dir: Promise<StoreDirectory> | null = null;
  private readonly env: StoreEnv;
  private readonly packed: boolean;
  private readonly encodeBlock: LazyBlockEncoder | undefined;
  private readonly held = new Set<string>();
  constructor(env: StoreEnv, packed = false, encodeBlock?: LazyBlockEncoder) {
    this.env = env;
    this.packed = packed;
    this.encodeBlock = encodeBlock;
  }

  /** opens the persistent OPFS asset store; throws when OPFS is unavailable */
  static open(env: StoreEnv | null = browserEnv()): AssetStore {
    if (!env) throw new Error('OPFS persistent storage is required for the asset store.');
    return new AssetStore(env);
  }

  /** the store of lazy files: each one is written as compressed blocks, encoded by `encodeBlock` (a Worker in the app) */
  lazyCache(encodeBlock?: LazyBlockEncoder): AssetStore {
    return new AssetStore(this.env, true, encodeBlock);
  }

  private name(ref: AssetRef): string {
    return this.packed ? lazyEntryName(ref) : entryName(ref);
  }

  private validSize(ref: AssetRef, size: number): boolean {
    return this.packed ? validLazyCacheSize(ref.size, size) : size === ref.size;
  }

  private directory(): Promise<StoreDirectory> {
    this.dir ??= (async () => {
      let d = await this.env.root();
      for (const s of STORE_PATH) d = await d.getDirectoryHandle(s, { create: true });
      return d;
    })();
    // a failed attempt is not kept: the next call tries again
    this.dir.catch(() => {
      this.dir = null;
    });
    return this.dir;
  }

  async get(ref: AssetRef): Promise<StoredFile | null> {
    const d = await this.directory();
    let fh: StoreFile;
    try {
      fh = await d.getFileHandle(this.name(ref));
    } catch (e) {
      if ((e as { name?: string })?.name === 'NotFoundError') return null;
      throw e;
    }
    const f = await fh.getFile();
    if (!this.validSize(ref, f.size)) return null;
    this.hold(ref.sha256);
    return f;
  }

  locate(ref: AssetRef): { dir: readonly string[]; name: string } {
    return { dir: STORE_PATH, name: this.name(ref) };
  }

  async begin(ref: AssetRef): Promise<AssetWriter | null> {
    const d = await this.directory();
    const name = this.name(ref);
    // a packed file is not larger than its limit, so the room it needs is checked against that limit (compression is not counted on)
    const est = await this.estimate();
    const need = this.packed ? lazyCacheStoredLimit(ref.size) : ref.size;
    if (est.quotaMiB !== null && est.usedMiB !== null && (est.quotaMiB - est.usedMiB) * 1024 * 1024 < need * 1.25)
      throw Object.assign(new Error('not enough room left in the storage quota'), { name: 'QuotaExceededError' });
    // one writer per hash across tabs (Firefox refuses a second writable on the same file)
    const locks = this.env.locks;
    let release: (() => void) | null = null;
    if (locks) {
      const got = await new Promise<boolean>((resolve) => {
        void locks.request(`ss-asset-write:${ref.sha256}`, { mode: 'exclusive', ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false);
            return undefined;
          }
          resolve(true);
          return new Promise<void>((r) => {
            release = r;
          });
        });
      });
      if (!got) return null;
    }
    const done = (): void => {
      const r = release as (() => void) | null;
      release = null;
      r?.();
    };
    let w: Awaited<ReturnType<StoreFile['createWritable']>>;
    try {
      w = await (await d.getFileHandle(name, { create: true })).createWritable();
    } catch (e) {
      done();
      throw e;
    }
    const encoder = this.packed ? new LazyCacheEncoder(ref.size, (data) => w.write(data), this.encodeBlock) : null;
    let written = 0;
    return {
      write: async (data) => {
        if (encoder) await encoder.write(data);
        else await w.write(data);
        written += data.length;
      },
      commit: async () => {
        try {
          if (written !== ref.size)
            throw Object.assign(new Error(`wrote ${written} of ${ref.size} bytes`), { name: 'EncodingError' });
          const storedSize = encoder ? await encoder.finish() : ref.size;
          await w.close();
          // the file as the browser shows it now must be the whole asset (a short file would be a miss next time and a rewrite each time)
          const f = await (await d.getFileHandle(name)).getFile();
          if (f.size !== storedSize) {
            await d.removeEntry(name).catch(() => {});
            throw Object.assign(new Error(`stored file has ${f.size} of ${storedSize} bytes`), {
              name: 'EncodingError',
            });
          }
          this.hold(ref.sha256);
        } finally {
          done();
        }
      },
      abort: async () => {
        try {
          await w.abort();
        } catch {
          /* already closed */
        }
        try {
          // a packed file that the write did not finish can be of a size the manifest allows, so it is removed whatever its size
          if (this.packed) await d.removeEntry(name);
          else if ((await (await d.getFileHandle(name)).getFile()).size !== ref.size) await d.removeEntry(name);
        } catch {
          /* nothing to remove */
        }
        done();
      },
    };
  }

  async discard(ref: AssetRef): Promise<void> {
    try {
      await (await this.directory()).removeEntry(this.name(ref));
    } catch {
      /* gone, or in use: a later verified write replaces it */
    }
  }

  private hold(sha: string): void {
    const locks = this.env.locks;
    if (!locks || this.held.has(sha)) return;
    this.held.add(sha);
    void locks
      .request(
        lockName(sha),
        { mode: 'shared' },
        () =>
          new Promise<void>(() => {
            /* held until the page is gone */
          }),
      )
      .catch(() => {});
  }

  async estimate(): Promise<StoreStats> {
    let usedMiB: number | null = null,
      quotaMiB: number | null = null,
      persisted: boolean | null = null;
    try {
      const e = await this.env.estimate?.();
      if (e) {
        usedMiB = typeof e.usage === 'number' ? Math.floor(e.usage / 1048576) : null;
        quotaMiB = typeof e.quota === 'number' ? Math.floor(e.quota / 1048576) : null;
      }
    } catch {
      /* unknown */
    }
    try {
      const p = await this.env.persisted?.();
      persisted = typeof p === 'boolean' ? p : null;
    } catch {
      /* unknown */
    }
    return { usedMiB, quotaMiB, persisted };
  }

  /** removes the files that are not named by `keep` (the older versions), unless another page holds them; entries that are not ours are left alone */
  async clean(keep: readonly AssetRef[], lazy: readonly AssetRef[] = []): Promise<CleanResult> {
    const res: CleanResult = { removed: 0, kept: 0, busy: 0, failed: 0 };
    const want = new Set([...keep.map(entryName), ...lazy.map(lazyEntryName)]);
    const d = await this.directory();
    const names: string[] = [];
    for await (const [n, h] of d.entries()) if (h.kind === 'file') names.push(n);
    for (const n of names) {
      const m = ENTRY_RE.exec(n);
      if (!m) continue;
      if (want.has(n)) {
        res.kept++;
        continue;
      }
      const rm = async (): Promise<void> => {
        try {
          await d.removeEntry(n);
          res.removed++;
        } catch (e) {
          if (storeFailCode(e) === 'locked') res.busy++;
          else res.failed++;
        }
      };
      const locks = this.env.locks;
      if (!locks) {
        res.busy++;
        continue;
      } // without Web Locks it cannot be known whether another page is using the file: it is left
      await locks.request(lockName(m[1] as string), { mode: 'exclusive', ifAvailable: true }, async (lock) => {
        if (lock) await rm();
        else res.busy++;
      });
    }
    return res;
  }
}
