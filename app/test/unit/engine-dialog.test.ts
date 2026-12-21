import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileDlgRequest } from '../../src/engine/filedlg.ts';
import { EngineFiles } from '../../src/files/engine-dialog.ts';
import { OpfsFs } from '../../src/files/opfs.ts';
import { FakeDir } from '../helpers/fake-opfs.ts';

// A.16 (CODEBASE_AUDIT): a Save target the person chose in the file window is used by the engine's write of that one file. The window (Explorer) is stood in for: the tests answer it through the `done` its constructor is given.
interface ShownWindow {
  root: unknown;
  done?: (r: unknown) => void;
}
const shown = vi.hoisted(() => [] as ShownWindow[]);
vi.mock('../../src/files/explorer.ts', () => ({
  Explorer: class {
    readonly log: string[] = [];
    readonly root: unknown;
    constructor(root: unknown, _fs: unknown, _host: unknown, sel?: { done: (r: unknown) => void }) {
      this.root = root;
      shown.push({ root, done: sel?.done });
    }
    async navigate(): Promise<void> {}
    say(): void {}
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

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

let dir: FakeDir;

beforeEach(() => {
  dir = new FakeDir();
  shown.length = 0;
  vi.spyOn(OpfsFs, 'open').mockResolvedValue(new OpfsFs(dir as never));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** opens a Save window (the view's select) and returns what answers it and undoes it */
async function openSave(files: EngineFiles, id: number) {
  const done = vi.fn();
  const root = { querySelector: () => null } as unknown as HTMLElement;
  const dispose = files.select(id, SAVE, root, done);
  await settle();
  const win = shown[shown.length - 1];
  if (!win?.done) throw new Error('the Save window did not come up');
  return { done, dispose, answer: win.done };
}

describe('the Save target the person chose (A-16)', () => {
  it('passes the OPFS path to the engine and records a completed in-place save', async () => {
    const files = new EngineFiles(() => {});
    const w = await openSave(files, 1);
    w.answer({ paths: [TARGET], filterIndex: 0 });
    await settle();
    expect(w.done).toHaveBeenCalledWith({
      ok: true,
      typeIndex: 1,
      items: [{ role: 'S', path: GUEST, opfs: { path: TARGET, size: 0, modified: 0 } }],
    });
    w.dispose();
    expect(files.pendingSaves.size).toBe(1);

    const target = files.takePendingSave(GUEST);
    expect(target).toBe(TARGET);
    await new OpfsFs(dir as never).write(TARGET, Uint8Array.of(1, 2, 3));
    files.recordSaved({ guestPath: GUEST, size: 3, opfsPath: TARGET });
    expect(files.savedBack).toEqual([expect.objectContaining({ guest: GUEST, opfs: TARGET, size: 3 })]);
    expect(new Uint8Array(await files.readCopy(TARGET))).toEqual(new Uint8Array([1, 2, 3]));

    expect(files.takePendingSave(GUEST)).toBeNull();
    expect(files.pendingSaves.size).toBe(0);
  });

  it('is found under the guest path in any letter case', async () => {
    const files = new EngineFiles(() => {});
    const w = await openSave(files, 1);
    w.answer({ paths: [TARGET], filterIndex: 0 });
    await settle();
    expect(files.takePendingSave(GUEST.toLowerCase())).toBe(TARGET);
  });

  it('passes replacement metadata only after the picker selected the existing file, without modifying its bytes', async () => {
    const fs = new OpfsFs(dir as never);
    await fs.write(TARGET, Uint8Array.of(1, 2, 3));
    const files = new EngineFiles(() => {});
    const w = await openSave(files, 1);
    w.answer({ paths: [TARGET], filterIndex: 0 });
    await settle();
    expect(w.done).not.toHaveBeenCalled();
    w.answer({ paths: [TARGET], filterIndex: 0, replace: true });
    await settle();
    expect(w.done).toHaveBeenCalledWith({
      ok: true,
      typeIndex: 1,
      items: [{ role: 'S', path: GUEST, replace: true, opfs: { path: TARGET, size: 3, modified: expect.any(Number) } }],
    });
    expect(new Uint8Array(await files.readCopy(TARGET))).toEqual(Uint8Array.of(1, 2, 3));
    w.dispose();
  });

  it('a Save dialog cancelled after another answered one drops the target not written yet, so a later save is not copied over it', async () => {
    const files = new EngineFiles(() => {});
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
    const files = new EngineFiles(() => {});
    files.pendingSaves.set(GUEST.toLowerCase(), TARGET);
    const w = await openSave(files, 3);
    w.dispose();
    expect(files.pendingSaves.size).toBe(0);
  });

  it('the engine ended: forgetPendingSaves leaves nothing to write into the chosen places', () => {
    const files = new EngineFiles(() => {});
    files.pendingSaves.set(GUEST.toLowerCase(), TARGET);
    files.forgetPendingSaves();
    expect(files.takePendingSave(GUEST)).toBeNull();
    expect(files.pendingSaves.size).toBe(0);
  });
});
