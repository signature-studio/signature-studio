import { FsError, OpfsFs, whileHeld } from '../files/opfs.ts';
import { baseName, parentOf } from '../files/paths.ts';

const USER_PROFILE_PREFIX = /^c:\\users\\user\\/i;

// Issue #2250 (WEB-01): reads and staged writes use synchronous OPFS access handles; file bodies never pass through the engine heap as a whole.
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

export interface OpfsUserFileStore extends OpfsStreamStore {
  stage(path: string, empty: boolean): Promise<string>;
  publish(stage: string, path: string): Promise<void>;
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

/** an open that a close dropped while it was in flight: the handle it brought is closed, and the file itself is untouched */
export class OpfsDroppedOpenError extends OpfsStreamError {
  constructor(path: string) {
    super(`${path} was closed while it was opening`);
    this.name = 'OpfsDroppedOpenError';
  }
}

/** a create or a move refused because the name is taken (in OPFS, or by a mounted file): the browser's storage worked, so this is not a storage failure */
export class OpfsNameConflictError extends OpfsStreamError {
  constructor(message: string) {
    super(message);
    this.name = 'OpfsNameConflictError';
  }
}

/** the most handles the pool keeps open for files nobody pins; a pinned file does not count against the cap (it is never closed by it) */
export const MAX_OPEN_HANDLES = 64;

/** the opens a sync call makes for a file that closes keep dropping while it opens (OpfsStreamPool.using) */
const DROPPED_OPEN_TRIES = 3;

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
  private readonly onFault: ((message: string, path: string) => void) | undefined;

  constructor(
    store: OpfsStreamStore,
    maxHandles = MAX_OPEN_HANDLES,
    onFault?: (message: string, path: string) => void,
  ) {
    this.store = store;
    this.maxHandles = maxHandles;
    this.onFault = onFault;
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
            throw new OpfsDroppedOpenError(path);
          }
          // Another asynchronous open may have filled the cache in the meantime.
          this.makeRoom();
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

