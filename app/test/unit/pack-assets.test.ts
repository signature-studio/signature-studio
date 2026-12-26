import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { validateManifest, type EngineOptions } from '../../src/bundle/manifest.ts';
import { parsePack } from '../../src/bundle/pack.ts';

const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/pack-assets.mjs');
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'packfruity-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

function seedPack(files: Record<string, Buffer>): Buffer {
  const entries: object[] = [];
  let off = 0;
  const blobs: Buffer[] = [];
  for (const [p, d] of Object.entries(files)) {
    entries.push({ path: p, size: d.length, offset: off, sha256: sha(d) });
    blobs.push(d);
    off += d.length;
  }
  const header = Buffer.from(
    JSON.stringify({ version: 1, root: 'seed', count: entries.length, data_bytes: off, files: entries }),
  );
  const head = Buffer.alloc(12);
  head.write('SSSEEDP1', 0, 'latin1');
  head.writeUInt32LE(header.length, 8);
  return Buffer.concat([head, header, ...blobs]);
}

const u32 = (n: number): number[] => {
  const o: number[] = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    o.push(b);
  } while (n);
  return o;
};
const str = (t: string): number[] => [...u32(t.length), ...Buffer.from(t)];
/** a module that exports the functions `names` (decision 0223: the engine wasm must export the desktop compositor) */
function wasmExporting(names: string[]): Buffer {
  const exp = [...u32(names.length), ...names.flatMap((n) => [...str(n), 0, 0])];
  const body = [0, 0x0b];
  return Buffer.from([
    0,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    1,
    4,
    1,
    0x60,
    0,
    0,
    3,
    2,
    1,
    0,
    7,
    ...u32(exp.length),
    ...exp,
    10,
    ...u32(body.length + 2),
    1,
    body.length,
    ...body,
  ]);
}
const wasm = wasmExporting(['ss_desk_compose', 'ss_desk_resync']);
const seed = seedPack({ 'seed/a.tsv': Buffer.from('a\tb\n'), 'seed/dir/b.bin': Buffer.from([1, 2, 3]) });
fs.mkdirSync(path.join(tmp, 'dll'));
fs.writeFileSync(path.join(tmp, 'dll/FLEngine_x64.dll'), Buffer.from('MZ-engine'));
fs.writeFileSync(path.join(tmp, 'dll/m1.2000000.dll'), Buffer.from('MZ-module'));
fs.writeFileSync(path.join(tmp, 'engine.wasm'), wasm);
fs.writeFileSync(path.join(tmp, 'seed.bin'), seed);
// decision 0314: the lazy install tree, packed by pack-lazy-tree.mjs (pack-assets.mjs --lazy-tree names its directory)
const PACK_LAZY_TREE = path.resolve(import.meta.dirname, '../../scripts/pack-lazy-tree.mjs');
fs.mkdirSync(path.join(tmp, 'tree-src/Plugins'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'tree-src/Plugins/readme.txt'), 'a lazy file of the install tree\n');
fs.writeFileSync(path.join(tmp, 'tree-src/Plugins/pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
const treePacked = spawnSync(
  process.execPath,
  [PACK_LAZY_TREE, '--src', path.join(tmp, 'tree-src'), '--out', path.join(tmp, 'vfs-tree')],
  { encoding: 'utf8' },
);
if (treePacked.status !== 0) throw new Error(treePacked.stderr);

const run = (extra: string[], out = 'out') =>
  spawnSync(
    process.execPath,
    [
      SCRIPT,
      '--host-files',
      'crucible-wasm-v1',
      '--out',
      path.join(tmp, out),
      '--prefix',
      'fl-x',
      '--name',
      'ss-engine-x',
      '--version',
      '1',
      '--engine-wasm',
      path.join(tmp, 'engine.wasm'),
      '--seed-pack',
      path.join(tmp, 'seed.bin'),
      '--dll-dir',
      path.join(tmp, 'dll'),
      '--lazy-tree',
      path.join(tmp, 'vfs-tree'),
      '--brotli-quality',
      '5',
      ...extra,
    ],
    { encoding: 'utf8' },
  );

describe('pack-assets.mjs', () => {
  const r = run([
    '--args',
    '/data/FLEngine_x64.dll /data/m1.2000000.dll',
    '--env',
    'SS_CALL_FRUITY=1',
    '--env',
    'SS_VFS_SEED_ROOT=/data/seed',
    '--engine-hints',
    'first=49,stop=55,variant=Oz',
    '--stop-note',
    'some stop=>some note',
    '--bucket',
    'my-bucket',
  ]);
  const dir = path.join(tmp, 'out');
  const manifest = () => JSON.parse(fs.readFileSync(path.join(dir, 'raw', 'fl-x', 'manifest.json'), 'utf8'));

  it("succeeds and writes a manifest that the app's own validator accepts", () => {
    expect(r.status, r.stderr).toBe(0);
    const v = validateManifest(manifest());
    expect(v.ok, JSON.stringify(v)).toBe(true);
  });

  it('names the lazy install tree in vfsTree, and its index and chunk objects are in the bundle (decision 0314)', () => {
    const v = manifest().vfsTree;
    const index = fs.readFileSync(path.join(dir, 'raw', 'fl-x', 'vfs-index.bin'));
    expect(v.index).toEqual({
      url: '/assets/fl-x/vfs-index.bin',
      size: index.length,
      sha256: sha(index),
      compression: 'identity',
    });
    expect(v.chunkPrefix).toBe('/assets/fl-x/');
    const brotli = fs.readdirSync(path.join(dir, 'br', 'fl-x')).filter((f) => f.endsWith('.chk'));
    const identity = fs.readdirSync(path.join(dir, 'raw', 'fl-x')).filter((f) => f.endsWith('.chk'));
    expect(brotli.length + identity.length).toBe(v.chunks);
    for (const f of brotli)
      expect(sha(zlib.brotliDecompressSync(fs.readFileSync(path.join(dir, 'br', 'fl-x', f))))).toBe(f.slice(0, 64));
    for (const f of identity) expect(sha(fs.readFileSync(path.join(dir, 'raw', 'fl-x', f)))).toBe(f.slice(0, 64));
  });

  it('writes zero-Emscripten crucible bundle options without glue', () => {
    const m = manifest();
    const o = m.engine.options as EngineOptions;
    expect(m.engine.kind).toBe('signature-studio-v1');
    expect(o.root).toBe('/data');
    expect(o.hostFilesAbi).toBe('crucible-wasm-v1');
    expect(m.engine.desk).toBeUndefined();
    expect(o.hints).toEqual({ firstPixelSeconds: 49, stopSeconds: 55, variant: 'Oz' });
    expect(o.stopNotes).toEqual([{ contains: 'some stop', note: 'some note' }]);
    expect(m.engine.args).toEqual(['/data/FLEngine_x64.dll', '/data/m1.2000000.dll']);
    expect(m.engine.env).toEqual({ SS_CALL_FRUITY: '1', SS_VFS_SEED_ROOT: '/data/seed' });
  });

  it('needs --host-files and writes it as hostFilesAbi', () => {
    const bad = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--out',
        path.join(tmp, 'out-nohf'),
        '--name',
        'x',
        '--version',
        '1',
        '--engine-wasm',
        path.join(tmp, 'engine.wasm'),
        '--seed-pack',
        path.join(tmp, 'seed.bin'),
        '--dll-dir',
        path.join(tmp, 'dll'),
        '--args',
        '/data/FLEngine_x64.dll',
      ],
      { encoding: 'utf8' },
    );
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('--host-files is required');
  });

  it('refuses an engine wasm that does not export the desktop compositor (decision 0223)', () => {
    fs.writeFileSync(path.join(tmp, 'nodesk.wasm'), wasmExporting(['ss_desk_compose']));
    const bad = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--host-files',
        'crucible-wasm-v1',
        '--out',
        path.join(tmp, 'out-nodesk'),
        '--name',
        'x',
        '--version',
        '1',
        '--engine-wasm',
        path.join(tmp, 'nodesk.wasm'),
        '--seed-pack',
        path.join(tmp, 'seed.bin'),
        '--dll-dir',
        path.join(tmp, 'dll'),
        '--lazy-tree',
        path.join(tmp, 'vfs-tree'),
        '--args',
        '/data/FLEngine_x64.dll',
      ],
      { encoding: 'utf8' },
    );
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('desktop compositor');
  });

  it('packs the DLL directory as sspack1 (pack path = file name) and takes the SSSEEDP1 seed pack as it is', () => {
    const m = manifest();
    expect(m.seedPack).toMatchObject({ format: 'ssseedp1', size: seed.length, sha256: sha(seed) });
    expect(m.dllPack.format).toBe('sspack1');
    const file = fs.readdirSync(path.join(dir, 'br', 'fl-x')).find((f) => /^dll\.[0-9a-f]{12}\.sspack$/.test(f))!;
    const packed = zlib.brotliDecompressSync(fs.readFileSync(path.join(dir, 'br', 'fl-x', file)));
    const files = parsePack(new Uint8Array(packed), { verifyFiles: true });
    expect([...files.keys()].sort()).toEqual(['FLEngine_x64.dll', 'm1.2000000.dll']);
    expect(Buffer.from(files.get('m1.2000000.dll')!.data).toString()).toBe('MZ-module');
  });

  it('writes brotli variants that decode to the originals and no gzip variants', () => {
    const m = manifest();
    const wasmFile = path.basename(m.engine.wasm.url);
    const br = path.join(dir, 'br', 'fl-x', wasmFile);
    expect(zlib.brotliDecompressSync(fs.readFileSync(br))).toEqual(wasm);
    expect(fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.gz'))).toEqual([]);
    expect(m.engine.wasm.encodedSize).toBe(fs.statSync(br).size);
  });

  it('lays out the bucket: br/ holds the three zero-Emscripten files under their keys (no .br), raw/ the manifest, and nothing was uploaded', () => {
    const keys = fs
      .readdirSync(path.join(dir, 'br', 'fl-x'))
      .filter((k) => !k.endsWith('.chk'))
      .sort();
    expect(keys).toHaveLength(3);
    expect(keys.some((k) => k.endsWith('.br'))).toBe(false);
    expect(
      fs
        .readdirSync(path.join(dir, 'raw', 'fl-x'))
        .filter((k) => !k.endsWith('.chk'))
        .sort(),
    ).toEqual(['manifest.json', 'vfs-index.bin']);
    expect(fs.existsSync(path.join(dir, 'upload-commands.txt'))).toBe(false);
    expect(r.stdout).toContain('nothing was uploaded');
  });

  it('writes the lazy list (Issue #1314): empty by default', () => {
    expect(manifest().lazy).toEqual([]);
  });
});

