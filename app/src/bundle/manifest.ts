// The engine bundle manifest: what the app needs to start the engine (the wasm, the glue, the guest's virtual files, the DLL data, the arguments).
// Schema version 1. Types and a JSON-Schema-like description live side by side; validateManifest() checks a parsed JSON value against the schema and returns every error.
// Everything in a bundle is addressed by a path on the page's own origin (no external URL can be named: see isSameOriginPath).

import { validate, type Schema, type ValidationError } from './schema.ts';

export const MANIFEST_SCHEMA_VERSION = 1;
/** the most chunk objects one lazy install tree names (the reader's limit is 16 streams of 65,536 entries; the chunks of a 1 MiB size fit in this) */
const VFS_MAX_CHUNK_COUNT = 1 << 20;

export type Compression = 'identity' | 'gzip' | 'br';
/** the format tag of the engine (one engine: the lifted Signature Studio engine) */
export type EngineKind = 'signature-studio-v1';

export interface AssetRef {
  /** path on this origin, e.g. /assets/ss-Oz/engine.wasm */
  url: string;
  /** size in bytes of the DECODED content (what the progress bar counts and what is hashed) */
  size: number;
  /** SHA-256 (lower case hex) of the decoded content */
  sha256: string;
  /**
   * How the object stored at `url` is encoded. If the server sends Content-Encoding the browser decodes it and this only documents it;
   * if the server sends no Content-Encoding and this is gzip / br, the loader decodes with DecompressionStream.
   */
  compression: Compression;
  /** size of the stored (encoded) object, informational */
  encodedSize?: number;
}

/** A pack of files: the guest's virtual files (seed pack) or DLL data (DLL pack). Formats: see pack.ts (sspack1; ssseedp1 = the seed pack of decision 0134, app/scripts/pack-seed.mjs). */
export interface PackRef extends AssetRef {
  format: 'sspack1' | 'ssseedp1';
}

/**
 * Issue #1314: a file that the page downloads AFTER the engine has started (a plugin's data, an asset that the start-up does not need), in the manifest's order (the page downloads one after another).
 * `name` is what the page calls it (the progress and the log); `path` is where the engine finds the file under its root (`fruity_balance_x64.dll` = <root>/fruity_balance_x64.dll). The engine knows its size from the start;
 * a read of it that comes before the bytes arrive waits for them (src/engine/lazy-file.ts). Everything else in the manifest is fetched before the engine starts.
 */
export interface LazyRef extends AssetRef {
  name: string;
  path: string;
}

/**
 * The lazy install tree (decision 0314, FLVFSIX1 v1; the format is read by src/engine/vfs-index.ts): the index `index` (identity, no Content-Encoding) names every file and
 * directory of the tree and the SHA-256 of each chunk. A chunk object is `<chunkPrefix><sha256>.chk`: brotli-coded chunks are served with Content-Encoding br, the others as they are.
 * `chunks` is the number of distinct chunk objects the index names (a count for the progress display and the checks; the index is the list).
 */
export interface VfsTreeRef {
  index: AssetRef;
  /** the URL prefix of the chunk objects, on this origin, ending with / */
  chunkPrefix: string;
  chunks: number;
}

/** One note for a known way the engine stops: when the engine's stop message contains `contains`, the UI adds `note` to what it says. */
export interface StopNote {
  contains: string;
  note: string;
}

/** What the bundle says about how long its engine takes (measured on the build machine; only a hint for the progress display). */
export interface EngineHints {
  /** seconds from the start of the engine (main) to the first non-background pixel, on the machine that built the bundle */
  firstPixelSeconds: number;
  /** seconds from the start of the engine to its stop, when it stops by itself */
  stopSeconds?: number;
  /** a label of the build variant (Oz, O2, H), shown in the UI */
  variant?: string;
}

/**
 * Options of the zero-Emscripten Crucible engine bundle:
 *  - engine.wasm is the linked engine module, named by SHA-256 in the manifest.
 *  - seedPack and dllPack are the files the engine reads from the host (open / stat / pread / fopen) under `root`: a pack path P is the file `root/P`. engine.args are the engine's argv (paths under `root`),
 *    engine.env its environment. The page answers the host file calls from the pack bytes (src/engine/hostfiles.ts).
 */
export interface EngineOptions {
  root: string;
  /** System-call / host-file ABI tag ("crucible-wasm-v1"). */
  hostFilesAbi: string;
  hints?: EngineHints;
  stopNotes?: StopNote[];
}

export interface Manifest {
  schema: 1;
  bundle: { name: string; version: string; created?: string; description?: string };
  engine: {
    kind: EngineKind;
    wasm: AssetRef;
    /** the engine's argv after the program name */
    args: string[];
    /** the engine's environment */
    env: Record<string, string>;
    options: EngineOptions;
  };
  /** the guest's virtual files */
  seedPack: PackRef;
  /** the engine and module DLLs, and their data */
  dllPack: PackRef;
  /** Issue #1314: the files that are downloaded after the engine has started (everything above is downloaded before it). Absent in a bundle of an older build: none. */
  lazy?: LazyRef[];
  /** Decision 0314 (L-127): the lazy install tree, mounted at the engine's start (every file of the FL install folder; 0 bytes shipped with the engine). Every bundle names its tree. */
  vfsTree: VfsTreeRef;
}

const sha256Schema: Schema = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const nonNegInt = (max = 0xffffffff): Schema => ({ type: 'integer', minimum: 0, maximum: max });

