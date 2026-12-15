// Reader of ss_cursor_picture_poll (lift/runtime/ss_appview.h, decision 0260, #1392): the picture of a cursor the guest loaded from one of its own modules (read from the resource itself) or made with CreateIconIndirect (read from its bitmaps when it was made).
// The layout is the C structure ss_cursor_pic_state (256 bytes, little-endian 32-bit words; app/test/unit/cursor-picture.test.ts pins the offsets to the static asserts of ss_appview.c).
export const CP_MAGIC = 0x50434c46; // bytes 'F' 'L' 'C' 'P'
export const CP_BYTES = 256;
const CP_MAX = 256;

/** what the engine gives for one cursor handle; `picture` is null when the engine has none (`why` says why) */
export interface CursorPictureMsg {
  width: number;
  height: number;
  /** the hot spot (the RT_CURSOR's first two WORDs, or the ICONINFO's hot spot of a made cursor) */
  hotX: number;
  hotY: number;
  /** the RT_CURSOR id the group names (0 for a made cursor) */
  cursorId: number;
  /** loaded by name (`name` holds it) or by ordinal (`ordinal` holds the ordinal 32762..32767 when named is false, else the position of the name among the named groups); made: made by CreateIconIndirect (no resource) */
  named: boolean;
  ordinal: number;
  name: string;
  made: boolean;
  /** the picture is drawn with the alpha bytes of its 32-bit colour bitmap (the AND mask is then ignored; ss_cursor.h); else the AND and XOR rule */
  alpha: boolean;
  /** pixel counts: AND 1 and XOR not 0 (drawn opaque black; alpha off only); transparent (AND 1 and XOR 0, or alpha 0); opaque (AND 0, or alpha 255); the rest are partly transparent (alpha on) */
  invert: number;
  transparent: number;
  opaque: number;
  /** width * height * 4 bytes, the top row first (R, G, B, A) */
  rgba: ArrayBuffer;
  /** a made cursor: width * height * 6 bytes, per pixel a (the AND bit), nz (the XOR value is not 0), r, g, b (the XOR colour), al (the alpha byte); null for a resource */
  raw: ArrayBuffer | null;
}

export interface CursorPictureRead {
  handle: number;
  ok: boolean;
  why: string;
  picture: CursorPictureMsg | null;
}

const LATIN1_CHAR = (u8: Uint8Array, off: number, len: number): string => {
  let s = '';
  for (let i = off; i < off + len && u8[i] !== 0; i++) s += String.fromCharCode(u8[i] ?? 0);
  return s;
};

/** the structure at `ptr` in the engine's memory; null when the magic does not match (a build without the export, or a structure of another layout) */
export function readCursorPicture(buffer: ArrayBufferLike, ptr: number, handle: number): CursorPictureRead | null {
  const dv = new DataView(buffer, ptr, CP_BYTES);
  if (dv.getUint32(0, true) !== CP_MAGIC) return null;
  const u8 = new Uint8Array(buffer, ptr, CP_BYTES);
  const why = LATIN1_CHAR(u8, 128, 128);
  if (dv.getUint32(4, true) !== 1) return { handle, ok: false, why, picture: null };
  const width = dv.getUint32(12, true),
    height = dv.getUint32(16, true);
  if (width === 0 || height === 0 || width > CP_MAX || height > CP_MAX)
    return { handle, ok: false, why: `the engine gave a picture of ${width} x ${height}`, picture: null };
  const rgbaAddr = dv.getUint32(56, true),
    rawAddr = dv.getUint32(60, true);
  const n = width * height * 4;
  const rgba = new Uint8Array(n);
  rgba.set(new Uint8Array(buffer, rgbaAddr, n)); // a copy: the engine's buffer is reused by the next call
  const named = dv.getUint32(32, true);
  const made = named === 2;
  let raw: ArrayBuffer | null = null;
  if (made) {
    const rawBytes = new Uint8Array(width * height * 6);
    rawBytes.set(new Uint8Array(buffer, rawAddr, rawBytes.length));
    raw = rawBytes.buffer;
  }
  return {
    handle,
    ok: true,
    why: '',
    picture: {
      width,
      height,
      hotX: dv.getUint32(20, true),
      hotY: dv.getUint32(24, true),
      cursorId: dv.getUint32(28, true),
      named: named === 1,
      ordinal: dv.getUint32(36, true),
      name: LATIN1_CHAR(u8, 64, 64),
      made,
      invert: dv.getUint32(40, true),
      alpha: dv.getUint32(44, true) !== 0,
      transparent: dv.getUint32(48, true),
      opaque: dv.getUint32(52, true),
      rgba: rgba.buffer,
      raw,
    },
  };
}

