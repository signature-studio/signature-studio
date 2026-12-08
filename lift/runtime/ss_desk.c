/* Decision 0223 (desk1, PROVISIONAL): the desktop compositor. See ss_desk.h for what it reads, what it draws and the sentences of Microsoft Learn it follows (docs/decisions/0223-desktop-compositor.md has the quotations and
 * the choices without a source, S-desk-*). It does not decide anything about windows; it draws what the window table says, bottom to top, on the one picture of the virtual screen.
 *
 * Linked by the wasm build (decision 0243: always built; ss_raster.c reaches it through a weak reference, so a native link list without this file works). The build must also compile this file with optimisation (RT_O2_FILES="ss_desk"): the runtime's default -O0 makes the pixel loops about ten times slower. */

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#else
#define EMSCRIPTEN_KEEPALIVE
#endif

#include "ss_class.h"
#include "ss_desk.h"
#include "ss_env.h"
#include "ss_imagelist.h"
#include "ss_input.h"
#include "ss_layered.h"
#include "ss_monitor.h"
#include "ss_raster.h"
#include "ss_screen.h"
#include "ss_win.h"

/* weak: a unit-test link of this file with a stub window table that has no frame margins and no window regions still links (decision 0244) */
int ss_win_frame_margins(uint64_t hwnd, int32_t m[4]) __attribute__((weak));
int ss_win_window_region_box(uint64_t hwnd, int32_t *l, int32_t *t, int32_t *r, int32_t *b) __attribute__((weak));
int ss_win_has_unc_paint(void) __attribute__((weak));
int ss_win_paint_active(void) __attribute__((weak));
int ss_il_drag_overlay(int32_t *x, int32_t *y, uint32_t *alpha, const ss_rsurf **surf) __attribute__((weak));
uint32_t ss_win_detached_group(uint64_t hwnd, int *hosted) __attribute__((weak));

/* the size of the virtual screen as ss_desk_scene took it (ss_screen.h, decision 0212: a value of the run, and it can change while the engine runs); the origin of the screen is (SS_MONITOR_LEFT, SS_MONITOR_TOP).
 * The picture (ss_desk_compose) has the size it was allocated with, PW_ x PH_: the scene may take a new size before a compose follows (Issue #1541), and the picture must not be written with the scene's size. */
static uint32_t W_, H_;
static uint32_t PW_, PH_;
#define LF_ALPHA 1u            /* the layer words of ss_layered_info as the page-side table gave them (decision 0145): alpha is to be applied */
#define LF_KEY 2u              /* a colour key */
#define LF_PREMUL 4u           /* the fourth byte is a premultiplied alpha */
#define LF_GLASS 8u            /* decision 0244: the frame of the window is extended into its client area (DwmExtendFrameIntoClientArea): outside the inner rectangle the fourth byte is a premultiplied alpha */

typedef struct {
    uint32_t lid;
    uint32_t detached_lid;
    int hosted;
    int32_t x, y;                       /* the window's origin on the screen */
    uint32_t w, h;                      /* the size of its surface */
    uint32_t layered, lflags, alpha, key;
    uint32_t style;                     /* the window style (WS_THICKFRAME 0x00040000 and the others): ss_desk_describe only, for the cursor measurement (tools/cursor) */
    int32_t cl, ct, cr, cb;             /* decision 0244: the box of the window region (SetWindowRgn) in the window's own coordinates, inside [0, w] x [0, h]; the whole window when it has none */
    int32_t gx0, gy0, gx1, gy1;         /* decision 0244, LF_GLASS: the inner rectangle of the client area that the extended frame does not reach (the fourth byte is not read there); empty for the sheet of glass */
    const ss_rsurf *surf;
    uint64_t hwnd;                      /* decision 0322: ss_desk_describe (diagnostics only) reads the class name and the title through it when it is called, not at every compose */
} dwin;

static uint32_t *pic;                   /* the picture, R G B A bytes */
static dwin cur[SS_DESK_MAX_WINDOWS], prev[SS_DESK_MAX_WINDOWS];
static unsigned ncur, nprev;
static ss_desk_state st;
static ss_desk_rect dmg[SS_DESK_MAX_RECTS];      /* what must be drawn again */
static unsigned ndmg;
static ss_desk_rect out[SS_DESK_MAX_RECTS];      /* what really changed, to be reported */
static unsigned nout;
static uint32_t *scratch;                          /* a rectangle drawn before it is compared with the picture */
static size_t scratch_px;
static int need_full = 1;
/* #1358: the child windows of the window table are appended to the description ("child lid ..." lines, ss_win.c ss_win_child_lines); weak: a link without ss_win.c has none */
unsigned ss_win_child_lines(char *out, size_t cap) __attribute__((weak));
#define DESK_CHILD_TEXT_MAX 262144u
static char desc[SS_DESK_MAX_WINDOWS * 300u + 64u + DESK_CHILD_TEXT_MAX];

static int64_t imin(int64_t a, int64_t b) { return a < b ? a : b; }
static int64_t imax(int64_t a, int64_t b) { return a > b ? a : b; }

static int rect_touch(const ss_desk_rect *a, const ss_desk_rect *b) { return a->x0 <= b->x1 && b->x0 <= a->x1 && a->y0 <= b->y1 && b->y0 <= a->y1; }
static int rect_in(const ss_desk_rect *a, const ss_desk_rect *b) { return a->x0 >= b->x0 && a->y0 >= b->y0 && a->x1 <= b->x1 && a->y1 <= b->y1; }
static ss_desk_rect rect_union(const ss_desk_rect *a, const ss_desk_rect *b)
{
    ss_desk_rect u = { a->x0 < b->x0 ? a->x0 : b->x0, a->y0 < b->y0 ? a->y0 : b->y0, a->x1 > b->x1 ? a->x1 : b->x1, a->y1 > b->y1 ? a->y1 : b->y1 };

    return u;
}
static int64_t rect_area(const ss_desk_rect *r) { return (int64_t)(r->x1 - r->x0) * (r->y1 - r->y0); }

/* adds a rectangle (in picture coordinates, clipped to the picture) to a list of at most SS_DESK_MAX_RECTS: one inside another is dropped, rectangles that touch are merged when little is added, and when the list is full the pair that grows least is merged */
static void list_add(ss_desk_rect *list, unsigned *n, int64_t x0, int64_t y0, int64_t x1, int64_t y1)
{
    ss_desk_rect r;
    unsigned i;

    x0 = imax(x0, 0);
    y0 = imax(y0, 0);
    x1 = imin(x1, (int64_t)PW_);
    y1 = imin(y1, (int64_t)PH_);
    if (x0 >= x1 || y0 >= y1) return;
    r.x0 = (int32_t)x0;
    r.y0 = (int32_t)y0;
    r.x1 = (int32_t)x1;
    r.y1 = (int32_t)y1;
    for (i = 0; i < *n; i++)
        if (rect_in(&r, &list[i])) return;
    for (i = 0; i < *n;) {
        if (rect_in(&list[i], &r)) list[i] = list[--*n];
        else i++;
    }
    for (i = 0; i < *n; i++)
        if (rect_touch(&r, &list[i])) {
            ss_desk_rect u = rect_union(&r, &list[i]);

            /* merge only when little is added: two touching rectangles whose union is much larger than both stay apart */
            if (rect_area(&u) <= (rect_area(&r) + rect_area(&list[i])) * 5 / 4) {
                list[i] = list[--*n];
                list_add(list, n, u.x0, u.y0, u.x1, u.y1);
                return;
            }
        }
    if (*n == SS_DESK_MAX_RECTS) {
        unsigned bi = 0;
        int64_t best = -1;

        for (i = 0; i < *n; i++) {
            ss_desk_rect u = rect_union(&r, &list[i]);
            int64_t grow = rect_area(&u) - rect_area(&list[i]);

            if (best < 0 || grow < best) {
                best = grow;
                bi = i;
            }
        }
        {
            ss_desk_rect u = rect_union(&r, &list[bi]);

            list[bi] = list[--*n];
            list_add(list, n, u.x0, u.y0, u.x1, u.y1);
        }
        return;
    }
    list[(*n)++] = r;
}

