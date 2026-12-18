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
  try {
    await detectRoot(nav);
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
    try {
      persisted = await storage.persist();
    } catch {
      persisted = false;
    }
  }
  if (!persisted) {
    return {
      ok: true,
      status: 'best-effort',
      opfs: true,
      persisted: false,
      detail:
        'Persistent storage permission was not granted by the browser: Signature Studio starts without it, and the browser may clear its OPFS files under storage pressure.',
    };
  }
  return { ok: true, status: 'granted', opfs: true, persisted: true, detail: null };
}
