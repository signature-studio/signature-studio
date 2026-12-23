import { describe, expect, it } from 'vitest';
import { FsError } from '../../src/files/opfs.ts';
import {
  MAX_OPEN_HANDLES,
  OpfsStreamError,
  OpfsStreamPool,
  OpfsUserFiles,
  opfsStreamStore,
  type OpfsDirLike,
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

/** an OPFS store in memory: `opened` counts the handles made, `closed` the handles closed */
function memoryStore() {
  const files = new Map<string, SparseFile>();
  const handles = new Map<string, Handle[]>();
  const counts = { opened: 0, closed: 0, removed: 0 };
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
    },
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

  it('does not truncate an existing Save target on a browser-picker Save', async () => {
    const mem = memoryStore();
    const path = 'Users/user/Downloads/Song.flp';
    const guestPath = 'C:\\Users\\user\\Downloads\\Song.flp';
    const original = await mem.store.open(path, true);
    original.write(Uint8Array.of(17, 19), { at: 0 });
    original.close();
    let visible = true;
    const files = new OpfsUserFiles(mem.store, { exists: async () => visible, move: async () => '' });
    files.reserveSave(guestPath, path);
    const entry = { guestPath, path, size: 0, modified: 0 };
    await expect(files.create(entry)).rejects.toThrow('already exists');
    visible = false; // The name appeared between the existence check and handle open.
    await expect(files.create(entry)).rejects.toThrow('already exists');
    expect(files.byGuestPath(guestPath)).toBeUndefined();
    const check = await mem.store.open(path, false);
    const bytes = new Uint8Array(2);
    expect(check.read(bytes, { at: 0 })).toBe(2);
    expect(bytes).toEqual(Uint8Array.of(17, 19));
    check.close();
  });

  it('a create whose open fails leaves no empty file behind: the name is free again, and the next create makes the file', async () => {
    const mem = memoryStore();
    let refuse = true;
    const files = new OpfsUserFiles(
      {
        ...mem.store,
        open: async (path, create) => {
          if (!refuse) return mem.store.open(path, create);
          // the file system creates the file, and then refuses its handle (another Worker holds it)
          (await mem.store.open(path, create)).close();
          throw new DOMException('held', 'NoModificationAllowedError');
        },
        remove: (path) => mem.store.remove(path),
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

  it('a create of a file that is already mounted keeps its entry when the open fails: the file is still in OPFS', async () => {
    const mem = memoryStore();
    let refuse = false;
    const files = new OpfsUserFiles(
      {
        ...mem.store,
        open: async (path, create) => {
          if (refuse) throw new DOMException('held', 'NoModificationAllowedError');
          return mem.store.open(path, create);
        },
        remove: (path) => mem.store.remove(path),
      },
      { exists: async () => false, move: async () => '' },
    );
    const entry = {
      guestPath: 'C:\\Users\\user\\Documents\\a.flp',
      path: 'Users/user/Documents/a.flp',
      size: 0,
      modified: 0,
    };
    const id = await files.create(entry);
    const mounted = files.entry(id);
    files.pool.close(entry.path);
    refuse = true;
    await expect(files.create(entry)).rejects.toThrow('held');
    expect(files.byGuestPath(entry.guestPath)).toEqual(mounted);
    expect(files.entry(id)).toEqual(mounted);
  });

  it('a failed create of a mounted file restores the entry it had: the bytes and the time of the file in OPFS', async () => {
    const mem = memoryStore();
    let refuse = false;
    const files = new OpfsUserFiles(
      {
        ...mem.store,
        open: async (path, create) => {
          if (refuse) throw new DOMException('held', 'NoModificationAllowedError');
          return mem.store.open(path, create);
        },
        remove: (path) => mem.store.remove(path),
      },
      { exists: async () => false, move: async () => '' },
    );
    const mounted = {
      guestPath: 'C:\\Users\\user\\Documents\\b.flp',
      path: 'Users/user/Documents/b.flp',
      size: 5,
      modified: 7,
    };
    const id = files.register(mounted);
    refuse = true;
    await expect(files.create({ ...mounted, size: 0, modified: 9 })).rejects.toThrow('held');
    expect(files.byGuestPath(mounted.guestPath)).toEqual(mounted);
    expect(files.entry(id)).toEqual(mounted);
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
    await files.pool.open(stage);
    expect(files.transfer(stage, 0, Uint8Array.of(1, 2, 3), true)).toBe(true);
    expect(files.pool.size(stage)).toBe(3);

    files.pool.truncate(stage, 1);
    expect(files.pool.size(stage)).toBe(1);

    expect(files.transfer(stage, 5, Uint8Array.of(9, 9), true)).toBe(true);
    expect(files.pool.size(stage)).toBe(7);
    expect(files.entry(id)).toMatchObject({ size: 0, modified: 0 });

    await files.close(path, true);
    expect(disk.has(stage)).toBe(false);
    expect(files.pool.isOpen(stage)).toBe(false);
    expect(files.entry(id)).toMatchObject({ guestPath, size: 7 });
    expect(files.entry(id)!.modified).toBeGreaterThan(0);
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
