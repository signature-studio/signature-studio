import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  asksBeforeLeaving,
  SESSION_LOCK_NAME,
  stateAfterFirstPixel,
  takeSessionLock,
} from '../../src/engine/start-state.ts';

/** the Web Locks of one browser: a name is held by one page at a time; a request that asks not to wait gets null when it is held */
function browserLocks(): LockManager {
  const held = new Set<string>();
  const request = (name: string, _options: LockOptions, callback: (lock: Lock | null) => unknown): Promise<unknown> => {
    if (held.has(name)) return Promise.resolve(callback(null));
    held.add(name);
    return Promise.resolve(callback({ name, mode: 'exclusive' } as Lock));
  };
  return { request } as unknown as LockManager;
}

describe('stateAfterFirstPixel', () => {
  it('the first pixel before the first idle: the page is running', () => {
    expect(stateAfterFirstPixel('running')).toBe('running');
    expect(stateAfterFirstPixel('loaded')).toBe('running');
  });
  it('the first pixel after the first idle does not take the page back from engine-idle', () => {
    expect(stateAfterFirstPixel('engine-idle')).toBe('engine-idle');
  });
  it('an ended or failed engine stays ended or failed', () => {
    expect(stateAfterFirstPixel('exited')).toBe('exited');
    expect(stateAfterFirstPixel('error')).toBe('error');
  });
});

describe('session lock (WEB-06)', () => {
  it('the first tab takes the session lock by its name, without waiting', async () => {
    const asked: { name: string; ifAvailable: boolean | undefined }[] = [];
    const locks = {
      request: (name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) => {
        asked.push({ name, ifAvailable: options.ifAvailable });
        return Promise.resolve(callback({} as Lock));
      },
    } as unknown as LockManager;
    await expect(takeSessionLock(locks)).resolves.toBe(true);
    expect(asked).toEqual([{ name: SESSION_LOCK_NAME, ifAvailable: true }]);
  });

  it('a second tab is refused at once while the first one holds the lock', async () => {
    const locks = browserLocks();
    await expect(takeSessionLock(locks)).resolves.toBe(true);
    await expect(takeSessionLock(locks)).resolves.toBe(false);
  });

  it('a request the browser fails rejects, so that the start stops with its message', async () => {
    const locks = { request: () => Promise.reject(new Error('the lock manager is off')) } as unknown as LockManager;
    await expect(takeSessionLock(locks)).rejects.toThrow('the lock manager is off');
  });
});

describe('boot takes the session lock before the storage and the engine (WEB-06)', () => {
  const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
  const boot = main.slice(main.indexOf('async function boot()'), main.indexOf('\nvoid boot();'));
  const lock = boot.indexOf('takeSessionLock(navigator.locks)');

  it('a tab that does not get the lock returns before the storage, the downloads and the engine start', () => {
    expect(boot).toContain('if (!(await takeSessionLock(navigator.locks)))');
    const refused = boot.indexOf('return;', lock);
    expect(refused).toBeGreaterThan(lock);
    const starts = ['checkPersistentStorage()', 'AssetStore.open()', 'fetchManifest(', 'new Worker(', 'client.init('];
    for (const start of starts) expect(boot.indexOf(start)).toBeGreaterThan(refused);
  });

  it('the refusal says how to start once the other tab is closed (no takeover: boot runs once per page)', () => {
    const refused = boot.indexOf('return;', lock);
    expect(boot.slice(lock, refused)).toContain('close it and reload this one');
  });

  it('the refusal is shown in the error note only: it is not reported as a failure, and sends no end beacon (L-129)', () => {
    const refused = boot.indexOf('return;', lock);
    expect(boot.slice(lock, refused)).toContain('showStopNote(');
    expect(boot.slice(lock, refused)).not.toMatch(/showError\(|\.report\(|beacons\.end\(/);
  });
});

describe('leaving the page asks first (WEB-05)', () => {
  it('asks when the engine runs and the person has pressed in it', () => {
    expect(asksBeforeLeaving({ running: true, edited: true, ending: false })).toBe(true);
  });

  it('does not ask while the person has pressed nothing in the engine', () => {
    expect(asksBeforeLeaving({ running: true, edited: false, ending: false })).toBe(false);
  });

  it('does not ask once the engine has ended, or when it never ran', () => {
    expect(asksBeforeLeaving({ running: false, edited: true, ending: false })).toBe(false);
  });

  it('is lifted by the page stopping the engine itself (stop, exitRequest), so that its reload is not held back', () => {
    expect(asksBeforeLeaving({ running: true, edited: true, ending: true })).toBe(false);
  });
});
