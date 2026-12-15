import { describe, expect, it, vi } from 'vitest';
import { AssetStore } from '../../src/bundle/assetstore.ts';
import { checkPersistentStorage, type StorageGateEnv } from '../../src/engine/persist-check.ts';
import { detectRoot, FsError, roomLeft } from '../../src/files/opfs.ts';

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

describe('headless pre-boot persistent storage check (L-106 zero custom UI)', () => {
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

  it('calls persist() when not yet persisted and succeeds when granted', async () => {
    const persist = vi.fn(async () => true);
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => false,
          persist,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toEqual({ ok: true, status: 'granted', opfs: true, persisted: true, detail: null });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('continues best-effort with a warning when persist() returns false and OPFS works (first visit)', async () => {
    const persist = vi.fn(async () => false);
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => false,
          persist,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('best-effort');
    expect(r.opfs).toBe(true);
    expect(r.persisted).toBe(false);
    expect(r.detail).toEqual(expect.stringContaining('Persistent storage was not granted'));
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('continues best-effort when persist() throws and OPFS works', async () => {
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => false,
          persist: async () => {
            throw new Error('permission request failed');
          },
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toMatchObject({ ok: true, status: 'best-effort', opfs: true, persisted: false });
    expect(r.detail).not.toBeNull();
  });

  it('continues best-effort when persisted() throws and OPFS works, still asking for persistence', async () => {
    const persist = vi.fn(async () => false);
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => {
            throw new Error('permission query failed');
          },
          persist,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toMatchObject({ ok: true, status: 'best-effort', opfs: true, persisted: false });
    expect(r.detail).toEqual(expect.stringContaining('Persistent storage was not granted'));
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('stops with blocked and never asks for persistence when OPFS is blocked by the browser', async () => {
    const persist = vi.fn(async () => true);
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => {
            throw Object.assign(new Error('incognito'), { name: 'SecurityError' });
          },
          persisted: async () => false,
          persist,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toMatchObject({ ok: false, status: 'blocked', opfs: false, persisted: false });
    expect(persist).not.toHaveBeenCalled();
  });

  it('stops with failed and never asks for persistence when the OPFS read/write probe fails', async () => {
    const liar = {
      getFileHandle: async () => ({
        createWritable: async () => ({ write: async () => {}, close: async () => {} }),
        getFile: async () => ({ size: 0 }),
      }),
      removeEntry: async () => {},
    } as unknown as FileSystemDirectoryHandle;
    const persist = vi.fn(async () => true);
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => liar,
          persisted: async () => false,
          persist,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toMatchObject({ ok: false, status: 'failed', opfs: false, persisted: false });
    expect(persist).not.toHaveBeenCalled();
  });

  it('returns unsupported when navigator.storage.persist is absent', async () => {
    const r = await checkPersistentStorage({ env: { navigator: {} } });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('unsupported');
  });
});