describe('pack-assets.mjs: a chunk object of an earlier tree is not left in the bundle (Issue #2020)', () => {
  const stale = `${'0'.repeat(64)}.chk`;
  const out = 'out-stale-chunk';
  const dir = path.join(tmp, out);
  const build = () => run(['--args', '/data/FLEngine_x64.dll', '--env', 'SS_VFS_SEED_ROOT=/data/seed'], out);

  it('removes the chunk objects of the previous build (they would be uploaded and pruned without a failure)', () => {
    const first = build();
    expect(first.status, first.stderr).toBe(0);
    fs.writeFileSync(path.join(dir, 'br', 'fl-x', stale), 'stale');
    fs.writeFileSync(path.join(dir, 'raw', 'fl-x', stale), 'stale');
    const again = build();
    expect(again.status, again.stderr).toBe(0);
    expect(fs.existsSync(path.join(dir, 'br', 'fl-x', stale))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'raw', 'fl-x', stale))).toBe(false);
    const chunks = ['br', 'raw'].flatMap((d) => fs.readdirSync(path.join(dir, d, 'fl-x')).filter((f) => f.endsWith('.chk')));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'raw', 'fl-x', 'manifest.json'), 'utf8'));
    expect(chunks.length).toBe(manifest.vfsTree.chunks);
  });
});

