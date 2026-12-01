import { describe, expect, it } from 'vitest';
import { parseRecord, RegJournal, REG_OP, utf16Str } from '../../src/engine/reg-journal.ts';

// the records as lift/runtime/ss_reg.c writes them (reg_journal): u8 op | u32 key bytes | key | u32 name bytes | name | u32 type | u32 data bytes | data
const u16 = (s: string): number[] => {
  const out: number[] = [];
  for (const c of s) out.push(c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8);
  return out;
};
const u32 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
const rec = (op: number, key: string, name = '', type = 0, data: number[] = []): Uint8Array => {
  const k = u16(key),
    n = u16(name);
  return Uint8Array.from([
    op,
    ...u32(k.length),
    ...k,
    ...u32(n.length),
    ...n,
    ...u32(type),
    ...u32(data.length),
    ...data,
  ]);
};
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const ops = (b: Uint8Array): number[] => {
  const out: number[] = [];
  for (let at = 0; at < b.length;) {
    const r = parseRecord(b, at);
    if (!r) throw new Error(`not a record at ${at}`);
    out.push(r.op);
    at = r.end;
  }
  return out;
};

describe('reg-journal: the record format', () => {
  it('reads a value record: its key, name, type and bytes', () => {
    const r = rec(REG_OP.value, 'Software\\Example', 'Sample', 1, [...u16('abc'), 0, 0]);
    const p = parseRecord(r, 0);
    expect(p).not.toBeNull();
    expect(p?.op).toBe(REG_OP.value);
    expect(p?.key).toBe('Software\\Example');
    expect(p?.name).toBe('Sample');
    expect(p?.type).toBe(1);
    expect(p?.end).toBe(r.length);
    expect(p?.bytes).toEqual(r);
  });

  it('refuses a record that is cut short, an unknown op and data on a key record', () => {
    const r = rec(REG_OP.value, 'A', 'b', 4, [1, 0, 0, 0]);
    expect(parseRecord(r.slice(0, r.length - 1), 0)).toBeNull();
    expect(parseRecord(Uint8Array.from([9, 0, 0, 0, 0]), 0)).toBeNull();
    expect(parseRecord(rec(REG_OP.key, 'A', '', 0, [1, 0]), 0)).toBeNull();
  });
});

describe('reg-journal: the state the records make', () => {
  it('keeps the last value of a name, without regard to ASCII case', () => {
    const j = new RegJournal();
    const first = rec(REG_OP.value, 'Software\\A', 'X', 4, [1, 0, 0, 0]);
    const last = rec(REG_OP.value, 'software\\a', 'x', 4, [2, 0, 0, 0]);
    j.load(cat(first, last));
    const img = j.image();
    expect(img).toEqual(last);
    expect(j.liveBytes).toBe(last.length);
  });

  it('keeps a deletion as a record, so that a seed value the deletion removed stays removed', () => {
    const j = new RegJournal();
    j.load(
      cat(rec(REG_OP.value, 'Software\\A', 'v', 1, [...u16('x'), 0, 0]), rec(REG_OP.delValue, 'Software\\A', 'v')),
    );
    expect(ops(j.image())).toEqual([REG_OP.delValue]);
  });

  it('a deleted key takes what is under it out of the live set and keeps its own deletion', () => {
    const j = new RegJournal();
    j.load(
      cat(
        rec(REG_OP.key, 'A'),
        rec(REG_OP.key, 'A\\B'),
        rec(REG_OP.value, 'A\\B', 'v', 1, [0, 0]),
        rec(REG_OP.value, 'A', 'w', 1, [0, 0]),
        rec(REG_OP.delKey, 'A'),
      ),
    );
    expect(ops(j.image())).toEqual([REG_OP.delKey]);
    expect(parseRecord(j.image(), 0)?.key).toBe('A');
  });

  it('a key or value keeps the place of its first record (keys are listed in the order they were made)', () => {
    const j = new RegJournal();
    const d2 = rec(REG_OP.value, 'K1', 'a', 1, [2, 0]);
    j.load(cat(rec(REG_OP.value, 'K1', 'a', 1, [1, 0]), rec(REG_OP.key, 'K2'), d2));
    const img = j.image();
    expect(ops(img)).toEqual([REG_OP.value, REG_OP.key]);
    expect(parseRecord(img, 0)?.bytes).toEqual(d2);
  });

  it('leaves out a record cut short at the end and says how many bytes that was', () => {
    const j = new RegJournal();
    const whole = rec(REG_OP.key, 'A');
    const part = rec(REG_OP.key, 'B').slice(0, 5);
    expect(j.load(cat(whole, part))).toEqual({ records: 1, dropped: 5 });
    expect(j.image()).toEqual(whole);
  });

  it('counts the live bytes as the image has them', () => {
    const j = new RegJournal();
    j.load(
      cat(
        rec(REG_OP.key, 'A'),
        rec(REG_OP.value, 'A', 'n', 1, [...u16('abc'), 0, 0]),
        rec(REG_OP.value, 'A', 'n', 1, [0, 0]),
      ),
    );
    expect(j.liveBytes).toBe(j.image().length);
  });
});

