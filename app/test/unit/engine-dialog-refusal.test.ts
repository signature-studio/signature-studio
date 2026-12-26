// WEB-07: a write the browser refuses while the page answers the engine's Open of a zip (the unpack) is the answer's failure: the engine is cancelled, and the person is told through the engine's notice (ss_msgbox_storage_notice).
// A zip that is only wrong (no project in it) is not a storage refusal: the window takes another choice, and the engine keeps waiting.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileDlgRequest } from '../../src/engine/filedlg.ts';
import { EngineFiles } from '../../src/files/engine-dialog.ts';
import { OpfsFs } from '../../src/files/opfs.ts';
import { FakeDir } from '../helpers/fake-opfs.ts';
import { makeZip } from '../helpers/zipmake.ts';

interface ShownWindow {
  done?: (r: unknown) => void;
  reopened: string[];
}
const shown = vi.hoisted(() => [] as ShownWindow[]);
vi.mock('../../src/files/explorer.ts', () => ({
  Explorer: class {
    readonly log: string[] = [];
    readonly reopened: string[] = [];
    readonly root: unknown;
    readonly fs: unknown;
    done?: (r: unknown) => void;
    constructor(root: unknown, fs: unknown, _host: unknown, sel?: { done: (r: unknown) => void }) {
      this.root = root;
      this.fs = fs;
      this.done = sel?.done;
      shown.push(this);
    }
    async navigate(): Promise<void> {}
    say(_text?: string, _error?: boolean): void {}
    reopen(message: string): void {
      this.reopened.push(message);
    }
    /** what Explorer.withProgress does: a failure that is thrown is shown in the window, and the call gives undefined */
    async withProgress<T>(fn: (ctx: unknown) => Promise<T>, what: string): Promise<T | undefined> {
      const ctx = {
        fs: this.fs,
        signal: new AbortController().signal,
        progress: () => {},
        askConflict: async () => 'skip',
      };
      try {
        return await fn(ctx);
      } catch (e) {
        this.say(`${what}: ${String(e)}`, true);
        return undefined;
      }
    }
  },
}));

const OPEN: FileDlgRequest = {
  save: false,
  options: 0x0,
  filterIndex: 1,
  title: null,
  okLabel: null,
  fileName: null,
  defaultExt: null,
  folder: null,
  filters: [['Zip archive (*.zip)', '*.zip']],
};
const ZIP = '/Users/user/Documents/Demo.zip';
const UNPACKED = '/Users/user/Documents/Demo';

const domError = (name: string): Error => Object.assign(new Error(name), { name });
const blobOf = (b: Buffer): Blob => new Blob([new Uint8Array(b)]);
const projectZip = (): Buffer => makeZip([{ name: Buffer.from('Demo.flp'), data: Buffer.alloc(30, 1), method: 0 }]);

let dir: FakeDir;
let fs: OpfsFs;
/** the zip the person chooses: read as a Blob (the unpack reads it as one) */
let zipBytes: Buffer;

beforeEach(async () => {
  dir = new FakeDir();
  shown.length = 0;
  fs = new OpfsFs(dir as never);
  vi.spyOn(OpfsFs, 'open').mockResolvedValue(fs);
  zipBytes = projectZip();
  await fs.write(ZIP, blobOf(zipBytes));
  vi.spyOn(OpfsFs.prototype, 'read').mockImplementation(async () => blobOf(zipBytes) as unknown as File);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** opens an Open window (the view's select) and returns what it was answered with and what answers it */
async function openWindow(files: EngineFiles, id: number) {
  const done = vi.fn();
  const root = { querySelector: () => null } as unknown as HTMLElement;
  const dispose = files.select(id, OPEN, root, done);
  await vi.waitFor(() => expect(shown.at(-1)?.done).toBeDefined());
  const win = shown.at(-1)!;
  return {
    done,
    dispose,
    win,
    choose: (paths: string[]) => win.done!({ paths, filterIndex: 0 }),
  };
}

describe('the Open of a zip when the browser refuses a write (WEB-07)', () => {
  it('a write the browser refuses while the project is unpacked: the engine is answered with the failure, marked for the notice', async () => {
    vi.spyOn(fs, 'write').mockImplementation((path: string) =>
      path.endsWith('.flp') ? Promise.reject(domError('QuotaExceededError')) : Promise.resolve(),
    );
    const w = await openWindow(new EngineFiles(() => {}), 1);
    w.choose([ZIP]);
    await vi.waitFor(() => expect(w.done).toHaveBeenCalled());
    expect(w.done).toHaveBeenCalledWith({
      ok: false,
      reason: expect.stringContaining('QuotaExceededError'),
      storage: true,
    });
    expect(w.win.reopened).toEqual([]);
    w.dispose();
  });

  it('a folder the browser refuses to make for the unpack is the failure too (thrown, not reported for an entry)', async () => {
    const real = fs.mkdir.bind(fs);
    vi.spyOn(fs, 'mkdir').mockImplementation((path: string) =>
      path === UNPACKED ? Promise.reject(domError('QuotaExceededError')) : real(path),
    );
    const w = await openWindow(new EngineFiles(() => {}), 2);
    w.choose([ZIP]);
    await vi.waitFor(() => expect(w.done).toHaveBeenCalled());
    expect(w.done).toHaveBeenCalledWith({
      ok: false,
      reason: 'The browser has no room left for this (storage quota).',
      storage: true,
    });
    w.dispose();
  });

  it('a zip that needs more room than the browser has is refused before anything is written, with the failure', async () => {
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ usage: 0, quota: 1000 }) } });
    const w = await openWindow(new EngineFiles(() => {}), 3);
    w.choose([ZIP]);
    await vi.waitFor(() => expect(w.done).toHaveBeenCalled());
    expect(w.done).toHaveBeenCalledWith({
      ok: false,
      reason: expect.stringContaining('Not enough room'),
      storage: true,
    });
    expect(await fs.stat(UNPACKED)).toBeNull();
    w.dispose();
  });

  it('a zip with no project in it is not a storage refusal: the window takes another choice and the engine is not answered', async () => {
    zipBytes = makeZip([{ name: Buffer.from('readme.txt'), data: Buffer.alloc(30, 1), method: 0 }]);
    const w = await openWindow(new EngineFiles(() => {}), 4);
    w.choose([ZIP]);
    await vi.waitFor(() => expect(w.win.reopened).toHaveLength(1));
    expect(w.done).not.toHaveBeenCalled();
    w.dispose();
  });

  it('a zip whose project unpacks is answered with the project, and the answer carries no failure (the success path is unchanged)', async () => {
    const w = await openWindow(new EngineFiles(() => {}), 5);
    w.choose([ZIP]);
    await vi.waitFor(() => expect(w.done).toHaveBeenCalled());
    const answer = w.done.mock.calls[0]![0] as { ok: boolean; storage?: boolean; items: { role: string }[] };
    expect(answer.ok).toBe(true);
    expect(answer).not.toHaveProperty('storage');
    expect(answer.items.map((i) => i.role)).toEqual(['R']);
    w.dispose();
  });
});