describe('pack-assets.mjs: a lazy DLL (Issue #1314)', () => {
  const dll2 = path.join(tmp, 'dll-lazy');
  fs.mkdirSync(dll2);
  fs.writeFileSync(path.join(dll2, 'FLEngine_x64.dll'), Buffer.from('MZ-engine'));
  fs.writeFileSync(path.join(dll2, 'fruity_balance_x64.dll'), Buffer.from('MZ-balance'));
  const lr = run(
    [
      '--dll-dir',
      dll2,
      '--lazy-dll',
      'fruity_balance_x64.dll',
      '--args',
      '/data/FLEngine_x64.dll /data/fruity_balance_x64.dll',
    ],
    'out-lazy',
  );
  const lm = JSON.parse(fs.readFileSync(path.join(tmp, 'out-lazy', 'raw', 'fl-x', 'manifest.json'), 'utf8'));

  it('names it as a lazy entry of its own (its name, its path under the root, its SHA-256) and leaves it out of the DLL pack', () => {
    expect(lr.status, lr.stderr).toBe(0);
    expect(validateManifest(lm).ok).toBe(true);
    expect(lm.lazy).toHaveLength(1);
    expect(lm.lazy[0]).toMatchObject({
      name: 'fruity_balance_x64.dll',
      path: 'fruity_balance_x64.dll',
      size: 10,
      sha256: sha(Buffer.from('MZ-balance')),
      compression: 'br',
    });
    expect(lm.lazy[0].url).toMatch(/^\/assets\/fl-x\/fruity_balance_x64\.[0-9a-f]{12}\.dll$/);
    const file = fs
      .readdirSync(path.join(tmp, 'out-lazy', 'br', 'fl-x'))
      .find((f) => /^dll\.[0-9a-f]{12}\.sspack$/.test(f))!;
    const files = parsePack(
      new Uint8Array(zlib.brotliDecompressSync(fs.readFileSync(path.join(tmp, 'out-lazy', 'br', 'fl-x', file)))),
      { verifyFiles: true },
    );
    expect([...files.keys()]).toEqual(['FLEngine_x64.dll']);
  });

  it('refuses a lazy name that is not a file of the DLL directory', () => {
    const bad = run(
      ['--dll-dir', dll2, '--lazy-dll', 'missing.dll', '--args', '/data/FLEngine_x64.dll'],
      'out-lazy-missing',
    );
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('missing.dll');
  });
});

