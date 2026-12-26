// The file manager's operations (decision 0216, opfs1): put things from outside into the OPFS (files, folders, a zip extracted), take things out (a file, a folder as a zip), with progress,
// cancel, and one question per operation when a name is already taken. The browser APIs are only used through OpfsFs and the Blob / stream types, so a test in Chrome drives these functions directly.
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { baseName, extOf, formatBytes, joinPath, normalizePath, safeRelative, uniqueName } from './paths.ts';
import { freeRoom, type FsEntry, OpfsFs, refusedByBrowser } from './opfs.ts';
import { FolderFit } from './select.ts';
import {
  crc32Update,
  entryStream,
  readZipDirectory,
  ZIP_LIMITS,
  type ZipEntry,
  ZipError,
  ZipLimitError,
  type ZipLimits,
} from './zip-read.ts';

export type Conflict = 'replace' | 'keep-both' | 'skip';

export interface OpProgress {
  label: string;
  /** items finished / total items (0 total = unknown) */
  done: number;
  total: number;
  bytes: number;
  totalBytes: number;
}

export interface OpContext {
  fs: OpfsFs;
  signal: AbortSignal;
  progress(p: OpProgress): void;
  /** called once per operation, at the first name that is already taken; the answer is applied to the rest of the operation. 'cancel' stops the operation. */
  askConflict(name: string, existing: 'file' | 'directory'): Promise<Conflict | 'cancel'>;
}

export interface OpResult {
  written: number;
  skipped: number;
  failed: { path: string; reason: string }[];
  /** names that were changed to be acceptable (Windows rules) or numbered: [from, to] */
  renamed: [string, string][];
  bytes: number;
  cancelled: boolean;
  /** set only when the browser refused a write (refusedByBrowser): the first such reason. The engine's answer is a failure for it (WEB-07) */
  refused?: string;
}

export const newResult = (): OpResult => ({
  written: 0,
  skipped: 0,
  failed: [],
  renamed: [],
  bytes: 0,
  cancelled: false,
});

class Cancelled extends Error {}

/** one question per operation: remembers the answer */
class Resolver {
  private answer: Conflict | null = null;
  private readonly cache = new Map<string, Set<string>>();
  private readonly ctx: OpContext;
  constructor(ctx: OpContext) {
    this.ctx = ctx;
  }

  /** the names taken in dir; a folder that does not exist yet has none. Any other failure is raised: an empty list would let a taken name be written over (the conflict question would be skipped) */
  private async names(dir: string): Promise<Set<string>> {
    let s = this.cache.get(dir);
    if (!s) {
      s = await this.ctx.fs.names(dir).catch((e: unknown) => {
        if ((e as { name?: string })?.name === 'NotFoundError') return new Set<string>();
        throw e;
      });
      this.cache.set(dir, s);
    }
    return s;
  }

  /** the name to write `name` as in `dir` ('' = skip). Creates nothing. */
  async fileName(dir: string, name: string, result: OpResult): Promise<string> {
    const taken = await this.names(dir);
    if (!taken.has(name.toLowerCase())) {
      taken.add(name.toLowerCase());
      return name;
    }
    const actual = (await this.ctx.fs.findCI(dir, name)) ?? name;
    const st = await this.ctx.fs.stat(joinPath(dir, actual));
    if (this.answer === null) {
      const a = await this.ctx.askConflict(actual, st?.kind ?? 'file');
      if (a === 'cancel') throw new Cancelled();
      this.answer = a;
    }
    if (this.answer === 'skip') {
      result.skipped++;
      return '';
    }
    if (this.answer === 'keep-both') {
      const n = uniqueName(name, taken);
      taken.add(n.toLowerCase());
      result.renamed.push([name, n]);
      return n;
    }
    await this.ctx.fs.remove(joinPath(dir, actual));
    return name;
  }

