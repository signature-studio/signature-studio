export const INCOMPRESSIBLE_EXTS: Set<string>;
export const LAZY_TREE_MOUNT: string;
export const TREE_TOOL_OUTPUTS: Set<string>;
export const CHUNK_BYTES: number;

export interface LazyTreeStream {
  name: string;
  /** 0 = identity (the object is the bytes), 1 = brotli (the object is brotli-coded, served with Content-Encoding br) */
  coding: 0 | 1;
  chunkSize: number;
  /** logical bytes of the stream: the sum of the sizes of its files */
  logical: number;
  /** SHA-256 (lower-case hex) of the logical bytes of each chunk, in order */
  chunks: string[];
}

export interface PackedLazyTree {
  index: Buffer;
  indexFile: string;
  /** every chunk object written: its file and the SHA-256 its name is (of the logical bytes) */
  objects: { file: string; sha: string }[];
  streams: LazyTreeStream[];
  dirs: number;
  files: number;
  logicalBytes: number;
}

export function packLazyTree(options: {
  src: string;
  mount?: string;
  indexDir: string;
  chunkDir: (coding: 0 | 1) => string;
  quality?: number;
}): PackedLazyTree;
