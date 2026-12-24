import type { StoredFile } from './loader.ts';
import { hashStoredBlob } from './sha256.ts';
import { hashLazyCacheBlob } from './lazy-cache-format.ts';

export type HashRequest = { id: number; file: StoredFile; decodedSize: number | undefined };
export type HashReply = { id: number; hash: string | null };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<HashRequest>) => void) | null;
  postMessage(reply: HashReply): void;
};

scope.onmessage = ({ data: { id, file, decodedSize } }) => {
  const hashed = decodedSize === undefined ? hashStoredBlob(file) : hashLazyCacheBlob(file as Blob, decodedSize);
  void hashed.then((hash) => scope.postMessage({ id, hash }));
};
