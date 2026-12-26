import { describe, expect, it } from 'vitest';
import { MANIFEST_SCHEMA, ENGINE_OPTIONS_SCHEMA, validateManifest } from '../../src/bundle/manifest.ts';
import { validate, isSameOriginPath, isRelativePackPath } from '../../src/bundle/schema.ts';

const sha = 'a'.repeat(64);
const asset = (url: string) => ({ url, size: 10, sha256: sha, compression: 'identity' });
const good = () => ({
  schema: 1,
  bundle: { name: 'ss-engine-Oz', version: 'abc123' },
  engine: {
    kind: 'signature-studio-v1',
    wasm: asset('/assets/ss/engine.abc.wasm'),
    args: ['/data/FLEngine_x64.dll', '/data/a.dll:/data/b.dll'],
    env: { SS_CALL_FRUITY: '1' },
    options: {
      root: '/data',
      hostFilesAbi: 'crucible-wasm-v1',
      hints: { firstPixelSeconds: 49, stopSeconds: 55, variant: 'Oz' },
      stopNotes: [{ contains: 'RaiseException', note: 'a still picture' }],
    },
  },
  seedPack: { ...asset('/assets/ss/seed.abc.sspack'), format: 'ssseedp1' },
  dllPack: { ...asset('/assets/ss/dll.abc.sspack'), format: 'sspack1' },
  vfsTree: {
    index: { url: '/assets/ss/vfs/index.bin', size: 10, sha256: sha, compression: 'identity' },
    chunkPrefix: '/assets/ss/vfs/',
    chunks: 3,
  },
});

