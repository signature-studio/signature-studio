#!/usr/bin/env node
// Packs an expanded install tree into the lazy install tree of decision 0314 (FLVFSIX1 v1): DIR/vfs/index.bin and the chunk objects DIR/vfs/<sha256>.chk.
// The readers are app/src/engine/vfs-index.ts (the page) and lift/harness/vfs_lazy.h (the C side); this writer follows them.
//
//   node app/scripts/pack-lazy-tree.mjs --src DIR --mount TEXT --out DIR
//
//   --src    the expanded tree. Every directory (an empty one too) and every file under it becomes an entry. Symbolic links and other special files are refused.
//   --mount  the guest directory the tree goes to, e.g. C:\Some Folder\Data (no trailing backslash; at most 259 UTF-16 units with the paths).
//   --out    receives DIR/vfs/index.bin and DIR/vfs/<sha256>.chk. DIR/vfs is made again on every run.
//
// The choices the format leaves open (the same tree gives the same bytes on every machine):
//   - Two streams, in this order. 0 "plain" (coding 0, identity) holds the files whose extension is in INCOMPRESSIBLE_EXTS (the list of pack-assets.mjs: those formats are compressed already).
//     1 "brotli" (coding 1) holds all the others. The files of a stream follow each other in the entry order. A stream with no files has no chunks.
//   - A chunk is CHUNK_BYTES of the logical bytes of its stream (the last chunk of a stream may be shorter). Its object name is the SHA-256 of the logical bytes.
//     A brotli object holds the encoded bytes (quality 6, the --lazy-quality default of pack-assets.mjs).
//   - The entries are sorted by the UTF-8 bytes of their paths (relative to the mount, '/' separated), and each path is prefix-compressed against the one before it.
//   - Every entry has the mtime BASE_FT (1980-01-01T00:00:00Z); the times of the source files are not read. A file has the ARCHIVE attribute (0x20), a directory 0.
//   - flags = 0: no per-file SHA-256. The chunk hashes check every logical byte, neither reader checks a per-file hash, and it would add 32 bytes per file to the index the page reads at start.
//   - small_max = 262144. The readers keep it and none of them acts on it.
//
// Nothing is cut to fit a limit: 65,536 entries, a path over 259 UTF-16 units, an invalid name, a symbolic link, and two chunks of the same bytes in streams of different codings are errors that name the path.
// After writing, the index is read back with the page's reader (parseIndex, entries: true) and compared with what was packed, and every chunk object is read back (brotli decoded)
// and its length and SHA-256 are compared with the index.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { parseIndex } from '../src/engine/vfs-index.ts';

export const CHUNK_BYTES = 1 << 20;
export const MAX_ENTRIES = 65536;
export const MAX_GUEST_UNITS = 259;
export const BASE_FT = 116444736000000000n + (BigInt(Date.UTC(1980, 0, 1)) / 1000n) * 10000000n;

const MAGIC = 'FLVFSIX1';
const SMALL_MAX = 262144;
const BROTLI_QUALITY = 6;
const ATTR_ARCHIVE = 0x20;
const MAX_NAME_UNITS = 255;
const FORBIDDEN_NAME_CHARS = '\\<>:"/|?*';
const STREAMS = [
  { name: 'plain', coding: 0 },
  { name: 'brotli', coding: 1 },
];
// The same list as INCOMPRESSIBLE_EXTS of pack-assets.mjs (keep the two in step until both read one module).
const INCOMPRESSIBLE_EXTS = new Set([
  'ogg',
  'flac',
  'wv',
  'mp3',
  'mp4',
  'm4a',
  'aac',
  'opus',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'avif',
  'gif',
  'zip',
  'gz',
  'zst',
  'br',
  '7z',
  'xz',
]);
const USAGE = 'usage: pack-lazy-tree.mjs --src DIR --mount TEXT --out DIR';

export class PackError extends Error {}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

class ByteWriter {
  constructor() {
    this.parts = [];
  }
  bytes(b) {
    this.parts.push(b);
  }
  u8(v) {
    this.parts.push(Buffer.from([v]));
  }
  u32(v) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    this.parts.push(b);
  }
  u64(v) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(v);
    this.parts.push(b);
  }
  varint(v) {
    const o = [];
    while (v >= 0x80) {
      o.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    o.push(v);
    this.parts.push(Buffer.from(o));
  }
  buffer() {
    return Buffer.concat(this.parts);
  }
}

