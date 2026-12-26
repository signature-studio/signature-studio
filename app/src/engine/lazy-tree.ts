// Decision 0314 (PROVISIONAL): puts the streams of a lazy install tree among the host files of the engine. The engine's seed list has a row `<mount>\<TAB>@lazy:vfs/index.bin<TAB><SHA-256 of the index>` (lift/harness/vfs_lazy.h): at
// start-up the C side reads `<seed root>/vfs/index.bin` (the seed pack's copy, mounted by hostfiles.ts mountPack) and registers the streams `<seed root>/vfs/<stream name>` as the files it reads the lazy bytes from, with pread, at any time.

import type { HostFiles } from './hostfiles.ts';
import { ChunkCache, ChunkedSource } from './chunked-source.ts';
import type { ChunkClient, ChunkIoShared } from './chunk-io.ts';
import { parseIndex, type VfsIndex } from './vfs-index.ts';

export interface MountedLazyTree {
  index: VfsIndex;
  cache: ChunkCache;
  /** the host file names that were added: one per stream */
  paths: string[];
}

/** what an engine thread needs to mount the tree: the seed root (vfsSeedRoot), the index's bytes, and the shared block of the channel to the I/O Worker (chunk-io.ts). The engine Worker hands it to its OS pthreads (xmod.ts) */
export interface LazyTreeSync {
  root: string;
  index: Uint8Array;
  shared: ChunkIoShared;
}

/** the seed root of the engine (SS_VFS_SEED_ROOT, lift/harness/vfs_seed.h): the directory the seed list's relative host names are under. It is not the file root (options.root): the seed pack is mounted under the file root, at `<root>/seed/`. */
export function vfsSeedRoot(env: Readonly<Record<string, string>>): string {
  const root = env.SS_VFS_SEED_ROOT;
  if (!root || !root.startsWith('/'))
    throw new Error(
      'the engine environment must name SS_VFS_SEED_ROOT as an absolute directory (the lazy install tree lies under it)',
    );
  return root;
}

/**
 * `root` is the engine's seed root (vfsSeedRoot): the streams go to `<root>/vfs/<name>`, where the C side opens them. The index is not added here: the seed pack holds it at `<root>/vfs/index.bin`
 * (the C side reads it at start-up), and a second file of that name is refused by HostFiles.add.
 * `cacheBytes` is the budget of decoded chunks the page holds (the chunks of a file being read, and what was read lately).
 */
export function mountLazyTree(
  files: HostFiles,
  root: string,
  indexBytes: Uint8Array,
  client: ChunkClient,
  cacheBytes = 64 * 1024 * 1024,
): MountedLazyTree {
  const index = parseIndex(indexBytes);
  const cache = new ChunkCache(cacheBytes);
  const dir = `${root.replace(/\/+$/, '')}/vfs`;
  const paths: string[] = [];
  index.streams.forEach((s, i) => {
    const p = `${dir}/${s.name}`;
    files.addPersistent(p, new ChunkedSource(s, i, client, cache));
    paths.push(p);
  });
  return { index, cache, paths };
}
