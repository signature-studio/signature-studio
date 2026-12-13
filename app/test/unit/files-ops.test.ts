// The file manager's operations over an in-memory OPFS stand-in: zip extraction limits (zip bombs, the browser's room), folder zips, the name-conflict question, and the folder scan of the engine's dialog.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeDir } from '../helpers/fake-opfs.ts';
import { makeZip } from '../helpers/zipmake.ts';
import { OpfsFs } from '../../src/files/opfs.ts';
import {
  extractZip,
  folderToZip,
  type OpContext,
  planZip,
  putFiles,
  ROOM_MARGIN,
  roomProblem,
  scanFolder,
} from '../../src/files/ops.ts';
import { MAX_FILES } from '../../src/engine/filedlg.ts';
import { readZipDirectory, ZIP_LIMITS, ZipLimitError } from '../../src/files/zip-read.ts';

/** the stand-in's listing gives bare entries; a real one gives each file's handle, which OpfsFs reads the size through */
class Listing extends FakeDir {
  override async *entries(): AsyncIterable<[string, { kind: 'file' | 'directory' }]> {
    for (const n of this.dirs.keys()) yield [n, { kind: 'directory' }];
    for (const [n, f] of this.files) yield [n, Object.assign(f, { kind: 'file' as const })];
  }
}

function fsWith(): { root: Listing; fs: OpfsFs } {
  const root = new Listing();
  return { root, fs: new OpfsFs(root as unknown as FileSystemDirectoryHandle) };
}

const ctxOf = (fs: OpfsFs): OpContext => ({
  fs,
  signal: new AbortController().signal,
  progress: () => {},
  askConflict: async () => 'skip',
});

const text = async (fs: OpfsFs, path: string): Promise<string> =>
  new TextDecoder().decode(await (await fs.read(path)).arrayBuffer());

const blobOf = (b: Buffer): Blob => new Blob([new Uint8Array(b)]);

