// Issue #1383: HKCU registry records (ops 1..4) persist in /ss/state/hkcu.log via a synchronous Worker access handle.
// User profile files & folders (ops 5..7, C:\Users\user\...) persist directly in OPFS under /Users/user/... so they are visible in Manage files and replayed into VFS on startup.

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
} from './reg-journal.ts';

export const REG_STATE_DIR: readonly string[] = ['ss', 'state'];
export const REG_STATE_FILE = 'hkcu.log';
/** the most bytes the saved records may take (Issue #1383: 100 MB) */
export const REG_STATE_LIMIT = 100 * 1024 * 1024;
const COMPACT_MIN = 4 * 1024 * 1024;
const ACQUIRE_TRIES = 50,
  ACQUIRE_WAIT_MS = 100;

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
interface StateFile {
  readonly kind?: 'file';
  createSyncAccessHandle(): Promise<SyncAccess>;
  getFile?(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; size: number }>;
}
interface StateDir {
  readonly kind?: 'directory';
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<StateDir>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<StateFile>;
  removeEntry?(name: string, o?: { recursive?: boolean }): Promise<void>;
  entries?(): AsyncIterable<[string, StateDir | StateFile]>;
}

export interface RegState {
  /** the records the engine replays before the guest runs (HKCU registry + real OPFS C:\ tree excluding /ss); empty after releaseSaved() */
  readonly saved: Uint8Array;
  /** Issue #1816: the start-up replay is over: the saved records are let go (the journal and the file are not touched: put, flush, discard and close work as before) */
  releaseSaved(): void;
  /** the bytes of /ss/state/hkcu.log now */
  readonly bytes: number;
  /** one change: HKCU ops (1..4) write synchronously to hkcu.log (false = not kept); C:\ file/dir ops (5..7) validate synchronously (false = malformed/outside C:\) and enqueue onto the OPFS write queue (await flush() for completion) */
  put(record: Uint8Array): boolean;
  /** waits for all queued OPFS profile file mutations to settle */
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
async function acquire(
  f: StateFile,
  log: (level: 'info' | 'warn', text: string) => void,
): Promise<{ h: SyncAccess; buf: Uint8Array }> {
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

/** Walks OPFS root `/` (skipping reserved `/ss` and `.ss-probe-*`) and synthesizes dirMake + filePut records for guest VFS replay on boot. */
async function collectProfileRecords(
  root: StateDir,
  budget: number,
  log: (level: 'info' | 'warn', text: string) => void,
): Promise<Uint8Array[]> {
  if (typeof root.entries !== 'function') return [];
  const out: Uint8Array[] = [];
  let used = 0;
  let budgetSkipped = 0;

  const noteBudgetSkip = (path: string): void => {
    budgetSkipped++;
    if (budgetSkipped <= 3) {
      log('warn', `OPFS replay budget (${budget} bytes) exceeded; skipping /${path}`);
    }
  };

  const walk = async (dir: StateDir, parts: readonly string[]): Promise<void> => {
    if (typeof dir.entries !== 'function') return;
    const list: [string, StateDir | StateFile][] = [];
    for await (const item of dir.entries()) list.push(item);
    list.sort((a, b) => a[0].localeCompare(b[0]));
    for (const [name, handle] of list) {
      if (parts.length === 0) {
        const lower = name.toLowerCase();
        if (lower === 'ss' || lower.startsWith('.ss-probe-')) continue;
      }
      const next = [...parts, name];
      const guestPath = opfsPartsToGuestPath(next);
      if (handle.kind === 'directory') {
        const rec = encodeRecord(REG_OP.dirMake, guestPath, '', 0, new Uint8Array(0));
        if (used + rec.length <= budget) {
          out.push(rec);
          used += rec.length;
        } else {
          noteBudgetSkip(next.join('/'));
        }
        await walk(handle as StateDir, next);
      } else if (handle.kind === 'file') {
        try {
          let bytes: Uint8Array | null = null;
          const fh = handle as StateFile;
          if (typeof fh.getFile === 'function') {
            const file = await fh.getFile();
            if (file.size > 0) {
              if (used + file.size + 512 <= budget) {
                bytes = new Uint8Array(await file.arrayBuffer());
              } else {
                noteBudgetSkip(next.join('/'));
              }
            }
          }
          if (bytes && bytes.length > 0) {
            const rec = encodeRecord(REG_OP.filePut, guestPath, '', 0, bytes);
            if (used + rec.length <= budget) {
              out.push(rec);
              used += rec.length;
            } else {
              noteBudgetSkip(next.join('/'));
            }
          }
        } catch (e) {
          log(
            'warn',
            `skipping OPFS profile file /${next.join('/')}: ${String((e as Error)?.message ?? e).slice(0, 160)}`,
          );
        }
      }
    }
  };

  await walk(root, []);
  if (budgetSkipped > 3) {
    log('warn', `OPFS replay budget (${budget} bytes) exceeded; skipped ${budgetSkipped} entries in total`);
  }
  return out;
}

async function applyProfileOp(
  root: StateDir,
  op: number,
  parts: readonly string[],
  data: Uint8Array,
  log: (level: 'info' | 'warn', text: string) => void,
): Promise<void> {
  try {
    if (op === REG_OP.dirMake) {
      await mkdirp(root, parts);
    } else if (op === REG_OP.filePut) {
      const parent = await mkdirp(root, parts.slice(0, -1));
      const fh = await parent.getFileHandle(parts[parts.length - 1]!, { create: true });
      const sh = await acquireSyncHandle(fh);
      try {
        const prevSize = sh.getSize();
        // Write full payload and flush BEFORE truncating trailing bytes so I/O or quota failure never tears the file.
        if (data.length > 0) sh.write(data, { at: 0 });
        sh.flush();
        if (data.length < prevSize) {
          sh.truncate(data.length);
          sh.flush();
        }
      } finally {
        sh.close();
      }
    } else if (op === REG_OP.fileDel) {
      const parent = await findDir(root, parts.slice(0, -1));
      if (parent && typeof parent.removeEntry === 'function') {
        try {
          await parent.removeEntry(parts[parts.length - 1]!, { recursive: true });
        } catch (e) {
          if ((e as { name?: string })?.name !== 'NotFoundError') throw e;
        }
      }
    }
  } catch (e) {
    log(
      'warn',
      `OPFS profile sync failed for /${parts.join('/')}: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
    );
  }
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** opens the saved HKCU registry (/ss/state/hkcu.log) and real OPFS profile tree (/Users/user/...); throws when OPFS is unavailable */
export async function openRegState(log: (level: 'info' | 'warn', text: string) => void): Promise<RegState> {
  const storage = (
    globalThis.navigator as unknown as { storage?: { getDirectory?: () => Promise<unknown> } } | undefined
  )?.storage;
  if (!storage?.getDirectory) {
    const msg = 'OPFS persistent storage is required for the registry store (/ss/state/hkcu.log)';
    log('warn', msg);
    throw new Error(msg);
  }
  let root: StateDir, h: SyncAccess, buf: Uint8Array;
  try {
    root = (await storage.getDirectory()) as StateDir;
    const stateDir = await mkdirp(root, REG_STATE_DIR);
    ({ h, buf } = await acquire(await stateDir.getFileHandle(REG_STATE_FILE, { create: true }), log));
  } catch (e) {
    const msg = `OPFS persistent registry store failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    log('warn', msg);
    throw new Error(msg, { cause: e });
  }
  const size = buf.length;
  const j = new RegJournal();
  const loaded = j.load(buf);
  let bytes = size;
  const rewrite = (): boolean => {
    const img = j.image();
    try {
      // Write compacted image at offset 0 BEFORE truncating, so QuotaExceededError or I/O failure never wipes hkcu.log to 0 bytes.
      transferAll(img, 0, (part, at) => h.write(part, { at }));
      h.flush();
      if (img.length < bytes) {
        h.truncate(img.length);
        h.flush();
      }
      bytes = img.length;
      return true;
    } catch (e) {
      log('warn', `compacting the registry failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      return false;
    }
  };
  if (loaded.dropped > 0 || loaded.skipped > 0 || (bytes > COMPACT_MIN && bytes > 2 * j.liveBytes)) rewrite();

  const regImg = j.image();
  let profileRecords: Uint8Array[] = [];
  try {
    await ensureProfileDirs(root);
    profileRecords = await collectProfileRecords(root, Math.max(0, REG_STATE_LIMIT - regImg.length), log);
  } catch (e) {
    log('warn', `OPFS profile directory setup failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  let saved = profileRecords.length > 0 ? concatBytes([regImg, ...profileRecords]) : regImg;

  let broken = false,
    warned = false;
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
      return saved;
    },
    releaseSaved(): void {
      saved = new Uint8Array(0);
    },
    get bytes() {
      return bytes;
    },
    put(record: Uint8Array): boolean {
      const r = parseRecord(record, 0);
      if (r === null || r.end !== record.length) return refuse('the record is malformed');
      if (isFileOp(r.op)) {
        const parts = guestPathToOpfsParts(r.key);
        if (!parts) return refuse('file path is outside C:\\ or reserved');
        const payload = r.data.length > 0 ? r.data.slice() : new Uint8Array(0);
        opfsQueue = opfsQueue.then(() => applyProfileOp(root, r.op, parts, payload, log));
        return true;
      }
      if (broken) return false;
      if (bytes + r.bytes.length > REG_STATE_LIMIT && j.liveBytes + r.bytes.length <= REG_STATE_LIMIT) rewrite();
      if (bytes + r.bytes.length > REG_STATE_LIMIT || j.liveBytes + r.bytes.length > REG_STATE_LIMIT)
        return refuse(`the saved registry would be over ${REG_STATE_LIMIT} bytes`);
      try {
        transferAll(r.bytes, bytes, (part, at) => h.write(part, { at }));
        h.flush();
      } catch {
        broken = true;
        try {
          h.truncate(bytes);
          h.flush();
        } catch {
          // Startup replays only complete records if the failed append cannot be rolled back.
        }
        return refuse('the journal append or flush failed');
      }
      bytes += r.bytes.length;
      j.add(r);
      if (bytes > COMPACT_MIN && bytes > 2 * j.liveBytes) rewrite();
      return true;
    },
    flush(): Promise<void> {
      return opfsQueue;
    },
    discard(): void {
      try {
        h.truncate(0);
        h.flush();
        bytes = 0;
      } catch {
        /* nothing to drop */
      }
    },
    close(): void {
      try {
        h.close();
      } catch {
        /* already closed */
      }
    },
  };
}
