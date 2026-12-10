/* Decision 0223 (desk1, PROVISIONAL): the desktop compositor, the runtime's part of what Windows calls the Desktop Window Manager. It reads the window table (ss_win.c: the live top-level windows in z-order, their
 * positions and visibility), the drawing surface of every top-level window (ss_raster.c) and the layered-window state (ss_layered.c), and keeps ONE picture of the virtual screen in the engine's linear memory:
 * the size of the screen (ss_screen.h: 1920 x 1080 unless the run says otherwise, and a display change makes a new picture), 4 bytes per pixel in the byte order R, G, B, A (A = 255), top-down, no padding. The browser front end shows that one picture (Worker -> OffscreenCanvas, no copy through JS) and knows nothing
 * about windows. The compositor DECIDES NOTHING about windows: the order, the position, the visibility and the layering are what the window table and the layered-window state say; it only draws them.
 *
 * What is drawn (Microsoft Learn; the sentences are quoted in docs/decisions/0223-desktop-compositor.md):
 *   - the windows from the bottom of the z-order to the top ("Window Features / Z Order": a window higher in the z-order is drawn over those below it);
 *   - an ordinary window opaquely (its surface is BGRX: the fourth byte is not an alpha);
 *   - a layered window (WS_EX_LAYERED) not at all until UpdateLayeredWindow or SetLayeredWindowAttributes has been called ("Window Features / Layered Windows": it will not become visible until then);
 *   - SetLayeredWindowAttributes: LWA_ALPHA blends the window with bAlpha (Dst = Src * bAlpha/255 + Dst * (1 - bAlpha/255)), LWA_COLORKEY makes the pixels of that colour transparent;
 *   - UpdateLayeredWindow: the surface is a 32-bit bitmap with a premultiplied alpha (AC_SRC_ALPHA): Src = Src * SourceConstantAlpha / 255 in all four channels, then Dst = Src + (1 - Src.A) * Dst (BLENDFUNCTION).
 *   - decision 0244 (alpha1): a window whose frame is extended into its client area (DwmExtendFrameIntoClientArea; a negative margin is the sheet of glass = the whole window) is drawn, outside the inner rectangle that the margins leave,
 *     as a premultiplied ARGB over what is below with the same formula (the fourth byte of its surface is the alpha: a BitBlt from a 32-bit DIB carries it, ss_gdi.c); inside the inner rectangle it is opaque as any window;
 *   - decision 0244: a window that has a window region (SetWindowRgn) is drawn inside the region only ("The system does not display any portion of a window that lies outside of the window region").
 * The line of ss_desk_describe for a window ends with its class and its title; after its size it has the window style (style 0x........, #1390: the sizing frame WS_THICKFRAME is read from it); the layer words before the class are: layered premultiplied alpha key glass(x0,y0,x1,y1) region(l,t,r,b).
 * Where no window is, the picture has the colour SS_DESK_BACKGROUND (a choice: the colour of the page that showed the windows before this compositor, #05070a).
 *
 * Only the damaged part is drawn again: a rectangle of a window's surface that was written (ss_raster_wrote -> ss_desk_wrote), and the old and the new rectangle of a window whose position, size, visibility or
 * layering changed, and, when the z-order changed, the rectangles of the windows from the first place that differs upwards. ss_desk_compose() brings the picture up to date and returns the rectangles that changed
 * since the previous call (at most SS_DESK_MAX_RECTS; overlapping rectangles are merged, and when there are more they are merged by the smallest growth). What was drawn again is compared with the picture
 * and only the pixels that DIFFER are reported (the bounding rectangle of each damaged rectangle's changes; none when nothing changed): an engine that writes the same pixels again, as the idle redraw of the
 * main form does once per frame, costs the browser nothing. The first call, a new screen size and ss_desk_resync() report the whole picture. Single guest thread (decision 0017).
 *
 * The whole file is always compiled (decision 0243); ss_raster.c reaches ss_desk_wrote through a weak reference, so a native link list without this file leaves it null. */
#ifndef SS_DESK_H
#define SS_DESK_H

#include <stdint.h>

#include "ss_ai.h"

#define SS_DESK_MAGIC 0x4b534544u      /* "DESK" as bytes 'D' 'E' 'S' 'K' */
#define SS_DESK_VERSION 1u
#define SS_DESK_MAX_RECTS 32u
#define SS_DESK_MAX_WINDOWS 64u        /* decisions 0385 and 0392: also the scene's table, which app/src/engine/desk-gl.ts reads with the same 64; a run with a 65th window to be drawn (visible, with a surface) stops by name; hidden windows do not count */
#define SS_DESK_BACKGROUND_R 5u
#define SS_DESK_BACKGROUND_G 7u
#define SS_DESK_BACKGROUND_B 10u

