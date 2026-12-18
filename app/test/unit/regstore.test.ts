import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_FILE_BYTES } from '../../src/engine/filedlg.ts';
import { openRegState, REG_STATE_FILE, type SavedRecords } from '../../src/engine/regstore.ts';
import { fileRecord, recordBytes, utf16Bytes } from '../../src/engine/recent.ts';
import { REG_OP } from '../../src/engine/reg-journal.ts';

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
  getFile(): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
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
        return { size: f.reportedSize ?? f.data.length, arrayBuffer: async () => f.data.slice().buffer };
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
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\keep.txt', Uint8Array.from([9, 9, 9, 9])))).toBe(true);
    await s.flush();
    expect(keep.data).toEqual(Uint8Array.from([1, 2, 3]));
    expect(reported).toEqual([expect.stringContaining('OPFS profile sync failed for /Users/user/Documents/keep.txt')]);
    expect(log).not.toHaveBeenCalled();
    t.tree.failWrites = false;
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\keep.txt', Uint8Array.from([4, 5])))).toBe(true);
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
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\keep.txt', Uint8Array.from([9])))).toBe(true);
    await s.flush();
    t.tree.failWrites = false;
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\keep.txt', Uint8Array.from([4, 5])))).toBe(true);
    await expect(s.flush()).resolves.toBeUndefined();
    expect(keep.data).toEqual(Uint8Array.from([4, 5]));
    s.close();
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
      getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; size: number }>;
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
    const fileRec = fileRecord(
      'C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data\\ir.wav',
      Uint8Array.from([1, 2, 3, 4]),
    );
    const topFileRec = fileRecord('C:\\Projects\\song.flp', Uint8Array.from([9, 8, 7]));
    const delTargetRec = fileRecord('C:\\Users\\user\\Documents\\temp.txt', Uint8Array.from([5, 6]));
    const delRec = recordBytes(REG_OP.fileDel, 'C:\\Users\\user\\Documents\\temp.txt', '', 0, new Uint8Array(0));
    const badDriveRec = fileRecord('D:\\outside\\secret.bin', Uint8Array.from([1]));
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
        fileRecord('C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data\\ir.wav', Uint8Array.from([42, 43])),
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

    // Reopening replays HKCU registry + whole C: OPFS tree (excluding /ss and deleted temp.txt)
    const s2 = await openRegState((level, text) => logs.push([level, text]));
    const keys = replayedKeys(savedBytes(s2.saved));
    expect(keys).toContainEqual([REG_OP.value, 'Software\\Example']);
    expect(keys).toContainEqual([REG_OP.dirMake, 'C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data']);
    expect(keys).toContainEqual([
      REG_OP.filePut,
      'C:\\Users\\user\\Documents\\Image-Line\\Fruity Convolver\\Data\\ir.wav',
    ]);
    expect(keys).toContainEqual([REG_OP.filePut, 'C:\\Projects\\song.flp']);
    expect(keys.some(([, k]) => k.endsWith('temp.txt'))).toBe(false);
    expect(keys.some(([, k]) => k.toLowerCase().startsWith('c:\\ss'))).toBe(false);
    s2.close();
  });

  it('rewrites hkcu.log immediately on open when stale op 5..7 file records exist in hkcu.log', async () => {
    const regRec = value('Theme', 'Ash');
    const staleFile = fileRecord('C:\\Users\\user\\Documents\\legacy.txt', Uint8Array.from([1, 2, 3, 4, 5]));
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
  it('replays an empty user file as an empty file', async () => {
    const t = opfsTree();
    t.put('Users/user/Documents/empty.txt', new Uint8Array(0));
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    expect(replayedKeys(savedBytes(s.saved))).toContainEqual([REG_OP.filePut, 'C:\\Users\\user\\Documents\\empty.txt']);
    s.close();
  });

  it('replays a user file bigger than the old 100 MiB budget whole, copied in parts', async () => {
    const t = opfsTree();
    const size = 100 * 1024 * 1024 + 4096;
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) data[i] = (i * 31) & 255;
    t.put('Users/user/Documents/big.flp', data);
    vi.stubGlobal('navigator', { storage: t.storage });
    const logs: [string, string][] = [];
    const s = await openRegState((level, text) => logs.push([level, text]));
    const bytes = savedBytes(s.saved);
    const at = Buffer.from(bytes.buffer).indexOf(Buffer.from(data.subarray(0, 64)));
    expect(at).toBeGreaterThan(0);
    expect(Buffer.compare(Buffer.from(bytes.buffer, at, size), Buffer.from(data.buffer))).toBe(0);
    expect(logs.filter(([level]) => level === 'warn')).toEqual([]);
    s.close();
  });

  it('does not replay a file over the per-file limit, and says which one it left out', async () => {
    const t = opfsTree();
    t.put('Users/user/Documents/huge.bin', new Uint8Array(0), MAX_FILE_BYTES + 1);
    t.put('Users/user/Documents/ok.txt', Uint8Array.from([1, 2]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const logs: [string, string][] = [];
    const s = await openRegState((level, text) => logs.push([level, text]));
    const keys = replayedKeys(savedBytes(s.saved));
    expect(keys.some(([, k]) => k.endsWith('huge.bin'))).toBe(false);
    expect(keys).toContainEqual([REG_OP.filePut, 'C:\\Users\\user\\Documents\\ok.txt']);
    expect(logs).toContainEqual(['warn', expect.stringContaining('OPFS replay skips /Users/user/Documents/huge.bin')]);
    s.close();
  });

  it('an interrupted write leaves the old file as it was, whole and unmixed', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const logs: [string, string][] = [];
    const s = await openRegState((level, text) => logs.push([level, text]));
    s.releaseSaved();
    t.tree.failWrites = true;
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\keep.txt', Uint8Array.from([9, 9, 9, 9])))).toBe(true);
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
    const bytes = savedBytes(again.saved);
    expect(Buffer.from(bytes).includes(Buffer.from([1, 2, 3]))).toBe(true);
    expect(Buffer.from(bytes).includes(Buffer.from([9, 9, 9, 9]))).toBe(false);
    again.close();
  });

  it('retries a file that the previous Worker still holds, at the start and when it is written', async () => {
    const t = opfsTree();
    const keep = t.put('Users/user/Documents/keep.txt', Uint8Array.from([1, 2, 3]));
    keep.locks = 1;
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    expect(keep.locks).toBe(0);
    s.releaseSaved();
    keep.locks = 1;
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\keep.txt', Uint8Array.from([4, 5])))).toBe(true);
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
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\keep.txt', Uint8Array.from([9, 9, 9, 9])))).toBe(true);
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
    expect(replayedKeys(savedBytes(s.saved))).toContainEqual([
      REG_OP.filePut,
      'C:\\Users\\user\\Documents\\.ss-tmp-report.txt',
    ]);
    s.releaseSaved();
    expect(s.put(fileRecord('C:\\Users\\user\\Documents\\.ss-tmp-report.txt', Uint8Array.from([7])))).toBe(true);
    await s.flush();
    expect(report.data).toEqual(Uint8Array.from([7]));
    expect((t.get('Users/user/Documents') as MemDir).children.get('.ss-tmp-report.txt')).toBe(report);
    s.close();
    const again = await openRegState(vi.fn());
    expect(replayedKeys(savedBytes(again.saved))).toContainEqual([
      REG_OP.filePut,
      'C:\\Users\\user\\Documents\\.ss-tmp-report.txt',
    ]);
    again.close();
  });

  it('reads only the first and the last byte of a user file at start-up, and the bytes when the guest copies them', async () => {
    const t = opfsTree();
    const data = new Uint8Array(3 * 1024 * 1024).fill(7);
    const big = t.put('Users/user/Documents/big.flp', data);
    vi.stubGlobal('navigator', { storage: t.storage });
    const s = await openRegState(vi.fn());
    expect(s.saved.length).toBeGreaterThan(data.length);
    expect(big.bytesRead).toBe(2);
    savedBytes(s.saved);
    expect(big.bytesRead).toBe(2 + data.length);
    s.close();
  });

  it('uses getFile only for a profile handle without the sync access API', async () => {
    const t = opfsTree();
    const data = Uint8Array.of(3, 1, 4);
    const sync = t.put('sync.bin', data);
    const noSync = t.put('zz-file-only.bin', data);
    Object.defineProperty(noSync, 'createSyncAccessHandle', { value: undefined });
    const getSyncFile = vi.spyOn(sync, 'getFile');
    const getFile = vi.spyOn(noSync, 'getFile');
    vi.stubGlobal('navigator', { storage: t.storage });
    const state = await openRegState(vi.fn());
    const bytes = savedBytes(state.saved);
    const rec = fileRecord('C:\\zz-file-only.bin', data);
    expect(bytes.slice(-rec.length)).toEqual(rec);
    expect(getFile).toHaveBeenCalledOnce();
    expect(getSyncFile).not.toHaveBeenCalled();
    state.releaseSaved();
    state.close();
  });

  it('does not replay a file whose bytes cannot all be read, and says which one it left out', async () => {
    const t = opfsTree();
    t.put('Users/user/Documents/cut.bin', Uint8Array.from([1, 2, 3]), 10);
    t.put('Users/user/Documents/ok.txt', Uint8Array.from([1, 2]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const logs: [string, string][] = [];
    const s = await openRegState((level, text) => logs.push([level, text]));
    const keys = replayedKeys(savedBytes(s.saved));
    expect(keys.some(([, k]) => k.endsWith('cut.bin'))).toBe(false);
    expect(keys).toContainEqual([REG_OP.filePut, 'C:\\Users\\user\\Documents\\ok.txt']);
    expect(logs).toContainEqual(['warn', expect.stringContaining('OPFS replay skips /Users/user/Documents/cut.bin')]);
    s.close();
  });

  it('a read that fails part way through a file leaves that file out, replays the files after it, and does not fail the start', async () => {
    const t = opfsTree();
    const bad = t.put('Users/user/Documents/bad.bin', new Uint8Array(3 * 1024 * 1024).fill(3));
    bad.badRange = [1.5 * 1024 * 1024, 2 * 1024 * 1024];
    t.put('Users/user/Documents/zz-after.txt', Uint8Array.from([1, 2]));
    vi.stubGlobal('navigator', { storage: t.storage });
    const logs: [string, string][] = [];
    const s = await openRegState((level, text) => logs.push([level, text]));
    const bytes = savedBytes(s.saved);
    const keys = replayedKeys(bytes);
    expect(keys.some(([op, k]) => op === REG_OP.filePut && k.endsWith('bad.bin'))).toBe(false);
    expect(keys).toContainEqual([REG_OP.filePut, 'C:\\Users\\user\\Documents\\zz-after.txt']);
    expect(logs).toContainEqual([
      'warn',
      expect.stringContaining('OPFS replay skips /Users/user/Documents/bad.bin: 1048576 of 3145728 bytes'),
    ]);
    expect(logs).toContainEqual(['warn', 'OPFS replay copy failures: 1']);
    expect(Buffer.from(bytes).includes(Buffer.alloc(64, 3))).toBe(false);
    s.close();
  });
});

describe('regstore: the journal compaction writes hkcu.log as a whole', () => {
  const regRec = value('Theme', 'Ash');
  const staleFile = fileRecord('C:\\Users\\user\\Documents\\legacy.txt', Uint8Array.from([1, 2, 3, 4, 5]));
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
