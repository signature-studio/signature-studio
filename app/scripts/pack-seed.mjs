#!/usr/bin/env node
// Seed pack of the browser build (decision 0134): ONE file that holds every host file the harness reads before the guest runs, so that a Worker can fetch it once.
// The port of lift/harness/web/final0129/pack_seed.py (the same layout and the same bytes; the header is the JSON that Python writes, with non-ASCII escaped).
//
//   node app/scripts/pack-seed.mjs --root <repository root> --tsv <vfs seed list> --extra <file> [--extra <file> ...] [--lazy <host file> ...] [--lazy-tree DIR] --out <pack file>
//
// What goes in: the VFS seed list and, for every line of it that names a host file, that host file (path relative to --root). The SHA-256 of every host file is checked
// against the list's third column before it is packed; the registry seeds and the Authenticode claims come in as --extra.
// --lazy-tree DIR (decision 0314, L-127): the lazy install tree that pack-lazy-tree.mjs packed in DIR. The seed list gets its row `<mount>\<TAB>@lazy:vfs/index.bin<TAB><SHA-256 of the index>`
// (the list packed is the one with the row), and the index is packed as seed/vfs/index.bin (the engine reads it from <root>/vfs/index.bin). A list with an `@lazy:` row needs it.
// That row names the mount, so the list's own directory row for the mount is left out of the packed list (a guest path may be listed once, vfs_seed.h); the other rows create the mount.
// A host field that starts with '@lazy-file:' (Issue #1345) is a --lazy HOST of the list itself: the list says the file is served after the start, and the same SHA-256 check applies.
// --lazy HOST (repeatable, Issue #1315): a host file of the list that is NOT packed. It is checked against the list the same way and written to the side manifest under `left_out`;
// pack-assets.mjs --lazy-file names it, and the page downloads it after the engine has started (the engine reads it from <root>/seed/<HOST> as it reads the packed files).
// Layout (little endian): 'SSSEEDP1' (8 bytes) | u32 header_length | header (UTF-8 JSON) | the data region.
// A JSON manifest is written next to the pack (<pack file>.manifest.json).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
// Issue #1345: the host field of a row that the page serves after the engine has started (the engine puts it on the volume by its size and reads it when the guest asks)
const LAZY_FILE = '@lazy-file:';
// decision 0314: the host field of the row of a lazy install tree (its index, a host file of the seed root)
const LAZY_INDEX = '@lazy:';
const LAZY_INDEX_HOST = 'vfs/index.bin';
// Python's json.dumps (ensure_ascii): every character outside printable ASCII is written as \uXXXX (the line breaks of an indented form stay)
const pyJson = (v, indent) =>
  (indent === undefined ? JSON.stringify(v) : JSON.stringify(v, null, indent)).replace(
    /[^\x20-\x7e\n]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

function parseArgs(argv) {
  const a = { extra: [], lazy: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, '');
    if (k === 'extra') a.extra.push(argv[i + 1]);
    else if (k === 'lazy') a.lazy.push(argv[i + 1]);
    else a[k] = argv[i + 1];
  }
  return a;
}

class PackError extends Error {}

/** decision 0314: the lazy install tree that pack-lazy-tree.mjs packed in `dir`; its index must be the one tree.json names */
function readLazyTree(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'tree.json'), 'utf8'));
  const index = fs.readFileSync(path.join(dir, 'index.bin'));
  if (sha256(index) !== meta.index.sha256 || index.length !== meta.index.size)
    throw new PackError(`${dir}: index.bin is not the index that tree.json names`);
  return { dir, guest: `${meta.mount}\\`, sha256: meta.index.sha256 };
}

// the key of a guest path (vfs_seed.h, vs_parse): ASCII case is not significant, and a directory row or a lazy-index row is compared without its trailing backslash
const guestKey = (g, h, s) =>
  (((h === '-' && s === '-') || h.startsWith(LAZY_INDEX)) && g.endsWith('\\') ? g.slice(0, -1) : g).replace(
    /[A-Z]/g,
    (c) => c.toLowerCase(),
  );

/** decision 0314: the seed list the lazy tree is packed with: the list's directory row for the mount is dropped, and the `@lazy:` row for the mount is appended */
function withTreeRow(text, tree) {
  const mount = guestKey(tree.guest, '-', '-');
  const rows = text.split(/\r\n|\r|\n/);
  while (rows.length && rows[rows.length - 1] === '') rows.pop();
  const kept = rows.filter((line) => {
    const f = line.split('\t');
    return !(f.length === 3 && f[1] === '-' && f[2] === '-' && guestKey(f[0], f[1], f[2]) === mount);
  });
  kept.push(`${tree.guest}\t${LAZY_INDEX}${LAZY_INDEX_HOST}\t${tree.sha256}`);
  return `${kept.join('\n')}\n`;
}