/* what the browser reads (little-endian 32-bit words from the linear memory; app/src/engine/desk.ts is the reader and app/test/unit/desk.test.ts pins the layout) */
typedef struct {
    int32_t x0, y0, x1, y1;             /* [x0, x1) x [y0, y1) on the picture */
} ss_desk_rect;

typedef struct {
    uint32_t magic, version;
    uint32_t width, height, stride;     /* pixels, pixels, bytes between two rows */
    uint32_t pixels;                    /* the address of the picture in the linear memory (allocated once, never moves; the memory's ArrayBuffer is replaced when the memory grows, the address stays) */
    uint32_t gen;                       /* +1 on every call of ss_desk_compose that returned a rectangle */
    uint32_t n_rects;                   /* the changed rectangles since the previous call */
    uint32_t n_windows;                 /* the windows drawn now */
    uint32_t flags;                     /* bit 0: the whole picture is new (the first call, or a lost picture) */
    uint32_t reserved[6];
    ss_desk_rect rects[SS_DESK_MAX_RECTS];
} ss_desk_state;

/* Brings the picture up to date and returns the state (always the same address). The rectangles are consumed: the next call reports only what changed after this one. */
const ss_desk_state *ss_desk_compose(void);

/* ss_raster.c calls this (a weak reference: a link list without ss_desk.c leaves it null) after the rectangle r of the surface of top-level window `lid` was written. The rectangle is in surface coordinates. */
void ss_desk_wrote(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1);
/* Records an in-place pixel scroll of destination rect [x0,x1)x[y0,y1) by (dx,dy) on top-level window `lid` for GPU-side shift; returns 1 if recorded, 0 if caller must fall back to ss_raster_wrote. */
int ss_desk_scrolled(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1, int64_t dx, int64_t dy);
/* Issue #1548: the number of ss_desk_wrote calls so far (the writes to the surfaces of the top-level windows, the same whether or not a pixel changed; the page reads it at the first idle, ss_g3_wrote_count). */
uint64_t ss_desk_wrote_count(void);
/* Issue #1548: the number of the first writes whose site is kept, and the address of record i (56 bytes: proc, ret, lid, msg, api[32]; NULL when i is not one of them). */
unsigned ss_desk_write_sites(void);
const void *ss_desk_write_site(unsigned i);

/* The picture itself, as a pointer of the host's width (ss_desk_state.pixels is the 32-bit address of the wasm build; a native test needs the full pointer). */
const uint8_t *ss_desk_picture(void);

/* The next call of ss_desk_compose reports the whole picture (the browser lost its copy: a lost canvas context). */
void ss_desk_resync(void);

/* A text line per window drawn at the last compose (lid, rectangle, layer, and since desk2 the window class name and title as printable ASCII), for the page's diagnostics (?debug=1) and for the tests; NUL-terminated, valid until the next compose. */
const char *ss_desk_describe(void);


/* ---- Decision 0240 (gpu1, PROVISIONAL): the SCENE (how the browser shows the desktop is decided by what it can do: app/src/engine/worker.ts makeDeskPresenter). The same window table, surfaces and layered state, but the compositor does not touch a pixel: it describes what is to be shown and the browser (a WebGL2 context in the
 * engine Worker, app/src/engine/desk-gl.ts) keeps one texture per top-level window and draws them, bottom to top. ss_desk_scene_mode(1) switches the runtime to it (ss_desk_compose is then not called; a test aid that needs the CPU picture
 * calls ss_desk_resync() + ss_desk_compose() and ss_desk_resync() again). What is described, all from the window table: for each window drawn (bottom first) its lid, the origin on the picture, the size of its surface, the address and stride of the
 * surface's pixels (B, G, R, X bytes, top-down), the layering (alpha, colour key, per-pixel alpha); and the rectangles of the surfaces that were written since the previous call (ss_raster_wrote -> ss_desk_wrote), one bounding rectangle per
 * window, or the whole surface for a window that is new, has another size, or after ss_desk_resync(). Moving, restacking, showing or hiding a window changes the description and uploads no pixel. */
