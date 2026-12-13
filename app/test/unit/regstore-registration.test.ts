// Issue #1596: the registry values an offline unlock writes (the guest reads a .reg file the person picks, then sets its values) are kept in /ss/state/hkcu.log, byte for byte, and come back after a reload.
// The .reg text here is synthetic (no licence data). The guest parses the file itself; this test covers the values that the engine's registry then keeps.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRegState, REG_STATE_FILE } from '../../src/engine/regstore.ts';
import { utf16Bytes } from '../../src/engine/recent.ts';
import { encodeRecord, parseRecord, REG_OP } from '../../src/engine/reg-journal.ts';

const KEY = 'Software\\Image-Line\\Registrations';
const SUB = `${KEY}\\Sub`;
/** a synthetic text; the log must never show it */
const SECRET = 'SYNTHETIC-OWNER-0001';

interface Entry {
  key: string;
  name: string;
  type: number;
  data: Uint8Array;
}

const hexBytes = (s: string): Uint8Array =>
  Uint8Array.from(
    s
      .split(',')
      .filter((x) => x !== '')
      .map((x) => Number.parseInt(x, 16)),
  );

const BLOB = Array.from({ length: 4096 }, (_, i) => ((i * 7) % 256).toString(16).padStart(2, '0')).join(',');
const DUMMY_REG = [
  'Windows Registry Editor Version 5.00',
  '',
  `[HKEY_CURRENT_USER\\${KEY}]`,
  `"Owner"="${SECRET}"`,
  '"Flags"=dword:00000403',
  '"Stamp"=hex(b):ef,cd,ab,89,67,45,23,01',
  `"Blob"=hex:${BLOB}`,
  '',
  `[HKEY_CURRENT_USER\\${SUB}]`,
  `"Long"="${'S'.repeat(6000)}"`,
  '"Empty"=hex:',
  '"Multi"=hex(7):41,00,00,00,42,00,00,00,00,00',
  '',
].join('\r\n');

/** the values of a synthetic .reg text: "name"="text" (REG_SZ), dword:, hex: (REG_BINARY) and hex(type) (the type is hexadecimal, as in .reg files). A line it does not read is an error, so no value is left out unnoticed. */
function parseDummyReg(text: string): Entry[] {
  const out: Entry[] = [];
  let key = '';
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line === '' || line.startsWith('Windows Registry Editor Version ')) return;
    const section = /^\[HKEY_CURRENT_USER\\(.+)\]$/.exec(line);
    if (section) {
      key = section[1]!;
      return;
    }
    const m = /^"([^"]*)"=(.*)$/.exec(line);
    const bad = (): Error => new Error(`the synthetic .reg text: line ${i + 1} is not read by this helper`);
    if (!m || key === '') throw bad();
    const name = m[1]!;
    const value = m[2]!;
    if (value.startsWith('"')) {
      out.push({ key, name, type: 1, data: utf16Bytes(`${value.slice(1, -1)}\u0000`) });
    } else if (value.startsWith('dword:')) {
      const n = Number.parseInt(value.slice(6), 16) >>> 0;
      out.push({
        key,
        name,
        type: 4,
        data: Uint8Array.from([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24]),
      });
    } else {
      const h = /^hex(?:\(([0-9a-fA-F]+)\))?:(.*)$/.exec(value);
      if (!h) throw bad();
      out.push({ key, name, type: h[1] === undefined ? 3 : Number.parseInt(h[1], 16), data: hexBytes(h[2]!) });
    }
  });
  return out;
}

/** the records the guest's writes make: a key record before the first value of each key, then one value record per value */
function recordsOf(entries: Entry[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  const keys = new Set<string>();
  for (const e of entries) {
    if (!keys.has(e.key)) {
      keys.add(e.key);
      out.push(encodeRecord(REG_OP.key, e.key, '', 0, new Uint8Array(0)));
    }
    out.push(encodeRecord(REG_OP.value, e.key, e.name, e.type, e.data));
  }
  return out;
}

/** the registry records of a saved journal (the profile records after them are left out) */
function registryRecords(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < b.length;) {
    const r = parseRecord(b, at);
    if (r === null) break;
    if (r.op <= REG_OP.delKey) out.push(r.bytes);
    at = r.end;
  }
  return out;
}

/** the values a saved journal makes, by key and name (lower case): a later value replaces an earlier one, a deletion removes it */
function valuesOf(b: Uint8Array): Map<string, { type: number; data: Uint8Array }> {
  const out = new Map<string, { type: number; data: Uint8Array }>();
  for (let at = 0; at < b.length;) {
    const r = parseRecord(b, at);
    if (r === null) break;
    const id = `${r.key}\\${r.name}`.toLowerCase();
    if (r.op === REG_OP.value) out.set(id, { type: r.type, data: r.data });
    if (r.op === REG_OP.delValue) out.delete(id);
    at = r.end;
  }
  return out;
}

const expectedValues = (entries: Entry[]): Map<string, { type: number; data: Uint8Array }> =>
  new Map(entries.map((e) => [`${e.key}\\${e.name}`.toLowerCase(), { type: e.type, data: e.data }]));

