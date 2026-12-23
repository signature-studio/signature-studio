import { describe, expect, it, vi } from 'vitest';
import { AssetStore } from '../../src/bundle/assetstore.ts';
import { checkPersistentStorage, PERSIST_ANSWER_MS, type StorageGateEnv } from '../../src/engine/persist-check.ts';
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

  it('a probe the check could not remove is reported on the result, and the start goes on (WEB-07)', async () => {
    const dir = fakeWorkingDir();
    vi.spyOn(dir, 'removeEntry').mockRejectedValue(
      Object.assign(new Error('locked'), { name: 'NoModificationAllowedError' }),
    );
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => dir,
          persisted: async () => true,
          persist: async () => true,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toMatchObject({ ok: true, status: 'granted', persisted: true });
    expect(r.leftover).toContain('.ss-probe-');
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

  it('starts best-effort when persist() is refused and OPFS works (WEB-03)', async () => {
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => false,
          persist: async () => false,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('best-effort');
    expect(r.opfs).toBe(true);
    expect(r.persisted).toBe(false);
    expect(r.detail).toContain('may clear its OPFS files');
  });

  it('does not wait for a persist() answer that never comes (Firefox asks the person): starts best-effort after PERSIST_ANSWER_MS', async () => {
    vi.useFakeTimers();
    try {
      const env: StorageGateEnv = {
        navigator: {
          storage: {
            getDirectory: async () => fakeWorkingDir(),
            persisted: async () => false,
            persist: () => new Promise<boolean>(() => undefined),
          },
        },
      };
      const gate = checkPersistentStorage({ env });
      await vi.advanceTimersByTimeAsync(PERSIST_ANSWER_MS);
      const r = await gate;
      expect(r).toMatchObject({ ok: true, status: 'best-effort', opfs: true, persisted: false });
      expect(r.detail).toContain(`within ${PERSIST_ANSWER_MS / 1000} s`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts best-effort when persist() throws, as a refusal (WEB-03)', async () => {
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => fakeWorkingDir(),
          persisted: async () => false,
          persist: async () => {
            throw new Error('not allowed here');
          },
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toMatchObject({ ok: true, status: 'best-effort', opfs: true, persisted: false });
  });

  it('OPFS the browser blocks still stops the start, even when persistence is refused (no ramfs fallback)', async () => {
    const env: StorageGateEnv = {
      navigator: {
        storage: {
          getDirectory: async () => {
            throw Object.assign(new Error('incognito'), { name: 'SecurityError' });
          },
          persisted: async () => false,
          persist: async () => false,
        },
      },
    };
    const r = await checkPersistentStorage({ env });
    expect(r).toMatchObject({ ok: false, status: 'blocked', opfs: false, persisted: false });
  });

  it('returns unsupported when navigator.storage.persist is absent', async () => {
    const r = await checkPersistentStorage({ env: { navigator: {} } });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('unsupported');
  });
});
