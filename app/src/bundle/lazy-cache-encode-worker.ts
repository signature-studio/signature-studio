import { encodeLazyBlock } from './lazy-cache-format.ts';

export type EncodeRequest = { id: number; block: ArrayBuffer };
export type EncodeReply = { id: number; bytes: ArrayBuffer };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<EncodeRequest>) => void) | null;
  postMessage(reply: EncodeReply, transfer: Transferable[]): void;
};

scope.onmessage = ({ data: { id, block } }) => {
  const bytes = encodeLazyBlock(new Uint8Array(block)).slice();
  scope.postMessage({ id, bytes: bytes.buffer }, [bytes.buffer]);
};
