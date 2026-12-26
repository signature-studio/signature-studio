import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ChunkCache, ChunkedSource } from '../../src/engine/chunked-source.ts';
import { parseIndex } from '../../src/engine/vfs-index.ts';
import { PackError, packLazyTree, verifyChunks } from '../../scripts/pack-lazy-tree.mjs';
import { SyncDirClient } from './helpers/sync-dir-client.ts';

// Decision 0314: the writer of the lazy install tree. The expected bytes are the source files of this test, not anything the packer made; the index is read by the page's reader.
const APP = path.resolve(import.meta.dirname, '../..');
const SCRIPT = path.join(APP, 'scripts/pack-lazy-tree.mjs');
const MOUNT = 'C:\\Lazy Tree Test';
const MIB = 1 << 20;

let work = '';
beforeAll(() => {
  work = fs.mkdtempSync(path.join(APP, '.tmp-pack-lazy-tree-'));
});
afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

const pattern = (n: number, seed: number): Buffer =>
  Buffer.from(Uint8Array.from({ length: n }, (_, i) => (i * 13 + seed * 31 + 7) & 0xff));
const presets = Buffer.from(Array.from({ length: 20000 }, (_, i) => `preset ${i % 97}\n`).join(''));
const TREE: Record<string, Buffer> = {
  'Data/Samples/Noël.wav': pattern(1000, 1),
  'Data/Samples/zero.bin': Buffer.alloc(0),
  'Data/Samples/日本語.mp3': pattern(2.5 * MIB, 2),
  'Data/Presets/a.fst': presets,
  'Data/Presets/b.PNG': pattern(5000, 3),
};

function newDir(name: string): string {
  const d = path.join(work, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function writeFiles(root: string, files: Record<string, Buffer>): void {
  for (const [p, b] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), b);
  }
}

function standardSrc(name: string): string {
  const src = newDir(name);
  writeFiles(src, TREE);
  fs.mkdirSync(path.join(src, 'Data/Empty folder'), { recursive: true });
  return src;
}

function packError(opts: { src: string; mount: string; out: string }): unknown {
  try {
    packLazyTree(opts);
  } catch (e) {
    return e;
  }
  return null;
}

function readAll(src: ChunkedSource, off: number, size: number): Buffer {
  const out = new Uint8Array(size);
  let at = 0;
  while (at < size) {
    const n = src.readInto(out.subarray(at, Math.min(size, at + 70000)), off + at);
    if (n === 0) throw new Error(`short read at ${off + at}`);
    at += n;
  }
  return Buffer.from(out);
}

