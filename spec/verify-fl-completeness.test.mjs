// tools/verify-fl-completeness.mjs (L-127, decision 0314): the check on small bundles that this test builds (the lazy install tree, the seed pack with its seed list, the DLL pack, the lazy files).
// The last test checks the real bundle (lift/out-app/bundle) against the committed tables when ss-build bundle has made it, and is skipped otherwise: the Tier-0 gate runs every spec/*.test.mjs without an engine bundle.
// ss-build bundle runs the same check, fail-closed (lift/crates/ss-build/src/main.rs, verify_bundle_step).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { LAZY_TREE_MOUNT, packLazyTree } from '../app/scripts/pack-lazy-tree.mjs';
import { buildPack } from '../app/src/bundle/pack.ts';
import { readInstallerRows, readResidualRows, verifyFlCompleteness } from '../tools/verify-fl-completeness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const LIST = 'vfs-seed-test.tsv';
const winPath = (rel) => rel.split('/').join('\\');

function tmpDir(name) {
  const dir = path.join(root, `.tmp-verify-${process.pid}-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** an SSSEEDP1 pack of the entries [{ path, data }] (the layout of pack-seed.mjs) */
function seedPackOf(entries) {
  let offset = 0;
  const files = entries.map((e) => {
    const f = { path: e.path, size: e.data.length, offset, sha256: sha(e.data) };
    offset += e.data.length;
    return f;
  });
  const header = Buffer.from(
    JSON.stringify({ version: 1, root: 'seed', count: files.length, data_bytes: offset, files }),
    'utf8',
  );
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length);
  return Buffer.concat([Buffer.from('SSSEEDP1', 'ascii'), len, header, ...entries.map((e) => e.data)]);
}

/**
 * a source tree with the files `files` (rel path -> bytes) packed as the lazy install tree; `seed` files are named by the seed list and packed in the seed pack,
 * `dll` files are named by the seed list, left out of the seed pack (--lazy) and packed in the DLL pack, `lazy` files are named by an @lazy-file: row and served as lazy files.
 * `rows` are seed list lines as they are (a row whose host is not packed). Returns the bundle directory, its manifest and the installer rows of every file.
 */
function makeBundle(name, files, { seed = {}, dll = {}, lazy = {}, rows = [] } = {}) {
  const base = tmpDir(name);
  const src = path.join(base, 'src');
  for (const [rel, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), data);
  }
  const bundle = path.join(base, 'bundle');
  const prefix = 'ss-Oz';
  const tree = packLazyTree({
    src,
    indexDir: path.join(base, 'tree'),
    chunkDir: (coding) => path.join(bundle, coding === 1 ? 'br' : 'raw', prefix),
    quality: 5,
  });
  const indexBytes = fs.readFileSync(tree.indexFile);
  fs.mkdirSync(path.join(bundle, 'raw', prefix), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'raw', prefix, 'vfs-index.bin'), indexBytes);
  const packRef = (name, bytes) => {
    const fname = `${name}.${sha(bytes).slice(0, 12)}.bin`;
    fs.mkdirSync(path.join(bundle, 'br', prefix), { recursive: true });
    const stored = brotliCompressSync(bytes);
    fs.writeFileSync(path.join(bundle, 'br', prefix, fname), stored);
    return {
      url: `/assets/${prefix}/${fname}`,
      size: bytes.length,
      sha256: sha(bytes),
      compression: 'br',
      encodedSize: stored.length,
    };
  };

  const listRows = [`${LAZY_TREE_MOUNT}\\\t@lazy:vfs/index.bin\t${sha(indexBytes)}`];
  const seedEntries = [];
  for (const [rel, data] of Object.entries(seed)) {
    listRows.push(`${LAZY_TREE_MOUNT}\\${winPath(rel)}\thost/${rel}\t${sha(data)}`);
    seedEntries.push({ path: `seed/host/${rel}`, data });
  }
  for (const [rel, data] of Object.entries(dll))
    listRows.push(`${LAZY_TREE_MOUNT}\\${winPath(rel)}\thost/dll/${path.posix.basename(rel)}\t${sha(data)}`);
  for (const [rel, data] of Object.entries(lazy))
    listRows.push(`${LAZY_TREE_MOUNT}\\${winPath(rel)}\t@lazy-file:host/${rel}\t${sha(data)}`);
  listRows.push(...rows);
  const seedPack = seedPackOf([
    { path: `seed/${LIST}`, data: Buffer.from(`${listRows.join('\n')}\n`, 'utf8') },
    ...seedEntries,
  ]);
  const dllPack = buildPack(Object.entries(dll).map(([rel, data]) => ({ path: path.posix.basename(rel), data })));
  const manifest = {
    schema: 1,
    bundle: { name: 'ss-engine-Oz', version: 'test' },
    engine: {
      kind: 'signature-studio-v1',
      wasm: packRef('engine', Buffer.from('\0asm')),
      args: ['/data/FLEngine_x64.dll'],
      env: { SS_VFS_SEED: `/data/seed/${LIST}`, SS_VFS_SEED_ROOT: '/data/seed' },
      options: { root: '/data', hostFilesAbi: 'crucible-wasm-v1' },
    },
    seedPack: { ...packRef('seed', seedPack), format: 'ssseedp1' },
    dllPack: { ...packRef('dll', dllPack), format: 'sspack1' },
    lazy: Object.entries(lazy).map(([rel, data]) => ({
      name: path.posix.basename(rel),
      path: `seed/host/${rel}`,
      ...packRef(`lazy-${path.posix.basename(rel)}`, data),
    })),
    vfsTree: {
      index: {
        url: `/assets/${prefix}/vfs-index.bin`,
        size: indexBytes.length,
        sha256: sha(indexBytes),
        compression: 'identity',
      },
      chunkPrefix: `/assets/${prefix}/`,
      chunks: tree.objects.length,
    },
  };
  fs.mkdirSync(path.join(bundle, 'raw', prefix), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'raw', prefix, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const every = { ...files, ...seed, ...dll, ...lazy };
  const installerRows = Object.entries(every).map(([rel, data]) => ({
    guest: winPath(rel),
    bytes: data.length,
    sha256: sha(data),
  }));
  return { base, bundle, prefix, tree, manifest, installerRows, chunkFiles: tree.objects.map((o) => o.file) };
}

const FILES = {
  'Artwork/logo.png': Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7) & 0xff)),
  'Data/Patches/a.txt': Buffer.from('hello lazy tree\n'),
  'Data/big.dat': Buffer.alloc(70000, 3),
  'Data/empty.bin': Buffer.alloc(0),
};

test('a complete bundle delivers every installer file: 0 undelivered files, 0 undelivered bytes', () => {
  const b = makeBundle('complete', FILES);
  try {
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.installerFiles, Object.keys(FILES).length);
    assert.equal(r.undeliveredFiles, 0);
    assert.equal(r.undeliveredBytes, 0);
    assert.equal(r.treeFiles, Object.keys(FILES).length);
    assert.equal(r.deliveredBy.tree, Object.keys(FILES).length);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a file that only the seed pack carries is delivered by it: its seed row names it and the seed pack has its bytes', () => {
  const b = makeBundle('seedonly', FILES, { seed: { 'Shared/Artwork/extra.bin': Buffer.from('seed only bytes') } });
  try {
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.deliveredBy.seedPack, 1);
    assert.equal(r.deliveredBy.tree, Object.keys(FILES).length);
    assert.equal(r.undeliveredFiles, 0);
    assert.equal(r.undeliveredBytes, 0);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a file that only the DLL pack carries is delivered by it: its seed row names it, and --lazy leaves it out of the seed pack', () => {
  const b = makeBundle('dllonly', FILES, { dll: { 'Plugins/Fruity/fx_x64.dll': Buffer.from('dll only bytes') } });
  try {
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.deliveredBy.dllPack, 1);
    assert.equal(r.deliveredBy.seedPack, 0);
    assert.equal(r.undeliveredFiles, 0);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a file that only a lazy file carries is delivered by it: its @lazy-file: row names it', () => {
  const b = makeBundle('lazyfile', FILES, { lazy: { 'Data/Patches/late.ogg': Buffer.from('late ogg bytes') } });
  try {
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.deliveredBy.lazy, 1);
    assert.equal(r.undeliveredFiles, 0);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a DLL of the same bytes but another file name does not deliver a seed row: its host file is not in the DLL pack', () => {
  const bytes = Buffer.from('dll only bytes');
  const b = makeBundle('ghostdll', FILES, {
    dll: { 'Plugins/Fruity/fx_x64.dll': bytes },
    rows: [`${LAZY_TREE_MOUNT}\\Plugins\\Fruity\\ghost_x64.dll\thost/dll/ghost_x64.dll\t${sha(bytes)}`],
  });
  try {
    const ghost = { guest: 'Plugins\\Fruity\\ghost_x64.dll', bytes: bytes.length, sha256: sha(bytes) };
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: [...b.installerRows, ghost],
      residualRows: [],
    });
    assert.equal(r.ok, false);
    assert.equal(r.deliveredBy.dllPack, 1);
    assert.equal(r.undeliveredFiles, 1);
    assert.equal(r.undeliveredBytes, bytes.length);
    assert.ok(
      r.failures.some((f) => f.includes('Plugins\\Fruity\\ghost_x64.dll')),
      r.failures.join('\n'),
    );
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a lazy file of the same bytes but another path does not deliver a seed row: its @lazy-file: host is not a lazy file', () => {
  const bytes = Buffer.from('late ogg bytes');
  const b = makeBundle('ghostlazy', FILES, {
    lazy: { 'Data/Patches/late.ogg': bytes },
    rows: [`${LAZY_TREE_MOUNT}\\Data\\Patches\\ghost.ogg\t@lazy-file:host/Data/Patches/ghost.ogg\t${sha(bytes)}`],
  });
  try {
    const ghost = { guest: 'Data\\Patches\\ghost.ogg', bytes: bytes.length, sha256: sha(bytes) };
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: [...b.installerRows, ghost],
      residualRows: [],
    });
    assert.equal(r.ok, false);
    assert.equal(r.deliveredBy.lazy, 1);
    assert.equal(r.undeliveredFiles, 1);
    assert.equal(r.undeliveredBytes, bytes.length);
    assert.ok(
      r.failures.some((f) => f.includes('Data\\Patches\\ghost.ogg')),
      r.failures.join('\n'),
    );
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a seed row whose installer file has other bytes is not delivered: the bytes are counted as undelivered', () => {
  const b = makeBundle('seedsize', FILES, { seed: { 'Shared/Artwork/extra.bin': Buffer.from('seed only bytes') } });
  try {
    const rows = b.installerRows.map((r) =>
      r.guest === 'Shared\\Artwork\\extra.bin' ? { ...r, bytes: r.bytes + 1 } : r,
    );
    const r = verifyFlCompleteness({ bundleDir: b.bundle, prefix: b.prefix, installerRows: rows, residualRows: [] });
    assert.equal(r.ok, false);
    assert.equal(r.undeliveredFiles, 1);
    assert.equal(r.undeliveredBytes, 'seed only bytes'.length + 1);
    assert.ok(
      r.failures.some((f) => f.includes('Shared\\Artwork\\extra.bin')),
      r.failures.join('\n'),
    );
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a chunk that two places of the index name is one object: the bundle is complete and the count is the distinct one', () => {
  const twin = Buffer.alloc(1024 * 1024, 5);
  const files = { 'Data/a.dat': twin, 'Data/b.dat': twin };
  const b = makeBundle('repeated', files);
  try {
    assert.equal(b.chunkFiles.length, 1);
    assert.equal(b.manifest.vfsTree.chunks, 1);
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.undeliveredFiles, 0);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a manifest that names another chunk count than the index has distinct chunks is refused', () => {
  const twin = Buffer.alloc(1024 * 1024, 5);
  const b = makeBundle('chunkcount', { 'Data/a.dat': twin, 'Data/b.dat': twin });
  try {
    const manifestFile = path.join(b.bundle, 'raw', b.prefix, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    m.vfsTree.chunks = 2;
    fs.writeFileSync(manifestFile, JSON.stringify(m));
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, false);
    assert.ok(
      r.failures.some((f) => f.includes('chunk objects, the manifest names 2')),
      r.failures.join('\n'),
    );
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('an installer file the tree does not have is an undelivered file, with its bytes counted', () => {
  const b = makeBundle('missing', FILES);
  try {
    const rows = [...b.installerRows, { guest: 'Data\\Missing.dat', bytes: 123, sha256: sha(Buffer.from('x')) }];
    const r = verifyFlCompleteness({ bundleDir: b.bundle, prefix: b.prefix, installerRows: rows, residualRows: [] });
    assert.equal(r.ok, false);
    assert.equal(r.undeliveredFiles, 1);
    assert.equal(r.undeliveredBytes, 123);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('an installer file with another SHA-256 is refused', () => {
  const b = makeBundle('shamismatch', FILES);
  try {
    const rows = b.installerRows.map((r) =>
      r.guest === 'Data\\big.dat' ? { ...r, sha256: sha(Buffer.from('other')) } : r,
    );
    const r = verifyFlCompleteness({ bundleDir: b.bundle, prefix: b.prefix, installerRows: rows, residualRows: [] });
    assert.equal(r.ok, false);
    assert.equal(r.undeliveredFiles, 1);
    assert.ok(r.failures.some((f) => f.includes('Data\\big.dat')));
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a tree file that no installer row or residual row names is refused: an extra file of the bundle', () => {
  const b = makeBundle('extrafile', FILES);
  try {
    const rows = b.installerRows.filter((r) => r.guest !== 'Data\\Patches\\a.txt');
    const r = verifyFlCompleteness({ bundleDir: b.bundle, prefix: b.prefix, installerRows: rows, residualRows: [] });
    assert.equal(r.ok, false);
    assert.equal(r.undeliveredFiles, 0);
    assert.equal(r.unnamedTreeFiles, 1);
    assert.ok(r.failures.some((f) => f.includes('Data/Patches/a.txt') && f.includes('extra file')));
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a tree file that a placed residual row names is not extra: the residual table attributes it', () => {
  const b = makeBundle('placedfile', FILES);
  try {
    const rows = b.installerRows.filter((r) => r.guest !== 'Data\\Patches\\a.txt');
    const residualRows = [
      {
        entry: '1',
        guest: 'Data\\Patches\\a.txt',
        sha256: sha(FILES['Data/Patches/a.txt']),
        class: 'placed-fl-payload',
      },
    ];
    const r = verifyFlCompleteness({ bundleDir: b.bundle, prefix: b.prefix, installerRows: rows, residualRows });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.unnamedTreeFiles, 0);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('the extractor tool outputs at the root of the tree are not guest files: they are not packed, and the bundle is complete without them', () => {
  const b = makeBundle('toolouts', {
    ...FILES,
    'MANIFEST.tsv': Buffer.from('guest\tbytes\tsha256\n'),
    'Data/MANIFEST.tsv': Buffer.from('kept\n'),
  });
  try {
    const rows = b.installerRows.filter((r) => r.guest !== 'MANIFEST.tsv');
    const r = verifyFlCompleteness({ bundleDir: b.bundle, prefix: b.prefix, installerRows: rows, residualRows: [] });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.treeFiles, Object.keys(FILES).length + 1);
    assert.equal(r.unnamedTreeFiles, 0);
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a damaged chunk object is detected by its name, not by the file that reads it', () => {
  const b = makeBundle('damaged', FILES);
  try {
    const target = b.chunkFiles[0];
    const stored = fs.readFileSync(target);
    fs.writeFileSync(target, Buffer.from(stored.map((x, i) => (i === 0 ? x ^ 0xff : x))));
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, false);
    assert.ok(
      r.failures.some((f) => /chunk .* (do not hash|bytes|cannot be decoded)/.test(f)),
      r.failures.join('\n'),
    );
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a chunk object that is gone is a failure', () => {
  const b = makeBundle('gone', FILES);
  try {
    fs.rmSync(b.chunkFiles[0]);
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((f) => f.includes('not in the bundle')));
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('the residual table: an unplaced FL payload is a failure; an in-tree row must be a file of the tree', () => {
  const b = makeBundle('residuals', FILES);
  try {
    const ok = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [
        { entry: '1', guest: 'a', sha256: sha(Buffer.from('x')), class: 'installer-only' },
        { entry: '2', guest: 'Data\\big.dat', sha256: b.installerRows[2].sha256, class: 'in-tree' },
      ],
    });
    assert.equal(ok.ok, true, ok.failures.join('\n'));
    assert.equal(ok.residuals['installer-only'], 1);
    const unplaced = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [{ entry: '3', guest: 'Data\\x', sha256: sha(Buffer.from('y')), class: 'unplaced-fl-payload' }],
    });
    assert.equal(unplaced.ok, false);
    const notInTree = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [{ entry: '4', guest: 'Data\\y', sha256: sha(Buffer.from('z')), class: 'in-tree' }],
    });
    assert.equal(notInTree.ok, false);
    assert.ok(notInTree.failures.some((f) => f.includes('not a file of the tree')));
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a bundle without a vfsTree delivers nothing: a failure', () => {
  const b = makeBundle('novfs', FILES);
  try {
    const manifestFile = path.join(b.bundle, 'raw', b.prefix, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    delete m.vfsTree;
    fs.writeFileSync(manifestFile, JSON.stringify(m));
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((f) => f.includes('no vfsTree')));
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('a bundle whose manifest names no seed list fails: the seed rows cannot be checked', () => {
  const b = makeBundle('noseedlist', FILES, { seed: { 'Shared/a.bin': Buffer.from('a') } });
  try {
    const manifestFile = path.join(b.bundle, 'raw', b.prefix, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    delete m.engine.env.SS_VFS_SEED;
    fs.writeFileSync(manifestFile, JSON.stringify(m));
    const r = verifyFlCompleteness({
      bundleDir: b.bundle,
      prefix: b.prefix,
      installerRows: b.installerRows,
      residualRows: [],
    });
    assert.equal(r.ok, false);
    assert.ok(
      r.failures.some((f) => f.includes('no seed list')),
      r.failures.join('\n'),
    );
  } finally {
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

const realBundle = path.join(root, 'lift/out-app/bundle');
const realBundleBuilt = fs.existsSync(path.join(realBundle, 'raw', 'ss-Oz', 'manifest.json'));
test(
  'the real bundle delivers every installer file: 0 undelivered files, 0 undelivered bytes',
  { skip: realBundleBuilt ? false : 'no engine bundle (ss-build bundle has not run)' },
  () => {
    const r = verifyFlCompleteness({
      bundleDir: realBundle,
      prefix: 'ss-Oz',
      installerRows: readInstallerRows(fs.readFileSync(path.join(root, 'inputs/installer-files.tsv'), 'utf8')),
      residualRows: readResidualRows(fs.readFileSync(path.join(root, 'inputs/installer-residuals.tsv'), 'utf8')),
    });
    assert.equal(r.ok, true, r.failures.slice(0, 20).join('\n'));
    assert.equal(r.undeliveredFiles, 0);
    assert.equal(r.undeliveredBytes, 0);
  },
);

test('the installer table reader refuses a malformed row and skips the header and comments', () => {
  const text = '# comment\nguest\tbytes\tsha256\tkind\timports\nData\\a.dat\t3\t' + 'a'.repeat(64) + '\tother\t\n';
  assert.deepEqual(readInstallerRows(text), [{ guest: 'Data\\a.dat', bytes: 3, sha256: 'a'.repeat(64) }]);
  assert.throws(() => readInstallerRows('Data\\a.dat\tnot-a-number\t' + 'a'.repeat(64) + '\n'), /bad row/);
});

test('the residual table reader reads the named columns', () => {
  const text =
    '# c\nentry\tlocation\treason\ttarget\toffset\tbytes\tsha256\tclass\tguest\tevidence\twindow\n3\toutside-section\toutside-section\tx.dll\t0\t9\t' +
    'b'.repeat(64) +
    '\tin-tree\tArtwork\\x.dll\t\t\n';
  assert.deepEqual(readResidualRows(text), [
    { entry: '3', guest: 'Artwork\\x.dll', sha256: 'b'.repeat(64), class: 'in-tree' },
  ]);
});
