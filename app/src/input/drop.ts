// Files dropped on the desktop (Issue #2252): the page sends the names of the files and the engine's screen point of the drop to the engine (client.ts dropFiles), which posts WM_DROPFILES there. The file contents are not read here.
//  - a drag that carries files (its types include 'Files') is cancelled at dragover and at drop: otherwise the browser opens the dropped file;
//  - any other drag is not sent (pointer.ts cancels a drop into the desktop, so that no text is inserted into it);
//  - the engine's answer (accepted or refused) is not shown on the page (L-106): the engine tells a refusal itself.
import { clientToScreen, type ViewRect } from './tracker.ts';

export interface DesktopDropOptions {
  /** false while the engine cannot take input: the drop is then not sent (the browser's default is still cancelled) */
  enabled(): boolean;
  /** the names of the dropped files, in the order of the drop, at the engine's screen point (x, y) */
  dropFiles(x: number, y: number, names: string[]): void;
  /** the rectangle of the desktop view in client coordinates (the same as for the mouse, pointer.ts) */
  rect(): ViewRect;
  /** the size of the guest's screen now (the same as for the mouse) */
  screen?: () => { width: number; height: number };
}

/** the data of a drag that carries files, or null for any other drag */
const filesOf = (e: DragEvent): DataTransfer | null => {
  const dt = e.dataTransfer;
  return dt && [...dt.types].includes('Files') ? dt : null;
};

export function attachDesktopDrop(el: HTMLElement, opts: DesktopDropOptions): () => void {
  const onDragOver = (e: DragEvent): void => {
    if (filesOf(e)) e.preventDefault();
  };
  const onDrop = (e: DragEvent): void => {
    const dt = filesOf(e);
    if (!dt) return;
    e.preventDefault();
    if (!opts.enabled()) return;
    const names = [...dt.files].map((f) => f.name);
    if (names.length === 0) return;
    const p = clientToScreen(e.clientX, e.clientY, opts.rect(), opts.screen?.());
    opts.dropFiles(p.x, p.y, names);
  };
  el.addEventListener('dragover', onDragOver);
  el.addEventListener('drop', onDrop);
  return () => {
    el.removeEventListener('dragover', onDragOver);
    el.removeEventListener('drop', onDrop);
  };
}
