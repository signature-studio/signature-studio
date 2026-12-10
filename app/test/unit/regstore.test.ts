import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRegState, REG_STATE_FILE } from '../../src/engine/regstore.ts';
import { fileRecord, recordBytes, utf16Bytes } from '../../src/engine/recent.ts';
import { parseRecord, REG_OP } from '../../src/engine/reg-journal.ts';

// the saved registry's file as the browser gives it through createSyncAccessHandle: `modes` says for each access in turn whether its getSize throws
// (InvalidStateError: the handle is no longer valid), the last mode repeats. The bytes of the file are `file.data`.
class DomErr extends Error {
  constructor(name: string, message = name) {
    super(message);
    this.name = name;
  }
}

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

function fakeFile(modes: Mode[], data: Uint8Array) {
  const file = { data };
  const handles: Handle[] = [];
  const access = (): Handle => {
    const mode = modes[Math.min(handles.length, modes.length - 1)] ?? 'ok';
    const h: Handle = {
      closed: false,
      getSize() {
        if (mode === 'broken') throw new DomErr('InvalidStateError', 'getSize failed');
        return file.data.length;
      },
      read(buf, o) {
        const part = file.data.subarray(o.at, o.at + (mode === 'short' ? Math.min(1024, buf.length) : buf.length));
        buf.set(part);
        return part.length;
      },
      write(buf, o) {
        if (mode === 'stalled-write' && o.at > data.length) return 0;
        const part = mode === 'short' || mode === 'stalled-write' ? buf.subarray(0, 1024) : buf;
        const next = new Uint8Array(Math.max(file.data.length, o.at + part.length));
        next.set(file.data);
        next.set(part, o.at);
        file.data = next;
        return part.length;
      },
      truncate(size) {
        file.data = file.data.slice(0, size);
      },
      flush() {
        /* the bytes are in the file already */
      },
      close() {
        h.closed = true;
      },
    };
    handles.push(h);
    return h;
  };
  const dir = {
    getDirectoryHandle: async () => dir,
    getFileHandle: async (name: string) => {
      if (name !== REG_STATE_FILE) throw new DomErr('NotFoundError', name);
      return { createSyncAccessHandle: async () => access() };
    },
  };
  return { file, handles, root: { getDirectory: async () => dir } };
}

const value = (name: string, text: string): Uint8Array =>
  recordBytes(REG_OP.value, 'Software\\Example', name, 1, utf16Bytes(text));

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
    expect(reopened.saved).toEqual(record);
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
    expect(reopened.saved).toEqual(original);
    reopened.close();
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
    expect(state?.saved).toEqual(saved);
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
    // Overwrite with shorter content must flush before truncating without leaving trailing bytes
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
    const keys: [number, string][] = [];
    for (let at = 0; at < s2.saved.length;) {
      const r = parseRecord(s2.saved, at);
      if (!r) break;
      keys.push([r.op, r.key]);
      at = r.end;
    }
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
    expect(state.saved).toEqual(regRec);
    state.close();
  });

  it('retries transient createSyncAccessHandle locks on OPFS file writes and warns when replay exceeds budget', async () => {
    let lockAttempts = 0;
    const opsOrder: string[] = [];
    let fileBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const mkHandle = (): Handle => ({
      closed: false,
      getSize: () => fileBytes.length,
      read(buf, o) {
        buf.set(fileBytes.subarray(o.at, o.at + buf.length));
        return buf.length;
      },
      write(buf, o) {
        opsOrder.push('write');
        const next = new Uint8Array(Math.max(fileBytes.length, o.at + buf.length));
        next.set(fileBytes);
        next.set(buf, o.at);
        fileBytes = next;
        return buf.length;
      },
      truncate(size) {
        opsOrder.push('truncate');
        fileBytes = fileBytes.slice(0, size);
      },
      flush() {
        opsOrder.push('flush');
      },
      close() {
        opsOrder.push('close');
      },
    });
    const hkcuData = { data: new Uint8Array(0) };
    const hkcuHandle: Handle = {
      closed: false,
      getSize: () => hkcuData.data.length,
      read(buf, o) {
        buf.set(hkcuData.data.subarray(o.at, o.at + buf.length));
        return buf.length;
      },
      write(buf, o) {
        const next = new Uint8Array(Math.max(hkcuData.data.length, o.at + buf.length));
        next.set(hkcuData.data);
        next.set(buf, o.at);
        hkcuData.data = next;
        return buf.length;
      },
      truncate(size) {
        hkcuData.data = hkcuData.data.slice(0, size);
      },
      flush() {},
      close() {},
    };
    const lockedFile = {
      kind: 'file' as const,
      async createSyncAccessHandle() {
        lockAttempts++;
        if (lockAttempts === 1) throw new DomErr('NoModificationAllowedError', 'locked by previous worker');
        return mkHandle();
      },
      async getFile() {
        return { size: 101 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(0) };
      },
    };
    const rootDir: {
      kind: 'directory';
      getDirectoryHandle(name: string): Promise<typeof rootDir>;
      getFileHandle(name: string): Promise<unknown>;
      entries(): AsyncIterable<[string, unknown]>;
    } = {
      kind: 'directory',
      async getDirectoryHandle() {
        return rootDir;
      },
      async getFileHandle(name: string) {
        if (name === REG_STATE_FILE) return { createSyncAccessHandle: async () => hkcuHandle };
        return lockedFile;
      },
      async *entries() {
        yield ['huge.bin', lockedFile];
      },
    };
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => rootDir } });
    const logs: [string, string][] = [];
    const state = await openRegState((level, text) => logs.push([level, text]));
    // Oversized file during boot replay must log a warning
    expect(logs.some(([level, text]) => level === 'warn' && text.includes('OPFS replay budget'))).toBe(true);
    expect(state.put(fileRecord('C:\\locked.bin', Uint8Array.from([9, 8])))).toBe(true);
    await state.flush();
    expect(lockAttempts).toBe(2);
    expect(fileBytes).toEqual(Uint8Array.from([9, 8]));
    // Verify write+flush happened BEFORE truncate+flush+close (never tearing the file)
    expect(opsOrder).toEqual(['write', 'flush', 'truncate', 'flush', 'close']);
    state.close();
  });
});
