import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileDlgRequest } from '../../src/engine/filedlg.ts';
import { EngineFiles } from '../../src/files/engine-dialog.ts';
import { OpfsFs } from '../../src/files/opfs.ts';
import { FakeDir } from '../helpers/fake-opfs.ts';

// A.16 (CODEBASE_AUDIT): a Save target the person chose in the file window is used by the engine's write of that one file. The window (Explorer) is stood in for: the tests answer it through the `done` its constructor is given.
interface ShownWindow {
  root: unknown;
  done?: (r: unknown) => void;
  host?: { close(): void };
  says: [string, boolean | undefined][];
}
const shown = vi.hoisted(() => [] as ShownWindow[]);
/** a test can hold a window's first listing back (navigate waits for `until`) */
const navHold = vi.hoisted(() => ({ until: null as Promise<void> | null }));
vi.mock('../../src/files/explorer.ts', () => ({
  Explorer: class {
    readonly log: string[] = [];
    readonly root: unknown;
    private readonly win: ShownWindow;
    constructor(root: unknown, _fs: unknown, host: { close(): void }, sel?: { done: (r: unknown) => void }) {
      this.root = root;
      this.win = { root, done: sel?.done, host, says: [] };
      shown.push(this.win);
    }
    async navigate(): Promise<void> {
      if (navHold.until) await navHold.until;
    }
    say(text: string, error?: boolean): void {
      this.win.says.push([text, error]);
    }
    reopen(): void {}
  },
}));

const SAVE: FileDlgRequest = {
  save: true,
  options: 0x2,
  filterIndex: 1,
  title: null,
  okLabel: null,
  fileName: 'Song',
  defaultExt: 'flp',
  folder: null,
  filters: [['FL Studio song file (*.flp)', '*.flp']],
};
const GUEST = 'C:\\Users\\user\\Documents\\Song.flp';
const TARGET = '/Users/user/Documents/Song.flp';

const bytes = (...b: number[]): ArrayBuffer => new Uint8Array(b).buffer;
/** the file window's place (FileDialogView's root) as a stand-in: the data-select the windows set and clear, and the nodes they replace */
const newRoot = (): HTMLElement =>
  ({ querySelector: () => null, dataset: {}, replaceChildren() {} }) as unknown as HTMLElement;
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

let dir: FakeDir;

