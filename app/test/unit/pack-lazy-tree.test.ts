import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHUNK_BYTES, packLazyTree } from '../../scripts/pack-lazy-tree.mjs';
import { parseIndex, VFS_MAX_CHUNK } from '../../src/engine/vfs-index.ts';

const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
const pattern = (n: number, seed: number) =>
  Buffer.from(Array.from({ length: n }, (_, i) => (i * 13 + seed * 31 + 7) & 0xff));

let base: string;
let src: string;
const BASE_FT = (946684800n + 11644473600n) * 10000000n;

/** the lazy tree of the test tree, in a directory of its own: index, and the chunk objects by name (stored form) */
function pack(name: string, quality = 5) {
  const dir = path.join(base, name);
  const r = packLazyTree({
    src,
    mount: 'C:\\Program Files\\Image-Line\\FL Studio 21',
    indexDir: dir,
    chunkDir: () => dir,
    quality,
  });
  return { dir, r, index: parseIndex(new Uint8Array(r.index), { entries: true }) };
}

/** the decoded bytes of a chunk object, checked against its name (the reader's rule: a chunk is the bytes its name is the SHA-256 of) */
function readChunk(dir: string, coding: 0 | 1, name: string): Uint8Array {
  const stored = fs.readFileSync(path.join(dir, `${name}.chk`));
  const bytes = coding === 1 ? zlib.brotliDecompressSync(stored) : stored;
  expect(sha(bytes)).toBe(name);
  return new Uint8Array(bytes);
}

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'lazytree-'));
  src = path.join(base, 'src');
  const put = (rel: string, data: Buffer, mtime?: Date) => {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), data);
    if (mtime) fs.utimesSync(path.join(src, rel), mtime, mtime);
  };
  put('Data/Patches/a.txt', Buffer.from('hello, lazy tree\n'), new Date('2011-06-01T12:00:00Z'));
  put('Data/Patches/zero.bin', Buffer.alloc(0));
  put('Data/Patches/日本語.txt', pattern(5, 2), new Date('1999-12-31T23:59:59Z'));
  put('Data/b.bin', pattern(3000, 3));
  put('Data/big.dat', pattern(CHUNK_BYTES + 1000, 4));
  put('Artwork/logo.png', pattern(2 * CHUNK_BYTES + 5, 5));
  put('Artwork/empty folder/.keep', Buffer.alloc(0));
});

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('pack-lazy-tree: the FLVFSIX1 index and its chunk objects', () => {
  it('round-trips: every file and directory reads back with its size, offset, time, attributes and SHA-256', () => {
    const { r, index } = pack('roundtrip');
    expect(index.version).toBe(1);
    expect(index.nDirs).toBe(r.dirs);
    expect(index.nFiles).toBe(r.files);
    expect(index.mount).toBe('C:\\Program Files\\Image-Line\\FL Studio 21');
    const files = index.entries.filter((e) => e.kind === 'file');
    expect(files.map((f) => f.path).sort()).toEqual(
      [
        'Artwork/logo.png',
        'Data/Patches/a.txt',
        'Data/Patches/zero.bin',
        'Data/Patches/日本語.txt',
        'Data/b.bin',
        'Data/big.dat',
        'Artwork/empty folder/.keep',
      ].sort(),
    );
    for (const f of files) {
      const onDisk = fs.readFileSync(path.join(src, f.path));
      expect(f.size).toBe(onDisk.length);
      expect(f.sha256).toBe(sha(onDisk));
    }
    const a = index.entries.find((e) => e.path === 'Data/Patches/a.txt');
    expect(a?.mtimeFt).toBe(
      BASE_FT + BigInt(Math.floor(new Date('2011-06-01T12:00:00Z').getTime() / 1000) - 946684800) * 10000000n,
    );
    const before = index.entries.find((e) => e.path === 'Data/Patches/日本語.txt');
    expect(before?.mtimeFt).toBe(
      BASE_FT + BigInt(Math.floor(new Date('1999-12-31T23:59:59Z').getTime() / 1000) - 946684800) * 10000000n,
    );
  });

  it('puts incompressible media in the identity stream and the rest in the brotli stream', () => {
    const { index } = pack('streams');
    const byPath = new Map(index.entries.map((e) => [e.path, e]));
    expect(index.streams.map((s) => [s.name, s.coding])).toEqual([
      ['brotli', 1],
      ['identity', 0],
    ]);
    expect(byPath.get('Artwork/logo.png')?.stream).toBe(1);
    expect(byPath.get('Data/big.dat')?.stream).toBe(0);
    for (const s of index.streams) {
      expect(s.chunks.length).toBe(Math.ceil(s.logical / s.chunkSize));
      expect(s.chunkSize).toBe(CHUNK_BYTES);
      expect(s.chunkSize).toBeLessThanOrEqual(VFS_MAX_CHUNK);
    }
  });

  it('every chunk object decodes to the bytes its name is the SHA-256 of, with the length the index gives', () => {
    const { dir, index, r } = pack('chunks');
    let total = 0;
    for (const s of index.streams) {
      const parts: Uint8Array[] = s.chunks.map((h, k) => {
        const b = readChunk(dir, s.coding, h);
        expect(b.length).toBe(Math.min(s.chunkSize, s.logical - k * s.chunkSize));
        return b;
      });
      total += s.logical;
      const joined = Buffer.concat(parts);
      expect(joined.length).toBe(s.logical);
    }
    expect(total).toBe(r.logicalBytes);
    expect(r.objects.length).toBeGreaterThan(0);
  });

  it('names an identical chunk once: two equal aligned 1 MiB files give one object, and the index lists the chunk at both places', () => {
    const twin = path.join(base, 'twin-src');
    fs.mkdirSync(twin, { recursive: true });
    fs.writeFileSync(path.join(twin, 'a.txt'), pattern(CHUNK_BYTES, 11));
    fs.writeFileSync(path.join(twin, 'b.txt'), pattern(CHUNK_BYTES, 11));
    const dir = path.join(base, 'twin');
    const r = packLazyTree({ src: twin, indexDir: dir, chunkDir: () => dir, quality: 5 });
    const brotli = parseIndex(new Uint8Array(r.index), { entries: true }).streams[0]!;
    expect(brotli.chunks.length).toBe(2);
    expect(new Set(brotli.chunks).size).toBe(1);
    expect(r.objects.length).toBe(1);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.chk')).length).toBe(1);
  });

  it('is deterministic: the same tree gives the same index bytes and chunk objects', () => {
    const a = pack('det-a');
    const b = pack('det-b');
    expect(Buffer.compare(a.r.index, b.r.index)).toBe(0);
    for (const o of a.r.objects)
      expect(fs.readFileSync(path.join(b.dir, path.basename(o.file)))).toEqual(fs.readFileSync(o.file));
  });

  it('a damaged chunk object is found by its name: the bytes no longer hash to it', () => {
    const { dir, index } = pack('damaged');
    const s = index.streams[1]!;
    const h = s.chunks[0]!;
    const file = path.join(dir, `${h}.chk`);
    const stored = Buffer.from(fs.readFileSync(file));
    stored[0] = (stored[0] ?? 0) ^ 0xff;
    fs.writeFileSync(file, stored);
    expect(() => readChunk(dir, s.coding, h)).toThrow();
  });

  it('refuses the same chunk in both codings: a brotli object and an identity object cannot share one name', () => {
    const dup = path.join(base, 'dup-src');
    fs.mkdirSync(dup, { recursive: true });
    fs.writeFileSync(path.join(dup, 'x.txt'), pattern(CHUNK_BYTES, 9));
    fs.writeFileSync(path.join(dup, 'y.png'), pattern(CHUNK_BYTES, 9));
    expect(() =>
      packLazyTree({ src: dup, indexDir: path.join(base, 'dup'), chunkDir: () => path.join(base, 'dup'), quality: 5 }),
    ).toThrow(/both codings/);
  });

  it('refuses a guest path longer than 259 UTF-16 units', () => {
    const long = path.join(base, 'long-src');
    fs.mkdirSync(path.join(long, 'd'.repeat(200)), { recursive: true });
    fs.writeFileSync(path.join(long, 'd'.repeat(200), `${'e'.repeat(100)}.txt`), 'x');
    expect(() =>
      packLazyTree({
        src: long,
        indexDir: path.join(base, 'long'),
        chunkDir: () => path.join(base, 'long'),
        quality: 5,
      }),
    ).toThrow(/longer than 259/);
  });

  it('leaves the extractor tool outputs at the root of the tree out; a file of the same name in a folder is a guest file', () => {
    const tools = path.join(base, 'tools-src');
    fs.mkdirSync(path.join(tools, 'Data'), { recursive: true });
    for (const name of ['MANIFEST.tsv', 'RESIDUALS.tsv', 'OPCODES.tsv', 'EXTRACTS.tsv'])
      fs.writeFileSync(path.join(tools, name), 'x');
    fs.writeFileSync(path.join(tools, 'Data', 'MANIFEST.tsv'), 'kept');
    const dir = path.join(base, 'tools');
    const r = packLazyTree({ src: tools, indexDir: dir, chunkDir: () => dir, quality: 5 });
    const index = parseIndex(new Uint8Array(r.index), { entries: true });
    expect(index.entries.filter((e) => e.kind === 'file').map((e) => e.path)).toEqual(['Data/MANIFEST.tsv']);
    expect(r.files).toBe(1);
  });
});
