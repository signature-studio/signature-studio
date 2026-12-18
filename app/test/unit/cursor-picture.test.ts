import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CP_BYTES,
  CP_MAGIC,
  CP_RECHECK_MS,
  CursorPictureSent,
  readCursorPicture,
  type CursorPictureMsg,
  type CursorPictureRead,
} from '../../src/engine/cursor-picture.ts';
import {
  AV_HEADER_BYTES,
  AV_MAGIC,
  AV_VERSION,
  AV_WINDOW_BYTES,
  readAppView,
  type AppView,
} from '../../src/engine/appview.ts';
import { OsStateSync } from '../../src/engine/os-state.ts';
import { cursorCss, receiveCursorPicture, type CursorPictureState } from '../../src/ui/cursor.ts';
import { pngDataUrl } from '../../src/ui/png.ts';

const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');
const rt = (f: string): string => fs.readFileSync(path.join(REPO, 'lift/runtime', f), 'utf8');

/** the engine's memory with one structure of the layout ss_cursor_pic_state at `ptr` (the words; the name and the reason as NUL-terminated text) and the pixels after it: rgba_addr is their address */
function engineMemory(
  fields: Record<number, number>,
  texts: Record<number, string>,
  rgba: number[],
): { buffer: ArrayBuffer; ptr: number } {
  const ptr = 64,
    pixels = ptr + CP_BYTES,
    buffer = new ArrayBuffer(pixels + rgba.length + 16);
  const dv = new DataView(buffer);
  for (const [off, v] of Object.entries(fields)) dv.setUint32(ptr + Number(off), v, true);
  for (const [off, s] of Object.entries(texts))
    for (let i = 0; i < s.length; i++) dv.setUint8(ptr + Number(off) + i, s.charCodeAt(i));
  dv.setUint32(ptr + 56, pixels, true);
  new Uint8Array(buffer).set(rgba, pixels);
  return { buffer, ptr };
}