// One chunk at a time: the logical bytes of a stream are cut into CHUNK_BYTES, each chunk is hashed and written as its object as soon as it is full.
class StreamWriter {
  constructor(name, coding, vfsDir, objects) {
    this.name = name;
    this.coding = coding;
    this.vfsDir = vfsDir;
    this.objects = objects;
    this.buf = Buffer.allocUnsafe(CHUNK_BYTES);
    this.fill = 0;
    this.logical = 0;
    this.chunks = [];
    this.file = '';
  }
  get position() {
    return this.logical + this.fill;
  }
  append(bytes) {
    let at = 0;
    while (at < bytes.length) {
      const n = Math.min(CHUNK_BYTES - this.fill, bytes.length - at);
      bytes.copy(this.buf, this.fill, at, at + n);
      this.fill += n;
      at += n;
      if (this.fill === CHUNK_BYTES) this.flush();
    }
  }
  finish() {
    if (this.fill > 0) this.flush();
  }
  flush() {
    const piece = this.buf.subarray(0, this.fill);
    const hex = sha256(piece);
    const seen = this.objects.get(hex);
    if (seen !== undefined && seen !== this.coding)
      throw new PackError(
        `${this.file}: a chunk with the bytes of ${hex} is in a stream of coding ${seen} and in one of coding ${this.coding}; one object name cannot hold both`,
      );
    if (seen === undefined) {
      const stored =
        this.coding === 1
          ? zlib.brotliCompressSync(piece, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
            })
          : piece;
      fs.writeFileSync(path.join(this.vfsDir, `${hex}.chk`), stored, { flag: 'wx' });
      this.objects.set(hex, this.coding);
    }
    this.chunks.push(hex);
    this.logical += piece.length;
    this.fill = 0;
  }
}

function feedFile(w, e, buf) {
  const fd = fs.openSync(e.abs, 'r');
  try {
    let left = e.size;
    while (left > 0) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, left), null);
      if (n === 0) break;
      w.append(buf.subarray(0, n));
      left -= n;
    }
    if (left > 0 || fs.readSync(fd, buf, 0, 1, null) !== 0)
      throw new PackError(`${e.rel}: the file changed while it was packed`);
  } finally {
    fs.closeSync(fd);
  }
}

// Why a name of one guest path component cannot be used, or null. The rules are those of the seed list (lift/harness/vfs_seed.h, vs_guest_problem).
function nameProblem(name) {
  if (name === '') return 'has an empty component';
  if (name === '.' || name === '..') return "has a '.' or '..' component";
  if (name.endsWith(' ') || name.endsWith('.')) return 'has a component that ends with a space or a period';
  for (const ch of name) {
    const c = ch.codePointAt(0);
    if (c < 0x20 || c === 0x7f || FORBIDDEN_NAME_CHARS.includes(ch))
      return `has the character ${JSON.stringify(ch)}, which a Windows name cannot have`;
  }
  if (name.length > MAX_NAME_UNITS)
    return `has a component of ${name.length} characters (the limit is ${MAX_NAME_UNITS})`;
  return null;
}

function checkMount(mount) {
  if (!/^[Cc]:\\/.test(mount)) throw new PackError(`--mount ${mount}: must start with C:\\`);
  if (mount.length > MAX_GUEST_UNITS)
    throw new PackError(`--mount ${mount}: ${mount.length} UTF-16 units, the limit is ${MAX_GUEST_UNITS}`);
  for (const c of mount.slice(3).split('\\')) {
    const problem = nameProblem(c);
    if (problem) throw new PackError(`--mount ${mount}: ${problem}`);
  }
}

function walkTree(src) {
  const found = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const visit = (dir, relDir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true, encoding: 'buffer' })) {
      let name;
      try {
        name = utf8.decode(d.name);
      } catch {
        const where = relDir ? `${relDir}/` : '';
        throw new PackError(`${where}<not UTF-8: ${d.name.toString('hex')}>: the name is not valid UTF-8`);
      }
      const rel = relDir ? `${relDir}/${name}` : name;
      const problem = nameProblem(name);
      if (problem) throw new PackError(`${rel}: ${problem}`);
      const abs = path.join(dir, name);
      if (d.isSymbolicLink()) throw new PackError(`${rel}: a symbolic link is not packed`);
      if (d.isDirectory()) {
        found.push({ kind: 'dir', rel, abs, size: 0 });
        visit(abs, rel);
      } else if (d.isFile()) {
        found.push({ kind: 'file', rel, abs, size: fs.lstatSync(abs).size });
      } else {
        throw new PackError(`${rel}: only files and directories are packed`);
      }
    }
  };
  visit(src, '');
  return found;
}