describe('pack-assets.mjs: a lazy file that is in no pack (Issue #1315)', () => {
  const host = path.join(tmp, 'host-lazy');
  fs.mkdirSync(path.join(host, 'lift', 'idle'), { recursive: true });
  const seedCopy = Buffer.from('MZ-seed-copy');
  fs.writeFileSync(path.join(host, 'lift', 'idle', 'Fruity_Balance_x64.dll'), seedCopy);
  const src = path.join(host, 'lift', 'idle', 'Fruity_Balance_x64.dll');
  const dll2 = path.join(tmp, 'dll-lazy-file');
  fs.mkdirSync(dll2);
  fs.writeFileSync(path.join(dll2, 'FLEngine_x64.dll'), Buffer.from('MZ-engine'));
  fs.writeFileSync(path.join(dll2, 'fruity_balance_x64.dll'), Buffer.from('MZ-balance'));
  const lr = run(
    [
      '--dll-dir',
      dll2,
      '--lazy-dll',
      'fruity_balance_x64.dll',
      '--lazy-file',
      `${src}=seed/lift/idle/Fruity_Balance_x64.dll`,
      '--args',
      '/data/FLEngine_x64.dll /data/fruity_balance_x64.dll',
    ],
    'out-lazy-file',
  );
  const lm = JSON.parse(fs.readFileSync(path.join(tmp, 'out-lazy-file', 'raw', 'fl-x', 'manifest.json'), 'utf8'));

  it('names it after the DLL lazy files, by the file name of its path under the root, with its SHA-256 and size', () => {
    expect(lr.status, lr.stderr).toBe(0);
    expect(validateManifest(lm).ok).toBe(true);
    expect(lm.lazy.map((l: { name: string; path: string }) => [l.name, l.path])).toEqual([
      ['fruity_balance_x64.dll', 'fruity_balance_x64.dll'],
      ['Fruity_Balance_x64.dll', 'seed/lift/idle/Fruity_Balance_x64.dll'],
    ]);
    expect(lm.lazy[1]).toMatchObject({ size: seedCopy.length, sha256: sha(seedCopy), compression: 'br' });
    expect(lm.lazy[1].url).toMatch(/^\/assets\/fl-x\/Fruity_Balance_x64\.[0-9a-f]{12}\.dll$/);
  });

  it('refuses a --lazy-file without SRC=PATH, and one whose source is missing', () => {
    const noEq = run(['--dll-dir', dll2, '--lazy-file', src, '--args', '/data/FLEngine_x64.dll'], 'out-lazy-file-noeq');
    expect(noEq.status).not.toBe(0);
    expect(noEq.stderr).toContain('--lazy-file SRC=PATH');
    const gone = run(
      ['--dll-dir', dll2, '--lazy-file', `${src}.gone=seed/x.dll`, '--args', '/data/FLEngine_x64.dll'],
      'out-lazy-file-gone',
    );
    expect(gone.status).not.toBe(0);
    expect(gone.stderr).toContain('no such file');
  });
});

