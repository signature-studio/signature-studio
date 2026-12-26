import type { VfsStream } from '../src/engine/vfs-index.ts';

export const CHUNK_BYTES: number;
export const MAX_ENTRIES: number;
export const MAX_GUEST_UNITS: number;
export const BASE_FT: bigint;

export class PackError extends Error {}

export interface PackResult {
  dirs: number;
  files: number;
  streams: { name: string; coding: 0 | 1; chunks: number; logical: number }[];
  objects: number;
  indexBytes: number;
}

export function packLazyTree(opts: { src: string; mount: string; out: string }): PackResult;
export function verifyChunks(vfsDir: string, streams: readonly VfsStream[]): void;