  /** the existing folder name that matches `name` ignoring case, else `name`; a file in the way is a conflict like any other */
  async dirName(dir: string, name: string, result: OpResult): Promise<string> {
    const actual = await this.ctx.fs.findCI(dir, name);
    if (actual === null) {
      (await this.names(dir)).add(name.toLowerCase());
      return name;
    }
    const st = await this.ctx.fs.stat(joinPath(dir, actual));
    if (st?.kind === 'directory') return actual;
    return this.fileName(dir, name, result);
  }
}

const check = (ctx: OpContext): void => {
  if (ctx.signal.aborted) throw new Cancelled();
};

export interface Incoming {
  /** relative path inside the destination ('a/b/c.wav' or 'c.wav'); '/' and '\\' both separate */
  path: string;
  blob: Blob;
}

/** write files (with their folders) under destDir */
export async function putFiles(ctx: OpContext, destDir: string, items: Incoming[]): Promise<OpResult> {
  const result = newResult();
  const res = new Resolver(ctx);
  const total = items.length;
  const totalBytes = items.reduce((n, i) => n + i.blob.size, 0);
  let done = 0,
    bytes = 0;
  try {
    for (const it of items) {
      check(ctx);
      const rel = safeRelative(it.path);
      if (!rel) {
        result.failed.push({ path: it.path, reason: 'unsafe path (.. or a drive letter)' });
        done++;
        continue;
      }
      if (rel.changed) result.renamed.push([it.path, rel.parts.join('/')]);
      try {
        let dir = normalizePath(destDir);
        for (const part of rel.parts.slice(0, -1)) {
          const n = await res.dirName(dir, part, result);
          if (n === '') throw new Error('a file is in the way of a folder');
          dir = joinPath(dir, n);
          await ctx.fs.mkdir(dir);
        }
        const leaf = rel.parts[rel.parts.length - 1]!;
        const name = await res.fileName(dir, leaf, result);
        if (name === '') {
          done++;
          continue;
        }
        ctx.progress({ label: it.path, done, total, bytes, totalBytes });
        await ctx.fs.write(joinPath(dir, name), it.blob, (n) => {
          bytes += n;
          if (ctx.signal.aborted) throw new Cancelled();
        });
        result.written++;
      } catch (e) {
        if (e instanceof Cancelled) throw e;
        result.failed.push({ path: it.path, reason: describe(e) });
      }
      done++;
      ctx.progress({ label: it.path, done, total, bytes, totalBytes });
    }
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e;
    result.cancelled = true;
  }
  result.bytes = bytes;
  return result;
}

const describe = (e: unknown): string =>
  e instanceof ZipError
    ? e.message
    : (e as { name?: string }).name
      ? `${(e as Error).name}: ${(e as Error).message}`
      : String(e);

export interface ZipPlan {
  entries: ZipEntry[];
  files: ZipEntry[];
  totalBytes: number;
  /** the common first folder, if every entry is inside one ('Project/'), else '' */
  topFolder: string;
  nameSources: Record<string, number>;
}

/** the room an unpack keeps free on top of the bytes it writes (the browser's own bookkeeping, and what it writes meanwhile) */
export const ROOM_MARGIN = 64 * 1024 * 1024;

/** why `needed` bytes do not fit into the browser's `free` room, or null when they fit (or the browser did not say) */
export const roomProblem = (needed: number, free: number | null): string | null =>
  free !== null && needed + ROOM_MARGIN > free
    ? `Not enough room (${formatBytes(needed)} needed, ${formatBytes(free)} free, ${formatBytes(ROOM_MARGIN)} kept back).`
    : null;