function streamOf(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  return INCOMPRESSIBLE_EXTS.has(ext) ? 0 : 1;
}

function collectEntries(src, mount) {
  const found = walkTree(src).map((e) => ({ ...e, bytes: Buffer.from(e.rel, 'utf8') }));
  found.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
  if (found.length > MAX_ENTRIES)
    throw new PackError(`${found[MAX_ENTRIES].rel}: the tree has ${found.length} entries, the limit is ${MAX_ENTRIES}`);
  const lower = new Map();
  for (const e of found) {
    const guest = `${mount}\\${e.rel.replaceAll('/', '\\')}`;
    if (guest.length > MAX_GUEST_UNITS)
      throw new PackError(
        `${e.rel}: the guest path is ${guest.length} UTF-16 units, the limit is ${MAX_GUEST_UNITS} (the mount, a backslash and the path)`,
      );
    const key = e.rel.replace(/[A-Z]+/g, (s) => s.toLowerCase());
    const other = lower.get(key);
    if (other !== undefined)
      throw new PackError(
        `${e.rel}: the same name as ${other} except for the case; the guest file system does not tell them apart`,
      );
    lower.set(key, e.rel);
    if (e.kind === 'file') e.stream = streamOf(e.rel);
  }
  return found;
}

function buildIndex(mount, entries, streams) {
  const w = new ByteWriter();
  w.bytes(Buffer.from(MAGIC, 'ascii'));
  w.u32(1);
  w.u32(0);
  w.u32(SMALL_MAX);
  w.u64(BASE_FT);
  const nd = entries.filter((e) => e.kind === 'dir').length;
  w.varint(streams.length);
  w.varint(nd);
  w.varint(entries.length - nd);
  const mountBytes = Buffer.from(mount, 'utf8');
  w.varint(mountBytes.length);
  w.bytes(mountBytes);
  for (const s of streams) {
    const name = Buffer.from(s.name, 'ascii');
    w.varint(name.length);
    w.bytes(name);
    w.u8(s.coding);
    w.varint(CHUNK_BYTES);
    w.varint(s.chunks.length);
    w.varint(s.logical);
    for (const hex of s.chunks) w.bytes(Buffer.from(hex, 'hex'));
  }
  let prev = Buffer.alloc(0);
  for (const e of entries) {
    const isDir = e.kind === 'dir';
    const common = commonPrefix(prev, e.bytes);
    w.u8(isDir ? 1 : 0);
    w.varint(common);
    w.varint(e.bytes.length - common);
    w.bytes(e.bytes.subarray(common));
    w.varint(0);
    w.u8(isDir ? 0 : ATTR_ARCHIVE);
    if (!isDir) {
      w.u8(e.stream);
      w.varint(e.size);
    }
    prev = e.bytes;
  }
  return w.buffer();
}

// The index read back by the page's reader, compared with what was packed.
function checkIndex(bytes, model) {
  const idx = parseIndex(bytes, { entries: true });
  const fail = (what) => {
    throw new PackError(`the index does not hold what was packed: ${what}`);
  };
  if (idx.version !== 1 || idx.flags !== 0 || idx.smallMax !== SMALL_MAX)
    fail(`header version ${idx.version}, flags ${idx.flags}, small_max ${idx.smallMax}`);
  if (idx.baseFt !== BASE_FT) fail(`base time ${idx.baseFt}`);
  if (idx.mount !== model.mount) fail(`mount ${idx.mount}`);
  if (idx.streams.length !== model.streams.length)
    fail(`${idx.streams.length} streams, ${model.streams.length} packed`);
  model.streams.forEach((m, i) => {
    const s = idx.streams[i];
    const same =
      s.name === m.name &&
      s.coding === m.coding &&
      s.chunkSize === CHUNK_BYTES &&
      s.logical === m.logical &&
      s.chunks.length === m.chunks.length &&
      s.chunks.every((h, k) => h === m.chunks[k]);
    if (!same) fail(`stream ${m.name}`);
  });
  if (idx.entries.length !== model.entries.length)
    fail(`${idx.entries.length} entries, ${model.entries.length} packed`);
  model.entries.forEach((m, i) => {
    const e = idx.entries[i];
    const same =
      e.path === m.rel &&
      e.kind === m.kind &&
      e.attrs === (m.kind === 'dir' ? 0 : ATTR_ARCHIVE) &&
      e.mtimeFt === BASE_FT &&
      (m.kind === 'dir' || (e.stream === m.stream && e.size === m.size && e.offset === m.offset));
    if (!same) fail(`entry ${i} (${m.rel})`);
  });
  return idx;
}

