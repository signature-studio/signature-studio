import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  asksBeforeLeaving,
  isProjectSave,
  leaveGuard,
  markFirstIdle,
  markStart,
  ProjectEdits,
  projectWritten,
  SESSION_LOCK_NAME,
  stateAfterFirstPixel,
  startWatchState,
  takeSessionLock,
  type StartRecord,
} from '../../src/engine/start-state.ts';
import { Timeline } from '../../src/ui/phases.ts';

/** the Web Locks of one browser: a name is held by one page at a time; a request for a held name waits in line, and is granted when the holder's callback has settled (the holder lets go) */
function browserLocks(): LockManager {
  const lines = new Map<string, Promise<unknown>>();
  const request = (name: string, ...args: unknown[]): Promise<unknown> => {
    const callback = args[args.length - 1] as (lock: Lock) => unknown;
    const granted = (lines.get(name) ?? Promise.resolve()).then(() => callback({ name, mode: 'exclusive' } as Lock));
    const done = granted.catch(() => undefined);
    lines.set(name, done);
    return granted;
  };
  return { request } as unknown as LockManager;
}

/** lets the promises that are ready run: a timer fires after them */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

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

describe('startWatchState: what the stall watch reads of the start (Issue #3334)', () => {
  const page = () => {
    const start: StartRecord = { visibilityWait: false, timeline: new Timeline() };
    const watch = startWatchState(start, { failed: () => false, ended: () => false });
    return { start, watch };
  };
  it('reachedIdle is the first idle marked on the timeline, and nothing before it', () => {
    const { start, watch } = page();
    expect(watch.reachedIdle()).toBe(false);
    markStart(start, 'engine_start', 9_000);
    expect(watch.reachedIdle()).toBe(false);
    expect(markFirstIdle(start, 9_500).idle).toBe(9_500);
    expect(watch.reachedIdle()).toBe(true);
  });
  it('reports the current stage, including only the actual visibility wait', () => {
    const { start, watch } = page();
    expect(watch.stage()).toBe('session-lock');
    markStart(start, 'session_lock_granted', 1);
    expect(watch.stage()).toBe('persistent-storage');
    markStart(start, 'storage_ready', 2);
    expect(watch.stage()).toBe('manifest');
    markStart(start, 'manifest_loaded', 3);
    markStart(start, 'download_done', 4); // a progress notification can precede unpacking
    expect(watch.stage()).toBe('startup-assets');
    markStart(start, 'startup_assets_ready', 5);
    expect(watch.stage()).toBe('refresh-rate');
    start.visibilityWait = true;
    expect(watch.stage()).toBe('page-visibility');
    start.visibilityWait = false;
    expect(watch.stage()).toBe('refresh-rate');
    markStart(start, 'refresh_rate_ready', 6);
    expect(watch.stage()).toBe('worker-init');
    markStart(start, 'engine_start', 7);
    expect(watch.stage()).toBe('engine-entry');
    markStart(start, 'main_start', 8);
    expect(watch.stage()).toBe('engine-first-idle');
  });
  it('failed and ended are the page state as passed in', () => {
    const watch = startWatchState(
      { visibilityWait: false, timeline: new Timeline() },
      { failed: () => true, ended: () => false },
    );
    expect(watch.failed()).toBe(true);
    expect(watch.ended()).toBe(false);
  });
});

describe('session lock (WEB-06)', () => {
  it('the session lock is asked for by its name, with no options: the request waits for it', async () => {
    const requests: unknown[][] = [];
    const locks = {
      request: (...args: unknown[]) => {
        requests.push(args);
        const callback = args[args.length - 1] as (lock: Lock) => unknown;
        return Promise.resolve(callback({} as Lock));
      },
    } as unknown as LockManager;
    await takeSessionLock(locks);
    expect(requests).toEqual([[SESSION_LOCK_NAME, expect.any(Function)]]);
  });

  it('the first tab holds the lock once the request is granted', async () => {
    const locks = browserLocks();
    await expect(takeSessionLock(locks)).resolves.toBeUndefined();
  });

  it('a second tab waits while the first one holds the lock, and goes on once the first one lets it go', async () => {
    const locks = browserLocks();
    let letGo!: () => void;
    const firstTab = locks.request(
      SESSION_LOCK_NAME,
      () =>
        new Promise<void>((resolve) => {
          letGo = resolve;
        }),
    );
    let started = false;
    const secondTab = takeSessionLock(locks).then(() => {
      started = true;
    });
    await settle();
    expect(started).toBe(false);
    letGo();
    await secondTab;
    expect(started).toBe(true);
    await firstTab;
  });

  it('a request the browser fails rejects, so that the start stops with its message', async () => {
    const locks = { request: () => Promise.reject(new Error('the lock manager is off')) } as unknown as LockManager;
    await expect(takeSessionLock(locks)).rejects.toThrow('the lock manager is off');
  });
});