static void damage_add(int64_t x0, int64_t y0, int64_t x1, int64_t y1) { list_add(dmg, &ndmg, x0, y0, x1, y1); }

static void damage_win(const dwin *w) { damage_add(w->x - SS_MONITOR_LEFT, w->y - SS_MONITOR_TOP, (int64_t)w->x - SS_MONITOR_LEFT + w->w, (int64_t)w->y - SS_MONITOR_TOP + w->h); }

static const dwin *find_in(const dwin *list, unsigned n, uint32_t lid)
{
    for (unsigned i = 0; i < n; i++)
        if (list[i].lid == lid) return &list[i];
    return NULL;
}

static int scene_on;                    /* decision 0240: ss_desk_scene_mode(1) */
static void scene_wrote(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1);

static uint64_t wrote_calls;

uint64_t ss_desk_wrote_count(void)
{
    return wrote_calls;
}

/* Issue #1548 (diagnostic; decides nothing): the first SS_WRITE_SITES writes, each with the window procedure, the message and the API of the dispatch that makes it, the guest's return address of that API
 * (ss_win.c ss_win_wrote_site), and the window. The page reads them at the first idle (lift/harness/sigengine_idle.c ss_g3_write_site). A record is 56 bytes: proc, ret, lid, msg, api[32]. */
#define SS_WRITE_SITES 10
typedef struct { uint64_t proc; uint64_t ret; uint32_t lid; uint32_t msg; char api[32]; } write_site;
static write_site wsites[SS_WRITE_SITES];
static unsigned wsite_n;
void ss_win_wrote_site(uint64_t *proc, uint32_t *msg, const char **api, uint64_t *ret) __attribute__((weak));

unsigned ss_desk_write_sites(void)
{
    return wsite_n;
}

const void *ss_desk_write_site(unsigned i)
{
    return i < wsite_n ? &wsites[i] : NULL;
}

void ss_desk_wrote(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1)
{
    const dwin *w;

    wrote_calls++;
    if (wsite_n < SS_WRITE_SITES && ss_win_wrote_site) {
        write_site *s = &wsites[wsite_n++];
        const char *a = "";

        ss_win_wrote_site(&s->proc, &s->msg, &a, &s->ret);
        s->lid = lid;
        strncpy(s->api, a, sizeof s->api - 1);
        s->api[sizeof s->api - 1] = 0;
    }
    if (scene_on) {
        scene_wrote(lid, x0, y0, x1, y1);
        return;
    }
    w = find_in(prev, nprev, lid);

    if (!w) return;                     /* not drawn at the last compose: the whole window is damaged when it appears */
    x0 = imax(x0, 0);
    y0 = imax(y0, 0);
    x1 = imin(x1, (int64_t)w->w);
    y1 = imin(y1, (int64_t)w->h);
    if (x0 >= x1 || y0 >= y1) return;
    damage_add(x0 + w->x - SS_MONITOR_LEFT, y0 + w->y - SS_MONITOR_TOP, x1 + w->x - SS_MONITOR_LEFT, y1 + w->y - SS_MONITOR_TOP);
}

EMSCRIPTEN_KEEPALIVE void ss_desk_resync(void) { need_full = 1; }

/* ---- pixels ---- */
static uint32_t div255(uint32_t x) { x += 128u; return (x + (x >> 8)) >> 8; }

/* BGRX (bytes B, G, R, X) -> R, G, B, 255 */
static uint32_t bgrx_to_rgba(uint32_t p) { return 0xFF000000u | ((p >> 16) & 0xFFu) | (p & 0xFF00u) | ((p & 0xFFu) << 16); }

/* One pixel of a premultiplied B, G, R, A source over the destination d: UpdateLayeredWindow / AC_SRC_ALPHA ("Src = Src * SCA / 255" in all four channels, then "Dst = Src + (1 - Src.A) * Dst": BLENDFUNCTION) evaluated with one
 * rounding to the nearest integer over 255 * 255 (the table of docs/decisions/0244-translucent-windows.md): Dst' = (C * SCA * 255 + Dst * (255 * 255 - A * SCA) + 32512) / (255 * 255), each channel clamped at 255 (a source with a colour
 * above its alpha, which the guest must not make, adds light). A pixel with A = 0 and no colour leaves d as it is (the formula gives d exactly). The result is opaque (the picture has A = 255). */
static uint32_t over_premul(uint32_t p, uint32_t d, uint32_t sca)
{
    uint32_t b = p & 0xFFu, g = (p >> 8) & 0xFFu, r = (p >> 16) & 0xFFu, a = p >> 24, k, o, v;

    if (a == 0 && (b | g | r) == 0) return d;
    k = 65025u - a * sca;
    v = (r * sca * 255u + (d & 0xFFu) * k + 32512u) / 65025u;
    o = v > 255u ? 255u : v;
    v = (g * sca * 255u + ((d >> 8) & 0xFFu) * k + 32512u) / 65025u;
    o |= (v > 255u ? 255u : v) << 8;
    v = (b * sca * 255u + ((d >> 16) & 0xFFu) * k + 32512u) / 65025u;
    o |= (v > 255u ? 255u : v) << 16;
    return 0xFF000000u | o;
}

