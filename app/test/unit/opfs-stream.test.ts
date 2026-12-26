import { describe, expect, it, vi } from 'vitest';
import { ACQUIRE_WAIT_MS, FsError } from '../../src/files/opfs.ts';
import {
  MAX_OPEN_HANDLES,
  OpfsNameConflictError,
  OpfsStreamError,
  OpfsStreamPool,
  OpfsUserFiles,
  opfsStreamStore,
  type OpfsDirLike,
  type OpfsFileLike,
  type OpfsUserFileStore,
  type OpfsSyncHandle,
} from '../../src/engine/opfs-stream.ts';

const MIB = 1024 * 1024;
const BLOCK = 64 * 1024;

/** a file as sparse blocks: a write at a large offset costs its own blocks only, and a byte nobody wrote reads as 0 */
class SparseFile {
  readonly blocks = new Map<number, Uint8Array>();
  size = 0;
  put(at: number, part: Uint8Array): void {
    for (let i = 0; i < part.length;) {
      const pos = at + i;
      const b = Math.floor(pos / BLOCK);
      const within = pos - b * BLOCK;
      const block = this.blocks.get(b) ?? new Uint8Array(BLOCK);
      const n = Math.min(BLOCK - within, part.length - i);
      block.set(part.subarray(i, i + n), within);
      this.blocks.set(b, block);
      i += n;
    }
    this.size = Math.max(this.size, at + part.length);
  }
  get(at: number, buf: Uint8Array): number {
    const n = Math.max(0, Math.min(buf.length, this.size - at));
    for (let i = 0; i < n;) {
      const pos = at + i;
      const b = Math.floor(pos / BLOCK);
      const within = pos - b * BLOCK;
      const k = Math.min(BLOCK - within, n - i);
      const block = this.blocks.get(b);
      if (block) buf.set(block.subarray(within, within + k), i);
      else buf.fill(0, i, i + k);
      i += k;
    }
    return n;
  }
}

/** an OPFS store in memory: `opened` counts the handles made, `closed` the handles closed, `flushes` the flushes */
function memoryStore() {
  const files = new Map<string, SparseFile>();
  const handles = new Map<string, Handle[]>();
  const counts = { opened: 0, closed: 0, removed: 0, flushes: 0 };
  interface Handle extends OpfsSyncHandle {
    closed: boolean;
    fail: { write?: Error; flush?: Error; close?: Error };
  }
  const handleFor = (path: string, f: SparseFile): Handle => {
    counts.opened++;
    const h: Handle = {
      closed: false,
      fail: {},
      getSize: () => f.size,
      read(buf, o) {
        return f.get(o.at, buf);
      },
      write(buf, o) {
        if (h.fail.write) throw h.fail.write;
        f.put(o.at, buf);
        return buf.length;
      },
      truncate(size) {
        f.size = size;
      },
      flush() {
        counts.flushes++;
        if (h.fail.flush) throw h.fail.flush;
      },
      close() {
        if (h.fail.close) throw h.fail.close;
        if (!h.closed) counts.closed++;
        h.closed = true;
      },
    };
    const list = handles.get(path) ?? [];
    list.push(h);
    handles.set(path, list);
    return h;
  };
  let stageNumber = 0;
  const store: OpfsUserFileStore = {
    async create(path) {
      if (files.has(path)) throw new OpfsNameConflictError(`OPFS destination already exists: ${path}`);
      files.set(path, new SparseFile());
      return handleFor(path, files.get(path)!);
    },
    async open(path, create) {
      let f = files.get(path);
      if (!f) {
        if (!create) throw new DOMException(`${path} is missing`, 'NotFoundError');
        f = new SparseFile();
        files.set(path, f);
      }
      return handleFor(path, f);
    },
    async remove(path) {
      counts.removed++;
      files.delete(path);
    },
    async stage(path, empty) {
      const key = `stage/${++stageNumber}`;
      const stage = new SparseFile();
      if (!empty) {
        const source = files.get(path)!;
        for (const [offset, block] of source.blocks) stage.blocks.set(offset, block.slice());
        stage.size = source.size;
      }
      files.set(key, stage);
      return key;
    },
    async publish(stage, path) {
      files.set(path, files.get(stage)!);
      return false;
    },
    async replace(src, dst) {
      const file = files.get(src);
      if (!file || !files.has(dst)) return false;
      files.set(dst, file);
      files.delete(src);
      return true;
    },
    forget() {},
  };
  return { store, files, handles, counts };
}

describe('OpfsStreamPool: streaming reads and writes', () => {
  it('reads and writes past 256 MiB without a copy of the file, by offset', async () => {
    const { store, files } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('Users/user/Documents/big.flp', true);
    const at = 300 * MIB + 17;
    const part = Uint8Array.from({ length: 4096 }, (_, i) => (i * 13) & 0xff);
    pool.write('Users/user/Documents/big.flp', at, part);
    expect(pool.size('Users/user/Documents/big.flp')).toBe(at + part.length);
    const back = new Uint8Array(part.length);
    expect(pool.read('Users/user/Documents/big.flp', at, back)).toBe(part.length);
    expect(back).toEqual(part);
    // only the blocks that were written exist: the file is not held in memory in full
    expect(files.get('Users/user/Documents/big.flp')?.blocks.size).toBeLessThanOrEqual(2);
  });

  it('a read at the end of the file returns the bytes that are there', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('a.wav', true);
    pool.write('a.wav', 0, new Uint8Array([1, 2, 3]));
    const buf = new Uint8Array(8);
    expect(pool.read('a.wav', 1, buf)).toBe(2);
    expect(Array.from(buf.subarray(0, 2))).toEqual([2, 3]);
  });

  it('truncate changes the size and flush and size are answered by the open handle', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('t.bin', true);
    pool.write('t.bin', 0, new Uint8Array(100));
    pool.truncate('t.bin', 10);
    pool.flush('t.bin');
    expect(pool.size('t.bin')).toBe(10);
  });

  it('a write that makes no progress is an error, not a silent short write', async () => {
    const { store, handles } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('stall.bin', true);
    const h = handles.get('stall.bin')![0]!;
    h.write = () => 0;
    expect(() => pool.write('stall.bin', 0, new Uint8Array(4))).toThrow(OpfsStreamError);
  });
});

describe('OpfsStreamPool: handles', () => {
  it('a sync call on a file that is not open throws, and opens nothing behind the caller', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    expect(() => pool.size('nope.wav')).toThrow(OpfsStreamError);
    expect(counts.opened).toBe(0);
  });

  it('an open handle is reused: a second open makes no handle', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('a.wav', true);
    await pool.open('a.wav');
    await pool.open('a.wav');
    expect(counts.opened).toBe(1);
    expect(pool.openCount).toBe(1);
  });

  it('below the cap an open closes no file: every file the guest has open stays open', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('a.wav', true);
    await pool.open('b.wav', true);
    await pool.open('c.wav', true);
    expect(pool.openCount).toBe(3);
    expect(counts.closed).toBe(0);
    expect(pool.isOpen('a.wav')).toBe(true);
    expect(pool.size('a.wav')).toBe(0);
  });

  it('600 files, past the 512 of the volume: the cap closes idle files and each one reopens with its bytes', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store);
    const names = Array.from({ length: 600 }, (_, i) => `Users/user/Downloads/sample-${i}.wav`);
    for (const [i, name] of names.entries()) {
      await pool.open(name, true);
      pool.write(name, 0, Uint8Array.of(i & 0xff, (i >> 8) & 0xff));
    }
    expect(pool.openCount).toBe(MAX_OPEN_HANDLES);
    for (const [i, name] of names.entries()) {
      await pool.open(name);
      const buf = new Uint8Array(2);
      expect(pool.read(name, 0, buf)).toBe(2);
      expect(Array.from(buf)).toEqual([i & 0xff, (i >> 8) & 0xff]);
    }
    expect(pool.openCount).toBe(MAX_OPEN_HANDLES);
  });

  it('a concurrent open of one file makes one handle', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await Promise.all([pool.open('c.wav', true), pool.open('c.wav', true)]);
    expect(counts.opened).toBe(1);
  });

  it('bounds the cache even when different open requests finish together', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store, 2);
    await Promise.all(['a.wav', 'b.wav', 'c.wav', 'd.wav'].map((path) => pool.open(path, true)));
    expect(pool.openCount).toBe(2);
    expect(pool.isOpen('d.wav')).toBe(true);
    expect(counts.closed).toBe(2);
    await pool.open('a.wav');
    expect(pool.size('a.wav')).toBe(0);
    expect(pool.isOpen('c.wav')).toBe(false);
    expect(counts.opened).toBe(5);
  });

  it('a failed open is thrown and nothing is left open', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await expect(pool.open('missing.wav')).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(pool.openCount).toBe(0);
  });
});

