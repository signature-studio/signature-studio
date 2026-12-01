import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRegState, REG_STATE_FILE } from '../../src/engine/regstore.ts';
import { recordBytes, utf16Bytes } from '../../src/engine/recent.ts';
import { REG_OP } from '../../src/engine/reg-journal.ts';

// the saved registry's file as the browser gives it through createSyncAccessHandle: `modes` says for each access in turn whether its getSize throws
// (InvalidStateError: the handle is no longer valid), the last mode repeats. The bytes of the file are `file.data`.
class DomErr extends Error {
  constructor(name: string, message = name) {
    super(message);
    this.name = name;
  }
}

type Mode = 'ok' | 'broken';
interface Handle {
  closed: boolean;
  getSize(): number;
  read(buf: Uint8Array, o: { at: number }): number;
  write(buf: Uint8Array, o: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

// `shortWrite` is the number (from 1) of the write that takes one byte less than it was given, as a browser may do
function fakeFile(modes: Mode[], data: Uint8Array, shortWrite = 0) {
  const file = { data };
  const handles: Handle[] = [];
  let writes = 0;
  const access = (): Handle => {
    const mode = modes[Math.min(handles.length, modes.length - 1)] ?? 'ok';
    const h: Handle = {
      closed: false,
      getSize() {
        if (mode === 'broken') throw new DomErr('InvalidStateError', 'getSize failed');
        return file.data.length;
      },
      read(buf, o) {
        buf.set(file.data.subarray(o.at, o.at + buf.length));
        return buf.length;
      },
      write(buf, o) {
        const n = ++writes === shortWrite ? buf.length - 1 : buf.length;
        const next = new Uint8Array(Math.max(file.data.length, o.at + n));
        next.set(file.data);
        next.set(buf.subarray(0, n), o.at);
        file.data = next;
        return n;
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

const join = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

describe('regstore: the records are kept whole and come back at the next start', () => {
  it('keeps a binary value and a long string, and the next start loads them exactly', async () => {
    const { file, root } = fakeFile(['ok'], new Uint8Array(0));
    vi.stubGlobal('navigator', { storage: root });
    const key = 'Software\\Image-Line\\Registrations';
    const blob = recordBytes(
      REG_OP.value,
      key,
      'Blob',
      3,
      Uint8Array.from({ length: 4096 }, (_, i) => i & 0xff),
    );
    const long = recordBytes(REG_OP.value, key, 'Long', 1, utf16Bytes('長い文字列'.repeat(40_000)));
    const first = await openRegState(() => {});
    expect(first.put(blob)).toBe(true);
    expect(first.put(long)).toBe(true);
    first.close();
    const again = await openRegState(() => {});
    expect(again.saved).toEqual(join(blob, long));
    expect(file.data).toEqual(join(blob, long));
    again.close();
  });

  it('keeps a .reg file as a user file, and a name that differs only by a leading U+FEFF apart', async () => {
    const { root } = fakeFile(['ok'], new Uint8Array(0));
    vi.stubGlobal('navigator', { storage: root });
    // a dummy regedit export (UTF-16LE with a byte order mark); the names and values are made up for this test
    const text =
      '\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Image-Line\\Registrations]\r\n"DummyName"="Test User"\r\n';
    const reg = recordBytes(REG_OP.filePut, 'C:\\Users\\user\\Documents\\DummyKey.reg', '', 0, utf16Bytes(text));
    const bom = recordBytes(REG_OP.value, 'Software\\Example', '\uFEFFSerial', 1, utf16Bytes('one'));
    const plain = recordBytes(REG_OP.value, 'Software\\Example', 'Serial', 1, utf16Bytes('two'));
    const first = await openRegState(() => {});
    for (const r of [reg, bom, plain]) expect(first.put(r)).toBe(true);
    first.close();
    const again = await openRegState(() => {});
    expect(again.saved).toEqual(join(reg, bom, plain));
    again.close();
  });

  it('a write that takes fewer bytes is a failure: the records before it are kept, and the partial record is dropped at the next start', async () => {
    const { file, root } = fakeFile(['ok'], new Uint8Array(0), 2);
    vi.stubGlobal('navigator', { storage: root });
    const logs: [string, string][] = [];
    const log = (level: 'info' | 'warn', text: string) => logs.push([level, text]);
    const a = recordBytes(REG_OP.value, 'Software\\Example', 'First', 1, utf16Bytes('one'));
    const b = recordBytes(REG_OP.value, 'Software\\Example', 'Second', 1, utf16Bytes('two'));
    const c = recordBytes(REG_OP.value, 'Software\\Example', 'Third', 1, utf16Bytes('three'));
    const state = await openRegState(log);
    expect(state.put(a)).toBe(true);
    expect(state.put(b)).toBe(false);
    expect(state.put(c)).toBe(false);
    state.close();
    expect(logs).toContainEqual(['warn', expect.stringContaining('fewer bytes')]);
    expect(file.data.length).toBe(a.length + b.length - 1);

    const again = await openRegState(log);
    expect(again.saved).toEqual(a);
    expect(file.data).toEqual(a);
    again.close();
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
});