/* the rectangle [x0, x1) x [y0, y1) of the picture, of window w (already clipped to the window, to its window region and to the picture) */
static void draw_rect(uint32_t *base, int32_t stride, int32_t ox, int32_t oy, const dwin *w, int32_t x0, int32_t y0, int32_t x1, int32_t y1)
{
    const ss_rsurf *s = w->surf;
    int32_t sx = x0 - (w->x - SS_MONITOR_LEFT), sy = y0 - (w->y - SS_MONITOR_TOP);
    uint32_t alpha = (w->lflags & LF_ALPHA) ? (w->alpha & 0xFFu) : 255u;
    int keyed = w->layered && (w->lflags & LF_KEY) != 0;
    int premul = w->layered && (w->lflags & LF_PREMUL) != 0;
    int glass = !w->layered && (w->lflags & LF_GLASS) != 0;
    uint32_t kr = w->key & 0xFFu, kg = (w->key >> 8) & 0xFFu, kb = (w->key >> 16) & 0xFFu;

    for (int32_t y = y0; y < y1; y++, sy++) {
        const uint32_t *src = (const uint32_t *)(const void *)(s->bits + (uint64_t)sy * s->stride) + sx;
        uint32_t *dst = base + (int64_t)(y - oy) * stride + (x0 - ox);
        int32_t n = x1 - x0;

        if (glass) {
            /* decision 0244: the extended frame (Learn DwmExtendFrameIntoClientArea: "the client area is rendered as a solid surface with no window border"; DWM custom frame: "the regions underlying each of the extended frame's sides must have
             * pixel data with an alpha value of 0" to show the frame): outside the inner rectangle the pixel is a premultiplied ARGB over what is below, inside it the window is opaque as any other window. UNOFFICIAL: how a partial alpha is
             * composed (the pages do not say; the formula of UpdateLayeredWindow, which the page of DwmEnableBlurBehindWindow points to with "The alpha values in the window are honored"). */
            int inner_row = sy >= w->gy0 && sy < w->gy1;

            for (int32_t i = 0; i < n; i++) {
                int32_t wx = sx + i;

                if (inner_row && wx >= w->gx0 && wx < w->gx1) dst[i] = bgrx_to_rgba(src[i]);
                else dst[i] = over_premul(src[i], dst[i], 255u);
            }
        } else if (!w->layered || (alpha == 255u && !keyed && !premul)) {
            for (int32_t i = 0; i < n; i++) dst[i] = bgrx_to_rgba(src[i]);
        } else if (premul) {
            for (int32_t i = 0; i < n; i++) dst[i] = over_premul(src[i], dst[i], alpha);
        } else {
            /* SetLayeredWindowAttributes: LWA_COLORKEY makes the pixels of the key transparent; LWA_ALPHA: Dst = Src * bAlpha / 255 + Dst * (1 - bAlpha / 255) */
            for (int32_t i = 0; i < n; i++) {
                uint32_t p = src[i], b = p & 0xFFu, g = (p >> 8) & 0xFFu, r = (p >> 16) & 0xFFu, d = dst[i];

                if (keyed && r == kr && g == kg && b == kb) continue;
                if (alpha == 255u) {
                    dst[i] = 0xFF000000u | r | (g << 8) | (b << 16);
                } else {
                    uint32_t ia = 255u - alpha;

                    dst[i] = 0xFF000000u | div255(r * alpha + (d & 0xFFu) * ia) | (div255(g * alpha + ((d >> 8) & 0xFFu) * ia) << 8) | (div255(b * alpha + ((d >> 16) & 0xFFu) * ia) << 16);
                }
            }
        }
    }
}

/* The one rule of 'report only what differs' (the trim of decision 0223, which the scene of decision 0240 shares): in one row, the span [*a, *b) narrowed to its first and its last pixel where `old` and `neu` differ; `old` takes the new
 * pixels there. 0: the row is the same (nothing changes, nothing is reported). Used by paint() on the compositor's picture and by sh_trim() on the scene's copy of a window's surface. */
typedef uint64_t ss_v2u64 __attribute__((vector_size(16), aligned(1)));

static int trim_row(uint32_t *old, const uint32_t *neu, int32_t *a, int32_t *b)
{
    int32_t x0 = *a, x1 = *b;

    if (x0 >= x1) return 0;
    while (x0 + 16 <= x1) {
        ss_v2u64 o0, n0, o1, n1, o2, n2, o3, n3, d;

        memcpy(&o0, old + x0, 16u);
        memcpy(&n0, neu + x0, 16u);
        memcpy(&o1, old + x0 + 4, 16u);
        memcpy(&n1, neu + x0 + 4, 16u);
        memcpy(&o2, old + x0 + 8, 16u);
        memcpy(&n2, neu + x0 + 8, 16u);
        memcpy(&o3, old + x0 + 12, 16u);
        memcpy(&n3, neu + x0 + 12, 16u);
        d = (o0 ^ n0) | (o1 ^ n1) | (o2 ^ n2) | (o3 ^ n3);
        if ((d[0] | d[1]) != 0u) break;
        x0 += 16;
    }
    while (x0 + 4 <= x1) {
        ss_v2u64 o, n, d;

        memcpy(&o, old + x0, 16u);
        memcpy(&n, neu + x0, 16u);
        d = o ^ n;
        if ((d[0] | d[1]) != 0u) break;
        x0 += 4;
    }
    while (x0 < x1 && old[x0] == neu[x0]) x0++;
    if (x0 == x1) return 0;
    while (x1 - 16 >= x0) {
        ss_v2u64 o0, n0, o1, n1, o2, n2, o3, n3, d;

        memcpy(&o0, old + x1 - 16, 16u);
        memcpy(&n0, neu + x1 - 16, 16u);
        memcpy(&o1, old + x1 - 12, 16u);
        memcpy(&n1, neu + x1 - 12, 16u);
        memcpy(&o2, old + x1 - 8, 16u);
        memcpy(&n2, neu + x1 - 8, 16u);
        memcpy(&o3, old + x1 - 4, 16u);
        memcpy(&n3, neu + x1 - 4, 16u);
        d = (o0 ^ n0) | (o1 ^ n1) | (o2 ^ n2) | (o3 ^ n3);
        if ((d[0] | d[1]) != 0u) break;
        x1 -= 16;
    }
    while (x1 - 4 >= x0) {
        ss_v2u64 o, n, d;

        memcpy(&o, old + x1 - 4, 16u);
        memcpy(&n, neu + x1 - 4, 16u);
        d = o ^ n;
        if ((d[0] | d[1]) != 0u) break;
        x1 -= 4;
    }
    while (x1 > x0 && old[x1 - 1] == neu[x1 - 1]) x1--;
    memcpy(old + x0, neu + x0, (size_t)(x1 - x0) * 4u);
    *a = x0;
    *b = x1;
    return 1;
}

/* Draws the rectangle (the background, then the windows from the bottom) into a scratch rectangle, compares it with the picture and copies what differs. The bounding rectangle of the changed pixels is added to the
 * report; a rectangle in which nothing changed is not reported. `whole`: the report is the rectangle itself (the first call, a new screen size, a browser that lost its copy). The browser is told what it must
 * put on its canvas: an engine that draws the same pixels again (it does, once per frame, an idle redraw) costs the browser nothing. */