describe('OpfsStreamPool: the cap on open handles (LRU; a pinned file is never closed by the cap)', () => {
  it('the cap closes the least recently used idle handle, and a use makes a handle the most recent', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store, 2);
    await pool.open('a.wav', true);
    await pool.open('b.wav', true);
    expect(pool.size('a.wav')).toBe(0);
    await pool.open('c.wav', true);
    expect(counts.closed).toBe(1);
    expect(pool.isOpen('b.wav')).toBe(false);
    expect(pool.isOpen('a.wav')).toBe(true);
    expect(pool.isOpen('c.wav')).toBe(true);
    expect(pool.openCount).toBe(2);
  });

  it('a pinned handle is never closed by the cap, even when it is the least recently used', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store, 2);
    await pool.open('a.wav', true);
    pool.pin('a.wav');
    await pool.open('b.wav', true);
    await pool.open('c.wav', true);
    expect(pool.isOpen('a.wav')).toBe(true);
    expect(pool.isOpen('b.wav')).toBe(false);
    expect(pool.isOpen('c.wav')).toBe(true);
  });

  it('pinned files past the cap refuse no file: every pinned file stays open', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store, 1);
    for (const name of ['a.wav', 'b.wav', 'c.wav']) {
      await pool.open(name, true);
      pool.pin(name);
    }
    expect(pool.openCount).toBe(3);
  });

  it('an unpinned file is closed by the cap again, and reopens with its bytes', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store, 1);
    await pool.open('a.wav', true);
    pool.write('a.wav', 0, Uint8Array.of(7));
    pool.pin('a.wav');
    pool.unpin('a.wav');
    await pool.open('b.wav', true);
    expect(pool.isOpen('a.wav')).toBe(false);
    await pool.open('a.wav');
    const buf = new Uint8Array(1);
    expect(pool.read('a.wav', 0, buf)).toBe(1);
    expect(buf[0]).toBe(7);
    expect(counts.opened).toBe(3);
  });

  it('pins nest: the file stays pinned until every pin is released', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store, 1);
    await pool.open('a.wav', true);
    pool.pin('a.wav');
    pool.pin('a.wav');
    pool.unpin('a.wav');
    await pool.open('b.wav', true);
    expect(pool.isOpen('a.wav')).toBe(true);
    pool.unpin('a.wav');
    await pool.open('c.wav', true);
    expect(pool.isOpen('a.wav')).toBe(false);
  });

  it('a pin of a file that is not open throws', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store, 1);
    expect(() => pool.pin('nope.wav')).toThrow(OpfsStreamError);
  });

  it('a failing close of an evicted file is reported to the fault hook, not thrown to the open that evicted it; the file leaves the pool', async () => {
    const { store, handles } = memoryStore();
    const faults: string[] = [];
    const pool = new OpfsStreamPool(store, 1, (m) => faults.push(m));
    await pool.open('a.flp', true);
    pool.write('a.flp', 0, new Uint8Array(4));
    handles.get('a.flp')![0]!.fail.close = new DOMException('commit failed', 'QuotaExceededError');
    await expect(pool.open('b.flp', true)).resolves.toBeUndefined();
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatch(/closing a\.flp failed: commit failed/);
    expect(pool.isOpen('a.flp')).toBe(false);
    expect(pool.isOpen('b.flp')).toBe(true);
  });

  it('a victim whose commit fails does not fail a read of an unrelated open file: the fault is reported once', async () => {
    const { store, handles } = memoryStore();
    const faults: string[] = [];
    const pool = new OpfsStreamPool(store, 2, (m) => faults.push(m));
    await pool.open('victim.flp', true);
    await pool.open('keep.flp', true);
    pool.write('keep.flp', 0, Uint8Array.from([7, 8, 9]));
    handles.get('victim.flp')![0]!.fail.close = new DOMException('commit failed', 'QuotaExceededError');
    await pool.open('new.flp', true);
    const buf = new Uint8Array(3);
    expect(pool.read('keep.flp', 0, buf)).toBe(3);
    expect(Array.from(buf)).toEqual([7, 8, 9]);
    expect(faults).toHaveLength(1);
    expect(pool.isOpen('victim.flp')).toBe(false);
  });
});

