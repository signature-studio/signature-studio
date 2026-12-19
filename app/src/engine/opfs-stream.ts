import { FsError, whileHeld, type OpfsFs } from '../files/opfs.ts';
import { baseName, numbered, parentOf } from '../files/paths.ts';

const USER_PROFILE_PREFIX = /^c:\\users\\user\\/i;

// Issue #2250 (WEB-01): the user's files on OPFS are read and written in place through their synchronous access handles (FileSystemSyncAccessHandle), so a file is not copied into the engine's memory.
// The engine's file calls are synchronous, but a handle is opened asynchronously: a file is opened (open) before the call that reads or writes it, and the synchronous calls then work on the open handle.
// The open handles are capped (MAX_OPEN_HANDLES): an open that needs room closes the least recently used unpinned handle. The runtime can reacquire an evicted handle without changing the guest file ID.
// A handle is held by the Worker that opened it: nothing here touches the page's main thread.

/** the part of FileSystemSyncAccessHandle the pool uses */
export interface OpfsSyncHandle {
  getSize(): number;
  read(buf: Uint8Array, o: { at: number }): number;
  write(buf: Uint8Array, o: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

/** how the pool gets at a file: its handle (created when `create`), and its removal */
export interface OpfsStreamStore {
  open(path: string, create: boolean): Promise<OpfsSyncHandle>;
  remove(path: string): Promise<void>;
}

export class OpfsStreamError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OpfsStreamError';
  }
}

/** a handle's commit (close) failed: the bytes written to that file may not be on disk, whichever call closed it */
export class OpfsCommitError extends OpfsStreamError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OpfsCommitError';
  }
}

/** the most handles the pool keeps open for files nobody pins; a pinned file does not count against the cap (it is never closed by it) */
export const MAX_OPEN_HANDLES = 64;

/**
 * The open handles of the user's files. A sync call (read, write, size, truncate, flush) needs its file open (open) and reports a file that is not open
 * as an OpfsStreamError: nothing is opened behind the caller's back. A sync call makes its handle the most recently used one.
 * An open that finds the pool at its cap closes the least recently used unpinned handle first; when every handle is pinned, the open goes past the cap (no file is refused).
 * A failure of the file system is thrown as it is, to the call that caused it (a write is not reported as done unless every byte went through).
 */
export class OpfsStreamPool {
  /** insertion order is the recency order: the first entry is the least recently used */
  private readonly handles = new Map<string, OpfsSyncHandle>();
  private readonly pins = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<OpfsSyncHandle>>();
  /** the opens in flight that a close is waiting out: the handle they bring is closed when it lands, and is not kept */
  private readonly dropping = new Set<string>();
  private readonly store: OpfsStreamStore;
  private readonly maxHandles: number;

  constructor(store: OpfsStreamStore, maxHandles = MAX_OPEN_HANDLES) {
    this.store = store;
    this.maxHandles = maxHandles;
  }

  /** the number of handles open now */
  get openCount(): number {
    return this.handles.size;
  }

  /** whether `path` has an open handle */
  isOpen(path: string): boolean {
    return this.handles.has(path);
  }

  /** opens `path` (an open handle is reused and becomes the most recently used one) */
  async open(path: string, create = false): Promise<void> {
    if (this.handles.has(path)) {
      this.use(path);
      return;
    }
    let p = this.inflight.get(path);
    if (p && this.dropping.has(path)) {
      // the open a close is waiting out is over first; this open then starts on its own
      await p.catch(() => {});
      return this.open(path, create);
    }
    if (!p) {
      this.makeRoom();
      p = this.store.open(path, create).then(
        (h) => {
          this.inflight.delete(path);
          if (this.dropping.delete(path)) {
            closeHandle(path, h);
            throw new OpfsStreamError(`${path} was closed while it was opening`);
          }
          try {
            // Another asynchronous open may have filled the cache in the meantime.
            this.makeRoom();
          } catch (e) {
            closeHandle(path, h);
            throw e;
          }
          this.handles.set(path, h);
          return h;
        },
        (e: unknown) => {
          this.inflight.delete(path);
          this.dropping.delete(path);
          throw e;
        },
      );
      this.inflight.set(path, p);
    }
    await p;
  }

  /** keeps the open file's handle: the cap does not close it until it is unpinned (pins nest: each pin needs one unpin) */
  pin(path: string): void {
    this.use(path);
    this.pins.set(path, (this.pins.get(path) ?? 0) + 1);
  }

  /** releases one pin of the file */
  unpin(path: string): void {
    const n = this.pins.get(path) ?? 0;
    if (n <= 1) this.pins.delete(path);
    else this.pins.set(path, n - 1);
  }

