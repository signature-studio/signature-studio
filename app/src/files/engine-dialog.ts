// The engine's Open / Save dialogs answered by the file manager window (decision 0216 stage 2, opfs1). The engine is suspended in IFileOpenDialog::Show / IFileSaveDialog::Show (decision 0193); the page
// shows the window in selection mode (files/explorer.ts), the person chooses a file of the browser's storage (OPFS) instead of one of the computer, and the answer is the same FileDlgAnswer as before:
//   Open  -> the chosen OPFS metadata with the guest paths on the virtual volume; a project (.flp) brings the files next to it
//   Save  -> the guest writes the chosen OPFS path directly.
// A transient user activation is not needed anywhere here: nothing opens a browser chooser.
import './files.css';
import { OpfsFs, describeError } from './opfs.ts';
import { baseName, joinPath, normalizePath, parentOf, uniqueName } from './paths.ts';
import { Explorer } from './explorer.ts';
import { filesUsage } from './usage.ts';
import {
  configOf,
  folderAnswer,
  guestPathOfOpfs,
  isZipName,
  pickProject,
  planOpen,
  type SiblingFile,
} from './select.ts';
import { extractZip, planZip, scanFolder } from './ops.ts';
import {
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  sanitizeComponent,
  type FileDlgAnswer,
  type FileDlgItem,
  type FileDlgRequest,
} from '../engine/filedlg.ts';
import type { DroppedFile } from '../engine/protocol.ts';

export interface EngineDialogRecord {
  id: number;
  mode: string;
  /** what was answered: [role, guest path, bytes] */
  items: [string, string, number][];
  note: string;
  unpackedZip: string | null;
  at: number;
}

export class EngineFiles {
  private fsP: Promise<OpfsFs> | null = null;
  private lastDir = '/';
  /** Tracks selected OPFS saves so the first completion is listed instead of offered as a browser download. */
  readonly pendingSaves = new Map<string, string>();
  /** for the tests: what the dialogs were answered with, and the files copied back to the OPFS */
  readonly answers: EngineDialogRecord[] = [];
  readonly savedBack: { guest: string; opfs: string; size: number; at: number; error?: string }[] = [];
  explorer: Explorer | null = null;
  private readonly log: (kind: 'info' | 'warn', text: string) => void;

  constructor(log: (kind: 'info' | 'warn', text: string) => void) {
    this.log = log;
  }

  private fs(): Promise<OpfsFs> {
    if (!this.fsP) {
      this.fsP = OpfsFs.open();
      this.fsP.catch(() => {
        this.fsP = null;
      });
    }
    return this.fsP;
  }

  /** Issue #2252: the bytes of the OS drops copied in this page session; the engine keeps each drop resident, so the sum is limited like the person's own files (SigEngine.dropFiles) */
  private dropBytes = 0;

  /** Issue #2252: the files an OS drop put on the desktop, copied into the OPFS (one new folder per drop, so a repeat cannot overwrite a file the guest uses); returns each file's guest path and its bytes (the engine puts them on its volume). Throws when the copy is refused, and then removes what it made. The folder is kept after a successful drop on purpose: it is the user's Downloads folder, as a download is kept, and the guest reads the bytes from the engine's volume, not from it */
  async importDrop(files: readonly File[]): Promise<DroppedFile[]> {
    const total = files.reduce((n, f) => n + f.size, 0);
    if (files.length > MAX_FILES || files.some((f) => f.size > MAX_FILE_BYTES) || total > MAX_TOTAL_BYTES)
      throw new Error('The dropped files exceed the virtual volume’s import limits.');
    if (this.dropBytes + total > MAX_TOTAL_BYTES)
      throw new Error('The files dropped earlier in this session already use the virtual volume’s import limit.');
    const dir = `/Users/user/Downloads/Drop-${crypto.randomUUID()}`;
    const fs = await this.fs();
    const names = new Set<string>();
    const items: { opfs: string; path: string; file: File }[] = [];
    for (const file of files) {
      const name = uniqueName(sanitizeComponent(file.name), names);
      names.add(name.toLowerCase());
      const opfs = joinPath(dir, name);
      const path = guestPathOfOpfs(opfs);
      if (!path) throw new Error(`${file.name}: the name cannot be given to the virtual volume.`);
      items.push({ opfs, path, file });
    }
    await fs.mkdir(dir);
    try {
      const dropped: DroppedFile[] = [];
      for (const item of items) {
        const data = await item.file.arrayBuffer();
        await fs.write(item.opfs, new Uint8Array(data));
        dropped.push({ path: item.path, data });
      }
      this.dropBytes += total;
      return dropped;
    } catch (e) {
      await fs.remove(dir).catch(() => undefined);
      throw e;
    }
  }

