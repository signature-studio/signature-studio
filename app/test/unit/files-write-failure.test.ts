// A failed write, or a removal that follows one, is not swallowed: the storage check (detectRoot) fails when its probe was not written, and reports (not fails on) a probe it cannot remove; an unpack reports a partial file it could not remove.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeDir } from '../helpers/fake-opfs.ts';
import { makeZip } from '../helpers/zipmake.ts';
import { detectRoot, OpfsFs } from '../../src/files/opfs.ts';
import { extractZip, type OpContext, planZip } from '../../src/files/ops.ts';
import { ZIP_LIMITS, ZipLimitError } from '../../src/files/zip-read.ts';

/** the stand-in's listing gives bare entries; a real one gives each file's handle, which OpfsFs reads the size through */
class Listing extends FakeDir {
  override async *entries(): AsyncIterable<[string, { kind: 'file' | 'directory' }]> {
    for (const n of this.dirs.keys()) yield [n, { kind: 'directory' }];
    for (const [n, f] of this.files) yield [n, Object.assign(f, { kind: 'file' as const })];
  }
}

const domError = (name: string): Error => Object.assign(new Error(name), { name });
const navOf = (root: FakeDir) => ({
  storage: {
    getDirectory: async () => root as unknown as FileSystemDirectoryHandle,
  },
});
const blobOf = (b: Buffer): Blob => new Blob([new Uint8Array(b)]);

/** a copy of the zip with the central directory's uncompressed size of the n-th entry replaced (a header that lies) */
function lieAboutSize(zip: Buffer, n: number, usize: number): Buffer {
  const out = Buffer.from(zip);
  let at = -1;
  for (let k = 0; k <= n; k++) at = out.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), at + 1);
  out.writeUInt32LE(usize, at + 24);
  return out;
}

