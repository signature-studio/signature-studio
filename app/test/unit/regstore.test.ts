import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRegState, REG_STATE_FILE, type SavedRecords } from '../../src/engine/regstore.ts';
import { recordBytes, utf16Bytes } from '../../src/engine/recent.ts';
import { REG_OP } from '../../src/engine/reg-journal.ts';
import { deferred } from './helpers/deferred.ts';

// the saved registry's file as the browser gives it through createSyncAccessHandle: `modes` says for each access in turn whether its getSize throws
// (InvalidStateError: the handle is no longer valid), the last mode repeats. The bytes of the file are `file.data`.
class DomErr extends Error {
  constructor(name: string, message = name) {
    super(message);
    this.name = name;
  }
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

type Mode = 'ok' | 'broken' | 'short' | 'stalled-write';
interface Handle {
  closed: boolean;
  getSize(): number;
  read(buf: Uint8Array, o: { at: number }): number;
  write(buf: Uint8Array, o: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

/** the registry folder (/ss/state) in memory. `failWritable` makes a writable (the whole-file write of hkcu.log or of a user file) move half of its bytes and then fail before it is closed: nothing is committed, as with an interrupted write */
function fakeFile(modes: Mode[], data: Uint8Array) {
  const file = { data, open: 0 };
  const files = new Map<string, { data: Uint8Array; open: number }>([[REG_STATE_FILE, file]]);
  const handles: Handle[] = [];
  /** `quotaWrites`: how many writes of an access handle move half of their bytes and then fail (QuotaExceededError), as a full disk does */
  const faults = { failWritable: false, quotaWrites: 0 };
  const access = (f: { data: Uint8Array; open: number }): Handle => {
    const mode = modes[Math.min(handles.length, modes.length - 1)] ?? 'ok';
    const put = (part: Uint8Array, at: number): void => {
      const next = new Uint8Array(Math.max(f.data.length, at + part.length));
      next.set(f.data);
      next.set(part, at);
      f.data = next;
    };
    f.open++;
    let open = true;
    const h: Handle = {
      closed: false,
      getSize() {
        if (mode === 'broken') throw new DomErr('InvalidStateError', 'getSize failed');
        return f.data.length;
      },
      read(buf, o) {
        const part = f.data.subarray(o.at, o.at + (mode === 'short' ? Math.min(1024, buf.length) : buf.length));
        buf.set(part);
        return part.length;
      },
      write(buf, o) {
        if (mode === 'stalled-write' && o.at > data.length) return 0;
        if (faults.quotaWrites > 0) {
          faults.quotaWrites--;
          put(buf.subarray(0, buf.length >> 1), o.at);
          throw new DomErr('QuotaExceededError', 'the disk is full');
        }
        const part = mode === 'short' || mode === 'stalled-write' ? buf.subarray(0, 1024) : buf;
        put(part, o.at);
        return part.length;
      },
      truncate(size) {
        f.data = f.data.slice(0, size);
      },
      flush() {
        /* the bytes are in the file already */
      },
      close() {
        if (open) {
          open = false;
          f.open--;
        }
        h.closed = true;
      },
    };
    handles.push(h);
    return h;
  };
  const dir = {
    getDirectoryHandle: async () => dir,
    getFileHandle: async (name: string, o?: { create?: boolean }) => {
      let f = files.get(name);
      if (!f) {
        if (!o?.create) throw new DomErr('NotFoundError', name);
        f = { data: new Uint8Array(0), open: 0 };
        files.set(name, f);
      }
      const target = f;
      return {
        createSyncAccessHandle: async () => access(target),
        createWritable: async () => {
          if (target.open > 0) throw new DomErr('NoModificationAllowedError', name);
          const parts: Uint8Array[] = [];
          return {
            write: async (chunk: Uint8Array) => {
              if (faults.failWritable) {
                parts.push(chunk.slice(0, chunk.length >> 1));
                throw new DomErr('QuotaExceededError', 'the disk is full');
              }
              parts.push(chunk.slice());
            },
            close: async () => {
              target.data = concat(parts);
            },
            abort: async () => {},
          };
        },
      };
    },
    removeEntry: async (name: string) => {
      if (!files.delete(name)) throw new DomErr('NotFoundError', name);
    },
  };
  return { file, files, faults, handles, root: { getDirectory: async () => dir } };
}

const value = (name: string, text: string): Uint8Array =>
  recordBytes(REG_OP.value, 'Software\\Example', name, 1, utf16Bytes(text));

const savedBytes = (s: SavedRecords): Uint8Array => {
  const out = new Uint8Array(s.length);
  s.copyTo(out, 0);
  return out;
};

/** an OPFS tree in memory: `failWrites` makes every write move half of its bytes and then fail (an interrupted write; a whole-file write commits nothing); `locks` is how many access handles or writables a file refuses first; `open` counts the access handles that are open; `badRange` is a span of the bytes that a read cannot give; `bytesRead` counts what the handles read */
interface MemWritable {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
interface MemFile {
  kind: 'file';
  name: string;
  data: Uint8Array;
  reportedSize?: number;
  locks: number;
  open: number;
  badRange?: [number, number];
  bytesRead: number;
  createSyncAccessHandle(): Promise<Handle>;
  createWritable(): Promise<MemWritable>;
  getFile(): Promise<File>;
}
interface MemDir {
  kind: 'directory';
  children: Map<string, MemDir | MemFile>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<MemDir>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<MemFile>;
  removeEntry(name: string): Promise<void>;
  entries(): AsyncIterable<[string, MemDir | MemFile]>;
}
function opfsTree() {
  const tree = { failWrites: false };
  const mkFile = (init: Uint8Array, name: string, reportedSize?: number): MemFile => {
    const f: MemFile = {
      kind: 'file',
      name,
      data: init,
      ...(reportedSize === undefined ? {} : { reportedSize }),
      locks: 0,
      open: 0,
      bytesRead: 0,
      async createSyncAccessHandle() {
        if (f.locks > 0) {
          f.locks--;
          throw new DomErr('NoModificationAllowedError', 'locked by previous worker');
        }
        const apply = (part: Uint8Array, at: number): void => {
          const next = new Uint8Array(Math.max(f.data.length, at + part.length));
          next.set(f.data);
          next.set(part, at);
          f.data = next;
        };
        f.open++;
        let open = true;
        const h: Handle = {
          closed: false,
          getSize: () => f.reportedSize ?? f.data.length,
          read(buf, o) {
            if (f.badRange && o.at < f.badRange[1] && o.at + buf.length > f.badRange[0]) return 0;
            const n = Math.max(0, Math.min(buf.length, f.data.length - o.at));
            buf.set(f.data.subarray(o.at, o.at + n));
            f.bytesRead += n;
            return n;
          },
          write(buf, o) {
            if (tree.failWrites) {
              apply(buf.subarray(0, buf.length >> 1), o.at);
              throw new DomErr('QuotaExceededError', 'the disk is full');
            }
            apply(buf, o.at);
            return buf.length;
          },
          truncate(size) {
            f.data = f.data.slice(0, size);
          },
          flush() {},
          close() {
            if (open) {
              open = false;
              f.open--;
            }
            h.closed = true;
          },
        };
        return h;
      },
      async createWritable() {
        if (f.locks > 0) {
          f.locks--;
          throw new DomErr('NoModificationAllowedError', 'locked by previous worker');
        }
        if (f.open > 0) throw new DomErr('NoModificationAllowedError', name);
        const parts: Uint8Array[] = [];
        return {
          async write(chunk) {
            if (tree.failWrites) {
              parts.push(chunk.slice(0, chunk.length >> 1));
              throw new DomErr('QuotaExceededError', 'the disk is full');
            }
            parts.push(chunk.slice());
          },
          async close() {
            f.data = concat(parts);
          },
          async abort() {},
        };
      },
      async getFile() {
        const file = new File([f.data.slice()], f.name, { lastModified: 123 });
        if (f.reportedSize !== undefined) Object.defineProperty(file, 'size', { value: f.reportedSize });
        return file;
      },
    };
    return f;
  };
  const mkDir = (): MemDir => {
    const d: MemDir = {
      kind: 'directory',
      children: new Map(),
      async getDirectoryHandle(name, o) {
        let c = d.children.get(name);
        if (!c) {
          if (!o?.create) throw new DomErr('NotFoundError', name);
          c = mkDir();
          d.children.set(name, c);
        }
        if (c.kind !== 'directory') throw new DomErr('TypeMismatchError', name);
        return c;
      },
      async getFileHandle(name, o) {
        let c = d.children.get(name);
        if (!c) {
          if (!o?.create) throw new DomErr('NotFoundError', name);
          c = mkFile(new Uint8Array(0), name);
          d.children.set(name, c);
        }
        if (c.kind !== 'file') throw new DomErr('TypeMismatchError', name);
        return c;
      },
      async removeEntry(name) {
        if (!d.children.delete(name)) throw new DomErr('NotFoundError', name);
      },
      async *entries() {
        for (const entry of d.children.entries()) yield entry;
      },
    };
    return d;
  };
  const root = mkDir();
  /** a file at a path under the root (its folders are made); `data` is its content, `reportedSize` what its handle says it holds */
  const put = (path: string, data: Uint8Array, reportedSize?: number): MemFile => {
    const parts = path.split('/');
    let d = root;
    for (const p of parts.slice(0, -1)) {
      let c = d.children.get(p) as MemDir | undefined;
      if (!c) {
        c = mkDir();
        d.children.set(p, c);
      }
      d = c;
    }
    const name = parts[parts.length - 1]!;
    const f = mkFile(data, name, reportedSize);
    d.children.set(name, f);
    return f;
  };
  const get = (path: string): MemFile | MemDir | undefined => {
    let c: MemDir | MemFile | undefined = root;
    for (const p of path.split('/')) {
      if (!c || c.kind !== 'directory') return undefined;
      c = c.children.get(p);
    }
    return c;
  };
  return { root, tree, put, get, storage: { getDirectory: async () => root } };
}

/** the operation and the key of each record of saved bytes, read the way the guest reads them: a record's payload is skipped, whatever its op */
const replayedKeys = (bytes: Uint8Array): [number, string][] => {
  const keys: [number, string][] = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = (): number | null => {
    if (at + 4 > bytes.length) return null;
    const v = dv.getUint32(at, true);
    at += 4;
    return v;
  };
  while (at < bytes.length) {
    const op = bytes[at++]!;
    const kl = u32();
    if (kl === null || at + kl > bytes.length) break;
    const key = new TextDecoder('utf-16le').decode(bytes.subarray(at, at + kl));
    at += kl;
    const nl = u32();
    if (nl === null || at + nl > bytes.length) break;
    at += nl;
    if (u32() === null) break;
    const dl = u32();
    if (dl === null || at + dl > bytes.length) break;
    at += dl;
    keys.push([op, key]);
  }
  return keys;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('regstore: partial journal transfers', () => {
  const blob = Uint8Array.from({ length: 4096 }, (_, i) => (i * 7) & 255);
  const record = recordBytes(REG_OP.value, 'Software\\Synthetic', 'Blob', 3, blob);

  it('flushes the complete binary record and reads it back across short transfers', async () => {
    const { file, root } = fakeFile(['short'], new Uint8Array(0));
    vi.stubGlobal('navigator', { storage: root });
    const state = await openRegState(vi.fn());
    expect(state.put(record)).toBe(true);
    expect(file.data).toEqual(record);
    state.close();
    const reopened = await openRegState(vi.fn());
    expect(savedBytes(reopened.saved)).toEqual(record);
    reopened.close();
  });

  it('releases the saved records after the start-up replay, and the journal keeps persisting (put, reopen)', async () => {
    const original = value('Theme', 'Ash');
    const { file, root } = fakeFile(['ok'], original);
    vi.stubGlobal('navigator', { storage: root });
    const state = await openRegState(vi.fn());
    expect(state.saved.length).toBeGreaterThan(0);
    state.releaseSaved();
    expect(state.saved.length).toBe(0);
    expect(state.put(record)).toBe(true);
    expect(file.data.slice(-record.length)).toEqual(record);
    state.close();
    const reopened = await openRegState(vi.fn());
    expect(reopened.saved.length).toBeGreaterThan(original.length);
    reopened.close();
  });

  it('rolls an incomplete append back without replacing an existing value', async () => {
    const original = value('Theme', 'Ash');
    const { file, root } = fakeFile(['stalled-write', 'ok'], original);
    vi.stubGlobal('navigator', { storage: root });
    const state = await openRegState(vi.fn());
    expect(state.put(record)).toBe(false);
    expect(state.bytes).toBe(original.length);
    expect(file.data).toEqual(original);
    state.close();
    const reopened = await openRegState(vi.fn());
    expect(savedBytes(reopened.saved)).toEqual(original);
    reopened.close();
  });
});

describe('regstore: a failed write is reported, and the store goes on (WEB-07)', () => {
  it('a journal append that the disk refuses is cut back and reported: that change is not kept, and the next one is', async () => {
    const original = value('Theme', 'Ash');
    const { file, faults, root } = fakeFile(['ok'], original);
    vi.stubGlobal('navigator', { storage: root });
    const reported: string[] = [];
    const state = await openRegState(vi.fn(), (m) => reported.push(m));
    faults.quotaWrites = 1;
    expect(state.put(value('Theme', 'Oak'))).toBe(false);
    expect(file.data).toEqual(original);
    expect(state.bytes).toBe(original.length);
    expect(reported).toEqual([expect.stringContaining('the registry append failed; the change is not kept')]);
    expect(state.put(value('Theme', 'Ink'))).toBe(true);
    state.close();
    const reopened = await openRegState(vi.fn());
    expect(savedBytes(reopened.saved)).toEqual(value('Theme', 'Ink'));
    reopened.close();
  });

  it('a profile file that cannot be written is reported with its path and keeps its old bytes; the next write to it is kept', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const log = vi.fn();
    const reported: string[] = [];
    const s = await openRegState(log, (m) => reported.push(m));
    s.releaseSaved();
    t.tree.failWrites = true;
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([9, 9, 9, 9]))),
    ).toBe(true);
    await s.flush();
    expect(keep.data).toEqual(Uint8Array.from([1, 2, 3]));
    expect(reported).toEqual([expect.stringContaining('OPFS profile sync failed for /Users/user/Documents/keep.txt')]);
    expect(log).not.toHaveBeenCalled();
    t.tree.failWrites = false;
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([4, 5]))),
    ).toBe(true);
    await s.flush();
    expect(keep.data).toEqual(Uint8Array.from([4, 5]));
    expect(reported).toHaveLength(1);
    s.close();
  });

  it('a report that throws does not stop the store: the next profile write is still made', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn(), () => {
      throw new Error('the page is gone');
    });
    s.releaseSaved();
    t.tree.failWrites = true;
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([9]))),
    ).toBe(true);
    await s.flush();
    t.tree.failWrites = false;
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([4, 5]))),
    ).toBe(true);
    await expect(s.flush()).resolves.toBeUndefined();
    expect(keep.data).toEqual(Uint8Array.from([4, 5]));
    s.close();
  });

  it('a profile change keeps the mounted entries in step with OPFS: a made directory and a written file are mounted, a file whose handle is open is written, and a removed file is forgotten', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    s.releaseSaved();
    const files = s.userFiles;
    await files.pool.open('Users/user/Documents/keep.txt');
    const dirRec = recordBytes(REG_OP.dirMake, 'C:\\Users\\user\\Projects', '', 0, new Uint8Array(0));
    expect(s.put(dirRec)).toBe(true);
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([4, 5]))),
    ).toBe(true);
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Projects\\new.txt', '', 0, Uint8Array.from([7, 8, 9]))),
    ).toBe(true);
    await s.flush();
    expect(keep.data).toEqual(Uint8Array.from([4, 5]));
    expect(files.pool.isOpen('Users/user/Documents/keep.txt')).toBe(false);
    expect(files.byGuestPath('C:\\Users\\user\\Projects')).toMatchObject({ size: null, path: 'Users/user/Projects' });
    expect(files.byGuestPath('C:\\Users\\user\\Projects\\new.txt')).toMatchObject({
      size: 3,
      path: 'Users/user/Projects/new.txt',
    });
    expect(files.byGuestPath('C:\\Users\\user\\Documents\\keep.txt')).toMatchObject({ size: 2 });
    expect(s.put(recordBytes(REG_OP.fileDel, 'C:\\Users\\user\\Projects\\new.txt', '', 0, new Uint8Array(0)))).toBe(
      true,
    );
    await s.flush();
    expect(files.byGuestPath('C:\\Users\\user\\Projects\\new.txt')).toBeUndefined();
    expect(files.byGuestPath('C:\\Users\\user\\Projects')).toMatchObject({ size: null });
    s.close();
  });

  it('a profile file write at the path of a new file whose background save runs keeps the written bytes: the save lands first, and its bytes do not come back', async () => {
    const t = opfsTree();
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    s.releaseSaved();
    const files = s.userFiles;
    const path = 'Users/user/Documents/late.bin';
    await files.create({ guestPath: 'C:\\Users\\user\\Documents\\late.bin', path, size: 0, modified: 0 });
    expect(files.transfer(path, 0, Uint8Array.from([1, 2, 3]), true)).toBe(true);
    let open!: () => void;
    const gate = new Promise<void>((go) => (open = go));
    const real = files.pool.using.bind(files.pool);
    const spy = vi
      .spyOn(files.pool, 'using')
      .mockImplementation(((p: string, use: () => unknown) =>
        gate.then(() => real(p, use))) as typeof files.pool.using);
    await files.close(path, true);
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\late.bin', '', 0, Uint8Array.from([4, 5]))),
    ).toBe(true);
    // the write waits for the save (held): a write that did not wait would land here, before the save
    await new Promise((go) => setTimeout(go, 20));
    spy.mockRestore();
    open();
    await s.flush();
    expect((t.get(path) as { data: Uint8Array }).data).toEqual(Uint8Array.from([4, 5]));
    expect(files.byGuestPath('C:\\Users\\user\\Documents\\late.bin')).toMatchObject({ size: 2 });
    s.close();
  });

  it('drains a queued folder deletion and recreation before creating a streamed file at the reused path', async () => {
    const t = opfsTree();
    const dir = 'C:\\Users\\user\\Reused';
    const path = 'Users/user/Reused/new.flp';
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    const { userFiles: files } = s;
    const record = (op: number): Uint8Array => recordBytes(op, dir, '', 0, new Uint8Array(0));
    expect(s.put(record(REG_OP.dirMake))).toBe(true);
    await s.flush();
    const user = t.get('Users/user') as MemDir;
    const remove = user.removeEntry.bind(user);
    const removing = deferred();
    const resume = deferred();
    vi.spyOn(user, 'removeEntry').mockImplementationOnce(async (name) => {
      removing.resolve();
      await resume.promise;
      await remove(name);
    });
    expect(s.put(record(REG_OP.fileDel))).toBe(true);
    expect(s.put(record(REG_OP.dirMake))).toBe(true);
    const create = files.mutate(() => files.create({ guestPath: `${dir}\\new.flp`, path, size: 0, modified: 1 }));
    await removing.promise;
    expect(t.get(path)).toBeUndefined();
    resume.resolve();
    const id = await create;
    await files.mutate(async () => {
      const stage = await files.stage(path, false);
      expect(await files.pool.using(stage, () => files.transfer(stage, 0, Uint8Array.of(42), true))).toBe(true);
      await files.close(path, true);
    });
    await s.flush();
    expect(t.get(path)).toMatchObject({ data: Uint8Array.of(42) });
    expect(files.entry(id)).toMatchObject({ size: 1 });
    s.close();
  });

  it('drains pending nested dirMake records before streaming a directory move, without recreating the old tree', async () => {
    const t = opfsTree();
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    const { userFiles: files } = s;
    const user = t.get('Users/user') as MemDir;
    const getDir = user.getDirectoryHandle.bind(user);
    vi.spyOn(user, 'getDirectoryHandle').mockImplementation(async (name, opts) => {
      const d = await getDir(name, opts);
      return name !== 'Old'
        ? d
        : Object.assign(d, {
            async move(dest: MemDir, leaf: string) {
              dest.children.set(leaf, d);
              user.children.delete(name);
            },
          });
    });
    const old = 'C:\\Users\\user\\Old';
    const next = 'C:\\Users\\user\\New';
    const rec = (path: string): Uint8Array => recordBytes(REG_OP.dirMake, path, '', 0, new Uint8Array(0));
    expect(s.put(rec(old))).toBe(true);
    expect(s.put(rec(`${old}\\Nested`))).toBe(true);
    const path = 'Users/user/Old/Nested/host.flp';
    const id = files.mutate(async () => {
      const id = await files.create({ guestPath: `${old}\\Nested\\host.flp`, path, size: 0, modified: 1 });
      const stage = await files.stage(path, false);
      expect(await files.pool.using(stage, () => files.transfer(stage, 0, Uint8Array.of(7), true))).toBe(true);
      await files.close(path, true);
      return id;
    });
    expect(await files.mutate(() => files.move(files.byGuestPath(old)!, next, 'Users/user/New'))).toBe(true);
    expect(s.put(rec(next))).toBe(true);
    expect(s.put(rec(`${next}\\Nested`))).toBe(true);
    await s.flush();
    expect(t.get('Users/user/Old')).toBeUndefined();
    expect(files.byGuestPath(`${old}\\Nested`)).toBeUndefined();
    expect(t.get('Users/user/New/Nested/host.flp')).toMatchObject({ data: Uint8Array.of(7) });
    expect(files.entry(await id)).toMatchObject({ guestPath: `${next}\\Nested\\host.flp`, size: 1 });
    s.close();
  });

  it('keeps the previous project when the OPFS writable fails during publication', async () => {
    const t = opfsTree();
    vi.stubGlobal('navigator', { storage: t.storage });
    const state = await openRegState(vi.fn());
    const { userFiles: files } = state;
    const path = 'Users/user/Song.flp';
    const old = Uint8Array.of(1, 2, 3, 4);
    const replacement = Uint8Array.of(5, 6);
    t.put(path, old.slice());
    const id = files.register({ guestPath: 'C:\\Users\\user\\Song.flp', path, size: old.length, modified: 1 });
    const original = t.get(path) as MemFile;
    const stage = await files.mutate(() => files.stage(path, true));
    await files.pool.using(stage, () => files.transfer(stage, 0, replacement, true));
    t.tree.failWrites = true;
    await expect(files.close(path, true)).rejects.toThrow('the disk is full');
    expect(original.data).toEqual(old);
    expect(files.entry(id)).toMatchObject({ size: old.length, modified: 1 });
    t.tree.failWrites = false;
    await expect(files.close(path, true)).rejects.toThrow('the save failed');
    expect(original.data).toEqual(old);
    const resumed = await files.mutate(() => files.stage(path, false));
    await files.pool.using(resumed, () => files.transfer(resumed, 0, replacement, true));
    await files.close(path, true);
    expect(original.data).toEqual(replacement);
    expect(t.get(stage)).toBeUndefined();
    state.close();
  });
});