static void paint(const ss_desk_rect *r, int whole)
{
    const uint32_t bg = 0xFF000000u | SS_DESK_BACKGROUND_R | (SS_DESK_BACKGROUND_G << 8) | (SS_DESK_BACKGROUND_B << 16);
    int32_t w = r->x1 - r->x0, h = r->y1 - r->y0, cx0 = w, cy0 = h, cx1 = 0, cy1 = 0;
    size_t need = (size_t)w * (size_t)h;

    if (need > scratch_px) {
        free(scratch);
        scratch = (uint32_t *)malloc(need * 4u);
        scratch_px = scratch ? need : 0;
        if (!scratch) return;
    }
    for (size_t i = 0; i < need; i++) scratch[i] = bg;
    for (unsigned k = 0; k < ncur; k++) {
        const dwin *wd = &cur[k];
        int64_t wx0 = (int64_t)wd->x - SS_MONITOR_LEFT, wy0 = (int64_t)wd->y - SS_MONITOR_TOP;
        int64_t x0 = imax(r->x0, wx0 + wd->cl), y0 = imax(r->y0, wy0 + wd->ct), x1 = imin(r->x1, wx0 + wd->cr), y1 = imin(r->y1, wy0 + wd->cb);   /* decision 0244: inside the window region only */

        if (x0 >= x1 || y0 >= y1) continue;
        draw_rect(scratch, w, r->x0, r->y0, wd, (int32_t)x0, (int32_t)y0, (int32_t)x1, (int32_t)y1);
    }
    for (int32_t y = 0; y < h; y++) {
        uint32_t *row = pic + (int64_t)(r->y0 + y) * PW_ + r->x0;
        const uint32_t *nw = scratch + (size_t)y * (size_t)w;
        int32_t a = 0, b = w;

        if (!trim_row(row, nw, &a, &b)) continue;
        if (a < cx0) cx0 = a;
        if (b > cx1) cx1 = b;
        if (y < cy0) cy0 = y;
        cy1 = y + 1;
    }
    if (whole) list_add(out, &nout, r->x0, r->y0, r->x1, r->y1);
    else if (cx0 < cx1) list_add(out, &nout, r->x0 + cx0, r->y0 + cy0, r->x0 + cx1, r->y0 + cy1);
}

/* ---- the window table, read ---- */
static int same_win(const dwin *a, const dwin *b)
{
    return a->x == b->x && a->y == b->y && a->w == b->w && a->h == b->h && a->layered == b->layered && a->lflags == b->lflags && a->alpha == b->alpha && a->key == b->key && a->surf == b->surf
        && a->cl == b->cl && a->ct == b->ct && a->cr == b->cr && a->cb == b->cb && a->gx0 == b->gx0 && a->gy0 == b->gy0 && a->gx1 == b->gx1 && a->gy1 == b->gy1
        && a->detached_lid == b->detached_lid && a->hosted == b->hosted;
}

/* UTF-16 units -> printable ASCII for the text of ss_desk_describe: a unit outside 0x20..0x7e, and the quote and the backslash, become '?' (a test reads the line back with a regular expression) */
static void ascii_of(char *out, size_t cap, const uint16_t *u, size_t n)
{
    size_t i;

    for (i = 0; i < n && i + 1 < cap; i++) out[i] = (u[i] >= 0x20u && u[i] <= 0x7eu && u[i] != '"' && u[i] != '\\') ? (char)u[i] : '?';
    out[i] = 0;
}

static void names_of(uint64_t hwnd, char *cls, size_t cls_cap, char *title, size_t title_cap)
{
    ss_win_view wv;
    uint16_t nm[SS_CLASS_NAME_MAX_UNITS + 1], nl = 0;

    cls[0] = 0;
    title[0] = 0;
    if (!ss_win_get(hwnd, &wv)) return;
    ascii_of(title, title_cap, wv.text, wv.text_len < SS_WIN_TEXT_MAX_UNITS ? wv.text_len : SS_WIN_TEXT_MAX_UNITS);
    if (ss_class_name_of(wv.atom, nm, &nl)) ascii_of(cls, cls_cap, nm, nl);
}

/* decision 0392: the window list of ss_win_input_toplevels holds at most this many top-level windows (ss_win.c SIB_MAX, 4096, its one limit); a list of this length may have been cut, so it stops by name */
#define DESK_LIST_MAX 4096u

static void gather(int scene)
{
    static uint64_t hs[DESK_LIST_MAX];
    unsigned n = ss_win_input_toplevels(hs, DESK_LIST_MAX);

    /* decision 0392: every live top-level window is read, hidden ones too (they are not drawn and do not count); the 65th window to be drawn stops the run below, before it is stored */
    if (n >= DESK_LIST_MAX) ss_stop("ss_desk_gather", "the top-level windows reach the limit of the window list (4096): a window past it would be left out (decision 0392)");
    ncur = 0;
    for (unsigned k = n; k-- > 0;) {    /* the list is top first: the picture is drawn from the bottom */
        ss_win_iview v;
        ss_layered_info li;
        const ss_rsurf *s;
        dwin nw, *w = &nw;              /* built here; stored in cur[] only when the window is drawn */

        if (!ss_win_input_view(hs[k], &v) || !v.visible) continue;
        s = ss_raster_surface_peek(v.lid);
        if (!s || !s->bits || s->bpp != 32 || s->width == 0 || s->height == 0) continue;
        memset(w, 0, sizeof *w);
        if (ss_win_detached_group) w->detached_lid = ss_win_detached_group(hs[k], &w->hosted);
        if (!scene && w->hosted) continue;
        w->lid = v.lid;
        w->hwnd = hs[k];
        w->x = v.ox;
        w->y = v.oy;
        w->w = s->width;
        w->h = s->height;
        w->style = v.style;
        w->surf = s;
        if (ss_layered_query(hs[k], &li)) {
            if (li.mode == SS_LAYER_NONE) continue;    /* "the layered window will not become visible until" a call of UpdateLayeredWindow or SetLayeredWindowAttributes */
            w->layered = 1;
            w->alpha = li.alpha & 0xFFu;
            if (li.mode == SS_LAYER_ULW || (li.mode == SS_LAYER_SLWA && (li.lwa_flags & SS_LWA_ALPHA))) w->lflags |= LF_ALPHA;
            if (li.mode == SS_LAYER_SLWA && (li.lwa_flags & SS_LWA_COLORKEY)) {
                w->lflags |= LF_KEY;
                w->key = li.colorkey & 0xFFFFFFu;
            }
            if (li.mode == SS_LAYER_ULW && li.per_pixel) w->lflags |= LF_PREMUL;
        } else {
            int32_t m[4];

            /* decision 0244: DwmExtendFrameIntoClientArea. A negative margin is the sheet of glass (the page's own example is MARGINS {-1}): the whole window is the extended frame; otherwise the frame is the strips of the margins. */
            if (ss_win_frame_margins && ss_win_frame_margins(hs[k], m)) {
                int64_t iw = (int64_t)w->w, ih = (int64_t)w->h;

                w->lflags |= LF_GLASS;
                if (m[0] < 0 || m[1] < 0 || m[2] < 0 || m[3] < 0) {
                    w->gx0 = w->gy0 = w->gx1 = w->gy1 = 0;
                } else {
                    w->gx0 = (int32_t)imin(m[0], iw);
                    w->gy0 = (int32_t)imin(m[2], ih);
                    w->gx1 = (int32_t)imax(iw - m[1], w->gx0);
                    w->gy1 = (int32_t)imax(ih - m[3], w->gy0);
                }
            }
        }
        w->cl = 0;
        w->ct = 0;
        w->cr = (int32_t)w->w;
        w->cb = (int32_t)w->h;
        {
            int32_t l, t, r, b;

            /* decision 0244: SetWindowRgn, Learn: "The system does not display any portion of a window that lies outside of the window region". The region is in the coordinates of the window, whose upper-left corner is the origin of its surface. */
            if (ss_win_window_region_box && ss_win_window_region_box(hs[k], &l, &t, &r, &b)) {
                w->cl = (int32_t)imax(0, imin(l, (int64_t)w->w));
                w->ct = (int32_t)imax(0, imin(t, (int64_t)w->h));
                w->cr = (int32_t)imax(w->cl, imin(r, (int64_t)w->w));
                w->cb = (int32_t)imax(w->ct, imin(b, (int64_t)w->h));
            }
        }
        if (ncur == SS_DESK_MAX_WINDOWS) ss_stop("ss_desk_gather", "more than 64 windows are drawn (SS_DESK_MAX_WINDOWS): the compositor and the scene hold 64 (decision 0392)");
        cur[ncur++] = nw;
    }
    if (ss_il_drag_overlay) {
        int32_t ox = 0, oy = 0;
        uint32_t oa = 255u;
        const ss_rsurf *os = NULL;

        if (ss_il_drag_overlay(&ox, &oy, &oa, &os) && os && os->bits && os->bpp == 32 && os->width > 0 && os->height > 0 && ncur < SS_DESK_MAX_WINDOWS) {
            dwin *dw = &cur[ncur++];

            memset(dw, 0, sizeof *dw);
            dw->lid = SS_DESK_DRAG_LID;
            dw->x = ox;
            dw->y = oy;
            dw->w = os->width;
            dw->h = os->height;
            dw->layered = 1u;
            dw->lflags = LF_ALPHA | LF_PREMUL;
            dw->alpha = oa & 0xFFu;
            dw->cl = 0;
            dw->ct = 0;
            dw->cr = (int32_t)os->width;
            dw->cb = (int32_t)os->height;
            dw->surf = os;
            dw->hwnd = 0;
        }
    }
}