describe('OpfsStreamPool: errors (S2c: a write error is reported, not swallowed)', () => {
  it('a write that the file system refuses is thrown to the caller', async () => {
    const { store, handles } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('full.flp', true);
    handles.get('full.flp')![0]!.fail.write = new DOMException('the disk is full', 'QuotaExceededError');
    expect(() => pool.write('full.flp', 0, new Uint8Array(8))).toThrow(/disk is full/);
    expect(pool.isOpen('full.flp')).toBe(true);
  });

  it('a failing close is thrown to the caller that closed the file, and the handle leaves the pool', async () => {
    const { store, handles } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('a.flp', true);
    handles.get('a.flp')![0]!.fail.close = new DOMException('commit failed', 'QuotaExceededError');
    expect(() => pool.close('a.flp')).toThrow(/closing a\.flp failed: commit failed/);
    expect(pool.isOpen('a.flp')).toBe(false);
    expect(pool.openCount).toBe(0);
  });

  it('an open of another file does not report the close failure of a file it did not touch', async () => {
    const { store, handles } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('a.flp', true);
    handles.get('a.flp')![0]!.fail.close = new DOMException('commit failed', 'QuotaExceededError');
    pool.write('a.flp', 0, new Uint8Array(4));
    await expect(pool.open('b.flp', true)).resolves.toBeUndefined();
    expect(pool.isOpen('a.flp')).toBe(true);
    expect(pool.size('a.flp')).toBe(4);
  });

  it('remove closes the handle first and then removes the file', async () => {
    const { store, counts, files } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('gone.wav', true);
    await pool.remove('gone.wav');
    expect(pool.isOpen('gone.wav')).toBe(false);
    expect(counts.removed).toBe(1);
    expect(files.has('gone.wav')).toBe(false);
  });

  it('remove waits for an open in flight for the path, so no handle is left on the removed file', async () => {
    const { store, counts, files } = memoryStore();
    const pool = new OpfsStreamPool(store);
    const opening = pool.open('late.wav', true);
    await pool.remove('late.wav');
    await opening;
    expect(pool.isOpen('late.wav')).toBe(false);
    expect(counts.removed).toBe(1);
    expect(files.has('late.wav')).toBe(false);
  });

  it('a close during an open in flight drops that handle when it lands: the open fails and no handle is left', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    const opening = pool.open('shut.wav', true);
    pool.close('shut.wav');
    await expect(opening).rejects.toBeInstanceOf(OpfsStreamError);
    expect(pool.isOpen('shut.wav')).toBe(false);
    expect(pool.openCount).toBe(0);
    expect(counts.closed).toBe(1);
  });

  it('an open that follows a close during an open waits for the dropped one and gets a fresh handle', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    const dropped = pool.open('again.wav', true);
    pool.close('again.wav');
    const fresh = pool.open('again.wav', true);
    await expect(dropped).rejects.toBeInstanceOf(OpfsStreamError);
    await fresh;
    expect(pool.isOpen('again.wav')).toBe(true);
    expect(counts.opened).toBe(2);
    expect(counts.closed).toBe(1);
  });

  it('an I/O call that waits for an open a close drops opens the file again and gets its bytes: the close meant that handle, not the file', async () => {
    const { store, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('kept.wav', true);
    pool.write('kept.wav', 0, Uint8Array.from([1, 2, 3]));
    pool.close('kept.wav');
    const back = new Uint8Array(3);
    const read = pool.using('kept.wav', () => pool.read('kept.wav', 0, back));
    pool.close('kept.wav');
    await expect(read).resolves.toBe(3);
    expect(back).toEqual(Uint8Array.from([1, 2, 3]));
    expect(pool.isOpen('kept.wav')).toBe(true);
    expect(counts.opened).toBe(3);
    expect(counts.closed).toBe(2);
  });

  it('an I/O call on a file whose open a close drops again and again is refused, and no handle is left', async () => {
    const { store } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('busy.wav', true);
    pool.close('busy.wav');
    let opens = 0;
    const realOpen = store.open.bind(store);
    store.open = async (path, create) => {
      opens++;
      const handle = await realOpen(path, create);
      pool.close(path);
      return handle;
    };
    await expect(pool.using('busy.wav', () => 1)).rejects.toBeInstanceOf(OpfsStreamError);
    expect(opens).toBe(3);
    expect(pool.isOpen('busy.wav')).toBe(false);
  });

  it('the store removes the named entry with removeEntry(name) alone, with no options argument', async () => {
    const calls: unknown[][] = [];
    const file = { createSyncAccessHandle: async () => ({}) as OpfsSyncHandle };
    const dir: OpfsDirLike = {
      getDirectoryHandle: async () => dir,
      getFileHandle: async () => file,
      removeEntry: async (...args: unknown[]) => {
        calls.push(args);
      },
    };
    const store = opfsStreamStore(async () => dir);
    await store.remove('Users/user/Documents/a.flp');
    expect(calls).toEqual([['a.flp']]);
  });

  it('closeAll closes every handle and throws the first failure after the rest are closed', async () => {
    const { store, handles, counts } = memoryStore();
    const pool = new OpfsStreamPool(store);
    await pool.open('x.wav', true);
    await pool.open('y.wav', true);
    handles.get('x.wav')![0]!.fail.close = new Error('x failed');
    expect(() => pool.closeAll()).toThrow(/closing x\.wav failed: x failed/);
    expect(pool.openCount).toBe(0);
    expect(counts.closed).toBe(1);
  });

  it('a handle the previous Worker still holds is asked for again after a reload, and the open succeeds', async () => {
    let attempts = 0;
    const handle = {} as OpfsSyncHandle;
    const file = {
      createSyncAccessHandle: async () => {
        if (++attempts <= 2) throw new DOMException('held', 'NoModificationAllowedError');
        return handle;
      },
    };
    const dir: OpfsDirLike = {
      getDirectoryHandle: async () => dir,
      getFileHandle: async () => file,
      removeEntry: async () => {},
    };
    const pool = new OpfsStreamPool(opfsStreamStore(async () => dir));
    await pool.open('Users/user/Documents/a.flp');
    expect(pool.isOpen('Users/user/Documents/a.flp')).toBe(true);
    expect(attempts).toBe(3);
  });

  it('a file already removed outside the engine is removed without an error, and its entry is forgotten', async () => {
    const dir: OpfsDirLike = {
      getDirectoryHandle: async () => dir,
      getFileHandle: async () => ({ createSyncAccessHandle: async () => ({}) as OpfsSyncHandle }),
      removeEntry: async () => {
        throw new DOMException('a.flp is missing', 'NotFoundError');
      },
    };
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => dir),
      { exists: async () => false, move: async () => '' },
    );
    const guestPath = 'C:\\Users\\user\\Documents\\a.flp';
    const id = files.register({ guestPath, path: 'Users/user/Documents/a.flp', size: 3, modified: 0 });
    await expect(files.remove(id)).resolves.toBeUndefined();
    expect(files.entry(id)).toBeUndefined();
    expect(files.byGuestPath(guestPath)).toBeUndefined();
  });

  it('a move of a file already removed outside the engine is refused without a storage fault, and its entry is forgotten', async () => {
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => ({}) as OpfsDirLike),
      {
        exists: async () => false,
        move: async () => {
          throw new FsError('missing', 'a.flp does not exist.');
        },
      },
    );
    const oldGuest = 'C:\\Users\\user\\Documents\\a.flp';
    const id = files.register({ guestPath: oldGuest, path: 'Users/user/Documents/a.flp', size: 3, modified: 0 });
    const moved = await files.move(files.entry(id)!, 'C:\\Users\\user\\Documents\\b.flp', 'Users/user/Documents/b.flp');
    expect(moved).toBe(false);
    expect(files.byGuestPath(oldGuest)).toBeUndefined();
    expect(files.entry(id)).toBeUndefined();
  });

  it('a move onto a file that is in OPFS but not mounted is refused, and nothing is moved or forgotten', async () => {
    const moves: string[] = [];
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => ({}) as OpfsDirLike),
      {
        exists: async (path: string) => path === '/Users/user/Documents/b.flp',
        move: async (src: string) => {
          moves.push(src);
          return '';
        },
      },
    );
    const oldGuest = 'C:\\Users\\user\\Documents\\a.flp';
    const id = files.register({ guestPath: oldGuest, path: 'Users/user/Documents/a.flp', size: 3, modified: 0 });
    await expect(
      files.move(files.entry(id)!, 'C:\\Users\\user\\Documents\\b.flp', 'Users/user/Documents/b.flp'),
    ).rejects.toThrow(OpfsStreamError);
    expect(moves).toEqual([]);
    expect(files.byGuestPath(oldGuest)?.path).toBe('Users/user/Documents/a.flp');
  });

  it.each([true, false])('replaces a file atomically, keeping its ID (store success: %s)', async (succeeds) => {
    const mem = memoryStore();
    if (!succeeds) mem.store.replace = async () => false;
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const dstPath = 'Users/user/config.json';
    const srcPath = 'Users/user/config.tmp';
    const dst = files.register({ guestPath: 'C:\\Users\\user\\config.json', path: dstPath, size: 0, modified: 1 });
    const src = files.register({ guestPath: 'C:\\Users\\user\\config.tmp', path: srcPath, size: 2, modified: 2 });
    await files.pool.open(dstPath, true);
    await files.pool.open(srcPath, true);
    files.pool.write(srcPath, 0, Uint8Array.of(123, 125));

    expect(await files.mutate(() => files.replace(dst, src))).toBe(succeeds);
    expect(mem.handles.get(dstPath)?.[0]?.closed).toBe(true);
    expect(mem.handles.get(srcPath)?.[0]?.closed).toBe(true);
    expect(files.entry(dst)?.path).toBe(dstPath);
    expect(files.entry(dst)?.size).toBe(succeeds ? 2 : 0);
    expect(mem.files.get(dstPath)?.size).toBe(succeeds ? 2 : 0);
    expect(Boolean(files.entry(src))).toBe(!succeeds);
    expect(mem.files.has(srcPath)).toBe(!succeeds);
  });

  it('does not truncate an existing Save target on a browser-picker Save', async () => {
    const mem = memoryStore();
    const path = 'Users/user/Downloads/Song.flp';
    const guestPath = 'C:\\Users\\user\\Downloads\\Song.flp';
    const original = await mem.store.open(path, true);
    original.write(Uint8Array.of(17, 19), { at: 0 });
    original.close();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    files.reserveSave(guestPath, path);
    const entry = { guestPath, path, size: 0, modified: 0 };
    await expect(files.create(entry)).rejects.toThrow('already exists');
    await expect(files.create(entry)).rejects.toThrow('already exists');
    expect(files.byGuestPath(guestPath)).toBeUndefined();
    const check = await mem.store.open(path, false);
    const bytes = new Uint8Array(2);
    expect(check.read(bytes, { at: 0 })).toBe(2);
    expect(bytes).toEqual(Uint8Array.of(17, 19));
    check.close();
  });

  it('a create whose handle is refused leaves no file behind: the name is free again, and the next create makes the file', async () => {
    const mem = memoryStore();
    let refuse = true;
    const files = new OpfsUserFiles(
      {
        ...mem.store,
        // the store refuses the handle of the file it could not open (another Worker holds it), and makes no file
        create: async (path) => {
          if (refuse) throw new DOMException('held', 'NoModificationAllowedError');
          return mem.store.create(path);
        },
      },
      { exists: async (path) => mem.files.has(path.slice(1)), move: async () => '' },
    );
    const entry = {
      guestPath: 'C:\\Users\\user\\Documents\\a.flp',
      path: 'Users/user/Documents/a.flp',
      size: 0,
      modified: 0,
    };
    await expect(files.create(entry)).rejects.toThrow('held');
    expect(mem.files.has(entry.path)).toBe(false);
    expect(files.byGuestPath(entry.guestPath)).toBeUndefined();
    refuse = false;
    const id = await files.create(entry);
    expect(files.entry(id)).toEqual(entry);
    expect(mem.files.has(entry.path)).toBe(true);
  });

  it('a create of a name that a mounted file takes is refused, and the mounted entry stays as it was', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const entry = {
      guestPath: 'C:\\Users\\user\\Documents\\a.flp',
      path: 'Users/user/Documents/a.flp',
      size: 0,
      modified: 0,
    };
    const id = await files.create(entry);
    const mounted = files.entry(id);
    await expect(files.create({ ...entry, modified: 9 })).rejects.toThrow('already exists');
    expect(files.byGuestPath(entry.guestPath)).toEqual(mounted);
    expect(files.entry(id)).toEqual(mounted);
  });

  it('a create over a file that is in OPFS but not mounted is refused, and the entry it had keeps its bytes and time', async () => {
    const mem = memoryStore();
    const mounted = {
      guestPath: 'C:\\Users\\user\\Documents\\b.flp',
      path: 'Users/user/Documents/b.flp',
      size: 5,
      modified: 7,
    };
    const original = await mem.store.open(mounted.path, true);
    original.write(Uint8Array.of(1, 2, 3, 4, 5), { at: 0 });
    original.close();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const id = files.register(mounted);
    await expect(files.create({ ...mounted, size: 0, modified: 9 })).rejects.toThrow('already exists');
    expect(files.byGuestPath(mounted.guestPath)).toEqual(mounted);
    expect(files.entry(id)).toEqual(mounted);
    expect(mem.files.get(mounted.path)!.size).toBe(5);
  });

  it('a create persists only under the user profile or at a path reserved for a save; the other creates stay in the volume, also under a mounted OPFS directory (C:\\Projects)', () => {
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => ({}) as OpfsDirLike),
      {
        exists: async () => false,
        move: async () => '',
      },
    );
    files.register({ guestPath: 'C:\\Projects', path: 'Projects', size: null, modified: 0 });
    expect(files.canCreate('C:\\Users\\user\\Documents\\a.flp')).toBe(true);
    expect(files.canCreate('C:\\Projects\\a.flp')).toBe(false);
    expect(files.canCreate('C:\\Windows\\Temp\\a.tmp')).toBe(false);
    expect(files.canCreate('C:\\Scratch\\a.tmp')).toBe(false);
    files.reserveSave('C:\\Projects\\b.flp', 'Projects/b.flp');
    expect(files.canCreate('C:\\Projects\\b.flp')).toBe(true);
  });
});

