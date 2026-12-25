/* GDI+ Flat API (Issue #3047). Graphics draw into a GDI DC's raster surface
 * or a 32-bit BGRA bitmap. Scan0 bitmaps keep the guest buffer in place;
 * stream bitmaps use the WIC decoder. Drawing uses source-over with straight
 * or premultiplied alpha according to the destination format.
 *
 * Shapes use a pixel rasterizer, with coverage sampling for diagonal strokes
 * and ellipses in antialiased modes. World transforms map those logical pixels
 * to the device. The graphics clip is a device rectangle; Clear ignores the
 * graphics clip but cannot write outside its DC. Text uses the GDI substitute
 * fonts and glyph coverage. Unsupported formats, effects and modes return
 * NotImplemented instead of stopping the guest.
 *
 * Handles are kind-checked and never reused. A disposed bitmap's storage
 * survives while a graphics object retains it. Single guest thread only. */
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_gdi.h"
#include "ss_raster.h"
#include "ss_xmm.h"
#include "ss_gdiplus.h"
#include "ss_wic.h"

enum { KIND_GRAPHICS = 1, KIND_IMAGE, KIND_BRUSH, KIND_PEN, KIND_PATH, KIND_FAMILY, KIND_FONT, KIND_FORMAT, KIND_MATRIX };

#define TOKEN          1u
#define PIXELS_MAX     0x20000000u                 /* pixels of a bitmap: 2 GiB of 32-bit pixels */
#define HANDLE_BASE    UINT64_C(0x7FE000000000)    /* the first handle; the values are HANDLE_BASE + HANDLE_STEP * n, n >= 1 */
#define HANDLE_STEP    UINT64_C(0x10)
#define UNIT_WORLD     0u                          /* Learn "Unit Enumeration" */
#define UNIT_PIXEL     2u

typedef struct {
    uint64_t handle;
    void *object;
    uint32_t kind;
} live_ent;

typedef struct {
    uint32_t refs;                                 /* graphics objects of this bitmap that are alive */
    int disposed;                                  /* GdipDisposeImage has run: the handle is gone, the memory goes with the last graphics object */
    uint32_t format;
    uint32_t width, height;
    uint32_t stride;                               /* bytes between two rows */
    int guest;                                     /* 1: the pixels are the caller's buffer at scan0 (guest address); 0: the pixels are owned (pixels) */
    uint64_t scan0;
    uint8_t *pixels;
} gdip_image;

typedef struct {
    gdip_image *image;                             /* NULL: a GDI DC */
    uint64_t hdc;
    int clip_on;                                   /* 0: no clip (the whole surface); 1: the clip is [clip[0], clip[2]) x [clip[1], clip[3]) in pixels */
    int64_t clip[4];
    float matrix[6];                               /* row-vector affine transform; all zero means identity */
    unsigned smoothing;
} gdip_graphics;

typedef struct {
    uint32_t argb;
} gdip_brush;

typedef struct {
    uint32_t argb;
    int64_t width;
} gdip_pen;

typedef struct { unsigned face, weight; float size; } gdip_font;
typedef struct { uint32_t flags; } gdip_format;

typedef struct {
    int64_t *xy;                                   /* the vertices of the figure: x and y pairs */
    uint64_t n, cap;                               /* the vertices, and the pairs that xy holds */
    int closed;                                    /* GdipClosePathFigure has run on it */
} gdip_figure;

typedef struct {
    uint32_t fill_mode;                            /* FillModeAlternate (0) or FillModeWinding (1), Learn "FillMode Enumeration" */
    gdip_figure *fig;
    uint64_t nfig, capfig;
    int new_figure;                                /* GdipStartPathFigure has run: the next line starts a figure */
} gdip_path;

/* A GDI surface (dc) or an image (img, width, height and format). The logical box
 * [x0, x1) x [y0, y1) is the part of the surface that a drawing call may write: the surface cut by the clip of the graphics object. */
typedef struct {
    int on_dc;
    ss_rsurf dc;
    gdip_image *img;
    uint32_t width, height, format;
    int64_t x0, y0, x1, y1;
    ss_gfx_target target;
    ss_rrect device_clip, dirty;
    double sx, sy, b, c, tx, ty, det;
    int64_t pen_width;
    unsigned aa;
} canvas;

static live_ent *live;
static uint64_t live_n, live_cap;
static uint64_t next_handle = HANDLE_BASE;
static uint32_t token_refs;

static uint32_t status(uint32_t s)
{
    R[0] = s;
    return s;
}

static uint32_t unsupported(const char *api)
{
    ss_warn(api, SS_GDIP_NOT_IMPLEMENTED);
    return status(SS_GDIP_NOT_IMPLEMENTED);
}

/* Registers a new object and returns its handle, or 0 when the table cannot grow (the caller then frees the object). */
static uint64_t add_live(uint32_t kind, void *object)
{
    live_ent *grown;

    if (live_n == live_cap) {
        uint64_t cap = live_cap ? live_cap * 2u : 64u;

        grown = realloc(live, (size_t)cap * sizeof *live);
        if (!grown) return 0;
        live = grown;
        live_cap = cap;
    }
    next_handle += HANDLE_STEP;
    live[live_n].handle = next_handle;
    live[live_n].object = object;
    live[live_n].kind = kind;
    live_n++;
    return next_handle;
}

static void *find_live(uint64_t handle, uint32_t kind)
{
    uint64_t i;

    for (i = 0; i < live_n; i++)
        if (live[i].handle == handle && live[i].kind == kind) return live[i].object;
    return NULL;
}

static void drop_live(uint64_t handle, uint32_t kind)
{
    uint64_t i;

    for (i = 0; i < live_n; i++)
        if (live[i].handle == handle && live[i].kind == kind) {
            live[i] = live[--live_n];
            return;
        }
}

static void create_object(unsigned kind, const void *value, size_t size, uint64_t out)
{
    void *obj;
    uint64_t h;

    if (!out) { status(SS_GDIP_INVALID_PARAMETER); return; }
    ss_st(out, 8, 0);
    obj = malloc(size);
    if (!obj) { status(SS_GDIP_OUT_OF_MEMORY); return; }
    memcpy(obj, value, size);
    h = add_live(kind, obj);
    if (!h) { free(obj); status(SS_GDIP_OUT_OF_MEMORY); return; }
    ss_st(out, 8, h);
    status(SS_GDIP_OK);
}

static void delete_object(unsigned kind)
{
    uint64_t h = ss_arg(1);
    void *obj = find_live(h, kind);

    if (!obj) { status(SS_GDIP_INVALID_PARAMETER); return; }
    drop_live(h, kind);
    free(obj);
    status(SS_GDIP_OK);
}

static void image_free(gdip_image *img)
{
    free(img->pixels);
    free(img);
}

/* The 4 bytes of the pixel (x, y), read and written through the host address: in the caller's buffer of a guest bitmap, or in the owned pixels. */
static uint8_t *img_px(const gdip_image *img, uint32_t x, uint32_t y)
{
    uint64_t off = (uint64_t)y * img->stride + 4u * (uint64_t)x;

    if (img->guest) return (uint8_t *)ss_addr(img->scan0 + off, 4, 1);
    return img->pixels + off;
}

/* The guest address of the pixel (x, y), as LockBits hands it out. */
static uint64_t img_va(const gdip_image *img, uint32_t x, uint32_t y)
{
    uint64_t off = (uint64_t)y * img->stride + 4u * (uint64_t)x;

    return img->guest ? img->scan0 + off : (uint64_t)(uintptr_t)(img->pixels + off);
}

/* Deletes a graphics object: it lets go of its bitmap, which is freed when it was disposed and nothing else holds it. */
static void graphics_free(gdip_graphics *g)
{
    if (g->image) {
        g->image->refs--;
        if (g->image->disposed && g->image->refs == 0) image_free(g->image);
    }
    free(g);
}

static int is_format(uint32_t format)
{
    return format == SS_GDIP_PXF_32RGB || format == SS_GDIP_PXF_32ARGB || format == SS_GDIP_PXF_32PARGB;
}

/* ARGB (0xAARRGGBB) to COLORREF (0x00BBGGRR) */
static uint32_t colorref_of(uint32_t argb)
{
    return ((argb >> 16) & 0xFFu) | (argb & 0xFF00u) | ((argb & 0xFFu) << 16);
}

static uint32_t div255(uint32_t v)
{
    return (v + 127u) / 255u;
}

static uint32_t clamp255(uint32_t v)
{
    return v > 255u ? 255u : v;
}

/* one channel of a translucent blend over a memory DC: src with alpha a over dst, rounded */
static uint32_t mix(uint32_t src, uint32_t dst, uint32_t a)
{
    return (src * a + dst * (255u - a) + 127u) / 255u;
}