  /** runs `use` on the open handle of `path`, opening the file first. An open that a close dropped while it was in flight is opened again: the close meant that handle, and the file is still there.
   * `use` runs in the same turn that finds the handle open, so no close can come between the check and the call. */
  async using<T>(path: string, use: () => T): Promise<T> {
    for (let tries = 0; tries < DROPPED_OPEN_TRIES; tries++) {
      try {
        await this.open(path);
      } catch (e) {
        if (e instanceof OpfsDroppedOpenError) continue;
        throw e;
      }
      if (this.handles.has(path)) return use();
    }
    throw new OpfsStreamError(`${path} is not open`);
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

  /** closes the least recently used unpinned handles until the pool is under its cap. A victim's failing close belongs to the victim's file, not to the open that needs the room: it is reported (onFault, with the victim's handle path) and the open goes on; the victim leaves the pool either way */
  private makeRoom(): void {
    while (this.handles.size >= this.maxHandles) {
      const victim = this.leastRecentlyUsedIdle();
      if (victim === undefined) break;
      try {
        this.close(victim);
      } catch (e) {
        this.onFault?.(`OPFS file I/O failed: ${(e as Error).message}`, victim);
      }
    }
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

/** the OPFS directory of the save stages, below the root (a stage is `<STAGE_DIR>/<uuid>`) */
const STAGE_DIR = 'ss/state/user-saves';

/** the part of the Web Locks API (navigator.locks, in the Worker too) the stages use */
interface StageLocks {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean } | ((lock: unknown) => T),
    callback?: (lock: unknown) => T,
  ): Promise<T>;
}

/** the Web Lock of a stage: a save holds it from the stage's creation until the stage is removed, so a stage that no lock holds was left by a session that ended */
const stageLockName = (stage: string): string => `ss-user-save:${stage}`;

/** the store of the user's files under an OPFS directory: `path` is the slash-separated path below `root` (e.g. "Users/user/Documents/a.flp") */
export function opfsStreamStore(
  root: () => Promise<OpfsDirLike>,
  onCleanupFault?: (message: string) => void,
): OpfsUserFileStore & { sweepStages(): Promise<void> } {
  const dirOf = async (parts: readonly string[], create: boolean): Promise<OpfsDirLike> => {
    let d = await root();
    for (const p of parts) d = await d.getDirectoryHandle(p, { create });
    return d;
  };
  const locks = (): StageLocks | undefined => (globalThis as { navigator?: { locks?: StageLocks } }).navigator?.locks;
  /** the release of each stage this store holds: a stage is held from its creation until removePath */
  const holds = new Map<string, () => void>();
  const holdStage = (stage: string): Promise<void> => {
    const manager = locks();
    if (!manager) return Promise.resolve();
    return new Promise<void>((granted, refused) => {
      manager
        .request(
          stageLockName(stage),
          () =>
            new Promise<void>((release) => {
              holds.set(stage, release);
              granted();
            }),
        )
        .catch(refused);
    });
  };
  const removePath = async (path: string): Promise<void> => {
    const parts = path.split('/');
    const name = parts.pop() as string;
    try {
      const dir = await dirOf(parts, false);
      await dir.removeEntry(name);
    } catch (e) {
      // A file removed outside the engine is already gone: the removal is done.
      if ((e as { name?: string })?.name !== 'NotFoundError') throw e;
    } finally {
      holds.get(path)?.();
      holds.delete(path);
    }
  };
  return {
    async stage(path, empty) {
      const fs = new OpfsFs((await root()) as unknown as FileSystemDirectoryHandle);
      // Internal, outside the mounted user profile. Unique across Workers/tabs.
      const stage = `${STAGE_DIR}/${crypto.randomUUID()}`;
      const source = empty ? new Uint8Array() : await fs.read('/' + path);
      // the lock is taken before the file is made, so a sweep never finds an unlocked stage that is being made
      await holdStage(stage);
      try {
        await fs.write('/' + stage, source);
        return stage;
      } catch (e) {
        // the write's error is the one thrown: a stage that stays behind is swept by the next session
        await removePath(stage).catch((r: unknown) =>
          onCleanupFault?.(`OPFS cleanup failed for ${stage}: ${String(r)}`),
        );
        throw e;
      }
    },
    async publish(stage, path) {
      const fs = new OpfsFs((await root()) as unknown as FileSystemDirectoryHandle);
      // createWritable publishes on close, and abort leaves the destination intact.
      // OpfsFs.write streams the Blob in bounded chunks, including on browsers without move().
      await fs.write('/' + path, await fs.read('/' + stage));
    },
    async open(path, create) {
      const parts = path.split('/');
      const name = parts.pop() as string;
      const dir = await dirOf(parts, create);
      const file = await dir.getFileHandle(name, { create });
      return whileHeld(() => file.createSyncAccessHandle());
    },
    async remove(path) {
      await removePath(path);
    },
    /** removes the stages that no lock holds: the saves of a session that ended before its stage was published or discarded (a stage another tab or Worker holds is kept) */
    async sweepStages() {
      const manager = locks();
      if (!manager) return;
      let dir: OpfsDirLike;
      try {
        dir = await dirOf(STAGE_DIR.split('/'), false);
      } catch (e) {
        if ((e as { name?: string })?.name === 'NotFoundError') return;
        throw e;
      }
      const entries = dir.entries?.();
      if (!entries) return;
      const names: string[] = [];
      for await (const [name] of entries) names.push(name);
      for (const name of names) {
        const path = `${STAGE_DIR}/${name}`;
        await manager.request(stageLockName(path), { ifAvailable: true }, async (lock) => {
          if (lock) await removePath(path);
        });
      }
    },
  };
}

/** the part of an OPFS directory handle the store uses */
export interface OpfsDirLike {
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirLike>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ createSyncAccessHandle(): Promise<OpfsSyncHandle> }>;
  removeEntry(name: string): Promise<void>;
  entries?(): AsyncIterable<[string, unknown]>;
}

export interface OpfsEntry {
  guestPath: string;
  /** Root-relative OPFS path, without a leading slash. */
  path: string;
  /** null denotes a directory. */
  size: number | null;
  modified: number;
}

/**
 * Metadata IDs are stable even if the pool evicts every access handle.
 * An ID is 1-based (the import boundary's convention: 0 means no file, as in the file dialog's answers); the entry of ID n is the n-th registered one.
 */
export class OpfsUserFiles {
  readonly pool: OpfsStreamPool;
  private readonly ids = new Map<string, number>();
  /** indexed by ID: slot 0 is never an entry, so ID 0 (no file) finds nothing */
  private readonly entries: (OpfsEntry | undefined)[] = [undefined];
  private readonly saves = new Map<string, string>();
  private readonly scratch = new Uint8Array(256 * 1024);
  private readonly staged = new Map<string, string>();
  /** the staged files whose save failed: the stage is kept for the repair, and the file reads as it was before the save until a write resumes the stage */
  private readonly failed = new Set<string>();
  /** the failed saves that are not published until a write resumes them (an aborted save, a failed publish) */
  private readonly unpublishable = new Set<string>();
  /** the saves that a refused write poisoned: a write does not resume them, so their commit stays refused until the save restarts (an empty stage) or ends */
  private readonly refusedSaves = new Set<string>();
  private readonly fileMutations = new Map<string, Promise<unknown>>();
  private readonly store: OpfsUserFileStore;
  private readonly fs: Pick<OpfsFs, 'exists' | 'move'>;
  /** a cleanup that failed after the change it cleans up was kept (or after the primary error was thrown): the page's log only, never a storage notice */
  private readonly onCleanupFault: ((message: string) => void) | undefined;
  private mutations: Promise<void> = Promise.resolve();