  /** reads bytes [at, at + buf.length) of an open file into buf: the count read (short only at the end of the file) */
  read(path: string, at: number, buf: Uint8Array): number {
    const h = this.use(path);
    let got = 0;
    while (got < buf.length) {
      const n = h.read(buf.subarray(got), { at: at + got });
      if (n <= 0) break;
      got += n;
    }
    return got;
  }

  /** writes buf at byte `at` of an open file; a failure of the file system is thrown to the caller as it is, and no byte count is reported for a partial write */
  write(path: string, at: number, buf: Uint8Array): void {
    const h = this.use(path);
    for (let done = 0; done < buf.length;) {
      const n = h.write(buf.subarray(done), { at: at + done });
      if (n <= 0) throw new OpfsStreamError(`${path}: no bytes written at ${at + done} (${buf.length - done} to go)`);
      done += n;
    }
  }

  size(path: string): number {
    return this.use(path).getSize();
  }

  truncate(path: string, size: number): void {
    this.use(path).truncate(size);
  }

  flush(path: string): void {
    this.use(path).flush();
  }

  /** closes the file's handle and drops its pins; a failing close (the file system's commit) is thrown to this caller, and the handle leaves the pool either way.
   * An open still in flight for the file is dropped: its handle is closed when it lands (a caller that closes a file means it to have no handle), and the open fails */
  close(path: string): void {
    const h = this.handles.get(path);
    if (!h) {
      if (this.inflight.has(path)) this.dropping.add(path);
      return;
    }
    this.handles.delete(path);
    this.pins.delete(path);
    closeHandle(path, h);
  }

  /** closes the file's handle (if it is open, after an open in flight for it is over) and removes the file; the handle is closed first so that the removal is not refused */
  async remove(path: string): Promise<void> {
    const pending = this.inflight.get(path);
    if (pending) await pending.catch(() => {});
    this.close(path);
    await this.store.remove(path);
  }

  /** closes every open handle; the first close that fails is thrown after the others are closed */
  closeAll(): void {
    let failure: OpfsStreamError | null = null;
    for (const path of this.handles.keys()) {
      try {
        this.close(path);
      } catch (e) {
        failure ??= e instanceof OpfsStreamError ? e : new OpfsStreamError(`closing ${path} failed`, { cause: e });
      }
    }
    if (failure) throw failure;
  }

  /** closes the least recently used unpinned handles until the pool is under its cap; the first failing close is thrown after the room is made (the file leaves the pool either way) */
  private makeRoom(): void {
    let failure: OpfsStreamError | null = null;
    while (this.handles.size >= this.maxHandles) {
      const victim = this.leastRecentlyUsedIdle();
      if (victim === undefined) break;
      try {
        this.close(victim);
      } catch (e) {
        failure ??= e as OpfsStreamError;
      }
    }
    if (failure) throw failure;
  }

  private leastRecentlyUsedIdle(): string | undefined {
    for (const path of this.handles.keys()) if (!this.pins.has(path)) return path;
    return undefined;
  }

  /** the open handle of `path`, made the most recently used one */
  private use(path: string): OpfsSyncHandle {
    const h = this.handles.get(path);
    if (!h) throw new OpfsStreamError(`${path} is not open`);
    this.handles.delete(path);
    this.handles.set(path, h);
    return h;
  }
}

/** a handle's close, its failure named by the file: the commit of the file's bytes is what can fail here */
function closeHandle(path: string, h: OpfsSyncHandle): void {
  try {
    h.close();
  } catch (e) {
    throw new OpfsCommitError(`closing ${path} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`, {
      cause: e,
    });
  }
}

/** the store of the user's files under an OPFS directory: `path` is the slash-separated path below `root` (e.g. "Users/user/Documents/a.flp") */
export function opfsStreamStore(root: () => Promise<OpfsDirLike>): OpfsStreamStore {
  const dirOf = async (parts: readonly string[], create: boolean): Promise<OpfsDirLike> => {
    let d = await root();
    for (const p of parts) d = await d.getDirectoryHandle(p, { create });
    return d;
  };
  return {
    async open(path, create) {
      const parts = path.split('/');
      const name = parts.pop() as string;
      const dir = await dirOf(parts, create);
      const file = await dir.getFileHandle(name, { create });
      return whileHeld(() => file.createSyncAccessHandle());
    },
    async remove(path) {
      const parts = path.split('/');
      const name = parts.pop() as string;
      try {
        const dir = await dirOf(parts, false);
        await dir.removeEntry(name);
      } catch (e) {
        // A file removed outside the engine is already gone: the removal is done.
        if ((e as { name?: string })?.name !== 'NotFoundError') throw e;
      }
    },
  };
}

