import { describe, expect, it, vi } from 'vitest';
import { AssetStore } from '../../src/bundle/assetstore.ts';
import { detectRoot, FsError, roomLeft } from '../../src/files/opfs.ts';
import {
  checkPersistentStorage,
  requirePersistentStorage,
  type StorageGateEnv,
  type StorageGateUi,
} from '../../src/files/storage-gate.ts';

function fakeWorkingDir(): FileSystemDirectoryHandle {
  const files = new Map<string, Uint8Array>();
  return {
    getFileHandle: async (name: string, opts?: { create?: boolean }) => {
      if (!files.has(name)) {
        if (!opts?.create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(name, new Uint8Array());
      }
      return {
        createWritable: async () => {
          let buf = new Uint8Array();
          return {
            write: async (chunk: Uint8Array) => {
              buf = new Uint8Array(chunk);
            },
            close: async () => {
              files.set(name, buf);
            },
            abort: async () => {},
          };
        },
        getFile: async () => {
          const data = files.get(name) ?? new Uint8Array();
          return { size: data.length };
        },
      };
    },
    removeEntry: async (name: string) => {
      files.delete(name);
    },
  } as unknown as FileSystemDirectoryHandle;
}

class FakeButton {
  hidden = false;
  disabled = false;
  textContent = '';
  private readonly handlers = new Set<() => void>();
  addEventListener(type: string, fn: () => void): void {
    if (type === 'click') this.handlers.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    if (type === 'click') this.handlers.delete(fn);
  }
  click(): void {
    for (const fn of this.handlers) fn();
  }
}

function fakeGateUi(): {
  ui: StorageGateUi;
  allowBtn: FakeButton;
  retryBtn: FakeButton;
  root: { hidden: boolean };
  statuses: string[];
} {
  const root = { hidden: true };
  const allowBtn = new FakeButton();
  const retryBtn = new FakeButton();
  const statuses: string[] = [];
  const ui: StorageGateUi = {
    root: root as unknown as HTMLElement,
    message: { textContent: '' } as HTMLElement,
    hint: { textContent: '' } as HTMLElement,
    detail: { textContent: '', hidden: true } as HTMLElement,
    allowBtn: allowBtn as unknown as HTMLButtonElement,
    retryBtn: retryBtn as unknown as HTMLButtonElement,
    onStatus: (r) => statuses.push(r.status),
  };
  return { ui, allowBtn, retryBtn, root, statuses };
}

describe('OPFS-only storage (no ramfs fallback)', () => {
  it('detectRoot throws unsupported, blocked, or failed instead of falling back to tab memory', async () => {
    await expect(detectRoot({})).rejects.toMatchObject({ code: 'unsupported' });
    await expect(
      detectRoot({
        storage: {
          getDirectory: async () => {
            throw Object.assign(new Error('incognito'), { name: 'SecurityError' });
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'blocked' });

    const liar = {
      getFileHandle: async () => ({
        createWritable: async () => ({ write: async () => {}, close: async () => {} }),
        getFile: async () => ({ size: 0 }),
      }),
      removeEntry: async () => {},
    } as unknown as FileSystemDirectoryHandle;
    await expect(detectRoot({ storage: { getDirectory: async () => liar } })).rejects.toBeInstanceOf(FsError);
  });

  it('detectRoot returns persistent: true when the OPFS probe succeeds', async () => {
    const dir = fakeWorkingDir();
    const res = await detectRoot({ storage: { getDirectory: async () => dir } });
    expect(res).toEqual({ root: dir, persistent: true });
  });

  it('roomLeft computes remaining OPFS quota and returns null when unknown', () => {
    expect(roomLeft({ usage: 24_000_000, quota: 200_000_000 })).toBe(176_000_000);
    expect(roomLeft({ usage: 500, quota: 100 })).toBe(0);
    expect(roomLeft({ usage: null, quota: 100 })).toBeNull();
    expect(roomLeft({ usage: 5, quota: null })).toBeNull();
  });

  it('AssetStore.open(null) throws instead of returning null', () => {
    expect(() => AssetStore.open(null)).toThrow('OPFS persistent storage is required');
  });
});

describe('pre-boot persistent storage gate', () => {
  it('passes immediately without calling persist() when already persisted', async () => {
    const persist = vi.fn(async () => false);
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => true,
          persist,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toEqual({ ok: true, status: 'granted', opfs: true, persisted: true, detail: null });
    expect(persist).not.toHaveBeenCalled();
  });

  it('blocks boot (denied) when persist() returns false on initial non-interactive check', async () => {
    const requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => false,
          persist: async () => false,
        },
      },
      notification: { permission: 'default', requestPermission },
    };
    const r = await checkPersistentStorage({ interactive: false, env });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('denied');
    expect(r.opfs).toBe(true);
    expect(r.persisted).toBe(false);
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('requests notification permission and retries persist() on interactive user click', async () => {
    let notifGranted = false;
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => notifGranted,
          persist: async () => notifGranted,
        },
      },
      notification: {
        permission: 'default',
        requestPermission: async () => {
          notifGranted = true;
          return 'granted';
        },
      },
    };
    const r = await checkPersistentStorage({ interactive: true, env });
    expect(r).toEqual({ ok: true, status: 'granted', opfs: true, persisted: true, detail: null });
  });

  it('requirePersistentStorage stays blocked until user clicks Allow and permission is granted', async () => {
    let granted = false;
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => granted,
          persist: async () => granted,
        },
      },
      notification: {
        permission: 'default',
        requestPermission: async () => {
          granted = true;
          return 'granted';
        },
      },
    };
    const { ui, allowBtn, root, statuses } = fakeGateUi();
    let resolved = false;
    const p = requirePersistentStorage(ui, env).then((res) => {
      resolved = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);
    expect(root.hidden).toBe(false);
    expect(statuses).toEqual(['denied']);
    allowBtn.click();
    const res = await p;
    expect(res.ok).toBe(true);
    expect(root.hidden).toBe(true);
    expect(statuses).toEqual(['denied', 'granted']);
  });
});
