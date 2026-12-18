// The page's state when the Worker reports the first pixel. The first pixel and the first idle both come from the Worker, and the page does not control their order: with display method D the first picture is
// drawn by the first present of the desktop, which can run after the engine's first idle message (measured with Firefox 158 under load: idle at 9.5 s, first pixel at 9.9 s). The first pixel must not take the page
// back from 'engine-idle' to 'running': nothing would ever set 'engine-idle' again, and the page would show 'running' for an engine that waits for input.
export function stateAfterFirstPixel(current: string): string {
  return current === 'loaded' || current === 'running' ? 'running' : current;
}

/** WEB-06: the Web Locks name of the page session. The tab that holds it runs the engine on the session's files; another tab finds it taken */
export const SESSION_LOCK_NAME = 'signature-studio-session';

/**
 * WEB-06: takes the session lock without waiting. Resolves true when this page holds it (it is kept for the life of the page: the browser lets it go when the page is left), false when another tab holds it.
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
 * WEB-05: leaving the page asks the person first (the browser's own question, no page UI). It does when the engine runs, the person has pressed a key or a button in it since
 * it started (FL gives the page no unsaved-changes signal, so a press is taken as a possible change), and the page is not ending the engine itself (stop, exitRequest).
 */
export function asksBeforeLeaving(s: { running: boolean; edited: boolean; ending: boolean }): boolean {
  return s.running && s.edited && !s.ending;
}