  constructor(
    store: OpfsUserFileStore,
    fs: Pick<OpfsFs, 'exists' | 'move'>,
    onFault?: (message: string) => void,
    onCleanupFault?: (message: string) => void,
  ) {
    this.pool = new OpfsStreamPool(store, MAX_OPEN_HANDLES, (message, handle) => {
      this.evictionFailed(handle);
      onFault?.(message);
    });
    this.store = store;
    this.fs = fs;
    this.onCleanupFault = onCleanupFault;
  }

  /** a handle that the cap closed, and whose commit failed: when it is a save's stage, the bytes may not be on disk, so the save is refused as a failed write is */
  private evictionFailed(handle: string): void {
    for (const [path, stage] of this.staged) if (stage === handle) this.markFailed(path);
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

  /** Serialize writes with namespace changes, without blocking reads of unrelated files during a large save. */
  mutateFile<T>(path: string, op: () => Promise<T>): Promise<T> {
    const pending = this.mutate(op);
    this.fileMutations.set(path, pending);
    return pending.finally(() => {
      if (this.fileMutations.get(path) === pending) this.fileMutations.delete(path);
    });
  }

  pendingFileMutation(path: string): Promise<unknown> | undefined {
    return this.fileMutations.get(path);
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

  /** A create is persisted only in the user profile or at a reserved Save path. */
  canCreate(guestPath: string): boolean {
    return USER_PROFILE_PREFIX.test(guestPath) || this.saves.has(guestPath.toLowerCase());
  }

  async create(entry: OpfsEntry): Promise<number> {
    const previous = this.byGuestPath(entry.guestPath);
    if (await this.fs.exists('/' + entry.path))
      throw new OpfsNameConflictError(`OPFS destination already exists: ${entry.path}`);
    const id = this.register(entry);
    let opened = false;
    try {
      await this.pool.open(entry.path, true);
      opened = true;
      // The file may have appeared between the lookup and opening the handle.
      // Explicit replacement uses a mounted VFS node instead of this create path.
      if (this.pool.size(entry.path) !== 0)
        throw new OpfsNameConflictError(`OPFS destination already exists: ${entry.path}`);
      return id;
    } catch (e) {
      // a file that was already mounted keeps its previous entry (size and time): its file is still in OPFS with its old bytes
      if (previous) this.entries[id] = previous;
      else this.forget(id, entry);
      if (opened) this.pool.close(entry.path);
      // an open that failed may have created the file (the lookup above found none): it is removed, so that the name is free again and no empty file is mounted after a reload
      else if (!previous) await this.pool.remove(entry.path).catch((r: unknown) => this.cleanupFailed(entry.path, r));
      throw e;
    }
  }

  async remove(id: number): Promise<void> {
    const entry = this.entries[id]!;
    await this.pool.remove(entry.path);
    await this.discardStage(entry.path);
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
    for (const [, id] of mounted) {
      const entry = this.entries[id]!;
      await this.discardStage(entry.path);
      this.forget(id, entry);
    }
  }

  /** false when the source is not in OPFS any more (removed outside the engine): its entries are forgotten and nothing is moved */
  async move(old: OpfsEntry, guestPath: string, path: string): Promise<boolean> {
    const oldKey = old.guestPath.toLowerCase();
    const newKey = guestPath.toLowerCase();
    // the fallback of a move is a copy, which overwrites: a file that is in OPFS but not mounted is refused here, before any handle is closed
    if (path !== old.path && (await this.fs.exists('/' + path)))
      throw new OpfsNameConflictError(`OPFS destination already exists: ${path}`);
    const updates: [number, OpfsEntry][] = [];
    for (const [key, id] of this.ids) {
      if (key !== oldKey && !key.startsWith(oldKey + '\\')) continue;
      const entry = this.entries[id]!;
      const other = this.ids.get(newKey + key.slice(oldKey.length));
      if (other !== undefined && other !== id)
        throw new OpfsNameConflictError(`OPFS destination already mounted: ${guestPath}`);
      this.pool.close(entry.path);
      updates.push([id, entry]);
    }
    try {
      await this.fs.move('/' + old.path, parentOf('/' + path), baseName(path));
    } catch (e) {
      if (!(e instanceof FsError && e.code === 'missing')) throw e;
      for (const [id, entry] of updates) {
        await this.discardStage(entry.path);
        this.forget(id, entry);
      }
      return false;
    }
    for (const [id, entry] of updates) {
      this.ids.delete(entry.guestPath.toLowerCase());
      const next = {
        ...entry,
        guestPath: guestPath + entry.guestPath.slice(old.guestPath.length),
        path: path + entry.path.slice(old.path.length),
      };
      if (this.refusedSaves.delete(entry.path)) this.refusedSaves.add(next.path);
      const stage = this.staged.get(entry.path);
      if (stage !== undefined) {
        this.staged.delete(entry.path);
        this.staged.set(next.path, stage);
        if (this.failed.delete(entry.path)) this.failed.add(next.path);
        if (this.unpublishable.delete(entry.path)) this.unpublishable.add(next.path);
      }
      this.entries[id] = next;
      this.ids.set(next.guestPath.toLowerCase(), id);
    }
    return true;
  }

  ioPath(path: string): string {
    if (this.failed.has(path)) return path;
    return this.staged.get(path) ?? path;
  }

  /** Call inside mutate(): no second writer can start a stage while the first is opening it.
   * An empty stage (a whole-file write) starts over: the stage of a failed save is not its base, so a shorter save leaves no tail of the failed one, and it ends the failure of a refused write.
   * A write that resumes the save reads the stage again, but it does not end a refused write's failure: the bytes that write refused are still missing from the stage. */
  async stage(path: string, empty: boolean): Promise<string> {
    if (empty) await this.discardStage(path);
    this.failed.delete(path);
    if (!this.refusedSaves.has(path)) this.unpublishable.delete(path);
    const existing = this.staged.get(path);
    if (existing !== undefined) return existing;
    this.pool.close(path);
    const stage = await this.store.stage(path, empty);
    this.staged.set(path, stage);
    return stage;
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
    return true;
  }

  /** A flush of a file's bytes through `ioPath` (its stage, or the file itself): a flush of a stage that fails refuses the save, as a refused write does */
  flush(path: string, ioPath: string): void {
    try {
      this.pool.flush(ioPath);
    } catch (e) {
      if (ioPath !== path) this.markFailed(path);
      throw e;
    }
  }

  /** A write that failed: the file reads as before the save, and the save is not published until its restart (an empty stage). The failure is kept even when no stage exists. */
  markFailed(path: string): void {
    this.failed.add(path);
    this.unpublishable.add(path);
    this.refusedSaves.add(path);
  }

  /** An aborted save (commit false) discards its stage, so the file reads as before the save; a commit is refused until a write starts a save again.
   * A commit that fails to publish is refused the same way: its bytes may not be on disk, so they are not published again without a write. */
  async close(path: string, commit: boolean): Promise<void> {
    this.pool.close(path);
    if (!commit) {
      await this.discardStage(path);
      this.failed.add(path);
      this.unpublishable.add(path);
      return;
    }
    if (this.unpublishable.has(path))
      throw new OpfsStreamError(`${path}: the save failed, so its stage is not published`);
    const stage = this.staged.get(path);
    if (stage === undefined) return;
    let size: number;
    try {
      size = await this.pool.using(stage, () => {
        this.pool.flush(stage);
        return this.pool.size(stage);
      });
      this.pool.close(stage);
      await this.store.publish(stage, path);
    } catch (e) {
      this.failed.add(path);
      this.unpublishable.add(path);
      throw e;
    }
    this.touch(path, size);
    await this.discardStage(path);
  }

  private async discardStage(path: string): Promise<void> {
    this.refusedSaves.delete(path);
    const stage = this.staged.get(path);
    if (stage === undefined) return;
    this.staged.delete(path);
    this.failed.delete(path);
    this.unpublishable.delete(path);
    // Cleanup cannot turn a successfully published save into a failed one.
    await this.pool.remove(stage).catch((e: unknown) => this.cleanupFailed(stage, e));
  }

  /** a stage (or a file a failed create left) that could not be removed: the change it belonged to is decided, so it is only logged */
  private cleanupFailed(path: string, e: unknown): void {
    this.onCleanupFault?.(`OPFS cleanup failed for ${path}: ${String(e)}`);
  }

  async shutdown(): Promise<void> {
    try {
      this.pool.closeAll();
    } finally {
      await this.mutate(async () => {
        for (const path of this.staged.keys()) await this.discardStage(path);
        this.pool.closeAll();
      });
    }
  }

  private touch(path: string, size: number): void {
    const modified = Date.now();
    for (let id = 0; id < this.entries.length; id++) {
      const e = this.entries[id];
      if (e && e.path === path && e.size !== null) this.entries[id] = { ...e, size, modified };
    }
  }
}