export async function planZip(blob: Blob, limits: ZipLimits = ZIP_LIMITS): Promise<ZipPlan> {
  const entries = await readZipDirectory(blob, limits);
  const files = entries.filter((e) => !e.isDir);
  const nameSources: Record<string, number> = {};
  for (const e of entries) nameSources[e.nameSource] = (nameSources[e.nameSource] ?? 0) + 1;
  const firsts = new Set(entries.map((e) => e.name.replace(/\\/g, '/').split('/')[0]));
  const topFolder =
    firsts.size === 1 && entries.every((e) => e.name.replace(/\\/g, '/').includes('/')) ? [...firsts][0]! : '';
  return { entries, files, totalBytes: files.reduce((n, e) => n + e.size, 0), topFolder, nameSources };
}

/** extract every entry of the zip under destDir (the caller picks the folder); entry by entry, straight from the zip's byte stream into the OPFS file; each file's CRC-32 is checked and a mismatch removes the file.
 * Bounded: refused up front when the browser's room cannot hold the zip (with ROOM_MARGIN); an entry that inflates past its declared size, or more bytes than limits.unpackedBytes in all, refuses the whole unpack (ZipLimitError) and removes the folder it created, so no part of it stays */
export async function extractZip(
  ctx: OpContext,
  destDir: string,
  blob: Blob,
  plan?: ZipPlan,
  limits: ZipLimits = ZIP_LIMITS,
): Promise<OpResult> {
  const result = newResult();
  const p = plan ?? (await planZip(blob, limits));
  const short = roomProblem(p.totalBytes, await freeRoom());
  if (short) throw new ZipError(short);
  const res = new Resolver(ctx);
  const total = p.files.length;
  let done = 0,
    bytes = 0;
  const created = (await ctx.fs.stat(destDir)) === null;
  const written: string[] = [];
  const made: string[] = [];
  /** a removal that fails leaves its part of the unpack in the folder: it is kept here and reported, never dropped (a file that was never written has nothing to remove) */
  const stuck: { path: string; reason: string }[] = [];
  /** the first write the browser refused (no room, no permission); it is the result's `refused` */
  let refused: string | undefined;
  /** a stuck path is reported as the other failures are: relative to the unpack's folder, as the archive names it */
  const within = (p: string): string => (p.startsWith(destDir + '/') ? p.slice(destDir.length + 1) : p);
  const tidy = (p: string): Promise<void> =>
    ctx.fs.remove(p).then(
      () => {},
      (r: unknown) => {
        if ((r as { name?: string })?.name !== 'NotFoundError')
          stuck.push({ path: within(p), reason: `could not be removed: ${describe(r)}` });
      },
    );
  const ensured = new Set<string>();
  const ensure = async (dir: string): Promise<void> => {
    if (ensured.has(dir)) return;
    if ((await ctx.fs.stat(dir)) === null) made.push(dir);
    await ctx.fs.mkdir(dir);
    ensured.add(dir);
  };
  await ctx.fs.mkdir(destDir);
  try {
    for (const e of p.entries) {
      check(ctx);
      const rel = safeRelative(e.name);
      if (!rel) {
        result.failed.push({ path: e.name, reason: 'unsafe path (.. or a drive letter)' });
        if (!e.isDir) done++;
        continue;
      }
      if (rel.changed) result.renamed.push([e.name, rel.parts.join('/')]);
      try {
        let dir = normalizePath(destDir);
        const dirParts = e.isDir ? rel.parts : rel.parts.slice(0, -1);
        for (const part of dirParts) {
          const n = await res.dirName(dir, part, result);
          if (n === '') throw new Error('a file is in the way of a folder');
          dir = joinPath(dir, n);
          await ensure(dir);
        }
        if (e.isDir) continue;
        const name = await res.fileName(dir, rel.parts[rel.parts.length - 1]!, result);
        if (name === '') {
          done++;
          continue;
        }
        ctx.progress({ label: e.name, done, total, bytes, totalBytes: p.totalBytes });
        const path = joinPath(dir, name);
        let crc = 0,
          got = 0;
        const src = (await entryStream(blob, e)).pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, c) {
              if (ctx.signal.aborted) throw new Cancelled();
              // the header's size is what the entry may inflate to: one byte more is a lie (a zip bomb), and the file is cut off there
              if (got + chunk.length > e.size)
                throw new ZipLimitError(`${e.name} inflates to more than its header says (${e.size} bytes).`);
              if (bytes + chunk.length > limits.unpackedBytes)
                throw new ZipLimitError(`The zip unpacks to more than ${limits.unpackedBytes} bytes (limit).`);
              crc = crc32Update(crc, chunk);
              got += chunk.length;
              bytes += chunk.length;
              c.enqueue(chunk);
            },
          }),
        );
        try {
          await ctx.fs.write(path, src);
          if (got !== e.size) throw new ZipError(`size ${got} instead of ${e.size}`);
          if (crc !== e.crc32) throw new ZipError(`CRC-32 mismatch (the zip is damaged)`);
        } catch (err) {
          await tidy(path);
          bytes -= got;
          throw err;
        }
        written.push(path);
        result.written++;
      } catch (err) {
        if (err instanceof Cancelled || err instanceof ZipLimitError) throw err;
        result.failed.push({ path: e.name, reason: describe(err) });
        if (refused === undefined && refusedByBrowser(err)) refused = describe(err);
      }
      done++;
      ctx.progress({ label: e.name, done, total, bytes, totalBytes: p.totalBytes });
    }
  } catch (e) {
    if (e instanceof Cancelled) {
      result.cancelled = true;
    } else {
      if (created) await tidy(destDir);
      else {
        for (const f of written) await tidy(f);
        for (const d of made.reverse()) await tidy(d);
      }
      if (stuck.length > 0) {
        const Failure = e instanceof ZipLimitError ? ZipLimitError : ZipError;
        throw new Failure(`${describe(e)}; ${stuck.map((s) => `${s.path} ${s.reason}`).join('; ')}`, { cause: e });
      }
      throw e;
    }
  }
  result.failed.push(...stuck);
  if (refused !== undefined) result.refused = refused;
  result.bytes = bytes;
  return result;
}