describe('OpfsUserFiles: the IDs at the import boundary are 1-based (0 is no file)', () => {
  it('the first registered file is ID 1, ID 0 finds no file, and a registered ID reads its own file', () => {
    const { store } = memoryStore();
    const files = new OpfsUserFiles(store, { exists: async () => false, move: async () => '' });
    const a = files.register({ guestPath: 'C:\\Users\\user\\a.wav', path: 'Users/user/a.wav', size: 1, modified: 1 });
    const b = files.register({ guestPath: 'C:\\Users\\user\\b.wav', path: 'Users/user/b.wav', size: 2, modified: 1 });
    expect([a, b]).toEqual([1, 2]);
    expect(files.entry(0)).toBeUndefined();
    expect(files.entry(1)?.path).toBe('Users/user/a.wav');
    expect(files.entry(2)?.path).toBe('Users/user/b.wav');
    expect(files.entry(3)).toBeUndefined();
  });
});

describe('OpfsUserFiles: staged saves', () => {
  it('updates the committed size and time only after the staged bytes are published', async () => {
    const { store, files: disk } = memoryStore();
    const files = new OpfsUserFiles(store, { exists: async () => false, move: async () => '' });
    const guestPath = 'C:\\Users\\user\\Documents\\a.flp';
    const path = 'Users/user/Documents/a.flp';
    const id = await files.create({ guestPath, path, size: 0, modified: 0 });
    expect(files.entry(id)).toMatchObject({ size: 0 });

    const stage = await files.mutate(() => files.stage(path, false));
    expect(stage).toBe(path); // a new file's first save is written in place
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, Uint8Array.of(1, 2, 3), true)).toBe(true);
    expect(files.pool.size(stage)).toBe(3);

    files.pool.truncate(stage, 1);
    expect(files.pool.size(stage)).toBe(1);

    expect(files.transfer(stage, 5, Uint8Array.of(9, 9), true)).toBe(true);
    expect(files.pool.size(stage)).toBe(7);
    expect(files.entry(id)).toMatchObject({ size: 0, modified: 0 });

    await files.close(path, true);
    expect(disk.get(path)!.size).toBe(7);
    expect(files.pool.isOpen(stage)).toBe(false);
    expect(files.entry(id)).toMatchObject({ guestPath, size: 7 });
    expect(files.entry(id)!.modified).toBeGreaterThan(0);
  });

  it('a close flushes a stage only for the bytes written since the guest last flushed it', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Documents/f.flp';
    await files.create({ guestPath: 'C:\\Users\\user\\Documents\\f.flp', path, size: 0, modified: 0 });
    const stage = await files.mutate(() => files.stage(path, true));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(1, 2), true);
    files.flush(path, stage);
    expect(mem.counts.flushes).toBe(1);
    await files.close(path, true);
    expect(mem.counts.flushes).toBe(1);
    expect(mem.files.get(path)!.get(0, new Uint8Array(2))).toBe(2);

    await files.create({
      guestPath: 'C:\\Users\\user\\Documents\\g.flp',
      path: 'Users/user/Documents/g.flp',
      size: 0,
      modified: 0,
    });
    const next = await files.mutate(() => files.stage('Users/user/Documents/g.flp', true));
    await files.pool.open(next);
    files.transfer(next, 0, Uint8Array.of(1), true);
    files.flush('Users/user/Documents/g.flp', next);
    files.transfer(next, 1, Uint8Array.of(2), true);
    await files.close('Users/user/Documents/g.flp', true);
    expect(mem.counts.flushes).toBe(3);
    expect(mem.files.get('Users/user/Documents/g.flp')!.size).toBe(2);
  });

  it('an aborted partial save is discarded: the old bytes stay, and a repair starts a new save from them', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    const id = files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9), true);
    mem.handles.get(stage)!.at(-1)!.fail.write = new DOMException('disk full', 'QuotaExceededError');
    expect(() => files.transfer(stage, 1, Uint8Array.of(8), true)).toThrow('disk full');
    await files.close(path, false);
    const bytes = new Uint8Array(old.length);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);
    expect(files.entry(id)).toMatchObject({ size: old.length, modified: 10 });
    expect(mem.files.has(stage)).toBe(false);

    const repair = await files.mutate(() => files.stage(path, false));
    expect(repair).not.toBe(stage);
    await files.pool.open(repair);
    expect(files.transfer(repair, 1, Uint8Array.of(8), true)).toBe(true);
    await files.close(path, true);
    const saved = Uint8Array.of(1, 8, 3, 4, 5);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(saved.length);
    expect(bytes.subarray(0, saved.length)).toEqual(saved);
    expect(mem.files.has(repair)).toBe(false);
  });

  it('a failed write leaves the previous bytes readable in the session, until a write resumes the save', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9, 9, 9, 9, 9), true);
    mem.handles.get(stage)!.at(-1)!.fail.write = new DOMException('disk full', 'QuotaExceededError');
    expect(() => files.transfer(stage, 1, Uint8Array.of(8), true)).toThrow('disk full');
    await files.close(path, false);

    expect(files.ioPath(path)).toBe(path);
    await files.pool.open(files.ioPath(path));
    const bytes = new Uint8Array(old.length);
    expect(files.pool.read(files.ioPath(path), 0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);
    expect(mem.files.has(stage)).toBe(false);

    const resumed = await files.mutate(() => files.stage(path, false));
    expect(files.ioPath(path)).toBe(resumed);
  });

  it('a shorter whole-file save after a failed one publishes exactly its own length, with no tail of the failed save', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    const id = files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const failedStage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(failedStage);
    files.transfer(failedStage, 0, Uint8Array.of(9, 9, 9, 9, 9, 9, 9, 9), true);
    mem.handles.get(failedStage)!.at(-1)!.fail.write = new DOMException('disk full', 'QuotaExceededError');
    expect(() => files.transfer(failedStage, 0, Uint8Array.of(7), true)).toThrow('disk full');
    await files.close(path, false);

    const stage = await files.mutate(() => files.stage(path, true));
    expect(stage).not.toBe(failedStage);
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, Uint8Array.of(5, 5, 5), true)).toBe(true);
    await files.close(path, true);
    expect(mem.files.get(path)!.size).toBe(3);
    expect(files.entry(id)).toMatchObject({ size: 3 });
    expect(mem.files.has(failedStage)).toBe(false);
    expect(mem.files.has(stage)).toBe(false);
  });

  it('a commit that fails to publish leaves the previous bytes readable, and is not published again without a write', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9, 9, 9), true);
    const publish = mem.store.publish.bind(mem.store);
    mem.store.publish = async () => {
      throw new DOMException('disk full', 'QuotaExceededError');
    };
    await expect(files.close(path, true)).rejects.toThrow('disk full');
    mem.store.publish = publish;

    expect(files.ioPath(path)).toBe(path);
    const bytes = new Uint8Array(old.length);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);
    expect(files.byGuestPath('C:\\Users\\user\\Song.flp')).toMatchObject({ size: old.length, modified: 10 });
    await expect(files.close(path, true)).rejects.toThrow('the save failed');
    expect(mem.files.has(stage)).toBe(true);

    expect(await files.mutate(() => files.stage(path, false))).toBe(stage);
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9), true);
    await files.close(path, true);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(old.length);
    expect(bytes).toEqual(Uint8Array.of(9, 9, 9, 4, 5));
    expect(mem.files.has(stage)).toBe(false);
  });

  it('a commit of a save whose write failed is refused, and the aborted stage is discarded', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9, 9, 9, 9, 9), true);
    mem.handles.get(stage)!.at(-1)!.fail.write = new DOMException('disk full', 'QuotaExceededError');
    expect(() => files.transfer(stage, 1, Uint8Array.of(8), true)).toThrow('disk full');
    await files.close(path, false);

    await expect(files.close(path, true)).rejects.toThrow('the save failed');
    const bytes = new Uint8Array(old.length);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);
    expect(mem.files.has(stage)).toBe(false);
  });

  it('a write refused before its stage exists still refuses the commit, and publishes nothing', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    files.markFailed(path);

    await expect(files.close(path, true)).rejects.toThrow('the save failed');
    expect(files.ioPath(path)).toBe(path);
    expect(mem.files.get(path)!.size).toBe(old.length);
    expect(files.byGuestPath('C:\\Users\\user\\Song.flp')).toMatchObject({ size: old.length, modified: 10 });
  });

  it('a failed write marks the save failed: the file reads as before until a write resumes the stage, with no close', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9, 9, 9, 9, 9), true);
    mem.handles.get(stage)!.at(-1)!.fail.write = new DOMException('disk full', 'QuotaExceededError');
    expect(() => files.transfer(stage, 1, Uint8Array.of(8), true)).toThrow('disk full');
    files.markFailed(path);

    expect(files.ioPath(path)).toBe(path);
    await files.pool.open(path);
    const bytes = new Uint8Array(old.length);
    expect(files.pool.read(path, 0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);

    expect(await files.mutate(() => files.stage(path, false))).toBe(stage);
    expect(files.ioPath(path)).toBe(stage);
  });

  it('a write that resumes a save after a refused write does not publish it: the commit is refused and the committed bytes stay', async () => {
    const mem = memoryStore();
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' });
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5, 6);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, Uint8Array.of(9, 9), true)).toBe(true);
    const handle = mem.handles.get(stage)!.at(-1)!;
    handle.fail.write = new DOMException('disk full', 'QuotaExceededError');
    expect(() => files.transfer(stage, 2, Uint8Array.of(8), true)).toThrow('disk full');
    files.markFailed(path);
    handle.fail.write = undefined;

    expect(await files.mutate(() => files.stage(path, false))).toBe(stage);
    expect(files.transfer(stage, 3, Uint8Array.of(7), true)).toBe(true);
    await expect(files.close(path, true)).rejects.toThrow('the save failed');
    const bytes = new Uint8Array(old.length);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);
    expect(files.byGuestPath('C:\\Users\\user\\Song.flp')).toMatchObject({ size: old.length, modified: 10 });

    const restart = await files.mutate(() => files.stage(path, true));
    expect(restart).not.toBe(stage);
    await files.pool.open(restart);
    expect(files.transfer(restart, 0, Uint8Array.of(5, 5), true)).toBe(true);
    await files.close(path, true);
    expect(mem.files.get(path)!.size).toBe(2);
    expect(files.byGuestPath('C:\\Users\\user\\Song.flp')).toMatchObject({ size: 2 });
  });

  /** a save of the 5 bytes of `old` at Users/user/Song.flp, with its stage open and written; the pool holds the stage as its least recently used handle when `fill` is set */
  async function openSave(fill: boolean) {
    const mem = memoryStore();
    const faults: string[] = [];
    const files = new OpfsUserFiles(mem.store, { exists: async () => false, move: async () => '' }, (m) =>
      faults.push(m),
    );
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    const original = await mem.store.open(path, true);
    original.write(old, { at: 0 });
    original.close();
    files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9, 9, 9, 9, 9), true);
    if (fill) for (let i = 1; i < MAX_OPEN_HANDLES; i++) await files.pool.open(`Users/user/other${i}.flp`, true);
    return { mem, faults, files, path, stage, old };
  }

  it('a stage whose handle fails to close when the cap evicts it refuses its commit: the committed bytes stay', async () => {
    const { mem, faults, files, path, stage, old } = await openSave(true);
    mem.handles.get(stage)!.at(-1)!.fail.close = new DOMException('commit failed', 'QuotaExceededError');
    await files.pool.open('Users/user/last.flp', true);

    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatch(/closing stage\/\d+ failed: commit failed/);
    expect(files.pool.isOpen(stage)).toBe(false);
    await expect(files.close(path, true)).rejects.toThrow('the save failed');
    const bytes = new Uint8Array(old.length);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);
  });

  it('a flush of a stage that fails refuses its commit: the committed bytes stay', async () => {
    const { mem, files, path, stage, old } = await openSave(false);
    mem.handles.get(stage)!.at(-1)!.fail.flush = new DOMException('flush failed', 'QuotaExceededError');
    expect(() => files.flush(path, files.ioPath(path))).toThrow('flush failed');

    await expect(files.close(path, true)).rejects.toThrow('the save failed');
    const bytes = new Uint8Array(old.length);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(old.length);
    expect(bytes).toEqual(old);
    expect(files.byGuestPath('C:\\Users\\user\\Song.flp')).toMatchObject({ size: old.length, modified: 10 });
  });

  it('a stage that cannot be removed after its save was published keeps the save: no storage notice, only the page log names the stage', async () => {
    const mem = memoryStore();
    const store: OpfsUserFileStore = {
      ...mem.store,
      remove: async (path) => {
        if (path.startsWith('stage/')) throw new DOMException('locked', 'NoModificationAllowedError');
        return mem.store.remove(path);
      },
    };
    const faults: string[] = [];
    const logs: string[] = [];
    const files = new OpfsUserFiles(
      store,
      { exists: async () => false, move: async () => '' },
      (m) => faults.push(m),
      (m) => logs.push(m),
    );
    const path = 'Users/user/Song.flp';
    const original = await mem.store.open(path, true);
    original.write(Uint8Array.of(1, 2, 3, 4, 5), { at: 0 });
    original.close();
    const id = files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: 5, modified: 10 });
    const stage = await files.mutate(() => files.stage(path, false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9, 9, 9, 9, 9), true);

    await files.close(path, true);

    expect(faults).toEqual([]);
    expect(logs).toEqual([expect.stringContaining(`OPFS cleanup failed for ${stage}`)]);
    expect(files.entry(id)).toMatchObject({ size: 5 });
    const bytes = new Uint8Array(5);
    expect(mem.files.get(path)!.get(0, bytes)).toBe(5);
    expect(bytes).toEqual(Uint8Array.of(9, 9, 9, 9, 9));
  });
});