static void diff_damage(void)
{
    unsigned first = 0;

    for (unsigned i = 0; i < ncur; i++) {
        const dwin *p = find_in(prev, nprev, cur[i].lid);

        if (!p) damage_win(&cur[i]);
        else if (!same_win(p, &cur[i])) {
            damage_win(p);
            damage_win(&cur[i]);
        }
    }
    for (unsigned i = 0; i < nprev; i++)
        if (!find_in(cur, ncur, prev[i].lid)) damage_win(&prev[i]);
    while (first < ncur && first < nprev && cur[first].lid == prev[first].lid) first++;
    if (first < ncur || first < nprev) {
        /* the z-order changed from this place upwards: every window from here on may be drawn over another in a new way */
        for (unsigned i = first; i < ncur; i++) damage_win(&cur[i]);
        for (unsigned i = first; i < nprev; i++) damage_win(&prev[i]);
    }
}

static void build_desc(void)
{
    char *d = desc;
    unsigned i;

    *d = 0;
    for (i = 0; i < ncur; i++) {
        char gl[40] = "", rg[56] = "", cn[48], tt[80];

        if (cur[i].hwnd == 0) continue;
        names_of(cur[i].hwnd, cn, sizeof cn, tt, sizeof tt);

        /* decision 0244: the words of the extended frame (the inner rectangle the frame does not reach) and of the window region, with the other layer words: the line still ends with the class and the title */
        if (cur[i].lflags & LF_GLASS) snprintf(gl, sizeof gl, " glass(%d,%d,%d,%d)", cur[i].gx0, cur[i].gy0, cur[i].gx1, cur[i].gy1);
        if (cur[i].cl != 0 || cur[i].ct != 0 || cur[i].cr != (int32_t)cur[i].w || cur[i].cb != (int32_t)cur[i].h) snprintf(rg, sizeof rg, " region(%d,%d,%d,%d)", cur[i].cl, cur[i].ct, cur[i].cr, cur[i].cb);
        {
            size_t rem = sizeof desc - (size_t)(d - desc);
            int n = snprintf(d, rem, "lid %u at (%d, %d) %ux%u style 0x%08x%s%s%s%s%s%s alpha %u key %06x class \"%s\" title \"%s\"\n", cur[i].lid, cur[i].x, cur[i].y, cur[i].w, cur[i].h, cur[i].style, cur[i].layered ? " layered" : "", (cur[i].lflags & LF_PREMUL) ? " premultiplied" : "",
                             (cur[i].lflags & LF_ALPHA) ? " alpha" : "", (cur[i].lflags & LF_KEY) ? " key" : "", gl, rg, cur[i].alpha, cur[i].key, cn, tt);

            if (n < 0 || (size_t)n >= rem) {
                d = desc + sizeof desc - 1u;
                break;
            }
            d += (size_t)n;
        }
        if ((size_t)(d - desc) >= sizeof desc - 300u) break;
    }
    if (ss_win_child_lines && (size_t)(d - desc) < sizeof desc) ss_win_child_lines(d, sizeof desc - (size_t)(d - desc));
}

EMSCRIPTEN_KEEPALIVE const ss_desk_state *ss_desk_compose(void)
{
    unsigned i;
    int whole = 0;

    if (!pic || PW_ != ss_screen_w() || PH_ != ss_screen_h()) {
        /* the first call, or the screen changed size (also when ss_desk_scene took the new size before): a new picture (the old one is not kept: the whole picture is reported), no window is known to have been drawn on it */
        free(pic);
        pic = NULL;
        PW_ = ss_screen_w();
        PH_ = ss_screen_h();
        pic = (uint32_t *)calloc((size_t)PW_ * PH_, 4u);
        if (!pic) return NULL;
        need_full = 1;
        nprev = 0;
        ndmg = 0;
    }
    st.magic = SS_DESK_MAGIC;
    st.version = SS_DESK_VERSION;
    st.width = PW_;
    st.height = PH_;
    st.stride = PW_ * 4u;
    st.pixels = (uint32_t)(uintptr_t)pic;
    gather(0);
    diff_damage();
    if (need_full) {
        ndmg = 0;
        damage_add(0, 0, PW_, PH_);
        st.flags = 1u;
        whole = 1;
        need_full = 0;
    } else {
        st.flags = 0;
    }
    nout = 0;
    for (i = 0; i < ndmg; i++) paint(&dmg[i], whole);
    st.n_rects = nout;
    memcpy(st.rects, out, nout * sizeof out[0]);
    if (nout) st.gen++;
    ndmg = 0;
    st.n_windows = ncur;
    memcpy(prev, cur, ncur * sizeof cur[0]);
    nprev = ncur;
    return &st;
}

EMSCRIPTEN_KEEPALIVE const char *ss_desk_describe(void)
{
    build_desc();
    return desc;
}

const uint8_t *ss_desk_picture(void) { return (const uint8_t *)(const void *)pic; }

