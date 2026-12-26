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
  /** makes a new file at `path` and opens its handle: a name taken by a file or a folder is refused (OpfsNameConflictError) */
  create(path: string): Promise<OpfsSyncHandle>;
  stage(path: string, empty: boolean): Promise<string>;
  /** makes the stage the file at `path`. true: the stage was renamed onto the file, so it is gone; false: its bytes were copied, and the stage is still there */
  publish(stage: string, path: string): Promise<boolean>;
  /** drops the cached directory handles at and under `path`: call it after a directory there was moved or removed */
  forget(path: string): void;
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

/** a new file's bytes are kept in RAM until OPFS has them; a file that grows past this spills to its handle, and writes directly from then on */
const RAM_FILE_MAX = 8 * 1024 * 1024;
/** the closed new files whose bytes wait for OPFS: a close waits when these bounds are reached (the RAM their buffers hold, and their count) */
const PERSIST_MAX_BYTES = 32 * 1024 * 1024;
const PERSIST_MAX_FILES = 64;
/** the background saves that write to OPFS at once */
const PERSIST_PARALLEL = 4;

/** a new file's bytes while they are in RAM. `changed` is set by a write or a cut since the last sync; `lo..hi` is the range written since then (empty when lo >= hi); `cut` is the smallest size since the last sync (Infinity when no cut): the OPFS bytes past it are stale */
class RamFile {
  bytes = new Uint8Array(0);
  size = 0;
  changed = false;
  lo = 0;
  hi = 0;
  cut = Infinity;

  read(at: number, buf: Uint8Array): number {
    const n = Math.max(0, Math.min(buf.length, this.size - at));
    buf.set(this.bytes.subarray(at, at + n));
    return n;
  }

  write(at: number, buf: Uint8Array): void {
    if (buf.length === 0) return;
    this.reserve(at + buf.length);
    if (at > this.size) this.bytes.fill(0, this.size, at);
    this.bytes.set(buf, at);
    this.size = Math.max(this.size, at + buf.length);
    this.changed = true;
    this.dirty(at, at + buf.length);
  }

  truncate(size: number): void {
    this.reserve(size);
    if (size > this.size) {
      this.bytes.fill(0, this.size, size);
      this.dirty(this.size, size);
    }
    this.cut = Math.min(this.cut, size);
    this.size = size;
    this.changed = true;
    this.hi = Math.min(this.hi, size);
    if (this.lo >= this.hi) this.lo = this.hi = 0;
  }

  synced(): void {
    this.changed = false;
    this.lo = 0;
    this.hi = 0;
    this.cut = Infinity;
  }

  private reserve(end: number): void {
    if (end <= this.bytes.length) return;
    const next = new Uint8Array(Math.max(end, 2 * this.bytes.length, 64 * 1024));
    next.set(this.bytes.subarray(0, this.size));
    this.bytes = next;
  }