/** an OPFS tree in memory, object-based as the browser's: a handle is bound to the node it was made for, so a node removed under a handle fails every call through it with NotFoundError. `rename` gives the files FileSystemFileHandle.move; `fail` makes the next rename or commit fail; `counts` tallies the calls that reach the tree */
function fakeOpfs(rename: boolean) {
  interface DirNode {
    dir: true;
    children: Map<string, FsNode>;
    removed: boolean;
    parent: DirNode | null;
    name: string;
  }
  interface FileNode {
    dir: false;
    bytes: Uint8Array;
    busy: boolean;
    removed: boolean;
    parent: DirNode;
    name: string;
  }
  type FsNode = DirNode | FileNode;
  type FileHandle = OpfsFileLike & {
    createWritable(): Promise<{
      write(data: Uint8Array | string): Promise<void>;
      close(): Promise<void>;
      abort(): Promise<void>;
    }>;
    getFile(): Promise<Blob>;
  };
  const counts = { calls: 0, walks: 0, renames: 0, writables: 0, reads: 0 };
  /** `beforeCreate` runs when a create finds no file at the name, before it makes one: a file another context makes there in that window is made by the hook */
  const hooks: { beforeCreate?: (name: string) => void } = {};
  /** `renamesRefused` makes that many renames refused while a Worker holds the file (NoModificationAllowedError), then the renames go on */
  const fail: { rename?: Error; commit?: Error; renamesRefused?: number; syncRefused?: boolean } = {};
  const handleNode = new WeakMap<object, DirNode>();
  const gone = (name: string) => new DOMException(`${name} is missing`, 'NotFoundError');
  const inUse = (name: string) => new DOMException(`${name} is in use`, 'NoModificationAllowedError');
  const newDir = (parent: DirNode | null, name: string): DirNode => ({
    dir: true,
    children: new Map(),
    removed: false,
    parent,
    name,
  });
  const removeNode = (n: FsNode): void => {
    n.removed = true;
    if (n.dir) for (const c of n.children.values()) removeNode(c);
  };
  const resized = (bytes: Uint8Array, size: number): Uint8Array => {
    const next = new Uint8Array(size);
    next.set(bytes.subarray(0, Math.min(size, bytes.length)));
    return next;
  };
  const syncHandle = (f: FileNode): OpfsSyncHandle => {
    let open = true;
    f.busy = true;
    return {
      getSize: () => f.bytes.length,
      read(buf, { at }) {
        const n = Math.max(0, Math.min(buf.length, f.bytes.length - at));
        buf.set(f.bytes.subarray(at, at + n));
        return n;
      },
      write(buf, { at }) {
        if (at + buf.length > f.bytes.length) f.bytes = resized(f.bytes, at + buf.length);
        f.bytes.set(buf, at);
        return buf.length;
      },
      truncate(size) {
        f.bytes = resized(f.bytes, size);
      },
      flush() {},
      close() {
        if (open) f.busy = false;
        open = false;
      },
    };
  };
  const fileHandle = (f: FileNode, name: string): FileHandle => {
    const h: FileHandle = {
      async createSyncAccessHandle() {
        counts.calls++;
        if (f.removed) throw gone(name);
        if (f.busy || fail.syncRefused) throw inUse(name);
        return syncHandle(f);
      },
      async createWritable() {
        counts.calls++;
        counts.writables++;
        if (f.removed) throw gone(name);
        if (f.busy) throw inUse(name);
        let chunks: Uint8Array[] = [];
        return {
          async write(data) {
            chunks.push(typeof data === 'string' ? new TextEncoder().encode(data) : data.slice());
          },
          async close() {
            if (fail.commit) throw fail.commit;
            // the file is replaced on close: a writable that is aborted or fails leaves it as it was
            const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
            let at = 0;
            for (const c of chunks) {
              bytes.set(c, at);
              at += c.length;
            }
            f.bytes = bytes;
          },
          async abort() {
            chunks = [];
          },
        };
      },
      async getFile() {
        counts.calls++;
        counts.reads++;
        if (f.removed) throw gone(name);
        return new Blob([f.bytes.slice()]);
      },
    };
    if (rename)
      h.move = async (dir, to) => {
        counts.calls++;
        if (f.removed) throw gone(name);
        if (f.busy) throw inUse(name);
        if (fail.renamesRefused) {
          fail.renamesRefused--;
          throw inUse(name);
        }
        if (fail.rename) throw fail.rename;
        const target = handleNode.get(dir);
        if (!target || target.removed) throw gone(to);
        const existing = target.children.get(to);
        if (existing && existing.dir) throw new DOMException(`${to} is a folder`, 'TypeMismatchError');
        if (existing && existing.busy) throw inUse(to);
        counts.renames++;
        f.parent.children.delete(f.name);
        if (existing) existing.removed = true;
        target.children.set(to, f);
        f.parent = target;
        f.name = to;
      };
    return h;
  };
  const dirHandle = (d: DirNode): OpfsDirLike => {
    const h: OpfsDirLike = {
      async getDirectoryHandle(name, o) {
        counts.calls++;
        counts.walks++;
        if (d.removed) throw gone(name);
        let child = d.children.get(name);
        if (!child) {
          if (!o?.create) throw gone(name);
          child = newDir(d, name);
          d.children.set(name, child);
        }
        if (!child.dir) throw new DOMException(`${name} is a file`, 'TypeMismatchError');
        return dirHandle(child);
      },
      async getFileHandle(name, o) {
        counts.calls++;
        if (d.removed) throw gone(name);
        if (o?.create && !d.children.has(name)) hooks.beforeCreate?.(name);
        let child = d.children.get(name);
        if (!child) {
          if (!o?.create) throw gone(name);
          child = { dir: false, bytes: new Uint8Array(0), busy: false, removed: false, parent: d, name };
          d.children.set(name, child);
        }
        if (child.dir) throw new DOMException(`${name} is a folder`, 'TypeMismatchError');
        return fileHandle(child, name);
      },
      async removeEntry(name) {
        counts.calls++;
        if (d.removed) throw gone(name);
        const child = d.children.get(name);
        if (!child) throw gone(name);
        if (!child.dir && child.busy) throw inUse(name);
        d.children.delete(name);
        removeNode(child);
      },
      async *entries() {
        for (const [name, child] of d.children) {
          yield [name, child.dir ? dirHandle(child) : fileHandle(child, name)];
        }
      },
      /** the names from this folder down to `descendant` as the tree has them now (null when it is not below this folder, or was removed): a handle keeps its folder, so a move shows here */
      async resolve(descendant) {
        counts.calls++;
        const names: string[] = [];
        let n: DirNode | null = handleNode.get(descendant) ?? null;
        if (n?.removed) return null;
        while (n && n !== d) {
          names.unshift(n.name);
          n = n.parent;
        }
        return n === d ? names : null;
      },
    };
    handleNode.set(h, d);
    return h;
  };
  const root = newDir(null, '');
  const resolve = (path: string): FsNode | undefined => {
    let n: FsNode | undefined = root;
    if (path !== '') {
      for (const p of path.split('/')) {
        if (!n || !n.dir) return undefined;
        n = n.children.get(p);
      }
    }
    return n;
  };
  const folderAt = (path: string): DirNode => {
    const n = resolve(path);
    if (!n || !n.dir) throw new Error(`no folder ${path}`);
    return n;
  };
  return {
    root: dirHandle(root),
    counts,
    fail,
    hooks,
    /** a file with `bytes` at `path`, its folders made as needed */
    seed(path: string, bytes: Uint8Array): void {
      const parts = path.split('/');
      const name = parts.pop() as string;
      let d = root;
      for (const p of parts) {
        let c = d.children.get(p);
        if (!c) {
          c = newDir(d, p);
          d.children.set(p, c);
        }
        if (!c.dir) throw new Error(`${p} is a file`);
        d = c;
      }
      d.children.set(name, { dir: false, bytes, busy: false, removed: false, parent: d, name });
    },
    bytesAt(path: string): Uint8Array | undefined {
      const n = resolve(path);
      return n && !n.dir ? n.bytes : undefined;
    },
    /** a file another context holds open: its handles are refused (NoModificationAllowedError) */
    hold(path: string): void {
      const n = resolve(path);
      if (!n || n.dir) throw new Error(`no file ${path}`);
      n.busy = true;
    },
    childrenAt(path: string): string[] {
      return [...folderAt(path).children.keys()];
    },
    /** a folder moved outside the store: its node is kept, so the handles made on it see the move */
    moveFolder(from: string, to: string): void {
      const fromParts = from.split('/');
      const name = fromParts.pop() as string;
      const node = resolve(from);
      if (!node || !node.dir) throw new Error(`no folder ${from}`);
      folderAt(fromParts.join('/')).children.delete(name);
      const toParts = to.split('/');
      const toName = toParts.pop() as string;
      const toParent = folderAt(toParts.join('/'));
      toParent.children.set(toName, node);
      node.parent = toParent;
      node.name = toName;
    },
    /** a folder removed outside the store */
    removeFolder(path: string): void {
      const parts = path.split('/');
      const name = parts.pop() as string;
      const parent = folderAt(parts.join('/'));
      const node = parent.children.get(name);
      if (!node) throw new Error(`no ${path}`);
      parent.children.delete(name);
      removeNode(node);
    },
  };
}