/* ---- Decision 0240 (gpu1): the scene (ss_desk.h) ---- */
static ss_scene sc;
#define SCENE_WIN_MAX_RECTS 16u
typedef struct {
    uint32_t lid;
    unsigned n;
    ss_desk_rect r[SCENE_WIN_MAX_RECTS];
} su_entry;
static su_entry su_list[SS_SCENE_MAX_WINDOWS];
static unsigned n_su;
static ss_scene_scroll pend_scrolls[SS_SCENE_MAX_SCROLLS];
static unsigned n_pend_scrolls;
static int scene_whole = 1;
static int scene_layout_dirty = 1;
/* What the browser holds of each window's surface, byte for byte (B, G, R, X as the surface has them): a written rectangle whose pixels are the ones the browser already has is not reported (the idle redraw of the main form writes
 * the same pixels again once per frame; the CPU compositor drops those the same way, by comparing with its picture). One copy per window of the scene, made when the window is new or has another size. */
static uint32_t sh_lid[SS_SCENE_MAX_WINDOWS];
static uint32_t *sh_px[SS_SCENE_MAX_WINDOWS];
static uint32_t sh_w[SS_SCENE_MAX_WINDOWS], sh_h[SS_SCENE_MAX_WINDOWS];
static unsigned n_sh;

static unsigned sh_find(uint32_t lid)
{
    unsigned i;

    for (i = 0; i < n_sh; i++)
        if (sh_lid[i] == lid) return i;
    return n_sh;
}
static void sh_drop(unsigned i)
{
    free(sh_px[i]);
    n_sh--;
    sh_lid[i] = sh_lid[n_sh];
    sh_px[i] = sh_px[n_sh];
    sh_w[i] = sh_w[n_sh];
    sh_h[i] = sh_h[n_sh];
}
/* the shadow of a window: made (and filled from the surface) when it does not exist or has another size; 1 when it was made now (the whole surface is to be sent), 0 when it was there, -1 when there is no memory */
static int sh_get(const dwin *c, uint32_t **out)
{
    unsigned i = sh_find(c->lid);
    uint32_t y;

    if (i < n_sh && sh_w[i] == c->w && sh_h[i] == c->h) {
        *out = sh_px[i];
        return 0;
    }
    if (i < n_sh) sh_drop(i);
    if (n_sh == SS_SCENE_MAX_WINDOWS) return -1;
    sh_px[n_sh] = (uint32_t *)malloc((size_t)c->w * c->h * 4u);
    if (!sh_px[n_sh]) return -1;
    sh_lid[n_sh] = c->lid;
    sh_w[n_sh] = c->w;
    sh_h[n_sh] = c->h;
    if (c->surf->stride == (size_t)c->w * 4u) {
        memcpy(sh_px[n_sh], c->surf->bits, (size_t)c->w * c->h * 4u);
    } else {
        for (y = 0; y < c->h; y++) memcpy(sh_px[n_sh] + (size_t)y * c->w, c->surf->bits + (size_t)y * c->surf->stride, (size_t)c->w * 4u);
    }
    *out = sh_px[n_sh];
    n_sh++;
    return 1;
}
static void sh_move_rect(uint32_t *sh, uint32_t sw, int32_t x0, int32_t y0, int32_t x1, int32_t y1, int32_t dx, int32_t dy)
{
    size_t row_bytes = (size_t)(x1 - x0) * 4u;

    if (dy > 0) {
        for (int32_t y = y1 - 1; y >= y0; y--)
            memmove(sh + (size_t)y * sw + (size_t)x0, sh + (size_t)(y - dy) * sw + (size_t)(x0 - dx), row_bytes);
    } else {
        for (int32_t y = y0; y < y1; y++)
            memmove(sh + (size_t)y * sw + (size_t)x0, sh + (size_t)(y - dy) * sw + (size_t)(x0 - dx), row_bytes);
    }
}

/* compares a written rectangle of the surface with the shadow, brings the shadow up to date, and splits vertically across >= 24 unchanged rows when update slots allow (avoids uploading huge unchanged bands between topbar and mixer meters) */
#define SH_BAND_SPLIT_GAP 24
static unsigned sh_trim_bands(const dwin *c, uint32_t *sh, const ss_desk_rect *r, ss_desk_rect *out, unsigned max_out)
{
    unsigned n = 0;
    int active = 0, gap = 0;
    int32_t cx0 = r->x1, cy0 = r->y1, cx1 = r->x0, cy1 = r->y0;
    int32_t rw = r->x1 - r->x0, rh = r->y1 - r->y0;

    if (max_out == 0) max_out = 1u;
    /* 32-point spread probe (4 rows x 8 cols): when a large rect is densely changed (fullscreen glass blur/fade
     * or full repaint), skip redundant per-row edge scanning and bulk-copy directly into the shadow snapshot. */
    if (rh >= 32 && rw >= 64) {
        int diff_rows = 0, diff_pts = 0;

        for (int pi = 0; pi < 4; pi++) {
            int32_t y = r->y0 + (rh * (2 * pi + 1)) / 8;
            const uint32_t *s = (const uint32_t *)(const void *)(c->surf->bits + (size_t)y * c->surf->stride);
            const uint32_t *d = sh + (size_t)y * c->w;
            int row_hit = 0;

            for (int pj = 0; pj < 8; pj++) {
                int32_t x = r->x0 + (rw * (2 * pj + 1)) / 16;

                if (d[x] != s[x]) {
                    diff_pts++;
                    row_hit = 1;
                }
            }
            diff_rows += row_hit;
        }
        if (diff_rows >= 3 && diff_pts >= 16) {
            if (r->x0 == 0 && r->x1 == (int32_t)c->w && c->surf->stride == (size_t)c->w * 4u) {
                memcpy(sh + (size_t)r->y0 * c->w, c->surf->bits + (size_t)r->y0 * c->surf->stride, (size_t)rh * (size_t)c->w * 4u);
            } else {
                size_t row_bytes = (size_t)rw * 4u;

                for (int32_t y = r->y0; y < r->y1; y++)
                    memcpy(sh + (size_t)y * c->w + (size_t)r->x0, c->surf->bits + (size_t)y * c->surf->stride + (size_t)r->x0 * 4u, row_bytes);
            }
            out[0] = *r;
            return 1u;
        }
    }
    for (int32_t y = r->y0; y < r->y1; y++) {
        const uint32_t *s = (const uint32_t *)(const void *)(c->surf->bits + (size_t)y * c->surf->stride);
        uint32_t *d = sh + (size_t)y * c->w;
        int32_t a = r->x0, b = r->x1;

        if (!trim_row(d, s, &a, &b)) {
            if (active) gap++;
            continue;
        }
        if (active && gap >= SH_BAND_SPLIT_GAP && n + 1u < max_out) {
            out[n].x0 = cx0;
            out[n].y0 = cy0;
            out[n].x1 = cx1;
            out[n].y1 = cy1;
            n++;
            active = 0;
        }
        if (!active) {
            cx0 = a;
            cx1 = b;
            cy0 = y;
            cy1 = y + 1;
            active = 1;
        } else {
            if (a < cx0) cx0 = a;
            if (b > cx1) cx1 = b;
            cy1 = y + 1;
        }
        gap = 0;
    }
    if (active) {
        out[n].x0 = cx0;
        out[n].y0 = cy0;
        out[n].x1 = cx1;
        out[n].y1 = cy1;
        n++;
    }
    return n;
}