/** a copy of the zip with the central directory's uncompressed size of the n-th entry replaced (a header that lies) */
function lieAboutSize(zip: Buffer, n: number, usize: number): Buffer {
  const out = Buffer.from(zip);
  let at = -1;
  for (let k = 0; k <= n; k++) at = out.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), at + 1);
  out.writeUInt32LE(usize, at + 24);
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('extractZip', () => {
  it('writes every entry under the folder and reports them', async () => {
    const { fs } = fsWith();
    const zip = blobOf(
      makeZip([
        { name: Buffer.from('a/b.txt'), data: Buffer.from('bee'), method: 8 },
        { name: Buffer.from('c.txt'), data: Buffer.from('sea'), method: 0 },
      ]),
    );
    const r = await extractZip(ctxOf(fs), '/out', zip);
    expect(r.written).toBe(2);
    expect(r.failed).toEqual([]);
    expect(await text(fs, '/out/a/b.txt')).toBe('bee');
    expect(await text(fs, '/out/c.txt')).toBe('sea');
  });

  it('refuses the whole unpack when an entry inflates past its header, and leaves no part of it behind', async () => {
    const { fs } = fsWith();
    const liar = makeZip([
      { name: Buffer.from('liar.bin'), data: Buffer.from('x'.repeat(100)), method: 0 },
      { name: Buffer.from('ok.txt'), data: Buffer.from('fine'), method: 0 },
    ]);
    await expect(extractZip(ctxOf(fs), '/out', blobOf(lieAboutSize(liar, 0, 10)))).rejects.toThrow(
      /more than its header says/,
    );
    expect(await fs.stat('/out')).toBeNull();
  });

  it('a damaged entry is removed, and its bytes do not count against the limit', async () => {
    const { fs } = fsWith();
    const zip = makeZip([
      { name: Buffer.from('bad.bin'), data: Buffer.alloc(30, 1), method: 0 },
      { name: Buffer.from('good.bin'), data: Buffer.alloc(30, 2), method: 0 },
    ]);
    const lied = blobOf(lieAboutSize(zip, 0, 50));
    const plan = await planZip(lied, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    const r = await extractZip(ctxOf(fs), '/out', lied, plan, { ...ZIP_LIMITS, unpackedBytes: 40 });
    expect(r.failed.map((f) => f.path)).toEqual(['bad.bin']);
    expect(r.written).toBe(1);
    expect(r.bytes).toBe(30);
    expect(await fs.stat('/out/bad.bin')).toBeNull();
    expect((await fs.read('/out/good.bin')).size).toBe(30);
  });

  it('stops the whole unpack when the bytes in all pass the limit, and leaves no part of it behind', async () => {
    const { fs } = fsWith();
    const zip = blobOf(
      makeZip([
        { name: Buffer.from('one.bin'), data: Buffer.alloc(30, 1), method: 0 },
        { name: Buffer.from('two.bin'), data: Buffer.alloc(30, 2), method: 0 },
        { name: Buffer.from('three.bin'), data: Buffer.alloc(30, 3), method: 0 },
      ]),
    );
    const plan = await planZip(zip, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    await expect(extractZip(ctxOf(fs), '/out', zip, plan, { ...ZIP_LIMITS, unpackedBytes: 40 })).rejects.toBeInstanceOf(
      ZipLimitError,
    );
    expect(await fs.stat('/out')).toBeNull();
  });

  it('into a folder that already exists, a refused unpack removes what it wrote and keeps the folder as it was', async () => {
    const { fs } = fsWith();
    await fs.write('/out/keep.txt', new Blob(['mine']));
    const zip = blobOf(
      makeZip([
        { name: Buffer.from('a.bin'), data: Buffer.alloc(30, 1), method: 0 },
        { name: Buffer.from('b.bin'), data: Buffer.alloc(200, 2), method: 0 },
      ]),
    );
    const plan = await planZip(zip, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    await expect(
      extractZip(ctxOf(fs), '/out', zip, plan, { ...ZIP_LIMITS, unpackedBytes: 100 }),
    ).rejects.toBeInstanceOf(ZipLimitError);
    expect(await fs.stat('/out/a.bin')).toBeNull();
    expect(await text(fs, '/out/keep.txt')).toBe('mine');
  });

  it('into a folder that already exists, a refused unpack also removes the sub-folders it created', async () => {
    const { fs } = fsWith();
    await fs.write('/out/keep.txt', new Blob(['mine']));
    const zip = blobOf(
      makeZip([
        { name: Buffer.from('sub/deeper/a.bin'), data: Buffer.alloc(30, 1), method: 0 },
        { name: Buffer.from('b.bin'), data: Buffer.alloc(200, 2), method: 0 },
      ]),
    );
    const plan = await planZip(zip, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    await expect(
      extractZip(ctxOf(fs), '/out', zip, plan, { ...ZIP_LIMITS, unpackedBytes: 100 }),
    ).rejects.toBeInstanceOf(ZipLimitError);
    expect(await fs.stat('/out/sub')).toBeNull();
    expect(await text(fs, '/out/keep.txt')).toBe('mine');
  });

  it('refuses a zip that unpacks to more than the limit before anything is written', async () => {
    const { fs } = fsWith();
    const zip = blobOf(makeZip([{ name: Buffer.from('big.bin'), data: Buffer.alloc(200, 1), method: 0 }]));
    await expect(extractZip(ctxOf(fs), '/out', zip, undefined, { ...ZIP_LIMITS, unpackedBytes: 100 })).rejects.toThrow(
      ZipLimitError,
    );
    expect(await fs.stat('/out')).toBeNull();
  });

  it("refuses when the browser's room cannot hold the zip with its margin, and creates nothing", async () => {
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ usage: 0, quota: 1000 }) } });
    const { fs } = fsWith();
    const zip = blobOf(makeZip([{ name: Buffer.from('a.txt'), data: Buffer.from('abc'), method: 0 }]));
    await expect(extractZip(ctxOf(fs), '/out', zip)).rejects.toThrow(/Not enough room/);
    expect(await fs.stat('/out')).toBeNull();
  });

  it('does not refuse for room when the browser does not say how much it has', async () => {
    const { fs } = fsWith();
    const zip = blobOf(makeZip([{ name: Buffer.from('a.txt'), data: Buffer.from('abc'), method: 0 }]));
    expect((await extractZip(ctxOf(fs), '/out', zip)).written).toBe(1);
  });
});

