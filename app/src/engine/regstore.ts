// Issue #1383: HKCU registry records (ops 1..4) persist in /ss/state/hkcu.log via a synchronous Worker access handle.
// OPFS user files are mounted separately by metadata; native VFS profile mutations that still use ops 5..7 are never appended to hkcu.log.

import { isValidGuestPath } from './filedlg.ts';
import { ACQUIRE_TRIES, ACQUIRE_WAIT_MS, OpfsFs, whileHeld } from '../files/opfs.ts';
import { OpfsUserFiles, opfsStreamStore, type OpfsDirLike } from './opfs-stream.ts';
import {
  guestPathToOpfsParts,
  isFileOp,
  opfsPartsToGuestPath,
  parseRecord,
  PROFILE_OPFS_ROOT,
  PROFILE_STANDARD_DIRS,
  REG_OP,
  RegJournal,
  type RegRecord,
} from './reg-journal.ts';

export const REG_STATE_DIR: readonly string[] = ['ss', 'state'];
export const REG_STATE_FILE = 'hkcu.log';
/** The HKCU journal budget does not apply to OPFS user files. */
export const REG_STATE_LIMIT = 100 * 1024 * 1024;
const COMPACT_MIN = 4 * 1024 * 1024;

type Log = (level: 'info' | 'warn', text: string) => void;