static void scene_rect_add(ss_desk_rect *list, unsigned *n, int32_t x0, int32_t y0, int32_t x1, int32_t y1)
{
    ss_desk_rect r;
    unsigned i;

    if (x0 >= x1 || y0 >= y1) return;
    r.x0 = x0;
    r.y0 = y0;
    r.x1 = x1;
    r.y1 = y1;
    for (i = 0; i < *n; i++)
        if (rect_in(&r, &list[i])) return;
    for (i = 0; i < *n;) {
        if (rect_in(&list[i], &r)) list[i] = list[--*n];
        else i++;
    }
    for (i = 0; i < *n; i++)
        if (rect_touch(&r, &list[i])) {
            ss_desk_rect u = rect_union(&r, &list[i]);
            uint64_t ar = (uint64_t)rect_area(&r), al = (uint64_t)rect_area(&list[i]), au = (uint64_t)rect_area(&u);

            if (ar + al <= (UINT64_MAX / 5u) && au * 4u <= (ar + al) * 5u) {
                list[i] = list[--*n];
                scene_rect_add(list, n, u.x0, u.y0, u.x1, u.y1);
                return;
            }
        }
    if (*n == SCENE_WIN_MAX_RECTS) {
        unsigned bi = 0;
        int64_t best = -1;

        for (i = 0; i < *n; i++) {
            ss_desk_rect u = rect_union(&r, &list[i]);
            int64_t grow = rect_area(&u) - rect_area(&list[i]);

            if (best < 0 || grow < best) {
                best = grow;
                bi = i;
            }
        }
        {
            ss_desk_rect u = rect_union(&r, &list[bi]);

            list[bi] = list[--*n];
            scene_rect_add(list, n, u.x0, u.y0, u.x1, u.y1);
        }
        return;
    }
    list[(*n)++] = r;
}

static void scene_wrote(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1)
{
    unsigned i;

    if (x0 >= x1 || y0 >= y1) return;
    x0 = imax(x0, 0);
    y0 = imax(y0, 0);
    if (x0 >= x1 || y0 >= y1) return;
    if (x1 > 0x7fffffff) x1 = 0x7fffffff;
    if (y1 > 0x7fffffff) y1 = 0x7fffffff;
    for (i = 0; i < n_su; i++)
        if (su_list[i].lid == lid) {
            scene_rect_add(su_list[i].r, &su_list[i].n, (int32_t)x0, (int32_t)y0, (int32_t)x1, (int32_t)y1);
            return;
        }
    if (n_su == SS_SCENE_MAX_WINDOWS) {            /* decision 0385: more distinct windows written since the last description than the table holds: the next description sends every window whole, so no written pixel is left out */
        need_full = 1;
        return;
    }
    su_list[n_su].lid = lid;
    su_list[n_su].n = 0;
    scene_rect_add(su_list[n_su].r, &su_list[n_su].n, (int32_t)x0, (int32_t)y0, (int32_t)x1, (int32_t)y1);
    n_su++;
}

int ss_desk_scrolled(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1, int64_t dx, int64_t dy)
{
    unsigned si, i;

    if (!scene_on || scene_whole || need_full) return 0;
    if ((dx == 0 && dy == 0) || x0 >= x1 || y0 >= y1) return 0;
    if (n_pend_scrolls >= SS_SCENE_MAX_SCROLLS) return 0;
    si = sh_find(lid);
    if (si == n_sh) return 0;
    if (x0 < 0 || y0 < 0 || x1 > (int64_t)sh_w[si] || y1 > (int64_t)sh_h[si]) return 0;
    if (x0 - dx < 0 || y0 - dy < 0 || x1 - dx > (int64_t)sh_w[si] || y1 - dy > (int64_t)sh_h[si]) return 0;
    /* Preserve pixel-exactness when a prior un-uploaded write overlaps the scroll source:
     * any destination pixels whose source was already dirty in su_list must also be marked dirty. */
    for (i = 0; i < n_su; i++) {
        if (su_list[i].lid == lid) {
            su_entry *e = &su_list[i];
            unsigned old_n = e->n;
            ss_desk_rect old_r[SCENE_WIN_MAX_RECTS];

            memcpy(old_r, e->r, old_n * sizeof old_r[0]);
            for (unsigned k = 0; k < old_n; k++) {
                int64_t mx0 = (int64_t)old_r[k].x0 + dx;
                int64_t my0 = (int64_t)old_r[k].y0 + dy;
                int64_t mx1 = (int64_t)old_r[k].x1 + dx;
                int64_t my1 = (int64_t)old_r[k].y1 + dy;

                if (mx0 < x0) mx0 = x0;
                if (my0 < y0) my0 = y0;
                if (mx1 > x1) mx1 = x1;
                if (my1 > y1) my1 = y1;
                if (mx0 < mx1 && my0 < my1)
                    scene_rect_add(e->r, &e->n, (int32_t)mx0, (int32_t)my0, (int32_t)mx1, (int32_t)my1);
            }
            break;
        }
    }
    pend_scrolls[n_pend_scrolls].lid = lid;
    pend_scrolls[n_pend_scrolls].x0 = (int32_t)x0;
    pend_scrolls[n_pend_scrolls].y0 = (int32_t)y0;
    pend_scrolls[n_pend_scrolls].x1 = (int32_t)x1;
    pend_scrolls[n_pend_scrolls].y1 = (int32_t)y1;
    pend_scrolls[n_pend_scrolls].dx = (int32_t)dx;
    pend_scrolls[n_pend_scrolls].dy = (int32_t)dy;
    n_pend_scrolls++;
    wrote_calls++;
    return 1;
}

EMSCRIPTEN_KEEPALIVE void ss_desk_scene_mode(int on)
{
    scene_on = on != 0;
    scene_whole = 1;
    n_su = 0;
    n_pend_scrolls = 0;
    nprev = 0;
    need_full = 1;
}

int ss_desk_is_scene_mode(void) { return scene_on; }

void ss_desk_mark_dirty(void)
{
    scene_layout_dirty = 1;
}

EMSCRIPTEN_KEEPALIVE int ss_desk_scene_dirty(void)
{
    if (!(n_su != 0 || n_pend_scrolls != 0 || scene_layout_dirty || scene_whole || need_full || W_ != ss_screen_w() || H_ != ss_screen_h())) return 0;
    if ((ss_win_paint_active && ss_win_paint_active()) || (ss_win_has_unc_paint && ss_win_has_unc_paint())) return 2;
    return 1;
}