describe('room', () => {
  it('keeps a margin back: the bytes plus ROOM_MARGIN must fit', () => {
    expect(roomProblem(10, 10 + ROOM_MARGIN)).toBeNull();
    expect(roomProblem(10, 10 + ROOM_MARGIN - 1)).toMatch(/Not enough room/);
    expect(roomProblem(10, null)).toBeNull();
  });
});

describe('folderToZip', () => {
  it('zips a folder with its folders, under the folder name', async () => {
    const { fs } = fsWith();
    await fs.write('/work/a.txt', new Blob(['alpha']));
    await fs.write('/work/sub/b.txt', new Blob(['beta']));
    const zip = await folderToZip(ctxOf(fs), '/work');
    const names = (await readZipDirectory(zip)).map((e) => e.name).sort();
    expect(names).toEqual(['work/a.txt', 'work/sub/', 'work/sub/b.txt']);
  });

  it('refuses a folder with more entries than the limit', async () => {
    const { fs } = fsWith();
    for (const n of ['a', 'b', 'c']) await fs.write(`/work/${n}.txt`, new Blob(['x']));
    await expect(folderToZip(ctxOf(fs), '/work', true, { entries: 2, bytes: 1e9 })).rejects.toThrow(ZipLimitError);
  });

  it('refuses a folder whose files are more bytes than the limit', async () => {
    const { fs } = fsWith();
    await fs.write('/work/a.bin', new Blob([new Uint8Array(30)]));
    await fs.write('/work/b.bin', new Blob([new Uint8Array(30)]));
    await expect(folderToZip(ctxOf(fs), '/work', true, { entries: 100, bytes: 50 })).rejects.toThrow(ZipLimitError);
  });
});

describe('the name-conflict question (Resolver)', () => {
  it('a names listing that fails for another reason stops the write: the failure is reported and the old file is kept', async () => {
    const { fs } = fsWith();
    await fs.write('/a.txt', new Blob(['old']));
    vi.spyOn(fs, 'names').mockRejectedValue(
      Object.assign(new Error('the folder is locked'), { name: 'NotReadableError' }),
    );
    const r = await putFiles(ctxOf(fs), '/', [{ path: 'a.txt', blob: new Blob(['new']) }]);
    expect(r.written).toBe(0);
    expect(r.failed).toEqual([{ path: 'a.txt', reason: 'NotReadableError: the folder is locked' }]);
    expect(await text(fs, '/a.txt')).toBe('old');
  });

  it('a folder that does not exist yet has no names: the file is written there', async () => {
    const { fs } = fsWith();
    const r = await putFiles(ctxOf(fs), '/fresh', [{ path: 'x.txt', blob: new Blob(['x']) }]);
    expect(r.written).toBe(1);
    expect(r.failed).toEqual([]);
    expect(await text(fs, '/fresh/x.txt')).toBe('x');
  });
});

describe('scanFolder (the engine folder dialog)', () => {
  it('stops listing once the volume cannot take a further file', async () => {
    const { root, fs } = fsWith();
    for (let i = 0; i < MAX_FILES + 88; i++)
      await root.getFileHandle(`f${String(i).padStart(4, '0')}`, { create: true });
    const fit = await scanFolder(fs, '/');
    expect(fit.items.length).toBe(MAX_FILES - 1);
    expect(fit.stopped).toBe(true);
    expect(fit.seen).toBe(MAX_FILES - 1);
  });

  it('reads the sizes of the files it looks at, not of the whole folder', async () => {
    const { root, fs } = fsWith();
    for (let i = 0; i < MAX_FILES + 2000; i++)
      await root.getFileHandle(`f${String(i).padStart(5, '0')}`, { create: true });
    const reads = [...root.files.values()].map((f) => vi.spyOn(f, 'getFile'));
    const fit = await scanFolder(fs, '/');
    expect(fit.items.length).toBe(MAX_FILES - 1);
    expect(reads.reduce((n, s) => n + s.mock.calls.length, 0)).toBeLessThanOrEqual(MAX_FILES - 1 + 32);
  });

  it('lists a folder that fits whole, without stopping', async () => {
    const { root, fs } = fsWith();
    await root.getFileHandle('only.wav', { create: true });
    const fit = await scanFolder(fs, '/');
    expect(fit.items.map((i) => i.opfs)).toEqual(['/only.wav']);
    expect(fit.stopped).toBe(false);
    expect(fit.left).toBe(0);
  });
});