const ctxOf = (fs: OpfsFs): OpContext => ({
  fs,
  signal: new AbortController().signal,
  progress: () => {},
  askConflict: async () => 'skip',
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('detectRoot (the storage check)', () => {
  it('a probe that cannot be removed is reported on the result: the storage works, so the check passes (ADR-010)', async () => {
    const root = new FakeDir();
    vi.spyOn(root, 'removeEntry').mockRejectedValue(domError('NoModificationAllowedError'));
    const d = await detectRoot(navOf(root));
    expect(d).toMatchObject({ persistent: true });
    expect(d.leftover).toContain('.ss-probe-');
    expect(d.leftover).toContain('could not be removed');
  });

  it('a probe that failed its check and also could not be removed: the check fails with the check error', async () => {
    const root = new FakeDir();
    vi.spyOn(root, 'removeEntry').mockRejectedValue(domError('NoModificationAllowedError'));
    vi.spyOn(root, 'getFileHandle').mockRejectedValue(domError('NotReadableError'));
    await expect(detectRoot(navOf(root))).rejects.toMatchObject({ code: 'failed' });
    await expect(detectRoot(navOf(root))).rejects.toThrow('NotReadableError');
  });

  it('when the probe could not even be made, the write error is the one reported (no probe to remove is no second error)', async () => {
    const root = new FakeDir();
    vi.spyOn(root, 'getFileHandle').mockRejectedValue(domError('QuotaExceededError'));
    await expect(detectRoot(navOf(root))).rejects.toThrow('The browser has no room left for this (storage quota).');
  });

  it('a probe whose write fails is given up before its removal: the write error is reported and no probe stays behind', async () => {
    const root = new FakeDir();
    const real = root.getFileHandle.bind(root);
    vi.spyOn(root, 'getFileHandle').mockImplementation(async (name: string, o?: { create?: boolean }) => {
      const f = await real(name, o);
      f.failWriteAfter = 0;
      return f;
    });
    await expect(detectRoot(navOf(root))).rejects.toThrow('The browser has no room left for this (storage quota).');
    expect([...root.files.keys()]).toEqual([]);
  });

  it('a working storage passes the check and leaves no probe behind', async () => {
    const root = new FakeDir();
    const d = await detectRoot(navOf(root));
    expect(d).toMatchObject({ persistent: true });
    expect([...root.files.keys()]).toEqual([]);
  });
});

describe('extractZip (a failed write and its cleanup)', () => {
  it('a damaged entry whose partial file cannot be removed: the failure says the file stays', async () => {
    const root = new Listing();
    const fs = new OpfsFs(root as unknown as FileSystemDirectoryHandle);
    const zip = makeZip([
      { name: Buffer.from('bad.bin'), data: Buffer.alloc(30, 1), method: 0 },
      { name: Buffer.from('good.bin'), data: Buffer.alloc(30, 2), method: 0 },
    ]);
    const lied = blobOf(lieAboutSize(zip, 0, 50));
    const plan = await planZip(lied, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    const real = fs.remove.bind(fs);
    vi.spyOn(fs, 'remove').mockImplementation((p: string) =>
      p === '/out/bad.bin' ? Promise.reject(domError('NoModificationAllowedError')) : real(p),
    );
    const r = await extractZip(ctxOf(fs), '/out', lied, plan);
    expect(r.written).toBe(1);
    expect(r.failed.some((f) => f.path === 'bad.bin' && f.reason.includes('could not be removed'))).toBe(true);
    expect((await fs.read('/out/good.bin')).size).toBe(30);
  });

  it('a refused unpack whose folder cannot be removed says so in the error, not only the limit', async () => {
    const root = new Listing();
    const fs = new OpfsFs(root as unknown as FileSystemDirectoryHandle);
    const zip = makeZip([
      { name: Buffer.from('a.bin'), data: Buffer.alloc(30, 1), method: 0 },
      { name: Buffer.from('b.bin'), data: Buffer.alloc(30, 2), method: 0 },
    ]);
    const blob = blobOf(zip);
    const plan = await planZip(blob, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    const real = fs.remove.bind(fs);
    vi.spyOn(fs, 'remove').mockImplementation((p: string) =>
      p === '/out' ? Promise.reject(domError('NoModificationAllowedError')) : real(p),
    );
    const err = await extractZip(ctxOf(fs), '/out', blob, plan, {
      ...ZIP_LIMITS,
      unpackedBytes: 40,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZipLimitError);
    expect((err as Error).message).toMatch(/\/out could not be removed/);
  });

  it('a write the browser refuses is reported on the result (refused) and the rest of the zip still unpacks (WEB-07)', async () => {
    const root = new Listing();
    const fs = new OpfsFs(root as unknown as FileSystemDirectoryHandle);
    const zip = makeZip([
      { name: Buffer.from('bad.bin'), data: Buffer.alloc(30, 1), method: 0 },
      { name: Buffer.from('good.bin'), data: Buffer.alloc(30, 2), method: 0 },
    ]);
    const blob = blobOf(zip);
    const plan = await planZip(blob, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    const real = fs.write.bind(fs);
    vi.spyOn(fs, 'write').mockImplementation((p: string, data, onBytes) =>
      p === '/out/bad.bin' ? Promise.reject(domError('QuotaExceededError')) : real(p, data, onBytes),
    );
    const r = await extractZip(ctxOf(fs), '/out', blob, plan);
    expect(r.refused).toMatch(/^QuotaExceededError/);
    expect(r.written).toBe(1);
    expect(r.failed.map((f) => f.path)).toEqual(['bad.bin']);
    expect((await fs.read('/out/good.bin')).size).toBe(30);
  });

  it('a damaged entry is not a refusal by the browser: the result carries no refused reason', async () => {
    const root = new Listing();
    const fs = new OpfsFs(root as unknown as FileSystemDirectoryHandle);
    const zip = makeZip([{ name: Buffer.from('bad.bin'), data: Buffer.alloc(30, 1), method: 0 }]);
    const lied = blobOf(lieAboutSize(zip, 0, 50));
    const plan = await planZip(lied, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    const r = await extractZip(ctxOf(fs), '/out', lied, plan);
    expect(r.failed).toHaveLength(1);
    expect(r).not.toHaveProperty('refused');
  });

  it('a partial file that was never written has nothing to remove: it is not reported as a stuck file', async () => {
    const root = new Listing();
    const fs = new OpfsFs(root as unknown as FileSystemDirectoryHandle);
    const zip = makeZip([{ name: Buffer.from('bad.bin'), data: Buffer.alloc(30, 1), method: 0 }]);
    const lied = blobOf(lieAboutSize(zip, 0, 50));
    const plan = await planZip(lied, { ...ZIP_LIMITS, unpackedBytes: 1000 });
    vi.spyOn(fs, 'remove').mockRejectedValue(domError('NotFoundError'));
    const r = await extractZip(ctxOf(fs), '/out', lied, plan);
    expect(r.written).toBe(0);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.reason).not.toContain('could not be removed');
  });
});
