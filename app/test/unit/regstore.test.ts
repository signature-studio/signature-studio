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
        buf.set(file.data.subarray(o.at, o.at + buf.length));
        return buf.length;
      },
      write(buf, o) {
        const next = new Uint8Array(Math.max(file.data.length, o.at + buf.length));
        next.set(file.data);
        next.set(buf, o.at);
        file.data = next;
        return buf.length;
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