describe('reg-journal: names and data come back whole', () => {
  it('keeps names apart that differ only by a leading U+FEFF or an unpaired surrogate', () => {
    expect(utf16Str(Uint8Array.from(u16('\uFEFFSerial')))).toBe('\uFEFFSerial');
    expect(utf16Str(Uint8Array.from(u16('\uD800x')))).toBe('\uD800x');
    const names = ['\uFEFFSerial', 'Serial', '\uD800x', '\uD801x'];
    const j = new RegJournal();
    j.load(cat(...names.map((n, i) => rec(REG_OP.value, 'Software\\A', n, 1, [i + 1]))));
    expect(j.liveBytes).toBe(j.image().length);
    const kept: string[] = [];
    for (let at = 0; at < j.image().length;) {
      const r = parseRecord(j.image(), at);
      if (r === null) throw new Error('not a record');
      kept.push(r.name);
      at = r.end;
    }
    expect(kept).toEqual(names);
  });

  it('keeps binary data and a long string exactly, and loads them back to the same image', () => {
    const blob = rec(
      REG_OP.value,
      'Software\\Image-Line\\Registrations',
      'Blob',
      3,
      Array.from({ length: 4096 }, (_, i) => i & 0xff),
    );
    const long = rec(
      REG_OP.value,
      'Software\\Image-Line\\Registrations',
      'Long',
      1,
      Array.from(u16('長い文字列🔑'.repeat(20_000))),
    );
    const j = new RegJournal();
    j.load(cat(blob, long));
    expect(j.image()).toEqual(cat(blob, long));
    const again = new RegJournal();
    again.load(j.image());
    expect(again.image()).toEqual(cat(blob, long));
  });

  it('keeps a .reg file (a user file, op 5) byte for byte', () => {
    const text =
      '\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Image-Line\\Registrations]\r\n"DummyName"="Test User"\r\n';
    const file = rec(REG_OP.filePut, 'C:\\Users\\user\\Documents\\DummyKey.reg', '', 0, u16(text));
    const j = new RegJournal();
    j.load(file);
    expect(j.image()).toEqual(file);
    expect(parseRecord(j.image(), 0)?.bytes.subarray(file.length - u16(text).length)).toEqual(
      Uint8Array.from(u16(text)),
    );
  });
});

describe("reg-journal: the user's files (Issue #1385)", () => {
  it('refuses data on a directory or a deletion, and takes data on a file', () => {
    expect(parseRecord(rec(REG_OP.dirMake, 'C:\\A', '', 0, [1]), 0)).toBeNull();
    expect(parseRecord(rec(REG_OP.fileDel, 'C:\\A', '', 0, [1]), 0)).toBeNull();
    const f = rec(REG_OP.filePut, 'C:\\A\\f', '', 0, [1, 2]);
    expect(parseRecord(f, 0)?.end).toBe(f.length);
  });

  it('keeps the last content of a file (paths compare without regard to ASCII case) and the directories made', () => {
    const j = new RegJournal();
    const dir = rec(REG_OP.dirMake, 'C:\\Users\\user\\Documents');
    const first = rec(REG_OP.filePut, 'C:\\Users\\user\\Documents\\a.scr', '', 0, [1, 2]);
    const last = rec(REG_OP.filePut, 'c:\\users\\user\\documents\\A.scr', '', 0, [3]);
    j.load(cat(dir, first, last));
    expect(j.image()).toEqual(cat(dir, last));
    expect(j.liveBytes).toBe(dir.length + last.length);
  });

  it('a deletion takes the file, or the directory tree, out, and not another path that starts the same', () => {
    const j = new RegJournal();
    j.load(
      cat(
        rec(REG_OP.filePut, 'C:\\Users\\user\\X\\f', '', 0, [1]),
        rec(REG_OP.filePut, 'C:\\Users\\user\\Xy\\g', '', 0, [2]),
        rec(REG_OP.dirMake, 'C:\\Users\\user\\X\\sub'),
        rec(REG_OP.fileDel, 'C:\\Users\\user\\X'),
      ),
    );
    expect(ops(j.image())).toEqual([REG_OP.filePut]);
    expect(parseRecord(j.image(), 0)?.key).toBe('C:\\Users\\user\\Xy\\g');
  });

  it('a deleted file is gone from the image, and the image loads back to the same records', () => {
    const j = new RegJournal();
    const kept = rec(REG_OP.filePut, 'C:\\Users\\user\\k', '', 0, [9]);
    j.load(cat(rec(REG_OP.filePut, 'C:\\Users\\user\\d', '', 0, [1]), kept, rec(REG_OP.fileDel, 'C:\\Users\\user\\d')));
    expect(j.image()).toEqual(kept);
    const again = new RegJournal();
    again.load(j.image());
    expect(again.image()).toEqual(kept);
  });
});