describe('regstore: the saved registry when the file cannot be read', () => {
  it('closes a handle whose getSize fails, asks for the file again, and keeps the saved records', async () => {
    const saved = value('Theme', 'Ash');
    const { file, handles, root } = fakeFile(['broken', 'ok'], saved);
    vi.stubGlobal('navigator', { storage: root });
    const logs: [string, string][] = [];
    const state = await openRegState((level, text) => logs.push([level, text]));
    expect(state).not.toBeNull();
    expect(savedBytes(state!.saved)).toEqual(saved);
    expect(state?.bytes).toBe(saved.length);
    expect(handles.length).toBe(2);
    expect(handles[0]?.closed).toBe(true);
    expect(logs.some(([level, text]) => level === 'info' && text.includes('asked again'))).toBe(true);
    expect(logs.some(([level]) => level === 'warn')).toBe(false);
    expect(file.data).toEqual(saved);
  });

  it('throws (and never falls back to volatile state) when no access handle can be read', async () => {
    vi.useFakeTimers();
    const { handles, root } = fakeFile(['broken'], value('Theme', 'Ash'));
    vi.stubGlobal('navigator', { storage: root });
    const logs: [string, string][] = [];
    const opened = openRegState((level, text) => logs.push([level, text]));
    const caught = opened.then(
      () => null,
      (err: unknown) => err,
    );
    await vi.runAllTimersAsync();
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('getSize failed');
    expect(handles.length).toBeGreaterThan(1);
    expect(handles.every((h) => h.closed)).toBe(true);
    expect(logs).toContainEqual(['warn', expect.stringContaining('OPFS persistent registry store failed')]);
  });

  it('throws when OPFS is absent (no volatile fallback)', async () => {
    vi.stubGlobal('navigator', {});
    const logs: [string, string][] = [];
    await expect(openRegState((level, text) => logs.push([level, text]))).rejects.toThrow(
      'OPFS persistent storage is required',
    );
    expect(logs).toContainEqual(['warn', expect.stringContaining('OPFS persistent storage is required')]);
  });

  it('stores profile file/dir records directly under OPFS /Users/user/... and replays them on next open', async () => {
    interface MemFile {
      kind: 'file';
      data: Uint8Array;
      createSyncAccessHandle(): Promise<Handle>;
      createWritable(): Promise<{
        write(chunk: Uint8Array): Promise<void>;
        close(): Promise<void>;
        abort(): Promise<void>;
      }>;
      getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; size: number; lastModified: number }>;
    }
    interface MemDir {
      kind: 'directory';
      children: Map<string, MemDir | MemFile>;
      getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<MemDir>;
      getFileHandle(name: string, o?: { create?: boolean }): Promise<MemFile>;
      removeEntry(name: string): Promise<void>;
      entries(): AsyncIterable<[string, MemDir | MemFile]>;
    }
    const mkFile = (init = new Uint8Array(0)): MemFile => {
      const f: MemFile = {
        kind: 'file',
        data: init,
        async createSyncAccessHandle() {
          return {
            closed: false,
            getSize: () => f.data.length,
            read(buf, o) {
              buf.set(f.data.subarray(o.at, o.at + buf.length));
              return buf.length;
            },
            write(buf, o) {
              const next = new Uint8Array(Math.max(f.data.length, o.at + buf.length));
              next.set(f.data);
              next.set(buf, o.at);
              f.data = next;
              return buf.length;
            },
            truncate(size) {
              f.data = f.data.slice(0, size);
            },
            flush() {},
            close() {},
          };
        },
        async createWritable() {
          const parts: Uint8Array[] = [];
          return {
            async write(chunk) {
              parts.push(chunk.slice());
            },
            async close() {
              f.data = concat(parts);
            },
            async abort() {},
          };
        },
        async getFile() {
          return {
            size: f.data.length,
            lastModified: 123,
            async arrayBuffer() {
              return f.data.slice().buffer;
            },
          };
        },
      };
      return f;
    };
    const mkDir = (): MemDir => {
      const d: MemDir = {
        kind: 'directory',
        children: new Map(),
        async getDirectoryHandle(name, o) {
          let c = d.children.get(name);
          if (!c) {
            if (!o?.create) throw new DomErr('NotFoundError', name);
            c = mkDir();
            d.children.set(name, c);
          }
          if (c.kind !== 'directory') throw new DomErr('TypeMismatchError', name);
          return c;
        },
        async getFileHandle(name, o) {
          let c = d.children.get(name);
          if (!c) {
            if (!o?.create) throw new DomErr('NotFoundError', name);
            c = mkFile();
            d.children.set(name, c);
          }
          if (c.kind !== 'file') throw new DomErr('TypeMismatchError', name);
          return c;
        },
        async removeEntry(name) {
          if (!d.children.delete(name)) throw new DomErr('NotFoundError', name);
        },
        async *entries() {
          for (const entry of d.children.entries()) yield entry;
        },
      };
      return d;
    };

    const rootDir = mkDir();
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => rootDir } });
    const logs: [string, string][] = [];
    const s1 = await openRegState((level, text) => logs.push([level, text]));
    s1.releaseSaved();
    const regRec = value('Theme', 'Ash');
    const dirRec = recordBytes(
      REG_OP.dirMake,
      'C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data',
      '',
      0,
      new Uint8Array(0),
    );
    const fileRec = recordBytes(
      REG_OP.filePut,
      'C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data\\ir.wav',
      '',
      0,
      Uint8Array.from([1, 2, 3, 4]),
    );
    const topFileRec = recordBytes(REG_OP.filePut, 'C:\\Projects\\song.flp', '', 0, Uint8Array.from([9, 8, 7]));
    const delTargetRec = recordBytes(
      REG_OP.filePut,
      'C:\\Users\\user\\Documents\\temp.txt',
      '',
      0,
      Uint8Array.from([5, 6]),
    );
    const delRec = recordBytes(REG_OP.fileDel, 'C:\\Users\\user\\Documents\\temp.txt', '', 0, new Uint8Array(0));
    const badDriveRec = recordBytes(REG_OP.filePut, 'D:\\outside\\secret.bin', '', 0, Uint8Array.from([1]));
    expect(s1.put(regRec)).toBe(true);
    expect(s1.put(dirRec)).toBe(true);
    expect(s1.put(fileRec)).toBe(true);
    expect(s1.put(topFileRec)).toBe(true);
    expect(s1.put(delTargetRec)).toBe(true);
    expect(s1.put(delRec)).toBe(true);
    expect(s1.put(badDriveRec)).toBe(false);
    expect(logs.some(([level, text]) => level === 'warn' && text.includes('outside C:\\'))).toBe(true);
    // Overwrite with shorter content: the whole new content replaces the old one
    expect(
      s1.put(
        recordBytes(
          REG_OP.filePut,
          'C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data\\ir.wav',
          '',
          0,
          Uint8Array.from([42, 43]),
        ),
      ),
    ).toBe(true);
    await s1.flush();
    // hkcu.log holds ONLY the HKCU registry record (not the file payload)
    expect(s1.bytes).toBe(regRec.length);
    s1.close();

    // Real OPFS contains updated ir.wav + /Projects/song.flp and removed temp.txt
    const users = rootDir.children.get('Users') as MemDir;
    const user = users.children.get('user') as MemDir;
    expect(user.children.has('Documents')).toBe(true);
    expect(user.children.has('Downloads')).toBe(true);
    const docs = user.children.get('Documents') as MemDir;
    expect(docs.children.has('temp.txt')).toBe(false);
    const il = docs.children.get('Image-Line') as MemDir;
    const fc = il.children.get('Fruity Convolver') as MemDir;
    const dataDir = fc.children.get('Data') as MemDir;
    const ir = dataDir.children.get('ir.wav') as MemFile;
    expect(ir.data).toEqual(Uint8Array.from([42, 43]));
    const projects = rootDir.children.get('Projects') as MemDir;
    expect((projects.children.get('song.flp') as MemFile).data).toEqual(Uint8Array.from([9, 8, 7]));

    // Reopening replays HKCU bytes and mounts the visible OPFS metadata separately.
    const s2 = await openRegState((level, text) => logs.push([level, text]));
    expect(replayedKeys(savedBytes(s2.saved))).toEqual([[REG_OP.value, 'Software\\Example']]);
    expect(s2.userFiles.byGuestPath('C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data')?.size).toBeNull();
    expect(
      s2.userFiles.byGuestPath('C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data\\ir.wav')?.size,
    ).toBe(2);
    expect(s2.userFiles.byGuestPath('C:\\Projects\\song.flp')?.size).toBe(3);
    expect(s2.userFiles.byGuestPath('C:\\Users\\user\\Documents\\temp.txt')).toBeUndefined();
    expect(s2.userFiles.byGuestPath('C:\\ss\\state\\hkcu.log')).toBeUndefined();
    s2.close();
  });

  it('rewrites hkcu.log immediately on open when stale op 5..7 file records exist in hkcu.log', async () => {
    const regRec = value('Theme', 'Ash');
    const staleFile = recordBytes(
      REG_OP.filePut,
      'C:\\Users\\user\\Documents\\legacy.txt',
      '',
      0,
      Uint8Array.from([1, 2, 3, 4, 5]),
    );
    const combined = new Uint8Array(regRec.length + staleFile.length);
    combined.set(regRec, 0);
    combined.set(staleFile, regRec.length);
    const { file, root } = fakeFile(['ok'], combined);
    vi.stubGlobal('navigator', { storage: root });
    const logs: [string, string][] = [];
    const state = await openRegState((level, text) => logs.push([level, text]));
    expect(state.bytes).toBe(regRec.length);
    expect(file.data).toEqual(regRec);
    expect(savedBytes(state.saved)).toEqual(regRec);
    state.close();
  });
});