// an OPFS directory tree in memory: only what the registry store uses (directories, files with a sync access handle, getFile, entries)
interface SyncHandle {
  getSize(): number;
  read(buf: Uint8Array, o: { at: number }): number;
  write(buf: Uint8Array, o: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}
interface MemFile {
  readonly kind: 'file';
  data: Uint8Array;
  createSyncAccessHandle(): Promise<SyncHandle>;
  getFile(): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
}
interface MemDir {
  readonly kind: 'directory';
  readonly children: Map<string, MemDir | MemFile>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<MemDir>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<MemFile>;
  entries(): AsyncIterable<[string, MemDir | MemFile]>;
}
const domError = (name: string): Error => Object.assign(new Error(name), { name: 'NotFoundError' });

function memFile(): MemFile {
  const f: MemFile = {
    kind: 'file',
    data: new Uint8Array(0),
    async createSyncAccessHandle() {
      return {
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
      return { size: f.data.length, arrayBuffer: async () => f.data.slice().buffer };
    },
  };
  return f;
}

function memDir(): MemDir {
  const d: MemDir = {
    kind: 'directory',
    children: new Map(),
    async getDirectoryHandle(name, o) {
      let c = d.children.get(name);
      if (c === undefined) {
        if (!o?.create) throw domError(name);
        c = memDir();
        d.children.set(name, c);
      }
      if (c.kind !== 'directory') throw domError(name);
      return c;
    },
    async getFileHandle(name, o) {
      let c = d.children.get(name);
      if (c === undefined) {
        if (!o?.create) throw domError(name);
        c = memFile();
        d.children.set(name, c);
      }
      if (c.kind !== 'file') throw domError(name);
      return c;
    },
    async *entries() {
      yield* d.children.entries();
    },
  };
  return d;
}

const hkcuFile = (root: MemDir): MemFile =>
  ((root.children.get('ss') as MemDir).children.get('state') as MemDir).children.get(REG_STATE_FILE) as MemFile;

async function openWith(root: MemDir, logs: [string, string][]) {
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } });
  return openRegState((level, text) => logs.push([level, text]));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('regstore: the registration values of an offline unlock', () => {
  it('keeps each value as it is written, and returns the same bytes after a reload', async () => {
    const root = memDir();
    const logs: [string, string][] = [];
    const entries = parseDummyReg(DUMMY_REG);
    const records = recordsOf(entries);

    const first = await openWith(root, logs);
    for (const r of records) expect(first.put(r)).toBe(true);
    // the record is in the file when put returns (it is written and flushed before the guest's call goes on)
    expect(hkcuFile(root).data.length).toBe(first.bytes);
    expect(first.bytes).toBe(records.reduce((n, r) => n + r.length, 0));
    await first.flush();
    first.close();

    const again = await openWith(root, logs);
    expect(registryRecords(again.registry)).toEqual(records);
    expect(valuesOf(again.registry)).toEqual(expectedValues(entries));
    expect(again.bytes).toBe(first.bytes);
    again.close();
    expect(logs.some(([, text]) => text.includes(SECRET))).toBe(false);
  });

  it('a later value replaces the earlier one (also with another casing), and a deleted value stays deleted', async () => {
    const root = memDir();
    const logs: [string, string][] = [];
    const entries = parseDummyReg(DUMMY_REG);
    const first = await openWith(root, logs);
    for (const r of recordsOf(entries)) expect(first.put(r)).toBe(true);
    const shorter = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
    expect(first.put(encodeRecord(REG_OP.value, KEY, 'blob', 3, shorter))).toBe(true);
    expect(first.put(encodeRecord(REG_OP.delValue, SUB, 'Empty', 0, new Uint8Array(0)))).toBe(true);
    await first.flush();
    first.close();

    const again = await openWith(root, logs);
    const values = valuesOf(again.registry);
    expect(values.get(`${KEY}\\Blob`.toLowerCase())).toEqual({ type: 3, data: shorter });
    expect(values.has(`${SUB}\\Empty`.toLowerCase())).toBe(false);
    expect(values.get(`${KEY}\\Owner`.toLowerCase())).toEqual(
      expectedValues(entries).get(`${KEY}\\Owner`.toLowerCase()),
    );
    again.close();
  });

  it('keeps a binary value of 64 KiB whole, with every byte value in it', async () => {
    const root = memDir();
    const logs: [string, string][] = [];
    const blob = Uint8Array.from({ length: 65536 }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
    const rec = encodeRecord(REG_OP.value, KEY, 'Blob64k', 3, blob);
    const first = await openWith(root, logs);
    expect(first.put(encodeRecord(REG_OP.key, KEY, '', 0, new Uint8Array(0)))).toBe(true);
    expect(first.put(rec)).toBe(true);
    await first.flush();
    first.close();

    const again = await openWith(root, logs);
    expect(valuesOf(again.registry).get(`${KEY}\\Blob64k`.toLowerCase())).toEqual({ type: 3, data: blob });
    again.close();
  });
});