describe('pack-lazy-tree.mjs: the lazy install tree of decision 0314', () => {
  it('two streams (identity for the compressed formats, brotli for the rest); every file reads back from its chunks, byte for byte', () => {
    const src = standardSrc('src-main');
    const out = path.join(work, 'out-main');
    const r = packLazyTree({ src, mount: MOUNT, out });
    expect(r.dirs).toBe(4);
    expect(r.files).toBe(5);

    const idx = parseIndex(fs.readFileSync(path.join(out, 'vfs', 'index.bin')), { entries: true });
    expect(idx.mount).toBe(MOUNT);
    expect(idx.baseFt).toBe(119600064000000000n);
    expect(idx.streams.map((s) => [s.name, s.coding, s.chunkSize])).toEqual([
      ['plain', 0, MIB],
      ['brotli', 1, MIB],
    ]);
    expect(idx.entries.map((e) => e.path)).toEqual([
      'Data',
      'Data/Empty folder',
      'Data/Presets',
      'Data/Presets/a.fst',
      'Data/Presets/b.PNG',
      'Data/Samples',
      'Data/Samples/Noël.wav',
      'Data/Samples/zero.bin',
      'Data/Samples/日本語.mp3',
    ]);
    const streamOf = Object.fromEntries(idx.entries.filter((e) => e.kind === 'file').map((e) => [e.path, e.stream]));
    expect(streamOf).toEqual({
      'Data/Presets/a.fst': 1,
      'Data/Presets/b.PNG': 0,
      'Data/Samples/Noël.wav': 1,
      'Data/Samples/zero.bin': 1,
      'Data/Samples/日本語.mp3': 0,
    });
    expect(idx.streams[0]?.logical).toBe(2621440 + 5000);
    expect(idx.streams[0]?.chunks.length).toBe(3);
    expect(idx.streams[1]?.logical).toBe(1000 + presets.length);
    expect(idx.streams[1]?.chunks.length).toBe(Math.ceil((1000 + presets.length) / MIB));
    expect(r.streams.map((s) => s.chunks)).toEqual([3, idx.streams[1]?.chunks.length]);

    const client = new SyncDirClient(out, idx.streams);
    const cache = new ChunkCache(16 * MIB);
    const srcs = idx.streams.map((s, i) => new ChunkedSource(s, i, client, cache));
    let compared = 0;
    for (const e of idx.entries) {
      if (e.kind !== 'file') continue;
      const want = TREE[e.path];
      expect(e.size).toBe(want?.length);
      const got = readAll(srcs[e.stream as number] as ChunkedSource, e.offset as number, e.size as number);
      expect(Buffer.compare(got, want as Buffer), e.path).toBe(0);
      compared++;
    }
    expect(compared).toBe(5);
  });

  it('every chunk object is read back and checked against its name and length; a changed or cut one is refused by its name', () => {
    const out = path.join(work, 'out-chunks');
    packLazyTree({ src: standardSrc('src-chunks'), mount: MOUNT, out });
    const vfs = path.join(out, 'vfs');
    const idx = parseIndex(fs.readFileSync(path.join(vfs, 'index.bin')), { entries: true });
    expect(() => verifyChunks(vfs, idx.streams)).not.toThrow();

    const plain = idx.streams[0]?.chunks[0] as string;
    const plainFile = path.join(vfs, `${plain}.chk`);
    const plainBytes = fs.readFileSync(plainFile);
    const flipped = Buffer.from(plainBytes);
    flipped[10] = (flipped[10] as number) ^ 1;
    fs.writeFileSync(plainFile, flipped);
    expect(() => verifyChunks(vfs, idx.streams)).toThrow(PackError);
    expect(() => verifyChunks(vfs, idx.streams)).toThrow(new RegExp(`${plain}.*does not hash`));
    fs.writeFileSync(plainFile, plainBytes);

    const brotli = idx.streams[1]?.chunks[0] as string;
    const brotliFile = path.join(vfs, `${brotli}.chk`);
    fs.writeFileSync(brotliFile, fs.readFileSync(brotliFile).subarray(0, 4));
    expect(() => verifyChunks(vfs, idx.streams)).toThrow(new RegExp(`${brotli}.*cannot be read back`));

    fs.rmSync(brotliFile);
    expect(() => verifyChunks(vfs, idx.streams)).toThrow(new RegExp(`${brotli}.*cannot be read back`));
  });

  it('the same tree packs to the same bytes, also after the times of its files change (no file time is read)', () => {
    const src = standardSrc('src-same');
    const a = path.join(work, 'out-same-a');
    const b = path.join(work, 'out-same-b');
    packLazyTree({ src, mount: MOUNT, out: a });
    const when = new Date('2001-02-03T04:05:06Z');
    const touch = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) touch(p);
        else fs.utimesSync(p, when, when);
      }
    };
    touch(src);
    packLazyTree({ src, mount: MOUNT, out: b });
    const names = fs.readdirSync(path.join(a, 'vfs')).sort();
    expect(fs.readdirSync(path.join(b, 'vfs')).sort()).toEqual(names);
    expect(names).toContain('index.bin');
    for (const n of names) {
      expect(Buffer.compare(fs.readFileSync(path.join(a, 'vfs', n)), fs.readFileSync(path.join(b, 'vfs', n))), n).toBe(
        0,
      );
    }
  });

  it('a guest path of 259 UTF-16 units is packed; one of 260 is refused, and the error names it', () => {
    const mount = `C:\\${'M'.repeat(200)}`;
    const ok = `${'f'.repeat(51)}.txt`;
    const tooLong = `${'f'.repeat(52)}.txt`;
    expect(mount.length + 1 + ok.length).toBe(259);
    const srcOk = newDir('src-259');
    fs.writeFileSync(path.join(srcOk, ok), 'x');
    const out = path.join(work, 'out-259');
    expect(packLazyTree({ src: srcOk, mount, out }).files).toBe(1);
    expect(parseIndex(fs.readFileSync(path.join(out, 'vfs', 'index.bin')), { entries: true }).entries[0]?.path).toBe(
      ok,
    );

    const srcLong = newDir('src-260');
    fs.writeFileSync(path.join(srcLong, tooLong), 'x');
    const err = packError({ src: srcLong, mount, out: path.join(work, 'out-260') });
    expect(err).toBeInstanceOf(PackError);
    expect((err as Error).message).toContain(tooLong);
    expect((err as Error).message).toContain('260 UTF-16 units');
  });

  it('an invalid name, a symbolic link and an --out inside --src are refused, and the error names the path', () => {
    for (const name of ['a:b.wav', 'trailing.', 'quo"te.txt', 'pipe|x.txt', 'ctl\u0001.txt']) {
      const src = newDir(`src-name-${Buffer.from(name).toString('hex')}`);
      fs.writeFileSync(path.join(src, name), 'x');
      const err = packError({ src, mount: MOUNT, out: path.join(work, 'out-name') });
      expect(err, name).toBeInstanceOf(PackError);
      expect((err as Error).message, name).toContain(name);
    }

    const linked = newDir('src-link');
    fs.mkdirSync(path.join(linked, 'real'));
    fs.symlinkSync(path.join(linked, 'real'), path.join(linked, 'link'));
    expect((packError({ src: linked, mount: MOUNT, out: path.join(work, 'out-link') }) as Error).message).toMatch(
      /link: a symbolic link is not packed/,
    );

    const inside = standardSrc('src-inside');
    expect((packError({ src: inside, mount: MOUNT, out: path.join(inside, 'out') }) as Error).message).toMatch(
      /is inside --src/,
    );
  });

  it('65,536 entries are packed; 65,537 are refused by name, with nothing written', () => {
    const src = newDir('src-many');
    for (let i = 0; i <= 65536; i++) fs.writeFileSync(path.join(src, `f${String(i).padStart(5, '0')}.bin`), '');
    const out = path.join(work, 'out-many');
    const err = packError({ src, mount: MOUNT, out });
    expect(err).toBeInstanceOf(PackError);
    expect((err as Error).message).toMatch(/the tree has 65537 entries, the limit is 65536/);
    expect(fs.existsSync(path.join(out, 'vfs'))).toBe(false);

    fs.rmSync(path.join(src, 'f00000.bin'));
    const r = packLazyTree({ src, mount: MOUNT, out });
    expect(r.files).toBe(65536);
    expect(parseIndex(fs.readFileSync(path.join(out, 'vfs', 'index.bin'))).nFiles).toBe(65536);
  });

  it('an empty tree is a valid index with no entries and no chunks', () => {
    const src = newDir('src-empty');
    const out = path.join(work, 'out-empty');
    const r = packLazyTree({ src, mount: MOUNT, out });
    expect(r).toMatchObject({ dirs: 0, files: 0, objects: 0 });
    const idx = parseIndex(fs.readFileSync(path.join(out, 'vfs', 'index.bin')), { entries: true });
    expect(idx.entries).toEqual([]);
    expect(idx.streams.map((s) => s.chunks.length)).toEqual([0, 0]);
  });

  it('the command line packs a tree; bad usage exits 2, a refused tree exits 1 with the path on stderr', () => {
    const src = newDir('cli-src');
    writeFiles(src, { 'a/b.txt': Buffer.from('x') });
    const out = path.join(work, 'cli-out');
    const ok = spawnSync(process.execPath, [SCRIPT, '--src', src, '--mount', MOUNT, '--out', out], {
      encoding: 'utf8',
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('1 directories, 1 files');
    expect(fs.existsSync(path.join(out, 'vfs', 'index.bin'))).toBe(true);

    const usage = spawnSync(process.execPath, [SCRIPT, '--src', src, '--out', out], { encoding: 'utf8' });
    expect(usage.status).toBe(2);
    expect(usage.stdout).toContain('usage: pack-lazy-tree.mjs');

    const bad = newDir('cli-bad');
    fs.writeFileSync(path.join(bad, 'x:y.txt'), 'x');
    const refused = spawnSync(process.execPath, [SCRIPT, '--src', bad, '--mount', MOUNT, '--out', out], {
      encoding: 'utf8',
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('x:y.txt');
  });
});