// Every chunk object of the streams, read back and decoded (brotli): its length and its SHA-256 must be the index's.
export function verifyChunks(vfsDir, streams) {
  const done = new Set();
  for (const s of streams) {
    s.chunks.forEach((hex, k) => {
      if (done.has(hex)) return;
      const want = Math.min(s.chunkSize, s.logical - k * s.chunkSize);
      let bytes;
      try {
        const stored = fs.readFileSync(path.join(vfsDir, `${hex}.chk`));
        bytes = s.coding === 1 ? zlib.brotliDecompressSync(stored) : stored;
      } catch (e) {
        throw new PackError(`chunk ${hex} of stream ${s.name} cannot be read back: ${e.message}`);
      }
      if (bytes.length !== want)
        throw new PackError(`chunk ${hex} of stream ${s.name} is ${bytes.length} bytes, the index says ${want}`);
      if (sha256(bytes) !== hex) throw new PackError(`chunk ${hex} of stream ${s.name} does not hash to its name`);
      done.add(hex);
    });
  }
}

export function packLazyTree({ src, mount, out }) {
  checkMount(mount);
  const srcAbs = path.resolve(src);
  const outAbs = path.resolve(out);
  const inside = path.relative(srcAbs, outAbs);
  if (inside === '' || (inside.split(path.sep)[0] !== '..' && !path.isAbsolute(inside)))
    throw new PackError(`--out ${outAbs} is inside --src ${srcAbs}`);
  const entries = collectEntries(srcAbs, mount);

  const vfsDir = path.join(outAbs, 'vfs');
  fs.rmSync(vfsDir, { recursive: true, force: true });
  fs.mkdirSync(vfsDir, { recursive: true });
  const objects = new Map();
  const streams = STREAMS.map((s) => new StreamWriter(s.name, s.coding, vfsDir, objects));
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  for (const e of entries) {
    if (e.kind !== 'file') continue;
    const w = streams[e.stream];
    e.offset = w.position;
    w.file = e.rel;
    feedFile(w, e, buf);
  }
  for (const w of streams) w.finish();

  const indexBytes = buildIndex(mount, entries, streams);
  fs.writeFileSync(path.join(vfsDir, 'index.bin'), indexBytes);
  const parsed = checkIndex(indexBytes, { mount, entries, streams });
  verifyChunks(vfsDir, parsed.streams);

  const dirs = entries.filter((e) => e.kind === 'dir').length;
  return {
    dirs,
    files: entries.length - dirs,
    streams: streams.map((s) => ({ name: s.name, coding: s.coding, chunks: s.chunks.length, logical: s.logical })),
    objects: objects.size,
    indexBytes: indexBytes.length,
  };
}

function main(argv) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: { src: { type: 'string' }, mount: { type: 'string' }, out: { type: 'string' } },
      strict: true,
    }).values;
  } catch {
    args = {};
  }
  if (!args.src || args.mount === undefined || !args.out) {
    console.log(USAGE);
    return 2;
  }
  try {
    const r = packLazyTree({ src: args.src, mount: args.mount, out: args.out });
    const streams = r.streams.map((s) => `${s.name} (coding ${s.coding}): ${s.chunks} chunks, ${s.logical} bytes`);
    console.log(
      `pack-lazy-tree: ${r.dirs} directories, ${r.files} files; ${streams.join('; ')}; ${r.objects} chunk objects; index ${r.indexBytes} bytes`,
    );
    return 0;
  } catch (e) {
    console.error(`pack-lazy-tree: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv.slice(2));