describe('regstore: the OPFS user files on replay and on write', () => {
  it('mounts metadata for empty files and more than 512 files beyond the former byte limits', async () => {
    const t = opfsTree();
    const files = Array.from({ length: 600 }, (_, i) =>
      t.put('Users/user/Documents/f' + i + '.wav', new Uint8Array(0), i === 0 ? 300 * 1048576 : 1048576),
    );
    t.put('Users/user/Documents/empty.txt', new Uint8Array(0));
    const opens = files.map((f) => vi.spyOn(f, 'createSyncAccessHandle'));
    const log = vi.fn();
    vi.stubGlobal('navigator', { storage: t.storage });
    const state = await openRegState(log);
    expect(state.saved.length).toBe(0);
    expect(state.userFiles.byGuestPath('C:\\Users\\user\\Documents\\empty.txt')?.size).toBe(0);
    expect(state.userFiles.byGuestPath('C:\\Users\\user\\Documents\\f0.wav')).toMatchObject({
      size: 300 * 1048576,
      modified: 123,
    });
    for (let i = 1; i < files.length; i++) {
      expect(state.userFiles.byGuestPath('C:\\Users\\user\\Documents\\f' + i + '.wav')?.size).toBe(1048576);
    }
    expect(opens.every((open) => open.mock.calls.length === 0)).toBe(true);
    expect(files.every((file) => file.bytesRead === 0)).toBe(true);
    expect(log.mock.calls.filter(([level]) => level === 'warn')).toEqual([]);
    state.releaseSaved();
    expect(state.userFiles.byGuestPath('C:\\Users\\user\\Documents\\f599.wav')?.size).toBe(1048576);
    state.close();
  });

  it('an interrupted write leaves the old file as it was, whole and unmixed', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const logs: [string, string][] = [];
    const s = await openRegState((level, text) => logs.push([level, text]));
    s.releaseSaved();
    t.tree.failWrites = true;
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([9, 9, 9, 9]))),
    ).toBe(true);
    await s.flush();
    t.tree.failWrites = false;
    expect(keep.data).toEqual(Uint8Array.from([1, 2, 3]));
    expect(logs).toContainEqual([
      'warn',
      expect.stringContaining('OPFS profile sync failed for /Users/user/Documents/keep.txt'),
    ]);
    s.close();

    const docs = t.get('Users/user/Documents') as MemDir;
    expect([...docs.children.keys()]).toEqual(['keep.txt']);
    const again = await openRegState(vi.fn());
    expect(savedBytes(again.saved)).toHaveLength(0);
    const mounted = again.userFiles.byGuestPath('C:\\Users\\user\\Documents\\keep.txt')!;
    await again.userFiles.pool.open(mounted.path);
    const bytes = new Uint8Array(3);
    expect(again.userFiles.transfer(mounted.path, 0, bytes, false)).toBe(true);
    expect(bytes).toEqual(Uint8Array.of(1, 2, 3));
    again.close();
  });

  it('does not acquire a lock during startup, and retries a whole-file write when locked', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    keep.locks = 1;
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    expect(keep.locks).toBe(1);
    s.releaseSaved();
    keep.locks = 1;
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([4, 5]))),
    ).toBe(true);
    await s.flush();
    expect(keep.locks).toBe(0);
    expect(keep.data).toEqual(Uint8Array.from([4, 5]));
    s.close();
  });

  it('replaces a user file as a whole, and leaves no other entry beside it', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const logs: [string, string][] = [];
    const s = await openRegState((level, text) => logs.push([level, text]));
    s.releaseSaved();
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\keep.txt', '', 0, Uint8Array.from([9, 9, 9, 9]))),
    ).toBe(true);
    await s.flush();
    expect(keep.data).toEqual(Uint8Array.from([9, 9, 9, 9]));
    expect([...(t.get('Users/user/Documents') as MemDir).children.keys()]).toEqual(['keep.txt']);
    expect(logs.filter(([level]) => level === 'warn')).toEqual([]);
    s.close();
  });

  it('replays and replaces a user file whose name begins like a temp file, and never deletes it', async () => {
    const t = opfsTree();
    const report = t.put('Users/user/Documents/.ss-tmp-report.txt', Uint8Array.from([4, 5, 6]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    expect(s.userFiles.byGuestPath('C:\\Users\\user\\Documents\\.ss-tmp-report.txt')?.size).toBe(3);
    s.releaseSaved();
    expect(
      s.put(recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\.ss-tmp-report.txt', '', 0, Uint8Array.from([7]))),
    ).toBe(true);
    await s.flush();
    expect(report.data).toEqual(Uint8Array.from([7]));
    expect((t.get('Users/user/Documents') as MemDir).children.get('.ss-tmp-report.txt')).toBe(report);
    s.close();
    const again = await openRegState(vi.fn());
    expect(again.userFiles.byGuestPath('C:\\Users\\user\\Documents\\.ss-tmp-report.txt')?.size).toBe(1);
    again.close();
  });

  it('leaves a read failure to the first actual I/O and keeps the other files available', async () => {
    const t = opfsTree();
    const bad = t.put('bad.bin', Uint8Array.of(1, 2, 3));
    bad.badRange = [1, 2];
    const ok = t.put('ok.txt', Uint8Array.of(4, 5));
    vi.stubGlobal('navigator', { storage: t.storage });
    const state = await openRegState(vi.fn());
    expect(state.userFiles.byGuestPath('C:\\bad.bin')?.size).toBe(3);
    expect(bad.open).toBe(0);
    await state.userFiles.pool.open('bad.bin');
    expect(state.userFiles.transfer('bad.bin', 0, new Uint8Array(3), false)).toBe(false);
    await state.userFiles.pool.open('ok.txt');
    const bytes = new Uint8Array(2);
    expect(state.userFiles.transfer('ok.txt', 0, bytes, false)).toBe(true);
    expect(bytes).toEqual(Uint8Array.of(4, 5));
    state.close();
    expect(bad.open).toBe(0);
    expect(ok.open).toBe(0);
  });
});

describe('regstore: the journal compaction writes hkcu.log as a whole', () => {
  const regRec = value('Theme', 'Ash');
  const staleFile = recordBytes(
    REG_OP.filePut,
    'C:\\Users\\user\\Documents\\legacy.txt',
    '',
    0,
    Uint8Array.from([1, 2, 3, 4, 5]),
  );
  const combined = new Uint8Array(regRec.length + staleFile.length);
  combined.set(regRec, 0);
  combined.set(staleFile, regRec.length);

  it('keeps hkcu.log as it was when the compaction cannot be written, and the journal goes on after it', async () => {
    const { file, faults, root } = fakeFile(['ok'], combined);
    vi.stubGlobal('navigator', { storage: root });
    faults.failWritable = true;
    const logs: [string, string][] = [];
    const state = await openRegState((level, text) => logs.push([level, text]));
    expect(file.data).toEqual(combined);
    expect(state.bytes).toBe(combined.length);
    expect(savedBytes(state.saved)).toEqual(regRec);
    expect(logs).toContainEqual(['warn', expect.stringContaining('compacting the registry failed')]);
    expect(state.put(value('Theme', 'Ink'))).toBe(true);
    state.close();

    faults.failWritable = false;
    const again = await openRegState(vi.fn());
    expect(file.data).toEqual(value('Theme', 'Ink'));
    expect(again.bytes).toBe(value('Theme', 'Ink').length);
    expect(savedBytes(again.saved)).toEqual(value('Theme', 'Ink'));
    again.close();
  });

  it('compacts hkcu.log as a whole when it holds stale file records', async () => {
    const { file, root } = fakeFile(['ok'], combined);
    vi.stubGlobal('navigator', { storage: root });
    const state = await openRegState(vi.fn());
    expect(file.data).toEqual(regRec);
    expect(state.bytes).toBe(regRec.length);
    expect(savedBytes(state.saved)).toEqual(regRec);
    state.close();
  });

  it.each([false, true])('persists queued changes in order when compaction failure is %s', async (failWritable) => {
    const { file, faults, root } = fakeFile(['ok'], new Uint8Array(0));
    vi.stubGlobal('navigator', { storage: root });
    const state = await openRegState(vi.fn());
    faults.failWritable = failWritable;
    const big = recordBytes(REG_OP.value, 'Software\\Example', 'Big', 1, new Uint8Array(1024 * 1024));
    for (let i = 0; i < 4; i++) expect(state.put(big)).toBe(true);
    const pending = [value('Theme', 'Ash'), value('Theme', 'Ink'), value('Registration', 'Registered')];
    for (const rec of pending) expect(state.put(rec)).toBe(true);
    expect(file.data.length).toBe(4 * big.length);
    await state.flush();
    expect(file.data).toEqual(concat([...Array<Uint8Array>(failWritable ? 4 : 1).fill(big), ...pending]));
    expect(state.bytes).toBe(file.data.length);
    state.close();

    faults.failWritable = false;
    const reopened = await openRegState(vi.fn());
    expect(reopened.registry).toEqual(concat([big, pending[1]!, pending[2]!]));
    reopened.close();
  });

  it('persists the change that triggers compaction at the registry limit', async () => {
    const big = recordBytes(REG_OP.value, 'Software\\Example', 'Big', 1, new Uint8Array(48 * 1024 * 1024));
    const { file, root } = fakeFile(['ok'], concat([big, big]));
    vi.stubGlobal('navigator', { storage: root });
    const state = await openRegState(vi.fn());
    const triggering = recordBytes(
      REG_OP.value,
      'Software\\Example',
      'Big',
      1,
      new Uint8Array(5 * 1024 * 1024).fill(7),
    );
    const later = value('Theme', 'Ink');
    expect(state.put(triggering)).toBe(true);
    expect(state.put(later)).toBe(true);
    expect(file.data.length).toBe(2 * big.length);
    await state.flush();
    expect(state.bytes).toBe(big.length + triggering.length + later.length);
    state.close();

    const reopened = await openRegState(vi.fn());
    expect(reopened.registry).toEqual(concat([triggering, later]));
    reopened.close();
  });

  it('a compaction that cannot be written is reported to the page through onFault (WEB-07), as the other failed writes are', async () => {
    const { faults, root } = fakeFile(['ok'], combined);
    vi.stubGlobal('navigator', { storage: root });
    faults.failWritable = true;
    const reported: string[] = [];
    const state = await openRegState(vi.fn(), (m) => reported.push(m));
    expect(reported).toEqual([
      expect.stringContaining('compacting the registry failed, and the journal is kept as it was'),
    ]);
    state.close();
  });

  it('does not compact again in this session after a failed compaction, and keeps the later changes appended', async () => {
    const { file, faults, root } = fakeFile(['ok'], combined);
    vi.stubGlobal('navigator', { storage: root });
    faults.failWritable = true;
    const logs: [string, string][] = [];
    const state = await openRegState((level, text) => logs.push([level, text]));
    expect(file.data).toEqual(combined);
    expect(state.bytes).toBe(combined.length);
    expect(logs).toContainEqual(['warn', expect.stringContaining('compacting the registry failed')]);
    faults.failWritable = false;
    const big = (fill: number): Uint8Array =>
      recordBytes(REG_OP.value, 'Software\\Example', 'Big', 1, new Uint8Array(1024 * 1024).fill(fill));
    for (let i = 0; i < 6; i++) expect(state.put(big(i))).toBe(true);
    await state.flush();
    expect(file.data.length).toBeGreaterThan(6 * 1024 * 1024);
    state.close();
  });
});

describe('regstore: save stages of an earlier session', () => {
  it('a stage that no lock holds (its session ended before the save was published or discarded) is removed at open; a stage another tab or Worker holds is kept', async () => {
    const t = opfsTree();
    t.put('ss/state/user-saves/left-by-a-reload', new Uint8Array(64));
    t.put('ss/state/user-saves/in-use-by-another-tab', new Uint8Array(64));
    const held = new Set(['ss-user-save:ss/state/user-saves/in-use-by-another-tab']);
    const locks = {
      request: async (name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => unknown) =>
        callback(options.ifAvailable && held.has(name) ? null : { name }),
    };
    vi.stubGlobal('navigator', { storage: t.storage, locks });
    const state = await openRegState(vi.fn());
    expect(t.get('ss/state/user-saves/left-by-a-reload')).toBeUndefined();
    expect(t.get('ss/state/user-saves/in-use-by-another-tab')).toBeDefined();
    state.close();
  });
});