const assetProps: Record<string, Schema> = {
  url: { type: 'string', format: 'same-origin-url' },
  size: nonNegInt(2 ** 32),
  sha256: sha256Schema,
  compression: { type: 'string', enum: ['identity', 'gzip', 'br'] },
  encodedSize: nonNegInt(2 ** 32),
};

const assetSchema: Schema = {
  type: 'object',
  required: ['url', 'size', 'sha256', 'compression'],
  additionalProperties: false,
  properties: assetProps,
};
const packSchema: Schema = {
  type: 'object',
  required: ['url', 'size', 'sha256', 'compression', 'format'],
  additionalProperties: false,
  properties: { ...assetProps, format: { type: 'string', enum: ['sspack1', 'ssseedp1'] } },
};

const vfsTreeSchema: Schema = {
  type: 'object',
  required: ['index', 'chunkPrefix', 'chunks'],
  additionalProperties: false,
  properties: {
    index: { ...assetSchema, properties: { ...assetProps, compression: { type: 'string', enum: ['identity'] } } },
    chunkPrefix: { type: 'string', format: 'same-origin-url', pattern: '/$', maxLength: 512 },
    chunks: nonNegInt(VFS_MAX_CHUNK_COUNT),
  },
};

const lazySchema: Schema = {
  type: 'object',
  required: ['name', 'path', 'url', 'size', 'sha256', 'compression'],
  additionalProperties: false,
  properties: {
    ...assetProps,
    name: { type: 'string', minLength: 1, maxLength: 100 },
    path: { type: 'string', format: 'relative-path', maxLength: 256 },
  },
};

export const MANIFEST_SCHEMA: Schema = {
  type: 'object',
  required: ['schema', 'bundle', 'engine', 'seedPack', 'dllPack', 'vfsTree'],
  additionalProperties: false,
  properties: {
    schema: { type: 'integer', const: MANIFEST_SCHEMA_VERSION },
    bundle: {
      type: 'object',
      required: ['name', 'version'],
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9._-]+$' },
        version: { type: 'string', minLength: 1, maxLength: 100 },
        created: { type: 'string', maxLength: 64 },
        description: { type: 'string', maxLength: 2000 },
      },
    },
    engine: {
      type: 'object',
      required: ['kind', 'wasm', 'args', 'env', 'options'],
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['signature-studio-v1'] },
        wasm: assetSchema,
        args: { type: 'array', items: { type: 'string', maxLength: 16384 }, maxItems: 256 },
        env: { type: 'object', additionalProperties: { type: 'string', maxLength: 8192 } },
        options: { type: 'object' },
      },
    },
    seedPack: packSchema,
    dllPack: packSchema,
    lazy: { type: 'array', maxItems: 1536, items: lazySchema },
    vfsTree: vfsTreeSchema,
  },
};

export const ENGINE_OPTIONS_SCHEMA: Schema = {
  type: 'object',
  required: ['root', 'hostFilesAbi'],
  additionalProperties: false,
  properties: {
    hostFilesAbi: {
      type: 'string',
      pattern: '^crucible-wasm-v[0-9]+$',
      maxLength: 32,
    },
    root: {
      type: 'string',
      pattern: '^/(?!\\.{1,2}(/|$))[A-Za-z0-9._-]+(/(?!\\.{1,2}(/|$))[A-Za-z0-9._-]+)*$',
      maxLength: 256,
    },
    hints: {
      type: 'object',
      required: ['firstPixelSeconds'],
      additionalProperties: false,
      properties: {
        firstPixelSeconds: { type: 'number', minimum: 0, maximum: 86400 },
        stopSeconds: { type: 'number', minimum: 0, maximum: 86400 },
        variant: { type: 'string', maxLength: 32 },
      },
    },
    stopNotes: {
      type: 'array',
      maxItems: 32,
      items: {
        type: 'object',
        required: ['contains', 'note'],
        additionalProperties: false,
        properties: {
          contains: { type: 'string', minLength: 1, maxLength: 512 },
          note: { type: 'string', minLength: 1, maxLength: 2000 },
        },
      },
    },
  },
};

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; errors: ValidationError[] };

export function validateManifest(input: unknown): ManifestResult {
  const errors = validate(MANIFEST_SCHEMA, input);
  if (errors.length === 0) {
    const m = input as Manifest;
    validate(ENGINE_OPTIONS_SCHEMA, m.engine.options, '/engine/options', errors);
    if (m.engine.args.length === 0)
      errors.push({ path: '/engine/args', message: 'must name the engine DLL (and the module list)' });
    else if (errors.length === 0) {
      const root = m.engine.options.root;
      if (!(m.engine.args[0] as string).startsWith(`${root}/`))
        errors.push({
          path: '/engine/args/0',
          message: `must be a path under the file root ${root}/ (the engine DLL)`,
        });
    }
    // a lazy file's path under the root is one file of the engine (Issue #1478: the names need not be unique, the Data files of the plugins share file names)
    const paths = new Set<string>();
    (m.lazy ?? []).forEach((l, i) => {
      if (paths.has(l.path)) errors.push({ path: `/lazy/${i}/path`, message: 'is listed twice' });
      paths.add(l.path);
    });
    if (!m.vfsTree.index.url.startsWith(m.vfsTree.chunkPrefix))
      errors.push({
        path: '/vfsTree/index/url',
        message: 'must lie under vfsTree.chunkPrefix (the chunks and the index are one directory)',
      });
  }
  return errors.length === 0 ? { ok: true, manifest: input as Manifest } : { ok: false, errors };
}

export function formatErrors(errors: readonly ValidationError[]): string {
  return errors.map((e) => `${e.path}: ${e.message}`).join('\n');
}
