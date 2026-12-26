#!/usr/bin/env node
// Fail-closed check that the bundle delivers every file of the FL installer, with 0 undelivered files and 0 undelivered bytes (L-127, decision 0314).
//
//   node tools/verify-fl-completeness.mjs [--bundle lift/out-app/bundle] [--prefix ss-Oz] [--installer inputs/installer-files.tsv] [--residuals inputs/installer-residuals.tsv]
//
// What it checks, against the committed tables and the bundle directory of ss-build bundle (pack-assets.mjs):
//  1. every pack of the manifest (engine, seedPack, dllPack, lazy) is in the bundle, with the size and SHA-256 the manifest gives; the seed pack and the DLL pack are read entry by entry (each entry's SHA-256 is checked);
//  2. the index of the lazy install tree (manifest.vfsTree) is in the bundle, and every file of the tree is read back from its chunk objects (each chunk decodes to the SHA-256 it is named by, with the length the index gives), its bytes hashing to the SHA-256 the index gives;
//  3. every row of the installer table (guest path, bytes, SHA-256) is delivered by a stream of the bundle with the same bytes and SHA-256: the lazy install tree; or the seed list (engine.env SS_VFS_SEED, in the seed pack) whose row has the same guest path (the mount of its @lazy: row + the installer path) and SHA-256,
//     with the row's own host file in the stream that names it: `seed/<host>` in the seed pack or among the lazy files, or the DLL of the DLL pack named by the host's file name (a DLL that --lazy leaves out of the seed pack);
//  4. the residual table (OP_EXTRACTFILE not expanded) is attributed: no row is unplaced, every in-tree or placed row is a file of the tree with the same SHA-256;
//  5. the reverse direction: every file of the tree is named by an installer row or a placed residual row (the same guest path and SHA-256), so the bundle ships no file that the tables do not name.
// The result is printed as JSON. Exit status 1 when any check fails (every failure is listed).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import { parsePack } from '../app/src/bundle/pack.ts';
import { parseIndex } from '../app/src/engine/vfs-index.ts';

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const LAZY_FILE = '@lazy-file:';
const LAZY_INDEX = '@lazy:';
const RESIDUAL_CLASSES = new Set([
  'installer-only',
  'in-tree',
  'installer-or-os-only',
  'placed-fl-payload',
  'user-data-fl-payload',
  'unplaced-fl-payload',
]);

/** the rows of inputs/installer-files.tsv: { guest, bytes, sha256 } (the header and the comment lines are skipped) */
export function readInstallerRows(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f[0] === 'guest') continue;
    const [guest, bytes, sha256] = f;
    if (!guest || !/^[0-9]+$/.test(bytes ?? '') || !/^[0-9a-f]{64}$/.test(sha256 ?? ''))
      throw new Error(`installer table: bad row ${JSON.stringify(line.slice(0, 120))}`);
    rows.push({ guest, bytes: Number(bytes), sha256 });
  }
  return rows;
}

/** the rows of a seed list (pack-seed.mjs): { guest, host, sha256 }; the host field is as written (`@lazy-file:`, `@lazy:`, a host path, or `-` for a directory row) */
export function readSeedRows(text) {
  const rows = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === '' || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length !== 3) throw new Error(`seed list: a line needs three fields ${JSON.stringify(line.slice(0, 120))}`);
    rows.push({ guest: f[0], host: f[1], sha256: f[2].toLowerCase() });
  }
  return rows;
}

/** the rows of inputs/installer-residuals.tsv: { entry, guest, sha256, class } */
export function readResidualRows(text) {
  const rows = [];
  let header = null;
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (!header) {
      header = f;
      continue;
    }
    const at = Object.fromEntries(header.map((h, i) => [h, f[i] ?? '']));
    rows.push({ entry: at.entry, guest: at.guest, sha256: at.sha256, class: at.class });
  }
  return rows;
}