  /** the hook FileDialogView calls instead of building its box: shows the selection window in `root` and calls `done` once with the engine's answer; returns what undoes it */
  select = (id: number, request: FileDlgRequest, root: HTMLElement, done: (a: FileDlgAnswer) => void): (() => void) => {
    let disposed = false;
    let answered = false;
    let fs: OpfsFs;
    const cancel = (why: string): void => {
      if (!disposed) {
        filesUsage.c.engine.cancelled++;
        done({ ok: false, reason: why });
      }
    };
    void (async () => {
      try {
        fs = await this.fs();
      } catch (e) {
        cancel(`the browser's file storage is not available (${describeError(e)})`);
        return;
      }
      if (disposed) return;
      if (request.manage) {
        // Issue #1521: File > Manage files: the plain file window (nothing is chosen); closing it ends the engine's wait
        const ex = new Explorer(root, fs, { close: () => cancel('closed by the person') });
        let start = this.lastDir;
        if (start === '/' && (await fs.stat('/Users/user/Documents'))) start = '/Users/user/Documents';
        await ex.navigate(start);
        if (!disposed) this.explorer = ex;
        return;
      }
      const config = configOf(request, this.lastDir);
      filesUsage.c.engine[config.mode]++;
      const ex = new Explorer(
        root,
        fs,
        { close: () => cancel('cancelled by the person') },
        {
          config,
          done: (r) => {
            if (r === null) {
              cancel('cancelled by the person');
              return;
            }
            void this.answer(id, ex, fs, config.mode, r.paths, r.filterIndex + 1, r.replace).then((a) => {
              if (!disposed) {
                if (a) {
                  filesUsage.c.engine.answered++;
                  if (a.ok) filesUsage.engineAnswer(a.items);
                  answered = true;
                  done(a);
                } else {
                  filesUsage.fail(ex.log[ex.log.length - 1] ?? '');
                  ex.reopen(ex.log[ex.log.length - 1] ?? 'The engine could not be given that.');
                }
              }
            });
          },
        },
      );
      let start = config.startDir;
      if (!(await fs.stat(start))) start = '/';
      await ex.navigate(start);
      if (!disposed) this.explorer = ex; // set when the window has its first listing: the tests (and the glue) take it as ready
      root.querySelector<HTMLElement>('#fx-filename')?.focus({ preventScroll: true });
    })();
    return () => {
      disposed = true;
      // a dialog that ends without an answer (cancelled, replaced, or the engine ended) leaves no Save target behind: a later save of the same file must not be copied over the place chosen before
      // (an answered one keeps its target until the engine has written the file)
      if (!answered) this.forgetPendingSaves();
      if (this.explorer && this.explorer.root === root) this.explorer = null;
    };
  };

  /** the engine has written the Save target `guestPath`: the OPFS path the person chose for it in the window, or null when none was chosen. The entry is taken out, so one write takes one copy */
  takePendingSave(guestPath: string): string | null {
    const key = guestPath.toLowerCase();
    const target = this.pendingSaves.get(key) ?? null;
    this.pendingSaves.delete(key);
    return target;
  }

  /** the engine ended, or a dialog ended without an answer: the Save targets not written yet are not used any more */
  forgetPendingSaves(): void {
    this.pendingSaves.clear();
  }

