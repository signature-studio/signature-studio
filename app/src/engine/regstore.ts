// Issue #1383: HKCU registry records (ops 1..4) persist in /ss/state/hkcu.log via a synchronous Worker access handle.
// User profile files & folders (ops 5..7, C:\Users\user\...) persist directly in OPFS under /Users/user/... so they are visible in Manage files and replayed into VFS on startup.

import { MAX_FILE_BYTES, MAX_TOTAL_BYTES } from './filedlg.ts';
import {
  encodeRecord,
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
/** the most bytes the HKCU registry records may take (Issue #1383: 100 MB); the OPFS user files have their own budget (filedlg.ts) */
export const REG_STATE_LIMIT = 100 * 1024 * 1024;
const COMPACT_MIN = 4 * 1024 * 1024;
const ACQUIRE_TRIES = 50,
  ACQUIRE_WAIT_MS = 100;
/** a saved OPFS file is read in parts of this size, through a scratch buffer (the engine's memory is shared, and a sync access handle takes no shared buffer) */
const SAVED_READ_CHUNK = 1024 * 1024;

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
  getFile?(): Promise<Pick<File, 'size' | 'arrayBuffer'>>;
}
interface StateDir {
  readonly kind?: 'directory';
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<StateDir>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<StateFile>;
  removeEntry?(name: string, o?: { recursive?: boolean }): Promise<void>;
  entries?(): AsyncIterable<[string, StateDir | StateFile]>;
}

/** the saved records the engine replays before the guest runs, in replay order. The guest asks for the length first and then has the records copied into its memory; an OPFS user file's bytes are read from its handle at that time */
export interface SavedRecords {
  readonly length: number;
  copyTo(dst: Uint8Array, at: number): void;
}

/** an OPFS user file: its record's header, then its bytes, which are read from the open handle when the guest copies them. The handle is held from start-up until releaseSaved(): the guest's import is synchronous and cannot await createSyncAccessHandle() at copy time, so one handle per replayed user file is open meanwhile */
interface SavedFile {
  readonly header: Uint8Array;
  readonly handle: SyncAccess;
  readonly size: number;
  /** the file's OPFS path, for the log */
  readonly path: string;
  /** the guest path of the folder that holds the file */
  readonly folder: string;
}
type SavedPart = { readonly bytes: Uint8Array } | SavedFile;

/** the saved records as parts: bytes that are kept (the HKCU image, the record headers) and the open handles of the OPFS user files whose bytes are read when the guest copies them */
class SavedImage implements SavedRecords {
  private parts: SavedPart[];
  private total: number;
  private readonly log: Log;
  constructor(parts: SavedPart[], log: Log) {
    this.parts = parts;
    this.log = log;
    this.total = parts.reduce((n, p) => n + ('handle' in p ? p.header.length + p.size : p.bytes.length), 0);
  }
  get length(): number {
    return this.total;
  }
  /** the length of each file is fixed by collectProfileParts (its handle's size, which no one else changes while the handle is held). A file whose bytes cannot all be read is not replayed: its record is replaced by one of the same length that re-makes its folder (the replay has made it already), so the replay goes on past it and nothing else is left out */
  copyTo(dst: Uint8Array, at: number): void {
    let scratch: Uint8Array | null = null;
    let skipped = 0;
    let p = at;
    for (const part of this.parts) {
      if (!('handle' in part)) {
        dst.set(part.bytes, p);
        p += part.bytes.length;
        continue;
      }
      scratch ??= new Uint8Array(SAVED_READ_CHUNK);
      const total = part.header.length + part.size;
      dst.set(part.header, p);
      let off = 0;
      while (off < part.size) {
        const n = Math.min(SAVED_READ_CHUNK, part.size - off);
        const got = readInto(part.handle, scratch, n, off);
        dst.set(scratch.subarray(0, got), p + part.header.length + off);
        off += got;
        if (got < n) break;
      }
      if (off < part.size) {
        skipped++;
        const standIn = folderStandIn(part.folder, total);
        dst.set(standIn, p);
        dst.fill(0, p + standIn.length, p + total);
        this.log(
          'warn',
          `OPFS replay skips /${part.path}: ${off} of ${part.size} bytes could not be read, so the file is not replayed`,
        );
      }
      p += total;
    }
    if (skipped > 0) this.log('warn', `OPFS replay copy failures: ${skipped}`);
  }
  /** the start-up replay is over: the handles are closed and the bytes let go */
  release(): void {
    for (const part of this.parts) {
      if (!('handle' in part)) continue;
      try {
        part.handle.close();
      } catch {
        /* already closed */
      }
    }
    this.parts = [];
    this.total = 0;
  }
}

