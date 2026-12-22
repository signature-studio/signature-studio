// Decision 0223 (desk1): the operating-system state that is not a picture, as the Worker reports it to the page: the cursor the guest chose (SetCursor), the title of the foreground window and the size of the virtual screen.
// This is what is left of the page's old window knowledge (main-window.ts chose "the main window" by its class, TFruityLoopsMainForm, to give the page its title; appview-poll.ts read the whole window list). Every item here is a
// general fact of the operating system and names no FL window: the title is the one a window shows in its title bar, and the foreground window is the one Windows calls active (Learn, GetForegroundWindow / WM_ACTIVATE).
import type { AppView } from './appview.ts';
import { CursorPictureSync, type CursorPicturePost, type CursorPictureRead } from './cursor-picture.ts';

export interface OsState {
  cursor: number;
  cursorIdc: number;
  cursorShared: boolean;
  cursorMade: boolean;
  /** Issue #2252: false while the guest hides its cursor (a drag under Pointer Lock is asked for only then) */
  cursorShown: boolean;
  mouseCaptured: boolean;
  title: string;
  screenW: number;
  screenH: number;
}

/**
 * `lastTitle` is the title shown so far. The new title is the title of the active, visible window whose title is not empty (a menu or a tooltip is a window with an empty title; it is active for a moment and must not blank the
 * page's title); when there is none, the last title stays. The top of the z-order is listed first, so the first active window wins.
 */
export function osStateOf(v: AppView, lastTitle: string): OsState {
  const act = v.windows.find((w) => w.active && w.visible && w.title.trim() !== '');
  return {
    cursor: v.cursor,
    cursorIdc: v.cursorIdc,
    cursorShared: v.cursorShared,
    cursorMade: v.cursorMade,
    cursorShown: v.cursorShown,
    mouseCaptured: v.windows.some((w) => w.capture),
    title: act ? act.title.trim() : lastTitle,
    screenW: v.screenW ?? 0,
    screenH: v.screenH ?? 0,
  };
}

/** a change of the key is a change of the state: the Worker posts `osstate` only then */
export const osStateKey = (s: OsState): string =>
  `${s.cursor}/${s.cursorIdc}/${s.cursorShared ? 1 : 0}/${s.cursorMade ? 1 : 0}/${s.cursorShown ? 1 : 0}/${s.mouseCaptured ? 1 : 0}/${s.screenW}x${s.screenH}/${s.title}`;

/** what one view of the engine asks the page to be posted: the cursor picture (before the osstate that names its handle), and the osstate when its key changed */
export interface OsStatePosts {
  picture: CursorPicturePost | null;
  os: OsState | null;
}

/**
 * The Worker's sync of the operating-system state (A-14): the title and the key of the last osstate posted, and the cursor pictures the page is sent. The Worker runs this at each compose;
 * the picture decision is taken here, not in the Worker, so that the test runs the code the Worker runs.
 */
export class OsStateSync {
  private lastKey = '';
  private lastTitle = '';
  private lastOs: OsState | null = null;
  private lastSeq = -1;
  private readonly pictures = new CursorPictureSync();

  /**
   * One sync at `now`. The view is read since the sequence number last read, except when the picture of the shared or made cursor is due: the image is not in the view, so its seq does not
   * move when the image changes, and the view is then read in full. Null when no view is due to be reported.
   */
  sync(
    readView: (sinceSeq: number | undefined) => AppView | null,
    now: number,
    readPicture: (handle: number) => CursorPictureRead | null,
  ): OsStatePosts | null {
    const due = this.lastOs !== null && this.pictures.recheckDue(this.lastOs, now);
    const v = readView(due ? undefined : this.lastSeq);
    if (v === null) return null;
    this.lastSeq = v.seq;
    return this.next(v, now, readPicture);
  }

  next(v: AppView, now: number, readPicture: (handle: number) => CursorPictureRead | null): OsStatePosts {
    const os = osStateOf(v, this.lastTitle);
    this.lastOs = os;
    this.lastTitle = os.title;
    const key = osStateKey(os);
    const keyChanged = key !== this.lastKey;
    const picture = this.pictures.next(os, keyChanged, now, readPicture);
    if (!keyChanged) return { picture, os: null };
    this.lastKey = key;
    return { picture, os };
  }
}