describe('OpfsUserFiles: a save is a rename where the browser has one, and the directory handles are cached', () => {
  const GUEST = (name: string) => `C:\\Users\\user\\Documents\\${name}`;
  const PATH = (name: string) => `Users/user/Documents/${name}`;
  const filesOver = (tree: ReturnType<typeof fakeOpfs>) =>
    new OpfsUserFiles(
      opfsStreamStore(async () => tree.root),
      { exists: async () => false, move: async () => '' },
    );

  /** a whole-file save as the engine makes it: a stage, written, then published onto the file */
  async function saveWhole(files: OpfsUserFiles, path: string, bytes: Uint8Array): Promise<void> {
    const stage = await files.mutate(() => files.stage(path, true));
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, bytes, true)).toBe(true);
    await files.close(path, true);
  }

  async function createAndSave(files: OpfsUserFiles, name: string, bytes: Uint8Array): Promise<void> {
    await files.create({ guestPath: GUEST(name), path: PATH(name), size: 0, modified: 0 });
    await saveWhole(files, PATH(name), bytes);
  }

  it('a save of an existing file is one rename: no bytes are read or written again, and no stage is left', async () => {
    const tree = fakeOpfs(true);
    tree.seed(PATH('a.flp'), Uint8Array.of(9));
    const files = filesOver(tree);
    files.register({ guestPath: GUEST('a.flp'), path: PATH('a.flp'), size: 1, modified: 1 });
    await saveWhole(files, PATH('a.flp'), Uint8Array.of(1, 2, 3));
    expect(tree.counts.renames).toBe(1);
    expect(tree.counts.reads).toBe(0);
    expect(tree.counts.writables).toBe(0);
    expect(tree.bytesAt(PATH('a.flp'))).toEqual(Uint8Array.of(1, 2, 3));
    expect(tree.childrenAt('ss/state/user-saves')).toEqual([]);
    expect(files.byGuestPath(GUEST('a.flp'))).toMatchObject({ size: 3 });
  });

  it('a new file is written in place (no stage, no rename, no copy); a later save of it is a rename onto the file', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await createAndSave(files, 'n.flp', Uint8Array.of(1, 2, 3));
    expect(tree.counts.renames).toBe(0);
    expect(tree.counts.writables).toBe(0);
    expect(tree.counts.reads).toBe(0);
    expect(tree.bytesAt(PATH('n.flp'))).toEqual(Uint8Array.of(1, 2, 3));
    expect(files.byGuestPath(GUEST('n.flp'))).toMatchObject({ size: 3 });

    await saveWhole(files, PATH('n.flp'), Uint8Array.of(7, 8));
    expect(tree.counts.renames).toBe(1);
    expect(tree.bytesAt(PATH('n.flp'))).toEqual(Uint8Array.of(7, 8));
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['n.flp']);
    expect(files.byGuestPath(GUEST('n.flp'))).toMatchObject({ size: 2 });
  });

  it('a new file whose save is aborted is cut back to none: the name stays, empty, and the next save starts from it', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await files.create({ guestPath: GUEST('ab.flp'), path: PATH('ab.flp'), size: 0, modified: 0 });
    const stage = await files.mutate(() => files.stage(PATH('ab.flp'), true));
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, Uint8Array.of(1, 2, 3, 4), true)).toBe(true);
    await files.close(PATH('ab.flp'), false);

    expect(tree.bytesAt(PATH('ab.flp'))).toEqual(new Uint8Array(0));
    expect(files.byGuestPath(GUEST('ab.flp'))).toMatchObject({ size: 0 });
    expect(files.pool.openCount).toBe(0);
    await saveWhole(files, PATH('ab.flp'), Uint8Array.of(5));
    expect(tree.bytesAt(PATH('ab.flp'))).toEqual(Uint8Array.of(5));
    expect(files.byGuestPath(GUEST('ab.flp'))).toMatchObject({ size: 1 });
  });

  it('a new file whose write fails is refused at its commit, and its partial bytes are cut back; a restart of the save publishes', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await files.create({ guestPath: GUEST('pw.flp'), path: PATH('pw.flp'), size: 0, modified: 0 });
    const stage = await files.mutate(() => files.stage(PATH('pw.flp'), true));
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, Uint8Array.of(1, 2), true)).toBe(true);
    files.markFailed(PATH('pw.flp'));

    await expect(files.close(PATH('pw.flp'), true)).rejects.toThrow('the save failed');
    expect(tree.bytesAt(PATH('pw.flp'))).toEqual(new Uint8Array(0));
    expect(files.byGuestPath(GUEST('pw.flp'))).toMatchObject({ size: 0 });
    await expect(files.close(PATH('pw.flp'), true)).rejects.toThrow('the save failed');

    await saveWhole(files, PATH('pw.flp'), Uint8Array.of(9, 9));
    expect(tree.bytesAt(PATH('pw.flp'))).toEqual(Uint8Array.of(9, 9));
    expect(files.byGuestPath(GUEST('pw.flp'))).toMatchObject({ size: 2 });
  });

  it('a new file whose handle is refused is removed again: the name is free, and nothing is mounted', async () => {
    vi.useFakeTimers();
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    tree.fail.syncRefused = true;
    let refusal: unknown;
    try {
      const creating = files.create({ guestPath: GUEST('r.flp'), path: PATH('r.flp'), size: 0, modified: 0 }).then(
        () => undefined,
        (e: unknown) => e,
      );
      for (let i = 0; i < 100; i++) await vi.advanceTimersByTimeAsync(ACQUIRE_WAIT_MS);
      refusal = await creating;
    } finally {
      vi.useRealTimers();
    }
    expect(refusal).toEqual(expect.objectContaining({ name: 'NoModificationAllowedError' }));
    expect(tree.childrenAt('Users/user/Documents')).toEqual([]);
    expect(files.byGuestPath(GUEST('r.flp'))).toBeUndefined();
  });

  it('a name that a file or a folder takes is refused by create, with OpfsNameConflictError, and the file keeps its bytes', async () => {
    const tree = fakeOpfs(true);
    tree.seed(PATH('taken.flp'), Uint8Array.of(4));
    tree.seed('Users/user/Documents/folder/x.txt', Uint8Array.of(1));
    const files = filesOver(tree);
    await expect(
      files.create({ guestPath: GUEST('taken.flp'), path: PATH('taken.flp'), size: 0, modified: 0 }),
    ).rejects.toBeInstanceOf(OpfsNameConflictError);
    await expect(
      files.create({ guestPath: GUEST('folder'), path: PATH('folder'), size: 0, modified: 0 }),
    ).rejects.toBeInstanceOf(OpfsNameConflictError);
    expect(tree.bytesAt(PATH('taken.flp'))).toEqual(Uint8Array.of(4));
    expect(files.byGuestPath(GUEST('taken.flp'))).toBeUndefined();
  });

  it('a file with bytes that appears between the check and the create is refused with OpfsNameConflictError: its bytes are kept, its handle is closed, and no entry is mounted', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    tree.hooks.beforeCreate = (name) => {
      tree.hooks.beforeCreate = undefined;
      tree.seed(PATH(name), Uint8Array.of(7, 7));
    };
    await expect(
      files.create({ guestPath: GUEST('race.flp'), path: PATH('race.flp'), size: 0, modified: 0 }),
    ).rejects.toBeInstanceOf(OpfsNameConflictError);
    expect(tree.bytesAt(PATH('race.flp'))).toEqual(Uint8Array.of(7, 7));
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['race.flp']);
    expect(files.byGuestPath(GUEST('race.flp'))).toBeUndefined();
    expect(files.pool.isOpen(PATH('race.flp'))).toBe(false);
    expect(tree.counts.renames).toBe(0);
  });

  it('a file that another context holds when it appears between the check and the create is not removed: its handle is refused, and its bytes stay', async () => {
    vi.useFakeTimers();
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    tree.hooks.beforeCreate = (name) => {
      tree.hooks.beforeCreate = undefined;
      tree.seed(PATH(name), Uint8Array.of(8));
      tree.hold(PATH(name));
    };
    let refusal: unknown;
    try {
      const creating = files
        .create({ guestPath: GUEST('held.flp'), path: PATH('held.flp'), size: 0, modified: 0 })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      for (let i = 0; i < 100; i++) await vi.advanceTimersByTimeAsync(ACQUIRE_WAIT_MS);
      refusal = await creating;
    } finally {
      vi.useRealTimers();
    }
    expect(refusal).toEqual(expect.objectContaining({ name: 'NoModificationAllowedError' }));
    expect(tree.bytesAt(PATH('held.flp'))).toEqual(Uint8Array.of(8));
    expect(files.byGuestPath(GUEST('held.flp'))).toBeUndefined();
  });

  it('a new file still open when the session ends is cut back, as its stage would be discarded', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await files.create({ guestPath: GUEST('sd.flp'), path: PATH('sd.flp'), size: 0, modified: 0 });
    const stage = await files.mutate(() => files.stage(PATH('sd.flp'), true));
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, Uint8Array.of(1, 2), true)).toBe(true);
    await files.shutdown();
    expect(tree.bytesAt(PATH('sd.flp'))).toEqual(new Uint8Array(0));
  });

  it('a new file whose commit failed keeps its bytes for the repair, and the session end cuts them back', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await files.create({ guestPath: GUEST('cf.flp'), path: PATH('cf.flp'), size: 0, modified: 0 });
    const stage = await files.mutate(() => files.stage(PATH('cf.flp'), true));
    expect(files.transfer(stage, 0, Uint8Array.of(1, 2), true)).toBe(true);
    const flush = vi.spyOn(files.pool, 'flush').mockImplementation(() => {
      throw new Error('flush refused');
    });
    await expect(files.close(PATH('cf.flp'), true)).rejects.toThrow('flush refused');
    flush.mockRestore();
    expect(tree.bytesAt(PATH('cf.flp'))).toEqual(Uint8Array.of(1, 2));
    await expect(files.close(PATH('cf.flp'), true)).rejects.toThrow('the save failed');

    await files.shutdown();
    expect(tree.bytesAt(PATH('cf.flp'))).toEqual(new Uint8Array(0));
  });

  it('the rename replaces the file it publishes onto: the committed size is the new one', async () => {
    const tree = fakeOpfs(true);
    tree.seed(PATH('a.flp'), Uint8Array.of(9, 9, 9, 9, 9, 9));
    const files = filesOver(tree);
    const id = files.register({ guestPath: GUEST('a.flp'), path: PATH('a.flp'), size: 6, modified: 1 });
    await saveWhole(files, PATH('a.flp'), Uint8Array.of(1, 2));
    expect(tree.bytesAt(PATH('a.flp'))).toEqual(Uint8Array.of(1, 2));
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['a.flp']);
    expect(files.entry(id)).toMatchObject({ size: 2 });
  });

  it('a save whose rename is refused keeps the file as it was, and its stage for the repair', async () => {
    const tree = fakeOpfs(true);
    const old = Uint8Array.of(1, 2, 3, 4, 5);
    tree.seed(PATH('s.flp'), old);
    const files = filesOver(tree);
    files.register({ guestPath: GUEST('s.flp'), path: PATH('s.flp'), size: 5, modified: 10 });
    const stage = await files.mutate(() => files.stage(PATH('s.flp'), false));
    await files.pool.open(stage);
    files.transfer(stage, 0, Uint8Array.of(9, 9, 9), true);
    tree.fail.rename = new DOMException('in use', 'NoModificationAllowedError');
    // the refused rename is asked for the whole budget of waits (whileHeld): the fake clock runs them
    vi.useFakeTimers();
    let refusal: unknown;
    try {
      const closing = files.close(PATH('s.flp'), true).then(
        () => undefined,
        (e: unknown) => e,
      );
      for (let i = 0; i < 100; i++) await vi.advanceTimersByTimeAsync(ACQUIRE_WAIT_MS);
      refusal = await closing;
    } finally {
      vi.useRealTimers();
    }
    expect(refusal).toEqual(expect.objectContaining({ message: 'in use' }));
    tree.fail.rename = undefined;

    expect(tree.bytesAt(PATH('s.flp'))).toEqual(old);
    expect(tree.childrenAt('ss/state/user-saves')).toEqual([stage.split('/').pop()]);
    expect(files.byGuestPath(GUEST('s.flp'))).toMatchObject({ size: 5, modified: 10 });
    await expect(files.close(PATH('s.flp'), true)).rejects.toThrow('the save failed');
    expect(await files.mutate(() => files.stage(PATH('s.flp'), false))).toBe(stage);
  });

  it('a browser without a file rename copies the stage onto the file, and removes the stage', async () => {
    const tree = fakeOpfs(false);
    tree.seed(PATH('a.flp'), Uint8Array.of(9, 9, 9, 9));
    const files = filesOver(tree);
    files.register({ guestPath: GUEST('a.flp'), path: PATH('a.flp'), size: 4, modified: 1 });
    await saveWhole(files, PATH('a.flp'), Uint8Array.of(1, 2));
    expect(tree.counts.renames).toBe(0);
    expect(tree.counts.writables).toBeGreaterThan(0);
    expect(tree.bytesAt(PATH('a.flp'))).toEqual(Uint8Array.of(1, 2));
    expect(tree.childrenAt('ss/state/user-saves')).toEqual([]);
    expect(files.byGuestPath(GUEST('a.flp'))).toMatchObject({ size: 2 });
  });

  it('a rename that fails for another reason is made as a copy, and the save is published', async () => {
    const tree = fakeOpfs(true);
    tree.seed(PATH('a.flp'), Uint8Array.of(9, 9, 9, 9));
    tree.fail.rename = new DOMException('partial', 'NotSupportedError');
    const files = filesOver(tree);
    files.register({ guestPath: GUEST('a.flp'), path: PATH('a.flp'), size: 4, modified: 1 });
    await saveWhole(files, PATH('a.flp'), Uint8Array.of(1, 2));
    expect(tree.bytesAt(PATH('a.flp'))).toEqual(Uint8Array.of(1, 2));
    expect(tree.childrenAt('ss/state/user-saves')).toEqual([]);
  });

  it('500 new files, each created and saved: the folders are walked once, four calls reach OPFS per file (one checks a kept folder handle), and each save is written in place with no stage or copy', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    for (let i = 0; i < 500; i++) await createAndSave(files, `f${i}.flp`, Uint8Array.of(i & 0xff, (i >> 8) & 0xff));
    expect(tree.counts.walks).toBe(3);
    expect(tree.counts.renames).toBe(0);
    expect(tree.counts.reads).toBe(0);
    expect(tree.counts.writables).toBe(0);
    expect(tree.counts.calls).toBeLessThanOrEqual(4 * 500 + 3);
    expect(tree.childrenAt('Users/user/Documents')).toHaveLength(500);
    expect(tree.bytesAt(PATH('f499.flp'))).toEqual(Uint8Array.of(499 & 0xff, 499 >> 8));
  });

  it('a folder moved through OpfsUserFiles.move is not reached through the handles cached under its old path', async () => {
    const tree = fakeOpfs(true);
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => tree.root),
      {
        exists: async () => false,
        move: async (src, destDir, newName) => {
          tree.moveFolder(src.slice(1), `${destDir.slice(1)}/${newName}`);
          return '';
        },
      },
    );
    const folder = 'C:\\Users\\user\\A';
    files.register({ guestPath: folder, path: 'Users/user/A', size: null, modified: 0 });
    await files.create({ guestPath: `${folder}\\x.flp`, path: 'Users/user/A/x.flp', size: 0, modified: 0 });
    await saveWhole(files, 'Users/user/A/x.flp', Uint8Array.of(1));
    expect(await files.move(files.byGuestPath(folder)!, 'C:\\Users\\user\\B', 'Users/user/B')).toBe(true);

    await files.create({ guestPath: `${folder}\\y.flp`, path: 'Users/user/A/y.flp', size: 0, modified: 0 });
    await saveWhole(files, 'Users/user/A/y.flp', Uint8Array.of(7));
    expect(tree.bytesAt('Users/user/B/x.flp')).toEqual(Uint8Array.of(1));
    expect(tree.bytesAt('Users/user/B/y.flp')).toBeUndefined();
    expect(tree.bytesAt('Users/user/A/y.flp')).toEqual(Uint8Array.of(7));
    expect(tree.childrenAt('Users/user/A')).toEqual(['y.flp']);
  });

  it('a folder removed outside the store, whose handles are cached, is made again by the next save', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await createAndSave(files, 'z1.flp', Uint8Array.of(1));
    tree.removeFolder('Users/user/Documents');
    await createAndSave(files, 'z2.flp', Uint8Array.of(2));
    expect(tree.bytesAt(PATH('z2.flp'))).toEqual(Uint8Array.of(2));
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['z2.flp']);
  });

  it('a folder removed through the store (removeTree) drops its cached handles: the next save walks to the folder once, and finds it', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await createAndSave(files, 'r1.flp', Uint8Array.of(1));
    const walks = tree.counts.walks;
    await files.removeTree('C:\\Users\\user\\Documents', 'Users/user/Documents', async () =>
      tree.removeFolder('Users/user/Documents'),
    );
    expect(files.byGuestPath(GUEST('r1.flp'))).toBeUndefined();
    await createAndSave(files, 'r2.flp', Uint8Array.of(2));
    expect(tree.counts.walks - walks).toBe(1);
    expect(tree.bytesAt(PATH('r2.flp'))).toEqual(Uint8Array.of(2));
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['r2.flp']);
  });

  it('a folder moved outside the store (the file manager, another tab) is not written through the handle cached under its old path', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await createAndSave(files, 'm1.flp', Uint8Array.of(1));
    tree.moveFolder('Users/user/Documents', 'Users/user/Moved');
    await createAndSave(files, 'm2.flp', Uint8Array.of(2));
    expect(tree.bytesAt(PATH('m2.flp'))).toEqual(Uint8Array.of(2));
    expect(tree.childrenAt('Users/user/Moved')).toEqual(['m1.flp']);
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['m2.flp']);
  });

  it('a folder above a cached folder moved outside the store is not reached through the cached handles either', async () => {
    const tree = fakeOpfs(true);
    const files = filesOver(tree);
    await createAndSave(files, 'p1.flp', Uint8Array.of(1));
    tree.moveFolder('Users/user', 'Users/away');
    await createAndSave(files, 'p2.flp', Uint8Array.of(2));
    expect(tree.childrenAt('Users/away/Documents')).toEqual(['p1.flp']);
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['p2.flp']);
  });

  it('a browser without resolve() keeps no directory handle: each save walks to its folder again', async () => {
    const tree = fakeOpfs(true);
    const top: OpfsDirLike = { ...tree.root };
    delete top.resolve;
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => top),
      {
        exists: async () => false,
        move: async () => '',
      },
    );
    const before = tree.counts.walks;
    await createAndSave(files, 'n1.flp', Uint8Array.of(1));
    const first = tree.counts.walks - before;
    await createAndSave(files, 'n2.flp', Uint8Array.of(2));
    expect(first).toBe(3);
    expect(tree.counts.walks - before - first).toBe(first);
    expect(tree.childrenAt('Users/user/Documents')).toEqual(['n1.flp', 'n2.flp']);
  });

  it('a rename that a Worker still holding the file refuses is asked again, and the save is published', async () => {
    const tree = fakeOpfs(true);
    tree.seed(PATH('h.flp'), Uint8Array.of(9, 9, 9));
    const files = filesOver(tree);
    files.register({ guestPath: GUEST('h.flp'), path: PATH('h.flp'), size: 3, modified: 1 });
    tree.fail.renamesRefused = 2;
    await saveWhole(files, PATH('h.flp'), Uint8Array.of(1, 2));
    expect(tree.fail.renamesRefused).toBe(0);
    expect(tree.counts.renames).toBe(1);
    expect(tree.counts.reads).toBe(0);
    expect(tree.bytesAt(PATH('h.flp'))).toEqual(Uint8Array.of(1, 2));
    expect(tree.childrenAt('ss/state/user-saves')).toEqual([]);
    expect(files.byGuestPath(GUEST('h.flp'))).toMatchObject({ size: 2 });
  });
});