describe('the layout of the picture is the one of lift/runtime/ss_appview.h (read from the files)', () => {
  const h = rt('ss_appview.h'),
    c = rt('ss_appview.c');
  it('the magic is FLCP and the structure is 256 bytes', () => {
    expect(Number(/#define SS_CP_MAGIC\s+(0x[0-9a-fA-F]+)u?/.exec(h)?.[1])).toBe(CP_MAGIC);
    expect(CP_BYTES).toBe(256);
    expect(c).toContain('sizeof(ss_cursor_pic_state) == 256');
  });
  it('the C file asserts the offsets this reader uses', () => {
    expect(c).toMatch(
      /offsetof\(ss_cursor_pic_state, ordinal\) == 36 && offsetof\(ss_cursor_pic_state, rgba_addr\) == 56 && offsetof\(ss_cursor_pic_state, raw_addr\) == 60 && offsetof\(ss_cursor_pic_state, name\) == 64 && offsetof\(ss_cursor_pic_state, why\) == 128/,
    );
  });
  it('the struct declares the words in the order the reader assumes', () => {
    const st = /typedef struct \{([^}]*)\} ss_cursor_pic_state;/.exec(h)?.[1] ?? '';
    const words = st.replace(/\/\*.*?\*\//g, '').replace(/\s+/g, ' ');
    expect(words).toContain(
      'uint32_t magic, ok, handle, width, height, hot_x, hot_y, cursor_id; uint32_t named, ordinal, invert, alpha, transparent, opaque, rgba_addr, raw_addr; char name[64]; char why[128];',
    );
  });
});

describe("the reader of the engine's picture", () => {
  it('reads a picture: the size, the hot spot, the counts, the name, and a copy of the pixels', () => {
    const px = [1, 2, 3, 255, 0, 0, 0, 0, 9, 8, 7, 255, 0, 0, 0, 255];
    const { buffer, ptr } = engineMemory(
      {
        0: CP_MAGIC,
        4: 1,
        8: 0x7fda5008,
        12: 2,
        16: 2,
        20: 1,
        24: 1,
        28: 26,
        32: 1,
        36: 0,
        40: 0,
        44: 1,
        48: 1,
        52: 3,
      },
      { 64: 'EEPEN' },
      px,
    );
    const r = readCursorPicture(buffer, ptr, 0x7fda5008);
    expect(r?.ok).toBe(true);
    expect(r?.picture).toMatchObject({
      width: 2,
      height: 2,
      hotX: 1,
      hotY: 1,
      cursorId: 26,
      named: true,
      name: 'EEPEN',
      invert: 0,
      alpha: true,
      transparent: 1,
      opaque: 3,
    });
    expect(Array.from(new Uint8Array(r?.picture?.rgba ?? new ArrayBuffer(0)))).toEqual(px);
  });
  it('an ordinal is not a name; no picture gives the reason', () => {
    const { buffer, ptr } = engineMemory({ 0: CP_MAGIC, 4: 0, 8: 1 }, { 128: 'the group has 2 entries' }, []);
    expect(readCursorPicture(buffer, ptr, 1)).toEqual({
      handle: 1,
      ok: false,
      why: 'the group has 2 entries',
      picture: null,
    });
    const r = engineMemory({ 0: CP_MAGIC, 4: 1, 12: 1, 16: 1, 32: 0, 36: 32762 }, {}, [0, 0, 0, 0]);
    expect(readCursorPicture(r.buffer, r.ptr, 2)?.picture?.named).toBe(false);
    expect(readCursorPicture(r.buffer, r.ptr, 2)?.picture?.ordinal).toBe(32762);
  });
  it('a made cursor (named 2) is read with its raw pixels: width * height * 6 bytes, from raw_addr', () => {
    const raw = [1, 0, 9, 9, 9, 0, 0, 1, 0, 0, 0, 255];
    const rgba = [0, 0, 0, 255, 0, 0, 0, 0];
    const { buffer, ptr } = engineMemory({ 0: CP_MAGIC, 4: 1, 12: 2, 16: 1, 32: 2, 36: 0, 44: 0 }, {}, rgba);
    const dv = new DataView(buffer);
    const rawAt = ptr + CP_BYTES + rgba.length;
    new Uint8Array(buffer).set(raw, rawAt);
    dv.setUint32(ptr + 60, rawAt, true);
    const r = readCursorPicture(buffer, ptr, 0x7fba0100);
    expect(r?.picture).toMatchObject({ made: true, named: false, name: '', width: 2, height: 1 });
    expect(Array.from(new Uint8Array(r?.picture?.raw ?? new ArrayBuffer(0)))).toEqual(raw);
  });
  it('a resource is not made: raw is null', () => {
    const { buffer, ptr } = engineMemory({ 0: CP_MAGIC, 4: 1, 12: 1, 16: 1, 32: 1 }, { 64: 'EEPEN' }, [0, 0, 0, 0]);
    expect(readCursorPicture(buffer, ptr, 1)?.picture).toMatchObject({ made: false, raw: null });
  });
  it('a structure without the magic is not read', () => {
    const { buffer, ptr } = engineMemory({ 0: 0x12345678 }, {}, []);
    expect(readCursorPicture(buffer, ptr, 1)).toBeNull();
  });
  it('an absurd size is refused, not read', () => {
    const { buffer, ptr } = engineMemory({ 0: CP_MAGIC, 4: 1, 12: 4096, 16: 4096 }, {}, []);
    expect(readCursorPicture(buffer, ptr, 1)).toMatchObject({ ok: false, picture: null });
  });
});

/** a 2 x 2 picture; the pixels are all transparent black unless `rgba` says otherwise */
const picture = (over: Partial<CursorPictureMsg> = {}): CursorPictureMsg => ({
  width: 2,
  height: 2,
  hotX: 1,
  hotY: 1,
  cursorId: 7,
  named: true,
  ordinal: 0,
  name: 'ARROW',
  made: false,
  alpha: false,
  invert: 0,
  transparent: 4,
  opaque: 0,
  rgba: new Uint8Array(16).buffer,
  raw: null,
  ...over,
});

describe('CursorPictureSent (A-14: a shared cursor whose image changed is sent again)', () => {
  it('sends a picture once per handle, and again when its image changes under the same handle', () => {
    const sent = new CursorPictureSent();
    expect(sent.changed(5, picture())).toBe(true);
    expect(sent.changed(5, picture())).toBe(false);
    const px = new Uint8Array(16);
    px[3] = 255;
    expect(sent.changed(5, picture({ rgba: px.buffer }))).toBe(true);
    expect(sent.changed(5, picture({ rgba: px.buffer }))).toBe(false);
  });

  it('a change of the hot spot or of the size is a change too', () => {
    const sent = new CursorPictureSent();
    sent.changed(9, picture());
    expect(sent.changed(9, picture({ hotX: 0 }))).toBe(true);
    expect(sent.changed(9, picture({ width: 4, height: 1, rgba: new Uint8Array(16).buffer }))).toBe(true);
  });

  it('the handles are told apart: the same picture under another handle is sent too', () => {
    const sent = new CursorPictureSent();
    expect(sent.changed(1, picture())).toBe(true);
    expect(sent.changed(2, picture())).toBe(true);
  });
});

describe('OsStateSync (A-14: the sync of the osstate sends an image that changed under the same handle)', () => {
  const view = (over: Partial<AppView> = {}): AppView => ({
    seq: 1,
    cursor: 7,
    cursorIdc: 32512,
    cursorShared: true,
    cursorMade: false,
    cursorShown: true,
    pointerX: 0,
    pointerY: 0,
    pendingEvents: 0,
    screenW: 1920,
    screenH: 1080,
    windows: [],
    ...over,
  });
  /** the Worker's sync of one view (the same code: OsStateSync.next); the picture due at the view */
  const syncRun = () => {
    const sync = new OsStateSync();
    return (v: AppView, now: number, read: (h: number) => CursorPictureRead | null) => sync.next(v, now, read).picture;
  };
  /** the engine's picture of the handle: `image.px` is the pixels now; `reads` counts the reads */
  const engine = (px: number, made = false) => {
    const image = { px, reads: 0 };
    const read = (handle: number): CursorPictureRead => {
      image.reads++;
      const rgba = new Uint8Array(16);
      rgba[0] = image.px;
      return { handle, ok: true, why: '', picture: picture({ rgba: rgba.buffer, made }) };
    };
    return { image, read };
  };

  it('a shared cursor whose image changed under the same handle is sent again once the read is due', () => {
    const sync = syncRun();
    const e = engine(1);
    expect(sync(view(), 0, e.read)?.picture?.rgba).toBeDefined();
    e.image.px = 2;
    expect(sync(view(), 10, e.read)).toBeNull();
    expect(e.image.reads).toBe(1);
    const again = sync(view(), CP_RECHECK_MS + 10, e.read);
    expect(again?.handle).toBe(7);
    expect(new Uint8Array(again?.picture?.rgba ?? new ArrayBuffer(0))[0]).toBe(2);
    expect(sync(view(), CP_RECHECK_MS * 2 + 20, e.read)).toBeNull();
  });

  it.each([false, true])('reapplies the active cursor CSS on a picture-only update (made=%s)', (made) => {
    const sync = new OsStateSync();
    const v = view({ cursorIdc: 0, cursorShared: !made, cursorMade: made });
    const e = engine(1, made);
    const pictures = new Map<number, CursorPictureState>();
    let active: AppView | null = null;
    const shown: string[] = [];
    const refresh = () => shown.push(cursorCss(active, 1, active ? pictures.get(active.cursor) : undefined).css);
    const receive = (post: ReturnType<OsStateSync['next']>['picture']) => {
      const p = post?.picture;
      if (!post || !p) throw new Error('expected a cursor picture');
      receiveCursorPicture(
        pictures,
        post.handle,
        { ...p, ok: true, source: p.name, url: pngDataUrl(p.width, p.height, new Uint8Array(p.rgba)), raw: undefined },
        active?.cursor,
        refresh,
      );
    };

    const first = sync.next(v, 0, e.read);
    expect(first.os?.cursor).toBe(v.cursor);
    receive(first.picture);
    expect(shown).toEqual([]); // The picture arrived before the first osstate.
    active = v;
    refresh();
    expect(shown[0]).toContain('image-set(url("data:image/png;base64,');

    e.image.px = 2;
    const again = sync.next(v, CP_RECHECK_MS, e.read);
    expect(again.os).toBeNull();
    receive(again.picture);
    expect(shown).toHaveLength(2);
    expect(shown[1]).toContain('image-set(url("data:image/png;base64,');
    expect(shown[1]).not.toBe(shown[0]);

    receive(sync.next(view({ cursor: 8 }), CP_RECHECK_MS + 1, e.read).picture);
    expect(pictures.has(8)).toBe(true);
    expect(shown).toHaveLength(2); // Do not redraw the active cursor for another handle.
  });

  it('sends the shared picture again after the same handle was used by a made cursor', () => {
    const sync = syncRun();
    const shared = engine(1);
    const made = engine(2, true);
    expect(sync(view(), 0, shared.read)?.picture).not.toBeNull();
    expect(sync(view({ cursorShared: false, cursorMade: true }), 1, made.read)?.picture).not.toBeNull();
    const again = sync(view(), 2, shared.read);
    expect(again?.handle).toBe(7);
    expect(new Uint8Array(again?.picture?.rgba ?? new ArrayBuffer(0))[0]).toBe(1);
  });

  it('resends an identical picture if a no-picture report replaced it on the page', () => {
    const sync = syncRun();
    const e = engine(1);
    expect(sync(view(), 0, e.read)?.picture).toBeDefined();
    const changed = view({ screenW: 2560 });
    expect(sync(changed, 1, () => null)).toMatchObject({ handle: 7, picture: null });
    expect(sync(changed, CP_RECHECK_MS + 1, e.read)?.picture).toBeDefined();
  });

  it('a change of the cursor is read at once, and a system cursor is never read', () => {
    const sync = syncRun();
    const e = engine(1);
    sync(view(), 0, e.read);
    e.image.px = 3;
    expect(sync(view({ cursor: 8, screenW: 2560 }), 5, e.read)?.handle).toBe(8);
    expect(sync(view({ cursor: 9, cursorShared: false, cursorMade: false }), 600, e.read)).toBeNull();
    expect(e.image.reads).toBe(2);
  });

  it('a reason for no picture is posted once per change of the cursor, not per read', () => {
    const sync = syncRun();
    const none = (handle: number): CursorPictureRead => ({
      handle,
      ok: false,
      why: 'the group has 2 entries',
      picture: null,
    });
    expect(sync(view(), 0, none)).toEqual({ handle: 7, why: 'the group has 2 entries', picture: null });
    expect(sync(view(), 300, none)).toBeNull();
    expect(sync(view({ cursor: 8 }), 310, () => null)).toEqual({
      handle: 8,
      why: 'this engine build has no cursor picture export',
      picture: null,
    });
  });

  it('the same picture under the same handle is not sent again, however often it is read', () => {
    const sync = syncRun();
    const e = engine(4);
    expect(sync(view(), 0, e.read)).not.toBeNull();
    for (let t = CP_RECHECK_MS; t <= CP_RECHECK_MS * 4; t += CP_RECHECK_MS) expect(sync(view(), t, e.read)).toBeNull();
    expect(e.image.reads).toBe(5);
  });

  it('the osstate is given once per change of its key, and a picture goes with the change of the cursor', () => {
    const sync = new OsStateSync();
    const e = engine(1);
    const first = sync.next(view(), 0, e.read);
    expect(first.os).toMatchObject({ cursor: 7, title: '' });
    expect(first.picture?.handle).toBe(7);
    expect(sync.next(view(), 10, e.read).os).toBeNull();
    expect(sync.next(view({ cursor: 8 }), 20, e.read).os).toMatchObject({ cursor: 8 });
  });

  it('a shared cursor whose image changed is sent again although the view did not move its seq (the Worker path, OsStateSync.sync)', () => {
    const sync = new OsStateSync();
    const e = engine(1);
    // readAppView (appview.ts) gives null for the seq the caller already holds; the engine moves the seq for the cursor, the pointer and the windows, not for an image
    let seq = 1;
    const reads: (number | undefined)[] = [];
    const readView = (sinceSeq: number | undefined): AppView | null => {
      reads.push(sinceSeq);
      return sinceSeq !== undefined && sinceSeq === seq ? null : view({ seq });
    };
    expect(sync.sync(readView, 0, e.read)?.picture?.handle).toBe(7);
    e.image.px = 2;
    expect(sync.sync(readView, 10, e.read)).toBeNull();
    expect(reads).toEqual([-1, 1]);
    const again = sync.sync(readView, CP_RECHECK_MS + 10, e.read);
    expect(new Uint8Array(again?.picture?.picture?.rgba ?? new ArrayBuffer(0))[0]).toBe(2);
    expect(reads).toEqual([-1, 1, undefined]);
    expect(sync.sync(readView, CP_RECHECK_MS * 2 + 20, e.read)?.picture).toBeNull();
    seq = 2;
    expect(sync.sync(readView, CP_RECHECK_MS * 2 + 30, e.read)).not.toBeNull();
    expect(reads[reads.length - 1]).toBe(1);
  });

  it('the real readAppView: an unchanged seq gives null, and the image changed under the same handle is still sent on the due read (A-14, worker.ts syncAppView)', () => {
    const sync = new OsStateSync();
    const e = engine(1);
    const mem = new ArrayBuffer(AV_HEADER_BYTES);
    const dv = new DataView(mem);
    let seq = 1;
    const reads: (number | undefined)[] = [];
    const readView = (sinceSeq: number | undefined): AppView | null => {
      reads.push(sinceSeq);
      dv.setUint32(0, AV_MAGIC, true);
      dv.setUint32(4, AV_VERSION, true);
      dv.setUint32(8, AV_WINDOW_BYTES, true);
      dv.setUint32(16, seq, true);
      dv.setUint32(20, 7, true);
      dv.setUint32(28, 1, true);
      dv.setUint32(48, 1920, true);
      dv.setUint32(52, 1080, true);
      return readAppView(mem, 0, sinceSeq);
    };
    expect(sync.sync(readView, 0, e.read)?.picture?.handle).toBe(7);
    e.image.px = 2;
    expect(sync.sync(readView, 10, e.read)).toBeNull();
    expect(reads).toEqual([-1, 1]);
    expect(e.image.reads).toBe(1);
    const again = sync.sync(readView, CP_RECHECK_MS + 10, e.read);
    expect(again?.picture?.handle).toBe(7);
    expect(new Uint8Array(again?.picture?.picture?.rgba ?? new ArrayBuffer(0))[0]).toBe(2);
    expect(reads).toEqual([-1, 1, undefined]);
    expect(sync.sync(readView, CP_RECHECK_MS + 20, e.read)).toBeNull();
    expect(reads).toEqual([-1, 1, undefined, 1]);
    expect(e.image.reads).toBe(2);
  });

  it('a system cursor is read by its seq only: the view is not read in full', () => {
    const sync = new OsStateSync();
    const e = engine(1);
    const reads: (number | undefined)[] = [];
    const readView = (sinceSeq: number | undefined): AppView | null => {
      reads.push(sinceSeq);
      return sinceSeq === 1 ? null : view({ seq: 1, cursorShared: false });
    };
    sync.sync(readView, 0, e.read);
    expect(sync.sync(readView, CP_RECHECK_MS * 4, e.read)).toBeNull();
    expect(reads).toEqual([-1, 1]);
    expect(e.image.reads).toBe(0);
  });
});

it('GUARD: main wires picture messages to the same desktop cursor refresh used for osstate', () => {
  const src = fs.readFileSync(path.join(REPO, 'app/src/main.ts'), 'utf8');
  expect(src).toMatch(
    /cursorPicture\(m\) \{\s*receiveCursorPicture\(cursorPictures, m\.handle, pictureState\(m\), guestCursor\?\.cursor, \(\) => \{\s*applyGuestCursor\(\);\s*\}\);/,
  );
  expect(src).toMatch(/view\.setCursor\(c\.css\);\s*detachedDesktop\.updateCursor\(\);/);
});

describe('the Worker sends the picture before the osstate that names its handle (A-14, worker.ts)', () => {
  const src = fs.readFileSync(path.join(REPO, 'app/src/engine/worker.ts'), 'utf8');
  it('GUARD: syncAppView takes the view through OsStateSync, sends the picture, then posts the osstate', () => {
    expect(src).toMatch(
      /const r = osSync\.sync\([\s\S]*?f\.readAppView\(sinceSeq\)[\s\S]*?f\.cursorPicture\(h\)[\s\S]*?\);[\s\S]*?if \(r\.picture !== null\) sendCursorPicture\(r\.picture\);[\s\S]*?if \(r\.os !== null\) post\(\{ t: 'osstate'/,
    );
  });
  it('GUARD: the Worker keeps no list of sent cursors of its own (the sent records are in OsStateSync)', () => {
    expect(src).not.toMatch(/sentSharedCursors|sentMadeCursor|cursorPictures\.next\(/);
  });
});
