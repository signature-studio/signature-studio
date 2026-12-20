// The file manager as the engine's file dialog (decision 0216 stage 2, opfs1): what the engine asked (IFileOpenDialog / IFileSaveDialog, src/engine/filedlg.ts FileDlgRequest) turned into the window's
// selection mode, and what the person chose turned into the answer (FileDlgAnswer) that the existing bridge of decision 0193 already takes. No DOM and no OPFS here: the functions are pure.
import {
  extensionsOfSpec,
  FOS_ALLOWMULTISELECT,
  FOS_PICKFOLDERS,
  isValidGuestPath,
  sanitizeComponent,
  type FileDlgRequest,
} from '../engine/filedlg.ts';
import { baseName, extOf, normalizePath, splitPath } from './paths.ts';

export type SelectMode = 'open' | 'save' | 'folder';

export interface SelectFilter {
  /** what the engine called it ("FL Studio song file (*.flp)") */
  label: string;
  /** lower-case extensions with the dot ('.flp'); empty = every file */
  exts: string[];
}

export interface SelectConfig {
  mode: SelectMode;
  title: string;
  okLabel: string;
  filters: SelectFilter[];
  /** 0-based */
  filterIndex: number;
  /** Save: the name the engine suggested ('' = none) */
  fileName: string;
  /** Save: the extension added to a name without one ('.wav' form, '' = none) */
  defaultExt: string;
  multi: boolean;
  /** FOS_OVERWRITEPROMPT: ask before an existing file is replaced */
  overwritePrompt: boolean;
  /** where to start: an OPFS folder */
  startDir: string;
}

export interface SelectResult {
  /** Save selected a file that already exists, after any required overwrite prompt. */
  replace?: true;
  /** OPFS paths: Open = the files, Save = the target file, Folder = the folder */
  paths: string[];
  filterIndex: number;
}

export const FOS_OVERWRITEPROMPT = 0x2;
export const FOS_FILEMUSTEXIST = 0x1000;

export function filtersOf(req: FileDlgRequest): SelectFilter[] {
  const out = req.filters.map(([name, spec]) => ({ label: name ?? spec ?? 'Files', exts: extensionsOfSpec(spec) }));
  return out.length > 0 ? out : [{ label: 'All files (*.*)', exts: [] }];
}

/** A name passes a filter when the filter is open (no extensions) or the name's extension is one of its extensions. */
export function matchesFilter(name: string, f: SelectFilter | undefined): boolean {
  if (!f || f.exts.length === 0) return true;
  const e = extOf(name);
  return e !== '' && f.exts.includes('.' + e);
}

/** the extension a Save name without one gets: the engine's default extension, else the selected filter's first one */
export function saveExtension(defaultExt: string, f: SelectFilter | undefined): string {
  if (defaultExt) return defaultExt.startsWith('.') ? defaultExt : '.' + defaultExt;
  return f?.exts[0] ?? '';
}

// ---- 1:1 bijective mapping between OPFS `/` and guest drive `C:\` (excluding reserved internal `/ss`) ----
export function guestPathOfOpfs(opfsPath: string): string | null {
  const p = normalizePath(opfsPath);
  if (p === '/') return 'C:\\';
  const parts = splitPath(p);
  if (parts.length === 0) return 'C:\\';
  const top = parts[0]!.toLowerCase();
  if (top === 'ss' || top.startsWith('.ss-probe-')) return null;
  const guest = `C:\\${parts.map(sanitizeComponent).join('\\')}`;
  return isValidGuestPath(guest) ? guest : null;
}

/** Maps a guest C:\... folder path 1:1 to its OPFS path (null for non-C:, traversal, or reserved C:\ss). */
export function opfsPathOfGuestFolder(guestFolder: string | null): string | null {
  if (!guestFolder) return null;
  const g = guestFolder.trim().replace(/[\\/]+$/, '');
  if (/^[Cc]:$/.test(g)) return '/';
  const m = /^[Cc]:[\\/]+(.+)$/.exec(g);
  if (!m) return null;
  const parts = m[1]!.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return '/';
  if (parts[0]!.toLowerCase() === 'ss') return null;
  for (const part of parts) {
    if (part === '.' || part === '..') return null;
  }
  return '/' + parts.join('/');
}

export function configOf(req: FileDlgRequest, startDir: string): SelectConfig {
  const filters = filtersOf(req);
  const mode: SelectMode = req.options & FOS_PICKFOLDERS ? 'folder' : req.save ? 'save' : 'open';
  const idx = Math.max(0, Math.min(filters.length - 1, (req.filterIndex || 1) - 1));
  const base = (req.fileName ?? '').split(/[\\/]/).pop()?.trim() ?? '';
  const ext = req.defaultExt ?? '';
  return {
    mode,
    title: req.title ?? (mode === 'folder' ? 'Choose a folder' : mode === 'save' ? 'Save as' : 'Open'),
    okLabel: req.okLabel ?? (mode === 'save' ? 'Save' : mode === 'folder' ? 'Choose this folder' : 'Open'),
    filters,
    filterIndex: idx,
    fileName:
      mode === 'save'
        ? base === ''
          ? 'Untitled' + saveExtension(ext, filters[idx])
          : !base.includes('.')
            ? base + saveExtension(ext, filters[idx])
            : base
        : '',
    defaultExt: ext,
    multi: mode === 'open' && !!(req.options & FOS_ALLOWMULTISELECT),
    overwritePrompt: mode === 'save' && !!(req.options & FOS_OVERWRITEPROMPT),
    startDir: opfsPathOfGuestFolder(req.folder) ?? startDir,
  };
}