  private dirty(from: number, to: number): void {
    if (from >= to) return;
    if (this.lo >= this.hi) {
      this.lo = from;
      this.hi = to;
    } else {
      this.lo = Math.min(this.lo, from);
      this.hi = Math.max(this.hi, to);
    }
  }
}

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
  /** the open handles with bytes written (or cut) since their last flush */
  private readonly unflushed = new Set<string>();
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

  /** whether `path` has bytes written since its last flush (a handle that was only read, or flushed since its last write, has none) */
  isUnflushed(path: string): boolean {
    return this.unflushed.has(path);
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

  /** keeps `h`, the handle a store made for a new file at `path`, as the file's open handle (the file is not opened again) */
  adopt(path: string, h: OpfsSyncHandle): void {
    this.makeRoom();
    this.handles.set(path, h);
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
    this.unflushed.add(path);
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
    const h = this.use(path);
    this.unflushed.add(path);
    h.truncate(size);
  }

  flush(path: string): void {
    this.use(path).flush();
    this.unflushed.delete(path);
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
    this.unflushed.delete(path);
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
  /** the directory handles walked to, by their path below root: a walk costs a round trip per component, so a handle is kept until it is dropped. A handle is associated with its path (a locator, File System Standard 2.2: each call locates the entry by it), so a folder moved or removed outside this store (the file manager, another tab) fails the next call on its handle with NotFoundError, and inDir walks again. A browser without resolve() keeps none: its handles are not the standard's path-based ones */
  const dirs = new Map<string, OpfsDirLike>();
  /** bumped on every drop: a walk that a drop overtook keeps none of its handles */
  let drops = 0;
  /** drops the cached handles at and under `path` ('' drops all of them) */
  const dropDirs = (path: string): void => {
    drops++;
    for (const key of dirs.keys()) if (path === '' || key === path || key.startsWith(path + '/')) dirs.delete(key);
  };
  const dirOf = async (parts: readonly string[], create: boolean): Promise<OpfsDirLike> => {
    const top = await root();
    const keeps = typeof top.resolve === 'function';
    let d = top;
    let from = 0;
    if (keeps) {
      // the deepest kept handle on the path is walked from: no round trip checks it (a stale one fails its call, see dirs)
      for (let n = parts.length; n > 0; n--) {
        const known = dirs.get(parts.slice(0, n).join('/'));
        if (known !== undefined) {
          d = known;
          from = n;
          break;
        }
      }
    }
    const at = drops;
    for (let i = from; i < parts.length; i++) {
      d = await d.getDirectoryHandle(parts[i]!, { create });
      if (keeps && at === drops) dirs.set(parts.slice(0, i + 1).join('/'), d);
    }
    return d;
  };
  /** runs `use` in the directory `parts` (made when `create`). A NotFound while handles are cached means one of them is stale (its directory was removed or moved outside this store): the cache is dropped, and the call is made again from the root.
   * The retry also follows a NotFound for a file that is simply absent (a removal of a file already gone): the directories are walked again then. That costs round trips only on this rare path, and a stale handle is not told apart from an absent file. */
  const inDir = async <T>(
    parts: readonly string[],
    create: boolean,
    use: (dir: OpfsDirLike) => Promise<T>,
  ): Promise<T> => {
    const cached = dirs.size > 0;
    try {
      return await use(await dirOf(parts, create));
    } catch (e) {
      if (!cached || (e as { name?: string })?.name !== 'NotFoundError') throw e;
      dropDirs('');
      return use(await dirOf(parts, create));
    }
  };
  const split = (path: string): { parts: string[]; name: string } => {
    const parts = path.split('/');
    return { parts, name: parts.pop() as string };
  };
  const locks = (): StageLocks | undefined => (globalThis as { navigator?: { locks?: StageLocks } }).navigator?.locks;
  /** the release of each stage this store holds: a stage is held from its creation until it is removed or renamed onto its file */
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
  const releaseHold = (path: string): void => {
    holds.get(path)?.();
    holds.delete(path);
  };
  const removePath = async (path: string): Promise<void> => {
    const { parts, name } = split(path);
    try {
      await inDir(parts, false, (dir) => dir.removeEntry(name));
    } catch (e) {
      // A file removed outside the engine is already gone: the removal is done.
      if ((e as { name?: string })?.name !== 'NotFoundError') throw e;
    } finally {
      releaseHold(path);
    }
  };
  /** a file's bytes as a File (read by the caller in chunks, not here) */
  const readFile = (path: string): Promise<File> => {
    const { parts, name } = split(path);
    return inDir(parts, false, (dir) => new OpfsFs(dir as unknown as FileSystemDirectoryHandle).read('/' + name));
  };
  /** writes the whole of `data` to the file at `path`: a writable publishes it on close, so a failed write leaves the file as it was */
  const writeFile = (path: string, data: Blob): Promise<void> => {
    const { parts, name } = split(path);
    return inDir(parts, true, (dir) => new OpfsFs(dir as unknown as FileSystemDirectoryHandle).write('/' + name, data));
  };
  /** renames the stage onto the file at `path` (the rename replaces the file there). false when the browser has no rename for a file, or its rename fails (Chrome's rename is partial, as OpfsFs.move notes): the caller copies the bytes. A rename the browser refuses because a Worker still holds the file is asked again, as a writable is (whileHeld); when that runs out it is thrown: the save fails as a refused write does */
  const renameStage = async (stage: string, path: string): Promise<boolean> => {
    const from = split(stage);
    const to = split(path);
    return inDir(from.parts, false, async (dir) => {
      const file = await dir.getFileHandle(from.name);
      if (typeof file.move !== 'function') return false;
      const move = file.move.bind(file);
      const target = await dirOf(to.parts, true);
      return whileHeld(async () => {
        try {
          await move(target, to.name);
          return true;
        } catch (e) {
          if ((e as { name?: string })?.name === 'NoModificationAllowedError') throw e;
          return false;
        }
      });
    });
  };
  /** makes the file at `path` (its folders made as needed) and opens its handle. A name taken by a file or a folder is refused before anything is made; a file made here is removed again when its handle is refused.
   * A file another context made between that check and the create is opened by this create: a file with bytes is refused and kept (its handle is closed, nothing is removed). */
  const createFile = async (path: string): Promise<OpfsSyncHandle> => {
    const { parts, name } = split(path);
    // the name check and the create run in the folder the walk finds: a kept folder that is gone fails with NotFoundError, and inDir makes the check again from the root
    const file = await inDir(parts, true, async (dir) => {
      const taken = await dir.getFileHandle(name).then(
        () => true,
        (e: unknown) => {
          if ((e as { name?: string })?.name === 'NotFoundError') return false;
          // a folder of that name takes the name as well
          if ((e as { name?: string })?.name === 'TypeMismatchError') return true;
          throw e;
        },
      );
      if (taken) throw new OpfsNameConflictError(`OPFS destination already exists: ${path}`);
      return dir.getFileHandle(name, { create: true });
    });
    let h: OpfsSyncHandle;
    try {
      h = await whileHeld(() => file.createSyncAccessHandle());
    } catch (e) {
      // the browser refuses the removal of a file another context holds open, so such a file stays
      await removePath(path).catch((r: unknown) => onCleanupFault?.(`OPFS cleanup failed for ${path}: ${String(r)}`));
      throw e;
    }
    if (h.getSize() !== 0) {
      closeHandle(path, h);
      throw new OpfsNameConflictError(`OPFS destination already exists: ${path}`);
    }
    return h;
  };
  return {
    async create(path) {
      return createFile(path);
    },
    async stage(path, empty) {
      // Internal, outside the mounted user profile. Unique across Workers/tabs.
      const stage = `${STAGE_DIR}/${crypto.randomUUID()}`;
      const source = empty ? null : await readFile(path);
      // the lock is taken before the file is made, so a sweep never finds an unlocked stage that is being made
      await holdStage(stage);
      try {
        if (source) await writeFile(stage, source);
        else {
          // an empty stage is a new empty file: no writable is opened for it
          const { parts, name } = split(stage);
          await inDir(parts, true, (dir) => dir.getFileHandle(name, { create: true }));
        }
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
      // a rename replaces the file in one step and moves no bytes; the copy below is the fallback for a browser that has no file rename
      if (await renameStage(stage, path)) {
        releaseHold(stage);
        return true;
      }
      await writeFile(path, await readFile(stage));
      return false;
    },
    async open(path, create) {
      const { parts, name } = split(path);
      return inDir(parts, create, async (dir) => {
        const file = await dir.getFileHandle(name, { create });
        return whileHeld(() => file.createSyncAccessHandle());
      });
    },
    async remove(path) {
      await removePath(path);
    },
    forget(path) {
      dropDirs(path);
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

/** the part of an OPFS directory handle the store uses; `resolve` is the browser's FileSystemDirectoryHandle.resolve: the names from this directory down to `descendant` as they are now (null when it is not below this directory) */
export interface OpfsDirLike {
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirLike>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<OpfsFileLike>;
  removeEntry(name: string): Promise<void>;
  entries?(): AsyncIterable<[string, unknown]>;
  resolve?(descendant: OpfsDirLike): Promise<string[] | null>;
}

/** the part of an OPFS file handle the store uses; `move` is the browser's rename of a file (FileSystemHandle.move), where the browser has it */
export interface OpfsFileLike {
  createSyncAccessHandle(): Promise<OpfsSyncHandle>;
  move?(dir: OpfsDirLike, name: string): Promise<void>;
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
  /** the new files whose first save is open: that save writes into the file itself, since the file had no bytes to keep (no stage is made for it) */
  private readonly fresh = new Set<string>();
  /** the new files whose in-place save failed: their bytes may be partial, and an abort or a refused commit cuts them back to none */
  private readonly partial = new Set<string>();
  private readonly fileMutations = new Map<string, Promise<unknown>>();
  /** the bytes of the new files not yet on OPFS: a new file's writes land here, and a closed one stays here until its background save lands */
  private readonly ram = new Map<string, RamFile>();
  /** the background saves of the closed new files, by path (a save never rejects: its failure is kept in the file's state) */
  private readonly saving = new Map<string, Promise<void>>();
  private savingBytes = 0;
  private running = 0;
  private readonly slotWaiters: (() => void)[] = [];
  private readonly store: OpfsUserFileStore;
  private readonly fs: Pick<OpfsFs, 'exists' | 'move'>;
  private readonly onFault: ((message: string) => void) | undefined;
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
    this.onFault = onFault;
    this.onCleanupFault = onCleanupFault;
  }

  /** a handle that the cap closed, and whose commit failed: when it is a save's stage, the bytes may not be on disk, so the save is refused as a failed write is */
  private evictionFailed(handle: string): void {
    for (const [path, stage] of this.staged) if (stage === handle) this.markFailed(path);
    // a new file's in-place save is written to the file itself: its handle is the file's
    if (this.fresh.has(handle)) this.markFailed(handle);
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

  /** resolves when the namespace changes are made and every background save has landed on OPFS */
  async flushMutations(): Promise<void> {
    await this.mutations;
    await this.drainSaves();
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

  /** makes a new file: the store refuses a name that is taken (in OPFS, as a file or a folder), and makes the file in its cached folder. The file's handle stays open for its first save */
  async create(entry: OpfsEntry): Promise<number> {
    this.pool.adopt(entry.path, await this.store.create(entry.path));
    let id: number;
    try {
      id = this.register(entry);
    } catch (e) {
      await this.pool.remove(entry.path).catch((r: unknown) => this.cleanupFailed(entry.path, r));
      throw e;
    }
    this.fresh.add(entry.path);
    this.ram.set(entry.path, new RamFile());
    return id;
  }

  async remove(id: number): Promise<void> {
    const entry = this.entries[id]!;
    await this.settleUnder(entry.path);
    await this.pool.remove(entry.path);
    await this.discardStage(entry.path);
    this.forget(id, entry);
  }

  private forget(id: number, entry: OpfsEntry): void {
    this.ids.delete(entry.guestPath.toLowerCase());
    this.entries[id] = undefined;
    this.fresh.delete(entry.path);
    this.partial.delete(entry.path);
    this.ram.delete(entry.path);
  }

  /** a file or directory tree removed by a profile change: the open handles under it are closed (a handle refuses the removal), `removeOpfs` removes it (the store's directory handles at and under `path` are dropped after it, even when it fails), and then its entries are forgotten */
  async removeTree(guestPath: string, path: string, removeOpfs: () => Promise<void>): Promise<void> {
    const key = guestPath.toLowerCase();
    const mounted = [...this.ids].filter(([k]) => k === key || k.startsWith(key + '\\'));
    await this.settleUnder(path);
    for (const [, id] of mounted) this.pool.close(this.entries[id]!.path);
    try {
      await removeOpfs();
    } finally {
      this.store.forget(path);
    }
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
    await this.settleUnder(old.path);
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
    // the directory handles cached under the old path would reach the moved directory
    this.store.forget(old.path);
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
      if (this.fresh.delete(entry.path)) this.fresh.add(next.path);
      if (this.partial.delete(entry.path)) this.partial.add(next.path);
      const bytes = this.ram.get(entry.path);
      if (bytes !== undefined) {
        this.ram.delete(entry.path);
        this.ram.set(next.path, bytes);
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
    if (this.fresh.has(path)) {
      // a new file's first save is written into the file itself: an empty save starts it over by cutting the bytes written so far
      if (empty) await this.pool.using(path, () => this.truncate(path, 0));
      return path;
    }
    await this.settle(path);
    // the bytes of a failed background save are cut back first, so that the save starts from the file as it is on OPFS
    if (this.ram.has(path)) await this.cutPartial(path);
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

  /** the size of an open file, or of a new file whose bytes are in RAM (which read the same before and after they reach OPFS) */
  size(path: string): number {
    return this.ram.get(path)?.size ?? this.pool.size(path);
  }

  /** cuts an open file (or a new file in RAM) to `size` bytes. Call inside pool.using: a file past RAM_FILE_MAX is synced to its handle first */
  truncate(path: string, size: number): void {
    if (size > RAM_FILE_MAX) this.spill(path);
    const bytes = this.ram.get(path);
    if (bytes) bytes.truncate(size);
    else this.pool.truncate(path, size);
  }

  /** whether the bytes of `path` are in RAM: a new file being written, or closed and not yet on OPFS. Such a file is read from RAM, and needs no open handle */
  hasRam(path: string): boolean {
    return this.ram.has(path);
  }

  /** Sync access handles reject shared views. Transfer through one bounded unshared buffer. */
  transfer(path: string, at: number, bytes: Uint8Array, write: boolean): boolean {
    if (write && at + bytes.length > RAM_FILE_MAX) this.spill(path);
    const kept = this.ram.get(path);
    if (kept) {
      if (write) {
        kept.write(at, bytes);
        return true;
      }
      return kept.read(at, bytes) === bytes.length;
    }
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

  /** A flush of a file's bytes through `ioPath` (its stage, or the file itself): a flush of a stage that fails refuses the save, as a refused write does. A save that already failed is refused too, as flushRam refuses it: its bytes may be partial, and a flush would report them as written */
  flush(path: string, ioPath: string): void {
    if (this.failed.has(path)) throw new OpfsStreamError(`${path}: the save failed, so it is not flushed`);
    try {
      this.pool.flush(ioPath);
    } catch (e) {
      if (ioPath !== path || this.fresh.has(path)) this.markFailed(path);
      throw e;
    }
  }

  /** A flush of a new file whose bytes are in RAM: the bytes written since the last sync reach OPFS and the file is flushed. It waits for the background save of the file, if one runs; a failure marks the file failed, as a flush does.
   * A file whose background save failed is refused here as a flush of a failed save is: its RAM bytes are kept for the repair, and writing them again would report a flush that the failed save did not make */
  async flushRam(path: string): Promise<void> {
    await this.settle(path);
    if (this.failed.has(path)) throw new OpfsStreamError(`${path}: the save failed, so it is not flushed`);
    const bytes = this.ram.get(path);
    if (!bytes) return;
    try {
      await this.pool.using(path, () => this.syncRam(path, bytes));
    } catch (e) {
      this.markFailed(path);
      throw e;
    }
  }

  /** resolves once the background save of `path`, if one runs, has landed on OPFS: true when the file holds the bytes the guest wrote, false when that save failed or its commit was refused (a resumed write does not clear a refusal, so `unpublishable` still holds it). A reader outside the store (the page) reads the file only after this */
  async saveLanded(path: string): Promise<boolean> {
    await this.settle(path);
    return !this.failed.has(path) && !this.unpublishable.has(path);
  }

  /** replaces the whole content of `path` by `write`, a change made outside the saves of the store (a profile change): the background save of the file lands first, and the bytes it left in RAM are dropped, so the file holds what `write` wrote.
   * The refusal of an earlier save stays: its stage misses the bytes the refused write lost, so its commit is still refused until the save restarts (an empty stage), and the stage is not published. Only the partial bytes of a new file's failed save go, since `write` replaced them and a cut would erase the new content */
  async replaceWhole(path: string, write: () => Promise<void>): Promise<void> {
    await this.settle(path);
    this.ram.delete(path);
    this.partial.delete(path);
    this.pool.close(path);
    await write();
  }

  /** A write that failed: the file reads as before the save, and the save is not published until its restart (an empty stage). The failure is kept even when no stage exists.
   * A new file's in-place save is over at a failure: its bytes are partial, so it is cut back at the close of the save. */
  markFailed(path: string): void {
    this.failed.add(path);
    this.unpublishable.add(path);
    this.refusedSaves.add(path);
    if (this.fresh.delete(path)) this.partial.add(path);
  }

  /** the close of a new file's first save, whose bytes are in the file: an abort cuts them back, and a commit flushes the bytes written since the last flush and closes the file. A commit that fails leaves the bytes in place (a repair resumes them), and the save is refused */
  private async closeNew(path: string, commit: boolean): Promise<void> {
    this.fresh.delete(path);
    if (!commit) {
      this.partial.add(path);
      this.failed.add(path);
      this.unpublishable.add(path);
      await this.cutPartial(path);
      return;
    }
    const bytes = this.ram.get(path);
    if (bytes) {
      // the bytes leave RAM for OPFS in the background: the close does not wait for the file system
      await this.saveInBackground(path, bytes);
      this.touch(path, bytes.size);
      return;
    }
    let size: number;
    try {
      size = await this.pool.using(path, () => {
        if (this.pool.isUnflushed(path)) this.pool.flush(path);
        return this.pool.size(path);
      });
      this.pool.close(path);
    } catch (e) {
      this.partial.add(path);
      this.failed.add(path);
      this.unpublishable.add(path);
      throw e;
    }
    this.touch(path, size);
  }

  /** cuts the bytes of a new file whose in-place save failed back to none, so that the file reads as it was made. A cut that fails is logged, and the file stays marked partial. The bytes in RAM are dropped: the cut is the file's content */
  private async cutPartial(path: string): Promise<void> {
    if (!this.partial.has(path)) return;
    this.ram.delete(path);
    try {
      await this.pool.using(path, () => {
        this.pool.truncate(path, 0);
        this.pool.flush(path);
      });
      this.pool.close(path);
      this.partial.delete(path);
      this.touch(path, 0);
    } catch (e) {
      this.cleanupFailed(path, e);
    }
  }

  /** An aborted save (commit false) discards its stage, so the file reads as before the save; a commit is refused until a write starts a save again.
   * A commit that fails to publish is refused the same way: its bytes may not be on disk, so they are not published again without a write. */
  async close(path: string, commit: boolean): Promise<void> {
    await this.settle(path);
    if (this.fresh.has(path)) return this.closeNew(path, commit);
    this.pool.close(path);
    if (!commit) {
      await this.discardStage(path);
      this.failed.add(path);
      this.unpublishable.add(path);
      await this.cutPartial(path);
      return;
    }
    if (this.unpublishable.has(path)) {
      // a refused write leaves a new file's bytes partial: they are cut back, as an abort does. A commit that failed keeps them, for the repair
      if (this.refusedSaves.has(path)) await this.cutPartial(path);
      throw new OpfsStreamError(`${path}: the save failed, so its stage is not published`);
    }
    const stage = this.staged.get(path);
    if (stage === undefined) return;
    let size: number;
    let renamed: boolean;
    try {
      // the stage is flushed only when bytes were written since its last flush (the guest's flush, op 3, is one): the rename must not publish bytes that are not on disk.
      // A stage the cap evicted was closed by the eviction, which commits it: it is reopened here for its size alone
      size = await this.pool.using(stage, () => {
        if (this.pool.isUnflushed(stage)) this.pool.flush(stage);
        return this.pool.size(stage);
      });
      this.pool.close(stage);
      renamed = await this.store.publish(stage, path);
    } catch (e) {
      this.failed.add(path);
      this.unpublishable.add(path);
      throw e;
    }
    this.touch(path, size);
    this.partial.delete(path);
    // a renamed stage is no longer at its path: there is nothing to remove
    if (renamed) this.dropStage(path);
    else await this.discardStage(path);
  }

  /** forgets the save of `path` and returns its stage: the caller removes the stage, or knows it is gone */
  private dropStage(path: string): string | undefined {
    this.refusedSaves.delete(path);
    const stage = this.staged.get(path);
    if (stage === undefined) return undefined;
    this.staged.delete(path);
    this.failed.delete(path);
    this.unpublishable.delete(path);
    return stage;
  }

  private async discardStage(path: string): Promise<void> {
    const stage = this.dropStage(path);
    if (stage === undefined) return;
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
        // the queued saves land first: a new file's bytes reach OPFS before it is cut back or closed
        await this.drainSaves();
        // a new file whose save never closed, or whose save failed, is cut back, as its stage would be discarded
        for (const path of this.fresh) this.partial.add(path);
        this.fresh.clear();
        for (const path of this.partial) await this.cutPartial(path);
        for (const path of this.staged.keys()) await this.discardStage(path);
        this.pool.closeAll();
      });
    }
  }

  /** writes the bytes of a new file in RAM that changed since the last sync to its handle, cuts the file to its size, and flushes it. A cut since the last sync first cuts the handle to the smallest size reached, so the bytes it removed do not come back under a later write. Call inside pool.using */
  private syncRam(path: string, bytes: RamFile): void {
    if (!bytes.changed) return;
    if (bytes.cut !== Infinity) this.pool.truncate(path, bytes.cut);
    if (bytes.hi > bytes.lo) this.pool.write(path, bytes.lo, bytes.bytes.subarray(bytes.lo, bytes.hi));
    this.pool.truncate(path, bytes.size);
    this.pool.flush(path);
    bytes.synced();
  }

  /** a new file that outgrows RAM_FILE_MAX: its bytes are synced to its handle, and its writes go to the handle from then on. Call inside pool.using */
  private spill(path: string): void {
    const bytes = this.ram.get(path);
    if (!bytes) return;
    this.syncRam(path, bytes);
    this.ram.delete(path);
  }

  /** queues the background save of a closed new file: its bytes reach OPFS, and its handle closes, while the guest goes on. A close waits only while the queue is full (PERSIST_MAX_BYTES, PERSIST_MAX_FILES); at most PERSIST_PARALLEL saves write at once.
   * A save that fails is kept in the file's state (saveFailed), and its RAM is released with it: the file is partial, so its cut (at the close, or at the session end) is what it reads as, and no RAM is held for a failed save */
  private async saveInBackground(path: string, bytes: RamFile): Promise<void> {
    // the RAM the save holds is its buffer's capacity (a grown buffer keeps its spare bytes), so the bound counts that; the same value is added and released
    const held = bytes.bytes.length;
    while (
      this.saving.size >= PERSIST_MAX_FILES ||
      (this.savingBytes > 0 && this.savingBytes + held > PERSIST_MAX_BYTES)
    )
      await Promise.race(this.saving.values());
    this.savingBytes += held;
    const save = (async () => {
      await this.acquireSlot();
      try {
        await this.pool.using(path, () => {
          this.syncRam(path, bytes);
          this.pool.close(path);
        });
      } catch (e) {
        this.saveFailed(path, e);
      } finally {
        if (this.ram.get(path) === bytes) this.ram.delete(path);
        this.releaseSlot();
        this.saving.delete(path);
        this.savingBytes -= held;
      }
    })();
    this.saving.set(path, save);
  }

  /** a background save that failed: the file is refused as a failed write is (its bytes may not be on disk), the page is told, and the file's partial bytes are cut back at its close or the session end */
  private saveFailed(path: string, e: unknown): void {
    this.markFailed(path);
    this.partial.add(path);
    try {
      this.onFault?.(`OPFS file I/O failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    } catch (reportError) {
      this.onCleanupFault?.(`storage fault report failed for ${path}: ${String(reportError)}`);
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.running < PERSIST_PARALLEL) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise<void>((go) => this.slotWaiters.push(go));
  }

  /** hands the slot to the next waiting save, or frees it */
  private releaseSlot(): void {
    const next = this.slotWaiters.shift();
    if (next) next();
    else this.running--;
  }

  /** waits for the background save of `path`, if one runs */
  private async settle(path: string): Promise<void> {
    await this.saving.get(path);
  }

  /** waits for the background saves at and under `path`, and syncs the new files there that are still open (their bytes in RAM reach OPFS). A sync that fails is a failed flush: the file is refused, and the failure is thrown to the caller */
  private async settleUnder(path: string): Promise<void> {
    const under = (p: string): boolean => p === path || p.startsWith(path + '/');
    await Promise.all([...this.saving].filter(([p]) => under(p)).map(([, save]) => save));
    for (const p of this.ram.keys()) {
      if (under(p) && this.fresh.has(p)) await this.flushRam(p);
    }
  }

  /** waits until no background save runs (a save that starts meanwhile is waited for too) */
  private async drainSaves(): Promise<void> {
    while (this.saving.size > 0) await Promise.all(this.saving.values());
  }

  private touch(path: string, size: number): void {
    const modified = Date.now();
    for (let id = 0; id < this.entries.length; id++) {
      const e = this.entries[id];
      if (e && e.path === path && e.size !== null) this.entries[id] = { ...e, size, modified };
    }
  }
}
