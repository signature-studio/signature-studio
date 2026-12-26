import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { FileDlgAnswer, FileDlgRole } from '../../src/engine/filedlg.ts';
import {
  asksBeforeLeaving,
  isProjectSave,
  leaveGuard,
  PendingProjectLoad,
  ProjectEdits,
  projectLoadConfirmed,
  projectLoadStarted,
  projectWritten,
  SESSION_LOCK_NAME,
  stateAfterFirstPixel,
  takeSessionLock,
} from '../../src/engine/start-state.ts';

/** the Web Locks of one browser: a name is held by one page at a time; a request with ifAvailable for a held name is granted null at once, and the lock is let go when its callback has settled */
function browserLocks(): LockManager {
  const held = new Set<string>();
  const request = async (
    name: string,
    _options: { ifAvailable?: boolean },
    callback: (lock: Lock | null) => unknown,
  ): Promise<unknown> => {
    if (held.has(name)) return callback(null);
    held.add(name);
    try {
      return await callback({ name, mode: 'exclusive' } as Lock);
    } finally {
      held.delete(name);
    }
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
  it('the session lock is asked for by its name without waiting: ifAvailable', async () => {
    const requests: unknown[][] = [];
    const locks = {
      request: (...args: unknown[]) => {
        requests.push(args);
        const callback = args[args.length - 1] as (lock: Lock | null) => unknown;
        return Promise.resolve(callback({} as Lock));
      },
    } as unknown as LockManager;
    await takeSessionLock(locks);
    expect(requests).toEqual([[SESSION_LOCK_NAME, { ifAvailable: true }, expect.any(Function)]]);
  });

  it('the first tab holds the lock: the request is granted and the tab resolves true', async () => {
    const locks = browserLocks();
    await expect(takeSessionLock(locks)).resolves.toBe(true);
  });

  it('a second tab gets false at once while the first one holds the lock, and does not hold it', async () => {
    const locks = browserLocks();
    await expect(takeSessionLock(locks)).resolves.toBe(true);
    await expect(takeSessionLock(locks)).resolves.toBe(false);
  });

  it('a tab opened once the first one has closed gets the lock, which the browser let go', async () => {
    const locks = browserLocks();
    let closeFirstTab!: () => void;
    const firstTab = locks.request(
      SESSION_LOCK_NAME,
      { ifAvailable: true },
      () =>
        new Promise<void>((resolve) => {
          closeFirstTab = resolve;
        }),
    );
    await expect(takeSessionLock(locks)).resolves.toBe(false);
    closeFirstTab();
    await firstTab;
    await expect(takeSessionLock(locks)).resolves.toBe(true);
  });

  it('a request the browser fails rejects, so that the start stops with its message', async () => {
    const locks = { request: () => Promise.reject(new Error('the lock manager is off')) } as unknown as LockManager;
    await expect(takeSessionLock(locks)).rejects.toThrow('the lock manager is off');
  });
});

