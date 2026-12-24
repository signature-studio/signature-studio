// A small in-memory stand-in for the part of FileSystemDirectoryHandle that src/bundle/assetstore.ts uses, with the semantics that matter: a file written through createWritable() only shows its new bytes at close(),
// abort() leaves the old bytes, removeEntry() of a file with an open writable fails (NoModificationAllowedError), Web Locks with shared / exclusive / ifAvailable.
// A sync access handle is exclusive: a second one, or a writable, on a file with an open handle fails (NoModificationAllowedError), as in OPFS.
import type { StoreDirectory, StoreEnv, StoreFile, StoreLocks } from '../../src/bundle/assetstore.ts';

class DomErr extends Error {
  constructor(name: string, message = name) {
    super(message);
    this.name = name;
  }
}

class FakeFile implements StoreFile {
  data = new Uint8Array(0);
  writers = 0;
  /** test hooks */
  failWriteAfter = Infinity;
  writeCalls = 0;
  /** each write waits this long BEFORE it reads the caller's bytes (a real writable reads them when its queue gets to the chunk, not when write() is called) */
  writeDelayMs = 0;
  /** reading the file fails (a damaged entry): the first part is answered, then the read errors */
  unreadable = false;
  /** close() (the commit of a writable) fails for a full storage quota: the file keeps its old bytes and the writable stays open until it is aborted */
  failCloseWithQuota = false;
  async getFile() {
    const d = this.data;
    const bad = this.unreadable;
    const fail = (): never => {
      throw new DomErr('NotReadableError');
    };
    return {
      size: d.length,
      arrayBuffer: async () => (bad ? fail() : (d.slice().buffer as ArrayBuffer)),
      stream: () =>
        new ReadableStream<Uint8Array>({
          start(c) {
            const half = Math.max(1, d.length >> 1);
            if (bad) {
              c.enqueue(d.slice(0, half));
              c.error(new DomErr('NotReadableError'));
              return;
            }
            c.enqueue(d.slice());
            c.close();
          },
        }),
    };
  }
  /** test hooks: how many sync access handles were opened, how many are open now, and how many reads they served */
  syncOpens = 0;
  syncOpen = 0;
  syncReads = 0;
  /** a sync access handle reads the bytes as they are now; like a real one, only one is open at a time, and it is refused while a writable is open */
  async createSyncAccessHandle() {
    if (this.writers > 0 || this.syncOpen > 0) throw new DomErr('NoModificationAllowedError');
    this.syncOpens++;
    this.syncOpen++;
    let open = true;
    return {
      getSize: () => this.data.length,
      read: (buf: Uint8Array, o: { at: number }) => {
        this.syncReads++;
        const n = Math.max(0, Math.min(buf.length, this.data.length - o.at));
        buf.set(this.data.subarray(o.at, o.at + n));
        return n;
      },
      close: () => {
        if (open) {
          open = false;
          this.syncOpen--;
        }
      },
    };
  }
  async createWritable() {
    if (this.syncOpen > 0) throw new DomErr('NoModificationAllowedError');
    const parts: Uint8Array[] = [];
    this.writers++;
    let open = true;
    return {
      write: async (chunk: Uint8Array) => {
        if (!open) throw new DomErr('InvalidStateError');
        if (this.writeDelayMs > 0) await new Promise((r) => setTimeout(r, this.writeDelayMs));
        if (this.writeCalls++ >= this.failWriteAfter) throw new DomErr('QuotaExceededError');
        parts.push(chunk.slice());
      },
      close: async () => {
        if (!open) throw new DomErr('InvalidStateError');
        if (this.failCloseWithQuota) throw new DomErr('QuotaExceededError');
        open = false;
        this.writers--;
        const n = parts.reduce((a, p) => a + p.length, 0);
        const o = new Uint8Array(n);
        let at = 0;
        for (const p of parts) {
          o.set(p, at);
          at += p.length;
        }
        this.data = o;
      },
      abort: async () => {
        if (open) {
          open = false;
          this.writers--;
        }
      },
    };
  }
}

export class FakeDir implements StoreDirectory {
  readonly dirs = new Map<string, FakeDir>();
  readonly files = new Map<string, FakeFile>();
  async getDirectoryHandle(name: string, o?: { create?: boolean }) {
    let d = this.dirs.get(name);
    if (!d) {
      if (!o?.create) throw new DomErr('NotFoundError');
      d = new FakeDir();
      this.dirs.set(name, d);
    }
    return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }) {
    let f = this.files.get(name);
    if (!f) {
      if (!o?.create) throw new DomErr('NotFoundError');
      f = new FakeFile();
      this.files.set(name, f);
    }
    return f;
  }
  async removeEntry(name: string) {
    const f = this.files.get(name);
    if (f) {
      if (f.writers > 0 || f.syncOpen > 0) throw new DomErr('NoModificationAllowedError');
      this.files.delete(name);
      return;
    }
    if (this.dirs.delete(name)) return;
    throw new DomErr('NotFoundError');
  }
  async *entries(): AsyncIterable<[string, { kind: 'file' | 'directory' }]> {
    for (const n of this.dirs.keys()) yield [n, { kind: 'directory' }];
    for (const n of this.files.keys()) yield [n, { kind: 'file' }];
  }
  /** the file at a path like 'ss/cache/assets/NAME', or undefined */
  at(path: string): FakeFile | undefined {
    const parts = path.split('/');
    let d: FakeDir | undefined = this.dirs.get(parts[0] as string);
    if (parts.length === 1) return this.files.get(parts[0] as string);
    for (const p of parts.slice(1, -1)) {
      if (!d) return undefined;
      d = d.dirs.get(p);
    }
    return d?.files.get(parts[parts.length - 1] as string);
  }
}

export class FakeLocks implements StoreLocks {
  private readonly shared = new Map<string, number>();
  private readonly exclusive = new Set<string>();
  /** the names that currently have a holder */
  held(): string[] {
    return [...new Set([...this.shared.keys(), ...this.exclusive])];
  }
  async request<T>(
    name: string,
    o: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
    cb: (lock: unknown) => Promise<T> | T,
  ): Promise<T> {
    const mode = o.mode ?? 'exclusive';
    const busy =
      mode === 'shared' ? this.exclusive.has(name) : this.exclusive.has(name) || (this.shared.get(name) ?? 0) > 0;
    if (busy) {
      if (o.ifAvailable) return cb(null);
      throw new Error('FakeLocks: a waiting request is not modelled');
    }
    if (mode === 'shared') this.shared.set(name, (this.shared.get(name) ?? 0) + 1);
    else this.exclusive.add(name);
    try {
      return await cb({ name, mode });
    } finally {
      if (mode === 'shared') this.shared.set(name, (this.shared.get(name) ?? 1) - 1);
      else this.exclusive.delete(name);
    }
  }
}

export function fakeEnv(root: FakeDir, extra: Partial<StoreEnv> = {}): StoreEnv & { locks: FakeLocks } {
  const locks = new FakeLocks();
  return {
    root: async () => root,
    locks,
    estimate: async () => ({ usage: 1e9, quota: 1e12 }),
    persisted: async () => false,
    ...extra,
  } as StoreEnv & { locks: FakeLocks };
}