describe('boot takes the session lock before the storage and the engine, and waits for it (WEB-06)', () => {
  const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
  const boot = main.slice(main.indexOf('async function boot()'), main.indexOf('\nvoid boot();'));
  const lock = boot.indexOf('takeSessionLock(navigator.locks)');

  it('a tab waits for the session lock before the storage, the downloads and the engine start', () => {
    expect(boot).toContain('await takeSessionLock(navigator.locks);');
    const starts = ['checkPersistentStorage()', 'AssetStore.open()', 'fetchManifest(', 'new Worker(', 'client.init('];
    for (const start of starts) expect(boot.indexOf(start)).toBeGreaterThan(lock);
  });

  it('a tab that waits shows no note of its own and reports nothing: the wait is not a failure (L-106, L-129)', () => {
    const waiting = boot.slice(lock, boot.indexOf('checkPersistentStorage()'));
    expect(waiting).not.toMatch(/showStopNote\(|showError\(|\.report\(|beacons\.end\(|setState\(|return;/);
  });
});

// Narrow checks of the wiring in main.ts (the page's boot cannot run in a unit test); the behaviour of the watch itself is tested in failure-beacon.test.ts
describe('main.ts feeds the stall watch the start record (Issue #3334)', () => {
  const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');

  it('marks the lock as granted only after the browser grants it', () => {
    expect(main).toMatch(/await takeSessionLock\(navigator\.locks\);\s*stamp\('session_lock_granted'\);/);
  });

  it('tracks the visibility wait only until the visibility listener sees the page', () => {
    expect(main).toMatch(
      /startRecord\.visibilityWait = true;[\s\S]*?if \(document\.hidden\) return;[\s\S]*?startRecord\.visibilityWait = false;\s*resolve\(\);/,
    );
  });

  it('the first idle is marked through markFirstIdle on the first idle only, which writes the mark the watch reads', () => {
    expect(main).toMatch(
      /function stamp\(name: string, at = performance\.now\(\)\): void \{\s*app\.timeline = markStart\(startRecord, name, at\);/,
    );
    expect(main).toMatch(
      /if \(clock\.firstIdleAt === null\) \{[\s\S]*?app\.timeline = markFirstIdle\(startRecord, performance\.now\(\)\);/,
    );
  });

  it('the watch reads the record, not the page visibility: a hidden page during the downloads is still counted', () => {
    expect(main).toContain('startWatchState(startRecord, {');
  });
  it('the bridge receives the sampled stage in the existing stage field', () => {
    expect(main).toContain(
      'clientErrors.report({ kind, message: detail?.message ?? kind, where: kind, stage: detail?.stage });',
    );
  });
});

describe('leaving the page asks first (WEB-05)', () => {
  it('asks when the engine runs and the project has unsaved changes', () => {
    expect(asksBeforeLeaving({ running: true, unsaved: true, ending: false })).toBe(true);
  });

  it('does not ask once the project is saved, or while nothing has changed', () => {
    expect(asksBeforeLeaving({ running: true, unsaved: false, ending: false })).toBe(false);
  });

  it('does not ask once the engine has ended, or when it never ran', () => {
    expect(asksBeforeLeaving({ running: false, unsaved: true, ending: false })).toBe(false);
  });

  it('is lifted by the page stopping the engine itself (stop, exitRequest), so that its reload is not held back', () => {
    expect(asksBeforeLeaving({ running: true, unsaved: true, ending: true })).toBe(false);
  });

  it('a write of a project file (.flp) saves the project, whatever the case of its path', () => {
    expect(isProjectSave('C:\\Users\\user\\Documents\\Song.flp')).toBe(true);
    expect(isProjectSave('c:\\users\\user\\documents\\SONG.FLP')).toBe(true);
  });

  it('a template saved with Save as template, or in a folder below Templates, is no save of the project', () => {
    expect(isProjectSave('C:\\Program Files\\Image-Line\\FL Studio 21\\Data\\Templates\\Song.flp')).toBe(false);
    expect(isProjectSave('C:\\Program Files\\Image-Line\\FL Studio 21\\Data\\Templates\\Mine\\Song.flp')).toBe(false);
  });

  it('an export (a WAV, a MIDI file) or a backup next to the project is no save of the project', () => {
    expect(isProjectSave('C:\\Users\\user\\Documents\\Song.wav')).toBe(false);
    expect(isProjectSave('C:\\Users\\user\\Documents\\Song.mid')).toBe(false);
    expect(isProjectSave('C:\\Users\\user\\Documents\\Song.flp.bak')).toBe(false);
  });
});

describe('a project file the engine writes saves the project, with no dialog and no project file kept by the page (WEB-05)', () => {
  const documents = 'C:\\Users\\user\\Documents\\Song.flp';
  const template = 'C:\\Program Files\\Image-Line\\FL Studio 21\\Data\\Templates\\Song.flp';

  it('a project the engine opened without a dialog (the Recent list) and saved clears its edits', () => {
    const edits = new ProjectEdits();
    edits.edited();
    projectWritten(edits, documents, edits.revision);
    expect(edits.unsaved).toBe(false);
  });

  it('a project saved after another project was opened (no dialog) clears the edits of the one before it', () => {
    const edits = new ProjectEdits();
    edits.edited();
    projectWritten(edits, 'C:\\Users\\user\\Documents\\Other.flp', edits.revision);
    expect(edits.unsaved).toBe(false);
  });

  it('a template or an export written while the project has unsaved changes leaves them unsaved', () => {
    const edits = new ProjectEdits();
    edits.edited();
    projectWritten(edits, template, edits.revision);
    expect(edits.unsaved).toBe(true);
    projectWritten(edits, 'C:\\Users\\user\\Documents\\Song.wav', edits.revision);
    expect(edits.unsaved).toBe(true);
  });

  it('a Save As to a new name is a save of the project, after a template saved with unsaved changes', () => {
    const edits = new ProjectEdits();
    edits.edited();
    projectWritten(edits, template, edits.revision);
    projectWritten(edits, 'C:\\Users\\user\\Documents\\New.flp', edits.revision);
    expect(edits.unsaved).toBe(false);
  });

  it('a project write while nothing is unsaved leaves nothing unsaved', () => {
    const edits = new ProjectEdits();
    projectWritten(edits, documents, edits.revision);
    expect(edits.unsaved).toBe(false);
  });
});

describe('the page checks each file the engine wrote with the project save rule (WEB-05)', () => {
  const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');

  it('each file the engine finished writing goes through projectWritten, and the page keeps no project file of its own', () => {
    expect(main).toContain('projectWritten(projectEdits, guestPath, revision);');
    expect(main).toContain('projectSaved(f.guestPath, revision);');
    expect(main).not.toContain('projectPath');
  });
});

describe('the beforeunload listener exists only while the changes are unsaved (WEB-05)', () => {
  const leaving = (): Event => new Event('beforeunload', { cancelable: true });

  it('is registered while the changes are unsaved, and asks the browser question', () => {
    const target = new EventTarget();
    leaveGuard(target)(true);
    const e = leaving();
    target.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
  });

  it('is not registered while nothing is unsaved, so no question is shown', () => {
    const target = new EventTarget();
    const add = vi.spyOn(target, 'addEventListener');
    leaveGuard(target)(false);
    expect(add).not.toHaveBeenCalled();
    const e = leaving();
    target.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it('is removed once the project is saved, and registered again by a new change', () => {
    const target = new EventTarget();
    const guard = leaveGuard(target);
    guard(true);
    guard(false);
    const saved = leaving();
    target.dispatchEvent(saved);
    expect(saved.defaultPrevented).toBe(false);
    guard(true);
    const changed = leaving();
    target.dispatchEvent(changed);
    expect(changed.defaultPrevented).toBe(true);
  });

  it('keeps asking if a new edit arrives after the bytes of an earlier save were received', () => {
    const target = new EventTarget();
    const guard = leaveGuard(target);
    const edits = new ProjectEdits();
    const asks = () => {
      guard(asksBeforeLeaving({ running: true, unsaved: edits.unsaved, ending: false }));
      const e = leaving();
      target.dispatchEvent(e);
      return e.defaultPrevented;
    };

    expect(asks()).toBe(false);
    edits.edited();
    const copying = edits.revision;
    expect(asks()).toBe(true);
    edits.edited();
    edits.saved(copying);
    expect(asks()).toBe(true);
    edits.saved(edits.revision);
    expect(asks()).toBe(false);
  });

  it('is added once however often the state is asked again', () => {
    const target = new EventTarget();
    const add = vi.spyOn(target, 'addEventListener');
    const guard = leaveGuard(target);
    guard(true);
    guard(true);
    expect(add).toHaveBeenCalledTimes(1);
  });
});
