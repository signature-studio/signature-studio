// The page's answer to the engine's file dialogs (decision 0193, fpick1; decision 0216 stage 2, Issue #1519). The engine is suspended in IFileOpenDialog::Show / IFileSaveDialog::Show.
// Every Open, Save and folder request is answered by the person in the page's file manager window (the host's `select`, files/engine-dialog.ts); no browser chooser is opened.
// The Files the person chooses go to the Worker, never to a server. SavedFilesView keeps the list of the files the engine wrote.
import { describeFilters, type FileDlgAnswer, type FileDlgRequest } from '../engine/filedlg.ts';

export interface FileDlgHost {
  answer(id: number, answer: FileDlgAnswer): void;
  /** Issue #1519: the file manager window answers the dialog (Open, Save, folder). It is built in `root` and calls `done` once with the answer; it returns what undoes it */
  select(id: number, request: FileDlgRequest, root: HTMLElement, done: (a: FileDlgAnswer) => void): () => void;
  /** the dialog is over (answered, cancelled or refused): give the keyboard back to the desktop */
  closed?(): void;
  /** a line for the page's log (what the engine offered, why a choice was refused) */
  log?(kind: 'info' | 'warn', text: string): void;
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

export class FileDialogView {
  private readonly root: HTMLElement;
  private readonly host: FileDlgHost;
  private current: { id: number; request: FileDlgRequest } | null = null;
  /** what the host's select window undoes when the dialog is over (null: no window is shown) */
  private disposeSelect: (() => void) | null = null;
  /** what the page has done with dialogs, for the tests and the page's log (no file names) */
  readonly history: {
    id: number;
    kind: 'open' | 'save';
    outcome: 'answered' | 'cancelled' | 'refused';
    files: number;
    bytes: number;
  }[] = [];

  constructor(root: HTMLElement, host: FileDlgHost) {
    this.root = root;
    this.host = host;
    root.replaceChildren();
  }

  get open(): boolean {
    return this.current !== null;
  }
  get currentId(): number | null {
    return this.current?.id ?? null;
  }

  show(id: number, request: FileDlgRequest): void {
    if (this.current) this.cancel('replaced by a newer dialog');
    this.host.log?.(
      'info',
      request.manage
        ? 'File > Manage files opens the file window'
        : `the engine's ${request.save ? 'Save' : 'Open'} dialog offers: ${describeFilters(request)}`,
    );
    this.current = { id, request };
    this.buildSelect(id, request);
  }

  /** the engine ended: nobody is left to answer the dialog it asked */
  hide(): void {
    const dispose = this.disposeSelect;
    this.disposeSelect = null;
    dispose?.();
    delete this.root.dataset.select;
    this.current = null;
    this.root.replaceChildren();
  }

  /** Issue #1519: the file manager window (the host's select) is the dialog: it is built in the root and answers through answerSelect */
  private buildSelect(id: number, request: FileDlgRequest): void {
    this.root.dataset.select = '1';
    this.disposeSelect = this.host.select(id, request, this.root, (a) => this.answerSelect(id, a));
  }

  private answerSelect(id: number, a: FileDlgAnswer): void {
    const c = this.current;
    if (!c || c.id !== id) return;
    const kind = c.request.save ? 'save' : 'open';
    if (!a.ok) {
      this.settle(id, kind, 'cancelled', a);
      return;
    }
    this.settle(
      id,
      kind,
      'answered',
      a,
      a.items.length,
      a.items.reduce((n, i) => n + (i.role === 'S' ? 0 : (i.opfs?.size ?? 0)), 0),
    );
  }

  private cancel(why: string): void {
    const c = this.current;
    if (!c) return;
    this.settle(c.id, c.request.save ? 'save' : 'open', 'cancelled', { ok: false, reason: why });
  }

  /** the dialog is over: the engine gets its answer, and the page forgets the request */
  private settle(
    id: number,
    kind: 'open' | 'save',
    outcome: 'answered' | 'cancelled' | 'refused',
    answer: FileDlgAnswer,
    files = 0,
    bytes = 0,
  ): void {
    this.history.push({ id, kind, outcome, files, bytes });
    if (this.history.length > 50) this.history.shift();
    this.hide();
    this.host.answer(id, answer);
    this.host.closed?.();
  }
}

/** a file the engine wrote (a Save dialog target): its name, guest path, size, the time, and the OPFS path it was copied to (null: it was handed to the browser's download, or its copy failed). The bytes are not kept here (Issue #1481, #1519) */
export interface SavedFileRecord {
  name: string;
  guestPath: string;
  size: number;
  at: number;
  opfsPath: string | null;
}

/** Lists completed saves. File-manager destinations stay in OPFS; browser-picker destinations are offered as downloads. */
export class SavedFilesView {
  readonly files: SavedFileRecord[] = [];

  addPlaced(f: { name: string; guestPath: string; size: number }, opfsPath: string | null): void {
    this.put({ name: f.name, guestPath: f.guestPath, size: f.size, at: Date.now(), opfsPath });
  }

  addDownload(f: { name: string; guestPath: string; size: number }, file: File): void {
    this.put({ name: f.name, guestPath: f.guestPath, size: f.size, at: Date.now(), opfsPath: null });
    const url = URL.createObjectURL(file);
    const a = el('a', { href: url, download: f.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  private put(rec: SavedFileRecord): void {
    const i = this.files.findIndex((x) => x.guestPath.toLowerCase() === rec.guestPath.toLowerCase());
    if (i >= 0) this.files[i] = rec;
    else this.files.push(rec);
  }
}
