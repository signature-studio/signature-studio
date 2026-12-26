// The page's side of the engine's file dialogs (decision 0193, fpick1, PROVISIONAL). The engine's File > Open / Export call the Windows common item dialog (IFileOpenDialog / IFileSaveDialog); the runtime model
// (lift/runtime/ss_filedlg.c) suspends the engine in Show() and asks the page: the PERSON at the page chooses a file of the browser's storage (OPFS) or names a file to save, and the Worker registers its OPFS metadata with the engine. The engine streams the bytes from OPFS; nothing is uploaded.
// This module holds no DOM: the request / answer shapes and the guest-path rules (the same rules as the volume's, lift/runtime/ss_vfs.c put_name_ok). src/ui/filedlg.ts is the view.

/** what the engine asked (lift/runtime/ss_filedlg.c browser_picker writes it as JSON) */
export interface FileDlgRequest {
  save: boolean;
  /** FILEOPENDIALOGOPTIONS */
  options: number;
  /** 1-based index of the selected file type */
  filterIndex: number;
  title: string | null;
  okLabel: string | null;
  fileName: string | null;
  defaultExt: string | null;
  /** the guest folder the engine set (C:\...) or null */
  folder: string | null;
  /** [display name, spec like "*.flp;*.zip"] */
  filters: [string | null, string | null][];
  /** Issue #1521: File > Manage files asks for the file window only (no choice is made; the answer is not used) */
  manage?: boolean;
}

/** R: the file the dialog returns; E: another file put on the volume next to it (a sample of the project); S: the target of a Save dialog (the engine writes it); D: the folder a folder dialog returns (decision 0216) */
export type FileDlgRole = 'R' | 'E' | 'S' | 'D';
export interface FileDlgItem {
  role: FileDlgRole;
  path: string;
  /** The user's file on OPFS (its size and time are the engine's metadata) or the selected Save destination. */
  opfs?: { path: string; size: number; modified: number };
  /** The OPFS picker selected an existing file as the Save target. */
  replace?: true;
}
/** typeIndex (decision 0216): the file type the person picked in the page's window, 1-based; an older bundle ignores it.
 * storage (WEB-07): the browser refused a write the answer needed (no room, no permission): the Worker tells the person through the engine's notice (storage-notice.ts); the engine is cancelled as for any refusal */
export type FileDlgAnswer =
  | { ok: false; reason?: string; storage?: true }
  | { ok: true; items: FileDlgItem[]; typeIndex?: number };

export const FOS_PICKFOLDERS = 0x20;
export const FOS_ALLOWMULTISELECT = 0x200;

export const MAX_PATH_UNITS = 259;
export const MAX_COMPONENT = 255;

const DEVICE = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i;
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f<>:"|*?/\\]/g;

const wellFormed = (s: string): boolean =>
  typeof (s as unknown as { isWellFormed?: () => boolean }).isWellFormed === 'function'
    ? (s as unknown as { isWellFormed: () => boolean }).isWellFormed()
    : !/[\ud800-\udfff]/.test(s.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''));

/** the volume's rule for one path component (put_name_ok): non-empty, at most 255 UTF-16 units, none of < > : " | * ? / \ or a control character, no trailing space or dot, not . or .., not a device name */
export function isValidComponent(c: string): boolean {
  if (c.length === 0 || c.length > MAX_COMPONENT || !wellFormed(c)) return false;
  // oxlint-disable-next-line eslint/no-control-regex -- Win32 filename validation rejects U+0000..U+001F
  if (/[\u0000-\u001f<>:"|*?/\\]/.test(c)) return false;
  if (/[ .]$/.test(c)) return false;
  const stem = c.split('.')[0]?.replace(/ +$/, '') ?? '';
  return !DEVICE.test(stem);
}

/** turns what a file system calls a name into a component the volume takes; the extension survives */
export function sanitizeComponent(name: string): string {
  let s = wellFormed(name)
    ? name
    : name.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '_');
  s = s.replace(BAD_CHARS, '_').replace(/[ .]+$/, '');
  if (s === '' || s === '.' || s === '..') s = '_';
  if (DEVICE.test(s.split('.')[0]?.replace(/ +$/, '') ?? '')) s = `_${s}`;
  if (s.length > MAX_COMPONENT) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
    let head = s.slice(0, MAX_COMPONENT - ext.length);
    if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1);
    s = (head + ext).replace(/[ .]+$/, '') || '_';
  }
  return s;
}

/** the volume's rule for a whole guest path (put_walk): C:\ then valid components, at most 259 UTF-16 units, no trailing separator */
export function isValidGuestPath(p: string): boolean {
  if (p.length < 4 || p.length > MAX_PATH_UNITS || !/^[Cc]:\\/.test(p)) return false;
  return p.slice(3).split('\\').every(isValidComponent);
}

/** WEB-05: the file an Open answer opens: its first item with role R (undefined: the answer opens no file). wasm-runtime.ts (the Worker's record of the open) and start-state.ts (the page's unsaved state) use this one rule */
export function openedPath(answer: FileDlgAnswer): string | undefined {
  if (!answer.ok) return undefined;
  return answer.items.find((i) => i.role === 'R')?.path;
}

/** "*.flp;*.zip" -> ['.flp', '.zip'] ('*.*' and '*' -> []) */
export function extensionsOfSpec(spec: string | null): string[] {
  if (!spec) return [];
  const out: string[] = [];
  for (const part of spec.split(';')) {
    const m = /^\s*\*?(\.[A-Za-z0-9_-]+)\s*$/.exec(part);
    if (m) out.push((m[1] as string).toLowerCase());
  }
  return out;
}

/** one line for the page: what the engine offers */
export function describeFilters(req: FileDlgRequest): string {
  return req.filters
    .map(([n, s], i) => `${i + 1 === req.filterIndex ? '\u25B6 ' : ''}${n ?? ''}${s ? ` (${s})` : ''}`)
    .join(' | ');
}

/** a request from the Worker is data of the engine's strings: check its shape before the page uses it */
export function parseRequest(x: unknown): FileDlgRequest | null {
  if (typeof x !== 'object' || x === null) return null;
  const r = x as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  if (typeof r.save !== 'boolean' && typeof r.save !== 'number') return null;
  if (typeof r.options !== 'number' || typeof r.filterIndex !== 'number' || !Array.isArray(r.filters)) return null;
  const filters: [string | null, string | null][] = [];
  for (const f of r.filters.slice(0, 64)) {
    if (!Array.isArray(f)) return null;
    filters.push([str(f[0]), str(f[1])]);
  }
  const req: FileDlgRequest = {
    save: !!r.save,
    options: r.options,
    filterIndex: r.filterIndex,
    title: str(r.title),
    okLabel: str(r.okLabel),
    fileName: str(r.fileName),
    defaultExt: str(r.defaultExt),
    folder: str(r.folder),
    filters,
  };
  if (r.manage === true) req.manage = true;
  return req;
}
