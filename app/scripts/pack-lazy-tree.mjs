#!/usr/bin/env node
// Packs a directory tree (the verified expanded FL install tree, lift/out-app/host-extra/resources) into a lazy install tree (decision 0314, FLVFSIX1 v1):
// the index `index.bin` and the immutable chunk objects `<sha256>.chk` (pack-assets.mjs puts them in the key-prefix directories of the bundle, br/ and raw/). The grammar is the one that app/src/engine/vfs-index.ts and lift/harness/vfs_lazy.h read.
//
//   node scripts/pack-lazy-tree.mjs --src DIR --out DIR [--mount 'C:\Program Files\Image-Line\FL Studio 21'] [--quality 6]
//
// The output is DIR/index.bin, DIR/tree.json (the mount, the SHA-256 and size of the index, the number of distinct chunk objects), DIR/br/<sha256>.chk (the brotli streams' objects,
// stored brotli-coded) and DIR/raw/<sha256>.chk (the identity streams' objects). pack-seed.mjs --lazy-tree names the index in the seed list (the row of decision 0314),
// and pack-assets.mjs --lazy-tree puts the objects in the bucket's br/ and raw/ layouts. The tree is packed once, before the seed pack is made.
// Two streams: `brotli` (coding 1: the stored object is brotli-compressed, served with Content-Encoding br) for the files that compress, and `identity`
// (coding 0: the stored object is the bytes) for the files of INCOMPRESSIBLE_EXTS (media that brotli does not shrink). A file's bytes are the logical bytes
// of its stream in entry order; a chunk is CHUNK_BYTES of them (the last one shorter); its name is the SHA-256 of its logical bytes.
// The index keeps the SHA-256 of every file (flags bit 0), so a checker can compare the tree with the installer list without reading the chunks.
// The same input gives the same index.bin and chunk bytes (the times are the files' mtimes, to the second).
// The tree's root holds the extractor's tool outputs too (TREE_TOOL_OUTPUTS, written by tools/installer-extract.mjs beside the guest files): they are not guest files, so they are left out.
import { brotliCompressSync, constants as zc } from 'node:zlib';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const INCOMPRESSIBLE_EXTS = new Set([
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
/** the guest directory of the tree: the FL install folder (the seed rows of the engine name files under it) */
export const LAZY_TREE_MOUNT = 'C:\\Program Files\\Image-Line\\FL Studio 21';
/** the files at the root of the expanded tree that the extractor writes beside the guest files (the tree's MANIFEST.tsv and the residual tables): not guest files, never packed */
export const TREE_TOOL_OUTPUTS = new Set(['MANIFEST.tsv', 'RESIDUALS.tsv', 'OPCODES.tsv', 'EXTRACTS.tsv']);
/** one chunk = 1 MiB of a stream's logical bytes (the reader accepts 1 B .. 8 MiB) */
export const CHUNK_BYTES = 1024 * 1024;
/** the base of the times: 2000-01-01T00:00:00Z in Unix seconds (the index keeps each time as seconds from base_ft) */
const BASE_UNIX_SEC = 946684800;
const BASE_FT = (BigInt(BASE_UNIX_SEC) + 11644473600n) * 10000000n;
const VFS_MAX_ENTRIES = 65536;
const GUEST_MAX_UNITS = 259;
/** informative in the index (the reader ignores it) */
const SMALL_MAX = 262144;
const ATTR_ARCHIVE = 0x20;
const STREAMS = [
  { name: 'brotli', coding: 1 },
  { name: 'identity', coding: 0 },
];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const utf16Units = (s) => s.length;

function varint(v) {
  const o = [];
  let x = v;
  while (x >= 0x80) {
    o.push((x % 0x80) | 0x80);
    x = Math.floor(x / 0x80);
  }
  o.push(x);
  return Buffer.from(o);
}

function le(v, n) {
  const o = Buffer.alloc(n);
  let x = BigInt(v);
  for (let i = 0; i < n; i++) {
    o[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return o;
}

function walk(dir, rel, out) {
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  for (const e of names) {
    const full = path.join(dir, e.name);
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    const st = fs.statSync(full);
    if (e.isDirectory()) {
      out.push({ kind: 'dir', rel: r, mtimeSec: Math.floor(st.mtimeMs / 1000) });
      walk(full, r, out);
    } else if (e.isFile()) {
      if (rel === '' && TREE_TOOL_OUTPUTS.has(e.name)) continue;
      out.push({ kind: 'file', rel: r, full, mtimeSec: Math.floor(st.mtimeMs / 1000) });
    } else {
      throw new Error(`${full}: neither a file nor a directory (a link cannot be packed)`);
    }
  }
}

class StreamWriter {
  constructor(spec, chunkDir, quality, seen) {
    this.name = spec.name;
    this.coding = spec.coding;
    this.chunkDir = chunkDir;
    this.quality = quality;
    this.seen = seen;
    this.buf = Buffer.alloc(CHUNK_BYTES);
    this.n = 0;
    this.logical = 0;
    this.shas = [];
    this.objects = [];
  }

  write(bytes) {
    let off = 0;
    while (off < bytes.length) {
      const take = Math.min(bytes.length - off, CHUNK_BYTES - this.n);
      bytes.copy(this.buf, this.n, off, off + take);
      this.n += take;
      this.logical += take;
      off += take;
      if (this.n === CHUNK_BYTES) this.flush();
    }
  }

  flush() {
    if (this.n === 0) return;
    const piece = this.buf.subarray(0, this.n);
    const sha = sha256(piece);
    const prior = this.seen.get(sha);
    if (prior !== undefined && prior !== this.coding)
      throw new Error(
        `chunk ${sha} is in both codings: its object name would be shared by a brotli and an identity object`,
      );
    this.seen.set(sha, this.coding);
    const stored =
      this.coding === 1
        ? brotliCompressSync(piece, {
            params: {
              [zc.BROTLI_PARAM_QUALITY]: this.quality,
              [zc.BROTLI_PARAM_SIZE_HINT]: piece.length,
              [zc.BROTLI_PARAM_LGWIN]: 24,
            },
          })
        : piece;
    fs.mkdirSync(this.chunkDir(this.coding), { recursive: true });
    const file = path.join(this.chunkDir(this.coding), `${sha}.chk`);
    const part = `${file}.${process.pid}.part`;
    fs.writeFileSync(part, stored);
    fs.renameSync(part, file);
    this.shas.push(sha);
    if (prior === undefined) this.objects.push({ file, sha });
    this.n = 0;
  }

  finish() {
    this.flush();
    if (this.shas.length !== Math.ceil(this.logical / CHUNK_BYTES))
      throw new Error(`stream ${this.name}: chunk count mismatch`);
  }
}

/**
 * Packs `src` into the index and the chunk objects. `chunkDir(coding)` is the directory of the chunk objects of that coding; the index goes to `indexDir`.
 * Returns the index bytes, the file of the index, every chunk object written once (`objects`: file and SHA-256 of the stored bytes it is named after) and the counts.
 */
export function packLazyTree({ src, mount = LAZY_TREE_MOUNT, indexDir, chunkDir, quality = 6 }) {
  if (!Number.isInteger(quality) || quality < 0 || quality > 11) throw new Error(`quality ${quality}: must be 0..11`);
  const root = path.resolve(src);
  const entries = [];
  walk(root, '', entries);
  const nd = entries.filter((e) => e.kind === 'dir').length;
  const nf = entries.length - nd;
  if (nd + nf > VFS_MAX_ENTRIES) throw new Error(`${nd + nf} entries: at most ${VFS_MAX_ENTRIES}`);
  const mountBytes = Buffer.from(mount, 'utf8');
  for (const e of entries) {
    if (e.rel.includes('\\') || /[\u0000-\u001f]/.test(e.rel))
      throw new Error(`${e.rel}: a backslash or a control character in a name`);
    if (utf16Units(mount) + 1 + utf16Units(e.rel) > GUEST_MAX_UNITS)
      throw new Error(`${e.rel}: the guest path is longer than ${GUEST_MAX_UNITS} UTF-16 units`);
  }

  const seen = new Map();
  const writers = STREAMS.map((s) => new StreamWriter(s, chunkDir, quality, seen));
  for (const e of entries) {
    if (e.kind !== 'file') continue;
    const data = fs.readFileSync(e.full);
    const ext = path.extname(e.rel).slice(1).toLowerCase();
    const si = INCOMPRESSIBLE_EXTS.has(ext) ? 1 : 0;
    e.stream = si;
    e.size = data.length;
    e.offset = writers[si].logical;
    e.sha = Buffer.from(sha256(data), 'hex');
    writers[si].write(data);
  }
  for (const w of writers) w.finish();

  const parts = [
    Buffer.from('FLVFSIX1', 'latin1'),
    le(1, 4),
    le(1, 4),
    le(SMALL_MAX, 4),
    le(BASE_FT, 8),
    varint(writers.length),
    varint(nd),
    varint(nf),
    varint(mountBytes.length),
    mountBytes,
  ];
  for (const w of writers) {
    const nameBytes = Buffer.from(w.name, 'utf8');
    parts.push(
      varint(nameBytes.length),
      nameBytes,
      Buffer.from([w.coding]),
      varint(CHUNK_BYTES),
      varint(w.shas.length),
      varint(w.logical),
      ...w.shas.map((h) => Buffer.from(h, 'hex')),
    );
  }
  let prev = Buffer.alloc(0);
  for (const e of entries) {
    const p = Buffer.from(e.rel, 'utf8');
    let common = 0;
    while (common < prev.length && common < p.length && prev[common] === p[common]) common++;
    const delta = e.mtimeSec - BASE_UNIX_SEC;
    const zz = delta >= 0 ? delta * 2 : -delta * 2 - 1;
    parts.push(
      Buffer.from([e.kind === 'file' ? 0 : 1]),
      varint(common),
      varint(p.length - common),
      p.subarray(common),
      varint(zz),
      Buffer.from([e.kind === 'file' ? ATTR_ARCHIVE : 0]),
    );
    if (e.kind === 'file') parts.push(Buffer.from([e.stream]), varint(e.size), e.sha);
    prev = p;
  }
  const index = Buffer.concat(parts);
  fs.mkdirSync(indexDir, { recursive: true });
  const indexFile = path.join(indexDir, 'index.bin');
  const indexPart = `${indexFile}.${process.pid}.part`;
  fs.writeFileSync(indexPart, index);
  fs.renameSync(indexPart, indexFile);

  const objects = writers.flatMap((w) => w.objects);
  return {
    index,
    indexFile,
    objects,
    streams: writers.map((w) => ({
      name: w.name,
      coding: w.coding,
      chunkSize: CHUNK_BYTES,
      logical: w.logical,
      chunks: w.shas,
    })),
    dirs: nd,
    files: nf,
    logicalBytes: writers.reduce((a, w) => a + w.logical, 0),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (k, d) => {
    const i = argv.indexOf(`--${k}`);
    if (i < 0) return d;
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`--${k} needs a value`);
    return v;
  };
  if (argv.includes('--help') || !opt('src', '') || !opt('out', '')) {
    console.log('usage: node scripts/pack-lazy-tree.mjs --src DIR --out DIR [--mount MOUNT] [--quality 6]');
    process.exit(argv.includes('--help') ? 0 : 2);
  }
  const out = path.resolve(opt('out', ''));
  for (const name of ['index.bin', 'tree.json', 'br', 'raw'])
    fs.rmSync(path.join(out, name), { recursive: true, force: true });
  const mount = opt('mount', LAZY_TREE_MOUNT);
  const r = packLazyTree({
    src: opt('src', ''),
    mount,
    quality: Number(opt('quality', 6)),
    indexDir: out,
    chunkDir: (coding) => path.join(out, coding === 1 ? 'br' : 'raw'),
  });
  const tree = {
    schema: 1,
    mount,
    index: { sha256: sha256(r.index), size: r.index.length },
    chunks: r.objects.length,
    files: r.files,
    dirs: r.dirs,
    logicalBytes: r.logicalBytes,
  };
  fs.writeFileSync(path.join(out, 'tree.json'), `${JSON.stringify(tree, null, 2)}\n`);
  console.log(
    `lazy tree: ${r.files} files, ${r.dirs} dirs, ${r.logicalBytes} B, ${r.objects.length} chunk objects, index ${r.index.length} B -> ${r.indexFile}`,
  );
}
