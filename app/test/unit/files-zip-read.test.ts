import { describe, expect, it } from 'vitest';
import {
  checkZipLimits,
  crc32,
  decodeEntryName,
  entryStream,
  readZipDirectory,
  type ZipEntry,
  ZIP_LIMITS,
  ZipError,
  ZipLimitError,
} from '../../src/files/zip-read.ts';
import { makeZip, unicodePathExtra } from '../helpers/zipmake.ts';

const blobOf = (b: Buffer): Blob => new Blob([new Uint8Array(b)]);
// Shift-JIS bytes of 'クリスマス' and the Delphi notation of U+3099 (what the reference zip's writer produced)
const SJIS_KURISUMASU = Buffer.from([0x83, 0x4e, 0x83, 0x8a, 0x83, 0x58, 0x83, 0x7d, 0x83, 0x58]);
const rawCp = Buffer.concat([
  Buffer.from('v - '),
  SJIS_KURISUMASU,
  Buffer.from('#$3099'),
  Buffer.from([0x81, 0x5b]),
  Buffer.from('.wav'),
]);
const wanted = 'v - クリスマス\u3099ー.wav';

async function readAll(blob: Blob, i: number): Promise<Buffer> {
  const dir = await readZipDirectory(blob);
  const chunks: Uint8Array[] = [];
  const r = (await entryStream(blob, dir[i]!)).getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

describe('zip entry names', () => {
  it('uses UTF-8 when the flag is set', () => {
    expect(decodeEntryName(Buffer.from('日本語.wav'), 0x800, new Uint8Array(0))).toEqual({
      name: '日本語.wav',
      source: 'utf8-flag',
    });
  });
  it('uses the Info-ZIP Unicode Path field only when its CRC is that of the header name', () => {
    const extra = unicodePathExtra(rawCp, wanted);
    expect(decodeEntryName(rawCp, 0, extra)).toEqual({ name: wanted, source: 'unicode-extra' });
    const wrong = unicodePathExtra(Buffer.from('other'), 'ignored.wav');
    expect(decodeEntryName(rawCp, 0, wrong).source).toBe('cp932');
  });
  it("falls back to Windows-31J and turns the writer's #$XXXX notation back into the UTF-16 unit", () => {
    expect(decodeEntryName(rawCp, 0, new Uint8Array(0))).toEqual({ name: wanted, source: 'cp932' });
    expect(decodeEntryName(Buffer.from('plain.wav'), 0, new Uint8Array(0))).toEqual({
      name: 'plain.wav',
      source: 'ascii',
    });
  });
  it('crc32 matches the standard value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
});

describe('readZipDirectory / entryStream', () => {
  const data = Buffer.from('hello hello hello hello'.repeat(50));
  it('reads stored and deflated entries and their names', async () => {
    const zip = makeZip([
      { name: Buffer.from('a.txt'), data, method: 8 },
      { name: Buffer.from('dir/'), data: Buffer.alloc(0), method: 0 },
      { name: rawCp, data: Buffer.from('xyz'), method: 0, extra: unicodePathExtra(rawCp, wanted) },
    ]);
    const blob = blobOf(zip);
    const dir = await readZipDirectory(blob);
    expect(dir.map((e) => [e.name, e.isDir, e.method, e.size])).toEqual([
      ['a.txt', false, 8, data.length],
      ['dir/', true, 0, 0],
      [wanted, false, 0, 3],
    ]);
    expect((await readAll(blob, 0)).equals(data)).toBe(true);
    expect((await readAll(blob, 2)).toString()).toBe('xyz');
  });
  it('rejects what is not a zip', async () => {
    await expect(
      readZipDirectory(blobOf(Buffer.from('not a zip at all, long enough to be looked at'))),
    ).rejects.toThrow(ZipError);
    await expect(readZipDirectory(blobOf(Buffer.alloc(5)))).rejects.toThrow(ZipError);
  });
  it('refuses an unsupported method and an encrypted entry when the data is asked for', async () => {
    const zip = makeZip([{ name: Buffer.from('x'), data: Buffer.from('abc'), method: 0 }]);
    const dir = await readZipDirectory(blobOf(zip));
    await expect(entryStream(blobOf(zip), { ...dir[0]!, method: 12 })).rejects.toThrow(/not supported/);
    await expect(entryStream(blobOf(zip), { ...dir[0]!, encrypted: true })).rejects.toThrow(/encrypted/);
  });
  it('reads the zip with a comment after the end record', async () => {
    const zip = makeZip([{ name: Buffer.from('c.txt'), data: Buffer.from('c'), method: 0 }]);
    const withComment = Buffer.concat([zip.subarray(0, zip.length - 2), Buffer.from([4, 0]), Buffer.from('note')]);
    expect((await readZipDirectory(blobOf(withComment))).map((e) => e.name)).toEqual(['c.txt']);
  });
});

/** a copy of the zip with the central directory's sizes of the n-th entry replaced (a header that lies) */
function lieAbout(zip: Buffer, n: number, sizes: { csize?: number; usize?: number }): Buffer {
  const out = Buffer.from(zip);
  let at = -1;
  for (let k = 0; k <= n; k++) at = out.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), at + 1);
  if (sizes.csize !== undefined) out.writeUInt32LE(sizes.csize, at + 20);
  if (sizes.usize !== undefined) out.writeUInt32LE(sizes.usize, at + 24);
  return out;
}