/** the header of a record of `len` bytes that replays as the re-making of the folder `folder`: the replay makes that folder already, so the record changes nothing. Its payload (the rest of the record) is never read by the replay */
function folderStandIn(folder: string, len: number): Uint8Array {
  const hdr = encodeRecord(REG_OP.dirMake, folder, '', 0, new Uint8Array(0));
  new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength).setUint32(hdr.length - 4, len - hdr.length, true);
  return hdr;
}

/** reads file bytes [at, at + n) into buf[0..): the count read (short when the handle could not give them all) */
function readInto(h: SyncAccess, buf: Uint8Array, n: number, at: number): number {
  let got = 0;
  try {
    while (got < n) {
      const r = h.read(buf.subarray(got, n), { at: at + got });
      if (r <= 0) break;
      got += r;
    }
  } catch {
    /* the caller reports the short read */
  }
  return got;
}

/** true when the first and the last byte of a file of `size` bytes can be read: the check a file gets before it is kept. Its bytes are not read here */
function probeable(h: SyncAccess, size: number, probe: Uint8Array): boolean {
  if (size === 0) return true;
  return readInto(h, probe, 1, 0) === 1 && readInto(h, probe, 1, size - 1) === 1;
}

export interface RegState {
  /** the records the engine replays before the guest runs (HKCU registry + real OPFS C:\ tree excluding /ss); released by releaseSaved() */
  readonly saved: SavedRecords;
  /** the HKCU registry records alone (the recent list is read from them); empty after releaseSaved() */
  readonly registry: Uint8Array;
  /** Issue #1816: the start-up replay is over: the saved records are let go (the journal and the file are not touched: put, flush, discard and close work as before). OPFS writes wait for this, so that no write meets a handle the replay holds */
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
async function acquireSyncHandle(f: StateFile): Promise<SyncAccess> {
  for (let tries = 0; ; tries++) {
    try {
      return await f.createSyncAccessHandle();
    } catch (e) {
      if (tries >= ACQUIRE_TRIES) throw e;
      await new Promise((r) => setTimeout(r, ACQUIRE_WAIT_MS));
    }
  }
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

/** the header of a filePut record whose payload (size bytes) follows it in the saved records */
function fileHeader(guestPath: string, size: number): Uint8Array {
  const hdr = encodeRecord(REG_OP.filePut, guestPath, '', 0, new Uint8Array(0));
  new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength).setUint32(hdr.length - 4, size, true);
  return hdr;
}

/** Walks OPFS root `/` (skipping reserved `/ss` and `.ss-probe-*`) and synthesizes dirMake + filePut records for guest VFS replay on boot.
 * A file's length is its handle's size: its bytes are read when the guest copies them (SavedImage), so nothing is read twice at start-up. Every file is replayed, an empty one too; a file over MAX_FILE_BYTES, one that does not fit MAX_TOTAL_BYTES, or one that cannot be read is not, and each such entry is logged. */
async function collectProfileParts(root: StateDir, log: Log): Promise<SavedPart[]> {
  if (typeof root.entries !== 'function') return [];
  const out: SavedPart[] = [];
  let used = 0;
  let skipped = 0;
  const skip = (path: string, why: string): void => {
    skipped++;
    log('warn', `OPFS replay skips /${path}: ${why}`);
  };
  const probe = new Uint8Array(1);

  const walk = async (dir: StateDir, parts: readonly string[]): Promise<void> => {
    if (typeof dir.entries !== 'function') return;
    for (const [name, handle] of await listEntries(dir)) {
      if (parts.length === 0) {
        const lower = name.toLowerCase();
        if (lower === 'ss' || lower.startsWith('.ss-probe-')) continue;
      }
      const next = [...parts, name];
      const path = next.join('/');
      const guestPath = opfsPartsToGuestPath(next);
      if (handle.kind === 'directory') {
        const rec = encodeRecord(REG_OP.dirMake, guestPath, '', 0, new Uint8Array(0));
        if (used + rec.length <= MAX_TOTAL_BYTES) {
          out.push({ bytes: rec });
          used += rec.length;
        } else {
          skip(path, 'the replay budget is used up');
        }
        await walk(handle as StateDir, next);
      } else if (handle.kind === 'file') {
        const f = handle as StateFile;
        let sh: SyncAccess | null = null;
        try {
          // The guest import is synchronous. Only handles without the sync API (e.g. test mocks)
          // need to materialize their File payload before replay.
          const canSync = typeof f.createSyncAccessHandle === 'function';
          const file = canSync ? null : await f.getFile?.();
          if (canSync) sh = await acquireSyncHandle(f);
          if (!file && !sh) throw new Error('no OPFS file reader is available');
          const size = file ? file.size : sh!.getSize();
          const hdr = fileHeader(guestPath, size);
          if (size > MAX_FILE_BYTES) {
            skip(path, `${size} bytes, more than the ${MAX_FILE_BYTES} a replayed file may take`);
          } else if (used + hdr.length + size > MAX_TOTAL_BYTES) {
            skip(path, 'the replay budget is used up');
          } else if (sh && !probeable(sh, size, probe)) {
            skip(path, `${size} bytes, but the file cannot be read: it is not replayed`);
          } else {
            if (sh && size > 0) {
              out.push({ header: hdr, handle: sh, size, path, folder: opfsPartsToGuestPath(parts) });
              sh = null; // SavedImage owns it now.
            } else if (file && size > 0) {
              const data = new Uint8Array(await file.arrayBuffer());
              if (data.length !== size) throw new Error(`read ${data.length} bytes instead of ${size}`);
              out.push({ bytes: hdr }, { bytes: data });
            } else {
              out.push({ bytes: hdr });
            }
            used += hdr.length + size;
          }
        } catch (e) {
          skip(path, String((e as Error)?.message ?? e).slice(0, 160));
        } finally {
          sh?.close();
        }
      }
    }
  };

  try {
    await walk(root, []);
  } catch (e) {
    for (const part of out) {
      if ('handle' in part) {
        try {
          part.handle.close();
        } catch {
          /* already closed */
        }
      }
    }
    throw e;
  }
  if (skipped > 0) log('warn', `OPFS replay: ${skipped} entries were not replayed`);
  return out;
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
async function openWritable(f: StateFile): Promise<StateWritable> {
  for (let tries = 0; ; tries++) {
    try {
      return await f.createWritable();
    } catch (e) {
      if (tries >= ACQUIRE_TRIES) throw e;
      await new Promise((r) => setTimeout(r, ACQUIRE_WAIT_MS));
    }
  }
}

/** a failed write rejects here: the caller decides what it tells (put's queue reports it through onFault) */
async function applyProfileOp(root: StateDir, op: number, parts: readonly string[], data: Uint8Array): Promise<void> {
  if (op === REG_OP.dirMake) {
    await mkdirp(root, parts);
  } else if (op === REG_OP.filePut) {
    const parent = await mkdirp(root, parts.slice(0, -1));
    await writeWhole(await parent.getFileHandle(parts[parts.length - 1]!, { create: true }), data);
  } else if (op === REG_OP.fileDel) {
    const parent = await findDir(root, parts.slice(0, -1));
    if (parent && typeof parent.removeEntry === 'function') {
      await removeIfExists(parent, parts[parts.length - 1]!, { recursive: true });
    }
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

  const regImg = j.image();
  let profileParts: SavedPart[] = [];
  try {
    await ensureProfileDirs(root);
    profileParts = await collectProfileParts(root, log);
  } catch (e) {
    log('warn', `OPFS profile directory setup failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  const image = new SavedImage([{ bytes: regImg }, ...profileParts], log);
  let registry = regImg;
  let releaseGate!: () => void;
  const savedReleased = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  let opfsQueue: Promise<void> = Promise.resolve();
  const refuse = (why: string): false => {
    if (!warned) {
      warned = true;
      log('warn', `a change of the registry is not kept: ${why}`);
    }
    return false;
  };
  return {
    get saved() {
      return image;
    },
    get registry() {
      return registry;
    },
    releaseSaved(): void {
      image.release();
      registry = new Uint8Array(0);
      releaseGate();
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
        opfsQueue = opfsQueue
          .then(() => savedReleased)
          .then(() => applyProfileOp(root, r.op, parts, payload))
          .catch((e: unknown) =>
            fault(
              `OPFS profile sync failed for /${parts.join('/')}: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
            ),
          );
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
      await opfsQueue;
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