/**
 * Checks the bundle against the tables. Returns { ok, installerFiles, installerBytes, undeliveredFiles, undeliveredBytes, deliveredBy, treeFiles, treeBytes, unnamedTreeFiles, chunks, residuals, failures }.
 * `deliveredBy` counts the installer rows by the stream that delivers them (tree, seedPack, dllPack, lazy). Every failure is a string in `failures`; `ok` is true only when there are none.
 */
export function verifyFlCompleteness({ bundleDir, prefix = 'ss-Oz', installerRows, residualRows }) {
  const failures = [];
  const result = {
    ok: false,
    installerFiles: installerRows.length,
    installerBytes: installerRows.reduce((a, r) => a + r.bytes, 0),
    undeliveredFiles: 0,
    undeliveredBytes: 0,
    deliveredBy: { tree: 0, seedPack: 0, dllPack: 0, lazy: 0 },
    treeFiles: 0,
    treeBytes: 0,
    unnamedTreeFiles: 0,
    chunks: 0,
    residuals: {},
    failures,
  };
  const manifestFile = path.join(bundleDir, 'raw', prefix, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw new Error(`${manifestFile}: no manifest (run ss-build bundle first)`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));

  // 1. the packs of the manifest
  const packBytes = new Map();
  for (const ref of [manifest.engine?.wasm, manifest.seedPack, manifest.dllPack, ...(manifest.lazy ?? [])].filter(
    Boolean,
  )) {
    const rel = decodeURIComponent(ref.url.replace(/^\/assets\//, ''));
    const file = path.join(bundleDir, ref.compression === 'br' ? 'br' : 'raw', rel);
    if (!fs.existsSync(file)) {
      failures.push(`pack ${ref.url}: not in the bundle`);
      continue;
    }
    const bytes = ref.compression === 'br' ? brotliDecompressSync(fs.readFileSync(file)) : fs.readFileSync(file);
    if (bytes.length !== ref.size || sha256Hex(bytes) !== ref.sha256) {
      failures.push(`pack ${ref.url}: the bytes are not the ones the manifest gives`);
      continue;
    }
    packBytes.set(ref.url, bytes);
  }
  const readEntries = (ref, label) => {
    if (!ref) {
      failures.push(`the manifest names no ${label}`);
      return new Map();
    }
    const bytes = packBytes.get(ref.url);
    if (!bytes) return new Map();
    try {
      return parsePack(bytes, { verifyFiles: true, format: ref.format });
    } catch (err) {
      failures.push(`${label}: ${err.message}`);
      return new Map();
    }
  };
  const seedEntries = readEntries(manifest.seedPack, 'seedPack');
  const dllEntries = readEntries(manifest.dllPack, 'dllPack');
  // every file a stream carries: the seed pack and the DLL pack entry by entry, the lazy files as they are
  const streams = [
    ...[...seedEntries].map(([p, e]) => ({ via: 'seedPack', path: p, size: e.data.length, sha256: e.sha256 })),
    ...[...dllEntries].map(([p, e]) => ({ via: 'dllPack', path: p, size: e.data.length, sha256: e.sha256 })),
    ...(manifest.lazy ?? []).map((l) => ({ via: 'lazy', path: l.path, size: l.size, sha256: l.sha256 })),
  ];

  // the seed list (engine.env SS_VFS_SEED) names the guest paths of the seed pack's files and of the DLLs that --lazy leaves out of it
  let seedRows = [];
  const listEnv = manifest.engine?.env?.SS_VFS_SEED;
  if (!listEnv) failures.push('the manifest names no seed list (engine.env SS_VFS_SEED)');
  else {
    const list = seedEntries.get(`seed/${path.posix.basename(listEnv)}`);
    if (!list) failures.push(`seedPack: no seed list ${listEnv}`);
    else seedRows = readSeedRows(Buffer.from(list.data).toString('utf8'));
  }
  const treeRow = seedRows.find((r) => r.host === `${LAZY_INDEX}vfs/index.bin`);
  if (seedRows.length && !treeRow)
    failures.push('the seed list has no @lazy: row (the lazy install tree of the bundle)');
  const mount = treeRow ? treeRow.guest.replace(/\\$/, '') : null;
  const seedBy = new Map();
  for (const r of seedRows) {
    if (r.host === '-' || r.host.startsWith(LAZY_INDEX)) continue;
    const host = r.host.startsWith(LAZY_FILE) ? r.host.slice(LAZY_FILE.length) : r.host;
    seedBy.set(r.guest.toLowerCase(), { host, sha256: r.sha256 });
  }
  // a stream delivers the row only when it is the row's own host file: the seed pack and the lazy files by `seed/<host>`, the DLL pack by the file name of the host
  const boundTo = (x, host) => (x.via === 'dllPack' ? x.path === path.posix.basename(host) : x.path === `seed/${host}`);
  const viaSeedList = (row) => {
    if (mount === null) return null;
    const hit = seedBy.get(`${mount}\\${row.guest}`.toLowerCase());
    if (!hit || hit.sha256 !== row.sha256) return null;
    const s = streams.find((x) => x.size === row.bytes && x.sha256 === row.sha256 && boundTo(x, hit.host));
    return s ? s.via : null;
  };

  // 2. the index of the lazy install tree
  const vfs = manifest.vfsTree;
  if (!vfs) {
    failures.push('the manifest names no vfsTree: no lazy install tree is delivered');
    return finish(result);
  }
  const indexFile = path.join(bundleDir, 'raw', decodeURIComponent(vfs.index.url.replace(/^\/assets\//, '')));
  if (!fs.existsSync(indexFile)) {
    failures.push(`${indexFile}: not in the bundle`);
    return finish(result);
  }
  const indexBytes = new Uint8Array(fs.readFileSync(indexFile));
  if (indexBytes.length !== vfs.index.size || sha256Hex(indexBytes) !== vfs.index.sha256) {
    failures.push('vfs index: the bytes are not the ones the manifest gives');
    return finish(result);
  }
  const index = parseIndex(indexBytes, { entries: true });
  // the manifest counts the chunk objects (distinct names): a chunk that two places of the index name is one object
  const distinctChunks = new Set(index.streams.flatMap((s) => s.chunks)).size;
  if (distinctChunks !== vfs.chunks)
    failures.push(`vfs index: ${distinctChunks} chunk objects, the manifest names ${vfs.chunks}`);

  const fileBy = new Map();
  for (const e of index.entries) {
    if (e.kind !== 'file') continue;
    result.treeFiles++;
    result.treeBytes += e.size;
    fileBy.set(e.path.replace(/\//g, '\\'), e);
  }

  // 2. every file of the tree, read back from the chunks: each chunk is checked by its name, each file by its SHA-256
  const chunkRel = decodeURIComponent(vfs.chunkPrefix.replace(/^\/assets\//, ''));
  const chunkDirOf = (coding) => path.join(bundleDir, coding === 1 ? 'br' : 'raw', chunkRel);
  index.streams.forEach((stream, si) => {
    const loaded = new Map();
    const load = (k) => {
      if (loaded.has(k)) return loaded.get(k);
      const h = stream.chunks[k];
      const want = Math.min(stream.chunkSize, stream.logical - k * stream.chunkSize);
      const file = path.join(chunkDirOf(stream.coding), `${h}.chk`);
      if (!fs.existsSync(file)) throw new Error(`chunk ${h} of stream ${stream.name}: not in the bundle`);
      const stored = fs.readFileSync(file);
      let b = stored;
      if (stream.coding === 1) {
        try {
          b = brotliDecompressSync(stored);
        } catch (err) {
          throw new Error(`chunk ${h} of stream ${stream.name}: cannot be decoded (${err.message})`);
        }
      }
      if (b.length !== want)
        throw new Error(`chunk ${h} of stream ${stream.name}: ${b.length} bytes, the index says ${want}`);
      if (sha256Hex(b) !== h) throw new Error(`chunk ${h} of stream ${stream.name}: the bytes do not hash to the name`);
      result.chunks++;
      loaded.clear();
      loaded.set(k, b);
      return b;
    };
    for (const e of index.entries) {
      if (e.kind !== 'file' || e.stream !== si) continue;
      const h = createHash('sha256');
      let pos = e.offset;
      let left = e.size;
      try {
        while (left > 0) {
          const k = Math.floor(pos / stream.chunkSize);
          const b = load(k);
          const inChunk = pos - k * stream.chunkSize;
          const take = Math.min(left, b.length - inChunk);
          h.update(b.subarray(inChunk, inChunk + take));
          pos += take;
          left -= take;
        }
      } catch (err) {
        failures.push(String(err.message ?? err));
        return;
      }
      if (h.digest('hex') !== e.sha256)
        failures.push(`tree file ${e.path}: its bytes do not hash to the index's SHA-256`);
    }
  });

  // 3. every installer row is delivered by one stream: the tree, or the seed list (the seed pack, the DLL pack, the lazy files)
  for (const row of installerRows) {
    const e = fileBy.get(row.guest);
    if (e && e.size === row.bytes && e.sha256 === row.sha256) {
      result.deliveredBy.tree++;
      continue;
    }
    const via = viaSeedList(row);
    if (via) {
      result.deliveredBy[via]++;
      continue;
    }
    result.undeliveredFiles++;
    result.undeliveredBytes += row.bytes;
    failures.push(
      e
        ? `installer file ${row.guest}: the tree has ${e.size} bytes and another SHA-256`
        : `installer file ${row.guest}: no stream delivers it (the tree, the seed pack, the DLL pack, the lazy files)`,
    );
  }
  if (result.undeliveredFiles > 0)
    failures.push(`${result.undeliveredFiles} installer file(s) (${result.undeliveredBytes} bytes) are not delivered`);

  // 4. the residual table
  const shaSet = new Set([...fileBy.values()].map((e) => e.sha256));
  for (const r of residualRows) {
    if (!RESIDUAL_CLASSES.has(r.class))
      failures.push(`residual entry ${r.entry}: class ${r.class} is not one of the known classes`);
    result.residuals[r.class] = (result.residuals[r.class] ?? 0) + 1;
    if (r.class === 'unplaced-fl-payload')
      failures.push(`residual entry ${r.entry}: an unplaced FL payload (${r.guest})`);
    if ((r.class === 'in-tree' || r.class === 'placed-fl-payload') && !shaSet.has(r.sha256))
      failures.push(`residual entry ${r.entry} (${r.class}): its SHA-256 is not a file of the tree`);
  }

  // 5. the reverse direction: a tree file that no table names is an extra file of the bundle
  const nameKey = (guest, sha) => `${guest.toLowerCase()}\t${sha}`;
  const named = new Set([
    ...installerRows.map((r) => nameKey(r.guest, r.sha256)),
    ...residualRows.filter((r) => r.guest).map((r) => nameKey(r.guest, r.sha256)),
  ]);
  for (const e of fileBy.values()) {
    if (named.has(nameKey(e.path.replace(/\//g, '\\'), e.sha256))) continue;
    result.unnamedTreeFiles++;
    failures.push(`tree file ${e.path}: no installer row or residual row names it (an extra file of the bundle)`);
  }
  return finish(result);
}

function finish(result) {
  result.ok = result.failures.length === 0;
  return result;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (k, d) => {
    const i = argv.indexOf(`--${k}`);
    return i < 0 ? d : argv[i + 1];
  };
  const result = verifyFlCompleteness({
    bundleDir: opt('bundle', 'lift/out-app/bundle'),
    prefix: opt('prefix', 'ss-Oz'),
    installerRows: readInstallerRows(fs.readFileSync(opt('installer', 'inputs/installer-files.tsv'), 'utf8')),
    residualRows: readResidualRows(fs.readFileSync(opt('residuals', 'inputs/installer-residuals.tsv'), 'utf8')),
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