// ---- Open: which files go onto the volume with the chosen one ----
export interface SiblingFile {
  name: string;
  path: string;
  size: number;
  modified: number;
}

export interface OpenPlan {
  /** the chosen files and, for a project file, its neighbours in the same folder (the engine looks for a project's samples next to it, decision 0178 section 8), as [opfs path, guest path, role] */
  items: { opfs: string; guest: string; role: 'R' | 'E'; size: number; modified: number }[];
  /** the neighbours that were left out and why ('' = none) */
  note: string;
  totalBytes: number;
}

const PROJECT_EXT = new Set(['.flp']);

/**
 * chosen: the files the person picked; folderFiles(dir): the files directly in a folder (not the sub-folders: the engine finds a sample by its base name next to the project).
 * Neighbours are added only for a project file (.flp); for a MIDI or audio file the chosen file is alone.
 */
export function planOpen(
  chosen: SiblingFile[],
  folderFiles: (dir: string) => SiblingFile[],
): { ok: true; value: OpenPlan } | { ok: false; reason: string } {
  const items: OpenPlan['items'] = [];
  const seen = new Set<string>();
  const guests = new Set<string>();
  let total = 0,
    note = '';
  const add = (f: SiblingFile, role: 'R' | 'E'): string | null => {
    const key = f.path.toLowerCase();
    if (seen.has(key)) return null;
    const g = guestPathOfOpfs(f.path);
    if (g === null) return `${f.path}: the name cannot be given to the engine's volume`;
    if (guests.has(g.toLowerCase())) return `${f.path}: its guest name ${g} is the name of another file`;
    seen.add(key);
    guests.add(g.toLowerCase());
    items.push({ opfs: f.path, guest: g, role, size: f.size, modified: f.modified });
    total += f.size;
    return null;
  };
  for (const f of chosen) {
    const err = add(f, 'R');
    if (err) return { ok: false, reason: err };
  }
  for (const f of chosen) {
    if (!PROJECT_EXT.has('.' + extOf(f.name))) continue;
    const dir = f.path.slice(0, f.path.length - f.name.length - 1) || '/';
    const sibs = folderFiles(dir).filter(
      (s) => !seen.has(s.path.toLowerCase()) && !PROJECT_EXT.has('.' + extOf(s.name)),
    );
    for (const s of sibs) {
      const err = add(s, 'E');
      if (err) note = (note ? note + ' ' : '') + `Left out: ${err}.`;
    }
  }
  return { ok: true, value: { items, note, totalBytes: total } };
}

/** the project file of an extracted zip: the shallowest .flp, ties by name; null when there is none */
export function pickProject(paths: string[]): string | null {
  let best: string | null = null;
  for (const p of paths) {
    if (!PROJECT_EXT.has('.' + extOf(baseName(p)))) continue;
    if (best === null) {
      best = p;
      continue;
    }
    const d = splitPath(p).length,
      bd = splitPath(best).length;
    if (d < bd || (d === bd && p < best)) best = p;
  }
  return best;
}

export const isZipName = (name: string): boolean => extOf(name) === 'zip';

/** Collect files whose names can be represented in the VFS. */
export class FolderFit {
  readonly items: { opfs: string; guest: string; size: number; modified: number }[] = [];
  /** the files looked at, and those of them that were left out */
  seen = 0;
  left = 0;
  private readonly guests = new Set<string>();
  add(f: SiblingFile): void {
    this.seen++;
    const g = guestPathOfOpfs(f.path);
    if (g === null || this.guests.has(g.toLowerCase())) {
      this.left++;
      return;
    }
    this.guests.add(g.toLowerCase());
    this.items.push({ opfs: f.path, guest: g, size: f.size, modified: f.modified });
  }
}

/** the folder answer of a FolderFit that has looked at the folder */
export function folderAnswer(
  dir: string,
  fit: FolderFit,
):
  | {
      ok: true;
      value: { folder: string; items: { opfs: string; guest: string; size: number; modified: number }[]; note: string };
    }
  | { ok: false; reason: string } {
  const folder = guestPathOfOpfs(dir);
  if (folder === null) return { ok: false, reason: `${dir}: the name cannot be given to the engine's volume` };
  const note =
    fit.left > 0
      ? `${fit.left} of the ${fit.seen} files in the folder have no usable guest path (an invalid or a duplicate name).`
      : '';
  return { ok: true, value: { folder, items: fit.items, note } };
}
