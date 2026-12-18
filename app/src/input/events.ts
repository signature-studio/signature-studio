// The raw input events the page sends to the engine Worker, in the vocabulary of lift/runtime/ss_input.h (decision 0136: the page makes NO Windows message; the engine's own input thread turns a raw event into
// the hit test, WM_NCHITTEST, WM_SETCURSOR, WM_MOUSEACTIVATE and WM_MOUSEMOVE / WM_*BUTTON* / WM_KEY* when the owning thread retrieves it).
export const IN = {
  MOVE: 1,
  BDOWN: 2,
  BUP: 3,
  WHEEL: 4,
  KDOWN: 5,
  KUP: 6,
  DISPLAY: 7,
  SYSCMD: 8,
  DETACHED_SIZE: 9,
  DETACHED_CLOSE: 10,
  DETACHED_HOST: 11,
  TEXT: 12,
  /** Issue #2252: a motion by (x, y) from the last point, under Pointer Lock (lift/runtime/ss_input.c SS_IN_MOVE_REL): the guest position moves by it, clamped to the screen, with no host point */
  MOVE_REL: 14,
} as const;
/** the system commands the page may send (Learn WM_SYSCOMMAND; lift/runtime/ss_input.h ss_input_host_syscommand accepts SC_MINIMIZE 0xF020, SC_MAXIMIZE 0xF030, SC_CLOSE 0xF060 and SC_RESTORE 0xF120) */
export const SC = { CLOSE: 0xf060, RESTORE: 0xf120 } as const;
/** SS_IN_BTN_L / R / M: note that the DOM numbers its buttons 0 = left, 1 = MIDDLE, 2 = right and its `buttons` mask 1 = left, 2 = RIGHT, 4 = MIDDLE */
export const BTN = { L: 0, R: 1, M: 2 } as const;

/** the virtual screen of the engine (GetSystemMetrics 1920 x 1080, 96 DPI: decision 0098) */
export const SCREEN = { width: 1920, height: 1080 } as const;

export type MouseRaw = {
  k: 'mouse';
  kind: typeof IN.MOVE | typeof IN.MOVE_REL | typeof IN.BDOWN | typeof IN.BUP | typeof IN.WHEEL;
  x: number;
  y: number;
  data: number;
};
export type KeyRaw = { k: 'key'; kind: typeof IN.KDOWN | typeof IN.KUP; vk: number; scan: number; ext: number };
/** Issue #1947: one UTF-16 code unit of text for the focused window (lift/runtime/ss_input.h SS_IN_TEXT). `op` is what the unit does (TEXT_OP); `first` marks the first unit of an operation: the composition shown before is taken away first */
export type TextRaw = { k: 'text'; kind: typeof IN.TEXT; op: TextOp; unit: number; first: boolean };
/** the text operations: the composition now shown (replaced at each update), a committed text (it stays), the composition dropped (nothing stays) */
export const TEXT_OP = { COMPOSE: 1, COMMIT: 2, CANCEL: 3 } as const;
export type TextOp = (typeof TEXT_OP)[keyof typeof TEXT_OP];
/** decision 0212: the display changed to width x height (lift/runtime/ss_input.h SS_IN_DISPLAY): not a user's input; it travels the same road so that it reaches the engine only when the engine is idle */
export type DisplayRaw = { k: 'display'; kind: typeof IN.DISPLAY; width: number; height: number };
/** decision 0272: the taskbar button of window `lid` was pressed (lift/runtime/ss_input.h SS_IN_SYSCMD: the engine sends WM_SYSCOMMAND(cmd) to the window when its thread next retrieves messages). `lid` is the number the engine itself reported (ss_g3_taskbar_iconic); the page names no window */
export type SyscmdRaw = { k: 'syscmd'; kind: typeof IN.SYSCMD; lid: number; cmd: number };
/** One record addressed to a detached guest root. Operands are local physical x/y/data, vk/scan/ext, or width/height/0. */
export type DetachedRaw = { k: 'detached'; hwnd: number; kind: number; a: number; b: number; c: number };
export type RawInput = MouseRaw | KeyRaw | DisplayRaw | SyscmdRaw | DetachedRaw | TextRaw;

export const describeRaw = (r: RawInput): string => {
  if (r.k === 'text') return `text ${r.op} unit 0x${r.unit.toString(16)}${r.first ? ' first' : ''}`;
  if (r.k === 'detached') return `detached input ${r.kind} for HWND ${r.hwnd} (${r.a}, ${r.b}, ${r.c})`;
  if (r.k === 'display') return `display change to ${r.width}x${r.height}`;
  if (r.k === 'syscmd') return `system command 0x${r.cmd.toString(16)} for window ${r.lid}`;
  if (r.k === 'key')
    return `${r.kind === IN.KDOWN ? 'key down' : 'key up'} vk 0x${r.vk.toString(16)} scan 0x${r.scan.toString(16)}${r.ext ? ' ext' : ''}`;
  if (r.kind === IN.MOVE_REL) return `relative move by (${r.x}, ${r.y})`;
  const name =
    r.kind === IN.MOVE
      ? 'move'
      : r.kind === IN.BDOWN
        ? `button ${'LRM'[r.data] ?? r.data} down`
        : r.kind === IN.BUP
          ? `button ${'LRM'[r.data] ?? r.data} up`
          : `wheel ${r.data}`;
  return `${name} at screen (${r.x}, ${r.y})`;
};

/** a pointer move: of the desktop (a mouse record) or of one detached window (a detached record with the mouse's move kind) */
export const isPointerMove = (ev: RawInput): ev is MouseRaw | DetachedRaw =>
  (ev.k === 'mouse' || ev.k === 'detached') && ev.kind === IN.MOVE;

/** S-move-merge: `later` replaces `first` only when both are moves of the same target (the desktop, or the same detached window) */
export const sameMoveTarget = (first: RawInput, later: RawInput): boolean =>
  isPointerMove(first) &&
  isPointerMove(later) &&
  (first.k === 'mouse' ? later.k === 'mouse' : later.k === 'detached' && later.hwnd === first.hwnd);

/** Issue #2252: a relative motion of the desktop (MOVE_REL, under Pointer Lock) */
export const isRelativeMove = (ev: RawInput): ev is MouseRaw => ev.k === 'mouse' && ev.kind === IN.MOVE_REL;

/** Issue #2252: two relative motions one after the other, as one motion by the sum (never dropped: the guest would miss the distance). The page sends the change of its clamped point (tracker.ts relative), so the sum is the change of the point, and the engine's clamp of it changes nothing */
export const sumRelativeMoves = (first: MouseRaw, later: MouseRaw): MouseRaw => ({
  ...first,
  x: first.x + later.x,
  y: first.y + later.y,
});