const STORED_EXT = new Set([
  'zip',
  'mp3',
  'ogg',
  'oga',
  'flac',
  'm4a',
  'aac',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  '7z',
  'rar',
  'gz',
  'br',
  'mp4',
]);

/** how big a folder may be zipped for a download: the zip is built in the browser's memory (in Blob pieces), and entries/bytes past these are refused */
export const FOLDER_ZIP_LIMITS = { entries: ZIP_LIMITS.entries, bytes: 1.5 * 1024 ** 3 };

const statFile = async (fs: OpfsFs, e: FsEntry): Promise<FsEntry> => {
  try {
    const f = await (e.handle ?? (await fs.fileHandle(e.path))).getFile();
    return { ...e, size: f.size, modified: f.lastModified };
  } catch {
    return e;
  }
};

/** the tree under `path`, depth first, one folder at a time as the browser lists it (OpfsFs.each): nothing beyond the point where `visit` returns false is listed or read.
 * A file is handed over with its size and date, read 32 at a time as OpfsFs.list reads them (a file that cannot be read counts 0). Returns false when `visit` stopped the walk. */
async function walkTree(fs: OpfsFs, path: string, visit: (e: FsEntry) => boolean): Promise<boolean> {
  const BATCH = 32;
  let batch: FsEntry[] = [];
  const flush = async (): Promise<boolean> => {
    const files = await Promise.all(batch.map((e) => statFile(fs, e)));
    batch = [];
    for (const e of files) if (!visit(e)) return false;
    return true;
  };
  for await (const e of fs.each(path)) {
    if (e.kind === 'directory') {
      if (!(await flush())) return false;
      if (!visit(e)) return false;
      if (!(await walkTree(fs, e.path, visit))) return false;
    } else {
      batch.push(e);
      if (batch.length >= BATCH && !(await flush())) return false;
    }
  }
  return flush();
}

