import type { StoredFile } from './loader.ts';
import { hashStoredBlob } from './sha256.ts';

export type HashRequest = { id: number; file: StoredFile };
export type HashReply = { id: number; hash: string | null };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<HashRequest>) => void) | null;
  postMessage(reply: HashReply): void;
};

scope.onmessage = ({ data: { id, file } }) => {
  void hashStoredBlob(file).then((hash) => scope.postMessage({ id, hash }));
};