  /** the paths the person chose -> the answer, or null when it cannot be given (the window then says why and stays open) */
  private async answer(
    id: number,
    ex: Explorer,
    fs: OpfsFs,
    mode: string,
    paths: string[],
    typeIndex: number,
    replace?: true,
  ): Promise<FileDlgAnswer | null> {
    try {
      if (mode === 'save') {
        const target = paths[0]!;
        const guest = guestPathOfOpfs(target);
        if (guest === null) {
          ex.say(`${target}: the name cannot be given to the engine's volume.`, true);
          return null;
        }
        const pending = this.pendingSaves.get(guest.toLowerCase());
        const clash = (await fs.list(parentOf(target), false).catch(() => [])).find(
          (e) => e.path !== target && guestPathOfOpfs(e.path)?.toLowerCase() === guest.toLowerCase(),
        );
        if ((pending !== undefined && pending !== target) || clash) {
          ex.say(`${target}: its guest name ${guest} is the name of another file. Choose a different name.`, true);
          return null;
        }
        const existing = await fs.stat(target);
        if (existing?.kind === 'directory') {
          ex.say(`${target}: a folder cannot be a Save target.`, true);
          return null;
        }
        if (existing && !replace) {
          ex.say(`${target} already exists. Confirm replacement or choose a different name.`, true);
          return null;
        }
        this.pendingSaves.set(guest.toLowerCase(), target);
        this.lastDir = parentOf(target);
        this.answers.push({ id, mode, items: [['S', guest, 0]], note: '', unpackedZip: null, at: Date.now() });
        return {
          ok: true,
          typeIndex,
          items: [
            {
              role: 'S',
              path: guest,
              opfs: { path: target, size: existing?.size ?? 0, modified: existing?.modified ?? 0 },
              ...(existing ? { replace: true } : {}),
            },
          ],
        };
      }
      if (mode === 'folder') {
        const dir = paths[0]!;
        const pf = folderAnswer(dir, await scanFolder(fs, dir));
        if (!pf.ok) {
          ex.say(pf.reason, true);
          return null;
        }
        const items: FileDlgItem[] = [{ role: 'D', path: pf.value.folder }];
        for (const it of pf.value.items)
          items.push({ role: 'E', path: it.guest, opfs: { path: it.opfs, size: it.size, modified: it.modified } });
        if (pf.value.note) this.log('warn', pf.value.note);
        this.lastDir = parentOf(dir);
        this.answers.push({
          id,
          mode,
          items: [
            ['D', pf.value.folder, 0],
            ...pf.value.items.map((i): [string, string, number] => ['E', i.guest, i.size]),
          ],
          note: pf.value.note,
          unpackedZip: null,
          at: Date.now(),
        });
        return { ok: true, typeIndex, items };
      }
      // Open: a zip is unpacked here first and its project is what the engine opens (the engine's own unpacking, DelZip64, is another route: decision 0206)
      let chosen = paths;
      let unpacked: string | null = null;
      if (paths.length === 1 && isZipName(baseName(paths[0]!))) {
        const zipPath = paths[0]!;
        const blob = await fs.read(zipPath);
        const dir = parentOf(zipPath);
        const stem = baseName(zipPath).replace(/\.zip$/i, '');
        const dest = joinPath(dir, uniqueName(stem, await fs.names(dir)));
        const plan = await planZip(blob);
        const res = await ex.withProgress((ctx) => extractZip(ctx, dest, blob, plan), 'unpack zip');
        // undefined: the unpack failed and the window's status line already says why (a refused zip is not a cancel)
        if (res === undefined) return null;
        if (res.cancelled) {
          ex.say('Unpacking was cancelled.', true);
          return null;
        }
        if (res.failed.length > 0)
          this.log(
            'warn',
            `the zip had ${res.failed.length} entries that could not be unpacked (${res.failed[0]!.reason})`,
          );
        const all: string[] = [];
        const walk = async (p: string): Promise<void> => {
          for (const e of await fs.list(p, false)) {
            if (e.kind === 'directory') await walk(e.path);
            else all.push(e.path);
          }
        };
        await walk(dest);
        const flp = pickProject(all);
        if (flp === null) {
          ex.say(`${baseName(zipPath)} holds no .flp project (unpacked into ${dest}).`, true);
          return null;
        }
        chosen = [flp];
        unpacked = dest;
        filesUsage.c.engine.zipUnpacked++;
      }
      const stats = await Promise.all(chosen.map((p) => fs.stat(p)));
      if (stats.some((s) => s === null || s.kind !== 'file')) {
        ex.say('A chosen file is gone.', true);
        return null;
      }
      const sibCache = new Map<string, SiblingFile[]>();
      for (const p of chosen) {
        const dir = parentOf(p);
        if (!sibCache.has(dir))
          sibCache.set(
            dir,
            (await fs.list(dir, true))
              .filter((e) => e.kind === 'file')
              .map((e) => ({ name: e.name, path: e.path, size: e.size, modified: e.modified })),
          );
      }
      const plan = planOpen(
        chosen.map((p, i) => ({
          name: baseName(p),
          path: normalizePath(p),
          size: stats[i]!.size,
          modified: stats[i]!.modified,
        })),
        (dir) => sibCache.get(dir) ?? [],
      );
      if (!plan.ok) {
        ex.say(plan.reason, true);
        return null;
      }
      const items: FileDlgItem[] = [];
      for (const it of plan.value.items)
        items.push({ role: it.role, path: it.guest, opfs: { path: it.opfs, size: it.size, modified: it.modified } });
      if (plan.value.note) this.log('warn', plan.value.note);
      if (chosen.length === 1) this.lastDir = parentOf(chosen[0]!);
      this.answers.push({
        id,
        mode,
        items: plan.value.items.map((i) => [i.role, i.guest, i.size]),
        note: plan.value.note,
        unpackedZip: unpacked,
        at: Date.now(),
      });
      return { ok: true, typeIndex, items };
    } catch (e) {
      ex.say(`The engine could not be given that: ${describeError(e)}`, true);
      return null;
    }
  }

  /** Record an OPFS save that the guest has already committed. */
  recordSaved(f: { guestPath: string; size: number; opfsPath: string }): void {
    this.savedBack.push({ guest: f.guestPath, opfs: f.opfsPath, size: f.size, at: Date.now() });
    filesUsage.c.engine.savedBack++;
  }

  async readSaved(opfsPath: string): Promise<File> {
    return (await this.fs()).read(opfsPath);
  }

  /** Test aid: get the bytes of a completed save. */
  async readCopy(opfsPath: string): Promise<ArrayBuffer> {
    return (await (await this.fs()).read(opfsPath)).arrayBuffer();
  }
}
