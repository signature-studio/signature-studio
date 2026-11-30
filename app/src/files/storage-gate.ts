// Pre-boot persistent OPFS storage gate: verifies real OPFS read/write access and persistent storage permission before any engine asset download or Worker spawn.
// There is no ramfs / in-memory fallback: if persistent storage is not granted, the engine does not start until the user grants it and retries.
import { detectRoot, FsError, resetStorageRoot, type OpfsNavigator } from './opfs.ts';

export type StorageGateStatus = 'granted' | 'denied' | 'unsupported' | 'blocked' | 'failed';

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

export interface StorageGateNotification {
  readonly permission?: NotificationPermission;
  requestPermission?: () => Promise<NotificationPermission>;
}

export interface StorageGateEnv {
  navigator?: StorageGateNavigator;
  notification?: StorageGateNotification | null;
}

function defaultEnv(): StorageGateEnv {
  return {
    navigator: typeof navigator !== 'undefined' ? (navigator as unknown as StorageGateNavigator) : undefined,
    notification:
      typeof Notification !== 'undefined' ? (Notification as unknown as StorageGateNotification) : undefined,
  };
}

/** Probe OPFS read/write and persistent storage status. When `interactive` is true (called from a user click), also tries Notification.requestPermission() on Chromium if storage.persist() initially returned false. */
export async function checkPersistentStorage(
  opts: { interactive?: boolean; env?: StorageGateEnv } = {},
): Promise<StorageGateResult> {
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
  if (!persisted && opts.interactive) {
    const notif = env.notification;
    if (notif?.requestPermission && notif.permission === 'default') {
      try {
        await notif.requestPermission();
      } catch {
        /* browser refused or dismissed notification prompt */
      }
      try {
        persisted = (await storage.persisted()) || (await storage.persist());
      } catch {
        persisted = false;
      }
    }
  }
  if (!persisted) {
    return {
      ok: false,
      status: 'denied',
      opfs: true,
      persisted: false,
      detail:
        'Persistent storage permission was not granted by the browser. Allow persistent storage (or notifications / bookmark / install this app in Chromium) and try again.',
    };
  }
  return { ok: true, status: 'granted', opfs: true, persisted: true, detail: null };
}

export interface StorageGateUi {
  root: HTMLElement;
  message: HTMLElement;
  hint: HTMLElement;
  detail: HTMLElement;
  allowBtn: HTMLButtonElement;
  retryBtn: HTMLButtonElement;
  onStatus?: (result: StorageGateResult) => void;
}

function renderGate(ui: StorageGateUi, r: StorageGateResult): void {
  if (r.status === 'denied') {
    ui.message.textContent =
      'FL Studio web の起動には、ブラウザの永続ストレージ（Persistent Storage）の許可が必要です。';
    ui.hint.textContent =
      'プロジェクト・設定・キャッシュを安全に保存するため、一時メモリ（ramfs）での起動は行いません。「永続ストレージを許可して起動」を押すか、Chrome の場合は通知許可・ブックマーク登録・PWA インストール後に「再確認」を押してください。';
    ui.allowBtn.hidden = false;
  } else if (r.status === 'blocked') {
    ui.message.textContent = 'ブラウザのファイルストレージ（OPFS）がブロックされているため起動できません。';
    ui.hint.textContent =
      'シークレット/プライベートウィンドウを閉じて通常ウィンドウで開くか、このサイトのサイトデータ・ストレージ許可を有効にしてから「再確認」を押してください。';
    ui.allowBtn.hidden = true;
  } else if (r.status === 'unsupported') {
    ui.message.textContent = 'このブラウザは OPFS / 永続ストレージに対応していないため起動できません。';
    ui.hint.textContent = '最新の Chrome / Chromium 系ブラウザまたは Firefox で開いてください。';
    ui.allowBtn.hidden = true;
  } else {
    ui.message.textContent = 'ブラウザの永続ストレージの確認に失敗したため起動できません。';
    ui.hint.textContent = 'ディスク空き容量やブラウザのサイトデータ設定を確認してから「再確認」を押してください。';
    ui.allowBtn.hidden = false;
  }
  ui.detail.textContent = r.detail ?? '';
  ui.detail.hidden = !r.detail;
}

/** Blocking pre-boot gate: resolves ONLY once OPFS probe + persistent storage permission succeed. */
export async function requirePersistentStorage(ui: StorageGateUi, env?: StorageGateEnv): Promise<StorageGateResult> {
  const initial = await checkPersistentStorage({ interactive: false, env });
  ui.onStatus?.(initial);
  if (initial.ok) {
    ui.root.hidden = true;
    return initial;
  }
  renderGate(ui, initial);
  ui.root.hidden = false;
  return new Promise<StorageGateResult>((resolve) => {
    let busy = false;
    const run = async (interactive: boolean): Promise<void> => {
      if (busy) return;
      busy = true;
      ui.allowBtn.disabled = true;
      ui.retryBtn.disabled = true;
      try {
        resetStorageRoot();
        const next = await checkPersistentStorage({ interactive, env });
        ui.onStatus?.(next);
        if (next.ok) {
          ui.root.hidden = true;
          ui.allowBtn.removeEventListener('click', onAllow);
          ui.retryBtn.removeEventListener('click', onRetry);
          resolve(next);
          return;
        }
        renderGate(ui, next);
      } finally {
        busy = false;
        ui.allowBtn.disabled = false;
        ui.retryBtn.disabled = false;
      }
    };
    const onAllow = (): void => {
      void run(true);
    };
    const onRetry = (): void => {
      void run(false);
    };
    ui.allowBtn.addEventListener('click', onAllow);
    ui.retryBtn.addEventListener('click', onRetry);
  });
}