describe('pack-assets.mjs: a lazy file whose name has a # (Issue #1373)', () => {
  const host = path.join(tmp, 'host-hash');
  fs.mkdirSync(host, { recursive: true });
  const body = Buffer.from('OggS-hash');
  const src = path.join(host, 'PL_TLO_05_D#m_Dry.ogg');
  fs.writeFileSync(src, body);
  const dll4 = path.join(tmp, 'dll-hash');
  fs.mkdirSync(dll4);
  fs.writeFileSync(path.join(dll4, 'FLEngine_x64.dll'), Buffer.from('MZ-engine'));
  const hr = run(
    ['--dll-dir', dll4, '--lazy-file', `${src}=seed/Misc/PL_TLO_05_D#m_Dry.ogg`, '--args', '/data/FLEngine_x64.dll'],
    'out-hash',
  );
  const hm = JSON.parse(fs.readFileSync(path.join(tmp, 'out-hash', 'raw', 'fl-x', 'manifest.json'), 'utf8'));

  it('writes the URL with the # as %23 (a # would end the path at the fragment), and the file under its own name', () => {
    expect(hr.status, hr.stderr).toBe(0);
    expect(hm.lazy[0]).toMatchObject({
      name: 'PL_TLO_05_D#m_Dry.ogg',
      path: 'seed/Misc/PL_TLO_05_D#m_Dry.ogg',
      sha256: sha(body),
    });
    expect(hm.lazy[0].url).toMatch(/^\/assets\/fl-x\/PL_TLO_05_D%23m_Dry\.[0-9a-f]{12}\.ogg$/);
    expect(
      fs
        .readdirSync(path.join(tmp, 'out-hash', 'br', 'fl-x'))
        .some((f) => /^PL_TLO_05_D#m_Dry\.[0-9a-f]{12}\.ogg$/.test(f)),
    ).toBe(true);
  });
});

describe('pack-assets.mjs: brotli cache pruning (Wave 30)', () => {
  it('prunes stale .br and leftover .part entries on success while preserving active entries and non-.br files', () => {
    const cacheDir = path.join(tmp, 'br-cache-prune');
    const dllDir = path.join(tmp, 'dll-cache-prune');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dllDir, { recursive: true });
    fs.writeFileSync(path.join(dllDir, 'FLEngine_x64.dll'), Buffer.from('MZ-engine-v1'));

    const staleBr = '0'.repeat(64) + '-q5.br';
    const stalePart = '1'.repeat(64) + '-q5.br.9999.1.part';
    const sentinel = '.keep-sentinel';
    fs.writeFileSync(path.join(cacheDir, staleBr), Buffer.from('stale-br'));
    fs.writeFileSync(path.join(cacheDir, stalePart), Buffer.from('stale-part'));
    fs.writeFileSync(path.join(cacheDir, sentinel), Buffer.from('sentinel'));

    const r1 = run(
      ['--dll-dir', dllDir, '--cache-dir', cacheDir, '--args', '/data/FLEngine_x64.dll'],
      'out-cache-prune-1',
    );
    expect(r1.status, r1.stderr).toBe(0);
    const m1 = JSON.parse(fs.readFileSync(path.join(tmp, 'out-cache-prune-1', 'raw', 'fl-x', 'manifest.json'), 'utf8'));
    const expected1 = [
      `${m1.engine.wasm.sha256}-q5.br`,
      `${m1.seedPack.sha256}-q5.br`,
      `${m1.dllPack.sha256}-q5.br`,
      sentinel,
    ].sort();
    expect(fs.readdirSync(cacheDir).sort()).toEqual(expected1);

    // Changing a DLL supersedes only dllPack's .br entry; unchanged wasm/seed entries stay cache hits while old dllPack is pruned.
    fs.writeFileSync(path.join(dllDir, 'FLEngine_x64.dll'), Buffer.from('MZ-engine-v2'));
    const r2 = run(
      ['--dll-dir', dllDir, '--cache-dir', cacheDir, '--args', '/data/FLEngine_x64.dll'],
      'out-cache-prune-2',
    );
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.stdout).toContain('2 cache hits');
    const m2 = JSON.parse(fs.readFileSync(path.join(tmp, 'out-cache-prune-2', 'raw', 'fl-x', 'manifest.json'), 'utf8'));
    expect(m2.dllPack.sha256).not.toBe(m1.dllPack.sha256);
    const expected2 = [
      `${m2.engine.wasm.sha256}-q5.br`,
      `${m2.seedPack.sha256}-q5.br`,
      `${m2.dllPack.sha256}-q5.br`,
      sentinel,
    ].sort();
    expect(fs.readdirSync(cacheDir).sort()).toEqual(expected2);
    expect(fs.existsSync(path.join(cacheDir, `${m1.dllPack.sha256}-q5.br`))).toBe(false);
  });

  it('does not prune cacheDir when packing fails', () => {
    const cacheDir = path.join(tmp, 'br-cache-fail');
    fs.mkdirSync(cacheDir, { recursive: true });
    const existing = '2'.repeat(64) + '-q5.br';
    fs.writeFileSync(path.join(cacheDir, existing), Buffer.from('existing'));

    const bad = run(
      ['--cache-dir', cacheDir, '--lazy-dll', 'does-not-exist.dll', '--args', '/data/FLEngine_x64.dll'],
      'out-cache-fail',
    );
    expect(bad.status).not.toBe(0);
    expect(fs.existsSync(path.join(cacheDir, existing))).toBe(true);
  });
});

