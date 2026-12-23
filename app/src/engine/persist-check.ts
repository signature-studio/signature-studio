// Headless pre-boot persistent OPFS verification (L-106: zero custom UI / zero modal).
// Verifies real OPFS read/write access before any engine download or Worker spawn, and asks for persistent storage.
// There is no ramfs / in-memory fallback: if OPFS is unavailable, boot halts via #error with 0 engine fetches.
// WEB-03: when OPFS works but the browser refuses persistence, boot goes on as 'best-effort' (not persisted; the browser may clear the files under storage pressure).
import { detectRoot, FsError, type OpfsNavigator } from '../files/opfs.ts';

export type StorageGateStatus = 'granted' | 'best-effort' | 'unsupported' | 'blocked' | 'failed';

export interface StorageGateResult {
  ok: boolean;
  status: StorageGateStatus;
  opfs: boolean;
  persisted: boolean;
  detail: string | null;
  /** the storage check's probe file that could not be removed (the storage works: the start goes on, and the page's log says which file stays) */
  leftover?: string;
}

export interface StorageGateNavigator extends OpfsNavigator {
  storage?: {
    getDirectory?: () => Promise<FileSystemDirectoryHandle>;
    persisted?: () => Promise<boolean>;
    persist?: () => Promise<boolean>;
  };
}

export interface StorageGateEnv {
  navigator?: StorageGateNavigator;
}

function defaultEnv(): StorageGateEnv {
  return {
    navigator: typeof navigator !== 'undefined' ? (navigator as unknown as StorageGateNavigator) : undefined,
  };
}

/** How long the start waits for the browser's answer to persist(). Firefox asks the person, and the question can stay open for ever (measured with headless Firefox 162 in a fresh profile: no answer within 40 s, the start waited there), so the start does not wait for it longer. */
export const PERSIST_ANSWER_MS = 3000;

/** the answer of `p` within `ms`, or null when there is none in time (a rejection is passed on) */
function answerWithin<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Headless OPFS + persistent storage check (zero DOM/UI). */
export async function checkPersistentStorage(opts: { env?: StorageGateEnv } = {}): Promise<StorageGateResult> {
  const env = opts.env ?? defaultEnv();
  const nav = env.navigator ?? {};
  const storage = nav.storage;
  if (!storage?.getDirectory || !storage.persisted || !storage.persist) {
    return {
      ok: false,
      status: 'unsupported',
      opfs: false,
      persisted: false,
      detail: 'This browser does not support OPFS and Persistent Storage (navigator.storage.persist).',
    };
  }
  let leftover: { leftover?: string };
  try {
    const root = await detectRoot(nav);
    leftover = root.leftover === undefined ? {} : { leftover: root.leftover };
  } catch (e) {
    if (e instanceof FsError && (e.code === 'unsupported' || e.code === 'blocked' || e.code === 'failed')) {
      return {
        ok: false,
        status: e.code,
        opfs: false,
        persisted: false,
        detail: e.message,
      };
    }
    return {
      ok: false,
      status: 'failed',
      opfs: false,
      persisted: false,
      detail: String((e as Error)?.message ?? e),
    };
  }
  let persisted = false;
  try {
    persisted = await storage.persisted();
  } catch (e) {
    return {
      ok: false,
      status: 'failed',
      opfs: true,
      persisted: false,
      detail: `navigator.storage.persisted() failed: ${String((e as Error)?.message ?? e)}`,
    };
  }
  if (!persisted) {
    let answer: boolean | null;
    try {
      answer = await answerWithin(storage.persist(), PERSIST_ANSWER_MS);
    } catch {
      answer = false;
    }
    if (answer === null)
      return {
        ok: true,
        status: 'best-effort',
        opfs: true,
        persisted: false,
        ...leftover,
        detail: `The browser has not answered the request for persistent storage within ${PERSIST_ANSWER_MS / 1000} s (it asks the person): Signature Studio starts without it, and the browser may clear its OPFS files under storage pressure.`,
      };
    persisted = answer;
  }
  if (!persisted) {
    return {
      ok: true,
      status: 'best-effort',
      opfs: true,
      persisted: false,
      ...leftover,
      detail:
        'Persistent storage permission was not granted by the browser: Signature Studio starts without it, and the browser may clear its OPFS files under storage pressure.',
    };
  }
  return { ok: true, status: 'granted', opfs: true, persisted: true, detail: null, ...leftover };
}