describe('boot takes the session lock before the storage and the engine, and stops a tab that does not get it (WEB-06)', () => {
  const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
  const boot = main.slice(main.indexOf('async function boot()'), main.indexOf('\nvoid boot();'));
  const lock = boot.indexOf('takeSessionLock(navigator.locks)');

  it('a tab takes the session lock before the storage, the downloads and the engine start', () => {
    expect(boot).toContain('if (!(await takeSessionLock(navigator.locks))) {');
    const starts = ['checkPersistentStorage()', 'AssetStore.open()', 'fetchManifest(', 'new Worker(', 'client.init('];
    for (const start of starts) expect(boot.indexOf(start)).toBeGreaterThan(lock);
  });

  it('a tab that does not get the lock shows its note, stops, and reports nothing: it is not a failure (L-106, L-129)', () => {
    const refused = boot.slice(lock, boot.indexOf('checkPersistentStorage()'));
    expect(refused).toContain('showStopNote(');
    expect(refused).toMatch(/\breturn;/);
    expect(refused).not.toMatch(/showError\(|\.report\(|beacons\.end\(/);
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

describe('a project opened in the Open dialog starts saved once the engine takes it (WEB-05)', () => {
  const song = 'C:\\Users\\user\\Documents\\Song.flp';
  const answer = (role: FileDlgRole, path: string): FileDlgAnswer => ({ ok: true, items: [{ role, path }] });

  it('the File > Open press that led to the dialog is no edit of the project it opens', () => {
    const edits = new ProjectEdits();
    edits.edited();
    projectLoadConfirmed(edits, projectLoadStarted(edits, answer('R', song)));
    expect(edits.unsaved).toBe(false);
  });

  it('the answer alone does not clear the edits: an answer the engine refuses leaves the unsaved work', () => {
    const edits = new ProjectEdits();
    edits.edited();
    projectLoadStarted(edits, answer('R', song));
    expect(edits.unsaved).toBe(true);
  });

  it('the leave question is not asked right after the engine takes the project', () => {
    const target = new EventTarget();
    const edits = new ProjectEdits();
    edits.edited();
    const load = projectLoadStarted(edits, answer('R', song));
    projectLoadConfirmed(edits, load);
    leaveGuard(target)(asksBeforeLeaving({ running: true, unsaved: edits.unsaved, ending: false }));
    const e = new Event('beforeunload', { cancelable: true });
    target.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it('an edit made after the project is loaded is an edit of it', () => {
    const edits = new ProjectEdits();
    edits.edited();
    projectLoadConfirmed(edits, projectLoadStarted(edits, answer('R', song)));
    edits.edited();
    expect(edits.unsaved).toBe(true);
  });

  it('an edit that comes between the answer and the engine taking the project keeps the project unsaved', () => {
    const edits = new ProjectEdits();
    edits.edited();
    const load = projectLoadStarted(edits, answer('R', song));
    edits.edited();
    projectLoadConfirmed(edits, load);
    expect(edits.unsaved).toBe(true);
  });

  it('a Save answer is no load: its revision is no load, and the edits stay until the project is written', () => {
    const edits = new ProjectEdits();
    edits.edited();
    const load = projectLoadStarted(edits, answer('S', 'C:\\Users\\user\\Documents\\New.flp'));
    expect(load).toBeNull();
    projectLoadConfirmed(edits, load);
    expect(edits.unsaved).toBe(true);
  });

  it('a cancelled dialog, or a file that is not a project, is no load and leaves the edits', () => {
    const edits = new ProjectEdits();
    edits.edited();
    const cancelled = projectLoadStarted(edits, { ok: false, reason: 'cancelled' });
    expect(cancelled).toBeNull();
    projectLoadConfirmed(edits, cancelled);
    expect(edits.unsaved).toBe(true);
    const wav = projectLoadStarted(edits, answer('R', 'C:\\Users\\user\\Documents\\Kick.wav'));
    expect(wav).toBeNull();
    projectLoadConfirmed(edits, wav);
    expect(edits.unsaved).toBe(true);
  });

  it('several items: the file opened is the first item with role R, the same one the Worker records, so a project after another file is no load', () => {
    const edits = new ProjectEdits();
    edits.edited();
    const wav = { role: 'R', path: 'C:\\Users\\user\\Documents\\Kick.wav' } as const;
    const load = projectLoadStarted(edits, { ok: true, items: [wav, { role: 'R', path: song }] });
    expect(load).toBeNull();
    projectLoadConfirmed(edits, load);
    expect(edits.unsaved).toBe(true);
  });

  it('several items: a project that is the first item with role R is the load', () => {
    const edits = new ProjectEdits();
    edits.edited();
    const wav = { role: 'R', path: 'C:\\Users\\user\\Documents\\Kick.wav' } as const;
    const load = projectLoadStarted(edits, { ok: true, items: [{ role: 'R', path: song }, wav] });
    expect(load).toBe(edits.revision);
    projectLoadConfirmed(edits, load);
    expect(edits.unsaved).toBe(false);
  });

  it('an answer with no project (.flp) of role R is no load, even when the Open dialog returns other files', () => {
    const edits = new ProjectEdits();
    edits.edited();
    const items = [
      { role: 'E', path: song },
      { role: 'R', path: 'C:\\Users\\user\\Documents\\Kick.wav' },
    ] as const;
    expect(projectLoadStarted(edits, { ok: true, items: [...items] })).toBeNull();
  });
});

describe('the Open answer waits until the engine reads its project (WEB-05)', () => {
  const song = 'C:\\Users\\user\\Documents\\Song.flp';
  const answer = (role: FileDlgRole, path: string): FileDlgAnswer => ({ ok: true, items: [{ role, path }] });

  it('the engine reads the project the answer opened: its edits are saved', () => {
    const edits = new ProjectEdits();
    const wait = new PendingProjectLoad();
    edits.edited();
    wait.started(edits, 1, answer('R', song));
    expect(edits.unsaved).toBe(true);
    wait.confirmed(edits, 1);
    expect(edits.unsaved).toBe(false);
  });

  it('a confirmation with no matching answer waiting changes nothing', () => {
    const edits = new ProjectEdits();
    const wait = new PendingProjectLoad();
    edits.edited();
    wait.confirmed(edits, 1);
    expect(edits.unsaved).toBe(true);
  });

  it('the wait ends with the read: a later read does not save the edits made after it', () => {
    const edits = new ProjectEdits();
    const wait = new PendingProjectLoad();
    wait.started(edits, 1, answer('R', song));
    wait.confirmed(edits, 1);
    edits.edited();
    wait.confirmed(edits, 1);
    expect(edits.unsaved).toBe(true);
  });

  it('a later answer that opens no project replaces the wait, so the read after it saves nothing', () => {
    const edits = new ProjectEdits();
    const wait = new PendingProjectLoad();
    edits.edited();
    wait.started(edits, 1, answer('R', song));
    wait.started(edits, 2, { ok: false, reason: 'cancelled' });
    wait.confirmed(edits, 1);
    expect(edits.unsaved).toBe(true);
  });

  it('keeps the leave guard until the read for the latest Open answer, even for the same path', () => {
    const target = new EventTarget();
    const guard = leaveGuard(target);
    const edits = new ProjectEdits();
    const wait = new PendingProjectLoad();
    const asks = () => {
      guard(asksBeforeLeaving({ running: true, unsaved: edits.unsaved, ending: false }));
      const event = new Event('beforeunload', { cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    edits.edited();
    wait.started(edits, 1, answer('R', song));
    edits.edited();
    wait.started(edits, 2, answer('R', song));
    wait.confirmed(edits, 1);
    expect(asks()).toBe(true);
    wait.confirmed(edits, 2);
    expect(asks()).toBe(false);
  });
});