describe('pack-assets.mjs: a cache entry is a hit only when it decodes to the source SHA-256 (Issue #2182)', () => {
  const wasmKey = `${sha(wasm)}-q5.br`;
  const cases: [string, Buffer][] = [
    ['not brotli', Buffer.from('engine')],
    ['truncated brotli', zlib.brotliCompressSync(wasm).subarray(0, 20)],
    ['brotli of other bytes', zlib.brotliCompressSync(Buffer.from('MZ-other'))],
  ];

  it.each(cases)('discards a %s entry under the source key and regenerates it', (label, bytes) => {
    const cacheDir = path.join(tmp, `br-cache-verify-${label.replace(/\s+/g, '-')}`);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, wasmKey), bytes);

    const r = run(
      ['--cache-dir', cacheDir, '--args', '/data/FLEngine_x64.dll'],
      `out-verify-${label.replace(/\s+/g, '-')}`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('0 cache hits');
    expect(zlib.brotliDecompressSync(fs.readFileSync(path.join(cacheDir, wasmKey)))).toEqual(wasm);
  });

  it('keeps a verified entry as a cache hit', () => {
    const cacheDir = path.join(tmp, 'br-cache-verify-valid');
    const args = ['--cache-dir', cacheDir, '--args', '/data/FLEngine_x64.dll'];
    expect(run(args, 'out-verify-valid-1').status).toBe(0);
    const again = run(args, 'out-verify-valid-2');
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain('3 cache hits');
  });
});

describe('pack-assets.mjs: manifest.json and SHA256SUMS depend only on the input (Issue #2182)', () => {
  const args = ['--args', '/data/FLEngine_x64.dll /data/m1.2000000.dll'];
  const miss = run(['--cache-dir', path.join(tmp, 'br-cache-det'), ...args], 'out-det-miss');
  const hit = run(['--cache-dir', path.join(tmp, 'br-cache-det'), ...args], 'out-det-hit');
  const off = run(['--cache-dir', 'off', ...args], 'out-det-off');
  const bytesOf = (out: string, f: string) => fs.readFileSync(path.join(tmp, out, f));

  it('writes byte-identical manifest.json and SHA256SUMS on every run, with or without cache entries', () => {
    expect(miss.status, miss.stderr).toBe(0);
    expect(hit.status, hit.stderr).toBe(0);
    expect(off.status, off.stderr).toBe(0);
    expect(hit.stdout).toContain('3 cache hits');
    for (const f of ['raw/fl-x/manifest.json', 'SHA256SUMS']) {
      expect(bytesOf('out-det-hit', f)).toEqual(bytesOf('out-det-miss', f));
      expect(bytesOf('out-det-off', f)).toEqual(bytesOf('out-det-miss', f));
    }
  });

  it('carries no clock in the manifest (no bundle.created)', () => {
    const m = JSON.parse(bytesOf('out-det-miss', 'raw/fl-x/manifest.json').toString('utf8'));
    expect(m.bundle).not.toHaveProperty('created');
  });

  it('lists every file of the output directory with its SHA-256, SHA256SUMS itself excluded', () => {
    const dirOut = path.join(tmp, 'out-det-miss');
    const files = fs
      .readdirSync(dirOut, { recursive: true })
      .map((f) => String(f).split(path.sep).join('/'))
      .filter((f) => f !== 'SHA256SUMS' && fs.statSync(path.join(dirOut, f)).isFile())
      .sort();
    const lines = bytesOf('out-det-miss', 'SHA256SUMS').toString('utf8').trimEnd().split('\n');
    expect(lines.map((l) => l.split('  ')[1])).toEqual(files);
    for (const l of lines) {
      const [digest, rel] = l.split('  ');
      expect(sha(bytesOf('out-det-miss', rel))).toBe(digest);
    }
  });
});