beforeEach(() => {
  dir = new FakeDir();
  shown.length = 0;
  navHold.until = null;
  vi.spyOn(OpfsFs, 'open').mockResolvedValue(new OpfsFs(dir as never));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** opens a Save window (the view's select) in `root` and returns what answers it and undoes it */
async function openSave(files: EngineFiles, id: number, root: HTMLElement = newRoot()) {
  const done = vi.fn();
  const dispose = files.select(id, SAVE, root, done);
  await settle();
  const win = shown[shown.length - 1];
  if (!win?.done) throw new Error('the Save window did not come up');
  return { done, dispose, answer: win.done };
}

describe('the Save target the person chose (A-16)', () => {
  it('is copied once: the engine write of that file takes it, and a later save of the same file is not copied there', async () => {
    const files = new EngineFiles(() => {}, newRoot());
    const w = await openSave(files, 1);
    w.answer({ paths: [TARGET], filterIndex: 0 });
    await settle();
    expect(w.done).toHaveBeenCalledWith({ ok: true, typeIndex: 1, items: [{ role: 'S', path: GUEST }] });
    w.dispose();
    expect(files.pendingSaves.size).toBe(1);

    const target = files.takePendingSave(GUEST);
    expect(target).toBe(TARGET);
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, target!, () => {})).toBe(TARGET);
    expect(new Uint8Array(await files.readCopy(TARGET))).toEqual(new Uint8Array([1, 2, 3]));

    expect(files.takePendingSave(GUEST)).toBeNull();
    expect(files.pendingSaves.size).toBe(0);
  });

  it('is found under the guest path in any letter case', async () => {
    const files = new EngineFiles(() => {}, newRoot());
    const w = await openSave(files, 1);
    w.answer({ paths: [TARGET], filterIndex: 0 });
    await settle();
    expect(files.takePendingSave(GUEST.toLowerCase())).toBe(TARGET);
  });

  it('a Save dialog cancelled after another answered one drops the target not written yet, so a later save is not copied over it', async () => {
    const files = new EngineFiles(() => {}, newRoot());
    const first = await openSave(files, 1);
    first.answer({ paths: [TARGET], filterIndex: 0 });
    await settle();
    first.dispose();
    expect(files.pendingSaves.size).toBe(1);

    const second = await openSave(files, 2);
    second.answer(null as never);
    await settle();
    expect(second.done).toHaveBeenCalledWith({ ok: false, reason: 'cancelled by the person' });
    second.dispose();
    expect(files.pendingSaves.size).toBe(0);
    expect(files.takePendingSave(GUEST)).toBeNull();
  });

  it('a dialog that is closed without an answer (its disposer runs) drops the pending targets too', async () => {
    const files = new EngineFiles(() => {}, newRoot());
    files.pendingSaves.set(GUEST.toLowerCase(), TARGET);
    const w = await openSave(files, 3);
    w.dispose();
    expect(files.pendingSaves.size).toBe(0);
  });

  it('a copy that fails returns null, gives its reason to onFailed, is logged, and is shown to the person on a file window', async () => {
    const log = vi.fn();
    const failed = vi.fn();
    const files = new EngineFiles(log, newRoot());
    files.pendingSaves.set(GUEST.toLowerCase(), TARGET);
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValueOnce(
      Object.assign(new Error('no room'), { name: 'QuotaExceededError' }),
    );
    const target = files.takePendingSave(GUEST);
    expect(target).toBe(TARGET);
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, target!, failed)).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('quota'));
    expect(failed).toHaveBeenCalledWith('The browser has no room left for this (storage quota).');
    expect(shown).toHaveLength(1);
    expect(shown[0]!.says).toEqual([
      [
        "Song.flp: could not be copied to the browser's storage. The browser has no room left for this (storage quota).",
        true,
      ],
    ]);
    expect(files.savedBack).toEqual([
      { guest: GUEST, opfs: TARGET, size: 3, at: expect.any(Number), error: expect.any(String) },
    ]);
    expect(files.pendingSaves.size).toBe(0);
  });

  it('a copy that fails while a Save window is open shows the failure on that window and builds no other', async () => {
    const root = newRoot();
    root.dataset.select = '1';
    const files = new EngineFiles(() => {}, root);
    const w = await openSave(files, 1, root);
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValueOnce(
      Object.assign(new Error('no room'), { name: 'QuotaExceededError' }),
    );
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.says).toEqual([[expect.stringContaining('Song.flp'), true]]);
    w.dispose();
  });

  it('the file window shown for a failed copy is marked as in use while it is shown, and is closed by its own close button, which clears its place', async () => {
    const root = newRoot();
    const replaceChildren = vi.spyOn(root, 'replaceChildren');
    const files = new EngineFiles(() => {}, root);
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValueOnce(new Error('boom'));
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    expect(files.explorer).not.toBeNull();
    expect(root.dataset.select).toBe('1');
    shown[0]!.host!.close();
    expect(files.explorer).toBeNull();
    expect(root.dataset.select).toBeUndefined();
    expect(replaceChildren).toHaveBeenCalled();
  });

  it('a second failure while the notice is shown is added to that window, not built again', async () => {
    const files = new EngineFiles(() => {}, newRoot());
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValue(new Error('boom'));
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    expect(
      await files.copyToOpfs(
        { guestPath: GUEST, size: 3, data: bytes(1, 2, 3) },
        '/Users/user/Documents/Other.flp',
        () => {},
      ),
    ).toBeNull();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.says).toEqual([
      [expect.stringContaining('Song.flp'), true],
      [expect.stringContaining('Other.flp'), true],
    ]);
  });

  it('a failure after the window was emptied by the file dialog (its data-select removed) builds a new window, not the old notice', async () => {
    const root = newRoot();
    const files = new EngineFiles(() => {}, root);
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValue(new Error('boom'));
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    delete root.dataset.select;
    root.replaceChildren();
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    expect(shown).toHaveLength(2);
    expect(shown[0]!.says).toHaveLength(1);
    expect(shown[1]!.says).toEqual([[expect.stringContaining('Song.flp'), true]]);
    expect(root.dataset.select).toBe('1');
  });

  it('a failure while a dialog is still loading in the file window does not replace that window, and is logged', async () => {
    const log = vi.fn();
    const root = newRoot();
    root.dataset.select = '1';
    const files = new EngineFiles(log, root);
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValueOnce(new Error('boom'));
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    expect(shown).toHaveLength(0);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('Song.flp'));
    expect(root.dataset.select).toBe('1');
  });

  it('a failure while a dialog is still loading is shown on that window once it is up', async () => {
    const root = newRoot();
    const files = new EngineFiles(() => {}, root);
    let release = (): void => {};
    navHold.until = new Promise<void>((r) => (release = r));
    root.dataset.select = '1'; // FileDialogView.show marks the place before the dialog is built
    const dispose = files.select(1, SAVE, root, vi.fn());
    await settle();
    expect(files.explorer).toBeNull();
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValueOnce(new Error('boom'));
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.says).toEqual([]);
    release();
    await settle();
    expect(files.explorer).not.toBeNull();
    expect(shown[0]!.says).toEqual([[expect.stringContaining('Song.flp'), true]]);
    dispose();
  });

  it('a second failure while the notice is still listing its folder is not overwritten by the first one', async () => {
    const root = newRoot();
    const files = new EngineFiles(() => {}, root);
    let release = (): void => {};
    navHold.until = new Promise<void>((r) => (release = r));
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValue(new Error('boom'));
    const first = files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {});
    await settle();
    expect(
      await files.copyToOpfs(
        { guestPath: GUEST, size: 3, data: bytes(1, 2, 3) },
        '/Users/user/Documents/Other.flp',
        () => {},
      ),
    ).toBeNull();
    release();
    expect(await first).toBeNull();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.says).toEqual([
      [expect.stringContaining('Song.flp'), true],
      [expect.stringContaining('Other.flp'), true],
    ]);
  });

  it('a notice that was replaced by another window does not clear that window when its close runs (its Escape listener stays on the place)', async () => {
    const root = newRoot();
    const replaceChildren = vi.spyOn(root, 'replaceChildren');
    const files = new EngineFiles(() => {}, root);
    vi.spyOn(OpfsFs.prototype, 'write').mockRejectedValueOnce(new Error('boom'));
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, () => {})).toBeNull();
    const notice = shown[0]!;
    const noticeWindow = files.explorer;
    const w = await openSave(files, 1, root);
    const current = files.explorer;
    expect(current).not.toBeNull();
    expect(current).not.toBe(noticeWindow);
    replaceChildren.mockClear();
    notice.host!.close();
    expect(files.explorer).toBe(current);
    expect(root.dataset.select).toBe('1');
    expect(replaceChildren).not.toHaveBeenCalled();
    w.dispose();
  });

  it('a copy that succeeds is not reported as a failure', async () => {
    const log = vi.fn();
    const failed = vi.fn();
    const files = new EngineFiles(log, newRoot());
    expect(await files.copyToOpfs({ guestPath: GUEST, size: 3, data: bytes(1, 2, 3) }, TARGET, failed)).toBe(TARGET);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('info', expect.any(String));
    expect(failed).not.toHaveBeenCalled();
    expect(shown).toHaveLength(0);
    expect(files.savedBack).toEqual([{ guest: GUEST, opfs: TARGET, size: 3, at: expect.any(Number) }]);
  });

  it('the engine ended: forgetPendingSaves leaves nothing to write into the chosen places', () => {
    const files = new EngineFiles(() => {}, newRoot());
    files.pendingSaves.set(GUEST.toLowerCase(), TARGET);
    files.forgetPendingSaves();
    expect(files.takePendingSave(GUEST)).toBeNull();
    expect(files.pendingSaves.size).toBe(0);
  });
});