describe('zip limits (zip bombs, sizes that cannot be real, entries)', () => {
  const big = Buffer.from('x'.repeat(1000));
  it('refuses a deflated entry that claims more than DEFLATE can make of its compressed bytes', async () => {
    const zip = lieAbout(makeZip([{ name: Buffer.from('bomb.bin'), data: big, method: 8 }]), 0, { usize: 4_000_000 });
    await expect(readZipDirectory(blobOf(zip))).rejects.toThrow(/zip bomb/);
  });
  it('refuses more entries than the limit', async () => {
    const zip = makeZip([
      { name: Buffer.from('a'), data: Buffer.from('a'), method: 0 },
      { name: Buffer.from('b'), data: Buffer.from('b'), method: 0 },
    ]);
    await expect(readZipDirectory(blobOf(zip), { ...ZIP_LIMITS, entries: 1 })).rejects.toThrow(/limit 1/);
    expect((await readZipDirectory(blobOf(zip), { ...ZIP_LIMITS, entries: 2 })).length).toBe(2);
  });
  it('checkZipLimits refuses a zip whose sizes add up to more than the limit (ZipLimitError)', () => {
    const entry = (size: number): ZipEntry => ({
      index: 0,
      name: 'f',
      nameSource: 'ascii',
      isDir: false,
      flags: 0,
      method: 0,
      crc32: 0,
      compressedSize: size,
      size,
      localOffset: 0,
      mtime: null,
      encrypted: false,
    });
    const limits = { ...ZIP_LIMITS, unpackedBytes: 100 };
    expect(() => checkZipLimits([entry(60), entry(40)], limits)).not.toThrow();
    expect(() => checkZipLimits([entry(60), entry(41)], limits)).toThrow(ZipLimitError);
  });
});

// The shape of the reference project's zip (decisions 0178/0193), generated here: a Japanese name whose header bytes lost characters (a CP932 name that is shorter
// than the real one) and whose Info-ZIP Unicode Path field has the full name; the project file holds the full name in UTF-16LE, as the FLP does.
const FULL = 'v - クリスマスセリナ.wav';
const LOST = 'v - クリスマス.wav';
const rawLost = Buffer.concat([Buffer.from('v - '), SJIS_KURISUMASU, Buffer.from('.wav')]);
describe('the reference-project shape (generated zip): the Unicode Path field gives the name, the CP932 fallback is lossy', () => {
  const zip = makeZip([
    {
      name: Buffer.from('serina1-serum2.flp'),
      data: Buffer.concat([Buffer.from('FLhd'), Buffer.from(FULL, 'utf16le')]),
    },
    { name: rawLost, data: Buffer.from('RIFF'), extra: unicodePathExtra(rawLost, FULL) },
    { name: Buffer.from('Samples/'), data: Buffer.alloc(0), method: 0 },
  ]);
  it('names: the Unicode field is used for the Japanese entry, and the CP932 fallback gives the shorter name instead', async () => {
    const dir = await readZipDirectory(blobOf(zip));
    expect(dir.map((e) => [e.name, e.isDir])).toEqual([
      ['serina1-serum2.flp', false],
      [FULL, false],
      ['Samples/', true],
    ]);
    expect(dir[1]!.nameSource).toBe('unicode-extra');
    expect(decodeEntryName(rawLost, 0, new Uint8Array(0))).toEqual({ name: LOST, source: 'cp932' });
    expect(LOST).not.toBe(FULL);
  });
  it('the data: the wav reads back, and the project holds the full name in UTF-16LE (an oracle that does not use this decoding)', async () => {
    const blob = blobOf(zip);
    const dir = await readZipDirectory(blob);
    expect((await readAll(blob, 1)).toString()).toBe('RIFF');
    const flp = dir.find((e) => e.name.endsWith('.flp'))!;
    expect((await readAll(blob, flp.index)).includes(Buffer.from(FULL, 'utf16le'))).toBe(true);
  });
});