/** the cursors the page has been sent a picture for, by handle at most this many (the record is cleared when it is full) */
const CP_SENT_MAX = 256;

/** what the picture is, for the question whether the page has it already: the size, the hot spot, the flags and the words of the pixels (FNV-1a and a second hash) */
export function cursorPictureSignature(p: CursorPictureMsg): string {
  const words = new Uint32Array(p.rgba);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as number;
    h1 = Math.imul(h1 ^ w, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((w << 13) | (w >>> 19)), 0x85ebca6b) >>> 0;
  }
  return `${p.width}x${p.height}:${p.hotX},${p.hotY}:${p.made ? 1 : 0}:${p.alpha ? 1 : 0}:${p.invert}:${p.transparent}:${p.opaque}:${h1.toString(16)}_${h2.toString(16)}`;
}

/**
 * The pictures sent to the page, by cursor handle (A-14). A handle number can name another cursor later, and a shared cursor's image can change under the same handle, so the page is sent the
 * picture again whenever its signature differs from the one sent last for the handle.
 */
export class CursorPictureSent {
  private readonly sigs = new Map<number, string>();
  forget(handle: number): void {
    this.sigs.delete(handle);
  }
  /** true when `p` is not the picture last sent for `handle` (and it is recorded as sent now) */
  changed(handle: number, p: CursorPictureMsg): boolean {
    const sig = cursorPictureSignature(p);
    if (this.sigs.get(handle) === sig) return false;
    if (!this.sigs.has(handle) && this.sigs.size >= CP_SENT_MAX) this.sigs.clear();
    this.sigs.set(handle, sig);
    return true;
  }
}

/** the picture of a shared or made cursor is read again this often while it stays the cursor: the engine gives no counter of its image changes, and the osstate key does not carry the image (A-14) */
export const CP_RECHECK_MS = 250;

/** the cursor the guest chose, as the osstate names it */
export interface CursorChoice {
  cursor: number;
  cursorShared: boolean;
  cursorMade: boolean;
}

/** what the page is posted about the cursor: its picture, or the reason there is none */
export interface CursorPicturePost {
  handle: number;
  why: string;
  picture: CursorPictureMsg | null;
}

/**
 * The cursor pictures the page is sent (A-14, #1392). A picture is read when the cursor changed (`keyChanged`), and again every CP_RECHECK_MS while a shared or made cursor stays the cursor,
 * so an image that changed under the same handle reaches the page; it is posted when it differs from the one sent last for the handle. A reason for no picture is posted once per change of the cursor.
 */
export class CursorPictureSync {
  private readonly sent = new CursorPictureSent();
  private readAt = -Infinity;

  /** true when the picture of the shared or made cursor `os` is read again at `now` although the cursor did not change */
  recheckDue(os: CursorChoice, now: number): boolean {
    return (os.cursorShared || os.cursorMade) && now - this.readAt >= CP_RECHECK_MS;
  }

  /** the post due at this sync, or null; `read` gives the engine's picture of a handle (null: the engine has no such export) */
  next(
    os: CursorChoice,
    keyChanged: boolean,
    now: number,
    read: (handle: number) => CursorPictureRead | null,
  ): CursorPicturePost | null {
    if (!os.cursorShared && !os.cursorMade) return null;
    if (!keyChanged && !this.recheckDue(os, now)) return null;
    this.readAt = now;
    const handle = os.cursor;
    const r = read(handle);
    if (r === null || !r.ok || r.picture === null) {
      if (!keyChanged) return null;
      this.sent.forget(handle); // The null post replaces the picture in the page's cache.
      return { handle, why: r === null ? 'this engine build has no cursor picture export' : r.why, picture: null };
    }
    if (!this.sent.changed(handle, r.picture)) return null;
    return { handle, why: '', picture: r.picture };
  }
}