describe('manifest schema 1', () => {
  it('accepts a complete manifest', () => {
    const r = validateManifest(good());
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('accepts a manifest without hints and stop notes', () => {
    const m = good() as any;
    delete m.engine.options.hints;
    delete m.engine.options.stopNotes;
    expect(validateManifest(m).ok).toBe(true);
  });

  const bad = (label: string, mutate: (m: any) => void, path: string, text?: string) =>
    it(`rejects: ${label}`, () => {
      const m = good();
      mutate(m);
      const r = validateManifest(m);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.errors.map((e) => e.path)).toContain(path);
        if (text) expect(r.errors.map((e) => e.message).join('\n')).toContain(text);
      }
    });

  bad(
    'a missing engine wasm',
    (m) => {
      delete m.engine.wasm;
    },
    '/engine/wasm',
    'required',
  );
  bad(
    'a SHA-256 that is not 64 lower-case hex digits',
    (m) => {
      m.engine.wasm.sha256 = 'ABC';
    },
    '/engine/wasm/sha256',
  );
  bad(
    'a negative size',
    (m) => {
      m.engine.wasm.size = -1;
    },
    '/engine/wasm/size',
  );
  bad(
    'a fractional size',
    (m) => {
      m.engine.wasm.size = 1.5;
    },
    '/engine/wasm/size',
    'integer',
  );
  bad(
    'an unknown compression',
    (m) => {
      m.engine.wasm.compression = 'zstd';
    },
    '/engine/wasm/compression',
    'one of',
  );
  bad(
    'an absolute URL to another origin',
    (m) => {
      m.engine.wasm.url = 'https://cdn.example.com/engine.wasm';
    },
    '/engine/wasm/url',
    'this origin',
  );
  bad(
    'a protocol-relative URL',
    (m) => {
      m.seedPack.url = '//cdn.example.com/seed';
    },
    '/seedPack/url',
    'this origin',
  );
  bad(
    'a javascript: URL',
    (m) => {
      m.seedPack.url = 'javascript:alert(1)';
    },
    '/seedPack/url',
  );
  bad(
    'an unknown top-level property',
    (m) => {
      m.extra = 1;
    },
    '/extra',
    'unknown',
  );
  bad(
    'the wrong schema number',
    (m) => {
      m.schema = 2;
    },
    '/schema',
  );
  bad(
    'a bundle name with a slash',
    (m) => {
      m.bundle.name = 'a/b';
    },
    '/bundle/name',
  );
  bad(
    'a pack with the wrong format',
    (m) => {
      m.seedPack.format = 'zip';
    },
    '/seedPack/format',
  );
  bad(
    'args that are not strings',
    (m) => {
      m.engine.args = [1];
    },
    '/engine/args/0',
  );
  it('accepts an engine argument of 16384 characters (Issue #1905: the list of the plugins)', () => {
    const m = good();
    m.engine.args[1] = `/data/${'a'.repeat(16384 - 6)}`;
    expect(validateManifest(m).ok).toBe(true);
  });
  bad(
    'an engine argument one character over 16384',
    (m) => {
      m.engine.args[1] = `/data/${'a'.repeat(16384 - 5)}`;
    },
    '/engine/args/1',
    'length must be <= 16384',
  );
  bad(
    'a kind that is not the engine',
    (m) => {
      m.engine.kind = 'unknown-engine-kind-v0';
    },
    '/engine/kind',
    'one of',
  );
  bad(
    'a field of the removed desktop marker',
    (m) => {
      m.engine.desk = true;
    },
    '/engine/desk',
    'unknown',
  );
  bad(
    'the removed expect block',
    (m) => {
      m.expect = { surfaces: [] };
    },
    '/expect',
    'unknown',
  );

  it('rejects things that are not objects', () => {
    for (const v of [null, 1, 'x', [], undefined]) expect(validateManifest(v).ok, JSON.stringify(v)).toBe(false);
  });

  it('reports every error, not only the first', () => {
    const m = good() as any;
    m.engine.wasm.sha256 = 'x';
    m.engine.wasm.size = -5;
    m.bundle.version = '';
    const r = validateManifest(m);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('the schemas themselves use only known keywords', () => {
    expect(
      validate({ type: 'object', bogus: 1 } as any, {})
        .map((e) => e.message)
        .join(),
    ).toContain('unknown keyword bogus');
    const own = [...validate(MANIFEST_SCHEMA, good()), ...validate(ENGINE_OPTIONS_SCHEMA, good().engine.options)];
    expect(own.filter((e) => e.message.startsWith('schema error'))).toEqual([]);
  });

  it('path helpers', () => {
    expect(isSameOriginPath('/assets/a.wasm')).toBe(true);
    expect(isSameOriginPath('a/b.wasm')).toBe(true);
    for (const s of ['', 'http://x/y', 'data:text/plain,x', '//x/y', 'a\\b'])
      expect(isSameOriginPath(s), s).toBe(false);
    expect(isRelativePackPath('a/b.txt')).toBe(true);
    for (const s of ['', '/a', 'a//b', './a', 'a/../b', 'a\\b']) expect(isRelativePackPath(s), s).toBe(false);
  });
});

describe('manifest schema 1: the lazy files (Issue #1314: downloaded after the engine started)', () => {
  const lazy = (name: string, path: string) => ({ ...asset(`/assets/ss/${name}.${'b'.repeat(12)}.dll`), name, path });
  const withLazy = (list: unknown) => {
    const m = good() as any;
    m.lazy = list;
    return m;
  };

  it('accepts a list of lazy files, an empty list, and a manifest without the list', () => {
    expect(validateManifest(withLazy([lazy('fruity balance', 'fruity_balance_x64.dll')])).ok).toBe(true);
    expect(validateManifest(withLazy([])).ok).toBe(true);
    expect(validateManifest(good()).ok).toBe(true);
  });

  it('rejects a lazy file with no name, or with a path that is absolute or has ..', () => {
    const noName = lazy('a', 'a.dll') as any;
    delete noName.name;
    expect(validateManifest(withLazy([noName])).ok).toBe(false);
    for (const p of ['/data/a.dll', '../a.dll', 'x/../a.dll']) {
      const r = validateManifest(withLazy([lazy('a', p)]));
      expect(r.ok, p).toBe(false);
      if (!r.ok) expect(r.errors.map((e) => e.path)).toContain('/lazy/0/path');
    }
  });

  it('rejects two lazy files with the same path (the engine has one file per path)', () => {
    const r = validateManifest(withLazy([lazy('a', 'x.dll'), lazy('b', 'x.dll')]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.message).join('\n')).toContain('listed twice');
  });

  it('rejects a lazy file whose URL is on another origin', () => {
    const l = lazy('a', 'a.dll') as any;
    l.url = 'https://cdn.example.com/a.dll';
    const r = validateManifest(withLazy([l]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toContain('/lazy/0/url');
  });
});

describe('manifest schema 1: the lazy install tree (decision 0314)', () => {
  const withTree = (tree: unknown) => {
    const m = good() as any;
    m.vfsTree = tree;
    return m;
  };
  const tree = () => ({
    index: asset('/assets/ss/tree/vfs/index.bin'),
    chunkPrefix: '/assets/ss/tree/vfs/',
    chunks: 2,
  });

  it('accepts a tree with its index, the prefix of its chunks and their count', () => {
    expect(validateManifest(withTree(tree())).ok).toBe(true);
  });

  it('rejects a chunk prefix without its trailing slash, a prefix on another origin, and an index without its SHA-256', () => {
    const noSlash = withTree({ ...tree(), chunkPrefix: '/assets/ss/tree/vfs' });
    const r1 = validateManifest(noSlash);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.errors.map((e) => e.path)).toContain('/vfsTree/chunkPrefix');
    expect(validateManifest(withTree({ ...tree(), chunkPrefix: 'https://cdn.example.com/tree/' })).ok).toBe(false);
    const t = tree() as any;
    delete t.index.sha256;
    expect(validateManifest(withTree(t)).ok).toBe(false);
  });

  it('rejects an index that is not under the chunk prefix, a compressed index, and a chunk count that is not a count', () => {
    const r = validateManifest(withTree({ ...tree(), chunkPrefix: '/assets/ss/other/' }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toContain('/vfsTree/index/url');
    const gz = tree() as any;
    gz.index.compression = 'gzip';
    expect(validateManifest(withTree(gz)).ok).toBe(false);
    expect(validateManifest(withTree({ ...tree(), chunks: -1 })).ok).toBe(false);
  });
});

describe('manifest schema 1: the options of the engine', () => {
  const badOpt = (label: string, mutate: (m: any) => void, path: string, text?: string) =>
    it(`rejects: ${label}`, () => {
      const m = good();
      mutate(m);
      const r = validateManifest(m);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.errors.map((e) => e.path)).toContain(path);
        if (text) expect(r.errors.map((e) => e.message).join('\n')).toContain(text);
      }
    });

  badOpt(
    'no options',
    (m) => {
      delete m.engine.options;
    },
    '/engine/options',
    'required',
  );
  it('rejects legacy Emscripten glue and legacy emscripten-* hostFilesAbi (L-103)', () => {
    const withGlue = good() as any;
    withGlue.engine.options.glue = asset('/assets/ss/engine-glue.abc.js');
    expect(validateManifest(withGlue).ok).toBe(false);
    const oldAbi = good() as any;
    oldAbi.engine.options.hostFilesAbi = 'emscripten-6.0.12';
    expect(validateManifest(oldAbi).ok).toBe(false);
  });
  badOpt(
    'a file root that is not an absolute path',
    (m) => {
      m.engine.options.root = 'data';
    },
    '/engine/options/root',
  );
  badOpt(
    'a file root with ..',
    (m) => {
      m.engine.options.root = '/data/../etc';
    },
    '/engine/options/root',
  );
  badOpt(
    'no Emscripten version (decision 0221: the file calls are answered by the page for that version)',
    (m) => {
      delete m.engine.options.hostFilesAbi;
    },
    '/engine/options/hostFilesAbi',
    'required',
  );
  badOpt(
    'a malformed version',
    (m) => {
      m.engine.options.hostFilesAbi = '6.0.12';
    },
    '/engine/options/hostFilesAbi',
  );
  badOpt(
    'the removed hostFiles marker',
    (m) => {
      m.engine.options.hostFiles = 'packs-v1';
    },
    '/engine/options/hostFiles',
    'unknown',
  );
  badOpt(
    'the removed mainLid',
    (m) => {
      m.engine.options.mainLid = 13;
    },
    '/engine/options/mainLid',
    'unknown',
  );
  badOpt(
    'a negative first-pixel hint',
    (m) => {
      m.engine.options.hints.firstPixelSeconds = -1;
    },
    '/engine/options/hints/firstPixelSeconds',
  );
  badOpt(
    'a stop note without text',
    (m) => {
      m.engine.options.stopNotes[0].note = '';
    },
    '/engine/options/stopNotes/0/note',
  );
  badOpt(
    'an unknown option',
    (m) => {
      m.engine.options.entry = 'main';
    },
    '/engine/options/entry',
    'unknown',
  );
  badOpt(
    'no seed pack',
    (m) => {
      m.seedPack = null;
    },
    '/seedPack',
  );
  badOpt(
    'no DLL pack',
    (m) => {
      m.dllPack = null;
    },
    '/dllPack',
  );
  badOpt(
    'no engine arguments',
    (m) => {
      m.engine.args = [];
    },
    '/engine/args',
    'must name the engine DLL',
  );
  badOpt(
    'an engine DLL outside the file root',
    (m) => {
      m.engine.args[0] = '/elsewhere/FLEngine_x64.dll';
    },
    '/engine/args/0',
    '/data/',
  );

  it('accepts a manifest with the lazy install tree (vfsTree)', () => {
    expect(validateManifest(good()).ok, JSON.stringify(validateManifest(good()))).toBe(true);
  });

  it('rejects a manifest without the lazy install tree (L-103: every bundle names its vfsTree)', () => {
    const m = good() as any;
    delete m.vfsTree;
    const r = validateManifest(m);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toContain('/vfsTree');
  });

  const vfsErrors = (vfsTree: unknown) => {
    const m = good() as any;
    m.vfsTree = vfsTree;
    const r = validateManifest(m);
    return r.ok ? [] : r.errors.map((e) => `${e.path}: ${e.message}`);
  };
  const vfsIndex = (url: string, compression = 'identity') => ({ url, size: 10, sha256: sha, compression });

  it('rejects a vfsTree whose index is not under its chunk prefix', () => {
    expect(
      vfsErrors({ index: vfsIndex('/assets/ss/other/index.bin'), chunkPrefix: '/assets/ss/vfs/', chunks: 3 }).join(
        '\n',
      ),
    ).toContain('/vfsTree/index/url');
  });
  it('rejects a vfsTree whose chunk prefix does not end with /', () => {
    expect(
      vfsErrors({ index: vfsIndex('/assets/ss/vfs/index.bin'), chunkPrefix: '/assets/ss/vfs', chunks: 3 }).join('\n'),
    ).toContain('/vfsTree/chunkPrefix');
  });
  it('rejects a vfsTree whose index is stored encoded (the index is read as it is)', () => {
    expect(
      vfsErrors({ index: vfsIndex('/assets/ss/vfs/index.bin', 'br'), chunkPrefix: '/assets/ss/vfs/', chunks: 3 }).join(
        '\n',
      ),
    ).toContain('/vfsTree/index/compression');
  });
  it('rejects a vfsTree without its chunk count', () => {
    expect(
      vfsErrors({ index: vfsIndex('/assets/ss/vfs/index.bin'), chunkPrefix: '/assets/ss/vfs/' }).join('\n'),
    ).toContain('/vfsTree');
  });
});