#define SS_SCENE_MAGIC 0x4e454353u     /* "SCEN" */
#define SS_SCENE_VERSION 3u
#define SS_SCENE_MAX_WINDOWS SS_DESK_MAX_WINDOWS
#define SS_SCENE_MAX_UPDATES SS_DESK_MAX_WINDOWS
#define SS_SCENE_MAX_SCROLLS 16u
#define SS_SCENE_FLAG_WHOLE 1u         /* every window is described as new (the first call, a new screen size, ss_desk_resync()) */
#define SS_SCENE_FLAG_CHANGED 2u       /* a window appeared, went, moved, was resized, restacked or re-layered since the previous call */
#define SS_SCENE_LAYERED 8u            /* ss_scene_win.layer: the window is layered; with SS_SCENE_ALPHA / _KEY / _PREMUL the same meaning as in the compositor (LWA_ALPHA or UpdateLayeredWindow's constant alpha / LWA_COLORKEY / per-pixel alpha) */
#define SS_SCENE_HOSTED 32u            /* draw only in the browser window for detached_lid */
#define SS_SCENE_ALPHA 1u
#define SS_SCENE_GLASS 16u             /* ss_scene_win.layer, not layered (decision 0244, DwmExtendFrameIntoClientArea): outside the inner box (gx0, gy0, gx1, gy1) a pixel is a premultiplied ARGB over what is below (the fourth byte is A), inside it the window is opaque */
#define SS_SCENE_KEY 2u
#define SS_SCENE_PREMUL 4u

typedef struct {
    uint32_t lid, x, y, w, h;           /* x, y: the origin on the picture (int32 in two's complement); w, h: the surface */
    uint32_t bits, stride;              /* the address of the surface's pixels in the linear memory (valid until the next call) and the bytes between two rows */
    uint32_t layer, alpha, key;         /* SS_SCENE_*, the constant alpha (0..255), the colour key as 0x00BBGGRR from the window's COLORREF */
    uint32_t fresh;                     /* 1: the texture is to be (re)allocated with this size; the window's whole surface is in the updates */
    uint32_t detached_lid;            /* detached presentation root, even before a browser canvas is attached */
    int32_t gx0, gy0, gx1, gy1;         /* SS_SCENE_GLASS: the inner rectangle of the client area that the extended frame does not reach, in the window's own coordinates */
    int32_t cl, ct, cr, cb;             /* the box of the window region (SetWindowRgn), in the window's own coordinates, inside [0, w] x [0, h]; a pixel outside it is not drawn */
} ss_scene_win;
typedef struct { uint32_t lid; int32_t x0, y0, x1, y1; } ss_scene_upd;      /* [x0, x1) x [y0, y1) in the window's surface */
typedef struct { uint32_t lid; int32_t x0, y0, x1, y1, dx, dy; } ss_scene_scroll; /* destination [x0,x1)x[y0,y1) shifted from (x-dx, y-dy) */
typedef struct {
    uint32_t magic, version, width, height, gen, n_windows, n_updates, flags, background;   /* background: R, G, B in the low 24 bits */
    uint32_t n_scrolls;                 /* ordered GPU-side texture scroll ops applied before upd[] */
    uint32_t reserved[6];
    ss_scene_win win[SS_SCENE_MAX_WINDOWS];
    ss_scene_upd upd[SS_SCENE_MAX_UPDATES];
    ss_scene_scroll scrolls[SS_SCENE_MAX_SCROLLS];
} ss_scene;

/* 1: from now on the description is made by ss_desk_scene (and ss_desk_wrote only collects the rectangles); 0: the compositor of ss_desk_compose again. */
void ss_desk_scene_mode(int on);
int ss_desk_is_scene_mode(void);
/* Returns 1 when scene updates, layout changes, whole/resync flags, or screen dimensions require recomposing a scene frame. */
int ss_desk_scene_dirty(void);
/* Marks that top-level window geometry, visibility, z-order, layering, region, or drag overlay changed without a pixel write. */
void ss_desk_mark_dirty(void);
/* The description of the picture as the window table is now; the collected rectangles are consumed. Always the same address. */
const ss_scene *ss_desk_scene(void);

/* One colour byte of a premultiplied over (BLENDFUNCTION, AC_SRC_ALPHA: ss_desk.c over_premul for the picture, msimg32!AlphaBlend in ss_gdi.c for a DC): c the source byte, d the destination byte, a the source
 * alpha and sca the SourceConstantAlpha (0..255). Dst' = (c * sca * 255 + d * (255 * 255 - a * sca) + 32512) / (255 * 255), the Src = Src * SCA / 255 of the page followed by Dst = Src + (1 - Src.A) * Dst evaluated with one
 * rounding; clamped at 255 (a colour above its alpha, which the guest must not make, adds light). */
static inline SS_AI uint32_t ss_desk_over_premul_byte(uint32_t c, uint32_t d, uint32_t a, uint32_t sca)
{
    uint32_t v = (c * sca * 255u + d * (65025u - a * sca) + 32512u) / 65025u;

    return v > 255u ? 255u : v;
}

#endif