static uint32_t mix_cref(uint32_t dst, uint32_t src, uint32_t a)
{
    return mix(src & 0xFFu, dst & 0xFFu, a) | (mix((src >> 8) & 0xFFu, (dst >> 8) & 0xFFu, a) << 8)
        | (mix((src >> 16) & 0xFFu, (dst >> 16) & 0xFFu, a) << 16);
}

/* Writes the colour argb to the 4 bytes p of an image (B, G, R, A). blend 0 replaces the pixel; blend 1 applies the source-over rule of the
 * format: ARGB blends the colour (non-premultiplied) and the alpha, PARGB blends the premultiplied colour, RGB blends over an opaque pixel. */
static void image_put(uint8_t *p, uint32_t format, uint32_t argb, int blend)
{
    uint32_t sa = argb >> 24, sc[3] = { argb & 0xFFu, (argb >> 8) & 0xFFu, (argb >> 16) & 0xFFu };
    uint32_t da = format == SS_GDIP_PXF_32RGB ? 255u : p[3], ia = 255u - sa, oa, out[3], k;

    if (blend && sa == 0u) return;
    if (!blend || sa == 255u) {
        for (k = 0; k < 3; k++) out[k] = format == SS_GDIP_PXF_32PARGB ? div255(sc[k] * sa) : sc[k];
        oa = format == SS_GDIP_PXF_32RGB ? 255u : sa;
    } else {
        oa = sa + div255(da * ia);
        for (k = 0; k < 3; k++) {
            if (format == SS_GDIP_PXF_32PARGB) {
                out[k] = clamp255(div255(sc[k] * sa) + div255(p[k] * ia));
            } else {
                uint32_t den = oa * 255u, num = sc[k] * sa * 255u + p[k] * da * ia;

                out[k] = clamp255((num + den / 2u) / den);
            }
        }
        if (format == SS_GDIP_PXF_32RGB) oa = 255u;
    }
    p[0] = (uint8_t)out[0];
    p[1] = (uint8_t)out[1];
    p[2] = (uint8_t)out[2];
    p[3] = (uint8_t)oa;
}

/* The surface of a graphics object; 0 when it is not drawable (a memory DC whose bitmap is not direct, or a DC that is gone). */
static int64_t max64(int64_t a, int64_t b)
{
    return a > b ? a : b;
}

static int64_t min64(int64_t a, int64_t b)
{
    return a < b ? a : b;
}

/* Outward-rounded bounds of an affine image of a rectangle. */
static ss_rrect affine_bounds(ss_rrect r, double a, double b, double c, double d, double tx, double ty)
{
    double xl = a * r.x0, xr = a * r.x1, xt = c * r.y0, xb = c * r.y1;
    double yl = b * r.x0, yr = b * r.x1, yt = d * r.y0, yb = d * r.y1;
    return (ss_rrect){(int64_t)floor(fmin(xl, xr) + fmin(xt, xb) + tx),
                      (int64_t)floor(fmin(yl, yr) + fmin(yt, yb) + ty),
                      (int64_t)ceil(fmax(xl, xr) + fmax(xt, xb) + tx),
                      (int64_t)ceil(fmax(yl, yr) + fmax(yt, yb) + ty)};
}

static int canvas_open(const gdip_graphics *g, canvas *c, int clear)
{
    memset(c, 0, sizeof *c);
    if (!g->image) {
        if (!ss_gdi_gfx_target(g->hdc, 0, &c->target)) return 0;
        c->dc = c->target.surf;
        c->on_dc = 1;
        c->width = c->dc.width;
        c->height = c->dc.height;
        c->device_clip = c->target.clip;
    } else {
        c->on_dc = 0;
        c->img = g->image;
        c->width = g->image->width;
        c->height = g->image->height;
        c->format = g->image->format;
        c->device_clip = (ss_rrect){0, 0, c->width, c->height};
    }
    c->aa = g->smoothing == 2 || g->smoothing >= 4;
    c->pen_width = 1;
    c->sx = c->sy = 1;
    c->tx = c->target.x;
    c->ty = c->target.y;
    if (!clear && (g->matrix[0] || g->matrix[1] || g->matrix[2] || g->matrix[3])) {
        c->sx = g->matrix[0]; c->sy = g->matrix[3]; c->b = g->matrix[1]; c->c = g->matrix[2];
        c->tx += g->matrix[4]; c->ty += g->matrix[5];
    }
    c->det = c->sx * c->sy - c->b * c->c;
    if (!clear && g->clip_on)
        ss_r_clip(&c->device_clip, &(ss_rrect){g->clip[0] + c->target.x, g->clip[1] + c->target.y,
                                              g->clip[2] + c->target.x, g->clip[3] + c->target.y});
    ss_rrect r = affine_bounds(c->device_clip, c->sy / c->det, -c->b / c->det, -c->c / c->det, c->sx / c->det,
                               (c->c * c->ty - c->sy * c->tx) / c->det, (c->b * c->tx - c->sx * c->ty) / c->det);
    c->x0 = r.x0; c->y0 = r.y0; c->x1 = r.x1; c->y1 = r.y1;
    return 1;
}

static void device_put(const canvas *c, uint32_t x, uint32_t y, uint32_t argb, int blend)
{
    if (c->on_dc) {
        uint32_t cref = colorref_of(argb), a = argb >> 24;

        if (blend && a != 255u) cref = mix_cref(ss_r_get(&c->dc, x, y), cref, a);
        ss_r_put(&c->dc, x, y, cref);
        return;
    }
    image_put(img_px(c->img, x, y), c->format, argb, blend);
}

static void device_fill_piece(canvas *c, ss_rrect r, uint32_t argb, int blend)
{
    if (c->target.window) {
        if (c->dirty.x0 == c->dirty.x1) c->dirty = r;
        else c->dirty = (ss_rrect){min64(c->dirty.x0, r.x0), min64(c->dirty.y0, r.y0),
                                  max64(c->dirty.x1, r.x1), max64(c->dirty.y1, r.y1)};
    }
    if (r.x1 - r.x0 == 1 && r.y1 - r.y0 == 1) {
        device_put(c, (uint32_t)r.x0, (uint32_t)r.y0, argb, blend);
        return;
    }
    if (c->on_dc && (!blend || (argb >> 24) == 255u)) {
        ss_r_rop_rect(&c->dc, NULL, r, SS_R_PATCOPY_IDX, colorref_of(argb));
        return;
    }
    for (int64_t y = r.y0; y < r.y1; y++)
        for (int64_t x = r.x0; x < r.x1; x++) device_put(c, (uint32_t)x, (uint32_t)y, argb, blend);
}

/* A fill goes to the clip of the target: its pieces (the visible region of a window and the clipping region, decision 0142), else the device clip rectangle. */
static void device_fill(canvas *c, ss_rrect r, uint32_t argb, int blend)
{
    const ss_rrect *list = &c->device_clip;
    uint32_t n = 1;

    ss_r_clip(&r, &c->device_clip);
    if (c->on_dc) n = ss_gdi_gfx_clip(&c->target, &list);
    for (uint32_t k = 0; k < n; k++) {
        ss_rrect q = r;

        ss_r_clip(&q, &list[k]);
        if (q.x0 < q.x1 && q.y0 < q.y1) device_fill_piece(c, q, argb, blend);
    }
}

static void canvas_finish(const canvas *c)
{
    ss_gdi_gfx_wrote(&c->target, c->dirty, "GDI+");
}

static void canvas_fill(canvas *c, int64_t x0, int64_t y0, int64_t x1, int64_t y1, uint32_t argb, int blend)
{
    if (x0 >= x1 || y0 >= y1) return;
    if (c->b || c->c || c->sx < 0 || c->sy < 0) {
        ss_rrect r = affine_bounds((ss_rrect){x0, y0, x1, y1}, c->sx, c->b, c->c, c->sy, c->tx, c->ty);
        ss_r_clip(&r, &c->device_clip);
        for (int64_t y = r.y0; y < r.y1; y++) {
            int64_t start = r.x1, end = r.x1;
            for (int64_t x = r.x0; x < r.x1; x++) {
                double px = x + 0.5 - c->tx, py = y + 0.5 - c->ty;
                double u = (c->sy * px - c->c * py) / c->det, v = (c->sx * py - c->b * px) / c->det;
                if (u >= x0 && u < x1 && v >= y0 && v < y1) {
                    if (start == r.x1) start = x;
                    end = x + 1;
                } else if (start != r.x1) break;
            }
            device_fill(c, (ss_rrect){start, y, end, y + 1}, argb, blend);
        }
        return;
    }
    device_fill(c, (ss_rrect){(int64_t)floor(x0 * c->sx + c->tx + 0.5), (int64_t)floor(y0 * c->sy + c->ty + 0.5),
                             (int64_t)floor(x1 * c->sx + c->tx + 0.5), (int64_t)floor(y1 * c->sy + c->ty + 0.5)}, argb, blend);
}

