// Issue #1314 (PROVISIONAL): the downloads that start when the engine has started (manifest.lazy), one after another in the order the start gives (lazy-start.ts). Each file is fetched and verified the way the
// start-up assets are (loader.ts fetchAssetToStore: the size and the SHA-256 from the manifest), written into the stored copy in OPFS as it arrives, and only then is its state set (engine/lazy-file.ts).
// A file that fails does not stop the others: its state is set to failed (a read of it then fails by name) and the failure is returned for the page to show.
// Issue #2160: when the browser's storage quota is full, a background download stops there (the rest are not fetched; each file stays WAITING, so the engine's read asks for it again).
// An on-demand download (the engine reads the file) keeps the verified bytes in memory instead (`LazyDelivery`). A transfer that broke is retried, background or on demand (a read that joins a background download is not failed by one broken transfer), and a file is never READY before its bytes are in place.

import { fetchAsset, fetchAssetToStore, LoadError, type LazyLoadOptions } from './loader.ts';
import type { LazyRef } from './manifest.ts';
import { type LazyFail, LazyFileFeed } from '../engine/lazy-file.ts';

export interface LazyDownload {
  ref: LazyRef;
  feed: LazyFileFeed;
}
export interface LazyResult {
  name: string;
  ok: boolean;
  /** the LoadError's text, or the reason; null when ok */ message: string | null;
  /** the stored copy could not be written because the storage quota is full: the download stopped and the file is not failed (it stays WAITING) */
  quota?: true;
}

/** on demand only: how the bytes of a file whose stored copy cannot be written reach the engine. `memory` resolves once the byte server holds them (the file is then set READY) */
export interface LazyDelivery {
  memory(path: string, bytes: Uint8Array): Promise<void>;
}

/** retries of a transfer that broke (a network error or an HTTP 5xx), background or on demand, before the download fails */
const LAZY_RETRIES = 2;

/** the reason a failed download is recorded with (LazyFail): the code the engine's error names */
export function lazyFailOf(e: unknown): LazyFail {
  if (e instanceof LoadError) {
    if (e.stage === 'verify') return { code: 'verify' };
    if (e.storeFail === 'quota') return { code: 'quota' };
    if (e.storeFail !== null) return { code: 'store' };
    const http = /HTTP (\d{3})/.exec(e.message);
    if (http) return { code: 'http', status: Number(http[1]) };
    if (/another page/.test(e.message)) return { code: 'busy' };
    if (e.stage === 'fetch') return { code: 'network' };
  }
  return { code: 'other' };
}

/** a transfer that may succeed when it is tried again: it broke, or the server failed (not a 4xx, not a refusal of the origin, not a verify) */
const transient = (e: unknown): boolean =>
  e instanceof LoadError &&
  e.stage === 'fetch' &&
  e.storeFail === null &&
  !/HTTP 4\d\d|another origin|another page/.test(e.message);

export async function downloadOneLazy(
  item: LazyDownload,
  opts: LazyLoadOptions,
  onResult?: (r: LazyResult) => void,
  delivery?: LazyDelivery,
): Promise<LazyResult> {
  const { ref, feed } = item;
  const name = ref.name;
  const path = ref.path;
  // on demand, once the storage quota refuses the stored copy, the verified bytes are fetched again and kept in memory for the rest of this download
  let inMemory = false;
  let retries = 0;
  let r: LazyResult | null = null;
  while (r === null) {
    try {
      if (inMemory && delivery) {
        const bytes = await fetchAsset(ref, path, { baseUrl: opts.baseUrl, fetchImpl: opts.fetchImpl });
        await delivery.memory(path, bytes);
      } else {
        await fetchAssetToStore(ref, path, opts); // the label is the path (the names of the Data files repeat, Issue #1478)
      }
      feed.ready();
      r = { name, ok: true, message: null };
    } catch (e) {
      const message = e instanceof LoadError ? e.describe().what : String((e as Error)?.message ?? e);
      const why = lazyFailOf(e);
      if (why.code === 'quota' && !delivery) {
        // a background download: the rest would be written into the full storage as well, so the download stops here and the file stays WAITING
        r = { name, ok: false, message, quota: true };
      } else if (why.code === 'quota' && !inMemory) {
        inMemory = true;
      } else if (transient(e) && retries < LAZY_RETRIES) {
        retries++;
        await new Promise((res) => setTimeout(res, 200 * retries));
      } else {
        feed.fail(why);
        r = { name, ok: false, message };
      }
    }
  }
  onResult?.(r);
  return r;
}

export async function downloadLazy(
  items: readonly LazyDownload[],
  opts: LazyLoadOptions,
  onResult?: (r: LazyResult) => void,
  existing?: Map<string, Promise<LazyResult>>,
  waitForTurn?: (item: LazyDownload) => Promise<void> | undefined,
): Promise<LazyResult[]> {
  const out: LazyResult[] = [];
  for (const item of items) {
    const path = item.ref.path;
    // Do not reserve an in-flight slot while pacing: an engine read can start
    // immediately, and we join that download once the background turn comes.
    if (!existing?.has(path)) {
      const turn = waitForTurn?.(item);
      if (turn) await turn;
    }
    const prev = existing?.get(path);
    const r = prev ? await prev : await startOne(item, path);
    out.push(r);
    // the quota is full for the whole storage: the rest of the background downloads stop here
    if (r.quota) break;
  }
  return out;

  // a failed download is not kept in `existing`: a later read of the file starts it again
  async function startOne(it: LazyDownload, p: string): Promise<LazyResult> {
    const pending = downloadOneLazy(it, opts, onResult);
    existing?.set(p, pending);
    const res = await pending;
    if (!res.ok) existing?.delete(p);
    return res;
  }
}
