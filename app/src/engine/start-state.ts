// The page's state when the Worker reports the first pixel. The first pixel and the first idle both come from the Worker, and the page does not control their order: with display method D the first picture is
// drawn by the first present of the desktop, which can run after the engine's first idle message (measured with Firefox 158 under load: idle at 9.5 s, first pixel at 9.9 s). The first pixel must not take the page
// back from 'engine-idle' to 'running': nothing would ever set 'engine-idle' again, and the page would show 'running' for an engine that waits for input.
export function stateAfterFirstPixel(current: string): string {
  return current === 'loaded' || current === 'running' ? 'running' : current;
}

/** WEB-06: the Web Locks name of the page session. The tab that holds it runs the engine on the session's files; another tab finds it taken */
export const SESSION_LOCK_NAME = 'signature-studio-session';

/**
 * WEB-06: takes the session lock without waiting. Resolves true when this page holds it (it is kept for the life of the page: the browser lets it go when the page is left), false when another tab holds it. Rejects when the browser cannot take the lock.
 */
export function takeSessionLock(locks: LockManager): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    locks
      .request(SESSION_LOCK_NAME, { ifAvailable: true }, (lock) => {
        if (lock === null) {
          resolve(false);
          return undefined;
        }
        resolve(true);
        return new Promise<void>(() => undefined);
      })
      .catch(reject);
  });
}

/**
 * WEB-05: leaving the page asks the person first (the browser's own question, no page UI). It does when the engine runs, the project has unsaved changes, and the page is not
 * ending the engine itself (stop, exitRequest). FL gives the page no unsaved-changes signal, so a press in the engine is taken as a change, and a save of the project clears it.
 */
export function asksBeforeLeaving(s: { running: boolean; unsaved: boolean; ending: boolean }): boolean {
  return s.running && s.unsaved && !s.ending;
}

/** WEB-05: a Save dialog that names a file in the Templates folder (Data\Templates, and the folders below it) saves a template, not the project */
function isTemplatePath(guestPath: string): boolean {
  return /\\data\\templates\\/i.test(guestPath);
}

/** WEB-05: a file the engine has finished writing is the project's save when it is a .flp and not a template (Save as template). The engine reports every .flp it writes, including one it opened for writing without a dialog (the Recent list; ss_filedlg.h, Issue #2367), so the page keeps no project file: an export, another file or a template is no save */
export function isProjectSave(guestPath: string): boolean {
  return guestPath.toLowerCase().endsWith('.flp') && !isTemplatePath(guestPath);
}

/** WEB-05: a save can finish in OPFS after more input has reached the engine. It only covers the edits known when its bytes arrived. */
export class ProjectEdits {
  private editRevision = 0;
  private savedRevision = 0;

  get revision(): number {
    return this.editRevision;
  }

  get unsaved(): boolean {
    return this.editRevision !== this.savedRevision;
  }

  edited(): void {
    this.editRevision++;
  }

  saved(revision: number): void {
    if (revision === this.editRevision) this.savedRevision = revision;
  }
}

/** WEB-05: a file the engine finished writing clears the edits known when its bytes arrived (revision), when it is the project's save; any other file leaves them */
export function projectWritten(edits: ProjectEdits, guestPath: string, revision: number): void {
  if (edits.unsaved && isProjectSave(guestPath)) edits.saved(revision);
}

/**
 * WEB-05: the beforeunload listener is added while `asks` holds and removed when it does not, so a page without unsaved changes has no such listener at all.
 * The returned function takes the new state and changes the listener only when the state changes.
 */
export function leaveGuard(target: {
  addEventListener(type: 'beforeunload', listener: (e: BeforeUnloadEvent) => void): void;
  removeEventListener(type: 'beforeunload', listener: (e: BeforeUnloadEvent) => void): void;
}): (asks: boolean) => void {
  let registered = false;
  const ask = (e: BeforeUnloadEvent): void => {
    e.preventDefault();
    e.returnValue = '';
  };
  return (asks) => {
    if (asks === registered) return;
    registered = asks;
    if (asks) target.addEventListener('beforeunload', ask);
    else target.removeEventListener('beforeunload', ask);
  };
}