/** every file under `path` as a zip Blob (fflate's streaming Zip: names are UTF-8 with the language-encoding flag; files already compressed by their format are stored, the rest deflated at level 3).
 * Refused with a ZipLimitError past limits.entries (folders and files) or limits.bytes (the files' sizes, and the zip's own size). The output is kept in Blob pieces of about 8 MiB, not in one array. */
export async function folderToZip(
  ctx: OpContext,
  path: string,
  includeTop = true,
  limits: { entries: number; bytes: number } = FOLDER_ZIP_LIMITS,
): Promise<Blob> {
  const base = normalizePath(path);
  const topName = baseName(base);
  const files: FsEntry[] = [];
  const dirs: string[] = [];
  let listed = 0;
  await walkTree(ctx.fs, base, (e) => {
    if (dirs.length + files.length >= limits.entries)
      throw new ZipLimitError(`The folder holds more than ${limits.entries} folders and files.`);
    if (e.kind === 'directory') {
      dirs.push(e.path);
    } else {
      files.push(e);
      listed += e.size;
      if (listed > limits.bytes)
        throw new ZipLimitError(`The folder is more than ${formatBytes(limits.bytes)} (limit for a zip).`);
    }
    return true;
  });
  const totalBytes = listed;
  let chunks: Uint8Array[] = [];
  const parts: Blob[] = [];
  let failure: unknown = null;
  let pending = 0,
    out = 0;
  let finished: () => void = () => {};
  const finishedP = new Promise<void>((r) => {
    finished = r;
  });
  const zip = new Zip((err, data, final) => {
    if (err) {
      failure = err;
      finished();
      return;
    }
    chunks.push(data);
    pending += data.length;
    out += data.length;
    if (final) finished();
  });
  const rel = (p: string): string =>
    includeTop && topName ? topName + p.slice(base.length) : p.slice(base.length + 1);
  let bytes = 0,
    done = 0;
  for (const d of dirs) {
    const f = new ZipPassThrough(rel(d).replace(/^\//, '') + '/');
    zip.add(f);
    f.push(new Uint8Array(0), true);
  }
  for (const fe of files) {
    check(ctx);
    ctx.progress({ label: fe.path, done, total: files.length, bytes, totalBytes });
    const stored = STORED_EXT.has(extOf(fe.name));
    const zf = stored
      ? new ZipPassThrough(rel(fe.path).replace(/^\//, ''))
      : new ZipDeflate(rel(fe.path).replace(/^\//, ''), { level: 3 });
    zf.mtime = fe.modified || Date.now();
    zip.add(zf);
    const r = (await ctx.fs.read(fe.path)).stream().getReader();
    for (;;) {
      const { done: end, value } = await r.read();
      if (end) break;
      zf.push(value, false);
      bytes += value.length;
      if (out > limits.bytes) throw new ZipLimitError(`The zip would be more than ${formatBytes(limits.bytes)}.`);
      if (pending > 8 << 20) {
        parts.push(new Blob(chunks as BlobPart[]));
        chunks = [];
        pending = 0;
        await new Promise((res) => setTimeout(res, 0));
        check(ctx);
      }
    }
    zf.push(new Uint8Array(0), true);
    done++;
  }
  zip.end();
  await finishedP;
  if (failure) throw failure;
  ctx.progress({ label: '', done, total: files.length, bytes, totalBytes });
  parts.push(new Blob(chunks as BlobPart[]));
  return new Blob(parts, { type: 'application/zip' });
}

/** Collect the metadata of the files in a folder. */
export async function scanFolder(fs: OpfsFs, dir: string): Promise<FolderFit> {
  const fit = new FolderFit();
  await walkTree(fs, dir, (e) => {
    if (e.kind === 'file') fit.add({ name: e.name, path: e.path, size: e.size, modified: e.modified });
    return true;
  });
  return fit;
}

/** hand a Blob to the browser's download (the person's own click is the gesture; nothing is uploaded) */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export { Cancelled };