interface SyncAccess {
  getSize(): number;
  read(buf: Uint8Array, o: { at: number }): number;
  write(buf: Uint8Array, o: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

/** A sync access handle can transfer fewer bytes than requested. Never advance the journal past a partial record. */
function transferAll(buf: Uint8Array, at: number, transfer: (part: Uint8Array, at: number) => number): void {
  for (let done = 0; done < buf.length;) {
    const n = transfer(buf.subarray(done), at + done);
    if (n <= 0) throw new Error('incomplete registry file transfer');
    done += n;
  }
}
interface StateWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
interface StateFile {
  readonly kind?: 'file';
  createSyncAccessHandle(): Promise<SyncAccess>;
  createWritable(): Promise<StateWritable>;
  getFile(): Promise<Pick<File, 'size' | 'lastModified'>>;
}
interface StateDir {
  readonly kind?: 'directory';
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<StateDir>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<StateFile>;
  removeEntry?(name: string, o?: { recursive?: boolean }): Promise<void>;
  entries?(): AsyncIterable<[string, StateDir | StateFile]>;
}

/** The HKCU records the engine replays before the guest runs. */
export interface SavedRecords {
  readonly length: number;
  copyTo(dst: Uint8Array, at: number): void;
}

export interface RegState {
  readonly userFiles: OpfsUserFiles;
  /** HKCU only; the OPFS tree is mounted separately. */
  readonly saved: SavedRecords;
  /** the HKCU registry records alone (the recent list is read from them); empty after releaseSaved() */
  readonly registry: Uint8Array;
  /** Release the HKCU replay image once the guest has copied it. */
  releaseSaved(): void;
  /** the bytes of /ss/state/hkcu.log now */
  readonly bytes: number;
  /** HKCU ops write synchronously unless queued behind compaction. Profile ops validate synchronously and queue an OPFS write. False means the change was refused; await flush() for queued I/O. A write that fails is not kept and is told to onFault (openRegState). */
  put(record: Uint8Array): boolean;
  /** waits for queued OPFS profile and HKCU mutations to settle */
  flush(): Promise<void>;
  /** drops the saved HKCU registry records without deleting user files in OPFS */
  discard(): void;
  close(): void;
}

/** acquires a sync access handle, retrying while an earlier Worker closes it on reload or concurrent access */
function acquireSyncHandle(f: StateFile): Promise<SyncAccess> {
  return whileHeld(() => f.createSyncAccessHandle());
}

/** acquires the sync access handle for /ss/state/hkcu.log, retrying while an earlier Worker closes it on reload */
async function acquire(f: StateFile, log: Log): Promise<{ h: SyncAccess; buf: Uint8Array }> {
  for (let tries = 0; ; tries++) {
    let h: SyncAccess;
    try {
      h = await f.createSyncAccessHandle();
    } catch (e) {
      if (tries >= ACQUIRE_TRIES) throw e;
      await new Promise((r) => setTimeout(r, ACQUIRE_WAIT_MS));
      continue;
    }
    try {
      const buf = new Uint8Array(h.getSize());
      transferAll(buf, 0, (part, at) => h.read(part, { at }));
      return { h, buf };
    } catch (e) {
      try {
        h.close();
      } catch {
        /* not open */
      }
      if (tries >= ACQUIRE_TRIES) throw e;
      log(
        'info',
        `the registry file's access handle could not be read (${String((e as Error)?.message ?? e).slice(0, 200)}): it is closed and asked again`,
      );
      await new Promise((r) => setTimeout(r, ACQUIRE_WAIT_MS));
    }
  }
}

async function mkdirp(root: StateDir, parts: readonly string[]): Promise<StateDir> {
  let cur = root;
  for (const part of parts) cur = await cur.getDirectoryHandle(part, { create: true });
  return cur;
}

async function findDir(root: StateDir, parts: readonly string[]): Promise<StateDir | null> {
  let cur = root;
  for (const part of parts) {
    try {
      cur = await cur.getDirectoryHandle(part, { create: false });
    } catch {
      return null;
    }
  }
  return cur;
}

/** Ensures /Users/user/{Desktop,Documents,Downloads,Music} exist in OPFS and returns /Users/user. */
async function ensureProfileDirs(root: StateDir): Promise<StateDir> {
  const userDir = await mkdirp(root, PROFILE_OPFS_ROOT);
  for (const name of PROFILE_STANDARD_DIRS) {
    await userDir.getDirectoryHandle(name, { create: true });
  }
  return userDir;
}

/** removes an entry that may be absent: a missing entry is not an error */
async function removeIfExists(dir: StateDir, name: string, o?: { recursive?: boolean }): Promise<void> {
  try {
    await dir.removeEntry?.(name, o);
  } catch (e) {
    if ((e as { name?: string })?.name !== 'NotFoundError') throw e;
  }
}

async function listEntries(dir: StateDir): Promise<[string, StateDir | StateFile][]> {
  const out: [string, StateDir | StateFile][] = [];
  for await (const item of dir.entries!()) out.push(item);
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

/** Walk the visible OPFS tree without opening access handles or reading file data. */
async function collectProfile(root: StateDir, files: OpfsUserFiles, log: Log): Promise<void> {
  const walk = async (dir: StateDir, parts: readonly string[]): Promise<void> => {
    if (!dir.entries) return;
    const entries = await listEntries(dir);
    const batchSize = 32;
    for (let i = 0; i < entries.length; i += batchSize) {
      const batch = await Promise.all(
        entries.slice(i, i + batchSize).map(async ([name, handle]) => {
          const next = [...parts, name];
          const path = next.join('/');
          const guestPath = opfsPartsToGuestPath(next);
          if (!guestPathToOpfsParts(guestPath)) return null;
          try {
            if (!isValidGuestPath(guestPath)) throw new Error('invalid guest path');
            if (handle.kind === 'directory')
              return { guestPath, path, size: null, modified: 0, next, dir: handle as StateDir };
            if (handle.kind === 'file') {
              const { size, lastModified } = await (handle as StateFile).getFile();
              return { guestPath, path, size, modified: lastModified, next, dir: null };
            }
          } catch (e) {
            log('warn', `OPFS mount skips /${path}: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
          }
          return null;
        }),
      );
      // Register in listing order so case-folded name collisions have a deterministic winner.
      for (const info of batch) {
        if (!info) continue;
        const { next, dir: subdir, ...entry } = info;
        try {
          files.register(entry);
          if (subdir) await walk(subdir, next);
        } catch (e) {
          log('warn', `OPFS mount skips /${entry.path}: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
        }
      }
    }
  };
  await walk(root, []);
}

/** replaces a file's whole content. A writable shows the new bytes only once it is closed (the browser writes them aside and commits them on close, as the asset store relies on), so an interrupted write leaves the file as it was. No temp file or move is needed */
async function writeWhole(f: StateFile, data: Uint8Array): Promise<void> {
  const w = await openWritable(f);
  try {
    await w.write(data);
  } catch (e) {
    await w.abort?.().catch(() => {});
    throw e;
  }
  await w.close();
}

/** a writable is refused while an access handle is open on the file (the previous Worker's, or the journal's): it is asked again, as acquireSyncHandle is */
function openWritable(f: StateFile): Promise<StateWritable> {
  return whileHeld(() => f.createWritable());
}

/** a failed write rejects here: the caller decides what it tells (put's queue reports it through onFault). The entries of OpfsUserFiles follow the change: a file or directory is mounted once it is made, and a removed tree is forgotten once it is gone */
async function applyProfileOp(
  root: StateDir,
  files: OpfsUserFiles,
  op: number,
  guestPath: string,
  parts: readonly string[],
  data: Uint8Array,
): Promise<void> {
  const path = files.pathFor(guestPath, parts);
  parts = path.split('/');
  if (op === REG_OP.dirMake) {
    await mkdirp(root, parts);
    files.register({ guestPath, path, size: null, modified: Date.now() });
  } else if (op === REG_OP.filePut) {
    const parent = await mkdirp(root, parts.slice(0, -1));
    // the file's background save (a new file's close) lands first, and its handle is released: a writable (the whole-file write, which commits on close) is refused while one is open
    await files.replaceWhole(path, async () =>
      writeWhole(await parent.getFileHandle(parts[parts.length - 1]!, { create: true }), data),
    );
    files.register({ guestPath, path, size: data.length, modified: Date.now() });
  } else if (op === REG_OP.fileDel) {
    const parent = await findDir(root, parts.slice(0, -1));
    await files.removeTree(guestPath, path, async () => {
      if (parent && typeof parent.removeEntry === 'function') {
        await removeIfExists(parent, parts[parts.length - 1]!, { recursive: true });
      }
    });
  }
}

/** opens the saved HKCU registry (/ss/state/hkcu.log) and real OPFS profile tree (/Users/user/...); throws when OPFS is unavailable.
 * `onFault` is told of each write that failed (WEB-07): the change is not kept, and the store goes on with the next change */
export async function openRegState(log: Log, onFault?: (message: string) => void): Promise<RegState> {
  const storage = (
    globalThis.navigator as unknown as { storage?: { getDirectory?: () => Promise<unknown> } } | undefined
  )?.storage;
  if (!storage?.getDirectory) {
    const msg = 'OPFS persistent storage is required for the registry store (/ss/state/hkcu.log)';
    log('warn', msg);
    throw new Error(msg);
  }
  let root: StateDir, stateFile: StateFile, journal: SyncAccess, buf: Uint8Array;
  try {
    root = (await storage.getDirectory()) as StateDir;
    const stateDir = await mkdirp(root, REG_STATE_DIR);
    stateFile = await stateDir.getFileHandle(REG_STATE_FILE, { create: true });
    ({ h: journal, buf } = await acquire(stateFile, log));
  } catch (e) {
    const msg = `OPFS persistent registry store failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    log('warn', msg);
    throw new Error(msg, { cause: e });
  }
  const size = buf.length;
  const j = new RegJournal();
  const loaded = j.load(buf);
  let bytes = size;
  let broken = false,
    warned = false;
  let compacting: Promise<void> | null = null;
  const pending: RegRecord[] = [];
  // The size of the compacted snapshot plus the appends reserved behind it.
  let compactedBytes = 0;
  let closed = false;
  /** a compaction failed before hkcu.log was written: the journal is kept as it was for the rest of the session, and no further attempt rewrites it */
  let compactOff = false;
  /** a write failed: told to onFault (the page records it); without one it is logged here. The store goes on with the next change */
  const fault = (message: string): void => {
    if (!onFault) {
      log('warn', message);
      return;
    }
    try {
      onFault(message);
    } catch {
      /* the report failed: the store goes on */
    }
  };

  const append = (r: RegRecord): string | null => {
    if (broken) return 'the registry file could not be written and takes no more changes this session';
    if (bytes + r.bytes.length > REG_STATE_LIMIT) return `the saved registry would be over ${REG_STATE_LIMIT} bytes`;
    try {
      transferAll(r.bytes, bytes, (part, at) => journal.write(part, { at }));
      journal.flush();
    } catch (e) {
      // WEB-07: the journal is cut back to the bytes it had. When that works the file is as it was and the next change is kept (a single full disk is not the end of the session);
      // a journal that cannot be cut back takes no more changes this session
      try {
        journal.truncate(bytes);
        journal.flush();
      } catch {
        broken = true;
      }
      const why = String((e as Error)?.message ?? e).slice(0, 200);
      fault(
        broken
          ? `the registry append failed and the file could not be restored, so it takes no more changes this session: ${why}`
          : `the registry append failed; the change is not kept and the file is as it was: ${why}`,
      );
      return 'the journal append or flush failed';
    }
    bytes += r.bytes.length;
    j.add(r);
    return null;
  };

  /** Issue A-08: the compacted journal is written over hkcu.log as a whole (writeWhole), so a failure before the write is closed leaves hkcu.log as it was. The journal's access handle is let go meanwhile (a writable is refused while a handle is open) and taken again after */
  const compact = async (img: Uint8Array): Promise<void> => {
    journal.close();
    try {
      await writeWhole(stateFile, img);
      bytes = img.length;
    } catch (e) {
      compactOff = true;
      fault(
        `compacting the registry failed, and the journal is kept as it was: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
      );
    }
    try {
      journal = await acquireSyncHandle(stateFile);
    } catch (e) {
      broken = true;
      fault(
        `the registry file could not be opened again after its compaction; it takes no more changes this session: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
      );
    }
  };
  /** starts the compaction unless one runs or failed */
  const startCompaction = (): Promise<void> | null => {
    if (compactOff || compacting !== null) return null;
    const img = j.image();
    compactedBytes = img.length;
    const run = compact(img).finally(() => {
      // Append to the committed snapshot, or to the original file if replacement failed.
      // Drain and clear the compaction flag in the same turn so no put can miss the drain.
      try {
        for (const r of pending) {
          const reason = append(r);
          if (reason) log('warn', `a queued registry change after compaction was not kept: ${reason}`);
        }
      } finally {
        pending.length = 0;
        compacting = null;
      }
    });
    compacting = run;
    return run;
  };
  if (loaded.dropped > 0 || loaded.skipped > 0 || (bytes > COMPACT_MIN && bytes > 2 * j.liveBytes)) {
    const run = startCompaction();
    if (run) await run;
  }

  // WEB-07: a cleanup that fails after its change was decided is the page's log only (no storage notice)
  const cleanupFault = (message: string): void => log('warn', message);
  const userStore = opfsStreamStore(async () => root as OpfsDirLike, cleanupFault);
  const userFiles = new OpfsUserFiles(
    userStore,
    new OpfsFs(root as unknown as FileSystemDirectoryHandle),
    onFault,
    cleanupFault,
  );
  try {
    await userStore.sweepStages();
  } catch (e) {
    log(
      'warn',
      `OPFS save stages of an earlier session were not removed: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
    );
  }
  try {
    await ensureProfileDirs(root);
    await collectProfile(root, userFiles, log);
  } catch (e) {
    log('warn', `OPFS profile directory setup failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  let registry = j.image();

  const refuse = (why: string): false => {
    if (!warned) {
      warned = true;
      log('warn', `a change of the registry is not kept: ${why}`);
    }
    return false;
  };
  return {
    userFiles,
    saved: {
      get length() {
        return registry.length;
      },
      copyTo(dst, at) {
        dst.set(registry, at);
      },
    },
    get registry() {
      return registry;
    },
    releaseSaved(): void {
      registry = new Uint8Array(0);
    },
    get bytes() {
      return bytes;
    },
    put(record: Uint8Array): boolean {
      if (closed) return refuse('the registry store is closed');
      const r = parseRecord(record, 0);
      if (r === null || r.end !== record.length) return refuse('the record is malformed');
      if (isFileOp(r.op)) {
        const parts = guestPathToOpfsParts(r.key);
        if (!parts) return refuse('file path is outside C:\\ or reserved');
        const payload = r.data.length > 0 ? r.data.slice() : new Uint8Array(0);
        void userFiles.mutate(async () => {
          try {
            await applyProfileOp(root, userFiles, r.op, r.key, parts, payload);
          } catch (e) {
            fault(
              `OPFS profile sync failed for /${parts.join('/')}: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
            );
          }
        });
        return true;
      }
      if (broken) return refuse('the registry file could not be written and takes no more changes this session');
      const len = r.bytes.length;
      if (bytes + len > REG_STATE_LIMIT && j.liveBytes + len <= REG_STATE_LIMIT) void startCompaction();
      if (compacting !== null) {
        if (compactedBytes + len > REG_STATE_LIMIT)
          return refuse(`the saved registry would be over ${REG_STATE_LIMIT} bytes`);
        pending.push(r);
        compactedBytes += len;
        return true;
      }
      const reason = append(r);
      if (reason) return refuse(reason);
      if (bytes > COMPACT_MIN && bytes > 2 * j.liveBytes) void startCompaction();
      return true;
    },
    async flush(): Promise<void> {
      await userFiles.flushMutations();
      await compacting;
    },
    discard(): void {
      try {
        journal.truncate(0);
        journal.flush();
        bytes = 0;
      } catch {
        /* nothing to drop */
      }
    },
    close(): void {
      closed = true;
      void userFiles.shutdown().catch((e: unknown) => fault(String(e)));
      const closeJournal = (): void => {
        try {
          journal.close();
        } catch {
          /* already closed */
        }
      };
      if (compacting) void compacting.then(closeJournal, closeJournal);
      else closeJournal();
    },
  };
}