static void canvas_put(canvas *c, int64_t x, int64_t y, uint32_t argb, int blend)
{
    canvas_fill(c, x, y, x + 1, y + 1, argb, blend);
}

/* A line from (x0, y0) to (x1, y1), both ends included. A horizontal or vertical line is clipped to the drawable box first; a diagonal one is walked
 * with Bresenham's algorithm and each pixel that is outside the drawable box is skipped. A diagonal line longer than SS_R_LINE_MAX (ss_raster.h, as ss_gdi.c
 * bounds a LineTo) is not drawn: 0 is returned and the caller answers NotImplemented before anything is drawn. */
static uint32_t coverage(uint32_t argb, unsigned covered, unsigned total)
{
    return (argb & 0xFFFFFFu) | (((argb >> 24) * covered + total / 2) / total << 24);
}

static int canvas_line(canvas *c, int64_t x0, int64_t y0, int64_t x1, int64_t y1, uint32_t argb)
{
    int64_t dx, dy, sx, sy, err, adx = x1 > x0 ? x1 - x0 : x0 - x1, ady = y1 > y0 ? y1 - y0 : y0 - y1;

    if (x0 == x1 || y0 == y1) {
        int64_t low = (c->pen_width - 1) / 2, high = c->pen_width - low;
        canvas_fill(c, min64(x0, x1) - (x0 == x1 ? low : 0), min64(y0, y1) - (y0 == y1 ? low : 0),
                    max64(x0, x1) + (x0 == x1 ? high : 1), max64(y0, y1) + (y0 == y1 ? high : 1), argb, 1);
        return 1;
    }
    if ((adx > ady ? adx : ady) > SS_R_LINE_MAX) return 0;
    if (c->pen_width > 1 || c->aa) {
        double vx = (double)(x1 - x0), vy = (double)(y1 - y0), len = vx * vx + vy * vy;
        double radius = c->pen_width / 2.0;
        int64_t pad = c->pen_width / 2 + 1;
        unsigned samples = c->aa ? 4 : 1;

        for (int64_t y = max64(c->y0, min64(y0, y1) - pad); y < min64(c->y1, max64(y0, y1) + pad + 1); y++) {
            double xc = x0 + ((double)y - y0) * vx / vy;
            double reach = (pad + 1) * (fabs(vx) + fabs(vy)) / fabs(vy);
            int64_t start = max64(max64(c->x0, min64(x0, x1) - pad), (int64_t)floor(xc - reach));
            int64_t end = min64(min64(c->x1, max64(x0, x1) + pad + 1), (int64_t)ceil(xc + reach));
            for (int64_t x = start; x < end; x++) {
                unsigned hit = 0;
                for (unsigned j = 0; j < samples; j++) for (unsigned i = 0; i < samples; i++) {
                    double px = x - x0 + (i + 0.5) / samples - 0.5, py = y - y0 + (j + 0.5) / samples - 0.5;
                    double t = (px * vx + py * vy) / len;
                    t = t < 0 ? 0 : t > 1 ? 1 : t;
                    px -= t * vx;
                    py -= t * vy;
                    hit += px * px + py * py <= radius * radius;
                }
                if (hit) canvas_put(c, x, y, coverage(argb, hit, samples * samples), 1);
            }
        }
        return 1;
    }
    dx = adx;
    dy = -ady;
    sx = x0 < x1 ? 1 : -1;
    sy = y0 < y1 ? 1 : -1;
    err = dx + dy;
    for (;;) {
        int64_t e2 = 2 * err;

        if (x0 >= c->x0 && y0 >= c->y0 && x0 < c->x1 && y0 < c->y1) canvas_put(c, x0, y0, argb, 1);
        if (x0 == x1 && y0 == y1) return 1;
        if (e2 >= dy) {
            err += dy;
            x0 += sx;
        }
        if (e2 <= dx) {
            err += dx;
            y0 += sy;
        }
    }
}

/* The colour of the pixel (x, y) of an image as ARGB, not premultiplied: an RGB pixel is opaque, and a PARGB colour is divided by its alpha. */
static uint32_t image_argb(const gdip_image *img, uint32_t x, uint32_t y)
{
    const uint8_t *p = img_px(img, x, y);
    uint32_t a = img->format == SS_GDIP_PXF_32RGB ? 255u : p[3], c[3] = { p[0], p[1], p[2] }, k;

    if (img->format == SS_GDIP_PXF_32PARGB && a != 0u)
        for (k = 0; k < 3; k++) c[k] = clamp255((c[k] * 255u + a / 2u) / a);
    return (a << 24) | (c[2] << 16) | (c[1] << 8) | c[0];
}

/* Draws the image src at (x, y) at its own size, source-over (image_put). Only the pixels inside the drawable box are read and written. */
static void draw_image(canvas *c, const gdip_image *src, int64_t x, int64_t y)
{
    int64_t xa = max64(x, c->x0), ya = max64(y, c->y0), xb = min64(x + (int64_t)src->width, c->x1), yb = min64(y + (int64_t)src->height, c->y1);
    int64_t dx, dy;

    for (dy = ya; dy < yb; dy++)
        for (dx = xa; dx < xb; dx++) canvas_put(c, dx, dy, image_argb(src, (uint32_t)(dx - x), (uint32_t)(dy - y)), 1);
}

void ss_imp_GdiplusStartup(void)
{
    uint64_t token_out = ss_arg(1), input = ss_arg(2), output = ss_arg(3);

    if (!token_out || !input) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if ((uint32_t)ss_ld(input, 4) != 1u) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (output) {
        unsupported("GdiplusStartup");
        return;
    }
    token_refs++;
    ss_st(token_out, 8, TOKEN);
    status(SS_GDIP_OK);
}

void ss_imp_GdiplusShutdown(void)
{
    uint64_t token = ss_arg(1);

    if (token != TOKEN || token_refs == 0) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    token_refs--;
    status(SS_GDIP_OK);
}