/** the part of an OPFS directory handle the store uses */
export interface OpfsDirLike {
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirLike>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ createSyncAccessHandle(): Promise<OpfsSyncHandle> }>;
  removeEntry(name: string): Promise<void>;
}

export interface OpfsEntry {
  guestPath: string;
  /** Root-relative OPFS path, without a leading slash. */
  path: string;
  /** null denotes a directory. */
  size: number | null;
  modified: number;
}

/** Metadata IDs are stable even if the pool evicts every access handle. */
export class OpfsUserFiles {
  readonly pool: OpfsStreamPool;
  private readonly ids = new Map<string, number>();
  private readonly entries: (OpfsEntry | undefined)[] = [];
  private readonly saves = new Map<string, string>();
  private readonly scratch = new Uint8Array(256 * 1024);
  private readonly fs: Pick<OpfsFs, 'exists' | 'move' | 'write'>;
  private mutations: Promise<void> = Promise.resolve();

  constructor(store: OpfsStreamStore, fs: Pick<OpfsFs, 'exists' | 'move' | 'write'>) {
    this.pool = new OpfsStreamPool(store);
    this.fs = fs;
  }

  /** Directory records and streamed namespace changes must reach OPFS in guest order. */
  mutate<T>(op: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(op);
    this.mutations = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  flushMutations(): Promise<void> {
    return this.mutations;
  }

  register(entry: OpfsEntry): number {
    const key = entry.guestPath.toLowerCase();
    const old = this.ids.get(key);
    if (old !== undefined) {
      const previous = this.entries[old]!;
      if (previous.path !== entry.path || (previous.size === null) !== (entry.size === null))
        throw new OpfsStreamError(`Conflicting OPFS entries for ${entry.guestPath}`);
      this.entries[old] = entry;
      return old;
    }
    const id = this.entries.length;
    this.ids.set(key, id);
    this.entries.push(entry);
    return id;
  }

  entry(id: number): OpfsEntry | undefined {
    return this.entries[id];
  }

  byGuestPath(guestPath: string): OpfsEntry | undefined {
    const id = this.ids.get(guestPath.toLowerCase());
    return id === undefined ? undefined : this.entry(id);
  }

  reserveSave(guestPath: string, path: string): void {
    this.saves.set(guestPath.toLowerCase(), path);
  }

  pathFor(guestPath: string, parts: readonly string[]): string {
    const direct = this.byGuestPath(guestPath)?.path ?? this.saves.get(guestPath.toLowerCase());
    if (direct) return direct;
    for (let i = parts.length - 1; i > 0; i--) {
      const parent = this.byGuestPath(`C:\\${parts.slice(0, i).join('\\')}`);
      if (parent?.size === null) return `${parent.path}/${parts.slice(i).join('/')}`;
    }
    return parts.join('/');
  }

  /** A file the person picks from the computer is copied to a free name in its folder ("a (2).wav" after "a.wav"): an OPFS file of the same name keeps its bytes. */
  async freeGuestPath(guestPath: string, parts: string[]): Promise<{ guestPath: string; parts: string[] }> {
    const cut = guestPath.lastIndexOf('\\') + 1;
    const dir = guestPath.slice(0, cut);
    const name = guestPath.slice(cut);
    for (let i = 1; ; i++) {
      const candidate = i === 1 ? name : numbered(name, i);
      const g = dir + candidate;
      const gp = [...parts.slice(0, -1), candidate];
      if (
        this.byGuestPath(g) === undefined &&
        !this.saves.has(g.toLowerCase()) &&
        !(await this.fs.exists('/' + this.pathFor(g, gp)))
      )
        return { guestPath: g, parts: gp };
    }
  }

  /** A create is persisted only in the user profile or at a reserved Save path. */
  canCreate(guestPath: string): boolean {
    return USER_PROFILE_PREFIX.test(guestPath) || this.saves.has(guestPath.toLowerCase());
  }

  async create(entry: OpfsEntry): Promise<number> {
    const previous = this.byGuestPath(entry.guestPath);
    if (await this.fs.exists('/' + entry.path))
      throw new OpfsStreamError(`OPFS destination already exists: ${entry.path}`);
    const id = this.register(entry);
    try {
      await this.pool.open(entry.path, true);
      // The file may have appeared between the lookup and opening the handle.
      // Explicit replacement uses a mounted VFS node instead of this create path.
      if (this.pool.size(entry.path) !== 0) throw new OpfsStreamError(`OPFS destination already exists: ${entry.path}`);
      return id;
    } catch (e) {
      // a file that was already mounted keeps its previous entry (size and time): its file is still in OPFS with its old bytes
      if (previous) this.entries[id] = previous;
      else this.forget(id, entry);
      this.pool.close(entry.path);
      throw e;
    }
  }

  async importFile(entry: OpfsEntry, file: File, progress: (n: number) => void): Promise<number> {
    const path = entry.path;
    if (this.byGuestPath(entry.guestPath) || (await this.fs.exists('/' + path)))
      throw new OpfsStreamError(`OPFS destination already exists: ${path}`);
    await this.fs.write('/' + path, file, progress);
    return this.register(entry);
  }

  async remove(id: number): Promise<void> {
    const entry = this.entries[id]!;
    await this.pool.remove(entry.path);
    this.forget(id, entry);
  }

  private forget(id: number, entry: OpfsEntry): void {
    this.ids.delete(entry.guestPath.toLowerCase());
    this.entries[id] = undefined;
  }

  /** a file or directory tree removed by a profile change: the open handles under it are closed (a handle refuses the removal), `removeOpfs` removes it, and then its entries are forgotten */
  async removeTree(guestPath: string, removeOpfs: () => Promise<void>): Promise<void> {
    const key = guestPath.toLowerCase();
    const mounted = [...this.ids].filter(([k]) => k === key || k.startsWith(key + '\\'));
    for (const [, id] of mounted) this.pool.close(this.entries[id]!.path);
    await removeOpfs();
    for (const [, id] of mounted) this.forget(id, this.entries[id]!);
  }

  /** false when the source is not in OPFS any more (removed outside the engine): its entries are forgotten and nothing is moved */
  async move(old: OpfsEntry, guestPath: string, path: string): Promise<boolean> {
    const oldKey = old.guestPath.toLowerCase();
    const newKey = guestPath.toLowerCase();
    const updates: [number, OpfsEntry][] = [];
    for (const [key, id] of this.ids) {
      if (key !== oldKey && !key.startsWith(oldKey + '\\')) continue;
      const entry = this.entries[id]!;
      const other = this.ids.get(newKey + key.slice(oldKey.length));
      if (other !== undefined && other !== id)
        throw new OpfsStreamError(`OPFS destination already mounted: ${guestPath}`);
      this.pool.close(entry.path);
      updates.push([id, entry]);
    }
    try {
      await this.fs.move('/' + old.path, parentOf('/' + path), baseName(path));
    } catch (e) {
      if (!(e instanceof FsError && e.code === 'missing')) throw e;
      for (const [id, entry] of updates) this.forget(id, entry);
      return false;
    }
    for (const [id, entry] of updates) {
      this.ids.delete(entry.guestPath.toLowerCase());
      const next = {
        ...entry,
        guestPath: guestPath + entry.guestPath.slice(old.guestPath.length),
        path: path + entry.path.slice(old.path.length),
      };
      this.entries[id] = next;
      this.ids.set(next.guestPath.toLowerCase(), id);
    }
    return true;
  }

  /** Sync access handles reject shared views. Transfer through one bounded unshared buffer. */
  transfer(path: string, at: number, bytes: Uint8Array, write: boolean): boolean {
    for (let done = 0; done < bytes.length;) {
      const part = bytes.subarray(done, done + this.scratch.length);
      const scratch = this.scratch.subarray(0, part.length);
      if (write) {
        scratch.set(part);
        this.pool.write(path, at + done, scratch);
      } else {
        if (this.pool.read(path, at + done, scratch) !== part.length) return false;
        part.set(scratch);
      }
      done += part.length;
    }
    if (write) this.touch(path);
    return true;
  }

  /** the open file's truncate: its entry takes the new size and the time of the change */
  truncate(path: string, size: number): void {
    this.pool.truncate(path, size);
    this.touch(path);
  }

  /** the open file's close (the commit): its entry takes the size and the time it has now; a file that is not open is only closed */
  close(path: string): void {
    if (this.pool.isOpen(path)) this.touch(path);
    this.pool.close(path);
  }

  /** the entries of an open file follow it: its size now and the time it was last changed */
  private touch(path: string): void {
    const size = this.pool.size(path);
    const modified = Date.now();
    for (let id = 0; id < this.entries.length; id++) {
      const e = this.entries[id];
      if (e && e.path === path && e.size !== null) this.entries[id] = { ...e, size, modified };
    }
  }
}