EMSCRIPTEN_KEEPALIVE const ss_scene *ss_desk_scene(void)
{
    unsigned i, j, nu = 0, ns = 0;
    int changed = 0, whole = 0;

    scene_layout_dirty = 0;

    if (W_ != ss_screen_w() || H_ != ss_screen_h()) {
        W_ = ss_screen_w();
        H_ = ss_screen_h();
        scene_whole = 1;
    }
    if (need_full) {                    /* ss_desk_resync(), or the switch to the scene */
        scene_whole = 1;
        need_full = 0;
    }
    if (scene_whole) {
        whole = 1;
        scene_whole = 0;
        nprev = 0;
        n_su = 0;
        n_pend_scrolls = 0;
        while (n_sh) sh_drop(n_sh - 1);     /* the browser starts again: every window is sent whole */
    }
    gather(1);
    for (i = 0; i < n_sh;) {
        unsigned q;

        for (q = 0; q < ncur && cur[q].lid != sh_lid[i]; q++) {}
        if (q == ncur) sh_drop(i);
        else i++;
    }
    if (ncur != nprev) changed = 1;
    sc.magic = SS_SCENE_MAGIC;
    sc.version = SS_SCENE_VERSION;
    sc.width = W_;
    sc.height = H_;
    sc.background = SS_DESK_BACKGROUND_R | (SS_DESK_BACKGROUND_G << 8) | (SS_DESK_BACKGROUND_B << 16);
    for (i = 0; i < ncur; i++) {
        const dwin *c = &cur[i];
        const dwin *p = find_in(prev, nprev, c->lid);
        ss_scene_win *o = &sc.win[i];
        int fresh = !p || p->w != c->w || p->h != c->h || p->surf != c->surf;
        uint32_t *sh = NULL;
        int made;

        if (!p || p->surf != c->surf) {         /* another surface: what the browser holds is not what this one has */
            unsigned k = sh_find(c->lid);

            if (k < n_sh) sh_drop(k);
        }
        made = sh_get(c, &sh);

        if (made != 0) fresh = 1;       /* the shadow was just made from the surface (or could not be made): the whole surface is sent */

        if (!p || !same_win(p, c) || (i < nprev && prev[i].lid != c->lid)) changed = 1;
        o->lid = c->lid;
        o->x = (uint32_t)(int32_t)(c->x - SS_MONITOR_LEFT);
        o->y = (uint32_t)(int32_t)(c->y - SS_MONITOR_TOP);
        o->w = c->w;
        o->h = c->h;
        /* Publish the frozen per-window shadow snapshot `sh` (updated only inside ss_desk_scene under !gate.busy)
         * rather than the live mutable surface c->surf->bits so render-worker's gl.texSubImage2D never tears
         * against concurrent guest painting in SharedArrayBuffer (0 extra allocs, 0 extra copies). */
        if (sh != NULL) {
            o->bits = (uint32_t)(uintptr_t)sh;
            o->stride = c->w * 4u;
        } else {
            o->bits = (uint32_t)(uintptr_t)c->surf->bits;
            o->stride = (uint32_t)c->surf->stride;
        }
        o->layer = (c->layered ? SS_SCENE_LAYERED : 0u) | (c->lflags & (LF_ALPHA | LF_KEY | LF_PREMUL));
        o->alpha = c->alpha;
        o->key = c->key;
        o->fresh = fresh;
        o->detached_lid = c->detached_lid;
        if (c->hosted) o->layer |= SS_SCENE_HOSTED;
        if (!c->layered && (c->lflags & LF_GLASS)) o->layer |= SS_SCENE_GLASS;
        o->gx0 = c->gx0;
        o->gy0 = c->gy0;
        o->gx1 = c->gx1;
        o->gy1 = c->gy1;
        o->cl = c->cl;
        o->ct = c->ct;
        o->cr = c->cr;
        o->cb = c->cb;
        if (fresh) {                    /* a new texture: the whole surface */
            if (nu < SS_SCENE_MAX_UPDATES) {
                sc.upd[nu].lid = c->lid;
                sc.upd[nu].x0 = 0;
                sc.upd[nu].y0 = 0;
                sc.upd[nu].x1 = (int32_t)c->w;
                sc.upd[nu].y1 = (int32_t)c->h;
                nu++;
            }
        } else {
            /* Apply any pending GPU scroll shifts to the shadow snapshot first (under !gate.busy) so sh stays
             * byte-identical to what desk-gl.ts produces via gl.blitFramebuffer before uploading su_list diffs. */
            if (sh != NULL && n_pend_scrolls > 0u) {
                for (unsigned sk = 0; sk < n_pend_scrolls; sk++) {
                    const ss_scene_scroll *ps = &pend_scrolls[sk];

                    if (ps->lid != c->lid) continue;
                    if (ps->x0 < 0 || ps->y0 < 0 || ps->x1 > (int32_t)c->w || ps->y1 > (int32_t)c->h) continue;
                    if (ps->x0 - ps->dx < 0 || ps->y0 - ps->dy < 0 || ps->x1 - ps->dx > (int32_t)c->w || ps->y1 - ps->dy > (int32_t)c->h) continue;
                    sh_move_rect(sh, c->w, ps->x0, ps->y0, ps->x1, ps->y1, ps->dx, ps->dy);
                    if (ns < SS_SCENE_MAX_SCROLLS) sc.scrolls[ns++] = *ps;
                }
            }
            for (j = 0; j < n_su; j++)
                if (su_list[j].lid == c->lid) {
                    const su_entry *e = &su_list[j];
                    unsigned first_u = nu;
                    unsigned rem_wins = ncur - 1u - i;
                    unsigned max_for_this = (SS_SCENE_MAX_UPDATES > first_u + rem_wins) ? (SS_SCENE_MAX_UPDATES - first_u - rem_wins) : 1u;

                    for (unsigned k = 0; k < e->n; k++) {
                        ss_desk_rect r = e->r[k];
                        ss_desk_rect bands[8];
                        unsigned rem_slots = (max_for_this > (nu - first_u)) ? (max_for_this - (nu - first_u)) : 1u;
                        unsigned nb;

                        if (r.x1 > (int32_t)c->w) r.x1 = (int32_t)c->w;
                        if (r.y1 > (int32_t)c->h) r.y1 = (int32_t)c->h;
                        if (r.x0 >= r.x1 || r.y0 >= r.y1) continue;
                        if (rem_slots > 8u) rem_slots = 8u;
                        nb = sh_trim_bands(c, sh, &r, bands, rem_slots);
                        for (unsigned bi = 0; bi < nb; bi++) {
                            ss_desk_rect br = bands[bi];

                            if (nu - first_u < max_for_this && nu < SS_SCENE_MAX_UPDATES) {
                                sc.upd[nu].lid = c->lid;
                                sc.upd[nu].x0 = br.x0;
                                sc.upd[nu].y0 = br.y0;
                                sc.upd[nu].x1 = br.x1;
                                sc.upd[nu].y1 = br.y1;
                                nu++;
                            } else if (nu > first_u) {
                                ss_scene_upd *pu = &sc.upd[nu - 1u];

                                if (br.x0 < pu->x0) pu->x0 = br.x0;
                                if (br.y0 < pu->y0) pu->y0 = br.y0;
                                if (br.x1 > pu->x1) pu->x1 = br.x1;
                                if (br.y1 > pu->y1) pu->y1 = br.y1;
                            }
                        }
                    }
                    break;
                }
        }
    }
    n_su = 0;
    n_pend_scrolls = 0;
    sc.n_windows = ncur;
    sc.n_updates = nu;
    sc.n_scrolls = ns;
    sc.flags = (whole ? SS_SCENE_FLAG_WHOLE : 0u) | (changed ? SS_SCENE_FLAG_CHANGED : 0u);
    if (nu || ns || changed || whole) sc.gen++;
    memcpy(prev, cur, ncur * sizeof cur[0]);
    nprev = ncur;
    return &sc;
}
