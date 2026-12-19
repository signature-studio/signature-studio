import { describe, expect, it, vi } from 'vitest';
import { FsError, OpfsFs } from '../../src/files/opfs.ts';
import {
  MAX_OPEN_HANDLES,
  OpfsStreamError,
  OpfsStreamPool,
  OpfsUserFiles,
  opfsStreamStore,
  type OpfsDirLike,
  type OpfsStreamStore,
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
    fail: { write?: Error; close?: Error };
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
      flush() {},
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
  const store: OpfsStreamStore = {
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

  it('a failing close of an evicted file is thrown to the open that evicted it; the file leaves the pool, and the open can be retried', async () => {
    const { store, handles } = memoryStore();
    const pool = new OpfsStreamPool(store, 1);
    await pool.open('a.flp', true);
    pool.write('a.flp', 0, new Uint8Array(4));
    handles.get('a.flp')![0]!.fail.close = new DOMException('commit failed', 'QuotaExceededError');
    await expect(pool.open('b.flp', true)).rejects.toThrow(/closing a\.flp failed: commit failed/);
    expect(pool.isOpen('a.flp')).toBe(false);
    expect(pool.isOpen('b.flp')).toBe(false);
    await pool.open('b.flp', true);
    expect(pool.isOpen('b.flp')).toBe(true);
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

  it('an import asks for the writable again when the new file is held at the first opens', async () => {
    let attempts = 0;
    const written: Uint8Array[] = [];
    const writable = {
      write: async (data: Uint8Array) => {
        written.push(data.slice());
      },
      close: async () => {},
      abort: async () => {},
    };
    const file = {
      createWritable: async () => {
        if (++attempts <= 2) throw new DOMException('held', 'NoModificationAllowedError');
        return writable;
      },
    };
    const docs = {
      getDirectoryHandle: async () => {
        throw new DOMException('not a directory', 'NotFoundError');
      },
      getFileHandle: async (_name: string, opts?: { create?: boolean }) => {
        if (!opts?.create) throw new DOMException('not created yet', 'NotFoundError');
        return file;
      },
    };
    const root = {
      getDirectoryHandle: async (name: string) => (name === 'Documents' ? docs : root),
      getFileHandle: async () => {
        throw new Error('file is not in this directory');
      },
      removeEntry: async () => {},
    } as unknown as OpfsDirLike;
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => root),
      new OpfsFs(root as unknown as FileSystemDirectoryHandle),
    );
    const entry = {
      guestPath: 'C:\\Users\\user\\Documents\\a.flp',
      path: 'Users/user/Documents/a.flp',
      size: 3,
      modified: 0,
    };
    const id = await files.importFile(entry, new File([Uint8Array.of(1, 2, 3)], 'a.flp'), () => {});
    expect(attempts).toBe(3);
    expect(written.flatMap((part) => [...part])).toEqual([1, 2, 3]);
    expect(files.entry(id)).toEqual(entry);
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
      { exists: async () => false, move: async () => '', write: async () => {} },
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
        write: async () => {},
      },
    );
    const oldGuest = 'C:\\Users\\user\\Documents\\a.flp';
    const id = files.register({ guestPath: oldGuest, path: 'Users/user/Documents/a.flp', size: 3, modified: 0 });
    const moved = await files.move(files.entry(id)!, 'C:\\Users\\user\\Documents\\b.flp', 'Users/user/Documents/b.flp');
    expect(moved).toBe(false);
    expect(files.byGuestPath(oldGuest)).toBeUndefined();
    expect(files.entry(id)).toBeUndefined();
  });

  it('a file the person picks from the computer takes a free name, so an OPFS file of the same name keeps its bytes', async () => {
    const written: string[] = [];
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => ({}) as OpfsDirLike),
      {
        exists: async (path: string) => path === '/Users/user/Downloads/a.flp',
        move: async () => '',
        write: async (path: string) => {
          written.push(path);
        },
      },
    );
    const place = await files.freeGuestPath('C:\\Users\\user\\Downloads\\a.flp', [
      'Users',
      'user',
      'Downloads',
      'a.flp',
    ]);
    expect(place.guestPath).toBe('C:\\Users\\user\\Downloads\\a (2).flp');
    await files.importFile(
      { guestPath: place.guestPath, path: place.parts.join('/'), size: 3, modified: 0 },
      new File([Uint8Array.of(1, 2, 3)], 'a.flp'),
      () => {},
    );
    expect(written).toEqual(['/Users/user/Downloads/a (2).flp']);
  });

  it('does not truncate an existing Save target or overwrite it during a browser Open', async () => {
    const mem = memoryStore();
    const path = 'Users/user/Downloads/Song.flp';
    const guestPath = 'C:\\Users\\user\\Downloads\\Song.flp';
    const original = await mem.store.open(path, true);
    original.write(Uint8Array.of(17, 19), { at: 0 });
    original.close();
    let visible = true;
    const write = vi.fn(async () => {});
    const files = new OpfsUserFiles(mem.store, { exists: async () => visible, move: async () => '', write });
    files.reserveSave(guestPath, path);
    const entry = { guestPath, path, size: 0, modified: 0 };
    await expect(files.importFile(entry, new File([Uint8Array.of(2)], 'Song.flp'), () => {})).rejects.toThrow(
      'already exists',
    );
    expect(write).not.toHaveBeenCalled();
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

  it('a create of a file that is already mounted keeps its entry when the open fails: the file is still in OPFS', async () => {
    const mem = memoryStore();
    let refuse = false;
    const files = new OpfsUserFiles(
      {
        open: async (path, create) => {
          if (refuse) throw new DOMException('held', 'NoModificationAllowedError');
          return mem.store.open(path, create);
        },
        remove: (path) => mem.store.remove(path),
      },
      { exists: async () => false, move: async () => '', write: async () => {} },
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
        open: async (path, create) => {
          if (refuse) throw new DOMException('held', 'NoModificationAllowedError');
          return mem.store.open(path, create);
        },
        remove: (path) => mem.store.remove(path),
      },
      { exists: async () => false, move: async () => '', write: async () => {} },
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
        write: async () => {},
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

describe('OpfsUserFiles: an entry follows its open file (size and time)', () => {
  it('a write, a truncate, a write past the end and a close each set the size and the time the entry reports', async () => {
    const { store } = memoryStore();
    const files = new OpfsUserFiles(store, { exists: async () => false, move: async () => '', write: async () => {} });
    const guestPath = 'C:\\Users\\user\\Documents\\a.flp';
    const path = 'Users/user/Documents/a.flp';
    const id = await files.create({ guestPath, path, size: 0, modified: 0 });
    expect(files.entry(id)).toMatchObject({ size: 0 });

    expect(files.transfer(path, 0, Uint8Array.of(1, 2, 3), true)).toBe(true);
    expect(files.entry(id)).toMatchObject({ size: 3 });
    const written = files.entry(id)!.modified;
    expect(written).toBeGreaterThan(0);

    files.truncate(path, 1);
    expect(files.entry(id)).toMatchObject({ size: 1 });

    expect(files.transfer(path, 5, Uint8Array.of(9, 9), true)).toBe(true);
    expect(files.entry(id)).toMatchObject({ size: 7 });

    files.close(path);
    expect(files.pool.isOpen(path)).toBe(false);
    expect(files.entry(id)).toMatchObject({ guestPath, size: 7 });
    expect(files.entry(id)!.modified).toBeGreaterThanOrEqual(written);
  });
});
