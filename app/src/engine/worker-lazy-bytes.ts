// Issue #1815: the byte server of the lazy files, on a Worker of its own (not on the page's main thread). The page starts it once (main.ts) with one message: the shared state and byte block
// (lazy-file.ts) and the entries of the stored copies. It holds the READY copies open through sync access handles (lazy-byte-store.ts) and answers the engine threads' reads from them, for the life of the page.

import { LazyByteServer, type LazyShared } from './lazy-file.ts';
import { lazyStoredOpener, type LazyEntry, type LazyEntryDir } from './lazy-byte-store.ts';
import { STORE_PATH } from '../bundle/assetstore.ts';

export interface LazyByteStart {
  type: 'start';
  shared: LazyShared;
  entries: LazyEntry[];
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<LazyByteStart>) => void) | null;
};
scope.onmessage = (e) => {
  const m = e.data;
  if (m.type !== 'start') return;
  new LazyByteServer(m.shared, lazyStoredOpener(assetsDir, m.entries, new Int32Array(m.shared.states))).start();
};

// resolved at each open, not once at start: the page makes the directory with its first write, which may come after this server has started. A failure is not kept.
async function assetsDir(): Promise<LazyEntryDir> {
  let d = (await navigator.storage.getDirectory()) as unknown as { getDirectoryHandle(name: string): Promise<unknown> };
  for (const s of STORE_PATH) d = (await d.getDirectoryHandle(s)) as typeof d;
  return d as unknown as LazyEntryDir;
}