function main(argv) {
  const a = parseArgs(argv);
  if (!a.root || !a.tsv || !a.out) {
    console.log('usage: pack-seed.mjs --root ROOT --tsv TSV [--extra FILE]... [--lazy HOST]... --out PACK');
    return 2;
  }
  const root = path.resolve(a.root);
  const entries = [];
  const seen = new Map();
  const add = (packPath, host, data) => {
    if (!seen.has(packPath)) {
      seen.set(packPath, host);
      entries.push([packPath, host, data]);
    } else if (seen.get(packPath) !== host) {
      throw new PackError(`pack path ${packPath} from two different files`);
    }
  };
  const tsv = path.resolve(a.tsv);
  const tree = a['lazy-tree'] ? readLazyTree(path.resolve(a['lazy-tree'])) : null;
  let text = fs.readFileSync(tsv, 'utf8');
  if (tree) text = withTreeRow(text, tree);
  add(`seed/${path.basename(tsv)}`, tsv, tree ? Buffer.from(text, 'utf8') : undefined);
  const want = new Map();
  const guestSeen = new Map();
  const listed = new Set();
  const lazyRows = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let ln = 1; ln <= lines.length; ln++) {
    const line = lines[ln - 1];
    if (!line || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length !== 3) throw new PackError(`${tsv}:${ln}: a line of the seed list needs three fields`);
    const [g, h, s] = f;
    // the rule of vfs_seed.h (vs_parse): a guest path may be listed once, without regard to ASCII case
    const gk = guestKey(g, h, s);
    if (guestSeen.has(gk))
      throw new PackError(`vfs-seed: ${tsv}:${ln}: the guest path ${g} is listed twice (line ${guestSeen.get(gk)})`);
    guestSeen.set(gk, ln);
    if (h === '-' && s === '-') continue;
    const lazyRow = h.startsWith(LAZY_FILE);
    const lazyIndex = h.startsWith(LAZY_INDEX);
    const hp = lazyRow ? h.slice(LAZY_FILE.length) : lazyIndex ? h.slice(LAZY_INDEX.length) : h;
    if (hp.startsWith('/') || hp.split('/').includes('..'))
      throw new PackError(`${tsv}:${ln}: host path must be relative without '..': ${hp}`);
    listed.add(hp);
    if (lazyIndex) {
      if (!tree || hp !== LAZY_INDEX_HOST)
        throw new PackError(
          `${tsv}:${ln}: a ${LAZY_INDEX} row names ${LAZY_INDEX_HOST} and needs --lazy-tree (it names ${hp})`,
        );
      add(`seed/${hp}`, path.join(tree.dir, 'index.bin'));
    } else if (lazyRow) lazyRows.push(hp);
    else if (!a.lazy.includes(hp)) add(`seed/${hp}`, path.join(root, hp));
    want.set(`seed/${hp}`, s.toLowerCase());
  }
  // Issue #1315: a --lazy host file is not packed; its bytes are checked against the list here (the packed ones are checked below)
  const leftOut = [];
  for (const h of [...a.lazy, ...lazyRows]) {
    if (!listed.has(h)) throw new PackError(`--lazy ${h}: not a host file of ${tsv}`);
    const data = fs.readFileSync(path.join(root, h));
    const sha = sha256(data);
    if (want.get(`seed/${h}`) !== sha)
      throw new PackError(`SHA-256 mismatch for ${path.join(root, h)}: list ${want.get(`seed/${h}`)}, file ${sha}`);
    leftOut.push({ path: `seed/${h}`, host: h, size: data.length, sha256: sha });
  }
  for (const x of a.extra) {
    add(`seed/${path.basename(path.resolve(x))}`, path.resolve(x));
  }
  const files = [],
    blobs = [];
  let off = 0;
  for (const [packPath, host, given] of entries) {
    const data = given ?? fs.readFileSync(host);
    const sha = sha256(data);
    if (want.has(packPath) && want.get(packPath) !== sha)
      throw new PackError(`SHA-256 mismatch for ${host}: list ${want.get(packPath)}, file ${sha}`);
    files.push({ path: packPath, size: data.length, offset: off, sha256: sha });
    blobs.push(data);
    off += data.length;
  }
  const header = Buffer.from(pyJson({ version: 1, root: 'seed', count: files.length, data_bytes: off, files }), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length);
  const pack = Buffer.concat([Buffer.from('SSSEEDP1', 'ascii'), len, header, ...blobs]);
  fs.writeFileSync(a.out, pack);
  const largest = files
    .map((f) => [f.size, f.path])
    .sort((x, y) => (x[0] !== y[0] ? y[0] - x[0] : x[1] < y[1] ? 1 : x[1] > y[1] ? -1 : 0))
    .slice(0, 5);
  const man = {
    pack: path.basename(a.out),
    bytes: pack.length,
    sha256: sha256(pack),
    header_bytes: header.length,
    data_bytes: off,
    files: files.length,
    files_checked_against_list_sha256: want.size,
    largest,
    left_out: leftOut,
  };
  fs.writeFileSync(`${a.out}.manifest.json`, pyJson(man, 1));
  console.log(pyJson(man, 1));
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(e instanceof PackError ? e.message : e);
  process.exitCode = 1;
}