void ss_imp_GdipCreateFromHDC(void)
{
    uint64_t hdc = ss_arg(1), out = ss_arg(2), h;
    ss_gfx_target target;
    gdip_graphics *g;

    if (!out || !ss_gdi_dc_is_live(hdc)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!ss_gdi_gfx_target(hdc, 0, &target)) {
        unsupported("GdipCreateFromHDC");
        return;
    }
    g = calloc(1, sizeof *g);
    if (!g) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    g->hdc = hdc;
    h = add_live(KIND_GRAPHICS, g);
    if (!h) {
        free(g);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    ss_st(out, 8, h);
    status(SS_GDIP_OK);
}

void ss_imp_GdipGetImageGraphics(void)
{
    gdip_image *img = find_live(ss_arg(1), KIND_IMAGE);
    uint64_t out = ss_arg(2), h;
    gdip_graphics *g;

    if (!img || !out) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    g = calloc(1, sizeof *g);
    if (!g) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    g->image = img;
    h = add_live(KIND_GRAPHICS, g);
    if (!h) {
        free(g);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    img->refs++;
    ss_st(out, 8, h);
    status(SS_GDIP_OK);
}

void ss_imp_GdipDeleteGraphics(void)
{
    uint64_t h = ss_arg(1);
    gdip_graphics *g = find_live(h, KIND_GRAPHICS);

    if (!g) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    drop_live(h, KIND_GRAPHICS);
    graphics_free(g);
    status(SS_GDIP_OK);
}

void ss_imp_GdipGraphicsClear(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    uint32_t argb = (uint32_t)ss_arg(2);
    canvas c;

    if (!g) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!canvas_open(g, &c, 1)) {
        unsupported("GdipGraphicsClear");
        return;
    }
    device_fill(&c, c.device_clip, argb, 0);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

void ss_imp_GdipFillRectangleI(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_brush *b = find_live(ss_arg(2), KIND_BRUSH);
    int32_t x = (int32_t)(uint32_t)ss_arg(3), y = (int32_t)(uint32_t)ss_arg(4);
    int32_t w = (int32_t)(uint32_t)ss_arg(5), h = (int32_t)(uint32_t)ss_arg(6);
    canvas c;

    if (!g || !b || w < 0 || h < 0) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipFillRectangleI");
        return;
    }
    canvas_fill(&c, x, y, (int64_t)x + w, (int64_t)y + h, b->argb, 1);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

void ss_imp_GdipCreateBitmapFromScan0(void)
{
    int32_t w = (int32_t)(uint32_t)ss_arg(1), h = (int32_t)(uint32_t)ss_arg(2);
    int32_t stride = (int32_t)(uint32_t)ss_arg(3);
    uint32_t format = (uint32_t)ss_arg(4);
    uint64_t scan0 = ss_arg(5), out = ss_arg(6), handle;
    gdip_image *img;

    if (!out || w <= 0 || h <= 0) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!is_format(format) || (scan0 && (stride <= 0 || (uint64_t)stride < (uint64_t)w * 4u))) {
        unsupported("GdipCreateBitmapFromScan0");
        return;
    }
    if ((uint64_t)w * (uint64_t)h > PIXELS_MAX) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    img = calloc(1, sizeof *img);
    if (!img) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    img->format = format;
    img->width = (uint32_t)w;
    img->height = (uint32_t)h;
    if (scan0) {
        img->guest = 1;
        img->scan0 = scan0;
        img->stride = (uint32_t)stride;
    } else {
        img->stride = (uint32_t)w * 4u;
        img->pixels = calloc((size_t)w * (size_t)h, 4u);
        if (!img->pixels) {
            free(img);
            status(SS_GDIP_OUT_OF_MEMORY);
            return;
        }
    }
    handle = add_live(KIND_IMAGE, img);
    if (!handle) {
        image_free(img);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    ss_st(out, 8, handle);
    status(SS_GDIP_OK);
}

void ss_imp_GdipDisposeImage(void)
{
    uint64_t h = ss_arg(1);
    gdip_image *img = find_live(h, KIND_IMAGE);

    if (!img) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    drop_live(h, KIND_IMAGE);
    img->disposed = 1;
    if (img->refs == 0) image_free(img);
    status(SS_GDIP_OK);
}

/* The bits are always the pixels of the bitmap, so the ImageLockMode flags are not checked: a locked area reads and writes the same memory. */
void ss_imp_GdipBitmapLockBits(void)
{
    gdip_image *img = find_live(ss_arg(1), KIND_IMAGE);
    uint64_t rect = ss_arg(2), data = ss_arg(5);
    uint32_t format = (uint32_t)ss_arg(4);
    int32_t x = 0, y = 0, w, h;

    if (!img || !data) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    w = (int32_t)img->width;
    h = (int32_t)img->height;
    if (rect) {
        x = (int32_t)(uint32_t)ss_ld(rect, 4);
        y = (int32_t)(uint32_t)ss_ld(rect + 4u, 4);
        w = (int32_t)(uint32_t)ss_ld(rect + 8u, 4);
        h = (int32_t)(uint32_t)ss_ld(rect + 12u, 4);
        if (x < 0 || y < 0 || w <= 0 || h <= 0 || (int64_t)x + w > (int64_t)img->width || (int64_t)y + h > (int64_t)img->height) {
            status(SS_GDIP_INVALID_PARAMETER);
            return;
        }
    }
    if (format != img->format) {
        unsupported("GdipBitmapLockBits");
        return;
    }
    /* BitmapData (Learn): UINT Width; UINT Height; INT Stride; PixelFormat; VOID *Scan0; UINT_PTR Reserved (32 bytes) */
    ss_st(data, 4, (uint32_t)w);
    ss_st(data + 4u, 4, (uint32_t)h);
    ss_st(data + 8u, 4, img->stride);
    ss_st(data + 12u, 4, format);
    ss_st(data + 16u, 8, img_va(img, (uint32_t)x, (uint32_t)y));
    ss_st(data + 24u, 8, 0);
    status(SS_GDIP_OK);
}

void ss_imp_GdipBitmapUnlockBits(void)
{
    gdip_image *img = find_live(ss_arg(1), KIND_IMAGE);

    if (!img || !ss_arg(2)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    status(SS_GDIP_OK);
}

void ss_imp_GdipCreateSolidFill(void)
{
    uint32_t argb = (uint32_t)ss_arg(1);
    uint64_t out = ss_arg(2), h;
    gdip_brush *b;

    if (!out) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    b = calloc(1, sizeof *b);
    if (!b) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    b->argb = argb;
    h = add_live(KIND_BRUSH, b);
    if (!h) {
        free(b);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    ss_st(out, 8, h);
    status(SS_GDIP_OK);
}

void ss_imp_GdipDeleteBrush(void)
{
    uint64_t h = ss_arg(1);
    gdip_brush *b = find_live(h, KIND_BRUSH);

    if (!b) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    drop_live(h, KIND_BRUSH);
    free(b);
    status(SS_GDIP_OK);
}

/* GdipCreatePen1(ARGB color, REAL width, GpUnit unit, GpPen **pen): the width is the first SSE argument (X[1]) */
void ss_imp_GdipCreatePen1(void)
{
    uint32_t argb = (uint32_t)ss_arg(1), unit = (uint32_t)ss_arg(3);
    uint64_t out = ss_arg(4), h;
    float width = X[1].f32[0];
    gdip_pen *p;

    if (!out || !(width >= 0.0f)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (width > 256.0f || (unit != UNIT_WORLD && unit != UNIT_PIXEL)) {
        unsupported("GdipCreatePen1");
        return;
    }
    p = calloc(1, sizeof *p);
    if (!p) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    p->argb = argb;
    p->width = max64(1, (int64_t)(width + 0.5f));
    h = add_live(KIND_PEN, p);
    if (!h) {
        free(p);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    ss_st(out, 8, h);
    status(SS_GDIP_OK);
}

void ss_imp_GdipDeletePen(void)
{
    uint64_t h = ss_arg(1);
    gdip_pen *p = find_live(h, KIND_PEN);

    if (!p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    drop_live(h, KIND_PEN);
    free(p);
    status(SS_GDIP_OK);
}

/* GdipDrawLineI(GpGraphics *graphics, GpPen *pen, INT x1, INT y1, INT x2, INT y2) */
void ss_imp_GdipDrawLineI(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_pen *p = find_live(ss_arg(2), KIND_PEN);
    int64_t x1 = (int32_t)(uint32_t)ss_arg(3), y1 = (int32_t)(uint32_t)ss_arg(4);
    int64_t x2 = (int32_t)(uint32_t)ss_arg(5), y2 = (int32_t)(uint32_t)ss_arg(6);
    canvas c;

    if (!g || !p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipDrawLineI");
        return;
    }
    c.pen_width = p->width;
    if (!canvas_line(&c, x1, y1, x2, y2, p->argb)) {
        unsupported("GdipDrawLineI");
        return;
    }
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* Both horizontal strokes include the corners; the vertical strokes cover only the remainder. */
static void rect_outline(canvas *c, int64_t x, int64_t y, int64_t w, int64_t h, uint32_t argb)
{
    int64_t low = (c->pen_width - 1) / 2, high = c->pen_width - low;
    int64_t left = x - low, right = x + w + high, top = y - low, bottom = y + h + high;
    int64_t inner_top = y + high, inner_bottom = y + h - low;

    if (inner_top >= inner_bottom || x + high >= x + w - low) {
        canvas_fill(c, left, top, right, bottom, argb, 1);
        return;
    }
    canvas_fill(c, left, top, right, inner_top, argb, 1);
    canvas_fill(c, left, inner_bottom, right, bottom, argb, 1);
    canvas_fill(c, left, inner_top, x + high, inner_bottom, argb, 1);
    canvas_fill(c, x + w - low, inner_top, right, inner_bottom, argb, 1);
}

/* GdipDrawRectangleI(GpGraphics *graphics, GpPen *pen, INT x, INT y, INT width, INT height): the outline of [x, x + width] x [y, y + height] */
void ss_imp_GdipDrawRectangleI(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_pen *p = find_live(ss_arg(2), KIND_PEN);
    int64_t x = (int32_t)(uint32_t)ss_arg(3), y = (int32_t)(uint32_t)ss_arg(4);
    int64_t w = (int32_t)(uint32_t)ss_arg(5), h = (int32_t)(uint32_t)ss_arg(6);
    canvas c;

    if (!g || !p || w < 0 || h < 0) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipDrawRectangleI");
        return;
    }
    c.pen_width = p->width;
    rect_outline(&c, x, y, w, h, p->argb);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* The REAL arguments: the first two after the objects are in the SSE registers X[2] and X[3] (the position of the argument), the rest on the stack
 * (ss_arg 5 and 6), where a REAL is the low 4 bytes of its 8-byte slot. */
static float stack_real(unsigned n)
{
    uint32_t bits = (uint32_t)ss_arg(n);
    float f;

    memcpy(&f, &bits, sizeof f);
    return f;
}

/* A REAL rounded to the nearest pixel (halves away from 0). 0 when it is NaN or outside the 32-bit range: the call is not modelled. */
static int real_pixel(float f, int64_t *out)
{
    if (!(f > -2147483648.0f && f < 2147483647.0f)) return 0;
    *out = (int64_t)(f < 0.0f ? f - 0.5f : f + 0.5f);
    return 1;
}

/* GdipDrawLine(GpGraphics *graphics, GpPen *pen, REAL x1, REAL y1, REAL x2, REAL y2) */
void ss_imp_GdipDrawLine(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_pen *p = find_live(ss_arg(2), KIND_PEN);
    int64_t x1, y1, x2, y2;
    canvas c;

    if (!g || !p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!real_pixel(X[2].f32[0], &x1) || !real_pixel(X[3].f32[0], &y1) || !real_pixel(stack_real(5), &x2) || !real_pixel(stack_real(6), &y2)) {
        unsupported("GdipDrawLine");
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipDrawLine");
        return;
    }
    c.pen_width = p->width;
    if (!canvas_line(&c, x1, y1, x2, y2, p->argb)) {
        unsupported("GdipDrawLine");
        return;
    }
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* GdipDrawRectangle(GpGraphics *graphics, GpPen *pen, REAL x, REAL y, REAL width, REAL height): the sides are rounded, then drawn as the I form does */
void ss_imp_GdipDrawRectangle(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_pen *p = find_live(ss_arg(2), KIND_PEN);
    float fx = X[2].f32[0], fy = X[3].f32[0], fw = stack_real(5), fh = stack_real(6);
    int64_t x, y, x1, y1;
    canvas c;

    if (!g || !p || !(fw >= 0.0f) || !(fh >= 0.0f)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!real_pixel(fx, &x) || !real_pixel(fy, &y) || !real_pixel(fx + fw, &x1) || !real_pixel(fy + fh, &y1)) {
        unsupported("GdipDrawRectangle");
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipDrawRectangle");
        return;
    }
    c.pen_width = p->width;
    rect_outline(&c, x, y, x1 - x, y1 - y, p->argb);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* GdipFillRectangle(GpGraphics *graphics, GpBrush *brush, REAL x, REAL y, REAL width, REAL height) */
void ss_imp_GdipFillRectangle(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_brush *b = find_live(ss_arg(2), KIND_BRUSH);
    float fx = X[2].f32[0], fy = X[3].f32[0], fw = stack_real(5), fh = stack_real(6);
    int64_t x, y, x1, y1;
    canvas c;

    if (!g || !b || !(fw >= 0.0f) || !(fh >= 0.0f)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!real_pixel(fx, &x) || !real_pixel(fy, &y) || !real_pixel(fx + fw, &x1) || !real_pixel(fy + fh, &y1)) {
        unsupported("GdipFillRectangle");
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipFillRectangle");
        return;
    }
    canvas_fill(&c, x, y, x1, y1, b->argb, 1);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* The ellipse inscribed in the box [x0, x1] x [y0, y1] (integer pixel edges). A pixel is filled when its centre is inside the ellipse. The outline is
 * the pixels that the curve crosses in a row (its centre line) and in a column, so a steep part and a flat part are both drawn without a gap. Only
 * the rows and columns that are on the surface are walked: the time is proportional to the part of the box on the bitmap. */
static void ellipse_sample(canvas *c, int64_t x0, int64_t y0, int64_t x1, int64_t y1, uint32_t argb, int outline)
{
    double cx = (x0 + x1) / 2.0, cy = (y0 + y1) / 2.0, rx = (x1 - x0) / 2.0, ry = (y1 - y0) / 2.0;
    double r = outline ? 0.5 * c->pen_width : 0;
    int64_t pad = (int64_t)ceil(r);
    unsigned samples = c->aa ? 4 : 1;

    for (int64_t y = max64(c->y0, y0 - pad); y < min64(c->y1, y1 + pad); y++)
        for (int64_t x = max64(c->x0, x0 - pad); x < min64(c->x1, x1 + pad); x++) {
            unsigned hit = 0;
            for (unsigned j = 0; j < samples; j++) for (unsigned i = 0; i < samples; i++) {
                double dx = x + (i + 0.5) / samples - cx, dy = y + (j + 0.5) / samples - cy;
                if ((dx/(rx+r)) * (dx/(rx+r)) + (dy/(ry+r)) * (dy/(ry+r)) > 1) continue;
                if (outline && rx > r && ry > r && (dx/(rx-r)) * (dx/(rx-r)) + (dy/(ry-r)) * (dy/(ry-r)) < 1) continue;
                hit++;
            }
            if (hit) canvas_put(c, x, y, coverage(argb, hit, samples * samples), 1);
        }
}

static void ellipse_fill(canvas *c, int64_t x0, int64_t y0, int64_t x1, int64_t y1, uint32_t argb)
{
    double cx = (double)(x0 + x1) / 2.0, cy = (double)(y0 + y1) / 2.0, rx = (double)(x1 - x0) / 2.0, ry = (double)(y1 - y0) / 2.0;
    int64_t px, py, xa = max64(x0, c->x0), ya = max64(y0, c->y0), xb = min64(x1, c->x1), yb = min64(y1, c->y1);

    for (py = ya; py < yb; py++)
        for (px = xa; px < xb; px++) {
            double dx = ((double)px + 0.5 - cx) / rx, dy = ((double)py + 0.5 - cy) / ry;

            if (dx * dx + dy * dy <= 1.0) canvas_put(c, px, py, argb, 1);
        }
}

static void ellipse_plot(canvas *c, int64_t x, int64_t y, uint32_t argb)
{
    if (x >= c->x0 && y >= c->y0 && x < c->x1 && y < c->y1) canvas_put(c, x, y, argb, 1);
}

/* the pixel index of a crossing at the REAL position v, kept inside [lo, hi - 1] (a crossing at the far edge is the last pixel) */
static int64_t ellipse_index(double v, int64_t lo, int64_t hi)
{
    int64_t i = (int64_t)floor(v);

    if (i < lo) i = lo;
    if (i > hi - 1) i = hi - 1;
    return i;
}

static void ellipse_outline(canvas *c, int64_t x0, int64_t y0, int64_t x1, int64_t y1, uint32_t argb)
{
    double cx = (double)(x0 + x1) / 2.0, cy = (double)(y0 + y1) / 2.0, rx = (double)(x1 - x0) / 2.0, ry = (double)(y1 - y0) / 2.0;
    int64_t p, ya = max64(y0, c->y0), yb = min64(y1, c->y1), xa = max64(x0, c->x0), xb = min64(x1, c->x1);

    for (p = ya; p < yb; p++) {
        double d = ((double)p + 0.5 - cy) / ry, half;

        if (d * d > 1.0) continue;
        half = rx * sqrt(1.0 - d * d);
        ellipse_plot(c, ellipse_index(cx - half, x0, x1), p, argb);
        ellipse_plot(c, ellipse_index(cx + half, x0, x1), p, argb);
    }
    for (p = xa; p < xb; p++) {
        double d = ((double)p + 0.5 - cx) / rx, half;

        if (d * d > 1.0) continue;
        half = ry * sqrt(1.0 - d * d);
        ellipse_plot(c, p, ellipse_index(cy - half, y0, y1), argb);
        ellipse_plot(c, p, ellipse_index(cy + half, y0, y1), argb);
    }
}

/* GdipDrawEllipse(GpGraphics *graphics, GpPen *pen, REAL x, REAL y, REAL width, REAL height): the outline of the ellipse in the box, rounded as the
 * REAL rectangle forms are. A box of zero width or height is not modelled (NotImplemented). */
void ss_imp_GdipDrawEllipse(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_pen *p = find_live(ss_arg(2), KIND_PEN);
    float fx = X[2].f32[0], fy = X[3].f32[0], fw = stack_real(5), fh = stack_real(6);
    int64_t x, y, x1, y1;
    canvas c;

    if (!g || !p || !(fw >= 0.0f) || !(fh >= 0.0f)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!real_pixel(fx, &x) || !real_pixel(fy, &y) || !real_pixel(fx + fw, &x1) || !real_pixel(fy + fh, &y1) || x1 <= x || y1 <= y) {
        unsupported("GdipDrawEllipse");
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipDrawEllipse");
        return;
    }
    c.pen_width = p->width;
    if (c.aa || c.pen_width > 1) ellipse_sample(&c, x, y, x1, y1, p->argb, 1);
    else ellipse_outline(&c, x, y, x1, y1, p->argb);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* GdipFillEllipse(GpGraphics *graphics, GpBrush *brush, REAL x, REAL y, REAL width, REAL height). A box of zero area holds no pixel: it is OK. */
void ss_imp_GdipFillEllipse(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_brush *b = find_live(ss_arg(2), KIND_BRUSH);
    float fx = X[2].f32[0], fy = X[3].f32[0], fw = stack_real(5), fh = stack_real(6);
    int64_t x, y, x1, y1;
    canvas c;

    if (!g || !b || !(fw >= 0.0f) || !(fh >= 0.0f)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!real_pixel(fx, &x) || !real_pixel(fy, &y) || !real_pixel(fx + fw, &x1) || !real_pixel(fy + fh, &y1)) {
        unsupported("GdipFillEllipse");
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipFillEllipse");
        return;
    }
    if (x1 > x && y1 > y) {
        if (c.aa) ellipse_sample(&c, x, y, x1, y1, b->argb, 0);
        else ellipse_fill(&c, x, y, x1, y1, b->argb);
    }
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* The image draw of GdipDrawImage and GdipDrawImageI: the image at its own size, its top-left corner at (x, y). The image cannot be the bitmap that is drawn on. */
static void draw_on(gdip_graphics *g, gdip_image *src, int64_t x, int64_t y, const char *api)
{
    canvas c;

    if (!canvas_open(g, &c, 0) || (!c.on_dc && c.img == src)) {
        unsupported(api);
        return;
    }
    draw_image(&c, src, x, y);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* GdipDrawImage(GpGraphics *graphics, GpImage *image, REAL x, REAL y): the position is the REAL arguments X[2] and X[3], rounded to the nearest pixel */
void ss_imp_GdipDrawImage(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_image *src = find_live(ss_arg(2), KIND_IMAGE);
    int64_t x, y;

    if (!g || !src) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!real_pixel(X[2].f32[0], &x) || !real_pixel(X[3].f32[0], &y)) {
        unsupported("GdipDrawImage");
        return;
    }
    draw_on(g, src, x, y, "GdipDrawImage");
}

/* GdipDrawImageI(GpGraphics *graphics, GpImage *image, INT x, INT y) */
void ss_imp_GdipDrawImageI(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_image *src = find_live(ss_arg(2), KIND_IMAGE);

    if (!g || !src) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    draw_on(g, src, (int32_t)(uint32_t)ss_arg(3), (int32_t)(uint32_t)ss_arg(4), "GdipDrawImageI");
}

/* A path (Issue #3047): a list of figures, each a polyline of integer vertices. A line joins the open figure when its start point is that figure's last
 * vertex, and starts a new figure otherwise; GdipStartPathFigure starts one, and GdipClosePathFigure closes the last. A figure that is closed (or
 * filled) has the segment from its last vertex to its first. Curves, arcs, rectangles and the other forms of a path are not modelled. */
static void path_free(gdip_path *p)
{
    uint64_t i;

    for (i = 0; i < p->nfig; i++) free(p->fig[i].xy);
    free(p->fig);
    free(p);
}

static int fig_push(gdip_figure *f, int64_t x, int64_t y)
{
    if (f->n == f->cap) {
        uint64_t cap = f->cap ? f->cap * 2u : 4u;
        int64_t *grown = realloc(f->xy, (size_t)cap * 2u * sizeof *grown);

        if (!grown) return 0;
        f->xy = grown;
        f->cap = cap;
    }
    f->xy[2 * f->n] = x;
    f->xy[2 * f->n + 1] = y;
    f->n++;
    return 1;
}

/* The line (x1, y1) - (x2, y2) of the path. 0 when memory is short. */
static int path_add_line(gdip_path *p, int64_t x1, int64_t y1, int64_t x2, int64_t y2)
{
    gdip_figure *f = NULL, *grown;

    if (p->nfig && !p->new_figure) {
        f = &p->fig[p->nfig - 1];
        if (f->closed || f->n == 0 || f->xy[2 * (f->n - 1)] != x1 || f->xy[2 * (f->n - 1) + 1] != y1) f = NULL;
    }
    if (!f) {
        if (p->nfig == p->capfig) {
            uint64_t cap = p->capfig ? p->capfig * 2u : 4u;

            grown = realloc(p->fig, (size_t)cap * sizeof *grown);
            if (!grown) return 0;
            p->fig = grown;
            p->capfig = cap;
        }
        f = &p->fig[p->nfig++];
        memset(f, 0, sizeof *f);
        if (!fig_push(f, x1, y1)) return 0;
    }
    p->new_figure = 0;
    return fig_push(f, x2, y2);
}

/* The segments of a figure: segment k runs from vertex k to vertex k + 1 (the last one from the last vertex to the first). A fill closes every figure;
 * a draw closes only a closed figure. */
static uint64_t figure_segments(const gdip_figure *f, int fill)
{
    if (fill) return f->n;
    if (f->closed && f->n > 1) return f->n;
    return f->n ? f->n - 1 : 0;
}

static void segment_of(const gdip_figure *f, uint64_t k, int64_t *x0, int64_t *y0, int64_t *x1, int64_t *y1)
{
    uint64_t j = k + 1 < f->n ? k + 1 : 0;

    *x0 = f->xy[2 * k];
    *y0 = f->xy[2 * k + 1];
    *x1 = f->xy[2 * j];
    *y1 = f->xy[2 * j + 1];
}

/* 1 when the line can be drawn: horizontal, vertical, or a diagonal within SS_R_LINE_MAX (canvas_line draws no other). */
static int line_fits(int64_t x0, int64_t y0, int64_t x1, int64_t y1)
{
    int64_t adx = x1 > x0 ? x1 - x0 : x0 - x1, ady = y1 > y0 ? y1 - y0 : y0 - y1;

    return x0 == x1 || y0 == y1 || (adx > ady ? adx : ady) <= SS_R_LINE_MAX;
}

static int path_lines_fit(const gdip_path *p)
{
    uint64_t i, k, segs;
    int64_t x0, y0, x1, y1;

    for (i = 0; i < p->nfig; i++) {
        segs = figure_segments(&p->fig[i], 0);
        for (k = 0; k < segs; k++) {
            segment_of(&p->fig[i], k, &x0, &y0, &x1, &y1);
            if (!line_fits(x0, y0, x1, y1)) return 0;
        }
    }
    return 1;
}

static void path_draw(canvas *c, const gdip_path *p, uint32_t argb)
{
    uint64_t i, k, segs;
    int64_t x0, y0, x1, y1;

    for (i = 0; i < p->nfig; i++) {
        segs = figure_segments(&p->fig[i], 0);
        for (k = 0; k < segs; k++) {
            segment_of(&p->fig[i], k, &x0, &y0, &x1, &y1);
            canvas_line(c, x0, y0, x1, y1, argb);
        }
    }
}

/* One crossing of a pixel row with a figure edge: the REAL x of the crossing, and +1 for an edge that goes down (w, the winding), -1 for one that goes up. */
typedef struct {
    double x;
    int w;
} crossing;

static int crossing_cmp(const void *a, const void *b)
{
    double xa = ((const crossing *)a)->x, xb = ((const crossing *)b)->x;

    return (xa > xb) - (xa < xb);
}

/* The pixels of row py whose centres lie in [xa, xb). The centre of pixel x is x + 0.5, so the first pixel is ceil(xa - 0.5). */
static void span_fill(canvas *c, int64_t py, double xa, double xb, uint32_t argb)
{
    canvas_fill(c, (int64_t)ceil(xa - 0.5), py, (int64_t)ceil(xb - 0.5), py + 1, argb, 1);
}

/* Fills the path with the solid colour argb: a pixel is filled when its centre is inside the figures, by the fill mode (FillModeAlternate: an odd
 * crossing count; FillModeWinding: a non-zero winding). Each row walks the edges of the figures, so the time is proportional to the rows of the path
 * on the surface times its edges. 0 when memory is short (nothing is drawn). */
static int path_fill(canvas *c, const gdip_path *p, uint32_t argb)
{
    uint64_t total = 0, i, k, j, m;
    int64_t ymin = INT64_MAX, ymax = INT64_MIN, py, ya, yb;
    crossing *cr;

    for (i = 0; i < p->nfig; i++) {
        const gdip_figure *f = &p->fig[i];

        for (k = 0; k < f->n; k++) {
            if (f->xy[2 * k + 1] < ymin) ymin = f->xy[2 * k + 1];
            if (f->xy[2 * k + 1] > ymax) ymax = f->xy[2 * k + 1];
        }
        total += figure_segments(f, 1);
    }
    ya = max64(ymin, c->y0);
    yb = min64(ymax + 1, c->y1);
    if (total == 0 || ya >= yb) return 1;
    cr = malloc((size_t)total * sizeof *cr);
    if (!cr) return 0;
    for (py = ya; py < yb; py++) {
        double yc = (double)py + 0.5;

        m = 0;
        for (i = 0; i < p->nfig; i++)
            for (k = 0; k < figure_segments(&p->fig[i], 1); k++) {
                int64_t x0, y0, x1, y1;
                double lo, hi;

                segment_of(&p->fig[i], k, &x0, &y0, &x1, &y1);
                if (y0 == y1) continue;
                lo = (double)(y0 < y1 ? y0 : y1);
                hi = (double)(y0 < y1 ? y1 : y0);
                if (yc < lo || yc >= hi) continue;
                cr[m].x = (double)x0 + (yc - (double)y0) * (double)(x1 - x0) / (double)(y1 - y0);
                cr[m].w = y1 > y0 ? 1 : -1;
                m++;
            }
        qsort(cr, (size_t)m, sizeof *cr, crossing_cmp);
        if (p->fill_mode == 0u) {
            for (j = 0; j + 1 < m; j += 2) span_fill(c, py, cr[j].x, cr[j + 1].x, argb);
        } else {
            int wind = 0;
            double start = 0.0;

            for (j = 0; j < m; j++) {
                int before = wind;

                wind += cr[j].w;
                if (before == 0 && wind != 0) start = cr[j].x;
                else if (before != 0 && wind == 0) span_fill(c, py, start, cr[j].x, argb);
            }
        }
    }
    free(cr);
    return 1;
}

/* GdipCreatePath(GpFillMode brushMode, GpPath **path): brushMode 0 (Alternate) or 1 (Winding); another value is InvalidParameter. */
void ss_imp_GdipCreatePath(void)
{
    uint32_t mode = (uint32_t)ss_arg(1);
    uint64_t out = ss_arg(2), h;
    gdip_path *p;

    if (!out || mode > 1u) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    p = calloc(1, sizeof *p);
    if (!p) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    p->fill_mode = mode;
    h = add_live(KIND_PATH, p);
    if (!h) {
        free(p);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    ss_st(out, 8, h);
    status(SS_GDIP_OK);
}

void ss_imp_GdipDeletePath(void)
{
    uint64_t h = ss_arg(1);
    gdip_path *p = find_live(h, KIND_PATH);

    if (!p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    drop_live(h, KIND_PATH);
    path_free(p);
    status(SS_GDIP_OK);
}

/* GdipStartPathFigure(GpPath *path) */
void ss_imp_GdipStartPathFigure(void)
{
    gdip_path *p = find_live(ss_arg(1), KIND_PATH);

    if (!p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    p->new_figure = 1;
    status(SS_GDIP_OK);
}

/* GdipClosePathFigure(GpPath *path): the last figure is closed; a line after it starts a figure */
void ss_imp_GdipClosePathFigure(void)
{
    gdip_path *p = find_live(ss_arg(1), KIND_PATH);

    if (!p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (p->nfig) p->fig[p->nfig - 1].closed = 1;
    status(SS_GDIP_OK);
}

/* GdipAddPathLineI(GpPath *path, INT x1, INT y1, INT x2, INT y2) */
void ss_imp_GdipAddPathLineI(void)
{
    gdip_path *p = find_live(ss_arg(1), KIND_PATH);
    int64_t x1 = (int32_t)(uint32_t)ss_arg(2), y1 = (int32_t)(uint32_t)ss_arg(3);
    int64_t x2 = (int32_t)(uint32_t)ss_arg(4), y2 = (int32_t)(uint32_t)ss_arg(5);

    if (!p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!path_add_line(p, x1, y1, x2, y2)) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    status(SS_GDIP_OK);
}

/* GdipFillPath(GpGraphics *graphics, GpBrush *brush, GpPath *path): the solid brush fills the inside of the path */
void ss_imp_GdipFillPath(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_brush *b = find_live(ss_arg(2), KIND_BRUSH);
    gdip_path *p = find_live(ss_arg(3), KIND_PATH);
    canvas c;

    if (!g || !b || !p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!canvas_open(g, &c, 0)) {
        unsupported("GdipFillPath");
        return;
    }
    if (!path_fill(&c, p, b->argb)) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

/* GdipDrawPath(GpGraphics *graphics, GpPen *pen, GpPath *path): the outline of the figures in the pen colour. A diagonal segment that canvas_line does not
 * draw makes the whole call NotImplemented before anything is drawn. */
void ss_imp_GdipDrawPath(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    gdip_pen *pen = find_live(ss_arg(2), KIND_PEN);
    gdip_path *p = find_live(ss_arg(3), KIND_PATH);
    canvas c;

    if (!g || !pen || !p) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!canvas_open(g, &c, 0) || !path_lines_fit(p)) {
        unsupported("GdipDrawPath");
        return;
    }
    c.pen_width = pen->width;
    path_draw(&c, p, pen->argb);
    canvas_finish(&c);
    status(SS_GDIP_OK);
}

void ss_imp_GdipCreateFontFamilyFromName(void)
{
    uint64_t name = ss_arg(1), out = ss_arg(3);
    uint16_t face_name[64];
    int face;

    if (!name || !out) { status(SS_GDIP_INVALID_PARAMETER); return; }
    ss_st(out, 8, 0);
    if (ss_arg(2)) { unsupported("GdipCreateFontFamilyFromName: private collection"); return; }
    for (unsigned i = 0; i < 64; i++) {
        face_name[i] = (uint16_t)ss_ld(name + 2u * i, 2);
        if (!face_name[i]) break;
    }
    face_name[63] = 0;
    face = ss_gdi_gfx_find_font(face_name);
    if (face < 0) { status(SS_GDIP_FONT_FAMILY_NOT_FOUND); return; }
    create_object(KIND_FAMILY, &face, sizeof face, out);
}

void ss_imp_GdipDeleteFontFamily(void) { delete_object(KIND_FAMILY); }

void ss_imp_GdipCreateFont(void)
{
    const int *face = find_live(ss_arg(1), KIND_FAMILY);
    float size = X[1].f32[0];
    unsigned style = (unsigned)ss_arg(3), unit = (unsigned)ss_arg(4);

    if (!face || !(size > 0)) { status(SS_GDIP_INVALID_PARAMETER); return; }
    if (unit == 3) size *= 96.0f / 72.0f; /* UnitPoint at 96 DPI */
    else if (unit != UNIT_WORLD && unit != UNIT_PIXEL) { unsupported("GdipCreateFont: unit"); return; }
    if (size < 1 || size > 256 || style > 1) { unsupported("GdipCreateFont: size or style"); return; }
    gdip_font font = {(unsigned)*face, style ? 700u : 400u, size};
    create_object(KIND_FONT, &font, sizeof font, ss_arg(5));
}

void ss_imp_GdipDeleteFont(void) { delete_object(KIND_FONT); }

void ss_imp_GdipCreateStringFormat(void)
{
    gdip_format format = {(uint32_t)ss_arg(1)};
    create_object(KIND_FORMAT, &format, sizeof format, ss_arg(3));
}

void ss_imp_GdipDeleteStringFormat(void) { delete_object(KIND_FORMAT); }

static float mem_real(uint64_t va)
{
    uint32_t bits = (uint32_t)ss_ld(va, 4);
    float f;
    memcpy(&f, &bits, sizeof f);
    return f;
}

static void store_real(uint64_t va, float f)
{
    uint32_t bits;
    memcpy(&bits, &f, sizeof bits);
    ss_st(va, 4, bits);
}

typedef struct { canvas *c; uint32_t argb; ss_rrect clip; } gdip_text_paint;

static void gdip_glyph(void *ctx, int64_t x, int64_t y, uint32_t w, uint32_t h, const uint8_t *mask)
{
    gdip_text_paint *p = ctx;
    ss_rrect r = {x, y, x + w, y + h};
    ss_r_clip(&r, &p->clip);
    for (int64_t py = r.y0; py < r.y1; py++) for (int64_t px = r.x0; px < r.x1; px++) {
        unsigned a = mask[(py - y) * w + px - x];
        if (a) canvas_put(p->c, px, py, coverage(p->argb, a, 255), 1);
    }
}

static void gdip_string(int draw)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    uint64_t text = ss_arg(2), rect = ss_arg(5), fmt = ss_arg(6), out = ss_arg(7);
    int32_t len = (int32_t)ss_arg(3);
    gdip_font *font = find_live(ss_arg(4), KIND_FONT);
    gdip_format *format = fmt ? find_live(fmt, KIND_FORMAT) : NULL;
    gdip_brush *brush = draw ? find_live(out, KIND_BRUSH) : NULL;
    const char *api = draw ? "GdipDrawString" : "GdipMeasureString";
    float rw, rh, fx, fy;
    int64_t x, y, right, bottom;
    canvas c;
    gdip_text_paint paint;
    ss_gfx_text_metrics metrics;

    if (!g || !text || !font || !rect || !out || (fmt && !format) || (draw && !brush) || len < -1) {
        status(SS_GDIP_INVALID_PARAMETER); return;
    }
    if (len == -1) {
        for (len = 0; len < 65535 && ss_ld(text + 2u * (uint32_t)len, 2); len++) {}
    }
    fx = mem_real(rect); fy = mem_real(rect + 4);
    rw = mem_real(rect + 8); rh = mem_real(rect + 12);
    if (!(rw >= 0 && rh >= 0) || !real_pixel(fx, &x) || !real_pixel(fy, &y) ||
        !real_pixel(fx + rw, &right) || !real_pixel(fy + rh, &bottom)) {
        status(SS_GDIP_INVALID_PARAMETER); return;
    }
    /* MeasureTrailingSpaces, NoWrap and NoClip are supported by the shared layout. */
    if (format && (format->flags & ~0x5804u)) { unsupported(api); return; }
    if (draw) {
        if (!canvas_open(g, &c, 0)) { unsupported(api); return; }
        paint = (gdip_text_paint){&c, brush->argb, {c.x0, c.y0, c.x1, c.y1}};
        if (!format || !(format->flags & 0x4000u)) { /* StringFormatFlagsNoClip */
            if (rw > 0) { paint.clip.x0 = max64(x, paint.clip.x0); paint.clip.x1 = min64(right, paint.clip.x1); }
            if (rh > 0) { paint.clip.y0 = max64(y, paint.clip.y0); paint.clip.y1 = min64(bottom, paint.clip.y1); }
        }
    }
    ss_gfx_text_flow flow = {rw, rw > 0 && (!format || !(format->flags & 0x1000u)), 0}; /* NoWrap */
    if (!ss_gdi_gfx_text(font->face, font->weight, font->size, text, (uint32_t)len, flow, &metrics, x, y,
                         draw ? gdip_glyph : NULL, draw ? &paint : NULL)) {
        if (draw) canvas_finish(&c);
        unsupported(api); return;
    }
    if (draw) canvas_finish(&c);
    else {
        uint64_t chars = ss_arg(8), lines = ss_arg(9);
        float width = format && (format->flags & 0x0800u) ? metrics.width_trailing : metrics.width;
        store_real(out, fx); store_real(out + 4, fy); store_real(out + 8, width); store_real(out + 12, len ? metrics.height : 0);
        if (chars) ss_st(chars, 4, (uint32_t)len);
        if (lines) ss_st(lines, 4, len ? metrics.lines : 0);
    }
    status(SS_GDIP_OK);
}

void ss_imp_GdipDrawString(void) { gdip_string(1); }
void ss_imp_GdipMeasureString(void) { gdip_string(0); }

/* GdipCreateBitmapFromHBITMAP(HBITMAP hbm, HPALETTE hpal, GpBitmap **bitmap): a copy of the pixels of the live bitmap hbm, a 32bppRGB bitmap that owns them
 * (the alpha byte is 0xFF). The palette is not read: a bitmap that is not direct colour (a colour table, or a monochrome bitmap) is NotImplemented. */
void ss_imp_GdipCreateBitmapFromHBITMAP(void)
{
    uint64_t hbm = ss_arg(1), out = ss_arg(3), handle;
    ss_rsurf v;
    gdip_image *img;
    uint32_t x, y, w, h, cref;
    uint8_t *p;

    if (!out || !ss_gdi_bitmap_view(hbm, &v)) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (!ss_r_direct(&v) || v.width == 0u || v.height == 0u) {
        unsupported("GdipCreateBitmapFromHBITMAP");
        return;
    }
    w = v.width;
    h = v.height;
    if ((uint64_t)w * h > PIXELS_MAX) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    img = calloc(1, sizeof *img);
    if (!img) {
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    img->format = SS_GDIP_PXF_32RGB;
    img->width = w;
    img->height = h;
    img->stride = w * 4u;
    img->pixels = calloc((size_t)w * (size_t)h, 4u);
    if (!img->pixels) {
        free(img);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    for (y = 0; y < h; y++)
        for (x = 0; x < w; x++) {
            cref = ss_r_get(&v, x, y);
            p = img->pixels + ((size_t)y * w + x) * 4u;
            p[0] = (uint8_t)(cref >> 16);
            p[1] = (uint8_t)(cref >> 8);
            p[2] = (uint8_t)cref;
            p[3] = 0xFFu;
        }
    handle = add_live(KIND_IMAGE, img);
    if (!handle) {
        image_free(img);
        status(SS_GDIP_OUT_OF_MEMORY);
        return;
    }
    ss_st(out, 8, handle);
    status(SS_GDIP_OK);
}

void ss_imp_GdipCreateBitmapFromStream(void)
{
    uint64_t stream = ss_arg(1), out = ss_arg(2), h;
    gdip_image *img;

    if (!stream || !out) { status(SS_GDIP_INVALID_PARAMETER); return; }
    ss_st(out, 8, 0);
    img = calloc(1, sizeof *img);
    if (!img) { status(SS_GDIP_OUT_OF_MEMORY); return; }
    img->pixels = ss_wic_decode_stream(stream, &img->width, &img->height);
    if (!img->pixels || !img->width || !img->height || (uint64_t)img->width * img->height > PIXELS_MAX) {
        image_free(img); unsupported("GdipCreateBitmapFromStream"); return;
    }
    img->format = SS_GDIP_PXF_32ARGB;
    img->stride = img->width * 4u;
    h = add_live(KIND_IMAGE, img);
    if (!h) { image_free(img); status(SS_GDIP_OUT_OF_MEMORY); return; }
    ss_st(out, 8, h);
    status(SS_GDIP_OK);
}

/* HighQuality and AntiAlias use coverage sampling on curved and diagonal edges. */
void ss_imp_GdipSetSmoothingMode(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    uint32_t mode = (uint32_t)ss_arg(2);

    if (!g || mode > 6) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    g->smoothing = mode;
    status(SS_GDIP_OK);
}

/* GdipSetClipRect(GpGraphics *graphics, REAL x, REAL y, REAL width, REAL height, CombineMode combineMode): the clip is the rectangle [x, x + width) x
 * [y, y + height), its REALs rounded as the REAL forms are. Replace (0) makes it the clip; Intersect (1) cuts the clip that there is to it. The other
 * modes (Union 2, Xor 3, Exclude 4, Complement 5) are NotImplemented. The arguments: X[1], X[2], X[3], the stack word 5 (REAL), the stack word 6 (mode). */
void ss_imp_GdipSetClipRect(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    float fx = X[1].f32[0], fy = X[2].f32[0], fw = X[3].f32[0], fh = stack_real(5);
    uint32_t mode = (uint32_t)ss_arg(6);
    int64_t r[4];

    if (!g || !(fw >= 0.0f) || !(fh >= 0.0f) || mode > 5u) {
        status(SS_GDIP_INVALID_PARAMETER);
        return;
    }
    if (g->matrix[1] || g->matrix[2] || g->matrix[0] < 0 || g->matrix[3] < 0 || mode > 1u ||
        !real_pixel(fx * (g->matrix[0] ? g->matrix[0] : 1) + g->matrix[4], &r[0]) ||
        !real_pixel(fy * (g->matrix[3] ? g->matrix[3] : 1) + g->matrix[5], &r[1]) ||
        !real_pixel((fx + fw) * (g->matrix[0] ? g->matrix[0] : 1) + g->matrix[4], &r[2]) ||
        !real_pixel((fy + fh) * (g->matrix[3] ? g->matrix[3] : 1) + g->matrix[5], &r[3])) {
        unsupported("GdipSetClipRect");
        return;
    }
    if (mode == 1u && g->clip_on) {
        r[0] = max64(r[0], g->clip[0]);
        r[1] = max64(r[1], g->clip[1]);
        r[2] = min64(r[2], g->clip[2]);
        r[3] = min64(r[3], g->clip[3]);
    }
    memcpy(g->clip, r, sizeof r);
    g->clip_on = 1;
    status(SS_GDIP_OK);
}

void ss_imp_GdipSetWorldTransform(void)
{
    gdip_graphics *g = find_live(ss_arg(1), KIND_GRAPHICS);
    const float *m = find_live(ss_arg(2), KIND_MATRIX);

    if (!g || !m) { status(SS_GDIP_INVALID_PARAMETER); return; }
    double det = (double)m[0] * m[3] - (double)m[1] * m[2];
    if (fabs(det) < 1.0 / 65536) { unsupported("GdipSetWorldTransform: singular matrix"); return; }
    memcpy(g->matrix, m, sizeof g->matrix);
    status(SS_GDIP_OK);
}

void ss_imp_GdipCreateMatrix2(void)
{
    float m[6] = {X[0].f32[0], X[1].f32[0], X[2].f32[0], X[3].f32[0], stack_real(5), stack_real(6)};
    for (unsigned i = 0; i < 6; i++) {
        if (!isfinite(m[i])) { status(SS_GDIP_INVALID_PARAMETER); return; }
        if (fabsf(m[i]) > (i < 4 ? 256 : 16777216)) { unsupported("GdipCreateMatrix2: coefficient range"); return; }
    }
    create_object(KIND_MATRIX, m, sizeof m, ss_arg(7));
}

void ss_imp_GdipCreateMatrix(void)
{
    static const float identity[6] = {1, 0, 0, 1, 0, 0};
    create_object(KIND_MATRIX, identity, sizeof identity, ss_arg(1));
}

void ss_imp_GdipDeleteMatrix(void) { delete_object(KIND_MATRIX); }

uint32_t ss_gdiplus_token_refs(void)
{
    return token_refs;
}

uint64_t ss_gdiplus_live_count(void)
{
    return live_n;
}
